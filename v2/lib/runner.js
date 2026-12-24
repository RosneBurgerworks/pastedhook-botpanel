import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Supervisor, policyFromConfig, describeState } from './supervisor.js';
import { readAccounts, accountForBot } from './accounts.js';
import { prepareBotHome, tf2InstallReady } from './home.js';
import { resolveUplink } from './network.js';
import { steamSessionCommand, gameJoinCommand, jailPath, assertNoSecretInArgv } from './jail.js';
import { steamSessionSpec, steamPreloadValue, txtmodeLibraryCandidates, createSteamProgress, STEAM_LOG_FILES } from './steam.js';
import { tf2Script, tf2Preload, gameLaunchPath, resolveCathookLibrary, cathookLibraryCandidates, stagePreload, lineBufferLibrary, LINE_BUFFER_CANDIDATES, GAME_STARTUP_FATAL_PATTERNS } from './game.js';
import { createRawLog } from './log.js';
import { lineSplitter, tailFiles } from './tail.js';
import { botName } from './paths.js';
import { ipcPolicy, summarizePeer, trackIpc } from './ipc.js';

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
        this.uplink = null;
        this.consoleTailer = null;
        this.stagedPreload = null;
        this.tailer = null;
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
            this.emit('transition', entry);
        });
        this.supervisor.on('effect', (effect, state) => this.execute(effect, state));
    }

    get state() {
        return this.supervisor.state;
    }

    dispatch(event) {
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
            ipc: summarizePeer(this.ipcPeer),
            home: this.home?.home ?? null,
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
        const attempt = state.attempt;
        switch (effect.type) {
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
        const accounts = readAccounts(this.config.paths.accounts_file);
        const account = accountForBot(accounts, this.botId);
        if (!account)
            throw new Error(`no account for ${this.name} in ${this.config.paths.accounts_file} (${accounts.length} accounts)`);
        this.account = account;
        const network = await this.resolveNetwork();
        await this.ensureTf2();
        if (this.config.steam.seed_mode === 'overlay')
            await this.rootctl.overlayMount(this.name);
        const log = (level, message) => this.logger[level](message);
        try {
            this.home = this.prepareHome(this.config, this.botId, { log });
        } catch (error) {
            if (!['EACCES', 'EPERM'].includes(error.code))
                throw error;
            this.logger.warn(`bot home not writable (${error.message}); asking the root helper to chown it`);
            await this.rootctl.chownHome(this.name);
            this.home = this.prepareHome(this.config, this.botId, { log });
        }
        if (!this.home.steamReady)
            throw new Error(this.home.steamReason || 'bot Steam root is not ready');
        if (!this.home.sdk64Ready)
            throw new Error(this.home.sdk64Reason || 'bot ~/.steam/sdk64 is not ready');
        const ipc = this.ipc ? await this.ipc.waitReady() : { ok: false, error: 'no IPC server configured' };
        if (!ipc.ok)
            throw new Error(`IPC server not ready: ${ipc.error}`);
        if (this.config.network.isolate) {
            if (this.uplink && this.uplink !== network.uplink)
                await this.rootctl.netnsDown(this.botId, this.uplink);
            this.uplink = network.uplink;
            await this.rootctl.netnsUp(this.botId, network.uplink);
        }
        this.logger.info(`prepared ${this.home.home}`, { account: account.index, overlay: this.home.overlayReady, runtime: Boolean(this.home.runtimeScript), uplink: this.uplink });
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

    spawnLogged(kind, command, env, onLine) {
        const raw = this.raw[kind];
        raw.mark(`${this.name} ${kind} spawn attempt=${this.state.attempt} argv0=${command.argv[0]}`);
        const child = spawn(command.argv[0], command.argv.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
        const splitter = lineSplitter((line) => {
            raw.write(`${this.maskSecrets(line)}\n`);
            onLine(line);
        });
        for (const stream of [child.stdout, child.stderr])
            stream.on('data', (chunk) => splitter.push(chunk));
        return { child, splitter };
    }

    maskSecrets(line) {
        let text = line;
        const secrets = this.account ? [[this.account.password(), '<password>'], [this.account.login, '<login>']] : [];
        for (const [secret, mask] of secrets) {
            if (secret && secret.length >= 3 && text.includes(secret))
                text = text.split(secret).join(mask);
        }
        return text;
    }

    baseEnv() {
        return { PATH: process.env.PATH, HOME: this.jailHome(), ...this.extraEnv };
    }

    spawnSteam(display, attempt) {
        const steamPreload = steamPreloadValue({
            txtmodeEnabled: this.config.steam.txtmode.enabled,
            shimCandidates: txtmodeLibraryCandidates(this.config.steam, this.config.paths.cathook_root),
            extraPreload: this.config.steam.extra_preload
        });
        const spec = steamSessionSpec(this.config, {
            botId: this.botId, jailName: this.name, botHome: this.home.home, jailHome: this.jailHome(),
            display, xauthority: '', steamPreload, account: this.account
        });
        const command = steamSessionCommand(spec);
        assertNoSecretInArgv(command.argv, this.account.password());
        this.logger.debug('steam argv', { argv: command.argv });
        const progress = createSteamProgress();
        const onLine = (line) => {
            const result = progress.observe(line);
            if (result)
                this.dispatch({ type: result.kind, steamid32: result.steamid32, reason: result.reason, attempt });
        };
        const { child, splitter } = this.spawnLogged('steam', command, { ...this.baseEnv(), ...command.env }, onLine);
        this.children.steam = child;
        const logs = path.join(this.home.steamRoot, 'logs');
        this.tailer = tailFiles(STEAM_LOG_FILES.map((name) => path.join(logs, name)), onLine, { intervalMs: 250 });
        child.on('error', (error) => this.logger.error(`Steam spawn error: ${error.message}`));
        child.on('exit', (code, signal) => {
            splitter.flush();
            this.tailer?.stop();
            this.tailer = null;
            if (this.children.steam === child)
                this.children.steam = null;
            this.logger.info(`Steam session exited`, { pid: child.pid, code, signal });
            this.dispatch({ type: 'steam_exited', code, signal, attempt });
        });
        this.logger.info(`spawned Steam session`, { pid: child.pid, display, netns: spec.netns });
        this.ipcInjected = this.config.jail.private_dev ? null : attempt;
        this.dispatch({ type: 'steam_spawned', pid: child.pid, attempt });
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
        const script = tf2Script(this.config, {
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
        });
        const command = gameJoinCommand({ firejail: this.config.jail.firejail, jailName: this.name, script });
        assertNoSecretInArgv(command.argv, this.account.password());
        this.logger.debug('game argv', { argv: command.argv, library, staged: staged.path, swept: staged.swept });
        let fatal = null;
        const { child, splitter } = this.spawnLogged('game', command, this.baseEnv(), (line) => {
            if (!fatal && GAME_STARTUP_FATAL_PATTERNS.some((pattern) => line.includes(pattern)))
                fatal = line;
        });
        this.children.game = child;
        this.gameKey = `${attempt}:${child.pid}`;
        this.consoleTailer?.stop();
        this.consoleTailer = consoleFile ? tailFiles([consoleFile], (line) => this.raw.game.write(`console: ${this.maskSecrets(line)}\n`), { intervalMs: 250, fromStart: true }) : null;
        this.gameAttempt = attempt;
        child.on('error', (error) => this.logger.error(`TF2 spawn error: ${error.message}`));
        child.on('exit', (code, signal) => {
            splitter.flush();
            if (this.children.game === child) {
                this.children.game = null;
                this.gameKey = null;
                this.ipcPeer = null;
            }
            this.logger.info(`TF2 exited`, { pid: child.pid, code, signal, fatal });
            this.dispatch({ type: 'game_exited', code, signal, attempt });
        });
        this.logger.info(`spawned TF2`, { pid: child.pid, library, preload: staged.path, game_path: launch.host });
        this.dispatch({ type: 'game_spawned', pid: child.pid, attempt });
    }

    kill(processName, signal) {
        const child = this.children[processName];
        if (!child?.pid)
            return;
        try {
            process.kill(-child.pid, signal);
            this.logger.info(`sent ${signal} to ${processName} process group ${child.pid}`);
        } catch (error) {
            if (error.code !== 'ESRCH')
                this.logger.error(`kill ${processName} failed: ${error.message}`);
        }
    }

    async release() {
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
        this.logger.debug('released display, network and staged preload');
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
        if (peer && gameKey && (!before || before.gameKey !== gameKey || !before.readyAt))
            this.logger.info(`IPC peer ${peer.id} matched`, { pid: peer.host_pid, name: peer.name, friendid: peer.friendid });
        if (ready)
            this.dispatch({ type: 'game_ready', source: ready, attempt: this.gameAttempt });
        if (lost) {
            this.logger.warn(lost);
            this.dispatch({ type: 'ipc_lost', reason: lost, attempt: this.gameAttempt });
        }
    }

    close() {
        this.clearTimers();
        this.raw.steam.close();
        this.raw.game.close();
        this.logger.close();
    }
}
