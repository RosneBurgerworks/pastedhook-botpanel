import test from 'node:test';
import assert from 'node:assert/strict';
import { StartScheduler } from '../lib/scheduler.js';

function harness({ concurrency = 2, bootDelayMs = 3000, waveDelayMs = 30000 } = {}) {
    const start = 1_000_000;
    let clock = start;
    const timers = [];
    const granted = [];
    const scheduler = new StartScheduler({
        concurrency,
        bootDelayMs,
        waveDelayMs,
        now: () => clock,
        setTimer: (fn, ms) => {
            const timer = { fn, at: clock + ms };
            timers.push(timer);
            return timer;
        },
        clearTimer: (timer) => {
            const index = timers.indexOf(timer);
            if (index >= 0)
                timers.splice(index, 1);
        },
        onGrant: (botId, attempt) => granted.push({ bot: botId, attempt, at: clock - start }),
        defer: (fn) => timers.push({ fn, at: clock })
    });
    const advance = (ms) => {
        const until = clock + ms;
        while (true) {
            timers.sort((a, b) => a.at - b.at);
            if (!timers.length || timers[0].at > until)
                break;
            const next = timers.shift();
            clock = next.at;
            next.fn();
        }
        clock = until;
    };
    return { scheduler, granted, advance, bots: () => granted.map((entry) => entry.bot) };
}

test('at most steam_boot_concurrency bots boot at once, grants are spaced by the boot delay, and higher ids go first among equals', () => {
    const { scheduler, granted, advance, bots } = harness();
    for (const botId of [1, 2, 3, 4])
        scheduler.request(botId, 1);
    assert.deepEqual(bots(), [], 'requests of one tick are collected first');
    advance(0);
    assert.deepEqual(bots(), [4]);
    advance(2999);
    assert.deepEqual(bots(), [4]);
    advance(1);
    assert.deepEqual(bots(), [4, 3]);
    advance(60000);
    assert.deepEqual(bots(), [4, 3], 'both slots are taken');
    assert.deepEqual(scheduler.describe().queued, ['b2', 'b1']);
    assert.deepEqual(scheduler.describe().booting, ['b3', 'b4']);
    scheduler.observe(4, 'preparing');
    scheduler.observe(4, 'steam_starting');
    advance(0);
    assert.deepEqual(bots(), [4, 3], 'a bot keeps its slot while it boots');
    scheduler.observe(4, 'steam_ready');
    advance(0);
    assert.deepEqual(bots(), [4, 3, 2]);
    assert.equal(granted[2].at, 63000, 'the freed slot is used at once since the boot delay has passed');
});

test('a new wave waits start_delay_seconds after the previous wave began', () => {
    const { scheduler, granted, advance, bots } = harness({ concurrency: 1, bootDelayMs: 0, waveDelayMs: 30000 });
    scheduler.request(1, 1);
    scheduler.request(2, 1);
    advance(0);
    assert.deepEqual(bots(), [2]);
    advance(10000);
    scheduler.observe(2, 'steam_ready');
    advance(0);
    assert.deepEqual(bots(), [2], 'nothing boots, so the next grant starts a new wave');
    assert.match(scheduler.describe().next_grant_at, /T/);
    advance(19999);
    assert.deepEqual(bots(), [2]);
    advance(1);
    assert.deepEqual(bots(), [2, 1]);
    assert.equal(granted[1].at, 30000);
});

