const { projectContextEmbeddingInput } = require('./contextEmbeddingInput');
const { isToolResultBatchMessage } = require('./toolResultBatch');
const {
    computeSurvivingIntentBindings,
    recordPostReplaceIntentHash,
    matchVerifiedIntent
} = require('./vcpIntentContext');
// modules/messageProcessor.js
const fsSync = require('fs');
const fs = fsSync.promises;
const path = require('path');
const { resultPath } = require('./asyncResultStore');
const { assertSafePath } = require('./safeFilePath');

const warnedMissingVarTarKeys = new Set();
let cachedExampleVarTarKeys = null;

function getKnownExampleVarTarKeys() {
    if (cachedExampleVarTarKeys) {
        return cachedExampleVarTarKeys;
    }
    const keys = new Set();
    try {
        const examplePath = path.join(__dirname, '..', 'config.env.example');
        if (fsSync.existsSync(examplePath)) {
            const raw = fsSync.readFileSync(examplePath, 'utf8');
            const matches = raw.match(/^[ \t]*#?[ \t]*((?:Var|Tar)[A-Za-z0-9_]*)[ \t]*=/gm) || [];
            for (const line of matches) {
                const m = line.match(/((?:Var|Tar)[A-Za-z0-9_]*)/);
                if (m) keys.add(m[1]);
            }
        }
    } catch (_) {
        // ignore read error
    }
    cachedExampleVarTarKeys = keys;
    return cachedExampleVarTarKeys;
}
const lunarCalendar = require('chinese-lunar-calendar');
const agentManager = require('./agentManager.js'); // 引入新的Agent管理器
const tvsManager = require('./tvsManager.js'); // 引入新的TVS管理器
const toolboxManager = require('./toolboxManager.js');
const dynamicToolRegistry = require('./dynamicToolRegistry.js');
const sarPromptManager = require('./sarPromptManager.js');
const jevFoldFilter = require('./jevFoldFilter.js'); // 折叠级联第二阶段：embedding 出候选后由 Jev 再筛一次

const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai';
const REPORT_TIMEZONE = process.env.REPORT_TIMEZONE || DEFAULT_TIMEZONE; // 用于控制 AI 报告的时间，默认回退到根目录 config.env 的 DEFAULT_TIMEZONE
function resolveAgentDir() {
    const configPath = process.env.AGENT_DIR_PATH;
    if (!configPath || typeof configPath !== 'string' || configPath.trim() === '') {
        return path.join(__dirname, '..', 'Agent');
    }
    const normalizedPath = path.normalize(configPath.trim());
    return path.isAbsolute(normalizedPath)
        ? normalizedPath
        : path.resolve(__dirname, '..', normalizedPath);
}
const AGENT_DIR = resolveAgentDir();
function resolveTvsDir() {
    const configPath = process.env.TVSTXT_DIR_PATH;
    if (!configPath || typeof configPath !== 'string' || configPath.trim() === '') {
        return path.join(__dirname, '..', 'TVStxt');
    }
    const normalizedPath = path.normalize(configPath.trim());
    return path.isAbsolute(normalizedPath)
        ? normalizedPath
        : path.resolve(__dirname, '..', normalizedPath);
}
const TVS_DIR = resolveTvsDir();
const VCP_ASYNC_RESULTS_DIR = path.join(__dirname, '..', 'VCPAsyncResults');

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 将 generated_lists 中的 `文件名.ext|文件名.ext` 压缩为供 AI 阅读的扩展名分组格式。
 * 磁盘格式和前端 API 契约保持不变，仅减少提示词中重复扩展名产生的 token。
 *
 * 示例：
 * 开心.jpg|难过.jpg|鼓掌.png
 * ->
 * .jpg表情:开心|难过
 * .png表情:鼓掌
 */
function formatEmojiListForPrompt(rawList) {
    if (typeof rawList !== 'string' || !rawList.trim()) {
        return '';
    }

    const groups = new Map();
    const ungrouped = [];

    for (const rawFileName of rawList.split('|')) {
        const fileName = rawFileName.trim();
        if (!fileName) continue;

        const extension = path.extname(fileName).toLowerCase();
        if (!extension || extension === '.') {
            ungrouped.push(fileName);
            continue;
        }

        const baseName = fileName.slice(0, -path.extname(fileName).length);
        if (!groups.has(extension)) {
            groups.set(extension, []);
        }
        groups.get(extension).push(baseName);
    }

    const lines = [...groups.entries()]
        .sort(([leftExtension], [rightExtension]) => leftExtension.localeCompare(rightExtension))
        .map(([extension, names]) => {
            names.sort((left, right) => left.localeCompare(right, 'zh-Hans-CN', {
                numeric: true,
                sensitivity: 'base'
            }));
            return `${extension}表情:${names.join('|')}`;
        });

    if (ungrouped.length > 0) {
        ungrouped.sort((left, right) => left.localeCompare(right, 'zh-Hans-CN', {
            numeric: true,
            sensitivity: 'base'
        }));
        lines.push(`其他表情:${ungrouped.join('|')}`);
    }

    return lines.join('\n');
}

function replaceFirstAliasPlaceholder(text, alias, replacementText, prefix = '') {
    const escapedAlias = escapeRegExp(alias);
    const escapedPrefix = prefix ? `${escapeRegExp(prefix)}:` : '';
    const aliasPlaceholderRegex = new RegExp(`\\{\\{(?:${escapedPrefix})?${escapedAlias}\\}\\}`, 'g');
    let hasReplacedFirst = false;

    return String(text).replace(aliasPlaceholderRegex, () => {
        if (hasReplacedFirst) {
            return '';
        }
        hasReplacedFirst = true;
        return replacementText;
    });
}

function replaceFirstPlaceholder(text, placeholderWithBrackets, replacementText) {
    const escaped = escapeRegExp(placeholderWithBrackets);
    const regex = new RegExp(escaped, 'g');
    let hasReplacedFirst = false;

    return String(text).replace(regex, () => {
        if (hasReplacedFirst) {
            return '';
        }
        hasReplacedFirst = true;
        return replacementText;
    });
}

const SYSTEM_USER_PREFIX_REGEX = /^\s*\[系统[^\]]*\]/;
const SYSTEM_NOTIFICATION_PREFIX_REGEX = /^\s*\[系统通知[:：]?\]/;
const SYSTEM_EMPTY_PROMPT_PREFIX_REGEX = /^\s*\[系统提示:\]无内容/;
const SYSTEM_INVITATION_PREFIX_REGEX = /^\s*\[系统邀请指令[:：]?\]/;
const VCP_TOOL_PAYLOAD_PREFIX_REGEX = /^\s*<!-- VCP_TOOL_PAYLOAD -->/;

function extractTextFromMessageContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .filter(part => part && part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text)
            .join('\n')
            .trim();
    }
    if (content && typeof content === 'object' && typeof content.text === 'string') {
        return content.text;
    }
    return '';
}

function isSystemNotificationText(text) {
    return SYSTEM_NOTIFICATION_PREFIX_REGEX.test(String(text || ''));
}

function isBetaSystemUserText(text) {
    const normalizedText = String(text || '');
    if (!normalizedText) return false;
    if (isSystemNotificationText(normalizedText)) return false;
    return SYSTEM_USER_PREFIX_REGEX.test(normalizedText);
}

function stripSystemNotificationBlocks(text) {
    if (!text || typeof text !== 'string') return text || '';
    return text.replace(/\[系统通知[:：]?\][\s\S]*?\[系统通知结束\]/g, '').trim();
}

const VCP_META_THINKING_V3_LINE_REGEX = /^\$\$(?:势陷\[∂[^\r\n]+ (?:∧|⋈|⊗_H) ∇[^\r\n]+\]_φ(?:\s*(?:↦|⊢|⇝)\s*思奇\s*σ_∞\([^\r\n]+ ⊖ φ(?:\s*\|\s*ℳ)?\))?|思奇\s*σ_∞\([^\r\n]+ ⊖ φ(?:\s*\|\s*ℳ)?\))(?:\s*∥\s*⊘\((?:r_⊥(?:\s*≫\s*0)?(?:\s*⊕\s*∂_2)?|∂_2)\))?\s*→_\{(?:τ,x|τ↺|τ↗|τ⇄)\}\s*\?(?:\^\{-1\})?\$\$$/;

/**
 * 识别元思考 V3 独立裸奔注入消息：
 * 1) 优先检查非枚举标记 __vcpMetaThinkingV3__；
 * 2) 兜底按纯公式形态匹配，避免中间预处理器浅拷贝/JSON深拷贝导致标记丢失。
 */
function isMetaThinkingV3Message(message) {
    if (!message) return false;
    if (message.__vcpMetaThinkingV3__) return true;
    if (message.role !== 'user') return false;
    const raw = extractTextFromMessageContent(message.content);
    if (!raw || !raw.includes('$$')) return false;
    const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return lines.length > 0 && lines.every(line => VCP_META_THINKING_V3_LINE_REGEX.test(line));
}

