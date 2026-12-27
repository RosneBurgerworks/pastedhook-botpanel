import { getPath, setPath, mergeConfig, validateConfig, schemaEntry } from './config.js';

export const RUNTIME_SETTINGS = Object.freeze([
    { key: 'ipc.restart_unresponsive', label: 'Auto-restart unresponsive bots', applies: 'now' },
    { key: 'ipc.missing_hard_limit_seconds', label: 'Restart a bot whose IPC peer is missing for (s)', applies: 'now' },
    { key: 'ipc.identity_timeout_seconds', label: 'Restart a bot whose IPC peer has no Steam id for (s)', applies: 'now' },
    { key: 'steam.login_timeout_seconds', label: 'Restart Steam if not logged in within (s)', applies: 'next Steam start' },
    { key: 'steam.webhelper.cleanup', label: 'Kill extra steamwebhelper processes once running', applies: 'next time a bot reaches running' },
    { key: 'steam.webhelper.cleanup_seconds', label: 'Webhelper cleanup delay (s)', applies: 'next time a bot reaches running' },
    { key: 'scheduler.max_starting', label: 'Max bots starting at once', applies: 'now' },
    { key: 'scheduler.steam_boot_concurrency', label: 'Max Steam boots at once', applies: 'now' },
    { key: 'scheduler.steam_boot_delay_seconds', label: 'Delay between Steam boots (s)', applies: 'now' },
    { key: 'scheduler.start_delay_seconds', label: 'Delay between start waves (s)', applies: 'now' },
    { key: 'restart.delays_seconds', label: 'Backoff before restarts (s, comma separated)', applies: 'next failure' },
    { key: 'restart.max_failures', label: 'Failures before a bot is paused', applies: 'next failure' },
    { key: 'restart.window_seconds', label: 'Failure window (s)', applies: 'next failure' },
    { key: 'restart.stable_seconds', label: 'Running this long clears the failures (s)', applies: 'next time a bot reaches running' },
    { key: 'game.fps_max', label: 'TF2 fps_max (0: no cap)', applies: 'next TF2 start' },
    { key: 'game.low_priority', label: 'TF2 -low', applies: 'next TF2 start' },
    { key: 'ban_tracker.enabled', label: 'Account ban tracker', applies: 'now' },
    { key: 'ban_tracker.advance_generation', label: 'Move a banned bot to its next accounts generation', applies: 'now' },
    { key: 'ban_tracker.interval_seconds', label: 'Ban tracker: seconds between checks (one bot each)', applies: 'next check' }
]);

const BY_KEY = new Map(RUNTIME_SETTINGS.map((setting) => [setting.key, setting]));

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isRuntimeSetting(key) {
    return BY_KEY.has(key);
}

export function describeSettings(config) {
    return RUNTIME_SETTINGS.map(({ key, label, applies }) => {
        const entry = schemaEntry(key);
        return { key, label, type: entry.type, value: getPath(config, key), default: entry.default, min: entry.min ?? null, max: entry.max ?? null, applies, doc: entry.doc };
    });
}

export function coerceSetting(key, raw) {
    const entry = schemaEntry(key);
    if (!entry || typeof raw !== 'string')
        return raw;
    const text = raw.trim();
    switch (entry.type) {
    case 'boolean':
        if (/^(?:true|on|yes|1)$/i.test(text))
            return true;
        if (/^(?:false|off|no|0)$/i.test(text))
            return false;
        return raw;
    case 'integer':
        return /^-?[0-9]+$/.test(text) ? Number(text) : raw;
    case 'integer[]':
        return text.split(/[\s,]+/).filter(Boolean).map((part) => (/^-?[0-9]+$/.test(part) ? Number(part) : part));
    default:
        return raw;
    }
}

export function applySettings(config, input) {
    if (!isPlainObject(input) || !Object.keys(input).length)
        return { error: 'give one or more settings as {"settings": {"key": value}}' };
    const patch = {};
    const keys = [];
    for (const [key, value] of Object.entries(input)) {
        if (!BY_KEY.has(key))
            return { error: `${key} cannot be changed while the panel runs; these can: ${RUNTIME_SETTINGS.map((setting) => setting.key).join(', ')}` };
        setPath(patch, key, value);
        keys.push(key);
    }
    let next;
    try {
        next = validateConfig(mergeConfig(config, patch));
    } catch (error) {
        return { error: error.problems ? error.problems.join('; ') : error.message };
    }
    const changed = keys.filter((key) => JSON.stringify(getPath(config, key)) !== JSON.stringify(getPath(next, key)));
    return { config: next, patch, changed };
}

export function settingsText(config, keys) {
    return keys.map((key) => `${key}=${JSON.stringify(getPath(config, key))}`).join(', ');
}
