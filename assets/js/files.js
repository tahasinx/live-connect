import { config } from './config.js';
import { Emitter, str, uid } from './util.js';

const CHUNK = 64 * 1024;
const PREVIEWABLE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Chunked file transfer over the session's data channel, one outgoing file at a time. */
export class FileTransfers extends Emitter {
    #out = new Map();
    #in = new Map();
    #queue = Promise.resolve();

    constructor(session) {
        super();
        this.session = session;
        session.on('message', msg => this.#receive(msg));
        session.on('left', () => this.#failAll());
        session.on('joined', () => this.#failAll()); // a replaced link loses chunks in flight
    }

    offer(file) {
        const id = uid();
        const meta = { id, name: str(file.name, 200) || 'file', size: file.size, mime: file.type };
        if (!this.session.send({ t: 'file-offer', ...meta })) return null;
        this.#out.set(id, file);
        return { ...meta, url: PREVIEWABLE.includes(file.type) ? URL.createObjectURL(file) : null };
    }

    accept(id) {
        const item = this.#in.get(id);
        if (!item || item.accepted) return;
        item.accepted = true;
        this.session.send({ t: 'file-accept', id });
        this.#update(id, { status: 'active', progress: 0 });
    }

    cancel(id) {
        if (!this.#out.delete(id) && !this.#in.delete(id)) return;
        this.session.send({ t: 'file-cancel', id });
        this.#update(id, { status: 'cancelled' });
    }

    #update(id, patch) { this.emit('update', { id, ...patch }); }

    #failAll() {
        for (const id of [...this.#out.keys(), ...this.#in.keys()]) this.#update(id, { status: 'failed' });
        this.#out.clear();
        this.#in.clear();
    }

    async #sendFile(id) {
        const file = this.#out.get(id);
        if (!file) return;
        try {
            for (let offset = 0; offset < file.size; offset += CHUNK) {
                const data = await file.slice(offset, offset + CHUNK).arrayBuffer();
                if (!await this.session.drained() || !this.#out.has(id)) return;
                this.session.send({ t: 'file-chunk', id, data });
                this.#update(id, { status: 'active', progress: Math.min(1, (offset + CHUNK) / file.size) });
            }
            this.session.send({ t: 'file-end', id });
        } catch { // the file was moved or changed on disk
            this.cancel(id);
        }
    }

    #receive(msg) {
        const id = str(msg.id, 64);
        const item = this.#in.get(id);
        switch (msg.t) {
            case 'file-offer': {
                const { size } = msg;
                if (!id || this.#in.has(id)) return;
                if (!Number.isSafeInteger(size) || size < 0 || size > config.maxFileBytes) {
                    return void this.session.send({ t: 'file-cancel', id });
                }
                const file = { id, name: str(msg.name, 200) || 'file', size, mime: str(msg.mime, 100) };
                this.#in.set(id, { ...file, chunks: [], received: 0, accepted: false });
                this.emit('offer', file);
                if (size <= config.autoAcceptBytes) this.accept(id);
                return;
            }
            case 'file-accept':
                if (this.#out.has(id)) this.#queue = this.#queue.then(() => this.#sendFile(id));
                return;
            case 'file-chunk': {
                if (!item?.accepted) return;
                const bytes = msg.data instanceof ArrayBuffer ? new Uint8Array(msg.data) : msg.data;
                if (!(bytes instanceof Uint8Array) || item.received + bytes.length > item.size) return this.cancel(id);
                item.chunks.push(bytes);
                item.received += bytes.length;
                this.#update(id, { status: 'active', progress: item.received / item.size });
                return;
            }
            case 'file-end': {
                if (!item?.accepted) return;
                if (item.received !== item.size) return this.cancel(id);
                this.#in.delete(id);
                // Only known raster types keep their MIME, so a received file can never run as a page.
                const type = PREVIEWABLE.includes(item.mime) ? item.mime : 'application/octet-stream';
                const url = URL.createObjectURL(new Blob(item.chunks, { type }));
                this.#update(id, { status: 'done', url, preview: PREVIEWABLE.includes(type) });
                this.session.send({ t: 'file-done', id });
                return;
            }
            case 'file-done':
                if (this.#out.delete(id)) this.#update(id, { status: 'done' });
                return;
            case 'file-cancel':
                if (this.#out.delete(id) || this.#in.delete(id)) this.#update(id, { status: 'cancelled' });
        }
    }
}
