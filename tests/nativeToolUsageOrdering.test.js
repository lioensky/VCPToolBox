'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');

const usage = {
    prompt_tokens: 120,
    completion_tokens: 25,
    total_tokens: 145
};

const frame = (delta, finish_reason = null) => ({
    choices: [{ index: 0, delta, finish_reason }]
});

const toolFrames = [
    frame({ role: 'assistant', content: '' }),
    frame({ tool_calls: [{
        index: 1, id: 'call_order_test', type: 'function',
        function: { name: 'tool_search', arguments: '{"query":' }
    }] }),
    frame({ tool_calls: [{
        index: 1,
        function: { arguments: '"ProjectForge pf_list_workspaces"}' }
    }] }),
    frame({}, 'tool_calls')
];

async function runStream(payloads, options = {}) {
    const chunks = payloads.map(item =>
        Buffer.from(`data: ${JSON.stringify(item)}\n\n`));
    if (options.done !== false) chunks.push(Buffer.from('data: [DONE]\n\n'));
    const res = {
        output: '', writableEnded: false, destroyed: false,
        write(value, callback) {
            this.output += value;
            options.onWrite?.(value, this);
            callback?.();
            return true;
        },
        end() { this.writableEnded = true; }
    };
    const handler = new StreamHandler({
        originalBody: {
            model: 'offline-test',
            stream: true,
            stream_options: { include_usage: true },
            messages: [{ role: 'user', content: 'list' }],
            tools: [{
                type: 'function',
                function: {
                    name: 'tool_search',
                    parameters: {
                        type: 'object',
                        properties: { query: { type: 'string' } }
                    }
                }
            }]
        },
        ownsNativeVcpTools: false,
        explicitlyHostedNativeFc: false,
        abortController: new AbortController(),
        ToolCallParser: { parse: () => [] },
        maxVCPLoopStream: 3,
        ...options.context
    });
    const outcome = await handler.handle({}, res, {
        ok: true, status: 200, body: options.body || Readable.from(chunks)
    });
    const events = res.output.split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim())
        .map(raw => raw === '[DONE]' ? raw : JSON.parse(raw));
    return { outcome, events };
}

function readCalls(events, breakOnUsage) {
    const calls = new Map();
    for (const event of events) {
        if (event === '[DONE]') break;
        const choice = event.choices?.[0];
        if (!choice) {
            if (breakOnUsage && event.usage) break;
            continue;
        }
        for (const delta of choice.delta?.tool_calls || []) {
            const index = delta.index ?? 0;
            const call = calls.get(index) || { id: '', name: '', args: '' };
            call.id += delta.id || '';
            call.name += delta.function?.name || '';
            call.args += delta.function?.arguments || '';
            calls.set(index, call);
        }
    }
    return [...calls.values()];
}

test('client native FC commits tool fragments and finish before standalone usage', async t => {
    const { outcome, events } = await runStream([
        ...toolFrames, { choices: [], usage }
    ]);
    const firstTool = events.findIndex(e => e.choices?.[0]?.delta?.tool_calls?.length);
    const finish = events.findIndex(e => e.choices?.[0]?.finish_reason === 'tool_calls');
    const stats = events.findIndex(e => e.usage && !e.choices?.[0]);
    const done = events.indexOf('[DONE]');
    const full = readCalls(events, false);
    const early = readCalls(events, true);

    t.diagnostic(JSON.stringify({
        firstTool, finish, stats, done,
        fullReaderCalls: full.length,
        earlyReaderCalls: early.length,
        completed: outcome.completed,
        usageCount: events.filter(e => e.usage).length,
        auditCount: events.filter(e => e.vcp_input_audit).length
    }));

    assert.equal(outcome.completed, true);
    assert.equal(events.filter(e => e === '[DONE]').length, 1);
    assert.equal(events.filter(e => e.usage).length, 1);
    assert.deepEqual(events[stats]?.usage, usage);
    assert.equal(full.length, 1);
    assert.equal(full[0].id, 'call_order_test');
    assert.equal(full[0].name, 'tool_search');
    assert.deepEqual(JSON.parse(full[0].args), {
        query: 'ProjectForge pf_list_workspaces'
    });
    assert.ok(firstTool >= 0 && firstTool < finish &&
        finish < stats && stats < done,
        'native tool fragments and terminal must precede standalone usage');
    assert.deepEqual(early, full, 'usage-terminating consumer must receive the entire call');
});

