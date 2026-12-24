import path from 'node:path';

export const STEAM_SESSION_SCRIPT = 'mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"; rt="/run/user/$(id -u)"; if [ -S "$rt/pulse/native" ]; then ln -sfn "$rt/pulse/native" /tmp/pulse.sock; fi; if [ -S "$rt/pipewire-0" ]; then ln -sfn "$rt/pipewire-0" "$XDG_RUNTIME_DIR/pipewire-0"; fi; if [ "$CAT_SKIP_DBUS_RUN_SESSION" = 1 ]; then exec env -u LD_PRELOAD DBUS_SESSION_BUS_ADDRESS="unix:path=/tmp/cat-disabled-dbus" "$@"; elif command -v dbus-run-session >/dev/null 2>&1; then exec dbus-run-session -- env -u LD_PRELOAD "$@"; else exec env -u LD_PRELOAD "$@"; fi';

export const CREDENTIAL_ENV = Object.freeze({ login: 'CATPANEL_STEAM_LOGIN', password: 'CATPANEL_STEAM_PASSWORD' });

export const CREDENTIAL_PREFIX = 'if [ -n "${CATPANEL_STEAM_LOGIN:-}" ]; then set -- "$@" -login "$CATPANEL_STEAM_LOGIN" ${CATPANEL_STEAM_PASSWORD:+"$CATPANEL_STEAM_PASSWORD"}; fi; unset CATPANEL_STEAM_LOGIN CATPANEL_STEAM_PASSWORD; ';

export const HEADLESS_STEAM_FIREJAIL_ENV = Object.freeze([
    '--env=LIBGL_ALWAYS_SOFTWARE=1',
    '--env=GALLIUM_DRIVER=llvmpipe',
    '--env=MESA_LOADER_DRIVER_OVERRIDE=llvmpipe',
    '--env=__GLX_VENDOR_LIBRARY_NAME=mesa',
    '--env=VK_ICD_FILENAMES=/dev/null',
    '--env=DISABLE_VK_LAYER_VALVE_steam_overlay_1=1',
    '--env=DISABLE_VK_LAYER_VALVE_steam_fossilize_1=1'
]);

const JAIL_NAME = /^b[0-9]{1,3}$/;

function flag(value) {
    return value ? '1' : '0';
}

function requireJailName(name) {
    if (!JAIL_NAME.test(String(name)))
        throw new Error(`invalid jail name ${JSON.stringify(name)}`);
    return name;
}

export function jailPath(hostPath, botHome, jailHome) {
    const relative = path.relative(botHome, hostPath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative))
        return path.join(jailHome, relative);
    return hostPath;
}

export function steamSessionCommand(spec) {
    const argv = ['env', '-u', 'LD_PRELOAD', spec.firejail];
    for (const server of spec.dns || [])
        argv.push(`--dns=${server}`);
    if (spec.netns)
        argv.push(`--netns=${spec.netns}`);
    argv.push(
        '--noprofile',
        `--private=${spec.home}`,
        '--private-tmp',
        '--whitelist=/tmp/.X11-unix',
        spec.privateDev ? '--private-dev' : '--read-write=/dev/shm',
        ...spec.readWrite.map((entry) => `--read-write=${entry}`),
        `--name=${requireJailName(spec.jailName)}`,
        '--env=PULSE_SERVER=unix:/tmp/pulse.sock',
        `--env=DISPLAY=${spec.display}`,
        `--env=XAUTHORITY=${spec.xauthority || ''}`,
        '--env=TMPDIR=/tmp',
        '--env=TMP=/tmp',
        '--env=TEMP=/tmp',
        '--env=XDG_RUNTIME_DIR=/tmp/xdg-runtime',
        '--env=NO_AT_BRIDGE=1',
        '--env=GTK_USE_PORTAL=0',
        '--env=GIO_USE_VFS=local',
        `--env=CAT_SKIP_DBUS_RUN_SESSION=${flag(spec.skipDbusRunSession)}`
    );
    if (spec.headlessGraphics)
        argv.push(...HEADLESS_STEAM_FIREJAIL_ENV);
    argv.push(
        `--env=LD_LIBRARY_PATH=${spec.ldLibraryPath || ''}`,
        '--env=LD_PRELOAD=',
        `--env=CAT_STEAM_TXTMODE_PRELOAD=${spec.steamPreload || ''}`,
        `--env=CAT_STEAM_TXTMODE=${flag(spec.txtmode.enabled)}`,
        `--env=CAT_STEAM_TXTMODE_HIDE_WINDOWS=${flag(spec.txtmode.hideWindows)}`,
        `--env=CAT_STEAM_TXTMODE_DROP_DRAWS=${flag(spec.txtmode.dropDraws)}`,
        `--env=CAT_STEAM_TXTMODE_FRAME_INTERVAL_US=${spec.txtmode.frameIntervalUs}`,
        `--env=CAT_STM_WEBHELPER_TRIM=${flag(spec.webhelper.trim)}`,
        `--env=CAT_STM_WEBHELPER_SINGLE=${flag(spec.webhelper.single)}`,
        `--env=CAT_STM_WEBHELPER_NOSANDBOX=${flag(spec.webhelper.nosandbox)}`,
        'sh',
        '-lc',
        CREDENTIAL_PREFIX + STEAM_SESSION_SCRIPT,
        'steam-session',
        ...spec.steamArgs
    );
    const env = {};
    if (spec.credentials) {
        env[CREDENTIAL_ENV.login] = spec.credentials.login;
        env[CREDENTIAL_ENV.password] = spec.credentials.password;
    }
    return { argv, env };
}

export function steamResetCommand(spec) {
    return {
        argv: [
            'env', '-u', 'LD_PRELOAD', spec.firejail,
            '--net=none',
            '--noprofile',
            `--private=${spec.home}`,
            '--read-write=/dev/shm',
            ...spec.readWrite.map((entry) => `--read-write=${entry}`),
            `--env=LD_LIBRARY_PATH=${spec.ldLibraryPath || ''}`,
            spec.steamArgs[0],
            '--reset'
        ],
        env: {}
    };
}

export function gameJoinCommand({ firejail, jailName, script }) {
    return { argv: [firejail, `--join=${requireJailName(jailName)}`, 'bash', '-c', script], env: {} };
}

export function assertNoSecretInArgv(argv, secret) {
    if (!secret || String(secret).length < 4)
        return;
    const leaked = argv.findIndex((arg) => String(arg).includes(secret));
    if (leaked !== -1)
        throw new Error(`refusing to spawn: argv element ${leaked} contains the Steam password`);
}
