import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export function pidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
}

function readPid(file) {
    try {
        const pid = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
        return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    } catch {
        return null;
    }
}

export function displayPlan(display, botId, occupancy = new Map()) {
    if (display.mode === 'shared')
        return { kind: 'shared', number: Number.parseInt(display.shared_display.slice(1), 10) };
    if (display.mode === 'per_bot')
        return { kind: 'per_bot', number: display.per_bot.base + botId };
    const { base, bots_per_display: perDisplay, max_displays: maxDisplays } = display.chunked;
    const preferred = Math.floor(botId / perDisplay);
    for (let offset = 0; offset < maxDisplays; ++offset) {
        const number = base + ((preferred + offset) % maxDisplays);
        if ((occupancy.get(number) || 0) < perDisplay)
            return { kind: 'chunked', number };
    }
    return null;
}

export function xvfbArgs(display, number, kind) {
    const args = [`:${number}`, '-screen', '0', display.screen];
    if (kind === 'chunked')
        args.push('-maxclients', String(display.max_clients));
    args.push('-nolisten', 'tcp', '-ac', '-noreset');
    return args;
}

export class DisplayPool {
    constructor({ display, logsDir, env = { PATH: process.env.PATH }, log = () => {}, spawnImpl = spawn }) {
        this.display = display;
        this.logsDir = logsDir;
        this.env = env;
        this.log = log;
        this.spawnImpl = spawnImpl;
        this.servers = new Map();
        this.assignments = new Map();
        this.pending = new Map();
    }

    paths(number) {
        return {
            socket: path.join(this.display.socket_dir, `X${number}`),
            lock: path.join(this.display.lock_dir, `.X${number}-lock`),
            pidFile: path.join(this.display.pid_dir, `X${number}.pid`),
            logFile: path.join(this.logsDir, `xvfb-${number}.log`)
        };
    }

    occupancy() {
        const counts = new Map();
        for (const number of this.assignments.values())
            counts.set(number, (counts.get(number) || 0) + 1);
        return counts;
    }

    async acquire(botId) {
        if (this.assignments.has(botId))
            return this.describe(botId);
        const plan = displayPlan(this.display, botId, this.occupancy());
        if (!plan)
            throw new Error(`no chunked display slot left (max_displays=${this.display.chunked.max_displays}, bots_per_display=${this.display.chunked.bots_per_display})`);
        if (plan.kind === 'shared') {
            const { socket } = this.paths(plan.number);
            if (!fs.existsSync(socket))
                throw new Error(`shared display :${plan.number} has no X socket at ${socket}; start it before the bots`);
            this.assignments.set(botId, plan.number);
            return this.describe(botId);
        }
        this.assignments.set(botId, plan.number);
        try {
            await this.ensureServer(plan.number, plan.kind);
        } catch (error) {
            this.assignments.delete(botId);
            throw error;
        }
        return this.describe(botId);
    }

    describe(botId) {
        const number = this.assignments.get(botId);
        const server = this.servers.get(number);
        return { display: `:${number}`, number, owned: Boolean(server), pid: server?.pid ?? null, adopted: server?.adopted ?? false };
    }

    async ensureServer(number, kind) {
        const existing = this.servers.get(number);
        if (existing && pidAlive(existing.pid))
            return existing;
        if (this.pending.has(number))
            return this.pending.get(number);
        const promise = this.startOrAdopt(number, kind).finally(() => this.pending.delete(number));
        this.pending.set(number, promise);
        return promise;
    }

