import { CallManager } from './call.js';
import { Chat } from './chat.js';
import { config } from './config.js';
import { LocalMedia } from './media.js';
import { RoomSession } from './session.js';
import { setInvite } from './share.js';
import { sound, unlock } from './sound.js';
import { $, formatDuration, newRoomCode, parseRoomCode, store, str } from './util.js';

const APP_NAME = 'Live Connect';
const media = new LocalMedia();
let session, call, chat;
let ticker = 0;
let unread = 0;
let wakeLock = null;
let presence = 'online';
const them = { presence: 'online', mic: false, cam: false, screen: false };

const phone = matchMedia('(max-width: 820px), (max-height: 500px)');
const myName = () => store.get('localStorage', 'name', '') || 'Guest';
const theirName = () => session?.remote?.name ?? 'Guest';
const inCall = () => ['connecting', 'active', 'recovering'].includes(call?.state);

/* ---------- Home ---------- */

function showHome() {
    const invited = parseRoomCode(location.hash);
    document.body.dataset.view = 'home';
    document.title = APP_NAME;
    $('name-input').value = store.get('localStorage', 'name', '');
    $('home-title').textContent = invited ? 'Someone is waiting for you.' : 'A private line for two.';
    $('home-lede').textContent = invited
        ? 'Add your name and join. You choose when to turn on your camera or microphone.'
        : 'Open a room, send the link to one person, then talk, share your screen or swap files. No account needed.';
    $('invited-actions').hidden = !invited;
    $('start-actions').hidden = Boolean(invited);
}

function saveName(value) {
    store.set('localStorage', 'name', value.trim().slice(0, 40));
}

function enter(code) {
    saveName($('name-input').value);
    unlock();
    // pushState does not fire hashchange, so only Back and outside links reach that listener.
    // Home always sits behind the room, so Back from an opened invite link stays in the app.
    history.replaceState(null, '', location.pathname + location.search);
    history.pushState(null, '', `#${code}`);
    openRoom(code);
}

/* ---------- Room ---------- */

function openRoom(code) {
    store.set('sessionStorage', 'room', code);
    document.body.dataset.view = 'room';
    $('room-code').textContent = code;
    setInvite(location.href, code);
    setUnread(0);
    toggleChat(matchMedia('(min-width: 1100px)').matches && !phone.matches);

    session = new RoomSession(code, () => ({ name: myName(), presence, ...mediaState() }));
    call = new CallManager(session, media);
    chat = new Chat(session);

    session.on('state', renderLink);
    session.on('joined', ({ hello, samePage }) => {
        applyPresence(hello);
        if (!samePage) {
            chat.note(`${theirName()} joined`);
            notify(`${theirName()} joined the room`);
        }
        renderLink();
    });
    session.on('left', ({ reason }) => {
        if (reason === 'left') chat.note(`${theirName()} left`);
        renderLink();
    });
    session.on('message', msg => {
        if (msg.t === 'state') { applyPresence(msg); renderTiles(); }
        if (msg.t === 'name') { session.remote.name = str(msg.name, 40).trim() || 'Guest'; renderLink(); }
    });
    session.on('rtt', renderQuality);

    chat.on('incoming', text => {
        if (document.hidden || !chatVisible()) {
            setUnread(unread + 1);
            if (!inCall()) sound.message();
            notify(`${theirName()}: ${text}`);
        }
    });
    chat.on('problem', toast);

    call.on('state', onCallState);
    call.on('ended', onCallEnded);
    call.on('remote-stream', stream => {
        const video = $('remote-video');
        video.srcObject = stream;
        applySpeaker();
        video.play().catch(err => { if (err.name === 'NotAllowedError') toast('Tap anywhere to hear the call.'); });
    });

    renderLink();
    onCallState('idle');
    session.start();
}

function closeRoom() {
    if (!session) return;
    call.hangUp();
    session.close();
    chat.destroy();
    session = call = chat = undefined;
    store.remove('sessionStorage', 'room');
    history.replaceState(null, '', location.pathname + location.search);
    showHome();
}

const mediaState = () => (inCall() ? media.state : { mic: false, cam: false, screen: false });
const shareState = () => session?.send({ t: 'state', presence, ...mediaState() });

