const { test } = require('node:test');
const assert = require('node:assert');

// 只读源码做静态断言，不构造 ChatCompletionHandler（需要完整 config 与插件管理器）。
// 与 visionRejectionRetry.test.js 保持同一范式。
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'modules', 'chatCompletionHandler.js'), 'utf8');

// 复刻 fetchWithRetry 内的判定条件，用于验证语义边界。
// 若实现改动而本函数未同步，下面「与源码一致」的断言会失败。
function retriesOnStatus(status, candidates) {
  const balanceExhaustedWithFallback = status === 402
    && Array.isArray(candidates)
    && candidates.length > 1;
  return status === 500 || status === 502 || status === 503 || status === 504
    || status === 429 || balanceExhaustedWithFallback;
}

test('402 在有可切换候选时进入重试', () => {
  assert.equal(retriesOnStatus(402, ['model-a', 'model-b']), true);
  assert.equal(retriesOnStatus(402, ['a', 'b', 'c']), true);
});

test('402 在无备胎时不重试，避免重试同一张已欠费的模型', () => {
  assert.equal(retriesOnStatus(402, ['only-model']), false);
  assert.equal(retriesOnStatus(402, []), false);
  assert.equal(retriesOnStatus(402, null), false);
  assert.equal(retriesOnStatus(402, undefined), false);
});

test('既有重试码行为不变', () => {
  for (const status of [500, 502, 503, 504, 429]) {
    assert.equal(retriesOnStatus(status, null), true, `${status} 应仍然重试`);
    assert.equal(retriesOnStatus(status, ['only']), true, `${status} 单模型也应重试`);
  }
});

test('其它状态码不因本次改动进入重试', () => {
  for (const status of [200, 400, 401, 403, 404, 413, 418, 422, 501]) {
    assert.equal(retriesOnStatus(status, ['a', 'b']), false, `${status} 不应重试`);
  }
});

test('源码中 402 判定确实带备胎保护', () => {
  // 防止有人把 candidates.length > 1 的保护去掉，退回「单模型也盲目重试」
  assert.match(
    src,
    /response\.status === 402\s*\n?\s*&&\s*Array\.isArray\(modelFallbackCandidates\)\s*\n?\s*&&\s*modelFallbackCandidates\.length > 1/,
  );
});

test('源码中 402 经变量并入 shouldRetryStatus，不是直接硬编码', () => {
  assert.match(src, /const balanceExhaustedWithFallback = response\.status === 402/);
  assert.match(src, /let shouldRetryStatus = [\s\S]*?balanceExhaustedWithFallback;/);
});
