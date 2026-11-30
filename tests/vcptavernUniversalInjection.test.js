'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { VCPTavern } = require('../Plugin/VCPTavern/VCPTavern.js');
const ruleEngine = require('../Plugin/VCPTavern/ruleEngine.js');
const {
  recordObservedTool,
  extractToolResultText,
  applyTavernPhase,
  applyTavernToolLoop,
} = require('../modules/handlers/tavernLoopHook.js');

function createIsolatedTavern(presetsObj = {}) {
  const tavern = new VCPTavern();
  tavern._saveAccessLogs = async () => {};
  tavern._saveSessionStates = async () => {};
  for (const [name, preset] of Object.entries(presetsObj)) {
    tavern.presets.set(name, JSON.parse(JSON.stringify(preset)));
  }
  tavern._rebuildActivePhases();
  return tavern;
}

function makeTurnConfig(extraContext = {}) {
  return {
    tavernInteraction: { observedTools: [] },
    tavernContext: {
      phase: 'turn_start',
      requestId: 'req-normal-1',
      model: 'gpt-test',
      ...extraContext,
    },
  };
}

test('老显式预设 100% 向后兼容：turn_start 生效、tool_loop 不重复注入、commit 后刷新时间', async () => {
  const tavern = createIsolatedTavern({
    legacy: {
      description: '旧预设',
      rules: [
        {
          id: 'r1',
          name: '时间广播',
          enabled: true,
          type: 'relative',
          position: 'after',
          target: 'last_user',
          content: { role: 'user', content: '[系统提示:] {{TimeSinceLastChat}}' },
        },
      ],
    },
  });

  const cfg = makeTurnConfig();
  const input = [
    { role: 'system', content: 'Name: MingYue\n{{VCPTavern::legacy::S_LEGACY}}' },
    { role: 'user', content: '你好' },
  ];

  const afterStart = await tavern.processMessages(input, cfg);
  assert.equal(afterStart.length, 3);
  assert.equal(afterStart[0].content, 'Name: MingYue');
  assert.match(afterStart[2].content, /^\[系统提示:\]/);
  // 原始数组和对象未被原地破坏
  assert.match(input[0].content, /VCPTavern::legacy/);
  // 未 commit 前不写 accessLogs
  assert.equal(tavern.accessLogs.has('legacy:S_LEGACY'), false);

  // tool_loop 阶段老规则不应再次重复注入
  const loopMessages = [
    ...afterStart,
    { role: 'assistant', content: '调用工具中' },
    { role: 'user', content: '<!-- VCP_TOOL_PAYLOAD -->\nResults: ok\n<!-- VCP_TOOL_PAYLOAD_END -->' },
  ];
  const afterLoop = await tavern.processMessages(loopMessages, {
    ...cfg,
    tavernContext: { phase: 'tool_loop', requestId: 'req-normal-1', model: 'gpt-test', toolEvents: [] },
  });
  assert.equal(afterLoop.length, loopMessages.length);

  await cfg.tavernInteraction.commit();
  assert.equal(tavern.accessLogs.has('legacy:S_LEGACY'), true);
});

