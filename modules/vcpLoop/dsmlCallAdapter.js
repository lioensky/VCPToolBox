'use strict';

/**
 * modules/vcpLoop/dsmlCallAdapter.js
 *
 * DeepSeek 原生 DSML 工具调用格式适配。
 *
 * 部分上游（如 modelscope 上的 DeepSeek-V4.1-Flash）在收到标准 OpenAI tools 参数后
 * 并不返回 tool_calls 字段，而是把训练时学到的原生标记直接写进正文：
 *
 *   <｜DSML｜ calls>
 *   <｜DSML｜ invoke name="VSearch">
 *   <｜DSML｜ parameter name="SearchTopic" string="true">关键词</｜DSML｜ parameter>
 *   </｜DSML｜ invoke>
 *   </｜DSML｜ calls>
 *
 * VCP 的文本协议只认 <<<[TOOL_REQUEST]>>>，这些标记对宿主而言就是普通正文。
 *
 * 实测同一模型会输出三种互不相同的形态，且并不稳定：
 *
 *   A. 标准 DSML         —— 参数是 <｜DSML｜ parameter>，带闭合标签
 *   B. 属性缺失          —— <｜DSML｜ parameter name="maid">微明</maid>，闭合标签退化成 </maid>
 *   C. XML 混写          —— 只有 invoke 一行是 DSML，其余全退化成 <tool_name>VSearch</tool_name>
 *
 * 还有两个必须处理的现实情况：
 *
 *   1. 模型常常**不写闭合标签**（没有 </｜DSML｜ invoke> 或 </｜DSML｜ calls>），
 *      直接继续写下一个 <TOOL_REQUEST> 或者就此收尾。
 *   2. 在同一轮里，模型可能已经用标准 <<<[TOOL_REQUEST]>>> 表达过一次工具调用，
 *      之后再补一段 DSML 重复同样的内容。这种情况下**不能转换**，否则会把
 *      已经执行过的搜索再跑一遍；正确做法是把这段冗余剥离掉。
 *
 * 因此本模块对外提供的是 adapt()：
 *   - 正文里没有标准工具块 → 把 DSML 转成标准块（救回这一轮）
 *   - 正文里已有标准工具块 → 把 DSML 整段剥离（去重，避免重复执行）
 */

const BQ = '[｜|]';
// DSML 标记的通用前缀：<｜DSML｜ 或 < ｜ DSML ｜
const DSML = '<\\s*' + BQ + '\\s*DSML\\s*' + BQ;

// 块开标：<｜DSML｜ calls> / <｜DSML｜ tool_calls>
const BLOCK_OPEN_RE = new RegExp(DSML + '\\s*(?:tool_)?calls\\s*>', 'gi');
// 块闭标（可能不存在）
const BLOCK_CLOSE_RE = new RegExp('<\\s*\\/\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*(?:tool_)?calls\\s*>', 'gi');

// invoke 开标：<｜DSML｜ invoke name="X"> ，name 可能是工具名，也可能是被写坏的 "TOOL_REQUEST"
const INVOKE_OPEN_RE = new RegExp(DSML + '\\s*invoke\\s+([^>]*)>', 'gi');
const INVOKE_CLOSE_RE = new RegExp('<\\s*\\/\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*invoke\\s*>', 'gi');

// 参数：两种写法
//   1. <｜DSML｜ parameter name="k"[ string="true"]>value</｜DSML｜ parameter>
//   2. <｜DSML｜ parameter name="k">value</k>          （闭合标签退化成 </k>）
const PARAM_DSML_RE = new RegExp(
    DSML + '\\s*parameter\\s+([^>]*)>([\\s\\S]*?)<\\s*\\/\\s*' + BQ + '\\s*DSML\\s*' + BQ + '\\s*parameter\\s*>',
    'gi'
);
const PARAM_LOOSE_RE = new RegExp(
    DSML + '\\s*parameter\\s+([^>]*)>([\\s\\S]*?)<\\s*\\/\\s*([A-Za-z_][\\w.-]*)\\s*>',
    'gi'
);
// XML 风格：<tool_name>VSearch</tool_name>
const PARAM_XML_RE = /<([A-Za-z_][\w.-]*)(?:\s+[^>]*)?>([\s\S]*?)<\/\1\s*>/gi;

