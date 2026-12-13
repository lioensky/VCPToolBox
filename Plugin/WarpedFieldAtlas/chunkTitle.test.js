'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chunkTitle, isPureSerial } = require('./lib/chunkTitle');

test('chunkTitle strips leading timestamps and preserves real titles', () => {
    assert.equal(chunkTitle('2026-11-19-13_22_20-双曲场图使用笔记.txt', '[13:22] 正文内容'), '双曲场图使用笔记');
    assert.equal(chunkTitle('2026-10-10_ProjectForge定位.md', '正文'), 'ProjectForge定位');
    assert.equal(chunkTitle('普通标题.txt', '正文'), '普通标题');
});

test('chunkTitle keeps pure serial names with first body sentence for diagnostics and readability', () => {
    assert.equal(isPureSerial('(2)'), true);
    assert.equal(isPureSerial('（12）'), true);
    assert.equal(isPureSerial('项目说明(2)'), false);
    assert.equal(
        chunkTitle('2026-10-10-10_16_15-(2).txt', '[2026-10-10] - 小克\n[10:16] 今天核对工作区配置。后面还有一句'),
        '(2) · 今天核对工作区配置'
    );
    assert.equal(chunkTitle('2026-10-10-10_16_15-(2).txt', ''), '(2)');
});

test('chunkTitle falls back to body first sentence when filename is only a timestamp', () => {
    assert.equal(
        chunkTitle('2026-10-10-10_16_15.txt', '[2026-10-10] - 小克\n[10:16] 排查渲染器问题！细节略'),
        '排查渲染器问题'
    );
});