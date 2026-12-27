import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome } from './paths.js';

const BUILT_IPCD = fileURLToPath(new URL('../ipc/build/catpanel-ipcd', import.meta.url));
const REPO_BOT_CONFIG = fileURLToPath(new URL('../../configs/bot.conf', import.meta.url));

export { expandHome };

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config', 'catpanel', 'config.json');

export const STEAM_WINDOW_OPTIONS_HEADLESS = '-noreactlogin -silent -nominidumps -nobreakpad -cef-disable-gpu -cef-disable-gpu-compositing --disable-gpu --disable-gpu-compositing -no-browser -nofriendsui -noasync -nofasthtml -noshaders -oldtraymenu -single_core';
export const GAME_WINDOW_OPTIONS_HEADLESS = '-gl -silent -sw -w 640 -h 480';
export const GAME_WINDOW_OPTIONS_VISIBLE = '-gl -sw -w 1280 -h 720';

function opt(key, type, def, doc, extra = {}) {
    return { key, type, default: def, doc, ...extra };
}

export const SCHEMA = [
    opt('paths.state_dir', 'path', '~/.local/state/catpanel', 'Root of everything the daemon writes (run/, logs/, instances/ unless set separately).'),
    opt('paths.runtime_dir', 'path', null, 'Pid file, API token, daemon.json and Xvfb pid files. Default <state_dir>/run. The old panel used /opt/cathook/run as root.', { nullable: true, derive: (c) => path.join(c.paths.state_dir, 'run') }),
    opt('paths.logs_dir', 'path', null, 'Structured per-bot logs (<bot>.log, JSON lines) and raw output (<bot>.steam.log, <bot>.game.log, appended, never truncated). Default <state_dir>/logs.', { nullable: true, derive: (c) => path.join(c.paths.state_dir, 'logs') }),
    opt('paths.instances_dir', 'path', null, 'Parent of the bot homes b<N>. Default <state_dir>/instances, separate from the old user_instances/ so both panels can coexist.', { nullable: true, derive: (c) => path.join(c.paths.state_dir, 'instances') }),
    opt('paths.user_home', 'path', null, 'Home directory as seen inside the jail: firejail --private mounts the bot home there, so in-jail paths (Steam launcher, TF2 overlay, staged preload) are built from it. Default: the daemon user\'s home.', { nullable: true, derive: () => os.homedir() }),
    opt('paths.cathook_root', 'path', '/opt/cathook', 'cathook install root (bin/, data/, configs/, navmeshes/). Passed to TF2 as CATHOOK_ROOT and CATHOOK_ROOT_DIR.'),
    opt('paths.cathook_source', 'path', null, 'pastedhook (cathook) source tree that catpanel update pulls and builds. Default: the first with a CMakeLists.txt of <repo>/pastedhook and <repo>/../pastedhook, where the old ./update looked.', { nullable: true }),
    opt('paths.cathook_build_dir', 'path', null, 'Where catpanel update keeps its own clone of paths.cathook_source (src/, checked out at the commit that tree is on, uncommitted changes left out) and the Textmode build (build/). pastedhook\'s CMake writes include/config.h and bin/ into the tree it builds, so building the bots\' Textmode cathook in the source tree itself would change it. Default <state_dir>/cathook.', { nullable: true, derive: (c) => path.join(c.paths.state_dir, 'cathook') }),
    opt('paths.accounts_file', 'path', '~/.config/catpanel/accounts.txt', 'Steam accounts, one login:password per line, # starts a comment; bot N uses the N-th account. Read at launch, never logged, never put on a command line. Later accounts generations sit beside it, numbered as in the old panel (accounts.txt, then accounts1.txt, accounts2.txt, ...): a bot moved to generation G (by the ban tracker, or catpanel accounts) reads line N of the G-th file. The generation of each bot is kept in <state_dir>/generations.json.'),

    opt('web.bind', 'string', '127.0.0.1', 'Address the HTTP API listens on. The old panel listened on 0.0.0.0.'),
    opt('web.port', 'integer', 7655, 'HTTP API port; 0 picks a free port (written to <runtime_dir>/daemon.json). 7655 is the old panel\'s port, so use another one while both run.', { min: 0, max: 65535 }),
    opt('web.auth_file', 'path', '~/.config/catpanel/auth.json', 'scrypt hash of the operator password (mode 0600), written by catpanel auth set-password. No file means browser login is refused; the CLI keeps working with the bearer token.'),
    opt('web.sessions_file', 'path', null, 'Browser sessions, stored as SHA-256 of the cookie value so a daemon restart keeps people logged in. Default <state_dir>/sessions.json.', { nullable: true, derive: (c) => path.join(c.paths.state_dir, 'sessions.json') }),
    opt('web.session_idle_minutes', 'integer', 720, 'A browser session ends after this long without a request.', { min: 5, max: 525600 }),
    opt('web.session_max_hours', 'integer', 168, 'A browser session ends this long after login, used or not.', { min: 1, max: 8760 }),
    opt('web.allowed_hosts', 'string[]', [], 'Extra Host names (with or without :port) the panel answers to, for access through a LAN name or address. Loopback names and the bind address are always allowed; any other Host gets 421, which blocks DNS rebinding.', { pattern: /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/ }),
    opt('web.secure_cookies', 'boolean', false, 'Mark the session cookie Secure. Turn on only behind an HTTPS proxy: browsers drop Secure cookies over plain http.'),
    opt('web.login_attempts_per_minute', 'integer', 10, 'Failed logins allowed per client address per minute (three times this in total) before 429. The old panel allowed 10 per address.', { min: 1, max: 1000 }),

    opt('bots.count', 'integer', 0, 'Number of bot slots, b1 to bN: the panel lists them even while idle, and "all" means them (the old panel\'s quota). Set from the UI or with catpanel bots N, which save it here.', { min: 0, max: 200 }),
    opt('bots.autostart', 'integer[]', [], 'Bot ids the daemon starts on launch.', { min: 1, max: 200 }),
    opt('bots.kill_grace_seconds', 'integer', 8, 'Seconds between SIGTERM and SIGKILL when stopping a bot\'s processes.', { min: 0, max: 600 }),
    opt('bots.real_launch', 'boolean', false, 'Allow launching real Steam and TF2. Off until the first supervised one-bot run (phase 7); dry-run launches are always allowed.'),

    opt('scheduler.start_delay_seconds', 'integer', 30, 'A new start wave (a Steam boot granted while no bot is booting) waits this long after the previous wave began, as the old panel\'s start lane did. A started or restarted bot waits in state queued until the scheduler grants it a boot slot.', { min: 0, max: 3600 }),
    opt('scheduler.max_starting', 'integer', 3, 'How many bots may be starting at once, from preparing until running (the old panel\'s max concurrent bots, 3). Steam boots are limited further by steam_boot_concurrency.', { min: 1, max: 200 }),
    opt('scheduler.steam_boot_concurrency', 'integer', 5, 'How many bots may be booting Steam at once: from preparing until steam_ready, a failure or a stop.', { min: 1, max: 200 }),
    opt('scheduler.steam_boot_delay_seconds', 'integer', 3, 'Least time between two Steam boot grants. Queued bots go in order of their last boot, longest ago first, and higher bot ids first among equals (the old start lane order).', { min: 0, max: 3600 }),

    opt('restart.max_failures', 'integer', 8, 'Failures allowed inside restart.window_seconds before the bot is paused and needs a manual restart.', { min: 1, max: 1000 }),
    opt('restart.window_seconds', 'integer', 600, 'Sliding window for restart.max_failures.', { min: 1, max: 86400 }),
    opt('restart.stable_seconds', 'integer', 60, 'A bot running this long has its failure count reset.', { min: 1, max: 86400 }),
    opt('restart.delays_seconds', 'integer[]', [10, 30, 90], 'Backoff before the n-th consecutive restart; the last value repeats.', { min: 0, max: 86400, nonEmpty: true }),

    opt('display.mode', 'enum', 'per_bot', 'per_bot: one Xvfb per bot on :<per_bot.base + id>; chunked: bots share Xvfb servers from :<chunked.base>; shared: every bot uses display.shared_display, which v2 does not start.', { values: ['per_bot', 'chunked', 'shared'] }),
    opt('display.visible', 'boolean', false, 'Show Steam and TF2 windows on display.shared_display (requires display.mode shared); changes the default window options and turns off headless Steam graphics.'),
    opt('display.shared_display', 'string', ':699', 'X display used in shared mode.', { pattern: /^:[0-9]+$/ }),
    opt('display.screen', 'string', null, 'Xvfb -screen 0 geometry. Default 640x480x24 in textmode, 1x1x24 otherwise.', { nullable: true, pattern: /^[0-9]+x[0-9]+x[0-9]+$/, derive: (c) => (c.game.textmode ? '640x480x24' : '1x1x24') }),
    opt('display.max_clients', 'integer', 512, 'Xvfb -maxclients for chunked displays.', { values: [64, 128, 256, 512] }),
    opt('display.per_bot.base', 'integer', 100, 'Display number of bot 0 in per_bot mode (bot N gets :base+N).', { min: 1, max: 60000 }),
    opt('display.chunked.base', 'integer', 699, 'First display number in chunked mode.', { min: 1, max: 60000 }),
    opt('display.chunked.bots_per_display', 'integer', 1, 'Bots per chunked display (the old config.js default is 1, its code fallback 25).', { min: 1, max: 512 }),
    opt('display.chunked.max_displays', 'integer', 12, 'Number of chunked displays.', { min: 1, max: 1000 }),
    opt('display.pid_dir', 'path', null, 'Where Xvfb pid files go; a pid file is how v2 recognises a server it started. Default <runtime_dir>/xvfb.', { nullable: true, derive: (c) => path.join(c.paths.runtime_dir, 'xvfb') }),
    opt('display.xvfb', 'string', 'Xvfb', 'Xvfb executable.'),
    opt('display.socket_dir', 'path', '/tmp/.X11-unix', 'Directory of X sockets X<N>; only tests and dry runs change it.'),
    opt('display.lock_dir', 'path', '/tmp', 'Directory of X lock files .X<N>-lock; only tests and dry runs change it.'),
    opt('display.start_timeout_seconds', 'integer', 3, 'How long to wait for a new Xvfb socket.', { min: 1, max: 120 }),

    opt('network.isolate', 'boolean', true, 'Run each bot in its own network namespace catbotns<N> (veth 10.200.<N>.1/.2, NAT through network.uplink) via the root helper. The old panel always did this.'),
    opt('network.uplink', 'string', null, 'Interface the bot namespaces are NATed out of. Default: with network.require_vpn the first interface that is up of network.vpn_interfaces (nordlynx and nordtun first), otherwise the interface of the default route. The daemon resolves it when a bot starts and tears the namespace down with the same one.', { nullable: true, pattern: /^[A-Za-z0-9._@:-]{1,15}$/ }),
    opt('network.dns', 'string[]', ['1.1.1.1', '8.8.8.8'], 'firejail --dns servers for the Steam session.'),
    opt('network.require_vpn', 'boolean', true, 'Refuse to start a bot unless a VPN interface is up: network.uplink, which must then match network.vpn_interfaces, or else the first of those that is up. For nordlynx and nordtun, when the network.nordvpn CLI exists, its status must also say Connected; for tailscale*, Tailscale must use an exit node. That interface becomes the namespace uplink, and the kill switch lets the bot send only through it. false: the bots use network.uplink or the default-route interface with this host\'s own IP address, and every start logs a warning (the old --nonordvpnrisk / CAT_ALLOW_NO_VPN=1).'),
    opt('network.vpn_interfaces', 'string[]', ['nordlynx', 'nordtun', 'tun*', 'wg*', 'tailscale0', 'proton0'], 'Interface names that count as a VPN for network.require_vpn; * matches any characters (wg* is WireGuard, tun* OpenVPN). Add the name your VPN uses if it is not here. With a VPN, every bot can only send through that interface: its namespace has a kill switch, so if the VPN drops, bot traffic is refused instead of leaving through the normal connection.', { pattern: /^[A-Za-z0-9._@:*-]{1,15}$/, nonEmpty: true }),
    opt('network.tailscale', 'string', 'tailscale', 'Tailscale CLI, looked up on PATH unless it contains a slash. When the VPN interface is tailscale*, tailscale status --json must show an exit node in use, or the bots would reach only the tailnet.'),
    opt('network.nordvpn', 'string', 'nordvpn', 'NordVPN CLI, looked up on PATH unless it contains a slash. Only consulted when it exists, as nordvpn status; other VPNs need only their interface.'),
    opt('network.sysfs_dir', 'path', '/sys/class/net', 'Where interface flags are read (<name>/flags); only tests and dry runs change it.'),
    opt('network.route_file', 'path', '/proc/net/route', 'Routing table read for the default-route interface; only tests and dry runs change it.'),

    opt('root_helper.path', 'path', '/usr/local/libexec/catpanel-root', 'Root-owned copy of helper/catpanel-root that the sudoers rule allows (installed by setup, phase 9). sudo never runs the repository copy: the daemon refuses a helper that is not root-owned or is writable by others.'),
    opt('root_helper.sudo', 'string', 'sudo', 'sudo executable; the helper is called as sudo -n <path> <verb> <args>.'),
    opt('jail.firejail', 'string', 'firejail', 'firejail executable.'),
    opt('jail.private_dev', 'boolean', false, 'Give the Steam session --private-dev instead of --read-write=/dev/shm. A private /dev hides the host /dev/shm, so the root helper verb ipc-inject then binds the host /dev/shm into the jail; without it the jail already shares the host /dev/shm and no root step is needed.'),
    opt('jail.read_write', 'string[]', ['/opt/cathook', '/opt/catbot-shared-steam', '/opt/steamapps'], 'Paths the session jail may write (--read-write=).'),

    opt('steam.launcher', 'string', '~/.steam/steam/steam.sh', 'Steam launcher as seen inside the jail; ~ is paths.user_home.'),
    opt('steam.shared_root', 'path', '/opt/catbot-shared-steam', 'Shared Steam install (bind-mounted by setup) that bot homes link or overlay.'),
    opt('steam.seed_mode', 'enum', 'links', 'links: per-bot Steam dir of symlinks into steam.shared_root with private appcache/config/logs/package/userdata (what bot.js does today); overlay: overlayfs per bot through the root helper (bot.js has this code but never calls it).', { values: ['links', 'overlay'] }),
    opt('steam.overlay_dir', 'path', '/opt/cathook/steam-overlays', 'upper/work/merged directories for seed_mode overlay. Baked into the root helper as well.'),
    opt('steam.steamapps_mount', 'boolean', true, 'When game.tf2_path has no tf_linux64, ask the root helper (steamapps-mount) to bind the host steamapps onto /opt/steamapps before the bot starts, as the old bot.js did as root. The mount stays until reboot and is shared by every bot.'),
    opt('steam.steamapps_source', 'path', null, 'Host steamapps that steamapps-mount binds onto /opt/steamapps. The root helper never takes it from the daemon: it reads STEAMAPPS_SOURCE from /etc/catpanel/root.conf (setup writes it, phase 9) or uses ~/.steam/steam/steamapps of the sudo caller. This key only tells preflight where to look and must agree with it. Default: ~/.steam/steam/steamapps.', { nullable: true, derive: () => path.join(os.homedir(), '.steam/steam/steamapps') }),
    opt('steam.cached_login', 'boolean', false, 'Start Steam with -login <user> only, so the password never enters the jail, and rely on the login Steam saved in the bot home on an earlier start with the password. Off by default. Measured on 2026-12-24 with the pinned build: it does not log in this way (LogonFailure, then it keeps reconnecting), so the option stays off until a home is prepared with RememberPassword.'),
    opt('steam.vgui', 'boolean', true, 'Pass -vgui to Steam (old VGUI client).'),
    opt('steam.vgui_target_version', 'string', '1689034492', 'Steam client build expected for -vgui (the version in package/steam_client_ubuntu12*): preflight and the bot log warn when the installed build differs, as the old panel did.'),
    opt('steam.window_options', 'string', null, 'Extra Steam arguments. Default: none when visible, otherwise the headless set (-noreactlogin -silent ... -single_core).', { nullable: true, derive: (c) => (c.display.visible ? '' : STEAM_WINDOW_OPTIONS_HEADLESS) }),
    opt('steam.headless_graphics', 'boolean', true, 'Force Mesa llvmpipe and disable Steam Vulkan layers in the session jail. Ignored when display.visible.'),
    opt('steam.skip_dbus_run_session', 'boolean', true, 'Start Steam with a dead DBus address instead of dbus-run-session.'),
    opt('steam.ld_library_path', 'string', '', 'LD_LIBRARY_PATH given to the session jail (the old panel forwarded its own).'),
    opt('steam.extra_preload', 'string[]', [], 'Extra libraries preloaded into Steam and TF2 (old STEAM_LD_PRELOAD); missing files are skipped, libcatsteamtxtmode.so is never added to TF2.'),
    opt('steam.txtmode.enabled', 'boolean', false, 'Preload the cat-steamtxtmode shim into Steam. bot.js hard-codes this off today. The shim\'s synthetic hardware identity is never enabled by v2.'),
    opt('steam.txtmode.hide_windows', 'boolean', true, 'Shim setting CAT_STEAM_TXTMODE_HIDE_WINDOWS.'),
    opt('steam.txtmode.drop_draws', 'boolean', true, 'Shim setting CAT_STEAM_TXTMODE_DROP_DRAWS.'),
    opt('steam.txtmode.frame_interval_us', 'integer', 8000, 'Shim setting CAT_STEAM_TXTMODE_FRAME_INTERVAL_US.', { min: 0, max: 1000000 }),
    opt('steam.txtmode.library', 'path', null, 'Shim library (32-bit). Default: first existing of <cathook_root>/botpanel/cat-steamtxtmode/bin/lib64/libcatsteamtxtmode.so, <cathook_root>/lib64/libcatsteamtxtmode.so.', { nullable: true }),
    opt('steam.txtmode.library64', 'path', null, 'Shim library (64-bit). Default: <cathook_root>/botpanel/cat-steamtxtmode/bin/libx64/libcatsteamtxtmode.so if present.', { nullable: true }),
    opt('steam.webhelper.trim', 'boolean', true, 'CAT_STM_WEBHELPER_TRIM for the session jail.'),
    opt('steam.webhelper.single', 'boolean', false, 'CAT_STM_WEBHELPER_SINGLE for the session jail.'),
    opt('steam.webhelper.nosandbox', 'boolean', true, 'CAT_STM_WEBHELPER_NOSANDBOX for the session jail.'),
    opt('steam.webhelper.cleanup', 'boolean', false, 'Once a bot is running, kill the extra steamwebhelper processes in its Steam tree after cleanup_seconds and leave the main one, as the old steamwebhelper_cleanup did (off there too).'),
    opt('steam.webhelper.cleanup_seconds', 'integer', 10, 'Seconds a bot runs before the webhelper cleanup.', { min: 0, max: 3600 }),
    opt('steam.client_initialized_game_delay_seconds', 'integer', 8, 'Delay between Steam ready (logon OK and System startup time) and the TF2 launch.', { min: 0, max: 3600 }),
    opt('steam.logged_in_game_delay_seconds', 'integer', 10, 'Least time between the Steam logon and the TF2 launch, to let SteamAPI settle; the launch waits for the longer of this and client_initialized_game_delay_seconds after Steam is ready, as bot.js did.', { min: 0, max: 3600 }),
    opt('steam.login_timeout_seconds', 'integer', 60, 'Restart a Steam that has not logged in and become ready this long after launch; a Steam update download starts the count again. 0 disables. The old panel\'s auto_restart_steam_if_not_logged_within (60).', { min: 0, max: 86400 }),
    opt('steam.login_ui_timeout_seconds', 'integer', 0, 'Restart Steam, clearing its webhelper caches first, when steamui_login.txt has not appeared in its logs this long after launch; 0 disables (CAT_STEAM_LOGIN_UI_TIMEOUT_SECONDS, off in the old panel too). Steam started with -login and -vgui writes no steamui_login.txt (none in the first real runs), so turning this on restarts every start; it is not in the UI\'s settings for that reason.', { min: 0, max: 86400 }),
    opt('steam.assume_ready_seconds', 'integer', 0, 'Treat Steam as ready after this long without a readiness marker; 0 disables.', { min: 0, max: 86400 }),
    opt('steam.startup_hard_timeout_seconds', 'integer', 900, 'Give up on a Steam start that has not become ready after this long.', { min: 1, max: 86400 }),
    opt('steam.clear_logs', 'boolean', true, 'Delete the bot\'s Steam logs (logs/*.txt and *.log, error.log) before each Steam start, so the log watcher reads this start\'s lines only, as the old panel did.'),
    opt('steam.reset_on_runtime_error', 'boolean', true, 'When Steam reports missing 32-bit libraries, a library it cannot load or a Steam Runtime it cannot set up, run steam --reset in the jail (no network) before the next start, as the old panel did.'),
    opt('steam.reset_timeout_seconds', 'integer', 120, 'Longest a steam --reset may run before it is killed and the start goes on.', { min: 5, max: 3600 }),

    opt('game.tf2_path', 'path', '/opt/steamapps/common/Team Fortress 2', 'Shared TF2 install.'),
    opt('game.tf2_overlay', 'boolean', true, 'Run TF2 from a per-bot symlink tree <home>/pup_tf2 with a private tf/cfg and videoconfig.'),
    opt('game.textmode', 'boolean', true, 'Textmode TF2: software Mesa, mimalloc tuning, -noshaderapi -nomouse -particles 0, textmode cathook library.'),
    opt('game.launch_mode', 'enum', 'direct', 'direct: TF2 is started inside the Steam jail with firejail --join. steam: as the old steam mode, Steam starts TF2 (steam -applaunch 440 in the jail), with TF2\'s launch options in the bot\'s own userdata/*/config/localconfig.vdf (the overlay off). The launch options run the same script as direct mode through bash -c, so TF2 still starts from the bot\'s overlay with its own autoexec, environment and cathook preload (the old steam mode ran Steam\'s shared install with the variables in front of %command%). catpanel finds tf_linux64 in the Steam tree and watches it through /proc; its output reaches the Steam log, and the game log keeps the console log. Steam reads localconfig.vdf at login, so the options are written at each launch for the next one too; the first launch of a fresh home can miss them.', { values: ['direct', 'steam'] }),
    opt('game.steam_launch_timeout_seconds', 'integer', 90, 'With launch_mode steam: how long Steam may take to start tf_linux64 after -applaunch 440 before the attempt counts as failed.', { min: 5, max: 3600 }),
    opt('game.binary', 'string', './tf_linux64', 'TF2 executable, relative to the TF2 directory.'),
    opt('game.check_libraries', 'boolean', true, 'Before a start, run ldd on tf_linux64 and bin/linux64/engine.so with the game\'s library path (the Steam Runtime\'s, then the TF2 bin directories) and refuse the start when one is not found, as the old panel did; preflight runs the same check.'),
    opt('game.console_log', 'boolean', true, 'Start TF2 with -condebug, which writes its console line by line to tf/console.log in the bot\'s private TF2 overlay, and copy every new line into <bot>.game.log as "console: <line>". TF2 does not print its console to stdout, so without this the output of catpanel ipc exec commands never reaches the log. Only with game.tf2_overlay, since a shared tf/ would mix the bots\' consoles; console.log is emptied at each TF2 start, and the game log keeps the history.'),
    opt('game.line_buffered', 'boolean', true, 'Line-buffer TF2\'s stdout and stderr the way stdbuf -oL -eL does, by adding game.line_buffer_library to TF2\'s LD_PRELOAD after the staged cathook library and setting _STDBUF_O=L and _STDBUF_E=L. Without it glibc writes TF2\'s output into <bot>.game.log in 4 KiB blocks, so recent lines show up late or, when TF2 is killed, never. stdbuf itself is not run, so cathook is never preloaded into it.'),
    opt('game.line_buffer_library', 'path', null, 'libstdbuf.so from coreutils. Default: the first that exists of /usr/lib/coreutils/libstdbuf.so (Arch), /usr/libexec/coreutils/libstdbuf.so (Fedora), /usr/lib/x86_64-linux-gnu/coreutils/libstdbuf.so (Debian, Ubuntu) and /usr/lib64/coreutils/libstdbuf.so; when none is found, TF2 output stays block-buffered and every start logs a warning.', { nullable: true }),
    opt('game.window_options', 'string', null, 'TF2 window arguments. Default -gl -silent -sw -w 640 -h 480, or -gl -sw -w 1280 -h 720 when visible.', { nullable: true, derive: (c) => (c.display.visible ? GAME_WINDOW_OPTIONS_VISIBLE : GAME_WINDOW_OPTIONS_HEADLESS) }),
    opt('game.fps_max', 'integer', 30, 'TF2 +fps_max; 0 removes the cap.', { min: 0, max: 1000 }),
    opt('game.low_priority', 'boolean', true, 'Pass -low to TF2.'),
    opt('game.sound', 'boolean', false, 'Leave TF2 sound on (drops -nosound in textmode).'),
    opt('game.core_dumps', 'boolean', false, 'Run TF2 with ulimit -c unlimited and keep the core in the crash bundle (systemd-coredump stores it; catpanel copies it with coredumpctl dump). Cores are large: crash.keep_cores limits how many stay.'),
    opt('game.gdb_crash_reports', 'boolean', false, 'After a TF2 crash, write gdb.txt into the crash bundle: coredumpctl info, then gdb --batch on the core (info threads, info sharedlibrary, thread apply all bt), as bot.js did, but as you and not as root. Implies ulimit -c unlimited for TF2; the core is deleted afterwards unless game.core_dumps is on. Needs gdb and systemd-coredump.'),
    opt('game.bot_config', 'path', null, 'cathook\'s bot settings, which every bot loads with cat_load bot from <cathook_root>/data/configs/bot.conf. Default: the repository\'s configs/bot.conf, which the old ./start installed at every start.', { nullable: true, derive: () => REPO_BOT_CONFIG }),
    opt('game.install_bot_config', 'boolean', true, 'Copy game.bot_config to <cathook_root>/data/configs/bot.conf (where cathook reads it) and <cathook_root>/configs/bot.conf whenever it differs: at catpanel start, go and reload, in catpanel update and in setup, as the old ./start did. Bots load it at their next start.'),
    opt('game.cathook_log_dir', 'path', '/tmp', 'Directory inside the bot\'s jail where cathook writes cathook-<user>-<pid>.log (the jail\'s private /tmp). After a TF2 crash catpanel copies the newest one into the crash bundle through firejail --join, before the jail is torn down.'),
    opt('game.port_base', 'integer', 30000, 'Port block of bot 0; bot N uses base + N*stride: -port, tv_port = +1, clientport +2 .. +stride-1.', { min: 1024, max: 65535 }),
    opt('game.port_stride', 'integer', 10, 'Ports per bot.', { min: 10, max: 1000 }),
    opt('game.dxvk_log_level', 'string', 'none', 'DXVK_LOG_LEVEL in textmode.', { pattern: /^[a-z]+$/ }),
    opt('game.lavapipe_icd', 'path', '/usr/share/vulkan/icd.d/lvp_icd.json', 'Vulkan ICD forced in textmode when the file exists.'),
    opt('game.attach_delay_seconds', 'integer', 0, 'CATHOOK_ATTACH_DELAY_SECONDS for TF2.', { min: 0, max: 3600 }),
    opt('game.library', 'path', null, 'cathook library staged as the TF2 preload. Default: first existing of <cathook_root>/bin/libcathooktextmode.so, libcathook-textmode.so (textmode) or libcathook.so.', { nullable: true }),

    opt('ipc.name', 'string', 'catpanel_ipc', 'Shared-memory segment /dev/shm/<name> that catpanel-ipcd manages. Bots get cat set ipc.server <name> before cat_ipc_connect in their autoexec, so v2 runs beside the old server on cathook_followbot_server. With cathook_followbot_server itself the autoexec is left as bot.js wrote it.', { pattern: /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/ }),
    opt('ipc.binary', 'path', null, 'catpanel-ipcd executable (make -C v2/ipc). Default v2/ipc/build/catpanel-ipcd.', { nullable: true, derive: () => BUILT_IPCD }),
    opt('ipc.dead_seconds', 'integer', 10, 'Heartbeat age after which catpanel-ipcd frees a peer slot; SimpleIPC uses 10.', { min: 2, max: 3600 }),
    opt('ipc.sweep_ms', 'integer', 2000, 'How often catpanel-ipcd frees dead peer slots, as the old server did every 2 s.', { min: 100, max: 60000 }),
    opt('ipc.lock_timeout_ms', 'integer', 1000, 'How long catpanel-ipcd tries to take the shared mutex before an operation fails (it polls and never sleeps on the lock).', { min: 10, max: 60000 }),
    opt('ipc.stuck_lock_seconds', 'integer', 30, 'A shared mutex held this long by the same owner counts as stuck (its holder died or is stopped).', { min: 1, max: 86400 }),
    opt('ipc.break_stuck_lock', 'boolean', true, 'Release a stuck mutex, as cathook\'s ipc_fix_deadlock does by hand. Off: only report it.'),
    opt('ipc.send_spacing_ms', 'integer', 1250, 'Minimum gap between two commands that reach the same peer; a command for every peer counts for each one. cathook reads IPC at most once a second and runs the commands of one read newest first, so two commands closer than that run in reverse.', { min: 0, max: 10000 }),
    opt('ipc.wrap_guard_ms', 'integer', 1250, 'Wait after the previous command, whatever its target, before one that lands in ring slot 0, so every client has read the slots before it. Clients scan the ring in slot order and drop commands across the wrap, and cathook reads once a second.', { min: 0, max: 60000 }),
    opt('ipc.query_interval_ms', 'integer', 2000, 'How often the daemon reads the peer table and matches peers to bots.', { min: 100, max: 60000 }),
    opt('ipc.request_timeout_ms', 'integer', 5000, 'A catpanel-ipcd request taking longer restarts catpanel-ipcd (it adopts the segment, so peers stay connected).', { min: 500, max: 120000 }),
    opt('ipc.timeout_seconds', 'integer', 300, 'Time for a launched TF2 to show up as an IPC peer before the bot is restarted.', { min: 1, max: 86400 }),
    opt('ipc.stale_seconds', 'integer', 45, 'A matched peer whose heartbeat is older than this counts as missing.', { min: 1, max: 86400 }),
    opt('ipc.identity_timeout_seconds', 'integer', 60, 'Restart a running bot whose IPC peer has had no Steam friend id this long; 0 disables.', { min: 0, max: 86400 }),
    opt('ipc.missing_hard_limit_seconds', 'integer', 180, 'Restart a running bot whose IPC peer has been missing or stale this long; 0 disables.', { min: 0, max: 86400 }),
    opt('ipc.restart_unresponsive', 'boolean', true, 'Restart a running bot whose IPC peer stays missing, stale or without a Steam id past missing_hard_limit_seconds or identity_timeout_seconds. Off: the bot is left running and logged as unresponsive. The old panel\'s Auto-restart nonresponsive bots box; settable from the UI.'),

    opt('crash.enabled', 'boolean', true, 'Write a crash bundle after every TF2 or Steam exit catpanel did not ask for (a nonzero code, a signal, or an adopted or Steam-started process that disappeared): summary.json (exit, state, attempt, IPC peer, masked command line), the last log_lines of the game and Steam logs, the cathook log from the jail, and gdb.txt or the core when those are on. Nothing is overwritten by a restart.'),
    opt('crash.dir', 'path', null, 'Crash bundles, one directory per bot. Default <state_dir>/crashes.', { nullable: true, derive: (c) => path.join(c.paths.state_dir, 'crashes') }),
    opt('crash.keep', 'integer', 20, 'Crash bundles kept per bot; the oldest go first.', { min: 1, max: 1000 }),
    opt('crash.keep_cores', 'integer', 2, 'Core files kept per bot (in the newest bundles) when game.core_dumps is on.', { min: 0, max: 100 }),
    opt('crash.log_lines', 'integer', 400, 'Lines of the game and Steam logs a crash bundle keeps.', { min: 10, max: 100000 }),

    opt('metrics.interval_seconds', 'integer', 5, 'How often the daemon reads the CPU, threads and RSS of each bot\'s Steam and TF2 processes from /proc; 0 turns metrics off.', { min: 0, max: 3600 }),
    opt('metrics.memory_interval_seconds', 'integer', 30, 'How often each bot\'s memory is read as PSS from /proc/<pid>/smaps_rollup, at most four bots per metrics tick. PSS splits shared pages between the processes that share them, so the twelve steamwebhelpers of a Steam count their common libraries once; RSS added up counts them twelve times. The panel shows PSS, with RSS in the tooltip.', { min: 5, max: 3600 }),

    opt('ban_tracker.enabled', 'boolean', false, 'Check the Steam accounts of running bots for bans, one bot every interval_seconds, as the old panel\'s Account ban tracker box did. With a Steam Web API key (api_key_file) it asks GetPlayerBans and GetPlayerSummaries; without one, or when the API fails, it reads the public profile page. A ban today, a new ban since the first check of that account, or a profile missing on two checks counts as confirmed. Settable from the UI.'),
    opt('ban_tracker.advance_generation', 'boolean', true, 'On a confirmed ban, move the bot to its next accounts generation (the same line of the next accounts file) and restart it, as the old panel did; when that file has no line for the bot, it is stopped. Off: only report the ban. Settable from the UI.'),
    opt('ban_tracker.interval_seconds', 'integer', 15, 'Seconds between two checks; each check looks at the next running bot, so with 30 running bots each is checked every 30 intervals. Settable from the UI.', { min: 5, max: 3600 }),
    opt('ban_tracker.recheck_seconds', 'integer', 5, 'A profile that is not found is checked again after this many seconds before it counts.', { min: 1, max: 600 }),
    opt('ban_tracker.api_key_file', 'path', '~/.config/catpanel/steam-web-api-key', 'Steam Web API key, one line (catpanel bans set-key writes it, mode 0600). Never logged.'),

    opt('discord.webhook_file', 'path', '~/.config/catpanel/discord.webhook', 'Discord webhook URL, one line (catpanel discord set writes it, mode 0600). When it is set, every bot\'s autoexec gets cathook\'s discord settings after cat_load bot, as the old panel wrote them: reports from every bot, chat from discord.chat_bots. Read at each bot start; masked in the raw logs.'),
    opt('discord.chat_bots', 'integer[]', [1], 'Bots whose cathook relays chat to the webhook (discord.chat true); the old panel used b1 only. Every bot sends reports.', { min: 1, max: 200 }),

    opt('navmesh.sync', 'boolean', true, 'catpanel update fetches the navmesh database and copies its .nav files into the TF2 maps directory, as the old ./update did. cathook\'s navparser reads <game dir>/maps/<map>.nav.'),
    opt('navmesh.repository', 'string', 'https://github.com/GatoPotato658/catbot-database', 'Git repository of the navmesh database (the one the old ./update cloned); its "nav meshes" directory holds the .nav files.', { pattern: /^[^\s-]\S{0,500}$/ }),
    opt('navmesh.branch', 'string', 'master', 'Branch of navmesh.repository.', { pattern: /^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,99}$/ }),
    opt('navmesh.checkout_dir', 'path', null, 'catpanel\'s own shallow checkout of navmesh.repository, reset to the fetched branch on each update; a checkout with local changes is left as it is. Default <state_dir>/catbot-database (the old ./update used <repo>/catbot-database, which v2 leaves alone).', { nullable: true, derive: (c) => path.join(c.paths.state_dir, 'catbot-database') }),
    opt('navmesh.maps_dir', 'path', null, 'Where the .nav files go. Default <game.tf2_path>/tf/maps, or <steam.steamapps_source>/common/Team Fortress 2/tf/maps while game.tf2_path is not mounted; bot overlays link tf/maps there. Only .nav files are written, and only when they differ. (The old ./update\'s CAT_UPDATE_HOST_NAVMESHES chose between /opt/steamapps and the host TF2, the same install behind a link.)', { nullable: true }),

    opt('log.debug', 'boolean', false, 'Write debug records (launch details, preload paths) to the structured logs.'),
    opt('log.max_bytes', 'integer', 10485760, 'Size at which a log file is rotated to <name>.1.', { min: 4096, max: 1073741824 }),
    opt('log.keep', 'integer', 5, 'Rotated generations kept per log file.', { min: 1, max: 100 })
];

