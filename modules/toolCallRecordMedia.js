'use strict';

const crypto = require('crypto');

const DEFAULT_MAX_BLOB_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_HYDRATE_BYTES = 32 * 1024 * 1024;
const MAX_WALK_DEPTH = 64;
const DATA_URI_HEADER_MAX_LEN = 256;
const SNIFF_PREFIX_BASE64_CHARS = 512;

const SAFE_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif'
]);

const MEDIA_KIND_LABELS = Object.freeze({
  image: '图片',
  audio: '音频',
  video: '视频'
});

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const DATA_URI_HEADER_RE = /^data:((?:image|audio|video)\/[a-zA-Z0-9.+_-]+)(?:;[a-zA-Z0-9._-]+=[a-zA-Z0-9._-]+)*;base64$/i;

const FORMAT_HINT_TO_MIME = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska'
});

const MEDIA_ERROR_CODES = Object.freeze({
  ASSET_REDACTED: 'TCR_ASSET_REDACTED',
  ASSET_OVERSIZED: 'TCR_ASSET_OVERSIZED',
  ASSET_FAILED: 'TCR_ASSET_FAILED',
  BLOB_MISSING: 'TCR_BLOB_MISSING',
  HYDRATE_LIMIT_EXCEEDED: 'TCR_HYDRATE_LIMIT_EXCEEDED',
  RESTORE_PATH_INVALID: 'TCR_RESTORE_PATH_INVALID'
});

