import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

export const LONG_THRESHOLD = 63;
export const MAX_COMMAND_BYTES = 4047;
export const COMMAND_BUFFER = 510;
export const MAX_PEERS = 255;
export const LEGACY_SEGMENT = 'cathook_followbot_server';
const RESTART_DELAYS_MS = [500, 1000, 2000, 5000, 10000, 30000];

export class IpcError extends Error {
    constructor(message, status = 409) {
        super(message);
        this.status = status;
    }
}

export function prepareCommand(text) {
    if (typeof text !== 'string')
        throw new IpcError('the command must be a string', 400);
    let command = text;
    let index;
    while ((index = command.indexOf(' && ')) >= 0)
        command = `${command.slice(0, index)} ; ${command.slice(index + 4)}`;
    const bytes = Buffer.from(command, 'utf8');
    if (!bytes.length || !command.trim())
        throw new IpcError('empty command', 400);
    if (bytes.includes(0))
        throw new IpcError('the command contains a NUL byte', 400);
    if (bytes.length > MAX_COMMAND_BYTES)
        throw new IpcError(`the command is longer than ${MAX_COMMAND_BYTES} bytes`, 400);
    return { text: command, hex: bytes.toString('hex'), bytes: bytes.length, type: bytes.length >= LONG_THRESHOLD ? 3 : 1 };
}

function text(hex) {
    return typeof hex === 'string' && /^(?:[0-9a-f]{2})*$/.test(hex) ? Buffer.from(hex, 'hex').toString('utf8') : '';
}

export function decodePeer(raw, time) {
    const [kills, deaths, score, shots, hits, headshots] = raw.accumulated ?? [];
    return {
        id: raw.id,
        server: Boolean(raw.server),
        pid: raw.pid,
        starttime: raw.starttime,
        heartbeat: raw.heartbeat,
        heartbeat_age: Math.max(0, time - raw.heartbeat),
        name: text(raw.name),
        friendid: raw.friendid,
        textmode: Boolean(raw.textmode),
        connected: Boolean(raw.connected),
        user_heartbeat: raw.user_heartbeat,
        ts_injected: raw.ts_injected,
        ts_connected: raw.ts_connected,
        ts_disconnected: raw.ts_disconnected,
        accumulated: { kills, deaths, score, shots, hits, headshots },
        ingame: { ...raw.ingame, server: text(raw.ingame?.server), mapname: text(raw.ingame?.mapname) }
    };
}

export function decodeSnapshot(raw) {
    return {
        time: raw.time,
        server_slot: raw.server_slot,
        peer_count: raw.peer_count,
        command_count: raw.command_count,
        magic: raw.magic,
        pshared: Boolean(raw.pshared),
        lock_word: raw.lock_word,
        lock_busy_ms: raw.lock_busy_ms,
        lock_breaks: raw.lock_breaks,
        created: Boolean(raw.created),
        peers: (raw.peers ?? []).map((peer) => decodePeer(peer, raw.time))
    };
}

export function legacyQueryResult(snapshot, { ids = null, skipEmpty = false, deadSeconds = 10 } = {}) {
    const byId = new Map(snapshot.peers.map((peer) => [peer.id, peer]));
    const result = {};
    const wanted = ids ?? Array.from({ length: MAX_PEERS }, (_, id) => id);
    for (const id of wanted) {
        if (!Number.isSafeInteger(id) || id < 0 || id >= MAX_PEERS)
            throw new IpcError('peer out of range', 400);
        const peer = byId.get(id);
        if (!peer || peer.heartbeat_age >= deadSeconds) {
            if (!skipEmpty)
                result[String(id)] = { dead: true };
            continue;
        }
        result[String(id)] = {
            name: peer.name,
            friendid: peer.friendid,
            connected: peer.connected,
            heartbeat: peer.user_heartbeat,
            ts_injected: peer.ts_injected,
            ts_connected: peer.ts_connected,
            ts_disconnected: peer.ts_disconnected,
            ts_queue_started: 0,
            accumulated: peer.accumulated,
            ingame: peer.ingame,
            pid: peer.pid,
            starttime: peer.starttime
        };
    }
    return result;
}

export function parseStat(line) {
    const close = line.lastIndexOf(')');
    if (close < 0)
        return null;
    const fields = line.slice(close + 2).split(' ');
    const pid = Number.parseInt(line, 10);
    const ppid = Number.parseInt(fields[1], 10);
    const starttime = Number(fields[19]);
    return Number.isSafeInteger(pid) && Number.isSafeInteger(ppid) && Number.isSafeInteger(starttime) ? { pid, ppid, starttime } : null;
}