test('plain streamed content with usage remains intact', async () => {
    const { events, outcome } = await runStream([
        frame({ role: 'assistant', content: 'hello' }),
        frame({}, 'stop'),
        { choices: [], usage }
    ]);
    const text = events.map(e => e.choices?.[0]?.delta?.content || '').join('');
    assert.equal(text, 'hello');
    assert.equal(outcome.completed, true);
    assert.equal(events.filter(e => e.usage).length, 1);
    assert.equal(events.filter(e => e === '[DONE]').length, 1);
    assert.equal(readCalls(events, false).length, 0);
});

test('native FC without usage remains complete', async () => {
    const { events, outcome } = await runStream(toolFrames);
    assert.equal(outcome.completed, true);
    assert.equal(events.filter(e => e.usage).length, 0);
    assert.equal(events.filter(e => e === '[DONE]').length, 1);
    assert.equal(readCalls(events, true).length, 1);
});


function assertOrdered(events) {
    const tool = events.findIndex(e => e.choices?.some(c => c.delta?.tool_calls?.length));
    const terminal = events.findIndex(e => e.choices?.some(c => c.finish_reason === 'tool_calls'));
    const stats = events.findIndex(e => e.usage && !e.choices?.length);
    const done = events.indexOf('[DONE]');
    assert.ok(tool >= 0 && tool < terminal && terminal < stats && stats < done,
        JSON.stringify({ tool, terminal, stats, done }));
    assert.deepEqual(readCalls(events, true), readCalls(events, false));
    assert.equal(events.filter(e => e === '[DONE]').length, 1);
}

test('standalone usage without choices follows committed native FC', async () => {
    const { events } = await runStream([...toolFrames, { usage }]);
    assertOrdered(events);
    assert.equal(events.filter(e => e.usage).length, 1);
});

test('null choices usage follows committed native FC', async () => {
    const { events } = await runStream([...toolFrames, { choices: null, usage }]);
    assertOrdered(events);
    assert.equal(events.filter(e => e.usage).length, 1);
});

test('usage attached to native terminal survives splitting exactly once', async () => {
    const { events } = await runStream([
        ...toolFrames.slice(0, -1),
        { ...frame({}, 'tool_calls'), usage }
    ]);
    assertOrdered(events);
    const stats = events.filter(e => e.usage);
    assert.equal(stats.length, 1);
    assert.deepEqual(stats[0].usage, usage);
    assert.ok(stats[0].vcp_input_audit);
});

test('multiple usage events preserve order and only one input audit', async () => {
    const later = { ...usage, completion_tokens: 28, total_tokens: 148 };
    const { events } = await runStream([
        ...toolFrames, { choices: [], usage }, { choices: [], usage: later }
    ]);
    assertOrdered(events);
    assert.deepEqual(events.filter(e => e.usage).map(e => e.usage), [usage, later]);
    assert.equal(events.filter(e => e.vcp_input_audit).length, 1);
});

test('client-native tool terminal synthesized from DONE precedes usage', async () => {
    const { events } = await runStream([
        ...toolFrames.slice(0, -1), { choices: [], usage }
    ]);
    assertOrdered(events);
    assert.equal(readCalls(events, true).length, 1);
});

test('native stop fallback also keeps synthesized tool terminal before usage', async () => {
    const { events } = await runStream([
        ...toolFrames.slice(0, -1), frame({}, 'stop'), { choices: [], usage }
    ]);
    assertOrdered(events);
});

