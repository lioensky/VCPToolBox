'use strict';

const { randomUUID } = require('node:crypto');
const processor = require('../../modules/messageProcessor');

// Only prompt data belongs here. Some other static providers expose authentication
// material, private messages or live browser content rather than a public briefing.
const STATIC_NAMES = new Set([
    'VCPWeatherInfo', 'VCPWeatherInfoNow', 'VCPNextSchedule', 'VCPForumLister',
    'ArxivDailyPapersData', 'CrossRefDailyPapersData'
]);
const TOOL_GUIDES = new Set(['VarJEVTool', 'VarCommand1Support', 'VarToolList',
    'VCPJevToolCatalog', 'VCPDynamicTools', 'VCPAllTools', 'InfAllTools', 'InfCatalog',
    'VCPDistributedServerList']);
const allowVariable = name => !TOOL_GUIDES.has(name) && /^(?:Tar|Var)[\w\u3040-\u9fff]+$/.test(name);
const MEMORY = /\[\[[^\]]*(?:日记本|知识库|VCP元思考|AIMemo=True|VCPTimeLine)[^\]]*\]\]|<<[^>]*日记本[^>]*>>|《《[^》]*(?:日记本|知识库)[^》]*》》|\{\{[^}]*日记本[^}]*\}\}/;

const TRANSCRIBE = '{{TransBase64+}}';
function mediaProcessor(manager) {
    return ['MultiModalProcessor', 'ImageProcessor'].find(name =>
        typeof manager.messagePreprocessors.get(name)?.processMessages === 'function');
}

function hasMemoryDirective(message) {
    if (message.role !== 'user' && message.role !== 'system') return false;
    const text = processor.extractTextFromMessageContent(message.content);
    return (message.role === 'system' || processor.isBetaSystemUserText(text) ||
        processor.isSystemNotificationText(text)) && MEMORY.test(text);
}

function inlineMedia(part) {
    return part?.type === 'image_url' && /^data:(image|audio|video)\/[^;]+;base64,/.test(part.image_url?.url);
}

async function retrieveWithMedia(manager, messages, signal) {
    const retrieve = input => manager.executeMessagePreprocessor('RAGDiaryPlugin', input, { signal });
    const name = mediaProcessor(manager);
    if (!name) return retrieve(messages);

    // The native selector skips textless turns. Give media-only turns a local
    // stand-in for selection, never for embedding or delivery to the client.
    const candidates = messages.map(m => m.role === 'user' && Array.isArray(m.content) &&
        m.content.some(inlineMedia) && !processor.extractTextFromMessageContent(m.content)
        ? { ...m, content: 'media' } : m);
    const { index } = processor.findLastRealUserMessage(candidates);
    const original = messages[index]?.content;
    if (!Array.isArray(original)) return retrieve(messages);
    const media = original.filter(inlineMedia);
    if (!media.length) return retrieve(messages);

    // Only send this turn's inline media to the existing translator/cache.
    const [translated] = await manager.executeMessagePreprocessor(name,
        [{ role: 'user', content: media }], { signal, forRecall: true });
    signal?.throwIfAborted();
    const description = processor.extractTextFromMessageContent(translated.content);
    if (!description) return retrieve(messages);

    const text = processor.extractTextFromMessageContent(original);
    const query = [text, description].filter(Boolean).join('\n');
    const input = messages.slice();
    input[index] = { ...messages[index], content: [{ type: 'text', text: query }] };
    const result = await retrieve(input);
    // RAG leaves a real user query in place and may append retrieved attachments.
    const content = result[index].content;
    if (!Array.isArray(content) || content[0]?.text !== query) {
        throw new Error('RAG 返回的媒体查询消息格式异常');
    }
    result[index] = { ...result[index], content: [...original, ...content.slice(1)] };
    return result;
}

function validateRequest(args) {
    if (!args || args.command !== 'ResolveContext') throw new Error('VCPContextBridge 只支持 ResolveContext');
    if (!Array.isArray(args.messages) || args.messages.some(message =>
        !message || typeof message.role !== 'string' ||
        !(typeof message.content === 'string' || Array.isArray(message.content) || message.content === null)
    )) throw new Error('messages 必须是完整的聊天消息数组');
    if (args.environment !== undefined && (!Array.isArray(args.environment) || args.environment.some(index =>
        !Number.isInteger(index) || args.messages[index]?.role !== 'system'
    ))) throw new Error('环境宏只能指定 system 消息');
    if (args.model !== undefined && typeof args.model !== 'string') throw new Error('model 必须是模型 ID');
}

