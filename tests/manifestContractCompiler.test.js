'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    detectParameterDialect,
    normalizeCommandParameters,
    resolveRouteContract,
    compileInfCommand,
    compileInfPlugin,
    compileInfCatalog
} = require('../modules/manifestContractCompiler');

test('normalizes all 5 structured parameter dialects without losing types, defaults, or enums', () => {
    // 1. JSON Schema Object (including multi-type union & enum)
    const jsonSchemaCmd = {
        commandIdentifier: 'BilibiliSearch',
        invocation: { command: 'search' },
        parameters: {
            type: 'object',
            required: ['keyword'],
            properties: {
                keyword: { type: 'string', description: '关键词' },
                search_type: { type: 'string', enum: ['video', 'bili_user'], default: 'video' },
                snapshots: { type: ['string', 'array'], items: { type: ['string', 'number'] } }
            }
        }
    };
    assert.equal(detectParameterDialect(jsonSchemaCmd), 'json_schema_object');
    const norm1 = normalizeCommandParameters(jsonSchemaCmd);
    assert.deepEqual(norm1.params.map(p => [p.name, p.tsType, p.required, p.default]), [
        ['keyword', 'string', true, undefined],
        ['search_type', "'video'|'bili_user'", false, 'video'],
        ['snapshots', 'string|Array<string|number>', false, undefined]
    ]);

    // 2. Parameter object array (SciCalculator / LightMemo style)
    const arrayCmd = {
        commandIdentifier: 'SciCalculatorRequest',
        invocation: { injectCommand: false },
        parameters: [
            { name: 'expression', type: 'string', required: true, description: '数学表达式' },
            { name: 'maid', type: 'string', required: false }
        ]
    };
    assert.equal(detectParameterDialect(arrayCmd), 'parameter_array');
    const norm2 = normalizeCommandParameters(arrayCmd, { injectCommand: false });
    assert.equal(norm2.params.length, 1);
    assert.equal(norm2.params[0].name, 'expression');
    assert.deepEqual(norm2.jsonSchema.required, ['expression']);

    // 3. cmd.args object array (AnkiManage style)
    const argsObjCmd = {
        command: 'anki_add_note',
        args: [
            { name: 'deck', type: 'string', required: true },
            { name: 'dryRun', type: 'boolean', default: false }
        ]
    };
    assert.equal(detectParameterDialect(argsObjCmd), 'cmd_args_object_array');
    const norm3 = normalizeCommandParameters(argsObjCmd);
    assert.deepEqual(norm3.params.map(p => [p.name, p.jsonType, p.required]), [
        ['deck', 'string', true],
        ['dryRun', 'boolean', false]
    ]);

    // 4. cmd.args pure string array (SynchroVision style!)
    const argsStrCmd = {
        command: 'get_browser_history',
        args: ['limit', 'days_back', 'browser']
    };
    assert.equal(detectParameterDialect(argsStrCmd), 'cmd_args_string_array');
    const norm4 = normalizeCommandParameters(argsStrCmd);
    assert.deepEqual(norm4.params.map(p => p.name), ['limit', 'days_back', 'browser']);

    // 5. Flat param dictionary (legacy VCPHumanToolBox config style)
    const flatMapCmd = {
        command: 'Custom',
        parameters: {
            prompt: { type: 'string', required: true, description: '提示词' },
            steps: { type: 'integer', default: 20 }
        }
    };
    assert.equal(detectParameterDialect(flatMapCmd), 'flat_param_map');
    const norm5 = normalizeCommandParameters(flatMapCmd);
    assert.deepEqual(norm5.params.map(p => [p.name, p.jsonType, p.required, p.default]), [
        ['prompt', 'string', true, undefined],
        ['steps', 'integer', false, 20]
    ]);
});

test('preserves business parameter named `command` when injectCommand is false (ServerPowerShellExecutor guard)', () => {
    const shellManifest = {
        name: 'ServerPowerShellExecutor',
        displayName: 'PowerShell命令执行器',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'PowerShellExecutor',
                invocation: { injectCommand: false },
                shortDescription: '执行 PowerShell 命令并返回输出',
                parameters: {
                    type: 'object',
                    required: ['command', 'executionType'],
                    properties: {
                        command: { type: 'string', description: '待执行脚本' },
                        executionType: { type: 'string', enum: ['blocking', 'background'] }
                    }
                }
            }]
        }
    };

    const compiled = compileInfPlugin(shellManifest);
    assert.ok(compiled);
    assert.match(compiled.infText, /ServerPowerShellExecutor\(command:string, executionType:'blocking'\|'background'\)/);
});

