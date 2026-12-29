'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');

const vmpPlugin = require('../Plugin/VMP/index.js');
const vmpChatGptPlugin = require('../Plugin/VMPChatGPT/index.js');
const { createPlanStore } = require('../Plugin/VMPChatGPT/lib/planStore');
const { createTextCollector } = require('../Plugin/VMPChatGPT/lib/planProtocol');
const { signIn, refreshSession, verifyJwtWithJwks } = require('../Plugin/VMPChatGPT/lib/planOAuth');
const { createPlanAccounts } = require('../Plugin/VMPChatGPT/lib/planAccounts');
const { createPlanEventStream } = require('../Plugin/VMPChatGPT/lib/planEventStream');
const { createPlanProvider, projectTextRequest, deriveSessionId } = require('../Plugin/VMPChatGPT/lib/planProvider');
const { isPromptCacheKeySupported, resetPromptCacheKeySupport } = require('../Plugin/VMPChatGPT/lib/planHttp');
const { createVcpPlanResponse } = require('../Plugin/VMPChatGPT/lib/planResponse');
const { streamPlanText } = require('../Plugin/VMPChatGPT/lib/planInference');
const { normalizeProxyUrl, resolveProxyUrl } = require('../Plugin/VMPChatGPT/lib/planProxy');
const { createVmpRuntime } = require('../Plugin/VMP/lib/runtime');
const { createAdminService } = require('../Plugin/VMP/lib/admin');
const { ProviderError } = require('../modules/modelProvider/providerRegistry');

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function signRs256Jwt(header, payload, privateKey) {
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const input = Buffer.from(`${h}.${p}`, 'ascii');
    const sig = crypto.sign('sha256', input, privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
}

test('1. Zero-dependency plugin modules load cleanly', () => {
    assert.equal(typeof vmpPlugin.initialize, 'function');
    assert.equal(typeof vmpPlugin.getModelExtension, 'function');
    assert.equal(typeof vmpChatGptPlugin.initialize, 'function');
    assert.equal(typeof vmpChatGptPlugin.attachVmp, 'function');
    assert.equal(vmpChatGptPlugin.descriptor.providerId, 'chatgpt-plan');
});

test('2. AES-256-GCM planStore round-trip and corruption protection', async () => {
    const dir = makeTempDir('vmp-store-');
    try {
        const store = createPlanStore({ directory: dir });
        const profileId = crypto.randomUUID();
        const activationId = crypto.randomUUID();
        const now = Date.now();

        await store.transaction(state => {
            state.profiles.push({
                id: profileId,
                clientId: 'client_test_1',
                subject: 'user-sub-1',
                email: 'xiang@example.com',
                session: {
                    clientId: 'client_test_1',
                    subject: 'user-sub-1',
                    activationId,
                    accessToken: 'at-secret-123',
                    refreshToken: 'rt-secret-456',
                    idToken: 'id-token-789',
                    scopes: ['openid', 'resource.invoke', 'chatgpt.tokens.use.direct'],
                    savedAt: now,
                    expiresAt: now + 3600_000
                }
            });
            state.activeId = profileId;
        });
        await store.close();

        // Raw file on disk must not contain plaintext token.
        const encPath = path.join(dir, 'accounts.vmp.enc');
        const rawBytes = fs.readFileSync(encPath);
        assert.equal(rawBytes.includes(Buffer.from('at-secret-123')), false);

        // Cold reopen reads back exact state.
        const store2 = createPlanStore({ directory: dir });
        const readBack = await store2.transaction(state => state);
        assert.equal(readBack.activeId, profileId);
        assert.equal(readBack.profiles[0].session.accessToken, 'at-secret-123');
        await store2.close();

        // Corrupt file fails closed without overwriting.
        fs.writeFileSync(encPath, Buffer.from('CORRUPTED_DATA'));
        const store3 = createPlanStore({ directory: dir });
        await assert.rejects(
            () => store3.transaction(state => state),
            err => err?.code === 'PLAN_STORAGE_UNREADABLE'
        );
        assert.equal(fs.readFileSync(encPath, 'utf8'), 'CORRUPTED_DATA');
        await store3.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('3. Zero-dependency OAuth PKCE callback and RS256 JWKS verification', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
    const issuer = 'https://auth.openai.com';
    let capturedNonce = null;

    const mockFetch = async (url, init) => {
        if (url === issuer + '/.well-known/openid-configuration') {
            return new Response(JSON.stringify({
                issuer,
                authorization_endpoint: issuer + '/oauth/authorize',
                token_endpoint: issuer + '/oauth/token',
                jwks_uri: issuer + '/jwks',
                revocation_endpoint: issuer + '/revoke'
            }), { status: 200 });
        }
        if (url === issuer + '/jwks') {
            return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
        }
        if (url === issuer + '/oauth/token') {
            assert.equal(init.method, 'POST');
            const now = Math.floor(Date.now() / 1000);
            const idToken = signRs256Jwt(
                { alg: 'RS256', kid: 'k1', typ: 'JWT' },
                {
                    iss: issuer,
                    sub: 'usr_12345',
                    aud: 'client_vmp_99',
                    exp: now + 3600,
                    iat: now - 5,
                    nonce: capturedNonce,
                    email: 'xiang@example.com'
                },
                privateKey
            );
            return new Response(JSON.stringify({
                access_token: 'access-tok-ok',
                refresh_token: 'refresh-tok-ok',
                id_token: idToken,
                token_type: 'Bearer',
                expires_in: 3600,
                scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
            }), { status: 200 });
        }
        throw new Error('Unexpected URL: ' + url);
    };

    const controller = new AbortController();
    const grant = await signIn({
        hostId: 'urn:uuid:' + crypto.randomUUID(),
        signal: controller.signal,
        fetchImpl: mockFetch,
        openBrowser: async authUrl => {
            const parsed = new URL(authUrl);
            assert.equal(parsed.origin + parsed.pathname, issuer + '/oauth/authorize');
            assert.equal(parsed.searchParams.has('ext_agent_host_id'), false);
            const state = parsed.searchParams.get('state');
            capturedNonce = parsed.searchParams.get('nonce');
            const redirectUri = parsed.searchParams.get('redirect_uri');
            const cb = new URL(redirectUri);
            cb.searchParams.set('state', state);
            cb.searchParams.set('code', 'auth_code_xyz');
            cb.searchParams.set('client_id', 'client_vmp_99');
            const res = await fetch(cb.href);
            assert.equal(res.status, 200);
        }
    });

    assert.equal(grant.clientId, 'client_vmp_99');
    assert.equal(grant.subject, 'usr_12345');
    assert.equal(grant.email, 'xiang@example.com');
    assert.equal(grant.accessToken, 'access-tok-ok');

    // Tampered token must be rejected.
    const parts = grant.idToken.split('.');
    const tampered = `${parts[0]}.${parts[1]}.invalid_signature`;
    assert.throws(
        () => verifyJwtWithJwks(tampered, [jwk], { issuer, audience: 'client_vmp_99' }),
        err => err?.code === 'PLAN_IDENTITY_UNCONFIRMED'
    );
});

test('4. Responses SSE collector ignores unknown events and rejects incomplete streams', () => {
    const stream = createPlanEventStream();
    const sse = [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\n',
        'event: response.queued\ndata: {"type":"response.queued","response":{"id":"resp_1"}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你好，"}\n\n',
        'event: response.output_text.annotation.added\ndata: {"type":"response.output_text.annotation.added","annotation":{"type":"url"}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"翔"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"你好，"},{"type":"output_text","text":"翔"}]}]}}\n\n',
        'data: [DONE]\n\n'
    ].join('');
    stream.push(Buffer.from(sse, 'utf8'));
    const done = stream.finish();
    assert.equal(done.completed, true);
    assert.equal(done.text, '你好，翔');

    // Premature termination without response.completed must fail.
    const broken = createPlanEventStream();
    broken.push(Buffer.from(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"half"}\n\n',
        'utf8'
    ));
    assert.throws(() => broken.finish(), err => err?.code === 'PLAN_MISSING_COMPLETION');
});

test('5. VCPChat typical request compatibility & listModels caching', async () => {
    // Typical VCPChat payload with sampling params, name field, multi-part text array.
    const projected = projectTextRequest({
        model: 'gpt-5-mini',
        stream: true,
        temperature: 0.7,
        top_p: 0.95,
        max_tokens: 4096,
        stream_options: { include_usage: true },
        messages: [
            { role: 'system', content: '你是瑶序。' },
            { role: 'user', name: '翔', content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] },
            { role: 'assistant', content: '' },
            { role: 'user', content: '继续' }
        ]
    });
    assert.equal(projected.request.instructions, undefined);
    assert.equal(projected.request.input.length, 3);
    assert.deepEqual(projected.request.input[0], { role: 'developer', content: '你是瑶序。' });
    assert.equal(projected.request.input[1].content, '第一段\n第二段');
    assert.ok(projected.omitted.includes('temperature'));
    assert.ok(projected.omitted.includes('max_tokens'));

    // Explicit cache split marker splits system text into separate developer messages.
    const splitProjected = projectTextRequest({
        model: 'gpt-5-mini',
        stream: true,
        messages: [
            { role: 'system', content: '静态前缀\n<!-- VMP_CACHE_SPLIT -->\n动态尾部' },
            { role: 'user', content: '你好' }
        ]
    });
    assert.equal(splitProjected.request.instructions, undefined);
    assert.deepEqual(splitProjected.request.input, [
        { role: 'developer', content: '静态前缀' },
        { role: 'developer', content: '动态尾部' },
        { role: 'user', content: '你好' }
    ]);

    // Native tools must still be rejected in text-only mode.
    assert.throws(() => projectTextRequest({
        model: 'gpt-5-mini',
        stream: false,
        tools: [{ type: 'function', function: { name: 'foo' } }],
        messages: [{ role: 'user', content: 'hi' }]
    }), err => err?.code === 'PLAN_UNSUPPORTED_PARAMETER');

    // Catalog caching: consecutive calls should hit remote once unless force=true.
    let catalogCalls = 0;
    const connCtrl = new AbortController();
    const provider = createPlanProvider({
        ProviderError,
        connection: {
            signal: connCtrl.signal,
            isReady: () => true,
            async getCatalog() {
                catalogCalls++;
                return {
                    models: [
                        { slug: 'gpt-5-mini', display_name: 'GPT-5 Mini', visibility: 'list', context_window: 128000 }
                    ]
                };
            },
            async *openText() {
                yield { type: 'delta', text: 'OK' };
                yield { type: 'completed', text: 'OK', usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } };
            }
        }
    });

    const sig = new AbortController().signal;
    await provider.adapter.listModels({ signal: sig });
    await provider.adapter.listModels({ signal: sig });
    assert.equal(catalogCalls, 1);

    await provider.adapter.listModels({ signal: sig, force: true });
    assert.equal(catalogCalls, 2);
    provider.owner.close();
});

