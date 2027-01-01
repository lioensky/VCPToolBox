const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

const TARGET_PLUGINS = [
    { name: 'UrlFetch', files: ['UrlFetch.js'], manifest: 'plugin-manifest.json' },
    { name: 'DailyNote', files: ['dailynote.js'], manifest: 'plugin-manifest.json' },
    { name: 'DMXDoubaoGen', files: ['DoubaoGen.js'], manifest: 'plugin-manifest.json' },
    { name: 'DoubaoGen', files: ['DoubaoGen.js'], manifest: 'plugin-manifest.json' },
    { name: 'FluxGen', files: ['FluxGen.mjs'], manifest: 'plugin-manifest.json' },
    { name: 'GeminiImageGen', files: ['GeminiImageGen.js', 'GeminiImageGen.mjs'], manifest: 'plugin-manifest.json' },
    { name: 'MagiAgent', files: ['MagiAgent.js'], manifest: 'plugin-manifest.json' },
    { name: 'MediaRenderer', files: ['MediaRenderer.js'], manifest: 'plugin-manifest.json' },
    { name: 'QwenImageGen', files: ['QwenImageGen.js'], manifest: 'plugin-manifest.json' },
    { name: 'TarotDivination', files: ['tarot_divination.js'], manifest: 'plugin-manifest.json' },
    { name: 'ToolCallRecordQuery', files: ['toolCallRecordReportFormatter.js'], manifest: 'plugin-manifest.json' },
    { name: 'VCPForum', files: ['VCPForum.js'], manifest: 'plugin-manifest.json' },
    { name: 'ComfyUIGen', files: ['ComfyUIGen.js'], manifest: 'plugin-manifest.json.block' },
    { name: 'FileListGenerator', files: ['file-list-generator.js'], manifest: 'plugin-manifest.json.block' },
    { name: 'ZImageGen2', files: ['ZImageGen.mjs'], manifest: 'plugin-manifest.json.block' },
    { name: 'AgnesGen', files: ['AgnesGen.mjs'], manifest: 'plugin-manifest.json' },
    { name: 'AgnesVideoGen', files: ['AgnesVideoGen.mjs'], manifest: 'plugin-manifest.json' },
    { name: 'ZImageTurboGen', files: ['ZImageTurboGen.mjs'], manifest: 'plugin-manifest.json' },
    { name: 'GPTImageGen', files: ['GPTImageGen.js'], manifest: 'plugin-manifest.json' },
    { name: 'NanoBananaGen2', files: ['NanoBananaGen.mjs'], manifest: 'plugin-manifest.json' },
];

function resolveManifestPath(pluginDir, preferred) {
    for (const candidate of [preferred, 'plugin-manifest.json', 'plugin-manifest.json.block']) {
        if (!candidate) continue;
        const full = path.join(pluginDir, candidate);
        if (fs.existsSync(full)) return full;
    }
    throw new Error(`No plugin manifest found in ${pluginDir}`);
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

function runStdioPlugin(scriptPath, args, env) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath], { env: { ...process.env, ...env } });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', code => {
            if (code !== 0) return reject(new Error(stderr || stdout || `Exited with ${code}`));
            try { resolve(JSON.parse(stdout)); } catch (err) { reject(err); }
        });
        child.stdin.end(JSON.stringify(args));
    });
}