test('resolves standard, custom action routeKey, direct call, and tutorialOnly phantom entries accurately', () => {
    // Custom routeKey = action (TomatoNovel)
    const tomato = {
        name: 'TomatoNovel',
        displayName: '番茄小说增强器',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'TomatoNovel',
                invocation: { routeKey: 'action', command: 'search', injectCommand: true },
                shortDescription: '按关键词搜索番茄小说',
                parameters: {
                    type: 'object',
                    required: ['query'],
                    properties: {
                        action: { type: 'string' },
                        query: { type: 'string' }
                    }
                }
            }]
        }
    };
    const compiledTomato = compileInfPlugin(tomato);
    assert.match(compiledTomato.infText, /-\s+\[action='search'\] TomatoNovel\(query:string\) — 按关键词搜索番茄小说/);

    // Case mismatch commandIdentifier vs invocation.command (GetUpVideos -> get_up_videos)
    const bili = {
        name: 'BilibiliFetch',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'GetUpVideos',
                invocation: { command: 'get_up_videos', numberedBatch: 'command1..N' },
                shortDescription: '列出 UP 主投稿视频',
                parameters: {
                    type: 'object',
                    required: ['mid'],
                    properties: { mid: { type: 'string' }, pn: { type: 'integer', default: 1 } }
                }
            }]
        }
    };
    const compiledBili = compileInfPlugin(bili);
    assert.match(compiledBili.infText, /-\s+get_up_videos\(mid:string, pn\?:integer=1\)/);
    assert.doesNotMatch(compiledBili.infText, /-\s+GetUpVideos\(/);
    assert.match(compiledBili.infText, /串行批处理: 支持 command1\.\.N/);

    // tutorialOnly phantom entry (VirusTotalAnalyzer#BatchAnalyze)
    const vt = {
        name: 'VirusTotalAnalyzer',
        capabilities: {
            invocationCommands: [
                {
                    commandIdentifier: 'AnalyzeFile',
                    command: 'AnalyzeFile',
                    shortDescription: '查毒分析文件',
                    parameters: [{ name: 'filePath', type: 'string', required: true }]
                },
                {
                    commandIdentifier: 'BatchAnalyze',
                    invocation: { tutorialOnly: true, numberedBatch: 'command1..N' },
                    description: '批量调用说明'
                }
            ]
        }
    };
    const compiledVt = compileInfPlugin(vt);
    assert.match(compiledVt.infText, /-\s+AnalyzeFile\(filePath:string\)/);
    assert.doesNotMatch(compiledVt.infText, /BatchAnalyze\(/);
    assert.match(compiledVt.infText, /串行批处理: 支持 command1\.\.N/);
});

test('defangs reactive VCP placeholders while preserving MediaRenderer and LoomController internal template tokens', () => {
    const media = {
        name: 'MediaRenderer',
        infDescription: '旧参数兼容 {{SOURCE_IMAGE}} 与 {{ASSET:id}}；Skill 模板支持 {{question}}；示例变量 {{VarCity}} 与 {{Port}}。',
        capabilities: {
            invocationCommands: [{
                command: 'RenderImage',
                shortDescription: '渲染静态图',
                parameters: [{ name: 'width', type: 'integer', required: true }]
            }]
        }
    };
    const compiled = compileInfPlugin(media);
    assert.ok(compiled.infText.includes('{{SOURCE_IMAGE}}'));
    assert.ok(compiled.infText.includes('{{ASSET:id}}'));
    assert.ok(compiled.infText.includes('{{question}}'));
    assert.equal(compiled.infText.includes('{{VarCity}}'), false);
    assert.equal(compiled.infText.includes('{{Port}}'), false);
    assert.ok(compiled.infText.includes('`VarCity`'));
    assert.ok(compiled.infText.includes('`Port`'));
});

test('skips agentCallable:false internal plugins and separates local vs distributed tools in compileInfCatalog', () => {
    const internal = {
        name: 'VCPContextBridge',
        agentCallable: false,
        capabilities: { invocationCommands: [{ commandIdentifier: 'ResolveContext', description: 'internal' }] }
    };
    assert.equal(compileInfPlugin(internal), null);

    const localTool = {
        name: 'SciCalculator',
        displayName: '科学计算器',
        description: '执行数学表达式计算。',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'SciCalculatorRequest',
                invocation: { injectCommand: false },
                parameters: [{ name: 'expression', type: 'string', required: true }]
            }]
        }
    };
    const cloudTool = {
        name: 'LoomController',
        displayName: '[云端] VCP 织机控制器',
        isDistributed: true,
        description: '侧栏浏览器与应用操作。',
        capabilities: {
            invocationCommands: [{
                command: 'OpenVCPChatBrowser',
                shortDescription: '打开侧栏浏览器',
                parameters: [{ name: 'url', type: 'string', required: false }]
            }]
        }
    };

    const catalog = compileInfCatalog([internal, cloudTool, localTool]);
    assert.doesNotMatch(catalog, /VCPContextBridge/);
    assert.match(catalog, /## 本地工具 \(1\)/);
    assert.match(catalog, /## 云端分布式工具 \(1\)/);
    assert.match(catalog, /SciCalculator \(科学计算器\): 执行数学表达式计算。 \[直调\]/);
    assert.match(catalog, /LoomController \(\[云端\] VCP 织机控制器\): 侧栏浏览器与应用操作。 \[OpenVCPChatBrowser\]/);

    const filtered = compileInfCatalog([internal, cloudTool, localTool], { keyword: '织机' });
    assert.match(filtered, /LoomController/);
    assert.doesNotMatch(filtered, /SciCalculator/);
});

