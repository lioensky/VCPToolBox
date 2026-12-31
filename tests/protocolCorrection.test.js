'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');

const ToolCallParser = require('../modules/vcpLoop/toolCallParser');
const ToolExecutor = require('../modules/vcpLoop/toolExecutor');
const protocolCorrection = require('../modules/vcpLoop/protocolCorrection');
const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');

const mockPluginManager = {
  getPlugin(name) {
    return ['DemoPlugin', 'CodeSearcher', 'LightMemo'].includes(name) ? { name } : null;
  },
  messagePreprocessors: new Map()
};

const mockAgentManager = {
  isAgent(name) {
    return ['Nova', '小娜'].includes(name);
  }
};

test('inspectTextToolCalls: 拦截同一块内重复且冲突的 tool_name，绝不按最后一个覆盖执行', () => {
  const input = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'tool_name:「始」DemoPlugin「末」, ',
    'tool_name:「始」CodeSearcher「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');

  const res = protocolCorrection.inspectTextToolCalls(input, {
    ToolCallParser,
    pluginManager: mockPluginManager,
    agentManager: mockAgentManager
  });
  assert.equal(res.validCalls.length, 0);
  assert.equal(res.protocolErrors.length, 1);
  assert.equal(res.protocolErrors[0].errorCode, 'DUPLICATE_CONFLICTING_TOOL_NAME');
  assert.match(res.protocolErrors[0].message, /DemoPlugin/);
  assert.match(res.protocolErrors[0].message, /CodeSearcher/);
});

test('inspectTextToolCalls: 重复但完全一致的 tool_name 允许通过，一空一非空拦截', () => {
  const sameInput = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'tool_name:「始」DemoPlugin「末」, ',
    'tool_name:「始」DemoPlugin「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  const resSame = protocolCorrection.inspectTextToolCalls(sameInput, {
    ToolCallParser,
    pluginManager: mockPluginManager,
    agentManager: mockAgentManager
  });
  assert.equal(resSame.protocolErrors.length, 0);
  assert.equal(resSame.validCalls.length, 1);
  assert.equal(resSame.validCalls[0].name, 'DemoPlugin');

  const mixedEmpty = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'tool_name:「始」「末」, ',
    'tool_name:「始」DemoPlugin「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  const resMixed = protocolCorrection.inspectTextToolCalls(mixedEmpty, {
    ToolCallParser,
    pluginManager: mockPluginManager,
    agentManager: mockAgentManager
  });
  assert.equal(resMixed.validCalls.length, 0);
  assert.equal(resMixed.protocolErrors[0].errorCode, 'DUPLICATE_CONFLICTING_TOOL_NAME');

  const conflictMaid = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'maid:「始」小娜「末」, ',
    'tool_name:「始」DemoPlugin「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  assert.equal(
    protocolCorrection.inspectTextToolCalls(conflictMaid, { ToolCallParser, pluginManager: mockPluginManager }).protocolErrors[0].errorCode,
    'DUPLICATE_KEY_CONFLICT'
  );

  const mixedMaidValet = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'valet:「始」Kerr「末」, ',
    'tool_name:「始」DemoPlugin「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  assert.equal(
    protocolCorrection.inspectTextToolCalls(mixedMaidValet, { ToolCallParser, pluginManager: mockPluginManager }).protocolErrors[0].errorCode,
    'DUPLICATE_KEY_CONFLICT'
  );

  const conflictJev = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'JEV:「始」主动回忆【A】「末」, ',
    'JEV:「始」主动回忆【B】「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  assert.equal(
    protocolCorrection.inspectTextToolCalls(conflictJev, { ToolCallParser, pluginManager: mockPluginManager }).protocolErrors[0].errorCode,
    'DUPLICATE_KEY_CONFLICT'
  );
});

