# Phase 7 plan: first real one-bot run (written 2026-12-24)

Goal: one real bot (Steam, TF2 and cathook) runs under v2. It goes from `idle` to `running`, with readiness from the real cathook IPC peer, and back to `idle` with nothing left behind. You are at the machine the whole time. Nothing here starts until you approve it.

## 1. What is true today (measured 2026-12-24, read-only or with throwaway sandboxes)

| | finding |
|---|---|
| old panel | Not running: no panel or IPC server process, no jail, netns, bot Xvfb or `cathook_followbot_server` segment. Its last run was b1, yesterday 21:45. |
| Steam seed | `/opt/catbot-shared-steam` is a populated Steam install, pinned since September (`steam.cfg`, fix-all leftovers) and separate from your desktop Steam. Usable as is. |
| TF2 for bots | `/opt/steamapps` is an empty root-owned directory. The old `bot.js`, as root, bind-mounted `~/.steam/steam/steamapps` there when it prepared a bot. TF2 is at `~/.steam/steam/steamapps/common/Team Fortress 2`. Inside a jail your home is replaced by the bot home, so a symlink cannot stand in for the mount. |
| cathook | `/opt/cathook/bin` has `libcathook.so`, `libcathook-textmode.so` and `libcathooktextmode.so`; `/opt/cathook/data/configs/autosaves` holds 19 dumps. |
| Steam log watcher | v2's classifier on the real logs of yesterday's b1: logon OK once in `connection_log.txt`, `System startup time:` once in `console_log.txt`, no fatal pattern. 9 s from bootstrap (21:45:58) to ready (21:46:07). |
| firejail 0.9.82.2, as you | The caller's environment reaches the jailed shell, so the credential handover works. SIGTERM to a `--join` process group stops only the joined command; SIGTERM to the session jail's group empties the sandbox. v2 needs no `firejail --shutdown`. `firejail.config` has `network yes` and `restricted-network` off, so `--netns` is allowed for you; that is confirmed only once a namespace exists, which needs root. |
| network | The default route is `eno1`. There is no `nordlynx`, `nordtun`, `tun*` or `wg*` interface and no `nordvpn` CLI. The old `start` refuses bots without NordVPN unless `--nonordvpnrisk`. |
| root helper | Not installed; no sudoers rule known. No `~/.config/catpanel`. |
| accounts | `accounts.txt` (repo root) has one account, the one b1 used. It is ignored by git and was never committed, but it is mode 644, readable by every local user. `catpanel setup` offers `chmod 600` (your file; I did not touch it). |

## 2. Decisions (answered by the user, 2026-12-24)

1. **Network:** b, its own namespace NATed out through `eno1` without a VPN (`network.require_vpn` false, like the old `--nonordvpnrisk`). Game servers see the home IP; every start logs that.
2. **Account and home:** b1 with line 1 of `accounts.txt`, which has no Steam Guard. v2 builds a fresh home in `~/.local/state/catpanel/instances/b1`; the old `user_instances/b1` stays untouched.
3. **TF2 mount:** the new root-helper verb `steamapps-mount`, called by `prepare`.

The user also asked for fewer manual steps, so `catpanel setup` and the checks in `catpanel start` were added (below).

## 3. Code work before the run (done 2026-12-24; details in HANDOFF.md, "Phase 7 prep")

1. `catpanel preflight [--bot N] [--json]`: the read-only checks listed in HANDOFF, each OK, WARN or FAIL with its fix.
2. `network.require_vpn`: ported from the old `start` (an up `nordlynx`, `nordtun`, `tun*` or `wg*`, and `Status: Connected` when the `nordvpn` CLI exists); false uses the default-route interface and warns. The chosen uplink is passed to `netns-up` and `netns-down` alike.
3. Root-helper verb `steamapps-mount` (DESIGN 4.2).
4. `catpanel setup`: four questions, the config file, the accounts file mode, the `catpanel-ipcd` build, the browser password, the root helper and its sudoers rule through sudo after showing the commands, a `catpanel` command in `~/.local/bin`, then preflight.
5. `catpanel start`: a real start builds `catpanel-ipcd` when needed and runs preflight for every `bots.autostart` bot; a FAIL stops it (`--force` skips the checks).
6. Not needed for this run, and later as before: the scheduler, webhelper cleanup, login-UI timeout, VGUI version warning, navmesh sync, `ldd` check, the Steam `--reset` path, and adopting a running bot after a daemon restart.

## 4. The run (you present, about 30–45 min)

