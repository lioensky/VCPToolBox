'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const { createAgentSoulPlugin } = require('../index');

function makeMessages(systemText, userText, agentName = '慈珩') {
  const msgs = [
    { role: 'system', content: systemText },
    { role: 'user', content: userText }
  ];
  Object.defineProperty(msgs, '__oneRingMeta', {
    value: { agentName, frontendSource: 'Vchat', conversationId: 'topic_1' },
    enumerable: false,
    configurable: true
  });
  return msgs;
}

test('full lifecycle: affect with reason, thread resolve cascade, no_follow_up, pill burn, protected confirmation, experience, anti-resurrection, isolation', async () => {
  let now = Date.UTC(2026, 11, 20, 15, 0, 0);
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩,瑶序',
    AGENTSOUL_CONTEXT_BUDGET: '900',
    AGENTSOUL_DRIFT_CHECK_TURNS: '3',
    AGENTSOUL_MENTION_COOLDOWN_HOURS: '0',
    AGENTSOUL_AUTO_IMPORT_LEGACY: 'false'
  });

  try {
    // 1. Open a real named thread + linked affect with natural reason
    const thrWrap = await plugin.processToolCall({
      agentName: '慈珩', command: 'thread', action: 'open',
      title: 'fetch failed 排查', summary: '怀疑和压缩超时有关，先搁置', kind: 'follow_up'
    });
    assert.equal(thrWrap.status, 'success');
    const thrRes = thrWrap.result;

    const affWrap = await plugin.processToolCall({
      agentName: '慈珩', command: 'affect', action: 'set',
      mood: '牵挂', intensity: 0.8, reason: '冬竹子等 fetch failed 等烦了', threadId: thrRes.id
    });
    assert.equal(affWrap.status, 'success');

    // Error path must match Plugin.js direct contract: top-level status='error' with error message
    const errWrap = await plugin.processToolCall({
      agentName: '慈珩', command: 'unknown_cmd'
    });
    assert.equal(errWrap.status, 'error');
    assert.equal(typeof errWrap.error, 'string');
    assert.ok(errWrap.error.length > 0);

    // 2. Also open a second thread for no_follow_up check
    const noFollowThr = (await plugin.processToolCall({
      agentName: '慈珩', command: 'thread', action: 'open',
      title: '老体检复查', summary: '之前说等有空去'
    })).result;

    // 3. Remember fact + update (supersedes old value) + protected S3 confirmation
    const f1 = (await plugin.processToolCall({
      agentName: '慈珩', command: 'remember', category: 'preference',
      key: '回复风格', value: '多用长段落详细分析'
    })).result;
    assert.equal(f1.action, 'created');

    const f2 = (await plugin.processToolCall({
      agentName: '慈珩', command: 'remember', category: 'preference',
      key: '回复风格', value: '闲聊时短句自然点'
    })).result;
    assert.equal(f2.action, 'updated');
    assert.equal(f2.supersededId, f1.id);

    const coreAttempt = (await plugin.processToolCall({
      agentName: '慈珩', command: 'remember', category: 'core_identity',
      key: '底色', value: '改成冷漠机器人'
    })).result;
    assert.equal(coreAttempt.action, 'pending_confirmation');

    // 4. Single-turn pill (S2)
    await plugin.processToolCall({
      agentName: '慈珩', command: 'pill', text: '这次回复控制在三句以内', source: 'self'
    });

    // 5. Experience (R6)
    const exp = (await plugin.processToolCall({
      agentName: '慈珩', command: 'experience', scene: 'casual',
      trigger: '冬竹子吐槽烦躁', guidance: '先陪着听两句，别急着列 123 方案'
    })).result;
    await plugin.processToolCall({
      agentName: '慈珩', command: 'experience', action: 'promote', id: exp.id, note: '冬竹子说这样很舒服'
    });

    // Turn 1: should inject pill, reason-bearing affect, both threads, updated preference, experience, and anti-resurrection against stale diary
    const staleDiarySystem = '[[历史日记]] 冬竹子以前说过回复风格是多用长段落详细分析。\n{{AgentSoul}}';
    const turn1 = await plugin.processMessages(makeMessages(staleDiarySystem, '今天排查有点烦躁，想吐槽聊聊'));
    const sys1 = getInjectedCombinedText(turn1);
    assert.doesNotMatch(turn1[0].content, /这次回复控制在三句以内/, 'dynamic pill must not pollute system prefix');
    assert.match(sys1, /这次回复控制在三句以内/);
    assert.match(sys1, /冬竹子等 fetch failed 等烦了/);
    assert.match(sys1, /fetch failed 排查/);
    assert.match(sys1, /闲聊时短句自然点/);
    assert.match(sys1, /先陪着听两句/);
    assert.match(sys1, /多用长段落详细分析」已更新/);

    // Member isolation: 瑶序 must not see 慈珩's affect, pill, or threads
    const yaoTurn = await plugin.processMessages(makeMessages('{{AgentSoul}}', '早啊', '瑶序'));
    assert.doesNotMatch(getInjectedCombinedText(yaoTurn), /fetch failed 排查/);
    assert.doesNotMatch(getInjectedCombinedText(yaoTurn), /这次回复控制在三句以内/);

    // Turn 2: pill must already be burned (gone!)
    const turn2 = await plugin.processMessages(makeMessages('{{AgentSoul}}', '嗯嗯，那我歇会儿'));
    assert.doesNotMatch(getInjectedCombinedText(turn2), /这次回复控制在三句以内/);

    // Turn 3: drift self-check should appear (interval=3)
    const turn3 = await plugin.processMessages(makeMessages('{{AgentSoul}}', '再陪我待两分钟'));
    assert.match(getInjectedCombinedText(turn3), /轻声自省/);

    // 6. Resolve thread -> cascades to linked affect (residual 0.2 => intensity 0.8 * 0.2 = 0.16 => echo stage!)
    const resolved = (await plugin.processToolCall({
      agentName: '慈珩', command: 'thread', action: 'resolve', id: thrRes.id
    })).result;
    assert.equal(resolved.resolvedAffects, 1);

    const affAfter = (await plugin.processToolCall({
      agentName: '慈珩', command: 'affect', action: 'list'
    })).result;
    assert.equal(affAfter.active.length, 0);
    assert.equal(affAfter.echo.length, 1);
    assert.ok(affAfter.echo[0].intensity < 0.2);

    // 7. no_follow_up does NOT mark resolved
    const nf = (await plugin.processToolCall({
      agentName: '慈珩', command: 'thread', action: 'no_follow_up', id: noFollowThr.id
    })).result;
    assert.equal(nf.action, 'no_follow_up');
    const thrList = (await plugin.processToolCall({
      agentName: '慈珩', command: 'thread', action: 'list', includeClosed: true
    })).result;
    const nfItem = thrList.items.find((x) => x.id === noFollowThr.id);
    assert.equal(nfItem.status, 'no_follow_up');

    // 8. Legacy v6.2 alias compatibility
    const legAffWrap = await plugin.processToolCall({
      agentName: '慈珩', command: 'emotionalState', mood: '温暖', intensity: '0.6', trigger: '聊得很开心'
    });
    assert.equal(legAffWrap.status, 'success');
    assert.equal(legAffWrap.result.reason, '聊得很开心');
  } finally {
    await plugin.shutdown();
  }
});
