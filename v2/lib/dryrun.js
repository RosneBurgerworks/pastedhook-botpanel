import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateConfig, mergeConfig } from './config.js';
import { createBotSystem } from './system.js';
import { pidAlive } from './display.js';
import { lineBufferLibrary } from './game.js';

export const V2_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FAKE_DIR = path.join(V2_ROOT, 'test', 'fake');
export const DRY_RUN_UPLINK = 'nordlynx';
export const DRY_RUN_COMMAND = 'echo catpanel dry run && say hello from the panel';
export const EXPECTED_PATH = Object.freeze(['idle', 'queued', 'preparing', 'display', 'steam_starting', 'steam_ready', 'game_starting', 'running', 'stopping', 'idle']);

function writeFile(file, body, mode = 0o644) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let current = null;
    try {
        current = fs.readFileSync(file, 'utf8');
    } catch {
    }
    if (current !== body)
        fs.writeFileSync(file, body, { mode });
    fs.chmodSync(file, mode);
}

function link(target, file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
        if (fs.readlinkSync(file) === target)
            return;
    } catch {
    }
    fs.rmSync(file, { force: true });
    fs.symlinkSync(target, file);
}

export function dryRunSegment(baseDir) {
    return `catpanel_dry_${crypto.createHash('sha256').update(path.resolve(baseDir)).digest('hex').slice(0, 12)}`;
}

export function dryRunPassword(botId) {
    return `made-up-dry-run-password-${botId}`;
}

