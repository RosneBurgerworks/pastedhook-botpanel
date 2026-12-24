import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runDaemon, runtimeFiles } from '../lib/daemon.js';
import { buildIpcd } from './helpers/ipc.js';

buildIpcd();
import { createDryRunEnvironment } from '../lib/dryrun.js';
import { mergeConfig, validateConfig } from '../lib/config.js';
import { revokeAllSessions, setPassword } from '../lib/auth.js';

const FAST = { N: 1024, r: 8, p: 1, keylen: 32 };
const PASSWORD = 'operator test password';

function request(info, { method = 'GET', route, headers = {}, body, host, rawBody, contentType = 'application/json' }) {
    const url = new URL(info.url);
    const payload = rawBody !== undefined ? Buffer.from(rawBody) : body === undefined ? null : Buffer.from(JSON.stringify(body));
    const all = { ...(payload ? { 'content-type': contentType, 'content-length': payload.length } : {}), ...headers };
    if (host)
        all.host = host;
    return new Promise((resolve, reject) => {
        const req = http.request({ host: url.hostname, port: url.port, method, path: route, headers: all, setHost: host !== null, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed = null;
                try {
                    parsed = JSON.parse(text);
                } catch {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload)
            req.write(payload);
        req.end();
    });
}

async function startDaemon(baseDir, overrides = {}, { password = PASSWORD } = {}) {
    const environment = createDryRunEnvironment(baseDir, { botIds: [1] });
    const config = validateConfig(mergeConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } }, overrides));
    if (password && !fs.existsSync(config.web.auth_file))
        await setPassword(config.web.auth_file, password, FAST);
    const daemon = await runDaemon({ config, mode: 'dry', extraEnv: environment.env });
    const token = fs.readFileSync(runtimeFiles(config).token, 'utf8').trim();
    return { daemon, config, token, info: daemon.info, origin: daemon.info.url };
}

async function stopDaemon(daemon) {
    await daemon.shutdown('test done');
    await daemon.done;
}

function cookieFrom(response) {
    const header = [response.headers['set-cookie'] ?? []].flat()[0] ?? '';
    return header.split(';')[0];
}

async function login(context, password = PASSWORD) {
    const response = await request(context.info, { method: 'POST', route: '/api/login', body: { password }, headers: { origin: context.origin } });
    return { response, cookie: cookieFrom(response), csrf: response.body?.csrf };
}

function filesUnder(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory())
            out.push(...filesUnder(full));
        else if (entry.isFile())
            out.push(full);
    }
    return out;
}

