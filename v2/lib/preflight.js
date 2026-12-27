import fs from 'node:fs';
import path from 'node:path';
import { accountFor } from './generations.js';
import { readWebhook, webhookId } from './discord.js';
import { readApiKey } from './bans.js';
import { secretFileOpen } from './secrets.js';
import { FIREJAIL_CONFIG, kernelProblems, firejailConfigProblems } from './host.js';
import { readAuthFile } from './auth.js';
import { pidAlive, displayPlan } from './display.js';
import { cathookLibraryCandidates, checkGameLibraries, resolveCathookLibrary, lineBufferLibrary, LINE_BUFFER_CANDIDATES } from './game.js';
import { tf2InstallReady, LEGACY_IPC_SEGMENT, STEAM_SDK64_SOURCES } from './home.js';
import { findExecutable, resolveUplink } from './network.js';
import { botName } from './paths.js';
import { checkHelperFile } from './rootctl.js';
import { steamRootReady, steamRuntimeScript, updatesBlocked, vguiVersionProblem } from './steam.js';

export const STEAMAPPS_TARGET = '/opt/steamapps';

export const HOST = Object.freeze({
    procDir: '/proc',
    netnsDir: '/run/netns',
    shmDir: '/dev/shm',
    oldPanelPidFile: '/tmp/ncat-cathook-webpanel.pid',
    oldIpcServerPidFile: '/tmp/cat-ipc-server.pid',
    firejailConfig: FIREJAIL_CONFIG,
    steamappsTarget: STEAMAPPS_TARGET,
    repoHelper: null,
    envPath: null,
    runStatus: undefined,
    checkHelper: checkHelperFile
});

function executable(file) {
    try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
}

function livePid(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8').trim();
    } catch {
        return { pid: null, alive: false };
    }
    const pid = /^\d+$/.test(text) ? Number.parseInt(text, 10) : null;
    return { pid, alive: pidAlive(pid) };
}

function sameContent(a, b) {
    try {
        return fs.readFileSync(a).equals(fs.readFileSync(b));
    } catch {
        return false;
    }
}

export function findJailPid(name, procDir) {
    const token = `--name=${name}`;
    let entries;
    try {
        entries = fs.readdirSync(procDir);
    } catch {
        return null;
    }
    for (const entry of entries) {
        if (!/^\d+$/.test(entry))
            continue;
        let cmdline;
        try {
            cmdline = fs.readFileSync(path.join(procDir, entry, 'cmdline'));
        } catch {
            continue;
        }
        if (cmdline.toString('utf8').split('\0').includes(token))
            return Number.parseInt(entry, 10);
    }
    return null;
}

export function boundUdpPorts(procDir) {
    const ports = new Set();
    for (const file of ['net/udp', 'net/udp6']) {
        let text;
        try {
            text = fs.readFileSync(path.join(procDir, file), 'utf8');
        } catch {
            continue;
        }
        for (const line of text.split('\n').slice(1)) {
            const port = line.trim().split(/\s+/)[1]?.split(':')[1];
            if (port)
                ports.add(Number.parseInt(port, 16));
        }
    }
    return ports;
}

export function rootHelperNeeds(config, tf2Visible) {
    const needs = [];
    if (config.network.isolate)
        needs.push('network.isolate');
    if (config.steam.seed_mode === 'overlay')
        needs.push('steam.seed_mode overlay');
    if (config.jail.private_dev)
        needs.push('jail.private_dev');
    if (!tf2Visible && config.steam.steamapps_mount)
        needs.push('steamapps-mount');
    return needs;
}

function accountsCheck(config, botId) {
    const name = botName(botId);
    let found;
    let stat;
    try {
        found = accountFor(config, botId);
        stat = found.exists ? fs.statSync(found.file) : null;
    } catch (error) {
        return ['fail', error.code ? `cannot read the accounts file (${error.code})` : error.message];
    }
    const file = found.file;
    if (!found.exists)
        return ['fail', found.generation ? `${name} is on accounts generation ${found.generation}, and ${file} does not exist; add it, or move ${name} back with catpanel accounts ${name} 0` : `${file} does not exist; paths.accounts_file must name the login:password file`];
    const label = found.generation ? `${file} (accounts generation ${found.generation})` : file;
    const mode = (stat.mode & 0o777).toString(8);
    if (!found.account)
        return ['fail', `${label} has ${found.count} account(s), none for ${name}, which uses account ${botId}`];
    if (stat.mode & 0o077)
        return ['warn', `${label} has an account for ${name} but is mode ${mode}, readable by other users; run chmod 600 ${file}`];
    return ['ok', `${label} (mode ${mode}) has an account for ${name}`];
}

