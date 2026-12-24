import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATES } from '../lib/supervisor.js';
import { STATE_LABELS, actionsFor, botRows, confirmed, formatDuration, logLine, parseBotId, secondsSince, stateClass, summaryText } from '../web/view.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, '../web');

const now = Date.parse('2026-12-24T12:00:00Z');
const state = {
    daemon: { mode: 'dry' },
    ipc: { state: 'ready', segment: 'catpanel_ipc' },
    bots: [
        {
            bot: 'b10', state: 'running', since: '2026-12-24T11:58:30Z', reason: 'IPC peer 4 (alpha)', attempt: 2, failures_in_window: 1, display: ':110',
            pids: { steam: 100, game: 200 },
            ipc: { id: 4, name: 'alpha', friendid: 1234, heartbeat_age: 1, ingame: { good: true, team: 3, role: 7, health: 120, health_max: 175, score: 9, server: '1.2.3.4:27015', mapname: 'pl_upward' } }
        },
        { bot: 'b2', state: 'backoff', since: '2026-12-24T11:59:50Z', reason: 'TF2 exited (code=139 signal=null)', attempt: 3, failures_in_window: 3, display: null, pids: { steam: null, game: null }, ipc: null },
        { bot: 'b3', state: 'game_starting', since: null, reason: null, attempt: 1, failures_in_window: 0, display: ':103', pids: { steam: 300, game: 301 }, ipc: { id: 5, name: '', friendid: 0, heartbeat_age: 0, ingame: { good: false } } }
    ]
};

test('view: every supervisor state has a label (in lifecycle order), a class and a consistent set of actions', () => {
    assert.deepEqual(Object.keys(STATE_LABELS), [...STATES]);
    for (const name of STATES) {
        assert.ok(STATE_LABELS[name], name);
        assert.match(stateClass(name), /^state-(running|busy|idle|bad)$/);
        const actions = actionsFor({ state: name, ipc: { id: 1 } });
        assert.equal(actions.start && actions.restart, false, `${name}: start and restart exclude each other`);
    }
    assert.deepEqual(actionsFor({ state: 'idle' }), { start: true, stop: false, restart: false, exec: false });
    assert.deepEqual(actionsFor({ state: 'running', ipc: { id: 3 } }), { start: false, stop: true, restart: true, exec: true });
    assert.deepEqual(actionsFor({ state: 'running', ipc: null }), { start: false, stop: true, restart: true, exec: false });
    assert.deepEqual(actionsFor({ state: 'backoff' }), { start: true, stop: true, restart: false, exec: false });
    assert.deepEqual(actionsFor({ state: 'stopping' }), { start: false, stop: false, restart: false, exec: false });
    assert.deepEqual(actionsFor({ state: 'auth_invalid' }), { start: true, stop: false, restart: false, exec: false });
});

test('view: rows are sorted by bot number and carry the IPC columns with team and class names', () => {
    const rows = botRows(state, now);
    assert.deepEqual(rows.map((row) => row.bot), ['b2', 'b3', 'b10']);
    const running = rows[2];
    assert.equal(running.label, 'running');
    assert.equal(running.for, '1m 30s');
    assert.equal(running.pids, '100 / 200');
    assert.deepEqual(running.ipc, { id: '4', name: 'alpha', friendid: '1234', beat: '1s', server: '1.2.3.4:27015', map: 'pl_upward', team: 'BLU', cls: 'Pyro', health: '120/175', score: '9' });
    assert.equal(running.actions.exec, true);
    assert.equal(rows[0].ipc.id, '-');
    assert.equal(rows[0].pids, '- / -');
    assert.equal(rows[0].stateClass, 'state-bad');
    assert.equal(rows[1].for, '-');
    assert.equal(rows[1].ipc.friendid, '-', 'no identity yet');
    assert.equal(rows[1].ipc.map, '-', 'not in a game');
    assert.deepEqual(botRows(null), []);
});

