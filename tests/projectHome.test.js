'use strict';
// 工程首页：VCPChat 随请求带来的首页做出站方向卡和压缩存档附页。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createProjectHome, normalizeHome, CARD_HEAD, CHECKPOINT_HEAD } = require('../modules/vcpLoop/projectHome');
const { createLoopCompaction } = require('../modules/vcpLoop/breakpointCompaction');

const HOME = {
    projectId: 'p1', name: '登录页重构',
    content: [
        '# 登录页重构', '## 目标', '拆分表单组件并补齐校验。', '## 已定要求', '- 不改登录接口',
        '## 当前工作', '- 拆分表单组件', '## 尚未处理', '- 窄窗布局', '## 待用户回应', '- 记住密码是否保留',
        '## 已否定', '- 整页重写', '## 备注', '不进方向卡的节',
    ].join('\n'),
    todos: [{ seq: 2, title: '补充输入校验', status: 'doing', note: '先写测试' }],
};

test('没有首页或首页为空时不生效，形状不对的字段被丢弃', () => {
    assert.equal(createProjectHome(undefined), null);
    assert.equal(createProjectHome({ projectId: 'p1', content: '  ' }), null);
    assert.equal(createProjectHome('文字'), null);
    const home = normalizeHome({ ...HOME, content: 'x'.repeat(30000), todos: [{ title: '' }, null, { title: 'a', seq: 1 }] });
    assert.equal(home.content.length, 20000);
    assert.deepEqual(home.todos.map(todo => todo.title), ['a']);
});

test('方向卡附在出站副本最后一条用户消息末尾，原请求体和非对话请求不动', async () => {
    const ph = createProjectHome(HOME, {});
    const sent = [];
    const fetchUpstream = async (url, options) => { sent.push({ url, body: options.body }); return 'ok'; };
    const wrapped = ph.wrapFetch(fetchUpstream);
    const original = { model: 'm', messages: [{ role: 'user', content: '第一句' }, { role: 'assistant', content: '好' },
        { role: 'user', content: [{ type: 'text', text: '继续' }] }] };
    const serialized = JSON.stringify(original);
    assert.equal(await wrapped('http://gw/v1/chat/completions', { method: 'POST', body: serialized }), 'ok');
    const body = JSON.parse(sent[0].body);
    assert.equal(body.messages[0].content, '第一句');
    const tail = body.messages[2].content.at(-1).text;
    assert.match(tail, new RegExp(CARD_HEAD.replace(/[[\]]/g, '\\$&')));
    assert.match(tail, /p1「登录页重构」/);
    assert.match(tail, /目标：拆分表单组件/);
    assert.match(tail, /已定要求.*不改登录接口/s);
    assert.match(tail, /已否定.*整页重写/s);
    assert.match(tail, /2\. \[doing\] 补充输入校验（先写测试）/);
    assert.match(tail, /还在等用户回应.*记住密码/s);
    assert.doesNotMatch(tail, /不进方向卡的节/);
    assert.ok(Array.from(tail).length <= 1200 + 20);
    assert.equal(serialized, JSON.stringify(original), '原请求体不变');
    await wrapped('http://gw/v1/embeddings', { body: serialized });
    assert.equal(sent[1].body, serialized);
});

test('开关关掉时不附方向卡、不给存档附页', () => {
    const ph = createProjectHome(HOME, { ProjectHomeCard: 'false', ProjectHomeCheckpoint: 'off' });
    const fetchUpstream = () => {};
    assert.equal(ph.wrapFetch(fetchUpstream), fetchUpstream);
    assert.equal(ph.checkpointAppendix, '');
});

test('压缩存档成功后原样附上首页各节和未完成待办', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-projecthome-'));
    const rows = [];
    const checkpoint = '<context_checkpoint>\n### 1. 目标\n- 继续\n</context_checkpoint>';
    const sse = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: checkpoint }, finish_reason: null }] }) + '\n\n'
        + 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 50 } }) + '\n\n'
        + 'data: [DONE]\n\n';
    const loop = createLoopCompaction({
        env: { LoopCompaction: 'request', LoopCompactionHardLine: '15000', LoopCompactionDir: path.join(root, 'loop-compaction') },
        model: 'm', requestId: 'req1', write: row => rows.push(row),
        fetch: async () => new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        checkpointAppendix: createProjectHome(HOME, {}).checkpointAppendix,
    });
    loop.bindUpstream({ apiUrl: 'http://gw', apiKey: 'k', signal: new AbortController().signal });
    const body = { model: 'm', stream: true, messages: [{ role: 'system', content: 's' }, { role: 'user', content: '请读这些文件' }] };
    loop.noteRequestIn(body.messages);
    loop.noteSent({ round: 1, sentCount: 2, loopCount: 2, body })('m');
    loop.noteUsage({ prompt_tokens: 16000, completion_tokens: 100 });
    loop.atBreakpoint({ kind: 'tool', gateBusy: false });
    for (let i = 0; i < 200 && !rows.some(row => row.type === 'checkpoint'); i++) await new Promise(r => setTimeout(r, 5));
    const saved = fs.readFileSync(path.join(root, 'loop-compaction', 'checkpoints', 'req1-1.md'), 'utf8');
    assert.match(saved, /<\/context_checkpoint>\s+### 工程首页/);
    assert.ok(saved.includes(CHECKPOINT_HEAD));
    assert.match(saved, /#### 已否定\n- 整页重写/);
    assert.match(saved, /#### 未完成 todo\n2\. \[doing\] 补充输入校验/);
    assert.doesNotMatch(saved, /不进方向卡的节/);
    fs.rmSync(root, { recursive: true, force: true });
});
