import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createBotSystem } from './system.js';
import { pidAlive } from './display.js';
import { botIdFromName } from './paths.js';
import { VERSION } from './version.js';
import { createWeb } from './web.js';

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

export async function runDaemon({ config, mode = 'real', extraEnv = {}, configFile = null, echo = null }) {
    const files = runtimeFiles(config);
    fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(config.paths.logs_dir, { recursive: true, mode: 0o700 });
    const running = readPidFile(files.pid);
    if (running && running !== process.pid && pidAlive(running))
        throw new Error(`catpanel is already running (pid ${running}, ${files.pid})`);
    fs.writeFileSync(files.pid, `${process.pid}\n`, { mode: 0o600 });
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(files.token, `${token}\n`, { mode: 0o600 });

    const system = createBotSystem({ config, mode, extraEnv, echo });
    const started = Date.now();
    let shuttingDown = null;

    const health = () => ({ ok: !shuttingDown, service: 'catpanel', version: VERSION, pid: process.pid, mode, uptime_seconds: Math.round((Date.now() - started) / 1000), bots: system.summary() });
    const state = () => ({ daemon: { pid: process.pid, mode, version: VERSION, config_file: configFile, started_at: new Date(started).toISOString() }, bots: [...system.runners.values()].map((bot) => bot.status()), displays: system.displays.status() });
    const routes = [
        { method: 'GET', path: /^\/api\/health$/, access: 'public', handler: () => ({ body: health() }) },
        { method: 'GET', path: /^\/api\/state$/, access: 'user', handler: () => ({ body: state() }) },
        { method: 'GET', path: /^\/api\/list$/, access: 'user', handler: () => ({ body: state().bots }) },
        { method: 'POST', path: /^\/api\/bot\/([^/]+)\/restart$/, access: 'user', handler: (ctx) => botAction(ctx.match[1], 'restart') },
        { method: 'POST', path: /^\/api\/bot\/([^/]+)\/terminate$/, access: 'user', handler: (ctx) => botAction(ctx.match[1], 'terminate') },
        { method: 'POST', path: /^\/api\/shutdown$/, access: 'user', handler: () => {
            setImmediate(() => shutdown('shutdown requested over the API'));
            return { status: 202, body: { ok: true, stopping: system.runners.size } };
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
        const bot = system.runner(botId);
        if (action === 'restart')
            bot.restart('restart requested over the API');
        else
            bot.stop('terminate requested over the API');
        return { status: 202, body: bot.status() };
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

    async function shutdown(reason) {
        if (shuttingDown)
            return shuttingDown;
        shuttingDown = (async () => {
            system.log.info(`daemon stopping: ${reason}`);
            server.close();
            server.closeAllConnections?.();
            await system.close(config.bots.kill_grace_seconds * 1000 + 15000);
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

    for (const botId of config.bots.autostart) {
        if (mode !== 'dry' && !config.bots.real_launch) {
            system.log.warn(`not autostarting b${botId}: bots.real_launch is false`);
            continue;
        }
        system.runner(botId).start('autostart');
    }
    return { info, system, shutdown, done, server, web };
}
