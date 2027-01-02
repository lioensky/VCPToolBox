'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '../Plugin/VCPTaskAssistant/vcp-task-assistant.js');
const TASK = { name: '示例任务', type: 'custom_prompt', enabled: false, schedule: { mode: 'manual' }, targets: { agents: ['小测'] }, payload: { promptTemplate: '示例' } };

// 在临时目录中运行插件源码，依赖替换为空实现，不启动任何派发。
async function fixture(t, files = {}, { assistant = {}, scheduleJob = () => {} } = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-task-center-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const main = path.join(dir, 'task-center-data.json');
    for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(dir, name), text);
    const io = { ...fs };
    const mod = { exports: {} };
    let ready;
    const initialized = new Promise(resolve => { ready = resolve; });
    const log = message => { if (/初始化(完成|失败)/.test(String(message))) ready(); };
    vm.runInNewContext(await fs.readFile(sourcePath, 'utf8'), {
        __dirname: dir, module: mod, exports: mod.exports, process, Buffer, URL,
        console: { log, warn() {}, error: log }, setTimeout, clearTimeout, setInterval, clearInterval,
        require: name => name === 'fs' ? { ...nodeFs, promises: io }
            : name.endsWith('forum-engine') ? class {} : name.endsWith('AgentAssistant.js') ? assistant
                : name === 'node-schedule' ? { scheduleJob } : require(name),
    }, { filename: sourcePath });
    mod.exports.initialize({});
    await initialized;
    t.after(() => mod.exports.shutdown());
    return { plugin: mod.exports, io, main, bak: `${main}.bak`, read: async file => JSON.parse(await fs.readFile(file, 'utf8')) };
}

const stored = name => JSON.stringify({ version: 1, globalEnabled: true, settings: {}, tasks: [{ ...TASK, id: 'keep', name }], history: [] });

test('saving a task reports an error when the file cannot be written', async t => {
    const { plugin, io, read, main } = await fixture(t);
    await plugin.createTask(TASK);
    assert.equal((await read(main)).tasks.length, 1);
    io.rename = async () => { throw new Error('EPERM'); };
    await assert.rejects(plugin.createTask({ ...TASK, name: '第二项' }), /写入磁盘失败/);
    await assert.rejects(plugin.deleteTask(plugin.getConfig().config.tasks[0].id), /写入磁盘失败/);
    assert.equal((await read(main)).tasks.length, 1);
});

test('saving a task reports an error while the damaged data file is write-protected', async t => {
    const { plugin, main } = await fixture(t, { 'task-center-data.json': '{ damaged', 'task-center-data.json.bak': '{ damaged too' });
    await assert.rejects(plugin.createTask(TASK), /写入保护/);
    assert.equal(await fs.readFile(main, 'utf8'), '{ damaged');
});

test('a damaged data file restored from the backup never replaces that backup', async t => {
    const { plugin, read, main, bak } = await fixture(t, { 'task-center-data.json': '{ damaged', 'task-center-data.json.bak': stored('原任务') });
    assert.equal(plugin.getConfig().config.tasks[0].name, '原任务');
    assert.equal((await read(main)).tasks[0].name, '原任务');
    assert.equal((await read(bak)).tasks[0].name, '原任务');
    await plugin.createTask(TASK);
    assert.equal((await read(main)).tasks.length, 2);
    assert.equal((await read(bak)).tasks.length, 1);
});

test('cron preserves the local default and rejects invalid zones before replacing timers', async t => {
    const specs = [];
    const { plugin, read, main } = await fixture(t, {}, {
        scheduleJob(spec) {
            specs.push(spec);
            return { nextInvocation: () => new Date(), cancel() {} };
        }
    });
    const schedule = { mode: 'cron', cronValue: '0 18 * * *' };
    const task = { ...TASK, enabled: true, schedule };
    await plugin.updateConfig({ globalEnabled: true, tasks: [task] });
    assert.equal(specs[0], schedule.cronValue);
    schedule.timezone = 'Asia/Shanghai';
    await plugin.updateConfig({ globalEnabled: true, tasks: [task] });
    assert.deepEqual({ ...specs[1] }, { rule: schedule.cronValue, tz: schedule.timezone });
    schedule.timezone = 'Bad/Zone';
    await assert.rejects(plugin.updateConfig({ globalEnabled: true, tasks: [task] }), /IANA/);
    assert.equal(specs.length, 2);
    assert.equal((await read(main)).tasks[0].schedule.timezone, 'Asia/Shanghai');
});

test('persist delegation IDs per accepted target, without saving response text', async t => {
    const assistant = { processToolCall: async ({ agent_name }) => {
        if (agent_name === 'broken') throw Error('offline');
        return { content: [{ text: 'private reply' }], delegationId: agent_name === 'A' ? 'id-a' : undefined };
    } };
    const { plugin, read, main } = await fixture(t, {}, { assistant });
    const task = await plugin.createTask({ ...TASK, targets: { agents: ['A', 'B', 'broken'] }, dispatch: { taskDelegation: true } });
    await plugin.triggerTask(task.id);
    const saved = await read(main);
    const run = saved.history.at(-1);
    assert.equal(run.status, 'partial_success');
    assert.deepEqual(run.delegations, [{ agentName: 'A', delegationId: 'id-a' }, { agentName: 'B', delegationId: null }]);
    assert.ok(!JSON.stringify(saved).includes('private reply'));
    const sync = await plugin.createTask({ ...TASK, name: 'sync' });
    await plugin.triggerTask(sync.id);
    assert.equal((await read(main)).history.at(-1).delegations, undefined);
});
