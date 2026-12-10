const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeChatOptions } = require('../modules/geminiContextImages');

function payload(model, urls) {
  return { body: JSON.stringify({ model, messages: [
    { role: 'user', content: 'history' },
    { role: 'user', content: urls.map(url => ({ type: 'image_url', image_url: { url, detail: 'high' } })) },
  ] }) };
}

test('Gemini context image policy', async t => {
  const original = process.env.GeminiContextImageLimit;
  t.after(() => {
    if (original === undefined) delete process.env.GeminiContextImageLimit;
    else process.env.GeminiContextImageLimit = original;
  });
  const invalid = 'data:image/png;base64,bm90YW5pbWFnZQ==';
  delete process.env.GeminiContextImageLimit;
  const disabled = payload('vendor/Gemini', [invalid]);
  assert.equal(await normalizeChatOptions(disabled), disabled);

  process.env.GeminiContextImageLimit = 'true';
  const other = payload('other', [invalid]);
  assert.equal(await normalizeChatOptions(other), other);
  const remote = payload('GEMINI', ['https://example.invalid/test.png', 'data:video/mp4;base64,AA==']);
  assert.equal(await normalizeChatOptions(remote), remote);

  const { default: sharp } = await import('sharp');
  async function png(width, height) {
    const buffer = await sharp({ create: { width, height, channels: 4, background: '#abcdef88' } }).png().toBuffer();
    return `data:image/png;base64,${buffer.toString('base64')}`;
  }
  const small = await png(48, 48);
  const compliant = payload('GEMINI', [small]);
  assert.equal(await normalizeChatOptions(compliant), compliant);

  const urls = [small, await png(2100, 2100), await png(4000, 100)];
  const input = payload('vendor/pre-GeMiNi-custom', urls);
  const result = await normalizeChatOptions(input);
  const parts = JSON.parse(result.body).messages[1].content;
  assert.equal(parts[0].image_url.url, small);
  for (const [i, expected] of [[1, [1448, 1448]], [2, [2560, 64]]]) {
    const data = parts[i].image_url.url.split(',')[1];
    const meta = await sharp(Buffer.from(data, 'base64')).metadata();
    assert.deepEqual([meta.width, meta.height], expected);
    assert.equal(meta.hasAlpha, true);
    assert.equal(parts[i].image_url.detail, 'high');
  }
  assert.equal(input.body, payload('vendor/pre-GeMiNi-custom', urls).body);
  assert.equal((await normalizeChatOptions(input)).body, result.body);
  assert.equal(await normalizeChatOptions(result), result);

  // Regression: NTQQ/WeChat JPEG saved with .png extension (data:image/png header wrapping JPEG bytes)
  const smallJpegBuf = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#123456' } }).jpeg().toBuffer();
  const largeJpegBuf = await sharp({ create: { width: 1440, height: 1842, channels: 3, background: '#654321' } }).jpeg().toBuffer();
  const disguisedSmall = `data:image/png;base64,${smallJpegBuf.toString('base64')}`;
  const disguisedLarge = `data:image/png;base64,${largeJpegBuf.toString('base64')}`;
  const healedPayload = await normalizeChatOptions(payload('vendor/Gemini-4', [disguisedSmall, disguisedLarge]));
  const healedParts = JSON.parse(healedPayload.body).messages[1].content;
  assert.equal(healedParts[0].image_url.url, `data:image/jpeg;base64,${smallJpegBuf.toString('base64')}`);
  assert.match(healedParts[1].image_url.url, /^data:image\/jpeg;base64,/);
  const healedLargeMeta = await sharp(Buffer.from(healedParts[1].image_url.url.split(',')[1], 'base64')).metadata();
  assert.equal(healedLargeMeta.format, 'jpeg');
  assert.ok(healedLargeMeta.width * healedLargeMeta.height <= 2097152);

  await assert.rejects(normalizeChatOptions(disabled));
});