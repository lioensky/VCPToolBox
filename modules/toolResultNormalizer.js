'use strict';

const { types: utilTypes } = require('node:util');

const ENVELOPE_META_KEYS = new Set([
    'MaidName',
    'timestamp',
    'tool_call_record_id',
    '__vcpApprovalFeedback',
    '__vcpArcheryNoReplySilent'
]);

const SAFE_MEDIA_URI_RE = /^(?:https?:\/\/[^\s]+|file:\/\/[^\s]+|data:(?:image|audio|video)\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+)$/i;

const TOP_LEVEL_MEDIA_KEYS = [
    { key: 'image_url', type: 'image' },
    { key: 'imageUrl', type: 'image' },
    { key: 'image', type: 'image' },
    { key: 'images', type: 'image' },
    { key: 'audio_url', type: 'audio' },
    { key: 'audioUrl', type: 'audio' },
    { key: 'video_url', type: 'video' },
    { key: 'videoUrl', type: 'video' },
    { key: 'file_url', type: 'file' },
    { key: 'fileUrl', type: 'file' }
];

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeMediaUri(uri) {
    return typeof uri === 'string' && uri.trim().length > 0 && SAFE_MEDIA_URI_RE.test(uri.trim());
}

function pushMedia(list, seen, entry) {
    if (!entry || typeof entry.url !== 'string') return;
    const url = entry.url.trim();
    if (!isSafeMediaUri(url) || seen.has(url)) return;
    seen.add(url);
    const item = { type: entry.type || 'file', url };
    if (typeof entry.mime === 'string' && entry.mime.trim()) item.mime = entry.mime.trim();
    if (typeof entry.alt === 'string' && entry.alt.trim()) item.alt = entry.alt.trim();
    list.push(item);
}

function tryParseJsonStructure(rawText) {
    if (typeof rawText !== 'string') return { parsed: false, value: rawText };
    const trimmed = rawText.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
        return { parsed: false, value: rawText };
    }
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object') {
            return { parsed: true, value: parsed };
        }
    } catch {
        // Plain text that merely starts with brace/bracket.
    }
    return { parsed: false, value: rawText };
}

function decodeErrorPayload(rawError) {
    if (rawError === undefined || rawError === null) {
        return { message: '未知工具执行错误', code: null };
    }
    if (typeof rawError === 'object') {
        const msg = rawError.plugin_error
            || rawError.plugin_execution_error
            || rawError.error
            || rawError.message
            || JSON.stringify(rawError);
        const code = rawError.code || rawError.error_code || rawError.error_type || null;
        return { message: String(msg), code: code ? String(code) : null };
    }
    let text = String(rawError).trim();
    const prefixMatch = /^执行错误[:：]\s*/.exec(text);
    const candidate = prefixMatch ? text.slice(prefixMatch[0].length).trim() : text;
    const parsedAttempt = tryParseJsonStructure(candidate);
    if (parsedAttempt.parsed && isPlainObject(parsedAttempt.value)) {
        return decodeErrorPayload(parsedAttempt.value);
    }
    return { message: text || '未知工具执行错误', code: null };
}

/**
 * Unwrap an Error thrown by Plugin.js#processToolCall (which serializes
 * `{ plugin_execution_error, MaidName, timestamp, tool_call_record_id }` into `err.message`),
 * preserving `tool_call_record_id` / `MaidName` / `timestamp` while enforcing Vault redaction.
 *
 * @param {any} err
 * @param {{ isProtected?: (val: any) => boolean }} [options]
 * @returns {Record<string, any>}
 */