function discordCheck(config) {
    const webhook = readWebhook(config);
    if (webhook.error)
        return ['warn', webhook.error];
    if (!webhook.url)
        return ['ok', `no webhook in ${webhook.file}; the bots get no Discord settings`];
    if (webhook.open)
        return ['warn', webhook.open];
    return ['ok', `webhook ${webhookId(webhook.url)}: reports from every bot, chat from ${config.discord.chat_bots.map((id) => botName(id)).join(', ') || 'no bot'}`];
}

function banTrackerCheck(config) {
    if (!config.ban_tracker.enabled)
        return ['ok', 'ban_tracker.enabled is off'];
    let api;
    try {
        api = readApiKey(config);
    } catch (error) {
        return ['warn', `cannot read ${config.ban_tracker.api_key_file} (${error.code ?? error.message})`];
    }
    if (api.error)
        return ['warn', api.error];
    if (!api.key)
        return ['ok', 'on, without a Steam Web API key: it reads public profile pages (catpanel bans set-key adds a key)'];
    const open = secretFileOpen(config.ban_tracker.api_key_file);
    return open ? ['warn', open] : ['ok', `on, with the Steam Web API key in ${config.ban_tracker.api_key_file}`];
}

function hostCheck(config, host) {
    const kernel = kernelProblems(host.procDir);
    let firejail = [];
    try {
        firejail = firejailConfigProblems(fs.readFileSync(host.firejailConfig, 'utf8'), { isolate: config.network.isolate });
    } catch {
    }
    const problems = [...kernel.map((item) => `${item.key} is ${item.value}, wants ${item.exact ? '' : 'at least '}${item.want} (${item.why})`), ...firejail.map((item) => `${host.firejailConfig}: ${item.text}`)];
    if (!problems.length)
        return ['ok', `kernel settings and ${host.firejailConfig} suit the bots`];
    return [firejail.some((item) => item.fatal) ? 'fail' : 'warn', `${problems.join('; ')}; catpanel setup fixes this`];
}

async function librariesCheck(config, host) {
    if (!config.game.check_libraries)
        return ['ok', 'game.check_libraries is off'];
    const tf2 = config.game.tf2_path;
    const source = config.steam.steamapps_source;
    const dir = tf2InstallReady(tf2) ? tf2 : (tf2.startsWith(`${host.steamappsTarget}/`) ? path.join(source, path.relative(host.steamappsTarget, tf2)) : null);
    if (!dir || !tf2InstallReady(dir))
        return ['warn', 'not checked: no TF2 to check (see tf2)'];
    const result = await (host.checkLibraries ?? checkGameLibraries)(config, { dir, runtimeScript: steamRuntimeScript(config.steam.shared_root) });
    if (result.skipped)
        return ['ok', `not checked: ${result.skipped}`];
    if (result.ok)
        return ['ok', `ldd finds every library of ${result.files.map((file) => path.basename(file)).join(' and ')}`];
    return ['fail', result.missing ? `ldd finds no ${result.missing.join(', ')} for TF2; install them (each bot start refuses until then)` : result.error];
}

function tf2Check(config, host) {
    const tf2 = config.game.tf2_path;
    if (tf2InstallReady(tf2))
        return { visible: true, result: ['ok', `${path.join(tf2, 'tf_linux64')} is visible`] };
    const target = host.steamappsTarget;
    const source = config.steam.steamapps_source;
    if (!config.steam.steamapps_mount)
        return { visible: false, result: ['fail', `no tf_linux64 in ${tf2}; run sudo mount --bind ${source} ${target} once per boot, or turn steam.steamapps_mount on`] };
    if (!tf2.startsWith(`${target}/`))
        return { visible: false, result: ['fail', `no tf_linux64 in ${tf2}, which is not under ${target}, the directory steamapps-mount fills`] };
    const fromSource = path.join(source, path.relative(target, tf2));
    if (!tf2InstallReady(fromSource))
        return { visible: false, result: ['fail', `no tf_linux64 in ${tf2} nor in ${fromSource}; point steam.steamapps_source, and STEAMAPPS_SOURCE in /etc/catpanel/root.conf, at the steamapps that holds TF2`] };
    return { visible: false, result: ['ok', `${target} is not mounted yet; the bot's start binds ${source} there through the root helper (steamapps-mount), and ${path.join(fromSource, 'tf_linux64')} exists`] };
}

