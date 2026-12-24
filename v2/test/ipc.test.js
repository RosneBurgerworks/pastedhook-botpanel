import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeConfig, validateConfig } from '../lib/config.js';
import {
    IpcError, IpcServer, decodeSnapshot, legacyQueryResult, matchPeers, parseStat, prepareCommand, readNspids, readProcTable, trackIpc
} from '../lib/ipc.js';
import { IPCD, Lines, buildIpcd, buildSimpleIpc, hexOf, removeSegment, segmentName, textOf } from './helpers/ipc.js';

buildIpcd();
const simplePeer = buildSimpleIpc('simpleipc-peer');

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

function ipcConfig(name, ipc = {}) {
    return validateConfig(mergeConfig({ paths: { state_dir: path.join(os.tmpdir(), 'catpanel-ipc-unused') } }, { ipc: { name, ...ipc } }));
}

test('ipc: commands keep the old console rules: " && " becomes " ; ", 63 bytes switches to the long type, 4047 bytes at most', () => {
    assert.equal(prepareCommand('say a && say b').text, 'say a ; say b');
    assert.equal(prepareCommand(' && && ').text, ' ; ; ', 'repeated replacement as in console.cpp');
    assert.equal(prepareCommand('x'.repeat(62)).type, 1);
    assert.equal(prepareCommand('x'.repeat(63)).type, 3);
    assert.equal(prepareCommand('ż'.repeat(32)).bytes, 64);
    assert.equal(prepareCommand('ż'.repeat(32)).type, 3);
    assert.equal(prepareCommand('x'.repeat(4047)).bytes, 4047);
    assert.equal(prepareCommand('echo hi').hex, hexOf('echo hi'));
    for (const bad of ['', '   ', 'a\0b', 'x'.repeat(4048), 'ż'.repeat(2024), 42])
        assert.throws(() => prepareCommand(bad), (error) => error instanceof IpcError && error.status === 400);
});

test('ipc: snapshots decode hex strings (bad UTF-8 becomes U+FFFD) and the old console query format is kept', () => {
    const raw = {
        time: 1000, server_slot: 0, peer_count: 2, command_count: 7, magic: 0x0DEADCA7, pshared: true, lock_word: 0, lock_busy_ms: 0, lock_breaks: 0, created: true,
        peers: [
            { id: 0, server: true, pid: 10, starttime: 1, heartbeat: 1000, name: '', friendid: 0, textmode: false, connected: false, user_heartbeat: 0, ts_injected: 0, ts_connected: 0, ts_disconnected: 0, accumulated: [0, 0, 0, 0, 0, 0], ingame: { good: false, server: '', mapname: '' } },
            { id: 3, server: false, pid: 7, starttime: 55, heartbeat: 997, name: hexOf('bot ąę') + 'ff', friendid: 321, textmode: true, connected: true, user_heartbeat: 999, ts_injected: 900, ts_connected: 950, ts_disconnected: 0, accumulated: [1, 2, 3, 4, 5, 6], ingame: { good: true, kills: 9, team: 2, role: 3, health: 125, health_max: 150, x: 1.5, y: null, z: 0, server: hexOf('1.2.3.4:27015'), mapname: hexOf('pl_upward') } },
            { id: 4, server: false, pid: 8, starttime: 56, heartbeat: 980, name: hexOf('old'), friendid: 1, textmode: true, connected: false, user_heartbeat: 980, ts_injected: 0, ts_connected: 0, ts_disconnected: 0, accumulated: [0, 0, 0, 0, 0, 0], ingame: { server: '', mapname: '' } }
        ]
    };
    const snapshot = decodeSnapshot(raw);
    const peer = snapshot.peers[1];
    assert.equal(peer.name, 'bot ąę\ufffd');
    assert.equal(peer.heartbeat_age, 3);
    assert.deepEqual(peer.accumulated, { kills: 1, deaths: 2, score: 3, shots: 4, hits: 5, headshots: 6 });
    assert.equal(peer.ingame.server, '1.2.3.4:27015');
    assert.equal(peer.ingame.mapname, 'pl_upward');
    const legacy = legacyQueryResult(snapshot, { ids: [3, 4, 9] });
    assert.deepEqual(Object.keys(legacy['3']), ['name', 'friendid', 'connected', 'heartbeat', 'ts_injected', 'ts_connected', 'ts_disconnected', 'ts_queue_started', 'accumulated', 'ingame', 'pid', 'starttime']);
    assert.equal(legacy['3'].heartbeat, 999, 'the old console reported the user heartbeat');
    assert.equal(legacy['3'].ts_queue_started, 0);
    assert.deepEqual(legacy['4'], { dead: true }, 'a heartbeat 20 s old counts as dead, as in console.cpp');
    assert.deepEqual(legacy['9'], { dead: true });
    assert.deepEqual(Object.keys(legacyQueryResult(snapshot, { skipEmpty: true })), ['0', '3']);
    assert.equal(Object.keys(legacyQueryResult(snapshot)).length, 255);
    assert.throws(() => legacyQueryResult(snapshot, { ids: [255] }), /out of range/);
});

