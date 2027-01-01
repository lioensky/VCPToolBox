'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');

const SHA256_RE = /^[a-f0-9]{64}$/;
const SIG_HEX_RE = /^[a-f0-9]{64}$/;
const RECORD_ID_RE = /^[A-Za-z0-9._-]{1,160}$/;

const MIME_TO_SAFE_EXT = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-msvideo': 'avi',
  'video/x-matroska': 'mkv'
});

const CORS_HEADER_NAMES = Object.freeze([
  'Access-Control-Allow-Origin',
  'Access-Control-Allow-Credentials',
  'Access-Control-Allow-Headers',
  'Access-Control-Allow-Methods',
  'Access-Control-Expose-Headers',
  'Access-Control-Max-Age'
]);

const DEFAULT_RATE_LIMIT_MAX = 120;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX_BUCKETS = 4096;

function normalizeSha256(raw) {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return SHA256_RE.test(normalized) ? normalized : null;
}

function normalizeRecordId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return RECORD_ID_RE.test(trimmed) ? trimmed : null;
}

function computeAssetSignature(recordId, sha256, hmacKey) {
  if (typeof hmacKey !== 'string' || !hmacKey) {
    throw new Error('TCR asset HMAC key is unavailable');
  }
  const safeRecordId = normalizeRecordId(recordId);
  const safeSha = normalizeSha256(sha256);
  if (!safeRecordId || !safeSha) {
    throw new Error('Invalid recordId or sha256 for asset signature');
  }
  return crypto
    .createHmac('sha256', hmacKey)
    .update(`${safeRecordId}:${safeSha}`, 'utf8')
    .digest('hex');
}

function verifyAssetSignature(recordId, sha256, providedSig, hmacKey) {
  if (typeof hmacKey !== 'string' || !hmacKey) return false;
  if (typeof providedSig !== 'string' || !SIG_HEX_RE.test(providedSig)) return false;
  const safeRecordId = normalizeRecordId(recordId);
  const safeSha = normalizeSha256(sha256);
  if (!safeRecordId || !safeSha) return false;

  const expectedHex = computeAssetSignature(safeRecordId, safeSha, hmacKey);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedSig, 'hex');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function buildSignedAssetPath(recordId, sha256, hmacKey) {
  const safeRecordId = normalizeRecordId(recordId);
  const safeSha = normalizeSha256(sha256);
  const sig = computeAssetSignature(safeRecordId, safeSha, hmacKey);
  return `/tcr-assets/${encodeURIComponent(safeRecordId)}/${safeSha}?sig=${sig}`;
}

function isTcrAssetRequestPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch (_) {
    // Keep raw path when percent-encoding is malformed.
  }
  const normalized = path.posix.normalize(decoded.replace(/\\/g, '/')).toLowerCase();
  return /^\/tcr-assets(?:\/|$)/.test(normalized) ||
    /^\/admin_api\/tool-call-records\/assets(?:\/|$)/.test(normalized);
}

function stripCorsHeaders(res) {
  if (typeof res.removeHeader !== 'function') return;
  for (const name of CORS_HEADER_NAMES) {
    res.removeHeader(name);
  }
}

function safeExtensionForMime(mime) {
  const normalized = typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : '';
  return MIME_TO_SAFE_EXT[normalized] || 'bin';
}

function applyBaseSecurityHeaders(res) {
  stripCorsHeaders(res);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'private, no-cache');
}

function applyBlobResponseHeaders(res, blobMeta) {
  applyBaseSecurityHeaders(res);
  const authoritativeMime = typeof blobMeta.mime === 'string' && blobMeta.mime.trim()
    ? blobMeta.mime.trim()
    : 'application/octet-stream';
  const ext = safeExtensionForMime(authoritativeMime);
  const filename = `${blobMeta.sha256.slice(0, 16)}.${ext}`;
  const disposition = blobMeta.isSafeRaster === true ? 'inline' : 'attachment';

  res.setHeader('Content-Type', authoritativeMime);
  res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
  res.setHeader('ETag', `"${blobMeta.sha256}"`);
  if (Number.isInteger(blobMeta.bytes) && blobMeta.bytes >= 0) {
    res.setHeader('Content-Length', String(blobMeta.bytes));
  }
}

function ifNoneMatchMatches(req, etag) {
  const raw = req.headers?.['if-none-match'];
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const target = String(etag).trim();
  for (const part of raw.split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === '*') return true;
    const stripped = candidate.startsWith('W/') ? candidate.slice(2).trim() : candidate;
    if (stripped === target) return true;
  }
  return false;
}

function sendJsonError(res, statusCode, message) {
  applyBaseSecurityHeaders(res);
  return res.status(statusCode).json({ status: 'error', error: message });
}

