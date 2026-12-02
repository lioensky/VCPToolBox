'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

const {
    decompressHttpBuffer,
    detectCharset,
    decodeTextBuffer,
    assertReadableText
} = require('../Plugin/UrlFetch/httpResponseDecoder');
const urlFetch = require('../Plugin/UrlFetch/UrlFetch');

// Pre-encoded GBK bytes for:
// "测试中文页面标题：这是一段采用GBK编码的正文内容，用于验证直接HTTP抓取能够正确解码中文字符，避免出现大面积乱码。"
// Built via known GBK code points so the test has zero external encoding dependencies.
const GBK_PHRASE = Buffer.from([
    0xb2, 0xe2, 0xca, 0xd4, // 测试
    0xd6, 0xd0, 0xce, 0xc4, // 中文
    0xd2, 0xb3, 0xc3, 0xe6, // 页面
    0xb1, 0xea, 0xcc, 0xe2, // 标题
    0xa3, 0xba,             // ：
    0xc4, 0xe3, 0xba, 0xc3, // 你好
    0xca, 0xc0, 0xbd, 0xe7  // 世界
]);
const EXPECTED_GBK_TEXT = '测试中文页面标题：你好世界';

function buildLongHtml(title, bodyParagraph) {
    const repeated = `${bodyParagraph} `.repeat(10);
    return `<!doctype html><html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${repeated}</p></article></body></html>`;
}

function startTestServer(handler) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                baseUrl: `http://127.0.0.1:${addr.port}`,
                close: () => new Promise(res => server.close(res))
            });
        });
    });
}

test('decompressHttpBuffer handles gzip, x-gzip, deflate, raw deflate, br, and chained encodings', () => {
    const payload = Buffer.from('Hello UrlFetch decompression 你好世界', 'utf8');

    const gz = zlib.gzipSync(payload);
    assert.deepEqual(decompressHttpBuffer(gz, 'gzip', { maxBytes: 1024 }).buffer, payload);
    assert.deepEqual(decompressHttpBuffer(gz, 'x-gzip', { maxBytes: 1024 }).buffer, payload);

    const def = zlib.deflateSync(payload);
    assert.deepEqual(decompressHttpBuffer(def, 'deflate', { maxBytes: 1024 }).buffer, payload);

    const rawDef = zlib.deflateRawSync(payload);
    assert.deepEqual(decompressHttpBuffer(rawDef, 'deflate', { maxBytes: 1024 }).buffer, payload);

    const br = zlib.brotliCompressSync(payload);
    assert.deepEqual(decompressHttpBuffer(br, 'br', { maxBytes: 1024 }).buffer, payload);

    // Chained: gzip applied first, then brotli applied outside.
    const chained = zlib.brotliCompressSync(zlib.gzipSync(payload));
    assert.deepEqual(decompressHttpBuffer(chained, 'gzip, br', { maxBytes: 1024 }).buffer, payload);

    // Identity leaves buffer untouched.
    assert.deepEqual(decompressHttpBuffer(payload, 'identity', { maxBytes: 1024 }).buffer, payload);
});

test('decompressHttpBuffer sniffs gzip magic when Content-Encoding header is missing', () => {
    const payload = Buffer.from('Compressed without header 你好世界', 'utf8');
    const gz = zlib.gzipSync(payload);
    const result = decompressHttpBuffer(gz, '', { maxBytes: 1024 });
    assert.equal(result.decompressed, true);
    assert.deepEqual(result.buffer, payload);
});

test('decompressHttpBuffer rejects zip bombs and unsupported encodings', () => {
    const bomb = zlib.gzipSync(Buffer.alloc(4096, 0x41));
    assert.throws(
        () => decompressHttpBuffer(bomb, 'gzip', { maxBytes: 512 }),
        /超过.*限制/
    );

    assert.throws(
        () => decompressHttpBuffer(Buffer.from('fake-compressed'), 'lzma', { maxBytes: 1024 }),
        /不支持的响应压缩编码/
    );
});

