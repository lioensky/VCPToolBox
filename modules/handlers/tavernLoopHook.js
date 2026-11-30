'use strict';

/**
 * VCPTavern 全周期惰性钩子与工具循环观测模块。
 * 唯一职责：
 * 1. 把每步执行的工具（含 archery 与 normal）记录到请求独享的 tavernInteraction.observedTools；
 * 2. 提供 applyTavernPhase：在 post_preprocess / before_upstream / tool_loop 处按 shouldRunPhase(phase) O(1) 惰性触发 VCPTavern，
 *    无 JSON 规则订阅该周期时零开销直接返回原数组；有规则订阅时透传完整运行信号（model / source / recursionDepth / maxRecursion / budget / toolEvents）。
 */

function recordObservedTool(requestPreprocessorConfig, event) {
  const interaction = requestPreprocessorConfig?.tavernInteraction;
  if (!interaction || !event || !event.name) return;
  if (!Array.isArray(interaction.observedTools)) {
    interaction.observedTools = [];
  }
  interaction.observedTools.push({
    name: event.name,
    args: event.args && typeof event.args === 'object' ? event.args : {},
    success: event.success !== false,
    error: event.error || null,
    raw: event.raw,
    resultText: typeof event.resultText === 'string' ? event.resultText.slice(0, 4000) : undefined,
    archery: Boolean(event.archery),
  });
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
  toolEvents = undefined,
  loggerPrefix = '[VCP TavernPhase]',
}) {
  if (!pluginManager?.messagePreprocessors?.has('VCPTavern')) {
    return messages;
  }
  const tavernModule = pluginManager.messagePreprocessors.get('VCPTavern');
  if (typeof tavernModule?.shouldRunPhase === 'function' && !tavernModule.shouldRunPhase(phase)) {
    return messages;
  }
  try {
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
        ...(budget !== undefined && budget !== null ? { budget } : {}),
        ...(toolEvents !== undefined ? { toolEvents: Array.isArray(toolEvents) ? toolEvents : [] } : {}),
      },
    };
    const processed = await pluginManager.executeMessagePreprocessor('VCPTavern', messages, nextConfig);
    return Array.isArray(processed) ? processed : messages;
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
    toolEvents: Array.isArray(toolEvents) ? toolEvents : [],
    loggerPrefix,
  });
}

module.exports = {
  recordObservedTool,
  applyTavernPhase,
  applyTavernToolLoop,
};
