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

export function tailFiles(files, onLine, { intervalMs = 500, fromStart = false } = {}) {
    const state = new Map();
    for (const file of files) {
        let offset = 0;
        try {
            offset = fromStart ? 0 : fs.statSync(file).size;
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
            const fd = fs.openSync(file, 'r');
            try {
                const buffer = Buffer.alloc(Math.min(size - entry.offset, 1 << 20));
                const read = fs.readSync(fd, buffer, 0, buffer.length, entry.offset);
                entry.offset += read;
                entry.splitter.push(buffer.subarray(0, read));
            } finally {
                fs.closeSync(fd);
            }
        }
    };
    const timer = setInterval(poll, intervalMs);
    timer.unref();
    return {
        poll,
        stop() {
            clearInterval(timer);
            poll();
            for (const entry of state.values())
                entry.splitter.flush();
        }
    };
}
