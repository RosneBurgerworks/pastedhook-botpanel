# botpanel v2 — handoff after phases 1–6, the first phase 7 run and parity parts A and B (2026-12-26)

Phases 1–6 of `DESIGN.md` are built in `v2/` and pass their checks. On 2026-12-24 the scope grew (the user: "i mean ui too and auth and rework ipc-server"): v2 also replaces `auth.js`, the browserify UI and `catbot-ipc-server-main`. `DESIGN.md` has the new sections 4.6–4.8, 7, and phases 4 (auth), 5 (IPC server) and 6 (web UI); the former phases 4–6 are now 7–9. Nothing outside `v2/` was changed (`start` still carries only the user's own uncommitted edit). The running panel, Steam, the bots and their Xvfb displays were not touched; the root helper was never run as root and `sudo` was never called. Tests use made-up accounts only.

## Phase 7 prep: preflight, VPN rule, steamapps mount, setup (2026-12-24)

The user's decisions for the first real run: b1 gets its own namespace out through `eno1` without a VPN (`network.require_vpn` false; the old `--nonordvpnrisk`); the account on line 1 of `accounts.txt` has no Steam Guard, so b1 gets a fresh v2 home; TF2 reaches the jail through a new root-helper verb. Mid-way the user asked "can u make this catpanel easier so i wont like put so many commands to it will just automatic do it?", so a first `catpanel setup` came forward from phase 9 and `catpanel start` now checks before it starts.

| file | what |
|---|---|
| `lib/network.js` | Uplink choice. With `network.require_vpn`: `network.uplink` (must be `nordlynx`, `nordtun`, `tun*` or `wg*`) or the first of those that is up (`/sys/class/net/<if>/flags` & IFF_UP), plus `Status: Connected` from `nordvpn status` when that CLI exists (async, 5 s timeout). Without it: `network.uplink` or the main table's default route from `/proc/net/route`, with a warning. New keys `network.nordvpn`, `network.sysfs_dir`, `network.route_file`. |
| `lib/runner.js` | `prepare` resolves the network first (no root step before it can fail), then makes TF2 visible (`steamapps-mount` only when `game.tf2_path` has no `tf_linux64`), and keeps the uplink it gave `netns-up` for `netns-down`. |
| `helper/catpanel-root` | Verb `steamapps-mount` (DESIGN 4.2): no arguments, source from `STEAMAPPS_SOURCE` in `/etc/catpanel/root.conf` or the caller's `~/.steam/steam/steamapps`, resolved inside the caller's home and owned by them, `mount --bind -o nosuid,nodev` onto root-owned `/opt/steamapps` unless already mounted, undone when the source's device and inode changed. `netns-up`/`netns-down` without a bot id now print the usage instead of tripping `set -u`. New keys `steam.steamapps_mount` (true) and `steam.steamapps_source` (read by preflight; derived default `~/.steam/steam/steamapps`). |
| `lib/preflight.js`, `catpanel preflight [--bot N] [--json]` | Read-only checks, each OK, WARN or FAIL with its fix: real_launch, web_password, ipc_binary, accounts (exists, has bot N's line, mode; never prints a login), steam_seed, tf2 (visible, or will be after `steamapps-mount`), cathook, network, root_helper (root-owned, not writable, same bytes as the repository copy), tools, jail (`--name=bN` in `/proc/*/cmdline`, compared in memory, never printed), netns, ports (only without a namespace), display, old_panel (`/tmp/ncat-cathook-webpanel.pid`, `/tmp/cat-ipc-server.pid`). Exit 1 on any FAIL. |
| `lib/setup.js`, `catpanel setup` | Asks four questions (accounts file, network `vpn`/`no-vpn`/`host`, web port, bots to autostart) or takes `--yes` with `--accounts`, `--network`, `--port`, `--bots`; writes only `paths.accounts_file`, `network.isolate`, `network.require_vpn`, `web.port`, `bots.autostart`, `bots.real_launch` into the config file and keeps every other key; offers `chmod 600` for the accounts file; builds `catpanel-ipcd` when its sources are newer; sets the browser password (prompt, or `--password-stdin`); when the configuration needs the root helper and it is missing, different from the repository copy, or sudo asks a password for it, shows and then runs `sudo install -D ... catpanel-root`, `sudo visudo -c -q -f <rule>` and `sudo install -m 0440 <rule> /etc/sudoers.d/catpanel` (`--no-root` prints the manual commands instead); offers `~/.local/bin/catpanel` when that directory is on PATH; ends with preflight for every autostart bot. Only `setup` calls sudo, and only after showing the commands. |
| `bin/catpanel start` | A real start (not `--dry-run`) builds `catpanel-ipcd` when needed and runs preflight for every `bots.autostart` bot; any FAIL stops it with the list, warnings are printed. With no autostart bots only `web_password` and `ipc_binary` block. `--force` skips the checks; the background child gets `--force` because its parent already checked. |

Tests: `test/network.test.js` (7), `test/preflight.test.js` (5), three `steamapps-mount` tests in `test/rootctl.test.js`, two in `test/cli.test.js` (setup with a fake sudo that records its argv and a temporary HOME; a real start refused by preflight, with `bots.real_launch` false so nothing could launch even if the checks passed). The dry run now has a fake `nordlynx` that is up, a fake route table and a fake `nordvpn` (`test/fake/nordvpn`), and checks that `netns-up` and `netns-down` got the same uplink.

Preflight on this machine, read-only, before setup: FAIL real_launch, web_password, accounts (no `~/.config/catpanel/accounts.txt`), network (no VPN under the defaults), root_helper (not installed); OK for the Steam seed, TF2 (found under `~/.steam/steam/steamapps`, so `steamapps-mount` will provide it), cathook (`/opt/cathook/bin/libcathooktextmode.so`), tools, jail, netns, display `:101` and old panel. `setup` with the user's answers covers all five.

Firejail and log watcher (measured before the prep, PHASE7.md 1): firejail 0.9.82.2 passes the caller's environment into the sandbox, so the credential handover works; SIGTERM to the session jail's process group empties the sandbox and SIGTERM to a `--join` group stops only the joined command, so v2 needs no `firejail --shutdown`; `firejail.config` has `network yes` and `restricted-network` off. v2's Steam classifier on yesterday's real b1 logs: logon OK once in `connection_log.txt`, `System startup time:` once in `console_log.txt`, no fatal pattern, 9 s from bootstrap to ready.

## Parity with the old panel, part B: running unattended (2026-12-26)

The user: "do part B". `PARITY.md` has no part B row left open.

- Settings from the UI (`lib/settings.js`): 16 settings the daemon applies while it runs: auto-restart of unresponsive bots and its two limits, the Steam login timeout, the webhelper cleanup and its delay, the four scheduler limits, the restart policy, TF2 `fps_max` and `-low`. `GET /api/settings` lists each with its type, limits, doc and when it applies; `POST /api/settings` (`{"settings": {"key": value}}`) validates the merged config, writes the changed keys to the config file (not in dry-run mode), then hands the new config to the scheduler (`configure`) and every runner (`applyConfig`). `catpanel settings [KEY [VALUE]]` does the same, or edits the config file when the panel is not running. The UI has a Settings section under the toolbar. Checked in the browser against a throwaway dry-run panel: max starting set to 4 and auto-restart unticked reached the daemon at once.
- Steam login timeout: `steam.login_timeout_seconds` (60, the old `auto_restart_steam_if_not_logged_within`): a Steam not logged in and ready 60 s after launch is a counted failure, and a `Downloading update (` line starts the count again. `steam.login_ui_timeout_seconds` (`CAT_STEAM_LOGIN_UI_TIMEOUT_SECONDS`, 0) works too: past it, a Steam whose logs have no `steamui_login.txt` is restarted, and its webhelper caches (`config/htmlcache`, `config/cefdata`, `config/overlayhtmlcache`, `appcache/httpcache`, `appcache/cefdata`, only inside the bot's own directories) are cleared first. b1's Steam logs from the real runs have no `steamui_login.txt` (with `-login` and the VGUI client there is no login UI), so it stays off and is not in the UI.
- Auto-restart toggle: `ipc.restart_unresponsive` (true). The daemon already restarted a running bot whose peer was missing 180 s or had no Steam id for 60 s; now that can be switched off. The old box ran in the browser and only while the page was open. Off, the bot keeps running and its log says so once.
- `bot.js` checks:
  - Steam logs (`logs/*.txt`, `logs/*.log`, `error.log`) are deleted before every Steam start (`steam.clear_logs`), only inside the bot's own directories, so the watcher reads this start only.
  - `steam --reset`: a line saying the Steam Runtime could not be set up, 32-bit libraries are missing, or a `.so` could not be loaded fails the start, and the retry runs the jailed `steam --reset` (no network, killed after `steam.reset_timeout_seconds`, 120) before Steam (`steam.reset_on_runtime_error`). None of those lines are in b1's real Steam output.
  - VGUI build: preflight (`steam_vgui`) and each start warn when `package/steam_client_ubuntu12*` (the bot's, then the shared Steam's) is not build `steam.vgui_target_version`. The shared Steam is 1689034492, the VGUI build.
  - `ldd`: before a start, and in preflight (`tf2_libraries`), on `tf_linux64` and `bin/linux64/engine.so` with the Steam Runtime's library path (`run.sh printenv LD_LIBRARY_PATH`) and TF2's bin directories; a library not found refuses the start (`game.check_libraries`). A passing result is kept per TF2 build. On the real TF2 (the host steamapps; `/opt/steamapps` was not mounted then) ldd found every library, with and without the runtime path, in about 1.5 s.
  - steamwebhelper cleanup (`steam.webhelper.cleanup`, off as in the old config): `cleanup_seconds` after a bot reaches running, the extra steamwebhelper processes in its Steam tree are killed and the oldest top one is left; TF2's tree is never touched.
- Keeping bots across a panel restart:
  - Steam's and TF2's stdout and stderr go to spool files `<runtime_dir>/spool/bN.{steam,game}.out` (0600, in a 0700 directory) that the daemon tails, masks and copies into the raw logs. Pipes would break when the daemon exits. A spool is emptied once read past 8 MiB and deleted when the bot is released; until then it holds Steam's output unmasked, as Steam's own logs in the bot home do.
  - A bot that holds anything writes `<runtime_dir>/bots/bN.json` (0600) on every state change and spawn: state, attempt, failures, the Steam and TF2 pids with their start times from `/proc/<pid>/stat`, display, uplink, staged preload, console log, home. No login or password. It is removed when the bot is released.
  - `catpanel stop --keep-bots` (`POST /api/shutdown` with `keep_bots: true`) leaves every bot that is not idle or paused, writes its record with the spool offsets, stops catpanel-ipcd without removing the segment, and leaves the kept bots' Xvfb displays and namespaces. `catpanel reload` is `stop --keep-bots`, then `start`. A daemon that crashes leaves the same records.
  - At start the daemon adopts each record. A bot that was running and still has its Steam and TF2 (same pid and start time), its display and its account goes straight to `running` with its attempt, failures and start time; it reads its output from the saved spool offsets, its IPC peer is matched again, and its processes are watched through `/proc` (an adopted process that ends is a failure as before). Anything else is stopped and, if it was meant to run, started again. Autostart and `catpanel start`'s checks skip adopted bots.
- Tests (196 in all): settings, the scheduler's `configure`, supervisor timers and adoption, `test/checks.test.js` (Steam lines, log and cache clearing, VGUI, webhelper selection, ldd, spool offsets, records), dry runs (the reset, the toggle, and two bots across a panel restart: b1 adopted with the same pids, display, attempt and IPC peer, b2 killed meanwhile and started again, both stopped with no process or record left), `catpanel settings`, `catpanel reload --dry-run`.
- Not done: a real `catpanel reload` with b1 running (the user present); the old per-bot `/api/bot/:bot/autorestart` route (the daemon decides now).

## Parity with the old panel, part A: many bots (2026-12-24)

After `bot 5` started only b5, the user asked for everything the old panel has; `PARITY.md` lists every old feature as ported, missing (with its phase) or dropped. Part A:

- `bots.count`, the old quota: slots b1 to bN listed even while idle, set from the UI's Bots field (`POST /api/bots/count`) or `catpanel bots N`, and saved to the config file (`updateConfigFile` in `lib/config.js`; not saved in dry-run mode). Shrinking it stops the bots above the count and drops their rows once they rest.
- Selections (`parseBotSelection` in `web/view.js`, shared by the UI, the CLI, setup and the daemon): `b5`, `5`, `1-32`, `b1-b32`, `1,4,7`, `all` (every slot). `POST /api/bots/start` starts the resting bots of a selection; `POST /api/bots/restart` restarts them and needs `confirm: "restart-all"`; `POST /api/bots/terminate` stops them. Every start, also of a single bot, is refused up front for a bot whose account line does not exist (`no account for bN: ... has K line(s), and bN uses line N`).
- UI: Bots field, a start box that takes selections, Start all, Restart all with a typed confirmation. Checked in the browser against a dry-run panel: 3 slots listed, `1-2` started b1 and named b2 as skipped for want of an account.
- `scheduler.max_starting` (3, the old max concurrent bots): a bot holds a start slot from `preparing` until `running`, on top of the Steam boot slots.
- Tests: selections (`test/view.test.js`), the start limit (`test/scheduler.test.js`), a dry-run daemon with 3 slots and 2 accounts (`test/daemon.test.js`), `catpanel bots N` writing the config (`test/cli.test.js`).

## Multi-bot prep: the start scheduler (2026-12-24)

Until now every start went straight to `preparing`, so starting many bots would have booted that many Steam clients at once; the three `scheduler.*` keys existed but nothing read them. The old panel's `botmanager.js` kept a start lane: bots waiting to boot, ordered by their last Steam boot (never booted first) and then by higher bot id, granted while fewer than `steam_boot_concurrency` were booting, with `steam_boot_delay` between grants and `start_delay` (`CAT_BOT_START_DELAY_SECONDS`, 30) before a new wave.

- `lib/supervisor.js`: a new state `queued` between `idle` and `preparing`. Every start, restart and retry after backoff enters it and asks for a slot (`request_slot`); `slot_granted` for that attempt moves it to `preparing`. Stop from `queued` goes to `idle`, a second start asks for nothing, grants for another attempt are ignored. The happy path is now `idle, queued, preparing, display, steam_starting, steam_ready, game_starting, running`.
- `lib/scheduler.js` (`StartScheduler`, one per daemon in `lib/system.js`): the old lane order; a bot holds its slot in `preparing`, `display` and `steam_starting` and frees it on any other state (`steam_ready`, a failure, a stop). Grants are at least `steam_boot_delay_seconds` apart, always, and a grant while no bot boots (a new wave) also waits `start_delay_seconds` after the previous wave began. Requests made in one tick are collected first (a microtask), so a "start all" follows the lane order rather than the call order. `/api/health` and `/api/state` carry `bots.start_queue` (queued, booting, next grant, limits); `catpanel status` prints it while anything waits; the UI shows `queued` and offers stop and restart there.
- The old spacing within a wave was effectively the manager tick, since `steam_boot_delay` was only checked for a second grant in the same tick; v2 applies the delay between every two grants, as its name says. The old restart budget (`restart_window_count`) is not ported: restarts now queue for boot slots like starts.
- Tests: `test/scheduler.test.js` (5, fake clock: slots, spacing, waves, order, release, and a boot delay that outlives the booting bot, which the three-bot dry run caught), the supervisor tests for `queued`, and a dry run with three fake bots (two boot slots, 1 s apart): grants in the order b3, b2, b1, b1 only after a slot freed, each bot matched to its own IPC peer (`fake bN`), one display and one namespace per bot, a clean stop. The dry-run config sets both delays to 0 so single-bot dry runs stay quick.
- Not done for many bots: a real run with two or more bots (`accounts.txt` has one account; each bot needs its own line), the `hidepid` advice. Adopting running bots after a daemon restart came with part B.

## catpanel update (2026-12-24)

The user asked "is there catpanel update?" and then for one. `catpanel update [--plan] [--no-pull] [--no-cathook] [--restart] [--yes] [--no-root]` replaces the parts of the old `./update` that v2 needs:

1. This repository: `git pull --ff-only --no-rebase` when the branch has an upstream and no tracked file is changed (the old script's rule), otherwise a note. When the pull moves HEAD, update runs itself again with `--continued`, so the rest uses the new code.
2. cathook: the tree is `paths.cathook_source`, or the first with a `CMakeLists.txt` of `<repo>/pastedhook` and `<repo>/../pastedhook` (here `~/pastedhook`, through the repo's `pastedhook` link). It is pulled by the same rule. pastedhook's CMake writes `include/config.h` (configure) and `bin/libcathook.so` (post-build) into the tree it builds, and the user's own `~/pastedhook/build` is configured for IMGUI, so update never builds in that tree. Its own clone in `paths.cathook_build_dir` (`<state_dir>/cathook/src`) fetches exactly the commit the tree is on (`git fetch <tree> HEAD`, detached HEADs included) and checks it out, so only changed files change and builds stay incremental; uncommitted edits are left out (the user's choice). Then `cmake -S src -B build -DVisuals_DrawType=Textmode -DEnableIPC=1` when the cache is not Textmode, and `cmake --build build -j<cores>`.
3. `build/bin/libcathook.so` is installed as `libcathook.so`, `libcathooktextmode.so` and `libcathook-textmode.so` in `<cathook_root>/bin` (copy to a temp name, then rename, so running processes keep the old file) when its bytes differ; through `sudo install` after showing the commands when that directory is not writable (here it is the user's).
4. `catpanel-ipcd` is rebuilt when its sources changed, and the root helper is reinstalled through the same steps as setup when it differs from the repository copy.
5. A running panel is restarted only with `--restart` (that stops its bots); otherwise update says the panel keeps the old code. It ends with preflight's problems for the autostart bots.

`--plan` prints every decision without pulling, cloning, building or installing. On this machine on 2026-12-24 it said: this branch has no upstream; `~/pastedhook` has 23 locally changed files, so no pull; it would build commit `0b7b741` in `~/.local/state/catpanel/cathook`, configure first because that copy has no build yet, and install into `/opt/cathook/bin`; catpanel-ipcd up to date; root helper current. The library the bots load today was built by the old `./update` in place, from the working tree as it was then, so the first `catpanel update` replaces it with a build of the last commit, without those 23 changes.

First real run, the same day, in the user's terminal: it cloned `~/pastedhook`, configured Textmode with IPC and built commit `0b7b741` with 6 jobs in 1 min 13 s, then installed `libcathook.so` (3,741,624 bytes, sha256 `d7c6bcdacc9a…`) under the three names, replacing the old `./update`'s in-place build of 2026-12-23 21:21 (3,833,040 bytes, `c0849c1f7331…`). Afterwards `~/pastedhook` had no file newer than the run, its 23 changes and its IMGUI `build/` intact; the copy and its build take 297 MB. b1 then ran on it: `running` 13 s after TF2 started (IPC peer matched), the staged preload had the same sha256 as the installed build and was mapped by TF2, an IPC `echo` reached the console log within a second, and stopping left nothing behind.

Not in it yet: navmeshes (this pastedhook reads them only from TF2's `maps` and `download/maps`, and the old database checkout and `/opt/cathook/navmeshes` are root-owned), system packages, and cloning pastedhook when no tree exists. Tests in `test/update.test.js`: pulls on temporary repositories, the build copy following commits but not edits, and a whole `catpanel update` with a fake `cmake`, each in a temporary directory.

## Phase 7 run (2026-12-24, the user at the machine)

- `catpanel setup` ran for real twice. The first run wrote `~/.config/catpanel/config.json` (network `no-vpn`, port 7656, b1 autostarted), made `accounts.txt` mode 600, set the browser password, and installed `/usr/local/libexec/catpanel-root` and `/etc/sudoers.d/catpanel` through sudo. The second run found the helper current and `sudo -n -l` allowing it, and set `bots.autostart` to `[]` at the user's answer. Preflight passed with the one no-VPN warning; `catpanel start` brought the daemon up in real mode on 7656.
- b1, started from the UI: `steamapps-mount` ran for real and bound `~/.local/share/Steam/steamapps` (btrfs `/@home`) onto `/opt/steamapps` with `nosuid,nodev`; `netns-up 1 eno1`; Steam on the fresh home was ready 12.5 s after spawn on its first login (no Steam Guard prompt), 5.5–8 s on later starts.
- TF2 exited with code 134 about 25 s after every launch: `/home/sunny/.steam/sdk64/steamclient.so: cannot open shared object file`. The pinned Steam build creates `.steam/sdk32` in a new home but not `sdk64`; `bot.js` (`repairSteamSdk64`) copied the seed's `linux64` there, and the old b1 home has that copy. v2 now does the same in home preparation (`ensureSteamSdk64` in `lib/home.js`: a real directory, copied again only when `steamclient.so` changes size, a stray link replaced), the runner refuses to launch Steam without it, preflight's `steam_seed` requires a 64-bit `steamclient.so`, and the fake TF2 exits 134 with the same message when `sdk64` is missing.
- Restart policy on real failures: backoff 10 s, then a new attempt; terminate from the UI took b1 to `idle` within a second. No login or password in any of the six log files (checked by count only); the raw Steam log shows the masks where Steam echoed them.
- After the fix (`35e2b79`) and a daemon restart (`catpanel stop` removed `/dev/shm/catpanel_ipc`, `catpanel start` passed its checks), `catpanel restart b1` reached `running` on the first attempt: sdk64 copied at 12:36:08 (35 MB, from `/opt/catbot-shared-steam/linux64`), Steam ready about 7 s later, TF2 after the 8 s delay, cathook on the IPC segment 13 s after launch, reason `IPC peer 1 (BURGERHOOK)`, matched through the NSpid chain (pid 410 inside the jail).
- Pass criteria while running, all met: the password is only in the argv of jailed Steam processes (`bash ~/.steam/steam/steam.sh`, whose parent is firejail, and `steam`; none in firejail, the daemon or any host shell); `catpanel ipc status` shows the peer as b1 with its friend id, a process-shared mutex and catpanel-ipcd in slot 0; a command sent with `catpanel ipc exec b1` runs in TF2's console; `/opt/cathook/data/configs/autosaves` still holds 19 files; no Steam login in any log.
- TF2's stdout goes into a pipe, so glibc buffers it in blocks and `b1.game.log` lags: the first `echo catpanel-phase7` did not show up there. `con_logfile catpanel_console.log` (written into the bot's private `pup_tf2/tf/`), a second `echo`, then `con_logfile ""` proved the command ran. The fatal-pattern check is unaffected for loader errors, which go to stderr. Fixed the same day, in two parts. (1) `game.line_buffered`: coreutils' `libstdbuf.so` goes after the staged cathook library in TF2's `LD_PRELOAD`, with `_STDBUF_O=L` and `_STDBUF_E=L`, which is what `stdbuf -oL -eL` does without running `stdbuf` (that would preload cathook into `stdbuf`); on the real b1, TF2 maps `libstdbuf.so`, cathook still connects, and the log ends on whole lines. (2) A second real run showed that TF2 does not print its console to stdout at all: an `echo` sent over IPC never reached `b1.game.log`. `game.console_log` starts TF2 with `-condebug`, empties `pup_tf2/tf/console.log` before each start, never links a shared `tf/console.log` into the overlay, and copies each new line into `b1.game.log` as `console: <line>` (masked like the rest). On the real b1 an IPC `echo` showed up there within a second; one TF2 start adds about 3,000 console lines, 220 KB.
- Command 2 in this run (10 bytes, 12:37:29) came through the API from the panel, not from the session; the daemon logs only target and length.
- Stop and cleanup, all met: `catpanel terminate b1` took b1 to `idle` within a second, then `catpanel stop`. Afterwards none of the 14 processes of b1's jail mount namespace were left, no `tf_linux64`, no firejail sandbox, Xvfb `:101` with its socket and lock gone, `catbotns1` and `veth1` gone (`netns-down 1 eno1` exited 0, the uplink `netns-up` used), `/dev/shm/catpanel_ipc` removed; the desktop Steam kept running. `/opt/steamapps` stays mounted until reboot, by design. catpanel-ipcd reported one peer slot still marked live when it stopped two seconds after TF2 exited: cathook's slot is only swept after `ipc.dead_seconds` (10 s), and the forced unlink covers it.
- Cached-login test (PHASE7 step 7), same day: `steam.cached_login` (new, default off) makes the wrapper pass `-login <user>` without a password; the wrapper no longer passes an empty password argument either. On the real b1, with the setting on for one start and the config restored afterwards, Steam connected from `10.200.1.2`, logged `LogonFailure No Connection` and kept reconnecting; it was not ready after 75 s. `local.vdf` holds a `ConnectCache` (three entries), but `loginusers.vdf` has `RememberPassword` and `AllowAutoLogin` at 0. Result: the pinned build needs the password, so it stays in the argv of the jailed `steam.sh` and `steam` (DESIGN 4.3). Untested: preparing a home so that its first login runs with `RememberPassword` 1. Still to do: the `hidepid` advice in `setup`.
- Steam's own crash reporting: in b1's 9 Steam starts so far, Steam uploaded 7 assert dumps to `crash.steampowered.com` (asserts in `shmemstream.cpp` and `chrome_ipc_client.cpp`, from its HTML and overlay shared memory). v2 passes the same Steam options as `bot.js`, so the old panel most likely did the same. Not changed.
- Phase 7's first run passed. Still open: the optional TF2 crash test (PHASE7 step 6).

## Phase 4: authentication (2026-12-24)

| file | what it does |
|---|---|
| `lib/auth.js` | scrypt password records (N=2^15, r=8, p=1, 16-byte salt, timing-safe compare); the auth file (0600, refused when group or others can write it, atomic writes, a generation counter that ends sessions); server-side sessions (256-bit id, only SHA-256 digests on disk, idle and absolute expiry, at most 200, oldest dropped); CSRF token derived from the session id; login limiter per address and in total over a sliding minute; cookie helpers; Host allow list and same-origin check. |
| `lib/web.js` | The daemon's router: security headers on every response, Host check (421), bearer or cookie identity, same Origin plus `X-CSRF-Token` on every cookie-authenticated or anonymous POST, JSON bodies only (415, 413, 400), built-in `POST /api/login`, `POST /api/logout`, `GET /api/session`. At most 4 password checks run at once. |
| `lib/daemon.js` | The phase 3 routes, now declared for `lib/web.js`. No GET changes state. |
| `bin/catpanel` | `auth set-password` (prompt without echo, twice, or `--stdin`), `auth status [--json]`, `auth logout-all`. |
| config | `web.auth_file`, `web.sessions_file`, `web.session_idle_minutes`, `web.session_max_hours`, `web.allowed_hosts`, `web.secure_cookies`, `web.login_attempts_per_minute`; 103 keys in all. |

Tested with `node --test v2/test` → tests 106 / pass 106 / fail 0, about 19.5 s:
- `auth.test.js` (8): hashing and verification (wrong password, tampered record, bad parameters, default cost), password rules, auth file mode and generation, sessions (idle and absolute expiry, generation, reload from disk, digests only, limit), a group-writable sessions file is ignored, the limiter, cookie attributes and parsing, Host and Origin checks.
- `web.test.js` (7), against a dry-mode daemon with raw `node:http` requests:
  - login and the cookie attributes;
  - a state change is refused without the CSRF token, with a wrong one, without Origin and with a foreign Origin, and accepted with the same Origin or Referer; GET on a POST route is 405; logout ends the session;
  - the bearer needs no CSRF; a wrong bearer is refused even next to a valid cookie; `?key=` and `x-api-key` are not accepted;
  - Host allow list: a foreign Host gets 421, `web.allowed_hosts` adds names, a wrong port is refused, and node:http itself answers 400 to a request without Host;
  - 429 with `Retry-After` after the limit, even for the right password;
  - sessions survive a daemon restart and end on `logout-all` or a password change;
  - no password set gives 503 with the hint; bad bodies give 415, 400, 413, 405;
  - after a failed login, a login and a logout, no file under the state dir holds the password, the cookie, the CSRF token or the bearer token, while the log has the `login` and `login failed` records.
- `cli.test.js` (+1): `auth set-password --stdin` writes only the hash, mode 0600; a short password changes nothing; `status --json`; `logout-all` bumps the generation; without a TTY and without `--stdin` it exits 2.

Differences from the old `auth.js`, all deliberate:
1. No LAN or loopback bypass. The old panel logged in every 127.0.0.1, ::1, 10/8, 172.16/12 and 192.168/16 client without a password.
2. The password is never stored or shown in plain text. The old one was random per start (or `CAT_WEB_PASSWORD`) and written to `run/cat-webpanel-password`.
3. No API key in URLs (`?key=`) and no `x-api-key`; the CLI sends its token as a bearer header.
4. Sessions persist across restarts (digests only) and expire (12 h idle, 7 days absolute). The old in-memory sessions were lost on restart and never expired while the panel ran.
5. CSRF and DNS rebinding are blocked: SameSite=Strict, same Origin, the CSRF header, the Host allow list. The old GET routes that changed state are gone.
6. Rate limit: 10 failures per address per minute as before, plus 30 in total, and a blocked client costs no scrypt run.

Not done in phase 4: TLS (use an SSH tunnel, or `web.secure_cookies` behind an HTTPS proxy); the limiter lives in memory and starts empty after a restart; one operator password, no per-user accounts.

## Phase 5: IPC server (2026-12-24)

| file | what it does |
|---|---|
| `ipc/layout.hpp` | The SimpleIPC/cathook shared-memory layout without boost (2,203,264 bytes); every size and offset is a `static_assert`. |
| `ipc/catpanel-ipcd.cpp`, `ipc/Makefile` | The manager: C++20, libc only, `make -C v2/ipc` (the tests build it too).<br>`serve <name>` initializes a new segment under a temporary name exactly as `InitManager` does, except that the mutex is process-shared, publishes it with `renameat2(RENAME_NOREPLACE)`, takes slot 0, heartbeats and sweeps dead peers. It adopts an existing segment that is a regular file owned by this user with the exact size, and refuses one that another live `catpanel-ipcd` manages.<br>Line protocol `query`, `status`, `send`, `sweep`, `unlock`, `exit [unlink [force]]` with hex strings, plus event lines. It locks only with `trylock` polling; a lock held 30 s by one owner is reported and (by default) released. Long commands go into per-slot pool regions behind block headers with null links.<br>One-shot `query` and `send` (ghost), `peer` (a client that behaves like cathook's; the dry run's TF2 stand-in), `layout`. |
| `ipc/test/layout-probe.cpp`, `ipc/test/simpleipc-peer.cpp` | Built by the tests with boost against cathook's own header (`~/pastedhook/external/simple-ipc/include`, read-only; else the copy in `catbot-ipc-server-main`, or `CATPANEL_SIMPLEIPC_INCLUDE`). The probe prints the same 67 keys as `catpanel-ipcd layout`; the peer is a real SimpleIPC client with cathook's two command handlers. |
| `lib/ipc.js` | Command rules from `console.cpp` (" && " → " ; ", type 3 from 63 bytes, at most 4,047), snapshot decoding, the old console's query format, `/proc` reading, peer-to-bot matching, the readiness and loss tracker, and `IpcServer`: supervises `serve`, FIFO requests with timeouts, restarts with backoff (the new process adopts the segment), paced sends with the wrap guard, a 2 s drain before a clean stop. |
| `lib/system.js`, `lib/runner.js`, `lib/supervisor.js` | The system starts `catpanel-ipcd` and reads the peer table every `ipc.query_interval_ms`. A peer is matched to the bot whose Steam or TF2 process tree has a process with the peer's start time and, as last `NSpid` entry, its pid. A matched peer sends `game_ready` (`game_starting → running`, reason `IPC peer <id> (<name>)`); the phase 3 alive probe is gone. New event `ipc_lost` (no identity for `ipc.identity_timeout_seconds`, or missing or stale for `ipc.missing_hard_limit_seconds`) restarts a running bot as a counted failure. `prepare` waits up to 10 s for the IPC server and refuses without it. |
| `lib/home.js` | Autoexec: `cat set settings.autosave false` and `cat set ipc.server <ipc.name>` right before `cat_ipc_connect`; older lines for those two settings are dropped. Unchanged when `ipc.name` is `cathook_followbot_server`. |
| `lib/daemon.js` | `GET /api/ipc` (server state, snapshot, the bot of each peer), `POST /api/ipc/exec` (`{bot}` or `{target}`), `POST /api/ipc/exec_all`, `POST /api/ipc/unlock`; `/api/state` has `ipc`. Command text is never logged, only target and length (a `connect … ; password …` line would be a credential). |
| `bin/catpanel` | `ipc status [--json]`, `ipc exec <bN\|id> CMD`, `ipc exec-all CMD`, `ipc console`, `ipc unlock`; `--` ends options. |
| config | `ipc.segment` became `ipc.name` (default `catpanel_ipc`). New: `ipc.binary`, `ipc.dead_seconds`, `ipc.sweep_ms`, `ipc.lock_timeout_ms`, `ipc.stuck_lock_seconds`, `ipc.break_stuck_lock`, `ipc.send_spacing_ms`, `ipc.wrap_guard_ms`, `ipc.query_interval_ms`, `ipc.request_timeout_ms`. `game.start_timeout_seconds` is gone: `bot.js` used it to wait for TF2 in the process table, so `CAT_GAME_START_TIMEOUT_SECONDS` is now obsolete. 112 keys; legacy table: 79 mapped, 4 emitted, 2 deferred, 15 dropped, 5 obsolete. |

Tested with `node --test v2/test` → tests 127 / pass 127 / fail 0, about 16.5 s, twice in a row; afterwards no `catpanel_*` segment in `/dev/shm` and no test process left. Every IPC test uses a throwaway segment name (`catpanel_test_*`, `catpanel_dry_*`); none touched `cathook_followbot_server`.
- `ipcd.test.js` (9):
  - the layout equals cathook's header in all 67 values;
  - a new segment is byte-checked: 0600, magic, `__kind` with the process-shared bit, server in slot 0, the other slots free, the pool's zeroth block, no temp file left;
  - a real SimpleIPC client connects as id 1, and receives short, long (type 3), targeted and broadcast commands and a 4,047-byte one, while 4,048 bytes, NUL, the server slot and dead targets are refused;
  - **a SimpleIPC client that reuses the slot of a v2 long command** (510 sends later) frees it without crashing, and the mutex stays free;
  - **the old bug reproduced:** a 70-character SimpleIPC send dies with SIGSEGV holding the mutex; `catpanel-ipcd` reports `lock_stuck`, refuses sends as busy, `unlock` recovers; with breaking on, `lock_broken` comes after 1 s and new clients can connect again;
  - sweep after `--dead-seconds`, and SimpleIPC resurrecting its slot after SIGCONT;
  - adoption after a clean exit and after SIGKILL (slot 0 reclaimed), the command count kept, a second live server refused, `exit unlink` keeping a segment with a live peer;
  - symlink, wrong size, hard link and bad names refused;
  - one-shot ghost `query`/`send`, the `peer` mode, `exit unlink force`.
- `ipc.test.js` (9): command rules, snapshot decoding (bad UTF-8 → U+FFFD), the old query format field by field, `/proc` parsing (a comm with spaces and parentheses), matching (same jail pid in two jails, same start time with different jail pids, freshest of two slots), the readiness and loss tracker. `IpcServer` pacing: 520 commands with a 300 ms wrap guard arrive all, once and in order at the native peer **and at the real SimpleIPC client**. Restart after SIGKILL adopts with peers kept; a missing binary fails with the build hint; stopping right after start still removes the segment.
- `dryrun.test.js` and `catpanel dry-run`: 13 checks, the four new ones `ipc_peer_matched`, `autoexec_names_segment`, `ipc_exec_delivered`, `ipc_segment_removed`. The log shows `state game_starting -> running` with reason `IPC peer 1 (fake b1)`; without the binary the bot does not start Steam (`IPC server not ready: … make -C v2/ipc`).
- `cli.test.js` (+1, against a dry-run daemon): `ipc status` (table and `--json`), `ipc exec b1 …`, `ipc exec <id> -- echo -dash`, `ipc exec-all`, 409 for a bot without a peer, and `ipc console` fed the old JSON lines (query with skipEmpty, squery, exec, wrong target, missing cmd, echo, kill, an unknown command, bad JSON, exit) with the old answers; every sent text is found in the fake TF2's game log.
- `supervisor.test.js` (+1, `ipc_lost`), `home.test.js` (+1, autoexec lines).

Differences from `catbot-ipc-server-main`, all deliberate:
1. It runs as the panel user with a 0600 segment: no root, no `chmod 666`.
2. Its own segment `catpanel_ipc`, named in the autoexec, so it runs beside the old server, which keeps `cathook_followbot_server`.
3. Process-shared mutex; `trylock` polling; stuck-lock report and release.
4. Long commands bypass `CatMemoryPool`.
5. Send pacing and the wrap guard, both 1.25 s since the follow-up below.
6. Adoption across restarts and atomic creation. A clean daemon stop removes the segment after a 2 s drain, since every v2 bot is stopped by then.
7. `query` reads the table without the lock (the old console took it).
8. No `kill` (restart the bot instead).
9. Slot 0 is the server's, as before, so bot ids stay 1..N.

Follow-up, 2026-12-24: pacing for cathook's once-a-second reads. The old-panel IPC guard session found it, and it is confirmed in cathook's `src/hack.cpp`: `ProcessCommands` runs at most once a second (`ipc_timer`), and the commands of one read go onto a `std::stack` that runs one per frame, newest first. The phase 5 pacing (5 ms between sends, 1 s before slot 0) did not cover that, and the tests had missed it because their clients read every 5–10 ms.
- `lib/ipc.js`: `pacingDelay` and `recordSend` space two commands that reach the same peer by `ipc.send_spacing_ms` (now 1,250 ms; a command for every peer counts for each). A command landing in slot 0 waits `ipc.wrap_guard_ms` (now 1,250 ms) after the previous one of any target.
- `catpanel-ipcd peer` gained `--read-interval-ms` and `--lifo` to read like cathook, and the dry run's fake TF2 uses both.
- Measured with a throwaway script and pacing switched off: A, B, C sent at once ran C, B, A at the cathook-like peer, and a command written just before the wrap was lost. With the defaults, the new tests show send order and no loss.
- Tests: `ipc.test.js` +3 (the pacing cases; three commands to one peer run in order at a cathook-like peer; across the wrap such a peer loses nothing). `cli.test.js` now also checks that four commands from four CLI calls ran in send order at the cathook-like fake bot. `node --test v2/test` → tests 137 / pass 137 / fail 0.
- A game that stalls longer than 1.25 s, as during a map load, still reads several commands at once and runs them in reverse; DESIGN 7.7 proposes the cathook fix.

Not done in phase 5; phase 7 must verify:
- real cathook against `catpanel-ipcd`: `cat set ipc.server` taking effect before `cat_ipc_connect`; no new file in cathook's `configs/autosaves/`; matching through firejail's PID namespace (`NSpid`); the friend id arriving within `ipc.identity_timeout_seconds`;
- `jail.private_dev` with ipc-inject and the v2 segment name (the inject binds the whole `/dev/shm`, so it should work).

## Phase 6: web UI (2026-12-24)

| file | what it does |
|---|---|
| `web/index.html`, `web/style.css` | Login page and fleet view, light and dark. No inline script, style attribute or `<style>` element, so the strict CSP needs no exception. |
| `web/view.js` | Pure functions: row models (state labels in lifecycle order, time in state, IPC columns with team and class names), the summary line, which actions each state allows, log lines, bot numbers, typed confirmations. Tested under node:test. |
| `web/api.js` | Same-origin fetch; keeps the CSRF token from `/api/session` or the login and sends it with every POST. |
| `web/app.js` | DOM binding. The table uses keyed rows that keep their elements across updates; replacing them every second lost clicks and reset focus, which the browser check caught. Live state over Server-Sent Events, with polling as fallback. A detail panel with log tail and console command; start by number; "Run on all…" and "Stop all…" behind a typed confirmation dialog; logout. Data goes in only through `textContent`. |
| `lib/daemon.js` | Serves the five files from a fixed list (`WEB_FILES`). `GET /api/events` sends the state every second; it re-checks the session on each tick and ends with `event: end` once the session is gone. `GET /api/bot/:bot/log?lines=N` returns the last N records (at most 2,000), read from the end of the file. `POST /api/bots/stop_all` needs `confirm: "stop-all"`, and `POST /api/ipc/exec_all` now needs `confirm: "exec-all"` (the CLI sends it). |
| `lib/web.js`, `lib/log.js` | `staticRoutes`, `ctx.stillValid()`; `readTail`. |

Also fixed in phase 6, found during the browser check: the "prepared" record had logged the Steam login name since phase 3, and the UI's log panel would have shown it.
- The record now logs the account number.
- `Account`'s JSON and inspect forms no longer include the login.
- Raw Steam and TF2 output is written with the bot's login and password masked as `<login>` and `<password>`; the real Steam client prints the account name when it logs in.
- The new dry-run check `steam_login_masked` shows that the fake Steam's echoed `-login` is masked and that the login appears in no log file.

Tested with `node --test v2/test` → tests 134 / pass 134 / fail 0, about 16.5 s, twice in a row; no segment or process left:
- `view.test.js` (4): every supervisor state has a label in lifecycle order, a class and consistent actions; rows are sorted by bot number and carry the IPC columns; the summary, durations, log lines, bot numbers and confirmations. A scan of `web/` finds no HTML sink (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function`, inline handlers, `javascript:`), no inline script, no style attribute and no `<style>`.
- `ui.test.js` (3):
  - the five files are served with the CSP and their content types, byte-identical to `web/`; every module import is a served file; `web/` holds nothing else; `/lib/auth.js`, `/../lib/auth.js`, `/%2e%2e/lib/auth.js`, `/web/app.js`, `/package.json` and others give 404;
  - SSE needs a session, carries bots and IPC state, and ends with `event: end` after logout-all;
  - the log tail (5 lines; a missing log is empty; a bad bot is 400; it needs auth); `exec_all` and `stop_all` are refused without the exact confirmation word and accepted with it, and b1 goes back to idle.
- In the desktop app's built-in browser, against a dry-run daemon. The test password was generated for the run, stored only as its hash and deleted afterwards.
  - Login worked; the table showed b1 `running` with reason `IPC peer 1 (fake b1)`, its friend id and heartbeat; a row's button element survived the live updates.
  - The detail panel sent `say hello from the ui && echo done`, and the fake bot's game log has `say hello from the ui ; echo done`; the daemon log has only target and length.
  - "Stop all…" with a wrong word did nothing; with `stop-all` it stopped b1, and the log panel followed.
  - Logout returned to the login page, and `/api/state` was 401 afterwards.
  - The console showed no errors, so no CSP violation either.

Not done in phase 6: no config editor (the config file stays the source; `catpanel config show` prints it); per-bot memory and CPU and the crash bundles come in phase 8; the table has 19 columns and scrolls sideways on narrow screens; the UI was checked only in the built-in browser (Chromium).

## Phases 1–3 (2026-12-23)

### What is built

| file | what it does |
|---|---|
| `bin/catpanel` | CLI: `start [--foreground]`, `stop`, `status [--json]`, `restart <bot>`, `terminate <bot>`, `logs <bot>`, `dry-run`, `config check\|show\|docs\|legacy\|example`. `--dry-run` swaps in the fakes; `--state-dir` moves all state. Exit codes: 0 ok, 1 error, 2 usage, 3 not running. |
| `lib/config.js` | One schema (96 keys), every key with type, default and description; validation lists every problem with its key; unknown keys are errors; no environment variable is read. `LEGACY_ENV` covers all 99 `CAT_*` names found in `bot.js` and `start` plus 6 non-`CAT_` ones: 80 mapped to a key, 15 dropped with a reason, 4 obsolete, 4 emitted by the panel, 2 deferred. |
| `CONFIG.md` | Generated from the schema (`catpanel config docs`): key table and the `CAT_*` mapping table. A test fails when it is stale. |
| `config.example.json` | Every key at its default, except `web.port` 7656 so it can run beside the old panel on 7655. |
| `lib/log.js` | JSON-lines logs per bot (`<logs>/<bot>.log`) and for the daemon, secret-looking keys redacted, size rotation; raw Steam/TF2 output appended to `<bot>.steam.log` / `<bot>.game.log` with a marker per spawn. |
| `lib/accounts.js` | `login:password` reader; the password lives in a WeakMap, not in `JSON.stringify` or `util.inspect` output. |
| `lib/daemon.js`, `lib/system.js` | `node:http` daemon on `127.0.0.1`; `/api/health` open, `/api/state`, `/api/list`, `POST /api/bot/:bot/restart`, `POST /api/bot/:bot/terminate`, `POST /api/shutdown` need the bearer token in `<runtime>/api.token` (0600) or, since phase 4, a browser session. Pid file, `daemon.json`. |
| `lib/jail.js` | Pure builders: firejail Steam session argv, Steam `--reset` argv, `firejail --join` game argv. Credentials go in the spawn environment; `assertNoSecretInArgv` refuses to spawn an argv that contains the password. |
| `lib/steam.js` | Steam arguments, preload list, `bot.js` readiness/fatal patterns as data (`System startup time:`, logon OK, E5, E43, runtime errors, X client cap), a progress tracker that reports `steam_ready` once both markers were seen. |
| `lib/game.js` | TF2 launch line, environment, ports, perf options, cathook library choice, preload staging (`.gl??????` in the bot home, old copies swept). |
| `lib/display.js` | Xvfb pool: per-bot, chunked, shared; same numbering and `Xvfb` argv as `bot.js`; pid files under `<runtime>/xvfb`; adopts only servers it started itself. |
| `helper/catpanel-root` | Root helper with exactly the DESIGN 4.2 verbs: `netns-up <id> [uplink]`, `netns-down <id> [uplink]`, `overlay-mount b<N>`, `overlay-umount b<N>`, `chown-home b<N>`, and `ipc-inject b<N>` (added after phase 3 by the user's decision, used only with `jail.private_dev`). Arguments are validated before anything runs; `--dry-run` prints the commands. Paths are built in (optionally `/etc/catpanel/root.conf`, root-owned, parsed not sourced). |
| `lib/rootctl.js` | Client: same validation in JS, `sudo -n <helper> <verb> <args>`; refuses a helper that is not root-owned or is writable by others; `record` mode for dry runs. |
| `lib/home.js` | Bot home: Steam symlink farm into `steam.shared_root` with private `appcache config logs package userdata` and the `.steam/` links `bot.js` makes (or a link to the overlay `merged` dir in `seed_mode overlay`), TF2 overlay `pup_tf2` with a real per-bot `tf/cfg`, `videoconfig_linux.cfg` (byte-identical to `bot.js`), autoexec with `cat_ipc_connect` and `cat_load bot`. Refuses to touch paths outside the bot home. |
| `lib/supervisor.js` | Pure `step(state, event, policy) → { state, effects }` plus a queueing wrapper that logs every transition. States `idle → preparing → display → steam_starting → steam_ready → game_starting → running → stopping → idle`, failure states `backoff`, `paused`, `auth_invalid`, `account_disabled`. |
| `lib/runner.js`, `lib/tail.js` | Binds the supervisor to processes: detached process groups, kill by group, timers, Steam stdout and log-file watching, alive probe for TF2. |
| `lib/dryrun.js`, `test/fake/{steam,tf_linux64,firejail,Xvfb}` | Dry run against fakes. The fake firejail runs the exact argv v2 builds (applies `--env=`, simulates `--private-tmp` in its own dir, renames `LD_PRELOAD` for `--join` so nothing is preloaded); fake Steam prints the `bot.js` log lines and never the password; fake TF2 reports its environment; fake Xvfb creates socket and lock in a private dir. |
| `tools/derive-legacy-fixtures.js` | Derives `test/fixtures/legacy-launch.json` from `bot.js`: extracts the constant block and the template literals as text, evaluates them in a `vm` context with stubbed `process.env`/`fs` (no `require`, nothing run for real), applies the `spawnSteam`/`spawnGame` replace chains. Tests only read the JSON. |

### How it was tested (exact commands, results on this machine, Node v26.15.0)

1. `node --test v2/test` (from the repository root) → `tests 90 / pass 90 / fail 0 / skipped 0`, about 19.5 s; run repeatedly with the same result, no processes or temp dirs left behind afterwards (`pgrep -af 'v2/test/fake|Xvfb :59|catpanel'` empty).
   - `golden.test.js` (22): for three scenarios (start defaults; most knobs flipped incl. a password with a space, `'` and `"`; visible + graphical TF2) the Steam session argv equals the `bot.js` argv split by a shell-word parser, element by element, minus exactly the intended differences; the Steam reset argv is identical; the `firejail --join` argv is identical and its script equal after collapsing runs of spaces; the TF2 launch line equals the words after `./tf_linux64`.
   - `supervisor.test.js` (14), `config.test.js` (11, including the grep of `bot.js` and `start` for every `CAT_*` name and the `config.js` defaults parity), `display.test.js` (8, fake Xvfb and one real `Xvfb` on a free `:59xx`), `rootctl.test.js` (9, helper only with `--dry-run` or as a refused non-root call; the in-jail part of `ipc-inject` runs under `sh` with fake `mountpoint`/`stat`/`mount`), `home.test.js` (7), `log.test.js` (4), `dryrun.test.js` (9), `daemon.test.js` (3), `cli.test.js` (3).
2. `v2/bin/catpanel status` → `catpanel is not running (runtime dir /home/sunny/.local/state/catpanel/run)`, exit 3. With a dry-run daemon (step 4) it prints the bot table, exit 0.
3. `v2/bin/catpanel dry-run --hold 1` →
   ```
   dry run PASSED for b1 in 4.8s
   states: idle -> preparing -> display -> steam_starting -> steam_ready -> game_starting -> running -> stopping -> idle
     ok   states_in_order
     ok   password_not_in_jail_argv
     ok   steam_got_password_and_cleared_env
     ok   tf2_saw_staged_preload_without_hardware_env
     ok   steam_ready_line_seen
     ok   root_helper_calls_recorded
     ok   display_socket_removed
     ok   staged_preload_removed
     ok   no_processes_left
   ```
4. Daemon round trip with a fake bot, state in a scratch dir `S`:
   `v2/bin/catpanel start --dry-run --state-dir $S` → `catpanel started: pid 155831, http://127.0.0.1:45507, mode dry`;
   `v2/bin/catpanel status --dry-run --state-dir $S` → `b1  running  0s  1  :4201  155854/155942  TF2 alive for 2s (process probe; IPC readiness arrives in phase 4)`;
   `curl /api/health` → 200 `{"ok": true, ...}`, `curl /api/state` without token → 401;
   `v2/bin/catpanel stop --dry-run --state-dir $S` → `catpanel stopped (pid 155831)`, then `status` → not running; `catpanel logs b1` shows `running -> stopping` and `stopping -> idle`.
5. `v2/helper/catpanel-root --dry-run netns-up 3 lo` → prints the 13 commands of `bot.js` `ensure_bot_netns`; `0`, `201`, `1;id`, `eth0;id`, `b1/../x`, `../etc`, unknown verbs and extra arguments exit 2 without output; `v2/helper/catpanel-root netns-up 1 lo` as the normal user → `must run as root`, exit 2. (This found and fixed a bug: `die` inside `$(…)` only left the subshell, so `b0` carried on as `b`.)
6. `node v2/tools/derive-legacy-fixtures.js` → `wrote 3 scenarios`.

### Measured differences from the old panel

1. **No password or login in any argv v2 builds** (Steam session, reset, game join), measured by the golden tests and by the fake firejail's recorded argv in the dry run. They travel as `CATPANEL_STEAM_LOGIN`/`CATPANEL_STEAM_PASSWORD` in the spawn environment (`/proc/<pid>/environ` is readable only by the owner); the jailed shell unsets them and appends `-login <user> <password>` before it execs Steam. So the jailed Steam process itself still has the password in its argv (DESIGN 4.3 fallback); the dry run shows fake Steam received it and saw the variables cleared. `bot.js` put it on the outer command line (asserted against the fixtures).
2. **`CAT_STEAM_TXTMODE_SYNTHETIC_HARDWARE` and `CAT_STEAM_TXTMODE_HARDWARE_SEED` are never set**, neither as `--env=` in the jail nor in the TF2 environment (`bot.js` set `…SYNTHETIC_HARDWARE=0` and `…HARDWARE_SEED=b<N>` in the jail, `…=0` and `…=""` for TF2). Tested in argv, env and script, and seen by the fakes.
3. Apart from 1 and 2 the Steam session argv is identical to `bot.js` in all three scenarios, the reset argv is identical, the TF2 script is identical except that empty template slots no longer leave double spaces (irrelevant to bash), and the Xvfb argv and display numbering are identical.
4. `bot.js` fills its templates with `String.replace`, which interprets `$` sequences in the replacement: a password `ab$&cd` became `ab%PASSWORD%cd`, `ab$$cd` became `ab$cd` (checked with node). v2 has no string templating, so such passwords arrive unchanged.
5. `bot.js` symlinks the bot's `pup_tf2/tf/cfg` to the shared install, so its autoexec lines are written into the shared TF2 `cfg/` (all bots, and the install itself). v2 makes `tf/cfg` a real per-bot directory with links to each shared file and per-bot autoexec copies; the shared install is not modified (tested).
6. Raw Steam and TF2 output is appended with a marker per spawn and rotated by size; `bot.js` truncated `<bot>.steam.log` on every start and kept one previous game log. The crash test shows both attempts' output in one game log.
7. v2 refuses an X display held by a process it did not start (pid file check) and never kills it; `bot.js` adopted any live server on that number. A failed display is a failure with backoff; `bot.js` fell back to the shared display.
8. v2 removes the bot's network namespace on stop (`netns-down`); `bot.js` only deletes one while recreating a broken namespace, and `stop` never does.
9. The API listens on 127.0.0.1 by default and is protected by a bearer token file; the old panel listened on 0.0.0.0 with session auth (phase 5 brings session auth).
10. No environment variable is read (test), so `sudo` resetting the environment can no longer silently change settings.
11. Processes are spawned as the daemon user from argv (no outer `bash -c` string), each in its own process group, and stopped by group with SIGTERM, then SIGKILL after `bots.kill_grace_seconds`; `bot.js` ran `bash -c "<string>"` as root with a uid switch.
12. Steam readiness uses the same markers (logon OK and `System startup time:`) from stdout and `<bot Steam root>/logs/{connection_log,console_log,steamui_login,bootstrap_log}.txt`, reading only lines written after the spawn instead of a timestamp window.
13. TF2 counts as `running` once it stayed alive `game.start_timeout_seconds` (20 s default, 2 s in dry runs). `bot.js` used the IPC heartbeat; that is phase 4.
14. Restart numbers equal `bot.js` (8th failure within 600 s pauses; delays 10 s, 30 s, 90 s; 60 s stable resets). Added an explicit `paused` state (the old `RESTART_PAUSED`; DESIGN lists only `backoff`); a manual start or restart clears the budget. Every failure restarts Steam and TF2 together.
15. **IPC segment in the jail.** Measured with a throwaway firejail 0.9.82.2 sandbox and a file of my own in `/dev/shm`: with the bots' flags (`--read-write=/dev/shm`) the jail sees the host `/dev/shm` (same inode, writable); with `--private-dev` it does not. So in the default configuration v2 makes no root call for IPC, while `bot.js` ran two `sudo` steps (host bind mount and `firejail --join-filesystem` inject) after every Steam start and again before every TF2 launch, the second being a no-op there. With `jail.private_dev` v2 calls `ipc-inject b<N>` once after the jail exists (retried for up to 15 s) and refuses to start TF2 until it succeeded. Like `bot.js`, a bot is not started while `ipc.segment` is missing.

## Findings about the old panel (not changed, it is outside `v2/`)

- **Long IPC commands, guard on a branch (2026-12-24):** commit `baab110` on `claude/friendly-turing-8f9c25` (from `main`, not merged). The old `console`, `exec` and `exec_all` split a command longer than 62 bytes at `;` into type-1 pieces sent 1.25 s apart, and refuse what they cannot split. The old UI's direct route answers 400 with the reason. The running panel only gets this after a merge, `make -C catbot-ipc-server-main` and `./stop` then `./start`.

- **IPC (measured 2026-12-24 with throwaway segments; the live one was never touched):** a send of 63 characters or more through SimpleIPC (`SendMessage` → `CatMemoryPool::alloc`) kills the sender with SIGSEGV while it holds the mutex, and the mutex stays locked (`try_lock` fails). So the old console or `exec`/`exec_all` with a long command, or cathook's own `ipc_exec`/`ipc_exec_all`/`ipc_sync_all`, leave the IPC locked for every peer: new bots hang in `cat_ipc_connect` and the old server's sweep blocks until someone runs `ipc_fix_deadlock` in a bot console. The panel's direct-command route reaches this with any long command typed in the old UI. Also: `InitManager` never constructs the mutex (`__kind` is 0, private), and clients scan the command ring in slot order (DESIGN 4.7 and 7).

- `ensure_host_ipc_export` runs as root `chmod 0666 /dev/shm/cathook_followbot_server` (chmod follows symlinks, and `/dev/shm` is world-writable, so any local process can point that name at a file of its choice before the IPC server creates it) and `mount --bind` onto `/opt/cathook/ipc/cathook_followbot_server`, a path inside `/opt/cathook`, which is owned by the panel user and writable from inside every bot jail (`--read-write=/opt/cathook`). A process running as that user, including a compromised TF2 in a jail, could swap that path for a symlink to a root-owned file and have root mount the user-writable segment over it. v2's `ipc-inject` avoids both. Worth hardening in the old panel while it still runs as root.

## Not done from phases 1–3, and what the first real run (phase 7) must settle

- `ipc-inject` (only with `jail.private_dev`) is tested without root: the helper's dry-run output and the in-jail script's logic under fake commands. The real `firejail --join-filesystem` as root has not run; verify it in phase 7 if `private_dev` is wanted.
- IPC: done in phase 5; `running` now comes from the matched IPC peer, not the alive probe of item 13. The old `/dev/dri` export (`ensure_host_dri_export`, errors ignored, unused by textmode's llvmpipe) is not ported.
- `/opt/catbot-shared-steam` is a populated directory (no mount needed); `/opt/steamapps` is bound by the `steamapps-mount` verb since the phase 7 prep, and preflight checks both.
- Measured on real firejail on 2026-12-24 with throwaway sandboxes (PHASE7.md): it passes the caller's environment (`CATPANEL_STEAM_*`) into the sandbox, and SIGTERM to the session's or a `--join`'s process group stops what runs inside, so no `firejail --shutdown` is needed.
- To verify on the real Steam client: whether `-login <user>` with cached credentials works after the first login, so the password can be left out of the jailed argv too; setup should recommend `hidepid` on `/proc`.
- Not ported yet: TF2 `launch_mode` `steam`, navmesh sync. The webhelper cleanup, login-UI timeout, VGUI warning, `ldd` check, `--reset` path, log clearing and adoption came with parity part B.
- Config keys defined for later phases and still not read: `steam.logged_in_game_delay_seconds`, `game.gdb_crash_reports` (the three `ipc.*` limits that were here are read since phase 5); `steam.overlay_dir` is only used for the link (the helper has the path built in); `game.launch_mode` only allows `direct`.
- The bot id fixes the account line, jail name, netns `catbotns<N>`, veth subnet and ports, exactly as in the old panel, so v2 must not run a bot id the old panel is running.
- Real launches are off until phase 7: `bots.real_launch` is false, and the daemon answers 409 to a real `restart`.

## Deferred features (nothing stubbed)

- Ban tracker (`CAT_STEAM_WEB_API_KEY`, `ban_tracker_enabled`).
- Discord webhooks (`CAT_DISCORD_WEBHOOK`, `../discord.webhook`, the `cat set discord.*` autoexec lines).
- Account generations (`accounts<N>.txt`).

## Next

The first real run passed on 2026-12-24 (above, "Phase 7 run"); `PHASE7.md` has the plan and the pass criteria. Parity parts A and B are built and pass their tests in dry runs. Next, in order: a real `catpanel reload` with b1 running (the user present: b1 should keep its Steam and TF2 pids and its IPC peer), more accounts in `accounts.txt` for a real multi-bot run, parity part C (`PARITY.md`), the optional TF2 crash test (PHASE7 step 6; a real TF2 exit already led to backoff and a new attempt), the `hidepid` advice in `setup`, navmeshes in `catpanel update`, then phase 8 (crash bundles, metrics) and phase 9 (`catpanel update`, the rest of setup, cut-over). Starting a bot now takes `catpanel start`, then `catpanel restart b1` or the UI (`bots.autostart` is `[]` at the user's choice).
