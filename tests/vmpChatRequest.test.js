'use strict';
// A chat request for a vmp/ model through the real handler, the real VMP runtime and the real ChatGPT provider;
// only the network connection is replaced.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ChatCompletionHandler = require('../modules/chatCompletionHandler');
const { createVmpRuntime } = require('../Plugin/VMP/lib/runtime');
const { createPlanProvider } = require('../Plugin/VMPChatGPT/lib/planProvider');

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const descriptor = Object.freeze({
    version: 1, providerId: 'chatgpt-plan', serviceName: 'VMPChatGPT', displayName: 'ChatGPT', toolMode: 'text-only'
});

function chatService(sent) {
    return Object.freeze({
        descriptor,
        async attachVmp({ ProviderError, omitSampling = true }) {
            const plan = createPlanProvider({
                ProviderError, omitSampling,
                connection: {
                    signal: new AbortController().signal,
                    isReady: () => true,
                    getCatalog: async () => ({ models: [
                        { slug: 'gpt-test', visibility: 'list', input_modalities: ['text', 'image'] }
                    ] }),
                    async *openText(request) {
                        sent.push(request.input);
                        yield { type: 'delta', text: '收到' };
                        yield { type: 'completed', text: '收到', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
                    }
                }
            });
            return Object.freeze({
                descriptor,
                get modelProvider() { return plan.adapter; },
                management: Object.freeze({
                    status: () => Object.freeze({ phase: 'connected', ready: true, signedIn: true, planEnabled: true, omitSampling, accounts: [] }),
                    models: () => plan.owner.catalogView(),
                    refreshModels: async () => plan.owner.catalogView(),
                    testInference: async () => ({})
                }),
                detach: async () => plan.owner.close()
            });
        }
    });
}

test('vmp/ chat requests reach the provider, with text and with an image', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vmp-chat-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sent = [];
    const services = Object.assign(new EventEmitter(), {
        serviceModules: new Map([['VMPChatGPT', {
            manifest: {
                name: 'VMPChatGPT', version: '0.1.0', pluginType: 'service',
                communication: { protocol: 'direct' }, vmpProvider: { version: 1, providerId: 'chatgpt-plan' }
            },
            module: chatService(sent)
        }]]),
        getServiceModule(name) { return this.serviceModules.get(name)?.module ?? null; }
    });
    const runtime = createVmpRuntime({ pluginManager: services, stateFile: path.join(dir, 'state.json') });
    await runtime.management.enable('chatgpt-plan');
    await runtime.host.extendCatalog({ object: 'list', data: [] }, {}, new AbortController().signal);

    const handler = new ChatCompletionHandler({
        apiUrl: 'http://127.0.0.1:1', apiKey: 'unused', activeRequests: new Map(),
        resolveVmpModelExtension: () => runtime.host,
        modelRedirectHandler: { isEnabled: () => false, redirectModelForBackend: model => model },
        pluginManager: {
            messagePreprocessors: new Map(), plugins: new Map(), preprocessorOrder: [],
            getAllPlaceholderValues: () => new Map(), getIndividualPluginDescriptions: () => new Map(),
            getResolvedPluginConfigValue: () => undefined, getPlugin: () => null
        },
        writeDebugLog: async () => {}, writeChatLog: () => {},
        apiRetries: 0, apiRetryDelay: 1, apiConnectionTimeoutMs: 1000
    });
    const ask = async (content, extra = {}) => {
        const chunks = [], headers = new Map();
        const res = Object.assign(new EventEmitter(), {
            headersSent: false, writableEnded: false, destroyed: false, statusCode: 200,
            status(code) { this.statusCode = code; return this; },
            setHeader(key, value) { headers.set(key, value); }, getHeader: key => headers.get(key),
            getHeaders: () => Object.fromEntries(headers), flushHeaders() { this.headersSent = true; },
            write(chunk) { chunks.push(String(chunk)); return true; },
            end(chunk) { if (chunk) chunks.push(String(chunk)); this.writableEnded = true; this.emit('finish'); },
            send(value) { this.end(value); return this; }, json(value) { this.end(JSON.stringify(value)); return this; }
        });
        const body = {
            requestId: `vmp-${sent.length}`, model: 'vmp/chatgpt-plan/gpt-test', stream: true,
            messages: [{ role: 'user', content }], ...extra
        };
        await handler.handle(Object.assign(new EventEmitter(), { ip: '127.0.0.1', headers: {}, body }), res);
        return chunks.join('');
    };

    assert.match(await ask('你好'), /收到/);
    assert.match(await ask([{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: PNG } }]), /收到/);
    assert.deepEqual(sent.map(input => input.at(-1).content), [
        '你好',
        [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: PNG, detail: 'auto' }]
    ]);

    // tool_choice: "none" means no tools this time; a text-only model answers it as a plain request.
    assert.match(await ask('起个标题', { tool_choice: 'none' }), /收到/);
    assert.equal(sent.at(-1).at(-1).content, '起个标题');
    // Real native tool declarations are still refused.
    const before = sent.length;
    assert.doesNotMatch(await ask('查天气', { tools: [{ type: 'function', function: { name: 'w', parameters: { type: 'object' } } }] }), /收到/);
    assert.equal(sent.length, before);
});