function staticValues(manager) {
    const values = manager.getAllPlaceholderValues();
    return new Map([...values].filter(([name]) => STATIC_NAMES.has(name)));
}

async function prepareEnvironment(args, manager, signal) {
    const selected = new Set(args.environment);
    const values = staticValues(manager);
    const tools = manager.getIndividualPluginDescriptions();
    const infTools = typeof manager.getIndividualInfDescriptions === 'function'
        ? manager.getIndividualInfDescriptions()
        : new Map();
    // Hold plugin output until after retrieval. A forum post containing a diary
    // directive or another static placeholder must remain plain text.
    const deferred = [];
    const prefix = `__VCP_CONTEXT_STATIC_${randomUUID()}_`;
    const context = {
        signal, messages: args.messages, cachedEmojiLists: manager.cachedEmojiLists || new Map(),
        pluginManager: { messagePreprocessors: manager.messagePreprocessors, getAllPlaceholderValues: () => values },
        expandedAgentName: null, expandedToolboxes: new Set(), expandedStaticPlaceholders: new Set(),
        promptOnly: true, allowVariable, deferStaticPluginPlaceholders: true,
        renderStaticValue(value) { return `${prefix}${deferred.push(String(value)) - 1}__`; }
    };
    let transcribe = false;
    const expand = async text => {
        signal?.throwIfAborted();
        // Only explicit environment templates may opt into forwarding media.
        if (text.includes(TRANSCRIBE)) {
            transcribe = true;
            text = text.replaceAll(TRANSCRIBE, '');
        }
        const rendered = await processor.replaceAgentVariables(text, args.model || '', 'system', context);
        const prompt = rendered.replace(/\{\{([^{}]+)\}\}/g, (raw, key) =>
            TOOL_GUIDES.has(key) || ((tools.has(key) || infTools.has(key)) && !values.has(key)) ? '' : raw);
        return processor.injectStaticPluginPlaceholders(prompt, context);
    };
    // Preserve request order and share deduplication state across text parts.
    const messages = args.messages.slice();
    for (let i = 0; i < messages.length; i++) {
        if (!selected.has(i)) continue;
        const source = messages[i];
        let content = source.content;
        if (typeof content === 'string') content = await expand(content);
        else if (Array.isArray(content)) {
            content = content.slice();
            for (const [j, part] of content.entries()) {
                if (part?.type === 'text' && typeof part.text === 'string') {
                    content[j] = { ...part, text: await expand(part.text) };
                }
            }
        }
        messages[i] = { ...source, content };
    }
    const marker = new RegExp(`${prefix}(\\d+)__`, 'g');
    const restore = text => text.replace(marker, (_, index) => deferred[index]);
    return {
        messages, transcribe,
        finish(processed) {
            if (deferred.length) for (const i of selected) {
                const message = processed[i];
                if (typeof message.content === 'string') message.content = restore(message.content);
                else if (Array.isArray(message.content)) for (const part of message.content) {
                    if (part?.type === 'text' && typeof part.text === 'string') part.text = restore(part.text);
                }
            }
            return { messages: processed, environmentResolved: true };
        }
    };
}

class VCPContextBridge {
    initialize(_config, dependencies) {
        this.pluginManager = dependencies?.pluginManager;
    }

    listMacros() {
        const manager = this.pluginManager;
        return ['Date', 'Time', 'Today', 'Festival', 'SarPromptAll',
            ...(mediaProcessor(manager) ? ['TransBase64+'] : []),
            ...staticValues(manager).keys(), ...(manager.cachedEmojiLists?.keys() || [])];
    }

    async processToolCall(args, context = {}) {
        validateRequest(args);
        const manager = this.pluginManager;
        const { signal } = context;
        signal?.throwIfAborted();
        let environment;
        if (args.environment?.length) {
            if (!context.fromToolBridge) throw new Error('环境宏仅供分布式上下文桥使用');
            environment = await prepareEnvironment(args, manager, signal);
        }
        let messages = environment?.messages || args.messages;
        signal?.throwIfAborted();
        if (!environment || messages.some(hasMemoryDirective)) {
            if (typeof manager?.messagePreprocessors.get('RAGDiaryPlugin')?.processMessages !== 'function') {
                throw new Error('RAGDiaryPlugin 尚未就绪');
            }
            messages = environment?.transcribe
                ? await retrieveWithMedia(manager, messages, signal)
                : await manager.executeMessagePreprocessor('RAGDiaryPlugin', messages, { signal });
        }
        signal?.throwIfAborted();
        return environment ? environment.finish(messages) : { messages };
    }
}

module.exports = new VCPContextBridge();
