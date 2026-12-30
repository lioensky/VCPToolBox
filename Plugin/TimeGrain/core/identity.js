'use strict';

const { findSlots } = require('./inject');
const { inspectQueryCleanup, TRUSTED_SEGMENT_MARK } = require('./cognition-view');

const TRIGGER_PREFIXES = Object.freeze([
  '[HeartbeatTrigger]',
  '[SparkTrigger]',
  '[EchoTrigger]',
  '[ShareTrigger]',
  '[LeisureTrigger]'
]);

const HOST_WRAPPER_PREFIX_RE = /^(?:\[(?:Tips:这是一条来自AgentAssistant通讯中心[^\]]*|定时通讯上下文:[^\]]*|系统提示:[^\]]*)\]\s*)+/i;
const INTER_AGENT_WRAPPER_RE = /^(?:\[Tips:这是一条来自AgentAssistant通讯中心|\[定时通讯上下文:|\[系统提示:|\[系统通知:|\[论坛时间提醒)/i;
const TOOL_RESULT_USER_RE = /^(?:<<<\[TOOL_RESULT\]>>>|\[工具调用结果|\[Tool Result)/i;

function stripHostWrapperPrefixes(text) {
  return String(text || '').trim().replace(HOST_WRAPPER_PREFIX_RE, '').trim();
}

const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNSAFE_NAME_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const INVISIBLE_FORMAT_CHARS_RE = /[\u200b-\u200d\ufeff]/g;

function cleanName(value, maxLen = 80) {
  if (typeof value !== 'string') return null;
  const s = value.replace(INVISIBLE_FORMAT_CHARS_RE, '').trim();
  if (!s || s.length > maxLen || UNSAFE_NAME_CHARS_RE.test(s) || PROTO_POLLUTION_KEYS.has(s)) return null;
  return s;
}

function cleanConversationId(value) {
  return cleanName(value, 120);
}

function getTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

function collectSystemSegments(messages, options = {}) {
  if (!Array.isArray(messages)) return [];
  const isExtraTrusted = typeof options?.isTrustedDiaryMessage === 'function'
    ? options.isTrustedDiaryMessage
    : null;
  const segments = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const isSystem = m.role === 'system';
    const isTrustedExtra = !isSystem && Boolean(isExtraTrusted && isExtraTrusted(m) === true);
    if (!isSystem && !isTrustedExtra) continue;
    const text = getTextContent(m.content);
    if (typeof text === 'string' && text.length > 0) {
      const seg = {
        messageIndex: i,
        role: String(m.role || 'system'),
        source: isSystem ? 'system' : 'trusted_extra',
        text
      };
      if (isTrustedExtra) {
        Object.defineProperty(seg, TRUSTED_SEGMENT_MARK, {
          value: true,
          enumerable: false
        });
      }
      segments.push(seg);
    }
  }
  return segments;
}

function collectSystemText(messages) {
  return collectSystemSegments(messages).map((s) => s.text).join('\n');
}

function getLastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      return getTextContent(messages[i].content);
    }
  }
  return '';
}

function inspectTurnTail(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { lastUserText: '', isToolContinuation: false };
  }
  let sawPostUserStep = false;
  let sawAnyNonSystem = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg?.role || msg.role === 'system') continue;
    sawAnyNonSystem = true;
    if (msg.role !== 'user') {
      sawPostUserStep = true;
      continue;
    }
    const txt = getTextContent(msg.content);
    if (TOOL_RESULT_USER_RE.test(txt.trim())) {
      sawPostUserStep = true;
      continue;
    }
    return { lastUserText: txt, isToolContinuation: sawPostUserStep };
  }
  return {
    lastUserText: getLastUserText(messages),
    isToolContinuation: sawAnyNonSystem
  };
}

function getLastMatch(text, regex) {
  if (typeof text !== 'string' || !text) return null;
  const clone = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let last = null;
  let match;
  while ((match = clone.exec(text)) !== null) {
    last = match;
  }
  return last;
}

function extractSlotAgent(messages) {
  const slots = findSlots(messages);
  for (let i = slots.length - 1; i >= 0; i--) {
    const name = cleanName(slots[i].agentName);
    if (name) return { agentName: name, source: 'slot' };
  }
  return null;
}

function extractIdentityFromSystemTexts(texts) {
  const patterns = [
    { source: 'oneRingTrigger', regex: /\[\[?OneRing::([^:\]\r\n]+)::/g },
    { source: 'oneRingNotice', regex: /\[OneRing系统已启动[，,]当前Agent([^，,\]\r\n]+)[，,]当前客户端/g },
    { source: 'timeline', regex: /\[\[VCPTimeLine::([^:\]\r\n]+?)(?:::[^\]\r\n]*)?\]\]/g }
  ];
  for (const { source, regex } of patterns) {
    for (let i = texts.length - 1; i >= 0; i--) {
      const match = getLastMatch(texts[i], regex);
      if (match && match[1]) {
        const name = cleanName(match[1]);
        if (name) return { agentName: name, source };
      }
    }
  }
  return null;
}

function extractSystemIdentityFallback(messages) {
  if (!Array.isArray(messages)) return null;
  const slotSystemTexts = [];
  const allSystemTexts = [];
  const slotMessageIndices = new Set(findSlots(messages).map((s) => s.messageIndex));
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role !== 'system') continue;
    const text = getTextContent(msg.content);
    allSystemTexts.push(text);
    if (slotMessageIndices.has(i)) slotSystemTexts.push(text);
  }
  return extractIdentityFromSystemTexts(slotSystemTexts) || extractIdentityFromSystemTexts(allSystemTexts);
}