test('inspectTextToolCalls: 拦截缺失 tool_name，同时兼容 JEV 虚拟工具与实体 JEV 参数', () => {
  const missingTool = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'command:「始」ReadFile「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  const resMissing = protocolCorrection.inspectTextToolCalls(missingTool, {
    ToolCallParser,
    pluginManager: mockPluginManager,
    agentManager: mockAgentManager
  });
  assert.equal(resMissing.validCalls.length, 0);
  assert.equal(resMissing.protocolErrors[0].errorCode, 'MISSING_TOOL_NAME');

  const pureJev = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'JEV:「始」主动回忆【昨天的笔记】「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  const resJev = protocolCorrection.inspectTextToolCalls(pureJev, {
    ToolCallParser,
    pluginManager: mockPluginManager,
    agentManager: mockAgentManager
  });
  assert.equal(resJev.protocolErrors.length, 0);
  assert.equal(resJev.validCalls.length, 1);
  assert.equal(resJev.validCalls[0].name, 'JEV');

  const lightMemoWithJev = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'tool_name:「始」LightMemo「末」, ',
    'jev:「始」搜索记忆「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  const resEntity = protocolCorrection.inspectTextToolCalls(lightMemoWithJev, {
    ToolCallParser,
    pluginManager: mockPluginManager,
    agentManager: mockAgentManager
  });
  assert.equal(resEntity.protocolErrors.length, 0);
  assert.equal(resEntity.validCalls.length, 1);
  assert.equal(resEntity.validCalls[0].name, 'LightMemo');
  assert.equal(resEntity.validCalls[0].args.jev, '搜索记忆');
});

test('inspectTextToolCalls: 检测角色名与插件名填反、等号/全角冒号/无包裹符/大小写/未闭合/坏外框', () => {
  const swapped = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」CodeSearcher「末」, ',
    'tool_name:「始」Nova「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  const resSwapped = protocolCorrection.inspectTextToolCalls(swapped, {
    ToolCallParser,
    pluginManager: mockPluginManager,
    agentManager: mockAgentManager
  });
  assert.equal(resSwapped.validCalls.length, 0);
  assert.equal(resSwapped.protocolErrors[0].errorCode, 'ROLE_IN_TOOL_NAME');
  assert.match(resSwapped.protocolErrors[0].message, /填反/);

  const eqSyntax = '<<<[TOOL_REQUEST]>>>\ntool_name="DemoPlugin"\n<<<[END_TOOL_REQUEST]>>>';
  assert.equal(protocolCorrection.inspectTextToolCalls(eqSyntax, { ToolCallParser }).protocolErrors[0].errorCode, 'SYNTAX_DISTORTION');

  const fullColon = '<<<[TOOL_REQUEST]>>>\ntool_name：「始」DemoPlugin「末」\n<<<[END_TOOL_REQUEST]>>>';
  assert.equal(protocolCorrection.inspectTextToolCalls(fullColon, { ToolCallParser }).protocolErrors[0].errorCode, 'SYNTAX_DISTORTION');

  const bareValue = '<<<[TOOL_REQUEST]>>>\ntool_name: DemoPlugin\n<<<[END_TOOL_REQUEST]>>>';
  assert.equal(protocolCorrection.inspectTextToolCalls(bareValue, { ToolCallParser }).protocolErrors[0].errorCode, 'SYNTAX_DISTORTION');

  const badCase = '<<<[TOOL_REQUEST]>>>\nTool_Name:「始」DemoPlugin「末」\n<<<[END_TOOL_REQUEST]>>>';
  assert.equal(protocolCorrection.inspectTextToolCalls(badCase, { ToolCallParser }).protocolErrors[0].errorCode, 'INVALID_KEY_CASING');

  const badWrapper = '<<<TOOL_REQUEST>>>\ntool_name:「始」DemoPlugin「末」\n<<<END_TOOL_REQUEST>>>';
  assert.equal(protocolCorrection.inspectTextToolCalls(badWrapper, { ToolCallParser }).protocolErrors[0].errorCode, 'SYNTAX_DISTORTION');

  const unclosedBlock = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」DemoPlugin「末」';
  const resUnclosed = protocolCorrection.inspectTextToolCalls(unclosedBlock, { ToolCallParser });
  assert.equal(resUnclosed.hasUnclosedBlock, true);
  assert.equal(resUnclosed.protocolErrors[0].errorCode, 'UNCLOSED_TOOL_BLOCK');

  const unclosedEscape = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」DemoPlugin「末」,\ncontent:「始ESCAPE」abc\n<<<[END_TOOL_REQUEST]>>>';
  assert.equal(protocolCorrection.inspectTextToolCalls(unclosedEscape, { ToolCallParser }).protocolErrors[0].errorCode, 'UNCLOSED_ESCAPE');
});

