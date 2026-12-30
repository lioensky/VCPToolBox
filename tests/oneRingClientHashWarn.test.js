'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
    RawClientTimelineStrategy,
    probeRawClientTimestampBindings
} = require('../Plugin/OneRing/OneRingRawClientTimeline');
const {
    ServerInferredTimelineStrategy
} = require('../Plugin/OneRing/OneRingServerInferredTimeline');

const sha256 = text => crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');

function captureConsole(fn) {
    const logs = [];
    const warns = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args) => logs.push(args.join(' '));
    console.warn = (...args) => warns.push(args.join(' '));
    try {
        fn();
    } finally {
        console.log = origLog;
        console.warn = origWarn;
    }
    return { logs, warns };
}

function createRawStrategy(bindings) {
    return new RawClientTimelineStrategy({
        bindingInfo: { bindings },
        classifyUserContent: (text, defaultUserName) => ({ cleanText: String(text || '').trim(), senderName: defaultUserName }),
        classifyAssistantContent: (text, agentName) => ({ cleanText: String(text || '').trim(), senderName: agentName }),
        discardPatterns: []
    });
}

test('probeRawClientTimestampBindings logs on full match and warns on mismatch', () => {
    const originalAssistant = '\n\n已完成检查';
    const bindingInfo = {
        bindings: [
            { index: 1, role: 'user', timestamp: '2026-12-30 16:00:00.000', sentHash: sha256('你好') },
            { index: 2, role: 'assistant', timestamp: '2026-12-30 16:00:01.000', sentHash: sha256(originalAssistant) }
        ]
    };
    const matchedMessages = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '你好' },
        { role: 'assistant', content: originalAssistant }
    ];
    const mismatchedMessages = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '你好' },
        { role: 'assistant', content: originalAssistant.trim() }
    ];

    const ok = captureConsole(() => probeRawClientTimestampBindings(matchedMessages, bindingInfo, 'Nova', 'Vchat'));
    assert.equal(ok.logs.length, 1);
    assert.equal(ok.warns.length, 0);

    const miss = captureConsole(() => probeRawClientTimestampBindings(mismatchedMessages, bindingInfo, 'Nova', 'Vchat'));
    assert.equal(miss.logs.length, 0);
    assert.equal(miss.warns.length, 2);
    assert.match(miss.warns[0], /\[OneRingProbe\].*rawMissByRole=user:0,assistant:1/);
    assert.match(miss.warns[1], /\[OneRingProbe\].*raw mismatch samples:/);
});

test('RawClientTimelineStrategy probe and bindRawMessages warn when unmatched > 0 and log when matched', () => {
    const originalAssistant = '\n\n派发分身完成';
    const bindings = [
        { index: 1, role: 'user', timestamp: '2026-12-30 16:00:00.000', sentHash: sha256('帮我检查') },
        { index: 2, role: 'assistant', timestamp: '2026-12-30 16:00:02.000', sentHash: sha256(originalAssistant) }
    ];
    const strategy = createRawStrategy(bindings);

    const matchedMessages = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '帮我检查' },
        { role: 'assistant', content: originalAssistant }
    ];
    const mismatchedMessages = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '帮我检查' },
        { role: 'assistant', content: originalAssistant.trim() }
    ];

    const ok = captureConsole(() => {
        strategy.probe(matchedMessages, 'Nova', 'Vchat', 'raw-authoritative');
        strategy.bindRawMessages('Nova', 'Vchat', matchedMessages, 'Spike');
    });
    assert.equal(ok.logs.length, 2);
    assert.equal(ok.warns.length, 0);

    const miss = captureConsole(() => {
        strategy.probe(mismatchedMessages, 'Nova', 'Vchat', 'raw-authoritative');
        strategy.bindRawMessages('Nova', 'Vchat', mismatchedMessages, 'Spike');
    });
    assert.equal(miss.logs.length, 0);
    assert.equal(miss.warns.length, 3);
    assert.match(miss.warns[0], /\[OneRingProbe\].*unmatched=1/);
    assert.match(miss.warns[1], /\[OneRingProbe\].*unmatched hash samples:/);
    assert.match(miss.warns[2], /\[OneRing\] Client timestamp authoritative hash map .*unmatched=1/);

    const suppressed = captureConsole(() => {
        strategy.bindRawMessages('Nova', 'Vchat', mismatchedMessages, 'Spike', 'only', { suppressLog: true });
    });
    assert.equal(suppressed.logs.length, 0);
    assert.equal(suppressed.warns.length, 0);
});

test('ServerInferredTimelineStrategy bindPostBlocks warns on mismatch and logs on full match', () => {
    const bindings = [
        { index: 1, role: 'assistant', timestamp: '2026-12-30 16:00:05.000', sentHash: sha256('\n\n原文') }
    ];
    const strategy = new ServerInferredTimelineStrategy({
        bindingInfo: { bindings },
        debug: true
    });

    const ok = captureConsole(() => {
        strategy.bindPostBlocks('Nova', 'Vchat', [{ index: 1, role: 'assistant', text: '\n\n原文', senderName: 'Nova' }]);
    });
    assert.equal(ok.logs.length, 1);
    assert.equal(ok.warns.length, 0);

    const miss = captureConsole(() => {
        strategy.bindPostBlocks('Nova', 'Vchat', [{ index: 1, role: 'assistant', text: '原文', senderName: 'Nova' }]);
    });
    assert.equal(miss.logs.length, 0);
    assert.equal(miss.warns.length, 2);
    assert.match(miss.warns[0], /hashMismatch=1/);
    assert.match(miss.warns[1], /Client timestamp hash mismatch samples:/);
});
