import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './setup.js';

export const CATHOOK_LIBRARY_NAMES = Object.freeze(['libcathook.so', 'libcathooktextmode.so', 'libcathook-textmode.so']);

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

function git(dir, args) {
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: result.status, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim(), error: result.error ?? null };
}

export function gitState(dir) {
    if (git(dir, ['rev-parse', '--is-inside-work-tree']).stdout !== 'true')
        return { repo: false };
    const upstream = git(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    return {
        repo: true,
        branch: git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout,
        upstream: upstream.code === 0 ? upstream.stdout : null,
        changed: git(dir, ['status', '--porcelain', '--untracked-files=no']).stdout.split('\n').filter(Boolean).length,
        head: git(dir, ['rev-parse', 'HEAD']).stdout
    };
}

export function pullFastForward(dir, { submodules = false } = {}) {
    const state = gitState(dir);
    if (!state.repo)
        return { pulled: false, note: `${dir} is not a git checkout; not pulled` };
    if (!state.upstream)
        return { pulled: false, note: `branch ${state.branch} has no upstream; not pulled` };
    if (state.changed)
        return { pulled: false, note: `${state.changed} locally changed file(s); not pulled (commit or stash them first, as the old ./update asked)` };
    const pull = git(dir, ['pull', '--ff-only', '--no-rebase']);
    if (pull.code !== 0)
        return { pulled: false, failed: true, note: `git pull --ff-only refused in ${dir}, so nothing changed there: ${(pull.stderr || pull.stdout).split('\n').slice(-3).join(' ')}` };
    const head = gitState(dir).head;
    if (head === state.head)
        return { pulled: false, note: `${state.branch} is up to date with ${state.upstream}` };
    if (submodules) {
        const sub = git(dir, ['submodule', 'update', '--init', '--recursive']);
        if (sub.code !== 0)
            return { pulled: true, failed: true, before: state.head, head, note: `pulled ${state.head.slice(0, 7)}..${head.slice(0, 7)}, but git submodule update failed: ${sub.stderr.split('\n').slice(-2).join(' ')}` };
    }
    return { pulled: true, before: state.head, head, note: `pulled ${state.head.slice(0, 7)}..${head.slice(0, 7)} from ${state.upstream}` };
}

export function describePull(dir) {
    const state = gitState(dir);
    if (!state.repo)
        return `${dir} is not a git checkout; would not pull`;
    if (!state.upstream)
        return `branch ${state.branch} has no upstream; would not pull`;
    if (state.changed)
        return `${state.changed} locally changed file(s); would not pull (commit or stash them first)`;
    return `would run git pull --ff-only on ${state.branch} from ${state.upstream}`;
}

export function cathookSourceCandidates(config, repoRoot = REPO_ROOT) {
    if (config.paths.cathook_source)
        return [config.paths.cathook_source];
    return [path.join(repoRoot, 'pastedhook'), path.join(repoRoot, '..', 'pastedhook')];
}

export function findCathookSource(config, repoRoot = REPO_ROOT) {
    const found = cathookSourceCandidates(config, repoRoot).find((dir) => fs.existsSync(path.join(dir, 'CMakeLists.txt')));
    return found ? fs.realpathSync(found) : null;
}

export function syncBuildCopy(source, buildRoot) {
    const head = git(source, ['rev-parse', 'HEAD']);
    if (head.code !== 0)
        return { ok: false, note: `${source} has no commit to build` };
    const copy = path.join(buildRoot, 'src');
    if (!fs.existsSync(path.join(copy, '.git'))) {
        fs.mkdirSync(buildRoot, { recursive: true });
        const clone = spawnSync('git', ['clone', '--quiet', '--no-checkout', source, copy], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
        if (clone.status !== 0)
            return { ok: false, note: `git clone ${source} failed: ${(clone.stderr ?? '').trim().split('\n').slice(-2).join(' ')}` };
    }
    const before = git(copy, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).stdout;
    const fetch = git(copy, ['fetch', '--quiet', '--no-tags', source, 'HEAD']);
    if (fetch.code !== 0)
        return { ok: false, note: `git fetch from ${source} failed: ${fetch.stderr.split('\n').slice(-2).join(' ')}` };
    const fetched = git(copy, ['rev-parse', 'FETCH_HEAD']).stdout;
    if (fetched !== head.stdout)
        return { ok: false, note: `${source} moved to another commit while it was being copied; run update again` };
    const checkout = git(copy, ['checkout', '--quiet', '--force', '--detach', fetched]);
    if (checkout.code !== 0)
        return { ok: false, note: `git checkout ${fetched.slice(0, 7)} in ${copy} failed: ${checkout.stderr.split('\n').slice(-2).join(' ')}` };
    const populated = fs.readdirSync(copy).some((entry) => entry !== '.git');
    return { ok: populated, commit: fetched, note: populated ? `building commit ${fetched.slice(0, 7)} of ${source} in its own copy ${copy}${before && before !== fetched ? ` (was ${before.slice(0, 7)})` : ''}` : `checkout of ${fetched.slice(0, 7)} left ${copy} empty` };
}

export function cathookBuildSteps(buildRoot, jobs = os.availableParallelism()) {
    const source = path.join(buildRoot, 'src');
    const buildDir = path.join(buildRoot, 'build');
    let configured = false;
    try {
        configured = /^Visuals_DrawType:STRING=Textmode$/m.test(fs.readFileSync(path.join(buildDir, 'CMakeCache.txt'), 'utf8'));
    } catch {
    }
    return [
        ...(configured ? [] : [['cmake', '-S', source, '-B', buildDir, '-DVisuals_DrawType=Textmode', '-DEnableIPC=1']]),
        ['cmake', '--build', buildDir, `-j${jobs}`]
    ];
}

export function builtCathookLibrary(buildRoot) {
    const file = path.join(buildRoot, 'build', 'bin', 'libcathook.so');
    return fs.existsSync(file) ? file : null;
}

export function cathookTargets(cathookRoot) {
    return CATHOOK_LIBRARY_NAMES.map((name) => path.join(cathookRoot, 'bin', name));
}

function sameBytes(a, b) {
    try {
        const left = fs.statSync(a);
        const right = fs.statSync(b);
        return left.size === right.size && fs.readFileSync(a).equals(fs.readFileSync(b));
    } catch {
        return false;
    }
}

export function staleTargets(library, cathookRoot) {
    return cathookTargets(cathookRoot).filter((target) => !sameBytes(library, target));
}

export function writableDirectory(dir) {
    let current = path.resolve(dir);
    while (!fs.existsSync(current) && path.dirname(current) !== current)
        current = path.dirname(current);
    try {
        fs.accessSync(current, fs.constants.W_OK);
        return fs.statSync(current).isDirectory();
    } catch {
        return false;
    }
}

export function installCathook(library, targets) {
    for (const target of targets) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
        fs.copyFileSync(library, temp);
        fs.chmodSync(temp, 0o755);
        fs.renameSync(temp, target);
    }
}

export function sudoInstallSteps(sudo, library, targets) {
    return targets.map((target) => [sudo, 'install', '-D', '-m', '0755', library, target]);
}
