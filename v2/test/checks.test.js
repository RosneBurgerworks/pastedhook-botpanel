import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifySteamLine, clearSteamLogs, clearWebhelperCaches, vguiVersionProblem, webhelperExtras, createSteamProgress } from '../lib/steam.js';
import { checkGameLibraries, missingLibraries } from '../lib/game.js';
import { tailFiles } from '../lib/tail.js';
import { processAlive, processEntry, readRecord, recordedBots, recordPath, writeRecord, RECORD_VERSION } from '../lib/records.js';
import { validateConfig } from '../lib/config.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-checks-'));

test('Steam lines: a broken runtime, missing 32-bit libraries or an unloadable library ask for steam --reset; update downloads are reported', () => {
    for (const line of [
        'Error: Couldn\'t set up the Steam Runtime. Are you running low on disk space?',
        'Error: You are missing the following 32-bit libraries, and Steam may not run:',
        'Failed to load steamui.so: cannot open shared object file: No such file or directory'
    ])
        assert.equal(classifySteamLine(line)?.reset, true, line);
    assert.deepEqual(classifySteamLine('LD_LIBRARY_PATH: unbound variable'), { kind: 'steam_fatal', reason: 'LD_LIBRARY_PATH: unbound variable' });
    assert.deepEqual(classifySteamLine('[2026-12-26 10:00:00] Downloading update (1,234 of 56,789 KB)...'), { kind: 'steam_update_download' });
    const adopted = createSteamProgress({ ready: true });
    assert.equal(adopted.observe('System startup time: 1.2 seconds'), null, 'an adopted Steam is not reported ready again');
    assert.equal(adopted.observe('LD_LIBRARY_PATH: unbound variable').kind, 'steam_fatal');
});

