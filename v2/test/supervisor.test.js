import test from 'node:test';
import assert from 'node:assert/strict';
import { step, initialState, policyFromConfig, Supervisor, describeState, STATES } from '../lib/supervisor.js';
import { validateConfig } from '../lib/config.js';

const policy = policyFromConfig(validateConfig({}));

function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }
    return value;
}

function run(events, start = initialState(1), using = policy) {
    let state = start;
    const log = [];
    let at = 1000;
    for (const event of events) {
        at += event.after ?? 10;
        const { after, ...rest } = event;
        const result = step(deepFreeze(state), { at, attempt: rest.attempt ?? state.attempt, ...rest }, using);
        log.push({ event: rest.type + (rest.name ? `:${rest.name}` : ''), state: result.state.name, effects: result.effects });
        state = result.state;
    }
    return { state, log, at };
}

const toRunning = [
    { type: 'start' },
    { type: 'slot_granted' },
    { type: 'prepared' },
    { type: 'display_ready', display: ':101' },
    { type: 'steam_spawned', pid: 10 },
    { type: 'steam_ready', steamid32: 42 },
    { type: 'timer', name: 'game_delay' },
    { type: 'game_spawned', pid: 11 },
    { type: 'game_ready', source: 'test' }
];

function effectTypes(entry) {
    return entry.effects.map((effect) => effect.type + (effect.process ? `:${effect.process}:${effect.signal}` : '') + (effect.name ? `:${effect.name}` : ''));
}

test('happy path walks idle -> queued -> preparing -> display -> steam_starting -> steam_ready -> game_starting -> running', () => {
    const { state, log } = run(toRunning);
    assert.deepEqual(log.map((entry) => entry.state), ['queued', 'preparing', 'display', 'steam_starting', 'steam_starting', 'steam_ready', 'game_starting', 'game_starting', 'running']);
    assert.deepEqual(effectTypes(log[0]), ['clear_timers', 'request_slot']);
    assert.deepEqual(effectTypes(log[1]), ['prepare']);
    assert.deepEqual(effectTypes(log[2]), ['acquire_display']);
    assert.deepEqual(effectTypes(log[3]), ['spawn_steam', 'set_timer:steam_startup', 'set_timer:steam_login']);
    assert.equal(log[3].effects[1].ms, 900000);
    assert.deepEqual(effectTypes(log[5]), ['clear_timers', 'set_timer:game_delay']);
    assert.equal(log[5].effects[1].ms, 10000);
    assert.deepEqual(effectTypes(log[6]), ['spawn_game', 'set_timer:game_ready']);
    assert.equal(log[6].effects[0].steamid32, 42);
    assert.deepEqual(effectTypes(log[8]), ['clear_timers', 'set_timer:stable']);
    assert.equal(state.attempt, 1);
    assert.equal(state.display, ':101');
    assert.deepEqual(state.processes, { steam: true, game: true });
});

test('stop from running kills TF2 then Steam, escalates to SIGKILL, and settles in idle once both exited', () => {
    const { state, log } = run([...toRunning,
        { type: 'stop' },
        { type: 'timer', name: 'kill' },
        { type: 'game_exited', code: null, signal: 'SIGKILL' },
        { type: 'steam_exited', code: 0, signal: null }
    ]);
    const [stop, kill, gameExit, steamExit] = log.slice(-4);
    assert.equal(stop.state, 'stopping');
    assert.deepEqual(effectTypes(stop), ['clear_timers', 'kill:game:SIGTERM', 'kill:steam:SIGTERM', 'set_timer:kill']);
    assert.equal(stop.effects[3].ms, 8000);
    assert.deepEqual(effectTypes(kill), ['kill:game:SIGKILL', 'kill:steam:SIGKILL', 'set_timer:kill']);
    assert.equal(gameExit.state, 'stopping');
    assert.equal(steamExit.state, 'idle');
    assert.deepEqual(effectTypes(steamExit), ['clear_timers', 'release']);
    assert.deepEqual(state.processes, { steam: false, game: false });
    assert.equal(state.display, null);
    assert.equal(state.reason, 'stop requested');
});

