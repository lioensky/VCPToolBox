'use strict';
// 更换嵌入模型后，磁盘上由旧模型生成的派生向量不得继续使用；模型不变时不得重复请求。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RAG_DIR = path.join(__dirname, '../Plugin/RAGDiaryPlugin');
const configManager = require('../Plugin/RAGDiaryPlugin/RAGConfigManager.js');
const MetaThinkingManager = require('../Plugin/RAGDiaryPlugin/MetaThinkingManager.js');
const SemanticGroupManager = require('../Plugin/RAGDiaryPlugin/SemanticGroupManager.js');
const RAGDiaryPlugin = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin.js').constructor;

function useModel(t, model) {
    const saved = { sig: process.env.EmbeddingModelSig, model: process.env.WhitelistEmbeddingModel };
    t.after(() => {
        for (const [key, value] of [['EmbeddingModelSig', saved.sig], ['WhitelistEmbeddingModel', saved.model]]) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    });
    delete process.env.EmbeddingModelSig;
    process.env.WhitelistEmbeddingModel = model;
}

// 插件目录内的文件改为内存读写，不触碰真实配置与缓存。
function memoryFiles(t, files) {
    const real = { readFile: fs.promises.readFile };
    const inPlugin = file => path.dirname(String(file)) === RAG_DIR;
    t.mock.method(fs.promises, 'readFile', async (file, ...rest) => {
        if (!inPlugin(file)) return real.readFile(file, ...rest);
        const name = path.basename(String(file));
        if (!(name in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return files[name];
    });
    t.mock.method(fs.promises, 'writeFile', async (file, text) => { files[path.basename(String(file))] = String(text); });
}

test('diary theme vectors are rebuilt after switching the embedding model', async t => {
    useModel(t, 'model-a');
    const files = { 'rag_tags.json': JSON.stringify({ 示例日记本: { tags: ['主题'] } }) };
    let requests = 0;
    const load = async () => {
        const host = Object.assign(Object.create(RAGDiaryPlugin.prototype), {
            enhancedVectorCache: {},
            _getFileHash: async () => 'config-hash',
            _readJsonFileStable: async (file, fallback) => {
                const name = path.basename(file);
                return name in files ? JSON.parse(files[name]) : fallback;
            },
            _writeJsonFileAtomic: async (file, value) => { files[path.basename(file)] = JSON.stringify(value); },
            getBatchEmbeddings: async texts => { requests++; return texts.map(() => [process.env.WhitelistEmbeddingModel]); },
        });
        await configManager.loadTagVectors(host);
        return host.enhancedVectorCache;
    };
    await load();
    await load();
    assert.equal(requests, 1);
    process.env.WhitelistEmbeddingModel = 'model-b';
    assert.deepEqual(await load(), { 示例日记本: ['model-b'] });
});

test('meta-thinking theme vectors are rebuilt after switching the embedding model', async t => {
    useModel(t, 'model-a');
    memoryFiles(t, { 'meta_thinking_chains.json': JSON.stringify({ chains: { 示例: ['甲簇'] } }) });
    let requests = 0;
    const load = async () => {
        const manager = new MetaThinkingManager({
            getEmbeddingModelSig: RAGDiaryPlugin.prototype.getEmbeddingModelSig,
            _getFileHash: async () => 'config-hash',
            getSingleEmbeddingCached: async () => { requests++; return [process.env.WhitelistEmbeddingModel]; },
        });
        await manager.loadConfig();
        return manager.metaChainThemeVectors;
    };
    await load();
    await load();
    assert.equal(requests, 1);
    process.env.WhitelistEmbeddingModel = 'model-b';
    assert.deepEqual(await load(), { 示例: ['model-b'] });
});

test('semantic group vectors depend on the embedding model as well as the words', t => {
    useModel(t, 'model-a');
    const manager = Object.assign(Object.create(SemanticGroupManager.prototype), {
        ragPlugin: { getEmbeddingModelSig: RAGDiaryPlugin.prototype.getEmbeddingModelSig },
    });
    const first = manager._getWordsHash(['苹果', '梨']);
    assert.equal(manager._getWordsHash(['梨', '苹果']), first);
    process.env.WhitelistEmbeddingModel = 'model-b';
    assert.notEqual(manager._getWordsHash(['苹果', '梨']), first);
});

test('EmbeddingModelSig keeps caches valid across model names that share one vector space', t => {
    useModel(t, 'model-a');
    process.env.EmbeddingModelSig = 'space-1';
    const sig = RAGDiaryPlugin.prototype.getEmbeddingModelSig;
    const before = sig();
    process.env.WhitelistEmbeddingModel = 'gateway/model-a';
    assert.equal(sig(), before);
});
