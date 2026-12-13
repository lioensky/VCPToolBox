'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const fuzzy = require('../Plugin/OneRing/OneRingFuzzy');
const snapshot = require('../Plugin/OneRing/OneRingSnapshot');
const db = require('../Plugin/OneRing/OneRingDB');
const timeline = require('../Plugin/OneRing/OneRingTimelineCommon');

test('normalized text and snapshot hashes retain notice boundaries', () => {
    const fixtures = [
        [null, ''],
        [' \t群聊  正文 \n', '群聊 正文'],
        ['[AgentA的发言]:  正文', '[AgentA的发言]: 正文'],
        ['正文 [OneRing通知:a] \n [OneRing通知:b]  ', '正文'],
        ['正文[OneRing通知:含[左括号]', '正文'],
        ['正文[OneRing通知:外[OneRing通知:内]', '正文'],
        ['正文[OneRing通知:a] 后文', '正文[OneRing通知:a] 后文'],
        ['正文[OneRing通知:a] 后文[OneRing通知:b]', '正文[OneRing通知:a] 后文'],
        ['正文[OneRing通知:未结束', '正文[OneRing通知:未结束'],
        ['正文 [普通] [OneRing通知:]', '正文 [普通]'],
        ['[OneRing通知:a]', ''],
        ['] [OneRing通知:b]', ']'],
        ['甲[系统通知]隐藏[系统通知结束]乙', '甲乙'],
        ['甲<VCP_MULTIMODAL_INFO>服务器已处理多模态数据</VCP_MULTIMODAL_INFO>乙', '甲乙'],
        ['甲<VCP_MULTIMODAL_INFO>普通示例</VCP_MULTIMODAL_INFO>乙',
            '甲<VCP_MULTIMODAL_INFO>普通示例</VCP_MULTIMODAL_INFO>乙']
    ];
    for (const [input, expected] of fixtures) {
        assert.equal(fuzzy.normalize(input), expected);
        assert.equal(snapshot.contentHash(input), crypto.createHash('sha256').update(expected).digest('hex'));
    }
});

test('raw timestamp binding keeps internal whitespace and tolerates trailing whitespace', () => {
    const raw = '甲\n  \n 乙';
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    assert.equal(timeline.findClientRawHashMatchVariant(raw, hash).variant, 'raw');
    assert.equal(timeline.findClientRawHashMatchVariant(raw + '\u3000\u00a0\n', hash).variant, 'trim-end-whitespace');
    assert.equal(timeline.findClientRawHashMatchVariant('甲 乙', hash), null);
});

test('temporary SQLite: only assistant records compact runs >=4096 on insert and update', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onering-whitespace-'));
    t.after(() => {
        db.closeAll();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const agent = 'WhitespaceFixture';
    const conn = db.getDb(agent, root);
    const read = id => conn.prepare('SELECT content,timestamp FROM messages WHERE id=?').get(id);
    const timestamp = '2026-12-12 00:00:00';
    const short = '甲' + ' '.repeat(4095) + '乙';
    const long = '甲' + ' '.repeat(4096) + '乙' + '\n\t'.repeat(2500) + '丙';
    const cleaned = '甲\n乙\n丙';
    for (const role of ['user', 'assistant']) {
        const expected = role === 'assistant' ? cleaned : long;
        const id = db.insertMessage(agent, {
            role, frontendSource: 'fixture', content: long, timestamp
        }, root).lastInsertRowid;
        assert.equal(read(id).content, expected);
        assert.equal(snapshot.contentHash(read(id).content), snapshot.contentHash(long));
        db.updateMessageById(agent, id, short, root);
        assert.equal(read(id).content, short);
        db.updateMessageById(agent, id, long, root);
        assert.deepEqual(read(id), { content: expected, timestamp });
    }
});
test('snapshot edits use the same persistence policy without timestamp drift', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'onering-snapshot-'));
    t.after(() => {
        db.closeAll();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const agent = 'SnapshotFixture';
    const source = 'fixture';
    const conn = db.getDb(agent, root);
    const blocks = ['问题一', '回答一', '问题二', '回答二'].map((text, index) => ({
        role: index % 2 ? 'assistant' : 'user', index, text
    }));
    for (const block of blocks) {
        db.insertMessage(agent, {
            role: block.role, frontendSource: source, content: block.text,
            timestamp: `2026-12-12 00:00:0${block.index}`
        }, root);
    }
    const saved = snapshot.saveSnapshotFromDb(agent, source, blocks, root);
    assert.equal(saved.mappedCount, 4);
    blocks[1].text = '编辑' + ' '.repeat(4096) + '后';
    const edit = snapshot.applySnapshotEdits(agent, source, blocks, root);
    assert.equal(edit.reliable, true);
    assert.equal(edit.editedCount, 1);
    const row = conn.prepare('SELECT content,timestamp FROM messages WHERE id=?').get(edit.editedDbIds[0]);
    assert.deepEqual(row, { content: '编辑\n后', timestamp: '2026-12-12 00:00:01' });
});