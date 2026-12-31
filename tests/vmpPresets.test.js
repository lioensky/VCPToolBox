'use strict';

// 预设：/v1/models 列出打开显示的预设；预设名绑定到固定参数，没设的参数沿用模型默认参数；手写后缀照常可用。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EventEmitter = require('node:events');

const { createVmpRuntime } = require('../Plugin/VMP/lib/runtime');
const { createAdminService } = require('../Plugin/VMP/lib/admin');

const PROVIDER = 'chatgpt-plan';
const ID = name => 'vmp/' + PROVIDER + '/' + name;

// gpt-a 支持档位、快速和详细程度；gpt-b 只有档位。
function setup({ stateFile = null } = {}) {
    const calls = [];
    const details = [
        { id: 'gpt-a', displayName: 'A', reasoningLevels: ['low', 'high'], supportedInput: ['text'], fast: true, verbosity: true },
        { id: 'gpt-b', displayName: 'B', reasoningLevels: ['low', 'high'], supportedInput: ['text'], fast: false }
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
                calls.push({
                    model: request.model, effort: request.reasoning_effort,
                    tier: request.service_tier, verbosity: request.verbosity
                });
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
    return { runtime, admin: createAdminService(runtime.management), calls };
}

async function invoke(env, name) {
    const model = ID(name);
    const signal = new AbortController().signal;
    const binding = await env.runtime.host.bindExtension({ req: {}, model, signal });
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
    const { model: sent, effort, tier, verbosity } = env.calls.at(-1);
    return { model: sent, effort, tier, verbosity };
}

async function listed(env) {
    const { data } = await env.runtime.host.extendCatalog({ object: 'list', data: [] }, {}, new AbortController().signal);
    return data.map(row => row.id);
}

async function waitJob(admin, serial) {
    for (let i = 0; i < 100; i++) {
        const op = admin.list().providers.find(p => p.providerId === PROVIDER)?.operation;
        if (op && op.serial === serial && !op.pending) return op;
        await new Promise(r => setTimeout(r, 5));
    }
    throw new Error('admin job timed out');
}

const save = (env, body) => waitJob(env.admin, env.admin.start(PROVIDER, { action: 'savePreset', ...body }).serial);

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-presets-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('/v1/models 列出基础名和打开显示的预设；展开后缀照旧', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);
    assert.deepEqual(await listed(env), [ID('gpt-a'), ID('gpt-b')]);

    assert.equal((await save(env, { model: 'gpt-a', name: 'astra-quick', effort: 'low', fast: true })).ok, true);
    assert.equal((await save(env, { model: 'gpt-a', effort: 'high' })).ok, true);
    assert.equal((await save(env, { model: 'gpt-a', name: 'astra-off', effort: 'low', visible: false })).ok, true);
    assert.equal((await save(env, { model: 'gpt-b', effort: 'low' })).ok, true);
    assert.deepEqual(await listed(env), ['gpt-a', 'gpt-b', 'astra-quick', 'gpt-a-high', 'gpt-b-low'].map(ID));

    // 面板拿到完整的模型名。
    const view = env.admin.list().providers[0].presets;
    assert.deepEqual(view.map(p => p.chatName), ['astra-quick', 'gpt-a-high', 'astra-off', 'gpt-b-low'].map(ID));

    // 开启「展开后缀」后仍列出档位变体，同名的未命名预设不重复列出。
    env.runtime.management.setModelReasoningExpanded(PROVIDER, 'gpt-b', true);
    assert.deepEqual(await listed(env), ['gpt-a', 'gpt-b', 'gpt-b-low', 'gpt-b-high', 'astra-quick', 'gpt-a-high'].map(ID));

    // 隐藏基础模型：它的预设不列出，也不能绑定。
    env.runtime.management.setModelVisibility(PROVIDER, 'gpt-a', false);
    assert.deepEqual(await listed(env), ['gpt-b', 'gpt-b-low', 'gpt-b-high'].map(ID));
    await assert.rejects(env.runtime.host.bindExtension({ req: {}, model: ID('astra-quick'), signal: new AbortController().signal }),
        error => error.code === 'PROVIDER_MODEL_UNAVAILABLE' && /已在 VMP 中隐藏/.test(error.message));
});

