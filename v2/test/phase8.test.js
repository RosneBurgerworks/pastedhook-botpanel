import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateConfig } from '../lib/config.js';
import { parseVdf, setVdfPath, stringifyVdf } from '../lib/vdf.js';
import { localConfigFiles, steamLaunchOptions, tf2Script, writeTf2LaunchOptions, applaunchScript } from '../lib/game.js';
import { MetricsSampler, parseProcStat, findInTree, memoryOf, withMemory } from '../lib/metrics.js';
import { metricsText, metricsTitle } from '../web/view.js';
import { bundleId, findCoredumpPid, gdbReport, listBundles, pruneBundles, readBundle, tailLines, validBundleId, writeBundle } from '../lib/crash.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-phase8-'));

test('VDF: Steam\'s KeyValues text reads and writes back, keys match without case, escapes survive', () => {
    const text = '"UserLocalConfigStore"\n{\n\t"software"\n\t{\n\t\t"valve"\n\t\t{\n\t\t\t"Steam"\n\t\t\t{\n\t\t\t\t"apps"\n\t\t\t\t{\n\t\t\t\t\t"440"\n\t\t\t\t\t{\n\t\t\t\t\t\t"LastPlayed"\t\t"1700000000"\n\t\t\t\t\t}\n\t\t\t\t}\n\t\t\t}\n\t\t}\n\t}\n\t// a comment\n\t"friends"  { "x" "y \\"quoted\\" \\\\ back" }\n}\n';
    const root = parseVdf(text);
    assert.equal(root.UserLocalConfigStore.software.valve.Steam.apps['440'].LastPlayed, '1700000000');
    assert.equal(root.UserLocalConfigStore.friends.x, 'y "quoted" \\ back');
    setVdfPath(root, ['UserLocalConfigStore', 'Software', 'Valve', 'Steam', 'apps', '440', 'LaunchOptions'], 'bash -c \'echo "hi"\' %command%');
    assert.equal(root.UserLocalConfigStore.software.valve.Steam.apps['440'].LaunchOptions, 'bash -c \'echo "hi"\' %command%', 'the existing lower-case keys were used');
    const again = parseVdf(stringifyVdf(root));
    assert.deepEqual(again, root);
    assert.throws(() => parseVdf('"a" { "b" "c"'), /missing }/);
    assert.throws(() => parseVdf('"a" "unterminated'), /unterminated/);
});

