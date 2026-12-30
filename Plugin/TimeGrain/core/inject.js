'use strict';

const SLOT = '{' + '{TimeGrain}' + '}';
const SLOT_REGEX = /(?:\{\{(?:TimeGrain|AgentSoul)(?:::\s*([^\}\r\n]+?))?\}\}|\[\[(?:TimeGrain|AgentSoul)::\s*([^\]\r\n]+?)\]\])/g;
const TIMEGRAIN_SYNTHETIC_SYMBOL = Symbol.for('vcp.timegrain.synthetic');
const TAIL_BLOCK_HEADER = '[系统提示:]\n【岁月有痕·此刻状态】\n';

function cloneObject(source, updates) {
  const descriptors = Object.getOwnPropertyDescriptors(source);
  for (const [key, value] of Object.entries(updates)) {
    const old = descriptors[key];
    if (!old || !Object.hasOwn(old, 'value')) {
      throw new TypeError('Unsupported message property');
    }
    descriptors[key] = { ...old, value };
  }
  return Object.create(Object.getPrototypeOf(source), descriptors);
}

function cloneArray(source, replacements) {
  const result = new Array(source.length);
  for (const key of Reflect.ownKeys(source)) {
    if (key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (typeof key === 'string' && replacements.has(key)) {
      if (!Object.hasOwn(descriptor, 'value')) {
        throw new TypeError('Unsupported array property');
      }
      descriptor.value = replacements.get(key);
    }
    Object.defineProperty(result, key, descriptor);
  }
  Object.defineProperty(result, 'length', Object.getOwnPropertyDescriptor(source, 'length'));
  return result;
}

function sanitizeSlotLiterals(text) {
  if (typeof text !== 'string' || (!text.includes('TimeGrain') && !text.includes('AgentSoul'))) return text;
  const regex = new RegExp(SLOT_REGEX.source, 'g');
  return text.replace(regex, (match) => {
    if (match.startsWith('{{') && match.endsWith('}}')) {
      return `｛｛${match.slice(2, -2)}｝｝`;
    }
    if (match.startsWith('[[') && match.endsWith(']]')) {
      return `［［${match.slice(2, -2)}］］`;
    }
    return match;
  });
}

function getExcludedSpans(text) {
  const spans = [];
  const patterns = [
    /<---VCP记忆思维区Start--->[\s\S]*?<---VCP记忆思维区End--->/g,
    /```[\s\S]*?```/g,
    /`[^`\r\n]+`/g
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text)) !== null) {
      spans.push([match.index, match.index + match[0].length]);
    }
  }
  return spans;
}

function isInsideExcludedSpan(index, spans) {
  for (let i = 0; i < spans.length; i++) {
    if (index >= spans[i][0] && index < spans[i][1]) return true;
  }
  return false;
}

/**
 * Scan only role === 'system' messages for {{TimeGrain}}, {{TimeGrain::AgentName}},
 * [[TimeGrain::AgentName]], or legacy AgentSoul equivalents.
 * Skips memory recall regions and code spans so recalled diaries or inline quotes never hijack slots.
 * When standalone (own-line) slots exist, only standalone slots are returned.
 * Never scans user/assistant messages or recalled memory payloads injected outside system templates.
 */
function findSlotsInText(text, messageIndex, partIndex, slots) {
  if (typeof text !== 'string' || (!text.includes('TimeGrain') && !text.includes('AgentSoul'))) return;
  const excludedSpans = getExcludedSpans(text);
  const regex = new RegExp(SLOT_REGEX.source, 'g');
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (isInsideExcludedSpan(match.index, excludedSpans)) continue;
    const lineStart = match.index === 0 ? 0 : text.lastIndexOf('\n', match.index - 1) + 1;
    const nextNewline = text.indexOf('\n', match.index);
    const lineEnd = nextNewline === -1 ? text.length : nextNewline;
    const standalone = text.slice(lineStart, lineEnd).trim() === match[0];
    const rawName = (match[1] || match[2] || '').trim();
    slots.push({
      messageIndex,
      partIndex,
      offset: match.index,
      length: match[0].length,
      raw: match[0],
      agentName: rawName || null,
      standalone
    });
  }
}

function findSlots(messages) {
  const slots = [];
  if (!Array.isArray(messages)) return slots;

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex];
    if (message?.role !== 'system') continue;

    if (typeof message.content === 'string') {
      findSlotsInText(message.content, messageIndex, null, slots);
      continue;
    }

    if (Array.isArray(message.content)) {
      for (let partIndex = 0; partIndex < message.content.length; partIndex++) {
        const part = message.content[partIndex];
        if (part?.type !== 'text' || typeof part.text !== 'string') continue;
        findSlotsInText(part.text, messageIndex, partIndex, slots);
      }
    }
  }

  return slots.some((s) => s.standalone) ? slots.filter((s) => s.standalone) : slots;
}

function applyReplacements(text, changes) {
  let out = text;
  for (let i = changes.length - 1; i >= 0; i--) {
    const { offset, length = SLOT.length, replacement } = changes[i];
    out = out.slice(0, offset) + replacement + out.slice(offset + length);
  }
  return out;
}

/**
 * Immutable replacement preserving non-enumerable properties (e.g. messages.__oneRingMeta),
 * Symbols, prototypes, frozen objects, and multimodal content arrays.
 */
function injectContext(messages, contextText, signal, options = {}) {
  if (signal?.aborted) {
    if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
    const err = new Error('Injection aborted');
    err.name = 'AbortError';
    throw err;
  }

  const skip = (reason) => ({ messages, injected: false, reason, count: 0 });
  if (!Array.isArray(messages) || messages.length === 0) return skip('empty_messages');
  if (typeof contextText !== 'string' || (!options?.allowEmpty && !contextText.trim()) || new RegExp(SLOT_REGEX.source).test(contextText)) {
    return skip('invalid_context');
  }

  const slots = findSlots(messages);
  if (slots.length === 0) return skip('no_slot');

  const targetAgentName = typeof options?.targetAgentName === 'string' ? options.targetAgentName.trim() : '';
  const targetSlots = targetAgentName && slots.some((s) => s.agentName === targetAgentName)
    ? slots.filter((s) => s.agentName === targetAgentName)
    : slots;

  const edits = new Map();
  for (let i = 0; i < targetSlots.length; i++) {
    const slot = targetSlots[i];
    const partKey = slot.partIndex ?? null;
    if (!edits.has(slot.messageIndex)) edits.set(slot.messageIndex, new Map());
    const parts = edits.get(slot.messageIndex);
    if (!parts.has(partKey)) {
      const msg = messages[slot.messageIndex];
      const original = partKey === null ? msg.content : msg.content[partKey].text;
      parts.set(partKey, { original, changes: [] });
    }
    parts.get(partKey).changes.push({
      offset: slot.offset,
      length: slot.length,
      replacement: i === targetSlots.length - 1 ? contextText : ''
    });
  }

  const updatedMessages = new Map();
  for (const [messageIndex, parts] of edits) {
    const msg = messages[messageIndex];
    let content;
    if (parts.has(null)) {
      content = applyReplacements(parts.get(null).original, parts.get(null).changes);
    } else {
      const updatedParts = new Map();
      for (const [partIndex, edit] of parts) {
        updatedParts.set(
          String(partIndex),
          cloneObject(msg.content[partIndex], {
            text: applyReplacements(edit.original, edit.changes)
          })
        );
      }
      content = cloneArray(msg.content, updatedParts);
    }
    updatedMessages.set(String(messageIndex), cloneObject(msg, { content }));
  }

  return {
    messages: cloneArray(messages, updatedMessages),
    injected: true,
    reason: 'ok',
    count: targetSlots.length
  };
}

function hasCacheControlOnMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.cache_control) return true;
  const content = message.content;
  if (Array.isArray(content)) {
    return content.some((part) => part && typeof part === 'object' && Boolean(part.cache_control));
  }
  if (content && typeof content === 'object' && content.cache_control) return true;
  return false;
}

function findLastCacheControlIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (hasCacheControlOnMessage(messages[i])) return i;
  }
  return -1;
}

function attachCacheControlToMessage(message) {
  if (!message || typeof message !== 'object') return null;
  const content = message.content;
  if (typeof content === 'string' && content.trim()) {
    return cloneObject(message, {
      content: [{ type: 'text', text: content, cache_control: { type: 'ephemeral' } }]
    });
  }
  if (Array.isArray(content)) {
    for (let partIndex = content.length - 1; partIndex >= 0; partIndex--) {
      const part = content[partIndex];
      if (part?.type !== 'text' || typeof part.text !== 'string' || !part.text.trim()) continue;
      if (part.cache_control) return message;
      const updatedParts = new Map();
      updatedParts.set(String(partIndex), { ...part, cache_control: { type: 'ephemeral' } });
      return cloneObject(message, { content: cloneArray(content, updatedParts) });
    }
    return null;
  }
  if (content && typeof content === 'object' && typeof content.text === 'string' && content.text.trim()) {
    if (content.cache_control) return message;
    return cloneObject(message, { content: { ...content, cache_control: { type: 'ephemeral' } } });
  }
  return null;
}

function applyEphemeralCacheBreakpoint(messages, insertionIndex) {
  const passes = [
    (role) => role === 'user' || role === 'assistant',
    (role) => role === 'system'
  ];
  for (const roleMatch of passes) {
    for (let index = Math.min(insertionIndex - 1, messages.length - 1); index >= 0; index--) {
      const message = messages[index];
      if (!message || !roleMatch(message.role)) continue;
      const marked = attachCacheControlToMessage(message);
      if (!marked) continue;
      if (marked === message) return { messages, cacheIndex: index, applied: false };
      const replacements = new Map([[String(index), marked]]);
      return { messages: cloneArray(messages, replacements), cacheIndex: index, applied: true };
    }
  }
  return { messages, cacheIndex: -1, applied: false };
}

function insertMessagePreservingMeta(source, index, item) {
  const safeIndex = Math.max(0, Math.min(source.length, index));
  const result = new Array(source.length + 1);
  for (let i = 0; i < safeIndex; i++) result[i] = source[i];
  result[safeIndex] = item;
  for (let i = safeIndex; i < source.length; i++) result[i + 1] = source[i];
  for (const key of Reflect.ownKeys(source)) {
    if (typeof key === 'string' && /^(?:length|\d+)$/.test(key)) continue;
    Object.defineProperty(result, key, Object.getOwnPropertyDescriptor(source, key));
  }
  return result;
}

function createSyntheticTailMessage(dynamicText) {
  const msg = {
    role: 'user',
    content: `${TAIL_BLOCK_HEADER}${dynamicText}`
  };
  Object.defineProperty(msg, TIMEGRAIN_SYNTHETIC_SYMBOL, {
    value: true,
    enumerable: false
  });
  return msg;
}

/**
 * Cache-preserving tail injection:
 *   1. Replaces trusted role==='system' slot(s) with constant staticText (byte-identical across turns).
 *   2. Inserts dynamicText as a synthetic [系统提示:] user message anchored before the current real user turn
 *      (respecting upstream cache_control breakpoints and native tool_calls / tool sequences).
 *   3. Preserves non-enumerable array metadata (__oneRingMeta), Symbols, frozen objects, and multimodal parts.
 */
function injectTailContext(messages, options = {}) {
  const {
    staticText = '',
    dynamicText = '',
    targetAgentName = '',
    realUserIndex = -1,
    cacheBreakpoint = false,
    signal
  } = options;

  if (signal?.aborted) {
    if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
    const err = new Error('Injection aborted');
    err.name = 'AbortError';
    throw err;
  }

  const skip = (reason) => ({
    messages,
    injected: false,
    tailInserted: false,
    tailIndex: -1,
    cacheIndex: -1,
    reason,
    count: 0
  });

  if (!Array.isArray(messages) || messages.length === 0) return skip('empty_messages');
  if (typeof staticText !== 'string' || new RegExp(SLOT_REGEX.source).test(staticText)) {
    return skip('invalid_context');
  }
  if (typeof dynamicText !== 'string' || (dynamicText.trim() && new RegExp(SLOT_REGEX.source).test(dynamicText))) {
    return skip('invalid_context');
  }

  const slotResult = injectContext(messages, staticText, signal, {
    targetAgentName,
    allowEmpty: true
  });
  if (!slotResult.injected) {
    return {
      messages: slotResult.messages,
      injected: false,
      tailInserted: false,
      tailIndex: -1,
      cacheIndex: -1,
      reason: slotResult.reason,
      count: 0
    };
  }

  let work = slotResult.messages;
  const trimmedDynamic = dynamicText.trim();
  if (!trimmedDynamic) {
    return {
      messages: work,
      injected: true,
      tailInserted: false,
      tailIndex: -1,
      cacheIndex: -1,
      reason: 'ok_static_only',
      count: slotResult.count
    };
  }

  let leadingSystemCount = 0;
  while (leadingSystemCount < work.length && work[leadingSystemCount]?.role === 'system') {
    leadingSystemCount += 1;
  }
  const lastCacheControlIndex = findLastCacheControlIndex(work);
  const baseIdx = Number.isInteger(realUserIndex) && realUserIndex >= leadingSystemCount && realUserIndex <= work.length
    ? realUserIndex
    : work.length;
  let insertIndex = Math.max(leadingSystemCount, lastCacheControlIndex + 1, baseIdx);

  // Never split a native assistant(tool_calls) <-> tool sequence.
  if (work[insertIndex]?.role === 'tool') {
    let backIdx = insertIndex;
    while (backIdx > leadingSystemCount && work[backIdx]?.role === 'tool') backIdx -= 1;
    if (backIdx > leadingSystemCount && Array.isArray(work[backIdx]?.tool_calls) && work[backIdx].tool_calls.length > 0) {
      backIdx -= 1;
    }
    if (backIdx > lastCacheControlIndex && backIdx >= leadingSystemCount) {
      insertIndex = backIdx;
    } else {
      let fwdIdx = insertIndex;
      while (fwdIdx < work.length && work[fwdIdx]?.role === 'tool') fwdIdx += 1;
      insertIndex = fwdIdx;
    }
  }

  let cacheIndex = lastCacheControlIndex;
  if (cacheBreakpoint && lastCacheControlIndex === -1 && insertIndex > 0) {
    const bp = applyEphemeralCacheBreakpoint(work, insertIndex);
    work = bp.messages;
    cacheIndex = bp.cacheIndex;
  }

  const tailMessage = createSyntheticTailMessage(dynamicText);
  const finalMessages = insertMessagePreservingMeta(work, insertIndex, tailMessage);
  return {
    messages: finalMessages,
    injected: true,
    tailInserted: true,
    tailIndex: insertIndex,
    cacheIndex,
    reason: 'ok',
    count: slotResult.count
  };
}

module.exports = {
  SLOT,
  SLOT_REGEX,
  TAIL_BLOCK_HEADER,
  TIMEGRAIN_SYNTHETIC_SYMBOL,
  findSlots,
  injectContext,
  injectTailContext,
  hasCacheControlOnMessage,
  applyEphemeralCacheBreakpoint,
  insertMessagePreservingMeta,
  sanitizeSlotLiterals
};
