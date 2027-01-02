// modules/chatCompletionHandler.js
const messageProcessor = require('./messageProcessor.js');
const { createNodeToolScope } = require('./nodeToolScope');
const {
  buildVcpIntentContext,
  computeSurvivingIntentBindings,
  recordPostReplaceIntentHash
} = require('./vcpIntentContext.js');
const vcpInfoHandler = require('../vcpInfoHandler.js');
const contextManager = require('./contextManager.js');
const contextBudget = require('./contextBudget.js');
const { isAgentDelegation, delegationLimit } = require('./agentDelegationBudget.js');
const roleDivider = require('./roleDivider.js');
const { projectToolBatchForUpstream } = require('./toolResultBatch.js');
const { resolveNativeVcpTools } = require('./nativeToolDebug.js');

const { createHandoffGate } = require('./vcpLoop/handoffGate.js');
const { createLoopCompaction, consumeLoopCompactionPrompt, gateBusyAt } = require('./vcpLoop/breakpointCompaction.js');
const { INCOMPLETE_REASONS, buildIncompleteFields } = require('./vcpIncomplete');
const { createProjectHome } = require('./vcpLoop/projectHome.js');
const fs = require('fs').promises;
const path = require('path');
const http = require('http');
const https = require('https');
const finalContextStore = require('./finalContextStore.js');
const { withStreamUsage } = require('./streamUsageOption.js');
const { normalizeChatOptions } = require('./geminiContextImages.js');

// 多模态配置真相源（JSON 优先 + 热更新），用于在请求时动态拉取 MultiModalForceTranslateModels
let multiModalConfigStore = null;
try {
  multiModalConfigStore = require('./multiModalConfigStore.js');
} catch (storeError) {
  multiModalConfigStore = null;
}

// 🌟 核心网络优化：引入防御性长连接池 (Keep-Alive Pool)
// 解决 "-1s Socket Hang Up" 与上游代理秒断僵尸连接的问题
const agentOptions = {
  keepAlive: true,
  keepAliveMsecs: 1000,     // 维持 Node.js 默认的 1s TCP 探针间隔
  freeSocketTimeout: 8000,  // 绝杀机制：空闲 Socket 8 秒后主动销毁，防止复用到被上游代理 (如 Nginx) 静默杀死的僵尸连接
  scheduling: 'lifo',       // 后进先出：永远优先复用刚刚才活跃过、最新鲜的热连接
  maxSockets: 10000         // 维持全局高并发上限
};
const keepAliveHttpAgent = new http.Agent(agentOptions);
const keepAliveHttpsAgent = new https.Agent(agentOptions);

const getFetchAgent = function(_parsedURL) {
  return _parsedURL.protocol === 'http:' ? keepAliveHttpAgent : keepAliveHttpsAgent;
};

const { getAuthCode } = require('./captchaDecoder');
const ToolCallParser = require('./vcpLoop/toolCallParser');
const ToolExecutor = require('./vcpLoop/toolExecutor');
const StreamHandler = require('./handlers/streamHandler');
const NonStreamHandler = require('./handlers/nonStreamHandler');
const { createInteractionCompletion } = require('./handlers/interactionCompletion');

const VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER = '[[VCPToolUse=Forbidden]]';

function parseBooleanEnv(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') return defaultValue;
  return String(value).toLowerCase() === 'true';
}

function normalizeClientIp(ip) {
  if (ip && ip.substr(0, 7) === '::ffff:') {
    return ip.substr(7);
  }
  return ip || 'unknown';
}

function createCompactionKeepAlive({
  res,
  signal,
  stream,
  isAborted = () => Boolean(signal?.aborted),
  onPulse = null,
  intervalMs = 10000,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  let compactionTimer = null;
  const stop = () => {
    if (compactionTimer !== null) {
      clearIntervalFn(compactionTimer);
      compactionTimer = null;
    }
    signal?.removeEventListener?.('abort', stop);
    res?.off?.('close', stop);
    res?.off?.('finish', stop);
  };
  const start = () => {
    if (!stream || compactionTimer !== null || res.headersSent ||
        res.writableEnded || res.destroyed || isAborted()) return;
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const pulse = () => {
      if (res.writableEnded || res.destroyed || isAborted()) {
        stop();
        return;
      }
      onPulse?.();
      if (res.writableNeedDrain) return;
      try {
        res.write(': vcp-compaction-keepalive\n\n');
        res.flush?.();
      } catch (_) {
        stop();
      }
    };
    compactionTimer = setIntervalFn(pulse, intervalMs);
    compactionTimer.unref?.();
    signal?.addEventListener?.('abort', stop, { once: true });
    res.once?.('close', stop);
    res.once?.('finish', stop);
    pulse();
  };
  return { start, stop };
}

class ResponseReplayCache {
  constructor({ enabled = false, maxEntries = 100, debugMode = false } = {}) {
    this.enabled = enabled;
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : 100;
    this.debugMode = debugMode;
    this.cache = new Map();
  }

  buildKey(clientIp, messageId) {
    if (!this.enabled || !messageId) return null;
    return `${normalizeClientIp(clientIp)}::${String(messageId)}`;
  }

  get(key) {
    if (!this.enabled || !key || !this.cache.has(key)) return null;
    const value = this.cache.get(key);
    this.cache.delete(key);
    this.cache.set(key, value);
    return value;
  }

  set(key, entry) {
    if (!this.enabled || !key || !entry || !Array.isArray(entry.chunks) || entry.chunks.length === 0) return;
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, {
      ...entry,
      chunks: entry.chunks.map(chunk => Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk))),
      cachedAt: Date.now()
    });

    while (this.cache.size > this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }

    if (this.debugMode) {
      console.log(`[ResponseReplayCache] Cached response for key=${key}. entries=${this.cache.size}/${this.maxEntries}`);
    }
  }

  replay(key, req, res) {
    const entry = this.get(key);
    if (!entry) return false;

    if (this.debugMode) {
      console.log(`[ResponseReplayCache] Replaying cached response for key=${key}. No tool chain will be executed.`);
    }

    if (!res.headersSent) {
      res.status(entry.statusCode || 200);
      for (const [name, value] of Object.entries(entry.headers || {})) {
        if (value !== undefined && value !== null) {
          res.setHeader(name, value);
        }
      }
    }

    for (const chunk of entry.chunks) {
      if (res.writableEnded || res.destroyed) break;
      res.write(chunk);
    }

    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }

    return true;
  }
}

function installResponseCacheRecorder(res, { cache, cacheKey, id, clientIp, streamMode, debugMode, shouldSkipCache = null }) {
  if (!cache?.enabled || !cacheKey || res.__vcpReplayCacheRecorderInstalled) {
    return () => {};
  }

  res.__vcpReplayCacheRecorderInstalled = true;

  const capturedChunks = [];
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  let finalized = false;

  const captureChunk = (chunk, encoding) => {
    if (chunk === undefined || chunk === null) return;
    if (Buffer.isBuffer(chunk)) {
      capturedChunks.push(Buffer.from(chunk));
    } else {
      capturedChunks.push(Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
    }
  };

  res.write = function patchedWrite(chunk, encoding, callback) {
    captureChunk(chunk, encoding);
    return originalWrite(chunk, encoding, callback);
  };

  res.end = function patchedEnd(chunk, encoding, callback) {
    captureChunk(chunk, encoding);
    return originalEnd(chunk, encoding, callback);
  };

  const finalize = () => {
    if (finalized) return;
    finalized = true;

    if (typeof shouldSkipCache === 'function' && shouldSkipCache()) {
      if (debugMode) {
        console.log(`[ResponseReplayCache] Skip caching aborted request key=${cacheKey}`);
      }
      return;
    }

    const statusCode = res.statusCode || 200;
    if (statusCode >= 200 && statusCode < 500 && capturedChunks.length > 0) {
      cache.set(cacheKey, {
        id,
        clientIp,
        streamMode,
        statusCode,
        headers: res.getHeaders ? res.getHeaders() : {},
        chunks: capturedChunks
      });
    } else if (debugMode) {
      console.log(`[ResponseReplayCache] Skip caching key=${cacheKey}, status=${statusCode}, chunks=${capturedChunks.length}`);
    }
  };

  res.once('finish', finalize);

  return finalize;
}

/**
 * 从顶层 system 提示词中检测并移除 VCP 工具禁用占位符。
 * 只扫描首个连续 system 消息区间，避免普通上下文/用户内容误触发。
 * @param {Array} messages
 * @returns {boolean}
 */
function consumeVcpToolUseForbiddenPlaceholder(messages) {
  if (!Array.isArray(messages)) return false;

  let found = false;
  for (const msg of messages) {
    if (!msg || msg.role !== 'system') break;

    if (typeof msg.content === 'string') {
      if (msg.content.includes(VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER)) {
        found = true;
        msg.content = msg.content.split(VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER).join('');
      }
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.includes(VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER)) {
          found = true;
          part.text = part.text.split(VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER).join('');
        }
      }
    }
  }

  return found;
}

/**
 * 检测当前真实后端模型是否命中纯文本模型 Tag 列表（不区分大小写）。
 * 配合模型动态路由（VCPModelAuto / SemanticModelRouter）使用：
 * 当语义路由切换到不支持多模态的模型（如 deepseek-v4 / GLM-4.5）时，
 * 自动把 base64 翻译为文本，避免上游 API 报错或丢图。
 *
 * @param {string} modelName 真实后端模型名（已经过 ModelRedirect 与语义路由解析）
 * @param {string[]} tagList tag 数组（已统一为小写，由 server.js 解析）
 * @returns {boolean} 是否命中
 */
function isTextOnlyModelByTag(modelName, tagList) {
  if (!modelName || !Array.isArray(tagList) || tagList.length === 0) return false;
  const lowerName = String(modelName).toLowerCase();
  for (const tag of tagList) {
    if (!tag) continue;
    if (lowerName.includes(tag)) return true;
  }
  return false;
}

const INLINE_BASE64_MEDIA_RE = /^data:(image|audio|video)\/([^;,]+);base64,/i;
const DEFAULT_HEAVY_AUDIO_VIDEO_BASE64_CHARS = 2 * 1024 * 1024;

function getHeavyAudioVideoBase64Limit() {
  const configured = Number(process.env.HeavyInlineMediaBase64Chars);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_HEAVY_AUDIO_VIDEO_BASE64_CHARS;
}

function parseInlineMediaDataUri(part) {
  if (!part || part.type !== 'image_url' || !part.image_url || typeof part.image_url.url !== 'string') return null;
  const match = part.image_url.url.match(INLINE_BASE64_MEDIA_RE);
  if (!match) return null;
  return {
    kind: match[1].toLowerCase(),
    subtype: match[2].toLowerCase(),
    url: part.image_url.url
  };
}

function isInlineAudioVideoPart(part) {
  const parsed = parseInlineMediaDataUri(part);
  return Boolean(parsed && (parsed.kind === 'audio' || parsed.kind === 'video'));
}

function isHeavyInlineAudioVideoPart(part) {
  const parsed = parseInlineMediaDataUri(part);
  return Boolean(parsed && (parsed.kind === 'audio' || parsed.kind === 'video') && parsed.url.length > getHeavyAudioVideoBase64Limit());
}

function resolveMediaPreprocessorName(pm) {
  if (!pm || !pm.messagePreprocessors) return null;
  if (pm.messagePreprocessors.has('MultiModalProcessor')) return 'MultiModalProcessor';
  if (pm.messagePreprocessors.has('ImageProcessor')) return 'ImageProcessor';
  return null;
}

/**
 * 复用既有 TransBase64 / ImageProcessor (multimodal_cache.sqlite + <VCP_MULTIMODAL_INFO>) 管线，
 * 将指定消息范围内的目标内联媒体部分就地折叠为 <VCP_MULTIMODAL_INFO> 语义转写文本（不执行 + 模式还原）。
 */
