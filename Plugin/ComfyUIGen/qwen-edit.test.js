const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const {
    prepareWorkflowImages,
    fillWorkflowParameters,
    normalizeUploadSubfolder,
    withUploadSingleflightLock,
    downloadGeneratedImages
} = require('./ComfyUIGen');

const execFileAsync = promisify(execFile);

test('Qwen single/dual templates preserve graph and numeric parameters', () => {
    for (const name of ['qwen21edit', 'qwen21edit2in1']) {
        const template = JSON.parse(fs.readFileSync(path.join(__dirname, 'workflows', `${name}.json`)));
        const graph = fillWorkflowParameters(template.workflow, {
            prompt: '使用图1主体和图2背景', image: 'one.png', image_2: 'two.png', seed: '0'
        }, { userSettings: template.defaults });
        assert.equal(graph['458'].inputs.steps, 8);
        assert.equal(graph['458'].inputs.cfg, 1);
        assert.equal(graph['458'].inputs.seed, 0);
        assert.equal(graph['474'].inputs.resolution, 0);
        assert.deepEqual(graph['458'].inputs.latent_image, ['474', 2]);
        assert.equal(graph['470'].inputs.image, 'one.png');
        if (name.endsWith('2in1')) assert.equal(graph['477'].inputs.image, 'two.png');
        assert.ok(!JSON.stringify(graph).includes('{{'));
        for (const node of Object.values(graph)) {
            for (const value of Object.values(node.inputs)) {
                if (Array.isArray(value)) assert.ok(graph[value[0]], `missing ${value[0]}`);
            }
        }
        const overridden = fillWorkflowParameters(template.workflow, {
            prompt: 'edit', steps: '12', cfg: '0', resolution: '1024'
        }, { userSettings: template.defaults });
        assert.equal(overridden['458'].inputs.steps, 12);
        assert.equal(overridden['458'].inputs.cfg, 0);
        assert.equal(overridden['474'].inputs.resolution, 1024);
    }
});

test('HTTP/file images use SHA-256 content-addressed names, deduplicate intra-call, and validate inputs', async () => {
    let uploads = 0;
    let pictureFetches = 0;
    const png1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=', 'base64');
    // 第二个内容不同的合法 PNG（在末尾附加无害字节改变 SHA-256）
    const png2 = Buffer.concat([png1, Buffer.from('vcp2')]);
    const sha1 = crypto.createHash('sha256').update(png1).digest('hex');
    const sha2 = crypto.createHash('sha256').update(png2).digest('hex');

    const server = http.createServer(async (req, res) => {
        if (req.url === '/picture') { pictureFetches++; res.end(png1); return; }
        if (req.url === '/picture-copy') { res.end(png1); return; }
        if (req.url === '/picture-2') { res.end(png2); return; }
        if (req.url === '/upload/image') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = Buffer.concat(chunks);
            const bodyText = body.toString('latin1');
            assert.match(req.headers['content-type'], /multipart\/form-data; boundary=/);
            assert.match(bodyText, /name="type"/);
            assert.match(bodyText, /name="subfolder"\r\n\r\nvcp\r\n/);
            uploads++;
            const fnMatch = bodyText.match(/filename="([^"]+)"/);
            assert.ok(fnMatch, 'multipart upload must carry deterministic filename');
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ name: fnMatch[1], subfolder: 'vcp' }));
            return;
        }
        res.end('<html>not an image</html>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-qwen-'));
    const localImage = path.join(tempDir, '追踪 图片.png');
    const emptyImage = path.join(tempDir, 'empty.png');
    fs.writeFileSync(localImage, png1);
    fs.writeFileSync(emptyImage, Buffer.alloc(0));
    try {
        const config = { COMFYUI_BASE_URL: base };
        // L0 同源 URL 双槽位：仅拉取 1 次、仅上传 1 次
        const sameArgs = { image: `${base}/picture`, image_2: `${base}/picture` };
        const samePrepared = await prepareWorkflowImages(sameArgs, ['image', 'image_2'], config);
        assert.equal(samePrepared.image, `vcp/vcp-${sha1}.png`);
        assert.equal(samePrepared.image_2, `vcp/vcp-${sha1}.png`);
        assert.equal(sameArgs.image, `${base}/picture`);
        assert.equal(pictureFetches, 1);
        assert.equal(uploads, 1);

        // L1 异源同内容（HTTP + 本地 file:// 指向相同字节）：单次调用双槽仅上传 1 次
        const crossSource = await prepareWorkflowImages(
            { image: `${base}/picture-copy`, image_2: pathToFileURL(localImage).href },
            ['image', 'image_2'],
            config
        );
        assert.equal(crossSource.image, `vcp/vcp-${sha1}.png`);
        assert.equal(crossSource.image_2, `vcp/vcp-${sha1}.png`);
        assert.equal(uploads, 2);

        // 不同内容图片独立计算哈希并分别上传
        const distinct = await prepareWorkflowImages(
            { image: `${base}/picture`, image_2: `${base}/picture-2` },
            ['image', 'image_2'],
            config
        );
        assert.equal(distinct.image, `vcp/vcp-${sha1}.png`);
        assert.equal(distinct.image_2, `vcp/vcp-${sha2}.png`);
        assert.equal(uploads, 4);

        // 已上传文件名与合法子目录直通（含反斜杠规范化）与非法路径拒绝
        assert.equal((await prepareWorkflowImages({ image: 'existing.png' }, ['image'], config)).image, 'existing.png');
        assert.equal((await prepareWorkflowImages({ image: 'vcp\\existing.png' }, ['image'], config)).image, 'vcp/existing.png');
        await assert.rejects(prepareWorkflowImages({}, ['image'], config), /requires/);
        await assert.rejects(prepareWorkflowImages({ image: `${base}/bad` }, ['image'], config), /PNG/);
        await assert.rejects(prepareWorkflowImages({ image: pathToFileURL(emptyImage).href }, ['image'], config), /20 MiB/);
        await assert.rejects(prepareWorkflowImages({ image: pathToFileURL(path.join(tempDir, 'missing.png')).href }, ['image'], config), /file tracing/);
        await assert.rejects(prepareWorkflowImages({ image: 'file://remote/share.png' }, ['image'], config), /network share/);
        await assert.rejects(prepareWorkflowImages({ image: '../test.png' }, ['image'], config), /must be/);
        await assert.rejects(prepareWorkflowImages({ image: 'vcp/../test.png' }, ['image'], config), /must be/);
        await assert.rejects(prepareWorkflowImages({ image: 'vcp//test.png' }, ['image'], config), /must be/);
        await assert.rejects(prepareWorkflowImages({ image: 'bad\0name.png' }, ['image'], config), /must be/);
        await assert.rejects(prepareWorkflowImages({ image: 'ftp://example.com/a.png' }, ['image'], config), /must be/);
        assert.equal(uploads, 4);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
        await new Promise(resolve => server.close(resolve));
    }
});