test('valid terminal without upstream DONE still commits tool before usage', async () => {
    const { events } = await runStream([
        ...toolFrames, { choices: [], usage }
    ], { done: false });
    assertOrdered(events);
});

test('interleaved client-native tools retain IDs and argument order before usage', async () => {
    const other = frame({ tool_calls: [{
        index: 0, id: 'call_other', type: 'function',
        function: { name: 'another_tool', arguments: '{}' }
    }] });
    const { events } = await runStream([
        toolFrames[0], toolFrames[1], other, toolFrames[2], toolFrames[3],
        { choices: [], usage }
    ]);
    assertOrdered(events);
    const calls = readCalls(events, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(c => c.id).sort(), ['call_order_test', 'call_other']);
    assert.deepEqual(JSON.parse(calls.find(c => c.id === 'call_order_test').args),
        { query: 'ProjectForge pf_list_workspaces' });
});

test('visible content and reasoning remain ahead of FC terminal', async () => {
    const { events } = await runStream([
        frame({ role: 'assistant', reasoning_content: 'reasoning' }),
        frame({ content: 'visible' }),
        ...toolFrames.slice(1), { choices: [], usage }
    ]);
    assertOrdered(events);
    const visible = events.findIndex(e => e.choices?.[0]?.delta?.content === 'visible');
    const tool = events.findIndex(e => e.choices?.[0]?.delta?.tool_calls?.length);
    assert.ok(visible >= 0 && visible < tool);
});

test('usage with visible content is not detached from the content choice', async () => {
    const { events } = await runStream([
        toolFrames[0], toolFrames[1],
        { ...frame({ content: 'visible' }), usage },
        toolFrames[2], toolFrames[3]
    ]);
    const visible = events.find(e => e.choices?.[0]?.delta?.content === 'visible');
    assert.deepEqual(visible.usage, usage);
    assert.equal(events.filter(e => e.usage).length, 1);
    assert.equal(readCalls(events, true).length, 1);
});

test('usage observation remains immediate and independent of FC delivery', async () => {
    const observations = [];
    const { events } = await runStream([
        ...toolFrames, { choices: [], usage }
    ], {
        context: {
            loopCompaction: {
                noteUsage(value) { if (value) observations.push(value); }
            }
        }
    });
    assertOrdered(events);
    assert.deepEqual(observations, [usage]);
});

test('upstream input audit and checkpoint fields cannot spoof trusted metadata', async () => {
    const { events } = await runStream([
        ...toolFrames,
        { choices: [], usage, vcp_input_audit: { forged: true }, vcp_checkpoint: { forged: true } }
    ]);
    assertOrdered(events);
    const stats = events.find(e => e.usage);
    assert.ok(stats.vcp_input_audit);
    assert.notEqual(stats.vcp_input_audit.forged, true);
    assert.equal(stats.vcp_checkpoint, undefined);
});

test('unterminated native FC never leaks buffered tool fragments', async () => {
    const { events, outcome } = await runStream([
        toolFrames[0], toolFrames[1], { choices: [], usage }
    ], { done: false });
    assert.equal(readCalls(events, false).length, 0);
    assert.equal(outcome.completed, false);
    assert.equal(events.filter(e => e.usage).length, 1);
});

test('length-truncated native FC is not committed and retains usage', async () => {
    const { events, outcome } = await runStream([
        toolFrames[0], toolFrames[1], frame({}, 'length'), { choices: [], usage }
    ]);
    assert.equal(readCalls(events, false).length, 0);
    assert.equal(outcome.completed, false);
    assert.equal(events.filter(e => e.usage).length, 1);
});

test('error payload invalidates native FC without losing observed usage', async () => {
    const { events, outcome } = await runStream([
        ...toolFrames, { choices: [], usage },
        { error: { message: 'offline fixture error' } }
    ]);
    assert.equal(readCalls(events, false).length, 0);
    assert.equal(outcome.completed, false);
    assert.equal(events.filter(e => e.usage).length, 1);
    assert.ok(events.some(e => e.error));
});

