const { createHash } = require('node:crypto');

const PIXELS = 2097152;
const EDGE = 2560;
const INLINE = /^data:image\/(jpeg|png|webp);base64,/i;
const SUPPORTED_INLINE_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif']);
const MAX_BASE64 = 4 * Math.ceil(32 * 1024 * 1024 / 3);
const CACHE_BYTES = 16 * 1024 * 1024;
const cache = new Map();
let bytes = 0;
let queued = 0;
let tail = Promise.resolve();

function remember(key, value) {
  // null records an unchanged image without retaining its source data.
  const size = 128 + (value?.length || 0);
  if (size > CACHE_BYTES) return;
  while (bytes + size > CACHE_BYTES || cache.size >= 1024) {
    const oldest = cache.keys().next().value;
    bytes -= cache.get(oldest).size;
    cache.delete(oldest);
  }
  cache.set(key, { value, size });
  bytes += size;
}

// libvips builds can expose APNG as a single PNG. Inspect chunk headers only.
function animatedPng(buffer) {
  for (let i = 8; i + 12 <= buffer.length;) {
    const type = buffer.toString('ascii', i + 4, i + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT') break;
    i += 12 + buffer.readUInt32BE(i);
  }
  return false;
}

async function convert(url, prefix) {
  if (url.length - prefix[0].length > MAX_BASE64) throw new Error('Gemini inline image exceeds 32 MiB input limit');
  const key = createHash('sha256').update(url, 'utf8').digest('hex');
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.value;
  }
  const buffer = Buffer.from(url.slice(prefix[0].length), 'base64');
  const { default: sharp } = await import('sharp');
  const image = sharp(buffer, { limitInputPixels: 64 * 1024 * 1024 });
  const meta = await image.metadata();
  const actualFormat = typeof meta.format === 'string' ? meta.format.toLowerCase() : '';
  if (!SUPPORTED_INLINE_FORMATS.has(actualFormat)) throw new Error('Gemini inline image MIME mismatch');
  const declaredFormat = prefix[1].toLowerCase();
  const { width, height } = meta.autoOrient || meta;
  const scale = Math.min(1, EDGE / Math.max(width, height), Math.sqrt(PIXELS / (width * height)));
  let result = null;
  if (actualFormat !== 'gif' && scale < 1 && !(meta.pages > 1) && !(actualFormat === 'png' && animatedPng(buffer))) {
    const resized = image.autoOrient().resize({
      width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale)),
      fit: 'inside', withoutEnlargement: true,
    });
    const output = await resized.toFormat(actualFormat).toBuffer();
    result = `data:image/${actualFormat};base64,${output.toString('base64')}`;
  } else if (actualFormat !== declaredFormat) {
    result = `data:image/${actualFormat};base64,${url.slice(prefix[0].length)}`;
  }
  remember(key, result);
  return result;
}

async function normalizeImage(url, prefix, signal) {
  if (queued >= 32) throw new Error('Gemini context image queue is full');
  queued++;
  const work = tail.then(() => {
    signal?.throwIfAborted();
    return convert(url, prefix);
  });
  tail = work.catch(() => {});
  try { return await work; } finally { queued--; }
}

// Called only for chat completions, after fallback selection. The parsed wire
// copy belongs to this dispatch, never to conversation history or media storage.
async function normalizeChatOptions(options, selectedModel) {
  if (!/^true$/i.test(process.env.GeminiContextImageLimit || '') ||
      (selectedModel && !/gemini/i.test(selectedModel)) ||
      typeof options.body !== 'string' || !options.body.includes('"image_url"')) return options;
  const body = JSON.parse(options.body);
  if (!/gemini/i.test(body?.model || '') || !Array.isArray(body.messages)) return options;
  let changed = false;
  for (const message of body.messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      const url = part?.type === 'image_url' && part.image_url?.url;
      const prefix = typeof url === 'string' && INLINE.exec(url);
      if (!prefix) continue;
      const normalized = await normalizeImage(url, prefix, options.signal);
      if (normalized !== null) {
        part.image_url.url = normalized;
        changed = true;
      }
    }
  }
  return changed ? { ...options, body: JSON.stringify(body) } : options;
}

module.exports = { normalizeChatOptions };