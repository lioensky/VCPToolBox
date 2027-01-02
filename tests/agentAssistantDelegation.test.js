'use strict';
// 异步委托的完整流程：只替换 HTTP 请求和本插件自己的配置、归档文件，不访问网络，不写磁盘。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const axios = require('axios');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler.js');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser.js');
const asyncResultStore = require('../modules/asyncResultStore.js');
const assistant = require('../Plugin/AgentAssistant/AgentAssistant.js');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function setup(t, { reply, delegationTimeout = 60000 }) {
    const callbacks = [];
    const archives = [];
    const original = { exists: fs.existsSync, read: fs.readFileSync };
    const isConfig = file => /AgentAssistant[\\/]config\.json$/.test(String(file));
    t.mock.method(fs, 'existsSync', file => isConfig(file) || original.exists(file));
    t.mock.method(fs, 'readFileSync', (file, ...rest) => isConfig(file)
        ? JSON.stringify({ delegationTimeout, agents: [{ baseName: 'DEMO', chineseName: '小测', modelId: 'demo' }] })
        : original.read(file, ...rest));
    t.mock.method(fs, 'mkdirSync', () => {});
    t.mock.method(fs, 'writeFileSync', (file, text) => { if (/AgentTask/.test(String(file))) archives.push(String(text)); });
    t.mock.method(console, 'error', () => {});
    t.mock.method(asyncResultStore, 'publishAsyncResult', async ({ payload }) => { callbacks.push(payload); });
    let round = 0;
    t.mock.method(axios, 'post', async (_url, body) => {
        const content = await reply(round++, body);
        return { data: typeof content === 'string' ? { choices: [{ message: { content } }] } : content };
    });
    assistant.initialize({ PORT: 1, Key: 'test' }, { pluginManager: {}, vcpLogFunctions: { pushVcpInfo() {} } });
    t.after(() => assistant.shutdown());
    return {
        callbacks, archives,
        async submit(prompt = '整理资料') {
            const result = await assistant.processToolCall({ agent_name: '小测', prompt, maid: '甲', task_delegation: 'true' });
            assert.equal(result.delegationId, result.content[0].text.match(/aa-delegation-\d+-[a-f0-9]+/)[0]);
            return result.delegationId;
        },
        async finished(count = 1, ms = 15000) {
            for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (callbacks.length >= count) break;
            await wait(50);
        },
    };
}

test('time spent waiting for the same Agent does not count towards the execution timeout', async t => {
    let release;
    const ctx = setup(t, {
        delegationTimeout: 1000,
        reply: round => round === 0 ? new Promise(resolve => { release = () => resolve('第一项完成。\n[[Flowlock::Complete]]'); }) : '第二项完成。\n[[Flowlock::Complete]]',
    });
    await ctx.submit('第一项');
    const second = await ctx.submit('第二项');
    await wait(2300);
    assert.equal(assistant.getDelegationDetail(second)?.status, 'queued');
    release();
    await ctx.finished(2);
    assert.deepEqual(ctx.callbacks.map(item => item.status), ['Succeed', 'Succeed']);
    assert.ok(assistant.getDelegationDetail(second).elapsedMs < 1000);
});

test('a queued delegation can be cancelled', async t => {
    let release;
    const ctx = setup(t, { reply: () => new Promise(resolve => { release = () => resolve('完成。\n[[Flowlock::Complete]]'); }) });
    await ctx.submit('第一项');
    const second = await ctx.submit('第二项');
    assistant.cancelDelegation(second);
    await ctx.finished(1);
    assert.deepEqual(ctx.callbacks.map(item => [item.requestId, item.status]), [[second, 'Cancelled']]);
    release();
    await ctx.finished(2);
    assert.equal(ctx.callbacks.length, 2);
});

// 经由真实的非流式工具循环返回，工具结果不出现在正文中（ShowVCP 默认关闭）。
async function runToolLoop(replies) {
    const queue = [...replies];
    const next = async () => ({
        ok: true, status: 200,
        arrayBuffer: async () => Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: queue.shift() }, finish_reason: 'stop' }] })),
    });
    const toolResult = () => ({ success: true, raw: 'ok', content: [{ type: 'text', text: '工具结果' }] });
    let output;
    const res = { writableEnded: false, destroyed: false, send(data) { output = JSON.parse(data.toString()); this.writableEnded = true; } };
    await new NonStreamHandler({
        apiUrl: 'http://upstream.invalid', apiKey: 'test', agentDelegation: true,
        originalBody: { model: 'demo', requestId: 'r', messages: [{ role: 'user', content: '整理资料' }] },
        abortController: new AbortController(), pluginManager: { messagePreprocessors: new Map() },
        ToolCallParser, apiRetries: 1, apiRetryDelay: 0, clientIp: '127.0.0.1', maxVCPLoopNonStream: 5,
        handoffGate: { isReady: () => false, wait: async () => {} },
        toolExecutor: { execute: async () => toolResult(), executeAll: async calls => calls.map(toolResult) },
        isToolResultError: () => false, fetchWithRetry: next, writeChatLog() {},
    }).handle({}, res, await next());
    return output;
}

test('a give-up marker written before the tool result does not end the delegation', async t => {
    const request = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」\n<<<[END_TOOL_REQUEST]>>>';
    const first = await runToolLoop([`${request}\n没有收到工具返回。\n[[Flowlock::Fail]]`, '更正：结果已送达，继续处理。']);
    assert.match(first.choices[0].message.content, /\[\[Flowlock::Fail\]\]/);
    const ctx = setup(t, { reply: round => round === 0 ? first : '资料已整理。\n[[Flowlock::Complete]]' });
    await ctx.submit();
    await ctx.finished();
    assert.equal(ctx.callbacks[0].status, 'Succeed');
    assert.match(ctx.callbacks[0].message, /资料已整理/);
});

for (const [marker, status] of [['Complete', 'Succeed'], ['Fail', 'Failed'], ['Stop', 'Stopped']]) {
    test(`a last round containing only the ${marker} marker keeps the earlier work in the report`, async t => {
        const replies = ['[[Flowlock::Start]]\n对比了三份资料，结论是甲方案更稳妥。', `[[Flowlock::${marker}]]`];
        const ctx = setup(t, { reply: round => replies[round] });
        await ctx.submit();
        await ctx.finished();
        assert.equal(ctx.callbacks[0].status, status);
        assert.match(ctx.callbacks[0].message, /甲方案更稳妥/);
        assert.doesNotMatch(ctx.callbacks[0].message, /\[\[Flowlock::/);
    });
}
