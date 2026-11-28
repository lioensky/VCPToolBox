const { test } = require('node:test');
const assert = require('node:assert');

// 只取常量，不启动 handler（构造它需要完整 config 与插件管理器）
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'modules', 'chatCompletionHandler.js'), 'utf8');

function extractConst(name) {
  const re = new RegExp('const ' + name + ' = ([\\s\\S]*?);\\r?\\n');
  const m = src.match(re);
  assert.ok(m, '未找到 ' + name + ' 定义');
  return eval(m[1]);
}

const PATTERN = extractConst('VISION_REJECTION_PATTERN');
const HINT = extractConst('VISION_ALL_REJECTED_HINT');

function hits(text) {
  // 每次用新正则，避免 /g 标志的 lastIndex 状态污染
  return new RegExp(PATTERN.source, PATTERN.flags.replace('g', '')).test(text);
}

test('识别 ModelArts 的 image_url 不支持报错', () => {
  const body = JSON.stringify({
    error: { code: 'ModelArts.81001', message: "request param validation error, Value error, message[0].content[1] has unsupported content type: 'image_url', only supported type(s): 'text'." }
  });
  assert.equal(hits(body), true);
});

test('识别魔搭的图片格式非法报错', () => {
  assert.equal(hits('{"error":{"message":"invalid image format: not a valid image URL or base64 data"}}'), true);
  assert.equal(hits('{"error":{"code":"ModelArts.81001","message":"invalid base64 url"}}'), true);
  assert.equal(hits('{"error":{"message":"The image format is illegal and cannot be opened"}}'), true);
});

test('识别 workbuddy 的中文拒图提示', () => {
  assert.equal(hits('您似乎没有附加图片，请重新上传。'), true);
  assert.equal(hits('没有收到图片'), true);
});

test('普通参数错误与超长上下文不触发，避免白跑整条候选链', () => {
  assert.equal(hits('{"error":{"message":"max_tokens is too large"}}'), false);
  assert.equal(hits('{"error":{"message":"context length exceeded"}}'), false);
  assert.equal(hits('{"error":{"code":"ModelArts.81001","message":"request param validation error, Value error, message[0].role is invalid"}}'), false);
  assert.equal(hits(''), false);
});

test('整链失败提示可读且不含上游原文', () => {
  assert.ok(HINT.length > 20);
  assert.ok(!/ModelArts|base64|upstream_error|HTTP 400/.test(HINT));
});

test('400 拒图只有在存在备胎时才进重试码', () => {
  // 复刻 fetchWithRetry 内的判定条件，防止有人把 candidates.length > 1 去掉
  assert.match(src, /response\.status === 400 && Array\.isArray\(modelFallbackCandidates\) && modelFallbackCandidates\.length > 1/);
  const condition = (status, candidates) => status === 400 && Array.isArray(candidates) && candidates.length > 1;
  assert.equal(condition(400, ['a', 'b']), true);
  assert.equal(condition(400, ['a']), false);
  assert.equal(condition(400, null), false);
  assert.equal(condition(401, ['a', 'b']), false);
});

test('流式错误分支在视觉整链失败时使用可读文案', () => {
  assert.match(src, /semanticRoutePlan\.reason === 'vision_message'/);
  assert.match(src, /visionAllRejected/);
});
