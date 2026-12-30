'use strict';

const SLOT = '{' + '{TimeGrain}' + '}';
const SLOT_REGEX = /(?:\{\{(?:TimeGrain|AgentSoul)(?:::\s*([^\}\r\n]+?))?\}\}|\[\[(?:TimeGrain|AgentSoul)::\s*([^\]\r\n]+?)\]\])/g;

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

module.exports = { SLOT, SLOT_REGEX, findSlots, injectContext, sanitizeSlotLiterals };
