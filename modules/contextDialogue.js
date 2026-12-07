'use strict';
const { isRealUserMessage } = require('./contextBudget');
const { projectToolBatchForUpstream } = require('./toolResultBatch');
const { guardMarkdownDataImagesForUpstream } = require('./markdownDataImageGuard');

const PLACEHOLDER = '{{VCPContextPreset}}';
// Preprocessors may JSON-clone messages. Retire this temporary field before ToolLoop/dispatch.
const SOURCE = '__vcpDialogueInput';
const TURN = Symbol('dialogue input');
const ranges = new WeakMap();

function createDialogueRequest(inputs, preset) {
  // Tavern may edit a real input in place or insert indistinguishable user text.
  const inputTurns = new Map();
  if (Array.isArray(inputs))
    for (const m of inputs) if (isRealUserMessage(m)) inputTurns.set(m, inputTurns.size + 1);
  return {
    preset,
    requested: false,
    rows: [],
    depth: 1,
    consume(text) {
      if (typeof text !== 'string' || !text.includes(PLACEHOLDER)) return text;
      this.requested = true;
      return text.replaceAll(PLACEHOLDER, '');
    },
    trackInputs(derived, copies) {
      copies.forEach((m, i) => {
        delete m[SOURCE]; // Never accept provenance supplied on the wire.
        if (this.requested && inputTurns.has(derived[i])) m[SOURCE] = inputTurns.get(derived[i]);
      });
    },
    isAnchor(message) {
      return message?.role === 'user' && Boolean(message[TURN]);
    },
    project(body) {
      const projected = projectToolBatchForUpstream(body);
      if (!this.rows.length || !Array.isArray(projected?.messages)) return projected;
      const turns = new Map();
      projected.messages.forEach((m, i) => {
        if (m?.role === 'user' && m[TURN] && !turns.has(m[TURN])) turns.set(m[TURN], i);
      });
      if (!turns.size) return projected;
      const index = [...turns.values()][Math.max(0, turns.size - this.depth)];
      const rows = this.rows;
      const messages = projected.messages.slice(0, index).concat(rows, projected.messages.slice(index));
      const result = { ...projected, messages };
      ranges.set(result, { index, count: rows.length });
      return result;
    },
  };
}

function consumeSystemTemplates(messages, state) {
  if (!Array.isArray(messages)) return;
  for (const m of messages) {
    if (m?.role !== 'system') continue;
    // Replayed retrieval blocks are data even when carried inside a system message.
    let inRag = false;
    const templateText = (text) => {
      if (typeof text !== 'string') return text;
      if (!inRag && !text.includes('<!-- VCP_RAG_BLOCK_')) return state.consume(text);
      return text.replace(
        /<!-- VCP_RAG_BLOCK_START\b|<!-- VCP_RAG_BLOCK_END -->|\{\{VCPContextPreset\}\}/g,
        (token) => {
          if (token === PLACEHOLDER) return inRag ? token : state.consume(token);
          inRag = token.startsWith('<!-- VCP_RAG_BLOCK_START');
          return token;
        },
      );
    };
    if (typeof m.content === 'string') m.content = templateText(m.content);
    else if (Array.isArray(m.content)) {
      for (const part of m.content) if (part?.type === 'text') part.text = templateText(part.text);
    } else if (typeof m.content?.text === 'string') m.content.text = templateText(m.content.text);
  }
}
function sealOrigins(messages) {
  for (const m of messages)
    if (m && Object.hasOwn(m, SOURCE)) {
      m[TURN] = m[SOURCE];
      delete m[SOURCE];
    }
}
// Preserve source identity across the two ToolLoop copies and optional RAG refresh, never in JSON.
function cloneDialogueMessages(messages) {
  const copy = JSON.parse(JSON.stringify(messages));
  messages.forEach((m, i) => {
    if (m?.[TURN]) copy[i][TURN] = m[TURN];
  });
  return copy;
}
function checkpointMessages(projected, wireMessages) {
  const range = ranges.get(projected);
  return range
    ? wireMessages.slice(0, range.index).concat(wireMessages.slice(range.index + range.count))
    : wireMessages;
}
function setDialoguePreset(state, preset) {
  state.depth = preset?.depth || 1;
  const messages = (preset?.messages || [])
    .filter((row) => row.enabled)
    .map(({ role, content }) => ({ role: role === 'custom' ? preset.customRole : role, content }));
  state.rows = guardMarkdownDataImagesForUpstream({ messages }).messages;
}
module.exports = {
  createDialogueRequest,
  consumeSystemTemplates,
  sealOrigins,
  cloneDialogueMessages,
  checkpointMessages,
  setDialoguePreset,
};
