import { audioContext } from './sound.js';
import { Emitter, store } from './util.js';

const stop = track => { if (track) { track.onended = null; track.stop(); } };

function silentTrack() {
    return audioContext().createMediaStreamDestination().stream.getAudioTracks()[0];
}

function blankTrack() {
    const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
    canvas.getContext('2d').fillRect(0, 0, 320, 180);
    return canvas.captureStream(1).getVideoTracks()[0];
}

/**
 * Local audio and video for one call. The outgoing stream always carries exactly one audio
 * and one video track (placeholders when a source is off), so camera, screen and device
 * changes are a replaceTrack() and never need a renegotiation.
 */
export class LocalMedia extends Emitter {
    stream = null;
    micOn = false;
    camOn = false;
    sharing = false;
    #facing = 'user';
    #camera = null;
    #screen = null;
    #hasMic = false;
    #generation = 0;
    #queue = Promise.resolve();

    get state() { return { mic: this.micOn, cam: this.camOn, screen: this.sharing }; }
    get active() { return Boolean(this.stream); }

    #constraints(kind) {
        const id = store.get('localStorage', `device:${kind}`);
        const device = id ? { deviceId: { ideal: id } } : {};
        return kind === 'audioinput'
            ? { ...device, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
            : { ...(id ? device : { facingMode: this.#facing }), width: { ideal: 1280 }, height: { ideal: 720 } };
    }

    async #capture(kind) {
        if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('Needs HTTPS', 'SecurityError');
        const audio = kind === 'audioinput';
        const stream = await navigator.mediaDevices.getUserMedia(
            audio ? { audio: this.#constraints(kind) } : { video: this.#constraints(kind) }
        );
        return stream.getTracks()[0];
    }

    /** Opens what it can. A missing or refused device reports an issue; it never blocks the call. */
    async open({ video }) {
        const generation = ++this.#generation;
        const attempt = kind => this.#capture(kind).catch(err => {
            if (generation === this.#generation) this.emit('issue', { kind, err });
            return null;
        });
        const mic = await attempt('audioinput');
        const cam = video && generation === this.#generation ? await attempt('videoinput') : null;
        if (generation !== this.#generation) { stop(mic); stop(cam); return false; }

        this.stream = new MediaStream([mic ?? silentTrack(), cam ?? blankTrack()]);
        this.#hasMic = this.micOn = Boolean(mic);
        this.#setCamera(cam);
        this.#changed();
        return true;
    }

    close() {
        this.#generation++;
        this.stream?.getTracks().forEach(stop);
        stop(this.#camera);
        stop(this.#screen);
        this.stream = this.#camera = this.#screen = null;
        this.micOn = this.camOn = this.sharing = this.#hasMic = false;
        this.#changed();
    }

    // Toggles run one at a time so quick double clicks cannot leave two cameras open.
    #serial(kind, fn) {
        const generation = this.#generation;
        const run = async () => {
            if (generation !== this.#generation || !this.stream) return;
            const alive = () => generation === this.#generation;
            try { await fn(alive); } catch (err) { if (alive()) this.emit('issue', { kind, err }); }
        };
        this.#queue = this.#queue.then(run);
        return this.#queue;
    }

    toggleMic() {
        return this.#serial('audioinput', async alive => {
            if (!this.#hasMic) {
                const track = await this.#capture('audioinput');
                if (!alive()) return stop(track);
                this.#hasMic = this.micOn = true;
                this.#swap(track);
            } else {
                this.micOn = !this.micOn;
                this.stream.getAudioTracks()[0].enabled = this.micOn;
            }
            this.#changed();
        });
    }

    toggleCam() {
        return this.#serial('videoinput', async alive => {
            if (this.camOn) {
                stop(this.#camera); // really off: the camera light goes out
                this.#setCamera(null);
            } else {
                const track = await this.#capture('videoinput');
                if (!alive()) return stop(track);
                this.#setCamera(track);
            }
            this.#showBestVideo();
        });
    }

    flip() {
        return this.#serial('videoinput', async alive => {
            if (!this.camOn) return;
            this.#facing = this.#facing === 'user' ? 'environment' : 'user';
            store.remove('localStorage', 'device:videoinput');
            await this.#restartCamera(alive);
        });
    }

    toggleShare() {
        return this.#serial('screen', async alive => {
            if (this.sharing) return this.#endShare();
            const display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } } });
            const track = display.getVideoTracks()[0];
            if (!alive()) return stop(track);
            track.contentHint = 'detail';
            track.onended = () => { if (this.#screen === track) this.#endShare(); };
            this.#screen = track;
            this.sharing = true;
            this.#showBestVideo();
        });
    }

    useDevice(kind, id) {
        store.set('localStorage', `device:${kind}`, id);
        if (!this.stream) return;
        return this.#serial(kind, async alive => {
            if (kind === 'videoinput' && this.camOn) return this.#restartCamera(alive);
            if (kind !== 'audioinput' || !this.#hasMic) return;
            const track = await this.#capture(kind);
            if (!alive()) return stop(track);
            track.enabled = this.micOn;
            this.#swap(track);
        });
    }

    // Phones refuse a second camera while one is open, so the old one stops first.
    async #restartCamera(alive) {
        stop(this.#camera);
        this.#setCamera(null);
        try {
            const track = await this.#capture('videoinput');
            if (!alive()) return stop(track);
            this.#setCamera(track);
        } finally {
            if (alive()) this.#showBestVideo();
        }
    }

    #setCamera(track) {
        this.#camera = track;
        this.camOn = Boolean(track);
        if (track) {
            track.onended = () => { // unplugged, or permission revoked
                if (this.#camera !== track) return;
                this.#setCamera(null);
                this.#showBestVideo();
            };
        }
    }

    #endShare() {
        stop(this.#screen);
        this.#screen = null;
        this.sharing = false;
        this.#showBestVideo();
    }

    #showBestVideo() {
        if (!this.stream) return;
        this.#swap(this.#screen ?? this.#camera ?? blankTrack());
        this.#changed();
    }

    #swap(track) {
        const old = this.stream.getTracks().find(t => t.kind === track.kind);
        if (old === track) return;
        this.stream.removeTrack(old);
        this.stream.addTrack(track);
        if (old !== this.#camera && old !== this.#screen) stop(old); // the camera keeps running under a share
        this.emit('track', track);
    }

    #changed() { this.emit('change', this.state); }
}
