'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { normalizeToolResultEnvelope } = require('../modules/toolResultNormalizer');
const { MEDIA_ERROR_CODES, createMediaError } = require('../modules/toolCallRecordMedia');
const { WorkflowEngine } = require('../modules/workflowEngine');
const { createWorkflowManagerService } = require('../Plugin/WorkflowManager');

// Minimal valid magic-byte payloads
const PNG_BUF = Buffer.from([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52
]);
const JPEG_BUF = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46]);
const WAV_BUF = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1');
const MP4_BUF = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // ftyp box size 24
  0x69, 0x73, 0x6F, 0x6D, // isom
  0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6F, 0x6D,
  0x69, 0x73, 0x6F, 0x32
]);
const SVG_BUF = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

const PNG_B64 = PNG_BUF.toString('base64');
const JPEG_B64 = JPEG_BUF.toString('base64');
const WAV_B64 = WAV_BUF.toString('base64');
const MP4_B64 = MP4_BUF.toString('base64');
const SVG_B64 = SVG_BUF.toString('base64');

function createPluginRegistry() {
  const plugins = new Map();
  plugins.set('ImageGen', {
    name: 'ImageGen',
    pluginType: 'synchronous',
    capabilities: {
      invocationCommands: [{
        commandIdentifier: 'generate',
        command: 'generate',
        invocation: { routeKey: 'command', command: 'generate', injectCommand: true },
        parameters: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string' },
            ref_image: { type: 'string' },
            images: { type: 'array', items: { type: 'string' } }
          }
        }
      }]
    }
  });
  plugins.set('DailyNote', {
    name: 'DailyNote',
    pluginType: 'synchronous',
    capabilities: {
      invocationCommands: [{
        commandIdentifier: 'create',
        command: 'create',
        invocation: { routeKey: 'command', command: 'create', injectCommand: true },
        parameters: {
          type: 'object',
          required: ['Content'],
          properties: {
            Content: { type: 'string' },
            attachment: { type: 'string' }
          }
        }
      }]
    }
  });
  return { plugins };
}

