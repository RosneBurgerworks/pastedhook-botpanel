import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applySettings, coerceSetting, describeSettings, RUNTIME_SETTINGS } from '../lib/settings.js';
import { SCHEMA, readConfigFile, validateConfig } from '../lib/config.js';
import { runDaemon, runtimeFiles } from '../lib/daemon.js';
import { createDryRunEnvironment } from '../lib/dryrun.js';
import { changedSettings, settingInputValue, settingText } from '../web/view.js';
import { buildIpcd } from './helpers/ipc.js';

buildIpcd();

test('settings: every runtime setting is a schema key, values are validated, and only changed keys are reported', () => {
    const keys = new Set(SCHEMA.map((entry) => entry.key));
    for (const setting of RUNTIME_SETTINGS)
        assert.ok(keys.has(setting.key), setting.key);
    const config = validateConfig({});
    const listed = describeSettings(config);
    assert.equal(listed.find((setting) => setting.key === 'steam.login_timeout_seconds').value, 60);
    assert.equal(listed.find((setting) => setting.key === 'ipc.restart_unresponsive').type, 'boolean');
    const result = applySettings(config, { 'scheduler.max_starting': 5, 'ipc.restart_unresponsive': true });
    assert.deepEqual(result.changed, ['scheduler.max_starting']);
    assert.deepEqual(result.patch, { scheduler: { max_starting: 5 }, ipc: { restart_unresponsive: true } });
    assert.equal(result.config.scheduler.max_starting, 5);
    assert.ok(Object.isFrozen(result.config.scheduler));
    assert.equal(result.config.paths.state_dir, config.paths.state_dir);
    assert.equal(config.scheduler.max_starting, 3);
    assert.match(applySettings(config, { 'scheduler.max_starting': 0 }).error, /scheduler\.max_starting: must be >= 1/);
    assert.match(applySettings(config, { 'web.port': 1 }).error, /web\.port cannot be changed while the panel runs/);
    assert.match(applySettings(config, {}).error, /give one or more settings/);
    assert.match(applySettings(config, null).error, /give one or more settings/);
    assert.equal(coerceSetting('ipc.restart_unresponsive', 'off'), false);
    assert.equal(coerceSetting('steam.login_timeout_seconds', ' 90 '), 90);
    assert.deepEqual(coerceSetting('restart.delays_seconds', '5, 15 45'), [5, 15, 45]);
    assert.equal(coerceSetting('steam.login_timeout_seconds', 'soon'), 'soon');
});

test('settings: the UI parses its inputs and sends only what changed', () => {
    const delays = { key: 'restart.delays_seconds', label: 'Backoff', type: 'integer[]', value: [10, 30, 90] };
    const starting = { key: 'scheduler.max_starting', label: 'Max', type: 'integer', value: 3 };
    assert.equal(settingText(delays), '10, 30, 90');
    assert.deepEqual(settingInputValue(delays, '10,30 , 90'), { value: [10, 30, 90] });
    assert.match(settingInputValue(delays, '10, x').error, /Backoff: give whole numbers/);
    assert.match(settingInputValue(starting, '-1').error, /Max: give a whole number/);
    assert.deepEqual(settingInputValue({ type: 'boolean' }, true), { value: true });
    assert.deepEqual(changedSettings([delays, starting], { 'restart.delays_seconds': [10, 30, 90], 'scheduler.max_starting': 4 }), { 'scheduler.max_starting': 4 });
});

async function send(info, method, route, token, body) {
    const response = await fetch(new URL(route, info.url), { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
}

test('daemon: /api/settings changes a running panel at once and saves to the config file', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-settings-'));
    const environment = createDryRunEnvironment(baseDir, { botIds: [1] });
    const configFile = path.join(baseDir, 'config.json');
    fs.writeFileSync(configFile, `${JSON.stringify({ web: { port: 0 } })}\n`);
    const config = validateConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } });
    const daemon = await runDaemon({ config, mode: 'real', configFile, extraEnv: environment.env });
    const token = fs.readFileSync(runtimeFiles(config).token, 'utf8').trim();
    try {
        const listed = await send(daemon.info, 'GET', '/api/settings', token);
        assert.equal(listed.status, 200);
        assert.equal(listed.body.saved_to, configFile);
        assert.equal(listed.body.settings.length, RUNTIME_SETTINGS.length);
        const bot = daemon.system.runner(1);
        const changed = await send(daemon.info, 'POST', '/api/settings', token, { settings: { 'scheduler.max_starting': 6, 'ipc.restart_unresponsive': false, 'restart.max_failures': 8 } });
        assert.equal(changed.status, 200);
        assert.deepEqual(changed.body.changed, ['scheduler.max_starting', 'ipc.restart_unresponsive']);
        assert.equal(daemon.system.config.scheduler.max_starting, 6);
        assert.equal(daemon.system.scheduler.maxStarting, 6);
        assert.equal(bot.config.ipc.restart_unresponsive, false);
        assert.equal(daemon.system.runner(2).config.scheduler.max_starting, 6, 'runners made later get the new settings');
        assert.deepEqual(readConfigFile(configFile), { web: { port: 0 }, scheduler: { max_starting: 6 }, ipc: { restart_unresponsive: false }, restart: { max_failures: 8 } });
        const bad = await send(daemon.info, 'POST', '/api/settings', token, { settings: { 'scheduler.max_starting': 'many' } });
        assert.equal(bad.status, 400);
        assert.match(bad.body.error, /scheduler\.max_starting: must be an integer/);
        assert.equal((await send(daemon.info, 'POST', '/api/settings', token, { settings: { 'paths.state_dir': '/tmp' } })).status, 400);
        assert.equal(daemon.system.config.scheduler.max_starting, 6);
    } finally {
        await send(daemon.info, 'POST', '/api/shutdown', token, {});
        await daemon.done;
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});