function createMediaError(code, message, details = null) {
  const err = new Error(message);
  err.code = code;
  if (details && typeof details === 'object') {
    err.details = details;
  }
  return err;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeDeclaredMime(raw) {
  if (typeof raw !== 'string') return null;
  const semiIdx = raw.indexOf(';');
  const core = (semiIdx >= 0 ? raw.slice(0, semiIdx) : raw).trim().toLowerCase();
  if (!core || !core.includes('/')) return null;
  return core;
}

function mimeToMediaKind(mime) {
  const norm = normalizeDeclaredMime(mime);
  if (!norm) return null;
  if (norm.startsWith('image/')) return 'image';
  if (norm.startsWith('audio/')) return 'audio';
  if (norm.startsWith('video/')) return 'video';
  return null;
}

function isSafeRasterMime(mime) {
  const norm = normalizeDeclaredMime(mime);
  return Boolean(norm && SAFE_RASTER_MIMES.has(norm));
}

function formatByteSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.floor(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatMediaPlaceholder({ status, mediaKind, mime, bytes } = {}) {
  const safeKind = MEDIA_KIND_LABELS[mediaKind] ? mediaKind : (mimeToMediaKind(mime) || 'image');
  const safeMime = normalizeDeclaredMime(mime) || `${safeKind}/unknown`;
  if (status === 'stored') {
    return `[已外置${MEDIA_KIND_LABELS[safeKind]}: ${safeMime}, ${formatByteSize(bytes)}]`;
  }
  if (status === 'redacted') {
    return `[已脱敏多媒体: ${safeMime}]`;
  }
  if (status === 'oversized') {
    return `[超限未外置多媒体: ${safeMime}, ${formatByteSize(bytes)}]`;
  }
  return `[多媒体外置失败已省略: ${safeMime}]`;
}

function readAscii(buf, start, end) {
  if (end > buf.length) return '';
  return buf.subarray(start, end).toString('ascii');
}

function detectTextMarkupHazard(buf) {
  if (!buf || buf.length === 0) return null;
  let sample = buf.subarray(0, Math.min(buf.length, 2048)).toString('utf8');
  if (sample.charCodeAt(0) === 0xFEFF) sample = sample.slice(1);
  // Strip leading whitespace and XML comments / processing instructions in a linear loop.
  let pos = 0;
  let sawXmlProlog = false;
  const len = sample.length;
  while (pos < len) {
    while (pos < len && (sample[pos] === ' ' || sample[pos] === '\t' || sample[pos] === '\r' || sample[pos] === '\n')) {
      pos += 1;
    }
    if (sample.startsWith('<!--', pos)) {
      const endComment = sample.indexOf('-->', pos + 4);
      if (endComment < 0) return 'svg-or-xml';
      pos = endComment + 3;
      continue;
    }
    if (sample.slice(pos, pos + 5).toLowerCase() === '<?xml') {
      sawXmlProlog = true;
      const endPi = sample.indexOf('?>', pos + 5);
      if (endPi < 0) return 'xml';
      pos = endPi + 2;
      continue;
    }
    if (/^<!DOCTYPE\s+svg\b/i.test(sample.slice(pos, pos + 32))) {
      return 'svg';
    }
    break;
  }

  const head = sample.slice(pos, pos + 32).toLowerCase();
  if (/^<svg(?:\s|>|\/|$)/.test(head)) return 'svg';
  if (sawXmlProlog && /<svg(?:\s|>|\/)/i.test(sample.slice(pos))) return 'svg';
  if (/^<!doctype\s+html\b/.test(head) || head.startsWith('<html') || head.startsWith('<script')) {
    return 'html';
  }
  if (sawXmlProlog) return 'xml';
  return null;
}

function sniffIsoBmff(buf, declared) {
  if (buf.length < 12 || readAscii(buf, 4, 8) !== 'ftyp') return null;
  const boxSize = buf.readUInt32BE(0);
  // ISO BMFF: boxSize === 0 extends to EOF; boxSize >= 16 bounds compatible_brands;
  // malformed small sizes (1..15) must not overscan past the box boundary.
  const scanEnd = boxSize === 0
    ? Math.min(buf.length, 128)
    : (boxSize >= 16 ? Math.min(buf.length, boxSize, 128) : 16);
  const major = readAscii(buf, 8, 12);
  const brands = [major];
  for (let i = 16; i + 4 <= scanEnd; i += 4) {
    brands.push(readAscii(buf, i, i + 4));
  }

  if (brands.includes('avif') || brands.includes('avis')) {
    return { mime: 'image/avif', mediaKind: 'image', isSafeRaster: true };
  }
  if (brands.some(b => b === 'heic' || b === 'heix' || b === 'hevc' || b === 'hevx' || b === 'mif1' || b === 'msf1')) {
    return { mime: 'image/heic', mediaKind: 'image', isSafeRaster: false };
  }
  if (major === 'M4A ' || major === 'M4B ' || major === 'M4P ') {
    return { mime: 'audio/mp4', mediaKind: 'audio', isSafeRaster: false };
  }
  if (major === 'qt  ') {
    return { mime: 'video/quicktime', mediaKind: 'video', isSafeRaster: false };
  }
  if (declared === 'audio/mp4' || declared === 'audio/m4a' || declared === 'audio/x-m4a') {
    return { mime: 'audio/mp4', mediaKind: 'audio', isSafeRaster: false };
  }
  if (
    major === 'isom' || major === 'iso2' || major === 'mp41' || major === 'mp42' ||
    major === 'avc1' || major === 'dash' || major === 'f4v ' ||
    major.startsWith('3gp') || major.startsWith('3g2')
  ) {
    return { mime: 'video/mp4', mediaKind: 'video', isSafeRaster: false };
  }
  if (declared && declared.startsWith('audio/')) {
    return { mime: 'audio/mp4', mediaKind: 'audio', isSafeRaster: false };
  }
  return { mime: 'video/mp4', mediaKind: 'video', isSafeRaster: false };
}

function sniffMediaMime(buffer, declaredMime = null) {
  const declared = normalizeDeclaredMime(declaredMime);
  const buf = Buffer.isBuffer(buffer)
    ? buffer
    : (buffer instanceof Uint8Array ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : null);

  if (!buf || buf.length === 0) {
    const kind = mimeToMediaKind(declared);
    return {
      mime: declared || 'application/octet-stream',
      mediaKind: kind,
      isSafeRaster: false
    };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
    buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
  ) {
    return { mime: 'image/png', mediaKind: 'image', isSafeRaster: true };
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    return { mime: 'image/jpeg', mediaKind: 'image', isSafeRaster: true };
  }

  // GIF: GIF87a / GIF89a
  if (buf.length >= 6) {
    const gif = readAscii(buf, 0, 6);
    if (gif === 'GIF87a' || gif === 'GIF89a') {
      return { mime: 'image/gif', mediaKind: 'image', isSafeRaster: true };
    }
  }

  // RIFF container: WEBP / WAVE / AVI
  if (buf.length >= 12 && readAscii(buf, 0, 4) === 'RIFF') {
    const form = readAscii(buf, 8, 12);
    if (form === 'WEBP') return { mime: 'image/webp', mediaKind: 'image', isSafeRaster: true };
    if (form === 'WAVE') return { mime: 'audio/wav', mediaKind: 'audio', isSafeRaster: false };
    if (form === 'AVI ') return { mime: 'video/x-msvideo', mediaKind: 'video', isSafeRaster: false };
  }

  // ISO BMFF (AVIF / HEIC / MP4 / M4A / MOV)
  const bmff = sniffIsoBmff(buf, declared);
  if (bmff) return bmff;

  // WebM / Matroska (EBML: 1A 45 DF A3)
  if (buf.length >= 4 && buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3) {
    const headerSlice = buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1').toLowerCase();
    if (headerSlice.includes('webm')) {
      if (declared === 'audio/webm') return { mime: 'audio/webm', mediaKind: 'audio', isSafeRaster: false };
      return { mime: 'video/webm', mediaKind: 'video', isSafeRaster: false };
    }
    return { mime: 'video/x-matroska', mediaKind: 'video', isSafeRaster: false };
  }

  // FLAC
  if (buf.length >= 4 && readAscii(buf, 0, 4) === 'fLaC') {
    return { mime: 'audio/flac', mediaKind: 'audio', isSafeRaster: false };
  }

  // OGG (Opus / Vorbis / Theora)
  if (buf.length >= 4 && readAscii(buf, 0, 4) === 'OggS') {
    const oggSlice = buf.subarray(0, Math.min(buf.length, 256)).toString('latin1');
    if (oggSlice.includes('theora')) return { mime: 'video/ogg', mediaKind: 'video', isSafeRaster: false };
    if (declared === 'video/ogg') return { mime: 'video/ogg', mediaKind: 'video', isSafeRaster: false };
    return { mime: 'audio/ogg', mediaKind: 'audio', isSafeRaster: false };
  }

  // MP3 with ID3 tag
  if (buf.length >= 3 && readAscii(buf, 0, 3) === 'ID3') {
    return { mime: 'audio/mpeg', mediaKind: 'audio', isSafeRaster: false };
  }

  // ADTS AAC (require full 7-byte header, valid sample-rate index, and frame length >= 7)
  if (
    buf.length >= 7 &&
    buf[0] === 0xFF &&
    (buf[1] & 0xF6) === 0xF0 &&
    ((buf[2] >> 2) & 0x0F) !== 0x0F &&
    (((buf[3] & 0x03) << 11) | (buf[4] << 3) | ((buf[5] >> 5) & 0x07)) >= 7
  ) {
    return { mime: 'audio/aac', mediaKind: 'audio', isSafeRaster: false };
  }

  // Raw MPEG Audio frame sync (MP3/MP2/MP1)
  if (
    buf.length >= 3 &&
    buf[0] === 0xFF &&
    (buf[1] & 0xE0) === 0xE0 &&
    (buf[1] & 0x18) !== 0x08 &&
    (buf[1] & 0x06) !== 0x00 &&
    (buf[2] & 0xF0) !== 0xF0 &&
    (buf[2] & 0x0C) !== 0x0C
  ) {
    return { mime: 'audio/mpeg', mediaKind: 'audio', isSafeRaster: false };
  }

  // BMP (not in safe raster whitelist)
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4D) {
    return { mime: 'image/bmp', mediaKind: 'image', isSafeRaster: false };
  }

  // TIFF (not in safe raster whitelist)
  if (
    buf.length >= 4 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2A && buf[3] === 0x00) ||
      (buf[0] === 0x4D && buf[1] === 0x4D && buf[2] === 0x00 && buf[3] === 0x2A))
  ) {
    return { mime: 'image/tiff', mediaKind: 'image', isSafeRaster: false };
  }

  // SVG / HTML / XML hazard detection (never safe raster)
  const markup = detectTextMarkupHazard(buf);
  if (markup === 'svg') {
    return { mime: 'image/svg+xml', mediaKind: 'image', isSafeRaster: false };
  }
  if (markup === 'html') {
    return { mime: 'text/html', mediaKind: mimeToMediaKind(declared), isSafeRaster: false };
  }
  if (markup === 'xml' || markup === 'svg-or-xml') {
    if (declared === 'image/svg+xml') {
      return { mime: 'image/svg+xml', mediaKind: 'image', isSafeRaster: false };
    }
    return { mime: 'application/xml', mediaKind: mimeToMediaKind(declared), isSafeRaster: false };
  }

  // Conservative fallback: never claim isSafeRaster without magic confirmation.
  const kind = mimeToMediaKind(declared);
  if (kind) {
    return { mime: declared, mediaKind: kind, isSafeRaster: false };
  }
  return { mime: declared || 'application/octet-stream', mediaKind: null, isSafeRaster: false };
}