test('decodeTextBuffer detects BOM, HTTP charset header, and HTML meta charset', () => {
    // 1. HTTP Content-Type header charset=gbk
    const fromHeader = decodeTextBuffer(GBK_PHRASE, 'text/html; charset=gbk');
    assert.equal(fromHeader.text, EXPECTED_GBK_TEXT);

    // 2. HTML <meta charset="gb2312"> without HTTP charset header
    const htmlWithMeta = Buffer.concat([
        Buffer.from('<html><head><meta charset="gb2312"></head><body><p>', 'latin1'),
        GBK_PHRASE,
        Buffer.from('</p></body></html>', 'latin1')
    ]);
    assert.equal(detectCharset(htmlWithMeta, 'text/html'), 'gb18030');
    assert.ok(decodeTextBuffer(htmlWithMeta, 'text/html').text.includes(EXPECTED_GBK_TEXT));

    // 3. HTML <meta http-equiv="Content-Type" content="text/html; charset=gbk">
    const htmlWithHttpEquiv = Buffer.concat([
        Buffer.from('<html><head><meta http-equiv="Content-Type" content="text/html; charset=gbk"></head><body>', 'latin1'),
        GBK_PHRASE,
        Buffer.from('</body></html>', 'latin1')
    ]);
    assert.ok(decodeTextBuffer(htmlWithHttpEquiv, 'text/html').text.includes(EXPECTED_GBK_TEXT));

    // 4. UTF-16LE BOM decodes cleanly without NUL chars in resulting string
    const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello 中文 UTF-16', 'utf16le')]);
    const decodedUtf16 = decodeTextBuffer(utf16le, 'text/plain');
    assert.equal(decodedUtf16.text, 'Hello 中文 UTF-16');
    assert.doesNotThrow(() => assertReadableText(decodedUtf16.text));

    // 5. Unknown charset label falls back safely to utf-8
    const fallback = decodeTextBuffer(Buffer.from('Normal UTF-8 text', 'utf8'), 'text/plain; charset=not-a-real-charset');
    assert.equal(fallback.text, 'Normal UTF-8 text');
});

test('assertReadableText accepts normal text and rejects binary/garbled payloads', () => {
    assert.doesNotThrow(() => assertReadableText('正常中文段落与 English code:\n\tconst x = 1;\n偶尔有 1 个坏字 \uFFFD 不应误杀。'));

    // NUL byte
    assert.throws(() => assertReadableText('prefix\u0000suffix'), /NUL/);

    // High control character ratio
    const controlGarbage = 'abc\x01\x02\x03\x04\x05\x06\x07\x08\x0e\x0f\x10\x11\x12\x13\x14\x15def';
    assert.throws(() => assertReadableText(controlGarbage), /不可打印控制字符/);

    // High U+FFFD replacement ratio (e.g., raw compressed or misdecoded GBK bytes)
    const fffdGarbage = 'Z\uFFFD\uFFFD\uFFFD\uFFFDE|f\uFFFD g gq 3 h\uFFFD+]Z[G\uFFFDW\uFFFDwsM\uFFFD\uFFFDmt\uFFFD\uFFFD\uFFFD\uFFFD';
    assert.throws(() => assertReadableText(fffdGarbage), /U\+FFFD/);
});

test('UrlFetch direct HTTP decompresses gzip, br, and headerless gzip responses', async () => {
    const html = buildLongHtml('压缩测试页面', '这是一段用于验证压缩响应自动解压功能的中文正文段落。');
    const srv = await startTestServer((req, res) => {
        if (req.url === '/gzip') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip' });
            res.end(zlib.gzipSync(Buffer.from(html, 'utf8')));
            return;
        }
        if (req.url === '/br') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'br' });
            res.end(zlib.brotliCompressSync(Buffer.from(html, 'utf8')));
            return;
        }
        if (req.url === '/headerless-gzip') {
            // Simulate broken upstream/CDN sending gzip bytes without Content-Encoding header
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(zlib.gzipSync(Buffer.from(html, 'utf8')));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        for (const route of ['/gzip', '/br', '/headerless-gzip']) {
            const text = await urlFetch._directHttp.fetchWithDirectHttp(`${srv.baseUrl}${route}`);
            assert.match(text, /压缩测试页面/);
            assert.match(text, /自动解压功能/);
            assert.doesNotMatch(text, /\uFFFD/);
        }
    } finally {
        await srv.close();
    }
});

