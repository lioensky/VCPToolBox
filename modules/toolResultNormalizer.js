'use strict';

const { types: utilTypes } = require('node:util');
const {
    sniffMediaMime,
    normalizeDeclaredMime,
    mimeToMediaKind
} = require('./toolCallRecordMedia');

const ENVELOPE_META_KEYS = new Set([
    'MaidName',
    'timestamp',
    'tool_call_record_id',
    '__vcpApprovalFeedback',
    '__vcpArcheryNoReplySilent'
]);

const SAFE_MEDIA_URI_RE = /^(?:https?:\/\/[^\s]+|file:\/\/[^\s]+|data:(?:image|audio|video)\/[a-z0-9.+_-]+(?:;[a-z0-9._-]+=[a-z0-9._-]+)*;base64,[a-z0-9+/=_\-\s]+)$/i;
const PURE_DATA_URI_HEADER_RE = /^data:((?:image|audio|video)\/[a-z0-9.+_-]+)(?:;[a-z0-9._-]+=[a-z0-9._-]+)*;base64$/i;
const SNIFF_PREFIX_BASE64_CHARS = 512;

const FORMAT_HINT_TO_MIME = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    avif: 'image/avif',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    tiff: 'image/tiff',
    tif: 'image/tiff',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    avi: 'video/x-msvideo',
    mkv: 'video/x-matroska'
});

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

function decodeBase64Prefix(str, start = 0, maxChars = SNIFF_PREFIX_BASE64_CHARS) {
    let raw = '';
    let hasUrlSafe = false;
    let i = start;
    for (; i < str.length && raw.length < maxChars; i++) {
        const c = str.charCodeAt(i);
        if (c === 32 || c === 10 || c === 13 || c === 9) continue;
        if (c === 45 || c === 95) hasUrlSafe = true;
        raw += str[i];
    }
    if (!raw) return null;
    if (hasUrlSafe) raw = raw.replace(/-/g, '+').replace(/_/g, '/');
    // Only drop a trailing partial quantum when truncated mid-stream.
    if (i < str.length) {
        const rem = raw.length % 4;
        if (rem !== 0) raw = raw.slice(0, raw.length - rem);
        if (!raw) return null;
    }
    return Buffer.from(raw, 'base64');
}

function isBase64PayloadOnly(str, start = 0) {
    let hasData = false;
    for (let i = start; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c === 32 || c === 10 || c === 13 || c === 9) continue;
        if (
            (c >= 65 && c <= 90) ||
            (c >= 97 && c <= 122) ||
            (c >= 48 && c <= 57) ||
            c === 43 || c === 47 || c === 45 || c === 95 || c === 61
        ) {
            hasData = true;
            continue;
        }
        return false;
    }
    return hasData;
}

function getSiblingMimeHint(obj) {
    if (!isPlainObject(obj)) return null;
    const rawMime = obj.mimeType ?? obj.mime_type;
    const norm = normalizeDeclaredMime(rawMime);
    if (norm) return norm;
    const rawFmt = obj.output_format ?? obj.format;
    if (typeof rawFmt === 'string') {
        return FORMAT_HINT_TO_MIME[rawFmt.trim().toLowerCase()] || null;
    }
    return null;
}

function parsePureMediaDataUri(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length < 18) return null;
    const first = trimmed.charCodeAt(0);
    if (first !== 100 && first !== 68) return null;
    const commaIdx = trimmed.indexOf(',');
    if (commaIdx < 0 || commaIdx > 256) return null;
    const match = PURE_DATA_URI_HEADER_RE.exec(trimmed.slice(0, commaIdx));
    if (!match) return null;
    const bodyStart = commaIdx + 1;
    if (!isBase64PayloadOnly(trimmed, bodyStart)) return null;
    return {
        trimmed,
        declaredMime: normalizeDeclaredMime(match[1]),
        bodyStart
    };
}

function recordValidatedMedia(list, seen, { type, url, mime, alt }) {
    if (seen.has(url)) return;
    seen.add(url);
    const item = { type: type || 'file', url };
    if (typeof mime === 'string' && mime.trim()) item.mime = mime.trim();
    if (typeof alt === 'string' && alt.trim()) item.alt = alt.trim();
    list.push(item);
}

function pushBinaryMediaFromParsed(list, seen, { body, prefixBuf, declaredMime, fallbackType, alt }) {
    if (!prefixBuf || prefixBuf.length === 0) return false;
    const sniffed = sniffMediaMime(prefixBuf, declaredMime);
    const resolvedKind = sniffed.mediaKind || mimeToMediaKind(declaredMime) || fallbackType;
    if (!resolvedKind) return false;

    // Block sniffed non-media payloads (e.g., text/html or application/xml), with or without declaredMime.
    if (sniffed.mime && sniffed.mime !== 'application/octet-stream' && !mimeToMediaKind(sniffed.mime)) return false;
    const resolvedMime = sniffed.mediaKind
        ? sniffed.mime
        : (declaredMime || `${resolvedKind}/unknown`);
    if (!mimeToMediaKind(resolvedMime)) return false;

    const resolvedUrl = `data:${resolvedMime};base64,${body}`;
    recordValidatedMedia(list, seen, { type: resolvedKind, url: resolvedUrl, mime: resolvedMime, alt });
    return true;
}

