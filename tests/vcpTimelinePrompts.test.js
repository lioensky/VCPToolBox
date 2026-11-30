'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ragPath = require.resolve('../Plugin/RAGDiaryPlugin/TimelinePlaceholderProcessor');
const cachedRag = require.cache[ragPath];
require.cache[ragPath] = {
    loaded: true,
    exports: class {
        constructor() {
            throw new Error('RAG placeholder rendering is outside prompt test scope');
        }
    }
};

let timelineSingleton;
try {
    timelineSingleton = require('../Plugin/VCPTimeLine/VCPTimeLine');
} finally {
    if (cachedRag) require.cache[ragPath] = cachedRag;
    else delete require.cache[ragPath];
}

const oneRingMemo = require('../Plugin/OneRing/OneRingMemo');
const db = require('../Plugin/OneRing/OneRingDB');

async function createMockGateway(t, responder) {
    const requests = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const parsed = JSON.parse(raw);
            requests.push({ url: req.url, headers: req.headers, body: parsed });
            const content = responder(parsed, requests.length);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                choices: [{ message: { role: 'assistant', content } }]
            }));
        });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const address = server.address();
    return { port: address.port, requests };
}

async function createPluginFixture(t, rawConfig = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-timeline-prompts-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));

    const plugin = new timelineSingleton.constructor();
    plugin.dailyNoteRoot = path.join(root, 'dailynote');
    plugin.getConfigPath = () => path.join(root, 'config.json');
    plugin.getSummaryPath = () => path.join(root, 'summaries.json');
    plugin.getAutoSyncStatePath = () => path.join(root, 'state.json');
    plugin.runtimeConfig = { PORT: 3000, Key: 'test-secret-key' };
    plugin.config = plugin.normalizeConfig({ model: 'mock-timeline-model', ...rawConfig });
    return { plugin, root };
}

test('normalizeConfig and saveConfig preserve timelinePrompt, summaryPrompt and compactPrompt', async t => {
    const { plugin } = await createPluginFixture(t, {
        timelinePrompt: '  整理 {{agentName}} 的 {{month}}  ',
        summaryPrompt: '  一句话 {{agent}} @ {{month}}  ',
        compactPrompt: '  精简 {{agentName}} ({{month}})  '
    });

    assert.equal(plugin.config.timelinePrompt, '整理 {{agentName}} 的 {{month}}');
    assert.equal(plugin.config.summaryPrompt, '一句话 {{agent}} @ {{month}}');
    assert.equal(plugin.config.compactPrompt, '精简 {{agentName}} ({{month}})');

    await plugin.saveConfig(plugin.config);
    // Simulate an older admin client saving partial fields without new prompt keys
    const saved = await plugin.saveConfig({ enabled: true, model: 'updated-model' });
    assert.equal(saved.model, 'updated-model');
    assert.equal(saved.timelinePrompt, '整理 {{agentName}} 的 {{month}}');
    assert.equal(saved.summaryPrompt, '一句话 {{agent}} @ {{month}}');
    assert.equal(saved.compactPrompt, '精简 {{agentName}} ({{month}})');

    const reloaded = await plugin.readConfig();
    assert.equal(reloaded.timelinePrompt, '整理 {{agentName}} 的 {{month}}');
    assert.equal(reloaded.summaryPrompt, '一句话 {{agent}} @ {{month}}');
    assert.equal(reloaded.compactPrompt, '精简 {{agentName}} ({{month}})');
});

test('renderPromptTemplate expands {{agentName}}, {{agent}}, {{month}} literally without regex $-pattern corruption', async t => {
    const { plugin } = await createPluginFixture(t);

    assert.equal(
        plugin.renderPromptTemplate('', '内置默认提示词', { agentName: 'Nova', month: '2026-11' }),
        '内置默认提示词'
    );

    const specialAgent = 'Agent$&$\'$`$$Name';
    const rendered = plugin.renderPromptTemplate(
        'Agent「{{agentName}}」（简称 {{ agent }}）在 {{ month }} 的记录，保留未知 {{otherToken}}',
        'fallback',
        { agentName: specialAgent, month: '2026-11' }
    );
    assert.equal(
        rendered,
        `Agent「${specialAgent}」（简称 ${specialAgent}）在 2026-11 的记录，保留未知 {{otherToken}}`
    );
});

