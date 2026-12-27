import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const BUNDLE_VERSION = 1;
const ID = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z-(game|steam)$/;
const TEXT_LIMIT = 4 * 1024 * 1024;
let gdbChain = Promise.resolve();

export function crashesDir(config, name) {
    return path.join(config.crash.dir, name);
}

export function bundleId(at, kind) {
    return `${new Date(at).toISOString().replace(/:/g, '-').replace('.', '-')}-${kind}`;
}

export function validBundleId(id) {
    return ID.test(String(id));
}

export function tailLines(file, count, maxBytes = 1024 * 1024) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
    } catch (error) {
        if (error.code === 'ENOENT')
            return '';
        throw error;
    }
    try {
        const size = fs.fstatSync(fd).size;
        const length = Math.min(size, maxBytes);
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, size - length);
        const lines = buffer.toString('utf8').split('\n');
        if (length < size)
            lines.shift();
        if (lines.at(-1) === '')
            lines.pop();
        return lines.slice(-count).join('\n') + (lines.length ? '\n' : '');
    } finally {
        fs.closeSync(fd);
    }
}

export function writeBundle(config, name, summary, files) {
    const id = bundleId(summary.at, summary.kind);
    const dir = path.join(crashesDir(config, name), id);
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 });
    const names = [];
    for (const [file, body] of Object.entries(files)) {
        if (body === null || body === undefined || body === '')
            continue;
        fs.writeFileSync(path.join(dir, file), body, { mode: 0o600 });
        names.push(file);
    }
    fs.writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify({ version: BUNDLE_VERSION, id, ...summary, at: new Date(summary.at).toISOString(), files: names }, null, 2)}\n`, { mode: 0o600 });
    return { id, dir };
}

function readSummary(dir) {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
    } catch {
        return null;
    }
}

export function listBundles(config, name) {
    const root = crashesDir(config, name);
    let entries;
    try {
        entries = fs.readdirSync(root);
    } catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw error;
    }
    return entries.filter(validBundleId).sort().reverse().map((id) => {
        const dir = path.join(root, id);
        const summary = readSummary(dir) ?? { id };
        const files = fs.readdirSync(dir).filter((file) => !file.endsWith('.tmp')).map((file) => ({ name: file, bytes: fs.statSync(path.join(dir, file)).size }));
        return { id, dir, kind: summary.kind ?? id.split('-').at(-1), at: summary.at ?? null, code: summary.code ?? null, signal: summary.signal ?? null, state: summary.state ?? null, attempt: summary.attempt ?? null, files };
    });
}

export function readBundle(config, name, id) {
    if (!validBundleId(id))
        return null;
    const dir = path.join(crashesDir(config, name), id);
    const summary = readSummary(dir);
    if (!summary)
        return null;
    const files = fs.readdirSync(dir).map((file) => ({ name: file, bytes: fs.statSync(path.join(dir, file)).size }));
    return { ...summary, dir, files };
}

export function pruneBundles(config, name) {
    const bundles = listBundles(config, name);
    const removed = [];
    for (const bundle of bundles.slice(config.crash.keep)) {
        fs.rmSync(bundle.dir, { recursive: true, force: true });
        removed.push(bundle.id);
    }
    let cores = 0;
    for (const bundle of bundles.slice(0, config.crash.keep)) {
        if (!bundle.files.some((file) => file.name === 'core'))
            continue;
        cores += 1;
        if (cores > config.crash.keep_cores)
            fs.rmSync(path.join(bundle.dir, 'core'), { force: true });
    }
    return removed;
}

export function runText(command, args, timeoutMs, { maxBuffer = 64 * 1024 * 1024 } = {}) {
    return new Promise((resolve) => {
        execFile(command, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer, env: { ...process.env, SYSTEMD_PAGER: '', PAGER: 'cat', LC_ALL: 'C' } }, (error, stdout, stderr) => {
            resolve({ ok: !error, code: error ? (error.code ?? null) : 0, text: `${stdout ?? ''}${stderr ?? ''}`, error: error ? (error.killed ? `timed out after ${timeoutMs / 1000} s` : error.message) : null });
        });
    });
}

export async function findCoredumpPid({ since, comm = 'tf_linux64', run = runText }) {
    const listed = await run('coredumpctl', ['--no-pager', '--json=short', `--since=@${Math.floor(since / 1000)}`, 'list', comm], 30000);
    if (!listed.ok)
        return { pid: null, note: `coredumpctl list found nothing (${(listed.error ?? '').split('\n')[0]})` };
    let entries;
    try {
        entries = JSON.parse(listed.text);
    } catch {
        return { pid: null, note: 'coredumpctl list did not answer in JSON' };
    }
    const pids = [...new Set((Array.isArray(entries) ? entries : []).map((entry) => entry?.pid).filter((pid) => Number.isSafeInteger(pid)))];
    if (pids.length === 1)
        return { pid: pids[0], note: `the only ${comm} core since the launch` };
    return { pid: null, note: pids.length ? `${pids.length} ${comm} cores since the launch; which one is this bot's is not known` : `no ${comm} core since the launch` };
}

export async function gdbReport({ dir, pid, since, binary, keepCore, run = runText }) {
    const out = [`gdb crash report for pid ${pid ?? 'unknown'} (${new Date().toISOString()})`, ''];
    let target = pid;
    if (!target) {
        const found = await findCoredumpPid({ since, run });
        out.push(`[pid] ${found.note}`);
        target = found.pid;
    }
    const core = path.join(dir, 'core');
    if (target) {
        const info = await run('coredumpctl', ['--no-pager', 'info', String(target)], 30000);
        out.push('[coredumpctl info]', info.text.trim() || info.error || '', '');
        const dump = await run('coredumpctl', ['--no-pager', 'dump', String(target), `--output=${core}`], 300000, { maxBuffer: 1024 * 1024 });
        let size = 0;
        try {
            size = fs.statSync(core).size;
        } catch {
        }
        if (dump.ok && size > 0) {
            fs.chmodSync(core, 0o600);
            const gdb = await run('gdb', ['-n', '-q', '--batch', binary, core, '-ex', 'set pagination off', '-ex', 'info threads', '-ex', 'info sharedlibrary', '-ex', 'thread apply all bt'], 600000);
            out.push('[gdb]', gdb.text.trim() || gdb.error || '');
        } else {
            out.push(`[core] none stored for pid ${target}: ${(dump.text.trim().split('\n').at(-1) || dump.error || 'coredumpctl dump failed').replace(/\.$/, '')}. Cores are stored while TF2 runs with ulimit -c unlimited, which catpanel sets when game.core_dumps or game.gdb_crash_reports is on.`);
        }
        if (!keepCore)
            fs.rmSync(core, { force: true });
    } else {
        out.push('[gdb] skipped: no core to read');
    }
    fs.writeFileSync(path.join(dir, 'gdb.txt'), `${out.join('\n')}\n`, { mode: 0o600 });
    return { pid: target, core: keepCore && fs.existsSync(core) };
}

export function queueGdbReport(options, onDone = () => {}) {
    gdbChain = gdbChain.then(() => gdbReport(options)).then(onDone, (error) => onDone({ error: error.message }));
    return gdbChain;
}

export function capText(text) {
    if (text === null || text === undefined)
        return null;
    return text.length > TEXT_LIMIT ? text.slice(-TEXT_LIMIT) : text;
}
