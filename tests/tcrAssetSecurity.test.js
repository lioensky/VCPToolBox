'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');
const express = require('express');
const cors = require('cors');
const Database = require('better-sqlite3');

const REPO_ROOT = path.resolve(__dirname, '..');
const QUERY_SCRIPT = path.join(REPO_ROOT, 'Plugin', 'ToolCallRecordQuery', 'ToolCallRecordQuery.js');
const STORE_PATH = path.join(REPO_ROOT, 'modules', 'toolCallRecordStore.js');
const ROUTER_PATH = path.join(REPO_ROOT, 'routes', 'admin', 'toolCallRecords.js');

const { TCR_ASSET_KEY_BASENAME, referencesVault } = require('../modules/protectedToolArgs');
const { containsProtectedCredentials, isSensitiveKey } = require('../modules/toolResultPrivacyGuard');
const { createSanitizedUserCommandEnv } = require('../modules/sensitiveEnv');
const {
  computeAssetSignature,
  buildSignedAssetPath,
  isTcrAssetRequestPath,
  createSignedAssetRouter
} = require('../modules/tcrAssetRoutes');

const PNG_1X1_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_1X1_URI = `data:image/png;base64,${PNG_1X1_BUF.toString('base64')}`;
const SVG_BUF = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
const SVG_URI = `data:image/svg+xml;base64,${SVG_BUF.toString('base64')}`;
const WAV_HEADER = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00', 'binary');
const WAV_URI = `data:audio/wav;base64,${WAV_HEADER.toString('base64')}`;

function runQueryPlugin(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [QUERY_SCRIPT], {
      env: { ...process.env, ...env }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      try {
        resolve({ code, stderr, parsed: JSON.parse(stdout) });
      } catch (err) {
        reject(new Error(`Invalid JSON stdout (code=${code}): ${stdout}\nstderr=${stderr}\n${err.message}`));
      }
    });
    child.stdin.end(JSON.stringify(args));
  });
}

function loadIsolatedStore(t, tmpDir) {
  const dbPath = path.join(tmpDir, 'records.sqlite3');
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    enabled: true,
    retentionDays: 30,
    autoCleanupEnabled: false,
    captureMultimodal: true,
    listPayloadPreviewChars: 1200,
    excludeTools: []
  }, null, 2));

  const savedDb = process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
  const savedCfg = process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
  const storeResolved = require.resolve(STORE_PATH);
  const routerResolved = require.resolve(ROUTER_PATH);
  const savedStoreCache = require.cache[storeResolved];
  const savedRouterCache = require.cache[routerResolved];

  t.after(() => {
    const cur = require.cache[storeResolved]?.exports;
    if (cur && typeof cur.shutdown === 'function') {
      try { cur.shutdown(); } catch (_) {}
    }
    if (savedStoreCache) require.cache[storeResolved] = savedStoreCache;
    else delete require.cache[storeResolved];
    if (savedRouterCache) require.cache[routerResolved] = savedRouterCache;
    else delete require.cache[routerResolved];
    if (savedDb === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_DB_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = savedDb;
    if (savedCfg === undefined) delete process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH;
    else process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = savedCfg;
  });

  process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = dbPath;
  process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = configPath;
  delete require.cache[storeResolved];
  delete require.cache[routerResolved];
  const store = require(STORE_PATH);
  store.initialize();
  const routerFactory = require(ROUTER_PATH);
  return { store, routerFactory, dbPath, configPath };
}