function isBase64BodyCharCode(c) {
  return (
    (c >= 65 && c <= 90) ||  // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) ||  // 0-9
    c === 43 ||              // +
    c === 47 ||              // /
    c === 45 ||              // -
    c === 95                 // _
  );
}

function isWhitespaceCharCode(c) {
  return c === 32 || c === 10 || c === 13 || c === 9;
}

// Linear, ReDoS-free base64 validator and exact decoded byte size estimator.
// Does NOT allocate the decoded Buffer (safe for >10MB oversized payloads).
function analyzeBase64Payload(str, start = 0) {
  const len = str.length;
  let bodyChars = 0;
  let padChars = 0;
  let sawWhitespace = false;
  let sawUrlSafe = false;

  for (let i = start; i < len; i++) {
    const c = str.charCodeAt(i);
    if (isWhitespaceCharCode(c)) {
      sawWhitespace = true;
      continue;
    }
    if (c === 61) { // '='
      padChars += 1;
      if (padChars > 2) return null;
      continue;
    }
    if (padChars > 0) return null;
    if (!isBase64BodyCharCode(c)) return null;
    if (c === 45 || c === 95) sawUrlSafe = true;
    bodyChars += 1;
  }

  const totalChars = bodyChars + padChars;
  if (totalChars === 0 || (bodyChars % 4) === 1) return null;
  if (padChars > 0 && (totalChars % 4) !== 0) return null;

  const decodedBytes = Math.floor((totalChars * 3) / 4) - padChars;
  if (decodedBytes <= 0) return null;

  return {
    start,
    totalChars,
    decodedBytes,
    sawWhitespace,
    sawUrlSafe
  };
}