function resolveLatestIntentMessage(messages, options = {}) {
    const emptyResult = {
        index: -1,
        message: null,
        rawContent: '',
        sanitizedContent: '',
        source: 'none',
        speakerName: null
    };
    if (!Array.isArray(messages) || messages.length === 0) {
        return emptyResult;
    }

    const sanitizer = typeof options.sanitize === 'function' ? options.sanitize : null;
    const skipBetaSystemUser = options.skipBetaSystemUser !== false;
    const skipEmptySystemPrompt = options.skipEmptySystemPrompt !== false;
    const skipSystemInvitation = options.skipSystemInvitation !== false;
    const skipToolPayload = options.skipToolPayload !== false;
    const vcpIntentContext = options.vcpIntentContext || null;
    const scanEnd = Number.isInteger(options.endIndex)
        ? Math.min(options.endIndex, messages.length - 1)
        : messages.length - 1;
    if (scanEnd < 0) {
        return emptyResult;
    }

    // 存活位置锁定始终针对完整 messages，避免 _refreshRagBlocksIfNeeded 传入 endIndex 时跨界错认
    const survivingBindings = vcpIntentContext
        ? computeSurvivingIntentBindings(vcpIntentContext, messages, { allowStripContextTail: true })
        : null;
    const usedFallbackEntries = survivingBindings ? new Set() : null;

    let fallbackFormulaCandidate = null;

    for (let index = scanEnd; index >= 0; index--) {
        const message = messages[index];

        // 必须先判已认证 plugin_intent 再看 fallbackFormulaCandidate，防止裸公式压过真派工
        if (survivingBindings && message && message.role === 'assistant') {
            const verifiedEntry = matchVerifiedIntent(
                vcpIntentContext,
                index,
                message,
                survivingBindings,
                usedFallbackEntries,
                { allowStripContextTail: true }
            );
            if (verifiedEntry) {
                const rawContent = verifiedEntry.strippedOrigText;
                const sanitizedContent = sanitizer
                    ? sanitizer(rawContent, 'user')
                    : stripSystemNotificationBlocks(rawContent);
                if (sanitizedContent && sanitizedContent.trim()) {
                    return {
                        index,
                        message,
                        rawContent,
                        sanitizedContent: sanitizedContent.trim(),
                        source: 'plugin_intent',
                        speakerName: verifiedEntry.speakerName
                    };
                }
            }
        }

        // 若已在最新轮捕获到无标记纯公式用户发言，遇 assistant 即达轮次边界，不得越轮回退到旧轮用户发言
        if (fallbackFormulaCandidate && message && message.role === 'assistant') {
            return fallbackFormulaCandidate;
        }
        if (!message || message.role !== 'user' || message.__vcpMetaThinkingV3__) continue;

        const rawContent = extractTextFromMessageContent(message.content);
        if (!rawContent || !rawContent.trim()) continue;

        if (skipEmptySystemPrompt && SYSTEM_EMPTY_PROMPT_PREFIX_REGEX.test(rawContent.trim())) {
            continue;
        }

        if (skipSystemInvitation && SYSTEM_INVITATION_PREFIX_REGEX.test(rawContent.trim())) {
            continue;
        }

        if (skipToolPayload && (VCP_TOOL_PAYLOAD_PREFIX_REGEX.test(rawContent.trim()) || isToolResultBatchMessage(message))) {
            continue;
        }

        if (skipBetaSystemUser && isBetaSystemUserText(rawContent)) {
            continue;
        }

        const sanitizedContent = sanitizer
            ? sanitizer(rawContent, 'user')
            : stripSystemNotificationBlocks(rawContent);

        if (!sanitizedContent || !sanitizedContent.trim()) {
            continue;
        }

        const candidate = {
            index,
            message,
            rawContent,
            sanitizedContent: sanitizedContent.trim(),
            source: 'user',
            speakerName: null
        };

        // 无显式 __vcpMetaThinkingV3__ 标记但匹配纯公式形态：
        // 若前方存在其它真实 user 消息，则视为经浅/深拷贝丢失标记的 V3 注入块而跳过；
        // 若全会话仅此一条 user 消息（用户自己直接复制发送纯公式），则回退保留为用户真实发言。
        if (isMetaThinkingV3Message(message)) {
            if (!fallbackFormulaCandidate) {
                fallbackFormulaCandidate = candidate;
            }
            continue;
        }

        return candidate;
    }

    return fallbackFormulaCandidate || emptyResult;
}

function findLastRealUserMessage(messages, options = {}) {
    if (!Array.isArray(messages)) {
        return { index: -1, rawContent: '', sanitizedContent: '' };
    }
    const result = resolveLatestIntentMessage(messages, {
        ...options,
        vcpIntentContext: null
    });
    if (result.index === -1) {
        return { index: -1, rawContent: '', sanitizedContent: '' };
    }
    return {
        index: result.index,
        message: result.message,
        rawContent: result.rawContent,
        sanitizedContent: result.sanitizedContent
    };
}

