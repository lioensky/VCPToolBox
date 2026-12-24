'use strict';
// timely_contact 按 Agent 看到的时区解析。子进程固定本机时区，避免结果取决于运行环境。
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const NOW = '2026-11-14T10:08:00Z'; // 上海 18:08，墨尔本 21:08

function run(expression, { tz = 'Australia/Melbourne', ...zones } = {}) {
    // 两个变量都显式给出；空串表示未配置。
    const env = { ...process.env, TZ: tz, REPORT_TIMEZONE: '', DEFAULT_TIMEZONE: '', ...zones };
    const script = `
        Date.now = () => Date.parse(${JSON.stringify(NOW)});
        const ToolExecutor = require('./modules/vcpLoop/toolExecutor');
        const executor = Object.create(ToolExecutor.prototype);
        executor.webSocketServer = { broadcast() {} };
        const assistant = require('./Plugin/AgentAssistant/AgentAssistant.js');
        const show = value => value instanceof Date ? value.toISOString() : value;
        const parse = text => [show(executor._parseAndValidateTimedContact(text)), show(assistant._internal.parseAndValidateDate(text))];
        (async () => console.log(JSON.stringify(await (${expression}))))();
    `;
    return JSON.parse(execFileSync(process.execPath, ['-e', script], {
        cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split('\n').pop());
}

const SAME = value => [value, value];

for (const tz of ['Australia/Melbourne', 'UTC', 'Asia/Shanghai']) {
    test(`unconfigured: parsed as Asia/Shanghai on a server in ${tz}`, () => {
        assert.deepEqual(run(`parse('2026-11-14-18:11')`, { tz }), SAME('2026-11-14T10:11:00.000Z'));
    });
}

test('REPORT_TIMEZONE wins over DEFAULT_TIMEZONE', () => {
    assert.deepEqual(run(`parse('2026-11-14-21:12')`, { tz: 'UTC', DEFAULT_TIMEZONE: 'Asia/Shanghai', REPORT_TIMEZONE: 'Australia/Melbourne' }),
        SAME('2026-11-14T10:12:00.000Z'));
    assert.deepEqual(run(`parse('2026-11-14-21:12')`, { tz: 'UTC', DEFAULT_TIMEZONE: 'Australia/Melbourne' }), SAME('2026-11-14T10:12:00.000Z'));
});

test('invalid dates stay invalid, skipped daylight-saving hours are rejected, past times stay past', () => {
    assert.deepEqual(run(`parse('2026-02-30-10:00')`), SAME(null));
    assert.deepEqual(run(`parse('2027-03-14-02:30')`, { REPORT_TIMEZONE: 'America/New_York' }), SAME(null));
    assert.deepEqual(run(`parse('2026-11-14-18:00')`), SAME('past'));
});

test('a time with an explicit offset keeps its own offset', () => {
    assert.equal(run(`show(executor._parseAndValidateTimedContact('2026-11-14T10:30:00Z'))`), '2026-11-14T10:30:00.000Z');
});

test('the error for a past time states the current time the Agent sees', () => {
    const result = run(`executor._scheduleTimedToolCall({ name: 'Demo', args: { timely_contact: '2026-11-14-18:00' } })`);
    assert.match(JSON.stringify(result), /现在是 2026-11-14 18:08（Asia\/Shanghai）/);
});
