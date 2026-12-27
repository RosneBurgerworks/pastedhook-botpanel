import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from './paths.js';
import { splitOptions } from './shell.js';

export const STEAM_PATTERNS = Object.freeze({
    clientInitialized: ['System startup time:'],
    logonOk: [
        /RecvMsgClientLogOnResponse\(\)\s*:\s*\[U:1:(\d+)\]\s*'OK'/i,
        /\[Logged On,[^\]]*\]\s*\[U:1:(\d+)\]\s*RecvMsgClientLogOnResponse\(\)\s*:\s*processing complete/i
    ],
    accountDisabled: [
        /account disabled/i,
        /k_EResultAccountDisabled/i,
        /LogonFailure[^\n]{0,80}AccountDisabled/i,
        /RecvMsgClientLogOnResponse\(\)[^\n]{0,160}AccountDisabled/i
    ],
    invalidPassword: [
        /LogonFailure Invalid Password/i,
        /ConnectionDisconnected\(.*Invalid Password/i,
        /SteamServerConnectFailure_t Invalid Password/i,
        /SetLoginState:.*Invalid Password/i,
        /login error\s*:?\s*5\b/i,
        /login error\s*:?\s*e5\b/i
    ],
    resetFatal: [
        'Error: Couldn\'t set up the Steam Runtime.',
        'Error: You are missing the following 32-bit libraries, and Steam may not run:',
        /Failed to load .*\.so: cannot open shared object file/
    ],
    startupFatal: [
        'LD_LIBRARY_PATH: unbound variable'
    ],
    updateDownload: [' Downloading update ('],
    xClientCap: [/Maximum number of clients reached/i]
});

export const STEAM_LOG_FILES = Object.freeze(['connection_log.txt', 'console_log.txt', 'steamui_login.txt', 'bootstrap_log.txt']);

function matches(pattern, line) {
    return typeof pattern === 'string' ? line.includes(pattern) : pattern.test(line);
}

export function classifySteamLine(line) {
    const text = String(line);
    if (STEAM_PATTERNS.accountDisabled.some((pattern) => matches(pattern, text)))
        return { kind: 'account_disabled' };
    if (STEAM_PATTERNS.invalidPassword.some((pattern) => matches(pattern, text)))
        return { kind: 'auth_invalid' };
    for (const pattern of STEAM_PATTERNS.resetFatal) {
        if (matches(pattern, text))
            return { kind: 'steam_fatal', reason: String(pattern), reset: true };
    }
    for (const pattern of STEAM_PATTERNS.startupFatal) {
        if (matches(pattern, text))
            return { kind: 'steam_fatal', reason: pattern };
    }
    if (STEAM_PATTERNS.updateDownload.some((pattern) => matches(pattern, text)))
        return { kind: 'steam_update_download' };
    if (STEAM_PATTERNS.xClientCap.some((pattern) => matches(pattern, text)))
        return { kind: 'x_client_cap' };
    for (const pattern of STEAM_PATTERNS.logonOk) {
        const match = pattern.exec(text);
        if (match)
            return { kind: 'logon_ok', steamid32: Number.parseInt(match[1], 10) };
    }
    if (STEAM_PATTERNS.clientInitialized.some((pattern) => matches(pattern, text)))
        return { kind: 'client_initialized' };
    return null;
}

export function createSteamProgress({ ready = false } = {}) {
    const seen = { logonOk: ready, initialized: ready, steamid32: null, reported: ready };
    return {
        seen,
        observe(line) {
            const result = classifySteamLine(line);
            if (!result)
                return null;
            if (result.kind === 'logon_ok') {
                seen.logonOk = true;
                seen.steamid32 = result.steamid32;
            } else if (result.kind === 'client_initialized') {
                seen.initialized = true;
            } else {
                return result;
            }
            if (seen.logonOk && seen.initialized && !seen.reported) {
                seen.reported = true;
                return { kind: 'steam_ready', steamid32: seen.steamid32 };
            }
            return null;
        }
    };
}