function pushBinaryMediaFromDataUri(list, seen, dataUri, declaredMimeHint = null, fallbackType = null, alt = undefined) {
    const declaredMime = dataUri.declaredMime || normalizeDeclaredMime(declaredMimeHint);
    const prefixBuf = decodeBase64Prefix(dataUri.trimmed, dataUri.bodyStart);
    const body = dataUri.trimmed.slice(dataUri.bodyStart);
    return pushBinaryMediaFromParsed(list, seen, { body, prefixBuf, declaredMime, fallbackType, alt });
}

function pushBinaryMedia(list, seen, rawData, declaredMimeHint = null, fallbackType = null, alt = undefined) {
    if (typeof rawData !== 'string') return false;
    const trimmed = rawData.trim();
    if (!trimmed) return false;

    const dataUri = parsePureMediaDataUri(trimmed);
    if (dataUri) {
        return pushBinaryMediaFromDataUri(list, seen, dataUri, declaredMimeHint, fallbackType, alt);
    }
    // Reject obvious non-base64 strings (e.g., placeholders, paths, URLs)
    if (!isBase64PayloadOnly(trimmed, 0)) return false;
    const prefixBuf = decodeBase64Prefix(trimmed, 0);
    return pushBinaryMediaFromParsed(list, seen, {
        body: trimmed,
        prefixBuf,
        declaredMime: normalizeDeclaredMime(declaredMimeHint),
        fallbackType,
        alt
    });
}

function pushMedia(list, seen, entry) {
    if (!entry || typeof entry.url !== 'string') return;
    const url = entry.url.trim();
    if (!isSafeMediaUri(url)) return;
    recordValidatedMedia(list, seen, { type: entry.type, url, mime: entry.mime, alt: entry.alt });
}

function pushUrlOrDataMedia(list, seen, { type, url, mime, alt }) {
    if (typeof url !== 'string') return;
    const trimmed = url.trim();
    if (!trimmed) return;
    const dataUri = parsePureMediaDataUri(trimmed);
    if (dataUri) {
        pushBinaryMediaFromDataUri(list, seen, dataUri, mime || null, type || null, alt);
        return;
    }
    pushMedia(list, seen, { type, url: trimmed, mime, alt });
}