test('ipc: /proc parsing copes with spaces and parentheses in comm and reads NSpid', () => {
    assert.deepEqual(parseStat('123 (tf (fake) x) S 45 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 98765 1000 10'), { pid: 123, ppid: 45, starttime: 98765 });
    assert.equal(parseStat('garbage'), null);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-proc-'));
    fs.mkdirSync(path.join(dir, '200'));
    fs.writeFileSync(path.join(dir, '200', 'stat'), '200 (tf_linux64) S 150 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 4242 1000 10');
    fs.writeFileSync(path.join(dir, '200', 'status'), 'Name:\ttf_linux64\nNSpid:\t200\t9\n');
    fs.mkdirSync(path.join(dir, 'self'));
    assert.deepEqual([...readProcTable(dir).values()], [{ pid: 200, ppid: 150, starttime: 4242 }]);
    assert.deepEqual(readNspids(200, dir), [200, 9]);
    assert.deepEqual(readNspids(201, dir), []);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.ok(readProcTable().get(process.pid).starttime > 0);
    assert.equal(readNspids(process.pid).at(-1), process.pid);
});

test('ipc: a peer belongs to the bot whose process tree holds its start time and namespaced pid', () => {
    const table = new Map([
        [100, { pid: 100, ppid: 1, starttime: 10 }],
        [101, { pid: 101, ppid: 100, starttime: 11 }],
        [102, { pid: 102, ppid: 101, starttime: 500 }],
        [200, { pid: 200, ppid: 1, starttime: 20 }],
        [201, { pid: 201, ppid: 200, starttime: 21 }],
        [202, { pid: 202, ppid: 201, starttime: 501 }],
        [300, { pid: 300, ppid: 1, starttime: 30 }],
        [301, { pid: 301, ppid: 300, starttime: 500 }],
        [400, { pid: 400, ppid: 1, starttime: 600 }]
    ]);
    const nspids = (pid) => ({ 102: [102, 5], 202: [202, 5], 301: [301, 6], 400: [400] }[pid] ?? [pid]);
    const peers = [
        { id: 0, server: true, pid: 400, starttime: 600, heartbeat: 9 },
        { id: 1, pid: 5, starttime: 500, heartbeat: 9 },
        { id: 2, pid: 5, starttime: 501, heartbeat: 9 },
        { id: 3, pid: 6, starttime: 500, heartbeat: 9 },
        { id: 4, pid: 400, starttime: 600, heartbeat: 9 }
    ];
    const roots = new Map([[1, [100]], [2, [200]], [3, [300]]]);
    const matches = matchPeers(peers, roots, { table, nspids });
    assert.equal(matches.get(1).id, 1);
    assert.equal(matches.get(1).host_pid, 102);
    assert.equal(matches.get(2).id, 2, 'same jail pid 5 as bot 1: the start time decides');
    assert.equal(matches.get(3).id, 3, 'same start time as bot 1: the namespaced pid decides');
    assert.equal(matches.size, 3, 'the server and a process outside every bot tree match nothing');
    const twice = matchPeers([{ id: 4, pid: 5, starttime: 500, heartbeat: 5 }, { id: 7, pid: 5, starttime: 500, heartbeat: 8 }], roots, { table, nspids });
    assert.equal(twice.get(1).id, 7, 'the freshest of two slots wins');
    assert.equal(matchPeers(peers, new Map([[1, [999]]]), { table, nspids }).size, 0);
});

