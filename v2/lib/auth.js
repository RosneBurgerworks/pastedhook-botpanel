import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

export const SCRYPT_DEFAULTS = Object.freeze({ N: 32768, r: 8, p: 1, keylen: 32 });
export const PASSWORD_MIN_CHARS = 8;
export const PASSWORD_MAX_BYTES = 1024;
export const SESSION_COOKIE = 'catpanel_session';
export const CSRF_HEADER = 'x-csrf-token';
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;
const SESSION_KEY = /^[0-9a-f]{64}$/;

function scryptOptions({ N, r, p }) {
    return { N, r, p, maxmem: 256 * N * r + 1048576 };
}

function sane({ N, r, p, keylen }) {
    return [N, r, p, keylen].every(Number.isSafeInteger)
        && N >= 2 && N <= 1048576 && (N & (N - 1)) === 0
        && r >= 1 && r <= 32 && p >= 1 && p <= 16 && keylen >= 16 && keylen <= 128;
}

export function passwordProblem(password) {
    if (typeof password !== 'string')
        return 'the password must be a string';
    if ([...password].length < PASSWORD_MIN_CHARS)
        return `the password needs at least ${PASSWORD_MIN_CHARS} characters`;
    if (Buffer.byteLength(password) > PASSWORD_MAX_BYTES)
        return `the password must be at most ${PASSWORD_MAX_BYTES} bytes`;
    if (/[\0\r\n]/.test(password))
        return 'the password must not contain line breaks or NUL';
    return null;
}

export async function hashPassword(password, params = SCRYPT_DEFAULTS) {
    const problem = passwordProblem(password);
    if (problem)
        throw new Error(problem);
    if (!sane(params))
        throw new Error('bad scrypt parameters');
    const salt = crypto.randomBytes(16);
    const hash = await scryptAsync(password.normalize('NFC'), salt, params.keylen, scryptOptions(params));
    return { algorithm: 'scrypt', N: params.N, r: params.r, p: params.p, keylen: params.keylen, salt: salt.toString('base64'), hash: hash.toString('base64') };
}

export async function verifyPassword(record, password) {
    if (!record || record.algorithm !== 'scrypt' || typeof password !== 'string' || !sane(record))
        return false;
    if (Buffer.byteLength(password) > PASSWORD_MAX_BYTES)
        return false;
    const salt = Buffer.from(String(record.salt), 'base64');
    const expected = Buffer.from(String(record.hash), 'base64');
    if (salt.length < 16 || expected.length !== record.keylen)
        return false;
    const actual = await scryptAsync(password.normalize('NFC'), salt, record.keylen, scryptOptions(record));
    return crypto.timingSafeEqual(actual, expected);
}

function writePrivateJson(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        fs.renameSync(temp, file);
    } finally {
        fs.rmSync(temp, { force: true });
    }
}

function checkPrivateFile(file, stat) {
    if (!stat.isFile())
        throw new Error(`${file} is not a regular file`);
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid())
        throw new Error(`${file} is owned by uid ${stat.uid}, not by this user`);
    if (stat.mode & 0o022)
        throw new Error(`${file} is writable by group or others (mode ${(stat.mode & 0o777).toString(8)}); fix with chmod 600`);
}

export function readAuthFile(file) {
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch (error) {
        if (error.code === 'ENOENT')
            return { password: null, generation: 0, updated_at: null };
        throw error;
    }
    checkPrivateFile(file, stat);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
        password: data && typeof data.password === 'object' ? data.password : null,
        generation: Number.isSafeInteger(data?.generation) ? data.generation : 0,
        updated_at: typeof data?.updated_at === 'string' ? data.updated_at : null
    };
}

export function writeAuthFile(file, { password, generation }) {
    writePrivateJson(file, { version: 1, password, generation, updated_at: new Date().toISOString() });
}

export async function setPassword(file, password, params = SCRYPT_DEFAULTS) {
    const record = await hashPassword(password, params);
    const current = readAuthFile(file);
    writeAuthFile(file, { password: record, generation: current.generation + 1 });
    return current.generation + 1;
}

export function revokeAllSessions(file) {
    const current = readAuthFile(file);
    writeAuthFile(file, { password: current.password, generation: current.generation + 1 });
    return current.generation + 1;
}

