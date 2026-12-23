import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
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
    const down = runHelper('--dry-run', 'netns-down', '7', 'lo');
    assert.equal(down.code, 0, down.stderr);
    assert.match(down.stdout, /ip netns del catbotns7/);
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
