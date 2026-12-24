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
| accounts | `accounts.txt` (repo root) has one account, the one b1 used. It is ignored by git and was never committed, but it is mode 644, readable by every local user. Run `chmod 600 accounts.txt` (your file; I did not touch it). |

## 2. Decisions for you

1. **Network for the bot:**
   - a. its own netns, NATed through a VPN interface (the old default; needs the VPN up);
   - b. its own netns, NATed through `eno1` without a VPN, like the old `--nonordvpnrisk`: game servers see your home IP;
   - c. no netns (`network.isolate: false`): no root for networking, the bot shares the host network.
   Recommendation: a if you can bring the VPN up, otherwise b for this one supervised run, since b runs the same code as a.
2. **Account and bot home:** recommended is b1 with the old `accounts.txt` (line 1) while the old panel stays stopped. v2 builds its own home (`~/.local/state/catpanel/instances/b1`), so Steam logs in from scratch. If the account has Steam Guard, the first login waits for a code that headless Steam cannot show. Tell me if it has Guard. Reusing the old home `user_instances/b1` would keep its cached login, but v2 would rewrite that home's `tf/cfg` and autoexec in ways the old panel does not expect.
3. **The TF2 mount:** a new root-helper verb (item 3 below) that `prepare` calls, or you run `sudo mount --bind ~/.steam/steam/steamapps /opt/steamapps` yourself once per boot.

## 3. Code work before the run (no real launch; tests as in phases 1–6)

1. **`catpanel preflight [--bot N]`**: read-only checks, each OK or FAIL with the fix:
   - the config is valid; `bots.real_launch` is on; a web password is set; `ipc.binary` is built;
   - the accounts file exists, is 0600 (warn otherwise) and has an account for bot N (never printed);
   - `steam.shared_root` is ready; `game.tf2_path/tf_linux64` is visible (fails today: no mount); a cathook library is found;
   - the root helper is installed, root-owned and not writable by others, whenever the config needs it;
   - bot N is free: no `--name=bN` jail, no `catbotnsN`, its display and ports unused, no old panel or old IPC server process;
   - the VPN rule (item 2); `firejail`, `Xvfb` and `sudo` are present. The sudoers rule itself only shows on the first `netns-up`, since checking it means running sudo.
2. **`network.require_vpn`** (defined since phase 1, not read yet). Port the old `start` check: an UP `nordlynx|nordtun|tun*|wg*` interface, or `network.uplink` matching that pattern, and "Connected" from `nordvpn status` when that CLI exists. That interface becomes the `netns-up` uplink, as `CATHOOK_NET_INTERFACE` was. `prepare` and `preflight` refuse without it; with `network.require_vpn: false`, the default-route interface is used and a warning is logged (option 1b).
3. **Root-helper verb `steamapps-mount`** (if you choose it in decision 3): binds the steamapps directory onto `/opt/steamapps` unless that is already a mountpoint.
   - The source comes from `/etc/catpanel/root.conf` (`STEAMAPPS_SOURCE`) or defaults to `SUDO_USER`'s `~/.steam/steam/steamapps`. After `realpath` it must lie inside that user's home, be owned by them and be a directory. The target must be a root-owned directory and not a symlink.
   - It takes no arguments and has a `--dry-run`, tested like the other verbs. DESIGN 4.2 gains the verb.
4. Small fixes found while planning:
   - `preflight` warns that the accounts file is readable by others;
   - HANDOFF records the firejail and log-watcher answers above.
5. Not needed for this run, and later as before: the scheduler, webhelper cleanup, login-UI timeout, VGUI version warning, navmesh sync, SDK64 repair, `ldd` check, the Steam `--reset` path, and adopting a running bot after a daemon restart.

## 4. The run (you present, about 30–45 min)

You:
1. Run `chmod 600 accounts.txt`. Keep the old panel stopped. Bring up the VPN for option 1a.
2. Install the helper and the sudoers rule (v2 never runs sudo on its own):
   ```bash
   sudo install -o root -g root -m 0755 v2/helper/catpanel-root /usr/local/libexec/catpanel-root
   ```
   ```bash
   sudo visudo -f /etc/sudoers.d/catpanel
   ```
   The rule is one line: `sunny ALL=(root) NOPASSWD: /usr/local/libexec/catpanel-root`.
3. Create `~/.config/catpanel/config.json`: `web.port` 7656, `bots.real_launch` true, `paths.accounts_file` pointing at `/home/sunny/pastedhook-botpanel/accounts.txt`, plus `network.require_vpn` false for option 1b or `network.isolate` false for 1c. Then run `v2/bin/catpanel config check`.
4. Run `v2/bin/catpanel auth set-password` and type a password.

Together:
5. `make -C v2/ipc`, then `v2/bin/catpanel preflight --bot 1` until everything is OK.
6. `v2/bin/catpanel start`, open `http://127.0.0.1:7656`, then `v2/bin/catpanel restart b1`.
7. Watch `v2/bin/catpanel status`, `v2/bin/catpanel logs b1` and the UI. Expected: `preparing`, `display`, `steam_starting` (about 10 s with a cached login, longer the first time), `steam_ready`, 8 s delay, `game_starting`, then `running` once cathook connects.

Pass criteria while running:
- [ ] The states come in that order; the `running` reason is `IPC peer <id> (<persona>)`.
- [ ] The password appears only in the argv of the jailed Steam processes (the DESIGN 4.3 fallback), never in firejail's, the shell's or the daemon's. `ps -eo pid,comm,args | grep -Ff <(grep -v '^[[:space:]]*#' accounts.txt | grep -m1 : | cut -d: -f2-) | awk '{print $1, $2}'` lists the matching processes by pid and name only; the pattern goes through a file descriptor, so it never lands in an argv itself.
- [ ] `v2/bin/catpanel ipc status` shows the peer matched to b1, with a friend id and a process-shared mutex.
- [ ] `v2/bin/catpanel ipc exec b1 echo catpanel-phase7` prints in TF2's console (`b1.game.log`).
- [ ] `/opt/cathook/data/configs/autosaves` still has 19 files, so `cat set settings.autosave false` worked before `cat set ipc.server`.
- [ ] No Steam login name appears in any file under `~/.local/state/catpanel/logs`.

Stop:
8. Run `v2/bin/catpanel terminate b1` (b1 goes to `idle`), then `v2/bin/catpanel stop`.
- [ ] `firejail --list` is empty; no `tf_linux64` and no bot `steam` remain (your desktop Steam stays); `Xvfb :101` is gone; `ip netns list` has no `catbotns1`; `/dev/shm/catpanel_ipc` is gone.

Optional, if everything above passed:
9. Kill TF2 (`kill -SEGV <tf2 pid>`): b1 must back off, restart and reach `running` again, with the failure counted.
10. Measure whether `-login <user>` without the password logs in on the second start (DESIGN 4.3). If it does, an option can leave the password out of the jailed argv too.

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