export function txtmodeLibraryCandidates(steam, cathookRoot) {
    return [
        steam.txtmode.library,
        path.join(cathookRoot, 'botpanel/cat-steamtxtmode/bin/lib64/libcatsteamtxtmode.so'),
        steam.txtmode.library64,
        path.join(cathookRoot, 'botpanel/cat-steamtxtmode/bin/libx64/libcatsteamtxtmode.so'),
        path.join(cathookRoot, 'lib64/libcatsteamtxtmode.so')
    ].filter(Boolean);
}

export function steamPreloadValue({ txtmodeEnabled, shimCandidates, extraPreload, exists = fs.existsSync }) {
    const entries = [];
    const push = (entry) => {
        if (entry && !entries.includes(entry) && exists(entry))
            entries.push(entry);
    };
    if (txtmodeEnabled)
        shimCandidates.forEach(push);
    extraPreload.forEach(push);
    return entries.join(':');
}

export function steamArgs({ launcher, vgui, windowOptions }) {
    return [launcher, ...(vgui ? ['-vgui'] : []), ...splitOptions(windowOptions)];
}

export function steamSessionSpec(config, context) {
    const steam = config.steam;
    return {
        firejail: config.jail.firejail,
        dns: config.network.dns,
        netns: config.network.isolate ? `catbotns${context.botId}` : null,
        home: context.botHome,
        privateDev: config.jail.private_dev,
        readWrite: config.jail.read_write,
        jailName: context.jailName,
        display: context.display,
        xauthority: context.xauthority || '',
        skipDbusRunSession: steam.skip_dbus_run_session,
        headlessGraphics: steam.headless_graphics && !config.display.visible,
        ldLibraryPath: steam.ld_library_path,
        steamPreload: context.steamPreload,
        txtmode: {
            enabled: steam.txtmode.enabled,
            hideWindows: steam.txtmode.hide_windows,
            dropDraws: steam.txtmode.drop_draws,
            frameIntervalUs: steam.txtmode.frame_interval_us
        },
        webhelper: {
            trim: steam.webhelper.trim,
            single: steam.webhelper.single,
            nosandbox: steam.webhelper.nosandbox
        },
        steamArgs: steamArgs({
            launcher: expandHome(steam.launcher, context.jailHome),
            vgui: steam.vgui,
            windowOptions: steam.window_options
        }),
        credentials: context.account ? { login: context.account.login, password: config.steam.cached_login ? '' : context.account.password() } : null
    };
}

export function steamRootReady(steamRoot, exists = fs.existsSync) {
    return Boolean(steamRoot)
        && exists(path.join(steamRoot, 'steam.sh'))
        && exists(path.join(steamRoot, 'ubuntu12_32/steam'))
        && exists(path.join(steamRoot, 'ubuntu12_32/steam-runtime/run.sh'));
}

export function steamRuntimeScript(steamRoot, exists = fs.existsSync) {
    for (const candidate of ['ubuntu12_32/steam-runtime/run.sh', 'ubuntu12_64/steam-runtime/run.sh', 'linux64/steam-runtime/run.sh']) {
        const full = path.join(steamRoot, candidate);
        if (exists(full))
            return full;
    }
    return null;
}

export const WEBHELPER_CACHE_DIRS = Object.freeze(['config/htmlcache', 'config/cefdata', 'config/overlayhtmlcache', 'appcache/httpcache', 'appcache/cefdata']);

export function realInside(file, roots) {
    let real;
    try {
        real = fs.realpathSync(file);
    } catch {
        return null;
    }
    for (const root of roots) {
        let base;
        try {
            base = fs.realpathSync(root);
        } catch {
            continue;
        }
        if (real === base || real.startsWith(base + path.sep))
            return real;
    }
    return null;
}

export function clearSteamLogs(steamRoot, roots) {
    const logs = path.join(steamRoot, 'logs');
    const removed = [];
    const dir = realInside(logs, roots);
    if (!dir)
        return { removed, skipped: fs.existsSync(logs) ? `${logs} is outside the bot's own directories` : null };
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if ((entry.isFile() || entry.isSymbolicLink()) && /\.(?:txt|log)$/.test(entry.name)) {
            fs.rmSync(path.join(dir, entry.name), { force: true });
            removed.push(`logs/${entry.name}`);
        }
    }
    const errorLog = path.join(steamRoot, 'error.log');
    if (fs.lstatSync(errorLog, { throwIfNoEntry: false })?.isFile() && realInside(errorLog, roots)) {
        fs.rmSync(errorLog, { force: true });
        removed.push('error.log');
    }
    return { removed, skipped: null };
}

