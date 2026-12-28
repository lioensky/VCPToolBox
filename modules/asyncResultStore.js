'use strict';

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { invalidPath, resolveSafePath, assertSafePath } = require('./safeFilePath');

// Identifiers are names, never paths. Reject percent escapes as well: decode once only.
function validateResultId(value, maxLength = 120) {
    if (typeof value !== 'string' || value.length > maxLength
        || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(value)
        || value.includes('..') || value.endsWith('.')) {
        throw invalidPath('Invalid task or plugin identifier');
    }
    return value;
}

function resultPath(root, pluginName, taskId) {
    validateResultId(pluginName, 100);
    validateResultId(taskId);
    return resolveSafePath(root, `${pluginName}-${taskId}.json`, { singleSegment: true });
}

function taskPath(root, taskId) {
    validateResultId(taskId);
    return resolveSafePath(root, `${taskId}.json`, { singleSegment: true });
}

// Atomic publication avoids partial JSON and never follows an existing target symlink.
// Directory checks do not defend against a concurrent privileged local directory swap.
async function writeJson(root, destination, data, { createOnly = false } = {}) {
    await assertSafePath(root, destination);
    await fs.mkdir(root, { recursive: true });
    await assertSafePath(root, destination);
    const temporary = resolveSafePath(root, `.result-${crypto.randomUUID()}.tmp`, { singleSegment: true });
    try {
        await fs.writeFile(temporary, JSON.stringify(data, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await assertSafePath(root, destination);
        // Publishing a hard link is atomic and fails if the destination already exists.
        if (createOnly) await fs.link(temporary, destination);
        else await fs.rename(temporary, destination);
    } finally {
        await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
}

// The conversation that started an async task: { agentId, topicId } from VCPChat's
// vcpchatExtensions.requestContext. A delivery address only, never used for identity or authorization.
const CONVERSATION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
function readConversation(value) {
    if (!value || typeof value !== 'object') return null;
    const { agentId, topicId } = value;
    return [agentId, topicId].every(id => typeof id === 'string' && CONVERSATION_ID.test(id)) ? { agentId, topicId } : null;
}

// A result with a conversation carries its delivery state in the result file itself:
// publishedAt, and delivered until the client acknowledges it. Only the server sets these fields.
function withOrigin(payload, conversation, now = Date.now()) {
    const { conversation: _c, publishedAt: _p, delivered: _d, ...rest } = payload;
    const origin = readConversation(conversation);
    return origin ? { ...rest, conversation: origin, publishedAt: now, delivered: false } : rest;
}

async function publishAsyncResult({ root, pluginName, taskId, payload, conversation = null, pluginManager = null, broadcast = null }) {
    const destination = resultPath(root, pluginName, taskId);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        const err = new TypeError('Expected a JSON object');
        err.code = 'INVALID_ASYNC_PAYLOAD';
        throw err;
    }
    payload = withOrigin(payload, conversation);
    const manifest = pluginManager?.getPlugin?.(pluginName) ?? null;
    await writeJson(root, destination, payload);
    if (manifest?.webSocketPush?.enabled && typeof broadcast === 'function') {
        broadcast({
            type: manifest.webSocketPush.messageType || 'plugin_callback_notification',
            data: payload
        }, manifest.webSocketPush.targetClientType || null);
    }
    return destination;
}

function createCallbackHandler({ root, pluginManager, broadcast, debug = false }) {
    return async (req, res) => {
        const { pluginName, taskId } = req.params;
        try {
            resultPath(root, pluginName, taskId);
            const manifest = pluginManager.getPlugin(pluginName);
            if (!manifest) return res.status(404).json({ status: 'error', message: 'Plugin not found' });
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                return res.status(400).json({ status: 'error', message: 'Expected a JSON object' });
            }
            await publishAsyncResult({ root, pluginName, taskId, payload: req.body, pluginManager, broadcast });
            return res.status(200).json({ status: 'success', message: 'Callback received and processed' });
        } catch (error) {
            if (debug) console.error('[Plugin Callback] Processing failed:', error.code || error.name);
            return res.status(error.code === 'UNSAFE_PATH' ? 400 : 500)
                .json({ status: 'error', message: error.code === 'UNSAFE_PATH' ? 'Invalid callback identifier or path' : 'Callback processing failed' });
        }
    };
}

const DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
const DELIVERY_LIMIT = 100;

/** Results published in the last 24 hours with a conversation and not yet acknowledged, oldest first. */
async function listUndelivered(root, now = Date.now()) {
    let names;
    try {
        names = await fs.readdir(root);
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
    const found = await Promise.all(names.filter(name => name.endsWith('.json') && !name.startsWith('.')).map(async name => {
        try {
            const file = resolveSafePath(root, name, { singleSegment: true });
            if (now - (await fs.stat(file)).mtimeMs > DELIVERY_WINDOW_MS) return null;
            const data = JSON.parse(await fs.readFile(file, 'utf8'));
            const conversation = readConversation(data?.conversation);
            if (!conversation || data.delivered !== false || !(now - data.publishedAt <= DELIVERY_WINDOW_MS)) return null;
            if (path.basename(resultPath(root, data.pluginName, data.requestId)) !== name) return null;
            const status = typeof data.status === 'string' ? data.status : '';
            return { pluginName: data.pluginName, taskId: data.requestId, status, conversation, publishedAt: data.publishedAt };
        } catch { return null; }
    }));
    return found.filter(Boolean).sort((a, b) => a.publishedAt - b.publishedAt).slice(0, DELIVERY_LIMIT);
}

/** Marks a result delivered; false when there is no such result with a conversation. */
async function acknowledgeAsyncResult(root, pluginName, taskId) {
    const destination = resultPath(root, pluginName, taskId);
    let data;
    try {
        data = JSON.parse(await fs.readFile(destination, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
    if (!readConversation(data?.conversation)) return false;
    if (data.delivered !== true) await writeJson(root, destination, { ...data, delivered: true });
    return true;
}

/** Register after the general Bearer authentication. */
function registerDeliveryRoutes(app, root) {
    app.get('/v1/async-results/undelivered', async (req, res) => {
        try {
            const now = Date.now();
            // now lets the client measure age on the server's clock.
            res.json({ now, results: await listUndelivered(root, now) });
        } catch {
            res.status(500).json({ error: 'Failed to list async results' });
        }
    });
    app.post('/v1/async-results/ack', async (req, res) => {
        try {
            res.json({ acknowledged: await acknowledgeAsyncResult(root, req.body?.pluginName, req.body?.taskId) });
        } catch (error) {
            res.status(error.code === 'UNSAFE_PATH' ? 400 : 500).json({ error: 'Failed to acknowledge async result' });
        }
    });
}

module.exports = {
    validateResultId, resultPath, taskPath, writeJson, publishAsyncResult, createCallbackHandler,
    readConversation, withOrigin, listUndelivered, acknowledgeAsyncResult, registerDeliveryRoutes,
};