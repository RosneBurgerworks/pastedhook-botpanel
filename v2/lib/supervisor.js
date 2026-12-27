import { EventEmitter } from 'node:events';

export const STATES = Object.freeze([
    'idle', 'queued', 'preparing', 'display', 'steam_starting', 'steam_ready', 'game_starting', 'running', 'stopping',
    'backoff', 'paused', 'auth_invalid', 'account_disabled'
]);

const ACTIVE = new Set(['preparing', 'display', 'steam_starting', 'steam_ready', 'game_starting', 'running']);
const RESTING = new Set(['idle', 'backoff', 'paused', 'auth_invalid', 'account_disabled']);

export function policyFromConfig(config) {
    return Object.freeze({
        delaysMs: config.restart.delays_seconds.map((seconds) => seconds * 1000),
        maxFailures: config.restart.max_failures,
        windowMs: config.restart.window_seconds * 1000,
        stableMs: config.restart.stable_seconds * 1000,
        killGraceMs: config.bots.kill_grace_seconds * 1000,
        steamStartupMs: config.steam.startup_hard_timeout_seconds * 1000,
        steamAssumeReadyMs: config.steam.assume_ready_seconds * 1000,
        gameDelayMs: Math.max(config.steam.client_initialized_game_delay_seconds, config.steam.logged_in_game_delay_seconds) * 1000,
        gameReadyMs: config.ipc.timeout_seconds * 1000,
        steamLoginMs: config.steam.login_timeout_seconds * 1000,
        steamLoginUiMs: config.steam.login_ui_timeout_seconds * 1000,
        webhelperCleanupMs: config.steam.webhelper.cleanup ? config.steam.webhelper.cleanup_seconds * 1000 : null
    });
}

export function initialState(botId) {
    return Object.freeze({
        botId,
        bot: `b${botId}`,
        name: 'idle',
        since: 0,
        reason: null,
        attempt: 0,
        failures: [],
        processes: { steam: false, game: false },
        steamid32: null,
        display: null,
        next: null,
        backoffUntil: null
    });
}

function transition(state, name, at, reason, patch = {}) {
    return { ...state, ...patch, name, since: at, reason: reason ?? null };
}

function processesAlive(state) {
    return state.processes.steam || state.processes.game;
}

function killEffects(state, signal) {
    const effects = [];
    if (state.processes.game)
        effects.push({ type: 'kill', process: 'game', signal });
    if (state.processes.steam)
        effects.push({ type: 'kill', process: 'steam', signal });
    return effects;
}

function settle(state, at, policy) {
    const next = state.next || { name: 'idle' };
    const released = { ...state, next: null, display: null, steamid32: null };
    const effects = [{ type: 'clear_timers' }, { type: 'release' }];
    if (next.name === 'restart')
        return begin(released, at, policy, next.reason, effects);
    if (next.name === 'backoff') {
        const until = at + next.delayMs;
        effects.push({ type: 'set_timer', name: 'backoff', ms: next.delayMs });
        return { state: transition(released, 'backoff', at, next.reason, { backoffUntil: until }), effects };
    }
    return { state: transition(released, next.name, at, next.reason, { backoffUntil: null }), effects };
}

function stopTo(state, at, policy, next, reason) {
    const stopping = transition(state, 'stopping', at, reason, { next });
    if (!processesAlive(stopping))
        return settle(stopping, at, policy);
    return {
        state: stopping,
        effects: [
            { type: 'clear_timers' },
            ...killEffects(stopping, 'SIGTERM'),
            { type: 'set_timer', name: 'kill', ms: policy.killGraceMs }
        ]
    };
}

function begin(state, at, policy, reason, effects = []) {
    const queued = transition(state, 'queued', at, reason || 'start', {
        attempt: state.attempt + 1,
        processes: { steam: false, game: false },
        backoffUntil: null
    });
    return { state: queued, effects: [...effects, { type: 'clear_timers' }, { type: 'request_slot' }] };
}