test('预设名绑定：设了的参数生效，没设的沿用模型默认参数', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);
    env.runtime.management.setModelReasoning(PROVIDER, 'gpt-a', {
        hasEffort: true, reasoningEffort: 'high', hasVerbosity: true, verbosity: 'medium'
    });

    await save(env, { model: 'gpt-a', name: 'astra-quick', effort: 'low', fast: true, verbosity: 'low' });
    assert.deepEqual(await invoke(env, 'astra-quick'), { model: 'gpt-a', effort: 'low', tier: 'priority', verbosity: 'low' });

    // 只设了快速：档位和详细程度沿用默认。
    await save(env, { model: 'gpt-a', name: 'astra-fast', fast: true });
    assert.deepEqual(await invoke(env, 'astra-fast'), { model: 'gpt-a', effort: 'high', tier: 'priority', verbosity: 'medium' });

    // 未命名的预设按后缀名绑定，不需要展开后缀。
    await save(env, { model: 'gpt-a', effort: 'low', verbosity: 'high' });
    assert.deepEqual(await invoke(env, 'gpt-a-low-verbosity(high)'), { model: 'gpt-a', effort: 'low', tier: undefined, verbosity: 'high' });

    // 快速关闭 = 沿用默认；默认快速档打开后命名预设也走 priority。
    env.runtime.management.setModelFastDefault(PROVIDER, 'gpt-a', true);
    await save(env, { model: 'gpt-a', name: 'astra-plain', effort: 'low' });
    assert.deepEqual(await invoke(env, 'astra-plain'), { model: 'gpt-a', effort: 'low', tier: 'priority', verbosity: 'medium' });
    // 未命名且设了档位的预设与手写同名后缀一致：不套默认快速档。
    assert.deepEqual(await invoke(env, 'gpt-a-low-verbosity(high)'), { model: 'gpt-a', effort: 'low', tier: undefined, verbosity: 'high' });

    // 关闭预设显示后不再绑定，并给出说明。
    const id = env.runtime.management.presets(PROVIDER).find(p => p.name === 'astra-plain').id;
    assert.equal((await save(env, { presetId: id, visible: false })).ok, true);
    await assert.rejects(env.runtime.host.bindExtension({ req: {}, model: ID('astra-plain'), signal: new AbortController().signal }),
        error => error.code === 'PROVIDER_MODEL_UNAVAILABLE' && /预设「.*」已在 VMP 中隐藏/.test(error.message));
});

test('手写后缀不受预设影响：展开后任意顺序可绑定，-verbosity(...) 无需展开', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);
    assert.deepEqual(await invoke(env, 'gpt-a-verbosity(low)'), { model: 'gpt-a', effort: undefined, tier: undefined, verbosity: 'low' });
    for (const model of ['gpt-a', 'gpt-b']) env.runtime.management.setModelReasoningExpanded(PROVIDER, model, true);
    assert.deepEqual(await invoke(env, 'gpt-a-fast-low'), { model: 'gpt-a', effort: 'low', tier: 'priority', verbosity: undefined });
    assert.deepEqual(await invoke(env, 'gpt-a-verbosity(low)-high-fast'), { model: 'gpt-a', effort: 'high', tier: 'priority', verbosity: 'low' });
    assert.deepEqual(await invoke(env, 'gpt-b-low'), { model: 'gpt-b', effort: 'low', tier: undefined, verbosity: undefined });
});

