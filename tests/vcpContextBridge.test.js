const { test } = require('node:test');
const assert = require('node:assert/strict');
const bridge = require('../Plugin/VCPContextBridge/VCPContextBridge');
const toolBridge = require('../Plugin/VCPToolBridge');
const manager = require('../Plugin');
const raw = 'before [[AIMemo=True]] 《《项目日记本::RiverMemo::Time》》 after';
const request = () => ({
    command: 'ResolveContext',
    messages: [
        { role: 'system', content: raw },
        ...Array.from({ length: 14 }, (_, i) => ({
            role: i % 2 ? 'assistant' : 'user',
            content: `turn${i}:` + '长'.repeat(25001)
        }))
    ]
});
function attach(rag) {
    manager.messagePreprocessors.set('RAGDiaryPlugin', rag);
    manager.plugins.set('RAGDiaryPlugin', { name: 'RAGDiaryPlugin' });
    manager._getPluginConfig = () => ({ nativeSetting: 'configured' });
    bridge.initialize({}, { pluginManager: manager });
}
test('existing tool bridge forwards full native preprocessing output without clipping', async () => {
    const input = request();
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } };
    input.messages[1].content = [{ type: 'text', text: 'question' }, image];
    const rag = {
        contextVectorManager: { native: true },
        foldingStore: { native: true },
        async processMessages(messages, config) {
            assert.equal(this, rag);
            assert.equal(config.nativeSetting, 'configured');
            assert.equal(this.foldingStore.native, true);
            assert.deepEqual(messages, input.messages);
            const result = structuredClone(messages);
            result[0].content = 'native memory';
            result[1].content.push(image);
            return result;
        }
    };
    attach(rag);
    const expected = await manager.executeMessagePreprocessor(
        'RAGDiaryPlugin',
        structuredClone(input.messages)
    );
    let response;
    const previous = toolBridge.wss;
    toolBridge.wss = {
        sendMessageToClient(client, message) {
            response = { client, message };
        }
    };
    try {
        await toolBridge.handleExecuteTool(
            'dist-client',
            { data: { requestId: 'lookup', toolName: 'VCPContextBridge', toolArgs: input } },
            {
                plugins: new Map([
                    ['VCPContextBridge', require('../Plugin/VCPContextBridge/plugin-manifest.json')]
                ]),
                processToolCall(name, args) {
                    assert.equal(name, 'VCPContextBridge');
                    return bridge.processToolCall(args);
                }
            }
        );
    } finally {
        toolBridge.wss = previous;
    }
    assert.equal(response.client, 'client');
    assert.equal(response.message.type, 'vcp_tool_result');
    assert.equal(response.message.data.status, 'success');
    assert.deepEqual(response.message.data.result, { messages: expected });
});
test('uses reloaded native instance and native failure fallback', async () => {
    attach({
        async processMessages(messages) {
            return messages.map((m) => ({ ...m, content: 'first' }));
        }
    });
    assert.equal((await bridge.processToolCall(request())).messages[0].content, 'first');
    manager.messagePreprocessors.set('RAGDiaryPlugin', {
        async processMessages(messages) {
            return messages.map((m) => ({ ...m, content: 'reloaded' }));
        }
    });
    assert.equal((await bridge.processToolCall(request())).messages[0].content, 'reloaded');
    manager.messagePreprocessors.set('RAGDiaryPlugin', {
        async processMessages() {
            throw new Error('retrieval failed');
        }
    });
    const input = request();
    assert.deepEqual(await bridge.processToolCall(input), { messages: input.messages });
});
test('passes Base64Memo through and forwards cancellation to native processing', async () => {
    attach(undefined);
    await assert.rejects(bridge.processToolCall(request()), /尚未就绪/);
    let calls = 0;
    const abort = new AbortController();
    attach({
        async processMessages(messages, config) {
            calls++;
            assert.equal(config.signal, abort.signal);
            return messages;
        }
    });
    const input = {
        command: 'ResolveContext',
        messages: [{ role: 'system', content: '[[公共日记本::Base64Memo]]' }]
    };
    assert.deepEqual(await bridge.processToolCall(input, { signal: abort.signal }), {
        messages: input.messages
    });
    abort.abort();
    await assert.rejects(bridge.processToolCall(input, { signal: abort.signal }), { name: 'AbortError' });
    assert.equal(calls, 1);
});

