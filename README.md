# pastedhook-botpanel

`catpanel` runs Team Fortress 2 bots with cathook ([pastedhook](https://github.com/RosneBurgerworks/pastedhook)). Each bot gets its own Steam login, sandbox, display and network. You run everything with one command, and watch it on a web page.

## What it does

- Starts and watches each bot: Steam login, then TF2, then cathook connecting over IPC. Failed starts are retried with a backoff, and many bots start through a queue.
- Runs every bot in its own firejail sandbox, with its own Xvfb display and network namespace. The network goes through a VPN, or through this machine's own connection if you choose that.
- A web page with a password login:
  - a table of bots with their state, IPC data, accounts generation, ban check, RAM and CPU;
  - start, stop and restart, single bots or ranges;
  - console commands sent to the bots over IPC;
  - settings you can change while the bots run;
  - crash reports.
- Keeps the bots running while the panel restarts (`catpanel reload`).
- Extras:
  - a ban tracker that moves a banned bot to its next accounts file;
  - Discord reports through a webhook;
  - navmesh sync;
  - crash bundles with gdb backtraces.

## What you need

- Linux (developed on Arch Linux; see [Debian 13](#debian-13) for Debian) and Node.js 22 or newer. There are no npm packages to install.
- These programs: firejail, Xvfb, git, cmake, make and a C++20 compiler, and the SDL2, Boost and Freetype headers to build cathook. With network namespaces you also need `ip` and `iptables`, plus sudo for the few steps that need root.
- Steam with TF2 installed for your user.
- The VGUI Steam client, build 1689034492, in `/opt/catbot-shared-steam` (see [The shared Steam](#the-shared-steam)).
- The pastedhook (cathook) source next to this repository, in `../pastedhook`, to build cathook from.
- Steam accounts for the bots.

`catpanel setup` checks all of this and shows the commands that fix whatever is missing. It knows pacman, apt-get, dnf, zypper, apk and xbps-install.

### Debian 13

So far catpanel has only run on Arch Linux. On Debian 13, a few things come first:

1. **Node.js:** Debian ships Node.js 20. Install 22 or newer, for example from NodeSource.
2. **Steam:** Steam needs 32-bit packages and the contrib and non-free sections. Enable those sections in your apt sources, then:
   ```bash
   sudo dpkg --add-architecture i386
   sudo apt update
   sudo apt install steam-installer
   ```
   Start Steam once, log in, and install TF2.
3. **sudo:** if you set a root password when installing Debian, your user can't use sudo yet. Run `usermod -aG sudo <your user>` as root, then log in again.
4. **The shared Steam:** copy its backup from a machine that has it (see [The shared Steam](#the-shared-steam)) to `~/.local/state/catpanel/`.

Then `v2/bin/catpanel setup` installs the rest with apt-get. That's firejail, xvfb, iproute2, iptables, git, cmake, make and g++, and for cathook, libsdl2-dev, libboost-dev and libfreetype-dev. Setup also restores the shared Steam from the backup.

## Getting started

```bash
git clone https://github.com/RosneBurgerworks/pastedhook-botpanel.git
cd pastedhook-botpanel
v2/bin/catpanel setup
```

Setup works out everything it can by itself:

1. It asks only what it can't find out: the network (when no VPN is connected), how many bots you want, and a password for the web page (press Enter to have one made).
2. It lists every step that needs root, and runs them all after one yes, with one sudo password.
3. It builds the IPC server and cathook, and runs the checks.
4. It offers to start the bots.

It also adds a `catpanel` command to `~/.local/bin`. You can run setup again any time; it only does what is still missing.

After that, this starts the panel if it isn't running, starts the bots, and prints the web page's address (`http://127.0.0.1:7656` by default):

```bash
catpanel go
```

Typing just `catpanel` in a terminal opens a menu of the usual steps.

## Accounts

The accounts file has one Steam account per line, as `login:password`, and bot N uses line N. Setup makes the file private (mode 600), and `.gitignore` keeps every `accounts*.txt` out of git.

When the ban tracker confirms a ban, the bot moves to the same line of the next file: `accounts1.txt`, then `accounts2.txt`, and so on. `catpanel accounts` shows which file each bot uses, and lets you change it.

## Everyday commands

| command | what it does |
|---|---|
| `catpanel go [bots]` | start the panel and the bots |
| `catpanel status` | the panel and every bot: state, process IDs, RAM and CPU |
| `catpanel restart 1-8` | start or restart bots. A bot can be given as `b3` or `3`; several as a range `1-8`, a list `1,4,7`, or `all` |
| `catpanel terminate b3` | stop bots, given the same way |
| `catpanel bots 32` | set the number of bot slots |
| `catpanel reload` | restart the panel and keep the bots running, for example after an update |
| `catpanel stop` | stop the panel and every bot (`--keep-bots` leaves the bots running) |
| `catpanel update` | pull, build and install cathook, and sync the navmeshes |
| `catpanel logs b1` | a bot's log |
| `catpanel crash b1 latest` | a bot's latest crash report |
| `catpanel settings` | settings that apply while the panel runs (also on the web page) |
| `catpanel preflight` | read-only checks before a start |
| `catpanel dry-run` | one fake bot from start to finish, without Steam or TF2 |

`catpanel --help` lists every command and option.

## VPN

Every bot has its own network namespace, and all the bots send through one interface on this machine, called the uplink. Setup asks which network to use:

- **vpn (the default):** a bot starts only when a VPN interface is up, and each bot can send only through it. If the VPN drops, a kill switch refuses the bots' traffic instead of letting it out through your normal connection.
- **no-vpn:** the bots use your normal connection, so Steam and the game servers see this machine's IP address.
- **host:** no namespaces; the bots share this machine's network, without a kill switch.

These interface names count as a VPN by default: `nordlynx`, `nordtun`, `tun*` (OpenVPN), `wg*` (WireGuard, including Mullvad's `wg0-mullvad`), `tailscale0` and `proton0`. If your VPN uses another name, list it in `network.vpn_interfaces` in `~/.config/catpanel/config.json`, for example `"vpn_interfaces": ["wg*", "myvpn0"]`, then run `catpanel reload`.

- **WireGuard:** `wg-quick up wg0` works when the tunnel carries all traffic (`AllowedIPs = 0.0.0.0/0`).
- **Tailscale:** works only with an exit node (`tailscale up --exit-node=<node>`), and catpanel checks that one is in use.
- **NordVPN:** when the `nordvpn` command is installed, its status must say Connected.

All the bots share the one VPN, so they share one exit IP address.

## The shared Steam

The bots run Steam client build 1689034492 (the VGUI client) from `/opt/catbot-shared-steam`. Its `steam.cfg` stops it from updating itself. Valve's current client doesn't work for this, and catpanel can't download the old one, so back it up:

```bash
catpanel steam-seed backup
```

`catpanel steam-seed restore` puts it back, and setup does that by itself when the folder is missing.

Never put this folder on GitHub. It's Valve's software, and its `local.vdf` holds your Steam login cache.

## Configuration and files

- **Settings:** `~/.config/catpanel/config.json`. Every key is described in [v2/CONFIG.md](v2/CONFIG.md).
- **State:** logs, bot homes and crash reports are in `~/.local/state/catpanel`.
- **Bot settings:** cathook's bot settings come from `configs/bot.conf`. catpanel copies the file into cathook when it changes, and bots load it at their next start.
- **Secrets:** the web page password hash, the Discord webhook and the Steam Web API key are kept in files only you can read, and never written to logs.
- **The web page** listens only on `127.0.0.1`. To reach it from your network, set `web.bind` and `web.allowed_hosts`.
- **Root:** one small helper does the steps that need it: network namespaces, a few mounts (the steamapps folder, and the optional per-bot Steam overlays), and fixing ownership. Setup installs it, with a sudoers rule that allows only that helper (`v2/helper/catpanel-root`).

## Development

```bash
cd v2
node --test test/
```

The tests use fake Steam, firejail, Xvfb and TF2 programs (in `v2/test/fake`) and made-up accounts. For more:
- design: [v2/DESIGN.md](v2/DESIGN.md)
- history: [v2/HANDOFF.md](v2/HANDOFF.md)
- what came over from the old panel: [v2/PARITY.md](v2/PARITY.md)
- the move from it: [v2/CUTOVER.md](v2/CUTOVER.md)
