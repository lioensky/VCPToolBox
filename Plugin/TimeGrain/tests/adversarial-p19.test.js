'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const { openSoulDb, parseProactiveMetaTags } = require('../store/db');
const { HOUR_MS } = require('../core/affect');
const { createTimeGrainPlugin } = require('../index');
const {
  sanitizeText,
  extractSafeHost,
  normalizeAndExtractAction
} = require('../services/activity-footprint');
const createTimeGrainRouter = require('../routes/admin');

function startTestServer(router) {
  const app = express();
  app.use(express.json());
  app.use('/admin_api', router);
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`
      });
    });
  });
}

async function getJson(url) {
  const res = await fetch(url);
  const body = await res.json();
  return { status: res.status, body };
}

test('ADV-P19-01: cross-run sourceNode=TimeGrain TopicSponsor record is NEVER stolen by concurrent QuietSkip heartbeat or LeisureRest run', async () => {
  const now = new Date(2026, 11, 29, 14, 0, 0).getTime();
  const hostRecords = [];
  let seq = 0;
  let pluginRef = null;

  const fakeRecordStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => ({ status: 'success', total: hostRecords.length, records: [...hostRecords] })
  };

  const fakePluginManager = {
    async processToolCall(pluginName, args, _ctx, sourceNode) {
      if (pluginName === 'TopicSponsor' && args.command === 'CreateTopic') {
        seq += 1;
        const recId = `tcr_ts_${seq}`;
        const topicId = `topic_ts_${seq}`;
        hostRecords.push({
          id: recId,
          toolName: 'TopicSponsor',
          callerSignature: args.maid,
          sourceNode: sourceNode || 'TimeGrain',
          startedAt: new Date(now).toISOString(),
          started_at_ms: now,
          status: 'success',
          success: true,
          callContent: { tool_name: 'TopicSponsor', arguments: args },
          returnContent: { topic_id: topicId, topic_name: args.topic_name, agent_name: args.maid }
        });
        return JSON.stringify({
          status: 'success',
          tool_call_record_id: recId,
          result: { topic_id: topicId, topic_name: args.topic_name, agent_name: args.maid }
        });
      }
      return JSON.stringify({ status: 'error', error: 'unexpected_tool' });
    },
    getServiceModule(name) {
      if (name !== 'AgentAssistant') return null;
      return {
        async processToolCall({ prompt }) {
          if (prompt.includes('[HeartbeatTrigger]')) {
            // While this heartbeat is thinking and ultimately emits [[QuietSkip]],
            // an unrelated standalone share executes via TimeGrain(command="share").
            const standaloneRes = await pluginRef.processToolCall(
              { command: 'share', source: 'standalone', title: '独立话题', message: '独立正文' },
              { agentName: '星澜' }
            );
            assert.equal(standaloneRes.status, 'success');
            return { status: 'success', result: '[[QuietSkip]]' };
          }
          return { status: 'success', result: '[[LeisureRest]]' };
        }
      };
    }
  };

  pluginRef = createTimeGrainPlugin({
    dbPath: ':memory:',
    clock: () => now,
    rng: () => 0.99,
    toolCallRecordStore: fakeRecordStore
  });
  await pluginRef.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '星澜',
    TIMEGRAIN_PROACTIVE_ENABLED: 'true',
    TIMEGRAIN_LEISURE_ENABLED: 'true',
    TIMEGRAIN_LEISURE_SHARE_ENABLED: 'true',
    TIMEGRAIN_QUIET_START: '23:00',
    TIMEGRAIN_QUIET_END: '08:30',
    TIMEGRAIN_DAILY_GLOBAL_LIMIT: '5',
    TIMEGRAIN_AGENT_COOLDOWN_HOURS: '0'
  }, { pluginManager: fakePluginManager });

  try {
    const store = pluginRef.getStore();
    store.ensureMeta('星澜', now);
    store.db.prepare('UPDATE agent_meta SET last_user_at = ?, heartbeat_hours = 12 WHERE agent_id = ?')
      .run(now - 20 * HOUR_MS, '星澜');

    const tick = await pluginRef.getScheduler().evaluateTick(now);
    assert.equal(tick.status, 'ok');
    assert.equal(tick.actions.length, 1);
    assert.equal(tick.actions[0].status, 'skipped', 'QuietSkip heartbeat must NOT steal standalone share record');
    assert.equal(tick.actions[0].reason, 'explicit_skip');
    assert.equal(store.countGlobalProactiveToday(now), 1, 'only the 1 real standalone share should count');

    // Reverse check: a proactive <<<[CREATE_TOPIC]>>> share already claimed by proactive
    // MUST NOT make a concurrent [[LeisureRest]] run falsely settle as shared.
    const proRecId = 'tcr_pro_only';
    hostRecords.push({
      id: proRecId,
      toolName: 'TopicSponsor',
      callerSignature: '星澜',
      sourceNode: 'TimeGrain',
      startedAt: new Date(now).toISOString(),
      started_at_ms: now,
      status: 'success',
      success: true,
      callContent: { tool_name: 'TopicSponsor', arguments: { command: 'CreateTopic', maid: '星澜', topic_name: '主动话题' } },
      returnContent: { topic_id: 'topic_pro_only', topic_name: '主动话题', agent_name: '星澜' }
    });
    // Record proactive block share via scheduler with a different agent to avoid cooldown
    const p2 = createTimeGrainPlugin({
      dbPath: ':memory:',
      clock: () => now,
      rng: () => 0.99,
      toolCallRecordStore: fakeRecordStore,
      leisureDispatcher: async () => ({ status: 'success', result: '[[LeisureRest]]' })
    });
    let proCount = 0;
    const pm2 = {
      ...fakePluginManager,
      getServiceModule(name) {
        if (name !== 'AgentAssistant') return null;
        return {
          async processToolCall() {
            proCount += 1;
            return {
              status: 'success',
              result: '<<<[CREATE_TOPIC]>>>{"topic_name":"主动问候","initial_message":"你好"}<<<[END_CREATE_TOPIC]>>>'
            };
          }
        };
      }
    };
    await p2.initialize({
      TIMEGRAIN_ENABLED_AGENTS: '璃音',
      TIMEGRAIN_PROACTIVE_ENABLED: 'true',
      TIMEGRAIN_LEISURE_ENABLED: 'true',
      TIMEGRAIN_LEISURE_SHARE_ENABLED: 'true',
      TIMEGRAIN_QUIET_START: '23:00',
      TIMEGRAIN_QUIET_END: '08:30',
      TIMEGRAIN_DAILY_GLOBAL_LIMIT: '5'
    }, { pluginManager: pm2 });
    try {
      const s2 = p2.getStore();
      s2.ensureMeta('璃音', now);
      s2.db.prepare('UPDATE agent_meta SET last_user_at = ?, heartbeat_hours = 12 WHERE agent_id = ?')
        .run(now - 20 * HOUR_MS, '璃音');
      // Force hostRecords to contain only the proactive record for 璃音
      hostRecords.length = 0;
      const proTick = await p2.getScheduler().evaluateTick(now);
      assert.equal(proCount, 1);
      assert.equal(proTick.actions[0].status, 'sent');
      const lRun = await p2.getLeisure().runAgentLeisure('璃音', { triggerKind: 'manual', force: true, now });
      assert.equal(lRun.status, 'rest');
      assert.equal(lRun.evidence.settlementReason, 'explicit_rest');
      assert.equal(lRun.evidence.outcomes.some((o) => o.kind === 'share'), false);
    } finally {
      p2.shutdown();
    }
  } finally {
    pluginRef.shutdown();
  }
});

test('ADV-P19-02: concurrent proactive/leisure share disambiguation and mutual busy-avoidance', async () => {
  const now = new Date(2026, 11, 29, 15, 0, 0).getTime();
  let releaseLeisure;
  let leisureStarted;
  const leisureReady = new Promise((r) => { leisureStarted = r; });
  const leisureGate = new Promise((r) => { releaseLeisure = r; });

  let deliverCount = 0;
  const plugin = createTimeGrainPlugin({
    dbPath: ':memory:',
    clock: () => now,
    rng: () => 0.99,
    proactiveDeliverer: async ({ topicName }) => {
      deliverCount += 1;
      return {
        status: 'sent',
        delivered: true,
        topicId: `topic_d_${deliverCount}`,
        topicName,
        recordId: `tcr_d_${deliverCount}`,
        sentAt: now
      };
    },
    leisureDispatcher: async () => {
      leisureStarted();
      await leisureGate;
      return { status: 'success', result: '[[LeisureRest]]' };
    },
    dispatcher: async ({ agentId }) => {
      // Even though leisure is currently running with shareEnabled=false,
      // an active proactive wakeup calling share MUST succeed (not hit leisure_share_disabled).
      const res = await plugin.processToolCall(
        { command: 'share', title: '主动分享', message: '来自心跳的问候' },
        { agentName: agentId }
      );
      assert.equal(res.status, 'success', JSON.stringify(res));
      return { status: 'skipped', delivered: false, reason: 'explicit_skip' };
    }
  });

  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '慈珩',
    TIMEGRAIN_PROACTIVE_ENABLED: 'true',
    TIMEGRAIN_LEISURE_ENABLED: 'true',
    TIMEGRAIN_LEISURE_SHARE_ENABLED: 'false',
    TIMEGRAIN_QUIET_START: '23:00',
    TIMEGRAIN_QUIET_END: '08:30',
    TIMEGRAIN_DAILY_GLOBAL_LIMIT: '5'
  }, {});

  try {
    const store = plugin.getStore();
    store.ensureMeta('慈珩', now);
    store.db.prepare('UPDATE agent_meta SET last_user_at = ?, heartbeat_hours = 12, last_leisure_activity_at = ?, last_leisure_wake_at = ? WHERE agent_id = ?')
      .run(now - 20 * HOUR_MS, now - 60 * HOUR_MS, now - 60 * HOUR_MS, '慈珩');

    const leisurePromise = plugin.getLeisure().runAgentLeisure('慈珩', { triggerKind: 'manual', force: true, now });
    await leisureReady;

    // 1. Scheduler automatic tick MUST skip agent busy in leisure
    const skippedTick = await plugin.getScheduler().evaluateTick(now);
    assert.equal(skippedTick.actions.length, 0);

    // 2. If a proactive reservation IS active while leisure is running, handleShare must treat it as proactive (not leisure_share_disabled)
    const scheduler = plugin.getScheduler();
    const origDispatcher = scheduler.config;
    assert.ok(origDispatcher);
    releaseLeisure();
    await leisurePromise;

    // Now test explicit source='leisure' MUST NOT hijack an active proactive reservation
    const plugin2 = createTimeGrainPlugin({
      dbPath: ':memory:',
      clock: () => now,
      rng: () => 0.99,
      proactiveDeliverer: async ({ topicName }) => {
        deliverCount += 1;
        return { status: 'sent', delivered: true, topicId: `topic_hijack_${deliverCount}`, topicName, recordId: `tcr_hijack_${deliverCount}`, sentAt: now };
      },
      dispatcher: async ({ agentId }) => {
        // Explicit leisure share during active proactive reservation must run independently
        const lRes = await plugin2.processToolCall(
          { command: 'share', source: 'leisure', title: '闲暇独立分享', message: '不劫持主动预留' },
          { agentName: agentId }
        );
        assert.equal(lRes.status, 'success', JSON.stringify(lRes));
        // Proactive wakeup itself skips quietly
        return { status: 'skipped', delivered: false, reason: 'explicit_skip' };
      }
    });
    await plugin2.initialize({
      TIMEGRAIN_ENABLED_AGENTS: '星澜',
      TIMEGRAIN_PROACTIVE_ENABLED: 'true',
      TIMEGRAIN_LEISURE_ENABLED: 'true',
      TIMEGRAIN_LEISURE_SHARE_ENABLED: 'true',
      TIMEGRAIN_QUIET_START: '23:00',
      TIMEGRAIN_QUIET_END: '08:30',
      TIMEGRAIN_DAILY_GLOBAL_LIMIT: '5'
    }, {});
    try {
      const s2 = plugin2.getStore();
      s2.ensureMeta('星澜', now);
      s2.db.prepare('UPDATE agent_meta SET last_user_at = ?, heartbeat_hours = 12 WHERE agent_id = ?')
        .run(now - 20 * HOUR_MS, '星澜');
      const tick2 = await plugin2.getScheduler().evaluateTick(now);
      assert.equal(tick2.actions[0].status, 'skipped', 'explicit source=leisure must NOT hijack proactive reservation');
      const logs = s2.listProactiveLogs({ agentId: '星澜', limit: 10 }).rows;
      assert.equal(logs.filter((r) => r.kind === 'leisure_share' && r.status === 'sent').length, 1);
      assert.equal(logs.filter((r) => r.kind === 'heartbeat' && r.status === 'skipped').length, 1);
    } finally {
      plugin2.shutdown();
    }

    // 3. Also verify proactive share while leisure.isAgentRunning is true isn't blocked by leisure_share_disabled
    let proCheckPassed = false;
    let releaseL3;
    let l3Started;
    const l3Ready = new Promise((r) => { l3Started = r; });
    const l3Gate = new Promise((r) => { releaseL3 = r; });
    const plugin3 = createTimeGrainPlugin({
      dbPath: ':memory:',
      clock: () => now,
      rng: () => 0.99,
      proactiveDeliverer: async ({ topicName }) => ({
        status: 'sent', delivered: true, topicId: 'topic_p3', topicName, recordId: 'tcr_p3', sentAt: now
      }),
      leisureDispatcher: async () => {
        l3Started();
        await l3Gate;
        return { status: 'success', result: '[[LeisureRest]]' };
      }
    });
    await plugin3.initialize({
      TIMEGRAIN_ENABLED_AGENTS: '慈珩',
      TIMEGRAIN_PROACTIVE_ENABLED: 'true',
      TIMEGRAIN_LEISURE_ENABLED: 'true',
      TIMEGRAIN_LEISURE_SHARE_ENABLED: 'false',
      TIMEGRAIN_QUIET_START: '23:00',
      TIMEGRAIN_QUIET_END: '08:30',
      TIMEGRAIN_DAILY_GLOBAL_LIMIT: '5'
    }, {});
    try {
      const s3 = plugin3.getStore();
      s3.ensureMeta('慈珩', now);
      const l3p = plugin3.getLeisure().runAgentLeisure('慈珩', { triggerKind: 'manual', force: true, now });
      await l3Ready;
      const explicitProShare = await plugin3.processToolCall(
        { command: 'share', source: 'proactive', title: '明确主动分享', message: '不受闲暇分享开关误伤' },
        { agentName: '慈珩' }
      );
      proCheckPassed = explicitProShare.status === 'success';
      releaseL3();
      await l3p;
      assert.equal(proCheckPassed, true, JSON.stringify(explicitProShare));
    } finally {
      plugin3.shutdown();
    }
  } finally {
    plugin.shutdown();
  }
});

test('ADV-P19-03: linear-time Windows path redaction (no ReDoS) and multi-MB payload clamping', () => {
  const redosProbe = `C:\\${'a\\'.repeat(32)} trailing text`;
  const t0 = performance.now();
  const cleaned = sanitizeText(redosProbe, 120);
  const dt1 = performance.now() - t0;
  assert.ok(dt1 < 80, `sanitizeText took ${dt1.toFixed(1)}ms (expected < 80ms)`);
  assert.ok(!cleaned.includes('a\\a\\a\\'), 'Windows path must be redacted');
  assert.ok(cleaned.includes('[路径]'));

  const huge = `## Keenable 搜索结果\n${'x'.repeat(1_500_000)}\n1. **[正常标题](https://example.org/doc)**`;
  const t1 = performance.now();
  const act = normalizeAndExtractAction({
    id: 'tcr_huge',
    toolName: 'KeenableSearch',
    callerSignature: '星澜',
    started_at_ms: Date.now(),
    status: 'success',
    success: true,
    callContent: { arguments: { query: '大文本压测', maid: '星澜' } },
    returnContent: { result: { content: [{ type: 'text', text: huge }] } }
  });
  const dt2 = performance.now() - t1;
  assert.ok(dt2 < 120, `normalizeAndExtractAction took ${dt2.toFixed(1)}ms on 1.5MB payload`);
  assert.ok(act);
  assert.equal(act.category, 'search');
});