function runningEffects(policy) {
    const effects = [{ type: 'set_timer', name: 'stable', ms: policy.stableMs }];
    if (policy.webhelperCleanupMs !== null && policy.webhelperCleanupMs !== undefined)
        effects.push({ type: 'set_timer', name: 'webhelper_cleanup', ms: policy.webhelperCleanupMs });
    return effects;
}

function adopt(state, event, at, policy) {
    const saved = event.restore || {};
    const restored = {
        ...state,
        attempt: Number.isSafeInteger(saved.attempt) ? saved.attempt : state.attempt,
        failures: Array.isArray(saved.failures) ? saved.failures.filter((time) => at - time < policy.windowMs) : [],
        steamid32: saved.steamid32 ?? null,
        display: saved.display ?? null,
        processes: { steam: Boolean(event.processes?.steam), game: Boolean(event.processes?.game) }
    };
    if (event.resume)
        return { state: { ...transition(restored, 'running', at, event.reason || 'adopted after a panel restart'), since: saved.since ?? at }, effects: [{ type: 'clear_timers' }, ...runningEffects(policy)] };
    const next = event.wanted ? { name: 'restart', reason: event.reason } : { name: 'idle', reason: event.reason };
    return stopTo(restored, at, policy, next, event.reason || 'adopted after a panel restart');
}

function fail(state, at, policy, reason) {
    const failures = state.failures.filter((time) => at - time < policy.windowMs);
    const counted = { ...state, failures: [...failures, at] };
    if (failures.length + 1 >= policy.maxFailures) {
        const why = `${policy.maxFailures} failures within ${policy.windowMs / 1000}s; last: ${reason}`;
        return stopTo(counted, at, policy, { name: 'paused', reason: why }, reason);
    }
    const delayMs = policy.delaysMs[Math.min(failures.length, policy.delaysMs.length - 1)];
    return stopTo(counted, at, policy, { name: 'backoff', delayMs, reason }, reason);
}

function terminal(state, at, policy, name, reason) {
    return stopTo(state, at, policy, { name, reason }, reason);
}

function stale(state, event) {
    return event.attempt !== undefined && event.attempt !== state.attempt;
}

function unchanged(state) {
    return { state, effects: [] };
}