test('6. End-to-end VMP local-personal flow: catalog, visibility, stream/non-stream, persistence, no fallback', async () => {
    const dir = makeTempDir('vmp-runtime-');
    const stateFile = path.join(dir, 'vmp-state.json');

    try {
        let catalogCalls = 0;
        let inferenceCalls = 0;

        // Synthetic VMPChatGPT service module using real createPlanProvider.
        const createMockService = () => {
            const descriptor = Object.freeze({
                version: 1,
                providerId: 'chatgpt-plan',
                serviceName: 'VMPChatGPT',
                displayName: 'VMP ChatGPT 订阅',
                toolMode: 'text-only'
            });
            return Object.freeze({
                descriptor,
                async attachVmp({ ProviderError: PE, omitSampling = true }) {
                    const ctrl = new AbortController();
                    const plan = createPlanProvider({
                        ProviderError: PE,
                        omitSampling,
                        connection: {
                            signal: ctrl.signal,
                            isReady: () => true,
                            async getCatalog() {
                                catalogCalls++;
                                return {
                                    models: [
                                        { slug: 'gpt-5-mini', display_name: 'GPT-5 Mini', visibility: 'list', context_window: 128000 },
                                        { slug: 'gpt-5-pro', display_name: 'GPT-5 Pro', visibility: 'list', context_window: 200000 }
                                    ]
                                };
                            },
                            async *openText(req) {
                                inferenceCalls++;
                                const reply = `reply#${inferenceCalls}:${req.model}`;
                                yield { type: 'delta', text: reply };
                                yield {
                                    type: 'completed',
                                    text: reply,
                                    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
                                };
                            }
                        }
                    });
                    return Object.freeze({
                        descriptor,
                        get modelProvider() { return plan.adapter; },
                        management: Object.freeze({
                            status: () => Object.freeze({
                                phase: 'connected',
                                ready: true,
                                signedIn: true,
                                planEnabled: true,
                                omitSampling,
                                accounts: []
                            }),
                            models: () => plan.owner.catalogView(),
                            refreshModels: async () => {
                                await plan.adapter.listModels({ signal: AbortSignal.timeout(5000), force: true });
                                return plan.owner.catalogView();
                            },
                            testInference: async ({ model } = {}) => {
                                const target = model || 'gpt-5-mini';
                                const s = AbortSignal.timeout(5000);
                                const res = await plan.adapter.generate({
                                    model: target,
                                    stream: false,
                                    messages: [{ role: 'user', content: 'Reply OK' }],
                                    signal: s
                                }, { signal: s });
                                const json = await res.json();
                                return {
                                    model: target,
                                    latencyMs: 5,
                                    usage: json.usage,
                                    preview: json.choices[0].message.content
                                };
                            }
                        }),
                        detach: async () => {
                            ctrl.abort();
                            plan.owner.close();
                            return true;
                        }
                    });
                }
            });
        };

        const mockService = createMockService();
        const pluginManager = new EventEmitter();
        pluginManager.serviceModules = new Map([
            ['VMPChatGPT', {
                manifest: {
                    name: 'VMPChatGPT',
                    version: '0.1.0-pre.2',
                    pluginType: 'service',
                    communication: { protocol: 'direct' },
                    vmpProvider: { version: 1, providerId: 'chatgpt-plan' }
                },
                module: mockService
            }]
        ]);
        pluginManager.getServiceModule = name => pluginManager.serviceModules.get(name)?.module ?? null;

        // Create runtime with default local-personal policy (no vmpApplication needed).
        const runtime = createVmpRuntime({ pluginManager, stateFile });
        assert.equal(runtime.management.status().applicationConfigured, true);

        await runtime.management.enable('chatgpt-plan');
        const baseCatalog = { object: 'list', data: [{ id: 'gpt-4o', object: 'model', owned_by: 'new-api' }] };
        const extended = await runtime.host.extendCatalog(baseCatalog, {}, new AbortController().signal);
        assert.equal(extended.data.length, 3);
        assert.equal(extended.data[0].id, 'gpt-4o');
        assert.equal(extended.data[1].id, 'vmp/chatgpt-plan/gpt-5-mini');
        assert.equal(extended.data[2].id, 'vmp/chatgpt-plan/gpt-5-pro');

        // Hide one model and verify /v1/models filters it out and bindExtension rejects it.
        runtime.management.setModelVisibility('chatgpt-plan', 'gpt-5-pro', false);
        const filtered = await runtime.host.extendCatalog(baseCatalog, {}, new AbortController().signal);
        assert.equal(filtered.data.length, 2);
        assert.equal(filtered.data.some(m => m.id === 'vmp/chatgpt-plan/gpt-5-pro'), false);
        await assert.rejects(
            () => runtime.host.bindExtension({
                req: {},
                model: 'vmp/chatgpt-plan/gpt-5-pro',
                signal: new AbortController().signal
            }),
            err => err?.code === 'PROVIDER_MODEL_UNAVAILABLE'
        );

        // Bind and run streaming + tool continuation on the same binding.
        const reqCtrl = new AbortController();
        const binding = await runtime.host.bindExtension({
            req: {},
            model: 'vmp/chatgpt-plan/gpt-5-mini',
            signal: reqCtrl.signal
        });
        assert.equal(binding.toolMode, 'text-only');

        // Turn 1: streaming
        const streamRes = await binding.transport(null, {
            body: JSON.stringify({
                model: 'vmp/chatgpt-plan/gpt-5-mini',
                stream: true,
                temperature: 0.8,
                messages: [{ role: 'user', content: '查一下天气' }]
            }),
            signal: reqCtrl.signal
        });
        assert.equal(streamRes.status, 200);
        const streamText = await streamRes.text();
        assert.ok(streamText.includes('reply#1:gpt-5-mini'));
        assert.ok(streamText.includes('data: [DONE]'));

        // Turn 2: non-streaming tool continuation on same binding
        const contRes = await binding.transport(null, {
            body: JSON.stringify({
                model: 'vmp/chatgpt-plan/gpt-5-mini',
                stream: false,
                messages: [
                    { role: 'user', content: '查一下天气' },
                    { role: 'assistant', content: '已调用工具' },
                    { role: 'user', content: '工具结果：晴 22C' }
                ]
            }),
            signal: reqCtrl.signal
        });
        const contJson = await contRes.json();
        assert.equal(contJson.choices[0].message.content, 'reply#2:gpt-5-mini');
        binding.release();

        // Catalog caching verified: 2 inferences + 2 catalog merges only fetched remote once.
        assert.equal(catalogCalls, 1);

        // Admin service manual testInference & stats check.
        const admin = createAdminService(runtime.management);
        admin.start('chatgpt-plan', { action: 'testInference', model: 'gpt-5-mini' });
        await new Promise(r => setTimeout(r, 40));
        const adminList = admin.list();
        const card = adminList.providers.find(p => p.providerId === 'chatgpt-plan');
        assert.equal(card.operation.ok, true);
        assert.equal(card.operation.testResult.model, 'gpt-5-mini');
        assert.equal(card.stats.succeeded, 3);
        admin.close();

        // Close runtime, then restart a new runtime and verify persistence + auto-restore!
        await runtime.close();
        const runtime2 = createVmpRuntime({ pluginManager, stateFile });
        await runtime2.management.restore();
        const restoredList = runtime2.management.list();
        assert.equal(restoredList[0].enabled, true);
        assert.deepEqual(restoredList[0].hiddenModels, ['gpt-5-pro']);

        // Direct chat after restart WITHOUT prior /v1/models call must auto-refresh and succeed.
        const binding2 = await runtime2.host.bindExtension({
            req: {},
            model: 'vmp/chatgpt-plan/gpt-5-mini',
            signal: new AbortController().signal
        });
        const resAfterRestart = await binding2.transport(null, {
            body: JSON.stringify({
                model: 'vmp/chatgpt-plan/gpt-5-mini',
                stream: false,
                messages: [{ role: 'user', content: '重启后首句' }]
            }),
            signal: new AbortController().signal
        });
        const jsonAfterRestart = await resAfterRestart.json();
        assert.ok(jsonAfterRestart.choices[0].message.content.includes('gpt-5-mini'));
        binding2.release();

        // Disable provider: extension model must fail explicitly, never fall back.
        await runtime2.management.disable('chatgpt-plan');
        await assert.rejects(
            () => runtime2.host.bindExtension({
                req: {},
                model: 'vmp/chatgpt-plan/gpt-5-mini',
                signal: new AbortController().signal
            }),
            err => err?.code === 'PROVIDER_NOT_REGISTERED'
        );

        await runtime2.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('7. planProxy normalizes proxy formats and resolves cleanly', () => {
    assert.equal(normalizeProxyUrl('127.0.0.1:10809'), 'http://127.0.0.1:10809/');
    assert.equal(
        normalizeProxyUrl('http=127.0.0.1:7890;https=127.0.0.1:10809'),
        'http://127.0.0.1:10809/'
    );
    assert.equal(normalizeProxyUrl('http=127.0.0.1:7890'), 'http://127.0.0.1:7890/');
    assert.equal(normalizeProxyUrl(''), null);
    assert.equal(normalizeProxyUrl('ftp://127.0.0.1:21'), null);
    const resolved = resolveProxyUrl();
    assert.ok(resolved === null || resolved.startsWith('http://') || resolved.startsWith('https://'));
});

test('8. VMP restores enabled provider after out-of-order plugin initialization via tools_changed', async () => {
    const dir = makeTempDir('vmp-order-');
    const stateFile = path.join(dir, 'vmp-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({
        providers: {
            'chatgpt-plan': {
                enabled: true,
                omitSampling: true,
                hiddenModels: []
            }
        }
    }), 'utf8');

    const pluginManager = new EventEmitter();
    pluginManager.serviceModules = new Map();
    pluginManager.getServiceModule = name => pluginManager.serviceModules.get(name)?.module ?? null;

    let attached = false;
    const descriptor = Object.freeze({
        version: 1,
        providerId: 'chatgpt-plan',
        serviceName: 'VMPChatGPT',
        displayName: 'VMP ChatGPT 订阅',
        toolMode: 'text-only'
    });
    const fakeProvider = Object.freeze({
        descriptor,
        async attachVmp() {
            attached = true;
            return Object.freeze({
                descriptor,
                get modelProvider() { return null; },
                management: Object.freeze({
                    status: () => Object.freeze({
                        phase: 'disconnected',
                        ready: false,
                        signedIn: false,
                        planEnabled: false,
                        accounts: []
                    })
                }),
                detach: async () => true
            });
        }
    });

    try {
        // Initialize VMP BEFORE VMPChatGPT is registered in pluginManager.
        vmpPlugin.initialize({}, { pluginManager, vmpStateFile: stateFile });
        await new Promise(r => setTimeout(r, 30));
        assert.equal(attached, false);

        // Now VMPChatGPT becomes available and PluginManager emits tools_changed.
        pluginManager.serviceModules.set('VMPChatGPT', {
            manifest: {
                name: 'VMPChatGPT',
                version: '0.1.0-pre.2',
                pluginType: 'service',
                communication: { protocol: 'direct' },
                vmpProvider: { version: 1, providerId: 'chatgpt-plan' }
            },
            module: fakeProvider
        });
        pluginManager.emit('tools_changed', { reason: 'local_reload' });
        await new Promise(r => setTimeout(r, 50));

        assert.equal(attached, true);
    } finally {
        await vmpPlugin.shutdown();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('9. cached_tokens and reasoning_tokens pass through stream and non-stream responses', async () => {
    const upstreamUsage = {
        input_tokens: 76200,
        output_tokens: 1200,
        total_tokens: 77400,
        input_tokens_details: { cached_tokens: 37760 },
        output_tokens_details: { reasoning_tokens: 184 }
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
        const sse = [
            'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_u1"}}\n\n',
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"OK"}\n\n',
            `event: response.completed\ndata: ${JSON.stringify({
                type: 'response.completed',
                response: {
                    id: 'resp_u1',
                    status: 'completed',
                    output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK' }] }],
                    usage: upstreamUsage
                }
            })}\n\n`,
            'data: [DONE]\n\n'
        ].join('');
        return new Response(sse, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' }
        });
    };

    try {
        // Non-stream via streamPlanText -> createVcpPlanResponse
        const req = { model: 'gpt-5-mini', input: [{ role: 'user', content: 'hi' }], store: false, stream: true };
        const sig = new AbortController().signal;
        const nonStreamRes = await createVcpPlanResponse({
            model: 'gpt-5-mini',
            stream: false,
            signal: sig,
            openText: opSig => streamPlanText('tok-123', req, opSig, { sessionId: 'vmp-s-0123456789abcdef0123456789abcdef' })
        });
        const nonStreamJson = await nonStreamRes.json();
        assert.deepEqual(nonStreamJson.usage, {
            prompt_tokens: 76200,
            completion_tokens: 1200,
            total_tokens: 77400,
            prompt_tokens_details: { cached_tokens: 37760 },
            completion_tokens_details: { reasoning_tokens: 184 }
        });

        // Stream final chunk
        const streamRes = await createVcpPlanResponse({
            model: 'gpt-5-mini',
            stream: true,
            signal: sig,
            openText: opSig => streamPlanText('tok-123', req, opSig, { sessionId: 'vmp-s-0123456789abcdef0123456789abcdef' })
        });
        const streamText = await streamRes.text();
        const dataLines = streamText.split('\n\n')
            .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
            .map(line => JSON.parse(line.slice(6)));
        const terminalChunk = dataLines.find(chunk => chunk.choices?.[0]?.finish_reason === 'stop');
        assert.ok(terminalChunk);
        assert.deepEqual(terminalChunk.usage, {
            prompt_tokens: 76200,
            completion_tokens: 1200,
            total_tokens: 77400,
            prompt_tokens_details: { cached_tokens: 37760 },
            completion_tokens_details: { reasoning_tokens: 184 }
        });
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('10. session_id header & prompt_cache_key affinity across turns/topic and isolation across topics', async () => {
    const topicPathA = 'C:\\Users\\demo\\VCPChat\\AppData\\UserData\\_Agent_1\\topics\\topic_1001\\history.json';
    const topicPathB = 'C:\\Users\\demo\\VCPChat\\AppData\\UserData\\_Agent_1\\topics\\topic_1002\\history.json';

    const sidA1 = deriveSessionId({
        model: 'gpt-6.3-astra',
        input: [
            { role: 'developer', content: `当前聊天记录文件路径: ${topicPathA}\n静态内容 v1` },
            { role: 'user', content: '第一句' }
        ]
    });
    const sidA2 = deriveSessionId({
        model: 'gpt-6.3-astra',
        input: [
            { role: 'developer', content: `当前聊天记录文件路径: ${topicPathA}\n动态尾部变更` },
            { role: 'user', content: '完全不同的后续内容' }
        ]
    });
    const sidB = deriveSessionId({
        model: 'gpt-6.3-astra',
        input: [
            { role: 'developer', content: `当前聊天记录文件路径: ${topicPathB}\n静态内容 v1` },
            { role: 'user', content: '第一句' }
        ]
    });
    assert.match(sidA1, /^vmp-s-[0-9a-f]{32}$/);
    assert.equal(sidA1, sidA2);
    assert.notEqual(sidA1, sidB);

    const seenSessionIds = [];
    const connCtrl = new AbortController();
    const provider = createPlanProvider({
        ProviderError,
        connection: {
            signal: connCtrl.signal,
            isReady: () => true,
            async getCatalog() {
                return {
                    models: [{ slug: 'gpt-5-mini', display_name: 'GPT-5 Mini', visibility: 'list', context_window: 128000 }]
                };
            },
            async *openText(_req, _sig, options) {
                seenSessionIds.push(options?.sessionId);
                yield { type: 'delta', text: 'ok' };
                yield {
                    type: 'completed',
                    text: 'ok',
                    usage: {
                        input_tokens: 100,
                        output_tokens: 10,
                        total_tokens: 110,
                        input_tokens_details: { cached_tokens: 64, cache_write_tokens: 36 }
                    }
                };
            }
        }
    });

    const sig = new AbortController().signal;
    await provider.adapter.listModels({ signal: sig });

    // Same scope (turn 1 + tool continuation turn 2) must share identical sessionId even if system changes.
    const scopeA = Object.freeze({});
    const res1 = await provider.adapter.generate({
        model: 'gpt-5-mini',
        stream: false,
        messages: [{ role: 'system', content: 'sys-v1' }, { role: 'user', content: 'topic A first' }],
        signal: sig
    }, { scope: scopeA, signal: sig });
    await res1.json();

    const res2 = await provider.adapter.generate({
        model: 'gpt-5-mini',
        stream: false,
        messages: [{ role: 'system', content: 'sys-v2-different' }, { role: 'user', content: 'different tail' }],
        signal: sig
    }, { scope: scopeA, signal: sig });
    await res2.json();

    // New scope in same topic (same model + developer prefix + first user message) must reuse sessionId.
    const scopeA2 = Object.freeze({});
    const res3 = await provider.adapter.generate({
        model: 'gpt-5-mini',
        stream: false,
        messages: [
            { role: 'system', content: 'sys-v1' },
            { role: 'user', content: 'topic A first' },
            { role: 'assistant', content: 'ok' },
            { role: 'user', content: 'follow up' }
        ],
        signal: sig
    }, { scope: scopeA2, signal: sig });
    await res3.json();

    // Different topic must produce a different sessionId.
    const scopeB = Object.freeze({});
    const res4 = await provider.adapter.generate({
        model: 'gpt-5-mini',
        stream: false,
        messages: [{ role: 'system', content: 'sys-v1' }, { role: 'user', content: 'topic B completely different' }],
        signal: sig
    }, { scope: scopeB, signal: sig });
    await res4.json();

    assert.equal(seenSessionIds.length, 4);
    for (const sid of seenSessionIds) {
        assert.match(sid, /^vmp-s-[0-9a-f]{32}$/);
    }
    assert.equal(seenSessionIds[0], seenSessionIds[1]);
    assert.equal(seenSessionIds[0], seenSessionIds[2]);
    assert.notEqual(seenSessionIds[0], seenSessionIds[3]);
    provider.owner.close();

    // Outbound HTTP request must send BOTH session_id header (underscore) and prompt_cache_key in JSON body.
    resetPromptCacheKeySupport();
    let capturedHeaders = null;
    let capturedBody = null;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
        capturedHeaders = init?.headers;
        capturedBody = JSON.parse(init?.body || '{}');
        const sse = [
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ok"}]}]}}\n\n',
            'data: [DONE]\n\n'
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    try {
        const events = [];
        for await (const ev of streamPlanText(
            'tok-abc',
            { model: 'gpt-5-mini', input: [{ role: 'developer', content: 'sys' }, { role: 'user', content: 'hi' }], store: false, stream: true },
            new AbortController().signal,
            { sessionId: seenSessionIds[0] }
        )) {
            events.push(ev);
        }
        assert.equal(capturedHeaders?.session_id, seenSessionIds[0]);
        assert.equal(Object.hasOwn(capturedHeaders || {}, 'session-id'), false);
        assert.equal(capturedBody?.prompt_cache_key, seenSessionIds[0]);
        assert.equal(capturedBody?.instructions, undefined);
    } finally {
        globalThis.fetch = originalFetch;
        resetPromptCacheKeySupport();
    }
});

test('11. One-time HTTP 400 fallback when upstream rejects prompt_cache_key', async () => {
    resetPromptCacheKeySupport();
    const sid = 'vmp-s-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const bodies = [];
    const headersSeen = [];
    const originalFetch = globalThis.fetch;
    let callIndex = 0;

    globalThis.fetch = async (_url, init) => {
        callIndex++;
        headersSeen.push(init?.headers);
        bodies.push(JSON.parse(init?.body || '{}'));
        if (callIndex === 1) {
            return new Response(JSON.stringify({
                error: {
                    code: 'unknown_parameter',
                    param: 'prompt_cache_key',
                    message: "Unknown parameter: 'prompt_cache_key'."
                }
            }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        const sse = [
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r_fb","status":"completed","output":[{"type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":50,"output_tokens":5,"total_tokens":55,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":50}}}}\n\n',
            'data: [DONE]\n\n'
        ].join('');
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    try {
        assert.equal(isPromptCacheKeySupported(), true);
        let completed = null;
        for await (const ev of streamPlanText(
            'tok-abc',
            { model: 'gpt-5-mini', input: [{ role: 'user', content: 'hi' }], store: false, stream: true },
            new AbortController().signal,
            { sessionId: sid }
        )) {
            if (ev.type === 'completed') completed = ev;
        }
        assert.equal(callIndex, 2);
        assert.equal(bodies[0].prompt_cache_key, sid);
        assert.equal(Object.hasOwn(bodies[1], 'prompt_cache_key'), false);
        assert.equal(headersSeen[0].session_id, sid);
        assert.equal(headersSeen[1].session_id, sid);
        assert.equal(isPromptCacheKeySupported(), false);
        assert.equal(completed?.usage?.input_tokens_details?.cache_write_tokens, 50);

        // Subsequent call must skip prompt_cache_key directly without extra round-trip.
        for await (const _ev of streamPlanText(
            'tok-abc',
            { model: 'gpt-5-mini', input: [{ role: 'user', content: 'second' }], store: false, stream: true },
            new AbortController().signal,
            { sessionId: sid }
        )) { /* consume */ }
        assert.equal(callIndex, 3);
        assert.equal(Object.hasOwn(bodies[2], 'prompt_cache_key'), false);
        assert.equal(headersSeen[2].session_id, sid);
    } finally {
        globalThis.fetch = originalFetch;
        resetPromptCacheKeySupport();
    }
});

test('12. Model default reasoning_effort, suffix variant expansion, hidden propagation & state persistence', async () => {
    const dir = makeTempDir('vmp-reasoning-');
    const stateFile = path.join(dir, 'state.json');
    const calls = [];

    function makeMockPluginManager() {
        const pm = new EventEmitter();
        pm.serviceModules = new Map();
        const modelDetails = [
            {
                id: 'gpt-6.3-astra',
                displayName: 'GPT-6.3 Astra',
                contextWindow: 400000,
                inputModalities: ['text'],
                supportedInput: ['text'],
                reasoningLevels: ['low', 'medium', 'high', 'xhigh']
            },
            {
                id: 'gpt-5-mini',
                displayName: 'GPT-5 Mini',
                contextWindow: 128000,
                inputModalities: ['text'],
                supportedInput: ['text'],
                reasoningLevels: null
            }
        ];

        const innerAdapter = Object.freeze({
            version: 1,
            isReady: async () => true,
            listModels: async () => modelDetails.map(m => ({ id: m.id, displayName: m.displayName })),
            async generate(request, lifecycle) {
                lifecycle.onProgress();
                calls.push({
                    model: request.model,
                    reasoning_effort: request.reasoning_effort
                });
                return new Response(JSON.stringify({
                    id: 'resp_test',
                    object: 'chat.completion',
                    model: request.model,
                    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
        });

        const fakeInstance = Object.freeze({
            descriptor: Object.freeze({
                version: 1,
                providerId: 'chatgpt-plan',
                serviceName: 'VMPChatGPT',
                displayName: 'VMP ChatGPT 订阅',
                toolMode: 'text-only'
            }),
            modelProvider: innerAdapter,
            management: Object.freeze({
                status: () => ({
                    phase: 'connected',
                    ready: true,
                    signedIn: true,
                    planEnabled: true,
                    accounts: [],
                    omitSampling: true,
                    omittedParameters: [],
                    lastError: null
                }),
                models: () => ({ available: true, updatedAt: Date.now(), models: modelDetails }),
                async testInference({ model, reasoningEffort }) {
                    calls.push({ test: true, model, reasoningEffort });
                    return { model, reasoningEffort: reasoningEffort ?? null, latencyMs: 1, usage: null, preview: 'OK' };
                }
            }),
            detach: async () => true
        });

        const fakeService = Object.freeze({
            descriptor: fakeInstance.descriptor,
            attachVmp: async () => fakeInstance
        });

        pm.serviceModules.set('VMPChatGPT', {
            manifest: {
                name: 'VMPChatGPT',
                version: '0.5.0',
                pluginType: 'service',
                communication: { protocol: 'direct' },
                vmpProvider: { version: 1, providerId: 'chatgpt-plan' }
            },
            module: fakeService
        });
        pm.getServiceModule = name => pm.serviceModules.get(name)?.module ?? null;
        return pm;
    }

    async function waitJob(admin, serial) {
        for (let i = 0; i < 40; i++) {
            const snap = admin.list();
            const op = snap.providers.find(p => p.providerId === 'chatgpt-plan')?.operation;
            if (op && op.serial === serial && !op.pending) {
                assert.equal(op.ok, true, `admin op failed: ${op.error}`);
                return op;
            }
            await new Promise(r => setTimeout(r, 10));
        }
        throw new Error('Admin job timed out');
    }

    let progress = 0;
    async function invoke(runtime, publicModel) {
        const sig = new AbortController().signal;
        const binding = await runtime.host.bindExtension({
            req: {},
            model: publicModel,
            signal: sig,
            onProgress: () => { progress += 1; }
        });
        try {
            const res = await binding.transport(null, {
                body: JSON.stringify({
                    model: publicModel,
                    stream: false,
                    messages: [{ role: 'user', content: 'hi' }]
                }),
                signal: sig
            });
            assert.equal(res.status, 200);
        } finally {
            binding.release();
        }
    }

    try {
        const pm1 = makeMockPluginManager();
        const rt1 = createVmpRuntime({ pluginManager: pm1, stateFile });
        const admin1 = createAdminService(rt1.management);
        await rt1.management.enable('chatgpt-plan');

        const baseCatalog = { object: 'list', data: [{ id: 'gpt-4o-ordinary', object: 'model' }] };
        const sig = new AbortController().signal;

        // 1. Initial catalog has only the 2 base extension models and sends no reasoning_effort.
        const cat1 = await rt1.host.extendCatalog(baseCatalog, {}, sig);
        assert.deepEqual(cat1.data.map(x => x.id), [
            'gpt-4o-ordinary',
            'vmp/chatgpt-plan/gpt-6.3-astra',
            'vmp/chatgpt-plan/gpt-5-mini'
        ]);
        await invoke(rt1, 'vmp/chatgpt-plan/gpt-6.3-astra');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: undefined });
        // The adapter's liveness reports reach the host request (keeps long non-streaming replies alive).
        assert.equal(progress, 1);

        // 2. Setting default reasoningEffort applies to base model calls and testInference.
        const jobEffort = admin1.start('chatgpt-plan', {
            action: 'setModelReasoning',
            modelId: 'gpt-6.3-astra',
            reasoningEffort: 'medium'
        });
        await waitJob(admin1, jobEffort.serial);
        const snap1 = admin1.list();
        const astraMeta1 = snap1.providers[0].models.items.find(m => m.id === 'gpt-6.3-astra');
        assert.equal(astraMeta1.reasoningEffort, 'medium');
        assert.equal(astraMeta1.expandReasoningVariants, false);

        await invoke(rt1, 'vmp/chatgpt-plan/gpt-6.3-astra');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'medium' });

        const jobTest = admin1.start('chatgpt-plan', {
            action: 'testInference',
            model: 'gpt-6.3-astra'
        });
        const opTest = await waitJob(admin1, jobTest.serial);
        assert.equal(opTest.testResult.reasoningEffort, 'medium');
        assert.deepEqual(calls.at(-1), { test: true, model: 'gpt-6.3-astra', reasoningEffort: 'medium' });

        // 3. Expanding suffix variants exposes -low/-medium/-high/-xhigh only for models with reasoningLevels.
        const jobExpand = admin1.start('chatgpt-plan', {
            action: 'setModelReasoning',
            modelId: 'gpt-6.3-astra',
            expandVariants: true
        });
        await waitJob(admin1, jobExpand.serial);
        const cat2 = await rt1.host.extendCatalog(baseCatalog, {}, sig);
        assert.deepEqual(cat2.data.map(x => x.id), [
            'gpt-4o-ordinary',
            'vmp/chatgpt-plan/gpt-6.3-astra',
            'vmp/chatgpt-plan/gpt-6.3-astra-low',
            'vmp/chatgpt-plan/gpt-6.3-astra-medium',
            'vmp/chatgpt-plan/gpt-6.3-astra-high',
            'vmp/chatgpt-plan/gpt-6.3-astra-xhigh',
            'vmp/chatgpt-plan/gpt-5-mini'
        ]);

        // Different agents selecting -low and -xhigh resolve independently; base still uses default 'medium'.
        await invoke(rt1, 'vmp/chatgpt-plan/gpt-6.3-astra-low');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'low' });
        await invoke(rt1, 'vmp/chatgpt-plan/gpt-6.3-astra-xhigh');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'xhigh' });
        await invoke(rt1, 'vmp/chatgpt-plan/gpt-6.3-astra');
        assert.deepEqual(calls.at(-1), { model: 'gpt-6.3-astra', reasoning_effort: 'medium' });

        // 4. Hiding base model hides and rejects all expanded variants; restoring brings them back.
        const jobHide = admin1.start('chatgpt-plan', {
            action: 'toggleModel',
            modelId: 'gpt-6.3-astra',
            visible: false
        });
        await waitJob(admin1, jobHide.serial);
        const catHidden = await rt1.host.extendCatalog(baseCatalog, {}, sig);
        assert.deepEqual(catHidden.data.map(x => x.id), [
            'gpt-4o-ordinary',
            'vmp/chatgpt-plan/gpt-5-mini'
        ]);
        await assert.rejects(
            () => rt1.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/gpt-6.3-astra-high', signal: sig }),
            err => err?.code === 'PROVIDER_MODEL_UNAVAILABLE'
        );

        const jobShow = admin1.start('chatgpt-plan', {
            action: 'toggleModel',
            modelId: 'gpt-6.3-astra',
            visible: true
        });
        await waitJob(admin1, jobShow.serial);
        const catRestored = await rt1.host.extendCatalog(baseCatalog, {}, sig);
        assert.ok(catRestored.data.some(x => x.id === 'vmp/chatgpt-plan/gpt-6.3-astra-high'));

        admin1.close();
        await rt1.close();

        // 5. Cold restart loads persisted reasoningDefaults and expandedReasoningModels.
        const pm2 = makeMockPluginManager();
        const rt2 = createVmpRuntime({ pluginManager: pm2, stateFile });
        const admin2 = createAdminService(rt2.management);
        await rt2.management.restore();
        const snap2 = admin2.list();
        const astraMeta2 = snap2.providers[0].models.items.find(m => m.id === 'gpt-6.3-astra');
        assert.equal(astraMeta2.reasoningEffort, 'medium');
        assert.equal(astraMeta2.expandReasoningVariants, true);
        const catPersist = await rt2.host.extendCatalog(baseCatalog, {}, sig);
        assert.ok(catPersist.data.some(x => x.id === 'vmp/chatgpt-plan/gpt-6.3-astra-low'));
        assert.ok(catPersist.data.some(x => x.id === 'vmp/chatgpt-plan/gpt-6.3-astra-xhigh'));

        admin2.close();
        await rt2.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('13. Deferred dynamic developer block preserves immutable history prefix across turns and stays locked across tool continuations', async () => {
    const planStore = require('../Plugin/VMPChatGPT/lib/planStore');
    assert.equal(planStore.createDefaultPlanStore, planStore.createWindowsPlanStore);

    // 1. With MemoryThinkingTray (non-leading dynamic developer message): both deferred
    // split dynamic block AND dynamic tray sink right before the last user turn, keeping
    // ALL committed history (including prior tool receipts) in the immutable prefix.
    const withTray1 = projectTextRequest({
        model: 'gpt-6.3-astra',
        stream: true,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-1' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'system', content: '[系统提示:]\nTRAY-1' },
            { role: 'assistant', content: 'a2' },
            { role: 'user', content: 'u2' }
        ]
    });
    assert.deepEqual(withTray1.request.input, [
        { role: 'developer', content: 'STATIC' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'assistant', content: 'a2' },
        { role: 'developer', content: 'DYN-1' },
        { role: 'developer', content: '[系统提示:]\nTRAY-1' },
        { role: 'user', content: 'u2' }
    ]);
    assert.equal(withTray1.deferredInsertIndex, 4);

    const withTray2 = projectTextRequest({
        model: 'gpt-6.3-astra',
        stream: true,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-2' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'assistant', content: 'a2' },
            { role: 'user', content: 'u2' },
            { role: 'system', content: '[系统提示:]\nTRAY-2' },
            { role: 'assistant', content: 'a3' },
            { role: 'user', content: 'u3' }
        ]
    });
    assert.deepEqual(withTray2.request.input, [
        { role: 'developer', content: 'STATIC' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'assistant', content: 'a2' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a3' },
        { role: 'developer', content: 'DYN-2' },
        { role: 'developer', content: '[系统提示:]\nTRAY-2' },
        { role: 'user', content: 'u3' }
    ]);
    // Committed prefix [STATIC, u1, a1, a2] is identical across turns even though DYN & TRAY changed.
    assert.deepEqual(withTray2.request.input.slice(0, 4), withTray1.request.input.slice(0, 4));

    // 2. Without tray: lock deferredInsertIndex across tool continuations in the same scope,
    // then slide forward cleanly on the next user turn (new scope).
    const seenInputs = [];
    const connCtrl = new AbortController();
    const provider = createPlanProvider({
        ProviderError,
        connection: {
            signal: connCtrl.signal,
            isReady: () => true,
            async getCatalog() {
                return {
                    models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', context_window: 400000 }]
                };
            },
            async *openText(req) {
                seenInputs.push(req.input);
                yield { type: 'delta', text: 'ok' };
                yield { type: 'completed', text: 'ok', usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } };
            }
        }
    });

    const sig = new AbortController().signal;
    await provider.adapter.listModels({ signal: sig });

    const scopeA = Object.freeze({});
    const r1 = await provider.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-1' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'u2' }
        ],
        signal: sig
    }, { scope: scopeA, signal: sig });
    await r1.json();

    const r2 = await provider.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-1' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a2_tool' },
            { role: 'user', content: 'u_tool_res' }
        ],
        signal: sig
    }, { scope: scopeA, signal: sig });
    await r2.json();

    const scopeB = Object.freeze({});
    const r3 = await provider.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-2' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a2_final' },
            { role: 'user', content: 'u3' }
        ],
        signal: sig
    }, { scope: scopeB, signal: sig });
    await r3.json();

    assert.deepEqual(seenInputs[0], [
        { role: 'developer', content: 'STATIC' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'developer', content: 'DYN-1' },
        { role: 'user', content: 'u2' }
    ]);
    assert.deepEqual(seenInputs[1], [
        { role: 'developer', content: 'STATIC' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'developer', content: 'DYN-1' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a2_tool' },
        { role: 'user', content: 'u_tool_res' }
    ]);
    // Full R1 input stays an exact prefix of R2 during the same tool loop.
    assert.deepEqual(seenInputs[1].slice(0, seenInputs[0].length), seenInputs[0]);

    assert.deepEqual(seenInputs[2], [
        { role: 'developer', content: 'STATIC' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a2_final' },
        { role: 'developer', content: 'DYN-2' },
        { role: 'user', content: 'u3' }
    ]);
    provider.owner.close();
});

