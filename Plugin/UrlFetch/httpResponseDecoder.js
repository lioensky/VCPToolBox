'use strict';

const zlib = require('zlib');

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;
const GZIP_METHOD_DEFLATE = 0x08;

const CHARSET_ALIASES = new Map([
    ['utf8', 'utf-8'],
    ['utf-8', 'utf-8'],
    ['gb2312', 'gb18030'],
    ['gb_2312', 'gb18030'],
    ['gb_2312-80', 'gb18030'],
    ['csgb2312', 'gb18030'],
    ['gbk', 'gb18030'],
    ['cp936', 'gb18030'],
    ['ms936', 'gb18030'],
    ['x-gbk', 'gb18030'],
    ['gb18030', 'gb18030'],
    ['latin1', 'windows-1252'],
    ['iso-8859-1', 'windows-1252'],
    ['iso8859-1', 'windows-1252'],
    ['iso_8859-1', 'windows-1252'],
    ['ascii', 'utf-8'],
    ['us-ascii', 'utf-8']
]);

function hasGzipSignature(buffer) {
    return Buffer.isBuffer(buffer) &&
        buffer.length >= 3 &&
        buffer[0] === GZIP_MAGIC_0 &&
        buffer[1] === GZIP_MAGIC_1 &&
        buffer[2] === GZIP_METHOD_DEFLATE;
}

function parseContentEncodings(headerValue) {
    if (!headerValue) return [];
    const raw = Array.isArray(headerValue) ? headerValue.join(',') : String(headerValue);
    return raw
        .split(',')
        .map(part => part.trim().toLowerCase())
        .filter(enc => enc && enc !== 'identity');
}

function formatLimitError(maxBytes) {
    if (Number.isFinite(maxBytes) && maxBytes > 0) {
        return `响应解压后超过 ${(maxBytes / 1024 / 1024).toFixed(1)}MB 限制`;
    }
    return '响应解压后超过大小限制';
}

function decompressSingleLayer(buffer, encoding, maxBytes) {
    const options = Number.isFinite(maxBytes) && maxBytes > 0 ? { maxOutputLength: maxBytes } : undefined;
    try {
        if (encoding === 'gzip' || encoding === 'x-gzip') {
            return zlib.gunzipSync(buffer, options);
        }
        if (encoding === 'deflate') {
            try {
                return zlib.inflateSync(buffer, options);
            } catch (inflateErr) {
                if (inflateErr && inflateErr.code === 'ERR_BUFFER_TOO_LARGE') throw inflateErr;
                return zlib.inflateRawSync(buffer, options);
            }
        }
        if (encoding === 'br') {
            return zlib.brotliDecompressSync(buffer, options);
        }
        if (encoding === 'zstd') {
            if (typeof zlib.zstdDecompressSync === 'function') {
                return zlib.zstdDecompressSync(buffer, options);
            }
            throw new Error(`不支持的响应压缩编码: ${encoding}`);
        }
        throw new Error(`不支持的响应压缩编码: ${encoding}`);
    } catch (error) {
        if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
            throw new Error(formatLimitError(maxBytes));
        }
        if (error && /不支持的响应压缩编码/.test(error.message)) {
            throw error;
        }
        throw new Error(`响应解压失败 (${encoding}): ${error.message}`);
    }
}

function decompressHttpBuffer(rawBuffer, contentEncodingHeader, options = {}) {
    if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
        return { buffer: rawBuffer || Buffer.alloc(0), decompressed: false, encodings: [] };
    }

    const { maxBytes = 0, allowMagicGzipFallback = true } = options;
    const encodings = parseContentEncodings(contentEncodingHeader);

    if (encodings.length > 0) {
        let current = rawBuffer;
        // HTTP Content-Encoding lists encodings in the order applied; decode in reverse.
        for (let i = encodings.length - 1; i >= 0; i--) {
            current = decompressSingleLayer(current, encodings[i], maxBytes);
        }
        return { buffer: current, decompressed: true, encodings };
    }

    if (allowMagicGzipFallback && hasGzipSignature(rawBuffer)) {
        try {
            const decompressed = decompressSingleLayer(rawBuffer, 'gzip', maxBytes);
            return { buffer: decompressed, decompressed: true, encodings: ['gzip(sniffed)'] };
        } catch (error) {
            if (error && error.message.includes('超过')) {
                throw error;
            }
            // If magic bytes were coincidental and decompression fails, leave original buffer
            // so downstream PDF detection or readable-text guard can handle or reject it.
        }
    }

    return { buffer: rawBuffer, decompressed: false, encodings: [] };
}

