# v2 against the old panel: feature by feature (2026-12-24)

The user, after `bot 5` started only b5: "this is why u have to create it from scratch what old panel has or had". This is the inventory of what the old panel does, from its sources (`catbot-ipc-web-panel-main/app.js`, `forever/app.js` routes, `forever/botmanager.js`, `forever/bot.js`, `forever/config.js` and `ch-settings.json`, `script.js` with `public/index.html`, and `start`, `update`, `stop`), with where v2 stands. Every missing item has a phase below; nothing is left out silently.

`✓` in v2 · `≈` in v2, done differently · `✗` missing, with its phase · `—` dropped, with the reason

## Web UI and API

| old panel | what it does | v2 |
|---|---|---|
| login (`/api/auth`, express-session) | one password for the panel | ✓ scrypt hash, sessions, CSRF, rate limit (phase 4) |
| bot table | state and IPC data per bot | ✓ (phase 6); ban columns ✗ (C) |
| per-bot Restart and Terminate | | ✓ |
| Restart all | starts every bot slot | ✓ Start all, and Restart all with a typed confirmation (`restart-all`) |
| Terminate all | | ✓ Stop all, typed confirmation |
| Refresh | reloads the table | ≈ the table updates live (server-sent events) |
| bot quota (`/api/quota`, `#bot-quota`) | number of bot slots, b1 to bN, shown even when idle | ✓ `bots.count`: the Bots field in the UI or `catpanel bots N`, saved to the config file |
| max concurrent bots (`/api/concurrent`, 3) | bots starting at once, until they run | ✓ `scheduler.max_starting` (3), held from preparing until running; the old panel held it until a stable run |
| bot numbers | per row only | ✓ `b5`, `5`, `1-32`, `b1-b32`, `1,4,7` and `all` in the start box, `catpanel restart`, `catpanel terminate` and setup; bots without an account line are named and skipped |
| IPC console (`/api/direct`: exec, exec_all, query, squery, echo) | | ✓ UI exec and exec all, `catpanel ipc console` with the old JSON lines |
| auto-restart toggle (`#autorestart-bots`, `/api/bot/:bot/autorestart`) | restart bots that stop answering | ✗ (B) |
| ban tracker toggle and data (`#ban-tracker-enabled`, Steam Web API key) | | ✗ (C) |
| Steam login timeout (`auto_restart_steam_if_not_logged_within`, 60 s, `#steam-login-timeout`) | restart a Steam that sits at the login screen | ✗ (B): `steam.login_ui_timeout_seconds` exists but is off and not read |
| runtime settings (`/api/config/:option`, saved in `ch-settings.json`) | change settings from the UI without a restart | ✗ (B): settings saved to the v2 config file |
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
| keeping bots across a panel restart (adopt running Steam and TF2) | ✗ (B) |
| Steam login-UI timeout | ✗ (B) |
| steamwebhelper cleanup (off by default in the old config too) | ✗ (B) |
| VGUI client version warning | ✗ (B) |
| `ldd` dependency check | ✗ (B) |
| Steam `--reset` path | ✗ (B); the command builder and its golden test exist |
| clearing old Steam logs before a start | ✗ (B) |
| TF2 launch through Steam (`-applaunch 440`) | ✗ (later, on request); v2 starts TF2 directly in the jail |
| account generations (`accounts<N>.txt`) | ✗ (C) |
| Discord webhooks | ✗ (C) |
| navmesh sync | ✗ (C), in `catpanel update` |
| gdb crash reports, crash dumps | ✗ (phase 8, crash bundles) |
| synthetic hardware identity in the txtmode Steam shim | — out of scope: hardware-fingerprint spoofing |

## Scripts

| old | v2 |
|---|---|
| `./start`: packages, sysctl tuning, permissions, checks, start | ≈ `catpanel setup` and `catpanel start` (system packages and sysctl ✗, C) |
| `./update`: pull, build and install cathook, rebuild the IPC server and panel | ✓ `catpanel update` (navmeshes ✗, C) |
| `./stop` | ✓ `catpanel stop` |

## Order

- **A, done 2026-12-24: running many bots.** Bot slots (`bots.count`) shown idle in the table and set from the UI or the CLI, saved to the config file; ranges and lists (`1-32`, `b1-b32`, `1,4,7`, `all`) in the start box, `catpanel restart`, `catpanel terminate` and setup; Start all; Restart all with a typed confirmation; `scheduler.max_starting` (the old max concurrent bots, 3); bots without an account line refused up front.
- **B: running them unattended.** Settings changed from the UI and saved; the Steam login-UI timeout; the auto-restart toggle; keeping bots across a panel restart; the remaining `bot.js` checks (webhelper cleanup, VGUI warning, `ldd`, `--reset`, log clearing).
- **C: the extras.** Ban tracker, Discord webhooks, account generations, navmesh sync, system packages in setup.
- **Phase 8:** crash bundles and metrics.
