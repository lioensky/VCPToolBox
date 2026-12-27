'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createHash } = require('node:crypto');

const { normalizeToolResultEnvelope } = require('../modules/toolResultNormalizer');
const { buildHumanToolCatalog } = require('../modules/humanCatalogBuilder');
const { WorkflowEngine, WorkflowValidationError } = require('../modules/workflowEngine');
const { createLocalHumanTool } = require('../modules/localHumanTool');
const { VAULT_BASENAME } = require('../modules/localTrustVault');

function makeTempDirs(t) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-htv2-p1-'));
    const workflowsDir = path.join(base, 'Workflows');
    const runsDir = path.join(base, 'Runs');
    fs.mkdirSync(workflowsDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    t.after(() => {
        fs.rmSync(base, { recursive: true, force: true });
    });
    return { base, workflowsDir, runsDir };
}

function createFixturePluginManager() {
    const plugins = new Map();

    // 1. Standard subcommand tool without explicit maid
    plugins.set('BilibiliFetch', {
        name: 'BilibiliFetch',
        displayName: 'B站视频解析',
        description: '获取B站视频字幕与关键帧',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'FetchBilibiliVideo',
                invocation: { routeKey: 'command', command: 'fetch_video', injectCommand: true },
                parameters: {
                    type: 'object',
                    required: ['video'],
                    properties: {
                        video: { type: 'string', description: 'BV号或链接' },
                        mode: { type: 'string', enum: ['text', 'frames', 'hybrid'], default: 'text' },
                        ref_image: { type: 'string', 'x-ui-widget': 'image', dependsOn: { field: 'mode', value: 'frames' } }
                    }
                }
            }]
        }
    });

    // 2. Memory tool WITH explicit target maid (both required & optional scope commands)
    plugins.set('LightMemo', {
        name: 'LightMemo',
        displayName: '轻量浪潮记忆',
        description: '跨日记本检索记忆',
        capabilities: {
            invocationCommands: [
                {
                    commandIdentifier: 'QueryMemo',
                    invocation: { routeKey: 'command', command: 'query', injectCommand: true },
                    parameters: {
                        type: 'object',
                        required: ['maid', 'query'],
                        properties: {
                            maid: { type: 'string', description: '目标角色记忆归属' },
                            query: { type: 'string', description: '查询语句' }
                        }
                    }
                },
                {
                    commandIdentifier: 'MemoryAB',
                    invocation: { routeKey: 'command', command: 'memory_ab', injectCommand: true },
                    parameters: {
                        type: 'object',
                        required: ['query'],
                        properties: {
                            maid: { type: 'string', description: '可选角色作用域' },
                            folder: { type: 'string', description: '可选目录作用域' },
                            query: { type: 'string', description: '对比查询' }
                        }
                    }
                }
            ]
        }
    });

    // 3. Custom routeKey: 'action' plugin
    plugins.set('TomatoNovel', {
        name: 'TomatoNovel',
        displayName: '番茄小说',
        capabilities: {
            invocationCommands: [
                {
                    commandIdentifier: 'SearchNovel',
                    invocation: { routeKey: 'action', command: 'search', injectCommand: true },
                    parameters: {
                        type: 'object',
                        required: ['keyword'],
                        properties: { keyword: { type: 'string' } }
                    }
                },
                {
                    commandIdentifier: 'DeleteCache',
                    invocation: { routeKey: 'action', command: 'delete_cache', injectCommand: true },
                    parameters: { type: 'object', properties: {} }
                }
            ]
        }
    });

    // 4. Direct-call shell tool whose business parameter is named 'command'
    plugins.set('ServerPowerShellExecutor', {
        name: 'ServerPowerShellExecutor',
        displayName: 'PowerShell执行器',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'ExecutePowerShell',
                invocation: { injectCommand: false },
                parameters: {
                    type: 'object',
                    required: ['command'],
                    properties: {
                        command: { type: 'string', description: 'PowerShell 脚本正文' },
                        cwd: { type: 'string' }
                    }
                }
            }]
        }
    });

    // 5. Tutorial-only serial card (should be omitted from GUI catalog)
    plugins.set('ForgeTax', {
        name: 'ForgeTax',
        displayName: '批处理示范',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'SerialBatch',
                invocation: { tutorialOnly: true, numberedBatch: true },
                parameters: { type: 'object', properties: { command1: { type: 'string' } } }
            }]
        }
    });

    return { plugins };
}

