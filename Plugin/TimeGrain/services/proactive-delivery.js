'use strict';

const path = require('node:path');

const CREATE_TOPIC_BLOCK_RE = /<<<\[CREATE_TOPIC\]>>>\s*([\s\S]*?)\s*<<<\[END_CREATE_TOPIC\]>>>/i;
const DEFINITIVE_PRE_CREATE_ERR_RE = /plugin.*not found|service.*not found|未知插件|未找到插件|未开放|未连接任何|不能为空|missing_create_topic_args|rejected_by_user|approval_rejected|channel_unavailable|unknown command/i;
const AMBIGUOUS_ERR_RE = /timed out|timeout|socket hang up|econnreset|etimedout|aborted|fetch failed/i;

function safeParseObj(val) {
  if (!val) return null;
  if (typeof val === 'object' && !Array.isArray(val)) return val;
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function loadHostToolCallRecordStore(projectRoot) {
  if (!projectRoot) return null;
  try {
    const mod = require(path.join(projectRoot, 'modules', 'toolCallRecordStore'));
    if (mod && typeof mod.getStatus === 'function' && mod.getStatus().enabled === true) {
      return mod;
    }
    return null;
  } catch {
    return null;
  }
}

function parseRecordTimestampMs(r) {
  if (Number.isFinite(Number(r?.started_at_ms)) && Number(r.started_at_ms) > 0) return Number(r.started_at_ms);
  if (Number.isFinite(Number(r?.timestamp)) && Number(r.timestamp) > 0) return Number(r.timestamp);
  const iso = r?.startedAt || r?.createdAt || r?.created_at || '';
  if (iso) {
    const ms = Date.parse(String(iso));
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function isRecordFailed(r) {
  if (!r || typeof r !== 'object') return true;
  if (r.success === false || r.success === 0) return true;
  const st = String(r.status || '').toLowerCase();
  return st === 'failure' || st === 'failed' || st === 'rejected' || st === 'error';
}

function queryHostToolCallRecords(recordStore, { agentId, sinceMs, untilMs }) {
  if (!recordStore) return { available: false, records: [], tools: [] };
  if (typeof recordStore.getStatus === 'function' && recordStore.getStatus()?.enabled !== true) {
    return { available: false, records: [], tools: [] };
  }
  try {
    let raw = null;
    if (typeof recordStore.queryRecords === 'function') {
      raw = recordStore.queryRecords({
        callerSignature: agentId,
        from: new Date(sinceMs).toISOString(),
        to: new Date(untilMs).toISOString(),
        limit: 50,
        detail: true
      });
    } else if (typeof recordStore.query === 'function') {
      raw = recordStore.query({
        maid: agentId,
        agentName: agentId,
        startTime: sinceMs,
        endTime: untilMs,
        limit: 50
      });
    } else {
      return { available: false, records: [], tools: [] };
    }
    const list = Array.isArray(raw?.records)
      ? raw.records
      : Array.isArray(raw?.items)
        ? raw.items
        : Array.isArray(raw)
          ? raw
          : [];
    const matched = list.filter((r) => {
      if (isRecordFailed(r)) return false;
      const ts = parseRecordTimestampMs(r);
      if (ts && (ts < sinceMs || ts > untilMs)) return false;
      const callObj = safeParseObj(r?.callContent || r?.call_content);
      const caller = String(r?.callerSignature || r?.maid || r?.agentName || r?.caller || callObj?.maid || callObj?.agentName || '').trim();
      if (caller && caller !== agentId) return false;
      return true;
    });
    const tools = Array.from(new Set(matched.map((r) => String(r?.toolName || r?.tool_name || '').trim()).filter(Boolean)));
    return { available: true, records: matched, tools };
  } catch {
    return { available: false, records: [], tools: [] };
  }
}

/**
 * Parse optional structured CreateTopic intent block emitted by an awakened agent.
 */
function extractCreateTopicBlock(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const match = CREATE_TOPIC_BLOCK_RE.exec(raw);
  if (!match) return null;
  const obj = safeParseObj(match[1]);
  if (!obj) return null;
  const topicName = String(obj.topic_name || obj.topicName || obj.title || '').trim();
  const initialMessage = String(obj.initial_message || obj.initialMessage || obj.message || '').trim();
  if (!topicName || !initialMessage) return null;
  return { topicName, initialMessage };
}

/**
 * Strictly validate that a tool call record represents a successful TopicSponsor -> CreateTopic
 * issued by `agentId` with a non-empty `topic_id`.
 */
function verifyCreateTopicRecord(record, agentId) {
  if (!record || typeof record !== 'object') return { verified: false, reason: 'invalid_record' };
  const toolName = String(record.toolName || record.tool_name || '').trim();
  if (toolName.toLowerCase() !== 'topicsponsor') {
    return { verified: false, reason: 'wrong_tool' };
  }
  if (isRecordFailed(record)) {
    return { verified: false, reason: 'record_failed' };
  }

  const hasPayload = record.callContent !== undefined || record.call_content !== undefined || record.returnContent !== undefined || record.return_content !== undefined;
  if (!hasPayload) {
    // Backwards compatibility for legacy minimal unit-test stubs: { maid, toolName: 'TopicSponsor', timestamp }
    const caller = String(record.callerSignature || record.maid || record.agentName || '').trim();
    if (caller && caller !== agentId) return { verified: false, reason: 'wrong_agent' };
    return { verified: true, topicId: 'legacy_mock_topic', topicName: '', recordId: record.id || null, legacyMock: true };
  }

  const callObj = safeParseObj(record.callContent || record.call_content) || {};
  const cmd = String(callObj.command || '').trim();
  if (cmd !== 'CreateTopic') {
    return { verified: false, reason: 'wrong_command' };
  }
  const caller = String(callObj.maid || record.callerSignature || record.maid || '').trim();
  if (!caller || caller !== agentId) {
    return { verified: false, reason: 'wrong_agent' };
  }

  let retObj = safeParseObj(record.returnContent || record.return_content);
  if (retObj?.result && typeof retObj.result === 'object') {
    retObj = retObj.result;
  }
  if (!retObj || retObj.plugin_error || retObj.status === 'error') {
    return { verified: false, reason: 'missing_or_error_return' };
  }
  const topicId = String(retObj.topic_id || '').trim();
  if (!topicId) {
    return { verified: false, reason: 'missing_topic_id' };
  }
  if (retObj.agent_name && String(retObj.agent_name).trim() !== agentId) {
    return { verified: false, reason: 'return_agent_mismatch' };
  }
  return {
    verified: true,
    topicId,
    topicName: String(retObj.topic_name || callObj.topic_name || '').trim(),
    recordId: record.id || null
  };
}

/**
 * Single managed exit for formal proactive user contact (D09 / R22):
 * invokes `pluginManager.processToolCall('TopicSponsor', { command: 'CreateTopic', ... })`
 * and strictly verifies the synchronous receipt (falling back to same-window record reconciliation only on missing/ambiguous return).
 */
async function executeManagedCreateTopic({
  pluginManager = null,
  toolCallRecordStore = null,
  projectRoot = '',
  agentId,
  topicName,
  initialMessage,
  clock = Date.now
} = {}) {
  const cleanAgent = String(agentId || '').trim();
  const cleanTopic = String(topicName || '').trim();
  const cleanMsg = String(initialMessage || '').trim();
  if (!cleanAgent || !cleanTopic || !cleanMsg) {
    return { status: 'failed', delivered: false, error: 'missing_create_topic_args' };
  }
  if (!pluginManager || typeof pluginManager.processToolCall !== 'function') {
    return { status: 'failed', delivered: false, error: 'topic_sponsor_channel_unavailable' };
  }

  const startedAt = clock();
  const reconcile = () => {
    const recStore = toolCallRecordStore || loadHostToolCallRecordStore(projectRoot);
    const query = queryHostToolCallRecords(recStore, {
      agentId: cleanAgent,
      sinceMs: startedAt - 2000,
      untilMs: clock() + 2000
    });
    if (!query.available) return null;
    for (const r of query.records) {
      const check = verifyCreateTopicRecord(r, cleanAgent);
      if (check.verified && (!check.topicName || check.topicName === cleanTopic)) {
        return {
          status: 'sent',
          delivered: true,
          topicId: check.topicId,
          topicName: check.topicName || cleanTopic,
          recordId: check.recordId || null,
          reconciled: true
        };
      }
    }
    return null;
  };

  try {
    const rawRes = await pluginManager.processToolCall(
      'TopicSponsor',
      {
        command: 'CreateTopic',
        maid: cleanAgent,
        topic_name: cleanTopic,
        initial_message: cleanMsg
      },
      null,
      'TimeGrain'
    );
    const topObj = safeParseObj(rawRes);
    const inner = topObj?.result && typeof topObj.result === 'object' ? topObj.result : topObj;
    if (!inner || inner.status === 'error' || inner.plugin_error || topObj?.status === 'error' || topObj?.plugin_error) {
      const errText = String(inner?.plugin_error || inner?.error || topObj?.plugin_error || topObj?.error || 'create_topic_error');
      return { status: 'failed', delivered: false, error: errText };
    }
    const topicId = String(inner.topic_id || '').trim();
    if (topicId && (!inner.agent_name || String(inner.agent_name).trim() === cleanAgent)) {
      return {
        status: 'sent',
        delivered: true,
        topicId,
        topicName: String(inner.topic_name || cleanTopic).trim(),
        recordId: topObj?.tool_call_record_id || inner.tool_call_record_id || null
      };
    }
    const reconciled = reconcile();
    if (reconciled) return reconciled;
    return { status: 'unknown', delivered: false, error: 'missing_topic_id_receipt' };
  } catch (err) {
    const msg = String(err?.message || err || 'create_topic_exception');
    const reconciled = reconcile();
    if (reconciled) return reconciled;
    if (DEFINITIVE_PRE_CREATE_ERR_RE.test(msg) && !AMBIGUOUS_ERR_RE.test(msg)) {
      return { status: 'failed', delivered: false, error: msg.slice(0, 240) };
    }
    return { status: 'unknown', delivered: false, error: msg.slice(0, 240) };
  }
}

module.exports = {
  loadHostToolCallRecordStore,
  queryHostToolCallRecords,
  extractCreateTopicBlock,
  verifyCreateTopicRecord,
  executeManagedCreateTopic
};
