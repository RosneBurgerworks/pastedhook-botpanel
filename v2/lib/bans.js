import { readSecretFile, maskText } from './secrets.js';

const STEAMID64_BASE = 76561197960265728n;
const BODY_LIMIT = 4 * 1024 * 1024;
const WATCHED = new Set(['steam_ready', 'game_starting', 'running']);

export const STEAM_HOSTS = Object.freeze(['api.steampowered.com', 'steamcommunity.com']);
export const API_KEY_PATTERN = /^[0-9A-Fa-f]{32}$/;
export const BANNED_TODAY = 'banned today (0 days since the last ban)';

export function steamId64(accountId) {
    const text = String(accountId ?? '').trim();
    if (!/^[0-9]{1,10}$/.test(text))
        return null;
    const id = BigInt(text);
    if (id === 0n || id > 0xffffffffn)
        return null;
    return String(STEAMID64_BASE + id);
}

export function profileUrl(id64) {
    return `https://steamcommunity.com/profiles/${id64}`;
}

export function parsePlayerBans(body, id64) {
    const players = body?.players;
    if (!Array.isArray(players))
        throw new Error('bad GetPlayerBans response');
    const player = players.find((item) => String(item?.SteamId ?? item?.steamid ?? '') === id64);
    if (!player)
        return { found: false };
    const days = Number(player.DaysSinceLastBan);
    return { found: true, vac: Number(player.NumberOfVACBans) || 0, game: Number(player.NumberOfGameBans) || 0, days: Number.isFinite(days) ? days : null };
}

export function banSummary(bans) {
    if (!bans?.found)
        return 'no ban record';
    const parts = [bans.vac ? `${bans.vac} VAC ban(s)` : '', bans.game ? `${bans.game} game ban(s)` : ''].filter(Boolean);
    return parts.length ? `${parts.join(', ')}, the last ${bans.days ?? '?'} day(s) ago` : 'no bans';
}

export function newBan(bans, baseline) {
    if (!bans?.found)
        return null;
    if (bans.vac + bans.game > 0 && bans.days === 0)
        return BANNED_TODAY;
    if (baseline && (bans.vac > baseline.vac || bans.game > baseline.game))
        return `a new ban since the first check (${banSummary(bans)})`;
    return null;
}

export function parsePlayerSummaries(body, id64) {
    const players = body?.response?.players;
    if (!Array.isArray(players))
        throw new Error('bad GetPlayerSummaries response');
    return players.some((item) => String(item?.steamid ?? '') === id64);
}

export function parseProfileHtml(body) {
    if (/(?<![0-9])0\s+day\(s\)\s+since\s+last\s+ban/i.test(body))
        return { banned: BANNED_TODAY };
    if (/The specified profile could not be found\./i.test(body))
        return { missing: true };
    return {};
}

export function readApiKey(config) {
    const key = readSecretFile(config.ban_tracker.api_key_file);
    if (!key)
        return { key: null, error: null };
    return API_KEY_PATTERN.test(key) ? { key, error: null } : { key: null, error: `${config.ban_tracker.api_key_file} does not hold a Steam Web API key (32 hexadecimal characters)` };
}

function failureText(error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError')
        return 'timed out';
    return error?.cause?.code ?? error?.message ?? String(error);
}

export class BanTracker {
    constructor({ getConfig, bots, onConfirmed = () => {}, log, fetch = globalThis.fetch, now = Date.now, timeoutMs = 10000, readKey = readApiKey }) {
        this.getConfig = getConfig;
        this.bots = bots;
        this.onConfirmed = onConfirmed;
        this.log = log;
        this.fetchImpl = fetch;
        this.now = now;
        this.timeoutMs = timeoutMs;
        this.readKey = readKey;
        this.statuses = new Map();
        this.baselines = new Map();
        this.confirmed = new Map();
        this.notes = new Set();
        this.lastChecked = 0;
        this.nextAt = 0;
        this.pending = null;
        this.running = null;
        this.timer = null;
    }

    get available() {
        return typeof this.fetchImpl === 'function';
    }

    start(intervalMs = 1000) {
        if (!this.available || this.timer)
            return;
        this.timer = setInterval(() => this.update(), intervalMs);
        this.timer.unref?.();
    }

    close() {
        clearInterval(this.timer);
        this.timer = null;
    }

    note(message) {
        if (this.notes.has(message))
            return;
        this.notes.add(message);
        this.log.warn(message);
    }

    identity(bot) {
        const id64 = steamId64(bot.steamid32);
        return id64 ? { id64, key: `${bot.name}:${bot.generation}:${id64}` } : null;
    }

    statusFor(bot) {
        const config = this.getConfig();
        const lastBan = this.confirmed.get(bot.botId) ?? null;
        if (!config.ban_tracker.enabled || !this.available)
            return { status: 'off', reason: this.available ? '' : 'no network in dry runs', last_ban: lastBan };
        const id = this.identity(bot);
        const current = this.statuses.get(bot.botId);
        if (id && current?.identity === id.key)
            return { ...current, last_ban: lastBan };
        if (!id || !WATCHED.has(bot.state))
            return { status: 'waiting', reason: id ? `not checked while ${bot.state}` : 'no Steam id yet', last_ban: lastBan };
        return { status: 'unchecked', reason: '', steamid64: id.id64, last_ban: lastBan };
    }

    settled(bot) {
        const current = this.statuses.get(bot.botId);
        return current?.status === 'confirmed' && current.identity === this.identity(bot)?.key;
    }

    watched() {
        return this.bots().filter((bot) => WATCHED.has(bot.state) && this.identity(bot) && !this.settled(bot)).sort((a, b) => a.botId - b.botId);
    }

