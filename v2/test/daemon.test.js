import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runDaemon, runtimeFiles } from '../lib/daemon.js';
import { buildIpcd } from './helpers/ipc.js';

buildIpcd();
import { createDryRunEnvironment } from '../lib/dryrun.js';
import { validateConfig } from '../lib/config.js';

async function call(info, method, route, token) {
    const response = await fetch(new URL(route, info.url), { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: response.status, body: await response.json() };
}

async function poll(predicate, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await predicate();
        if (value)
            return value;
        await sleep(100);
    }
    throw new Error('timed out');
}

test('daemon: /api/health is open on localhost, everything else needs the token, bots run and stop over the API', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-daemon-'));
    const environment = createDryRunEnvironment(baseDir, { botIds: [1] });
    const config = validateConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } });
    const daemon = await runDaemon({ config, mode: 'dry', extraEnv: environment.env });
    const files = runtimeFiles(config);
    const token = fs.readFileSync(files.token, 'utf8').trim();
    assert.equal(fs.statSync(files.token).mode & 0o777, 0o600);
    assert.equal(daemon.info.bind, '127.0.0.1');
    assert.match(daemon.info.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const health = await call(daemon.info, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.mode, 'dry');
    assert.equal((await call(daemon.info, 'GET', '/api/state')).status, 401);
    assert.equal((await call(daemon.info, 'GET', '/api/state', 'wrong')).status, 401);
    assert.equal((await call(daemon.info, 'POST', '/api/health')).status, 405);
    assert.equal((await call(daemon.info, 'GET', '/nope')).status, 404);
    assert.equal((await call(daemon.info, 'POST', '/api/bot/b999/restart', token)).status, 400);

    const started = await call(daemon.info, 'POST', '/api/bot/b1/restart', token);
    assert.equal(started.status, 202);
    await poll(async () => (await call(daemon.info, 'GET', '/api/state', token)).body.bots.find((bot) => bot.state === 'running'), 30000);
    const list = await call(daemon.info, 'GET', '/api/list', token);
    assert.equal(list.body[0].bot, 'b1');
    assert.equal((await call(daemon.info, 'POST', '/api/bot/1/terminate', token)).status, 202);
    await poll(async () => (await call(daemon.info, 'GET', '/api/state', token)).body.bots.find((bot) => bot.state === 'idle'), 30000);

    assert.equal((await call(daemon.info, 'POST', '/api/shutdown', token)).status, 202);
    await daemon.done;
    for (const file of [files.pid, files.info, files.token])
        assert.ok(!fs.existsSync(file), `${path.basename(file)} removed`);
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('daemon in real mode refuses bot launches until bots.real_launch is enabled', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-daemon-'));
    const config = validateConfig({ paths: { state_dir: baseDir }, web: { port: 0 }, bots: { autostart: [1] } });
    const daemon = await runDaemon({ config, mode: 'real' });
    const token = fs.readFileSync(runtimeFiles(config).token, 'utf8').trim();
    const refused = await call(daemon.info, 'POST', '/api/bot/b1/restart', token);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /real launches are disabled/);
    assert.equal((await call(daemon.info, 'GET', '/api/health')).body.bots.total, 0, 'autostart skipped');
    await daemon.shutdown('test');
    fs.rmSync(baseDir, { recursive: true, force: true });
});

test('a second daemon on the same runtime dir refuses to start', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-daemon-'));
    const config = validateConfig({ paths: { state_dir: baseDir }, web: { port: 0 } });
    const files = runtimeFiles(config);
    fs.mkdirSync(files.dir, { recursive: true });
    fs.writeFileSync(files.pid, `${process.ppid}\n`);
    await assert.rejects(runDaemon({ config, mode: 'real' }), /already running/);
    fs.rmSync(baseDir, { recursive: true, force: true });
});