test('1. toolResultNormalizer handles MCP multimodal, scalar JSON wrapper, custom object, approval rejection, plugin_error, and special chars', () => {
    // 1a. Approval silent rejection (undefined)
    const rej = normalizeToolResultEnvelope(undefined);
    assert.equal(rej.ok, false);
    assert.equal(rej.status, 'rejected');
    assert.match(rej.text, /审批|未返回/);

    // 1b. MCP multimodal array with special chars (zero-width, surrogate emoji, backticks)
    const specialText = 'Line1\u200B🧪🔥\n```js\nconst x = 1;\n```';
    const mcp = normalizeToolResultEnvelope({
        content: [
            { type: 'text', text: specialText },
            { type: 'image_url', image_url: { url: 'file:///D:/VCP/out/frame_01.png' }, alt: 'Frame 1' },
            { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
        ],
        MaidName: '程宸Cod',
        timestamp: '2026-12-26T23:00:00+08:00',
        tool_call_record_id: 'tcr-1001',
        __vcpApprovalFeedback: '同意执行'
    });
    assert.equal(mcp.ok, true);
    assert.equal(mcp.status, 'succeeded');
    assert.equal(mcp.text, specialText);
    assert.equal(mcp.media.length, 2);
    assert.equal(mcp.media[0].url, 'file:///D:/VCP/out/frame_01.png');
    assert.match(mcp.media[1].url, /^data:image\/png;base64,iVBORw0KGgo=$/);
    assert.equal(mcp.meta.tcrId, 'tcr-1001');
    assert.equal(mcp.meta.maid, '程宸Cod');
    assert.equal(mcp.meta.approvalFeedback, '同意执行');
    assert.equal(Object.hasOwn(mcp.data, 'MaidName'), false);

    // 1c. Scalar wrapper containing serialized JSON + media URL
    const scalar = normalizeToolResultEnvelope({
        original_plugin_output: '{"score":98,"image_url":"https://img.example/cover.webp"}',
        MaidName: 'Tester',
        timestamp: '2026-12-26T23:01:00+08:00',
        tool_call_record_id: 'tcr-1002'
    });
    assert.equal(scalar.ok, true);
    assert.equal(scalar.data.score, 98);
    assert.equal(scalar.media.length, 1);
    assert.equal(scalar.media[0].url, 'https://img.example/cover.webp');

    // 1d. plugin_error envelope (JSON-encoded inner error)
    const errEnv = normalizeToolResultEnvelope({
        plugin_error: JSON.stringify({ error: 'Rate limit exceeded', code: 'E_RATE_LIMIT' }),
        tool_call_record_id: 'tcr-1003'
    });
    assert.equal(errEnv.ok, false);
    assert.equal(errEnv.status, 'failed');
    assert.equal(errEnv.text, 'Rate limit exceeded');
    assert.equal(errEnv.meta.errorCode, 'E_RATE_LIMIT');
    assert.equal(errEnv.meta.tcrId, 'tcr-1003');
});

test('2. humanCatalogBuilder preserves explicit target maid, omits envelope maid, skips tutorialOnly, and preserves UI hints', () => {
    const pm = createFixturePluginManager();
    const catalog = buildHumanToolCatalog({ pluginManager: pm });

    const names = catalog.tools.map(t => t.name);
    assert.ok(names.includes('BilibiliFetch'));
    assert.ok(names.includes('LightMemo'));
    assert.ok(!names.includes('ForgeTax'), 'tutorialOnly plugin should be omitted from GUI catalog');

    const bili = catalog.tools.find(t => t.name === 'BilibiliFetch');
    assert.equal(bili.commands[0].hasExplicitMaid, false);
    assert.equal(bili.commands[0].parametersSchema.properties.maid, undefined);
    assert.equal(bili.commands[0].parametersSchema.properties.ref_image.uiWidget, 'image');
    assert.deepEqual(bili.commands[0].parametersSchema.properties.ref_image.dependsOn, { field: 'mode', value: 'frames' });

    const memo = catalog.tools.find(t => t.name === 'LightMemo');
    assert.equal(memo.commands[0].hasExplicitMaid, true);
    assert.equal(memo.commands[0].parametersSchema.properties.maid.description, '目标角色记忆归属');
    assert.ok(memo.commands[0].parametersSchema.required.includes('maid'));
    assert.equal(memo.commands[1].hasExplicitMaid, true);
    assert.ok(!(memo.commands[1].parametersSchema.required || []).includes('maid'));
});

test('3. WorkflowEngine single-source topology, native type preservation, cycle detection, concurrent namespace isolation, pruning, retry/fallback, and Pin-Data', async t => {
    const { workflowsDir, runsDir } = makeTempDirs(t);
    const pm = createFixturePluginManager();
    const callCounts = new Map();
    const bump = (key) => callCounts.set(key, (callCounts.get(key) || 0) + 1);

    const mockRecords = new Map([
        ['tcr-pinned-01', {
            id: 'tcr-pinned-01',
            result: {
                content: [{ type: 'text', text: 'PINNED_SUBTITLE_DATA' }],
                tool_call_record_id: 'tcr-pinned-01'
            }
        }]
    ]);

    let flakyAttempts = 0;
    const engine = new WorkflowEngine({
        workflowsDir,
        runsDir,
        pluginManager: pm,
        recordStore: {
            getRecordById: (id) => mockRecords.get(id) || null
        },
        llmClient: async ({ prompt }) => '```json\n{"summary":"LLM_OK","promptLen":' + prompt.length + '}\n```',
        toolDispatcher: async (toolName, args) => {
            bump(`${toolName}:${args.command || args.action || 'direct'}`);
            if (toolName === 'BilibiliFetch') {
                await new Promise(r => setTimeout(r, 15));
                return {
                    title: `Video:${args.video}`,
                    tags: ['rust', 'ast', 'vcp'],
                    maxFramesReceivedType: typeof args.max_frames,
                    maxFramesValue: args.max_frames,
                    tool_call_record_id: 'tcr-live-bili'
                };
            }
            if (toolName === 'TomatoNovel' && args.action === 'search') {
                await new Promise(r => setTimeout(r, 5));
                return {
                    original_plugin_output: `Novel:${args.keyword}`,
                    tool_call_record_id: 'tcr-live-novel'
                };
            }
            if (toolName === 'ServerPowerShellExecutor') {
                if (args.command === 'FLAKY_CMD') {
                    flakyAttempts++;
                    if (flakyAttempts <= 2) {
                        return { plugin_error: 'Transient shell timeout' };
                    }
                }
                if (args.command === 'ALWAYS_FAIL') {
                    return { plugin_error: 'Permanent failure' };
                }
                return { original_plugin_output: `PS_OUT:${args.command}` };
            }
            if (toolName === 'LightMemo') {
                return {
                    content: [{ type: 'text', text: `Memo(${args.maid || 'NO_MAID'}):${args.query}` }]
                };
            }
            return { ok: true };
        }
    });

    // 3a. Cycle detection rejects 3-node cycle
    const cyclic = engine.validateWorkflow({
        id: 'cyclic-flow',
        name: 'Cyclic',
        steps: {
            a: { op: 'transform', input: '$steps.c.text' },
            b: { op: 'transform', input: '$steps.a.text' },
            c: { op: 'transform', input: '$steps.b.text' }
        }
    });
    assert.equal(cyclic.valid, false);
    assert.match(cyclic.errors[0], /Circular dependency detected/);

    // 3b. Prototype pollution guard
    assert.throws(() => engine._assertSafeWorkflowId('../escape'), WorkflowValidationError);

    // 3c. Full DAG with concurrent layer, native number preservation, switch pruning + joinMode:'any', map concurrency, retry, fallback, and llm parseJson
    let activeMapWorkers = 0;
    let peakMapWorkers = 0;
    const origDispatch = engine.toolDispatcher;
    engine.toolDispatcher = async (toolName, args, meta) => {
        if (toolName === 'LightMemo' && args.command === 'memory_ab') {
            activeMapWorkers++;
            peakMapWorkers = Math.max(peakMapWorkers, activeMapWorkers);
            await new Promise(r => setTimeout(r, 12));
            activeMapWorkers--;
        }
        return origDispatch(toolName, args, meta);
    };

    const complexDef = {
        id: 'master-dag',
        name: '全算子综合验证流',
        inputsSchema: {
            type: 'object',
            required: ['bv', 'frames'],
            properties: {
                bv: { type: 'string' },
                frames: { type: 'integer', default: 8 },
                routeMode: { type: 'string', default: 'left' }
            }
        },
        steps: {
            // Layer 0 concurrent: bili + novel + primaryWithUnusedFallback + failingWithActiveFallback
            bili: {
                op: 'tool',
                tool: 'BilibiliFetch',
                command: 'fetch_video',
                args: { video: '$inputs.bv', max_frames: '$inputs.frames' },
                fallbackStepId: 'unusedFallback'
            },
            unusedFallback: {
                op: 'tool',
                tool: 'ServerPowerShellExecutor',
                args: { command: 'SHOULD_NEVER_RUN_STANDBY' }
            },
            novel: {
                op: 'tool',
                tool: 'TomatoNovel',
                command: 'search',
                args: { keyword: '$inputs.bv' }
            },
            flakyRecover: {
                op: 'tool',
                tool: 'ServerPowerShellExecutor',
                args: { command: 'FLAKY_CMD' },
                retry: { maxRetries: 2, backoffMs: 5, multiplier: 1 }
            },
            failToFallback: {
                op: 'tool',
                tool: 'ServerPowerShellExecutor',
                args: { command: 'ALWAYS_FAIL' },
                retry: { maxRetries: 1, backoffMs: 5 },
                fallbackStepId: 'backupShell'
            },
            backupShell: {
                op: 'tool',
                tool: 'ServerPowerShellExecutor',
                args: { command: 'BACKUP_RESCUE_OK' }
            },
            // Layer 1: switch + transform + map (with concurrency=2 over 4 items)
            router: {
                op: 'switch',
                value: '$inputs.routeMode',
                cases: [
                    { match: { '==': 'left' }, branch: 'go_left' },
                    { match: { '==': 'right' }, branch: 'go_right' }
                ]
            },
            leftBranch: {
                op: 'tool',
                when: { left: '$steps.router.data.branch', op: '==', right: 'go_left' },
                tool: 'LightMemo',
                command: 'query',
                args: { maid: '星阑', query: '$steps.bili.data.title' }
            },
            rightBranchMustPrune: {
                op: 'tool',
                when: { left: '$steps.router.data.branch', op: '==', right: 'go_right' },
                tool: 'ServerPowerShellExecutor',
                args: { command: 'PRUNED_SIDE_EFFECT' }
            },
            converge: {
                op: 'transform',
                joinMode: 'any',
                input: {
                    leftText: '$steps.leftBranch.text',
                    rightText: '$steps.rightBranchMustPrune.text',
                    biliText: '$steps.bili.data.title',
                    novelText: '$steps.novel.text',
                    pollutedAttempt: '$steps.bili.data.__proto__.polluted'
                }
            },
            tagMap: {
                op: 'map',
                items: '$steps.bili.data.tags',
                concurrency: 2,
                iterator: {
                    op: 'tool',
                    tool: 'LightMemo',
                    command: 'memory_ab',
                    args: { query: '{{$index}}:{{$item}}' }
                }
            },
            digest: {
                op: 'llm',
                parseJson: true,
                prompt: 'Combine {{$steps.converge.data.leftText}} & {{$steps.failToFallback.text}} & {{$steps.tagMap.text}}'
            }
        },
        outputs: {
            framesType: '$steps.bili.data.maxFramesReceivedType',
            framesVal: '$steps.bili.data.maxFramesValue',
            converged: '$steps.converge.data',
            flakyOut: '$steps.flakyRecover.text',
            fallbackOut: '$steps.failToFallback.text',
            mappedList: '$steps.tagMap.data',
            llmData: '$steps.digest.data'
        }
    };

    await engine.saveWorkflow(complexDef);
    const runSnap = await engine.runWorkflow('master-dag', { bv: 'BV1xx411c7mD', frames: 16 });

    assert.equal(runSnap.status, 'succeeded');
    // Native integer preserved (not turned into string "16"!)
    assert.equal(runSnap.outputs.framesType, 'number');
    assert.equal(runSnap.outputs.framesVal, 16);
    // Concurrent sibling steps never clobbered each other
    assert.equal(runSnap.outputs.converged.biliText, 'Video:BV1xx411c7mD');
    assert.equal(runSnap.outputs.converged.novelText, 'Novel:BV1xx411c7mD');
    assert.equal(runSnap.outputs.converged.leftText, 'Memo(星阑):Video:BV1xx411c7mD');
    assert.equal(runSnap.outputs.converged.rightText, '');
    assert.equal(runSnap.outputs.converged.pollutedAttempt, undefined);
    // Pruned branch & standby unused fallback were NEVER invoked!
    assert.equal(runSnap.steps.rightBranchMustPrune.status, 'pruned');
    assert.equal(runSnap.steps.unusedFallback.status, 'standby');
    // Retry recovered on 3rd attempt (attempt index 2)
    assert.equal(runSnap.outputs.flakyOut, 'PS_OUT:FLAKY_CMD');
    // Exhausted primary transparently wrote backupShell result into failToFallback
    assert.equal(runSnap.outputs.fallbackOut, 'PS_OUT:BACKUP_RESCUE_OK');
    // Map respected concurrency <= 2 and preserved optional explicit maid (NO_MAID) on LightMemo#memory_ab!
    assert.ok(peakMapWorkers <= 2, `Expected peak map workers <= 2, got ${peakMapWorkers}`);
    assert.equal(runSnap.outputs.mappedList.length, 3);
    assert.match(runSnap.steps.tagMap.preview, /Memo\(NO_MAID\):0:rust/);
    // LLM parsed fenced JSON
    assert.equal(runSnap.outputs.llmData.summary, 'LLM_OK');

    // 3d. Pin-Data replay skips live tool execution and feeds historical tcr-* output downstream
    const biliCountBeforePin = callCounts.get('BilibiliFetch:fetch_video');
    await engine.saveWorkflow({
        id: 'pin-demo',
        name: 'Pin Demo',
        steps: {
            fetch: { op: 'tool', tool: 'BilibiliFetch', command: 'fetch_video', args: { video: 'BV_LIVE' } },
            upper: {
                op: 'transform',
                input: '$steps.fetch.text',
                pipeline: [{ kind: 'regex', pattern: 'PINNED', mode: 'replace', replacement: 'REPLAYED' }]
            }
        },
        outputs: { final: '$steps.upper.text' }
    });
    const pinnedSnap = await engine.runWorkflow('pin-demo', {}, {
        pinnedSteps: { fetch: 'tcr-pinned-01' }
    });
    assert.equal(callCounts.get('BilibiliFetch:fetch_video'), biliCountBeforePin, 'Pinned step must not invoke live plugin');
    assert.equal(pinnedSnap.steps.fetch.status, 'cached');
    assert.equal(pinnedSnap.steps.fetch.tcrId, 'tcr-pinned-01');
    assert.equal(pinnedSnap.outputs.final, 'REPLAYED_SUBTITLE_DATA');
});

test('4. localHumanTool HTTP/SSE integration: action routeKey, direct PS command, ETag 304, workflow policy enforcement, and client-disconnect survival', async t => {
    const { workflowsDir, runsDir } = makeTempDirs(t);
    const pm = createFixturePluginManager();
    const token = 'SecretHumanToken_2026';
    const tokenHash = createHash('sha256').update(token).digest('hex');

    const wfEngine = new WorkflowEngine({
        workflowsDir,
        runsDir,
        pluginManager: pm
    });

    const { server } = createLocalHumanTool({
        tokenHash,
        pluginManager: pm,
        workflowEngine: wfEngine,
        // Fine-grained allowlist: TomatoNovel only 'search' (not 'delete_cache'), PS direct [null], BilibiliFetch ['fetch_video']
        // Notice LightMemo is NOT in allowlist -> workflow attempting to run LightMemo must be blocked!
        http: {
            TomatoNovel: ['search'],
            ServerPowerShellExecutor: [null],
            BilibiliFetch: ['fetch_video']
        },
        async dispatch(name, args) {
            if (name === 'BilibiliFetch') {
                await new Promise(r => setTimeout(r, 60));
                return { original_plugin_output: `BILI:${args.video}`, tool_call_record_id: 'tcr-http-1' };
            }
            return { original_plugin_output: `${name}:${args.action || args.command}` };
        }
    });

    server.listen({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    t.after(() => new Promise(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
    }));

    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const authHeaders = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
    };

    // 4a. Dynamic routeKey 'action' allowed & disallowed
    const resSearch = await fetch(`${baseUrl}/v1/human/tool`, {
        method: 'POST',
        headers: { ...authHeaders, 'X-VCP-Envelope': 'normalized' },
        body: JSON.stringify({ name: 'TomatoNovel', arguments: { action: 'search', keyword: 'VCP' } })
    });
    assert.equal(resSearch.status, 200);
    const searchBody = await resSearch.json();
    assert.equal(searchBody.normalized.ok, true);
    assert.equal(searchBody.normalized.text, 'TomatoNovel:search');

    const resDelete = await fetch(`${baseUrl}/v1/human/tool`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'TomatoNovel', arguments: { action: 'delete_cache' } })
    });
    assert.equal(resDelete.status, 403);

    // 4b. Direct-call ServerPowerShellExecutor with business args.command allowed, vault reference blocked
    const resPsOk = await fetch(`${baseUrl}/v1/human/tool`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'ServerPowerShellExecutor', arguments: { command: 'Get-Date' } })
    });
    assert.equal(resPsOk.status, 200);

    const resPsVault = await fetch(`${baseUrl}/v1/human/tool`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'ServerPowerShellExecutor', arguments: { command: `cat ${VAULT_BASENAME}` } })
    });
    assert.equal(resPsVault.status, 403);

    // 4c. Catalog ETag 304 negotiation & allowlist filtering (LightMemo & TomatoNovel#delete_cache filtered out!)
    const cat1 = await fetch(`${baseUrl}/v1/human/catalog`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(cat1.status, 200);
    const etag1 = cat1.headers.get('etag');
    assert.ok(etag1);
    const catJson = await cat1.json();
    assert.deepEqual(catJson.tools.map(x => x.name), ['BilibiliFetch', 'ServerPowerShellExecutor', 'TomatoNovel']);
    const tomatoCat = catJson.tools.find(x => x.name === 'TomatoNovel');
    assert.equal(tomatoCat.commands.length, 1);
    assert.equal(tomatoCat.commands[0].id, 'search');

    const cat304 = await fetch(`${baseUrl}/v1/human/catalog`, {
        headers: { Authorization: `Bearer ${token}`, 'If-None-Match': etag1 }
    });
    assert.equal(cat304.status, 304);

    // 4d. Policy enforcement blocks workflow attempting to invoke unauthorized LightMemo
    await wfEngine.saveWorkflow({
        id: 'unauth-attempt',
        name: 'Unauth',
        steps: {
            s1: { op: 'tool', tool: 'LightMemo', command: 'query', args: { maid: 'Test', query: 'secret' } }
        }
    });
    const unauthRun = await fetch(`${baseUrl}/v1/human/workflows/unauth-attempt/run`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ inputs: {} })
    });
    assert.equal(unauthRun.status, 403);

    // 4e. Save valid workflow via HTTP POST, stream via SSE, and verify survival when SSE client disconnects early!
    const saveRes = await fetch(`${baseUrl}/v1/human/workflows`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
            id: 'sse-durable',
            name: 'SSE Durable Flow',
            steps: {
                step1: { op: 'tool', tool: 'BilibiliFetch', command: 'fetch_video', args: { video: 'BV_SSE_1' } },
                step2: { op: 'tool', tool: 'BilibiliFetch', command: 'fetch_video', args: { video: '$steps.step1.text' } }
            },
            outputs: { out: '$steps.step2.text' }
        })
    });
    assert.equal(saveRes.status, 200);

    // Full SSE consumption
    const sseFull = await fetch(`${baseUrl}/v1/human/workflows/sse-durable/run`, {
        method: 'POST',
        headers: { ...authHeaders, Accept: 'text/event-stream' },
        body: JSON.stringify({ inputs: {} })
    });
    assert.equal(sseFull.status, 200);
    const sseText = await sseFull.text();
    assert.match(sseText, /event: run\.started/);
    assert.match(sseText, /event: step\.state/);
    assert.match(sseText, /event: run\.finished/);
    assert.match(sseText, /BILI:BILI:BV_SSE_1/);

    // Early client disconnect (simulating closing HumanToolBox window mid-run!)
    const disconnectAc = new AbortController();
    let capturedRunId = null;
    const sseEarlyPromise = fetch(`${baseUrl}/v1/human/workflows/sse-durable/run`, {
        method: 'POST',
        headers: { ...authHeaders, Accept: 'text/event-stream' },
        body: JSON.stringify({ inputs: {} }),
        signal: disconnectAc.signal
    }).then(async (res) => {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk = dec.decode(value);
            const m = /"runId":"(wfr-[^"]+)"/.exec(chunk);
            if (m) {
                capturedRunId = m[1];
                disconnectAc.abort(); // Close window right after run.started!
                break;
            }
        }
    }).catch((err) => {
        if (err?.name !== 'AbortError') throw err;
    });

    await sseEarlyPromise;
    assert.ok(capturedRunId, 'Should capture runId from initial SSE frame before disconnecting');

    // Wait for the backend two-step workflow (~120ms) to finish in background
    await new Promise(r => setTimeout(r, 180));

    const checkRun = await fetch(`${baseUrl}/v1/human/workflows/runs/${capturedRunId}`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(checkRun.status, 200);
    const survivedSnap = await checkRun.json();
    assert.equal(survivedSnap.status, 'succeeded');
    assert.equal(survivedSnap.outputs.out, 'BILI:BILI:BV_SSE_1');
});

