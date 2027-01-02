'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { main, MODELS } = require('./LooplingVideoGen');

const API = 'https://loopling.ai/v1';
const CREATE = `POST ${API}/video/generations`;
const TASK = 'vgen_0b7c1f7e-6a52-4a53-9a39-0d8f6a2f1c11';
const READ = `GET ${API}/video/generations/${TASK}`;
const PICTURE = Buffer.from('89504e470d0a1a0a', 'hex');
const FILM = Buffer.alloc(200000, 'film');
const refusal = (status, type, message) => Response.json({ error: { type, code: type, message } }, { status });
const taken = () => Response.json({ id: TASK, status: 'queued', estimated_seconds: 150 }, { status: 202 });
const model = (id, sizes, frames) => ({
    id, label: id, available: true, pricing: { usd_payg_per_second: sizes },
    constraints: { duration_seconds: { min: 4, max: 30 }, aspect_ratios: ['16:9', '9:16'], frames },
});
const LIST = { data: [
    model('seedance-2.6-flash', { '480p': 0.0384, '720p': 0.0781 }, true),
    model('magi-2.5', { '1080p': 0.077 }, false),
    model('some-image-model', { '1k': 1 }, true),
] };

// 模拟 loopling：每个地址依次用列表里的回答，最后一个一直重复；'down' 表示断线。
function vendor(routes) {
    const answers = { [`GET ${API}/models`]: [() => Response.json(LIST)], ...routes };
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const name = `${init.method || 'GET'} ${url}`;
        calls.push({ name, headers: init.headers || {}, body: init.body });
        const queue = answers[name] || assert.fail(`unexpected request: ${name}`);
        const answer = queue.length > 1 ? queue.shift() : queue[0];
        if (answer === 'down') throw new TypeError('fetch failed');
        return answer();
    };
    const run = async (args, env = { LOOPLING_API_KEY: 'lpl_test' }) => {
        const answer = await main(args, { env, fetchImpl, wait: async () => {} });
        return answer.status === 'success' ? answer.result.content[0].text : answer.error;
    };
    return { run, calls, orders: () => calls.filter(call => call.name === CREATE) };
}
const ORDER = { command: 'submit', prompt: 'a cat', max_cost: '0.40' };

test('the price is told before anything is ordered', async () => {
    const { run, orders } = vendor({ [CREATE]: [taken] });
    const quote = await run({ command: 'submit', prompt: 'a cat' }, {});
    assert.match(quote, /^尚未下单。[^]*每秒 \$0\.0781，共 \$0\.40[^]*max_cost:「始」0\.40「末」/);
    assert.match(await run({ ...ORDER, max_cost: '0.39' }), /尚未下单：现在的价格是/);
    assert.match(await run(ORDER, {}), /尚未下单：请在 .* 填写 LOOPLING_API_KEY/);
    assert.equal(orders().length, 0);
    assert.match(await run({ command: 'models' }, {}), /\| seedance-2\.6-flash \|[^\n]*480p \$0\.0384，720p \$0\.0781/);
});

test('an order carries every setting and one idempotency key', async () => {
    const { run, orders } = vendor({ [CREATE]: [taken] });
    assert.match(await run({ ...ORDER, model: 'magi-2.5', duration: '4', aspect_ratio: '9:16' }), new RegExp(`task_id：${TASK}`));
    const [{ headers, body }] = orders();
    assert.equal(headers.Authorization, 'Bearer lpl_test');
    assert.match(headers['Idempotency-Key'], /^[\w-]{36}$/);
    assert.deepEqual(JSON.parse(body), {
        model: 'magi-2.5', prompt: 'a cat', duration: 4, resolution: '1080p', aspect_ratio: '9:16', metadata: { client: 'vcptoolbox' },
    });
});

