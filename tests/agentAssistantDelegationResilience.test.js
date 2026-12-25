'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const ChatCompletionHandler = require('../modules/chatCompletionHandler.js');
const asyncResultStore = require('../modules/asyncResultStore.js');
const { delegationHeaders } = require('../modules/agentDelegationBudget.js');
const createAdminAgentAssistantRouter = require('../routes/admin/agentAssistant.js');
const { mergeAgentAssistantConfig } = createAdminAgentAssistantRouter;
const agentAssistant = require('../Plugin/AgentAssistant/AgentAssistant.js');

const BOX_ROOT = path.resolve(__dirname, '..');
const AA_CONFIG_PATH = path.join(BOX_ROOT, 'Plugin', 'AgentAssistant', 'config.json');
const AA_SCORES_PATH = path.join(BOX_ROOT, 'Plugin', 'AgentAssistant', 'agent_scores.json');
const ARCHIVE_DIR = path.join(BOX_ROOT, 'file', 'document', 'AgentTask');
const ASYNC_RESULTS_DIR = path.join(BOX_ROOT, 'VCPAsyncResults');

async function startServer(listener) {
    const server = http.createServer((req, res) => {
        res.setHeader('Connection', 'close');
        return listener(req, res);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return {
        port: server.address().port,
        close: async () => {
            server.closeAllConnections?.();
            await new Promise(resolve => server.close(resolve));
        }
    };
}

async function withPreservedAgentAssistantState(fn) {
    const hadConfig = fs.existsSync(AA_CONFIG_PATH);
    const prevConfig = hadConfig ? await fsp.readFile(AA_CONFIG_PATH, 'utf8') : null;
    const hadScores = fs.existsSync(AA_SCORES_PATH);
    const prevScores = hadScores ? await fsp.readFile(AA_SCORES_PATH, 'utf8') : null;
    const createdDelegationIds = [];
    try {
        return await fn(createdDelegationIds);
    } finally {
        agentAssistant.shutdown();
        if (hadConfig) await fsp.writeFile(AA_CONFIG_PATH, prevConfig, 'utf8');
        else await fsp.rm(AA_CONFIG_PATH, { force: true });
        if (hadScores) await fsp.writeFile(AA_SCORES_PATH, prevScores, 'utf8');
        else await fsp.rm(AA_SCORES_PATH, { force: true });
        for (const id of createdDelegationIds) {
            await fsp.rm(path.join(ASYNC_RESULTS_DIR, `AgentAssistant-${id}.json`), { force: true });
            if (fs.existsSync(ARCHIVE_DIR)) {
                const entries = await fsp.readdir(ARCHIVE_DIR);
                for (const entry of entries) {
                    if (entry.endsWith(`_${id}.md`)) {
                        await fsp.rm(path.join(ARCHIVE_DIR, entry), { force: true });
                    }
                }
            }
        }
    }
}

test('publishAsyncResult atomically persists JSON and fires webSocketPush without HTTP loopback', async t => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-publish-async-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    const broadcasts = [];
    const payload = {
        requestId: 'aa-delegation-1798000000000-abcd1234',
        pluginName: 'AgentAssistant',
        status: 'Succeed',
        message: '### 委托任务完成报告 (NOVA)\n\n完整未截断报告 ' + '甲'.repeat(6000)
    };
    const dest = await asyncResultStore.publishAsyncResult({
        root: tmpDir,
        pluginName: 'AgentAssistant',
        taskId: payload.requestId,
        payload,
        pluginManager: {
            getPlugin: (name) => name === 'AgentAssistant'
                ? { webSocketPush: { enabled: true, messageType: 'plugin_callback_notification' } }
                : null
        },
        broadcast: (msg, target) => broadcasts.push({ msg, target })
    });

    const onDisk = JSON.parse(await fsp.readFile(dest, 'utf8'));
    assert.deepEqual(onDisk, payload);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].msg.type, 'plugin_callback_notification');
    assert.equal(broadcasts[0].msg.data.message.length, payload.message.length);
});

