import fs from 'node:fs';
import util from 'node:util';

const secrets = new WeakMap();

export class Account {
    constructor(login, password, index) {
        this.login = login;
        this.index = index;
        secrets.set(this, password);
        Object.freeze(this);
    }

    password() {
        return secrets.get(this);
    }

    toJSON() {
        return { login: this.login, index: this.index };
    }

    [util.inspect.custom]() {
        return `Account(${this.login} #${this.index})`;
    }
}

export function parseAccounts(text) {
    const accounts = [];
    for (const raw of String(text).split(/\r\n|\r|\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#'))
            continue;
        const separator = line.indexOf(':');
        if (separator <= 0)
            continue;
        accounts.push(new Account(line.slice(0, separator), line.slice(separator + 1), accounts.length + 1));
    }
    return accounts;
}

export function readAccounts(file) {
    return parseAccounts(fs.readFileSync(file, 'utf8'));
}

export function accountForBot(accounts, botId) {
    return accounts[botId - 1] || null;
}