test('14. Turn-1 MemoryThinkingTray stays after deferred dynamic block while static dailychat system rule stays in prefix', () => {
    // 1. New topic turn 1 with MemoryThinkingTray inserted right after leading system message.
    const t1 = projectTextRequest({
        model: 'gpt-6.3-astra',
        stream: true,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-1' },
            { role: 'system', content: '[系统提示:]\n<!-- VCP_RAG_BLOCK_START {} -->TRAY<!-- VCP_RAG_BLOCK_END -->' },
            { role: 'user', content: 'u1' }
        ]
    });
    assert.equal(t1.deferredInsertIndex, 1);
    assert.deepEqual(t1.request.input, [
        { role: 'developer', content: 'STATIC' },
        { role: 'developer', content: 'DYN-1' },
        { role: 'developer', content: '[系统提示:]\n<!-- VCP_RAG_BLOCK_START {} -->TRAY<!-- VCP_RAG_BLOCK_END -->' },
        { role: 'user', content: 'u1' }
    ]);

    // Refreshing the tray on a tool continuation with locked scope state preserves full Turn-1 prefix.
    const t1Refreshed = projectTextRequest({
        model: 'gpt-6.3-astra',
        stream: true,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-1' },
            { role: 'system', content: '[系统提示:]\n<!-- VCP_RAG_BLOCK_START {} -->TRAY-REFRESHED<!-- VCP_RAG_BLOCK_END -->' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1_tool' },
            { role: 'user', content: 'u_tool_res' }
        ]
    }, {
        deferredInsertIndex: t1.deferredInsertIndex,
        frozenDeferred: t1.deferredItems
    });
    assert.deepEqual(t1Refreshed.request.input.slice(0, t1.request.input.length), t1.request.input);

    // 2. Multi-turn with static dailychat.json rule ("[系统提示:]请对..." — NO newline after prefix).
    // Static dailychat rule and ALL committed history (including a2) stay before DYN-1 & TRAY-1.
    const multi = projectTextRequest({
        model: 'gpt-6.3-astra',
        stream: true,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-1' },
            { role: 'system', content: '[系统提示:]请对用户的输入信息做出详尽思考' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'system', content: '[系统提示:]\nTRAY-1' },
            { role: 'assistant', content: 'a2' },
            { role: 'user', content: 'u2' }
        ]
    });
    assert.equal(multi.deferredInsertIndex, 5);
    assert.deepEqual(multi.request.input, [
        { role: 'developer', content: 'STATIC' },
        { role: 'developer', content: '[系统提示:]请对用户的输入信息做出详尽思考' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'assistant', content: 'a2' },
        { role: 'developer', content: 'DYN-1' },
        { role: 'developer', content: '[系统提示:]\nTRAY-1' },
        { role: 'user', content: 'u2' }
    ]);
});

