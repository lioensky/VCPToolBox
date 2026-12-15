'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildInputAudit } = require('../modules/inputAudit');
const { projectToolBatchForUpstream, buildToolPayloadMessage } = require('../modules/toolResultBatch');

const image = { type: 'image_url', image_url: { url: 'https://example.org/private' } };
const text = { type: 'text', text: 'private' };

test('真实投影：原生图片移到工具批次后，保留来源且不改变请求', () => {
    const result = { role: 'tool', tool_call_id: 'private', content: [image, text] };
    const body = { messages: [
        { role: 'system', content: 'private' }, { role: 'developer', content: 'private' },
        { role: 'user', content: 'private' },
        { role: 'assistant', tool_calls: [{ id: 'private', function: { name: 'Demo' } }] }, result,
    ], tools: [{ description: 'private' }] };
    const receipts = new WeakMap([[result, { round: 3, groups: [{ name: 'Demo' }] }]]);
    const projected = projectToolBatchForUpstream(body, receipts);
    const audit = buildInputAudit(projected, receipts);
    assert.deepEqual(projected, projectToolBatchForUpstream(body));
    assert.equal(audit.items.find(i => i.kind === 'system').count, 2);
    assert.equal(audit.items.find(i => i.kind === 'message').chars, 7);
    assert.deepEqual(audit.items.filter(i => i.kind === 'tool').map(i => [i.name, i.round]), [['Demo', 3]]);
    assert.deepEqual(audit.items.find(i => i.kind === 'image'), { kind: 'image', source: '消息 6', round: 3 });
    assert.doesNotMatch(JSON.stringify(audit), /private|https|example/);
});

test('多模态分段不多算换行，不回传异常名称和内嵌数据', async () => {
    const groups = [{ name: 'One', parts: [text, image] }, { name: 'private/url', parts: [text] }];
    const msg = await buildToolPayloadMessage(groups);
    const gif = { type: 'image_url', image_url: 'data:image/gif;base64,R0lGODlhAQACAA==' };
    const audit = buildInputAudit({ messages: [msg, { role: 'user', content: [gif] }] }, new WeakMap([[msg, { round: 1, groups }]]));
    const tools = audit.items.filter(i => i.kind === 'tool');
    assert.deepEqual(tools.map(i => i.name), ['One', undefined]);
    assert.equal(tools[0].chars + tools[1].chars, msg.content.map(p => p.text).join('').length);
    assert.ok(audit.items.some(i => i.width === 1 && i.height === 2));
    assert.doesNotMatch(JSON.stringify(audit), /private|https|base64/);
});

test('限制条数与编码字节数', () => {
    for (const message of [{ role: 'user', content: [image] }, { role: 'tool', name: 'X'.repeat(64), content: 'private' }]) {
        const audit = buildInputAudit({ messages: Array(300).fill(message) });
        assert.equal(audit.truncated, true);
        assert.ok(audit.items.length <= 200 && Buffer.byteLength(JSON.stringify(audit)) <= 16384);
    }
});