test('stopping leaves the queue, any state outside booting frees the slot, and a bot that booted lately waits behind one that has not', () => {
    const { scheduler, advance, bots } = harness({ concurrency: 1, bootDelayMs: 0, waveDelayMs: 0 });
    scheduler.request(3, 1);
    scheduler.request(2, 1);
    advance(0);
    assert.deepEqual(bots(), [3]);
    scheduler.observe(2, 'idle');
    scheduler.observe(3, 'backoff');
    advance(0);
    assert.deepEqual(scheduler.describe(), { queued: [], booting: [], starting: [], next_grant_at: null, limits: { max_starting: null, steam_boot_concurrency: 1, steam_boot_delay_seconds: 0, start_delay_seconds: 0 } });
    scheduler.request(3, 2);
    advance(0);
    scheduler.observe(3, 'preparing');
    scheduler.request(1, 1);
    scheduler.request(2, 1);
    scheduler.observe(3, 'stopping');
    advance(0);
    assert.deepEqual(bots(), [3, 3, 2]);
    scheduler.observe(2, 'steam_ready');
    scheduler.request(3, 3);
    advance(0);
    assert.deepEqual(bots(), [3, 3, 2, 1], 'b1 never booted, so it goes before b3');
    scheduler.observe(1, 'steam_ready');
    advance(0);
    assert.deepEqual(bots(), [3, 3, 2, 1, 3]);
});

test('a repeated request keeps the place and carries the newest attempt; close stops all grants', () => {
    const { scheduler, granted, advance } = harness({ concurrency: 1, bootDelayMs: 0, waveDelayMs: 1000 });
    scheduler.request(7, 1);
    advance(0);
    scheduler.observe(7, 'steam_ready');
    scheduler.request(5, 1);
    scheduler.request(5, 2);
    advance(1000);
    assert.deepEqual(granted.at(-1), { bot: 5, attempt: 2, at: 1000 });
    scheduler.observe(5, 'steam_ready');
    scheduler.request(6, 1);
    scheduler.close();
    advance(5000);
    assert.equal(granted.length, 2);
});

test('the boot delay holds even when the only booting bot finishes before it runs out', () => {
    const { scheduler, granted, advance } = harness({ concurrency: 2, bootDelayMs: 1000, waveDelayMs: 0 });
    scheduler.request(3, 1);
    scheduler.request(2, 1);
    advance(0);
    advance(700);
    scheduler.observe(3, 'steam_ready');
    advance(0);
    assert.equal(granted.length, 1, 'b2 still waits for the boot delay');
    advance(300);
    assert.deepEqual(granted.map((entry) => [entry.bot, entry.at]), [[3, 0], [2, 1000]]);
});

test('max_starting holds a slot from preparing until running, on top of the Steam boot limit', () => {
    const start = 0;
    let clock = start;
    const timers = [];
    const granted = [];
    const scheduler = new StartScheduler({
        concurrency: 5, maxStarting: 2, bootDelayMs: 0, waveDelayMs: 0, now: () => clock,
        setTimer: (fn, ms) => { const timer = { fn, at: clock + ms }; timers.push(timer); return timer; },
        clearTimer: () => {},
        defer: (fn) => timers.push({ fn, at: clock }),
        onGrant: (botId) => granted.push(botId)
    });
    const flush = () => { while (timers.length) timers.shift().fn(); };
    for (const botId of [1, 2, 3])
        scheduler.request(botId, 1);
    flush();
    assert.deepEqual(granted, [3, 2]);
    scheduler.observe(3, 'steam_ready');
    scheduler.observe(3, 'game_starting');
    flush();
    assert.deepEqual(granted, [3, 2], 'a bot past its Steam boot still holds a start slot');
    scheduler.observe(3, 'running');
    flush();
    assert.deepEqual(granted, [3, 2, 1]);
    assert.deepEqual(scheduler.describe().starting, ['b1', 'b2']);
});

test('configure applies new limits to bots that are already waiting', () => {
    const { scheduler, advance, bots } = harness({ concurrency: 1, bootDelayMs: 3000, waveDelayMs: 0 });
    for (const botId of [1, 2, 3])
        scheduler.request(botId, 1);
    advance(60000);
    assert.deepEqual(bots(), [3], 'one boot slot');
    scheduler.configure({ concurrency: 3, maxStarting: 3, bootDelayMs: 0, waveDelayMs: 0 });
    advance(0);
    assert.deepEqual(bots(), [3, 2, 1]);
    assert.deepEqual(scheduler.describe().limits, { max_starting: 3, steam_boot_concurrency: 3, steam_boot_delay_seconds: 0, start_delay_seconds: 0 });
});