function applyPresence(msg) {
    them.presence = ['online', 'away', 'call'].includes(msg.presence) ? msg.presence : 'online';
    for (const key of ['mic', 'cam', 'screen']) them[key] = msg[key] === true;
}

function updatePresence() {
    const away = !inCall() && (document.hidden || Date.now() - lastActive > config.awayAfterMs);
    const next = inCall() ? 'call' : away ? 'away' : 'online';
    if (next === presence) return;
    presence = next;
    shareState();
    renderTiles();
}
let lastActive = Date.now();

const LINK_TEXT = {
    connecting: ['Connecting', 'Opening the room…'],
    waiting: ['Waiting for someone', 'Send this link to one person. The room holds two.'],
    connected: ['Connected', ''],
    reconnecting: ['Reconnecting', 'The connection dropped. Trying to get it back…'],
    offline: ['Offline', 'Can’t reach the connection service. Check your internet; this keeps retrying.'],
    full: ['Room full', 'Two people are already in this room.'],
    closed: ['Closed', '']
};

function renderLink() {
    if (!session) return;
    const { state } = session;
    const [label, detail] = LINK_TEXT[state];
    document.body.dataset.link = state;
    $('link-status').textContent = label;
    $('them-detail').textContent = detail;
    $('invite').hidden = state !== 'waiting';
    $('full-actions').hidden = state !== 'full';
    $('chat-input').disabled = !chat.partner;
    $('chat-input').placeholder = !chat.partner ? 'Chat opens when they join'
        : session.connected ? `Message ${theirName()}` : 'Send for later';
    $('chat-title').textContent = session.remote?.name ?? 'Chat';
    $('attach-btn').disabled = !session.connected;
    for (const id of ['video-call-btn', 'audio-call-btn']) $(id).disabled = !session.connected;
    renderTiles();
}

const PRESENCE_TEXT = { online: 'Online', away: 'Away', call: 'In a call' };

function renderTiles() {
    if (!session) return;
    const present = session.connected || inCall();
    const live = inCall();
    const mine = mediaState();
    $('me-name').textContent = myName();
    $('me-avatar').textContent = initial(myName());
    $('me-state').textContent = live ? (mine.mic ? '' : 'Muted') : PRESENCE_TEXT[presence];
    $('them').dataset.present = present;
    $('them-name').textContent = present ? theirName() : '';
    $('them-avatar').textContent = present ? initial(theirName()) : '';
    $('them-state').textContent = !present ? '' : live ? (call.state === 'active' && !them.mic ? 'Muted' : '') : PRESENCE_TEXT[them.presence];

    const theirVideo = live && (them.cam || them.screen);
    const myVideo = live && (mine.cam || mine.screen);
    $('me').dataset.video = myVideo;
    $('them').dataset.video = theirVideo;
    $('me').dataset.mirror = mine.cam && !mine.screen;
    $('stage').dataset.layout = theirVideo || myVideo ? 'focus' : 'split';
    if ($('stage').dataset.layout === 'split') $('me').style.translate = '';
    fitRemote();
}

const initial = name => [...name.trim()][0]?.toUpperCase() ?? '?';

// Crop to fill only when both shapes agree; never crop a shared screen.
function fitRemote() {
    const v = $('remote-video');
    const tile = $('them');
    const sameShape = v.videoWidth >= v.videoHeight === tile.clientWidth >= tile.clientHeight;
    v.style.objectFit = them.screen || !sameShape ? 'contain' : 'cover';
}

/* ---------- Calls ---------- */