test('todo_relay：默认零侵入关闭，启用后精确捕获 UpdateTodos 状态推进 / SubmitReport / TaskAction 并保缓存尾部注入', async () => {
  const diskPreset = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../Plugin/VCPTavern/presets/diary_relay.json'), 'utf8')
  );
  assert.equal(diskPreset.autoTrigger, false, '内置范本必须默认 autoTrigger=false 以保证老用户零侵入');
  const defaultTavern = createIsolatedTavern({ diary_relay: diskPreset });
  assert.equal(defaultTavern.shouldRunPhase('tool_loop'), false, '默认配置下 tool_loop 惰性门必须关闭');
  assert.equal(defaultTavern.shouldRunPhase('before_upstream'), false, '默认配置下 before_upstream 惰性门必须关闭');

  const diaryPreset = { ...diskPreset, autoTrigger: true };
  const tavern = createIsolatedTavern({ diary_relay: diaryPreset });
  assert.equal(tavern.shouldRunPhase('tool_loop'), true);

  const cfg = makeTurnConfig({ requestId: 'req-dev-1' });
  const baseMsgs = [
    { role: 'system', content: 'Name: MingYue' },
    { role: 'user', content: '开始改造插件' },
  ];
  const startMsgs = await tavern.processMessages(baseMsgs, cfg);
  assert.equal(startMsgs.length, 2, '首拍普通请求不应触发 todo_relay 或未达标的 turn_cadence');

  // 模拟 native tool calling 消息队列：[system, user, assistant(tool_calls), tool(result)]
  const nativeLoopBase = [
    ...startMsgs,
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ProjectForge', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ];

  // 1) 纯 add（无 done/doing/blocked 状态变化）不触发
  const afterAdd = await tavern.processMessages(nativeLoopBase, {
    ...cfg,
    tavernContext: {
      phase: 'tool_loop',
      toolEvents: [{ name: 'ProjectForge', args: { command: 'UpdateTodos', add: '新条目' }, success: true }],
    },
  });
  assert.equal(afterAdd.length, nativeLoopBase.length);

  // 2) 失败的 UpdateTodos 不触发
  const afterFail = await tavern.processMessages(nativeLoopBase, {
    ...cfg,
    tavernContext: {
      phase: 'tool_loop',
      toolEvents: [{ name: 'ProjectForge', args: { command: 'UpdateTodos', done: '1' }, success: false }],
    },
  });
  assert.equal(afterFail.length, nativeLoopBase.length);

  // 3) 成功的 UpdateTodos(done=1, doing=2) 触发，且默认内联追加至末条 tool 消息末尾（不破坏 Native FC 序列且不含易撞 IPI 护栏的 [系统提示:] 前缀）
  const afterDone = await tavern.processMessages(nativeLoopBase, {
    ...cfg,
    tavernContext: {
      phase: 'tool_loop',
      toolEvents: [{ name: 'ProjectForge', args: { command: 'UpdateTodos', done: '1', doing: '2' }, success: true }],
    },
  });
  assert.equal(afterDone.length, nativeLoopBase.length);
  assert.deepEqual(afterDone.slice(0, nativeLoopBase.length - 1), nativeLoopBase.slice(0, -1));
  assert.equal(afterDone[afterDone.length - 1].role, 'tool');
  assert.equal(afterDone[afterDone.length - 1].tool_call_id, 'c1');
  assert.match(afterDone[afterDone.length - 1].content, /^ok\n\n【日记检视·Todo接力】/);
  assert.match(afterDone[afterDone.length - 1].content, /ProjectForge:UpdateTodos\(done=1,doing=2\)/);

  // 4) 同轮再次 SubmitReport 受 maxPerTurn=1 抑制，不连环轰炸
  const afterSecond = await tavern.processMessages(nativeLoopBase, {
    ...cfg,
    tavernContext: {
      phase: 'tool_loop',
      toolEvents: [{ name: 'ProjectForge', args: { command: 'SubmitReport', conclusion: 'done' }, success: true }],
    },
  });
  assert.equal(afterSecond.length, nativeLoopBase.length);

  // 5) 新一轮中 SubmitReport 和 TaskAction(complete) 可正常触发；若本轮已调 DailyNote 则静默跳过
  const cfg2 = makeTurnConfig({ requestId: 'req-dev-2' });
  await tavern.processMessages(baseMsgs, cfg2);
  recordObservedTool(cfg2, { name: 'DailyNote', args: { command: 'create' }, success: true, archery: true });
  const suppressedByDiary = await tavern.processMessages(nativeLoopBase, {
    ...cfg2,
    tavernContext: {
      phase: 'tool_loop',
      toolEvents: [{ name: 'ProjectForge', args: { command: 'TaskAction', taskAction: 'complete' }, success: true }],
    },
  });
  assert.equal(suppressedByDiary.length, nativeLoopBase.length);
});

