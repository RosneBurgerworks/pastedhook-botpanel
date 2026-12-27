import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RootCtl, helperCommand, checkHelperFile, validateBotId } from '../lib/rootctl.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const helper = path.resolve(here, '../helper/catpanel-root');
const isRoot = process.getuid() === 0;

function runHelper(...args) {
    const env = { PATH: process.env.PATH, HOME: os.homedir() };
    const result = spawnSync('bash', [helper, ...args], { encoding: 'utf8', env });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('helper argv is built only from validated arguments', () => {
    const options = { sudo: 'sudo', helper: '/usr/local/libexec/catpanel-root' };
    assert.deepEqual(helperCommand(options, 'netns-up', [3]), ['sudo', '-n', '/usr/local/libexec/catpanel-root', 'netns-up', '3']);
    assert.deepEqual(helperCommand(options, 'netns-down', [3, 'wg0']), ['sudo', '-n', '/usr/local/libexec/catpanel-root', 'netns-down', '3', 'wg0']);
    assert.deepEqual(helperCommand(options, 'chown-home', ['b12']), ['sudo', '-n', '/usr/local/libexec/catpanel-root', 'chown-home', 'b12']);
    for (const [verb, args] of [['netns-up', [0]], ['netns-up', [201]], ['netns-up', ['1']], ['netns-up', [1, 'eth0;id']], ['overlay-mount', ['b1/../x']], ['overlay-mount', ['b0']], ['chown-home', ['../etc']], ['rm-rf', ['b1']]])
        assert.throws(() => helperCommand(options, verb, args), /invalid|unknown/, `${verb} ${args}`);
    assert.equal(validateBotId(200), 200);
});

test('record mode never runs anything and keeps the argv for inspection', async () => {
    const ctl = new RootCtl({ helper: '/usr/local/libexec/catpanel-root', mode: 'record', spawnImpl: () => assert.fail('must not spawn') });
    await ctl.netnsUp(1);
    await ctl.overlayMount('b1');
    await ctl.chownHome('b1');
    assert.deepEqual(ctl.calls.map((argv) => argv.slice(3)), [['netns-up', '1'], ['overlay-mount', 'b1'], ['chown-home', 'b1']]);
});

test('sudo mode checks the helper file first and surfaces helper failures', async () => {
    const spawned = [];
    const spawnImpl = (command, args) => {
        spawned.push([command, ...args]);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
            child.stderr.emit('data', 'catpanel-root: interface wg9 does not exist\n');
            child.emit('close', 1);
        });
        return child;
    };
    const refusing = new RootCtl({ helper, mode: 'sudo', spawnImpl });
    await assert.rejects(refusing.netnsUp(1), /must be owned by root/);
    assert.equal(spawned.length, 0, 'a user-owned helper is never handed to sudo');
    const ctl = new RootCtl({ helper: '/usr/local/libexec/catpanel-root', mode: 'sudo', spawnImpl, check: () => {} });
    await assert.rejects(ctl.netnsUp(1, 'wg9'), /netns-up failed \(1\): catpanel-root: interface wg9 does not exist/);
    assert.deepEqual(spawned, [['sudo', '-n', '/usr/local/libexec/catpanel-root', 'netns-up', '1', 'wg9']]);
    await assert.rejects(new RootCtl({ helper, mode: 'disabled' }).netnsUp(1), /disabled/);
});

test('checkHelperFile accepts a root-owned path and rejects symlinks and writable files', () => {
    assert.doesNotThrow(() => checkHelperFile('/usr/bin/env'));
    assert.throws(() => checkHelperFile('relative/helper'), /absolute/);
    const fakeStat = (uid, mode) => () => ({ uid, mode, isSymbolicLink: () => false });
    assert.throws(() => checkHelperFile('/x/helper', { stat: fakeStat(0, 0o100777), lstat: fakeStat(0, 0o100777) }), /writable/);
    assert.throws(() => checkHelperFile('/x/helper', { stat: fakeStat(0, 0o100755), lstat: () => ({ isSymbolicLink: () => true }) }), /symlink/);
});

