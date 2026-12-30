'use strict';

const http = require('node:http');
const https = require('node:https');
const { createHash, timingSafeEqual } = require('node:crypto');
const express = require('express');
const { normalizeHumanToolRequest } = require('./humanToolRequest');
const { isHumanToolToken } = require('./humanToolToken');
const { referencesVault } = require('./protectedToolArgs');
const { normalizeToolResultEnvelope, unwrapThrownToolError } = require('./toolResultNormalizer');
const { buildToolRouteIndex, buildHumanToolCatalog } = require('./humanCatalogBuilder');
const { WorkflowEngine, WorkflowValidationError } = require('./workflowEngine');
const humanScope = require('./humanScope');

const hash = value => createHash('sha256').update(value).digest();
const safeName = /^[A-Za-z][A-Za-z0-9_-]{0,99}$/;

function compileAllowlist(allow, getRouteMeta = null) {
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
        if (!actions || !args || typeof args !== 'object' || referencesVault(args)) return false;
        if (Object.keys(args).some(key => /^(?:command|action)\d+$/i.test(key))) return false;

        const routeMeta = typeof getRouteMeta === 'function' ? getRouteMeta(name) : null;
        if (routeMeta) {
            const { directCallable, routeKeys } = routeMeta;
            if (directCallable && (!routeKeys || routeKeys.size === 0)) {
                return actions.has(null);
            }
            if (routeKeys && routeKeys.size > 0) {
                const presentRouteKeys = [...routeKeys].filter(rk => Object.hasOwn(args, rk));
                if (presentRouteKeys.length > 1) return false;
                if (presentRouteKeys.length === 1) {
                    const rk = presentRouteKeys[0];
                    if (rk === 'command' && Object.keys(args).some(key => /^command/i.test(key) && key !== 'command')) {
                        return false;
                    }
                    const val = args[rk];
                    return typeof val === 'string' && actions.has(val);
                }
                return Boolean(directCallable && actions.has(null));
            }
        }

        // Exact command fallback for unregistered/legacy tools
        if (Object.keys(args).some(key => /^command/i.test(key) && key !== 'command')) return false;
        const action = Object.hasOwn(args, 'command') ? args.command : null;
        return (action === null ? !Object.hasOwn(args, 'command') : typeof action === 'string') && actions.has(action);
    };
}

