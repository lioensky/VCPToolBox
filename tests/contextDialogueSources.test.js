'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createDialogueRequest, sealOrigins } = require('../modules/contextDialogue');
const injector = require('../Plugin/ContextPresetInjector/ContextPresetInjector');
const processor = require('../modules/messageProcessor');
const sar = require('../modules/sarPromptManager');
const tvs = require('../modules/tvsManager');
const token = '{{VCPContextPreset}}';
const rows = [
  { role: 'assistant', content: 'one' },
  { role: 'user', content: 'two' },
];
const rule = (type, target, content, extra = {}) => ({
  type,
  target,
  position: 'before',
  enabled: true,
  name: 'switch',
  content,
  ...extra,
});

// Use the installed processor with an in-memory preset directory. No real presets, time logs or API calls.
async function tavern(rules, pluginManager) {
  const filename = require.resolve('../Plugin/VCPTavern/VCPTavern');
  const localRequire = createRequire(filename);
  const fakeFs = {
    mkdir: async () => {},
    readdir: async () => ['demo.json'],
    readFile: async (file) =>
      file.endsWith('demo.json') ? JSON.stringify({ rules, placeholderAllowlist: ['VCPFake'] }) : '{}',
  };
  const sandbox = {
    module: { exports: {} },
    __dirname: path.dirname(filename),
    process: { env: {} },
    console,
    Map, // the stub plugin manager and Tavern must share the Map constructor
    require: (key) => (key === 'fs' ? { promises: fakeFs } : localRequire(key)),
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
  await sandbox.module.exports.initialize({}, { pluginManager });
  return sandbox.module.exports;
}
async function simulate(
  t,
  {
    rules = [],
    system = '{{VCPTavern::demo}} base',
    user = 'real',
    groups = [],
    fileText = '',
    model = 'target',
    noUser = false,
  },
) {
  t.mock.method(sar, 'getAllPrompts', () => groups);
  t.mock.method(tvs, 'getContent', async () => fileText);
  const pluginManager = {
    getAllPlaceholderValues: () => new Map([['VCPFake', token]]),
    getIndividualPluginDescriptions: () => new Map(),
    getResolvedPluginConfigValue: () => undefined,
  };
  const input = [{ role: 'system', content: system }, ...(noUser ? [] : [{ role: 'user', content: user }])];
  const state = createDialogueRequest(input, {
    depth: 1,
    messages: rows.map((row) => ({ ...row, enabled: true })),
  });
  const ctx = { dialoguePreset: state, pluginManager, deferStaticPluginPlaceholders: true };
  const plugin = await tavern(rules, pluginManager);
  const derived = await plugin.processMessages(input, ctx),
    working = structuredClone(derived);
  for (const m of working)
    if (typeof m.content === 'string')
      m.content = await processor.replaceAgentVariables(m.content, model, m.role, ctx);
  state.trackInputs(derived, working);
  injector.processMessages(working, ctx);
  sealOrigins(working);
  return {
    active: state.requested,
    messages: JSON.parse(JSON.stringify(state.project({ messages: working }).messages)),
  };
}
for (const [title, r] of [
  ['embed system', rule('embed', 'system', { content: token })],
  ['relative', rule('relative', 'system', { role: 'user', content: token })],
  ['all users', rule('relative', 'all_user', token)],
  ['depth', rule('depth', null, token, { depth: 1 })],
]) {
  test(`Tavern ${title}: marker-only rule triggers a single block without a blank message`, async (t) => {
    const { active, messages } = await simulate(t, { rules: [r] });
    assert.equal(active, true);
    assert.deepEqual(messages, [
      { role: 'system', content: 'base' },
      ...rows,
      { role: 'user', content: 'real' },
    ]);
  });
}
for (const [title, opts] of [
  ['disabled', { rules: [rule('embed', 'system', token, { enabled: false })] }],
  [
    'blacklisted',
    { system: '{{VCPTavern::demo::blacklist:switch}} base', rules: [rule('embed', 'system', token)] },
  ],
  [
    'no target',
    { noUser: true, rules: [rule('relative', 'last_user', token), rule('embed', 'last_user', token)] },
  ],
  ['ordinary user', { user: token }],
  [
    'model mismatch',
    {
      system: '{{SarPrompt1}} {{SarPromptAll}}',
      groups: [{ promptKey: 'SarPrompt1', models: ['other'], content: token }],
    },
  ],
]) {
  test(`${title}: does not activate`, async (t) => assert.equal((await simulate(t, opts)).active, false));
}
for (const placeholder of ['{{SarPrompt1}}', '{{SarPromptAll}}'])
  for (const file of [false, true]) {
    test(`matched ${placeholder} (${file ? 'file' : 'inline'}) consumes the literal marker`, async (t) => {
      const text = 'head ' + token + ' tail';
      const { active, messages } = await simulate(t, {
        system: placeholder,
        groups: [{ promptKey: 'SarPrompt1', models: ['target'], content: file ? 'example.txt' : text }],
        fileText: text,
      });
      assert.equal(active, true);
      assert.deepEqual(messages, [
        { role: 'system', content: 'head  tail' },
        ...rows,
        { role: 'user', content: 'real' },
      ]);
    });
  }
test('Tavern + selected SAR and repeated markers do not duplicate dialogue', async (t) => {
  const { messages } = await simulate(t, {
    rules: [rule('embed', 'system', token + ' {{SarPromptAll}}')],
    groups: [{ promptKey: 'SarPrompt1', models: ['target'], content: 'sar ' + token + token }],
  });
  assert.deepEqual(messages.slice(1), [...rows, { role: 'user', content: 'real' }]);
  assert.ok(messages[0].content.includes('sar'));
  assert.ok(!messages[0].content.includes(token));
});

test('static replacement inside a Tavern rule is data, not an activation source', async (t) => {
  const { active, messages } = await simulate(t, {
    rules: [rule('embed', 'system', '[系统提示:]{{VCPFake}}')],
  });
  assert.equal(active, false);
  assert.ok(messages[0].content.includes(token));
});
test('multimodal relative rule keeps attachments and removes only the literal token', async (t) => {
  const image = { type: 'image_url', image_url: { url: 'https://example.invalid/image' } };
  const { active, messages } = await simulate(t, {
    rules: [
      rule('relative', 'system', {
        role: 'user',
        content: [{ type: 'text', text: 'prefix ' + token }, image],
      }),
    ],
  });
  assert.equal(active, true);
  assert.deepEqual(messages[0], { role: 'user', content: [{ type: 'text', text: 'prefix ' }, image] });
  assert.deepEqual(messages.slice(-3), [...rows, { role: 'user', content: 'real' }]);
});
test('a configured but unreferenced SAR group is inert', async (t) => {
  const { active } = await simulate(t, {
    groups: [{ promptKey: 'SarPrompt1', models: ['target'], content: token }],
  });
  assert.equal(active, false);
});

test('time rendering does not create an empty Tavern message after consuming a switch', async (t) => {
  const { active, messages } = await simulate(t, {
    rules: [rule('relative', 'system', token + '{{LastChatTime}}')],
  });
  assert.equal(active, true);
  assert.deepEqual(messages, [
    { role: 'system', content: 'base' },
    ...rows,
    { role: 'user', content: 'real' },
  ]);
});
test('a SAR file can start with a human-readable variable-file label', async (t) => {
  const { active, messages } = await simulate(t, {
    system: '{{SarPrompt1}}',
    groups: [{ promptKey: 'SarPrompt1', models: ['target'], content: 'example.txt' }],
    fileText: '[变量文件说明] ' + token,
  });
  assert.equal(active, true);
  assert.equal(messages[0].content, '[变量文件说明] ');
});
test('marker-only SAR preserves its existing system envelope and adds only preset rows', async (t) => {
  const { active, messages } = await simulate(t, {
    system: '{{SarPrompt1}}',
    groups: [{ promptKey: 'SarPrompt1', models: ['target'], content: token }],
  });
  assert.equal(active, true);
  assert.deepEqual(messages, [{ role: 'system', content: '' }, ...rows, { role: 'user', content: 'real' }]);
});
