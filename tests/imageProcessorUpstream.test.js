'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const trust = require('../modules/trustRuntime');
const { readDescription } = require('../Plugin/ImageProcessor/readDescription');

async function setup(t, respond) {
    // Load a separate plugin instance so its SQLite cache stays out of the running service.
    const dir = await fs.mkdtemp(path.join(__dirname, 'image-processor-'));
    const file = path.join(dir, 'image-processor.js');
    await fs.copyFile(require.resolve('../Plugin/ImageProcessor/image-processor'), file);
    await fs.copyFile(require.resolve('../Plugin/ImageProcessor/readDescription'), path.join(dir, 'readDescription.js'));
    const processor = require(file);
    t.after(async () => {
        await processor.shutdown();
        await fs.rm(dir, { recursive: true, force: true });
    });

    const server = http.createServer(respond);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    t.mock.method(trust, 'upstream', () => ({
        apiUrl: `http://127.0.0.1:${server.address().port}/`, apiKey: 'test-only'
    }));
    await processor.initialize({ MultiModalModel: 'vision', MultiModalPrompt: 'Describe' });
    return processor;
}

const messages = [{ role: 'user', content: [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }
] }];
const description = 'A blue square next to a red circle.';

test('ImageProcessor uses the host upstream without plugin credentials on a cache miss', async t => {
    const calls = [];
    const processor = await setup(t, (req, res) => {
        calls.push([req.url, req.headers.authorization]);
        req.resume();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { content: description } }] }));
    });
    const first = await processor.processMessages(messages);
    assert.ok(first[0].content[0].text.includes(description));
    assert.deepEqual(await processor.processMessages(messages), first);
    assert.deepEqual(calls, [['/v1/chat/completions', 'Bearer test-only']]);
});

test('三路同图并发共用一次 SSE 回包，召回和聊天各自保留编号与格式', async t => {
    const payloads = [];
    const processor = await setup(t, async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        payloads.push(JSON.parse(body));
        // Some gateways leave the JSON header in place when returning SSE.
        res.setHeader('Content-Type', 'application/json');
        res.write(': keep-alive\r\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"private"}}]}\r\n\r\n');
        res.write('data: {"choices":[{"delta":{"content":"A blue square "}}]}\r\n\r\n');
        res.end('data:{"choices":[{"delta":{"content":"next to a red circle."}}]}\n\ndata: [DONE]\n\n');
    });
    const twice = [{ role: 'user', content: [...messages[0].content, ...messages[0].content] }];
    // 独立请求并发进入，即使单条消息的并发配置为 1 也能覆盖三个等待者。
    const [recall, chat, preview] = await Promise.all([
        processor.processMessages(messages, { forRecall: true }),
        processor.processMessages(twice),
        processor.processMessages(messages, { forRecall: true })
    ]);
    assert.deepEqual(preview, recall);
    assert.equal(recall[0].content[0].text, `媒体 1：${description}`);
    assert.ok(chat[0].content[0].text.includes(`[MULTIMODAL_DATA_1_Info: ${description}]\n[MULTIMODAL_DATA_2_Info: ${description}]`));
    assert.deepEqual(await processor.processMessages(twice), chat);
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].stream, false);
});

test('首个请求取消后，并发等待者仍能完成转写并写入缓存', { timeout: 5000 }, async t => {
    let started;
    const request = new Promise(resolve => { started = resolve; });
    let calls = 0;
    const processor = await setup(t, (req, res) => {
        calls++;
        req.resume();
        started(res);
    });
    const controller = new AbortController();
    const first = processor.processMessages(messages, { signal: controller.signal });
    const res = await request;
    const second = processor.processMessages(messages, { forRecall: true });
    controller.abort();
    await assert.rejects(first, { name: 'AbortError' });
    res.end(JSON.stringify({ choices: [{ message: { content: description } }] }));
    const result = await second;
    assert.equal(result[0].content[0].text, `媒体 1：${description}`);
    assert.deepEqual(await processor.processMessages(messages, { forRecall: true }), result);
    assert.equal(calls, 1);
});

test('流中途断开时不缓存半截描述，失败后同图可以重新请求', async t => {
    let calls = 0;
    const processor = await setup(t, (req, res) => {
        req.resume();
        res.setHeader('Content-Type', 'text/event-stream');
        if (++calls <= 3) {
            res.end('data: {"choices":[{"delta":{"content":"This description is long enough but incomplete"}}]}\n\n');
        } else {
            res.end(`data: ${JSON.stringify({ choices: [{ message: { content: description }, finish_reason: 'stop' }] })}\n\n`);
        }
    });
    const [recall, chat] = await Promise.all([
        processor.processMessages(messages, { forRecall: true }), processor.processMessages(messages)
    ]);
    assert.deepEqual(recall, messages);
    assert.match(chat[0].content[0].text, /多模态数据转译失败/);
    assert.equal(calls, 3);
    const retry = await processor.processMessages(messages, { forRecall: true });
    assert.equal(retry[0].content[0].text, `媒体 1：${description}`);
    assert.equal(calls, 4);
});

test('JSON 和 SSE 拼接文本块，结束帧的空消息保留先前增量', async () => {
    const content = [{ type: 'text', text: 'A blue square ' }, { type: 'reasoning', text: 'private' },
        { type: 'text', text: 'next to a red circle.' }];
    const frame = choice => JSON.stringify({ choices: [choice] });
    assert.equal(await readDescription(new Response(frame({ message: { content } }))), description);
    const stream = `data: ${frame({ delta: { content } })}\n\ndata: ${frame({ message: { content: '' }, finish_reason: 'stop' })}\n\n`;
    assert.equal(await readDescription(new Response(stream)), description);
});

test('JSON 和 SSE 拒绝异常结束和 HTTP 200 错误，错误帧优先于后续 DONE', async () => {
    const partial = `data: ${JSON.stringify({ choices: [{ delta: { content: description } }] })}\n\n`;
    const done = '\n\ndata: [DONE]\n\n';
    const filtered = JSON.stringify({ choices: [{ message: { content: description }, finish_reason: 'content_filter' }] });
    await assert.rejects(readDescription(new Response(filtered)), /content_filter/);
    await assert.rejects(readDescription(new Response(partial + 'data: {"choices":[{"finish_reason":"network_error"}]}' + done)), /network_error/);
    await assert.rejects(readDescription(new Response(partial + 'event: error\ndata: {"message":"failed"}' + done)), /错误/);
    const error = JSON.stringify({ error: { message: 'Rate limit exceeded for private-account' } });
    for (const body of [error, partial + 'data: ' + error + done]) {
        await assert.rejects(readDescription(new Response(body)), err => /限流/.test(err.message) && !err.message.includes('private-account'));
    }
});

test('上游送出响应头后挂起，单次超时后同图等待者共享下一次尝试', { timeout: 5000 }, async t => {
    let calls = 0;
    const processor = await setup(t, (req, res) => {
        req.resume();
        if (++calls === 1) {
            res.setHeader('Content-Type', 'text/event-stream');
            res.write(': keep-alive\n\n');
            return;
        }
        res.end(JSON.stringify({ choices: [{ message: { content: description } }] }));
    });
    // 只缩短首次尝试，用真实 node-fetch 连接验证正文读取也受超时保护。
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', () => timeout(300), { times: 1 });
    const [first, second] = await Promise.all([
        processor.processMessages(messages), processor.processMessages(messages, { forRecall: true })
    ]);
    assert.ok(first[0].content[0].text.includes(description));
    assert.equal(second[0].content[0].text, `媒体 1：${description}`);
    assert.equal(calls, 2);
});