test('L2 HEAD /view short-circuits cross-call duplicate uploads and L3 self-heals corrupted remnants', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=', 'base64');
    const sha = crypto.createHash('sha256').update(png).digest('hex');
    const expectedName = `vcp-${sha}.png`;

    // 模拟真实 ComfyUI 服务端存储与 /view + /upload/image 契约
    const remoteStore = new Map();
    let uploadCalls = 0;
    let lastOverwriteFlag = null;
    let blockHeadWith405 = false;

    const server = http.createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        if (parsed.pathname === '/src.png') {
            res.setHeader('Content-Type', 'image/png');
            res.end(png);
            return;
        }
        if (parsed.pathname === '/view') {
            if (blockHeadWith405 && req.method === 'HEAD') {
                res.statusCode = 405;
                res.end();
                return;
            }
            const fn = parsed.searchParams.get('filename') || '';
            const sub = parsed.searchParams.get('subfolder') || '';
            const key = sub ? `${sub}/${fn}` : fn;
            if (!remoteStore.has(key)) {
                res.statusCode = 404;
                res.end();
                return;
            }
            const buf = remoteStore.get(key);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Content-Length', String(buf.length));
            res.end(req.method === 'HEAD' ? undefined : buf);
            return;
        }
        if (parsed.pathname === '/upload/image' && req.method === 'POST') {
            uploadCalls++;
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const raw = Buffer.concat(chunks).toString('latin1');
            const fnMatch = raw.match(/filename="([^"]+)"/);
            const subMatch = raw.match(/name="subfolder"\r\n\r\n([^\r\n]+)\r\n/);
            const owMatch = raw.match(/name="overwrite"\r\n\r\n([^\r\n]+)\r\n/);
            let fn = fnMatch[1];
            const sub = subMatch ? subMatch[1] : '';
            const overwrite = owMatch && (owMatch[1] === 'true' || owMatch[1] === '1');
            lastOverwriteFlag = overwrite;

            const baseKey = sub ? `${sub}/${fn}` : fn;
            if (!overwrite && remoteStore.has(baseKey)) {
                const existing = remoteStore.get(baseKey);
                if (!existing.equals(png)) {
                    const ext = path.extname(fn);
                    const stem = fn.slice(0, -ext.length);
                    fn = `${stem} (1)${ext}`;
                }
            }
            const finalKey = sub ? `${sub}/${fn}` : fn;
            remoteStore.set(finalKey, Buffer.from(png));
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ name: fn, subfolder: sub, type: 'input' }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const config = { COMFYUI_BASE_URL: base };

    try {
        // 第 1 次全新上传：走 L3 overwrite=false 写入远端
        const r1 = await prepareWorkflowImages({ image: `${base}/src.png` }, ['image'], config);
        assert.equal(r1.image, `vcp/${expectedName}`);
        assert.equal(uploadCalls, 1);
        assert.equal(lastOverwriteFlag, false);

        // 第 2~4 次独立跨进程模拟调用（全新空缓存）：全部命中 L2 HEAD /view，0 字节上传
        for (let i = 0; i < 3; i++) {
            const ri = await prepareWorkflowImages({ image: `${base}/src.png` }, ['image'], config);
            assert.equal(ri.image, `vcp/${expectedName}`);
        }
        assert.equal(uploadCalls, 1);

        // 模拟远端文件因断电/崩溃截断为 0 字节残片：L2 检出 Content-Length 不匹配，L3 自动切 overwrite=true 原地修复
        remoteStore.set(`vcp/${expectedName}`, Buffer.alloc(0));
        const healed = await prepareWorkflowImages({ image: `${base}/src.png` }, ['image'], config);
        assert.equal(healed.image, `vcp/${expectedName}`);
        assert.equal(uploadCalls, 2);
        assert.equal(lastOverwriteFlag, true);
        assert.equal(remoteStore.get(`vcp/${expectedName}`).length, png.length);

        // 修复后再次请求重新命中 L2 零上传
        await prepareWorkflowImages({ image: `${base}/src.png` }, ['image'], config);
        assert.equal(uploadCalls, 2);

        // 模拟上游反代屏蔽 HEAD (405) 且远端存在等长脏数据触发 ComfyUI "(1)" 碰撞重命名：L3 自动触发二次 overwrite=true 自愈
        blockHeadWith405 = true;
        remoteStore.set(`vcp/${expectedName}`, Buffer.alloc(png.length, 0xff));
        const collisionHealed = await prepareWorkflowImages({ image: `${base}/src.png` }, ['image'], config);
        assert.equal(collisionHealed.image, `vcp/${expectedName}`);
        assert.equal(uploadCalls, 4);
        assert.equal(lastOverwriteFlag, true);
        assert.ok(remoteStore.get(`vcp/${expectedName}`).equals(png));
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('5-way multi-process burst concurrency uploads once via cross-process Singleflight and recovers dead-PID locks', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=', 'base64');
    const sha = crypto.createHash('sha256').update(png).digest('hex');
    const expectedName = `vcp-${sha}.png`;

    const remoteStore = new Map();
    let uploadCalls = 0;

    const server = http.createServer(async (req, res) => {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        if (parsed.pathname === '/burst.png') {
            res.setHeader('Content-Type', 'image/png');
            res.end(png);
            return;
        }
        if (parsed.pathname === '/view') {
            const fn = parsed.searchParams.get('filename') || '';
            const sub = parsed.searchParams.get('subfolder') || '';
            const key = sub ? `${sub}/${fn}` : fn;
            if (!remoteStore.has(key)) {
                res.statusCode = 404;
                res.end();
                return;
            }
            const buf = remoteStore.get(key);
            res.statusCode = 200;
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Content-Length', String(buf.length));
            res.end();
            return;
        }
        if (parsed.pathname === '/upload/image' && req.method === 'POST') {
            uploadCalls++;
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const raw = Buffer.concat(chunks).toString('latin1');
            const fnMatch = raw.match(/filename="([^"]+)"/);
            const subMatch = raw.match(/name="subfolder"\r\n\r\n([^\r\n]+)\r\n/);
            const fn = fnMatch[1];
            const sub = subMatch ? subMatch[1] : '';
            await new Promise(r => setTimeout(r, 80));
            remoteStore.set(sub ? `${sub}/${fn}` : fn, Buffer.from(png));
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ name: fn, subfolder: sub, type: 'input' }));
            return;
        }
        res.statusCode = 404;
        res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-comfy-locktest-'));

    try {
        // 1. 预置一个死进程 PID (99999999) 残留锁，验证秒级自动破锁恢复
        const lockKey = `${base}\0vcp\0${expectedName}`;
        const lockHash = crypto.createHash('sha256').update(lockKey).digest('hex');
        const staleLockPath = path.join(lockDir, `${lockHash}.lock`);
        fs.writeFileSync(staleLockPath, JSON.stringify({ pid: 99999999, token: 'dead-token', ts: Date.now() - 500 }), 'utf8');
        const past = new Date(Date.now() - 500);
        fs.utimesSync(staleLockPath, past, past);

        let ranAfterDeadLock = false;
        await withUploadSingleflightLock(lockKey, { lockDir }, async () => {
            ranAfterDeadLock = true;
        });
        assert.equal(ranAfterDeadLock, true);
        assert.equal(fs.existsSync(staleLockPath), false);

        // 2. 同时拉起 5 个独立 Node 子进程并发请求同一张全新图片，验证跨进程 Singleflight + 二次预检使总上传严格等于 1
        const workerScript = `
            const { prepareWorkflowImages } = require(${JSON.stringify(path.join(__dirname, 'ComfyUIGen.js'))});
            prepareWorkflowImages(
                { image: ${JSON.stringify(`${base}/burst.png`)} },
                ['image'],
                { COMFYUI_BASE_URL: ${JSON.stringify(base)} },
                { lockDir: ${JSON.stringify(lockDir)} }
            ).then(r => {
                process.stdout.write(JSON.stringify(r));
            }).catch(e => {
                process.stderr.write(e.stack || e.message);
                process.exit(1);
            });
        `;
        const workers = Array.from({ length: 5 }, () =>
            execFileAsync(process.execPath, ['-e', workerScript], { timeout: 15000 })
        );
        const results = await Promise.all(workers);
        for (const { stdout } of results) {
            const parsed = JSON.parse(stdout);
            assert.equal(parsed.image, `vcp/${expectedName}`);
        }
        assert.equal(uploadCalls, 1, '5 concurrent child processes must coalesce into exactly 1 ComfyUI upload');
        assert.deepEqual(fs.readdirSync(lockDir), [], 'lock directory must be clean after completion');

        // 3. 子目录规范化、空字符串防遮蔽与越界防御校验
        assert.equal(normalizeUploadSubfolder(undefined), 'vcp');
        assert.equal(normalizeUploadSubfolder(''), 'vcp');
        assert.equal(normalizeUploadSubfolder('   '), 'vcp');
        assert.equal(normalizeUploadSubfolder('root'), '');
        assert.equal(normalizeUploadSubfolder('/'), '');
        assert.equal(normalizeUploadSubfolder(' \\vcp\\nested/ '), 'vcp/nested');
        assert.throws(() => normalizeUploadSubfolder('../escape'), /COMFYUI_UPLOAD_SUBFOLDER/);
        assert.throws(() => normalizeUploadSubfolder('vcp/../escape'), /COMFYUI_UPLOAD_SUBFOLDER/);
        assert.throws(() => normalizeUploadSubfolder('C:bad'), /COMFYUI_UPLOAD_SUBFOLDER/);
    } finally {
        fs.rmSync(lockDir, { recursive: true, force: true });
        await new Promise(resolve => server.close(resolve));
    }
});

