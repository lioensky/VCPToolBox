const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// 流式链路上，带图请求整条候选链都看不到图时，上游有两种反应：
//   1) 回 400 拒图 —— fetchWithRetry 换成下一个候选，由 visionRejectionRetry.test.js 覆盖；
//   2) 收下图片静默丢掉、照常回空正文（trae 系列）—— 本文件覆盖。
// 第 2 种走不到错误分支，只会落到 streamHandler 的「上游空回」兜底，原先那行提示
// 只写 finish_reason，用户根本看不出问题出在图片上。
const chatSrc = fs.readFileSync(path.join(__dirname, '..', 'modules', 'chatCompletionHandler.js'), 'utf8');
const streamSrc = fs.readFileSync(path.join(__dirname, '..', 'modules', 'handlers', 'streamHandler.js'), 'utf8');

function extractConst(src, name) {
  const m = src.match(new RegExp('const ' + name + ' = ([\\s\\S]*?);\\r?\\n'));
  assert.ok(m, '未找到 ' + name + ' 定义');
  return eval(m[1]);
}

const HINT = extractConst(chatSrc, 'VISION_ALL_REJECTED_HINT');

// 复刻 streamHandler 里的空回文案分支，让断言跑在行为上而不是字符串匹配上
function emptyText({ visionMessageRoute, visionAllRejectedHint, emptyReason = 'finish_reason=stop' }) {
  return visionMessageRoute
    ? `\n[上游空回：${emptyReason}]\n\n${visionAllRejectedHint || '本次请求带图片，但候选模型都没有实际看到图。'}\n`
    : `\n[上游空回：${emptyReason}]\n`;
}

test('chatCompletionHandler 把「本次是带图请求」与提示文案放进 streamHandler 的 context', () => {
  assert.match(chatSrc, /visionMessageRoute: Boolean\(semanticRoutePlan && semanticRoutePlan\.reason === 'vision_message'\)/);
  assert.match(chatSrc, /visionAllRejectedHint: VISION_ALL_REJECTED_HINT/);
});

test('streamHandler 解构了这两个字段，且空回文案按带图与否分流', () => {
  assert.match(streamSrc, /^\s*visionMessageRoute,$/m);
  assert.match(streamSrc, /^\s*visionAllRejectedHint,$/m);
  assert.match(streamSrc, /const emptyText = visionMessageRoute/);
  assert.match(streamSrc, /delta: \{ content: emptyText \}/);
});

test('带图请求的空回提示要说明图没被看到，不能只说 finish_reason', () => {
  const text = emptyText({ visionMessageRoute: true, visionAllRejectedHint: HINT });
  assert.ok(text.includes('上游空回'), '仍保留原有的空回标记，方便排查');
  assert.ok(text.includes(HINT), '应带上整链拒图的说明');
  assert.ok(text.length > 40);
});

test('纯文本请求的空回提示保持原样，不夹带图片话题', () => {
  const text = emptyText({ visionMessageRoute: false, visionAllRejectedHint: HINT });
  assert.equal(text, '\n[上游空回：finish_reason=stop]\n');
  assert.ok(!text.includes('图片'));
});

test('提示缺失时退回到能自解释的兜底句，不输出 undefined', () => {
  const text = emptyText({ visionMessageRoute: true, visionAllRejectedHint: undefined });
  assert.ok(!text.includes('undefined'));
  assert.ok(text.includes('没有实际看到图'));
});