test('Phase 4: unwrapThrownToolError, static plugin gate, fallbackStepId rescued ledger, disk run hydration, and sourceNode filter', async (t) => {
    const { unwrapThrownToolError } = require('../modules/toolResultNormalizer');
    const { referencesVault } = require('../modules/protectedToolArgs');
    const os = require('node:os');

    // 1. Plugin.js serialized JSON error unwrapping preserves tcrId/maid/timestamp & enforces Vault redaction
    const thrownNormal = new Error(JSON.stringify({
        plugin_execution_error: '未找到 Agent 或群: TestOperator',
        MaidName: 'TestOperator',
        timestamp: '2026-12-27T01:00:00+08:00',
        tool_call_record_id: 'tcr-err-unwrap-1'
    }));
    const unwrapped = unwrapThrownToolError(thrownNormal, { isProtected: referencesVault });
    const normErr = normalizeToolResultEnvelope(unwrapped);
    assert.equal(normErr.ok, false);
    assert.equal(normErr.text, '未找到 Agent 或群: TestOperator');
    assert.equal(normErr.meta.tcrId, 'tcr-err-unwrap-1');
    assert.equal(normErr.meta.maid, 'TestOperator');

    const thrownVault = new Error(JSON.stringify({
        plugin_execution_error: `Leaked secret path ${VAULT_BASENAME}/key.txt`,
        MaidName: 'TestOperator',
        timestamp: '2026-12-27T01:00:01+08:00',
        tool_call_record_id: 'tcr-err-vault-2'
    }));
    const normVault = normalizeToolResultEnvelope(unwrapThrownToolError(thrownVault, { isProtected: referencesVault }));
    assert.equal(normVault.ok, false);
    assert.equal(normVault.text, 'Tool execution failed');
    assert.equal(normVault.meta.tcrId, 'tcr-err-vault-2', 'tcrId must survive even when error text is Vault-redacted');

    // 2. Static placeholder plugin compile-time gate + fallbackStepId rescued/succeeded ledger + disk run hydration
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-p4-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const mockPlugins = new Map([
        ['WeatherInfoNow', {
            name: 'WeatherInfoNow',
            pluginType: 'static',
            capabilities: { invocationCommands: [] }
        }],
        ['GoogleSearch', {
            name: 'GoogleSearch',
            pluginType: 'synchronous',
            communication: { protocol: 'stdio' },
            capabilities: { invocationCommands: [{ commandIdentifier: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } } } }] }
        }],
        ['TavilySearch', {
            name: 'TavilySearch',
            pluginType: 'synchronous',
            communication: { protocol: 'stdio' },
            capabilities: { invocationCommands: [{ commandIdentifier: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } } } }] }
        }]
    ]);

    const wfDir = path.join(tmpRoot, 'Workflows');
    const runsDir = path.join(tmpRoot, 'VCPWorkflowRuns');
    const engine = new WorkflowEngine({
        workflowsDir: wfDir,
        runsDir,
        pluginManager: { plugins: mockPlugins },
        toolDispatcher: async (toolName) => {
            if (toolName === 'GoogleSearch') {
                throw new Error(JSON.stringify({
                    plugin_error: 'GOOGLE_CX is not configured.',
                    MaidName: 'Tester',
                    timestamp: '2026-12-27T01:02:00+08:00',
                    tool_call_record_id: 'tcr-google-fail-01'
                }));
            }
            if (toolName === 'TavilySearch') {
                return {
                    original_plugin_output: 'TAVILY_RESCUED_PAYLOAD',
                    MaidName: 'Tester',
                    tool_call_record_id: 'tcr-tavily-ok-02'
                };
            }
            throw new Error(`Unexpected tool ${toolName}`);
        }
    });

    // 2a. Static plugin rejected at compile/validate time
    const staticCheck = engine.validateWorkflow({
        id: 'bad_static_call',
        name: 'Static Call Trap',
        steps: {
            s1: { op: 'tool', tool: 'WeatherInfoNow', args: {} }
        }
    }, { verifyPlugins: true });
    assert.equal(staticCheck.valid, false);
    assert.match(staticCheck.errors.join(' '), /non-executable plugin "WeatherInfoNow" \(pluginType="static"\)/);

    // 2b. Save & run fallback workflow -> verify filePath, rescued primary ledger, succeeded backup ledger, and standby untouched backup
    const saved = await engine.saveWorkflow({
        id: 'fallback_ledger_verify',
        name: 'Fallback Ledger Separation',
        steps: {
            primary_google: {
                op: 'tool',
                tool: 'GoogleSearch',
                command: 'search',
                args: { q: 'DAG' },
                fallbackStepId: 'backup_tavily'
            },
            backup_tavily: {
                op: 'tool',
                tool: 'TavilySearch',
                command: 'search',
                args: { q: 'DAG' }
            },
            unused_backup: {
                op: 'transform',
                transformOp: 'template',
                input: 'unused',
                template: '{{$value}}'
            },
            ok_step: {
                op: 'transform',
                transformOp: 'template',
                input: '$steps.primary_google.text',
                template: 'FINAL:{{$value}}',
                fallbackStepId: 'unused_backup'
            }
        },
        outputs: { report: '$steps.ok_step.text', bigPayload: 'X'.repeat(5000) }
    });
    assert.ok(saved.filePath && fs.existsSync(saved.filePath), 'saveWorkflow must return persisted filePath');

    const sseEvents = [];
    const snap = await engine.runWorkflow('fallback_ledger_verify', {}, {
        callerMaid: 'Tester',
        onEvent: (pkt) => sseEvents.push(pkt)
    });
    assert.equal(snap.status, 'succeeded');
    assert.equal(snap.outputs.report, 'FINAL:TAVILY_RESCUED_PAYLOAD');

    // Primary step keeps its OWN failed tcrId and rescued status; backup step records succeeded + its own tcrId; unused backup stays standby!
    assert.equal(snap.steps.primary_google.status, 'rescued');
    assert.equal(snap.steps.primary_google.tcrId, 'tcr-google-fail-01');
    assert.equal(snap.steps.primary_google.rescuedBy, 'backup_tavily');
    assert.equal(snap.steps.primary_google.effectiveTcrId, 'tcr-tavily-ok-02');
    assert.equal(snap.steps.backup_tavily.status, 'succeeded');
    assert.equal(snap.steps.backup_tavily.tcrId, 'tcr-tavily-ok-02');
    assert.equal(snap.steps.unused_backup.status, 'standby');

    const startedEvt = sseEvents.find(e => e.event === 'run.started');
    assert.ok(Array.isArray(startedEvt.fallbackOnlySteps) && startedEvt.fallbackOnlySteps.includes('unused_backup'));

    // 2c. Lightweight summary projection & fresh-instance disk hydration (zero outputs bloat, restart immunity!)
    const summaries = engine.listRecentRuns({ limit: 5 });
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].runId, snap.runId);
    assert.equal(Object.hasOwn(summaries[0], 'outputs'), false, 'listRecentRuns must omit heavy outputs payload');

    const rebootedEngine = new WorkflowEngine({ workflowsDir: wfDir, runsDir });
    const hydratedList = rebootedEngine.listRecentRuns({ limit: 5 });
    assert.equal(hydratedList.length, 1);
    assert.equal(hydratedList[0].runId, snap.runId);
    const diskSnap = rebootedEngine.getRun(snap.runId);
    assert.ok(diskSnap && diskSnap.outputs.report === 'FINAL:TAVILY_RESCUED_PAYLOAD', 'getRun must recover full snapshot from disk after restart');

    // 3. toolCallRecordStore buildWhere sourceNode SQL filtering (isolated temp SQLite sandbox)
    const { createRequire } = require('node:module');
    const { compileFunction } = require('node:vm');
    const storeFilename = require.resolve('../modules/toolCallRecordStore');
    const storeModule = { exports: {} };
    compileFunction(fs.readFileSync(storeFilename, 'utf8'), ['require', 'module', '__dirname'], { filename: storeFilename })(
        createRequire(storeFilename), storeModule, path.join(tmpRoot, 'modules')
    );
    const store = storeModule.exports;
    t.after(() => store.shutdown());
    fs.mkdirSync(path.dirname(store.CONFIG_PATH), { recursive: true });
    fs.writeFileSync(store.CONFIG_PATH, JSON.stringify({ enabled: true, autoCleanupEnabled: false }));

    const rHuman = store.beginRecord({ toolName: 'BilibiliFetch', args: { maid: 'Tester' }, sourceNode: 'human/tool' });
    store.finishRecord(rHuman, { success: true, result: { ok: 1 } });
    const rWf = store.beginRecord({ toolName: 'TavilySearch', args: { maid: 'Tester' }, sourceNode: 'workflow:wfr-777:step_a' });
    store.finishRecord(rWf, { success: true, result: { ok: 1 } });
    const rPost = store.beginRecord({ toolName: 'LightMemo', args: { maid: 'Tester' }, sourceNode: 'post' });
    store.finishRecord(rPost, { success: true, result: { ok: 1 } });

    assert.equal(store.queryRecords({ sourceNode: 'human/tool' }).total, 1);
    assert.equal(store.queryRecords({ sourceNode: 'workflow' }).total, 1);
    assert.equal(store.queryRecords({ sourceNode: 'workflow:wfr-777' }).total, 1);
    assert.equal(store.queryRecords({ sourceNode: 'non_existent_source_xyz' }).total, 0);
    store.shutdown();
});