test('mergeAgentAssistantConfig prioritizes chineseName primary key and falls back to unique baseName on rename', () => {
    // 1. 两个助手共享同一 baseName（CODER）时按 chineseName 精确隔离，不发生跨助手串台
    const existingSameBase = {
        delegationMaxRounds: 15,
        agents: [
            { baseName: 'CODER', chineseName: '编程助手甲', modelId: 'm-a', fallbackModels: ['fb-for-A'], temperature: 0.7 },
            { baseName: 'CODER', chineseName: '编程助手乙', modelId: 'm-b', fallbackModels: ['fb-for-B'], temperature: 0.7 }
        ]
    };
    const incomingSameBase = {
        delegationMaxRounds: 20,
        agents: [
            { baseName: 'CODER', chineseName: '编程助手甲', modelId: 'm-a', temperature: 0.4 },
            { baseName: 'CODER', chineseName: '编程助手乙', modelId: 'm-b', temperature: 0.6 }
        ]
    };
    const mergedSameBase = mergeAgentAssistantConfig(existingSameBase, incomingSameBase);
    assert.equal(mergedSameBase.delegationMaxRounds, 20);
    assert.deepEqual(mergedSameBase.agents[0].fallbackModels, ['fb-for-A']);
    assert.deepEqual(mergedSameBase.agents[1].fallbackModels, ['fb-for-B']);
    assert.equal(mergedSameBase.agents[0].temperature, 0.4);

    // 2. 唯一 baseName 的助手在面板改名时，仍能通过唯一 baseName 保住 fallbackModels
    const existingUnique = {
        agents: [{ baseName: 'NOVA', chineseName: '诺娃', modelId: 'gpt-5', fallbackModels: ['claude-sonnet-4-6'] }]
    };
    const incomingRenamed = {
        agents: [{ baseName: 'NOVA', chineseName: '小诺', modelId: 'gpt-5' }]
    };
    const mergedRenamed = mergeAgentAssistantConfig(existingUnique, incomingRenamed);
    assert.equal(mergedRenamed.agents[0].chineseName, '小诺');
    assert.deepEqual(mergedRenamed.agents[0].fallbackModels, ['claude-sonnet-4-6']);
});

