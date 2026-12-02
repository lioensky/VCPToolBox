'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const configManager = require('../Plugin/RAGDiaryPlugin/RAGConfigManager.js');
const ragSingleton = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin.js');

test('RAG params reload invalidates the query cache only when the content changes', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-rag-config-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const paramsPath = path.join(root, 'rag_params.json');
    const rag = new ragSingleton.constructor();
    const cleared = [];
    rag.cacheManager.clear = name => cleared.push(name);

    const first = { RAGDiaryPlugin: { mainSearchWeights: [0.7, 0.3] } };
    await fs.writeFile(paramsPath, JSON.stringify(first));
    await configManager.loadRagParams(rag, root);
    assert.deepEqual(rag.ragParams, first);
    assert.deepEqual(cleared, ['query']);

    await fs.writeFile(paramsPath, JSON.stringify(first, null, 2));
    await configManager.loadRagParams(rag, root);
    assert.deepEqual(cleared, ['query']);

    const next = { RAGDiaryPlugin: { mainSearchWeights: [0.8, 0.2] } };
    await fs.writeFile(paramsPath, JSON.stringify(next));
    await configManager.loadRagParams(rag, root);
    assert.deepEqual(rag.ragParams, next);
    assert.deepEqual(cleared, ['query', 'query']);
});

test('RAG watcher shutdown cancels scheduled reloads and closes both watchers once', async () => {
    const calls = [];
    const host = {
        ragParamsReloadTimer: setTimeout(() => calls.push('params reload'), 0),
        ragTagsReloadTimer: setTimeout(() => calls.push('tags reload'), 0),
        ragParamsWatcher: { close: () => calls.push('params close') },
        ragTagsWatcher: { close: () => calls.push('tags close') }
    };

    configManager.stopWatchers(host);
    configManager.stopWatchers(host);
    await new Promise(resolve => setTimeout(resolve, 0));

    assert.deepEqual(calls, ['params close', 'tags close']);
    assert.ok(Object.values(host).every(value => value === null));
});

test('_buildWeightedTagTokens preserves fractional weight ratios and supports object/colon tags', () => {
    const fractional = configManager._buildWeightedTagTokens(['核心:2.0', '次要:1.2', '边缘:0.6']);
    const counts = fractional.reduce((acc, token) => {
        acc[token] = (acc[token] || 0) + 1;
        return acc;
    }, {});
    assert.equal(counts['核心'], 10);
    assert.equal(counts['次要'], 6);
    assert.equal(counts['边缘'], 3);

    const integerOnly = configManager._buildWeightedTagTokens(['逻辑:2', '方法论:1']);
    assert.deepEqual(integerOnly, ['逻辑', '逻辑', '方法论']);

    const objectStyle = configManager._buildWeightedTagTokens([
        { tag: 'C++:20', weight: 2 },
        'C++:17:1'
    ]);
    assert.deepEqual(objectStyle, ['C++:20', 'C++:20', 'C++:17']);
});

test('_startRagTagsWatcher reacts to newly created rag_tags.json (add event) as well as change', async () => {
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    const chokidar = require('chokidar');

    const watchedHandlers = {};
    const origWatch = chokidar.watch;
    chokidar.watch = () => ({
        on(event, handler) {
            watchedHandlers[event] = handler;
            return this;
        },
        async close() {}
    });

    try {
        let reloadedPath = null;
        const host = {
            ragTagsWatcher: null,
            ragTagsReloadTimer: null,
            ragTagsReloadPromise: Promise.resolve(),
            async _reloadRagTagsConfig(configPath) {
                reloadedPath = configPath;
            }
        };

        configManager._startRagTagsWatcher(host);
        assert.equal(typeof watchedHandlers.add, 'function');
        assert.equal(typeof watchedHandlers.change, 'function');

        watchedHandlers.add();
        await new Promise(resolve => setTimeout(resolve, 380));
        await host.ragTagsReloadPromise;
        assert.ok(reloadedPath && reloadedPath.endsWith(path.join('RAGDiaryPlugin', 'rag_tags.json')));
        clearTimeout(host.ragTagsReloadTimer);
    } finally {
        chokidar.watch = origWatch;
    }
});