test('Phase 5 (A01-A05, C01-C10, Vault & Cross-Realm): deterministic fallback readiness, atomic cancel gate, multi-level rescue, pin admission, and schema enforcement', async (t) => {
    const vm = require('node:vm');
    const { getEventListeners } = require('node:events');
    const { workflowsDir, runsDir } = makeTempDirs(t);
    const { unwrapThrownToolError } = require('../modules/toolResultNormalizer');
    const { referencesVault } = require('../modules/protectedToolArgs');

    // 0. Cross-VM-realm Error unwrapping + Vault secret redaction symmetry
    const crossRealmErr = vm.runInNewContext(
        `new Error(${JSON.stringify(JSON.stringify({
            plugin_execution_error: ` leaked path /etc/${VAULT_BASENAME} `,
            MaidName: 'Analyst',
            tool_call_record_id: 'tcr-xrealm-001',
            timestamp: '2026-12-27T09:00:00.000Z'
        }))})`
    );
    assert.equal(crossRealmErr instanceof Error, false, 'Sanity: cross-realm Error is not instanceof host Error');
    const unwrappedXRealm = unwrapThrownToolError(crossRealmErr, { isProtected: referencesVault });
    assert.equal(unwrappedXRealm.tool_call_record_id, 'tcr-xrealm-001');
    assert.equal(unwrappedXRealm.plugin_execution_error, 'Tool execution failed');
    assert.equal(JSON.stringify(unwrappedXRealm).includes(VAULT_BASENAME), false);

    // A01. Fallback upstream dependency readiness determinism across timing & concurrency permutations
    const runA01Trial = async ({ delayA, delayB, maxConcurrency, reverseOrder = false }) => {
        const stepsForward = {
            primaryA: {
                op: 'tool',
                tool: 'PrimaryFastFail',
                fallbackStepId: 'fallbackF'
            },
            sourceB: {
                op: 'tool',
                tool: 'IndependentSlowSource'
            },
            fallbackF: {
                op: 'transform',
                input: '$steps.sourceB.data.token',
                pipeline: [{ kind: 'default', value: 'MISSING' }]
            }
        };
        const steps = reverseOrder
            ? { sourceB: stepsForward.sourceB, fallbackF: stepsForward.fallbackF, primaryA: stepsForward.primaryA }
            : stepsForward;

        const eng = new WorkflowEngine({
            workflowsDir,
            runsDir,
            toolDispatcher: async (toolName) => {
                if (toolName === 'PrimaryFastFail') {
                    await new Promise(r => setTimeout(r, delayA));
                    throw new Error(JSON.stringify({
                        plugin_execution_error: 'Primary failed',
                        tool_call_record_id: 'tcr-a01-fail'
                    }));
                }
                if (toolName === 'IndependentSlowSource') {
                    await new Promise(r => setTimeout(r, delayB));
                    return { token: 'READY', tool_call_record_id: 'tcr-a01-src' };
                }
                return { ok: true };
            }
        });

        const snap = await eng.runWorkflow({
            id: 'a01_determinism',
            name: 'A01 Fallback Readiness',
            config: { maxConcurrency },
            steps,
            outputs: { received: '$steps.primaryA.data' }
        });
        return snap;
    };

    for (const cfg of [
        { delayA: 3, delayB: 60, maxConcurrency: 2, reverseOrder: false },
        { delayA: 60, delayB: 3, maxConcurrency: 2, reverseOrder: false },
        { delayA: 3, delayB: 60, maxConcurrency: 1, reverseOrder: false },
        { delayA: 3, delayB: 45, maxConcurrency: 4, reverseOrder: true }
    ]) {
        const snap = await runA01Trial(cfg);
        assert.equal(snap.status, 'succeeded');
        assert.equal(snap.outputs.received, 'READY', `A01 failed determinism for ${JSON.stringify(cfg)}`);
        assert.equal(snap.steps.primaryA.status, 'rescued');
        assert.equal(snap.steps.fallbackF.status, 'succeeded');
    }

    // A02. Cancel, timeout, and shutdown on last-layer slow non-abort-aware tool must NEVER commit succeeded
    const verifyLateToolNeverSucceeds = async (mode) => {
        let capturedRunId = null;
        const eng = new WorkflowEngine({
            workflowsDir,
            runsDir,
            toolDispatcher: async () => {
                // Intentionally ignores AbortSignal and resolves late after 65ms
                await new Promise(r => setTimeout(r, 65));
                return { original_plugin_output: 'LATE_TOOL_RETURN', tool_call_record_id: 'tcr-late-1' };
            }
        });

        const def = {
            id: `a02_cancel_${mode}`,
            name: 'A02 Last Layer Slow Tool',
            config: { timeoutMs: mode === 'timeout' ? 15 : 60_000 },
            steps: {
                lastSlow: { op: 'tool', tool: 'UnresponsiveStdioTool' }
            }
        };

        const runPromise = eng.runWorkflow(def, {}, {
            onEvent: (pkt) => {
                if (pkt.event === 'run.started') {
                    capturedRunId = pkt.runId;
                    if (mode === 'manual') {
                        setTimeout(() => eng.cancelRun(pkt.runId, 'Manual cancel test'), 12);
                    } else if (mode === 'shutdown') {
                        setTimeout(() => { eng.shutdown(); }, 12);
                    }
                }
            }
        });

        await assert.rejects(runPromise);
        assert.ok(capturedRunId, 'runId must be captured on run.started');
        // Wait until the 65ms unresponsive tool finishes in the background
        await new Promise(r => setTimeout(r, 85));
        const finalSnap = eng.getRun(capturedRunId);
        assert.equal(finalSnap.status, 'cancelled', `Mode "${mode}" must remain cancelled after late tool return`);
        assert.equal(finalSnap.outputs, null);
        const diskCopy = eng._readRunFromDisk(capturedRunId);
        assert.equal(diskCopy.status, 'cancelled', `Persisted disk snapshot for "${mode}" must remain cancelled`);
    };

    await verifyLateToolNeverSucceeds('manual');
    await verifyLateToolNeverSucceeds('timeout');
    await verifyLateToolNeverSucceeds('shutdown');

    // A03. Exclusive fallback ownership, no dual primary/fallback identity, and indirect causality cycle detection
    const probeEngine = new WorkflowEngine({ workflowsDir, runsDir });
    const sharedFbCheck = probeEngine.compileTopology({
        id: 'shared_fb_bad',
        steps: {
            a: { op: 'tool', tool: 'T1', fallbackStepId: 'fb' },
            b: { op: 'tool', tool: 'T2', fallbackStepId: 'fb' },
            fb: { op: 'transform', input: 'rescue' }
        }
    }, { verifyPlugins: false });
    assert.equal(sharedFbCheck.valid, false);
    assert.match(sharedFbCheck.errors.join(' '), /cannot be shared by multiple steps/);

    const dualIdentityCheck = probeEngine.compileTopology({
        id: 'dual_id_bad',
        steps: {
            a: { op: 'tool', tool: 'T1', fallbackStepId: 'fb' },
            fb: { op: 'transform', input: 'rescue' }
        },
        outputs: { leak: '$steps.fb.text' }
    }, { verifyPlugins: false });
    assert.equal(dualIdentityCheck.valid, false);
    assert.match(dualIdentityCheck.errors.join(' '), /cannot directly reference fallback step/);

    const indirectCycleCheck = probeEngine.compileTopology({
        id: 'indirect_fb_cycle',
        steps: {
            a: { op: 'tool', tool: 'T1', fallbackStepId: 'fb' },
            downstreamOfA: { op: 'transform', input: '$steps.a.text' },
            fb: { op: 'transform', input: '$steps.downstreamOfA.text' }
        }
    }, { verifyPlugins: false });
    assert.equal(indirectCycleCheck.valid, false);
    assert.match(indirectCycleCheck.errors.join(' '), /Circular dependency detected/);

    // A04. Multi-level fallback lineage (A -> B -> C) & failed onError:'continue' fallback must NOT rescue
    const multiFbEngine = new WorkflowEngine({
        workflowsDir,
        runsDir,
        toolDispatcher: async (toolName) => {
            if (toolName === 'StepATool') {
                throw new Error(JSON.stringify({
                    plugin_execution_error: `Vault leak ${VAULT_BASENAME}`,
                    tool_call_record_id: 'tcr-A-primary-fail'
                }));
            }
            if (toolName === 'StepBTool') {
                throw new Error(JSON.stringify({
                    plugin_execution_error: 'Secondary failed',
                    tool_call_record_id: 'tcr-B-secondary-fail'
                }));
            }
            if (toolName === 'StepCTool') {
                return { original_plugin_output: 'TERTIARY_WIN', tool_call_record_id: 'tcr-C-tertiary-ok' };
            }
            throw new Error('Unexpected tool');
        }
    });

    const multiSnap = await multiFbEngine.runWorkflow({
        id: 'a04_multilevel_rescue',
        steps: {
            stepA: { op: 'tool', tool: 'StepATool', fallbackStepId: 'stepB' },
            stepB: { op: 'tool', tool: 'StepBTool', fallbackStepId: 'stepC' },
            stepC: { op: 'tool', tool: 'StepCTool' }
        },
        outputs: { final: '$steps.stepA.text' }
    });
    assert.equal(multiSnap.status, 'succeeded');
    assert.equal(multiSnap.outputs.final, 'TERTIARY_WIN');
    assert.equal(multiSnap.steps.stepA.status, 'rescued');
    assert.equal(multiSnap.steps.stepA.tcrId, 'tcr-A-primary-fail');
    assert.equal(multiSnap.steps.stepA.effectiveTcrId, 'tcr-C-tertiary-ok');
    assert.deepEqual(multiSnap.steps.stepA.rescueChain, ['stepB', 'stepC']);
    assert.equal(multiSnap.steps.stepA.originalError.includes(VAULT_BASENAME), false, 'WorkflowEngine must redact Vault path in thrown error');
    assert.equal(multiSnap.steps.stepB.status, 'rescued');
    assert.equal(multiSnap.steps.stepB.tcrId, 'tcr-B-secondary-fail');
    assert.equal(multiSnap.steps.stepB.effectiveTcrId, 'tcr-C-tertiary-ok');
    assert.equal(multiSnap.steps.stepC.status, 'succeeded');
    assert.equal(multiSnap.steps.stepC.tcrId, 'tcr-C-tertiary-ok');

    let badContRunId = null;
    await assert.rejects(
        multiFbEngine.runWorkflow({
            id: 'a04_continue_fb_no_rescue',
            steps: {
                primaryStrict: { op: 'tool', tool: 'StepATool', fallbackStepId: 'fbContinueFail' },
                fbContinueFail: { op: 'tool', tool: 'StepBTool', onError: 'continue' }
            }
        }, {}, {
            onEvent: (pkt) => { if (pkt.event === 'run.started') badContRunId = pkt.runId; }
        })
    );
    const badContSnap = multiFbEngine.getRun(badContRunId);
    assert.equal(badContSnap.status, 'failed');
    assert.equal(badContSnap.steps.fbContinueFail.status, 'failed');
    assert.equal(badContSnap.steps.primaryStrict.status, 'failed');

    // A05. Strict Pin-Data admission rejects failed, empty, missing, and ok:false pins and marks step 'failed'
    const pinStoreRecords = new Map([
        ['tcr-fail-rec', { id: 'tcr-fail-rec', status: 'failure', success: false, errorText: 'Boom' }],
        ['tcr-empty-rec', { id: 'tcr-empty-rec', status: 'success', success: true, returnContent: null, result: null }],
        ['tcr-err-body', { id: 'tcr-err-body', status: 'success', success: true, returnContent: { plugin_error: 'Soft plugin error' } }]
    ]);
    const pinEngine = new WorkflowEngine({
        workflowsDir,
        runsDir,
        recordStore: { getRecordById: (id) => pinStoreRecords.get(id) || null },
        toolDispatcher: async () => ({ original_plugin_output: 'LIVE' })
    });
    const pinDef = {
        id: 'a05_pin_guard',
        steps: { s1: { op: 'tool', tool: 'AnyTool' } }
    };
    for (const badPin of [
        'tcr-fail-rec',
        'tcr-empty-rec',
        'tcr-err-body',
        'tcr-nonexistent-404',
        { ok: false, status: 'failed', text: 'Inline failed envelope' }
    ]) {
        let pinRunId = null;
        await assert.rejects(
            pinEngine.runWorkflow(pinDef, {}, {
                pinnedSteps: { s1: badPin },
                onEvent: (pkt) => { if (pkt.event === 'run.started') pinRunId = pkt.runId; }
            })
        );
        const failedPinSnap = pinEngine.getRun(pinRunId);
        assert.equal(failedPinSnap.status, 'failed');
        assert.equal(failedPinSnap.steps.s1.status, 'failed', 'Rejected pin must settle step status as failed, not queued');
    }

    // C01. Backend inputsSchema type, range, null-required, and enum validation
    const schemaDef = {
        id: 'c01_input_schema',
        inputsSchema: {
            type: 'object',
            required: ['count', 'mode'],
            properties: {
                count: { type: 'integer', minimum: 1, default: 5 },
                mode: { type: 'string', enum: ['fast', 'deep'] }
            }
        },
        steps: { noop: { op: 'transform', input: '$inputs.count' } }
    };
    await assert.rejects(probeEngine.runWorkflow(schemaDef, { count: '16', mode: 'fast' }), WorkflowValidationError);
    await assert.rejects(probeEngine.runWorkflow(schemaDef, { count: -2, mode: 'fast' }), WorkflowValidationError);
    await assert.rejects(probeEngine.runWorkflow(schemaDef, { count: null, mode: 'fast' }), WorkflowValidationError);
    await assert.rejects(probeEngine.runWorkflow(schemaDef, { count: 3, mode: 'illegal_mode' }), WorkflowValidationError);
    const validSchemaSnap = await probeEngine.runWorkflow(schemaDef, { mode: 'deep' });
    assert.equal(validSchemaSnap.outputs.noop, 5);

    // C02, C03, C04, C05, C06, C08, C10 combined verification
    let activeLeaf = 0;
    let peakLeaf = 0;
    const cEngine = new WorkflowEngine({
        workflowsDir,
        runsDir,
        toolDispatcher: async (toolName, args) => {
            activeLeaf += 1;
            peakLeaf = Math.max(peakLeaf, activeLeaf);
            await new Promise(r => setTimeout(r, 12));
            activeLeaf -= 1;
            if (args.item === 'FAIL_ITEM') {
                throw new Error('Item error');
            }
            if (toolName === 'MediaTool') {
                return {
                    text: 'Rendered image',
                    image_url: 'https://example.com/render.png',
                    tool_call_record_id: 'tcr-media-1'
                };
            }
            return { val: `OK:${args.item}` };
        }
    });

    const multiFeatureDef = {
        id: 'c_series_convergence',
        config: { maxConcurrency: 2 },
        steps: {
            // Short leaf branch (layer 0, out-degree 0) + media persistence (C02 + C10)
            shortMediaLeaf: {
                op: 'tool',
                tool: 'MediaTool'
            },
            // Prose mentioning $steps.nonexistent_ghost without {{...}} must NOT create phantom dependency error (C08)
            seedList: {
                op: 'transform',
                input: ['a', 'FAIL_ITEM', 'c', 'd', 'e']
            },
            mapOne: {
                op: 'map',
                items: '$steps.seedList.data',
                maxItems: 2,
                concurrency: 3,
                itemErrorPolicy: 'continue',
                iterator: { op: 'tool', tool: 'WorkerA', args: { item: '$item' } }
            },
            mapTwo: {
                op: 'map',
                items: '$steps.seedList.data',
                maxItems: 2,
                concurrency: 3,
                itemErrorPolicy: 'continue',
                iterator: { op: 'tool', tool: 'WorkerB', args: { item: '$item' } }
            },
            longLeaf: {
                op: 'transform',
                transformOp: 'template',
                input: '$steps.mapOne.data',
                template: 'Doc mentions literal $steps.nonexistent_ghost safely; real={{$steps.mapOne.data[0].val}} & {{$steps.mapTwo.data[0].val}}'
            }
        }
    };

    const sharedAbort = new AbortController();
    let diskExistedAtFinishedEvent = false;
    let lastSnap = null;
    for (let i = 0; i < 6; i++) {
        lastSnap = await cEngine.runWorkflow(multiFeatureDef, {}, {
            signal: sharedAbort.signal,
            onEvent: (pkt) => {
                if (pkt.event === 'run.finished') {
                    const diskCopy = cEngine._readRunFromDisk(pkt.runId);
                    diskExistedAtFinishedEvent = Boolean(diskCopy && diskCopy.status === 'succeeded');
                }
            }
        });
    }

    assert.equal(getEventListeners(sharedAbort.signal, 'abort').length, 0, 'C05: zero parent AbortSignal listeners leaked after 6 runs');
    assert.equal(diskExistedAtFinishedEvent, true, 'C06: snapshot must already be persisted on disk when run.finished fires');
    assert.ok(peakLeaf <= 2, `C04: shared leaf concurrency budget must stay <= 2, got ${peakLeaf}`);
    assert.ok(Object.hasOwn(lastSnap.outputs, 'shortMediaLeaf') && Object.hasOwn(lastSnap.outputs, 'longLeaf'), 'C02: unequal-depth zero-out-degree leaves both collected');
    assert.equal(Object.hasOwn(lastSnap.outputs, 'seedList'), false, 'C02: non-leaf intermediate node excluded from default terminal outputs');
    assert.deepEqual(lastSnap.steps.mapOne.mapStats.truncated, true, 'C03: mapStats marks truncation');
    assert.equal(lastSnap.steps.mapOne.mapStats.totalInput, 5);
    assert.equal(lastSnap.steps.mapOne.mapStats.processed, 2);
    assert.equal(lastSnap.steps.mapOne.mapStats.succeededCount, 1);
    assert.equal(lastSnap.steps.mapOne.mapStats.failedCount, 1);
    assert.equal(lastSnap.steps.shortMediaLeaf.media?.[0]?.url, 'https://example.com/render.png', 'C10: non-Base64 media URL persisted on stepRecord');

    // B01 Backend SSE: missing workflow / pre-start non-validation error emits structured run.error frame instead of empty stream
    const token = 'Phase5SseToken';
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const { server: sseSrv } = createLocalHumanTool({
        tokenHash,
        workflowEngine: cEngine,
        http: { MediaTool: [null] },
        dispatch: async () => ({ ok: true })
    });
    sseSrv.listen({ port: 0, host: '127.0.0.1' });
    await once(sseSrv, 'listening');
    t.after(() => new Promise(resolve => {
        sseSrv.close(() => resolve());
        sseSrv.closeAllConnections?.();
    }));
    const ssePort = sseSrv.address().port;
    const missingWfSseRes = await fetch(`http://127.0.0.1:${ssePort}/v1/human/workflows/missing_wf_id_404/run`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream'
        },
        body: JSON.stringify({ stream: true, inputs: {} })
    });
    assert.equal(missingWfSseRes.status, 200);
    const sseText = await missingWfSseRes.text();
    assert.match(sseText, /event:\s*run\.error/, 'B01: SSE endpoint must emit terminal run.error frame on non-validation pre-start errors');
});

