import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDryRunEnvironment, dryRunPassword } from '../lib/dryrun.js';
import { mergeConfig, validateConfig } from '../lib/config.js';
import { setPassword } from '../lib/auth.js';
import { boundUdpPorts, findJailPid, runPreflight } from '../lib/preflight.js';
import { buildIpcd } from './helpers/ipc.js';

buildIpcd();

const FAST = { N: 1024, r: 8, p: 1, keylen: 32 };

async function world(overrides = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-preflight-'));
    const environment = createDryRunEnvironment(dir, { botIds: [1] });
    const config = validateConfig(mergeConfig(environment.config, overrides), { source: 'preflight test' });
    const host = {
        procDir: path.join(dir, 'proc'),
        netnsDir: path.join(dir, 'netns'),
        shmDir: path.join(dir, 'shm'),
        oldPanelPidFile: path.join(dir, 'old-panel.pid'),
        oldIpcServerPidFile: path.join(dir, 'old-ipc.pid'),
        steamappsTarget: path.join(dir, 'opt-steamapps'),
        checkHelper: () => {}
    };
    for (const sub of [host.procDir, host.netnsDir, host.shmDir])
        fs.mkdirSync(sub, { recursive: true });
    return { dir, config, host, environment, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const byName = (report) => Object.fromEntries(report.checks.map((entry) => [entry.check, entry]));

test('preflight in a dry-run world: everything passes once a browser password is set', async () => {
    const w = await world();
    const before = await runPreflight(w.config, { botId: 1, mode: 'dry', host: w.host });
    assert.equal(before.ok, false);
    assert.deepEqual(before.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.check), ['web_password']);
    await setPassword(w.config.web.auth_file, 'a made-up test password', FAST);
    const report = await runPreflight(w.config, { botId: 1, mode: 'dry', host: w.host });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((entry) => entry.status !== 'ok')));
    const checks = byName(report);
    assert.match(checks.network.detail, /catbotns1 out through nordlynx; nordvpn status says Connected/);
    assert.match(checks.root_helper.detail, /recorded, not run/);
    assert.equal(report.checks.map((entry) => entry.check).join(' '), 'real_launch web_password ipc_binary accounts steam_seed steam_vgui tf2 tf2_libraries cathook game_log network root_helper tools jail netns display host discord ban_tracker old_panel');
    assert.match(checks.steam_vgui.detail, /build 1689034492, the VGUI client/);
    assert.match(checks.tf2_libraries.detail, /not checked: not a dynamic executable/);
    const text = JSON.stringify(report);
    assert.ok(!text.includes('dryrun_bot1') && !text.includes(dryRunPassword(1)), 'no login or password in the report');
    w.cleanup();
});

test('preflight for a real start: real_launch, the helper, the accounts file and the VPN rule each fail with their fix', async () => {
    const w = await world({ bots: { real_launch: false } });
    fs.chmodSync(w.config.paths.accounts_file, 0o644);
    const missingHelper = { ...w.host, checkHelper: () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); }, repoHelper: '/repo/v2/helper/catpanel-root' };
    const report = await runPreflight(mergeConfig(w.config, { network: { sysfs_dir: path.join(w.dir, 'no-sysfs') } }), { botId: 1, mode: 'real', host: missingHelper });
    const checks = byName(report);
    assert.equal(report.ok, false);
    assert.equal(checks.real_launch.status, 'fail');
    assert.equal(checks.root_helper.status, 'fail');
    assert.match(checks.root_helper.detail, /is not installed \(needed for network.isolate\); run sudo install -o root -g root -m 0755 \/repo\/v2\/helper\/catpanel-root /);
    assert.equal(checks.accounts.status, 'warn');
    assert.match(checks.accounts.detail, /mode 644, readable by other users; run chmod 600/);
    assert.equal(checks.network.status, 'fail');
    assert.match(checks.network.detail, /no VPN interface/);
    const third = await runPreflight(w.config, { botId: 3, mode: 'dry', host: w.host });
    assert.match(byName(third).accounts.detail, /has 1 account\(s\), none for b3/);
    w.cleanup();
});