function createLocalHumanTool({
    tokenHash,
    tls,
    allow = {},
    http: httpPolicy,
    https: httpsPolicy,
    dispatch,
    pluginManager = null,
    recordStore = null,
    workflowEngine = null,
    bodyLimit = '2mb'
} = {}) {
    const splitPolicy = httpPolicy !== undefined || httpsPolicy !== undefined;
    const policy = splitPolicy ? (tls ? httpsPolicy : httpPolicy) : allow;
    if (policy == null || (typeof policy === 'object' && !Array.isArray(policy) && !Object.keys(policy).length)) return null;
    if (typeof tokenHash !== 'string' || !/^[a-f\d]{64}$/.test(tokenHash)) throw new TypeError('Missing or invalid HumanTool credential');
    if (typeof dispatch !== 'function') throw new TypeError('Missing HumanTool dispatcher');

    const getRouteMeta = pluginManager
        ? (toolName) => humanScope.current()?.routes.get(toolName) || null
        : null;

    const authorized = splitPolicy && policy === 'all' ? null : compileAllowlist(policy, getRouteMeta);
    const expected = Buffer.from(tokenHash, 'hex');

    const activeWorkflowEngine = workflowEngine || (pluginManager ? new WorkflowEngine({ pluginManager, recordStore }) : null);
    const names = new Set(authorized ? Object.keys(policy) : []);
    function enterHumanScope(next) {
        // One manifest snapshot for catalog, workflow preflight, dispatch and all SQL rows.
        const routes = authorized && pluginManager ? buildToolRouteIndex(pluginManager) : new Map();
        const routeSignature = [...names].map(name => [name, routes.get(name)?.directCallable, [...(routes.get(name)?.routeKeys || [])]]);
        return humanScope.run({
            allow: authorized, names, routes,
            policyId: authorized ? hash(JSON.stringify([Boolean(tls), policy, routeSignature])).toString('hex') : null,
            dispatch: (name, args, meta) => dispatch(
                name,
                args,
                meta.requestIp,
                `workflow:${meta.runId}:${meta.stepId}`,
                meta.signal ? { signal: meta.signal, callerSignal: meta.signal } : undefined
            )
        }, next);
    }

    const app = express();
    app.disable('x-powered-by');

    // Unified CORS & Bearer Token authentication boundary for all /v1/human/* endpoints
    app.use('/v1/human', (req, res, next) => {
        res.set('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') {
            res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
            res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-VCP-Envelope, If-None-Match');
            return res.sendStatus(204);
        }
        const token = /^Bearer (.+)$/i.exec(req.get('authorization') || '')?.[1];
        if (!isHumanToolToken(token) || !timingSafeEqual(hash(token), expected)) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        return enterHumanScope(next);
    });

    const jsonParser = express.json({ limit: bodyLimit });
    const textParser = express.text({ type: 'text/plain', limit: bodyLimit });

    // 1. Direct single-tool invocation (100% backward-compatible + optional normalized envelope)
    app.post('/v1/human/tool', jsonParser, textParser, async (req, res) => {
        const { name, args, error } = normalizeHumanToolRequest(req.body, req.is('application/json'));
        if (error) return res.status(400).json({ error });
        if (!humanScope.current() || (authorized && !authorized(name, args))) {
            return res.status(403).json({ error: 'Tool or action not allowed' });
        }

        const wantsNormalized = req.get('x-vcp-envelope') === 'normalized' || req.query?.envelope === 'normalized';
        const reqAbortController = new AbortController();
        const onResClose = () => {
            if (!res.writableEnded) {
                reqAbortController.abort(new Error('HumanTool HTTP client disconnected'));
            }
        };
        res.on('close', onResClose);
        try {
            const result = await dispatch(name, args, req.socket.remoteAddress, 'human/tool', {
                signal: reqAbortController.signal,
                callerSignal: reqAbortController.signal
            });
            if (wantsNormalized) {
                return res.status(200).json({
                    raw: result,
                    normalized: normalizeToolResultEnvelope(result)
                });
            }
            return res.status(200).json(result);
        } catch (err) {
            if (wantsNormalized) {
                const errPayload = unwrapThrownToolError(err, { isProtected: referencesVault });
                return res.status(200).json({
                    raw: errPayload,
                    normalized: normalizeToolResultEnvelope(errPayload)
                });
            }
            return res.status(500).json({ error: 'Tool execution failed' });
        } finally {
            res.off('close', onResClose);
        }
    });

    // 2. Authoritative SSOT GUI Catalog (with ETag 304 cache negotiation)
    app.get('/v1/human/catalog', (req, res) => {
        try {
            const catalog = buildHumanToolCatalog({
                pluginManager,
                workflowEngine: activeWorkflowEngine,
                isActionAllowed: authorized
            });
            res.set('ETag', catalog.etag);
            if (req.get('if-none-match') === catalog.etag) {
                return res.status(304).end();
            }
            return res.status(200).json(catalog);
        } catch {
            return res.status(500).json({ error: 'Failed to build catalog' });
        }
    });

    // 3. ToolCallRecord history & detail lookup (replaces AppData/settings.json history pollution)
    app.get('/v1/human/records', (req, res) => {
        if (!recordStore || typeof recordStore.queryRecords !== 'function') {
            return res.status(200).json({ total: 0, records: [] });
        }
        try {
            const limit = Math.min(Math.max(1, Number.parseInt(req.query.limit, 10) || 25), 100);
            const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
            const queryResult = recordStore.queryRecords({
                toolName: req.query.toolName || undefined,
                caller: req.query.caller || undefined,
                callerSignature: req.query.caller || undefined,
                status: req.query.status || undefined,
                sourceNode: req.query.source || undefined,
                search: req.query.search || undefined,
                limit,
                offset,
                detail: req.query.detail === 'true' || req.query.detail === '1'
            });
            return res.status(200).json(queryResult);
        } catch {
            return res.status(500).json({ error: 'Failed to query tool records' });
        }
    });

    app.get('/v1/human/records/:recordId', (req, res) => {
        if (!recordStore || typeof recordStore.getRecordById !== 'function') {
            return res.status(404).json({ error: 'Record store unavailable' });
        }
        try {
            const record = recordStore.getRecordById(req.params.recordId);
            if (!record) return res.status(404).json({ error: 'Record not found' });
            const rawOutput = record.returnContent ?? record.result ?? (record.errorText ? { plugin_error: record.errorText } : record.error);
            return res.status(200).json({
                record,
                normalized: normalizeToolResultEnvelope(rawOutput)
            });
        } catch {
            return res.status(500).json({ error: 'Failed to read tool record' });
        }
    });

    // 4. Workflow CRUD & SSE View Projection Run Endpoints
    app.get('/v1/human/workflows', (_req, res) => {
        if (!activeWorkflowEngine) return res.status(200).json({ workflows: [], recentRuns: [] });
        return res.status(200).json({
            workflows: activeWorkflowEngine.listWorkflowSummaries(),
            recentRuns: activeWorkflowEngine.listRecentRuns({ limit: 20 })
        });
    });

    app.get('/v1/human/workflows/runs', (req, res) => {
        if (!activeWorkflowEngine) return res.status(200).json({ runs: [] });
        const limit = Math.min(Math.max(1, Number.parseInt(req.query.limit, 10) || 20), 100);
        const workflowId = req.query.workflowId ? String(req.query.workflowId) : null;
        return res.status(200).json({
            runs: activeWorkflowEngine.listRecentRuns({ workflowId, limit })
        });
    });

    app.get('/v1/human/workflows/runs/:runId', (req, res) => {
        if (!activeWorkflowEngine) return res.status(404).json({ error: 'Workflow engine unavailable' });
        const run = activeWorkflowEngine.getRun(req.params.runId);
        if (!run) return res.status(404).json({ error: 'Workflow run not found' });
        return res.status(200).json(run);
    });

    app.post('/v1/human/workflows/runs/:runId/cancel', jsonParser, (req, res) => {
        if (!activeWorkflowEngine) return res.status(404).json({ error: 'Workflow engine unavailable' });
        const cancelled = activeWorkflowEngine.cancelRun(req.params.runId, req.body?.reason || 'Cancelled via HumanToolBox');
        return res.status(200).json({ success: cancelled, runId: req.params.runId });
    });

    app.get('/v1/human/workflows/:workflowId', async (req, res) => {
        if (!activeWorkflowEngine) return res.status(404).json({ error: 'Workflow engine unavailable' });
        try {
            const loaded = await activeWorkflowEngine.getWorkflow(req.params.workflowId);
            return res.status(200).json({
                ...loaded,
                recentRuns: activeWorkflowEngine.listRecentRuns({ workflowId: req.params.workflowId, limit: 10 })
            });
        } catch (err) {
            if (err?.statusCode === 403) return res.status(404).json({ error: 'Workflow not found' });
            if (err instanceof WorkflowValidationError) {
                return res.status(400).json({ error: err.message, errors: err.errors });
            }
            if (err?.code === 'ENOENT') return res.status(404).json({ error: 'Workflow not found' });
            return res.status(500).json({ error: 'Failed to load workflow' });
        }
    });

    app.post('/v1/human/workflows', jsonParser, async (req, res) => {
        if (!activeWorkflowEngine) return res.status(503).json({ error: 'Workflow engine unavailable' });
        const def = req.body?.definition && typeof req.body.definition === 'object' ? req.body.definition : req.body;
        if (!def || typeof def !== 'object' || referencesVault(def)) {
            return res.status(400).json({ error: 'Invalid or forbidden workflow definition' });
        }
        try {
            const saved = await activeWorkflowEngine.saveWorkflow(def, { verifyPlugins: Boolean(pluginManager) });
            return res.status(200).json({ success: true, ...saved });
        } catch (err) {
            if (err?.statusCode === 403) return res.status(403).json({ error: 'Tool or action not allowed' });
            if (err instanceof WorkflowValidationError) {
                return res.status(400).json({ error: err.message, errors: err.errors });
            }
            return res.status(500).json({ error: 'Failed to save workflow' });
        }
    });

    app.delete('/v1/human/workflows/:workflowId', async (req, res) => {
        if (!activeWorkflowEngine) return res.status(503).json({ error: 'Workflow engine unavailable' });
        try {
            const deleted = await activeWorkflowEngine.deleteWorkflow(req.params.workflowId);
            if (!deleted) return res.status(404).json({ error: 'Workflow not found' });
            return res.status(200).json({ success: true, id: req.params.workflowId });
        } catch (err) {
            if (err?.statusCode === 403) return res.status(404).json({ error: 'Workflow not found' });
            if (err instanceof WorkflowValidationError) {
                return res.status(400).json({ error: err.message, errors: err.errors });
            }
            return res.status(500).json({ error: 'Failed to delete workflow' });
        }
    });

    app.post('/v1/human/workflows/:workflowId/run', jsonParser, async (req, res) => {
        if (!activeWorkflowEngine) return res.status(503).json({ error: 'Workflow engine unavailable' });
        if (!humanScope.current()) return res.status(403).json({ error: 'Missing Human policy' });
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (referencesVault(body)) {
            return res.status(403).json({ error: 'Forbidden workflow inputs' });
        }
        const inputs = body.inputs && typeof body.inputs === 'object' ? body.inputs : {};
        const pinnedSteps = body.pinnedSteps && typeof body.pinnedSteps === 'object' ? body.pinnedSteps : {};
        const callerMaid = typeof body.maid === 'string' && body.maid.trim() ? body.maid.trim() : undefined;
        const inlineDef = req.params.workflowId === '_inline' && body.definition ? body.definition : req.params.workflowId;

        const wantsSse = Boolean(
            body.stream === true ||
            (req.get('accept') || '').toLowerCase().includes('text/event-stream')
        );

        if (!wantsSse) {
            try {
                const snapshot = await activeWorkflowEngine.runWorkflow(inlineDef, inputs, {
                    callerMaid,
                    pinnedSteps,
                    requestIp: req.socket.remoteAddress
                });
                return res.status(200).json(snapshot);
            } catch (err) {
                if (err instanceof WorkflowValidationError) {
                    return res.status(400).json({ error: err.message, errors: err.errors });
                }
                if (err?.statusCode === 403) {
                    return res.status(403).json({ error: 'Tool or action not allowed' });
                }
                if (err?.code === 'ENOENT') {
                    return res.status(404).json({ error: 'Workflow not found' });
                }
                return res.status(200).json({
                    status: 'failed',
                    error: referencesVault(err?.message || '') ? 'Workflow execution failed' : (err?.message || 'Workflow execution failed')
                });
            }
        }

        // SSE View Projection Stream (closing SSE client disconnects view listener only; durable run continues!)
        res.status(200);
        res.set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        // Disable socket timeout for long-running streaming workflow runs
        req.socket?.setTimeout?.(0);

        let clientClosed = false;
        const heartbeatTimer = setInterval(() => {
            if (clientClosed || res.writableEnded || res.destroyed) return;
            try {
                res.write(': heartbeat\n\n');
            } catch {
                clientClosed = true;
            }
        }, 20_000);
        if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

        res.on('close', () => {
            clientClosed = true;
            clearInterval(heartbeatTimer);
        });

        let terminalSent = false;
        const sendSseEvent = (packet) => {
            if (packet && (packet.event === 'run.finished' || packet.event === 'run.error')) {
                terminalSent = true;
            }
            if (clientClosed || res.writableEnded || res.destroyed) return;
            try {
                res.write(`event: ${packet.event}\ndata: ${JSON.stringify(packet)}\n\n`);
            } catch {
                clientClosed = true;
            }
        };

        try {
            await activeWorkflowEngine.runWorkflow(inlineDef, inputs, {
                callerMaid,
                pinnedSteps,
                requestIp: req.socket.remoteAddress,
                onEvent: sendSseEvent
            });
        } catch (err) {
            if (!terminalSent) {
                const rawErrMsg = err?.message || 'Workflow execution failed';
                const safeErrMsg = err?.statusCode === 403
                    ? 'Tool or action not allowed'
                    : (referencesVault(rawErrMsg) ? 'Workflow execution failed' : rawErrMsg);
                sendSseEvent({
                    event: 'run.error',
                    ok: false,
                    status: 'failed',
                    error: safeErrMsg,
                    ...(err instanceof WorkflowValidationError ? { errors: err.errors } : {}),
                    ...(err?.statusCode ? { statusCode: err.statusCode } : {})
                });
            }
        } finally {
            clearInterval(heartbeatTimer);
            if (!res.writableEnded && !res.destroyed) {
                res.end();
            }
        }
    });

    app.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        return res.status(error.status === 413 ? 413 : 400).json({ error: 'Invalid request body' });
    });

    const server = tls ? https.createServer({ ...tls, minVersion: 'TLSv1.2' }, app) : http.createServer(app);
    server.requestTimeout = 120_000;
    server.headersTimeout = 15_000;
    return { server, workflowEngine: activeWorkflowEngine };
}

module.exports = {
    compileAllowlist,
    createLocalHumanTool
};
