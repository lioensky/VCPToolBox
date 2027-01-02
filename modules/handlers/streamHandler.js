// modules/handlers/streamHandler.js
const { StringDecoder } = require('string_decoder');
const vcpInfoHandler = require('../../vcpInfoHandler.js');
const contextBudget = require('../contextBudget.js');
const finalContextStore = require('../finalContextStore.js');
const roleDivider = require('../roleDivider.js');
const { formatToolResultBatch, projectToolBatchForUpstream, buildToolPayloadMessage } = require('../toolResultBatch.js');
const { serializeRefreshParts } = require('../ragRefreshPolicy');
const { buildInputAudit } = require('../inputAudit');
const { NATIVE_CALL_ID, collectStreamToolCalls, admitNativeCalls, rejectionNotice, buildNativeToolMessages } = require('../nativeToolLoop');
const protocolCorrection = require('../vcpLoop/protocolCorrection');
const { gateBusyAt } = require('../vcpLoop/breakpointCompaction');

const { INCOMPLETE_REASONS, buildIncompleteFields } = require('../vcpIncomplete');
const { stripConsumedHeavyInlineMedia } = require('../mediaPartUtils');
const {
  extractReasoningText,
  removeReasoningFields,
  normalizeReasoningTag,
  shouldConvertReasoningForModel
} = require('../reasoningContentAdapter.js');