test('large native FC remains subject to the original four MiB guard', async () => {
    const oversized = frame({ tool_calls: [{
        index: 0, id: 'call_large', type: 'function',
        function: { name: 'oversized', arguments: 'x'.repeat(4 * 1024 * 1024 + 128) }
    }] });
    const { events, outcome } = await runStream([
        oversized, frame({}, 'tool_calls'), { choices: [], usage }
    ]);
    assert.equal(readCalls(events, false).length, 0);
    assert.equal(outcome.completed, false);
    assert.equal(events.filter(e => e.usage).length, 1);
});

test('usage buffer count fallback is bounded and does not silently drop accounting', async t => {
    const stats = Array.from({ length: 65 }, (_, i) => ({
        choices: [], usage: { ...usage, sequence: i }
    }));
    const { events } = await runStream([...toolFrames, ...stats]);
    assert.equal(events.filter(e => e.usage).length, 65);
    assert.deepEqual(events.filter(e => e.usage).map(e => e.usage.sequence),
        Array.from({ length: 65 }, (_, i) => i));
    assert.equal(readCalls(events, false).length, 1);
    t.diagnostic(JSON.stringify({
        fallback: 'count',
        full: readCalls(events, false).length,
        early: readCalls(events, true).length
    }));
});

test('usage buffer byte fallback preserves received accounting and valid FC', async t => {
    const large = { ...usage, details: 'x'.repeat(256 * 1024 + 64) };
    const { events } = await runStream([...toolFrames, { choices: [], usage: large }]);
    assert.equal(events.filter(e => e.usage).length, 1);
    assert.deepEqual(events.find(e => e.usage).usage, large);
    assert.equal(readCalls(events, false).length, 1);
    t.diagnostic(JSON.stringify({
        fallback: 'bytes',
        full: readCalls(events, false).length,
        early: readCalls(events, true).length
    }));
});


test('budget and compaction observe usage before client tool delivery', async () => {
    const timeline = [];
    const { events } = await runStream([...toolFrames, { choices: [], usage }], {
        context: {
            budgetGuard: {
                active: false,
                noteUsage(value) {
                    assert.deepEqual(value, usage);
                    timeline.push('budget');
                }
            },
            loopCompaction: {
                noteUsage(value) { if (value) timeline.push('compaction'); }
            }
        },
        onWrite(value) {
            if (value.includes('"id":"call_order_test"')) timeline.push('tool');
            if (value.includes('"usage":')) timeline.push('usage');
        }
    });
    assertOrdered(events);
    assert.deepEqual(timeline, ['budget', 'compaction', 'tool', 'usage']);
});

test('client abort while usage is pending releases neither FC nor deferred usage', async () => {
    const controller = new AbortController();
    const body = new Readable({ read() {} });
    let observed = 0;
    const parts = [...toolFrames, { choices: [], usage }];
    body.push(Buffer.from(parts.map(p => 'data: ' + JSON.stringify(p) + '\n\n').join('')));
    const { events, outcome } = await runStream([], {
        body,
        context: {
            abortController: controller,
            loopCompaction: {
                noteUsage(value) {
                    if (value) {
                        observed++;
                        setImmediate(() => controller.abort());
                    }
                }
            }
        }
    });
    assert.equal(observed, 1);
    assert.equal(controller.signal.aborted, true);
    assert.equal(outcome.completed, false);
    assert.equal(readCalls(events, false).length, 0);
    assert.equal(events.filter(e => e.usage).length, 0);
    assert.equal(events.filter(e => e.vcp_incomplete).length, 0);
});

