# Moving from the old panel to v2

**Done on 2026-12-27:** the old panel's files (`catbot-ipc-web-panel-main/`, `catbot-ipc-server-main/`, `cat-steamtxtmode/`, `start`, `stop`, `update` and the other old scripts) were removed from the repository, and its local data (`user_instances/`, `catbot-database/`) deleted. They are still in the git history: `git revert $(git log --diff-filter=D --format=%h -1 -- start)` brings the files back. Your last uncommitted edits to `start` are in `~/.local/state/catpanel/old-panel/` (`start.edited`, `start.edits.patch`). The rest of this page is how the move was meant to go, kept for reference.

v2 never stops, changes or removes anything of the old panel. Both can run at the same time, because v2 has its own bot homes (`~/.local/state/catpanel/instances`), its own IPC segment (`/dev/shm/catpanel_ipc`), its own displays and its own web port. They must not run the same bot number: the same account line would log the same Steam account in twice, and they would use the same network namespace and ports.

## 1. Check v2

```bash
catpanel setup
```

Setup asks only what it cannot find out (the network when no VPN is up, how many bots, a web page password, where the accounts file is when it is not where setup looks). It shows everything that needs root (packages, sysctls, `firejail.config`, the root helper, the shared Steam folder) and runs it after one yes, with one sudo password. It builds what is missing, runs preflight, and offers to start the bots. Run it again after any change; it only does what is still missing.

## 2. Try v2 beside the old panel

Pick a bot number the old panel is not running, for example the last account line. Stop that bot in the old UI first if it runs there. Then:

```bash
catpanel go b8
```

This starts the panel when it is not running and starts b8. Open the address it prints. A bot is fine once it shows `running` with an IPC id and a friend id.

## 3. Move every bot

1. In the old UI, press Terminate all, or stop the whole old panel with `./stop` from the repository.
2. Check that no old bot is left: `pgrep -c -f 'firejail.*--name=b'` should say 0 before v2 starts the same numbers.
3. Start them in v2:

```bash
catpanel bots 32
```

```bash
catpanel go all
```

`catpanel bots N` sets the number of bot slots (b1 to bN). `go all` starts every slot that has an account line, through the start queue (`scheduler.*`).

4. `catpanel go` with no bot numbers starts the bots of `bots.autostart` (the bots question of `catpanel setup`), or every bot slot when that list is empty. So after this, `catpanel go` alone is enough.

## Things to know

- **Accounts:** v2 reads the same `accounts.txt` (`paths.accounts_file`). The old panel forgot which bots had moved to `accounts1.txt` and later files when it restarted. If a bot's account is banned, move it with `catpanel accounts b3 1`; the ban tracker does this by itself once it is on.
- **First start of each bot:** a v2 bot home is new, so Steam logs in fresh for every account the first time. Accounts with Steam Guard need their code once.
- **The old IPC server** keeps running until `./stop`; v2 does not use it.
- **The shared Steam** (`/opt/catbot-shared-steam`) is the VGUI client the bots need, and nothing here can download it again. Keep a backup: `catpanel steam-seed backup` (about 1.5 GB in `~/.local/state/catpanel`); `catpanel steam-seed restore` puts it back, and setup does that by itself when the folder is missing.
- **Going back:** `catpanel stop`, bring the old files back with the `git revert` above, then `./start`. Its bot homes are gone, so its bots log in fresh.
- **Removing the old panel:** v2 removes nothing. When you no longer want it, stop it, keep `accounts*.txt` and `configs/bot.conf` (v2 copies it into `/opt/cathook` as `./start` did), and delete the old directories yourself. The sysctl files the old `./start` wrote (`/etc/sysctl.d/99-cathook-*.conf`) are still useful; v2's setup only adds what is missing, in `/etc/sysctl.d/99-catpanel.conf`.
