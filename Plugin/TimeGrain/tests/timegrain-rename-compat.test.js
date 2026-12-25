'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const Database = require('better-sqlite3');
const { createTimeGrainPlugin, createAgentSoulPlugin } = require('../index');
const { openSoulDb, APP_ID, LEGACY_APP_ID, SCHEMA_VERSION } = require('../store/db');
const createTimeGrainRouter = require('../routes/admin');

test('TimeGrain 1.0.0 supports both new TimeGrain and legacy AgentSoul placeholders, env keys, routes, and DB APP_ID', async () => {
  assert.equal(createTimeGrainPlugin, createAgentSoulPlugin);
  assert.equal(APP_ID, 0x54473130);
  assert.equal(LEGACY_APP_ID, 0x41533830);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rename-compat-'));
  const agentDir = path.join(tmpDir, 'Agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, '慈珩.txt'), '测试人设\n{{TimeGrain::慈珩}}\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, '观澜.txt'), '测试人设\n{{AgentSoul::观澜}}\n', 'utf8');
  fs.writeFileSync(path.join(agentDir, '洛书.txt'), '测试人设\n', 'utf8');
  const configEnvPath = path.join(tmpDir, 'config.env');
  fs.writeFileSync(configEnvPath, 'AGENTSOUL_ENABLED_AGENTS=慈珩,观澜\nAGENTSOUL_CONTEXT_BUDGET=960\n', 'utf8');

  // Create a legacy DB stamped with AS80 (0x41533830) and verify TimeGrain opens it cleanly
  const dbPath = path.join(tmpDir, 'legacy.sqlite');
  const seed = new Database(dbPath);
  seed.pragma(`application_id = ${LEGACY_APP_ID}`);
  seed.pragma('user_version = 0');
  seed.close();

  const legacyOpened = openSoulDb(dbPath);
  assert.equal(legacyOpened.db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
  legacyOpened.setFact({ agentId: '慈珩', category: 'preference', key: '茶饮偏好', value: '喜欢桂花乌龙', now: Date.now() });
  legacyOpened.close();

  const plugin = createTimeGrainPlugin({
    dbPath,
    apiKey: 'test-key-tg',
    agentDir,
    configEnvPath,
    projectRoot: tmpDir
  });
  await plugin.initialize({
    AGENTSOUL_ENABLED_AGENTS: '慈珩,观澜',
    TIMEGRAIN_CONTEXT_BUDGET: '1050'
  });

  try {
    assert.equal(plugin.inspect().version, '1.0.0');
    assert.equal(plugin.inspect().config.budget, 1050);

    // 1. New {{TimeGrain::慈珩}} injects cleanly
    const outNew = await plugin.processMessages([
      { role: 'system', content: '人设\n{{TimeGrain::慈珩}}' },
      { role: 'user', content: '今晚喝什么茶好' }
    ], {});
    assert.doesNotMatch(outNew[0].content, /\{\{TimeGrain::慈珩\}\}/);
    assert.match(outNew[0].content, /桂花乌龙/);

    // 2. Legacy {{AgentSoul::观澜}} injects cleanly
    const outLegacy = await plugin.processMessages([
      { role: 'system', content: '人设\n{{AgentSoul::观澜}}' },
      { role: 'user', content: '你好呀' }
    ], {});
    assert.doesNotMatch(outLegacy[0].content, /\{\{AgentSoul::观澜\}\}/);

    // 3. Dual /v1 status routes and dual /admin_api routers
    const app = express();
    app.use(express.json());
    const adminApi = express.Router();
    plugin.registerRoutes(app, adminApi, {}, tmpDir);
    app.use('/admin_api', adminApi);

    const fetch = typeof globalThis.fetch === 'function' ? globalThis.fetch : (await import('node-fetch')).default;
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;

    try {
      const s1 = await fetch(`http://127.0.0.1:${port}/v1/timegrain/status?agent=${encodeURIComponent('慈珩')}`, {
        headers: { Authorization: 'Bearer test-key-tg' }
      });
      const s2 = await fetch(`http://127.0.0.1:${port}/v1/agentsoul/status?agent=${encodeURIComponent('慈珩')}`, {
        headers: { Authorization: 'Bearer test-key-tg' }
      });
      assert.equal(s1.status, 200);
      assert.equal(s2.status, 200);

      const ovNew = await (await fetch(`http://127.0.0.1:${port}/admin_api/time-grain/overview`)).json();
      const ovOld = await (await fetch(`http://127.0.0.1:${port}/admin_api/agent-soul-v8/overview`)).json();
      assert.equal(ovNew.version, '1.0.0');
      assert.equal(ovOld.version, '1.0.0');

      const cfgRes = await (await fetch(`http://127.0.0.1:${port}/admin_api/time-grain/config`)).json();
      assert.equal(cfgRes.config.TIMEGRAIN_CONTEXT_BUDGET, '960');

      // Onboard writes {{TimeGrain::洛书}}
      const onboard = await (await fetch(`http://127.0.0.1:${port}/admin_api/time-grain/onboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentName: '洛书', insertSlot: true })
      })).json();
      assert.equal(onboard.slotInserted, true);
      assert.match(fs.readFileSync(path.join(agentDir, '洛书.txt'), 'utf8'), /\{\{TimeGrain::洛书\}\}/);

      // Offboard strips legacy {{AgentSoul::观澜}}
      const offboard = await (await fetch(`http://127.0.0.1:${port}/admin_api/time-grain/offboard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentName: '观澜', removeSlot: true })
      })).json();
      assert.equal(offboard.slotRemoved, true);
      assert.doesNotMatch(fs.readFileSync(path.join(agentDir, '观澜.txt'), 'utf8'), /AgentSoul/);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await plugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
