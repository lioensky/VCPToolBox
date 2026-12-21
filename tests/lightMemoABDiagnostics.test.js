'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatDiagnostics } = require('../Plugin/LightMemo/abDiagnostics');
const { laboratory, search } = require('../Plugin/LightMemo/nativeQuery');

const cell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
const request = { coreTags: ['核心'], tagBoost: 0.5, coreBoostFactor: 1.33 };
const response = () => ({
    results: [], comparisonPool: [], tdbTopK: [],
    memoObservation: {
        queryTags: { matchedTags: ['核心'], coreTagsMatched: ['核心'] },
        effectiveTagBoost: 0.42,
        propagation: { parameters: { maxSafeHops: 4, firGamma: 0.6 } }
    },
    river: {
        algorithmVersion: 'rivermemo.conservative-topology-v2',
        omega: { omega: 0.8, omegaEdge: 1, omegaEmerge: 0.7, omegaFlow: 0.9,
            completeObservation: true },
        queryMorphology: { confidence: 0.75, narrativeWeight: 0.6 },
        parameters: { omegaGamma: 1 },
        queryRiverGraph: {
            totalNodes: 3, totalEdges: 2, truncated: true,
            nodes: [
                { id: 1, name: '核心|标签', hop: 0, sourceType: 'core', energy: 1 },
                { id: 2, name: '传播', hop: 1, sourceType: 'emergent', energy: 0.5 }
            ],
            edges: [{ sourceId: 1, targetId: 2, flow: 0.2,
                normalizedFlow: 1, wormhole: true, immediateReturn: false }]
        },
        results: [{ id: 11, chunkId: 11, score: 0.7, role: 'direct_answer',
            baseScore: 0.6, fieldScore: 0.65, fieldResonanceBonus: 0.015,
            topologyBonus: 0.02, anchorBonus: 0.08,
            coreTagsMatched: ['核心'], matchedTags: ['核心'],
            topologyV3: { graphGate: 0.8, anchorReliability: 0.9 },
            relativeTopology: { reliability: 0.8, matchedEdgeCoverage: 0.5 },
            geometry: { pathQuality: 0.7 }, observables: { closure: 0.8 } }]
    }
});

test('AB diagnostics retains omega, confidence, mapping, core tags and bounded propagation', () => {
    const output = formatDiagnostics({ _escapeMarkdownCell: cell }, request, response());
    for (const text of ['omegaEdge', 'omegaEmerge', 'omegaFlow', 'confidence',
        'maxSafeHops', 'firGamma', '实际命中 CoreTag', 'anchorReliability',
        'matchedEdgeCoverage', 'pathQuality', 'graphGate', '核心\\|标签',
        '展示已截断，计算仍使用完整观测', '→', '场共振增益', '0.0150',
        '勿重复累加场共振', 'conservative-topology-v2', '原生解析值']) {
        assert.ok(output.includes(text), text);
    }
});

test('missing graph is not misreported as no propagation; empty river is explicit', () => {
    const data = response();
    delete data.river.queryRiverGraph;
    assert.match(formatDiagnostics({ _escapeMarkdownCell: cell }, request, data),
        /不代表没有传播/);
    data.river = null;
    assert.match(formatDiagnostics({ _escapeMarkdownCell: cell }, request, data),
        /RiverMemo 未执行/);
});