function serveBlobResponse(req, res, store, sha256) {
  const meta = store.getBlobBySha256(sha256, { includeData: false });
  if (!meta) {
    return sendJsonError(res, 404, 'Asset not found.');
  }

  const etag = `"${meta.sha256}"`;

  if (ifNoneMatchMatches(req, etag)) {
    applyBlobResponseHeaders(res, meta);
    if (typeof res.removeHeader === 'function') res.removeHeader('Content-Length');
    return res.status(304).end();
  }

  if (req.method === 'HEAD') {
    applyBlobResponseHeaders(res, meta);
    return res.status(200).end();
  }

  const blob = store.getBlobBySha256(sha256, { includeData: true });
  if (!blob || !blob.data) {
    return sendJsonError(res, 404, 'Asset not found.');
  }

  const payload = Buffer.isBuffer(blob.data) ? blob.data : Buffer.from(blob.data);
  applyBlobResponseHeaders(res, { ...blob, bytes: payload.length });
  return res.status(200).end(payload);
}

function normalizeClientIp(req) {
  let ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (typeof ip === 'string' && ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  return String(ip);
}

function createSoftRateLimiter({
  maxRequests = DEFAULT_RATE_LIMIT_MAX,
  windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
  maxBuckets = DEFAULT_RATE_LIMIT_MAX_BUCKETS
} = {}) {
  const buckets = new Map();

  function pruneExpired(now) {
    for (const [key, entry] of buckets) {
      if (now >= entry.resetAt) buckets.delete(key);
    }
  }

  return function check(ip, now = Date.now()) {
    let entry = buckets.get(ip);
    if (!entry || now >= entry.resetAt) {
      if (!entry && buckets.size >= maxBuckets) {
        pruneExpired(now);
        if (buckets.size >= maxBuckets) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) buckets.delete(oldestKey);
        }
      }
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true, retryAfterSec: 0 };
  };
}

function ensureReadOnlyStore(store) {
  if (typeof store?.initializeReadOnly !== 'function') {
    throw new Error('Tool call record store must implement initializeReadOnly()');
  }
  store.initializeReadOnly();
}

function handleAdminAssetRequest(req, res, store) {
  applyBaseSecurityHeaders(res);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return sendJsonError(res, 405, 'Method not allowed.');
  }

  const sha256 = normalizeSha256(req.params.sha256);
  if (!sha256) {
    return sendJsonError(res, 400, 'Invalid asset digest.');
  }

  try {
    ensureReadOnlyStore(store);
    return serveBlobResponse(req, res, store, sha256);
  } catch (error) {
    console.error('[TcrAssetRoutes] Failed to serve admin asset:', error.message);
    return sendJsonError(res, 500, 'Failed to load asset.');
  }
}

function createSignedAssetRouter({ store, getHmacKey, rateLimit } = {}) {
  const router = express.Router();
  const checkRateLimit = createSoftRateLimiter(rateLimit);

  router.all('/:recordId/:sha256', (req, res) => {
    applyBaseSecurityHeaders(res);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return sendJsonError(res, 405, 'Method not allowed.');
    }

    const limitState = checkRateLimit(normalizeClientIp(req));
    if (!limitState.allowed) {
      res.setHeader('Retry-After', String(limitState.retryAfterSec));
      return sendJsonError(res, 429, 'Too many asset requests.');
    }

    // 1. Validate parameter formats
    const recordId = normalizeRecordId(req.params.recordId);
    const sha256 = normalizeSha256(req.params.sha256);
    if (!recordId || !sha256) {
      return sendJsonError(res, 400, 'Invalid asset identifier.');
    }

    const sig = typeof req.query?.sig === 'string' ? req.query.sig : '';
    if (!SIG_HEX_RE.test(sig)) {
      return sendJsonError(res, 403, 'Invalid asset signature.');
    }

    // 2. Verify HMAC signature before touching SQLite
    const hmacKey = typeof getHmacKey === 'function' ? getHmacKey() : null;
    if (!hmacKey) {
      return sendJsonError(res, 503, 'Asset signing key unavailable.');
    }
    if (!verifyAssetSignature(recordId, sha256, sig, hmacKey)) {
      return sendJsonError(res, 403, 'Invalid asset signature.');
    }

    try {
      ensureReadOnlyStore(store);
      // 3. Verify record <-> asset linkage for instant revocation on delete/expiry
      if (!store.hasRecordAsset(recordId, sha256)) {
        return sendJsonError(res, 404, 'Asset not found.');
      }
      // 4. Negotiate ETag / HEAD with zero BLOB read, then serve BLOB on GET
      return serveBlobResponse(req, res, store, sha256);
    } catch (error) {
      console.error('[TcrAssetRoutes] Failed to serve signed asset:', error.message);
      return sendJsonError(res, 500, 'Failed to load asset.');
    }
  });

  router.use((_req, res) => sendJsonError(res, 404, 'Asset not found.'));
  return router;
}

module.exports = {
  SHA256_RE,
  SIG_HEX_RE,
  RECORD_ID_RE,
  normalizeSha256,
  normalizeRecordId,
  computeAssetSignature,
  verifyAssetSignature,
  buildSignedAssetPath,
  isTcrAssetRequestPath,
  stripCorsHeaders,
  applyBaseSecurityHeaders,
  handleAdminAssetRequest,
  createSignedAssetRouter
};
