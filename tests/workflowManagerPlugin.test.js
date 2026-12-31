'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const workflowManagerManifest = require('../Plugin/WorkflowManager/plugin-manifest.json');
const { createWorkflowManagerService } = require('../Plugin/WorkflowManager');
const { compileInfPlugin } = require('../modules/manifestContractCompiler');
const { buildHumanToolCatalog } = require('../modules/humanCatalogBuilder');
const { WorkflowEngine } = require('../modules/workflowEngine');

function createMockPluginRegistry() {
    const plugins = new Map();
    plugins.set('WorkflowManager', workflowManagerManifest);
    plugins.set('BilibiliFetch', {
        name: 'BilibiliFetch',
        displayName: 'B站解析',
        pluginType: 'synchronous',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'fetch_video',
                command: 'fetch_video',
                shortDescription: '解析B站视频字幕与摘要',
                invocation: { routeKey: 'command', command: 'fetch_video', injectCommand: true },
                parameters: {
                    type: 'object',
                    required: ['url'],
                    properties: {
                        url: { type: 'string', description: '视频链接或BV号' }
                    }
                }
            }]
        }
    });
    plugins.set('DailyNote', {
        name: 'DailyNote',
        displayName: '日记系统',
        pluginType: 'hybridservice',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'create',
                command: 'create',
                shortDescription: '创建日记条目',
                invocation: { routeKey: 'command', command: 'create', injectCommand: true },
                parameters: {
                    type: 'object',
                    required: ['maid', 'Date', 'Content'],
                    properties: {
                        maid: { type: 'string', description: '目标角色日记本' },
                        Date: { type: 'string', description: 'YYYY-MM-DD' },
                        Content: { type: 'string', description: '日记正文' },
                        folder: { type: 'string', description: '分类目录' }
                    }
                }
            }]
        }
    });
    return { plugins };
}

