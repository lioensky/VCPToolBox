'use strict';

// 详细程度（-verbosity(low|medium|high) 后缀与面板默认值），以及后缀任意顺序组合。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

const { createVmpRuntime } = require('../Plugin/VMP/lib/runtime');
const { createAdminService } = require('../Plugin/VMP/lib/admin');
const { createPlanProvider, projectTextRequest } = require('../Plugin/VMPChatGPT/lib/planProvider');
const { streamPlanText } = require('../Plugin/VMPChatGPT/lib/planInference');
const { resetPromptCacheKeySupport } = require('../Plugin/VMPChatGPT/lib/planHttp');
const { ProviderError } = require('../modules/modelProvider/providerRegistry');

const PROVIDER = 'chatgpt-plan';
const ID = name => 'vmp/' + PROVIDER + '/' + name;
const DESCRIPTOR = Object.freeze({
    version: 1, providerId: PROVIDER, serviceName: 'VMPChatGPT',
    displayName: 'VMP ChatGPT 订阅', toolMode: 'text-only'
});

function pluginManagerFor(instance) {
    const pm = new EventEmitter();
    pm.serviceModules = new Map([['VMPChatGPT', {
        manifest: {
            name: 'VMPChatGPT', version: '0.5.0', pluginType: 'service',
            communication: { protocol: 'direct' }, vmpProvider: { version: 1, providerId: PROVIDER }
        },
        module: Object.freeze({ descriptor: DESCRIPTOR, attachVmp: async () => instance })
    }]]);
    pm.getServiceModule = name => pm.serviceModules.get(name)?.module ?? null;
    return pm;
}

// gpt-a 支持档位、快速和详细程度；gpt-b 只有档位，不声明详细程度。
function setup({ stateFile = null } = {}) {
    const calls = [];
    const details = [
        { id: 'gpt-a', displayName: 'A', reasoningLevels: ['low', 'high'], supportedInput: ['text'], fast: true, verbosity: true },
        { id: 'gpt-b', displayName: 'B', reasoningLevels: ['low', 'high'], supportedInput: ['text'], fast: false }
    ];
    const adapter = Object.freeze({
        version: 1,
        isReady: async () => true,
        listModels: async () => details.map(({ id, displayName }) => ({ id, displayName })),
        async generate(request) {
            calls.push({
                model: request.model, effort: request.reasoning_effort,
                tier: request.service_tier, verbosity: request.verbosity,
                has: Object.hasOwn(request, 'verbosity')
            });
            return new Response(JSON.stringify({
                id: 'r', object: 'chat.completion', model: request.model,
                choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
    });
    const instance = Object.freeze({
        descriptor: DESCRIPTOR, modelProvider: adapter, detach: async () => true,
        management: Object.freeze({
            status: () => ({ phase: 'connected', ready: true, signedIn: true, planEnabled: true,
                accounts: [], omitSampling: true, omittedParameters: [], lastError: null }),
            models: () => ({ available: true, updatedAt: Date.now(), models: details })
        })
    });
    const runtime = createVmpRuntime({ pluginManager: pluginManagerFor(instance), stateFile });
    const admin = createAdminService(runtime.management);
    return { runtime, admin, calls };
}

async function waitJob(admin, serial) {
    for (let i = 0; i < 100; i++) {
        const op = admin.list().providers.find(p => p.providerId === PROVIDER)?.operation;
        if (op && op.serial === serial && !op.pending) return op;
        await new Promise(r => setTimeout(r, 5));
    }
    throw new Error('admin job timed out');
}

async function invoke(runtime, model) {
    const signal = new AbortController().signal;
    const binding = await runtime.host.bindExtension({ req: {}, model, signal });
    try {
        const res = await binding.transport(null, {
            body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
            signal
        });
        assert.equal(res.status, 200);
        await res.text();
    } finally {
        binding.release();
    }
}

async function enableExpanded(env) {
    await env.runtime.management.enable(PROVIDER);
    for (const modelId of ['gpt-a', 'gpt-b']) {
        env.runtime.management.setModelReasoningExpanded(PROVIDER, modelId, true);
    }
}

function tempState(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-verbosity-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'state.json');
}

test('后缀任意顺序组合，每种最多一次', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await enableExpanded(env);
    const cases = [
        ['gpt-a-verbosity(low)', { effort: undefined, tier: undefined, verbosity: 'low' }],
        ['gpt-a-high-fast-verbosity(high)', { effort: 'high', tier: 'priority', verbosity: 'high' }],
        ['gpt-a-verbosity(low)-high', { effort: 'high', tier: undefined, verbosity: 'low' }],
        ['gpt-a-fast-low', { effort: 'low', tier: 'priority', verbosity: undefined }],
        ['gpt-a-verbosity(medium)-fast-low', { effort: 'low', tier: 'priority', verbosity: 'medium' }],
        ['gpt-a-high', { effort: 'high', tier: undefined, verbosity: undefined }]
    ];
    for (const [name, expected] of cases) {
        await invoke(env.runtime, ID(name));
        const { model, effort, tier, verbosity } = env.calls.at(-1);
        assert.deepEqual({ effort, tier, verbosity }, expected, name);
        assert.equal(model, 'gpt-a', name);
    }
});

test('重复、未知、不支持的后缀都按模型不在目录处理', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await enableExpanded(env);
    const signal = new AbortController().signal;
    for (const name of [
        'gpt-a-high-low', 'gpt-a-fast-fast', 'gpt-a-verbosity(low)-verbosity(high)',
        'gpt-a-max', 'gpt-a-turbo', 'gpt-a-highx', 'gpt-a-verbosity(low)x',
        'gpt-b-fast', 'gpt-b-verbosity(low)', 'gpt-b-low-fast'
    ]) {
        await assert.rejects(env.runtime.host.bindExtension({ req: {}, model: ID(name), signal }),
            error => error.code === 'PROVIDER_MODEL_UNAVAILABLE', name);
    }
    // 括号只放行 -verbosity(low|medium|high)，其他括号仍是非法模型名。
    for (const name of ['gpt-a-verbosity(huge)', 'gpt-a-(low)']) {
        await assert.rejects(env.runtime.host.bindExtension({ req: {}, model: ID(name), signal }),
            error => error.code === 'INVALID_EXTENSION_MODEL', name);
    }
});

test('档位与 -fast 后缀仍需先展开；-verbosity(...) 不需要', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);
    const signal = new AbortController().signal;
    await assert.rejects(env.runtime.host.bindExtension({ req: {}, model: ID('gpt-a-verbosity(low)-high'), signal }),
        error => error.code === 'PROVIDER_MODEL_UNAVAILABLE' && /展开后缀/.test(error.message));
    await invoke(env.runtime, ID('gpt-a-verbosity(low)'));
    assert.equal(env.calls.at(-1).verbosity, 'low');
});