test('legacy unmigrated command header avoids misleading N/A or false command names', () => {
    const unmigrated = {
        name: 'NanoBananaGen2',
        capabilities: {
            invocationCommands: [
                {
                    commandIdentifier: 'NanoBananaGenerate',
                    description: '生图',
                    example: '<<<[TOOL_REQUEST]>>>\ntool_name:「始」NanoBananaGen2「末」,\ncommand:「始」generate「末」,\nprompt:「始」cat「末」\n<<<[END_TOOL_REQUEST]>>>'
                },
                {
                    commandIdentifier: 'MysteryCard',
                    description: '无示例也无 command 字段'
                }
            ]
        }
    };
    const r0 = resolveRouteContract(unmigrated, unmigrated.capabilities.invocationCommands[0]);
    assert.equal(r0.legacyHeaderLabel, '命令: generate');
    assert.equal(r0.routeValue, 'generate');

    const r1 = resolveRouteContract(unmigrated, unmigrated.capabilities.invocationCommands[1]);
    assert.equal(r1.legacyHeaderLabel, '标识: MysteryCard');

    const singleCompiled = compileInfCommand(unmigrated, unmigrated.capabilities.invocationCommands[0]);
    assert.ok(singleCompiled);
    assert.match(singleCompiled.signatureLine, /^-\s+generate\(/);
});

test('preserves >12 enum values, avoids splitting on Node.js/v1.4.0 dots, defangs TransBase64+path, and disambiguates overloaded command cards', () => {
    const overloaded = {
        name: 'MimoDubbing',
        displayName: 'V配音',
        description: '基于 Node.js v1.2.0 与 messageProcessor.js 的语音合成插件。第二句忽略。',
        infDescription: '内嵌图片引用示例 {{TransBase64+D:/audio/sample.png}} 自动脱敏。',
        capabilities: {
            invocationCommands: [
                {
                    commandIdentifier: 'submitSequence',
                    command: 'submit',
                    shortDescription: '支持 Node.js v2.1 多段连续编号 text1..N 合成',
                    parameters: {
                        type: 'object',
                        required: ['text1'],
                        properties: {
                            text1: { type: 'string', description: '第一段台词' },
                            action: {
                                type: 'string',
                                enum: Array.from({ length: 23 }, (_, i) => `act_${i + 1}`),
                                description: '23项大枚举不蒸发'
                            }
                        }
                    }
                },
                {
                    commandIdentifier: 'submit',
                    command: 'submit',
                    shortDescription: '按 SRT/WebVTT 字幕时间轴合成',
                    parameters: {
                        type: 'object',
                        required: ['timeline'],
                        properties: {
                            timeline: { type: 'string', description: '字幕内容' }
                        }
                    }
                }
            ]
        }
    };

    const compiled = compileInfPlugin(overloaded);
    assert.match(compiled.catalogLine, /基于 Node\.js v1\.2\.0 与 messageProcessor\.js 的语音合成插件/);
    assert.match(compiled.catalogLine, /\[submit\]$/);
    assert.match(compiled.infText, /-\s+\[command='submit'\]\s+submitSequence\(/);
    assert.match(compiled.infText, /'act_23'/);
    assert.match(compiled.infText, /`TransBase64\+D:\/audio\/sample\.png`/);
    assert.doesNotMatch(compiled.infText, /\{\{TransBase64\+/);
});

test('stable-partitions required parameters ahead of optional parameters in compiled TS signatures while preserving schema order', () => {
    const dailyNoteLike = {
        name: 'DailyNote',
        displayName: '日记系统',
        capabilities: {
            invocationCommands: [{
                commandIdentifier: 'create',
                command: 'create',
                shortDescription: '创建一篇新的日记',
                parameters: [
                    { name: 'folder', type: 'string', required: false, description: '索引目录' },
                    { name: 'preserveFileUrls', type: 'boolean', required: false, description: '保留文件链接' },
                    { name: 'Date', type: 'string', required: true, description: '日期 YYYY-MM-DD' },
                    { name: 'fileName', type: 'string', required: false, description: '自定义文件名' },
                    { name: 'Content', type: 'string', required: true, description: '日记正文' },
                    { name: 'Tag', type: 'string', required: false, description: '标签行' }
                ]
            }]
        }
    };

    const compiled = compileInfPlugin(dailyNoteLike);
    assert.ok(compiled);
    assert.match(
        compiled.infText,
        /-\s+create\(Date:string, Content:string, folder\?:string, preserveFileUrls\?:boolean, fileName\?:string, Tag\?:string\)/
    );
});