async function foldMessagesMediaViaTfPlus(messages, {
  pluginManager: pm,
  requestPreprocessorConfig = {},
  beforeIndex = Array.isArray(messages) ? messages.length : 0,
  filterPart = isHeavyInlineAudioVideoPart
} = {}) {
  if (!Array.isArray(messages) || beforeIndex <= 0) return 0;
  const upper = Math.min(messages.length, beforeIndex);
  const processorName = resolveMediaPreprocessorName(pm);
  let foldedCount = 0;

  for (let i = 0; i < upper; i++) {
    const msg = messages[i];
    if (!msg || !Array.isArray(msg.content)) continue;
    const targetMediaParts = [];
    const textParts = [];
    const keptOtherParts = [];
    for (const part of msg.content) {
      if (filterPart(part)) {
        targetMediaParts.push(part);
      } else if (part && part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part);
      } else {
        keptOtherParts.push(part);
      }
    }
    if (targetMediaParts.length === 0) continue;

    let translatedTextParts = null;
    if (processorName && typeof pm.executeMessagePreprocessor === 'function') {
      try {
        const probeMessage = {
          role: 'user',
          content: JSON.parse(JSON.stringify([...textParts, ...targetMediaParts]))
        };
        const out = await pm.executeMessagePreprocessor(processorName, [probeMessage], {
          ...requestPreprocessorConfig,
          forRecall: false
        });
        const outContent = out?.[0]?.content;
        if (Array.isArray(outContent) && !outContent.some(filterPart)) {
          translatedTextParts = outContent.filter(p => !filterPart(p));
        }
      } catch (err) {
        console.warn(`[TransBase64+] 复用 ${processorName} 转译内联媒体失败，执行安全兜底折叠: ${err.message}`);
      }
    }

    if (!translatedTextParts) {
      const clonedTexts = textParts.length > 0
        ? JSON.parse(JSON.stringify(textParts))
        : [{ type: 'text', text: '' }];
      const fallbackBlock = '<VCP_MULTIMODAL_INFO>\n[多模态数据信息已提取:]\n[多模态转译服务未就绪，已省略不兼容或已消费的原始媒体字节]\n</VCP_MULTIMODAL_INFO>';
      clonedTexts[0].text = (clonedTexts[0].text ? clonedTexts[0].text.trim() + '\n' : '') + fallbackBlock;
      translatedTextParts = clonedTexts;
    }

    msg.content = [...translatedTextParts, ...keptOtherParts];
    foldedCount += targetMediaParts.length;
  }
  return foldedCount;
}

function convertAudioImageUrlsToInputAudio(messages) {
  let converted = 0;
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || !Array.isArray(msg.content)) continue;
    msg.content = msg.content.map(part => {
      const parsed = parseInlineMediaDataUri(part);
      if (!parsed || parsed.kind !== 'audio') return part;
      const fmt = /wav|x-wav/.test(parsed.subtype) ? 'wav' : (/mp3|mpeg/.test(parsed.subtype) ? 'mp3' : null);
      if (!fmt) return part;
      const commaIdx = parsed.url.indexOf(',');
      if (commaIdx < 0) return part;
      converted++;
      return {
        type: 'input_audio',
        input_audio: { data: parsed.url.slice(commaIdx + 1), format: fmt }
      };
    });
  }
  return converted;
}

/**
 * 检测一条消息（或其 content 数组）中是否包含 base64 多模态部分。
 * 仅用于 Force-Translate 触发判定，避免在没有图片/音视频的请求里空转翻译插件。
 *
 * @param {Array} messages 消息数组
 * @returns {boolean}
 */
