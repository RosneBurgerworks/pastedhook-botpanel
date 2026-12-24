import { createLogger } from './log.js';
import { DisplayPool } from './display.js';
import { RootCtl } from './rootctl.js';
import { StartScheduler } from './scheduler.js';
import { BotRunner } from './runner.js';
import { botName } from './paths.js';
import { IpcServer, matchPeers, readNspids, readProcTable } from './ipc.js';

const RESTING = new Set(['idle', 'backoff', 'paused', 'auth_invalid', 'account_disabled']);

export function createBotSystem({ config, mode = 'real', extraEnv = {}, echo = null, startIpc = true }) {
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

    const scheduler = new StartScheduler({
        concurrency: config.scheduler.steam_boot_concurrency,
        maxStarting: config.scheduler.max_starting,
        bootDelayMs: config.scheduler.steam_boot_delay_seconds * 1000,
        waveDelayMs: config.scheduler.start_delay_seconds * 1000,
        onGrant: (botId, attempt) => runners.get(botId)?.dispatch({ type: 'slot_granted', attempt })
    });

    function runner(botId) {
        if (!Number.isSafeInteger(botId) || botId < 1 || botId > 200)
            throw new Error(`invalid bot id ${botId}`);
        if (!runners.has(botId)) {
            const logger = createLogger({ ...logOptions, name: botName(botId), fields: { bot: botName(botId) } });
            const bot = new BotRunner({ botId, config, displays, rootctl, logger, ipc, scheduler, mode, extraEnv });
            bot.on('transition', (entry) => scheduler.observe(botId, entry.to));
            runners.set(botId, bot);
        }
        return runners.get(botId);
    }

    async function stopAll(timeoutMs) {
        const waits = [];
        for (const bot of runners.values()) {
            bot.stop('daemon shutdown');
            waits.push(bot.waitFor((state) => RESTING.has(state.name), timeoutMs).catch((error) => log.error(error.message)));
        }
        await Promise.all(waits);
        await Promise.all([...runners.values()].map((bot) => bot.chain));
    }

    async function close(timeoutMs = 30000) {
        await stopAll(timeoutMs);
        scheduler.close();
        clearInterval(ipcTimer);
        const remaining = await ipc.drain().catch(() => 0);
        const stopped = await ipc.stop({ unlink: true, force: true });
        if (stopped.re === 'exit')
            log.info(`catpanel-ipcd stopped${stopped.unlinked ? `, /dev/shm/${config.ipc.name} removed` : ''}${remaining ? ` (${remaining} peer slot(s) not belonging to a running bot were still marked live)` : ''}`);
        await displays.releaseAll();
        for (const bot of runners.values())
            bot.close();
        log.close();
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

    return { config, mode, log, displays, rootctl, ipc, scheduler, runners, runner, drop, stopAll, close, summary, pollIpc };
}
