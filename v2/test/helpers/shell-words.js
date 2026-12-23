export function splitShellWords(text) {
    const words = [];
    let current = '';
    let inWord = false;
    let index = 0;
    while (index < text.length) {
        const char = text[index];
        if (char === "'") {
            const end = text.indexOf("'", index + 1);
            if (end === -1)
                throw new Error(`unterminated single quote at ${index}`);
            current += text.slice(index + 1, end);
            inWord = true;
            index = end + 1;
            continue;
        }
        if (char === '"') {
            inWord = true;
            index += 1;
            while (index < text.length && text[index] !== '"') {
                if (text[index] === '\\' && '"\\$`\n'.includes(text[index + 1])) {
                    current += text[index + 1];
                    index += 2;
                    continue;
                }
                if (text[index] === '$' || text[index] === '`')
                    throw new Error(`expansion inside double quotes at ${index}; fixture cannot be split literally`);
                current += text[index];
                index += 1;
            }
            if (text[index] !== '"')
                throw new Error('unterminated double quote');
            index += 1;
            continue;
        }
        if (char === '\\') {
            current += text[index + 1];
            index += 2;
            inWord = true;
            continue;
        }
        if (/\s/.test(char)) {
            if (inWord) {
                words.push(current);
                current = '';
                inWord = false;
            }
            index += 1;
            continue;
        }
        if ('$`;&|<>(){}*?[]!#~'.includes(char))
            throw new Error(`unsupported shell syntax ${JSON.stringify(char)} at ${index}`);
        current += char;
        inWord = true;
        index += 1;
    }
    if (inWord)
        words.push(current);
    return words;
}

export function collapseSpaces(script) {
    return script.replace(/ {2,}/g, ' ').trim();
}