test('a picture is read here and uploaded, its address stays here', async () => {
    const image = 'http://192.168.1.2:6005/pw=secret/images/cat.png';
    const { run, calls, orders } = vendor({
        [`GET ${image}`]: [() => new Response(PICTURE)],
        [`POST ${API}/files`]: ['down', () => Response.json({ id: 'file_1' }, { status: 201 })],
        [CREATE]: [taken],
    });
    await run({ ...ORDER, image });
    assert.equal(JSON.parse(orders()[0].body).first_frame_url, 'file_1');
    const upload = calls.find(call => call.name === `POST ${API}/files`);
    assert.deepEqual(Buffer.from(await upload.body.get('file').arrayBuffer()), PICTURE);
    assert.equal(calls.filter(call => call.name.includes(API) && /secret/.test(String(call.body))).length, 0);

    assert.match(await run({ ...ORDER, model: 'magi-2.5', image }), /尚未下单：magi-2\.5 不接受首帧图片/);
    assert.match(await run({ ...ORDER, image: 'data:text/html;base64,PGh0bWw+' }), /尚未下单：image 是一张图片/);
    assert.match(await run({ ...ORDER, image: 'data:image/png;base64,PGh0bWw+' }), /尚未下单：image 指向的内容不是图片/);
    assert.equal(orders().length, 1);
});

test('no picture, clip or sound is dropped without a word', async () => {
    const { run, orders } = vendor({ [CREATE]: [taken] });
    // 其他插件声明过的每一个参数名，只要值是一个地址，都要在下单前拒绝
    const names = new Set(['last_frame', 'reference_images', 'audio_url']);
    for (const plugin of fs.readdirSync(path.join(__dirname, '..'))) {
        for (const file of ['plugin-manifest.json', 'plugin-manifest.json.block']) {
            const full = path.join(__dirname, '..', plugin, file);
            const commands = fs.existsSync(full) ? JSON.parse(fs.readFileSync(full, 'utf8')).capabilities?.invocationCommands || [] : [];
            for (const command of commands) for (const name of Object.keys(command.parameters?.properties || {})) names.add(name);
        }
    }
    const own = ['command', 'task_id', ...Object.keys(manifest.capabilities.invocationCommands[0].parameters.properties)];
    assert.ok(names.size > 100);
    for (const name of names) {
        if (own.includes(name)) continue;
        assert.match(await run({ ...ORDER, [name]: '["https://example.com/a.png"]' }), /不支持参数|请写作/, name);
    }
    assert.match(await run({ ...ORDER, last_frame: 'C:\\end.png' }), /不支持参数 last_frame/);
    assert.match(await run({ command: 'submit', prompt: 'a cat', maxCost: '0.40' }), /maxCost 请写作 max_cost/);
    assert.equal(orders().length, 0);
    assert.match(await run({ ...ORDER, num_frames: 121, image_size: '1280x720', generate_audio: true, maid: '小克' }), /已提交/);
});

test('a lost answer never orders twice', async () => {
    const lost = vendor({ [CREATE]: ['down', () => new Response('<html>502</html>', { status: 502 })] });
    const answer = await lost.run(ORDER);
    const [first, second] = lost.orders();
    assert.equal(lost.orders().length, 2);
    assert.deepEqual([second.headers['Idempotency-Key'], second.body], [first.headers['Idempotency-Key'], first.body]);
    assert.match(answer, new RegExp(`不确定是否已经下单[^]*「始」${first.headers['Idempotency-Key']}「末」`));

    // 带着这个键再来：在找回那一单之前，任何失败都不能说成“没有下单”
    const again = vendor({ [CREATE]: [() => refusal(429, 'rate_limit_error', 'slow down'), () => refusal(400, 'invalid_request_error', 'bad body'), taken] });
    const repeat = { ...ORDER, idempotency_key: first.headers['Idempotency-Key'] };
    assert.match(await again.run({ ...repeat, max_cost: '0.01' }), /没有重新提交：现在的价格是[^]*上一次是否已经下单仍不确定/);
    assert.match(await again.run(repeat), /不确定是否已经下单：slow down/);
    assert.match(await again.run(repeat), /不确定是否已经下单：bad body/);
    assert.match(await again.run(repeat), /已提交/);
    assert.equal(again.orders().length, 3);
    assert.ok(again.orders().every(order => order.headers['Idempotency-Key'] === repeat.idempotency_key));

    // 第一次断线、第二次被拒绝：第一次可能还在处理，照样会下单并收费
    for (const status of [400, 402, 429, 503]) {
        const refused = vendor({ [CREATE]: ['down', () => refusal(status, 'provider_error', 'no')] });
        assert.match(await refused.run(ORDER), /不确定是否已经下单：no[^]*「始」[\w-]+「末」/, `HTTP ${status}`);
        assert.equal(refused.orders().length, 2);
    }
});