export function readProcTable(procDir = '/proc') {
    const table = new Map();
    for (const entry of fs.readdirSync(procDir)) {
        if (!/^[0-9]+$/.test(entry))
            continue;
        try {
            const info = parseStat(fs.readFileSync(path.join(procDir, entry, 'stat'), 'utf8'));
            if (info)
                table.set(info.pid, info);
        } catch {
        }
    }
    return table;
}

export function readNspids(pid, procDir = '/proc') {
    try {
        const line = fs.readFileSync(path.join(procDir, String(pid), 'status'), 'utf8').split('\n').find((entry) => entry.startsWith('NSpid:'));
        return line ? line.slice(6).trim().split(/\s+/).map(Number) : [pid];
    } catch {
        return [];
    }
}

export function matchPeers(peers, roots, { table, nspids }) {
    const children = new Map();
    for (const info of table.values()) {
        if (!children.has(info.ppid))
            children.set(info.ppid, []);
        children.get(info.ppid).push(info.pid);
    }
    const owner = new Map();
    for (const [bot, pids] of roots) {
        const queue = [...pids].filter((pid) => table.has(pid));
        while (queue.length) {
            const pid = queue.shift();
            if (owner.has(pid))
                continue;
            owner.set(pid, bot);
            queue.push(...(children.get(pid) ?? []));
        }
    }
    const byStart = new Map();
    for (const info of table.values()) {
        if (!byStart.has(info.starttime))
            byStart.set(info.starttime, []);
        byStart.get(info.starttime).push(info.pid);
    }
    const matches = new Map();
    for (const peer of peers) {
        if (peer.server)
            continue;
        for (const pid of byStart.get(peer.starttime) ?? []) {
            const bot = owner.get(pid);
            if (bot === undefined || nspids(pid).at(-1) !== peer.pid)
                continue;
            const current = matches.get(bot);
            if (!current || peer.heartbeat > current.heartbeat)
                matches.set(bot, { ...peer, host_pid: pid });
            break;
        }
    }
    return matches;
}

export function ipcPolicy(config) {
    return {
        staleMs: config.ipc.stale_seconds * 1000,
        identityMs: config.ipc.identity_timeout_seconds * 1000,
        missingMs: config.ipc.missing_hard_limit_seconds * 1000
    };
}

export function trackIpc(previous, { now, gameKey, peer, policy }) {
    if (!gameKey)
        return { track: null };
    const track = previous?.gameKey === gameKey ? { ...previous } : { gameKey, readyAt: null, seenAt: null, identityMissingSince: null };
    const fresh = peer && peer.heartbeat_age * 1000 < policy.staleMs;
    const result = { track };
    if (fresh) {
        track.seenAt = now;
        if (!track.readyAt) {
            track.readyAt = now;
            result.ready = `IPC peer ${peer.id}${peer.name ? ` (${peer.name})` : ''}`;
        }
        if (!peer.friendid) {
            track.identityMissingSince ??= now;
            if (policy.identityMs && now - track.identityMissingSince > policy.identityMs)
                result.lost = `IPC peer ${peer.id} has had no Steam identity for ${Math.round((now - track.identityMissingSince) / 1000)}s`;
        } else {
            track.identityMissingSince = null;
        }
        return result;
    }
    if (track.seenAt && policy.missingMs && now - track.seenAt > policy.missingMs)
        result.lost = `IPC peer missing or stale for ${Math.round((now - track.seenAt) / 1000)}s`;
    return result;
}

export function summarizePeer(peer) {
    if (!peer)
        return null;
    return {
        id: peer.id,
        name: peer.name,
        friendid: peer.friendid,
        pid: peer.host_pid ?? null,
        heartbeat_age: peer.heartbeat_age,
        connected: peer.connected,
        textmode: peer.textmode,
        ts_injected: peer.ts_injected,
        ts_connected: peer.ts_connected,
        ts_disconnected: peer.ts_disconnected,
        accumulated: peer.accumulated,
        ingame: peer.ingame
    };
}

export function newSendHistory() {
    return { anyAt: null, broadcastAt: null, byTarget: new Map() };
}

export function pacingDelay(history, { target, nextSlot, now, spacingMs, wrapGuardMs }) {
    const broadcast = history.broadcastAt ?? -Infinity;
    let earliest = target >= 0
        ? Math.max(history.byTarget.get(target) ?? -Infinity, broadcast) + spacingMs
        : Math.max(broadcast, ...history.byTarget.values()) + spacingMs;
    if (nextSlot === 0)
        earliest = Math.max(earliest, (history.anyAt ?? -Infinity) + wrapGuardMs);
    return Math.max(0, earliest - now);
}

export function recordSend(history, target, at, spacingMs) {
    history.anyAt = at;
    if (target >= 0)
        history.byTarget.set(target, at);
    else
        history.broadcastAt = at;
    for (const [key, value] of history.byTarget) {
        if (at - value >= spacingMs)
            history.byTarget.delete(key);
    }
}