test('environment scopes nested templates to selected system messages and shields static output from RAG', async () => {
    const agents = require('../modules/agentManager');
    const sar = require('../modules/sarPromptManager');
    const tvs = require('../modules/tvsManager');
    const toolbox = require('../modules/toolboxManager');
    const saved = [
        agents.isAgent,
        agents.getAgentPrompt,
        sar.getAllPrompts,
        tvs.getContent,
        toolbox.isToolbox,
        toolbox.getFoldObject
    ];
    const env = process.env.VarContextFixture;
    const instance = Object.create(bridge);
    let calls = 0;
    const manager = {
        cachedEmojiLists: new Map([['测试表情包', 'a.png|b.png']]),
        messagePreprocessors: new Map([['RAGDiaryPlugin', { processMessages() {} }]]),
        getIndividualPluginDescriptions: () => new Map([['VCPDailyNote', 'legacy tool']]),
        getAllPlaceholderValues: () =>
            new Map([
                ['VCPWeatherInfo', 'weather {{旁路日记本}} $&'],
                ['OtherPrivate', 'private'],
                [
                    'VCPNextSchedule',
                    {
                        vcp_dynamic_fold: true,
                        fold_blocks: [
                            { threshold: 0, content: 'brief' },
                            { threshold: 1, content: 'detail' }
                        ]
                    }
                ]
            ]),
        async executeMessagePreprocessor(name, messages) {
            calls++;
            assert.equal(name, 'RAGDiaryPlugin');
            assert.doesNotMatch(JSON.stringify(messages), /旁路日记本/);
            messages[0].content = messages[0].content.replace('{{示例日记本}}', 'memo {{Date}}');
            return messages;
        }
    };
    instance.initialize({}, { pluginManager: manager });
    const ctx = { fromToolBridge: true };
    try {
        process.env.VarContextFixture = 'sample.txt';
        agents.isAgent = (alias) => alias === 'Fixture';
        agents.getAgentPrompt = async () => 'agent {{VarContextFixture}}';
        tvs.getContent = async () => 'TVS {{示例日记本}} {{VCPWeatherInfo}} {{VCPDailyNote}} {{VarJEVTool}}';
        toolbox.isToolbox = (alias) => alias === 'Box';
        toolbox.getFoldObject = async () => ({
            vcp_dynamic_fold: true,
            fold_blocks: [{ threshold: 0, content: 'manual' }]
        });
        sar.getAllPrompts = () => [{ promptKey: 'SarPrompt123', models: ['model-a'], content: 'matched' }];
        const args = {
            command: 'ResolveContext',
            environment: [0, 2],
            model: 'model-a',
            messages: [
                {
                    role: 'system',
                    content: '{{agent:Fixture}} {{SarPrompt123}} {{测试表情包}} {{toolbox:Box}}'
                },
                { role: 'user', content: '{{VarContextFixture}}' },
                {
                    role: 'system',
                    content: [
                        {
                            type: 'text',
                            text: '{{VCPWeatherInfo}} [[VCPStaticFold::Lite]] {{VCPNextSchedule}}'
                        },
                        { type: 'image_url', image_url: { url: 'fixture' } }
                    ]
                },
                { role: 'system', content: '{{Date}}' },
                { role: 'tool', content: '{{Date}}', tool_call_id: 'call' }
            ]
        };
        const { messages } = await instance.processToolCall(args, ctx);
        assert.match(
            messages[0].content,
            /agent TVS memo \{\{Date\}\} weather \{\{旁路日记本\}\} \$&\s+matched .*a\|b manual/
        );
        assert.equal(messages[2].content[0].text.trim(), 'brief');
        assert.deepEqual(messages[2].content[1], args.messages[2].content[1]);
        for (const i of [1, 3, 4]) assert.deepEqual(messages[i], args.messages[i]);
        const only = await instance.processToolCall(
            {
                ...args,
                environment: [0],
                model: 'model-b',
                messages: [
                    {
                        role: 'system',
                        content: '{{SarPrompt123}} {{Festival}} {{OtherPrivate}} {{VCPWeatherInfo}}'
                    }
                ]
            },
            ctx
        );
        assert.match(only.messages[0].content, /^.+年.+\{\{OtherPrivate\}\} weather/);
        assert.equal(calls, 1);
        await assert.rejects(instance.processToolCall(args), /分布式/);
        await assert.rejects(instance.processToolCall({ ...args, environment: [1] }, ctx), /system/);
    } finally {
        [
            agents.isAgent,
            agents.getAgentPrompt,
            sar.getAllPrompts,
            tvs.getContent,
            toolbox.isToolbox,
            toolbox.getFoldObject
        ] = saved;
        if (env === undefined) delete process.env.VarContextFixture;
        else process.env.VarContextFixture = env;
    }
});

test('the distributed manifest exposes macro suggestions from the loaded service', async () => {
    const plugin = require('../Plugin/VCPContextBridge/plugin-manifest.json');
    const instance = Object.create(toolBridge);
    const context = Object.create(bridge);
    context.initialize(
        {},
        {
            pluginManager: {
                messagePreprocessors: new Map(),
                getAllPlaceholderValues: () =>
                    new Map([
                        ['VCPWeatherInfo', 'sunny'],
                        ['Private', 'hidden']
                    ])
            }
        }
    );
    let reply;
    instance.wss = {
        sendMessageToClient: (_, msg) => {
            reply = msg.data;
        }
    };
    await instance.handleGetManifests(
        'dist-client',
        { data: { requestId: 'list' } },
        {
            plugins: new Map([[plugin.name, plugin]]),
            getServiceModule: () => context
        }
    );
    const exported = reply.plugins.find((p) => p.name === 'VCPContextBridge');
    assert.ok(exported.capabilities.contextMacros.includes('VCPWeatherInfo'));
    assert.ok(!exported.capabilities.contextMacros.includes('Private'));
    assert.ok(!exported.capabilities.contextMacros.includes('TransBase64+'));
});

