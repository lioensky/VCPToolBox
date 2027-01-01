'use strict';

const path = require('node:path');

const CREATE_TOPIC_BLOCK_RE = /<<<\[CREATE_TOPIC\]>>>\s*([\s\S]*?)\s*<<<\[END_CREATE_TOPIC\]>>>/i;
const DEFINITIVE_PRE_CREATE_ERR_RE = /plugin.*not found|service.*not found|未知插件|未找到插件|未开放|未连接任何|不能为空|missing_create_topic_args|rejected_by_user|approval_rejected|channel_unavailable|unknown command/i;
const AMBIGUOUS_ERR_RE = /timed out|timeout|socket hang up|econnreset|etimedout|aborted|fetch failed/i;
const LEGACY_DIARY_MAID_RE = /^\[([^\]]*)\](.+)$/;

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

function safeParseRetPayload(val) {
  if (!val) return null;
  const top = safeParseObj(val);
  if (!top) return null;
  if (top.result && typeof top.result === 'string') {
    const parsedResult = safeParseObj(top.result);
    if (parsedResult) return { ...top, result: parsedResult };
  }
  return top;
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

function getRecordExecutionStatus(r) {
  if (!r || typeof r !== 'object') return 'unknown';
  const st = String(r.status || '').trim().toLowerCase();
  if (st === 'running' || st === 'pending' || st === 'in_progress') return 'running';
  if (r.success === false || r.success === 0 || st === 'failure' || st === 'failed' || st === 'rejected' || st === 'error') {
    return 'failure';
  }
  if (r.success === true || r.success === 1 || st === 'success' || st === 'succeeded' || st === 'ok') {
    return 'success';
  }
  if (r.errorText || r.error_text || r.error) return 'failure';
  return 'unknown';
}

function isRecordFailed(r) {
  return getRecordExecutionStatus(r) === 'failure';
}

function isRecordSucceeded(r) {
  return getRecordExecutionStatus(r) === 'success';
}

function normNonEmptyStr(val) {
  if (val === undefined || val === null) return '';
  return String(val).trim();
}

/**
 * Unwrap host tool call arguments from either:
 * - Host nested structure: { tool_name, arguments: { command, maid, ... } }
 * - Legacy flat structure: { command, maid, ... }
 * Rejects conflicting non-empty key values between top-level and nested arguments.
 */
function unwrapToolCallArgs(callContent) {
  if (callContent === undefined || callContent === null || callContent === '') {
    return { ok: true, args: {}, rawCallObj: {}, isNested: false, hasContent: false };
  }
  const rawCallObj = safeParseObj(callContent);
  if (!rawCallObj) {
    return { ok: false, reason: 'invalid_call_content', args: {}, rawCallObj: null, isNested: false, hasContent: true };
  }
  const hasNestedProp = Object.prototype.hasOwnProperty.call(rawCallObj, 'arguments') && rawCallObj.arguments !== undefined && rawCallObj.arguments !== null;
  if (!hasNestedProp) {
    return { ok: true, args: { ...rawCallObj }, rawCallObj, isNested: false, hasContent: true };
  }
  const nestedArgs = safeParseObj(rawCallObj.arguments);
  if (!nestedArgs) {
    return { ok: false, reason: 'invalid_nested_arguments', args: {}, rawCallObj, isNested: true, hasContent: true };
  }
  const conflictKeys = ['command', 'maid', 'agentName', 'agent_name', 'topic_name', 'topicName'];
  for (const key of conflictKeys) {
    const topVal = normNonEmptyStr(rawCallObj[key]);
    const nestVal = normNonEmptyStr(nestedArgs[key]);
    if (topVal && nestVal && topVal !== nestVal) {
      return {
        ok: false,
        reason: 'payload_field_conflict',
        conflictKey: key,
        args: {},
        rawCallObj,
        isNested: true,
        hasContent: true
      };
    }
  }
  const merged = {};
  for (const [k, v] of Object.entries(rawCallObj)) {
    if (k === 'arguments' || k === 'tool_name') continue;
    merged[k] = v;
  }
  for (const [k, v] of Object.entries(nestedArgs)) {
    merged[k] = v;
  }
  return { ok: true, args: merged, rawCallObj, isNested: true, hasContent: true };
}

function stripLegacyDiaryFolderPrefix(rawName, toolName = '') {
  const clean = normNonEmptyStr(rawName);
  if (!clean) return '';
  if (String(toolName || '').toLowerCase() === 'dailynote') {
    const m = LEGACY_DIARY_MAID_RE.exec(clean);
    if (m && m[2].trim()) return m[2].trim();
  }
  return clean;
}

/**
 * Extract exact caller identity across record metadata and unpacked arguments.
 * Detects mismatches instead of silently trusting one side.
 */
function extractVerifiedCaller(record, unpackedArgs = {}, toolNameOverride = '') {
  const toolName = String(toolNameOverride || record?.toolName || record?.tool_name || '').trim();
  const rawSig = normNonEmptyStr(record?.callerSignature || record?.caller_signature || record?.maid || record?.agentName || record?.caller);
  const sig = stripLegacyDiaryFolderPrefix(rawSig, toolName);
  const rawArgCaller = normNonEmptyStr(unpackedArgs?.maid || unpackedArgs?.agentName || unpackedArgs?.Maid || unpackedArgs?.MAID);
  const argCaller = stripLegacyDiaryFolderPrefix(rawArgCaller, toolName);

  if (sig && argCaller && sig !== argCaller) {
    return { caller: null, conflict: true, reason: 'caller_identity_conflict', recordCaller: sig, argCaller };
  }
  return { caller: argCaller || sig || null, conflict: false, reason: null, recordCaller: sig || null, argCaller: argCaller || null };
}

/**
 * Distinguish an explicit control marker (e.g. [[QuietSkip]], [[LeisureRest]])
 * from one merely quoted inside code blocks, blockquotes, or quotes.
 */
function inspectControlMarker(text, markerName) {
  const raw = String(text || '').slice(0, 65536);
  const cleanMarker = String(markerName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!cleanMarker || !raw) {
    return { present: false, explicit: false, quotedOnly: false };
  }
  const re = new RegExp(`\\[\\[${cleanMarker}\\]\\]`, 'i');
  if (!re.test(raw)) {
    return { present: false, explicit: false, quotedOnly: false };
  }
  const stripped = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/(["'“‘「『])([^"'”’」』\r\n]{0,160})\1/g, (m, _q, inner) => (re.test(inner) ? ' ' : m));
  const explicit = re.test(stripped);
  return { present: true, explicit, quotedOnly: !explicit };
}

function normalizeQueryResult(raw) {
  if (Array.isArray(raw?.records)) return raw.records;
  if (Array.isArray(raw?.items)) return raw.items;
  if (Array.isArray(raw)) return raw;
  return [];
}

function queryHostToolCallRecords(recordStore, {
  agentId = null,
  sinceMs,
  untilMs,
  includeFailed = false,
  limit = 50,
  offset = 0,
  toolNames = null,
  excludeToolNames = ['ToolCallRecordQuery'],
  sourceNode = null
} = {}) {
  if (!recordStore) {
    return { available: false, sourceStatus: 'disabled', records: [], tools: [], total: 0, truncated: false };
  }
  if (typeof recordStore.getStatus === 'function' && recordStore.getStatus()?.enabled !== true) {
    return { available: false, sourceStatus: 'disabled', records: [], tools: [], total: 0, truncated: false };
  }
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const cleanAgent = agentId ? String(agentId).trim() : null;
  try {
    let raw = null;
    if (typeof recordStore.queryRecords === 'function') {
      const opts = {
        from: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : undefined,
        to: Number.isFinite(untilMs) ? new Date(untilMs).toISOString() : undefined,
        limit: safeLimit,
        offset: safeOffset,
        detail: true
      };
      if (cleanAgent) opts.callerSignature = cleanAgent;
      if (Array.isArray(toolNames) && toolNames.length > 0) opts.toolNames = toolNames;
      if (Array.isArray(excludeToolNames) && excludeToolNames.length > 0) opts.excludeToolNames = excludeToolNames;
      if (sourceNode) opts.sourceNode = sourceNode;
      raw = recordStore.queryRecords(opts);
    } else if (typeof recordStore.query === 'function') {
      const opts = {
        startTime: sinceMs,
        endTime: untilMs,
        limit: safeLimit,
        offset: safeOffset
      };
      if (cleanAgent) {
        opts.maid = cleanAgent;
        opts.agentName = cleanAgent;
      }
      raw = recordStore.query(opts);
    } else {
      return { available: false, sourceStatus: 'disabled', records: [], tools: [], total: 0, truncated: false };
    }
    const list = normalizeQueryResult(raw);
    const total = Number.isFinite(Number(raw?.total)) ? Number(raw.total) : list.length;
    const matched = list.filter((r) => {
      if (!r || typeof r !== 'object') return false;
      if (!includeFailed && !isRecordSucceeded(r)) return false;
      const ts = parseRecordTimestampMs(r);
      if (ts && Number.isFinite(sinceMs) && ts < sinceMs) return false;
      if (ts && Number.isFinite(untilMs) && ts > untilMs) return false;
      if (cleanAgent) {
        const unpacked = unwrapToolCallArgs(r.callContent ?? r.call_content);
        const callerInfo = extractVerifiedCaller(r, unpacked.ok ? unpacked.args : {});
        if (callerInfo.conflict) return false;
        if (callerInfo.caller && callerInfo.caller !== cleanAgent) return false;
        if (!callerInfo.caller) return false;
      }
      return true;
    });
    const tools = Array.from(new Set(
      matched
        .filter((r) => includeFailed ? isRecordSucceeded(r) : true)
        .map((r) => String(r?.toolName || r?.tool_name || '').trim())
        .filter(Boolean)
    ));
    return {
      available: true,
      sourceStatus: 'available',
      records: matched,
      rawCount: list.length,
      total,
      truncated: total > safeOffset + list.length,
      tools
    };
  } catch (err) {
    return {
      available: false,
      sourceStatus: 'query_error',
      error: String(err?.message || err || 'record_query_error').slice(0, 160),
      records: [],
      tools: [],
      total: 0,
      truncated: false
    };
  }
}

/**
 * Parse optional structured CreateTopic intent block emitted by an awakened agent.
 */
function extractCreateTopicBlock(text) {
  const raw = String(text || '').slice(0, 65536).trim();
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
 * Compatible with both nested `callContent.arguments` (host contract) and legacy flat payloads.
 * Legacy payload-less mocks are rejected by default in production unless `allowLegacyMock: true`.
 */
function verifyCreateTopicRecord(record, agentId, options = {}) {
  const cleanAgent = normNonEmptyStr(agentId);
  if (!record || typeof record !== 'object') return { verified: false, reason: 'invalid_record' };
  const toolName = String(record.toolName || record.tool_name || '').trim();
  if (toolName.toLowerCase() !== 'topicsponsor') {
    return { verified: false, reason: 'wrong_tool' };
  }
  const execStatus = getRecordExecutionStatus(record);
  if (execStatus === 'failure') {
    return { verified: false, reason: 'record_failed' };
  }
  if (execStatus !== 'success') {
    return { verified: false, reason: 'record_not_succeeded', executionStatus: execStatus };
  }

  const hasPayload =
    record.callContent !== undefined ||
    record.call_content !== undefined ||
    record.returnContent !== undefined ||
    record.return_content !== undefined;
  if (!hasPayload) {
    if (options.allowLegacyMock === true) {
      const caller = normNonEmptyStr(record.callerSignature || record.maid || record.agentName);
      if (caller && caller !== cleanAgent) return { verified: false, reason: 'wrong_agent' };
      return {
        verified: true,
        topicId: 'legacy_mock_topic',
        topicName: '',
        recordId: record.id || null,
        startedAtMs: parseRecordTimestampMs(record),
        sourceNode: record.sourceNode || record.source_node || null,
        legacyMock: true
      };
    }
    return { verified: false, reason: 'missing_payload' };
  }

  const unpacked = unwrapToolCallArgs(record.callContent ?? record.call_content);
  if (!unpacked.ok) {
    return { verified: false, reason: unpacked.reason || 'invalid_call_content' };
  }
  const cmd = normNonEmptyStr(unpacked.args.command);
  if (cmd !== 'CreateTopic') {
    return { verified: false, reason: 'wrong_command' };
  }

  const callerInfo = extractVerifiedCaller(record, unpacked.args, toolName);
  if (callerInfo.conflict) {
    return { verified: false, reason: 'caller_identity_conflict' };
  }
  if (!callerInfo.caller || callerInfo.caller !== cleanAgent) {
    return { verified: false, reason: 'wrong_agent' };
  }

  const rawRet = safeParseRetPayload(record.returnContent ?? record.return_content);
  if (!rawRet) {
    return { verified: false, reason: 'missing_or_error_return' };
  }
  if (rawRet.plugin_error || rawRet.status === 'error' || rawRet.success === false) {
    return { verified: false, reason: 'missing_or_error_return' };
  }
  const retObj = (rawRet.result && typeof rawRet.result === 'object') ? rawRet.result : rawRet;
  if (!retObj || retObj.plugin_error || retObj.status === 'error' || retObj.success === false) {
    return { verified: false, reason: 'missing_or_error_return' };
  }
  const topicId = normNonEmptyStr(retObj.topic_id || retObj.topicId);
  if (!topicId) {
    return { verified: false, reason: 'missing_topic_id' };
  }
  const retAgent = normNonEmptyStr(retObj.agent_name || retObj.agentName);
  if (retAgent && retAgent !== cleanAgent) {
    return { verified: false, reason: 'return_agent_mismatch' };
  }
  return {
    verified: true,
    topicId,
    topicName: normNonEmptyStr(retObj.topic_name || retObj.topicName || unpacked.args.topic_name || unpacked.args.topicName),
    initialMessage: normNonEmptyStr(unpacked.args.initial_message || unpacked.args.initialMessage || unpacked.args.message),
    recordId: record.id || null,
    startedAtMs: parseRecordTimestampMs(record),
    sourceNode: record.sourceNode || record.source_node || null,
    runId: normNonEmptyStr(unpacked.args.runId || unpacked.args.reservationId || unpacked.args.__timegrain_run_id) || null,
    nestedArgs: unpacked.isNested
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
  runId = null,
  isClaimedByOther = null,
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

  const normBody = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const expectedNormMsg = normBody(cleanMsg);
  const startedAt = clock();
  const reconcile = () => {
    const recStore = toolCallRecordStore || loadHostToolCallRecordStore(projectRoot);
    const query = queryHostToolCallRecords(recStore, {
      agentId: cleanAgent,
      sinceMs: startedAt - 500,
      untilMs: clock() + 2000,
      toolNames: ['TopicSponsor']
    });
    if (!query.available) return null;
    for (const r of query.records) {
      const check = verifyCreateTopicRecord(r, cleanAgent);
      if (!check.verified) continue;
      if (check.startedAtMs && check.startedAtMs < startedAt - 500) continue;
      if (typeof isClaimedByOther === 'function' && isClaimedByOther(check)) continue;
      if (runId && check.runId && check.runId !== runId) continue;
      const hasExplicitRunMatch = Boolean(runId && check.runId && check.runId === runId);
      if (check.topicName && check.topicName !== cleanTopic) continue;
      // Require strong attribution on timeout: either explicit matching runId (without body conflict),
      // OR verified matching initial_message body; missing body without runId stays 'unknown'.
      if (!hasExplicitRunMatch) {
        if (!expectedNormMsg || !check.initialMessage) continue;
        if (normBody(check.initialMessage) !== expectedNormMsg) continue;
      } else if (expectedNormMsg && check.initialMessage && normBody(check.initialMessage) !== expectedNormMsg) {
        continue;
      }
      return {
        status: 'sent',
        delivered: true,
        topicId: check.topicId,
        topicName: check.topicName || cleanTopic,
        recordId: check.recordId || null,
        sentAt: check.startedAtMs || clock(),
        reconciled: true
      };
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
    const topObj = safeParseRetPayload(rawRes);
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
        recordId: topObj?.tool_call_record_id || inner.tool_call_record_id || null,
        sentAt: clock()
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
  safeParseObj,
  safeParseRetPayload,
  loadHostToolCallRecordStore,
  parseRecordTimestampMs,
  getRecordExecutionStatus,
  isRecordFailed,
  isRecordSucceeded,
  unwrapToolCallArgs,
  extractVerifiedCaller,
  inspectControlMarker,
  queryHostToolCallRecords,
  extractCreateTopicBlock,
  verifyCreateTopicRecord,
  executeManagedCreateTopic
};