function lineReader(stream, onLine) {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            if (line)
                onLine(line);
        }
        if (buffer.length > 1048576)
            buffer = '';
    });
}

export class IpcServer extends EventEmitter {
    constructor({ config, log, spawnImpl = spawn, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
        super();
        this.config = config;
        this.log = log;
        this.spawnImpl = spawnImpl;
        this.now = now;
        this.sleep = sleep;
        this.child = null;
        this.state = 'stopped';
        this.error = null;
        this.info = null;
        this.pending = [];
        this.restarts = 0;
        this.restartTimer = null;
        this.stopping = false;
        this.sendChain = Promise.resolve();
        this.history = newSendHistory();
        this.lastSnapshotAt = null;
    }

    args() {
        const ipc = this.config.ipc;
        return ['serve', ipc.name, '--dead-seconds', String(ipc.dead_seconds), '--sweep-ms', String(ipc.sweep_ms), '--lock-timeout-ms', String(ipc.lock_timeout_ms), '--stuck-seconds', String(ipc.stuck_lock_seconds), ...(ipc.break_stuck_lock ? [] : ['--no-break-stuck'])];
    }

    start() {
        if (this.child || this.stopping)
            return this.ready;
        if (!fs.existsSync(this.config.ipc.binary)) {
            this.fail(`${this.config.ipc.binary} does not exist; build it with make -C v2/ipc`);
            return Promise.resolve(false);
        }
        this.state = 'starting';
        const child = this.spawnImpl(this.config.ipc.binary, this.args(), { stdio: ['pipe', 'pipe', 'pipe'] });
        this.child = child;
        let stderr = '';
        child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
        child.stdin.on('error', () => {});
        this.ready = new Promise((resolve) => {
            this.pending.push({ re: 'ready', resolve: (line) => resolve(this.onReady(line)), reject: () => resolve(false), timer: null });
        });
        lineReader(child.stdout, (line) => this.onLine(line));
        child.on('error', (error) => this.log.error(`catpanel-ipcd: ${error.message}`));
        child.on('exit', (code, signal) => {
            if (this.child !== child)
                return;
            this.child = null;
            const reason = `catpanel-ipcd exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${stderr.trim() ? `: ${stderr.trim().split('\n').at(-1)}` : ''}`;
            for (const entry of this.pending.splice(0)) {
                clearTimeout(entry.timer);
                entry.reject(new IpcError(reason));
            }
            if (this.stopping) {
                this.state = 'stopped';
                this.emit('stopped');
                return;
            }
            this.fail(this.error && this.state === 'failed' ? this.error : reason);
            this.scheduleRestart();
        });
        return this.ready;
    }

    onReady(line) {
        if (!line.ok) {
            this.fail(`catpanel-ipcd refused ${this.config.ipc.name}: ${line.error}`);
            return false;
        }
        this.state = 'ready';
        this.error = null;
        this.info = { segment: line.segment, pid: line.pid, created: line.created, pshared: line.pshared, server_slot: line.server_slot, command_count: line.command_count };
        this.commandCount = line.command_count;
        this.log.info(`catpanel-ipcd ${line.created ? 'created' : 'adopted'} /dev/shm/${line.segment}`, { pid: line.pid, server_slot: line.server_slot, pshared: line.pshared });
        if (!line.pshared)
            this.log.warn(`the mutex of /dev/shm/${line.segment} is not process-shared (created by an old server or a cathook client); recreate the segment when no bot is running`);
        this.emit('ready', this.info);
        return true;
    }

    fail(message) {
        this.state = 'failed';
        this.error = message;
        this.log.error(message);
        this.emit('failed', message);
    }

    scheduleRestart() {
        if (this.stopping || this.restartTimer)
            return;
        const delay = RESTART_DELAYS_MS[Math.min(this.restarts, RESTART_DELAYS_MS.length - 1)];
        this.restarts++;
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            this.start();
        }, delay);
        this.restartTimer.unref?.();
    }

    onLine(line) {
        let value;
        try {
            value = JSON.parse(line);
        } catch {
            this.log.warn(`catpanel-ipcd printed a non-JSON line: ${line.slice(0, 200)}`);
            return;
        }
        if (value.event) {
            const level = value.event === 'lock_broken' || value.event === 'lock_stuck' || value.event === 'slot_lost' ? 'warn' : 'info';
            this.log[level](`catpanel-ipcd: ${value.event}`, value);
            this.emit('event', value);
            return;
        }
        const entry = this.pending.shift();
        if (!entry) {
            this.log.warn(`catpanel-ipcd sent an unexpected reply: ${line.slice(0, 200)}`);
            return;
        }
        clearTimeout(entry.timer);
        if (value.re !== entry.re && !(value.re === 'error' && entry.re !== 'ready'))
            entry.reject(new IpcError(`catpanel-ipcd answered ${value.re} to ${entry.re}`));
        else
            entry.resolve(value);
    }

    available() {
        return this.state === 'ready' ? { ok: true } : { ok: false, error: this.error ?? `catpanel-ipcd is ${this.state}` };
    }

    async waitReady(timeoutMs = 10000) {
        if (this.state === 'starting' && this.ready) {
            let timer;
            const timeout = new Promise((resolve) => {
                timer = setTimeout(() => resolve(false), timeoutMs);
                timer.unref?.();
            });
            await Promise.race([this.ready, timeout]);
            clearTimeout(timer);
        }
        return this.available();
    }

    request(line, re = line.split(' ')[0]) {
        if (!this.child || this.state !== 'ready')
            return Promise.reject(new IpcError(this.available().error, 503));
        return new Promise((resolve, reject) => {
            const entry = { re, resolve, reject, timer: null };
            entry.timer = setTimeout(() => {
                const index = this.pending.indexOf(entry);
                if (index >= 0)
                    this.pending.splice(index, 1);
                reject(new IpcError(`catpanel-ipcd did not answer ${re} within ${this.config.ipc.request_timeout_ms} ms; restarting it`, 503));
                this.child?.kill('SIGKILL');
            }, this.config.ipc.request_timeout_ms);
            this.pending.push(entry);
            this.child.stdin.write(`${line}\n`);
        });
    }

    async status() {
        return this.request('status');
    }

    async query() {
        const raw = await this.request('query');
        this.commandCount = raw.command_count;
        this.lastSnapshotAt = this.now();
        return decodeSnapshot(raw);
    }

    send(target, command) {
        const prepared = prepareCommand(command);
        if (!Number.isSafeInteger(target) || target < -1 || target >= MAX_PEERS)
            return Promise.reject(new IpcError(`the target must be -1 or 0..${MAX_PEERS - 1}`, 400));
        const { send_spacing_ms: spacingMs, wrap_guard_ms: wrapGuardMs } = this.config.ipc;
        const run = async () => {
            for (let round = 0; round < 4; ++round) {
                const status = await this.status();
                const nextSlot = (status.command_count + 1) % COMMAND_BUFFER;
                const wait = pacingDelay(this.history, { target, nextSlot, now: this.now(), spacingMs, wrapGuardMs });
                if (!wait)
                    break;
                await this.sleep(wait);
            }
            const result = await this.request(`send ${target} ${prepared.hex}`, 'send');
            if (!result.ok)
                throw new IpcError(result.error, /busy/.test(result.error) ? 503 : 409);
            recordSend(this.history, target, this.now(), spacingMs);
            this.commandCount = result.command_number;
            return { ...result, text: prepared.text };
        };
        const next = this.sendChain.then(run, run);
        this.sendChain = next.catch(() => {});
        return next;
    }

    async unlock() {
        return this.request('unlock');
    }

    async drain(timeoutMs = 2000) {
        const deadline = this.now() + timeoutMs;
        let live = 0;
        while (this.state === 'ready') {
            live = (await this.status()).live_peers;
            if (!live || this.now() >= deadline)
                break;
            await this.sleep(100);
        }
        return live;
    }

    async stop({ unlink = false, force = false, timeoutMs = 5000 } = {}) {
        this.stopping = true;
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
        if (this.state === 'starting')
            await this.waitReady(timeoutMs);
        const child = this.child;
        if (!child) {
            this.state = 'stopped';
            return { unlinked: false };
        }
        const exited = new Promise((resolve) => child.once('exit', resolve));
        let result = { unlinked: false };
        try {
            if (this.state === 'ready') {
                const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
                result = await this.requestExit(unlink, force).finally(() => clearTimeout(timer));
            } else {
                child.kill('SIGTERM');
            }
        } catch (error) {
            this.log.warn(`catpanel-ipcd stop: ${error.message}`);
            child.kill('SIGTERM');
        }
        const killer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        await exited;
        clearTimeout(killer);
        this.state = 'stopped';
        return result;
    }

    requestExit(unlink, force) {
        return new Promise((resolve, reject) => {
            this.pending.push({ re: 'exit', resolve, reject, timer: null });
            this.child.stdin.write(unlink ? (force ? 'exit unlink force\n' : 'exit unlink\n') : 'exit\n');
        });
    }

    describe() {
        return { state: this.state, error: this.error, segment: this.config.ipc.name, ...(this.info ?? {}), restarts: this.restarts, last_snapshot_at: this.lastSnapshotAt ? new Date(this.lastSnapshotAt).toISOString() : null };
    }
}
