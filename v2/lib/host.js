import fs from 'node:fs';
import path from 'node:path';
import { findExecutable } from './network.js';

export const SYSTEM_DIRS = Object.freeze(['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']);
export const SYSCTL_FILE = '/etc/sysctl.d/99-catpanel.conf';
export const FIREJAIL_CONFIG = '/etc/firejail/firejail.config';

export const TOOLS = Object.freeze([
    { tool: 'firejail', why: 'the bot jails', commands: (config) => [config.jail.firejail] },
    { tool: 'Xvfb', why: 'the bot displays', commands: (config) => [config.display.xvfb] },
    { tool: 'ip', why: 'the bot network namespaces', commands: () => ['ip'], when: (config) => config.network.isolate },
    { tool: 'iptables', why: 'NAT for the bot network namespaces', commands: () => ['iptables'], when: (config) => config.network.isolate },
    { tool: 'git', why: 'catpanel update', commands: () => ['git'] },
    { tool: 'cmake', why: 'building cathook', commands: () => ['cmake'] },
    { tool: 'make', why: 'building catpanel-ipcd and cathook', commands: () => ['make'] },
    { tool: 'c++', why: 'building catpanel-ipcd (C++20) and cathook', commands: () => ['c++', 'g++', 'clang++'] }
]);

export const BUILD_HEADERS = Object.freeze([
    { tool: 'SDL2', why: 'building cathook', files: ['SDL2/SDL.h'] },
    { tool: 'Boost', why: 'building cathook', files: ['boost/version.hpp'] },
    { tool: 'Freetype', why: 'building cathook', files: ['freetype2/ft2build.h'] }
]);
export const INCLUDE_DIRS = Object.freeze(['/usr/include', '/usr/local/include']);

export function missingHeaders(includeDirs = INCLUDE_DIRS) {
    return BUILD_HEADERS.filter((item) => !item.files.some((file) => includeDirs.some((dir) => fs.existsSync(path.join(dir, file)))));
}

export const PACKAGE_MANAGERS = Object.freeze([
    { name: 'pacman', command: 'pacman', install: ['pacman', '-S', '--needed', '--noconfirm'], hint: 'if pacman cannot find a package, run sudo pacman -Syu first', packages: { firejail: 'firejail', Xvfb: 'xorg-server-xvfb', ip: 'iproute2', iptables: 'iptables', git: 'git', cmake: 'cmake', make: 'make', 'c++': 'gcc', SDL2: 'sdl2', Boost: 'boost', Freetype: 'freetype2' } },
    { name: 'apt', command: 'apt-get', refresh: ['apt-get', 'update'], install: ['apt-get', 'install', '-y', '--no-install-recommends'], packages: { firejail: 'firejail', Xvfb: 'xvfb', ip: 'iproute2', iptables: 'iptables', git: 'git', cmake: 'cmake', make: 'make', 'c++': 'g++', SDL2: 'libsdl2-dev', Boost: 'libboost-dev', Freetype: 'libfreetype-dev' } },
    { name: 'dnf', command: 'dnf', install: ['dnf', '-y', 'install'], packages: { firejail: 'firejail', Xvfb: 'xorg-x11-server-Xvfb', ip: 'iproute', iptables: 'iptables', git: 'git', cmake: 'cmake', make: 'make', 'c++': 'gcc-c++', SDL2: 'SDL2-devel', Boost: 'boost-devel', Freetype: 'freetype-devel' } },
    { name: 'zypper', command: 'zypper', install: ['zypper', '--non-interactive', 'install', '--no-recommends'], packages: { firejail: 'firejail', Xvfb: 'xorg-x11-server-Xvfb', ip: 'iproute2', iptables: 'iptables', git: 'git', cmake: 'cmake', make: 'make', 'c++': 'gcc-c++', SDL2: 'libSDL2-devel', Boost: 'boost-devel', Freetype: 'freetype2-devel' } },
    { name: 'apk', command: 'apk', install: ['apk', 'add', '--no-cache'], packages: { firejail: 'firejail', Xvfb: 'xvfb', ip: 'iproute2', iptables: 'iptables', git: 'git', cmake: 'cmake', make: 'make', 'c++': 'g++', SDL2: 'sdl2-dev', Boost: 'boost-dev', Freetype: 'freetype-dev' } },
    { name: 'xbps', command: 'xbps-install', install: ['xbps-install', '-Sy'], packages: { firejail: 'firejail', Xvfb: 'xorg-server-xvfb', ip: 'iproute2', iptables: 'iptables', git: 'git', cmake: 'cmake', make: 'make', 'c++': 'gcc', SDL2: 'SDL2-devel', Boost: 'boost-devel', Freetype: 'freetype-devel' } }
]);

