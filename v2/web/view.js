export const RESTING = Object.freeze(['idle', 'backoff', 'paused', 'auth_invalid', 'account_disabled']);
export const ACTIVE = Object.freeze(['queued', 'preparing', 'display', 'steam_starting', 'steam_ready', 'game_starting', 'running']);

export const STATE_LABELS = Object.freeze({
    idle: 'idle',
    queued: 'queued',
    preparing: 'preparing',
    display: 'display',
    steam_starting: 'Steam starting',
    steam_ready: 'Steam ready',
    game_starting: 'TF2 starting',
    running: 'running',
    stopping: 'stopping',
    backoff: 'backoff',
    paused: 'paused',
    auth_invalid: 'wrong password (E5)',
    account_disabled: 'account disabled (E43)'
});

export const TEAMS = Object.freeze({ 0: '-', 1: 'spectator', 2: 'RED', 3: 'BLU' });
export const CLASSES = Object.freeze({ 0: '-', 1: 'Scout', 2: 'Sniper', 3: 'Soldier', 4: 'Demoman', 5: 'Medic', 6: 'Heavy', 7: 'Pyro', 8: 'Spy', 9: 'Engineer' });

export const CONFIRM_STOP_ALL = 'stop-all';
export const CONFIRM_EXEC_ALL = 'exec-all';

export function formatDuration(seconds) {
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0)
        return '-';
    const total = Math.floor(seconds);
    if (total < 60)
        return `${total}s`;
    if (total < 3600)
        return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
    if (total < 86400)
        return `${Math.floor(total / 3600)}h ${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}m`;
    return `${Math.floor(total / 86400)}d ${Math.floor((total % 86400) / 3600)}h`;
}

export function secondsSince(iso, now) {
    if (!iso)
        return null;
    const at = Date.parse(iso);
    return Number.isFinite(at) ? Math.max(0, (now - at) / 1000) : null;
}

export function stateClass(name) {
    if (name === 'running')
        return 'state-running';
    if (name === 'stopping' || ACTIVE.includes(name))
        return 'state-busy';
    if (name === 'idle')
        return 'state-idle';
    return 'state-bad';
}

export function actionsFor(status) {
    const name = status?.state;
    const resting = RESTING.includes(name);
    return {
        start: resting,
        stop: ACTIVE.includes(name) || name === 'backoff',
        restart: ACTIVE.includes(name),
        exec: name === 'running' && Boolean(status?.ipc?.id)
    };
}

function ipcColumns(ipc) {
    if (!ipc)
        return { id: '-', name: '-', friendid: '-', beat: '-', server: '-', map: '-', team: '-', cls: '-', health: '-', score: '-' };
    const game = ipc.ingame ?? {};
    const inGame = Boolean(game.good);
    return {
        id: String(ipc.id),
        name: ipc.name || '-',
        friendid: ipc.friendid ? String(ipc.friendid) : '-',
        beat: formatDuration(ipc.heartbeat_age),
        server: inGame && game.server ? game.server : '-',
        map: inGame && game.mapname ? game.mapname : '-',
        team: inGame ? TEAMS[game.team] ?? String(game.team) : '-',
        cls: inGame ? CLASSES[game.role] ?? String(game.role) : '-',
        health: inGame && game.health_max ? `${game.health}/${game.health_max}` : '-',
        score: inGame ? String(game.score ?? 0) : '-'
    };
}

export function botRows(state, now = Date.now()) {
    const bots = [...(state?.bots ?? [])].sort((a, b) => Number(a.bot.slice(1)) - Number(b.bot.slice(1)));
    return bots.map((status) => ({
        bot: status.bot,
        id: Number(status.bot.slice(1)),
        state: status.state,
        label: STATE_LABELS[status.state] ?? status.state,
        stateClass: stateClass(status.state),
        reason: status.reason ?? '',
        for: formatDuration(secondsSince(status.since, now)),
        starts: String(status.attempt ?? 0),
        failures: String(status.failures_in_window ?? 0),
        display: status.display ?? '-',
        pids: [status.pids?.steam, status.pids?.game].map((pid) => pid ?? '-').join(' / '),
        ipc: ipcColumns(status.ipc),
        actions: actionsFor(status)
    }));
}

export function summaryText(state) {
    if (!state)
        return '';
    const counts = {};
    for (const bot of state.bots ?? [])
        counts[bot.state] = (counts[bot.state] ?? 0) + 1;
    const order = Object.keys(STATE_LABELS);
    const rank = (name) => (order.includes(name) ? order.indexOf(name) : order.length);
    const parts = Object.entries(counts).sort(([a], [b]) => rank(a) - rank(b)).map(([name, count]) => `${count} ${STATE_LABELS[name] ?? name}`);
    const ipc = state.ipc ?? {};
    const ipcText = ipc.state === 'ready' ? `IPC ready on ${ipc.segment}` : `IPC ${ipc.state ?? 'unknown'}${ipc.error ? `: ${ipc.error}` : ''}`;
    const bots = state.bots?.length ?? 0;
    return [`${state.daemon?.mode ?? '?'} mode`, `${bots} bot${bots === 1 ? '' : 's'}${parts.length ? `: ${parts.join(', ')}` : ''}`, ipcText].join(' · ');
}

export function logLine(record) {
    if (!record || typeof record !== 'object')
        return { level: 'info', text: String(record) };
    const { t, level, msg, bot, ...extra } = record;
    const time = typeof t === 'string' ? t.replace('T', ' ').replace(/\.\d+Z$/, '') : '';
    const details = Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : '';
    return { level: ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info', text: `${time} ${level ?? ''} ${msg ?? ''}${details}`.trim() };
}

export function parseBotId(text) {
    const match = /^\s*b?([0-9]{1,3})\s*$/.exec(String(text ?? ''));
    if (!match)
        return null;
    const id = Number(match[1]);
    return id >= 1 && id <= 200 ? id : null;
}

export function confirmed(expected, typed) {
    return String(typed ?? '').trim() === expected;
}
