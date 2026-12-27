import fs from 'node:fs';
import path from 'node:path';
import { botHome, botName } from './paths.js';
import { steamRootReady, steamRuntimeScript } from './steam.js';
import { tf2OverlayPath } from './game.js';
import { withDiscord } from './discord.js';
import { parseVdf, stringifyVdf } from './vdf.js';

export const STEAM_LOCAL_DIRS = Object.freeze(['appcache', 'config', 'logs', 'package', 'userdata']);
export const STEAM_PRIVATE_FILES = Object.freeze(['local.vdf']);
const STEAM_SKIP = new Set([...STEAM_LOCAL_DIRS, ...STEAM_PRIVATE_FILES, 'registry.vdf', 'steamapps', 'steamapps_old']);
const AUTOEXEC_FILES = Object.freeze(['cat_autoexec.cfg', 'cat_autoexec_textmode.cfg']);
export const AUTOEXEC_LINES = Object.freeze(['cat_ipc_connect', 'cat_load bot']);
export const LEGACY_IPC_SEGMENT = 'cathook_followbot_server';

export const VIDEOCONFIG_LINUX = [
    '"videoconfig"',
    '{',
    ...[
        ['setting.cpu_level', '0'], ['setting.gpu_level', '0'], ['setting.mat_antialias', '0'], ['setting.mat_aaquality', '0'],
        ['setting.mat_forceaniso', '0'], ['setting.mat_vsync', '0'], ['setting.mat_triplebuffered', '0'],
        ['setting.mat_grain_scale_override', '-1.000000'], ['setting.gpu_mem_level', '0'], ['setting.mem_level', '0'],
        ['setting.mat_queue_mode', '0'], ['setting.csm_quality_level', '0'], ['setting.mat_software_aa_strength', '0'],
        ['setting.mat_motion_blur_enabled', '0'], ['setting.fullscreen', '0'], ['setting.defaultres', '640'],
        ['setting.defaultresheight', '480'], ['setting.aspectratiomode', '0'], ['setting.nowindowborder', '1'],
        ['mat_hdr_level', '0'], ['mat_colorcorrection', '0'], ['VendorID', '0'], ['DeviceID', '0'], ['DXLevel_V1', '90'],
        ['AutoConfigVersion', '1'], ['ScreenDisplayIndex', '0'], ['ScreenWidth', '640'], ['ScreenHeight', '480'],
        ['ScreenWindowed', '1'], ['ScreenNoBorder', '1'], ['ScreenMSAA', '0'], ['ScreenMSAAQuality', '0'], ['MotionBlur', '0'],
        ['ShadowDepthTexture', '0'], ['VRModeAdapter', '-1'], ['ScreenMonitorGamma', '2.200000'], ['mat_forceaniso', '0'],
        ['mat_picmip', '2'], ['mat_trilinear', '0'], ['mat_vsync', '0'], ['mat_forcehardwaresync', '0'], ['mat_parallaxmap', '0'],
        ['mat_reducefillrate', '1'], ['r_lightmap_bicubic', '0'], ['r_shadowrendertotexture', '0'], ['r_rootlod', '2'],
        ['r_waterforceexpensive', '0'], ['r_waterforcereflectentities', '0'], ['mat_antialias', '0'], ['mat_aaquality', '0'],
        ['mat_specular', '0'], ['mat_bumpmap', '0']
    ].map(([key, value]) => `\t"${key}"\t\t"${value}"`),
    '}',
    ''
].join('\n');

