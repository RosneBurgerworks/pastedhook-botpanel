import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateConfig } from '../lib/config.js';
import { accountFor, generationFile, generationOf, generationHistory, noAccountText, parseGeneration, readGenerations, setGeneration } from '../lib/generations.js';
import { DISCORD_MARKER, discordLines, readWebhook, validWebhook, webhookId, webhookMasks, withDiscord } from '../lib/discord.js';
import { ensureAutoexec } from '../lib/home.js';
import { maskText, readSecretFile, writeSecretFile } from '../lib/secrets.js';
import { BANNED_TODAY, BanTracker, newBan, parsePlayerBans, parsePlayerSummaries, parseProfileHtml, steamId64 } from '../lib/bans.js';
import { copyNavmeshes, navmeshFiles, navmeshMapsDir, staleNavmeshes, syncNavmeshCheckout } from '../lib/navmesh.js';
import { firejailConfigProblems, fixedFirejailConfig, kernelProblems, missingTools, packageManager, packageSteps, sysctlBody } from '../lib/host.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-extras-'));
const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345/made-up-token_for-tests-0123456789';

function configIn(dir, extra = {}) {
    return validateConfig({
        paths: { state_dir: path.join(dir, 'state'), accounts_file: path.join(dir, 'accounts.txt') },
        discord: { webhook_file: path.join(dir, 'discord.webhook') },
        ban_tracker: { api_key_file: path.join(dir, 'steam-web-api-key') },
        ...extra
    });
}