test('a refusal is final and says that nothing was charged', async () => {
    const { run, orders } = vendor({ [CREATE]: [() => refusal(402, 'insufficient_ink_error', 'This clip needs $0.40; $0.00 is available.')] });
    assert.match(await run(ORDER), /没有下单，也没有收费：This clip needs \$0\.40[^]*充值：/);
    assert.equal(orders().length, 1);
    // 密钥自己的额度用完时，充值没有用
    const limited = vendor({ [CREATE]: [() => refusal(402, 'key_ink_limit_reached', 'This key has reached its spending limit.')] });
    assert.match(await limited.run(ORDER), /没有收费：This key has reached its spending limit\. 调高这个密钥的额度：/);
});

test('a failed read never gives up a paid clip', async () => {
    const { run, calls } = vendor({ [READ]: ['down', () => refusal(503, 'server_error', 'busy'), () => new Response('<html>'),
        () => Response.json({ id: TASK, status: 'running', progress: 40 }), () => Response.json({ id: TASK, status: 'failed', error: { message: 'no luck', retryable: true } })] });
    assert.match(await run({ command: 'query', task_id: TASK }), /任务不受影响，请稍后用同一个 task_id 再查/);
    assert.equal(calls.length, 3);
    assert.match(await run({ command: 'query', task_id: TASK }), /还在生成（40%）/);
    assert.match(await run({ command: 'query', task_id: TASK }), /没有收费：no luck/);
});

test('a finished clip is saved whole, without the key, and only once', async t => {
    const PROJECT_BASE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'loopling-'));
    t.after(() => fs.rmSync(PROJECT_BASE_PATH, { recursive: true, force: true }));
    const env = { LOOPLING_API_KEY: 'lpl_test', PROJECT_BASE_PATH, VarHttpUrl: 'http://127.0.0.1', SERVER_PORT: '6005', IMAGESERVER_FILE_KEY: 'k' };
    const url = 'https://media.example.com/clip.mp4?sig=1';
    const cut = () => new Response(new ReadableStream({ start(body) { body.enqueue(FILM.subarray(0, 1000)); }, pull(body) { body.error(new Error('cut')); } }));
    const done = video => () => Response.json({ id: TASK, status: 'succeeded', video, usd_payg_charged: 0.4 });
    const { run, calls } = vendor({
        [READ]: [done({ url }), done({ url }), done(undefined)], // 最后一次：文件已在 loopling 上删除，本地那份还在
        [`GET ${url}`]: [cut, cut, cut, cut, () => new Response(FILM)],
    });
    const folder = path.join(PROJECT_BASE_PATH, 'file', 'looplingvideogen');
    assert.match(await run({ command: 'query', task_id: TASK }, env), /没有下载成功。实际收费：\$0\.40\n用同一个 task_id 再查会重新下载，不再收费/);
    assert.deepEqual(fs.readdirSync(folder), []);
    for (let time = 0; time < 2; time++) {
        assert.match(await run({ command: 'query', task_id: TASK }, env), new RegExp(`<video controls src="http://127.0.0.1:6005/pw=k/files/looplingvideogen/${TASK}.mp4"`));
    }
    assert.deepEqual(fs.readFileSync(path.join(folder, `${TASK}.mp4`)), FILM);
    const downloads = calls.filter(call => call.name === `GET ${url}`);
    assert.equal(downloads.length, 5);
    assert.ok(downloads.every(call => !call.headers.Authorization));
});

const manifestFile = ['plugin-manifest.json', 'plugin-manifest.json.block'].map(name => path.join(__dirname, name)).find(file => fs.existsSync(file));
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));

test('the manifest offers exactly the models of the script', () => {
    assert.deepEqual(manifest.capabilities.invocationCommands[0].parameters.properties.model.enum, MODELS);
});