test('/v1/models：详细程度后缀不列出（需要时用预设），展开的档位变体照旧', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await enableExpanded(env);
    const { data } = await env.runtime.host.extendCatalog({ object: 'list', data: [] }, {}, new AbortController().signal);
    assert.deepEqual(data.map(row => row.id).sort(), [
        'gpt-a', 'gpt-a-fast', 'gpt-a-high', 'gpt-a-high-fast', 'gpt-a-low', 'gpt-a-low-fast',
        'gpt-b', 'gpt-b-high', 'gpt-b-low'
    ].map(ID).sort());

    env.runtime.management.setModelVisibility(PROVIDER, 'gpt-a', false);
    const hidden = await env.runtime.host.extendCatalog({ object: 'list', data: [] }, {}, new AbortController().signal);
    assert.equal(hidden.data.some(row => row.id.startsWith(ID('gpt-a'))), false);
});

test('面板默认详细程度：作用于没写 -verbosity(...) 的所有变体，可被名字覆盖，持久化', async t => {
    const stateFile = tempState(t);
    const env = setup({ stateFile });
    t.after(() => env.runtime.close());
    await enableExpanded(env);

    await invoke(env.runtime, ID('gpt-a'));
    assert.equal(env.calls.at(-1).has, false, '未设默认值时不传');

    const op = await waitJob(env.admin, env.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-a', verbosity: 'low'
    }).serial);
    assert.equal(op.ok, true);
    const items = env.admin.list().providers[0].models.items;
    const row = items.find(m => m.id === 'gpt-a');
    assert.deepEqual(row.verbosityLevels, ['low', 'medium', 'high']);
    assert.equal(row.verbosity, 'low');
    assert.equal(items.find(m => m.id === 'gpt-b').verbosityLevels, null);

    for (const name of ['gpt-a', 'gpt-a-high', 'gpt-a-low-fast', 'gpt-a-fast-high']) {
        await invoke(env.runtime, ID(name));
        assert.equal(env.calls.at(-1).verbosity, 'low', name);
    }
    await invoke(env.runtime, ID('gpt-a-high-verbosity(high)'));
    assert.equal(env.calls.at(-1).verbosity, 'high');

    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).providers[PROVIDER].verbosityDefaults['gpt-a'], 'low');
    env.admin.close();
    await env.runtime.close();

    const again = setup({ stateFile });
    t.after(() => again.runtime.close());
    await again.runtime.management.enable(PROVIDER);
    await invoke(again.runtime, ID('gpt-a-high'));
    assert.equal(again.calls.at(-1).verbosity, 'low');

    await waitJob(again.admin, again.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-a', verbosity: null
    }).serial);
    await invoke(again.runtime, ID('gpt-a'));
    assert.equal(again.calls.at(-1).has, false);
    again.admin.close();
});

test('未声明详细程度的模型：设了默认值或请求体带了也不传', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await enableExpanded(env);
    env.runtime.management.setModelVerbosityDefault(PROVIDER, 'gpt-b', 'high');
    await invoke(env.runtime, ID('gpt-b-high'));
    assert.equal(env.calls.at(-1).has, false);
});

