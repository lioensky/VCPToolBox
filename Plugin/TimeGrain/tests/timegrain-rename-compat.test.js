'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getInjectedCombinedText } = require('./helpers/injected-view');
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
    assert.equal(plugin.inspect().version, '1.1.3');
    assert.equal(plugin.inspect().config.budget, 1050);

    // 1. New {{TimeGrain::慈珩}} injects cleanly
    const outNew = await plugin.processMessages([
      { role: 'system', content: '人设\n{{TimeGrain::慈珩}}' },
      { role: 'user', content: '今晚喝什么茶好' }
    ], {});
    assert.doesNotMatch(outNew[0].content, /\{\{TimeGrain::慈珩\}\}/);
    assert.match(getInjectedCombinedText(outNew), /桂花乌龙/);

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
      assert.equal(ovNew.version, '1.1.3');
      assert.equal(ovOld.version, '1.1.3');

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

test('TimeGrain 1.0.0 git-pull migration inherits legacy config.env, syncs legacy SQLite/works, and archives orphan AgentSoulV8 manifest', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-gitpull-mig-'));
  const legacyDir = path.join(tmpDir, 'Plugin', 'AgentSoulV8');
  const tgDir = path.join(tmpDir, 'Plugin', 'TimeGrain');
  const intactLegacyDir = path.join(tmpDir, 'Plugin', 'AgentSoulV8Intact');
  const tgIntactDir = path.join(tmpDir, 'Plugin', 'TimeGrainIntact');

  fs.mkdirSync(path.join(legacyDir, 'data', 'works', '小满'), { recursive: true });
  fs.mkdirSync(tgDir, { recursive: true });
  fs.mkdirSync(intactLegacyDir, { recursive: true });
  fs.mkdirSync(tgIntactDir, { recursive: true });

  fs.writeFileSync(path.join(legacyDir, 'plugin-manifest.json'), JSON.stringify({ name: 'AgentSoul' }), 'utf8');
  fs.writeFileSync(
    path.join(legacyDir, 'config.env'),
    '# legacy comment\nAGENTSOUL_ENABLED_AGENTS=小满,小雪\nAGENTSOUL_CONTEXT_BUDGET=920\n',
    'utf8'
  );
  fs.writeFileSync(path.join(legacyDir, 'data', 'works', '小满', 'note.md'), '初秋随笔', 'utf8');

  const legacyDb = openSoulDb(path.join(legacyDir, 'data', 'agentsoul.sqlite'));
  legacyDb.setFact({ agentId: '小满', category: 'preference', key: '季节偏好', value: '初秋', now: Date.now() });
  legacyDb.close();

  fs.writeFileSync(path.join(intactLegacyDir, 'index.js'), "'use strict';\n", 'utf8');
  fs.writeFileSync(path.join(intactLegacyDir, 'plugin-manifest.json'), JSON.stringify({ name: 'AgentSoul' }), 'utf8');

  const plugin = createTimeGrainPlugin({
    dbPath: path.join(tgDir, 'data', 'timegrain.sqlite'),
    configEnvPath: path.join(tgDir, 'config.env'),
    legacyPluginDir: legacyDir,
    projectRoot: tmpDir
  });
  const intactPlugin = createTimeGrainPlugin({
    dbPath: path.join(tgIntactDir, 'data', 'timegrain.sqlite'),
    configEnvPath: path.join(tgIntactDir, 'config.env'),
    legacyPluginDir: intactLegacyDir,
    projectRoot: tmpDir
  });

  try {
    await plugin.initialize({});

    const inheritedEnv = fs.readFileSync(path.join(tgDir, 'config.env'), 'utf8');
    assert.match(inheritedEnv, /# legacy comment/);
    assert.match(inheritedEnv, /TIMEGRAIN_ENABLED_AGENTS=小满,小雪/);
    assert.match(inheritedEnv, /TIMEGRAIN_CONTEXT_BUDGET=920/);

    assert.equal(plugin.inspect().config.budget, 920);
    assert.deepEqual(plugin.inspect().config.enabledAgents, ['小满', '小雪']);

    assert.equal(fs.existsSync(path.join(legacyDir, 'plugin-manifest.json')), false);
    assert.equal(fs.existsSync(path.join(legacyDir, 'plugin-manifest.json.migrated')), true);
    assert.equal(fs.readFileSync(path.join(tgDir, 'data', 'works', '小满', 'note.md'), 'utf8'), '初秋随笔');

    const out = await plugin.processMessages([
      { role: 'system', content: '{{AgentSoul::小满}}' },
      { role: 'user', content: '喜欢什么季节' }
    ], {});
    assert.match(getInjectedCombinedText(out), /初秋/);

    // Non-orphan safety: intact legacy directory with index.js must NOT archive its manifest
    await intactPlugin.initialize({});
    assert.equal(fs.existsSync(path.join(intactLegacyDir, 'plugin-manifest.json')), true);
    assert.equal(fs.existsSync(path.join(intactLegacyDir, 'plugin-manifest.json.migrated')), false);
  } finally {
    await plugin.shutdown();
    await intactPlugin.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
