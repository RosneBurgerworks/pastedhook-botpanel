import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const UPLINK = /^[A-Za-z0-9._@:-]{1,15}$/;
const BOT = /^b([0-9]{1,3})$/;

export function validateBotId(id) {
    if (!Number.isSafeInteger(id) || id < 1 || id > 200)
        throw new Error(`invalid bot id ${JSON.stringify(id)} (1..200)`);
    return id;
}

export function validateBotName(name) {
    const match = BOT.exec(String(name));
    if (!match)
        throw new Error(`invalid bot name ${JSON.stringify(name)}`);
    validateBotId(Number.parseInt(match[1], 10));
    return name;
}

export function validateUplink(name) {
    if (name === null || name === undefined || name === '')
        return null;
    if (!UPLINK.test(name))
        throw new Error(`invalid interface name ${JSON.stringify(name)}`);
    return name;
}

export const VERBS = Object.freeze({
    'netns-up': ([id, uplink]) => [String(validateBotId(id)), ...(validateUplink(uplink) ? [uplink] : [])],
    'netns-down': ([id, uplink]) => [String(validateBotId(id)), ...(validateUplink(uplink) ? [uplink] : [])],
    'overlay-mount': ([bot]) => [validateBotName(bot)],
    'overlay-umount': ([bot]) => [validateBotName(bot)],
    'chown-home': ([bot]) => [validateBotName(bot)],
    'ipc-inject': ([bot]) => [validateBotName(bot)],
    'steamapps-mount': (args) => {
        if (args.some((arg) => arg !== undefined))
            throw new Error('steamapps-mount takes no arguments');
        return [];
    }
});

export function helperCommand({ sudo, helper }, verb, args) {
    const build = VERBS[verb];
    if (!build)
        throw new Error(`unknown root helper verb ${JSON.stringify(verb)}`);
    return [sudo, '-n', helper, verb, ...build(args)];
}

export function checkHelperFile(helper, { stat = fs.statSync, lstat = fs.lstatSync } = {}) {
    if (!path.isAbsolute(helper))
        throw new Error(`root helper path must be absolute: ${helper}`);
    if (lstat(helper).isSymbolicLink())
        throw new Error(`root helper ${helper} must not be a symlink`);
    let current = helper;
    while (true) {
        const status = stat(current);
        if (status.uid !== 0)
            throw new Error(`${current} must be owned by root before sudo may run the helper`);
        if (status.mode & 0o022)
            throw new Error(`${current} must not be group or world writable`);
        if (current === '/')
            break;
        current = path.dirname(current);
    }
}

export class RootCtl {
    constructor({ helper, sudo = 'sudo', mode = 'sudo', log = () => {}, spawnImpl = spawn, check = checkHelperFile }) {
        this.helper = helper;
        this.sudo = sudo;
        this.mode = mode;
        this.log = log;
        this.spawnImpl = spawnImpl;
        this.check = check;
        this.calls = [];
    }

    async invoke(verb, ...args) {
        const argv = helperCommand({ sudo: this.sudo, helper: this.helper }, verb, args);
        if (this.mode === 'record') {
            this.calls.push(argv);
            this.log('info', `root helper (recorded, not run): ${argv.slice(2).join(' ')}`);
            return { code: 0, stdout: '', stderr: '' };
        }
        if (this.mode !== 'sudo')
            throw new Error(`root helper is disabled; ${verb} needs it`);
        this.check(this.helper);
        const result = await new Promise((resolve, reject) => {
            const child = this.spawnImpl(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (chunk) => { stdout += chunk; });
            child.stderr.on('data', (chunk) => { stderr += chunk; });
            child.on('error', reject);
            child.on('close', (code) => resolve({ code, stdout, stderr }));
        });
        this.log(result.code === 0 ? 'info' : 'error', `root helper ${argv.slice(3).join(' ')} exited ${result.code}`, { stderr: result.stderr.trim() });
        if (result.code !== 0)
            throw new Error(`root helper ${verb} failed (${result.code}): ${result.stderr.trim() || 'no output'}`);
        return result;
    }

    netnsUp(id, uplink) {
        return this.invoke('netns-up', id, uplink);
    }

    netnsDown(id, uplink) {
        return this.invoke('netns-down', id, uplink);
    }

    overlayMount(bot) {
        return this.invoke('overlay-mount', bot);
    }

    overlayUmount(bot) {
        return this.invoke('overlay-umount', bot);
    }

    chownHome(bot) {
        return this.invoke('chown-home', bot);
    }

    ipcInject(bot) {
        return this.invoke('ipc-inject', bot);
    }

    steamappsMount() {
        return this.invoke('steamapps-mount');
    }
}