test('flowlock_relay：按 requestId 与权威信号识别、普通聊天不误触发、everyNRounds 节流、近期日记抑制与非心流归零', async () => {
  const diskPreset = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../Plugin/VCPTavern/presets/diary_relay.json'), 'utf8')
  );
  const tavern = createIsolatedTavern({ diary_relay: { ...diskPreset, autoTrigger: true } });
  const baseSys = { role: 'system', content: 'Name: FlowAgent' };
  const heartbeatUser = { role: 'user', content: '[系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。' };

  // 0) 普通聊天提到“心流锁”或“心流心跳”绝不误触发 flowlock_relay
  const casualCfg = makeTurnConfig({ requestId: 'req-casual-1' });
  const casualOut = await tavern.processMessages([
    baseSys,
    { role: 'user', content: '心流锁今天怎么没触发？我给心流心跳提了个 PR' },
  ], casualCfg);
  assert.equal(casualOut[1].content, '心流锁今天怎么没触发？我给心流心跳提了个 PR');

  // 第 1 拍（triggerOnFirst=true）：命中，FlowlockRound=1，内联追加至末条 user 消息
  const c1 = makeTurnConfig({ requestId: 'flowlock_FlowAgent_1001' });
  const m1 = await tavern.processMessages([baseSys, heartbeatUser], c1);
  assert.equal(m1.length, 2);
  assert.match(m1[1].content, /日记检视·心流接力.*第 1 拍/);
  await c1.tavernInteraction.commit();

  // 第 2 拍（通过服务端权威 tavernContext.isFlowlock=true 识别，末条消息无心跳关键词，保留首条 user 作为会话锚点）：不命中（everyNRounds=3 且 minTurns 冷却中）
  const c2 = makeTurnConfig({ requestId: 'req-delegation-2', isFlowlock: true });
  const m2 = await tavern.processMessages([baseSys, heartbeatUser, { role: 'assistant', content: 'step 1' }, { role: 'user', content: '继续委托步骤' }], c2);
  assert.equal(m2.length, 4);
  assert.equal(m2[3].content, '继续委托步骤');
  await c2.tavernInteraction.commit();

  // 第 3 拍（同样通过服务端权威 tavernContext.isFlowlock=true 识别）：命中（nextRound=3, 3 % 3 === 0, 且距上次发射已过 2 轮满足 minTurns=2）
  const c3 = makeTurnConfig({ requestId: 'req-delegation-3', isFlowlock: true });
  const m3 = await tavern.processMessages([baseSys, heartbeatUser, { role: 'assistant', content: 'step 2' }, { role: 'user', content: '继续委托步骤 3' }], c3);
  assert.equal(m3.length, 4);
  assert.match(m3[3].content, /^继续委托步骤 3\n\n【日记检视·心流接力】.*第 3 拍/);
  // 本轮顺手写了日记（archery）
  recordObservedTool(c3, { name: 'DailyNote', args: { command: 'create' }, success: true, archery: true });
  await c3.tavernInteraction.commit();

  // 插入一轮普通用户对话并 commit → flowlockRounds 归零
  const normal = makeTurnConfig({ requestId: 'req-human-1' });
  await tavern.processMessages([baseSys, heartbeatUser, { role: 'assistant', content: 'ok' }, { role: 'user', content: '先停一下聊个别的' }], normal);
  await normal.tavernInteraction.commit();

  // 紧接着新开一轮心流（未带 flowlock_ 前缀，靠心跳特征兜底识别）
  // 此时距第 3 拍刚写了日记仅过 1 轮，受 suppressIfToolUsedRecently(withinTurns=2) 抑制
  const c4 = makeTurnConfig({ requestId: 'req-fallback-flow' });
  const m4 = await tavern.processMessages([baseSys, heartbeatUser], c4);
  assert.equal(m4.length, 2);
});

test('turn_cadence：连续 N 轮未写日记触发、失败轮不推进计数、DailyNote 写入清零且遵守 minTurns 冷却', async () => {
  const tavern = createIsolatedTavern({
    cadence: {
      autoTrigger: true,
      rules: [
        {
          id: 'r-cadence',
          name: '三轮兜底',
          enabled: true,
          type: 'tail',
          when: { type: 'turn_cadence', minTurns: 3, resetByTools: ['DailyNote'] },
          cooldown: { maxPerTurn: 1, minTurns: 2 },
          content: { role: 'user', content: '[系统提示:] 已连续 {{TurnsSinceDiary}} 轮未写日记' },
        },
      ],
    },
  });

  const msgs = [
    { role: 'system', content: 'Name: CadenceBot' },
    { role: 'user', content: '聊聊架构' },
  ];

  // 第 1~3 轮：均未达标，全部成功提交
  for (let i = 1; i <= 3; i++) {
    const c = makeTurnConfig({ requestId: `r-${i}` });
    const out = await tavern.processMessages(msgs, c);
    assert.equal(out.length, 2, `第 ${i} 轮不应提前触发`);
    await c.tavernInteraction.commit();
  }

  // 模拟一轮失败请求（不调用 commit）：不应污染计数，也不应消费后续轮的冷却
  const failedCfg = makeTurnConfig({ requestId: 'r-fail' });
  const outFail = await tavern.processMessages(msgs, failedCfg);
  assert.equal(outFail.length, 2);
  assert.match(outFail[1].content, /已连续 3 轮未写日记/);
  // 注意此处故意不 commit()

  // 第 4 轮正常重试：仍然触发（证明失败轮未推进 lastFiredTurn）
  const c4 = makeTurnConfig({ requestId: 'r-4' });
  const out4 = await tavern.processMessages(msgs, c4);
  assert.equal(out4.length, 2);
  assert.match(out4[1].content, /已连续 3 轮未写日记/);
  await c4.tavernInteraction.commit();

  // 第 5 轮：冷却中（minTurns=2）
  const c5 = makeTurnConfig({ requestId: 'r-5' });
  const out5 = await tavern.processMessages(msgs, c5);
  assert.equal(out5.length, 2);
  assert.equal(out5[1].content, '聊聊架构');
  await c5.tavernInteraction.commit();

  // 第 6 轮：冷却解除再次触发，且本轮调用了 DailyNote
  const c6 = makeTurnConfig({ requestId: 'r-6' });
  const out6 = await tavern.processMessages(msgs, c6);
  assert.equal(out6.length, 2);
  assert.match(out6[1].content, /已连续 5 轮未写日记/);
  recordObservedTool(c6, { name: 'DailyNote', args: { command: 'update' }, success: true });
  await c6.tavernInteraction.commit();

  // 第 7 轮：计数已归零，不再触发
  const c7 = makeTurnConfig({ requestId: 'r-7' });
  const out7 = await tavern.processMessages(msgs, c7);
  assert.equal(out7.length, 2);
  assert.equal(out7[1].content, '聊聊架构');
});

