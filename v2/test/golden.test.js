import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfig, LEGACY_ENV, getPath } from '../lib/config.js';
import { parseAccounts } from '../lib/accounts.js';
import { steamSessionCommand, steamResetCommand, gameJoinCommand, jailPath, STEAM_SESSION_SCRIPT, CREDENTIAL_PREFIX, CREDENTIAL_ENV, assertNoSecretInArgv } from '../lib/jail.js';
import { steamSessionSpec, steamPreloadValue, txtmodeLibraryCandidates } from '../lib/steam.js';
import { tf2Script, tf2Args, tf2Preload, gameLaunchPath } from '../lib/game.js';
import { splitShellWords, collapseSpaces } from './helpers/shell-words.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/legacy-launch.json'), 'utf8'));
const HARDWARE_VARS = ['CAT_STEAM_TXTMODE_SYNTHETIC_HARDWARE', 'CAT_STEAM_TXTMODE_HARDWARE_SEED'];

function build(scenario) {
    const config = validateConfig({ ...scenario.config, paths: { ...(scenario.config.paths || {}), user_home: scenario.context.userHome } });
    const c = scenario.context;
    const [account] = parseAccounts(`${c.login}:${c.password}\n`);
    const files = new Set(scenario.files);
    const exists = (file) => files.has(file);
    const steamPreload = steamPreloadValue({
        txtmodeEnabled: config.steam.txtmode.enabled,
        shimCandidates: txtmodeLibraryCandidates(config.steam, config.paths.cathook_root),
        extraPreload: config.steam.extra_preload,
        exists
    });
    const context = {
        botId: c.botId, jailName: c.name, botHome: c.botHome, jailHome: config.paths.user_home,
        display: c.display, xauthority: c.xauthority, steamPreload, account
    };
    const spec = steamSessionSpec(config, context);
    const steam = steamSessionCommand(spec);
    const reset = steamResetCommand(spec);
    const game = gameLaunchPath(config, { botHome: c.botHome, jailHome: config.paths.user_home, overlayReady: c.overlayReady });
    const script = tf2Script(config, {
        botId: c.botId,
        name: c.name,
        gamePath: game.jail,
        runtimeScript: c.runtimeScriptHost ? jailPath(c.runtimeScriptHost, c.botHome, config.paths.user_home) : null,
        steamid32: c.steamid32,
        preload: tf2Preload(jailPath(c.preloadHost, c.botHome, config.paths.user_home), config.steam.extra_preload),
        display: c.display,
        xauthority: c.xauthority,
        lavapipePresent: exists(config.game.lavapipe_icd)
    });
    const join = gameJoinCommand({ firejail: config.jail.firejail, jailName: c.name, script });
    return { config, steam, reset, join };
}

function expectedSteamArgv(legacy, login, password) {
    const argv = splitShellWords(legacy).filter((arg) => !HARDWARE_VARS.some((name) => arg.startsWith(`--env=${name}=`)));
    assert.deepEqual(argv.slice(-3), ['-login', login, password], 'legacy argv ends with -login <user> <password>');
    argv.splice(-3);
    const scriptIndex = argv.indexOf('-lc') + 1;
    assert.equal(argv[scriptIndex], STEAM_SESSION_SCRIPT, 'session script constant matches bot.js');
    argv[scriptIndex] = CREDENTIAL_PREFIX + argv[scriptIndex];
    return argv;
}

function expectedGameScript(legacyScript) {
    return legacyScript
        .replace(' CAT_STEAM_TXTMODE_SYNTHETIC_HARDWARE=0', '')
        .replace(/ CAT_STEAM_TXTMODE_HARDWARE_SEED="[^"]*"/, '');
}

