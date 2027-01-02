'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const SemanticModelRouter = require('../modules/semanticModelRouter.js');

test('normalizeConfig preserves per-route fallbackModels and defaults to []', () => {
    const router = new SemanticModelRouter();
    const cfg = router.normalizeConfig({
        enabled: true,
        autoModelName: 'VCPModelAuto',
        defaultPreset: 'tiered-auto',
        presets: {
            'tiered-auto': {
                defaultModel: 'primary/model-medium',
                fallbackModels: ['backup/model-medium', 'backup/model-low'],
                routes: [
                    {
                        name: 'high',
                        model: 'primary/model-high',
                        description: 'deep reasoning',
                        fallbackModels: ['backup/model-high', ' ', 'backup/model-high'],
                        failoverPool: false
                    },
                    {
                        name: 'legacy',
                        model: 'primary/model-low',
                        description: 'daily chat'
                    }
                ]
            }
        }
    });

    assert.deepEqual(cfg.presets['tiered-auto'].routes[0].fallbackModels, ['backup/model-high']);
    assert.deepEqual(cfg.presets['tiered-auto'].routes[1].fallbackModels, []);
    assert.equal(cfg.presets['tiered-auto'].routes[1].failoverPool, true);
});

test('buildFallbackPlan puts primary route fallbackModels before other routes and preset defaults', () => {
    const router = new SemanticModelRouter();
    const preset = {
        defaultModel: 'primary/model-medium',
        fallbackModels: ['backup/model-medium', 'backup/model-low']
    };

    const isolatedPlan = router.buildFallbackPlan(preset, [
        { name: 'high', model: 'primary/model-high', fallbackModels: ['backup/model-high'], failoverPool: false },
        { name: 'low', model: 'primary/model-low', fallbackModels: ['backup/model-low'], failoverPool: true }
    ]);
    assert.deepEqual(isolatedPlan, [
        'primary/model-high',
        'backup/model-high',
        'primary/model-medium',
        'backup/model-medium',
        'backup/model-low'
    ]);

    const pooledPlan = router.buildFallbackPlan(preset, [
        { name: 'high', model: 'primary/model-high', fallbackModels: ['backup/model-high'], failoverPool: true },
        { name: 'medium', model: 'primary/model-medium', fallbackModels: ['backup/model-medium'], failoverPool: true }
    ]);
    assert.deepEqual(pooledPlan, [
        'primary/model-high',
        'backup/model-high',
        'primary/model-medium',
        'backup/model-medium',
        'backup/model-low'
    ]);
});

test('resolveRoute propagates matched route fallbackModels into failover candidates', async () => {
    const router = new SemanticModelRouter();
    router.config = router.normalizeConfig({
        enabled: true,
        autoModelName: 'VCPModelAuto',
        defaultPreset: 'tiered-auto',
        matchThreshold: 0.5,
        presets: {
            'tiered-auto': {
                defaultModel: 'primary/model-medium',
                fallbackModels: ['backup/model-medium'],
                routes: [
                    {
                        name: 'high',
                        model: 'primary/model-high',
                        description: 'desc-high',
                        fallbackModels: ['backup/model-high'],
                        failoverPool: false
                    },
                    {
                        name: 'low',
                        model: 'primary/model-low',
                        description: 'desc-low',
                        fallbackModels: ['backup/model-low'],
                        failoverPool: false
                    }
                ]
            }
        }
    });

    const vectors = {
        'complex question': [1, 0],
        'desc-high': [0.99, 0.01],
        'desc-low': [0.01, 0.99]
    };
    const fakeRag = {
        getSingleEmbeddingCached: async (text) => vectors[text] || [0, 0],
        _getWeightedAverageVector: (vecs) => vecs.find(Boolean) || null
    };
    const fakePluginManager = {
        messagePreprocessors: new Map([['RAGDiaryPlugin', fakeRag]])
    };

    const plan = await router.resolveRoute({
        requestedModel: 'tiered-auto',
        messages: [{ role: 'user', content: 'complex question' }],
        pluginManager: fakePluginManager
    });

    assert.equal(plan.selectedModel, 'primary/model-high');
    assert.deepEqual(plan.candidates, [
        'primary/model-high',
        'backup/model-high',
        'primary/model-medium',
        'backup/model-medium'
    ]);
    assert.equal(plan.reason, 'semantic_match');
});
