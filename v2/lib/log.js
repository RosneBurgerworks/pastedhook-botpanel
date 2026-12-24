import fs from 'node:fs';
import path from 'node:path';

const SECRET_KEY = /pass(word)?|secret|token|credential|cookie|authorization|csrf/i;
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function redact(value, depth = 0) {
    if (depth > 8)
        return '[depth]';
    if (Array.isArray(value))
        return value.map((item) => redact(item, depth + 1));
    if (value instanceof Error)
        return { message: value.message, code: value.code };
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value))
            out[key] = SECRET_KEY.test(key) ? '[redacted]' : redact(item, depth + 1);
        return out;
    }
    return value;
}

export class RotatingFile {
    constructor(file, { maxBytes = 10485760, keep = 5 } = {}) {
        this.file = file;
        this.maxBytes = maxBytes;
        this.keep = keep;
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        this.open();
    }

    open() {
        this.fd = fs.openSync(this.file, 'a', 0o600);
        this.size = fs.fstatSync(this.fd).size;
    }

    rotate() {
        fs.closeSync(this.fd);
        for (let generation = this.keep - 1; generation >= 1; --generation) {
            try {
                fs.renameSync(`${this.file}.${generation}`, `${this.file}.${generation + 1}`);
            } catch (error) {
                if (error.code !== 'ENOENT')
                    throw error;
            }
        }
        fs.renameSync(this.file, `${this.file}.1`);
        try {
            fs.rmSync(`${this.file}.${this.keep + 1}`, { force: true });
        } catch {
        }
        this.open();
    }

    write(data) {
        if (this.fd === null)
            return;
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        if (this.size > 0 && this.size + buffer.length > this.maxBytes)
            this.rotate();
        fs.writeSync(this.fd, buffer);
        this.size += buffer.length;
    }

    close() {
        if (this.fd !== null) {
            fs.closeSync(this.fd);
            this.fd = null;
        }
    }
}

export function createLogger({ dir, name, debug = false, maxBytes, keep, echo = null, fields = {} }) {
    const file = new RotatingFile(path.join(dir, `${name}.log`), { maxBytes, keep });
    const minimum = debug ? LEVELS.debug : LEVELS.info;
    const write = (level, msg, extra = {}) => {
        if (LEVELS[level] < minimum)
            return;
        const record = { t: new Date().toISOString(), level, ...fields, msg, ...redact(extra) };
        file.write(JSON.stringify(record) + '\n');
        if (echo)
            echo(record);
    };
    return {
        file: file.file,
        debug: (msg, extra) => write('debug', msg, extra),
        info: (msg, extra) => write('info', msg, extra),
        warn: (msg, extra) => write('warn', msg, extra),
        error: (msg, extra) => write('error', msg, extra),
        close: () => file.close()
    };
}

export function createRawLog(file, options) {
    const rotating = new RotatingFile(file, options);
    return {
        file,
        mark(text) {
            rotating.write(`==== ${new Date().toISOString()} ${text} ====\n`);
        },
        write(chunk) {
            rotating.write(chunk);
        },
        close() {
            rotating.close();
        }
    };
}

export function formatRecord(record) {
    const { t, level, msg, bot, ...rest } = record;
    const extra = Object.keys(rest).length ? ' ' + JSON.stringify(rest) : '';
    return `${t} ${level.padEnd(5)} ${bot ? bot + ' ' : ''}${msg}${extra}`;
}

export function readTail(file, { lines = 200, bytes = 262144 } = {}) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
    } catch (error) {
        if (error.code === 'ENOENT')
            return [];
        throw error;
    }
    try {
        const size = fs.fstatSync(fd).size;
        const length = Math.min(size, bytes);
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, size - length);
        const text = buffer.toString('utf8');
        const all = text.split('\n').filter(Boolean);
        if (length < size)
            all.shift();
        return all.slice(-lines).map((line) => {
            try {
                return JSON.parse(line);
            } catch {
                return { level: 'info', msg: line };
            }
        });
    } finally {
        fs.closeSync(fd);
    }
}
