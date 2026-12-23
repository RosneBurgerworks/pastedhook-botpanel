import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const botJsPath = process.argv[2] || path.resolve(here, '../../catbot-ipc-web-panel-main/forever/bot.js');
const outputPath = process.argv[3] || path.resolve(here, '../test/fixtures/legacy-launch.json');
const source = fs.readFileSync(botJsPath, 'utf8');
const lines = source.split('\n');

const LEGACY_CONFIG_DEFAULTS = {
    nodiscard: true,
    gdb_crash_reports: false,
    ban_tracker_enabled: false,
    steamwebhelper_cleanup: false,
    max_concurrent_bots: 3,
    steam_boot_concurrency: 5,
    steam_boot_delay_seconds: 3,
    game_start_timeout_seconds: 20,
    chunked_x_display: false,
    chunked_x_display_base: 699,
    chunked_x_display_bots_per_display: 1,
    chunked_x_display_max_displays: 12,
    chunked_x_display_max_clients: 512,
    per_bot_x_display: true,
    game_low_priority: true,
    game_fps_max: 30,
    game_sound: false,
    per_bot_x_display_base: 100
};

function lineIndex(predicate, from = 0) {
    for (let index = from; index < lines.length; ++index) {
        if (predicate(lines[index]))
            return index;
    }
    throw new Error('marker not found in bot.js');
}

function topLevelFunction(name) {
    const start = lineIndex((line) => line.startsWith(`function ${name}(`));
    const end = lineIndex((line) => line === '}', start);
    return lines.slice(start, end + 1).join('\n');
}

const constantsStart = lineIndex((line) => line.startsWith('function positive_integer('));
const constantsEnd = lineIndex((line) => line.startsWith('const GAME_LIBRARY_PATH ='));
const extracted = [
    lines.slice(constantsStart, constantsEnd + 1).join('\n'),
    topLevelFunction('shell_quote'),
    topLevelFunction('bash_double_quote_escape'),
    topLevelFunction('preload_value'),
    topLevelFunction('steam_preload_value'),
    'globalThis.__legacy = { LAUNCH_OPTIONS_STEAM_WITH_HARDWARE, LAUNCH_OPTIONS_STEAM_RESET, LAUNCH_OPTIONS_GAME_WITH_HARDWARE, GAME_LIBRARY_PATH, STEAM_VGUI_REQUIRED, STEAM_TXTMODE_HARDWARE_SEED, CATHOOK_ROOT, CATHOOK_ATTACH_DELAY_SECONDS, steam_shim_webhelper_trim, steam_shim_webhelper_single, steam_shim_webhelper_nosandbox, game_port_options, game_perf_options, shell_quote, bash_double_quote_escape, preload_value, steam_preload_value };'
].join('\n');

function evaluateLegacy(scenario) {
    const files = new Set(scenario.files);
    const context = {
        process: { env: { ...scenario.env } },
        config: { ...LEGACY_CONFIG_DEFAULTS, ...(scenario.settings || {}) },
        fs: { existsSync: (file) => files.has(file) },
        path,
        crypto: { randomBytes: () => { throw new Error('hardware seed randomisation must not run in fixtures'); } },
        child_process: { execSync: () => { throw new Error('no commands in fixtures'); } },
        console: { log: () => {} },
        get_default_network_interface: () => 'eth0',
        Number, String, Boolean, Array, Object, Set, Error, JSON, Math
    };
    vm.createContext(context);
    vm.runInContext(extracted, context, { filename: 'bot.js (extracted constants)' });
    return context.__legacy;
}

function sandboxHomePath(hostPath, botHome, userHome) {
    const relative = path.relative(botHome, hostPath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative))
        return path.join(userHome, relative);
    return hostPath;
}