test('stop while preparing goes straight to idle and the late prepared report is ignored', () => {
    const { state, log } = run([{ type: 'start' }, { type: 'slot_granted' }, { type: 'stop' }, { type: 'prepared', attempt: 1 }]);
    assert.deepEqual(log.map((entry) => entry.state), ['queued', 'preparing', 'idle', 'idle']);
    assert.deepEqual(effectTypes(log[2]), ['clear_timers', 'release']);
    assert.deepEqual(log[3].effects, []);
    assert.equal(state.name, 'idle');
});

test('a queued bot waits for its slot: stop leaves the queue, a second start asks for nothing, a late or foreign grant is ignored', () => {
    const { state, log } = run([{ type: 'start' }, { type: 'start' }, { type: 'prepared', attempt: 1 }, { type: 'stop' }, { type: 'slot_granted', attempt: 1 }]);
    assert.deepEqual(log.map((entry) => entry.state), ['queued', 'queued', 'queued', 'idle', 'idle']);
    assert.deepEqual(log[1].effects, [], 'a second start asks for no second slot');
    assert.deepEqual(log[4].effects, []);
    assert.equal(state.name, 'idle');
    const restarted = run([{ type: 'start' }, { type: 'restart' }]);
    assert.equal(restarted.state.name, 'queued');
    assert.equal(restarted.state.attempt, 2);
    assert.ok(effectTypes(restarted.log[1]).includes('request_slot'));
    assert.equal(run([{ type: 'start' }, { type: 'slot_granted', attempt: 2 }]).state.name, 'queued', 'a grant for another attempt is ignored');
});