function throwIfContextAborted(context) {
    if (context?.signal?.aborted) {
        const abortErr = new Error('Message preprocessing aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }
}

async function resolveAllVariables(text, model, role, context, processingStack = new Set()) {
    throwIfContextAborted(context);
    if (text == null) return '';
    let processedText = String(text);

    // 🔒 安全防护：Agent 和 Toolbox 占位符仅在特权角色中展开
    // 特权角色包括：1) 标准 system 消息  2) VCPTavern 注入的以 [系统提示:] / [系统邀请指令:] 开头的 user 消息
    // 防止用户在普通 user/assistant 消息中通过 {{agent:XXX}} 注入来读取 Agent prompt 或触发意外展开
    const isPrivilegedRole = (role === 'system') || (role === 'user' && (processedText.startsWith('[系统提示:]') || processedText.startsWith('[系统邀请指令:]')));

    // 通用正则表达式，匹配所有 {{...}} 格式的占位符
    // CJK Radicals Supplement - Ideographic Description Characters 0x2E80 - 0x2FFF
    // Hiragana - CJK Unified Ideographs 0x3040 - 0x9FFF
    // 跳过标点符号 CJK Symbols and Punctuation 0x3000 - 0x303F
    // 扩展支持 @ 和 #%&^+-_ 符号
    const placeholderRegex = /\{\{([a-zA-Z0-9_:@#%&^+_\-\u2e80-\u2fff\u3040-\u9fff]+)\}\}/g;
    const matches = [...processedText.matchAll(placeholderRegex)];

    // 提取所有潜在的别名（去除 "agent:" / "toolbox:" 前缀）
    const allAliases = new Set(matches.map(match => match[1].replace(/^(agent:|toolbox:)/, '')));

    if (isPrivilegedRole) {
        for (const alias of allAliases) {
            // 关键：使用 agentManager 来判断这是否是一个真正的Agent
            if (agentManager.isAgent(alias)) {
                // 🔒 灵魂级安全：Agent 占位符在整个上下文中只允许展开一个
                // 如果已有其他 Agent 被展开，当前 Agent 占位符静默移除（替换为空串）
                if (context.expandedAgentName !== undefined && context.expandedAgentName !== null) {
                    if (context.expandedAgentName !== alias) {
                        // 已有不同的 Agent 被展开，静默移除当前占位符
                        if (context.DEBUG_MODE) {
                            console.log(`[AgentGuard] Agent '${alias}' 被拒绝展开：上下文中已展开 '${context.expandedAgentName}'，仅允许一个 Agent`);
                        }
                        processedText = processedText.replaceAll(`{{${alias}}}`, '').replaceAll(`{{agent:${alias}}}`, '');
                        continue;
                    }
                    // 同名 Agent 在后续消息中重复出现，也静默移除（首次已展开）
                    processedText = processedText.replaceAll(`{{${alias}}}`, '').replaceAll(`{{agent:${alias}}}`, '');
                    continue;
                }

                if (processingStack.has(alias)) {
                    console.error(`[AgentManager] Circular dependency detected! Stack: [${[...processingStack].join(' -> ')} -> ${alias}]`);
                    const errorMessage = `[Error: Circular agent reference detected for '${alias}']`;
                    processedText = processedText.replaceAll(`{{${alias}}}`, () => errorMessage).replaceAll(`{{agent:${alias}}}`, () => errorMessage);
                    continue;
                }

                const agentContent = await agentManager.getAgentPrompt(alias);

                processingStack.add(alias);
                const resolvedAgentContent = await resolveAllVariables(agentContent, model, role, context, processingStack);
                processingStack.delete(alias);

                // 替换两种可能的Agent占位符格式（使用函数替换防止 $` / $$ 展开）
                processedText = processedText.replaceAll(`{{${alias}}}`, () => resolvedAgentContent);
                processedText = processedText.replaceAll(`{{agent:${alias}}}`, () => resolvedAgentContent);
                // 标记此 Agent 已被展开，后续消息中的任何 Agent 占位符都将被忽略
                context.expandedAgentName = alias;
            }
        }

        // 在所有Agent都被递归展开后，处理 toolbox 占位符
        for (const alias of allAliases) {
            if (toolboxManager.isToolbox(alias)) {
                // 🔒 Toolbox 去重：每种 toolbox 在整个上下文中只展开一次
                // 同名 toolbox 在后续消息中重复出现时静默移除
                if (context.expandedToolboxes && context.expandedToolboxes.has(alias)) {
                    if (context.DEBUG_MODE) {
                        console.log(`[ToolboxGuard] Toolbox '${alias}' 已在之前的消息中展开，跳过重复展开`);
                    }
                    processedText = processedText
                        .replaceAll(`{{${alias}}}`, '')
                        .replaceAll(`{{toolbox:${alias}}}`, '');
                    continue;
                }

                const stackKey = `toolbox:${alias}`;
                if (processingStack.has(stackKey)) {
                    const errorMessage = `[Error: Circular toolbox reference detected for '${alias}']`;
                    processedText = processedText
                        .replaceAll(`{{${alias}}}`, () => errorMessage)
                        .replaceAll(`{{toolbox:${alias}}}`, () => errorMessage);
                    continue;
                }

                throwIfContextAborted(context);
                processingStack.add(stackKey);
                let expandedText;
                try {
                    const foldObj = await toolboxManager.getFoldObject(alias);
                    expandedText = await resolveDynamicFoldProtocol(
                        foldObj,
                        context,
                        `{{${alias}}}`
                    );
                } finally {
                    processingStack.delete(stackKey);
                }

                processedText = replaceFirstAliasPlaceholder(processedText, alias, expandedText, 'toolbox');

                // 标记此 Toolbox 已展开
                if (context.expandedToolboxes) {
                    context.expandedToolboxes.add(alias);
                }
            }
        }
    }

    // 处理剩余的非Agent占位符
    processedText = await replacePriorityVariables(processedText, context, role);
    processedText = await replaceOtherVariables(processedText, model, role, context);

    return processedText;
}

const STATIC_FOLD_MODE_REGEX = /\[\[VCPStaticFold::(Auto|Lite|Full)\]\]/gi;

function extractStaticFoldMode(text) {
    const rawText = String(text || '');
    let mode = 'auto';
    let match;

    while ((match = STATIC_FOLD_MODE_REGEX.exec(rawText)) !== null) {
        mode = String(match[1] || 'Auto').toLowerCase();
    }

    STATIC_FOLD_MODE_REGEX.lastIndex = 0;
    return mode;
}

function removeStaticFoldModePlaceholders(text) {
    STATIC_FOLD_MODE_REGEX.lastIndex = 0;
    return String(text || '').replace(STATIC_FOLD_MODE_REGEX, '').trim();
}

function getNormalizedFoldBlocks(foldObj) {
    if (!foldObj || !Array.isArray(foldObj.fold_blocks)) return [];
    return foldObj.fold_blocks
        .map((block, index) => ({
            ...block,
            _originalIndex: index,
            threshold: Number.isFinite(Number(block?.threshold)) ? Number(block.threshold) : 0
        }))
        .filter(block => block && typeof block.content === 'string');
}

function resolveStaticFoldLite(foldObj) {
    const blocks = getNormalizedFoldBlocks(foldObj);
    if (blocks.length === 0) return '';
    if (foldObj.silent_empty_fallback) return '';

    const sortedBlocks = [...blocks].sort((a, b) => {
        if (a.threshold !== b.threshold) return a.threshold - b.threshold;
        return a._originalIndex - b._originalIndex;
    });

    return sortedBlocks[0]?.content || '';
}

function resolveStaticFoldFull(foldObj) {
    const blocks = getNormalizedFoldBlocks(foldObj);
    if (blocks.length === 0) return '';

    return blocks
        .sort((a, b) => a._originalIndex - b._originalIndex)
        .map(block => block.content)
        .filter(Boolean)
        .join('\n\n---\n\n');
}

function isSkillBridgePlaceholder(placeholderKey) {
    if (typeof placeholderKey !== 'string') return false;
    return placeholderKey === 'VCPSkillBridge'
        || placeholderKey.startsWith('VCPSkillBridge:')
        || placeholderKey.startsWith('VCPSkillBridge：');
}

function buildSkillEntryPointerStub(entry) {
    const content = String(entry?.content || '');
    const nameMatch = content.match(/^-\s*Skill:\s*(.+?)\s*$/m);
    const pathMatch = content.match(/^-\s*路径:\s*(.+?)\s*$/m);
    const lines = [];
    if (nameMatch) lines.push(`- Skill: ${nameMatch[1].trim()}`);
    if (pathMatch) lines.push(`- 路径: ${pathMatch[1].trim()}`);
    const desc = String(entry?.description || '').replace(/^《|》$/g, '').trim();
    if (desc) lines.push(`- 摘要: ${desc}`);
    return lines.join('\n') || content.slice(0, 240);
}

/**
 * SkillBridge 在 JEV 二筛异常/超时不可用时的有界字符预算回退 (#830)：
 * 保底暴露全部跨过初筛候选技能的完整描述与本地 `SKILL.md` 路径指针，剩余字符预算按初筛相似度由高到低贪心装入技能正文。
 */
function buildBoundedSkillFoldFallback(includedEntries, maxBudgetChars = 15000) {
    const totalRawChars = includedEntries.reduce((sum, e) => sum + String(e?.content || '').length, 0);
    if (totalRawChars <= maxBudgetChars) {
        return {
            contents: includedEntries.map(e => e.content).filter(Boolean),
            omittedFullBodyCount: 0
        };
    }

    const stubs = includedEntries.map((entry) => (
        entry.description ? buildSkillEntryPointerStub(entry) : String(entry.content || '')
    ));
    let usedChars = stubs.reduce((sum, s) => sum + s.length + 7, 0);

    const rankedDescIndices = includedEntries
        .map((entry, idx) => ({ idx, sim: Number.isFinite(entry.sim) ? entry.sim : 0, hasDesc: Boolean(entry.description) }))
        .filter(item => item.hasDesc)
        .sort((a, b) => b.sim - a.sim);

    const expandedSet = new Set();
    for (const { idx } of rankedDescIndices) {
        const fullText = String(includedEntries[idx].content || '');
        const delta = fullText.length - stubs[idx].length;
        if (delta <= 0 || usedChars + delta <= maxBudgetChars) {
            usedChars += Math.max(0, delta);
            expandedSet.add(idx);
        }
    }

    let omittedFullBodyCount = 0;
    const contents = includedEntries.map((entry, idx) => {
        if (!entry.description || expandedSet.has(idx)) return entry.content;
        omittedFullBodyCount += 1;
        return stubs[idx];
    }).filter(Boolean);

    if (omittedFullBodyCount > 0) {
        contents.push(`*(注：二次语义精筛暂不可用，已按 ${maxBudgetChars} 字符预算展开高相关技能正文；其余 ${omittedFullBodyCount} 个候选技能已保留完整描述与路径索引，可按需使用 ReadFile 读取对应 SKILL.md。)*`);
    }
    return { contents, omittedFullBodyCount };
}

function appendDynamicFoldHiddenHint(content, hiddenBlocksCount) {
    if (hiddenBlocksCount > 0 && content) {
        return `${content}\n\n*(提示：当前上下文中还隐藏收纳了另外 ${hiddenBlocksCount} 个工具模块分组，您可以通过明确提问或强调相关语境来获得展开。)*`;
    }
    return content;
}

function buildDynamicFoldFallback(foldObj, normalizedBlocks) {
    const nonEmptyBlocks = normalizedBlocks.filter(block => Boolean(block.content));
    if (nonEmptyBlocks.length === 0) {
        return { content: '', hiddenCount: 0 };
    }
    if (foldObj.silent_empty_fallback) {
        return { content: '', hiddenCount: nonEmptyBlocks.length };
    }

    const minThreshold = nonEmptyBlocks.reduce((min, block) => Math.min(min, block.threshold), Infinity);
    if (foldObj.dynamic_fold_strategy === 'toolbox_block_similarity') {
        // 块级策略兜底：按原顺序保留全部最低阈值/常驻块（threshold <= max(0, minThreshold)），
        // 避免同阈值区块被倒序覆盖或漏掉文件开头的 0.0 常驻说明。
        const fallbackCutoff = Math.max(0, minThreshold);
        const fallbackBlocks = nonEmptyBlocks.filter(block => block.threshold <= fallbackCutoff);
        return {
            content: fallbackBlocks.map(block => block.content).join('\n\n---\n\n'),
            hiddenCount: nonEmptyBlocks.length - fallbackBlocks.length
        };
    }

    // 分级单块策略兜底：按阈值升序且同阈值保持原序，优先取首个最低阈值块。
    const sortedAsc = [...nonEmptyBlocks].sort((a, b) => {
        if (a.threshold !== b.threshold) return a.threshold - b.threshold;
        return a._originalIndex - b._originalIndex;
    });
    return {
        content: sortedAsc[0]?.content || '',
        hiddenCount: 0
    };
}

// 🌟 新增：动态折叠协议处理器
async function resolveDynamicFoldProtocol(foldObj, context, placeholderKey) {
    if (!foldObj || !foldObj.vcp_dynamic_fold || !Array.isArray(foldObj.fold_blocks) || foldObj.fold_blocks.length === 0) {
        return `[无效的动态折叠数据结构: ${placeholderKey}]`;
    }

    const blocks = getNormalizedFoldBlocks(foldObj);
    const blocksByThreshold = [...blocks].sort((a, b) => {
        if (b.threshold !== a.threshold) return b.threshold - a.threshold;
        return a._originalIndex - b._originalIndex;
    });
    const fallback = buildDynamicFoldFallback(foldObj, blocks);

    try {
        const ragPlugin = context?.pluginManager?.messagePreprocessors?.get('RAGDiaryPlugin');
        if (!ragPlugin || typeof ragPlugin.getSingleEmbeddingCached !== 'function') {
            if (context?.DEBUG_MODE) console.log(`[DynamicFold] RAGDiaryPlugin 不可用，返回基础内容 (${placeholderKey})`);
            return appendDynamicFoldHiddenHint(fallback.content, fallback.hiddenCount);
        }

        const contextMessages = context.messages || [];
        const lastUserMessage = resolveLatestIntentMessage(contextMessages, {
            vcpIntentContext: context.vcpIntentContext || null,
            sanitize: typeof ragPlugin.sanitizeForEmbedding === 'function'
                ? ragPlugin.sanitizeForEmbedding.bind(ragPlugin)
                : null
        });
        // 仅排除意图自身下标（不改成 < index），保住 Flowlock 与 AA 委托的 30% AI 进展向量
        const lastAiMessageIndex = contextMessages.findLastIndex(
            (m, idx) => m.role === 'assistant' && idx !== lastUserMessage.index
        );

        let userContent = lastUserMessage.sanitizedContent || '';
        let aiContent = null;

        if (lastAiMessageIndex > -1) {
            const m = contextMessages[lastAiMessageIndex];
            aiContent = extractTextFromMessageContent(m.content);
        }

        if (!userContent) {
            if (context.DEBUG_MODE) console.log(`[DynamicFold] 未找到 User 文本消息，返回基础内容 (${placeholderKey})`);
            return appendDynamicFoldHiddenHint(fallback.content, fallback.hiddenCount);
        }

        if (typeof ragPlugin.sanitizeForEmbedding === 'function') {
            if (aiContent) {
                const originalAiContent = aiContent;
                aiContent = ragPlugin.sanitizeForEmbedding(aiContent, 'assistant');
                if (context.DEBUG_MODE && originalAiContent.length !== aiContent.length) {
                    console.log('[DynamicFold] AI content was sanitized via unified sanitizer.');
                }
            }
        } else {
            if (typeof ragPlugin._stripSystemNotification === 'function') {
                if (userContent) {
                    userContent = ragPlugin._stripSystemNotification(userContent);
                    userContent = ragPlugin._stripHtml(userContent);
                    userContent = ragPlugin._stripEmoji(userContent);
                    userContent = ragPlugin._stripToolMarkers(userContent);
                }
            }
            if (aiContent && typeof ragPlugin._stripHtml === 'function') {
                aiContent = ragPlugin._stripHtml(aiContent);
                aiContent = ragPlugin._stripEmoji(aiContent);
                aiContent = ragPlugin._stripToolMarkers(aiContent);
            }
        }

        const config = ragPlugin.ragParams?.RAGDiaryPlugin || {};
        const mainWeights = config.mainSearchWeights || [0.7, 0.3];
        const fuzzyConfig = ragPlugin.ragParams?.ContextFoldingV2?.fuzzyEmbedding || {};
        const fuzzyOptions = {
            threshold: Number.isFinite(Number(fuzzyConfig.threshold)) ? Number(fuzzyConfig.threshold) : 0.985,
            minLength: Number.isFinite(Number(fuzzyConfig.minLength)) ? Number(fuzzyConfig.minLength) : 80,
            maxScan: Number.isFinite(Number(fuzzyConfig.maxScan)) ? Number(fuzzyConfig.maxScan) : 200,
            maxLengthDiffRatio: Number.isFinite(Number(fuzzyConfig.maxLengthDiffRatio)) ? Number(fuzzyConfig.maxLengthDiffRatio) : 0.02,
            maxLengthDiffAbs: Number.isFinite(Number(fuzzyConfig.maxLengthDiffAbs)) ? Number(fuzzyConfig.maxLengthDiffAbs) : 80
        };

        // DynamicFold 专用向量获取：精确缓存 → 高阈值 fuzzy 缓存 → Embedding API。
        // 这里常在 RAGDiaryPlugin 主链路之后运行，AI 文本可能只有极小差异；
        // 先 fuzzy 复用可避免动态折叠再次向量化同一段 AI 输出。
        const getDynamicFoldEmbedding = async (sanitized, contextRole) => {
            const text = projectContextEmbeddingInput(sanitized, contextRole);
            if (!text) return null;

            if (typeof ragPlugin._getEmbeddingFromCacheOnly === 'function') {
                const exact = ragPlugin._getEmbeddingFromCacheOnly(text);
                if (exact) return exact;
            }

            if (typeof ragPlugin._findFuzzyEmbeddingFromCache === 'function') {
                const fuzzy = ragPlugin._findFuzzyEmbeddingFromCache(text, fuzzyOptions);

                if (fuzzy && fuzzy.vector) {
                    if (context.DEBUG_MODE) {
                        console.log(
                            `[DynamicFold] Fuzzy embedding cache hit (${contextRole}): ` +
                            `sim=${fuzzy.similarity.toFixed(4)}, len=${text.length}/${fuzzy.length}`
                        );
                    }
                    return fuzzy.vector;
                }
            }

            throwIfContextAborted(context);
            return await ragPlugin.getSingleEmbeddingCached(text, { signal: context?.signal });
        };

        const [uVec, aVec] = await Promise.all([
            getDynamicFoldEmbedding(userContent, 'user'),
            getDynamicFoldEmbedding(aiContent, 'assistant')
        ]);

        const userVector = ragPlugin._getWeightedAverageVector([uVec, aVec], mainWeights);
        if (!userVector) {
            if (context.DEBUG_MODE) console.log(`[DynamicFold] 获取用户上下文向量失败，返回基础内容 (${placeholderKey})`);
            return appendDynamicFoldHiddenHint(fallback.content, fallback.hiddenCount);
        }

        const vectorCache = new Map();
        const getDescriptionVector = async (descriptionText) => {
            const key = String(descriptionText || '').trim();
            if (!key) return null;
            if (vectorCache.has(key)) return vectorCache.get(key);

            let descVector = null;
            throwIfContextAborted(context);
            if (ragPlugin.vectorDBManager && typeof ragPlugin.vectorDBManager.getPluginDescriptionVector === 'function') {
                descVector = await ragPlugin.vectorDBManager.getPluginDescriptionVector(
                    key,
                    descText => ragPlugin.getSingleEmbeddingCached(descText, { signal: context?.signal })
                );
            } else {
                descVector = await ragPlugin.getSingleEmbeddingCached(key, { signal: context?.signal });
            }
            vectorCache.set(key, descVector);
            return descVector;
        };

        const cosineSimilarity = (vectorA, vectorB) => {
            if (!vectorA || !vectorB) return 0;
            let dotProduct = 0;
            let normA = 0;
            let normB = 0;
            const len = Math.min(vectorA.length, vectorB.length);
            for (let i = 0; i < len; i++) {
                dotProduct += vectorA[i] * vectorB[i];
                normA += vectorA[i] * vectorA[i];
                normB += vectorB[i] * vectorB[i];
            }
            return (normA === 0 || normB === 0)
                ? 0
                : dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
        };

        const toolboxBlockStrategy = foldObj.dynamic_fold_strategy === 'toolbox_block_similarity';

        let pluginSimilarity = null;
        const getPluginSimilarity = async () => {
            if (pluginSimilarity != null) return pluginSimilarity;
            const descText = foldObj.plugin_description || placeholderKey;
            const descVector = await getDescriptionVector(descText);
            if (!descVector) {
                if (context.DEBUG_MODE) console.log(`[DynamicFold] 获取插件描述向量失败，返回基础内容 (${placeholderKey})`);
                pluginSimilarity = 0;
                return pluginSimilarity;
            }
            pluginSimilarity = cosineSimilarity(descVector, userVector);
            if (context.DEBUG_MODE) {
                console.log(`[DynamicFold] ${placeholderKey} 上下文相似度: ${pluginSimilarity.toFixed(3)} (目标区块数: ${blocks.length})`);
            }
            return pluginSimilarity;
        };

        if (!toolboxBlockStrategy) {
            const sim = await getPluginSimilarity();
            for (const block of blocksByThreshold) {
                const threshold = Number.isFinite(Number(block.threshold)) ? Number(block.threshold) : 0;
                if (sim >= threshold) {
                    if (context.DEBUG_MODE) console.log(`[DynamicFold] ${placeholderKey} 命中阈值 >= ${threshold}，展开相关内容。`);
                    return block.content;
                }
            }
            return fallback.content;
        }

        const getThreshold = (block) => Number.isFinite(Number(block.threshold)) ? Number(block.threshold) : 0;
        const includedEntries = []; // 保持展开顺序：{ content, description }，description 为空串表示 legacy 区块
        let hiddenBlocksCount = 0;

        const legacyBlocks = blocks.filter(block => !(typeof block.description === 'string' && block.description.trim()));
        let activeLegacyBlocks = new Set();
        if (legacyBlocks.length > 0) {
            const legacySim = await getPluginSimilarity();
            const matchedLegacyBlocks = legacyBlocks.filter(block => legacySim >= getThreshold(block));
            if (matchedLegacyBlocks.length > 0) {
                activeLegacyBlocks = new Set(matchedLegacyBlocks);
            } else {
                const minLegacyThreshold = legacyBlocks.reduce((min, block) => Math.min(min, getThreshold(block)), Infinity);
                activeLegacyBlocks = new Set(legacyBlocks.filter(block => getThreshold(block) <= minLegacyThreshold));
            }
        }

        for (const block of blocks) {
            const threshold = getThreshold(block);
            const description = typeof block.description === 'string' ? block.description.trim() : '';
            const content = block.content;

            if (!description) {
                if (activeLegacyBlocks.has(block)) {
                    includedEntries.push({ content, description: '', sim: Infinity });
                } else {
                    hiddenBlocksCount += 1;
                }
                continue;
            }

            const descVector = await getDescriptionVector(description);
            const sim = cosineSimilarity(descVector, userVector);
            if (context.DEBUG_MODE) {
                console.log(`[DynamicFold] ${placeholderKey} 区块描述相似度: ${sim.toFixed(3)} / 阈值 ${threshold.toFixed(3)} / 描述 ${description}`);
            }

            if (sim >= threshold) {
                includedEntries.push({ content, description, sim });
            } else {
                hiddenBlocksCount += 1;
            }
        }

        // --- Jev 级联第二阶段 ---
        // embedding 阈值只负责"别漏"，Jev 负责"别滥"：仅从已展开的候选里移除，绝不新增。
        // 任何失败（未配置/超时/网络/响应异常）都原样保留 embedding 的结果。
        // 注意：此处必须自行兜住异常，否则会冒泡到外层 catch 把整个折叠退化成 fallbackBlock。
        const droppedEntryIndices = new Set();
        let jevDegradedUnexpectedly = false;
        const descEntries = includedEntries
            .map((entry, index) => ({ entry, index }))
            .filter(item => item.entry.description);

        if (descEntries.length > 0 && jevFoldFilter.isEnabled()) {
            // 把本轮之前的对话（时间升序）一并交给 Jev：像“第二个改成红色”这种指涉型消息
            // 单看没有信息量，会整体压低概率并错砍区块。取多少条、每条截多长由模块配置决定，
            // 这里只多备一点余量（12 条）供其裁剪；embedding 那侧本来就用 user+AI 混合向量。
            const recentMessages = [];
            for (let i = lastUserMessage.index - 1; i >= 0 && recentMessages.length < 12; i--) {
                const m = contextMessages[i];
                if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
                const text = extractTextFromMessageContent(m.content);
                if (!text || !text.trim()) continue;
                recentMessages.unshift({ role: m.role, text: text.trim() });
            }
            const skillGateEnv = isSkillBridgePlaceholder(placeholderKey) && process.env.JevFoldSkillGate !== undefined
                ? Number(process.env.JevFoldSkillGate)
                : undefined;
            const foldGateOverride = Number.isFinite(foldObj?.jev_gate)
                ? Number(foldObj.jev_gate)
                : (Number.isFinite(skillGateEnv) ? skillGateEnv : undefined);
            try {
                const decision = await jevFoldFilter.filterCandidates({
                    userContent,
                    recentMessages,
                    candidates: descEntries.map(item => ({
                        description: item.entry.description,
                        content: item.entry.content
                    })),
                    ...(Number.isFinite(foldGateOverride) ? { gate: foldGateOverride } : {}),
                    signal: context?.signal,
                    debug: Boolean(context.DEBUG_MODE),
                    placeholderKey
                });

                if (decision.applied && Array.isArray(decision.droppedIndices) && decision.droppedIndices.length > 0) {
                    for (const droppedInCandidates of decision.droppedIndices) {
                        const mapped = descEntries[droppedInCandidates];
                        if (mapped) droppedEntryIndices.add(mapped.index);
                    }
                    if (context.DEBUG_MODE) {
                        console.log(
                            `[DynamicFold] ${placeholderKey} Jev 二次过滤(${decision.reason})：` +
                            `候选 ${descEntries.length} → 折叠 ${droppedEntryIndices.size} / ` +
                            `intent=${typeof decision.intent === 'number' ? decision.intent.toFixed(3) : '?'}` +
                            `${decision.cached ? ' / 复用本轮缓存' : ''}`
                        );
                    }
                } else if (!decision.applied) {
                    const reasonStr = String(decision.reason || '');
                    if (/^(?:jev_error:|jev_client_unavailable|jev_signal_circuit_open)/.test(reasonStr)) {
                        jevDegradedUnexpectedly = true;
                    }
                    if (context.DEBUG_MODE) {
                        console.log(`[DynamicFold] ${placeholderKey} Jev 二次过滤未生效: ${decision.reason}`);
                    }
                }
            } catch (e) {
                if (e?.name === 'AbortError' || context?.signal?.aborted) {
                    throwIfContextAborted(context);
                    throw e;
                }
                droppedEntryIndices.clear();
                jevDegradedUnexpectedly = true;
                if (context.DEBUG_MODE) {
                    console.log(`[DynamicFold] ${placeholderKey} Jev 二次过滤异常，保留 embedding 结果: ${e && e.message}`);
                }
            }
        }

        let keptContents;
        if (jevDegradedUnexpectedly && (isSkillBridgePlaceholder(placeholderKey) || Number.isFinite(foldObj?.fallback_char_budget))) {
            const configuredBudget = Number(foldObj?.fallback_char_budget)
                || Number(process.env.SKILLBRIDGE_FALLBACK_MAX_CHARS)
                || 15000;
            const bounded = buildBoundedSkillFoldFallback(includedEntries, Math.max(1000, configuredBudget));
            keptContents = bounded.contents;
        } else {
            keptContents = includedEntries
                .filter((entry, index) => !droppedEntryIndices.has(index))
                .map(entry => entry.content);
            hiddenBlocksCount += droppedEntryIndices.size;
        }

        let combinedContent = keptContents.filter(Boolean).join('\n\n---\n\n');
        if (!combinedContent) {
            combinedContent = fallback.content;
            hiddenBlocksCount = fallback.hiddenCount;
        }

        return appendDynamicFoldHiddenHint(combinedContent, hiddenBlocksCount);
    } catch (e) {
        if (e?.name === 'AbortError' || context?.signal?.aborted) {
            throwIfContextAborted(context);
            throw e;
        }
        console.error(`[DynamicFold] 处理动态折叠时发生异常 (${placeholderKey}):`, e.message);
        return appendDynamicFoldHiddenHint(fallback.content, fallback.hiddenCount);
    }
}

function applySingleDetectorRule(text, rule) {
    if (typeof rule?.detector !== 'string' || rule.detector.length === 0 || typeof rule?.output !== 'string') {
        return text;
    }

    // 支持 /pattern/flags 正则表达式语法
    const regexMatch = rule.detector.match(/^\/(.+)\/([dgimsuvy]*)$/s);
    if (regexMatch) {
        try {
            const regex = new RegExp(regexMatch[1], regexMatch[2]);
            return text.replace(regex, rule.output);
        } catch (e) {
            console.warn(`[Detector] 无效的正则表达式: ${rule.detector}，回退为普通字符串替换`);
        }
    }

    return text.replaceAll(rule.detector, () => rule.output);
}
function applyDetectorRules(text, role, context = {}) {
    const { detectors = [], superDetectors = [] } = context;
    if (text == null) return '';

    let processedText = String(text);

    if (role === 'system') {
        for (const rule of detectors) {
            processedText = applySingleDetectorRule(processedText, rule);
        }
    }

    for (const rule of superDetectors) {
        processedText = applySingleDetectorRule(processedText, rule);
    }

    return processedText;
}

function applyDetectorsToMessages(messages, context = {}) {
    if (!Array.isArray(messages)) {
        return messages;
    }

    const hasSuperDetectors = Array.isArray(context.superDetectors) && context.superDetectors.length > 0;
    const intentCtx = hasSuperDetectors ? (context.vcpIntentContext || null) : null;
    const survivingBindings = intentCtx
        ? computeSurvivingIntentBindings(intentCtx, messages, { allowStripContextTail: true })
        : null;
    const usedFallbackEntries = survivingBindings ? new Set() : null;

    return messages.map((message, msgIndex) => {
        const newMessage = JSON.parse(JSON.stringify(message));
        if (message && message.__vcpMetaThinkingV3__) {
            Object.defineProperty(newMessage, '__vcpMetaThinkingV3__', {
                value: true,
                enumerable: false,
                configurable: true
            });
        }

        if (typeof newMessage.content === 'string') {
            newMessage.content = applyDetectorRules(newMessage.content, newMessage.role, context);
        } else if (Array.isArray(newMessage.content)) {
            newMessage.content = newMessage.content.map((part) => {
                if (part && part.type === 'text' && typeof part.text === 'string') {
                    return {
                        ...part,
                        text: applyDetectorRules(part.text, newMessage.role, context)
                    };
                }
                return part;
            });
        }

        if (intentCtx && message && message.role === 'assistant') {
            recordPostReplaceIntentHash(
                intentCtx,
                msgIndex,
                message,
                newMessage,
                survivingBindings,
                usedFallbackEntries,
                { allowStripContextTail: true }
            );
        }

        return newMessage;
    });
}

const SKILL_BRIDGE_PLACEHOLDER_KEY = 'VCPSkillBridge';
const SKILL_BRIDGE_PARAM_REGEX = /\{\{VCPSkillBridge(?::|：)([^}]+)\}\}/g;

function extractSkillNameFromFoldBlock(block) {
    if (!block || typeof block.content !== 'string') return null;
    const match = block.content.match(/^-\s*Skill:\s*(.+?)\s*$/m);
    return match ? match[1].trim() : null;
}

function parseSkillBridgeTargetNames(rawSpec) {
    if (typeof rawSpec !== 'string') return [];
    const seen = new Set();
    const names = [];
    for (const part of rawSpec.split(/[,，]/)) {
        const trimmed = part.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        names.push(trimmed);
    }
    return names;
}

async function resolveFoldedStaticValue(valueToInject, staticFoldMode, context, placeholderLabel) {
    if (typeof valueToInject !== 'object' || valueToInject === null || !valueToInject.vcp_dynamic_fold) {
        return valueToInject;
    }
    if (staticFoldMode === 'lite') {
        if (context.DEBUG_MODE) console.log(`[StaticFold] ${placeholderLabel} 使用 Lite 模式，跳过语义向量判定。`);
        return resolveStaticFoldLite(valueToInject);
    }
    if (staticFoldMode === 'full') {
        if (context.DEBUG_MODE) console.log(`[StaticFold] ${placeholderLabel} 使用 Full 模式，跳过语义向量判定。`);
        return resolveStaticFoldFull(valueToInject);
    }
    return resolveDynamicFoldProtocol(valueToInject, context, placeholderLabel);
}

async function injectStaticPluginPlaceholders(text, context = {}) {
    const { pluginManager, DEBUG_MODE } = context;
    if (text == null) return '';

    let processedText = String(text);
    const staticFoldMode = extractStaticFoldMode(processedText);
    processedText = removeStaticFoldModePlaceholders(processedText);

    if (!pluginManager || typeof pluginManager.getAllPlaceholderValues !== 'function') {
        return processedText;
    }

    const staticPlaceholderValues = pluginManager.getAllPlaceholderValues();
    if (!staticPlaceholderValues || staticPlaceholderValues.size === 0) {
        return processedText;
    }

    const localExpandedSkillNames = new Set();
    const isSkillAlreadyExpanded = (skillName) => (
        localExpandedSkillNames.has(skillName) ||
        Boolean(context.expandedStaticPlaceholders && (
            context.expandedStaticPlaceholders.has(SKILL_BRIDGE_PLACEHOLDER_KEY) ||
            context.expandedStaticPlaceholders.has(`${SKILL_BRIDGE_PLACEHOLDER_KEY}:${skillName}`)
        ))
    );
    const markSkillExpanded = (skillName) => {
        localExpandedSkillNames.add(skillName);
        if (context.expandedStaticPlaceholders) {
            context.expandedStaticPlaceholders.add(`${SKILL_BRIDGE_PLACEHOLDER_KEY}:${skillName}`);
        }
    };

    for (const [placeholder, entry] of staticPlaceholderValues.entries()) {
        const fullPlaceholder = `{{${placeholder}}}`;
        const hasFullPlaceholder = processedText.includes(fullPlaceholder);
        const skillParamMatches = placeholder === SKILL_BRIDGE_PLACEHOLDER_KEY
            ? [...processedText.matchAll(SKILL_BRIDGE_PARAM_REGEX)]
            : [];

        // 只处理当前文本实际包含的占位符，避免无效的动态折叠计算。
        if (!hasFullPlaceholder && skillParamMatches.length === 0) {
            continue;
        }

        let rawValue = entry;
        if (typeof entry === 'object' && entry !== null && entry.hasOwnProperty('value')) {
            rawValue = entry.value;
        }

        if (hasFullPlaceholder) {
            // 🔒 静态占位符去重：跨消息只展开一次
            if (context.expandedStaticPlaceholders && context.expandedStaticPlaceholders.has(placeholder)) {
                if (DEBUG_MODE) {
                    console.log(`[StaticFold] 静态占位符 ${fullPlaceholder} 已在之前消息中展开，跳过重复展开`);
                }
                processedText = processedText.replaceAll(fullPlaceholder, '');
            } else {
                let targetValue = rawValue;
                if (
                    placeholder === SKILL_BRIDGE_PLACEHOLDER_KEY &&
                    typeof rawValue === 'object' && rawValue !== null &&
                    rawValue.vcp_dynamic_fold && Array.isArray(rawValue.fold_blocks)
                ) {
                    const filteredBlocks = rawValue.fold_blocks.filter((block) => {
                        const skillName = extractSkillNameFromFoldBlock(block);
                        return !skillName || !isSkillAlreadyExpanded(skillName);
                    });
                    if (filteredBlocks.length !== rawValue.fold_blocks.length) {
                        targetValue = { ...rawValue, fold_blocks: filteredBlocks };
                    }
                }

                const valueToInject = await resolveFoldedStaticValue(targetValue, staticFoldMode, context, placeholder);
                const replacement = valueToInject || `[${placeholder} 信息不可用]`;
                processedText = replaceFirstPlaceholder(processedText, fullPlaceholder,
                    context.renderStaticValue ? context.renderStaticValue(replacement) : replacement);

                if (context.expandedStaticPlaceholders) {
                    context.expandedStaticPlaceholders.add(placeholder);
                }
                if (placeholder === SKILL_BRIDGE_PLACEHOLDER_KEY) {
                    localExpandedSkillNames.add('*');
                }
            }
        }

        if (skillParamMatches.length > 0) {
            const canFilterFoldBlocks = (
                typeof rawValue === 'object' && rawValue !== null &&
                rawValue.vcp_dynamic_fold && Array.isArray(rawValue.fold_blocks)
            );
            const skillBlockMap = new Map();
            if (canFilterFoldBlocks) {
                for (const block of rawValue.fold_blocks) {
                    const skillName = extractSkillNameFromFoldBlock(block);
                    if (skillName && !skillBlockMap.has(skillName)) {
                        skillBlockMap.set(skillName, block);
                    }
                }
            }

            for (const match of skillParamMatches) {
                const rawPlaceholder = match[0];
                if (!processedText.includes(rawPlaceholder)) {
                    continue;
                }

                if (localExpandedSkillNames.has('*') || (context.expandedStaticPlaceholders && context.expandedStaticPlaceholders.has(SKILL_BRIDGE_PLACEHOLDER_KEY))) {
                    if (DEBUG_MODE) {
                        console.log(`[StaticFold] 全量 {{VCPSkillBridge}} 已展开，跳过带参占位符 ${rawPlaceholder}`);
                    }
                    processedText = replaceFirstPlaceholder(processedText, rawPlaceholder, '');
                    continue;
                }

                if (!canFilterFoldBlocks) {
                    console.warn(`[SkillBridge] 无法按名过滤非折叠结构，忽略占位符 ${rawPlaceholder}`);
                    processedText = replaceFirstPlaceholder(processedText, rawPlaceholder, '');
                    continue;
                }

                const requestedNames = parseSkillBridgeTargetNames(match[1]);
                const matchedBlocks = [];
                const missingNames = [];
                const expandedNow = [];

                for (const name of requestedNames) {
                    if (isSkillAlreadyExpanded(name)) {
                        continue;
                    }
                    const block = skillBlockMap.get(name);
                    if (block) {
                        matchedBlocks.push(block);
                        expandedNow.push(name);
                    } else {
                        missingNames.push(name);
                    }
                }

                if (missingNames.length > 0) {
                    console.warn(`[SkillBridge] 未找到指定的 Skill: ${missingNames.join(', ')}`);
                }

                let replacement = '';
                if (matchedBlocks.length > 0) {
                    const filteredFoldObj = {
                        ...rawValue,
                        fold_blocks: matchedBlocks,
                        silent_empty_fallback: true
                    };
                    const resolved = await resolveFoldedStaticValue(
                        filteredFoldObj,
                        staticFoldMode,
                        context,
                        `${SKILL_BRIDGE_PLACEHOLDER_KEY}:${expandedNow.join(',')}`
                    );
                    replacement = resolved == null ? '' : String(resolved);
                    for (const name of expandedNow) {
                        markSkillExpanded(name);
                    }
                }

                const rendered = replacement && context.renderStaticValue
                    ? context.renderStaticValue(replacement)
                    : replacement;
                processedText = replaceFirstPlaceholder(processedText, rawPlaceholder, rendered);
            }
        }
    }

    return processedText;
}

async function injectStaticPluginPlaceholdersInMessages(messages, context = {}) {
    if (!Array.isArray(messages)) return messages;

    for (const message of messages) {
        if (!message || message.role !== 'system') continue;

        if (typeof message.content === 'string') {
            message.content = await injectStaticPluginPlaceholders(message.content, {
                ...context,
                messages
            });
        } else if (Array.isArray(message.content)) {
            for (const part of message.content) {
                if (part && part.type === 'text' && typeof part.text === 'string') {
                    part.text = await injectStaticPluginPlaceholders(part.text, {
                        ...context,
                        messages
                    });
                }
            }
        }
    }

    return messages;
}

async function replaceOtherVariables(text, model, role, context) {
    const { pluginManager, cachedEmojiLists, DEBUG_MODE } = context;
    if (text == null) return '';
    let processedText = String(text);

    // SarModel 高级预设注入，对 system 角色或 VCPTavern 注入的 user 角色生效
    const systemMarkers = ['[系统提示:]', '[系统邀请指令:]', '[系统通知:]', '[系统通知]'];
    const isSystemLike = role === 'system' || (role === 'user' && systemMarkers.some(marker => processedText.startsWith(marker)));

    if (isSystemLike) {
        // 查找所有独特的 SarPrompt 占位符，例如 {{SarPrompt1}}, {{SarPrompt2}}
        const sarPlaceholderRegex = /\{\{(SarPrompt\d+)\}\}/g;
        const matches = [...processedText.matchAll(sarPlaceholderRegex)];
        const uniquePlaceholders = [...new Set(matches.map(match => match[0]))];

        for (const placeholder of uniquePlaceholders) {
            // 从 {{SarPrompt4}} 中提取 SarPrompt4
            const promptKey = placeholder.substring(2, placeholder.length - 2);

            // 从 sarPromptManager 中查找匹配的 promptKey
            const prompts = sarPromptManager.getAllPrompts();
            const group = prompts.find(g => g.promptKey === promptKey);
            let replacementText = ''; // 默认替换为空字符串

            if (group && group.models && group.content) {
                const modelList = group.models.map(m => m.trim().toLowerCase());
                const matchMode = group.matchMode || 'exact';
                // 检查当前模型是否匹配（支持正向和排除模式）
                if (model && sarPromptManager.isModelMatch(modelList, model.toLowerCase(), matchMode)) {
                    let promptValue = group.content;
                    // 模型匹配，准备注入的文本
                    if (typeof promptValue === 'string' && promptValue.toLowerCase().endsWith('.txt')) {
                        const fileContent = await tvsManager.getContent(promptValue);
                        if (fileContent.startsWith('[变量文件') || fileContent.startsWith('[处理变量文件')) {
                            promptValue = fileContent;
                        } else {
                            // 递归解析文件内容中的变量
                            promptValue = await replaceOtherVariables(fileContent, model, role, context);
                        }
                    }
                    replacementText = promptValue;
                }
            }

            // 对当前文本中所有匹配的占位符进行替换（使用函数替换防止 $` / $$ 展开）
            const placeholderRegExp = new RegExp(placeholder.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'), 'g');
            processedText = processedText.replace(placeholderRegExp, () => replacementText);
        }
        // === {{SarPromptAll}} 批量模型匹配注入 ===
        if (processedText.includes('{{SarPromptAll}}')) {
            const allPrompts = sarPromptManager.getAllPrompts();
            const matchedContents = [];

            for (const group of allPrompts) {
                if (!group.models || !group.content) continue;
                const modelList = group.models.map(m => m.trim().toLowerCase());
                const matchMode = group.matchMode || 'exact';

                if (model && sarPromptManager.isModelMatch(modelList, model.toLowerCase(), matchMode)) {
                    let promptValue = group.content;
                    // .txt 文件引用支持（复用现有模式）
                    if (typeof promptValue === 'string' && promptValue.toLowerCase().endsWith('.txt')) {
                        const fileContent = await tvsManager.getContent(promptValue);
                        if (fileContent.startsWith('[变量文件') || fileContent.startsWith('[处理变量文件')) {
                            promptValue = fileContent;
                        } else {
                            promptValue = await replaceOtherVariables(fileContent, model, role, context);
                        }
                    }
                    matchedContents.push(promptValue);
                }
            }

            const sarAllText = matchedContents.join('\n');
            processedText = processedText.replace(/\{\{SarPromptAll\}\}/g, () => sarAllText);
        }
    }

    if (role === 'system') {
        for (const envKey in process.env) {
            if (envKey.startsWith('Tar') || envKey.startsWith('Var')) {
                if (context.allowVariable && !context.allowVariable(envKey)) continue;
                const placeholder = `{{${envKey}}}`;
                if (processedText.includes(placeholder)) {
                    const value = process.env[envKey];
                    if (value && typeof value === 'string' && value.toLowerCase().endsWith('.txt')) {
                        const fileContent = await tvsManager.getContent(value);
                        // 检查内容是否表示错误
                        if (fileContent.startsWith('[变量文件') || fileContent.startsWith('[处理变量文件')) {
                            processedText = processedText.replaceAll(placeholder, () => fileContent);
                        } else {
                            const resolvedContent = await replaceOtherVariables(fileContent, model, role, context);
                            processedText = processedText.replaceAll(placeholder, () => resolvedContent);
                        }
                    } else {
                        const fallbackVal = value || `[未配置 ${envKey}]`;
                        processedText = processedText.replaceAll(placeholder, () => fallbackVal);
                    }
                }
            }
        }

        // 检查是否存在 config.env.example 已定义但当前环境未配置的 Var*/Tar* 占位符，给出一次性告警（#497）
        const unresolvedMatches = processedText.match(/\{\{((?:Var|Tar)[A-Za-z0-9_]+)\}\}/g);
        if (unresolvedMatches) {
            const knownExampleKeys = getKnownExampleVarTarKeys();
            for (const rawToken of unresolvedMatches) {
                const keyName = rawToken.slice(2, -2);
                if (knownExampleKeys.has(keyName) && !warnedMissingVarTarKeys.has(keyName)) {
                    warnedMissingVarTarKeys.add(keyName);
                    console.warn(`[messageProcessor] Warning: Placeholder {{${keyName}}} was not expanded because "${keyName}" is missing from config.env (defined in config.env.example).`);
                }
            }
        }

        if (!context.promptOnly && processedText.includes('{{VCPDistributedServerList}}')) {
            if (context.expandedGlobalPlaceholders && context.expandedGlobalPlaceholders.has('VCPDistributedServerList')) {
                processedText = processedText.replaceAll('{{VCPDistributedServerList}}', '');
            } else {
                let distributedServerListText = '[VCPDistributedServerList information unavailable]';
                try {
                    const formatter = context.webSocketServer?.formatDistributedServerListForPrompt;
                    if (typeof formatter === 'function') {
                        distributedServerListText = formatter();
                    }
                } catch (error) {
                    console.error('[replaceOtherVariables] Error processing {{VCPDistributedServerList}}:', error);
                }
                processedText = replaceFirstPlaceholder(processedText, '{{VCPDistributedServerList}}', distributedServerListText);
                if (context.expandedGlobalPlaceholders) {
                    context.expandedGlobalPlaceholders.add('VCPDistributedServerList');
                }
            }
        }

        const now = new Date();
        if (DEBUG_MODE) {
            console.log(`[TimeVar] Raw Date: ${now.toISOString()}`);
            console.log(`[TimeVar] Default Timezone (for internal use): ${DEFAULT_TIMEZONE}`);
            console.log(`[TimeVar] Report Timezone (for AI prompt): ${REPORT_TIMEZONE}`);
        }
        // 使用 REPORT_TIMEZONE 替换时间占位符；REPORT_TIMEZONE 未配置时回退 DEFAULT_TIMEZONE
        const date = now.toLocaleDateString('zh-CN', { timeZone: REPORT_TIMEZONE });
        processedText = processedText.replace(/\{\{Date\}\}/g, date);
        const time = now.toLocaleTimeString('zh-CN', { timeZone: REPORT_TIMEZONE });
        processedText = processedText.replace(/\{\{Time\}\}/g, time);
        const today = now.toLocaleDateString('zh-CN', { weekday: 'long', timeZone: REPORT_TIMEZONE });
        processedText = processedText.replace(/\{\{Today\}\}/g, today);

        // 农历/节气也必须按同一报告时区取年月日，不能使用服务器宿主机本地时区
        const dateParts = new Intl.DateTimeFormat('zh-CN', {
            timeZone: REPORT_TIMEZONE,
            year: 'numeric',
            month: 'numeric',
            day: 'numeric'
        }).formatToParts(now);
        const year = Number(dateParts.find(part => part.type === 'year')?.value);
        const month = Number(dateParts.find(part => part.type === 'month')?.value);
        const day = Number(dateParts.find(part => part.type === 'day')?.value);
        const lunarDate = lunarCalendar.getLunar(year, month, day);
        let yearName = lunarDate.lunarYear.replace('年', '');
        let festivalInfo = `${yearName}${lunarDate.zodiac}年${lunarDate.dateStr}`;
        if (lunarDate.solarTerm) festivalInfo += ` ${lunarDate.solarTerm}`;
        processedText = processedText.replace(/\{\{Festival\}\}/g, festivalInfo);

        // 默认保持历史行为；主请求管线可通过 deferStaticPluginPlaceholders
        // 将静态/混合/分布式插件占位符延迟到可排序的虚拟阶段。
        if (!context.deferStaticPluginPlaceholders) {
            processedText = await injectStaticPluginPlaceholders(processedText, context);
        }

        // Context-only consumers own tool delivery. Stop before tool, server and async-result substitutions.
        if (context.promptOnly) return processedText;
        const individualPluginDescriptions = pluginManager.getIndividualPluginDescriptions();
        if (processedText.includes('{{VCPDynamicTools}}')) {
            if (context.expandedGlobalPlaceholders && context.expandedGlobalPlaceholders.has('VCPDynamicTools')) {
                processedText = processedText.replaceAll('{{VCPDynamicTools}}', '');
            } else {
                let dynamicToolsText = '[VCPDynamicTools information unavailable]';
                try {
                    dynamicToolsText = await dynamicToolRegistry.buildInjection({
                        messages: context.messages || context.originalMessages || [],
                        pluginManager,
                        debugMode: DEBUG_MODE
                    });
                } catch (error) {
                    console.error('[replaceOtherVariables] Error processing {{VCPDynamicTools}}:', error);
                }
                processedText = replaceFirstPlaceholder(processedText, '{{VCPDynamicTools}}', dynamicToolsText);
                if (context.expandedGlobalPlaceholders) {
                    context.expandedGlobalPlaceholders.add('VCPDynamicTools');
                }
            }
        }
        if (individualPluginDescriptions && individualPluginDescriptions.size > 0) {
            for (const [placeholderKey, description] of individualPluginDescriptions) {
                const fullPlaceholder = `{{${placeholderKey}}}`;
                if (!processedText.includes(fullPlaceholder)) continue;

                // 🔒 工具占位符去重：跨消息只展开一次
                if (context.expandedVcpTools && context.expandedVcpTools.has(placeholderKey)) {
                    if (DEBUG_MODE) {
                        console.log(`[ToolGuard] 工具占位符 ${fullPlaceholder} 已在之前消息中展开，跳过重复展开`);
                    }
                    processedText = processedText.replaceAll(fullPlaceholder, '');
                    continue;
                }

                const replacement = description || `[${placeholderKey} 信息不可用]`;
                processedText = replaceFirstPlaceholder(processedText, fullPlaceholder, replacement);

                if (context.expandedVcpTools) {
                    context.expandedVcpTools.add(placeholderKey);
                }
            }
        }

        if (processedText.includes('{{VCPAllTools}}')) {
            if (context.expandedGlobalPlaceholders && context.expandedGlobalPlaceholders.has('VCPAllTools')) {
                processedText = processedText.replaceAll('{{VCPAllTools}}', '');
            } else {
                const vcpDescriptionsList = [];
                if (individualPluginDescriptions && individualPluginDescriptions.size > 0) {
                    for (const description of individualPluginDescriptions.values()) {
                        vcpDescriptionsList.push(description);
                    }
                }
                const allVcpToolsString = vcpDescriptionsList.length > 0 ? vcpDescriptionsList.join('\n\n---\n\n') : '没有可用的VCP工具描述信息';
                processedText = replaceFirstPlaceholder(processedText, '{{VCPAllTools}}', allVcpToolsString);
                if (context.expandedGlobalPlaceholders) {
                    context.expandedGlobalPlaceholders.add('VCPAllTools');
                }
            }
        }

        const individualInfDescriptions = typeof pluginManager.getIndividualInfDescriptions === 'function'
            ? pluginManager.getIndividualInfDescriptions()
            : null;
        if (individualInfDescriptions && individualInfDescriptions.size > 0) {
            for (const [infKey, infText] of individualInfDescriptions) {
                const fullInfPlaceholder = `{{${infKey}}}`;
                if (!processedText.includes(fullInfPlaceholder)) continue;

                if (context.expandedVcpTools && context.expandedVcpTools.has(infKey)) {
                    if (DEBUG_MODE) {
                        console.log(`[ToolGuard] Inf 工具占位符 ${fullInfPlaceholder} 已在之前消息中展开，跳过重复展开`);
                    }
                    processedText = processedText.replaceAll(fullInfPlaceholder, '');
                    continue;
                }

                const replacement = infText || `[${infKey} 信息不可用]`;
                processedText = replaceFirstPlaceholder(processedText, fullInfPlaceholder, replacement);

                if (context.expandedVcpTools) {
                    context.expandedVcpTools.add(infKey);
                }
            }
        }

        if (processedText.includes('{{InfAllTools}}')) {
            if (context.expandedGlobalPlaceholders && context.expandedGlobalPlaceholders.has('InfAllTools')) {
                processedText = processedText.replaceAll('{{InfAllTools}}', '');
            } else {
                const infDescriptionsList = individualInfDescriptions && individualInfDescriptions.size > 0
                    ? [...individualInfDescriptions.values()]
                    : [];
                const allInfToolsString = infDescriptionsList.length > 0
                    ? infDescriptionsList.join('\n\n')
                    : '没有可用的 Inf 工具契约信息';
                processedText = replaceFirstPlaceholder(processedText, '{{InfAllTools}}', allInfToolsString);
                if (context.expandedGlobalPlaceholders) {
                    context.expandedGlobalPlaceholders.add('InfAllTools');
                }
            }
        }

        if (processedText.includes('{{InfCatalog}}')) {
            if (context.expandedGlobalPlaceholders && context.expandedGlobalPlaceholders.has('InfCatalog')) {
                processedText = processedText.replaceAll('{{InfCatalog}}', '');
            } else {
                const infCatalogString = typeof pluginManager.getInfCatalogText === 'function'
                    ? pluginManager.getInfCatalogText()
                    : '当前无可用工具目录。';
                processedText = replaceFirstPlaceholder(processedText, '{{InfCatalog}}', infCatalogString);
                if (context.expandedGlobalPlaceholders) {
                    context.expandedGlobalPlaceholders.add('InfCatalog');
                }
            }
        }

        if (process.env.PORT) {
            const portVal = String(process.env.PORT);
            processedText = processedText.replaceAll('{{Port}}', () => portVal);
        }
        const effectiveImageKey = pluginManager.getResolvedPluginConfigValue('ImageServer', 'Image_Key');
        if (processedText && typeof processedText === 'string' && effectiveImageKey) {
            const keyVal = String(effectiveImageKey);
            processedText = processedText.replaceAll('{{Image_Key}}', () => keyVal);
        } else if (processedText && typeof processedText === 'string' && processedText.includes('{{Image_Key}}')) {
            if (DEBUG_MODE) console.warn('[replaceOtherVariables] {{Image_Key}} placeholder found in text, but ImageServer plugin or its Image_Key is not resolved. Placeholder will not be replaced.');
        }
    }

    // 同时兼容标准双花括号、异常三花括号、以及被字符串转义后常见的四花括号格式
    // 例如：
    // {{VCP_ASYNC_RESULT::Plugin::id}}
    // {{{VCP_ASYNC_RESULT::Plugin::id}}}
    // {{{{VCP_ASYNC_RESULT::Plugin::id}}}}
    const asyncResultPlaceholderRegex = /\{\{\{\{VCP_ASYNC_RESULT::([a-zA-Z0-9_.-]+)::([a-zA-Z0-9_-]+)\}\}\}\}|\{\{\{VCP_ASYNC_RESULT::([a-zA-Z0-9_.-]+)::([a-zA-Z0-9_-]+)\}\}\}|\{\{VCP_ASYNC_RESULT::([a-zA-Z0-9_.-]+)::([a-zA-Z0-9_-]+)\}\}/g;
    let asyncMatch;
    let tempAsyncProcessedText = processedText;
    const promises = [];

    while ((asyncMatch = asyncResultPlaceholderRegex.exec(processedText)) !== null) {
        const placeholder = asyncMatch[0];
        const pluginName = asyncMatch[1] || asyncMatch[3] || asyncMatch[5];
        const requestId = asyncMatch[2] || asyncMatch[4] || asyncMatch[6];

        promises.push(
            (async () => {
                try {
                    const resultFilePath = resultPath(VCP_ASYNC_RESULTS_DIR, pluginName, requestId);
                    await assertSafePath(VCP_ASYNC_RESULTS_DIR, resultFilePath);
                    const fileContent = await fs.readFile(resultFilePath, 'utf-8');
                    const callbackData = JSON.parse(fileContent);
                    let replacementText = `[任务 ${pluginName} (ID: ${requestId}) 已完成]`;
                    if (callbackData && callbackData.message) {
                        replacementText = callbackData.message;
                    } else if (callbackData && callbackData.status === 'Succeed') {
                        replacementText = `任务 ${pluginName} (ID: ${requestId}) 已成功完成。详情: ${JSON.stringify(callbackData.data || callbackData.result || callbackData)}`;
                    } else if (callbackData && callbackData.status === 'Failed') {
                        replacementText = `任务 ${pluginName} (ID: ${requestId}) 处理失败。原因: ${callbackData.reason || JSON.stringify(callbackData.data || callbackData.error || callbackData)}`;
                    }
                    tempAsyncProcessedText = tempAsyncProcessedText.replace(placeholder, () => replacementText);
                } catch (error) {
                    if (error.code === 'ENOENT') {
                        const pendingMsg = `[任务 ${pluginName} (ID: ${requestId}) 结果待更新...]`;
                        tempAsyncProcessedText = tempAsyncProcessedText.replace(placeholder, () => pendingMsg);
                    } else {
                        console.error(`[replaceOtherVariables] Error processing async placeholder ${placeholder}:`, error);
                        const errMsg = `[获取任务 ${pluginName} (ID: ${requestId}) 结果时出错]`;
                        tempAsyncProcessedText = tempAsyncProcessedText.replace(placeholder, () => errMsg);
                    }
                }
            })()
        );
    }

    await Promise.all(promises);
    processedText = tempAsyncProcessedText;

    return processedText;
}

async function replacePriorityVariables(text, context, role) {
    const { pluginManager, cachedEmojiLists, DEBUG_MODE } = context;
    if (text == null) return '';
    let processedText = String(text);

    // 只在 system role 中处理
    if (role !== 'system') {
        return processedText;
    }

    // --- 表情包处理 ---
    // 缓存仍保留 `文件名.ext|文件名.ext` 原始格式，确保前端接口兼容；
    // 仅在注入 AI 提示词时按扩展名分组并省略每个文件名的重复后缀。
    const emojiPlaceholderRegex = /\{\{([^{}]+?表情包)\}\}/g;
    let emojiMatch;
    while ((emojiMatch = emojiPlaceholderRegex.exec(processedText)) !== null) {
        const placeholder = emojiMatch[0];
        const emojiName = emojiMatch[1];
        const emojiList = cachedEmojiLists.get(emojiName);
        const promptEmojiList = formatEmojiListForPrompt(emojiList);
        const emojiReplacement = promptEmojiList || `[${emojiName}列表不可用]`;
        processedText = processedText.replaceAll(
            placeholder,
            () => emojiReplacement
        );
    }

    // --- 日记本处理 (迁移到 RAGDiaryPlugin) ---
    // (逻辑已移除)

    return processedText;
}

module.exports = {
    // 导出主函数，并重命名旧函数以供内部调用
    replaceAgentVariables: resolveAllVariables,
    replaceOtherVariables,
    injectStaticPluginPlaceholders,
    injectStaticPluginPlaceholdersInMessages,
    replacePriorityVariables,
    replaceFirstPlaceholder,
    formatEmojiListForPrompt,
    applyDetectorRules,
    applyDetectorsToMessages,
    extractTextFromMessageContent,
    isSystemNotificationText,
    isBetaSystemUserText,
    isMetaThinkingV3Message,
    stripSystemNotificationBlocks,
    findLastRealUserMessage,
    resolveLatestIntentMessage,
    resolveDynamicFoldProtocol,
    resolveStaticFoldLite,
    resolveStaticFoldFull
};
