import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDryRun, createDryRunEnvironment, EXPECTED_PATH, DRY_RUN_UPLINK } from '../lib/dryrun.js';
import { mergeConfig, validateConfig } from '../lib/config.js';
import { createBotSystem } from '../lib/system.js';
import { pidAlive } from '../lib/display.js';
import { buildIpcd } from './helpers/ipc.js';

buildIpcd();

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-dry-'));

test('dry run: one fake bot goes idle -> ... -> running and back to idle on stop, with every check passing', async () => {
    const baseDir = tmp();
    const result = await runDryRun({ baseDir, holdSeconds: 0.3 });
    assert.equal(result.error, null);
    assert.deepEqual(result.states, EXPECTED_PATH);
    for (const [check, passed] of Object.entries(result.checks))
        assert.ok(passed, check);
    assert.equal(result.running.state, 'running');
    assert.ok(result.running.pids.steam && result.running.pids.game);
    assert.ok(result.running.steamid32 > 0, 'steamid32 parsed from the logon line');
    const structured = fs.readFileSync(result.logs.structured, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const transitions = structured.filter((record) => record.msg.startsWith('state '));
    assert.equal(transitions.length, EXPECTED_PATH.length - 1, 'every transition is logged');
    assert.ok(!fs.readFileSync(result.logs.structured, 'utf8').includes('made-up-dry-run-password'), 'password never logged');
    fs.rmSync(baseDir, { recursive: true, force: true });
});

function system(baseDir, { login, extraEnv = {}, overrides = {} } = {}) {
    const environment = createDryRunEnvironment(baseDir, { botIds: [1] });
    if (login)
        fs.writeFileSync(environment.config.paths.accounts_file, `${login}:made-up-password\n`);
    const config = validateConfig(mergeConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } }, overrides));
    return createBotSystem({ config, mode: 'dry', extraEnv: { ...environment.env, ...extraEnv } });
}