function messagesContainBase64Media(messages) {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'system')) continue;
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (
        part &&
        part.type === 'image_url' &&
        part.image_url &&
        typeof part.image_url.url === 'string' &&
        /^data:(image|audio|video)\/[^;]+;base64,/.test(part.image_url.url)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Copy non-enumerable array metadata produced by upstream preprocessors.
 * OneRing attaches __oneRingMeta to the messages array itself; any pipeline
 * step that returns a fresh array must preserve it explicitly.
 */
function copyArrayMetadata(source, target) {
  if (!Array.isArray(source) || !Array.isArray(target)) return target;

  for (const key of Object.getOwnPropertyNames(source)) {
    if (/^(?:length|\d+)$/.test(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor) continue;
    try {
      Object.defineProperty(target, key, descriptor);
    } catch (e) {
      // Metadata preservation is best-effort and must not break request flow.
    }
  }

  return target;
}

/**
 * 检测工具返回结果是否为错误
 * @param {any} result - 工具返回的结果
 * @returns {boolean} - 是否为错误结果
 */
function isToolResultError(result) {
  if (result === undefined || result === null) {
    return false; // 空结果不视为错误
  }

  // 1. 对象形式的错误检测
  if (typeof result === 'object') {
    // 判定顺序必须先看明确成功标志：
    // 工具成功返回的正文/嵌套字段里可能包含“拒绝/错误/error”等业务文本，不能因此覆盖 status: success。
    if (
      result.success === true ||
      result.status === 'success' ||
      result.status === 'ok' ||
      result.ok === true
    ) {
      return false;
    }

    // 然后只信任结构化失败字段。
    if (
      result.error === true ||
      result.success === false ||
      result.status === 'error' ||
      result.status === 'failed' ||
      result.status === 'failure' ||
      result.ok === false
    ) {
      return true;
    }

    const codeValue = result.code ?? result.statusCode ?? result.httpStatus;
    const numericCode = Number(codeValue);
    if (Number.isFinite(numericCode) && numericCode >= 400 && numericCode < 600) {
      return true;
    }

    return false;
  }

  // 2. 字符串形式的错误检测（模糊匹配）
  if (typeof result === 'string') {
    const lowerResult = result.toLowerCase();

    // 检查是否以错误前缀开头（更可靠的判断）
    const errorPrefixes = [
      '[error]', '[错误]', '[失败]', 'error:', '错误：', '失败：'
    ];
    for (const prefix of errorPrefixes) {
      if (lowerResult.startsWith(prefix)) {
        return true;
      }
    }

    // 字符串仅接受显式错误前缀/格式，不再因正文任意位置包含“错误/失败/拒绝”等业务文本而误判。
    if (lowerResult.includes('error:') || lowerResult.includes('failed:')) {
      return true;
    }
  }

  return false;
}

/**
 * 格式化工具结果为字符串
 * @param {any} result - 工具返回的结果
 * @returns {string} - 格式化后的字符串
 */
function formatToolResult(result) {
  if (result === undefined || result === null) {
    return '(无返回内容)';
  }
  if (typeof result === 'object') {
    return JSON.stringify(result, null, 2);
  }
  return String(result);
}

async function getRealAuthCode(debugMode = false) {
  try {
    const authCodePath = path.join(__dirname, '..', 'Plugin', 'UserAuth', 'code.bin');
    // 使用正确的 getAuthCode 函数，它会自行处理文件读取和解码
    return await getAuthCode(authCodePath);
  } catch (error) {
    if (debugMode) {
      console.error('[VCPToolCode] Failed to read or decrypt auth code:', error);
    }
    return null; // Return null if code cannot be obtained
  }
}

async function applyModelFallbackForAttempt(options, candidates, attemptIndex, debugMode = false, prepareAttemptBodyForModel = null) {
  if (!options || typeof options.body !== 'string') {
    return options;
  }

  const hasCandidates = Array.isArray(candidates) && candidates.length > 0;
  const selectedModel = hasCandidates ? candidates[Math.min(attemptIndex, candidates.length - 1)] : null;
  if (!selectedModel && typeof prepareAttemptBodyForModel !== 'function') {
    return options;
  }

  try {
    const parsedBody = JSON.parse(options.body);
    if (!parsedBody || typeof parsedBody !== 'object') return options;

    const previousModel = parsedBody.model;
    const targetModel = selectedModel || previousModel;
    let bodyChanged = false;

    if (selectedModel && previousModel !== selectedModel) {
      parsedBody.model = selectedModel;
      bodyChanged = true;
      if (debugMode) {
        console.log(`[SemanticModelRouter] 容灾切换上游模型: ${previousModel} -> ${selectedModel} (attempt=${attemptIndex + 1})`);
      }
    }

    if (typeof prepareAttemptBodyForModel === 'function' && targetModel && Array.isArray(parsedBody.messages)) {
      const mediaChanged = await prepareAttemptBodyForModel(parsedBody, targetModel, {
        attemptIndex,
        previousModel,
        isFallbackAttempt: attemptIndex > 0 && Boolean(selectedModel && previousModel !== selectedModel)
      });
      if (mediaChanged) bodyChanged = true;
    }

    if (!bodyChanged && !selectedModel) return options;
    return {
      ...options,
      body: JSON.stringify(parsedBody)
    };
  } catch (error) {
    if (debugMode) {
      console.warn(`[SemanticModelRouter] 无法为本次重试替换模型，继续使用原始请求体: ${error.message}`);
    }
    return options;
  }
}

// Timeline diagnostics are local-only and independent of request replay/interrupt IDs.
function createTimelineTrace(req, res) {
  const id = req.headers['x-vcp-timeline-trace'];
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress);
  if (!loopback || req.body?.stream !== false || typeof id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return null;

  const started = performance.now();
  const emit = (stage, fields) => console.info('[VCPTimeLineTrace]', JSON.stringify({
    id, stage, elapsedMs: Math.round(performance.now() - started), ...fields
  }));
  let sequence = 0;
  res.once('finish', () => emit('toolbox_response_finished', { status: res.statusCode }));
  res.once('close', () => {
    if (!res.writableFinished) emit('toolbox_response_closed_early');
  });
  emit('toolbox_handler_entered');
  return { emit, nextAttempt: () => ++sequence, responses: new WeakMap() };
}

function computeRetryBackoffMs(baseDelay, attemptIndex, response = null) {
  const configuredMax = Number(process.env.API_RETRY_MAX_DELAY_MS);
  const maxDelayMs = Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : 30000;
  const retryAfterRaw = (response?.status === 429 || response?.status === 503)
    ? response?.headers?.get?.('retry-after')
    : null;
  if (typeof retryAfterRaw === 'string' && retryAfterRaw.trim()) {
    const trimmed = retryAfterRaw.trim();
    const parsedMs = /^\d+$/.test(trimmed)
      ? Number(trimmed) * 1000
      : Date.parse(trimmed) - Date.now();
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return Math.min(maxDelayMs, Math.ceil(parsedMs));
    }
  }
  const numericBase = Number(baseDelay);
  if (!Number.isFinite(numericBase) || numericBase <= 0) return 0;
  const exp = Math.min(maxDelayMs, numericBase * Math.pow(2, attemptIndex));
  const jitterFactor = 1 + Math.random() * 0.2;
  return Math.min(maxDelayMs, Math.round(exp * jitterFactor));
}

// A helper function to handle fetch with retries for specific status codes
// connectionTimeout: 连接超时安全网，防止上游 API 静默挂起导致永久等待（仅覆盖到收到响应头为止）
async function fetchWithRetry(
  url,
  options,
  { retries = 3, delay = 1000, debugMode = false, onRetry = null, connectionTimeout = 900000, modelFallbackCandidates = null, timelineTrace,
    noteLoopDispatch = null, prepareAttemptBodyForModel = null } = {},
) {
  const { default: fetch } = await import('node-fetch');
  const maxAttempts = Math.max(
    Number.isFinite(Number(retries)) && Number(retries) > 0 ? Math.floor(Number(retries)) : 1,
    Array.isArray(modelFallbackCandidates) ? modelFallbackCandidates.length : 0
  );
  let previousModel;
  let attemptOptions;
  for (let i = 0; i < maxAttempts; i++) {
    const model = modelFallbackCandidates?.[Math.min(i, modelFallbackCandidates.length - 1)];
    if (!attemptOptions || model !== previousModel) {
      options.signal?.throwIfAborted();
      // Always branch from the original context when switching fallback models.
      // Preparation errors are local: do not retry them as network failures.
      attemptOptions = await normalizeChatOptions(
        await applyModelFallbackForAttempt(options, modelFallbackCandidates, i, debugMode, prepareAttemptBodyForModel), model
      );
      previousModel = model;
    }
    // 为每次尝试创建独立的中止控制器，用于超时保护
    const attemptController = new AbortController();
    let didTimeout = false;
    let attempt;
    const externalSignal = options.signal;

    // 将外部中止信号转发给本次尝试的控制器
    let removeExternalListener = null;
    if (externalSignal) {
      if (externalSignal.aborted) {
        throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
      }
      const forwardAbort = () => attemptController.abort();
      externalSignal.addEventListener('abort', forwardAbort, { once: true });
      removeExternalListener = () => externalSignal.removeEventListener('abort', forwardAbort);
    }

    // 设置连接超时
    const timeoutId = connectionTimeout > 0
      ? setTimeout(() => { didTimeout = true; attemptController.abort(); }, connectionTimeout)
      : null;

    const cleanup = () => {
      if (timeoutId) clearTimeout(timeoutId);
      if (removeExternalListener) removeExternalListener();
    };

    try {
      attempt = timelineTrace?.nextAttempt();
      timelineTrace?.emit('upstream_fetch_started', { attempt });
      // 断点压缩：存档要复用实际发出的模型和请求体（见 vcpLoop/breakpointCompaction.js）。
      noteLoopDispatch?.(modelFallbackCandidates?.[Math.min(i, modelFallbackCandidates.length - 1)], attemptOptions.body);
      const response = await fetch(url, {
        ...attemptOptions,
        agent: getFetchAgent, // 注入防御性长连接池
        signal: attemptController.signal,
      });
      cleanup();
      // 容灾链在重试时会换模型：把这次实际请求的模型记在响应上，用量校准和渠道记忆按它归属。
      if (Array.isArray(modelFallbackCandidates) && modelFallbackCandidates.length > 0) {
        const attemptModel = modelFallbackCandidates[Math.min(i, modelFallbackCandidates.length - 1)];
        if (attemptModel) {
          try { Object.defineProperty(response, 'vcpAttemptModel', { value: attemptModel, configurable: true }); } catch (_) { }
        }
      }
      try {
        Object.defineProperty(response, 'vcpAttemptsUsed', { value: i + 1, configurable: true });
        Object.defineProperty(response, 'vcpMaxAttempts', { value: maxAttempts, configurable: true });
      } catch (_) { }
      if (timelineTrace) {
        timelineTrace.responses.set(response, attempt);
        timelineTrace.emit('upstream_headers_received', { attempt, status: response.status });
      }

      const nextCandidateModel = Array.isArray(modelFallbackCandidates) && modelFallbackCandidates.length > 1
        ? modelFallbackCandidates[Math.min(i + 1, modelFallbackCandidates.length - 1)]
        : null;
      const hasDistinctNextModel = Boolean(nextCandidateModel && nextCandidateModel !== model);

      // 402 Payment Required：上游余额耗尽（如 MiniMax 的 insufficient balance 1008、
      // 部分渠道的 quota exceeded）。这类失败换一张候选就能绕过，不进重试码会让默认模型
      // 余额用光后整条链路直接硬失败。
      // 但与 400 拒图同理：直连单模型时没有备胎，重试只会得到同样的 402，
      // 所以要求确实存在可切换的候选，避免无谓重试与错误反馈被拖慢。
      const balanceExhaustedWithFallback = response.status === 402
        && Array.isArray(modelFallbackCandidates)
        && modelFallbackCandidates.length > 1
        && hasDistinctNextModel;
      // 404（模型/部署不存在，含 OpenAI/Gemini/Anthropic/Azure 各方格式）及 403（单渠道无权限）：
      // 同一模型重试无意义，但在确有下一不同备援模型可切时立即顺移切候选。
      const modelUnavailableWithFallback = (response.status === 404 || response.status === 403)
        && hasDistinctNextModel;
      const isGatewayTransientStatus = response.status === 408
        || response.status === 429
        || response.status === 500
        || response.status === 502
        || response.status === 503
        || response.status === 504
        || (response.status >= 520 && response.status <= 529);
      let shouldRetryStatus = isGatewayTransientStatus || modelUnavailableWithFallback || balanceExhaustedWithFallback;
      let immediateModelSwitch = modelUnavailableWithFallback || balanceExhaustedWithFallback;
      let retryMessage = response.statusText;

      // Gemini / NewAPI 偶发特殊空回：上游可能以 401 返回包含 token 的错误文本
      // 例如：{"error":{"message":"Invalid token ..."}}
      // 这类并非 VCP 本地 Key 配置错误，而是上游瞬时 token 异常，可安全纳入重试；
      // 此外若确有下一不同备援模型可切，单渠道凭据失效（401）也允许顺移切候选。
      if (response.status === 401) {
        if (hasDistinctNextModel) {
          shouldRetryStatus = true;
          immediateModelSwitch = true;
        } else if (typeof response.clone === 'function') {
          try {
            timelineTrace?.emit('upstream_retry_body_read_started', { attempt });
            const responseBodyText = await response.clone().text();
            timelineTrace?.emit('upstream_retry_body_read_finished', { attempt });
            if (responseBodyText.toLowerCase().includes('token')) {
              shouldRetryStatus = true;
              retryMessage = responseBodyText || response.statusText;
            }
          } catch (bodyReadError) {
            timelineTrace?.emit('upstream_retry_body_read_failed', { attempt });
            if (debugMode) {
              console.warn(`[Fetch Retry] Failed to inspect 401 response body: ${bodyReadError.message}`);
            }
          }
        }
      } else if (response.status === 503 && typeof response.clone === 'function') {
        // 聚合网关（OneAPI/NewAPI 等）常以 503 返回无可用渠道/模型不存在：
        // 有下一备援模型时立即切候选无需退避空等；已无备援可切时不再对着死模型空转重试。
        try {
          const body503 = await response.clone().text();
          if (/model_not_found|no available channel|no_available_accounts|credential_unavailable|model[\s/_-]*not[\s/_-]*found|channel not found|无可用渠道|无可用账号|模型不存在/i.test(body503)) {
            if (hasDistinctNextModel) {
              immediateModelSwitch = true;
            } else {
              shouldRetryStatus = false;
            }
          }
        } catch (_) { }
      } else if (!hasDistinctNextModel && response.status === 429 && typeof response.clone === 'function') {
        try {
          const body429 = await response.clone().text();
          if (/\binsufficient_quota\b|\bbilling_not_active\b/i.test(body429)) {
            shouldRetryStatus = false;
          }
        } catch (_) { }
      }

      if (shouldRetryStatus) {
        if (i === maxAttempts - 1) {
          if (debugMode) {
            console.warn(`[Fetch Retry] Received status ${response.status}. All retries exhausted (${i + 1}/${maxAttempts}). Returning last response.`);
          }
          return response;
        }
        const currentDelay = immediateModelSwitch ? 0 : computeRetryBackoffMs(delay, i, response);
        if (debugMode) {
          console.warn(
            `[Fetch Retry] Received status ${response.status}. Retrying in ${currentDelay}ms... (${i + 1}/${maxAttempts})`,
          );
        }
        if (onRetry) {
          await onRetry(i + 1, { status: response.status, message: retryMessage });
        }
        if (currentDelay > 0) {
          await new Promise(resolve => setTimeout(resolve, currentDelay));
        }
        continue;
      }
      return response;
    } catch (error) {
      cleanup();
      if (attempt !== undefined) {
        const code = error?.code;
        const errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
        timelineTrace.emit(didTimeout ? 'upstream_headers_wait_timeout'
          : externalSignal?.aborted ? 'upstream_fetch_cancelled' : 'upstream_fetch_failed', { attempt, errorCode });
      }

      // 区分超时中止和外部中止
      if (error.name === 'AbortError') {
        if (didTimeout) {
          // 超时中止 → 视为可重试的网络错误
          const msg = `Connection timed out after ${connectionTimeout / 1000}s`;
          if (i === maxAttempts - 1) {
            console.error(`[Fetch Retry] ${msg}. All retries exhausted.`);
            throw new Error(msg);
          }
          if (debugMode) console.warn(`[Fetch Retry] ${msg}. Retrying... (${i + 1}/${retries})`);
          if (onRetry) {
            await onRetry(i + 1, { status: 'TIMEOUT', message: msg });
          }
          const timeoutDelay = computeRetryBackoffMs(delay, i);
          if (timeoutDelay > 0) await new Promise(resolve => setTimeout(resolve, timeoutDelay));
          continue;
        }
        // 外部中止（用户取消）→ 不重试
        if (debugMode) console.log('[Fetch Retry] Request was aborted. No retries will be attempted.');
        throw error;
      }

      if (i === maxAttempts - 1) {
        console.error(`[Fetch Retry] All retries failed. Last error: ${error.message}`);
        throw error;
      }
      const netDelay = computeRetryBackoffMs(delay, i);
      if (debugMode) {
        console.warn(
          `[Fetch Retry] Fetch failed with error: ${error.message}. Retrying in ${netDelay}ms... (${i + 1}/${retries})`,
        );
      }
      if (onRetry) {
        await onRetry(i + 1, { status: 'NETWORK_ERROR', message: error.message });
      }
      if (netDelay > 0) await new Promise(resolve => setTimeout(resolve, netDelay));
    }
  }
  throw new Error('Fetch failed after all retries.');
}

// 剥离 Markdown 代码块，避免 VCP Refresh 误扫源码示例中的伪 RAG 标签
function stripMarkdownCodeFencesForRagRefresh(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/```[\s\S]*?```/g, '');
}

// 上游请求的统一出口：流式请求默认请求真实用量，渠道不支持时自动去掉重发。
const sendWithStreamUsage = withStreamUsage(fetchWithRetry);
// 发送层改写了请求体（如加上 stream_options）时才把序列化结果交给断点压缩，没改就用它手里的对象。
function fetchUpstreamWithUsage(url, options, retryOptions) {
  const noteLoopDispatch = retryOptions?.noteLoopDispatch;
  if (!noteLoopDispatch) return sendWithStreamUsage(url, options, retryOptions);
  return sendWithStreamUsage(url, options, {
    ...retryOptions,
    noteLoopDispatch: (attemptModel, sentBody) =>
      noteLoopDispatch(attemptModel, sentBody === options.body ? undefined : sentBody),
  });
}

// 安全解析 RAG metadata：必须是合法 JSON 对象，否则跳过（不抛错污染用户请求）
function safeParseRagBlockMetadata(rawMetadata, debugMode = false) {
  if (typeof rawMetadata !== 'string') return null;
  const trimmed = rawMetadata.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    if (debugMode) console.warn(`[VCP Refresh] 跳过非 JSON metadata: ${trimmed.slice(0, 80)}`);
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch (e) {
    if (debugMode) console.warn(`[VCP Refresh] metadata JSON 解析失败，跳过: ${e.message}`);
    return null;
  }
}

