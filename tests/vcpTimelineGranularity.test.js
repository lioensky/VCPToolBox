'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ragSingleton = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
const timelineSingleton = require('../Plugin/VCPTimeLine/VCPTimeLine');

async function createTempFixture(t, rawConfig = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-timeline-granularity-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));

    const plugin = new timelineSingleton.constructor();
    plugin.dailyNoteRoot = path.join(root, 'dailynote');
    plugin.getConfigPath = () => path.join(root, 'config.json');
    plugin.getSummaryPath = () => path.join(root, 'summaries.json');
    plugin.getAutoSyncStatePath = () => path.join(root, 'state.json');
    plugin.config = plugin.normalizeConfig(rawConfig);
    return { plugin, root };
}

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
    return { port: server.address().port, requests };
}

test('config defaults to month, supports per-agent granularity, and preserves fields on legacy save', async t => {
    const { plugin } = await createTempFixture(t);
    assert.equal(plugin.config.granularity, 'month');
    assert.equal(plugin.config.summaryRecentLimit, 0);
    assert.deepEqual(plugin.config.agentGranularity, {});
    assert.equal(plugin.config.autoSync.currentDayMinIntervalHours, 6);
    assert.equal(plugin.getAgentGranularity('Nova'), 'month');

    await plugin.saveConfig({
        enabled: true,
        granularity: 'day',
        summaryRecentLimit: 14,
        agentGranularity: { Nova: 'month', Atlas: 'daily', Bad: 'year' }
    });
    assert.equal(plugin.config.granularity, 'day');
    assert.equal(plugin.config.summaryRecentLimit, 14);
    assert.deepEqual(plugin.config.agentGranularity, { Nova: 'month', Atlas: 'day' });
    assert.equal(plugin.getAgentGranularity('Nova'), 'month');
    assert.equal(plugin.getAgentGranularity('Atlas'), 'day');
    assert.equal(plugin.getAgentGranularity('Other'), 'day');
    assert.equal(plugin.getAgentGranularity('Other', 'month'), 'month');

    // Simulate an older admin client saving without the new granularity fields
    const saved = await plugin.saveConfig({ enabled: true, model: 'test-model' });
    assert.equal(saved.granularity, 'day');
    assert.equal(saved.summaryRecentLimit, 14);
    assert.deepEqual(saved.agentGranularity, { Nova: 'month', Atlas: 'day' });
});

test('discoverMemories groups by day, validates calendar dates, and supports both month and day ranges', async t => {
    const { plugin } = await createTempFixture(t, { granularity: 'day' });
    const dir = path.join(plugin.dailyNoteRoot, 'Nova');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'd1.txt'), '[2026-11-5] - Nova\n第五天记录A');
    await fs.writeFile(path.join(dir, 'd2.txt'), '[2026-11-05] - Nova\n第五天记录B');
    await fs.writeFile(path.join(dir, 'd3.txt'), '[2026-11-06] - Nova\n第六天记录');
    await fs.writeFile(path.join(dir, 'd4.txt'), '[2026-12-01] - Nova\n十二月记录');
    await fs.writeFile(path.join(dir, 'invalid.txt'), '[2026-02-31] - Nova\n非法日期');

    const allDays = await plugin.discoverMemories('Nova', null, null, 'day');
    assert.deepEqual([...allDays.keys()].sort(), ['2026-11-05', '2026-11-06', '2026-12-01']);
    assert.equal(allDays.get('2026-11-05').length, 2);

    const novDays = await plugin.discoverMemories('Nova', '2026-11', '2026-11', 'day');
    assert.deepEqual([...novDays.keys()].sort(), ['2026-11-05', '2026-11-06']);

    const exactDay = await plugin.discoverMemories('Nova', '2026-11-06', '2026-11-06', 'day');
    assert.deepEqual([...exactDay.keys()], ['2026-11-06']);
});