test('independent TCR asset key creates 0600 ASCII 32B key atomically without touching config.env or process.env', t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcr-key-'));
  const appDir = path.join(tmpDir, 'app');
  const vaultDir = path.join(tmpDir, 'vault');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(vaultDir, { mode: 0o700 });
  const configPath = path.join(appDir, 'config.env');
  fs.writeFileSync(configPath, `VCP_LOCAL_TRUST_DIR=${vaultDir}\nOTHER=1\n`, 'utf8');

  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const trust = require(${JSON.stringify(require.resolve('../modules/trustRuntime'))});
    const { TCR_ASSET_KEY_BASENAME } = require(${JSON.stringify(require.resolve('../modules/protectedToolArgs'))});
    const [rootDir, vDir] = process.argv.slice(1);
    const keyPath = path.join(vDir, TCR_ASSET_KEY_BASENAME);

    assert.equal(trust.getTcrAssetKey(), null);
    const r1 = trust.initTcrAssetKey(rootDir);
    assert.equal(r1.initialized, true);
    const k1 = trust.getTcrAssetKey();
    assert.equal(typeof k1, 'string');
    assert.equal(Buffer.byteLength(k1, 'ascii'), 32);
    assert.match(k1, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(process.env.TCR_ASSET_HMAC_KEY, undefined);
    assert.equal(fs.readFileSync(path.join(rootDir, 'config.env'), 'utf8').includes(k1), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(keyPath).mode & 0o777, 0o600);
    }

    // Idempotent re-read does not rotate existing key
    trust.initTcrAssetKey(rootDir);
    assert.equal(trust.getTcrAssetKey(), k1);

    // Output guard blocks raw + encoded variants
    assert.equal(trust.containsVaultMarker(k1), true);
    assert.equal(trust.containsVaultMarker(Buffer.from(k1, 'utf8').toString('base64')), true);
    assert.equal(trust.containsVaultMarker(Buffer.from(k1, 'utf8').toString('hex').toUpperCase()), true);
    assert.equal(trust.containsVaultMarker({ ok: true, text: 'safe output' }), false);

    // Rejects group-readable key file
    if (process.platform !== 'win32') {
      fs.chmodSync(keyPath, 0o644);
      assert.throws(() => trust.initTcrAssetKey(rootDir), /NOT_OWNER_ONLY/);
      fs.chmodSync(keyPath, 0o600);
    }

    // Rejects invalid short key
    fs.writeFileSync(keyPath, 'too-short', 'ascii');
    assert.throws(() => trust.initTcrAssetKey(rootDir), /INVALID_TCR_ASSET_KEY/);
  `;
  const run = spawnSync(process.execPath, ['-e', script, appDir, vaultDir], {
    encoding: 'utf8',
    timeout: 5000
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
});

test('privacy, protected args, and sensitiveEnv block TCR key filename, env var, and encoded values', () => {
  const secret = 'AbCdEf123456-_xyz+9876543210====';

  // protectedToolArgs
  assert.equal(referencesVault({ filePath: `/safe/${TCR_ASSET_KEY_BASENAME}` }), true);
  assert.equal(referencesVault({ url: encodeURIComponent(TCR_ASSET_KEY_BASENAME) }), true);
  assert.equal(referencesVault({ text: TCR_ASSET_KEY_BASENAME.toUpperCase() }), true);
  assert.equal(referencesVault(new Error('fail', { cause: new Error(TCR_ASSET_KEY_BASENAME) })), true);
  assert.equal(referencesVault(Buffer.from(TCR_ASSET_KEY_BASENAME, 'utf8')), true);
  assert.equal(referencesVault({ filePath: '/safe/notes.txt' }), false);

  // sensitiveEnv
  const sanitized = createSanitizedUserCommandEnv({
    PATH: '/usr/bin',
    TCR_ASSET_HMAC_KEY: secret,
    tcr_asset_hmac_key: secret
  });
  assert.equal(sanitized.TCR_ASSET_HMAC_KEY, undefined);
  assert.equal(sanitized.tcr_asset_hmac_key, undefined);
  assert.equal(sanitized.PATH, '/usr/bin');

  // toolResultPrivacyGuard
  assert.equal(isSensitiveKey('TCR_ASSET_HMAC_KEY'), true);
  assert.equal(containsProtectedCredentials(secret, [secret], { includeEncodings: true }), true);
  assert.equal(containsProtectedCredentials(encodeURIComponent(secret), [secret], { includeEncodings: true }), true);
  assert.equal(containsProtectedCredentials(encodeURIComponent(secret).toLowerCase(), [secret], { includeEncodings: true }), true);
  assert.equal(containsProtectedCredentials(Buffer.from(secret, 'utf8').toString('base64'), [secret], { includeEncodings: true }), true);
  assert.equal(containsProtectedCredentials(Buffer.from(secret, 'utf8').toString('base64').replace(/=+$/, ''), [secret], { includeEncodings: true }), true);
  assert.equal(containsProtectedCredentials(Buffer.from(secret, 'utf8').toString('hex'), [secret], { includeEncodings: true }), true);
  assert.equal(containsProtectedCredentials(Buffer.from(secret, 'utf8').toString('hex').toUpperCase(), [secret], { includeEncodings: true }), true);
  assert.equal(containsProtectedCredentials('harmless text', [secret], { includeEncodings: true }), false);
});

test('Plugin.js strips TCR_ASSET_HMAC_KEY from subprocess env (direct ToolCallRecordQuery reads in-process)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'Plugin.js'), 'utf8');
  const start = src.indexOf('function stripTcrAssetEnv(');
  const end = src.indexOf('const { ToolLifecycleVcpInfo }', start);
  assert.ok(start > 0 && end > start, 'Failed to slice stripTcrAssetEnv from Plugin.js');

  const ctx = {};
  vm.runInNewContext(src.slice(start, end), ctx);

  const env = { PATH: '/usr/bin', TCR_ASSET_HMAC_KEY: 'secret-1', tcr_asset_hmac_key: 'secret-2', KEEP: 'ok' };
  ctx.stripTcrAssetEnv(env);
  assert.equal(env.TCR_ASSET_HMAC_KEY, undefined);
  assert.equal(env.tcr_asset_hmac_key, undefined);
  assert.equal(env.KEEP, 'ok');
  assert.ok(src.includes('stripTcrAssetEnv(envForProcess);'));
  assert.ok(src.includes('stripTcrAssetEnv(finalEnv);'));
});

test('dual-track asset routes enforce CORS isolation, authoritative MIME, security headers, 304/HEAD zero BLOB reads, instant revocation, and soft rate limiting', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcr-routes-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { store, routerFactory, dbPath } = loadIsolatedStore(t, tmpDir);
  const hmacKey = 'route-test-hmac-key-0123456789ab';

  // Seed PNG (safe raster), SVG (must be attachment), and spoofed PNG (declared as image/png but actual bytes are SVG)
  const hPng = store.beginRecord({ toolName: 'ImgTool', args: { prompt: 'cat' } });
  store.finishRecord(hPng, { success: true, result: { content: [{ type: 'image_url', image_url: { url: PNG_1X1_URI } }] } });

  const hSvg = store.beginRecord({ toolName: 'SvgTool', args: {} });
  store.finishRecord(hSvg, { success: true, result: { content: [{ type: 'image_url', image_url: { url: SVG_URI } }] } });

  const pngSha = crypto.createHash('sha256').update(PNG_1X1_BUF).digest('hex');
  const svgSha = crypto.createHash('sha256').update(SVG_BUF).digest('hex');

  // Insert a spoofed blob whose declared_mime says image/png while actual bytes are SVG
  const spoofSha = crypto.createHash('sha256').update(Buffer.concat([SVG_BUF, Buffer.from(' ')])).digest('hex');
  const spoofBuf = Buffer.concat([SVG_BUF, Buffer.from(' ')]);
  const rawDb = new Database(dbPath);
  rawDb.prepare(`
    INSERT INTO tool_call_record_blobs (sha256, mime_type, bytes, data, created_at_ms)
    VALUES (?, 'image/png', ?, ?, ?)
  `).run(spoofSha, spoofBuf.length, spoofBuf, Date.now());
  rawDb.prepare(`
    INSERT INTO tool_call_record_assets (record_id, field, slot_index, json_path, encoding, declared_mime, media_kind, status, sha256, bytes)
    VALUES (?, 'return', 1, '/content/1', 'data_uri', 'image/png', 'image', 'stored', ?, NULL)
  `).run(hSvg.id, spoofSha);
  rawDb.close();

  // Spy on getBlobBySha256 includeData calls
  const blobCalls = [];
  const spyStore = Object.create(store);
  spyStore.getBlobBySha256 = (sha, opts) => {
    blobCalls.push({ sha, includeData: Boolean(opts?.includeData) });
    return store.getBlobBySha256(sha, opts);
  };

  let activeKey = hmacKey;
  const app = express();
  const globalCors = cors({ origin: '*' });
  app.use((req, res, next) => {
    if (isTcrAssetRequestPath(req.path)) return next();
    return globalCors(req, res, next);
  });
  app.use('/tcr-assets', createSignedAssetRouter({
    store: spyStore,
    getHmacKey: () => activeKey,
    rateLimit: { maxRequests: 12, windowMs: 60_000 }
  }));
  app.use('/admin_api', routerFactory());
  app.get('/ordinary', (_req, res) => res.json({ ok: true }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Case-insensitive CORS bypass helper assertions
  assert.equal(isTcrAssetRequestPath('/tcr-assets/a/b'), true);
  assert.equal(isTcrAssetRequestPath('/TCR-ASSETS/a/b'), true);
  assert.equal(isTcrAssetRequestPath('/./tcr-assets/a/b'), true);
  assert.equal(isTcrAssetRequestPath('/admin_api/tool-call-records/assets/abc'), true);
  assert.equal(isTcrAssetRequestPath('/Admin_Api/tool-call-records/%61ssets/abc'), true);
  assert.equal(isTcrAssetRequestPath('/admin_api/./tool-call-records/assets/abc'), true);
  assert.equal(isTcrAssetRequestPath('/admin_api/foo/../tool-call-records/assets/abc'), true);
  assert.equal(isTcrAssetRequestPath('/admin_api\\tool-call-records\\assets\\abc'), true);
  assert.equal(isTcrAssetRequestPath('/ordinary'), false);

  // Ordinary route still has CORS header
  const ordRes = await fetch(`${baseUrl}/ordinary`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(ordRes.headers.get('access-control-allow-origin'), '*');
  await ordRes.arrayBuffer();

  // Track 1: PNG inline + security headers + NO CORS
  const t1Png = await fetch(`${baseUrl}/Admin_Api/tool-call-records/assets/${pngSha}`, {
    headers: { Origin: 'https://evil.example' }
  });
  assert.equal(t1Png.status, 200);
  assert.equal(t1Png.headers.get('access-control-allow-origin'), null);
  assert.equal(t1Png.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(t1Png.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(t1Png.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(t1Png.headers.get('cache-control'), 'private, no-cache');
  assert.equal(t1Png.headers.get('content-type'), 'image/png');
  assert.match(t1Png.headers.get('content-disposition'), /^inline; filename="/);
  assert.deepEqual(Buffer.from(await t1Png.arrayBuffer()), PNG_1X1_BUF);

  // Track 1: SVG & spoofed PNG-as-SVG MUST be attachment with authoritative sniffed MIME
  const t1Spoof = await fetch(`${baseUrl}/admin_api/tool-call-records/assets/${spoofSha}`);
  assert.equal(t1Spoof.status, 200);
  assert.equal(t1Spoof.headers.get('content-type'), 'image/svg+xml');
  assert.match(t1Spoof.headers.get('content-disposition'), /^attachment; filename="[a-f0-9]{16}\.svg"$/);
  await t1Spoof.arrayBuffer();

  // Track 1: /assets and encoded /%61ssets must never hit /:id record handler
  for (const p of ['/admin_api/tool-call-records/assets', '/admin_api/tool-call-records/ASSETS', '/admin_api/tool-call-records/%61ssets']) {
    const r = await fetch(`${baseUrl}${p}`);
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    await r.arrayBuffer();
  }

  // Track 2: Valid signed PNG GET, HEAD, 304 (strictly zero BLOB reads on HEAD & 304!)
  const signedPngPath = buildSignedAssetPath(hPng.id, pngSha, hmacKey);
  blobCalls.length = 0;
  const t2Head = await fetch(`${baseUrl}${signedPngPath}`, {
    method: 'HEAD',
    headers: { Origin: 'https://evil.example' }
  });
  assert.equal(t2Head.status, 200);
  assert.equal(t2Head.headers.get('access-control-allow-origin'), null);
  assert.equal(t2Head.headers.get('etag'), `"${pngSha}"`);
  assert.deepEqual(blobCalls, [{ sha: pngSha, includeData: false }]);

  blobCalls.length = 0;
  const t2NotModified = await fetch(`${baseUrl}${signedPngPath}`, {
    headers: { 'If-None-Match': `W/"${pngSha}"` }
  });
  assert.equal(t2NotModified.status, 304);
  assert.equal(t2NotModified.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(blobCalls, [{ sha: pngSha, includeData: false }]);

  blobCalls.length = 0;
  const t2Get = await fetch(`${baseUrl}${signedPngPath.replace('/tcr-assets/', '/TCR-ASSETS/')}`, {
    headers: { Origin: 'https://evil.example' }
  });
  assert.equal(t2Get.status, 200);
  assert.equal(t2Get.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(Buffer.from(await t2Get.arrayBuffer()), PNG_1X1_BUF);
  assert.deepEqual(blobCalls, [
    { sha: pngSha, includeData: false },
    { sha: pngSha, includeData: true }
  ]);

  // Track 2: SVG forced attachment
  const signedSvgPath = buildSignedAssetPath(hSvg.id, svgSha, hmacKey);
  const t2Svg = await fetch(`${baseUrl}${signedSvgPath}`);
  assert.equal(t2Svg.status, 200);
  assert.equal(t2Svg.headers.get('content-type'), 'image/svg+xml');
  assert.match(t2Svg.headers.get('content-disposition'), /^attachment; filename="/);
  await t2Svg.arrayBuffer();

  // Track 2: Wrong recordId, bad sig, missing sig -> 403 before DB read
  const wrongRecordSig = computeAssetSignature(hPng.id, svgSha, hmacKey);
  blobCalls.length = 0;
  assert.equal((await fetch(`${baseUrl}/tcr-assets/${hSvg.id}/${svgSha}?sig=${wrongRecordSig}`)).status, 403);
  assert.equal((await fetch(`${baseUrl}/tcr-assets/${hPng.id}/${pngSha}?sig=${'0'.repeat(64)}`)).status, 403);
  assert.equal((await fetch(`${baseUrl}/tcr-assets/${hPng.id}/${pngSha}`)).status, 403);
  assert.equal(blobCalls.length, 0);

  // Track 2: Valid sig for unlinked record <-> sha256 -> 404
  const unlinkedPath = buildSignedAssetPath(hSvg.id, pngSha, hmacKey);
  assert.equal((await fetch(`${baseUrl}${unlinkedPath}`)).status, 404);

  // Track 2: Non-GET/HEAD -> 405
  const t2Post = await fetch(`${baseUrl}${signedPngPath}`, { method: 'POST' });
  assert.equal(t2Post.status, 405);
  assert.equal(t2Post.headers.get('allow'), 'GET, HEAD');

  // Track 2: Missing HMAC key -> 503
  activeKey = null;
  assert.equal((await fetch(`${baseUrl}${signedPngPath}`)).status, 503);
  activeKey = hmacKey;

  // Track 2: Instant revocation on record deletion
  const revokeDb = new Database(dbPath);
  revokeDb.pragma('foreign_keys = ON');
  revokeDb.prepare('DELETE FROM tool_call_records WHERE id = ?').run(hPng.id);
  revokeDb.close();
  assert.equal((await fetch(`${baseUrl}${signedPngPath}`)).status, 404);

  // Track 2: Soft rate limit triggers 429 cleanly
  let saw429 = false;
  for (let i = 0; i < 6; i += 1) {
    const r = await fetch(`${baseUrl}${signedSvgPath}`);
    await r.arrayBuffer();
    if (r.status === 429) {
      assert.ok(r.headers.get('retry-after'));
      assert.equal(r.headers.get('access-control-allow-origin'), null);
      saw429 = true;
      break;
    }
  }
  assert.equal(saw429, true, 'soft rate limiter should return 429 after limit exceeded');
});

test('adminServer proxy strips upstream Access-Control-* headers and streams binary asset responses', async t => {
  const upstream = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Disposition', 'inline; filename="test.png"');
    res.setHeader('ETag', '"abc"');
    if (req.headers['if-none-match'] === '"abc"') {
      res.statusCode = 304;
      res.end();
      return;
    }
    res.statusCode = 200;
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(PNG_1X1_BUF);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const panelSrc = fs.readFileSync(path.join(REPO_ROOT, 'adminServer.js'), 'utf8');
  const start = panelSrc.indexOf('const globalCors = cors(');
  const end = panelSrc.indexOf('app.use(express.json(', start);
  const proxyStart = panelSrc.indexOf('app.use("/admin_api", (req, res, next) => {');
  const proxyEnd = panelSrc.indexOf('// 特殊处理：config/main', proxyStart);
  assert.ok(start >= 0 && end > start && proxyStart >= 0 && proxyEnd > proxyStart);

  const app = express();
  const ctx = vm.createContext({
    app, cors, http, require, console, Buffer, URLSearchParams,
    isTcrAssetRequestPath,
    MAIN_PORT: upstream.address().port,
    DEBUG_MODE: false
  });
  vm.runInContext(panelSrc.slice(start, end), ctx);
  vm.runInContext(panelSrc.slice(proxyStart, proxyEnd), ctx);

  const panelServer = app.listen(0, '127.0.0.1');
  await new Promise(resolve => panelServer.once('listening', resolve));
  t.after(() => new Promise(resolve => panelServer.close(resolve)));
  const panelUrl = `http://127.0.0.1:${panelServer.address().port}`;

  const getRes = await fetch(`${panelUrl}/admin_api/tool-call-records/assets/${'a'.repeat(64)}`, {
    headers: { Origin: 'https://evil.example' }
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get('access-control-allow-origin'), null);
  assert.equal(getRes.headers.get('access-control-allow-credentials'), null);
  assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(getRes.headers.get('etag'), '"abc"');
  assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), PNG_1X1_BUF);

  const nmRes = await fetch(`${panelUrl}/admin_api/tool-call-records/assets/${'a'.repeat(64)}`, {
    headers: { 'If-None-Match': '"abc"' }
  });
  assert.equal(nmRes.status, 304);
  assert.equal(nmRes.headers.get('access-control-allow-origin'), null);
});

