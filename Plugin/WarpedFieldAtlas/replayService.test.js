'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { parseReplayInput, runLiveReplay } = require('./lib/replayService');

const folder = '合成日记';
const input = { text: '从未索引过的查询句', folder };
function fixture() {
    const item = { chunkId: 123, dbName: folder, retrievalEngine: 'rivermemo_v5',
        sourceFile: 'C:/private/winner.txt', text: '最终命中正文', matched_tags: ['与加分无关'] };
    const response = {
        recallPools: { warped: [123] },
        warpedMemoObservation: { artifactSig: 'asset-1' },
        warpedRiver: {
            diagnostics: { chunkRouting: { path: 'scope-exact-warped', queryRadius: 2.4,
                replay: { directExactIds: [123, 124], exactDistances: [[123, 0.48], [124, -1], [999, 1]] } } },
            propagationReplay: { events: [], retainedTotal: 0 },
            queryRiverGraph: { nodes: [{ id: 5, name: '起点', hop: 0 }] },
            results: [item], candidateDiagnostics: [{
                ...item, baseScore: 0.7, fieldResonanceBonus: 0.1, pathBonus: 0.05,
                graphBonus: 0.02, anchorBonus: 0.01, scoreClipping: 0, score: 0.78,
                topologyV3: { wormholeUnified: {
                    mode: 'continuous-shared-topology-budget', active: true,
                    previousGraphBonus: 0.01, transportRequested: 0.04,
                    appliedGraphBonus: 0.02, winner: 'private-route',
                } },
            }],
        },
    };
    let requests = 0;
    const deps = {
        signal: new AbortController().signal,
        kb: {
            config: { apiUrl: 'http://127.0.0.1:9/', apiKey: 'private-key', model: 'provider/index-model', modelSig: 'index-model', dimension: 2 },
            async executeLightMemoQuery(query, options) {
                assert.equal(query.text, input.text);
                assert.deepEqual(query.vector, Float32Array.of(1, 2));
                assert.deepEqual(options.scope, { exactDiaryNames: [folder], searchAll: false });
                assert.equal(options.includeWarpedReplay, true);
                assert.equal(options.abMode, true);
                assert.equal(options.signal, deps.signal);
                return response;
            },
        },
        getDiaries: async () => [folder],
        async fetchImpl(url, options) {
            requests++;
            assert.equal(url, 'http://127.0.0.1:9/v1/embeddings');
            assert.equal(options.signal, deps.signal);
            assert.equal(options.redirect, 'error');
            assert.equal(JSON.parse(options.body).model, 'provider/index-model');
            assert.deepEqual(JSON.parse(options.body).input, [input.text]);
            return Response.json({ data: [{ embedding: [1, 2] }] });
        },
        async getContext(request) {
            assert.deepEqual(request.chunkIds, [123, 124]);
            assert.deepEqual(request.tagIds, [5]);
            assert.equal(request.artifactSig, 'asset-1');
            // 快照按向量空间签名比对，不按请求用的模型名。
            assert.equal(request.model, 'index-model');
            return {
                fields: { tag: { maxRadius: 3, points: [[0, 1, 5]] },
                    chunk: { maxRadius: 3, points: [[0, 1, 123], [1, 2, 124]] } },
                captureChunkNames: new Map([[124, '候选标题']]),
            };
        },
    };
    return { deps, response, requests: () => requests };
}

test('正式新句复用索引模型与严格范围，投影仅包含本次 V5 的证据', async () => {
    const { deps, requests } = fixture();
    const record = await runLiveReplay(parseReplayInput(input), deps);
    assert.equal(requests(), 1);
    assert.equal(record.schema, 1);
    assert.equal(record.candidate.source, null);
    assert.equal(record.evidence.queryRadius, 2.4);
    assert.equal(record.evidence.queryText, input.text);
    assert.deepEqual(record.evidence.hitTexts, [[1, { file: 'winner.txt', text: '最终命中正文' }]]);
    assert.deepEqual(record.evidence.chunkNames, [[2, '候选标题']]);
    assert.deepEqual(record.evidence.scores, [[1, {
        base: 0.7, path: 0.05, graph: 0.02, anchor: 0.01, clipping: 0, final: 0.78,
        previousGraph: 0.01, requestedTransport: 0.04, appliedGraph: 0.02,
    }]]);
    assert.deepEqual(record.evidence.exactDistances, [[1, 0.48]]);
    assert.deepEqual(record.candidate.ranked, [1]);
    assert.deepEqual(record.candidate.hits, [1]);
    assert.doesNotMatch(JSON.stringify(record), /private|index-model|与加分无关/);
});

test('错误输入和不存在的日记在嵌入之前被拒绝', async () => {
    for (const text of ['', ['前', '后'].join(String.fromCharCode(10)), '甲'.repeat(501)]) {
        assert.throws(() => parseReplayInput({ folder, text }), { status: 400 });
    }
    const { deps, requests } = fixture();
    await assert.rejects(runLiveReplay({ ...input, folder: '日记' }, deps), { status: 400 });
    assert.equal(requests(), 0);
});

test('旧原生模块不返回追踪时不可用对照结果替代', async () => {
    const { deps, response } = fixture();
    delete response.warpedRiver.propagationReplay;
    deps.getContext = () => assert.fail('不应读取底图');
    await assert.rejects(runLiveReplay(input, deps), { status: 409 });
});