test('WorkflowManager manifest passes Inf contract compilation & SSOT human catalog generation cleanly', () => {
    assert.equal(workflowManagerManifest.pluginType, 'hybridservice');
    assert.equal(workflowManagerManifest.communication?.protocol, 'direct');

    const compiled = compileInfPlugin(workflowManagerManifest);
    assert.ok(compiled);
    assert.equal(compiled.commands.length, 8);
    assert.doesNotMatch(compiled.infText, /命令:\s*N\/A/);
    assert.doesNotMatch(compiled.infText, /\{\{/);
    assert.match(compiled.infText, /ListWorkflows\(/);
    assert.match(compiled.infText, /ListRecentRecords\(/);
    assert.match(compiled.infText, /DistillFromRecords\(workflowId:string, name:string, recordIds\?:string\[\]/);

    const catalog = buildHumanToolCatalog({ pluginManager: createMockPluginRegistry() });
    const wfTool = catalog.tools.find(t => t.name === 'WorkflowManager');
    assert.ok(wfTool, 'WorkflowManager appears in HumanToolBox V2 SSOT catalog');
    assert.equal(wfTool.commands.length, 8);
});

test('WorkflowManager rejects cyclic, unknown-plugin, and missing-required-arg workflows at SaveWorkflow gate', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wf-mgr-gate-'));
    t.after(async () => {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const workflowsDir = path.join(tmpDir, 'Workflows');
    const runsDir = path.join(tmpDir, 'Runs');
    const pluginManager = createMockPluginRegistry();
    const engine = new WorkflowEngine({ workflowsDir, runsDir, pluginManager });
    const service = createWorkflowManagerService({ workflowEngine: engine, pluginManager });

    // 1. Unknown plugin
    const resUnknown = await service.processToolCall({
        command: 'SaveWorkflow',
        definition: {
            id: 'bad_plugin_wf',
            name: '未知工具流',
            steps: [{ id: 's1', op: 'tool', tool: 'NonExistentPlugin', args: {} }]
        }
    });
    assert.equal(resUnknown.status, 'error');
    assert.equal(resUnknown.code, 'WORKFLOW_VALIDATION_FAILED');
    assert.ok(resUnknown.errors.some(e => e.includes('NonExistentPlugin')));

    // 2. Missing required argument 'url' on BilibiliFetch
    const resMissingArg = await service.processToolCall({
        command: 'SaveWorkflow',
        definition: {
            id: 'missing_arg_wf',
            name: '缺参流',
            steps: [{ id: 's1', op: 'tool', tool: 'BilibiliFetch', command: 'fetch_video', args: {} }]
        }
    });
    assert.equal(resMissingArg.status, 'error');
    assert.ok(resMissingArg.errors.some(e => e.includes('missing required argument "url"')));

    // 3. Three-node cycle (a -> b -> c -> a)
    const resCycle = await service.processToolCall({
        command: 'SaveWorkflow',
        definition: {
            id: 'cycle_wf',
            name: '环路流',
            steps: [
                { id: 'a', op: 'transform', transformOp: 'template', input: '$steps.c.text', template: '{{$value}}' },
                { id: 'b', op: 'transform', transformOp: 'template', input: '$steps.a.text', template: '{{$value}}' },
                { id: 'c', op: 'transform', transformOp: 'template', input: '$steps.b.text', template: '{{$value}}' }
            ]
        }
    });
    assert.equal(resCycle.status, 'error');
    assert.ok(resCycle.errors.some(e => /Circular dependency/i.test(e)));
    assert.equal(fs.existsSync(workflowsDir), false, 'Invalid workflows must never write dirty files to disk');
});

test('WorkflowManager DistillFromRecords stitches real SQLite tcr-* lineage and replays with Pin-Data', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wf-mgr-distill-'));
    t.after(async () => {
        await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const pluginManager = createMockPluginRegistry();
    const dispatchedCalls = [];

    // Real toolCallRecordStore rowToRecord shape: { id, toolName, startedAt, status: 'success', success: true, callContent: { tool_name, arguments }, returnContent }
    const sqliteLikeRecords = new Map([
        ['tcr-20261226-001', {
            id: 'tcr-20261226-001',
            toolName: 'BilibiliFetch',
            callerSignature: 'Tester',
            startedAt: '2026-12-26T22:00:00.000Z',
            status: 'success',
            success: true,
            callContent: {
                tool_name: 'BilibiliFetch',
                arguments: {
                    river_context: ['legacy-injected-history'],
                    command: 'fetch_video',
                    maid: 'Tester',
                    url: 'https://www.bilibili.com/video/BV1first'
                }
            },
            returnContent: {
                status: 'success',
                result: '【B站精粹】提花织布机与确定性DAG状态机解析'
            }
        }],
        ['tcr-20261226-002', {
            id: 'tcr-20261226-002',
            toolName: 'DailyNote',
            callerSignature: 'Tester',
            startedAt: '2026-12-26T22:00:05.000Z',
            status: 'success',
            success: true,
            callContent: {
                tool_name: 'DailyNote',
                arguments: {
                    command: 'create',
                    maid: '程宸Cod',
                    folder: '程宸Cod的华空城审计',
                    Date: '2026-12-26',
                    Content: '[22:00] 观看记录：【B站精粹】提花织布机与确定性DAG状态机解析'
                }
            },
            returnContent: {
                status: 'success',
                result: '日记已写入 程宸Cod的华空城审计'
            }
        }]
    ]);

    const mockRecordStore = {
        getRecordById: (id) => sqliteLikeRecords.get(id) || null,
        getRecordsByIds: (ids) => ids.map(id => sqliteLikeRecords.get(id)).filter(Boolean)
    };

    const engine = new WorkflowEngine({
        workflowsDir: path.join(tmpDir, 'Workflows'),
        runsDir: path.join(tmpDir, 'Runs'),
        pluginManager,
        recordStore: mockRecordStore,
        toolDispatcher: async (toolName, args) => {
            dispatchedCalls.push({ toolName, args });
            if (toolName === 'BilibiliFetch') {
                return { status: 'success', result: `【新视频摘要】来自 ${args.url}` };
            }
            if (toolName === 'DailyNote') {
                return { status: 'success', result: `已归档至 ${args.maid}: ${args.Content}` };
            }
            return { status: 'success', result: 'ok' };
        }
    });

    const service = createWorkflowManagerService({
        workflowEngine: engine,
        pluginManager,
        recordStore: mockRecordStore
    });

    // 1. Distill & save directly from tcr-* records
    const distilled = await service.processToolCall({
        command: 'DistillFromRecords',
        workflowId: 'bili_to_cod_diary',
        name: 'B站视频摘要入记',
        recordIds: ['tcr-20261226-001', 'tcr-20261226-002'],
        save: true
    });

    assert.equal(distilled.status, 'success');
    assert.equal(distilled.saved, true);
    assert.deepEqual(distilled.layers, [['step1_bilibili_fetch'], ['step2_daily_note']]);

    const step1 = distilled.definition.steps.step1_bilibili_fetch;
    const step2 = distilled.definition.steps.step2_daily_note;
    assert.equal(step1.args.url, '$inputs.url', 'First step external url promoted to $inputs.url');
    assert.equal(Object.hasOwn(step1.args, 'maid'), false, 'Implicit caller maid stripped from ordinary tool step');
    assert.equal(Object.hasOwn(step1.args, 'river_context'), false);
    assert.equal(step2.args.maid, '程宸Cod', 'Explicit target maid preserved on DailyNote step');
    assert.equal(
        step2.args.Content,
        '[22:00] 观看记录：{{$steps.step1_bilibili_fetch.text}}',
        'Substring lineage stitched to upstream $steps.step1_bilibili_fetch.text'
    );

    // 2. Run distilled workflow with fresh input
    const runFresh = await service.processToolCall({
        command: 'RunWorkflow',
        workflowId: 'bili_to_cod_diary',
        inputs: { url: 'https://www.bilibili.com/video/BV2second' }
    });
    assert.equal(runFresh.status, 'success');
    assert.equal(dispatchedCalls.length, 2);
    assert.match(runFresh.outputs.text, /已归档至 程宸Cod: \[22:00\] 观看记录：【新视频摘要】来自 https:\/\/www\.bilibili\.com\/video\/BV2second/);

    // 3. Run with Pin-Data (pin step1 to real SQLite record 'tcr-20261226-001' with returnContent!)
    dispatchedCalls.length = 0;
    const runPinned = await service.processToolCall({
        command: 'RunWorkflow',
        workflowId: 'bili_to_cod_diary',
        inputs: { url: 'https://www.bilibili.com/video/IGNORED_BECAUSE_PINNED' },
        pinnedSteps: { step1_bilibili_fetch: 'tcr-20261226-001' }
    });
    assert.equal(runPinned.status, 'success');
    assert.equal(dispatchedCalls.length, 1, 'Pinned upstream step skipped actual execution (0 calls to BilibiliFetch)');
    assert.equal(dispatchedCalls[0].toolName, 'DailyNote');
    assert.equal(runPinned.steps.step1_bilibili_fetch.status, 'cached');
    assert.match(runPinned.outputs.text, /【B站精粹】提花织布机与确定性DAG状态机解析/);

    // 4. List & Delete lifecycle
    const listed = await service.processToolCall({ command: 'ListWorkflows', includeRuns: true });
    assert.equal(listed.count, 1);
    assert.equal(listed.recentRuns.length, 2);

    const deleted = await service.processToolCall({ command: 'DeleteWorkflow', workflowId: 'bili_to_cod_diary' });
    assert.equal(deleted.status, 'success');
    assert.equal(deleted.deleted, true);

    // 5. Flat single-step transform shorthand (transformOp: 'template') executes cleanly
    await service.processToolCall({
        command: 'SaveWorkflow',
        definition: {
            id: 'flat_transform_demo',
            name: '扁平模板转换',
            inputsSchema: { type: 'object', properties: { topic: { type: 'string', default: 'DAG' } } },
            steps: {
                fmt: {
                    op: 'transform',
                    transformOp: 'template',
                    input: '$inputs.topic',
                    template: 'Topic={{$value}}'
                }
            },
            outputs: { text: '$steps.fmt.text' }
        }
    });
    const flatRun = await service.processToolCall({
        command: 'RunWorkflow',
        workflowId: 'flat_transform_demo',
        inputs: { topic: 'AdaLoom' }
    });
    assert.equal(flatRun.status, 'success');
    assert.equal(flatRun.outputs.text, 'Topic=AdaLoom');
    assert.equal(Object.hasOwn(flatRun, 'outputsNormalized'), false, 'RunWorkflow must not emit undefined outputsNormalized');
});

test('Phase 4: WorkflowManager ListRecentRecords & recentFilter auto-distillation exclude running meta-calls and restore native array types', async (t) => {
    const os = require('node:os');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-p4-distill-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const mockPlugins = new Map([
        ['ToolQuery', {
            name: 'ToolQuery',
            pluginType: 'hybridservice',
            communication: { protocol: 'direct' },
            capabilities: {
                invocationCommands: [{
                    commandIdentifier: 'ToolQuery',
                    invocation: { injectCommand: false },
                    parameters: {
                        type: 'object',
                        required: ['targetTools'],
                        properties: {
                            targetTools: { type: 'array', items: { type: 'string' }, description: '工具名数组' },
                            mode: { type: 'string', description: '查询模式' }
                        }
                    }
                }]
            }
        }],
        ['DailyNote', {
            name: 'DailyNote',
            pluginType: 'synchronous',
            communication: { protocol: 'stdio' },
            capabilities: {
                invocationCommands: [{
                    commandIdentifier: 'create',
                    command: 'create',
                    invocation: { routeKey: 'command', command: 'create', injectCommand: true },
                    parameters: {
                        type: 'object',
                        required: ['maid', 'Content'],
                        properties: {
                            maid: { type: 'string' },
                            Content: { type: 'string' }
                        }
                    }
                }]
            }
        }]
    ]);

    const ledgerRows = [
        // Simulate currently-running WorkflowManager meta-call inserted by Plugin.js#beginRecord right before execute!
        {
            id: 'tcr-meta-running-999',
            toolName: 'WorkflowManager',
            callerSignature: 'Xinglan',
            status: 'running',
            success: false,
            startedAt: '2026-12-27T01:10:05.000Z',
            callContent: { command: 'DistillFromRecords', maid: 'Xinglan' }
        },
        // Previous WorkflowManager ListWorkflows meta-call (must also be skipped by default!)
        {
            id: 'tcr-meta-list-998',
            toolName: 'WorkflowManager',
            callerSignature: 'Xinglan',
            status: 'success',
            success: true,
            startedAt: '2026-12-27T01:10:04.000Z',
            callContent: { command: 'ListWorkflows', maid: 'Xinglan' },
            returnContent: { status: 'success', count: 0 }
        },
        // Step 2 (newer): DailyNote referencing Step 1 output
        {
            id: 'tcr-biz-002',
            toolName: 'DailyNote',
            callerSignature: 'Xinglan',
            status: 'success',
            success: true,
            startedAt: '2026-12-27T01:10:02.000Z',
            callContent: {
                command: 'create',
                maid: '程宸Cod',
                Content: '笔记归档：SCHEMA_CONTRACT_DIGEST_PAYLOAD_001'
            },
            returnContent: { original_plugin_output: 'saved' }
        },
        // Step 1 (older): ToolQuery with stringified JSON array from text protocol
        {
            id: 'tcr-biz-001',
            toolName: 'ToolQuery',
            callerSignature: 'Xinglan',
            status: 'success',
            success: true,
            startedAt: '2026-12-27T01:10:01.000Z',
            callContent: {
                maid: 'Xinglan',
                targetTools: '["LightMemo","DailyNote"]',
                mode: 'inf'
            },
            returnContent: { content: [{ type: 'text', text: 'SCHEMA_CONTRACT_DIGEST_PAYLOAD_001' }] }
        }
    ];

    const mockStore = {
        queryRecords: () => ({ total: ledgerRows.length, records: ledgerRows }),
        getRecordsByIds: (ids) => ledgerRows.filter(r => ids.includes(r.id))
    };

    const engine = new WorkflowEngine({
        workflowsDir: path.join(tmpDir, 'Workflows'),
        runsDir: path.join(tmpDir, 'Runs'),
        pluginManager: { plugins: mockPlugins },
        recordStore: mockStore
    });
    const service = createWorkflowManagerService({
        workflowEngine: engine,
        pluginManager: { plugins: mockPlugins },
        recordStore: mockStore
    });

    const recent = await service.processToolCall({
        command: 'ListRecentRecords',
        maid: 'Xinglan',
        limit: 5
    });
    assert.equal(recent.status, 'success');
    assert.deepEqual(recent.records.map(r => r.id), ['tcr-biz-002', 'tcr-biz-001']);

    const distilled = await service.processToolCall({
        command: 'DistillFromRecords',
        maid: 'Xinglan',
        workflowId: 'auto_recent_distill',
        name: '对话无tcrId一键自查淬炼',
        recentFilter: { limit: 2 },
        save: true
    });
    assert.equal(distilled.status, 'success');
    assert.equal(distilled.saved, true);
    assert.ok(distilled.filePath && fs.existsSync(distilled.filePath));
    assert.deepEqual(distilled.distilledRecordIds, ['tcr-biz-001', 'tcr-biz-002']);

    // Native array type restored from stringified text-protocol argument!
    const targetProp = distilled.definition.inputsSchema.properties.targetTools;
    assert.equal(targetProp.type, 'array');
    assert.deepEqual(targetProp.default, ['LightMemo', 'DailyNote']);

    // Step uses canonical `label` and stitches $steps reference cleanly
    assert.equal(distilled.definition.steps.step1_tool_query.label, 'ToolQuery');
    assert.equal(distilled.definition.steps.step2_daily_note.label, 'DailyNote (create)');
    assert.match(distilled.definition.steps.step2_daily_note.args.Content, /\{\{\$steps\.step1_tool_query\.text\}\}/);
});
