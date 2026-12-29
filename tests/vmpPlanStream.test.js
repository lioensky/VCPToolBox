'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPlanEventStream } = require('../Plugin/VMPChatGPT/lib/planEventStream');
const { streamPlanText } = require('../Plugin/VMPChatGPT/lib/planInference');
const { createVcpPlanResponse } = require('../Plugin/VMPChatGPT/lib/planResponse');

const REQUEST = Object.freeze({
    model: 'gpt-test',
    input: [{ role: 'user', content: 'hi' }],
    store: false,
    stream: true
});

function frame(event) {
    return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function completed(output) {
    return frame({
        type: 'response.completed',
        response: { id: 'resp_s', status: 'completed', output }
    });
}

function message(text, phase) {
    return {
        type: 'message', role: 'assistant',
        ...(phase ? { phase } : {}),
        content: [{ type: 'output_text', text }]
    };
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

function sseResponse(body) {
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function collect(iterable) {
    const events = [];
    for await (const event of iterable) events.push(event);
    return events;
}

test('a half-received optional [DONE] after response.completed is not a failure', () => {
    const done = completed([message('OK')]);
    for (const tail of ['data: [DO', 'data:', 'd', 'data: [DONE]', 'data: [DONE]\n']) {
        const stream = createPlanEventStream();
        stream.push(Buffer.from(frame({ type: 'response.output_text.delta', delta: 'OK' }) + done + tail));
        assert.equal(stream.finish().text, 'OK', JSON.stringify(tail));
    }

    // Anything else left unfinished is still rejected, as is a partial frame
    // before completion.
    for (const [body, code] of [
        [done + 'data: {"type":"x"', 'PLAN_UNFINISHED_EVENT'],
        [done + 'event: response.output_text.delta\n', 'PLAN_UNFINISHED_EVENT'],
        [done + 'data: [DONE]\n\ndata: [DO', 'PLAN_UNFINISHED_EVENT'],
        [frame({ type: 'response.output_text.delta', delta: 'OK' }) + 'data: [DO', 'PLAN_UNFINISHED_EVENT']
    ]) {
        const stream = createPlanEventStream();
        stream.push(Buffer.from(body));
        assert.throws(() => stream.finish(), err => err?.code === code, JSON.stringify(body));
    }
});

test('the HTTP connection is released after the terminal frame', { timeout: 10000 }, async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    await withFetch(async () => sseResponse(new ReadableStream({
        start(controller) {
            controller.enqueue(encoder.encode(
                frame({ type: 'response.output_text.delta', delta: 'OK' }) + completed([message('OK')])
            ));
            // The server (or a proxy) keeps the connection open afterwards.
        },
        cancel() {
            cancelled = true;
        }
    })), async () => {
        const events = await collect(streamPlanText('tok', REQUEST, new AbortController().signal));
        assert.deepEqual(events.map(event => event.type), ['delta', 'completed']);
        assert.equal(events.at(-1).text, 'OK');
        assert.equal(cancelled, true);
    });
});

test('the host stream receives SSE comment keepalives while the next event is pending', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    async function* openText() {
        yield { type: 'delta', text: 'A' };
        await gate;
        yield { type: 'delta', text: 'B' };
        yield { type: 'completed', text: 'AB', reasoning: null, usage: null };
    }

    const response = await createVcpPlanResponse({
        model: 'gpt-test', stream: true, signal: new AbortController().signal, openText
    });
    const chunks = [];
    const ended = new Promise((resolve, reject) => {
        response.body.on('end', resolve);
        response.body.on('error', reject);
    });
    response.body.on('data', chunk => chunks.push(chunk.toString('utf8')));
    const settle = () => new Promise(resolve => setImmediate(resolve));

    await settle();
    t.mock.timers.tick(30000);
    await settle();
    assert.equal(chunks.at(-1), ': vmp-keepalive\n\n');

    release();
    await ended;
    const text = chunks.join('');
    assert.equal(text.split(': vmp-keepalive').length - 1, 1);
    const contents = text.split('\n\n')
        .filter(line => line.startsWith('data: {'))
        .map(line => JSON.parse(line.slice(6)).choices[0].delta.content)
        .filter(Boolean);
    assert.deepEqual(contents, ['A', 'B']);
    assert.ok(text.endsWith('data: [DONE]\n\n'));

    // No keepalive after the body ended.
    t.mock.timers.tick(60000);
    await settle();
    assert.equal(chunks.join('').split(': vmp-keepalive').length - 1, 1);
});

test('commentary and final answer are separated by a blank line, identically when streaming and not', async () => {
    const delta = (item, outputIndex, text) => frame({
        type: 'response.output_text.delta', item_id: item, output_index: outputIndex, delta: text
    });
    const output = [message('Checking.', 'commentary'), message('Done.', 'final_answer')];
    const variants = {
        // Both messages streamed as deltas.
        deltas: delta('msg_1', 0, 'Check') + delta('msg_1', 0, 'ing.') + delta('msg_2', 1, 'Done.') + completed(output),
        // Only the first message streamed; the second arrives in the terminal frame.
        tail: delta('msg_1', 0, 'Checking.') + completed(output),
        // Nothing streamed.
        terminal: completed(output)
    };
    for (const [name, body] of Object.entries(variants)) {
        await withFetch(async () => sseResponse(body + 'data: [DONE]\n\n'), async () => {
            const openText = signal => streamPlanText('tok', REQUEST, signal);
            const signal = new AbortController().signal;

            const json = await (await createVcpPlanResponse({ model: 'gpt-test', stream: false, signal, openText })).json();
            assert.equal(json.choices[0].message.content, 'Checking.\n\nDone.', name);

            const sse = await (await createVcpPlanResponse({ model: 'gpt-test', stream: true, signal, openText })).text();
            const streamed = sse.split('\n\n')
                .filter(line => line.startsWith('data: {'))
                .map(line => JSON.parse(line.slice(6)).choices[0].delta.content ?? '')
                .join('');
            assert.equal(streamed, 'Checking.\n\nDone.', name);
        });
    }

    // A single message is unchanged.
    const one = createPlanEventStream();
    one.push(Buffer.from(delta('msg_1', 0, 'A') + delta('msg_1', 0, 'B') + completed([message('AB')])));
    assert.equal(one.finish().text, 'AB');
});

test('a shared-subscription usage limit is reported as a temporary rate limit, not an exhausted quota', async () => {
    const limited = Object.assign(new Error('PLAN_USAGE_LIMIT'), { code: 'PLAN_USAGE_LIMIT' });
    const openText = () => { throw limited; };
    const signal = new AbortController().signal;
    await assert.rejects(
        createVcpPlanResponse({ model: 'gpt-test', stream: false, signal, openText }),
        { code: 'PROVIDER_RATE_LIMITED' });
});

test('every chunk of provider bytes is reported, so a long non-streaming reply does not look idle', async () => {
    const body = frame({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'A' })
        + completed([message('A')]);
    let seen = 0;
    await withFetch(async () => sseResponse(body), async () => {
        await collect(streamPlanText('tok', REQUEST, new AbortController().signal, { onBytes: () => { seen += 1; } }));
    });
    assert.ok(seen >= 1);
});