async function streamUpstreamErrorAndEnd(res, nextAiAPIResponse, originalModel, label = 'Tool Loop') {
  let errorBodyText = '';
  try {
    errorBodyText = await nextAiAPIResponse.text();
  } catch (e) {
    errorBodyText = e.message || '';
  }
  const status = nextAiAPIResponse.status;
  console.error(`[StreamHandler Upstream Error] (${label}) Upstream returned status ${status}: ${errorBodyText}`);

  if (!res.writableEnded && !res.destroyed) {
    let readableError = errorBodyText;
    try {
      const parsed = JSON.parse(errorBodyText);
      if (parsed?.error?.message) {
        readableError = parsed.error.message;
      } else if (parsed?.message) {
        readableError = parsed.message;
      }
    } catch (_) {}

    const errorContent = `\n\n> [!WARNING]\n> **上游API错误 (HTTP ${status})**: ${readableError || nextAiAPIResponse.statusText || '未知错误'}\n`;
    try {
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl-VCP-tool-upstream-error-${Date.now()}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: originalModel || 'unknown',
        ...buildIncompleteFields(INCOMPLETE_REASONS.UPSTREAM_HTTP_ERROR, {
          upstreamStatus: status,
          retriesExhausted: true
        }),
        choices: [{ index: 0, delta: { content: errorContent }, finish_reason: 'stop' }],
      })}\n\n`);
      res.write('data: [DONE]\n\n', () => {
        try { res.end(); } catch (e) { }
      });
    } catch (writeErr) {
      console.error('[StreamHandler Upstream Error] Failed to write error to stream:', writeErr.message);
      try { res.end(); } catch (e) { }
    }
  }
}

class StreamHandler {
  constructor(context) {
    this.context = context;
    this.config = context; // 兼容旧代码中的解构
  }

  async handle(req, res, firstAiAPIResponse) {
    const {
      apiUrl,
      apiKey,
      pluginManager,
      writeDebugLog,
      writeChatLog,
      webSocketServer,
      DEBUG_MODE,
      SHOW_VCP_OUTPUT,
      maxVCPLoopStream,
      apiRetries,
      apiRetryDelay,
      RAGMemoRefresh,
      enableRoleDivider,
      enableRoleDividerInLoop,
      roleDividerIgnoreList,
      roleDividerSwitches,
      roleDividerScanSwitches,
      roleDividerRemoveDisabledTags,
      touchRequestActivity,
      toolExecutor,
      ToolCallParser,
      abortController,
      originalBody,
      clientIp,
      _refreshRagBlocksIfNeeded,
      fetchWithRetry,
      vcpToolUseForbidden,
      apiConnectionTimeoutMs,
      semanticModelFallbackCandidates,
      oneRingResponseMeta,
      budgetGuard,
      shouldProcessMedia,
      shouldProcessMediaPlus,
      isTextOnlyForceTranslateModel,
      requestPreprocessorConfig,
      reasoningToContentEnabled: reasoningToContentGloballyEnabled,
      reasoningToContentTag,
      reasoningToContentModels
    } = this.context;

    const shouldShowVCP = SHOW_VCP_OUTPUT || this.context.forceShowVCP;
    const reasoningToContentEnabled = shouldConvertReasoningForModel(
      originalBody.model,
      reasoningToContentGloballyEnabled,
      reasoningToContentModels
    );
    const reasoningTag = normalizeReasoningTag(reasoningToContentTag);
    const id = originalBody.requestId || originalBody.messageId;

    const waitForHandoff = async () => {
      console.log(`[Handoff] WAITING: requestId=${id}. 工具回执已发送；因 ready 暂缓下一轮上游 AI 请求，等待 Interrupt 或 cancel（最多2秒），尚未向 AI 派发。`);
      try {
        await this.context.handoffGate.wait();
      } catch (error) {
        if (error.name === 'AbortError') {
          console.log(`[Handoff] STOPPED before dispatch: requestId=${id}. ready 等待期间收到中止信号，本轮工具结果未触发下一次上游 AI 请求。`);
        }
        throw error;
      }
      if (!abortController.signal.aborted && !res.writableEnded && !res.destroyed) {
        console.log(`[Handoff] RESUMING: requestId=${id}. 预约已取消或等待超时，恢复下一轮上游 AI 请求派发。`);
      }
    };

    let currentMessagesForLoop = originalBody.messages ? JSON.parse(JSON.stringify(originalBody.messages)) : [];
    let recursionDepth = 0;
    // 来源只跟随消息对象，不写入历史或模型请求。
    const receipts = new WeakMap();
    let sentBody = this.context.initialRequestBody ?? projectToolBatchForUpstream(originalBody);
    const appendReceipts = (messages, groups) => {
      for (const message of messages) {
        const matched = message.role === 'tool' ? groups.filter(g => g.callId === message.tool_call_id) : groups;
        receipts.set(message, { round: recursionDepth + 1, groups: matched.map(g => ({ name: g.name })) });
      }
      currentMessagesForLoop.push(...messages);
    };
    const maxRecursion = maxVCPLoopStream || 5;
    const maxCorrectionRetries = protocolCorrection.getMaxCorrectionRetries(this.context.maxProtocolCorrectionRetries);
    let correctionRetries = 0;
    let currentAIContentForLoop = '';
    let chatLogs = [];
    let oneRingAssistantTurnParts = [];
    let validUpstreamTurns = true;
    let prevValidUpstreamTurns = true;
    let completed = false;
    let upstreamIdleTimedOut = false;

    const containsImageUrlPart = (content) => Array.isArray(content) &&
      content.some(part => part?.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string');

    const maybeTranslateToolPayloadMedia = async (content) => {
      if (!containsImageUrlPart(content)) return content;

      const shouldTranslateToolMedia = shouldProcessMedia || isTextOnlyForceTranslateModel;
      if (!shouldTranslateToolMedia) return content;

      const processorName = pluginManager.messagePreprocessors.has('MultiModalProcessor')
        ? 'MultiModalProcessor'
        : 'ImageProcessor';
      if (!pluginManager.messagePreprocessors.has(processorName)) {
        if (DEBUG_MODE) console.warn(`[VCP Stream Loop] Tool payload contains image_url, but ${processorName} is unavailable. Forwarding original payload.`);
        return content;
      }

      const originalImageParts = content.filter(part => part?.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string');
      const payloadMessage = { role: 'user', content: JSON.parse(JSON.stringify(content)) };

      if (DEBUG_MODE) {
        console.log(`[VCP Stream Loop] Translating tool-returned image_url content via ${processorName}. textOnly=${!!isTextOnlyForceTranslateModel}, plus=${!!shouldProcessMediaPlus}`);
      }

      let translatedMessages;
      try {
        translatedMessages = await pluginManager.executeMessagePreprocessor(
          processorName,
          [payloadMessage],
          requestPreprocessorConfig || {}
        );
      } catch (pluginError) {
        console.error(`[VCP Stream Loop] Error translating tool-returned media via ${processorName}:`, pluginError);
        return content;
      }

      const translatedContent = translatedMessages?.[0]?.content;
      if (!Array.isArray(translatedContent)) return content;

      if (shouldProcessMediaPlus && !isTextOnlyForceTranslateModel) {
        const translatedWithoutImages = translatedContent.filter(part => part?.type !== 'image_url');
        return [
          ...translatedWithoutImages,
          ...JSON.parse(JSON.stringify(originalImageParts))
        ];
      }

      return translatedContent;
    };

    // 辅助函数：处理 AI 响应流 (优化版：直通转发 + 后台解析 + chunk 空闲超时保护)
    const readAIResponseStream = async (aiResponse, requestKind, { allowEarlyRetry = false } = {}) => {
      let auditSent = false;
      if (!res.writableEnded && !res.destroyed) {
        try {
          this.context.loopCompaction?.sendNoticeOnce?.(vcp_checkpoint => {
            res.write(`data: ${JSON.stringify({ object: 'chat.completion.chunk', model: originalBody.model,
              choices: [{ index: 0, delta: {}, finish_reason: null }], vcp_checkpoint })}\n\n`);
          });
        } catch { /* 通知失败不影响正文，接续时可重试 */ }
      }
      return new Promise((resolve, reject) => {
        const decoder = new StringDecoder('utf8');
        let collectedContentThisTurn = '';
        let sseLineBuffer = '';
        let streamAborted = false;
        let keepAliveTimer = null;
        let chunkIdleTimer = null;
        let toolTailTimer = null;
        let streamSettled = false;
        const TOOL_TAIL_TIMEOUT_MS = 15000;
        const configuredIdleTimeout = Number(process.env.STREAM_CHUNK_IDLE_TIMEOUT_MS);
        const CHUNK_IDLE_TIMEOUT = Number.isFinite(configuredIdleTimeout) && configuredIdleTimeout > 0 ? configuredIdleTimeout : 90000; // 默认 90 秒（可通过 STREAM_CHUNK_IDLE_TIMEOUT_MS 配置）
        // ── 内容静默告警 ──────────────────────────────────────
        // chunkIdleTimer 挂在网络字节层：任何字节（空 delta、keepalive、role 包）
        // 都会重置它，因此它只能发现「连接断了」，发现不了「连接活着但模型不吐字」。
        // 这里换一个语义：只有真正的正文或思考内容到达才重置。
        // 静默超时不掐流，只向客户端追加一条可见提示，让用户知道可以停下来重发。
        let contentSilenceTimer = null;
        let contentSilenceWarned = false;
        const configuredSilence = Number(process.env.STREAM_CONTENT_SILENCE_MS);
        const CONTENT_SILENCE = Number.isFinite(configuredSilence) && configuredSilence > 0 ? configuredSilence : 120000; // 默认 120 秒
        let message = { content: '', reasoning_content: '' };
        let clientReasoningBlockOpen = false;
        let clientReasoningEndsWithNewline = false;

        let finishReason = null;
        let nativeFinishReason = null;
        let malformedFunctionCall = false;
        let malformedReason = null;
        let sawDone = false;
        let invalidPayload = false;
        let hasPayloadError = false;
        let upstreamEnded = false;
        let sawNativeToolCall = false;
        let nativeToolCallCommitted = false;
        let ownedNativeTurn = null;
        let invalidOwnedNativeTurn = false;
        let nativeRejection = null;
        const nativeToolFrames = [];
        // Client-owned FC is committed only after upstream validation. Keep
        // standalone usage (including its input audit) behind that same turn's
        // terminal choice. Internal usage observation remains immediate.
        const deferredUsageFrames = [];
        const MAX_DEFERRED_USAGE_BYTES = 256 * 1024;
        let deferredUsageBytes = 0;
        let usagePassthrough = false;
        const flushDeferredUsage = () => {
          const frames = deferredUsageFrames.splice(0);
          deferredUsageBytes = 0;
          for (const frame of frames) {
            if (res.destroyed || res.writableEnded || abortController?.signal.aborted) return;
            res.write(frame);
          }
        };
        const deferClientUsage = payload => {
          if (this.context.ownsNativeVcpTools || !nativeToolFrames.length ||
              usagePassthrough || invalidPayload || payload?.error ||
              !payload?.usage || typeof payload.usage !== 'object') return false;
          const frame = 'data: ' + JSON.stringify(payload) + '\n\n';
          const size = Buffer.byteLength(frame);
          // Bound temporary retention without dropping accounting or rejecting FC.
          if (deferredUsageBytes + size > MAX_DEFERRED_USAGE_BYTES ||
              deferredUsageFrames.length >= 64) {
            usagePassthrough = true;
            flushDeferredUsage();
            return false;
          }
          deferredUsageFrames.push(frame);
          deferredUsageBytes += size;
          return true;
        };
        let previewOpen = false;
        const preview = parts => {
          if (!this.context.ownsNativeVcpTools || !(this.context.explicitlyHostedNativeFc || process.env.VCP_FC_FORWARD_TO_CLIENT === 'true') || res.destroyed || res.writableEnded || abortController?.signal.aborted) return;
          previewOpen = !!parts;
          res.write(`data: ${JSON.stringify({ object: 'chat.completion.chunk', model: originalBody.model, choices: [], vcp_fc_preview: parts })}\n\n`);
        };
        const MAX_NATIVE_TOOL_BYTES = 4 * 1024 * 1024;
        let nativeToolBytes = 0;
        let nativeToolOverflow = false;
        let sawErrorPayload = false;
        let anchoredToolEndOffset = -1;
        let hasForwardedVisibleOutput = false;
        let earlyRetryableFailure = null;
        let earlyStreamReadError = null;
        const deferredEarlyErrorFrames = [];

        const hasValidToolAnchorEligible = () => {
          if (ToolCallParser.endsWithCompleteToolRequest?.(collectedContentThisTurn) === true) return true;
          if (anchoredToolEndOffset <= 0 || collectedContentThisTurn.length < anchoredToolEndOffset) return false;
          const tail = collectedContentThisTurn.slice(anchoredToolEndOffset);
          if (tail.includes('<')) return false;
          const nonWsLen = tail.replace(/\s+/g, '').length;
          return nonWsLen < 64 || Boolean(ToolCallParser.isDegradedToolTail?.(tail));
        };

        const result = () => {
          const firstSettle = !streamSettled;
          streamSettled = true;
          // Rejected or interrupted turns never transfer pending FC to the
          // client. Preserve already observed usage where delivery is possible.
          if (!nativeToolCallCommitted && deferredUsageFrames.length) {
            try { flushDeferredUsage(); } catch { streamAborted = true; }
          }
          if (toolTailTimer) { clearTimeout(toolTailTimer); toolTailTimer = null; }
          if (chunkIdleTimer) { clearTimeout(chunkIdleTimer); chunkIdleTimer = null; }
          if (contentSilenceTimer) { clearTimeout(contentSilenceTimer); contentSilenceTimer = null; }
          if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
          if (firstSettle && !streamAborted && !sawNativeToolCall && collectedContentThisTurn.trim().length === 0) {
            console.warn(
              `[VCP Stream Empty] requestId=${id || 'unknown'} model=${originalBody?.model || 'unknown'} ` +
              `status=${aiResponse?.status ?? 'unknown'} finishReason=${finishReason || 'none'} ` +
              `nativeFinishReason=${nativeFinishReason || 'none'} sawDone=${sawDone} ` +
              `reasoningChars=${message.reasoning_content.length} invalidPayload=${invalidPayload} malformedFC=${malformedFunctionCall}`
            );
          }
          const hasNativeToolCompletion = nativeToolCallCommitted || ownedNativeTurn !== null;
          return {
            // 没有收到 finish_reason 和 [DONE] 流就结束了，且不是用户停止、也不是上游报错。
            endedEarly: !finishReason && !sawDone && !sawErrorPayload && !abortController?.signal.aborted,
            content: collectedContentThisTurn, message, malformedFunctionCall, malformedReason,
            streamAborted, hasPayloadError, sawNativeToolCall: nativeToolCallCommitted,
            flushNativeUsage: nativeToolCallCommitted && deferredUsageFrames.length
              ? flushDeferredUsage : undefined,
            ownedNativeTurn, invalidOwnedNativeTurn, nativeRejection,
            finishReason, nativeFinishReason,
            hasForwardedVisibleOutput, earlyRetryableFailure, earlyStreamReadError, deferredEarlyErrorFrames,
            completed: !streamAborted && !invalidPayload && aiResponse.ok && (
              (collectedContentThisTurn.trim().length > 0 &&
                (finishReason === 'stop' || (!finishReason && sawDone))) ||
              hasNativeToolCompletion
            )
          };
        };
        const observePayload = (parsedData) => {
          // 首个上游调用的 usage 就是「最终上下文」快照那份请求体的真实计数。
          if (requestKind === 'initial' && parsedData?.usage) finalContextStore.recordUpstreamUsage(id, parsedData.usage);
          // 每一轮的真实用量都用来校准下一轮的预算估算。
          if (parsedData?.usage) budgetGuard?.noteUsage(parsedData.usage, aiResponse?.vcpAttemptModel);
          // 纠偏请求未登记 noteSent，不能把它的用量结算到当前正式快照。
          if (requestKind !== 'recovery') this.context.loopCompaction?.noteUsage(parsedData?.usage);
          if (parsedData?.error) {
            sawErrorPayload = true;
            invalidPayload = true;
            hasPayloadError = true;
          }
          const choice = parsedData?.choices?.[0];
          const matchedMalformedReason = [choice?.native_finish_reason, choice?.finish_reason]
            .find(reason => typeof reason === 'string' && ['malformed_function_call', 'malformed_response'].includes(reason.toLowerCase()));
          if (matchedMalformedReason) {
            malformedFunctionCall = true;
            malformedReason = matchedMalformedReason.toUpperCase();
            invalidPayload = true;
          }
          const delta = choice?.delta;
          const msg = choice?.message;
          if (
            (this.context.ownsNativeVcpTools && [delta, msg].some(p => p?.tool_calls != null && !Array.isArray(p.tool_calls))) ||
            (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) ||
            delta?.function_call ||
            (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) ||
            msg?.function_call ||
            ['tool_calls', 'function_call'].includes(choice?.finish_reason)
          ) {
            sawNativeToolCall = true;
          }
          const reason = parsedData?.choices?.[0]?.finish_reason;
          if (reason) finishReason = reason;
          const nativeReason = parsedData?.choices?.[0]?.native_finish_reason;
          if (nativeReason) nativeFinishReason = nativeReason;
        };

        const appendDelta = (delta) => {
          const hasContentDelta = Boolean(delta && delta.content);
          if (hasContentDelta) {
            collectedContentThisTurn += delta.content;
            message.content += delta.content;
          }

          const reasoningText = extractReasoningText(delta);
          if (reasoningText) {
            // 推理内容只保留在日志字段中，绝不混入 collectedContentThisTurn。
            // 客户端展示转换在独立副本上进行，避免进入 VCP Loop、OneRing 和日记。
            message.reasoning_content += reasoningText;
          }
          if (hasContentDelta || reasoningText) {
            refreshToolTailTimer(hasContentDelta);
            // 真正的模型产出：重置内容静默计时，并解除已告警状态（后续再静默可再次提示）
            contentSilenceWarned = false;
            armContentSilence();
          }
        };

        const transformParsedDataForClient = (parsedData) => {
          if (!parsedData || typeof parsedData !== 'object') return parsedData;

          if (!reasoningToContentEnabled) return parsedData;
          const transformed = JSON.parse(JSON.stringify(parsedData));
          const choice = transformed.choices?.[0];
          const delta = choice?.delta;
          if (!delta || typeof delta !== 'object') return transformed;

          const reasoningText = extractReasoningText(delta);
          const visibleContent = typeof delta.content === 'string' ? delta.content : '';
          let clientContent = '';

          if (reasoningText) {
            if (!clientReasoningBlockOpen) {
              clientContent += `<${reasoningTag}>\n`;
              clientReasoningBlockOpen = true;
            }
            clientContent += reasoningText;
            clientReasoningEndsWithNewline = /(?:\r\n|\r|\n)$/.test(reasoningText);
          }

          // 正文与推理同 chunk 出现时，先规范闭合思考块，再输出正文。
          if (visibleContent && clientReasoningBlockOpen) {
            clientContent += `${clientReasoningEndsWithNewline ? '' : '\n'}</${reasoningTag}>\n`;
            clientReasoningBlockOpen = false;
            clientReasoningEndsWithNewline = false;
          }
          clientContent += visibleContent;

          // 上游明确结束但没有正文时，也必须规范补齐闭合标签。
          if (choice.finish_reason && clientReasoningBlockOpen) {
            clientContent += `${clientReasoningEndsWithNewline ? '' : '\n'}</${reasoningTag}>\n`;
            clientReasoningBlockOpen = false;
            clientReasoningEndsWithNewline = false;
          }

          removeReasoningFields(delta);
          if (clientContent) {
            delta.content = clientContent;
          } else if (Object.prototype.hasOwnProperty.call(delta, 'content')) {
            delete delta.content;
          }

          return transformed;
        };

        // Defer only FC data and its terminal choice; visible text still streams immediately.
        const forwardClientPayload = (parsedData) => {
          if (!hasPayloadError && !sawNativeToolCall &&
              parsedData?.choices?.[0]?.finish_reason === 'content_filter' &&
              !collectedContentThisTurn.trim() && !message.reasoning_content &&
              /hydrogen/i.test(aiResponse?.vcpAttemptModel || originalBody?.model || '')) {
            console.warn(`[VCP Stream Recovery] requestId=${id || 'unknown'} Hydrogen 空 content_filter，按上游 MALFORMED_FUNCTION_CALL 映射处理。`);
            malformedFunctionCall = true;
            malformedReason = 'MALFORMED_FUNCTION_CALL';
            invalidPayload = true;
            return;
          }
          let transformed = transformParsedDataForClient(parsedData);
          if (transformed && typeof transformed === 'object' && !Array.isArray(transformed)) {
            if ('vcp_checkpoint' in transformed || 'vcp_input_audit' in transformed) {
              transformed = { ...transformed };
              delete transformed.vcp_checkpoint;
              delete transformed.vcp_input_audit;
            }
            if (!auditSent && transformed.usage && typeof transformed.usage === 'object') {
              auditSent = true;
              try {
                transformed = { ...transformed, vcp_input_audit: buildInputAudit(sentBody, receipts) };
              } catch { /* 保留原始用量和正文 */ }
            }
          }
          // A later usage must never overtake an already queued one, even
          // when accompanied by visible content or an upstream error.
          if (deferredUsageFrames.length && transformed?.usage &&
              (invalidPayload || transformed.error || !nativeToolFrames.length ||
               (transformed.choices != null && !Array.isArray(transformed.choices)))) {
            flushDeferredUsage();
          }
          if (transformed?.choices == null && deferClientUsage(transformed)) return;
          if (!Array.isArray(transformed?.choices) || !sawNativeToolCall) {
            res.write(`data: ${JSON.stringify(transformed)}\n`);
            return;
          }

          const immediate = [];
          const pending = [];
          for (const choice of transformed.choices) {
            const fc = { index: choice.index };
            const visible = { ...choice };
            for (const key of ['delta', 'message']) {
              const payload = choice[key];
              if (!payload || typeof payload !== 'object') continue;
              const { tool_calls, function_call, ...rest } = payload;
              if (tool_calls !== undefined || function_call !== undefined) {
                fc[key] = {
                  ...(tool_calls !== undefined ? { tool_calls } : {}),
                  ...(function_call !== undefined ? { function_call } : {})
                };
                visible[key] = rest;
              }
            }

            if (choice.finish_reason && ['tool_calls', 'function_call', 'stop'].includes(choice.finish_reason)) {
              fc.finish_reason = choice.finish_reason;
              visible.finish_reason = null;
              if (visible.native_finish_reason != null) {
                fc.native_finish_reason = visible.native_finish_reason;
                delete visible.native_finish_reason;
              }
            }
            if (Object.keys(fc).length > 1) {
              fc.delta ??= {};
              fc.finish_reason ??= null;
              pending.push(fc);
              if (Object.keys(visible.delta || visible.message || {}).length > 0) immediate.push(visible);
            } else {
              immediate.push(visible);
            }
          }

          if (pending.length && !nativeToolOverflow) {
            const frame = `data: ${JSON.stringify({ ...transformed, usage: undefined, vcp_input_audit: undefined, choices: pending })}\n\n`;
            nativeToolBytes += Buffer.byteLength(frame);
            if (nativeToolBytes > MAX_NATIVE_TOOL_BYTES) {
              nativeToolOverflow = true;
              invalidPayload = true;
              nativeToolFrames.length = 0;
            } else {
              nativeToolFrames.push(frame);
              const fc = pending.find(c => (c.index ?? 0) === 0);
              const parts = fc?.message?.tool_calls ?? fc?.delta?.tool_calls;
              if (Array.isArray(parts) && parts.length) preview({
                parts: parts.map((p, i) => ({ index: p?.index ?? (fc.message ? i : undefined),
                  id: typeof p?.id === 'string' ? p.id : undefined,
                  name: p?.function?.name, arguments: p?.function?.arguments })), replace: !!fc.message
              });
            }
          }
          if (immediate.length || !pending.length || transformed.usage) {
            const visible = { ...transformed, choices: immediate };
            if (!immediate.length && deferClientUsage(visible)) return;
            if (immediate.length && deferredUsageFrames.length && visible.usage) {
              // Only accounting moves; never replay the visible delta or
              // duplicate unrelated extension fields in a statistics frame.
              const { id, object, created, model, system_fingerprint,
                usage, vcp_input_audit } = visible;
              if (deferClientUsage({ id, object, created, model, system_fingerprint,
                  choices: [], usage, vcp_input_audit })) {
                delete visible.usage;
                delete visible.vcp_input_audit;
              } else if (deferredUsageFrames.length) {
                flushDeferredUsage();
              }
            }
            if (immediate.some(c => Boolean(c?.delta?.content || c?.message?.content))) {
              hasForwardedVisibleOutput = true;
            }
            res.write(`data: ${JSON.stringify(visible)}\n`);
          }
        };

        const commitNativeToolFrames = () => {
          if (!nativeToolFrames.length || !sawNativeToolCall || invalidPayload || streamAborted ||
              abortController?.signal.aborted || !aiResponse.ok || res.writableEnded || res.destroyed ||
              !(['tool_calls', 'function_call', 'stop'].includes(finishReason) || (!finishReason && sawDone))) return;
          if (this.context.ownsNativeVcpTools) {
            const rawEntries = collectStreamToolCalls(nativeToolFrames);
            const batch = admitNativeCalls(rawEntries, name => !!pluginManager?.getPlugin?.(name));
            const { calls, normalized } = batch;
            const notice = rejectionNotice(batch, originalBody);
            const canPotentiallyRetryAllRejected =
              !calls.length &&
              batch.rejected.length > 0 &&
              !vcpToolUseForbidden &&
              typeof fetchWithRetry === 'function' &&
              correctionRetries < maxCorrectionRetries &&
              !ToolCallParser.endsWithCompleteToolRequest?.(collectedContentThisTurn);
            if (notice && !canPotentiallyRetryAllRejected) res.write(`data: ${JSON.stringify({ object:'chat.completion.chunk', model:originalBody.model, choices:[{ index:0, delta:{content:notice}, finish_reason:null }] })}\n\n`);
            if (batch.rejected.length > 0) {
              nativeRejection = {
                notice,
                noticeEmitted: Boolean(notice && !canPotentiallyRetryAllRejected),
                rejected: batch.rejected,
                acceptedCount: calls.length,
                diagnostics: protocolCorrection.diagnoseNativeBatch(rawEntries, batch, pluginManager)
              };
            }
            if (!calls.length) {
              invalidOwnedNativeTurn = !ToolCallParser.endsWithCompleteToolRequest?.(collectedContentThisTurn);
              invalidPayload = invalidOwnedNativeTurn;
              return;
            }
            previewOpen = false;
            ownedNativeTurn = { calls, normalized };
            if (this.context.explicitlyHostedNativeFc || process.env.VCP_FC_FORWARD_TO_CLIENT === 'true') {
              res.write(`data: ${JSON.stringify({
                object: 'chat.completion.chunk',
                model: originalBody.model,
                choices: [{ index: 0, delta: {
                  tool_calls: calls.map((call, index) => ({ ...call, index })),
                  vcp_tool_calls_complete: true,
                }, finish_reason: null }],
              })}\n\n`);
            }
            return;
          }
          for (const frame of nativeToolFrames) res.write(frame);
          nativeToolCallCommitted = true;
          hasForwardedVisibleOutput = true;
        };
        const writeClientReasoningCloseChunk = () => {
          if (!reasoningToContentEnabled || !clientReasoningBlockOpen || res.writableEnded || res.destroyed) {
            return;
          }

          const closePrefix = clientReasoningEndsWithNewline ? '' : '\n';
          clientReasoningBlockOpen = false;
          clientReasoningEndsWithNewline = false;
          const closePayload = {
            id: `chatcmpl-VCP-reasoning-close-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody.model || 'unknown',
            choices: [{
              index: 0,
              delta: { content: `${closePrefix}</${reasoningTag}>\n` },
              finish_reason: null
            }]
          };
          res.write(`data: ${JSON.stringify(closePayload)}\n\n`);
        };
        const canTakeToolTail = () =>
          !streamSettled && !streamAborted && !hasPayloadError && aiResponse.ok &&
          !vcpToolUseForbidden && !abortController?.signal.aborted &&
          !res.writableEnded && !res.destroyed &&
          (!finishReason || ['stop', 'tool_calls', 'function_call'].includes(finishReason) || malformedFunctionCall) &&
          !sseLineBuffer.trim() &&
          hasValidToolAnchorEligible();

        const takeToolTail = (reason) => {
          if (!canTakeToolTail()) return false;
          streamSettled = true;
          if (anchoredToolEndOffset > 0 && collectedContentThisTurn.length > anchoredToolEndOffset) {
            const dropped = collectedContentThisTurn.length - anchoredToolEndOffset;
            collectedContentThisTurn = collectedContentThisTurn.slice(0, anchoredToolEndOffset);
            message.content = collectedContentThisTurn;
            if (dropped > 0) {
              console.warn(`[VCP Stream ToolTail] requestId=${id || 'unknown'} 剥离工具块闭合后的无进展尾部 ${dropped} 字符`);
            }
          }
          if (toolTailTimer) clearTimeout(toolTailTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (contentSilenceTimer) { clearTimeout(contentSilenceTimer); contentSilenceTimer = null; }
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          abortController?.signal.removeEventListener('abort', abortHandler);
          writeClientReasoningCloseChunk();
          console.warn(`[VCP Stream ToolTail] requestId=${id || 'unknown'} reason=${reason}；完整工具尾部接管，关闭旧上游流并继续 ToolLoop。`);
          aiResponse.body?.destroy();
          resolve({ ...result(), malformedFunctionCall: false, completed: true });
          return true;
        };

        const refreshToolTailTimer = (hasContentDelta = true) => {
          if (streamSettled || vcpToolUseForbidden) {
            if (toolTailTimer) { clearTimeout(toolTailTimer); toolTailTimer = null; }
            return;
          }
          // 仅收到推理增量而工具尾计时已在倒计时时，不清除/不续命原计时器 (#833)
          if (!hasContentDelta && toolTailTimer) return;

          if (ToolCallParser.endsWithCompleteToolRequest?.(collectedContentThisTurn) === true) {
            const latestEnd = ToolCallParser.findLastValidToolBlockEnd?.(collectedContentThisTurn) ?? collectedContentThisTurn.trimEnd().length;
            if (latestEnd > anchoredToolEndOffset || !toolTailTimer) {
              anchoredToolEndOffset = latestEnd;
              if (toolTailTimer) clearTimeout(toolTailTimer);
              toolTailTimer = setTimeout(() => takeToolTail('tool_tail_idle_15s'), TOOL_TAIL_TIMEOUT_MS);
            }
            // latestEnd === anchoredToolEndOffset 表示仅追加了空白，保持原定时器不续期
            return;
          }

          if (anchoredToolEndOffset > 0 && collectedContentThisTurn.length >= anchoredToolEndOffset) {
            const tail = collectedContentThisTurn.slice(anchoredToolEndOffset);
            const hasSubstantialNormalText = !tail.includes('<') &&
              tail.replace(/\s+/g, '').length >= 64 &&
              !ToolCallParser.isDegradedToolTail?.(tail);
            if (tail.includes('<') || hasSubstantialNormalText) {
              anchoredToolEndOffset = -1;
              if (toolTailTimer) { clearTimeout(toolTailTimer); toolTailTimer = null; }
            }
            // 否则为短碎字或空白/重复噪声，保留已在运行的 15s 接管计时器
            return;
          }

          if (toolTailTimer) {
            clearTimeout(toolTailTimer);
            toolTailTimer = null;
          }
        };

        // 🌟 核心修复：注入 SSE 幽灵心跳保活，防止上游卡顿时浏览器假死
        keepAliveTimer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.write(': vcp-keepalive\n\n');
            } catch (e) {
              // Ignore errors
            }
          }
        }, 5000); // 5秒发一次心跳

        // 🌟 新增：chunk 级空闲超时保护
        // 如果连续 CHUNK_IDLE_TIMEOUT 毫秒未收到任何上游 data chunk，
        // 则判定上游流已冻结，主动中止并 resolve，防止无限挂起
        const resetChunkIdleTimer = () => {
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (contentSilenceTimer) { clearTimeout(contentSilenceTimer); contentSilenceTimer = null; }
          chunkIdleTimer = setTimeout(() => {
            if (streamSettled || streamAborted) return;
            if (takeToolTail('upstream_idle')) return;
            if (allowEarlyRetry && !hasForwardedVisibleOutput && !previewOpen) {
              console.warn(`[Stream IdleTimeout] 零输出窗口空闲超时 (${CHUNK_IDLE_TIMEOUT / 1000}s)，转入早期幂等重试。`);
              earlyRetryableFailure = 'chunk_idle_timeout';
              streamAborted = true;
              if (keepAliveTimer) clearInterval(keepAliveTimer);
              if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
              if (aiResponse.body && !aiResponse.body.destroyed) aiResponse.body.destroy();
              resolve(result());
              return;
            }
            console.warn(`[Stream IdleTimeout] No upstream chunk received for ${CHUNK_IDLE_TIMEOUT / 1000}s. Assuming stream stalled. Forcing end.`);
            upstreamIdleTimedOut = true;
            streamAborted = true;
            const outcome = result();
            if (keepAliveTimer) clearInterval(keepAliveTimer);
            abortController?.signal.removeEventListener('abort', abortHandler);
            if (aiResponse.body && !aiResponse.body.destroyed) {
              aiResponse.body.destroy();
            }
            resolve(outcome);
          }, CHUNK_IDLE_TIMEOUT);
        };
        /**
         * 内容静默计时：只有实质内容到达才重置。
         * 空 delta / keepalive / role 包一律不算，这正是与 chunkIdleTimer 的区别。
         * 超时后发一条可见提示，但不中止流——用户可能只是遇到慢模型。
         */
        const armContentSilence = () => {
          if (contentSilenceTimer) clearTimeout(contentSilenceTimer);
          contentSilenceTimer = setTimeout(() => {
            if (streamSettled || streamAborted) return;
            if (contentSilenceWarned) return;
            contentSilenceWarned = true;
            console.warn(
              `[Stream ContentSilence] No content or reasoning for ${CONTENT_SILENCE / 1000}s. ` +
              'Not aborting; notified client.'
            );
            if (!res.writableEnded && !res.destroyed) {
              try {
                res.write(`data: ${JSON.stringify({
                  object: 'chat.completion.chunk',
                  model: originalBody?.model,
                  choices: [{
                    index: 0,
                    delta: {
                      content: `\n\n⚠️ 已有 ${CONTENT_SILENCE / 1000} 秒未收到模型输出（思考与正文均无），可能已卡住。可点停止后重发。\n\n`
                    },
                    finish_reason: null
                  }]
                })}\n\n`);
              } catch (_) { /* 写失败说明连接已断，交给既有断流逻辑处理 */ }
            }
          }, CONTENT_SILENCE);
        };

        resetChunkIdleTimer(); // 启动首次空闲计时
        armContentSilence();   // 启动内容静默计时

        const abortHandler = () => {
          if (streamSettled) return;
          streamAborted = true;
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (contentSilenceTimer) { clearTimeout(contentSilenceTimer); contentSilenceTimer = null; }
          if (DEBUG_MODE) console.log('[Stream Abort] Abort signal received, stopping stream processing.');
          if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
          if (aiResponse.body && !aiResponse.body.destroyed) aiResponse.body.destroy();
          resolve(result());
        };

        if (abortController?.signal) {
          abortController.signal.addEventListener('abort', abortHandler);
          if (abortController.signal.aborted) abortHandler();
        }

        aiResponse.body.on('close', () => {
          if (streamSettled || upstreamEnded) return;
          if (takeToolTail('upstream_close')) return;
          streamAborted = true;
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (contentSilenceTimer) { clearTimeout(contentSilenceTimer); contentSilenceTimer = null; }
          if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
          resolve(result());
        });

        aiResponse.body.on('data', chunk => {
          if (streamSettled || streamAborted) return;
          resetChunkIdleTimer(); // 每收到一个 chunk 就重置空闲计时器
          touchRequestActivity?.();

          const chunkString = decoder.write(chunk);
          sseLineBuffer += chunkString;

          // 按行处理：既保证了转发的实时性，又解决了 [DONE] 跨包截断的问题
          // 使用更健壮的正则拆分，处理 \r\n, \n, \r (SSE 规范允许这三种换行符)
          let lines = sseLineBuffer.split(/\r\n|\r|\n/);
          sseLineBuffer = lines.pop(); // 最后一项可能是截断的，留到下一轮

          for (const line of lines) {
            const trimmedLine = line.trim();
            const isDoneLine = trimmedLine === 'data: [DONE]' || trimmedLine === 'data:[DONE]';
            if (isDoneLine) sawDone = true;
            let parsedData = null;

            if (trimmedLine.startsWith('data:')) {
              const jsonData = trimmedLine.substring(5).trim();
              if (jsonData && jsonData !== '[DONE]') {
                try {
                  parsedData = JSON.parse(jsonData);
                  observePayload(parsedData);
                  // 后台始终收集未经展示转换的原始 delta。
                  appendDelta(parsedData.choices?.[0]?.delta);
                } catch (e) { invalidPayload = true; hasPayloadError = true; }
              }
            }

            // Failed terminal payloads must not end the frontend listener before recovery.
            if (malformedFunctionCall) continue;
            if (allowEarlyRetry && !hasForwardedVisibleOutput && !previewOpen && parsedData?.error) {
              deferredEarlyErrorFrames.push(line + '\n\n');
              continue;
            }
            // 转发时才将 reasoning 字段改写成标签化正文；内部处理仍使用原始 parsedData。
            if (!res.writableEnded && !res.destroyed) {
              try {
                if (isDoneLine) {
                  writeClientReasoningCloseChunk();
                } else if (parsedData) {
                  forwardClientPayload(parsedData);
                } else {
                  // 保留空行，因为 SSE 依靠空行分隔消息块。
                  res.write(line + '\n');
                }
              } catch (writeError) {
                streamAborted = true;
              }
            }
          }
        });

        aiResponse.body.on('end', () => {
          if (streamSettled) return;
          upstreamEnded = true;
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (contentSilenceTimer) { clearTimeout(contentSilenceTimer); contentSilenceTimer = null; }
          const remainingString = decoder.end();
          if (remainingString) {
            sseLineBuffer += remainingString;
          }

          // 处理最后剩余的 buffer并转发
          if (sseLineBuffer.length > 0) {
            const trimmedLine = sseLineBuffer.trim();
            const isDoneLine = trimmedLine === 'data: [DONE]' || trimmedLine === 'data:[DONE]';
            if (isDoneLine) sawDone = true;
            let parsedData = null;

            if (trimmedLine.startsWith('data:')) {
              const jsonData = trimmedLine.substring(5).trim();
              if (jsonData && jsonData !== '[DONE]') {
                try {
                  parsedData = JSON.parse(jsonData);
                  observePayload(parsedData);
                  appendDelta(parsedData.choices?.[0]?.delta);
                } catch (e) { invalidPayload = true; hasPayloadError = true; }
              }
            }

            if (!res.writableEnded && !res.destroyed) {
              try {
                if (isDoneLine) {
                  writeClientReasoningCloseChunk();
                } else if (parsedData && !malformedFunctionCall) {
                  if (allowEarlyRetry && !hasForwardedVisibleOutput && !previewOpen && parsedData?.error) {
                    deferredEarlyErrorFrames.push(sseLineBuffer + '\n\n');
                  } else {
                    forwardClientPayload(parsedData);
                    res.write('\n');
                  }
                } else {
                  if (!malformedFunctionCall) res.write(sseLineBuffer + '\n');
                }
              } catch (e) { }
            }
          }

          sseLineBuffer = '';
          if (!finishReason && !sawDone && takeToolTail('upstream_end_without_terminal')) return;
          writeClientReasoningCloseChunk();
          try {
            commitNativeToolFrames();
            if (previewOpen) preview(null);
          } catch {
            streamAborted = true;
          }
          if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
          resolve(result());
        });

        aiResponse.body.on('error', streamError => {
          if (streamSettled) return;
          if (takeToolTail('upstream_error')) return;
          if (toolTailTimer) clearTimeout(toolTailTimer);
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
          if (contentSilenceTimer) { clearTimeout(contentSilenceTimer); contentSilenceTimer = null; }
          if (abortController?.signal) abortController.signal.removeEventListener('abort', abortHandler);
          if (streamAborted || streamError.name === 'AbortError' || streamError.type === 'aborted') {
            streamAborted = true;
            resolve(result());
            return;
          }
          if (allowEarlyRetry && !hasForwardedVisibleOutput && !previewOpen) {
            earlyRetryableFailure = 'stream_read_error';
            earlyStreamReadError = streamError;
            streamAborted = true;
            resolve(result());
            return;
          }
          if (deferredUsageFrames.length) {
            try { flushDeferredUsage(); } catch { streamAborted = true; }
          }
          console.error('Error reading AI response stream:', streamError);
          if (!res.writableEnded) {
            try {
              res.write(`data: ${JSON.stringify({
                error: 'STREAM_READ_ERROR',
                message: streamError.message,
                ...buildIncompleteFields(INCOMPLETE_REASONS.UPSTREAM_STREAM_ERROR)
              })}\n\n`);
              res.end();
            } catch (e) { }
          }
          streamSettled = true;
          reject(streamError);
        });
      });
    };

    // Only normal body content is eligible; never recover tools from reasoning or error diagnostics.
    const acceptMalformedToolTurn = (data) => {
      if (!data.malformedFunctionCall || data.streamAborted || data.hasPayloadError ||
          vcpToolUseForbidden || abortController?.signal.aborted || res.writableEnded || res.destroyed) return null;
      const calls = ToolCallParser.parse(data.content);
      if (calls.length === 0) return null;
      console.warn(`[VCP Stream Recovery] requestId=${id || 'unknown'} ${data.malformedReason || 'MALFORMED_FUNCTION_CALL'}，但正文含 ${calls.length} 个可解析 VCP 工具请求；保留正文交由 ToolLoop 执行，不重生成、不执行原生 FC。`);
      return { ...data, completed: true };
    };

    const noteLoopRequest = (body) => {
      sentBody = body;
      budgetGuard?.noteRequest(body);
      return body;
    };

    /**
     * 工具循环每次再发上游之前的预算检查。返回要发送的请求体；返回 null 表示已超预算、
     * 已向客户端说明并结束响应，调用方应退出循环。
     * 超预算时先把本轮之前的工具结果压缩成摘要（当前轮不动），仍然超才停止。
     */
    // 断点压缩（modules/vcpLoop/breakpointCompaction.js）：工具结果之后、派发下一轮之前是一个断点。
    // 过了压缩线就在旁边发存档；存档回来了，把切点之前的消息换成存档（原地改），本轮保护起点随之前移。
    const loopBreakpoint = async (roundStartIndex) => {
      const loopCompaction = this.context.loopCompaction;
      if (!loopCompaction) return roundStartIndex;
      loopCompaction.atBreakpoint({ kind: 'tool', gateBusy: gateBusyAt(this.context), messages: currentMessagesForLoop });
      let compactionWaitHeartbeat = null;
      let spliced;
      try {
        spliced = await loopCompaction.spliceAt(currentMessagesForLoop, {
          onWait: () => {
            if (compactionWaitHeartbeat) return;
            compactionWaitHeartbeat = setInterval(() => {
              touchRequestActivity?.();
              if (!res.writableEnded && !res.destroyed) {
                try { res.write(': vcp-compaction-keepalive\n\n'); } catch (_) {}
              }
            }, 5000);
            compactionWaitHeartbeat.unref?.();
          }
        });
      } finally {
        if (compactionWaitHeartbeat) clearInterval(compactionWaitHeartbeat);
      }
      return spliced ? roundStartIndex - (spliced.replaced - (currentMessagesForLoop.length - spliced.kept)) : roundStartIndex;
    };
    // 记下每一轮实际发出的请求：存档用同一份请求体加一句指令发出，命中缓存。
    const noteLoopSend = (body, round) => this.context.loopCompaction?.noteSent({
      round, sentCount: body.messages?.length ?? 0, loopCount: currentMessagesForLoop.length, body,
    });

    const prepareLoopRequest = (roundStartIndex) => {
      if (Number.isInteger(roundStartIndex) && roundStartIndex > 0) {
        const annealed = stripConsumedHeavyInlineMedia(currentMessagesForLoop, { beforeIndex: roundStartIndex });
        if (annealed.strippedCount > 0) {
          currentMessagesForLoop.splice(0, currentMessagesForLoop.length, ...annealed.messages);
          console.log(`[MediaLifecycle] 工具续跑轮已退火 ${annealed.strippedCount} 个已消费大体积内联音视频块 (requestId=${id || 'none'})`);
        }
      }
      const build = () => projectToolBatchForUpstream({ ...originalBody, messages: currentMessagesForLoop, stream: true }, receipts);
      let body = build();
      if (!budgetGuard?.active) {
        sentBody = body;
        return body;
      }
      let check = budgetGuard.check(body, 'tool_loop', { silent: budgetGuard.enforcing });
      if (check.over && budgetGuard.enforcing) {
        let slimmed = contextBudget.slimToFit(currentMessagesForLoop, roundStartIndex, () => budgetGuard.check(build(), 'tool_loop', { silent: true }).over);
        if (slimmed > 0) {
          body = build();
          const before = check.estimated;
          check = budgetGuard.check(body, 'tool_loop', { silent: true });
          console.warn(`[ContextBudget] 工具循环超预算，已压缩 ${slimmed} 条较早的工具结果: requestId=${id || 'none'} ${before} -> ${check.estimated} / ${check.limit}`);
        }
        if (check.over && typeof contextBudget.slimOversizedLatestToolResults === 'function') {
          const latestSlimmed = contextBudget.slimOversizedLatestToolResults(
            currentMessagesForLoop,
            roundStartIndex,
            () => budgetGuard.check(build(), 'tool_loop', { silent: true }).over
          );
          if (latestSlimmed > 0) {
            body = build();
            const beforeLatest = check.estimated;
            check = budgetGuard.check(body, 'tool_loop', { silent: true });
            console.warn(`[ContextBudget] 单步巨型最新工具结果触发宽裕兜底瘦身 (${latestSlimmed} 次): requestId=${id || 'none'} ${beforeLatest} -> ${check.estimated} / ${check.limit}`);
          }
        }
      }
      if (check.over && budgetGuard.enforcing) {
        console.warn(`[ContextBudget] 工具循环已停止: requestId=${id || 'none'} estimated=${check.estimated} limit=${check.limit}`);
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(`data: ${JSON.stringify({
              id: `chatcmpl-VCP-context-budget-${Date.now()}`,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: originalBody.model || 'unknown',
              ...buildIncompleteFields(INCOMPLETE_REASONS.CONTEXT_BUDGET),
              vcp_context_budget: { stage: 'tool_loop', estimated: check.estimated, limit: check.limit },
              choices: [{ index: 0, delta: {
                content: `\n\n> [!WARNING]\n> ${contextBudget.exceededMessage(check, 'tool_loop', budgetGuard.breakdown(body))}\n`
              }, finish_reason: 'stop' }],
            })}\n\n`);
            res.write('data: [DONE]\n\n', () => {
              try { res.end(); } catch (e) { }
            });
          } catch (e) {
            try { res.end(); } catch (_) { }
          }
        }
        return null;
      }
      return noteLoopRequest(body);
    };

    // Semantic recovery is per upstream turn, separate from transport retries and tool execution.
    const processAIResponseStreamHelper = async (aiResponse, requestKind) => {
      const totalAttemptBudget = Math.max(
        Number.isFinite(Number(apiRetries)) && Number(apiRetries) > 0 ? Math.floor(Number(apiRetries)) : 1,
        Array.isArray(semanticModelFallbackCandidates) ? semanticModelFallbackCandidates.length : 0
      );
      let usedAttempts = Math.max(1, Number(aiResponse?.vcpAttemptsUsed) || 1);
      let currentResponse = aiResponse;
      let canRetryEarlyWindow =
        requestKind !== 'recovery' &&
        typeof fetchWithRetry === 'function' &&
        usedAttempts < totalAttemptBudget;

      let data = await readAIResponseStream(currentResponse, requestKind, { allowEarlyRetry: canRetryEarlyWindow });

      while (
        canRetryEarlyWindow &&
        !data.hasForwardedVisibleOutput &&
        !abortController?.signal.aborted &&
        !res.writableEnded &&
        !res.destroyed &&
        (data.earlyRetryableFailure || data.hasPayloadError || (data.endedEarly && data.streamAborted))
      ) {
        const remainingAttempts = totalAttemptBudget - usedAttempts;
        const remainingCandidates = Array.isArray(semanticModelFallbackCandidates) && semanticModelFallbackCandidates.length > 0
          ? semanticModelFallbackCandidates.slice(Math.min(usedAttempts, semanticModelFallbackCandidates.length - 1))
          : null;
        console.warn(
          `[VCP Stream EarlyRetry] requestId=${id || 'unknown'} HTTP 200 零可见输出窗口遭遇早期流故障 ` +
          `(${data.earlyRetryableFailure || (data.hasPayloadError ? 'sse_payload_error' : 'premature_close')})，` +
          `执行同连接幂等恢复 (剩余预算=${remainingAttempts})`
        );
        const earlyHeartbeat = setInterval(() => {
          touchRequestActivity?.();
          if (!res.writableEnded && !res.destroyed) {
            try { res.write(': vcp-early-retry-keepalive\n\n'); } catch (_) {}
          }
        }, 5000);
        earlyHeartbeat.unref?.();
        let retryResp = null;
        try {
          const outboundBody = sentBody || projectToolBatchForUpstream({
            ...originalBody,
            messages: currentMessagesForLoop,
            stream: true
          }, receipts);
          retryResp = await fetchWithRetry(`${apiUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              Accept: 'text/event-stream'
            },
            body: JSON.stringify(noteLoopRequest(outboundBody)),
            signal: abortController?.signal
          }, {
            retries: remainingAttempts,
            delay: apiRetryDelay,
            debugMode: DEBUG_MODE,
            connectionTimeout: apiConnectionTimeoutMs,
            modelFallbackCandidates: remainingCandidates
          });
        } catch (retryFetchErr) {
          clearInterval(earlyHeartbeat);
          if (abortController?.signal.aborted) {
            return { ...data, content: '', completed: false };
          }
          break;
        } finally {
          clearInterval(earlyHeartbeat);
        }

        if (abortController?.signal.aborted || res.writableEnded || res.destroyed) {
          return { ...data, content: '', completed: false };
        }
        if (!retryResp.ok) {
          await streamUpstreamErrorAndEnd(res, retryResp, originalBody.model, 'Early Stream Recovery');
          return { ...data, content: '', completed: false };
        }
        usedAttempts += Math.max(1, Number(retryResp.vcpAttemptsUsed) || 1);
        currentResponse = retryResp;
        canRetryEarlyWindow = usedAttempts < totalAttemptBudget;
        data = await readAIResponseStream(currentResponse, requestKind, { allowEarlyRetry: canRetryEarlyWindow });
      }

      if (!data.hasForwardedVisibleOutput && data.deferredEarlyErrorFrames?.length && !res.writableEnded && !res.destroyed) {
        for (const frame of data.deferredEarlyErrorFrames) {
          try { res.write(frame); } catch (_) {}
        }
      }
      if (!data.hasForwardedVisibleOutput && data.earlyRetryableFailure === 'chunk_idle_timeout') {
        upstreamIdleTimedOut = true;
      } else if (!data.hasForwardedVisibleOutput && data.earlyStreamReadError) {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(`data: ${JSON.stringify({
              error: 'STREAM_READ_ERROR',
              message: data.earlyStreamReadError.message,
              ...buildIncompleteFields(INCOMPLETE_REASONS.UPSTREAM_STREAM_ERROR, { retriesExhausted: true })
            })}\n\n`);
            res.end();
          } catch (_) {}
        }
        throw data.earlyStreamReadError;
      }

      if (data.streamAborted) return { ...data, content: '', completed: false };

      if (!data.malformedFunctionCall) return data;
      if (abortController?.signal.aborted || data.streamAborted || res.writableEnded || res.destroyed) return data;

      const accepted = acceptMalformedToolTurn(data);
      if (accepted) return accepted;

      // Never replay visible body; only complete parsed body tools can survive malformed FC/response.
      const isExplicitMalformedResponse = data.malformedReason === 'MALFORMED_RESPONSE';
      if (!data.content.trim() && (
        (isExplicitMalformedResponse && !data.hasPayloadError) ||
        !data.message.reasoning_content
      )) {
        const reasonLabel = data.malformedReason || 'MALFORMED_FUNCTION_CALL';
        // Internal ToolLoop continuation only: reuse processed messages; never re-enter handle/preprocessors.
        currentMessagesForLoop.push({
          role: 'user',
          content: isExplicitMalformedResponse
            ? '[系统提示]你的上一个回复触发了上游格式异常导致未能输出正文，请重新整理思路，直接给出回复或规范调用工具。'
            : '[系统提示]你的上一个回复在思维链里输出了call导致报错，不要在思维链里输出call啦，正常回复用户的回复吧！'
        });
        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            try { res.write(': vcp-recovery-keepalive\n\n'); } catch (_) {}
          }
        }, 5000);
        heartbeat.unref?.();
        let response;
        try {
          console.warn(`[VCP Stream Recovery] requestId=${id || 'unknown'} 上游 HTTP ${aiResponse.status} 返回 ${reasonLabel}；正在 ToolLoop 内追加 user 纠偏消息并直接补发上游（第 1/1 次，不经过预消息处理管线，不结束前端 SSE）。`);
          response = await fetchWithRetry(`${apiUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              Accept: 'text/event-stream'
            },
            body: JSON.stringify(noteLoopRequest(projectToolBatchForUpstream({
              ...originalBody, messages: currentMessagesForLoop, stream: true
            }, receipts))),
            signal: abortController.signal
          }, {
            retries: 1, delay: apiRetryDelay, debugMode: DEBUG_MODE,
            connectionTimeout: apiConnectionTimeoutMs
          });
        } finally {
          clearInterval(heartbeat);
        }
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
          return { ...data, content: '', completed: false };
        }
        if (!response.ok) {
          await streamUpstreamErrorAndEnd(res, response, originalBody.model, 'Malformed FC Recovery');
          return { ...data, content: '', completed: false };
        }
        data = await readAIResponseStream(response, 'recovery');
        if (data.streamAborted) return { ...data, content: '', completed: false };
        if (!data.malformedFunctionCall) return data;
        const acceptedRecovery = acceptMalformedToolTurn(data);
        if (acceptedRecovery) return acceptedRecovery;
      }

      if (!abortController.signal.aborted && !res.writableEnded && !res.destroyed) {
        const failedReasonLabel = data.malformedReason || 'MALFORMED_FUNCTION_CALL';
        res.write(`data: ${JSON.stringify({
          object: 'chat.completion.chunk', model: originalBody.model,
          choices: [{ index: 0, delta: {
            content: `\n[ERROR] 上游生成失败：${failedReasonLabel}。恢复未成功或已有输出；本轮工具未执行。\n`
          }, finish_reason: null }]
        })}\n\n`);
      }
      // Let the outer handler own the single final stop/DONE; invalid tool text stays out of ToolLoop.
      return { ...data, content: '', completed: false };
    };

    // --- 初始 AI 调用 ---
    if (DEBUG_MODE) console.log('[VCP Stream Loop] Processing initial AI call.');
    let initialAIResponseData = await processAIResponseStreamHelper(firstAiAPIResponse, 'initial');
    let lastAIResponseData = initialAIResponseData;
    let lastTurnSawNativeToolCall = Boolean(initialAIResponseData.sawNativeToolCall);
    let lastTurnFinishReason = initialAIResponseData.finishReason || null;
    validUpstreamTurns = initialAIResponseData.completed;
    currentAIContentForLoop = initialAIResponseData.content;
    if (writeChatLog) chatLogs.push({ request: originalBody, response: initialAIResponseData.message });
    if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
      oneRingAssistantTurnParts.push(currentAIContentForLoop);
    }

    // --- VCP 循环 ---
    while (!upstreamIdleTimedOut && recursionDepth < maxRecursion) {
      // 检查中止信号
      if (abortController && abortController.signal.aborted) {
        if (DEBUG_MODE) console.log('[VCP Stream Loop] Abort detected, exiting loop.');
        break;
      }

      const roundStartIndex = currentMessagesForLoop.length;
      const nativeTurn = lastAIResponseData.ownedNativeTurn;
      const nativeReasoning = lastAIResponseData.message?.reasoning_content;
      const canRetryRejectedNative = Boolean(
        lastAIResponseData.invalidOwnedNativeTurn &&
        lastAIResponseData.nativeRejection &&
        lastAIResponseData.nativeRejection.acceptedCount === 0 &&
        !vcpToolUseForbidden &&
        typeof fetchWithRetry === 'function' &&
        correctionRetries < maxCorrectionRetries &&
        !abortController?.signal.aborted &&
        !res.writableEnded &&
        !res.destroyed
      );

      if (canRetryRejectedNative) {
        correctionRetries += 1;
        const assistantBody = (currentAIContentForLoop && currentAIContentForLoop.trim())
          ? currentAIContentForLoop
          : '（上一轮发起了格式无效的原生工具调用）';
        let partialAssistant = [{ role: 'assistant', content: assistantBody }];
        if (enableRoleDivider && enableRoleDividerInLoop) {
          partialAssistant = roleDivider.process(partialAssistant, {
            ignoreList: roleDividerIgnoreList,
            switches: roleDividerSwitches,
            scanSwitches: roleDividerScanSwitches,
            removeDisabledTags: roleDividerRemoveDisabledTags,
            skipCount: 0
          });
        }
        currentMessagesForLoop.push(...partialAssistant);
        currentMessagesForLoop.push({
          role: 'user',
          content: protocolCorrection.buildNativeCorrectionPrompt(lastAIResponseData.nativeRejection.diagnostics)
        });
        console.warn(`[VCP Protocol Correction] requestId=${id || 'unknown'} 原生 FC 整批被拒，正在内存纠偏重试（第 ${correctionRetries}/${maxCorrectionRetries} 次）`);
        if (currentAIContentForLoop && currentAIContentForLoop.trim() && !res.writableEnded && !res.destroyed) {
          try {
            res.write(`data: ${JSON.stringify({
              id: `chatcmpl-VCP-separator-${Date.now()}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: '\n' }, finish_reason: null }],
            })}\n\n`);
          } catch (_) {}
        }
        const retryKeepAlive = setInterval(() => {
          touchRequestActivity?.();
          if (!res.writableEnded && !res.destroyed) {
            try { res.write(': vcp-correction-keepalive\n\n'); } catch (_) {}
          }
        }, 5000);
        retryKeepAlive.unref?.();
        let retryAiResponse;
        try {
          if (this.context.handoffGate?.isReady()) await waitForHandoff();
          if (abortController.signal.aborted || res.writableEnded || res.destroyed) break;
          const retryBody = prepareLoopRequest(roundStartIndex);
          if (!retryBody) { completed = false; break; }
          retryAiResponse = await fetchWithRetry(
            `${apiUrl}/v1/chat/completions`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
                Accept: 'text/event-stream',
              },
              body: JSON.stringify(retryBody),
              signal: abortController.signal,
            },
            { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates }
          );
        } finally {
          clearInterval(retryKeepAlive);
        }
        if (!retryAiResponse.ok) {
          await streamUpstreamErrorAndEnd(res, retryAiResponse, originalBody?.model, 'Native Protocol Correction');
          completed = false;
          break;
        }
        const retryAIResponseData = await processAIResponseStreamHelper(retryAiResponse, 'recovery');
        lastAIResponseData = retryAIResponseData;
        lastTurnSawNativeToolCall = Boolean(retryAIResponseData.sawNativeToolCall);
        lastTurnFinishReason = retryAIResponseData.finishReason || null;
        validUpstreamTurns = prevValidUpstreamTurns && retryAIResponseData.completed;
        currentAIContentForLoop = retryAIResponseData.content;
        if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
          oneRingAssistantTurnParts.push(currentAIContentForLoop);
        }
        if (writeChatLog) {
          chatLogs.push({ request: { messages: currentMessagesForLoop }, response: retryAIResponseData.message });
        }
        continue;
      }

      let textProtocolErrors = [];
      let toolCalls;
      if (vcpToolUseForbidden || lastTurnSawNativeToolCall || lastAIResponseData.invalidOwnedNativeTurn) {
        toolCalls = [];
      } else if (nativeTurn) {
        toolCalls = nativeTurn.normalized;
      } else {
        const textInspection = protocolCorrection.inspectTextToolCalls(currentAIContentForLoop, {
          ToolCallParser,
          pluginManager
        });
        toolCalls = textInspection.validCalls;
        textProtocolErrors = textInspection.protocolErrors;
        if (toolCalls.length > 0 && typeof ToolCallParser.sanitizeTrailingToolNoise === 'function') {
          const sanitized = ToolCallParser.sanitizeTrailingToolNoise(currentAIContentForLoop);
          if (sanitized.degraded) {
            console.warn(`[VCP Stream ToolTail] requestId=${id || 'unknown'} 入史前剥离有效工具块后的异常尾部 ${sanitized.strippedChars} 字符`);
            currentAIContentForLoop = sanitized.content;
          }
        }
      }

      let assistantMessages = [nativeTurn ? {
        role: 'assistant',
        content: currentAIContentForLoop || null,
        ...(nativeReasoning ? { reasoning_content: nativeReasoning } : {}),
        tool_calls: nativeTurn.calls
      } : { role: 'assistant', content: currentAIContentForLoop }];
      if (enableRoleDivider && enableRoleDividerInLoop) {
        assistantMessages = roleDivider.process(assistantMessages, {
          ignoreList: roleDividerIgnoreList,
          switches: roleDividerSwitches,
          scanSwitches: roleDividerScanSwitches,
          removeDisabledTags: roleDividerRemoveDisabledTags,
          skipCount: 0
        });
      }
      currentMessagesForLoop.push(...assistantMessages);

      if (toolCalls.length === 0 && textProtocolErrors.length > 0) {
        const isLengthTruncated = lastTurnFinishReason === 'length' || lastAIResponseData?.nativeFinishReason === 'length';
        const canRetryText =
          !isLengthTruncated &&
          typeof fetchWithRetry === 'function' &&
          correctionRetries < maxCorrectionRetries &&
          !abortController?.signal.aborted &&
          !res.writableEnded &&
          !res.destroyed;
        if (canRetryText) {
          correctionRetries += 1;
          currentMessagesForLoop.push({
            role: 'user',
            content: protocolCorrection.buildTextCorrectionPrompt(textProtocolErrors)
          });
          console.warn(`[VCP Protocol Correction] requestId=${id || 'unknown'} 文本工具协议校验失败 (${textProtocolErrors.map(e => e.errorCode).join(', ')})，正在内存纠偏重试（第 ${correctionRetries}/${maxCorrectionRetries} 次）`);
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.write(`data: ${JSON.stringify({
                id: `chatcmpl-VCP-separator-${Date.now()}`,
                object: 'chat.completion.chunk',
                choices: [{ index: 0, delta: { content: '\n' }, finish_reason: null }],
              })}\n\n`);
            } catch (_) {}
          }
          const retryKeepAlive = setInterval(() => {
            touchRequestActivity?.();
            if (!res.writableEnded && !res.destroyed) {
              try { res.write(': vcp-correction-keepalive\n\n'); } catch (_) {}
            }
          }, 5000);
          retryKeepAlive.unref?.();
          let retryAiResponse;
          try {
            if (this.context.handoffGate?.isReady()) await waitForHandoff();
            if (abortController.signal.aborted || res.writableEnded || res.destroyed) break;
            const retryBody = prepareLoopRequest(roundStartIndex);
            if (!retryBody) { completed = false; break; }
            retryAiResponse = await fetchWithRetry(
              `${apiUrl}/v1/chat/completions`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${apiKey}`,
                  Accept: 'text/event-stream',
                },
                body: JSON.stringify(retryBody),
                signal: abortController.signal,
              },
              { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates }
            );
          } finally {
            clearInterval(retryKeepAlive);
          }
          if (!retryAiResponse.ok) {
            await streamUpstreamErrorAndEnd(res, retryAiResponse, originalBody?.model, 'Text Protocol Correction');
            completed = false;
            break;
          }
          const retryAIResponseData = await processAIResponseStreamHelper(retryAiResponse, 'recovery');
          lastAIResponseData = retryAIResponseData;
          lastTurnSawNativeToolCall = Boolean(retryAIResponseData.sawNativeToolCall);
          lastTurnFinishReason = retryAIResponseData.finishReason || null;
          validUpstreamTurns = prevValidUpstreamTurns && retryAIResponseData.completed;
          currentAIContentForLoop = retryAIResponseData.content;
          if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
            oneRingAssistantTurnParts.push(currentAIContentForLoop);
          }
          if (writeChatLog) {
            chatLogs.push({ request: { messages: currentMessagesForLoop }, response: retryAIResponseData.message });
          }
          continue;
        }
        if (!res.writableEnded && !res.destroyed) {
          const errSummary = textProtocolErrors.map(e => `${e.errorCode}: ${e.message}`).join('；');
          res.write(`data: ${JSON.stringify({
            object: 'chat.completion.chunk', model: originalBody.model,
            ...buildIncompleteFields(INCOMPLETE_REASONS.PROTOCOL_VALIDATION_FAILED),
            choices: [{ index: 0, delta: { content: `\n[VCP 工具协议校验未通过，本轮工具未执行：${errSummary}]\n` }, finish_reason: null }]
          })}\n\n`);
        }
      }

      if (lastAIResponseData.invalidOwnedNativeTurn && !res.writableEnded && !res.destroyed) {
        if (lastAIResponseData.nativeRejection?.notice && !lastAIResponseData.nativeRejection?.noticeEmitted) {
          res.write(`data: ${JSON.stringify({ object:'chat.completion.chunk', model:originalBody.model, choices:[{ index:0, delta:{content:lastAIResponseData.nativeRejection.notice}, finish_reason:null }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({
          object: 'chat.completion.chunk', model: originalBody.model,
          ...buildIncompleteFields(INCOMPLETE_REASONS.INVALID_NATIVE_TOOL_CALL_EXHAUSTED),
          choices: [{ index: 0, delta: { content: '\n[VCP 原生工具调用格式无效，本批未执行。]\n' }, finish_reason: null }]
        })}\n\n`);
      }
      if (toolCalls.length === 0) {
        if (DEBUG_MODE) console.log('[VCP Stream Loop] No tool calls found. Exiting loop.');
        if (!res.writableEnded) {
          try {
            if (
              !lastTurnSawNativeToolCall &&
              !lastAIResponseData?.invalidOwnedNativeTurn &&
              !lastAIResponseData?.streamAborted &&
              !lastAIResponseData?.malformedFunctionCall &&
              (!currentAIContentForLoop || !currentAIContentForLoop.trim())
            ) {
              const reasonParts = [];
              if (lastAIResponseData?.finishReason) reasonParts.push(`finish_reason=${lastAIResponseData.finishReason}`);
              if (lastAIResponseData?.nativeFinishReason) reasonParts.push(`native_finish_reason=${lastAIResponseData.nativeFinishReason}`);
              if (lastAIResponseData?.message?.reasoning_content?.length > 0) {
                reasonParts.push(`思考=${lastAIResponseData.message.reasoning_content.length}字`);
              }
              if (lastAIResponseData?.hasPayloadError) reasonParts.push('上游payload报错');
              const emptyReason = reasonParts.length > 0 ? reasonParts.join(', ') : '上游未返回任何正文';
              res.write(`data: ${JSON.stringify({
                id: `chatcmpl-VCP-empty-${Date.now()}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: originalBody.model,
                choices: [{ index: 0, delta: { content: `\n[上游空回：${emptyReason}]\n` }, finish_reason: null }],
              })}\n\n`);
            }
            if (!lastTurnSawNativeToolCall) {
              // 空回复上面已有说明；这里只处理已输出一部分、上游却提前断开的情况。
              const endedEarly = Boolean(lastAIResponseData?.endedEarly) &&
                (lastAIResponseData.streamAborted || Boolean(currentAIContentForLoop?.trim()));
              const finalChunkPayload = {
                id: `chatcmpl-VCP-final-stop-${Date.now()}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: originalBody.model,
                ...(endedEarly ? buildIncompleteFields(INCOMPLETE_REASONS.UPSTREAM_PREMATURE_EOF) : {}),
                choices: [{ index: 0, delta: endedEarly ? { content: '\n[上游连接提前结束，回复可能不完整]' } : {}, finish_reason: 'stop' }],
              };
              if (endedEarly) {
                console.warn(`[VCP Stream Incomplete] requestId=${id || 'unknown'} 上游未发送结束标记就断开，已提示客户端。`);
                res.write('\n'); // 收尾上一条可能只到一半的 SSE 行，避免和本帧连成同一事件。
              }
              res.write(`data: ${JSON.stringify(finalChunkPayload)}\n\n`);
            } else if (!['tool_calls', 'function_call'].includes(lastTurnFinishReason)) {
              const finalToolChunkPayload = {
                id: `chatcmpl-VCP-final-tool-calls-${Date.now()}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: originalBody.model,
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              };
              res.write(`data: ${JSON.stringify(finalToolChunkPayload)}\n\n`);
            }
            // The outer loop may have synthesized the native terminal above.
            lastAIResponseData.flushNativeUsage?.();
            res.write('data: [DONE]\n\n', () => res.end());
          } catch (writeError) {
            console.error('[VCP Stream Loop] Failed to write final chunk:', writeError.message);
            if (!res.writableEnded && !res.destroyed) try { res.end(); } catch (e) { }
          }
        }
        completed = validUpstreamTurns;
        break;
      }

      const expandedCalls = await (toolExecutor.expandCalls?.(toolCalls) ?? toolCalls);
      if (abortController?.signal.aborted || res.destroyed || res.writableEnded) break;
      const { normal: normalCalls, archery: archeryCalls } = ToolCallParser.separate(expandedCalls);
      const archeryReceiptGroups = [];
      const archeryStatusSummaryItems = [];
      const visibleToolResults = [];
      const emitToolBatch = () => {
        if (res.writableEnded || res.destroyed || abortController?.signal.aborted) return;
        const content = formatToolResultBatch(visibleToolResults, enableRoleDivider);
        if (!content) return;
        // 断点压缩：这一批的时间戳是这一轮存档的契约点（Chat 原样存进历史，下一句按它接续）。
        this.context.loopCompaction?.noteBatch(content);
        res.write(`data: ${JSON.stringify({
          id: `chatcmpl-vcp-batch-${Date.now()}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: originalBody.model,
          choices: [{ index: 0, delta: { content }, finish_reason: null }]
        })}\n\n`);
      };

      // 执行 Archery 调用
      const archeryLogs = await Promise.all(archeryCalls.map(async (toolCall, index) => {
        try {
          const result = await toolExecutor.execute(toolCall, clientIp, currentMessagesForLoop, {
            callerSignal: abortController?.signal,
            sourceServerName: this.context.sourceServerName,
            vcpIntentContext: requestPreprocessorConfig?.vcpIntentContext || null
          });
          const isError = !result.success || (result.raw && this.context.isToolResultError(result.raw));

          if (isError) {
            archeryStatusSummaryItems.push(`${toolCall.name} 调用失败${result.recordId ? ` (记录ID: ${result.recordId})` : ''}`);
            archeryReceiptGroups[index] = { name: toolCall.name, callId: toolCall[NATIVE_CALL_ID], parts: [{
              type: 'text',
              text: `[异步工具 "${toolCall.name}" 返回了错误，请注意]:\n${result.content[0].text}`
            }] };
          } else if (result.approvalFeedbackContent?.length) {
            // 用户明确输入的审核留言优先于 archery 静默；只回灌留言，不回灌成功业务输出。
            archeryReceiptGroups[index] = { name: toolCall.name, callId: toolCall[NATIVE_CALL_ID], parts: result.approvalFeedbackContent };
          }

          const forceThisOne = !shouldShowVCP && toolCall.markHistory;
          if ((shouldShowVCP || forceThisOne) && !res.writableEnded && (isError || forceThisOne)) {
            const text = vcpInfoHandler.streamVcpInfo(null, originalBody.model, toolCall.name, result.success ? 'success' : 'error', result.raw || result.error, abortController);
            if (text) visibleToolResults.push(text);
          }
          return { tool: toolCall, result: result.content };
        } catch (e) {
          console.error(`[VCP Stream Loop Archery Error] ${toolCall.name}:`, e);
          return { tool: toolCall, result: [{ type: 'text', text: String(e.message) }] };
        }
      }));
      const archeryGroups = archeryReceiptGroups.filter(Boolean);
      const archeryErrorContents = archeryGroups.flatMap(group => group.parts);
      const textProtocolErrorGroups = !nativeTurn
        ? textProtocolErrors.map(err => protocolCorrection.createTextProtocolErrorResult(err))
        : [];

      // 处理纯 Archery 的错误、用户审核留言或同轮混杂的文本协议错误；成功留言不改变工具成功状态。
      if (normalCalls.length === 0 && (archeryErrorContents.length > 0 || textProtocolErrorGroups.length > 0)) {
        const combinedArcheryGroups = [...archeryGroups, ...textProtocolErrorGroups];
        if (nativeTurn) appendReceipts(buildNativeToolMessages(nativeTurn.calls, archeryGroups), archeryGroups);
        else appendReceipts([await buildToolPayloadMessage(combinedArcheryGroups)], combinedArcheryGroups);

        if (!res.writableEnded && !res.destroyed) {
          try {
            if (archeryStatusSummaryItems.length > 0) {
              visibleToolResults.push(`\n[本轮工具调用摘要:]\n${archeryStatusSummaryItems.join('；')}。\n[本轮工具调用摘要结束]\n`);
            }
            emitToolBatch();
            res.write(`data: ${JSON.stringify({
              id: `chatcmpl-VCP-separator-${Date.now()}`,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: originalBody.model,
              choices: [{ index: 0, delta: { content: '\n' }, finish_reason: null }],
            })}\n\n`);
          } catch (e) { }
        }

        if (this.context.handoffGate?.isReady()) await waitForHandoff();
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) break;
        const archeryRoundStart = await loopBreakpoint(roundStartIndex);
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) break;
        const archeryLoopBody = prepareLoopRequest(archeryRoundStart);
        if (!archeryLoopBody) { completed = false; break; }
        const nextAiAPIResponse = await fetchWithRetry(
          `${apiUrl}/v1/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              Accept: 'text/event-stream',
            },
            body: JSON.stringify(archeryLoopBody),
            signal: abortController.signal,
          },
          { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates,
            noteLoopDispatch: noteLoopSend(archeryLoopBody, recursionDepth + 2) }
        );

        if (nextAiAPIResponse.ok) {
          let nextAIResponseData = await processAIResponseStreamHelper(nextAiAPIResponse, 'loop');
          lastAIResponseData = nextAIResponseData;
          lastTurnSawNativeToolCall = Boolean(nextAIResponseData.sawNativeToolCall);
          lastTurnFinishReason = nextAIResponseData.finishReason || null;
          prevValidUpstreamTurns = validUpstreamTurns;
          validUpstreamTurns = validUpstreamTurns && nextAIResponseData.completed;
          currentAIContentForLoop = nextAIResponseData.content;
          if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
            oneRingAssistantTurnParts.push(currentAIContentForLoop);
          }
          if (writeChatLog) {
            chatLogs.push({
              request: { messages: currentMessagesForLoop },
              toolCalls: archeryLogs,
              response: nextAIResponseData.message,
            });
          }
          recursionDepth++;
          continue;
        }
        if (!nextAiAPIResponse.ok) {
          await streamUpstreamErrorAndEnd(res, nextAiAPIResponse, originalBody?.model, 'Async Tool Loop');
          completed = false;
          break; // 异步工具错误后的上游失败，不得当作正常工具终结轮。
        }
      }

      if (normalCalls.length === 0) {
        emitToolBatch();
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(`data: ${JSON.stringify({
              id: `chatcmpl-VCP-final-stop-${Date.now()}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`);
            res.write('data: [DONE]\n\n', () => {
              try { res.end(); } catch (e) { }
            });
          } catch (e) { }
        }
        completed = validUpstreamTurns && archeryErrorContents.length === 0;
        break;
      }

      // 执行普通调用（启动 SSE 保活心跳并刷新请求活性时间戳，防止长耗时工具/RAG刷新/下轮首字等待期间连接被误判为空闲）
      touchRequestActivity?.();
      const loopKeepAliveTimer = setInterval(() => {
        touchRequestActivity?.();
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(': vcp-tool-keepalive\n\n');
          } catch (e) { /* ignore */ }
        }
      }, 5000);
      loopKeepAliveTimer.unref?.();
      let toolResults;
      try {
        toolResults = await toolExecutor.executeAll(normalCalls, clientIp, currentMessagesForLoop, {
            callerSignal: abortController?.signal,
          sourceServerName: this.context.sourceServerName,
          vcpIntentContext: requestPreprocessorConfig?.vcpIntentContext || null
        });
      } catch (toolExecErr) {
        clearInterval(loopKeepAliveTimer);
        throw toolExecErr;
      }

      const normalCallLogs = (() => {
        let logs = [];
        if (writeChatLog) {
          for (let i = 0; i < normalCalls.length; i++) {
            logs.push({ tool: normalCalls[i], result: toolResults[i]?.content });
          }
        }
        return logs;
      })();

      // VCP 信息展示 - 批量包裹为单个 USER 角色
      const toolStatusSummaryItems = [...archeryStatusSummaryItems];
      const refreshResults = RAGMemoRefresh ? [] : null;
      for (let i = 0; i < normalCalls.length; i++) {
        const toolCall = normalCalls[i];
        const result = toolResults[i];
        const forceThisOne = !shouldShowVCP && toolCall.markHistory;
        const isError = !result?.success || (result?.raw && this.context.isToolResultError(result.raw));
        if (refreshResults && !isError && (this.context.ragRefreshTools?.has(toolCall.name) ?? true) && result.content?.length) {
          refreshResults.push(result.content);
        }
        const rawObject = result?.raw && typeof result.raw === 'object' ? result.raw : null;
        const errorText = isError ? [
          result?.error,
          result?.raw,
          ...(Array.isArray(result?.content) ? result.content.map(item => item?.text) : [])
        ].filter(Boolean).map(item => typeof item === 'string' ? item : JSON.stringify(item)).join('\n') : '';

        // 摘要状态顺序：先由 isError/结构化 success 确定成败；只有失败时才进一步细分“拒绝”，最后再判超时。
        const isRejected = isError && (
          rawObject?.rejected_by_user === true ||
          rawObject?.error_type === 'approval_rejected' ||
          /manual\s*approval\s*was\s*rejected|rejected\s*by\s*user|approval\s*rejected|用户拒绝|人工审核.*拒绝/i.test(errorText)
        );
        const isTimeout = isError && !isRejected && /超时|timeout|timed\s*out|DIRECT_TOOL_TIMEOUT|TIMEOUT/i.test(errorText);
        const statusText = isRejected ? '调用拒绝' : (isTimeout ? '调用超时' : (isError ? '调用失败' : '调用成功'));
        toolStatusSummaryItems.push(`${toolCall.name} ${statusText}${result?.recordId ? ` (记录ID: ${result.recordId})` : ''}`);

        if ((shouldShowVCP || forceThisOne) && !res.writableEnded && !res.destroyed) {
          const text = vcpInfoHandler.streamVcpInfo(null, originalBody.model, toolCall.name, result.success ? 'success' : 'error', result.raw || result.error, abortController);
          if (text) visibleToolResults.push(text);
        }
      }

      if (toolStatusSummaryItems.length > 0) {
        visibleToolResults.push(`\n[本轮工具调用摘要:]\n${toolStatusSummaryItems.join('；')}。\n[本轮工具调用摘要结束]\n`);
      }
      if (!res.writableEnded && !res.destroyed) {
        try { emitToolBatch(); } catch (e) {}
      }

      // RAG 保留原表示，与发给模型的内容块分开。
      if (refreshResults?.length) {
        const toolResultsTextForRAG = serializeRefreshParts(refreshResults.flat());
        currentMessagesForLoop = await _refreshRagBlocksIfNeeded(currentMessagesForLoop, {
          lastAiMessage: currentAIContentForLoop,
          toolResultsText: toolResultsTextForRAG,
          vcpIntentContext: requestPreprocessorConfig?.vcpIntentContext || null
        }, pluginManager, DEBUG_MODE);
      }

      const modelResultGroups = [
        ...toolResults.map((result, index) => ({
          name: normalCalls[index]?.name,
          callId: normalCalls[index]?.[NATIVE_CALL_ID],
          parts: result.contentForAI ?? result.content
        })),
        ...archeryGroups,
        ...textProtocolErrorGroups
      ];
      if (nativeTurn) appendReceipts(buildNativeToolMessages(nativeTurn.calls, modelResultGroups), modelResultGroups);
      else appendReceipts([await buildToolPayloadMessage(modelResultGroups, maybeTranslateToolPayloadMedia)], modelResultGroups);

      if (!res.writableEnded && !res.destroyed) {
        try {
          res.write(`data: ${JSON.stringify({
            id: `chatcmpl-VCP-separator-${Date.now()}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: '\n' }, finish_reason: null }],
          })}\n\n`);
        } catch (e) { }
      }

      let nextAiAPIResponse;
      try {
        if (this.context.handoffGate?.isReady()) await waitForHandoff();
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) break;
        const loopRoundStart = await loopBreakpoint(roundStartIndex);
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) break;
        const loopBody = prepareLoopRequest(loopRoundStart);
        if (!loopBody) { completed = false; break; }
        nextAiAPIResponse = await fetchWithRetry(
          `${apiUrl}/v1/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              Accept: 'text/event-stream',
            },
            body: JSON.stringify(loopBody),
            signal: abortController.signal,
          },
          { retries: apiRetries, delay: apiRetryDelay, debugMode: DEBUG_MODE, connectionTimeout: apiConnectionTimeoutMs, modelFallbackCandidates: semanticModelFallbackCandidates,
            noteLoopDispatch: noteLoopSend(loopBody, recursionDepth + 2) }
        );
      } finally {
        clearInterval(loopKeepAliveTimer);
      }

      if (!nextAiAPIResponse.ok) {
        await streamUpstreamErrorAndEnd(res, nextAiAPIResponse, originalBody?.model, 'Normal Tool Loop');
        completed = false;
        break;
      }

      let nextAIResponseData = await processAIResponseStreamHelper(nextAiAPIResponse, 'loop');
      lastAIResponseData = nextAIResponseData;
      lastTurnSawNativeToolCall = Boolean(nextAIResponseData.sawNativeToolCall);
      lastTurnFinishReason = nextAIResponseData.finishReason || null;
      prevValidUpstreamTurns = validUpstreamTurns;
      validUpstreamTurns = validUpstreamTurns && nextAIResponseData.completed;
      currentAIContentForLoop = nextAIResponseData.content;
      if (currentAIContentForLoop && currentAIContentForLoop.trim()) {
        oneRingAssistantTurnParts.push(currentAIContentForLoop);
      }
      if (writeChatLog) {
        chatLogs.push({
          request: { messages: currentMessagesForLoop },
          toolCalls: [ ...archeryLogs, ...normalCallLogs ],
          response: nextAIResponseData.message,
        });
      }

      recursionDepth++;
    } // toolcall loop end

    if (writeChatLog) writeChatLog(originalBody, chatLogs);
    // OneRing 由主流程在整轮完成且响应发送完成后提交。

    if (upstreamIdleTimedOut) {
      // 空闲超时与普通 stop / 轮数上限互斥；这里只写一次下游终态。
      if (!res.writableEnded && !res.destroyed) {
        try {
          const stallPayload = {
            id: `chatcmpl-VCP-stall-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody.model || 'unknown',
            ...buildIncompleteFields(INCOMPLETE_REASONS.UPSTREAM_IDLE_TIMEOUT),
            choices: [{ index: 0, delta: { content: '\n[上游响应超时，流已中断]' }, finish_reason: 'stop' }],
          };
          res.write(`data: ${JSON.stringify(stallPayload)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } catch (writeError) {
          console.error('[Stream IdleTimeout] Failed to write final chunk:', writeError.message);
          if (!res.writableEnded && !res.destroyed) {
            try { res.end(); } catch { /* The failed response may no longer be writable. */ }
          }
        }
      }
    } else if (recursionDepth >= maxRecursion && !res.writableEnded && !res.destroyed) {
      try {
        res.write(`data: ${JSON.stringify({
          id: `chatcmpl-VCP-final-length-${Date.now()}`,
          object: 'chat.completion.chunk',
          ...buildIncompleteFields(INCOMPLETE_REASONS.TOOL_LOOP_LIMIT),
          choices: [{ index: 0, delta: {}, finish_reason: 'tool-limit' }],
        })}\n\n`);
        lastAIResponseData.flushNativeUsage?.();
        res.write('data: [DONE]\n\n', () => {
          try { res.end(); } catch (e) { }
        });
      } catch (e) { }
    }
    return {
      completed: completed && !abortController?.signal.aborted && !res.destroyed,
      aiText: oneRingAssistantTurnParts.join('\n')
    };
  }
}

module.exports = StreamHandler;