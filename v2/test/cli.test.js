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

function setupWorld() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-setup-'));
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const accounts = path.join(dir, 'accounts.txt');
    fs.writeFileSync(accounts, 'made_up_login:made-up-password\n');
    fs.chmodSync(accounts, 0o644);
    const sudo = path.join(dir, 'sudo');
    fs.writeFileSync(sudo, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$SUDO_LOG"\nif [ "$1" = visudo ]; then cat "$5" > "$SUDO_LOG.rule"; fi\n', { mode: 0o755 });
    const configFile = path.join(dir, 'config.json');
    const helperPath = path.join(dir, 'libexec', 'catpanel-root');
    fs.writeFileSync(configFile, JSON.stringify({ root_helper: { sudo, path: helperPath }, log: { debug: true } }));
    const sudoLog = path.join(dir, 'sudo.log');
    const run = (input, ...args) => {
        const result = spawnSync(process.execPath, [cli, ...args, '--config', configFile], { encoding: 'utf8', input, env: { PATH: process.env.PATH, HOME: home, SUDO_LOG: sudoLog }, timeout: 60000 });
        return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    return { dir, home, accounts, configFile, helperPath, sudoLog, run };
}

test('catpanel setup --yes writes the config, makes the accounts file private, sets the password and installs the helper through sudo', () => {
    const w = setupWorld();
    const first = w.run('a made-up panel password\n', 'setup', '--yes', '--accounts', w.accounts, '--network', 'no-vpn', '--bots', 'b1,2', '--password-stdin');
    assert.equal(first.code, 1, first.stderr + first.stdout);
    assert.match(first.stdout, /Not ready yet: fix what is marked above/);
    const written = JSON.parse(fs.readFileSync(w.configFile, 'utf8'));
    assert.deepEqual(written.network, { isolate: true, require_vpn: false });
    assert.deepEqual(written.bots, { autostart: [1, 2], real_launch: true, count: 2 });
    assert.ok(written.web.port >= 7656 && written.web.port < 7676, `the first free port from 7656, not ${written.web.port}`);
    assert.equal(written.paths.accounts_file, w.accounts);
    assert.deepEqual(written.log, { debug: true }, 'keys setup does not manage are kept');
    assert.equal(fs.statSync(w.accounts).mode & 0o777, 0o600);
    assert.equal(JSON.parse(w.run('', 'auth', 'status', '--json').stdout).password_set, true);
    const sudo = fs.readFileSync(w.sudoLog, 'utf8').trim().split('\n');
    assert.equal(sudo.length, 3);
    assert.equal(sudo[0], `install -D -o root -g root -m 0755 ${path.resolve(here, '../helper/catpanel-root')} ${w.helperPath}`);
    assert.match(sudo[1], /^visudo -c -q -f \S+\/catpanel$/);
    assert.match(sudo[2], /^install -o root -g root -m 0440 \S+\/catpanel \/etc\/sudoers\.d\/catpanel$/);
    assert.equal(fs.readFileSync(`${w.sudoLog}.rule`, 'utf8'), `${os.userInfo().username} ALL=(root) NOPASSWD: ${w.helperPath}\n`);
    assert.match(first.stdout, /preflight for b1:[\s\S]*preflight for b2:[\s\S]*FAIL  accounts .*none for b2/);
    assert.ok(!`${first.stdout}${first.stderr}`.includes('made_up_login') && !`${first.stdout}${first.stderr}`.includes('made-up-password'), 'no login or password printed');
    const again = w.run('', 'setup', '--yes', '--accounts', w.accounts, '--network', 'no-vpn', '--bots', '1,2', '--no-root');
    assert.equal(again.code, 1, again.stderr);
    assert.match(again.stdout, /already has these settings/);
    assert.match(again.stdout, /password already set/);
    assert.match(again.stdout, /root is needed for one thing[\s\S]*skipped; you can run the commands above yourself/);
    assert.equal(fs.readFileSync(w.sudoLog, 'utf8').trim().split('\n').length, 3, '--no-root runs no sudo');
    const noTerminal = w.run('', 'setup', '--accounts', w.accounts);
    assert.equal(noTerminal.code, 2);
    assert.match(noTerminal.stderr, /asks its questions on a terminal/);
    assert.equal(w.run('', 'setup', '--yes', '--network', 'vpnn').code, 2);
    assert.equal(w.run('', 'setup', '--yes', '--bots', '0').code, 2);
    fs.rmSync(w.dir, { recursive: true, force: true });
});

test('a real catpanel start runs preflight first and refuses to start when a check fails', () => {
    const w = setupWorld();
    fs.writeFileSync(w.configFile, JSON.stringify({ paths: { state_dir: path.join(w.dir, 'state'), accounts_file: w.accounts }, bots: { real_launch: false, autostart: [1] }, root_helper: { path: w.helperPath } }));
    const refused = w.run('', 'start');
    assert.equal(refused.code, 1);
    assert.match(refused.stdout, /preflight for b1:/);
    assert.match(refused.stdout, /FAIL  real_launch/);
    assert.match(refused.stderr, /not started; fix the FAIL lines/);
    assert.equal(w.run('', 'status').code, 3, 'no daemon was started');
    const preflight = w.run('', 'preflight', '--bot', 'b1', '--json');
    assert.equal(preflight.code, 1);
    assert.equal(JSON.parse(preflight.stdout).checks.find((entry) => entry.check === 'real_launch').status, 'fail');
    assert.equal(w.run('', 'preflight', '--bot', '0').code, 2);
    fs.rmSync(w.dir, { recursive: true, force: true });
});

test('catpanel bots N saves the bot slot count to the config file while the panel is not running', () => {
    const w = setupWorld();
    fs.writeFileSync(w.configFile, JSON.stringify({ paths: { state_dir: path.join(w.dir, 'state') }, log: { debug: true } }));
    const set = w.run('', 'bots', '32');
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /bot slots: 32, saved to /);
    const written = JSON.parse(fs.readFileSync(w.configFile, 'utf8'));
    assert.equal(written.bots.count, 32);
    assert.deepEqual(written.log, { debug: true }, 'other keys are kept');
    assert.match(w.run('', 'bots').stdout, /bot slots: 32 \(from the config file/);
    assert.equal(w.run('', 'bots', '201').code, 2);
    assert.equal(w.run('', 'restart', '1-x').code, 2);
    fs.rmSync(w.dir, { recursive: true, force: true });
});

test('catpanel settings lists what the panel can change while it runs and saves one to the config file while it is not running', () => {
    const w = setupWorld();
    fs.writeFileSync(w.configFile, JSON.stringify({ paths: { state_dir: path.join(w.dir, 'state') } }));
    const listed = w.run('', 'settings');
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /^ipc\.restart_unresponsive = true {4}Auto-restart unresponsive bots; applies: now$/m);
    assert.match(listed.stdout, /read from the config file/);
    const set = w.run('', 'settings', 'steam.login_timeout_seconds', '90');
    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stdout, /steam\.login_timeout_seconds = 90, saved to /);
    assert.equal(w.run('', 'settings', 'ipc.restart_unresponsive', 'off').code, 0);
    const written = JSON.parse(fs.readFileSync(w.configFile, 'utf8'));
    assert.equal(written.steam.login_timeout_seconds, 90);
    assert.equal(written.ipc.restart_unresponsive, false);
    assert.equal(w.run('', 'settings', 'web.port', '1').code, 2);
    assert.equal(w.run('', 'settings', 'scheduler.max_starting', '0').code, 2);
    fs.rmSync(w.dir, { recursive: true, force: true });
});

