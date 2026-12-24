import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { IPCD, Lines, buildIpcd, buildSimpleIpc, hexOf, removeSegment, segmentName, segmentPath, textOf } from './helpers/ipc.js';

buildIpcd();
const simplePeer = buildSimpleIpc('simpleipc-peer');
const layoutProbe = buildSimpleIpc('layout-probe');
const needsSimpleIpc = { skip: simplePeer ? false : 'SimpleIPC headers or boost not found' };

const PEER_DATA = 56;
const POOL = 57176;
const MAGIC = 2146136;

function serve(name, ...options) {
    return new Lines(IPCD, ['serve', name, ...options]);
}

function simple(name, persona, friendid) {
    return new Lines(simplePeer, [name, persona, String(friendid)]);
}

async function cleanup(name, ...processes) {
    for (const entry of processes)
        if (entry && !entry.closed)
            await entry.close('SIGTERM');
    removeSegment(name);
}

const commandFor = (peer, text) => peer.next((line) => line.peer === 'command' && textOf(line.text) === text);

async function alive(server, id) {
    for (let tries = 0; tries < 50; ++tries) {
        const query = await server.request('query');
        if (query.peers.some((peer) => peer.id === id && query.time - peer.heartbeat < 5))
            return;
        await sleep(50);
    }
    throw new Error(`peer ${id} never showed a heartbeat`);
}

test('ipcd: the layout equals cathook\'s SimpleIPC header, field by field', { skip: layoutProbe ? false : 'SimpleIPC headers or boost not found' }, () => {
    const ours = JSON.parse(execFileSync(IPCD, ['layout'], { encoding: 'utf8' }));
    const theirs = JSON.parse(execFileSync(layoutProbe, { encoding: 'utf8' }));
    assert.equal(Object.keys(ours).length, 67);
    assert.deepEqual(ours, theirs);
    assert.equal(ours['sizeof.memory'], 2203264);
});

test('ipcd: serve creates the segment as InitManager does, 0600, with the magic, a process-shared mutex and the server in slot 0', async () => {
    const name = segmentName('create');
    const server = serve(name);
    try {
        const ready = await server.next((line) => line.re === 'ready');
        assert.equal(ready.ok, true);
        assert.equal(ready.created, true);
        assert.equal(ready.server_slot, 0);
        assert.equal(ready.pshared, true);
        assert.equal(ready.magic, 0x0DEADCA7);
        const stat = fs.lstatSync(segmentPath(name));
        assert.equal(stat.mode & 0o777, 0o600);
        assert.equal(stat.uid, process.getuid());
        assert.equal(stat.size, 2203264);
        const bytes = fs.readFileSync(segmentPath(name));
        assert.equal(bytes.readUInt32LE(MAGIC), 0x0DEADCA7);
        assert.equal(bytes.readInt32LE(16) & 128, 128, 'glibc __kind has the process-shared bit');
        assert.equal(bytes[PEER_DATA], 0, 'slot 0 taken by the server');
        assert.equal(bytes.readInt32LE(PEER_DATA + 16), ready.pid);
        for (let slot = 1; slot < 255; ++slot)
            assert.equal(bytes[PEER_DATA + 32 * slot], 1, `slot ${slot} free`);
        assert.equal(bytes[POOL], 1, 'pool zeroth block free');
        assert.equal(bytes.readBigUInt64LE(POOL + 8), 2088960n, 'pool zeroth block size');
        assert.equal(fs.readdirSync('/dev/shm').some((entry) => entry.startsWith(`.catpanel-ipcd-${ready.pid}-`)), false, 'no temp file left');
        const exit = await server.request('exit unlink', 'exit');
        assert.deepEqual({ ...exit }, { re: 'exit', ok: true, unlinked: true, live_peers: 0 });
        assert.equal(fs.existsSync(segmentPath(name)), false);
    } finally {
        await cleanup(name, server);
    }
});

