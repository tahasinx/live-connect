import { config } from './config.js';
import { Emitter, store, str, uid } from './util.js';

const PING_MS = 5_000;
const MAX_MISSED_PINGS = 3;
const DIAL_TIMEOUT_MS = 12_000;

/**
 * Two-seat room on top of PeerJS. Owns signalling and the data channel.
 *
 * A room has two fixed peer IDs, seat "a" and seat "b". Only seat b opens the data
 * channel, so both sides can never dial each other at once. When a arrives (or
 * returns) it "knocks", which tells b to dial straight away.
 *
 * Link states: connecting, waiting, connected, reconnecting, offline, full, closed.
 */
export class RoomSession extends Emitter {
    state = 'connecting';
    seat = null;
    peer = null;
    remote = null; // { clientId, instance, name }
    #conn = null;
    #pendingConn = null;
    #identity;
    #instance = uid();
    #timers = {};
    #attempts = { dial: 0, signal: 0 };
    #missedPings = 0;
    #releaseLock = null;

    constructor(room, getHello) {
        super();
        this.room = room;
        this.getHello = getHello;
    }

    get connected() { return this.state === 'connected'; }
    get otherId() { return this.#id(this.seat === 'a' ? 'b' : 'a'); }
    #id(seat) { return `liveconnect-${this.room.replaceAll('-', '')}-${seat}`; }

    async start() {
        this.#setState('connecting');
        await this.#loadIdentity();
        if (this.state !== 'closed') this.#claimSeat();
    }

    // The token lets a reloaded tab take its own seat back at once. A duplicated tab copies
    // sessionStorage, so a lock detects that and gives the copy an identity of its own.
    async #loadIdentity() {
        const key = `seat:${this.room}`;
        const saved = store.get('sessionStorage', key);
        const fresh = () => ({ token: uid(), clientId: uid(), seat: null });
        this.#identity = saved?.token ? saved : fresh();
        if (navigator.locks && !(await this.#lock(this.#identity.token))) {
            this.#identity = fresh();
            await this.#lock(this.#identity.token);
        }
        store.set('sessionStorage', key, this.#identity);
    }

    #lock(name) {
        return new Promise(resolve => {
            navigator.locks.request(`lc:${name}`, { ifAvailable: true }, lock => {
                resolve(Boolean(lock));
                return lock ? new Promise(release => { this.#releaseLock = release; }) : undefined;
            }).catch(() => resolve(true));
        });
    }

    #claimSeat(seats = this.#identity.seat === 'b' ? ['b', 'a'] : ['a', 'b']) {
        const [seat, ...rest] = seats;
        const peer = new window.Peer(this.#id(seat), {
            ...config.peer,
            token: this.#identity.token,
            config: { iceServers: config.iceServers },
            debug: 0
        });
        this.peer = peer;
        const current = fn => (...args) => { if (this.peer === peer && this.state !== 'closed') fn(...args); };

        peer.on('open', current(() => {
            this.seat = seat;
            this.#identity.seat = seat;
            store.set('sessionStorage', `seat:${this.room}`, this.#identity);
            this.#attempts.signal = 0;
            if (this.connected) return; // signalling came back while the direct link stayed up
            if (this.state !== 'reconnecting') this.#setState('waiting');
            if (seat === 'b') this.#dial();
            else this.#knock();
        }));

        peer.on('connection', current(conn => {
            if (conn.peer !== this.otherId) return conn.close();
            if (this.seat === 'b') {
                conn.close();
                if (conn.label === 'knock') {
                    this.#drop('lost');
                    this.#attempts.dial = 0;
                    this.#dial();
                }
                return;
            }
            this.#wire(conn);
        }));

        peer.on('call', current(call => {
            if (call.peer === this.otherId) this.emit('media-call', call);
            else call.close();
        }));

        peer.on('error', current(err => {
            if (err.type === 'unavailable-id') {
                if (this.connected) return;
                this.peer = null;
                peer.destroy();
                if (rest.length) this.#claimSeat(rest);
                else this.#setState('full');
            } else if (err.type === 'peer-unavailable') {
                this.#pendingConn?.close();
                this.#pendingConn = null;
                this.#scheduleDial();
            }
            // Other errors are followed by "disconnected" or "close".
        }));

        peer.on('disconnected', current(() => { if (!peer.destroyed) this.#recoverSignalling(); }));
        peer.on('close', current(() => this.#recoverSignalling()));
    }

    // Losing the signalling server does not affect an open direct link, so nothing is torn down here.
    #recoverSignalling() {
        if (!this.connected && this.state !== 'reconnecting') this.#setState('offline');
        this.#later('signal', this.#backoff('signal'), () => {
            if (this.peer && !this.peer.destroyed) {
                if (this.peer.disconnected) this.peer.reconnect();
            } else {
                this.#claimSeat();
            }
        });
    }

    #knock() {
        const conn = this.peer.connect(this.otherId, { label: 'knock' });
        setTimeout(() => conn?.close(), 4_000);
    }

    #dial() {
        clearTimeout(this.#timers.dial);
        if (this.seat !== 'b' || this.connected || !this.peer?.open) return;
        this.#pendingConn?.close();
        const conn = this.peer.connect(this.otherId, { label: 'main', reliable: true });
        if (!conn) return this.#scheduleDial();
        this.#pendingConn = conn;
        this.#wire(conn);
        this.#later('dial', DIAL_TIMEOUT_MS, () => {
            if (this.#pendingConn !== conn) return;
            this.#pendingConn = null;
            conn.close();
            this.#scheduleDial();
        });
    }

    #scheduleDial() {
        if (this.seat === 'b' && !this.connected) this.#later('dial', this.#backoff('dial'), () => this.#dial());
    }

    #wire(conn) {
        conn.on('open', () => {
            if (this.state === 'closed') return conn.close();
            const previous = this.#conn;
            this.#conn = conn;
            if (this.#pendingConn === conn) this.#pendingConn = null;
            clearTimeout(this.#timers.dial);
            previous?.close();
            this.#missedPings = 0;
            this.#raw({ t: 'hello', clientId: this.#identity.clientId, instance: this.#instance, ...this.getHello() });
            clearInterval(this.#timers.ping);
            this.#timers.ping = setInterval(() => this.#ping(), PING_MS);
        });
        conn.on('data', msg => { if (conn === this.#conn) this.#receive(msg); });
        const lost = () => {
            if (conn === this.#conn) this.#drop('lost');
            else if (conn === this.#pendingConn) { this.#pendingConn = null; this.#scheduleDial(); }
        };
        conn.on('close', lost);
        conn.on('error', lost);
    }

    #receive(msg) {
        if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
        this.#missedPings = 0;
        if (msg.t === 'ping') return void this.#raw({ t: 'pong', at: msg.at });
        if (msg.t === 'pong') return void this.emit('rtt', Math.round(performance.now() - msg.at));
        if (msg.t === 'bye') return this.#drop('left');
        if (msg.t === 'hello') {
            const last = this.remote;
            this.remote = {
                clientId: str(msg.clientId, 64),
                instance: str(msg.instance, 64),
                name: str(msg.name, 40).trim() || 'Guest'
            };
            this.#attempts.dial = 0;
            clearTimeout(this.#timers.grace);
            this.#setState('connected');
            this.emit('joined', {
                hello: msg,
                samePerson: last?.clientId === this.remote.clientId,
                samePage: last?.instance === this.remote.instance
            });
            return;
        }
        if (this.connected) this.emit('message', msg);
    }

    #ping() {
        if (this.#missedPings >= MAX_MISSED_PINGS) return this.#drop('lost');
        this.#missedPings++;
        this.#raw({ t: 'ping', at: performance.now() });
    }

    #drop(reason) {
        const conn = this.#conn;
        if (!conn) return;
        const wasConnected = this.connected;
        this.#conn = null;
        clearInterval(this.#timers.ping);
        conn.close();
        if (this.state === 'closed') return;
        this.#setState(reason === 'left' ? 'waiting' : 'reconnecting');
        if (wasConnected) this.emit('left', { reason });
        if (reason === 'lost') {
            this.#later('grace', 45_000, () => { if (this.state === 'reconnecting') this.#setState('waiting'); });
        }
        this.#scheduleDial();
    }

    #raw(msg) {
        if (!this.#conn?.open) return false;
        try { this.#conn.send(msg); return true; } catch { return false; }
    }

    send(msg) { return this.connected && this.#raw(msg); }

    /** Resolves true once the channel has room, false if the link went away. */
    async drained(limit = 512 * 1024) {
        const channel = this.#conn?.dataChannel;
        if (!channel || !this.connected) return false;
        while (channel.bufferedAmount > limit) {
            channel.bufferedAmountLowThreshold = limit / 2;
            await new Promise(resolve => {
                channel.addEventListener('bufferedamountlow', resolve, { once: true });
                setTimeout(resolve, 1_000);
            });
            if (this.#conn?.dataChannel !== channel) return false;
        }
        return this.connected;
    }

    /** Retry right away, e.g. when the network returns or the tab wakes up. */
    nudge() {
        if (['closed', 'full', 'connected'].includes(this.state)) return;
        this.#attempts = { dial: 0, signal: 0 };
        if (this.peer?.open) this.seat === 'b' ? this.#dial() : this.#knock();
        else if (this.peer?.destroyed || this.peer?.disconnected) this.#recoverSignalling();
    }

    retry() {
        if (this.state !== 'full') return;
        this.#setState('connecting');
        this.#claimSeat();
    }

    farewell() { this.#raw({ t: 'bye' }); }

    close() {
        if (this.state === 'closed') return;
        this.farewell();
        this.#setState('closed');
        Object.values(this.#timers).forEach(clearTimeout);
        const { peer } = this;
        setTimeout(() => peer?.destroy(), 250); // let "bye" leave the buffer
        store.remove('sessionStorage', `seat:${this.room}`);
        this.#releaseLock?.();
    }

    #later(name, ms, fn) {
        clearTimeout(this.#timers[name]);
        this.#timers[name] = setTimeout(() => { if (this.state !== 'closed') fn(); }, ms);
    }

    #backoff(kind) {
        const base = Math.min(1_000 * 2 ** this.#attempts[kind]++, 15_000);
        return base * (0.8 + Math.random() * 0.4);
    }

    #setState(state) {
        if (this.state === 'closed' || this.state === state) return;
        this.state = state;
        this.emit('state', state);
    }
}
