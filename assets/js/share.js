import qrcode from '../vendor/qrcode.min.js';
import { $, el, icon } from './util.js';

const TEXT = 'Join me on Live Connect:';
const TARGETS = [
    ['WhatsApp', 'whatsapp', url => `https://wa.me/?text=${encodeURIComponent(`${TEXT} ${url}`)}`],
    ['Telegram', 'telegram', url => `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent('Join me on Live Connect')}`],
    ['X', 'twitter-x', url => `https://x.com/intent/post?text=${encodeURIComponent(TEXT)}&url=${encodeURIComponent(url)}`],
    ['Email', 'envelope-fill', url => `mailto:?subject=${encodeURIComponent('Join me on Live Connect')}&body=${encodeURIComponent(`${TEXT}\n${url}`)}`],
    ['SMS', 'chat-dots-fill', url => `sms:?&body=${encodeURIComponent(`${TEXT} ${url}`)}`]
];
// Facebook and LinkedIn drop everything after "#", which is the room code. The system share menu covers them.

function drawQr(svg, url) {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    const size = qr.getModuleCount();
    let path = '';
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) if (qr.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
    }
    const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    shape.setAttribute('d', path);
    svg.setAttribute('viewBox', `-4 -4 ${size + 8} ${size + 8}`); // 4 modules of quiet zone, as scanners expect
    svg.replaceChildren(shape);
}

/** Points every QR code, link field and share button at one invite link. */
export function setInvite(url, code) {
    document.querySelectorAll('svg.qr').forEach(svg => drawQr(svg, url));
    document.querySelectorAll('input.invite-link').forEach(input => { input.value = url; });
    $('share-code').textContent = code;
    $('share-targets').replaceChildren(...TARGETS.map(([label, name, href]) => {
        const link = el('a', 'target', el('span', '', icon(name)), label);
        link.href = href(url);
        if (link.protocol === 'https:') { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
        return link;
    }));
    if (navigator.share) {
        const more = el('button', 'target', el('span', '', icon('three-dots')), 'More');
        more.type = 'button';
        more.addEventListener('click', () => navigator.share({ title: 'Live Connect', text: 'Join me on Live Connect', url }).catch(() => {}));
        $('share-targets').append(more);
    }
}