test('accounts generations: accounts.txt, accounts1.txt, ... per bot, kept in generations.json with a short history', () => {
    const dir = tmp();
    try {
        const config = configIn(dir);
        assert.equal(generationFile('/x/accounts.txt', 0), '/x/accounts.txt');
        assert.equal(generationFile('/x/accounts.txt', 2), '/x/accounts2.txt');
        assert.equal(generationFile('/x/logins', 1), '/x/logins1');
        fs.writeFileSync(config.paths.accounts_file, 'made_up_one:pw1\nmade_up_two:pw2\n', { mode: 0o600 });
        fs.writeFileSync(path.join(dir, 'accounts1.txt'), 'made_up_three:pw3\n', { mode: 0o600 });
        assert.equal(generationOf(config, 2), 0);
        assert.equal(accountFor(config, 2).account.index, 2);
        const moved = setGeneration(config, 2, 1, { reason: 'made-up ban', by: 'test' });
        assert.deepEqual(moved, { changed: true, generation: 1, previous: 0 });
        assert.equal(generationOf(config, 2), 1);
        const found = accountFor(config, 2);
        assert.equal(found.file, path.join(dir, 'accounts1.txt'));
        assert.equal(found.account, null);
        assert.equal(noAccountText(2, found), `no account for b2: ${found.file} has 1 line(s), and b2 uses line 2 (accounts generation 1)`);
        assert.equal(accountFor(config, 1, 1).account.index, 1);
        assert.match(noAccountText(1, accountFor(config, 1, 3)), /generation 3, and .*accounts3\.txt does not exist/);
        assert.equal(setGeneration(config, 2, 1).changed, false);
        assert.equal(generationHistory(config, 2).at(-1).reason, 'made-up ban');
        const file = path.join(config.paths.state_dir, 'generations.json');
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.ok(!fs.readFileSync(file, 'utf8').includes('made_up_'), 'no logins in generations.json');
        assert.equal(parseGeneration('next', 4), 5);
        assert.equal(parseGeneration('7', 0), 7);
        assert.equal(parseGeneration('-1', 0), null);
        assert.throws(() => setGeneration(config, 1, 100), /from 0 to 99/);
        fs.writeFileSync(file, '{ not json');
        assert.throws(() => readGenerations(file), /not valid JSON/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the Discord webhook: only real webhook URLs, written quoted after cat_load bot, mode 0600, and removed again on clear', () => {
    const dir = tmp();
    try {
        assert.ok(validWebhook(WEBHOOK));
        assert.equal(webhookId(WEBHOOK), '123456789012345');
        for (const bad of ['http://discord.com/api/webhooks/123456789012345/abcdefghijklmnopqrstuvwxyz', `${WEBHOOK}"; quit`, `${WEBHOOK};quit`, 'https://evil.example/api/webhooks/123456789012345/abcdefghijklmnopqrstuvwxyz', `${WEBHOOK} x`])
            assert.ok(!validWebhook(bad), bad);
        const config = configIn(dir);
        assert.deepEqual(readWebhook(config), { url: null, file: config.discord.webhook_file, error: null, open: null });
        fs.writeFileSync(config.discord.webhook_file, 'not a webhook\n', { mode: 0o600 });
        assert.match(readWebhook(config).error, /does not hold a Discord webhook URL/);
        writeSecretFile(config.discord.webhook_file, WEBHOOK);
        assert.equal(fs.statSync(config.discord.webhook_file).mode & 0o777, 0o600);
        assert.equal(readSecretFile(config.discord.webhook_file), WEBHOOK);
        assert.equal(readWebhook(config).url, WEBHOOK);
        fs.chmodSync(config.discord.webhook_file, 0o644);
        assert.match(readWebhook(config).open, /readable by other users/);

        const home = path.join(dir, 'home');
        const shared = path.join(dir, 'shared-cfg');
        const cfgDir = path.join(home, 'tf', 'cfg');
        fs.mkdirSync(shared, { recursive: true });
        fs.writeFileSync(path.join(shared, 'cat_autoexec_textmode.cfg'), 'echo hello\ncat set discord.chat.webhook https://old.unquoted/value\n');
        const file = path.join(cfgDir, 'cat_autoexec_textmode.cfg');
        ensureAutoexec({ cfgDir, sharedCfgDir: shared, home, ipcName: 'catpanel_test', discord: discordLines(WEBHOOK, true) });
        const body = fs.readFileSync(file, 'utf8');
        const lines = body.trim().split('\n');
        const marker = lines.indexOf(DISCORD_MARKER);
        assert.equal(lines[marker - 1], 'cat_load bot', 'the Discord lines come after cat_load bot');
        assert.ok(lines.indexOf('cat set ipc.server catpanel_test') < lines.indexOf('cat_ipc_connect'));
        assert.ok(lines.includes(`cat set discord.chat.webhook "${WEBHOOK}"`));
        assert.ok(lines.includes(`cat set discord.reports.webhook "${WEBHOOK}"`));
        assert.ok(lines.includes('cat set discord.chat true'));
        assert.ok(!body.includes('old.unquoted'), 'an older discord line is replaced');
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        ensureAutoexec({ cfgDir, sharedCfgDir: shared, home, ipcName: 'catpanel_test', discord: discordLines(WEBHOOK, true) });
        assert.equal(fs.readFileSync(file, 'utf8'), body, 'writing it again changes nothing');
        ensureAutoexec({ cfgDir, sharedCfgDir: shared, home, ipcName: 'catpanel_test', discord: discordLines(WEBHOOK, false) });
        assert.ok(fs.readFileSync(file, 'utf8').includes('cat set discord.chat false'));
        ensureAutoexec({ cfgDir, sharedCfgDir: shared, home, ipcName: 'catpanel_test', discord: [] });
        const cleared = fs.readFileSync(file, 'utf8');
        assert.ok(!cleared.includes('discord') && !cleared.includes(DISCORD_MARKER), cleared);
        assert.ok(cleared.includes('echo hello') && cleared.includes('cat_ipc_connect'));
        const unmarked = withDiscord('cat_load bot\ncat set discord.enable true\n', []);
        assert.equal(unmarked, 'cat_load bot\ncat set discord.enable true\n', 'lines catpanel did not write stay when no webhook is set');
        assert.equal(maskText(`discord.chat.webhook = "${WEBHOOK}"`, webhookMasks(WEBHOOK)), 'discord.chat.webhook = "<discord webhook>"');
        assert.equal(maskText('token made-up-token_for-tests-0123456789 seen', webhookMasks(WEBHOOK)), 'token <discord token> seen');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('ban parsing: Steam ids, GetPlayerBans (a clean account also has 0 days since the last ban), summaries and the profile page', () => {
    assert.equal(steamId64(1), '76561197960265729');
    assert.equal(steamId64('123456'), String(76561197960265728n + 123456n));
    assert.equal(steamId64(0), null);
    assert.equal(steamId64('12a'), null);
    assert.equal(steamId64(2 ** 32), null);
    const id = steamId64(42);
    const player = (fields) => ({ players: [{ SteamId: id, CommunityBanned: false, VACBanned: false, NumberOfVACBans: 0, DaysSinceLastBan: 0, NumberOfGameBans: 0, EconomyBan: 'none', ...fields }] });
    const clean = parsePlayerBans(player({}), id);
    assert.deepEqual(clean, { found: true, vac: 0, game: 0, days: 0 });
    assert.equal(newBan(clean, null), null, 'no bans and DaysSinceLastBan 0 is a clean account');
    assert.equal(newBan(parsePlayerBans(player({ VACBanned: true, NumberOfVACBans: 1, DaysSinceLastBan: 0 }), id), null), BANNED_TODAY);
    assert.equal(newBan(parsePlayerBans(player({ NumberOfGameBans: 1, DaysSinceLastBan: 300 }), id), null), null, 'an old ban is not a new one');
    assert.match(newBan(parsePlayerBans(player({ NumberOfGameBans: 2, DaysSinceLastBan: 1 }), id), { vac: 0, game: 1 }), /a new ban since the first check/);
    assert.deepEqual(parsePlayerBans({ players: [] }, id), { found: false });
    assert.throws(() => parsePlayerBans({}, id), /bad GetPlayerBans/);
    assert.equal(parsePlayerSummaries({ response: { players: [{ steamid: id }] } }, id), true);
    assert.equal(parsePlayerSummaries({ response: { players: [] } }, id), false);
    assert.deepEqual(parseProfileHtml('<div class="profile_ban">1 VAC ban on record</div><div>0 day(s) since last ban</div>'), { banned: BANNED_TODAY });
    assert.deepEqual(parseProfileHtml('<div>1 game ban on record</div><div>10 day(s) since last ban</div>'), {}, '10 days is not 0 days');
    assert.deepEqual(parseProfileHtml('<h3>The specified profile could not be found.</h3>'), { missing: true });
    assert.deepEqual(parseProfileHtml('<div>a normal profile</div>'), {});
});

function trackerFixture({ enabled = true, key = null, advance = true } = {}) {
    let now = 1000000;
    const config = { ban_tracker: { enabled, advance_generation: advance, interval_seconds: 15, recheck_seconds: 5, api_key_file: '/made/up' } };
    const bots = [{ botId: 1, name: 'b1', state: 'running', steamid32: 42, generation: 0 }, { botId: 2, name: 'b2', state: 'game_starting', steamid32: null, generation: 0 }];
    const confirmed = [];
    const warnings = [];
    const responses = [];
    const requests = [];
    const fetch = async (url, options) => {
        requests.push({ url, options });
        const next = responses.shift();
        if (next instanceof Error)
            throw next;
        return { url: next.url ?? url, status: next.status ?? 200, text: async () => (typeof next.body === 'string' ? next.body : JSON.stringify(next.body)) };
    };
    const tracker = new BanTracker({ getConfig: () => config, bots: () => bots, onConfirmed: (botId, info) => confirmed.push({ botId, ...info }), log: { warn: (message) => warnings.push(message) }, fetch, now: () => now, readKey: () => ({ key, error: null }) });
    return { tracker, config, bots, confirmed, warnings, responses, requests, advance: (ms) => { now += ms; } };
}

test('the ban tracker without an API key reads the profile page: a missing profile is checked again 5 s later before it counts', async () => {
    const fx = trackerFixture();
    const bot = fx.bots[0];
    assert.equal(fx.tracker.statusFor(fx.bots[1]).status, 'waiting');
    assert.equal(fx.tracker.statusFor(bot).status, 'unchecked');
    fx.responses.push({ body: '<div>a normal profile</div>' });
    await fx.tracker.update();
    assert.equal(fx.requests[0].url, `https://steamcommunity.com/profiles/${steamId64(42)}`);
    assert.equal(fx.requests[0].options.redirect, 'follow');
    assert.equal(fx.tracker.statusFor(bot).status, 'ok');
    assert.equal(fx.tracker.update(), null, 'nothing until the interval passed');
    fx.advance(15000);
    fx.responses.push({ body: '<h3>The specified profile could not be found.</h3>' });
    await fx.tracker.update();
    assert.equal(fx.tracker.statusFor(bot).status, 'suspicious');
    assert.equal(fx.confirmed.length, 0);
    fx.advance(5000);
    fx.responses.push({ body: '<h3>The specified profile could not be found.</h3>' });
    await fx.tracker.update();
    assert.equal(fx.tracker.statusFor(bot).status, 'confirmed');
    assert.deepEqual(fx.confirmed, [{ botId: 1, reason: 'the Steam profile was not found on two checks', generation: 0, steamid64: steamId64(42) }]);
    fx.advance(15000);
    fx.responses.push({ body: '<h3>The specified profile could not be found.</h3>' });
    await fx.tracker.update();
    fx.advance(5000);
    fx.responses.push({ body: '<h3>The specified profile could not be found.</h3>' });
    await fx.tracker.update();
    assert.equal(fx.confirmed.length, 1, 'the same account is confirmed once');
    assert.equal(fx.requests.length, 3, 'a confirmed account is not checked again');
    bot.generation = 1;
    assert.equal(fx.tracker.statusFor(bot).status, 'unchecked', 'the next generation starts unchecked');
    assert.equal(fx.tracker.statusFor(bot).last_ban.reason, 'the Steam profile was not found on two checks');
    fx.config.ban_tracker.enabled = false;
    assert.equal(fx.tracker.statusFor(bot).status, 'off');
    assert.equal(fx.tracker.update(), null);
});

test('the ban tracker with an API key: a new ban since the first check counts, the key never reaches a message, and other hosts are refused', async () => {
    const key = '0123456789abcdef0123456789ABCDEF';
    const fx = trackerFixture({ key });
    const id = steamId64(42);
    const bans = (fields) => ({ body: { players: [{ SteamId: id, NumberOfVACBans: 0, NumberOfGameBans: 0, DaysSinceLastBan: 0, ...fields }] } });
    fx.responses.push(bans({}), { body: { response: { players: [{ steamid: id }] } } });
    await fx.tracker.update();
    assert.equal(fx.tracker.statusFor(fx.bots[0]).status, 'ok');
    assert.equal(fx.tracker.statusFor(fx.bots[0]).reason, 'no bans');
    assert.match(fx.requests[0].url, /^https:\/\/api\.steampowered\.com\/ISteamUser\/GetPlayerBans\/v1\/\?key=0123456789abcdef0123456789ABCDEF&steamids=\d+$/);
    fx.advance(15000);
    fx.responses.push(bans({ NumberOfGameBans: 1, DaysSinceLastBan: 1 }));
    await fx.tracker.update();
    assert.equal(fx.tracker.statusFor(fx.bots[0]).status, 'confirmed');
    assert.match(fx.confirmed[0].reason, /a new ban since the first check \(1 game ban\(s\), the last 1 day\(s\) ago\)/);
    fx.bots[0].generation = 1;
    fx.advance(15000);
    fx.responses.push(new Error(`connect ECONNREFUSED for https://api.steampowered.com/?key=${key}`), { body: '<div>a normal profile</div>' });
    await fx.tracker.update();
    assert.equal(fx.tracker.statusFor(fx.bots[0]).status, 'ok', 'the profile page stands in when the API fails');
    assert.ok(fx.warnings.some((message) => message.includes('<key>')), fx.warnings.join('\n'));
    assert.ok(!fx.warnings.some((message) => message.includes(key)), 'the key is masked');
    fx.advance(15000);
    fx.responses.push(new Error('down'), { url: 'https://evil.example/login', body: 'x' });
    await fx.tracker.update();
    const status = fx.tracker.statusFor(fx.bots[0]);
    assert.equal(status.status, 'error');
    assert.match(status.reason, /redirected away from Steam, to evil\.example/);
    assert.equal(fx.confirmed.length, 1);
});

test('advance_generation off: a confirmed ban is reported, the bot keeps its account', async () => {
    const fx = trackerFixture({ advance: false });
    fx.responses.push({ body: '<div>1 VAC ban on record</div><div>0 day(s) since last ban</div>' });
    await fx.tracker.update();
    assert.equal(fx.tracker.statusFor(fx.bots[0]).status, 'confirmed');
    assert.equal(fx.confirmed.length, 0);
    assert.ok(fx.warnings.some((message) => /advance_generation is off/.test(message)));
});

function git(dir, ...args) {
    const result = spawnSync('git', ['-C', dir, '-c', 'user.email=test@example.invalid', '-c', 'user.name=catpanel test', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}

test('navmesh sync: a shallow checkout of the database, plain .nav files only, copied when they differ, and a changed checkout left alone', () => {
    const dir = tmp();
    try {
        const remote = path.join(dir, 'remote');
        const meshes = path.join(remote, 'nav meshes');
        fs.mkdirSync(meshes, { recursive: true });
        git(remote, 'init', '--quiet', '-b', 'master');
        fs.writeFileSync(path.join(meshes, 'ctf_2fort.nav'), 'made-up nav one');
        fs.writeFileSync(path.join(meshes, 'pl_badwater.nav'), 'made-up nav two');
        fs.writeFileSync(path.join(meshes, 'bad name.nav'), 'x');
        fs.writeFileSync(path.join(meshes, 'readme.txt'), 'not a nav');
        fs.symlinkSync('/etc/hostname', path.join(meshes, 'link.nav'));
        git(remote, 'add', '-A');
        git(remote, 'commit', '--quiet', '-m', 'first');
        const tf2 = path.join(dir, 'tf2');
        fs.mkdirSync(path.join(tf2, 'tf', 'maps'), { recursive: true });
        fs.writeFileSync(path.join(tf2, 'tf_linux64'), '');
        const config = configIn(dir, { game: { tf2_path: tf2 }, navmesh: { repository: `file://${remote}` } });
        const maps = navmeshMapsDir(config);
        assert.equal(maps, path.join(tf2, 'tf', 'maps'));
        assert.match(syncNavmeshCheckout(config, { plan: true }).note, /would clone/);
        assert.equal(fs.existsSync(config.navmesh.checkout_dir), false, 'the plan changes nothing');
        const cloned = syncNavmeshCheckout(config);
        assert.ok(cloned.usable, cloned.note);
        const listed = navmeshFiles(config.navmesh.checkout_dir);
        assert.deepEqual(listed.files.map((file) => path.basename(file)), ['ctf_2fort.nav', 'pl_badwater.nav']);
        assert.deepEqual(listed.skipped, ['bad name.nav', 'link.nav']);
        fs.writeFileSync(path.join(maps, 'pl_badwater.nav'), 'made-up nav two');
        fs.writeFileSync(path.join(maps, 'ctf_2fort.nav'), 'an older nav');
        fs.chmodSync(path.join(maps, 'ctf_2fort.nav'), 0o444);
        const stale = staleNavmeshes(listed.files, maps);
        assert.deepEqual(stale.map((file) => path.basename(file)), ['ctf_2fort.nav']);
        assert.equal(copyNavmeshes(stale, maps), 1);
        assert.equal(fs.readFileSync(path.join(maps, 'ctf_2fort.nav'), 'utf8'), 'made-up nav one');
        assert.equal(fs.statSync(path.join(maps, 'ctf_2fort.nav')).mode & 0o777, 0o644);
        assert.deepEqual(staleNavmeshes(listed.files, maps), []);
        assert.ok(!fs.readdirSync(maps).some((name) => name.endsWith('.tmp')));
        fs.writeFileSync(path.join(meshes, 'koth_harvest.nav'), 'made-up nav three');
        git(remote, 'add', '-A');
        git(remote, 'commit', '--quiet', '-m', 'second');
        const updated = syncNavmeshCheckout(config);
        assert.match(updated.note, /^updated /, updated.note);
        assert.equal(navmeshFiles(config.navmesh.checkout_dir).files.length, 3);
        assert.match(syncNavmeshCheckout(config).note, /up to date/);
        fs.writeFileSync(path.join(config.navmesh.checkout_dir, 'nav meshes', 'ctf_2fort.nav'), 'edited by hand');
        const refused = syncNavmeshCheckout(config);
        assert.ok(refused.usable && refused.failed && /locally changed/.test(refused.note), refused.note);
        assert.match(syncNavmeshCheckout(config, { fetch: false }).note, /not fetched/);
        const other = configIn(path.join(dir, 'other'), { navmesh: { repository: `file://${remote}`, checkout_dir: path.join(dir, 'taken') } });
        fs.mkdirSync(path.join(dir, 'taken'));
        fs.writeFileSync(path.join(dir, 'taken', 'file'), 'x');
        assert.match(syncNavmeshCheckout(other).note, /not a git checkout/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('setup system checks: missing tools map to the packages of the package manager, kernel limits and firejail.config', () => {
    const dir = tmp();
    try {
        const bin = path.join(dir, 'bin');
        fs.mkdirSync(bin);
        for (const name of ['firejail', 'git', 'make', 'g++', 'pacman']) {
            fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n');
            fs.chmodSync(path.join(bin, name), 0o755);
        }
        const config = validateConfig({ network: { isolate: true }, display: { xvfb: 'Xvfb' }, jail: { firejail: 'firejail' } });
        const missing = missingTools(config, bin, []);
        assert.deepEqual(missing.map((item) => item.tool), ['Xvfb', 'ip', 'iptables', 'cmake']);
        assert.deepEqual(missingTools(validateConfig({ network: { isolate: false } }), bin, []).map((item) => item.tool), ['Xvfb', 'cmake']);
        const manager = packageManager(bin, []);
        assert.equal(manager.name, 'pacman');
        assert.deepEqual(packageSteps(manager, missing, 'sudo'), [['sudo', 'pacman', '-S', '--needed', '--noconfirm', 'xorg-server-xvfb', 'iproute2', 'iptables', 'cmake']]);
        const apt = packageSteps({ name: 'apt', refresh: ['apt-get', 'update'], install: ['apt-get', 'install', '-y'], packages: { cmake: 'cmake' } }, [{ tool: 'cmake' }], 'sudo');
        assert.deepEqual(apt, [['sudo', 'apt-get', 'update'], ['sudo', 'apt-get', 'install', '-y', 'cmake']]);
        assert.deepEqual(packageSteps(manager, [], 'sudo'), []);
        const proc = path.join(dir, 'proc');
        const set = (key, value) => {
            const file = path.join(proc, 'sys', ...key.split('.'));
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, `${value}\n`);
        };
        set('kernel.unprivileged_userns_clone', 0);
        set('fs.inotify.max_user_instances', 128);
        set('fs.inotify.max_user_watches', 1000000);
        const problems = kernelProblems(proc);
        assert.deepEqual(problems.map((item) => [item.key, item.value]), [['kernel.unprivileged_userns_clone', 0], ['fs.inotify.max_user_instances', 128]]);
        assert.match(sysctlBody(problems), /^# .*\nkernel\.unprivileged_userns_clone = 1\nfs\.inotify\.max_user_instances = 8192\n$/);
        const firejail = '# comment\nnetwork no\nrestricted-network yes\nfile-transfer yes\n';
        assert.deepEqual(firejailConfigProblems(firejail).map((item) => item.fatal), [true, false]);
        assert.deepEqual(firejailConfigProblems(firejail, { isolate: false }), []);
        const fixed = fixedFirejailConfig(firejail);
        assert.deepEqual(firejailConfigProblems(fixed), []);
        assert.match(fixed, /^# comment\nnetwork yes\n# restricted-network yes .*\nfile-transfer yes\n$/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('cathook build headers: SDL2, Boost and Freetype are looked for in the include dirs and map to each package manager\'s package', async () => {
    const { BUILD_HEADERS, PACKAGE_MANAGERS, missingHeaders } = await import('../lib/host.js');
    const dir = tmp();
    try {
        assert.deepEqual(missingHeaders([dir]).map((item) => item.tool), ['SDL2', 'Boost', 'Freetype']);
        fs.mkdirSync(path.join(dir, 'SDL2'));
        fs.writeFileSync(path.join(dir, 'SDL2', 'SDL.h'), '');
        fs.mkdirSync(path.join(dir, 'freetype2'));
        fs.writeFileSync(path.join(dir, 'freetype2', 'ft2build.h'), '');
        const missing = missingHeaders([dir]);
        assert.deepEqual(missing.map((item) => item.tool), ['Boost']);
        const apt = PACKAGE_MANAGERS.find((manager) => manager.name === 'apt');
        assert.deepEqual(packageSteps(apt, missingHeaders([path.join(dir, 'none')]), 'sudo').at(-1), ['sudo', 'apt-get', 'install', '-y', '--no-install-recommends', 'libsdl2-dev', 'libboost-dev', 'libfreetype-dev']);
        assert.deepEqual(packageSteps(PACKAGE_MANAGERS.find((manager) => manager.name === 'pacman'), missing, 'sudo'), [['sudo', 'pacman', '-S', '--needed', '--noconfirm', 'boost']]);
        for (const manager of PACKAGE_MANAGERS)
            for (const header of BUILD_HEADERS)
                assert.ok(manager.packages[header.tool], `${manager.name} has a package for ${header.tool}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
