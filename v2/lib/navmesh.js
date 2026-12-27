import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const NAV_DIR = 'nav meshes';
export const NAV_NAME = /^[A-Za-z0-9_.-]{1,120}\.nav$/;
export const NAV_LIMIT = 64 * 1024 * 1024;

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

function git(dir, args) {
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: result.status, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
}

function lastLines(text, count = 2) {
    return text.split('\n').slice(-count).join(' ');
}

export function navmeshMapsDir(config, tf2Ready = (dir) => fs.existsSync(path.join(dir, 'tf_linux64'))) {
    if (config.navmesh.maps_dir)
        return config.navmesh.maps_dir;
    const tf2 = tf2Ready(config.game.tf2_path) ? config.game.tf2_path : path.join(config.steam.steamapps_source, 'common', 'Team Fortress 2');
    return path.join(tf2, 'tf', 'maps');
}

export function syncNavmeshCheckout(config, { plan = false, fetch = true } = {}) {
    const dir = config.navmesh.checkout_dir;
    const { repository, branch } = config.navmesh;
    if (!fs.existsSync(path.join(dir, '.git'))) {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length)
            return { usable: false, note: `${dir} exists and is not a git checkout; navmeshes not updated (move it away, or set navmesh.checkout_dir)` };
        if (!fetch)
            return { usable: false, note: `no checkout in ${dir} yet, and fetching is off (--no-pull)` };
        if (plan)
            return { usable: false, note: `would clone ${repository} (${branch}, depth 1) into ${dir}` };
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        const clone = spawnSync('git', ['clone', '--quiet', '--depth', '1', '--branch', branch, '--', repository, dir], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
        if (clone.status !== 0)
            return { usable: false, failed: true, note: `git clone ${repository} failed: ${lastLines((clone.stderr ?? '').trim())}` };
        return { usable: true, note: `cloned ${repository} (${branch}) into ${dir} at ${git(dir, ['rev-parse', '--short', 'HEAD']).stdout}` };
    }
    const head = git(dir, ['rev-parse', 'HEAD']).stdout;
    if (!fetch)
        return { usable: true, note: `${dir} at ${head.slice(0, 7)}, not fetched (--no-pull)` };
    const changed = git(dir, ['status', '--porcelain', '--untracked-files=no']).stdout.split('\n').filter(Boolean).length;
    if (changed)
        return { usable: true, failed: true, note: `${dir} has ${changed} locally changed file(s), so it was not updated; its current files are copied` };
    if (plan)
        return { usable: true, note: `would fetch ${repository} (${branch}) into ${dir}, now at ${head.slice(0, 7)}, and reset it to that` };
    const fetched = git(dir, ['fetch', '--quiet', '--depth', '1', '--no-tags', '--', repository, branch]);
    if (fetched.code !== 0)
        return { usable: true, failed: true, note: `git fetch ${repository} failed, so ${dir} stays at ${head.slice(0, 7)}: ${lastLines(fetched.stderr)}` };
    const target = git(dir, ['rev-parse', 'FETCH_HEAD']).stdout;
    if (target === head)
        return { usable: true, note: `${dir} is up to date (${head.slice(0, 7)})` };
    const reset = git(dir, ['reset', '--quiet', '--hard', target]);
    if (reset.code !== 0)
        return { usable: true, failed: true, note: `git reset to ${target.slice(0, 7)} failed in ${dir}: ${lastLines(reset.stderr)}` };
    return { usable: true, note: `updated ${dir} ${head.slice(0, 7)}..${target.slice(0, 7)}` };
}

export function navmeshFiles(checkout) {
    const dir = path.join(checkout, NAV_DIR);
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
            return { dir, files: [], skipped: [], missing: true };
        throw error;
    }
    const files = [];
    const skipped = [];
    for (const entry of entries) {
        if (!entry.name.endsWith('.nav'))
            continue;
        const file = path.join(dir, entry.name);
        if (!NAV_NAME.test(entry.name) || !entry.isFile() || fs.lstatSync(file).size > NAV_LIMIT) {
            skipped.push(entry.name);
            continue;
        }
        files.push(file);
    }
    return { dir, files: files.sort(), skipped: skipped.sort(), missing: false };
}

function sameFile(a, b) {
    try {
        const left = fs.statSync(a);
        const right = fs.lstatSync(b);
        return right.isFile() && left.size === right.size && fs.readFileSync(a).equals(fs.readFileSync(b));
    } catch {
        return false;
    }
}

export function staleNavmeshes(files, mapsDir) {
    return files.filter((file) => !sameFile(file, path.join(mapsDir, path.basename(file))));
}

export function copyNavmeshes(files, mapsDir) {
    for (const file of files) {
        const target = path.join(mapsDir, path.basename(file));
        const temporary = path.join(mapsDir, `.${path.basename(file)}.${process.pid}.tmp`);
        fs.copyFileSync(file, temporary);
        fs.chmodSync(temporary, 0o644);
        fs.renameSync(temporary, target);
    }
    return files.length;
}

export function sudoNavmeshSteps(sudo, files, mapsDir) {
    return files.length ? [[sudo, 'install', '-m', '0644', '-t', mapsDir, '--', ...files]] : [];
}
