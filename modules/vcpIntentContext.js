'use strict';

const {
    rawSha256,
    normalizeClientSentHash,
    findClientRawHashMatchVariant
} = require('../Plugin/OneRing/OneRingTimelineCommon');
const { stripContextSourceTail } = require('./contextEmbeddingInput');

const TOPIC_SOURCE_TAIL_REGEX = /\r?\n\r?\n\[该发言发送自[^\r\n\[\]]+话题\][ \t\r\n]*$/;
const WRAPPER_PREFIX_SEPARATOR_REGEX = /^[:：]?[ \t]*\r?\n?/;

/**
 * 与前端 vcp-chat/modules/ipc/chatHandlers.js 的 extractTextForHash 保持字节级一致：
 * 不做开头 trim，数组仅拼接 type === 'text' 的文本块。
 */
function extractTextForHash(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .filter(part => part && part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text)
            .join('\n');
    }
    if (content && typeof content.text === 'string') {
        return content.text;
    }
    return '';
}

/**
 * 剥离 TopicSponsor 自动拼装的发言头与来源话题尾，保留正文与 riverQuote 原样。
 * 使用字面量 startsWith 而非动态 RegExp，确保 speakerName 含特殊字符时也 100% 安全。
 */
function stripTopicSponsorWrapper(text, speakerName = null) {
    if (typeof text !== 'string' || !text) {
        return '';
    }
    let result = text;
    if (typeof speakerName === 'string' && speakerName.trim()) {
        const prefix = `[${speakerName}的发言]`;
        if (result.startsWith(prefix)) {
            result = result.slice(prefix.length).replace(WRAPPER_PREFIX_SEPARATOR_REGEX, '');
        }
    }
    result = result.replace(TOPIC_SOURCE_TAIL_REGEX, '');
    return result.trim();
}

function getComparableHashes(text, { allowStripContextTail = false, includeTrimEnd = allowStripContextTail } = {}) {
    const comparable = allowStripContextTail ? stripContextSourceTail(text) : text;
    if (!comparable) {
        return null;
    }
    const exactHash = rawSha256(comparable);
    if (!includeTrimEnd) {
        return { exactHash, trimEndHash: null };
    }
    const trimmedEnd = comparable.trimEnd();
    return {
        exactHash,
        trimEndHash: trimmedEnd === comparable ? exactHash : rawSha256(trimmedEnd)
    };
}

function entryMatchesHashes(entry, hashes, allowStripContextTail) {
    if (!entry || !hashes) {
        return false;
    }
    if (entry.postReplaceHashes.has(hashes.exactHash)) {
        return true;
    }
    if (allowStripContextTail && hashes.trimEndHash && entry.postReplaceTrimEndHashes.has(hashes.trimEndHash)) {
        return true;
    }
    return false;
}

/**
 * 从未经过预处理器的 originalBody.messages 与 vcpchatExtensions 构建请求级不可变意图上下文。
 *
 * 取舍说明：
 * - 非 VChat 第三方客户端不带 vcpchatExtensions 时返回 null，后端安全退回原行为。
 * - 若派工正文恰好含 {{VCPTavern::预设名}} 且同时触发该预设清理 trim，原 Hash 可能失配（极罕见边界）。
 * - 极端情形下“同文双消息认证状态不同 + VCPTavern/MemoryThinkingTray 位移”才可能退化到最近 Hash 兜底。
 */
function buildVcpIntentContext(originalMessages, vcpchatExtensions) {
    if (!Array.isArray(originalMessages) || originalMessages.length === 0) {
        return null;
    }
    const bindings = vcpchatExtensions?.messageTimestampBindings;
    if (!Array.isArray(bindings) || bindings.length === 0) {
        return null;
    }

    const hasCandidate = bindings.some(
        binding => binding && binding.isPluginIntent === true && binding.role === 'assistant'
    );
    if (!hasCandidate) {
        return null;
    }

    const entries = [];
    const seenOrigIndices = new Set();

    for (const binding of bindings) {
        if (!binding || binding.isPluginIntent !== true || binding.role !== 'assistant') {
            continue;
        }
        const sentMessageIndex = binding.sentMessageIndex;
        if (!Number.isInteger(sentMessageIndex) || sentMessageIndex < 0 || sentMessageIndex >= originalMessages.length) {
            continue;
        }
        if (seenOrigIndices.has(sentMessageIndex)) {
            continue;
        }
        const sentHash = normalizeClientSentHash(binding.sentMessageHash);
        if (!sentHash) {
            continue;
        }
        const msg = originalMessages[sentMessageIndex];
        if (!msg || msg.role !== 'assistant') {
            continue;
        }
        const rawText = extractTextForHash(msg.content);
        if (!rawText) {
            continue;
        }
        const matched = findClientRawHashMatchVariant(rawText, sentHash);
        if (!matched) {
            continue;
        }
        const speakerName = typeof binding.speakerName === 'string' && binding.speakerName.trim()
            ? binding.speakerName
            : null;
        const strippedOrigText = stripTopicSponsorWrapper(rawText, speakerName);
        if (!strippedOrigText) {
            continue;
        }

        // 统一存服务端实际原文的 64 位小写 hex（绝不存可能经过尾部空白补齐的 matched.hash）
        const rawOrigHash = rawSha256(rawText);
        const trimmedOrigText = rawText.trimEnd();
        const trimEndOrigHash = trimmedOrigText === rawText ? rawOrigHash : rawSha256(trimmedOrigText);
        seenOrigIndices.add(sentMessageIndex);
        entries.push({
            origIndex: sentMessageIndex,
            speakerName,
            rawOrigHash,
            postReplaceHashes: new Set([rawOrigHash]),
            postReplaceTrimEndHashes: new Set([trimEndOrigHash]),
            strippedOrigText
        });
    }

    if (entries.length === 0) {
        return null;
    }

    return { entries };
}

