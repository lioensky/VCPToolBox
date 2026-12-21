'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { rankMemory, tokenBudget } = require('../modules/jevRerankBudget');
const { _rerankDocumentsWithJev } = require('../Plugin/RAGDiaryPlugin/RerankService');

test('model defaults and explicit budgets', () => {
    for (const raw of ['', ' ', '0', '-1', 'abc']) {
        assert.equal(tokenBudget(true, raw), 48000);
        assert.equal(tokenBudget(false, raw), 256000);
    }
    assert.equal(tokenBudget(true, ' 70000 '), 70000);
    assert.equal(tokenBudget(false, '999999'), 256000);
});

test('oversized choice becomes all-noul; merge before RRF, fail closed on missing answers', async t => {
    const key = 'JevRerankMaxTokensPerBatch';
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = '520';
    const docs = [1,2,3,4,5].map(n => ({ text: ' hello'.repeat(310), retrieval_rank:n }));
    const seen = [];
    const host = { rerankConfig: { jevPrompt:'rank', maxConcurrentRequests:2 }, jevClient: {
        getStatus: () => ({model:'google/gemini-decision-2'}), isConfigured: () => true,
        async decide(state, questions) {
            assert.equal(state.rubric, 'rank');
            const ids = Object.keys(questions);
            assert.equal(ids.length, 1);
            const id = ids[0];
            assert.equal(questions[id].type, 'noul');
            seen.push(id);
            return { answers: { [id]: { type:'noul', noul:Number(id.slice(4))/5 } } };
        }
    }};
    const top = await _rerankDocumentsWithJev(host, 'q', docs, 2, {alpha:1});
    assert.deepEqual(seen.sort(), ['doc_000','doc_001','doc_002','doc_003','doc_004']);
    assert.deepEqual(top.map(d => d.retrieval_rank), [5,4]);
    host.jevClient.decide = async () => ({answers:{}});
    assert.deepEqual(await _rerankDocumentsWithJev(host,'q',docs,2), docs.slice(0,2));
    process.env[key] = '1';
    await assert.rejects(rankMemory(host.jevClient, {query:'q'}, 'rank', {a:'x',b:'y'}), /JEV_CONTEXT_TOO_LARGE/);
});
