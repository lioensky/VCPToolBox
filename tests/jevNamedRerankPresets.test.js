'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const RAGConfigManager = require('../Plugin/RAGDiaryPlugin/RAGConfigManager');
const ragDiaryPlugin = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');

test('::Jev:<name>+alpha hot-reloads named presets, invalidates cache keys, and preserves ::Jev1~4 compatibility', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-jev-presets-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

    const presetFile = path.join(tmpDir, 'code_debug.txt');
    await fsp.writeFile(presetFile, 'v1 debug rerank prompt: prioritize root-cause entries.\n', 'utf8');

    const prevRerankConfig = ragDiaryPlugin.rerankConfig;
    const prevCache = ragDiaryPlugin._jevNamedPresetCache;
    ragDiaryPlugin.rerankConfig = {
        ...(prevRerankConfig || {}),
        useJev: false,
        jevPrompt: 'default-global-jev-prompt',
        jevPrompts: { 1: 'slot-1-prompt', 2: 'slot-2-prompt', 3: '', 4: '' },
        jevPresetsDir: tmpDir,
    };
    ragDiaryPlugin._jevNamedPresetCache = new Map();
    t.after(() => {
        ragDiaryPlugin.rerankConfig = prevRerankConfig;
        ragDiaryPlugin._jevNamedPresetCache = prevCache;
    });

    // 1. Named preset + RRF alpha + K multiplier coexist cleanly (both before and after ::Jev:<name>)
    const modBefore = ':1.2::Group::RiverMemo::Jev:code_debug+0.65';
    const parsed1 = ragDiaryPlugin._parseRerankModifiers(modBefore);
    assert.equal(parsed1.useRerank, true);
    assert.equal(parsed1.useJev, true);
    assert.equal(parsed1.jevPreset, 'code_debug');
    assert.equal(parsed1.rrfAlpha, 0.65);
    assert.equal(parsed1.missingPreset, false);
    assert.equal(parsed1.jevPrompt, 'v1 debug rerank prompt: prioritize root-cause entries.');
    assert.equal(ragDiaryPlugin._extractKMultiplier(modBefore), 1.2);

    const modAfter = '::Jev:code_debug+0.7:1.5::Group';
    const parsedAfter = ragDiaryPlugin._parseRerankModifiers(modAfter);
    assert.equal(parsedAfter.useJev, true);
    assert.equal(parsedAfter.jevPreset, 'code_debug');
    assert.equal(parsedAfter.rrfAlpha, 0.7);
    assert.equal(ragDiaryPlugin._extractKMultiplier(modAfter), 1.5);

    // 2. Hot reload: editing the .txt file takes effect immediately and changes _generateCacheKey
    const keyBefore = ragDiaryPlugin._generateCacheKey({
        userContent: 'investigate timeout failure',
        dbName: 'dev_notes',
        modifiers: modBefore,
        dynamicK: 5,
    });
    await new Promise((r) => setTimeout(r, 25));
    await fsp.writeFile(presetFile, 'v2 debug rerank prompt: prioritize stack traces and configs.\n', 'utf8');

    const parsed2 = ragDiaryPlugin._parseRerankModifiers(modBefore);
    assert.equal(parsed2.jevPrompt, 'v2 debug rerank prompt: prioritize stack traces and configs.');
    const keyAfter = ragDiaryPlugin._generateCacheKey({
        userContent: 'investigate timeout failure',
        dbName: 'dev_notes',
        modifiers: modBefore,
        dynamicK: 5,
    });
    assert.notEqual(keyBefore, keyAfter, 'cache key must rotate when preset file content changes');

    // 3. Missing or empty preset falls back safely to default jevPrompt
    const missing = ragDiaryPlugin._parseRerankModifiers('::Group::RiverMemo::Jev:nonexistent_slot+0.7');
    assert.equal(missing.useJev, true);
    assert.equal(missing.jevPreset, 'nonexistent_slot');
    assert.equal(missing.missingPreset, true);
    assert.equal(missing.jevPrompt, 'default-global-jev-prompt');

    const emptyFile = path.join(tmpDir, 'empty_preset.txt');
    await fsp.writeFile(emptyFile, '   \n\t  ', 'utf8');
    const emptyParsed = ragDiaryPlugin._parseRerankModifiers('::Jev:empty_preset');
    assert.equal(emptyParsed.missingPreset, true);
    assert.equal(emptyParsed.jevPrompt, 'default-global-jev-prompt');

    // 4. Reject invalid names / path traversal / oversized files
    assert.equal(RAGConfigManager.loadNamedJevPreset(ragDiaryPlugin, '../secret'), null);
    assert.equal(RAGConfigManager.loadNamedJevPreset(ragDiaryPlugin, '123bad'), null);
    assert.equal(RAGConfigManager.loadNamedJevPreset(ragDiaryPlugin, 'a/b'), null);

    const oversizedFile = path.join(tmpDir, 'too_large.txt');
    await fsp.writeFile(oversizedFile, 'x'.repeat(70 * 1024), 'utf8');
    assert.equal(RAGConfigManager.loadNamedJevPreset(ragDiaryPlugin, 'too_large'), null);

    // 5. Legacy numeric slots ::Jev1~4 remain 100% backward compatible
    const legacy = ragDiaryPlugin._parseRerankModifiers('::Group::RiverMemo::Jev2+0.6');
    assert.equal(legacy.useJev, true);
    assert.equal(legacy.jevPreset, '2');
    assert.equal(legacy.rrfAlpha, 0.6);
    assert.equal(legacy.jevPrompt, 'slot-2-prompt');
    assert.equal(legacy.missingPreset, false);
});
