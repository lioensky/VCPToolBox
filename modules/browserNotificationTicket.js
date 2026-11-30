'use strict';

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

const BROWSER_NOTIFICATION_PATH = '/VCPlog/browser-notifications';
const TICKET_TTL_SECONDS = 60;

function sign(secret, payload) {
    return createHmac('sha256', secret).update('vcp:browser-notifications:v1:').update(payload).digest();
}

function issueBrowserNotificationTicket(secret, now = Date.now()) {
    if (!secret) return null;
    const payload = `${Math.floor(now / 1000) + TICKET_TTL_SECONDS}.${randomBytes(16).toString('hex')}`;
    return `${payload}.${sign(secret, payload).toString('hex')}`;
}

function verifyBrowserNotificationTicket(secret, ticket, now = Date.now()) {
    if (!secret || typeof ticket !== 'string' || !/^\d{1,12}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(ticket)) return false;
    const [expires, nonce, signature] = ticket.split('.');
    const seconds = Math.floor(now / 1000);
    if (Number(expires) <= seconds || Number(expires) > seconds + TICKET_TTL_SECONDS) return false;
    return timingSafeEqual(sign(secret, `${expires}.${nonce}`), Buffer.from(signature, 'hex'));
}

module.exports = { BROWSER_NOTIFICATION_PATH, issueBrowserNotificationTicket, verifyBrowserNotificationTicket };