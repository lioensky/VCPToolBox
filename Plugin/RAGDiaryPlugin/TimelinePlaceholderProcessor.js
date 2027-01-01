'use strict';

const crypto = require('crypto');
const { resolveLatestIntentMessage } = require('../../modules/messageProcessor');

const PLACEHOLDER_REGEX = /\[\[VCPTimeLine(Summary|Recall)?::([^:\]\r\n]+?)(?::([^:\]\r\n]+?))?(?::([^:\]\r\n]+?))?(?::([^:\]\r\n]+?))?\]\]/g;

function normalizePlaceholderGranularity(raw) {
    const value = String(raw || '').trim().toLowerCase();
    if (value === 'day' || value === 'daily') return 'day';
    if (value === 'month' || value === 'monthly') return 'month';
    return null;
}

/**
 * 请求级时间线适配层。只扫描原始声明；业务仍由运行时 Timeline 服务执行。
 * 时间线输出在日记管线完成后以不透明正文回填，禁止交叉递归解析。
 */
class TimelinePlaceholderProcessor {
    constructor(host) {
        this.host = host;
    }

    static parsePlaceholder(match, config) {
        const kind = match[1] || 'combined';
        let k = config.defaultExpandK;
        let threshold = config.defaultThreshold;
        let granularity = null;
        let limit = null;
        const values = [match[3], match[4], match[5]]
            .filter(value => value !== undefined)
            .map(value => String(value).trim())
            .filter(Boolean);

        if (values.length > 0) {
            const parsedGranularity = normalizePlaceholderGranularity(values[0]);
            if (parsedGranularity) {
                granularity = parsedGranularity;
                values.shift();
            }
        }

        if (kind === 'Summary') {
            if (values.length >= 1 && /^\d+$/.test(values[0])) {
                const parsedLimit = Math.floor(Number(values[0]));
                if (parsedLimit >= 1) limit = parsedLimit;
            }
        } else if (values.length === 1) {
            const numeric = Number(values[0]);
            if (/^\d+$/.test(values[0]) && numeric >= 1) k = Math.floor(numeric);
            else if (Number.isFinite(numeric) && numeric >= 0.01 && numeric <= 0.99) threshold = numeric;
        } else if (values.length >= 2) {
            const parsedK = Number(values[0]);
            const parsedThreshold = Number(values[1]);
            if (/^\d+$/.test(values[0]) && parsedK >= 1) k = Math.floor(parsedK);
            if (Number.isFinite(parsedThreshold) && parsedThreshold >= 0.01 && parsedThreshold <= 0.99) {
                threshold = parsedThreshold;
            }
        }
        return { placeholder: match[0], kind, agentName: match[2].trim(), k, threshold, granularity, limit };
    }

    async buildQueryContext(messages, pluginConfig = {}) {
        const host = this.host;
        const lastUser = resolveLatestIntentMessage(messages, {
            vcpIntentContext: pluginConfig?.vcpIntentContext || null,
            sanitize: host.sanitizeForEmbedding.bind(host)
        });
        const userText = lastUser.sanitizedContent || '';
        const lastAi = messages.findLast((message, idx) => message?.role === 'assistant' && idx !== lastUser.index);
        const aiText = host.sanitizeForEmbedding(host._extractTextFromContent(lastAi?.content), 'assistant') || '';
        const [userVector, aiVector] = await Promise.all([
            userText ? host.getSingleEmbeddingCached(userText, { contextRole: 'user' }) : null,
            aiText ? host.getSingleEmbeddingCached(aiText, { contextRole: 'assistant' }) : null
        ]);
        return {
            userText, aiText,
            queryVector: host._getWeightedAverageVector(
                [userVector, aiVector],
                host.ragParams?.RAGDiaryPlugin?.mainSearchWeights || [0.7, 0.3]
            )
        };
    }

    async processMessages(messages, runDiary, pluginConfig = {}) {
        const service = this.host.getTimelineService?.();
        if (!Array.isArray(messages) || !service || !service.config.enabled) return runDiary(messages);

        const declarations = new Map();
        const tokens = new Map();
        const prefix = `__VCP_TIMELINE_${crypto.randomUUID()}_`;
        let tokenIndex = 0;
        const masked = messages.map(message => {
            const text = this.host._extractTextFromContent(message?.content);
            if (!new RegExp(PLACEHOLDER_REGEX.source).test(text)) return message;
            const trusted = message?.role === 'system'
                || (message?.role === 'user' && /^\s*\[系统/.test(text));
            const content = this.host._replaceTextInContent(message?.content, part =>
                part.replace(new RegExp(PLACEHOLDER_REGEX.source, 'g'), (...args) => {
                    const match = args.slice(0, 6);
                    const declaration = TimelinePlaceholderProcessor.parsePlaceholder(match, service.config);
                    if (!trusted || declarations.has(declaration.kind)) return '';
                    const token = `${prefix}${tokenIndex++}__`;
                    declarations.set(declaration.kind, { ...declaration, token });
                    tokens.set(token, '');
                    return token;
                })
            );
            return content === message?.content ? message : { ...message, content };
        });
        // No original declaration: do not scan anything produced by the diary pipeline.
        if (tokenIndex === 0 && !messages.some((message, index) => masked[index] !== message)) {
            return runDiary(messages);
        }

        const timelineTask = (async () => {
            const needsQuery = [...declarations.keys()].some(kind => kind !== 'Summary');
            const queryTask = needsQuery ? this.buildQueryContext(messages, pluginConfig).catch(error => {
                console.error('[TimelinePlaceholderProcessor] Query preparation failed:', error);
                return null;
            }) : Promise.resolve(null);
            await Promise.all([...declarations.values()].map(async declaration => {
                try {
                    const agent = service.safeAgentName(declaration.agentName);
                    const { kind, k, threshold, granularity, limit, token } = declaration;
                    const queryContext = kind === 'Summary' ? null : await queryTask;
                    const options = (granularity || limit) ? { granularity, limit } : undefined;
                    const value = kind === 'Summary'
                        ? (options ? await service.buildSummaryInjection(agent, options) : await service.buildSummaryInjection(agent))
                        : kind === 'Recall'
                            ? (options ? await service.buildRecallInjection(agent, queryContext, k, threshold, options) : await service.buildRecallInjection(agent, queryContext, k, threshold))
                            : (options ? await service.buildInjection(agent, queryContext, k, threshold, options) : await service.buildInjection(agent, queryContext, k, threshold));
                    tokens.set(token, String(value || ''));
                } catch (error) {
                    console.error('[TimelinePlaceholderProcessor] Timeline injection failed:', error);
                    tokens.set(declaration.token, '[时间线处理失败]');
                }
            }));
        })();
        const [processed] = await Promise.all([runDiary(masked), timelineTask]);
        // One replacement pass: inserted text is never rescanned, including $ replacement syntax.
        const tokenRegex = new RegExp(`${prefix}\\d+__`, 'g');
        return processed.map(message => {
            if (!this.host._extractTextFromContent(message.content).includes(prefix)) return message;
            const content = this.host._replaceTextInContent(message.content,
                text => text.replace(tokenRegex, token => tokens.get(token) ?? ''));
            return content === message.content ? message : { ...message, content };
        });
    }
}

module.exports = TimelinePlaceholderProcessor;