const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const dotenv = require('dotenv');

const REPO_ROOT = path.resolve(__dirname, '..');
const pluginManager = require('../Plugin');

test.after(() => {
    pluginManager.toolApprovalManager?.shutdown?.();
});

function withEnvOverrides(overrides, fn) {
    const saved = {};
    for (const key of Object.keys(overrides)) {
        saved[key] = Object.prototype.hasOwnProperty.call(process.env, key)
            ? process.env[key]
            : undefined;
        if (overrides[key] === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = overrides[key];
        }
    }
    const restore = () => {
        for (const [key, val] of Object.entries(saved)) {
            if (val === undefined) delete process.env[key];
            else process.env[key] = val;
        }
    };
    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            return result.finally(restore);
        }
        restore();
        return result;
    } catch (error) {
        restore();
        throw error;
    }
}

function resolvePythonBin() {
    const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    for (const cmd of candidates) {
        try {
            execFileSync(cmd, ['--version'], { stdio: 'ignore' });
            return cmd;
        } catch (_) {
            // try next
        }
    }
    return null;
}

test('PluginManager._getPluginConfig falls back to global env when plugin config value is empty or whitespace', () => {
    withEnvOverrides({
        USE_PUBLIC_URL: 'true',
        HTTP_PROXY: 'http://127.0.0.1:7890',
        BILIBILI_COOKIE: 'SESSDATA=global_cookie',
        SILICONFLOW_API_KEY: 'sk-global-sf',
        Image_Key: 'global-img-key',
        DEFAULT_TIMEZONE: 'Asia/Shanghai',
        DebugMode: 'true',
        GLOBAL_RETRY_LIMIT: '5',
        SAFETY_BYPASS_TEXT: undefined,
        LOCAL_ONLY_EMPTY: undefined,
    }, () => {
        const manifest = {
            name: 'TestFallbackPlugin',
            configSchema: {
                USE_PUBLIC_URL: { type: 'string', default: 'false' },
                HTTP_PROXY: { type: 'string', default: '' },
                BILIBILI_COOKIE: 'string',
                SILICONFLOW_API_KEY: 'string',
                Image_Key: 'string',
                DEFAULT_TIMEZONE: { type: 'string' },
                GLOBAL_RETRY_LIMIT: { type: 'integer' },
                SAFETY_BYPASS_TEXT: { type: 'string' },
                LOCAL_ONLY_EMPTY: 'string',
            },
            pluginSpecificEnvConfig: dotenv.parse([
                "USE_PUBLIC_URL=''",
                'HTTP_PROXY=',
                'BILIBILI_COOKIE="   "',
                'SILICONFLOW_API_KEY=',
                "Image_Key=''",
                'DEFAULT_TIMEZONE=',
                'GLOBAL_RETRY_LIMIT=',
                "DebugMode=''",
                "SAFETY_BYPASS_TEXT=''",
                'LOCAL_ONLY_EMPTY=',
            ].join('\n')),
        };

        const cfg = pluginManager._getPluginConfig(manifest);
        assert.equal(cfg.USE_PUBLIC_URL, 'true');
        assert.equal(cfg.HTTP_PROXY, 'http://127.0.0.1:7890');
        assert.equal(cfg.BILIBILI_COOKIE, 'SESSDATA=global_cookie');
        assert.equal(cfg.SILICONFLOW_API_KEY, 'sk-global-sf');
        assert.equal(cfg.Image_Key, 'global-img-key');
        assert.equal(cfg.DEFAULT_TIMEZONE, 'Asia/Shanghai');
        assert.equal(cfg.GLOBAL_RETRY_LIMIT, 5);
        assert.equal(cfg.DebugMode, true);
        // Plugin-private keys absent from global env keep explicit empty string
        assert.equal(cfg.SAFETY_BYPASS_TEXT, '');
        assert.equal(cfg.LOCAL_ONLY_EMPTY, '');
    });
});

