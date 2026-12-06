'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const adapter = require('../modules/vcpLoop/dsmlCallAdapter');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');
const protocolCorrection = require('../modules/vcpLoop/protocolCorrection');

const BLOCK_OPEN = '<\uFF5CDSML\uFF5C calls>';
const BLOCK_CLOSE = '</\uFF5CDSML\uFF5C calls>';
const INVOKE = (name) => `<\uFF5CDSML\uFF5C invoke name="${name}">`;
const INVOKE_END = '</\uFF5CDSML\uFF5C invoke>';
const PARAM = (key, value, type = 'true') =>
    `<\uFF5CDSML\uFF5C parameter name="${key}" string="${type}">${value}</\uFF5CDSML\uFF5C parameter>`;

function buildBlock(invokes) {
    return [BLOCK_OPEN, ...invokes, BLOCK_CLOSE].join('\n');
}

test('hasDsmlCall: 只含 DSML 字样的普通散文不触发', () => {
    assert.equal(adapter.hasDsmlCall('DSML 是 DeepSeek 的标记语言。'), false);
    assert.equal(adapter.hasDsmlCall(''), false);
    assert.equal(adapter.hasDsmlCall(null), false);
    assert.equal(adapter.hasDsmlCall(123), false);
});

test('hasDsmlCall: 官方写法 tool_calls 与实测写法 calls 都识别', () => {
    assert.equal(adapter.hasDsmlCall('<\uFF5CDSML\uFF5C tool_calls>\n</\uFF5CDSML\uFF5C tool_calls>'), true);
    assert.equal(adapter.hasDsmlCall(buildBlock([])), true);
});

test('hasDsmlCall: 半角竖线与标记内空格也接受', () => {
    assert.equal(adapter.hasDsmlCall('<|DSML| calls>\n</|DSML| calls>'), true);
    assert.equal(adapter.hasDsmlCall('<｜DSML｜calls>'), true);
    assert.equal(adapter.hasDsmlCall('< ｜ DSML ｜ calls >'), true);
});

test('hasClosedDsmlCall: 未闭合的块不算完成', () => {
    const unclosed = [BLOCK_OPEN, INVOKE('VSearch'), PARAM('SearchTopic', '测试')].join('\n');
    assert.equal(adapter.hasDsmlCall(unclosed), true);
    assert.equal(adapter.hasClosedDsmlCall(unclosed), false);
    assert.equal(adapter.hasClosedDsmlCall(buildBlock([])), true);
});

test('adapt: 单个 invoke 翻成标准 VCP 块，正文原样保留', () => {
    const text = `这是正文。\n\n${buildBlock([
        INVOKE('VSearch'),
        PARAM('SearchTopic', '关键词'),
        INVOKE_END
    ])}`;
    const { text: out, converted } = adapter.adapt(text);

    assert.equal(converted, 1);
    assert.ok(out.startsWith('这是正文。\n\n<<<[TOOL_REQUEST]>>>'));
    assert.ok(out.includes('tool_name:「始」VSearch「末」'));
    assert.ok(out.includes('SearchTopic:「始」关键词「末」'));
    assert.ok(out.endsWith('<<<[END_TOOL_REQUEST]>>>'));

    const calls = ToolCallParser.parse(out);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'VSearch');
    assert.equal(calls[0].args.SearchTopic, '关键词');
});

test('adapt: 多个 invoke 翻成多个独立块', () => {
    const text = buildBlock([
        INVOKE('VSearch'), PARAM('SearchTopic', '一'), INVOKE_END,
        INVOKE('VSearch'), PARAM('SearchTopic', '二'), INVOKE_END,
        INVOKE('UrlFetch'), PARAM('url', 'https://example.com'), INVOKE_END
    ]);
    const { text: out, converted } = adapter.adapt(text);

    assert.equal(converted, 3);
    const calls = ToolCallParser.parse(out);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(c => c.name), ['VSearch', 'VSearch', 'UrlFetch']);
    assert.deepEqual(calls.map(c => c.args.SearchTopic || c.args.url), ['一', '二', 'https://example.com']);
});

test('adapt: 保留块外的前后正文', () => {
    const text = `开头说明。\n${buildBlock([INVOKE('VSearch'), PARAM('q', 'x'), INVOKE_END])}\n结尾说明。`;
    const { text: out } = adapter.adapt(text);
    assert.ok(out.startsWith('开头说明。\n'));
    assert.ok(out.endsWith('\n结尾说明。'));
    assert.equal(ToolCallParser.parse(out).length, 1);
    assert.equal(out.match(/<<<\[TOOL_REQUEST\]>>>/g).length, 1);
});

test('adapt: invoke 缺 name 的属性时跳过该块，其余照转', () => {
    const text = buildBlock([
        INVOKE(''), PARAM('q', '坏块'), INVOKE_END,
        INVOKE('VSearch'), PARAM('q', '好块'), INVOKE_END
    ]);
    const { converted } = adapter.adapt(text);
    assert.equal(converted, 1);
});

test('adapt: 完全没有参数值的 invoke 不产出块', () => {
    const text = buildBlock([INVOKE('VSearch'), INVOKE_END]);
    assert.equal(adapter.adapt(text).converted, 0);
});

