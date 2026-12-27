import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const DEFAULT_VPN_INTERFACES = Object.freeze(['nordlynx', 'nordtun', 'tun*', 'wg*', 'tailscale0', 'proton0']);

export function vpnPattern(patterns = DEFAULT_VPN_INTERFACES) {
    return new RegExp(`^(?:${patterns.map((item) => item.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')).join('|')})$`);
}

export function isVpnInterface(name, patterns = DEFAULT_VPN_INTERFACES) {
    return vpnPattern(patterns).test(name);
}

export function vpnKinds(patterns = DEFAULT_VPN_INTERFACES) {
    return patterns.length > 1 ? `${patterns.slice(0, -1).join(', ')} or ${patterns.at(-1)}` : patterns.join('');
}

export const VPN_INTERFACE = vpnPattern();
export const VPN_KINDS = vpnKinds();
const IFF_UP = 0x1;
const RTF_UP = 0x1;

function readText(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return '';
    }
}

export function interfaceFlags(name, sysfsDir) {
    const text = readText(path.join(sysfsDir, name, 'flags')).trim();
    if (!/^0x[0-9a-f]+$/i.test(text))
        return null;
    return Number.parseInt(text, 16);
}

export function interfaceUp(name, sysfsDir) {
    return ((interfaceFlags(name, sysfsDir) ?? 0) & IFF_UP) === IFF_UP;
}

export function listInterfaces(sysfsDir) {
    try {
        return fs.readdirSync(sysfsDir).sort();
    } catch {
        return [];
    }
}

export function vpnCandidates(names, patterns = DEFAULT_VPN_INTERFACES) {
    const rank = (name) => (name === 'nordlynx' ? 0 : name === 'nordtun' ? 1 : 2);
    const pattern = vpnPattern(patterns);
    return names.filter((name) => pattern.test(name)).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function tailscaleExitNode(status) {
    if (!status || typeof status !== 'object')
        return { ok: false, problem: 'tailscale status --json did not answer' };
    if (status.BackendState && status.BackendState !== 'Running')
        return { ok: false, problem: `Tailscale is ${status.BackendState}, not Running` };
    if (!status.ExitNodeStatus)
        return { ok: false, problem: 'Tailscale uses no exit node, so the bots would reach only the tailnet; start it with tailscale up --exit-node=<node>' };
    if (status.ExitNodeStatus.Online === false)
        return { ok: false, problem: 'the Tailscale exit node is offline' };
    return { ok: true };
}

export function runTailscaleStatus(cli, timeoutMs = 5000) {
    return new Promise((resolve) => {
        execFile(cli, ['status', '--json'], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
            try {
                resolve(JSON.parse(stdout));
            } catch {
                resolve(null);
            }
        });
    });
}

export function defaultRouteInterface(text) {
    let best = null;
    for (const line of text.split('\n').slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 8)
            continue;
        const [iface, destination, , flags, , , metric, mask] = fields;
        if (destination !== '00000000' || mask !== '00000000' || (Number.parseInt(flags, 16) & RTF_UP) !== RTF_UP)
            continue;
        const value = Number.parseInt(metric, 10);
        if (!best || value < best.metric)
            best = { iface, metric: value };
    }
    return best?.iface ?? null;
}

function isExecutableFile(file) {
    try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
}

export function findExecutable(name, envPath = process.env.PATH ?? '') {
    if (!name)
        return null;
    if (name.includes('/'))
        return isExecutableFile(name) ? name : null;
    for (const dir of envPath.split(':')) {
        if (!dir)
            continue;
        const full = path.join(dir, name);
        if (isExecutableFile(full))
            return full;
    }
    return null;
}

export function nordvpnConnected(text) {
    return String(text).split(/[\r\n]+/).some((line) => line.trim() === 'Status: Connected');
}

export function runStatus(cli, timeoutMs = 5000) {
    return new Promise((resolve) => {
        execFile(cli, ['status'], { encoding: 'utf8', timeout: timeoutMs }, (error, stdout, stderr) => {
            resolve(`${stdout ?? ''}\n${stderr ?? ''}${error && !stdout ? `\n${error.message}` : ''}`);
        });
    });
}

export async function resolveUplink(network, { envPath, run = runStatus, tailscale = runTailscaleStatus } = {}) {
    const sysfs = network.sysfs_dir;
    const exists = (name) => interfaceFlags(name, sysfs) !== null;
    if (!network.require_vpn) {
        const uplink = network.uplink ?? defaultRouteInterface(readText(network.route_file));
        if (!uplink)
            return { ok: false, problem: 'no default route; set network.uplink to the interface the bots should use' };
        if (!exists(uplink))
            return { ok: false, problem: `interface ${uplink} does not exist` };
        return {
            ok: true,
            uplink,
            vpn: false,
            warning: `network.require_vpn is false: bot traffic leaves through ${uplink} with this host's own IP address, which Steam and every game server the bots join can see`
        };
    }
    const patterns = network.vpn_interfaces ?? DEFAULT_VPN_INTERFACES;
    let uplink = network.uplink;
    if (uplink) {
        if (!isVpnInterface(uplink, patterns))
            return { ok: false, problem: `network.uplink ${uplink} is not a VPN interface (${vpnKinds(patterns)}; network.vpn_interfaces); add it there, or set network.require_vpn false to use it anyway` };
        if (!exists(uplink))
            return { ok: false, problem: `VPN interface ${uplink} does not exist` };
    } else {
        uplink = vpnCandidates(listInterfaces(sysfs), patterns).find((name) => interfaceUp(name, sysfs)) ?? null;
        if (!uplink)
            return { ok: false, problem: `no VPN interface (${vpnKinds(patterns)}) is up; bring the VPN up, or set network.require_vpn false to start without it` };
    }
    if (!interfaceUp(uplink, sysfs))
        return { ok: false, problem: `VPN interface ${uplink} is not up` };
    let nordvpn = false;
    if (/^nord(lynx|tun)$/.test(uplink)) {
        const cli = findExecutable(network.nordvpn, envPath);
        nordvpn = Boolean(cli);
        if (cli && !nordvpnConnected(await run(cli)))
            return { ok: false, problem: `${cli} status does not report "Status: Connected"; connect the VPN, or set network.require_vpn false to start without it` };
    }
    if (/^tailscale/.test(uplink)) {
        const cli = findExecutable(network.tailscale ?? 'tailscale', envPath);
        if (!cli)
            return { ok: false, problem: `${uplink} is up, but there is no tailscale command to check that an exit node is in use` };
        const exit = tailscaleExitNode(await tailscale(cli));
        if (!exit.ok)
            return { ok: false, problem: exit.problem };
    }
    return { ok: true, uplink, vpn: true, nordvpn };
}
