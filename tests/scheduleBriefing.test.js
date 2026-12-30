const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PLUGIN_PATH = path.resolve(__dirname, '..', 'Plugin', 'ScheduleBriefing', 'ScheduleBriefing.js');

// 只有日期的字符串按 UTC 零点解析，因此子进程固定使用 UTC，结果不受运行时刻影响
function utcDate(offset) {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset)).toISOString().slice(0, 10);
}

// 插件读写相邻目录的 schedules.json，因此复制到临时目录并在子进程中运行。
function runBriefing(t, schedules) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-schedule-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'ScheduleBriefing'));
    fs.mkdirSync(path.join(root, 'ScheduleManager'));
    const script = path.join(root, 'ScheduleBriefing', 'ScheduleBriefing.js');
    const dataFile = path.join(root, 'ScheduleManager', 'schedules.json');
    fs.copyFileSync(PLUGIN_PATH, script);
    fs.writeFileSync(dataFile, JSON.stringify(schedules));
    const result = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env: { ...process.env, TZ: 'UTC' }
    });
    assert.equal(result.status, 0, result.stderr);
    return { output: result.stdout.trim(), saved: JSON.parse(fs.readFileSync(dataFile, 'utf8')) };
}

test('a schedule with only a date is kept until that day ends', t => {
    const today = { id: '2', time: utcDate(0), content: '妈妈生日' };
    const tomorrow = { id: '3', time: `${utcDate(1)} 09:00`, content: '开会' };
    const { output, saved } = runBriefing(t, [
        { id: '1', time: utcDate(-1), content: '昨天的日程' },
        today,
        tomorrow
    ]);
    assert.equal(output, `用户的下一个日程是：${today.time} - ${today.content}`);
    assert.deepEqual(saved, [today, tomorrow]);
});

test('a schedule with a time is still removed once it has passed', t => {
    const { output, saved } = runBriefing(t, [{ id: '1', time: `${utcDate(-1)} 23:59`, content: '过期' }]);
    assert.equal(output, '用户目前没有待办日程。');
    assert.deepEqual(saved, []);
});