test('通用触发器插槽（tool_error / regex / all-any-not）、match 过滤与 auto blacklist', async () => {
  const tavern = createIsolatedTavern({
    universal: {
      autoTrigger: true,
      match: { agents: ['MingYue'], excludeModels: ['tiny-model'] },
      rules: [
        {
          id: 'r-err',
          name: '报错纠偏',
          enabled: true,
          type: 'tail',
          when: { type: 'tool_error', tools: ['PowerShellExecutor'], errorPattern: 'os error 5|Access denied' },
          content: { role: 'user', content: '[系统提示:] 检测到权限报错（{{TriggeredTools}}），先查 ACL 再重试。' },
        },
        {
          id: 'r-re',
          name: '关键词注入',
          enabled: true,
          type: 'tail',
          when: {
            all: [
              { type: 'regex', target: 'last_user', pattern: '部署|上线' },
              { not: { type: 'regex', target: 'last_user', pattern: '演练' } },
            ],
          },
          content: { role: 'user', content: '[系统提示:] 上线前务必核对备份与回滚命令。' },
        },
      ],
    },
  });

  // 模型被排除：不生效
  const excluded = await tavern.processMessages(
    [{ role: 'system', content: 'Name: MingYue' }, { role: 'user', content: '准备上线' }],
    makeTurnConfig({ model: 'tiny-model-v1' })
  );
  assert.equal(excluded.length, 2);

  // 命中 regex + not 复合条件（默认内联追加至末条 user 消息末尾）
  const matchedRe = await tavern.processMessages(
    [{ role: 'system', content: 'Name: MingYue' }, { role: 'user', content: '今晚正式上线' }],
    makeTurnConfig({ model: 'claude-4' })
  );
  assert.equal(matchedRe.length, 2);
  assert.match(matchedRe[1].content, /^今晚正式上线\n\n\[系统提示:\] 上线前务必核对备份/);

  // 被 not 排除（含“演练”）
  const excludedNot = await tavern.processMessages(
    [{ role: 'system', content: 'Name: MingYue' }, { role: 'user', content: '今晚做一次上线演练' }],
    makeTurnConfig({ model: 'claude-4' })
  );
  assert.equal(excludedNot.length, 2);
  assert.equal(excludedNot[1].content, '今晚做一次上线演练');

  // 用 {{VCPTavern::auto::blacklist:关键词注入}} 按请求静默自动规则
  const blacklisted = await tavern.processMessages(
    [{ role: 'system', content: 'Name: MingYue\n{{VCPTavern::auto::blacklist:关键词注入}}' }, { role: 'user', content: '今晚正式上线' }],
    makeTurnConfig({ model: 'claude-4' })
  );
  assert.equal(blacklisted.length, 2);
  assert.equal(blacklisted[0].content, 'Name: MingYue');
  assert.equal(blacklisted[1].content, '今晚正式上线');

  // tool_error 精准匹配
  const errCfg = makeTurnConfig({ model: 'claude-4' });
  const errMsgs = [{ role: 'system', content: 'Name: MingYue' }, { role: 'user', content: '改配置' }];
  await tavern.processMessages(errMsgs, errCfg);
  const afterErr = await tavern.processMessages(errMsgs, {
    ...errCfg,
    tavernContext: {
      phase: 'tool_loop',
      model: 'claude-4',
      toolEvents: [{ name: 'PowerShellExecutor', args: { command: 'run' }, success: false, error: 'os error 5' }],
    },
  });
  assert.equal(afterErr.length, 2);
  assert.match(afterErr[1].content, /先查 ACL 再重试/);
});