function unwrapThrownToolError(err, options = {}) {
    const isProtected = typeof options?.isProtected === 'function' ? options.isProtected : null;
    const isErrorInstance = Boolean(utilTypes?.isNativeError?.(err)) || err instanceof Error || (
        isPlainObject(err) &&
        typeof err.message === 'string' &&
        typeof err.stack === 'string' &&
        !Object.hasOwn(err, 'plugin_error') &&
        !Object.hasOwn(err, 'plugin_execution_error')
    );
    if (isPlainObject(err) && !isErrorInstance) {
        if (isProtected && isProtected(err)) {
            return {
                plugin_execution_error: 'Tool execution failed',
                ...(typeof err.tool_call_record_id === 'string' && !isProtected(err.tool_call_record_id)
                    ? { tool_call_record_id: err.tool_call_record_id }
                    : {}),
                ...(typeof err.timestamp === 'string' ? { timestamp: err.timestamp } : {})
            };
        }
        return { ...err };
    }

    const rawMsg = typeof err?.message === 'string' ? err.message : String(err ?? 'Tool execution failed');
    const stripped = rawMsg.trim().replace(/^执行错误[:：]\s*/, '').trim();
    const parsed = tryParseJsonStructure(stripped);

    if (parsed.parsed && isPlainObject(parsed.value)) {
        const obj = parsed.value;
        const looksLikeEnvelope = (
            Object.hasOwn(obj, 'plugin_execution_error') ||
            Object.hasOwn(obj, 'plugin_error') ||
            Object.hasOwn(obj, 'error') ||
            Object.hasOwn(obj, 'tool_call_record_id') ||
            Object.hasOwn(obj, 'MaidName') ||
            obj.status === 'error' ||
            obj.success === false
        );
        if (looksLikeEnvelope) {
            if (isProtected && isProtected(obj)) {
                return {
                    plugin_execution_error: 'Tool execution failed',
                    ...(typeof obj.tool_call_record_id === 'string' && !isProtected(obj.tool_call_record_id)
                        ? { tool_call_record_id: obj.tool_call_record_id }
                        : {}),
                    ...(typeof obj.MaidName === 'string' && !isProtected(obj.MaidName)
                        ? { MaidName: obj.MaidName }
                        : {}),
                    ...(typeof obj.timestamp === 'string' ? { timestamp: obj.timestamp } : {})
                };
            }
            if (
                !Object.hasOwn(obj, 'plugin_execution_error') &&
                !Object.hasOwn(obj, 'plugin_error') &&
                obj.status !== 'error' &&
                obj.success !== false
            ) {
                return { ...obj, plugin_execution_error: obj.error || obj.message || 'Tool execution failed' };
            }
            return { ...obj };
        }
    }

    const safeMsg = (isProtected && isProtected(rawMsg))
        ? 'Tool execution failed'
        : (rawMsg || 'Tool execution failed');
    return { plugin_execution_error: safeMsg };
}

function extractMediaFromContentArray(parts, mediaList, seen) {
    const textParts = [];
    for (const part of parts) {
        if (!isPlainObject(part)) continue;
        const type = typeof part.type === 'string' ? part.type.toLowerCase() : '';
        if (type === 'text' && typeof part.text === 'string') {
            textParts.push(part.text);
        } else if (type === 'image_url') {
            const url = isPlainObject(part.image_url) ? part.image_url.url : (part.image_url || part.url);
            pushMedia(mediaList, seen, { type: 'image', url, alt: part.alt });
        } else if (type === 'image' && typeof part.data === 'string' && part.data.trim()) {
            const mime = typeof part.mimeType === 'string' && part.mimeType.trim()
                ? part.mimeType.trim()
                : 'image/png';
            const dataUri = part.data.startsWith('data:')
                ? part.data
                : `data:${mime};base64,${part.data.trim()}`;
            pushMedia(mediaList, seen, { type: 'image', url: dataUri, mime });
        } else if (type === 'audio_url' || type === 'audio') {
            const url = isPlainObject(part.audio_url) ? part.audio_url.url : (part.audio_url || part.url);
            pushMedia(mediaList, seen, { type: 'audio', url, mime: part.mimeType });
        } else if (type === 'video_url' || type === 'video') {
            const url = isPlainObject(part.video_url) ? part.video_url.url : (part.video_url || part.url);
            pushMedia(mediaList, seen, { type: 'video', url, mime: part.mimeType });
        } else if ((type === 'file' || type === 'resource') && (part.url || part.resource?.uri)) {
            pushMedia(mediaList, seen, {
                type: 'file',
                url: part.url || part.resource.uri,
                mime: part.mimeType || part.resource?.mimeType
            });
        }
    }
    return textParts;
}

function extractTopLevelObjectMedia(obj, mediaList, seen) {
    if (!isPlainObject(obj)) return;
    for (const { key, type } of TOP_LEVEL_MEDIA_KEYS) {
        if (!Object.hasOwn(obj, key)) continue;
        const val = obj[key];
        if (typeof val === 'string') {
            pushMedia(mediaList, seen, { type, url: val });
        } else if (Array.isArray(val)) {
            for (const item of val) {
                if (typeof item === 'string') {
                    pushMedia(mediaList, seen, { type, url: item });
                } else if (isPlainObject(item) && typeof item.url === 'string') {
                    pushMedia(mediaList, seen, { type, url: item.url, mime: item.mime, alt: item.alt });
                }
            }
        }
    }
}

