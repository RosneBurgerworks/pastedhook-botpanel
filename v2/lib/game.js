import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { bashDoubleQuoteEscape, shellWord, splitOptions } from './shell.js';
import { parseVdf, setVdfPath, stringifyVdf } from './vdf.js';
import { realInside } from './steam.js';
import { jailPath } from './jail.js';

export const GAME_LIBRARY_PATH = './bin:./bin/linux64:./tf/bin:./tf/bin/linux64:./platform:./platform/bin:./platform/bin/linux64:.';

const TEXTMODE_ALLOCATOR = Object.freeze([
    'MIMALLOC_ARENA_EAGER_COMMIT=0',
    'MIMALLOC_EAGER_COMMIT_DELAY=0',
    'MIMALLOC_PURGE_DELAY=0',
    'MIMALLOC_RESET_DELAY=0',
    'MIMALLOC_ALLOW_LARGE_OS_PAGES=0'
]);

const HEADLESS_ASSIGNMENTS = Object.freeze([
    'LIBGL_ALWAYS_SOFTWARE=1',
    'GALLIUM_DRIVER=llvmpipe',
    'MESA_LOADER_DRIVER_OVERRIDE=llvmpipe',
    '__GLX_VENDOR_LIBRARY_NAME=mesa',
    'VK_ICD_FILENAMES=/dev/null',
    'DISABLE_VK_LAYER_VALVE_steam_overlay_1=1',
    'DISABLE_VK_LAYER_VALVE_steam_fossilize_1=1'
]);

export const GAME_STARTUP_FATAL_PATTERNS = Object.freeze([
    'AppFramework : Unable to load module engine.so!',
    'Unable to load interface VCvarQuery001 from engine.so',
    'version `GLIBC_',
    'error while loading shared libraries:',
    'cannot open shared object file'
]);

const PRELOAD_COPY = /^\.gl.{6}$/;
const PRELOAD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function portOptions(botId, base, stride) {
    const index = Number.isSafeInteger(botId) && botId >= 0 ? botId : 0;
    const port = base + index * stride;
    const tvPort = port + 1;
    const clientMin = port + 2;
    const clientMax = port + stride - 1;
    if (port < 1024 || clientMax > 65535)
        throw new Error(`invalid TF2 port range for bot ${botId}: ${port}-${clientMax}`);
    return ['-tv_port', String(tvPort), '+tv_port', String(tvPort), '-port', String(port), '+port', String(port), '+clientport', `${clientMin}-${clientMax}`];
}

export function perfOptions({ lowPriority, fpsMax }) {
    const options = [];
    if (lowPriority)
        options.push('-low');
    if (fpsMax > 0)
        options.push('+fps_max', String(fpsMax));
    return options;
}

export function modeOptions({ textmode, sound }) {
    if (!textmode)
        return [];
    return ['-noshaderapi', '-nomouse', ...(sound ? [] : ['-nosound']), '-particles', '0', '+cl_mainmenu_safemode', '1'];
}

export function tf2Args(game, botId, { consoleLog = false } = {}) {
    return [
        '-steam', '-game', 'tf',
        ...splitOptions(game.window_options),
        '-novid', '-nojoy', '-nomessagebox', '-nominidumps', '-nohltv', '-nobreakpad', '-noquicktime',
        '-precachefontchars', '-particles', '1', '-snoforceformat', '-softparticlesdefaultoff',
        ...modeOptions({ textmode: game.textmode, sound: game.sound }),
        '-forcenovsync', '+volume', '0', '-noqueuedpacketprocessing', '-limitvsconst', '-nocrashdialog', '-noipx', '-threads', '1',
        ...portOptions(botId, game.port_base, game.port_stride),
        '-nosteamcontroller',
        ...perfOptions({ lowPriority: game.low_priority, fpsMax: game.fps_max }),
        ...(consoleLog ? ['-condebug'] : [])
    ];
}

export function graphicsAssignments({ textmode, headlessSteam, lavapipeIcd, lavapipePresent, dxvkLogLevel }) {
    if (!textmode)
        return headlessSteam ? [...HEADLESS_ASSIGNMENTS] : [];
    return [
        'LIBGL_ALWAYS_SOFTWARE=1',
        'GALLIUM_DRIVER=llvmpipe',
        'MESA_LOADER_DRIVER_OVERRIDE=llvmpipe',
        '__GLX_VENDOR_LIBRARY_NAME=mesa',
        'SDL_VIDEODRIVER=x11',
        'SDL_VIDEO_DRIVER=x11',
        ...(lavapipePresent ? [`VK_ICD_FILENAMES=${shellWord(lavapipeIcd)}`, `VK_DRIVER_FILES=${shellWord(lavapipeIcd)}`] : []),
        'DXVK_NUM_COMPILER_THREADS=1',
        `DXVK_LOG_LEVEL=${shellWord(dxvkLogLevel)}`,
        'DISABLE_VK_LAYER_VALVE_steam_overlay_1=1',
        'DISABLE_VK_LAYER_VALVE_steam_fossilize_1=1'
    ];
}