test('工具块起止标记：严格和模糊模式都能诊断单尖括号及缺失方括号', () => {
  const cases = [
    ['标准', label => `<<<[${label}]>>>`, true, true],
    ['单尖括号', label => `<[${label}]>`, false, false],
    ['双尖括号', label => `<<[${label}]>>`, false, true],
    ['缺方括号', label => `<<<${label}>>>`, false, false],
    ['缺左方括号', label => `<<<${label}]>>>`, false, false],
    ['缺右方括号', label => `<<<[${label}>>>`, false, false],
    ['四尖括号', label => `<<<<[${label}]>>>>`, false, true],
    ['一侧单尖括号', label => `<<<[${label}]>`, false, false],
  ];
  const body = 'tool_name:「始」DemoPlugin「末」';
  for (const [label, wrap, strictAccepts, fuzzyAccepts] of cases) {
    for (const fuzzyToolMatching of [false, true]) {
      const accepts = fuzzyToolMatching ? fuzzyAccepts : strictAccepts;
      const start = wrap('TOOL_REQUEST');
      const end = wrap('END_TOOL_REQUEST');
      for (const [open, close] of [
        [start, end],
        [start, '<<<[END_TOOL_REQUEST]>>>'],
        ['<<<[TOOL_REQUEST]>>>', end],
      ]) {
        const input = [open, body, close].join('\n');
        const res = protocolCorrection.inspectTextToolCalls(input, { ToolCallParser, fuzzyToolMatching });
        const reason = `${label}：fuzzy=${fuzzyToolMatching}，${open} / ${close}`;
        assert.deepEqual(res.validCalls.map(call => call.name), accepts ? ['DemoPlugin'] : [], reason);
        assert.deepEqual(res.protocolErrors.map(err => err.errorCode), accepts ? [] : ['SYNTAX_DISTORTION'], reason);
        assert.equal(res.hasUnclosedBlock, false, reason);
      }
    }
  }
});

test('畸变闭标记在 ESCAPE 内仍是字面量，坏块后的标准块仍可解析', () => {
  const input = [
    '<[TOOL_REQUEST]>',
    'tool_name:「始」DemoPlugin「末」',
    '<[END_TOOL_REQUEST]>',
    '<<<[TOOL_REQUEST]>>>',
    'tool_name:「始」DemoPlugin「末」,',
    'content:「始ESCAPE」<END_TOOL_REQUEST>「末ESCAPE」',
    '<<<[END_TOOL_REQUEST]>>>',
  ].join('\n');
  for (const fuzzyToolMatching of [false, true]) {
    const res = protocolCorrection.inspectTextToolCalls(input, { ToolCallParser, fuzzyToolMatching });
    assert.deepEqual(res.protocolErrors.map(err => [err.blockIndex, err.errorCode]), [[1, 'SYNTAX_DISTORTION']]);
    assert.equal(res.validCalls.length, 1);
    assert.equal(res.validCalls[0].args.content, '<END_TOOL_REQUEST>');
  }
});

test('inspectTextToolCalls: 跳过代码块、行内代码、思考块、工具结果汇总和 ROLE_DIVIDE_USER 内的字面量', () => {
  const input = [
    '<think>',
    '<<<[TOOL_REQUEST]>>>',
    'tool_name="Fake"',
    '<<<[END_TOOL_REQUEST]>>>',
    '</think>',
    '示例：',
    '```vcp',
    '<<<[TOOL_REQUEST]>>>',
    'tool_name="FakeInFence"',
    '<<<[END_TOOL_REQUEST]>>>',
    '```',
    '行内提及 `<<<[TOOL_REQUEST]>>>` 不算。',
    '[[VCP调用结果信息汇总:\n<<<[TOOL_REQUEST]>>>\n<<<[END_TOOL_REQUEST]>>>\nVCP调用结果结束]]',
    '<<<[ROLE_DIVIDE_USER]>>>\n<<<[TOOL_REQUEST]>>>\n<<<[END_TOOL_REQUEST]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>',
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'tool_name:「始」DemoPlugin「末」, ',
    'content:「始ESCAPE」<<<[TOOL_REQUEST]>>>\ntool_name="inside"\n<<<[END_TOOL_REQUEST]>>>「末ESCAPE」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');

  const res = protocolCorrection.inspectTextToolCalls(input, {
    ToolCallParser,
    pluginManager: mockPluginManager,
    agentManager: mockAgentManager
  });
  assert.equal(res.protocolErrors.length, 0);
  assert.equal(res.validCalls.length, 1);
  assert.equal(res.validCalls[0].name, 'DemoPlugin');
});