test('UrlFetch direct HTTP decodes GBK/GB2312 pages from header and meta tags', async () => {
    const repeatedGbk = Buffer.concat(Array.from({ length: 10 }, () => Buffer.concat([GBK_PHRASE, Buffer.from(' ')])));
    const gbkHtml = Buffer.concat([
        Buffer.from('<!doctype html><html><head><title>', 'latin1'),
        GBK_PHRASE,
        Buffer.from('</title></head><body><article><p>', 'latin1'),
        repeatedGbk,
        Buffer.from('</p></article></body></html>', 'latin1')
    ]);
    const gbkMetaHtml = Buffer.concat([
        Buffer.from('<!doctype html><html><head><meta charset="gb2312"><title>', 'latin1'),
        GBK_PHRASE,
        Buffer.from('</title></head><body><article><p>', 'latin1'),
        repeatedGbk,
        Buffer.from('</p></article></body></html>', 'latin1')
    ]);

    const srv = await startTestServer((req, res) => {
        if (req.url === '/gbk-header') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
            res.end(gbkHtml);
            return;
        }
        if (req.url === '/gbk-meta') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(gbkMetaHtml);
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        const fromHeader = await urlFetch._directHttp.fetchWithDirectHttp(`${srv.baseUrl}/gbk-header`);
        assert.ok(fromHeader.includes(EXPECTED_GBK_TEXT));
        assert.doesNotMatch(fromHeader, /\uFFFD/);

        const fromMeta = await urlFetch._directHttp.fetchWithDirectHttp(`${srv.baseUrl}/gbk-meta`);
        assert.ok(fromMeta.includes(EXPECTED_GBK_TEXT));
        assert.doesNotMatch(fromMeta, /\uFFFD/);
    } finally {
        await srv.close();
    }
});

test('UrlFetch direct HTTP rejects unreadable binary/garbled payloads instead of returning them as plain text', async () => {
    // Raw brotli bytes sent WITHOUT Content-Encoding header (simulates opaque binary / unknown compression)
    const opaqueCompressed = zlib.brotliCompressSync(Buffer.from('Repeated body '.repeat(60), 'utf8'));
    // Misdeclared UTF-8 page whose bytes are actually GBK (produces dense U+FFFD)
    const repeatedGbk = Buffer.concat(Array.from({ length: 12 }, () => GBK_PHRASE));
    const misdeclaredUtf8Html = Buffer.concat([
        Buffer.from('<!doctype html><html><body><article><p>', 'latin1'),
        repeatedGbk,
        Buffer.from('</p></article></body></html>', 'latin1')
    ]);

    const srv = await startTestServer((req, res) => {
        if (req.url === '/opaque-binary') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(opaqueCompressed);
            return;
        }
        if (req.url === '/misdeclared-utf8') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(misdeclaredUtf8Html);
            return;
        }
        if (req.url === '/redirect-high-risk') {
            res.writeHead(302, { Location: 'https://www.bilibili.com/video/BV1test123456' });
            res.end();
            return;
        }
        res.writeHead(404);
        res.end();
    });

    try {
        await assert.rejects(
            urlFetch._directHttp.fetchWithDirectHttp(`${srv.baseUrl}/opaque-binary`),
            /直接读取失败.*(NUL|控制字符|U\+FFFD)/
        );

        await assert.rejects(
            urlFetch._directHttp.fetchWithDirectHttp(`${srv.baseUrl}/misdeclared-utf8`),
            /直接读取失败.*U\+FFFD/
        );

        await assert.rejects(
            urlFetch._directHttp.fetchWithDirectHttp(`${srv.baseUrl}/redirect-high-risk`),
            /重定向目标属于高风险域名.*回退浏览器/
        );
    } finally {
        await srv.close();
    }
});
