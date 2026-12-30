'use strict';

const { TIMEGRAIN_SYNTHETIC_SYMBOL } = require('../../core/inject');
const { getTextContent } = require('../../core/identity');

function findTimeGrainTailMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.filter((m) => {
    if (!m || typeof m !== 'object') return false;
    if (m[TIMEGRAIN_SYNTHETIC_SYMBOL] === true) return true;
    return m.role === 'user' && /^\s*\[系统提示:\]\r?\n【岁月有痕·此刻状态】/.test(getTextContent(m.content));
  });
}

function findTimeGrainTailMessage(messages) {
  const list = findTimeGrainTailMessages(messages);
  return list.length > 0 ? list[list.length - 1] : null;
}

function getInjectedCombinedText(messages) {
  if (!Array.isArray(messages)) return '';
  const parts = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system') {
      parts.push(getTextContent(m.content));
    } else if (m[TIMEGRAIN_SYNTHETIC_SYMBOL] === true || (m.role === 'user' && /^\s*\[系统提示:\]\r?\n【岁月有痕·此刻状态】/.test(getTextContent(m.content)))) {
      parts.push(getTextContent(m.content));
    }
  }
  return parts.join('\n\n');
}

module.exports = {
  findTimeGrainTailMessages,
  findTimeGrainTailMessage,
  getInjectedCombinedText
};