test('ToolExecutor.execute: 未知插件且角色与插件名填反时返回明确错位提示', async () => {
  const toolCallRecordStore = require('../modules/toolCallRecordStore');
  const origBegin = toolCallRecordStore.beginRecord;
  const origFinish = toolCallRecordStore.finishRecord;
  toolCallRecordStore.beginRecord = () => ({ id: 'tcr-unit-mismatch' });
  toolCallRecordStore.finishRecord = () => {};
  try {
    const executor = new ToolExecutor({
      pluginManager: mockPluginManager,
      webSocketServer: { broadcast: () => {} }
    });
    const result = await executor.execute({
      name: 'assistant',
      args: { maid: 'CodeSearcher' }
    }, '127.0.0.1', []);
    assert.equal(result.success, false);
    assert.match(result.content[0].text, /填反/);
    assert.match(result.content[0].text, /CodeSearcher/);
  } finally {
    toolCallRecordStore.beginRecord = origBegin;
    toolCallRecordStore.finishRecord = origFinish;
  }
});

function correctionMeter() {
  const prompts = [];
  return {
    prompts, noteUsage(u) { if (u) prompts.push(u.prompt_tokens); },
    noteSent() {}, noteBatch() {}, atBreakpoint() {}, spliceAt() {}
  };
}
test('StreamHandler: 原生 FC 整批被拒（缺 tool_name）触发纯内存纠偏重发并成功恢复', async () => {
  const sseFrame = payload => `data: ${JSON.stringify(payload)}\n\n`;
  let token = 0;
  const makeSseStream = frames => Readable.from([Buffer.from(`${sseFrame({ choices: [], usage: { prompt_tokens: ++token } })}${frames.join('')}data: [DONE]\n\n`)]);

  const firstUpstream = {
    ok: true,
    status: 200,
    body: makeSseStream([
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_bad_1',
              type: 'function',
              function: { name: 'vcptools', arguments: '{"command":"ping"}' }
            }]
          },
          finish_reason: 'tool_calls'
        }]
      })
    ])
  };

  const secondUpstream = {
    ok: true,
    status: 200,
    body: makeSseStream([
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_good_1',
              type: 'function',
              function: { name: 'vcptools', arguments: '{"tool_name":"DemoPlugin","command":"ping"}' }
            }]
          },
          finish_reason: 'tool_calls'
        }]
      })
    ])
  };

  const thirdUpstream = {
    ok: true,
    status: 200,
    body: makeSseStream([
      sseFrame({ choices: [{ index: 0, delta: { content: '恢复成功：pong' }, finish_reason: 'stop' }] })
    ])
  };

  const upstreamRequests = [];
  const executedTools = [];
  const res = {
    writableEnded: false,
    destroyed: false,
    output: '',
    write(chunk, cb) { this.output += chunk; cb?.(); return true; },
    end() { this.writableEnded = true; }
  };

  const loopCompaction = correctionMeter();
  const handler = new StreamHandler({
    loopCompaction,
    originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'run' }], requestId: 'req-native-retry' },
    pluginManager: mockPluginManager,
    abortController: new AbortController(),
    ownsNativeVcpTools: true,
    ToolCallParser,
    toolExecutor: {
      executeAll: async calls => calls.map(c => {
        executedTools.push(c.name);
        return { success: true, recordId: 'tcr-1', content: [{ type: 'text', text: 'pong' }] };
      })
    },
    isToolResultError: () => false,
    maxVCPLoopStream: 5,
    maxProtocolCorrectionRetries: 2,
    fetchWithRetry: async (_url, options) => {
      const body = JSON.parse(options.body);
      upstreamRequests.push(body);
      return upstreamRequests.length === 1 ? secondUpstream : thirdUpstream;
    }
  });

  const outcome = await handler.handle({}, res, firstUpstream);
  assert.deepEqual(loopCompaction.prompts, [1, 3]);
  assert.equal(outcome.completed, true);
  assert.deepEqual(executedTools, ['DemoPlugin']);
  assert.equal(upstreamRequests.length, 2);
  // 纠偏提示注入到了内存上下文中，且不存在连续两条 user 消息
  const retryMessages = upstreamRequests[0].messages;
  assert.equal(retryMessages.at(-1).role, 'user');
  assert.match(retryMessages.at(-1).content, /缺少非空字符串参数 "tool_name"/);
  assert.equal(retryMessages.at(-2).role, 'assistant');
  // 客户端流中不包含无效提示或纠偏提示，仅包含最终结果
  assert.doesNotMatch(res.output, /VCP 原生工具调用格式无效/);
  assert.doesNotMatch(res.output, /系统纠错提示/);
  assert.match(res.output, /恢复成功：pong/);
});