function decodeBase64Slice(str, info, maxInputChars = null) {
  let raw;
  if (maxInputChars === null) {
    raw = str.slice(info.start);
  } else if (!info.sawWhitespace) {
    raw = str.slice(info.start, Math.min(str.length, info.start + maxInputChars));
  } else {
    raw = '';
    for (let i = info.start; i < str.length && raw.length < maxInputChars; i++) {
      const c = str.charCodeAt(i);
      if (!isWhitespaceCharCode(c)) raw += str[i];
    }
  }
  if (maxInputChars === null && info.sawWhitespace) {
    raw = raw.replace(/\s+/g, '');
  }
  if (info.sawUrlSafe) {
    raw = raw.replace(/-/g, '+').replace(/_/g, '/');
  }
  if (maxInputChars !== null) {
    const rem = raw.length % 4;
    if (rem !== 0) raw = raw.slice(0, raw.length - rem);
  }
  return Buffer.from(raw, 'base64');
}

function parseFullDataUri(str) {
  if (typeof str !== 'string' || str.length < 18) return null;
  const first = str.charCodeAt(0);
  if (first !== 100 && first !== 68) return null; // 'd' or 'D'

  const commaIdx = str.indexOf(',');
  if (commaIdx < 0 || commaIdx > DATA_URI_HEADER_MAX_LEN) return null;

  const header = str.slice(0, commaIdx);
  const match = DATA_URI_HEADER_RE.exec(header);
  if (!match) return null;

  const declaredMime = normalizeDeclaredMime(match[1]);
  const b64Info = analyzeBase64Payload(str, commaIdx + 1);
  if (!b64Info) return null;

  return {
    encoding: 'data_uri',
    declaredMime,
    mediaKind: mimeToMediaKind(declaredMime),
    b64Info
  };
}

function parseRawBase64Candidate(str, declaredMimeHint = null) {
  if (typeof str !== 'string' || str.length < 4) return null;
  const asDataUri = parseFullDataUri(str);
  if (asDataUri) return asDataUri;

  const b64Info = analyzeBase64Payload(str, 0);
  if (!b64Info) return null;

  const declaredMime = normalizeDeclaredMime(declaredMimeHint);
  return {
    encoding: 'raw_base64',
    declaredMime,
    mediaKind: mimeToMediaKind(declaredMime),
    b64Info
  };
}

function getSiblingMimeHint(obj) {
  const rawMime = obj.mimeType ?? obj.mime_type;
  const norm = normalizeDeclaredMime(rawMime);
  if (norm) return norm;
  const rawFmt = obj.output_format ?? obj.format;
  if (typeof rawFmt === 'string') {
    const mapped = FORMAT_HINT_TO_MIME[rawFmt.trim().toLowerCase()];
    if (mapped) return mapped;
  }
  return null;
}