// 辅助函数：根据新上下文刷新对话历史中由真实 system 消息承载的 RAG 区块
async function _refreshRagBlocksIfNeeded(messages, newContext, pluginManager, debugMode = false) {
  const ragPlugin = pluginManager.messagePreprocessors?.get('RAGDiaryPlugin');
  // 检查插件是否存在且是否实现了refreshRagBlock方法
  if (!ragPlugin || typeof ragPlugin.refreshRagBlock !== 'function') {
    if (debugMode) {
      console.log('[VCP Refresh] RAGDiaryPlugin 未找到或版本不兼容 (缺少 refreshRagBlock)，跳过刷新。');
    }
    return messages;
  }

  // 创建消息数组的深拷贝以安全地进行修改
  const newMessages = JSON.parse(JSON.stringify(messages));
  let hasRefreshed = false;

  // metadata 只接受 JSON 对象，避免误匹配源码示例、正则模板和未渲染占位符。
  const ragBlockRegex = /<!-- VCP_RAG_BLOCK_START\s+(\{[\s\S]*?\})\s+-->([\s\S]*?)<!-- VCP_RAG_BLOCK_END -->/g;

  for (let i = 0; i < newMessages.length; i++) {
    // 安全边界：只刷新协议层真实的 system 消息。
    // 不接受 assistant、普通 user 或通过文本前缀模拟的“虚拟 system-user”，
    // 否则客户端可自行构造合法 RAG metadata，在工具循环中触发任意日记本刷新。
    if (newMessages[i]?.role === 'system' && typeof newMessages[i].content === 'string') {
      // 先剥离 Markdown 代码围栏，避免扫描到示例中的伪 RAG 标签。
      let messageContent = stripMarkdownCodeFencesForRagRefresh(newMessages[i].content);

      // 快速检查是否存在标记，避免无效正则匹配
      if (!messageContent.includes('VCP_RAG_BLOCK_START')) {
        continue;
      }

      // 使用 replace 的回调函数模式来处理异步逻辑通常比较麻烦
      // 所以我们先收集所有匹配项，然后串行处理替换
      const matches = [...messageContent.matchAll(ragBlockRegex)];

      if (matches.length > 0) {
        if (debugMode) console.log(`[VCP Refresh] 消息[${i}]中发现 ${matches.length} 个 RAG 区块，准备刷新...`);

        // 我们从后往前替换，这样替换操作不会影响前面匹配项的索引位置（虽然 replace(str) 不依赖索引，但这是一个好习惯）
        // 这里为了简单，我们直接构建一个新的 content 字符串或使用 split/join 策略

        // 提到循环外并按 i > 0 门控，避免同条 system 消息含多个 RAG 块时重复扫描，且不切片防跨界错认
        let originalUserQuery = '';
        if (i > 0) {
          const intent = messageProcessor.resolveLatestIntentMessage(newMessages, {
            vcpIntentContext: newContext?.vcpIntentContext || null,
            endIndex: i - 1
          });
          originalUserQuery = intent.rawContent || '';
          if (debugMode && intent.index !== -1) {
            console.log(`[VCP Refresh] Found original intent query for refresh at index ${intent.index} (${intent.source}).`);
          }
        }
        if (!originalUserQuery && debugMode) {
          console.warn(`[VCP Refresh] Could not find a true user query for the RAG block at index ${i}. Refresh may be inaccurate.`);
        }

        for (const match of matches) {
          const fullMatchString = match[0]; // 完整的 ... const metadataJson = match[1];    // 第一个捕获组：元数据 JSON
          const metadataJson = match[1];

          try {
            const metadata = safeParseRagBlockMetadata(metadataJson, debugMode);
            if (!metadata) {
              continue;
            }

            if (debugMode) {
              console.log(`[VCP Refresh] 正在刷新区块 (${metadata.dbName})...`);
            }

            // 调用 RAG 插件的刷新接口, now with originalUserQuery
            const newBlock = await ragPlugin.refreshRagBlock(metadata, newContext, originalUserQuery);

            // 🟢 改进点4：关键修复！使用回调函数进行替换，防止 newBlock 中的 "$" 符号被解析为正则特殊字符
            // 这是一个极其常见的 Bug，导致包含 $ 的内容（如公式、代码）替换失败或乱码
            messageContent = messageContent.replace(fullMatchString, () => newBlock);

            hasRefreshed = true;

          } catch (e) {
            console.error("[VCP Refresh] 刷新 RAG 区块失败:", e.message);
            if (debugMode) console.error(e);
            // 出错时保持原样，不中断流程
          }
        }
        newMessages[i].content = messageContent;
      }
    }
  }

  if (hasRefreshed && debugMode) {
    console.log("[VCP Refresh] ✅ 对话历史中的 RAG 记忆区块已根据新上下文成功刷新。");
  }

  return newMessages;
}

class ChatCompletionHandler {
  constructor(config) {
    this.config = config;
    this.responseReplayCache = new ResponseReplayCache({
      enabled: parseBooleanEnv(config.responseReplayCacheEnabled ?? process.env.ResponseReplayCacheEnabled, false),
      maxEntries: parseInt(config.responseReplayCacheMaxEntries ?? process.env.ResponseReplayCacheMaxEntries, 10) || 100,
      debugMode: config.DEBUG_MODE
    });
    this.toolExecutor = new ToolExecutor({
      pluginManager: config.pluginManager,
      webSocketServer: config.webSocketServer,
      debugMode: config.DEBUG_MODE,
      vcpToolCode: config.VCPToolCode,
      getRealAuthCode: getRealAuthCode
    });
  }