test('ipc: readiness fires once per game, identity and missing limits restart a running bot, a new game resets', () => {
    const policy = { staleMs: 45000, identityMs: 60000, missingMs: 180000 };
    const peer = (extra = {}) => ({ id: 2, name: 'alpha', friendid: 77, heartbeat_age: 1, ...extra });
    let result = trackIpc(null, { now: 0, gameKey: 'a', peer: null, policy });
    assert.equal(result.ready, undefined);
    result = trackIpc(result.track, { now: 1000, gameKey: 'a', peer: peer(), policy });
    assert.equal(result.ready, 'IPC peer 2 (alpha)');
    result = trackIpc(result.track, { now: 2000, gameKey: 'a', peer: peer(), policy });
    assert.equal(result.ready, undefined, 'only once');
    result = trackIpc(result.track, { now: 100000, gameKey: 'a', peer: peer({ heartbeat_age: 50 }), policy });
    assert.equal(result.lost, undefined, 'stale but within the hard limit');
    result = trackIpc(result.track, { now: 182001, gameKey: 'a', peer: null, policy });
    assert.match(result.lost, /missing or stale for 180s/);
    result = trackIpc(result.track, { now: 182002, gameKey: 'b', peer: peer({ friendid: 0 }), policy });
    assert.equal(result.ready, 'IPC peer 2 (alpha)', 'a new game is tracked from scratch');
    result = trackIpc(result.track, { now: 242002, gameKey: 'b', peer: peer({ friendid: 0 }), policy });
    assert.equal(result.lost, undefined);
    result = trackIpc(result.track, { now: 242003, gameKey: 'b', peer: peer({ friendid: 0 }), policy });
    assert.match(result.lost, /no Steam identity for 60s/);
    result = trackIpc(result.track, { now: 242004, gameKey: 'b', peer: peer(), policy });
    assert.equal(result.lost, undefined, 'identity arrived');
    const off = { staleMs: 45000, identityMs: 0, missingMs: 0 };
    result = trackIpc(null, { now: 0, gameKey: 'c', peer: peer({ friendid: 0 }), policy: off });
    result = trackIpc(result.track, { now: 1e9, gameKey: 'c', peer: peer({ friendid: 0 }), policy: off });
    assert.equal(result.lost, undefined);
    result = trackIpc(result.track, { now: 2e9, gameKey: 'c', peer: null, policy: off });
    assert.equal(result.lost, undefined);
    assert.deepEqual(trackIpc(result.track, { now: 0, gameKey: null, peer: peer(), policy }), { track: null });
});

