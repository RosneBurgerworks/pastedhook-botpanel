import * as api from './api.js';
import { CONFIRM_EXEC_ALL, CONFIRM_RESTART_ALL, CONFIRM_STOP_ALL, botRows, changedSettings, confirmed, crashText, logLine, parseBotSelection, selectionText, settingInputValue, settingText, summaryText } from './view.js';

const $ = (id) => document.getElementById(id);
let state = null;
let events = null;
let pollTimer = null;
let logTimer = null;
let selected = null;
let settings = null;

function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (key === 'class')
            node.className = value;
        else if (key === 'text')
            node.textContent = value;
        else if (key.startsWith('on'))
            node.addEventListener(key.slice(2), value);
        else if (value === true)
            node.setAttribute(key, '');
        else if (value !== false && value !== null && value !== undefined)
            node.setAttribute(key, String(value));
    }
    for (const child of children)
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return node;
}

function say(text, kind = 'info') {
    const node = $('status');
    node.textContent = text;
    node.className = kind;
}

async function guarded(action, done) {
    try {
        const result = await action();
        if (done)
            say(done);
        return result;
    } catch (error) {
        if (error.status === 401) {
            showLogin('Your session ended. Log in again.');
            return null;
        }
        say(error.message, 'error');
        return null;
    }
}

const rowNodes = new Map();
const COLUMNS = 21;

function setText(node, text) {
    if (node.textContent !== text)
        node.textContent = text;
}

function ensureRow(name) {
    let entry = rowNodes.get(name);
    if (entry)
        return entry;
    const cells = Array.from({ length: COLUMNS }, () => el('td'));
    cells[0].className = 'bot';
    cells[3].className = 'reason';
    const buttons = {
        start: el('button', { type: 'button', text: 'Start', onclick: () => guarded(() => api.startBot(name), `${name}: start requested`) }),
        restart: el('button', { type: 'button', text: 'Restart', onclick: () => guarded(() => api.startBot(name), `${name}: restart requested`) }),
        stop: el('button', { type: 'button', text: 'Stop', onclick: () => guarded(() => api.stopBot(name), `${name}: stop requested`) }),
        details: el('button', { type: 'button', text: 'Details', onclick: () => openDetail(name) })
    };
    const tr = el('tr', { 'data-bot': name }, ...cells, el('td', { class: 'actions' }, buttons.start, buttons.restart, buttons.stop, buttons.details));
    entry = { tr, cells, buttons };
    rowNodes.set(name, entry);
    return entry;
}

function updateRow(entry, row) {
    const values = [row.bot, row.label, row.for, row.reason, row.starts, row.failures, row.display, row.pids,
        row.ipc.id, row.ipc.name, row.ipc.friendid, row.ipc.beat, row.ipc.server, row.ipc.map, row.ipc.team, row.ipc.cls, row.ipc.health, row.ipc.score, row.generation, row.ban, row.metrics];
    values.forEach((value, index) => setText(entry.cells[index], value));
    if (entry.cells[1].className !== row.stateClass)
        entry.cells[1].className = row.stateClass;
    entry.cells[1].title = row.reason;
    entry.cells[3].title = row.reason;
    if (entry.cells[19].className !== row.banClass)
        entry.cells[19].className = row.banClass;
    entry.cells[19].title = row.banTitle;
    entry.cells[20].title = row.metricsTitle;
    entry.buttons.start.disabled = !row.actions.start;
    entry.buttons.restart.disabled = !row.actions.restart;
    entry.buttons.stop.disabled = !row.actions.stop;
    entry.tr.classList.toggle('selected', selected === row.bot);
}

function startResult(result, verb) {
    const done = result[verb] ?? [];
    const ids = done.map((name) => Number(name.slice(1)));
    const skipped = result.skipped ?? [];
    const parts = [];
    if (ids.length)
        parts.push(`${selectionText(ids)}: ${verb === 'restarted' ? 'restart' : 'start'} requested`);
    if (skipped.length)
        parts.push(`${skipped.length} skipped: ${skipped[0].reason}${skipped.length > 1 ? ' (and the same for the others)' : ''}`);
    say(parts.join('; ') || 'nothing to start', skipped.length ? 'error' : 'info');
}

