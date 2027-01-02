'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const ChatCompletionHandler = require('../modules/chatCompletionHandler');
const toolCallRecordStore = require('../modules/toolCallRecordStore');

test.after(() => {
  toolCallRecordStore.shutdown();
});

async function startServer(listener) {
  const server = http.createServer((req, res) => {
    res.setHeader('Connection', 'close');
    return listener(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

function createMockImageProcessor(transcriptMap = {}) {
  let calls = 0;
  return {
    get calls() { return calls; },
    processMessages: async (messages) => {
      calls++;
      const out = JSON.parse(JSON.stringify(messages));
      for (const msg of out) {
        if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
        const mediaUrls = [];
        const rest = [];
        for (const p of msg.content) {
          if (p?.type === 'image_url' && /^data:(image|audio|video)\/[^;]+;base64,/i.test(p.image_url?.url)) {
            mediaUrls.push(p.image_url.url);
          } else {
            rest.push(p);
          }
        }
        if (mediaUrls.length === 0) continue;
        const lines = mediaUrls.map((u, idx) => {
          const matched = Object.entries(transcriptMap).find(([prefix]) => u.includes(prefix));
          return `[MULTIMODAL_DATA_${idx + 1}_Info: ${matched ? matched[1] : '默认多模态缓存转写文本'}]`;
        });
        let textPart = rest.find(p => p.type === 'text');
        if (!textPart) {
          textPart = { type: 'text', text: '' };
          rest.unshift(textPart);
        }
        textPart.text = (textPart.text ? textPart.text.trim() + '\n' : '') +
          `<VCP_MULTIMODAL_INFO>\n[多模态数据信息已提取:]\n${lines.join('\n')}\n</VCP_MULTIMODAL_INFO>`;
        msg.content = rest;
      }
      return out;
    }
  };
}

test('#860 (TF+ reuse): {{TransBase64+}} keeps <VCP_MULTIMODAL_INFO> on historical >2MB audio while restoring current-turn live audio and historical images', async () => {
  const prevLimit = process.env.HeavyInlineMediaBase64Chars;
  process.env.HeavyInlineMediaBase64Chars = '1024'; // 1KB threshold for fast unit test
  try {
    const bigOldWav = 'data:audio/wav;base64,' + 'A'.repeat(2048);
    const smallOldPng = 'data:image/png;base64,' + 'P'.repeat(128);
    const bigCurrentWav = 'data:audio/wav;base64,' + 'C'.repeat(2048);

    const upstreamBodies = [];
    const upstream = await startServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'cmpl-1',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: '收到两轮语音' }, finish_reason: 'stop' }]
      }));
    });

    const mockImageProcessor = createMockImageProcessor({
      AAAA: '第一轮历史录音完整转写：请帮我检查网关配置',
      CCCC: '当前最新录音完整转写：现在开始执行第二步'
    });

    const handler = new ChatCompletionHandler({
      apiUrl: `http://127.0.0.1:${upstream.port}`,
      apiKey: 'test-k',
      activeRequests: new Map(),
      webSocketServer: { broadcast: () => {}, pushVcpInfo: () => {} },
      writeDebugLog: async () => {},
      writeChatLog: () => {},
      pluginManager: {
        preprocessorOrder: ['ImageProcessor'],
        messagePreprocessors: new Map([['ImageProcessor', mockImageProcessor]]),
        executeMessagePreprocessor: (name, msgs, cfg) => mockImageProcessor.processMessages(msgs, cfg),
        getIndividualPluginDescriptions: () => new Map(),
        getResolvedPluginConfigValue: () => undefined
      },
      modelRedirectHandler: { redirectModelForBackend: m => m },
      apiRetries: 1,
      apiRetryDelay: 5
    });

    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.post('/v1/chat/completions', (req, res) => handler.handle(req, res));
    const vcp = await startServer(app);

    try {
      const resp = await fetch(`http://127.0.0.1:${vcp.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-2.5-pro',
          stream: false,
          messages: [
            { role: 'system', content: '系统指令 {{TransBase64+}}' },
            {
              role: 'user',
              content: [
                { type: 'text', text: '上一轮带语音与小图' },
                { type: 'image_url', image_url: { url: bigOldWav } },
                { type: 'image_url', image_url: { url: smallOldPng } }
              ]
            },
            { role: 'assistant', content: '好的，第一轮已处理' },
            {
              role: 'user',
              content: [
                { type: 'text', text: '本轮最新语音' },
                { type: 'image_url', image_url: { url: bigCurrentWav } }
              ]
            }
          ]
        })
      });
      assert.equal(resp.status, 200);
      assert.equal(upstreamBodies.length, 1);

      const sentMsgs = upstreamBodies[0].messages;
      const histUser = sentMsgs[1];
      const currUser = sentMsgs[3];
      const histSerialized = JSON.stringify(histUser);
      const currSerialized = JSON.stringify(currUser);

      // Historical turn: >2MB WAV is NOT re-restored, its <VCP_MULTIMODAL_INFO> transcript IS preserved, and small PNG IS restored!
      assert.doesNotMatch(histSerialized, /data:audio\/wav;base64,AAAA/);
      assert.match(histSerialized, /<VCP_MULTIMODAL_INFO>[\s\S]*第一轮历史录音完整转写/);
      assert.match(histSerialized, /data:image\/png;base64,PPPP/);

      // Current turn: live >2MB WAV IS restored for native multimodal Gemini and intermediate <VCP_MULTIMODAL_INFO> is cleaned!
      assert.match(currSerialized, /data:audio\/wav;base64,CCCC/);
      assert.doesNotMatch(currSerialized, /<VCP_MULTIMODAL_INFO>/);
    } finally {
      await vcp.close();
      await upstream.close();
    }
  } finally {
    if (prevLimit === undefined) delete process.env.HeavyInlineMediaBase64Chars;
    else process.env.HeavyInlineMediaBase64Chars = prevLimit;
  }
});

test('#860 & #821 (TF+ reuse): tool continuation folds consumed >2MB audio via ImageProcessor, and model fallback translates incompatible media via TF+ / converts input_audio for OpenAI audio routes', async () => {
  const prevLimit = process.env.HeavyInlineMediaBase64Chars;
  process.env.HeavyInlineMediaBase64Chars = '1024';
  try {
    const bigWav = 'data:audio/wav;base64,' + 'W'.repeat(2048);
    const smallPng = 'data:image/png;base64,' + 'I'.repeat(128);
    const upstreamHits = [];
    let scenario = 'tool_loop_folding';

    const upstream = await startServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamHits.push(body);

      if (scenario === 'tool_loop_folding') {
        if (upstreamHits.length === 1) {
          // Hop 1: Gemini receives raw WAV and calls EchoTool
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            id: 'hop-1',
            model: body.model,
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: '先查一下工具\n<<<[TOOL_REQUEST]>>>\ntool_name:「始」EchoTool「末」\n<<<[END_TOOL_REQUEST]>>>'
              },
              finish_reason: 'stop'
            }]
          }));
          return;
        }
        // Hop 2: Consumed >2MB WAV in messages[0] must now be folded into <VCP_MULTIMODAL_INFO> via ImageProcessor!
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'hop-2',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: '工具执行完毕' }, finish_reason: 'stop' }]
        }));
        return;
      }

      if (scenario === 'fallback_to_text_and_audio_models') {
        if (body.model === 'gemini-primary') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'gemini overloaded' } }));
          return;
        }
        if (body.model === 'gpt-4o-audio-preview') {
          // OpenAI audio route receives standard input_audio, then fails 503 to test 3rd hop text-only DeepSeek!
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'audio model busy' } }));
          return;
        }
        // 3rd candidate: deepseek-text-only (in multiModalForceTranslateModels) receives <VCP_MULTIMODAL_INFO> for BOTH audio and image!
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'fallback-ok',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: '备援纯文本模型已基于转写回复' }, finish_reason: 'stop' }]
        }));
      }
    });

    const mockImageProcessor = createMockImageProcessor({
      WWWW: '录音转写正文：查询今日服务器负载',
      IIII: '截图转写正文：CPU 使用率 42%'
    });

    const fakePluginManager = {
      preprocessorOrder: ['ImageProcessor'],
      messagePreprocessors: new Map([['ImageProcessor', mockImageProcessor]]),
      executeMessagePreprocessor: (_name, msgs, cfg) => mockImageProcessor.processMessages(msgs, cfg),
      getIndividualPluginDescriptions: () => new Map(),
      getResolvedPluginConfigValue: () => undefined,
      webSocketServer: { broadcast: () => {}, pushVcpInfo: () => {} },
      getVCPLogFunctions: () => ({ pushVcpInfo: () => {} }),
      getPlugin: (name) => name === 'EchoTool' ? { name: 'EchoTool', type: 'synchronous' } : null,
      processToolCall: async () => ({ content: [{ type: 'text', text: 'LOAD_OK_42' }] })
    };

    const handler = new ChatCompletionHandler({
      apiUrl: `http://127.0.0.1:${upstream.port}`,
      apiKey: 'test-k',
      activeRequests: new Map(),
      webSocketServer: { broadcast: () => {}, pushVcpInfo: () => {} },
      writeDebugLog: async () => {},
      writeChatLog: () => {},
      pluginManager: fakePluginManager,
      modelRedirectHandler: { redirectModelForBackend: m => m },
      multiModalForceTranslateModels: ['deepseek-text-only'],
      semanticModelRouter: {
        isRoutingModel: m => m === 'auto-multimedia-route',
        resolveRoute: async () => ({
          active: true,
          selectedModel: 'gemini-primary',
          candidates: ['gemini-primary', 'gpt-4o-audio-preview', 'deepseek-text-only']
        })
      },
      apiRetries: 3,
      apiRetryDelay: 5
    });

    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.post('/v1/chat/completions', (req, res) => handler.handle(req, res));
    const vcp = await startServer(app);

    try {
      // 1. Multi-round tool continuation folding via ImageProcessor
      const r1 = await fetch(`http://127.0.0.1:${vcp.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini-2.5-pro',
          stream: false,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: '帮我听录音并查负载' },
              { type: 'image_url', image_url: { url: bigWav } },
              { type: 'image_url', image_url: { url: smallPng } }
            ]
          }]
        })
      });
      assert.equal(r1.status, 200);
      assert.equal(upstreamHits.length, 2);
      // Hop 1 sent raw audio
      assert.match(JSON.stringify(upstreamHits[0].messages[0]), /data:audio\/wav;base64,WWWW/);
      // Hop 2 folded consumed >2MB audio into <VCP_MULTIMODAL_INFO> via ImageProcessor while keeping small PNG!
      const hop2Msg0 = JSON.stringify(upstreamHits[1].messages[0]);
      assert.doesNotMatch(hop2Msg0, /data:audio\/wav;base64,WWWW/);
      assert.match(hop2Msg0, /<VCP_MULTIMODAL_INFO>[\s\S]*查询今日服务器负载/);
      assert.match(hop2Msg0, /data:image\/png;base64,IIII/);

      // 2. Fallback chain: gemini-primary (raw data:audio/wav) -> gpt-4o-audio-preview (input_audio) -> deepseek-text-only (<VCP_MULTIMODAL_INFO> for all media)
      upstreamHits.length = 0;
      scenario = 'fallback_to_text_and_audio_models';
      const r2 = await fetch(`http://127.0.0.1:${vcp.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'auto-multimedia-route',
          stream: false,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: '综合分析语音和截图' },
              { type: 'image_url', image_url: { url: bigWav } },
              { type: 'image_url', image_url: { url: smallPng } }
            ]
          }]
        })
      });
      assert.equal(r2.status, 200);
      assert.deepEqual(upstreamHits.map(h => h.model), ['gemini-primary', 'gpt-4o-audio-preview', 'deepseek-text-only']);

      // Attempt 1 (gemini-primary): raw image_url
      assert.match(JSON.stringify(upstreamHits[0].messages[0]), /data:audio\/wav;base64,WWWW/);
      // Attempt 2 (gpt-4o-audio-preview): audio converted to standard input_audio, image kept as image_url (#821)
      const audioAttemptParts = upstreamHits[1].messages[0].content;
      assert.ok(audioAttemptParts.some(p => p.type === 'input_audio' && p.input_audio.format === 'wav'));
      assert.ok(audioAttemptParts.some(p => p.type === 'image_url'));
      // Attempt 3 (deepseek-text-only): ALL media translated via ImageProcessor into <VCP_MULTIMODAL_INFO>, zero image_url left (#860)
      const textAttemptMsg = JSON.stringify(upstreamHits[2].messages[0]);
      assert.doesNotMatch(textAttemptMsg, /data:audio\/wav|data:image\/png/);
      assert.match(textAttemptMsg, /<VCP_MULTIMODAL_INFO>[\s\S]*查询今日服务器负载/);
      assert.match(textAttemptMsg, /CPU 使用率 42%/);
    } finally {
      await vcp.close();
      await upstream.close();
    }
  } finally {
    if (prevLimit === undefined) delete process.env.HeavyInlineMediaBase64Chars;
    else process.env.HeavyInlineMediaBase64Chars = prevLimit;
  }
});
