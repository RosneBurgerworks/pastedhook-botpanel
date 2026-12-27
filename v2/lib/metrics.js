import fs from 'node:fs';
import path from 'node:path';
import { processTree } from './steam.js';

export const PAGE_BYTES = 4096;
export const CLOCK_TICKS = 100;

export function parseProcStat(line) {
    const open = line.indexOf('(');
    const close = line.lastIndexOf(')');
    if (open < 0 || close < open)
        return null;
    const fields = line.slice(close + 2).split(' ');
    const pid = Number.parseInt(line, 10);
    const entry = {
        pid,
        comm: line.slice(open + 1, close),
        state: fields[0],
        ppid: Number(fields[1]),
        pgrp: Number(fields[2]),
        utime: Number(fields[11]),
        stime: Number(fields[12]),
        threads: Number(fields[17]),
        starttime: Number(fields[19]),
        rss: Number(fields[21])
    };
    return Number.isSafeInteger(pid) && Number.isSafeInteger(entry.ppid) && Number.isFinite(entry.utime) ? entry : null;
}

export function readFullProcTable(procDir = '/proc') {
    const table = new Map();
    for (const name of fs.readdirSync(procDir)) {
        if (!/^[0-9]+$/.test(name))
            continue;
        try {
            const entry = parseProcStat(fs.readFileSync(path.join(procDir, name, 'stat'), 'utf8'));
            if (entry)
                table.set(entry.pid, entry);
        } catch {
        }
    }
    return table;
}

export function findInTree(table, rootPid, comm) {
    if (!rootPid || !table.has(rootPid))
        return null;
    return processTree(table, rootPid).map((pid) => table.get(pid)).filter((entry) => entry?.comm === comm).sort((a, b) => a.starttime - b.starttime)[0] ?? null;
}

function usage(table, pids) {
    let rss = 0;
    let threads = 0;
    let ticks = 0;
    for (const pid of pids) {
        const entry = table.get(pid);
        if (!entry)
            continue;
        rss += entry.rss;
        threads += entry.threads;
        ticks += entry.utime + entry.stime;
    }
    return { processes: pids.length, rss, threads, ticks };
}

export class MetricsSampler {
    constructor({ now = Date.now, hz = CLOCK_TICKS, page = PAGE_BYTES } = {}) {
        this.now = now;
        this.hz = hz;
        this.page = page;
        this.previous = new Map();
    }

    measure(table, botId, { steam = null, game = null } = {}) {
        const at = this.now();
        const gamePids = game && table.has(game) ? processTree(table, game) : [];
        const gameSet = new Set(gamePids);
        const steamPids = steam && table.has(steam) ? processTree(table, steam).filter((pid) => !gameSet.has(pid)) : [];
        const result = { at: new Date(at).toISOString() };
        const before = this.previous.get(botId);
        const current = { at, roots: { steam, game } };
        for (const [kind, pids] of [['steam', steamPids], ['game', gamePids]]) {
            if (!pids.length) {
                result[kind] = null;
                continue;
            }
            const used = usage(table, pids);
            current[kind] = used.ticks;
            const seconds = before ? (at - before.at) / 1000 : 0;
            const same = before && before.roots[kind] === current.roots[kind] && before[kind] !== undefined;
            const cpu = same && seconds > 0 ? Math.max(0, Math.round(((used.ticks - before[kind]) / this.hz / seconds) * 1000) / 10) : null;
            result[kind] = { processes: used.processes, rss_mb: Math.round((used.rss * this.page) / 1048576), threads: used.threads, cpu };
        }
        this.previous.set(botId, current);
        const parts = [result.steam, result.game].filter(Boolean);
        result.total = parts.length ? { rss_mb: parts.reduce((sum, part) => sum + part.rss_mb, 0), cpu: parts.every((part) => part.cpu !== null) ? Math.round(parts.reduce((sum, part) => sum + part.cpu, 0) * 10) / 10 : null } : null;
        return result;
    }

    forget(botId) {
        this.previous.delete(botId);
    }
}

export async function readPss(pid, procDir = '/proc') {
    try {
        const match = /^Pss:\s+([0-9]+) kB/m.exec(await fs.promises.readFile(path.join(procDir, String(pid), 'smaps_rollup'), 'utf8'));
        return match ? Number(match[1]) : 0;
    } catch {
        return 0;
    }
}

export async function memoryOf(table, { steam = null, game = null } = {}, { read = readPss, now = Date.now } = {}) {
    const gamePids = game && table.has(game) ? processTree(table, game) : [];
    const gameSet = new Set(gamePids);
    const steamPids = steam && table.has(steam) ? processTree(table, steam).filter((pid) => !gameSet.has(pid)) : [];
    const sum = async (pids) => {
        if (!pids.length)
            return null;
        let kb = 0;
        for (const pid of pids)
            kb += await read(pid);
        return Math.round(kb / 1024);
    };
    const steamMb = await sum(steamPids);
    const gameMb = await sum(gamePids);
    return { at: now(), steam: steamMb, game: gameMb, total: steamMb === null && gameMb === null ? null : (steamMb ?? 0) + (gameMb ?? 0) };
}

export function withMemory(metrics, memory) {
    if (!metrics || !memory)
        return metrics;
    const part = (value, pss) => (value ? { ...value, pss_mb: pss } : value);
    return { ...metrics, steam: part(metrics.steam, memory.steam), game: part(metrics.game, memory.game), total: part(metrics.total, memory.total), memory_at: new Date(memory.at).toISOString() };
}