test('ipcd: a client built from cathook\'s SimpleIPC header connects as id 1 and receives short, long, targeted and broadcast commands', needsSimpleIpc, async () => {
    const name = segmentName('simple');
    const server = serve(name);
    let alpha;
    let beta;
    try {
        await server.next((line) => line.re === 'ready');
        alpha = simple(name, 'alpha bot', 111);
        assert.equal((await alpha.next((line) => line.peer === 'ready')).id, 1);
        beta = simple(name, 'beta ünïcode', 222);
        assert.equal((await beta.next((line) => line.peer === 'ready')).id, 2);
        await alive(server, 1);
        await alive(server, 2);
        const query = await server.request('query');
        const peers = Object.fromEntries(query.peers.map((peer) => [peer.id, peer]));
        assert.equal(peers[0].server, true);
        assert.equal(textOf(peers[1].name), 'alpha bot');
        assert.equal(peers[1].friendid, 111);
        assert.equal(peers[1].pid, alpha.child.pid);
        assert.equal(textOf(peers[2].name), 'beta ünïcode');
        assert.equal(peers[2].textmode, true);
        assert.ok(peers[1].starttime > 0);

        const short = await server.request(`send 1 ${hexOf('say short to alpha')}`, 'send');
        assert.equal(short.type, 1);
        await commandFor(alpha, 'say short to alpha');
        const long = 'echo ' + 'l'.repeat(95);
        const sent = await server.request(`send -1 ${hexOf(long)}`, 'send');
        assert.equal(sent.type, 3);
        assert.equal((await commandFor(alpha, long)).type, 3);
        assert.equal((await commandFor(beta, long)).type, 3);
        const longest = 'x'.repeat(4047);
        assert.equal((await server.request(`send 2 ${hexOf(longest)}`, 'send')).ok, true);
        assert.equal((await commandFor(beta, longest)).sender, -1);
        await assert.rejects(alpha.next((line) => line.peer === 'command' && line.text === hexOf('say short to alpha'), 300), /timed out/, 'nothing twice');
        assert.equal(beta.lines.some((line) => line.peer === 'command' && textOf(line.text) === 'say short to alpha'), false, 'targeted command reaches only its target');
        assert.match((await server.request(`send 2 ${hexOf('x'.repeat(4048))}`, 'send')).error, /longer than 4047/);
        assert.match((await server.request('send 2 6100', 'send')).error, /NUL/);
        assert.match((await server.request('send 0 6869', 'send')).error, /is the IPC server/);
        assert.match((await server.request('send 9 6869', 'send')).error, /not connected/);
        assert.match((await server.request('send 300 6869', 'send')).error, /target must be/);
        assert.match((await server.request('send 1 xyz', 'send')).error, /hex/);
        assert.match((await server.request('bogus', 'error')).error, /unknown request/);
    } finally {
        await cleanup(name, alpha, beta, server);
    }
});

test('ipcd: a SimpleIPC client that later reuses the slot of a v2 long command frees it without crashing', needsSimpleIpc, async () => {
    const name = segmentName('reuse');
    const server = serve(name);
    let alpha;
    try {
        await server.next((line) => line.re === 'ready');
        alpha = simple(name, 'alpha', 1);
        const { id } = await alpha.next((line) => line.peer === 'ready');
        await alive(server, id);
        const long = await server.request(`send ${id} ${hexOf('long '.repeat(30))}`, 'send');
        assert.equal(long.type, 3);
        await commandFor(alpha, 'long '.repeat(30));
        alpha.send(`send 510 ${id} 10`);
        const sent = await alpha.next((line) => line.peer === 'sent', 10000);
        assert.equal(sent.command_count, long.command_number + 510, 'the client wrapped onto the long command\'s slot');
        await sleep(100);
        assert.equal(alpha.closed, false, 'still running');
        const status = await server.request('status');
        assert.equal(status.lock_word, 0, 'the mutex is free');
        assert.equal((await server.request(`send ${id} ${hexOf('after reuse')}`, 'send')).ok, true);
        await commandFor(alpha, 'after reuse');
    } finally {
        await cleanup(name, alpha, server);
    }
});

