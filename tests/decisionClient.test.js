'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { JevClient } = require('../modules/jevClient');

const questions = {
    ok: { type: 'noul', instructions: 'Is it okay?' },
    best: { type: 'choice', instructions: 'Pick one', criteria: { a: 'A', b: 'B' } },
    quality: { type: 'score', instructions: 'Rate quality', criteria: ['low', 'high'] }
};

test('Decision sends input, while Jev on the same URL still sends state', async t => {
    const url = 'https://example.test/custom/decisions?fixture=1';
    const state = { text: 'hello' };
    const data = { answers: {
        ok: { type: 'noul', noul: 0.8 },
        best: { type: 'choice', choice: 'b', probabilities: { a: 0.2, b: 0.8 } },
        quality: { type: 'score', score: 1.8 }
    } };
    const post = t.mock.method(axios, 'post', async () => ({ data }));
    const client = new JevClient({ url, apiKey: 'fixture', provider: 'openrouter', maxRetries: 0 });
    t.after(() => client.destroy());
    assert.strictEqual(await client.decide(state, questions, { model: '~typesafe/jev-latest' }), data);
    assert.strictEqual(await client.decide(state, questions, { model: 'gemini-decision-2' }), data);
    const longText = ' hello'.repeat(33000);
    await client.decide(longText, questions, { model: 'google/gemini-decision-1' });
    const [[jevUrl, jevBody], [decisionUrl, decisionBody, request], [, longBody]] =
        post.mock.calls.map(call => call.arguments);
    assert.equal(jevUrl, url);
    assert.equal(decisionUrl, url);
    assert.deepEqual(jevBody, { model: '~typesafe/jev-latest', state, questions });
    assert.deepEqual(decisionBody, { model: 'gemini-decision-2', input: JSON.stringify(state), questions });
    assert.equal(longBody.input, longText);
    assert.deepEqual(request.headers, { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' });
});

test('Decision does not fall back to a Jev default URL', async () => {
    const client = new JevClient({ model: 'gemini-decision-2', url: '', apiKey: 'fixture' });
    assert.equal(client.isConfigured(), false);
    await assert.rejects(client.decide('hello', questions), { code: 'JEV_NOT_CONFIGURED' });
});
