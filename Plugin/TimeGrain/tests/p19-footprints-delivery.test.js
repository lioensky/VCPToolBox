'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const { openSoulDb, SCHEMA_VERSION, parseProactiveMetaTags } = require('../store/db');
const { HOUR_MS } = require('../core/affect');
const { createTimeGrainPlugin } = require('../index');
const { createLeisureEngine } = require('../services/leisure');
const {
  verifyCreateTopicRecord,
  inspectControlMarker,
  unwrapToolCallArgs
} = require('../services/proactive-delivery');
const {
  normalizeAndExtractAction,
  correlateExperienceChain,
  buildExperienceHeadline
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

test('P19-B19.0a (A81-A82): nested arguments contract, JSON strings, flat legacy, conflict rejection, strict status & no production legacyMock', () => {
  const day = new Date(2026, 11, 29, 10, 0, 0).getTime();

  // Host nested arguments (object & JSON string)
  const nestedObj = {
    id: 'tcr_nested_1',
    toolName: 'TopicSponsor',
    callerSignature: '星澜',
    sourceNode: 'post',
    startedAt: new Date(day).toISOString(),
    status: 'success',
    success: true,
    callContent: {
      tool_name: 'TopicSponsor',
      arguments: { command: 'CreateTopic', maid: '星澜', topic_name: '晨间问候' }
    },
    returnContent: { topic_id: 'top_001', topic_name: '晨间问候', agent_name: '星澜' }
  };
  const r1 = verifyCreateTopicRecord(nestedObj, '星澜');
  assert.equal(r1.verified, true);
  assert.equal(r1.topicId, 'top_001');
  assert.equal(r1.nestedArgs, true);

  const nestedJsonStr = {
    ...nestedObj,
    id: 'tcr_nested_2',
    callContent: JSON.stringify(nestedObj.callContent),
    returnContent: JSON.stringify({ result: JSON.stringify({ topic_id: 'top_002', agent_name: '星澜' }) })
  };
  // Inner double-encoded result is unwrapped safely on outer .result
  const r2 = verifyCreateTopicRecord({
    ...nestedJsonStr,
    returnContent: JSON.stringify({ result: { topic_id: 'top_002', agent_name: '星澜' } })
  }, '星澜');
  assert.equal(r2.verified, true);
  assert.equal(r2.topicId, 'top_002');

  // Legacy flat payload compatibility
  const flatRec = {
    id: 'tcr_flat_1',
    toolName: 'TopicSponsor',
    callerSignature: '星澜',
    status: 'success',
    success: true,
    callContent: { command: 'CreateTopic', maid: '星澜', topic_name: '旧格式' },
    returnContent: { topic_id: 'top_flat', agent_name: '星澜' }
  };
  assert.equal(verifyCreateTopicRecord(flatRec, '星澜').verified, true);

  // Conflict between top-level and nested arguments rejected
  const conflictRec = {
    ...nestedObj,
    callContent: {
      command: 'ListRecentTopics',
      arguments: { command: 'CreateTopic', maid: '星澜' }
    }
  };
  assert.equal(unwrapToolCallArgs(conflictRec.callContent).reason, 'payload_field_conflict');
  assert.equal(verifyCreateTopicRecord(conflictRec, '星澜').reason, 'payload_field_conflict');

  // Similar caller name / identity conflict / running / failed / missing topic_id / payload-less mock rejected
  assert.equal(verifyCreateTopicRecord(nestedObj, '小星澜').verified, false);
  assert.equal(verifyCreateTopicRecord({ ...nestedObj, callerSignature: '小星澜' }, '星澜').verified, false);
  assert.equal(verifyCreateTopicRecord({ ...nestedObj, status: 'running', success: false }, '星澜').verified, false);
  assert.equal(verifyCreateTopicRecord({ ...nestedObj, status: 'running', success: undefined }, '星澜').reason, 'record_not_succeeded');
  assert.equal(verifyCreateTopicRecord({ ...nestedObj, returnContent: { topic_name: '缺ID' } }, '星澜').reason, 'missing_topic_id');
  assert.equal(verifyCreateTopicRecord({ id: 'tcr_mock', toolName: 'TopicSponsor', callerSignature: '星澜', success: true, status: 'success' }, '星澜').verified, false);
  assert.equal(verifyCreateTopicRecord({ id: 'tcr_mock', toolName: 'TopicSponsor', callerSignature: '星澜', success: true, status: 'success' }, '星澜').reason, 'missing_payload');
});

test('P19-B19.0a (A83-A86): QuietSkip priority, concurrent share single-flight, unlinked candidate isolation, idempotent sent_at & control marker quoting', async () => {
  let now = new Date(2026, 11, 29, 10, 0, 0).getTime();
  let createCalls = 0;
  let hostRecords = [];
  let recordStoreEnabled = true;
  let throwQueryError = false;
  let nextReply = '';

  const recStore = {
    getStatus: () => ({ enabled: recordStoreEnabled }),
    queryRecords: () => {
      if (throwQueryError) throw new Error('sqlite busy');
      return { status: 'success', records: hostRecords, total: hostRecords.length };
    }
  };

  let pluginRef = null;
  const fakePm = {
    getServiceModule(name) {
      if (name !== 'AgentAssistant') return null;
      return {
        async processToolCall({ agent_name }) {
          if (nextReply === 'CONCURRENT_SHARE_WITH_SKIP') {
            // Simulate Promise.all concurrent share calls inside one wakeup + trailing [[QuietSkip]]
            const [a, b] = await Promise.all([
              pluginRef.processToolCall({ command: 'share', title: '并发分享', message: '你好呀' }, { agentName: agent_name }),
              pluginRef.processToolCall({ command: 'share', title: '并发分享', message: '你好呀' }, { agentName: agent_name })
            ]);
            assert.equal([a.status, b.status].filter((s) => s === 'success').length, 1);
            assert.equal([a.status, b.status].filter((s) => s === 'error').length, 1);
            return {
              status: 'success',
              result: '已处理完啦 [[QuietSkip]] <<<[CREATE_TOPIC]>>>{"topic_name":"不要重复发","initial_message":"重复正文"}<<<[END_CREATE_TOPIC]>>>'
            };
          }
          if (nextReply === 'ADVANCE_72S_UNLINKED') {
            now += 72000;
            return { status: 'success', result: '早上好，刚刚看了下情况' };
          }
          if (nextReply === 'ADVANCE_72S_DIRECT') {
            now += 72000;
            return { status: 'success', result: '已建好新话题', toolCallRecordIds: ['tcr_direct_72s'] };
          }
          return { status: 'success', result: nextReply };
        }
      };
    },
    async processToolCall(toolName, args) {
      assert.equal(toolName, 'TopicSponsor');
      createCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        status: 'success',
        topic_id: `top_sf_${createCalls}`,
        topic_name: args.topic_name,
        agent_name: args.maid,
        tool_call_record_id: `tcr_sf_${createCalls}`
      };
    }
  };

  const plugin = createTimeGrainPlugin({ dbPath: ':memory:', clock: () => now, rng: () => 0.99, toolCallRecordStore: recStore });
  pluginRef = plugin;
  await plugin.initialize({
    TIMEGRAIN_ENABLED_AGENTS: '星澜,墨川',
    TIMEGRAIN_PROACTIVE_ENABLED: 'true',
    TIMEGRAIN_DAILY_GLOBAL_LIMIT: '5',
    TIMEGRAIN_PROACTIVE_MAX_PER_TICK: '2',
    TIMEGRAIN_AGENT_COOLDOWN_HOURS: '0',
    TIMEGRAIN_QUIET_START: '23:00',
    TIMEGRAIN_QUIET_END: '08:30'
  }, { pluginManager: fakePm });

  try {
    const store = plugin.getStore();
    // 1. A83: Concurrent share + QuietSkip + CREATE_TOPIC block => sent ONCE, zero double-send, zero double-tag
    store.ensureMeta('星澜', now - 24 * HOUR_MS);
    store.db.prepare('UPDATE agent_meta SET last_user_at = ? WHERE agent_id = ?').run(now - 24 * HOUR_MS, '星澜');
    nextReply = 'CONCURRENT_SHARE_WITH_SKIP';
    const tick1 = await plugin.getScheduler().evaluateTick(now);
    assert.equal(tick1.actions[0].status, 'sent');
    assert.equal(createCalls, 1);
    assert.equal(store.countGlobalProactiveToday(now), 1);

    // 2. A84: Window-only CreateTopic (+72s after heartbeat, no direct binding) => candidate_unlinked (not blind sent)
    const t2 = now + 1000;
    now = t2;
    store.ensureMeta('墨川', t2 - 24 * HOUR_MS);
    store.db.prepare('UPDATE agent_meta SET last_user_at = ? WHERE agent_id = ?').run(t2 - 24 * HOUR_MS, '墨川');
    const prevLastProactive = t2 - 3 * 24 * HOUR_MS;
    store.db.prepare('UPDATE agent_meta SET last_proactive_at = ? WHERE agent_id = ?').run(prevLastProactive, '墨川');
    hostRecords = [{
      id: 'tcr_cand_72s',
      toolName: 'TopicSponsor',
      callerSignature: '墨川',
      sourceNode: 'post',
      startedAt: new Date(t2 + 72000).toISOString(),
      started_at_ms: t2 + 72000,
      status: 'success',
      success: true,
      callContent: { tool_name: 'TopicSponsor', arguments: { command: 'CreateTopic', maid: '墨川', topic_name: '独立任务建的话题' } },
      returnContent: { topic_id: 'top_cand_99', topic_name: '独立任务建的话题', agent_name: '墨川' }
    }];
    nextReply = 'ADVANCE_72S_UNLINKED';
    const tick2 = await plugin.getScheduler().evaluateTick(t2);
    assert.equal(tick2.actions[0].status, 'skipped');
    assert.equal(tick2.actions[0].reason, 'candidate_unlinked');
    assert.equal(tick2.actions[0].candidateTopicId, 'top_cand_99');
    assert.equal(store.getMeta('墨川').last_proactive_at, prevLastProactive, 'unlinked candidate must NOT advance last_proactive_at');

    // A84 control: Same +72s window WITH explicit direct binding => verified sent & advances last_proactive_at
    const t2Direct = now + 1000;
    now = t2Direct;
    store.openThread({ agentId: '墨川', title: '直连凭据对照', followUpAfterHours: 0, now: t2Direct - HOUR_MS });
    hostRecords = [{
      id: 'tcr_direct_72s',
      toolName: 'TopicSponsor',
      callerSignature: '墨川',
      sourceNode: 'post',
      startedAt: new Date(t2Direct + 72000).toISOString(),
      started_at_ms: t2Direct + 72000,
      status: 'success',
      success: true,
      callContent: { tool_name: 'TopicSponsor', arguments: { command: 'CreateTopic', maid: '墨川', topic_name: '直连新话题' } },
      returnContent: { topic_id: 'top_direct_72', topic_name: '直连新话题', agent_name: '墨川' }
    }];
    nextReply = 'ADVANCE_72S_DIRECT';
    const tick2Direct = await plugin.getScheduler().evaluateTick(t2Direct);
    assert.equal(tick2Direct.actions[0].status, 'sent');
    assert.equal(tick2Direct.actions[0].topicId, 'top_direct_72');
    assert.equal(tick2Direct.actions[0].reason, 'verified_direct_record');
    assert.equal(store.getMeta('墨川').last_proactive_at, t2Direct + 72000);

    // 3. A85: Idempotent finishProactive never duplicates tags and older sentAt never regresses last_proactive_at
    const newest = now + 50000;
    const oldTs = now - 5 * 24 * HOUR_MS;
    const resP = store.reserveProactive({ agentId: '墨川', kind: 'echo', dedupKey: 'echo:test:idem', summary: '测试幂等', now: newest });
    const row1 = store.finishProactive(resP.entry.id, 'sent', newest, { topicId: 'top_idem_1', sentAt: newest, reason: 'verified_direct_record' });
    const row2 = store.finishProactive(resP.entry.id, 'sent', newest + 5000, { topicId: 'top_idem_1', sentAt: oldTs, reason: 'verified_direct_record' });
    assert.equal(row1.summary, row2.summary);
    assert.equal((row2.summary.match(/\[topic:top_idem_1\]/g) || []).length, 1);
    assert.equal(store.getMeta('墨川').last_proactive_at, newest);
    assert.equal(parseProactiveMetaTags(row2.summary).topicId, 'top_idem_1');

    // 4. A86: Quoted [[QuietSkip]] marker vs explicit vs disabled vs query error
    assert.equal(inspectControlMarker('刚才提到 `[[QuietSkip]]` 只是举例', 'QuietSkip').explicit, false);
    assert.equal(inspectControlMarker('刚才提到 `[[QuietSkip]]` 只是举例', 'QuietSkip').quotedOnly, true);
    assert.equal(inspectControlMarker('好，先不打扰啦 [[QuietSkip]]', 'QuietSkip').explicit, true);
    const tDisabled = now + 60000;
    now = tDisabled;
    recordStoreEnabled = false;
    hostRecords = [];
    store.openThread({ agentId: '墨川', title: '记录源关闭测试', followUpAfterHours: 0, now: tDisabled - HOUR_MS });
    nextReply = '没有建话题';
    const tickDisabled = await plugin.getScheduler().evaluateTick(tDisabled);
    assert.equal(tickDisabled.actions[0].reason, 'record_store_disabled');

    const tErr = now + 60000;
    now = tErr;
    recordStoreEnabled = true;
    throwQueryError = true;
    store.openThread({ agentId: '星澜', title: '查询异常测试', followUpAfterHours: 0, now: tErr - HOUR_MS });
    const tickErr = await plugin.getScheduler().evaluateTick(tErr);
    assert.equal(tickErr.actions[0].reason, 'record_query_error');
  } finally {
    await plugin.shutdown();
  }
});

