'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildAgentAliases } = require('../core/agent-aliases');

function writeConfig(dir, agents) {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ agents }, null, 2), 'utf8');
  return file;
}

test('agent aliases derive current display names from AgentAssistant prompt groups', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aliases-'));
  try {
    const config = writeConfig(dir, [
      { baseName: '爱弥斯（Aemeath）', chineseName: '爱弥斯（Aemeath）', systemPrompt: '{{爱弥斯}}' },
      { baseName: 'Aemeath', chineseName: 'Aemeath', systemPrompt: '{{爱弥斯}}' },
      { baseName: '鱼娘', chineseName: '鱼娘', systemPrompt: '{{鱼娘}}' },
      { baseName: 'DeepSeekOfficial', chineseName: 'DeepSeekOfficial', systemPrompt: '{{鱼娘}}' },
      { baseName: 'Hornet', chineseName: 'Hornet', systemPrompt: '{{Hornet}}' },
      { baseName: '诺娃（Nova）', chineseName: '诺娃（Nova）', systemPrompt: '{{诺娃}}' },
      { baseName: 'NovaV2', chineseName: 'NovaV2', systemPrompt: '{{诺娃}}' },
      { baseName: '可可（Coco）', chineseName: '可可（Coco）', systemPrompt: '{{可可}}' },
      { baseName: 'ThemeMaidCoco', chineseName: 'ThemeMaidCoco', systemPrompt: '{{可可}}' }
    ]);
    const ids = ['Aemeath', 'DeepSeekOfficial', 'Hornet', 'NovaV2', 'ThemeMaidCoco'];
    const map = buildAgentAliases(ids, config);

    assert.ok(map.DeepSeekOfficial.includes('鱼娘'));
    assert.ok(map.DeepSeekOfficial.includes('DeepSeekOfficial'));
    assert.ok(map.Aemeath.includes('爱弥斯（Aemeath）'));
    assert.ok(map.NovaV2.includes('诺娃（Nova）'));
    assert.ok(map.ThemeMaidCoco.includes('可可（Coco）'));
    assert.ok(map.Hornet.includes('Hornet'));
    assert.deepEqual(map.Hornet, ['Hornet']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('new agents are aliased automatically when they follow the existing alias-entry convention', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aliases-new-'));
  try {
    const config = writeConfig(dir, [
      { baseName: '新助手', chineseName: '新助手', systemPrompt: '{{新助手}}' },
      { baseName: 'NewHelper', chineseName: 'NewHelper', systemPrompt: '{{新助手}}' }
    ]);
    const map = buildAgentAliases(['NewHelper'], config);
    assert.ok(map.NewHelper.includes('新助手'));
    assert.ok(map.NewHelper.includes('NewHelper'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parenthetical Latin name is aliased directly even without a separate alias entry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aliases-paren-'));
  try {
    const config = writeConfig(dir, [
      { baseName: '小帮工（Helper99）', chineseName: '小帮工（Helper99）', systemPrompt: '{{小帮工}}' }
    ]);
    const map = buildAgentAliases(['Helper99'], config);
    assert.ok(map.Helper99.includes('小帮工（Helper99）'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unrelated display names are not guessed and missing config stays safe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-aliases-unrelated-'));
  try {
    const config = writeConfig(dir, [
      { baseName: '小助手', chineseName: '小助手', systemPrompt: '{{小助手}}' }
    ]);
    const map = buildAgentAliases(['Helper01'], config);
    assert.deepEqual(map.Helper01, ['Helper01']);

    const missing = buildAgentAliases(['Aemeath'], path.join(dir, 'missing.json'));
    assert.deepEqual(missing.Aemeath, ['Aemeath']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
