import { readSecretFile, secretFileOpen } from './secrets.js';

export const WEBHOOK_PATTERN = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v[0-9]{1,2})?\/webhooks\/([0-9]{5,25})\/[A-Za-z0-9_-]{20,200}$/;
export const DISCORD_MARKER = '// catpanel: Discord webhook (catpanel discord set and clear manage the lines below)';

const MANAGED = /^\s*cat\s+set\s+discord\.(?:enable|chat|reports|chat\.no-ipc|chat\.webhook|reports\.webhook)(?:\s|$)/;
const AUTOSAVE = /^\s*cat\s+set\s+settings\.autosave(?:\s|$)/;
const LOAD_BOT = /^\s*cat_load\s+bot\s*$/;

export function validWebhook(url) {
    return typeof url === 'string' && WEBHOOK_PATTERN.test(url);
}

export function webhookId(url) {
    return validWebhook(url) ? WEBHOOK_PATTERN.exec(url)[1] : null;
}

export function readWebhook(config) {
    const file = config.discord.webhook_file;
    let url;
    try {
        url = readSecretFile(file);
    } catch (error) {
        return { url: null, file, error: `cannot read ${file} (${error.code ?? error.message})`, open: null };
    }
    if (!url)
        return { url: null, file, error: null, open: null };
    if (!validWebhook(url))
        return { url: null, file, error: `${file} does not hold a Discord webhook URL (https://discord.com/api/webhooks/<id>/<token>); the bots get no Discord settings`, open: null };
    return { url, file, error: null, open: secretFileOpen(file) };
}

export function relaysChat(config, botId) {
    return config.discord.chat_bots.includes(botId);
}

export function discordLines(url, chat) {
    if (!url)
        return [];
    return [
        DISCORD_MARKER,
        'cat set settings.autosave false',
        'cat set discord.enable true',
        `cat set discord.chat ${chat ? 'true' : 'false'}`,
        'cat set discord.reports true',
        'cat set discord.chat.no-ipc true',
        `cat set discord.chat.webhook "${url}"`,
        `cat set discord.reports.webhook "${url}"`
    ];
}

export function withDiscord(body, lines) {
    const kept = [];
    let block = false;
    for (const line of body.replace(/\s*$/, '').split('\n')) {
        if (line.trim() === DISCORD_MARKER) {
            block = true;
            continue;
        }
        if (block && (MANAGED.test(line) || AUTOSAVE.test(line)))
            continue;
        block = false;
        if (lines.length && MANAGED.test(line))
            continue;
        kept.push(line);
    }
    if (lines.length) {
        const load = kept.findLastIndex((line) => LOAD_BOT.test(line));
        kept.splice(load >= 0 ? load + 1 : kept.length, 0, ...lines);
    }
    return kept.join('\n').replace(/^\n+/, '') + '\n';
}

export function webhookMasks(url) {
    if (!url)
        return [];
    return [[url, '<discord webhook>'], [url.slice(url.lastIndexOf('/') + 1), '<discord token>']];
}
