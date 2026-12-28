'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

const { projectTextRequest, createPlanProvider } = require('../Plugin/VMPChatGPT/lib/planProvider');
const { getModelCatalog } = require('../Plugin/VMPChatGPT/lib/planHttp');
const { streamPlanText } = require('../Plugin/VMPChatGPT/lib/planInference');
const { createVmpRuntime } = require('../Plugin/VMP/lib/runtime');
const { ProviderError } = require('../modules/modelProvider/providerRegistry');
const { mergeModelCatalog } = require('../modules/modelProvider/modelCatalog');

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

function completedSse(text = 'OK') {
    return [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_t"}}\n\n',
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
                id: 'resp_t',
                status: 'completed',
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
            }
        })}\n\n`,
        'data: [DONE]\n\n'
    ].join('');
}

async function withFetch(impl, fn) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = impl;
    try {
        return await fn();
    } finally {
        globalThis.fetch = originalFetch;
    }
}

// A provider whose catalog lists one reasoning model with the priority tier
// and one plain model. Every generate() call is recorded.
function makePluginManager(calls, modelDetails) {
    const pm = new EventEmitter();
    pm.serviceModules = new Map();
    const descriptor = Object.freeze({
        version: 1,
        providerId: 'chatgpt-plan',
        serviceName: 'VMPChatGPT',
        displayName: 'VMP ChatGPT',
        toolMode: 'text-only'
    });
    const instance = Object.freeze({
        descriptor,
        modelProvider: Object.freeze({
            version: 1,
            isReady: async () => true,
            listModels: async () => modelDetails.map(m => ({ id: m.id, displayName: m.displayName })),
            async generate(request) {
                calls.push({
                    model: request.model,
                    reasoning_effort: request.reasoning_effort,
                    service_tier: request.service_tier
                });
                return new Response(JSON.stringify({
                    id: 'resp_test',
                    object: 'chat.completion',
                    model: request.model,
                    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
        }),
        management: Object.freeze({
            status: () => ({ phase: 'connected', ready: true, signedIn: true, planEnabled: true, accounts: [] }),
            models: () => ({ available: true, updatedAt: Date.now(), models: modelDetails })
        }),
        detach: async () => true
    });
    pm.serviceModules.set('VMPChatGPT', {
        manifest: {
            name: 'VMPChatGPT',
            version: '0.5.6',
            pluginType: 'service',
            communication: { protocol: 'direct' },
            vmpProvider: { version: 1, providerId: 'chatgpt-plan' }
        },
        module: Object.freeze({ descriptor, attachVmp: async () => instance })
    });
    pm.getServiceModule = name => pm.serviceModules.get(name)?.module ?? null;
    return pm;
}

const MODEL_DETAILS = [
    {
        id: 'gpt-6.3-astra',
        displayName: 'GPT-6.3 Astra',
        contextWindow: 400000,
        supportedInput: ['text'],
        reasoningLevels: LEVELS,
        fast: true
    },
    {
        id: 'gpt-5-mini',
        displayName: 'GPT-5 Mini',
        contextWindow: 128000,
        supportedInput: ['text'],
        reasoningLevels: ['low', 'high'],
        fast: false
    }
];

async function withRuntime(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-capabilities-'));
    const calls = [];
    const runtime = createVmpRuntime({
        pluginManager: makePluginManager(calls, MODEL_DETAILS),
        stateFile: path.join(dir, 'state.json')
    });
    try {
        await runtime.management.enable('chatgpt-plan');
        await fn(runtime, calls);
    } finally {
        await runtime.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function invoke(runtime, publicModel, extra = {}, origin = {}) {
    const signal = new AbortController().signal;
    const binding = await runtime.host.bindExtension({ req: {}, model: publicModel, signal, ...origin });
    try {
        const res = await binding.transport(null, {
            body: JSON.stringify({
                model: publicModel,
                stream: false,
                messages: [{ role: 'user', content: 'hi' }],
                ...extra
            }),
            signal
        });
        assert.equal(res.status, 200);
    } finally {
        binding.release();
    }
}

const BASE_CATALOG = Object.freeze({ object: 'list', data: [{ id: 'gpt-4o-ordinary', object: 'model' }] });

test('max reasoning level and priority tier are projected only when the catalog offers them', () => {
    const base = { model: 'gpt-6.3-astra', stream: true, messages: [{ role: 'user', content: 'hi' }] };

    const max = projectTextRequest({ ...base, reasoning_effort: 'max' }, { reasoningLevels: LEVELS });
    assert.deepEqual(max.request.reasoning, { effort: 'max' });
    assert.throws(() => projectTextRequest({ ...base, reasoning_effort: 'ultra' }, { reasoningLevels: LEVELS }),
        err => err?.code === 'PLAN_UNSUPPORTED_CAPABILITY');

    const fast = projectTextRequest({ ...base, service_tier: 'priority' }, { reasoningLevels: LEVELS, fast: true });
    assert.equal(fast.request.service_tier, 'priority');
    assert.throws(() => projectTextRequest({ ...base, service_tier: 'priority' }, { reasoningLevels: LEVELS }),
        err => err?.code === 'PLAN_UNSUPPORTED_CAPABILITY');
    assert.throws(() => projectTextRequest({ ...base, service_tier: 'flex' }, { reasoningLevels: LEVELS, fast: true }),
        err => err?.code === 'PLAN_UNSUPPORTED_CAPABILITY');
    assert.equal(projectTextRequest(base, { reasoningLevels: LEVELS, fast: true }).request.service_tier, undefined);
});

async function planCatalogView(models) {
    const provider = createPlanProvider({
        ProviderError,
        connection: {
            signal: new AbortController().signal,
            isReady: () => true,
            getCatalog: async () => ({ models }),
            async *openText() {}
        }
    });
    try {
        await provider.adapter.listModels({ signal: new AbortController().signal });
        return Object.fromEntries(provider.owner.catalogView().models.map(row => [row.id, row]));
    } finally {
        provider.owner.close();
    }
}

test('plan catalog keeps max and marks the priority tier', async () => {
    const rows = await planCatalogView([
        {
            slug: 'astra', visibility: 'list',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }, { effort: 'ultra' }],
            service_tiers: [{ id: 'priority' }]
        },
        { slug: 'mini', visibility: 'list', supported_reasoning_levels: ['low'], service_tiers: ['default'] },
        { slug: 'old', visibility: 'list' }
    ]);
    assert.deepEqual(rows.astra.reasoningLevels, ['low', 'max']);
    assert.equal(rows.astra.fast, true);
    assert.equal(rows.mini.fast, false);
    assert.equal(rows.old.fast, false);
});

test('service_tier reaches the Responses body and the data-format catalog keeps service_tiers', async () => {
    const bodies = [];
    await withFetch(async (url, init) => {
        if (String(url).endsWith('/v1/models')) {
            return new Response(JSON.stringify({
                data: [{
                    id: 'gpt-6.3-astra',
                    context_window: 272000,
                    supported_reasoning_levels: LEVELS,
                    service_tiers: [{ id: 'priority' }]
                }]
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        bodies.push(JSON.parse(init.body));
        return new Response(completedSse(), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }, async () => {
        const catalog = await getModelCatalog('tok', new AbortController().signal);
        assert.deepEqual(catalog.models[0].service_tiers, [{ id: 'priority' }]);

        const request = {
            model: 'gpt-6.3-astra',
            input: [{ role: 'user', content: 'hi' }],
            reasoning: { effort: 'max' },
            service_tier: 'priority',
            store: false,
            stream: true
        };
        for await (const _event of streamPlanText('tok', request, new AbortController().signal)) { /* consume */ }
        assert.equal(bodies[0].service_tier, 'priority');
        assert.deepEqual(bodies[0].reasoning, { effort: 'max' });

        await assert.rejects(async () => {
            for await (const _event of streamPlanText('tok', { ...request, service_tier: 'flex' },
                new AbortController().signal)) { /* consume */ }
        }, err => err?.code === 'PLAN_UNSUPPORTED_PARAMETER');
    });
});

test('expanded variants add -fast only for models whose catalog offers the priority tier', async () => {
    await withRuntime(async (runtime, calls) => {
        const signal = new AbortController().signal;
        await runtime.management.setModelReasoningExpanded('chatgpt-plan', 'gpt-6.3-astra', true);
        await runtime.management.setModelReasoningExpanded('chatgpt-plan', 'gpt-5-mini', true);
        const catalog = await runtime.host.extendCatalog(BASE_CATALOG, {}, signal);
        assert.deepEqual(catalog.data.map(x => x.id), [
            'gpt-4o-ordinary',
            'vmp/chatgpt-plan/gpt-6.3-astra',
            'vmp/chatgpt-plan/gpt-6.3-astra-low',
            'vmp/chatgpt-plan/gpt-6.3-astra-medium',
            'vmp/chatgpt-plan/gpt-6.3-astra-high',
            'vmp/chatgpt-plan/gpt-6.3-astra-xhigh',
            'vmp/chatgpt-plan/gpt-6.3-astra-max',
            'vmp/chatgpt-plan/gpt-6.3-astra-fast',
            'vmp/chatgpt-plan/gpt-6.3-astra-low-fast',
            'vmp/chatgpt-plan/gpt-6.3-astra-medium-fast',
            'vmp/chatgpt-plan/gpt-6.3-astra-high-fast',
            'vmp/chatgpt-plan/gpt-6.3-astra-xhigh-fast',
            'vmp/chatgpt-plan/gpt-6.3-astra-max-fast',
            'vmp/chatgpt-plan/gpt-5-mini',
            'vmp/chatgpt-plan/gpt-5-mini-low',
            'vmp/chatgpt-plan/gpt-5-mini-high'
        ]);

        await invoke(runtime, 'vmp/chatgpt-plan/gpt-6.3-astra-max');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'max', service_tier: undefined });
        await invoke(runtime, 'vmp/chatgpt-plan/gpt-6.3-astra-high-fast');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'high', service_tier: 'priority' });

        // A plain -fast variant keeps the model's saved default level.
        await runtime.management.setModelReasoningEffort('chatgpt-plan', 'gpt-6.3-astra', 'max');
        await invoke(runtime, 'vmp/chatgpt-plan/gpt-6.3-astra-fast');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'max', service_tier: 'priority' });
        await invoke(runtime, 'vmp/chatgpt-plan/gpt-6.3-astra');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'max', service_tier: undefined });

        // Hiding the base model hides its -fast variants as well.
        await runtime.management.setModelVisibility('chatgpt-plan', 'gpt-6.3-astra', false);
        const hidden = await runtime.host.extendCatalog(BASE_CATALOG, {}, signal);
        assert.ok(!hidden.data.some(x => x.id.startsWith('vmp/chatgpt-plan/gpt-6.3-astra')));
        await assert.rejects(
            () => runtime.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/gpt-6.3-astra-max-fast', signal }),
            err => err?.code === 'PROVIDER_MODEL_UNAVAILABLE'
        );
    });
});

test('/v1/models rows for vmp/ models carry the reasoning levels the model accepts', async () => {
    await withRuntime(async (runtime, calls) => {
        const signal = new AbortController().signal;
        const plain = await runtime.host.extendCatalog(BASE_CATALOG, {}, signal);
        assert.deepEqual(plain.data, [
            { id: 'gpt-4o-ordinary', object: 'model' },
            { id: 'vmp/chatgpt-plan/gpt-6.3-astra', object: 'model', owned_by: 'vmp-chatgpt-plan', reasoning_levels: LEVELS },
            { id: 'vmp/chatgpt-plan/gpt-5-mini', object: 'model', owned_by: 'vmp-chatgpt-plan', reasoning_levels: ['low', 'high'] }
        ]);

        // Variant rows list the same levels; an explicit reasoning_effort still wins over the suffix.
        await runtime.management.setModelReasoningExpanded('chatgpt-plan', 'gpt-6.3-astra', true);
        const expanded = await runtime.host.extendCatalog(BASE_CATALOG, {}, signal);
        const row = expanded.data.find(x => x.id === 'vmp/chatgpt-plan/gpt-6.3-astra-low-fast');
        assert.deepEqual(row.reasoning_levels, LEVELS);
        await invoke(runtime, 'vmp/chatgpt-plan/gpt-6.3-astra-low', { reasoning_effort: 'max' });
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'max', service_tier: undefined });
    });
});

test('catalog merge keeps only well-formed reasoning_levels', () => {
    const merged = mergeModelCatalog({ object: 'list', data: [] }, [{
        providerId: 'p',
        models: [
            { id: 'vmp/p/a', reasoning_levels: ['low', 'low', 'HIGH', 42, 'x'.repeat(40), 'max'] },
            { id: 'vmp/p/b', reasoning_levels: 'low' },
            { id: 'vmp/p/c', reasoning_levels: [], secret: 'never copied' }
        ]
    }]);
    assert.deepEqual(merged.catalog.data, [
        { id: 'vmp/p/a', object: 'model', owned_by: 'vmp-p', reasoning_levels: ['low', 'max'] },
        { id: 'vmp/p/b', object: 'model', owned_by: 'vmp-p' },
        { id: 'vmp/p/c', object: 'model', owned_by: 'vmp-p' }
    ]);
});

test('context window reports the model input limit, not the compaction budget', async () => {
    const rows = await planCatalogView([
        { slug: 'both', visibility: 'list', context_window: 272000, max_context_window: 1000000 },
        { slug: 'budget-only', visibility: 'list', context_window: 272000 },
        { slug: 'bad-max', visibility: 'list', context_window: 128000, max_context_window: -1 },
        { slug: 'none', visibility: 'list' }
    ]);
    assert.equal(rows.both.contextWindow, 1000000);
    assert.equal(rows['budget-only'].contextWindow, 272000);
    assert.equal(rows['bad-max'].contextWindow, 128000);
    assert.equal(rows.none.contextWindow, null);

    // The data-format catalog keeps max_context_window for the same projection.
    await withFetch(async () => new Response(JSON.stringify({
        data: [{ id: 'm', context_window: 272000, max_context_window: 1000000 }]
    }), { status: 200, headers: { 'content-type': 'application/json' } }), async () => {
        const catalog = await getModelCatalog('tok', new AbortController().signal);
        assert.equal(catalog.models[0].max_context_window, 1000000);
        assert.equal(catalog.models[0].context_window, 272000);
    });
});

test('delegated and scheduled calls may use vmp/ models', async () => {
    await withRuntime(async (runtime, calls) => {
        await runtime.host.extendCatalog(BASE_CATALOG, {}, new AbortController().signal);
        await invoke(runtime, 'vmp/chatgpt-plan/gpt-6.3-astra', {}, { agentDelegation: true });
        await invoke(runtime, 'vmp/chatgpt-plan/gpt-6.3-astra', {}, { occurrence: true });
        assert.equal(calls.length, 2);
    });
});
