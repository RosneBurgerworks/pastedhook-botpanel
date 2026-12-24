import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
    AuthState, CSRF_HEADER, LoginLimiter, SESSION_COOKIE, SessionStore, allowedHosts, expiredSessionCookie,
    normalizeHost, parseCookies, sameOrigin, sessionCookie, tokensEqual, verifyPassword
} from './auth.js';

export const SECURITY_HEADERS = Object.freeze({
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin'
});

const BODY_LIMIT = 65536;
const VERIFY_LIMIT = 4;

export class HttpError extends Error {
    constructor(status, message, headers = {}) {
        super(message);
        this.status = status;
        this.headers = headers;
    }
}

export function sendJson(res, status, body, headers = {}) {
    const text = JSON.stringify(body, null, 2) + '\n';
    res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
    res.end(text);
}

async function readJson(req) {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > BODY_LIMIT)
        throw new HttpError(413, 'request body too large', { connection: 'close' });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > BODY_LIMIT)
            throw new HttpError(413, 'request body too large', { connection: 'close' });
        chunks.push(chunk);
    }
    if (!size)
        return {};
    const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json')
        throw new HttpError(415, 'send a JSON body with content-type application/json');
    let value;
    try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, 'the body is not valid JSON');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new HttpError(400, 'the body must be a JSON object');
    return value;
}

