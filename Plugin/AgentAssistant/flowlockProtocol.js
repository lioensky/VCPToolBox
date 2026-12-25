'use strict';

const DEFAULT_HEARTBEAT_DELAY_SECONDS = 2;
const FLOWLOCK_SYSTEM_PROMPT_PREFIX = '[系统提示:]';

const PROTECTED_REGION_MARKERS = [
    {
        start: '<<<[TOOL_REQUEST]>>>',
        end: '<<<[END_TOOL_REQUEST]>>>',
        caseInsensitive: true
    },
    {
        start: '[[VCP调用结果信息汇总',
        end: 'VCP调用结果结束]]',
        caseInsensitive: false
    }
];

const FLOWLOCK_PATTERNS = {
    complete: /\[\[Flowlock::Complete\]\]/i,
    fail: /\[\[Flowlock::Fail\]\]/i,
    stop: /\[\[Flowlock::Stop\]\]/i,
    start: /\[\[Flowlock::Start\]\]/i,
    heartbeat: /\[\[Flowlock::NextHeartbeat::(\d+)\]\]/ig,
    nextPrompt: /\[\[Flowlock::NextPrompt\]\]([\s\S]*?)\[\[\/Flowlock::NextPrompt\]\]/ig,
    any: /\[\[\/?Flowlock::/i,
    legacyComplete: /\[\[TaskComplete(?:\s*\]\]|\s[\s\S]*?\]\])/i,
    legacyFail: /\[\[TaskFailed(?:\s*\]\]|\s[\s\S]*?\]\])/i,
    legacyHeartbeat: /\[\[NextHeartbeat::(\d+)\]\]/ig
};

function findMarkerIndex(source, marker, fromIndex, caseInsensitive) {
    if (!caseInsensitive) {
        return source.indexOf(marker, fromIndex);
    }
    return source.toLowerCase().indexOf(marker.toLowerCase(), fromIndex);
}

function findNextProtectedRegion(source, fromIndex) {
    let nextRegion = null;

    for (const marker of PROTECTED_REGION_MARKERS) {
        const startIndex = findMarkerIndex(source, marker.start, fromIndex, marker.caseInsensitive);
        if (startIndex === -1 || (nextRegion && startIndex >= nextRegion.startIndex)) {
            continue;
        }

        const endMarkerIndex = findMarkerIndex(
            source,
            marker.end,
            startIndex + marker.start.length,
            marker.caseInsensitive
        );

        nextRegion = {
            startIndex,
            endIndex: endMarkerIndex === -1
                ? source.length
                : endMarkerIndex + marker.end.length
        };
    }

    return nextRegion;
}

function mapUnprotectedRegions(text, transformUnprotected, transformProtected) {
    const source = String(text || '');
    const chunks = [];
    let cursor = 0;

    while (cursor < source.length) {
        const region = findNextProtectedRegion(source, cursor);
        if (!region) {
            chunks.push(transformUnprotected(source.slice(cursor)));
            break;
        }

        if (region.startIndex > cursor) {
            chunks.push(transformUnprotected(source.slice(cursor, region.startIndex)));
        }

        chunks.push(transformProtected(source.slice(region.startIndex, region.endIndex)));
        cursor = region.endIndex;
    }

    return chunks.join('');
}

function maskProtectedProtocolRegions(text) {
    return mapUnprotectedRegions(
        text,
        chunk => chunk,
        chunk => chunk.replace(/[^\r\n]/g, ' ')
    );
}

function getLastPositiveIntegerMatch(text, pattern) {
    pattern.lastIndex = 0;
    let match;
    let value = null;

    while ((match = pattern.exec(text)) !== null) {
        const candidate = Number.parseInt(match[1], 10);
        if (Number.isSafeInteger(candidate) && candidate > 0) {
            value = candidate;
        }
    }

    pattern.lastIndex = 0;
    return value;
}

function getLastPromptMatch(text) {
    FLOWLOCK_PATTERNS.nextPrompt.lastIndex = 0;
    let match;
    let prompt = null;

    while ((match = FLOWLOCK_PATTERNS.nextPrompt.exec(text)) !== null) {
        const candidate = String(match[1] || '').trim();
        if (candidate) {
            prompt = candidate;
        }
    }

    FLOWLOCK_PATTERNS.nextPrompt.lastIndex = 0;
    return prompt;
}