function escapeJsonPointerToken(token) {
  return String(token).replace(/~/g, '~0').replace(/\//g, '~1');
}

function unescapeJsonPointerToken(token) {
  return String(token).replace(/~1/g, '/').replace(/~0/g, '~');
}

function appendJsonPointer(base, key) {
  return `${base}/${escapeJsonPointerToken(key)}`;
}

function parseJsonPointer(pointer) {
  if (pointer === '') return [];
  if (typeof pointer !== 'string' || pointer[0] !== '/') {
    throw createMediaError(
      MEDIA_ERROR_CODES.RESTORE_PATH_INVALID,
      `Invalid RFC 6901 JSON Pointer: ${String(pointer)}`
    );
  }
  const rawTokens = pointer.slice(1).split('/');
  const tokens = [];
  for (const rawToken of rawTokens) {
    if (/~(?![01])/.test(rawToken)) {
      throw createMediaError(
        MEDIA_ERROR_CODES.RESTORE_PATH_INVALID,
        `Invalid escape sequence in RFC 6901 JSON Pointer: ${pointer}`
      );
    }
    const token = unescapeJsonPointerToken(rawToken);
    if (FORBIDDEN_PATH_KEYS.has(token)) {
      throw createMediaError(
        MEDIA_ERROR_CODES.RESTORE_PATH_INVALID,
        `Forbidden JSON Pointer segment: ${token}`
      );
    }
    tokens.push(token);
  }
  return tokens;
}

function extractStructuredMedia(payload, {
  captureMultimodal = true,
  maxBlobBytes = DEFAULT_MAX_BLOB_BYTES
} = {}) {
  const effectiveMaxBytes = Number.isFinite(Number(maxBlobBytes)) && Number(maxBlobBytes) > 0
    ? Math.floor(Number(maxBlobBytes))
    : DEFAULT_MAX_BLOB_BYTES;

  const assets = [];
  const blobsBySha = new Map();
  const seen = new WeakSet();

  function recordSlot(str, jsonPath, parsed, requireKnownMediaKind = false) {
    if (!parsed) return null;

    const { encoding, declaredMime, b64Info } = parsed;
    const decodedBytes = b64Info.decodedBytes;

    // Fast O(1) prefix sniff when we don't want to allocate full buffer (redacted / oversized / type-check).
    const needFullDecode = captureMultimodal && decodedBytes <= effectiveMaxBytes;

    if (!needFullDecode) {
      const prefixBuf = decodeBase64Slice(str, b64Info, SNIFF_PREFIX_BASE64_CHARS);
      const sniffed = sniffMediaMime(prefixBuf, declaredMime);
      const resolvedKind = sniffed.mediaKind || mimeToMediaKind(declaredMime);
      if (requireKnownMediaKind && !resolvedKind) return null;
      if (!resolvedKind) return null;

      const status = !captureMultimodal ? 'redacted' : 'oversized';
      const resolvedMime = sniffed.mediaKind ? sniffed.mime : (declaredMime || `${resolvedKind}/unknown`);
      const placeholder = formatMediaPlaceholder({
        status,
        mediaKind: resolvedKind,
        mime: resolvedMime,
        bytes: status === 'oversized' ? decodedBytes : undefined
      });
      assets.push({
        slotIndex: assets.length,
        jsonPath,
        encoding,
        declaredMime: declaredMime || null,
        mime: resolvedMime,
        mediaKind: resolvedKind,
        isSafeRaster: false,
        status,
        sha256: null,
        bytes: status === 'oversized' ? decodedBytes : null
      });
      return placeholder;
    }

    const buf = decodeBase64Slice(str, b64Info, null);
    if (buf.length === 0) return null;

    const sniffed = sniffMediaMime(buf, declaredMime);
    const resolvedKind = sniffed.mediaKind || mimeToMediaKind(declaredMime);
    if (requireKnownMediaKind && !resolvedKind) return null;
    if (!resolvedKind) return null;

    if (buf.length > effectiveMaxBytes) {
      const resolvedMime = sniffed.mediaKind ? sniffed.mime : (declaredMime || `${resolvedKind}/unknown`);
      const placeholder = formatMediaPlaceholder({
        status: 'oversized',
        mediaKind: resolvedKind,
        mime: resolvedMime,
        bytes: buf.length
      });
      assets.push({
        slotIndex: assets.length,
        jsonPath,
        encoding,
        declaredMime: declaredMime || null,
        mime: resolvedMime,
        mediaKind: resolvedKind,
        isSafeRaster: false,
        status: 'oversized',
        sha256: null,
        bytes: buf.length
      });
      return placeholder;
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const resolvedMime = sniffed.mediaKind ? sniffed.mime : (declaredMime || `${resolvedKind}/unknown`);
    // Never persist an unverified safe-raster MIME as authoritative blob metadata;
    // keeps HEAD/metadata reads strictly consistent with GET magic sniffing.
    const blobMimeType = (!sniffed.isSafeRaster && isSafeRasterMime(resolvedMime))
      ? 'application/octet-stream'
      : resolvedMime;
    if (!blobsBySha.has(sha256)) {
      blobsBySha.set(sha256, {
        sha256,
        mimeType: blobMimeType,
        bytes: buf.length,
        data: buf
      });
    }

    const placeholder = formatMediaPlaceholder({
      status: 'stored',
      mediaKind: resolvedKind,
      mime: blobMimeType,
      bytes: buf.length
    });
    assets.push({
      slotIndex: assets.length,
      jsonPath,
      encoding,
      declaredMime: declaredMime || null,
      mime: blobMimeType,
      mediaKind: resolvedKind,
      isSafeRaster: sniffed.isSafeRaster,
      status: 'stored',
      sha256,
      bytes: buf.length
    });
    return placeholder;
  }

  function visit(node, pointer, depth, parentObj = null, parentKey = null) {
    if (depth > MAX_WALK_DEPTH || node == null) return node;

    if (typeof node === 'string') {
      // Slot 5: Pure scalar full match ^data:(image|audio|video)/...;base64,$
      const parsed = parseFullDataUri(node);
      if (parsed) {
        const replacement = recordSlot(node, pointer, parsed, true);
        if (replacement !== null) return replacement;
      }
      return node;
    }

    if (typeof node !== 'object') return node;
    if (seen.has(node)) return node;

    if (Array.isArray(node)) {
      seen.add(node);
      try {
        let cloned = null;
        for (let i = 0; i < node.length; i++) {
          const orig = node[i];
          const next = visit(orig, appendJsonPointer(pointer, i), depth + 1, node, String(i));
          if (next !== orig) {
            if (!cloned) cloned = node.slice();
            cloned[i] = next;
          }
        }
        return cloned || node;
      } finally {
        seen.delete(node);
      }
    }

    if (!isPlainObject(node)) return node;

    seen.add(node);
    try {
      let cloned = null;
      const setProp = (key, value) => {
        if (!cloned) cloned = { ...node };
        cloned[key] = value;
      };

      const keys = Object.keys(node);
      const isImageUrlObj = parentKey === 'image_url' && typeof node.url === 'string';
      const isMcpMedia =
        typeof node.type === 'string' &&
        /^(image|audio|video)$/i.test(node.type) &&
        typeof node.data === 'string';
      const isInlineDataObj =
        (parentKey === 'inline_data' || parentKey === 'inlineData') &&
        typeof node.data === 'string';

      for (const key of keys) {
        // Mirror restoreStructuredMedia's prototype-pollution guard so extracted assets stay restorable.
        if (FORBIDDEN_PATH_KEYS.has(key)) continue;
        const orig = node[key];
        const childPtr = appendJsonPointer(pointer, key);

        // Slot 1: image_url (string or { url: string }) — also covers FileOperator audio/video.
        if (key === 'image_url' && typeof orig === 'string') {
          const parsed = parseFullDataUri(orig);
          if (parsed) {
            const replacement = recordSlot(orig, childPtr, parsed, true);
            if (replacement !== null) {
              setProp(key, replacement);
              continue;
            }
          }
        }
        if (isImageUrlObj && key === 'url' && typeof orig === 'string') {
          const parsed = parseFullDataUri(orig);
          if (parsed) {
            const replacement = recordSlot(orig, childPtr, parsed, true);
            if (replacement !== null) {
              setProp(key, replacement);
              continue;
            }
          }
        }

        // Slot 2: MCP { type: 'image'|'audio'|'video', data, mimeType }
        if (isMcpMedia && key === 'data' && typeof orig === 'string') {
          const hint = getSiblingMimeHint(node);
          const parsed = parseRawBase64Candidate(orig, hint);
          if (parsed) {
            const replacement = recordSlot(orig, childPtr, parsed, true);
            if (replacement !== null) {
              setProp(key, replacement);
              continue;
            }
          }
        }

        // Slot 3: inline_data / inlineData { data, mime_type / mimeType }
        if (isInlineDataObj && key === 'data' && typeof orig === 'string') {
          const hint = getSiblingMimeHint(node);
          const parsed = parseRawBase64Candidate(orig, hint);
          if (parsed) {
            const replacement = recordSlot(orig, childPtr, parsed, true);
            if (replacement !== null) {
              setProp(key, replacement);
              continue;
            }
          }
        }

        // Slot 4: b64_json
        if (key === 'b64_json' && typeof orig === 'string') {
          const hint = getSiblingMimeHint(node);
          const parsed = parseRawBase64Candidate(orig, hint);
          if (parsed) {
            const replacement = recordSlot(orig, childPtr, parsed, true);
            if (replacement !== null) {
              setProp(key, replacement);
              continue;
            }
          }
        }

        const next = visit(orig, childPtr, depth + 1, node, key);
        if (next !== orig) {
          setProp(key, next);
        }
      }

      return cloned || node;
    } finally {
      seen.delete(node);
    }
  }

  const rewrittenPayload = visit(payload, '', 0, null, null);
  return {
    rewrittenPayload,
    hasMultimodal: assets.length > 0,
    assets,
    blobs: Array.from(blobsBySha.values())
  };
}

function getBlobEntry(blobMap, sha256) {
  if (!blobMap || !sha256) return null;
  if (blobMap instanceof Map) {
    return blobMap.get(sha256) || null;
  }
  if (typeof blobMap === 'object' && Object.prototype.hasOwnProperty.call(blobMap, sha256)) {
    return blobMap[sha256] || null;
  }
  return null;
}

function unwrapBlobBuffer(entry) {
  if (!entry) return null;
  if (Buffer.isBuffer(entry)) return { data: entry, mime: null, bytes: entry.length };
  if (entry instanceof Uint8Array) {
    const buf = Buffer.from(entry.buffer, entry.byteOffset, entry.byteLength);
    return { data: buf, mime: null, bytes: buf.length };
  }
  if (typeof entry === 'object' && entry.data != null) {
    const buf = Buffer.isBuffer(entry.data)
      ? entry.data
      : (entry.data instanceof Uint8Array ? Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength) : null);
    if (!buf) return null;
    return {
      data: buf,
      mime: normalizeDeclaredMime(entry.mime ?? entry.mimeType ?? entry.mime_type),
      bytes: buf.length
    };
  }
  return null;
}

function setAtPointerImmutable(root, tokens, newValue) {
  if (tokens.length === 0) {
    return newValue;
  }

  const parents = [];
  let cursor = root;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (Array.isArray(cursor)) {
      if (!/^(?:0|[1-9]\d*)$/.test(token)) {
        throw createMediaError(
          MEDIA_ERROR_CODES.RESTORE_PATH_INVALID,
          `Invalid array index "${token}" in JSON Pointer /${tokens.join('/')}`
        );
      }
      const idx = Number(token);
      if (idx < 0 || idx >= cursor.length) {
        throw createMediaError(
          MEDIA_ERROR_CODES.RESTORE_PATH_INVALID,
          `Array index ${idx} out of bounds in JSON Pointer /${tokens.join('/')}`
        );
      }
      parents.push({ container: cursor, key: idx, isArray: true });
      cursor = cursor[idx];
    } else if (isPlainObject(cursor)) {
      if (!Object.prototype.hasOwnProperty.call(cursor, token)) {
        throw createMediaError(
          MEDIA_ERROR_CODES.RESTORE_PATH_INVALID,
          `Missing object key "${token}" in JSON Pointer /${tokens.join('/')}`
        );
      }
      parents.push({ container: cursor, key: token, isArray: false });
      cursor = cursor[token];
    } else {
      throw createMediaError(
        MEDIA_ERROR_CODES.RESTORE_PATH_INVALID,
        `Cannot traverse non-container at "${token}" in JSON Pointer /${tokens.join('/')}`
      );
    }
  }

  let rebuilt = newValue;
  for (let i = parents.length - 1; i >= 0; i--) {
    const { container, key, isArray } = parents[i];
    if (isArray) {
      const copy = container.slice();
      copy[key] = rebuilt;
      rebuilt = copy;
    } else {
      rebuilt = { ...container, [key]: rebuilt };
    }
  }
  return rebuilt;
}