test('helper --dry-run prints the bot.js netns commands for validated arguments only', () => {
    const up = runHelper('--dry-run', 'netns-up', '7', 'lo');
    assert.equal(up.code, 0, up.stderr);
    const lines = up.stdout.trim().split('\n').map((line) => line.trim());
    assert.deepEqual(lines.slice(0, 3), ['ip netns add catbotns7', 'ip link add veth7 type veth peer name vpeer7', 'ip link set vpeer7 netns catbotns7']);
    assert.ok(lines.includes('ip netns exec catbotns7 ip route add default via 10.200.7.1'));
    assert.ok(lines.includes('iptables -t nat -A POSTROUTING -s 10.200.7.2/32 -o lo -j MASQUERADE'));
    assert.ok(lines.includes('iptables -I FORWARD -i veth7 \\! -o lo -j REJECT'), 'the kill switch: the bot sends only through its uplink');
    const down = runHelper('--dry-run', 'netns-down', '7', 'lo');
    assert.equal(down.code, 0, down.stderr);
    assert.match(down.stdout, /ip netns del catbotns7/);
    assert.match(down.stdout, /iptables -D FORWARD -i veth7 \\! -o lo -j REJECT/);
    const mount = runHelper('--dry-run', 'overlay-mount', 'b3');
    assert.equal(mount.code, 0, mount.stderr);
    assert.match(mount.stdout, /mount -t overlay overlay -o lowerdir=\/opt\/catbot-shared-steam\\,upperdir=\/opt\/cathook\/steam-overlays\/b3\/upper/);
    const chown = runHelper('--dry-run', 'chown-home', 'b3');
    assert.equal(chown.code, 0, chown.stderr);
    assert.ok(chown.stdout.includes(`chown -R --no-dereference ${process.getuid()}:${process.getgid()} -- ${os.homedir()}/.local/state/catpanel/instances/b3`));
});

test('helper rejects bad verbs and arguments before doing anything', () => {
    const cases = [
        [['--dry-run', 'netns-up', '0', 'lo'], /out of range/],
        [['--dry-run', 'netns-up', '201', 'lo'], /out of range/],
        [['--dry-run', 'netns-up', '1;id', 'lo'], /invalid bot id/],
        [['--dry-run', 'netns-up', '1', 'eth0;id'], /invalid interface name/],
        [['--dry-run', 'overlay-mount', 'b0'], /out of range/],
        [['--dry-run', 'overlay-mount', 'b1/../x'], /invalid bot name/],
        [['--dry-run', 'chown-home', '../etc'], /invalid bot name/],
        [['--dry-run', 'overlay-mount', 'b1', 'extra'], /usage/],
        [['--dry-run', 'reboot', 'now'], /usage/],
        [['--dry-run'], /usage/]
    ];
    for (const [args, message] of cases) {
        const result = runHelper(...args);
        assert.equal(result.code, 2, `${args.join(' ')} exits 2`);
        assert.match(result.stderr, message, args.join(' '));
        assert.equal(result.stdout, '', `${args.join(' ')} ran nothing`);
    }
});

test('helper refuses to act when not root and not in --dry-run', { skip: isRoot && 'running as root' }, () => {
    const result = runHelper('netns-up', '1', 'lo');
    assert.equal(result.code, 2);
    assert.match(result.stderr, /must run as root/);
    const chown = runHelper('chown-home', 'b1');
    assert.equal(chown.code, 2);
    assert.match(chown.stderr, /must be run through sudo/);
});

test('ipc-inject: validated bot name, host /dev/shm exported to root-owned /run/catpanel/shm, then bound into the jail', async () => {
    const options = { sudo: 'sudo', helper: '/usr/local/libexec/catpanel-root' };
    assert.deepEqual(helperCommand(options, 'ipc-inject', ['b4']), ['sudo', '-n', '/usr/local/libexec/catpanel-root', 'ipc-inject', 'b4']);
    assert.throws(() => helperCommand(options, 'ipc-inject', ['4']), /invalid bot name/);
    const ctl = new RootCtl({ helper: options.helper, mode: 'record' });
    await ctl.ipcInject('b4');
    assert.deepEqual(ctl.calls[0].slice(3), ['ipc-inject', 'b4']);
    const result = runHelper('--dry-run', 'ipc-inject', 'b4');
    assert.equal(result.code, 0, result.stderr);
    const lines = result.stdout.trim().split('\n').map((line) => line.trim());
    assert.deepEqual(lines.slice(0, 2), ['install -d -o root -g root -m 0755 /run/catpanel /run/catpanel/shm', 'mount --bind /dev/shm /run/catpanel/shm']);
    assert.match(lines[2], /^firejail --quiet --join-filesystem=b4 -- \/bin\/sh -c /);
    assert.ok(!result.stdout.includes('chmod'), 'nothing is chmodded');
    for (const bad of ['b0', 'b1;id', '../b1'])
        assert.equal(runHelper('--dry-run', 'ipc-inject', bad).code, 2, bad);
    assert.equal(runHelper('--dry-run', 'ipc-inject', 'b1', 'b2').code, 2);
});

