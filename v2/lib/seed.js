import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { blockSteamUpdates, steamInstalledVersion, steamRootReady } from './steam.js';
import { findExecutable } from './network.js';

export const SEED_BACKUP_EXCLUDES = Object.freeze(['steamapps', 'steamapps_old', 'logs', 'local.vdf', 'userdata', 'config', 'appcache']);
const ARCHIVE = /^steam-seed-([0-9A-Za-z._-]+)\.tar\.(zst|gz)$/;

export function seedVersion(root) {
    return steamInstalledVersion([path.join(root, 'package')])?.version ?? null;
}

export function seedArchives(dir) {
    let names;
    try {
        names = fs.readdirSync(dir);
    } catch {
        return [];
    }
    return names.filter((name) => ARCHIVE.test(name)).map((name) => {
        const file = path.join(dir, name);
        const stat = fs.statSync(file);
        return { file, version: ARCHIVE.exec(name)[1], bytes: stat.size, at: stat.mtime.toISOString() };
    }).sort((a, b) => b.at.localeCompare(a.at));
}

export function backupSeed({ root, dir, file = null, zstd = Boolean(findExecutable('zstd')), run = spawnSync }) {
    if (!steamRootReady(root))
        throw new Error(`${root} is not a Steam install (steam.sh, ubuntu12_32/steam, ubuntu12_32/steam-runtime/run.sh)`);
    const version = seedVersion(root);
    const compressed = file ? file.endsWith('.zst') : zstd;
    const target = file ? path.resolve(file) : path.join(dir, `steam-seed-${version ?? 'unknown'}.tar.${compressed ? 'zst' : 'gz'}`);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, '', { mode: 0o600 });
    const name = path.basename(root);
    const args = ['-C', path.dirname(path.resolve(root)), ...SEED_BACKUP_EXCLUDES.map((entry) => `--exclude=${name}/${entry}`), compressed ? '--zstd' : '--gzip', '-cf', temporary, name];
    const result = run('tar', args, { stdio: ['ignore', 'inherit', 'inherit'] });
    if (result.status !== 0) {
        fs.rmSync(temporary, { force: true });
        throw new Error(`tar failed (${result.error ? result.error.message : `exit ${result.status}`}); no backup was written`);
    }
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, target);
    return { file: target, version, bytes: fs.statSync(target).size };
}

export function restoreSeed({ file, root, steamapps = null, blockUpdates = true, run = spawnSync }) {
    if (fs.existsSync(root) && fs.readdirSync(root).length)
        throw new Error(`${root} is not empty, so nothing was restored; move it away first`);
    fs.mkdirSync(root, { recursive: true, mode: 0o755 });
    const result = run('tar', ['-C', root, '--strip-components=1', '--no-same-owner', file.endsWith('.zst') ? '--zstd' : '--gzip', '-xf', file], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (result.status !== 0)
        throw new Error(`tar failed (${result.error ? result.error.message : `exit ${result.status}`}) while restoring ${file}`);
    const link = path.join(root, 'steamapps');
    fs.rmSync(link, { force: true });
    if (steamapps && fs.existsSync(steamapps))
        fs.symlinkSync(fs.realpathSync(steamapps), link);
    if (blockUpdates)
        blockSteamUpdates(root);
    return { version: seedVersion(root), ready: steamRootReady(root) };
}