test('StreamHandler: 原生 FC 重试耗尽后安全终止并向客户端输出诊断，不死循环', async () => {
  const badStream = () => ({
    ok: true,
    status: 200,
    body: Readable.from([Buffer.from(
      `data: ${JSON.stringify({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_bad', type: 'function', function: { name: 'vcptools', arguments: '{}' } }]
          },
          finish_reason: 'tool_calls'
        }]
      })}\n\ndata: [DONE]\n\n`
    )])
  });

  let fetchCount = 0;
  const res = {
    writableEnded: false,
    destroyed: false,
    output: '',
    write(chunk, cb) { this.output += chunk; cb?.(); return true; },
    end() { this.writableEnded = true; }
  };

  const handler = new StreamHandler({
    originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'run' }], requestId: 'req-exhausted' },
    pluginManager: mockPluginManager,
    abortController: new AbortController(),
    ownsNativeVcpTools: true,
    ToolCallParser,
    toolExecutor: { executeAll: async () => assert.fail('should not execute') },
    isToolResultError: () => false,
    maxVCPLoopStream: 5,
    maxProtocolCorrectionRetries: 1,
    fetchWithRetry: async () => {
      fetchCount += 1;
      return badStream();
    }
  });

  await handler.handle({}, res, badStream());
  assert.equal(fetchCount, 1);
  assert.equal(res.writableEnded, true);
  assert.match(res.output, /VCP 原生工具调用格式无效/);
  assert.doesNotMatch(res.output, /上游空回/);
});

