'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withNativeToolDebug, resolveNativeVcpTools } = require('../modules/nativeToolDebug');
const { projectToolBatchForUpstream } = require('../modules/toolResultBatch');

test('FC debug is disabled unless explicitly enabled', () => {
    const body = { model: 'test', messages: [] };
    for (const value of ['', 'false', '0']) {
        assert.equal(withNativeToolDebug(body, value), body);
    }
});

test('FC debug preserves explicit modern and legacy tool settings', () => {
    for (const settings of [
        { tools: [] }, { tools: [{ type: 'function' }] },
        { tool_choice: 'none' }, { tool_choice: 'auto' },
        { functions: [] }, { function_call: 'none' }
    ]) {
        const body = { model: 'test', ...settings };
        assert.equal(withNativeToolDebug(body, 'true'), body);
    }
});

for (const stream of [false, true]) {
    test(`FC debug injects an open vcptools schema on Chat egress; stream=${stream}`, () => {
        const body = { model: 'test', messages: [], stream };
        const debug = withNativeToolDebug(body, 'true');
        const outbound = projectToolBatchForUpstream(debug);
        assert.equal(outbound.tool_choice, 'auto');
        assert.equal(outbound.tools.length, 1);
        assert.equal(outbound.tools[0].type, 'function');
        const fn = outbound.tools[0].function;
        assert.equal(fn.name, 'vcptools');
        assert.equal(fn.strict, false);
        assert.deepEqual(fn.parameters, { type: 'object', additionalProperties: true });
        assert.equal(outbound.stream, stream);
        assert.equal(withNativeToolDebug(debug, 'true'), debug);
        assert.deepEqual(body, { model: 'test', messages: [], stream });
    });
}

const hostedExtension = { hostedNativeFc: 'vcptools-v1' };

test('only a valid explicitly hosted declaration is owned with debug disabled', () => {
    const textBody = { model: 'test', messages: [] };
    const body = withNativeToolDebug(textBody, 'true');
    assert.deepEqual(resolveNativeVcpTools(body, hostedExtension, false, 'false'), {
        body, owned: true, explicitlyHosted: true,
    });
    for (const candidate of [textBody, body]) {
        assert.deepEqual(resolveNativeVcpTools(candidate, {}, false, 'false'), {
            body: candidate, owned: false, explicitlyHosted: false,
        });
    }
    for (const candidate of [
        textBody, { ...body, tool_choice: 'none' }, { ...body, tools: [] },
        { ...body, tools: [...body.tools, ...body.tools] }, { ...body, functions: [] },
        { ...body, tools: [{ type: 'function', function: { name: 'vcptools' } }] },
    ]) {
        assert.deepEqual(resolveNativeVcpTools(candidate, hostedExtension, false, 'true'), {
            body: candidate, owned: false, explicitlyHosted: false,
        });
    }
});

test('tool prohibition strips only the recognized hosted declaration, without mutating caller input', () => {
    const textBody = { model: 'test', messages: [] };
    const body = { ...withNativeToolDebug(textBody, 'true'), parallel_tool_calls: true };
    assert.deepEqual(resolveNativeVcpTools(body, hostedExtension, true, 'true'), {
        body: textBody, owned: false, explicitlyHosted: false,
    });
    assert.equal(body.tools.length, 1);
    assert.equal(resolveNativeVcpTools(body, {}, true, 'true').body, body);
});