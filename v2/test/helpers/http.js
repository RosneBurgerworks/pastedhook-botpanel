import fs from 'node:fs';
import http from 'node:http';
import { runDaemon, runtimeFiles } from '../../lib/daemon.js';
import { createDryRunEnvironment } from '../../lib/dryrun.js';
import { mergeConfig, validateConfig } from '../../lib/config.js';
import { setPassword } from '../../lib/auth.js';

export const FAST = { N: 1024, r: 8, p: 1, keylen: 32 };
export const PASSWORD = 'operator test password';

export function request(info, { method = 'GET', route, headers = {}, body, host, rawBody, contentType = 'application/json' }) {
    const url = new URL(info.url);
    const payload = rawBody !== undefined ? Buffer.from(rawBody) : body === undefined ? null : Buffer.from(JSON.stringify(body));
    const all = { ...(payload ? { 'content-type': contentType, 'content-length': payload.length } : {}), ...headers };
    if (host)
        all.host = host;
    return new Promise((resolve, reject) => {
        const req = http.request({ host: url.hostname, port: url.port, method, path: route, headers: all, setHost: host !== null, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed = null;
                try {
                    parsed = JSON.parse(text);
                } catch {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        req.on('error', reject);
        if (payload)
            req.write(payload);
        req.end();
    });
}

export async function startDaemon(baseDir, overrides = {}, { password = PASSWORD } = {}) {
    const environment = createDryRunEnvironment(baseDir, { botIds: [1] });
    const config = validateConfig(mergeConfig({ ...environment.config, bots: { ...environment.config.bots, autostart: [] } }, overrides));
    if (password && !fs.existsSync(config.web.auth_file))
        await setPassword(config.web.auth_file, password, FAST);
    const daemon = await runDaemon({ config, mode: 'dry', extraEnv: environment.env });
    const token = fs.readFileSync(runtimeFiles(config).token, 'utf8').trim();
    return { daemon, config, token, info: daemon.info, origin: daemon.info.url };
}

export async function stopDaemon(daemon) {
    await daemon.shutdown('test done');
    await daemon.done;
}

export function cookieFrom(response) {
    const header = [response.headers['set-cookie'] ?? []].flat()[0] ?? '';
    return header.split(';')[0];
}

export async function login(context, password = PASSWORD) {
    const response = await request(context.info, { method: 'POST', route: '/api/login', body: { password }, headers: { origin: context.origin } });
    return { response, cookie: cookieFrom(response), csrf: response.body?.csrf };
}