test('ipcd: a SimpleIPC long send still kills its sender holding the mutex; ipcd reports the stuck lock and breaks it', needsSimpleIpc, async () => {
    const name = segmentName('stuck');
    const server = serve(name, '--stuck-seconds', '1', '--sweep-ms', '200', '--lock-timeout-ms', '100', '--no-break-stuck');
    let alpha;
    let victim;
    try {
        await server.next((line) => line.re === 'ready');
        alpha = simple(name, 'alpha', 1);
        const { id } = await alpha.next((line) => line.peer === 'ready');
        victim = simple(name, 'victim', 2);
        await victim.next((line) => line.peer === 'ready');
        await alive(server, id);
        victim.send(`send 1 ${id} 70`);
        const crashed = await victim.exited;
        assert.equal(crashed.signal, 'SIGSEGV', 'SimpleIPC CatMemoryPool crashes on a long send (old protocol bug)');
        const stuck = await server.next((line) => line.event === 'lock_stuck', 5000);
        assert.ok(stuck.held_ms >= 1000);
        const busy = await server.request(`send ${id} ${hexOf('while stuck')}`, 'send');
        assert.match(busy.error, /mutex is busy/);
        const unlocked = await server.request('unlock');
        assert.equal(unlocked.was_locked, true);
        assert.equal((await server.request(`send ${id} ${hexOf('after unlock')}`, 'send')).ok, true);
        await commandFor(alpha, 'after unlock');
    } finally {
        await cleanup(name, alpha, victim, server);
    }

    const second = segmentName('broken');
    const breaker = serve(second, '--stuck-seconds', '1', '--sweep-ms', '200', '--lock-timeout-ms', '100');
    let gamma;
    let crasher;
    try {
        await breaker.next((line) => line.re === 'ready');
        gamma = simple(second, 'gamma', 3);
        const { id } = await gamma.next((line) => line.peer === 'ready');
        crasher = simple(second, 'crasher', 4);
        await crasher.next((line) => line.peer === 'ready');
        await alive(breaker, id);
        crasher.send(`send 1 ${id} 80`);
        assert.equal((await crasher.exited).signal, 'SIGSEGV');
        const broken = await breaker.next((line) => line.event === 'lock_broken', 5000);
        assert.ok(broken.held_ms >= 1000);
        assert.equal((await breaker.request('status')).lock_breaks, 1);
        assert.equal((await breaker.request(`send ${id} ${hexOf('after break')}`, 'send')).ok, true);
        await commandFor(gamma, 'after break');
        const late = simple(second, 'late', 5);
        assert.ok((await late.next((line) => line.peer === 'ready')).id > 0, 'a new client can connect again');
        await late.close('SIGTERM');
    } finally {
        await cleanup(second, gamma, crasher, breaker);
    }
});

test('ipcd: stopped peers are swept after --dead-seconds, and SimpleIPC resurrects its slot when it resumes', needsSimpleIpc, async () => {
    const name = segmentName('sweep');
    const server = serve(name, '--dead-seconds', '2', '--sweep-ms', '200');
    let alpha;
    try {
        await server.next((line) => line.re === 'ready');
        alpha = simple(name, 'alpha', 1);
        const { id } = await alpha.next((line) => line.peer === 'ready');
        process.kill(alpha.child.pid, 'SIGSTOP');
        await sleep(2800);
        assert.equal((await server.request('query')).peers.some((peer) => peer.id === id), false, 'swept while stopped');
        process.kill(alpha.child.pid, 'SIGCONT');
        await sleep(1500);
        assert.equal((await server.request('query')).peers.some((peer) => peer.id === id && peer.pid === alpha.child.pid), true, 'the heartbeat thread marks it used again');
    } finally {
        if (alpha && !alpha.closed)
            process.kill(alpha.child.pid, 'SIGCONT');
        await cleanup(name, alpha, server);
    }
});

