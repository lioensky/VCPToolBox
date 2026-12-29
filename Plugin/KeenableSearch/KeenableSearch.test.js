'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
    main,
    buildRequest,
    KEYLESS_URL,
    KEYED_URL,
    parseApiKeys,
    sanitizeErrorText,
    loadEffectiveEnv,
    resolveProxyUrl,
} = require('./KeenableSearch');

const SAMPLE = { results: [
    { title: 'Keenable', url: 'https://keenable.ai', snippet: 'search for agents' },
    { title: '', url: 'https://example.com', description: 'desc only' },
    { title: 'no url' },
] };

function mockFetch(status = 200, payload = SAMPLE) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        return { ok: status >= 200 && status < 300, status, json: async () => payload };
    };
    return { fetchImpl, calls };
}

test('keyless request uses the public endpoint and title header', () => {
    const { url, body, headers } = buildRequest({ query: ' agents ' }, {});
    assert.equal(url, KEYLESS_URL);
    assert.deepEqual(body, { query: 'agents', max_results: 8 });
    assert.equal(headers['X-Keenable-Title'], 'VCPToolBox');
    assert.equal(headers['X-API-Key'], undefined);
});

test('KeenableKey switches to the keyed endpoint and supports custom base URL', () => {
    const { url, headers } = buildRequest({ query: 'q' }, { KeenableKey: 'k1, k2' });
    assert.equal(url, KEYED_URL);
    assert.equal(headers['X-API-Key'], 'k1');
    assert.equal(headers['X-Keenable-Title'], undefined);

    const custom = buildRequest(
        { query: 'q' },
        { KeenableKey: 'k1', KEENABLE_API_BASE_URL: 'https://keenable-mirror.example.com///' }
    );
    assert.equal(custom.url, 'https://keenable-mirror.example.com/v1/search');
    assert.throws(
        () => buildRequest({ query: 'q' }, { KEENABLE_API_BASE_URL: 'ftp://bad.example.com' }),
        /KEENABLE_API_BASE_URL/
    );
});

test('optional filters and result limits', () => {
    const { body } = buildRequest({ query: 'q', max_results: 50, site: 'github.com', published_after: '2026-11-01' }, { KeenableMaxResults: '3' });
    assert.deepEqual(body, { query: 'q', max_results: 20, site: 'github.com', published_after: '2026-11-01' });
    assert.equal(buildRequest({ query: 'q' }, { KeenableMaxResults: '3' }).body.max_results, 3);
    assert.throws(() => buildRequest({ query: 'q', published_after: 'last week' }, {}), /YYYY-MM-DD/);
    assert.throws(() => buildRequest({}, {}), /query/);
});

test('formats results as markdown and skips entries without url', async () => {
    const { fetchImpl, calls } = mockFetch();
    const res = await main({ query: 'agents' }, { env: {}, fetchImpl });
    assert.equal(res.status, 'success');
    assert.equal(calls[0].url, KEYLESS_URL);
    assert.equal(calls[0].init.method, 'POST');
    const text = res.result.content[0].text;
    assert.match(text, /1\. \*\*\[Keenable\]\(https:\/\/keenable\.ai\)\*\*\n {3}search for agents/);
    assert.match(text, /2\. \*\*\[https:\/\/example\.com\]\(https:\/\/example\.com\)\*\*\n {3}desc only/);
    assert.doesNotMatch(text, /no url/);
});

test('http errors become readable messages and sanitize secrets', async () => {
    const rateRes = await main(
        { query: 'q' },
        { env: {}, fetchImpl: mockFetch(429).fetchImpl, retryBaseDelayMs: 0 }
    );
    assert.match(rateRes.error, /429/);

    const secretKey = 'keen_secret_token_1234567890';
    const authFetch = async () => ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({
            code: 'invalid_api_key',
            message: `Rejected key ${secretKey}`,
        }),
    });
    const authRes = await main(
        { query: 'q' },
        { env: { KeenableKey: secretKey }, fetchImpl: authFetch, retryBaseDelayMs: 0 }
    );
    assert.match(authRes.error, /KeenableKey/);
    assert.match(authRes.error, /invalid_api_key/);
    assert.doesNotMatch(authRes.error, /keen_secret_token/);
    assert.match(authRes.error, /\[REDACTED\]/);

    const empty = await main({ query: 'q' }, { env: {}, fetchImpl: mockFetch(200, { results: [] }).fetchImpl });
    assert.match(empty.result.content[0].text, /未找到相关结果/);
});