/**
 * 预计算“仍在原始下标存活”的认证条目，防止同文未认证消息在移位/倒序扫描时抢占真派工身份。
 */
function computeSurvivingIntentBindings(intentCtx, messages, options = {}) {
    const lockedByMsgIndex = new Map();
    const fallbackEntryIndices = [];

    if (!intentCtx || !Array.isArray(intentCtx.entries) || intentCtx.entries.length === 0 || !Array.isArray(messages)) {
        return { lockedByMsgIndex, fallbackEntryIndices };
    }

    const allowStripContextTail = options.allowStripContextTail === true;

    for (let entryIdx = 0; entryIdx < intentCtx.entries.length; entryIdx++) {
        const entry = intentCtx.entries[entryIdx];
        const candidateMsg = entry.origIndex >= 0 && entry.origIndex < messages.length
            ? messages[entry.origIndex]
            : null;
        if (candidateMsg && candidateMsg.role === 'assistant') {
            const rawText = extractTextForHash(candidateMsg.content);
            const hashes = getComparableHashes(rawText, { allowStripContextTail });
            if (entryMatchesHashes(entry, hashes, allowStripContextTail)) {
                lockedByMsgIndex.set(entry.origIndex, entryIdx);
                continue;
            }
        }
        fallbackEntryIndices.push(entryIdx);
    }

    return { lockedByMsgIndex, fallbackEntryIndices };
}

function findMatchingEntryIndex(intentCtx, msgIndex, message, survivingBindings, usedFallbackEntries, options = {}) {
    if (!intentCtx || !message || message.role !== 'assistant' || !survivingBindings) {
        return -1;
    }

    const allowStripContextTail = options.allowStripContextTail === true;
    const rawText = extractTextForHash(message.content);
    const hashes = getComparableHashes(rawText, { allowStripContextTail });
    if (!hashes) {
        return -1;
    }

    if (survivingBindings.lockedByMsgIndex.has(msgIndex)) {
        const lockedIdx = survivingBindings.lockedByMsgIndex.get(msgIndex);
        const lockedEntry = intentCtx.entries[lockedIdx];
        if (entryMatchesHashes(lockedEntry, hashes, allowStripContextTail)) {
            return lockedIdx;
        }
    }

    let bestEntryIdx = -1;
    let bestDistance = Infinity;
    for (const entryIdx of survivingBindings.fallbackEntryIndices) {
        if (usedFallbackEntries && usedFallbackEntries.has(entryIdx)) {
            continue;
        }
        const entry = intentCtx.entries[entryIdx];
        if (!entryMatchesHashes(entry, hashes, allowStripContextTail)) {
            continue;
        }
        const distance = Math.abs(entry.origIndex - msgIndex);
        if (distance < bestDistance) {
            bestDistance = distance;
            bestEntryIdx = entryIdx;
        }
    }

    if (bestEntryIdx !== -1 && usedFallbackEntries) {
        usedFallbackEntries.add(bestEntryIdx);
    }
    return bestEntryIdx;
}

/**
 * 在 replaceAgentVariables 或 superDetectors 改写 assistant 消息后，同步登记新 Hash。
 */
function recordPostReplaceIntentHash(
    intentCtx,
    msgIndex,
    beforeMsg,
    afterMsg,
    survivingBindings,
    usedFallbackEntries,
    options = {}
) {
    if (!intentCtx || !beforeMsg || !afterMsg || beforeMsg.role !== 'assistant') {
        return false;
    }
    const beforeText = extractTextForHash(beforeMsg.content);
    const afterText = extractTextForHash(afterMsg.content);
    if (afterText === beforeText || !afterText.trim()) {
        return false;
    }

    const allowStripContextTail = options.allowStripContextTail === true;
    const matchedEntryIdx = findMatchingEntryIndex(
        intentCtx,
        msgIndex,
        beforeMsg,
        survivingBindings,
        usedFallbackEntries,
        { allowStripContextTail }
    );
    if (matchedEntryIdx === -1) {
        return false;
    }

    const afterHashes = getComparableHashes(afterText, { allowStripContextTail, includeTrimEnd: true });
    if (!afterHashes) {
        return false;
    }
    const entry = intentCtx.entries[matchedEntryIdx];
    entry.postReplaceHashes.add(afterHashes.exactHash);
    if (afterHashes.trimEndHash) {
        entry.postReplaceTrimEndHashes.add(afterHashes.trimEndHash);
    }
    return true;
}

function matchVerifiedIntent(
    intentCtx,
    msgIndex,
    message,
    survivingBindings,
    usedFallbackEntries,
    options = {}
) {
    const matchedEntryIdx = findMatchingEntryIndex(
        intentCtx,
        msgIndex,
        message,
        survivingBindings,
        usedFallbackEntries,
        options
    );
    if (matchedEntryIdx === -1) {
        return null;
    }
    return intentCtx.entries[matchedEntryIdx];
}

module.exports = {
    extractTextForHash,
    stripTopicSponsorWrapper,
    buildVcpIntentContext,
    computeSurvivingIntentBindings,
    recordPostReplaceIntentHash,
    matchVerifiedIntent
};