function isStructuredContentArray(arr) {
    return Array.isArray(arr) && arr.length > 0 && arr.every(
        item => isPlainObject(item) && (
            typeof item.type === 'string' ||
            isPlainObject(item.inline_data) ||
            isPlainObject(item.inlineData) ||
            typeof item.b64_json === 'string'
        )
    );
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
            // Slot 1: image_url (string or { url }), including FileOperator audio/video reuse.
            const url = isPlainObject(part.image_url) ? part.image_url.url : (part.image_url || part.url);
            pushUrlOrDataMedia(mediaList, seen, { type: 'image', url, mime: getSiblingMimeHint(part.image_url) || getSiblingMimeHint(part), alt: part.alt });
        } else if ((type === 'image' || type === 'audio' || type === 'video') && typeof part.data === 'string' && part.data.trim()) {
            // Slot 2: MCP { type: 'image'|'audio'|'video', data, mimeType }
            const hint = getSiblingMimeHint(part) || (type === 'image' ? 'image/png' : null);
            pushBinaryMedia(mediaList, seen, part.data, hint, type, part.alt);
        } else if (type === 'audio_url' || type === 'audio') {
            const url = isPlainObject(part.audio_url) ? part.audio_url.url : (part.audio_url || part.url);
            pushUrlOrDataMedia(mediaList, seen, { type: 'audio', url, mime: getSiblingMimeHint(part), alt: part.alt });
        } else if (type === 'video_url' || type === 'video') {
            const url = isPlainObject(part.video_url) ? part.video_url.url : (part.video_url || part.url);
            pushUrlOrDataMedia(mediaList, seen, { type: 'video', url, mime: getSiblingMimeHint(part), alt: part.alt });
        } else if ((type === 'file' || type === 'resource') && (part.url || part.resource?.uri)) {
            pushUrlOrDataMedia(mediaList, seen, {
                type: 'file',
                url: part.url || part.resource.uri,
                mime: part.mimeType || part.resource?.mimeType
            });
        }

        // Slot 3: inline_data / inlineData nested inside a content part
        const inlineObj = isPlainObject(part.inline_data)
            ? part.inline_data
            : (isPlainObject(part.inlineData) ? part.inlineData : null);
        if (inlineObj && typeof inlineObj.data === 'string' && inlineObj.data.trim()) {
            pushBinaryMedia(mediaList, seen, inlineObj.data, getSiblingMimeHint(inlineObj), null, part.alt);
        }

        // Slot 4: b64_json nested inside a content part
        if (typeof part.b64_json === 'string' && part.b64_json.trim()) {
            pushBinaryMedia(mediaList, seen, part.b64_json, getSiblingMimeHint(part), null, part.alt);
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
            pushUrlOrDataMedia(mediaList, seen, { type, url: val });
        } else if (isPlainObject(val) && typeof val.url === 'string') {
            pushUrlOrDataMedia(mediaList, seen, { type, url: val.url, mime: getSiblingMimeHint(val) || val.mime, alt: val.alt });
        } else if (Array.isArray(val)) {
            for (const item of val) {
                if (typeof item === 'string') {
                    pushUrlOrDataMedia(mediaList, seen, { type, url: item });
                } else if (isPlainObject(item) && typeof item.url === 'string') {
                    pushUrlOrDataMedia(mediaList, seen, { type, url: item.url, mime: getSiblingMimeHint(item) || item.mime, alt: item.alt });
                }
            }
        }
    }

    // Slot 3: inline_data / inlineData { data, mime_type / mimeType }
    const inlineObj = isPlainObject(obj.inline_data)
        ? obj.inline_data
        : (isPlainObject(obj.inlineData) ? obj.inlineData : null);
    if (inlineObj && typeof inlineObj.data === 'string' && inlineObj.data.trim()) {
        pushBinaryMedia(mediaList, seen, inlineObj.data, getSiblingMimeHint(inlineObj), null, obj.alt);
    }

    // Slot 4: b64_json (top-level or OpenAI-style data: [{ b64_json }])
    if (typeof obj.b64_json === 'string' && obj.b64_json.trim()) {
        pushBinaryMedia(mediaList, seen, obj.b64_json, getSiblingMimeHint(obj), null, obj.alt);
    }
    if (Array.isArray(obj.data)) {
        for (const item of obj.data) {
            if (!isPlainObject(item)) continue;
            if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
                pushBinaryMedia(mediaList, seen, item.b64_json, getSiblingMimeHint(item) || getSiblingMimeHint(obj), null, item.alt);
            }
            const nestedInline = isPlainObject(item.inline_data)
                ? item.inline_data
                : (isPlainObject(item.inlineData) ? item.inlineData : null);
            if (nestedInline && typeof nestedInline.data === 'string' && nestedInline.data.trim()) {
                pushBinaryMedia(mediaList, seen, nestedInline.data, getSiblingMimeHint(nestedInline), null, item.alt);
            }
        }
    }

    // Slot 5: Pure scalar full data URI properties (never scans embedded text)
    for (const val of Object.values(obj)) {
        if (typeof val !== 'string') continue;
        const dataUri = parsePureMediaDataUri(val);
        if (dataUri) {
            pushBinaryMediaFromDataUri(mediaList, seen, dataUri, null, null);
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
        const media = [];
        const seenMedia = new Set();
        const rootDataUri = typeof rawResult === 'string' ? parsePureMediaDataUri(rawResult) : null;
        if (rootDataUri) {
            pushBinaryMediaFromDataUri(media, seenMedia, rootDataUri, null, null);
            return {
                ok: true,
                status: 'succeeded',
                text: strText,
                data: rawResult,
                media,
                meta
            };
        }
        const parsed = typeof rawResult === 'string' ? tryParseJsonStructure(rawResult) : { parsed: false };
        if (parsed.parsed) {
            if (isPlainObject(parsed.value)) {
                extractTopLevelObjectMedia(parsed.value, media, seenMedia);
            } else if (isStructuredContentArray(parsed.value)) {
                extractMediaFromContentArray(parsed.value, media, seenMedia);
            }
        }
        return {
            ok: true,
            status: 'succeeded',
            text: strText,
            data: parsed.parsed ? parsed.value : rawResult,
            media,
            meta
        };
    }

    const media = [];
    const seenMedia = new Set();

    if (Array.isArray(rawResult)) {
        if (isStructuredContentArray(rawResult)) {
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
        const workingDataUri = typeof working === 'string' ? parsePureMediaDataUri(working) : null;
        if (workingDataUri) {
            pushBinaryMediaFromDataUri(media, seenMedia, workingDataUri, null, null);
        }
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
            const innerDataUri = parsePureMediaDataUri(inner);
            if (innerDataUri) {
                pushBinaryMediaFromDataUri(media, seenMedia, innerDataUri, null, null);
                return {
                    ok: true,
                    status: 'succeeded',
                    text: inner,
                    data: inner,
                    media,
                    meta
                };
            }
            const parsed = tryParseJsonStructure(inner);
            if (parsed.parsed) {
                if (isPlainObject(parsed.value)) {
                    extractTopLevelObjectMedia(parsed.value, media, seenMedia);
                } else if (isStructuredContentArray(parsed.value)) {
                    extractMediaFromContentArray(parsed.value, media, seenMedia);
                }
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
