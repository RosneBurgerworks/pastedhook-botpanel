import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    AuthState, LoginLimiter, SessionStore, allowedHosts, csrfToken, expiredSessionCookie, hashPassword, normalizeHost,
    parseCookies, passwordProblem, readAuthFile, revokeAllSessions, sameOrigin, sessionCookie, setPassword, tokensEqual, verifyPassword
} from '../lib/auth.js';

const FAST = { N: 1024, r: 8, p: 1, keylen: 32 };

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-auth-'));
}

function clock(start = 1_000_000) {
    const state = { now: start };
    return { now: () => state.now, advance: (ms) => { state.now += ms; } };
}

test('auth: scrypt hash verifies only the right password and keeps no plaintext', async () => {
    const record = await hashPassword('correct horse battery', FAST);
    assert.equal(record.algorithm, 'scrypt');
    assert.equal(JSON.stringify(record).includes('correct horse'), false);
    assert.equal(await verifyPassword(record, 'correct horse battery'), true);
    assert.equal(await verifyPassword(record, 'correct horse batterY'), false);
    assert.equal(await verifyPassword(record, ''), false);
    assert.equal(await verifyPassword(record, null), false);
    const again = await hashPassword('correct horse battery', FAST);
    assert.notEqual(again.salt, record.salt);
    assert.notEqual(again.hash, record.hash);
    assert.equal(await verifyPassword({ ...record, hash: again.hash }, 'correct horse battery'), false);
    assert.equal(await verifyPassword({ ...record, N: 1000 }, 'correct horse battery'), false);
    assert.equal(await verifyPassword({ ...record, algorithm: 'md5' }, 'correct horse battery'), false);
    assert.equal(await verifyPassword(null, 'x'), false);
    const defaults = await hashPassword('another long password');
    assert.equal(defaults.N, 32768);
    assert.equal(await verifyPassword(defaults, 'another long password'), true);
});

test('auth: password rules', () => {
    assert.match(passwordProblem('short'), /at least 8/);
    assert.match(passwordProblem('x'.repeat(1025)), /at most 1024 bytes/);
    assert.match(passwordProblem('has\nnewline'), /line breaks/);
    assert.match(passwordProblem(12345678), /string/);
    assert.equal(passwordProblem('eight ch'), null);
    assert.equal(passwordProblem('ąęśćżźół'), null);
});

