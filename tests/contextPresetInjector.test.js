'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  createDialogueRequest,
  checkpointMessages,
  sealOrigins,
  cloneDialogueMessages,
  setDialoguePreset,
} = require('../modules/contextDialogue');
const { createPresetStore } = require('../Plugin/ContextPresetInjector/store');
const { projectToolBatchForUpstream } = require('../modules/toolResultBatch');

const user = (content) => ({ role: 'user', content });
const assistant = (content) => ({ role: 'assistant', content });
const marker = '{{VCPContextPreset}}';
const config = (depth = 1) => ({
  activeId: 'p',
  presets: [
    {
      id: 'p',
      name: '演示',
      depth,
      messages: [
        { ...assistant('示例一'), enabled: true },
        { ...user('不发'), enabled: false },
        { ...assistant('示例二'), enabled: true },
        { ...user('示例三'), enabled: true },
      ],
    },
  ],
});
const block = [assistant('示例一'), assistant('示例二'), user('示例三')];
function setup(depth, input, derived = input) {
  const state = createDialogueRequest(input);
  assert.equal(state.consume(marker + marker), '');
  setDialoguePreset(state, config(depth).presets[0]);
  const working = structuredClone(derived);
  state.trackInputs(derived, working);
  sealOrigins(working);
  return { state, body: { model: 'test', messages: working } };
}
for (const depth of [1, 2, 99])
  test(`整块按来源定位：depth=${depth}，排除同文 Tavern、托盘、工具与纠错`, () => {
    const a = user('相同'),
      b = user([{ type: 'image_url', image_url: { url: 'https://example.invalid/x' } }]);
    const tray = user('[系统提示:]\n记忆'),
      fake = user('相同');
    const derived = [
      a,
      assistant('历史'),
      tray,
      b,
      fake,
      user('[系统纠错提示]'),
      { role: 'tool', content: 'ok' },
    ];
    const { state, body } = setup(depth, [a, b], derived);
    const output = state.project({ ...body, messages: cloneDialogueMessages(body.messages) });
    const at = depth === 1 ? 3 : 0;
    assert.deepEqual(JSON.parse(JSON.stringify(output.messages)), [
      ...derived.slice(0, at),
      ...block,
      ...derived.slice(at),
    ]);
    assert.deepEqual(checkpointMessages(output, JSON.parse(JSON.stringify(output)).messages), derived);
    assert.deepEqual(state.project(body).messages, output.messages);
    assert.equal(body.messages.length, derived.length);
  });
test('无托盘照常注入，无真实 user 不插；用户引用占位符不是系统控制', () => {
  const input = [user(marker)];
  const { state, body } = setup(1, input);
  assert.deepEqual(JSON.parse(JSON.stringify(state.project(body).messages)), [...block, ...input]);
  assert.deepEqual(state.project({ messages: [assistant('a')] }).messages, [assistant('a')]);
  const idle = createDialogueRequest();
  assert.deepEqual(idle.project({ messages: input }), projectToolBatchForUpstream({ messages: input }));
});
test('新请求读取已保存配置，旧请求冻结；无效保存不改文件', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-preset-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'presets.json');
  const { readConfig, saveConfig, getActivePreset } = createPresetStore(file);
  assert.deepEqual(await readConfig(), { activeId: null, presets: [] });
  await saveConfig(config());
  const input = [user('真人')];
  const old = createDialogueRequest(input, getActivePreset());
  old.consume(marker);
  const next = config(2);
  next.presets[0].messages[0].content = '新示例';
  await saveConfig(next);
  const invalid = config();
  invalid.presets[0].messages[0].role = 'system';
  await assert.rejects(saveConfig(invalid));
  assert.deepEqual(await readConfig(), next);
  const plugin = require('../Plugin/ContextPresetInjector/ContextPresetInjector');
  plugin.processMessages(input, { dialoguePreset: old }); // after saving B, use the A from request entry
  assert.equal(getActivePreset().depth, 2);
  const working = structuredClone(input);
  old.trackInputs(input, working);
  sealOrigins(working);
  assert.deepEqual(JSON.parse(JSON.stringify(old.project({ messages: working }).messages)), [
    ...block,
    ...input,
  ]);
});