const VCP_START = '<<<' + '[TOOL_REQUEST]>>>';
const VCP_END = '<<<' + '[END_TOOL_REQUEST]>>>';

/**
 * 原生 <tool_call> 块。
 *
 * 部分模型（实测 DeepSeek-V4.1-Flash 经 modelscope 等上游）在 VCP 的全文本协议下
 * 会滑回训练时见过的 OpenAI 风格写法：
 *
 *   <tool_call>
 *   <tool_name>AnySearch</tool_name>
 *   query: 关键词
 *   max_results: 5
 *   </tool_call>
 *
 * VCP 只认 <<<[TOOL_REQUEST]>>>，这种形态对宿主就是普通正文，整轮工具被跳过，
 * 表现为「回复写到一半就没有下文了」。
 *
 * 与 DSML 的差别：DSML 参数是 <｜DSML｜ parameter name="k">v</...> 标签，
 * 这里的参数是裸行 key: value，不能复用 extractParams。
 */
const TC_OPEN_RE = /<\s*tool_call\s*>/gi;
const TC_CLOSE_RE = /<\s*\/\s*tool_call\s*>/gi;
const TC_NAME_RE = /<\s*tool_name\s*>([\s\S]*?)<\s*\/\s*tool_name\s*>/i;
// 裸行参数：key: value 或 key：value（模型常混用全角冒号）
const TC_PARAM_LINE_RE = /^\s*([A-Za-z_][\w.-]*)\s*[:：]\s*([\s\S]*)$/;

/**
 * 读属性值。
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
 * 值里出现协议定界符时必须走 ESCAPE 通道，否则会把参数块或整个工具块提前切断。
 * 由 ToolCallParser._restoreEscapedLiterals 原样还原，值本身不改写。
 */
const PROTOCOL_LITERALS = ['「始」', '「末」', VCP_START, VCP_END];

function needsEscape(value) {
    return PROTOCOL_LITERALS.some((lit) => value.indexOf(lit) !== -1);
}

function buildField(key, value) {
    const text = String(value);
    if (needsEscape(text)) {
        return key + ':「始ESCAPE」' + text + '「末ESCAPE」';
    }
    return key + ':「始」' + text + '「末」';
}

/**
 * 从一段文本里抽参数。三种写法都试，DSML 严格写法优先。
 * @param {string} body
 * @returns {Array<{key: string, value: string}>}
 */
function extractParams(body) {
    const fields = [];
    const seen = new Set();

    const push = (key, value, isJson) => {
        if (!key || seen.has(key)) return;
        let v = value;
        if (isJson) {
            const trimmed = v.trim();
            if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
                try { v = JSON.parse(trimmed); } catch (_) { v = trimmed; }
            } else {
                v = trimmed;
            }
        }
        seen.add(key);
        fields.push({ key, value: v });
    };

    // 1. 严格 DSML 写法
    PARAM_DSML_RE.lastIndex = 0;
    let m;
    while ((m = PARAM_DSML_RE.exec(body)) !== null) {
        const key = readAttr(m[1], 'name');
        const isString = readAttr(m[1], 'string');
        push(key, m[2], isString !== null && String(isString).toLowerCase() === 'false');
    }

    // 2. 退化写法：闭合标签不是 </｜DSML｜ parameter>，而是 </maid> 之类
    PARAM_LOOSE_RE.lastIndex = 0;
    while ((m = PARAM_LOOSE_RE.exec(body)) !== null) {
        const key = readAttr(m[1], 'name');
        const isString = readAttr(m[1], 'string');
        push(key, m[2], isString !== null && String(isString).toLowerCase() === 'false');
    }

    // 3. XML 混写：<tool_name>VSearch</tool_name>
    PARAM_XML_RE.lastIndex = 0;
    while ((m = PARAM_XML_RE.exec(body)) !== null) {
        const key = m[1];
        // 跳过 DSML 自己的标签名与常见保留标签
        // TOOL_REQUEST 是模型把 <｜DSML｜ invoke> 与 VCP 块标签混写时留下的，
        // 它不是参数，而是下一个调用的边界，不能当参数吞进来。
        if (/^(DSML|parameter|invoke|calls|tool_calls|TOOL_REQUEST|END_TOOL_REQUEST)$/i.test(key)) continue;
        push(key, m[2], false);
    }

    return fields;
}

