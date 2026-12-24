import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildIpcd } from './helpers/ipc.js';

buildIpcd();

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
const { pullFastForward, syncBuildCopy } = await import('../lib/update.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, '../bin/catpanel');
const IDENTITY = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };

function git(cwd, ...args) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } });
    if (result.status !== 0)
        throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
}

function commit(dir, files, message) {
    for (const [name, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), body);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
    return git(dir, 'rev-parse', 'HEAD');
}

function tempRoot() {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-update-')));
}

test('pullFastForward: pulls a clean tracking branch, and leaves alone a tree with local changes, a branch without upstream and a plain directory', () => {
    const root = tempRoot();
    const remote = path.join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    const work = path.join(root, 'work');
    git(root, 'init', '-q', '-b', 'main', work);
    commit(work, { 'a.txt': 'one\n' }, 'one');
    git(work, 'remote', 'add', 'origin', remote);
    git(work, 'push', '-q', '-u', 'origin', 'main');
    const other = path.join(root, 'other');
    git(root, 'clone', '-q', remote, other);
    commit(other, { 'a.txt': 'two\n' }, 'two');
    git(other, 'push', '-q', 'origin', 'main');

    const pulled = pullFastForward(work);
    assert.equal(pulled.pulled, true, pulled.note);
    assert.equal(fs.readFileSync(path.join(work, 'a.txt'), 'utf8'), 'two\n');
    assert.match(pullFastForward(work).note, /up to date with origin\/main/);

    commit(other, { 'a.txt': 'three\n' }, 'three');
    git(other, 'push', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(work, 'a.txt'), 'local edit\n');
    const dirty = pullFastForward(work);
    assert.equal(dirty.pulled, false);
    assert.match(dirty.note, /1 locally changed file\(s\); not pulled/);
    assert.equal(fs.readFileSync(path.join(work, 'a.txt'), 'utf8'), 'local edit\n', 'the local edit is kept');

    const lone = path.join(root, 'lone');
    git(root, 'init', '-q', '-b', 'main', lone);
    commit(lone, { 'b.txt': 'b\n' }, 'b');
    assert.match(pullFastForward(lone).note, /branch main has no upstream; not pulled/);
    fs.mkdirSync(path.join(root, 'plain'));
    assert.match(pullFastForward(path.join(root, 'plain')).note, /is not a git checkout/);
    fs.rmSync(root, { recursive: true, force: true });
});

test('syncBuildCopy: the build copy follows the source commit, never its uncommitted edits, and the source tree gains nothing', () => {
    const root = tempRoot();
    const source = path.join(root, 'pastedhook');
    git(root, 'init', '-q', '-b', 'main', source);
    const first = commit(source, { 'CMakeLists.txt': 'project(x)\n', 'version.txt': 'v1\n' }, 'v1');
    const buildRoot = path.join(root, 'copy');
    const synced = syncBuildCopy(source, buildRoot);
    assert.equal(synced.ok, true, synced.note);
    assert.equal(synced.commit, first);
    assert.equal(fs.readFileSync(path.join(buildRoot, 'src/version.txt'), 'utf8'), 'v1\n');

    fs.writeFileSync(path.join(source, 'version.txt'), 'uncommitted\n');
    assert.equal(syncBuildCopy(source, buildRoot).ok, true);
    assert.equal(fs.readFileSync(path.join(buildRoot, 'src/version.txt'), 'utf8'), 'v1\n', 'uncommitted edits stay out');
    assert.equal(git(source, 'status', '--porcelain'), 'M version.txt', 'the source tree only has its own edit');

    git(source, 'checkout', '-q', '--', 'version.txt');
    const second = commit(source, { 'version.txt': 'v2\n' }, 'v2');
    const moved = syncBuildCopy(source, buildRoot);
    assert.equal(moved.commit, second);
    assert.match(moved.note, new RegExp(`was ${first.slice(0, 7)}`));
    assert.equal(fs.readFileSync(path.join(buildRoot, 'src/version.txt'), 'utf8'), 'v2\n');
    git(source, 'checkout', '-q', '--detach', first);
    assert.equal(syncBuildCopy(source, buildRoot).commit, first, 'a detached HEAD is followed too');
    assert.equal(git(source, 'status', '--porcelain'), '');
    fs.rmSync(root, { recursive: true, force: true });
});