test('clearing Steam logs and webhelper caches stays inside the bot\'s own directories', () => {
    const base = tmp();
    const home = path.join(base, 'home');
    const shared = path.join(base, 'shared');
    const steamRoot = path.join(home, '.local/share/Steam');
    fs.mkdirSync(path.join(steamRoot, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(shared, 'logs'), { recursive: true });
    for (const name of ['connection_log.txt', 'steamwebhelper.log', 'keep.vdf'])
        fs.writeFileSync(path.join(steamRoot, 'logs', name), 'old\n');
    fs.writeFileSync(path.join(steamRoot, 'error.log'), 'old\n');
    fs.writeFileSync(path.join(shared, 'logs', 'bootstrap_log.txt'), 'shared\n');
    assert.deepEqual(clearSteamLogs(steamRoot, [home]).removed.sort(), ['error.log', 'logs/connection_log.txt', 'logs/steamwebhelper.log']);
    assert.deepEqual(fs.readdirSync(path.join(steamRoot, 'logs')), ['keep.vdf']);
    const linked = path.join(base, 'linked');
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(shared, 'logs'), path.join(linked, 'logs'));
    assert.match(clearSteamLogs(linked, [home]).skipped, /outside the bot's own directories/);
    assert.ok(fs.existsSync(path.join(shared, 'logs', 'bootstrap_log.txt')), 'shared logs untouched');

    fs.mkdirSync(path.join(steamRoot, 'config/htmlcache/Cache'), { recursive: true });
    fs.mkdirSync(path.join(steamRoot, 'appcache'), { recursive: true });
    fs.mkdirSync(path.join(shared, 'httpcache'), { recursive: true });
    fs.symlinkSync(path.join(shared, 'httpcache'), path.join(steamRoot, 'appcache/httpcache'));
    fs.mkdirSync(path.join(steamRoot, 'config/cefdata'), { recursive: true });
    assert.deepEqual(clearWebhelperCaches(steamRoot, [home]).sort(), ['appcache/httpcache', 'config/cefdata', 'config/htmlcache']);
    assert.ok(!fs.existsSync(path.join(steamRoot, 'config/htmlcache')));
    assert.ok(fs.existsSync(path.join(shared, 'httpcache')), 'a link is removed, not what it points at');
    fs.rmSync(base, { recursive: true, force: true });
});

test('the VGUI check reads the Steam client build from package/steam_client_ubuntu12*', () => {
    const base = tmp();
    const config = validateConfig({});
    assert.match(vguiVersionProblem(config, [base]), /build unknown/);
    fs.mkdirSync(path.join(base, 'package'));
    fs.writeFileSync(path.join(base, 'package/steam_client_ubuntu12.manifest'), '"ubuntu12"\n{\n\t"version"\t\t"1689034492"\n}\n');
    assert.equal(vguiVersionProblem(config, [path.join(base, 'empty'), base]), null);
    assert.match(vguiVersionProblem(validateConfig({ steam: { vgui_target_version: '1700000000' } }), [base]), /build 1689034492 .*the VGUI client is build 1700000000/);
    assert.equal(vguiVersionProblem(validateConfig({ steam: { vgui: false } }), []), null);
    fs.rmSync(base, { recursive: true, force: true });
});

test('webhelper cleanup keeps the oldest top steamwebhelper and names every other one and their children, never TF2', () => {
    const rows = [[10, 1, 0], [11, 10, 1], [12, 11, 2], [20, 12, 3], [21, 20, 4], [22, 21, 5], [23, 12, 6], [30, 1, 7], [31, 30, 8]];
    const table = new Map(rows.map(([pid, ppid, starttime]) => [pid, { pid, ppid, starttime }]));
    const comm = (pid) => ({ 20: 'steamwebhelper', 21: 'steamwebhelper', 22: 'steamwebhelpe', 23: 'steamwebhelper' })[pid] ?? 'steam';
    const result = webhelperExtras(table, 10, { comm, keep: new Set([22]) });
    assert.equal(result.main, 20);
    assert.deepEqual(result.extras.sort(), [21, 23]);
    assert.deepEqual(webhelperExtras(table, 30, { comm }), { main: null, extras: [] });
});

test('the TF2 library check reports what ldd cannot find and skips what it cannot check', async () => {
    const base = tmp();
    fs.mkdirSync(path.join(base, 'bin/linux64'), { recursive: true });
    fs.writeFileSync(path.join(base, 'tf_linux64'), '');
    fs.writeFileSync(path.join(base, 'bin/linux64/engine.so'), '');
    const config = validateConfig({ game: { tf2_path: base } });
    const calls = [];
    const ldd = (stdout) => async (file, args, options) => {
        calls.push({ file, args, options });
        if (file !== 'ldd')
            return { stdout: '/runtime/lib\n', stderr: '' };
        return { stdout, stderr: '' };
    };
    const missing = await checkGameLibraries(config, { runtimeScript: '/fake/run.sh', run: ldd('\tlibtcmalloc_minimal.so.0 => not found\n\tlibc.so.6 => /usr/lib/libc.so.6 (0x1)\n\tlibSDL2-2.0.so.0 => not found\n\tlibtcmalloc_minimal.so.0 => not found\n') });
    assert.deepEqual(missing.missing, ['libtcmalloc_minimal.so.0', 'libSDL2-2.0.so.0']);
    assert.equal(missing.ok, false);
    const lddCall = calls.find((call) => call.file === 'ldd');
    assert.deepEqual(lddCall.args, [path.join(base, 'tf_linux64'), path.join(base, 'bin/linux64/engine.so')]);
    assert.match(lddCall.options.env.LD_LIBRARY_PATH, new RegExp(`^/runtime/lib:${base}/bin:${base}/bin/linux64:`));
    assert.deepEqual(await checkGameLibraries(config, { run: ldd('\tlibc.so.6 => /usr/lib/libc.so.6 (0x1)\n') }), { ok: true, files: lddCall.args });
    const failing = (error) => async () => { throw Object.assign(new Error('Command failed'), error); };
    assert.deepEqual(await checkGameLibraries(config, { run: failing({ code: 'ENOENT' }) }), { ok: true, skipped: 'ldd is not installed' });
    assert.deepEqual(await checkGameLibraries(config, { run: failing({ code: 1, stdout: '', stderr: '\tnot a dynamic executable\n' }) }), { ok: true, skipped: 'not a dynamic executable' });
    assert.match((await checkGameLibraries(config, { run: failing({ code: 1, stdout: '', stderr: 'ldd: boom\n' }) })).error, /ldd failed: ldd: boom/);
    assert.deepEqual(missingLibraries('x => not found\n  y => /lib/y\n'), ['x']);
    assert.match((await checkGameLibraries(validateConfig({ game: { tf2_path: path.join(base, 'none') } }))).error, /no \.\/tf_linux64/);
    fs.rmSync(base, { recursive: true, force: true });
});

test('tailFiles resumes from a saved offset, reports offsets, and truncates a spool it has read past the limit', () => {
    const base = tmp();
    const file = path.join(base, 'spool');
    fs.writeFileSync(file, 'one\ntwo\n');
    const lines = [];
    const tail = tailFiles([file], (line) => lines.push(line), { intervalMs: 60000, offsets: { [file]: 4 }, truncateAbove: 12 });
    tail.poll();
    assert.deepEqual(lines, ['two']);
    assert.deepEqual(tail.offsets(), { [file]: 8 });
    fs.appendFileSync(file, 'three\n');
    tail.poll();
    assert.deepEqual(lines, ['two', 'three']);
    assert.equal(fs.statSync(file).size, 0, 'read past 12 bytes, so the spool was emptied');
    assert.deepEqual(tail.offsets(), { [file]: 0 });
    fs.appendFileSync(file, 'four\n');
    tail.stop();
    assert.deepEqual(lines, ['two', 'three', 'four']);
    const fresh = tailFiles([file], (line) => lines.push(line), { intervalMs: 60000, offsets: { [file]: 999 } });
    assert.deepEqual(fresh.offsets(), { [file]: 5 }, 'an offset past the end means the end');
    fresh.stop();
    fs.rmSync(base, { recursive: true, force: true });
});

test('runtime records are private, versioned and listed by bot; a process counts as alive only with its start time', () => {
    const base = tmp();
    const config = validateConfig({ paths: { state_dir: base } });
    const file = recordPath(config, 3);
    writeRecord(file, { version: RECORD_VERSION, bot_id: 3, state: { name: 'running' } });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(readRecord(file).state.name, 'running');
    fs.writeFileSync(recordPath(config, 4), JSON.stringify({ version: 99, bot_id: 4, state: { name: 'running' } }));
    assert.equal(readRecord(recordPath(config, 4)), null);
    fs.writeFileSync(path.join(path.dirname(file), 'notes.txt'), '');
    assert.deepEqual(recordedBots(config), [3, 4]);
    const self = processEntry(process.pid);
    assert.ok(processAlive(self));
    assert.ok(!processAlive({ ...self, start: self.start + 1 }), 'a reused pid has another start time');
    assert.ok(!processAlive(null));
    fs.rmSync(base, { recursive: true, force: true });
});