test('adapt: 未闭合的块也尽量救回已写出完整的 invoke', () => {
    const text = [BLOCK_OPEN, INVOKE('VSearch'), PARAM('q', '截断测试'), INVOKE_END].join('\n');
    const { converted, text: out } = adapter.adapt(text);
    assert.equal(converted, 1);
    assert.equal(ToolCallParser.parse(out)[0].args.q, '截断测试');
});

test('adapt: 参数值内含协议字面量时走 ESCAPE 通道，值原样还原', () => {
    const tricky = '前 <<<[TOOL_REQUEST]>>> 「始」「末」后';
    const text = buildBlock([INVOKE('VSearch'), PARAM('q', tricky), INVOKE_END]);
    const { text: out } = adapter.adapt(text);

    // 值里出现协议字面量时必须用 ESCAPE 包裹，否则会把参数块或工具块提前切断
    assert.ok(out.includes('「始ESCAPE」'));

    const calls = ToolCallParser.parse(out);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.q, tricky);
});

test('adapt: 值里没有协议字面量时不额外加 ESCAPE', () => {
    const text = buildBlock([INVOKE('VSearch'), PARAM('q', '普通关键词'), INVOKE_END]);
    const out = adapter.adapt(text).text;
    assert.ok(out.includes('q:「始」普通关键词「末」'));
    assert.ok(!out.includes('ESCAPE'));
});

test('adapt: string="false" 的 JSON 字符串值去掉外层引号', () => {
    const text = buildBlock([
        INVOKE('Demo'), PARAM('name', '"带引号"', 'false'), PARAM('count', '5', 'false'), INVOKE_END
    ]);
    const calls = ToolCallParser.parse(adapter.adapt(text).text);
    assert.equal(calls[0].args.name, '带引号');
    assert.equal(calls[0].args.count, '5');
});

test('adapt: 参数里的冗余 tool_name 不与结构重复', () => {
    const text = buildBlock([
        INVOKE('VSearch'), PARAM('tool_name', 'VSearch'), PARAM('q', 'x'), INVOKE_END
    ]);
    const calls = ToolCallParser.parse(adapter.adapt(text).text);
    assert.equal(calls[0].name, 'VSearch');
    assert.equal(calls[0].args.tool_name, undefined);
    assert.equal(calls[0].args.q, 'x');
});

test('adapt: 保留 ink=mark_history 的语义', () => {
    const text = buildBlock([
        INVOKE('VSearch'), PARAM('q', 'x'), PARAM('ink', 'mark_history'), INVOKE_END
    ]);
    const calls = ToolCallParser.parse(adapter.adapt(text).text);
    assert.equal(calls[0].markHistory, true);
});

test('adapt: 没有 DSML 块时引用不变', () => {
    const plain = '普通回答，没有任何工具调用。';
    const r = adapter.adapt(plain);
    assert.equal(r.text, plain);
    assert.equal(r.converted, 0);
});

test('ToolCallParser.parse: 直接吃 DSML 正文也能解析', () => {
    const text = buildBlock([INVOKE('VSearch'), PARAM('q', '直接解析'), INVOKE_END]);
    const calls = ToolCallParser.parse(text);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.q, '直接解析');
});

test('ToolCallParser.endsWithCompleteToolRequest: 闭合块判完整，未闭合判不完整', () => {
    const closed = buildBlock([INVOKE('VSearch'), PARAM('q', 'x'), INVOKE_END]);
    const unclosed = [BLOCK_OPEN, INVOKE('VSearch'), PARAM('q', 'x')].join('\n');
    assert.equal(ToolCallParser.endsWithCompleteToolRequest(closed), true);
    assert.equal(ToolCallParser.endsWithCompleteToolRequest(unclosed), false);
});

test('inspectTextToolCalls: 转换后产出 validCalls 且记录 dsmlConverted', () => {
    const text = buildBlock([INVOKE('VSearch'), PARAM('SearchTopic', '集成测试'), INVOKE_END]);
    const r = protocolCorrection.inspectTextToolCalls(text, { ToolCallParser });

    assert.equal(r.dsmlConverted, 1);
    assert.equal(r.protocolErrors.length, 0);
    assert.equal(r.validCalls.length, 1);
    assert.equal(r.validCalls[0].name, 'VSearch');
    assert.equal(r.validCalls[0].args.SearchTopic, '集成测试');
});

test('inspectTextToolCalls: 普通文本不受影响，dsmlConverted 为 0', () => {
    const r = protocolCorrection.inspectTextToolCalls('普通回答', { ToolCallParser });
    assert.equal(r.dsmlConverted, 0);
    assert.equal(r.validCalls.length, 0);
});

test('inspectTextToolCalls: 已经写成标准 VCP 块时不做二次转换', () => {
    const standard = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」VSearch「末」\nq:「始」x「末」\n<<<[END_TOOL_REQUEST]>>>';
    const r = protocolCorrection.inspectTextToolCalls(standard, { ToolCallParser });
    assert.equal(r.dsmlConverted, 0);
    assert.equal(r.validCalls.length, 1);
});