export function runtimePrefix(runtimeScript) {
    if (runtimeScript)
        return `LD_LIBRARY_PATH="$("${bashDoubleQuoteEscape(runtimeScript)}" printenv LD_LIBRARY_PATH 2>/dev/null):${GAME_LIBRARY_PATH}"`;
    return `LD_LIBRARY_PATH="\${LD_LIBRARY_PATH:-}:${GAME_LIBRARY_PATH}"`;
}

export function tf2OverlayPath(botHome) {
    return path.join(botHome, 'pup_tf2');
}

export function gameLaunchPath(config, { botHome, jailHome, overlayReady }) {
    const host = config.game.tf2_overlay && overlayReady ? tf2OverlayPath(botHome) : config.game.tf2_path;
    return { host, jail: jailPath(host, botHome, jailHome) };
}

export const LINE_BUFFER_CANDIDATES = Object.freeze([
    '/usr/lib/coreutils/libstdbuf.so',
    '/usr/libexec/coreutils/libstdbuf.so',
    '/usr/lib/x86_64-linux-gnu/coreutils/libstdbuf.so',
    '/usr/lib64/coreutils/libstdbuf.so'
]);

export function lineBufferLibrary(config, exists = fs.existsSync) {
    if (!config.game.line_buffered)
        return null;
    const candidates = config.game.line_buffer_library ? [config.game.line_buffer_library] : LINE_BUFFER_CANDIDATES;
    return candidates.find((candidate) => exists(candidate)) ?? null;
}

export function tf2Preload(stagedJailPath, extraPreload = []) {
    const extras = extraPreload.filter((entry) => entry && path.basename(entry) !== 'libcatsteamtxtmode.so');
    return [stagedJailPath, ...extras].filter(Boolean).join(':');
}

export function tf2Environment(config, context) {
    const quoted = (value) => `"${bashDoubleQuoteEscape(value)}"`;
    const root = config.paths.cathook_root;
    return [
        runtimePrefix(context.runtimeScript),
        ...graphicsAssignments({
            textmode: config.game.textmode,
            headlessSteam: config.steam.headless_graphics && !config.display.visible,
            lavapipeIcd: config.game.lavapipe_icd,
            lavapipePresent: context.lavapipePresent,
            dxvkLogLevel: config.game.dxvk_log_level
        }),
        ...(config.game.textmode ? TEXTMODE_ALLOCATOR : []),
        'SteamAppId=440',
        'SteamGameId=440',
        'SteamOverlayGameId=440',
        'SteamEnv=1',
        `CATHOOK_ROOT=${quoted(root)}`,
        `CATHOOK_ROOT_DIR=${quoted(root)}`,
        'CATHOOK_AUTO_ATTACH=1',
        `CATHOOK_ATTACH_DELAY_SECONDS=${config.game.attach_delay_seconds}`,
        `CAT_BOT_ID=${quoted(context.botId)}`,
        `CAT_BOT_NAME=${quoted(context.name)}`,
        `CAT_STEAMID32=${shellWord(context.steamid32)}`,
        'DBUS_SESSION_BUS_ADDRESS="unix:path=/tmp/cat-disabled-dbus"',
        'DONT_BREAK_ON_ASSERT=1',
        `LD_PRELOAD=${quoted(context.preload)}`,
        ...(context.lineBuffered ? ['_STDBUF_O=L', '_STDBUF_E=L'] : []),
        `DISPLAY=${shellWord(context.display)}`,
        `XAUTHORITY=${quoted(context.xauthority || '')}`,
        'PULSE_SERVER="unix:/tmp/pulse.sock"'
    ];
}

export function tf2Script(config, context) {
    const coreDumps = config.game.core_dumps || config.game.gdb_crash_reports ? 'ulimit -c unlimited; ' : '';
    const command = [shellWord(config.game.binary), ...tf2Args(config.game, context.botId, { consoleLog: context.consoleLog }).map(shellWord)];
    return `${coreDumps}cd "${bashDoubleQuoteEscape(context.gamePath)}" && ${[...tf2Environment(config, context), ...command].join(' ')}`;
}

