import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBotSystem } from './system.js';
import { pidAlive } from './display.js';
import { botIdFromName } from './paths.js';
import { VERSION } from './version.js';
import { fileURLToPath } from 'node:url';
import { createWeb, staticRoutes } from './web.js';
import { readTail } from './log.js';
import { IpcError, prepareCommand } from './ipc.js';
import { readAccounts } from './accounts.js';
import { accountFor, generationOf, noAccountText, parseGeneration, setGeneration, MAX_GENERATION } from './generations.js';
import { readWebhook, validWebhook, webhookId } from './discord.js';
import { API_KEY_PATTERN, readApiKey } from './bans.js';
import { removeSecretFile, writeSecretFile } from './secrets.js';
import { listBundles, readBundle, tailLines } from './crash.js';
import { botConfigText, installBotConfig } from './game.js';
import { updateConfigFile } from './config.js';
import { applySettings, describeSettings, settingsText } from './settings.js';
import { CONFIRM_RESTART_ALL, parseBotSelection, selectionText } from '../web/view.js';

const RESTING = new Set(['idle', 'backoff', 'paused', 'auth_invalid', 'account_disabled']);

const WEB_DIR = fileURLToPath(new URL('../web', import.meta.url));
export const WEB_FILES = Object.freeze(['index.html', 'app.js', 'api.js', 'view.js', 'style.css']);

export function runtimeFiles(config) {
    const dir = config.paths.runtime_dir;
    return { dir, pid: path.join(dir, 'catpanel.pid'), token: path.join(dir, 'api.token'), info: path.join(dir, 'daemon.json') };
}

export function readPidFile(file) {
    try {
        const pid = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
        return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    } catch {
        return null;
    }
}

function listen(server, port, host) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.off('error', reject);
            resolve(server.address());
        });
    });
}

