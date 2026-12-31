'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const filename = path.resolve(__dirname, '../Plugin/OneRing/OneRing.js');
const fuzzy = require('../Plugin/OneRing/OneRingFuzzy.js');
const timelineCommon = require('../Plugin/OneRing/OneRingTimelineCommon.js');

const batch = (ts, body = '[本轮工具调用摘要:]\nFileOperator 调用成功 (记录ID: tcr-1)。\n[本轮工具调用摘要结束]') => ({
    role: 'user',
    content: `<<<[VCP_TOOL_BATCH_START:${ts}]>>>\n\n${body}\n\n<<<[VCP_TOOL_BATCH_END:${ts}]>>>`
});

function loadRingWithSimilaritySpy() {
    const similarityCalls = [];
    const sandbox = {
        module: { exports: {} },
        __dirname: path.dirname(filename),
        console,
        process,
        require(name) {
            if (name === './OneRingFuzzy.js') return fuzzy;
            if (name === './OneRingFuzzyPool.js') {
                return {
                    async similarity(a, b) {
                        similarityCalls.push([a, b]);
                        return fuzzy.similarity(a, b);
                    },
                    close() {}
                };
            }
            if (name === './OneRingTimelineCommon.js') return timelineCommon;
            if (name === './OneRingMemo.js') {
                return { DEFAULT_CONFIG: {}, injectMemo: messages => messages };
            }
            if (name.startsWith('./') || name === 'chokidar') return {};
            if (name.startsWith('.')) return require(path.resolve(path.dirname(filename), name));
            return require(name);
        }
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    const ring = sandbox.module.exports;
    ring._extractLocalPostBlocks = () => [];
    ring._createTimelineStrategy = () => ({
        hasClientTimestampTruth: false,
        bindPostBlocks: () => ({ verifiedBindings: [] })
    });
    ring._findRetryTargetTurn = () => null;
    ring._createPendingTurn = () => null;
    return { ring, similarityCalls };
}

test('dedupe skips adjacent hosted tool result batches without invoking fuzzy similarity', async () => {
    const { ring, similarityCalls } = loadRingWithSimilaritySpy();
    const first = batch('2026-12-31T23:00:01.000+08:00');
    const second = batch('2026-12-31T23:00:02.000+08:00');

    const result = await ring._processOnlyMessagesForUpstream([first, second], 'Nova', 'Vchat', 'Spike', 0.98, null);

    assert.equal(result.length, 2);
    assert.deepEqual(Array.from(result, m => m.content), [first.content, second.content]);
    assert.equal(similarityCalls.length, 0);
});

test('dedupe skips pairs between a tool result batch and adjacent user messages', async () => {
    const { ring, similarityCalls } = loadRingWithSimilaritySpy();
    const toolBatch = batch('2026-12-31T23:00:03.000+08:00');
    const sameUser = { role: 'user', content: toolBatch.content.trim() + ' 请帮我看看' };
    const repeatedUser = { role: 'user', content: '请帮我看看这个报错' };

    const result = await ring._processOnlyMessagesForUpstream(
        [sameUser, toolBatch, repeatedUser, { ...toolBatch }, { ...repeatedUser }],
        'Nova',
        'Vchat',
        'Spike',
        0.98,
        null
    );

    assert.equal(result.length, 5);
    assert.equal(similarityCalls.length, 0);
});

test('dedupe still merges adjacent duplicate normal user messages', async () => {
    const { ring, similarityCalls } = loadRingWithSimilaritySpy();
    const msg = { role: 'user', content: '你好，帮我查一下配置' };

    const result = await ring._processOnlyMessagesForUpstream([msg, { ...msg }], 'Nova', 'Vchat', 'Spike', 0.98, null);

    assert.equal(result.length, 1);
    assert.equal(similarityCalls.length, 1);
});

test('dedupe does not treat multimodal user messages containing batch text as tool batches', async () => {
    const { ring, similarityCalls } = loadRingWithSimilaritySpy();
    const toolBatch = batch('2026-12-31T23:00:04.000+08:00');
    const imageWithBatch = {
        role: 'user',
        content: [
            { type: 'text', text: toolBatch.content },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
        ]
    };

    const result = await ring._processOnlyMessagesForUpstream(
        [imageWithBatch, { ...imageWithBatch }],
        'Nova',
        'Vchat',
        'Spike',
        0.98,
        null
    );

    assert.equal(result.length, 1);
    assert.equal(similarityCalls.length, 1);
});