test('upstream close with pending usage retains accounting but never commits FC', async () => {
    const body = new Readable({ read() {} });
    const parts = [toolFrames[0], toolFrames[1], { choices: [], usage }];
    body.push(Buffer.from(parts.map(p => 'data: ' + JSON.stringify(p) + '\n\n').join('')));
    const { events, outcome } = await runStream([], {
        body,
        context: {
            loopCompaction: {
                noteUsage(value) { if (value) setImmediate(() => body.destroy()); }
            }
        }
    });
    assert.equal(outcome.completed, false);
    assert.equal(readCalls(events, false).length, 0);
    assert.equal(events.filter(e => e.usage).length, 1);
    assert.equal(events.filter(e => e.vcp_input_audit).length, 1);
});

test('legacy function_call also precedes standalone usage', async () => {
    const { events, outcome } = await runStream([
        frame({ function_call: { name: 'lookup', arguments: '{}' } }),
        frame({}, 'function_call'),
        { choices: [], usage }
    ]);
    const call = events.findIndex(e => e.choices?.[0]?.delta?.function_call);
    const finish = events.findIndex(e => e.choices?.[0]?.finish_reason === 'function_call');
    const stats = events.findIndex(e => e.usage);
    assert.equal(outcome.completed, true);
    assert.ok(call >= 0 && call < finish && finish < stats);
    assert.equal(events.filter(e => e.usage).length, 1);
});

for (const hosted of [false, true]) {
    test('hosted native FC preserves per-turn usage and execution ownership: explicit=' + hosted, async () => {
        const executed = [];
        const sent = [];
        const nextUsage = { prompt_tokens: 150, completion_tokens: 10, total_tokens: 160 };
        const ownedCall = {
            index: 0, id: 'owned_1', type: 'function',
            function: {
                name: 'vcptools',
                arguments: JSON.stringify({ tool_name: 'offline_echo', command: 'echo' })
            }
        };
        const { events, outcome } = await runStream([
            frame({ tool_calls: [ownedCall] }, 'tool_calls'),
            { choices: [], usage }
        ], {
            context: {
                ownsNativeVcpTools: true,
                explicitlyHostedNativeFc: hosted,
                pluginManager: { messagePreprocessors: new Map() },
                ToolCallParser: {
                    parse: () => [],
                    separate: calls => ({ normal: calls, archery: [] })
                },
                toolExecutor: {
                    executeAll: async calls => calls.map(call => {
                        executed.push(call.name);
                        return { success: true, content: [{ type: 'text', text: 'offline result' }] };
                    })
                },
                isToolResultError: () => false,
                fetchWithRetry: async (_url, request) => {
                    sent.push(JSON.parse(request.body));
                    const response = [
                        frame({ role: 'assistant', content: 'finished' }, 'stop'),
                        { choices: [], usage: nextUsage }
                    ].map(p => 'data: ' + JSON.stringify(p) + '\n\n').join('') + 'data: [DONE]\n\n';
                    return { ok: true, status: 200, body: Readable.from([Buffer.from(response)]) };
                }
            }
        });
        assert.equal(outcome.completed, true);
        assert.deepEqual(executed, ['offline_echo']);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].messages.at(-1).role, 'tool');
        assert.equal(sent[0].messages.at(-1).tool_call_id, 'owned_1');
        assert.deepEqual(events.filter(e => e.usage).map(e => e.usage), [usage, nextUsage]);
        assert.equal(events.filter(e => e.vcp_input_audit).length, 2);
        assert.equal(events.filter(e => e === '[DONE]').length, 1);
        const exposed = events.filter(e => e.choices?.some(c => c.delta?.tool_calls?.length));
        const expectsForward = hosted || process.env.VCP_FC_FORWARD_TO_CLIENT === 'true';
        assert.equal(exposed.length, expectsForward ? 1 : 0);
        if (expectsForward) {
            assert.equal(exposed[0].choices[0].delta.vcp_tool_calls_complete, true);
            assert.ok(events.some(e => e.vcp_fc_preview));
        }
    });
}