function mediaFixture(translate, recall) {
    const instance = Object.create(bridge);
    const plugins = new Map([
        ['ImageProcessor', { processMessages: translate }],
        ['RAGDiaryPlugin', { processMessages: recall }]
    ]);
    instance.initialize({}, { pluginManager: {
        messagePreprocessors: plugins,
        getAllPlaceholderValues: () => new Map(),
        getIndividualPluginDescriptions: () => new Map(),
        executeMessagePreprocessor: (name, input, config) => plugins.get(name).processMessages(input, config)
    } });
    return instance;
}

const picture = data => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } });
const text = value => ({ type: 'text', text: value });
const notification = { role: 'user', content: '[系统通知]\n[[公共日记本::Base64Memo]]\n[系统通知结束]' };
const mediaRequest = (...content) => ({ command: 'ResolveContext', environment: [0], messages: [
    { role: 'system', content: '{{TransBase64+}}' }, { role: 'user', content }, notification
] });

test('TransBase64+ enriches only retrieval, preserving interleaved originals and Base64Memo additions', async () => {
    const images = [picture('AQID'), picture('BAUG')];
    const added = [text('来源：日记'), picture('BwgJ')];
    const request = mediaRequest(text('看这段代码'), images[0],
        text('这是用户写的 asset_id: demo'), images[1]);
    const saved = structuredClone(request);
    const instance = mediaFixture(async input => {
        assert.deepEqual(input, [{ role: 'user', content: images }]);
        return [{ role: 'user', content: [text('媒体 1：猫语 C++')] }];
    }, async input => {
        const result = structuredClone(input);
        const { sanitizedContent } = require('../modules/messageProcessor').findLastRealUserMessage(input, {
            sanitize: require('../Plugin/RAGDiaryPlugin/TextSanitizer').sanitizeForEmbedding
        });
        assert.match(sanitizedContent, /看这段代码\s+这是用户写的 asset_id: demo\s+媒体 1：猫语 C\+\+/);
        result[1].content.push(...added);
        result[2].content = '检索到的记忆';
        return result;
    });
    assert.ok(instance.listMacros().includes('TransBase64+'));
    const result = await instance.processToolCall(request, { fromToolBridge: true });
    assert.deepEqual(request, saved);
    assert.deepEqual(result, { environmentResolved: true, messages: [
        { role: 'system', content: '' }, { role: 'user', content: [...saved.messages[1].content, ...added] },
        { role: 'user', content: '检索到的记忆' }
    ] });
});

test('image-only input uses the latest turn; history, quoted markers and environment-only calls do not trigger transcription', async () => {
    const sent = [];
    const instance = mediaFixture(input => {
        sent.push(...input[0].content);
        return [{ role: 'user', content: [text('猫语 C++')] }];
    }, input => structuredClone(input));
    const run = req => instance.processToolCall(req, { fromToolBridge: true });
    const request = mediaRequest(picture('BAUG'));
    request.messages.splice(1, 0, { role: 'user', content: [picture('AQID')] }, { role: 'assistant', content: '好' });
    const result = await run(request);
    assert.deepEqual(result.messages.slice(1), request.messages.slice(1));
    assert.deepEqual(sent, [picture('BAUG')]);
    request.messages.splice(-1, 0, { role: 'user', content: '接着说' });
    await run(request);
    const quoted = mediaRequest(text('{{TransBase64+}}'), picture('AQID'));
    quoted.messages[0].content = '环境';
    assert.deepEqual((await run(quoted)).messages, quoted.messages);
    const only = mediaRequest(text('例子：[[示例日记本]]'), picture('AQID'));
    only.messages.pop();
    await run(only);
    assert.deepEqual(sent, [picture('BAUG')]);
});

test('translation fallback keeps the original query and cancellation stops before retrieval', async () => {
    const request = mediaRequest(text('真实问题'), picture('AQID'));
    const controller = new AbortController();
    const queries = [];
    let cancel = false;
    const instance = mediaFixture((input, config) => {
        assert.equal(config.signal, controller.signal);
        if (cancel) controller.abort();
        return input;
    }, input => { queries.push(input[1]); return input; });
    const ctx = { fromToolBridge: true, signal: controller.signal };
    await instance.processToolCall(request, ctx);
    cancel = true;
    await assert.rejects(instance.processToolCall(request, ctx), { name: 'AbortError' });
    assert.deepEqual(queries, [request.messages[1]]);
});
