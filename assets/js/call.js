import { config } from './config.js';
import { Emitter, str, uid } from './util.js';

/**
 * One call at a time, negotiated over the data channel:
 *   caller: call -> (accept) -> places the media connection
 *   callee: rings -> accept -> answers the media connection with the matching id
 * States: idle, preparing, outgoing, incoming, connecting, active, recovering.
 */
export class CallManager extends Emitter {
    state = 'idle';
    kind = null;
    caller = false;
    startedAt = 0;
    #id = null;
    #link = null;
    #timers = {};

    constructor(session, media) {
        super();
        this.session = session;
        this.media = media;
        session.on('message', msg => this.#receive(msg));
        session.on('media-call', link => this.#answer(link));
        session.on('left', ({ reason }) => {
            if (reason === 'left') this.#finish('left');
            else if (['preparing', 'outgoing', 'incoming'].includes(this.state)) this.#finish('lost');
            // An active call has its own connection and may well survive.
        });
        session.on('joined', ({ samePage }) => {
            if (!samePage) this.#finish('left');
            else if (this.state === 'recovering') this.#place();
        });
        media.on('track', track => {
            const sender = this.#link?.peerConnection?.getSenders().find(s => s.track?.kind === track.kind);
            sender?.replaceTrack(track).catch(() => this.#recover());
        });
    }

    get busy() { return this.state !== 'idle'; }

    async start(kind) {
        if (this.busy || !this.session.connected) return;
        this.kind = kind;
        this.caller = true;
        this.#id = uid();
        this.#set('preparing');
        if (!await this.media.open({ video: kind === 'video' }) || this.state !== 'preparing') return;
        if (!this.caller) return this.#confirm(); // they called while our permission prompt was open
        if (!this.session.send({ t: 'call', id: this.#id, kind })) return this.#finish('lost');
        this.#set('outgoing');
        this.#later('ring', config.ringTimeoutMs, () => this.#finish('no-answer', 'cancel'));
    }

    async accept() {
        if (this.state !== 'incoming') return;
        this.#clear('ring');
        this.#set('preparing');
        if (await this.media.open({ video: this.kind === 'video' }) && this.state === 'preparing') this.#confirm();
    }

    #confirm() {
        this.session.send({ t: 'accept', id: this.#id });
        this.#set('connecting');
        this.#later('recover', config.recoverTimeoutMs, () => this.#finish('failed', 'end'));
    }

    decline() { if (this.state === 'incoming') this.#finish('declined', 'decline'); }

    hangUp() {
        if (!this.busy) return;
        const ringing = this.caller && ['preparing', 'outgoing'].includes(this.state);
        this.#finish(ringing ? 'cancelled' : 'ended', ringing ? 'cancel' : 'end');
    }

    #receive(msg) {
        if (msg.t === 'call') return this.#invited(msg);
        if (msg.id !== this.#id || !this.busy) return;
        if (msg.t === 'accept' && this.state === 'outgoing') {
            this.#clear('ring');
            this.#set('connecting');
            this.#later('recover', config.recoverTimeoutMs, () => this.#finish('failed', 'end'));
            this.#place();
        } else if (msg.t === 'decline') this.#finish('declined');
        else if (msg.t === 'busy') this.#finish('busy');
        else if (msg.t === 'cancel') this.#finish('missed');
        else if (msg.t === 'end') this.#finish('ended');
    }

    #invited(msg) {
        const id = str(msg.id, 64);
        const kind = msg.kind === 'video' ? 'video' : 'audio';
        if (this.caller && ['preparing', 'outgoing'].includes(this.state)) {
            // Both pressed call at once. Seat a's call wins and seat b joins it.
            if (this.session.seat === 'a') return;
            this.#clear('ring');
            this.#id = id;
            this.caller = false;
            if (this.state === 'outgoing') this.#confirm();
            return;
        }
        if (this.busy) return void this.session.send({ t: 'busy', id });
        this.#id = id;
        this.kind = kind;
        this.caller = false;
        this.#set('incoming');
        this.#later('ring', config.ringTimeoutMs + 5_000, () => this.#finish('missed'));
    }

    #place() {
        if (!this.caller || !['connecting', 'recovering'].includes(this.state)) return;
        const { peer, otherId } = this.session;
        const link = peer?.open && peer.call(otherId, this.media.stream, { metadata: { callId: this.#id } });
        if (link) this.#attach(link);
        else this.#later('place', 2_000, () => this.#place());
    }

    #answer(link) {
        const expected = !this.caller && ['connecting', 'active', 'recovering'].includes(this.state);
        if (!expected || link.metadata?.callId !== this.#id) return link.close();
        link.answer(this.media.stream);
        this.#attach(link);
    }

    #attach(link) {
        const previous = this.#link;
        this.#link = link;
        previous?.close();
        const current = fn => arg => { if (this.#link === link) fn(arg); };
        link.on('stream', current(stream => this.emit('remote-stream', stream)));
        link.on('iceStateChanged', current(state => {
            if (state === 'connected' || state === 'completed') {
                this.#clear('recover');
                this.#clear('place');
                this.startedAt ||= Date.now();
                this.#set('active');
            } else if (state === 'disconnected') {
                this.#set('recovering');
                this.#armRecovery();
            }
        }));
        link.on('close', current(() => this.#recover()));
        link.on('error', current(() => this.#recover()));
    }

    #recover() {
        if (!['connecting', 'active', 'recovering'].includes(this.state)) return;
        if (this.state === 'active') this.#set('recovering');
        this.#armRecovery();
        this.#later('place', 1_500, () => this.#place());
    }

    #armRecovery() {
        if (!this.#timers.recover) this.#later('recover', config.recoverTimeoutMs, () => this.#finish('lost', 'end'));
    }

    #finish(reason, notify) {
        if (!this.busy) return;
        if (notify) this.session.send({ t: notify, id: this.#id });
        Object.keys(this.#timers).forEach(name => this.#clear(name));
        const link = this.#link;
        this.#link = null;
        link?.close();
        const summary = {
            reason, kind: this.kind, caller: this.caller,
            duration: this.startedAt ? Date.now() - this.startedAt : 0
        };
        this.startedAt = 0;
        this.#id = null;
        this.media.close();
        this.#set('idle');
        this.emit('ended', summary);
    }

    /** Packet loss (0..1) on received media since the last call, or null. */
    async loss() {
        const link = this.#link;
        if (!link?.peerConnection) return null;
        let lost = 0, received = 0;
        (await link.peerConnection.getStats()).forEach(r => {
            if (r.type === 'inbound-rtp') { lost += r.packetsLost ?? 0; received += r.packetsReceived ?? 0; }
        });
        const last = link.lcStats ?? { lost: 0, received: 0 };
        link.lcStats = { lost, received };
        const dLost = Math.max(0, lost - last.lost);
        const total = dLost + received - last.received;
        return total > 0 ? dLost / total : null;
    }

    #clear(name) {
        clearTimeout(this.#timers[name]);
        delete this.#timers[name];
    }

    #later(name, ms, fn) {
        clearTimeout(this.#timers[name]);
        this.#timers[name] = setTimeout(() => { delete this.#timers[name]; fn(); }, ms);
    }

    #set(state) {
        if (this.state === state) return;
        this.state = state;
        this.emit('state', state);
    }
}