test('toolResultNormalizer recognizes all 5 Class-A structured media shapes with magic sniffing', () => {
  // Slot 1: image_url (both string & { url }, including FileOperator audio/video reuse)
  const slot1 = normalizeToolResultEnvelope({
    content: [
      { type: 'image_url', image_url: { url: `data:image/png;base64,${WAV_B64}` } },
      { type: 'image_url', image_url: `data:image/jpeg;base64,${MP4_B64}` }
    ]
  });
  assert.equal(slot1.media.length, 2);
  assert.equal(slot1.media[0].type, 'audio');
  assert.equal(slot1.media[0].mime, 'audio/wav');
  assert.equal(slot1.media[1].type, 'video');
  assert.equal(slot1.media[1].mime, 'video/mp4');

  // Top-level object image_url: { url }
  const slot1Top = normalizeToolResultEnvelope({
    image_url: { url: `data:image/png;base64,${PNG_B64}` }
  });
  assert.equal(slot1Top.media.length, 1);
  assert.equal(slot1Top.media[0].type, 'image');
  assert.equal(slot1Top.media[0].mime, 'image/png');

  // Slot 2: MCP { type: 'image'|'audio'|'video', data, mimeType } + spoofed PNG containing SVG
  const slot2 = normalizeToolResultEnvelope([
    { type: 'text', text: 'multimedia ok' },
    { type: 'image', data: SVG_B64, mimeType: 'image/png' },
    { type: 'audio', data: WAV_B64, mimeType: 'audio/wav' },
    { type: 'video', data: MP4_B64, mimeType: 'video/mp4' }
  ]);
  assert.equal(slot2.text, 'multimedia ok');
  assert.equal(slot2.media.length, 3);
  assert.equal(slot2.media[0].type, 'image');
  assert.equal(slot2.media[0].mime, 'image/svg+xml');
  assert.equal(slot2.media[1].type, 'audio');
  assert.equal(slot2.media[1].mime, 'audio/wav');
  assert.equal(slot2.media[2].type, 'video');
  assert.equal(slot2.media[2].mime, 'video/mp4');

  // Slot 3: inline_data & inlineData
  const slot3a = normalizeToolResultEnvelope({
    inline_data: { mime_type: 'image/jpeg', data: JPEG_B64 }
  });
  assert.equal(slot3a.media.length, 1);
  assert.equal(slot3a.media[0].type, 'image');
  assert.equal(slot3a.media[0].mime, 'image/jpeg');

  const slot3b = normalizeToolResultEnvelope({
    content: [{ type: 'text', text: 'gemini' }, { inlineData: { mimeType: 'audio/wav', data: WAV_B64 } }]
  });
  assert.equal(slot3b.media.length, 1);
  assert.equal(slot3b.media[0].type, 'audio');
  assert.equal(slot3b.media[0].mime, 'audio/wav');

  // Slot 4: b64_json (top-level & OpenAI data array)
  const slot4a = normalizeToolResultEnvelope({ b64_json: PNG_B64, output_format: 'png' });
  assert.equal(slot4a.media.length, 1);
  assert.equal(slot4a.media[0].mime, 'image/png');
  assert.equal(slot4a.media[0].url, `data:image/png;base64,${PNG_B64}`);

  const slot4b = normalizeToolResultEnvelope({ data: [{ b64_json: JPEG_B64 }] });
  assert.equal(slot4b.media.length, 1);
  assert.equal(slot4b.media[0].mime, 'image/jpeg');

  // Slot 5: pure scalar full match data URI
  const slot5Scalar = normalizeToolResultEnvelope(`data:image/png;base64,${PNG_B64}`);
  assert.equal(slot5Scalar.media.length, 1);
  assert.equal(slot5Scalar.media[0].mime, 'image/png');

  const slot5Wrapped = normalizeToolResultEnvelope({
    original_plugin_output: `data:audio/wav;base64,${WAV_B64}`
  });
  assert.equal(slot5Wrapped.media.length, 1);
  assert.equal(slot5Wrapped.media[0].type, 'audio');
  assert.equal(slot5Wrapped.media[0].mime, 'audio/wav');

  const slot5Prop = normalizeToolResultEnvelope({ thumbnail: `data:video/mp4;base64,${MP4_B64}` });
  assert.equal(slot5Prop.media.length, 1);
  assert.equal(slot5Prop.media[0].type, 'video');
  assert.equal(slot5Prop.media[0].mime, 'video/mp4');

  // Class B embedded text MUST NOT be falsely extracted as structured media
  const classB = normalizeToolResultEnvelope({
    original_plugin_output: `log: saw literal data:image/png;base64,${PNG_B64} in stdout`
  });
  assert.equal(classB.media.length, 0);

  // Externalized placeholder string MUST NOT be treated as media
  const placeholder = normalizeToolResultEnvelope({
    image_url: { url: '[已外置图片: image/png, 1.2 KB]' }
  });
  assert.equal(placeholder.media.length, 0);
});