export function cathookLibraryCandidates(config) {
    const root = config.paths.cathook_root;
    if (config.game.library)
        return [config.game.library];
    const names = config.game.textmode ? ['bin/libcathooktextmode.so', 'bin/libcathook-textmode.so'] : ['bin/libcathook.so'];
    const candidates = [];
    for (const name of names) {
        for (const base of [root, '/opt/cathook']) {
            const candidate = path.join(base, name);
            if (!candidates.includes(candidate))
                candidates.push(candidate);
        }
    }
    return candidates;
}

export function resolveCathookLibrary(config, exists = fs.existsSync) {
    return cathookLibraryCandidates(config).find((candidate) => exists(candidate)) || null;
}

function randomSuffix(random) {
    const bytes = random(6);
    return Array.from(bytes, (byte) => PRELOAD_ALPHABET[byte % PRELOAD_ALPHABET.length]).join('');
}

export function stagePreload({ source, home, random = crypto.randomBytes }) {
    const swept = [];
    for (const entry of fs.readdirSync(home)) {
        if (PRELOAD_COPY.test(entry)) {
            fs.rmSync(path.join(home, entry), { force: true });
            swept.push(entry);
        }
    }
    const target = path.join(home, `.gl${randomSuffix(random)}`);
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o755);
    return { path: target, swept };
}

export const LIBRARY_CHECK_FILES = Object.freeze(['bin/linux64/engine.so']);

function execText(file, args, { cwd, env, timeoutMs }) {
    return new Promise((resolve, reject) => {
        execFile(file, args, { cwd, env, timeout: timeoutMs, maxBuffer: 4 << 20, encoding: 'utf8' }, (error, stdout, stderr) => {
            if (error) {
                error.stdout = stdout;
                error.stderr = stderr;
                reject(error);
            } else {
                resolve({ stdout, stderr });
            }
        });
    });
}

export function missingLibraries(lddOutput) {
    return [...new Set([...String(lddOutput).matchAll(/^\s*(\S+)\s+=>\s+not found\s*$/gm)].map((match) => match[1]))];
}

export async function checkGameLibraries(config, { dir = config.game.tf2_path, runtimeScript = null, run = execText, timeoutMs = 20000 } = {}) {
    const files = [config.game.binary, ...LIBRARY_CHECK_FILES].map((file) => path.resolve(dir, file)).filter((file) => fs.existsSync(file));
    if (!files.length)
        return { ok: false, error: `no ${config.game.binary} in ${dir}` };
    const env = { PATH: process.env.PATH, LANG: 'C' };
    let runtimePath = '';
    if (runtimeScript) {
        try {
            runtimePath = (await run(runtimeScript, ['printenv', 'LD_LIBRARY_PATH'], { cwd: dir, env, timeoutMs })).stdout.trim();
        } catch {
        }
    }
    const libraryPath = [runtimePath, ...GAME_LIBRARY_PATH.split(':').map((entry) => path.resolve(dir, entry))].filter(Boolean).join(':');
    let output;
    try {
        output = await run('ldd', files, { cwd: dir, env: { ...env, LD_LIBRARY_PATH: libraryPath }, timeoutMs });
    } catch (error) {
        const text = `${error.stdout ?? ''}${error.stderr ?? ''}`;
        if (error.code === 'ENOENT')
            return { ok: true, skipped: 'ldd is not installed' };
        if (!missingLibraries(text).length)
            return /not a dynamic executable/.test(text) ? { ok: true, skipped: 'not a dynamic executable' } : { ok: false, error: `ldd failed: ${(text.trim() || error.message).split('\n')[0]}` };
        output = { stdout: text };
    }
    const missing = missingLibraries(output.stdout);
    return missing.length ? { ok: false, missing, files } : { ok: true, files };
}

export const TF2_APP_ID = '440';
const LOCALCONFIG_BASE = Object.freeze(['UserLocalConfigStore', 'Software', 'Valve', 'Steam']);

export function steamLaunchOptions(config, context) {
    return `bash -c '${tf2Script(config, context).replace(/'/g, "'\\''")}' catpanel-tf2 %command%`;
}

export function withTf2LaunchOptions(root, launchOptions) {
    setVdfPath(root, [...LOCALCONFIG_BASE, 'apps', TF2_APP_ID, 'LaunchOptions'], launchOptions);
    setVdfPath(root, [...LOCALCONFIG_BASE, 'apps', TF2_APP_ID, 'OverlayAppEnable'], '0');
    setVdfPath(root, [...LOCALCONFIG_BASE, 'EnableGameOverlay'], '0');
    setVdfPath(root, [...LOCALCONFIG_BASE, 'StartupOverlayEnable'], '0');
    setVdfPath(root, [...LOCALCONFIG_BASE, 'GameRecordingEnable'], '0');
    setVdfPath(root, [...LOCALCONFIG_BASE, 'GameRecording', 'EnableRecording'], '0');
    setVdfPath(root, [...LOCALCONFIG_BASE, 'GameRecording', 'BackgroundRecordEnabled'], '0');
    return root;
}

