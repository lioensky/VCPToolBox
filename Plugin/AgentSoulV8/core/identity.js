'use strict';

const { findSlots } = require('./inject');

const TRIGGER_PREFIXES = Object.freeze([
  '[HeartbeatTrigger]',
  '[SparkTrigger]',
  '[EchoTrigger]',
  '[ShareTrigger]',
  '[LeisureTrigger]'
]);

const HOST_WRAPPER_PREFIX_RE = /^(?:\[(?:Tips:这是一条来自AgentAssistant通讯中心[^\]]*|定时通讯上下文:[^\]]*|系统提示:[^\]]*)\]\s*)+/i;
const INTER_AGENT_WRAPPER_RE = /^(?:\[Tips:这是一条来自AgentAssistant通讯中心|\[定时通讯上下文:)/i;

function stripHostWrapperPrefixes(text) {
  return String(text || '').trim().replace(HOST_WRAPPER_PREFIX_RE, '').trim();
}

function cleanName(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 80 || /[\r\n\0]/.test(s)) return null;
  return s;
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

function collectSystemText(messages) {
  if (!Array.isArray(messages)) return '';
  return messages
    .filter((m) => m?.role === 'system')
    .map((m) => getTextContent(m.content))
    .join('\n');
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
 *   1. Explicit AgentSoul slot name ({{AgentSoul::Name}} / [[AgentSoul::Name]]) - zero OneRing dependency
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

  const conversationId =
    cleanName(meta?.conversationId) ||
    cleanName(meta?.topicId) ||
    cleanName(settlementMeta?.conversationId) ||
    cleanName(settlementMeta?.topicId) ||
    cleanName(requestConfig?.conversationId) ||
    cleanName(requestConfig?.topicId) ||
    'default';

  const lastUserText = getLastUserText(messages);
  const trimmedUser = lastUserText.trim();
  const unwrappedUser = stripHostWrapperPrefixes(trimmedUser);
  const isInterAgentCall = INTER_AGENT_WRAPPER_RE.test(trimmedUser);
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
    requestConfig?.background === true ||
    requestConfig?.isCron === true ||
    requestConfig?.internalTask === true;

  return {
    agentName,
    identitySource,
    conversationId,
    isGroup,
    isBackground,
    isInterAgentCall,
    isProactiveTrigger,
    isRealUserDirect: Boolean(agentName && !isGroup && !isBackground && trimmedUser.length > 0),
    lastUserText,
    unwrappedUserText: unwrappedUser,
    systemText: collectSystemText(messages)
  };
}

module.exports = {
  TRIGGER_PREFIXES,
  stripHostWrapperPrefixes,
  cleanName,
  getTextContent,
  collectSystemText,
  getLastUserText,
  resolveRequestIdentity
};