const SCHEMA_BY_KEY = new Map(SCHEMA.map((entry) => [entry.key, entry]));

export const LEGACY_ENV = [
    { name: 'CAT_ALLOW_NO_VPN', status: 'mapped', key: 'network.require_vpn', note: '1 = require_vpn false.' },
    { name: 'CAT_AUTO_RESTART_MAX_FAILURES', status: 'mapped', key: 'restart.max_failures' },
    { name: 'CAT_AUTO_RESTART_STABLE_SECONDS', status: 'mapped', key: 'restart.stable_seconds' },
    { name: 'CAT_AUTO_RESTART_WINDOW_SECONDS', status: 'mapped', key: 'restart.window_seconds' },
    { name: 'CAT_BOT_ID', status: 'emitted', note: 'Set by the panel in the TF2 environment, not a setting.' },
    { name: 'CAT_BOT_NAME', status: 'emitted', note: 'Set by the panel in the TF2 environment, not a setting.' },
    { name: 'CAT_BOT_START_DELAY_SECONDS', status: 'mapped', key: 'scheduler.start_delay_seconds' },
    { name: 'CAT_BOT_TF2_OVERLAY', status: 'mapped', key: 'game.tf2_overlay' },
    { name: 'CAT_CHUNKED_X_DISPLAY', status: 'mapped', key: 'display.mode', note: '1 = chunked (only when per-bot displays are off in ch-settings.json).' },
    { name: 'CAT_CHUNKED_X_DISPLAY_BASE', status: 'mapped', key: 'display.chunked.base' },
    { name: 'CAT_CHUNKED_X_DISPLAY_BOTS_PER_DISPLAY', status: 'mapped', key: 'display.chunked.bots_per_display' },
    { name: 'CAT_CHUNKED_X_DISPLAY_MAX_CLIENTS', status: 'mapped', key: 'display.max_clients' },
    { name: 'CAT_CHUNKED_X_DISPLAY_MAX_DISPLAYS', status: 'mapped', key: 'display.chunked.max_displays' },
    { name: 'CAT_CHUNKED_X_DISPLAY_PID_DIR', status: 'mapped', key: 'display.pid_dir' },
    { name: 'CAT_DEBUG_INJECTION', status: 'mapped', key: 'log.debug' },
    { name: 'CAT_DEFAULT_DISPLAY', status: 'mapped', key: 'display.shared_display' },
    { name: 'CAT_DISCORD_WEBHOOK', status: 'mapped', key: 'discord.webhook_file', note: 'A secret, so v2 keeps it in a file that catpanel discord set writes (the old panel also read ../discord.webhook). The old panel wrote the URL unquoted, which the console splits at the colon and cuts at //; v2 quotes it.' },
    { name: 'CAT_DISPLAY', status: 'mapped', key: 'display.shared_display', note: 'start used it for the visible-window display.' },
    { name: 'CAT_DISPLAY_BACKEND', status: 'dropped', note: 'xpra|xvfb for the shared display started by start. v2 starts only per-bot or chunked Xvfb; in shared mode the display is started outside v2.' },
    { name: 'CAT_DXVK_LOG_LEVEL', status: 'mapped', key: 'game.dxvk_log_level' },
    { name: 'CAT_FIREJAIL_NET', status: 'obsolete', note: 'bot.js computes FIREJAIL_NET but never uses it; the session always used --netns=catbotns<N>. See network.isolate.' },
    { name: 'CAT_FIREJAIL_PRIVATE_DEV', status: 'mapped', key: 'jail.private_dev' },
    { name: 'CAT_GAME_CORE_DUMPS', status: 'mapped', key: 'game.core_dumps', note: 'start did not forward it, so it never reached bot.js under sudo.' },
    { name: 'CAT_GAME_FPS_MAX', status: 'mapped', key: 'game.fps_max' },
    { name: 'CAT_GAME_LOW_PRIORITY', status: 'mapped', key: 'game.low_priority' },
    { name: 'CAT_GAME_PORT_BASE', status: 'mapped', key: 'game.port_base' },
    { name: 'CAT_GAME_PORT_STRIDE', status: 'mapped', key: 'game.port_stride' },
    { name: 'CAT_GAME_SOUND', status: 'mapped', key: 'game.sound' },
    { name: 'CAT_GAME_START_TIMEOUT_SECONDS', status: 'obsolete', note: 'bot.js waited this long for the TF2 process to show up in the process table. v2 spawns TF2 itself and sees its exit at once; readiness waits for the IPC peer (ipc.timeout_seconds).' },
    { name: 'CAT_GAME_WINDOW_OPTIONS', status: 'mapped', key: 'game.window_options' },
    { name: 'CAT_GDB_CRASH_REPORTS', status: 'mapped', key: 'game.gdb_crash_reports' },
    { name: 'CAT_INSTALL_XPRA_REPO', status: 'dropped', note: 'xpra package installation in start; v2 does not install or manage xpra.' },
    { name: 'CAT_IPC_BIND', status: 'mapped', key: 'web.bind', note: 'Despite the name it is the web panel bind address (app.js). Default changes from 0.0.0.0 to 127.0.0.1.' },
    { name: 'CAT_IPC_IDENTITY_TIMEOUT_SECONDS', status: 'mapped', key: 'ipc.identity_timeout_seconds' },
    { name: 'CAT_IPC_MISSING_HARD_LIMIT_SECONDS', status: 'mapped', key: 'ipc.missing_hard_limit_seconds' },
    { name: 'CAT_IPC_PORT', status: 'mapped', key: 'web.port', note: 'Web panel port (app.js).' },
    { name: 'CAT_IPC_STALE_SECONDS', status: 'mapped', key: 'ipc.stale_seconds' },
    { name: 'CAT_IPC_TIMEOUT_SECONDS', status: 'mapped', key: 'ipc.timeout_seconds' },
    { name: 'CAT_LAVAPIPE_VK_ICD', status: 'mapped', key: 'game.lavapipe_icd' },
    { name: 'CAT_PANEL_USER_HOME', status: 'mapped', key: 'paths.user_home' },
    { name: 'CAT_PER_BOT_X_DISPLAY', status: 'mapped', key: 'display.mode', note: '1 = per_bot.' },
    { name: 'CAT_PER_BOT_X_DISPLAY_BASE', status: 'mapped', key: 'display.per_bot.base' },
    { name: 'CAT_PER_BOT_X_SCREEN', status: 'mapped', key: 'display.screen' },
    { name: 'CAT_PRESERVE_START_LOCK', status: 'dropped', note: 'start-internal lock handover to stop; the v2 CLI uses its pid file.' },
    { name: 'CAT_PROCESS_TABLE_CACHE_MS', status: 'obsolete', note: 'Process table scan cache; v2 owns its child processes and does not scan the process table.' },
    { name: 'CAT_RUNTIME_DIR', status: 'mapped', key: 'paths.runtime_dir' },
    { name: 'CAT_RUNTIME_KILL_GRACE_SECONDS', status: 'mapped', key: 'bots.kill_grace_seconds' },
    { name: 'CAT_SKIP_DBUS_RUN_SESSION', status: 'mapped', key: 'steam.skip_dbus_run_session', note: 'Also exported into the session jail, as before.' },
    { name: 'CAT_SKIP_XPRA_CONFIG', status: 'dropped', note: 'xpra Xorg config handling in start.' },
    { name: 'CAT_START_CLEANUP', status: 'dropped', note: 'start-internal: run ./stop before starting.' },
    { name: 'CAT_START_PID', status: 'dropped', note: 'start-internal pid handover to stop.' },
    { name: 'CAT_STEAMAPPS_PATH', status: 'mapped', key: 'steam.steamapps_source' },
    { name: 'CAT_STEAM_BOOT_CONCURRENCY', status: 'mapped', key: 'scheduler.steam_boot_concurrency' },
    { name: 'CAT_STEAM_BOOT_DELAY_SECONDS', status: 'mapped', key: 'scheduler.steam_boot_delay_seconds' },
    { name: 'CAT_STEAM_CLIENT_INITIALIZED_GAME_DELAY_SECONDS', status: 'mapped', key: 'steam.client_initialized_game_delay_seconds' },
    { name: 'CAT_STEAM_HEADLESS_GRAPHICS', status: 'mapped', key: 'steam.headless_graphics' },
    { name: 'CAT_STEAMID32', status: 'emitted', note: 'Set by the panel in the TF2 environment from the Steam logon.' },
    { name: 'CAT_STEAM_LOGGED_IN_GAME_DELAY_SECONDS', status: 'mapped', key: 'steam.logged_in_game_delay_seconds' },
    { name: 'CAT_STEAM_LOGIN_UI_TIMEOUT_SECONDS', status: 'mapped', key: 'steam.login_ui_timeout_seconds' },
    { name: 'CAT_STEAM_OVERLAY', status: 'mapped', key: 'steam.seed_mode', note: 'bot.js only uses it to decide whether to unmount at teardown; the overlay mount itself is never called (seed_mode links).' },
    { name: 'CAT_STEAM_OVERLAY_DIR', status: 'mapped', key: 'steam.overlay_dir' },
    { name: 'CAT_STEAM_READY_SECONDS', status: 'mapped', key: 'steam.assume_ready_seconds' },
    { name: 'CAT_STEAM_ROOT', status: 'mapped', key: 'steam.steamapps_source', note: 'bot.js used <CAT_STEAM_ROOT>/steamapps.' },
    { name: 'CAT_STEAM_STARTUP_HARD_TIMEOUT_SECONDS', status: 'mapped', key: 'steam.startup_hard_timeout_seconds' },
    { name: 'CAT_STEAM_TXTMODE', status: 'mapped', key: 'steam.txtmode.enabled', note: 'start computes it, bot.js ignores it (STEAM_TXTMODE_ENABLED = false) and exports 0 into the jail.' },
    { name: 'CAT_STEAM_TXTMODE_DROP_DRAWS', status: 'mapped', key: 'steam.txtmode.drop_draws' },
    { name: 'CAT_STEAM_TXTMODE_FRAME_INTERVAL_US', status: 'mapped', key: 'steam.txtmode.frame_interval_us' },
    { name: 'CAT_STEAM_TXTMODE_HARDWARE_RANDOMIZE', status: 'dropped', note: 'Hardware-fingerprint spoofing is out of scope; v2 never sets it.' },
    { name: 'CAT_STEAM_TXTMODE_HARDWARE_SEED', status: 'dropped', note: 'Hardware-fingerprint spoofing is out of scope; v2 never sets it in the jail or the TF2 environment.' },
    { name: 'CAT_STEAM_TXTMODE_HIDE_WINDOWS', status: 'mapped', key: 'steam.txtmode.hide_windows' },
    { name: 'CAT_STEAM_TXTMODE_LIBRARY', status: 'mapped', key: 'steam.txtmode.library' },
    { name: 'CAT_STEAM_TXTMODE_LIBRARY64', status: 'mapped', key: 'steam.txtmode.library64' },
    { name: 'CAT_STEAM_TXTMODE_PRELOAD', status: 'emitted', note: 'Exported into the session jail (the shim preload list), not a setting.' },
    { name: 'CAT_STEAM_TXTMODE_SYNTHETIC_HARDWARE', status: 'dropped', note: 'Hardware-fingerprint spoofing is out of scope; v2 never sets it in the jail or the TF2 environment.' },
    { name: 'CAT_STEAM_TXTMODE_TRIM_WEBHELPER', status: 'obsolete', note: 'Read by bot.js but never used or exported.' },
    { name: 'CAT_STEAM_VGUI', status: 'mapped', key: 'steam.vgui' },
    { name: 'CAT_STEAM_VGUI_TARGET_VERSION', status: 'mapped', key: 'steam.vgui_target_version' },
    { name: 'CAT_STEAM_WEB_API_KEY', status: 'mapped', key: 'ban_tracker.api_key_file', note: 'A secret, so v2 keeps it in a file that catpanel bans set-key writes.' },
    { name: 'CAT_STEAMWEBHELPER_CLEANUP', status: 'mapped', key: 'steam.webhelper.cleanup' },
    { name: 'CAT_STEAMWEBHELPER_CLEANUP_SECONDS', status: 'mapped', key: 'steam.webhelper.cleanup_seconds' },
    { name: 'CAT_STEAM_WINDOW_OPTIONS', status: 'mapped', key: 'steam.window_options' },
    { name: 'CAT_STM_WEBHELPER_NOSANDBOX', status: 'mapped', key: 'steam.webhelper.nosandbox' },
    { name: 'CAT_STM_WEBHELPER_SINGLE', status: 'mapped', key: 'steam.webhelper.single' },
    { name: 'CAT_STM_WEBHELPER_TRIM', status: 'mapped', key: 'steam.webhelper.trim' },
    { name: 'CAT_TEXTMODE_GAME', status: 'mapped', key: 'game.textmode' },
    { name: 'CAT_TF2_LAUNCH_MODE', status: 'mapped', key: 'game.launch_mode', note: 'Only direct is ported.' },
    { name: 'CAT_TF2_PATH', status: 'mapped', key: 'game.tf2_path' },
    { name: 'CAT_VISIBLE_WINDOWS', status: 'mapped', key: 'display.visible' },
    { name: 'CAT_XPRA_DISPLAY', status: 'dropped', note: 'xpra shared display; start it yourself and use display.mode shared.' },
    { name: 'CAT_XPRA_LOG', status: 'dropped', note: 'xpra log scanned for the X client cap; v2 does not run xpra.' },
    { name: 'CAT_XPRA_REPO_CHANNEL', status: 'dropped', note: 'xpra package repository choice in start.' },
    { name: 'CAT_XPRA_SCREEN', status: 'dropped', note: 'xpra screen geometry.' },
    { name: 'CAT_XPRA_XORG_CONF', status: 'dropped', note: 'xpra Xorg config path.' },
    { name: 'CAT_X_SCREEN', status: 'mapped', key: 'display.screen' },
    { name: 'CAT_XVFB_DISPLAY', status: 'mapped', key: 'display.shared_display', note: 'start\'s shared Xvfb display; v2 does not start that server.' },
    { name: 'CAT_XVFB_LOG', status: 'obsolete', note: 'v2 writes Xvfb output to <logs_dir>/xvfb-<N>.log.' },
    { name: 'CAT_XVFB_MAX_CLIENTS', status: 'mapped', key: 'display.max_clients' },
    { name: 'CAT_XVFB_PID_FILE', status: 'mapped', key: 'display.pid_dir' },
    { name: 'CAT_XVFB_SCREEN', status: 'dropped', note: 'Geometry of start\'s shared Xvfb, which v2 does not start; per-bot and chunked servers use display.screen.' },
    { name: 'CATHOOK_ROOT', status: 'mapped', key: 'paths.cathook_root', note: 'Not CAT_*, read by bot.js.' },
    { name: 'CATHOOK_ATTACH_DELAY_SECONDS', status: 'mapped', key: 'game.attach_delay_seconds', note: 'Not CAT_*, read by bot.js.' },
    { name: 'CATHOOK_NET_INTERFACE', status: 'mapped', key: 'network.uplink', note: 'Not CAT_*, exported by start after the VPN check.' },
    { name: 'STEAM_LD_PRELOAD', status: 'mapped', key: 'steam.extra_preload', note: 'Not CAT_*, colon list.' },
    { name: 'LD_LIBRARY_PATH', status: 'mapped', key: 'steam.ld_library_path', note: 'The panel\'s own LD_LIBRARY_PATH was forwarded into the jail.' },
    { name: 'DISPLAY', status: 'mapped', key: 'display.shared_display', note: 'bot.js preferred DISPLAY over CAT_DEFAULT_DISPLAY.' }
];