for (const scenario of fixture.scenarios) {
    test(`golden ${scenario.name}: every legacy variable of the scenario maps to a v2 key it sets`, () => {
        const byName = new Map(LEGACY_ENV.map((item) => [item.name, item]));
        for (const [name, value] of Object.entries(scenario.env)) {
            const item = byName.get(name);
            assert.ok(item, `${name} is documented in LEGACY_ENV`);
            if (item.status !== 'mapped' || value === '')
                continue;
            const isDefault = ['CAT_SKIP_DBUS_RUN_SESSION', 'CAT_STEAM_HEADLESS_GRAPHICS', 'CAT_TEXTMODE_GAME', 'CAT_STEAM_TXTMODE'].includes(name) && ['1'].includes(value);
            if (isDefault)
                continue;
            assert.notEqual(getPath(scenario.config, item.key), undefined, `${name} -> ${item.key} is set in the v2 config of ${scenario.name}`);
        }
    });

    test(`golden ${scenario.name}: Steam session argv equals bot.js LAUNCH_OPTIONS_STEAM minus the intended differences`, () => {
        const { steam } = build(scenario);
        assert.deepEqual(steam.argv, expectedSteamArgv(scenario.legacy.steam, scenario.context.login, scenario.context.password));
    });

    test(`golden ${scenario.name}: Steam reset argv equals bot.js LAUNCH_OPTIONS_STEAM_RESET`, () => {
        const { reset } = build(scenario);
        assert.deepEqual(reset.argv, splitShellWords(scenario.legacy.reset));
    });

    test(`golden ${scenario.name}: firejail --join game argv equals bot.js LAUNCH_OPTIONS_GAME minus the hardware variables`, () => {
        const { join } = build(scenario);
        const legacy = splitShellWords(scenario.legacy.game);
        assert.equal(legacy.length, 5);
        assert.deepEqual(join.argv.slice(0, 4), legacy.slice(0, 4));
        assert.equal(collapseSpaces(join.argv[4]), collapseSpaces(expectedGameScript(legacy[4])));
    });

    test(`golden ${scenario.name}: TF2 launch line equals the bot.js arguments after ./tf_linux64`, () => {
        const { config } = build(scenario);
        const legacyScript = splitShellWords(scenario.legacy.game)[4];
        const tail = legacyScript.slice(legacyScript.indexOf(' ./tf_linux64 ') + ' ./tf_linux64 '.length);
        assert.deepEqual(tf2Args(config.game, scenario.context.botId), tail.split(/\s+/).filter(Boolean));
    });

    test(`intended difference ${scenario.name}: the Steam password is in no argv, only in the session environment`, () => {
        const { steam, reset, join } = build(scenario);
        const { login, password } = scenario.context;
        assert.ok(splitShellWords(scenario.legacy.steam).includes(password), 'bot.js put the password on the command line');
        for (const [label, argv] of [['steam', steam.argv], ['reset', reset.argv], ['game', join.argv]]) {
            assert.ok(!argv.some((arg) => arg.includes(password)), `${label} argv has no password`);
            assert.ok(!argv.some((arg) => arg === login), `${label} argv has no login`);
            assert.doesNotThrow(() => assertNoSecretInArgv(argv, password));
        }
        assert.deepEqual(steam.env, { [CREDENTIAL_ENV.login]: login, [CREDENTIAL_ENV.password]: password });
        assert.deepEqual(join.env, {});
    });

    test(`intended difference ${scenario.name}: CAT_STEAM_TXTMODE_SYNTHETIC_HARDWARE and CAT_STEAM_TXTMODE_HARDWARE_SEED are never set`, () => {
        const { steam, reset, join } = build(scenario);
        for (const name of HARDWARE_VARS) {
            assert.ok(scenario.legacy.steam.includes(`--env=${name}=`), `bot.js exported ${name} into the jail`);
            assert.ok(scenario.legacy.game.includes(` ${name}=`), `bot.js exported ${name} to TF2`);
            for (const command of [steam, reset, join]) {
                assert.ok(!command.argv.some((arg) => arg.includes(name)), `${name} absent from argv`);
                assert.ok(!Object.keys(command.env).includes(name), `${name} absent from env`);
            }
        }
    });
}

test('assertNoSecretInArgv refuses an argv that carries the password', () => {
    assert.throws(() => assertNoSecretInArgv(['steam', '-login', 'someone', 'Hunter2-made-up'], 'Hunter2-made-up'), /contains the Steam password/);
});

