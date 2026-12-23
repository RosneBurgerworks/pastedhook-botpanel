const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export function bashDoubleQuoteEscape(value) {
    return String(value).replace(/(["\\$`])/g, '\\$1');
}

export function shellWord(value) {
    const text = String(value);
    return SAFE_WORD.test(text) ? text : shellQuote(text);
}

export function splitOptions(text) {
    return String(text ?? '').split(/\s+/).filter(Boolean);
}