export class ConfigError extends Error {
    constructor(problems, source) {
        super(`invalid configuration${source ? ` in ${source}` : ''}:\n  ${problems.join('\n  ')}`);
        this.name = 'ConfigError';
        this.problems = problems;
    }
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function getPath(object, key) {
    let node = object;
    for (const part of key.split('.')) {
        if (!isPlainObject(node) || !Object.hasOwn(node, part))
            return undefined;
        node = node[part];
    }
    return node;
}

export function setPath(object, key, value) {
    const parts = key.split('.');
    let node = object;
    for (const part of parts.slice(0, -1)) {
        if (!isPlainObject(node[part]))
            node[part] = {};
        node = node[part];
    }
    node[parts.at(-1)] = value;
}

function leafKeys(object, prefix = '') {
    const keys = [];
    for (const [name, value] of Object.entries(object)) {
        const key = prefix ? `${prefix}.${name}` : name;
        if (isPlainObject(value) && !SCHEMA_BY_KEY.has(key))
            keys.push(...leafKeys(value, key));
        else
            keys.push(key);
    }
    return keys;
}

function checkValue(entry, value) {
    if (value === null)
        return entry.nullable ? null : 'must not be null';
    const describe = (text) => `must be ${text}, got ${JSON.stringify(value)}`;
    switch (entry.type) {
    case 'boolean':
        return typeof value === 'boolean' ? null : describe('true or false');
    case 'integer':
        if (!Number.isSafeInteger(value))
            return describe('an integer');
        if (entry.values && !entry.values.includes(value))
            return describe(`one of ${entry.values.join(', ')}`);
        if (entry.min !== undefined && value < entry.min)
            return describe(`>= ${entry.min}`);
        if (entry.max !== undefined && value > entry.max)
            return describe(`<= ${entry.max}`);
        return null;
    case 'string':
    case 'path':
        if (typeof value !== 'string')
            return describe('a string');
        if (entry.type === 'path' && !value)
            return describe('a non-empty path');
        if (entry.pattern && !entry.pattern.test(value))
            return describe(`a string matching ${entry.pattern}`);
        return null;
    case 'enum':
        return entry.values.includes(value) ? null : describe(`one of ${entry.values.map((v) => JSON.stringify(v)).join(', ')}`);
    case 'string[]':
        if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item))
            return describe('a list of non-empty strings');
        if (entry.pattern && value.some((item) => !entry.pattern.test(item)))
            return describe(`a list of strings matching ${entry.pattern}`);
        if (entry.nonEmpty && value.length === 0)
            return describe('a list with at least one entry');
        return null;
    case 'integer[]':
        if (!Array.isArray(value) || value.some((item) => !Number.isSafeInteger(item)))
            return describe('a list of integers');
        if (entry.nonEmpty && value.length === 0)
            return describe('a non-empty list');
        if (value.some((item) => (entry.min !== undefined && item < entry.min) || (entry.max !== undefined && item > entry.max)))
            return describe(`a list of integers between ${entry.min} and ${entry.max}`);
        return null;
    default:
        return `has unknown schema type ${entry.type}`;
    }
}