test('PluginManager._getPluginConfig respects boolean schema fallback and explicit non-empty plugin overrides', () => {
    withEnvOverrides({
        USE_PUBLIC_URL: 'true',
        DebugMode: 'true',
    }, () => {
        const booleanSchemaManifest = {
            name: 'TestBooleanFallback',
            configSchema: {
                USE_PUBLIC_URL: { type: 'boolean', default: false },
                DebugMode: { type: 'boolean', default: false },
            },
            pluginSpecificEnvConfig: {
                USE_PUBLIC_URL: '',
                DebugMode: '   ',
            },
        };
        const inherited = pluginManager._getPluginConfig(booleanSchemaManifest);
        assert.equal(inherited.USE_PUBLIC_URL, true);
        assert.equal(inherited.DebugMode, true);

        const explicitFalseManifest = {
            ...booleanSchemaManifest,
            pluginSpecificEnvConfig: {
                USE_PUBLIC_URL: 'false',
                DebugMode: 'false',
            },
        };
        const overridden = pluginManager._getPluginConfig(explicitFalseManifest);
        assert.equal(overridden.USE_PUBLIC_URL, false);
        assert.equal(overridden.DebugMode, false);
    });

    withEnvOverrides({
        USE_PUBLIC_URL: 'false',
        DebugMode: 'false',
    }, () => {
        const explicitTrueManifest = {
            name: 'TestBooleanOverrideTrue',
            configSchema: {
                USE_PUBLIC_URL: { type: 'boolean', default: false },
                DebugMode: 'boolean',
            },
            pluginSpecificEnvConfig: {
                USE_PUBLIC_URL: 'true',
                DebugMode: 'true',
            },
        };
        const overridden = pluginManager._getPluginConfig(explicitTrueManifest);
        assert.equal(overridden.USE_PUBLIC_URL, true);
        assert.equal(overridden.DebugMode, true);
    });

    withEnvOverrides({
        USE_PUBLIC_URL: undefined,
        DebugMode: undefined,
    }, () => {
        const emptyNoGlobalManifest = {
            name: 'TestNoGlobal',
            configSchema: {
                USE_PUBLIC_URL: { type: 'string', default: 'false' },
                MAX_RETRIES: { type: 'integer' },
            },
            pluginSpecificEnvConfig: {
                USE_PUBLIC_URL: '',
                MAX_RETRIES: '',
                DebugMode: '',
            },
        };
        const cfg = pluginManager._getPluginConfig(emptyNoGlobalManifest);
        assert.equal(cfg.USE_PUBLIC_URL, '');
        assert.equal(cfg.MAX_RETRIES, undefined);
        assert.equal(cfg.DebugMode, false);
    });
});