test('错误维度、零向量及嵌入响应失败不进入检索或泄露上游正文', async () => {
    for (const response of [
        Response.json({ data: [{ embedding: [1] }] }),
        Response.json({ data: [{ embedding: [0, 0] }] }),
        Response.json({ data: [{ embedding: [1e40, 2] }] }),
        new Response('上游秘密', { status: 500 }),
    ]) {
        const { deps } = fixture();
        deps.fetchImpl = async () => response;
        deps.kb.executeLightMemoQuery = () => assert.fail('不应开始检索');
        await assert.rejects(runLiveReplay(input, deps), error => {
            assert.equal(error.status, 502);
            assert.doesNotMatch(error.message, /上游秘密|private-key/);
            return true;
        });
    }
});

test('取消后不把已完成的嵌入继续送入检索', async () => {
    const { deps } = fixture();
    const controller = new AbortController();
    deps.signal = controller.signal;
    deps.fetchImpl = async () => {
        controller.abort();
        return Response.json({ data: [{ embedding: [1, 2] }] });
    };
    deps.kb.executeLightMemoQuery = () => assert.fail('不应开始检索');
    await assert.rejects(runLiveReplay(input, deps), { name: 'AbortError' });
});
test('场图子进程拒绝不匹配的底图，压缩场不为可选距离做全场扫描', () => {
    const { replayContext } = require('./lib/replayContext');
    const field = { index: { config: { radiusMax: 3 }, ids: [5], radius: [1], dimension: 2 },
        layout: { angle: [0] }, geometry: { supported: true },
        located: { artifact: { sig: 'asset-1' } }, snapshot: { model: 'index-model' } };
    const atlas = {
        fieldOf: () => field,
        replayChunkMetadata: () => [],
        canLoadExact: () => false,
        chunkQueryRadius: () => assert.fail('压缩场不应重算距离'),
    };
    const request = { folder, tagIds: [5], chunkIds: [5], artifactSig: 'asset-1', model: 'index-model',
        vector: Float32Array.of(1, 2), queryRadius: 1, observed: [[5, 0.1]] };
    assert.throws(() => replayContext(atlas, { ...request, model: 'other-model' }), { status: 409 });
    assert.throws(() => replayContext(atlas, { ...request, artifactSig: 'old' }), { status: 409 });
    const context = replayContext(atlas, request);
    assert.deepEqual(context.fields.chunk.points, [[0, 1, 5]]);
    assert.equal(context.captureDistances, undefined);
});

test('已注册的 POST 回放拒绝坏输入和副本配置，且禁止缓存', async () => {
    const { registerApiRoutes } = require('./WarpedFieldAtlas');
    let handle;
    registerApiRoutes({ get() {}, post(route, fn) {
        assert.equal(route, '/replay');
        handle = fn;
    } }, { WARPED_ATLAS_LIBRARY: 'fixture-copy' }, __dirname);
    for (const [body, status] of [[{ text: '', folder }, 400], [input, 409]]) {
        const headers = new Map();
        const res = {
            setHeader: (name, value) => headers.set(name, value),
            status(code) { assert.equal(code, status); return this; },
            json(data) { assert.equal(typeof data.message, 'string'); return status; },
        };
        assert.equal(await handle({ body }, res), status);
        assert.equal(headers.get('Cache-Control'), 'no-store');
    }
});

test('场图只读子进程无头启动、并发复用并在 shutdown 后立即释放 SQLite 文件锁', async t => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { DatabaseSync } = require('node:sqlite');
    const { registerApiRoutes, shutdown } = require('./WarpedFieldAtlas');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-worker-converge-'));
    t.after(async () => {
        await shutdown();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const db = new DatabaseSync(path.join(dir, 'knowledge_base.sqlite'));
    db.exec(`CREATE TABLE files(id INTEGER, diary_name TEXT, path TEXT);
        INSERT INTO files VALUES(1, '甲日记', 'a.txt'), (2, '乙日记', 'b.txt');`);
    db.close();

    let handleGet;
    registerApiRoutes({
        get(_routes, fn) { handleGet = fn; },
        post() {},
    }, {
        WARPED_ATLAS_LIBRARY: dir,
        WARPED_ATLAS_MESSAGES: path.join(dir, 'no_messages.db'),
    }, __dirname);

    const callGet = async (reqPath, query = {}) => {
        let payload = null;
        let statusCode = 200;
        const res = {
            setHeader() {},
            type() { return this; },
            status(code) { statusCode = code; return this; },
            send(body) { payload = JSON.parse(body); return this; },
            json(data) { payload = data; return this; },
        };
        await handleGet({ path: reqPath, query }, res);
        return { statusCode, payload };
    };

    const [diariesRes, statusRes] = await Promise.all([
        callGet('/diaries'),
        callGet('/status'),
    ]);
    assert.equal(diariesRes.statusCode, 200);
    assert.deepEqual(diariesRes.payload, { diaries: ['乙日记', '甲日记'].sort() });
    assert.equal(statusRes.statusCode, 200);
    assert.equal(typeof statusRes.payload, 'object');

    await shutdown();
    // Windows 下若子进程未退出或 SQLite 句柄未关闭，非 force 删除会抛 EBUSY。
    fs.rmSync(dir, { recursive: true });
    assert.equal(fs.existsSync(dir), false);
});