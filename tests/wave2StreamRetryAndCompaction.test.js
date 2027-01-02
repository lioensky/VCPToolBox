'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable, PassThrough } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');
const { createLoopCompaction } = require('../modules/vcpLoop/breakpointCompaction');

const frame = (s, end = null) =>
  Buffer.from('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: s }, finish_reason: end }] }) + '\n\n');
const done = Buffer.from('data: [DONE]\n\n');

test('#833 reproduction: garbage whitespace/fragment tail after complete tool block is stripped before next round', async () => {
  const tool = [
    '<<<[TOOL_REQUEST]>>>',
    'maid:「始」Fixture「末」,',
    'tool_name:「始」SyntheticOnly「末」,',
    'command:「始」Noop「末」',
    '<<<[END_TOOL_REQUEST]>>>'
  ].join('\n');
  const tail = ' done? stop.\n' + ' \n'.repeat(10000);
  const body = Readable.from([frame(tool), frame(tail), frame('', 'stop'), done]);
  let calls = 0;
  let nextMessages = null;
  const ctx = {
    originalBody: { model: 'fixture', messages: [{ role: 'user', content: 'demo' }] },
    abortController: new AbortController(),
    pluginManager: { messagePreprocessors: new Map(), getPlugin: () => ({ name: 'SyntheticOnly' }) },
    handoffGate: { isReady: () => false, wait: async () => {} },
    ToolCallParser,
    maxVCPLoopStream: 3,
    isToolResultError: () => false,
    toolExecutor: {
      executeAll: async xs => xs.map(() => {
        calls++;
        return { success: true, raw: 'ok', content: [{ type: 'text', text: 'ok' }] };
      })
    },
    fetchWithRetry: async (_, o) => {
      nextMessages = JSON.parse(o.body).messages;
      return { ok: true, status: 200, body: Readable.from([frame('ok', 'stop'), done]) };
    }
  };
  const res = {
    writableEnded: false,
    destroyed: false,
    write(x, cb) { cb?.(); return true; },
    end() { this.writableEnded = true; }
  };
  const out = await new StreamHandler(ctx).handle({}, res, { ok: true, status: 200, body });
  assert.equal(ToolCallParser.endsWithCompleteToolRequest(tool), true);
  assert.equal(ToolCallParser.endsWithCompleteToolRequest(tool + tail), false);
  assert.equal(calls, 1);
  assert.equal(out.completed, true);
  // Assistant message in next round must NOT echo the 20,013-char degenerate tail!
  const assistantMsg = nextMessages.find(m => m.role === 'assistant');
  assert.equal(assistantMsg.content, tool);
});

test('#833 two consecutive valid tool blocks both execute and preserve clean history', async () => {
  const tool1 = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」Demo「末」,', 'command:「始」A「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
  const tool2 = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」Demo「末」,', 'command:「始」B「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
  const body = Readable.from([frame(tool1 + '\n' + tool2), frame('   \n'.repeat(200)), frame('', 'stop'), done]);
  const executed = [];
  const ctx = {
    originalBody: { model: 'fixture', messages: [{ role: 'user', content: 'two tools' }] },
    abortController: new AbortController(),
    pluginManager: { messagePreprocessors: new Map(), getPlugin: () => ({ name: 'Demo' }) },
    handoffGate: { isReady: () => false, wait: async () => {} },
    ToolCallParser,
    maxVCPLoopStream: 3,
    isToolResultError: () => false,
    toolExecutor: {
      executeAll: async xs => xs.map(c => {
        executed.push(c.args.command);
        return { success: true, raw: 'ok', content: [{ type: 'text', text: 'ok' }] };
      })
    },
    fetchWithRetry: async () => ({ ok: true, status: 200, body: Readable.from([frame('done', 'stop'), done]) })
  };
  const res = { write(_, cb) { cb?.(); return true; }, end() { this.writableEnded = true; } };
  const out = await new StreamHandler(ctx).handle({}, res, { ok: true, status: 200, body });
  assert.equal(out.completed, true);
  assert.deepEqual(executed, ['A', 'B']);
});

test('#833 tool-tail timer is NOT extended indefinitely by whitespace, short fragment, or reasoning chunks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const tool = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」Demo「末」,', 'command:「始」A「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
  for (const mode of ['whitespace', 'short_fragment_then_ws', 'reasoning_only']) {
    const upstreamStream = new PassThrough();
    let calls = 0;
    let nextAssistant = null;
    const ctx = {
      originalBody: { model: 'fixture', messages: [{ role: 'user', content: mode }] },
      abortController: new AbortController(),
      pluginManager: { messagePreprocessors: new Map(), getPlugin: () => ({ name: 'Demo' }) },
      handoffGate: { isReady: () => false, wait: async () => {} },
      ToolCallParser,
      maxVCPLoopStream: 3,
      isToolResultError: () => false,
      toolExecutor: {
        executeAll: async xs => xs.map(() => {
          calls++;
          return { success: true, raw: 'ok', content: [{ type: 'text', text: 'ok' }] };
        })
      },
      fetchWithRetry: async (_, o) => {
        nextAssistant = JSON.parse(o.body).messages.find(m => m.role === 'assistant')?.content;
        return { ok: true, status: 200, body: Readable.from([frame('ok', 'stop'), done]) };
      }
    };
    const res = { write(_, cb) { cb?.(); return true; }, end() { this.writableEnded = true; } };
    const runPromise = new StreamHandler(ctx).handle({}, res, { ok: true, status: 200, body: upstreamStream });

    upstreamStream.write(frame(tool));
    await new Promise(resolve => setImmediate(resolve));

    for (const sec of [4, 8, 12]) {
      t.mock.timers.tick(4000);
      if (mode === 'whitespace') upstreamStream.write(frame('  \n'));
      else if (mode === 'short_fragment_then_ws') upstreamStream.write(frame(sec === 4 ? ' wait...' : '   \n'));
      else upstreamStream.write(Buffer.from('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'hmm' }, finish_reason: null }] }) + '\n\n'));
      await new Promise(resolve => setImmediate(resolve));
    }

    // Tick past the 15s boundary (at 16s total): host must have taken over without reset!
    t.mock.timers.tick(4000);
    const out = await runPromise;
    assert.equal(calls, 1, `mode ${mode} should take over at 15s`);
    assert.equal(out.completed, true);
    assert.equal(nextAssistant, tool);
  }
});

test('#853 & #769: zero-output early SSE error / premature close retries in-place, and tool-loop HTTP error emits vcp_incomplete', async () => {
  // 1. Early SSE error frame in zero-output window recovers via fetchWithRetry
  const badFirstBody = Readable.from([Buffer.from('data: {"error":{"message":"transient_gateway_err"}}\n\n')]);
  let retryHits = 0;
  const writes1 = [];
  const res1 = {
    writableEnded: false,
    destroyed: false,
    write(chunk, cb) { writes1.push(String(chunk)); cb?.(); return true; },
    end() { this.writableEnded = true; }
  };
  const ctx1 = {
    apiUrl: 'http://upstream.local',
    apiKey: 'k',
    apiRetries: 2,
    apiRetryDelay: 0,
    originalBody: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] },
    abortController: new AbortController(),
    pluginManager: { messagePreprocessors: new Map() },
    handoffGate: { isReady: () => false, wait: async () => {} },
    ToolCallParser,
    maxVCPLoopStream: 2,
    isToolResultError: () => false,
    toolExecutor: { executeAll: async () => [] },
    fetchWithRetry: async () => {
      retryHits++;
      return { ok: true, status: 200, vcpAttemptsUsed: 1, body: Readable.from([frame('Recovered answer', 'stop'), done]) };
    }
  };
  const out1 = await new StreamHandler(ctx1).handle({}, res1, { ok: true, status: 200, vcpAttemptsUsed: 1, body: badFirstBody });
  assert.equal(retryHits, 1);
  assert.equal(out1.completed, true);
  assert.doesNotMatch(writes1.join(''), /transient_gateway_err/);
  assert.match(writes1.join(''), /Recovered answer/);

  // 2. Tool-loop HTTP 400 error marks vcp_incomplete + upstream_http_error + upstream_status
  const tool = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」Demo「末」,', 'command:「始」A「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
  const writes2 = [];
  const res2 = {
    writableEnded: false,
    destroyed: false,
    write(chunk, cb) { writes2.push(String(chunk)); cb?.(); return true; },
    end() { this.writableEnded = true; }
  };
  const ctx2 = {
    ...ctx1,
    apiRetries: 1,
    pluginManager: { messagePreprocessors: new Map(), getPlugin: () => ({ name: 'Demo' }) },
    toolExecutor: { executeAll: async () => [{ success: true, raw: 'ok', content: [{ type: 'text', text: 'ok' }] }] },
    fetchWithRetry: async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () => JSON.stringify({ error: { message: 'contents is required' } })
    })
  };
  const out2 = await new StreamHandler(ctx2).handle({}, res2, {
    ok: true,
    status: 200,
    body: Readable.from([frame(tool, 'stop'), done])
  });
  assert.equal(out2.completed, false);
  const frames2 = writes2.join('').split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)));
  const errFrame = frames2.find(f => f.vcp_incomplete === true);
  assert.ok(errFrame, 'streamUpstreamErrorAndEnd must carry vcp_incomplete: true');
  assert.equal(errFrame.vcp_incomplete_reason, 'upstream_http_error');
  assert.equal(errFrame.upstream_status, 400);
  assert.equal(errFrame.vcp_host_retries_exhausted, true);
});

