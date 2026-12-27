import { CONFIRM_EXEC_ALL, CONFIRM_RESTART_ALL, CONFIRM_STOP_ALL } from './view.js';

let csrf = null;

export class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

async function call(method, path, body) {
    const headers = { accept: 'application/json' };
    if (body !== undefined)
        headers['content-type'] = 'application/json';
    if (method !== 'GET' && csrf)
        headers['x-csrf-token'] = csrf;
    const response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', cache: 'no-store' });
    let data = null;
    try {
        data = await response.json();
    } catch {
    }
    if (!response.ok)
        throw new ApiError(response.status, data?.error ?? `HTTP ${response.status}`);
    return data;
}

const bot = (name) => encodeURIComponent(name);

export async function session() {
    const data = await call('GET', '/api/session');
    csrf = data.csrf;
    return data;
}

export async function login(password) {
    const data = await call('POST', '/api/login', { password });
    csrf = data.csrf;
    return data;
}

export async function logout() {
    try {
        await call('POST', '/api/logout', {});
    } finally {
        csrf = null;
    }
}

export const getState = () => call('GET', '/api/state');
export const getLog = (name, lines = 200) => call('GET', `/api/bot/${bot(name)}/log?lines=${lines}`);
export const getCrashes = (name) => call('GET', `/api/bot/${bot(name)}/crashes`);
export const getCrash = (name, id) => call('GET', `/api/bot/${bot(name)}/crashes/${encodeURIComponent(id)}`);
export const startBot = (name) => call('POST', `/api/bot/${bot(name)}/restart`, {});
export const stopBot = (name) => call('POST', `/api/bot/${bot(name)}/terminate`, {});
export const stopAll = () => call('POST', '/api/bots/stop_all', { confirm: CONFIRM_STOP_ALL });
export const startBots = (bots) => call('POST', '/api/bots/start', { bots });
export const restartBots = (bots) => call('POST', '/api/bots/restart', { bots, confirm: CONFIRM_RESTART_ALL });
export const setBotCount = (count) => call('POST', '/api/bots/count', { count });
export const getSettings = () => call('GET', '/api/settings');
export const getExtras = () => call('GET', '/api/extras');
export const saveDiscord = (url) => call('POST', '/api/extras/discord', { url });
export const clearDiscord = () => call('POST', '/api/extras/discord/clear', {});
export const saveSteamKey = (key) => call('POST', '/api/extras/steam-key', { key });
export const clearSteamKey = () => call('POST', '/api/extras/steam-key/clear', {});
export const setGeneration = (name, generation) => call('POST', `/api/bot/${bot(name)}/generation`, { generation });
export const saveSettings = (settings) => call('POST', '/api/settings', { settings });
export const exec = (name, cmd) => call('POST', '/api/ipc/exec', { bot: name, cmd });
export const execAll = (cmd) => call('POST', '/api/ipc/exec_all', { cmd, confirm: CONFIRM_EXEC_ALL });
