'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { EventEmitter } = require('node:events');
const ChatCompletionHandler = require('../modules/chatCompletionHandler');
const finalContext = require('../modules/finalContextStore');
const tray = require('../Plugin/MemoryThinkingTray/MemoryThinkingTray');
const injector = require('../Plugin/ContextPresetInjector/ContextPresetInjector');

// Only the model transport and preset storage are fixtures: the real chat handler,
// tray, role divider, budget, final-context snapshot and ToolLoop build the requests.
for (const stream of [false, true])
  test(`上下文预注入 wire 与最终预览一致 (stream=${stream})`, async (t) => {
    const sent = [];
    const upstream = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      sent.push(JSON.parse(Buffer.concat(chunks)));
      if (stream) {
        res.setHeader('content-type', 'text/event-stream');
        res.end(
          'data: ' +
            JSON.stringify({ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }) +
            '\n\ndata: [DONE]\n\n',
        );
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
          }),
        );
      }
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      upstream.closeAllConnections();
      await new Promise((resolve) => upstream.close(resolve));
    });
    const preset = {
      activeId: 'p',
      presets: [
        {
          id: 'p',
          depth: 1,
          messages: [
            { enabled: true, role: 'assistant', content: '示例' },
            { enabled: true, role: 'user', content: '回应' },
          ],
        },
      ],
    };
    let active = preset.presets[0];
    let beforeTray;
    const plugins = new Map([
      [
        'MemoryThinkingTray',
        {
          async processMessages(ms, c) {
            beforeTray?.();
            return tray.processMessages(ms, c);
          },
        },
      ],
      [
        'ContextPresetInjector',
        {
          ...injector,
          getActivePreset: () => active,
        },
      ],
    ]);
    const handler = new ChatCompletionHandler({
      apiUrl: `http://127.0.0.1:${upstream.address().port}`,
      activeRequests: new Map(),
      writeDebugLog: async () => {},
      modelRedirectHandler: { redirectModelForBackend: (m) => m },
      pluginManager: {
        getResolvedPluginConfigValue: () => undefined,
        getIndividualPluginDescriptions: () => new Map(),
        messagePreprocessors: plugins,
        executeMessagePreprocessor: (n, ms, c) => plugins.get(n).processMessages(ms, c),
      },
      enableRoleDivider: true,
      apiRetries: 1,
      apiConnectionTimeoutMs: 3000,
    });
    async function invoke(marker, limit) {
      const req = {
        method: 'POST',
        headers: {},
        socket: { remoteAddress: '127.0.0.1' },
        body: {
          model: 'dialogue-test',
          stream,
          contextTokenLimit: limit,
          messages: [
            {
              role: 'system',
              content: '规则' + marker + '<---VCP记忆思维区Start--->记忆<---VCP记忆思维区End--->',
            },
            { role: 'user', content: '问题' },
          ],
        },
      };
      const res = Object.assign(new EventEmitter(), {
        status(code) {
          this.statusCode = code;
          return this;
        },
        headers: {},
        setHeader(k, v) {
          this.headers[k.toLowerCase()] = v;
        },
        getHeader(k) {
          return this.headers[k.toLowerCase()];
        },
        chunks: [],
        write(frame, cb) {
          this.chunks.push(String(frame));
          cb?.();
          return true;
        },
        end() {
          this.writableEnded = true;
          this.emit('finish');
        },
        json(b) {
          this.body = b;
          this.end();
        },
        send(b) {
          this.json(JSON.parse(b.toString()));
        },
      });
      await handler.handle(req, res);
      return res;
    }
    const first = await invoke('{{VCPContextPreset}}');
    assert.equal(first.statusCode, 200);
    if (stream) {
      assert.match(first.chunks.join(''), /OK/);
      assert.doesNotMatch(first.chunks.join(''), /vcp_incomplete|\[ERROR\]/);
    }
    assert.deepEqual(sent[0]?.messages, [
      { role: 'system', content: '规则' },
      { role: 'user', content: '[系统提示:]\n记忆' },
      { role: 'assistant', content: '示例' },
      { role: 'user', content: '回应' },
      { role: 'user', content: '问题' },
    ]);
    assert.deepEqual(finalContext.getLastFinalContext().body.messages, sent[0].messages);
    await invoke('');
    assert.equal(sent[1].messages.length, 3);
    const saved = process.env.ContextBudgetGuard;
    t.after(() => {
      if (saved === undefined) delete process.env.ContextBudgetGuard;
      else process.env.ContextBudgetGuard = saved;
    });
    preset.presets[0].messages[0].content = 'x'.repeat(3000);
    process.env.ContextBudgetGuard = 'enforce';
    assert.equal((await invoke('{{VCPContextPreset}}', 100)).statusCode, stream ? 200 : 400);
    assert.equal(sent.length, 2);
    process.env.ContextBudgetGuard = 'observe';
    await invoke('{{VCPContextPreset}}', 100);
    assert.equal(sent[2].messages[2].content.length, 3000);
    // Admin saves B after this request starts, but before its sorted plugin stage.
    beforeTray = () => {
      active = { ...active, messages: [{ enabled: true, role: 'assistant', content: 'new' }] };
    };
    await invoke('{{VCPContextPreset}}');
    assert.equal(sent[3].messages[2].content.length, 3000);
    beforeTray = null;
    await invoke('{{VCPContextPreset}}');
    assert.equal(sent[4].messages[2].content, 'new');
    active = { ...active, customRole: 'Narrator', messages: [
      { enabled:true, role:'custom', content:'first custom' },
      { enabled:true, role:'user', content:'unchanged' },
      { enabled:false, role:'custom', content:'disabled' },
      { enabled:true, role:'custom', content:'second custom' },
    ] };
    await invoke('{{VCPContextPreset}}');
    assert.deepEqual(sent[5].messages.slice(2), [
      {role:'Narrator',content:'first custom'}, {role:'user',content:'unchanged'},
      {role:'Narrator',content:'second custom'}, {role:'user',content:'问题'},
    ]);
    assert.deepEqual(finalContext.getLastFinalContext().body.messages, sent[5].messages);
  });