test('workflowEngine pinnedSteps light-reads first, selectively hydrates return domain, and propagates standard error codes', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wf-media-pin-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const pluginManager = createPluginRegistry();
  const hydrateCalls = [];

  const records = new Map([
    ['tcr-ok-media', {
      id: 'tcr-ok-media',
      status: 'success',
      success: true,
      hasMultimodal: true,
      returnContent: { content: [{ type: 'image', data: '[已外置图片: image/png, 16 B]', mimeType: 'image/png' }] }
    }],
    ['tcr-call-only', {
      id: 'tcr-call-only',
      status: 'success',
      success: true,
      hasMultimodal: true,
      returnContent: { status: 'success', result: 'plain text result' }
    }],
    ['tcr-failed-media', {
      id: 'tcr-failed-media',
      status: 'failure',
      success: false,
      hasMultimodal: true,
      returnContent: { content: [{ type: 'image', data: '[已外置图片: image/png, 16 B]', mimeType: 'image/png' }] }
    }]
  ]);

  const hydratedPayloads = new Map([
    ['tcr-ok-media', {
      ...records.get('tcr-ok-media'),
      returnContent: { content: [{ type: 'image', data: PNG_B64, mimeType: 'image/png' }] }
    }]
  ]);

  const assets = new Map([
    ['tcr-ok-media', [{ id: 1, recordId: 'tcr-ok-media', field: 'return', slotIndex: 0, jsonPath: '/content/0/data', status: 'stored' }]],
    ['tcr-call-only', [{ id: 2, recordId: 'tcr-call-only', field: 'call', slotIndex: 0, jsonPath: '/arguments/ref_image', status: 'redacted' }]],
    ['tcr-failed-media', [{ id: 3, recordId: 'tcr-failed-media', field: 'return', slotIndex: 0, jsonPath: '/content/0/data', status: 'stored' }]]
  ]);

  const mockStore = {
    getRecordById: (id, opts) => {
      if (opts?.hydrateBlobs) {
        hydrateCalls.push({ id, opts });
        return hydratedPayloads.get(id) || null;
      }
      return records.get(id) || null;
    },
    getAssetsByRecordIds: (ids) => {
      const out = new Map();
      for (const id of ids) {
        if (assets.has(id)) out.set(id, assets.get(id));
      }
      return out;
    }
  };

  const engine = new WorkflowEngine({
    workflowsDir: path.join(tmpDir, 'Workflows'),
    runsDir: path.join(tmpDir, 'Runs'),
    pluginManager,
    recordStore: mockStore
  });

  // 1. Successful return-domain hydration delivers live data URI to downstream step
  const capturedArgs = [];
  engine.toolDispatcher = async (toolName, args) => {
    capturedArgs.push({ toolName, args });
    return { status: 'success', result: `attached:${String(args.attachment).slice(0, 22)}` };
  };

  await engine.saveWorkflow({
    id: 'pin_media_wf',
    name: 'Pin Media Test',
    steps: {
      gen: { op: 'tool', tool: 'ImageGen', command: 'generate', args: { prompt: 'ignored' } },
      save: { op: 'tool', tool: 'DailyNote', command: 'create', args: { Content: 'done', attachment: '$steps.gen.media[0].url' } }
    },
    outputs: { text: '$steps.save.text' }
  });

  const runOk = await engine.runWorkflow('pin_media_wf', {}, {
    pinnedSteps: { gen: 'tcr-ok-media' }
  });
  assert.equal(runOk.status, 'succeeded');
  assert.equal(hydrateCalls.length, 1);
  assert.deepEqual(hydrateCalls[0], {
    id: 'tcr-ok-media',
    opts: { hydrateBlobs: true, hydrateFields: ['return'] }
  });
  assert.equal(capturedArgs[0].args.attachment, `data:image/png;base64,${PNG_B64}`);
  assert.equal(runOk.outputs.text, 'attached:data:image/png;base64,');

  // Persisted snapshot strips data: URIs
  const monthDir = runOk.startedAt.slice(0, 7);
  const savedSnap = JSON.parse(fs.readFileSync(path.join(tmpDir, 'Runs', monthDir, `${runOk.runId}.json`), 'utf8'));
  assert.deepEqual(savedSnap.steps.gen.media, []);

  // 2. Call-only redacted asset MUST NOT trigger return hydration or fail replay
  hydrateCalls.length = 0;
  const callOnlyEnv = engine._resolvePinnedStepEnvelope('gen', 'tcr-call-only');
  assert.equal(callOnlyEnv.ok, true);
  assert.equal(callOnlyEnv.text, 'plain text result');
  assert.equal(hydrateCalls.length, 0);

  // 3. Failed record rejected at light-read stage with ZERO hydrate calls
  hydrateCalls.length = 0;
  assert.throws(
    () => engine._resolvePinnedStepEnvelope('gen', 'tcr-failed-media'),
    (err) => err.code === 'INVALID_FAILED_PIN'
  );
  assert.equal(hydrateCalls.length, 0);

  // 4. All standard media error codes propagate transparently
  for (const code of [
    MEDIA_ERROR_CODES.ASSET_REDACTED,
    MEDIA_ERROR_CODES.ASSET_OVERSIZED,
    MEDIA_ERROR_CODES.ASSET_FAILED,
    MEDIA_ERROR_CODES.BLOB_MISSING,
    MEDIA_ERROR_CODES.HYDRATE_LIMIT_EXCEEDED
  ]) {
    const errEngine = new WorkflowEngine({
      workflowsDir: path.join(tmpDir, 'Workflows'),
      runsDir: path.join(tmpDir, 'Runs'),
      pluginManager,
      recordStore: {
        getRecordById: (id, opts) => {
          if (opts?.hydrateBlobs) {
            throw createMediaError(code, `boom ${code}`);
          }
          return records.get(id) || null;
        },
        getAssetsByRecordIds: () => new Map([
          ['tcr-ok-media', [{ id: 1, recordId: 'tcr-ok-media', field: 'return', slotIndex: 0, jsonPath: '/content/0/data', status: 'stored' }]]
        ])
      }
    });
    assert.throws(
      () => errEngine._resolvePinnedStepEnvelope('gen', 'tcr-ok-media'),
      (err) => err.code === code && err.message.includes(code)
    );
  }

  // 5. Simplified mock without getAssetsByRecordIds still hydrates when hasMultimodal === true
  const simpleHydrateCalls = [];
  const simpleEngine = new WorkflowEngine({
    workflowsDir: path.join(tmpDir, 'Workflows'),
    runsDir: path.join(tmpDir, 'Runs'),
    pluginManager,
    recordStore: {
      getRecordById: (id, opts) => {
        if (opts?.hydrateBlobs) {
          simpleHydrateCalls.push(opts);
          return hydratedPayloads.get(id);
        }
        return records.get(id);
      }
    }
  });
  const simpleEnv = simpleEngine._resolvePinnedStepEnvelope('gen', 'tcr-ok-media');
  assert.equal(simpleHydrateCalls.length, 1);
  assert.equal(simpleEnv.media[0].url, `data:image/png;base64,${PNG_B64}`);
});

