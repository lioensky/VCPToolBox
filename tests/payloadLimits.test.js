'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { assertToolArgsWithinLimit } = require('../modules/payloadLimits');

test('shared payload limit defaults to 300 MiB and accepts a positive integer override', () => {
  const source = readFileSync(require.resolve('../modules/payloadLimits'), 'utf8');
  for (const [configured, expected] of [
    [undefined, 300], ['0', 300], ['-1', 300], ['0.5', 300], ['invalid', 300], ['12', 12]
  ]) {
    const module = { exports: {} };
    vm.runInNewContext(source, { module, process: { env: { VCP_PAYLOAD_LIMIT_MB: configured } } });
    assert.equal(module.exports.PAYLOAD_LIMIT_BYTES, expected * 1024 * 1024);
  }
});

test('tool argument limit counts compact JSON in UTF-8, including keys, escapes and emoji', () => {
  const shared = { '键': '中\n"\\' };
  for (const args of [
    {},
    { shared, list: [shared, undefined, null, true, NaN, 17], ignored: undefined },
    { url: 'file:///large.bin', timestamp: new Date(0) },
    { text: 'a'.repeat(8191) + '😀' + '\ud800' + '\ud800' + '\udc00' },
    { text: 'a'.repeat(8191) + '\ud800' + 'x' + '😀' }
  ]) {
    const bytes = Buffer.byteLength(JSON.stringify(args));
    assert.doesNotThrow(() => assertToolArgsWithinLimit(args, bytes));
    assert.throws(() => assertToolArgsWithinLimit(args, bytes - 1), { code: 'TOOL_ARGS_TOO_LARGE' });
  }
});

test('overlimit errors do not echo tool argument content', () => {
  assert.throws(
    () => assertToolArgsWithinLimit({ secret: 'should-not-appear'.repeat(10000) }, 32),
    { code: 'TOOL_ARGS_TOO_LARGE', message: 'Tool arguments exceed the 32-byte payload limit.' }
  );
});