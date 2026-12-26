import fs from 'node:fs';

export function lineSplitter(onLine) {
    let pending = '';
    return {
        push(chunk) {
            pending += chunk.toString('utf8');
            const lines = pending.split(/\r?\n/);
            pending = lines.pop();
            for (const line of lines)
                onLine(line);
        },
        flush() {
            if (pending)
                onLine(pending);
            pending = '';
        }
    };
}

export function tailFiles(files, onLine, { intervalMs = 500, fromStart = false, offsets = {}, truncateAbove = 0 } = {}) {
    const state = new Map();
    for (const file of files) {
        let offset = 0;
        try {
            const size = fs.statSync(file).size;
            offset = Number.isSafeInteger(offsets[file]) && offsets[file] >= 0 && offsets[file] <= size ? offsets[file] : (fromStart ? 0 : size);
        } catch {
        }
        state.set(file, { offset, splitter: lineSplitter((line) => onLine(line, file)) });
    }
    const poll = () => {
        for (const [file, entry] of state) {
            let size;
            try {
                size = fs.statSync(file).size;
            } catch {
                continue;
            }
            if (size < entry.offset)
                entry.offset = 0;
            if (size === entry.offset)
                continue;
            const fd = fs.openSync(file, truncateAbove ? 'r+' : 'r');
            try {
                const buffer = Buffer.alloc(Math.min(size - entry.offset, 1 << 20));
                const read = fs.readSync(fd, buffer, 0, buffer.length, entry.offset);
                entry.offset += read;
                entry.splitter.push(buffer.subarray(0, read));
                if (truncateAbove && entry.offset >= truncateAbove && entry.offset === size) {
                    fs.ftruncateSync(fd, 0);
                    entry.offset = 0;
                }
            } finally {
                fs.closeSync(fd);
            }
        }
    };
    const timer = setInterval(poll, intervalMs);
    timer.unref();
    return {
        poll,
        offsets() {
            return Object.fromEntries([...state].map(([file, entry]) => [file, entry.offset]));
        },
        stop() {
            clearInterval(timer);
            poll();
            for (const entry of state.values())
                entry.splitter.flush();
        }
    };
}
