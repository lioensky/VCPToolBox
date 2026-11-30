'use strict';

/**
 * VCPTavern 全周期惰性钩子与工具循环观测模块。
 * 唯一职责：
 * 1. 安全提取并截断每步工具输出文本，将轻量事件记录到请求独享的 tavernInteraction.observedTools（不长持大体积 raw/base64）；
 * 2. 提供 applyTavernPhase：在 post_preprocess / before_upstream / tool_loop 处按 shouldRunPhase(phase, config) O(1) 惰性门先判再算，
 *    无 JSON 规则订阅该周期时连 getBudget 回调都不调用、零开销直接返回原数组；
 *    有规则改写消息数组时自动保留原数组上的非枚举元数据（如 OneRing 的 __oneRingMeta）。
 */

const MAX_RESULT_TEXT_LEN = 4000;
const MAX_ERROR_TEXT_LEN = 1000;

function preserveArrayMetadata(source, target) {
  if (!Array.isArray(source) || !Array.isArray(target) || source === target) {
    return target;
  }
  const descriptors = Object.getOwnPropertyDescriptors(source);
  for (const key of Object.keys(descriptors)) {
    if (key === 'length' || /^\d+$/.test(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      Object.defineProperty(target, key, descriptors[key]);
    }
  }
  return target;
}

function safeTruncateText(value, maxLen = MAX_RESULT_TEXT_LEN) {
  if (value === undefined || value === null) return '';
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value, (k, v) => {
        if ((k === 'url' || k === 'image_url') && typeof v === 'string' && v.startsWith('data:')) {
          return '[OmittedDataUrl]';
        }
        return v;
      });
    } catch {
      text = String(value);
    }
  }
  if (!text) return '';
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function extractToolResultText(result, maxLen = MAX_RESULT_TEXT_LEN) {
  if (!result) return '';
  if (typeof result === 'string') return safeTruncateText(result, maxLen);

  const chunks = [];
  let remaining = maxLen;
  const pushChunk = (rawText) => {
    if (remaining <= 0 || !rawText) return;
    const str = String(rawText).trim();
    if (!str) return;
    chunks.push(str.length > remaining ? str.slice(0, remaining) : str);
    remaining -= Math.min(str.length, remaining) + 1;
  };

  const parts = Array.isArray(result.contentForAI)
    ? result.contentForAI
    : (Array.isArray(result.content) ? result.content : null);
  if (parts) {
    for (const part of parts) {
      if (remaining <= 0) break;
      if (typeof part === 'string') {
        pushChunk(part);
      } else if (part && part.type === 'text' && typeof part.text === 'string') {
        pushChunk(part.text);
      }
    }
  }

  if (chunks.length === 0 && result.raw !== undefined && result.raw !== null) {
    pushChunk(safeTruncateText(result.raw, remaining));
  }
  if (chunks.length === 0 && result.error) {
    pushChunk(safeTruncateText(result.error, remaining));
  }
  return chunks.join('\n');
}

function buildCompactToolEvent(event) {
  if (!event || !event.name) return null;
  const resultText = typeof event.resultText === 'string'
    ? safeTruncateText(event.resultText, MAX_RESULT_TEXT_LEN)
    : (event.raw !== undefined ? safeTruncateText(event.raw, MAX_RESULT_TEXT_LEN) : undefined);
  return {
    name: event.name,
    args: event.args && typeof event.args === 'object' ? event.args : {},
    success: event.success !== false,
    error: event.error ? safeTruncateText(event.error, MAX_ERROR_TEXT_LEN) : null,
    resultText: resultText || undefined,
    archery: Boolean(event.archery),
  };
}

function recordObservedTool(requestPreprocessorConfig, event) {
  const interaction = requestPreprocessorConfig?.tavernInteraction;
  if (!interaction || !event || !event.name) return;
  if (!Array.isArray(interaction.observedTools)) {
    interaction.observedTools = [];
  }
  const compact = buildCompactToolEvent(event);
  if (compact) interaction.observedTools.push(compact);
}

async function applyTavernPhase({
  pluginManager,
  phase,
  messages,
  requestPreprocessorConfig,
  requestId = null,
  model = null,
  requestedModel = null,
  source = null,
  isFlowlock = undefined,
  recursionDepth = undefined,
  maxRecursion = undefined,
  budget = undefined,
  getBudget = null,
  toolEvents = undefined,
  loggerPrefix = '[VCP TavernPhase]',
}) {
  if (!pluginManager?.messagePreprocessors?.has('VCPTavern')) {
    return messages;
  }
  const tavernModule = pluginManager.messagePreprocessors.get('VCPTavern');
  if (typeof tavernModule?.shouldRunPhase === 'function' && !tavernModule.shouldRunPhase(phase, requestPreprocessorConfig)) {
    return messages;
  }
  try {
    const resolvedBudget = (budget !== undefined && budget !== null)
      ? budget
      : (typeof getBudget === 'function' ? getBudget() : undefined);
    const compactToolEvents = Array.isArray(toolEvents)
      ? toolEvents.map(buildCompactToolEvent).filter(Boolean)
      : undefined;

    const prevCtx = requestPreprocessorConfig?.tavernContext || {};
    const nextConfig = {
      ...(requestPreprocessorConfig || {}),
      tavernContext: {
        ...prevCtx,
        phase,
        requestId: requestId || prevCtx.requestId || null,
        model: model || prevCtx.model || null,
        requestedModel: requestedModel || prevCtx.requestedModel || prevCtx.model || null,
        source: source || prevCtx.source || 'chat',
        ...(isFlowlock !== undefined ? { isFlowlock: Boolean(isFlowlock) } : {}),
        ...(recursionDepth !== undefined ? { recursionDepth } : {}),
        ...(maxRecursion !== undefined ? { maxRecursion } : {}),
        ...(resolvedBudget !== undefined && resolvedBudget !== null ? { budget: resolvedBudget } : {}),
        ...(compactToolEvents !== undefined ? { toolEvents: compactToolEvents } : {}),
      },
    };
    const processed = await pluginManager.executeMessagePreprocessor('VCPTavern', messages, nextConfig);
    if (Array.isArray(processed)) {
      return preserveArrayMetadata(messages, processed);
    }
    return messages;
  } catch (error) {
    console.error(`${loggerPrefix} Error in ${phase} preprocessor VCPTavern:`, error);
    return messages;
  }
}

async function applyTavernToolLoop({
  pluginManager,
  messages,
  requestPreprocessorConfig,
  requestId = null,
  model = null,
  recursionDepth = 0,
  maxRecursion = 0,
  budget = null,
  getBudget = null,
  toolEvents = [],
  loggerPrefix = '[VCP ToolLoop]',
}) {
  return applyTavernPhase({
    pluginManager,
    phase: 'tool_loop',
    messages,
    requestPreprocessorConfig,
    requestId,
    model,
    recursionDepth,
    maxRecursion,
    budget,
    getBudget,
    toolEvents: Array.isArray(toolEvents) ? toolEvents : [],
    loggerPrefix,
  });
}

module.exports = {
  preserveArrayMetadata,
  extractToolResultText,
  recordObservedTool,
  applyTavernPhase,
  applyTavernToolLoop,
};
