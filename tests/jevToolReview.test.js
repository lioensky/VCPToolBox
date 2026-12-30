'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const jevReview = require('../modules/jevToolReview');

test('JEV review loads independent per-tool rules and escalates without sending known credentials', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jev-review-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'review.json');
    const requests = [];
    let answer = { choice: 'reject', probabilities: { reject: 0.5 } };
    let configured = true;
    let fail = false;
    const gate = jevReview.createJevToolReview({
        configPath,
        trust: {
            containsVaultMarker: value => JSON.stringify(value)?.includes('fixture-private-value'),
            apiKey: () => undefined,
            websocketKey: () => undefined
        },
        client: {
            isConfigured: () => configured,
            decide(state, questions, options) {
                requests.push({ state, questions, options });
                if (fail) throw new Error('fixture gateway error');
                return { answers: { tool_review: answer } };
            }
        }
    });
    assert.deepEqual(await gate.loadConfig(), { enabled: false, rules: [] });
    assert.equal(await gate.review('FixtureA', {}), null);
    const rules = [
        { toolName: 'FixtureA', prompt: '策略 A', threshold: 0.5 },
        { toolName: 'FixtureB', prompt: '策略 B', threshold: 0.8, enabled: true },
        { toolName: 'FixtureDisabled', prompt: '暂停的策略', threshold: 0, enabled: false }
    ];
    await gate.saveConfig({ enabled: true, rules });
    await assert.rejects(gate.saveConfig({ enabled: true, rules: [rules[0], rules[0]] }), jevReview.InvalidReviewConfig);
    await assert.rejects(gate.saveConfig({
        enabled: true, rules: [{ ...rules[0], threshold: '0.5' }]
    }), jevReview.InvalidReviewConfig);
    await assert.rejects(gate.saveConfig({
        enabled: true, rules: [{ ...rules[0], enabled: 'false' }]
    }), jevReview.InvalidReviewConfig);
    assert.deepEqual(await gate.loadConfig(), { enabled: true, rules: [{ ...rules[0], enabled: true }, ...rules.slice(1)] });
    assert.equal(await gate.review('fixtureA', {}), null);
    assert.equal(await gate.review('FixtureDisabled', {}), null);
    assert.equal(requests.length, 0);
    const args = { command: 'Get-Date', nested: { tool_password: 'fixture-tool-password' } };
    assert.deepEqual(await gate.review('FixtureA', args), {
        reason: 'rejected', threshold: 0.5, confidence: 0.5
    });
    assert.equal(await gate.review('FixtureB', args), null);
    assert.match(requests[0].questions.tool_review.instructions, /策略 A/);
    assert.match(requests[1].questions.tool_review.instructions, /策略 B/);
    assert.equal(requests[0].options.maxRetries, 0);
    assert.equal(requests[0].state.arguments.nested.tool_password, '[已隐藏]');
    assert.equal(args.nested.tool_password, 'fixture-tool-password');
    assert.equal((await gate.review('FixtureA', { text: 'fixture-private-value' })).reason, 'payload_not_eligible');
    assert.equal(requests.length, 2);
    answer = { choice: 'uncertain' };
    assert.equal((await gate.review('FixtureA', {})).reason, 'uncertain');
    answer = { choice: 'reject' };
    assert.equal((await gate.review('FixtureA', {})).reason, 'invalid_response');
    fail = true;
    assert.deepEqual(await gate.review('FixtureA', {}), { reason: 'review_error' });
    configured = false;
    assert.equal((await gate.review('FixtureA', {})).reason, 'gateway_unavailable');
    await gate.saveConfig({ enabled: false, rules });
    assert.equal(await gate.review('FixtureA', {}), null);
});