export function step(state, event, policy) {
    const at = event.at ?? 0;
    if (stale(state, event))
        return unchanged(state);

    switch (event.type) {
    case 'start':
        if (RESTING.has(state.name))
            return begin(state.name === 'paused' ? { ...state, failures: [] } : state, at, policy, event.reason || 'start requested');
        if (state.name === 'stopping' && state.next?.name === 'idle')
            return unchanged({ ...state, next: { name: 'restart', reason: event.reason || 'start requested' } });
        return unchanged(state);
    case 'restart':
        if (RESTING.has(state.name))
            return begin({ ...state, failures: [] }, at, policy, event.reason || 'restart requested');
        if (state.name === 'stopping')
            return unchanged({ ...state, next: { name: 'restart', reason: event.reason || 'restart requested' } });
        return stopTo(state, at, policy, { name: 'restart', reason: event.reason || 'restart requested' }, event.reason || 'restart requested');
    case 'stop':
        if (state.name === 'idle')
            return unchanged(state);
        if (state.name === 'stopping')
            return unchanged({ ...state, next: { name: 'idle', reason: event.reason || 'stop requested' } });
        if (RESTING.has(state.name))
            return { state: transition(state, 'idle', at, event.reason || 'stop requested', { backoffUntil: null }), effects: [{ type: 'clear_timers' }] };
        return stopTo(state, at, policy, { name: 'idle', reason: event.reason || 'stop requested' }, event.reason || 'stop requested');
    case 'slot_granted':
        if (state.name !== 'queued')
            return unchanged(state);
        return { state: transition(state, 'preparing', at, state.reason), effects: [{ type: 'prepare' }] };
    case 'prepared':
        if (state.name !== 'preparing')
            return unchanged(state);
        return { state: transition(state, 'display', at, null), effects: [{ type: 'acquire_display' }] };
    case 'prepare_failed':
        return state.name === 'preparing' ? fail(state, at, policy, `prepare failed: ${event.error}`) : unchanged(state);
    case 'display_ready': {
        if (state.name !== 'display')
            return unchanged(state);
        const effects = [{ type: 'spawn_steam', display: event.display }, { type: 'set_timer', name: 'steam_startup', ms: policy.steamStartupMs }];
        if (policy.steamAssumeReadyMs > 0)
            effects.push({ type: 'set_timer', name: 'steam_assume_ready', ms: policy.steamAssumeReadyMs });
        if (policy.steamLoginMs > 0)
            effects.push({ type: 'set_timer', name: 'steam_login', ms: policy.steamLoginMs });
        if (policy.steamLoginUiMs > 0)
            effects.push({ type: 'set_timer', name: 'steam_login_ui', ms: policy.steamLoginUiMs });
        return { state: transition(state, 'steam_starting', at, null, { display: event.display }), effects };
    }
    case 'display_failed':
        return state.name === 'display' ? fail(state, at, policy, `display failed: ${event.error}`) : unchanged(state);
    case 'steam_spawned':
    case 'game_spawned': {
        const process = event.type === 'steam_spawned' ? 'steam' : 'game';
        if (RESTING.has(state.name))
            return { state, effects: [{ type: 'kill', process, signal: 'SIGKILL' }] };
        const next = { ...state, processes: { ...state.processes, [process]: true } };
        if (state.name === 'stopping')
            return { state: next, effects: [{ type: 'kill', process, signal: 'SIGTERM' }] };
        return unchanged(next);
    }
    case 'steam_spawn_failed':
        return state.name === 'steam_starting' ? fail(state, at, policy, `Steam spawn failed: ${event.error}`) : unchanged(state);
    case 'steam_ready':
        if (state.name !== 'steam_starting')
            return unchanged(state);
        return {
            state: transition(state, 'steam_ready', at, null, { steamid32: event.steamid32 ?? null }),
            effects: [{ type: 'clear_timers' }, { type: 'set_timer', name: 'game_delay', ms: policy.gameDelayMs }]
        };
    case 'steam_update_download':
        if (state.name !== 'steam_starting' || !(policy.steamLoginMs > 0))
            return unchanged(state);
        return { state, effects: [{ type: 'set_timer', name: 'steam_login', ms: policy.steamLoginMs }] };
    case 'steam_login_ui_missing':
        return state.name === 'steam_starting' ? fail(state, at, policy, `Steam login UI did not appear within ${policy.steamLoginUiMs / 1000}s (no logs/steamui_login.txt); its webhelper caches are cleared before the next start`) : unchanged(state);
    case 'adopt':
        return state.name === 'idle' ? adopt(state, event, at, policy) : unchanged(state);
    case 'auth_invalid':
        return ACTIVE.has(state.name) ? terminal(state, at, policy, 'auth_invalid', 'Steam rejected the password (E5); not retrying') : unchanged(state);
    case 'account_disabled':
        return ACTIVE.has(state.name) ? terminal(state, at, policy, 'account_disabled', 'Steam account disabled (E43); not retrying') : unchanged(state);
    case 'steam_fatal':
        return ACTIVE.has(state.name) ? fail(state, at, policy, `Steam fatal: ${event.reason}`) : unchanged(state);
    case 'ipc_failed':
        return ACTIVE.has(state.name) ? fail(state, at, policy, `IPC inject failed: ${event.error}`) : unchanged(state);
    case 'x_client_cap':
        return ACTIVE.has(state.name) ? fail(state, at, policy, 'X server client limit reached') : unchanged(state);
    case 'ipc_lost':
        return state.name === 'running' ? fail(state, at, policy, `IPC lost: ${event.reason}`) : unchanged(state);
    case 'game_spawn_failed':
        return state.name === 'game_starting' ? fail(state, at, policy, `TF2 spawn failed: ${event.error}`) : unchanged(state);
    case 'game_ready':
        if (state.name !== 'game_starting')
            return unchanged(state);
        return {
            state: transition(state, 'running', at, event.source || null),
            effects: [{ type: 'clear_timers' }, ...runningEffects(policy)]
        };
    case 'steam_exited':
    case 'game_exited': {
        const process = event.type === 'steam_exited' ? 'steam' : 'game';
        const next = { ...state, processes: { ...state.processes, [process]: false } };
        if (state.name === 'stopping')
            return processesAlive(next) ? unchanged(next) : settle(next, at, policy);
        if (!state.processes[process])
            return unchanged(next);
        const label = process === 'steam' ? 'Steam' : 'TF2';
        return fail(next, at, policy, `${label} exited (code=${event.code ?? 'null'} signal=${event.signal ?? 'null'})`);
    }
    case 'timer':
        return onTimer(state, event, at, policy);
    default:
        return unchanged(state);
    }
}

