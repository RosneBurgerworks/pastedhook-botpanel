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
import { generationFile, generationOf } from '../lib/generations.js';
import { listBundles } from '../lib/crash.js';
import { parseVdf } from '../lib/vdf.js';
import { tf2OverlayPath } from '../lib/game.js';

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

test('a panel restart keeps the bots: a running bot is adopted with its pids and IPC peer, one that died meanwhile starts again, and both stop cleanly', async () => {
    const baseDir = tmp();
    const environment = createDryRunEnvironment(baseDir, { botIds: [1, 2] });
    const config = validateConfig(mergeConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } }, { scheduler: { start_delay_seconds: 0, steam_boot_delay_seconds: 0 } }));
    const first = createBotSystem({ config, mode: 'dry', extraEnv: environment.env });
    let second = null;
    const pids = [];
    try {
        const [one, two] = [first.runner(1), first.runner(2)];
        one.start('adoption test');
        two.start('adoption test');
        await Promise.all([one.waitFor('running', 60000), two.waitFor('running', 60000)]);
        const kept = { steam: one.children.steam.pid, game: one.children.game.pid };
        const dead = { steam: two.children.steam.pid, game: two.children.game.pid };
        pids.push(...Object.values(kept), ...Object.values(dead));
        const attempt = one.state.attempt;
        const display = one.state.display;
        const closed = await first.close(30000, { keepBots: true });
        assert.deepEqual(closed.kept, ['b1', 'b2']);
        assert.ok(Object.values(kept).every(pidAlive), 'Steam and TF2 outlive the panel');
        const recordFile = path.join(config.paths.runtime_dir, 'bots', 'b1.json');
        const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
        assert.equal(record.clean, true);
        assert.equal(record.state.name, 'running');
        assert.equal(fs.statSync(recordFile).mode & 0o777, 0o600);
        assert.ok(!fs.readFileSync(recordFile, 'utf8').includes('made-up'), 'no password in the record');
        for (const pid of Object.values(dead))
            process.kill(-pid, 'SIGKILL');
        await new Promise((resolve) => setTimeout(resolve, 300));

        second = createBotSystem({ config, mode: 'dry', extraEnv: environment.env });
        const adopted = await second.adoptRecorded();
        assert.deepEqual(adopted, [{ bot: 'b1', resumed: true, previous: 'running' }, { bot: 'b2', resumed: false, previous: 'running' }]);
        const [again, restarted] = [second.runner(1), second.runner(2)];
        assert.equal(again.state.name, 'running');
        assert.equal(again.state.attempt, attempt);
        assert.equal(again.state.display, display);
        assert.deepEqual(again.status().pids, kept);
        assert.equal(again.status().adopted, true);
        await restarted.waitFor((state) => state.name === 'running' && state.attempt > attempt, 60000);
        pids.push(restarted.children.steam.pid, restarted.children.game.pid);
        const deadline = Date.now() + 20000;
        while (again.status().ipc?.name !== 'fake b1' && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(again.status().ipc?.name, 'fake b1', 'the adopted TF2 is matched to its IPC peer again');
        assert.equal(again.state.name, 'running');
        await second.stopAll(30000);
        assert.equal(again.state.name, 'idle');
        assert.equal(restarted.state.name, 'idle');
        assert.ok(!pids.some(pidAlive), 'no process left');
        assert.deepEqual(fs.readdirSync(path.join(config.paths.runtime_dir, 'bots')), [], 'records are removed once a bot is released');
    } finally {
        for (const pid of pids) {
            try {
                process.kill(-pid, 'SIGKILL');
            } catch {
            }
        }
        await (second ?? first).close().catch(() => {});
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('a Steam runtime error fails the start, and the retry runs steam --reset in the jail before Steam starts again', async () => {
    const baseDir = tmp();
    const bots = system(baseDir, { extraEnv: { CATPANEL_FAKE_STEAM_RUNTIME_ERROR: '1' }, overrides: { restart: { delays_seconds: [0] } } });
    const bot = bots.runner(1);
    try {
        bot.start('reset test');
        await bot.waitFor((state) => state.name === 'running', 60000);
        assert.equal(bot.state.attempt, 2, 'the first start failed on the runtime error');
        const records = fs.readFileSync(bot.logger.file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
        assert.ok(records.some((record) => /Steam reported: .*32-bit libraries.*runs steam --reset first/.test(record.msg)));
        const finished = records.find((record) => record.msg === 'steam --reset finished');
        assert.ok(finished && JSON.stringify(finished).includes('"code":0'), JSON.stringify(finished));
        assert.match(fs.readFileSync(bot.raw.steam.file, 'utf8'), /fake steam: reset the runtime/);
        assert.ok(!fs.existsSync(path.join(bots.config.paths.runtime_dir, 'spool', 'b1.reset.out')));
    } finally {
        await bots.close();
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('ipc.restart_unresponsive off leaves a bot whose IPC peer is lost running; switched on, the next poll restarts it', async () => {
    const baseDir = tmp();
    const bots = system(baseDir);
    const bot = bots.runner(1);
    try {
        bot.start('toggle test');
        await bot.waitFor('running', 60000);
        const off = validateConfig(mergeConfig(bots.config, { ipc: { restart_unresponsive: false } }));
        bots.applyConfig(off);
        const later = Date.now() + 600000;
        bot.observeIpc(null, later);
        assert.equal(bot.state.name, 'running');
        bots.applyConfig(validateConfig(mergeConfig(off, { ipc: { restart_unresponsive: true } })));
        bot.observeIpc(null, later + 1000);
        assert.equal(bot.state.name, 'stopping');
        assert.match(bot.state.reason, /^IPC lost: IPC peer missing or stale/);
        const log = fs.readFileSync(bot.logger.file, 'utf8');
        assert.match(log, /left running because ipc\.restart_unresponsive is off/);
    } finally {
        await bots.close();
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('a confirmed ban moves a fake bot to its next accounts generation: it restarts on accounts1.txt, with the Discord webhook quoted in its autoexec and masked everywhere', async () => {
    const baseDir = tmp();
    const environment = createDryRunEnvironment(baseDir, { botIds: [1] });
    fs.writeFileSync(generationFile(environment.config.paths.accounts_file, 1), 'dryrun_second_account:made-up-second-password\n', { mode: 0o600 });
    const webhook = 'https://discord.com/api/webhooks/123456789012345/made-up-dry-run-token_0123456789';
    fs.writeFileSync(environment.config.discord.webhook_file, `${webhook}\n`, { mode: 0o600 });
    const config = validateConfig(mergeConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } }, { ban_tracker: { enabled: true } }));
    let banned = false;
    const requests = [];
    const fetch = async (url) => {
        requests.push(url);
        return { url, status: 200, text: async () => (banned ? '<div>1 VAC ban on record</div><div>0 day(s) since last ban</div>' : '<div>a normal profile</div>') };
    };
    const bots = createBotSystem({ config, mode: 'dry', extraEnv: environment.env, fetch });
    const bot = bots.runner(1);
    try {
        bot.start('ban test');
        await bot.waitFor((state) => state.name === 'running', 60000);
        assert.deepEqual(bot.status().account, { generation: 0, file: 'accounts.txt', line: 1 });
        await bots.bans.update();
        assert.equal(bots.bans.statusFor(bot.banView()).status, 'ok');
        assert.match(requests[0], /^https:\/\/steamcommunity\.com\/profiles\/7656119[0-9]+$/);
        const autoexec = path.join(tf2OverlayPath(bot.home.home), 'tf', 'cfg', 'cat_autoexec_textmode.cfg');
        assert.ok(fs.readFileSync(autoexec, 'utf8').includes(`cat set discord.chat.webhook "${webhook}"`));
        assert.equal(fs.statSync(autoexec).mode & 0o777, 0o600);
        banned = true;
        bots.bans.nextAt = 0;
        await bots.bans.update();
        await bot.waitFor((state) => state.name === 'running' && bot.status().account.generation === 1, 60000);
        assert.deepEqual(bot.status().account, { generation: 1, file: 'accounts1.txt', line: 1 });
        assert.equal(generationOf(bots.config, 1), 1);
        assert.equal(bots.bans.statusFor(bot.banView()).last_ban.reason, 'banned today (0 days since the last ban)');
        const daemonLog = fs.readFileSync(bots.log.file, 'utf8');
        assert.match(daemonLog, /ban tracker: b1 on accounts generation 0 \(Steam id 7656119[0-9]+\): banned today/);
        assert.match(daemonLog, /b1: moved to accounts generation 1 \(accounts1\.txt line 1\) because banned today/);
        const everything = [bot.logger.file, bot.raw.steam.file, bot.raw.game.file, bots.log.file].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
        for (const secret of ['made-up-dry-run-token', 'made-up-second-password', 'dryrun_second_account'])
            assert.ok(!everything.includes(secret), `${secret} is not logged`);
    } finally {
        await bots.close();
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('a TF2 crash writes a crash bundle: exit, masked command line, log tails and the cathook log copied out of the jail; a requested stop writes none', async () => {
    const baseDir = tmp();
    const bots = system(baseDir, { extraEnv: { CATPANEL_FAKE_GAME_CRASH_AFTER_MS: '2600' }, overrides: { crash: { keep: 1 } } });
    const bot = bots.runner(1);
    try {
        bot.start('crash bundle test');
        await bot.waitFor((state) => state.name === 'running', 30000);
        const jailTmp = path.join(baseDir, 'fake', 'jails-root', 'jails', 'b1', 'tmp');
        fs.writeFileSync(path.join(jailTmp, 'cathook-made-up-1.log'), 'old cathook log\n');
        fs.writeFileSync(path.join(jailTmp, 'cathook-made-up-2.log'), 'cathook started for dryrun_bot1\nmade-up crash handler stack trace\n');
        const later = Date.now() / 1000 + 5;
        fs.utimesSync(path.join(jailTmp, 'cathook-made-up-2.log'), later, later);
        await bot.waitFor((state) => state.name === 'backoff', 30000);
        const [bundle, ...older] = listBundles(bots.config, 'b1');
        assert.equal(older.length, 0);
        assert.equal(bundle.kind, 'game');
        assert.equal(bundle.code, 139);
        const summary = JSON.parse(fs.readFileSync(path.join(bundle.dir, 'summary.json'), 'utf8'));
        assert.equal(summary.bot, 'b1');
        assert.equal(summary.exit_known, true);
        assert.equal(summary.launch_mode, 'direct');
        assert.ok(summary.argv.some((arg) => arg.includes('tf_linux64')));
        assert.deepEqual(summary.files.sort(), ['cathook.log', 'game.log', 'steam.log']);
        assert.equal(fs.statSync(bundle.dir).mode & 0o777, 0o700);
        const cathook = fs.readFileSync(path.join(bundle.dir, 'cathook.log'), 'utf8');
        assert.equal(cathook, 'cathook started for <login>\nmade-up crash handler stack trace\n', 'the newest log, masked');
        assert.match(fs.readFileSync(path.join(bundle.dir, 'game.log'), 'utf8'), /simulated crash/);
        assert.equal(bot.status().last_crash.id, bundle.id);
        await bot.waitFor((state) => state.name === 'running' && state.attempt === 2, 60000);
        assert.ok(bot.status().metrics === null || typeof bot.status().metrics === 'object');
        await bots.sampleMetrics();
        const metrics = bot.status().metrics;
        assert.ok(metrics.total.pss_mb > 0 && metrics.memory_at, JSON.stringify(metrics));
        assert.ok(metrics.steam.processes >= 1 && metrics.steam.rss_mb >= 0, JSON.stringify(metrics));
        assert.ok(metrics.game.processes >= 1, JSON.stringify(metrics));
        bot.stop('crash bundle test done');
        await bot.waitFor('idle', 30000);
        await bot.chain;
        assert.equal(listBundles(bots.config, 'b1').length, 1, 'a requested stop is not a crash');
        assert.equal(bot.status().metrics, null);
    } finally {
        await bots.close();
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('game.launch_mode steam: Steam starts TF2 from the launch options in localconfig.vdf, catpanel finds it in the Steam tree, matches its IPC peer and stops it', async () => {
    const baseDir = tmp();
    const bots = system(baseDir, { overrides: { game: { launch_mode: 'steam', steam_launch_timeout_seconds: 20 } } });
    const bot = bots.runner(1);
    try {
        bot.start('steam mode test');
        await bot.waitFor((state) => state.name === 'running', 60000);
        const status = bot.status();
        const localconfig = path.join(bot.home.steamRoot, 'userdata', String(bot.state.steamid32), 'config', 'localconfig.vdf');
        const steam = parseVdf(fs.readFileSync(localconfig, 'utf8')).UserLocalConfigStore.Software.Valve.Steam;
        assert.match(steam.apps['440'].LaunchOptions, /^bash -c 'cd ".*pup_tf2" && .*\.\/tf_linux64 .*' catpanel-tf2 %command%$/s);
        assert.equal(steam.EnableGameOverlay, '0');
        assert.equal(steam.apps['440'].OverlayAppEnable, '0');
        assert.ok(status.pids.game && pidAlive(status.pids.game), 'the TF2 pid came from the Steam tree');
        assert.ok(status.ipc, 'its IPC peer matched');
        assert.match(fs.readFileSync(bot.raw.steam.file, 'utf8'), /fake steam: starting app 440 with its launch options/);
        bot.stop('steam mode done');
        await bot.waitFor('idle', 30000);
        await bot.chain;
        assert.equal(pidAlive(status.pids.game), false, 'the Steam-started TF2 was stopped');
        assert.equal(listBundles(bots.config, 'b1').length, 0, 'a requested stop is not a crash');
    } finally {
        await bots.close();
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});
