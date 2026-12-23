import os from 'node:os';
import path from 'node:path';

export function expandHome(value, home = os.homedir()) {
    if (value === '~')
        return home;
    if (typeof value === 'string' && value.startsWith('~/'))
        return path.join(home, value.slice(2));
    return value;
}

export function botName(botId) {
    return `b${botId}`;
}

export function botIdFromName(name) {
    const match = /^b([0-9]{1,3})$/.exec(String(name));
    if (!match)
        return null;
    const id = Number.parseInt(match[1], 10);
    return id >= 1 && id <= 200 ? id : null;
}

export function botHome(config, botId) {
    return path.join(config.paths.instances_dir, botName(botId));
}