function onTimer(state, event, at, policy) {
    switch (event.name) {
    case 'steam_startup':
        return state.name === 'steam_starting' ? fail(state, at, policy, `Steam not ready after ${policy.steamStartupMs / 1000}s`) : unchanged(state);
    case 'steam_login':
        return state.name === 'steam_starting' ? fail(state, at, policy, `Steam not logged in within ${policy.steamLoginMs / 1000}s (steam.login_timeout_seconds)`) : unchanged(state);
    case 'steam_login_ui':
        return state.name === 'steam_starting' ? { state, effects: [{ type: 'check_login_ui' }] } : unchanged(state);
    case 'webhelper_cleanup':
        return state.name === 'running' ? { state, effects: [{ type: 'webhelper_cleanup' }] } : unchanged(state);
    case 'steam_assume_ready':
        return state.name === 'steam_starting' ? step(state, { type: 'steam_ready', at, steamid32: state.steamid32 }, policy) : unchanged(state);
    case 'game_delay':
        if (state.name !== 'steam_ready')
            return unchanged(state);
        return {
            state: transition(state, 'game_starting', at, null),
            effects: [{ type: 'spawn_game', steamid32: state.steamid32 }, { type: 'set_timer', name: 'game_ready', ms: policy.gameReadyMs }]
        };
    case 'game_ready':
        return state.name === 'game_starting' ? fail(state, at, policy, `TF2 not ready after ${policy.gameReadyMs / 1000}s`) : unchanged(state);
    case 'stable':
        return state.name === 'running' ? unchanged({ ...state, failures: [] }) : unchanged(state);
    case 'kill':
        return state.name === 'stopping' ? { state, effects: [...killEffects(state, 'SIGKILL'), { type: 'set_timer', name: 'kill', ms: Math.max(1000, policy.killGraceMs) }] } : unchanged(state);
    case 'backoff':
        return state.name === 'backoff' ? begin(state, at, policy, `retry after backoff (${state.reason})`) : unchanged(state);
    default:
        return unchanged(state);
    }
}

export function describeState(state, now = Date.now()) {
    return {
        bot: state.bot,
        state: state.name,
        since: state.since ? new Date(state.since).toISOString() : null,
        for_seconds: state.since ? Math.max(0, Math.round((now - state.since) / 1000)) : null,
        reason: state.reason,
        attempt: state.attempt,
        failures_in_window: state.failures.length,
        display: state.display,
        steamid32: state.steamid32,
        processes: { ...state.processes },
        backoff_until: state.backoffUntil ? new Date(state.backoffUntil).toISOString() : null
    };
}

export class Supervisor extends EventEmitter {
    constructor(botId, policy, { now = Date.now } = {}) {
        super();
        this.policy = policy;
        this.now = now;
        this.state = initialState(botId);
        this.queue = [];
        this.busy = false;
    }

    dispatch(event) {
        this.queue.push(event);
        if (this.busy)
            return;
        this.busy = true;
        try {
            while (this.queue.length) {
                const next = this.queue.shift();
                const before = this.state;
                const { state, effects } = step(before, { at: this.now(), ...next }, this.policy);
                this.state = Object.freeze(state);
                if (state.name !== before.name)
                    this.emit('transition', { from: before.name, to: state.name, reason: state.reason, attempt: state.attempt, event: next.type, at: state.since });
                for (const effect of effects)
                    this.emit('effect', effect, this.state);
            }
        } finally {
            this.busy = false;
        }
    }
}