test('line buffering: libstdbuf.so comes after the staged cathook library in TF2\'s LD_PRELOAD, with _STDBUF_O and _STDBUF_E set to L', async () => {
    const { lineBufferLibrary, LINE_BUFFER_CANDIDATES } = await import('../lib/game.js');
    const config = validateConfig({});
    const only = (file) => (candidate) => candidate === file;
    assert.equal(lineBufferLibrary(config, only(LINE_BUFFER_CANDIDATES[2])), LINE_BUFFER_CANDIDATES[2], 'the first existing candidate');
    assert.equal(lineBufferLibrary(config, () => false), null);
    assert.equal(lineBufferLibrary(validateConfig({ game: { line_buffered: false } }), () => true), null);
    assert.equal(lineBufferLibrary(validateConfig({ game: { line_buffer_library: '/opt/x/libstdbuf.so' } }), only('/opt/x/libstdbuf.so')), '/opt/x/libstdbuf.so');
    assert.equal(lineBufferLibrary(validateConfig({ game: { line_buffer_library: '/opt/x/libstdbuf.so' } }), only(LINE_BUFFER_CANDIDATES[0])), null, 'a configured library is not swapped for a candidate');
    const context = { botId: 1, name: 'b1', gamePath: '/home/u/pup_tf2', runtimeScript: null, steamid32: '', display: ':101', xauthority: '', lavapipePresent: false };
    const preload = tf2Preload('/home/u/.glABCDEF', ['/usr/lib/coreutils/libstdbuf.so']);
    assert.equal(preload, '/home/u/.glABCDEF:/usr/lib/coreutils/libstdbuf.so');
    const script = tf2Script(config, { ...context, preload, lineBuffered: true });
    const at = (text) => script.indexOf(text);
    assert.ok(at('LD_PRELOAD="/home/u/.glABCDEF:/usr/lib/coreutils/libstdbuf.so"') > 0);
    assert.ok(at(' _STDBUF_O=L ') > at('LD_PRELOAD=') && at(' _STDBUF_E=L ') > at('LD_PRELOAD='));
    assert.ok(at(' _STDBUF_E=L ') < at(' ./tf_linux64 '), 'set for TF2 itself');
    assert.ok(!/\bstdbuf\b/.test(script.replaceAll('libstdbuf.so', '')), 'no stdbuf process in between');
    assert.ok(!tf2Script(config, { ...context, preload: '/home/u/.glABCDEF' }).includes('_STDBUF_'));
});

test('-condebug is added at the end only when the console is captured', async () => {
    const config = validateConfig({});
    assert.ok(!tf2Args(config.game, 1).includes('-condebug'));
    assert.equal(tf2Args(config.game, 1, { consoleLog: true }).at(-1), '-condebug');
    assert.ok(tf2Script(config, { botId: 1, name: 'b1', gamePath: '/g', runtimeScript: null, steamid32: '', preload: '', display: ':1', xauthority: '', lavapipePresent: false, consoleLog: true }).endsWith(' -condebug'));
});

test('the credential prefix adds -login <user> <password>, or -login <user> alone when the password is empty, and clears both variables', async () => {
    const { spawnSync } = await import('node:child_process');
    const run = (env) => spawnSync('sh', ['-c', `${CREDENTIAL_PREFIX}printf '<%s>\\n' "$@"; printf 'left:%s\\n' "\${CATPANEL_STEAM_LOGIN:-}\${CATPANEL_STEAM_PASSWORD:-}"`, 'steam-session', '-vgui'], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } }).stdout;
    assert.equal(run({ CATPANEL_STEAM_LOGIN: 'made_up_user', CATPANEL_STEAM_PASSWORD: 'made up pw' }), '<-vgui>\n<-login>\n<made_up_user>\n<made up pw>\nleft:\n');
    assert.equal(run({ CATPANEL_STEAM_LOGIN: 'made_up_user', CATPANEL_STEAM_PASSWORD: '' }), '<-vgui>\n<-login>\n<made_up_user>\nleft:\n');
    assert.equal(run({}), '<-vgui>\nleft:\n');
    const config = validateConfig({ steam: { cached_login: true } });
    const [account] = parseAccounts('made_up_user:made-up-password\n');
    const spec = steamSessionSpec(config, { botId: 1, jailName: 'b1', botHome: '/home/u/b1', jailHome: '/home/u', display: ':101', xauthority: '', steamPreload: '', account });
    assert.deepEqual(spec.credentials, { login: 'made_up_user', password: '' });
});
