const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const SemanticModelRouter = require('../modules/semanticModelRouter.js');

function makeRouter(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smr-vision-'));
  const p = path.join(dir, 'router.json');
  fs.writeFileSync(p, JSON.stringify(config));
  return new SemanticModelRouter({ configPath: p });
}

const CONFIG = {
  enabled: true,
  autoModelName: 'VCPModelAuto',
  defaultPreset: 'default',
  matchThreshold: 0.18,
  contextWeights: [0.7, 0.3],
  presets: {
    default: {
      displayName: 'VCPModelAuto',
      defaultModel: 'eac/text-only/default',
      fallbackModels: ['eac/text-only/a', 'eac/text-only/b'],
      matchThreshold: 0.18,
      contextWeights: [0.7, 0.3],
      routes: [
        { name: 'quick_chat', model: 'eac/text-only/chat', description: '闲聊', failoverPool: true, enabled: true },
        { name: 'vision', model: 'eac/modelscope/Qwen/Qwen3.8-Flash-Next', description: '看图', failoverPool: true, enabled: true }
      ]
    }
  }
};

test('带图请求走 vision 白名单，不落到纯文本 defaultModel', async () => {
  const r = makeRouter(CONFIG);
  const plan = await r.resolveRoute({
    requestedModel: 'VCPModelAuto',
    messages: [{ role: 'user', content: [
      { type: 'text', text: '这张图里画的是什么' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    ] }],
    pluginManager: null
  });
  assert.equal(plan.reason, 'vision_message');
  assert.equal(plan.selectedModel, 'eac/modelscope/Qwen/Qwen3.8-Flash-Next');
  assert.ok(plan.candidates.every(m => m.startsWith('eac/modelscope/') || m.startsWith('eac/officeace/') || m.startsWith('eac/trae/') || m.startsWith('eac/codearts/') || m.startsWith('eac/cline/')));
  assert.ok(!plan.candidates.includes('eac/text-only/default'));
});

test('Anthropic 风格 image part 也触发视觉分支', async () => {
  const r = makeRouter(CONFIG);
  const plan = await r.resolveRoute({
    requestedModel: 'VCPModelAuto',
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
    ] }],
    pluginManager: null
  });
  assert.equal(plan.reason, 'vision_message');
});

test('纯文本请求不触发视觉分支', async () => {
  const r = makeRouter(CONFIG);
  const plan = await r.resolveRoute({
    requestedModel: 'VCPModelAuto',
    messages: [{ role: 'user', content: '你好，今天过得怎么样' }],
    pluginManager: null
  });
  assert.notEqual(plan.reason, 'vision_message');
});

test('没有图片时字符串 content 正常处理', async () => {
  const r = makeRouter(CONFIG);
  const plan = await r.resolveRoute({
    requestedModel: 'VCPModelAuto',
    messages: [{ role: 'user', content: [{ type: 'text', text: '介绍一下量子纠缠' }] }],
    pluginManager: null
  });
  assert.notEqual(plan.reason, 'vision_message');
});