test('StreamHandler: 文本协议冲突（重复不同 tool_name）触发纠偏重试，且混杂坏块时合法块仍执行', async () => {
  let token = 0;
  const sseText = text => ({
    ok: true,
    status: 200,
    body: Readable.from([Buffer.from(
      `data: ${JSON.stringify({ usage: { prompt_tokens: ++token }, choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
    )])
  });

  const conflictingText = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'tool_name:「始」DemoPlugin「末」, ',
    'tool_name:「始」CodeSearcher「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');

  const mixedTurnText = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'tool_name:「始」DemoPlugin「末」',
    '<<<[END_TOOL_REQUEST]>>>',
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」, ',
    'command:「始」missingName「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');

  const upstreamRequests = [];
  const executedTools = [];
  const res = {
    writableEnded: false,
    destroyed: false,
    output: '',
    write(chunk, cb) { this.output += chunk; cb?.(); return true; },
    end() { this.writableEnded = true; }
  };

  const loopCompaction = correctionMeter();
  const handler = new StreamHandler({
    loopCompaction,
    originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'go' }], requestId: 'req-text-retry' },
    pluginManager: mockPluginManager,
    abortController: new AbortController(),
    ToolCallParser,
    toolExecutor: {
      executeAll: async calls => calls.map(c => {
        executedTools.push(c.name);
        return { success: true, recordId: 'tcr-txt', content: [{ type: 'text', text: 'ok' }] };
      })
    },
    isToolResultError: () => false,
    maxVCPLoopStream: 5,
    maxProtocolCorrectionRetries: 2,
    fetchWithRetry: async (_url, options) => {
      const body = JSON.parse(options.body);
      upstreamRequests.push(body);
      if (upstreamRequests.length === 1) return sseText(mixedTurnText);
      return sseText('完成所有操作');
    }
  });

  const outcome = await handler.handle({}, res, sseText(conflictingText));
  assert.deepEqual(loopCompaction.prompts, [1, 3]);
  assert.equal(outcome.completed, true);
  assert.deepEqual(executedTools, ['DemoPlugin']);
  assert.equal(upstreamRequests.length, 2);
  assert.match(upstreamRequests[0].messages.at(-1).content, /DUPLICATE_CONFLICTING_TOOL_NAME/);
  assert.match(upstreamRequests[1].messages.at(-1).content, /MISSING_TOOL_NAME/);
  assert.match(res.output, /完成所有操作/);
});

test('NonStreamHandler: 原生 FC 缺 tool_name 纠偏重试成功，以及 length 截断时不误重发', async () => {
  const makeJsonRes = payload => ({ ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify(payload)) });

  const badNative = makeJsonRes({
    usage: { prompt_tokens: 1 },
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'vcptools', arguments: '{"command":"hi"}' } }]
      },
      finish_reason: 'tool_calls'
    }]
  });

  const fixedNative = makeJsonRes({
    usage: { prompt_tokens: 2 },
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c2', type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"DemoPlugin","command":"hi"}' } }]
      },
      finish_reason: 'tool_calls'
    }]
  });

  const finalStop = makeJsonRes({
    usage: { prompt_tokens: 3 },
    choices: [{ index: 0, message: { role: 'assistant', content: '非流式纠偏完成' }, finish_reason: 'stop' }]
  });

  const res = new EventEmitter();
  res.writableEnded = false;
  res.destroyed = false;
  res.bodyText = '';
  res.send = buf => { res.bodyText = Buffer.from(buf).toString('utf8'); res.writableEnded = true; };

  let fetchCalls = 0;
  const executed = [];
  const loopCompaction = correctionMeter();
  const handler = new NonStreamHandler({
    loopCompaction,
    originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }], requestId: 'req-ns' },
    pluginManager: mockPluginManager,
    abortController: new AbortController(),
    ownsNativeVcpTools: true,
    ToolCallParser,
    toolExecutor: {
      executeAll: async calls => calls.map(c => {
        executed.push(c.name);
        return { success: true, recordId: 'tcr-ns', content: [{ type: 'text', text: 'done' }] };
      })
    },
    isToolResultError: () => false,
    apiRetries: 1,
    apiRetryDelay: 0,
    maxVCPLoopNonStream: 5,
    maxProtocolCorrectionRetries: 2,
    fetchWithRetry: async () => {
      fetchCalls += 1;
      return fetchCalls === 1 ? fixedNative : finalStop;
    }
  });

  const outcome = await handler.handle({}, res, badNative);
  assert.deepEqual(loopCompaction.prompts, [1, 3]);
  assert.equal(outcome.completed, true);
  assert.deepEqual(executed, ['DemoPlugin']);
  assert.equal(fetchCalls, 2);
  const outJson = JSON.parse(res.bodyText);
  assert.match(outJson.choices[0].message.content, /非流式纠偏完成/);

  // 长度截断时即使存在未闭合工具块，也不重发请求
  let truncatedFetchCount = 0;
  const resTrunc = new EventEmitter();
  resTrunc.writableEnded = false;
  resTrunc.destroyed = false;
  resTrunc.bodyText = '';
  resTrunc.send = buf => { resTrunc.bodyText = Buffer.from(buf).toString('utf8'); resTrunc.writableEnded = true; };

  const truncatedHandler = new NonStreamHandler({
    originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }], requestId: 'req-trunc' },
    pluginManager: mockPluginManager,
    abortController: new AbortController(),
    ToolCallParser,
    toolExecutor: { executeAll: async () => [] },
    isToolResultError: () => false,
    apiRetries: 1,
    apiRetryDelay: 0,
    maxVCPLoopNonStream: 5,
    fetchWithRetry: async () => {
      truncatedFetchCount += 1;
      return finalStop;
    }
  });

  await truncatedHandler.handle({}, resTrunc, makeJsonRes({
    choices: [{
      index: 0,
      message: { role: 'assistant', content: '<<<[TOOL_REQUEST]>>>\ntool_name:「始」DemoPlugin「末」' },
      finish_reason: 'length'
    }]
  }));
  assert.equal(truncatedFetchCount, 0);
  assert.match(JSON.parse(resTrunc.bodyText).choices[0].message.content, /UNCLOSED_TOOL_BLOCK/);
});

test('NonStreamHandler: 文本协议错误触发纠偏重试并成功执行工具', async () => {
  const makeJsonRes = payload => ({ ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify(payload)) });
  const badTextRes = makeJsonRes({
    usage: { prompt_tokens: 1 },
    choices: [{
      index: 0,
      message: { role: 'assistant', content: '<<<[TOOL_REQUEST]>>>\ntool_name="DemoPlugin"\n<<<[END_TOOL_REQUEST]>>>' },
      finish_reason: 'stop'
    }]
  });
  const fixedTextRes = makeJsonRes({
    usage: { prompt_tokens: 2 },
    choices: [{
      index: 0,
      message: { role: 'assistant', content: '<<<[TOOL_REQUEST]>>>\nmaid:「始」Nova「末」,\ntool_name:「始」DemoPlugin「末」\n<<<[END_TOOL_REQUEST]>>>' },
      finish_reason: 'stop'
    }]
  });
  const finalStop = makeJsonRes({
    usage: { prompt_tokens: 3 },
    choices: [{ index: 0, message: { role: 'assistant', content: '非流式文本恢复完成' }, finish_reason: 'stop' }]
  });

  const res = new EventEmitter();
  res.writableEnded = false;
  res.destroyed = false;
  res.bodyText = '';
  res.send = buf => { res.bodyText = Buffer.from(buf).toString('utf8'); res.writableEnded = true; };

  const requests = [];
  const executed = [];
  const loopCompaction = correctionMeter();
  const handler = new NonStreamHandler({
    loopCompaction,
    originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'go' }], requestId: 'req-ns-txt' },
    pluginManager: mockPluginManager,
    abortController: new AbortController(),
    ToolCallParser,
    toolExecutor: {
      executeAll: async calls => calls.map(c => {
        executed.push(c.name);
        return { success: true, recordId: 'tcr-nst', content: [{ type: 'text', text: 'ok' }] };
      })
    },
    isToolResultError: () => false,
    apiRetries: 1,
    apiRetryDelay: 0,
    maxVCPLoopNonStream: 5,
    maxProtocolCorrectionRetries: 2,
    fetchWithRetry: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return requests.length === 1 ? fixedTextRes : finalStop;
    }
  });

  const outcome = await handler.handle({}, res, badTextRes);
  assert.deepEqual(loopCompaction.prompts, [1, 3]);
  assert.equal(outcome.completed, true);
  assert.deepEqual(executed, ['DemoPlugin']);
  assert.equal(requests.length, 2);
  assert.match(requests[0].messages.at(-1).content, /SYNTAX_DISTORTION/);
  assert.match(JSON.parse(res.bodyText).choices[0].message.content, /非流式文本恢复完成/);
});

test('StreamHandler: 纯 archery 合法块与坏块混杂时，坏块诊断随工具载荷回喂上游', async () => {
  const sseText = text => ({
    ok: true,
    status: 200,
    body: Readable.from([Buffer.from(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
    )])
  });
  const mixedArcheryText = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」,',
    'tool_name:「始」DemoPlugin「末」,',
    'archery:「始」no_reply「末」',
    '<<<[END_TOOL_REQUEST]>>>',
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Nova「末」,',
    'command:「始」noTool「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');

  const requests = [];
  const res = {
    writableEnded: false,
    destroyed: false,
    output: '',
    write(chunk, cb) { this.output += chunk; cb?.(); return true; },
    end() { this.writableEnded = true; }
  };

  const handler = new StreamHandler({
    originalBody: { model: 'test-model', messages: [{ role: 'user', content: 'go' }], requestId: 'req-arch-mix' },
    pluginManager: mockPluginManager,
    abortController: new AbortController(),
    ToolCallParser,
    toolExecutor: {
      execute: async () => ({ success: true, content: [{ type: 'text', text: 'silent ok' }] })
    },
    isToolResultError: () => false,
    maxVCPLoopStream: 5,
    fetchWithRetry: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return sseText('收到错误并完成');
    }
  });

  const outcome = await handler.handle({}, res, sseText(mixedArcheryText));
  assert.equal(outcome.completed, true);
  assert.equal(requests.length, 1);
  assert.match(requests[0].messages.at(-1).content, /MISSING_TOOL_NAME/);
  assert.match(res.output, /收到错误并完成/);
});