async function pacedRun(t, peerFactory) {
    const name = segmentName('paced');
    const server = new IpcServer({ config: ipcConfig(name, { binary: IPCD, send_spacing_ms: 0, wrap_guard_ms: 300 }), log: quietLog });
    let peer;
    try {
        assert.equal(await server.start(), true);
        peer = peerFactory(name);
        const { id } = await peer.next((line) => line.peer === 'ready');
        for (let tries = 0; tries < 50 && !(await server.query()).peers.some((entry) => entry.id === id && entry.heartbeat_age < 5); ++tries)
            await new Promise((resolve) => setTimeout(resolve, 50));
        const times = [];
        for (let index = 1; index <= 520; ++index) {
            const result = await server.send(id, `echo paced ${index}`);
            times.push([result.command_number, Date.now()]);
        }
        const wrapIndex = times.findIndex(([number]) => number % 510 === 0);
        assert.ok(wrapIndex > 0);
        assert.ok(times[wrapIndex][1] - times[wrapIndex - 1][1] >= 290, `slot 0 waited ${times[wrapIndex][1] - times[wrapIndex - 1][1]} ms`);
        await peer.next((line) => line.peer === 'command' && textOf(line.text) === 'echo paced 520', 10000);
        const received = peer.lines.filter((line) => line.peer === 'command').map((line) => textOf(line.text));
        const expected = Array.from({ length: 519 }, (_, index) => `echo paced ${index + 1}`);
        assert.deepEqual(received, expected, 'every command arrives once, in order, across the wrap');
        const exit = await server.stop({ unlink: true });
        assert.equal(exit.unlinked, false, 'a live peer keeps the segment');
    } finally {
        if (peer)
            await peer.close('SIGTERM');
        await server.stop();
        removeSegment(name);
    }
}

test('ipc: IpcServer paces sends and guards the ring wrap; a native peer gets all 520 commands in order', (t) => pacedRun(t, (name) => new Lines(IPCD, ['peer', name, '--friendid', '5'])));

test('ipc: the same 520 paced commands all reach a client built from cathook\'s SimpleIPC header', { skip: simplePeer ? false : 'SimpleIPC headers or boost not found' }, (t) => pacedRun(t, (name) => new Lines(simplePeer, [name, 'paced', '5'])));

test('ipc: IpcServer restarts a killed catpanel-ipcd, which adopts the segment; a missing binary fails with the build hint', async () => {
    const name = segmentName('restart');
    const server = new IpcServer({ config: ipcConfig(name, { binary: IPCD }), log: quietLog });
    let peer;
    try {
        await server.start();
        peer = new Lines(IPCD, ['peer', name, '--friendid', '9']);
        const { id } = await peer.next((line) => line.peer === 'ready');
        const firstPid = server.info.pid;
        const restarted = new Promise((resolve) => server.once('ready', resolve));
        process.kill(firstPid, 'SIGKILL');
        const info = await restarted;
        assert.notEqual(info.pid, firstPid);
        assert.equal(info.created, false, 'adopted');
        const snapshot = await server.query();
        assert.ok(snapshot.peers.some((entry) => entry.id === id && entry.friendid === 9));
        await server.send(id, 'echo after restart');
        await peer.next((line) => line.peer === 'command' && textOf(line.text) === 'echo after restart');
        await assert.rejects(server.send(id + 1, 'echo nobody'), (error) => error.status === 409 && /not connected/.test(error.message));
    } finally {
        if (peer)
            await peer.close('SIGTERM');
        await server.stop({ unlink: true });
        removeSegment(name);
    }
    const missing = new IpcServer({ config: ipcConfig(segmentName('nobinary'), { binary: path.join(os.tmpdir(), 'no-such-catpanel-ipcd') }), log: quietLog });
    assert.equal(await missing.start(), false);
    assert.equal(missing.state, 'failed');
    assert.match(missing.available().error, /make -C v2\/ipc/);
    await assert.rejects(missing.query(), (error) => error.status === 503);
});

test('ipc: stopping right after start waits for catpanel-ipcd and still removes the segment', async () => {
    const name = segmentName('quickstop');
    const server = new IpcServer({ config: ipcConfig(name, { binary: IPCD }), log: quietLog });
    server.start();
    const result = await server.stop({ unlink: true, force: true });
    assert.equal(result.unlinked, true);
    assert.equal(fs.existsSync(`/dev/shm/${name}`), false);
    removeSegment(name);
});