/**
 * 把单个 invoke 块翻译成 VCP 工具请求块。
 */
function convertInvoke(invokeAttrs, body) {
    let toolName = readAttr(invokeAttrs, 'name');
    if (!toolName || !toolName.trim()) return null;
    toolName = toolName.trim();

    const fields = extractParams(body);

    // invoke name 被写坏成 "TOOL_REQUEST" 时，工具名只能从参数里取。
    if (/^TOOL_REQUEST$/i.test(toolName)) {
        const declared = fields.find((f) => f.key === 'tool_name');
        if (!declared || !declared.value.trim()) return null;
        toolName = declared.value.trim();
    }

    if (fields.length === 0) return null;

    const lines = [VCP_START];
    lines.push(buildField('tool_name', toolName));

    let hasReal = false;
    for (const f of fields) {
        // 与结构重复的 tool_name 跳过；但若 invoke name 是坏的，上面已经用它定过名了。
        if (f.key === 'tool_name') continue;
        hasReal = true;
        lines.push(buildField(f.key, f.value));
    }
    // 除 tool_name 外一个参数都没有的块无法执行，丢弃
    if (!hasReal) return null;

    lines.push(VCP_END);
    return lines.join('\n');
}

/**
 * 扫描并翻译一个 DSML 块。
 * 闭合标签可能缺失，此时按「下一个 invoke 开标 / 文本末尾」切分，
 * 这样即使模型没写 </｜DSML｜ invoke> 也能把已写完整的调用救回来。
 */
// 模型把 DSML 与 VCP 块标签混写时，第二个及之后的调用会退化成裸 <TOOL_REQUEST>。
// 这种裸标签同样是一次调用的开始，必须当作 invoke 边界切分，
// 否则前一个 invoke 的 body 会一路吞到文本末尾，把后续调用变成它的参数。
const BARE_INVOKE_RE = /<\s*TOOL_REQUEST\s*>/gi;

function convertBlock(blockBody) {
    const out = [];
    const marks = [];
    INVOKE_OPEN_RE.lastIndex = 0;
    BARE_INVOKE_RE.lastIndex = 0;

    let m;
    while ((m = INVOKE_OPEN_RE.exec(blockBody)) !== null) {
        marks.push({ attrs: m[1], start: m.index, bodyStart: m.index + m[0].length, bare: false });
    }
    while ((m = BARE_INVOKE_RE.exec(blockBody)) !== null) {
        marks.push({ attrs: '', start: m.index, bodyStart: m.index + m[0].length, bare: true });
    }
    // 两种开标交错出现时按位置重排，保证切分顺序与正文一致
    marks.sort((a, b) => a.start - b.start);
    if (marks.length === 0) return out;

    INVOKE_CLOSE_RE.lastIndex = 0;
    const closes = [];
    while ((m = INVOKE_CLOSE_RE.exec(blockBody)) !== null) {
        closes.push({ index: m.index, end: m.index + m[0].length });
    }

    for (let i = 0; i < marks.length; i += 1) {
        const cur = marks[i];
        const nextStart = (i + 1 < marks.length) ? marks[i + 1].start : blockBody.length;

        // 优先找这个 invoke 之后、下一个 invoke 之前的闭标
        let bodyEnd = nextStart;
        for (const c of closes) {
            if (c.index >= cur.bodyStart && c.index < nextStart) {
                bodyEnd = c.index;
                break;
            }
        }

        const body = blockBody.slice(cur.bodyStart, bodyEnd);
        // 裸 <TOOL_REQUEST> 没有 name 属性，工具名只能从参数的 tool_name 取，
        // 这里补一个与「invoke name 被写坏」完全相同的处理路径。
        const attrs = cur.bare ? 'name="TOOL_REQUEST"' : cur.attrs;
        const converted = convertInvoke(attrs, body);
        if (converted) out.push(converted);
    }
    return out;
}

/**
 * 正文里是否存在原生 <tool_call> 块。
 * 先做子串早退，绝大多数正文不含 'tool_call'，避免无谓的正则扫描。
 */
