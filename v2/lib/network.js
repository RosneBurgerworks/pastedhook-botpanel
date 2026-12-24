import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const VPN_INTERFACE = /^(nordlynx|nordtun|tun.*|wg.*)$/;
export const VPN_KINDS = 'nordlynx, nordtun, tun* or wg*';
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

export function vpnCandidates(names) {
    const rank = (name) => (name === 'nordlynx' ? 0 : name === 'nordtun' ? 1 : 2);
    return names.filter((name) => VPN_INTERFACE.test(name)).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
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

export async function resolveUplink(network, { envPath, run = runStatus } = {}) {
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
    const cli = findExecutable(network.nordvpn, envPath);
    if (cli && !nordvpnConnected(await run(cli)))
        return { ok: false, problem: `${cli} status does not report "Status: Connected"; connect the VPN, or set network.require_vpn false to start without it` };
    let uplink = network.uplink;
    if (uplink) {
        if (!VPN_INTERFACE.test(uplink))
            return { ok: false, problem: `network.uplink ${uplink} is not a VPN interface (${VPN_KINDS}); set network.require_vpn false to use it anyway` };
        if (!exists(uplink))
            return { ok: false, problem: `VPN interface ${uplink} does not exist` };
    } else {
        uplink = vpnCandidates(listInterfaces(sysfs)).find((name) => interfaceUp(name, sysfs)) ?? null;
        if (!uplink)
            return { ok: false, problem: `no VPN interface (${VPN_KINDS}) is up; bring the VPN up, or set network.require_vpn false to start without it` };
    }
    if (!interfaceUp(uplink, sysfs))
        return { ok: false, problem: `VPN interface ${uplink} is not up` };
    return { ok: true, uplink, vpn: true, nordvpn: Boolean(cli) };
}