function onCallState(state) {
    if (state === 'incoming') document.querySelectorAll('.sheet[open]').forEach(sheet => sheet.close());
    document.body.dataset.call = state;
    const label = {
        preparing: 'Allow access to your devices',
        outgoing: `Calling ${theirName()}…`,
        connecting: 'Connecting the call…',
        recovering: 'Call interrupted. Reconnecting…'
    }[state];
    $('call-status').textContent = label ?? '';

    if (state === 'outgoing') sound.ringOutgoing();
    else if (state === 'incoming') sound.ringIncoming();
    else sound.stop();

    const dialog = $('incoming');
    if (state === 'incoming') {
        $('incoming-title').textContent = `${theirName()} is calling`;
        $('incoming-kind').textContent = call.kind === 'video' ? 'Video call' : 'Voice call';
        $('incoming-avatar').textContent = initial(theirName());
        if (!dialog.open) dialog.showModal();
        notify(`${theirName()} is calling`, true);
    } else if (dialog.open) {
        dialog.close();
    }

    clearInterval(ticker);
    if (state === 'active') {
        const tick = () => {
            const time = formatDuration(Date.now() - call.startedAt);
            $('call-status').textContent = time;
            $('return-time').textContent = `Return to call, ${time}`;
        };
        tick();
        ticker = setInterval(tick, 1_000);
    }
    if (state !== 'active') $('return-time').textContent = 'Return to call';
    if (state === 'connecting' && phone.matches) closeChat(); // bring the call to the front
    if (state === 'idle') { $('quality').hidden = true; $('remote-video').srcObject = null; }
    $('room').dataset.incall = !['idle', 'incoming'].includes(state);
    updateTitle();
    updatePresence();
    if (inCall()) shareState();
    renderTiles();
    keepAwake();
}

function onCallEnded({ reason, kind, caller, duration }) {
    const what = kind === 'video' ? 'Video call' : 'Voice call';
    const messages = {
        'no-answer': 'No answer',
        busy: `${theirName()} is on another call`,
        declined: caller ? `${theirName()} declined the call` : null,
        lost: 'The call ended because the connection was lost',
        failed: 'The call could not connect. A firewall may be blocking it.',
        left: `${theirName()} left the call`
    };
    if (messages[reason]) toast(messages[reason]);
    if (duration) chat.note(`${what}, ${formatDuration(duration)}`);
    else if (!caller && ['missed', 'cancelled', 'lost', 'left'].includes(reason)) {
        chat.note(`Missed ${what.toLowerCase()}`);
        if (document.hidden || !chatVisible()) setUnread(unread + 1);
    } else if (caller && ['no-answer', 'declined', 'busy'].includes(reason)) chat.note(`${what}, not answered`);
}

async function renderQuality(rtt) {
    const badge = $('quality');
    if (call.state !== 'active') return void (badge.hidden = true);
    const loss = await call.loss() ?? 0;
    const level = rtt > 400 || loss > 0.08 ? 1 : rtt > 200 || loss > 0.03 ? 2 : 3;
    badge.dataset.level = level;
    badge.title = `${['', 'Poor', 'Fair', 'Good'][level]} connection, ${rtt} ms delay`;
    badge.setAttribute('aria-label', badge.title);
    badge.hidden = call?.state !== 'active';
}

async function keepAwake() {
    try {
        if (inCall() && !wakeLock && !document.hidden) {
            wakeLock = await navigator.wakeLock?.request('screen');
            wakeLock?.addEventListener('release', () => { wakeLock = null; });
        }
        if (!inCall() && wakeLock) await wakeLock.release();
    } catch { wakeLock = null; } // refused on low battery
}

media.on('change', state => {
    const local = $('local-video');
    if (local.srcObject !== media.stream) local.srcObject = media.stream;
    pressed('mic-btn', state.mic, 'mic-fill', 'mic-mute-fill', 'Mute', 'Unmute');
    pressed('cam-btn', state.cam, 'camera-video-fill', 'camera-video-off-fill', 'Stop video', 'Start video');
    pressed('share-btn', state.screen, 'display', 'display', 'Stop sharing', 'Share screen');
    $('flip-btn').disabled = !state.cam;
    if (inCall()) shareState();
    renderTiles();
});

function pressed(id, on, onIcon, offIcon, onLabel, offLabel) {
    const btn = $(id);
    const label = on ? onLabel : offLabel;
    btn.dataset.on = on;
    btn.querySelector('use').setAttribute('href', `assets/images/icons.svg#${on ? onIcon : offIcon}`);
    btn.querySelector('span').textContent = label;
    btn.title = label;
}