test('all 20 built-in public-URL plugins declare USE_PUBLIC_URL in manifest and normalize base URLs without raw :PORT/pw= or VAR_HTTPS_URL/pw=', () => {
    const hardcodedPortPwPattern = /:\$\{[^}]*(?:PORT|port)[^}]*\}\/pw=|:\{server_port\}\/pw=/;
    const rawHttpsSlashPattern = /\$\{\s*VAR_HTTPS_URL\s*\}\/(?:pw=|images\/|files\/)/;

    for (const plugin of TARGET_PLUGINS) {
        const pluginDir = path.join(REPO_ROOT, 'Plugin', plugin.name);
        const manifestPath = resolveManifestPath(pluginDir, plugin.manifest);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));

        assert.ok(
            manifest.configSchema && Object.prototype.hasOwnProperty.call(manifest.configSchema, 'USE_PUBLIC_URL'),
            `${plugin.name}/${path.basename(manifestPath)} must declare USE_PUBLIC_URL in configSchema`
        );

        for (const relFile of plugin.files) {
            const content = fs.readFileSync(path.join(pluginDir, relFile), 'utf8');
            assert.ok(
                content.includes('USE_PUBLIC_URL'),
                `${plugin.name}/${relFile} must read USE_PUBLIC_URL`
            );
            assert.ok(
                content.includes('VarHttpsUrl'),
                `${plugin.name}/${relFile} must support VarHttpsUrl`
            );
            assert.doesNotMatch(
                content,
                rawHttpsSlashPattern,
                `${plugin.name}/${relFile} must strip trailing slashes on VAR_HTTPS_URL before appending /pw=`
            );

            // Allow BilibiliFetch.py's else-branch fallback (`return f"{base_url}:{server_port}/pw=..."`)
            // which is explicitly guarded by `if use_public_url:`.
            if (plugin.name !== 'BilibiliFetch') {
                assert.doesNotMatch(
                    content,
                    hardcodedPortPwPattern,
                    `${plugin.name}/${relFile} still contains unconditional :PORT/pw= hardcoding`
                );
            }
        }
    }
});

test('root config.env.example declares USE_PUBLIC_URL=false by default', () => {
    const content = fs.readFileSync(path.join(REPO_ROOT, 'config.env.example'), 'utf8');
    assert.match(content, /^USE_PUBLIC_URL=false$/m);
});