test('16. Tool-loop dynamic freeze keeps turn-2+ byte-identical, unfreezes on new scope, re-anchors on compaction, and derives session_id from deferred developer', async () => {
    // 1. deriveSessionId scans deferred developer blocks when topic path is outside firstDev[:1024]
    const projA = projectTextRequest({
        model: 'gpt-6.3-astra',
        stream: true,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\n当前聊天记录文件路径: G:/topics/alpha.jsonl' },
            { role: 'user', content: 'first message' }
        ]
    });
    const projB = projectTextRequest({
        model: 'gpt-6.3-astra',
        stream: true,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\n当前聊天记录文件路径: G:/topics/alpha.jsonl' },
            { role: 'user', content: 'completely different turn' }
        ]
    });
    assert.equal(deriveSessionId(projA.request), deriveSessionId(projB.request));

    // 2. freezeDynamicInLoop: true freezes DYN & TRAY within same scope, refreshes on new scope, re-anchors if shrunk
    const makeProvider = (freezeDynamicInLoop) => {
        const seenInputs = [];
        const connCtrl = new AbortController();
        const provider = createPlanProvider({
            ProviderError,
            freezeDynamicInLoop,
            connection: {
                signal: connCtrl.signal,
                isReady: () => true,
                async getCatalog() {
                    return {
                        models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', context_window: 400000 }]
                    };
                },
                async *openText(req) {
                    seenInputs.push(req.input);
                    yield { type: 'delta', text: 'ok' };
                    yield { type: 'completed', text: 'ok', usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } };
                }
            }
        });
        return { provider, seenInputs };
    };

    const sig = new AbortController().signal;
    const { provider: pFreeze, seenInputs: frozen } = makeProvider(true);
    await pFreeze.adapter.listModels({ signal: sig });

    const scope1 = Object.freeze({});
    const g1 = await pFreeze.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-1' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'system', content: '[系统提示:]\nTRAY-1' },
            { role: 'user', content: 'u2' }
        ],
        signal: sig
    }, { scope: scope1, signal: sig });
    await g1.json();

    // Turn 2 in same tool loop: DYN & TRAY refreshed upstream, MUST stay frozen at original content & position
    const g2 = await pFreeze.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-REFRESHED' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'system', content: '[系统提示:]\nTRAY-REFRESHED' },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a2_tool' },
            { role: 'user', content: 'u_tool_res' }
        ],
        signal: sig
    }, { scope: scope1, signal: sig });
    await g2.json();

    assert.deepEqual(frozen[1].slice(0, frozen[0].length), frozen[0]);
    assert.equal(frozen[1][3].content, 'DYN-1');
    assert.equal(frozen[1][4].content, '[系统提示:]\nTRAY-1');

    // Compaction shrinks history below locked index inside same scope -> safely re-anchors with fresh dynamic blocks
    const gCompact = await pFreeze.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-COMPACT' },
            { role: 'system', content: '[系统提示:]\nTRAY-COMPACT' },
            { role: 'user', content: 'u_summary' }
        ],
        signal: sig
    }, { scope: scope1, signal: sig });
    await gCompact.json();
    assert.deepEqual(frozen[2], [
        { role: 'developer', content: 'STATIC' },
        { role: 'developer', content: 'DYN-COMPACT' },
        { role: 'developer', content: '[系统提示:]\nTRAY-COMPACT' },
        { role: 'user', content: 'u_summary' }
    ]);

    // New user scope gets fresh DYN & TRAY sunk before its last user turn
    const scope2 = Object.freeze({});
    const g3 = await pFreeze.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-NEW' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a2_final' },
            { role: 'system', content: '[系统提示:]\nTRAY-NEW' },
            { role: 'user', content: 'u3' }
        ],
        signal: sig
    }, { scope: scope2, signal: sig });
    await g3.json();
    assert.deepEqual(frozen[3], [
        { role: 'developer', content: 'STATIC' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' },
        { role: 'assistant', content: 'a2_final' },
        { role: 'developer', content: 'DYN-NEW' },
        { role: 'developer', content: '[系统提示:]\nTRAY-NEW' },
        { role: 'user', content: 'u3' }
    ]);
    pFreeze.owner.close();

    // 3. freezeDynamicInLoop: false locks insertIndex but allows refreshed dynamic blocks
    const { provider: pUnfrozen, seenInputs: unfrozen } = makeProvider(false);
    await pUnfrozen.adapter.listModels({ signal: sig });
    const scopeU = Object.freeze({});
    const u1 = await pUnfrozen.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-1' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'system', content: '[系统提示:]\nTRAY-1' },
            { role: 'user', content: 'u2' }
        ],
        signal: sig
    }, { scope: scopeU, signal: sig });
    await u1.json();
    const u2 = await pUnfrozen.adapter.generate({
        model: 'gpt-6.3-astra',
        stream: false,
        messages: [
            { role: 'system', content: 'STATIC\n<!-- VMP_CACHE_SPLIT -->\nDYN-2' },
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: 'a1' },
            { role: 'system', content: '[系统提示:]\nTRAY-2' },
            { role: 'user', content: 'u2' },
            { role: 'assistant', content: 'a2_tool' },
            { role: 'user', content: 'u_tool_res' }
        ],
        signal: sig
    }, { scope: scopeU, signal: sig });
    await u2.json();
    assert.equal(unfrozen[1][3].content, 'DYN-2');
    assert.equal(unfrozen[1][4].content, '[系统提示:]\nTRAY-2');
    pUnfrozen.owner.close();
});