export const KERNEL_SETTINGS = Object.freeze([
    { key: 'kernel.unprivileged_userns_clone', want: 1, exact: true, why: 'Steam\'s pressure-vessel runtime makes user namespaces inside the jails' },
    { key: 'kernel.apparmor_restrict_unprivileged_userns', want: 0, exact: true, why: 'the same, where AppArmor restricts them (Ubuntu 23.10 and later)' },
    { key: 'fs.inotify.max_user_instances', want: 8192, exact: false, why: 'many Steam clients at once' },
    { key: 'fs.inotify.max_user_watches', want: 524288, exact: false, why: 'many Steam clients at once' },
    { key: 'fs.inotify.max_queued_events', want: 65536, exact: false, why: 'many Steam clients at once' }
]);

function searchPath(envPath, systemDirs) {
    const dirs = String(envPath ?? '').split(':').filter(Boolean);
    return [...dirs, ...systemDirs.filter((dir) => !dirs.includes(dir))].join(':');
}

export function missingTools(config, envPath = process.env.PATH ?? '', systemDirs = SYSTEM_DIRS) {
    const where = searchPath(envPath, systemDirs);
    return TOOLS.filter((item) => (item.when ? item.when(config) : true) && !item.commands(config).some((command) => findExecutable(command, where)));
}

export function packageManager(envPath = process.env.PATH ?? '', systemDirs = SYSTEM_DIRS) {
    const where = searchPath(envPath, systemDirs);
    return PACKAGE_MANAGERS.find((manager) => findExecutable(manager.command, where)) ?? null;
}

export function packageSteps(manager, missing, sudo) {
    if (!manager || !missing.length)
        return [];
    const packages = [...new Set(missing.map((item) => manager.packages[item.tool]).filter(Boolean))];
    return [...(manager.refresh ? [[sudo, ...manager.refresh]] : []), [sudo, ...manager.install, ...packages]];
}

export function kernelProblems(procDir = '/proc') {
    const problems = [];
    for (const setting of KERNEL_SETTINGS) {
        let raw;
        try {
            raw = fs.readFileSync(path.join(procDir, 'sys', ...setting.key.split('.')), 'utf8').trim();
        } catch {
            continue;
        }
        const value = Number.parseInt(raw, 10);
        if (!Number.isFinite(value) || (setting.exact ? value !== setting.want : value < setting.want))
            problems.push({ ...setting, value: Number.isFinite(value) ? value : raw });
    }
    return problems;
}

export function sysctlBody(problems) {
    return ['# Written by catpanel setup for the bots: user namespaces for Steam\'s runtime in the jails, inotify limits for many Steam clients.', ...problems.map((problem) => `${problem.key} = ${problem.want}`), ''].join('\n');
}

export function sysctlSteps(sudo, file) {
    return [[sudo, 'install', '-m', '0644', file, SYSCTL_FILE], [sudo, 'sysctl', '-q', '-p', SYSCTL_FILE]];
}

const RESTRICTED = /^\s*restricted-network\s+yes\b/;
const NETWORK_OFF = /^\s*network\s+no\b/;

export function firejailConfigProblems(text, { isolate = true } = {}) {
    if (!isolate)
        return [];
    const lines = String(text).split('\n');
    const problems = [];
    if (lines.some((line) => NETWORK_OFF.test(line)))
        problems.push({ fatal: true, text: 'network no turns off the networking that --netns needs' });
    if (lines.some((line) => RESTRICTED.test(line)))
        problems.push({ fatal: false, text: 'restricted-network yes keeps network options for root (the old ./start commented it out)' });
    return problems;
}

export function fixedFirejailConfig(text) {
    return String(text).split('\n').map((line) => {
        if (RESTRICTED.test(line))
            return `# ${line.trim()}    # commented out by catpanel setup`;
        if (NETWORK_OFF.test(line))
            return 'network yes';
        return line;
    }).join('\n');
}

export function firejailSteps(sudo, file, target = FIREJAIL_CONFIG) {
    return [[sudo, 'cp', '-n', target, `${target}.catpanel.bak`], [sudo, 'install', '-m', '0644', file, target]];
}

export function procHidepid(mounts) {
    const line = String(mounts).split('\n').find((entry) => /^\S+ \/proc proc /.test(entry));
    if (!line)
        return null;
    const option = line.split(' ')[3].split(',').find((entry) => entry.startsWith('hidepid='));
    return option ? option.slice(8) : 'off';
}

export function hidepidHides(value) {
    return ['2', 'invisible', '1', 'noaccess'].includes(String(value));
}
