'use strict';

const { createHash } = require('node:crypto');
const { projectCatalog, PlanProtocolError } = require('./planProtocol');
const { createVcpPlanResponse, publicFailure, projectUsage } = require('./planResponse');
const { isPromptCacheKeySupported } = require('./planHttp');

const SAMPLING = new Set([
    'temperature', 'top_p', 'top_k', 'max_tokens', 'max_completion_tokens',
    'stop', 'response_format', 'presence_penalty', 'frequency_penalty',
    'n', 'user', 'seed', 'stream_options', 'logit_bias', 'logprobs',
    'top_logprobs', 'metadata'
]);

const CONTROL = new Set([
    'model', 'messages', 'stream', 'signal', 'reasoning_effort', 'reasoning_summary',
    'service_tier', 'verbosity'
]);
const VERBOSITY = new Set(['low', 'medium', 'high']);

const NATIVE_TOOL_KEYS = new Set([
    'tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call'
]);

const SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const MAX_CHARS = 8 * 1024 * 1024;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const CACHE_SPLIT_MARKER = '<!-- VMP_CACHE_SPLIT -->';
const MAX_FINGERPRINTS = 16;
const FINGERPRINT_CHUNK_CHARS = 8192;
const HIGH_CONTEXT_WARN_TOKENS = 180000;
const CATALOG_RETRY_GRACE_MS = 30 * 1000;
const TERMINAL_CATALOG_ERRORS = new Set([
    'PLAN_REAUTH_REQUIRED', 'PLAN_AUTH_UNCONFIRMED', 'PLAN_ACCOUNT_CHANGED',
    'PLAN_NOT_ELIGIBLE', 'PLAN_PERMISSION_DENIED', 'PLAN_ACCESS_DENIED',
    'PROVIDER_AUTH_REQUIRED', 'PROVIDER_ACCESS_DENIED', 'PROVIDER_NOT_READY'
]);

function reject(code) {
    throw new PlanProtocolError(code);
}

