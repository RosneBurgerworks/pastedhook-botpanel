import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { redact, createLogger, RotatingFile, formatRecord } from '../lib/log.js';
import { parseAccounts, accountForBot } from '../lib/accounts.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'catpanel-log-'));

test('redact hides secret-looking keys at any depth', () => {
    const out = redact({ login: 'x', password: 'p1', nested: { api_token: 't', list: [{ secret: 's', ok: 1 }] }, CATPANEL_STEAM_PASSWORD: 'p2' });
    assert.deepEqual(out, { login: 'x', password: '[redacted]', nested: { api_token: '[redacted]', list: [{ secret: '[redacted]', ok: 1 }] }, CATPANEL_STEAM_PASSWORD: '[redacted]' });
});

test('structured logger writes JSON lines with bot field and redaction, debug only when enabled', () => {
    const dir = tmp();
    const echoed = [];
    const logger = createLogger({ dir, name: 'b9', fields: { bot: 'b9' }, echo: (record) => echoed.push(record) });
    logger.info('state idle -> preparing', { attempt: 1, password: 'made-up' });
    logger.debug('hidden');
    logger.close();
    const lines = fs.readFileSync(path.join(dir, 'b9.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].bot, 'b9');
    assert.equal(lines[0].password, '[redacted]');
    assert.equal(echoed.length, 1);
    assert.match(formatRecord(lines[0]), /info  b9 state idle -> preparing/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('rotating file keeps the configured number of generations and never truncates in place', () => {
    const dir = tmp();
    const file = new RotatingFile(path.join(dir, 'x.log'), { maxBytes: 100, keep: 2 });
    for (let index = 0; index < 20; ++index)
        file.write(`line ${String(index).padStart(2, '0')} ${'.'.repeat(30)}\n`);
    file.close();
    const names = fs.readdirSync(dir).sort();
    assert.deepEqual(names, ['x.log', 'x.log.1', 'x.log.2']);
    assert.match(fs.readFileSync(path.join(dir, 'x.log'), 'utf8'), /line 19/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('accounts: login:password per line, # comments, logins and passwords never serialised', () => {
    const accounts = parseAccounts('# comment\n\nfirst_user:pa:ss:word\n  second_user:x  \nbroken line\n:nologin\n');
    assert.deepEqual(accounts.map((account) => account.login), ['first_user', 'second_user']);
    assert.equal(accounts[0].password(), 'pa:ss:word');
    assert.equal(accountForBot(accounts, 2).login, 'second_user');
    assert.equal(accountForBot(accounts, 3), null);
    assert.equal(JSON.stringify(accounts[0]), '{"index":1}', 'neither the password nor the login is serialised');
    assert.equal(util.inspect(accounts[0]), 'Account(#1)');
    assert.ok(!JSON.stringify(redact({ account: accounts[0] })).includes('pa:ss'));
});