function normalizeCharsetLabel(rawLabel) {
    if (!rawLabel) return null;
    const cleaned = String(rawLabel).trim().replace(/^["']+|["']+$/g, '').toLowerCase();
    if (!cleaned) return null;
    return CHARSET_ALIASES.get(cleaned) || cleaned;
}

function detectBomCharset(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 2) return null;
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        return 'utf-8';
    }
    if (buffer[0] === 0xff && buffer[1] === 0xfe) {
        return 'utf-16le';
    }
    if (buffer[0] === 0xfe && buffer[1] === 0xff) {
        return 'utf-16be';
    }
    return null;
}

function extractCharsetFromContentType(contentTypeHeader) {
    if (!contentTypeHeader) return null;
    const match = String(contentTypeHeader).match(/;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i);
    if (!match) return null;
    return normalizeCharsetLabel(match[1] || match[2] || match[3]);
}

function extractCharsetFromMarkup(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1');

    const metaCharset = head.match(/<meta\s+[^>]*charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i);
    if (metaCharset) return normalizeCharsetLabel(metaCharset[1]);

    const httpEquivMeta = head.match(/<meta\s+[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([a-zA-Z0-9._-]+)/i);
    if (httpEquivMeta) return normalizeCharsetLabel(httpEquivMeta[1]);

    const xmlEncoding = head.match(/<\?xml\s+[^>]*encoding\s*=\s*["']([a-zA-Z0-9._-]+)["']/i);
    if (xmlEncoding) return normalizeCharsetLabel(xmlEncoding[1]);

    return null;
}

function detectCharset(buffer, contentTypeHeader) {
    return detectBomCharset(buffer) ||
        extractCharsetFromContentType(contentTypeHeader) ||
        extractCharsetFromMarkup(buffer) ||
        'utf-8';
}

function decodeTextBuffer(buffer, contentTypeHeader) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return { text: '', charset: 'utf-8' };
    }

    const detected = detectCharset(buffer, contentTypeHeader);
    try {
        const decoder = new TextDecoder(detected, { fatal: false });
        return { text: decoder.decode(buffer), charset: decoder.encoding };
    } catch {
        const fallbackDecoder = new TextDecoder('utf-8', { fatal: false });
        return { text: fallbackDecoder.decode(buffer), charset: 'utf-8' };
    }
}

function analyzeTextReadability(text, sampleLimit = 16384) {
    const str = String(text || '');
    const sample = str.length > sampleLimit ? str.slice(0, sampleLimit) : str;

    let nulCount = 0;
    let controlCount = 0;
    let replacementCount = 0;
    let nonWhitespaceCount = 0;

    for (let i = 0; i < sample.length; i++) {
        const code = sample.charCodeAt(i);
        if (code === 0) {
            nulCount++;
            controlCount++;
            nonWhitespaceCount++;
            continue;
        }
        if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
            continue;
        }
        nonWhitespaceCount++;
        if (code < 0x20 || code === 0x7f) {
            controlCount++;
        } else if (code === 0xfffd) {
            replacementCount++;
        }
    }

    const denom = Math.max(nonWhitespaceCount, 1);
    return {
        sampleLength: sample.length,
        nonWhitespaceCount,
        nulCount,
        controlCount,
        controlRatio: controlCount / denom,
        replacementCount,
        replacementRatio: replacementCount / denom
    };
}

function assertReadableText(text, options = {}) {
    const {
        sampleLimit = 16384,
        maxControlRatio = 0.02,
        minControlCount = 4,
        maxControlCount = 16,
        maxReplacementRatio = 0.05,
        minReplacementCount = 5,
        highReplacementCount = 32,
        highReplacementRatio = 0.02
    } = options;

    if (!text) return;

    const stats = analyzeTextReadability(text, sampleLimit);
    if (stats.nulCount > 0) {
        throw new Error('检测到二进制 NUL 字节，响应不是可读文本，需回退浏览器');
    }
    if (stats.controlCount >= maxControlCount ||
        (stats.controlCount >= minControlCount && stats.controlRatio >= maxControlRatio)) {
        throw new Error(
            `检测到高比例不可打印控制字符 (${stats.controlCount}/${stats.nonWhitespaceCount})，响应疑似二进制或未解压数据，需回退浏览器`
        );
    }
    if ((stats.replacementCount >= minReplacementCount && stats.replacementRatio >= maxReplacementRatio) ||
        (stats.replacementCount >= highReplacementCount && stats.replacementRatio >= highReplacementRatio)) {
        throw new Error(
            `检测到高比例乱码字符 U+FFFD (${stats.replacementCount}/${stats.nonWhitespaceCount})，响应编码不匹配或已损坏，需回退浏览器`
        );
    }
}

module.exports = {
    hasGzipSignature,
    parseContentEncodings,
    decompressHttpBuffer,
    normalizeCharsetLabel,
    detectCharset,
    decodeTextBuffer,
    analyzeTextReadability,
    assertReadableText
};