export async function runDaemon({ config, mode = 'real', extraEnv = {}, configFile = null, echo = null, fetch = undefined }) {
    const files = runtimeFiles(config);
    fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(config.paths.logs_dir, { recursive: true, mode: 0o700 });
    const running = readPidFile(files.pid);
    if (running && running !== process.pid && pidAlive(running))
        throw new Error(`catpanel is already running (pid ${running}, ${files.pid})`);
    fs.writeFileSync(files.pid, `${process.pid}\n`, { mode: 0o600 });
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(files.token, `${token}\n`, { mode: 0o600 });

    const system = createBotSystem({ config, mode, extraEnv, echo, ...(fetch === undefined ? {} : { fetch }) });
    const started = Date.now();
    let shuttingDown = null;

    const health = () => ({ ok: !shuttingDown, service: 'catpanel', version: VERSION, pid: process.pid, mode, uptime_seconds: Math.round((Date.now() - started) / 1000), bots: system.summary() });
    let botCount = config.bots.count;
    const ensureSlots = () => {
        for (let botId = 1; botId <= botCount; ++botId)
            system.runner(botId);
    };
    ensureSlots();
    const state = () => ({ daemon: { pid: process.pid, mode, version: VERSION, config_file: configFile, started_at: new Date(started).toISOString() }, bot_count: botCount, bots: [...system.runners.values()].sort((a, b) => a.botId - b.botId).map((bot) => ({ ...bot.status(), ban: system.bans.statusFor(bot.banView()) })), displays: system.displays.status(), ipc: system.ipc.describe() });

    async function ipcView() {
        const owners = new Map();
        for (const bot of system.runners.values()) {
            const id = bot.status().ipc?.id;
            if (id !== undefined && id !== null)
                owners.set(id, bot.name);
        }
        const snapshot = system.ipc.state === 'ready' ? await system.ipc.query() : null;
        return { server: system.ipc.describe(), snapshot: snapshot && { ...snapshot, peers: snapshot.peers.map((peer) => ({ ...peer, bot: owners.get(peer.id) ?? null })) } };
    }

    async function ipcSend(target, cmd, label) {
        try {
            prepareCommand(cmd);
            const result = await system.ipc.send(target, cmd);
            system.log.info(`IPC ${label}`, { target, bytes: result.bytes, command_number: result.command_number });
            return { status: 200, body: { ok: true, target, command_number: result.command_number, type: result.type, bytes: result.bytes } };
        } catch (error) {
            if (error instanceof IpcError)
                return { status: error.status, body: { error: error.message } };
            throw error;
        }
    }

    function parseBot(name) {
        const botId = botIdFromName(String(name)) ?? (/^[0-9]{1,3}$/.test(String(name)) ? Number.parseInt(name, 10) : null);
        return botId && botId >= 1 && botId <= 200 ? botId : null;
    }

    function accountCount() {
        try {
            return readAccounts(config.paths.accounts_file).length;
        } catch {
            return 0;
        }
    }

    function extrasView() {
        const webhook = readWebhook(config);
        let key;
        try {
            key = readApiKey(config);
        } catch (error) {
            key = { key: null, error: error.message };
        }
        return { body: {
            discord: { set: Boolean(webhook.url), webhook_id: webhook.url ? webhookId(webhook.url) : null, error: webhook.error, chat_bots: config.discord.chat_bots.map((id) => `b${id}`) },
            steam_api_key: { set: Boolean(key.key), error: key.error },
            ban_tracker: { enabled: config.ban_tracker.enabled }
        } };
    }

    function setDiscord(body) {
        const url = String(body?.url ?? '').trim();
        if (!validWebhook(url))
            return { status: 400, body: { error: 'not a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>)' } };
        writeSecretFile(config.discord.webhook_file, url);
        system.log.info(`Discord webhook ${webhookId(url)} saved over the API; bots get it at their next start`);
        return extrasView();
    }

    function setSteamKey(body) {
        const key = String(body?.key ?? '').trim();
        if (!API_KEY_PATTERN.test(key))
            return { status: 400, body: { error: 'a Steam Web API key is 32 hexadecimal characters' } };
        writeSecretFile(config.ban_tracker.api_key_file, key);
        system.log.info('Steam Web API key saved over the API');
        return extrasView();
    }

    function clearSecret(which) {
        const file = which === 'discord' ? config.discord.webhook_file : config.ban_tracker.api_key_file;
        const removed = removeSecretFile(file);
        system.log.info(`${which === 'discord' ? 'Discord webhook' : 'Steam Web API key'} ${removed ? 'removed' : 'was not set'} (over the API)`);
        return extrasView();
    }

    function changeGeneration(name, body) {
        const botId = parseBot(name);
        if (!botId)
            return { status: 400, body: { error: `invalid bot ${name}` } };
        let current;
        try {
            current = generationOf(config, botId);
        } catch (error) {
            return { status: 409, body: { error: error.message } };
        }
        const generation = parseGeneration(String(body?.generation ?? ''), current);
        if (generation === null || generation > MAX_GENERATION)
            return { status: 400, body: { error: `generation must be 0 to ${MAX_GENERATION}, or next` } };
        const result = setGeneration(config, botId, generation, { reason: 'set over the API', by: 'api' });
        const found = accountFor(config, botId, generation);
        system.log.info(`b${botId}: accounts generation ${result.previous} -> ${generation} over the API`);
        return { body: { bot: `b${botId}`, generation, previous: result.previous, file: path.basename(found.file), has_line: Boolean(found.account), note: found.account ? `b${botId} reads ${path.basename(found.file)} line ${botId} from its next start` : noAccountText(botId, found) } };
    }

    function crashList(name) {
        const botId = parseBot(name);
        if (!botId)
            return { status: 400, body: { error: `invalid bot ${name}` } };
        return { body: { bot: `b${botId}`, crashes: listBundles(config, `b${botId}`).map(({ dir, ...bundle }) => bundle) } };
    }

    function crashBundle(name, id) {
        const botId = parseBot(name);
        if (!botId)
            return { status: 400, body: { error: `invalid bot ${name}` } };
        const bundle = readBundle(config, `b${botId}`, id);
        if (!bundle)
            return { status: 404, body: { error: `no crash bundle ${id} for b${botId}` } };
        const text = {};
        for (const file of ['gdb.txt', 'game.log', 'steam.log', 'cathook.log']) {
            if (bundle.files.some((entry) => entry.name === file))
                text[file] = tailLines(path.join(bundle.dir, file), 200);
        }
        const { dir, ...rest } = bundle;
        return { body: { ...rest, path: dir, text } };
    }

    function missingAccount(botId) {
        try {
            const found = accountFor(config, botId);
            return found.account ? null : noAccountText(botId, found);
        } catch (error) {
            return `no account for b${botId}: ${error.message}`;
        }
    }

    function selected(body) {
        const raw = Array.isArray(body?.bots) ? body.bots.join(',') : body?.bots;
        const parsed = parseBotSelection(raw, { count: botCount });
        return parsed.error ? { failure: { status: 400, body: { error: parsed.error } } } : { ids: parsed.ids };
    }

    function startSelection(body, action) {
        if (shuttingDown)
            return { status: 409, body: { error: 'daemon is shutting down' } };
        const picked = selected(body);
        if (picked.failure)
            return picked.failure;
        if (action === 'restart' && body.confirm !== CONFIRM_RESTART_ALL)
            return { status: 400, body: { error: `restarting several bots needs confirm: "${CONFIRM_RESTART_ALL}"` } };
        if (mode !== 'dry' && !config.bots.real_launch)
            return { status: 409, body: { error: 'real launches are disabled (bots.real_launch is false)' } };
        const done = [];
        const skipped = [];
        for (const botId of picked.ids) {
            const missing = missingAccount(botId);
            if (missing) {
                skipped.push({ bot: `b${botId}`, reason: missing });
                continue;
            }
            const bot = system.runner(botId);
            if (action === 'restart')
                bot.restart('restart requested over the API');
            else
                bot.start('start requested over the API');
            done.push(botId);
        }
        system.log.info(`${action} requested over the API for ${done.length ? selectionText(done) : 'no bot'}`, { skipped: skipped.length });
        return { status: 202, body: { [action === 'restart' ? 'restarted' : 'started']: done.map((botId) => `b${botId}`), skipped } };
    }

    function terminateSelection(body) {
        const picked = selected(body);
        if (picked.failure)
            return picked.failure;
        const stopping = [];
        for (const botId of picked.ids) {
            const bot = system.runners.get(botId);
            if (!bot)
                continue;
            bot.stop('terminate requested over the API');
            stopping.push(`b${botId}`);
        }
        return { status: 202, body: { stopping } };
    }

    function setBotCount(body) {
        const count = Number(body?.count);
        if (!Number.isInteger(count) || count < 0 || count > 200)
            return { status: 400, body: { error: 'count must be a whole number from 0 to 200' } };
        botCount = count;
        ensureSlots();
        for (const [botId, bot] of [...system.runners]) {
            if (botId <= botCount || system.drop(botId))
                continue;
            bot.stop('bot slot removed');
            bot.waitFor((current) => RESTING.has(current.name), 120000).then(() => {
                if (botId > botCount)
                    system.drop(botId);
            }, () => {});
        }
        let savedTo = null;
        if (configFile && mode !== 'dry') {
            updateConfigFile(configFile, { bots: { count } });
            savedTo = configFile;
        }
        system.log.info(`bot slots set to ${count}`, { saved: Boolean(savedTo) });
        return { body: { count, saved_to: savedTo, accounts: accountCount() } };
    }

    const settingsFile = () => (configFile && mode !== 'dry' ? configFile : null);

    function settingsView() {
        return { body: { settings: describeSettings(config), saved_to: settingsFile() } };
    }

    function changeSettings(body) {
        const result = applySettings(config, body?.settings);
        if (result.error)
            return { status: 400, body: { error: result.error } };
        const file = settingsFile();
        if (file && result.changed.length) {
            try {
                updateConfigFile(file, result.patch);
            } catch (error) {
                system.log.error(`settings not saved to ${file}: ${error.message}`);
                return { status: 500, body: { error: `could not save ${file}: ${error.message}` } };
            }
        }
        config = result.config;
        system.applyConfig(config);
        if (result.changed.length)
            system.log.info(`settings changed over the API: ${settingsText(config, result.changed)}`, { saved_to: file });
        return { body: { changed: result.changed, saved_to: file, settings: describeSettings(config) } };
    }

    function botLog(name, lines) {
        const botId = parseBot(name);
        if (!botId)
            return { status: 400, body: { error: `invalid bot ${name}` } };
        const count = Math.min(Math.max(Number.parseInt(lines ?? '200', 10) || 200, 1), 2000);
        return { body: { bot: `b${botId}`, records: readTail(path.join(config.paths.logs_dir, `b${botId}.log`), { lines: count }) } };
    }

    function stopAll(body) {
        if (body.confirm !== 'stop-all')
            return { status: 400, body: { error: 'stop_all needs confirm: "stop-all"' } };
        if (shuttingDown)
            return { status: 409, body: { error: 'daemon is shutting down' } };
        const stopped = [];
        for (const bot of system.runners.values()) {
            bot.stop('stop all requested over the API');
            stopped.push(bot.name);
        }
        system.log.info('stop all requested over the API', { bots: stopped.length });
        return { status: 202, body: { ok: true, stopping: stopped } };
    }

    function streamEvents(ctx) {
        const { req, res } = ctx;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        const push = () => {
            if (!ctx.stillValid()) {
                res.write('event: end\ndata: {"reason":"session ended"}\n\n');
                close();
                res.end();
                return;
            }
            res.write(`event: state\ndata: ${JSON.stringify(state())}\n\n`);
        };
        const timer = setInterval(push, 1000);
        const close = () => clearInterval(timer);
        req.on('close', close);
        res.on('close', close);
        push();
        return undefined;
    }

    function ipcExec(body) {
        if (body.bot !== undefined) {
            const botId = botIdFromName(String(body.bot)) ?? (/^[0-9]{1,3}$/.test(String(body.bot)) ? Number.parseInt(body.bot, 10) : null);
            if (!botId || botId < 1 || botId > 200)
                return { status: 400, body: { error: `invalid bot ${body.bot}` } };
            const id = system.runners.get(botId)?.status().ipc?.id;
            if (!id)
                return { status: 409, body: { error: `b${botId} has no IPC peer` } };
            return ipcSend(id, body.cmd, 'exec');
        }
        if (!Number.isSafeInteger(body.target) || body.target < 0)
            return { status: 400, body: { error: 'give bot (b<N>) or target (an IPC peer id); use exec_all for every peer' } };
        return ipcSend(body.target, body.cmd, 'exec');
    }
    const routes = [
        { method: 'GET', path: /^\/api\/health$/, access: 'public', handler: () => ({ body: health() }) },
        { method: 'GET', path: /^\/api\/state$/, access: 'user', handler: () => ({ body: state() }) },
        { method: 'GET', path: /^\/api\/list$/, access: 'user', handler: () => ({ body: state().bots }) },
        { method: 'POST', path: /^\/api\/bot\/([^/]+)\/restart$/, access: 'user', handler: (ctx) => botAction(ctx.match[1], 'restart') },
        { method: 'POST', path: /^\/api\/bot\/([^/]+)\/terminate$/, access: 'user', handler: (ctx) => botAction(ctx.match[1], 'terminate') },
        { method: 'GET', path: /^\/api\/ipc$/, access: 'user', handler: async () => ({ body: await ipcView() }) },
        { method: 'POST', path: /^\/api\/ipc\/exec$/, access: 'user', handler: (ctx) => ipcExec(ctx.body) },
        { method: 'POST', path: /^\/api\/ipc\/exec_all$/, access: 'user', handler: (ctx) => ctx.body.confirm === 'exec-all' ? ipcSend(-1, ctx.body.cmd, 'exec_all') : { status: 400, body: { error: 'exec_all needs confirm: "exec-all"' } } },
        { method: 'GET', path: /^\/api\/bot\/([^/]+)\/log$/, access: 'user', handler: (ctx) => botLog(ctx.match[1], ctx.url.searchParams.get('lines')) },
        { method: 'GET', path: /^\/api\/bot\/([^/]+)\/crashes$/, access: 'user', handler: (ctx) => crashList(ctx.match[1]) },
        { method: 'POST', path: /^\/api\/bot\/([^/]+)\/generation$/, access: 'user', handler: (ctx) => changeGeneration(ctx.match[1], ctx.body) },
        { method: 'GET', path: /^\/api\/extras$/, access: 'user', handler: () => extrasView() },
        { method: 'POST', path: /^\/api\/extras\/discord$/, access: 'user', handler: (ctx) => setDiscord(ctx.body) },
        { method: 'POST', path: /^\/api\/extras\/discord\/clear$/, access: 'user', handler: () => clearSecret('discord') },
        { method: 'POST', path: /^\/api\/extras\/steam-key$/, access: 'user', handler: (ctx) => setSteamKey(ctx.body) },
        { method: 'POST', path: /^\/api\/extras\/steam-key\/clear$/, access: 'user', handler: () => clearSecret('steam-key') },
        { method: 'GET', path: /^\/api\/bot\/([^/]+)\/crashes\/([^/]+)$/, access: 'user', handler: (ctx) => crashBundle(ctx.match[1], ctx.match[2]) },
        { method: 'POST', path: /^\/api\/bots\/stop_all$/, access: 'user', handler: (ctx) => stopAll(ctx.body) },
        { method: 'GET', path: /^\/api\/bots\/count$/, access: 'user', handler: () => ({ body: { count: botCount, accounts: accountCount() } }) },
        { method: 'POST', path: /^\/api\/bots\/count$/, access: 'user', handler: (ctx) => setBotCount(ctx.body) },
        { method: 'POST', path: /^\/api\/bots\/start$/, access: 'user', handler: (ctx) => startSelection(ctx.body, 'start') },
        { method: 'POST', path: /^\/api\/bots\/restart$/, access: 'user', handler: (ctx) => startSelection(ctx.body, 'restart') },
        { method: 'POST', path: /^\/api\/bots\/terminate$/, access: 'user', handler: (ctx) => terminateSelection(ctx.body) },
        { method: 'GET', path: /^\/api\/settings$/, access: 'user', handler: () => settingsView() },
        { method: 'POST', path: /^\/api\/settings$/, access: 'user', handler: (ctx) => changeSettings(ctx.body) },
        { method: 'GET', path: /^\/api\/events$/, access: 'user', handler: (ctx) => streamEvents(ctx) },
        ...staticRoutes(WEB_DIR, WEB_FILES),
        { method: 'POST', path: /^\/api\/ipc\/unlock$/, access: 'user', handler: async () => {
            const result = await system.ipc.unlock();
            system.log.warn(`IPC mutex unlock requested over the API (was locked: ${result.was_locked})`);
            return { body: result };
        } },
        { method: 'POST', path: /^\/api\/shutdown$/, access: 'user', handler: (ctx) => {
            const keepBots = ctx.body?.keep_bots === true;
            const leftRunning = keepBots ? [...system.runners.values()].filter((bot) => bot.canDetach()).map((bot) => bot.name) : [];
            setImmediate(() => shutdown(keepBots ? 'shutdown requested over the API, bots left running' : 'shutdown requested over the API', { keepBots }));
            return { status: 202, body: { ok: true, keep_bots: keepBots, left_running: leftRunning, stopping: system.runners.size - leftRunning.length } };
        } }
    ];

    function botAction(name, action) {
        const botId = botIdFromName(name) ?? (/^[0-9]{1,3}$/.test(name) ? Number.parseInt(name, 10) : null);
        if (!botId || botId < 1 || botId > 200)
            return { status: 400, body: { error: `invalid bot ${name}` } };
        if (shuttingDown)
            return { status: 409, body: { error: 'daemon is shutting down' } };
        if (action === 'restart' && mode !== 'dry' && !config.bots.real_launch)
            return { status: 409, body: { error: 'real launches are disabled until the supervised first real run (bots.real_launch is false); use catpanel start --dry-run for fake bots' } };
        const missing = action === 'restart' ? missingAccount(botId) : null;
        if (missing)
            return { status: 409, body: { error: missing } };
        const bot = system.runner(botId);
        if (action === 'restart')
            bot.restart('restart requested over the API');
        else
            bot.stop('terminate requested over the API');
        return { status: 202, body: { ...bot.status(), ban: system.bans.statusFor(bot.banView()) } };
    }

    const web = createWeb({ config, log: system.log, token, routes });
    const server = web.server;

    let address;
    try {
        address = await listen(server, config.web.port, config.web.bind);
    } catch (error) {
        fs.rmSync(files.pid, { force: true });
        await system.close();
        if (error.code === 'EADDRINUSE')
            throw new Error(`${config.web.bind}:${config.web.port} is in use (the old panel listens on 7655); set web.port in the config`);
        throw error;
    }
    web.setPort(address.port);
    const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    const info = { pid: process.pid, url: `http://${host}:${address.port}`, bind: config.web.bind, port: address.port, mode, version: VERSION, config_file: configFile, started_at: new Date(started).toISOString(), logs_dir: config.paths.logs_dir };
    fs.writeFileSync(files.info, JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
    if (!['127.0.0.1', '::1', 'localhost'].includes(config.web.bind))
        system.log.warn(`web.bind is ${config.web.bind}: the panel is reachable beyond this host; clients must use a name in web.allowed_hosts and log in`);
    system.log.info('daemon started', info);

    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });

    async function shutdown(reason, { keepBots = false } = {}) {
        if (shuttingDown)
            return shuttingDown;
        shuttingDown = (async () => {
            system.log.info(`daemon stopping: ${reason}`);
            server.close();
            server.closeAllConnections?.();
            await system.close(config.bots.kill_grace_seconds * 1000 + 15000, { keepBots });
            if (readPidFile(files.pid) === process.pid) {
                fs.rmSync(files.pid, { force: true });
                fs.rmSync(files.info, { force: true });
                fs.rmSync(files.token, { force: true });
            }
            resolveDone();
        })();
        return shuttingDown;
    }

    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'])
        process.on(signal, () => shutdown(`signal ${signal}`));

    const botConfig = installBotConfig(config);
    if (botConfig.installed.length || botConfig.unwritable.length || botConfig.missing)
        system.log[botConfig.unwritable.length || botConfig.missing ? 'warn' : 'info'](`bot config: ${botConfigText(botConfig)}${botConfig.unwritable.length ? '; catpanel update copies it through sudo' : ''}`);
    const adopted = await system.adoptRecorded();
    const adoptedIds = new Set(adopted.map((result) => botIdFromName(result.bot)));
    for (const botId of config.bots.autostart) {
        if (adoptedIds.has(botId))
            continue;
        if (mode !== 'dry' && !config.bots.real_launch) {
            system.log.warn(`not autostarting b${botId}: bots.real_launch is false`);
            continue;
        }
        system.runner(botId).start('autostart');
    }
    return { info, system, shutdown, done, server, web, adopted };
}