test('dry run: a TF2 crash backs off, restarts, and the previous output survives in the appended game log', async () => {
    const baseDir = tmp();
    const bots = system(baseDir, { extraEnv: { CATPANEL_FAKE_GAME_CRASH_AFTER_MS: '2600' } });
    const bot = bots.runner(1);
    bot.start('crash test');
    await bot.waitFor((state) => state.name === 'backoff', 30000);
    assert.match(bot.state.reason, /TF2 exited \(code=139/);
    await bot.waitFor((state) => state.name === 'game_starting' && state.attempt === 2, 30000);
    const gameLog = fs.readFileSync(bot.status().logs.game, 'utf8');
    assert.equal((gameLog.match(/game spawn attempt=/g) || []).length, 2);
    assert.match(gameLog, /simulated crash/);
    bot.stop('crash test done');
    await bot.waitFor('idle', 30000);
    await bots.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('dry run: an E5 invalid password ends in auth_invalid without a retry', async () => {
    const baseDir = tmp();
    const bots = system(baseDir, { login: 'e5_made_up_user' });
    const bot = bots.runner(1);
    bot.start('e5 test');
    await bot.waitFor('auth_invalid', 30000);
    await bot.chain;
    const pids = Object.values(bot.status().pids);
    assert.deepEqual(pids, [null, null], 'Steam was stopped');
    assert.equal(bot.timers.size, 0, 'no retry timer');
    assert.equal(bot.state.failures.length, 0);
    await bots.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('dry run: a missing account fails preparation and is retried with backoff', async () => {
    const baseDir = tmp();
    const bots = system(baseDir);
    fs.writeFileSync(bots.config.paths.accounts_file, '# no accounts\n');
    const bot = bots.runner(1);
    bot.start('no account');
    await bot.waitFor('backoff', 10000);
    assert.match(bot.state.reason, /no account for b1/);
    bot.stop();
    await bot.waitFor('idle', 5000);
    await bots.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('real mode refuses to launch while bots.real_launch is false', async () => {
    const baseDir = tmp();
    const environment = createDryRunEnvironment(baseDir, { botIds: [1] });
    const config = validateConfig({ ...environment.config, bots: { autostart: [] } });
    const bots = createBotSystem({ config, mode: 'real' });
    const bot = bots.runner(1);
    bot.start();
    await bot.waitFor('backoff', 5000);
    assert.match(bot.state.reason, /real launches are disabled/);
    assert.equal(bots.rootctl.calls.length, 0);
    bot.stop();
    await bots.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('seed_mode overlay mounts through the root helper, links the bot Steam dir to the merged tree and unmounts on stop', async () => {
    const baseDir = tmp();
    const overlays = path.join(baseDir, 'overlays');
    const environment = createDryRunEnvironment(baseDir, { botIds: [1], overrides: { steam: { seed_mode: 'overlay', overlay_dir: overlays } } });
    const merged = path.join(overlays, 'b1/merged');
    fs.mkdirSync(path.join(merged, 'logs'), { recursive: true });
    for (const entry of fs.readdirSync(environment.dirs.shared))
        fs.symlinkSync(path.join(environment.dirs.shared, entry), path.join(merged, entry));
    const config = validateConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } });
    const bots = createBotSystem({ config, mode: 'dry', extraEnv: environment.env });
    const bot = bots.runner(1);
    bot.start('overlay test');
    await bot.waitFor('running', 30000);
    assert.equal(fs.readlinkSync(path.join(config.paths.instances_dir, 'b1/.local/share/Steam')), merged);
    bot.stop();
    await bot.waitFor('idle', 30000);
    await bot.chain;
    assert.deepEqual(bots.rootctl.calls.map((argv) => argv.slice(3).join(' ')), ['overlay-mount b1', `netns-up 1 ${DRY_RUN_UPLINK}`, `netns-down 1 ${DRY_RUN_UPLINK}`, 'overlay-umount b1']);
    await bots.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('an unwritable bot home is handed to chown-home once and preparation is retried', async () => {
    const { BotRunner } = await import('../lib/runner.js');
    const { prepareBotHome } = await import('../lib/home.js');
    const { createLogger } = await import('../lib/log.js');
    const baseDir = tmp();
    const bots = system(baseDir);
    let calls = 0;
    const prepareHome = (...args) => {
        calls += 1;
        if (calls === 1)
            throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
        return prepareBotHome(...args);
    };
    const logger = createLogger({ dir: bots.config.paths.logs_dir, name: 'b1', fields: { bot: 'b1' } });
    const bot = new BotRunner({ botId: 1, config: bots.config, displays: bots.displays, rootctl: bots.rootctl, logger, mode: 'dry', extraEnv: {}, prepareHome });
    bot.start('chown test');
    await bot.waitFor((state) => !['idle', 'preparing'].includes(state.name), 10000);
    bot.stop();
    await bot.waitFor('idle', 10000);
    await bot.chain;
    assert.equal(calls, 2);
    assert.equal(bots.rootctl.calls[0].slice(3).join(' '), 'chown-home b1');
    bot.close();
    await bots.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('jail.private_dev: ipc-inject runs through the root helper after the Steam jail exists, before TF2 starts', async () => {
    const baseDir = tmp();
    const environment = createDryRunEnvironment(baseDir, { botIds: [1], overrides: { jail: { private_dev: true } } });
    const config = validateConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } });
    const bots = createBotSystem({ config, mode: 'dry', extraEnv: environment.env });
    const bot = bots.runner(1);
    bot.start('private dev test');
    await bot.waitFor('running', 30000);
    bot.stop();
    await bot.waitFor('idle', 30000);
    await bot.chain;
    assert.deepEqual(bots.rootctl.calls.map((argv) => argv.slice(3).join(' ')), [`netns-up 1 ${DRY_RUN_UPLINK}`, 'ipc-inject b1', `netns-down 1 ${DRY_RUN_UPLINK}`]);
    const argv = JSON.parse(fs.readFileSync(path.join(environment.dirs.jails, 'jails/b1/argv.json'), 'utf8'));
    assert.ok(argv.includes('--private-dev') && !argv.includes('--read-write=/dev/shm'));
    await bots.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('without a running IPC server the bot does not start Steam, as bot.js refused without the segment', async () => {
    const baseDir = tmp();
    const bots = system(baseDir, { overrides: { ipc: { binary: path.join(baseDir, 'missing', 'catpanel-ipcd') } } });
    const bot = bots.runner(1);
    bot.start('no ipc');
    await bot.waitFor('backoff', 10000);
    assert.match(bot.state.reason, /IPC server not ready: .*catpanel-ipcd does not exist; build it with make -C v2\/ipc/);
    assert.equal(bot.raw.steam.file && fs.existsSync(bot.raw.steam.file) ? fs.readFileSync(bot.raw.steam.file, 'utf8').includes('steam spawn') : false, false, 'Steam never spawned');
    bot.stop();
    await bots.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('three fake bots under the start scheduler: two boot Steam at a time, 1 s apart, each matches its own IPC peer, and all stop cleanly', async () => {
    const baseDir = tmp();
    const environment = createDryRunEnvironment(baseDir, { botIds: [1, 2, 3] });
    const config = validateConfig(mergeConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } }, { scheduler: { steam_boot_concurrency: 2, steam_boot_delay_seconds: 1, start_delay_seconds: 0 } }));
    const bots = createBotSystem({ config, mode: 'dry', extraEnv: environment.env });
    const runners = [1, 2, 3].map((botId) => bots.runner(botId));
    const events = [];
    for (const runner of runners)
        runner.on('transition', (entry) => events.push({ bot: runner.botId, to: entry.to, at: Date.now() }));
    let mostBooting = 0;
    const watch = setInterval(() => { mostBooting = Math.max(mostBooting, bots.scheduler.booting.size); }, 20);
    try {
        for (const runner of runners)
            runner.start('multi-bot test');
        await Promise.all(runners.map((runner) => runner.waitFor('running', 60000)));
        assert.ok(mostBooting <= 2, `at most two booting, saw ${mostBooting}`);
        const grants = events.filter((entry) => entry.to === 'preparing');
        assert.deepEqual(grants.map((entry) => entry.bot), [3, 2, 1], 'higher ids first among bots that never booted');
        for (let index = 1; index < grants.length; ++index)
            assert.ok(grants[index].at - grants[index - 1].at >= 950, `boot ${index} came ${grants[index].at - grants[index - 1].at} ms after the previous one`);
        const firstReady = Math.min(...events.filter((entry) => entry.to === 'steam_ready').map((entry) => entry.at));
        assert.ok(grants[2].at >= firstReady, 'b1 waited for a free slot');
        for (const runner of runners)
            assert.match(runner.state.reason, new RegExp(`^IPC peer \\d+ \\(fake b${runner.botId}\\)$`));
        assert.equal(new Set(runners.map((runner) => runner.state.display)).size, 3, 'one display per bot');
        assert.deepEqual(bots.scheduler.describe().queued, []);
        const calls = bots.rootctl.calls.map((argv) => argv.slice(3).join(' '));
        for (const botId of [1, 2, 3])
            assert.ok(calls.includes(`netns-up ${botId} nordlynx`), `netns-up for b${botId}`);
        const pids = runners.flatMap((runner) => [runner.children.steam?.pid, runner.children.game?.pid]).filter(Boolean);
        await bots.stopAll(30000);
        for (const runner of runners)
            assert.equal(runner.state.name, 'idle');
        assert.ok(pids.every((pid) => !pidAlive(pid)), 'no process left');
    } finally {
        clearInterval(watch);
        await bots.close();
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});
