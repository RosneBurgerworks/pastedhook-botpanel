import fs from 'node:fs';
import path from 'node:path';

export function readSecretFile(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT')
            return null;
        throw error;
    }
    return text.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith('#')) || null;
}

export function secretFileOpen(file) {
    let mode;
    try {
        mode = fs.statSync(file).mode & 0o777;
    } catch {
        return null;
    }
    return mode & 0o077 ? `${file} is readable by other users (mode ${mode.toString(8).padStart(4, '0')}); chmod 600 it` : null;
}

export function writeSecretFile(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${value}\n`, { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
}

export function removeSecretFile(file) {
    try {
        fs.unlinkSync(file);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT')
            return false;
        throw error;
    }
}

export function maskText(text, masks) {
    let result = String(text);
    for (const [secret, mask] of masks) {
        if (secret && secret.length >= 3 && result.includes(secret))
            result = result.split(secret).join(mask);
    }
    return result;
}