export function videoconfigValid(text) {
    return /^\s*"videoconfig"\s*\{/.test(text)
        && !text.includes('}\nsetting.')
        && /"setting\.defaultres"\s+"640"/.test(text)
        && /"setting\.defaultresheight"\s+"480"/.test(text)
        && /"ScreenWidth"\s+"640"/.test(text)
        && /"ScreenHeight"\s+"480"/.test(text);
}

function inside(child, parent) {
    const relative = path.relative(parent, child);
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function lstat(file) {
    try {
        return fs.lstatSync(file);
    } catch (error) {
        if (error.code === 'ENOENT')
            return null;
        throw error;
    }
}

export function ensureSymlink(link, target, home) {
    if (!inside(link, home))
        throw new Error(`refusing to manage ${link}: outside bot home ${home}`);
    const status = lstat(link);
    if (status?.isSymbolicLink()) {
        if (fs.readlinkSync(link) === target)
            return false;
        fs.unlinkSync(link);
    } else if (status) {
        fs.rmSync(link, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    return true;
}

function ensureDirectory(dir, home) {
    if (!inside(dir, home) && dir !== home)
        throw new Error(`refusing to manage ${dir}: outside bot home ${home}`);
    const status = lstat(dir);
    if (status && !status.isDirectory())
        fs.rmSync(dir, { force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function withoutKey(node, key) {
    if (node === null || typeof node !== 'object')
        return node;
    return Object.fromEntries(Object.entries(node).filter(([name]) => name.toLowerCase() !== key.toLowerCase()).map(([name, value]) => [name, withoutKey(value, key)]));
}

export function privateLocalVdf(sharedRoot, steamRoot) {
    const file = path.join(steamRoot, 'local.vdf');
    const status = lstat(file);
    if (status && !status.isSymbolicLink())
        return false;
    if (status)
        fs.unlinkSync(file);
    let body;
    try {
        body = fs.readFileSync(path.join(sharedRoot, 'local.vdf'), 'utf8');
    } catch {
        return Boolean(status);
    }
    try {
        fs.writeFileSync(file, stringifyVdf(withoutKey(parseVdf(body), 'ConnectCache')), { mode: 0o600 });
    } catch {
    }
    return true;
}

export function prepareSteamLinks({ sharedRoot, steamRoot, home, log }) {
    if (!steamRootReady(sharedRoot))
        return { ready: false, reason: `shared Steam root ${sharedRoot} is not ready (needs steam.sh, ubuntu12_32/steam, ubuntu12_32/steam-runtime/run.sh)` };
    ensureDirectory(steamRoot, home);
    for (const name of STEAM_LOCAL_DIRS)
        ensureDirectory(path.join(steamRoot, name), home);
    const registry = path.join(steamRoot, 'registry.vdf');
    if (lstat(registry)?.isSymbolicLink())
        fs.unlinkSync(registry);
    let linked = 0;
    for (const entry of fs.readdirSync(sharedRoot)) {
        if (STEAM_SKIP.has(entry))
            continue;
        if (ensureSymlink(path.join(steamRoot, entry), path.join(sharedRoot, entry), home))
            linked += 1;
    }
    fs.rmSync(path.join(steamRoot, '.crash'), { force: true });
    if (privateLocalVdf(sharedRoot, steamRoot))
        log('info', `${path.join(steamRoot, 'local.vdf')} is the bot's own now, without the login cache of the shared one`);
    const dotSteam = path.join(home, '.steam');
    ensureDirectory(dotSteam, home);
    const toRoot = path.relative(dotSteam, steamRoot) || '.';
    for (const [name, target] of [
        ['bin32', 'debian-installation/ubuntu12_32'],
        ['bin64', 'debian-installation/ubuntu12_64'],
        ['bin', 'bin32'],
        ['sdk32', 'debian-installation/linux32'],
        ['steam', toRoot],
        ['root', toRoot]
    ])
        ensureSymlink(path.join(dotSteam, name), target, home);
    const ready = steamRootReady(steamRoot);
    log('info', `Steam root ${ready ? 'ready' : 'incomplete'} at ${steamRoot} (mode=links, source=${sharedRoot}, new links=${linked})`);
    return { ready, reason: ready ? null : `bot Steam root ${steamRoot} is incomplete` };
}

function writeIfChanged(file, body, mode = 0o644) {
    let current = null;
    try {
        current = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
    if (current === body) {
        if (mode === 0o600 && (fs.statSync(file).mode & 0o077))
            fs.chmodSync(file, 0o600);
        return false;
    }
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, body, { mode });
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, file);
    return true;
}

export function ensureVideoconfig(file, home) {
    const status = lstat(file);
    if (status?.isSymbolicLink())
        fs.unlinkSync(file);
    else if (status && status.size > 0 && videoconfigValid(fs.readFileSync(file, 'utf8')))
        return false;
    ensureDirectory(path.dirname(file), home);
    return writeIfChanged(file, VIDEOCONFIG_LINUX);
}

export function withRequiredLines(body, lines) {
    let next = body;
    for (const line of lines) {
        const escaped = line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`^${escaped}\\s*$`, 'm').test(next))
            continue;
        const trimmed = next.replace(/\s*$/, '');
        next = (trimmed ? trimmed + '\n' : '') + line + '\n';
    }
    return next.endsWith('\n') ? next : next + '\n';
}

export function ipcSetupLines(ipcName) {
    return ipcName && ipcName !== LEGACY_IPC_SEGMENT ? ['cat set settings.autosave false', `cat set ipc.server ${ipcName}`] : [];
}

export function withIpcServer(body, ipcName) {
    const setup = ipcSetupLines(ipcName);
    if (!setup.length)
        return body;
    const lines = body.replace(/\s*$/, '').split('\n').filter((line) => !/^\s*cat\s+set\s+(?:ipc\.server|settings\.autosave)(?:\s|$)/.test(line));
    const connect = lines.findIndex((line) => /^\s*cat_ipc_connect\s*$/.test(line));
    lines.splice(connect >= 0 ? connect : lines.length, 0, ...setup);
    return lines.join('\n').replace(/^\n+/, '') + '\n';
}

export function ensureAutoexec({ cfgDir, sharedCfgDir, home, ipcName = LEGACY_IPC_SEGMENT, discord = [] }) {
    ensureDirectory(cfgDir, home);
    let linked = 0;
    if (fs.existsSync(sharedCfgDir)) {
        for (const entry of fs.readdirSync(sharedCfgDir)) {
            if (AUTOEXEC_FILES.includes(entry))
                continue;
            if (ensureSymlink(path.join(cfgDir, entry), path.join(sharedCfgDir, entry), home))
                linked += 1;
        }
    }
    for (const name of AUTOEXEC_FILES) {
        const file = path.join(cfgDir, name);
        const status = lstat(file);
        let body = '';
        if (status?.isSymbolicLink()) {
            body = fs.readFileSync(file, 'utf8');
            fs.unlinkSync(file);
        } else if (status) {
            body = fs.readFileSync(file, 'utf8');
        } else if (fs.existsSync(path.join(sharedCfgDir, name))) {
            body = fs.readFileSync(path.join(sharedCfgDir, name), 'utf8');
        }
        writeIfChanged(file, withDiscord(withIpcServer(withRequiredLines(body, AUTOEXEC_LINES), ipcName), discord), discord.length ? 0o600 : 0o644);
    }
    return { linked };
}

export function tf2InstallReady(dir) {
    return fs.existsSync(path.join(dir, 'tf_linux64'));
}

export function prepareTf2Overlay({ sharedTf2, overlay, home, log, ipcName = LEGACY_IPC_SEGMENT, discord = [] }) {
    if (!tf2InstallReady(sharedTf2))
        return { ready: false, reason: `shared TF2 install ${sharedTf2} has no tf_linux64` };
    ensureDirectory(overlay, home);
    const overlayTf = path.join(overlay, 'tf');
    const sharedTf = path.join(sharedTf2, 'tf');
    for (const entry of fs.readdirSync(sharedTf2)) {
        if (entry === 'pup_tf2' || entry === 'tf')
            continue;
        ensureSymlink(path.join(overlay, entry), path.join(sharedTf2, entry), home);
    }
    ensureDirectory(overlayTf, home);
    if (fs.existsSync(sharedTf)) {
        for (const entry of fs.readdirSync(sharedTf)) {
            if (entry === 'videoconfig_linux.cfg' || entry === 'cfg' || entry === 'console.log')
                continue;
            ensureSymlink(path.join(overlayTf, entry), path.join(sharedTf, entry), home);
        }
    }
    if (lstat(path.join(overlayTf, 'console.log'))?.isSymbolicLink())
        fs.unlinkSync(path.join(overlayTf, 'console.log'));
    ensureVideoconfig(path.join(overlayTf, 'videoconfig_linux.cfg'), home);
    ensureAutoexec({ cfgDir: path.join(overlayTf, 'cfg'), sharedCfgDir: path.join(sharedTf, 'cfg'), home, ipcName, discord });
    const ready = tf2InstallReady(overlay);
    log('info', `TF2 overlay ${ready ? 'ready' : 'incomplete'} at ${overlay} (shared install ${sharedTf2}); autoexec: ${[...ipcSetupLines(ipcName), ...AUTOEXEC_LINES, ...(discord.length ? ['Discord webhook settings'] : [])].join(' + ')}`);
    return { ready, reason: ready ? null : `TF2 overlay ${overlay} is incomplete` };
}

export const STEAM_SDK64_SOURCES = Object.freeze(['linux64', 'ubuntu12_64']);

export function ensureSteamSdk64({ steamRoot, home, log }) {
    const source = STEAM_SDK64_SOURCES.map((name) => path.join(steamRoot, name)).find((dir) => fs.existsSync(path.join(dir, 'steamclient.so')));
    if (!source)
        return { ready: false, reason: `no 64-bit steamclient.so in ${STEAM_SDK64_SOURCES.map((name) => path.join(steamRoot, name)).join(' or ')}; TF2 needs it as ~/.steam/sdk64/steamclient.so` };
    const real = fs.realpathSync(source);
    const target = path.join(home, '.steam', 'sdk64');
    const status = lstat(target);
    try {
        if (status?.isDirectory() && fs.statSync(path.join(target, 'steamclient.so')).size === fs.statSync(path.join(real, 'steamclient.so')).size)
            return { ready: true, reason: null };
    } catch {
    }
    ensureDirectory(path.dirname(target), home);
    if (!inside(target, home))
        throw new Error(`refusing to manage ${target}: outside bot home ${home}`);
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(real, target, { recursive: true, dereference: true });
    const ready = fs.existsSync(path.join(target, 'steamclient.so'));
    log('info', `Steam sdk64 ${ready ? 'ready' : 'incomplete'} at ${target} (copied from ${real}, as bot.js did)`);
    return { ready, reason: ready ? null : `steamclient.so missing in ${target} after copying ${real}` };
}

export function prepareSteamOverlayLink({ merged, steamRoot, home, log }) {
    ensureSymlink(steamRoot, merged, home);
    const dotSteam = path.join(home, '.steam');
    ensureDirectory(dotSteam, home);
    const toRoot = path.relative(dotSteam, steamRoot) || '.';
    for (const name of ['steam', 'root'])
        ensureSymlink(path.join(dotSteam, name), toRoot, home);
    const ready = steamRootReady(steamRoot);
    log('info', `Steam root ${ready ? 'ready' : 'incomplete'} at ${steamRoot} (mode=overlay, merged=${merged})`);
    return { ready, reason: ready ? null : `overlay ${merged} does not hold a ready Steam root` };
}

export function prepareBotHome(config, botId, { log = () => {}, discord = [] } = {}) {
    const home = botHome(config, botId);
    fs.mkdirSync(config.paths.instances_dir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
    const steamRoot = path.join(home, '.local/share/Steam');
    let steam = { ready: steamRootReady(steamRoot), reason: null };
    if (config.steam.seed_mode === 'links')
        steam = prepareSteamLinks({ sharedRoot: config.steam.shared_root, steamRoot, home, log });
    else
        steam = prepareSteamOverlayLink({ merged: path.join(config.steam.overlay_dir, botName(botId), 'merged'), steamRoot, home, log });
    const sdk64 = steam.ready ? ensureSteamSdk64({ steamRoot, home, log }) : { ready: false, reason: 'the bot Steam root is not ready' };
    let tf2 = { ready: false, reason: 'game.tf2_overlay is off' };
    if (config.game.tf2_overlay)
        tf2 = prepareTf2Overlay({ sharedTf2: config.game.tf2_path, overlay: tf2OverlayPath(home), home, log, ipcName: config.ipc.name, discord });
    else
        ensureVideoconfig(path.join(home, 'videoconfig_linux.cfg'), home);
    return {
        home,
        steamRoot,
        steamReady: steam.ready,
        steamReason: steam.reason,
        sdk64Ready: sdk64.ready,
        sdk64Reason: sdk64.reason,
        overlayReady: tf2.ready,
        overlayReason: tf2.reason,
        runtimeScript: steamRuntimeScript(steamRoot)
    };
}