test('transport failover handles vendor 404/524/503/402, prevents 503 missing-channel spin without fallbacks, and blocks external spoofing', async () => {
    let mode = 'vendor_failover_chain';
    const upstreamHits = [];

    const upstream = await startServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        upstreamHits.push(body);

        if (mode === 'vendor_failover_chain') {
            if (body.model === 'gemini-retired') {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'models/gemini-retired is not found for API version v1beta' } }));
                return;
            }
            if (body.model === 'cf-timeout-model') {
                res.writeHead(524, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Cloudflare origin timeout' } }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                id: 'chatcmpl-ok',
                model: 'upstream-internal-snapshot-id',
                choices: [{ index: 0, message: { role: 'assistant', content: 'recovered ok' }, finish_reason: 'stop' }]
            }));
            return;
        }

        if (mode === 'single_503_no_channel') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `no available channel for model ${body.model}` } }));
            return;
        }

        if (mode === 'bad_request_400') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'invalid request schema' } }));
            return;
        }
    });

    const chatHandler = new ChatCompletionHandler({
        apiUrl: `http://127.0.0.1:${upstream.port}`,
        apiKey: 'test-key',
        activeRequests: new Map(),
        webSocketServer: { broadcast: () => {}, pushVcpInfo: () => {} },
        writeDebugLog: async () => {},
        modelRedirectHandler: {
            redirectModelForBackend: (m) => m === 'alias-healthy' ? 'backend-healthy' : m
        },
        pluginManager: {
            messagePreprocessors: new Map(),
            getIndividualPluginDescriptions: () => new Map(),
            getResolvedPluginConfigValue: () => undefined
        },
        apiRetries: 3,
        apiRetryDelay: 5,
        apiConnectionTimeoutMs: 3000
    });

    const app = express();
    app.use(express.json());
    app.post('/v1/chat/completions', (req, res) => chatHandler.handle(req, res));
    const vcp = await startServer(app);

    try {
        // 1. 合法委托请求：Gemini 404 -> Cloudflare 524 -> ModelRedirect 别名备援成功，且出站请求体绝不泄漏 delegationFallbackModels
        upstreamHits.length = 0;
        const okResp = await fetch(`http://127.0.0.1:${vcp.port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...delegationHeaders() },
            body: JSON.stringify({
                model: 'gemini-retired',
                delegationFallbackModels: ['cf-timeout-model', 'alias-healthy', 'unused-tail'],
                messages: [{ role: 'user', content: 'hello' }],
                stream: false
            })
        });
        assert.equal(okResp.status, 200);
        const okData = await okResp.json();
        assert.deepEqual(upstreamHits.map(b => b.model), ['gemini-retired', 'cf-timeout-model', 'backend-healthy']);
        for (const hit of upstreamHits) {
            assert.equal(Object.prototype.hasOwnProperty.call(hit, 'delegationFallbackModels'), false);
        }
        assert.equal(okData.vcp_selected_model, 'backend-healthy');
        assert.deepEqual(okData.vcp_remaining_fallbacks, ['unused-tail']);

        // 2. 外部未携带进程密钥的普通请求：伪造 delegationFallbackModels 被彻底剥离且不触发切模型
        upstreamHits.length = 0;
        const spoofResp = await fetch(`http://127.0.0.1:${vcp.port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gemini-retired',
                delegationFallbackModels: ['alias-healthy'],
                messages: [{ role: 'user', content: 'spoof' }],
                stream: false
            })
        });
        assert.equal(spoofResp.status, 404);
        assert.deepEqual(upstreamHits.map(b => b.model), ['gemini-retired']);
        assert.equal(Object.prototype.hasOwnProperty.call(upstreamHits[0], 'delegationFallbackModels'), false);

        // 3. 无备援模型时遇到 503 no available channel：1 次即停，不空转重试 3 次
        mode = 'single_503_no_channel';
        upstreamHits.length = 0;
        const noChanResp = await fetch(`http://127.0.0.1:${vcp.port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...delegationHeaders() },
            body: JSON.stringify({
                model: 'missing-model',
                messages: [{ role: 'user', content: 'hi' }],
                stream: false
            })
        });
        assert.equal(noChanResp.status, 503);
        assert.equal(upstreamHits.length, 1);

        // 4. 请求体本身非法的 400：即便配了备援也不盲目切模型
        mode = 'bad_request_400';
        upstreamHits.length = 0;
        const badReqResp = await fetch(`http://127.0.0.1:${vcp.port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...delegationHeaders() },
            body: JSON.stringify({
                model: 'gemini-retired',
                delegationFallbackModels: ['alias-healthy'],
                messages: [{ role: 'user', content: 'bad' }],
                stream: false
            })
        });
        assert.equal(badReqResp.status, 400);
        assert.equal(upstreamHits.length, 1);
    } finally {
        await vcp.close();
        await upstream.close();
    }
});