test('the in-jail script binds the host /dev/shm only when the jail has its own, and stops when the export is missing', () => {
    const source = fs.readFileSync(helper, 'utf8');
    const script = /^JAIL_SHM_SCRIPT='([^']*)'$/m.exec(source)[1];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-jailscript-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const fake = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$LOG"\n${body}\n`, { mode: 0o755 });
    fake('mountpoint', 'exit "${MOUNTPOINT_EXIT:-0}"');
    fake('stat', 'case "$3" in /dev/shm) echo "$JAIL_SHM";; *) echo "$EXPORT_SHM";; esac');
    fake('mount', 'exit 0');
    const run = (env) => {
        const log = path.join(dir, `log-${Math.random()}`);
        fs.writeFileSync(log, '');
        const result = spawnSync('sh', ['-c', script], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, LOG: log, ...env } });
        return { code: result.status, calls: fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
    };
    const privateShm = run({ JAIL_SHM: '30:1', EXPORT_SHM: '24:1' });
    assert.equal(privateShm.code, 0);
    assert.equal(privateShm.calls.at(-1), 'mount --bind /run/catpanel/shm /dev/shm');
    const shared = run({ JAIL_SHM: '24:1', EXPORT_SHM: '24:1' });
    assert.equal(shared.code, 0);
    assert.ok(!shared.calls.some((call) => call.startsWith('mount ')), 'already the host /dev/shm: nothing mounted');
    const noExport = run({ MOUNTPOINT_EXIT: '1', JAIL_SHM: '30:1', EXPORT_SHM: '24:1' });
    assert.notEqual(noExport.code, 0);
    assert.deepEqual(noExport.calls, ['mountpoint -q /run/catpanel/shm']);
    fs.rmSync(dir, { recursive: true, force: true });
});

function runHelperAs(home, ...args) {
    const result = spawnSync('bash', [helper, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function steamHome() {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-steamapps-')));
    const library = path.join(home, '.local/share/Steam');
    fs.mkdirSync(path.join(library, 'steamapps/common'), { recursive: true });
    fs.mkdirSync(path.join(home, '.steam'), { recursive: true });
    fs.symlinkSync(library, path.join(home, '.steam/steam'));
    return { home, steamapps: path.join(library, 'steamapps') };
}

test('steamapps-mount takes no arguments and binds the caller\'s own steamapps, resolved, onto /opt/steamapps', () => {
    assert.deepEqual(helperCommand({ sudo: 'sudo', helper: '/h' }, 'steamapps-mount', []), ['sudo', '-n', '/h', 'steamapps-mount']);
    assert.throws(() => helperCommand({ sudo: 'sudo', helper: '/h' }, 'steamapps-mount', ['/etc']), /takes no arguments/);
    const { home, steamapps } = steamHome();
    const mount = runHelperAs(home, '--dry-run', 'steamapps-mount');
    assert.equal(mount.code, 0, mount.stderr);
    assert.equal(mount.stdout.trim(), `mount --bind -o nosuid\\,nodev ${steamapps} /opt/steamapps`);
    const extra = runHelperAs(home, '--dry-run', 'steamapps-mount', '/etc');
    assert.equal(extra.code, 2);
    assert.match(extra.stderr, /usage/);
    fs.rmSync(home, { recursive: true, force: true });
});

test('steamapps-mount refuses a missing source, one that leaves the home through a symlink, and a file', () => {
    const { home, steamapps } = steamHome();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-outside-'));
    fs.rmSync(steamapps, { recursive: true });
    const missing = runHelperAs(home, '--dry-run', 'steamapps-mount');
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /does not exist/);
    fs.symlinkSync(outside, steamapps);
    const escaped = runHelperAs(home, '--dry-run', 'steamapps-mount');
    assert.equal(escaped.code, 1);
    assert.match(escaped.stderr, /resolves to .*, outside /);
    fs.rmSync(steamapps);
    fs.writeFileSync(steamapps, 'not a directory\n');
    const file = runHelperAs(home, '--dry-run', 'steamapps-mount');
    assert.equal(file.code, 1);
    assert.match(file.stderr, /is not a directory/);
    for (const result of [missing, escaped, file])
        assert.equal(result.stdout, '', 'nothing printed to run');
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
});

test('steamapps-mount outside --dry-run must come through sudo, and netns verbs need their bot id', { skip: isRoot && 'running as root' }, () => {
    const result = runHelper('steamapps-mount');
    assert.equal(result.code, 2);
    assert.match(result.stderr, /must be run through sudo/);
    const bare = runHelper('--dry-run', 'netns-up');
    assert.equal(bare.code, 2);
    assert.match(bare.stderr, /usage/);
});
