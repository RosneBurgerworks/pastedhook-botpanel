import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { SCHEMA, LEGACY_ENV, validateConfig, loadConfig, ConfigError, getPath, defaultsObject, describeSchema, describeLegacy, describeConfigMarkdown, schemaEntry } from '../lib/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const v2 = path.resolve(here, '..');
const repo = path.resolve(v2, '..');
const legacySources = {
    'bot.js': path.join(repo, 'catbot-ipc-web-panel-main/forever/bot.js'),
    start: path.join(repo, 'start')
};
const haveLegacy = Object.values(legacySources).every((file) => fs.existsSync(file));

function legacyNames(file) {
    return new Set(fs.readFileSync(file, 'utf8').match(/\bCAT_[A-Z0-9_]+/g));
}

test('every schema key has a type, a default and a description', () => {
    const keys = new Set();
    for (const entry of SCHEMA) {
        assert.ok(!keys.has(entry.key), `duplicate key ${entry.key}`);
        keys.add(entry.key);
        assert.match(entry.key, /^[a-z_]+(\.[a-z0-9_]+)+$/);
        assert.ok(entry.doc && entry.doc.length >= 12, `${entry.key} has a description`);
        assert.ok('default' in entry, `${entry.key} has a default`);
        if (entry.default === null)
            assert.ok(entry.nullable, `${entry.key} default null must be nullable`);
    }
});

test('defaults validate and derived values follow the old panel', () => {
    const config = validateConfig({}, { home: '/home/catuser' });
    assert.equal(config.paths.state_dir, '/home/catuser/.local/state/catpanel');
    assert.equal(config.paths.runtime_dir, '/home/catuser/.local/state/catpanel/run');
    assert.equal(config.display.pid_dir, '/home/catuser/.local/state/catpanel/run/xvfb');
    assert.equal(config.display.screen, '640x480x24');
    assert.equal(config.game.window_options, '-gl -silent -sw -w 640 -h 480');
    assert.match(config.steam.window_options, /^-noreactlogin -silent .* -single_core$/);
    assert.equal(config.web.bind, '127.0.0.1');
    assert.equal(config.network.isolate, true);
    assert.equal(config.display.mode, 'per_bot');
    assert.equal(config.display.per_bot.base, 100);
    assert.equal(config.bots.real_launch, false);
    assert.ok(Object.isFrozen(config.game));
    const visible = validateConfig({ display: { visible: true, mode: 'shared' }, game: { textmode: false } });
    assert.equal(visible.game.window_options, '-gl -sw -w 1280 -h 720');
    assert.equal(visible.steam.window_options, '');
    assert.equal(visible.display.screen, '1x1x24');
});

test('validation reports every problem with its key', () => {
    let caught;
    try {
        validateConfig({ game: { fps_max: -1, nope: true }, display: { mode: 'weird', max_clients: 100 }, web: { port: '7655' }, bots: { autostart: [0] }, top: 1 });
    } catch (error) {
        caught = error;
    }
    assert.ok(caught instanceof ConfigError);
    const text = caught.problems.join('\n');
    for (const fragment of ['game.nope: unknown key', 'top: unknown key', 'game.fps_max: must be >= 0', 'display.mode: must be one of', 'display.max_clients: must be one of 64, 128, 256, 512', 'web.port: must be an integer', 'bots.autostart: must be a list of integers between 1 and 200'])
        assert.ok(text.includes(fragment), `${fragment} in\n${text}`);
    assert.throws(() => validateConfig({ display: { visible: true } }), /display.visible: needs display.mode "shared"/);
    assert.throws(() => validateConfig({ game: { port_base: 64000 } }), /bot 200 would need port/);
    assert.throws(() => validateConfig([]), /top level must be a JSON object/);
});

