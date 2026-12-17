const test = require('node:test');
const assert = require('node:assert/strict');
const jev = require('../modules/jevToolCallExp');
const query = require('../Plugin/ToolQuery');
const bili = require('../Plugin/BilibiliFetch/plugin-manifest.json');
const pluginManager = { plugins: new Map([[bili.name, bili]]) };
query.initialize({}, { pluginManager });

test('JEV query only, all original BilibiliFetch examples', async () => {
    for (const expr of ['我想｛查询指令｝ `B站获取`', '{指令查询} `BilibiliFetch`']) {
        const calls = await jev.plan(expr, { args: { valet: 'Kerr' }, markHistory: true });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].name, 'ToolQuery');
        assert.equal(calls[0].args.valet, 'Kerr');
        assert.equal(calls[0].markHistory, true);
        const md = query.processToolCall(calls[0].args);
        for (const cmd of bili.capabilities.invocationCommands) {
            for (const value of [cmd.commandIdentifier, cmd.description, cmd.example].filter(Boolean)) assert.ok(md.includes(value));
        }
    }
    for (const bad of ['{查询指令}', '{查询指令} `A` `B`', '{指令查询}{联网搜索} `A`']) await assert.rejects(jev.plan(bad));
    assert.equal(jev.parse('{联网搜索}【｛查询指令｝】').primary[0], '｛查询指令｝');
});

test('live registry, missing and private metadata', () => {
    const read = toolName => query.processToolCall({ toolName });
    pluginManager.plugins = new Map([['Remote', { ...bili, name: 'Remote', isDistributed: true, config: 'SECRET' }], ['Service', { name: 'Service' }]]);
    assert.match(read('remote'), /调用示例/);
    assert.doesNotMatch(read('remote'), /SECRET/);
    assert.match(read('Service'), /未暴露/);
    assert.match(read('B站获取'), /未找到/);
    pluginManager.plugins.set('Re_mote', { name: 'Re_mote' });
    assert.match(read('remote'), /歧义/);
    assert.match(read('Remote'), /调用示例/);
});