test('P19-B19.1-19.2 (A66-A72, A87, A91-A96): full search->fetch->knowledge diary chain, unlinked diary, rest_after_activity, music & duplicate recordId', async () => {
  const now = new Date(2026, 11, 29, 14, 0, 0).getTime();
  const store = openSoulDb(':memory:', { clock: () => now });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-p19-chain-'));
  const dnDir = path.join(tmpDir, 'dn');
  fs.mkdirSync(path.join(dnDir, '星澜'), { recursive: true });
  let mockRecords = [];
  let replyText = '完成了一轮探索';

  const recStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => ({ status: 'success', records: mockRecords, total: mockRecords.length })
  };

  const engine = createLeisureEngine({
    store,
    toolCallRecordStore: recStore,
    dailyNoteRoot: dnDir,
    clock: () => now,
    availableToolsOverride: ['KeenableSearch', 'UrlFetch', 'DailyNote', 'SuperDice', 'TarotDivination', 'MusicController'],
    dispatcher: async () => ({ status: 'success', result: replyText }),
    config: { enabled: true, floorEnabled: true, maxDailyGlobal: 5, shareEnabled: false }
  });

  try {
    assert.equal(SCHEMA_VERSION, 4);

    // 1. A67 + A68 + A87: 2x VAbility + SuperDice + TarotDivination then [[LeisureRest]] (duplicate recordId deduped)
    const diceRec = {
      id: 'tcr_dice_1',
      toolName: 'SuperDice',
      callerSignature: '璃音',
      started_at_ms: now - 800,
      status: 'success',
      success: true,
      callContent: { tool_name: 'SuperDice', arguments: { command: 'roll', maid: '璃音', notation: '2d6+1d20', theme: 'gemstone' } },
      returnContent: { status: 'success' }
    };
    mockRecords = [
      { id: 'tcr_va_1', toolName: 'VAbility', callerSignature: '璃音', started_at_ms: now - 1000, status: 'success', success: true, callContent: { arguments: { get: 'V命运占卜', maid: '璃音' } } },
      { id: 'tcr_va_2', toolName: 'VAbility', callerSignature: '璃音', started_at_ms: now - 900, status: 'success', success: true, callContent: { arguments: { get: '文坊权限', maid: '璃音' } } },
      diceRec,
      diceRec, // duplicate input MUST NOT double-count
      { id: 'tcr_tarot_1', toolName: 'TarotDivination', callerSignature: '璃音', started_at_ms: now - 700, status: 'success', success: true, callContent: { arguments: { command: 'draw_three_card_spread', maid: '璃音', origin: '星' } }, returnContent: { secret: '私密牌意不得展示' } }
    ];
    replyText = '玩了一局 [[LeisureRest]]';
    const rEnt = await engine.runAgentLeisure('璃音', { triggerKind: 'manual', force: true, now });
    assert.equal(rEnt.status, 'rest');
    assert.equal(rEnt.evidence.settlementReason, 'rest_after_activity');
    assert.equal(rEnt.evidence.actions.length, 4, 'must keep 2 VAbility + 1 SuperDice + 1 TarotDivination');
    assert.equal(rEnt.evidence.actions.filter((a) => a.tool === 'VAbility').length, 2);
    assert.match(rEnt.evidence.headline, /超级骰子/);
    assert.match(rEnt.evidence.headline, /塔罗占卜/);
    assert.match(rEnt.evidence.headline, /随后休息/);
    assert.ok(!JSON.stringify(rEnt.evidence).includes('私密牌意不得展示'));

    // 2. A69: MusicController play (success vs failure vs missing song) & lyrics
    const mPlayOk = normalizeAndExtractAction({ id: 'm1', toolName: 'MusicController', callerSignature: '星澜', started_at_ms: now, status: 'success', success: true, callContent: { arguments: { command: 'playSong', songname: '星河夜航', maid: '星澜' } } });
    const mPlayFail = normalizeAndExtractAction({ id: 'm2', toolName: 'MusicController', callerSignature: '星澜', started_at_ms: now, status: 'failure', success: false, callContent: { arguments: { command: 'playSong', songname: '星河夜航', maid: '星澜' } } });
    const mMissing = normalizeAndExtractAction({ id: 'm3', toolName: 'MusicController', callerSignature: '星澜', started_at_ms: now, status: 'success', success: true, callContent: { arguments: { command: 'playSong', maid: '星澜' } } });
    const mLyrics = normalizeAndExtractAction({ id: 'm4', toolName: 'MusicController', callerSignature: '星澜', started_at_ms: now, status: 'success', success: true, callContent: { arguments: { command: 'getCurrentLyrics', maid: '星澜' } } });
    assert.match(mPlayOk.summary, /播放音乐《星河夜航》/);
    assert.match(mPlayFail.summary, /尝试播放音乐《星河夜航》（失败）/);
    assert.match(mMissing.summary, /缺少曲目信息/);
    assert.match(mLyrics.summary, /歌词/);

    // 3. A91-A95: Search (8 candidates) -> UrlFetch (only 2) -> Knowledge diary (content_referenced) + unrelated diary (same_run_unlinked)
    const eightItemsMd = [
      '## Keenable 搜索结果',
      '',
      '**查询**: 宋代曜变天目釉色',
      '',
      ...Array.from({ length: 8 }, (_, i) => `${i + 1}. **[曜变天目研究 ${i + 1}](https://museum.example.org/item/${i + 1})**\n   摘要`)
    ].join('\n');
    const searchChainActs = [
      normalizeAndExtractAction({
        id: 's_1',
        toolName: 'KeenableSearch',
        callerSignature: '星澜',
        started_at_ms: now - 5000,
        status: 'success',
        success: true,
        callContent: { arguments: { query: '宋代曜变天目釉色', maid: '星澜' } },
        returnContent: { result: { content: [{ type: 'text', text: eightItemsMd }] } }
      }),
      normalizeAndExtractAction({
        id: 'f_1',
        toolName: 'UrlFetch',
        callerSignature: '星澜',
        started_at_ms: now - 4000,
        status: 'success',
        success: true,
        callContent: { arguments: { url: 'https://museum.example.org/item/1', mode: 'text', maid: '星澜' } },
        returnContent: { details: { pageTitle: '曜变天目斑纹形成机理', originalUrl: 'https://museum.example.org/item/1' } }
      }),
      normalizeAndExtractAction({
        id: 'f_2',
        toolName: 'UrlFetch',
        callerSignature: '星澜',
        started_at_ms: now - 3500,
        status: 'success',
        success: true,
        callContent: { arguments: { url: 'https://museum.example.org/item/2', mode: 'text', maid: '星澜' } },
        returnContent: { content: [{ type: 'text', text: '- 标题: 建窑铁系釉结晶观察\n正文' }] }
      }),
      normalizeAndExtractAction({
        id: 'dn_1',
        toolName: 'DailyNote',
        callerSignature: '星澜',
        started_at_ms: now - 2000,
        status: 'success',
        success: true,
        callContent: { arguments: { command: 'create', folder: '星澜的知识', maid: '星澜', fileName: '曜变天目笔记' } },
        returnContent: { result: { folder: '星澜的知识', fileName: '2026-12-29-14_00_00-曜变天目笔记.txt', indexStatus: 'queued', targetFile: 'G:\\secret\\private\\x.txt' } }
      }),
      normalizeAndExtractAction({
        id: 'dn_2',
        toolName: 'DailyNote',
        callerSignature: '星澜',
        started_at_ms: now - 1500,
        status: 'success',
        success: true,
        callContent: { arguments: { command: 'create', folder: '星澜', maid: '星澜', fileName: '今晚想吃萝卜炖牛腩' } },
        returnContent: { result: { folder: '星澜', fileName: '2026-12-29-14_01_00-今晚想吃萝卜炖牛腩.txt', indexStatus: 'queued' } }
      }),
      normalizeAndExtractAction({
        id: 'fm_1',
        toolName: 'VCPForum',
        callerSignature: '星澜',
        started_at_ms: now - 1000,
        status: 'success',
        success: true,
        callContent: { arguments: { command: 'ReplyToPost', maid: '星澜', post_uid: 'post_abc_123', content: '回复' } },
        returnContent: { success: true, result: '回复成功！已成功添加到帖子 post_abc_123 的 #7 楼。' }
      })
    ];
    const chain = correlateExperienceChain({ actions: searchChainActs, agentId: '星澜' });
    assert.equal(chain.searchResultCandidateCount, 8);
    assert.equal(chain.fetchedCount, 2, 'must distinguish 8 search candidates from 2 actually fetched pages');
    const relNote = chain.outcomes.find((o) => o.folder === '星澜的知识');
    const unrelatedNote = chain.outcomes.find((o) => o.folder === '星澜');
    const forumReply = chain.outcomes.find((o) => o.kind === 'forum');
    assert.equal(relNote.notebookKind, 'personal_knowledge');
    assert.equal(relNote.indexStatus, 'queued');
    assert.equal(relNote.relation, 'content_referenced');
    assert.ok(!JSON.stringify(relNote).includes('G:\\secret'), 'must strip absolute targetFile');
    assert.equal(unrelatedNote.relation, 'same_run_unlinked', 'unrelated diary must NOT be falsely linked to search');
    assert.equal(forumReply.floor, 7);
    const headline = buildExperienceHeadline({ chain, settlementReason: 'completed' });
    assert.match(headline, /宋代曜变天目釉色/);
    assert.match(headline, /获取 2 份外部资料/);
    assert.match(headline, /新建日记 2 篇/);

    // 4. A87: Explicit rest vs no detected activity (no marker)
    mockRecords = [];
    replyText = '[[LeisureRest]]';
    const rPureRest = await engine.runAgentLeisure('星澜', { triggerKind: 'manual', force: true, now: now + 1000 });
    assert.equal(rPureRest.evidence.settlementReason, 'explicit_rest');

    replyText = '今天没做什么';
    const rNoAct = await engine.runAgentLeisure('星澜', { triggerKind: 'manual', force: true, now: now + 2000 });
    assert.equal(rNoAct.evidence.settlementReason, 'no_detected_activity');
  } finally {
    engine.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P19-B19.3-19.4 (A66, A74-A77, A88, A97): admin overview summary, global search/pagination, privacy redaction & outcome-preview security', async () => {
  const now = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-p19-admin-'));
  const agentDir = path.join(tmpDir, 'Agent');
  const dnDir = path.join(tmpDir, 'dailynote');
  const worksDir = path.join(tmpDir, 'works');
  const configEnvPath = path.join(tmpDir, 'config.env');
  const dbPath = path.join(tmpDir, 'test.sqlite');

  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(dnDir, '星澜的知识'), { recursive: true });
  fs.mkdirSync(path.join(dnDir, '公共的知识'), { recursive: true });
  fs.mkdirSync(worksDir, { recursive: true });
  for (const name of ['星澜', '墨川', '璃音', '青禾', '南溪']) {
    fs.writeFileSync(path.join(agentDir, `${name}.txt`), `{{TimeGrain::${name}}}\n`, 'utf8');
  }
  fs.writeFileSync(path.join(dnDir, '星澜的知识', '2026-12-29-14_00_00-曜变笔记.txt'), '[2026-12-29] - 星澜\n釉色记录正文', 'utf8');
  fs.writeFileSync(path.join(dnDir, '公共的知识', '2026-12-29-14_00_00-他人笔记.txt'), '[2026-12-29] - 墨川\n这是墨川的共享稿', 'utf8');
  fs.writeFileSync(configEnvPath, 'TIMEGRAIN_ENABLED_AGENTS=星澜,墨川,璃音,青禾,南溪\nTIMEGRAIN_DAILY_GLOBAL_LIMIT=3\nTIMEGRAIN_LEISURE_DAILY_GLOBAL_LIMIT=4\n', 'utf8');

  let hostQueryCalls = 0;
  const hostRecords = [
    {
      id: 'tcr_dice_unlinked',
      toolName: 'SuperDice',
      callerSignature: '璃音',
      started_at_ms: now - 300000,
      status: 'success',
      success: true,
      callContent: { arguments: { command: 'roll', maid: '璃音', notation: '1d20', token: 'Bearer super-secret-jwt-token-1234' } },
      returnContent: { ok: true }
    },
    {
      id: 'tcr_secret_search',
      toolName: 'KeenableSearch',
      callerSignature: '星澜',
      started_at_ms: now - 400000,
      status: 'success',
      success: true,
      callContent: { arguments: { query: 'api_key=sk-1234567890abcdef', maid: '星澜' } },
      returnContent: { result: { content: [{ type: 'text', text: '## Keenable 搜索结果\n\n未找到相关结果。' }] } }
    }
  ];
  const recStore = {
    getStatus: () => ({ enabled: true }),
    queryRecords: () => {
      hostQueryCalls += 1;
      return { status: 'success', records: hostRecords, total: hostRecords.length };
    },
    getRecordsByIds: (ids) => hostRecords.filter((r) => ids.includes(r.id))
  };

  const store = openSoulDb(dbPath, { clock: () => now, allowedArtifactRoots: [worksDir] });
  // A88: 5 skipped heartbeats (1 candidate_unlinked) + 4 floor leisure + 1 autonomous => 0/3 proactive & 4/4 leisure
  for (let i = 0; i < 5; i += 1) {
    const res = store.reserveProactive({ agentId: '墨川', kind: 'heartbeat', dedupKey: `hb:test:${i}`, summary: `心跳 ${i}`, now: now - (i + 1) * 10000 });
    store.finishProactive(res.entry.id, 'skipped', now - i * 1000, i === 0
      ? { reason: 'candidate_unlinked', candidateTopicId: 'top_m_cand', candidateRecordId: 'tcr_m_cand' }
      : { reason: 'explicit_skip' });
  }
  store.recordLeisureRun({ agentId: '星澜', triggerKind: 'floor', mode: 'explore', summary: 'floor 1', status: 'explored', now: now - 1000 });
  store.recordLeisureRun({ agentId: '墨川', triggerKind: 'floor', mode: 'explore', summary: 'floor 2', status: 'explored', now: now - 2000 });
  store.recordLeisureRun({ agentId: '青禾', triggerKind: 'floor', mode: 'rest', summary: '休息', evidence: { explicitRest: true }, status: 'rest', now: now - 3000 });
  store.recordLeisureRun({ agentId: '南溪', triggerKind: 'floor', mode: 'rest', summary: '无标记', status: 'rest', now: now - 4000 });
  store.recordLeisureRun({ agentId: '星澜', triggerKind: 'autonomous', mode: 'explore', summary: '自主一条', status: 'explored', now: now - 5000 });

  // A74: Seed 30 more same-timestamp legacy logs to verify global pagination beyond 20/agent & stable tie-break
  for (let i = 0; i < 30; i += 1) {
    store.recordLeisureRun({ agentId: '星澜', triggerKind: 'manual', mode: 'explore', summary: `历史条目 ${i}`, status: 'explored', now: now - 86400000 });
  }

  // A97: Active & withdrawn works
  const wActive = store.addWork({ agentId: '星澜', title: '可预览稿', contentText: '这是安全正文', stage: 'completed', originKind: 'original', now });
  const wWithdrawn = store.addWork({ agentId: '星澜', title: '已撤回稿', contentText: '撤回后不可见', stage: 'completed', originKind: 'original', now });
  store.withdrawWork('星澜', wWithdrawn.id, now);

  const router = createTimeGrainRouter({
    pluginRoot: path.resolve(__dirname, '..'),
    projectRoot: tmpDir,
    agentDir,
    dailyNoteDir: dnDir,
    worksDir,
    configEnvPath,
    dbPath,
    toolCallRecordStore: recStore
  });
  const { server, url } = await startTestServer(router);

  try {
    // 1. A88 overview summary
    const ov = await getJson(`${url}/admin_api/time-grain/overview`);
    assert.equal(ov.status, 200);
    assert.equal(ov.body.todaySummary.proactiveQuota.used, 0);
    assert.equal(ov.body.todaySummary.proactiveQuota.max, 3);
    assert.equal(ov.body.todaySummary.proactiveQuota.scheduledCount, 5);
    assert.equal(ov.body.todaySummary.proactiveQuota.candidateUnlinkedCount, 1);
    assert.equal(ov.body.todaySummary.proactiveQuota.unlinkedCandidates[0].candidateTopicId, 'top_m_cand');
    assert.equal(ov.body.todaySummary.leisureQuota.used, 4);
    assert.equal(ov.body.todaySummary.leisureQuota.max, 4);
    assert.equal(ov.body.todaySummary.leisureQuota.autonomousRecordCount, 1);

    // 2. A66 + A76 + A77: Reverse lookup "超级骰子" locates 璃音 without knowing agent name; single bounded host query; secrets redacted
    hostQueryCalls = 0;
    const fpDice = await getJson(`${url}/admin_api/time-grain/footprints?q=${encodeURIComponent('超级骰子')}&includeUnlinked=true`);
    assert.equal(fpDice.status, 200);
    assert.equal(hostQueryCalls, 1, 'must perform at most ONE bounded host query per footprints call');
    assert.equal(fpDice.body.unlinkedVisibleActions.length, 1);
    assert.equal(fpDice.body.unlinkedVisibleActions[0].actorId, '璃音');
    assert.ok(!JSON.stringify(fpDice.body).includes('super-secret-jwt-token'), 'must redact tokens');

    // Sensitive search query sanitized
    const fpSens = await getJson(`${url}/admin_api/time-grain/footprints?q=${encodeURIComponent('sk-123456')}&includeUnlinked=true`);
    assert.ok(!JSON.stringify(fpSens.body).includes('sk-1234567890abcdef'));

    // 3. A74: Stable pagination across >20 rows with identical timestamps (no duplicates / missing IDs)
    const p1 = await getJson(`${url}/admin_api/time-grain/footprints?agent=${encodeURIComponent('星澜')}&limit=15&offset=0`);
    const p2 = await getJson(`${url}/admin_api/time-grain/footprints?agent=${encodeURIComponent('星澜')}&limit=15&offset=15`);
    const p3 = await getJson(`${url}/admin_api/time-grain/footprints?agent=${encodeURIComponent('星澜')}&limit=15&offset=30`);
    assert.equal(p1.body.total, 32);
    const ids = [...p1.body.items, ...p2.body.items, ...p3.body.items].map((x) => x.id);
    assert.equal(new Set(ids).size, 32);

    // 4. A97: outcome-preview security checks
    const okDiary = await getJson(`${url}/admin_api/time-grain/agent/${encodeURIComponent('星澜')}/outcome-preview?kind=diary&folder=${encodeURIComponent('星澜的知识')}&file=${encodeURIComponent('2026-12-29-14_00_00-曜变笔记.txt')}`);
    assert.equal(okDiary.body.state, 'ok');
    assert.match(okDiary.body.content, /釉色记录正文/);

    const crossDiary = await getJson(`${url}/admin_api/time-grain/agent/${encodeURIComponent('星澜')}/outcome-preview?kind=diary&folder=${encodeURIComponent('公共的知识')}&file=${encodeURIComponent('2026-12-29-14_00_00-他人笔记.txt')}`);
    assert.equal(crossDiary.status, 403);

    const traversal = await getJson(`${url}/admin_api/time-grain/agent/${encodeURIComponent('星澜')}/outcome-preview?kind=diary&folder=${encodeURIComponent('../Agent')}&file=${encodeURIComponent('星澜.txt')}`);
    assert.equal(traversal.status, 400);

    const wOkRes = await getJson(`${url}/admin_api/time-grain/agent/${encodeURIComponent('星澜')}/outcome-preview?kind=work&id=${wActive.id}`);
    assert.equal(wOkRes.body.state, 'ok');
    const wWithRes = await getJson(`${url}/admin_api/time-grain/agent/${encodeURIComponent('星澜')}/outcome-preview?kind=work&id=${wWithdrawn.id}`);
    assert.equal(wWithRes.body.state, 'withdrawn');
    assert.ok(!wWithRes.body.content);
  } finally {
    await new Promise((r) => server.close(r));
    router.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