function renderExtras(extras) {
    const discord = extras.discord;
    $('discord-state').textContent = discord.error ? discord.error : discord.set ? `set (webhook ${discord.webhook_id}); chat from ${discord.chat_bots.join(', ') || 'no bot'}` : 'not set';
    const key = extras.steam_api_key;
    $('steamkey-state').textContent = key.error ? key.error : key.set ? `set; the ban tracker is ${extras.ban_tracker.enabled ? 'on' : 'off'}` : `not set: the ban tracker reads public profile pages (it is ${extras.ban_tracker.enabled ? 'on' : 'off'})`;
}

async function loadExtras() {
    const extras = await guarded(() => api.getExtras());
    if (extras)
        renderExtras(extras);
}

function render() {
    $('summary').textContent = summaryText(state);
    if (selected) {
        const row = botRows(state, Date.now()).find((entry) => entry.bot === selected);
        $('detail-generation').textContent = row ? row.generation : '-';
    }
    if (document.activeElement !== $('bot-count'))
        $('bot-count').value = String(state.bot_count ?? 0);
    const rows = botRows(state, Date.now());
    const body = $('bots-body');
    const seen = new Set();
    rows.forEach((row, index) => {
        const entry = ensureRow(row.bot);
        updateRow(entry, row);
        seen.add(row.bot);
        if (body.children[index] !== entry.tr)
            body.insertBefore(entry.tr, body.children[index] ?? null);
    });
    for (const [name, entry] of rowNodes) {
        if (!seen.has(name)) {
            entry.tr.remove();
            rowNodes.delete(name);
        }
    }
    $('empty').hidden = rows.length > 0;
    const current = rows.find((row) => row.bot === selected);
    if (selected && !current)
        closeDetail();
    else if (current)
        $('exec-cmd').disabled = $('exec-send').disabled = !current.actions.exec;
}

async function refreshCrashes() {
    if (!selected)
        return;
    const data = await guarded(() => api.getCrashes(selected));
    if (!data || data.bot !== selected)
        return;
    const list = $('crashes');
    const signature = data.crashes.map((crash) => crash.id + crash.files.length).join(',');
    if (list.dataset.signature === signature)
        return;
    list.dataset.signature = signature;
    $('crashes-empty').hidden = data.crashes.length > 0;
    list.replaceChildren(...data.crashes.slice(0, 20).map((crash) => el('li', {}, el('button', { type: 'button', class: 'link', text: crashText(crash), onclick: () => showCrash(selected, crash.id) }))));
}

async function showCrash(name, id) {
    const data = await guarded(() => api.getCrash(name, id));
    if (!data)
        return;
    const file = ['gdb.txt', 'cathook.log', 'game.log', 'steam.log'].find((candidate) => data.text[candidate]);
    $('crash-text').textContent = file ? `${data.path}/${file}\n\n${data.text[file]}` : data.path;
    $('crash-text').hidden = false;
}

async function refreshLog() {
    if (!selected)
        return;
    refreshCrashes();
    const data = await guarded(() => api.getLog(selected, 200));
    if (!data || data.bot !== selected)
        return;
    const box = $('log');
    const lines = data.records.map(logLine);
    const signature = lines.map((line) => line.text).join('\n');
    if (box.dataset.signature === signature)
        return;
    box.dataset.signature = signature;
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.replaceChildren(...lines.map((line) => el('div', { class: `log-${line.level}`, text: line.text })));
    if (atEnd)
        box.scrollTop = box.scrollHeight;
}

function openDetail(name) {
    selected = name;
    $('detail-title').textContent = name;
    $('detail').hidden = false;
    $('log').replaceChildren();
    delete $('log').dataset.signature;
    $('crashes').replaceChildren();
    delete $('crashes').dataset.signature;
    $('crash-text').hidden = true;
    render();
    refreshLog();
}

function closeDetail() {
    selected = null;
    $('detail').hidden = true;
    render();
}

function confirmDialog(text, expected) {
    const dialog = $('confirm');
    $('confirm-text').textContent = `${text} Type ${expected} to confirm.`;
    $('confirm-input').value = '';
    dialog.returnValue = '';
    return new Promise((resolve) => {
        dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok' && confirmed(expected, $('confirm-input').value)), { once: true });
        dialog.showModal();
        $('confirm-input').focus();
    });
}