test('preflight with require_vpn false warns about the host IP, and with no namespace checks the UDP ports instead', async () => {
    const w = await world({ network: { require_vpn: false } });
    const warned = byName(await runPreflight(w.config, { botId: 1, mode: 'dry', host: w.host }));
    assert.equal(warned.network.status, 'warn');
    assert.match(warned.network.detail, /catbotns1 out through eno1; network.require_vpn is false/);
    const hostNet = mergeConfig(w.config, { network: { isolate: false } });
    fs.mkdirSync(path.join(w.host.procDir, 'net'), { recursive: true });
    const port = hostNet.game.port_base + hostNet.game.port_stride + 1;
    fs.writeFileSync(path.join(w.host.procDir, 'net/udp'), `  sl  local_address rem_address   st\n   0: 00000000:${port.toString(16).toUpperCase()} 00000000:0000 07\n`);
    assert.ok(boundUdpPorts(w.host.procDir).has(port));
    const checks = byName(await runPreflight(hostNet, { botId: 1, mode: 'dry', host: w.host }));
    assert.equal(checks.ports.status, 'fail');
    assert.match(checks.ports.detail, new RegExp(`UDP ${port} already in use`));
    assert.equal(checks.netns, undefined);
    assert.match(checks.root_helper.detail, /recorded, not run/);
    const real = byName(await runPreflight(mergeConfig(hostNet, { bots: { real_launch: true } }), { botId: 1, mode: 'real', host: w.host }));
    assert.equal(real.root_helper.detail, 'not needed by this configuration');
    w.cleanup();
});

test('preflight finds TF2 behind the steamapps mount, or says how to provide it', async () => {
    const w = await world();
    const tf2 = path.join(w.host.steamappsTarget, 'common/Team Fortress 2');
    const source = path.join(w.dir, 'home-steamapps');
    const config = mergeConfig(w.config, { game: { tf2_path: tf2 }, steam: { steamapps_source: source } });
    assert.match(byName(await runPreflight(config, { mode: 'dry', host: w.host })).tf2.detail, /nor in .*home-steamapps\/common\/Team Fortress 2/);
    fs.mkdirSync(path.join(source, 'common/Team Fortress 2'), { recursive: true });
    fs.writeFileSync(path.join(source, 'common/Team Fortress 2/tf_linux64'), '');
    const pending = byName(await runPreflight(config, { mode: 'real', host: w.host }));
    assert.equal(pending.tf2.status, 'ok');
    assert.match(pending.tf2.detail, /is not mounted yet; the bot's start binds .*home-steamapps there through the root helper \(steamapps-mount\)/);
    assert.match(pending.root_helper.detail, /needed for network.isolate, steamapps-mount/);
    const manual = byName(await runPreflight(mergeConfig(config, { steam: { steamapps_mount: false } }), { mode: 'dry', host: w.host }));
    assert.equal(manual.tf2.status, 'fail');
    assert.match(manual.tf2.detail, /run sudo mount --bind .*home-steamapps .*opt-steamapps once per boot/);
    w.cleanup();
});

test('preflight sees a running jail, a leftover namespace, a busy or stale display and the old panel', async () => {
    const w = await world();
    const pidDir = path.join(w.host.procDir, '4242');
    fs.mkdirSync(pidDir, { recursive: true });
    fs.writeFileSync(path.join(pidDir, 'cmdline'), ['firejail', '--name=b1', '--quiet', 'secret-looking-arg'].join('\0') + '\0');
    fs.mkdirSync(path.join(w.host.procDir, '4243'), { recursive: true });
    fs.writeFileSync(path.join(w.host.procDir, '4243', 'cmdline'), ['firejail', '--name=b10'].join('\0'));
    assert.equal(findJailPid('b1', w.host.procDir), 4242);
    assert.equal(findJailPid('b2', w.host.procDir), null);
    fs.writeFileSync(path.join(w.host.netnsDir, 'catbotns1'), '');
    fs.writeFileSync(w.host.oldPanelPidFile, `${process.pid}\n`);
    const display = w.config.display.per_bot.base + 1;
    fs.writeFileSync(path.join(w.config.display.lock_dir, `.X${display}-lock`), `${process.pid}\n`);
    let checks = byName(await runPreflight(w.config, { botId: 1, mode: 'dry', host: w.host }));
    assert.match(checks.jail.detail, /a firejail named b1 is running \(pid 4242\)/);
    assert.ok(!checks.jail.detail.includes('secret-looking-arg'), 'arguments are never printed');
    assert.equal(checks.netns.status, 'warn');
    assert.equal(checks.display.status, 'fail');
    assert.match(checks.old_panel.detail, /the old panel is running/);
    fs.writeFileSync(path.join(w.config.display.lock_dir, `.X${display}-lock`), '999999999\n');
    fs.rmSync(w.host.oldPanelPidFile);
    fs.writeFileSync(w.host.oldIpcServerPidFile, `${process.pid}\n`);
    checks = byName(await runPreflight(w.config, { botId: 1, mode: 'dry', host: w.host }));
    assert.equal(checks.display.status, 'warn');
    assert.match(checks.display.detail, /is stale/);
    assert.equal(checks.old_panel.status, 'warn');
    assert.match(checks.old_panel.detail, /old IPC server is running/);
    w.cleanup();
});
