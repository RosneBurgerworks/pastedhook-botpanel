# v2 against the old panel: feature by feature (2026-12-24)

The user, after `bot 5` started only b5: "this is why u have to create it from scratch what old panel has or had". This is the inventory of what the old panel does, from its sources (removed from the repository on 2026-12-27; they are in the git history before that commit) (`catbot-ipc-web-panel-main/app.js`, `forever/app.js` routes, `forever/botmanager.js`, `forever/bot.js`, `forever/config.js` and `ch-settings.json`, `script.js` with `public/index.html`, and `start`, `update`, `stop`), with where v2 stands. Every missing item has a phase below; nothing is left out silently.

`✓` in v2 · `≈` in v2, done differently · `✗` missing, with its phase · `—` dropped, with the reason

## Web UI and API

| old panel | what it does | v2 |
|---|---|---|
| login (`/api/auth`, express-session) | one password for the panel | ✓ scrypt hash, sessions, CSRF, rate limit (phase 4) |
| bot table | state and IPC data per bot | ✓ (phase 6), with the accounts generation and the ban check of each bot (C) |
| per-bot Restart and Terminate | | ✓ |
| Restart all | starts every bot slot | ✓ Start all, and Restart all with a typed confirmation (`restart-all`) |
| Terminate all | | ✓ Stop all, typed confirmation |
| Refresh | reloads the table | ≈ the table updates live (server-sent events) |
| bot quota (`/api/quota`, `#bot-quota`) | number of bot slots, b1 to bN, shown even when idle | ✓ `bots.count`: the Bots field in the UI or `catpanel bots N`, saved to the config file |
| max concurrent bots (`/api/concurrent`, 3) | bots starting at once, until they run | ✓ `scheduler.max_starting` (3), held from preparing until running; the old panel held it until a stable run |
| bot numbers | per row only | ✓ `b5`, `5`, `1-32`, `b1-b32`, `1,4,7` and `all` in the start box, `catpanel restart`, `catpanel terminate` and setup; bots without an account line are named and skipped |
| IPC console (`/api/direct`: exec, exec_all, query, squery, echo) | | ✓ UI exec and exec all, `catpanel ipc console` with the old JSON lines |
| auto-restart toggle (`#autorestart-bots`, `/api/bot/:bot/autorestart`) | restart bots that stop answering | ✓ `ipc.restart_unresponsive`, in the UI's Settings; the daemon decides, where the old box worked only while a browser had the page open |
| ban tracker toggle and data (`#ban-tracker-enabled`, Steam Web API key) | checks running bots' Steam accounts, one every 15 s | ✓ `ban_tracker.enabled` in the UI's Settings, the ban check column, `catpanel bans`; the key in a 0600 file (`catpanel bans set-key`); a confirmed ban moves the bot to its next accounts generation (C) |
| Steam login timeout (`auto_restart_steam_if_not_logged_within`, 60 s, `#steam-login-timeout`) | restart a Steam that has not logged in | ✓ `steam.login_timeout_seconds` (60), in the UI's Settings; an update download starts the count again |
| runtime settings (`/api/config/:option`, saved in `ch-settings.json`) | change settings from the UI without a restart | ✓ Settings in the UI, `GET`/`POST /api/settings`, `catpanel settings KEY VALUE`; applied at once and saved to the config file |
| `/api/health`, `/api/state`, `/api/list` | | ✓ |

## Running bots (`bot.js`, `botmanager.js`)