test('view: summary, durations, log lines, bot numbers and typed confirmations', () => {
    assert.equal(summaryText(state), 'dry mode · 3 bots: 1 TF2 starting, 1 running, 1 backoff · IPC ready on catpanel_ipc');
    assert.equal(summaryText({ daemon: { mode: 'real' }, bots: [], ipc: { state: 'failed', error: 'no binary' } }), 'real mode · 0 bots · IPC failed: no binary');
    assert.equal(formatDuration(0), '0s');
    assert.equal(formatDuration(59.9), '59s');
    assert.equal(formatDuration(3599), '59m 59s');
    assert.equal(formatDuration(3600 * 5 + 61), '5h 01m');
    assert.equal(formatDuration(86400 * 2 + 3600 * 3), '2d 3h');
    assert.equal(formatDuration(null), '-');
    assert.equal(formatDuration(-1), '-');
    assert.equal(secondsSince('not a date', now), null);
    assert.deepEqual(logLine({ t: '2026-12-24T12:00:01.123Z', level: 'warn', bot: 'b1', msg: 'IPC lost', reason: 'x' }), { level: 'warn', text: '2026-12-24 12:00:01 warn IPC lost {"reason":"x"}' });
    assert.equal(logLine({ level: 'weird', msg: 'm' }).level, 'info');
    assert.equal(logLine('raw text').text, 'raw text');
    assert.equal(parseBotId('b7'), 7);
    assert.equal(parseBotId(' 12 '), 12);
    for (const bad of ['0', '201', 'b', 'x1', '1.5', ''])
        assert.equal(parseBotId(bad), null, bad);
    assert.equal(confirmed('stop-all', ' stop-all '), true);
    assert.equal(confirmed('stop-all', 'stop all'), false);
});

test('view: the UI renders data only through textContent: no HTML sinks, eval or inline handlers in web/', () => {
    for (const file of fs.readdirSync(web)) {
        const text = fs.readFileSync(path.join(web, file), 'utf8');
        for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'setAttribute(\'on', 'javascript:'])
            assert.equal(text.includes(sink), false, `${file} uses ${sink}`);
        if (file.endsWith('.html')) {
            assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/.test(text), false, 'no inline script');
            assert.equal(/\son[a-z]+\s*=/.test(text), false, 'no inline event handler');
            assert.equal(/\sstyle\s*=/.test(text), false, 'no style attribute');
            assert.equal(/<style/.test(text), false, 'no style element');
        }
    }
});

test('bot selections: single bots, ranges with or without b, lists, all, and clear errors', async () => {
    const { parseBotSelection, selectionText } = await import('../web/view.js');
    assert.deepEqual(parseBotSelection('5').ids, [5]);
    assert.deepEqual(parseBotSelection(' b5 ').ids, [5]);
    assert.deepEqual(parseBotSelection('1-4').ids, [1, 2, 3, 4]);
    assert.deepEqual(parseBotSelection('b1 - b3').ids, [1, 2, 3]);
    assert.deepEqual(parseBotSelection('7, 1-2 4').ids, [1, 2, 4, 7]);
    assert.equal(parseBotSelection('1-32').ids.length, 32);
    assert.deepEqual(parseBotSelection('all', { count: 3 }).ids, [1, 2, 3]);
    assert.match(parseBotSelection('all').error, /number of bots is 0/);
    assert.match(parseBotSelection('').error, /give a bot/);
    assert.match(parseBotSelection('0').error, /outside 1-200/);
    assert.match(parseBotSelection('5-2').error, /backwards/);
    assert.match(parseBotSelection('201').error, /outside/);
    assert.match(parseBotSelection('b1;id').error, /is not a bot/);
    assert.equal(selectionText([1, 2, 3, 5, 7, 8]), 'b1-b3, b5, b7-b8');
    assert.equal(selectionText([4]), 'b4');
});