    async startOrAdopt(number, kind) {
        const files = this.paths(number);
        const lockPid = readPid(files.lock);
        const ourPid = readPid(files.pidFile);
        if (lockPid && pidAlive(lockPid)) {
            if (ourPid === lockPid) {
                const server = { number, pid: lockPid, adopted: true, child: null };
                this.servers.set(number, server);
                this.log('info', `adopted Xvfb :${number} pid=${lockPid} from ${files.pidFile}`);
                return server;
            }
            throw new Error(`display :${number} is held by pid ${lockPid}, which catpanel did not start; pick another display base or stop that server yourself`);
        }
        if (lockPid) {
            fs.rmSync(files.lock, { force: true });
            this.log('info', `removed stale X lock ${files.lock} (pid ${lockPid} is gone)`);
        }
        fs.rmSync(files.pidFile, { force: true });
        fs.mkdirSync(this.display.pid_dir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(this.logsDir, { recursive: true, mode: 0o700 });
        const output = fs.openSync(files.logFile, 'a', 0o600);
        const args = xvfbArgs(this.display, number, kind);
        let child;
        try {
            child = this.spawnImpl(this.display.xvfb, args, { env: this.env, stdio: ['ignore', output, output], detached: true });
        } finally {
            fs.closeSync(output);
        }
        const server = { number, pid: child.pid, adopted: false, child, exited: false };
        child.on('exit', (code, signal) => {
            server.exited = true;
            if (this.servers.get(number) === server)
                this.servers.delete(number);
            if (readPid(files.pidFile) === server.pid)
                fs.rmSync(files.pidFile, { force: true });
            this.log(server.stopping ? 'info' : 'warn', `Xvfb :${number} exited code=${code} signal=${signal}`);
        });
        const spawnError = new Promise((resolve) => child.once('error', resolve));
        if (!child.pid) {
            const error = await spawnError;
            throw new Error(`cannot start ${this.display.xvfb}: ${error.message}`);
        }
        child.unref();
        fs.writeFileSync(files.pidFile, `${child.pid}\n`, { mode: 0o600 });
        this.servers.set(number, server);
        const deadline = Date.now() + this.display.start_timeout_seconds * 1000;
        while (Date.now() < deadline) {
            if (server.exited)
                break;
            if (fs.existsSync(files.socket) && readPid(files.lock) === child.pid) {
                this.log('info', `started Xvfb :${number} pid=${child.pid} ${args.join(' ')}`);
                return server;
            }
            await sleep(50);
        }
        await this.stopServer(server);
        throw new Error(`Xvfb :${number} did not create ${files.socket} within ${this.display.start_timeout_seconds}s (see ${files.logFile})`);
    }

    async stopServer(server, graceMs = 3000) {
        server.stopping = true;
        const signal = (name) => {
            try {
                process.kill(server.pid, name);
            } catch (error) {
                if (error.code !== 'ESRCH')
                    throw error;
            }
        };
        signal('SIGTERM');
        const deadline = Date.now() + graceMs;
        while (pidAlive(server.pid) && !server.exited && Date.now() < deadline)
            await sleep(25);
        if (pidAlive(server.pid) && !server.exited)
            signal('SIGKILL');
        while (pidAlive(server.pid) && !server.exited)
            await sleep(25);
        if (this.servers.get(server.number) === server)
            this.servers.delete(server.number);
        const files = this.paths(server.number);
        if (readPid(files.pidFile) === server.pid)
            fs.rmSync(files.pidFile, { force: true });
    }

    async release(botId) {
        const number = this.assignments.get(botId);
        if (number === undefined)
            return;
        this.assignments.delete(botId);
        if ([...this.assignments.values()].includes(number))
            return;
        const server = this.servers.get(number);
        if (server)
            await this.stopServer(server);
    }

    async releaseAll({ keep = new Set() } = {}) {
        for (const botId of [...this.assignments.keys()]) {
            if (!keep.has(botId))
                await this.release(botId);
        }
    }

    adopt(botId, number) {
        if (this.assignments.has(botId))
            return this.describe(botId);
        const plan = displayPlan(this.display, botId, this.occupancy());
        if (plan?.kind !== 'shared') {
            const known = this.servers.get(number);
            if (!known || !pidAlive(known.pid)) {
                const files = this.paths(number);
                const lockPid = readPid(files.lock);
                if (!lockPid || !pidAlive(lockPid) || readPid(files.pidFile) !== lockPid)
                    return null;
                this.servers.set(number, { number, pid: lockPid, adopted: true, child: null });
                this.log('info', `adopted Xvfb :${number} pid=${lockPid} from ${files.pidFile}`);
            }
        }
        this.assignments.set(botId, number);
        return this.describe(botId);
    }

    status() {
        return [...this.servers.values()].map((server) => ({
            display: `:${server.number}`,
            pid: server.pid,
            adopted: server.adopted,
            bots: [...this.assignments.entries()].filter(([, number]) => number === server.number).map(([botId]) => `b${botId}`)
        }));
    }
}
