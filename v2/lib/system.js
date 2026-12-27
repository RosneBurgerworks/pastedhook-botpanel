import path from 'node:path';
import { createLogger } from './log.js';
import { DisplayPool } from './display.js';
import { RootCtl } from './rootctl.js';
import { StartScheduler } from './scheduler.js';
import { BotRunner } from './runner.js';
import { botName } from './paths.js';
import { IpcServer, matchPeers, readNspids, readProcTable } from './ipc.js';
import { recordedBots } from './records.js';
import { BanTracker } from './bans.js';
import { MetricsSampler, memoryOf, readFullProcTable } from './metrics.js';
import { accountFor, generationOf, noAccountText, setGeneration } from './generations.js';

const RESTING = new Set(['idle', 'backoff', 'paused', 'auth_invalid', 'account_disabled']);

export function schedulerOptions(config) {
    return {
        concurrency: config.scheduler.steam_boot_concurrency,
        maxStarting: config.scheduler.max_starting,
        bootDelayMs: config.scheduler.steam_boot_delay_seconds * 1000,
        waveDelayMs: config.scheduler.start_delay_seconds * 1000
    };
}

export function createBotSystem({ config, mode = 'real', extraEnv = {}, echo = null, startIpc = true, fetch = mode === 'dry' ? null : globalThis.fetch }) {
    const logOptions = { dir: config.paths.logs_dir, debug: config.log.debug, maxBytes: config.log.max_bytes, keep: config.log.keep, echo };
    const log = createLogger({ ...logOptions, name: 'daemon' });
    const forward = (level, message, extra) => log[level](message, extra);
    const displays = new DisplayPool({ display: config.display, logsDir: config.paths.logs_dir, env: { PATH: process.env.PATH, ...extraEnv }, log: forward });
    const rootctl = new RootCtl({ helper: config.root_helper.path, sudo: config.root_helper.sudo, mode: mode === 'dry' ? 'record' : 'sudo', log: forward });
    const runners = new Map();
    const ipc = new IpcServer({ config, log });
    let ipcTimer = null;
    let polling = false;
    let lastPollError = null;

    async function pollIpc() {
        if (polling || ipc.state !== 'ready')
            return;
        polling = true;
        try {
            const snapshot = await ipc.query();
            const roots = new Map([...runners].map(([botId, bot]) => [botId, bot.processRoots()]).filter(([, pids]) => pids.length));
            const matches = roots.size ? matchPeers(snapshot.peers, roots, { table: readProcTable(), nspids: (pid) => readNspids(pid) }) : new Map();
            for (const [botId, bot] of runners)
                bot.observeIpc(matches.get(botId) ?? null);
            lastPollError = null;
        } catch (error) {
            if (error.message !== lastPollError)
                log.warn(`IPC poll failed: ${error.message}`);
            lastPollError = error.message;
        } finally {
            polling = false;
        }
    }

    if (startIpc) {
        ipc.start();
        ipcTimer = setInterval(pollIpc, config.ipc.query_interval_ms);
        ipcTimer.unref?.();
    }

    let current = config;
    const scheduler = new StartScheduler({
        ...schedulerOptions(config),
        onGrant: (botId, attempt) => runners.get(botId)?.dispatch({ type: 'slot_granted', attempt })
    });

    function advanceGeneration(botId, { reason, generation }) {
        const bot = runners.get(botId);
        const next = Math.max(generationOf(current, botId), generation + 1);
        setGeneration(current, botId, next, { reason, by: 'ban tracker', line: botId });
        const found = accountFor(current, botId, next);
        if (found.account) {
            log.warn(`b${botId}: moved to accounts generation ${next} (${path.basename(found.file)} line ${botId}) because ${reason}; restarting it`, { bot: `b${botId}`, generation: next });
            bot?.restart(`accounts generation ${next}: ${reason}`);
        } else {
            log.error(`b${botId}: moved to accounts generation ${next} because ${reason}, but ${noAccountText(botId, found)}; stopping it`, { bot: `b${botId}`, generation: next });
            bot?.stop(`banned (${reason}); ${noAccountText(botId, found)}`);
        }
        return { generation: next, account: Boolean(found.account) };
    }

    const bans = new BanTracker({
        getConfig: () => current,
        bots: () => [...runners.values()].map((bot) => bot.banView()),
        onConfirmed: (botId, info) => {
            try {
                advanceGeneration(botId, info);
            } catch (error) {
                log.error(`b${botId}: moving to the next accounts generation failed: ${error.message}`);
            }
        },
        log: { warn: (message, extra) => log.warn(message, extra) },
        fetch
    });
    bans.start();

    const sampler = new MetricsSampler();
    let memoryRunning = null;
    async function sampleMemory(active, table) {
        const due = active.filter((bot) => !bot.memory || Date.now() - bot.memory.at >= current.metrics.memory_interval_seconds * 1000).slice(0, 4);
        for (const bot of due) {
            const roots = { steam: bot.children.steam?.pid ?? null, game: bot.children.game?.pid ?? null };
            const memory = await memoryOf(table, roots);
            if (bot.children.steam?.pid === roots.steam && bot.children.game?.pid === roots.game)
                bot.memory = memory;
        }
    }
    function sampleMetrics() {
        const active = [...runners.values()].filter((bot) => bot.processRoots().length);
        if (!active.length)
            return memoryRunning ?? Promise.resolve();
        let table;
        try {
            table = readFullProcTable();
        } catch {
            return memoryRunning ?? Promise.resolve();
        }
        for (const bot of active)
            bot.metrics = sampler.measure(table, bot.botId, { steam: bot.children.steam?.pid ?? null, game: bot.children.game?.pid ?? null });
        memoryRunning ??= sampleMemory(active, table).catch(() => {}).finally(() => {
            memoryRunning = null;
        });
        return memoryRunning;
    }
    const metricsTimer = current.metrics.interval_seconds > 0 ? setInterval(sampleMetrics, current.metrics.interval_seconds * 1000) : null;
    metricsTimer?.unref?.();

    function runner(botId) {
        if (!Number.isSafeInteger(botId) || botId < 1 || botId > 200)
            throw new Error(`invalid bot id ${botId}`);
        if (!runners.has(botId)) {
            const logger = createLogger({ ...logOptions, name: botName(botId), fields: { bot: botName(botId) } });
            const bot = new BotRunner({ botId, config: current, displays, rootctl, logger, ipc, scheduler, mode, extraEnv });
            bot.on('transition', (entry) => scheduler.observe(botId, entry.to));
            runners.set(botId, bot);
        }
        return runners.get(botId);
    }

    async function stopAll(timeoutMs) {
        const waits = [];
        for (const bot of runners.values()) {
            if (bot.detached)
                continue;
            bot.stop('daemon shutdown');
            waits.push(bot.waitFor((state) => RESTING.has(state.name), timeoutMs).catch((error) => log.error(error.message)));
        }
        await Promise.all(waits);
        await Promise.all([...runners.values()].map((bot) => bot.chain));
    }

    async function close(timeoutMs = 30000, { keepBots = false } = {}) {
        bans.close();
        clearInterval(metricsTimer);
        const kept = keepBots ? [...runners.values()].filter((bot) => bot.detach()) : [];
        await stopAll(timeoutMs);
        scheduler.close();
        clearInterval(ipcTimer);
        if (kept.length) {
            await ipc.stop({ unlink: false });
            log.info(`catpanel-ipcd stopped; /dev/shm/${current.ipc.name} stays for the ${kept.length} bot(s) left running`, { bots: kept.map((bot) => bot.name) });
        } else {
            const remaining = await ipc.drain().catch(() => 0);
            const stopped = await ipc.stop({ unlink: true, force: true });
            if (stopped.re === 'exit')
                log.info(`catpanel-ipcd stopped${stopped.unlinked ? `, /dev/shm/${current.ipc.name} removed` : ''}${remaining ? ` (${remaining} peer slot(s) not belonging to a running bot were still marked live)` : ''}`);
        }
        await displays.releaseAll({ keep: new Set(kept.map((bot) => bot.botId)) });
        for (const bot of runners.values())
            bot.close();
        log.close();
        return { kept: kept.map((bot) => bot.name) };
    }

    async function adoptRecorded() {
        const results = [];
        for (const botId of recordedBots(current)) {
            try {
                const result = await runner(botId).adopt();
                if (result)
                    results.push(result);
            } catch (error) {
                log.error(`b${botId}: adoption after the panel restart failed: ${error.message}`);
            }
        }
        if (results.length) {
            const resumed = results.filter((result) => result.resumed).map((result) => result.bot);
            const other = results.filter((result) => !result.resumed).map((result) => `${result.bot} (was ${result.previous})`);
            log.info(`after the panel restart: ${resumed.length ? `adopted ${resumed.join(' ')} running` : 'no running bot to adopt'}${other.length ? `; stopping or restarting ${other.join(', ')}` : ''}`);
        }
        return results;
    }

    function summary() {
        const byState = {};
        for (const bot of runners.values())
            byState[bot.state.name] = (byState[bot.state.name] || 0) + 1;
        return { total: runners.size, by_state: byState, start_queue: scheduler.describe() };
    }

    function drop(botId) {
        const bot = runners.get(botId);
        if (!bot || !RESTING.has(bot.state.name))
            return false;
        bot.close();
        runners.delete(botId);
        return true;
    }

    function applyConfig(next) {
        current = next;
        scheduler.configure(schedulerOptions(next));
        for (const bot of runners.values())
            bot.applyConfig(next);
    }

    return { get config() { return current; }, mode, log, displays, rootctl, ipc, scheduler, runners, runner, drop, stopAll, close, summary, pollIpc, applyConfig, adoptRecorded, bans, advanceGeneration, sampleMetrics };
}