function deepFreeze(object) {
    for (const value of Object.values(object)) {
        if (value && typeof value === 'object')
            deepFreeze(value);
    }
    return Object.freeze(object);
}

function mergeInto(target, source) {
    for (const [name, value] of Object.entries(source)) {
        if (isPlainObject(value) && isPlainObject(target[name]))
            mergeInto(target[name], value);
        else
            target[name] = isPlainObject(value) ? mergeInto({}, value) : value;
    }
    return target;
}

export function mergeConfig(...layers) {
    return layers.reduce((merged, layer) => mergeInto(merged, layer || {}), {});
}

export function validateConfig(input = {}, { source = '', home = os.homedir() } = {}) {
    const problems = [];
    if (!isPlainObject(input))
        throw new ConfigError(['top level must be a JSON object'], source);
    for (const key of leafKeys(input)) {
        if (!SCHEMA_BY_KEY.has(key))
            problems.push(`${key}: unknown key`);
    }
    const config = {};
    for (const entry of SCHEMA) {
        const given = getPath(input, entry.key);
        let value = given === undefined ? structuredClone(entry.default) : given;
        const problem = checkValue(entry, value);
        if (problem) {
            problems.push(`${entry.key}: ${problem}`);
            continue;
        }
        if (entry.type === 'path' && value !== null)
            value = path.resolve(expandHome(value, home));
        setPath(config, entry.key, value);
    }
    if (problems.length)
        throw new ConfigError(problems, source);
    for (const entry of SCHEMA) {
        if (entry.derive && getPath(config, entry.key) === null)
            setPath(config, entry.key, entry.derive(config));
    }
    if (config.display.visible && config.display.mode !== 'shared')
        problems.push(`display.visible: needs display.mode "shared" (got "${config.display.mode}"); visible windows go to display.shared_display`);
    const lastBotPorts = config.game.port_base + 200 * config.game.port_stride + config.game.port_stride - 1;
    if (lastBotPorts > 65535)
        problems.push(`game.port_base/game.port_stride: bot 200 would need port ${lastBotPorts} > 65535`);
    if (problems.length)
        throw new ConfigError(problems, source);
    return deepFreeze(config);
}

