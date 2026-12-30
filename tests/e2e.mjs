// Runs two real Chrome profiles against a local PeerJS server: npm install && npm test
// CHROME=/path/to/chrome uses an installed browser; SHOTS=dir saves screenshots.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg' };
const web = createServer(async (req, res) => {
    try {
        const path = normalize(new URL(req.url, 'http://x').pathname);
        let body = await readFile(join(root, path === '/' ? 'index.html' : path));
        if (path === '/') body = String(body).replace('wss://0.peerjs.com', 'ws://localhost:9100 http://localhost:9100');
        if (path.endsWith('/config.js')) {
            body = String(body).replace('peer: {}', "peer: { host: 'localhost', port: 9100, path: '/', secure: false }")
                .replace(/iceServers: \[[\s\S]*?\n {4}\]/, 'iceServers: []').replace('35_000', '4_000');
        }
        res.writeHead(200, { 'content-type': types[path === '/' ? '.html' : extname(path)] ?? 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
}).listen(8100, '127.0.0.1');
// A separate process, so an outage can cut open sockets the way a real one does.
let signalling;
const startSignalling = () => new Promise(resolve => {
    const code = "import { PeerServer } from 'peer'; PeerServer({ host: '127.0.0.1', port: 9100, path: '/' }, () => console.log('up'))";
    signalling = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: root });
    signalling.stdout.once('data', resolve);
});
await startSignalling();

const browser = await chromium.launch({
    executablePath: process.env.CHROME || undefined,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen',
        '--disable-features=WebRtcHideLocalIpsWithMdns', '--no-sandbox']
});
const problems = [];
async function person(name, url = 'http://localhost:8100/', options = {}) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 760 }, permissions: ['camera', 'microphone'], ...options });
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${name}: ${e.message}`));
    page.on('console', m => { if (/Content Security Policy|Uncaught/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
    await page.goto(url);
    await page.fill('#name-input', name);
    return page;
}
const link = (page, state, timeout = 15_000) => page.waitForSelector(`body[data-link=${state}]`, { timeout });
const callState = (page, state, timeout = 15_000) => page.waitForSelector(`body[data-call=${state}]`, { timeout });
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };
const openChat = async page => { if (await page.getAttribute('#room', 'data-chat') !== 'open') await page.click('#chat-btn'); };
const say = async (page, text) => { await page.fill('#chat-input', text); await page.press('#chat-input', 'Enter'); };
const playing = page => page.waitForFunction(() => { const v = document.querySelector('#remote-video'); return v.videoWidth > 320 && v.currentTime > 0; }, null, { timeout: 15_000 });

let failed = 0;
async function test(name, fn) {
    try { await fn(); console.log(`ok    ${name}`); }
    catch (err) { failed++; console.log(`FAIL  ${name}\n      ${err.message.split('\n').slice(0, 8).join('\n      ')}`); }
}

let ann, ben, url;

await test('opens a room without asking for a camera', async () => {
    ann = await person('Ann');
    await shot(ann, 'home');
    await ann.click('#create-btn');
    await link(ann, 'waiting');
    url = ann.url();
    assert.match(url, /#[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    assert.equal(await ann.evaluate(() => document.querySelector('#local-video').srcObject), null);
    await shot(ann, 'waiting');
});
await test('rejects a bad room code', async () => {
    const page = await person('X');
    await page.fill('#code-input', 'nope');
    await page.click('#start-actions [type=submit]');
    assert.ok(await page.isVisible('#code-error'));
    await page.context().close();
});
await test('second person joins from the link', async () => {
    ben = await person('Ben', url);
    await shot(ben, 'invited');
    await ben.click('#join-btn');
    await Promise.all([link(ann, 'connected'), link(ben, 'connected')]);
    assert.equal(await ann.textContent('#them-name'), 'Ben');
    assert.equal(await ben.textContent('#them-name'), 'Ann');
});
await test('third person is told the room is full', async () => {
    const eve = await person('Eve', url);
    await eve.click('#join-btn');
    await link(eve, 'full');
    await shot(eve, 'full');
    await eve.context().close();
    assert.equal(await ann.getAttribute('body', 'data-link'), 'connected');
});
await test('chat delivers, escapes HTML and shows receipts', async () => {
    await openChat(ann); await openChat(ben);
    await say(ann, '<img src=x onerror=alert(1)> see https://example.com/a');
    await ben.waitForSelector('.from-them .bubble');
    assert.equal(await ben.locator('.from-them img').count(), 0);
    assert.equal(await ben.getAttribute('.from-them a', 'href'), 'https://example.com/a');
    await ann.waitForSelector('.meta[data-status=delivered]');
});
await test('files arrive intact; large ones wait for acceptance', async () => {
    const small = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7) % 256));
    await ann.setInputFiles('#file-input', { name: 'data.bin', mimeType: 'text/html', buffer: small });
    const save = ben.locator('.from-them a[download="data.bin"]');
    await save.waitFor();
    const [download] = await Promise.all([ben.waitForEvent('download'), save.click()]);
    assert.deepEqual(await readFile(await download.path()), small);
    const large = Buffer.alloc(12 * 1024 * 1024, 5);
    await ben.setInputFiles('#file-input', { name: 'large.bin', mimeType: '', buffer: large });
    await ann.click('[aria-label="Accept large.bin"]');
    const done = ann.locator('a[download="large.bin"]');
    await done.waitFor({ timeout: 40_000 });
    const [big] = await Promise.all([ann.waitForEvent('download'), done.click()]);
    assert.deepEqual(await readFile(await big.path()), large);
});
await test('video call: ring, accept, media both ways', async () => {
    await ann.click('#video-call-btn');
    await callState(ann, 'outgoing');
    await callState(ben, 'incoming');
    await shot(ben, 'incoming');
    await ben.click('#accept-btn');
    await Promise.all([callState(ann, 'active'), callState(ben, 'active'), playing(ann), playing(ben)]);
    await ann.waitForTimeout(1_500);
    await shot(ann, 'call');
});
await test('camera, mute and screen share reach the other side', async () => {
    await ann.click('#cam-btn');
    await ben.waitForSelector('#them[data-video=false]');
    await ann.click('#mic-btn');
    await ben.waitForFunction(() => document.querySelector('#them-state').textContent === 'Muted');
    await ann.click('#cam-btn');
    await ben.waitForSelector('#them[data-video=true]');
    await playing(ben);
    await ann.click('#mic-btn');
    // Headless Chrome has no screen to pick, so stand in a canvas for the capture.
    await ann.evaluate(() => {
        const c = Object.assign(document.createElement('canvas'), { width: 1000, height: 400 });
        const g = c.getContext('2d');
        setInterval(() => { g.fillStyle = `hsl(${Date.now() / 20 % 360} 50% 50%)`; g.fillRect(0, 0, 1000, 400); }, 60);
        navigator.mediaDevices.getDisplayMedia = async () => c.captureStream(15);
    });
    await ann.click('#share-btn');
    await ben.waitForFunction(() => { const v = document.querySelector('#remote-video'); return Math.abs(v.videoWidth / v.videoHeight - 2.5) < 0.1 && v.style.objectFit === 'contain'; }, null, { timeout: 15_000 });
    await ann.click('#share-btn');
    await ben.waitForFunction(() => document.querySelector('#remote-video').style.objectFit === 'cover');
});
await test('call and chat survive a signalling outage', async () => {
    signalling.kill('SIGKILL');
    await ann.waitForTimeout(4_000);
    assert.equal(await ann.getAttribute('body', 'data-call'), 'active');
    await say(ben, 'still here');
    await ann.waitForFunction(() => document.querySelector('#chat-log').textContent.includes('still here'));
});
await test('hanging up ends it on both sides and releases the camera', async () => {
    const track = await ann.evaluateHandle(() => document.querySelector('#local-video').srcObject.getVideoTracks()[0]);
    await ann.click('#hangup-btn');
    await Promise.all([callState(ann, 'idle'), callState(ben, 'idle')]);
    assert.equal(await track.evaluate(t => t.readyState), 'ended');
    await shot(ann, 'after-call');
});
await startSignalling();
await test('recovers after signalling returns; decline, no answer, simultaneous calls', async () => {
    await ann.waitForTimeout(9_000);
    await ben.click('#audio-call-btn');
    await callState(ann, 'incoming');
    await ann.click('#decline-btn');
    await callState(ben, 'idle');
    await ben.click('#audio-call-btn');
    await callState(ann, 'incoming');
    await callState(ben, 'idle', 8_000);
    await callState(ann, 'idle');
    await Promise.all([ann.click('#audio-call-btn'), ben.click('#audio-call-btn')]);
    await Promise.all([callState(ann, 'active'), callState(ben, 'active')]);
    await shot(ann, 'voice');
    await ben.click('#hangup-btn');
    await callState(ann, 'idle');
});
await test('reload rejoins, keeps history, and queued messages arrive', async () => {
    await ben.goto('about:blank');
    await link(ann, 'waiting');
    await say(ann, 'read this later');
    await ann.waitForSelector('.meta[data-status=queued]');
    await ben.goBack();
    await Promise.all([link(ann, 'connected', 25_000), link(ben, 'connected', 25_000)]);
    await ben.waitForFunction(() => /still here[\s\S]*read this later/.test(document.querySelector('#chat-log').textContent));
    await ann.reload(); // the other seat
    await Promise.all([link(ann, 'connected', 25_000), link(ben, 'connected', 25_000)]);
});
await test('a stranger never receives messages queued for someone else', async () => {
    await ben.click('#leave-btn');
    await link(ann, 'waiting');
    await say(ann, 'only for ben');
    const cat = await person('Cat', url);
    await cat.click('#join-btn');
    await link(cat, 'connected');
    await ann.waitForSelector('.meta[data-status=failed]');
    assert.ok(!(await cat.textContent('#chat-log')).includes('only for ben'));
    await cat.context().close();
});
await test('call works with camera and microphone blocked, on a phone', async () => {
    await link(ann, 'waiting', 30_000);
    const dee = await person('Dee', url, { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
    await shot(dee, 'phone-home');
    await dee.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError'); }; });
    await dee.click('#join-btn');
    await link(dee, 'connected');
    await shot(dee, 'phone-room');
    await ann.click('#video-call-btn');
    await callState(dee, 'incoming');
    await dee.click('#accept-btn');
    await Promise.all([callState(dee, 'active'), playing(dee)]);
    await dee.waitForTimeout(800);
    await shot(dee, 'phone-call');
    for (const width of [390, 320]) {
        await dee.setViewportSize({ width, height: 700 });
        assert.ok(await dee.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `overflow at ${width}`);
    }
    await dee.click('#chat-btn');
    await shot(dee, 'phone-chat');
});
await test('a crashed browser mid-call is noticed, and the call ends', async () => {
    const solo = await person('Fay');
    await solo.click('#create-btn');
    await link(solo, 'waiting');
    const gus = await person('Gus', solo.url());
    await gus.click('#join-btn');
    await link(solo, 'connected');
    await gus.click('#video-call-btn');
    await callState(solo, 'incoming');
    await solo.click('#accept-btn');
    await callState(solo, 'active');
    gus.goto('chrome://crash').catch(() => {});
    await callState(solo, 'recovering', 30_000);
    await link(solo, 'reconnecting', 30_000);
    await callState(solo, 'idle', 40_000);
});
await test('dark theme and tablet layout do not overflow', async () => {
    const page = await person('Hal', undefined, { colorScheme: 'dark', viewport: { width: 768, height: 1024 } });
    await shot(page, 'dark-home');
    await page.click('#create-btn');
    await link(page, 'waiting');
    await shot(page, 'dark-room');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});
await test('no page errors or CSP violations', () => assert.equal(problems.join('\n'), ''));

await browser.close();
signalling.kill();
web.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