test('Audio workflow placeholders and output.audio/audios URL-encoded downloads work seamlessly', async () => {
    const audioWorkflow = {
        '10': {
            class_type: 'ACEStepGen',
            inputs: {
                lyrics: '{{LYRICS}}',
                duration: '{{DURATION}}',
                bpm: '{{BPM}}',
                language: '{{LANGUAGE}}',
                keyscale: '{{KEYSCALE}}',
                timesignature: '{{TIMESIGNATURE}}'
            }
        }
    };
    const filled = fillWorkflowParameters(audioWorkflow, {
        prompt: 'city pop',
        lyrics: '[Verse]\nNeon lights',
        seconds: '95',
        bpm: '128',
        language: 'ja',
        keyscale: 'A minor',
        timesignature: 3
    }, {});
    assert.equal(filled['10'].inputs.lyrics, '[Verse]\nNeon lights');
    assert.equal(filled['10'].inputs.duration, 95);
    assert.equal(filled['10'].inputs.bpm, 128);
    assert.equal(filled['10'].inputs.language, 'ja');
    assert.equal(filled['10'].inputs.keyscale, 'A minor');
    assert.equal(filled['10'].inputs.timesignature, '3');

    const flacBytes = Buffer.from('fLaC0000');
    let seenAuth = '';
    const server = http.createServer((req, res) => {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        seenAuth = req.headers.authorization || '';
        assert.equal(parsed.pathname, '/view');
        assert.equal(parsed.searchParams.get('filename'), '曲目 #1 & 2.flac');
        assert.equal(parsed.searchParams.get('subfolder'), 'audio/子目录');
        res.end(flacBytes);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const items = await downloadGeneratedImages({
            outputs: {
                '99': {
                    audio: [{ filename: '曲目 #1 & 2.flac', subfolder: 'audio/子目录', type: 'output' }]
                }
            }
        }, { COMFYUI_BASE_URL: `${base}/`, COMFYUI_API_KEY: 'secret-token' });
        assert.equal(items.length, 1);
        assert.equal(items[0].filename, '曲目 #1 & 2.flac');
        assert.ok(Buffer.from(items[0].data).equals(flacBytes));
        assert.equal(seenAuth, 'Bearer secret-token');
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});