test('#853 nonStreamHandler retries transient body-read disconnect during arrayBuffer()', async () => {
  let fetchCalls = 0;
  const brokenInitial = {
    ok: true,
    status: 200,
    arrayBuffer: async () => {
      const err = new Error('Premature close');
      err.code = 'ERR_STREAM_PREMATURE_CLOSE';
      throw err;
    }
  };
  const ctx = {
    apiUrl: 'http://upstream.local',
    apiKey: 'k',
    apiRetries: 2,
    apiRetryDelay: 0,
    originalBody: { model: 'm1', messages: [{ role: 'user', content: 'hello' }] },
    abortController: new AbortController(),
    pluginManager: { messagePreprocessors: new Map() },
    handoffGate: { isReady: () => false, wait: async () => {} },
    ToolCallParser,
    maxVCPLoopNonStream: 2,
    isToolResultError: () => false,
    toolExecutor: { executeAll: async () => [] },
    fetchWithRetry: async () => {
      fetchCalls++;
      const payload = JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered non-stream' }, finish_reason: 'stop' }]
      });
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => Buffer.from(payload, 'utf8')
      };
    }
  };
  let statusSent = 200;
  let jsonSent = null;
  const res = {
    setHeader() { return this; },
    status(s) { statusSent = s; return this; },
    json(b) { jsonSent = b; return this; },
    send(b) {
      const str = Buffer.isBuffer(b) ? b.toString('utf8') : b;
      jsonSent = typeof str === 'string' ? JSON.parse(str) : str;
      return this;
    }
  };
  const outcome = await new NonStreamHandler(ctx).handle({}, res, brokenInitial);
  assert.equal(fetchCalls, 1);
  assert.equal(statusSent, 200);
  assert.equal(outcome.completed, true);
  assert.equal(jsonSent.choices[0].message.content, 'Recovered non-stream');
});