test('day generation, summary, compaction and persistence coexist cleanly with monthly artifacts', async t => {
    const gateway = await createMockGateway(t, (_body, seq) => `生成结果-${seq}`);
    const { plugin } = await createTempFixture(t, {
        model: 'mock-model',
        agentGranularity: { Nova: 'day' },
        timelinePrompt: '整理 {{agentName}} {{period}} ({{granularity}})',
        summaryPrompt: '摘要 {{agent}} {{day}}',
        compactPrompt: '精简 {{agentName}} {{date}}'
    });
    plugin.runtimeConfig = { PORT: gateway.port, Key: 'secret' };

    const dir = path.join(plugin.dailyNoteRoot, 'Nova');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'a.txt'), '[2026-11-01] - Nova\n第一天内容');
    await fs.writeFile(path.join(dir, 'b.txt'), '[2026-11-02] - Nova\n第二天内容');

    // Pre-existing monthly file & summary must stay untouched
    await plugin.saveTimelineFile('Nova', '2026-10', '[2026-10-31] - Nova\n# 2026-10 Nova时间线\n\n十月旧内容\n');
    await plugin.saveSummary('Nova', '2026-10', '十月旧摘要');

    const gen = await plugin.generateTimelines('Nova', { overwrite: true });
    assert.deepEqual(gen, { generated: ['2026-11-01', '2026-11-02'], total: 2, granularity: 'day' });
    assert.equal(gateway.requests[0].body.messages[0].content, '[[VCPToolUse=Forbidden]]\n整理 Nova 2026-11-01 (day)');

    const dayFiles = await plugin.listTimelineFiles('Nova', null, 'day');
    assert.deepEqual(dayFiles.map(f => f.period), ['2026-11-01', '2026-11-02']);
    assert.match(dayFiles[0].content, /^\[2026-11-1\] - Nova\n# 2026-11-01 Nova时间线/);

    const monthFiles = await plugin.listTimelineFiles('Nova', null, 'month');
    assert.deepEqual(monthFiles.map(f => f.period), ['2026-10']);

    const summaries = await plugin.generateSummaries('Nova', { overwrite: true });
    assert.equal(summaries['2026-10'], '十月旧摘要');
    assert.equal(summaries['2026-11-01'], '生成结果-3');
    assert.equal(summaries['2026-11-02'], '生成结果-4');
    assert.equal(gateway.requests[2].body.messages[0].content, '[[VCPToolUse=Forbidden]]\n摘要 Nova 2026-11-01');

    const compacted = await plugin.compactTimelineContent(
        'Nova',
        '2026-11-01',
        '[2026-11-1] - Nova\n# 2026-11-01 Nova时间线\n\n冗长正文\n\nTag: 测试\n'
    );
    assert.equal(gateway.requests[4].body.messages[0].content, '[[VCPToolUse=Forbidden]]\n精简 Nova 2026-11-01');
    assert.equal(compacted, '[2026-11-1] - Nova\n\n生成结果-5\n\nTag: 测试\n');

    await assert.rejects(() => plugin.saveTimelineFile('Nova', '2026-02-30', 'bad'), /YYYY-MM 或 YYYY-MM-DD/);
    await assert.rejects(() => plugin.saveSummary('Nova', 'invalid', 'bad'), /YYYY-MM 或 YYYY-MM-DD/);

    const detail = await plugin.getAgentDetail('Nova');
    assert.equal(detail.granularity, 'day');
    assert.deepEqual(detail.files.map(f => f.period), ['2026-10', '2026-11-01', '2026-11-02']);
});