function hasToolCallTag(content) {
    if (!content || typeof content !== 'string') return false;
    if (content.indexOf('tool_call') === -1) return false;
    TC_OPEN_RE.lastIndex = 0;
    const hit = TC_OPEN_RE.test(content);
    TC_OPEN_RE.lastIndex = 0;
    return hit;
}

/**
 * 从 <tool_call> 块体里抽裸行参数（key: value / key：value，支持续行）。
 * @param {string} body
 * @returns {Array<{key: string, value: string}>}
 */
function parseBareParams(body) {
    const out = [];
    let cur = null;
    for (const line of String(body).split(/\r?\n/)) {
        const m = TC_PARAM_LINE_RE.exec(line);
        if (m) {
            if (cur) out.push(cur);
            cur = { key: m[1], value: m[2] };
        } else if (cur && line.trim()) {
            // 续行属于上一个参数的多行长值
            cur.value += '\n' + line.replace(/[ \t]+$/, '');
        } else if (cur) {
            cur.value += '\n';
        }
    }
    if (cur) out.push(cur);
    return out;
}

/**
 * 把单个 <tool_call> 块体翻译成 VCP 标准工具请求块。
 * 工具名优先取 <tool_name>，其次 <function=Name>，最后取参数里的 tool_name。
 * 除 tool_name 外没有真实参数的块无法执行，返回 null（避免产生空调用）。
 */
function convertToolCallBlock(body) {
    let text = String(body);
    let toolName = null;

    const nm = TC_NAME_RE.exec(text);
    if (nm) {
        toolName = nm[1].trim();
        text = text.replace(TC_NAME_RE, '');
    }
    if (!toolName) {
        const fn = /<\s*function\s*=\s*([A-Za-z_][\w.-]*)\s*>/i.exec(text);
        if (fn) {
            toolName = fn[1].trim();
            text = text.replace(fn[0], '');
        }
    }

    const params = parseBareParams(text);

    if (!toolName) {
        const declared = params.find((p) => p.key === 'tool_name' && p.value.trim());
        if (declared) toolName = declared.value.trim();
    }
    if (!toolName) return null;

    const real = params.filter((p) => p.key !== 'tool_name');
    if (real.length === 0) return null;

    const lines = [VCP_START, buildField('tool_name', toolName)];
    for (const p of real) lines.push(buildField(p.key, p.value));
    lines.push(VCP_END);
    return lines.join('\n');
}

/**
 * 找出正文里所有 <tool_call> 区段。
 * 闭标缺失时切到下一个开标或文本末尾——模型常写一半就停，
 * 未闭合也要把已写完的参数救回来。
 * @returns {Array<{start: number, end: number, bodyStart: number, bodyEnd: number}>}
 */
function findToolCallRanges(content) {
    const opens = [];
    TC_OPEN_RE.lastIndex = 0;
    let om;
    while ((om = TC_OPEN_RE.exec(content)) !== null) {
        opens.push({ start: om.index, bodyStart: om.index + om[0].length });
    }
    TC_OPEN_RE.lastIndex = 0;

    const ranges = [];
    for (let i = 0; i < opens.length; i += 1) {
        const cur = opens[i];
        const nextStart = i + 1 < opens.length ? opens[i + 1].start : content.length;

        TC_CLOSE_RE.lastIndex = cur.bodyStart;
        const cm = TC_CLOSE_RE.exec(content);
        let end = nextStart;
        let bodyEnd = nextStart;
        if (cm && cm.index < nextStart) {
            end = cm.index + cm[0].length;
            bodyEnd = cm.index;
        }
        ranges.push({ start: cur.start, end, bodyStart: cur.bodyStart, bodyEnd });
    }
    TC_CLOSE_RE.lastIndex = 0;
    return ranges;
}

/**
 * 把正文中所有 <tool_call> 块翻译成 VCP 标准块。
 * @returns {{ text: string, converted: number }}
 */
function convertAllToolCalls(content) {
    if (!hasToolCallTag(content)) return { text: content, converted: 0 };
    const ranges = findToolCallRanges(content);
    if (ranges.length === 0) return { text: content, converted: 0 };

    let result = '';
    let cursor = 0;
    let converted = 0;
    for (const r of ranges) {
        const block = convertToolCallBlock(content.slice(r.bodyStart, r.bodyEnd));
        result += content.slice(cursor, r.start);
        if (block) {
            result += block;
            converted += 1;
        }
        cursor = r.end;
    }
    result += content.slice(cursor);

    if (converted === 0) return { text: content, converted: 0 };
    return { text: result, converted };
}

