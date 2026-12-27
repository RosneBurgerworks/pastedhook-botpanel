import { EventEmitter } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Supervisor, policyFromConfig, describeState } from './supervisor.js';
import { accountFor, generationOf, noAccountText } from './generations.js';
import { readWebhook, discordLines, relaysChat, webhookMasks } from './discord.js';
import { maskText } from './secrets.js';
import { capText, pruneBundles, queueGdbReport, tailLines, writeBundle } from './crash.js';
import { findInTree, parseProcStat, readFullProcTable, withMemory } from './metrics.js';
import { applaunchScript, steamLaunchOptions, writeTf2LaunchOptions } from './game.js';
import { bashDoubleQuoteEscape } from './shell.js';
import { prepareBotHome, tf2InstallReady } from './home.js';
import { resolveUplink } from './network.js';
import { steamSessionCommand, steamResetCommand, gameJoinCommand, jailPath, assertNoSecretInArgv } from './jail.js';
import { steamSessionSpec, steamPreloadValue, txtmodeLibraryCandidates, createSteamProgress, STEAM_LOG_FILES, clearSteamLogs, clearWebhelperCaches, vguiVersionProblem, webhelperExtras, processTree } from './steam.js';
import { tf2Script, tf2Preload, gameLaunchPath, resolveCathookLibrary, cathookLibraryCandidates, stagePreload, lineBufferLibrary, LINE_BUFFER_CANDIDATES, GAME_STARTUP_FATAL_PATTERNS, LIBRARY_CHECK_FILES, checkGameLibraries } from './game.js';
import { createRawLog } from './log.js';
import { tailFiles } from './tail.js';
import { botName, expandHome } from './paths.js';
import { ipcPolicy, summarizePeer, trackIpc, readProcTable } from './ipc.js';
import { RECORD_VERSION, processAlive, processStart, readRecord, recordPath, spoolPath, writeRecord } from './records.js';

const SPOOL_TRUNCATE_BYTES = 8 << 20;
const KEPT = new Set(['queued', 'preparing', 'display', 'steam_starting', 'steam_ready', 'game_starting', 'running', 'stopping', 'backoff']);
const WANTED = new Set(['queued', 'preparing', 'display', 'steam_starting', 'steam_ready', 'game_starting', 'running', 'backoff']);

const LIBRARY_CHECKS = new Map();

async function checkLibrariesOnce(config, runtimeScript) {
    const dir = config.game.tf2_path;
    const stamps = [config.game.binary, ...LIBRARY_CHECK_FILES].map((file) => fs.statSync(path.resolve(dir, file), { throwIfNoEntry: false })?.mtimeMs ?? null);
    const key = JSON.stringify([dir, runtimeScript, ...stamps]);
    if (LIBRARY_CHECKS.has(key))
        return LIBRARY_CHECKS.get(key);
    const result = await checkGameLibraries(config, { runtimeScript });
    if (result.ok)
        LIBRARY_CHECKS.set(key, result);
    return result;
}

function procComm(pid) {
    try {
        return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    } catch {
        return null;
    }
}

export class BotRunner extends EventEmitter {
    constructor({ botId, config, displays, rootctl, logger, ipc = null, scheduler = null, mode = 'real', extraEnv = {}, now = Date.now, prepareHome = prepareBotHome }) {
        super();
        this.prepareHome = prepareHome;
        this.scheduler = scheduler;
        this.ipc = ipc;
        this.ipcPolicy = ipcPolicy(config);
        this.ipcTrack = null;
        this.ipcPeer = null;
        this.gameKey = null;
        this.botId = botId;
        this.name = botName(botId);
        this.config = config;
        this.displays = displays;
        this.rootctl = rootctl;
        this.logger = logger;
        this.mode = mode;
        this.extraEnv = extraEnv;
        this.now = now;
        this.timers = new Map();
        this.children = { steam: null, game: null };
        this.chain = Promise.resolve();
        this.history = [];
        this.home = null;
        this.account = null;
        this.accountInfo = null;
        this.webhook = null;
        this.killed = { steam: false, game: false };
        this.gameHostPid = null;
        this.gameSpawnedAt = null;
        this.gameBinaryPath = null;
        this.gameArgv = null;
        this.steamArgv = null;
        this.metrics = null;
        this.memory = null;
        this.lastCrash = null;
        this.findTimer = null;
        this.uplink = null;
        this.consoleTailer = null;
        this.stagedPreload = null;
        this.tailer = null;
        this.tails = { steam: null, game: null };
        this.consoleFile = null;
        this.recordFile = recordPath(config, botId);
        this.holding = false;
        this.detached = false;
        this.adoptWatch = null;
        this.resetSteam = false;
        this.clearCaches = false;
        this.noted = { vgui: null, unresponsive: null, update: null, discord: null };
        this.raw = {
            steam: createRawLog(path.join(config.paths.logs_dir, `${this.name}.steam.log`), { maxBytes: config.log.max_bytes, keep: config.log.keep }),
            game: createRawLog(path.join(config.paths.logs_dir, `${this.name}.game.log`), { maxBytes: config.log.max_bytes, keep: config.log.keep })
        };
        this.supervisor = new Supervisor(botId, policyFromConfig(config), { now });
        this.supervisor.on('transition', (entry) => {
            this.history.push(entry);
            if (this.history.length > 200)
                this.history.shift();
            this.logger.info(`state ${entry.from} -> ${entry.to}`, { reason: entry.reason, attempt: entry.attempt, event: entry.event });
            if (this.holding && !this.detached)
                this.saveRecord();
            this.emit('transition', entry);
        });
        this.supervisor.on('effect', (effect, state) => this.execute(effect, state));
    }

    get state() {
        return this.supervisor.state;
    }