function stripDirectivesFromUnprotectedChunk(chunk) {
    return chunk
        .replace(/\[\[Flowlock::(?:Complete|Fail|Stop|Start)\]\]/ig, '')
        .replace(/\[\[Flowlock::NextHeartbeat::\d+\]\]/ig, '')
        .replace(/\[\[Flowlock::NextPrompt\]\][\s\S]*?\[\[\/Flowlock::NextPrompt\]\]/ig, '')
        .replace(/\[\[TaskComplete(?:\s*\]\]|\s[\s\S]*?\]\])/ig, '')
        .replace(/\[\[TaskFailed(?:\s*\]\]|\s[\s\S]*?\]\])/ig, '')
        .replace(/\[\[NextHeartbeat::\d+\]\]/ig, '');
}

function stripProtocolDirectives(text) {
    return mapUnprotectedRegions(
        text,
        stripDirectivesFromUnprotectedChunk,
        chunk => chunk
    )
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * @param {string} text 本次请求返回的全文。请求内连续执行多轮工具时，这是各轮回答拼接后的结果。
 * @param {string} [finalTurn] 最后一轮回答。放弃和停止只认其中的标记：更早写下的，模型在拿到工具结果后
 *   已继续执行，不再有效。未提供时按全文判断。
 */
function parseFlowlockDirectives(text, finalTurn) {
    const source = String(text || '');
    const protocolSource = maskProtectedProtocolRegions(source);
    const isFlowlockProtocol = FLOWLOCK_PATTERNS.any.test(protocolSource);
    const complete = FLOWLOCK_PATTERNS.complete.test(protocolSource) || FLOWLOCK_PATTERNS.legacyComplete.test(protocolSource);
    const requestsExit = value => FLOWLOCK_PATTERNS.fail.test(value) || FLOWLOCK_PATTERNS.legacyFail.test(value)
        || FLOWLOCK_PATTERNS.stop.test(value);
    const exitSource = typeof finalTurn === 'string' ? maskProtectedProtocolRegions(finalTurn) : protocolSource;
    const fail = FLOWLOCK_PATTERNS.fail.test(exitSource) || FLOWLOCK_PATTERNS.legacyFail.test(exitSource);
    const stop = FLOWLOCK_PATTERNS.stop.test(exitSource);
    const staleTerminal = !complete && !requestsExit(exitSource) && requestsExit(protocolSource);
    const start = FLOWLOCK_PATTERNS.start.test(protocolSource);

    let action = 'continue';
    if (complete) {
        action = 'complete';
    } else if (fail) {
        action = 'fail';
    } else if (stop) {
        action = 'stop';
    } else if (start) {
        action = 'start';
    }

    const flowlockDelay = getLastPositiveIntegerMatch(protocolSource, FLOWLOCK_PATTERNS.heartbeat);
    const legacyDelay = getLastPositiveIntegerMatch(protocolSource, FLOWLOCK_PATTERNS.legacyHeartbeat);

    return {
        action,
        isFlowlockProtocol,
        start,
        stop,
        complete,
        fail,
        staleTerminal,
        nextHeartbeatSeconds: flowlockDelay ?? legacyDelay ?? DEFAULT_HEARTBEAT_DELAY_SECONDS,
        hasExplicitHeartbeat: flowlockDelay !== null || legacyDelay !== null,
        nextPrompt: getLastPromptMatch(protocolSource),
        report: stripProtocolDirectives(source)
    };
}

/**
 * 规范化心跳提示词。若内容已经以 [系统提示:] 开头则保持不变，
 * 否则补充前缀，避免后端将 Flowlock 心跳识别为普通 user 发言。
 */
function normalizeFlowlockHeartbeatPrompt(prompt) {
    const normalized = typeof prompt === 'string' ? prompt.trim() : '';
    if (/^\[系统提示:\]/.test(normalized)) {
        return normalized;
    }
    return `${FLOWLOCK_SYSTEM_PROMPT_PREFIX}${normalized ? ` ${normalized}` : ''}`;
}

module.exports = {
    DEFAULT_HEARTBEAT_DELAY_SECONDS,
    FLOWLOCK_SYSTEM_PROMPT_PREFIX,
    maskProtectedProtocolRegions,
    normalizeFlowlockHeartbeatPrompt,
    parseFlowlockDirectives,
    stripProtocolDirectives
};