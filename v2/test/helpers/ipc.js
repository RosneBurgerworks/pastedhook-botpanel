import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const V2 = path.resolve(here, '../..');
const REPO = path.resolve(V2, '..');
const IPC = path.join(V2, 'ipc');
export const IPCD = path.join(IPC, 'build', 'catpanel-ipcd');
const STRUCTS = path.join(REPO, 'catbot-ipc-server-main', 'src');
const SIMPLEIPC_CANDIDATES = [
    process.env.CATPANEL_SIMPLEIPC_INCLUDE,
    path.join(os.homedir(), 'pastedhook', 'external', 'simple-ipc', 'include'),
    path.join(REPO, 'catbot-ipc-server-main', 'simple-ipc', 'include')
].filter(Boolean);

function upToDate(target, sources) {
    try {
        const built = fs.statSync(target).mtimeMs;
        return sources.every((source) => fs.statSync(source).mtimeMs <= built);
    } catch {
        return false;
    }
}

function compile(target, sources, args) {
    if (upToDate(target, sources))
        return target;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
        execFileSync('g++', [...args, '-o', temp], { stdio: 'pipe' });
        fs.renameSync(temp, target);
    } finally {
        fs.rmSync(temp, { force: true });
    }
    return target;
}

export function buildIpcd() {
    const source = path.join(IPC, 'catpanel-ipcd.cpp');
    return compile(IPCD, [source, path.join(IPC, 'layout.hpp')], ['-std=c++20', '-O2', '-Wall', '-Wextra', '-Werror', '-pedantic', source]);
}

export function simpleIpcInclude() {
    if (!fs.existsSync('/usr/include/boost/interprocess/sync/interprocess_mutex.hpp') || !fs.existsSync(path.join(STRUCTS, 'cathookipc.hpp')))
        return null;
    return SIMPLEIPC_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, 'SimpleIPC', 'ipcb.hpp'))) ?? null;
}

export function buildSimpleIpc(name) {
    const include = simpleIpcInclude();
    if (!include)
        return null;
    const source = path.join(IPC, 'test', `${name}.cpp`);
    const headers = ['ipcb.hpp', 'cmp.hpp', 'util.hpp'].map((file) => path.join(include, 'SimpleIPC', file)).filter((file) => fs.existsSync(file));
    return compile(path.join(IPC, 'build', 'test', name), [source, path.join(STRUCTS, 'cathookipc.hpp'), ...headers], ['-std=c++20', '-O1', '-w', '-I', include, '-I', STRUCTS, source, '-lpthread', '-lrt']);
}

export function segmentName(tag) {
    return `catpanel_test_${tag}_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
}

export function segmentPath(name) {
    return path.join('/dev/shm', name);
}

export function removeSegment(name) {
    fs.rmSync(segmentPath(name), { force: true });
}

export const hexOf = (text) => Buffer.from(text, 'utf8').toString('hex');
export const textOf = (hex) => Buffer.from(hex, 'hex').toString('utf8');

export class Lines {
    constructor(file, args, options = {}) {
        this.child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options });
        this.lines = [];
        this.waiters = [];
        this.stderr = '';
        this.closed = false;
        let buffer = '';
        this.child.stdout.setEncoding('utf8');
        this.child.stdout.on('data', (chunk) => {
            buffer += chunk;
            let end;
            while ((end = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                let value;
                try {
                    value = JSON.parse(line);
                } catch {
                    value = { raw: line };
                }
                this.lines.push(value);
            }
            this.wake();
        });
        this.child.stderr.on('data', (chunk) => { this.stderr += chunk; });
        this.child.stdin.on('error', () => {});
        this.exited = new Promise((resolve) => this.child.on('exit', (code, signal) => {
            this.closed = true;
            this.wake();
            resolve({ code, signal });
        }));
    }

    wake() {
        for (const waiter of [...this.waiters])
            waiter();
    }

    next(predicate = () => true, timeoutMs = 5000) {
        return new Promise((resolve, reject) => {
            const check = () => {
                const index = this.lines.findIndex(predicate);
                if (index >= 0) {
                    done();
                    resolve(this.lines.splice(index, 1)[0]);
                } else if (this.closed) {
                    done();
                    reject(new Error(`process exited before a matching line; stderr: ${this.stderr.slice(-500)}`));
                }
            };
            const timer = setTimeout(() => {
                done();
                reject(new Error(`timed out waiting for a line; have ${JSON.stringify(this.lines).slice(0, 400)}; stderr: ${this.stderr.slice(-300)}`));
            }, timeoutMs);
            const done = () => {
                clearTimeout(timer);
                this.waiters = this.waiters.filter((entry) => entry !== check);
            };
            this.waiters.push(check);
            check();
        });
    }

    send(line) {
        this.child.stdin.write(`${line}\n`);
    }

    request(line, re = line.split(' ')[0], timeoutMs = 5000) {
        this.send(line);
        return this.next((value) => value.re === re, timeoutMs);
    }

    async close(signal = null, timeoutMs = 3000) {
        if (signal)
            this.child.kill(signal);
        else
            this.child.stdin.end();
        const timer = setTimeout(() => this.child.kill('SIGKILL'), timeoutMs);
        const result = await this.exited;
        clearTimeout(timer);
        return result;
    }
}