test('WorkflowManager DistillFromRecords prevents fake return lineage and avoids call-domain placeholders in defaults', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wf-media-distill-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const pluginManager = createPluginRegistry();
  const placeholderImg = '[已外置图片: image/png, 1.0 KB]';
  const placeholderRedacted = '[已脱敏多媒体: image/jpeg]';

  const records = new Map([
    ['tcr-d1', {
      id: 'tcr-d1',
      toolName: 'ImageGen',
      callerSignature: 'Nova',
      startedAt: '2027-01-01T10:00:00.000Z',
      status: 'success',
      success: true,
      hasMultimodal: true,
      callContent: {
        tool_name: 'ImageGen',
        arguments: {
          command: 'generate',
          maid: 'Nova',
          prompt: 'draw a glowing cat',
          ref_image: placeholderImg,
          images: [placeholderRedacted]
        }
      },
      returnContent: {
        content: [
          { type: 'text', text: 'GEN_REAL_SUMMARY_ABC123' },
          { type: 'image', data: placeholderImg, mimeType: 'image/png' }
        ],
        result: placeholderRedacted
      }
    }],
    ['tcr-d2', {
      id: 'tcr-d2',
      toolName: 'DailyNote',
      callerSignature: 'Nova',
      startedAt: '2027-01-01T10:00:05.000Z',
      status: 'success',
      success: true,
      hasMultimodal: true,
      callContent: {
        tool_name: 'DailyNote',
        arguments: {
          command: 'create',
          maid: 'Nova',
          // Contains real text from step1 (SHOULD stitch) AND exact placeholder text from step1 (MUST NOT stitch)
          Content: `Note: GEN_REAL_SUMMARY_ABC123 / literal=${placeholderImg} / r=${placeholderRedacted}`,
          attachment: placeholderImg
        }
      },
      returnContent: { status: 'success', result: 'saved' }
    }]
  ]);

  const assetMap = new Map([
    ['tcr-d1', [
      { id: 1, recordId: 'tcr-d1', field: 'call', slotIndex: 0, jsonPath: '/arguments/ref_image', status: 'stored', mime: 'image/png', mediaKind: 'image' },
      { id: 2, recordId: 'tcr-d1', field: 'call', slotIndex: 1, jsonPath: '/arguments/images/0', status: 'redacted', mime: 'image/jpeg', mediaKind: 'image' },
      { id: 3, recordId: 'tcr-d1', field: 'return', slotIndex: 0, jsonPath: '/content/1/data', status: 'stored', mime: 'image/png', mediaKind: 'image' },
      { id: 4, recordId: 'tcr-d1', field: 'return', slotIndex: 1, jsonPath: '/result', status: 'redacted', mime: 'image/jpeg', mediaKind: 'image' }
    ]],
    ['tcr-d2', [
      { id: 5, recordId: 'tcr-d2', field: 'call', slotIndex: 0, jsonPath: '/arguments/attachment', status: 'stored', mime: 'image/png', mediaKind: 'image' }
    ]]
  ]);

  const mockStore = {
    getRecordsByIds: (ids) => ids.map(id => records.get(id)).filter(Boolean),
    getAssetsByRecordIds: (ids) => {
      const out = new Map();
      for (const id of ids) {
        if (assetMap.has(id)) out.set(id, assetMap.get(id));
      }
      return out;
    }
  };

  const engine = new WorkflowEngine({
    workflowsDir: path.join(tmpDir, 'Workflows'),
    runsDir: path.join(tmpDir, 'Runs'),
    pluginManager,
    recordStore: mockStore
  });
  const service = createWorkflowManagerService({
    workflowEngine: engine,
    pluginManager,
    recordStore: mockStore
  });

  const res = await service.processToolCall({
    command: 'DistillFromRecords',
    workflowId: 'media_distill_safe',
    name: '安全多模态蒸馏',
    recordIds: ['tcr-d1', 'tcr-d2']
  });

  assert.equal(res.status, 'success');
  const props = res.definition.inputsSchema.properties;

  // Normal scalar parameter keeps its default cleanly
  assert.equal(props.prompt.type, 'string');
  assert.equal(props.prompt.default, 'draw a glowing cat');

  // Externalized call-domain parameters become required runtime inputs WITHOUT defaults
  assert.equal(props.ref_image.type, 'string');
  assert.equal(Object.hasOwn(props.ref_image, 'default'), false);
  assert.equal(res.definition.steps.step1_image_gen.args.ref_image, '$inputs.ref_image');

  assert.equal(props.images.type, 'array');
  assert.equal(Object.hasOwn(props.images, 'default'), false);
  assert.equal(res.definition.steps.step1_image_gen.args.images, '$inputs.images');

  assert.equal(props.attachment.type, 'string');
  assert.equal(Object.hasOwn(props.attachment, 'default'), false);
  assert.equal(res.definition.steps.step2_daily_note.args.attachment, '$inputs.attachment');

  assert.ok(res.definition.inputsSchema.required.includes('ref_image'));
  assert.ok(res.definition.inputsSchema.required.includes('images'));
  assert.ok(res.definition.inputsSchema.required.includes('attachment'));

  // Genuine text lineage still stitched, while stripped placeholders produced NO fake links
  const step2Content = res.definition.steps.step2_daily_note.args.Content;
  assert.equal(
    step2Content,
    `Note: {{$steps.step1_image_gen.text}} / literal=${placeholderImg} / r=${placeholderRedacted}`
  );
  assert.equal(res.stitchedLinks.length, 1);
  assert.equal(res.stitchedLinks[0].expression, `Note: {{$steps.step1_image_gen.text}} / literal=${placeholderImg} / r=${placeholderRedacted}`);
});