function sha256Hex(value) {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

// 带图片的用户消息 content 是数组，指纹和会话标识也要认得。
function inputText(content) {
    if (typeof content === 'string') return content;
    return Array.isArray(content)
        ? content.filter(part => part.type === 'input_text').map(part => part.text).join('\n') : '';
}

function compactPartForFingerprint(part) {
    if (part?.type === 'input_image' && typeof part.image_url === 'string' && part.image_url.length > 256) {
        const u = part.image_url;
        return {
            type: 'input_image',
            detail: part.detail ?? 'auto',
            len: u.length,
            head: u.slice(0, 96),
            tail: u.slice(-64)
        };
    }
    return part;
}

function fingerprintInput(input) {
    return input.map(item => {
        const content = typeof item?.content === 'string' ? item.content
            : Array.isArray(item?.content)
                ? JSON.stringify(item.content.map(compactPartForFingerprint))
                : '';
        const chunks = [];
        for (let offset = 0; offset < content.length; offset += FINGERPRINT_CHUNK_CHARS) {
            chunks.push(sha256Hex(content.slice(offset, offset + FINGERPRINT_CHUNK_CHARS)).slice(0, 12));
        }
        return {
            role: typeof item?.role === 'string' && item.role ? item.role[0] : '?',
            len: content.length,
            hash: sha256Hex(content),
            chunks
        };
    });
}

function compareFingerprints(prev, curr) {
    if (!prev) {
        return { matched: 0, total: curr.length, diff: 'cold' };
    }
    const limit = Math.min(prev.length, curr.length);
    let matched = 0;
    while (matched < limit &&
        prev[matched].role === curr[matched].role &&
        prev[matched].len === curr[matched].len &&
        prev[matched].hash === curr[matched].hash) {
        matched++;
    }
    if (matched === prev.length && matched === curr.length) {
        return { matched, total: curr.length, diff: 'exact' };
    }
    if (matched === prev.length && curr.length > prev.length) {
        return { matched, total: curr.length, diff: `append@${matched}` };
    }
    if (matched === curr.length && prev.length > curr.length) {
        return { matched, total: curr.length, diff: `shrink@${matched}` };
    }
    const pItem = prev[matched];
    const cItem = curr[matched];
    if (pItem.role !== cItem.role) {
        return { matched, total: curr.length, diff: `item[${matched}]role:${pItem.role}->${cItem.role}` };
    }
    const chunkLimit = Math.min(pItem.chunks.length, cItem.chunks.length);
    let chunkIdx = 0;
    while (chunkIdx < chunkLimit && pItem.chunks[chunkIdx] === cItem.chunks[chunkIdx]) {
        chunkIdx++;
    }
    if (chunkIdx < chunkLimit) {
        return { matched, total: curr.length, diff: `item[${matched}]~char${chunkIdx * FINGERPRINT_CHUNK_CHARS}` };
    }
    return { matched, total: curr.length, diff: `item[${matched}]len:${pItem.len}->${cItem.len}` };
}

function deriveSessionId(projectedRequest) {
    const model = typeof projectedRequest?.model === 'string' ? projectedRequest.model : '';
    const input = Array.isArray(projectedRequest?.input) ? projectedRequest.input : [];
    const firstDev = input.find(item => item?.role === 'developer')?.content ?? '';
    const devHead = typeof firstDev === 'string' ? firstDev.slice(0, 1024) : '';
    let topicPath = null;
    for (const item of input) {
        if (item?.role !== 'developer' || typeof item.content !== 'string') continue;
        const m = item.content.match(/当前聊天记录文件路径:\s*([^\r\n]+)/);
        if (m && m[1].trim()) {
            topicPath = m[1].trim().toLowerCase();
            break;
        }
    }
    let seedParts;
    if (topicPath) {
        seedParts = [model, 'topic', topicPath];
    } else {
        const firstUser = inputText(input.find(item => item?.role === 'user')?.content);
        const cleanedUser = firstUser.replace(/^\s*\[OneRing通知:[^\]]*\]\s*/, '').slice(0, 512);
        seedParts = [model, devHead, cleanedUser];
    }
    const hash = sha256Hex(seedParts.join('\0')).slice(0, 32);
    return `vmp-s-${hash}`;
}

function textContent(content) {
    if (content === null || content === undefined) return '';
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) {
        reject('PLAN_UNSUPPORTED_CAPABILITY');
    }
    const parts = [];
    for (const part of content) {
        if (typeof part === 'string') {
            parts.push(part);
            continue;
        }
        if (!part || typeof part !== 'object' || Array.isArray(part) ||
            (part.type !== 'text' && part.type !== 'input_text') ||
            typeof part.text !== 'string') {
            reject('PLAN_UNSUPPORTED_CAPABILITY');
        }
        parts.push(part.text);
    }
    return parts.join('\n');
}

// 模型目录写明支持图片时，用户消息里的图片按 input_image 发送。
// 返回 null 表示这条消息没有媒体，仍按纯文字处理。音频、视频和无法发送的图片各留一句说明，不让整个请求失败。
const IMAGE_DATA_URL = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i;