test('explicit proxy injects dispatcher and automatically falls back to direct on proxy failure', async () => {
    let closed = false;
    const fakeDispatcher = {
        tag: 'verge-proxy',
        close: async () => { closed = true; },
    };
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, dispatcher: init.dispatcher || null });
        if (init.dispatcher) {
            const err = new TypeError('fetch failed');
            err.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' });
            throw err;
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE) };
    };

    const res = await main(
        { query: 'proxy fallback' },
        {
            env: { KEENABLE_PROXY: 'http://127.0.0.1:7890' },
            fetchImpl,
            createDispatcher: (uri) => {
                assert.equal(uri, 'http://127.0.0.1:7890');
                return fakeDispatcher;
            },
            retryBaseDelayMs: 0,
        }
    );
    assert.equal(res.status, 'success');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].dispatcher, fakeDispatcher);
    assert.equal(calls[1].dispatcher, null);
    assert.equal(closed, true);
});

test('surfaces underlying network error codes when both proxy and direct fail', async () => {
    const fakeDispatcher = { tag: 'proxy' };
    const fetchImpl = async (_url, init) => {
        if (init.dispatcher) {
            const err = new TypeError('fetch failed');
            err.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' });
            throw err;
        }
        const err = new TypeError('fetch failed');
        err.cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
        throw err;
    };

    const res = await main(
        { query: 'dual fail' },
        {
            env: { KEENABLE_PROXY: 'http://127.0.0.1:7890', KEENABLE_MAX_RETRIES: '1' },
            fetchImpl,
            dispatcher: fakeDispatcher,
            retryBaseDelayMs: 0,
        }
    );
    assert.equal(res.status, 'error');
    assert.match(res.error, /ECONNREFUSED/);
    assert.match(res.error, /UND_ERR_CONNECT_TIMEOUT/);
});

test('rotates across comma-separated KeenableKey entries and optionally falls back to public endpoint', async () => {
    const seenHeaders = [];
    const seenUrls = [];
    const fetchImpl = async (url, init) => {
        seenUrls.push(url);
        seenHeaders.push(init.headers);
        if (init.headers['X-API-Key'] === 'keen_dead_key_11111111') {
            return { ok: false, status: 401, text: async () => '{"code":"invalid_api_key"}' };
        }
        if (init.headers['X-API-Key'] === 'keen_limited_key_22222222') {
            return { ok: false, status: 429, text: async () => '{"code":"rate_limit_exceeded"}' };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE) };
    };

    const rotateRes = await main(
        { query: 'multi key' },
        {
            env: { KeenableKey: 'keen_dead_key_11111111, keen_limited_key_22222222, keen_good_key_33333333' },
            fetchImpl,
            retryBaseDelayMs: 0,
            shuffle: false,
        }
    );
    assert.equal(rotateRes.status, 'success');
    assert.deepEqual(seenUrls, [KEYED_URL, KEYED_URL, KEYED_URL]);
    assert.equal(seenHeaders[2]['X-API-Key'], 'keen_good_key_33333333');

    seenUrls.length = 0;
    seenHeaders.length = 0;
    const publicFallbackRes = await main(
        { query: 'fallback public' },
        {
            env: {
                KeenableKey: 'keen_dead_key_11111111, keen_limited_key_22222222',
                KEENABLE_FALLBACK_PUBLIC: 'true',
            },
            fetchImpl,
            retryBaseDelayMs: 0,
            shuffle: false,
        }
    );
    assert.equal(publicFallbackRes.status, 'success');
    assert.deepEqual(seenUrls, [KEYED_URL, KEYED_URL, KEYLESS_URL]);
    assert.equal(seenHeaders[2]['X-Keenable-Title'], 'VCPToolBox');
});