test('ipcd: a restarted server adopts the segment, keeps peers and the command count, and refuses a second live server', needsSimpleIpc, async () => {
    const name = segmentName('adopt');
    let first = serve(name);
    let beta;
    let second;
    let third;
    try {
        await first.next((line) => line.re === 'ready');
        beta = simple(name, 'beta', 2);
        const { id } = await beta.next((line) => line.peer === 'ready');
        await alive(first, id);
        await first.request(`send ${id} ${hexOf('one')}`, 'send');
        await first.request(`send ${id} ${hexOf('two')}`, 'send');
        const rival = serve(name);
        const refused = await rival.next((line) => line.re === 'ready');
        assert.equal(refused.ok, false);
        assert.match(refused.error, /managed by catpanel-ipcd pid \d+/);
        assert.equal((await rival.exited).code, 1);
        await first.close();
        assert.ok(fs.existsSync(segmentPath(name)), 'stdin EOF keeps the segment');

        second = serve(name);
        const adopted = await second.next((line) => line.re === 'ready');
        assert.equal(adopted.created, false);
        assert.equal(adopted.command_count, 2);
        await second.next((line) => line.event === 'slot_claimed' && line.slot === 0);
        const query = await second.request('query');
        assert.ok(query.peers.some((peer) => peer.id === id && peer.pid === beta.child.pid));
        await second.request(`send ${id} ${hexOf('three')}`, 'send');
        await commandFor(beta, 'three');

        await second.close('SIGKILL');
        third = serve(name);
        const afterCrash = await third.next((line) => line.re === 'ready', 8000);
        assert.equal(afterCrash.created, false);
        await third.next((line) => line.event === 'slot_claimed' && line.slot === 0, 8000);
        const kept = await third.request('exit unlink', 'exit');
        assert.deepEqual({ ...kept }, { re: 'exit', ok: true, unlinked: false, live_peers: 1 });
        assert.ok(fs.existsSync(segmentPath(name)), 'not unlinked while a peer is live');
    } finally {
        first = null;
        await cleanup(name, beta, second, third);
    }
});

test('ipcd: refuses segments that are symlinks, the wrong size, hard linked, or badly named', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-ipcd-'));
    const target = path.join(dir, 'target');
    fs.writeFileSync(target, 'x');
    const run = (name) => spawnSync(IPCD, ['serve', name], { encoding: 'utf8', input: '', timeout: 10000 });
    const symlink = segmentName('symlink');
    const small = segmentName('small');
    const linked = segmentName('linked');
    try {
        fs.symlinkSync(target, segmentPath(symlink));
        let result = run(symlink);
        assert.equal(result.status, 1);
        assert.match(JSON.parse(result.stdout).error, /is a symlink/);
        fs.writeFileSync(segmentPath(small), 'tiny', { mode: 0o600 });
        result = run(small);
        assert.match(JSON.parse(result.stdout).error, /has 4 bytes, not 2203264/);
        fs.writeFileSync(segmentPath(linked), Buffer.alloc(2203264), { mode: 0o600 });
        fs.linkSync(segmentPath(linked), path.join('/dev/shm', `${linked}_second`));
        result = run(linked);
        assert.match(JSON.parse(result.stdout).error, /2 hard links/);
        for (const bad of ['../etc', '.hidden', 'a/b', 'x'.repeat(101), ''])
            assert.equal(spawnSync(IPCD, ['serve', bad], { encoding: 'utf8', input: '' }).status, 2, bad);
        assert.equal(fs.readFileSync(target, 'utf8'), 'x');
    } finally {
        for (const name of [symlink, small, linked, `${linked}_second`])
            removeSegment(name);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('ipcd: one-shot query and send attach as a ghost; the native peer mode behaves like a client', async () => {
    const name = segmentName('ghost');
    const server = serve(name);
    let native;
    try {
        await server.next((line) => line.re === 'ready');
        native = new Lines(IPCD, ['peer', name, '--persona', 'native peer', '--friendid', '4242']);
        const { id } = await native.next((line) => line.peer === 'ready');
        assert.equal(id, 1);
        const query = JSON.parse(execFileSync(IPCD, ['query', name], { encoding: 'utf8' }));
        const peer = query.peers.find((entry) => entry.id === id);
        assert.equal(textOf(peer.name), 'native peer');
        assert.equal(peer.friendid, 4242);
        const sent = JSON.parse(execFileSync(IPCD, ['send', name, String(id), hexOf('ghost hello')], { encoding: 'utf8' }));
        assert.equal(sent.ok, true);
        await commandFor(native, 'ghost hello');
        const peerCount = (await server.request('status')).peer_count;
        assert.equal(peerCount <= 2, true, 'the ghost took no slot');
        const missing = spawnSync(IPCD, ['query', segmentName('missing')], { encoding: 'utf8' });
        assert.equal(missing.status, 1);
        assert.match(JSON.parse(missing.stdout).error, /No such file/);
        const forced = await server.request('exit unlink force', 'exit');
        assert.deepEqual({ ...forced }, { re: 'exit', ok: true, unlinked: true, live_peers: 1 }, 'a clean daemon stop removes the segment even with a stale slot left');
        assert.equal(fs.existsSync(segmentPath(name)), false);
    } finally {
        await cleanup(name, native, server);
    }
});
