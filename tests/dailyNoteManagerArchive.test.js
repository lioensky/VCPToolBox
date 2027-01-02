const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const manager = require('../Plugin/DailyNoteManager/daily-note-manager');
const searcher = require('../Plugin/DailyNoteSearcher/DailyNoteSearcher');
const searcherManifest = require('../Plugin/DailyNoteSearcher/plugin-manifest.json');
test('archive does not create a merged note or enqueue an upsert', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vscholar-'));
  const prev = process.env.KNOWLEDGEBASE_ROOT_PATH;
  process.env.KNOWLEDGEBASE_ROOT_PATH = root;
  t.after(async () => { await manager.shutdown(); if (prev === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH; else process.env.KNOWLEDGEBASE_ROOT_PATH = prev; await fs.rm(root,{recursive:true,force:true}); });
  manager.initialize({}, { knowledgeBaseManager: { runExternalFileMutation: (_, op, opts) => { assert.equal(opts.waitForIndex,false); return op(); } } });
  for (const folder of ['V学术论文库', '已整理/V学术论文库']) await fs.mkdir(path.join(root, folder), { recursive: true });
  const url = 'V学术论文库/a.md';
  const src = path.join(root, url);
  await fs.writeFile(src, 'new');
  await fs.writeFile(path.join(root, '已整理/V学术论文库/a.md'), 'old');
  await fs.writeFile(path.join(root, '已整理/legacy_flat.md'), 'legacy-content');
  const call = urls => manager.processToolCall({ command: 'archive', urls });
  const r = await call([url, url, '../bad.md', '已整理/V学术论文库/a.md'].join('\n'));
  assert.equal(r.status, 'partial');
  assert.deepEqual(r.mutationPaths, { upserts: [], deletes: [src] });
  assert.equal(r.items.length, 3);
  assert.deepEqual(await fs.readdir(path.dirname(src)), []);
  assert.equal(await fs.readFile(path.join(root, '已整理/V学术论文库/a.md'), 'utf8'), 'old');
  assert.equal(await fs.readFile(path.join(root, '已整理/V学术论文库/a(2).md'), 'utf8'), 'new');
  assert.equal((await call(url)).status, 'error');
  assert.equal((await call('')).status, 'error');

  // Restore preserves original folder, refuses overwrite when active version exists, and supports flat legacy files (#825).
  const restored = await manager.processToolCall({ command: 'restore', urls: '已整理/V学术论文库/a(2).md' });
  assert.equal(restored.status, 'success');
  assert.equal(await fs.readFile(path.join(root, 'V学术论文库/a(2).md'), 'utf8'), 'new');
  assert.equal(restored.mutationPaths.upserts.length, 1);

  await fs.writeFile(src, 'active-v2');
  const collision = await manager.processToolCall({ command: 'restore', urls: '已整理/V学术论文库/a.md' });
  assert.equal(collision.status, 'error');
  assert.equal(await fs.readFile(src, 'utf8'), 'active-v2');
  assert.equal(await fs.readFile(path.join(root, '已整理/V学术论文库/a.md'), 'utf8'), 'old');

  const legacyRestored = await manager.processToolCall({
    command: 'restore',
    urls: '已整理/legacy_flat.md',
    targetFolder: 'V学术论文库',
  });
  assert.equal(legacyRestored.status, 'success');
  assert.equal(await fs.readFile(path.join(root, 'V学术论文库/legacy_flat.md'), 'utf8'), 'legacy-content');

  assert.equal((await call(url)).status, 'success');
  await fs.writeFile(src, 'again');
  const merged = await manager.processToolCall({ command: 'organize', urls: url, maid: 'V学术', folder: 'V学术论文库', Date: '2026-12-07', Content: '合并正文', Tag: '测试' });
  assert.equal(merged.status, 'success');
  assert.equal(merged.mutationPaths.upserts.length, 1);
  assert.match(await fs.readFile(merged.mutationPaths.upserts[0], 'utf8'), /合并正文/);

  // Archive the dated merged diary, then verify list("已整理") and list("已整理/V学术论文库") expose nested URLs ready for restore (#825).
  const datedRelUrl = path.relative(root, merged.mutationPaths.upserts[0]).replace(/\\/g, '/');
  const archivedDated = await call(datedRelUrl);
  assert.equal(archivedDated.status, 'success');
  const expectedArchivedUrl = `已整理/${datedRelUrl}`;

  const listAllArchived = await manager.processToolCall({
    command: 'list',
    folder: '已整理',
    startDate: '2026-12-01',
    endDate: '2026-12-31'
  });
  assert.equal(listAllArchived.status, 'success');
  assert.ok(listAllArchived.result.includes(`[${expectedArchivedUrl}]`), `expected nested archived URL in list output, got: ${listAllArchived.result}`);

  const listSubArchived = await manager.processToolCall({
    command: 'list',
    folder: '已整理/V学术论文库',
    startDate: '2026-12-01',
    endDate: '2026-12-31'
  });
  assert.equal(listSubArchived.status, 'success');
  assert.ok(listSubArchived.result.includes(`[${expectedArchivedUrl}]`));

  // Verify DailyNoteSearcher manifest configSchema default does NOT shadow 已整理 ignore rule
  assert.match(searcherManifest.configSchema.IGNORED_FOLDERS.default, /已整理/);
  const payload = searcher.buildRequestPayloadWithEnvDefaults({ query: '测试' });
  assert.match(payload.ignored_folders, /已整理/);
});