test('retries transient 5xx and truncated JSON responses before succeeding', async () => {
    let attempt = 0;
    const fetchImpl = async () => {
        attempt += 1;
        if (attempt === 1) {
            return { ok: false, status: 502, text: async () => 'Bad Gateway' };
        }
        if (attempt === 2) {
            return { ok: true, status: 200, text: async () => '{"results": [' };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(SAMPLE) };
    };

    const res = await main(
        { query: 'transient retry' },
        { env: { KEENABLE_MAX_RETRIES: '2' }, fetchImpl, retryBaseDelayMs: 0 }
    );
    assert.equal(res.status, 'success');
    assert.equal(attempt, 3);
});

test('resolveProxyUrl and loadEffectiveEnv respect explicit proxy gate and layered fallback', () => {
    assert.equal(resolveProxyUrl({ HTTP_PROXY: 'http://127.0.0.1:7890' }), '');
    assert.equal(
        resolveProxyUrl({ HTTP_PROXY: 'http://127.0.0.1:7890', KEENABLE_USE_SYSTEM_PROXY: 'true' }),
        'http://127.0.0.1:7890'
    );
    assert.equal(
        resolveProxyUrl({
            KEENABLE_PROXY: 'http://127.0.0.1:1080',
            HTTP_PROXY: 'http://127.0.0.1:7890',
            KEENABLE_USE_SYSTEM_PROXY: 'true',
        }),
        'http://127.0.0.1:1080'
    );
    assert.deepEqual(parseApiKeys(' k1 , k2,k1 ,, '), ['k1', 'k2']);
    assert.equal(
        sanitizeErrorText('err keen_abcdefghijklmnop http://user:pass@127.0.0.1:7890'),
        'err [REDACTED] http://[REDACTED]@127.0.0.1:7890'
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keenable-env-'));
    try {
        const pluginEnvPath = path.join(tmpDir, 'plugin.env');
        const rootEnvPath = path.join(tmpDir, 'root.env');
        fs.writeFileSync(pluginEnvPath, 'KeenableKey=\nKEENABLE_PROXY=http://127.0.0.1:7890\n', 'utf8');
        fs.writeFileSync(rootEnvPath, 'KeenableKey=root_key_value\nKEENABLE_PROXY=http://127.0.0.1:9999\n', 'utf8');

        const merged = loadEffectiveEnv({}, { pluginEnvPath, rootEnvPath });
        assert.equal(merged.KeenableKey, 'root_key_value');
        assert.equal(merged.KEENABLE_PROXY, 'http://127.0.0.1:7890');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('plugin-manifest jev and Inf contract declarations pass registry validation', () => {
    const manifest = require('./plugin-manifest.json');
    const registry = require('../../modules/jevThirdPartyRegistry');
    const compiler = require('../../modules/manifestContractCompiler');

    const schemaRegistry = new registry.JevThirdPartyRegistry({ officialConfig: { categories: {} } });
    const result = schemaRegistry.validateDeclaration(manifest);
    assert.equal(result.validation.status, 'valid');
    assert.deepEqual(result.validation.errors, []);
    assert.equal(result.callTemplate, '{信息获取} `KeenableSearch` 【主要内容】[约束]');

    if (registry.getOfficialPluginNames().has(manifest.name)) {
        const officialCheck = registry.validateDeclaration(manifest);
        assert.match(officialCheck.validation.errors.join(' '), /官方 JEV 配置集中管理/);
    }
    const compiled = compiler.compileInfPlugin(manifest);
    assert.equal(compiled.agentCallable, true);
    assert.match(compiled.infText, /KeenableSearch/);
    assert.match(compiled.infText, /published_after\?:string/);
});