/**
 * Normalize heterogeneous VCP plugin outputs (MCP content[], scalar original_plugin_output,
 * custom business JSON, approval rejection, and plugin_error envelopes) into a deterministic
 * structure for both HumanToolBox V2 display and WorkflowEngine $steps.<id>.* addressing.
 *
 * @param {any} rawResult
 * @returns {{
 *   ok: boolean,
 *   status: 'succeeded'|'failed'|'rejected',
 *   text: string,
 *   data: any,
 *   media: Array<{type: string, url: string, mime?: string, alt?: string}>,
 *   meta: {
 *     tcrId: string|null,
 *     maid: string|null,
 *     timestamp: string|null,
 *     approvalFeedback: string|null,
 *     errorCode: string|null,
 *     errorMessage: string|null
 *   }
 * }}
 */
function normalizeToolResultEnvelope(rawResult) {
    const meta = {
        tcrId: null,
        maid: null,
        timestamp: null,
        approvalFeedback: null,
        errorCode: null,
        errorMessage: null
    };

    if (rawResult === undefined) {
        meta.errorCode = 'APPROVAL_REJECTED_OR_EMPTY';
        meta.errorMessage = '调用在审批时被拒绝或未返回结果。';
        return {
            ok: false,
            status: 'rejected',
            text: meta.errorMessage,
            data: null,
            media: [],
            meta
        };
    }

    if (rawResult === null || typeof rawResult !== 'object') {
        const strText = rawResult === null ? '' : String(rawResult);
        const parsed = typeof rawResult === 'string' ? tryParseJsonStructure(rawResult) : { parsed: false };
        return {
            ok: true,
            status: 'succeeded',
            text: strText,
            data: parsed.parsed ? parsed.value : rawResult,
            media: [],
            meta
        };
    }

    const media = [];
    const seenMedia = new Set();

    if (Array.isArray(rawResult)) {
        const isMcpArray = rawResult.length > 0 && rawResult.every(
            item => isPlainObject(item) && typeof item.type === 'string'
        );
        if (isMcpArray) {
            const textParts = extractMediaFromContentArray(rawResult, media, seenMedia);
            return {
                ok: true,
                status: 'succeeded',
                text: textParts.join('\n\n'),
                data: { content: rawResult },
                media,
                meta
            };
        }
        return {
            ok: true,
            status: 'succeeded',
            text: JSON.stringify(rawResult, null, 2),
            data: rawResult,
            media,
            meta
        };
    }

    // Extract system envelope metadata from top-level plain object
    const captureMeta = (obj) => {
        if (!isPlainObject(obj)) return;
        if (typeof obj.tool_call_record_id === 'string' && !meta.tcrId) {
            meta.tcrId = obj.tool_call_record_id;
        }
        if (typeof obj.MaidName === 'string' && !meta.maid) {
            meta.maid = obj.MaidName;
        }
        if (typeof obj.timestamp === 'string' && !meta.timestamp) {
            meta.timestamp = obj.timestamp;
        }
        if (typeof obj.__vcpApprovalFeedback === 'string' && obj.__vcpApprovalFeedback.trim() && !meta.approvalFeedback) {
            meta.approvalFeedback = obj.__vcpApprovalFeedback.trim();
        }
    };

    captureMeta(rawResult);

    let working = rawResult;
    if (
        working.status === 'success' &&
        Object.hasOwn(working, 'result') &&
        working.result !== undefined
    ) {
        if (isPlainObject(working.result)) captureMeta(working.result);
        working = working.result;
    }

    if (!isPlainObject(working)) {
        return {
            ok: true,
            status: 'succeeded',
            text: working === null ? '' : (typeof working === 'object' ? JSON.stringify(working, null, 2) : String(working)),
            data: working,
            media,
            meta
        };
    }

    const cleanBody = {};
    for (const [key, value] of Object.entries(working)) {
        if (!ENVELOPE_META_KEYS.has(key)) {
            cleanBody[key] = value;
        }
    }

    // Check business error / plugin_error / explicit rejection states
    const hasPluginError = Object.hasOwn(cleanBody, 'plugin_error') || Object.hasOwn(cleanBody, 'plugin_execution_error');
    const hasStatusError = cleanBody.status === 'error';
    const hasSuccessFalse = cleanBody.success === false;

    if (hasPluginError || hasStatusError || hasSuccessFalse) {
        const rawErrSource = cleanBody.plugin_error
            ?? cleanBody.plugin_execution_error
            ?? cleanBody.error
            ?? cleanBody.message
            ?? cleanBody;
        const decoded = decodeErrorPayload(rawErrSource);
        meta.errorMessage = decoded.message;
        meta.errorCode = decoded.code || (cleanBody.code ? String(cleanBody.code) : null);

        const isRejected = Boolean(
            (meta.errorCode && /REJECT|DENIED|APPROVAL/i.test(meta.errorCode)) ||
            /审批.*拒绝|审核.*拒绝|approval.*rejected/i.test(meta.errorMessage)
        );
        return {
            ok: false,
            status: isRejected ? 'rejected' : 'failed',
            text: meta.errorMessage,
            data: cleanBody,
            media,
            meta
        };
    }

    const bodyKeys = Object.keys(cleanBody);

    // Case 1: Scalar wrapper { original_plugin_output }
    if (bodyKeys.length === 1 && bodyKeys[0] === 'original_plugin_output') {
        const inner = cleanBody.original_plugin_output;
        if (typeof inner === 'string') {
            const parsed = tryParseJsonStructure(inner);
            if (parsed.parsed && isPlainObject(parsed.value)) {
                extractTopLevelObjectMedia(parsed.value, media, seenMedia);
            }
            return {
                ok: true,
                status: 'succeeded',
                text: inner,
                data: parsed.parsed ? parsed.value : inner,
                media,
                meta
            };
        }
        if (isPlainObject(inner)) {
            extractTopLevelObjectMedia(inner, media, seenMedia);
        }
        return {
            ok: true,
            status: 'succeeded',
            text: inner === null || inner === undefined
                ? ''
                : (typeof inner === 'object' ? JSON.stringify(inner, null, 2) : String(inner)),
            data: inner,
            media,
            meta
        };
    }

    // Case 2: MCP rich content array (cleanBody.content or cleanBody.data.content)
    const contentArray = Array.isArray(cleanBody.content)
        ? cleanBody.content
        : (isPlainObject(cleanBody.data) && Array.isArray(cleanBody.data.content) ? cleanBody.data.content : null);

    if (contentArray) {
        const textParts = extractMediaFromContentArray(contentArray, media, seenMedia);
        extractTopLevelObjectMedia(cleanBody, media, seenMedia);
        return {
            ok: true,
            status: 'succeeded',
            text: textParts.join('\n\n'),
            data: cleanBody,
            media,
            meta
        };
    }

    // Case 3: Custom structured business JSON object
    extractTopLevelObjectMedia(cleanBody, media, seenMedia);
    if (isPlainObject(cleanBody.data)) {
        extractTopLevelObjectMedia(cleanBody.data, media, seenMedia);
    }

    let text = '';
    if (typeof cleanBody.markdown === 'string') {
        text = cleanBody.markdown;
    } else if (typeof cleanBody.result === 'string' && bodyKeys.length <= 4) {
        text = cleanBody.result;
    } else if (typeof cleanBody.content === 'string') {
        const parsedContent = tryParseJsonStructure(cleanBody.content);
        if (parsedContent.parsed && isPlainObject(parsedContent.value) && typeof parsedContent.value.original_plugin_output === 'string') {
            text = parsedContent.value.original_plugin_output;
        } else {
            text = cleanBody.content;
        }
    } else if (typeof cleanBody.text === 'string' && bodyKeys.length <= 4) {
        text = cleanBody.text;
    } else if (typeof cleanBody.message === 'string' && bodyKeys.length <= 3) {
        text = cleanBody.message;
    } else {
        text = JSON.stringify(cleanBody, null, 2);
    }

    return {
        ok: true,
        status: 'succeeded',
        text,
        data: cleanBody,
        media,
        meta
    };
}

module.exports = {
    ENVELOPE_META_KEYS,
    isSafeMediaUri,
    unwrapThrownToolError,
    normalizeToolResultEnvelope
};
