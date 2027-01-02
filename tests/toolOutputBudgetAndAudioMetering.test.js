'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const contextBudget = require('../modules/contextBudget');
const finalContextStore = require('../modules/finalContextStore');

test('#821: WAV wrapped in image_url is excluded from image count and metered separately from PNG in contextBudget and finalContextStore', () => {
  const wavBase64 = Buffer.alloc(128 * 1024, 0x52).toString('base64');
  const pngBase64 = Buffer.alloc(8 * 1024, 0x89).toString('base64');
  const wavPart = { type: 'image_url', image_url: { url: `data:audio/wav;base64,${wavBase64}` } };
  const pngPart = { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } };

  // countImageParts excludes audio/wav: audio-only request updates model long-term ratio, whereas image-only PNG skips long-term calibration
  contextBudget.resetModelRatios();
  const audioGuard = contextBudget.createBudgetGuard({ limit: 100000, model: 'audio-test-m', mode: 'observe' });
  const audioBody = { messages: [{ role: 'user', content: [{ type: 'text', text: '语音'.repeat(1500) }, wavPart] }] };
  audioGuard.noteRequest(audioBody);
  audioGuard.noteUsage({ prompt_tokens: 3800 }, 'audio-test-m');
  const nextAudioGuard = contextBudget.createBudgetGuard({ limit: 100000, model: 'audio-test-m', mode: 'observe' });
  assert.notEqual(nextAudioGuard.scale(1000), 1000, 'audio-only request must not be misclassified as image-heavy');
  contextBudget.resetModelRatios();

  const audioMsgTokens = contextBudget.estimateMessageTokens({ role: 'user', content: [wavPart] });
  const imageMsgTokens = contextBudget.estimateMessageTokens({ role: 'user', content: [pngPart] });
  assert.equal(imageMsgTokens, 765 + 4);
  assert.notEqual(audioMsgTokens, imageMsgTokens);

  finalContextStore.setLastFinalContext({
    model: 'gemini-2.5-pro',
    messages: [{ role: 'user', content: [wavPart, pngPart] }]
  });
  const snap = finalContextStore.getLastFinalContext();
  const summarizedParts = snap.summary.blocks[0].parts;
  assert.equal(summarizedParts[0].note, '[多模态附件：音频]');
  assert.equal(summarizedParts[1].note, '[多模态附件：图片]');
});

test('#859: FileOperator ReadFile caps single-line 1.6MB minified text and ContextBudget slimOversizedLatestToolResults bounds gigantic latest tool slot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-fo-859-'));
  try {
    const giantJsonPath = path.join(tmpDir, 'history.json');
    const line = '{"msg":"' + 'x'.repeat(100000) + '"}';
    fs.writeFileSync(giantJsonPath, Array.from({ length: 16 }, () => line).join('\n'), 'utf8');

    const pluginResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'Plugin', 'FileOperator', 'FileOperator.js')], {
        env: { ...process.env, ALLOWED_DIRECTORIES: tmpDir, MAX_TEXT_RETURN_CHARS: '50000' }
      });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('close', code => {
        if (code !== 0) return reject(new Error(err || `exit ${code}`));
        resolve(JSON.parse(out));
      });
      child.stdin.end(JSON.stringify({ command: 'ReadFile', filePath: giantJsonPath, lines: 'tail:60' }));
    });

    assert.equal(pluginResult.status, 'success');
    const payload = typeof pluginResult.result === 'string' ? JSON.parse(pluginResult.result) : pluginResult.result;
    assert.equal(payload.details.textTruncation.truncated, true);
    assert.equal(payload.details.textTruncation.mode, 'tail');
    assert.equal(payload.details.textTruncation.limitChars, 50000);
    assert.ok(payload.content[1].text.length < 52000, `expected bounded text, got ${payload.content[1].text.length}`);

    const messages = [
      { role: 'user', content: '读取大文件' },
      { role: 'assistant', content: '调用工具' },
      { role: 'tool', tool_call_id: 'call_1', content: 'H'.repeat(300000) }
    ];
    const guard = contextBudget.createBudgetGuard({ limit: 30000, mode: 'enforce' });
    assert.equal(contextBudget.slimToFit(messages, 2, () => guard.check({ messages }, 'tool_loop', { silent: true }).over), 0);
    assert.equal(guard.check({ messages }, 'tool_loop', { silent: true }).over, true);

    const fallbackSlimmed = contextBudget.slimOversizedLatestToolResults(messages, 2, () => guard.check({ messages }, 'tool_loop', { silent: true }).over);
    assert.ok(fallbackSlimmed >= 1);
    assert.equal(guard.check({ messages }, 'tool_loop', { silent: true }).over, false);
    assert.ok(messages[2].content.length > 20000 && messages[2].content.length < 40000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
