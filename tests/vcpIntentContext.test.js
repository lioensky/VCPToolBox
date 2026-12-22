'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rawSha256 } = require('../Plugin/OneRing/OneRingTimelineCommon');
const {
    extractTextForHash,
    stripTopicSponsorWrapper,
    buildVcpIntentContext,
    computeSurvivingIntentBindings,
    recordPostReplaceIntentHash,
    matchVerifiedIntent
} = require('../modules/vcpIntentContext');
const {
    findLastRealUserMessage,
    resolveLatestIntentMessage,
    applyDetectorsToMessages
} = require('../modules/messageProcessor');
const VCPTimeLine = require('../Plugin/VCPTimeLine/VCPTimeLine');

function bindingFor(messages, index, extra = {}) {
    const msg = messages[index];
    const text = extractTextForHash(msg.content);
    return {
        messageId: `msg_${index}`,
        role: msg.role,
        timestamp: 1700000000000 + index,
        sentMessageHash: `sha256:${rawSha256(text)}`,
        sentMessageIndex: index,
        ...extra
    };
}

test('buildVcpIntentContext 零开销快速退出并拒绝伪造 role/hash 与剥空正文', () => {
    const messages = [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '[Nova的发言]:\n' },
        { role: 'assistant', content: '[Nova的发言]:\n真实任务' }
    ];
    assert.equal(buildVcpIntentContext(messages, null), null);
    assert.equal(buildVcpIntentContext(messages, {
        messageTimestampBindings: [bindingFor(messages, 0, { isPluginIntent: true })]
    }), null);
    assert.equal(buildVcpIntentContext(messages, {
        messageTimestampBindings: [
            bindingFor(messages, 1, { isPluginIntent: true, speakerName: 'Nova' }),
            {
                ...bindingFor(messages, 2, { isPluginIntent: true, speakerName: 'Nova' }),
                sentMessageHash: 'sha256:' + '0'.repeat(64)
            }
        ]
    }), null);
});

test('buildVcpIntentContext 在尾部空白差异下仍存服务端实际 rawSha256', () => {
    const text = '[Nova的发言]:\n排查代码图谱';
    const messages = [{ role: 'assistant', content: text }];
    const ctx = buildVcpIntentContext(messages, {
        messageTimestampBindings: [{
            messageId: 'm0',
            role: 'assistant',
            timestamp: 1700000000000,
            sentMessageIndex: 0,
            sentMessageHash: `sha256:${rawSha256(`${text}\n`)}`,
            isPluginIntent: true,
            speakerName: 'Nova'
        }]
    });
    assert.ok(ctx);
    assert.equal(ctx.entries.length, 1);
    assert.equal(ctx.entries[0].rawOrigHash, rawSha256(text));
    assert.equal(ctx.entries[0].postReplaceHashes.has(rawSha256(text)), true);
});

test('stripTopicSponsorWrapper 兼容特殊字符名、无冒号、尾空白与 CreateFlowlockTopic 原文', () => {
    assert.equal(
        stripTopicSponsorWrapper('[Nova[v2]+A的发言]:\n请查图谱\n\n[该发言发送自topic_123话题]\n', 'Nova[v2]+A'),
        '请查图谱'
    );
    assert.equal(
        stripTopicSponsorWrapper('[Nova的发言] 补充说明', 'Nova'),
        '补充说明'
    );
    assert.equal(
        stripTopicSponsorWrapper('帮我排查代码图谱为什么没命中', 'Nova'),
        '帮我排查代码图谱为什么没命中'
    );
    assert.equal(
        stripTopicSponsorWrapper('[Nova的发言]:\n任务正文\n\n> 引用上下文\n\n[该发言发送自topic_src话题]', 'Nova'),
        '任务正文\n\n> 引用上下文'
    );
});

test('resolveLatestIntentMessage 覆盖纯 AI、混合话题、裸公式优先级与老函数零变化', () => {
    const pureAi = [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: '[Nova的发言]:\n查代码图谱\n\n[该发言发送自topic_a话题]' },
        { role: 'user', content: '[系统提示:] 这是从另一个话题派来的独立任务。' }
    ];
    const ctxPure = buildVcpIntentContext(pureAi, {
        messageTimestampBindings: [bindingFor(pureAi, 1, { isPluginIntent: true, speakerName: 'Nova' })]
    });
    const r1 = resolveLatestIntentMessage(pureAi, { vcpIntentContext: ctxPure });
    assert.equal(r1.index, 1);
    assert.equal(r1.source, 'plugin_intent');
    assert.equal(r1.rawContent, '查代码图谱');
    assert.equal(r1.speakerName, 'Nova');

    const legacy = findLastRealUserMessage(pureAi);
    assert.equal(legacy.index, -1);
    assert.equal('message' in legacy, false);
    assert.equal('source' in legacy, false);

    const mixedWithFormula = [
        { role: 'user', content: '旧人类话题' },
        { role: 'assistant', content: '旧回复' },
        { role: 'assistant', content: '[Nova的发言]:\n新派工任务' },
        { role: 'user', content: '$$势陷[∂a ∧ ∇b]_φ ⇝ 思奇 σ_∞(c ⊖ φ) →_{τ,x} ?$$' }
    ];
    const ctxMixed = buildVcpIntentContext(mixedWithFormula, {
        messageTimestampBindings: [bindingFor(mixedWithFormula, 2, { isPluginIntent: true, speakerName: 'Nova' })]
    });
    const r2 = resolveLatestIntentMessage(mixedWithFormula, { vcpIntentContext: ctxMixed });
    assert.equal(r2.index, 2);
    assert.equal(r2.source, 'plugin_intent');
    assert.equal(r2.rawContent, '新派工任务');
});