test('#856 LoopCompaction salvages unclosed </context_checkpoint>, injects session DailyNote ledger, and splits LoopCompactionFirstByteMs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-compaction-856-'));
  try {
    const unclosedReport = [
      '<context_checkpoint>',
      '### 1. 🎯 宏观使命与全局硬约束 (Mission & Hard Constraints)',
      '- 完成后端断点压缩与重试链路验证，保留关键路径 modules/vcpLoop/breakpointCompaction.js 与 commit 620d16cb。'.repeat(3),
      '### 2. 🔧 工具调用与工程动作微缩账本 (Compact Tool & Action Ledger)',
      '- 已读取并核验核心文件，工具返回正常。'.repeat(3),
      '### 3. 🧩 编程与工程工作区状态 (Workspace & Codebase State)',
      '- 当前工作区无脏修改，单测准备就绪。'.repeat(3),
      '### 4. 💬 尾部高保真接续快照 (Tail Continuity Snapshot)',
      '- 下一步继续运行全套回归测试并输出最终报告，无未决阻塞项。'.repeat(2)
    ].join('\n');

    const sseBody = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: unclosedReport }, finish_reason: 'length' }] }) + '\n\n'
      + 'data: [DONE]\n\n';

    const events = [];
    const compaction = createLoopCompaction({
      env: {
        LoopCompaction: 'on',
        LoopCompactionHardLine: '5000',
        LoopCompactionWaitLine: '10000',
        LoopCompactionFirstByteMs: '500',
        LoopCompactionIdleMs: '5000',
        LoopCompactionDir: tmpRoot
      },
      model: 'test-m',
      requestId: 'req-856',
      write: row => events.push(row),
      fetch: async () => ({
        ok: true,
        status: 200,
        body: Readable.from([Buffer.from(sseBody, 'utf8')])
      })
    });

    compaction.bindUpstream({ apiUrl: 'http://upstream.local', apiKey: 'k' });
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '请记录审计日记并检查 modules/vcpLoop/breakpointCompaction.js 在 620d16cb 的表现' },
      { role: 'assistant', content: '好的，正在写入日记。\n' + '详细审计日志记录内容 '.repeat(800) },
      { role: 'user', content: '[工具调用结果]\n新日记已保存: dailynote/程宸Cod/2027-01-02-audit.md\n[工具调用结束]' },
      { role: 'assistant', content: '日记已写完，继续下一步。' },
      { role: 'user', content: '继续' }
    ];

    compaction.noteRequestIn(messages);
    const noteDispatch = compaction.noteSent({ round: 1, sentCount: 4, loopCount: 4, body: { model: 'test-m', messages: messages.slice(0, 4) } });
    noteDispatch('test-m', JSON.stringify({ model: 'test-m', messages: messages.slice(0, 4) }));
    compaction.noteUsage({ prompt_tokens: 12000, completion_tokens: 500 });
    compaction.atBreakpoint({ kind: 'tool', gateBusy: false, messages });

    let waitTriggered = false;
    const spliced = await compaction.spliceAt(messages, {
      onWait: () => { waitTriggered = true; }
    });

    assert.equal(waitTriggered, true, 'wait line should trigger onWait keepalive hook');
    assert.ok(spliced, 'unclosed 4-section checkpoint must be salvaged and spliced');

    const ckptEvent = events.find(e => e.type === 'checkpoint');
    assert.equal(ckptEvent.result, 'success');
    assert.equal(ckptEvent.salvaged, true);
    assert.ok(ckptEvent.anchorRetention && ckptEvent.anchorRetention.kept >= 1);

    // Continuation message must contain both closed </context_checkpoint> and the session DailyNote ledger!
    assert.match(messages[1].content, /<\/context_checkpoint>/);
    assert.match(messages[1].content, /程宸Cod\/2027-01-02-audit\.md/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
