export class Emitter extends EventTarget {
    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
    on(type, fn) { this.addEventListener(type, e => fn(e.detail)); return this; }
}

export const $ = id => document.getElementById(id);
export const uid = () => crypto.randomUUID();
export const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

export function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', `assets/images/icons.svg#${name}`);
    svg.append(use);
    return svg;
}

export function el(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
}

// Storage can throw (private mode, blocked cookies); the app must work without it.
export const store = {
    get(area, key, fallback = null) {
        try { return JSON.parse(window[area].getItem(`lc:${key}`)) ?? fallback; } catch { return fallback; }
    },
    set(area, key, value) {
        try { window[area].setItem(`lc:${key}`, JSON.stringify(value)); } catch { /* not persisted */ }
    },
    remove(area, key) {
        try { window[area].removeItem(`lc:${key}`); } catch { /* nothing to remove */ }
    }
};

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o/1/i/l
const CODE_LENGTH = 12; // ~59 bits: the code is the only thing protecting a room

export function newRoomCode() {
    let out = '';
    while (out.length < CODE_LENGTH) {
        for (const byte of crypto.getRandomValues(new Uint8Array(24))) {
            if (byte < 248 && out.length < CODE_LENGTH) out += ALPHABET[byte % 31]; // 248 = 8 * 31, so no modulo bias
        }
    }
    return formatCode(out);
}

const formatCode = raw => raw.match(/.{4}/g).join('-');

/** Accepts a code or a full invite link. Returns the canonical code, or null. */
export function parseRoomCode(input) {
    const text = String(input).trim();
    const raw = text.slice(text.lastIndexOf('#') + 1).toLowerCase().replace(/[\s-]/g, '');
    return raw.length === CODE_LENGTH && [...raw].every(c => ALPHABET.includes(c)) ? formatCode(raw) : null;
}

export function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 ** 2) return `${Math.round(n / 1024)} KB`;
    return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

export function formatDuration(ms) {
    const s = Math.floor(ms / 1000);
    const pad = n => String(n).padStart(2, '0');
    const h = Math.floor(s / 3600);
    return `${h ? `${h}:` : ''}${h ? pad(Math.floor(s / 60) % 60) : Math.floor(s / 60)}:${pad(s % 60)}`;
}
