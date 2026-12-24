import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { prepareBotHome, ensureSymlink, withRequiredLines, VIDEOCONFIG_LINUX, videoconfigValid } from '../lib/home.js';
import { validateConfig } from '../lib/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const botJs = path.resolve(here, '../../catbot-ipc-web-panel-main/forever/bot.js');

function world() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-home-'));
    const shared = path.join(dir, 'shared-steam');
    const tf2 = path.join(dir, 'tf2');
    for (const file of ['steam.sh', 'ubuntu12_32/steam', 'ubuntu12_32/steam-runtime/run.sh', 'public/x.txt', 'package/should-not-link', 'steamapps/libraryfolders.vdf'])
        fs.mkdirSync(path.dirname(path.join(shared, file)), { recursive: true });
    for (const file of ['steam.sh', 'ubuntu12_32/steam', 'ubuntu12_32/steam-runtime/run.sh', 'public/x.txt', 'package/should-not-link', 'steamapps/libraryfolders.vdf'])
        fs.writeFileSync(path.join(shared, file), 'x');
    for (const file of ['tf_linux64', 'bin/engine.so', 'tf/gameinfo.txt', 'tf/videoconfig_linux.cfg', 'tf/cfg/config_default.cfg', 'tf/cfg/cat_autoexec.cfg'])
        fs.mkdirSync(path.dirname(path.join(tf2, file)), { recursive: true });
    for (const file of ['tf_linux64', 'bin/engine.so', 'tf/gameinfo.txt', 'tf/videoconfig_linux.cfg', 'tf/cfg/config_default.cfg'])
        fs.writeFileSync(path.join(tf2, file), 'x');
    fs.writeFileSync(path.join(tf2, 'tf/cfg/cat_autoexec.cfg'), 'cat set custom.option 1\n');
    const config = validateConfig({ paths: { state_dir: path.join(dir, 'state') }, steam: { shared_root: shared }, game: { tf2_path: tf2 } });
    return { dir, shared, tf2, config };
}