  async handle(req, res, forceShowVCP = false) {
    const timelineTrace = createTimelineTrace(req, res);
    const {
      apiUrl,
      apiKey,
      modelRedirectHandler,
      pluginManager,
      activeRequests,
      writeDebugLog,
      writeChatLog,
      webSocketServer,
      DEBUG_MODE,
      SHOW_VCP_OUTPUT,
      VCPToolCode,
      maxVCPLoopStream,
      maxVCPLoopNonStream,
      apiRetries,
      apiRetryDelay,
      RAGMemoRefresh,
      apiConnectionTimeoutMs,
      enableRoleDivider, // 新增
      enableRoleDividerInLoop, // 新增
      roleDividerIgnoreList, // 新增
      roleDividerSwitches, // 新增
      roleDividerScanSwitches, // 新增
      roleDividerRemoveDisabledTags, // 新增
      chinaModel1, // 新增
      chinaModel1Cot, // 新增
      semanticModelRouter,
      multiModalForceTranslateModels: configForceTranslateModels, // 启动时快照（ENV）作为兜底
    } = this.config;

    // 优先从 multimodal-config.json 真相源拉取最新 tag 列表，失败时回退 ENV 快照
    let multiModalForceTranslateModels = configForceTranslateModels;
    if (multiModalConfigStore) {
      try {
        const liveTags = multiModalConfigStore.getForceTranslateModels();
        if (Array.isArray(liveTags)) {
          multiModalForceTranslateModels = liveTags;
        }
      } catch (storeReadErr) {
        // 静默回退，不阻塞请求
      }
    }

    const shouldShowVCP = SHOW_VCP_OUTPUT || forceShowVCP;
    const applyChinaModelThinkingControl = (body) => {
      if (!body || !body.model || !chinaModel1 || !Array.isArray(chinaModel1) || chinaModel1.length === 0) {
        return body;
      }

      const modelNameLower = String(body.model).toLowerCase();
      const isChinaModel = chinaModel1.some(m => modelNameLower.includes(String(m).toLowerCase()));
      if (!isChinaModel) return body;

      if (chinaModel1Cot) {
        body.thinking = { type: "enabled" };
      } else {
        delete body.thinking;
      }

      if (DEBUG_MODE) {
        console.log(`[ChinaModel] 模型 '${body.model}' 匹配成功。思维链状态: ${chinaModel1Cot ? '开启 (enabled)' : '关闭 (已移除字段)'}`);
      }

      return body;
    };

    let clientIp = normalizeClientIp(req.ip);
    const header = req.headers?.['x-vcp-node-callback'] ?? req.headers?.['x-aio-vcp-callback'];
    if (header !== undefined) {
      delete req.headers['x-vcp-node-callback'];
      delete req.headers['x-aio-vcp-callback'];
    }
    const toolScope = createNodeToolScope(pluginManager, webSocketServer, header);

    const id = req.body.requestId || req.body.messageId;
    let originalBody = req.body;
    const vcpchatExtensions = originalBody && typeof originalBody === 'object'
      ? originalBody.vcpchatExtensions
      : null;
    if (vcpchatExtensions !== undefined) {
      delete originalBody.vcpchatExtensions;
      const bindingCount = Array.isArray(vcpchatExtensions?.messageTimestampBindings)
        ? vcpchatExtensions.messageTimestampBindings.length
        : 0;
      console.log(`[VCPChatExtensions] Intercepted and stripped vcpchatExtensions before upstream forwarding. timestampBindings=${bindingCount}`);
    }
    const requestPreprocessorConfig = vcpchatExtensions
      ? { vcpchatExtensions }
      : {};
    // 请求独享，PluginManager 浅拷贝配置时仍保留此对象引用。
    requestPreprocessorConfig.tavernInteraction = {};
    const isOriginalRequestStreaming = originalBody.stream === true;
    const vmpRequestedModel = originalBody.model;
        const vmpReserved = typeof vmpRequestedModel === "string" &&
            vmpRequestedModel.trim().toLowerCase().startsWith("vmp/");
        let vmpRequestBinding = null;
        const responseCacheKey = vmpReserved ? null : this.responseReplayCache.buildKey(toolScope ? `${clientIp}:${toolScope.sourceServerId}` : clientIp, id);

    if (responseCacheKey && this.responseReplayCache.replay(responseCacheKey, req, res)) {
      return;
    }

    // 先消费原始顶层系统提示词的压缩指令，再记录客户端历史；展开出的内容不能改变压缩配置。
    const loopCompactionPrompt = consumeLoopCompactionPrompt(originalBody.messages);
    // 话题主工作的首页（VCPChat 随请求带来）：出站附方向卡，压缩存档附首页。
    const projectHome = createProjectHome(vcpchatExtensions?.projectHome);
    const loopCompaction = vmpReserved ? null : createLoopCompaction({
      model: originalBody.model, requestId: id, chat: vcpchatExtensions?.loopCompaction, prompt: loopCompactionPrompt,
      checkpointAppendix: projectHome?.checkpointAppendix,
    });
    loopCompaction?.noteRequestIn(originalBody.messages);

    // 命中 replay 缓存的请求直接返回，仅在真正进入预处理管线时构建请求级意图上下文。
    const vcpIntentContext = buildVcpIntentContext(originalBody.messages, vcpchatExtensions);
    if (vcpIntentContext) {
      requestPreprocessorConfig.vcpIntentContext = vcpIntentContext;
    }

    const abortController = new AbortController();
    const handoffGate = createHandoffGate(abortController.signal);
    requestPreprocessorConfig.signal = abortController.signal;

    const throwIfRequestAborted = () => {
      if (abortController.signal.aborted || activeRequests.get(id)?.aborted) {
        const abortErr = new Error('Request aborted during preprocessing');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
    };

    let clientDisconnectedAbortReason = null;
    let cleanupClientDisconnectListeners = () => {};
    let lastActivityTouchMs = 0;
    const touchRequestActivity = () => {
      if (!id) return;
      const now = Date.now();
      if (now - lastActivityTouchMs < 1000) return;
      lastActivityTouchMs = now;
      const reqEntry = activeRequests?.get?.(id);
      if (reqEntry) reqEntry.lastActivityAt = now;
    };
    // Blocking request-start compaction can outlast the client's HTTP headers timeout.
    // Keep the downstream stream alive until the normal response handler takes over.
    const { start: startCompactionKeepAlive, stop: stopCompactionKeepAlive } = createCompactionKeepAlive({
      res,
      signal: abortController.signal,
      stream: isOriginalRequestStreaming,
      isAborted: () => Boolean(abortController.signal.aborted || activeRequests?.get?.(id)?.aborted),
      onPulse: touchRequestActivity,
    });
    let responseHandlerStarted = false;
    let finalizeResponseCacheRecorder = () => {};
    let interactionCompletion = null;
    let interactionOutcomeAccepted = false;

    if (responseCacheKey) {
      finalizeResponseCacheRecorder = installResponseCacheRecorder(res, {
        cache: this.responseReplayCache,
        cacheKey: responseCacheKey,
        id,
        clientIp,
        streamMode: isOriginalRequestStreaming,
        debugMode: DEBUG_MODE,
        shouldSkipCache: () => Boolean(
          abortController.signal.aborted
          || clientDisconnectedAbortReason
          || activeRequests.get(id)?.aborted
        )
      });
    }

    if (id) {
      if (isOriginalRequestStreaming && !res.headersSent) {
        res.setHeader('x-vcp-tool-loop-handoff', '1');
      }
      const initialRequestNow = Date.now();
      activeRequests.set(id, {
        req,
        res,
        abortController,
        timestamp: initialRequestNow,
        lastActivityAt: initialRequestNow,
        aborted: false, // 修复 Bug #4: 添加中止标志
        abortReason: null,
        handoffGate
      });

      // 通用前端兼容：如果客户端没有显式调用 /v1/interrupt，
      // 但 HTTP/SSE 连接已经断开，则把传输层断联转换为同一条级联中止链路。
      // 注意：这里不能区分“用户点停止 / 刷新页面 / 网络断线 / 代理断开”，统一视为客户端不再等待响应。
      const triggerClientDisconnectAbort = (reason) => {
        const requestData = activeRequests.get(id);
        if (!requestData) return;

        // 正常完成的响应也会触发 close，此时不能误杀已经完成的请求。
        if (res.writableEnded) return;

        if (requestData.aborted) return;

        requestData.aborted = true;
        requestData.abortReason = reason;
        clientDisconnectedAbortReason = reason;

        if (!abortController.signal.aborted) {
          abortController.abort();
        }

        console.log(`[ClientDisconnect] Request ${id} aborted due to ${reason}. Upstream cascade abort triggered.`);
      };

      const onReqAborted = () => triggerClientDisconnectAbort('request_aborted');
      const onReqClose = () => {
        if (req.aborted && !res.writableEnded) {
          triggerClientDisconnectAbort('request_close_after_abort');
        }
      };
      const onResClose = () => {
        if (!res.writableEnded) {
          triggerClientDisconnectAbort('response_close_before_finish');
        }
      };

      req.on('aborted', onReqAborted);
      req.on('close', onReqClose);
      res.on('close', onResClose);

      cleanupClientDisconnectListeners = () => {
        req.off('aborted', onReqAborted);
        req.off('close', onReqClose);
        res.off('close', onResClose);
      };
    }

    // --- 上下文控制 (Context Control) ---
    // 1. 拦截 contextTokenLimit 参数：它是 VCP 自己的预算参数，不发给上游。
    //    裁剪和预算检查都放在所有展开完成之后（见下方「出站前预算」），
    //    因为展开前的消息体积和真正发给模型的体积可以差出很多。
    const agentDelegation = isAgentDelegation(req);
    const rawDelegationFallbacks = agentDelegation && Array.isArray(originalBody.delegationFallbackModels)
      ? originalBody.delegationFallbackModels
      : null;
    if (Object.prototype.hasOwnProperty.call(originalBody, 'delegationFallbackModels')) {
      delete originalBody.delegationFallbackModels;
    }
    const contextTokenLimit = agentDelegation ? delegationLimit(originalBody.contextTokenLimit) : originalBody.contextTokenLimit;
    if (contextTokenLimit !== undefined) {
      if (DEBUG_MODE) console.log(`[ContextControl] 检测到 contextTokenLimit: ${contextTokenLimit}`);
      delete originalBody.contextTokenLimit;
    }
    const inboundBudgetEstimate = (agentDelegation || contextBudget.guardMode() !== 'off') && contextBudget.effectiveLimit(contextTokenLimit)
      ? contextBudget.estimateBodyTokens(originalBody)
      : 0;

    try {
      if (vmpReserved) {
                throwIfRequestAborted();
                const extension = this.config.resolveVmpModelExtension?.();
                if (!extension || typeof extension.bindExtension !== "function") {
                    throw new Error("VMP_EXTENSION_UNAVAILABLE");
                }
                vmpRequestBinding = await extension.bindExtension({
                    req, model: vmpRequestedModel, signal: abortController.signal,
                    semanticModelRouter, modelRedirectHandler, agentDelegation,
                    // A non-streaming request returns only after the whole reply; bytes still
                    // arriving from the provider mean the request is alive, not idle.
                    onProgress: touchRequestActivity
                });
                throwIfRequestAborted();
                if (!vmpRequestBinding ||
                    typeof vmpRequestBinding.transport !== "function" ||
                    typeof vmpRequestBinding.release !== "function" ||
                    this.config.resolveVmpModelExtension?.() !== extension ||
                    originalBody.model !== vmpRequestedModel) {
                    throw new Error("VMP_EXTENSION_BINDING_FAILED");
                }
            } else if (originalBody.model) {
        const originalModel = originalBody.model;
        const isSemanticRoutingModel = semanticModelRouter && typeof semanticModelRouter.isRoutingModel === 'function'
          ? semanticModelRouter.isRoutingModel(originalModel)
          : false;

        if (!isSemanticRoutingModel) {
          const redirectedModel = modelRedirectHandler.redirectModelForBackend(originalModel);
          if (redirectedModel !== originalModel) {
            originalBody = { ...originalBody, model: redirectedModel };
            console.log(`[ModelRedirect] 客户端请求模型 '${originalModel}' 已重定向为后端模型 '${redirectedModel}'`);
          }

          // --- 国产A类模型推理功能控制 (ChinaModel Thinking Control) ---
          applyChinaModelThinkingControl(originalBody);
        } else if (DEBUG_MODE) {
          console.log(`[SemanticModelRouter] 检测到语义路由模型 '${originalModel}'，延后到消息预处理完成后选择真实后端模型。`);
        }
      }

      await writeDebugLog('LogInput', originalBody);

      const vcpToolUseForbidden = consumeVcpToolUseForbiddenPlaceholder(originalBody.messages);
      if (vcpToolUseForbidden && DEBUG_MODE) {
        console.log(`[VCPToolUse] Detected ${VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER} in top-level system prompt. Tool parsing/execution is disabled for this request.`);
      }

      let shouldProcessMedia = false;
      let shouldProcessMediaPlus = false;
      if (originalBody.messages && Array.isArray(originalBody.messages)) {
        for (const msg of originalBody.messages) {
          let foundPlaceholderInMsg = false;
          let foundPlusPlaceholderInMsg = false;
          if (msg.role === 'user' || msg.role === 'system') {
            if (typeof msg.content === 'string') {
              if (msg.content.includes('{{TransBase64+}}')) {
                foundPlusPlaceholderInMsg = true;
                msg.content = msg.content.replace(/\{\{TransBase64\+\}\}/g, '');
              } else if (msg.content.includes('{{TransBase64}}')) {
                foundPlaceholderInMsg = true;
                msg.content = msg.content.replace(/\{\{TransBase64\}\}/g, '');
              }
            } else if (Array.isArray(msg.content)) {
              for (const part of msg.content) {
                if (part.type === 'text' && typeof part.text === 'string') {
                  if (part.text.includes('{{TransBase64+}}')) {
                    foundPlusPlaceholderInMsg = true;
                    part.text = part.text.replace(/\{\{TransBase64\+\}\}/g, '');
                  } else if (part.text.includes('{{TransBase64}}')) {
                    foundPlaceholderInMsg = true;
                    part.text = part.text.replace(/\{\{TransBase64\}\}/g, '');
                  }
                }
              }
            }
          }
          if (foundPlaceholderInMsg || foundPlusPlaceholderInMsg) {
            shouldProcessMedia = true;
            if (foundPlusPlaceholderInMsg) {
              shouldProcessMediaPlus = true;
            }
            if (DEBUG_MODE) console.log(`[Server] Media translation enabled by ${foundPlusPlaceholderInMsg ? '{{TransBase64+}}' : '{{TransBase64}}'} placeholder.`);
            // Removed break to ensure all + modifiers are processed if present in multiple messages
          }
        }
      }

      // --- VCPTavern 优先处理 ---
      // 在任何变量替换之前，首先运行 VCPTavern 来注入预设内容
      const tavernRoles = require('./context/tavernRoles').createTavernRoles();
      let tavernProcessedMessages = originalBody.messages;
      if (pluginManager.messagePreprocessors.has('VCPTavern')) {
        if (DEBUG_MODE) console.log(`[Server] Calling priority message preprocessor: VCPTavern`);
        try {
          tavernProcessedMessages = await pluginManager.executeMessagePreprocessor('VCPTavern', originalBody.messages, { ...requestPreprocessorConfig, registerTavernRole: tavernRoles.register });
        } catch (pluginError) {
          console.error(`[Server] Error in priority preprocessor VCPTavern:`, pluginError);
        }
      }

      // --- 语义模型路由：在变量替换前确定真实后端模型 ---
      // 这一步必须放在 VCPTavern 之后、变量替换之前：
      // 1) 路由依据已经包含 Tavern 注入的最新 user/assistant 上下文，更贴近真实意图。
      // 2) 在变量替换前完成，使后续的 SarPrompt、ChinaModel 等模型相关注入能针对真实路由模型生效。
      let semanticRoutePlan = null;
      let semanticModelFallbackCandidates = null;
      if (!vmpReserved && semanticModelRouter && typeof semanticModelRouter.isRoutingModel === 'function' && semanticModelRouter.isRoutingModel(originalBody.model)) {
        semanticRoutePlan = await semanticModelRouter.resolveRoute({
          requestedModel: originalBody.model,
          messages: tavernProcessedMessages,
          pluginManager
        });

        if (semanticRoutePlan && semanticRoutePlan.active) {
          const rawCandidates = Array.isArray(semanticRoutePlan.candidates) && semanticRoutePlan.candidates.length > 0
            ? semanticRoutePlan.candidates
            : [semanticRoutePlan.selectedModel];

          semanticModelFallbackCandidates = rawCandidates
            .map(model => modelRedirectHandler.redirectModelForBackend(model))
            .filter(Boolean)
            .filter((model, index, arr) => arr.indexOf(model) === index);

          const selectedBackendModel = semanticModelFallbackCandidates[0] || modelRedirectHandler.redirectModelForBackend(semanticRoutePlan.selectedModel);
          const previousModel = originalBody.model;
          originalBody = { ...originalBody, model: selectedBackendModel };

          if (DEBUG_MODE || previousModel !== selectedBackendModel) {
            console.log(
              `[SemanticModelRouter] 请求模型 '${previousModel}' 已路由到 '${selectedBackendModel}' ` +
              `(preset=${semanticRoutePlan.presetName}, reason=${semanticRoutePlan.reason}, candidates=${semanticModelFallbackCandidates.join(' -> ')})`
            );
          }

          applyChinaModelThinkingControl(originalBody);
        }
      }

      if (agentDelegation && Array.isArray(rawDelegationFallbacks) && rawDelegationFallbacks.length > 0 && !vmpReserved) {
        const baseCandidates = Array.isArray(semanticModelFallbackCandidates) && semanticModelFallbackCandidates.length > 0
          ? semanticModelFallbackCandidates
          : [originalBody.model];
        const extraCandidates = rawDelegationFallbacks
          .map(model => typeof model === 'string' ? model.trim() : '')
          .filter(Boolean)
          .map(model => modelRedirectHandler?.redirectModelForBackend ? modelRedirectHandler.redirectModelForBackend(model) : model)
          .filter(Boolean);
        const combinedCandidates = [...baseCandidates, ...extraCandidates]
          .filter((model, index, arr) => Boolean(model) && arr.indexOf(model) === index);
        if (combinedCandidates.length > 1) {
          semanticModelFallbackCandidates = combinedCandidates;
        }
      }

      tavernRoles.resolve(tavernProcessedMessages, originalBody.model);
      requestPreprocessorConfig.model = originalBody.model;
      // --- 纯文本模型强制翻译多模态 ---
      // 当语义路由 / ModelRedirect 解析后的真实后端模型命中
      // MultiModalForceTranslateModels 列表（不区分大小写、tag 子串匹配）时：
      // 1) 自动开启多模态翻译（无视用户是否配置 {{TransBase64}}/{{TransBase64+}}）
      // 2) 强制关闭 + 模式的 base64 还原（因为目标模型是纯文本模型，无法处理 base64）
      // 3) 初始请求仍仅在消息确实含有 base64 多模态时执行翻译，避免空转翻译插件
      // 4) 该标记也会传递给 VCP loop，用于工具回包后才出现 image_url 的情况
      const isTextOnlyForceTranslateModel = Array.isArray(multiModalForceTranslateModels) &&
        multiModalForceTranslateModels.length > 0 &&
        isTextOnlyModelByTag(originalBody.model, multiModalForceTranslateModels);
      if (
        isTextOnlyForceTranslateModel &&
        messagesContainBase64Media(tavernProcessedMessages)
      ) {
        const previousMode = shouldProcessMediaPlus ? 'TransBase64+' : (shouldProcessMedia ? 'TransBase64' : 'none');
        shouldProcessMedia = true;
        shouldProcessMediaPlus = false; // 关键：禁用还原 base64
        console.log(
          `[MultiModalForceTranslate] 模型 '${originalBody.model}' 命中纯文本模型 tag 列表，` +
          `自动启用多模态文本翻译并禁用 base64 还原（先前模式: ${previousMode}）。`
        );
      }

      // --- 统一处理所有变量替换 ---
      // 创建一个包含所有所需依赖的统一上下文
      throwIfRequestAborted();
      const processingContext = {
        pluginManager: toolScope || pluginManager,
        webSocketServer,
        cachedEmojiLists: this.config.cachedEmojiLists,
        detectors: this.config.detectors,
        superDetectors: this.config.superDetectors,
        DEBUG_MODE,
        signal: abortController.signal,
        vcpIntentContext: requestPreprocessorConfig.vcpIntentContext || null,
        messages: tavernProcessedMessages, // 将近期消息列表传递下去，用于支持上下文动态折叠 (Contextual Folding)
        // 静态/混合/分布式插件上报内容由 preprocessor_order.json 中的
        // $StaticPlaceholderInjection 虚拟阶段注入，避免动态网页文本在
        // CapturePreprocessor 之前生成可执行截图占位符。
        deferStaticPluginPlaceholders: true,
        // 🔒 灵魂级占位符去重：跨消息共享展开状态
        // Agent 类：整个上下文只允许展开一个 agent（第一个遇到的），后续所有 agent 占位符均不展开
        // Toolbox 类：每种 toolbox 各允许展开一次，同名重复出现时不再展开
        // VCP 工具 / 静态插件 / 全局清单类：每种在整个请求生命周期内只展开一次
        expandedAgentName: null,    // string | null - 已展开的唯一 Agent 别名
        expandedToolboxes: new Set(), // Set<string> - 已展开的 Toolbox 别名集合
        expandedVcpTools: new Set(), // Set<string> - 已展开的 VCP 工具别名集合
        expandedStaticPlaceholders: new Set(), // Set<string> - 已展开的静态插件占位符集合
        expandedGlobalPlaceholders: new Set() // Set<string> - 已展开的全局清单占位符集合
      };

      // 🔒 顺序处理消息（非并发），确保 agent/toolbox 的"首次展开"语义正确
      // 如果使用 Promise.all 并发，多条消息可能同时展开同一个 agent，违反"只展开一个"的约束
      let processedMessages = [];
      const intentCtxForReplace = processingContext.vcpIntentContext || null;
      const survivingIntentBindings = intentCtxForReplace
        ? computeSurvivingIntentBindings(intentCtxForReplace, tavernProcessedMessages, { allowStripContextTail: false })
        : null;
      const usedIntentFallbackEntries = survivingIntentBindings ? new Set() : null;
      for (let msgIndex = 0; msgIndex < tavernProcessedMessages.length; msgIndex++) {
        const msg = tavernProcessedMessages[msgIndex];
        throwIfRequestAborted();
        if (msg && (msg.role === 'tool' || msg.role === 'function')) {
          processedMessages.push(JSON.parse(JSON.stringify(msg)));
          continue;
        }
        const newMessage = JSON.parse(JSON.stringify(msg));
        if (newMessage.content && typeof newMessage.content === 'string') {
          newMessage.content = await messageProcessor.replaceAgentVariables(
            newMessage.content,
            originalBody.model,
            msg.role,
            processingContext,
          );
        } else if (Array.isArray(newMessage.content)) {
          const newParts = [];
          for (const part of newMessage.content) {
            if (part.type === 'text' && typeof part.text === 'string') {
              const newPart = JSON.parse(JSON.stringify(part));
              newPart.text = await messageProcessor.replaceAgentVariables(
                newPart.text,
                originalBody.model,
                msg.role,
                processingContext,
              );
              newParts.push(newPart);
            } else {
              newParts.push(part);
            }
          }
          newMessage.content = newParts;
        }
        if (intentCtxForReplace && msg && msg.role === 'assistant') {
          recordPostReplaceIntentHash(
            intentCtxForReplace,
            msgIndex,
            msg,
            newMessage,
            survivingIntentBindings,
            usedIntentFallbackEntries,
            { allowStripContextTail: false }
          );
        }
        processedMessages.push(newMessage);
      }
      if (DEBUG_MODE) await writeDebugLog('LogAfterVariableProcessing', processedMessages);

      if (shouldProcessMedia && shouldProcessMediaPlus) {
        for (const msg of processedMessages) {
          if (msg.role === 'user' && Array.isArray(msg.content)) {
            const mediaParts = msg.content.filter(part => part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string' && /^data:(image|audio|video)\/[^;]+;base64,/.test(part.image_url.url));
            if (mediaParts.length > 0) {
              msg.__vcp_media_backup__ = JSON.parse(JSON.stringify(mediaParts));
            }
          }
        }
      }

      // --- 可排序消息处理管线 ---
      // VCPTavern 已在变量展开前执行；其余真实预处理器与静态占位符注入
      // 严格遵循 preprocessor_order.json，确保动态插件文本不能污染前置捕获指令。
      const STATIC_PLACEHOLDER_INJECTION_STAGE = '$StaticPlaceholderInjection';
      const selectedMediaProcessor = pluginManager.messagePreprocessors.has('MultiModalProcessor')
        ? 'MultiModalProcessor'
        : 'ImageProcessor';
      const orderedPipeline = Array.isArray(pluginManager.preprocessorOrder)
        ? pluginManager.preprocessorOrder
        : Array.from(pluginManager.messagePreprocessors.keys());

      for (const name of orderedPipeline) {
        throwIfRequestAborted();
        if (name === 'VCPTavern') continue;

        if (name === STATIC_PLACEHOLDER_INJECTION_STAGE) {
          if (DEBUG_MODE) console.log('[Server] Injecting static/hybrid/distributed plugin placeholders.');
          processedMessages = await messageProcessor.injectStaticPluginPlaceholdersInMessages(
            processedMessages,
            {
              ...processingContext,
              messages: processedMessages
            }
          );
          continue;
        }

        if (name === 'ImageProcessor' || name === 'MultiModalProcessor') {
          if (!shouldProcessMedia || name !== selectedMediaProcessor) continue;
        }

        if (!pluginManager.messagePreprocessors.has(name)) continue;

        if (DEBUG_MODE) console.log(`[Server] Calling message preprocessor: ${name}`);
        try {
          processedMessages = await pluginManager.executeMessagePreprocessor(
            name,
            processedMessages,
            requestPreprocessorConfig
          );
        } catch (pluginError) {
          if (pluginError?.name === 'AbortError' || abortController.signal.aborted) {
            throwIfRequestAborted();
            throw pluginError;
          }
          console.error(`[Server] Error in preprocessor ${name}:`, pluginError);
        }
      }
      if (DEBUG_MODE) await writeDebugLog('LogAfterPreprocessors', processedMessages);

      // --- TransBase64+ Cleanup & Restore ---
      // 历史轮次 (< latestRealUserIdxForPlus) 中的 >2MB 大体积音视频不再还原原始 Base64，
      // 直接留存 ImageProcessor 已提取的 <VCP_MULTIMODAL_INFO> 语义转写块 (#860)。
      if (shouldProcessMediaPlus) {
        const latestRealUserIdxForPlus = contextBudget.lastRealUserIndex(processedMessages);
        for (let msgIdx = 0; msgIdx < processedMessages.length; msgIdx++) {
          const msg = processedMessages[msgIdx];
          if (msg.role === 'user') {
            const isHistoricalTurn = latestRealUserIdxForPlus > 0 && msgIdx < latestRealUserIdxForPlus;
            const backupList = Array.isArray(msg.__vcp_media_backup__) ? msg.__vcp_media_backup__ : [];
            const hasHistoricalHeavyAudioVideo = isHistoricalTurn && backupList.some(isHeavyInlineAudioVideoPart);
            const restorableBackup = hasHistoricalHeavyAudioVideo
              ? backupList.filter(p => !isHeavyInlineAudioVideoPart(p))
              : backupList;

            if (!hasHistoricalHeavyAudioVideo) {
              // Remove the info block
              if (typeof msg.content === 'string') {
                msg.content = msg.content.replace(/<VCP_MULTIMODAL_INFO>[\s\S]*?<\/VCP_MULTIMODAL_INFO>/g, '');
              } else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                  if (part.type === 'text' && typeof part.text === 'string') {
                    part.text = part.text.replace(/<VCP_MULTIMODAL_INFO>[\s\S]*?<\/VCP_MULTIMODAL_INFO>/g, '');
                  }
                }
              }
            }

            // Restore the backup (excluding historical >2MB audio/video that stays in <VCP_MULTIMODAL_INFO>)
            if (msg.__vcp_media_backup__) {
              if (restorableBackup.length > 0) {
                if (typeof msg.content === 'string') {
                  msg.content = [
                    { type: 'text', text: msg.content },
                    ...restorableBackup
                  ];
                } else if (Array.isArray(msg.content)) {
                  msg.content = [
                    ...msg.content,
                    ...restorableBackup
                  ];
                }
              }
              delete msg.__vcp_media_backup__;
            }
          }
        }
        if (DEBUG_MODE) console.log(`[Server] TransBase64+ cleanup and media restore complete.`);
      }

      // --- Detector / SuperDetector 后置处理 ---
      // 保证所有消息预处理器执行完成后，再统一应用 Detector 与 SuperDetector；
      // Role Divider 必须在其后作为最终消息拆分步骤。
      // Detector 会返回 fresh array；必须显式保护 OneRing 等预处理器挂在数组上的非枚举元数据。
      const messagesBeforeDetectors = processedMessages;
      processedMessages = copyArrayMetadata(
        messagesBeforeDetectors,
        messageProcessor.applyDetectorsToMessages(processedMessages, processingContext)
      );
      if (DEBUG_MODE) await writeDebugLog('LogAfterDetectors', processedMessages);

      // --- 角色分割处理 (Role Divider) - 最终阶段 ---
      if (enableRoleDivider) {
        if (DEBUG_MODE) console.log('[Server] Applying Role Divider processing (Final Stage)...');
        // skipCount: 1 to exclude the initial SystemPrompt from splitting
        processedMessages = roleDivider.process(processedMessages, {
          ignoreList: roleDividerIgnoreList,
          switches: roleDividerSwitches,
          scanSwitches: roleDividerScanSwitches,
          removeDisabledTags: roleDividerRemoveDisabledTags,
          skipCount: 1
        });
        if (DEBUG_MODE) await writeDebugLog('LogAfterFinalRoleDivider', processedMessages);
      }

      // --- 出站前预算：压缩与裁剪 ---
      // 所有展开和拆分都已完成，这里量到的才是模型真正收到的体积。
      // 预算 = 请求里的 contextTokenLimit 与服务端硬上限取小；非法值（负数、非数字）视为没有。
      const budgetGuard = contextBudget.createBudgetGuard({
        limit: contextTokenLimit,
        mode: agentDelegation ? 'enforce' : undefined,
        model: originalBody.model,
        requestId: req.body.requestId || req.body.messageId || null
      });
      // Delegation already trimmed whole heartbeats; generic pruning could drop the original user task.
      const pruningEnabled = !agentDelegation && contextManager.isPruningEnabled();
      if (budgetGuard.enforcing && Array.isArray(processedMessages)) {
        // 第一步（仅 enforce）：超预算时先把历史里较早的工具结果压成摘要（当前轮不动）。它们通常占了
        // 绝大部分体积，压掉之后多数请求就不需要删消息、也不需要拒绝了。
        // observe / off 不改写任何消息内容，即使服务端开了裁剪也一样。
        const draftBody = () => ({ ...originalBody, messages: processedMessages });
        const isOverBudget = () => budgetGuard.estimate(draftBody()) > budgetGuard.limit;
        if (isOverBudget()) {
          const slimmedMessages = copyArrayMetadata(processedMessages, processedMessages.slice());
          const beforeSlim = budgetGuard.estimate(draftBody());
          const slimmedCount = contextBudget.slimToFit(slimmedMessages, undefined,
            () => budgetGuard.estimate({ ...originalBody, messages: slimmedMessages }) > budgetGuard.limit);
          if (slimmedCount > 0) {
            processedMessages = slimmedMessages;
            console.warn(`[ContextBudget] 超预算，已压缩历史中 ${slimmedCount} 条消息里的工具结果: ${beforeSlim} -> ${budgetGuard.estimate(draftBody())} / ${budgetGuard.limit}`);
          }
        }
      }
      // 第二步：裁剪（需服务端开启）。
      if (budgetGuard.limit !== null && pruningEnabled && Array.isArray(processedMessages)) {
        const messagesBeforePrune = processedMessages;
        const prunedMessages = await contextManager.pruneMessagesSmart(
          processedMessages,
          budgetGuard.messageBudget(originalBody),
          DEBUG_MODE,
          { vcpIntentContext: requestPreprocessorConfig.vcpIntentContext || null }
        );
        if (prunedMessages !== messagesBeforePrune) {
          processedMessages = copyArrayMetadata(messagesBeforePrune, prunedMessages);
          if (DEBUG_MODE) console.log(`[ContextControl] 上下文已修剪: ${messagesBeforePrune.length} -> ${processedMessages.length} 条消息`);
        }
      }

      // ToolLoop 从这份上下文起步；显示名仅在模型出站投影中剥离。
      originalBody.messages = processedMessages;
      // 断点压缩：上一句压缩过、历史对得上时，换成上次实际发出的那份（含存档），再接上这一句。
      loopCompaction?.carryInto(originalBody.messages);

      let oneRingResponseMeta = null;
      try {
        const oneRingModule = pluginManager?.messagePreprocessors?.get?.('OneRing');
        if (oneRingModule && typeof oneRingModule.extractMetaFromMessages === 'function') {
          oneRingResponseMeta = oneRingModule.extractMetaFromMessages(processedMessages);
          if (DEBUG_MODE && oneRingResponseMeta) {
            console.log(`[OneRing] Frozen response meta before upstream fetch: agent=${oneRingResponseMeta.agentName} frontend=${oneRingResponseMeta.frontendSource} turn=${oneRingResponseMeta.turnId || 'none'}`);
          }
        }
      } catch (oneRingMetaError) {
        console.warn('[OneRing] Failed to freeze response meta before upstream fetch:', oneRingMetaError.message);
      }

      interactionCompletion = createInteractionCompletion({
        res,
        signal: abortController.signal,
        oneRingModule: pluginManager?.messagePreprocessors?.get?.('OneRing'),
        oneRingMeta: oneRingResponseMeta,
        messages: processedMessages,
        tavernInteraction: requestPreprocessorConfig.tavernInteraction
      });

      const willStreamResponse = isOriginalRequestStreaming;
      let nativeTools;
      if (!vmpReserved) {
        nativeTools = resolveNativeVcpTools(originalBody, vcpchatExtensions, vcpToolUseForbidden);
      } else if (vmpRequestBinding.toolMode === "text-only") {
        // tool_choice: "none" 只是说明这次不调用工具（话题标题、上下文压缩等辅助请求都这样发），不是原生工具请求：去掉后按普通文字请求处理。
        if (originalBody.tool_choice === "none") delete originalBody.tool_choice;
        const nativeKeys = ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"];
        if (nativeKeys.some(key => Object.hasOwn(originalBody, key)) ||
            (vcpchatExtensions && Object.hasOwn(vcpchatExtensions, "hostedNativeFc"))) {
          throw new Error("VMP_NATIVE_TOOLS_UNSUPPORTED");
        }
        // No native debug injection. VCP text tools remain host-managed.
        nativeTools = { body: originalBody, owned: false, explicitlyHosted: false };
      } else if (vmpRequestBinding.toolMode === "explicit-native") {
        nativeTools = resolveNativeVcpTools(originalBody, vcpchatExtensions, vcpToolUseForbidden, "false");
      } else {
        throw new Error("VMP_TOOL_MODE_UNAVAILABLE");
      }
      originalBody = nativeTools.body;
      // 未显式开启 {{TransBase64+}} 时，历史轮次 (< latestRealUserIdx) 中的 >2MB 音视频同样复用
      // ImageProcessor (multimodal_cache.sqlite) 折叠为 <VCP_MULTIMODAL_INFO>，破除压缩锚点后 400 死锁 (#860)。
      const historyFoldBoundary = contextBudget.lastRealUserIndex(originalBody.messages);
      if (historyFoldBoundary > 0) {
        const foldedHistoryCount = await foldMessagesMediaViaTfPlus(originalBody.messages, {
          pluginManager: toolScope || pluginManager,
          requestPreprocessorConfig,
          beforeIndex: historyFoldBoundary,
          filterPart: isHeavyInlineAudioVideoPart
        });
        if (foldedHistoryCount > 0 && DEBUG_MODE) {
          console.log(`[TransBase64+] 历史轮次已通过多模态缓存管线折叠 ${foldedHistoryCount} 个大体积内联音视频块。`);
        }
      }
      let finalUpstreamBody = projectToolBatchForUpstream({ ...originalBody, stream: willStreamResponse });
      // 断点压缩：新的一句也是断点。过压缩线就和首轮一起发存档；过等待线先等存档拼好再发，消息改了就重建首轮请求。
      const compactedAtStart = await loopCompaction?.atRequestStart({
        body: finalUpstreamBody, messages: originalBody.messages,
        onWait: startCompactionKeepAlive,
        upstream: { apiUrl, apiKey, signal: abortController.signal },
      });
      throwIfRequestAborted();
      if (compactedAtStart) {
        finalUpstreamBody = projectToolBatchForUpstream({ ...originalBody, stream: willStreamResponse });
      }

      // --- 出站前预算：检查 ---
      const budgetCheck = budgetGuard.check(finalUpstreamBody, 'outbound');
      if (budgetGuard.active && (budgetCheck.over || DEBUG_MODE)) {
        console.log(`[ContextBudget] 展开前估算 ${budgetGuard.scale(inboundBudgetEstimate)}，展开后估算 ${budgetCheck.estimated}，上限 ${budgetCheck.limit}`);
      }
      if (budgetCheck.over && budgetGuard.enforcing) {
        const budgetBreakdown = budgetGuard.breakdown(finalUpstreamBody);
        throw Object.assign(new Error(contextBudget.exceededMessage(budgetCheck, 'outbound', budgetBreakdown)), {
          name: 'ContextBudgetExceededError',
          budget: { stage: 'outbound', estimated: budgetCheck.estimated, limit: budgetCheck.limit, breakdown: budgetBreakdown }
        });
      }
      budgetGuard.noteRequest(finalUpstreamBody);

      finalContextStore.setLastFinalContext(finalUpstreamBody, {
        requestId: req.body.requestId || null,
        messageId: req.body.messageId || null,
        clientIp,
        forceShowVCP,
        capturedStage: 'before_upstream_fetch'
      });

      throwIfRequestAborted();
      await writeDebugLog('LogOutputAfterProcessing', finalUpstreamBody);

      const activeMediaPluginManager = toolScope || pluginManager;
      const prepareAttemptBodyForModel = async (parsedBody, targetModel, { isFallbackAttempt } = {}) => {
        if (!Array.isArray(parsedBody?.messages) || !messagesContainBase64Media(parsedBody.messages)) {
          return false;
        }
        const storeTags = multiModalConfigStore?.getMultiModalForceTranslateModels?.();
        const liveForceTranslateTags = [
          ...(Array.isArray(storeTags) ? storeTags : []),
          ...(Array.isArray(multiModalForceTranslateModels) ? multiModalForceTranslateModels : []),
          ...(Array.isArray(configForceTranslateModels) ? configForceTranslateModels : [])
        ];
        const targetIsTextOnly = Array.isArray(liveForceTranslateTags) &&
          liveForceTranslateTags.length > 0 &&
          isTextOnlyModelByTag(targetModel, liveForceTranslateTags);

        if (targetIsTextOnly) {
          // 目标模型命中 MultiModalForceTranslateModels：直接复用 TransBase64/ImageProcessor 管线全量转写为 <VCP_MULTIMODAL_INFO>
          const folded = await foldMessagesMediaViaTfPlus(parsedBody.messages, {
            pluginManager: activeMediaPluginManager,
            requestPreprocessorConfig,
            beforeIndex: parsedBody.messages.length,
            filterPart: part => Boolean(parseInlineMediaDataUri(part))
          });
          return folded > 0;
        }

        const hasInlineAudioVideo = parsedBody.messages.some(m => Array.isArray(m?.content) && m.content.some(isInlineAudioVideoPart));
        if (!hasInlineAudioVideo) return false;

        // OpenAI 原生音频路由（如 gpt-4o-audio-preview）：将 image_url 内的 wav/mp3 无损转为标准 input_audio (#821)
        if (!/gemini/i.test(targetModel) && /audio/i.test(targetModel)) {
          const converted = convertAudioImageUrlsToInputAudio(parsedBody.messages);
          if (converted > 0 && !parsedBody.messages.some(m => Array.isArray(m?.content) && m.content.some(isInlineAudioVideoPart))) {
            return true;
          }
        }

        // 容灾切往不支持在 image_url 内直传 data:(audio|video)/* 的非 Gemini 备援模型：复用 tf+ 缓存管线转写音视频，保留正常图片 (#860)
        if (isFallbackAttempt && !/gemini/i.test(targetModel)) {
          const folded = await foldMessagesMediaViaTfPlus(parsedBody.messages, {
            pluginManager: activeMediaPluginManager,
            requestPreprocessorConfig,
            beforeIndex: parsedBody.messages.length,
            filterPart: isInlineAudioVideoPart
          });
          return folded > 0;
        }
        return false;
      };

      const foldConsumedHeavyMedia = (loopMessages, beforeIndex) => foldMessagesMediaViaTfPlus(loopMessages, {
        pluginManager: activeMediaPluginManager,
        requestPreprocessorConfig,
        beforeIndex,
        filterPart: isHeavyInlineAudioVideoPart
      });

      const sendBoundUpstream = vmpReserved
        ? (_nativeUrl, options) => {
            throwIfRequestAborted();
            if (originalBody.model !== vmpRequestedModel ||
                typeof options?.body !== "string") {
                throw new Error("VMP_REQUEST_CHANGED");
            }
            return vmpRequestBinding.transport(null, {
                body: options.body,
                signal: options.signal ?? abortController.signal
            });
        }
        : (url, options, retryOptions) => fetchUpstreamWithUsage(url, options, {
            ...retryOptions,
            prepareAttemptBodyForModel
          });
      const sendUpstream = projectHome?.wrapFetch(sendBoundUpstream) || sendBoundUpstream;
      let firstAiAPIResponse = await sendUpstream(
        `${apiUrl}/v1/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            ...(req.headers['user-agent'] && { 'User-Agent': req.headers['user-agent'] }),
            Accept: willStreamResponse ? 'text/event-stream' : req.headers['accept'] || 'application/json',
          },
          body: JSON.stringify(finalUpstreamBody),
          signal: abortController.signal,
        },
        {
          noteLoopDispatch: loopCompaction?.noteSent({
            round: 1, sentCount: finalUpstreamBody.messages?.length ?? 0, loopCount: originalBody.messages?.length ?? 0,
            body: finalUpstreamBody,
          }),
          retries: apiRetries,
          delay: apiRetryDelay,
          debugMode: DEBUG_MODE,
          connectionTimeout: apiConnectionTimeoutMs,
          modelFallbackCandidates: semanticModelFallbackCandidates,
          timelineTrace,
          onRetry: async (attempt, errorInfo) => {
            if (!res.headersSent && isOriginalRequestStreaming) {
              if (DEBUG_MODE)
                console.log(`[VCP Retry] First retry attempt (#${attempt}). Sending 200 OK to client to establish stream.`);
              res.status(200);
              res.setHeader('Content-Type', 'text/event-stream');
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('Connection', 'keep-alive');
            }
          },
        },
      );