test('WorkflowManager DistillFromRecords strips root-level and oversized/failed return placeholders', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wf-media-root-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));

  const pluginManager = createPluginRegistry();
  const oversizedPlaceholder = '[超限未外置多媒体: image/png, 12.00 MB]';
  const failedPlaceholder = '[多媒体外置失败已省略: image/png]';

  const records = new Map([
    ['tcr-r1', {
      id: 'tcr-r1',
      toolName: 'ImageGen',
      startedAt: '2027-01-01T11:00:00.000Z',
      status: 'success',
      success: true,
      callContent: { tool_name: 'ImageGen', arguments: { command: 'generate', prompt: 'big' } },
      returnContent: oversizedPlaceholder
    }],
    ['tcr-r2', {
      id: 'tcr-r2',
      toolName: 'ImageGen',
      startedAt: '2027-01-01T11:00:02.000Z',
      status: 'success',
      success: true,
      callContent: { tool_name: 'ImageGen', arguments: { command: 'generate', prompt: failedPlaceholder } },
      returnContent: { result: failedPlaceholder }
    }],
    ['tcr-r3', {
      id: 'tcr-r3',
      toolName: 'DailyNote',
      startedAt: '2027-01-01T11:00:04.000Z',
      status: 'success',
      success: true,
      callContent: {
        tool_name: 'DailyNote',
        arguments: { command: 'create', Content: `${oversizedPlaceholder} & ${failedPlaceholder}` }
      },
      returnContent: { result: 'ok' }
    }]
  ]);

  const assetMap = new Map([
    ['tcr-r1', [{ id: 1, recordId: 'tcr-r1', field: 'return', slotIndex: 0, jsonPath: '', status: 'oversized', mime: 'image/png', mediaKind: 'image' }]],
    ['tcr-r2', [{ id: 2, recordId: 'tcr-r2', field: 'return', slotIndex: 0, jsonPath: '/result', status: 'failed', mime: 'image/png', mediaKind: 'image' }]]
  ]);

  const mockStore = {
    getRecordsByIds: (ids) => ids.map(id => records.get(id)).filter(Boolean),
    getAssetsByRecordIds: (ids) => {
      const out = new Map();
      for (const id of ids) {
        if (assetMap.has(id)) out.set(id, assetMap.get(id));
      }
      return out;
    }
  };

  const engine = new WorkflowEngine({
    workflowsDir: path.join(tmpDir, 'Workflows'),
    runsDir: path.join(tmpDir, 'Runs'),
    pluginManager,
    recordStore: mockStore
  });
  const service = createWorkflowManagerService({
    workflowEngine: engine,
    pluginManager,
    recordStore: mockStore
  });

  const res = await service.processToolCall({
    command: 'DistillFromRecords',
    workflowId: 'no_fake_lineage',
    name: '无假血缘测试',
    recordIds: ['tcr-r1', 'tcr-r2', 'tcr-r3']
  });

  assert.equal(res.status, 'success');
  assert.deepEqual(res.stitchedLinks, [], 'Oversized/failed placeholders must never stitch fake lineage');
});