media.on('issue', ({ kind, err }) => {
    if (kind === 'screen') {
        if (err.name !== 'NotAllowedError') toast('Screen sharing could not start.');
        return;
    }
    const device = kind === 'audioinput' ? 'microphone' : 'camera';
    const lead = kind === 'audioinput' ? 'They can’t hear you: ' : 'Continuing without video: ';
    toast(lead + ({
        NotAllowedError: `${device} access is blocked. Allow it in your browser’s site settings.`,
        NotFoundError: `no ${device} was found.`,
        NotReadableError: `another app is using your ${device}.`,
        SecurityError: 'this page must be opened over HTTPS.'
    }[err.name] ?? `your ${device} could not start.`), 7_000);
});

/* ---------- Chat panel, alerts ---------- */

const chatVisible = () => $('room').dataset.chat === 'open';

function toggleChat(open = !chatVisible()) {
    $('room').dataset.chat = open ? 'open' : 'closed';
    $('chat').inert = !open;
    $('chat-btn').setAttribute('aria-expanded', open);
    if (open) { setUnread(0); chat?.scrollToEnd(); }
}

// On phones chat is a screen of its own, so the Back button or gesture must close it.
function openChat() {
    if (chatVisible()) return;
    toggleChat(true);
    if (phone.matches) history.pushState({ chat: true }, '');
}

function closeChat() {
    if (!chatVisible()) return;
    toggleChat(false);
    if (history.state?.chat) history.back();
}

window.addEventListener('popstate', () => {
    if (phone.matches && chatVisible() && !history.state?.chat) toggleChat(false);
});

function setUnread(n) {
    unread = n;
    $('unread').textContent = n > 9 ? '9+' : n;
    $('unread').hidden = !n;
    $('chat-btn').setAttribute('aria-label', n ? `Chat, ${n} unread` : 'Chat');
    updateTitle();
}

function updateTitle() {
    document.title = call?.state === 'incoming' ? `Incoming call from ${theirName()}`
        : `${unread ? `(${unread}) ` : ''}${APP_NAME}`;
}

function toast(text, ms = 4_500) {
    const node = document.createElement('p');
    node.textContent = text;
    $('toasts').append(node);
    setTimeout(() => node.remove(), ms);
}

async function notify(body, requireInteraction = false) {
    if (!document.hidden || !store.get('localStorage', 'alerts') || window.Notification?.permission !== 'granted') return;
    const options = {
        body, requireInteraction, tag: 'live-connect', renotify: true,
        icon: 'assets/images/app/icon-192.png', data: { url: location.href }
    };
    const worker = await navigator.serviceWorker?.getRegistration();
    if (worker?.active) return worker.showNotification(APP_NAME, options).catch(() => {}); // the only way on Android
    try { new Notification(APP_NAME, options).onclick = () => window.focus(); } catch { /* unsupported */ }
}

async function clearNotifications() {
    const worker = await navigator.serviceWorker?.getRegistration();
    (await worker?.getNotifications())?.forEach(n => n.close());
}

async function copyInvite(event) {
    try {
        await navigator.clipboard.writeText(location.href);
        toast('Invite link copied');
    } catch {
        event.target.closest('div:has(.invite-link), dialog').querySelector('.invite-link').select();
        toast('Copying is blocked. The link is selected, so copy it by hand.');
    }
}

/* ---------- Settings ---------- */

const DEVICE_LABELS = { audioinput: 'Microphone', videoinput: 'Camera', audiooutput: 'Speaker' };

async function openSettings() {
    $('settings-name').value = store.get('localStorage', 'name', '');
    $('alerts-toggle').checked = Boolean(store.get('localStorage', 'alerts')) && window.Notification?.permission === 'granted';
    $('alerts-row').hidden = !('Notification' in window);
    openSheet('settings');
    await listDevices();
}

async function listDevices() {
    const devices = await navigator.mediaDevices?.enumerateDevices().catch(() => []) ?? [];
    const named = devices.filter(d => d.label && d.deviceId);
    $('devices-hint').hidden = named.length > 0;
    for (const kind of Object.keys(DEVICE_LABELS)) {
        const select = $(`device-${kind}`);
        const options = named.filter(d => d.kind === kind);
        select.closest('label').hidden = !options.length || (kind === 'audiooutput' && !('setSinkId' in HTMLMediaElement.prototype));
        select.replaceChildren(...options.map(d => new Option(d.label, d.deviceId)));
        const saved = store.get('localStorage', `device:${kind}`);
        if (options.some(d => d.deviceId === saved)) select.value = saved;
    }
}