function legacyStrings(scenario) {
    const legacy = evaluateLegacy(scenario);
    const c = scenario.context;
    const quote = legacy.shell_quote;
    const dq = legacy.bash_double_quote_escape;
    const steambin = quote(sandboxHomePath(c.steamScriptHost, c.botHome, c.userHome));
    const replaceSteam = (template) => template
        .replace('%LOGIN%', quote(c.login))
        .replace('%PASSWORD%', quote(c.password))
        .replace('%JAILNAME%', quote(c.name))
        .replace('%STEAM_LD_LIBRARY_PATH%', quote(scenario.env.LD_LIBRARY_PATH || ''))
        .replace('%LD_PRELOAD%', quote(legacy.steam_preload_value()))
        .replace('%HARDWARE_SEED%', quote(c.name))
        .replace('%CAT_STM_WEBHELPER_TRIM%', quote(legacy.steam_shim_webhelper_trim))
        .replace('%CAT_STM_WEBHELPER_SINGLE%', quote(legacy.steam_shim_webhelper_single))
        .replace('%CAT_STM_WEBHELPER_NOSANDBOX%', quote(legacy.steam_shim_webhelper_nosandbox))
        .replace('%STEAM_VGUI_ARG%', legacy.STEAM_VGUI_REQUIRED ? '-vgui' : '')
        .replace('%DISPLAY%', quote(c.display))
        .replace('%XAUTHORITY%', quote(c.xauthority))
        .replace('%DNS%', '--dns=1.1.1.1 --dns=8.8.8.8')
        .replace('%NETWORK%', `--netns=catbotns${c.botId}`)
        .replace('%HOME%', c.botHome.replace(/"/g, '\\"'))
        .replace('%STEAM%', steambin);
    const runtimeScript = c.runtimeScriptHost ? sandboxHomePath(c.runtimeScriptHost, c.botHome, c.userHome) : null;
    const runtimePrefix = runtimeScript
        ? `LD_LIBRARY_PATH="$("${dq(runtimeScript)}" printenv LD_LIBRARY_PATH 2>/dev/null):${legacy.GAME_LIBRARY_PATH}"`
        : `LD_LIBRARY_PATH="\${LD_LIBRARY_PATH:-}:${legacy.GAME_LIBRARY_PATH}"`;
    const gamePath = sandboxHomePath(c.gamePathHost, c.botHome, c.userHome);
    const preload = legacy.preload_value(sandboxHomePath(c.preloadHost, c.botHome, c.userHome));
    const game = legacy.LAUNCH_OPTIONS_GAME_WITH_HARDWARE.replace('%GAMEPATH%', dq(gamePath))
        .replace('%RUNTIME_PREFIX%', runtimePrefix)
        .replace('%GAME_BINARY%', './tf_linux64')
        .replace('%STEAM%', steambin)
        .replace(/%CATHOOK_ROOT%/g, dq(legacy.CATHOOK_ROOT))
        .replace('%CATHOOK_ATTACH_DELAY_SECONDS%', String(legacy.CATHOOK_ATTACH_DELAY_SECONDS))
        .replace('%BOT_ID%', dq(String(c.botId)))
        .replace('%BOT_NAME%', dq(c.name))
        .replace('%STEAMID32%', String(c.steamid32))
        .replace('%HARDWARE_SEED%', dq(legacy.STEAM_TXTMODE_HARDWARE_SEED))
        .replace('%GAME_PORT_OPTIONS%', legacy.game_port_options(c.botId))
        .replace('%GAME_PERF_OPTIONS%', () => legacy.game_perf_options())
        .replace('%JAILNAME%', c.name)
        .replace('%LD_PRELOAD%', `"${preload}"`)
        .replace('%DISPLAY%', c.display)
        .replace('%XAUTHORITY%', dq(c.xauthority || ''));
    return {
        steam: replaceSteam(legacy.LAUNCH_OPTIONS_STEAM_WITH_HARDWARE),
        reset: replaceSteam(legacy.LAUNCH_OPTIONS_STEAM_RESET),
        game
    };
}

const USER_HOME = '/home/catuser';
const instance = (name) => `${USER_HOME}/pastedhook-botpanel/user_instances/${name}`;

const scenarios = [
    {
        name: 'defaults',
        description: 'start defaults (CAT_SKIP_DBUS_RUN_SESSION=1, CAT_STEAM_HEADLESS_GRAPHICS=1, empty forwarded values), config.js defaults, per-bot display :101, Steam runtime present, lavapipe present, TF2 overlay ready.',
        env: { CAT_SKIP_DBUS_RUN_SESSION: '1', CAT_STEAM_HEADLESS_GRAPHICS: '1', CAT_TEXTMODE_GAME: '1', CAT_STEAM_TXTMODE: '1', CAT_STEAM_TXTMODE_SYNTHETIC_HARDWARE: '1', CAT_STEAM_TXTMODE_HARDWARE_SEED: '', CAT_STEAM_TXTMODE_HARDWARE_RANDOMIZE: '', CAT_STEAM_WINDOW_OPTIONS: '', CAT_GAME_WINDOW_OPTIONS: '', CAT_DXVK_LOG_LEVEL: '' },
        files: ['/usr/share/vulkan/icd.d/lvp_icd.json'],
        config: {},
        context: {
            botId: 1, name: 'b1', login: 'testbot_alpha', password: 'Not-A-Real-Pass-1', steamid32: 123456789,
            userHome: USER_HOME, botHome: instance('b1'), display: ':101', xauthority: '',
            steamScriptHost: `${instance('b1')}/.steam/steam/steam.sh`,
            runtimeScriptHost: `${instance('b1')}/.local/share/Steam/ubuntu12_32/steam-runtime/run.sh`,
            gamePathHost: `${instance('b1')}/pup_tf2`, overlayReady: true,
            preloadHost: `${instance('b1')}/.glAbC123`
        }
    },
    {
        name: 'tuned',
        description: 'Most CAT_* knobs flipped: private /dev, no headless Steam graphics, dbus-run-session, no -vgui, custom window options, webhelper and shim flags, extra preload, LD_LIBRARY_PATH, core dumps, sound, no fps cap, no -low, custom ports, DXVK log level, lavapipe missing, no Steam runtime, no TF2 overlay, chunked display :700.',
        env: {
            CAT_FIREJAIL_PRIVATE_DEV: '1', CAT_STEAM_HEADLESS_GRAPHICS: '0', CAT_SKIP_DBUS_RUN_SESSION: '0', CAT_STEAM_VGUI: '0',
            CAT_STEAM_WINDOW_OPTIONS: '-silent -nofriendsui -single_core',
            CAT_STM_WEBHELPER_TRIM: '0', CAT_STM_WEBHELPER_SINGLE: '1', CAT_STM_WEBHELPER_NOSANDBOX: '0',
            CAT_STEAM_TXTMODE_HIDE_WINDOWS: '0', CAT_STEAM_TXTMODE_DROP_DRAWS: '0', CAT_STEAM_TXTMODE_FRAME_INTERVAL_US: '16000',
            STEAM_LD_PRELOAD: '/usr/lib/libfakeextra.so', LD_LIBRARY_PATH: '/usr/lib/catx',
            CAT_GAME_CORE_DUMPS: '1', CAT_GAME_SOUND: '1', CAT_GAME_FPS_MAX: '0', CAT_GAME_LOW_PRIORITY: '0',
            CAT_GAME_WINDOW_OPTIONS: '-gl -silent -sw -w 800 -h 600', CAT_GAME_PORT_BASE: '40000', CAT_GAME_PORT_STRIDE: '20',
            CAT_DXVK_LOG_LEVEL: 'warn', CAT_LAVAPIPE_VK_ICD: '/nonexistent/lvp_icd.json', CAT_BOT_TF2_OVERLAY: '0',
            CATHOOK_ROOT: '/opt/cathook-test', CATHOOK_ATTACH_DELAY_SECONDS: '5', CAT_CHUNKED_X_DISPLAY: '1'
        },
        settings: { per_bot_x_display: false, chunked_x_display: true },
        files: ['/usr/lib/libfakeextra.so'],
        config: {
            jail: { private_dev: true },
            steam: {
                headless_graphics: false, skip_dbus_run_session: false, vgui: false,
                window_options: '-silent -nofriendsui -single_core',
                webhelper: { trim: false, single: true, nosandbox: false },
                txtmode: { hide_windows: false, drop_draws: false, frame_interval_us: 16000 },
                extra_preload: ['/usr/lib/libfakeextra.so'], ld_library_path: '/usr/lib/catx'
            },
            game: {
                core_dumps: true, sound: true, fps_max: 0, low_priority: false,
                window_options: '-gl -silent -sw -w 800 -h 600', port_base: 40000, port_stride: 20,
                dxvk_log_level: 'warn', lavapipe_icd: '/nonexistent/lvp_icd.json', tf2_overlay: false, attach_delay_seconds: 5
            },
            paths: { cathook_root: '/opt/cathook-test' },
            display: { mode: 'chunked' }
        },
        context: {
            botId: 7, name: 'b7', login: 'testbot_bravo', password: 'pa ss\'word"x-made-up', steamid32: 55501,
            userHome: USER_HOME, botHome: instance('b7'), display: ':700', xauthority: '',
            steamScriptHost: `${instance('b7')}/.steam/steam/steam.sh`,
            runtimeScriptHost: null,
            gamePathHost: '/opt/steamapps/common/Team Fortress 2', overlayReady: false,
            preloadHost: `${instance('b7')}/.glQq1Ww2`
        }
    },
    {
        name: 'visible',
        description: 'CAT_VISIBLE_WINDOWS=1 and CAT_TEXTMODE_GAME=0 on the shared display :0 with an Xauthority file: no headless options, graphical TF2.',
        env: { CAT_VISIBLE_WINDOWS: '1', CAT_TEXTMODE_GAME: '0', CAT_SKIP_DBUS_RUN_SESSION: '1', CAT_STEAM_HEADLESS_GRAPHICS: '1', DISPLAY: ':0' },
        files: ['/usr/share/vulkan/icd.d/lvp_icd.json'],
        config: { display: { visible: true, mode: 'shared', shared_display: ':0' }, game: { textmode: false } },
        context: {
            botId: 2, name: 'b2', login: 'testbot_charlie', password: 'Charlie-Fake-9', steamid32: 987654321,
            userHome: USER_HOME, botHome: instance('b2'), display: ':0', xauthority: `${USER_HOME}/.Xauthority`,
            steamScriptHost: `${instance('b2')}/.steam/steam/steam.sh`,
            runtimeScriptHost: `${instance('b2')}/.local/share/Steam/ubuntu12_32/steam-runtime/run.sh`,
            gamePathHost: `${instance('b2')}/pup_tf2`, overlayReady: true,
            preloadHost: `${instance('b2')}/.glZz9Yy8`
        }
    }
];

const fixture = {
    source: 'derived from catbot-ipc-web-panel-main/forever/bot.js by v2/tools/derive-legacy-fixtures.js (bot.js text is evaluated in a vm sandbox with stubbed process.env and fs; nothing from bot.js is required or run for real)',
    scenarios: scenarios.map((scenario) => ({ ...scenario, legacy: legacyStrings(scenario) }))
};
fs.writeFileSync(outputPath, JSON.stringify(fixture, null, 2) + '\n');
console.log(`wrote ${scenarios.length} scenarios to ${outputPath}`);
