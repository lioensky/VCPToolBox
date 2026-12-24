'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    CLASSIFICATION,
    classifyStreamError,
    createRoundBudget,
    isChannelMissingError,
    isContextBudgetError,
    hasDanglingToolRequest
} = require('../Plugin/AgentAssistant/delegationRetryPolicy.js');
const { executeDelegationRoundWithRetry } = require('../Plugin/AgentAssistant/AgentAssistant.js')._internal;

const BATCH = '<<<[TOOL_REQUEST]>>>\nok\n<<<[END_TOOL_REQUEST]>>>\n<<<[ROLE_DIVIDE_USER]>>>\nok\n<<<[END_ROLE_DIVIDE_USER]>>>';

test('classifyStreamError separates transient, checkpoint_resume, and fatal faults', () => {
    assert.equal(classifyStreamError(new Error('ECONNRESET socket hang up')), CLASSIFICATION.TRANSIENT);
    assert.equal(classifyStreamError(Object.assign(new Error('HTTP 524'), { response: { status: 524 } })), CLASSIFICATION.TRANSIENT);

    const cpErr = Object.assign(new Error('Stream interrupted before completion'), {
        partialContent: `${BATCH}\n继续思考`
    });
    assert.equal(classifyStreamError(cpErr), CLASSIFICATION.CHECKPOINT_RESUME);

    for (const status of [400, 401, 403, 404, 413, 422]) {
        assert.equal(
            classifyStreamError(Object.assign(new Error(`HTTP ${status}`), { response: { status } })),
            CLASSIFICATION.FATAL
        );
    }

    assert.equal(
        classifyStreamError(Object.assign(new Error('all_accounts_limited'), { response: { status: 503, data: { retryAfterMs: 120000 } } })),
        CLASSIFICATION.FATAL
    );
    assert.equal(
        classifyStreamError(Object.assign(new Error('ECONNRESET'), { partialContent: BATCH, toolOutcomeKnown: false })),
        CLASSIFICATION.FATAL
    );
});

test('classifyStreamError blocks exhausted retries and context budget errors from multiplying', () => {
    for (const msg of [
        'VCP 流式响应未完成 (upstream_empty_exhausted)',
        'VCP 流式响应未完成 (invalid_native_tool_call_exhausted)',
        'VCP 流式响应未完成 (context_budget)',
        '[上游空回：finish_reason=length]',
        'upstream_empty_length'
    ]) {
        assert.equal(classifyStreamError(new Error(msg)), CLASSIFICATION.FATAL, msg);
    }
    assert.equal(isContextBudgetError(Object.assign(new Error('budget'), { vcpContextBudget: { stage: 'outbound' } })), true);
    assert.equal(hasDanglingToolRequest(`${BATCH}\n<<<[TOOL_REQUEST]>>>`), true);
    assert.equal(hasDanglingToolRequest(`${BATCH}\n普通文本`), false);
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

test('isChannelMissingError identifies missing channel/model without crashing on circular response objects', () => {
    assert.equal(isChannelMissingError(new Error('HTTP 503: no available channel for model foo')), true);
    assert.equal(isChannelMissingError(Object.assign(new Error('fail'), { response: { data: { error: { message: 'model_not_found' } } } })), true);
    const circular = {};
    circular.self = circular;
    assert.equal(isChannelMissingError(Object.assign(new Error('ECONNRESET'), { response: { data: circular } })), false);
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
                err.response = { status: 404, data: { error: { code: 'model_not_found' } } };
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

test('executeDelegationRoundWithRetry switches stickily after 2 consecutive transient failures', async () => {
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
});

test('executeDelegationRoundWithRetry aborts immediately on FATAL errors without retrying', async () => {
    let calls = 0;
    const state = { activeModel: 'primary-model', remainingFallbacks: ['fallback-a'] };
    await assert.rejects(() => executeDelegationRoundWithRetry({
        modelState: state,
        maxAttempts: 4,
        sleepFn: async () => {},
        requestFn: async () => {
            calls += 1;
            const err = new Error('Payload Too Large');
            err.response = { status: 413 };
            throw err;
        }
    }), /Payload Too Large/);
    assert.equal(calls, 1);
    assert.equal(state.activeModel, 'primary-model');
});