/**
 * Lightweight, reliable identity and turn-kind resolver for local single-user VCP.
 * Priority:
 *   1. Explicit TimeGrain / legacy AgentSoul slot name ({{TimeGrain::Name}} / {{AgentSoul::Name}}) - zero OneRing dependency
 *   2. Explicit requestConfig fields (agentName / maidName / maid)
 *   3. Host per-request OneRing settlement object (requestConfig.oneRingSettlement.meta)
 *   4. Array metadata (messages.__oneRingMeta)
 *   5. System message fallback (raw OneRing trigger -> replaced OneRing notice -> VCPTimeLine marker)
 */
function resolveRequestIdentity(messages, requestConfig = {}) {
  const meta = messages?.__oneRingMeta || null;
  const settlementMeta = requestConfig?.oneRingSettlement?.meta || null;

  let resolved = extractSlotAgent(messages);
  if (!resolved) {
    const fromCfg =
      cleanName(requestConfig?.agentName) ||
      cleanName(requestConfig?.maidName) ||
      cleanName(requestConfig?.maid);
    if (fromCfg) resolved = { agentName: fromCfg, source: 'requestConfig' };
  }
  if (!resolved) {
    const fromSettlement = cleanName(settlementMeta?.agentName);
    if (fromSettlement) resolved = { agentName: fromSettlement, source: 'oneRingSettlement' };
  }
  if (!resolved) {
    const fromMeta = cleanName(meta?.agentName);
    if (fromMeta) resolved = { agentName: fromMeta, source: 'oneRingMeta' };
  }
  if (!resolved) {
    resolved = extractSystemIdentityFallback(messages);
  }

  const agentName = resolved?.agentName || null;
  const identitySource = resolved?.source || null;

  let conversationId = null;
  let conversationIdSource = 'unknown';
  const idCandidates = [
    [requestConfig?.vcpchatExtensions?.requestContext?.topicId, 'vcpchatExtensions.requestContext.topicId'],
    [requestConfig?.vcpchatExtensions?.topicId, 'vcpchatExtensions.topicId'],
    [requestConfig?.vcpchatExtensions?.conversationId, 'vcpchatExtensions.conversationId'],
    [settlementMeta?.replyIdentity?.conversationId, 'oneRingSettlement.replyIdentity.conversationId'],
    [settlementMeta?.replyIdentity?.topicId, 'oneRingSettlement.replyIdentity.topicId'],
    [meta?.conversationId, 'oneRingMeta.conversationId'],
    [meta?.topicId, 'oneRingMeta.topicId'],
    [settlementMeta?.conversationId, 'oneRingSettlement.conversationId'],
    [settlementMeta?.topicId, 'oneRingSettlement.topicId'],
    [requestConfig?.conversationId, 'requestConfig.conversationId'],
    [requestConfig?.topicId, 'requestConfig.topicId']
  ];
  for (const [rawId, source] of idCandidates) {
    const cleanedId = cleanConversationId(rawId);
    if (cleanedId) {
      conversationId = cleanedId;
      conversationIdSource = source;
      break;
    }
  }
  if (!conversationId) {
    conversationId = 'unknown';
    conversationIdSource = 'unknown';
  }

  const { lastUserText, isToolContinuation } = inspectTurnTail(messages);
  const trimmedUser = lastUserText.trim();
  const unwrappedUser = stripHostWrapperPrefixes(trimmedUser);
  const queryCleanup = inspectQueryCleanup(unwrappedUser || trimmedUser);
  const isWrapperOnlyNotice =
    queryCleanup.strippedWrappers.includes('leading_system_notice_envelope') &&
    queryCleanup.searchQuery === '';
  const isInterAgentCall = INTER_AGENT_WRAPPER_RE.test(trimmedUser) || isWrapperOnlyNotice;
  const isProactiveTrigger = TRIGGER_PREFIXES.some(
    (prefix) => trimmedUser.startsWith(prefix) || unwrappedUser.startsWith(prefix)
  );
  const isGroup =
    meta?.isGroup === true ||
    requestConfig?.isGroup === true ||
    requestConfig?.isGroupMessage === true ||
    Boolean(requestConfig?.groupId);
  const isBackground =
    isProactiveTrigger ||
    isInterAgentCall ||
    isToolContinuation ||
    requestConfig?.background === true ||
    requestConfig?.isCron === true ||
    requestConfig?.internalTask === true;

  const systemSegments = collectSystemSegments(messages, {
    isTrustedDiaryMessage: requestConfig?.isTrustedDiaryMessage
  });

  return {
    agentName,
    identitySource,
    conversationId,
    conversationIdSource,
    isGroup,
    isBackground,
    isInterAgentCall,
    isToolContinuation,
    isProactiveTrigger,
    isRealUserDirect: Boolean(agentName && !isGroup && !isBackground && trimmedUser.length > 0),
    lastUserText,
    unwrappedUserText: unwrappedUser,
    searchQuery: queryCleanup.searchQuery,
    queryCleanup,
    systemSegments,
    systemText: systemSegments.map((s) => s.text).join('\n')
  };
}

module.exports = {
  TRIGGER_PREFIXES,
  stripHostWrapperPrefixes,
  cleanName,
  getTextContent,
  collectSystemSegments,
  collectSystemText,
  getLastUserText,
  resolveRequestIdentity
};