test('laboratory keeps rankings and defaults to short diagnostics without changing normal search', async () => {
    const data = response();
    let lastOptions;
    const plugin = {
        excludedFolders: [],
        _parseMaidScopedFolder: () => ({ maid: '', folder: null }),
        _mergeFolderScopes: value => value,
        _parseBoolean: (value, fallback) => value ?? fallback,
        _parseBooleanAlias: () => true,
        _parseNumber: (value, fallback) => value ?? fallback,
        _parseEngineMode: () => 'rivermemo',
        _parseStringArray: value => value || [],
        _tokenize: () => [], _expandQueryTokens: () => [],
        getSingleEmbedding: async () => [1, 0],
        vectorDBManager: { executeLightMemoQuery: async (_query, options) => {
            lastOptions = options;
            assert.equal(options.warpedAb, options.abMode ? true : undefined);
            return data;
        } },
        _escapeMarkdownCell: cell,
        _detectColdKnowledgeRoute: () => null,
        _parseRerankOptions: () => ({ enabled: false }),
        _parseAIMemoOptions: () => ({ enabled: false }),
        formatResults: () => 'ordinary search'
    };
    const args = { query: '查询', folder: '日记', core_tags: ['核心'] };
    const output = await laboratory.call(plugin, args);
    assert.equal(lastOptions.candidateK, 100);
    assert.equal(lastOptions.includeFileTags, false);
    assert.match(output, /六轨实验室/);
    assert.match(output, /双曲 Chunk 候选/);
    assert.match(output, /不沿用 ANN 排名/);
    assert.match(output, /双曲 RiverMemo V5\*\*：未执行或原生未返回/);
    assert.match(output, /数学诊断速览/);
    assert.match(output, /Ω 0\.800；标签增益 0\.420；传播图 3 节点 \/ 2 边/);
    assert.match(output, /无对照候选/);
    assert.doesNotMatch(output, /RiverMemo 查询诊断|confidence/);
    assert.equal(await search.call(plugin, args), 'ordinary search');
    data.warpedTopK = [{ id: 22, text: '双曲独有', warpedScore: -0.125 }];
    data.warpedRiver = { results: [{ id: 22, text: '双曲独有', score: 0.83 }],
        diagnostics: { available: true }, algorithmVersion: 'real-native-readout' };
    data.recallPools = { tdb: [11], warped: [22], overlap: 0 };
    const warpedOutput = await laboratory.call(plugin, args);
    assert.match(warpedOutput, /22 \| 双曲独有 \| — \| — \| — \| — \| #1 \/ -0.1250 \| #1 \/ 0.8300/);
    assert.match(warpedOutput, /real-native-readout/);
    assert.match(warpedOutput, /召回池：TDB 1 条，双曲 1 条，重合 0 条/);
    assert.match(warpedOutput, /ab_details=true/);

    data.river.candidateDiagnostics = Array.from({ length: 100 },
        () => ({ id: 999, geometry: { trace: 'large-math-trace'.repeat(100) } }));
    assert.equal(await laboratory.call(plugin, { ...args, ab_details: false }), warpedOutput);
    const detailedOutput = await laboratory.call(plugin, { ...args, ab_details: true });
    assert.match(detailedOutput, /RiverMemo 查询诊断/);
    assert.match(detailedOutput, /large-math-trace/);
    assert.equal(detailedOutput.split('## 数学诊断速览')[0],
        warpedOutput.split('## 数学诊断速览')[0]);
    assert.match(detailedOutput, /未返回（请检查原生模块版本）/);
    const text = '正文'.repeat(150) + '末尾标记';
    data.comparisonPool = [{id:22,fileId:7,text}];
    data.fileTags = {7:[{id:2,name:'特异',globalFileUnique:true},{id:1,name:'共享',globalFileUnique:false}]};
    let calls = 0;
    plugin._jevRerankDocuments = async (_, docs) => { calls++; return docs.map(d => ({...d,jev_score:0.8})); };
    const full = await laboratory.call(plugin, {...args,ab_details:true,candidate_k:30});
    assert.equal(calls, 1);
    assert.equal(lastOptions.candidateK, 30);
    assert.equal(lastOptions.includeFileTags, true);
    assert.ok(full.includes(text));
    assert.equal(full.split('末尾标记').length, 2);
    assert.ok(full.includes('✦ 特异 (#2) → 共享 (#1)'));
    const lab = require('../Plugin/LightMemo/nativeQuery').laboratoryData.bind(plugin);
    await assert.rejects(lab({query:'查询',folders:[]}));
    const structured = await lab({query:'查询',folders:['A','A','B'],maid:'Bob',compareJev:false,linkLab:true});
    assert.equal(lastOptions.linkLab,true);
    assert.equal(structured.request.scope.searchAll,false);
    assert.deepEqual(lastOptions.scope.folders,['A','B']);
    assert.equal(lastOptions.scope.maid,'Bob');
    assert.equal(lastOptions.scope.labFilters,true);
    assert.equal(structured.response.fileTags[7][0].globalFileUnique,true);
    await laboratory.call(plugin, {...args,compare_jev:false});
    assert.equal(calls, 1);
});

test('2.4 diagnostics exposes out-of-top-k candidates and intent route ledger', () => {
    const data = response();
    data.river.candidateDiagnostics = [{
        ...data.river.results[0], id: 10640, chunkId: 10640,
        topologyV3: { intentReadout: {
            available: true, satisfaction: 0.6, directSatisfaction: 0.3, wormholeLift: 0.3,
            ledger: [{ seedIds: [1], weight: 1, residualEnergy: 0.8,
                directSupport: 0.3, wormholeSupport: 0.6, satisfaction: 0.6,
                routeSource: 1, routeTarget: 2 }]
        } }
    }];
    const output = formatDiagnostics({ _escapeMarkdownCell: cell }, request, data);
    for (const text of ['10640', '意图账本', '虫洞提升 0.3000',
        '核心\\|标签 → 传播', '包含 Top-K 之外']) {
        assert.ok(output.includes(text), text);
    }
});

test('source endpoint diagnostics explains shared accounting and contiguous ledger tables', () => {
    const data = response();
    data.river.algorithmVersion = 'rivermemo.source-endpoint-v2.4.1';
    data.river.results[0].topologyV3.intentReadout = {
        available: true, satisfaction: 0.5, directSatisfaction: 0.2, wormholeLift: 0.3,
        ledger: [{ seedIds: [1], weight: 1, residualEnergy: 0.8, queryExplanation: 0.4,
            directSupport: 0.2, wormholeSupport: 0.5, satisfaction: 0.5,
            routeSource: 1, routeTarget: 2, routeCurrent: 0.8,
            endpointGrounding: 0.625, routeIsWormhole: true }]
    };
    const output = formatDiagnostics({ _escapeMarkdownCell: cell }, request, data);
    for (const text of ['共享单一预算', '传播边际提升 0.3000', '查询独立解释量',
        '电流校准', '终点落地', '0.6250']) assert.ok(output.includes(text), text);
    assert.match(output, /\|---:\|---\|[^\n]+\n\| 11 \|/);
});

test('wormhole readout exposes independent score and honest approximate address outside top-k', () => {
    const data = response();
    data.river.algorithmVersion = 'rivermemo.wormhole-readout-v2.5';
    data.river.candidateDiagnostics = [{
        id: 10640, rank: 2, score: 0.5375, role: 'wormhole_endpoint',
        topologyV3: { queryScore: 0.5547, wormholeReadout: {
            available: true, sourceId: 1, targetId: 2, flow: 0.1076,
            relativeFlow: 1, endpointBodyCosine: 0.5375,
            exactTargetTag: false, edgeSourceFile: false,
            location: 'semantic-body-approximation'
        } }
    }];
    const output = formatDiagnostics({ _escapeMarkdownCell: cell }, request, data);
    for (const text of ['独立虫洞通道', '不是原查询底分加奖励', '10640',
        '0.5375', '0.5547', 'semantic-body-approximation', '核心\\|标签 → 传播',
        '文件级地址诊断', '包含 Top-K 之外']) assert.ok(output.includes(text), text);
    assert.ok(!output.includes('意图账本'));
    assert.ok(!output.includes('共享单一预算'));
});

test('auxiliary wormholes retain topology explanation and expose additive accounting', () => {
    const data = response();
    data.river.algorithmVersion = 'rivermemo.conservative-topology-v2.5fix-test2';
    data.river.parameters.wormholeScoring = 'auxiliary-only; existing topology budget; Omega gated';
    data.river.results[0].topologyV3.wormholeAuxiliary = {
        originalFinalScore: 0.68, originalGraphBonus: 0.01,
        addedGraphBonus: 0.02, addedFinalScore: 0.02,
        readout: { available: true, sourceId: 1, targetId: 2 }
    };
    const output = formatDiagnostics({ _escapeMarkdownCell: cell }, request, data);
    for (const text of ['保留原拓扑与 Ω 门控', '原最终分', '0.6800', '0.0200',
        '勿重复累加场共振', 'matchedEdgeCoverage', 'pathQuality']) {
        assert.ok(output.includes(text), text);
    }
    assert.ok(!output.includes('独立虫洞通道'));
    assert.ok(!output.includes('回退查询余弦'));
});

test('confidence RRF exposes baseline rank, explanation weight and separate fusion score', () => {
    const data = response();
    data.river.algorithmVersion = 'rivermemo.conservative-topology-v2.5-confidence-rrf';
    data.river.parameters.wormholeScoring = 'explanation-weighted-RRF';
    data.river.results[0].topologyV3.wormholeRrf = {
        active: true, baselineRank: 24, baselineScore: 0.5344,
        baselineContribution: 1 / 84, wormholeContribution: 0.0587,
        winner: { weight: 3.58, routeRank: 1, sourceId: 1, targetId: 2 }
    };
    const output = formatDiagnostics({ _escapeMarkdownCell: cell }, request, data);
    for (const text of ['解释力度 RRF', '原排名', '0.5344', '3.58',
        '不是下方原评分分项之和', 'matchedEdgeCoverage']) {
        assert.ok(output.includes(text), text);
    }
    assert.ok(!output.includes('虫洞辅助加权（保留原拓扑'));
});

test('empty Chunk diagnostics distinguishes maid filtering from missing global vectors', () => {
    const { formatScopeDiagnostics, formatSummary } = require('../Plugin/LightMemo/abDiagnostics');
    const data = { diagnostics: { scope: {
        requested: { maid: '小克', searchAll: false, folders: [] },
        globalValidChunks: 50, matchedDiaryCount: 1, matchedDiaries: ['小克的消费研究'],
        diaryChunks: 10, afterTimeChunks: 10, afterMaidChunks: 0,
        emptyReason: 'maid_signature_filter_empty'
    } } };
    let output = formatScopeDiagnostics({ _escapeMarkdownCell: cell }, {}, data);
    assert.match(output, /全局有效 Chunk：50/);
    assert.match(output, /女仆署名过滤后为空/);
    assert.match(output, /Tag 全局命中不证明/);
    assert.match(output, /不会自动扩大到全库/);
    data.warpedRiver = { diagnostics: { available: false,
        reason: 'Tag warped route unavailable; no cosine result presented as V5',
        tagRouting: { used: 'legacy' } } };
    const summary = formatSummary({ _escapeMarkdownCell: cell }, data, 0);
    assert.match(summary, /女仆署名过滤后为空/);
    assert.match(summary, /双曲 RiverMemo V5\*\*：不可用（双曲 Tag 路由不可用）；Tag 路由 legacy/);
    assert.doesNotMatch(summary, /小克的消费研究/);
    data.diagnostics.scope = { ...data.diagnostics.scope, globalValidChunks: 0,
        sqlChunks: 100, sqlVectorChunks: 90, emptyReason: 'no_valid_global_chunks' };
    output = formatScopeDiagnostics({ _escapeMarkdownCell: cell }, {}, data);
    assert.match(output, /SQL 中 Chunk：100；含向量行：90/);
    assert.match(output, /不是查询相关性不足/);
});

test('memory_ab data exposes native diagnostics with one body and no rerank', async () => {
    const owner = Object.create(require('../Plugin/LightMemo/LightMemo'));
    const item = {id:12,fileId:4,text:'only-body',sourceFile:'local-path',score:.4};
    owner.laboratoryData = async options => {
        assert.equal(options.maid,'Alice');
        assert.equal(options.candidateK,100);
        assert.equal(options.compareJev,false);
        assert.equal(options.linkLab,true);
        return {response:{linkLab:{targets:[]},comparisonPool:[item],fileTags:{4:[]},warpedRiver:{results:[item],candidateDiagnostics:[item]}},
            tracks:[['V5',[item],'score'],['Rerank',[],'rerank_score']]};
    };
    const data = await owner.processToolCall({command:'memory_ab',output:'data',maid:'Memo',signature:'Alice',query:'x',searchAll:true,compareJev:false,linkLab:true});
    assert.deepEqual(data.linkLab,{targets:[]});
    assert.equal(data.schema,'memo-lab-v1');
    assert.deepEqual(data.ranks,{V5:[{id:12,score:.4}]});
    assert.equal(data.v5.candidates[0].id,12);
    assert.equal(JSON.stringify(data).split('only-body').length,2);
    assert.ok(!JSON.stringify(data).includes('local-path'));
    await assert.rejects(owner.handleMemoryAB({query:'x',output:'data',candidateK:101}),RangeError);
});