test('auth: auth file is written 0600, bumps the generation, and refuses a file others can write', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'conf', 'auth.json');
    assert.deepEqual(readAuthFile(file), { password: null, generation: 0, updated_at: null });
    assert.equal(await setPassword(file, 'first password', FAST), 1);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8').includes('first password'), false);
    const first = readAuthFile(file);
    assert.equal(first.generation, 1);
    assert.equal(await verifyPassword(first.password, 'first password'), true);
    assert.equal(revokeAllSessions(file), 2);
    assert.equal(await verifyPassword(readAuthFile(file).password, 'first password'), true);
    assert.equal(await setPassword(file, 'second password', FAST), 3);
    assert.equal(await verifyPassword(readAuthFile(file).password, 'first password'), false);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['auth.json']);
    fs.chmodSync(file, 0o666);
    assert.throws(() => readAuthFile(file), /writable by group or others/);
    fs.chmodSync(file, 0o600);
    const state = new AuthState(file);
    assert.equal(state.current().generation, 3);
    revokeAllSessions(file);
    assert.equal(state.current().generation, 4);
    fs.rmSync(file);
    assert.equal(state.current().generation, 0);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('auth: sessions expire when idle or old, die with the generation, persist only digests, and survive a reload', () => {
    const dir = tempDir();
    const file = path.join(dir, 'sessions.json');
    const time = clock();
    let generation = 1;
    const options = { file, idleMs: 60000, maxMs: 300000, generation: () => generation, now: time.now, touchSaveMs: 0 };
    const store = new SessionStore(options);
    const session = store.create({ address: '127.0.0.1' });
    assert.match(session.id, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(session.csrf, csrfToken(session.id));
    assert.notEqual(csrfToken(session.id), csrfToken(store.create().id));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const saved = fs.readFileSync(file, 'utf8');
    assert.equal(saved.includes(session.id), false);
    assert.equal(saved.includes(session.csrf), false);

    time.advance(50000);
    assert.ok(store.lookup(session.id));
    const reloaded = new SessionStore(options);
    time.advance(50000);
    assert.ok(reloaded.lookup(session.id), 'a used session outlives the idle timeout and a reload');
    time.advance(60001);
    assert.equal(reloaded.lookup(session.id), null, 'idle timeout');

    const old = reloaded.create();
    for (let i = 0; i < 6; ++i) {
        time.advance(50000);
        if (i < 5)
            assert.ok(reloaded.lookup(old.id));
    }
    assert.equal(reloaded.lookup(old.id), null, 'absolute lifetime');

    const live = reloaded.create();
    generation = 2;
    assert.equal(reloaded.lookup(live.id), null, 'password change or logout-all');
    generation = 1;
    assert.equal(reloaded.lookup(live.id), null);

    const gone = reloaded.create();
    assert.equal(reloaded.delete(gone.id), true);
    assert.equal(reloaded.lookup(gone.id), null);
    assert.equal(reloaded.lookup('not-a-session'), null);
    assert.equal(reloaded.lookup('A'.repeat(43)), null);

    const small = new SessionStore({ ...options, file: path.join(dir, 'small.json'), limit: 3 });
    const ids = [0, 1, 2, 3].map(() => { time.advance(1); return small.create().id; });
    assert.equal(small.lookup(ids[0]), null, 'the oldest session is dropped at the limit');
    assert.ok(small.lookup(ids[3]));
    assert.equal(small.count(), 3);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('auth: a sessions file others can write is ignored', () => {
    const dir = tempDir();
    const file = path.join(dir, 'sessions.json');
    fs.writeFileSync(file, JSON.stringify({ sessions: {} }), { mode: 0o666 });
    fs.chmodSync(file, 0o666);
    const store = new SessionStore({ file, idleMs: 1000, maxMs: 1000 });
    assert.match(store.loadError, /writable by group or others/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('auth: login limiter blocks an address after the limit, the total after three times it, and slides', () => {
    const time = clock();
    const limiter = new LoginLimiter({ perAddress: 3, now: time.now });
    for (let i = 0; i < 3; ++i) {
        assert.equal(limiter.retryAfter('10.0.0.1'), 0);
        limiter.fail('10.0.0.1');
        time.advance(1000);
    }
    assert.equal(limiter.retryAfter('10.0.0.1'), 57);
    assert.equal(limiter.retryAfter('10.0.0.2'), 0);
    time.advance(57000);
    assert.equal(limiter.retryAfter('10.0.0.1'), 0);
    limiter.succeed('10.0.0.1');
    for (let i = 0; i < 9; ++i)
        limiter.fail(`10.1.0.${i % 3}`);
    assert.ok(limiter.retryAfter('10.9.9.9') > 0, 'total limit');
    time.advance(60001);
    assert.equal(limiter.retryAfter('10.9.9.9'), 0);
});

test('auth: cookies are HttpOnly, SameSite=Strict, Path=/ and Secure on request; parsing takes the first value', () => {
    const cookie = sessionCookie('abc', { maxAgeSeconds: 60 });
    assert.equal(cookie, 'catpanel_session=abc; Path=/; HttpOnly; SameSite=Strict; Max-Age=60');
    assert.match(sessionCookie('abc', { maxAgeSeconds: 60, secure: true }), /; Secure$/);
    assert.match(expiredSessionCookie(), /Max-Age=0/);
    const parsed = parseCookies('a=1; catpanel_session="xyz"; catpanel_session=second; broken; =x');
    assert.equal(parsed.get('catpanel_session'), 'xyz');
    assert.equal(parsed.get('a'), '1');
    assert.equal(parsed.size, 2);
    assert.equal(parseCookies(undefined).size, 0);
});

test('auth: Host allow list and same-origin check', () => {
    const hosts = allowedHosts({ bind: '127.0.0.1', port: 7656, extra: ['panel.lan', '192.168.1.5:8000', '[fd00::5]'] });
    for (const host of ['127.0.0.1:7656', 'localhost:7656', '[::1]:7656', 'panel.lan:7656', '192.168.1.5:8000', '[fd00::5]:7656'])
        assert.ok(hosts.has(host), host);
    for (const host of ['evil.example:7656', '127.0.0.1:7655', 'panel.lan:80', '192.168.1.5:7656'])
        assert.equal(hosts.has(normalizeHost(host)), false, host);
    assert.equal(normalizeHost('LOCALHOST:7656'), 'localhost:7656');
    assert.equal(normalizeHost('localhost'), 'localhost:80');
    assert.equal(normalizeHost('a b'), null);
    assert.equal(normalizeHost(''), null);
    assert.ok(allowedHosts({ bind: '0.0.0.0', port: 1, extra: [] }).has('localhost:1'));
    assert.equal(allowedHosts({ bind: '0.0.0.0', port: 1, extra: [] }).has('0.0.0.0:1'), false);
    assert.ok(allowedHosts({ bind: '::1', port: 9, extra: [] }).has('[::1]:9'));

    assert.equal(sameOrigin({ host: '127.0.0.1:7656', origin: 'http://127.0.0.1:7656' }), true);
    assert.equal(sameOrigin({ host: '127.0.0.1:7656', referer: 'http://127.0.0.1:7656/x?y' }), true);
    assert.equal(sameOrigin({ host: '127.0.0.1:7656', origin: 'http://localhost:7656' }), false);
    assert.equal(sameOrigin({ host: '127.0.0.1:7656', origin: 'http://evil.example' }), false);
    assert.equal(sameOrigin({ host: '127.0.0.1:7656', origin: 'null' }), false);
    assert.equal(sameOrigin({ host: '127.0.0.1:7656' }), false);
    assert.equal(sameOrigin({ host: '127.0.0.1:7656', origin: 'file://' }), false);
    assert.equal(sameOrigin({ host: 'localhost', origin: 'http://localhost' }), true);

    assert.equal(tokensEqual('abc', 'abc'), true);
    assert.equal(tokensEqual('abc', 'abd'), false);
    assert.equal(tokensEqual(undefined, 'abc'), false);
});