    pick() {
        const bots = this.watched();
        if (this.pending) {
            const bot = bots.find((item) => item.botId === this.pending.botId);
            if (bot && this.identity(bot).key === this.pending.identity)
                return bot;
            this.pending = null;
        }
        if (!bots.length)
            return null;
        const bot = bots.find((item) => item.botId > this.lastChecked) ?? bots[0];
        this.lastChecked = bot.botId;
        return bot;
    }

    update() {
        const config = this.getConfig();
        if (!config.ban_tracker.enabled || !this.available || this.running || this.now() < this.nextAt)
            return null;
        const bot = this.pick();
        const interval = config.ban_tracker.interval_seconds * 1000;
        if (!bot) {
            this.nextAt = this.now() + interval;
            return null;
        }
        this.running = this.check(bot, config).catch((error) => {
            this.nextAt = this.now() + interval;
            this.statuses.set(bot.botId, { identity: this.identity(bot)?.key ?? null, status: 'error', reason: error.message, checked_at: new Date(this.now()).toISOString() });
            this.note(`ban tracker: checking ${bot.name} failed: ${error.message}`);
        }).finally(() => {
            this.running = null;
        });
        return this.running;
    }

    async check(bot, config) {
        const { id64, key } = this.identity(bot);
        const recheck = this.pending?.identity === key;
        this.pending = null;
        const result = await this.lookup(id64, key, config);
        const base = { identity: key, steamid64: id64, source: result.source, detail: result.detail ?? null, checked_at: new Date(this.now()).toISOString() };
        this.nextAt = this.now() + config.ban_tracker.interval_seconds * 1000;
        if (result.banned)
            return this.confirm(bot, base, result.banned, config);
        if (result.missing && !recheck) {
            this.pending = { botId: bot.botId, identity: key };
            this.nextAt = this.now() + config.ban_tracker.recheck_seconds * 1000;
            this.statuses.set(bot.botId, { ...base, status: 'suspicious', reason: 'profile not found; checking again' });
            return;
        }
        if (result.missing)
            return this.confirm(bot, base, 'the Steam profile was not found on two checks', config);
        this.statuses.set(bot.botId, { ...base, status: 'ok', reason: result.detail ?? '' });
    }

    async lookup(id64, key, config) {
        let api = { key: null, error: null };
        try {
            api = this.readKey(config);
        } catch (error) {
            api = { key: null, error: `cannot read ${config.ban_tracker.api_key_file} (${error.code ?? error.message})` };
        }
        if (api.error)
            this.note(`ban tracker: ${api.error}; reading public profile pages instead`);
        if (api.key) {
            try {
                return await this.checkApi(api.key, id64, key);
            } catch (error) {
                this.note(`ban tracker: the Steam Web API check failed (${maskText(error.message, [[api.key, '<key>']])}); reading the profile page instead`);
            }
        }
        const page = parseProfileHtml(await this.request(profileUrl(id64)));
        return { source: 'profile', ...page };
    }

    async checkApi(apiKey, id64, key) {
        const query = `key=${encodeURIComponent(apiKey)}&steamids=${id64}`;
        const bans = parsePlayerBans(await this.request(`https://api.steampowered.com/ISteamUser/GetPlayerBans/v1/?${query}`, { json: true, secret: apiKey }), id64);
        const baseline = this.baselines.get(key);
        const banned = newBan(bans, baseline);
        if (bans.found && (!baseline || banned))
            this.baselines.set(key, { vac: bans.vac, game: bans.game });
        const detail = banSummary(bans);
        if (banned)
            return { source: 'api', banned, detail };
        const present = parsePlayerSummaries(await this.request(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?${query}`, { json: true, secret: apiKey }), id64);
        return { source: 'api', missing: !present, detail };
    }

    async request(url, { json = false, secret = null } = {}) {
        const masks = secret ? [[secret, '<key>']] : [];
        const host = new URL(url).hostname;
        let response;
        try {
            response = await this.fetchImpl(url, { headers: { 'user-agent': 'catpanel', 'accept-language': 'en-US,en;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(this.timeoutMs) });
        } catch (error) {
            throw new Error(`${host}: ${maskText(failureText(error), masks)}`);
        }
        const finalHost = new URL(response.url || url).hostname;
        if (!STEAM_HOSTS.includes(finalHost))
            throw new Error(`${host} redirected away from Steam, to ${finalHost}`);
        if (response.status === 429 || response.status >= 500 || (json && response.status >= 400))
            throw new Error(`${finalHost}: HTTP ${response.status}`);
        const text = await response.text();
        if (text.length > BODY_LIMIT)
            throw new Error(`${finalHost}: the response is larger than ${BODY_LIMIT} bytes`);
        if (!json)
            return text;
        try {
            return JSON.parse(text);
        } catch {
            throw new Error(`${finalHost}: the response is not JSON`);
        }
    }

    confirm(bot, base, reason, config) {
        const previous = this.statuses.get(bot.botId);
        this.statuses.set(bot.botId, { ...base, status: 'confirmed', reason });
        if (previous?.identity === base.identity && previous.status === 'confirmed')
            return;
        const advance = config.ban_tracker.advance_generation;
        this.confirmed.set(bot.botId, { generation: bot.generation, steamid64: base.steamid64, reason, at: base.checked_at });
        this.log.warn(`ban tracker: ${bot.name} on accounts generation ${bot.generation} (Steam id ${base.steamid64}): ${reason}${advance ? '' : '; ban_tracker.advance_generation is off, so it keeps this account'}`, { bot: bot.name, generation: bot.generation, source: base.source });
        if (advance)
            this.onConfirmed(bot.botId, { reason, generation: bot.generation, steamid64: base.steamid64 });
    }
}