      const isUpstreamStreaming =
        willStreamResponse && firstAiAPIResponse.headers.get('content-type')?.includes('text/event-stream');

      throwIfRequestAborted();
      if (!res.headersSent || (isOriginalRequestStreaming && firstAiAPIResponse.status !== 200)) {
        const upstreamStatus = firstAiAPIResponse.status;

        if (isOriginalRequestStreaming && upstreamStatus !== 200) {
          // If streaming was requested, but upstream returned a non-200 status (e.g., 400, 401, 502, 504),
          // we must return 200 OK and stream the error as an SSE chunk to prevent client listener termination.
          if (!res.headersSent) {
            res.status(200);
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');
          }

          // Read the error body from the upstream response
          const errorBodyText = await firstAiAPIResponse.text();

          // Log the error
          console.error(`[Upstream Error Stream Proxy] Upstream API returned status ${upstreamStatus}. Streaming error to client: ${errorBodyText}`);

          // Construct the error message for the client
          const errorContent = `[UPSTREAM_ERROR] 上游API返回状态码 ${upstreamStatus}，错误信息: ${errorBodyText}`;

          // Send an error chunk
          const errorPayload = {
            id: `chatcmpl-VCP-upstream-error-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody.model || 'unknown',
            choices: [
              {
                index: 0,
                delta: {
                  content: errorContent,
                },
                finish_reason: 'stop',
              },
            ],
          };
          try {
            res.write(`data: ${JSON.stringify(errorPayload)}\n\n`);
            res.write('data: [DONE]\n\n', () => {
              res.end();
            });
          } catch (writeError) {
            console.error('[Upstream Error] Failed to write error to stream:', writeError.message);
            if (!res.writableEnded) {
              try {
                res.end();
              } catch (endError) {
                console.error('[Upstream Error] Failed to end response:', endError.message);
              }
            }
          }

          if (writeChatLog) {
            writeChatLog(originalBody,
              [ {
                request: originalBody,
                response: { error: true, status: upstreamStatus, body: errorBodyText }
              } ]);
          }
          // We are done with this request. Return early.
          return;
        }

        // Normal header setting for non-streaming or successful streaming responses
        res.status(upstreamStatus);
        firstAiAPIResponse.headers.forEach((value, name) => {
          if (
            !['content-encoding', 'transfer-encoding', 'connection', 'content-length', 'keep-alive', 'x-vcp-tool-loop-handoff'].includes(
              name.toLowerCase(),
            )
          ) {
            res.setHeader(name, value);
          }
        });
        if (isOriginalRequestStreaming && !res.getHeader('Content-Type')?.includes('text/event-stream')) {
          res.setHeader('Content-Type', 'text/event-stream');
          if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-cache');
          if (!res.getHeader('Connection')) res.setHeader('Connection', 'keep-alive');
        }
      }

      if (isUpstreamStreaming && id && !res.headersSent) {
        res.setHeader('x-vcp-tool-loop-handoff', '1');
        res.flushHeaders?.();
      }

      // 存档复用主循环的上游地址、凭据和停止信号。
      loopCompaction?.bindUpstream({ apiUrl, apiKey, signal: abortController.signal });
      const context = {
        ...this.config,
        handoffGate,
        loopCompaction,
        initialRequestBody: finalUpstreamBody,
        touchRequestActivity,
        pluginManager: toolScope || pluginManager,
        toolExecutor: toolScope ? Object.assign(Object.create(this.toolExecutor), { pluginManager: toolScope }) : this.toolExecutor,
        ownsNativeVcpTools: nativeTools.owned,
        explicitlyHostedNativeFc: nativeTools.explicitlyHosted,
        ToolCallParser,
        abortController,
        originalBody,
        clientIp,
        sourceServerName: (() => {
          const rawHeader = req.headers?.['x-vcp-source-server-name'];
          const rawVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
          if (!rawVal) return null;
          try { return decodeURIComponent(String(rawVal).trim()) || null; } catch { return String(rawVal).trim() || null; }
        })(),
        forceShowVCP,
        _refreshRagBlocksIfNeeded,
        fetchWithRetry: sendUpstream,
        timelineTrace,
        isToolResultError,
        formatToolResult,
        vcpToolUseForbidden,
        apiConnectionTimeoutMs,
        semanticModelFallbackCandidates,
        oneRingResponseMeta,
        budgetGuard,
        agentDelegation,
        shouldProcessMedia,
        shouldProcessMediaPlus,
        isTextOnlyForceTranslateModel,
        requestPreprocessorConfig,
        foldConsumedHeavyMedia
      };

      responseHandlerStarted = true;
      if (isUpstreamStreaming) {
        stopCompactionKeepAlive();
      }
      const outcome = isUpstreamStreaming
        ? await new StreamHandler(context).handle(req, res, firstAiAPIResponse)
        : await new NonStreamHandler(context).handle(req, res, firstAiAPIResponse);
      interactionOutcomeAccepted = true;
      interactionCompletion.accept(outcome);
    } catch (error) {
      if (error.name === 'AbortError') {
        // 显式 /v1/interrupt 或客户端断联都会走到这里。
        // 如果是客户端断联，响应通道通常已经不可写；如果是显式 interrupt，则由 interrupt 路由负责关闭响应流。
        // 这里仅停止后续处理，避免与中止链路竞态写入。
        const abortReason = clientDisconnectedAbortReason || activeRequests.get(id)?.abortReason || 'explicit_interrupt_or_abort';
        console.log(`[Abort] Caught AbortError for request ${id}. Execution halted. reason=${abortReason}`);
        return; // Stop processing and allow the 'finally' block to clean up.
      }
      if (error.name === 'ContextBudgetExceededError') {
        // 预算检查拦下的请求：没有发往上游，明确告诉客户端原因和数字。
        const requestAborted = Boolean(abortController.signal.aborted || activeRequests?.get?.(id)?.aborted);
        if (!requestAborted && !res.writableEnded && !res.destroyed && (!res.headersSent || isOriginalRequestStreaming)) {
          if (isOriginalRequestStreaming) {
            if (!res.headersSent) {
              res.status(200);
              res.setHeader('Content-Type', 'text/event-stream');
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('Connection', 'keep-alive');
            }
            try {
              res.write(`data: ${JSON.stringify({
                id: `chatcmpl-VCP-context-budget-${Date.now()}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: originalBody.model || 'unknown',
                ...buildIncompleteFields(INCOMPLETE_REASONS.CONTEXT_BUDGET),
                vcp_context_budget: error.budget,
                choices: [{ index: 0, delta: { content: `[ERROR] ${error.message}` }, finish_reason: 'stop' }],
              })}\n\n`);
              res.write('data: [DONE]\n\n', () => res.end());
            } catch (writeError) {
              if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch (_) {} }
            }
          } else {
            res.status(400).json({
              error: { message: error.message, type: 'invalid_request_error', code: 'context_length_exceeded' },
              vcp_context_budget: error.budget
            });
          }
        }
        return;
      }
      // Only log full stack trace for non-abort errors
      console.error('处理请求或转发时出错:', error.message, error.stack);