/**
 * 剥掉正文中所有 <tool_call> 区段（本轮已执行过标准块时用于去重）。
 * @returns {{ text: string, removed: number }}
 */
function stripAllToolCalls(content) {
    if (!hasToolCallTag(content)) return { text: content, removed: 0 };
    const ranges = findToolCallRanges(content);
    if (ranges.length === 0) return { text: content, removed: 0 };

    let result = '';
    let cursor = 0;
    for (const r of ranges) {
        result += content.slice(cursor, r.start);
        cursor = r.end;
    }
    result += content.slice(cursor);
    result = result.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');
    return { text: result, removed: ranges.length };
}

/**
 * 正文里是否存在 DSML 工具调用块。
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
 * 正文里是否已经存在 VCP 标准工具请求块。
 * 用于判断 DSML 段是「唯一的工具表达」还是「重复补写」。
 *
 * 必须排除 DSML 区段内部的字面量：参数值本身可能就含 <<<[TOOL_REQUEST]>>>，
 * 那是待搜索的文本，不是一次真实的工具调用。不排除会把这种正文误判成
 * 「已有标准块」，进而在 adapt() 里走剥离分支，把整段调用直接丢掉。
 */
function hasStandardToolBlock(content) {
    if (!content || typeof content !== 'string') return false;
    if (content.indexOf(VCP_START) === -1) return false;

    const ranges = findDsmlRanges(content);
    if (ranges.length === 0) return true;

    let cursor = 0;
    for (const r of ranges) {
        if (content.slice(cursor, r.start).indexOf(VCP_START) !== -1) return true;
        cursor = r.end;
    }
    return content.slice(cursor).indexOf(VCP_START) !== -1;
}

/**
 * 找出正文里所有 DSML 区段的范围（从块开标到闭标或文本末尾）。
 * @returns {Array<{start: number, end: number}>}
 */
function findDsmlRanges(content) {
    const ranges = [];
    BLOCK_OPEN_RE.lastIndex = 0;
    let om;
    while ((om = BLOCK_OPEN_RE.exec(content)) !== null) {
        const start = om.index;
        const bodyStart = start + om[0].length;

        // 闭标可能不存在；不存在就吞到文本末尾
        BLOCK_CLOSE_RE.lastIndex = bodyStart;
        const cm = BLOCK_CLOSE_RE.exec(content);
        const end = cm ? cm.index + cm[0].length : content.length;

        ranges.push({ start, end });
        BLOCK_OPEN_RE.lastIndex = end;
    }
    BLOCK_OPEN_RE.lastIndex = 0;
    return ranges;
}

/**
 * 把正文中的 DSML 块翻译成 VCP 标准工具请求块。
 * 不用关心块是否闭合：未闭合时尽量救回已写完的 invoke。
 *
 * @param {string} content
 * @returns {{ text: string, converted: number }}
 */
function convertAll(content) {
    if (!content || typeof content !== 'string') return { text: content, converted: 0 };
    if (!hasDsmlCall(content)) return { text: content, converted: 0 };

    const ranges = findDsmlRanges(content);
    if (ranges.length === 0) return { text: content, converted: 0 };

    let result = '';
    let cursor = 0;
    let converted = 0;

    for (const r of ranges) {
        const bodyStart = content.indexOf('>', r.start) + 1;
        const body = content.slice(bodyStart, r.end);
        const blocks = convertBlock(body);
        if (blocks.length === 0) continue;

        result += content.slice(cursor, r.start);
        result += blocks.join('\n');
        converted += blocks.length;
        cursor = r.end;
    }

    if (converted === 0) return { text: content, converted: 0 };
    result += content.slice(cursor);
    return { text: result, converted };
}

/**
 * 剥掉正文中所有 DSML 区段（用于已经执行过工具、剩下的只是重复补写的情况）。
 *
 * @param {string} content
 * @returns {{ text: string, removed: number }}
 */
