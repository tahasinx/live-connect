export const config = {
    // Extra PeerJS options, e.g. { host: 'peer.example.com', port: 443, path: '/', secure: true }.
    // Leave empty for the free PeerJS cloud. A custom host must also be added to the CSP in index.html.
    peer: {},

    // Anything here is readable by every visitor. For production, issue short-lived
    // TURN credentials from a server instead of shipping static ones.
    iceServers: [
        { urls: 'stun:stun.relay.metered.ca:80' },
        {
            urls: [
                'turn:global.relay.metered.ca:80',
                'turn:global.relay.metered.ca:80?transport=tcp',
                'turn:global.relay.metered.ca:443',
                'turns:global.relay.metered.ca:443?transport=tcp'
            ],
            username: '6ed4d24ab2e8604c7bdabb8e',
            credential: 'LzTqOJjNlKdD67pv'
        }
    ],

    ringTimeoutMs: 35_000,
    recoverTimeoutMs: 25_000,
    awayAfterMs: 5 * 60_000,
    maxFileBytes: 200 * 1024 * 1024,
    autoAcceptBytes: 10 * 1024 * 1024
};
