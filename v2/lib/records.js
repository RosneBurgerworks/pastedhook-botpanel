import fs from 'node:fs';
import path from 'node:path';
import { botIdFromName, botName } from './paths.js';
import { parseStat } from './ipc.js';

export const RECORD_VERSION = 1;

export function recordsDir(config) {
    return path.join(config.paths.runtime_dir, 'bots');
}

export function recordPath(config, botId) {
    return path.join(recordsDir(config), `${botName(botId)}.json`);
}

export function spoolPath(config, botId, kind) {
    return path.join(config.paths.runtime_dir, 'spool', `${botName(botId)}.${kind}.out`);
}

export function readRecord(file) {
    try {
        const record = JSON.parse(fs.readFileSync(file, 'utf8'));
        return record?.version === RECORD_VERSION && Number.isSafeInteger(record.bot_id) && record.state && typeof record.state.name === 'string' ? record : null;
    } catch {
        return null;
    }
}

export function writeRecord(file, record) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
}

export function recordedBots(config) {
    let names;
    try {
        names = fs.readdirSync(recordsDir(config));
    } catch {
        return [];
    }
    return names.map((name) => (/^b[0-9]{1,3}\.json$/.test(name) ? botIdFromName(name.slice(0, -5)) : null)).filter((botId) => botId && botId <= 200).sort((a, b) => a - b);
}

export function processStart(pid, procDir = '/proc') {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return null;
    try {
        return parseStat(fs.readFileSync(path.join(procDir, String(pid), 'stat'), 'utf8'))?.starttime ?? null;
    } catch {
        return null;
    }
}

export function processEntry(pid, procDir = '/proc') {
    const start = processStart(pid, procDir);
    return start === null ? null : { pid, start };
}

export function processAlive(entry, procDir = '/proc') {
    return Boolean(entry && Number.isSafeInteger(entry.start) && processStart(entry.pid, procDir) === entry.start);
}
