export function parseVdf(text) {
    const source = String(text);
    let index = 0;
    const skip = () => {
        for (;;) {
            while (index < source.length && /\s/.test(source[index]))
                index += 1;
            if (source.startsWith('//', index)) {
                const end = source.indexOf('\n', index);
                index = end < 0 ? source.length : end + 1;
                continue;
            }
            return;
        }
    };
    const token = () => {
        skip();
        if (index >= source.length)
            return null;
        const char = source[index];
        if (char === '{' || char === '}') {
            index += 1;
            return { brace: char };
        }
        if (char === '"') {
            index += 1;
            let value = '';
            while (index < source.length && source[index] !== '"') {
                if (source[index] === '\\' && index + 1 < source.length) {
                    const next = source[index + 1];
                    value += next === 'n' ? '\n' : next === 't' ? '\t' : next;
                    index += 2;
                    continue;
                }
                value += source[index];
                index += 1;
            }
            if (index >= source.length)
                throw new Error('unterminated string in VDF');
            index += 1;
            return { text: value };
        }
        let value = '';
        while (index < source.length && !/[\s{}"]/.test(source[index]))
            value += source[index++];
        return { text: value };
    };
    const object = (nested) => {
        const result = {};
        for (;;) {
            const key = token();
            if (key === null) {
                if (nested)
                    throw new Error('missing } in VDF');
                return result;
            }
            if (key.brace === '}') {
                if (!nested)
                    throw new Error('unexpected } in VDF');
                return result;
            }
            if (key.brace)
                throw new Error('unexpected { in VDF');
            const value = token();
            if (value === null)
                throw new Error(`missing value for ${key.text} in VDF`);
            if (value.brace === '{')
                result[key.text] = object(true);
            else if (value.brace)
                throw new Error(`unexpected } after ${key.text} in VDF`);
            else
                result[key.text] = value.text;
        }
    };
    return object(false);
}

function quote(text) {
    return `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
}

export function stringifyVdf(object, depth = 0) {
    const indent = '\t'.repeat(depth);
    const lines = [];
    for (const [key, value] of Object.entries(object)) {
        if (value !== null && typeof value === 'object') {
            lines.push(`${indent}${quote(key)}`, `${indent}{`, stringifyVdf(value, depth + 1), `${indent}}`);
        } else {
            lines.push(`${indent}${quote(key)}\t\t${quote(value)}`);
        }
    }
    return lines.filter((line) => line !== '').join('\n') + (depth === 0 ? '\n' : '');
}

export function setVdfPath(root, keys, value) {
    let node = root;
    for (const key of keys.slice(0, -1)) {
        const found = Object.keys(node).find((name) => name.toLowerCase() === key.toLowerCase());
        const name = found ?? key;
        if (node[name] === null || typeof node[name] !== 'object')
            node[name] = {};
        node = node[name];
    }
    const last = keys.at(-1);
    const found = Object.keys(node).find((name) => name.toLowerCase() === last.toLowerCase());
    node[found ?? last] = value;
    return root;
}
