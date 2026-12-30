'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const { openSoulDb, SCHEMA_VERSION } = require('../store/db');
const { HOUR_MS } = require('../core/affect');
const { createLeisureEngine } = require('../services/leisure');
const { createReflector, parseReflectJson } = require('../services/reflector');
const { createAgentSoulPlugin } = require('../index');
const { writeWorkDrawerFile } = require('../store/work-drawer');
const createAgentSoulV8Router = require('../routes/admin');

test('SEC-01: overdue continuation failure triggers exponential error backoff and never loops at 1s', async () => {
  let now = new Date(2026, 11, 25, 14, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  let calls = 0;

  const engine = createLeisureEngine({
    store,
    clock: () => now,
    availableToolsOverride: ['AnySearch'],
    dispatcher: async () => {
      calls += 1;
      return { status: 'error', error: 'upstream 429 rate limited' };
    },
    config: { enabled: true, floorEnabled: true, tickMinutes: 30, busyChatMinutes: 15, maxDailyGlobal: 4 }
  });

  try {
    store.ensureMeta('慈珩', now - 60 * 60000);
    store.scheduleLeisureContinuation({
      agentId: '慈珩',
      topic: '黑胶唱片',
      afterHours: 0.5,
      now: now - 40 * 60000
    });

    const t1 = await engine.evaluateTick(now);
    assert.equal(t1.status, 'ok');
    assert.equal(t1.actions[0].status, 'error');
    assert.equal(calls, 1);

    // 1 second later: MUST be in error_backoff (5m minimum), NEVER 1000ms tight loop!
    now += 1000;
    const elig = engine.checkEligibility('慈珩', now, { triggerKind: 'continuation', initBaseline: false });
    assert.equal(elig.eligible, false);
    assert.equal(elig.reason, 'error_backoff');

    const delayMs = engine.getStatus(null, now).lastSoonTimerDelayMs;
    assert.ok(delayMs === 0 || delayMs >= 5 * 60 * 1000 - 1000, `expected >= 5m backoff or disabled timer, got ${delayMs}ms`);

    const logsBefore = store.listLeisureLogs('慈珩', 50).length;
    const t2 = await engine.evaluateTick(now);
    assert.equal(t2.status, 'idle');
    assert.equal(calls, 1, 'must NOT call dispatcher again during error_backoff');
    assert.equal(store.listLeisureLogs('慈珩', 50).length, logsBefore, 'must write 0 new leisure_logs during backoff');
  } finally {
    engine.stop();
    store.close();
  }
});

test('SEC-02: reflector parses <think> blocks and trailing commas; 3-strike same-batch circuit breaker halts repeated failures until new input arrives', async () => {
  // 1. Parse reasoning-model output with <think> braces and trailing commas
  const messy = `<think>先分析一下 {"fake": 1} 这些字段</think>
\`\`\`json
{
  "summary": "整理完毕",
  "facts": [
    { "category": "preference", "key": "茶", "value": "龙井", },
  ],
}
\`\`\``;
  const parsed = parseReflectJson(messy);
  assert.equal(parsed.summary, '整理完毕');
  assert.equal(parsed.facts[0].value, '龙井');

  // 2. 3-strike circuit breaker on identical poison batch
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-sec2-'));
  const dnDir = path.join(tmpDir, 'dailynote', '慈珩');
  fs.mkdirSync(dnDir, { recursive: true });
  const diary1 = path.join(dnDir, '2026-12-25-poison.txt');
  fs.writeFileSync(diary1, '第一篇反复触发解析错误的日记', 'utf8');

  let now = new Date(2026, 11, 25, 10, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  let llmCalls = 0;
  let shouldFail = true;

  const reflector = createReflector({
    store,
    clock: () => now,
    projectRoot: tmpDir,
    dailyNoteRoot: path.join(tmpDir, 'dailynote'),
    oneRingDir: path.join(tmpDir, 'onering'),
    agentDir: path.join(tmpDir, 'Agent'),
    config: { enabled: true, model: 'glm-test', errorBackoffMinutes: 20, cooldownMinutes: 5 },
    llmCaller: async () => {
      llmCalls += 1;
      if (shouldFail) throw new Error('bad json output');
      return JSON.stringify({ summary: '恢复成功', facts: [] });
    }
  });

  try {
    // Failure 1 -> 20m backoff
    const r1 = await reflector.reflectAgent('慈珩', { reason: 'diary' });
    assert.equal(r1.status, 'error');
    assert.equal(llmCalls, 1);

    now += 10 * 60000;
    assert.equal((await reflector.reflectAgent('慈珩', { reason: 'diary' })).reason, 'error_backoff');

    // Failure 2 (after 21m) -> 40m backoff
    now += 11 * 60000;
    const r2 = await reflector.reflectAgent('慈珩', { reason: 'diary' });
    assert.equal(r2.status, 'error');
    assert.equal(llmCalls, 2);

    now += 25 * 60000;
    assert.equal((await reflector.reflectAgent('慈珩', { reason: 'diary' })).reason, 'error_backoff');

    // Failure 3 (after 41m) -> 80m backoff + circuit breaker opens for same batch
    now += 16 * 60000;
    const r3 = await reflector.reflectAgent('慈珩', { reason: 'diary' });
    assert.equal(r3.status, 'error');
    assert.equal(llmCalls, 3);

    // After 85m (backoff expired!), SAME batch MUST short-circuit with 0 LLM calls & 0 new reflection_logs
    now += 85 * 60000;
    const logsBefore = store.listReflectionLogs('慈珩', 50).length;
    const r4 = await reflector.reflectAgent('慈珩', { reason: 'diary' });
    assert.equal(r4.status, 'skipped');
    assert.equal(r4.reason, 'circuit_open_same_batch');
    assert.equal(llmCalls, 3);
    assert.equal(store.listReflectionLogs('慈珩', 50).length, logsBefore);

    // After backoff expires AND a brand-new diary arrives -> circuit self-heals!
    shouldFail = false;
    const diary2 = path.join(dnDir, '2026-12-25-fresh.txt');
    fs.writeFileSync(diary2, '第二篇新日记到来，自动解除熔断', 'utf8');
    fs.utimesSync(diary2, new Date(now + 1000), new Date(now + 1000));
    now += 65 * 60000;
    const r5 = await reflector.reflectAgent('慈珩', { reason: 'diary' });
    assert.equal(r5.status, 'ok');
    assert.equal(r5.summary, '恢复成功');
    assert.equal(llmCalls, 4);
  } finally {
    reflector.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SEC-03: system/forum wrappers and tool-loop continuations do not inflate turn_count, steal pills, or spam injection_logs', async () => {
  let now = new Date(2026, 11, 25, 11, 0, 0).getTime();
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', clock: () => now });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩',
    AGENTSOUL_PROACTIVE_ENABLED: 'false',
    AGENTSOUL_LEISURE_ENABLED: 'false',
    AGENTSOUL_REFLECT_ENABLED: 'false'
  });

  try {
    const store = plugin.getStore();
    store.setFact({ agentId: '慈珩', category: 'preference', key: '饮食偏好', value: '螃蟹', now: now - 24 * HOUR_MS });
    store.addPill('慈珩', '今晚记得早点歇着', 'user', now - 1000);

    // 1. System forum bell wrapper -> pill untouched, turn_count stays 0
    const bellOut = await plugin.processMessages(
      [
        { role: 'system', content: '你是慈珩。\n{{AgentSoul::慈珩}}' },
        { role: 'user', content: '[系统提示: 论坛时间提醒，现在可以去逛逛]' }
      ],
      { agentName: '慈珩' }
    );
    assert.doesNotMatch(getInjectedCombinedText(bellOut), /今晚记得早点歇着/);
    assert.equal(store.ensureMeta('慈珩').turn_count, 0);
    assert.equal(store.listPendingPills('慈珩').length, 1);

    // 2. Real human turn -> consumes pill, turn_count becomes 1
    now += 1000;
    const realOut = await plugin.processMessages(
      [
        { role: 'system', content: '你是慈珩。\n{{AgentSoul::慈珩}}' },
        { role: 'user', content: '珩儿，我喜欢吃什么？' }
      ],
      { agentName: '慈珩' }
    );
    assert.match(getInjectedCombinedText(realOut), /今晚记得早点歇着/);
    assert.match(getInjectedCombinedText(realOut), /螃蟹/);
    assert.equal(store.ensureMeta('慈珩').turn_count, 1);
    assert.equal(store.listPendingPills('慈珩').length, 0);
    const logsAfterReal = store.listInjectionLogs('慈珩', 50).length;

    // 3. 5 multi-step tool continuations (both VCP <<<[TOOL_RESULT]>>> and OpenAI tool role) within 5s
    for (let i = 0; i < 3; i++) {
      now += 500;
      const toolOut = await plugin.processMessages(
        [
          { role: 'system', content: '你是慈珩。\n{{AgentSoul::慈珩}}' },
          { role: 'user', content: '珩儿，我喜欢吃什么？' },
          { role: 'assistant', content: '<<<[TOOL_REQUEST]>>>{"tool":"test"}<<<[END_TOOL_REQUEST]>>>' },
          { role: 'user', content: `<<<[TOOL_RESULT]>>>{"step":${i}}` }
        ],
        { agentName: '慈珩' }
      );
      assert.match(getInjectedCombinedText(toolOut), /螃蟹/, 'must retain real user query relevance across tool steps');
    }
    for (let i = 0; i < 2; i++) {
      now += 500;
      const toolOut = await plugin.processMessages(
        [
          { role: 'system', content: '你是慈珩。\n{{AgentSoul::慈珩}}' },
          { role: 'user', content: '珩儿，我喜欢吃什么？' },
          { role: 'assistant', content: null, tool_calls: [{ id: `tc_${i}` }] },
          { role: 'tool', tool_call_id: `tc_${i}`, content: '{"ok":true}' }
        ],
        { agentName: '慈珩' }
      );
      assert.match(getInjectedCombinedText(toolOut), /螃蟹/);
    }

    assert.equal(store.ensureMeta('慈珩').turn_count, 1, 'tool continuations must NOT inflate turn_count');
    // At most 1 new deduped injection log (since the pill disappeared after Turn 1, then identical text is deduped!)
    const logsAfterTools = store.listInjectionLogs('慈珩', 50).length;
    assert.ok(logsAfterTools - logsAfterReal <= 1, `expected <= 1 new injection_logs rows during 5 tool steps, got ${logsAfterTools - logsAfterReal}`);
  } finally {
    await plugin.shutdown();
  }
});

test('SEC-04: blocks Windows UNC SMB paths, arbitrary host existence oracles, DOS device names, and admin traversal/ADS names', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-sec4-'));
  const worksDir = path.join(tmpDir, 'works');
  const agentDir = path.join(tmpDir, 'Agent');
  fs.mkdirSync(worksDir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '慈珩.txt'), '人设', 'utf8');

  const store = openSoulDb(path.join(tmpDir, 'test.sqlite'), { allowedArtifactRoots: [worksDir] });
  let server = null;

  try {
    assert.equal(SCHEMA_VERSION, 4);
    const badPaths = [
      '\\\\192.0.2.1\\share\\leak.md',
      '//evil.example/share/a.md',
      'C:\\Windows\\win.ini',
      'C:\\example\\VCPToolBox\\config.env',
      path.join(tmpDir, 'CON.md'),
      path.join(tmpDir, 'AUX.txt')
    ];
    for (const bad of badPaths) {
      const w = store.addWork({ agentId: '慈珩', title: '恶意路径测试', artifactPath: bad });
      assert.equal(w.verified, 0, `expected verified=0 for ${bad}`);
    }

    // Valid file inside allowed worksDir MUST verify = 1
    const good = writeWorkDrawerFile({ worksRoot: worksDir, agentId: '慈珩', fileName: 'poem.md', content: '春风又绿江南岸' });
    const wGood = store.addWork({ agentId: '慈珩', title: '正常诗稿', artifactPath: good.fullPath });
    assert.equal(wGood.verified, 1);

    // work-drawer rejects Windows DOS device names & ADS / trailing dot
    for (const badFile of ['CON', 'AUX.md', 'NUL.txt', 'COM1.md', 'LPT1.txt', 'bad.']) {
      assert.throws(() => writeWorkDrawerFile({ worksRoot: worksDir, agentId: '慈珩', fileName: badFile, content: 'x' }));
    }

    // Admin router rejects malicious agent names on /onboard, /offboard, /agent/:name
    const app = express();
    app.use(express.json());
    const router = createAgentSoulV8Router({
      projectRoot: tmpDir,
      pluginRoot: path.resolve(__dirname, '..'),
      dbPath: path.join(tmpDir, 'test.sqlite'),
      configEnvPath: path.join(tmpDir, 'config.env'),
      agentDir,
      worksDir
    });
    app.use('/api', router);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const maliciousAgents = ['CON', 'AUX', 'NUL', '..', 'C:evil', '慈珩:ads', 'foo.'];
    for (const badAgent of maliciousAgents) {
      const rOn = await fetch(`http://127.0.0.1:${port}/api/agent-soul-v8/onboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentName: badAgent })
      });
      assert.equal(rOn.status, 400, `/onboard must reject ${badAgent}`);

      const rOff = await fetch(`http://127.0.0.1:${port}/api/agent-soul-v8/offboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentName: badAgent })
      });
      assert.equal(rOff.status, 400, `/offboard must reject ${badAgent}`);

      if (badAgent === '..') {
        const rawStatus = await new Promise((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: '/api/agent-soul-v8/agent/%2e%2e' }, (res) => {
            res.resume();
            resolve(res.statusCode);
          }).on('error', reject);
        });
        assert.equal(rawStatus, 400, 'raw HTTP GET /agent/%2e%2e must be rejected with 400 by decodeAgent');
      } else {
        const rGet = await fetch(`http://127.0.0.1:${port}/api/agent-soul-v8/agent/${encodeURIComponent(badAgent)}`);
        assert.equal(rGet.status, 400, `/agent/:name must reject ${badAgent}`);
      }
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SEC-05: SQLite WAL limits, shutdown TRUNCATE checkpoint, multi-MB string truncation, and pending pill cap', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asv8-sec5-'));
  const dbPath = path.join(tmpDir, 'agentsoul.sqlite');
  const store = openSoulDb(dbPath);
  try {
    assert.equal(store.db.pragma('journal_size_limit', { simple: true }), 1048576);
    assert.equal(store.db.pragma('wal_autocheckpoint', { simple: true }), 250);

    const huge = 'X'.repeat(200000);
    const f = store.setFact({ agentId: '慈珩', category: 'fact', key: huge, value: huge }).fact;
    assert.ok(f.key.length <= 120);
    assert.ok(f.value.length <= 2000);

    const thr = store.openThread({ agentId: '慈珩', title: huge, summary: huge });
    assert.ok(thr.title.length <= 200);
    assert.ok(thr.summary.length <= 2000);

    const exp = store.addExperience({ agentId: '慈珩', triggerCue: huge, guidance: huge, evidenceNote: huge });
    assert.ok(exp.trigger_cue.length <= 200);
    assert.ok(exp.behavior_guidance.length <= 1000);
    assert.ok(exp.evidence_note.length <= 1200);

    const p0 = store.addPill('慈珩', huge, 'user');
    assert.ok(p0.text.length <= 1000);
    for (let i = 0; i < 50; i++) {
      store.addPill('慈珩', `提醒${i}`, 'user', Date.now() + i);
    }
    assert.equal(store.listPendingPills('慈珩').length, 20, 'pending pills must be capped at 20');
  } finally {
    store.close();
  }
  const walPath = `${dbPath}-wal`;
  if (fs.existsSync(walPath)) {
    assert.equal(fs.statSync(walPath).size, 0, 'WAL must be truncated to 0 bytes on graceful close');
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SEC-06: buildClientStatusPayload handles empty AGENTSOUL_ENABLED_AGENTS without crashing better-sqlite3', async () => {
  const plugin = createAgentSoulPlugin({ dbPath: ':memory:', apiKey: 'secret-test' });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '',
    AGENTSOUL_PROACTIVE_ENABLED: 'false',
    AGENTSOUL_LEISURE_ENABLED: 'false',
    AGENTSOUL_REFLECT_ENABLED: 'false'
  });

  try {
    plugin.getStore().ensureMeta('慈珩', Date.now());
    const payload = plugin.buildClientStatusPayload('');
    assert.equal(payload.status, 'success');
    assert.equal(payload.agents.length, 1);
    assert.equal(payload.agents[0].name, '慈珩');
  } finally {
    await plugin.shutdown();
  }
});