const CONTENT_TYPES = Object.freeze({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' });

export function staticRoutes(dir, files) {
    return files.map((file) => {
        const type = CONTENT_TYPES[path.extname(file)];
        if (!type || file.includes('/'))
            throw new Error(`cannot serve ${file}`);
        const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = file === 'index.html' ? /^\/(?:index\.html)?$/ : new RegExp(`^\\/${escaped}$`);
        return {
            method: 'GET',
            path: pattern,
            access: 'public',
            handler: async (ctx) => {
                const body = await fs.promises.readFile(path.join(dir, file));
                ctx.res.writeHead(200, { 'content-type': type, 'content-length': body.length, 'cache-control': 'no-cache' });
                ctx.res.end(body);
            }
        };
    });
}

export function createWeb({ config, log, token, routes = [], now = Date.now }) {
    const authState = new AuthState(config.web.auth_file);
    const sessions = new SessionStore({
        file: config.web.sessions_file,
        idleMs: config.web.session_idle_minutes * 60000,
        maxMs: config.web.session_max_hours * 3600000,
        generation: () => authState.current().generation,
        now
    });
    if (sessions.loadError)
        log.warn(`starting without saved browser sessions: ${sessions.loadError}`);
    const limiter = new LoginLimiter({ perAddress: config.web.login_attempts_per_minute, now });
    const secure = config.web.secure_cookies;
    let hosts = allowedHosts({ bind: config.web.bind, port: config.web.port, extra: config.web.allowed_hosts });
    let verifying = 0;

    async function login(ctx) {
        const wait = limiter.retryAfter(ctx.address);
        if (wait)
            throw new HttpError(429, 'too many failed logins; try again later', { 'retry-after': String(wait) });
        const { password } = authState.current();
        if (!password)
            throw new HttpError(503, 'no password is set; run catpanel auth set-password');
        if (verifying >= VERIFY_LIMIT)
            throw new HttpError(429, 'too many logins in progress', { 'retry-after': '1' });
        verifying++;
        let ok = false;
        try {
            ok = typeof ctx.body.password === 'string' && await verifyPassword(password, ctx.body.password);
        } finally {
            verifying--;
        }
        if (!ok) {
            limiter.fail(ctx.address);
            log.warn('login failed', { address: ctx.address });
            throw new HttpError(401, 'wrong password');
        }
        limiter.succeed(ctx.address);
        const session = sessions.create({ address: ctx.address });
        log.info('login', { address: ctx.address });
        return {
            status: 200,
            body: { ok: true, csrf: session.csrf, expires_at: new Date(session.expires_at).toISOString() },
            headers: { 'set-cookie': sessionCookie(session.id, { secure, maxAgeSeconds: Math.floor(sessions.maxMs / 1000) }) }
        };
    }

    function logout(ctx) {
        if (ctx.identity.kind === 'session') {
            sessions.delete(ctx.identity.session.id);
            log.info('logout', { address: ctx.address });
        }
        return { status: 200, body: { ok: true }, headers: { 'set-cookie': expiredSessionCookie({ secure }) } };
    }

    function sessionInfo(ctx) {
        const session = ctx.identity?.kind === 'session' ? ctx.identity.session : null;
        return {
            status: 200,
            body: {
                authenticated: Boolean(ctx.identity),
                kind: ctx.identity?.kind ?? null,
                csrf: session?.csrf ?? null,
                expires_at: session ? new Date(session.expires_at).toISOString() : null,
                password_set: Boolean(authState.current().password)
            }
        };
    }

    const table = [
        { method: 'POST', path: /^\/api\/login$/, access: 'public', handler: login },
        { method: 'POST', path: /^\/api\/logout$/, access: 'user', handler: logout },
        { method: 'GET', path: /^\/api\/session$/, access: 'public', handler: sessionInfo },
        ...routes
    ];

    function identify(req) {
        const header = req.headers.authorization;
        if (header !== undefined) {
            const match = /^Bearer ([A-Za-z0-9._~+/=-]{1,512})$/.exec(String(header));
            if (!match || !tokensEqual(match[1], token))
                throw new HttpError(401, 'wrong bearer token', { 'www-authenticate': 'Bearer' });
            return { identity: { kind: 'bearer' }, stale: false };
        }
        const id = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
        if (!id)
            return { identity: null, stale: false };
        const session = sessions.lookup(id);
        return session ? { identity: { kind: 'session', session }, stale: false } : { identity: null, stale: true };
    }

    async function handle(req, res) {
        for (const [name, value] of Object.entries(SECURITY_HEADERS))
            res.setHeader(name, value);
        const host = normalizeHost(req.headers.host);
        if (!host || !hosts.has(host))
            throw new HttpError(421, 'unknown Host header; add the name to web.allowed_hosts to allow it');
        let url;
        try {
            url = new URL(req.url, 'http://catpanel.invalid');
        } catch {
            throw new HttpError(400, 'bad request target');
        }
        const candidates = table.filter((route) => route.path.test(url.pathname));
        if (!candidates.length)
            throw new HttpError(404, 'not found');
        const route = candidates.find((entry) => entry.method === req.method);
        if (!route)
            throw new HttpError(405, `${req.method} not allowed`, { allow: [...new Set(candidates.map((entry) => entry.method))].join(', ') });
        const { identity, stale } = identify(req);
        if (stale)
            res.setHeader('set-cookie', expiredSessionCookie({ secure }));
        if (route.access !== 'public' && !identity)
            throw new HttpError(401, 'login required');
        if (req.method !== 'GET' && identity?.kind !== 'bearer') {
            if (!sameOrigin(req.headers))
                throw new HttpError(403, 'cross-origin request refused');
            if (identity?.kind === 'session' && !tokensEqual(req.headers[CSRF_HEADER], identity.session.csrf))
                throw new HttpError(403, 'missing or wrong X-CSRF-Token header');
        }
        const body = req.method === 'GET' ? null : await readJson(req);
        const ctx = {
            req, res, url, match: route.path.exec(url.pathname), identity, body, address: req.socket.remoteAddress ?? null,
            stillValid: () => identity?.kind !== 'session' || Boolean(sessions.lookup(identity.session.id))
        };
        const result = await route.handler(ctx);
        if (result === undefined || res.headersSent)
            return;
        sendJson(res, result.status ?? 200, result.body ?? {}, result.headers ?? {});
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
            if (res.headersSent) {
                res.destroy();
                return;
            }
            if (error instanceof HttpError)
                return sendJson(res, error.status, { error: error.message }, error.headers);
            log.error(`request ${req.method} ${String(req.url).split('?')[0]} failed: ${error.message}`);
            sendJson(res, 500, { error: 'internal error' });
        });
    });
    server.headersTimeout = 15000;
    server.requestTimeout = 30000;

    return {
        server,
        sessions,
        limiter,
        authState,
        setPort(port) {
            hosts = allowedHosts({ bind: config.web.bind, port, extra: config.web.allowed_hosts });
        },
        hosts: () => hosts
    };
}