test('非法的默认详细程度被拒绝；写盘失败回滚', async t => {
    const env = setup();
    assert.throws(() => env.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-a', verbosity: 'max'
    }), /VMP_INVALID_REQUEST/);
    assert.throws(() => env.runtime.management.setModelVerbosityDefault(PROVIDER, 'gpt-a', 'huge'),
        /VMP_INVALID_REQUEST/);
    env.admin.close();
    await env.runtime.close();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-verbosity-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const blocker = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const broken = setup({ stateFile: path.join(blocker, 'state.json') });
    t.after(() => broken.runtime.close());
    await broken.runtime.management.enable(PROVIDER);
    const op = await waitJob(broken.admin, broken.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-a', verbosity: 'high'
    }).serial);
    assert.equal(op.error, 'VMP_STATE_WRITE_FAILED');
    assert.equal(broken.runtime.management.getDefaultVerbosity(PROVIDER, 'gpt-a'), null);
    broken.admin.close();
});

test('VMPChatGPT 投影：verbosity → text.verbosity，非法值拒绝，目录关掉时不发', () => {
    const base = { model: 'gpt-test', stream: true, messages: [{ role: 'user', content: 'hi' }] };
    assert.deepEqual(projectTextRequest({ ...base, verbosity: 'low' }, { verbosity: true }).request.text, { verbosity: 'low' });
    assert.equal(projectTextRequest(base, { verbosity: true }).request.text, undefined);
    assert.throws(() => projectTextRequest({ ...base, verbosity: 'max' }, { verbosity: true }),
        error => error.code === 'PLAN_UNSUPPORTED_PARAMETER');
    assert.throws(() => projectTextRequest({ ...base, verbosity: 'low' }, { verbosity: false }),
        error => error.code === 'PLAN_UNSUPPORTED_CAPABILITY');
});

test('VMPChatGPT 端到端：-verbosity(high) 发到 Responses 请求体 text.verbosity', async t => {
    const catalog = { models: [{
        slug: 'gpt-test', visibility: 'list', input_modalities: ['text'],
        supported_reasoning_levels: ['low', 'high']
    }, {
        slug: 'gpt-quiet', visibility: 'list', input_modalities: ['text'], support_verbosity: false,
        supported_reasoning_levels: ['low']
    }] };
    const sent = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
        sent.push(JSON.parse(init?.body || '{}'));
        const sse = [
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ok"}]}]}}\n\n',
            'data: [DONE]\n\n'
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    t.after(() => {
        globalThis.fetch = originalFetch;
        resetPromptCacheKeySupport();
    });

    const plan = createPlanProvider({
        ProviderError,
        connection: {
            signal: new AbortController().signal,
            isReady: () => true,
            getCatalog: async () => catalog,
            openText: (request, signal, options) => streamPlanText('tok-test', request, signal, options)
        }
    });
    const instance = Object.freeze({
        descriptor: DESCRIPTOR,
        modelProvider: plan.adapter,
        management: Object.freeze({
            status: () => ({ phase: 'connected', ready: true, signedIn: true, planEnabled: true, accounts: [], omitSampling: true }),
            models: () => plan.owner.catalogView()
        }),
        detach: async () => plan.owner.close()
    });
    const runtime = createVmpRuntime({ pluginManager: pluginManagerFor(instance), stateFile: null });
    t.after(() => runtime.close());
    await runtime.management.enable(PROVIDER);
    runtime.management.setModelReasoningExpanded(PROVIDER, 'gpt-test', true);
    // 首次取目录，供后缀解析使用。
    await runtime.host.extendCatalog({ object: 'list', data: [] }, {}, new AbortController().signal);

    await invoke(runtime, ID('gpt-test-verbosity(high)-low'));
    assert.deepEqual(sent.at(-1).text, { verbosity: 'high' });
    assert.equal(sent.at(-1).reasoning.effort, 'low');
    assert.equal(sent.at(-1).model, 'gpt-test');
    await invoke(runtime, ID('gpt-test-verbosity(low)'));
    assert.deepEqual(sent.at(-1).text, { verbosity: 'low' });
    await invoke(runtime, ID('gpt-test'));
    assert.equal(sent.at(-1).text, undefined);
    // 目录明写 support_verbosity: false 的模型不接受这个后缀。
    await assert.rejects(runtime.host.bindExtension({
        req: {}, model: ID('gpt-quiet-verbosity(low)'), signal: new AbortController().signal
    }), error => error.code === 'PROVIDER_MODEL_UNAVAILABLE');
});

test('隐藏基础模型后，任意顺序的后缀名都给出“已隐藏”说明', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await enableExpanded(env);
    env.runtime.management.setModelVisibility(PROVIDER, 'gpt-a', false);
    const signal = new AbortController().signal;
    for (const name of ['gpt-a', 'gpt-a-verbosity(low)', 'gpt-a-verbosity(low)-high', 'gpt-a-fast-low']) {
        await assert.rejects(env.runtime.host.bindExtension({ req: {}, model: ID(name), signal }),
            error => error.code === 'PROVIDER_MODEL_UNAVAILABLE' && /已在 VMP 中隐藏/.test(error.message), name);
    }
});