export function readConfigFile(file, { required = false } = {}) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT' && !required)
            return {};
        throw new ConfigError([`cannot read: ${error.message}`], file);
    }
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new ConfigError([`not valid JSON: ${error.message}`], file);
    }
}

export function updateConfigFile(file, patch) {
    const next = mergeConfig(readConfigFile(file), patch);
    validateConfig(next, { source: file });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 });
    fs.renameSync(temp, file);
    return next;
}

export function loadConfig({ file = DEFAULT_CONFIG_PATH, required = false, overrides = {}, home } = {}) {
    const fromFile = readConfigFile(file, { required });
    return validateConfig(mergeConfig(fromFile, overrides), { source: file, home });
}

export function defaultsObject() {
    const object = {};
    for (const entry of SCHEMA)
        setPath(object, entry.key, structuredClone(entry.default));
    return object;
}

export function schemaEntry(key) {
    return SCHEMA_BY_KEY.get(key);
}

function formatDefault(entry) {
    if (entry.default === null)
        return 'derived';
    return '`' + JSON.stringify(entry.default) + '`';
}

export function describeSchema() {
    const legacyByKey = new Map();
    for (const item of LEGACY_ENV) {
        if (item.status === 'mapped')
            legacyByKey.set(item.key, [...(legacyByKey.get(item.key) || []), item.name]);
    }
    const lines = ['| key | type | default | replaces | description |', '|---|---|---|---|---|'];
    for (const entry of SCHEMA) {
        const type = entry.type === 'enum' ? entry.values.join(' \\| ') : entry.type;
        const replaces = (legacyByKey.get(entry.key) || []).join(', ');
        lines.push(`| \`${entry.key}\` | ${type} | ${formatDefault(entry)} | ${replaces} | ${entry.doc.replace(/\|/g, '\\|')} |`);
    }
    return lines.join('\n');
}