test('a TF2 crash backs off with the bot.js delays 10s, 30s, 90s, 90s and then retries', () => {
    let state = run(toRunning).state;
    const delays = [];
    for (let crash = 0; crash < 4; ++crash) {
        const crashed = run([{ type: 'game_exited', code: 139, signal: null }, { type: 'steam_exited', code: 0, signal: null }], state);
        assert.equal(crashed.log[0].state, 'stopping');
        assert.equal(crashed.state.name, 'backoff');
        const timer = crashed.log[1].effects.find((effect) => effect.type === 'set_timer');
        delays.push(timer.ms);
        assert.match(crashed.state.reason, /TF2 exited \(code=139/);
        const retried = run([{ type: 'timer', name: 'backoff' }, ...toRunning.slice(1)], crashed.state);
        assert.equal(retried.log[0].state, 'queued');
        state = retried.state;
    }
    assert.deepEqual(delays, [10000, 30000, 90000, 90000]);
    assert.equal(state.attempt, 5);
});

test('the 8th failure inside the window pauses the bot; a manual start clears the budget', () => {
    let state = initialState(3);
    for (let failure = 1; failure <= 8; ++failure) {
        const result = run([{ type: 'start' }, { type: 'slot_granted' }, { type: 'prepare_failed', error: 'disk full' }], failure === 1 ? state : { ...state, name: 'backoff' });
        state = result.state;
        assert.equal(state.name, failure < 8 ? 'backoff' : 'paused', `failure ${failure}`);
    }
    assert.match(state.reason, /8 failures within 600s; last: prepare failed: disk full/);
    const resumed = run([{ type: 'start' }], state);
    assert.equal(resumed.state.name, 'queued');
    assert.deepEqual(resumed.state.failures, []);
});

test('failures older than the window do not count and running for stable_seconds clears them', () => {
    const old = { ...initialState(1), failures: [0, 1, 2, 3, 4, 5, 6] };
    const result = step(old, { type: 'start', at: 700000 }, policy);
    const granted = step(result.state, { type: 'slot_granted', at: 700000, attempt: 1 }, policy);
    const failed = step(granted.state, { type: 'prepare_failed', at: 700001, attempt: 1, error: 'x' }, policy);
    assert.equal(failed.state.name, 'backoff');
    assert.deepEqual(failed.state.failures, [700001]);
    const running = run(toRunning, { ...initialState(1), failures: [1, 2, 3] }).state;
    const stable = step(running, { type: 'timer', name: 'stable', at: 999999, attempt: running.attempt }, policy);
    assert.deepEqual(stable.state.failures, []);
    assert.equal(stable.state.name, 'running');
});

test('E5 invalid password and E43 disabled account stop the bot without retry', () => {
    for (const [event, name] of [['auth_invalid', 'auth_invalid'], ['account_disabled', 'account_disabled']]) {
        const { state, log } = run([...toRunning.slice(0, 5), { type: event }, { type: 'steam_exited', code: 5, signal: null }]);
        assert.equal(log.at(-2).state, 'stopping');
        assert.deepEqual(effectTypes(log.at(-2)), ['clear_timers', 'kill:steam:SIGTERM', 'set_timer:kill']);
        assert.equal(state.name, name);
        assert.ok(!log.at(-1).effects.some((effect) => effect.type === 'set_timer'), 'no retry timer');
        assert.equal(state.failures.length, 0, 'not counted as a restart failure');
    }
});

test('Steam startup timeout, Steam fatal, X client cap and Steam exit before TF2 all count as failures', () => {
    const cases = [
        [{ type: 'timer', name: 'steam_startup' }, /Steam not ready after 900s/],
        [{ type: 'steam_fatal', reason: 'LD_LIBRARY_PATH: unbound variable' }, /Steam fatal: LD_LIBRARY_PATH/],
        [{ type: 'x_client_cap' }, /X server client limit/],
        [{ type: 'ipc_failed', error: 'cannot find sandbox b1' }, /IPC inject failed: cannot find sandbox b1/],
        [{ type: 'steam_exited', code: 1, signal: null }, /Steam exited \(code=1/]
    ];
    for (const [event, reason] of cases) {
        const { state } = run([...toRunning.slice(0, 5), event, { type: 'steam_exited', code: 0, signal: null }]);
        assert.equal(state.name, 'backoff');
        assert.match(state.reason, reason);
    }
    const tf2Late = run([...toRunning.slice(0, 8), { type: 'timer', name: 'game_ready' }]);
    assert.equal(tf2Late.state.name, 'stopping');
    assert.match(tf2Late.state.reason, /TF2 not ready after 300s/);
});

test('restart while running stops, then starts a new attempt without waiting for backoff', () => {
    const { state, log } = run([...toRunning, { type: 'restart' }, { type: 'game_exited' }, { type: 'steam_exited' }]);
    assert.equal(log.at(-3).state, 'stopping');
    assert.equal(state.name, 'queued');
    assert.equal(state.attempt, 2);
    assert.deepEqual(effectTypes(log.at(-1)), ['clear_timers', 'release', 'clear_timers', 'request_slot']);
});

test('a process reported as spawned after a stop began is killed immediately', () => {
    const { state, log } = run([{ type: 'start' }, { type: 'slot_granted' }, { type: 'prepared' }, { type: 'display_ready', display: ':5' }, { type: 'stop' }, { type: 'steam_spawned', pid: 9 }]);
    assert.equal(log.at(-2).state, 'idle');
    assert.equal(state.name, 'idle');
    assert.deepEqual(effectTypes(log.at(-1)), ['kill:steam:SIGKILL']);
    assert.deepEqual(state.processes, { steam: false, game: false });
    const stopping = run([{ type: 'start' }, { type: 'slot_granted' }, { type: 'prepared' }, { type: 'display_ready', display: ':5' }, { type: 'steam_spawned' }, { type: 'steam_ready' }, { type: 'timer', name: 'game_delay' }, { type: 'stop' }, { type: 'game_spawned', pid: 12 }]);
    assert.equal(stopping.state.name, 'stopping');
    assert.deepEqual(effectTypes(stopping.log.at(-1)), ['kill:game:SIGTERM']);
});

test('events from an older attempt and timers from another state are ignored', () => {
    const { state } = run([...toRunning]);
    assert.deepEqual(step(state, { type: 'game_exited', attempt: 0, at: 5 }, policy).state, state);
    assert.deepEqual(step(state, { type: 'timer', name: 'steam_startup', attempt: 1, at: 5 }, policy).state, state);
    assert.deepEqual(step(state, { type: 'timer', name: 'backoff', attempt: 1, at: 5 }, policy).state, state);
});

test('steam.assume_ready_seconds turns the fallback timer into steam_ready', () => {
    const assume = { ...policy, steamAssumeReadyMs: 5000 };
    let { state, effects } = step(initialState(1), { type: 'start', at: 1 }, assume);
    ({ state, effects } = step(state, { type: 'slot_granted', at: 1, attempt: 1 }, assume));
    ({ state, effects } = step(state, { type: 'prepared', at: 2, attempt: 1 }, assume));
    ({ state, effects } = step(state, { type: 'display_ready', at: 3, attempt: 1, display: ':1' }, assume));
    assert.ok(effects.some((effect) => effect.name === 'steam_assume_ready' && effect.ms === 5000));
    ({ state } = step(state, { type: 'timer', name: 'steam_assume_ready', at: 4, attempt: 1 }, assume));
    assert.equal(state.name, 'steam_ready');
});

test('step never mutates its input and only produces known states', () => {
    const frozen = deepFreeze(run(toRunning).state);
    for (const type of ['start', 'stop', 'restart', 'game_exited', 'steam_exited', 'auth_invalid', 'timer']) {
        const result = step(frozen, { type, at: 99999, attempt: frozen.attempt, name: 'kill' }, policy);
        assert.ok(STATES.includes(result.state.name));
    }
});

test('Supervisor queues events dispatched from effect handlers and reports every transition', () => {
    let clock = 0;
    const supervisor = new Supervisor(4, policy, { now: () => (clock += 5) });
    const transitions = [];
    supervisor.on('transition', (entry) => transitions.push(`${entry.from}>${entry.to}`));
    supervisor.on('effect', (effect, state) => {
        const attempt = state.attempt;
        if (effect.type === 'request_slot')
            supervisor.dispatch({ type: 'slot_granted', attempt });
        if (effect.type === 'prepare')
            supervisor.dispatch({ type: 'prepared', attempt });
        if (effect.type === 'acquire_display')
            supervisor.dispatch({ type: 'display_ready', attempt, display: ':104' });
        if (effect.type === 'spawn_steam') {
            supervisor.dispatch({ type: 'steam_spawned', attempt });
            supervisor.dispatch({ type: 'steam_ready', attempt, steamid32: 7 });
        }
    });
    supervisor.dispatch({ type: 'start' });
    assert.deepEqual(transitions, ['idle>queued', 'queued>preparing', 'preparing>display', 'display>steam_starting', 'steam_starting>steam_ready']);
    assert.equal(describeState(supervisor.state, clock).state, 'steam_ready');
    assert.equal(describeState(supervisor.state, clock).steamid32, 7);
});

test('ipc_lost restarts a running bot as a counted failure and is ignored in any other state', () => {
    const { state, log } = run([...toRunning, { type: 'ipc_lost', reason: 'IPC peer missing or stale for 181s' }]);
    const last = log.at(-1);
    assert.equal(last.state, 'stopping');
    assert.match(state.reason, /^IPC lost: IPC peer missing or stale for 181s/);
    assert.equal(state.failures.length, 1);
    assert.ok(effectTypes(last).includes('kill:game:SIGTERM'));
    for (const prefix of [toRunning.slice(0, 1), toRunning.slice(0, 2), toRunning.slice(0, 6), toRunning.slice(0, 8)]) {
        const before = run(prefix).state;
        const after = run([...prefix, { type: 'ipc_lost', reason: 'x' }]).state;
        assert.equal(after.name, before.name);
        assert.equal(after.failures.length, before.failures.length);
    }
    assert.equal(run([{ type: 'ipc_lost', reason: 'x' }]).state.name, 'idle');
});

test('steam.login_timeout_seconds fails a Steam that has not logged in, and a Steam update download starts the count again', () => {
    const { state, log } = run([...toRunning.slice(0, 5), { type: 'steam_update_download' }, { type: 'timer', name: 'steam_login' }]);
    assert.deepEqual(effectTypes(log[5]), ['set_timer:steam_login']);
    assert.equal(log[5].effects[0].ms, 60000);
    assert.equal(state.name, 'stopping');
    assert.match(state.reason, /Steam not logged in within 60s/);
    const off = policyFromConfig(validateConfig({ steam: { login_timeout_seconds: 0 } }));
    const quiet = run([...toRunning.slice(0, 5), { type: 'steam_update_download' }], initialState(1), off);
    assert.deepEqual(effectTypes(quiet.log[3]), ['spawn_steam', 'set_timer:steam_startup']);
    assert.deepEqual(quiet.log[5].effects, []);
    assert.equal(run([...toRunning.slice(0, 6), { type: 'timer', name: 'steam_login' }]).state.name, 'steam_ready', 'the timer is ignored once Steam is ready');
});

test('steam.login_ui_timeout_seconds asks the runner to look for steamui_login.txt, and a missing login UI is a failure', () => {
    const ui = policyFromConfig(validateConfig({ steam: { login_ui_timeout_seconds: 45 } }));
    const { state, log } = run([...toRunning.slice(0, 5), { type: 'timer', name: 'steam_login_ui' }, { type: 'steam_login_ui_missing' }], initialState(1), ui);
    assert.deepEqual(effectTypes(log[3]), ['spawn_steam', 'set_timer:steam_startup', 'set_timer:steam_login', 'set_timer:steam_login_ui']);
    assert.deepEqual(effectTypes(log[5]), ['check_login_ui']);
    assert.equal(state.name, 'stopping');
    assert.match(state.reason, /login UI did not appear within 45s/);
});

test('steam.webhelper.cleanup sets a timer when a bot reaches running and asks for the cleanup only while it runs', () => {
    const cleanup = policyFromConfig(validateConfig({ steam: { webhelper: { cleanup: true, cleanup_seconds: 12 } } }));
    const { log, state } = run([...toRunning, { type: 'timer', name: 'webhelper_cleanup' }], initialState(1), cleanup);
    assert.deepEqual(effectTypes(log[8]), ['clear_timers', 'set_timer:stable', 'set_timer:webhelper_cleanup']);
    assert.equal(log[8].effects[2].ms, 12000);
    assert.deepEqual(effectTypes(log[9]), ['webhelper_cleanup']);
    assert.equal(state.name, 'running');
    assert.deepEqual(effectTypes(run(toRunning).log[8]), ['clear_timers', 'set_timer:stable'], 'off by default');
});

test('adopt resumes a running bot with its attempt, failures and start time, or stops what is left and starts it again', () => {
    const restore = { name: 'running', since: 500, attempt: 7, failures: [900], steamid32: 42, display: ':101' };
    const resumed = run([{ type: 'adopt', restore, processes: { steam: true, game: true }, resume: true, reason: 'adopted' }]);
    assert.equal(resumed.state.name, 'running');
    assert.equal(resumed.state.attempt, 7);
    assert.equal(resumed.state.since, 500);
    assert.deepEqual(resumed.state.failures, [900]);
    assert.deepEqual(resumed.state.processes, { steam: true, game: true });
    assert.equal(resumed.state.display, ':101');
    assert.deepEqual(effectTypes(resumed.log[0]), ['clear_timers', 'set_timer:stable']);
    const crashed = run([{ type: 'adopt', restore, processes: { steam: true, game: true }, resume: true }, { type: 'game_exited', code: null, signal: null, attempt: 7 }]);
    assert.equal(crashed.state.name, 'stopping', 'an adopted TF2 that exits is a failure like any other');

    const leftover = run([
        { type: 'adopt', restore: { ...restore, name: 'steam_starting' }, processes: { steam: true, game: false }, resume: false, wanted: true, reason: 'panel restarted' },
        { type: 'steam_exited', code: null, signal: null, attempt: 7 }
    ]);
    assert.deepEqual(effectTypes(leftover.log[0]), ['clear_timers', 'kill:steam:SIGTERM', 'set_timer:kill']);
    assert.equal(leftover.state.name, 'queued');
    assert.equal(leftover.state.attempt, 8);

    const gone = run([{ type: 'adopt', restore: { ...restore, name: 'backoff' }, processes: { steam: false, game: false }, resume: false, wanted: false }]);
    assert.equal(gone.state.name, 'idle');
    assert.deepEqual(effectTypes(gone.log[0]), ['clear_timers', 'release']);

    assert.equal(run([{ type: 'start' }, { type: 'adopt', restore, processes: { steam: true, game: true }, resume: true }]).state.name, 'queued', 'only an idle bot adopts');
});
