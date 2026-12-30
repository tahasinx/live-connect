import { config } from './config.js';
import { FileTransfers } from './files.js';
import { $, Emitter, el, formatBytes, icon, store, str, uid } from './util.js';

const MAX_TEXT = 4000;
const MAX_HISTORY = 300;
const TICKS = { queued: ['clock', 'Waiting to send'], sent: ['check2', 'Sent'], delivered: ['check2-all', 'Delivered'], failed: ['exclamation-circle', 'Not delivered'] };
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

/** Chat log and composer. Text is kept for this tab only, so a reload does not lose it. */
export class Chat extends Emitter {
    #items = new Map();
    #log = $('chat-log');
    #input = $('chat-input');
    #typingSentAt = 0;
    #typingTimer = 0;
    #abort = new AbortController();

    constructor(session) {
        super();
        this.session = session;
        this.key = `chat:${session.room}`;
        const saved = store.get('sessionStorage', this.key, {});
        this.partner = saved.partner ?? null;
        this.#log.replaceChildren();
        for (const item of saved.items ?? []) this.#add(item, true);

        this.files = new FileTransfers(session);
        this.files.on('offer', file => this.#add({ ...file, kind: 'file', from: 'them', ts: Date.now(), status: 'offered' }));
        this.files.on('update', ({ id, ...patch }) => this.#patch(id, patch));

        session.on('message', msg => this.#receive(msg));
        session.on('joined', ({ hello }) => this.#flush(str(hello.clientId, 64)));
        session.on('left', () => this.#showTyping(false));

        const on = (node, type, fn) => node.addEventListener(type, fn, { signal: this.#abort.signal });
        on($('chat-form'), 'submit', e => { e.preventDefault(); this.#submit(); });
        on(this.#input, 'keydown', e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.#submit(); }
        });
        on(this.#input, 'input', () => { this.#resize(); this.#sendTyping(); });
        on(this.#input, 'paste', e => {
            if (e.clipboardData.files.length) { e.preventDefault(); this.sendFiles(e.clipboardData.files); }
        });
        on($('file-input'), 'change', e => { this.sendFiles(e.target.files); e.target.value = ''; });
        this.#refreshEmpty();
    }

    destroy() {
        this.#abort.abort();
        store.remove('sessionStorage', this.key);
        for (const { item } of this.#items.values()) if (item.url) URL.revokeObjectURL(item.url);
        this.#log.replaceChildren();
    }

    note(text) { this.#add({ id: uid(), kind: 'note', text, ts: Date.now() }); }

    sendFiles(files) {
        if (!this.session.connected) return this.emit('problem', 'Files can be sent once the other person is here.');
        for (const file of files) {
            if (file.size > config.maxFileBytes) {
                this.emit('problem', `${file.name} is larger than ${formatBytes(config.maxFileBytes)}.`);
                continue;
            }
            const sent = this.files.offer(file);
            if (sent) this.#add({ ...sent, preview: Boolean(sent.url), kind: 'file', from: 'me', ts: Date.now(), status: 'offered' });
        }
    }

    #submit() {
        const text = this.#input.value.trim();
        if (!text || !this.partner) return;
        this.#input.value = '';
        this.#resize();
        this.#typingSentAt = 0;
        const item = { id: uid(), kind: 'text', from: 'me', text, ts: Date.now(), to: this.partner, status: 'queued' };
        if (this.session.send({ t: 'text', id: item.id, text })) item.status = 'sent';
        this.#add(item);
    }

    // Unconfirmed messages are repeated to the person they were written for, never to someone else.
    #flush(clientId) {
        this.partner = clientId;
        for (const { item } of this.#items.values()) {
            if (item.kind !== 'text' || item.from !== 'me' || !['queued', 'sent'].includes(item.status)) continue;
            if (item.to !== clientId) this.#patch(item.id, { status: 'failed' });
            else if (this.session.send({ t: 'text', id: item.id, text: item.text })) this.#patch(item.id, { status: 'sent' });
        }
        this.#save();
    }

    #receive(msg) {
        if (msg.t === 'text') {
            const id = str(msg.id, 64);
            const text = str(msg.text, MAX_TEXT);
            if (!id || !text) return;
            this.session.send({ t: 'ack', id });
            this.#showTyping(false);
            if (this.#items.has(id)) return; // a repeat whose ack was lost
            this.#add({ id, kind: 'text', from: 'them', text, ts: Date.now() });
            this.emit('incoming', text);
        } else if (msg.t === 'ack') {
            const found = this.#items.get(msg.id)?.item;
            if (found?.from === 'me' && found.kind === 'text') this.#patch(msg.id, { status: 'delivered' });
        } else if (msg.t === 'typing') {
            this.#showTyping(true);
        } else if (msg.t === 'file-offer') {
            this.emit('incoming', `File: ${str(msg.name, 200)}`);
        }
    }

    #sendTyping() {
        if (!this.#input.value || Date.now() - this.#typingSentAt < 2_000) return;
        this.#typingSentAt = Date.now();
        this.session.send({ t: 'typing' });
    }

    #showTyping(on) {
        clearTimeout(this.#typingTimer);
        $('typing').textContent = on ? `${this.session.remote?.name ?? 'They'} is typing…` : '';
        if (on) this.#typingTimer = setTimeout(() => this.#showTyping(false), 3_500);
    }

    #resize() {
        this.#input.style.height = 'auto';
        this.#input.style.height = `${Math.min(this.#input.scrollHeight, 140)}px`;
    }

    #add(item, restoring = false) {
        const pinned = this.#log.scrollHeight - this.#log.scrollTop - this.#log.clientHeight < 80;
        const node = this.#render(item);
        this.#items.set(item.id, { item, node });
        this.#log.append(node);
        if (this.#items.size > MAX_HISTORY) {
            const [oldId, old] = this.#items.entries().next().value;
            if (old.item.url) URL.revokeObjectURL(old.item.url);
            old.node.remove();
            this.#items.delete(oldId);
        }
        if (restoring || pinned || item.from === 'me') this.scrollToEnd();
        if (!restoring) { this.#save(); this.#refreshEmpty(); }
    }

    scrollToEnd() { this.#log.scrollTop = this.#log.scrollHeight; }

    #patch(id, patch) {
        const entry = this.#items.get(id);
        if (!entry) return;
        const progressOnly = entry.item.status === patch.status && patch.progress !== undefined;
        Object.assign(entry.item, patch);
        if (progressOnly) { // avoid rebuilding the row for every chunk
            entry.node.querySelector('progress').value = patch.progress;
            return;
        }
        const node = this.#render(entry.item);
        entry.node.replaceWith(node);
        entry.node = node;
        if (entry.item.kind === 'text') this.#save();
    }

    #save() {
        const items = [...this.#items.values()].map(e => e.item).filter(i => i.kind !== 'file').slice(-200);
        store.set('sessionStorage', this.key, { partner: this.partner, items });
    }

    #refreshEmpty() { $('chat-empty').hidden = this.#items.size > 0; }

    #render(item) {
        if (item.kind === 'note') return el('p', 'note', item.text);
        const body = item.kind === 'file' ? this.#renderFile(item) : el('p', 'bubble', ...linkify(item.text));
        const meta = el('span', 'meta', time.format(item.ts));
        if (item.from === 'me' && item.kind === 'text') {
            const [name, label] = TICKS[item.status];
            meta.append(icon(name), el('span', 'sr-only', label));
            meta.title = label;
            meta.dataset.status = item.status;
        }
        return el('div', `message from-${item.from === 'me' ? 'me' : 'them'}`, body, meta);
    }

    #renderFile(item) {
        const mine = item.from === 'me';
        const open = ['offered', 'active'].includes(item.status);
        const status = {
            offered: mine ? 'Waiting for them to accept' : formatBytes(item.size),
            active: formatBytes(item.size),
            done: mine ? `${formatBytes(item.size)}, delivered` : formatBytes(item.size),
            cancelled: 'Cancelled',
            failed: 'Connection lost. Send it again.'
        }[item.status];
        const card = el('div', 'bubble file');
        if (item.preview && item.url && item.status !== 'cancelled') {
            const img = el('img', 'thumb');
            img.src = item.url;
            img.alt = item.name;
            card.append(img);
        }
        const actions = el('span', 'file-actions');
        if (item.status === 'offered' && !mine) actions.append(action('download', `Accept ${item.name}`, () => this.files.accept(item.id)));
        if (item.status === 'done' && !mine) {
            const link = el('a', 'mini-btn', icon('download'));
            link.href = item.url;
            link.download = item.name;
            link.setAttribute('aria-label', `Save ${item.name}`);
            actions.append(link);
        }
        if (open) actions.append(action('x-lg', `Cancel ${item.name}`, () => this.files.cancel(item.id)));
        card.append(el('div', 'file-row', icon('file-earmark'), el('span', 'file-text', el('b', '', item.name), el('small', '', status)), actions));
        if (item.status === 'active') {
            const bar = el('progress');
            bar.max = 1;
            bar.value = item.progress ?? 0;
            bar.setAttribute('aria-label', `Transfer of ${item.name}`);
            card.append(bar);
        }
        return card;
    }
}

function action(name, label, onClick) {
    const btn = el('button', 'mini-btn', icon(name));
    btn.type = 'button';
    btn.setAttribute('aria-label', label);
    btn.addEventListener('click', onClick);
    return btn;
}

function linkify(text) {
    return text.split(/(https?:\/\/[^\s<>"]+)/g).map(part => {
        if (!/^https?:\/\//.test(part) || !URL.canParse?.(part)) return part;
        const a = el('a', '', part);
        a.href = part;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        return a;
    });
}
