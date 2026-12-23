import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DisplayPool, displayPlan, xvfbArgs, pidAlive } from '../lib/display.js';
import { validateConfig } from '../lib/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeXvfb = path.join(here, 'fake/Xvfb');

function setup(overrides = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-display-'));
    const config = validateConfig({
        paths: { state_dir: dir },
        display: { xvfb: fakeXvfb, socket_dir: path.join(dir, '.X11-unix'), lock_dir: dir, ...overrides }
    });
    const env = { PATH: process.env.PATH, CATPANEL_FAKE_X_SOCKET_DIR: config.display.socket_dir, CATPANEL_FAKE_X_LOCK_DIR: dir };
    const messages = [];
    const pool = new DisplayPool({ display: config.display, logsDir: config.paths.logs_dir, env, log: (level, message) => messages.push(`${level} ${message}`) });
    return { dir, config, pool, messages };
}

test('display plan: per-bot base+id, chunked fill with wrap-around, shared', () => {
    const base = validateConfig({}).display;
    assert.deepEqual(displayPlan(base, 7), { kind: 'per_bot', number: 107 });
    const chunked = { ...base, mode: 'chunked', chunked: { base: 699, bots_per_display: 2, max_displays: 2 } };
    assert.deepEqual(displayPlan(chunked, 1), { kind: 'chunked', number: 699 });
    assert.deepEqual(displayPlan(chunked, 2), { kind: 'chunked', number: 700 });
    assert.deepEqual(displayPlan(chunked, 2, new Map([[700, 2]])), { kind: 'chunked', number: 699 });
    assert.equal(displayPlan(chunked, 2, new Map([[699, 2], [700, 2]])), null);
    assert.deepEqual(displayPlan({ ...base, mode: 'shared' }, 3), { kind: 'shared', number: 699 });
});

test('Xvfb arguments match bot.js (per-bot without -maxclients, chunked with it)', () => {
    const display = validateConfig({}).display;
    assert.deepEqual(xvfbArgs(display, 101, 'per_bot'), [':101', '-screen', '0', '640x480x24', '-nolisten', 'tcp', '-ac', '-noreset']);
    assert.deepEqual(xvfbArgs(display, 699, 'chunked'), [':699', '-screen', '0', '640x480x24', '-maxclients', '512', '-nolisten', 'tcp', '-ac', '-noreset']);
});

test('pool starts a server per bot, records its pid file, and stops it on release', async () => {
    const { dir, pool, config } = setup({ per_bot: { base: 300 } });
    const display = await pool.acquire(4);
    assert.equal(display.display, ':304');
    assert.ok(fs.existsSync(path.join(config.display.socket_dir, 'X304')));
    assert.equal(Number(fs.readFileSync(path.join(config.display.pid_dir, 'X304.pid'), 'utf8')), display.pid);
    assert.deepEqual(pool.status(), [{ display: ':304', pid: display.pid, adopted: false, bots: ['b4'] }]);
    await pool.release(4);
    assert.ok(!pidAlive(display.pid));
    assert.ok(!fs.existsSync(path.join(config.display.socket_dir, 'X304')));
    assert.ok(!fs.existsSync(path.join(config.display.pid_dir, 'X304.pid')));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('chunked bots share one server, which stops when the last bot releases it', async () => {
    const { dir, pool } = setup({ mode: 'chunked', chunked: { base: 310, bots_per_display: 2, max_displays: 2 } });
    const first = await pool.acquire(0);
    const second = await pool.acquire(1);
    const third = await pool.acquire(2);
    assert.equal(first.display, ':310');
    assert.equal(second.pid, first.pid);
    assert.equal(third.display, ':311');
    await pool.release(0);
    assert.ok(pidAlive(first.pid), 'still used by b1');
    await pool.release(1);
    assert.ok(!pidAlive(first.pid));
    await pool.releaseAll();
    assert.ok(!pidAlive(third.pid));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a display held by a process catpanel did not start is refused, never adopted or killed', async () => {
    const { dir, pool, config } = setup({ per_bot: { base: 320 } });
    const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(config.display.lock_dir, '.X321-lock'), `${String(foreign.pid).padStart(10)}\n`);
    await assert.rejects(pool.acquire(1), /held by pid \d+, which catpanel did not start/);
    assert.ok(pidAlive(foreign.pid));
    foreign.kill();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a stale lock of a dead process is removed and a server it recorded itself is adopted', async () => {
    const { dir, pool, config, messages } = setup({ per_bot: { base: 330 } });
    fs.writeFileSync(path.join(config.display.lock_dir, '.X331-lock'), '    999999\n');
    const first = await pool.acquire(1);
    assert.ok(messages.some((line) => line.includes('removed stale X lock')));
    const second = new DisplayPool({ display: config.display, logsDir: config.paths.logs_dir, env: pool.env, log: () => {} });
    const adopted = await second.acquire(1);
    assert.equal(adopted.pid, first.pid);
    assert.equal(adopted.adopted, true);
    await second.release(1);
    assert.ok(!pidAlive(first.pid));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a server that never creates its socket is stopped and reported', async () => {
    const { dir, pool } = setup({ per_bot: { base: 340 }, xvfb: path.join(here, 'fake/tf_linux64'), start_timeout_seconds: 1 });
    await assert.rejects(pool.acquire(1), /did not create .*X341 within 1s/);
    assert.deepEqual(pool.status(), []);
    fs.rmSync(dir, { recursive: true, force: true });
});

const realXvfb = spawnSync('sh', ['-c', 'command -v Xvfb'], { encoding: 'utf8' }).stdout.trim();

function freeDisplayNumber() {
    for (let number = 5900; number < 6000; ++number) {
        if (!fs.existsSync(`/tmp/.X${number}-lock`) && !fs.existsSync(`/tmp/.X11-unix/X${number}`))
            return number;
    }
    return null;
}

test('real Xvfb on an unused high display number starts and stops cleanly', { skip: !realXvfb && 'Xvfb not installed' }, async () => {
    const number = freeDisplayNumber();
    assert.ok(number, 'a free display number in 5900..5999');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-real-xvfb-'));
    const config = validateConfig({ paths: { state_dir: dir }, display: { per_bot: { base: number - 1 } } });
    const pool = new DisplayPool({ display: config.display, logsDir: config.paths.logs_dir, env: { PATH: process.env.PATH } });
    const display = await pool.acquire(1);
    assert.equal(display.display, `:${number}`);
    assert.ok(fs.existsSync(`/tmp/.X11-unix/X${number}`));
    await pool.release(1);
    assert.ok(!pidAlive(display.pid));
    assert.ok(!fs.existsSync(`/tmp/.X${number}-lock`));
    fs.rmSync(dir, { recursive: true, force: true });
});