function mediaContent(role, content) {
    if (!Array.isArray(content) || !content.some(part => part?.type === 'image_url')) return null;
    const parts = [];
    for (const part of content) {
        if (part?.type !== 'image_url') {
            const text = textContent([part]);
            if (text.length) parts.push(Object.freeze({ type: 'input_text', text }));
            continue;
        }
        const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
        const rawDetail = typeof part.image_url === 'object' ? part.image_url?.detail : undefined;
        const detail = ['low', 'high', 'auto'].includes(rawDetail) ? rawDetail : 'auto';
        // Responses 接口只有用户消息能带图片。
        if (role === 'user' && typeof url === 'string' && (IMAGE_DATA_URL.test(url) || /^https:\/\//i.test(url))) {
            parts.push(Object.freeze({ type: 'input_image', image_url: url, detail }));
        } else {
            const kind = /^data:(audio|video)\//i.exec(url || '')?.[1]?.toLowerCase();
            const name = kind === 'audio' ? '音频' : kind === 'video' ? '视频' : '图片';
            parts.push(Object.freeze({ type: 'input_text', text: `[这里有一个${name}附件，当前模型通道无法传送，内容未读取]` }));
        }
    }
    return Object.freeze(parts);
}

function isDynamicTrayDeveloper(item) {
    if (item?.role !== 'developer' || typeof item.content !== 'string') return false;
    return item.content.startsWith('[系统提示:]\n') ||
        item.content.startsWith('[系统提示:]\r\n') ||
        item.content.includes('VCP_RAG_BLOCK_START');
}

// The trusted host owns the final conversation and message roles.
// This provider performs wire-format adaptation only. It never reads
// agent files, executes tools or searches memory on its own.
function projectTextRequest(request, {
    omitSampling = true,
    reasoningLevels = [],
    deferredInsertIndex = null,
    frozenDeferred = null,
    imageInput = false,
    reasoningSummary = false,
    fast = false,
    verbosity = false
} = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        typeof request.model !== 'string' || !SLUG.test(request.model) ||
        typeof request.stream !== 'boolean' ||
        !Array.isArray(request.messages) || !request.messages.length ||
        request.messages.length > 10000) {
        reject('PLAN_INVALID_REQUEST');
    }

    const omitted = [];
    for (const key of Object.keys(request)) {
        if (CONTROL.has(key)) continue;
        if (NATIVE_TOOL_KEYS.has(key)) {
            reject('PLAN_UNSUPPORTED_PARAMETER');
        }
        if (SAMPLING.has(key) && omitSampling === true) {
            omitted.push(key);
            continue;
        }
        reject('PLAN_UNSUPPORTED_PARAMETER');
    }

    const input = [];
    const deferredSplitDynamic = [];
    const deferredTrayDynamic = [];
    let seenConversation = false;
    let chars = 0;
    let hasUser = false;

    for (const row of request.messages) {
        if (!row || typeof row !== 'object' || Array.isArray(row) ||
            typeof row.role !== 'string') {
            reject('PLAN_UNSUPPORTED_CAPABILITY');
        }
        if (Object.hasOwn(row, 'tool_calls') || Object.hasOwn(row, 'function_call')) {
            reject('PLAN_UNSUPPORTED_CAPABILITY');
        }

        const media = imageInput ? mediaContent(row.role, row.content) : null;
        const hasImage = Boolean(media?.some(part => part.type === 'input_image'));
        const text = media ? inputText(media) : textContent(row.content);
        if (!text.length && !hasImage) continue;
        if (!text.isWellFormed()) reject('PLAN_INVALID_REQUEST');
        chars += text.length;
        if (chars > MAX_CHARS) reject('PLAN_REQUEST_TOO_LARGE');

        switch (row.role) {
        case 'system':
        case 'developer':
            // GPT-6.2/6.3 treat top-level instructions as post-input and uncacheable.
            // Place all system/developer text into input[] as developer items and
            // honor explicit cache split markers as clean message boundaries.
            // Defer both post-split dynamic blocks AND dynamic MemoryThinkingTray / RAG
            // developer blocks until right before the latest user turn (effective depth=1)
            // so committed history & large tool receipts remain in the immutable cache prefix.
            if (!seenConversation && text.includes(CACHE_SPLIT_MARKER)) {
                const pieces = text.split(CACHE_SPLIT_MARKER)
                    .map(piece => piece.trim())
                    .filter(trimmed => trimmed.length > 0);
                if (pieces.length >= 1) {
                    input.push(Object.freeze({ role: 'developer', content: pieces[0] }));
                }
                for (let i = 1; i < pieces.length; i++) {
                    deferredSplitDynamic.push(Object.freeze({ role: 'developer', content: pieces[i] }));
                }
            } else if (text.includes(CACHE_SPLIT_MARKER)) {
                for (const piece of text.split(CACHE_SPLIT_MARKER)) {
                    const trimmed = piece.trim();
                    if (trimmed.length) {
                        const item = Object.freeze({ role: 'developer', content: trimmed });
                        if (isDynamicTrayDeveloper(item)) {
                            deferredTrayDynamic.push(item);
                        } else {
                            input.push(item);
                        }
                    }
                }
            } else {
                const item = Object.freeze({ role: 'developer', content: text });
                // Preserve leading static developer rule (e.g. dailychat.json "[系统提示:]请对..."),
                // sink only dynamic MemoryThinkingTray / RAG blocks (newline or VCP_RAG_BLOCK_START).
                if (input.length >= 1 && isDynamicTrayDeveloper(item)) {
                    deferredTrayDynamic.push(item);
                } else {
                    input.push(item);
                }
            }
            break;
        case 'assistant':
        case 'user':
            seenConversation = true;
            if (row.role === 'user' && (text.trim() || hasImage)) hasUser = true;
            input.push(Object.freeze({ role: row.role, content: hasImage ? media : text }));
            break;
        default:
            reject('PLAN_UNSUPPORTED_CAPABILITY');
        }
    }

    if (!hasUser) reject('PLAN_INVALID_REQUEST');

    const freshDeferred = [...deferredSplitDynamic, ...deferredTrayDynamic];
    let appliedInsertIndex = null;
    let appliedDeferred = freshDeferred;

    const canReuseLock = Number.isSafeInteger(deferredInsertIndex) &&
        deferredInsertIndex >= 0 &&
        input.length >= deferredInsertIndex;

    if (canReuseLock && Array.isArray(frozenDeferred)) {
        appliedInsertIndex = deferredInsertIndex;
        appliedDeferred = frozenDeferred;
    } else if (freshDeferred.length > 0) {
        if (canReuseLock) {
            appliedInsertIndex = deferredInsertIndex;
        } else {
            // Sink right before the last user message so all committed history
            // (including large prior tool outputs) stays in the immutable prefix.
            let lastUserIdx = -1;
            for (let i = input.length - 1; i >= 0; i--) {
                if (input[i].role === 'user') {
                    lastUserIdx = i;
                    break;
                }
            }
            appliedInsertIndex = lastUserIdx !== -1 ? lastUserIdx : input.length;
        }
    }

    if (appliedInsertIndex !== null && appliedDeferred.length > 0) {
        input.splice(appliedInsertIndex, 0, ...appliedDeferred);
    }

    const projected = {
        model: request.model,
        input: Object.freeze(input),
        store: false,
        stream: true
    };

    if (request.reasoning_summary !== undefined && typeof request.reasoning_summary !== 'boolean') {
        reject('PLAN_INVALID_REQUEST');
    }
    const wantSummary = typeof request.reasoning_summary === 'boolean'
        ? request.reasoning_summary : Boolean(reasoningSummary);
    const hasReasoningCapability = Array.isArray(reasoningLevels) && reasoningLevels.length > 0;

    if (request.reasoning_effort !== undefined) {
        const effort = request.reasoning_effort;
        if (typeof effort !== 'string' || !Array.isArray(reasoningLevels) ||
            !reasoningLevels.includes(effort)) {
            reject('PLAN_UNSUPPORTED_CAPABILITY');
        }
        projected.reasoning = Object.freeze(wantSummary ? { effort, summary: 'auto' } : { effort });
    } else if (wantSummary && hasReasoningCapability) {
        projected.reasoning = Object.freeze({ summary: 'auto' });
    }

    // The priority (fast) tier is sent only when the account catalog lists it
    // for this model. Any other tier value is rejected rather than forwarded.
    if (request.service_tier !== undefined) {
        if (request.service_tier !== 'priority' || fast !== true) {
            reject('PLAN_UNSUPPORTED_CAPABILITY');
        }
        projected.service_tier = 'priority';
    }

    // Verbosity maps to Responses text.verbosity; models whose catalog
    // declares support_verbosity: false never receive it.
    if (request.verbosity !== undefined) {
        if (!VERBOSITY.has(request.verbosity)) reject('PLAN_UNSUPPORTED_PARAMETER');
        if (verbosity !== true) reject('PLAN_UNSUPPORTED_CAPABILITY');
        projected.text = Object.freeze({ verbosity: request.verbosity });
    }

    return Object.freeze({
        request: Object.freeze(projected),
        omitted: Object.freeze(omitted),
        deferredInsertIndex: appliedInsertIndex,
        deferredItems: Object.freeze(appliedDeferred)
    });
}