function applySpeaker() {
    const id = store.get('localStorage', 'device:audiooutput');
    if (id) $('remote-video').setSinkId?.(id).catch(() => {});
}

function openSheet(id) {
    if (!$(id).open) $(id).showModal();
}

/* ---------- Installed app ---------- */

let installPrompt = null;
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const installButtons = document.querySelectorAll('.install');
const showInstall = on => installButtons.forEach(btn => { btn.hidden = !on; });

window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; showInstall(true); });
window.addEventListener('appinstalled', () => { installPrompt = null; showInstall(false); });
installButtons.forEach(btn => btn.addEventListener('click', async () => {
    const prompt = installPrompt;
    installPrompt = null; // a prompt can be shown once
    showInstall(false);
    await prompt?.prompt();
}));
$('ios-install').hidden = installed || !('standalone' in navigator);
navigator.serviceWorker?.register('sw.js').catch(() => {}); // the app also works without it

// iOS lays the keyboard over the page instead of resizing it, which would hide the message box.
visualViewport?.addEventListener('resize', () => {
    const covered = visualViewport.scale === 1 && window.innerHeight - visualViewport.height > 80;
    document.documentElement.style.setProperty('--app-height', covered ? `${visualViewport.height}px` : '100dvh');
    if (covered) { window.scrollTo(0, 0); chat?.scrollToEnd(); }
});

/* ---------- Draggable self view ---------- */

function enableDrag(tile) {
    let from = null;
    tile.addEventListener('pointerdown', e => {
        if ($('stage').dataset.layout !== 'focus') return;
        const [x = 0, y = 0] = (tile.style.translate || '0 0').split(' ').map(parseFloat);
        from = { x: e.clientX - x, y: e.clientY - y };
        tile.setPointerCapture(e.pointerId);
        tile.classList.add('dragging');
    });
    tile.addEventListener('pointermove', e => {
        if (from) tile.style.translate = `${e.clientX - from.x}px ${e.clientY - from.y}px`;
    });
    const drop = () => {
        if (!from) return;
        from = null;
        tile.classList.remove('dragging');
        // Settle in the nearest corner. The tile rests bottom right, so offsets are negative.
        const stage = $('stage');
        const box = tile.getBoundingClientRect();
        const area = stage.getBoundingClientRect();
        const gap = parseFloat(getComputedStyle(tile).right);
        const left = box.left + box.width / 2 < area.left + area.width / 2;
        const top = box.top + box.height / 2 < area.top + area.height / 2;
        const topGap = parseFloat(getComputedStyle(tile).scrollMarginTop) || gap;
        tile.style.translate = `${left ? -(area.width - box.width - 2 * gap) : 0}px ${top ? -(area.height - box.height - gap - topGap) : 0}px`;
    };
    tile.addEventListener('pointerup', drop);
    tile.addEventListener('pointercancel', drop);
}

/* ---------- Wiring ---------- */

const click = (id, fn) => $(id).addEventListener('click', fn);

$('start-actions').addEventListener('submit', e => {
    e.preventDefault();
    const typed = $('code-input').value.trim();
    const code = typed ? parseRoomCode(typed) : null;
    $('code-error').hidden = Boolean(code);
    $('code-input').setAttribute('aria-invalid', !code);
    if (code) enter(code);
    else $('code-input').focus();
});
click('create-btn', () => enter(newRoomCode()));
click('join-btn', () => enter(parseRoomCode(location.hash)));
click('fresh-btn', () => enter(newRoomCode()));
click('invite-btn', () => openSheet('share'));
click('invite-share', () => openSheet('share'));
document.querySelectorAll('.copy-invite').forEach(btn => btn.addEventListener('click', copyInvite));
document.querySelectorAll('.invite-link').forEach(input => input.addEventListener('focus', () => input.select()));
click('retry-btn', () => session.retry());
click('new-room-btn', () => { closeRoom(); enter(newRoomCode()); });
click('leave-btn', closeRoom);