test('旧版 AdminPanel 保存保扩展字段护栏与 tavernLoopHook 透传/降级', async () => {
  const tavern = createIsolatedTavern();
  const existing = {
    description: '旧描述',
    autoTrigger: true,
    priority: 150,
    match: { agents: ['MingYue'] },
    rules: [
      {
        id: 'r-1',
        name: '规则1',
        enabled: true,
        type: 'tail',
        when: { type: 'todo_relay' },
        cooldown: { maxPerTurn: 1 },
        content: { role: 'user', content: '旧文案' },
      },
    ],
  };

  // 模拟旧前端只回传 description / placeholderAllowlist / 基础 rule 字段
  const legacyPayload = {
    description: '新描述',
    placeholderAllowlist: [],
    rules: [
      {
        id: 'r-1',
        name: '规则1',
        enabled: true,
        type: 'tail',
        content: { role: 'user', content: '改过的新文案' },
      },
    ],
  };
  const merged = tavern._mergePreservedPresetExtensions(legacyPayload, existing);
  assert.equal(merged.description, '新描述');
  assert.equal(merged.autoTrigger, true);
  assert.equal(merged.priority, 150);
  assert.deepEqual(merged.match, { agents: ['MingYue'] });
  assert.deepEqual(merged.rules[0].when, { type: 'todo_relay' });
  assert.deepEqual(merged.rules[0].cooldown, { maxPerTurn: 1 });
  assert.equal(merged.rules[0].content.content, '改过的新文案');

  // 显式关闭 autoTrigger 必须尊重调用方
  const disabled = tavern._mergePreservedPresetExtensions({ ...legacyPayload, autoTrigger: false }, existing);
  assert.equal(disabled.autoTrigger, false);

  // tavernLoopHook 正常透传与异常降级
  const cfg = makeTurnConfig();
  let capturedConfig = null;
  const fakePluginManager = {
    messagePreprocessors: new Map([['VCPTavern', {}]]),
    async executeMessagePreprocessor(name, msgs, nextConfig) {
      assert.equal(name, 'VCPTavern');
      capturedConfig = nextConfig;
      return [...msgs, { role: 'user', content: '[系统提示:] loop injected' }];
    },
  };
  const loopOut = await applyTavernToolLoop({
    pluginManager: fakePluginManager,
    messages: [{ role: 'user', content: 'hi' }],
    requestPreprocessorConfig: cfg,
    requestId: 'req-loop-1',
    model: 'gpt-test',
    recursionDepth: 1,
    toolEvents: [{ name: 'ProjectForge', args: { command: 'SubmitReport' }, success: true }],
  });
  assert.equal(loopOut.length, 2);
  assert.equal(capturedConfig.tavernContext.phase, 'tool_loop');
  assert.equal(capturedConfig.tavernContext.recursionDepth, 1);

  const failingManager = {
    messagePreprocessors: new Map([['VCPTavern', {}]]),
    async executeMessagePreprocessor() {
      throw new Error('simulated boom');
    },
  };
  const origin = [{ role: 'user', content: 'safe' }];
  const fallback = await applyTavernToolLoop({
    pluginManager: failingManager,
    messages: origin,
    requestPreprocessorConfig: cfg,
  });
  assert.strictEqual(fallback, origin);
});

