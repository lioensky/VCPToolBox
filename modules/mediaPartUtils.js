'use strict';

const DATA_URI_HEADER_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,/i;

function estimateBase64BytesFast(dataUrlOrRawBase64) {
  if (typeof dataUrlOrRawBase64 !== 'string' || dataUrlOrRawBase64.length === 0) return 0;
  const commaIdx = dataUrlOrRawBase64.indexOf(',');
  const start = commaIdx >= 0 ? commaIdx + 1 : 0;
  let end = dataUrlOrRawBase64.length;
  while (end > start && dataUrlOrRawBase64.charCodeAt(end - 1) <= 32) end--;
  const len = end - start;
  if (len <= 0) return 0;
  let padding = 0;
  if (dataUrlOrRawBase64.charCodeAt(end - 1) === 61) padding++;
  if (len > 1 && dataUrlOrRawBase64.charCodeAt(end - 2) === 61) padding++;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/**
 * 统一解析多模态消息部件的实际媒体类别、MIME、子格式与解码字节大小 (#821, #860)。
 * 即使内部借用 `{ type: 'image_url', image_url: { url: 'data:audio/wav;base64,...' } }` 封装，
 * 也能准确按内层真实 MIME 归类为 `audio` / `video` / `image`。
 */
function classifyMediaPart(part) {
  if (!part || typeof part !== 'object') return { kind: 'none', mimeType: null, format: null, byteLength: 0, isInlineBase64: false };
  if (typeof part.text === 'string' && (!part.type || part.type === 'text')) {
    return { kind: 'text', mimeType: 'text/plain', format: 'plain', byteLength: Buffer.byteLength(part.text, 'utf8'), isInlineBase64: false };
  }

  if (part.type === 'input_audio' || part.type === 'audio') {
    const raw = part.input_audio?.data || part.audio?.data || part.data || '';
    const format = String(part.input_audio?.format || part.audio?.format || 'wav').toLowerCase();
    return {
      kind: 'audio',
      mimeType: format.includes('/') ? format : `audio/${format}`,
      format: format.includes('/') ? format.split('/')[1] : format,
      byteLength: estimateBase64BytesFast(raw),
      isInlineBase64: Boolean(raw),
    };
  }

  if (part.type === 'video_url' || part.type === 'video') {
    const url = part.video_url?.url || part.url || '';
    const m = typeof url === 'string' ? DATA_URI_HEADER_RE.exec(url) : null;
    const mimeType = m ? m[1].toLowerCase() : 'video/mp4';
    return {
      kind: 'video',
      mimeType,
      format: mimeType.split('/')[1] || 'mp4',
      byteLength: m ? estimateBase64BytesFast(url) : 0,
      isInlineBase64: Boolean(m),
    };
  }

  if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') {
    const url = part.image_url?.url || part.url || '';
    const m = typeof url === 'string' ? DATA_URI_HEADER_RE.exec(url) : null;
    if (m) {
      const mimeType = m[1].toLowerCase();
      const major = mimeType.split('/')[0];
      const format = mimeType.split('/')[1] || '';
      const kind = major === 'audio' ? 'audio' : major === 'video' ? 'video' : 'image';
      return {
        kind,
        mimeType,
        format,
        byteLength: estimateBase64BytesFast(url),
        isInlineBase64: true,
      };
    }
    return { kind: 'image', mimeType: 'image/unknown', format: 'unknown', byteLength: 0, isInlineBase64: false };
  }

  if (part.type === 'file' || part.type === 'input_file') {
    const raw = part.file?.file_data || part.file?.data || part.data || '';
    const mimeType = String(part.file?.mime_type || part.file?.type || 'application/octet-stream').toLowerCase();
    return {
      kind: 'file',
      mimeType,
      format: mimeType.split('/')[1] || 'bin',
      byteLength: estimateBase64BytesFast(raw),
      isInlineBase64: Boolean(raw),
    };
  }

  return { kind: 'other', mimeType: null, format: null, byteLength: 0, isInlineBase64: false };
}

/**
 * 媒体部件本地 Token 估算：
 * - 真实图片保持固定开销 `imagePartTokens`（不随 Base64 长度暴涨）；
 * - 音频与视频按实际媒体类型与字节量独立估算，不再混入图片常数 (#821, #860)。
 */
function estimateMediaPartTokens(part, imagePartTokens = 1200, opaquePartTokens = 256) {
  const info = classifyMediaPart(part);
  if (info.kind === 'image') return imagePartTokens;
  if (info.kind === 'audio') {
    if (info.byteLength <= 0) return opaquePartTokens;
    // 约 ~32 tokens/秒（16kHz 16bit mono WAV ~32KB/s => ~1 token/KB，压缩音频给保守倍率 4 tokens/KB，封顶避免首轮误拒）
    const isUncompressedWav = info.format === 'wav' || info.format === 'x-wav' || info.format === 'pcm';
    const tokensPerKiB = isUncompressedWav ? 1.5 : 6;
    return Math.max(64, Math.min(32768, Math.ceil((info.byteLength / 1024) * tokensPerKiB)));
  }
  if (info.kind === 'video') {
    if (info.byteLength <= 0) return opaquePartTokens;
    return Math.max(256, Math.min(65536, Math.ceil((info.byteLength / 1024) * 4)));
  }
  return opaquePartTokens;
}

/**
 * 工具续跑轮（k >= 1）或跨轮历史（< beforeIndex）大体积内联音视频自动退火：
 * 返回新消息数组（仅对命中消息做浅拷贝替换，不污染原消息引用），避免每轮重传数十 MB Base64 及锚点后 400 死锁 (#860)。
 */