test('catpanel reload --dry-run restarts the daemon and keeps the running bot with the same pids', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-cli-'));
    const running = async () => {
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            const status = catpanel('status', '--dry-run', '--state-dir', dir, '--json');
            const bot = status.code === 0 ? JSON.parse(status.stdout).bots.find((entry) => entry.state === 'running') : null;
            if (bot)
                return bot;
            await sleep(250);
        }
        throw new Error('no running bot');
    };
    try {
        assert.equal(catpanel('start', '--dry-run', '--state-dir', dir).code, 0);
        const before = await running();
        const reloaded = catpanel('reload', '--dry-run', '--state-dir', dir);
        assert.equal(reloaded.code, 0, reloaded.stderr);
        assert.match(reloaded.stdout, /catpanel stopped \(pid \d+\); left running: b1; catpanel start adopts them/);
        assert.match(reloaded.stdout, /catpanel started: pid \d+/);
        const after = await running();
        assert.deepEqual(after.pids, before.pids);
        assert.equal(after.adopted, true);
        assert.equal(after.attempt, before.attempt);
        assert.equal(catpanel('stop', '--dry-run', '--state-dir', dir).code, 0);
        for (const pid of Object.values(before.pids)) {
            assert.throws(() => process.kill(pid, 0), /ESRCH/, `pid ${pid} is gone after stop`);
        }
    } finally {
        catpanel('stop', '--dry-run', '--state-dir', dir);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function catpanelInput(input, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', input, env: { PATH: process.env.PATH, HOME: os.homedir() }, timeout: 60000 });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('catpanel accounts, discord and bans keep their state in files: generations per bot, and secrets in mode 0600 files that are never printed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-cli-'));
    try {
        const shown = catpanel('accounts', '--dry-run', '--state-dir', dir);
        assert.equal(shown.code, 0, shown.stderr);
        assert.match(shown.stdout, /b1 +0 +accounts\.txt line 1/);
        const moved = catpanel('accounts', 'b1', 'next', '--dry-run', '--state-dir', dir);
        assert.equal(moved.code, 0, moved.stderr);
        assert.match(moved.stdout, /b1: accounts generation 0 -> 1; no account for b1: it is on accounts generation 1, and .*accounts1\.txt does not exist/);
        const json = JSON.parse(catpanel('accounts', '--dry-run', '--state-dir', dir, '--json').stdout);
        assert.equal(json.bots[0].generation, 1);
        assert.equal(json.bots[0].last_change.by, 'cli');
        assert.equal(catpanel('accounts', 'b1', '100', '--dry-run', '--state-dir', dir).code, 2);
        assert.equal(catpanel('accounts', 'b1', '0', '--dry-run', '--state-dir', dir).code, 0);

        const webhook = 'https://discord.com/api/webhooks/123456789012345/made-up-cli-token_0123456789';
        assert.equal(catpanelInput('https://example.com/not-a-webhook\n', 'discord', 'set', '--stdin', '--dry-run', '--state-dir', dir).code, 2);
        const saved = catpanelInput(`${webhook}\n`, 'discord', 'set', '--stdin', '--dry-run', '--state-dir', dir);
        assert.equal(saved.code, 0, saved.stderr);
        const file = path.join(dir, 'fake', 'discord.webhook');
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        const status = catpanel('discord', '--dry-run', '--state-dir', dir);
        assert.match(status.stdout, /webhook: 123456789012345, in /);
        assert.ok(![saved.stdout, status.stdout, status.stderr].join('').includes('made-up-cli-token'), 'the token is never printed');
        assert.match(catpanel('discord', 'clear', '--dry-run', '--state-dir', dir).stdout, /removed /);
        assert.equal(fs.existsSync(file), false);

        assert.equal(catpanelInput('not-a-key\n', 'bans', 'set-key', '--stdin', '--dry-run', '--state-dir', dir).code, 2);
        const key = catpanelInput('0123456789abcdef0123456789abcdef\n', 'bans', 'set-key', '--stdin', '--dry-run', '--state-dir', dir);
        assert.equal(key.code, 0, key.stderr);
        assert.equal(fs.statSync(path.join(dir, 'fake', 'steam-web-api-key')).mode & 0o777, 0o600);
        const bans = catpanel('bans', '--dry-run', '--state-dir', dir);
        assert.match(bans.stdout, /ban tracker: off/);
        assert.match(bans.stdout, /Steam Web API key: set in /);
        assert.ok(!bans.stdout.includes('0123456789abcdef'), 'the key is never printed');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('catpanel go --dry-run starts the panel and its bots in one step and prints the web page', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-cli-'));
    try {
        const first = catpanel('go', '--dry-run', '--state-dir', dir);
        assert.equal(first.code, 0, first.stderr);
        assert.match(first.stdout, /catpanel started: pid \d+/);
        assert.match(first.stdout, /the panel starts b1 by itself \(bots\.autostart\)/);
        assert.match(first.stdout, /web page: http:\/\/127\.0\.0\.1:\d+\. /);
        const again = catpanel('go', 'b1', '--dry-run', '--state-dir', dir);
        assert.equal(again.code, 0, again.stderr);
        assert.match(again.stdout, /catpanel is running \(pid \d+\)/);
        assert.match(again.stdout, /starting: b1/);
        assert.equal(catpanel('go', 'b0', '--dry-run', '--state-dir', dir).code, 2);
    } finally {
        catpanel('stop', '--dry-run', '--state-dir', dir);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('catpanel setup --yes with no accounts file makes a private template to fill in, and says the bots are not ready yet', () => {
    const w = setupWorld();
    try {
        const missing = path.join(w.dir, 'new', 'accounts.txt');
        const result = w.run('a made-up panel password\n', 'setup', '--yes', '--accounts', missing, '--network', 'no-vpn', '--password-stdin', '--no-root');
        assert.equal(result.code, 1, result.stderr);
        assert.equal(fs.statSync(missing).mode & 0o777, 0o600);
        assert.match(fs.readFileSync(missing, 'utf8'), /^# one Steam account per line, login:password; bot N uses line N\n$/);
        assert.match(result.stdout, /accounts {3}\S+: no accounts yet; put one login:password per line in it, private \(mode 600\)/);
        assert.match(result.stdout, /root is needed for one thing[\s\S]*skipped/);
        assert.match(result.stdout, /preflight for b1: FAILED/);
        assert.equal(JSON.parse(fs.readFileSync(w.configFile, 'utf8')).bots.count, 0);
    } finally {
        fs.rmSync(w.dir, { recursive: true, force: true });
    }
});