test('web: browser login gives a strict session cookie; state changes need same Origin and the CSRF token; logout ends it', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-web-'));
    const context = await startDaemon(baseDir);
    const { info, origin } = context;
    try {
        const anonymous = await request(info, { route: '/api/session' });
        assert.equal(anonymous.status, 200);
        assert.deepEqual({ ...anonymous.body }, { authenticated: false, kind: null, csrf: null, expires_at: null, password_set: true });
        assert.match(anonymous.headers['content-security-policy'], /default-src 'self'/);
        assert.match(anonymous.headers['content-security-policy'], /frame-ancestors 'none'/);
        assert.equal(anonymous.headers['x-content-type-options'], 'nosniff');
        assert.equal(anonymous.headers['referrer-policy'], 'no-referrer');
        assert.equal(anonymous.headers['cache-control'], 'no-store');
        assert.equal((await request(info, { route: '/api/state' })).status, 401);

        assert.equal((await request(info, { method: 'POST', route: '/api/login', body: { password: PASSWORD } })).status, 403, 'login without Origin');
        assert.equal((await request(info, { method: 'POST', route: '/api/login', body: { password: PASSWORD }, headers: { origin: 'http://evil.example' } })).status, 403);
        assert.equal((await login(context, 'wrong password!')).response.status, 401);
        assert.equal((await request(info, { method: 'POST', route: '/api/login', body: { password: 42 }, headers: { origin } })).status, 401);

        const { response, cookie, csrf } = await login(context);
        assert.equal(response.status, 200);
        const setCookie = [response.headers['set-cookie']].flat()[0];
        assert.match(setCookie, /^catpanel_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=604800$/);
        assert.match(csrf, /^[A-Za-z0-9_-]{43}$/);

        const state = await request(info, { route: '/api/state', headers: { cookie } });
        assert.equal(state.status, 200);
        assert.equal(state.body.daemon.mode, 'dry');
        const session = await request(info, { route: '/api/session', headers: { cookie } });
        assert.equal(session.body.authenticated, true);
        assert.equal(session.body.kind, 'session');
        assert.equal(session.body.csrf, csrf);

        const terminate = (headers) => request(info, { method: 'POST', route: '/api/bot/b1/terminate', headers: { cookie, ...headers } });
        assert.equal((await terminate({ origin })).status, 403, 'no CSRF token');
        assert.equal((await terminate({ origin, 'x-csrf-token': 'x'.repeat(43) })).status, 403, 'wrong CSRF token');
        assert.equal((await terminate({ 'x-csrf-token': csrf })).status, 403, 'no Origin');
        assert.equal((await terminate({ origin: 'http://evil.example', 'x-csrf-token': csrf })).status, 403, 'foreign Origin');
        assert.equal((await terminate({ origin, 'x-csrf-token': csrf })).status, 202);
        assert.equal((await terminate({ referer: `${origin}/index.html`, 'x-csrf-token': csrf })).status, 202, 'Referer when Origin is absent');
        assert.equal((await request(info, { route: '/api/bot/b1/terminate', headers: { cookie } })).status, 405, 'no state change on GET');

        const logout = await request(info, { method: 'POST', route: '/api/logout', headers: { cookie, origin, 'x-csrf-token': csrf } });
        assert.equal(logout.status, 200);
        assert.match([logout.headers['set-cookie']].flat()[0], /Max-Age=0/);
        const after = await request(info, { route: '/api/state', headers: { cookie } });
        assert.equal(after.status, 401);
        assert.match([after.headers['set-cookie']].flat()[0], /^catpanel_session=; .*Max-Age=0/);
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('web: the bearer token needs no Origin or CSRF; a wrong bearer is refused even next to a valid cookie', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-web-'));
    const context = await startDaemon(baseDir);
    const { info, token } = context;
    try {
        const { cookie } = await login(context);
        assert.equal((await request(info, { method: 'POST', route: '/api/bot/b1/terminate', headers: { authorization: `Bearer ${token}` } })).status, 202);
        assert.equal((await request(info, { route: '/api/state', headers: { authorization: 'Bearer nope', cookie } })).status, 401);
        assert.equal((await request(info, { route: '/api/state', headers: { authorization: `Basic ${token}` } })).status, 401);
        assert.equal((await request(info, { route: `/api/state?key=${token}` })).status, 401, 'no ?key= URLs');
        assert.equal((await request(info, { route: '/api/state', headers: { 'x-api-key': token } })).status, 401);
        const session = await request(info, { route: '/api/session', headers: { authorization: `Bearer ${token}` } });
        assert.equal(session.body.kind, 'bearer');
        assert.equal(session.body.csrf, null);
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('web: unknown Host names get 421 (DNS rebinding); web.allowed_hosts adds names', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-web-'));
    const context = await startDaemon(baseDir, { web: { allowed_hosts: ['panel.lan'] } });
    const { info } = context;
    const port = new URL(info.url).port;
    try {
        assert.equal((await request(info, { route: '/api/health' })).status, 200);
        assert.equal((await request(info, { route: '/api/health', host: `localhost:${port}` })).status, 200);
        assert.equal((await request(info, { route: '/api/health', host: `panel.lan:${port}` })).status, 200);
        const evil = await request(info, { route: '/api/health', host: `evil.example:${port}` });
        assert.equal(evil.status, 421);
        assert.match(evil.body.error, /web\.allowed_hosts/);
        assert.equal((await request(info, { route: '/api/health', host: 'localhost:1' })).status, 421);
        assert.equal((await request(info, { route: '/api/health', host: null })).status, 400, 'node:http refuses HTTP/1.1 without Host');
        assert.equal((await request(info, { method: 'POST', route: '/api/login', host: `evil.example:${port}`, body: { password: PASSWORD }, headers: { origin: `http://evil.example:${port}` } })).status, 421);
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('web: failed logins are rate limited with Retry-After, even for the right password', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-web-'));
    const context = await startDaemon(baseDir, { web: { login_attempts_per_minute: 3 } });
    try {
        for (let i = 0; i < 3; ++i)
            assert.equal((await login(context, `wrong password ${i}`)).response.status, 401);
        const blocked = await login(context);
        assert.equal(blocked.response.status, 429);
        assert.ok(Number(blocked.response.headers['retry-after']) >= 1);
        assert.equal(blocked.cookie, '');
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('web: sessions survive a daemon restart and end on a password change or logout-all', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-web-'));
    let context = await startDaemon(baseDir);
    try {
        const { cookie } = await login(context);
        await stopDaemon(context.daemon);
        context = await startDaemon(baseDir);
        assert.equal((await request(context.info, { route: '/api/state', headers: { cookie } })).status, 200, 'after restart');
        revokeAllSessions(context.config.web.auth_file);
        assert.equal((await request(context.info, { route: '/api/state', headers: { cookie } })).status, 401, 'after logout-all');
        const second = await login(context);
        assert.equal((await request(context.info, { route: '/api/state', headers: { cookie: second.cookie } })).status, 200);
        await setPassword(context.config.web.auth_file, 'a brand new password', FAST);
        assert.equal((await request(context.info, { route: '/api/state', headers: { cookie: second.cookie } })).status, 401, 'after password change');
        assert.equal((await login(context)).response.status, 401, 'old password');
        assert.equal((await login(context, 'a brand new password')).response.status, 200);
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('web: no password set means browser login is refused with a hint; bodies are checked', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-web-'));
    const context = await startDaemon(baseDir, {}, { password: null });
    const { info, origin, token } = context;
    const bearer = { authorization: `Bearer ${token}` };
    try {
        const refused = await login(context);
        assert.equal(refused.response.status, 503);
        assert.match(refused.response.body.error, /catpanel auth set-password/);
        assert.equal((await request(info, { route: '/api/session' })).body.password_set, false);
        assert.equal((await request(info, { method: 'POST', route: '/api/login', rawBody: 'password=x', contentType: 'application/x-www-form-urlencoded', headers: { origin } })).status, 415);
        assert.equal((await request(info, { method: 'POST', route: '/api/shutdown', rawBody: '{nope', headers: bearer })).status, 400);
        assert.equal((await request(info, { method: 'POST', route: '/api/shutdown', rawBody: '[1]', headers: bearer })).status, 400);
        assert.equal((await request(info, { method: 'POST', route: '/api/shutdown', rawBody: 'x'.repeat(70000), headers: bearer })).status, 413);
        assert.equal((await request(info, { method: 'DELETE', route: '/api/state', headers: bearer })).status, 405);
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('web: no password, cookie, CSRF token or bearer token ends up in any file the daemon writes', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-web-'));
    const context = await startDaemon(baseDir);
    let secrets;
    try {
        await login(context, 'wrong password attempt');
        const { cookie, csrf } = await login(context);
        await request(context.info, { method: 'POST', route: '/api/logout', headers: { cookie, origin: context.origin, 'x-csrf-token': csrf } });
        secrets = [PASSWORD, 'wrong password attempt', cookie.split('=')[1], csrf, context.token];
    } finally {
        await stopDaemon(context.daemon);
    }
    const logText = filesUnder(context.config.paths.logs_dir).map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    assert.match(logText, /login failed/);
    assert.match(logText, /"msg":"login"/);
    for (const file of filesUnder(baseDir)) {
        const text = fs.readFileSync(file, 'latin1');
        for (const secret of secrets)
            assert.equal(text.includes(secret), false, `${path.relative(baseDir, file)} contains a secret`);
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
});