      const isPreHandlerEarlySseError = !responseHandlerStarted && isOriginalRequestStreaming && res.headersSent;
      if (!res.writableEnded && !res.destroyed && (!res.headersSent || isPreHandlerEarlySseError)) {
        if (isOriginalRequestStreaming) {
          // If streaming was requested but failed before response handler took over (e.g., fetchWithRetry failed),
          // send a 200 status and communicate the error via SSE chunks to prevent the client from stopping listening.
          if (!res.headersSent) {
            res.status(200);
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');
          }

          const errorContent = `[ERROR] 代理服务器在连接上游API时失败，可能已达到重试上限或网络错误: ${error.message}`;

          // Send an error chunk
          const errorPayload = {
            id: `chatcmpl-VCP-error-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody.model || 'unknown',
            ...buildIncompleteFields(INCOMPLETE_REASONS.UPSTREAM_CONNECT_ERROR, { retriesExhausted: true }),
            choices: [
              {
                index: 0,
                delta: {
                  content: errorContent,
                },
                finish_reason: 'stop',
              },
            ],
          };
          try {
            res.write(`data: ${JSON.stringify(errorPayload)}\n\n`);
            res.write('data: [DONE]\n\n', () => {
              res.end();
            });
          } catch (writeError) {
            console.error('[Error Handler Stream] Failed to write error:', writeError.message);
            if (!res.writableEnded && !res.destroyed) {
              try {
                res.end();
              } catch (endError) {
                console.error('[Error Handler Stream] Failed to end response:', endError.message);
              }
            }
          }
        } else {
          // Non-streaming failure
          res.status(500).json({ error: 'Internal Server Error', details: error.message });
        }
        if (writeChatLog) {
          writeChatLog(originalBody,
            [ {
              request: originalBody,
              response: { error: true, message: error.message }
            } ]);
        }
      } else if (!res.writableEnded && !res.destroyed) {
        // Headers already sent (error during streaming loop)
        console.error(
          '[STREAM ERROR] Headers already sent. Streaming error chunk to client before ending stream:',
          error.message,
        );
        const errorContent = `\n\n> [!WARNING]\n> **流式响应中断 (上游连接异常)**: ${error.message}\n`;
        try {
          res.write(`data: ${JSON.stringify({
            id: `chatcmpl-VCP-stream-error-${Date.now()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: originalBody?.model || 'unknown',
            choices: [{ index: 0, delta: { content: errorContent }, finish_reason: 'stop' }],
          })}\n\n`);
        } catch (writeErr) {
          console.error('[Stream Error Chunk Failed]:', writeErr.message);
        }
        // Send [DONE] marker before ending the stream for graceful termination
        try {
          res.write('data: [DONE]\n\n', () => {
            try { res.end(); } catch (e) { }
          });
        } catch (writeError) {
          console.error('[Error Handler Stream Cleanup] Failed to write [DONE]:', writeError.message);
          if (!res.writableEnded && !res.destroyed) {
            try {
              res.end();
            } catch (endError) {
              console.error('[Error Handler Stream Cleanup] Failed to end response:', endError.message);
            }
          }
        }
      }
    } finally {
      stopCompactionKeepAlive();
      // 断点压缩：回复结束（正常、失败、中止都到这里），记日志；交接闸门忙时这一句不算它的。
      if (vmpRequestBinding) {
        try { vmpRequestBinding.release(); }
        catch { console.warn("[VMP] Request release failed."); }
      }
      loopCompaction?.atBreakpoint({ kind: 'reply_end', gateBusy: gateBusyAt({ handoffGate }) });
      loopCompaction?.noteReplyEnd();
      if (!interactionOutcomeAccepted) interactionCompletion?.fail();
      cleanupClientDisconnectListeners();
      handoffGate.dispose();

      if (!res.writableEnded && !res.destroyed) {
        // 仍未结束的异常路径不应写入缓存；正常 finish 会自动 finalize。
      } else {
        finalizeResponseCacheRecorder();
      }

      if (id) {
        const requestData = activeRequests.get(id);
        if (requestData) {
          // 修复 Bug #4: 只有在未被 interrupt 路由中止时才执行清理
          // 优化清理逻辑：只有在请求未正常结束且未被中止时才调用 abort
          // 🟢 修复：不再在 finally 块中盲目 abort
          // 只有在客户端连接已断开（res.destroyed）且请求未正常结束时才中止上游
          // 这防止了在模型输出异常（如潜空间坍缩）导致处理逻辑快速结束时，服务器误杀上游连接
          if (!requestData.aborted && requestData.abortController && !requestData.abortController.signal.aborted) {
            if (res.destroyed && !res.writableEnded) {
              requestData.aborted = true;
              requestData.abortReason = 'response_destroyed_in_finally';
              requestData.abortController.abort();
            }
          }

          // 无论如何都要删除 Map 条目以释放内存
          // 但使用 setImmediate 延迟删除，确保 interrupt 路由完成操作
          setImmediate(() => {
            if (activeRequests.get(id)?.abortController === abortController) activeRequests.delete(id);
            if (DEBUG_MODE) console.log(`[ChatHandler Cleanup] Removed request ${id} from activeRequests.`);
          });
        }
      }
    }
  }
}

// 暴露纯刷新入口供安全回归测试和内部复用；请求主链路仍通过 handler context 调用同一实现。
Object.defineProperty(ChatCompletionHandler, 'refreshRagBlocksIfNeeded', {
  value: _refreshRagBlocksIfNeeded,
  writable: false,
  configurable: false,
  enumerable: false
});

Object.defineProperty(ChatCompletionHandler, 'createCompactionKeepAlive', {
  value: createCompactionKeepAlive,
  writable: false,
  configurable: false,
  enumerable: false
});

module.exports = ChatCompletionHandler;
