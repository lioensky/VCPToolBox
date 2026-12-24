'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const StreamHandler = require('../modules/handlers/streamHandler');
const NonStreamHandler = require('../modules/handlers/nonStreamHandler');

const invalid = {
    type: 'function', id: 'rejected',
    function: { name: 'vcptools', arguments: '{"command":"read_file","path":"README.md"}' }
};
const corrected = {
    type: 'function', id: 'corrected',
    function: { name: 'vcptools', arguments: '{"tool_name":"aio-file-operator","command":"write_file","path":"handoff.md"}' }
};

function upstream(stream, content, toolCalls) {
    const message = { role: 'assistant', content, ...(toolCalls && { tool_calls: toolCalls }) };
    const finish_reason = toolCalls ? 'tool_calls' : 'stop';
    if (stream) {
        const delta = { ...message, ...(toolCalls && {
            tool_calls: toolCalls.map((call, index) => ({ index, ...call }))
        }) };
        const data = JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] });
        return { ok: true, status: 200, body: Readable.from([`data: ${data}\n\ndata: [DONE]\n\n`]) };
    }
    return {
        ok: true, status: 200,
        arrayBuffer: async () => Buffer.from(JSON.stringify({ choices: [{ index: 0, message, finish_reason }] }))
    };
}

for (const stream of [true, false]) {
    for (const recovered of [true, false]) {
        test(`VCP retries an all-rejected native batch only once (stream=${stream}, recovered=${recovered})`, async () => {
            const prefix = [
                { role: 'user', content: 'Write the handoff.' },
                { role: 'assistant', content: null, tool_calls: [{
                    ...invalid, id: 'previous', function: { name: 'vcptools', arguments: '{"tool_name":"Read"}' }
                }] },
                { role: 'tool', tool_call_id: 'previous', content: 'Previous result.' }
            ];
            const sent = [];
            const executed = [];
            const res = {
                output: '', writableEnded: false, destroyed: false,
                write(chunk, callback) { this.output += chunk; callback?.(); },
                end() { this.writableEnded = true; },
                send(chunk) { this.output += chunk.toString(); this.end(); }
            };
            const Handler = stream ? StreamHandler : NonStreamHandler;
            const handler = new Handler({
                ownsNativeVcpTools: true,
                maxProtocolCorrectionRetries: 1,
                originalBody: { model: 'test', messages: prefix, stream },
                abortController: new AbortController(),
                pluginManager: { messagePreprocessors: new Map() },
                ToolCallParser: {
                    parse: () => [],
                    separate: calls => ({ normal: calls, archery: [] })
                },
                toolExecutor: {
                    executeAll: async calls => calls.map(call => {
                        executed.push([call.name, call.args.command]);
                        return { success: true, content: [{ type: 'text', text: 'Saved.' }] };
                    })
                },
                fetchWithRetry: async (_url, request) => {
                    sent.push(JSON.parse(request.body));
                    if (!recovered) return upstream(stream, null, [invalid]);
                    if (sent.length === 1) return upstream(stream, null, [corrected]);
                    return upstream(stream, 'Handoff saved.');
                }
            });
            const result = await handler.handle({}, res, upstream(stream, null, [invalid]));
            assert.equal(result.completed, recovered);
            assert.equal(sent.length, recovered ? 2 : 1);
            assert.deepEqual(sent[0].messages.slice(0, prefix.length), prefix);
            assert.equal(sent[0].messages.at(-1).role, 'user');
            assert.match(sent[0].messages.at(-1).content, /invalid_target.*tool_name/);
            assert.doesNotMatch(JSON.stringify(sent[0]), /README\.md/);
            if (recovered) {
                assert.deepEqual(executed, [['aio-file-operator', 'write_file']]);
                assert.deepEqual(sent[1].messages.slice(0, -2), sent[0].messages);
                assert.equal(sent[1].messages.at(-1).tool_call_id, 'corrected');
                assert.match(res.output, /Handoff saved/);
                assert.doesNotMatch(res.output, /vcp_incomplete|invalid_target/);
            } else {
                assert.deepEqual(executed, []);
                assert.match(res.output, /"vcp_incomplete":true/);
            }
            if (stream) assert.equal((res.output.match(/data: \[DONE\]/g) || []).length, 1);
        });
    }
}
