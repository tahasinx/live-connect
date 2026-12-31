# Live Connect

Private video and voice calls, chat, screen sharing and file transfer between two people, straight from the browser. Static files only: no backend, no build step, no account.

**Live demo:** https://tahasinx.github.io/live-connect/

## Features

- **Private rooms.** Each room has a random 12-character code, shared as a link. It holds two people; a third is told it is full.
- **Sharing.** QR code, WhatsApp, Telegram, X, email, SMS, or the phone's own share menu.
- **Installable.** Add it to a home screen for a full-screen app. On phones, chat, calls and dialogs are full screens and bottom sheets, and Back works as expected.
- **Calls.** Video or voice, with ringing, decline, busy, no-answer and missed-call handling. A blocked or missing camera or microphone never stops a call.
- **In a call.** Mute, camera on/off (the camera light goes out), screen share, front/back camera, device selection, full screen, draggable self view, connection quality.
- **Chat.** Delivery receipts, typing indicator, links, and messages that wait for the other person to come back. History lasts until the tab closes.
- **Files.** Up to 200 MB, by button, paste or drag and drop. Files over 10 MB wait for the receiver to accept.
- **Reconnection.** Calls and chat keep running if the signalling server drops. Reloading takes you back to your seat.
- Light and dark themes, phone to desktop, keyboard and screen reader support, optional background notifications.

## Run it

```bash
npm start          # or any static server, then open http://localhost:8000
```

Cameras and microphones need HTTPS or `localhost`.

## Test it

```bash
npm install
npx playwright install chromium
npm test
```

Two real browser profiles call each other through a local PeerJS server, including outages, reloads, a crashed peer and blocked devices.

## Structure

| File | Responsibility |
|---|---|
| `assets/js/config.js` | Servers, timeouts and limits |
| `assets/js/session.js` | Room seats, signalling, data channel, heartbeat, reconnection |
| `assets/js/call.js` | Call state machine |
| `assets/js/media.js` | Camera, microphone and screen tracks |
| `assets/js/chat.js`, `files.js` | Messages and file transfer |
| `assets/js/share.js` | QR code and share links |
| `assets/js/main.js` | UI |
| `sw.js`, `manifest.webmanifest` | Installation, offline start, notifications |

## Before production

- **TURN credentials:** `config.js` is public, so anyone can use the credentials in it. Issue short-lived ones from a small server endpoint.
- **Signalling:** the free PeerJS cloud has no uptime guarantee. To host your own [PeerServer](https://github.com/peers/peerjs-server), set `peer` in `config.js` and add the host to the Content Security Policy in `index.html`.
- **Access:** the room code is the only protection. Anyone holding the link can take the free seat.

Media and messages are encrypted in transit by WebRTC. They go directly between browsers, or through the TURN relay when a direct route is impossible.

## License

Copyright (c) 2026 Tahasin Islam. All rights reserved, see [LICENSE](LICENSE). Uses [PeerJS](https://peerjs.com), [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) and [Bootstrap Icons](https://icons.getbootstrap.com) (MIT), Bricolage Grotesque and Instrument Sans (OFL).
