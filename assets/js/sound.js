let ctx = null;
let stopRinging = null;
const ringtone = new Audio('assets/sounds/ring-tone-68676.mp3');
ringtone.loop = true;
ringtone.preload = 'none';

export function audioContext() {
    ctx ??= new AudioContext();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
}

/** Call from a click so later sounds are allowed to play. */
export function unlock() {
    audioContext();
    ringtone.preload = 'auto';
    ringtone.load();
}

function tone(freqs, seconds, volume) {
    const ac = audioContext();
    const gain = ac.createGain();
    const t = ac.currentTime;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(volume, t + 0.02);
    gain.gain.setValueAtTime(volume, t + seconds - 0.05);
    gain.gain.linearRampToValueAtTime(0, t + seconds);
    gain.connect(ac.destination);
    for (const f of freqs) {
        const osc = ac.createOscillator();
        osc.frequency.value = f;
        osc.connect(gain);
        osc.start(t);
        osc.stop(t + seconds);
    }
    return gain;
}

export const sound = {
    ringIncoming() {
        const buzz = () => navigator.vibrate?.([500, 250, 500]);
        buzz();
        const timer = setInterval(buzz, 2_500);
        stopRinging = () => { clearInterval(timer); navigator.vibrate?.(0); };
        ringtone.currentTime = 0;
        ringtone.play().catch(() => {}); // blocked autoplay: the dialog and title still alert
    },
    ringOutgoing() {
        this.stop();
        let gain = tone([440, 480], 1.6, 0.04);
        const timer = setInterval(() => { gain = tone([440, 480], 1.6, 0.04); }, 4_000);
        stopRinging = () => { clearInterval(timer); gain.disconnect(); };
    },
    message() { tone([660], 0.12, 0.05); },
    stop() {
        ringtone.pause();
        stopRinging?.();
        stopRinging = null;
    }
};
