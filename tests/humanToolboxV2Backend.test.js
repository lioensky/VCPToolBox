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
