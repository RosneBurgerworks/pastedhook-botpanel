import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { V2_ROOT } from './dryrun.js';
import { expandHome } from './paths.js';
import { parseBotSelection } from '../web/view.js';
import { blockSteamUpdates } from './steam.js';

export const REPO_ROOT = path.resolve(V2_ROOT, '..');
export const REPO_HELPER = path.join(V2_ROOT, 'helper', 'catpanel-root');
export const IPC_DIR = path.join(V2_ROOT, 'ipc');
export const DEFAULT_IPCD = path.join(IPC_DIR, 'build', 'catpanel-ipcd');
export const SUDOERS_FILE = '/etc/sudoers.d/catpanel';
export const SETUP_PORT = 7656;

export const NETWORK_MODES = Object.freeze({
    vpn: { isolate: true, require_vpn: true, label: 'own network namespace through a VPN; a bot does not start without one' },
    'no-vpn': { isolate: true, require_vpn: false, label: 'own network namespace out through the default route, with this host\'s IP address' },
    host: { isolate: false, require_vpn: false, label: 'no namespace; the bots share the host network' }
});

export function networkMode(network) {
    return Object.entries(NETWORK_MODES).find(([, mode]) => mode.isolate === network.isolate && mode.require_vpn === network.require_vpn)?.[0] ?? null;
}

export function accountsDefault(fileConfig, { home = os.homedir(), repoRoot = REPO_ROOT } = {}) {
    const configured = fileConfig.paths?.accounts_file;
    if (configured)
        return expandHome(configured, home);
    const repoFile = path.join(repoRoot, 'accounts.txt');
    if (fs.existsSync(repoFile))
        return repoFile;
    return path.join(home, '.config', 'catpanel', 'accounts.txt');
}

export function parseBots(text) {
    const value = String(text).trim();
    if (value === '' || value === 'none')
        return [];
    const parsed = parseBotSelection(value);
    if (parsed.error)
        throw new Error(parsed.error);
    return parsed.ids;
}

