'use strict';

const http = require('node:http');
const https = require('node:https');

const { createHash, timingSafeEqual } = require('node:crypto');
const express = require('express');
const { normalizeHumanToolRequest } = require('./humanToolRequest');
const { isHumanToolToken } = require('./humanToolToken');
const { referencesVault } = require('./protectedToolArgs');


const hash = value => createHash('sha256').update(value).digest();
const safeName = /^[A-Za-z][A-Za-z0-9_-]{0,99}$/;

function compileAllowlist(allow) {
    if (allow == null || typeof allow !== 'object' || Array.isArray(allow)) throw new TypeError('Invalid HumanTool allowlist');
    const rules = new Map();
    for (const [name, actions] of Object.entries(allow)) {
        if (!safeName.test(name) || !Array.isArray(actions) || actions.some(action => action !== null && (typeof action !== 'string' || !safeName.test(action)))) {
            throw new TypeError('Invalid HumanTool allowlist entry');
        }
        rules.set(name, new Set(actions));
    }
    return (name, args) => {
        const actions = rules.get(name);
        if (!actions || referencesVault(args)) return false;
        // Exact command only. Multi-command and other command-like fields need tool-specific adapters.
        if (Object.keys(args).some(key => /^command/i.test(key) && key !== 'command')) return false;
        const action = Object.hasOwn(args, 'command') ? args.command : null;
        return (action === null ? !Object.hasOwn(args, 'command') : typeof action === 'string') && actions.has(action);
    };
}

function createLocalHumanTool({ tokenHash, tls, allow = {}, http: httpPolicy, https: httpsPolicy, dispatch } = {}) {
    const splitPolicy = httpPolicy !== undefined || httpsPolicy !== undefined;
    const policy = splitPolicy ? (tls ? httpsPolicy : httpPolicy) : allow;
    if (policy == null || (typeof policy === 'object' && !Array.isArray(policy) && !Object.keys(policy).length)) return null;
    if (typeof tokenHash !== 'string' || !/^[a-f\d]{64}$/.test(tokenHash)) throw new TypeError('Missing or invalid HumanTool credential');
    if (typeof dispatch !== 'function') throw new TypeError('Missing HumanTool dispatcher');

    const authorized = splitPolicy && policy === 'all' ? null : compileAllowlist(policy);
    const expected = Buffer.from(tokenHash, 'hex');
    const app = express();
    app.disable('x-powered-by');
    const toolPath = '/v1/human/tool';
    app.options(toolPath, (_req, res) => {
        res.set('Access-Control-Allow-Origin', '*');
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        return res.sendStatus(204);
    });
    app.post(toolPath, (req, res, next) => {
        res.set('Access-Control-Allow-Origin', '*');
        const token = /^Bearer (.+)$/i.exec(req.get('authorization') || '')?.[1];
        if (!isHumanToolToken(token) || !timingSafeEqual(hash(token), expected)) return res.status(401).json({ error: 'Unauthorized' });
        return next();
    }, express.json({ limit: '256kb' }), express.text({ type: 'text/plain', limit: '256kb' }), async (req, res) => {
        const { name, args, error } = normalizeHumanToolRequest(req.body, req.is('application/json'));
        if (error) return res.status(400).json({ error });
        if (authorized && !authorized(name, args)) return res.status(403).json({ error: 'Tool or action not allowed' });
        try {
            const result = await dispatch(name, args, req.socket.remoteAddress);
            return res.status(200).json(result);
        } catch {
            return res.status(500).json({ error: 'Tool execution failed' });
        }
    });
    app.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        return res.status(error.status === 413 ? 413 : 400).json({ error: 'Invalid request body' });
    });
    const server = tls ? https.createServer({ ...tls, minVersion: 'TLSv1.2' }, app) : http.createServer(app);
    server.requestTimeout = 120_000;
    server.headersTimeout = 15_000;
    return { server };
}

module.exports = { createLocalHumanTool };