export function createDryRunEnvironment(baseDir, { botIds = [1], steamStepMs = 150, overrides = {} } = {}) {
    const fake = path.join(baseDir, 'fake');
    const dirs = {
        fake,
        shared: path.join(fake, 'shared-steam'),
        tf2: path.join(fake, 'tf2'),
        cathook: path.join(fake, 'cathook'),
        x11: path.join(fake, 'x11'),
        jails: path.join(fake, 'jails-root'),
        sysfs: path.join(fake, 'sys-class-net'),
        state: path.join(baseDir, 'state')
    };
    link(path.join(FAKE_DIR, 'steam'), path.join(dirs.shared, 'steam.sh'));
    writeFile(path.join(dirs.shared, 'ubuntu12_32/steam'), '#!/bin/sh\nexit 0\n', 0o755);
    writeFile(path.join(dirs.shared, 'ubuntu12_32/steam-runtime/run.sh'), '#!/bin/sh\nexec "$@"\n', 0o755);
    writeFile(path.join(dirs.shared, 'package/steam_client_ubuntu12.manifest'), '"ubuntu12"\n{\n\t"version"\t\t"1689034492"\n}\n', 0o644);
    writeFile(path.join(dirs.shared, 'steam.cfg'), 'BootStrapperInhibitAll=Enable\nBootStrapperForceSelfUpdate=False\n', 0o644);
    writeFile(path.join(dirs.shared, 'public/README.txt'), 'fake Steam install for catpanel dry runs\n');
    writeFile(path.join(dirs.shared, 'linux64/steamclient.so'), 'fake 64-bit steamclient for catpanel dry runs\n', 0o755);
    link(path.join(FAKE_DIR, 'tf_linux64'), path.join(dirs.tf2, 'tf_linux64'));
    writeFile(path.join(dirs.tf2, 'bin/linux64/README.txt'), 'fake TF2 binaries directory\n');
    writeFile(path.join(dirs.tf2, 'tf/gameinfo.txt'), '"GameInfo" { game "Team Fortress 2 (fake)" }\n');
    writeFile(path.join(dirs.tf2, 'tf/cfg/config_default.cfg'), '// fake TF2 default config\n');
    writeFile(path.join(dirs.cathook, 'bin/libcathooktextmode.so'), 'fake cathook library for catpanel dry runs; the fake firejail renames LD_PRELOAD so it is never loaded\n');
    const accounts = Array.from({ length: Math.max(...botIds) }, (_, index) => `dryrun_bot${index + 1}:${dryRunPassword(index + 1)}`);
    writeFile(path.join(fake, 'accounts.txt'), `# made-up accounts for catpanel dry runs\n${accounts.join('\n')}\n`, 0o600);
    writeFile(path.join(dirs.sysfs, 'lo/flags'), '0x9\n');
    writeFile(path.join(dirs.sysfs, 'eno1/flags'), '0x1003\n');
    writeFile(path.join(dirs.sysfs, 'nordlynx/flags'), '0x1091\n');
    writeFile(path.join(fake, 'route'), 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neno1\t00000000\t0102A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\neno1\t0002A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n');
    const socketDir = path.join(dirs.x11, '.X11-unix');
    fs.mkdirSync(socketDir, { recursive: true });
    fs.mkdirSync(dirs.jails, { recursive: true });
    const config = mergeConfig({
        paths: { state_dir: dirs.state, cathook_root: dirs.cathook, accounts_file: path.join(fake, 'accounts.txt') },
        web: { port: 0, auth_file: path.join(dirs.state, 'auth.json') },
        bots: { autostart: botIds, kill_grace_seconds: 3 },
        scheduler: { start_delay_seconds: 0, steam_boot_delay_seconds: 0 },
        display: { mode: 'per_bot', per_bot: { base: 4200 }, xvfb: path.join(FAKE_DIR, 'Xvfb'), socket_dir: socketDir, lock_dir: dirs.x11, start_timeout_seconds: 5 },
        jail: { firejail: path.join(FAKE_DIR, 'firejail') },
        network: { sysfs_dir: dirs.sysfs, route_file: path.join(fake, 'route'), nordvpn: path.join(FAKE_DIR, 'nordvpn') },
        steam: { shared_root: dirs.shared, client_initialized_game_delay_seconds: 1, logged_in_game_delay_seconds: 1, startup_hard_timeout_seconds: 30 },
        game: { tf2_path: dirs.tf2, install_bot_config: false },
        discord: { webhook_file: path.join(fake, 'discord.webhook') },
        ban_tracker: { api_key_file: path.join(fake, 'steam-web-api-key') },
        ipc: { name: dryRunSegment(baseDir), timeout_seconds: 30, query_interval_ms: 250 },
        restart: { delays_seconds: [1, 2, 4] },
        log: { debug: true }
    }, overrides);
    const env = {
        CATPANEL_FAKE_ROOT: dirs.jails,
        CATPANEL_FAKE_X_SOCKET_DIR: socketDir,
        CATPANEL_FAKE_X_LOCK_DIR: dirs.x11,
        CATPANEL_FAKE_STEAM_STEP_MS: String(steamStepMs),
        CATPANEL_FAKE_IPCD: overrides.ipc?.binary ?? path.join(V2_ROOT, 'ipc', 'build', 'catpanel-ipcd')
    };
    return { config, env, dirs };
}

function fileIncludes(file, text) {
    try {
        return fs.readFileSync(file, 'utf8').includes(text);
    } catch {
        return false;
    }
}

export async function runDryRun({ baseDir, botId = 1, holdSeconds = 3, echo = null, overrides = {}, onRunning = null }) {
    const environment = createDryRunEnvironment(baseDir, { botIds: [botId], overrides: mergeConfig({ bots: { autostart: [] } }, overrides) });
    const config = validateConfig(environment.config);
    const system = createBotSystem({ config, mode: 'dry', extraEnv: environment.env, echo });
    const bot = system.runner(botId);
    const started = Date.now();
    const pids = new Set();
    bot.on('transition', () => {
        for (const pid of Object.values(bot.status().pids))
            if (pid)
                pids.add(pid);
    });
    let error = null;
    let runningStatus = null;
    try {
        bot.start('dry run');
        await bot.waitFor('running', 60000);
        runningStatus = bot.status();
        Object.values(runningStatus.pids).filter(Boolean).forEach((pid) => pids.add(pid));
        if (onRunning)
            await onRunning(bot, system);
        if (runningStatus.ipc?.id > 0) {
            await system.ipc.send(runningStatus.ipc.id, DRY_RUN_COMMAND);
            const sent = Buffer.from(DRY_RUN_COMMAND.replace(' && ', ' ; ')).toString('hex');
            const until = Date.now() + 5000;
            while (Date.now() < until && !fileIncludes(runningStatus.logs.game, sent))
                await sleep(100);
        }
        await sleep(holdSeconds * 1000);
        bot.stop('dry run finished');
        await bot.waitFor('idle', 30000);
        await bot.chain;
    } catch (caught) {
        error = caught;
    }
    const states = ['idle', ...bot.history.map((entry) => entry.to)];
    const status = bot.status();
    const password = dryRunPassword(botId);
    const jailArgv = path.join(environment.dirs.jails, 'jails', bot.name, 'argv.json');
    const displaySocket = path.join(config.display.socket_dir, `X${config.display.per_bot.base + botId}`);
    const checks = {
        states_in_order: JSON.stringify(states) === JSON.stringify(EXPECTED_PATH),
        password_not_in_jail_argv: fs.existsSync(jailArgv) && !fs.readFileSync(jailArgv, 'utf8').includes(password),
        steam_got_password_and_cleared_env: fileIncludes(status.logs.steam, 'credential env cleared, hardware env absent, password received'),
        tf2_saw_staged_preload_without_hardware_env: fileIncludes(status.logs.game, 'exists=yes, hardware env absent'),
        steam_ready_line_seen: fileIncludes(status.logs.steam, 'System startup time:'),
        tf2_console_copied_to_game_log: !(config.game.console_log && config.game.tf2_overlay) || fileIncludes(status.logs.game, 'console: fake console: TF2 console ready'),
        tf2_output_line_buffered_as_configured: fileIncludes(status.logs.game, `stdout line-buffered=${lineBufferLibrary(config) ? 'yes' : 'no'}`),
        root_helper_calls_recorded: JSON.stringify(system.rootctl.calls.map((argv) => argv.slice(3))) === JSON.stringify([['netns-up', String(botId), DRY_RUN_UPLINK], ['netns-down', String(botId), DRY_RUN_UPLINK]]),
        display_socket_removed: !fs.existsSync(displaySocket),
        staged_preload_removed: !fs.readdirSync(path.join(config.paths.instances_dir, bot.name)).some((entry) => /^\.gl.{6}$/.test(entry)),
        no_processes_left: [...pids, runningStatus?.ipc?.pid].filter(Boolean).every((pid) => !pidAlive(pid)),
        ipc_peer_matched: Boolean(runningStatus?.ipc?.id > 0 && /^IPC peer \d+/.test(runningStatus.reason ?? '')),
        autoexec_names_segment: fileIncludes(status.logs.game, `connects to ${config.ipc.name}`),
        ipc_exec_delivered: fileIncludes(status.logs.game, Buffer.from(DRY_RUN_COMMAND.replace(' && ', ' ; ')).toString('hex')),
        steam_login_masked: fileIncludes(status.logs.steam, '-login <login> <password>') && fs.readdirSync(config.paths.logs_dir).every((file) => !fileIncludes(path.join(config.paths.logs_dir, file), `dryrun_bot${botId}`))
    };
    await system.close();
    checks.ipc_segment_removed = !fs.existsSync(path.join('/dev/shm', config.ipc.name));
    return {
        ok: !error && Object.values(checks).every(Boolean),
        error: error?.message ?? null,
        bot: bot.name,
        states,
        transitions: bot.history.map((entry) => ({ from: entry.from, to: entry.to, reason: entry.reason, attempt: entry.attempt, at: new Date(entry.at).toISOString() })),
        running: runningStatus,
        checks,
        root_helper_calls: system.rootctl.calls,
        logs: status.logs,
        duration_ms: Date.now() - started,
        base_dir: baseDir
    };
}