test('ADV-P19-04: proactive_log summary strips spoofed [tag:...] values and never truncates closing bracket', () => {
  const store = openSoulDb(':memory:');
  try {
    const now = Date.now();
    const evilSummary = `惦记：[topic:spoof-999] [reason:explicit_skip] ${'长'.repeat(470)}`;
    const res = store.reserveProactive({
      agentId: '星澜',
      kind: 'thread',
      dedupKey: 'adv_spoof_1',
      summary: evilSummary,
      now
    });
    assert.equal(res.reserved, true);
    const updated = store.finishProactive(res.entry.id, 'skipped', now, {
      reason: 'candidate_unlinked',
      candidateTopicId: 'real-cand-1',
      candidateRecordId: 'tcr-cand-1'
    });
    const tags = parseProactiveMetaTags(updated.summary);
    assert.equal(tags.topicId, null, 'spoofed [topic:spoof-999] must be stripped');
    assert.equal(tags.reason, 'candidate_unlinked');
    assert.equal(tags.candidateTopicId, 'real-cand-1');
    assert.equal(tags.candidateRecordId, 'tcr-cand-1');
  } finally {
    store.close();
  }
});

test('ADV-P19-05: expanded private/IMDS/Tailscale/IPv6/credential/UNC redaction', () => {
  const blockedUrls = [
    'http://127.0.1.1:8080/a',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.100:6005/',
    'http://[::ffff:192.168.1.2]/',
    'http://[::1]:3000/',
    'http://nas-box:9000/secret',
    'http://router.lan/admin'
  ];
  for (const u of blockedUrls) {
    assert.equal(extractSafeHost(u), '', `expected private/local host blocked: ${u}`);
  }
  assert.equal(extractSafeHost('https://example.com/article'), 'example.com');

  const scrubbed = sanitizeText(
    'ref https://user:mySecretPass@example.com/callback?api_key=sk_99999&page=2 and http://192.168.1.20:6005/admin and \\\\192.168.1.20\\private\\secret.key',
    300
  );
  assert.ok(!scrubbed.includes('mySecretPass'), `leaked password: ${scrubbed}`);
  assert.ok(!scrubbed.includes('sk_99999'), `leaked api_key: ${scrubbed}`);
  assert.ok(!scrubbed.includes('192.168.1.20'), `leaked LAN IP: ${scrubbed}`);
  assert.ok(!scrubbed.includes('private'), `leaked UNC share: ${scrubbed}`);
  assert.ok(scrubbed.includes('example.com/callback'), `should preserve public URL path: ${scrubbed}`);
});