test('15. planStore mtime cache avoids redundant decryption while detecting external corruption, and planProxy resolves asynchronously', async () => {
    const { resolveProxyUrlAsync, closeCachedAgent } = require('../Plugin/VMPChatGPT/lib/planProxy');
    const dir = makeTempDir('vmp-store-cache-');

    function makeCountingCodec() {
        let protectCalls = 0;
        let unprotectCalls = 0;
        return {
            stats: () => ({ protectCalls, unprotectCalls }),
            protect(plain) {
                protectCalls++;
                return Buffer.concat([Buffer.from('XOR1'), plain.map(b => b ^ 0x5A)]);
            },
            unprotect(payload) {
                unprotectCalls++;
                const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
                if (!buf.subarray(0, 4).equals(Buffer.from('XOR1'))) throw new Error('BAD_MAGIC');
                return buf.subarray(4).map(b => b ^ 0x5A);
            }
        };
    }

    try {
        const c1 = makeCountingCodec();
        const s1 = createPlanStore({ directory: dir, codec: c1 });
        const profileId = crypto.randomUUID();
        const now = Date.now();
        await s1.transaction(state => {
            state.profiles.push({
                id: profileId,
                clientId: 'client_cache_1',
                subject: 'usr_cache_1',
                email: 'u@example.com',
                session: {
                    clientId: 'client_cache_1',
                    subject: 'usr_cache_1',
                    activationId: crypto.randomUUID(),
                    accessToken: 'at-1',
                    refreshToken: 'rt-1',
                    idToken: 'id-1',
                    scopes: ['openid', 'chatgpt.tokens.use.direct'],
                    savedAt: now,
                    expiresAt: now + 3600_000
                }
            });
            state.activeId = profileId;
        });
        assert.deepEqual(c1.stats(), { protectCalls: 1, unprotectCalls: 0 });

        for (let i = 0; i < 5; i++) {
            const id = await s1.transaction(state => state.activeId);
            assert.equal(id, profileId);
        }
        assert.deepEqual(c1.stats(), { protectCalls: 1, unprotectCalls: 0 });
        await s1.close();

        // Cold instance decrypts once, then hits mtime/size cache on subsequent reads.
        const c2 = makeCountingCodec();
        const s2 = createPlanStore({ directory: dir, codec: c2 });
        assert.equal(await s2.transaction(state => state.activeId), profileId);
        assert.equal(c2.stats().unprotectCalls, 1);
        for (let i = 0; i < 4; i++) {
            assert.equal(await s2.transaction(state => state.activeId), profileId);
        }
        assert.equal(c2.stats().unprotectCalls, 1);

        // External corruption must bypass cache and fail closed.
        const encPath = path.join(dir, 'accounts.vmp.enc');
        fs.writeFileSync(encPath, Buffer.from('EXTERNAL_CORRUPTION_DIFFERENT_LEN'));
        await assert.rejects(
            () => s2.transaction(state => state.activeId),
            err => err?.code === 'PLAN_STORAGE_UNREADABLE'
        );
        await s2.close();

        // Async Windows proxy lookup & safe agent cleanup.
        const proxy = await resolveProxyUrlAsync();
        assert.ok(proxy === null || proxy.startsWith('http://') || proxy.startsWith('https://'));
        closeCachedAgent();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('17. Image input: sent as input_image when the catalog lists it, otherwise rejected as before', async () => {
    const PNG = 'data:image/png;base64,iVBORw0KGgo=';
    const image = url => ({ type: 'image_url', image_url: { url } });
    const project = (messages, imageInput = true) =>
        projectTextRequest({ model: 'gpt-test', stream: true, messages }, { imageInput }).request.input;

    assert.deepEqual(project([{ role: 'user', content: [{ type: 'text', text: '看图' }, image(PNG)] }])[0].content, [
        { type: 'input_text', text: '看图' }, { type: 'input_image', image_url: PNG, detail: 'auto' }
    ]);
    // An image alone is a valid user turn; plain text keeps its string form (and its cache prefix).
    assert.equal(project([{ role: 'user', content: [image(PNG)] }]).length, 1);
    assert.equal(project([{ role: 'user', content: [{ type: 'text', text: '你好' }] }])[0].content, '你好');
    // Media the channel cannot send becomes a note instead of failing the whole request.
    assert.match(project([{ role: 'user', content: [image('data:video/mp4;base64,AAAA')] }])[0].content, /视频附件/);
    assert.match(project([{ role: 'user', content: [image('data:image/svg+xml;base64,AAAA')] }])[0].content, /图片附件/);
    assert.match(project([{ role: 'user', content: '画' }, { role: 'assistant', content: [image(PNG)] }])[1].content, /图片附件/);
    assert.throws(() => project([{ role: 'user', content: [image(PNG)] }], false),
        err => err?.code === 'PLAN_UNSUPPORTED_CAPABILITY');

    // The session id must not change when the first user message carries an image.
    const session = content => deriveSessionId({ model: 'm', input: [{ role: 'user', content }] });
    assert.equal(session([{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: PNG }]), session('看图'));

    // Catalog capability decides, and is reported to the admin panel.
    const provider = createPlanProvider({
        ProviderError,
        connection: {
            signal: new AbortController().signal,
            isReady: () => true,
            getCatalog: async () => ({ models: [
                { slug: 'sees', visibility: 'list', input_modalities: ['text', 'image'] },
                { slug: 'reads', visibility: 'list', input_modalities: ['text'] }
            ] }),
            async *openText() {}
        }
    });
    await provider.adapter.listModels({ signal: new AbortController().signal });
    const inputs = Object.fromEntries(provider.owner.catalogView().models.map(row => [row.id, row.supportedInput]));
    assert.deepEqual(inputs, { sees: ['text', 'image'], reads: ['text'] });
    provider.owner.close();
});

test('18. Reasoning summary toggle (ON/OFF/persist), HTTP 400 fallback, live Token/cache stats, and image detail passthrough', async () => {
    const { EventEmitter } = require('node:events');
    const { createVmpRuntime } = require('../Plugin/VMP/lib/runtime');
    const { createAdminService } = require('../Plugin/VMP/lib/admin');
    const { streamPlanText } = require('../Plugin/VMPChatGPT/lib/planInference');
    const { resetPromptCacheKeySupport } = require('../Plugin/VMPChatGPT/lib/planHttp');
    const { createVcpPlanResponse } = require('../Plugin/VMPChatGPT/lib/planResponse');

    // 1. Image detail passthrough (high preserved, default auto).
    const PNG = 'data:image/png;base64,iVBORw0KGgo=';
    const highProj = projectTextRequest({
        model: 'gpt-test', stream: true,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: PNG, detail: 'high' } }] }]
    }, { imageInput: true }).request.input;
    assert.equal(highProj[0].content[0].detail, 'high');

    // 2. Reasoning summary projection (effort + summary, summary-only, disabled).
    const pOnEffort = projectTextRequest({
        model: 'gpt-r', stream: true, reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'hi' }]
    }, { reasoningLevels: ['low', 'high'], reasoningSummary: true }).request;
    assert.deepEqual(pOnEffort.reasoning, { effort: 'high', summary: 'auto' });

    const pOnDefault = projectTextRequest({
        model: 'gpt-r', stream: true,
        messages: [{ role: 'user', content: 'hi' }]
    }, { reasoningLevels: ['low', 'high'], reasoningSummary: true }).request;
    assert.deepEqual(pOnDefault.reasoning, { summary: 'auto' });

    const pOff = projectTextRequest({
        model: 'gpt-r', stream: true, reasoning_effort: 'low',
        messages: [{ role: 'user', content: 'hi' }]
    }, { reasoningLevels: ['low', 'high'], reasoningSummary: false }).request;
    assert.deepEqual(pOff.reasoning, { effort: 'low' });

    // 3. Multi-part reasoning summary streaming -> reasoning_content separate from content.
    const origFetch = global.fetch;
    resetPromptCacheKeySupport();
    const sentBodies = [];
    const sse = [
        'event: response.reasoning_summary_part.added\ndata: {"type":"response.reasoning_summary_part.added"}\n\n',
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"先检查约束"}\n\n',
        'event: response.reasoning_summary_part.added\ndata: {"type":"response.reasoning_summary_part.added"}\n\n',
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"再给出答案"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"完成"}\n\n',
        'event: response.completed\ndata: ' + JSON.stringify({
            type: 'response.completed',
            response: {
                id: 'resp_sum_1',
                status: 'completed',
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '完成' }] }],
                usage: {
                    input_tokens: 100, output_tokens: 20, total_tokens: 120,
                    input_tokens_details: { cached_tokens: 60 },
                    output_tokens_details: { reasoning_tokens: 12 }
                }
            }
        }) + '\n\n'
    ].join('');

    let rejectSummaryOnce = true;
    global.fetch = async (_url, opts) => {
        const body = JSON.parse(opts.body);
        sentBodies.push(body);
        if (rejectSummaryOnce && body.model === 'gpt-fallback' && body.reasoning?.summary) {
            rejectSummaryOnce = false;
            return new Response(JSON.stringify({
                error: { code: 'unsupported_parameter', param: 'reasoning.summary', message: 'Unsupported parameter: reasoning.summary' }
            }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    try {
        // Streaming with summary ON
        const streamRes = await createVcpPlanResponse({
            model: 'gpt-r', stream: true, signal: new AbortController().signal,
            openText: sig => streamPlanText('tok', pOnDefault, sig)
        });
        const streamText = await streamRes.text();
        assert.match(streamText, /"reasoning_content":"先检查约束\\n\\n再给出答案"/);
        assert.match(streamText, /"content":"完成"/);

        // Non-streaming with summary ON
        const nonStreamRes = await createVcpPlanResponse({
            model: 'gpt-r', stream: false, signal: new AbortController().signal,
            openText: sig => streamPlanText('tok', pOnDefault, sig)
        });
        const json = await nonStreamRes.json();
        assert.equal(json.choices[0].message.reasoning_content, '先检查约束\n\n再给出答案');
        assert.equal(json.choices[0].message.content, '完成');

        // HTTP 400 automatic fallback when upstream rejects reasoning.summary
        const fallbackEvents = [];
        for await (const ev of streamPlanText(
            'tok',
            { model: 'gpt-fallback', input: [{ role: 'user', content: 'hi' }], reasoning: { summary: 'auto' }, store: false, stream: true },
            new AbortController().signal
        )) {
            fallbackEvents.push(ev);
        }
        assert.equal(fallbackEvents.find(e => e.type === 'completed')?.text, '完成');
        assert.equal(sentBodies.some(b => b.model === 'gpt-fallback' && b.reasoning?.summary === 'auto'), true);
        assert.equal(sentBodies.some(b => b.model === 'gpt-fallback' && !b.reasoning), true);
    } finally {
        global.fetch = origFetch;
        resetPromptCacheKeySupport();
    }

    // 4. VMP admin toggle persistence + live Token/cachedTokens accumulation (no double-counted requests).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-summary-'));
    const stateFile = path.join(dir, 'state.json');
    const seenRequests = [];
    const makeService = () => {
        const descriptor = Object.freeze({
            version: 1, providerId: 'chatgpt-plan', serviceName: 'VMPChatGPT', displayName: 'ChatGPT', toolMode: 'text-only'
        });
        return Object.freeze({
            descriptor,
            async attachVmp({ ProviderError, omitSampling = true }) {
                const plan = createPlanProvider({
                    ProviderError, omitSampling, showReasoningSummary: true,
                    connection: {
                        signal: new AbortController().signal,
                        isReady: () => true,
                        getCatalog: async () => ({ models: [
                            { slug: 'gpt-r', visibility: 'list', supported_reasoning_levels: ['low', 'high'] }
                        ] }),
                        async *openText(request) {
                            seenRequests.push(request);
                            if (request.reasoning?.summary) {
                                yield { type: 'reasoning', text: '思考一下' };
                            }
                            yield { type: 'delta', text: '好' };
                            yield {
                                type: 'completed', text: '好',
                                reasoning: request.reasoning?.summary ? '思考一下' : null,
                                usage: {
                                    input_tokens: 100, output_tokens: 20, total_tokens: 120,
                                    input_tokens_details: { cached_tokens: 80 },
                                    output_tokens_details: { reasoning_tokens: 5 }
                                }
                            };
                        }
                    }
                });
                return Object.freeze({
                    descriptor,
                    get modelProvider() { return plan.adapter; },
                    management: Object.freeze({
                        status: () => Object.freeze({
                            phase: 'connected', ready: true, signedIn: true, planEnabled: true,
                            omitSampling, defaultShowReasoningSummary: true, accounts: []
                        }),
                        models: () => plan.owner.catalogView(),
                        refreshModels: async () => plan.owner.catalogView(),
                        testInference: async () => ({})
                    }),
                    detach: async () => plan.owner.close()
                });
            }
        });
    };
    const makePm = () => Object.assign(new EventEmitter(), {
        serviceModules: new Map([['VMPChatGPT', {
            manifest: {
                name: 'VMPChatGPT', version: '0.1.0', pluginType: 'service',
                communication: { protocol: 'direct' }, vmpProvider: { version: 1, providerId: 'chatgpt-plan' }
            },
            module: makeService()
        }]]),
        getServiceModule(name) { return this.serviceModules.get(name)?.module ?? null; }
    });

    try {
        const rt1 = createVmpRuntime({ pluginManager: makePm(), stateFile });
        const admin1 = createAdminService(rt1.management);
        await rt1.management.enable('chatgpt-plan');
        await rt1.host.extendCatalog({ object: 'list', data: [] }, {}, new AbortController().signal);

        // Call 1: default ON -> sends reasoning.summary='auto' & accumulates stats.
        const b1 = await rt1.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/gpt-r', signal: new AbortController().signal });
        const r1 = await b1.transport(null, { body: JSON.stringify({ model: 'vmp/chatgpt-plan/gpt-r', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
        const t1 = await r1.text();
        b1.release();
        assert.match(t1, /"reasoning_content":"思考一下"/);
        assert.deepEqual(seenRequests[0].reasoning, { summary: 'auto' });

        const st1 = rt1.management.getStats('chatgpt-plan');
        assert.equal(st1.requests, 1);
        assert.equal(st1.succeeded, 1);
        assert.equal(st1.totalTokens, 120);
        assert.equal(st1.cachedTokens, 80);
        assert.equal(st1.reasoningTokens, 5);

        // Toggle OFF via admin service.
        admin1.start('chatgpt-plan', { action: 'setReasoningSummary', enabled: false });
        await new Promise(r => setTimeout(r, 25));
        assert.equal(rt1.management.getShowReasoningSummary('chatgpt-plan'), false);
        assert.equal(admin1.list().providers[0].connection.showReasoningSummary, false);

        // Call 2: OFF -> omits reasoning.summary & emits zero reasoning_content.
        const b2 = await rt1.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/gpt-r', signal: new AbortController().signal });
        const r2 = await b2.transport(null, { body: JSON.stringify({ model: 'vmp/chatgpt-plan/gpt-r', stream: true, messages: [{ role: 'user', content: 'hi2' }] }) });
        const t2 = await r2.text();
        b2.release();
        assert.doesNotMatch(t2, /reasoning_content/);
        assert.equal(seenRequests[1].reasoning, undefined);
        const st2 = rt1.management.getStats('chatgpt-plan');
        assert.equal(st2.requests, 2);
        assert.equal(st2.totalTokens, 240);
        assert.equal(st2.cachedTokens, 160);

        admin1.close();
        await rt1.close();

        // Cold restart preserves OFF state.
        const rt2 = createVmpRuntime({ pluginManager: makePm(), stateFile });
        await rt2.management.restore();
        assert.equal(rt2.management.getShowReasoningSummary('chatgpt-plan'), false);
        await rt2.close();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('19. Quota soft-notice auto-recovery, 401 self-healing, OAuth transient resilience, catalog dedup/stale-if-error, non-poisoning gateway & Chinese errors', async () => {
    // Helper: minimal in-memory planStore matching createPlanStore contract.
    function makeMemStore(initialSession) {
        const state = {
            hostId: 'host-test-19',
            activeId: '11111111-1111-4111-8111-111111111111',
            profiles: [{
                id: '11111111-1111-4111-8111-111111111111',
                clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
                subject: 'sub-19',
                email: 'user@example.com',
                planWelcomeAcknowledged: true,
                session: { ...initialSession }
            }]
        };
        return {
            state,
            async transaction(fn) {
                return fn(state);
            },
            async close() {}
        };
    }

    const baseSession = {
        activationId: 'act-19',
        clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
        subject: 'sub-19',
        email: 'user@example.com',
        accessToken: 'tok-initial',
        refreshToken: 'ref-initial',
        idToken: 'id-initial',
        scopes: ['openid', 'chatgpt.tokens.use.direct', 'resource.invoke'],
        savedAt: Date.now(),
        expiresAt: Date.now() + 3600_000,
        earliestRefreshAt: null
    };

    // (a) PLAN_USAGE_LIMIT is a soft notice: stays ready/connected & auto-recovers on next openText.
    {
        const memStore = makeMemStore(baseSession);
        let calls = 0;
        const accounts = createPlanAccounts({
            store: memStore,
            oauthImpl: {
                planAllowed: s => Array.isArray(s?.scopes) && s.scopes.includes('chatgpt.tokens.use.direct'),
                refreshSession: async s => s,
                signIn: async () => { throw new Error('unused'); },
                revokeSession: async () => true
            },
            getCatalogImpl: async () => ({ models: [{ slug: 'gpt-6.3-astra', visibility: 'list' }] }),
            async *streamTextImpl() {
                calls++;
                if (calls === 1) {
                    throw Object.assign(new Error('PLAN_USAGE_LIMIT'), { code: 'PLAN_USAGE_LIMIT' });
                }
                yield { type: 'delta', text: 'back!' };
                yield { type: 'completed', text: 'back!' };
            }
        });
        await accounts.initialize();
        const conn = accounts.connection();
        assert.ok(conn);

        await assert.rejects(async () => {
            for await (const _e of conn.openText({ model: 'gpt-6.3-astra' }, new AbortController().signal)) { /* */ }
        }, err => err?.code === 'PLAN_USAGE_LIMIT');

        // Still connected & ready — NO hard pause!
        const stAfterLimit = accounts.status();
        assert.equal(stAfterLimit.ready, true);
        assert.equal(stAfterLimit.phase, 'connected');
        assert.equal(stAfterLimit.lastError, 'PLAN_USAGE_LIMIT');

        // Next message succeeds and automatically clears lastError without calling resumeAfterUsageReview.
        const out = [];
        for await (const ev of conn.openText({ model: 'gpt-6.3-astra' }, new AbortController().signal)) {
            out.push(ev);
        }
        assert.equal(out.find(e => e.type === 'completed')?.text, 'back!');
        assert.equal(accounts.status().lastError, null);
        assert.equal(accounts.status().ready, true);

        // resumeAfterUsageReview can also clear a lingering soft notice explicitly.
        await assert.rejects(async () => {
            calls = 0; // force PLAN_USAGE_LIMIT again
            for await (const _e of conn.openText({ model: 'gpt-6.3-astra' }, new AbortController().signal)) { /* */ }
        }, err => err?.code === 'PLAN_USAGE_LIMIT');
        assert.equal(accounts.status().lastError, 'PLAN_USAGE_LIMIT');
        assert.equal(accounts.resumeAfterUsageReview(), true);
        assert.equal(accounts.status().lastError, null);
        await accounts.close();
    }

    // (b) Early 401 self-healing (openText & getCatalog) + transient refresh error preserves session + RFC 6749 §6.
    {
        const memStore = makeMemStore(baseSession);
        let refreshes = 0;
        const tokensSeen = [];
        const accounts = createPlanAccounts({
            store: memStore,
            oauthImpl: {
                planAllowed: s => Array.isArray(s?.scopes) && s.scopes.includes('chatgpt.tokens.use.direct'),
                async refreshSession(s) {
                    refreshes++;
                    if (refreshes === 1) {
                        throw Object.assign(new Error('PLAN_OAUTH_NETWORK'), { code: 'PLAN_OAUTH_NETWORK' });
                    }
                    return { ...s, accessToken: `tok-renewed-${refreshes}` };
                },
                signIn: async () => { throw new Error('unused'); },
                revokeSession: async () => true
            },
            async getCatalogImpl(tok) {
                tokensSeen.push(['catalog', tok]);
                if (tok === 'tok-initial') {
                    throw Object.assign(new Error('PLAN_REAUTH_REQUIRED'), { code: 'PLAN_REAUTH_REQUIRED' });
                }
                return { models: [{ slug: 'gpt-6.3-astra', visibility: 'list' }] };
            },
            async *streamTextImpl(tok) {
                tokensSeen.push(['text', tok]);
                if (tok === 'tok-renewed-2') {
                    throw Object.assign(new Error('PLAN_REAUTH_REQUIRED'), { code: 'PLAN_REAUTH_REQUIRED' });
                }
                yield { type: 'completed', text: 'healed' };
            }
        });
        await accounts.initialize();
        const conn = accounts.connection();

        // First forced refresh hits transient PLAN_OAUTH_NETWORK -> must NOT wipe stored session!
        await assert.rejects(() => conn.getCatalog(new AbortController().signal), err => err?.code === 'PLAN_OAUTH_NETWORK');
        assert.ok(memStore.state.profiles[0].session);
        assert.equal(accounts.status().signedIn, true);

        // Second attempt heals 401 cleanly on both getCatalog and openText.
        const cat = await conn.getCatalog(new AbortController().signal);
        assert.equal(cat.models[0].slug, 'gpt-6.3-astra');
        const events = [];
        for await (const ev of conn.openText({ model: 'gpt-6.3-astra' }, new AbortController().signal)) events.push(ev);
        assert.equal(events[0].text, 'healed');
        assert.equal(tokensSeen.some(([k, t]) => k === 'catalog' && t === 'tok-renewed-2'), true);
        assert.equal(tokensSeen.some(([k, t]) => k === 'text' && t === 'tok-renewed-3'), true);
        assert.equal(accounts.status().lastError, null);
        await accounts.close();

        // refreshSession must preserve PLAN_OAUTH_NETWORK (not relabel as PLAN_REFRESH_REPLACEMENT_INVALID)
        // and accept RFC 6749 §6 response omitting refresh_token.
        const issuer = 'https://auth.openai.com';
        const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k19', use: 'sig', alg: 'RS256' };
        const nowSec = Math.floor(Date.now() / 1000);
        const goodIdToken = signRs256Jwt(
            { alg: 'RS256', kid: 'k19', typ: 'JWT' },
            { iss: issuer, sub: 'sub-19', aud: baseSession.clientId, iat: nowSec, exp: nowSec + 3600, email: 'user@example.com' },
            privateKey
        );

        let mode = 'jwks-net-fail';
        const mockFetch = async url => {
            if (url.endsWith('/.well-known/openid-configuration')) {
                return new Response(JSON.stringify({
                    issuer,
                    authorization_endpoint: issuer + '/authorize',
                    token_endpoint: issuer + '/token',
                    jwks_uri: issuer + '/jwks'
                }), { status: 200 });
            }
            if (url.endsWith('/token')) {
                return new Response(JSON.stringify({
                    access_token: 'tok-new-rfc',
                    token_type: 'Bearer',
                    expires_in: 3600,
                    id_token: goodIdToken
                    // refresh_token intentionally omitted per RFC 6749 §6
                }), { status: 200 });
            }
            if (url.endsWith('/jwks')) {
                if (mode === 'jwks-net-fail') throw new TypeError('network down');
                return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
            }
            return new Response('', { status: 404 });
        };

        await assert.rejects(
            () => refreshSession(baseSession, new AbortController().signal, { fetchImpl: mockFetch, issuer }),
            err => err?.code === 'PLAN_OAUTH_NETWORK'
        );

        mode = 'ok';
        const renewed = await refreshSession(baseSession, new AbortController().signal, { fetchImpl: mockFetch, issuer });
        assert.equal(renewed.accessToken, 'tok-new-rfc');
        assert.equal(renewed.refreshToken, baseSession.refreshToken);
    }

    // (e) Concurrent listModels() dedup + stale-if-error grace window.
    {
        let fetchCount = 0;
        let shouldFail = false;
        const provider = createPlanProvider({
            ProviderError,
            catalogTtlMs: 1, // force immediate expiry to test stale-if-error
            connection: {
                signal: new AbortController().signal,
                isReady: () => true,
                async getCatalog() {
                    fetchCount++;
                    await new Promise(r => setTimeout(r, 25));
                    if (shouldFail) throw Object.assign(new Error('PLAN_NETWORK_ERROR'), { code: 'PLAN_NETWORK_ERROR' });
                    return { models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', context_window: 400000 }] };
                },
                async *openText() { yield { type: 'completed', text: 'ok' }; }
            }
        });
        const sig1 = new AbortController().signal;
        const sig2 = new AbortController().signal;
        const [m1, m2] = await Promise.all([
            provider.adapter.listModels({ signal: sig1 }),
            provider.adapter.listModels({ signal: sig2 })
        ]);
        assert.equal(fetchCount, 1);
        assert.equal(m1[0].id, 'gpt-6.3-astra');
        assert.equal(m2[0].id, 'gpt-6.3-astra');

        // Expire TTL then fail transiently -> keeps last-known-good catalog!
        await new Promise(r => setTimeout(r, 10));
        shouldFail = true;
        const stale = await provider.adapter.listModels({ signal: new AbortController().signal });
        assert.equal(stale[0].id, 'gpt-6.3-astra');
        assert.equal(provider.owner.catalogView().available, true);
        provider.owner.close();
    }

    // (c, d, f) Non-poisoning gateway snapshot, refreshModels invalidation & actionable Chinese binding errors.
    {
        const dir = makeTempDir('vmp-fix19-');
        const stateFile = path.join(dir, 'state.json');
        let failCatalog = false;
        let refreshCalls = 0;

        const makePm = () => {
            const modelDetails = [{
                id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra',
                contextWindow: 400000, inputModalities: ['text'], supportedInput: ['text'],
                reasoningLevels: ['low', 'high']
            }];
            const descriptor = Object.freeze({
                version: 1, providerId: 'chatgpt-plan', serviceName: 'VMPChatGPT',
                displayName: 'VMP ChatGPT 订阅', toolMode: 'text-only'
            });
            const adapter = Object.freeze({
                version: 1,
                isReady: async () => true,
                async listModels() {
                    if (failCatalog) throw new ProviderError('PROVIDER_UNAVAILABLE', 'PROVIDER_UNAVAILABLE');
                    return modelDetails.map(m => ({ id: m.id, displayName: m.displayName }));
                },
                generate: async () => new Response(JSON.stringify({
                    id: 'r1', object: 'chat.completion', model: 'gpt-6.3-astra',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
                }), { status: 200, headers: { 'content-type': 'application/json' } })
            });
            const instance = Object.freeze({
                descriptor,
                modelProvider: adapter,
                management: Object.freeze({
                    status: () => ({ phase: 'connected', ready: true, signedIn: true, planEnabled: true, accounts: [], omitSampling: true }),
                    models: () => ({ available: !failCatalog, updatedAt: Date.now(), models: failCatalog ? [] : modelDetails }),
                    async refreshModels() { refreshCalls++; failCatalog = false; return { available: true, updatedAt: Date.now(), models: modelDetails }; },
                    resumeAfterUsageReview: () => true
                }),
                detach: async () => true
            });
            const pm = new EventEmitter();
            pm.serviceModules = new Map([['VMPChatGPT', {
                manifest: {
                    name: 'VMPChatGPT', version: '0.5.5', pluginType: 'service',
                    communication: { protocol: 'direct' }, vmpProvider: { version: 1, providerId: 'chatgpt-plan' }
                },
                module: Object.freeze({ descriptor, attachVmp: async () => instance })
            }]]);
            pm.getServiceModule = name => pm.serviceModules.get(name)?.module ?? null;
            return pm;
        };

        try {
            const rt = createVmpRuntime({ pluginManager: makePm(), stateFile });
            const admin = createAdminService(rt.management);
            await rt.management.enable('chatgpt-plan');

            // Populate a valid snapshot first.
            const okCat = await rt.host.extendCatalog({ object: 'list', data: [{ id: 'base-m', object: 'model' }] }, {}, new AbortController().signal);
            assert.equal(okCat.data.some(m => m.id === 'vmp/chatgpt-plan/gpt-6.3-astra'), true);

            // Transient failure during extendCatalog must NOT poison the existing snapshot!
            failCatalog = true;
            await rt.host.extendCatalog({ object: 'list', data: [{ id: 'base-m', object: 'model' }] }, {}, new AbortController().signal);
            // Calling bindExtension with an unexpanded reasoning suffix yields clear Chinese message + exact code.
            await assert.rejects(
                () => rt.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/gpt-6.3-astra-high', signal: new AbortController().signal }),
                err => err?.code === 'PROVIDER_MODEL_UNAVAILABLE' && /展开后缀/.test(err.message)
            );
            // Restore catalog visibility so hidden model error is tested too.
            failCatalog = false;
            rt.management.setModelVisibility('chatgpt-plan', 'gpt-6.3-astra', false);
            await assert.rejects(
                () => rt.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/gpt-6.3-astra', signal: new AbortController().signal }),
                err => err?.code === 'PROVIDER_MODEL_UNAVAILABLE' && /隐藏/.test(err.message)
            );
            rt.management.setModelVisibility('chatgpt-plan', 'gpt-6.3-astra', true);

            // Unknown model error is actionable Chinese (not raw English "absent from the extension catalog").
            await assert.rejects(
                () => rt.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/no-such-model', signal: new AbortController().signal }),
                err => err?.code === 'PROVIDER_MODEL_UNAVAILABLE' && /不在当前可用目录中/.test(err.message)
            );

            // refreshModels via admin invalidates upper catalogSelection (catalogRevision bumps, security revision stays intact).
            const revBefore = rt.management.status().revision;
            const catRevBefore = rt.management.status().catalogRevision;
            const job = admin.start('chatgpt-plan', { action: 'refreshModels' });
            for (let i = 0; i < 40; i++) {
                const op = admin.list().providers[0].operation;
                if (op && op.serial === job.serial && !op.pending) {
                    assert.equal(op.ok, true);
                    break;
                }
                await new Promise(r => setTimeout(r, 10));
            }
            assert.ok(refreshCalls >= 1);
            assert.ok(rt.management.status().catalogRevision > catRevBefore);
            assert.equal(rt.management.status().revision, revBefore);

            // Disabled provider yields friendly Chinese message + exact code.
            await rt.management.disable('chatgpt-plan');
            await assert.rejects(
                () => rt.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/gpt-6.3-astra', signal: new AbortController().signal }),
                err => err?.code === 'PROVIDER_NOT_REGISTERED' && /未启用或未注册/.test(err.message)
            );

            admin.close();
            await rt.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

test('20. Codex VMP-check regressions: single-flight 401 refresh, persistent 401 lockout, delta/completed reconciliation, stream stats, isolated typo, 8-way catalog, 403 clear, late listModels, state rollback & cross-store lock', async () => {
    const dir = makeTempDir('vmp-codex20-');
    try {
        // (a) 12-way concurrent 401 on same old token triggers only 1 refresh; persistent 401 locks into reauth-required.
        const storeDir = path.join(dir, 'store-a');
        const storeA = createPlanStore({ directory: storeDir });
        await storeA.transaction(s => {
            const profile = {
                id: '22222222-2222-4222-8222-222222222222',
                clientId: 'mock-client',
                subject: 'sub-20',
                email: null,
                planWelcomeAcknowledged: true
            };
            s.activeId = profile.id;
            s.profiles = [{
                ...profile,
                session: {
                    ...profile,
                    accessToken: 'old-tok',
                    refreshToken: 'ref-20',
                    idToken: 'id-20',
                    activationId: '33333333-3333-4333-8333-333333333333',
                    scopes: ['chatgpt.tokens.use.direct', 'resource.invoke'],
                    savedAt: Date.now(),
                    expiresAt: Date.now() + 3600_000,
                    earliestRefreshAt: null
                }
            }];
        });
        let refreshes = 0;
        let denyAlways = false;
        const accounts = createPlanAccounts({
            store: storeA,
            oauthImpl: {
                planAllowed: s => Array.isArray(s?.scopes) && s.scopes.includes('chatgpt.tokens.use.direct'),
                async refreshSession(s) {
                    refreshes++;
                    await new Promise(r => setTimeout(r, 15));
                    return { ...s, accessToken: `fresh-${refreshes}` };
                },
                signIn: async () => { throw new Error('unused'); },
                revokeSession: async () => true
            },
            async getCatalogImpl(tok) {
                if (denyAlways || tok === 'old-tok') {
                    throw Object.assign(new Error('PLAN_REAUTH_REQUIRED'), { code: 'PLAN_REAUTH_REQUIRED' });
                }
                return { models: [{ slug: 'probe', visibility: 'list' }] };
            },
            async *streamTextImpl() { yield { type: 'completed', text: 'ok' }; }
        });
        await accounts.initialize();
        const conn = accounts.connection();
        const cats = await Promise.all(Array.from({ length: 12 }, () => conn.getCatalog(new AbortController().signal)));
        assert.equal(cats.length, 12);
        assert.equal(refreshes, 1);

        // Persistent 401 after refresh sets reauth-required & ready=false (stops polling loop).
        denyAlways = true;
        await assert.rejects(() => conn.getCatalog(new AbortController().signal), err => err?.code === 'PLAN_REAUTH_REQUIRED');
        assert.equal(accounts.status().ready, false);
        assert.equal(accounts.status().phase, 'reauth-required');
        await accounts.close();

        // Cross-instance store lock: late transaction cannot overwrite newer disconnect.
        const one = createPlanStore({ directory: storeDir });
        const two = createPlanStore({ directory: storeDir });
        let releaseGate;
        const gate = new Promise(r => { releaseGate = r; });
        const first = one.transaction(async s => {
            await gate;
            s.profiles[0].planWelcomeAcknowledged = false;
        });
        await new Promise(r => setTimeout(r, 20));
        const second = two.transaction(s => {
            s.activeId = null;
            s.profiles[0].session = null;
        });
        releaseGate();
        await Promise.all([first, second]);
        assert.equal(await two.transaction(s => s.activeId), null);
        await one.close();
        await two.close();

        // (b) planProtocol delta vs completed reconciliation (prefix补齐 & mismatch rejection).
        {
            const c1 = createTextCollector();
            c1.push({ type: 'response.output_text.delta', delta: 'a' });
            c1.push({
                type: 'response.completed',
                response: {
                    id: 'r1', status: 'completed',
                    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'abc' }] }]
                }
            });
            assert.equal(c1.finish().text, 'abc');

            const c2 = createTextCollector();
            c2.push({ type: 'response.output_text.delta', delta: 'xyz' });
            assert.throws(() => c2.push({
                type: 'response.completed',
                response: {
                    id: 'r2', status: 'completed',
                    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'abc' }] }]
                }
            }), err => err?.code === 'PLAN_TEXT_MISMATCH');
        }

        // (c) 403 clears stale catalog & late slow listModels does not overwrite manual refresh.
        {
            let forbid = false;
            const p1 = createPlanProvider({
                ProviderError,
                catalogTtlMs: 1,
                connection: {
                    signal: new AbortController().signal,
                    isReady: () => true,
                    async getCatalog() {
                        if (forbid) throw Object.assign(new Error('PLAN_ACCESS_DENIED'), { code: 'PLAN_ACCESS_DENIED' });
                        return { models: [{ slug: 'probe', visibility: 'list' }] };
                    },
                    async *openText() { yield { type: 'completed', text: 'ok' }; }
                }
            });
            await p1.adapter.listModels({ signal: new AbortController().signal });
            assert.equal(p1.owner.catalogView().available, true);
            await new Promise(r => setTimeout(r, 10));
            forbid = true;
            await assert.rejects(() => p1.adapter.listModels({ signal: new AbortController().signal }), err => err?.code === 'PROVIDER_ACCESS_DENIED');
            assert.equal(p1.owner.catalogView().available, false);
            p1.owner.close();

            const pending = Promise.withResolvers();
            let count = 0;
            const p2 = createPlanProvider({
                ProviderError,
                connection: {
                    signal: new AbortController().signal,
                    isReady: () => true,
                    async getCatalog() {
                        return ++count === 1 ? pending.promise : { models: [{ slug: 'fresh', visibility: 'list' }] };
                    },
                    async *openText() { yield { type: 'completed', text: 'ok' }; }
                }
            });
            const slow = p2.adapter.listModels({ signal: new AbortController().signal });
            await p2.adapter.listModels({ force: true, signal: new AbortController().signal });
            pending.resolve({ models: [{ slug: 'old', visibility: 'list' }] });
            await slow;
            assert.equal(p2.owner.catalogView().models[0]?.id, 'fresh');
            p2.owner.close();
        }

        // (d) Isolated typo does not break healthy binding, 8-way concurrent extendCatalog all succeed,
        //     stream error records failed (not succeeded), state write failure rolls back, providers=null safe.
        {
            const stateFile = path.join(dir, 'state.json');
            fs.writeFileSync(stateFile, JSON.stringify({ providers: null }), 'utf8');
            let brokenStream = false;
            const descriptor = Object.freeze({
                version: 1, providerId: 'chatgpt-plan', serviceName: 'VMPChatGPT',
                displayName: 'VMP ChatGPT 订阅', toolMode: 'text-only'
            });
            const plan = createPlanProvider({
                ProviderError,
                connection: {
                    signal: new AbortController().signal,
                    isReady: () => true,
                    async getCatalog() {
                        await new Promise(r => setTimeout(r, 15));
                        return { models: [{ slug: 'probe', visibility: 'list', supported_reasoning_levels: ['high'] }] };
                    },
                    async *openText() {
                        yield { type: 'delta', text: 'partial' };
                        if (brokenStream) {
                            throw Object.assign(new Error('PLAN_SERVICE_UNAVAILABLE'), { code: 'PLAN_SERVICE_UNAVAILABLE' });
                        }
                        yield { type: 'completed', text: 'partial' };
                    }
                }
            });
            const instance = Object.freeze({
                descriptor,
                modelProvider: plan.adapter,
                management: Object.freeze({
                    status: () => ({ phase: 'connected', ready: true, signedIn: true, planEnabled: true, accounts: [], omitSampling: true }),
                    models: () => plan.owner.catalogView(),
                    refreshModels: async () => { await plan.adapter.listModels({ force: true, signal: new AbortController().signal }); return plan.owner.catalogView(); }
                }),
                detach: async () => plan.owner.close()
            });
            const pm = new EventEmitter();
            pm.serviceModules = new Map([['VMPChatGPT', {
                manifest: {
                    name: 'VMPChatGPT', version: '0.5.6', pluginType: 'service',
                    communication: { protocol: 'direct' }, vmpProvider: { version: 1, providerId: 'chatgpt-plan' }
                },
                module: Object.freeze({ descriptor, attachVmp: async () => instance })
            }]]);
            pm.getServiceModule = name => pm.serviceModules.get(name)?.module ?? null;

            const rt = createVmpRuntime({ pluginManager: pm, stateFile });
            assert.equal(Array.isArray(rt.management.list()), true);
            await rt.management.enable('chatgpt-plan');

            // 8-way concurrent extendCatalog must ALL receive the extension model.
            const cats = await Promise.all(Array.from({ length: 8 }, () =>
                rt.host.extendCatalog({ object: 'list', data: [] }, {}, new AbortController().signal)
            ));
            assert.deepEqual(cats.map(c => c.data.length), [1, 1, 1, 1, 1, 1, 1, 1]);

            // Valid binding survives independent typo on another request.
            const bound = await rt.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/probe', signal: new AbortController().signal });
            const r1 = await bound.transport(null, { body: JSON.stringify({ model: 'vmp/chatgpt-plan/probe', stream: false, messages: [{ role: 'user', content: 'hi' }] }), signal: new AbortController().signal });
            await r1.json();
            await assert.rejects(() => rt.host.bindExtension({ req: {}, model: 'vmp/chatgpt-plan/nope', signal: new AbortController().signal }), err => err?.code === 'PROVIDER_MODEL_UNAVAILABLE');
            const r2 = await bound.transport(null, { body: JSON.stringify({ model: 'vmp/chatgpt-plan/probe', stream: false, messages: [{ role: 'user', content: 'hi2' }] }), signal: new AbortController().signal });
            await r2.json();

            // Broken stream must increment failed (not succeeded).
            brokenStream = true;
            const beforeStats = rt.management.getStats('chatgpt-plan');
            const streamRes = await bound.transport(null, { body: JSON.stringify({ model: 'vmp/chatgpt-plan/probe', stream: true, messages: [{ role: 'user', content: 'hi3' }] }), signal: new AbortController().signal });
            await assert.rejects(() => streamRes.text());
            await new Promise(r => setTimeout(r, 15));
            const afterStats = rt.management.getStats('chatgpt-plan');
            assert.equal(afterStats.succeeded - beforeStats.succeeded, 0);
            assert.equal(afterStats.failed - beforeStats.failed, 1);
            bound.release();

            // Simulated rename failure throws VMP_STATE_WRITE_FAILED, rolls back in-memory, leaves 0 .tmp files.
            const origRename = fs.renameSync;
            fs.renameSync = (src, dst) => {
                if (dst === stateFile) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
                return origRename(src, dst);
            };
            try {
                assert.throws(() => rt.management.setShowReasoningSummary('chatgpt-plan', false), err => err?.code === 'VMP_STATE_WRITE_FAILED');
                assert.equal(rt.management.getShowReasoningSummary('chatgpt-plan'), true);
                assert.equal(fs.readdirSync(dir).filter(f => f.endsWith('.tmp')).length, 0);
            } finally {
                fs.renameSync = origRename;
            }
            await rt.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
