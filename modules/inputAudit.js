'use strict';

const { estimateTextTokens, isToolResultMessage } = require('./contextBudget');
const MAX_ITEMS = 200;
const MAX_BYTES = 16 * 1024;

// 仅读取内嵌图片的有限头部，不访问链接，不解码像素。
function dimensions(part) {
    const url = part.image_url?.url ?? part.image_url;
    if (typeof url !== 'string') return {};
    const prefix = /^data:image\/(?:png|gif|jpe?g|webp);base64,/i.exec(url.slice(0, 48));
    if (!prefix) return {};
    const b = Buffer.from(url.slice(prefix[0].length, prefix[0].length + 8192), 'base64');
    const size = (width, height) => width && height ? { width, height } : {};
    if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR')
        return size(b.readUInt32BE(16), b.readUInt32BE(20));
    if (b.length >= 10 && /^GIF8[79]a/.test(b.toString('latin1', 0, 6)))
        return size(b.readUInt16LE(6), b.readUInt16LE(8));
    if (b.length >= 30 && b.toString('latin1', 8, 16) === 'WEBPVP8X')
        return size(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
    if (b[0] === 255 && b[1] === 216) {
        for (let p = 2; p + 9 <= b.length && b[p] === 255;) {
            if ([192, 193, 194].includes(b[p + 1])) return size(b.readUInt16BE(p + 7), b.readUInt16BE(p + 5));
            if (b[p + 1] === 218) break;
            p += 2 + b.readUInt16BE(p + 2);
        }
    }
    return {};
}

function toolFields(group) {
    const name = group?.name;
    return typeof name === 'string' && /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(name) ? { name } : {};
}

// 历史标签只用于分段。多模态块之间补的换行用于匹配标签，不计入字符数。
function* toolSections(texts, groups) {
    const text = texts.join('\n');
    const offsets = new Set();
    let offset = 0;
    for (const part of texts) {
        offset += part.length;
        offsets.add(offset++);
    }
    const runtime = text.startsWith('<!-- VCP_TOOL_PAYLOAD -->');
    const pattern = runtime ? /^\[(\d+)\] [^\r\n]+$/gm : /\[\[VCP调用结果信息汇总[：:]\r?\n- 工具名称:/g;
    let index = 0;
    let start = 0;
    const section = end => ({
        text: text.slice(start, end).replace(/\n/g, (ch, pos) => offsets.has(start + pos) ? '' : ch),
        ...toolFields(groups?.[Math.max(0, index - 1)]),
    });
    for (const match of text.matchAll(pattern)) {
        if (runtime && Number(match[1]) !== index + 1) continue;
        if (runtime && groups) {
            if (index >= groups.length || groups.length === 1) continue;
            if (match[0] !== `[${index + 1}] ${String(groups[index].name || '工具').replace(/[\r\n]+/g, ' ')}`) continue;
        }
        if (index > 0) {
            yield section(match.index);
            start = match.index;
        }
        index++;
    }
    yield section(text.length);
}

function buildInputAudit(body, receipts = new WeakMap()) {
    const items = [];
    const totals = new Map();
    let truncated = false;
    const add = item => {
        if (items.length >= MAX_ITEMS) truncated = true;
        else items.push(item);
    };
    const sum = (kind, text) => {
        const total = totals.get(kind) || { kind, count: 0, chars: 0, tokensEstimate: 0 };
        total.count++;
        total.chars += text.length;
        total.tokensEstimate += estimateTextTokens(text);
        totals.set(kind, total);
    };
    for (const [i, message] of (body.messages || []).entries()) {
        if (!message) continue;
        const source = `消息 ${i + 1}`;
        const receipt = receipts.get(message);
        const origin = receipt ? { source, round: receipt.round } : { source };
        const parts = Array.isArray(message.content) ? message.content : [message.content];
        const texts = [];
        for (const part of parts) {
            if (['image_url', 'image', 'input_image'].includes(part?.type)) {
                if (!truncated) add({ kind: 'image', ...origin, ...dimensions(part) });
            } else if (typeof part === 'string') texts.push(part);
            else if (typeof part?.text === 'string') texts.push(part.text);
            else if (part) add({ kind: 'other', source });
        }
        const text = texts.join('');
        if (receipt?.groups.length === 0) {
            sum('other', text);
        } else if (receipt || isToolResultMessage(message) || text.trimStart().startsWith('【工具返回批次开始｜')) {
            const native = ['tool', 'function'].includes(message.role);
            const sections = native ? [{ text, ...toolFields(receipt?.groups[0] ?? message) }]
                : toolSections(texts, receipt?.groups);
            for (const { text: section, ...fields } of sections) {
                if (truncated) break;
                add({ kind: 'tool', ...origin, ...fields, chars: section.length, tokensEstimate: estimateTextTokens(section) });
            }
        } else if (text) {
            const system = ['system', 'developer'].includes(message.role);
            sum(system ? 'system' : text.startsWith('[系统提示:][VCHAT上下文智能压缩块]') ? 'archive' : 'message', text);
        }
        for (const call of message.tool_calls || []) sum('other', JSON.stringify(call));
        if (message.function_call) sum('other', JSON.stringify(message.function_call));
    }
    for (const key of ['tools', 'functions']) {
        if (body[key]?.length) sum('other', JSON.stringify(body[key]));
    }
    const result = { items: [] };
    let bytes = Buffer.byteLength('{"items":[],"truncated":true}');
    for (const item of [...totals.values(), ...items]) {
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > MAX_BYTES || result.items.length >= MAX_ITEMS) {
            truncated = true;
            break;
        }
        result.items.push(item);
    }
    if (truncated) result.truncated = true;
    return result;
}

module.exports = { buildInputAudit };