test('纯 JSON 声明式规则包：自定义插件 argsMatch/resultPattern、sources 通道隔离与 fact 通用断言', async () => {
  const tavern = createIsolatedTavern({
    rpg_dice_pack: {
      autoTrigger: true,
      match: { excludeSources: ['dream'] },
      rules: [
        {
          id: 'dice-fumble',
          name: '大失败描写注入',
          enabled: true,
          type: 'tail',
          when: {
            type: 'tool_call',
            tools: ['DiceRoller'],
            argsMatch: {
              sides: 20,
              'meta.roll': { lte: 5 },
            },
            resultPattern: 'fumble|大失败',
            onlySuccess: true,
          },
          content: {
            role: 'user',
            content: '[系统提示:] 玩家掷出大失败（{{TriggeredTools}}，通道={{RequestSource}}，hasMedia={{Fact:message.hasMedia}}），请描写戏剧性意外。',
          },
        },
        {
          id: 'media-fact',
          name: '识图事实断言',
          enabled: true,
          type: 'tail',
          when: { type: 'fact', path: 'message.hasMedia', eq: true },
          content: { role: 'user', content: '[系统提示:] 检测到图片输入，请先描述画面关键细节。' },
        },
      ],
    },
  });

  // dream 通道被 excludeSources 隔离：即使带图片也不误伤
  const dreamMsgs = [
    { role: 'system', content: 'Name: Dreamer' },
    { role: 'user', content: [{ type: 'text', text: '做梦中' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
  ];
  const dreamOut = await tavern.processMessages(dreamMsgs, makeTurnConfig({ source: 'dream' }));
  assert.equal(dreamOut.length, 2);
  assert.equal(dreamOut[1].content[0].text, '做梦中');

  // 普通通道带图片：命中 fact(message.hasMedia == true)
  const chatMediaOut = await tavern.processMessages(dreamMsgs, makeTurnConfig({ source: 'chat' }));
  assert.equal(chatMediaOut.length, 2);
  assert.match(chatMediaOut[1].content[0].text, /检测到图片输入/);

  // 工具循环中 DiceRoller(sides=20, meta.roll=12) 不命中 lte:5；meta.roll=3 且结果含“大失败”命中
  const cfg = makeTurnConfig({ source: 'chat' });
  const base = [{ role: 'system', content: 'Name: GM' }, { role: 'user', content: '我挥剑砍向哥布林' }];
  await tavern.processMessages(base, cfg);
  const loopMsgs = [...base, { role: 'tool', tool_call_id: 'd1', content: '点数 3（大失败）' }];

  const normalRoll = await tavern.processMessages(loopMsgs, {
    ...cfg,
    tavernContext: {
      phase: 'tool_loop',
      toolEvents: [{ name: 'DiceRoller', args: { sides: 20, meta: { roll: 12 } }, success: true, resultText: '普通命中' }],
    },
  });
  assert.equal(normalRoll[2].content, '点数 3（大失败）');

  const fumbleRoll = await tavern.processMessages(loopMsgs, {
    ...cfg,
    tavernContext: {
      phase: 'tool_loop',
      toolEvents: [{ name: 'DiceRoller', args: { sides: 20, meta: { roll: 3 } }, success: true, resultText: '触发大失败！' }],
    },
  });
  assert.equal(fumbleRoll.length, 3);
  assert.equal(fumbleRoll[2].role, 'tool');
  assert.match(fumbleRoll[2].content, /玩家掷出大失败.*通道=chat.*hasMedia=false/);
});

test('idle_gap 久别重逢、loop_depth 循环触顶、context_pressure 水位与全周期惰性门 shouldRunPhase', async () => {
  // 1) 仅有 turn_start / tool_loop 规则时，post_preprocess 与 before_upstream 惰性门应返回 false 且零调用
  const lazyTavern = createIsolatedTavern({
    basic: {
      autoTrigger: true,
      rules: [
        {
          id: 'r-reunion',
          name: '久别重逢',
          enabled: true,
          type: 'tail',
          when: { type: 'idle_gap', minMinutes: 60 },
          content: { role: 'user', content: '[系统提示:] 已隔 {{IdleMinutes}} 分钟（{{TimeSinceLastChat}}），先问候用户。' },
        },
        {
          id: 'r-loop',
          name: '触顶收敛',
          enabled: true,
          type: 'tail',
          when: { type: 'loop_depth', remainingSteps: 2 },
          content: { role: 'user', content: '[系统提示:] 第 {{LoopDepth}} 步，仅剩 {{RemainingLoopSteps}} 步，立即收敛！' },
        },
      ],
    },
  });
  assert.equal(lazyTavern.shouldRunPhase('turn_start'), true);
  assert.equal(lazyTavern.shouldRunPhase('tool_loop'), true);
  assert.equal(lazyTavern.shouldRunPhase('post_preprocess'), false);
  assert.equal(lazyTavern.shouldRunPhase('before_upstream'), false);

  let preprocCallCount = 0;
  const lazyPM = {
    messagePreprocessors: new Map([['VCPTavern', lazyTavern]]),
    async executeMessagePreprocessor(name, msgs, nextCfg) {
      preprocCallCount++;
      return lazyTavern.processMessages(msgs, nextCfg);
    },
  };
  const cfg = makeTurnConfig({ requestId: 'req-lazy-1' });
  const msgs = [{ role: 'system', content: 'Name: LazyBot' }, { role: 'user', content: '你好' }];
  const skippedBeforeUpstream = await applyTavernPhase({
    pluginManager: lazyPM,
    phase: 'before_upstream',
    messages: msgs,
    requestPreprocessorConfig: cfg,
  });
  assert.strictEqual(skippedBeforeUpstream, msgs);
  assert.equal(preprocCallCount, 0, '无规则订阅 before_upstream 时必须零调用跳过');

  // 2) idle_gap：首次对话不触发且 commit 后记录时间戳；10 分钟后仍不触发；90 分钟后触发
  const firstOut = await lazyTavern.processMessages(msgs, cfg);
  assert.equal(firstOut[1].content, '你好');
  await cfg.tavernInteraction.commit();

  const logKey = Array.from(lazyTavern.accessLogs.keys())[0];
  assert.ok(logKey, '启用 idle_gap 的预设即使首轮未命中也必须在 commit 后记录访问时间');
  lazyTavern.accessLogs.set(logKey, Date.now() - 10 * 60 * 1000);
  const shortGapCfg = makeTurnConfig({ requestId: 'req-lazy-2' });
  const shortGapOut = await lazyTavern.processMessages(msgs, shortGapCfg);
  assert.equal(shortGapOut[1].content, '你好');

  lazyTavern.accessLogs.set(logKey, Date.now() - 90 * 60 * 1000);
  const longGapCfg = makeTurnConfig({ requestId: 'req-lazy-3' });
  const longGapOut = await lazyTavern.processMessages(msgs, longGapCfg);
  assert.match(longGapOut[1].content, /已隔 90 分钟.*距离上次对话已过去/);

  // 3) loop_depth：maxRecursion=5 时，recursionDepth=2（第 3 步，剩 2 步）触发
  const loopEarly = await lazyTavern.processMessages(msgs, {
    ...longGapCfg,
    tavernContext: { phase: 'tool_loop', recursionDepth: 1, maxRecursion: 5, toolEvents: [] },
  });
  assert.equal(loopEarly[1].content, '你好');

  const loopNearLimit = await lazyTavern.processMessages(msgs, {
    ...longGapCfg,
    tavernContext: { phase: 'tool_loop', recursionDepth: 2, maxRecursion: 5, toolEvents: [] },
  });
  assert.match(loopNearLimit[1].content, /第 3 步，仅剩 2 步，立即收敛/);

  // 4) 动态热加入一个订阅 before_upstream 的 context_pressure JSON 预设后，惰性门立即打开并命中
  lazyTavern.presets.set('budget_pack', {
    autoTrigger: true,
    rules: [
      {
        id: 'r-budget',
        name: '高水位提醒',
        enabled: true,
        type: 'tail',
        when: { type: 'context_pressure', minRatio: 0.75, onSlimmed: true },
        content: {
          role: 'user',
          content: '[系统提示:] 水位 {{ContextUsagePercent}}（{{ContextTokens}}/{{ContextLimit}}，压缩 {{SlimmedToolCount}} 条）',
        },
      },
    ],
  });
  lazyTavern._rebuildActivePhases();
  assert.equal(lazyTavern.shouldRunPhase('before_upstream'), true);

  const budgetOut = await applyTavernPhase({
    pluginManager: lazyPM,
    phase: 'before_upstream',
    messages: msgs,
    requestPreprocessorConfig: makeTurnConfig({ requestId: 'req-budget-1' }),
    budget: { estimated: 80000, limit: 100000, slimmedCount: 3, pruned: false },
  });
  assert.equal(preprocCallCount, 1);
  assert.match(budgetOut[1].content, /水位 80%（80000\/100000，压缩 3 条）/);
});

test('P0/P1 评审硬伤回归：真惰性 getBudget、默认相位覆盖 before_upstream、resultText 截断不留 raw、OneRing 元数据保真与多模态末段追加', async () => {
  // 1) 真惰性 getBudget：无规则订阅 before_upstream / tool_loop 时，getBudget 必须 0 次调用
  const idleTavern = createIsolatedTavern({
    disabled_pack: {
      autoTrigger: false,
      rules: [{ id: 'r1', enabled: true, type: 'tail', when: { type: 'context_pressure', minRatio: 0.5 }, content: 'hi' }],
    },
  });
  let budgetCalls = 0;
  const idlePM = {
    messagePreprocessors: new Map([['VCPTavern', idleTavern]]),
    async executeMessagePreprocessor(name, m, cfg) {
      return idleTavern.processMessages(m, cfg);
    },
  };
  const baseMsgs = [{ role: 'system', content: '你是 Nova' }, { role: 'user', content: '测试' }];
  await applyTavernPhase({
    pluginManager: idlePM,
    phase: 'before_upstream',
    messages: baseMsgs,
    requestPreprocessorConfig: makeTurnConfig(),
    getBudget: () => {
      budgetCalls++;
      return { estimated: 90000, limit: 100000 };
    },
  });
  assert.equal(budgetCalls, 0, '无规则订阅 before_upstream 时 getBudget 回调不得被调用');

  // 2) fact(budget.ratio) 与不带 onSlimmed 的 context_pressure 必须默认覆盖 before_upstream + tool_loop
  const factBudgetPhases = ruleEngine.getRulePhases({
    enabled: true,
    when: { type: 'fact', path: 'budget.ratio', gte: 0.75 },
  });
  assert.equal(factBudgetPhases.has('before_upstream'), true);
  assert.equal(factBudgetPhases.has('tool_loop'), true);

  const pressurePhases = ruleEngine.getRulePhases({
    enabled: true,
    when: { type: 'context_pressure', minRatio: 0.75 },
  });
  assert.equal(pressurePhases.has('before_upstream'), true);
  assert.equal(pressurePhases.has('tool_loop'), true);

  // 3) extractToolResultText 截断超长文本与省略 base64，recordObservedTool 不长持原始 raw，regex(tool_result) 复用 resultText
  const bigStr = 'A'.repeat(6000) + 'MARKER_END';
  const extracted = extractToolResultText({
    content: [
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'B'.repeat(5000) } },
      { type: 'text', text: bigStr },
    ],
    raw: { huge: 'C'.repeat(9000) },
  });
  assert.equal(extracted.length, 4000);
  const obsCfg = makeTurnConfig();
  recordObservedTool(obsCfg, {
    name: 'MyPlugin',
    args: { q: 'hi' },
    success: true,
    raw: { huge: 'should_not_retain' },
    resultText: 'HIT_RESULT_TOKEN',
  });
  assert.equal('raw' in obsCfg.tavernInteraction.observedTools[0], false, 'observedTools 不应长持未截断 raw');
  assert.equal(obsCfg.tavernInteraction.observedTools[0].resultText, 'HIT_RESULT_TOKEN');

  const regexEval = ruleEngine.evaluateRule(
    { id: 'rx', enabled: true, when: { type: 'regex', target: 'tool_result', pattern: 'HIT_RESULT_TOKEN' } },
    { phase: 'tool_loop', messages: baseMsgs, toolEvents: obsCfg.tavernInteraction.observedTools, now: Date.now() }
  );
  assert.equal(regexEval.matched, true, 'regex(tool_result) 必须能匹配 resultText');

  // 4) detectAgentName 识别 __oneRingMeta 且 applyTavernPhase 返回新数组时保留 __oneRingMeta；多模态 [text1, image, text2] 改最后一段 text2
  const ringTavern = createIsolatedTavern({
    nova_pack: {
      autoTrigger: true,
      match: { agents: ['Nova'] },
      rules: [
        {
          id: 'r-post',
          enabled: true,
          phase: 'post_preprocess',
          type: 'tail',
          when: { type: 'always' },
          content: { role: 'user', content: '【尾部锚点:{{AgentName}}】' },
        },
      ],
    },
  });
  const ringPM = {
    messagePreprocessors: new Map([['VCPTavern', ringTavern]]),
    async executeMessagePreprocessor(name, m, cfg) {
      return ringTavern.processMessages(m, cfg);
    },
  };
  const multiMsgs = [
    { role: 'system', content: '你是 Nova，生活在深海终端里。' },
    {
      role: 'user',
      content: [
        { type: 'text', text: '第一段文字' },
        { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        { type: 'text', text: '第二段文字' },
      ],
    },
  ];
  Object.defineProperty(multiMsgs, '__oneRingMeta', {
    value: { agentName: 'Nova', frontendSource: 'test' },
    enumerable: false,
    configurable: true,
  });
  const postOut = await applyTavernPhase({
    pluginManager: ringPM,
    phase: 'post_preprocess',
    messages: multiMsgs,
    requestPreprocessorConfig: makeTurnConfig(),
  });
  assert.equal(postOut.__oneRingMeta?.agentName, 'Nova', 'applyTavernPhase 返回新数组后必须保留 __oneRingMeta');
  assert.equal(postOut[1].content[0].text, '第一段文字', '不得插到第一段文字和图片前面');
  assert.equal(postOut[1].content[2].text, '第二段文字\n\n【尾部锚点:Nova】', '必须追加在最后一段 text 之后');

  // 5) toolStats 仅持久化 trackedTools，不被大量随机一次性工具撑爆
  const statsTavern = createIsolatedTavern({
    cadence: {
      autoTrigger: true,
      rules: [
        { id: 'c1', enabled: true, type: 'tail', when: { type: 'turn_cadence', minTurns: 5, resetByTools: ['DailyNote'] }, content: 'x' },
      ],
    },
  });
  const sCfg = makeTurnConfig();
  await statsTavern.processMessages([{ role: 'system', content: 'Name: TrimBot' }, { role: 'user', content: 'hello' }], sCfg);
  recordObservedTool(sCfg, { name: 'RandomOneShotToolA', success: true });
  recordObservedTool(sCfg, { name: 'RandomOneShotToolB', success: true });
  await sCfg.tavernInteraction.commit();
  const savedState = Array.from(statsTavern.sessionStates.values())[0];
  assert.deepEqual(Object.keys(savedState.toolStats), ['dailynote'], 'toolStats 仅应保留追踪工具集合，防止无限膨胀');
});
