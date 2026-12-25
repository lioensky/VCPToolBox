const test = require('node:test');
const assert = require('node:assert/strict');

const sarPromptManager = require('../modules/sarPromptManager.js');
const messageProcessor = require('../modules/messageProcessor.js');

function withPrompts(prompts, callback) {
  const previousPrompts = sarPromptManager.prompts;
  sarPromptManager.prompts = prompts;

  return Promise.resolve()
    .then(callback)
    .finally(() => {
      sarPromptManager.prompts = previousPrompts;
    });
}

test('isModelMatch supports exact and includes matching', () => {
  assert.equal(sarPromptManager.isModelMatch(['gpt-5.6'], 'gpt-5.6', 'exact'), true);
  assert.equal(sarPromptManager.isModelMatch(['gpt-5.6'], 'gpt-5.6-mini', 'exact'), false);
  assert.equal(sarPromptManager.isModelMatch(['gpt'], 'gpt-5.6', 'includes'), true);
  assert.equal(sarPromptManager.isModelMatch(['gpt'], 'claude-4', 'includes'), false);
});

test('isModelMatch supports exact and includes exclusion', () => {
  assert.equal(sarPromptManager.isModelMatch(['gpt-5.6'], 'gpt-5.6', 'exactExclude'), false);
  assert.equal(sarPromptManager.isModelMatch(['gpt-5.6'], 'gpt-5.6-mini', 'exactExclude'), true);
  assert.equal(sarPromptManager.isModelMatch(['gpt'], 'gpt-5.6', 'includesExclude'), false);
  assert.equal(sarPromptManager.isModelMatch(['gpt'], 'claude-4', 'includesExclude'), true);
});

test('isModelMatch preserves normalization and rejects empty model lists', () => {
  assert.equal(
    sarPromptManager.isModelMatch(['  GPT-5.6  '].map(model => model.trim().toLowerCase()), 'gpt-5.6', 'exact'),
    true
  );
  assert.equal(sarPromptManager.isModelMatch([], 'gpt-5.6', 'exactExclude'), false);
  assert.equal(
    sarPromptManager.isModelMatch(['', '  '].map(model => model.trim().toLowerCase()), 'gpt-5.6', 'includesExclude'),
    false
  );
});

test('getSarPrompt defaults missing matchMode to exact and preserves group order', async () => {
  await withPrompts([
    { promptKey: 'SarPrompt1', models: ['GPT-5.6'], content: 'first' },
    { promptKey: 'SarPrompt2', models: ['GPT'], content: 'second', matchMode: 'includes' }
  ], () => {
    assert.equal(sarPromptManager.getSarPrompt('GPT-5.6').promptKey, 'SarPrompt1');
    assert.equal(sarPromptManager.getSarPrompt('GPT-5.6-mini').promptKey, 'SarPrompt2');
    assert.equal(sarPromptManager.getSarPrompt('Claude-4'), null);
  });
});

test('getSarPrompt does not activate an empty exclusion group', async () => {
  await withPrompts([
    { promptKey: 'SarPrompt1', models: [], content: 'excluded all', matchMode: 'includesExclude' }
  ], () => {
    assert.equal(sarPromptManager.getSarPrompt('Claude-4'), null);
  });
});

test('SarPrompt placeholders use the same exclusion semantics', async () => {
  await withPrompts([
    { promptKey: 'SarPrompt1', models: ['GPT'], content: 'not for GPT', matchMode: 'includesExclude' },
    { promptKey: 'SarPrompt2', models: ['Claude-4'], content: 'for Claude', matchMode: 'exact' }
  ], async () => {
    const context = {
      pluginManager: {
        plugins: new Map(),
        getAllPlaceholderValues() {
          return new Map();
        },
        getIndividualPluginDescriptions() {
          return new Map();
        },
        getResolvedPluginConfigValue() {
          return undefined;
        }
      },
      cachedEmojiLists: new Map(),
      DEBUG_MODE: false
    };

    const singleExcluded = await messageProcessor.replaceOtherVariables(
      '{{SarPrompt1}}',
      'GPT-5.6',
      'system',
      context
    );
    const singleIncluded = await messageProcessor.replaceOtherVariables(
      '{{SarPrompt1}}',
      'Claude-4',
      'system',
      context
    );
    const allIncluded = await messageProcessor.replaceOtherVariables(
      '{{SarPromptAll}}',
      'Claude-4',
      'system',
      context
    );
    const allExcluded = await messageProcessor.replaceOtherVariables(
      '{{SarPromptAll}}',
      'GPT-5.6',
      'system',
      context
    );

    assert.equal(singleExcluded, '');
    assert.equal(singleIncluded, 'not for GPT');
    assert.equal(allIncluded, 'not for GPT\nfor Claude');
    assert.equal(allExcluded, '');
  });
});

// 用内存内容代替 sarprompt.json，不读写真实文件。
function mockPromptFile(t, initial) {
  const fs = require('node:fs').promises;
  const file = { content: initial, writes: [], copies: [] };
  const isPromptFile = target => /sarprompt\.json$/.test(String(target));
  const realRead = fs.readFile;
  t.mock.method(fs, 'readFile', async (target, ...rest) => isPromptFile(target) ? file.content : realRead(target, ...rest));
  t.mock.method(fs, 'writeFile', async (target, text) => { file.content = text; file.writes.push(text); });
  t.mock.method(fs, 'copyFile', async (from, to) => { file.copies.push([file.content, String(to)]); });
  t.mock.method(console, 'error', () => {});
  t.after(() => { sarPromptManager.prompts = []; sarPromptManager.loadFailed = false; });
  return file;
}

test('an unreadable sarprompt.json keeps the last valid prompts until the file is valid again', async t => {
  const valid = [{ promptKey: 'SarPrompt1', models: ['demo'], content: '示例' }];
  const file = mockPromptFile(t, JSON.stringify(valid));
  await sarPromptManager.loadPrompts();
  for (const broken of ['', '[{ "promptKey": ', '{"a":1}']) {
    file.content = broken;
    await sarPromptManager.loadPrompts();
    assert.equal(sarPromptManager.getSarPrompt('demo')?.content, '示例');
  }
  file.content = '[]';
  await sarPromptManager.loadPrompts();
  assert.deepEqual(sarPromptManager.getAllPrompts(), []);
});

test('saving over an unreadable sarprompt.json keeps a copy of it first', async t => {
  const file = mockPromptFile(t, '[{ "promptKey": ');
  await sarPromptManager.loadPrompts();
  await sarPromptManager.updateAllPrompts([{ promptKey: 'SarPrompt1', models: ['demo'], content: '新内容' }]);
  assert.equal(file.copies.length, 1);
  assert.equal(file.copies[0][0], '[{ "promptKey": ');
  assert.match(file.copies[0][1], /sarprompt\.json\.bak$/);
  await sarPromptManager.updateAllPrompts([]);
  assert.equal(file.copies.length, 1);
});
