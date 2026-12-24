'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    CLASSIFICATION,
    classifyDelegationError,
    createRoundBudget,
    isChannelMissingError,
    isContextBudgetError
} = require('../Plugin/AgentAssistant/delegationRetryPolicy.js');
const { executeDelegationRoundWithRetry } = require('../Plugin/AgentAssistant/AgentAssistant.js')._internal;
const { mergeAgentAssistantConfig } = require('../routes/admin/agentAssistant.js');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler.js');

const BOX = path.resolve(__dirname, '..');

test('classifyDelegationError separates transient vs fatal faults including host-wrapped 500 errors', () => {
    assert.equal(classifyDelegationError(new Error('ECONNRESET socket hang up')), CLASSIFICATION.TRANSIENT);
    assert.equal(classifyDelegationError(Object.assign(new Error('HTTP 524'), { response: { status: 524 } })), CLASSIFICATION.TRANSIENT);

    for (const status of [400, 401, 403, 404, 413, 422]) {
        assert.equal(
            classifyDelegationError(Object.assign(new Error(`HTTP ${status}`), { response: { status } })),
            CLASSIFICATION.FATAL
        );
    }

    // 宿主 500 包装确定性本地错误（如 VMP_NATIVE_TOOLS_UNSUPPORTED）必须判 FATAL，不得按 500 误判瞬态
    const wrappedVmpErr = Object.assign(new Error('Request failed with status code 500'), {
        response: { status: 500, data: { error: 'Internal Server Error', details: 'VMP_NATIVE_TOOLS_UNSUPPORTED' } }
    });
    assert.equal(classifyDelegationError(wrappedVmpErr), CLASSIFICATION.FATAL);

    // 503 无可用渠道对同一模型是确定性 FATAL
    const missing503 = Object.assign(new Error('Request failed with status code 503'), {
        response: { status: 503, data: { error: { message: 'no available channel for model foo' } } }
    });
    assert.equal(isChannelMissingError(missing503), true);
    assert.equal(classifyDelegationError(missing503), CLASSIFICATION.FATAL);

    // 超长冷却与已耗尽重试均判 FATAL
    assert.equal(
        classifyDelegationError(Object.assign(new Error('all_accounts_limited'), { response: { status: 503, data: { retryAfterMs: 120000 } } })),
        CLASSIFICATION.FATAL
    );
    assert.equal(classifyDelegationError(new Error('upstream_empty_exhausted')), CLASSIFICATION.FATAL);
    assert.equal(classifyDelegationError(new Error('invalid_native_tool_call_exhausted')), CLASSIFICATION.FATAL);
    assert.equal(isContextBudgetError(Object.assign(new Error('budget'), { vcpContextBudget: { stage: 'outbound' } })), true);
});

test('createRoundBudget caps attempts and supports refund on channel-missing fallback', () => {
    const budget = createRoundBudget(4);
    assert.equal(budget.recordAttempt(), 1);
    assert.equal(budget.refund(), 0);
    assert.equal(budget.getRemaining(), 4);
    for (let i = 1; i <= 4; i++) assert.equal(budget.recordAttempt(), i);
    assert.equal(budget.canAttempt(), false);
    assert.throws(() => budget.recordAttempt(), /BudgetExhausted/);
});

test('executeDelegationRoundWithRetry aborts immediately on 503 channel missing when no fallbackModels exist', async () => {
    let calls = 0;
    const state = { activeModel: 'only-model', remainingFallbacks: [] };
    await assert.rejects(() => executeDelegationRoundWithRetry({
        modelState: state,
        maxAttempts: 4,
        sleepFn: async () => { assert.fail('must not sleep/retry missing channel without fallback'); },
        requestFn: async () => {
            calls += 1;
            const err = new Error('Request failed with status code 503');
            err.response = { status: 503, data: { error: { message: 'no available channel for model only-model' } } };
            throw err;
        }
    }), /503/);
    assert.equal(calls, 1);
});

test('executeDelegationRoundWithRetry refunds budget on channel missing and switches immediately to fallback', async () => {
    const triedModels = [];
    const switched = [];
    const state = { activeModel: 'primary-model', remainingFallbacks: ['fallback-a', 'fallback-b'] };
    const result = await executeDelegationRoundWithRetry({
        modelState: state,
        maxAttempts: 2,
        sleepFn: async () => {},
        onModelSwitch: info => switched.push(info),
        requestFn: async (model) => {
            triedModels.push(model);
            if (model === 'primary-model') {
                const err = new Error('no available channel for primary-model');
                err.response = { status: 503, data: { error: { code: 'model_not_found' } } };
                throw err;
            }
            return { data: { choices: [{ message: { content: 'ok' } }], model } };
        }
    });
    assert.deepEqual(triedModels, ['primary-model', 'fallback-a']);
    assert.equal(switched.length, 1);
    assert.equal(switched[0].reason, 'channel_missing');
    assert.equal(state.activeModel, 'fallback-a');
    assert.deepEqual(state.remainingFallbacks, ['fallback-b']);
    assert.equal(result.data.model, 'fallback-a');
});