| old panel | v2 |
|---|---|
| Steam start, log watcher, TF2 start, staged cathook preload, IPC readiness | ✓ (phase 7, first real run passed) |
| restart policy: backoff 10/30/90 s, pause after repeated failures | ✓ |
| restart budget across bots (`restart_window_count`) | ≈ restarts queue for boot slots like starts |
| Steam boot concurrency and delay, start waves (start lane) | ✓ start scheduler, state `queued` |
| SDK64 repair (`~/.steam/sdk64`) | ✓ |
| per-bot network namespace, NordVPN check, `--nonordvpnrisk` | ✓ `network.isolate`, `network.require_vpn` |
| Xvfb per bot or chunked displays | ✓ |
| keeping bots across a panel restart (adopt running Steam and TF2) | ✓ `catpanel stop --keep-bots`, `catpanel reload`, and after a daemon crash: running bots are adopted, the rest started again |
| Steam login-UI timeout | ✓ `steam.login_ui_timeout_seconds`, off as in the old panel: with `-login` and `-vgui` Steam writes no `steamui_login.txt` |
| steamwebhelper cleanup (off by default in the old config too) | ✓ `steam.webhelper.cleanup`, off |
| VGUI client version warning | ✓ preflight `steam_vgui` and the bot log |
| `ldd` dependency check | ✓ preflight `tf2_libraries` and before each start (`game.check_libraries`) |
| Steam `--reset` path | ✓ after a Steam Runtime or library error the retry runs the jailed `steam --reset` first |
| clearing old Steam logs before a start | ✓ `steam.clear_logs` |
| TF2 launch through Steam (`-applaunch 440`) | ✓ `game.launch_mode` steam (direct stays the default): TF2's launch options in the bot's own `localconfig.vdf` run the direct-mode script through `bash -c`, so TF2 still starts from the bot's overlay with its autoexec; the old steam mode ran the shared install |
| account generations (`accounts<N>.txt`) | ✓ the same files beside `paths.accounts_file`; each bot's generation kept in `<state_dir>/generations.json` across panel restarts (the old panel kept it in memory, so a restart put a banned bot back on its banned account); `catpanel accounts` (C) |
| Discord webhooks | ✓ the old `cat set discord.*` lines after `cat_load bot` (reports from every bot, chat from `discord.chat_bots`, b1), the URL quoted; in a 0600 file (`catpanel discord set`), masked in the raw logs (C) |
| navmesh sync | ✓ in `catpanel update`: v2's own shallow checkout of the database, its plain `.nav` files copied into the TF2 maps directory when they differ (C) |
| gdb crash reports, crash dumps | ✓ crash bundles (phase 8): `<state_dir>/crashes/bN/<time>-game` or `-steam`, with the cathook log copied out of the jail as you (the old panel used sudo), `gdb.txt` and the core when switched on; `catpanel crash`, and the UI's bot details |
| synthetic hardware identity in the txtmode Steam shim | — out of scope: hardware-fingerprint spoofing |

## Scripts

| old | v2 |
|---|---|
| `./start`: packages, sysctl tuning, permissions, checks, start | ≈ `catpanel setup` and `catpanel start`; setup checks the tools (with the package manager's install command), the user-namespace and inotify sysctls (`/etc/sysctl.d/99-catpanel.conf`) and `firejail.config`, and runs the fixes through sudo when you say yes (C); preflight's `host` check reports the same |
| `./update`: pull, build and install cathook, rebuild the IPC server and panel | ✓ `catpanel update`, with the navmeshes (C) |
| `./start` installing the repository's `configs/bot.conf` (cathook's bot settings, `cat_load bot`) into `/opt/cathook/data/configs` and `/opt/cathook/configs` | ✓ `game.bot_config`, `game.install_bot_config`: copied when it differs at `catpanel start`, `go`, `reload`, in `update` and in setup (added 2026-12-27; missed when everything was first said to be ported) |
| `./stop` | ✓ `catpanel stop` |

## Old panel bugs found while porting part C

- Ban tracker, API path: a ban counted when `DaysSinceLastBan` was 0, but Steam reports 0 for an account with no bans too, so with `CAT_STEAM_WEB_API_KEY` set every clean account counted as banned. v2 needs a ban today (bans on record and 0 days), or more bans than at the first check of that account.
- Ban tracker, profile page: `/0\s+day\(s\)\s+since\s+last\s+ban/` also matches "10 day(s)", "20 day(s)" and so on, so a ban 10, 20 or 30 days old counted as new. v2 anchors the 0.
- Discord: `cat set discord.chat.webhook https://...` unquoted reaches cathook's `cat set` (`args.Arg(3)`) cut at the colon, and the console reads `//` as the start of a comment, so the webhook was never set. v2 quotes it.
- Account generations lived in memory only (see above).
- `./start` ran `pacman -Sy`, a partial upgrade on Arch. v2's setup runs `pacman -S --needed` and says to run `pacman -Syu` first when a package is not found.

## Order

- **A, done 2026-12-24: running many bots.** Bot slots (`bots.count`) shown idle in the table and set from the UI or the CLI, saved to the config file; ranges and lists (`1-32`, `b1-b32`, `1,4,7`, `all`) in the start box, `catpanel restart`, `catpanel terminate` and setup; Start all; Restart all with a typed confirmation; `scheduler.max_starting` (the old max concurrent bots, 3); bots without an account line refused up front.
- **B, done 2026-12-26: running them unattended.** Settings changed from the UI and saved (`lib/settings.js`); the Steam login timeout and the login-UI timeout; the auto-restart toggle; keeping bots across a panel restart (`catpanel stop --keep-bots`, `catpanel reload`, adoption after a crash); the remaining `bot.js` checks (webhelper cleanup, VGUI warning, `ldd`, `--reset`, log clearing).
- **Phase 8 and the rest of setup, done 2026-12-27:** crash bundles, memory and CPU per bot, the Steam launch mode, setup's Steam seed, `root.conf`, cathook build and `hidepid` advice, `CUTOVER.md`, `catpanel go` and the menu.
- **C, done 2026-12-27: the extras.** Ban tracker, Discord webhooks, account generations, navmesh sync, system packages and sysctls in setup.
- **Phase 8:** crash bundles and metrics.