test('Steam launch mode: the launch options run the direct-mode script through bash -c around %command%, written only inside the bot\'s own userdata', () => {
    const dir = tmp();
    try {
        const config = validateConfig({ game: { launch_mode: 'steam', window_options: "-w 640 -h 480 +echo it's" } });
        const context = { botId: 3, name: 'b3', gamePath: "/home/u/pup_tf2", runtimeScript: null, steamid32: 42, preload: '/home/u/.glAbc', lineBuffered: false, consoleLog: true, display: ':103', xauthority: '', lavapipePresent: false };
        const options = steamLaunchOptions(config, context);
        assert.match(options, /^bash -c '.*' catpanel-tf2 %command%$/s);
        const direct = tf2Script(config, context);
        assert.ok(direct.includes("'"), 'the direct script has a single quote to carry');
        const parsed = spawnSync('bash', ['-c', 'eval "set -- $OPTIONS"; printf "%s\\n%s\\n%s" "$1 $2" "$3" "$4 $5"'], { encoding: 'utf8', env: { PATH: process.env.PATH, OPTIONS: options.replace('%command%', '/fake/tf_linux64') } }).stdout.split('\n');
        assert.equal(parsed[0], 'bash -c');
        assert.equal(parsed.slice(1, -1).join('\n'), direct, 'Steam hands bash exactly the direct-mode script');
        assert.equal(parsed.at(-1), 'catpanel-tf2 /fake/tf_linux64');
        assert.match(direct, /^cd "\/home\/u\/pup_tf2" && /);
        assert.ok(direct.includes('LD_PRELOAD="/home/u/.glAbc"'));
        const steamRoot = path.join(dir, 'home', '.local/share/Steam');
        fs.mkdirSync(path.join(steamRoot, 'userdata', '77', 'config'), { recursive: true });
        fs.mkdirSync(path.join(steamRoot, 'userdata', 'anonymous'), { recursive: true });
        fs.writeFileSync(path.join(steamRoot, 'userdata', '77', 'config', 'localconfig.vdf'), '"UserLocalConfigStore"\n{\n\t"friends"\t\t"kept"\n}\n');
        assert.deepEqual(localConfigFiles(steamRoot, 42).map((file) => path.relative(steamRoot, file)), ['userdata/42/config/localconfig.vdf', 'userdata/77/config/localconfig.vdf']);
        const result = writeTf2LaunchOptions(steamRoot, 42, options, [path.join(dir, 'home')]);
        assert.deepEqual(result.problems, []);
        assert.equal(result.written.length, 2);
        const kept = parseVdf(fs.readFileSync(path.join(steamRoot, 'userdata', '77', 'config', 'localconfig.vdf'), 'utf8')).UserLocalConfigStore;
        assert.equal(kept.friends, 'kept');
        assert.equal(kept.Software.Valve.Steam.apps['440'].LaunchOptions, options);
        const outside = path.join(dir, 'elsewhere');
        fs.mkdirSync(outside);
        fs.rmSync(path.join(steamRoot, 'userdata', '77'), { recursive: true });
        fs.symlinkSync(outside, path.join(steamRoot, 'userdata', '77'));
        const refused = writeTf2LaunchOptions(steamRoot, 42, options, [path.join(dir, 'home')]);
        assert.equal(refused.written.length, 1);
        assert.match(refused.problems[0], /outside the bot's own directories/);
        assert.deepEqual(fs.readdirSync(outside), ['config'], 'nothing written through the link but the directory');
        assert.equal(applaunchScript({ launcher: '/home/u/.steam/steam/steam.sh', display: ':103' }), 'DISPLAY=:103 XAUTHORITY="" PULSE_SERVER="unix:/tmp/pulse.sock" "/home/u/.steam/steam/steam.sh" -applaunch 440');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('metrics: /proc stat fields, Steam and TF2 trees apart, CPU from the tick difference, memory as PSS', async () => {
    const line = (pid, comm, ppid, utime, threads, rss) => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 ${utime} 0 0 0 20 0 ${threads} 0 5000 1000 ${rss}`;
    assert.deepEqual(parseProcStat(line(10, 'tf (x) y', 1, 300, 12, 2560)), { pid: 10, comm: 'tf (x) y', state: 'S', ppid: 1, pgrp: 10, utime: 300, stime: 0, threads: 12, starttime: 5000, rss: 2560 });
    const table = (ticks) => new Map([
        [100, parseProcStat(line(100, 'steam', 1, ticks.steam, 30, 25600))],
        [101, parseProcStat(line(101, 'steamwebhelper', 100, 0, 10, 12800))],
        [200, parseProcStat(line(200, 'tf_linux64', 100, ticks.game, 40, 256000))]
    ]);
    assert.equal(findInTree(table({ steam: 0, game: 0 }), 100, 'tf_linux64').pid, 200);
    let now = 0;
    const sampler = new MetricsSampler({ now: () => now });
    const first = sampler.measure(table({ steam: 100, game: 1000 }), 1, { steam: 100, game: 200 });
    assert.deepEqual(first.steam, { processes: 2, rss_mb: 150, threads: 40, cpu: null });
    assert.deepEqual(first.game, { processes: 1, rss_mb: 1000, threads: 40, cpu: null });
    now = 10000;
    const second = sampler.measure(table({ steam: 150, game: 1500 }), 1, { steam: 100, game: 200 });
    assert.equal(second.steam.cpu, 5);
    assert.equal(second.game.cpu, 50);
    assert.deepEqual(second.total, { rss_mb: 1150, cpu: 55 });
    now = 20000;
    assert.equal(sampler.measure(table({ steam: 200, game: 1600 }), 1, { steam: 100, game: 999 }).game, null, 'a TF2 that is gone has no numbers');
    const pss = { 100: 200 * 1024, 101: 30 * 1024, 200: 900 * 1024 };
    const memory = await memoryOf(table({ steam: 0, game: 0 }), { steam: 100, game: 200 }, { read: async (pid) => pss[pid], now: () => 5 });
    assert.deepEqual(memory, { at: 5, steam: 230, game: 900, total: 1130 });
    const shown = withMemory(second, memory);
    assert.equal(shown.total.pss_mb, 1130);
    assert.equal(shown.total.rss_mb, 1150);
    assert.equal(metricsText(shown), '1.1 GB · 55%');
    assert.equal(metricsText(second), '1.1 GB · 55%');
    assert.match(metricsTitle(shown), /^Steam 230 MB \(RSS 150 MB\), 5% CPU, 2 process\(es\), 40 threads; TF2 900 MB \(RSS 1000 MB\), 50% CPU/);
    assert.equal(withMemory(null, memory), null);
});

test('crash bundles: ids sort by time, retention keeps the newest and only the newest cores, tails and reads', () => {
    const dir = tmp();
    try {
        const config = validateConfig({ paths: { state_dir: dir }, crash: { keep: 2, keep_cores: 1 } });
        assert.equal(bundleId(Date.UTC(2026, 11, 27, 10, 5, 6, 7), 'game'), '2026-12-27T10-05-06-007Z-game');
        assert.ok(validBundleId('2026-12-27T10-05-06-007Z-steam'));
        assert.ok(!validBundleId('../x'));
        const log = path.join(dir, 'game.log');
        fs.writeFileSync(log, Array.from({ length: 50 }, (_, index) => `line ${index}`).join('\n') + '\n');
        assert.equal(tailLines(log, 3), 'line 47\nline 48\nline 49\n');
        assert.equal(tailLines(path.join(dir, 'missing'), 3), '');
        for (const [offset, core] of [[1, true], [2, true], [3, true]]) {
            const bundle = writeBundle(config, 'b1', { kind: 'game', at: Date.UTC(2026, 11, 27, 10, 0, offset), code: 139, signal: null }, { 'game.log': 'x\n', 'empty.log': '' });
            if (core)
                fs.writeFileSync(path.join(bundle.dir, 'core'), 'made-up core');
        }
        assert.deepEqual(pruneBundles(config, 'b1'), ['2026-12-27T10-00-01-000Z-game']);
        const left = listBundles(config, 'b1');
        assert.deepEqual(left.map((bundle) => bundle.id), ['2026-12-27T10-00-03-000Z-game', '2026-12-27T10-00-02-000Z-game']);
        assert.deepEqual(left.map((bundle) => bundle.files.some((file) => file.name === 'core')), [true, false]);
        const read = readBundle(config, 'b1', left[0].id);
        assert.equal(read.code, 139);
        assert.deepEqual(read.files.map((file) => file.name).sort(), ['core', 'game.log', 'summary.json']);
        assert.equal(readBundle(config, 'b1', '../../etc'), null);
        assert.equal(fs.statSync(path.join(left[0].dir, 'summary.json')).mode & 0o777, 0o600);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the gdb report: coredumpctl info, dump and gdb --batch on the core, the core removed unless kept, and the pid found by name when IPC never gave it', async () => {
    const dir = tmp();
    try {
        const calls = [];
        const run = async (command, args) => {
            calls.push([command, ...args]);
            if (command === 'coredumpctl' && args.includes('list'))
                return { ok: true, text: JSON.stringify([{ pid: 4321, exe: '/x/tf_linux64' }]) };
            if (command === 'coredumpctl' && args.includes('dump')) {
                fs.writeFileSync(args.find((arg) => arg.startsWith('--output=')).slice(9), 'made-up core');
                return { ok: true, text: '' };
            }
            if (command === 'coredumpctl')
                return { ok: true, text: 'PID: 4321 (tf_linux64)\nSignal: 11 (SEGV)' };
            return { ok: true, text: '#0 0x1 in CatBot::Update ()\n' };
        };
        const report = await gdbReport({ dir, pid: null, since: Date.now() - 60000, binary: '/x/tf_linux64', keepCore: false, run });
        assert.equal(report.pid, 4321);
        const text = fs.readFileSync(path.join(dir, 'gdb.txt'), 'utf8');
        assert.match(text, /\[pid\] the only tf_linux64 core since the launch/);
        assert.match(text, /Signal: 11 \(SEGV\)/);
        assert.match(text, /CatBot::Update/);
        assert.equal(fs.existsSync(path.join(dir, 'core')), false, 'the core is deleted unless game.core_dumps keeps it');
        assert.deepEqual(calls.at(-1).slice(0, 6), ['gdb', '-n', '-q', '--batch', '/x/tf_linux64', path.join(dir, 'core')]);
        await gdbReport({ dir, pid: 4321, since: 0, binary: '/x/tf_linux64', keepCore: true, run });
        assert.equal(fs.statSync(path.join(dir, 'core')).mode & 0o777, 0o600);
        const two = async (command) => (command === 'coredumpctl' ? { ok: true, text: JSON.stringify([{ pid: 1 }, { pid: 2 }]) } : { ok: false, text: '' });
        assert.match((await findCoredumpPid({ since: 0, run: two })).note, /2 tf_linux64 cores since the launch/);
        const none = async () => ({ ok: false, text: 'No coredumps found.', error: 'Command failed' });
        await gdbReport({ dir, pid: 77, since: 0, binary: '/x', keepCore: false, run: none });
        assert.match(fs.readFileSync(path.join(dir, 'gdb.txt'), 'utf8'), /\[core\] none stored for pid 77: No coredumps found\. Cores are stored while TF2 runs with ulimit -c unlimited/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the shared Steam seed: the update block in steam.cfg, and a copy that leaves out local.vdf and the private folders and links steamapps back', async () => {
    const { blockSteamUpdates, updatesBlocked } = await import('../lib/steam.js');
    const { copySteamSeed } = await import('../lib/setup.js');
    const dir = tmp();
    try {
        const source = path.join(dir, 'Steam');
        for (const sub of ['ubuntu12_32', 'package', 'userdata/1/config', 'steamapps/common', 'config', 'logs', 'appcache'])
            fs.mkdirSync(path.join(source, sub), { recursive: true });
        fs.writeFileSync(path.join(source, 'steam.sh'), '#!/bin/sh\n', { mode: 0o755 });
        fs.writeFileSync(path.join(source, 'local.vdf'), '"MachineUserConfigStore" { "ConnectCache" { "a" "made-up" } }\n');
        fs.writeFileSync(path.join(source, 'package', 'steam_client_ubuntu12.manifest'), '"ubuntu12" { "version" "1689034492" }\n');
        fs.symlinkSync('steam.sh', path.join(source, 'link.sh'));
        const target = path.join(dir, 'shared');
        copySteamSeed(source, target, { blockUpdates: true });
        assert.deepEqual(fs.readdirSync(target).sort(), ['link.sh', 'package', 'steam.cfg', 'steam.sh', 'steamapps', 'ubuntu12_32']);
        assert.equal(fs.readlinkSync(path.join(target, 'link.sh')), 'steam.sh', 'links are copied as links');
        assert.equal(fs.readlinkSync(path.join(target, 'steamapps')), fs.realpathSync(path.join(source, 'steamapps')));
        assert.equal(fs.statSync(path.join(target, 'steam.sh')).mode & 0o777, 0o755);
        assert.ok(updatesBlocked(target));
        fs.writeFileSync(path.join(target, 'steam.cfg'), 'SomethingElse=1\nBootStrapperInhibitAll=disable\n');
        assert.equal(updatesBlocked(target), false);
        blockSteamUpdates(target);
        assert.equal(fs.readFileSync(path.join(target, 'steam.cfg'), 'utf8'), 'SomethingElse=1\nBootStrapperInhibitAll=Enable\nBootStrapperForceSelfUpdate=False\n');
        assert.ok(updatesBlocked(target));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function fakeSeed(root, version) {
    for (const sub of ['ubuntu12_32/steam-runtime', 'package', 'logs', 'linux64'])
        fs.mkdirSync(path.join(root, sub), { recursive: true });
    fs.writeFileSync(path.join(root, 'steam.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'ubuntu12_32', 'steam'), 'fake client', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'ubuntu12_32', 'steam-runtime', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'package', 'steam_client_ubuntu12.manifest'), `"ubuntu12" { "version" "${version}" }\n`);
    fs.writeFileSync(path.join(root, 'local.vdf'), '"MachineUserConfigStore" { "Software" { "Valve" { "Steam" { "ConnectCache" { "made-up" "token" } "Other" "kept" } } } }\n');
    fs.writeFileSync(path.join(root, 'logs', 'old.txt'), 'old log');
}

test('the shared Steam backup: an archive without steamapps, logs and local.vdf, mode 0600, that restores into an empty folder with steamapps linked again', async () => {
    const { backupSeed, restoreSeed, seedArchives, seedVersion } = await import('../lib/seed.js');
    const { updatesBlocked } = await import('../lib/steam.js');
    const dir = tmp();
    try {
        const steamapps = path.join(dir, 'host', 'steamapps');
        fs.mkdirSync(steamapps, { recursive: true });
        const root = path.join(dir, 'catbot-shared-steam');
        fakeSeed(root, '1689034492');
        fs.symlinkSync(steamapps, path.join(root, 'steamapps'));
        for (const zstd of [true, false]) {
            const state = path.join(dir, `state-${zstd}`);
            const result = backupSeed({ root, dir: state, zstd });
            assert.equal(result.version, '1689034492');
            assert.equal(path.basename(result.file), `steam-seed-1689034492.tar.${zstd ? 'zst' : 'gz'}`);
            assert.equal(fs.statSync(result.file).mode & 0o777, 0o600);
            const members = spawnSync('tar', [zstd ? '--zstd' : '--gzip', '-tf', result.file], { encoding: 'utf8' }).stdout.split('\n');
            assert.ok(members.includes('catbot-shared-steam/package/steam_client_ubuntu12.manifest'));
            for (const left of ['local.vdf', 'logs/old.txt', 'steamapps'])
                assert.ok(!members.some((member) => member === `catbot-shared-steam/${left}` || member.startsWith(`catbot-shared-steam/${left}/`)), `${left} is not in the backup`);
            assert.deepEqual(seedArchives(state).map((entry) => entry.version), ['1689034492']);
            const restored = path.join(dir, `restored-${zstd}`);
            const back = restoreSeed({ file: result.file, root: restored, steamapps, blockUpdates: true });
            assert.deepEqual(back, { version: '1689034492', ready: true });
            assert.equal(seedVersion(restored), '1689034492');
            assert.equal(fs.readlinkSync(path.join(restored, 'steamapps')), fs.realpathSync(steamapps));
            assert.ok(updatesBlocked(restored));
            assert.equal(fs.existsSync(path.join(restored, 'local.vdf')), false);
            assert.throws(() => restoreSeed({ file: result.file, root: restored }), /is not empty/);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('each bot has its own local.vdf, without the login cache of the shared one; a link left from before is replaced, and the bot\'s own file is kept', async () => {
    const { prepareSteamLinks, privateLocalVdf } = await import('../lib/home.js');
    const dir = tmp();
    try {
        const shared = path.join(dir, 'shared');
        fakeSeed(shared, '1689034492');
        const home = path.join(dir, 'home');
        fs.mkdirSync(home, { mode: 0o700 });
        const steamRoot = path.join(home, '.local/share/Steam');
        fs.mkdirSync(steamRoot, { recursive: true });
        fs.symlinkSync(path.join(shared, 'local.vdf'), path.join(steamRoot, 'local.vdf'));
        const logs = [];
        const result = prepareSteamLinks({ sharedRoot: shared, steamRoot, home, log: (level, message) => logs.push(message) });
        assert.equal(result.ready, true);
        const own = path.join(steamRoot, 'local.vdf');
        assert.ok(fs.lstatSync(own).isFile());
        assert.equal(fs.statSync(own).mode & 0o777, 0o600);
        const parsed = parseVdf(fs.readFileSync(own, 'utf8'));
        assert.equal(parsed.MachineUserConfigStore.Software.Valve.Steam.Other, 'kept');
        assert.equal(parsed.MachineUserConfigStore.Software.Valve.Steam.ConnectCache, undefined);
        assert.ok(logs.some((line) => /local\.vdf is the bot's own now/.test(line)));
        fs.writeFileSync(own, '"MachineUserConfigStore" { "Mine" "1" }\n');
        assert.equal(privateLocalVdf(shared, steamRoot), false);
        assert.match(fs.readFileSync(own, 'utf8'), /Mine/);
        assert.ok(fs.lstatSync(path.join(steamRoot, 'steam.sh')).isSymbolicLink(), 'the other entries are still links');
        assert.match(fs.readFileSync(path.join(shared, 'local.vdf'), 'utf8'), /ConnectCache/, 'the shared file is untouched');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the bot config: configs/bot.conf goes to <cathook_root>/data/configs and configs when it differs, and is left alone when it is current', async () => {
    const { botConfigText, installBotConfig } = await import('../lib/game.js');
    const dir = tmp();
    try {
        const source = path.join(dir, 'bot.conf');
        fs.writeFileSync(source, 'cat set made.up 1\n');
        const root = path.join(dir, 'cathook');
        fs.mkdirSync(path.join(root, 'data', 'configs'), { recursive: true });
        fs.writeFileSync(path.join(root, 'data', 'configs', 'bot.conf'), 'an older bot.conf\n');
        const config = validateConfig({ paths: { state_dir: path.join(dir, 'state'), cathook_root: root }, game: { bot_config: source } });
        const data = path.join(root, 'data', 'configs', 'bot.conf');
        const plain = path.join(root, 'configs', 'bot.conf');
        const first = installBotConfig(config);
        assert.deepEqual(first.installed, [data, plain]);
        assert.equal(fs.readFileSync(data, 'utf8'), 'cat set made.up 1\n');
        assert.equal(fs.statSync(plain).mode & 0o777, 0o644);
        assert.equal(botConfigText(first), `copied ${source} to ${data} and ${plain}; bots load it at their next start`);
        const again = installBotConfig(config);
        assert.equal(again.current, true);
        assert.equal(botConfigText(again), `${data} is ${source}`);
        fs.writeFileSync(source, 'cat set made.up 2\n');
        fs.chmodSync(path.dirname(plain), 0o555);
        const locked = installBotConfig(config);
        fs.chmodSync(path.dirname(plain), 0o755);
        assert.deepEqual(locked.installed, [data]);
        assert.deepEqual(locked.unwritable, [plain]);
        assert.match(botConfigText(locked), /is not writable for you$/);
        assert.equal(installBotConfig(validateConfig({ paths: { cathook_root: root }, game: { bot_config: path.join(dir, 'none.conf') } })).missing, true);
        assert.equal(installBotConfig(validateConfig({ paths: { cathook_root: root }, game: { install_bot_config: false } })).off, true);
        assert.equal(validateConfig({}).game.bot_config, path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../configs/bot.conf'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