test('executeDelegationRoundWithRetry switches stickily after 2 consecutive transient failures and aborts on FATAL', async () => {
    const triedModels = [];
    const sleeps = [];
    const state = { activeModel: 'primary-model', remainingFallbacks: ['fallback-a'] };
    const result = await executeDelegationRoundWithRetry({
        modelState: state,
        maxAttempts: 4,
        backoffMs: [10, 20, 40],
        sleepFn: async ms => sleeps.push(ms),
        requestFn: async (model) => {
            triedModels.push(model);
            if (model === 'primary-model') {
                const err = new Error('HTTP 524 gateway timeout');
                err.response = { status: 524 };
                throw err;
            }
            return { data: { choices: [{ message: { content: 'recovered' } }], model } };
        }
    });
    assert.deepEqual(triedModels, ['primary-model', 'primary-model', 'fallback-a']);
    assert.equal(state.activeModel, 'fallback-a');
    assert.equal(sleeps.length, 2);
    assert.equal(result.data.choices[0].message.content, 'recovered');

    let fatalCalls = 0;
    const fatalState = { activeModel: 'primary-model', remainingFallbacks: ['fallback-a'] };
    await assert.rejects(() => executeDelegationRoundWithRetry({
        modelState: fatalState,
        maxAttempts: 4,
        sleepFn: async () => {},
        requestFn: async () => {
            fatalCalls += 1;
            const err = new Error('Request failed with status code 500');
            err.response = { status: 500, data: { error: 'Internal Server Error', details: 'VMP_NATIVE_TOOLS_UNSUPPORTED' } };
            throw err;
        }
    }), /500/);
    assert.equal(fatalCalls, 1);
    assert.equal(fatalState.activeModel, 'primary-model');
});

test('AdminPanel config save preserves existing agent fallbackModels when frontend omits the field', () => {
    const existing = {
        delegationMaxRounds: 15,
        agents: [
            {
                baseName: 'NOVA',
                chineseName: 'Nova',
                modelId: 'gpt-5',
                fallbackModels: ['claude-sonnet-4-6', 'gemini-2.5-pro'],
                temperature: 0.7
            }
        ]
    };
    const incomingFromAdminPanel = {
        delegationMaxRounds: 20,
        agents: [
            {
                baseName: 'NOVA',
                chineseName: 'Nova',
                modelId: 'gpt-5',
                temperature: 0.5
            }
        ]
    };
    const merged = mergeAgentAssistantConfig(existing, incomingFromAdminPanel);
    assert.equal(merged.delegationMaxRounds, 20);
    assert.equal(merged.agents[0].temperature, 0.5);
    assert.deepEqual(merged.agents[0].fallbackModels, ['claude-sonnet-4-6', 'gemini-2.5-pro']);
});

test('NonStreamHandler marks mid-loop upstream error as vcp_incomplete for agentDelegation', async () => {
    const res = { send(buf) { this.body = JSON.parse(buf.toString()); } };
    let fetchCalls = 0;
    const handler = new NonStreamHandler({
        originalBody: { model: 'demo', messages: [{ role: 'user', content: 'task' }] },
        agentDelegation: true,
        pluginManager: { messagePreprocessors: new Map() },
        abortController: new AbortController(),
        ToolCallParser: {
            parse: (text) => text.includes('call demo') ? [{ name: 'demo' }] : [],
            separate: normal => ({ normal, archery: [] })
        },
        toolExecutor: { executeAll: async () => [{ success: true, content: [{ type: 'text', text: 'tool ok' }] }] },
        isToolResultError: () => false,
        fetchWithRetry: async () => {
            fetchCalls += 1;
            return { ok: false, status: 502, text: async () => 'Bad Gateway', arrayBuffer: async () => Buffer.from('Bad Gateway') };
        },
        apiRetries: 1,
        apiRetryDelay: 1
    });
    const initial = { choices: [{ message: { role: 'assistant', content: 'call demo' }, finish_reason: 'stop' }] };
    await handler.handle({}, res, { ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify(initial)) });
    assert.equal(fetchCalls, 1);
    assert.equal(res.body.vcp_incomplete, true);
    assert.equal(res.body.vcp_incomplete_reason, 'upstream_http_error');
    assert.equal(res.body.upstream_status, 502);
});

test('ChatCompletionHandler converges inner apiRetries to 1 for agentDelegation to prevent retry multiplication', () => {
    const src = fs.readFileSync(path.join(BOX, 'modules/chatCompletionHandler.js'), 'utf8');
    assert.match(src, /const effectiveApiRetries = agentDelegation \? 1 : apiRetries;/);
    assert.match(src, /retries:\s*effectiveApiRetries/);
    assert.match(src, /apiRetries:\s*effectiveApiRetries/);

    const aaSrc = fs.readFileSync(path.join(BOX, 'Plugin/AgentAssistant/AgentAssistant.js'), 'utf8');
    assert.match(aaSrc, /delegationModelState\.activeModel/);
    assert.doesNotMatch(aaSrc, /chatcmpl-VCP-upstream-error/);
});