export function parsePort(text) {
    const port = Number(String(text).trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error(`the web port must be 1..65535, not ${text}`);
    return port;
}

export function setupConfig(fileConfig, { accountsFile, network, port, bots, count = null }) {
    if (!NETWORK_MODES[network])
        throw new Error(`network must be ${Object.keys(NETWORK_MODES).join(', ')}, not ${network}`);
    const next = structuredClone(fileConfig);
    const set = (section, values) => {
        next[section] = { ...(next[section] ?? {}), ...values };
    };
    set('paths', { accounts_file: accountsFile });
    set('network', { isolate: NETWORK_MODES[network].isolate, require_vpn: NETWORK_MODES[network].require_vpn });
    set('web', { port });
    set('bots', { autostart: bots, real_launch: true, count: count ?? Math.max(Number(fileConfig.bots?.count ?? 0), ...bots, 0) });
    return next;
}

export function configChanges(before, after) {
    const changes = [];
    for (const [section, keys] of Object.entries({ paths: ['accounts_file'], network: ['isolate', 'require_vpn'], web: ['port'], bots: ['autostart', 'real_launch', 'count'] })) {
        for (const key of keys) {
            const old = before[section]?.[key];
            const value = after[section]?.[key];
            if (JSON.stringify(old) !== JSON.stringify(value))
                changes.push(`${section}.${key}: ${old === undefined ? '(default)' : JSON.stringify(old)} -> ${JSON.stringify(value)}`);
        }
    }
    return changes;
}

export function writeConfigFile(file, object) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(object, null, 2)}\n`, { mode: 0o644 });
    fs.renameSync(temp, file);
}

export function sudoersRule(user, helperPath) {
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user))
        throw new Error(`cannot write a sudoers rule for the user name ${JSON.stringify(user)}`);
    if (!/^\/[A-Za-z0-9._/-]+$/.test(helperPath) || helperPath.includes('..'))
        throw new Error(`unsafe root helper path ${helperPath}`);
    return `${user} ALL=(root) NOPASSWD: ${helperPath}\n`;
}

export function rootSteps({ sudo, helperPath, ruleFile, repoHelper = REPO_HELPER }) {
    return [
        { what: `install the root helper as ${helperPath}`, argv: [sudo, 'install', '-D', '-o', 'root', '-g', 'root', '-m', '0755', repoHelper, helperPath] },
        { what: 'check the sudoers rule', argv: [sudo, 'visudo', '-c', '-q', '-f', ruleFile] },
        { what: `install the sudoers rule as ${SUDOERS_FILE}`, argv: [sudo, 'install', '-o', 'root', '-g', 'root', '-m', '0440', ruleFile, SUDOERS_FILE] }
    ];
}

export function needsBuild(binary = DEFAULT_IPCD, sourceDir = IPC_DIR) {
    let built;
    try {
        built = fs.statSync(binary).mtimeMs;
    } catch {
        return true;
    }
    return ['catpanel-ipcd.cpp', 'layout.hpp', 'Makefile'].some((name) => {
        try {
            return fs.statSync(path.join(sourceDir, name)).mtimeMs > built;
        } catch {
            return false;
        }
    });
}

export function ensureIpcd(config, { quiet = false, log = console.log } = {}) {
    if (config.ipc.binary !== DEFAULT_IPCD) {
        if (!quiet)
            log(`IPC server: ${config.ipc.binary} (ipc.binary is set, so catpanel does not build it)`);
        return true;
    }
    if (!needsBuild()) {
        if (!quiet)
            log(`IPC server: ${DEFAULT_IPCD} is up to date`);
        return true;
    }
    log('IPC server: building catpanel-ipcd (make -C v2/ipc)');
    const result = spawnSync('make', ['-s', '-C', IPC_DIR], { stdio: ['ignore', 'inherit', 'inherit'] });
    if (result.status !== 0) {
        log(`IPC server: the build failed (${result.error ? result.error.message : `exit ${result.status}`}); it needs make and g++`);
        return false;
    }
    return true;
}

export function commandLink({ home = os.homedir(), envPath = process.env.PATH ?? '', target }) {
    const dir = path.join(home, '.local', 'bin');
    const link = path.join(dir, 'catpanel');
    if (!envPath.split(':').includes(dir))
        return { link, state: 'not_on_path', dir };
    let stat = null;
    try {
        stat = fs.lstatSync(link);
    } catch {
    }
    if (!stat)
        return { link, state: 'missing' };
    if (stat.isSymbolicLink() && fs.readlinkSync(link) === target)
        return { link, state: 'done' };
    return { link, state: 'taken' };
}

export const ROOT_CONF = '/etc/catpanel/root.conf';
export const SEED_EXCLUDES = Object.freeze(['steamapps', 'steamapps_old', 'userdata', 'config', 'logs', 'appcache', 'local.vdf']);

export function rootConfEntries(config, { home = os.homedir() } = {}) {
    const wanted = [
        ['OVERLAY_ROOT', config.steam.overlay_dir, '/opt/cathook/steam-overlays'],
        ['SHARED_STEAM', config.steam.shared_root, '/opt/catbot-shared-steam'],
        ['INSTANCES_DIR', config.paths.instances_dir, path.join(home, '.local/state/catpanel/instances')],
        ['STEAMAPPS_SOURCE', config.steam.steamapps_source, path.join(home, '.steam/steam/steamapps')]
    ];
    return wanted.filter(([, value, builtIn]) => value && path.resolve(value) !== builtIn).map(([key, value]) => [key, path.resolve(value)]);
}

export function rootConfBody(entries) {
    return entries.length ? `# Written by catpanel setup: paths the root helper uses instead of its built-in ones.\n${entries.map(([key, value]) => `${key}=${value}`).join('\n')}\n` : '';
}

export function hostSteamRoot({ home = os.homedir(), ready = (dir) => fs.existsSync(path.join(dir, 'steam.sh')) && fs.existsSync(path.join(dir, 'ubuntu12_32')) } = {}) {
    for (const candidate of [path.join(home, '.steam/steam'), path.join(home, '.local/share/Steam'), path.join(home, '.steam/debian-installation')]) {
        try {
            const real = fs.realpathSync(candidate);
            if (ready(real))
                return real;
        } catch {
        }
    }
    return null;
}

export function copySteamSeed(source, target, { blockUpdates = false } = {}) {
    fs.mkdirSync(target, { recursive: true, mode: 0o755 });
    for (const entry of fs.readdirSync(source)) {
        if (SEED_EXCLUDES.includes(entry))
            continue;
        fs.cpSync(path.join(source, entry), path.join(target, entry), { recursive: true, force: true, preserveTimestamps: true, verbatimSymlinks: true });
    }
    const steamapps = path.join(target, 'steamapps');
    fs.rmSync(steamapps, { force: true });
    fs.symlinkSync(fs.realpathSync(path.join(source, 'steamapps')), steamapps);
    if (blockUpdates)
        blockSteamUpdates(target);
}
