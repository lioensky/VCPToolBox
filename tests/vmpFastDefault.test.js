'use strict';

// 默认快速档：面板为基础模型名设置 service_tier: priority，与默认推理档位存于同一处。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

const { createVmpRuntime } = require('../Plugin/VMP/lib/runtime');
const { createAdminService } = require('../Plugin/VMP/lib/admin');

const PROVIDER = 'chatgpt-plan';
const BASE = 'vmp/' + PROVIDER + '/gpt-fast';

function setup({ stateFile = null } = {}) {
    const calls = [];
    const details = [
        { id: 'gpt-fast', displayName: 'Fast', reasoningLevels: ['low', 'high'], supportedInput: ['text'], fast: true },
        { id: 'gpt-slow', displayName: 'Slow', reasoningLevels: ['low', 'high'], supportedInput: ['text'], fast: false }
    ];
    const descriptor = Object.freeze({
        version: 1, providerId: PROVIDER, serviceName: 'VMPChatGPT',
        displayName: 'VMP ChatGPT 订阅', toolMode: 'text-only'
    });
    const instance = Object.freeze({
        descriptor,
        modelProvider: Object.freeze({
            version: 1,
            isReady: async () => true,
            listModels: async () => details.map(({ id, displayName }) => ({ id, displayName })),
            async generate(request) {
                calls.push({ model: request.model, effort: request.reasoning_effort, tier: request.service_tier });
                return new Response(JSON.stringify({
                    id: 'r', object: 'chat.completion', model: request.model,
                    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
        }),
        management: Object.freeze({
            status: () => ({ phase: 'connected', ready: true, signedIn: true, planEnabled: true,
                accounts: [], omitSampling: true, omittedParameters: [], lastError: null }),
            models: () => ({ available: true, updatedAt: Date.now(), models: details })
        }),
        detach: async () => true
    });
    const pm = new EventEmitter();
    pm.serviceModules = new Map([['VMPChatGPT', {
        manifest: {
            name: 'VMPChatGPT', version: '0.5.0', pluginType: 'service',
            communication: { protocol: 'direct' }, vmpProvider: { version: 1, providerId: PROVIDER }
        },
        module: Object.freeze({ descriptor, attachVmp: async () => instance })
    }]]);
    pm.getServiceModule = name => pm.serviceModules.get(name)?.module ?? null;
    const runtime = createVmpRuntime({ pluginManager: pm, stateFile });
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

function tempState(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-fast-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'state.json');
}

test('默认快速档：只让基础模型名带 priority，和默认档位存在同一处，重启后恢复', async t => {
    const stateFile = tempState(t);
    const env = setup({ stateFile });
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);

    await invoke(env.runtime, BASE);
    assert.equal(env.calls.at(-1).tier, undefined);

    const op = await waitJob(env.admin, env.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-fast', fast: true, reasoningEffort: 'high', expandVariants: true
    }).serial);
    assert.equal(op.ok, true);
    const row = env.admin.list().providers[0].models.items.find(m => m.id === 'gpt-fast');
    assert.equal(row.fastDefault, true);
    assert.equal(row.reasoningEffort, 'high');

    await invoke(env.runtime, BASE);
    assert.deepEqual(env.calls.at(-1), { model: 'gpt-fast', effort: 'high', tier: 'priority' });
    // 带档位后缀的名字不受默认快速档影响；-fast 变体照旧。
    await invoke(env.runtime, BASE + '-low');
    assert.deepEqual(env.calls.at(-1), { model: 'gpt-fast', effort: 'low', tier: undefined });
    await invoke(env.runtime, BASE + '-low-fast');
    assert.deepEqual(env.calls.at(-1), { model: 'gpt-fast', effort: 'low', tier: 'priority' });

    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')).providers[PROVIDER];
    assert.deepEqual(saved.fastDefaults, ['gpt-fast']);
    assert.equal(saved.reasoningDefaults['gpt-fast'], 'high');
    env.admin.close();
    await env.runtime.close();

    const again = setup({ stateFile });
    t.after(() => again.runtime.close());
    await again.runtime.management.enable(PROVIDER);
    await invoke(again.runtime, BASE);
    assert.equal(again.calls.at(-1).tier, 'priority');

    await waitJob(again.admin, again.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-fast', fast: false
    }).serial);
    await invoke(again.runtime, BASE);
    assert.equal(again.calls.at(-1).tier, undefined);
    again.admin.close();
});

test('目录没给 priority 档的模型：面板不显示开启，请求也不带快速标记', async t => {
    const env = setup({ stateFile: tempState(t) });
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);
    await waitJob(env.admin, env.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-slow', fast: true
    }).serial);
    const row = env.admin.list().providers[0].models.items.find(m => m.id === 'gpt-slow');
    assert.equal(row.fast, false);
    assert.equal(row.fastDefault, false);
    await invoke(env.runtime, 'vmp/' + PROVIDER + '/gpt-slow');
    assert.equal(env.calls.at(-1).tier, undefined);
    env.admin.close();
});

test('非法的快速标记被拒绝', async () => {
    const env = setup();
    assert.throws(() => env.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-fast', fast: 'yes'
    }), /VMP_INVALID_REQUEST/);
    env.admin.close();
    await env.runtime.close();
});

test('写盘失败时报 VMP_STATE_WRITE_FAILED，档位与快速档一起回滚', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-fast-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const blocker = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const env = setup({ stateFile: path.join(blocker, 'state.json') });
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);

    const op = await waitJob(env.admin, env.admin.start(PROVIDER, {
        action: 'setModelReasoning', modelId: 'gpt-fast', fast: true, reasoningEffort: 'high'
    }).serial);
    assert.equal(op.ok, false);
    assert.equal(op.error, 'VMP_STATE_WRITE_FAILED');
    const row = env.admin.list().providers[0].models.items.find(m => m.id === 'gpt-fast');
    assert.equal(row.fastDefault, false);
    assert.equal(row.reasoningEffort, null);
    env.admin.close();
});
