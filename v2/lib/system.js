import { createLogger } from './log.js';
import { DisplayPool } from './display.js';
import { RootCtl } from './rootctl.js';
import { BotRunner } from './runner.js';
import { botName } from './paths.js';

const RESTING = new Set(['idle', 'backoff', 'paused', 'auth_invalid', 'account_disabled']);

export function createBotSystem({ config, mode = 'real', extraEnv = {}, echo = null }) {
    const logOptions = { dir: config.paths.logs_dir, debug: config.log.debug, maxBytes: config.log.max_bytes, keep: config.log.keep, echo };
    const log = createLogger({ ...logOptions, name: 'daemon' });
    const forward = (level, message, extra) => log[level](message, extra);
    const displays = new DisplayPool({ display: config.display, logsDir: config.paths.logs_dir, env: { PATH: process.env.PATH, ...extraEnv }, log: forward });
    const rootctl = new RootCtl({ helper: config.root_helper.path, sudo: config.root_helper.sudo, mode: mode === 'dry' ? 'record' : 'sudo', log: forward });
    const runners = new Map();

    function runner(botId) {
        if (!Number.isSafeInteger(botId) || botId < 1 || botId > 200)
            throw new Error(`invalid bot id ${botId}`);
        if (!runners.has(botId)) {
            const logger = createLogger({ ...logOptions, name: botName(botId), fields: { bot: botName(botId) } });
            runners.set(botId, new BotRunner({ botId, config, displays, rootctl, logger, mode, extraEnv }));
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
        await displays.releaseAll();
        for (const bot of runners.values())
            bot.close();
        log.close();
    }

    function summary() {
        const byState = {};
        for (const bot of runners.values())
            byState[bot.state.name] = (byState[bot.state.name] || 0) + 1;
        return { total: runners.size, by_state: byState };
    }

    return { config, mode, log, displays, rootctl, runners, runner, stopAll, close, summary };
}