click('video-call-btn', () => { unlock(); call.start('video'); });
click('audio-call-btn', () => { unlock(); call.start('audio'); });
click('accept-btn', () => call.accept());
click('decline-btn', () => call.decline());
document.querySelectorAll('.sheet').forEach(sheet => {
    sheet.addEventListener('click', e => { if (e.target === sheet || e.target.closest('.close-sheet')) sheet.close(); });
});
$('incoming').addEventListener('cancel', e => { e.preventDefault(); call.decline(); });
click('hangup-btn', () => call.hangUp());
click('mic-btn', () => media.toggleMic());
click('cam-btn', () => media.toggleCam());
click('share-btn', () => media.toggleShare());
click('flip-btn', () => media.flip());
$('share-btn').hidden = !navigator.mediaDevices?.getDisplayMedia;
$('flip-btn').hidden = !matchMedia('(pointer: coarse)').matches;
$('fullscreen-btn').hidden = !document.fullscreenEnabled;
click('fullscreen-btn', () => (document.fullscreenElement ? document.exitFullscreen() : $('stage').requestFullscreen()));

click('chat-btn', () => {
    if (chatVisible()) return closeChat();
    openChat();
    if (!phone.matches) $('chat-input').focus(); // on phones this would open the keyboard over the messages
});
click('chat-close', () => { closeChat(); $('chat-btn').focus(); });
click('return-btn', closeChat);
click('attach-btn', () => $('file-input').click());
$('room').addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
$('room').addEventListener('drop', e => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    openChat();
    chat.sendFiles(e.dataTransfer.files);
});

click('settings-btn', openSettings);
$('settings').addEventListener('close', () => {
    saveName($('settings-name').value);
    session?.send({ t: 'name', name: myName() });
    renderTiles();
});
for (const kind of Object.keys(DEVICE_LABELS)) {
    $(`device-${kind}`).addEventListener('change', e => {
        if (kind === 'audiooutput') { store.set('localStorage', `device:${kind}`, e.target.value); applySpeaker(); }
        else media.useDevice(kind, e.target.value);
    });
}
$('alerts-toggle').addEventListener('change', async e => {
    const allowed = e.target.checked && await Notification.requestPermission() === 'granted';
    if (e.target.checked && !allowed) toast('Notifications are blocked in your browser’s site settings.');
    e.target.checked = allowed;
    store.set('localStorage', 'alerts', allowed);
});
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if ($('settings').open) listDevices(); });

enableDrag($('me'));
$('remote-video').addEventListener('resize', fitRemote);
new ResizeObserver(fitRemote).observe($('stage'));

for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(type, () => {
        lastActive = Date.now();
        updatePresence();
        const video = $('remote-video');
        if (video.srcObject && video.paused) video.play().catch(() => {});
    });
}
setInterval(updatePresence, 30_000);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        lastActive = Date.now();
        clearNotifications();
        if (session && chatVisible()) setUnread(0);
        session?.nudge();
        keepAwake();
    }
    updatePresence();
});
window.addEventListener('online', () => session?.nudge());
window.addEventListener('pagehide', () => session?.farewell());
window.addEventListener('pageshow', e => { if (e.persisted && session) location.reload(); }); // back button: connections are dead
window.addEventListener('hashchange', () => {
    const { hash } = location;
    if (session && parseRoomCode(hash) === session.room) return;
    if (call?.busy) { // a stray Back swipe must not drop a call
        history.pushState(null, '', `#${session.room}`);
        toast('You’re in a call. End it before leaving the room.');
        return;
    }
    closeRoom();
    if (hash) history.replaceState(null, '', hash);
    showHome();
});

/* ---------- Boot ---------- */

if (!window.RTCPeerConnection || !window.Peer) {
    $('unsupported').hidden = false;
    $('home-form').hidden = true;
}
if (history.state) history.replaceState(null, '');
showHome();
const linked = parseRoomCode(location.hash);
if (linked && window.Peer && store.get('sessionStorage', 'room') === linked) openRoom(linked); // reload: go straight back in
