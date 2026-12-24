'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { repairDiaryTagTail, stripTagProtocolMarkers } = require('../modules/diaryTagRepair');
const { extractTags } = require('../modules/knowledgeBase/textPreprocessor');
const Parser = require('../modules/vcpLoop/toolCallParser');
const { scanDiaryTagRepairs, applyDiaryTagRepairs } = require('../scripts/repair-diary-tag-tails');

// These assertions cover persisted diary content and tag values across both public
// write commands, plus reversible migration and preservation of literal examples.
test('repairs swallowed delimiters at metadata boundaries and preserves byte layout', () => {
    for (const end of ['«末」', '«末»', '「末」', '{末}']) {
        const input = `\ufeff正文中的「始」和「末」保留。${end},\r\nTag: 「始」DeepSeek, 模型审计「末」,\r\n\r\n`;
        const expected = '\ufeff正文中的「始」和「末」保留。\r\nTag: DeepSeek, 模型审计\r\n\r\n';
        assert.equal(repairDiaryTagTail(input), expected);
        assert.equal(repairDiaryTagTail(expected), expected);
        assert.deepEqual(extractTags(input), ['DeepSeek', '模型审计']);
    }
    assert.equal(repairDiaryTagTail('正文«末」,\nTag: 已有标签'), '正文\nTag: 已有标签');
    assert.equal(stripTagProtocolMarkers('「始」DeepSeek, RAG'), 'DeepSeek, RAG');
});

test('preserves body examples and ambiguous or empty metadata', () => {
    for (const input of [
        '正文 Tag:「始」DeepSeek\n正文结尾',
        'Tag:「始」示例\n正文继续',
        '```text\n正文«末」,\nTag:「始」DeepSeek',
        '~~~\n正文«末」,\nTag:「始」DeepSeek',
        '<<<[TOOL_REQUEST]>>>\nContent:「始」正文«末」,\nTag:「始」DeepSeek',
        '正文«末」,\nTag:「始」「末」',
        '正文提到 `«末」`\nTag: 正常标签',
        '正文\nTag: 普通标签, 另一个标签\n'
    ]) assert.equal(repairDiaryTagTail(input), input);
    const example = '```text\nTag:「始」示例\n```\n正文«末」,\nTag:「始」真实标签';
    assert.equal(repairDiaryTagTail(example), '```text\nTag:「始」示例\n```\n正文\nTag:真实标签');
});

test('DailyNote writes a malformed parsed call once and keeps external Tag precedence', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'diary-tag-write-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const env = { ...process.env };
    let note;
    try {
        process.env.KNOWLEDGEBASE_ROOT_PATH = root;
        process.env.DAILY_NOTE_EXTENSION = 'txt';
        process.env.TagMaster = 'false';
        note = require('../Plugin/DailyNote/dailynote');
    } finally { process.env = env; }
    const [call] = Parser.parse('<<<[TOOL_REQUEST]>>>\ntool_name:「始」DailyNote「末」,\ncommand:「始」create「末」,\nmaid:「始」Writer「末」,\nDate:「始」2026-10-24「末」,\nContent:「始」可完整保留的日记正文内容«末」,\nTag:「始」DeepSeek, 模型审计「末」\n<<<[END_TOOL_REQUEST]>>>');
    const saved = await note.dispatchCommand(call.args);
    assert.equal(saved.status, 'success');
    const filename = path.join(root, saved.result.folder, saved.result.fileName);
    assert.ok((await fs.readFile(filename, 'utf8')).endsWith('可完整保留的日记正文内容\nTag: DeepSeek, 模型审计'));
    const target = '可完整保留的日记正文内容\nTag: DeepSeek, 模型审计';
    const updated = await note.dispatchCommand({ command: 'update', folder: saved.result.folder, target, replace: '更新后的正文«末»,\nTag:「始」更新标签' });
    assert.equal(updated.status, 'success');
    assert.ok((await fs.readFile(filename, 'utf8')).endsWith('更新后的正文\nTag:更新标签'));
    const external = await note.dispatchCommand({ command: 'create', maid: 'Writer', Date: '2026-10-24', Content: '第二篇正文«末」,\nTag:「始」旧标签\n\n', Tag: '「始」新标签, RAG「末」,' });
    assert.equal(external.status, 'success');
    const externalText = await fs.readFile(path.join(root, external.result.folder, external.result.fileName), 'utf8');
    assert.ok(externalText.endsWith('第二篇正文\nTag: 新标签, RAG'));
});

test('DailyNoteManager organize uses the same repair before archiving source diaries', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'diary-tag-organize-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(path.join(root, 'Source'));
    await fs.writeFile(path.join(root, 'Source', 'original.txt'), '原始日记\nTag: 原始标签');
    const manager = require('../Plugin/DailyNoteManager/daily-note-manager');
    const previous = process.env.KNOWLEDGEBASE_ROOT_PATH;
    try {
        process.env.KNOWLEDGEBASE_ROOT_PATH = root;
        manager.initialize({});
    } finally {
        if (previous === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = previous;
    }
    t.after(() => manager.shutdown());
    const saved = await manager.processToolCall({ command: 'organize', urls: 'Source/original.txt', maid: 'Writer', folder: 'Merged', Date: '2026-10-24', Content: '整理后的正文«末»,\nTag:「始」合并标签\n' });
    assert.equal(saved.status, 'success');
    const files = await fs.readdir(path.join(root, 'Merged'));
    assert.equal(files.length, 1);
    assert.ok((await fs.readFile(path.join(root, 'Merged', files[0]), 'utf8')).endsWith('整理后的正文\nTag: 合并标签'));
    assert.equal(await fs.readFile(path.join(root, '已整理', 'original.txt'), 'utf8'), '原始日记\nTag: 原始标签');
});

test('migration previews without writes, backs up exact bytes and is idempotent', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'diary-tag-migrate-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'diaries');
    await fs.mkdir(path.join(root, 'Writer'), { recursive: true });
    const filename = path.join(root, 'Writer', 'entry.txt');
    const original = Buffer.from('\ufeff正文«末」,\r\nTag: 「始」标签\r\n');
    await fs.writeFile(filename, original);
    const plan = await scanDiaryTagRepairs(root);
    assert.equal(plan.changes.length, 1);
    assert.deepEqual(await fs.readFile(filename), original);
    const backup = path.join(directory, 'backup');
    assert.equal((await applyDiaryTagRepairs(plan, backup)).repaired, 1);
    assert.deepEqual(await fs.readFile(path.join(backup, 'files', 'Writer', 'entry.txt')), original);
    assert.equal(await fs.readFile(filename, 'utf8'), '\ufeff正文\r\nTag: 标签\r\n');
    assert.equal((await scanDiaryTagRepairs(root)).changes.length, 0);
});

test('migration preserves concurrent edits and their original backup', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'diary-tag-conflict-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'diaries');
    await fs.mkdir(root);
    const filename = path.join(root, 'entry.txt');
    await fs.writeFile(filename, '正文«末」,\nTag: 「始」标签');
    const plan = await scanDiaryTagRepairs(root);
    await fs.writeFile(filename, '用户刚写入的内容');
    await assert.rejects(applyDiaryTagRepairs(plan, path.join(directory, 'backup')), /changed since scan/);
    assert.equal(await fs.readFile(filename, 'utf8'), '用户刚写入的内容');
});
