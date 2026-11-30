'use strict';
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const seed = randomBytes(32);
const callbackPlugins = new Set(['MimoDubbing', 'Wan2.1VideoGen', 'ServerPowerShellExecutor']);

function issueCallbackToken(plugin) {
    if (!callbackPlugins.has(plugin)) return undefined;
    return createHmac('sha256', seed).update(plugin).digest('base64url');
}

function acceptsCallbackToken(req) {
    if (req.method !== 'POST') return false;
    const route = /^\/plugin-callback\/([A-Za-z0-9_-][A-Za-z0-9_.-]*)\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.exec(req.path);
    if (!route) return false;
    const token = issueCallbackToken(route[1]);
    const header = req.headers.authorization;
    if (!token || typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(header)) return false;
    return timingSafeEqual(Buffer.from(header.slice(7)), Buffer.from(token));
}

module.exports = { issueCallbackToken, acceptsCallbackToken };