export function clearWebhelperCaches(steamRoot, roots) {
    const removed = [];
    for (const relative of WEBHELPER_CACHE_DIRS) {
        const target = path.join(steamRoot, relative);
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!stat)
            continue;
        if (stat.isSymbolicLink()) {
            if (realInside(path.dirname(target), roots)) {
                fs.unlinkSync(target);
                removed.push(relative);
            }
            continue;
        }
        const real = realInside(target, roots);
        if (real) {
            fs.rmSync(real, { recursive: true, force: true });
            removed.push(relative);
        }
    }
    return removed;
}

export function steamInstalledVersion(packageDirs) {
    for (const dir of packageDirs) {
        let names;
        try {
            names = fs.readdirSync(dir).filter((name) => name.startsWith('steam_client_ubuntu12')).sort();
        } catch {
            continue;
        }
        for (const name of names) {
            try {
                const match = fs.readFileSync(path.join(dir, name), 'utf8').match(/"version"\s+"([^"]+)"/);
                if (match)
                    return { version: match[1], file: path.join(dir, name) };
            } catch {
            }
        }
    }
    return null;
}

export function vguiVersionProblem(config, steamRoots) {
    if (!config.steam.vgui)
        return null;
    const found = steamInstalledVersion(steamRoots.map((root) => path.join(root, 'package')));
    if (found?.version === config.steam.vgui_target_version)
        return null;
    return `Steam starts with -vgui, but the installed Steam client is build ${found ? `${found.version} (${found.file})` : 'unknown (no package/steam_client_ubuntu12* manifest)'}; the VGUI client is build ${config.steam.vgui_target_version}. Put the VGUI build back in the shared Steam (the old scripts/downgrade_steam_vgui.sh --force) before starting bots.`;
}

export function processTree(table, rootPid) {
    const children = new Map();
    for (const info of table.values()) {
        if (!children.has(info.ppid))
            children.set(info.ppid, []);
        children.get(info.ppid).push(info.pid);
    }
    const tree = [];
    const seen = new Set();
    const stack = [rootPid];
    while (stack.length) {
        const pid = stack.pop();
        if (seen.has(pid))
            continue;
        seen.add(pid);
        tree.push(pid);
        stack.push(...(children.get(pid) ?? []));
    }
    return tree;
}

export function webhelperExtras(table, steamRootPid, { comm, keep = new Set() }) {
    const helpers = processTree(table, steamRootPid).filter((pid) => comm(pid) === 'steamwebhelper').map((pid) => table.get(pid)).filter(Boolean);
    if (!helpers.length)
        return { main: null, extras: [] };
    const helperPids = new Set(helpers.map((info) => info.pid));
    const roots = helpers.filter((info) => !helperPids.has(info.ppid));
    const main = (roots.length ? roots : helpers).sort((a, b) => a.starttime - b.starttime || a.pid - b.pid)[0].pid;
    const extras = new Set([...processTree(table, main).slice(1), ...helperPids]);
    extras.delete(main);
    return { main, extras: [...extras].filter((pid) => !keep.has(pid)).reverse() };
}

export const STEAM_UPDATE_BLOCK = Object.freeze(['BootStrapperInhibitAll=Enable', 'BootStrapperForceSelfUpdate=False']);

export function updatesBlocked(steamRoot) {
    try {
        return /^\s*BootStrapperInhibitAll\s*=\s*enable\s*$/im.test(fs.readFileSync(path.join(steamRoot, 'steam.cfg'), 'utf8'));
    } catch {
        return false;
    }
}

export function blockSteamUpdates(steamRoot) {
    const file = path.join(steamRoot, 'steam.cfg');
    let lines = [];
    try {
        lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() && !/^\s*BootStrapper(InhibitAll|ForceSelfUpdate)\s*=/i.test(line));
    } catch {
    }
    fs.writeFileSync(`${file}.tmp`, `${[...lines, ...STEAM_UPDATE_BLOCK].join('\n')}\n`, { mode: 0o644 });
    fs.renameSync(`${file}.tmp`, file);
}
