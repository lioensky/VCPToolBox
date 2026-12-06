'use strict';

/**
 * modules/vcpLoop/dsmlCallAdapter.js
 *
 * DeepSeek 原生 DSML 工具调用格式适配。
 *
 * 部分上游（如 modelscope 上的 DeepSeek-V4.1-Flash）在收到标准 OpenAI tools 参数后
 * 并不返回 tool_calls 字段，而是把训练时学到的原生标记直接写进正文：
 *
 *   ｜DSML｜ calls>
 *   ｜DSML｜ invoke name="VSearch">
 *   ｜DSML｜ parameter name="SearchTopic" string="true">关键词｜DSML｜ parameter>
 *   /｜DSML｜ invoke>
 *   /｜DSML｜ calls>
 *
 * VCP 的文本协议只认 <<<[TOOL_REQUEST]>>>，这些标记对宿主而言就是普通正文，
 * 于是这一轮既没有工具被执行、也没有回答正文，表现成「对话中断」。
 * 本模块把 DSML 块就地翻译成 VCP 标准工具请求块，块外文本原样保留。
 *
 * 标记写法在不同模型/部署上并不统一，因此一律宽松匹配：
 *   - 块名可能是 calls，也可能是官方参考实现里的 tool_calls
 *   - 竖线是全角 U+FF5C，但半角也一并接受
 *   - 标记与标签名之间、斜杠两侧的空格可有可无
 */

const BQ = '[｜|]';

// <｜DSML｜ calls> / <｜DSML｜tool_calls>
const BLOCK_OPEN_RE = new RegExp(
    '<\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*(?:tool_)?calls\\s*>', 'gi'
);
const BLOCK_CLOSE_RE = new RegExp(
    '<\\s*\\/\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*(?:tool_)?calls\\s*>', 'gi'
);

// <｜DSML｜ invoke name="X">
const INVOKE_OPEN_RE = new RegExp(
    '<\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*invoke\\s+([^>]*)>', 'gi'
);
const INVOKE_CLOSE_RE = new RegExp(
    '<\\s*\\/\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*invoke\\s*>', 'gi'
);

// <｜DSML｜ parameter name="k" string="true">value</｜DSML｜ parameter>
const PARAM_RE = new RegExp(
    '<\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*parameter\\s+([^>]*)>' +
    '([\\s\\S]*?)' +
    '<\\s*\\/\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*parameter\\s*>',
    'gi'
);

const VCP_START = '<<<' + '[TOOL_REQUEST]>>>';
const VCP_END = '<<<' + '[END_TOOL_REQUEST]>>>';

/**
 * 把属性串里某个属性的值取出来。
 * 只处理 name="..." / string="..." 这类双引号写法，单引号也认。
 */
function readAttr(attrs, key) {
    const re = new RegExp('(?:^|\\s)' + key + '\\s*=\\s*"([^"]*)"', 'i');
    const m = re.exec(attrs);
    if (m) return m[1];
    const reSingle = new RegExp('(?:^|\\s)' + key + '\\s*=\\s*\'([^\']*)\'', 'i');
    const m2 = reSingle.exec(attrs);
    return m2 ? m2[1] : null;
}

/**
 * 值里只要出现协议字面量，就必须整体走 ESCAPE 通道：
 *   - 「始」「末」「<<<[TOOL_REQUEST]>>>」「<<<[END_TOOL_REQUEST]>>>」出现在值里
 *     会把参数块或整个工具块提前切断
 * ESCAPE 包裹后由 ToolCallParser._restoreEscapedLiterals 原样还原，
 * 值本身不改写，避免信息丢失。
 */
const PROTOCOL_LITERALS = ['「始」', '「末」', VCP_START, VCP_END];

function needsEscape(value) {
    return PROTOCOL_LITERALS.some((lit) => value.indexOf(lit) !== -1);
}

/**
 * 把字段写成 `key:「始」value「末」`，必要时走 ESCAPE 通道。
 * @param {string} key
 * @param {string} value
 * @returns {string}
 */
function buildField(key, value) {
    const text = String(value);
    if (needsEscape(text)) {
        return key + ':「始ESCAPE」' + text + '「末ESCAPE」';
    }
    return key + ':「始」' + text + '「末」';
}

/**
 * 把单个 invoke 块翻译成 VCP 工具请求块。
 * @returns {string|null} 翻译失败（没有工具名）时返回 null
 */
function convertInvoke(invokeOpenMatch, body) {
    const toolName = readAttr(invokeOpenMatch[1], 'name');
    if (!toolName || !toolName.trim()) return null;

    const fields = [];
    PARAM_RE.lastIndex = 0;
    let pm;
    while ((pm = PARAM_RE.exec(body)) !== null) {
        const key = readAttr(pm[1], 'name');
        if (!key) continue;
        const isString = readAttr(pm[1], 'string');

        let value = pm[2];
        // string="false" 表示值是 JSON 字面量（数字/布尔/对象）。
        // VCP 的参数通道一律是文本，插件侧各自再做解析，因此原样保留即可，
        // 只需去掉 JSON 字符串的值外面那层引号，避免插件拿到带引号的字面量。
        if (isString !== null && String(isString).toLowerCase() === 'false') {
            const trimmed = value.trim();
            if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
                try {
                    value = JSON.parse(trimmed);
                } catch (_) {
                    value = trimmed;
                }
            } else {
                value = trimmed;
            }
        }

        fields.push({ key, value });
    }

    if (fields.length === 0) return null;

    const lines = [VCP_START];
    lines.push(buildField('tool_name', toolName.trim()));
    for (const f of fields) {
        // 结构已经由 invoke name 给出，参数里的 tool_name 是模型重复声明，
        // 只有与结构不一致时才需要让位给结构，一致时同样是冗余，一并跳过。
        if (f.key === 'tool_name') continue;
        lines.push(buildField(f.key, f.value));
    }
    lines.push(VCP_END);
    return lines.join('\n');
}