function restoreStructuredMedia(payload, assets, blobMap, {
  fields = undefined,
  maxHydrateBytes = DEFAULT_MAX_HYDRATE_BYTES
} = {}) {
  if (!Array.isArray(assets) || assets.length === 0) return payload;

  const limit = Number.isFinite(Number(maxHydrateBytes)) && Number(maxHydrateBytes) >= 0
    ? Math.floor(Number(maxHydrateBytes))
    : DEFAULT_MAX_HYDRATE_BYTES;

  const fieldFilter = Array.isArray(fields) ? new Set(fields) : null;
  let usedBytes = 0;
  let current = payload;

  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    if (fieldFilter && asset.field !== undefined && !fieldFilter.has(asset.field)) continue;

    const status = asset.status;
    if (status === 'redacted') {
      throw createMediaError(
        MEDIA_ERROR_CODES.ASSET_REDACTED,
        `Cannot restore redacted media asset at ${asset.jsonPath || '<root>'}`
      );
    }
    if (status === 'oversized') {
      throw createMediaError(
        MEDIA_ERROR_CODES.ASSET_OVERSIZED,
        `Cannot restore oversized media asset at ${asset.jsonPath || '<root>'}`
      );
    }
    if (status === 'failed') {
      throw createMediaError(
        MEDIA_ERROR_CODES.ASSET_FAILED,
        `Cannot restore failed media asset at ${asset.jsonPath || '<root>'}`
      );
    }
    if (status !== 'stored') {
      throw createMediaError(
        MEDIA_ERROR_CODES.ASSET_FAILED,
        `Cannot restore media asset with unexpected status "${status}"`
      );
    }

    const sha256 = asset.sha256;
    const rawEntry = getBlobEntry(blobMap, sha256);
    const blob = unwrapBlobBuffer(rawEntry);
    if (!sha256 || !blob) {
      throw createMediaError(
        MEDIA_ERROR_CODES.BLOB_MISSING,
        `Missing BLOB data for sha256=${String(sha256 || '')}`
      );
    }

    usedBytes += blob.bytes;
    if (usedBytes > limit) {
      throw createMediaError(
        MEDIA_ERROR_CODES.HYDRATE_LIMIT_EXCEEDED,
        `Hydrated media bytes (${usedBytes}) exceeded limit (${limit})`
      );
    }

    const tokens = parseJsonPointer(asset.jsonPath);
    const b64 = blob.data.toString('base64');
    const resolvedMime = blob.mime || normalizeDeclaredMime(asset.mime) || 'application/octet-stream';
    const restoredValue = asset.encoding === 'data_uri'
      ? `data:${resolvedMime};base64,${b64}`
      : b64;

    current = setAtPointerImmutable(current, tokens, restoredValue);
  }

  return current;
}