function stopUpdates() {
    events?.close();
    events = null;
    clearInterval(pollTimer);
    clearInterval(logTimer);
    pollTimer = null;
    logTimer = null;
}

async function poll() {
    const data = await guarded(() => api.getState());
    if (data) {
        state = data;
        render();
    }
}

async function fallback() {
    const info = await api.session().catch(() => null);
    if (!info?.authenticated) {
        showLogin('Your session ended. Log in again.');
        return;
    }
    say('Live updates were interrupted; polling every 2 s.', 'warn');
    clearInterval(pollTimer);
    pollTimer = setInterval(poll, 2000);
    poll();
}

function startUpdates() {
    stopUpdates();
    events = new EventSource('/api/events');
    events.addEventListener('state', (event) => {
        state = JSON.parse(event.data);
        render();
    });
    events.addEventListener('end', () => {
        stopUpdates();
        fallback();
    });
    events.onerror = () => {
        if (events && events.readyState === EventSource.CLOSED) {
            events = null;
            fallback();
        }
    };
    logTimer = setInterval(refreshLog, 3000);
}

function renderSettings(list) {
    settings = list;
    $('settings-body').replaceChildren(...list.map((setting) => {
        const id = `setting-${setting.key.replaceAll('.', '-')}`;
        const input = setting.type === 'boolean'
            ? el('input', { id, type: 'checkbox', 'data-key': setting.key, checked: setting.value === true })
            : el('input', { id, 'data-key': setting.key, value: settingText(setting), size: setting.type === 'integer[]' ? 12 : 6, inputmode: setting.type === 'integer' ? 'numeric' : null, autocomplete: 'off' });
        return el('div', { class: 'setting', title: setting.doc }, el('label', { for: id, text: setting.label }), input, el('span', { class: 'muted', text: `applies: ${setting.applies}` }));
    }));
}

async function loadSettings() {
    const result = await guarded(() => api.getSettings());
    if (!result)
        return;
    renderSettings(result.settings);
    $('settings-saved').textContent = result.saved_to ? `Saved to ${result.saved_to}` : 'Not saved to a file (no config file, or a dry run)';
}

function showLogin(message = '') {
    stopUpdates();
    state = null;
    selected = null;
    $('detail').hidden = true;
    for (const entry of rowNodes.values())
        entry.tr.remove();
    rowNodes.clear();
    $('fleet').hidden = true;
    $('logout').hidden = true;
    $('login').hidden = false;
    $('login-error').textContent = message;
    say('');
    $('password').focus();
}

function showFleet() {
    $('login').hidden = true;
    $('fleet').hidden = false;
    $('logout').hidden = false;
    say('');
    startUpdates();
}