/**
 * 扫描并翻译一个 DSML 块。
 * @param {string} blockBody 开标之后、闭标之前的文本
 * @returns {string[]} 翻译出的 VCP 工具请求块
 */
function convertBlock(blockBody) {
    const out = [];
    INVOKE_OPEN_RE.lastIndex = 0;
    let m;
    const marks = [];
    while ((m = INVOKE_OPEN_RE.exec(blockBody)) !== null) {
        marks.push({ open: m, start: m.index, bodyStart: m.index + m[0].length });
    }
    if (marks.length === 0) return out;

    for (let i = 0; i < marks.length; i += 1) {
        const cur = marks[i];
        // invoke 的结束位置：下一个 invoke 开标之前，或闭标/文本末尾
        let bodyEnd;
        INVOKE_CLOSE_RE.lastIndex = cur.bodyStart;
        const close = INVOKE_CLOSE_RE.exec(blockBody);
        const nextStart = (i + 1 < marks.length) ? marks[i + 1].start : blockBody.length;
        if (close && close.index < nextStart) {
            bodyEnd = close.index;
        } else {
            bodyEnd = nextStart;
        }
        const body = blockBody.slice(cur.bodyStart, bodyEnd);
        const converted = convertInvoke(cur.open, body);
        if (converted) out.push(converted);
    }
    return out;
}

/**
 * 正文里是否存在 DSML 工具调用块。
 * @param {string} content
 * @returns {boolean}
 */
function hasDsmlCall(content) {
    if (!content || typeof content !== 'string') return false;
    if (content.indexOf('DSML') === -1) return false;
    BLOCK_OPEN_RE.lastIndex = 0;
    const hit = BLOCK_OPEN_RE.test(content);
    BLOCK_OPEN_RE.lastIndex = 0;
    return hit;
}

/**
 * 正文里的 DSML 块是否都已闭合。
 * 流式过程中模型可能才写到一半，此时不能把它当成「已完整的工具请求」，
 * 否则尾部接管会提前掐断流。
 * @param {string} content
 * @returns {boolean}
 */
function hasClosedDsmlCall(content) {
    if (!content || typeof content !== 'string') return false;
    if (!hasDsmlCall(content)) return false;
    BLOCK_OPEN_RE.lastIndex = 0;
    let om;
    let found = false;
    while ((om = BLOCK_OPEN_RE.exec(content)) !== null) {
        const bodyStart = om.index + om[0].length;
        BLOCK_CLOSE_RE.lastIndex = bodyStart;
        if (!BLOCK_CLOSE_RE.test(content)) return false;
        found = true;
        BLOCK_OPEN_RE.lastIndex = bodyStart;
    }
    BLOCK_OPEN_RE.lastIndex = 0;
    return found;
}

/**
 * 把正文中的 DSML 块替换为 VCP 标准工具请求块。
 * 块外文本原样保留；没有可翻译的块时返回原字符串（引用相等）。
 *
 * @param {string} content
 * @returns {{ text: string, converted: number }}
 */
function adapt(content) {
    if (!content || typeof content !== 'string') return { text: content, converted: 0 };
    if (!hasDsmlCall(content)) return { text: content, converted: 0 };

    let result = '';
    let cursor = 0;
    let converted = 0;

    BLOCK_OPEN_RE.lastIndex = 0;
    let om;
    while ((om = BLOCK_OPEN_RE.exec(content)) !== null) {
        const blockStart = om.index;
        const bodyStart = om.index + om[0].length;

        // 找对应的闭标；没有闭标（流被截断）时吞到文本末尾，尽量把已完整写出的 invoke 救回来
        BLOCK_CLOSE_RE.lastIndex = bodyStart;
        const cm = BLOCK_CLOSE_RE.exec(content);
        const blockEnd = cm ? cm.index + cm[0].length : content.length;
        const bodyEnd = cm ? cm.index : content.length;

        const blocks = convertBlock(content.slice(bodyStart, bodyEnd));
        if (blocks.length === 0) {
            // 这个块翻译不出任何东西，原样保留，继续往后找
            BLOCK_OPEN_RE.lastIndex = bodyStart;
            continue;
        }

        result += content.slice(cursor, blockStart);
        result += blocks.join('\n');
        converted += blocks.length;
        cursor = blockEnd;
        BLOCK_OPEN_RE.lastIndex = blockEnd;
    }

    if (converted === 0) return { text: content, converted: 0 };
    result += content.slice(cursor);
    return { text: result, converted };
}

module.exports = {
    hasDsmlCall,
    hasClosedDsmlCall,
    adapt,
    // 导出给测试用
    _internal: { convertBlock, buildField, needsEscape, readAttr }
};
