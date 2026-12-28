'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');

const chunk = (content, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;

async function runStream(chunks) {
    const writes = [];
    let toolCalls = 0;
    let upstreamRequests = 0;
    const res = {
        headersSent: true, writableEnded: false, destroyed: false,
        write(data, done) { writes.push(data); done?.(); return true; },
        end() { this.writableEnded = true; },
    };
    const toolResult = () => ({ success: true, raw: 'ok', content: [{ type: 'text', text: '工具结果' }] });
    const context = {
        apiUrl: 'http://upstream.invalid', apiKey: 'test',
        originalBody: { model: 'test', requestId: 'r', messages: [{ role: 'user', content: '你好' }] },
        abortController: new AbortController(),
        pluginManager: { messagePreprocessors: new Map() },
        ToolCallParser, apiRetries: 1, apiRetryDelay: 0, clientIp: '127.0.0.1',
        handoffGate: { isReady: () => false, wait: async () => {} },
        toolExecutor: {
            execute: async () => { toolCalls++; return toolResult(); },
            executeAll: async calls => { toolCalls += calls.length; return calls.map(toolResult); },
        },
        isToolResultError: () => false, writeChatLog() {}, maxVCPLoopStream: 3,
        fetchWithRetry: async () => { upstreamRequests++; throw new Error('unexpected request'); },
    };
    const body = Readable.from(chunks.map(Buffer.from));
    await new StreamHandler(context).handle({}, res, { ok: true, status: 200, body });
    const text = writes.join('');
    const forwarded = text.split('\n').filter(line => line.startsWith('data: {')).flatMap(line => {
        try { return [JSON.parse(line.slice(6))]; } catch { return []; }
    });
    return { text, forwarded, res, toolCalls, upstreamRequests, body };
}

const toolRequest = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」Demo「末」\n<<<[END_TOOL_REQUEST]>>>';

test('a reply stuck repeating one short piece is stopped early and tool calls in it are not run', async () => {
    const frames = [chunk(`先查一下。\n${toolRequest}\n斤 1;3;`)];
    for (let i = 0; i < 2000; i++) frames.push(chunk('0;'));
    const { text, res, toolCalls, upstreamRequests, body } = await runStream(frames);
    const zeros = (text.match(/0;/g) || []).length;
    assert.ok(zeros < 800, `stopped early, forwarded ${zeros}`);
    assert.match(text, /模型输出陷入重复，已中断/);
    assert.equal(text.split('data: [DONE]').length - 1, 1);
    assert.equal(res.writableEnded, true);
    assert.equal(toolCalls, 0);
    assert.equal(upstreamRequests, 0);
    assert.equal(body.destroyed, true);
});

test('a reply that turns into blank padding is stopped', async () => {
    const frames = [chunk('先说两句。')];
    for (let i = 0; i < 1500; i++) frames.push(chunk(i % 7 ? '  \u200b ' : '\n   '));
    const { text } = await runStream(frames);
    assert.match(text, /模型输出陷入重复，已中断/);
});

test('long tables, code and prose are not stopped', async () => {
    const rows = Array.from({ length: 120 }, (_, i) => `| ${i} | 第 ${i} 行 | 状态 ${i % 3 === 0 ? '通过' : '待查'} | ${'值'.repeat(i % 5 + 1)} |\n`).join('');
    const code = Array.from({ length: 80 }, (_, i) => `  const item${i} = list[${i}] ?? null;\n`).join('');
    const prose = '这一段是正常的长回答，会讨论不同的情况和理由。'.repeat(3) + Array.from({ length: 60 }, (_, i) => `第 ${i} 点：依据编号 ${i * 7}。`).join('');
    const frames = [...(rows + code + prose).match(/[\s\S]{1,40}/g).map(part => chunk(part)), chunk('', 'stop'), 'data: [DONE]\n\n'];
    const { text } = await runStream(frames);
    assert.doesNotMatch(text, /陷入重复/);
    assert.match(text, /第 59 点/);
});