async function networkCheck(config, botId, host) {
    const { isolate, require_vpn: requireVpn } = config.network;
    if (!isolate && !requireVpn)
        return ['ok', 'no namespace and no VPN check: the bot shares the host network and IP address'];
    const network = await resolveUplink(config.network, { envPath: host.envPath ?? process.env.PATH ?? '', run: host.runStatus });
    if (!network.ok)
        return ['fail', network.problem];
    const where = isolate ? `namespace catbotns${botId} out through ${network.uplink}` : `host network, VPN interface ${network.uplink} is up`;
    if (network.warning)
        return ['warn', `${where}; ${network.warning}`];
    return ['ok', `${where}${network.nordvpn ? '; nordvpn status says Connected' : ''}`];
}

function rootHelperCheck(config, needs, mode, host) {
    const helper = config.root_helper.path;
    if (mode === 'dry')
        return ['ok', 'dry run: root helper calls are recorded, not run'];
    if (!needs.length)
        return ['ok', 'not needed by this configuration'];
    const install = `sudo install -o root -g root -m 0755 ${host.repoHelper ?? 'v2/helper/catpanel-root'} ${helper}`;
    try {
        host.checkHelper(helper);
    } catch (error) {
        return ['fail', `${error.code === 'ENOENT' ? `${helper} is not installed` : error.message} (needed for ${needs.join(', ')}); run ${install}`];
    }
    if (host.repoHelper && !sameContent(helper, host.repoHelper))
        return ['warn', `${helper} differs from ${host.repoHelper}, so it may lack a verb this version calls; run ${install}`];
    return ['ok', `${helper} is root-owned and not writable by others (needed for ${needs.join(', ')}); the sudoers rule shows on first use`];
}

function toolsCheck(config, needs, mode, envPath) {
    const tools = [['firejail', config.jail.firejail], ['Xvfb', config.display.xvfb]];
    if (mode !== 'dry' && needs.length)
        tools.push(['sudo', config.root_helper.sudo]);
    const found = tools.map(([label, command]) => [label, findExecutable(command, envPath)]);
    const missing = found.filter(([, file]) => !file).map(([label]) => label);
    if (missing.length)
        return ['fail', `not found: ${missing.join(', ')}`];
    return ['ok', found.map(([label, file]) => `${label} ${file}`).join(', ')];
}

function displayCheck(config, botId) {
    const plan = displayPlan(config.display, botId);
    if (!plan)
        return ['fail', 'no display slot for this bot'];
    if (plan.kind === 'shared')
        return ['ok', `shared display :${plan.number}`];
    const socket = path.join(config.display.socket_dir, `X${plan.number}`);
    const lock = path.join(config.display.lock_dir, `.X${plan.number}-lock`);
    const owner = livePid(lock);
    if (fs.existsSync(socket) || owner.alive)
        return ['fail', `display :${plan.number} is in use (${fs.existsSync(socket) ? socket : `${lock}, pid ${owner.pid}`})`];
    if (fs.existsSync(lock))
        return ['warn', `${lock} is stale (pid ${owner.pid ?? '?'} is gone); Xvfb replaces it`];
    return ['ok', `display :${plan.number} is free`];
}

function portsCheck(config, botId, procDir) {
    const first = config.game.port_base + botId * config.game.port_stride;
    const last = first + config.game.port_stride - 1;
    const bound = boundUdpPorts(procDir);
    const busy = [];
    for (let port = first; port <= last; ++port)
        if (bound.has(port))
            busy.push(port);
    return busy.length ? ['fail', `UDP ${busy.join(', ')} already in use`] : ['ok', `UDP ${first}-${last} free`];
}

function oldPanelCheck(config, host) {
    const panel = livePid(host.oldPanelPidFile);
    const server = livePid(host.oldIpcServerPidFile);
    const segment = path.join(host.shmDir, LEGACY_IPC_SEGMENT);
    if (panel.alive)
        return ['fail', `the old panel is running (pid ${panel.pid} in ${host.oldPanelPidFile}); stop it first, since it starts bots with the same accounts`];
    if (server.alive)
        return ['warn', `the old IPC server is running (pid ${server.pid} in ${host.oldIpcServerPidFile}); v2 uses its own segment ${config.ipc.name}, but the old panel is usually started with it`];
    if (fs.existsSync(segment))
        return ['ok', `old panel and old IPC server not running; ${segment} is left over, which v2 ignores`];
    return ['ok', 'old panel and old IPC server not running'];
}