test('mixed standalone and content-associated usage preserves chronological accounting', async t => {
    const later = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
    const { events } = await runStream([
        toolFrames[0], toolFrames[1],
        { choices: [], usage },
        { ...frame({ content: 'still streaming' }), usage: later },
        toolFrames[2], toolFrames[3]
    ]);
    const stats = events.filter(e => e.usage).map(e => e.usage);
    t.diagnostic(JSON.stringify({
        scenario: 'mixed-usage',
        totals: stats.map(s => s.total_tokens),
        expected: [145, 150],
        earlyReader: readCalls(events, true).length
    }));
    assert.deepEqual(stats, [usage, later]);
    assert.equal(events.filter(e => e.vcp_input_audit).length, 1);
    assert.equal(events.filter(e => e.choices?.[0]?.delta?.content === 'still streaming').length, 1);
    assert.equal(readCalls(events, true).length, 1);
});

test('one native FC split across arbitrary SSE transport chunks keeps ordered accounting', async () => {
    const raw = [...toolFrames, { choices: [], usage }]
        .map(p => 'data: ' + JSON.stringify(p) + '\r\n\r\n').join('') + 'data: [DONE]';
    const bytes = Buffer.from(raw);
    const pieces = [];
    for (let i = 0; i < bytes.length; i += 7) pieces.push(bytes.subarray(i, i + 7));
    const { events, outcome } = await runStream([], { body: Readable.from(pieces) });
    assert.equal(outcome.completed, true);
    assertOrdered(events);
    assert.equal(events.filter(e => e.vcp_input_audit).length, 1);
});


test('several mixed usage frames maintain ordering without duplicating content or extensions', async () => {
    const seq = [145, 150, 155, 160].map(total_tokens => ({
        prompt_tokens: 120, completion_tokens: total_tokens - 120, total_tokens
    }));
    const { events } = await runStream([
        toolFrames[0], toolFrames[1],
        { choices: [], usage: seq[0] },
        { ...frame({ content: 'A' }), usage: seq[1], fixture_marker: 'alpha', model: 'm' },
        { choices: [], usage: seq[2] },
        { ...frame({ content: 'B' }), usage: seq[3], fixture_marker: 'beta', model: 'm' },
        toolFrames[2], toolFrames[3]
    ]);
    assertOrdered(events);
    assert.deepEqual(events.filter(e => e.usage).map(e => e.usage), seq);
    assert.deepEqual(events.filter(e => e.fixture_marker).map(e => e.fixture_marker), ['alpha', 'beta']);
    assert.equal(events.map(e => e.choices?.[0]?.delta?.content || '').join(''), 'AB');
    assert.equal(events.filter(e => e.vcp_input_audit).length, 1);
    assert.equal(events.find(e => e.usage?.total_tokens === 160).model, 'm');
});

test('later usage accompanying an upstream error cannot precede prior accounting', async () => {
    const later = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 };
    const { events, outcome } = await runStream([
        toolFrames[0], toolFrames[1],
        { choices: [], usage },
        { error: { message: 'fixture failure' }, choices: [], usage: later }
    ]);
    assert.equal(outcome.completed, false);
    assert.equal(readCalls(events, false).length, 0);
    assert.deepEqual(events.filter(e => e.usage).map(e => e.usage), [usage, later]);
    assert.equal(events.filter(e => e.error).length, 1);
    assert.equal(events.filter(e => e.vcp_input_audit).length, 1);
});

test('mixed usage byte limit preserves chronological accounting without duplicate visible content', async () => {
    const later = { ...usage, total_tokens: 150, details: 'x'.repeat(256 * 1024 + 64) };
    const { events } = await runStream([
        toolFrames[0], toolFrames[1],
        { choices: [], usage },
        { ...frame({ content: 'limit-visible' }), usage: later },
        toolFrames[2], toolFrames[3]
    ]);
    assert.deepEqual(events.filter(e => e.usage).map(e => e.usage.total_tokens), [145, 150]);
    assert.equal(events.filter(e => e.choices?.[0]?.delta?.content === 'limit-visible').length, 1);
    assert.equal(events.filter(e => e.vcp_input_audit).length, 1);
    assert.equal(readCalls(events, false).length, 1);
});