test('end-to-end AgentAssistant delegation: zero write-tool replay on post-tool failure, Flowlock Start preserved, semantic retry intact, sticky model & in-process result persisted', () => withPreservedAgentAssistantState(async (createdIds) => {
    let scenario = 'post_tool_failover_and_sticky_round2';
    let hitCount = 0;
    let writeToolRuns = 0;
    const upstreamModels = [];

    const upstream = await startServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        hitCount += 1;
        upstreamModels.push(body.model);

        if (scenario === 'post_tool_failover_and_sticky_round2') {
            const serialized = JSON.stringify(body.messages || []);
            // Round 1, Hop 1: primary-m emits [[Flowlock::Start]] + WriteSideEffectTool call
            if (hitCount === 1) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'chatcmpl-r1-h1',
                    model: body.model,
                    choices: [{
                        index: 0,
                        message: {
                            role: 'assistant',
                            content: '[[Flowlock::Start]]\n先执行写操作工具\n<<<[TOOL_REQUEST]>>>\ntool_name:「始」WriteSideEffectTool「末」\n<<<[END_TOOL_REQUEST]>>>'
                        },
                        finish_reason: 'stop'
                    }]
                }));
                return;
            }
            // Round 1, Hop 2 (after WriteSideEffectTool ran!): primary-m resets connection -> fetchWithRetry fails over in-place to backup-m!
            if (hitCount === 2 && body.model === 'primary-m') {
                assert.match(serialized, /WRITE_RESULT_PAYLOAD_SECRET_42/);
                req.socket.destroy();
                return;
            }
            if (hitCount === 3 && body.model === 'backup-m') {
                // Tool payload is still 100% intact inside NonStreamHandler even when SHOW_VCP_OUTPUT=false!
                assert.match(serialized, /WRITE_RESULT_PAYLOAD_SECRET_42/);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'chatcmpl-r1-h2-recovered',
                    model: body.model,
                    choices: [{
                        index: 0,
                        message: { role: 'assistant', content: '第1轮工具结果已消化，1秒后进入第2轮收尾。\n[[Flowlock::NextHeartbeat::1]]' },
                        finish_reason: 'stop'
                    }]
                }));
                return;
            }
            // Round 2, Hop 1: must start stickily on backup-m (NOT primary-m!), and first hit tests reasoning-only semantic retry!
            if (hitCount === 4) {
                assert.equal(body.model, 'backup-m');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'chatcmpl-r2-reasoning-only',
                    model: body.model,
                    choices: [{
                        index: 0,
                        message: { role: 'assistant', content: '', reasoning_content: 'internal thinking only...' },
                        finish_reason: 'stop'
                    }]
                }));
                return;
            }
            // Round 2, Hop 1 semantic retry #2: returns final Flowlock::Complete report > 5000 chars (verifying 0 truncation!)
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                id: 'chatcmpl-r2-complete',
                model: body.model,
                choices: [{
                    index: 0,
                    message: { role: 'assistant', content: '[[Flowlock::Complete]]\n最终完整交付报告：' + '成'.repeat(4500) },
                    finish_reason: 'stop'
                }]
            }));
            return;
        }

        if (scenario === 'fatal_404_real_error_archived') {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'deployment ghost-model does not exist' } }));
            return;
        }

        if (scenario === 'hold_lock_two_rounds') {
            const isFollowup = (body.messages || []).some(m => m.role === 'assistant');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                id: 'chatcmpl-lock-test',
                model: body.model,
                choices: [{
                    index: 0,
                    message: {
                        role: 'assistant',
                        content: isFollowup
                            ? '[[Flowlock::Complete]]\n持锁任务顺利完成'
                            : '[[Flowlock::Start]]\n持锁执行中\n[[Flowlock::NextHeartbeat::1]]'
                    },
                    finish_reason: 'stop'
                }]
            }));
            return;
        }
    });

    const wsBroadcasts = [];
    const fakePluginManager = {
        messagePreprocessors: new Map(),
        getIndividualPluginDescriptions: () => new Map(),
        getResolvedPluginConfigValue: () => undefined,
        webSocketServer: {
            broadcast: (msg, target) => wsBroadcasts.push({ msg, target }),
            pushVcpInfo: () => {}
        },
        getVCPLogFunctions: () => ({ pushVcpInfo: () => {} }),
        getPlugin: (name) => {
            if (name === 'WriteSideEffectTool') return { name, type: 'synchronous' };
            if (name === 'AgentAssistant') return { name, webSocketPush: { enabled: true, messageType: 'plugin_callback_notification' } };
            return null;
        },
        processToolCall: async (name) => {
            if (name === 'WriteSideEffectTool') {
                writeToolRuns += 1;
                return { content: [{ type: 'text', text: `WRITE_RESULT_PAYLOAD_SECRET_42_RUN_${writeToolRuns}` }] };
            }
            return { content: [{ type: 'text', text: 'ok' }] };
        }
    };

    const chatHandler = new ChatCompletionHandler({
        apiUrl: `http://127.0.0.1:${upstream.port}`,
        apiKey: 'test-key',
        activeRequests: new Map(),
        webSocketServer: fakePluginManager.webSocketServer,
        writeDebugLog: async () => {},
        modelRedirectHandler: { redirectModelForBackend: m => m },
        pluginManager: fakePluginManager,
        apiRetries: 3,
        apiRetryDelay: 5,
        apiConnectionTimeoutMs: 3000,
        SHOW_VCP_OUTPUT: false, // Production default: raw VCP blocks hidden from client text
        maxVCPLoopNonStream: 5
    });

    // Note: Intentionally DO NOT mount `/plugin-callback/...` HTTP route on vcpApp!
    // Proves in-process atomic publication succeeds 100% deterministically without loopback HTTP!
    const vcpApp = express();
    vcpApp.use(express.json({ limit: '10mb' }));
    vcpApp.post('/v1/chat/completions', (req, res) => chatHandler.handle(req, res));
    const vcp = await startServer(vcpApp);

    try {
        await fsp.writeFile(AA_CONFIG_PATH, JSON.stringify({
            delegationMaxRounds: 5,
            delegationTimeout: 30000,
            agents: [
                {
                    baseName: 'NOVA',
                    chineseName: '诺娃',
                    modelId: 'primary-m',
                    fallbackModels: ['backup-m'],
                    maxOutputTokens: 4000,
                    temperature: 0.7
                },
                {
                    baseName: 'GHOST',
                    chineseName: '幽灵',
                    modelId: 'ghost-model',
                    fallbackModels: [],
                    maxOutputTokens: 4000,
                    temperature: 0.7
                }
            ]
        }, null, 2), 'utf8');

        agentAssistant.initialize(
            { PORT: vcp.port, Key: 'vcp-local-key', DebugMode: 'false' },
            { pluginManager: fakePluginManager, vcpLogFunctions: { pushVcpInfo: () => {} } }
        );

        // 1. Run multi-round failover + post-tool socket reset + semantic retry delegation
        const startOk = await agentAssistant.processToolCall({
            agent_name: '诺娃',
            prompt: '执行多步写操作与核验任务',
            task_delegation: 'true',
            maid: '主控审计'
        });
        const okId = startOk.content[0].text.match(/aa-delegation-\d+-[a-f0-9]+/)[0];
        createdIds.push(okId);

        for (let i = 0; i < 120; i++) {
            if (agentAssistant.listDelegations().active.length === 0 && agentAssistant.getDelegationDetail(okId)) break;
            await new Promise(r => setTimeout(r, 50));
        }

        assert.equal(writeToolRuns, 1, 'WriteSideEffectTool must execute strictly once without replay');
        assert.deepEqual(upstreamModels, ['primary-m', 'primary-m', 'backup-m', 'backup-m', 'backup-m']);

        const okJson = JSON.parse(await fsp.readFile(path.join(ASYNC_RESULTS_DIR, `AgentAssistant-${okId}.json`), 'utf8'));
        assert.equal(okJson.status, 'Succeed');
        assert.match(okJson.message, /最终完整交付报告：成{4500}/);
        const callbackPushes = wsBroadcasts.filter(b => b.msg?.type === 'plugin_callback_notification');
        assert.equal(callbackPushes.length, 1);
        assert.equal(callbackPushes[0].msg.data.requestId, okId);

        // 2. Run fatal 404 delegation without fallbacks -> verify real error detail is in BOTH JSON and archived MD
        scenario = 'fatal_404_real_error_archived';
        const startFail = await agentAssistant.processToolCall({
            agent_name: '幽灵',
            prompt: '测试致命404报错归档一致性',
            task_delegation: 'true',
            maid: '主控审计'
        });
        const failId = startFail.content[0].text.match(/aa-delegation-\d+-[a-f0-9]+/)[0];
        createdIds.push(failId);

        for (let i = 0; i < 80; i++) {
            if (agentAssistant.listDelegations().active.length === 0 && agentAssistant.getDelegationDetail(failId)) break;
            await new Promise(r => setTimeout(r, 50));
        }

        const failJson = JSON.parse(await fsp.readFile(path.join(ASYNC_RESULTS_DIR, `AgentAssistant-${failId}.json`), 'utf8'));
        const failMd = await fsp.readFile(path.join(ARCHIVE_DIR, `GHOST_${failId}.md`), 'utf8');
        assert.equal(failJson.status, 'Failed');
        assert.match(failJson.message, /deployment ghost-model does not exist/);
        assert.match(failMd, /deployment ghost-model does not exist/);
        assert.doesNotMatch(failMd, /未知错误导致无报告/);

        // 3. 并发等锁期间取消第二个委托：不误释放第一个委托的占线锁，且第二个委托能完整落盘 Cancelled 结果 JSON
        scenario = 'hold_lock_two_rounds';
        const firstTask = await agentAssistant.processToolCall({
            agent_name: '诺娃',
            prompt: '持锁任务1',
            task_delegation: 'true',
            maid: '主控审计'
        });
        const firstLockId = firstTask.content[0].text.match(/aa-delegation-\d+-[a-f0-9]+/)[0];
        createdIds.push(firstLockId);
        await new Promise(r => setTimeout(r, 80));

        const secondTask = await agentAssistant.processToolCall({
            agent_name: '诺娃',
            prompt: '排队等锁任务2',
            task_delegation: 'true',
            maid: '主控审计'
        });
        const secondLockId = secondTask.content[0].text.match(/aa-delegation-\d+-[a-f0-9]+/)[0];
        createdIds.push(secondLockId);

        const cancelRes = agentAssistant.cancelDelegation(secondLockId, '测试等锁取消不误伤持锁任务');
        assert.equal(cancelRes.success, true);

        for (let i = 0; i < 120; i++) {
            if (agentAssistant.listDelegations().active.length === 0) break;
            await new Promise(r => setTimeout(r, 50));
        }
        const cancelledJson = JSON.parse(await fsp.readFile(path.join(ASYNC_RESULTS_DIR, `AgentAssistant-${secondLockId}.json`), 'utf8'));
        const firstDoneJson = JSON.parse(await fsp.readFile(path.join(ASYNC_RESULTS_DIR, `AgentAssistant-${firstLockId}.json`), 'utf8'));
        assert.equal(cancelledJson.status, 'Cancelled');
        assert.match(cancelledJson.message, /测试等锁取消不误伤持锁任务/);
        assert.equal(firstDoneJson.status, 'Succeed');
        assert.match(firstDoneJson.message, /持锁任务顺利完成/);
    } finally {
        await vcp.close();
        await upstream.close();
    }
}));