// One adapter belongs to exactly one authorized account connection.
// Replacing or closing that connection must invalidate this adapter.
// ProviderError is supplied by VMP so the host can safely project failures
// without this plugin importing implementation files from the host tree.
function createPlanProvider({
    connection,
    ProviderError,
    omitSampling = true,
    catalogTtlMs = CATALOG_TTL_MS,
    freezeDynamicInLoop = true,
    showReasoningSummary = true
} = {}) {
    if (!connection || !(connection.signal instanceof AbortSignal) ||
        typeof connection.isReady !== 'function' ||
        typeof connection.getCatalog !== 'function' ||
        typeof connection.openText !== 'function' ||
        typeof ProviderError !== 'function' ||
        typeof omitSampling !== 'boolean' ||
        typeof freezeDynamicInLoop !== 'boolean' ||
        typeof showReasoningSummary !== 'boolean') {
        throw new TypeError('Invalid VMPChatGPT provider dependencies.');
    }

    const controller = new AbortController();
    const lifetime = AbortSignal.any([controller.signal, connection.signal]);
    const scopeSessions = new WeakMap();
    const scopeDynamicLocks = new WeakMap();
    const lastFingerprints = new Map();
    let catalog = null;
    let cachedModels = null;
    let catalogDetails = null;
    let catalogUpdatedAt = null;
    let catalogGeneration = 0;
    let catalogRequestSeq = 0;
    let catalogCommitSeq = 0;
    let pendingCatalog = null;
    let lastOmitted = Object.freeze([]);

    function ready() {
        if (lifetime.aborted) return false;
        try {
            return connection.isReady() === true && !lifetime.aborted;
        } catch {
            return false;
        }
    }

    function failure(error) {
        if (error instanceof ProviderError) return error;
        const safe = publicFailure(error);
        return new ProviderError(safe.code, safe.code);
    }

    function unavailable() {
        return new ProviderError('PROVIDER_NOT_READY', 'PROVIDER_NOT_READY');
    }

    function signalFor(signal, requestLifetime) {
        const signals = [lifetime];
        for (const candidate of [signal, requestLifetime]) {
            if (candidate === undefined) continue;
            if (!(candidate instanceof AbortSignal)) {
                throw new ProviderError('INVALID_PROVIDER_REQUEST', 'INVALID_PROVIDER_REQUEST');
            }
            signals.push(candidate);
        }
        return AbortSignal.any(signals);
    }

    function awaitWithSignal(promise, activeSignal) {
        if (activeSignal.aborted) return Promise.reject(activeSignal.reason);
        return new Promise((resolve, reject) => {
            const onAbort = () => reject(activeSignal.reason);
            activeSignal.addEventListener('abort', onAbort, { once: true });
            promise.then(
                value => {
                    activeSignal.removeEventListener('abort', onAbort);
                    resolve(value);
                },
                error => {
                    activeSignal.removeEventListener('abort', onAbort);
                    reject(error);
                }
            );
        });
    }

    async function listModels({ signal, force = false } = {}) {
        if (!ready()) throw unavailable();
        const active = signalFor(signal);
        active.throwIfAborted();
        if (!force && cachedModels && catalogUpdatedAt !== null &&
            Date.now() - catalogUpdatedAt < catalogTtlMs) {
            return cachedModels;
        }
        if (!force && pendingCatalog && pendingCatalog.generation === catalogGeneration) {
            return awaitWithSignal(pendingCatalog.promise, active);
        }

        const generation = catalogGeneration;
        const reqSeq = ++catalogRequestSeq;
        const fetchSignal = signalFor(AbortSignal.timeout(25000));
        const entry = { generation, reqSeq, promise: null };

        entry.promise = (async () => {
            try {
                fetchSignal.throwIfAborted();
                const payload = await connection.getCatalog(fetchSignal);
                fetchSignal.throwIfAborted();
                if (!ready() || generation !== catalogGeneration) {
                    throw new ProviderError('PROVIDER_CHANGED', 'PROVIDER_CHANGED');
                }
                if (reqSeq < catalogCommitSeq && cachedModels !== null) {
                    return cachedModels;
                }
                const models = projectCatalog(payload);
                const labels = new Map(models.map(item => [item.id, item.displayName]));
                const details = [];
                const bySlug = new Map();
                for (const row of payload.models) {
                    if (row?.visibility !== 'list') continue;
                    const values = Array.isArray(row.supported_reasoning_levels)
                        ? row.supported_reasoning_levels : [];
                    const levels = [...new Set(values.map(value =>
                        typeof value === 'string' ? value : value?.effort
                    ).filter(value => ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
                        .includes(value)))];
                    const reasoningLevels = Object.freeze(levels);
                    const modalities = Array.isArray(row.input_modalities)
                        ? Object.freeze([...new Set(row.input_modalities.filter(value =>
                            ['text', 'image', 'file', 'audio', 'video'].includes(value)))])
                        : null;
                    // context_window is the client's auto-compaction budget;
                    // max_context_window is the model's actual input limit.
                    const contextWindow = [row.max_context_window, row.context_window]
                        .find(value => Number.isSafeInteger(value) && value > 0) ?? null;
                    const imageInput = Boolean(modalities?.includes('image'));
                    const fast = Array.isArray(row.service_tiers) && row.service_tiers.some(tier =>
                        (typeof tier === 'string' ? tier : tier?.id) === 'priority');
                    // Missing support_verbosity means supported; only an explicit false turns it off.
                    const verbosity = row.support_verbosity !== false;
                    bySlug.set(row.slug, Object.freeze({ reasoningLevels, imageInput, fast, verbosity }));
                    details.push(Object.freeze({
                        id: row.slug,
                        displayName: labels.get(row.slug) ?? row.slug,
                        contextWindow,
                        inputModalities: modalities,
                        reasoningLevels: Array.isArray(row.supported_reasoning_levels)
                            ? reasoningLevels : null,
                        // The provider's implemented capability is narrower than
                        // the account catalog. Never advertise them as identical.
                        supportedInput: Object.freeze(imageInput ? ['text', 'image'] : ['text']),
                        fast,
                        verbosity
                    }));
                }
                catalog = bySlug;
                cachedModels = models;
                catalogDetails = Object.freeze(details);
                catalogUpdatedAt = Date.now();
                catalogCommitSeq = reqSeq;
                return models;
            } catch (error) {
                const safeErr = failure(error);
                const isTerminal = TERMINAL_CATALOG_ERRORS.has(error?.code) ||
                    TERMINAL_CATALOG_ERRORS.has(safeErr.code);
                if (generation === catalogGeneration) {
                    if (isTerminal) {
                        catalog = null;
                        cachedModels = null;
                        catalogDetails = null;
                        catalogUpdatedAt = null;
                    } else if (reqSeq < catalogCommitSeq && cachedModels !== null) {
                        if (!force) return cachedModels;
                    } else if (!force && cachedModels !== null && catalog !== null) {
                        // Keep last-known-good catalog on transient errors with a short retry grace.
                        catalogUpdatedAt = Date.now() - catalogTtlMs + CATALOG_RETRY_GRACE_MS;
                        return cachedModels;
                    }
                }
                throw safeErr;
            } finally {
                if (pendingCatalog === entry) pendingCatalog = null;
            }
        })();

        if (!force) {
            pendingCatalog = entry;
        }
        return awaitWithSignal(entry.promise, active);
    }

    async function generate(request, requestLifetime) {
        if (!ready()) throw unavailable();
        if (!(request?.signal instanceof AbortSignal) ||
            !(requestLifetime?.signal instanceof AbortSignal)) {
            throw new ProviderError('INVALID_PROVIDER_REQUEST', 'INVALID_PROVIDER_REQUEST');
        }
        const active = signalFor(request.signal, requestLifetime.signal);
        active.throwIfAborted();

        const model = request.model;
        const capability = catalog?.get(model);
        if (!capability) {
            throw new ProviderError('PROVIDER_MODEL_UNAVAILABLE', 'PROVIDER_MODEL_UNAVAILABLE');
        }

        try {
            const scope = requestLifetime?.scope;
            const existingLock = (scope && typeof scope === 'object')
                ? (scopeDynamicLocks.get(scope) ?? null)
                : null;
            const effectiveSummary = typeof requestLifetime?.reasoningSummary === 'boolean'
                ? requestLifetime.reasoningSummary : showReasoningSummary;
            const projection = projectTextRequest(request, {
                omitSampling,
                reasoningLevels: capability.reasoningLevels,
                imageInput: capability.imageInput,
                reasoningSummary: effectiveSummary,
                fast: capability.fast === true,
                verbosity: capability.verbosity === true,
                deferredInsertIndex: existingLock?.insertIndex ?? null,
                frozenDeferred: (freezeDynamicInLoop && existingLock?.items) ? existingLock.items : null
            });
            if (scope && typeof scope === 'object' && Number.isSafeInteger(projection.deferredInsertIndex)) {
                const reanchored = !existingLock || existingLock.insertIndex !== projection.deferredInsertIndex;
                if (reanchored) {
                    scopeDynamicLocks.set(scope, Object.freeze({
                        insertIndex: projection.deferredInsertIndex,
                        items: projection.deferredItems
                    }));
                }
            }
            lastOmitted = projection.omitted;
            active.throwIfAborted();

            let sessionId;
            if (scope && typeof scope === 'object') {
                sessionId = scopeSessions.get(scope);
                if (!sessionId) {
                    sessionId = deriveSessionId(projection.request);
                    scopeSessions.set(scope, sessionId);
                }
            } else {
                sessionId = deriveSessionId(projection.request);
            }

            const fp = fingerprintInput(projection.request.input);
            const prevFp = lastFingerprints.get(sessionId) ?? null;
            const cmp = compareFingerprints(prevFp, fp);
            if (lastFingerprints.has(sessionId)) {
                lastFingerprints.delete(sessionId);
            } else if (lastFingerprints.size >= MAX_FINGERPRINTS) {
                const oldestKey = lastFingerprints.keys().next().value;
                lastFingerprints.delete(oldestKey);
            }
            lastFingerprints.set(sessionId, fp);

            return await createVcpPlanResponse({
                model,
                stream: request.stream,
                signal: active,
                openText(operationSignal) {
                    if (!ready() || operationSignal.aborted ||
                        catalog?.get(model) !== capability) {
                        throw unavailable();
                    }
                    const upstream = connection.openText(projection.request, operationSignal, {
                        sessionId,
                        onBytes: () => requestLifetime?.onProgress?.()
                    });
                    if (typeof upstream?.[Symbol.asyncIterator] !== 'function') {
                        return upstream;
                    }
                    const summarize = arr => (arr.length > 16 && process.env.DebugMode !== 'true')
                        ? [...arr.slice(0, 4), '...', ...arr.slice(-4)] : arr;
                    const rolesStr = summarize(fp.map(x => x.role)).join(',');
                    const lensStr = summarize(fp.map(x => x.len)).join(',');
                    return (async function* () {
                        for await (const event of upstream) {
                            if (event?.type === 'completed') {
                                const u = event.usage;
                                const inTokens = u?.input_tokens;
                                if (typeof requestLifetime?.onUsage === 'function') {
                                    const projectedUsage = projectUsage(u);
                                    if (projectedUsage) {
                                        try { requestLifetime.onUsage(projectedUsage); } catch { /* Best effort only. */ }
                                    }
                                }
                                console.log(
                                    `[VMPChatGPT][cache] model=${model} effort=${projection.request.reasoning?.effort ?? 'default'} sid=${sessionId.slice(0, 14)} pck=${isPromptCacheKeySupported() ? 'on' : 'off'} freeze=${freezeDynamicInLoop ? 'on' : 'off'} items=${fp.length} roles=${rolesStr} lens=[${lensStr}] match=${cmp.matched}/${cmp.total} diff=${cmp.diff} usage=in:${inTokens ?? '?'}/cached:${u?.input_tokens_details?.cached_tokens ?? 0}/write:${u?.input_tokens_details?.cache_write_tokens ?? 0}/out:${u?.output_tokens ?? '?'}/reason:${u?.output_tokens_details?.reasoning_tokens ?? 0}`
                                );
                                if (typeof inTokens === 'number' && inTokens >= HIGH_CONTEXT_WARN_TOKENS) {
                                    console.warn(
                                        `[VMPChatGPT][warn] High context detected: model=${model} sid=${sessionId.slice(0, 14)} input_tokens=${inTokens} (>=${HIGH_CONTEXT_WARN_TOKENS}); consider starting a new topic or using VCPChat frontend context compaction to reduce quota burn.`
                                    );
                                }
                            }
                            yield event;
                        }
                    })();
                }
            });
        } catch (error) {
            if (active.aborted) active.throwIfAborted();
            // planResponse already projects transport failures to safe codes.
            const safeCodes = new Set([
                'PROVIDER_QUOTA_EXCEEDED', 'PROVIDER_USAGE_UNAVAILABLE',
                'PROVIDER_RATE_LIMITED', 'PROVIDER_AUTH_REQUIRED',
                'PROVIDER_ACCESS_DENIED', 'PROVIDER_NOT_READY',
                'PROVIDER_UNSUPPORTED_CAPABILITY', 'PROVIDER_REQUEST_REJECTED',
                'PROVIDER_RESPONSE_TIMEOUT', 'PROVIDER_UNAVAILABLE',
                'PROVIDER_CONTEXT_BUDGET_EXCEEDED', 'INVALID_PROVIDER_REQUEST'
            ]);
            if (safeCodes.has(error?.code)) {
                throw new ProviderError(error.code, error.code);
            }
            throw failure(error);
        }
    }

    function catalogView() {
        return Object.freeze({
            available: ready() && catalogDetails !== null,
            updatedAt: ready() ? catalogUpdatedAt : null,
            models: ready() && catalogDetails ? catalogDetails : Object.freeze([])
        });
    }

    function invalidateCatalog() {
        catalogGeneration++;
        pendingCatalog = null;
        catalog = null;
        cachedModels = null;
        catalogDetails = null;
        catalogUpdatedAt = null;
        lastOmitted = Object.freeze([]);
    }

    function close() {
        if (controller.signal.aborted) return false;
        invalidateCatalog();
        controller.abort();
        return true;
    }

    lifetime.addEventListener('abort', invalidateCatalog, { once: true });

    return Object.freeze({
        adapter: Object.freeze({
            version: 1,
            isReady: async ({ signal } = {}) => {
                signal?.throwIfAborted();
                return ready();
            },
            listModels,
            generate
        }),
        owner: Object.freeze({
            close,
            invalidateCatalog,
            catalogView,
            inspect: () => Object.freeze({
                ready: ready(),
                modelCount: catalog?.size ?? null,
                omittedParameters: lastOmitted,
                closed: lifetime.aborted
            })
        })
    });
}

module.exports = Object.freeze({ createPlanProvider, projectTextRequest, deriveSessionId });