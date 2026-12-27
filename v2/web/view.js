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

export function banText(ban) {
    if (!ban || ban.status === 'off')
        return '-';
    return `${ban.status}${ban.reason ? ` (${ban.reason})` : ''}`;
}

export function banClass(ban) {
    if (ban?.status === 'confirmed' || ban?.status === 'error')
        return 'state-bad';
    if (ban?.status === 'suspicious')
        return 'state-busy';
    return '';
}

export function banTitle(ban) {
    const last = ban?.last_ban;
    return last ? `accounts generation ${last.generation} banned at ${last.at}: ${last.reason}` : '';
}

export function metricsText(metrics) {
    const total = metrics?.total;
    if (!total)
        return '-';
    const mb = total.pss_mb ?? total.rss_mb;
    const memory = mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`;
    return total.cpu === null || total.cpu === undefined ? memory : `${memory} · ${Math.round(total.cpu)}%`;
}

export function metricsTitle(metrics) {
    const part = (label, value) => (value ? `${label} ${value.pss_mb ?? value.rss_mb} MB${value.pss_mb === null || value.pss_mb === undefined ? ' (RSS)' : ` (RSS ${value.rss_mb} MB)`}${value.cpu === null ? '' : `, ${value.cpu}% CPU`}, ${value.processes} process(es), ${value.threads} threads` : '');
    return [part('Steam', metrics?.steam), part('TF2', metrics?.game)].filter(Boolean).join('; ');
}

export function crashText(crash) {
    const exit = crash.signal ? `signal ${crash.signal}` : crash.code === null || crash.code === undefined ? 'exit unknown' : `code ${crash.code}`;
    const when = crash.at ? new Date(crash.at).toLocaleString() : crash.id;
    return `${when}: ${crash.kind === 'steam' ? 'Steam' : 'TF2'}, ${exit} (${crash.files.map((file) => file.name).filter((name) => name !== 'summary.json').join(', ')})`;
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
        generation: status.account?.generation === null || status.account?.generation === undefined ? '-' : String(status.account.generation),
        ban: banText(status.ban),
        banClass: banClass(status.ban),
        banTitle: banTitle(status.ban),
        metrics: metricsText(status.metrics),
        metricsTitle: metricsTitle(status.metrics),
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

export const CONFIRM_RESTART_ALL = 'restart-all';
export const MAX_BOT_ID = 200;

export function parseBotSelection(text, { count = 0 } = {}) {
    const value = String(text ?? '').trim().toLowerCase().replace(/\s*-\s*/g, '-');
    if (!value)
        return { error: 'give a bot, a range like 1-32, a list like 1,4,7, or all' };
    if (value === 'all') {
        if (!(count > 0))
            return { error: 'all means every bot slot, and the number of bots is 0; set it first' };
        return { ids: Array.from({ length: Math.min(count, MAX_BOT_ID) }, (_, index) => index + 1) };
    }
    const ids = new Set();
    for (const part of value.split(/[\s,]+/).filter(Boolean)) {
        const match = /^b?([0-9]{1,3})(?:-b?([0-9]{1,3}))?$/.exec(part);
        if (!match)
            return { error: `${part} is not a bot (b5 or 5) or a range (1-32)` };
        const from = Number(match[1]);
        const to = match[2] === undefined ? from : Number(match[2]);
        if (from < 1 || to > MAX_BOT_ID || from > to)
            return { error: `${part} is outside 1-${MAX_BOT_ID} or runs backwards` };
        for (let id = from; id <= to; ++id)
            ids.add(id);
    }
    return { ids: [...ids].sort((a, b) => a - b) };
}

export function selectionText(ids) {
    const parts = [];
    for (let index = 0; index < ids.length; ++index) {
        let end = index;
        while (end + 1 < ids.length && ids[end + 1] === ids[end] + 1)
            ++end;
        parts.push(end > index ? `b${ids[index]}-b${ids[end]}` : `b${ids[index]}`);
        index = end;
    }
    return parts.join(', ');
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

export function settingText(setting) {
    return Array.isArray(setting.value) ? setting.value.join(', ') : String(setting.value ?? '');
}

export function settingInputValue(setting, raw) {
    if (setting.type === 'boolean')
        return { value: raw === true };
    const text = String(raw ?? '').trim();
    if (setting.type === 'integer') {
        if (!/^[0-9]{1,9}$/.test(text))
            return { error: `${setting.label}: give a whole number` };
        return { value: Number(text) };
    }
    if (setting.type === 'integer[]') {
        const parts = text.split(/[\s,]+/).filter(Boolean);
        if (!parts.length || parts.some((part) => !/^[0-9]{1,9}$/.test(part)))
            return { error: `${setting.label}: give whole numbers separated by commas` };
        return { value: parts.map(Number) };
    }
    return { value: text };
}

export function changedSettings(settings, values) {
    const changed = {};
    for (const setting of settings) {
        if (Object.hasOwn(values, setting.key) && JSON.stringify(values[setting.key]) !== JSON.stringify(setting.value))
            changed[setting.key] = values[setting.key];
    }
    return changed;
}