test('bot home: Steam link farm with private state dirs and the .steam links bot.js creates', () => {
    const { dir, shared, config } = world();
    const result = prepareBotHome(config, 1);
    const steam = path.join(result.home, '.local/share/Steam');
    assert.equal(result.steamReady, true);
    assert.equal(fs.readlinkSync(path.join(steam, 'steam.sh')), path.join(shared, 'steam.sh'));
    assert.equal(fs.readlinkSync(path.join(steam, 'ubuntu12_32')), path.join(shared, 'ubuntu12_32'));
    for (const name of ['appcache', 'config', 'logs', 'package', 'userdata'])
        assert.ok(fs.lstatSync(path.join(steam, name)).isDirectory(), `${name} is private`);
    assert.ok(!fs.existsSync(path.join(steam, 'steamapps')), 'steamapps is not linked');
    assert.equal(fs.readlinkSync(path.join(result.home, '.steam/steam')), '../.local/share/Steam');
    assert.equal(fs.readlinkSync(path.join(result.home, '.steam/bin')), 'bin32');
    assert.equal(fs.readlinkSync(path.join(result.home, '.steam/bin32')), 'debian-installation/ubuntu12_32');
    assert.ok(fs.existsSync(path.join(result.home, '.steam/steam/steam.sh')));
    assert.equal(result.runtimeScript, path.join(steam, 'ubuntu12_32/steam-runtime/run.sh'));
    assert.equal(fs.statSync(result.home).mode & 0o777, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('bot home: TF2 overlay with per-bot tf/cfg, videoconfig and autoexec; the shared install is untouched', () => {
    const { dir, tf2, config } = world();
    const before = fs.readFileSync(path.join(tf2, 'tf/cfg/cat_autoexec.cfg'), 'utf8');
    const result = prepareBotHome(config, 2);
    const overlay = path.join(result.home, 'pup_tf2');
    assert.equal(result.overlayReady, true);
    assert.equal(fs.readlinkSync(path.join(overlay, 'tf_linux64')), path.join(tf2, 'tf_linux64'));
    assert.equal(fs.readlinkSync(path.join(overlay, 'tf/gameinfo.txt')), path.join(tf2, 'tf/gameinfo.txt'));
    assert.ok(fs.lstatSync(path.join(overlay, 'tf/cfg')).isDirectory(), 'tf/cfg is a real per-bot directory');
    assert.equal(fs.readlinkSync(path.join(overlay, 'tf/cfg/config_default.cfg')), path.join(tf2, 'tf/cfg/config_default.cfg'));
    assert.equal(fs.readFileSync(path.join(overlay, 'tf/cfg/cat_autoexec.cfg'), 'utf8'), 'cat set custom.option 1\ncat set settings.autosave false\ncat set ipc.server catpanel_ipc\ncat_ipc_connect\ncat_load bot\n');
    assert.equal(fs.readFileSync(path.join(overlay, 'tf/cfg/cat_autoexec_textmode.cfg'), 'utf8'), 'cat set settings.autosave false\ncat set ipc.server catpanel_ipc\ncat_ipc_connect\ncat_load bot\n');
    assert.equal(fs.readFileSync(path.join(tf2, 'tf/cfg/cat_autoexec.cfg'), 'utf8'), before, 'shared cfg unchanged');
    assert.ok(videoconfigValid(fs.readFileSync(path.join(overlay, 'tf/videoconfig_linux.cfg'), 'utf8')));
    assert.ok(!fs.lstatSync(path.join(overlay, 'tf/videoconfig_linux.cfg')).isSymbolicLink());
    fs.rmSync(dir, { recursive: true, force: true });
});

test('bot home preparation is idempotent and repairs a broken link', () => {
    const { dir, shared, config } = world();
    const first = prepareBotHome(config, 3);
    const steamSh = path.join(first.home, '.local/share/Steam/steam.sh');
    fs.unlinkSync(steamSh);
    fs.symlinkSync('/nonexistent', steamSh);
    const autoexec = path.join(first.home, 'pup_tf2/tf/cfg/cat_autoexec.cfg');
    const mtime = fs.statSync(autoexec).mtimeMs;
    prepareBotHome(config, 3);
    assert.equal(fs.readlinkSync(steamSh), path.join(shared, 'steam.sh'));
    assert.equal(fs.statSync(autoexec).mtimeMs, mtime, 'unchanged files are not rewritten');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('home helpers refuse to touch anything outside the bot home', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-home-'));
    assert.throws(() => ensureSymlink(path.join(dir, 'outside'), '/x', path.join(dir, 'home')), /outside bot home/);
    assert.throws(() => ensureSymlink(path.join(dir, 'home/../escape'), '/x', path.join(dir, 'home')), /outside bot home/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('missing shared Steam root is reported instead of half-preparing', () => {
    const { dir, config } = world();
    const broken = validateConfig({ paths: { state_dir: config.paths.state_dir }, steam: { shared_root: path.join(dir, 'nope') }, game: { tf2_path: config.game.tf2_path } });
    const result = prepareBotHome(broken, 4);
    assert.equal(result.steamReady, false);
    assert.match(result.steamReason, /is not ready/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('autoexec lines are appended once', () => {
    assert.equal(withRequiredLines('', ['a', 'b']), 'a\nb\n');
    assert.equal(withRequiredLines('a\n\n\n', ['a', 'b']), 'a\nb\n');
    assert.equal(withRequiredLines('x  \na\nb', ['a', 'b']), 'x  \na\nb\n');
});

test('videoconfig is byte-identical to the bot.js template', { skip: !fs.existsSync(botJs) && 'old panel sources not present' }, () => {
    const source = fs.readFileSync(botJs, 'utf8');
    const start = source.indexOf('const tf2_videoconfig_linux_template = [');
    const end = source.indexOf("].join('\\n');", start);
    const array = vm.runInNewContext(source.slice(start + 'const tf2_videoconfig_linux_template = '.length, end + 1));
    assert.equal(VIDEOCONFIG_LINUX, array.join('\n'));
});

test('autoexec: v2 segment lines go right before cat_ipc_connect, replace older ones, and the legacy name leaves the file alone', async () => {
    const { withIpcServer, ipcSetupLines } = await import('../lib/home.js');
    assert.deepEqual(ipcSetupLines('catpanel_ipc'), ['cat set settings.autosave false', 'cat set ipc.server catpanel_ipc']);
    assert.deepEqual(ipcSetupLines('cathook_followbot_server'), []);
    const shared = 'exec base\ncat set ipc.server somewhere_else\ncat set settings.autosave true\ncat_ipc_connect\ncat_load bot\n';
    const once = withIpcServer(withRequiredLines(shared, ['cat_ipc_connect', 'cat_load bot']), 'catpanel_ipc');
    assert.equal(once, 'exec base\ncat set settings.autosave false\ncat set ipc.server catpanel_ipc\ncat_ipc_connect\ncat_load bot\n');
    assert.equal(withIpcServer(once, 'catpanel_ipc'), once);
    assert.equal(withIpcServer('cat_load bot\n', 'catpanel_ipc'), 'cat_load bot\ncat set settings.autosave false\ncat set ipc.server catpanel_ipc\n');
    assert.equal(withIpcServer(shared, 'cathook_followbot_server'), shared);
});

test('bot home: ~/.steam/sdk64 is a copy of the seed\'s linux64, made once and refreshed when steamclient.so changes size', () => {
    const { dir, shared, config } = world();
    const missing = prepareBotHome(config, 1);
    assert.equal(missing.sdk64Ready, false);
    assert.match(missing.sdk64Reason, /no 64-bit steamclient\.so/);
    fs.mkdirSync(path.join(shared, 'linux64'), { recursive: true });
    fs.writeFileSync(path.join(shared, 'linux64/steamclient.so'), 'client v1');
    fs.writeFileSync(path.join(shared, 'linux64/crashhandler.so'), 'handler');
    const first = prepareBotHome(config, 1);
    const sdk64 = path.join(first.home, '.steam/sdk64');
    assert.equal(first.sdk64Ready, true);
    assert.ok(fs.lstatSync(sdk64).isDirectory(), 'a real directory, not a link');
    assert.equal(fs.readFileSync(path.join(sdk64, 'steamclient.so'), 'utf8'), 'client v1');
    assert.ok(fs.existsSync(path.join(sdk64, 'crashhandler.so')));
    const inode = fs.statSync(path.join(sdk64, 'steamclient.so')).ino;
    prepareBotHome(config, 1);
    assert.equal(fs.statSync(path.join(sdk64, 'steamclient.so')).ino, inode, 'not copied again while the size matches');
    fs.writeFileSync(path.join(shared, 'linux64/steamclient.so'), 'client v2, a bigger build');
    prepareBotHome(config, 1);
    assert.equal(fs.readFileSync(path.join(sdk64, 'steamclient.so'), 'utf8'), 'client v2, a bigger build');
    fs.rmSync(sdk64, { recursive: true });
    fs.symlinkSync('/nonexistent', sdk64);
    assert.equal(prepareBotHome(config, 1).sdk64Ready, true, 'a stray link is replaced by a copy');
    assert.ok(fs.lstatSync(sdk64).isDirectory());
    fs.rmSync(dir, { recursive: true, force: true });
});

test('TF2 overlay: a console.log in the shared tf/ is never linked, so -condebug writes only into the bot\'s own overlay', () => {
    const { dir, tf2, config } = world();
    fs.writeFileSync(path.join(tf2, 'tf/console.log'), 'the desktop TF2 console\n');
    const result = prepareBotHome(config, 1);
    const consoleLog = path.join(result.home, 'pup_tf2/tf/console.log');
    assert.equal(fs.lstatSync(consoleLog, { throwIfNoEntry: false }), undefined);
    fs.symlinkSync(path.join(tf2, 'tf/console.log'), consoleLog);
    prepareBotHome(config, 1);
    assert.equal(fs.lstatSync(consoleLog, { throwIfNoEntry: false }), undefined, 'a stale link is removed');
    assert.equal(fs.readFileSync(path.join(tf2, 'tf/console.log'), 'utf8'), 'the desktop TF2 console\n');
    fs.rmSync(dir, { recursive: true, force: true });
});