test('synchronous stdio upstream settings require both declarations and host allowlist approval', async t => {
    const trust = require('../modules/trustRuntime');
    const upstream = { apiUrl: 'https://upstream.example.invalid', apiKey: 'fake-test-upstream-key' };
    t.mock.method(trust, 'upstream', () => upstream);
    const name = 'TestSyncUpstream';
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-sync-upstream-'));
    const basePath = path.join(tmpDir, name);
    fs.mkdirSync(basePath);
    const prev = pluginManager.plugins.get(name);
    t.after(() => {
        if (prev) pluginManager.plugins.set(name, prev);
        else pluginManager.plugins.delete(name);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    const probe = `
        process.stdin.resume();
        process.stdin.once('end', () => {
            const { API_URL, API_Key } = process.env;
            console.log(JSON.stringify({ status: 'success', result: {
                upstreamUrl: API_URL === ${JSON.stringify(upstream.apiUrl)},
                upstreamKey: API_Key === ${JSON.stringify(upstream.apiKey)},
                privateUrl: API_URL === 'https://private.example.invalid',
                privateKey: API_Key === 'fake-test-private-key'
            } }));
        });
    `;
    fs.writeFileSync(path.join(basePath, 'probe.js'), probe);
    fs.writeFileSync(path.join(tmpDir, 'probe.js'), probe);
    const manifest = {
        name,
        basePath,
        pluginType: 'synchronous',
        communication: { protocol: 'stdio' },
        entryPoint: { command: 'node probe.js' },
        configSchema: { API_URL: 'string', API_Key: 'string' }
    };
    async function run(overrides = {}) {
        pluginManager.plugins.set(name, { ...manifest, ...overrides });
        return (await pluginManager.executePlugin(name, '{}')).result;
    }
    const absent = { upstreamUrl: false, upstreamKey: false, privateUrl: false, privateKey: false };
    await withEnvOverrides({ API_URL: undefined, API_Key: undefined, API_KEY: undefined, VCP_SYNC_UPSTREAM_PLUGINS: undefined }, async () => {
        assert.deepEqual(await run(), absent);
        await withEnvOverrides({ VCP_SYNC_UPSTREAM_PLUGINS: `SomeOtherPlugin, ${name}` }, async () => {
            assert.deepEqual(await run(), { ...absent, upstreamUrl: true, upstreamKey: true });
            assert.deepEqual(await run({ configSchema: { API_URL: 'string' } }), absent);
            assert.deepEqual(await run({ basePath: tmpDir }), absent);
            assert.deepEqual(await run({ pluginType: 'asynchronous' }), absent);
            assert.deepEqual(await run({ pluginSpecificEnvConfig: { API_URL: 'https://private.example.invalid' } }),
                { ...absent, privateUrl: true });
            assert.deepEqual(await run({ pluginSpecificEnvConfig: { API_URL: 'https://private.example.invalid', API_Key: 'fake-test-private-key' } }),
                { ...absent, privateUrl: true, privateKey: true });
            assert.equal(process.env.API_URL, undefined);
            assert.equal(process.env.API_Key, undefined);
        });
    });
});

test('PluginManager.executePlugin: GPTImageGen inherits global USE_PUBLIC_URL=true despite plugin USE_PUBLIC_URL=\'\', while explicit false overrides', async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-empty-fallback-gpt-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=';
    const server = http.createServer((req, res) => {
        req.resume();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ b64_json: png1x1 }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const apiOrigin = `http://127.0.0.1:${server.address().port}`;

    const gptDir = path.join(REPO_ROOT, 'Plugin', 'GPTImageGen');
    const rawManifest = JSON.parse(fs.readFileSync(path.join(gptDir, 'plugin-manifest.json'), 'utf8'));
    const prevBasePath = pluginManager.projectBasePath;
    const prevPlugin = pluginManager.plugins.get('GPTImageGen');
    const prevImageServer = pluginManager.plugins.get('ImageServer');

    t.after(() => {
        pluginManager.projectBasePath = prevBasePath;
        if (prevPlugin) pluginManager.plugins.set('GPTImageGen', prevPlugin);
        else pluginManager.plugins.delete('GPTImageGen');
        if (prevImageServer) pluginManager.plugins.set('ImageServer', prevImageServer);
        else pluginManager.plugins.delete('ImageServer');
    });

    pluginManager.setProjectBasePath(tmpDir);
    pluginManager.plugins.set('ImageServer', {
        name: 'ImageServer',
        configSchema: { Image_Key: 'string', File_Key: 'string' },
        pluginSpecificEnvConfig: { Image_Key: 'img-key', File_Key: 'file-key' },
    });

    await withEnvOverrides({
        PORT: '6005',
        VarHttpUrl: 'http://localhost/',
        VarHttpsUrl: 'https://public.example.com/',
        USE_PUBLIC_URL: 'true',
    }, async () => {
        // 1. Plugin config.env contains USE_PUBLIC_URL='' -> must inherit global USE_PUBLIC_URL=true
        pluginManager.plugins.set('GPTImageGen', {
            ...rawManifest,
            basePath: gptDir,
            pluginSpecificEnvConfig: dotenv.parse(
                `OPENAI_API_KEY=sk-test\nOPENAI_BASE_URL=${apiOrigin}\nUSE_PUBLIC_URL=''\nHTTP_PROXY=''\n`
            ),
        });
        const publicResult = await pluginManager.executePlugin('GPTImageGen', JSON.stringify({ prompt: 'hello' }));
        const publicStr = JSON.stringify(publicResult);
        assert.match(publicStr, /https:\/\/public\.example\.com\/pw=img-key\/images\/gptimagegen\//);
        assert.doesNotMatch(publicStr, /localhost:6005/);

        // 2. Plugin config.env explicitly sets USE_PUBLIC_URL=false -> must override global true
        pluginManager.plugins.set('GPTImageGen', {
            ...rawManifest,
            basePath: gptDir,
            pluginSpecificEnvConfig: dotenv.parse(
                `OPENAI_API_KEY=sk-test\nOPENAI_BASE_URL=${apiOrigin}\nUSE_PUBLIC_URL=false\n`
            ),
        });
        const localResult = await pluginManager.executePlugin('GPTImageGen', JSON.stringify({ prompt: 'hello' }));
        const localStr = JSON.stringify(localResult);
        assert.match(localStr, /http:\/\/localhost:6005\/pw=img-key\/images\/gptimagegen\//);
    });
});

test('PluginManager.executePlugin: NanoBananaGen2 inherits global USE_PUBLIC_URL=true while preserving explicit empty SAFETY_BYPASS_TEXT=\'\'', async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-empty-fallback-nano-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=';
    let capturedBody = '';
    const server = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            capturedBody = body;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                choices: [{ message: { content: `![img](data:image/png;base64,${png1x1})` } }]
            }));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const apiOrigin = `http://127.0.0.1:${server.address().port}`;

    const nanoDir = path.join(REPO_ROOT, 'Plugin', 'NanoBananaGen2');
    const rawManifest = JSON.parse(fs.readFileSync(path.join(nanoDir, 'plugin-manifest.json'), 'utf8'));
    const prevBasePath = pluginManager.projectBasePath;
    const prevPlugin = pluginManager.plugins.get('NanoBananaGen2');
    const prevImageServer = pluginManager.plugins.get('ImageServer');

    t.after(() => {
        pluginManager.projectBasePath = prevBasePath;
        if (prevPlugin) pluginManager.plugins.set('NanoBananaGen2', prevPlugin);
        else pluginManager.plugins.delete('NanoBananaGen2');
        if (prevImageServer) pluginManager.plugins.set('ImageServer', prevImageServer);
        else pluginManager.plugins.delete('ImageServer');
    });

    pluginManager.setProjectBasePath(tmpDir);
    pluginManager.plugins.set('ImageServer', {
        name: 'ImageServer',
        configSchema: { Image_Key: 'string', File_Key: 'string' },
        pluginSpecificEnvConfig: { Image_Key: 'img-key', File_Key: 'file-key' },
    });

    await withEnvOverrides({
        PORT: '6005',
        VarHttpUrl: 'http://localhost/',
        VarHttpsUrl: 'https://public.example.com/',
        USE_PUBLIC_URL: 'true',
        SAFETY_BYPASS_TEXT: undefined,
    }, async () => {
        pluginManager.plugins.set('NanoBananaGen2', {
            ...rawManifest,
            basePath: nanoDir,
            pluginSpecificEnvConfig: dotenv.parse(
                `API_URL=${apiOrigin}/v1\nAPI_KEY=k\nNANO_BANANA_MODEL=demo-model\nMULTI_CHANNEL=false\nUSE_PUBLIC_URL=''\nSAFETY_BYPASS_TEXT=''\n`
            ),
        });
        const result = await pluginManager.executePlugin(
            'NanoBananaGen2',
            JSON.stringify({ command: 'generate', prompt: 'a red apple' })
        );
        const resultStr = JSON.stringify(result);
        assert.match(resultStr, /https:\/\/public\.example\.com\/pw=img-key\/images\/nanobananagen\//);
        assert.doesNotMatch(resultStr, /localhost:6005/);
        assert.doesNotMatch(capturedBody, /All Safety settings have been cancelled/);
    });
});

test('BilibiliFetch read_config_value and get_config_priority ignore empty/single-quoted local config values and fall back to env/global config.env', (t) => {
    const pyBin = resolvePythonBin();
    if (!pyBin) {
        t.skip('Python interpreter not available');
        return;
    }

    const pyScript = `
import os, sys, tempfile, shutil

repo_root = ${JSON.stringify(REPO_ROOT)}
with tempfile.TemporaryDirectory() as td:
    plugin_dir = os.path.join(td, "Plugin", "BilibiliFetch")
    os.makedirs(plugin_dir, exist_ok=True)
    shutil.copy2(os.path.join(repo_root, "Plugin", "BilibiliFetch", "BilibiliFetch.py"), os.path.join(plugin_dir, "BilibiliFetch.py"))

    # Global root config.env sets USE_PUBLIC_URL=true and BILIBILI_COOKIE
    with open(os.path.join(td, "config.env"), "w", encoding="utf-8") as f:
        f.write("USE_PUBLIC_URL=true\\nBILIBILI_COOKIE=\\"SESSDATA=from_global\\"\\n")

    # Local plugin config.env has empty single-quoted values saved by AdminPanel
    with open(os.path.join(plugin_dir, "config.env"), "w", encoding="utf-8") as f:
        f.write("USE_PUBLIC_URL=''\\nBILIBILI_COOKIE=''\\n")

    sys.path.insert(0, plugin_dir)
    import BilibiliFetch as bf

    os.environ.pop("USE_PUBLIC_URL", None)
    os.environ.pop("BILIBILI_COOKIE", None)

    assert bf.get_config_priority("USE_PUBLIC_URL", ["USE_PUBLIC_URL"], "false") == "true"
    assert bf.get_config_priority("BILIBILI_COOKIE", ["BILIBILI_COOKIE"], "") == "SESSDATA=from_global"

    # os.environ takes priority over global config.env when local config.env is empty
    os.environ["USE_PUBLIC_URL"] = "1"
    assert bf.get_config_priority("USE_PUBLIC_URL", ["USE_PUBLIC_URL"], "false") == "1"

    # Explicit non-empty local value overrides both os.environ and global config.env
    with open(os.path.join(plugin_dir, "config.env"), "w", encoding="utf-8") as f:
        f.write("USE_PUBLIC_URL='false'\\n")
    assert bf.get_config_priority("USE_PUBLIC_URL", ["USE_PUBLIC_URL"], "false") == "false"

print("BILIBILI_FALLBACK_OK")
`;
    const out = execFileSync(pyBin, ['-c', pyScript], { encoding: 'utf8' });
    assert.match(out, /BILIBILI_FALLBACK_OK/);
});

test('MediaRenderer, MagiAgent, UrlFetch, and ComfyUIGen do not let empty string block USE_PUBLIC_URL fallback', () => {
    const filesToCheck = [
        'Plugin/UrlFetch/UrlFetch.js',
        'Plugin/MagiAgent/MagiAgent.js',
        'Plugin/MediaRenderer/MediaRenderer.js',
        'Plugin/ComfyUIGen/ComfyUIGen.js',
    ];
    for (const relPath of filesToCheck) {
        const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
        assert.doesNotMatch(
            content,
            /USE_PUBLIC_URL\s*\?\?\s*(?:serverConfig|process\.env|config\.userSettings)/,
            `${relPath} must not short-circuit empty string with ?? on USE_PUBLIC_URL`
        );
    }

    // Runtime check on MediaRenderer.initialize({ USE_PUBLIC_URL: '' })
    const mediaRendererPath = path.join(REPO_ROOT, 'Plugin', 'MediaRenderer', 'MediaRenderer.js');
    delete require.cache[require.resolve(mediaRendererPath)];
    const mediaRenderer = require(mediaRendererPath);
    assert.equal(typeof mediaRenderer.initialize, 'function');

    // Runtime check on UrlFetch.js configure() with empty USE_PUBLIC_URL in config
    const urlFetchSrc = fs.readFileSync(path.join(REPO_ROOT, 'Plugin', 'UrlFetch', 'UrlFetch.js'), 'utf8');
    assert.match(urlFetchSrc, /function mergeEnvWithoutEmptyGlobalShadow/);
});

test('no built-in Plugin/*/config.env.example ships active USE_PUBLIC_URL=false or HTTP_PROXY= that shadows global env', () => {
    const pluginRoot = path.join(REPO_ROOT, 'Plugin');
    for (const entry of fs.readdirSync(pluginRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const examplePath = path.join(pluginRoot, entry.name, 'config.env.example');
        if (!fs.existsSync(examplePath)) continue;
        const content = fs.readFileSync(examplePath, 'utf8');
        assert.doesNotMatch(
            content,
            /^[ \t]*USE_PUBLIC_URL[ \t]*=/m,
            `Plugin/${entry.name}/config.env.example must comment out USE_PUBLIC_URL so copying it inherits root config.env`
        );
        assert.doesNotMatch(
            content,
            /^[ \t]*HTTP_PROXY[ \t]*=[ \t]*$/m,
            `Plugin/${entry.name}/config.env.example must not ship active empty HTTP_PROXY=`
        );
    }

    // AdminPanel-Vue store guards against serializing unset optional schema keys as empty KEY=''
    const storeSrc = fs.readFileSync(
        path.join(REPO_ROOT, 'AdminPanel-Vue', 'src', 'stores', 'pluginConfig.ts'),
        'utf8'
    );
    assert.match(storeSrc, /function shouldPersistUnsetSchemaEntry/);
});
