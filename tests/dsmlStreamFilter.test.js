'use strict';

const test = require('node:test');
const assert = require('node:assert');
const DsmlStreamFilter = require('../modules/vcpLoop/dsmlStreamFilter');
const ToolCallParser = require('../modules/vcpLoop/toolCallParser');

const DSML = [
  '<｜DSML｜ calls>',
  '<｜DSML｜ invoke name="VSearch">',
  '<｜DSML｜ parameter name="SearchTopic" string="true">测试查询</｜DSML｜ parameter>',
  '<｜DSML｜ parameter name="SearchMode" string="true">tavily</｜DSML｜ parameter>',
  '</｜DSML｜ invoke>',
  '</｜DSML｜ calls>'
].join('\n');

function feed(filter, text, chunkSize, hasStandard) {
  let out = '';
  for (let i = 0; i < text.length; i += chunkSize) {
    out += filter.push(text.slice(i, i + chunkSize), hasStandard);
  }
  return out;
}

test('整块到达：本轮无标准块时转成标准工具块', () => {
  const f = new DsmlStreamFilter();
  const out = f.push(DSML, false) + f.flush();
  assert.ok(out.includes('<<<[TOOL_REQUEST]>>>'), '应转成标准块');
  assert.ok(!out.includes('DSML'), '不应残留 DSML');
  assert.strictEqual(f.stats.converted, 1);
  assert.strictEqual(f.stats.dropped, 0);
});

test('整块到达：本轮已有标准块时丢弃', () => {
  const f = new DsmlStreamFilter();
  const out = f.push(DSML, true) + f.flush();
  assert.strictEqual(out, '');
  assert.strictEqual(f.stats.dropped, 1);
  assert.strictEqual(f.stats.converted, 0);
});

test('前置与后置正文保留，只扣 DSML', () => {
  const f = new DsmlStreamFilter();
  const out = f.push('前面。' + DSML + '后面。', true) + f.flush();
  assert.strictEqual(out, '前面。后面。');
});

test('逐字符喂入也能正确丢弃（分片边界最极端）', () => {
  const f = new DsmlStreamFilter();
  const out = feed(f, DSML, 1, true) + f.flush();
  assert.strictEqual(out, '');
  assert.strictEqual(f.stats.dropped, 1);
});

test('标记被切成两半时仍能识别', () => {
  const f = new DsmlStreamFilter();
  const first = f.push('正文<｜DS', true);
  assert.strictEqual(first, '正文', '半截标记必须扣住不能放行');
  const rest = f.push('ML｜ calls>x</｜DSML｜ calls>尾巴', true);
  assert.ok(!rest.includes('DSML'));
  assert.ok(rest.startsWith('尾巴'));
});

test('随机分片二十次都正确', () => {
  for (let trial = 0; trial < 20; trial++) {
    const f = new DsmlStreamFilter();
    let out = '';
    let pos = 0;
    while (pos < DSML.length) {
      const n = 1 + Math.floor(Math.random() * 9);
      out += f.push(DSML.slice(pos, pos + n), true);
      pos += n;
    }
    out += f.flush();
    assert.strictEqual(out, '', `第 ${trial} 次残留：${out.slice(0, 60)}`);
  }
});

test('普通 HTML 标签原样透传', () => {
  const f = new DsmlStreamFilter();
  const text = '<div class="a">文本</div><br/><span>结束</span>';
  assert.strictEqual(feed(f, text, 1, false) + f.flush(), text);
});

test('数学比较符号不被误吞', () => {
  const f = new DsmlStreamFilter();
  const text = '当 a<b 且 c>d 时，还有 x<y。';
  assert.strictEqual(feed(f, text, 1, false) + f.flush(), text);
});

test('未闭合但能解析出调用的 DSML：flush 时转成标准块', () => {
  const f = new DsmlStreamFilter();
  // 用字符串切片取前两块，避免依赖正则
  const half = DSML.split('</｜DSML｜ calls>')[0];
  const out = f.push(half, false) + f.flush();
  assert.ok(!out.includes('DSML'), '不应残留原始标记，实际：' + out.slice(0, 80));
  assert.ok(out.includes('<<<[TOOL_REQUEST]>>>'), '应转成标准块');
  assert.strictEqual(f.stats.converted, 1);
});

test('未闭合且解析不出调用的 DSML：flush 时整段丢弃', () => {
  const f = new DsmlStreamFilter();
  const out = f.push('<｜DSML｜ calls>', true) + f.flush();
  assert.strictEqual(out, '', '半截协议不应漏给用户');
  assert.strictEqual(f.stats.dropped, 1);
});

test('连续两块都丢弃', () => {
  const f = new DsmlStreamFilter();
  const out = f.push(DSML + '\n' + DSML, true) + f.flush();
  // 两块之间的空白会被放行，这是刻意的：只扣 DSML 本身，不动正文里的排版。
  assert.strictEqual(out.trim(), '');
  assert.ok(!out.includes('DSML'), '不应残留任何 DSML 标记');
  assert.strictEqual(f.stats.dropped, 2);
});

test('纯正文逐字符透传零改动', () => {
  const f = new DsmlStreamFilter();
  const text = '这是一段普通回答，包含标点、数字 123 与换行\n第二行。';
  assert.strictEqual(feed(f, text, 1, false) + f.flush(), text);
});

test('转成标准块后能被打包器解析', () => {
  const f = new DsmlStreamFilter();
  const out = f.push('说明文字。\n' + DSML, false) + f.flush();
  const calls = ToolCallParser.parse(out);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].name, 'VSearch');
  assert.strictEqual(calls[0].args.SearchTopic, '测试查询');
});

test('enabled=false 时完全透传', () => {
  const f = new DsmlStreamFilter({ enabled: false });
  assert.strictEqual(f.push(DSML, true), DSML);
});