export function localConfigFiles(steamRoot, steamid32) {
    const userdata = path.join(steamRoot, 'userdata');
    const files = new Set();
    if (/^[1-9][0-9]{0,9}$/.test(String(steamid32 ?? '')))
        files.add(path.join(userdata, String(steamid32), 'config', 'localconfig.vdf'));
    try {
        for (const entry of fs.readdirSync(userdata)) {
            if (/^[1-9][0-9]{0,9}$/.test(entry))
                files.add(path.join(userdata, entry, 'config', 'localconfig.vdf'));
        }
    } catch {
    }
    return [...files];
}

export function writeTf2LaunchOptions(steamRoot, steamid32, launchOptions, roots) {
    const written = [];
    const problems = [];
    for (const file of localConfigFiles(steamRoot, steamid32)) {
        const dir = path.dirname(file);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!realInside(dir, roots)) {
            problems.push(`${dir} is outside the bot's own directories; left alone`);
            continue;
        }
        let root = { UserLocalConfigStore: {} };
        if (fs.existsSync(file)) {
            try {
                root = parseVdf(fs.readFileSync(file, 'utf8'));
            } catch (error) {
                problems.push(`${file} could not be read as VDF (${error.message}); left alone`);
                continue;
            }
        }
        const temporary = `${file}.catpanel.tmp`;
        fs.writeFileSync(temporary, stringifyVdf(withTf2LaunchOptions(root, launchOptions)), { mode: 0o600 });
        fs.renameSync(temporary, file);
        written.push(file);
    }
    return { written, problems };
}

export function applaunchScript({ launcher, display, xauthority = '' }) {
    return `DISPLAY=${shellWord(display)} XAUTHORITY="${bashDoubleQuoteEscape(xauthority)}" PULSE_SERVER="unix:/tmp/pulse.sock" "${bashDoubleQuoteEscape(launcher)}" -applaunch ${TF2_APP_ID}`;
}

export function botConfigTargets(config) {
    return [path.join(config.paths.cathook_root, 'data', 'configs', 'bot.conf'), path.join(config.paths.cathook_root, 'configs', 'bot.conf')];
}

function sameContent(a, b) {
    try {
        const left = fs.statSync(a);
        const right = fs.statSync(b);
        return left.size === right.size && fs.readFileSync(a).equals(fs.readFileSync(b));
    } catch {
        return false;
    }
}

function canWrite(dir) {
    let current = path.resolve(dir);
    while (!fs.existsSync(current) && path.dirname(current) !== current)
        current = path.dirname(current);
    try {
        fs.accessSync(current, fs.constants.W_OK);
        return true;
    } catch {
        return false;
    }
}

export function installBotConfig(config) {
    const source = config.game.bot_config;
    const targets = botConfigTargets(config);
    if (!config.game.install_bot_config)
        return { source, targets, off: true, installed: [], unwritable: [] };
    if (!source || !fs.existsSync(source))
        return { source, targets, missing: true, installed: [], unwritable: [] };
    const stale = targets.filter((target) => !sameContent(source, target) || (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() ?? false));
    const unwritable = stale.filter((target) => !canWrite(path.dirname(target)));
    const installed = [];
    for (const target of stale.filter((entry) => !unwritable.includes(entry))) {
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
        const temporary = `${target}.${process.pid}.tmp`;
        fs.copyFileSync(source, temporary);
        fs.chmodSync(temporary, 0o644);
        fs.renameSync(temporary, target);
        installed.push(target);
    }
    return { source, targets, installed, unwritable, current: !stale.length };
}

export function botConfigText(result) {
    if (result.off)
        return 'game.install_bot_config is off, so the bots keep the bot.conf cathook has';
    if (result.missing)
        return `${result.source} does not exist, so the bots keep the bot.conf cathook has`;
    if (result.current)
        return `${result.targets[0]} is ${result.source}`;
    const parts = [];
    if (result.installed.length)
        parts.push(`copied ${result.source} to ${result.installed.join(' and ')}; bots load it at their next start`);
    if (result.unwritable.length)
        parts.push(`${result.unwritable.join(' and ')} ${result.unwritable.length === 1 ? 'is' : 'are'} not writable for you`);
    return parts.join('; ');
}