test('self-review regressions: normalizer stringified arrays/unpadded b64/html spoof, workflow empty hydration, JSON-string return lineage', async (t) => {
  // 1. JSON-stringified structured content array & original_plugin_output JSON array
  const pngB64 = PNG_B64;
  const fromJsonArray = normalizeToolResultEnvelope(JSON.stringify([{ type: 'image', data: pngB64 }]));
  assert.equal(fromJsonArray.media.length, 1);
  assert.equal(fromJsonArray.media[0].mime, 'image/png');

  const fromOriginalArray = normalizeToolResultEnvelope({
    original_plugin_output: JSON.stringify([{ b64_json: pngB64 }])
  });
  assert.equal(fromOriginalArray.media.length, 1);
  assert.equal(fromOriginalArray.media[0].mime, 'image/png');

  // 2. Short unpadded base64 preserves trailing decoded bytes (BM = BMP magic)
  const unpaddedBmp = normalizeToolResultEnvelope([{ type: 'image', data: 'Qk0' }]);
  assert.equal(unpaddedBmp.media.length, 1);
  assert.equal(unpaddedBmp.media[0].mime, 'image/bmp');

  // 3. HTML/XML payload is blocked both with declared image/* MIME and without declaredMime (b64_json/MCP)
  const htmlB64 = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
  const spoofedHtml = `data:image/png;base64,${htmlB64}`;
  const xmlB64 = Buffer.from('<?xml version="1.0"?><x/>').toString('base64');
  const blocked = normalizeToolResultEnvelope({ image_url: spoofedHtml });
  assert.equal(blocked.media.length, 0);
  assert.equal(normalizeToolResultEnvelope({ b64_json: htmlB64 }).media.length, 0);
  assert.equal(normalizeToolResultEnvelope([{ type: 'image', data: htmlB64 }]).media.length, 0);
  assert.equal(normalizeToolResultEnvelope({ b64_json: xmlB64 }).media.length, 0);
  assert.equal(normalizeToolResultEnvelope({ image_url: `data:image/png;base64,${xmlB64}` }).media.length, 0);
  assert.equal(normalizeToolResultEnvelope({ image_url: `data:image/bmp;base64,${xmlB64}` }).media.length, 0);

  // 4. Empty returnContent returned after hydration throws PIN_EMPTY_PAYLOAD instead of false ok=true
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-selfreview-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const emptyHydrateStore = {
    getRecordById: (id, opts) => {
      if (opts?.hydrateBlobs) {
        return { id, toolName: 'ImageGen', status: 'success', success: true, hasMultimodal: true, returnContent: null };
      }
      return { id, toolName: 'ImageGen', status: 'success', success: true, hasMultimodal: true, returnContent: { image_url: '[已外置图片: image/png, 1.0 KB]' } };
    },
    getAssetsByRecordIds: () => new Map([
      ['tcr-empty', [{ id: 1, recordId: 'tcr-empty', field: 'return', slotIndex: 0, jsonPath: '/image_url', status: 'stored', mime: 'image/png', mediaKind: 'image' }]]
    ])
  };
  const pluginManager = createPluginRegistry();
  const emptyEngine = new WorkflowEngine({
    workflowsDir: path.join(tmpDir, 'Workflows'),
    runsDir: path.join(tmpDir, 'Runs'),
    pluginManager,
    recordStore: emptyHydrateStore
  });
  assert.throws(
    () => emptyEngine._resolvePinnedStepEnvelope('step1', 'tcr-empty'),
    (err) => err.code === 'PIN_EMPTY_PAYLOAD'
  );

  // 5. JSON-stringified returnContent placeholder is stripped before lineage indexing
  const placeholder = '[已外置图片: image/png, 1.0 KB]';
  const records = new Map([
    ['tcr-js1', {
      id: 'tcr-js1',
      toolName: 'ImageGen',
      startedAt: '2027-01-01T12:00:00.000Z',
      status: 'success',
      success: true,
      callContent: { tool_name: 'ImageGen', arguments: { command: 'generate', prompt: 'one' } },
      returnContent: JSON.stringify({ image_url: placeholder, note: 'ok' })
    }],
    ['tcr-js2', {
      id: 'tcr-js2',
      toolName: 'DailyNote',
      startedAt: '2027-01-01T12:00:02.000Z',
      status: 'success',
      success: true,
      callContent: { tool_name: 'DailyNote', arguments: { command: 'create', Content: placeholder } },
      returnContent: { result: 'ok' }
    }]
  ]);
  const lineageStore = {
    getRecordsByIds: (ids) => ids.map(id => records.get(id)).filter(Boolean),
    getAssetsByRecordIds: () => new Map([
      ['tcr-js1', [{ id: 1, recordId: 'tcr-js1', field: 'return', slotIndex: 0, jsonPath: '/image_url', status: 'stored', mime: 'image/png', mediaKind: 'image' }]]
    ])
  };
  const service = createWorkflowManagerService({
    workflowEngine: new WorkflowEngine({
      workflowsDir: path.join(tmpDir, 'Workflows2'),
      runsDir: path.join(tmpDir, 'Runs2'),
      pluginManager,
      recordStore: lineageStore
    }),
    pluginManager,
    recordStore: lineageStore
  });
  const distilled = await service.processToolCall({
    command: 'DistillFromRecords',
    workflowId: 'json_str_return_no_fake_lineage',
    name: 'JSON字符串防假血缘',
    recordIds: ['tcr-js1', 'tcr-js2']
  });
  assert.equal(distilled.status, 'success');
  assert.deepEqual(distilled.stitchedLinks, []);
});