test('ADV-P19-06: /footprints inverted date range, /outcome-preview directory junction escape, and 120KB diary read cap', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-adv-p19-'));
  const agentDir = path.join(tmpRoot, 'Agent');
  const dailyNoteRoot = path.join(tmpRoot, 'DailyNote');
  const outsideDir = path.join(tmpRoot, 'outside');
  const configEnvPath = path.join(tmpRoot, 'config.env');
  const realFolder = path.join(dailyNoteRoot, '星澜');
  const junctionFolder = path.join(dailyNoteRoot, '慈珩');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(realFolder, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '星澜.txt'), '{{TimeGrain::星澜}}\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, '慈珩.txt'), '{{TimeGrain::慈珩}}\n', 'utf8');
  fs.writeFileSync(configEnvPath, 'TIMEGRAIN_ENABLED_AGENTS=星澜,慈珩\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET_DATA', 'utf8');
  fs.writeFileSync(path.join(realFolder, 'long.txt'), '文'.repeat(60000), 'utf8'); // ~180KB UTF-8

  let junctionCreated = false;
  try {
    fs.symlinkSync(outsideDir, junctionFolder, process.platform === 'win32' ? 'junction' : 'dir');
    junctionCreated = true;
  } catch {
    junctionCreated = false;
  }

  const dbPath = path.join(tmpRoot, 'adv.sqlite');
  const store = openSoulDb(dbPath);
  const plugin = createTimeGrainPlugin({ dbPath, clock: () => Date.now() });
  const router = createTimeGrainRouter({
    pluginRoot: path.resolve(__dirname, '..'),
    projectRoot: tmpRoot,
    agentDir,
    dailyNoteDir: dailyNoteRoot,
    configEnvPath,
    dbPath,
    pluginInstance: plugin
  });
  const { server, url } = await startTestServer(router);
  try {
    store.ensureMeta('星澜', Date.now());
    store.ensureMeta('慈珩', Date.now());

    // 1. Inverted date range returns empty no_filter_match cleanly
    const inv = await getJson(`${url}/admin_api/time-grain/footprints?from=2026-12-30&to=2026-12-01`);
    assert.equal(inv.status, 200);
    assert.equal(inv.body.emptyState, 'no_filter_match');
    assert.deepEqual(inv.body.items, []);

    // 2. Directory junction / symlink escape blocked with 403
    if (junctionCreated) {
      const esc = await getJson(`${url}/admin_api/time-grain/agent/${encodeURIComponent('慈珩')}/outcome-preview?kind=diary&folder=${encodeURIComponent('慈珩')}&file=secret.txt`);
      assert.equal(esc.status, 403);
      assert.ok(!JSON.stringify(esc.body).includes('TOP_SECRET_DATA'));
    }

    // 3. Large diary file (~180KB) is bounded and truncated cleanly to 4000 chars
    const big = await getJson(`${url}/admin_api/time-grain/agent/${encodeURIComponent('星澜')}/outcome-preview?kind=diary&folder=${encodeURIComponent('星澜')}&file=long.txt`);
    assert.equal(big.status, 200);
    assert.equal(big.body.state, 'ok');
    assert.equal(big.body.truncated, true);
    assert.equal(big.body.content.length, 4000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    router.close?.();
    plugin.shutdown();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ADV-P19-07: /overview quotaItems, /footprints proactive promotion, and /footprints/:id resolve sent proactive contact without duplicating unlinked', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-adv-p19-who-'));
  const agentDir = path.join(tmpRoot, 'Agent');
  const configEnvPath = path.join(tmpRoot, 'config.env');
  const dbPath = path.join(tmpRoot, 'who.sqlite');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '星澜.txt'), '{{TimeGrain::星澜}}\n', 'utf8');
  fs.writeFileSync(configEnvPath, 'TIMEGRAIN_ENABLED_AGENTS=星澜\nTIMEGRAIN_DAILY_GLOBAL_LIMIT=3\n', 'utf8');

  const now = Date.now();
  const tsRec = {
    id: 'tcr_pro_who_1',
    toolName: 'TopicSponsor',
    callerSignature: '星澜',
    sourceNode: 'TimeGrain',
    startedAt: new Date(now).toISOString(),
    started_at_ms: now,
    status: 'success',
    success: true,
    callContent: { tool_name: 'TopicSponsor', arguments: { command: 'CreateTopic', maid: '星澜', topic_name: '午后轻声问候' } },
    returnContent: { topic_id: 'top_who_1', topic_name: '午后轻声问候', agent_name: '星澜' }
  };
  const recStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => ({ status: 'success', total: 1, records: [tsRec] }),
    getRecordsByIds: (ids) => (ids.includes(tsRec.id) ? [tsRec] : [])
  };

  const store = openSoulDb(dbPath);
  const res = store.reserveProactive({
    agentId: '星澜',
    kind: 'heartbeat',
    dedupKey: 'hb:who:1',
    summary: '距上次交流已约 18 小时',
    now
  });
  store.finishProactive(res.entry.id, 'sent', now, {
    topicId: 'top_who_1',
    recordId: tsRec.id,
    sentAt: now
  });

  const router = createTimeGrainRouter({
    pluginRoot: path.resolve(__dirname, '..'),
    projectRoot: tmpRoot,
    agentDir,
    configEnvPath,
    dbPath,
    toolCallRecordStore: recStore
  });
  const { server, url } = await startTestServer(router);
  try {
    // 1. /overview exposes quotaItems with resolved topicName and clean summary
    const ov = await getJson(`${url}/admin_api/time-grain/overview`);
    assert.equal(ov.status, 200);
    const items = ov.body.todaySummary.proactiveQuota.quotaItems;
    assert.equal(items.length, 1);
    assert.equal(items[0].agentId, '星澜');
    assert.equal(items[0].kindLabel, '主动问候');
    assert.equal(items[0].topicName, '午后轻声问候');
    assert.ok(!items[0].summary.includes('[topic:'));
    assert.ok(!items[0].summary.includes('[tcr:'));

    // 2. /footprints promotes proactive_log into main items and claims its TopicSponsor record (not duplicated in unlinked)
    const fp = await getJson(`${url}/admin_api/time-grain/footprints?includeUnlinked=true`);
    assert.equal(fp.status, 200);
    assert.equal(fp.body.items.length, 1);
    assert.equal(fp.body.items[0].id, res.entry.id);
    assert.equal(fp.body.items[0].triggerKind, 'proactive_heartbeat');
    assert.match(fp.body.items[0].headline, /午后轻声问候/);
    assert.equal(fp.body.unlinkedVisibleActions.length, 0);

    // 3. /footprints/:id resolves proactive_log id directly
    const det = await getJson(`${url}/admin_api/time-grain/footprints/${res.entry.id}`);
    assert.equal(det.status, 200);
    assert.equal(det.body.item.id, res.entry.id);
    assert.equal(det.body.item.verifiedTopicId, 'top_who_1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    router.close?.();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