function stripConsumedHeavyInlineMedia(messages, { beforeIndex, byteThreshold } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return { messages, strippedCount: 0 };
  const configuredThreshold = Number(process.env.VCP_LOOP_STRIP_MEDIA_BYTES);
  const threshold = Number.isFinite(byteThreshold) && byteThreshold > 0
    ? byteThreshold
    : (Number.isFinite(configuredThreshold) && configuredThreshold > 0 ? configuredThreshold : 2 * 1024 * 1024);
  const limitIndex = Number.isInteger(beforeIndex) ? Math.min(messages.length, Math.max(0, beforeIndex)) : messages.length;

  let strippedCount = 0;
  let clonedMessages = null;

  for (let i = 0; i < limitIndex; i++) {
    const msg = messages[i];
    if (!msg || !Array.isArray(msg.content)) continue;
    let partChanged = false;
    const nextParts = msg.content.map(part => {
      const info = classifyMediaPart(part);
      if ((info.kind === 'audio' || info.kind === 'video') && info.isInlineBase64 && info.byteLength >= threshold) {
        partChanged = true;
        strippedCount += 1;
        const label = info.kind === 'audio' ? '音频' : '视频';
        return {
          type: 'text',
          text: `[历史内联${label}数据 (${info.mimeType}, ${formatByteSize(info.byteLength)}) 已在先前轮次消费，续轮已省略重复上传]`
        };
      }
      return part;
    });
    if (partChanged) {
      if (!clonedMessages) clonedMessages = messages.slice();
      clonedMessages[i] = { ...msg, content: nextParts };
    }
  }

  return { messages: clonedMessages || messages, strippedCount };
}

function modelSupportsNativeAudioInput(modelName) {
  const lower = String(modelName || '').toLowerCase();
  return /audio|omni|realtime/.test(lower);
}

function modelSupportsInlineAudioVideoInImageUrl(modelName) {
  const lower = String(modelName || '').toLowerCase();
  return /gemini/.test(lower);
}

/**
 * 出站尝试请求体的媒体路由适配与容灾切模降级 (#860, #821)：
 * - 当目标模型为纯文本模型（`isTextOnly === true`）时，将所有内联图片/音频/视频降级为清晰文本说明；
 * - 当 `image_url` 内封装了 `data:audio/*` 且目标模型不支持 `image_url` 混装音频时：
 *   - 若目标模型支持标准 `input_audio`（且格式为 wav/mp3），自动无损转换为 `{ type: 'input_audio', input_audio: { data, format } }`；
 *   - 在容灾回退尝试（`isFallbackAttempt === true`）切往普通图文/纯文本模型时，将不兼容的 `data:(audio|video)/*` 安全降级为文本占位，防止必爆 HTTP 400。
 */
function adaptMediaPartsForTargetModel(messages, targetModel, { isTextOnly = false, isFallbackAttempt = false } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return { messages, adaptedCount: 0 };
  const supportsRawAvInImageUrl = !isTextOnly && modelSupportsInlineAudioVideoInImageUrl(targetModel);
  const supportsInputAudio = !isTextOnly && modelSupportsNativeAudioInput(targetModel);

  let adaptedCount = 0;
  let nextMessages = null;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || !Array.isArray(msg.content)) continue;
    let changed = false;
    const nextParts = msg.content.map(part => {
      const info = classifyMediaPart(part);
      if (info.kind !== 'image' && info.kind !== 'audio' && info.kind !== 'video') return part;

      if (isTextOnly) {
        changed = true;
        adaptedCount++;
        const kindLabel = info.kind === 'audio' ? '音频' : info.kind === 'video' ? '视频' : '图片';
        return {
          type: 'text',
          text: `[多模态${kindLabel}附件 (${info.mimeType || info.kind}${info.byteLength ? `, ${formatByteSize(info.byteLength)}` : ''}) 已在纯文本模型路由 (${targetModel}) 中转为文本占位]`
        };
      }

      if (part.type === 'image_url' && info.isInlineBase64 && (info.kind === 'audio' || info.kind === 'video')) {
        if (supportsRawAvInImageUrl) return part;
        const url = part.image_url?.url || '';
        const commaIdx = url.indexOf(',');
        const rawBase64 = commaIdx >= 0 ? url.slice(commaIdx + 1) : '';
        const normalizedFmt = info.format === 'mpeg' ? 'mp3' : (info.format === 'x-wav' ? 'wav' : info.format);
        if (info.kind === 'audio' && supportsInputAudio && (normalizedFmt === 'wav' || normalizedFmt === 'mp3') && rawBase64) {
          changed = true;
          adaptedCount++;
          return {
            type: 'input_audio',
            input_audio: { data: rawBase64, format: normalizedFmt }
          };
        }
        if (isFallbackAttempt) {
          changed = true;
          adaptedCount++;
          const kindLabel = info.kind === 'audio' ? '音频' : '视频';
          return {
            type: 'text',
            text: `[内联${kindLabel}附件 (${info.mimeType}, ${formatByteSize(info.byteLength)})：备援模型 (${targetModel}) 不支持该原声流封装，已降级为文本占位]`
          };
        }
      }
      return part;
    });

    if (changed) {
      if (!nextMessages) nextMessages = messages.slice();
      nextMessages[i] = { ...msg, content: nextParts };
    }
  }

  return { messages: nextMessages || messages, adaptedCount };
}

module.exports = {
  estimateBase64BytesFast,
  formatByteSize,
  classifyMediaPart,
  estimateMediaPartTokens,
  stripConsumedHeavyInlineMedia,
  adaptMediaPartsForTargetModel,
};