    applyConfig(config) {
        this.config = config;
        this.ipcPolicy = ipcPolicy(config);
        this.supervisor.policy = policyFromConfig(config);
    }

    dispatch(event) {
        if (!this.detached)
            this.supervisor.dispatch(event);
    }

    start(reason) {
        this.dispatch({ type: 'start', reason });
    }

    stop(reason) {
        this.dispatch({ type: 'stop', reason });
    }

    restart(reason) {
        this.dispatch({ type: 'restart', reason });
    }

    jailHome() {
        return this.mode === 'dry' ? this.home.home : this.config.paths.user_home;
    }

    status() {
        return {
            ...describeState(this.state, this.now()),
            pids: { steam: this.children.steam?.pid ?? null, game: this.children.game?.pid ?? null },
            adopted: Boolean(this.children.steam?.adopted || this.children.game?.adopted),
            ipc: summarizePeer(this.ipcPeer),
            home: this.home?.home ?? null,
            account: this.accountView(),
            metrics: withMemory(this.metrics, this.memory),
            last_crash: this.lastCrash,
            logs: { structured: this.logger.file, steam: this.raw.steam.file, game: this.raw.game.file }
        };
    }

    waitFor(predicate, timeoutMs) {
        const test = typeof predicate === 'string' ? (state) => state.name === predicate : predicate;
        if (test(this.state))
            return Promise.resolve(this.state);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.off('transition', listener);
                reject(new Error(`${this.name}: timed out after ${timeoutMs}ms waiting (state ${this.state.name}: ${this.state.reason ?? ''})`));
            }, timeoutMs);
            const listener = () => {
                if (test(this.state)) {
                    clearTimeout(timer);
                    this.off('transition', listener);
                    resolve(this.state);
                }
            };
            this.on('transition', listener);
        });
    }

    queue(attempt, expected, work, onError) {
        this.chain = this.chain.then(async () => {
            if (this.state.attempt !== attempt || this.state.name !== expected)
                return;
            let event;
            try {
                event = await work();
            } catch (error) {
                this.logger.error(`${expected} failed: ${error.message}`);
                event = onError(error);
            }
            this.dispatch({ ...event, attempt });
        });
    }

    execute(effect, state) {
        if (this.detached)
            return;
        const attempt = state.attempt;
        switch (effect.type) {
        case 'check_login_ui':
            this.checkLoginUi(attempt);
            break;
        case 'webhelper_cleanup':
            this.webhelperCleanup();
            break;
        case 'request_slot':
            if (this.scheduler)
                this.scheduler.request(this.botId, attempt);
            else
                this.dispatch({ type: 'slot_granted', attempt });
            break;
        case 'prepare':
            this.queue(attempt, 'preparing', () => this.prepare(), (error) => ({ type: 'prepare_failed', error: error.message }));
            break;
        case 'acquire_display':
            this.queue(attempt, 'display', async () => {
                const display = await this.displays.acquire(this.botId);
                this.display = display.display;
                return { type: 'display_ready', display: display.display };
            }, (error) => ({ type: 'display_failed', error: error.message }));
            break;
        case 'spawn_steam':
            this.guard(attempt, 'steam_spawn_failed', () => this.spawnSteam(effect.display, attempt));
            break;
        case 'spawn_game':
            this.guard(attempt, 'game_spawn_failed', () => this.spawnGame(effect.steamid32, attempt));
            break;
        case 'kill':
            this.kill(effect.process, effect.signal);
            break;
        case 'release':
            this.chain = this.chain.then(() => this.release()).catch((error) => this.logger.error(`release failed: ${error.message}`));
            break;
        case 'set_timer':
            this.setTimer(effect.name, effect.ms, attempt);
            break;
        case 'clear_timers':
            this.clearTimers();
            break;
        default:
            this.logger.warn(`unknown effect ${effect.type}`);
        }
    }

    guard(attempt, failure, work) {
        try {
            work();
        } catch (error) {
            this.logger.error(`${failure}: ${error.message}`);
            this.dispatch({ type: failure, error: error.message, attempt });
        }
    }

    setTimer(name, ms, attempt) {
        clearTimeout(this.timers.get(name));
        this.timers.set(name, setTimeout(() => {
            this.timers.delete(name);
            this.dispatch({ type: 'timer', name, attempt });
        }, ms));
    }

    clearTimers() {
        for (const timer of this.timers.values())
            clearTimeout(timer);
        this.timers.clear();
    }

    async prepare() {
        if (this.mode !== 'dry' && !this.config.bots.real_launch)
            throw new Error('real launches are disabled (bots.real_launch is false until the supervised first real run, phase 7)');
        const found = accountFor(this.config, this.botId);
        if (!found.account)
            throw new Error(noAccountText(this.botId, found));
        const account = found.account;
        this.account = account;
        this.accountInfo = { generation: found.generation, file: path.basename(found.file), line: account.index };
        const discord = readWebhook(this.config);
        if (discord.error && this.noted.discord !== discord.error)
            this.logger.warn(discord.error);
        this.noted.discord = discord.error;
        this.webhook = discord.url;
        this.holding = true;
        const network = await this.resolveNetwork();
        await this.ensureTf2();
        if (this.config.steam.seed_mode === 'overlay')
            await this.rootctl.overlayMount(this.name);
        const log = (level, message) => this.logger[level](message);
        try {
            this.home = this.prepareHome(this.config, this.botId, { log, discord: discordLines(this.webhook, relaysChat(this.config, this.botId)) });
        } catch (error) {
            if (!['EACCES', 'EPERM'].includes(error.code))
                throw error;
            this.logger.warn(`bot home not writable (${error.message}); asking the root helper to chown it`);
            await this.rootctl.chownHome(this.name);
            this.home = this.prepareHome(this.config, this.botId, { log, discord: discordLines(this.webhook, relaysChat(this.config, this.botId)) });
        }
        if (!this.home.steamReady)
            throw new Error(this.home.steamReason || 'bot Steam root is not ready');
        if (!this.home.sdk64Ready)
            throw new Error(this.home.sdk64Reason || 'bot ~/.steam/sdk64 is not ready');
        if (this.clearCaches) {
            this.clearCaches = false;
            const removed = clearWebhelperCaches(this.home.steamRoot, this.ownRoots());
            this.logger.info(`cleared Steam webhelper caches: ${removed.join(', ') || 'none found'}`);
        }
        const vgui = vguiVersionProblem(this.config, [this.home.steamRoot, this.config.steam.shared_root]);
        if (vgui && this.noted.vgui !== vgui)
            this.logger.warn(vgui);
        this.noted.vgui = vgui;
        if (this.config.game.check_libraries) {
            const libraries = await checkLibrariesOnce(this.config, this.home.runtimeScript);
            if (!libraries.ok)
                throw new Error(libraries.missing ? `TF2 libraries not found by ldd: ${libraries.missing.join(', ')} (install them, or turn game.check_libraries off)` : `TF2 library check failed: ${libraries.error}`);
            if (libraries.skipped)
                this.logger.debug(`TF2 library check skipped: ${libraries.skipped}`);
        }
        if (this.resetSteam) {
            this.resetSteam = false;
            await this.runSteamReset();
        }
        const ipc = this.ipc ? await this.ipc.waitReady() : { ok: false, error: 'no IPC server configured' };
        if (!ipc.ok)
            throw new Error(`IPC server not ready: ${ipc.error}`);
        if (this.config.network.isolate) {
            if (this.uplink && this.uplink !== network.uplink)
                await this.rootctl.netnsDown(this.botId, this.uplink);
            this.uplink = network.uplink;
            await this.rootctl.netnsUp(this.botId, network.uplink);
        }
        this.logger.info(`prepared ${this.home.home}`, { account: account.index, generation: found.generation, discord: Boolean(this.webhook), overlay: this.home.overlayReady, runtime: Boolean(this.home.runtimeScript), uplink: this.uplink });
        return { type: 'prepared' };
    }

    async resolveNetwork() {
        const { isolate, require_vpn: requireVpn } = this.config.network;
        if (!isolate && !requireVpn)
            return null;
        const network = await resolveUplink(this.config.network);
        if (!network.ok)
            throw new Error(network.problem);
        if (network.warning)
            this.logger.warn(network.warning);
        else
            this.logger.info(`VPN interface ${network.uplink} is up${network.nordvpn ? ' and nordvpn status says Connected' : ''}`);
        return network;
    }

    async ensureTf2() {
        const tf2 = this.config.game.tf2_path;
        if (tf2InstallReady(tf2))
            return;
        if (!this.config.steam.steamapps_mount)
            throw new Error(`no tf_linux64 in ${tf2}: run sudo mount --bind ${this.config.steam.steamapps_source} /opt/steamapps, or turn steam.steamapps_mount on`);
        this.logger.info(`no tf_linux64 in ${tf2}; asking the root helper to bind the host steamapps onto /opt/steamapps`);
        await this.rootctl.steamappsMount();
        if (!tf2InstallReady(tf2))
            throw new Error(`still no tf_linux64 in ${tf2} after steamapps-mount; check STEAMAPPS_SOURCE in /etc/catpanel/root.conf and game.tf2_path`);
    }

    spawnLogged(kind, command, env, onLine, rawKind = kind) {
        this.raw[rawKind].mark(`${this.name} ${kind} spawn attempt=${this.state.attempt} argv0=${command.argv[0]}`);
        const spool = spoolPath(this.config, this.botId, kind);
        fs.mkdirSync(path.dirname(spool), { recursive: true, mode: 0o700 });
        fs.rmSync(spool, { force: true });
        const fd = fs.openSync(spool, 'a', 0o600);
        let child;
        try {
            child = spawn(command.argv[0], command.argv.slice(1), { env, stdio: ['ignore', fd, fd], detached: true });
        } finally {
            fs.closeSync(fd);
        }
        return { child, tail: this.tailSpool(spool, rawKind, onLine, 0) };
    }

    tailSpool(spool, rawKind, onLine, offset) {
        const raw = this.raw[rawKind];
        return tailFiles([spool], (line) => {
            raw.write(`${this.maskSecrets(line)}\n`);
            onLine(line);
        }, { intervalMs: 250, offsets: offset === null ? {} : { [spool]: offset }, truncateAbove: SPOOL_TRUNCATE_BYTES });
    }

    tailSteamLogs(onLine) {
        const logs = path.join(this.home.steamRoot, 'logs');
        return tailFiles(STEAM_LOG_FILES.map((name) => path.join(logs, name)), onLine, { intervalMs: 250 });
    }

    ownRoots() {
        return [this.home.home, ...(this.config.steam.seed_mode === 'overlay' ? [path.join(this.config.steam.overlay_dir, this.name)] : [])];
    }

    steamLineHandler(attempt, progress) {
        return (line) => {
            const result = progress.observe(line);
            if (!result)
                return;
            if (result.reset && this.config.steam.reset_on_runtime_error && !this.resetSteam) {
                this.resetSteam = true;
                this.logger.warn(`Steam reported: ${result.reason}; the next start runs steam --reset first`);
            }
            if (result.kind === 'steam_update_download' && this.noted.update !== attempt) {
                this.noted.update = attempt;
                this.logger.info('Steam is downloading an update; the login timeout starts again');
            }
            this.dispatch({ type: result.kind, steamid32: result.steamid32, reason: result.reason, attempt });
        };
    }

    steamSpec(display) {
        const steamPreload = steamPreloadValue({
            txtmodeEnabled: this.config.steam.txtmode.enabled,
            shimCandidates: txtmodeLibraryCandidates(this.config.steam, this.config.paths.cathook_root),
            extraPreload: this.config.steam.extra_preload
        });
        return steamSessionSpec(this.config, {
            botId: this.botId, jailName: this.name, botHome: this.home.home, jailHome: this.jailHome(),
            display, xauthority: '', steamPreload, account: this.account
        });
    }

    async runSteamReset() {
        const command = steamResetCommand(this.steamSpec(null));
        assertNoSecretInArgv(command.argv, this.account.password());
        this.logger.warn('running steam --reset in the jail, with no network, before this start');
        const { child, tail } = this.spawnLogged('reset', command, { ...this.baseEnv(), ...command.env }, () => {}, 'steam');
        const result = await new Promise((resolve) => {
            const timer = setTimeout(() => {
                try {
                    process.kill(-child.pid, 'SIGKILL');
                } catch {
                }
                resolve({ timed_out: true });
            }, this.config.steam.reset_timeout_seconds * 1000);
            child.on('error', (error) => {
                clearTimeout(timer);
                resolve({ error: error.message });
            });
            child.on('exit', (code, signal) => {
                clearTimeout(timer);
                resolve({ code, signal });
            });
        });
        tail.stop();
        fs.rmSync(spoolPath(this.config, this.botId, 'reset'), { force: true });
        this.logger.info('steam --reset finished', result);
    }

    checkLoginUi(attempt) {
        if (fs.existsSync(path.join(this.home.steamRoot, 'logs', 'steamui_login.txt'))) {
            this.logger.info('Steam login UI appeared (logs/steamui_login.txt)');
            return;
        }
        this.clearCaches = true;
        this.dispatch({ type: 'steam_login_ui_missing', attempt });
    }

    webhelperCleanup() {
        const root = this.children.steam?.pid;
        if (!root)
            return;
        let table;
        try {
            table = readProcTable();
        } catch (error) {
            this.logger.warn(`webhelper cleanup skipped: ${error.message}`);
            return;
        }
        const keep = new Set(this.children.game?.pid ? processTree(table, this.children.game.pid) : []);
        const { main, extras } = webhelperExtras(table, root, { comm: procComm, keep });
        if (!main) {
            this.logger.info('webhelper cleanup: no steamwebhelper in the Steam process tree');
            return;
        }
        let killed = 0;
        for (const pid of extras) {
            try {
                process.kill(pid, 'SIGKILL');
                killed += 1;
            } catch {
            }
        }
        this.logger.info(`webhelper cleanup: killed ${killed} extra steamwebhelper process(es) and left the main one running`, { main });
    }

    maskSecrets(line) {
        const secrets = this.account ? [[this.account.password(), '<password>'], [this.account.login, '<login>']] : [];
        return maskText(line, [...secrets, ...webhookMasks(this.webhook)]);
    }

    accountView() {
        if (this.holding && this.accountInfo)
            return { ...this.accountInfo };
        try {
            return { generation: generationOf(this.config, this.botId), file: null, line: null };
        } catch (error) {
            return { generation: null, file: null, line: null, error: error.message };
        }
    }

    banView() {
        return { botId: this.botId, name: this.name, state: this.state.name, steamid32: this.ipcPeer?.friendid || this.state.steamid32 || null, generation: this.accountInfo?.generation ?? 0 };
    }

    baseEnv() {
        return { PATH: process.env.PATH, HOME: this.jailHome(), ...this.extraEnv };
    }

    spawnSteam(display, attempt) {
        const spec = this.steamSpec(display);
        const command = steamSessionCommand(spec);
        assertNoSecretInArgv(command.argv, this.account.password());
        this.logger.debug('steam argv', { argv: command.argv });
        this.killed.steam = false;
        this.steamArgv = command.argv;
        if (this.config.steam.clear_logs) {
            const cleared = clearSteamLogs(this.home.steamRoot, this.ownRoots());
            if (cleared.skipped)
                this.logger.warn(`old Steam logs not cleared: ${cleared.skipped}`);
            else if (cleared.removed.length)
                this.logger.debug(`cleared ${cleared.removed.length} old Steam log file(s)`, { files: cleared.removed });
        }
        const onLine = this.steamLineHandler(attempt, createSteamProgress());
        const { child, tail } = this.spawnLogged('steam', command, { ...this.baseEnv(), ...command.env }, onLine);
        this.children.steam = child;
        this.tails.steam = tail;
        this.tailer = this.tailSteamLogs(onLine);
        child.on('error', (error) => this.logger.error(`Steam spawn error: ${error.message}`));
        child.on('exit', (code, signal) => {
            tail.stop();
            if (this.tails.steam === tail)
                this.tails.steam = null;
            this.tailer?.stop();
            this.tailer = null;
            if (this.children.steam === child)
                this.children.steam = null;
            this.logger.info(`Steam session exited`, { pid: child.pid, code, signal });
            this.afterExit('steam', { code, signal, attempt, pid: child.pid });
        });
        this.logger.info(`spawned Steam session`, { pid: child.pid, display, netns: spec.netns });
        this.ipcInjected = this.config.jail.private_dev ? null : attempt;
        this.dispatch({ type: 'steam_spawned', pid: child.pid, attempt });
        this.saveRecord();
        if (this.config.jail.private_dev)
            this.injectIpc(attempt);
    }

    async injectIpc(attempt, { timeoutMs = 15000, intervalMs = 250 } = {}) {
        const deadline = Date.now() + timeoutMs;
        const current = () => this.state.attempt === attempt && ['steam_starting', 'steam_ready', 'game_starting'].includes(this.state.name);
        let lastError = null;
        while (current() && Date.now() < deadline) {
            try {
                await this.rootctl.ipcInject(this.name);
                if (current()) {
                    this.ipcInjected = attempt;
                    this.logger.info(`IPC segment visible in jail ${this.name}`);
                }
                return;
            } catch (error) {
                lastError = error;
                await new Promise((resolve) => setTimeout(resolve, intervalMs));
            }
        }
        if (current())
            this.dispatch({ type: 'ipc_failed', error: lastError ? lastError.message : 'timed out', attempt });
    }

    spawnGame(steamid32, attempt) {
        if (this.ipcInjected !== attempt)
            throw new Error(`IPC segment is not in jail ${this.name} yet (ipc-inject has not succeeded)`);
        const library = resolveCathookLibrary(this.config);
        if (!library)
            throw new Error(`cathook library not found; tried ${cathookLibraryCandidates(this.config).join(', ')}`);
        const jailHome = this.jailHome();
        const launch = gameLaunchPath(this.config, { botHome: this.home.home, jailHome, overlayReady: this.home.overlayReady });
        if (!fs.existsSync(path.join(launch.host, 'tf_linux64')))
            throw new Error(`no tf_linux64 in ${launch.host}`);
        const consoleFile = this.config.game.console_log && this.config.game.tf2_overlay && this.home.overlayReady ? path.join(launch.host, 'tf', 'console.log') : null;
        this.consoleFile = consoleFile;
        if (consoleFile) {
            if (fs.lstatSync(consoleFile, { throwIfNoEntry: false })?.isSymbolicLink())
                fs.unlinkSync(consoleFile);
            fs.writeFileSync(consoleFile, '');
        }
        const staged = stagePreload({ source: library, home: this.home.home });
        this.stagedPreload = staged.path;
        const lineBuffer = lineBufferLibrary(this.config);
        if (this.config.game.line_buffered && !lineBuffer)
            this.logger.warn(`game.line_buffered: no libstdbuf.so (${this.config.game.line_buffer_library ?? LINE_BUFFER_CANDIDATES.join(', ')}); TF2 output reaches the log in 4 KiB blocks`);
        this.killed.game = false;
        this.gameHostPid = null;
        this.gameSpawnedAt = this.now();
        this.gameBinaryPath = path.resolve(launch.host, this.config.game.binary);
        const context = {
            botId: this.botId,
            name: this.name,
            gamePath: launch.jail,
            runtimeScript: this.home.runtimeScript ? jailPath(this.home.runtimeScript, this.home.home, jailHome) : null,
            steamid32: steamid32 ?? '',
            preload: tf2Preload(jailPath(staged.path, this.home.home, jailHome), [...this.config.steam.extra_preload, ...(lineBuffer ? [lineBuffer] : [])]),
            lineBuffered: Boolean(lineBuffer),
            consoleLog: Boolean(consoleFile),
            display: this.display,
            xauthority: '',
            lavapipePresent: fs.existsSync(this.config.game.lavapipe_icd)
        };
        if (this.config.game.launch_mode === 'steam')
            return this.spawnGameViaSteam(steamid32, attempt, { context, consoleFile, library, staged, launch });
        const script = tf2Script(this.config, context);
        const command = gameJoinCommand({ firejail: this.config.jail.firejail, jailName: this.name, script });
        assertNoSecretInArgv(command.argv, this.account.password());
        this.gameArgv = command.argv;
        this.logger.debug('game argv', { argv: command.argv, library, staged: staged.path, swept: staged.swept });
        let fatal = null;
        const { child, tail } = this.spawnLogged('game', command, this.baseEnv(), (line) => {
            if (!fatal && GAME_STARTUP_FATAL_PATTERNS.some((pattern) => line.includes(pattern)))
                fatal = line;
        });
        this.children.game = child;
        this.tails.game = tail;
        this.gameKey = `${attempt}:${child.pid}`;
        this.consoleTailer?.stop();
        this.consoleTailer = consoleFile ? tailFiles([consoleFile], (line) => this.raw.game.write(`console: ${this.maskSecrets(line)}\n`), { intervalMs: 250, fromStart: true }) : null;
        this.gameAttempt = attempt;
        child.on('error', (error) => this.logger.error(`TF2 spawn error: ${error.message}`));
        child.on('exit', (code, signal) => {
            tail.stop();
            if (this.tails.game === tail)
                this.tails.game = null;
            const peer = this.ipcPeer;
            if (this.children.game === child) {
                this.children.game = null;
                this.gameKey = null;
                this.ipcPeer = null;
            }
            this.logger.info(`TF2 exited`, { pid: child.pid, code, signal, fatal });
            this.afterExit('game', { code, signal, attempt, pid: child.pid, peer, fatal });
        });
        this.logger.info(`spawned TF2`, { pid: child.pid, library, preload: staged.path, game_path: launch.host });
        this.dispatch({ type: 'game_spawned', pid: child.pid, attempt });
        this.saveRecord();
    }

    kill(processName, signal) {
        const child = this.children[processName];
        if (!child?.pid)
            return;
        this.killed[processName] = true;
        let group = true;
        if (child.viaSteam || child.adopted) {
            try {
                group = parseProcStat(fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8'))?.pgrp === child.pid;
            } catch {
                group = false;
            }
        }
        try {
            if (group) {
                process.kill(-child.pid, signal);
                this.logger.info(`sent ${signal} to ${processName} process group ${child.pid}`);
            } else {
                const table = readFullProcTable();
                const pids = table.has(child.pid) ? processTree(table, child.pid) : [child.pid];
                for (const pid of pids.reverse()) {
                    try {
                        process.kill(pid, signal);
                    } catch (error) {
                        if (error.code !== 'ESRCH')
                            throw error;
                    }
                }
                this.logger.info(`sent ${signal} to ${processName} ${child.pid} and its ${pids.length - 1} child process(es)`);
            }
        } catch (error) {
            if (error.code !== 'ESRCH')
                this.logger.error(`kill ${processName} failed: ${error.message}`);
        }
    }

    afterExit(kind, { code = null, signal = null, attempt, pid = null, peer = null, fatal = null, unknown = false }) {
        const event = { type: `${kind}_exited`, code, signal, attempt };
        const crashed = !this.killed[kind] && (unknown || signal !== null || (code !== null && code !== 0));
        if (!crashed || !this.config.crash.enabled || this.detached) {
            this.dispatch(event);
            return;
        }
        this.captureCrash(kind, { code, signal, attempt, pid, peer, fatal, unknown })
            .catch((error) => this.logger.warn(`crash bundle for ${kind === 'game' ? 'TF2' : 'Steam'} not written: ${error.message}`))
            .finally(() => this.dispatch(event));
    }

    copyCathookLog() {
        const dir = this.config.game.cathook_log_dir.replace(/\/+$/, '');
        const script = `f=$(ls -t "${bashDoubleQuoteEscape(dir)}/"cathook-*.log 2>/dev/null | head -n 1); [ -n "$f" ] && tail -c 4194304 "$f"`;
        const command = gameJoinCommand({ firejail: this.config.jail.firejail, jailName: this.name, script });
        return new Promise((resolve) => {
            execFile(command.argv[0], command.argv.slice(1), { encoding: 'utf8', timeout: 10000, maxBuffer: 4325376, env: this.baseEnv() }, (error, stdout) => resolve(stdout ? stdout : null));
        });
    }

    async captureCrash(kind, { code, signal, attempt, pid, peer, fatal, unknown }) {
        const at = this.now();
        const cathook = kind === 'game' ? await this.copyCathookLog() : null;
        const lines = this.config.crash.log_lines;
        const summary = {
            bot: this.name,
            kind,
            at,
            code,
            signal,
            exit_known: !unknown,
            state: this.state.name,
            attempt,
            failures_in_window: describeState(this.state, at).failures_in_window ?? null,
            launch_mode: this.config.game.launch_mode,
            pid,
            game_pid: kind === 'game' ? this.gameHostPid : null,
            game_started_at: kind === 'game' && this.gameSpawnedAt ? new Date(this.gameSpawnedAt).toISOString() : null,
            fatal_line: fatal ? this.maskSecrets(fatal) : null,
            ipc: peer ? summarizePeer(peer) : null,
            account: this.accountView(),
            argv: (kind === 'game' ? this.gameArgv : this.steamArgv)?.map((arg) => this.maskSecrets(String(arg))) ?? null
        };
        const bundle = writeBundle(this.config, this.name, summary, {
            'game.log': tailLines(this.raw.game.file, lines),
            'steam.log': tailLines(this.raw.steam.file, lines),
            'cathook.log': cathook ? this.maskSecrets(capText(cathook)) : null
        });
        this.lastCrash = { id: bundle.id, kind, at: new Date(at).toISOString(), code, signal };
        this.logger.warn(`${kind === 'game' ? 'TF2' : 'Steam'} ended unexpectedly (${unknown ? 'exit status unknown' : `code ${code}, signal ${signal}`}); crash bundle ${bundle.dir}${cathook ? ' with the cathook log' : ''}`, { crash: bundle.id });
        pruneBundles(this.config, this.name);
        if (kind === 'game' && this.config.game.gdb_crash_reports) {
            let binary = this.gameBinaryPath;
            try {
                binary = fs.realpathSync(binary);
            } catch {
            }
            queueGdbReport({ dir: bundle.dir, pid: summary.game_pid, since: this.gameSpawnedAt ?? at - 600000, binary, keepCore: this.config.game.core_dumps }, (result) => {
                if (result?.error)
                    this.logger.warn(`gdb crash report failed: ${result.error}`);
                else
                    this.logger.info(`gdb crash report written to ${path.join(bundle.dir, 'gdb.txt')}${result?.core ? ', with the core' : ''}`);
            });
        }
        return bundle;
    }

    spawnGameViaSteam(steamid32, attempt, { context, consoleFile, library, staged, launch }) {
        const options = steamLaunchOptions(this.config, context);
        const written = writeTf2LaunchOptions(this.home.steamRoot, steamid32, options, this.ownRoots());
        for (const problem of written.problems)
            this.logger.warn(problem);
        if (!written.written.length)
            throw new Error(`no Steam userdata in ${path.join(this.home.steamRoot, 'userdata')} to hold TF2's launch options`);
        const launcher = expandHome(this.config.steam.launcher, this.jailHome());
        const command = gameJoinCommand({ firejail: this.config.jail.firejail, jailName: this.name, script: applaunchScript({ launcher, display: this.display }) });
        assertNoSecretInArgv(command.argv, this.account.password());
        this.gameArgv = [...command.argv, `launch options: ${options}`];
        this.logger.debug('steam -applaunch argv', { argv: command.argv, library, staged: staged.path, localconfig: written.written });
        const { child, tail } = this.spawnLogged('game', command, this.baseEnv(), () => {});
        this.tails.game = tail;
        this.gameAttempt = attempt;
        this.consoleTailer?.stop();
        this.consoleTailer = consoleFile ? tailFiles([consoleFile], (line) => this.raw.game.write(`console: ${this.maskSecrets(line)}\n`), { intervalMs: 250, fromStart: true }) : null;
        child.on('error', (error) => this.logger.error(`steam -applaunch spawn error: ${error.message}`));
        child.on('exit', (code, signal) => this.logger.info('steam -applaunch 440 returned', { pid: child.pid, code, signal }));
        this.logger.info(`asked Steam to start TF2 (launch options in ${written.written.length} localconfig.vdf)`, { library, preload: staged.path, game_path: launch.host });
        const deadline = this.now() + this.config.game.steam_launch_timeout_seconds * 1000;
        clearInterval(this.findTimer);
        this.findTimer = setInterval(() => {
            if (this.state.attempt !== attempt || this.state.name !== 'game_starting' || this.children.game) {
                clearInterval(this.findTimer);
                this.findTimer = null;
                return;
            }
            let found = null;
            try {
                found = findInTree(readFullProcTable(), this.children.steam?.pid, 'tf_linux64');
            } catch {
            }
            if (found) {
                clearInterval(this.findTimer);
                this.findTimer = null;
                this.children.game = { pid: found.pid, start: found.starttime, adopted: true, viaSteam: true };
                this.gameKey = `${attempt}:${found.pid}`;
                this.gameHostPid = found.pid;
                this.logger.info('Steam started TF2', { pid: found.pid });
                this.dispatch({ type: 'game_spawned', pid: found.pid, attempt });
                this.watchAdopted();
                this.saveRecord();
            } else if (this.now() > deadline) {
                clearInterval(this.findTimer);
                this.findTimer = null;
                const error = `Steam did not start tf_linux64 within ${this.config.game.steam_launch_timeout_seconds} s of -applaunch 440`;
                this.logger.error(`game_spawn_failed: ${error}`);
                this.dispatch({ type: 'game_spawn_failed', error, attempt });
            }
        }, 1000);
        this.findTimer.unref?.();
    }

    async release() {
        clearInterval(this.adoptWatch);
        this.adoptWatch = null;
        clearInterval(this.findTimer);
        this.findTimer = null;
        this.metrics = null;
        this.memory = null;
        for (const kind of ['steam', 'game']) {
            this.tails[kind]?.stop();
            this.tails[kind] = null;
            fs.rmSync(spoolPath(this.config, this.botId, kind), { force: true });
        }
        this.tailer?.stop();
        this.tailer = null;
        this.consoleTailer?.stop();
        this.consoleTailer = null;
        if (this.stagedPreload) {
            fs.rmSync(this.stagedPreload, { force: true });
            this.stagedPreload = null;
        }
        await this.displays.release(this.botId);
        this.display = null;
        if (this.uplink) {
            const uplink = this.uplink;
            this.uplink = null;
            await this.rootctl.netnsDown(this.botId, uplink);
        }
        if (this.config.steam.seed_mode === 'overlay' && this.home)
            await this.rootctl.overlayUmount(this.name);
        this.consoleFile = null;
        this.holding = false;
        this.removeRecord();
        this.logger.debug('released display, network and staged preload');
    }

    wanted() {
        const state = this.state;
        if (state.name === 'stopping')
            return ['restart', 'backoff'].includes(state.next?.name);
        return WANTED.has(state.name);
    }

    childEntry(kind) {
        const child = this.children[kind];
        if (!child?.pid)
            return null;
        if (child.start === undefined)
            child.start = processStart(child.pid);
        return child.start === null ? null : { pid: child.pid, start: child.start };
    }

    recordState(extra = {}) {
        const state = this.state;
        return {
            version: RECORD_VERSION,
            bot_id: this.botId,
            saved_at: new Date(this.now()).toISOString(),
            clean: false,
            wanted: this.wanted(),
            state: { name: state.name, since: state.since, attempt: state.attempt, failures: state.failures, steamid32: state.steamid32, display: state.display },
            processes: { steam: this.childEntry('steam'), game: this.childEntry('game') },
            game_key: this.gameKey,
            uplink: this.uplink,
            staged_preload: this.stagedPreload,
            console_file: this.consoleFile,
            home: this.home,
            ...extra
        };
    }

    saveRecord(extra) {
        try {
            writeRecord(this.recordFile, this.recordState(extra));
        } catch (error) {
            this.logger.warn(`could not save ${this.recordFile}: ${error.message}`);
        }
    }

    removeRecord() {
        fs.rmSync(this.recordFile, { force: true });
    }

    canDetach() {
        return !this.detached && KEPT.has(this.state.name);
    }

    detach() {
        if (!this.canDetach())
            return false;
        this.clearTimers();
        clearInterval(this.adoptWatch);
        this.adoptWatch = null;
        const spool = {};
        for (const kind of ['steam', 'game']) {
            const tail = this.tails[kind];
            if (tail) {
                tail.stop();
                spool[kind] = Object.values(tail.offsets())[0] ?? null;
            }
            const child = this.children[kind];
            if (child && !child.adopted) {
                child.removeAllListeners('exit');
                child.unref();
            }
        }
        this.tailer?.stop();
        this.consoleTailer?.stop();
        this.saveRecord({ clean: true, spool });
        this.detached = true;
        this.logger.info(`left ${this.state.name} for the next panel`, { pids: { steam: this.children.steam?.pid ?? null, game: this.children.game?.pid ?? null } });
        return true;
    }

    adoptDisplay(display) {
        const number = Number.parseInt(String(display).replace(/^:/, ''), 10);
        if (!Number.isSafeInteger(number))
            return null;
        try {
            this.display = this.displays.adopt(this.botId, number)?.display ?? null;
        } catch (error) {
            this.logger.warn(`display ${display} not adopted: ${error.message}`);
            this.display = null;
        }
        return this.display;
    }

    async adopt() {
        const record = readRecord(this.recordFile);
        if (!record || record.bot_id !== this.botId || this.state.name !== 'idle')
            return null;
        const steam = processAlive(record.processes?.steam) ? record.processes.steam : null;
        const game = processAlive(record.processes?.game) ? record.processes.game : null;
        this.holding = true;
        this.home = record.home ?? null;
        this.uplink = record.uplink ?? null;
        this.stagedPreload = record.staged_preload ?? null;
        this.consoleFile = record.console_file ?? null;
        try {
            const found = accountFor(this.config, this.botId);
            this.account = found.account;
            this.accountInfo = found.account ? { generation: found.generation, file: path.basename(found.file), line: found.account.index } : null;
            this.webhook = readWebhook(this.config).url;
        } catch {
            this.account = null;
        }
        const display = record.state.display ? this.adoptDisplay(record.state.display) : null;
        const resume = Boolean(steam && game && record.state.name === 'running' && this.account && this.home && display);
        if (steam)
            this.children.steam = { pid: steam.pid, start: steam.start, adopted: true };
        if (game)
            this.children.game = { pid: game.pid, start: game.start, adopted: true };
        if (resume)
            this.resumeOutput(record, game);
        if (steam || game)
            this.watchAdopted();
        const wanted = Boolean(record.wanted && (this.mode === 'dry' || this.config.bots.real_launch));
        const reason = resume
            ? `adopted after a panel restart (Steam pid ${steam.pid}, TF2 pid ${game.pid})`
            : `the panel restarted while ${this.name} was ${record.state.name}${steam || game ? '; stopping what is left of it' : ''}${wanted ? ' and starting it again' : ''}`;
        this.logger.info(reason);
        this.dispatch({ type: 'adopt', restore: record.state, processes: { steam: Boolean(steam), game: Boolean(game) }, resume, wanted, reason });
        return { bot: this.name, resumed: resume, previous: record.state.name };
    }

    resumeOutput(record, game) {
        const attempt = record.state.attempt;
        const offsets = record.clean ? record.spool ?? {} : {};
        const onLine = this.steamLineHandler(attempt, createSteamProgress({ ready: true }));
        this.raw.steam.mark(`${this.name} adopted after a panel restart attempt=${attempt}`);
        this.raw.game.mark(`${this.name} adopted after a panel restart attempt=${attempt}`);
        this.tails.steam = this.tailSpool(spoolPath(this.config, this.botId, 'steam'), 'steam', onLine, offsets.steam ?? null);
        this.tailer = this.tailSteamLogs(onLine);
        this.tails.game = this.tailSpool(spoolPath(this.config, this.botId, 'game'), 'game', () => {}, offsets.game ?? null);
        if (this.consoleFile)
            this.consoleTailer = tailFiles([this.consoleFile], (line) => this.raw.game.write(`console: ${this.maskSecrets(line)}\n`), { intervalMs: 250 });
        this.gameKey = record.game_key ?? `${attempt}:${game.pid}`;
        this.gameAttempt = attempt;
        this.ipcInjected = attempt;
        const now = this.now();
        this.ipcTrack = { gameKey: this.gameKey, readyAt: now, seenAt: now, identityMissingSince: null };
    }

    watchAdopted() {
        clearInterval(this.adoptWatch);
        this.adoptWatch = setInterval(() => this.checkAdopted(), 1000);
        this.adoptWatch.unref?.();
    }

    checkAdopted() {
        let alive = 0;
        for (const kind of ['steam', 'game']) {
            const child = this.children[kind];
            if (!child?.adopted)
                continue;
            if (processAlive(child)) {
                alive += 1;
                continue;
            }
            this.children[kind] = null;
            this.tails[kind]?.stop();
            this.tails[kind] = null;
            if (kind === 'steam') {
                this.tailer?.stop();
                this.tailer = null;
            } else {
                this.gameKey = null;
                this.ipcPeer = null;
                this.consoleTailer?.stop();
                this.consoleTailer = null;
            }
            this.logger.info(`${child.viaSteam ? 'Steam-started' : 'adopted'} ${kind === 'steam' ? 'Steam session' : 'TF2'} exited`, { pid: child.pid });
            this.afterExit(kind, { attempt: this.state.attempt, pid: child.pid, unknown: true });
        }
        if (!alive) {
            clearInterval(this.adoptWatch);
            this.adoptWatch = null;
        }
    }

    processRoots() {
        return [this.children.steam?.pid, this.children.game?.pid].filter(Boolean);
    }

    observeIpc(peer, now = this.now()) {
        const gameKey = this.children.game ? this.gameKey : null;
        this.ipcPeer = gameKey ? peer ?? null : null;
        const before = this.ipcTrack;
        const { track, ready, lost } = trackIpc(this.ipcTrack, { now, gameKey, peer: this.ipcPeer, policy: this.ipcPolicy });
        this.ipcTrack = track;
        if (peer?.host_pid && gameKey)
            this.gameHostPid = peer.host_pid;
        if (peer && gameKey && (!before || before.gameKey !== gameKey || !before.readyAt))
            this.logger.info(`IPC peer ${peer.id} matched`, { pid: peer.host_pid, name: peer.name, friendid: peer.friendid });
        if (ready)
            this.dispatch({ type: 'game_ready', source: ready, attempt: this.gameAttempt });
        if (lost) {
            if (this.config.ipc.restart_unresponsive) {
                this.logger.warn(lost);
                this.dispatch({ type: 'ipc_lost', reason: lost, attempt: this.gameAttempt });
            } else if (this.noted.unresponsive !== this.gameKey) {
                this.noted.unresponsive = this.gameKey;
                this.logger.warn(`${lost}; left running because ipc.restart_unresponsive is off`);
            }
        }
    }

    close() {
        this.clearTimers();
        clearInterval(this.adoptWatch);
        clearInterval(this.findTimer);
        this.raw.steam.close();
        this.raw.game.close();
        this.logger.close();
    }
}