test('Phase 5.1 Modular Invariants (D01, D02, D04, D07-D12): syntax-directed payloads, null-tcr rescue, settleStep convergence, commit lock, and SQL pushdown', async (t) => {
    const { workflowsDir, runsDir } = makeTempDirs(t);

    await t.test('D04 Invariant 1: business field names (value/name/label/description/dependsOn/fallbackStepId) preserve dependencies across all 24 permutations and catch invalid outputs.name', async () => {
        const candidateKeys = ['value', 'name', 'label', 'description', 'dependsOn', 'fallbackStepId'];

        for (const bizKey of candidateKeys) {
            for (const reverseOrder of [false, true]) {
                for (const maxConcurrency of [1, 2]) {
                    const sourceStep = { op: 'tool', tool: 'DelayedSource' };
                    const consumerStep = {
                        op: 'tool',
                        tool: 'Consumer',
                        args: {
                            [bizKey]: '$steps.S.data.token',
                            nested: { [bizKey]: '{{$steps.S.data.token}}' }
                        }
                    };
                    const steps = reverseOrder
                        ? { C: consumerStep, S: sourceStep }
                        : { S: sourceStep, C: consumerStep };

                    const eng = new WorkflowEngine({
                        workflowsDir,
                        runsDir,
                        toolDispatcher: async (toolName, args) => {
                            if (toolName === 'DelayedSource') {
                                await new Promise(r => setTimeout(r, 18));
                                return { token: 'READY' };
                            }
                            return {
                                top: args[bizKey] || 'MISSING',
                                nested: args.nested?.[bizKey] || 'MISSING'
                            };
                        }
                    });

                    const compiled = eng.compileTopology({ id: `d04_${bizKey}`, steps }, { verifyPlugins: false });
                    assert.equal(compiled.valid, true);
                    assert.deepEqual(compiled.dependencies.C, ['S'], `D04 failed static dependency on key "${bizKey}"`);

                    const snap = await eng.runWorkflow({
                        id: `d04_${bizKey}`,
                        config: { maxConcurrency },
                        steps,
                        outputs: { [bizKey]: '$steps.C.data.top', nested: '$steps.C.data.nested' }
                    });
                    assert.equal(snap.outputs[bizKey], 'READY', `D04 top field "${bizKey}" lost dependency`);
                    assert.equal(snap.outputs.nested, 'READY', `D04 nested field "${bizKey}" lost dependency`);
                }
            }
        }

        const eng = new WorkflowEngine({ workflowsDir, runsDir });
        const badOutputsCheck = eng.compileTopology({
            id: 'd04_bad_outputs_name',
            steps: { s1: { op: 'transform', input: 'ok' } },
            outputs: { name: '$steps.missing_ghost.text' }
        }, { verifyPlugins: false });
        assert.equal(badOutputsCheck.valid, false, 'D04: outputs.name referencing unknown step must fail compilation');
        assert.match(badOutputsCheck.errors.join(' '), /unknown step "\$steps\.missing_ghost"/);
    });

    await t.test('D01 Invariant 2: multi-level fallback ending in transform or llm keeps effectiveTcrId === null, and dual failure preserves each step own failed tcrId', async () => {
        for (const terminalMode of ['transform', 'llm']) {
            const eng = new WorkflowEngine({
                workflowsDir,
                runsDir,
                llmClient: async () => 'LLM_RESCUED_OK',
                toolDispatcher: async (toolName) => {
                    if (toolName === 'PrimaryA') {
                        throw new Error(JSON.stringify({ plugin_execution_error: 'A fail', tool_call_record_id: 'tcr-A-fail' }));
                    }
                    if (toolName === 'SecondaryB') {
                        throw new Error(JSON.stringify({ plugin_execution_error: 'B fail', tool_call_record_id: 'tcr-B-fail' }));
                    }
                    throw new Error('Unexpected tool');
                }
            });

            const terminalStep = terminalMode === 'transform'
                ? { op: 'transform', input: 'TRANSFORM_RESCUED_OK' }
                : { op: 'llm', prompt: 'Rescue without tool tcr' };

            const snap = await eng.runWorkflow({
                id: `d01_no_tcr_${terminalMode}`,
                steps: {
                    stepA: { op: 'tool', tool: 'PrimaryA', fallbackStepId: 'stepB' },
                    stepB: { op: 'tool', tool: 'SecondaryB', fallbackStepId: 'stepC' },
                    stepC: terminalStep
                },
                outputs: { text: '$steps.stepA.text' }
            });

            assert.equal(snap.status, 'succeeded');
            assert.equal(snap.steps.stepA.tcrId, 'tcr-A-fail');
            assert.equal(snap.steps.stepA.effectiveTcrId, null, `D01 (${terminalMode}): stepA effectiveTcrId must be null, never tcr-B-fail`);
            assert.equal(snap.steps.stepB.tcrId, 'tcr-B-fail');
            assert.equal(snap.steps.stepB.effectiveTcrId, null, `D01 (${terminalMode}): stepB effectiveTcrId must be null`);
            assert.equal(snap.steps.stepC.tcrId, null);
        }

        // Dual failure: both A and B fail -> A keeps tcr-A-fail, B keeps tcr-B-fail
        let dualFailRunId = null;
        const failEng = new WorkflowEngine({
            workflowsDir,
            runsDir,
            toolDispatcher: async (toolName) => {
                if (toolName === 'PrimaryA') {
                    throw new Error(JSON.stringify({ plugin_execution_error: 'Primary boom', tool_call_record_id: 'tcr-own-A-fail' }));
                }
                throw new Error(JSON.stringify({ plugin_execution_error: 'Backup boom', tool_call_record_id: 'tcr-own-B-fail' }));
            }
        });
        await assert.rejects(
            failEng.runWorkflow({
                id: 'd01_dual_fail',
                steps: {
                    stepA: { op: 'tool', tool: 'PrimaryA', fallbackStepId: 'stepB' },
                    stepB: { op: 'tool', tool: 'BackupB' }
                }
            }, {}, { onEvent: (p) => { if (p.event === 'run.started') dualFailRunId = p.runId; } })
        );
        const dualSnap = failEng.getRun(dualFailRunId);
        assert.equal(dualSnap.steps.stepA.tcrId, 'tcr-own-A-fail', 'D01: primary failed tcrId must not be overwritten by fallback failure');
        assert.equal(dualSnap.steps.stepB.tcrId, 'tcr-own-B-fail');
        assert.match(dualSnap.steps.stepA.error, /Primary boom.*Backup boom/);
    });

    await t.test('D07, D08, D09: settleStep emits error:null on retry recovery, settles interrupted siblings on cancel/hard-fail, locks cancelRun during commit, and reports persisted:false on disk I/O error', async () => {
        let attempts = 0;
        const ssePackets = [];
        const eng = new WorkflowEngine({
            workflowsDir,
            runsDir,
            toolDispatcher: async (toolName) => {
                if (toolName === 'FlakyOnce') {
                    attempts += 1;
                    if (attempts === 1) throw new Error('First transient error');
                    return { original_plugin_output: 'RECOVERED' };
                }
                if (toolName === 'ContinueFail') {
                    throw new Error('Soft continue failure');
                }
                return { original_plugin_output: 'OK' };
            }
        });

        const snap = await eng.runWorkflow({
            id: 'd07_settle_equivalence',
            steps: {
                flaky: { op: 'tool', tool: 'FlakyOnce', retry: { maxRetries: 1, backoffMs: 5 } },
                softFail: { op: 'tool', tool: 'ContinueFail', onError: 'continue' }
            }
        }, {}, { onEvent: (p) => ssePackets.push(p) });

        const flakyFinishedFrame = [...ssePackets].reverse().find(p => p.event === 'step.state' && p.stepId === 'flaky');
        assert.equal(flakyFinishedFrame.status, 'succeeded');
        assert.equal(flakyFinishedFrame.error, null, 'D07: succeeded frame after retry must explicitly carry error: null');

        const softFailFrame = [...ssePackets].reverse().find(p => p.event === 'step.state' && p.stepId === 'softFail');
        assert.equal(softFailFrame.status, 'failed');
        assert.match(softFailFrame.error, /Soft continue failure/, 'D07: onError:continue step.state frame must carry error');
        assert.equal(snap.persisted, true);

        // Hard-fail sibling interruption emits terminal step.state for sibling running step
        const siblingEvents = [];
        const sibEng = new WorkflowEngine({
            workflowsDir,
            runsDir,
            toolDispatcher: async (toolName) => {
                if (toolName === 'FastBomb') {
                    await new Promise(r => setTimeout(r, 8));
                    throw new Error('Hard crash');
                }
                await new Promise(r => setTimeout(r, 80));
                return { ok: true };
            }
        });
        await assert.rejects(
            sibEng.runWorkflow({
                id: 'd07_sibling_hardfail',
                steps: {
                    bomb: { op: 'tool', tool: 'FastBomb' },
                    slowSibling: { op: 'tool', tool: 'SlowSibling' }
                }
            }, {}, { onEvent: (p) => siblingEvents.push(p) })
        );
        const lastSlowFrame = [...siblingEvents].reverse().find(p => p.event === 'step.state' && p.stepId === 'slowSibling');
        assert.equal(lastSlowFrame.status, 'failed', 'D07: interrupted running sibling must emit terminal failed step.state before run.finished');

        // D08: cancelRun returns false during _persistRunSnapshot commit window
        let cancelDuringPersistResult = null;
        const slowPersistEng = new WorkflowEngine({ workflowsDir, runsDir });
        const origPersist = slowPersistEng._persistRunSnapshot.bind(slowPersistEng);
        slowPersistEng._persistRunSnapshot = async (s) => {
            cancelDuringPersistResult = slowPersistEng.cancelRun(s.runId, 'Too late cancel');
            return origPersist(s);
        };
        const committedSnap = await slowPersistEng.runWorkflow({
            id: 'd08_commit_lock',
            steps: { s1: { op: 'transform', input: 'DONE' } }
        });
        assert.equal(committedSnap.status, 'succeeded');
        assert.equal(cancelDuringPersistResult, false, 'D08: cancelRun must return false once run has entered final commit persistence');

        // D09: Unwritable runsDir reports persisted: false without losing succeeded business output
        const blockedRunsFile = path.join(workflowsDir, 'not_a_directory_blocker');
        fs.writeFileSync(blockedRunsFile, 'blocker');
        const unpersistedEng = new WorkflowEngine({ workflowsDir, runsDir: blockedRunsFile });
        let finishedFrame = null;
        const memOnlySnap = await unpersistedEng.runWorkflow({
            id: 'd09_persist_failure_observable',
            steps: { s1: { op: 'transform', input: 'MEM_OK' } }
        }, {}, { onEvent: (p) => { if (p.event === 'run.finished') finishedFrame = p; } });
        assert.equal(memOnlySnap.status, 'succeeded');
        assert.equal(memOnlySnap.persisted, false, 'D09: failed disk archival must mark snapshot.persisted = false');
        assert.ok(typeof memOnlySnap.persistError === 'string' && memOnlySnap.persistError.length > 0);
        assert.equal(finishedFrame?.persisted, false);
    });

    await t.test('D10 & D11: recursive JSON Schema validation and static operator/predicate/fallback-depth>3 compile gates', async () => {
        const eng = new WorkflowEngine({ workflowsDir, runsDir });

        const recSchemaDef = {
            id: 'd10_recursive_schema',
            inputsSchema: {
                type: 'object',
                required: ['emptyAllowed'],
                properties: {
                    nums: { type: 'array', items: { type: 'integer' } },
                    cfg: {
                        type: 'object',
                        required: ['limit'],
                        properties: { limit: { type: 'integer', minimum: 1 } }
                    },
                    nullableChoice: { type: ['string', 'null'], enum: ['alpha', 'beta'] },
                    badDefaultNum: { type: 'integer', minimum: 10, default: 2 },
                    emptyAllowed: { type: 'string', minLength: 0 }
                }
            },
            steps: { s1: { op: 'transform', input: '$inputs.emptyAllowed' } }
        };

        await assert.rejects(eng.runWorkflow(recSchemaDef, { emptyAllowed: '', nums: [1, 'x'] }), WorkflowValidationError);
        await assert.rejects(eng.runWorkflow(recSchemaDef, { emptyAllowed: '', cfg: { limit: '5' } }), WorkflowValidationError);
        await assert.rejects(eng.runWorkflow(recSchemaDef, { emptyAllowed: '', nullableChoice: null }), WorkflowValidationError);
        await assert.rejects(eng.runWorkflow(recSchemaDef, { emptyAllowed: '', badDefaultNum: null }), WorkflowValidationError);

        const validEmptySnap = await eng.runWorkflow({
            id: 'd10_empty_min0_ok',
            inputsSchema: {
                type: 'object',
                required: ['emptyAllowed'],
                properties: { emptyAllowed: { type: 'string', minLength: 0 } }
            },
            steps: { s1: { op: 'transform', input: '$inputs.emptyAllowed' } }
        }, { emptyAllowed: '' });
        assert.equal(validEmptySnap.outputs.s1, '');

        // D11 static operator/predicate/depth gates
        for (const invalidDef of [
            { id: 'bad_tf', steps: { s: { op: 'transform', kind: 'nonexistentKind' } } },
            { id: 'bad_map_llm', steps: { s: { op: 'map', items: [1], iterator: { op: 'llm', prompt: '   ' } } } },
            { id: 'bad_sw', steps: { s: { op: 'switch', value: 'x', cases: [{ match: { unknownPred: 'y' } }] } } },
            { id: 'bad_join', steps: { s: { op: 'transform', joinMode: 'invalidJoin', input: 'x' } } },
            {
                id: 'too_deep_fb',
                steps: {
                    n1: { op: 'transform', input: 1, fallbackStepId: 'n2' },
                    n2: { op: 'transform', input: 2, fallbackStepId: 'n3' },
                    n3: { op: 'transform', input: 3, fallbackStepId: 'n4' },
                    n4: { op: 'transform', input: 4, fallbackStepId: 'n5' },
                    n5: { op: 'transform', input: 5 }
                }
            }
        ]) {
            const res = eng.compileTopology(invalidDef, { verifyPlugins: false });
            assert.equal(res.valid, false, `D11 expected invalid definition "${invalidDef.id}" to fail compileTopology`);
        }
    });

    await t.test('D02 & D12: /v1/human/records detail=true|1 returns full payload, and SQLite multi-tool IN/NOT IN pushdown hits offset #151 in 1 query', async (tSub) => {
        const { createRequire } = require('node:module');
        const { compileFunction } = require('node:vm');
        const { createWorkflowManagerService } = require('../Plugin/WorkflowManager');

        const tmpDbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-p51-sql-'));
        const storeFilename = require.resolve('../modules/toolCallRecordStore');
        const storeModule = { exports: {} };
        compileFunction(fs.readFileSync(storeFilename, 'utf8'), ['require', 'module', '__dirname'], { filename: storeFilename })(
            createRequire(storeFilename), storeModule, path.join(tmpDbRoot, 'modules')
        );
        const store = storeModule.exports;
        tSub.after(() => {
            store.shutdown();
            fs.rmSync(tmpDbRoot, { recursive: true, force: true });
        });
        fs.mkdirSync(path.dirname(store.CONFIG_PATH), { recursive: true });
        fs.writeFileSync(store.CONFIG_PATH, JSON.stringify({ enabled: true, autoCleanupEnabled: false, listPayloadPreviewChars: 20 }));

        // Insert 201 records: DesiredTool is buried 151 rows deep under noise records
        const longPayload = { nestedDetailText: 'X'.repeat(120) };
        for (let idx = 0; idx < 201; idx++) {
            const tName = idx === 50 ? 'DesiredAlpha' : 'NoiseTool';
            const h = store.beginRecord({ toolName: tName, args: { maid: 'Analyst', seq: idx }, sourceNode: 'post' });
            store.finishRecord(h, { success: true, result: longPayload });
        }

        // D12: multi-tool filter ['DesiredAlpha', 'DesiredBeta'] with limit=1 finds DesiredAlpha via SQLite IN pushdown!
        const wfMgr = createWorkflowManagerService({
            workflowEngine: new WorkflowEngine({ workflowsDir, runsDir, recordStore: store }),
            recordStore: store
        });
        const found = await wfMgr.processToolCall({
            command: 'ListRecentRecords',
            maid: 'Analyst',
            toolNames: ['DesiredAlpha', 'DesiredBeta'],
            limit: 1
        });
        assert.equal(found.count, 1, 'D12: SQLite multi-tool IN pushdown must locate deep record without exhausting 5-page cap');
        assert.equal(found.records[0].toolName, 'DesiredAlpha');

        // D02: HTTP /v1/human/records?detail=true AND ?detail=1 both return un-truncated object callContent/returnContent
        const token = 'D02DetailToken';
        const tokenHash = createHash('sha256').update(token).digest('hex');
        const { server } = createLocalHumanTool({
            tokenHash,
            recordStore: store,
            http: { NoiseTool: [null] },
            dispatch: async () => ({ ok: true })
        });
        server.listen({ port: 0, host: '127.0.0.1' });
        await once(server, 'listening');
        tSub.after(() => new Promise(resolve => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        }));
        const port = server.address().port;

        for (const detailParam of ['true', '1']) {
            const res = await fetch(`http://127.0.0.1:${port}/v1/human/records?limit=1&detail=${detailParam}`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            const body = await res.json();
            assert.equal(typeof body.records[0].returnContent, 'object', `detail=${detailParam} must return full parsed object, not 20-char preview string`);
            assert.equal(body.records[0].returnContent.nestedDetailText.length, 120);
        }
        store.shutdown();
    });
});