export class AuthState {
    constructor(file) {
        this.file = file;
        this.stamp = undefined;
        this.value = null;
    }

    current() {
        let stat = null;
        try {
            stat = fs.lstatSync(this.file);
        } catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
        const stamp = stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}:${stat.mode}` : null;
        if (stamp !== this.stamp || !this.value) {
            this.value = readAuthFile(this.file);
            this.stamp = stamp;
        }
        return this.value;
    }
}

function sessionKey(id) {
    return crypto.createHash('sha256').update(id).digest('hex');
}

export function csrfToken(id) {
    return crypto.createHash('sha256').update('catpanel-csrf\0').update(id).digest('base64url');
}

export function tokensEqual(given, expected) {
    const a = crypto.createHash('sha256').update(String(given ?? '')).digest();
    const b = crypto.createHash('sha256').update(String(expected ?? '')).digest();
    return crypto.timingSafeEqual(a, b);
}

export class SessionStore {
    constructor({ file, idleMs, maxMs, generation = () => 0, now = Date.now, limit = 200, touchSaveMs = 60000 }) {
        this.file = file;
        this.idleMs = idleMs;
        this.maxMs = maxMs;
        this.generation = generation;
        this.now = now;
        this.limit = limit;
        this.touchSaveMs = touchSaveMs;
        this.sessions = new Map();
        this.savedAt = 0;
        this.loadError = null;
        this.load();
    }

    load() {
        let data;
        try {
            const stat = fs.lstatSync(this.file);
            checkPrivateFile(this.file, stat);
            data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT')
                this.loadError = error.message;
            return;
        }
        for (const [key, entry] of Object.entries(data?.sessions ?? {})) {
            if (!SESSION_KEY.test(key) || !entry || typeof entry !== 'object')
                continue;
            const { created, last_seen: lastSeen, generation, address } = entry;
            if (![created, lastSeen, generation].every(Number.isSafeInteger))
                continue;
            this.sessions.set(key, { created, last_seen: lastSeen, generation, address: typeof address === 'string' ? address : null });
        }
        this.prune(false);
    }

    save() {
        writePrivateJson(this.file, { version: 1, sessions: Object.fromEntries(this.sessions) });
        this.savedAt = this.now();
    }

    alive(entry, time) {
        return entry.generation === this.generation() && time - entry.last_seen < this.idleMs && time - entry.created < this.maxMs;
    }

    prune(save = true) {
        const time = this.now();
        let changed = false;
        for (const [key, entry] of this.sessions) {
            if (!this.alive(entry, time)) {
                this.sessions.delete(key);
                changed = true;
            }
        }
        if (changed && save)
            this.save();
        return changed;
    }

    create({ address = null } = {}) {
        this.prune(false);
        while (this.sessions.size >= this.limit) {
            let oldest = null;
            for (const [key, entry] of this.sessions) {
                if (!oldest || entry.last_seen < oldest[1].last_seen)
                    oldest = [key, entry];
            }
            this.sessions.delete(oldest[0]);
        }
        const id = crypto.randomBytes(32).toString('base64url');
        const time = this.now();
        this.sessions.set(sessionKey(id), { created: time, last_seen: time, generation: this.generation(), address });
        this.save();
        return { id, csrf: csrfToken(id), expires_at: time + this.maxMs };
    }

    lookup(id) {
        if (typeof id !== 'string' || !SESSION_ID.test(id))
            return null;
        const key = sessionKey(id);
        const entry = this.sessions.get(key);
        if (!entry)
            return null;
        const time = this.now();
        if (!this.alive(entry, time)) {
            this.sessions.delete(key);
            this.save();
            return null;
        }
        entry.last_seen = time;
        if (time - this.savedAt >= this.touchSaveMs)
            this.save();
        return { id, csrf: csrfToken(id), created: entry.created, expires_at: Math.min(entry.created + this.maxMs, time + this.idleMs) };
    }

    delete(id) {
        if (typeof id !== 'string' || !SESSION_ID.test(id))
            return false;
        const removed = this.sessions.delete(sessionKey(id));
        if (removed)
            this.save();
        return removed;
    }

    count() {
        const time = this.now();
        return [...this.sessions.values()].filter((entry) => this.alive(entry, time)).length;
    }
}

export class LoginLimiter {
    constructor({ perAddress = 10, total = perAddress * 3, windowMs = 60000, now = Date.now, maxAddresses = 4096 } = {}) {
        this.perAddress = perAddress;
        this.total = total;
        this.windowMs = windowMs;
        this.now = now;
        this.maxAddresses = maxAddresses;
        this.byAddress = new Map();
        this.all = [];
    }

    trim(time) {
        const cutoff = time - this.windowMs;
        while (this.all.length && this.all[0] <= cutoff)
            this.all.shift();
        for (const [address, list] of this.byAddress) {
            while (list.length && list[0] <= cutoff)
                list.shift();
            if (!list.length)
                this.byAddress.delete(address);
        }
    }

    retryAfter(address) {
        const time = this.now();
        this.trim(time);
        const waits = [];
        const list = this.byAddress.get(address) ?? [];
        if (list.length >= this.perAddress)
            waits.push(list[list.length - this.perAddress] + this.windowMs - time);
        if (this.all.length >= this.total)
            waits.push(this.all[this.all.length - this.total] + this.windowMs - time);
        return waits.length ? Math.max(1, Math.ceil(Math.max(...waits) / 1000)) : 0;
    }

    fail(address) {
        const time = this.now();
        this.trim(time);
        if (!this.byAddress.has(address) && this.byAddress.size >= this.maxAddresses)
            this.byAddress.delete(this.byAddress.keys().next().value);
        const list = this.byAddress.get(address) ?? [];
        list.push(time);
        this.byAddress.set(address, list);
        this.all.push(time);
    }

    succeed(address) {
        this.byAddress.delete(address);
    }
}

export function parseCookies(header) {
    const cookies = new Map();
    for (const part of String(header ?? '').split(';')) {
        const index = part.indexOf('=');
        if (index <= 0)
            continue;
        const name = part.slice(0, index).trim();
        let value = part.slice(index + 1).trim();
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
            value = value.slice(1, -1);
        if (name && !cookies.has(name))
            cookies.set(name, value);
    }
    return cookies;
}

export function sessionCookie(id, { secure = false, maxAgeSeconds }) {
    return [`${SESSION_COOKIE}=${id}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`, ...(secure ? ['Secure'] : [])].join('; ');
}

export function expiredSessionCookie({ secure = false } = {}) {
    return [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0', ...(secure ? ['Secure'] : [])].join('; ');
}

export function normalizeHost(value, defaultPort = 80) {
    const host = String(value ?? '').trim().toLowerCase();
    if (/^\[[0-9a-f:.]+\](?::[0-9]{1,5})?$/.test(host))
        return /\]:[0-9]+$/.test(host) ? host : `${host}:${defaultPort}`;
    if (/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/.test(host))
        return host.includes(':') ? host : `${host}:${defaultPort}`;
    return null;
}

export function allowedHosts({ bind, port, extra = [] }) {
    const hosts = new Set(['127.0.0.1', 'localhost', '[::1]'].map((name) => `${name}:${port}`));
    const bound = String(bind ?? '').toLowerCase();
    if (bound && !['0.0.0.0', '::', '[::]'].includes(bound))
        hosts.add(normalizeHost(bound.includes(':') && !bound.startsWith('[') ? `[${bound}]:${port}` : `${bound}:${port}`));
    for (const entry of extra) {
        const name = String(entry).toLowerCase();
        const withPort = /:[0-9]+$/.test(name) && !name.endsWith(']') ? name : `${name}:${port}`;
        const normal = normalizeHost(withPort);
        if (normal)
            hosts.add(normal);
    }
    hosts.delete(null);
    return hosts;
}

export function requestOrigin(headers) {
    const origin = headers.origin;
    if (origin !== undefined)
        return origin === 'null' ? null : String(origin);
    if (!headers.referer)
        return null;
    try {
        return new URL(String(headers.referer)).origin;
    } catch {
        return null;
    }
}

export function sameOrigin(headers) {
    const origin = requestOrigin(headers);
    if (!origin)
        return false;
    let url;
    try {
        url = new URL(origin);
    } catch {
        return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        return false;
    const originHost = normalizeHost(url.host, url.protocol === 'https:' ? 443 : 80);
    const requestHost = normalizeHost(headers.host);
    return Boolean(originHost) && originHost === requestHost;
}