test('ToolCallRecordQuery runs purely read-only on missing DB, legacy DB, and v3.5 media DB across all 3 modes x 2 formats', async t => {
  // 1. Missing DB: zero files created
  const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-missing-'));
  t.after(() => fs.rmSync(missingDir, { recursive: true, force: true }));
  const missingDbPath = path.join(missingDir, 'absent.sqlite3');
  const missingCfgPath = path.join(missingDir, 'absent.json');
  const missingRes = await runQueryPlugin({ limit: 5 }, {
    PROJECT_BASE_PATH: missingDir,
    VCP_TOOL_CALL_RECORDS_DB_PATH: missingDbPath,
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: missingCfgPath
  });
  assert.equal(missingRes.code, 0);
  assert.equal(missingRes.parsed.result.total, 0);
  assert.equal(fs.existsSync(missingDbPath), false);
  assert.equal(fs.existsSync(missingCfgPath), false);
  assert.equal(fs.existsSync(path.join(missingDir, 'image')), false);

  // 2. Legacy DB without asset/blob tables: zero new tables created, inline base64 folded
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-legacy-'));
  t.after(() => fs.rmSync(legacyDir, { recursive: true, force: true }));
  const legacyDbPath = path.join(legacyDir, 'legacy.sqlite3');
  const legacyCfgPath = path.join(legacyDir, 'legacy.json');
  fs.writeFileSync(legacyCfgPath, JSON.stringify({ enabled: true }));
  const ldb = new Database(legacyDbPath);
  ldb.exec(`
    CREATE TABLE tool_call_records (
      id TEXT PRIMARY KEY, tool_name TEXT NOT NULL, caller_signature TEXT, caller_type TEXT,
      request_ip TEXT, source_node TEXT, started_at TEXT NOT NULL, started_at_ms INTEGER NOT NULL,
      finished_at TEXT, finished_at_ms INTEGER, duration_ms INTEGER, status TEXT NOT NULL,
      success INTEGER NOT NULL DEFAULT 0, call_content_json TEXT, return_content_json TEXT,
      error_text TEXT, has_multimodal INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  ldb.prepare(`
    INSERT INTO tool_call_records VALUES (
      'tcr-legacy-1', 'LogTool', 'Nova', 'maid', '127.0.0.1', 'laptop',
      '2027-01-01T00:00:00.000Z', 1798761600000, '2027-01-01T00:00:01.000Z', 1798761601000, 1000,
      'success', 1, '{}', ?, NULL, 0, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:01.000Z'
    )
  `).run(JSON.stringify({ text: `inline ${WAV_URI}` }));
  ldb.close();

  const legacyRes = await runQueryPlugin({ id: 'tcr-legacy-1', detail: true, format: 'json' }, {
    PROJECT_BASE_PATH: legacyDir,
    VCP_TOOL_CALL_RECORDS_DB_PATH: legacyDbPath,
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: legacyCfgPath
  });
  assert.equal(legacyRes.code, 0);
  assert.equal(legacyRes.parsed.result.content[0].text.includes('data:audio/wav;base64,'), false);
  assert.match(legacyRes.parsed.result.content[0].text, /已省略内联音频数据: audio\/wav/);
  const ldbCheck = new Database(legacyDbPath, { readonly: true });
  const tables = ldbCheck.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
  ldbCheck.close();
  assert.deepEqual(tables, ['tool_call_records']);

  // 3. Healthy v3.5 DB with externalized PNG, SVG, WAV + B-class inline text base64
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-v35-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const { store, dbPath, configPath } = loadIsolatedStore(t, tmpDir);

  const hMulti = store.beginRecord({ toolName: 'MediaTool', args: { prompt: 'demo' } });
  store.finishRecord(hMulti, {
    success: true,
    result: {
      content: [
        { type: 'text', text: `log=${PNG_1X1_URI}` },
        { type: 'image_url', image_url: { url: PNG_1X1_URI } },
        { type: 'image_url', image_url: { url: SVG_URI } },
        { type: 'audio', data: WAV_HEADER.toString('base64'), mimeType: 'audio/wav' }
      ]
    }
  });
  const hText = store.beginRecord({ toolName: 'TextTool', args: {} });
  store.finishRecord(hText, { success: true, result: { content: [{ type: 'text', text: 'plain ok' }] } });
  store.shutdown();

  const hmacKey = 'plugin-test-hmac-key-0123456789a';
  const baseEnv = {
    PROJECT_BASE_PATH: tmpDir,
    VCP_TOOL_CALL_RECORDS_DB_PATH: dbPath,
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: configPath,
    VarHttpUrl: 'http://127.0.0.1',
    SERVER_PORT: '6005',
    TCR_ASSET_HMAC_KEY: hmacKey
  };

  // All 3 modes x 2 formats with key
  const cases = [
    { args: { id: hMulti.id, detail: true, format: 'markdown', maxAssetsPerRecord: 2 }, mode: 'detail', format: 'markdown' },
    { args: { id: hMulti.id, detail: true, format: 'json', maxAssetsPerRecord: 2 }, mode: 'detail', format: 'json' },
    { args: { id: [hMulti.id, hText.id], detail: true, format: 'markdown', maxAssetsTotal: 2 }, mode: 'batch_detail', format: 'markdown' },
    { args: { id: [hMulti.id, hText.id], detail: true, format: 'json', maxAssetsTotal: 2 }, mode: 'batch_detail', format: 'json' },
    { args: { limit: 10, format: 'markdown', maxAssetsPerRecord: 2 }, mode: 'list', format: 'markdown' },
    { args: { limit: 10, format: 'json', maxAssetsPerRecord: 2 }, mode: 'list', format: 'json' }
  ];

  for (const c of cases) {
    const res = await runQueryPlugin(c.args, baseEnv);
    assert.equal(res.code, 0, `${c.mode}/${c.format} failed: ${res.stderr}`);
    const text = res.parsed.result.content[0].text;
    assert.equal(text.includes(hmacKey), false, 'must never leak HMAC key');
    assert.equal(text.includes('data:image/png;base64,'), false, `${c.mode}/${c.format} must fold B-class inline base64`);
    assert.equal(res.parsed.result.assetsMeta.total, 3);
    assert.equal(res.parsed.result.assetsMeta.returned, 2);
    assert.equal(res.parsed.result.assetsMeta.omitted, 1);
    assert.equal(res.parsed.result.assets.every(a => a.signed && a.url.startsWith('http://127.0.0.1:6005/tcr-assets/')), true);
  }

  // Safe raster emits <img>, SVG does NOT emit <img>
  const detailMd = await runQueryPlugin({ id: hMulti.id, detail: true, format: 'markdown' }, baseEnv);
  const mdText = detailMd.parsed.result.content[0].text;
  const imgTags = mdText.match(/<img src=/g) || [];
  assert.equal(imgTags.length, 1, 'only safe raster PNG should render <img> preview');

  // All assets omitted due to cap renders explicit "全部省略" wording
  const cappedZeroRes = await runQueryPlugin({ id: hMulti.id, detail: true, format: 'markdown', maxAssetsPerRecord: 0 }, baseEnv);
  assert.equal(cappedZeroRes.code, 0);
  assert.match(cappedZeroRes.parsed.result.content[0].text, /共 3 个外置资产（已达本次展示上限，全部省略）/);

  // Blank/boolean cap inputs must fall back to defaults instead of coercing to 0
  const blankCapRes = await runQueryPlugin({ id: hMulti.id, detail: true, format: 'json', maxAssetsPerRecord: '', maxAssetsTotal: false }, baseEnv);
  assert.equal(blankCapRes.code, 0);
  assert.equal(blankCapRes.parsed.result.assetsMeta.perRecordCap, 8);
  assert.equal(blankCapRes.parsed.result.assetsMeta.totalCap, 20);
  assert.equal(blankCapRes.parsed.result.assets.length, 3);

  // Graceful degradation without TCR_ASSET_HMAC_KEY
  const noKeyEnv = { ...baseEnv };
  delete noKeyEnv.TCR_ASSET_HMAC_KEY;
  const noKeyRes = await runQueryPlugin({ id: hMulti.id, detail: true, format: 'json' }, noKeyEnv);
  assert.equal(noKeyRes.code, 0);
  assert.equal(noKeyRes.parsed.result.assetsMeta.signedUrlsEnabled, false);
  assert.equal(noKeyRes.parsed.result.assets.every(a => a.url === null && a.signed === false && a.adminPath.startsWith('/admin_api/tool-call-records/assets/')), true);
  assert.equal(fs.existsSync(path.join(tmpDir, 'image')), false);
});

test('serveBlobResponse omits stale ETag and Content-Disposition when BLOB disappears before GET read', async t => {
  const sha = 'b'.repeat(64);
  const { handleAdminAssetRequest } = require('../modules/tcrAssetRoutes');
  const app = express();
  const raceStore = {
    initializeReadOnly() {},
    getBlobBySha256(_sha, { includeData = false } = {}) {
      if (!includeData) {
        return { sha256: sha, mime: 'image/png', mediaKind: 'image', isSafeRaster: true, bytes: 12 };
      }
      return null;
    }
  };
  app.get('/admin_api/tool-call-records/assets/:sha256', (req, res) => {
    handleAdminAssetRequest(req, res, raceStore);
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/admin_api/tool-call-records/assets/${sha}`);
  assert.equal(res.status, 404);
  assert.notEqual(res.headers.get('etag'), `"${sha}"`);
  assert.equal(res.headers.get('content-disposition'), null);
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
});