test('ToolCallRecordQuery formatter respects USE_PUBLIC_URL=false (default) and USE_PUBLIC_URL=true for signed asset URLs without disk writes', () => {
    const formatterPath = path.join(REPO_ROOT, 'Plugin', 'ToolCallRecordQuery', 'toolCallRecordReportFormatter.js');
    const saved = {
        USE_PUBLIC_URL: process.env.USE_PUBLIC_URL,
        VarHttpUrl: process.env.VarHttpUrl,
        VarHttpsUrl: process.env.VarHttpsUrl,
        SERVER_PORT: process.env.SERVER_PORT,
        IMAGESERVER_IMAGE_KEY: process.env.IMAGESERVER_IMAGE_KEY,
        TCR_ASSET_HMAC_KEY: process.env.TCR_ASSET_HMAC_KEY,
        PROJECT_BASE_PATH: process.env.PROJECT_BASE_PATH,
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-public-url-tcrq-'));
    try {
        process.env.PROJECT_BASE_PATH = tmpDir;
        process.env.VarHttpUrl = 'http://localhost/';
        process.env.VarHttpsUrl = 'https://example.com/';
        process.env.SERVER_PORT = '6005';
        process.env.IMAGESERVER_IMAGE_KEY = 'demo-key';
        process.env.TCR_ASSET_HMAC_KEY = 'test-hmac-key-0123456789abcdef0123';

        delete require.cache[require.resolve(formatterPath)];
        const { formatQueryReport } = require(formatterPath);

        const sha = 'a'.repeat(64);
        const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
        const makePayload = () => ({
            total: 1,
            limit: 20,
            offset: 0,
            records: [
                {
                    id: 'rec-1',
                    toolName: 'TestTool',
                    callerSignature: 'Kestrel',
                    startedAt: '2026-11-28T00:00:00Z',
                    status: 'success',
                    hasMultimodal: true,
                    returnContent: { content: [{ type: 'text', text: `[已外置图片: image/png, 68 B] ${png1x1}` }] }
                }
            ]
        });
        const assetsMap = new Map([
            ['rec-1', [{
                id: 1,
                recordId: 'rec-1',
                field: 'return',
                slotIndex: 0,
                jsonPath: '/content/0',
                mime: 'image/png',
                mediaKind: 'image',
                isSafeRaster: true,
                status: 'stored',
                sha256: sha,
                bytes: 68
            }]]
        ]);

        delete process.env.USE_PUBLIC_URL;
        const localReport = formatQueryReport(makePayload(), {}, {}, assetsMap);
        assert.match(localReport.markdown, new RegExp(`http://localhost:6005/tcr-assets/rec-1/${sha}\\?sig=[a-f0-9]{64}`));
        assert.doesNotMatch(localReport.markdown, /\/pw=/);
        assert.equal(localReport.markdown.includes('data:image/png;base64,'), false);
        assert.equal(fs.existsSync(path.join(tmpDir, 'image')), false);

        process.env.USE_PUBLIC_URL = 'true';
        const publicReport = formatQueryReport(makePayload(), {}, {}, assetsMap);
        assert.match(publicReport.markdown, new RegExp(`https://example\\.com/tcr-assets/rec-1/${sha}\\?sig=[a-f0-9]{64}`));
        assert.doesNotMatch(publicReport.markdown, /example\.com:6005/);
        assert.doesNotMatch(publicReport.markdown, /example\.com\/\/tcr-assets/);

        process.env.VarHttpsUrl = '';
        const fallbackReport = formatQueryReport(makePayload(), {}, {}, assetsMap);
        assert.match(fallbackReport.markdown, new RegExp(`http://localhost/tcr-assets/rec-1/${sha}\\?sig=[a-f0-9]{64}`));
        assert.doesNotMatch(fallbackReport.markdown, /localhost:6005/);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});

test('GPTImageGen and NanoBananaGen2 normalize trailing slashes and fall back cleanly under USE_PUBLIC_URL', async t => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-public-url-legacy-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=';
    const server = http.createServer((req, res) => {
        req.resume();
        res.setHeader('Content-Type', 'application/json');
        if (req.url.includes('/chat/completions')) {
            res.end(JSON.stringify({
                choices: [{ message: { content: `![img](data:image/png;base64,${png1x1})` } }]
            }));
            return;
        }
        res.end(JSON.stringify({ data: [{ b64_json: png1x1 }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const apiOrigin = `http://127.0.0.1:${server.address().port}`;

    const gptScript = path.join(REPO_ROOT, 'Plugin', 'GPTImageGen', 'GPTImageGen.js');
    const nanoScript = path.join(REPO_ROOT, 'Plugin', 'NanoBananaGen2', 'NanoBananaGen.mjs');

    // 1. GPTImageGen: trailing slash stripped + fallback to portless VarHttpUrl
    const gptPublic = await runStdioPlugin(gptScript, { prompt: 'test' }, {
        PROJECT_BASE_PATH: tmpDir,
        OPENAI_API_KEY: 'k',
        OPENAI_BASE_URL: apiOrigin,
        VarHttpUrl: 'http://localhost/',
        VarHttpsUrl: 'https://img.example.com///',
        SERVER_PORT: '6005',
        IMAGESERVER_IMAGE_KEY: 'img-key',
        USE_PUBLIC_URL: 'true',
    });
    const gptPublicStr = JSON.stringify(gptPublic);
    assert.match(gptPublicStr, /https:\/\/img\.example\.com\/pw=img-key\/images\/gptimagegen\//);
    assert.doesNotMatch(gptPublicStr, /img\.example\.com\/\/pw=/);

    const gptLocal = await runStdioPlugin(gptScript, { prompt: 'test' }, {
        PROJECT_BASE_PATH: tmpDir,
        OPENAI_API_KEY: 'k',
        OPENAI_BASE_URL: apiOrigin,
        VarHttpUrl: 'http://localhost/',
        VarHttpsUrl: 'https://img.example.com/',
        SERVER_PORT: '6005',
        IMAGESERVER_IMAGE_KEY: 'img-key',
        USE_PUBLIC_URL: 'false',
    });
    assert.match(JSON.stringify(gptLocal), /http:\/\/localhost:6005\/pw=img-key\/images\/gptimagegen\//);

    // 2. NanoBananaGen2: reads VarHttpsUrl when USE_PUBLIC_URL=true/1 and falls back to VarHttpUrl when empty
    const nanoPublic = await runStdioPlugin.call(null, nanoScript, { command: 'generate', prompt: 'test' }, {
        PROJECT_BASE_PATH: tmpDir,
        API_URL: `${apiOrigin}/v1`,
        API_KEY: 'k',
        NANO_BANANA_MODEL: 'demo-model',
        MULTI_CHANNEL: 'false',
        VarHttpUrl: 'http://localhost/',
        VarHttpsUrl: 'https://banana.example.com/',
        SERVER_PORT: '6005',
        IMAGESERVER_IMAGE_KEY: 'img-key',
        USE_PUBLIC_URL: '1',
    });
    const nanoPublicStr = JSON.stringify(nanoPublic);
    assert.match(nanoPublicStr, /https:\/\/banana\.example\.com\/pw=img-key\/images\/nanobananagen\//);
    assert.doesNotMatch(nanoPublicStr, /banana\.example\.com\/\/pw=/);

    const nanoFallback = await runStdioPlugin.call(null, nanoScript, { command: 'generate', prompt: 'test' }, {
        PROJECT_BASE_PATH: tmpDir,
        API_URL: `${apiOrigin}/v1`,
        API_KEY: 'k',
        NANO_BANANA_MODEL: 'demo-model',
        MULTI_CHANNEL: 'false',
        VarHttpUrl: 'http://localhost/',
        VarHttpsUrl: '',
        SERVER_PORT: '6005',
        IMAGESERVER_IMAGE_KEY: 'img-key',
        USE_PUBLIC_URL: 'true',
    });
    assert.match(JSON.stringify(nanoFallback), /http:\/\/localhost\/pw=img-key\/images\/nanobananagen\//);
});

test('FileListGenerator respects USE_PUBLIC_URL=false (default) and USE_PUBLIC_URL=true', () => {
    const scriptPath = path.join(REPO_ROOT, 'Plugin', 'FileListGenerator', 'file-list-generator.js');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-public-url-flg-'));
    try {
        fs.mkdirSync(path.join(tmpDir, 'file'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'file', 'sample.txt'), 'ok');

        const baseEnv = {
            ...process.env,
            PROJECT_BASE_PATH: tmpDir,
            VarHttpUrl: 'http://localhost',
            VarHttpsUrl: 'https://example.com/',
            PORT: '6005',
            File_Key: 'file-key-123',
        };
        delete baseEnv.USE_PUBLIC_URL;

        const outDefault = execFileSync(process.execPath, [scriptPath], { env: baseEnv, encoding: 'utf8' });
        assert.match(outDefault, /http:\/\/localhost:6005\/pw=file-key-123\/files\//);

        const outPublic = execFileSync(process.execPath, [scriptPath], {
            env: { ...baseEnv, USE_PUBLIC_URL: 'true' },
            encoding: 'utf8',
        });
        assert.match(outPublic, /https:\/\/example\.com\/pw=file-key-123\/files\//);
        assert.doesNotMatch(outPublic, /example\.com:6005/);
        assert.doesNotMatch(outPublic, /example\.com\/\/pw=/);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('BilibiliFetch get_accessible_url omits credentials/ports and rejects outside paths', (t) => {
    const pyBin = resolvePythonBin();
    if (!pyBin) {
        t.skip('Python interpreter not available');
        return;
    }
    const manifestPath = path.join(REPO_ROOT, 'Plugin', 'BilibiliFetch', 'plugin-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(Object.prototype.hasOwnProperty.call(manifest.configSchema || {}, 'USE_PUBLIC_URL'), false);

    const pyScript = `
import os, sys, tempfile
sys.path.insert(0, os.path.join(${JSON.stringify(REPO_ROOT)}, "Plugin", "BilibiliFetch"))
import BilibiliFetch as bf

with tempfile.TemporaryDirectory() as td:
    img_dir = os.path.join(td, "image", "bilibili", "sub")
    os.makedirs(img_dir, exist_ok=True)
    img_path = os.path.join(img_dir, "snap 1.jpg")
    open(img_path, "wb").write(b"x")
    outside_path = os.path.join(td, "image", "other.jpg")
    open(outside_path, "wb").write(b"x")

    os.environ["PROJECT_BASE_PATH"] = td
    os.environ["IMAGESERVER_IMAGE_KEY"] = "secret_imgkey"
    os.environ["VarHttpUrl"] = "http://localhost/"
    os.environ["VarHttpsUrl"] = "https://example.com/"
    os.environ["SERVER_PORT"] = "6005"

    snap_url = bf.get_accessible_url(img_path)
    assert snap_url == "/images/bilibili/sub/snap%201.jpg", snap_url
    assert "secret_imgkey" not in snap_url and "pw=" not in snap_url
    assert bf.get_accessible_url(outside_path) is None
print("BILIBILI_SAFE_SNAPSHOT_PATH_OK")
`;
    const out = execFileSync(pyBin, ['-c', pyScript], { encoding: 'utf8' });
    assert.match(out, /BILIBILI_SAFE_SNAPSHOT_PATH_OK/);
});