export async function runPreflight(config, { botId = 1, mode = 'real', host = {} } = {}) {
    const system = { ...HOST, ...host };
    const envPath = system.envPath ?? process.env.PATH ?? '';
    const name = botName(botId);
    const checks = [];
    const add = (check, [status, detail]) => checks.push({ check, status, detail });

    if (mode === 'dry')
        add('real_launch', ['ok', 'dry run: fake Steam, firejail, Xvfb and TF2']);
    else
        add('real_launch', config.bots.real_launch ? ['ok', 'bots.real_launch is true'] : ['fail', 'bots.real_launch is false; set it to true in the config file for the supervised run']);
    try {
        const auth = readAuthFile(config.web.auth_file);
        add('web_password', auth.password ? ['ok', `set in ${config.web.auth_file}`] : ['fail', 'no browser password yet; run catpanel auth set-password']);
    } catch (error) {
        add('web_password', ['fail', error.message]);
    }
    add('ipc_binary', executable(config.ipc.binary) ? ['ok', config.ipc.binary] : ['fail', `${config.ipc.binary} is not built; run make -C ${path.dirname(path.dirname(config.ipc.binary))}`]);
    add('accounts', accountsCheck(config, botId));
    const sdk64 = STEAM_SDK64_SOURCES.some((name) => fs.existsSync(path.join(config.steam.shared_root, name, 'steamclient.so')));
    if (!steamRootReady(config.steam.shared_root))
        add('steam_seed', ['fail', `${config.steam.shared_root} lacks steam.sh, ubuntu12_32/steam or ubuntu12_32/steam-runtime/run.sh`]);
    else
        add('steam_seed', sdk64 ? ['ok', `${config.steam.shared_root} is a ready Steam install with a 64-bit steamclient.so`] : ['fail', `${config.steam.shared_root} has no linux64/steamclient.so or ubuntu12_64/steamclient.so, which TF2 loads from ~/.steam/sdk64`]);
    const vguiProblem = config.steam.vgui ? vguiVersionProblem(config, [config.steam.shared_root]) : null;
    if (!config.steam.vgui)
        add('steam_vgui', ['ok', 'steam.vgui is off']);
    else if (vguiProblem)
        add('steam_vgui', ['warn', vguiProblem]);
    else
        add('steam_vgui', updatesBlocked(config.steam.shared_root) ? ['ok', `the shared Steam is build ${config.steam.vgui_target_version}, the VGUI client, and its steam.cfg blocks updates`] : ['warn', `the shared Steam is build ${config.steam.vgui_target_version}, but its steam.cfg does not block updates, so it can update itself to the new client; catpanel setup adds the block`]);
    const tf2 = tf2Check(config, system);
    add('tf2', tf2.result);
    add('tf2_libraries', await librariesCheck(config, system));
    const library = resolveCathookLibrary(config);
    add('cathook', library ? ['ok', library] : ['fail', `none of ${cathookLibraryCandidates(config).join(', ')} exists`]);
    const lineBuffer = lineBufferLibrary(config);
    if (!config.game.line_buffered)
        add('game_log', ['ok', 'game.line_buffered is off: TF2 output reaches the game log in 4 KiB blocks']);
    else
        add('game_log', lineBuffer ? ['ok', `TF2 output is line-buffered through ${lineBuffer}`] : ['warn', `no libstdbuf.so (${config.game.line_buffer_library ?? LINE_BUFFER_CANDIDATES.join(', ')}); TF2 output will reach the game log in 4 KiB blocks`]);
    add('network', await networkCheck(config, botId, system));
    const needs = rootHelperNeeds(config, tf2.visible);
    add('root_helper', rootHelperCheck(config, needs, mode, system));
    add('tools', toolsCheck(config, needs, mode, envPath));
    const jail = findJailPid(name, system.procDir);
    add('jail', jail ? ['fail', `a firejail named ${name} is running (pid ${jail}); stop that bot first`] : ['ok', `no firejail named ${name}`]);
    if (config.network.isolate) {
        const netns = path.join(system.netnsDir, `catbotns${botId}`);
        add('netns', fs.existsSync(netns) ? ['warn', `${netns} already exists (left from an earlier run?); netns-up reuses it while it works`] : ['ok', `no catbotns${botId}`]);
    } else {
        add('ports', portsCheck(config, botId, system.procDir));
    }
    add('display', displayCheck(config, botId));
    add('host', mode === 'dry' ? ['ok', 'dry run: not checked'] : hostCheck(config, system));
    add('discord', discordCheck(config));
    add('ban_tracker', banTrackerCheck(config));
    add('old_panel', oldPanelCheck(config, system));
    return { bot: name, ok: !checks.some((entry) => entry.status === 'fail'), checks };
}