function stripAll(content) {
    if (!content || typeof content !== 'string') return { text: content, removed: 0 };
    if (!hasDsmlCall(content)) return { text: content, removed: 0 };

    const ranges = findDsmlRanges(content);
    if (ranges.length === 0) return { text: content, removed: 0 };

    let result = '';
    let cursor = 0;
    for (const r of ranges) {
        result += content.slice(cursor, r.start);
        cursor = r.end;
    }
    result += content.slice(cursor);

    // 剥完可能留下成片的空行，收敛成最多两个
    result = result.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');
    return { text: result, removed: ranges.length };
}

/**
 * 主入口：按「是否已有标准工具块」决定转换还是剥离。
 *
 * @param {string} content
 * @returns {{ text: string, converted: number, stripped: number }}
 */
function adapt(content) {
    if (!content || typeof content !== 'string') {
        return { text: content, converted: 0, stripped: 0 };
    }

    // 去重判定必须针对「原始正文」，不能用转换后的文本：
    // <tool_call> 一旦被转换就会产生标准块，若拿转换结果去判 DSML，
    // 会把本来互不重复的两段（一个 tool_call + 一段 DSML）误判成
    // 「DSML 是重复补写」而整段剥掉，等于丢掉一次真实调用。
    const standardInSource = hasStandardToolBlock(content);

    let text = content;
    let converted = 0;
    let stripped = 0;

    // 先处理原生 <tool_call> 漂移，再走 DSML 原有逻辑——两者可能出现在同一轮里。
    if (hasToolCallTag(content)) {
        if (standardInSource) {
            const s = stripAllToolCalls(content);
            text = s.text;
            stripped += s.removed;
        } else {
            const c = convertAllToolCalls(content);
            text = c.text;
            converted += c.converted;
        }
    }

    if (!hasDsmlCall(text)) {
        return { text, converted, stripped };
    }

    // 原始正文已有标准工具块 → DSML 是重复补写，剥离即可，免得同一批查询跑两遍。
    if (standardInSource) {
        const r = stripAll(text);
        return { text: r.text, converted, stripped: stripped + r.removed };
    }

    const r = convertAll(text);
    return { text: r.text, converted: converted + r.converted, stripped };
}

/**
 * 流式尾部判定用：正文里的 DSML 是否已经写完、可以中断上游了。
 *
 * 这里必须比 adapt() 严格：只要「能解析出一个调用」就可能只是第一个参数刚写完，
 * 后面还有参数在路上；此时若返回真，上层会提前截断流，把写了一半的调用吃掉。
 * 所以流式判定额外要求存在闭合标签（块闭标或 invoke 闭标），
 * 「没有闭合标签」的宽容解析只用于非流式路径（parse / inspectTextToolCalls）。
 */
function hasParsableDsmlCall(content) {
    if (!hasDsmlCall(content)) return false;
    if (hasStandardToolBlock(content)) return false;

    // 没有任何闭合标签时，流可能还在继续写，不能接管
    BLOCK_CLOSE_RE.lastIndex = 0;
    const hasBlockClose = BLOCK_CLOSE_RE.test(content);
    BLOCK_CLOSE_RE.lastIndex = 0;
    INVOKE_CLOSE_RE.lastIndex = 0;
    const hasInvokeClose = INVOKE_CLOSE_RE.test(content);
    INVOKE_CLOSE_RE.lastIndex = 0;
    if (!hasBlockClose && !hasInvokeClose) return false;

    const ranges = findDsmlRanges(content);
    for (const r of ranges) {
        const bodyStart = content.indexOf('>', r.start) + 1;
        const body = content.slice(bodyStart, r.end);
        if (convertBlock(body).length > 0) return true;
    }
    return false;
}

module.exports = {
    hasDsmlCall,
    hasToolCallTag,
    hasStandardToolBlock,
    hasParsableDsmlCall,
    // 兼容旧调用方
    hasClosedDsmlCall: hasParsableDsmlCall,
    adapt,
    convertAll,
    convertAllToolCalls,
    stripAll,
    stripAllToolCalls,
    findDsmlRanges,
    findToolCallRanges,
    _internal: { convertBlock, convertToolCallBlock, parseBareParams, extractParams, buildField, needsEscape, readAttr }
};