test('Phase 5.2 Final Closure: E01 Map iterator AtomicOperator gate, E03 publish-after-rename snapshot atomicity, and E05 DistillFromRecords scan diagnostics', async (t) => {
    const { workflowsDir, runsDir } = makeTempDirs(t);

    await t.test('E01: compileTopology rejects unimplemented step-level scheduling policies on map.iterator while allowing upstream filterArray and map-level policies', async () => {
        const eng = new WorkflowEngine({
            workflowsDir,
            runsDir,
            toolDispatcher: async (_tool, args) => ({ doubled: Number(args.val) * 2 }),
            llmClient: async ({ prompt }) => `LLM:${prompt}`
        });

        const rejectedCases = [
            { key: 'when', spec: { op: 'tool', tool: 'Echo', when: false, args: { val: '$item' } } },
            { key: 'when', spec: { op: 'tool', tool: 'Echo', when: { left: '$item', op: '>', right: 1 }, args: { val: '$item' } } },
            { key: 'when', spec: { op: 'llm', when: false, prompt: 'Item $item' } },
            { key: 'when', spec: { op: 'transform', when: false, input: '$item' } },
            { key: 'retry', spec: { op: 'tool', tool: 'Echo', retry: { maxRetries: 1 }, args: { val: '$item' } } },
            { key: 'onError', spec: { op: 'tool', tool: 'Echo', onError: 'continue', args: { val: '$item' } } },
            { key: 'fallbackStepId', spec: { op: 'tool', tool: 'Echo', fallbackStepId: 'fb', args: { val: '$item' } } },
            { key: 'dependsOn', spec: { op: 'transform', dependsOn: ['pre'], input: '$item' } },
            { key: 'joinMode', spec: { op: 'transform', joinMode: 'any', input: '$item' } },
            { key: 'itemErrorPolicy', spec: { op: 'tool', tool: 'Echo', itemErrorPolicy: 'continue', args: { val: '$item' } } }
        ];

        for (const [idx, c] of rejectedCases.entries()) {
            const def = {
                id: `e01_reject_${idx}`,
                steps: {
                    pre: { op: 'transform', input: [1, 2, 3] },
                    fb: { op: 'transform', input: 'fallback' },
                    m: {
                        op: 'map',
                        items: '$steps.pre.data',
                        iterator: c.spec
                    }
                }
            };
            const compiled = eng.compileTopology(def, { verifyPlugins: false });
            assert.equal(compiled.valid, false, `E01 must reject map.iterator.${c.key}`);
            assert.ok(
                compiled.errors.some(msg => msg.includes(`"${c.key}"`) && msg.includes('AtomicOperator')),
                `Expected actionable AtomicOperator diagnostic for "${c.key}", got: ${compiled.errors.join(' | ')}`
            );
            await assert.rejects(eng.runWorkflow(def), WorkflowValidationError);
        }

        // Canonical orthogonal pattern: upstream filterArray + map-level when/retry/itemErrorPolicy + pure AtomicOperator iterator
        const cleanSnap = await eng.runWorkflow({
            id: 'e01_orthogonal_valid',
            steps: {
                filtered: {
                    op: 'transform',
                    input: [1, 2, 3, 4],
                    pipeline: [{ kind: 'filterArray', op: '>', value: 2 }]
                },
                mapped: {
                    op: 'map',
                    when: { left: 1, op: '==', right: 1 },
                    retry: { maxRetries: 1, initialDelayMs: 5 },
                    itemErrorPolicy: 'stop',
                    items: '$steps.filtered.data',
                    iterator: {
                        op: 'tool',
                        tool: 'Echo',
                        args: { val: '$item' }
                    }
                }
            },
            outputs: { result: '$steps.mapped.data' }
        });
        assert.equal(cleanSnap.status, 'succeeded');
        assert.deepEqual(cleanSnap.outputs.result.map(x => x.doubled), [6, 8]);
    });

    await t.test('E03: _persistRunSnapshot keeps memory persisted=null until atomic rename completes and unlinks orphan .tmp file on rename failure', async () => {
        const fsp = require('node:fs/promises');
        const isolatedRunsDir = path.join(runsDir, 'e03_isolated');
        fs.mkdirSync(isolatedRunsDir, { recursive: true });

        const eng = new WorkflowEngine({ workflowsDir, runsDir: isolatedRunsDir });
        const origRename = fsp.rename;

        // 1. Mid-commit window: intercept fsp.rename after tmp write completes
        let releaseRename;
        let midWindowObserved = null;
        fsp.rename = async (src, dest) => {
            for (const entry of eng.activeRuns.values()) {
                midWindowObserved = {
                    runId: entry.snapshot.runId,
                    memStatus: entry.snapshot.status,
                    memPersisted: entry.snapshot.persisted,
                    tmpExists: fs.existsSync(src),
                    destExists: fs.existsSync(dest),
                    cancelAccepted: eng.cancelRun(entry.snapshot.runId, 'late cancel during rename')
                };
            }
            await new Promise(resolve => { releaseRename = resolve; });
            return origRename.call(fsp, src, dest);
        };

        try {
            const runPromise = eng.runWorkflow({
                id: 'e03_mid_commit_probe',
                steps: { s1: { op: 'transform', input: 'OK' } }
            });
            while (!releaseRename) {
                await new Promise(r => setTimeout(r, 5));
            }
            assert.ok(midWindowObserved, 'Must observe in-flight rename window');
            assert.equal(midWindowObserved.memStatus, 'succeeded');
            assert.equal(midWindowObserved.memPersisted, null, 'E03: memory snapshot must keep persisted=null until rename finishes');
            assert.equal(midWindowObserved.tmpExists, true);
            assert.equal(midWindowObserved.destExists, false);
            assert.equal(midWindowObserved.cancelAccepted, false);

            releaseRename();
            const finishedSnap = await runPromise;
            assert.equal(finishedSnap.persisted, true, 'E03: memory snapshot transitions to persisted=true after rename');
            const diskCopy = eng._readRunFromDisk(finishedSnap.runId);
            assert.equal(diskCopy?.persisted, true, 'E03: disk JSON must record persisted=true');
        } finally {
            fsp.rename = origRename;
        }

        // 2. Simulated rename failure: sets persisted=false and cleans up orphan .tmp file
        const failRunsDir = path.join(runsDir, 'e03_rename_fail');
        fs.mkdirSync(failRunsDir, { recursive: true });
        const engFail = new WorkflowEngine({ workflowsDir, runsDir: failRunsDir });

        fsp.rename = async () => {
            throw new Error('EPERM: simulated atomic rename failure');
        };
        try {
            const failedPersistSnap = await engFail.runWorkflow({
                id: 'e03_rename_fail_probe',
                steps: { s1: { op: 'transform', input: 'STILL_SUCCEEDED' } }
            });
            assert.equal(failedPersistSnap.status, 'succeeded');
            assert.equal(failedPersistSnap.persisted, false);
            assert.match(failedPersistSnap.persistError || '', /simulated atomic rename failure/);

            const remainingFiles = [];
            const walk = (dir) => {
                for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, ent.name);
                    if (ent.isDirectory()) walk(full);
                    else remainingFiles.push(ent.name);
                }
            };
            walk(failRunsDir);
            assert.deepEqual(remainingFiles, [], 'E03: failed rename must unlink temporary .tmp file leaving zero orphans');
        } finally {
            fsp.rename = origRename;
        }
    });

    await t.test('E05: DistillFromRecords forwards scannedCount and partial diagnostics in recentFilter mode while keeping explicit recordIds contract unchanged', async () => {
        const { createWorkflowManagerService } = require('../Plugin/WorkflowManager');
        const pluginManager = createFixturePluginManager();

        // Legacy paginated mock store that ignores toolNames pushdown and forces 5-page partial scan
        const allMockRows = [];
        for (let i = 0; i < 260; i++) {
            const isTarget = i === 10;
            allMockRows.push({
                id: `tcr-e05-${String(i).padStart(3, '0')}`,
                toolName: isTarget ? 'BilibiliFetch' : 'OtherNoiseTool',
                callerSignature: 'Analyst',
                status: 'success',
                success: true,
                startedAt: new Date(1798300000000 + i * 1000).toISOString(),
                callContent: isTarget
                    ? { command: 'fetch_video', video: 'BV1xx411c7mD' }
                    : { q: `noise_${i}` },
                returnContent: { ok: true, seq: i }
            });
        }

        const legacyStore = {
            queryRecords({ limit = 50, offset = 0 } = {}) {
                return {
                    status: 'ok',
                    total: allMockRows.length,
                    limit,
                    offset,
                    records: allMockRows.slice(offset, offset + limit)
                };
            },
            getRecordsByIds(ids) {
                return allMockRows.filter(r => ids.includes(r.id));
            }
        };

        const wfMgr = createWorkflowManagerService({
            workflowEngine: new WorkflowEngine({ workflowsDir, runsDir, pluginManager, recordStore: legacyStore }),
            pluginManager,
            recordStore: legacyStore
        });

        const listOut = await wfMgr.processToolCall({
            command: 'ListRecentRecords',
            maid: 'Analyst',
            toolNames: ['BilibiliFetch'],
            limit: 3
        });
        assert.equal(listOut.partial, true);
        assert.equal(listOut.scannedCount, 180);

        const distillRecent = await wfMgr.processToolCall({
            command: 'DistillFromRecords',
            maid: 'Analyst',
            workflowId: 'e05_distilled_recent',
            name: 'E05 Distilled Recent',
            recentFilter: {
                callerMaid: 'Analyst',
                toolNames: ['BilibiliFetch'],
                limit: 3
            }
        });
        assert.equal(distillRecent.status, 'success');
        assert.equal(distillRecent.scannedCount, listOut.scannedCount, 'E05: DistillFromRecords(recentFilter) must report scannedCount');
        assert.equal(distillRecent.partial, true, 'E05: DistillFromRecords(recentFilter) must report partial=true when scan cap reached');

        const distillExplicit = await wfMgr.processToolCall({
            command: 'DistillFromRecords',
            workflowId: 'e05_distilled_explicit',
            name: 'E05 Distilled Explicit',
            recordIds: ['tcr-e05-010']
        });
        assert.equal(distillExplicit.status, 'success');
        assert.equal(Object.hasOwn(distillExplicit, 'scannedCount'), false, 'Explicit recordIds mode keeps clean contract without scan fields');
        assert.equal(Object.hasOwn(distillExplicit, 'partial'), false);
    });
});
