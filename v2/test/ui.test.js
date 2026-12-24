import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WEB_FILES } from '../lib/daemon.js';
import { revokeAllSessions } from '../lib/auth.js';
import { login, request, startDaemon, stopDaemon } from './helpers/http.js';
import { V2, buildIpcd } from './helpers/ipc.js';

buildIpcd();

function raw(info, route) {
    return new Promise((resolve, reject) => {
        const url = new URL(info.url);
        http.get({ host: url.hostname, port: url.port, path: route, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
    });
}

function events(info, cookie) {
    const url = new URL(info.url);
    const received = [];
    let buffer = '';
    let ended = false;
    const waiters = [];
    const req = http.get({ host: url.hostname, port: url.port, path: '/api/events', headers: cookie ? { cookie } : {}, agent: false });
    const ready = new Promise((resolve, reject) => {
        req.on('response', (res) => {
            resolve(res);
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                buffer += chunk;
                let end;
                while ((end = buffer.indexOf('\n\n')) >= 0) {
                    const block = buffer.slice(0, end);
                    buffer = buffer.slice(end + 2);
                    const event = /^event: (.*)$/m.exec(block)?.[1];
                    const data = /^data: (.*)$/m.exec(block)?.[1];
                    received.push({ event, data: data ? JSON.parse(data) : null });
                }
                waiters.splice(0).forEach((wake) => wake());
            });
            res.on('end', () => {
                ended = true;
                waiters.splice(0).forEach((wake) => wake());
            });
        });
        req.on('error', reject);
    });
    const next = async (name, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const index = received.findIndex((entry) => entry.event === name);
            if (index >= 0)
                return received.splice(index, 1)[0];
            if (ended)
                break;
            await Promise.race([new Promise((resolve) => waiters.push(resolve)), sleep(100)]);
        }
        throw new Error(`no ${name} event`);
    };
    return { ready, next, close: () => req.destroy(), get ended() { return ended; } };
}

test('ui: the daemon serves exactly the UI files, with the CSP and the right types, to anyone', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-ui-'));
    const context = await startDaemon(baseDir);
    try {
        const index = await raw(context.info, '/');
        assert.equal(index.status, 200);
        assert.equal(index.headers['content-type'], 'text/html; charset=utf-8');
        assert.match(index.headers['content-security-policy'], /script-src 'self'/);
        assert.equal(index.headers['x-frame-options'], 'DENY');
        assert.match(index.text, /<script type="module" src="\/app\.js"><\/script>/);
        assert.equal((await raw(context.info, '/index.html')).text, index.text);
        const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
        for (const file of WEB_FILES) {
            const response = await raw(context.info, `/${file}`);
            assert.equal(response.status, 200, file);
            assert.equal(response.headers['content-type'], `${types[path.extname(file)]}; charset=utf-8`, file);
            assert.equal(response.text, fs.readFileSync(path.join(V2, 'web', file), 'utf8'), file);
            for (const [, imported] of response.text.matchAll(/from '\.\/([^']+)'/g))
                assert.ok(WEB_FILES.includes(imported), `${file} imports ${imported}, which is served`);
        }
        assert.deepEqual(fs.readdirSync(path.join(V2, 'web')).sort(), [...WEB_FILES].sort(), 'every file in web/ is served and nothing else');
        for (const route of ['/lib/auth.js', '/../lib/auth.js', '/%2e%2e/lib/auth.js', '/web/app.js', '/index.htm', '/app.js/', '/test/web.test.js', '/package.json'])
            assert.equal((await raw(context.info, route)).status, 404, route);
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('ui: live state over Server-Sent Events needs a session and ends when the session does', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-ui-'));
    const context = await startDaemon(baseDir);
    try {
        const anonymous = events(context.info);
        assert.equal((await anonymous.ready).statusCode, 401);
        anonymous.close();
        const { cookie } = await login(context);
        const stream = events(context.info, cookie);
        const response = await stream.ready;
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['content-type'], 'text/event-stream; charset=utf-8');
        const first = await stream.next('state');
        assert.equal(first.data.daemon.mode, 'dry');
        assert.ok(Array.isArray(first.data.bots));
        assert.equal(first.data.ipc.state, 'ready');
        await stream.next('state', 2500);
        revokeAllSessions(context.config.web.auth_file);
        const end = await stream.next('end', 3000);
        assert.equal(end.data.reason, 'session ended');
        await sleep(100);
        assert.equal(stream.ended, true);
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('ui: the log tail, and the typed confirmations that stop_all and exec_all require', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-ui-'));
    const context = await startDaemon(baseDir);
    const bearer = { authorization: `Bearer ${context.token}` };
    try {
        assert.equal((await request(context.info, { method: 'POST', route: '/api/bot/b1/restart', headers: bearer })).status, 202);
        let running = null;
        for (let tries = 0; tries < 150 && !running; ++tries) {
            const state = await request(context.info, { route: '/api/state', headers: bearer });
            running = state.body.bots.find((bot) => bot.state === 'running' && bot.ipc) ?? null;
            if (!running)
                await sleep(200);
        }
        assert.ok(running, 'b1 runs with an IPC peer');
        const tail = await request(context.info, { route: '/api/bot/b1/log?lines=5', headers: bearer });
        assert.equal(tail.body.bot, 'b1');
        assert.equal(tail.body.records.length, 5);
        assert.ok(tail.body.records.every((record) => typeof record.msg === 'string'));
        const all = await request(context.info, { route: '/api/bot/1/log?lines=junk', headers: bearer });
        assert.ok(all.body.records.some((record) => record.msg === 'state game_starting -> running'));
        assert.equal((await request(context.info, { route: '/api/bot/b999/log', headers: bearer })).status, 400);
        assert.deepEqual((await request(context.info, { route: '/api/bot/b9/log', headers: bearer })).body, { bot: 'b9', records: [] });
        assert.equal((await request(context.info, { route: '/api/bot/b1/log' })).status, 401);

        const noConfirm = await request(context.info, { method: 'POST', route: '/api/ipc/exec_all', headers: bearer, body: { cmd: 'echo everyone' } });
        assert.equal(noConfirm.status, 400);
        assert.match(noConfirm.body.error, /confirm/);
        assert.equal((await request(context.info, { method: 'POST', route: '/api/ipc/exec_all', headers: bearer, body: { cmd: 'echo everyone', confirm: 'exec-all' } })).status, 200);
        assert.equal((await request(context.info, { method: 'POST', route: '/api/bots/stop_all', headers: bearer, body: {} })).status, 400);
        assert.equal((await request(context.info, { method: 'POST', route: '/api/bots/stop_all', headers: bearer, body: { confirm: 'stop all' } })).status, 400);
        const stopped = await request(context.info, { method: 'POST', route: '/api/bots/stop_all', headers: bearer, body: { confirm: 'stop-all' } });
        assert.equal(stopped.status, 202);
        assert.deepEqual(stopped.body.stopping, ['b1']);
        for (let tries = 0; tries < 100; ++tries) {
            const state = await request(context.info, { route: '/api/state', headers: bearer });
            if (state.body.bots[0].state === 'idle')
                break;
            await sleep(100);
        }
        assert.equal((await request(context.info, { route: '/api/state', headers: bearer })).body.bots[0].state, 'idle');
    } finally {
        await stopDaemon(context.daemon);
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});