test('placeholders support day/month overrides, recent summary limits, and RAG managed path', async t => {
    const { plugin } = await createTempFixture(t, {
        granularity: 'month',
        summaryRecentLimit: 0
    });
    plugin.readSummaryStore = async () => ({
        Nova: {
            '2026-10': '十月摘要',
            '2026-11-01': '一号摘要',
            '2026-11-02': '二号摘要',
            '2026-11-03': '三号摘要'
        }
    });
    plugin.listTimelineFiles = async (_agent, _periods, granularity) => {
        if (granularity === 'day') {
            return [
                { month: '2026-11-02', period: '2026-11-02', content: '二号完整时间线' },
                { month: '2026-11-03', period: '2026-11-03', content: '三号完整时间线' }
            ];
        }
        return [{ month: '2026-10', period: '2026-10', content: '十月完整时间线' }];
    };
    plugin.getTimelineDir = () => 'Novatimeline';
    plugin.buildQueryContext = async () => ({ queryVector: [1], userText: '问题', aiText: '' });
    plugin.contextBridge = {
        searchDiary: async () => [
            { fullPath: '/notes/Novatimeline/2026-10.md', score: 0.99 },
            { fullPath: '/notes/Novatimeline/2026-11-03.md', score: 0.88 },
            { fullPath: '/notes/Novatimeline/2026-11-02.md', score: 0.65 }
        ]
    };

    // Standalone direct processor: day override + recent limit + day recall
    const direct = await plugin.processMessages([
        { role: 'system', content: '[[VCPTimeLineSummary::Nova:day:2]]' },
        { role: 'user', content: '[系统通知]\n[[VCPTimeLineRecall::Nova:day:1:0.7]]' }
    ]);
    assert.equal(
        direct[0].content,
        '## Nova的所有时间线（日）\n\n- 2026-11-02：二号摘要\n- 2026-11-03：三号摘要'
    );
    assert.match(direct[1].content, /完整按日时间线（Top 1，阈值 0\.7/);
    assert.match(direct[1].content, /### 2026-11-03（相关度 0\.8800）/);
    assert.match(direct[1].content, /三号完整时间线/);
    assert.doesNotMatch(direct[1].content, /十月完整时间线/);

    // Combined placeholder with day override
    const combined = await plugin.processMessages([
        { role: 'system', content: '[[VCPTimeLine::Nova:day:1:0.7]]' }
    ]);
    assert.match(combined[0].content, /## Nova的所有时间线（日）/);
    assert.match(combined[0].content, /一号摘要/);
    assert.match(combined[0].content, /三号完整时间线/);
    assert.doesNotMatch(combined[0].content, /十月摘要/);

    // Config-level day granularity + summaryRecentLimit applies when placeholder omits params
    plugin.config.agentGranularity = { Nova: 'day' };
    plugin.config.summaryRecentLimit = 2;
    const byConfig = await plugin.processMessages([
        { role: 'system', content: '[[VCPTimeLineSummary::Nova]]' }
    ]);
    assert.equal(
        byConfig[0].content,
        '## Nova的所有时间线（日）\n\n- 2026-11-02：二号摘要\n- 2026-11-03：三号摘要'
    );

    // RAG-managed TimelinePlaceholderProcessor path preserves zero-embedding for summary and passes day options
    const rag = new ragSingleton.constructor();
    rag.getTimelineService = () => plugin;
    plugin.isTimelineManagedByRag = () => true;
    rag.getSingleEmbeddingCached = async () => { throw new Error('summary must not embed'); };
    rag._processMessagesWithMemoScope = async messages => messages;
    const managedSummary = await rag.processMessages([
        { role: 'system', content: '[[VCPTimeLineSummary::Nova:month]]' }
    ]);
    assert.equal(managedSummary[0].content, '## Nova的所有时间线（月）\n\n- 2026-10：十月摘要');

    rag.getSingleEmbeddingCached = async () => [1, 0];
    const managedRecall = await rag.processMessages([
        { role: 'user', content: '[系统通知]\n[[VCPTimeLineRecall::Nova:day:1:0.7]]' },
        { role: 'user', content: '今天做了什么' }
    ]);
    assert.match(managedRecall[0].content, /### 2026-11-03（相关度 0\.8800）/);
});

test('autoSync supports day granularity with yesterday convergence, today throttle, and mixed-agent coexistence', async t => {
    const { plugin } = await createTempFixture(t, {
        granularity: 'month',
        agentGranularity: { Nova: 'day', Forge: 'month' },
        autoSync: {
            enabled: true,
            agents: ['Nova', 'Forge'],
            currentDayMinIntervalHours: 6
        }
    });

    const novaDir = path.join(plugin.dailyNoteRoot, 'Nova');
    const forgeDir = path.join(plugin.dailyNoteRoot, 'Forge');
    await fs.mkdir(novaDir, { recursive: true });
    await fs.mkdir(forgeDir, { recursive: true });

    const todayNote = path.join(novaDir, 'today.txt');
    await fs.writeFile(path.join(novaDir, 'old.txt'), '[2026-12-20] - Nova\n旧日记');
    await fs.writeFile(path.join(novaDir, 'yesterday.txt'), '[2026-12-31] - Nova\n跨年前夕');
    await fs.writeFile(todayNote, '[2027-01-01] - Nova\n新年第一条');
    await fs.writeFile(path.join(forgeDir, 'm.txt'), '[2027-01-01] - Forge\n一月记录');

    const generated = [];
    plugin.summarizeDay = async (agent, day, notes) => {
        generated.push(`${agent}:${day}`);
        return notes.join('\n');
    };
    plugin.summarizeMonth = async (agent, month, notes) => {
        generated.push(`${agent}:${month}`);
        return notes.join('\n');
    };
    plugin.generateOneLineSummary = async (agent, period) => `${agent}@${period}`;

    // 2027-01-01 08:00 Asia/Shanghai
    await plugin.runAutoSync(new Date('2027-01-01T00:00:00Z'), 'Asia/Shanghai');
    assert.deepEqual(generated.sort(), ['Forge:2027-01', 'Nova:2026-12-31', 'Nova:2027-01-01']);

    // 2 hours later: today's note changed, throttled because < 6 hours
    await fs.writeFile(todayNote, '[2027-01-01] - Nova\n新年第二条');
    await plugin.runAutoSync(new Date('2027-01-01T02:00:00Z'), 'Asia/Shanghai');
    assert.equal(generated.filter(x => x === 'Nova:2027-01-01').length, 1);

    // 6 hours later: throttle expires, today's timeline regenerates
    await plugin.runAutoSync(new Date('2027-01-01T06:00:00Z'), 'Asia/Shanghai');
    assert.equal(generated.filter(x => x === 'Nova:2027-01-01').length, 2);

    const store = await plugin.readSummaryStore();
    assert.equal(store.Nova['2026-12-31'], 'Nova@2026-12-31');
    assert.equal(store.Nova['2027-01-01'], 'Nova@2027-01-01');
    assert.equal(store.Nova['2026-12-20'], undefined);
    assert.equal(store.Forge['2027-01'], 'Forge@2027-01');
});