test('loadConfig reads JSON, expands ~ and requires an explicitly named file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-config-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ paths: { state_dir: '~/somewhere' }, game: { fps_max: 60 } }));
    const config = loadConfig({ file, required: true, home: '/home/catuser' });
    assert.equal(config.paths.state_dir, '/home/catuser/somewhere');
    assert.equal(config.game.fps_max, 60);
    assert.throws(() => loadConfig({ file: path.join(dir, 'missing.json'), required: true }), /cannot read/);
    assert.equal(loadConfig({ file: path.join(dir, 'missing.json') }).game.fps_max, 30);
    fs.writeFileSync(file, '{ not json');
    assert.throws(() => loadConfig({ file }), /not valid JSON/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('environment variables are not read: CAT_* in the environment change nothing', () => {
    const saved = { ...process.env };
    try {
        Object.assign(process.env, { CAT_GAME_FPS_MAX: '99', CAT_GAME_WINDOW_OPTIONS: '-x', CAT_TEXTMODE_GAME: '0', CAT_IPC_PORT: '1' });
        const config = validateConfig({});
        assert.equal(config.game.fps_max, 30);
        assert.equal(config.game.textmode, true);
        assert.equal(config.web.port, 7655);
    } finally {
        for (const name of Object.keys(process.env))
            if (!(name in saved))
                delete process.env[name];
        Object.assign(process.env, saved);
    }
    for (const dir of ['lib', 'bin']) {
        for (const name of fs.readdirSync(path.join(v2, dir))) {
            const text = fs.readFileSync(path.join(v2, dir, name), 'utf8');
            assert.ok(!/process\.env\.(CAT|CATHOOK|STEAM|DISPLAY)/.test(text), `${dir}/${name} reads no legacy environment variable`);
        }
    }
});

test('legacy table: unique names, mapped keys exist, deferred features stay out of the schema', () => {
    const names = LEGACY_ENV.map((item) => item.name);
    assert.equal(new Set(names).size, names.length, 'no duplicates');
    for (const item of LEGACY_ENV) {
        assert.ok(['mapped', 'emitted', 'dropped', 'deferred', 'obsolete'].includes(item.status), item.name);
        if (item.status === 'mapped')
            assert.ok(schemaEntry(item.key), `${item.name} -> ${item.key} exists`);
        else if (item.status === 'deferred')
            assert.ok(!schemaEntry(item.key), `${item.key} is not stubbed`);
        else
            assert.ok(item.note, `${item.name} explains why it is ${item.status}`);
    }
    for (const name of ['CAT_STEAM_TXTMODE_SYNTHETIC_HARDWARE', 'CAT_STEAM_TXTMODE_HARDWARE_SEED', 'CAT_STEAM_TXTMODE_HARDWARE_RANDOMIZE'])
        assert.equal(LEGACY_ENV.find((item) => item.name === name).status, 'dropped');
});

test('every CAT_* variable in bot.js and start is documented in the legacy table (grep, not guess)', { skip: !haveLegacy && 'old panel sources not present' }, () => {
    const documented = new Set(LEGACY_ENV.map((item) => item.name));
    const found = new Set();
    for (const [label, file] of Object.entries(legacySources)) {
        for (const name of legacyNames(file)) {
            found.add(name);
            assert.ok(documented.has(name), `${name} (read in ${label}) is documented`);
        }
    }
    for (const item of LEGACY_ENV.filter((entry) => entry.name.startsWith('CAT_')))
        assert.ok(found.has(item.name), `${item.name} really occurs in bot.js or start`);
    assert.ok(found.size >= 90, `found ${found.size} names`);
});

test('config.example.json validates, lists every key, and only changes web.port from the defaults', () => {
    const example = JSON.parse(fs.readFileSync(path.join(v2, 'config.example.json'), 'utf8'));
    validateConfig(example);
    for (const entry of SCHEMA)
        assert.notEqual(getPath(example, entry.key), undefined, `${entry.key} in config.example.json`);
    const defaults = defaultsObject();
    defaults.web.port = 7656;
    assert.deepEqual(example, defaults);
});

test('docs tables cover every key and every legacy variable', () => {
    const docs = describeSchema();
    for (const entry of SCHEMA)
        assert.ok(docs.includes(`\`${entry.key}\``), entry.key);
    const legacy = describeLegacy();
    for (const item of LEGACY_ENV)
        assert.ok(legacy.includes(`\`${item.name}\``), item.name);
});

test('the config.js defaults that bot.js combined with CAT_* match the v2 defaults', { skip: !haveLegacy && 'old panel sources not present' }, () => {
    const source = fs.readFileSync(path.join(repo, 'catbot-ipc-web-panel-main/forever/config.js'), 'utf8');
    const literal = source.slice(source.indexOf('const default_config = {') + 'const default_config = '.length, source.indexOf('};', source.indexOf('const default_config = {')) + 1);
    const legacy = vm.runInNewContext(`(${literal})`, { default_nonnegative_integer: (value, fallback) => fallback, process: { env: {} } });
    const config = validateConfig({});
    const pairs = [
        ['gdb_crash_reports', config.game.gdb_crash_reports], ['steamwebhelper_cleanup', config.steam.webhelper.cleanup],
        ['steam_boot_concurrency', config.scheduler.steam_boot_concurrency], ['steam_boot_delay_seconds', config.scheduler.steam_boot_delay_seconds],
        ['game_start_timeout_seconds', config.game.start_timeout_seconds], ['chunked_x_display_base', config.display.chunked.base],
        ['chunked_x_display_bots_per_display', config.display.chunked.bots_per_display], ['chunked_x_display_max_displays', config.display.chunked.max_displays],
        ['chunked_x_display_max_clients', config.display.max_clients], ['per_bot_x_display', config.display.mode === 'per_bot'],
        ['game_low_priority', config.game.low_priority], ['game_fps_max', config.game.fps_max], ['game_sound', config.game.sound],
        ['per_bot_x_display_base', config.display.per_bot.base]
    ];
    for (const [key, value] of pairs)
        assert.equal(value, legacy[key], `config.js ${key}`);
});

test('CONFIG.md is the current output of catpanel config docs', () => {
    assert.equal(fs.readFileSync(path.join(v2, 'CONFIG.md'), 'utf8'), describeConfigMarkdown());
});

