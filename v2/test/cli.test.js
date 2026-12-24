import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildIpcd } from './helpers/ipc.js';
import { dryRunSegment } from '../lib/dryrun.js';

buildIpcd();

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../bin/catpanel');

function catpanel(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: os.homedir() }, timeout: 60000 });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('catpanel status without a daemon says so and exits 3', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-cli-'));
    const result = catpanel('status', '--state-dir', dir);
    assert.equal(result.code, 3);
    assert.match(result.stdout, /catpanel is not running/);
    const json = catpanel('status', '--state-dir', dir, '--json');
    assert.equal(JSON.parse(json.stdout).running, false);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('catpanel config example is the checked-in config.example.json; bad configs exit 1 with every problem', () => {
    const result = catpanel('config', 'example');
    assert.equal(result.code, 0);
    assert.equal(result.stdout, fs.readFileSync(path.resolve(here, '../config.example.json'), 'utf8'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-cli-'));
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify({ game: { fps_max: 'fast' }, typo: 1 }));
    const check = catpanel('config', 'check', '--config', bad);
    assert.equal(check.code, 1);
    assert.match(check.stderr, /game\.fps_max: must be an integer/);
    assert.match(check.stderr, /typo: unknown key/);
    assert.equal(catpanel('frobnicate').code, 2);
    assert.equal(catpanel('logs').code, 2);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('catpanel start --dry-run, status, stop: the fake bot reaches running and the daemon goes away', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-cli-'));
    const started = catpanel('start', '--dry-run', '--state-dir', dir);
    assert.equal(started.code, 0, started.stderr);
    assert.match(started.stdout, /catpanel started: pid \d+, http:\/\/127\.0\.0\.1:\d+, mode dry/);
    let status;
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
        status = catpanel('status', '--dry-run', '--state-dir', dir, '--json');
        if (status.code === 0 && JSON.parse(status.stdout).bots.some((bot) => bot.state === 'running'))
            break;
        await sleep(250);
    }
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.running, true);
    assert.equal(parsed.bots[0].state, 'running');
    const human = catpanel('status', '--dry-run', '--state-dir', dir);
    assert.match(human.stdout, /^b1\s+running/m);
    const stopped = catpanel('stop', '--dry-run', '--state-dir', dir);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.equal(catpanel('status', '--dry-run', '--state-dir', dir).code, 3);
    const logs = catpanel('logs', 'b1', '--dry-run', '--state-dir', dir, '-n', '200');
    assert.match(logs.stdout, /state running -> stopping/);
    assert.match(logs.stdout, /state stopping -> idle/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('catpanel auth set-password --stdin stores only an scrypt hash (0600); status and logout-all work; weak input changes nothing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-cli-auth-'));
    const authFile = path.join(dir, 'conf', 'auth.json');
    const configFile = path.join(dir, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ paths: { state_dir: path.join(dir, 'state') }, web: { auth_file: authFile } }));
    const run = (input, ...args) => {
        const result = spawnSync(process.execPath, [cli, ...args, '--config', configFile], { encoding: 'utf8', input, env: { PATH: process.env.PATH, HOME: os.homedir() }, timeout: 60000 });
        return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    assert.match(run('', 'auth', 'status').stdout, /not set/);
    const weak = run('short\n', 'auth', 'set-password', '--stdin');
    assert.equal(weak.code, 2);
    assert.match(weak.stderr, /at least 8 characters; nothing changed/);
    assert.equal(fs.existsSync(authFile), false);
    const set = run('a long cli password\nignored second line\n', 'auth', 'set-password', '--stdin');
    assert.equal(set.code, 0, set.stderr);
    assert.equal(set.stdout.includes('a long cli password'), false);
    assert.equal(fs.statSync(authFile).mode & 0o777, 0o600);
    const stored = fs.readFileSync(authFile, 'utf8');
    assert.equal(stored.includes('a long cli password'), false);
    assert.equal(JSON.parse(stored).password.algorithm, 'scrypt');
    assert.equal(JSON.parse(stored).generation, 1);
    const status = JSON.parse(run('', 'auth', 'status', '--json').stdout);
    assert.equal(status.password_set, true);
    assert.equal(status.live_sessions, 0);
    assert.equal(run('', 'auth', 'logout-all').code, 0);
    assert.equal(JSON.parse(fs.readFileSync(authFile, 'utf8')).generation, 2);
    const noTty = run('', 'auth', 'set-password');
    assert.equal(noTty.code, 2);
    assert.match(noTty.stderr, /--stdin/);
    assert.equal(run('', 'auth', 'bogus').code, 2);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('catpanel ipc status, exec, exec-all and the old console protocol work against a dry-run daemon', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-cli-ipc-'));
    const where = ['--dry-run', '--state-dir', dir];
    const run = (input, ...args) => {
        const result = spawnSync(process.execPath, [cli, ...where, ...args], { encoding: 'utf8', input, env: { PATH: process.env.PATH, HOME: os.homedir() }, timeout: 60000 });
        return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    assert.equal(run('', 'ipc', 'status').code, 3, 'no daemon');
    assert.equal(run('', 'start').code, 0);
    try {
        let peer = null;
        const deadline = Date.now() + 30000;
        while (!peer && Date.now() < deadline) {
            const view = JSON.parse(run('', 'ipc', 'status', '--json').stdout || '{}');
            peer = view.snapshot?.peers.find((entry) => entry.bot === 'b1') ?? null;
            if (!peer)
                await sleep(200);
        }
        assert.ok(peer, 'b1 has an IPC peer');
        assert.equal(peer.name, 'fake b1');
        const table = run('', 'ipc', 'status');
        assert.match(table.stdout, /catpanel-ipcd: ready, segment \/dev\/shm\/catpanel_dry_[0-9a-f]{12}/);
        assert.match(table.stdout, /mutex process-shared/);
        assert.match(table.stdout, new RegExp(`\\n${peer.id} +b1 `));
        assert.match(run('', 'ipc', 'exec', 'b1', 'say', 'hello', 'from', 'cli').stdout, new RegExp(`sent to peer ${peer.id} as command \\d+ \\(18 bytes, type 1\\)`));
        assert.match(run('', 'ipc', 'exec', String(peer.id), '--', 'echo', '-dash').stdout, /sent to peer/);
        assert.match(run('', 'ipc', 'exec-all', 'echo', 'to', 'everyone').stdout, /sent to every peer/);
        const missing = run('', 'ipc', 'exec', 'b7', 'say', 'x');
        assert.equal(missing.code, 1);
        assert.match(missing.stderr, /HTTP 409 b7 has no IPC peer/);
        assert.equal(run('', 'ipc', 'exec', 'bogus', 'x').code, 2);
        const consoleInput = [
            { command: 'query', cmdid: '1', skipEmpty: true },
            { command: 'squery', cmdid: '2' },
            { command: 'exec', cmdid: '3', target: peer.id, cmd: 'echo from console && say done' },
            { command: 'exec', cmdid: '4', target: 200, cmd: 'echo nobody' },
            { command: 'exec_all', cmdid: '5' },
            { command: 'echo', cmdid: '6', x: 1 },
            { command: 'kill', cmdid: '7', pid: 1 },
            { command: 'nope', cmdid: '8' }
        ].map((entry) => JSON.stringify(entry)).join('\n') + '\nnot json\n{"command":"exit"}\n{"command":"squery","cmdid":"never"}\n';
        const consoleRun = run(consoleInput, 'ipc', 'console');
        assert.equal(consoleRun.code, 0, consoleRun.stderr);
        const replies = consoleRun.stdout.trim().split('\n').map((line) => JSON.parse(line));
        assert.ok(Number.isInteger(replies[0].init));
        const [query, squery, exec, wrong, noCommand, echo, kill, unknown, broken, exit] = replies.slice(1);
        assert.equal(query.status, 'success');
        assert.equal(query.cmdid, '1');
        assert.equal(query.result[String(peer.id)].name, 'fake b1');
        assert.equal(query.result[String(peer.id)].ts_queue_started, 0);
        assert.equal(Object.values(query.result).some((entry) => entry.dead), false, 'skipEmpty');
        assert.ok(squery.result.count >= 2 && squery.result.command_count >= 3);
        assert.deepEqual(exec, { status: 'success', cmdid: '3', result: {} });
        assert.deepEqual(wrong, { status: 'error', cmdid: '4', error: 'peer 200 is not connected' });
        assert.deepEqual(noCommand, { status: 'error', cmdid: '5', error: 'undefined command' });
        assert.deepEqual(echo.result.args, { command: 'echo', cmdid: '6', x: 1 });
        assert.match(kill.error, /not supported/);
        assert.deepEqual(unknown, { status: 'error', cmdid: '8', error: 'command not found' });
        assert.deepEqual(broken, { status: 'error', cmdid: 'undefined', error: broken.error });
        assert.ok(Number.isInteger(exit.exit));
        assert.equal(replies.length, 11, 'nothing after exit');
        const texts = ['say hello from cli', 'echo -dash', 'echo to everyone', 'echo from console ; say done'].map((text) => Buffer.from(text).toString('hex'));
        let gameLog = '';
        for (let tries = 0; tries < 60 && !texts.every((hex) => gameLog.includes(hex)); ++tries) {
            await sleep(100);
            gameLog = fs.readFileSync(path.join(dir, 'state', 'logs', 'b1.game.log'), 'utf8');
        }
        const positions = texts.map((hex) => gameLog.indexOf(hex));
        assert.ok(positions.every((position) => position >= 0), 'every command reached the fake bot');
        assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'and ran in the order the CLI sent them, although the fake bot reads like cathook');
    } finally {
        assert.equal(run('', 'stop').code, 0);
    }
    assert.equal(fs.existsSync(path.join('/dev/shm', dryRunSegment(dir))), false, 'segment removed on stop');
    fs.rmSync(dir, { recursive: true, force: true });
});