// Keep the source identity before Tavern can rewrite the original user in place.
test('Tavern embedding cannot erase the original real-user anchor', () => {
  const input = [user('question')];
  const state = createDialogueRequest(input);
  state.consume(marker);
  setDialoguePreset(state, config().presets[0]);
  input[0].content = '[系统提示:]embedded question';
  const working = structuredClone(input);
  state.trackInputs(input, working);
  sealOrigins(working);
  assert.deepEqual(JSON.parse(JSON.stringify(state.project({ messages: working }).messages)), [
    ...block,
    ...input,
  ]);
});
test('RAG replay is data, including across text parts; invalid messages do not throw before the handler', () => {
  const { consumeSystemTemplates } = require('../modules/contextDialogue');
  const state = createDialogueRequest();
  const messages = [
    {
      role: 'system',
      content: [
        { type: 'text', text: '<!-- VCP_RAG_BLOCK_START {} -->' },
        { type: 'text', text: marker + '<!-- VCP_RAG_BLOCK_END -->' },
      ],
    },
  ];
  const original = structuredClone(messages);
  consumeSystemTemplates(messages, state);
  assert.equal(state.requested, false);
  assert.deepEqual(messages, original);
  assert.doesNotThrow(() => consumeSystemTemplates({}, state));
  messages[0].content[1].text += marker;
  consumeSystemTemplates(messages, state);
  assert.equal(state.requested, true);
  assert.deepEqual(messages, original);
});

test('Agent source can activate through the existing privileged resolver; ordinary user text cannot', async (t) => {
  const agent = require('../modules/agentManager');
  const processor = require('../modules/messageProcessor');
  t.mock.method(agent, 'isAgent', (key) => key === 'ExampleAgent');
  t.mock.method(agent, 'getAgentPrompt', async () => '模板' + marker);
  for (const [input, expected, requested] of [
    ['[系统邀请指令:]{{agent:ExampleAgent}}', '[系统邀请指令:]模板', true],
    [marker, marker, false],
  ]) {
    const dialoguePreset = createDialogueRequest();
    const result = await processor.replaceAgentVariables(input, 'demo', 'user', {
      dialoguePreset,
      deferStaticPluginPlaceholders: true,
      pluginManager: {
        getIndividualPluginDescriptions: () => new Map(),
        getResolvedPluginConfigValue: () => undefined,
      },
    });
    assert.equal(result, expected);
    assert.equal(dialoguePreset.requested, requested);
  }
});

test('custom role is preset-scoped, survives saving and restart, and never rewrites legacy rows', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-custom-role-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const file = path.join(dir,'presets.json'), store=createPresetStore(file);
  const data=config(), [p]=data.presets;
  const custom={role:'custom',content:'scene',enabled:true};
  const q={...p,id:'q',customRole:'旁白',messages:[custom]};
  data.presets.push(q);
  await store.saveConfig(data);
  assert.deepEqual(await store.readConfig(),data);
  assert.deepEqual(store.getActivePreset(),p);
  await store.saveConfig({...data,activeId:'q'});
  const fresh=createPresetStore(file); await fresh.initialize();
  assert.deepEqual(fresh.getActivePreset(),q);
  for(const value of ['', '  ', undefined, 7]) {
    await assert.rejects(fresh.saveConfig({...data,presets:[p,{...q,customRole:value}]}), {code:'INVALID_PRESET'});
  }
  assert.deepEqual(fresh.getActivePreset(),q);
  assert.deepEqual(await fresh.readConfig(),{...data,activeId:'q'});
  await fresh.saveConfig({...data,presets:[p,{...q,customRole:'',messages:[{...custom,enabled:false}]}]});
});