You, once:
1. Keep the old panel stopped.
2. Run `v2/bin/catpanel setup` in a terminal and answer: accounts file `/home/sunny/pastedhook-botpanel/accounts.txt` (it offers that), network `no-vpn`, web port `7656`, bots `1`. Say yes to making `accounts.txt` private, type a browser password twice, and say yes to the three sudo commands; sudo asks for your password once. It ends with preflight: everything OK, one warning that b1 uses your home IP.

Together:
3. `catpanel start` (or `v2/bin/catpanel start` without the `~/.local/bin` link). It checks again, starts the daemon, and starts b1 because `bots.autostart` is `[1]`. Open `http://127.0.0.1:7656` and log in.
4. Watch `catpanel status`, `catpanel logs b1` and the UI. Expected: `preparing`, `display`, `steam_starting` (longer the first time, since the home is fresh), `steam_ready`, 8 s delay, `game_starting`, then `running` once cathook connects. The first `preparing` binds `~/.steam/steam/steamapps` onto `/opt/steamapps`.

Pass criteria while running:
- [ ] The states come in that order; the `running` reason is `IPC peer <id> (<persona>)`.
- [ ] The password appears only in the argv of the jailed Steam processes (the DESIGN 4.3 fallback), never in firejail's, the shell's or the daemon's. `ps -eo pid,comm,args | grep -Ff <(grep -v '^[[:space:]]*#' accounts.txt | grep -m1 : | cut -d: -f2-) | awk '{print $1, $2}'` lists the matching processes by pid and name only; the pattern goes through a file descriptor, so it never lands in an argv itself.
- [ ] `v2/bin/catpanel ipc status` shows the peer matched to b1, with a friend id and a process-shared mutex.
- [ ] `v2/bin/catpanel ipc exec b1 echo catpanel-phase7` prints in TF2's console (`b1.game.log`).
- [ ] `/opt/cathook/data/configs/autosaves` still has 19 files, so `cat set settings.autosave false` worked before `cat set ipc.server`.
- [ ] No Steam login name appears in any file under `~/.local/state/catpanel/logs`.

Stop:
5. Run `catpanel terminate b1` (b1 goes to `idle`), then `catpanel stop`.
- [ ] `firejail --list` is empty; no `tf_linux64` and no bot `steam` remain (your desktop Steam stays); `Xvfb :101` is gone; `ip netns list` has no `catbotns1`; `/dev/shm/catpanel_ipc` is gone.

Optional, if everything above passed:
6. Kill TF2 (`kill -SEGV <tf2 pid>`): b1 must back off, restart and reach `running` again, with the failure counted.
7. Measure whether `-login <user>` without the password logs in on the second start (DESIGN 4.3). If it does, an option can leave the password out of the jailed argv too.

First attempts, 2026-12-24 (details in HANDOFF.md, "Phase 7 run, first attempts"): setup, the checks, `steamapps-mount`, `netns-up` and the Steam login all worked for real; TF2 then exited 134 for lack of `~/.steam/sdk64/steamclient.so`, which `bot.js` used to copy in and v2 now copies too. After the fix and a daemon restart, b1 reached `running` on its first attempt and met every pass criterion above while running (HANDOFF.md has the timings and results). Step 5 passed as well: nothing of b1 was left after `catpanel terminate b1` and `catpanel stop`. The first run is done. Step 7 was measured the same day: the pinned Steam build does not log in with `-login <user>` alone (HANDOFF.md), so the password stays in the jailed Steam argv. Step 6 is left.

## 5. Abort and cleanup, at any point

- `v2/bin/catpanel terminate b1` or `v2/bin/catpanel stop`. Both wait for Steam and TF2 to exit and tear the netns down.
- If the daemon itself died:
  1. `firejail --list`, then `kill -TERM -<pgid>` of the b1 session firejail; measured to empty the jail.
  2. `sudo /usr/local/libexec/catpanel-root netns-down 1 <uplink>`.
  3. `pkill -f 'Xvfb :101'` (only that display).
  4. `rm /dev/shm/catpanel_ipc` once nothing maps it.
- The old panel is untouched throughout: v2 uses its own home, logs, IPC segment and port. You can go back by starting it as before.

## 6. Afterwards

`HANDOFF.md` gets a phase 7 section: the timeline with timings, any difference from the dry run, code changes made during the run, and the answers (netns as a user, Steam Guard, the cached-login question, autosaves, NSpid matching through firejail). Then phase 8 (crash bundles, metrics) and phase 9 (setup, update, cut-over).