test('PluginManager reviews before manual policy and waits for a single WS approval on JEV refusal', async t => {
    const manager = require('../Plugin');
    const toolName = 'JevReviewFixture';
    const events = [];
    const args = { command: 'Get-Date', tool_password: 'fixture-tool-password' };
    let resolveNotice;
    const notice = new Promise(resolve => { resolveNotice = resolve; });

    t.after(() => {
        manager.plugins.delete(toolName);
        manager.toolApprovalManager.shutdown();
    });
    manager.plugins.set(toolName, { name: toolName });
    t.mock.method(jevReview, 'review', async () => {
        events.push('jev');
        return { reason: 'rejected', threshold: 0.5, confidence: 0.7 };
    });
    t.mock.method(manager.toolApprovalManager, 'getApprovalDecision', () => {
        events.push('manual');
        return { requiresApproval: false };
    });
    t.mock.method(manager.executionBridgeRegistry, 'execute', async (_plugin, executionArgs) => {
        events.push('execution');
        assert.deepEqual(executionArgs, args);
        return { result: { text: 'fixture result' } };
    });
    const oldServer = manager.webSocketServer;
    t.after(() => { manager.webSocketServer = oldServer; });
    manager.webSocketServer = {
        broadcast(message, channel) {
            assert.equal(channel, 'VCPLog');
            events.push('ws');
            resolveNotice(message);
        }
    };

    const run = () => manager.processToolCall(toolName, args, null, null, { toolCallRecordHandle: {} });
    const result = run();
    const message = await Promise.race([notice, result.then(() => assert.fail('executed before approval'))]);
    assert.deepEqual(events, ['jev', 'ws']);
    assert.equal(message.type, 'tool_approval_request');
    assert.equal(message.data.jevReview.reason, 'rejected');
    assert.equal(message.data.args.tool_password, '[已隐藏]');
    assert.equal(manager.handleApprovalResponse(message.data.requestId, true), true);
    assert.equal((await result).text, 'fixture result');
    assert.deepEqual(events, ['jev', 'ws', 'execution']);

    manager.webSocketServer = null;
    await assert.rejects(run(), /cannot request manual approval/);
    assert.deepEqual(events, ['jev', 'ws', 'execution', 'jev']);

    jevReview.review.mock?.restore?.();
    t.mock.method(jevReview, 'review', async () => {
        events.push('jev-pass');
        return null;
    });
    await run();
    assert.deepEqual(events.slice(-3), ['jev-pass', 'manual', 'execution']);
});

test('admin config API persists nested rule switches independently of the global switch', async t => {
    const express = require('express');
    const { once } = require('node:events');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jev-review-api-'));
    const configPath = path.join(dir, 'review.json');
    const gate = jevReview.createJevToolReview({ configPath });
    t.mock.method(jevReview, 'loadConfig', gate.loadConfig);
    t.mock.method(jevReview, 'saveConfig', gate.saveConfig);
    const app = express();
    app.use(express.json());
    app.use('/admin_api', require('../routes/admin/config')({}));
    const server = app.listen(0, '127.0.0.1');
    t.after(async () => {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await fs.rm(dir, { recursive: true, force: true });
    });
    await once(server, 'listening');

    const url = `http://127.0.0.1:${server.address().port}/admin_api/jev-tool-review-config`;
    for (const enabled of [false, true]) {
        const config = {
            enabled: false,
            rules: [{ toolName: 'Fixture', prompt: '测试规则', threshold: 0.5, enabled }]
        };
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ config })
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), config);
        assert.deepEqual(JSON.parse(await fs.readFile(configPath, 'utf8')), config);
        const readback = await fetch(url);
        assert.equal(readback.status, 200);
        assert.deepEqual(await readback.json(), config);
    }
});

test('approval outcomes close owned records once and annotate caller handles without changing replies', async t => {
    const manager = require('../Plugin');
    const store = require('../modules/toolCallRecordStore');
    const name = 'AuditFixture';
    const old = manager.webSocketServer;
    t.after(() => { manager.plugins.delete(name); manager.webSocketServer = old; manager.toolApprovalManager.shutdown(); });
    manager.plugins.set(name, { name });
    t.mock.method(jevReview, 'review', async () => null);
    let mode;
    t.mock.method(manager.toolApprovalManager, 'getApprovalDecision', () => ({ requiresApproval: mode !== 'direct', notifyAiOnReject: mode !== 'silent' }));
    t.mock.method(manager.toolApprovalManager, 'getTimeoutMs', () => 15);
    t.mock.method(manager.executionBridgeRegistry, 'execute', () => manager._executeDirectToolCallWithTimeout({ communication: { timeout: 10 } }, name, { processToolCall: () => new Promise(() => {}) }, {}, {}));
    const closed = [];
    t.mock.method(store, 'beginRecord', () => ({ id: 'owned' }));
    t.mock.method(store, 'finishRecord', (h, result) => { if (h) closed.push([h.outcomeCode, result.success]); });
    manager.webSocketServer = { broadcast: m => { if (mode !== 'timeout') manager.handleApprovalResponse(m.data.requestId, false); } };
    for (const [action, code] of [['timeout', 'approval_timeout'], ['reject', 'approval_rejected'], ['silent', 'approval_rejected'], ['direct', 'plugin_timeout']]) {
        mode = action;
        for (const handle of [null, { id: 'caller' }]) {
            closed.length = 0;
            const run = manager.processToolCall(name, {}, null, null, { toolCallRecordHandle: handle });
            if (mode === 'silent') assert.equal(await run, undefined);
            else await assert.rejects(run);
            if (handle) assert.equal(handle.outcomeCode, code);
            assert.deepEqual(closed, handle ? [] : [[code, false]]);
        }
    }
});