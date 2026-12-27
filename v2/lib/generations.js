import fs from 'node:fs';
import path from 'node:path';
import { readAccounts, accountForBot } from './accounts.js';
import { botName } from './paths.js';

export const MAX_GENERATION = 99;
export const GENERATIONS_VERSION = 1;
const HISTORY = 20;
const cache = new Map();

export function generationFile(base, generation) {
    if (!generation)
        return base;
    const ext = path.extname(base);
    return `${ext ? base.slice(0, -ext.length) : base}${generation}${ext}`;
}

export function generationsPath(config) {
    return path.join(config.paths.state_dir, 'generations.json');
}

function cleanEntry(entry) {
    const generation = Number.isInteger(entry?.generation) && entry.generation >= 0 && entry.generation <= MAX_GENERATION ? entry.generation : 0;
    const history = Array.isArray(entry?.history) ? entry.history.filter((item) => item && typeof item === 'object' && !Array.isArray(item)).slice(-HISTORY) : [];
    return { generation, history };
}

export function readGenerations(file) {
    let stat;
    try {
        stat = fs.statSync(file);
    } catch (error) {
        if (error.code === 'ENOENT')
            return {};
        throw error;
    }
    const cached = cache.get(file);
    if (cached && cached.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size)
        return cached.bots;
    let data;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(`${file} is not valid JSON (${error.message}); fix it or remove it, which puts every bot back on accounts generation 0`);
    }
    const bots = {};
    for (const [name, entry] of Object.entries(data?.bots ?? {})) {
        if (/^b[0-9]{1,3}$/.test(name))
            bots[name] = cleanEntry(entry);
    }
    cache.set(file, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, bots });
    return bots;
}

export function generationOf(config, botId) {
    return readGenerations(generationsPath(config))[botName(botId)]?.generation ?? 0;
}

export function generationHistory(config, botId) {
    return readGenerations(generationsPath(config))[botName(botId)]?.history ?? [];
}

export function parseGeneration(text, current) {
    if (String(text) === 'next')
        return current + 1;
    if (!/^[0-9]{1,2}$/.test(String(text)))
        return null;
    return Number.parseInt(text, 10);
}

export function setGeneration(config, botId, generation, { reason = '', at = Date.now(), by = 'cli', line = null } = {}) {
    if (!Number.isInteger(generation) || generation < 0 || generation > MAX_GENERATION)
        throw new Error(`the account generation must be a whole number from 0 to ${MAX_GENERATION}`);
    const file = generationsPath(config);
    const bots = { ...readGenerations(file) };
    const name = botName(botId);
    const before = bots[name] ?? { generation: 0, history: [] };
    if (before.generation === generation)
        return { changed: false, generation, previous: generation };
    const entry = { from: before.generation, to: generation, at: new Date(at).toISOString(), by, reason: String(reason).slice(0, 300), ...(line ? { line } : {}) };
    bots[name] = { generation, history: [...before.history, entry].slice(-HISTORY) };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify({ version: GENERATIONS_VERSION, bots }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    return { changed: true, generation, previous: before.generation };
}

export function accountFor(config, botId, generation = generationOf(config, botId)) {
    const file = generationFile(config.paths.accounts_file, generation);
    try {
        const accounts = readAccounts(file);
        return { generation, file, account: accountForBot(accounts, botId), count: accounts.length, exists: true };
    } catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
        return { generation, file, account: null, count: 0, exists: false };
    }
}

export function noAccountText(botId, found) {
    const name = botName(botId);
    if (!found.exists)
        return `no account for ${name}: it is on accounts generation ${found.generation}, and ${found.file} does not exist`;
    return `no account for ${name}: ${found.file} has ${found.count} line(s), and ${name} uses line ${botId}${found.generation ? ` (accounts generation ${found.generation})` : ''}`;
}