test('存活位置锁定防同文抢占与 endIndex 防跨界错认', () => {
    const messages = [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: '完全相同的一段话' },
        { role: 'user', content: '中间提问' },
        { role: 'assistant', content: '完全相同的一段话' }
    ];
    const ctx = buildVcpIntentContext(messages, {
        messageTimestampBindings: [bindingFor(messages, 1, { isPluginIntent: true, speakerName: 'Nova' })]
    });
    const resolved = resolveLatestIntentMessage(messages, { vcpIntentContext: ctx });
    // [3] 未认证，不能抢占锁定在 [1] 的身份
    assert.equal(resolved.index, 2);
    assert.equal(resolved.source, 'user');

    // endIndex 在 [1] 之前，[3] 同文仍被 [1] 之外的真实位置锁定而不越界错认
    const afterMessages = [
        { role: 'assistant', content: '同文' },
        { role: 'system', content: 'rag block' },
        { role: 'assistant', content: '同文' }
    ];
    const afterCtx = buildVcpIntentContext(afterMessages, {
        messageTimestampBindings: [bindingFor(afterMessages, 2, { isPluginIntent: true, speakerName: 'Nova' })]
    });
    const bounded = resolveLatestIntentMessage(afterMessages, {
        vcpIntentContext: afterCtx,
        endIndex: 0
    });
    assert.equal(bounded.index, -1);
});

test('splice 移位 + OneRing 尾通知 + superDetectors 改写仍稳定命中并忽略空改写', () => {
    const original = [
        { role: 'system', content: 'sys' },
        { role: 'assistant', content: '[Nova的发言]:\n排查 alpha 问题\n' }
    ];
    const ctx = buildVcpIntentContext(original, {
        messageTimestampBindings: [bindingFor(original, 1, { isPluginIntent: true, speakerName: 'Nova' })]
    });

    // 模拟 MemoryThinkingTray splice 移位 + OneRing 追加尾通知
    const afterOneRing = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '[系统提示:]\n插入提示' },
        { role: 'assistant', content: '[Nova的发言]:\n排查 alpha 问题\n\n[OneRing通知:Nova于2026-12-22 15:00:00发送于Vchat]' }
    ];
    const afterReplace = resolveLatestIntentMessage(afterOneRing, { vcpIntentContext: ctx });
    assert.equal(afterReplace.index, 2);
    assert.equal(afterReplace.rawContent, '排查 alpha 问题');

    // 模拟 superDetectors 改写
    const afterDetectors = applyDetectorsToMessages(afterOneRing, {
        vcpIntentContext: ctx,
        superDetectors: [{ find: 'alpha', replace: 'BETA', isRegex: false }]
    });
    const afterDetRes = resolveLatestIntentMessage(afterDetectors, { vcpIntentContext: ctx });
    assert.equal(afterDetRes.index, 2);
    assert.equal(afterDetRes.rawContent, '排查 alpha 问题');

    // 空改写不会把空 Hash 塞进 postReplaceHashes
    const surviving = computeSurvivingIntentBindings(ctx, afterDetectors, { allowStripContextTail: true });
    const changed = recordPostReplaceIntentHash(
        ctx,
        2,
        afterDetectors[2],
        { role: 'assistant', content: '   ' },
        surviving,
        new Set(),
        { allowStripContextTail: true }
    );
    assert.equal(changed, false);
    assert.equal(matchVerifiedIntent(ctx, 2, { role: 'assistant', content: '   ' }, surviving, new Set()), null);
});

test('VCPTimeLine.findLatestRealMessage 保留空 AI 跳过与 [系统通知] 过滤', () => {
    const messages = [
        { role: 'user', content: '真实提问' },
        { role: 'user', content: '[系统通知]\n无实义通知\n[系统通知结束]' },
        { role: 'assistant', content: '有效回复' },
        { role: 'assistant', content: '   ' }
    ];
    assert.equal(VCPTimeLine.findLatestRealMessage(messages, 'user'), '真实提问');
    assert.equal(VCPTimeLine.findLatestRealMessage(messages, 'assistant'), '有效回复');
    assert.equal(VCPTimeLine.findLatestRealMessage(messages, 'assistant', {}, 2), '');
});