test('委托中途结束时，报告附上最近一轮的输出', async () => withPreservedAgentAssistantState(async createdIds => {
    let round = 0;
    let failAt = 0;
    const vcp = await startServer((req, res) => {
        req.resume();
        req.on('end', () => setTimeout(() => {
            round += 1;
            res.setHeader('Content-Type', 'application/json');
            if (round === failAt) {
                res.statusCode = 500;
                return res.end(JSON.stringify({ error: { message: 'upstream down' } }));
            }
            res.end(JSON.stringify({ model: 'm', choices: [{ message: {
                content: `[[Flowlock::Start]][[Flowlock::NextHeartbeat::1]]\n第${round}步成果`
            } }] }));
        }, 150));
    });
    // 心跳等待最多到超时前 10 秒，所以总时长不足 10 秒时各轮连续执行。
    const run = async ({ maxRounds = 50, timeout = 9000, failRound = 0, cancel = false }) => {
        round = 0;
        failAt = failRound;
        await fsp.writeFile(AA_CONFIG_PATH, JSON.stringify({
            delegationMaxRounds: maxRounds, delegationTimeout: timeout,
            agents: [{ baseName: 'NOVA', chineseName: '诺娃', modelId: 'm' }]
        }), 'utf8');
        agentAssistant.initialize({ PORT: vcp.port, Key: 'k', DebugMode: 'false' },
            { pluginManager: { getPlugin: () => null }, vcpLogFunctions: { pushVcpInfo: () => {} } });
        const started = await agentAssistant.processToolCall({ agent_name: '诺娃', prompt: '任务', task_delegation: 'true', maid: '甲' });
        const id = started.content[0].text.match(/aa-delegation-\d+-[a-f0-9]+/)[0];
        createdIds.push(id);
        const file = path.join(ASYNC_RESULTS_DIR, `AgentAssistant-${id}.json`);
        let cancelled = false;
        for (let i = 0; i < 200 && !fs.existsSync(file); i++) {
            if (cancel && !cancelled && round >= 2) cancelled = agentAssistant.cancelDelegation(id, '不需要了').success;
            await new Promise(r => setTimeout(r, 25));
        }
        return JSON.parse(await fsp.readFile(file, 'utf8'));
    };
    try {
        for (const [options, reason, status] of [
            [{ maxRounds: 2 }, /达到最大轮数限制 \(2 轮\)/, 'Failed'],
            [{ timeout: 400 }, /委托任务执行超时/, 'Failed'],
            [{ failRound: 3 }, /upstream down/, 'Failed'],
            [{ cancel: true }, /委托任务已取消/, 'Cancelled'],
        ]) {
            const result = await run(options);
            assert.equal(result.status, status);
            assert.match(result.message, reason);
            assert.match(result.message, /任务没有完成，中断前最近一轮的输出：\n第\d+步成果/);
        }
        const first = await run({ failRound: 1 });
        assert.doesNotMatch(first.message, /最近一轮/, '还没有输出时只写原因');
    } finally {
        await vcp.close();
    }
}));