test('summarizeMonth, generateOneLineSummary and compactTimelineContent apply custom prompts and prepend [[VCPToolUse=Forbidden]] idempotently', async t => {
    const gateway = await createMockGateway(t, (_body, seq) => `模拟输出-${seq}`);
    const { plugin } = await createPluginFixture(t, {
        timelinePrompt: '自定义月度整理：角色={{agentName}}，月份={{month}}',
        summaryPrompt: '[[VCPToolUse=Forbidden]]\n自定义一句话：{{agent}} 于 {{month}}',
        compactPrompt: '自定义精简：{{agentName}} | {{month}}'
    });
    plugin.runtimeConfig = { PORT: gateway.port, Key: 'test-secret-key' };

    const monthOut = await plugin.summarizeMonth('Nova', '2026-11', ['[2026-11-30] - Nova\n完成时间线重构']);
    assert.equal(monthOut, '模拟输出-1');
    assert.equal(
        gateway.requests[0].body.messages[0].content,
        '[[VCPToolUse=Forbidden]]\n自定义月度整理：角色=Nova，月份=2026-11'
    );
    assert.equal(Object.hasOwn(gateway.requests[0].body, 'tools'), false);

    const summaryOut = await plugin.generateOneLineSummary('Nova', '2026-11', monthOut);
    assert.equal(summaryOut, '模拟输出-2');
    // Idempotency check: must not duplicate [[VCPToolUse=Forbidden]]
    assert.equal(
        gateway.requests[1].body.messages[0].content,
        '[[VCPToolUse=Forbidden]]\n自定义一句话：Nova 于 2026-11'
    );

    const compacted = await plugin.compactTimelineContent(
        'Nova',
        '2026-11',
        '[2026-11-30] - Nova\n# 2026-11 Nova时间线\n\n冗长正文内容\n\nTag: 时间线, 重构\n'
    );
    assert.equal(
        gateway.requests[2].body.messages[0].content,
        '[[VCPToolUse=Forbidden]]\n自定义精简：Nova | 2026-11'
    );
    assert.equal(
        compacted,
        '[2026-11-30] - Nova\n\n模拟输出-3\n\nTag: 时间线, 重构\n'
    );
});

test('OneRingMemo.generateMemo supports custom summaryPrompt with {{agentName}} and prepends [[VCPToolUse=Forbidden]]', async t => {
    const gateway = await createMockGateway(t, () => '2026-11-30：完成短期时间线熔断加固。');
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'onering-memo-fc-'));
    t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

    const rows = [
        { id: 1, timestamp: '2026-11-30 16:00:00', role: 'user', senderName: 'UserA', frontendSource: 'vcpchat', content: '测试消息' },
        { id: 2, timestamp: '2026-11-30 16:01:00', role: 'assistant', senderName: 'Atlas', frontendSource: 'vcpchat', content: '收到测试' }
    ];
    const origGetDb = db.getDb;
    t.after(() => { db.getDb = origGetDb; });
    db.getDb = () => ({
        prepare: () => ({ all: () => rows })
    });

    oneRingMemo.configure({
        projectBasePath: tempDir,
        runtimeConfig: { PORT: gateway.port, Key: 'test-secret-key' }
    });

    const normalized = oneRingMemo.normalizeConfig({
        enabled: true,
        model: 'mock-memo-model',
        summaryPrompt: '  短期整理器：目标={{agentName}}（别名={{ agent }}）  '
    });
    assert.equal(normalized.summaryPrompt, '短期整理器：目标={{agentName}}（别名={{ agent }}）');

    await oneRingMemo.generateMemo('Atlas', {
        ...normalized,
        timelineDays: 3,
        fallbackMessageCount: 2,
        maxContextTokens: 32000,
        maxOutputTokens: 2000
    });

    assert.equal(gateway.requests.length, 1);
    const sysMsg = gateway.requests[0].body.messages[0].content;
    assert.equal(sysMsg, '[[VCPToolUse=Forbidden]]\n短期整理器：目标=Atlas（别名=Atlas）');
    assert.equal(sysMsg.split('[[VCPToolUse=Forbidden]]').length - 1, 1);
});