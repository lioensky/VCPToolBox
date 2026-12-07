'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const FILE = path.resolve(__dirname, '../../ToolConfigs/context_dialogue_presets.json');
function validate(value) {
  const invalid = () => {
    throw Object.assign(new Error('预设结构、启用项、整体深度或消息字段无效'), { code: 'INVALID_PRESET' });
  };
  if (!Array.isArray(value?.presets)) invalid();
  const ids = new Set();
  const presets = value.presets.map((p) => {
    if (
      !p ||
      typeof p.id !== 'string' ||
      !p.id.trim() ||
      ids.has(p.id) ||
      typeof p.name !== 'string' ||
      !p.name.trim() ||
      !Number.isSafeInteger(p.depth) ||
      p.depth < 1 ||
      !Array.isArray(p.messages)
    )
      invalid();
    ids.add(p.id);
    if (p.customRole !== undefined && typeof p.customRole !== 'string') invalid();
    const customRole = p.customRole?.trim();
    if (customRole && /[\r\n]/.test(customRole)) invalid();
    return {
      id: p.id,
      name: p.name,
      depth: p.depth,
      ...(customRole ? { customRole } : {}),
      messages: p.messages.map((m) => {
        if (
          !m ||
          !['assistant', 'user', 'custom'].includes(m.role) ||
          typeof m.content !== 'string' ||
          typeof m.enabled !== 'boolean'
        )
          invalid();
        if (m.enabled && m.role === 'custom' && !customRole) {
          throw Object.assign(new Error(`预设「${p.name}」启用了自定义消息，请填写自定义角色值。`), { code: 'INVALID_PRESET' });
        }
        return { role: m.role, content: m.content, enabled: m.enabled };
      }),
    };
  });
  if (value.activeId !== null && !ids.has(value.activeId)) invalid();
  return { activeId: value.activeId, presets };
}
// In-flight requests keep their selected object when a successful save swaps the configuration.
function createPresetStore(file = FILE) {
  let current = { activeId: null, presets: [] };
  async function readConfig() {
    try {
      return validate(JSON.parse(await fs.readFile(file, 'utf8')));
    } catch (e) {
      if (e.code === 'ENOENT') return { activeId: null, presets: [] };
      throw e;
    }
  }
  async function saveConfig(value) {
    const config = validate(value),
      tmp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(tmp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
      await fs.rename(tmp, file);
      current = config;
    } finally {
      await fs.rm(tmp, { force: true });
    }
    return config;
  }
  async function initialize() {
    const before = current,
      loaded = await readConfig();
    if (before === current) current = loaded;
  }
  const getActivePreset = () => current.presets.find((p) => p.id === current.activeId);
  return { initialize, getActivePreset, readConfig, saveConfig };
}
module.exports = { ...createPresetStore(), createPresetStore };