function wire() {
    $('login-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const password = $('password').value;
        $('password').value = '';
        try {
            await api.login(password);
            showFleet();
        } catch (error) {
            $('login-error').textContent = error.status === 429 ? 'Too many failed logins. Wait a minute and try again.' : error.message;
        }
    });
    $('logout').addEventListener('click', async () => {
        await api.logout().catch(() => {});
        showLogin('Logged out.');
    });
    $('start-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const picked = parseBotSelection($('start-id').value, { count: state?.bot_count ?? 0 });
        if (picked.error) {
            say(picked.error, 'error');
            return;
        }
        const result = await guarded(() => api.startBots(picked.ids));
        if (result)
            startResult(result, 'started');
    });
    $('count-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const count = Number($('bot-count').value.trim());
        if (!Number.isInteger(count) || count < 0 || count > 200) {
            say('The number of bots is a whole number from 0 to 200.', 'error');
            return;
        }
        const result = await guarded(() => api.setBotCount(count));
        if (result) {
            $('bot-count').blur();
            say(`${count} bot slot(s)${result.saved_to ? `, saved to ${result.saved_to}` : ''}${result.accounts < count ? `; only ${result.accounts} account(s), so b${result.accounts + 1} and up cannot start` : ''}`, result.accounts < count ? 'error' : 'info');
        }
    });
    $('start-all').addEventListener('click', async () => {
        const result = await guarded(() => api.startBots('all'));
        if (result)
            startResult(result, 'started');
    });
    $('restart-all').addEventListener('click', async () => {
        if (!await confirmDialog('Restart every bot slot? Running bots are stopped first.', CONFIRM_RESTART_ALL))
            return;
        const result = await guarded(() => api.restartBots('all'));
        if (result)
            startResult(result, 'restarted');
    });
    $('stop-all').addEventListener('click', async () => {
        if (await confirmDialog('Stop every bot?', CONFIRM_STOP_ALL))
            guarded(() => api.stopAll(), 'stop requested for every bot');
    });
    $('exec-all-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const cmd = $('exec-all-cmd').value;
        if (!cmd.trim())
            return;
        if (!await confirmDialog(`Run "${cmd}" on every IPC peer?`, CONFIRM_EXEC_ALL))
            return;
        const result = await guarded(() => api.execAll(cmd));
        if (result) {
            say(`sent to every peer as command ${result.command_number}`);
            $('exec-all-cmd').value = '';
        }
    });
    $('exec-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const cmd = $('exec-cmd').value;
        if (!selected || !cmd.trim())
            return;
        const name = selected;
        const result = await guarded(() => api.exec(name, cmd));
        if (result) {
            say(`${name}: sent as command ${result.command_number}`);
            $('exec-cmd').value = '';
        }
    });
    $('detail-close').addEventListener('click', closeDetail);
    $('extras').addEventListener('toggle', () => {
        if ($('extras').open)
            loadExtras();
    });
    $('discord-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const extras = await guarded(() => api.saveDiscord($('discord-url').value), 'Discord webhook saved; bots get it at their next start');
        if (extras) {
            $('discord-url').value = '';
            renderExtras(extras);
        }
    });
    $('discord-clear').addEventListener('click', async () => {
        const extras = await guarded(() => api.clearDiscord(), 'Discord webhook removed');
        if (extras)
            renderExtras(extras);
    });
    $('steamkey-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        const extras = await guarded(() => api.saveSteamKey($('steam-key').value), 'Steam Web API key saved');
        if (extras) {
            $('steam-key').value = '';
            renderExtras(extras);
        }
    });
    $('steamkey-clear').addEventListener('click', async () => {
        const extras = await guarded(() => api.clearSteamKey(), 'Steam Web API key removed');
        if (extras)
            renderExtras(extras);
    });
    for (const [id, generation] of [['generation-next', 'next'], ['generation-reset', 0]]) {
        $(id).addEventListener('click', async () => {
            if (!selected)
                return;
            const result = await guarded(() => api.setGeneration(selected, generation));
            if (result)
                say(`${result.bot}: accounts generation ${result.previous} -> ${result.generation}; ${result.note}`, result.has_line ? undefined : 'error');
        });
    }
    $('settings').addEventListener('toggle', () => {
        if ($('settings').open)
            loadSettings();
    });
    $('settings-form').addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!settings)
            return;
        const values = {};
        for (const setting of settings) {
            const input = document.getElementById(`setting-${setting.key.replaceAll('.', '-')}`);
            const parsed = settingInputValue(setting, setting.type === 'boolean' ? input.checked : input.value);
            if (parsed.error) {
                say(parsed.error, 'error');
                input.focus();
                return;
            }
            values[setting.key] = parsed.value;
        }
        const changed = changedSettings(settings, values);
        if (!Object.keys(changed).length) {
            say('No setting changed.');
            return;
        }
        const result = await guarded(() => api.saveSettings(changed));
        if (result) {
            renderSettings(result.settings);
            say(`changed ${result.changed.join(', ') || 'nothing'}${result.saved_to ? `, saved to ${result.saved_to}` : ' (not saved to a file)'}`);
        }
    });
}

async function init() {
    wire();
    const info = await api.session().catch(() => null);
    if (!info) {
        say('The panel does not answer.', 'error');
        return;
    }
    if (info.authenticated)
        showFleet();
    else
        showLogin(info.password_set ? '' : 'No password is set yet. Run catpanel auth set-password on the host.');
}

init();
