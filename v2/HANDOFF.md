# botpanel v2 — handoff after phases 1–4 (2026-12-24)

Phases 1–4 of `DESIGN.md` are built in `v2/` and pass their checks. On 2026-12-24 the scope grew (the user: "i mean ui too and auth and rework ipc-server"): v2 also replaces `auth.js`, the browserify UI and `catbot-ipc-server-main`. `DESIGN.md` has the new sections 4.6–4.8, 7, and phases 4 (auth), 5 (IPC server) and 6 (web UI); the former phases 4–6 are now 7–9. Nothing outside `v2/` was changed (`start` still carries only the user's own uncommitted edit). The running panel, Steam, the bots and their Xvfb displays were not touched; the root helper was never run as root and `sudo` was never called. Tests use made-up accounts only.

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

Not done in phase 4: the login page (phase 6); TLS (use an SSH tunnel, or `web.secure_cookies` behind an HTTPS proxy); the limiter lives in memory and starts empty after a restart; one operator password, no per-user accounts.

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

- `ensure_host_ipc_export` runs as root `chmod 0666 /dev/shm/cathook_followbot_server` (chmod follows symlinks, and `/dev/shm` is world-writable, so any local process can point that name at a file of its choice before the IPC server creates it) and `mount --bind` onto `/opt/cathook/ipc/cathook_followbot_server`, a path inside `/opt/cathook`, which is owned by the panel user and writable from inside every bot jail (`--read-write=/opt/cathook`). A process running as that user, including a compromised TF2 in a jail, could swap that path for a symlink to a root-owned file and have root mount the user-writable segment over it. v2's `ipc-inject` avoids both. Worth hardening in the old panel while it still runs as root.

## Not done from phases 1–3, and what the first real run (phase 7) must settle

- `ipc-inject` (only with `jail.private_dev`) is tested without root: the helper's dry-run output and the in-jail script's logic under fake commands. The real `firejail --join-filesystem` as root has not run; verify it in phase 7 if `private_dev` is wanted.
- No IPC client yet (phase 5): `running` comes from the alive probe (item 13). The old `/dev/dri` export (`ensure_host_dri_export`, errors ignored, unused by textmode's llvmpipe) is not ported.
- Shared mounts `/opt/catbot-shared-steam` and `/opt/steamapps` are assumed to exist (the old panel creates them as root on start; `catpanel setup` is phase 9). Check with `mountpoint` before the first run.
- Not verified on real firejail: that it passes the caller's environment (`CATPANEL_STEAM_*`) into the sandbox, and that SIGTERM to the firejail process group stops the sandboxed Steam and TF2 (otherwise use `firejail --shutdown=b<N>`).
- To verify on the real Steam client: whether `-login <user>` with cached credentials works after the first login, so the password can be left out of the jailed argv too; setup should recommend `hidepid` on `/proc`.
- Not ported yet: TF2 `launch_mode` `steam`, navmesh sync, steamwebhelper cleanup, login-UI timeout, VGUI version warning, SDK64 repair, `ldd` dependency check, the Steam `--reset` path (builder and golden test exist, not wired), clearing old Steam logs before start, adopting Steam/TF2 after a daemon restart (only Xvfb is adopted), the scheduler (lanes, boot concurrency, waves).
- Config keys defined for later phases and not read by phases 1–3 code: `scheduler.start_delay_seconds`, `scheduler.steam_boot_concurrency`, `scheduler.steam_boot_delay_seconds`, `network.require_vpn`, `steam.steamapps_source`, `steam.vgui_target_version`, `steam.webhelper.cleanup`, `steam.webhelper.cleanup_seconds`, `steam.logged_in_game_delay_seconds`, `steam.login_ui_timeout_seconds`, `game.gdb_crash_reports`, `ipc.stale_seconds`, `ipc.identity_timeout_seconds`, `ipc.missing_hard_limit_seconds`; `steam.overlay_dir` is only used for the link (the helper has the path built in); `game.launch_mode` only allows `direct`.
- The bot id fixes the account line, jail name, netns `catbotns<N>`, veth subnet and ports, exactly as in the old panel, so v2 must not run a bot id the old panel is running.
- Real launches are off until phase 7: `bots.real_launch` is false, and the daemon answers 409 to a real `restart`.

## Deferred features (nothing stubbed)

- Ban tracker (`CAT_STEAM_WEB_API_KEY`, `ban_tracker_enabled`).
- Discord webhooks (`CAT_DISCORD_WEBHOOK`, `../discord.webhook`, the `cat set discord.*` autoexec lines).
- Account generations (`accounts<N>.txt`).
- Bot quota fill (`max_concurrent_bots`, `/api/quota`, `/api/concurrent`).

## Next: phase 5 (IPC server), then the first real one-bot run (phase 7, user present)

Phase 5 builds `catpanel-ipcd` and the IPC peer probe that replaces the alive probe (DESIGN 4.7); phase 6 the UI. For phase 7, the Steam log watcher must be checked against real Steam output. Then, with the user:

1. The user installs the helper and its sudoers rule (v2 never runs sudo itself):
   `sudo install -o root -g root -m 0755 v2/helper/catpanel-root /usr/local/libexec/catpanel-root`, and with `sudo visudo -f /etc/sudoers.d/catpanel` the line `sunny ALL=(root) NOPASSWD: /usr/local/libexec/catpanel-root`.
2. `~/.config/catpanel/config.json`: `web.port` 7656, `bots.real_launch` true, `paths.accounts_file` pointing at a file whose line N is the test account, `network.uplink` set to the VPN interface if the default route is not it. Check with `v2/bin/catpanel config check`.
3. Stop the old panel's bot b<N> (or the old panel), then `v2/bin/catpanel start`, `v2/bin/catpanel restart b<N>`, and watch `v2/bin/catpanel status` and `v2/bin/catpanel logs b<N>`.
4. Start `catbot-ipc-server` first (`ipc.segment` must exist). Pass when: b<N> reaches `running` through the logged states; `ps -eo args | grep -F firejail` shows no password; the Steam logon OK line is in `<logs>/b<N>.steam.log`; TF2 runs with cathook and appears as an IPC peer; `v2/bin/catpanel stop` leaves the bot `idle` with no firejail, Steam or TF2 process left, its Xvfb gone and `ip netns list` without `catbotns<N>`.