export function describeLegacy() {
    const lines = ['| variable | status | v2 key | note |', '|---|---|---|---|'];
    for (const item of LEGACY_ENV)
        lines.push(`| \`${item.name}\` | ${item.status} | ${item.key ? '`' + item.key + '`' : ''} | ${(item.note || '').replace(/\|/g, '\\|')} |`);
    return lines.join('\n');
}

export function describeConfigMarkdown() {
    return [
        '# catpanel configuration',
        '',
        `One JSON file, default \`~/.config/catpanel/config.json\` (\`--config FILE\` overrides). Environment variables are not read. Unknown keys and wrong types are errors. Generated by \`v2/bin/catpanel config docs\`; \`node --test v2/test\` fails when this file is out of date.`,
        '',
        '## Keys',
        '',
        describeSchema(),
        '',
        '## Old environment variables',
        '',
        'Every `CAT_*` name that `catbot-ipc-web-panel-main/forever/bot.js` and `start` contain (checked by a test that greps both files), plus the non-`CAT_` variables bot.js read. mapped: replaced by the key; emitted: the panel sets it for Steam or TF2, it is not a setting; dropped: not carried over; deferred: feature of a later phase, no key yet; obsolete: had no effect or is replaced by a v2 mechanism.',
        '',
        describeLegacy(),
        ''
    ].join('\n');
}