// Rewrites stored slots in an extracted payload to failed placeholders without mutating input.
function applyFailedFallback(extracted) {
  if (!extracted || !Array.isArray(extracted.assets) || extracted.assets.length === 0) {
    return {
      rewrittenPayload: extracted ? extracted.rewrittenPayload : null,
      hasMultimodal: false,
      assets: [],
      blobs: []
    };
  }

  let rewrittenPayload = extracted.rewrittenPayload;
  const fallbackAssets = extracted.assets.map((asset) => {
    if (asset.status !== 'stored') return asset;
    const placeholder = formatMediaPlaceholder({
      status: 'failed',
      mediaKind: asset.mediaKind,
      mime: asset.mime || asset.declaredMime
    });
    try {
      const tokens = parseJsonPointer(asset.jsonPath);
      rewrittenPayload = setAtPointerImmutable(rewrittenPayload, tokens, placeholder);
    } catch (_) {
      // Preserve existing placeholder if pointer traversal ever fails.
    }
    return {
      ...asset,
      status: 'failed',
      sha256: null,
      bytes: null,
      isSafeRaster: false
    };
  });

  return {
    rewrittenPayload,
    hasMultimodal: fallbackAssets.length > 0,
    assets: fallbackAssets,
    blobs: []
  };
}

module.exports = {
  DEFAULT_MAX_BLOB_BYTES,
  DEFAULT_MAX_HYDRATE_BYTES,
  MEDIA_ERROR_CODES,
  createMediaError,
  normalizeDeclaredMime,
  mimeToMediaKind,
  isSafeRasterMime,
  formatByteSize,
  formatMediaPlaceholder,
  sniffMediaMime,
  extractStructuredMedia,
  restoreStructuredMedia,
  applyFailedFallback,
  parseJsonPointer,
  escapeJsonPointerToken
};
