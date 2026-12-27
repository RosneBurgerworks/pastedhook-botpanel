import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultRouteInterface, findExecutable, nordvpnConnected, resolveUplink, tailscaleExitNode, vpnCandidates } from '../lib/network.js';

const ROUTE_HEADER = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT';
const route = (...rows) => [ROUTE_HEADER, ...rows.map((row) => row.join('\t'))].join('\n') + '\n';

function world({ interfaces = {}, routes = [] } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-net-'));
    const sysfs = path.join(dir, 'net');
    for (const [name, flags] of Object.entries(interfaces)) {
        fs.mkdirSync(path.join(sysfs, name), { recursive: true });
        fs.writeFileSync(path.join(sysfs, name, 'flags'), `${flags}\n`);
    }
    fs.mkdirSync(sysfs, { recursive: true });
    const routeFile = path.join(dir, 'route');
    fs.writeFileSync(routeFile, route(...routes));
    const network = (extra = {}) => ({ require_vpn: true, uplink: null, nordvpn: path.join(dir, 'no-nordvpn'), sysfs_dir: sysfs, route_file: routeFile, ...extra });
    return { dir, network, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const DEFAULT_VIA = (iface, metric = 100) => [iface, '00000000', '0102A8C0', '0003', '0', '0', String(metric), '00000000', '0', '0', '0'];
const LAN = ['eno1', '0002A8C0', '00000000', '0001', '0', '0', '100', '00FFFFFF', '0', '0', '0'];

test('the default-route interface comes from the main table: up default routes only, lowest metric first', () => {
    assert.equal(defaultRouteInterface(route(LAN, DEFAULT_VIA('wlan0', 600), DEFAULT_VIA('eno1', 100))), 'eno1');
    assert.equal(defaultRouteInterface(route(LAN)), null);
    assert.equal(defaultRouteInterface(route(['eno1', '00000000', '0102A8C0', '0002', '0', '0', '100', '00000000', '0', '0', '0'])), null, 'a route without RTF_UP does not count');
    assert.equal(defaultRouteInterface(''), null);
});

test('VPN candidates keep the old start order: nordlynx, nordtun, then tun* and wg* by name', () => {
    assert.deepEqual(vpnCandidates(['eno1', 'wg0', 'tun1', 'lo', 'nordtun', 'nordlynx', 'docker0']), ['nordlynx', 'nordtun', 'tun1', 'wg0']);
});

test('nordvpn status counts only an exact Status: Connected line, spinner junk aside', () => {
    assert.equal(nordvpnConnected('\r-\r  \r\rStatus: Connected\nHostname: x\n'), true);
    assert.equal(nordvpnConnected('Status: Disconnected\n'), false);
    assert.equal(nordvpnConnected('Status: Connecting\n'), false);
    assert.equal(nordvpnConnected(''), false);
});

test('findExecutable looks on PATH unless the name has a slash', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-which-'));
    const tool = path.join(dir, 'tool');
    fs.writeFileSync(tool, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'plain'), 'not executable\n', { mode: 0o644 });
    assert.equal(findExecutable('tool', `/nonexistent:${dir}`), tool);
    assert.equal(findExecutable('plain', dir), null);
    assert.equal(findExecutable(tool, ''), tool);
    assert.equal(findExecutable(path.join(dir, 'missing'), dir), null);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('require_vpn false: the default-route interface with a warning about the host IP, or a clear failure', async () => {
    const net = world({ interfaces: { lo: '0x9', eno1: '0x1003' }, routes: [LAN, DEFAULT_VIA('eno1')] });
    const plain = await resolveUplink(net.network({ require_vpn: false }));
    assert.equal(plain.ok, true);
    assert.equal(plain.uplink, 'eno1');
    assert.equal(plain.vpn, false);
    assert.match(plain.warning, /eno1 with this host's own IP address/);
    assert.equal((await resolveUplink(net.network({ require_vpn: false, uplink: 'lo' }))).uplink, 'lo', 'network.uplink wins');
    assert.match((await resolveUplink(net.network({ require_vpn: false, uplink: 'eth9' }))).problem, /interface eth9 does not exist/);
    net.cleanup();
    const noRoute = world({ interfaces: { eno1: '0x1003' }, routes: [LAN] });
    assert.match((await resolveUplink(noRoute.network({ require_vpn: false }))).problem, /no default route/);
    noRoute.cleanup();
});

test('require_vpn: an up VPN interface is the uplink; down, missing or non-VPN interfaces refuse', async () => {
    const net = world({ interfaces: { eno1: '0x1003', wg0: '0x1091', tun0: '0x1090', nordlynx: '0x1091' }, routes: [DEFAULT_VIA('eno1')] });
    const found = await resolveUplink(net.network());
    assert.deepEqual(found, { ok: true, uplink: 'nordlynx', vpn: true, nordvpn: false });
    assert.equal((await resolveUplink(net.network({ uplink: 'wg0' }))).uplink, 'wg0');
    assert.match((await resolveUplink(net.network({ uplink: 'tun0' }))).problem, /tun0 is not up/);
    assert.match((await resolveUplink(net.network({ uplink: 'wg7' }))).problem, /wg7 does not exist/);
    assert.match((await resolveUplink(net.network({ uplink: 'eno1' }))).problem, /eno1 is not a VPN interface/);
    net.cleanup();
    const down = world({ interfaces: { eno1: '0x1003', tun0: '0x1090' }, routes: [DEFAULT_VIA('eno1')] });
    assert.match((await resolveUplink(down.network())).problem, /no VPN interface \(nordlynx, nordtun, tun\*, wg\*, tailscale0 or proton0\) is up/);
    down.cleanup();
});

test('require_vpn with the NordVPN CLI present: it must say Connected, and the interface must still be up', async () => {
    const net = world({ interfaces: { eno1: '0x1003', nordlynx: '0x1091' }, routes: [DEFAULT_VIA('eno1')] });
    const cli = path.join(net.dir, 'nordvpn');
    fs.writeFileSync(cli, '#!/bin/sh\necho "Status: Disconnected"\n', { mode: 0o755 });
    const asked = [];
    const disconnected = await resolveUplink(net.network({ nordvpn: cli }));
    assert.equal(disconnected.ok, false);
    assert.match(disconnected.problem, /status does not report "Status: Connected"/);
    const connected = await resolveUplink(net.network({ nordvpn: cli }), { run: async (file) => { asked.push(file); return 'Status: Connected\n'; } });
    assert.deepEqual(asked, [cli]);
    assert.deepEqual(connected, { ok: true, uplink: 'nordlynx', vpn: true, nordvpn: true });
    fs.writeFileSync(path.join(net.network().sysfs_dir, 'nordlynx', 'flags'), '0x1090\n');
    assert.match((await resolveUplink(net.network({ nordvpn: cli }), { run: async () => 'Status: Connected' })).problem, /no VPN interface .* is up/);
    net.cleanup();
});

test('VPN names come from network.vpn_interfaces; the NordVPN check applies to its own interfaces only; Tailscale needs an exit node', async () => {
    const net = world({ interfaces: { eno1: '0x1003', wg0: '0x1091', myvpn3: '0x1091' }, routes: [DEFAULT_VIA('eno1')] });
    const nord = path.join(net.dir, 'nordvpn');
    fs.writeFileSync(nord, '#!/bin/sh\necho "Status: Disconnected"\n', { mode: 0o755 });
    assert.deepEqual(await resolveUplink(net.network({ nordvpn: nord })), { ok: true, uplink: 'wg0', vpn: true, nordvpn: false }, 'a disconnected NordVPN does not block a WireGuard uplink');
    assert.match((await resolveUplink(net.network({ uplink: 'myvpn3' }))).problem, /myvpn3 is not a VPN interface .*network\.vpn_interfaces/);
    assert.equal((await resolveUplink(net.network({ uplink: 'myvpn3', vpn_interfaces: ['myvpn*'] }))).uplink, 'myvpn3');
    assert.deepEqual(vpnCandidates(['eno1', 'wg0', 'myvpn3', 'nordlynx'], ['myvpn*', 'wg*', 'nordlynx']), ['nordlynx', 'myvpn3', 'wg0']);
    net.cleanup();

    const tail = world({ interfaces: { eno1: '0x1003', tailscale0: '0x1091' }, routes: [DEFAULT_VIA('eno1')] });
    const cli = path.join(tail.dir, 'tailscale');
    fs.writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 });
    const without = await resolveUplink(tail.network({ tailscale: cli }), { tailscale: async () => ({ BackendState: 'Running' }) });
    assert.match(without.problem, /uses no exit node.*tailscale up --exit-node/);
    const asked = [];
    const withExit = await resolveUplink(tail.network({ tailscale: cli }), { tailscale: async (file) => { asked.push(file); return { BackendState: 'Running', ExitNodeStatus: { ID: 'n1', Online: true } }; } });
    assert.deepEqual(withExit, { ok: true, uplink: 'tailscale0', vpn: true, nordvpn: false });
    assert.deepEqual(asked, [cli]);
    assert.match((await resolveUplink(tail.network({ tailscale: path.join(tail.dir, 'missing') }))).problem, /no tailscale command/);
    assert.match(tailscaleExitNode({ BackendState: 'Stopped' }).problem, /Stopped, not Running/);
    assert.match(tailscaleExitNode({ BackendState: 'Running', ExitNodeStatus: { Online: false } }).problem, /exit node is offline/);
    assert.match(tailscaleExitNode(null).problem, /did not answer/);
    tail.cleanup();
});
