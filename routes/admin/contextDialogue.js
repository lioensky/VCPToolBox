const express = require('express');
const { readConfig, saveConfig } = require('../../Plugin/ContextPresetInjector/store');

module.exports = ({ pluginManager }) => {
  const router = express.Router();
  const result = (config) => ({
    config,
    pluginEnabled: Boolean(pluginManager?.messagePreprocessors?.has('ContextPresetInjector')),
  });
  router.get('/context-dialogue', async (_req, res) => {
    try {
      res.json(result(await readConfig()));
    } catch {
      res.status(500).json({ error: '读取对话预设失败，请检查配置文件。' });
    }
  });
  router.put('/context-dialogue', async (req, res) => {
    try {
      res.json(result(await saveConfig(req.body)));
    } catch (e) {
      const bad = e.code === 'INVALID_PRESET';
      res.status(bad ? 400 : 500).json({ error: bad ? e.message : '保存对话预设失败。' });
    }
  });
  return router;
};