test('catpanel update builds the source commit in its own copy with Textmode and IPC, installs the three library names, and --plan changes nothing', () => {
    const root = tempRoot();
    const source = path.join(root, 'pastedhook');
    git(root, 'init', '-q', '-b', 'main', source);
    commit(source, { 'CMakeLists.txt': 'project(cathook)\n', 'version.txt': 'v1\n' }, 'v1');
    const fakeBin = path.join(root, 'fakebin');
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, 'cmake'), [
        '#!/bin/sh',
        'printf "%s\\n" "$*" >> "$CMAKE_LOG"',
        'if [ "$1" = --build ]; then mkdir -p "$2/bin"; printf "fake cathook %s" "$(cat "$2/../src/version.txt")" > "$2/bin/libcathook.so"; exit 0; fi',
        'while [ $# -gt 0 ]; do if [ "$1" = -B ]; then shift; mkdir -p "$1"; printf "Visuals_DrawType:STRING=Textmode\\n" > "$1/CMakeCache.txt"; fi; shift; done',
        ''
    ].join('\n'), { mode: 0o755 });
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const cathookRoot = path.join(root, 'opt-cathook');
    const configFile = path.join(root, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ paths: { state_dir: path.join(root, 'state'), cathook_source: source, cathook_root: cathookRoot }, root_helper: { path: path.join(root, 'libexec/catpanel-root') } }));
    const cmakeLog = path.join(root, 'cmake.log');
    const update = (...args) => {
        const result = spawnSync(process.execPath, [cli, 'update', '--config', configFile, '--yes', '--no-pull', '--no-root', ...args], { encoding: 'utf8', env: { PATH: `${fakeBin}:${process.env.PATH}`, HOME: home, CMAKE_LOG: cmakeLog, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, timeout: 60000 });
        return { code: result.status, out: `${result.stdout}${result.stderr}` };
    };
    const cmakeCalls = () => (fs.existsSync(cmakeLog) ? fs.readFileSync(cmakeLog, 'utf8').trim().split('\n') : []);
    const libraries = ['libcathook.so', 'libcathooktextmode.so', 'libcathook-textmode.so'].map((name) => path.join(cathookRoot, 'bin', name));
    const buildRoot = path.join(root, 'state', 'cathook');

    const planned = update('--plan');
    assert.equal(planned.code, 0, planned.out);
    assert.match(planned.out, /would build commit [0-9a-f]{7} of .*pastedhook \(uncommitted changes left out\)/);
    assert.match(planned.out, /would run cmake --build /);
    assert.deepEqual(cmakeCalls(), [], '--plan runs no build');
    assert.ok(!fs.existsSync(buildRoot) && !fs.existsSync(cathookRoot), '--plan creates nothing');

    const first = update();
    assert.equal(first.code, 0, first.out);
    assert.deepEqual(cmakeCalls(), [
        `-S ${buildRoot}/src -B ${buildRoot}/build -DVisuals_DrawType=Textmode -DEnableIPC=1`,
        `--build ${buildRoot}/build -j${os.availableParallelism()}`
    ]);
    for (const library of libraries) {
        assert.equal(fs.readFileSync(library, 'utf8'), 'fake cathook v1');
        assert.equal(fs.statSync(library).mode & 0o777, 0o755);
    }
    assert.match(first.out, /installed .* as libcathook\.so, libcathooktextmode\.so, libcathook-textmode\.so/);
    assert.equal(git(source, 'status', '--porcelain', '--ignored'), '', 'the source tree is untouched');

    const again = update();
    assert.equal(again.code, 0, again.out);
    assert.equal(cmakeCalls().filter((line) => line.startsWith('-S')).length, 1, 'configured once');
    assert.match(again.out, /already has this build/);

    commit(source, { 'version.txt': 'v2\n' }, 'v2');
    const newer = update();
    assert.equal(newer.code, 0, newer.out);
    assert.equal(fs.readFileSync(libraries[1], 'utf8'), 'fake cathook v2');
    fs.rmSync(root, { recursive: true, force: true });
});