test('ToolCallRecordQuery direct ABI initializes host key, keeps rw mode, and serves signed URLs without disk writes', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-tcrq-direct-'));
  const configPath = path.join(tmpDir, 'config.json');
  const dbPath = path.join(tmpDir, 'records.sqlite3');
  const trustPath = path.join(REPO_ROOT, 'modules', 'trustRuntime.js');
  const formatterPath = path.join(REPO_ROOT, 'Plugin', 'ToolCallRecordQuery', 'toolCallRecordReportFormatter.js');
  const hmacKey = 'direct-test-hmac-key-0123456789abcdef';

  const savedEnv = {
    VCP_TOOL_CALL_RECORDS_CONFIG_PATH: process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH,
    VCP_TOOL_CALL_RECORDS_DB_PATH: process.env.VCP_TOOL_CALL_RECORDS_DB_PATH,
    TCR_ASSET_HMAC_KEY: process.env.TCR_ASSET_HMAC_KEY,
    VarHttpUrl: process.env.VarHttpUrl,
    SERVER_PORT: process.env.SERVER_PORT,
    USE_PUBLIC_URL: process.env.USE_PUBLIC_URL
  };
  const savedStore = require.cache[STORE_PATH];
  const savedTrust = require.cache[trustPath];
  const savedFormatter = require.cache[formatterPath];
  const savedQuery = require.cache[QUERY_SCRIPT];

  fs.writeFileSync(configPath, JSON.stringify({ enabled: true, autoCleanupEnabled: false, captureMultimodal: true }));
  process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = configPath;
  process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = dbPath;
  delete process.env.TCR_ASSET_HMAC_KEY;
  process.env.VarHttpUrl = 'http://localhost/';
  process.env.SERVER_PORT = '6005';
  delete process.env.USE_PUBLIC_URL;

  delete require.cache[STORE_PATH];
  delete require.cache[formatterPath];
  delete require.cache[QUERY_SCRIPT];
  require.cache[trustPath] = {
    id: trustPath,
    filename: trustPath,
    loaded: true,
    exports: { getTcrAssetKey: () => hmacKey }
  };

  const store = require(STORE_PATH);
  t.after(() => {
    try { store.shutdown(); } catch (_) {}
    const restore = (key, entry) => {
      if (entry) require.cache[key] = entry;
      else delete require.cache[key];
    };
    restore(STORE_PATH, savedStore);
    restore(trustPath, savedTrust);
    restore(formatterPath, savedFormatter);
    restore(QUERY_SCRIPT, savedQuery);
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  store.initialize();
  const h = store.beginRecord({ toolName: 'ImgDirectTool', args: { prompt: 'cat' } });
  store.finishRecord(h, {
    success: true,
    result: { content: [{ type: 'image_url', image_url: { url: PNG_1X1_URI } }] }
  });

  const plugin = require(QUERY_SCRIPT);
  plugin.initialize({ USE_PUBLIC_URL: 'false', PROJECT_BASE_PATH: tmpDir });
  const result = await plugin.processToolCall({ id: h.id, detail: true });

  assert.equal(store.getStatus().mode, 'rw');
  assert.equal(result.assetsMeta.signedUrlsEnabled, true);
  assert.equal(result.assets.length, 1);
  assert.match(result.assets[0].url, new RegExp(`^http://localhost:6005/tcr-assets/${h.id}/[a-f0-9]{64}\\?sig=[a-f0-9]{64}$`));
  assert.equal(result.assets[0].signed, true);
  assert.equal(fs.existsSync(path.join(tmpDir, 'image')), false);
});