test('名称与参数校验：字符、与基础名/后缀名/其他预设重名、空预设、不支持的参数', async t => {
    const env = setup();
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);
    const expectError = async (body, code) => {
        const op = await save(env, body);
        assert.equal(op.ok, false, JSON.stringify(body));
        assert.equal(op.error, code, JSON.stringify(body));
    };
    await expectError({ model: 'gpt-a', name: '中文名', effort: 'low' }, 'VMP_PRESET_NAME_INVALID');
    await expectError({ model: 'gpt-a', name: 'has space' }, 'VMP_PRESET_NAME_INVALID');
    await expectError({ model: 'gpt-a', name: '-lead' }, 'VMP_PRESET_NAME_INVALID');
    await expectError({ model: 'gpt-a', name: 'x(1)' }, 'VMP_PRESET_NAME_INVALID');
    await expectError({ model: 'gpt-a', name: 'gpt-b', effort: 'low' }, 'VMP_PRESET_NAME_TAKEN');
    await expectError({ model: 'gpt-a', name: 'gpt-b-high', effort: 'low' }, 'VMP_PRESET_NAME_TAKEN');
    await expectError({ model: 'gpt-a', name: 'gpt-a-fast-low' }, 'VMP_PRESET_NAME_TAKEN');
    await expectError({ model: 'gpt-a' }, 'VMP_PRESET_EMPTY');
    await expectError({ model: 'gpt-b', fast: true }, 'VMP_PRESET_INVALID');
    await expectError({ model: 'gpt-b', verbosity: 'low' }, 'VMP_PRESET_INVALID');
    await expectError({ model: 'gpt-a', effort: 'max' }, 'VMP_PRESET_INVALID');
    await expectError({ model: 'gpt-x', effort: 'low' }, 'VMP_PRESET_INVALID');

    assert.equal((await save(env, { model: 'gpt-a', name: 'mine', effort: 'low' })).ok, true);
    await expectError({ model: 'gpt-b', name: 'mine', effort: 'high' }, 'VMP_PRESET_NAME_TAKEN');
    assert.equal((await save(env, { model: 'gpt-a', effort: 'high' })).ok, true);
    await expectError({ model: 'gpt-a', effort: 'high' }, 'VMP_PRESET_NAME_TAKEN');
    await expectError({ model: 'gpt-b', name: 'gpt-a-high', effort: 'low' }, 'VMP_PRESET_NAME_TAKEN');
    // 不构成后缀写法的名字（gpt-a 没有 max 档）可以使用。
    assert.equal((await save(env, { model: 'gpt-b', name: 'gpt-a-max', effort: 'low' })).ok, true);

    // 修改：保留原名不算重名；改成别的预设的名字被拒绝。
    const mine = env.runtime.management.presets(PROVIDER).find(p => p.name === 'mine');
    assert.equal((await save(env, { presetId: mine.id, effort: 'high' })).ok, true);
    await expectError({ presetId: mine.id, name: 'gpt-a-max' }, 'VMP_PRESET_NAME_TAKEN');
    await expectError({ presetId: 'p00000000', effort: 'low' }, 'VMP_PRESET_NOT_FOUND');

    // 结构错误同步拒绝。
    assert.throws(() => env.admin.start(PROVIDER, { action: 'savePreset', name: 'x' }), /VMP_INVALID_REQUEST/);
    assert.throws(() => env.admin.start(PROVIDER, { action: 'savePreset', model: 'gpt-a', fast: 'yes' }), /VMP_INVALID_REQUEST/);
    assert.throws(() => env.admin.start(PROVIDER, { action: 'removePreset' }), /VMP_INVALID_REQUEST/);

    // 删除。
    const removed = await waitJob(env.admin, env.admin.start(PROVIDER, { action: 'removePreset', presetId: mine.id }).serial);
    assert.equal(removed.ok, true);
    assert.equal(env.runtime.management.presets(PROVIDER).some(p => p.id === mine.id), false);
    assert.equal((await listed(env)).includes(ID('mine')), false);
});

test('预设持久化，重启后照常列出和绑定', async t => {
    const stateFile = path.join(tempDir(t), 'state.json');
    const env = setup({ stateFile });
    await env.runtime.management.enable(PROVIDER);
    await save(env, { model: 'gpt-a', name: 'astra-quick', effort: 'low', fast: true });
    const stored = JSON.parse(fs.readFileSync(stateFile, 'utf8')).providers[PROVIDER].presets;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].name, 'astra-quick');
    env.admin.close();
    await env.runtime.close();

    const again = setup({ stateFile });
    t.after(() => again.runtime.close());
    await again.runtime.management.enable(PROVIDER);
    assert.ok((await listed(again)).includes(ID('astra-quick')));
    assert.deepEqual(await invoke(again, 'astra-quick'), { model: 'gpt-a', effort: 'low', tier: 'priority', verbosity: undefined });
});

test('写盘失败时预设回滚', async t => {
    const dir = tempDir(t);
    const blocker = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const env = setup({ stateFile: path.join(blocker, 'state.json') });
    t.after(() => env.runtime.close());
    await env.runtime.management.enable(PROVIDER);
    const op = await save(env, { model: 'gpt-a', name: 'astra-quick', effort: 'low' });
    assert.equal(op.error, 'VMP_STATE_WRITE_FAILED');
    assert.deepEqual(env.runtime.management.presets(PROVIDER), []);
    assert.equal((await listed(env)).includes(ID('astra-quick')), false);
});
