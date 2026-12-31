'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const toolboxManager = require('../modules/toolboxManager');
const { replaceAgentVariables } = require('../modules/messageProcessor');
const jevFoldFilter = require('../modules/jevFoldFilter');

test('Toolbox 映射开关兼容旧格式，只有显式 false 关闭', () => {
    const manager = new toolboxManager.constructor();
    for (const raw of ['tools.txt', { file: 'tools.txt' }, { file: 'tools.txt', foldEnabled: true }]) {
        manager.toolboxMap.set('Tools', manager._normalizeMapItem('Tools', raw));
        assert.equal(manager.isFoldEnabled('Tools'), true);
    }
    manager.toolboxMap.set('Tools', manager._normalizeMapItem('Tools', { file: 'tools.txt', foldEnabled: false }));
    assert.equal(manager.isFoldEnabled('Tools'), false);
});

test('关闭映射注入全部正文且零 embedding，开启同文件映射仍折叠，切回后缓存不串开关', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-toolbox-fold-'));
    const previous = {
        toolboxMap: toolboxManager.toolboxMap,
        contentCache: toolboxManager.contentCache,
        tvsDir: toolboxManager.tvsDir,
        isEnabled: jevFoldFilter.isEnabled
    };
    t.after(async () => {
        Object.assign(toolboxManager, {
            toolboxMap: previous.toolboxMap,
            contentCache: previous.contentCache,
            tvsDir: previous.tvsDir
        });
        jevFoldFilter.isEnabled = previous.isEnabled;
        await fs.rm(root, { recursive: true, force: true });
    });
    await fs.writeFile(path.join(root, 'tools.txt'), [
        'BASE $&',
        '[===vcp_fold:0.9::desc:unrelated===]',
        'DETAIL'
    ].join('\n'));
    toolboxManager.setTvsDir(root);
    toolboxManager.contentCache = new Map();
    toolboxManager.toolboxMap = new Map([
        ['TestFoldOff', { file: 'tools.txt', description: 'tools', foldEnabled: false }],
        ['TestFoldOn', { file: 'tools.txt', description: 'tools', foldEnabled: true }]
    ]);
    jevFoldFilter.isEnabled = () => false;
    let embeddingCalls = 0;
    const ragPlugin = {
        async getSingleEmbeddingCached(text) {
            embeddingCalls++;
            return text === 'hello' ? [1, 0] : [0, 1];
        },
        _getWeightedAverageVector: vectors => vectors[0]
    };
    const context = () => ({
        pluginManager: {
            messagePreprocessors: new Map([['RAGDiaryPlugin', ragPlugin]]),
            getIndividualPluginDescriptions: () => new Map(),
            getAllPlaceholderValues: () => new Map(),
            getResolvedPluginConfigValue: () => undefined
        },
        messages: [{ role: 'user', content: 'hello' }],
        expandedToolboxes: new Set()
    });

    const offContext = context();
    const full = await replaceAgentVariables(
        '{{TestFoldOff}} / {{toolbox:TestFoldOff}}', 'test-model', 'system', offContext
    );
    assert.equal(full, 'BASE $&\n\nDETAIL /');
    assert.equal(embeddingCalls, 0);
    assert.equal(await replaceAgentVariables('{{TestFoldOff}}', 'test-model', 'system', offContext), '');
    assert.equal(embeddingCalls, 0);

    const folded = await replaceAgentVariables('{{toolbox:TestFoldOn}}', 'test-model', 'system', context());
    assert.ok(embeddingCalls > 0);
    assert.ok(folded.includes('BASE $&'));
    assert.equal(folded.includes('DETAIL'), false);
    const afterOn = embeddingCalls;
    assert.equal(await replaceAgentVariables('{{TestFoldOff}}', 'test-model', 'system', context()), 'BASE $&\n\nDETAIL');
    assert.equal(embeddingCalls, afterOn);

    const noRag = context();
    noRag.pluginManager.messagePreprocessors.clear();
    assert.equal(await replaceAgentVariables('{{TestFoldOff}}', 'test-model', 'system', noRag), 'BASE $&\n\nDETAIL');
});