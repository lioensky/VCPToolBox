'use strict';

// LooplingVideoGen：通过 loopling 的视频 API 做文生视频和图生视频。
//   models  实时读取模型、每秒价格和可选时长，不需要密钥
//   submit  不带 max_cost 时只报价；带上 max_cost 才下单，返回 task_id
//   query   用 task_id 查进度，完成后把视频存到 file/looplingvideogen/ 并返回链接
// 只用 Node 自带模块。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { fileURLToPath } = require('url');

const API_BASE = 'https://loopling.ai/v1';
const KEYS_PAGE = 'https://loopling.ai/developers/keys?lang=zh';
const BILLING_PAGE = 'https://loopling.ai/developers/billing?lang=zh';
const DEFAULT_MODEL = 'seedance-2.6-flash';
const MODELS = [
    'seedance-2.6', 'seedance-2.6-flash', 'seedance-2.5', 'seedance-2.5-flash', 'seedance-2.0', 'seedance-2.0-fast', 'seedance-2.0-mini',
    'kling-4.5', 'kling-4.0', 'pixverse-v7', 'omni-1.2-flash', 'happywan', 'wan-3.0', 'muse-video-2', 'magi-2.5', 'magi-2',
];
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_LIMIT_MS = 480000; // 小于 manifest 的 communication.timeout，来得及把结果告诉 AI

const text = value => (value === undefined || value === null ? '' : String(value).trim());
const plainName = name => name.toLowerCase().replace(/[_-]/g, '');

// 只能带一张首帧图片（image）。其他参数只要像图片、视频或声音，就在下单前拒绝，不悄悄丢掉。
// maxCost 这样的写法也不接受：审核名单里的 LooplingVideoGen:max_cost:[*] 只认得 max_cost。
const OWN_ARGS = ['command', 'prompt', 'image', 'model', 'duration', 'resolution', 'aspect_ratio', 'max_cost', 'idempotency_key', 'task_id'];
const MEDIA_NAME = /image|img|pic|photo|frame|mask|video|clip|audio|sound|music|voice|图|帧|视频|音/i;
const ADDRESS = /(^|[\s"'[(,])(https?|file|data|blob):/i;
const NUMBER_OR_SWITCH = /^(-?[\d.]+(\s*[x×*:]\s*[\d.]+)?|true|false)$/i;

function readArgs(input) {
    const args = {};
    for (const [name, value] of Object.entries(input)) {
        const said = typeof value === 'string' ? value.trim() : JSON.stringify(value ?? '');
        if (!said || said === '""' || said === '[]') continue;
        const own = OWN_ARGS.find(each => plainName(each) === plainName(name));
        if (own && own !== name) throw new Error(`参数 ${name} 请写作 ${own}，没有下单。`);
        if (own) {
            args[own] = value;
        } else if (ADDRESS.test(said) || (MEDIA_NAME.test(name) && !NUMBER_OR_SWITCH.test(said))) {
            throw new Error(`不支持参数 ${name}，没有下单。只能带一张首帧图片，请放在 image 里。`);
        }
    }
    return args;
}

// 断线、超时和网关页面都没有接口自己的 JSON，此时 data 为 null。
async function request(ctx, route, init = {}, timeoutMs = 20000) {
    let status = 0;
    try {
        const response = await ctx.fetchImpl(API_BASE + route, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        status = response.status;
        return { status, data: await response.json() };
    } catch (error) {
        console.error(`[LooplingVideoGen] ${route}: ${error.cause?.code || error.message}`);
        return { status, data: null };
    }
}

function explain({ status, data }) {
    const message = data?.error?.message || (status ? `HTTP ${status}` : '连接失败');
    if (status === 401) return `${message} 请检查 LOOPLING_API_KEY：${KEYS_PAGE}`;
    if (data?.error?.code === 'key_ink_limit_reached') return `${message} 调高这个密钥的额度：${KEYS_PAGE}`;
    if (status === 402) return `${message} 充值：${BILLING_PAGE}`;
    return message;
}

function readKey(ctx) {
    const key = text(ctx.env.LOOPLING_API_KEY);
    if (!/^lpl_[\w-]+$/.test(key)) {
        throw new Error(`请在 Plugin/LooplingVideoGen/config.env 填写 LOOPLING_API_KEY（以 lpl_ 开头），在这里创建：${KEYS_PAGE}`);
    }
    return key;
}

async function readModels(ctx) {
    const answer = await request(ctx, '/models');
    const models = (Array.isArray(answer.data?.data) ? answer.data.data : []).filter(model => MODELS.includes(model.id) && model.available);
    if (!models.length) throw new Error(`读不到 loopling 的模型和价格（${explain(answer)}），请稍后再试`);
    return models.map(model => ({
        ...model,
        prices: new Map(Object.entries(model.pricing.usd_payg_per_second).filter(([size]) => model.availability?.resolutions?.[size] !== false)),
    }));
}

async function listModels(ctx) {
    const rows = (await readModels(ctx)).map(({ id, label, prices, constraints }) => [
        id, label, [...prices].map(([size, price]) => `${size} $${price}`).join('，'),
        `${constraints.duration_seconds.min}–${constraints.duration_seconds.max}`, constraints.frames ? '可以' : '不可以',
    ]);
    return [['模型', '名称', '每秒价格（美元）', '时长（秒）', '首帧图片'], Array(5).fill('---'), ...rows]
        .map(row => `| ${row.join(' | ')} |`).join('\n');
}

async function readImage(image, ctx) {
    let bytes;
    try {
        if (/^https?:/i.test(image)) {
            const response = await ctx.fetchImpl(image, { signal: AbortSignal.timeout(45000) });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            bytes = Buffer.from(await response.arrayBuffer());
        } else if (/^file:/i.test(image)) {
            bytes = await fs.promises.readFile(fileURLToPath(image));
        } else {
            bytes = Buffer.from(image.slice(image.indexOf(',') + 1), 'base64');
        }
    } catch (error) {
        throw new Error(`读不到首帧图片：${error.cause?.code || error.code || error.message}`);
    }
    // 只有图片才会离开本机：按文件头判断 PNG、JPEG、GIF、WebP、BMP、TIFF、HEIC
    if (!/^(\x89PNG|\xff\xd8\xff|GIF8|RIFF[^]{4}WEBP|BM|II\*\0|MM\0\*|[^]{4}ftyp(he|mif|msf))/.test(bytes.toString('latin1', 0, 16))) {
        throw new Error('image 指向的内容不是图片');
    }
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error('首帧图片超过 20 MB');
    return bytes;
}

// 图片总是在本机读取后上传，VCP 图床链接里的访问密钥不会发给 loopling。
async function uploadImage(image, key, ctx) {
    const form = new FormData();
    form.append('file', new Blob([await readImage(image, ctx)]), 'first-frame');
    const send = () => request(ctx, '/files', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form }, 60000);
    let answer = await send();
    if (!answer.data) answer = await send();
    if (!answer.data?.id) throw new Error(`图片上传失败：${explain(answer)}`);
    return answer.data.id;
}

// 下单前的一切：校验参数，按实时价格算出费用，读取密钥，上传首帧图片。
async function prepare(args, ctx) {
    const prompt = text(args.prompt);
    if (!prompt) throw new Error('缺少参数 prompt');
    const models = await readModels(ctx);
    const id = text(args.model).toLowerCase() || DEFAULT_MODEL;
    const model = models.find(each => each.id === id);
    if (!model) throw new Error(`没有模型 ${id}，可用：${models.map(each => each.id).join('、')}`);
    const { duration_seconds: { min, max }, aspect_ratios: ratios, frames } = model.constraints;

    const resolution = text(args.resolution).toLowerCase() || (model.prices.has('720p') ? '720p' : '1080p');
    if (!model.prices.has(resolution)) throw new Error(`${model.label} 的 resolution 可用：${[...model.prices.keys()].join('、')}`);
    const duration = Number(text(args.duration) || 5);
    if (!Number.isInteger(duration) || duration < min || duration > max) throw new Error(`${model.label} 的 duration 是 ${min} 到 ${max} 的整数秒`);
    const ratio = text(args.aspect_ratio);
    if (ratio && !ratios.includes(ratio)) throw new Error(`${model.label} 的 aspect_ratio 可用：${ratios.join('、')}`);
    if (args.image && (typeof args.image !== 'string' || !/^\s*((https?|file):|data:image\/[\w.+-]+;base64,)/i.test(args.image))) {
        throw new Error('image 是一张图片的 http(s) 链接、file:// 地址或 data:image/…;base64 数据');
    }
    if (args.image && !frames) throw new Error(`${model.label} 不接受首帧图片，请换一个模型`);

    // 按秒计费，进位到分
    const perSecond = model.prices.get(resolution);
    const cost = (Math.ceil(perSecond * duration * 100 - 1e-6) / 100).toFixed(2);
    const order = {
        cost,
        price: `每秒 $${perSecond}，共 $${cost}（美元，失败不收费）`,
        said: [`${model.label}（${model.id}）`, resolution, `${duration} 秒`, ratio, args.image && '带首帧图片'].filter(Boolean).join('，'),
    };
    if (args.max_cost === undefined) return order;
    if (!(parseFloat(text(args.max_cost).replace('$', '')) >= Number(cost))) throw new Error(`现在的价格是${order.price}，高于 max_cost ${args.max_cost}`);

    order.key = readKey(ctx);
    order.body = { model: model.id, prompt, duration, resolution, metadata: { client: 'vcptoolbox' } };
    if (ratio) order.body.aspect_ratio = ratio;
    if (args.image) order.body.first_frame_url = await uploadImage(args.image.trim(), order.key, ctx);
    return order;
}

async function submit(args, ctx) {
    const isRepeat = args.idempotency_key !== undefined;
    const order = await prepare(args, ctx).catch(error => {
        throw new Error(isRepeat ? `没有重新提交：${error.message}\n上一次是否已经下单仍不确定，请保留 idempotency_key，稍后再试。` : `尚未下单：${error.message}`);
    });
    if (!order.body) {
        return `尚未下单。${order.said}\n价格：${order.price}\n请把价格告诉用户，同意后用相同的参数加上 max_cost:「始」${order.cost}「末」再调用一次 submit。`;
    }

    // 一次下单一个 Idempotency-Key：没有收到明确回答时，用同一个键重发不会重复下单。
    const idempotencyKey = text(args.idempotency_key) || crypto.randomUUID();
    const send = () => request(ctx, '/video/generations', {
        method: 'POST',
        headers: { Authorization: `Bearer ${order.key}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(order.body),
    }, 60000);
    const isUnclear = answer => !answer.data?.id && (!answer.data?.error || [409, 500].includes(answer.status));
    let inDoubt = isRepeat;
    let answer = await send();
    if (isUnclear(answer)) {
        inDoubt = true;
        await ctx.wait(3000);
        answer = await send();
    }
    const clip = answer.data;
    if (!clip?.id) {
        // 没有收到明确回答的那一次可能还在处理，之后的拒绝说明不了它有没有下单
        if (inDoubt) {
            throw new Error(`不确定是否已经下单：${explain(answer)}\n请稍后用最初下单时的参数加上 idempotency_key:「始」${idempotencyKey}「末」再调用一次 submit，已经下的单会直接找回，不会重复收费。`);
        }
        throw new Error(`没有下单，也没有收费：${explain(answer)}`);
    }
    refuseEnded(clip);
    const minutes = Math.round(clip.estimated_seconds / 60);
    return [
        '视频任务已提交，正在生成。',
        `task_id：${clip.id}`,
        `${order.said}，最多收费 $${order.cost}，失败不收费`,
        `${minutes ? `通常约 ${minutes} 分钟` : '通常需要几分钟'}。请告诉用户稍等，之后用 command:「始」query「末」和 task_id:「始」${clip.id}「末」取回视频。`,
    ].join('\n');
}

function refuseEnded(clip) {
    if (clip.status === 'cancelled') throw new Error(`任务 ${clip.id} 已取消，没有收费`);
    if (clip.status === 'failed') {
        const next = clip.error?.retryable ? '可以重新 submit' : '请先修改提示词或图片，再重新 submit';
        throw new Error(`视频生成失败，没有收费：${clip.error?.message || '未说明原因'}\n${next}（不带 idempotency_key）。`);
    }
}

// 先写临时文件，完整后再改名；下载链接自带签名，不发送密钥。
async function download(url, target, ctx) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const part = `${target}.${process.pid}.part`;
    const signal = AbortSignal.timeout(DOWNLOAD_LIMIT_MS);
    for (const pause of [0, 2000, 5000]) {
        await ctx.wait(pause);
        try {
            const response = await ctx.fetchImpl(url, { signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(part));
            await fs.promises.rename(part, target);
            return true;
        } catch (error) {
            console.error(`[LooplingVideoGen] 下载失败：${error.cause?.code || error.message}`);
            await fs.promises.rm(part, { force: true });
        }
    }
    return false;
}

// 图床插件没有开启时没有本地链接。
function localUrl(env, name) {
    if (!env.IMAGESERVER_FILE_KEY) return '';
    const clean = value => text(value).replace(/\/+$/, '');
    const http = clean(env.VarHttpUrl) || 'http://localhost';
    const base = /^(true|1)$/i.test(text(env.USE_PUBLIC_URL)) ? clean(env.VarHttpsUrl) || http : `${http}:${env.SERVER_PORT}`;
    return `${base}/pw=${env.IMAGESERVER_FILE_KEY}/files/looplingvideogen/${name}`;
}

async function query(args, ctx) {
    const id = text(args.task_id);
    if (!/^vgen_[\w-]+$/.test(id)) throw new Error('task_id 是 submit 返回的编号，以 vgen_ 开头');
    const key = readKey(ctx);
    let answer;
    for (const pause of [0, 2000, 5000]) {
        await ctx.wait(pause);
        answer = await request(ctx, `/video/generations/${id}`, { headers: { Authorization: `Bearer ${key}` } });
        if (answer.data?.status || [401, 404].includes(answer.status)) break;
    }
    const clip = answer.data;
    if (!clip?.status) {
        if (answer.status === 404) throw new Error(`当前密钥的账户里没有任务 ${id}。如果换过 LOOPLING_API_KEY，请换回提交时的密钥再查。`);
        throw new Error(`暂时读不到任务状态：${explain(answer)}\n任务不受影响，请稍后用同一个 task_id 再查。`);
    }
    refuseEnded(clip);
    if (clip.status !== 'succeeded') {
        return `视频还在生成${clip.progress ? `（${clip.progress}%）` : ''}。请过一两分钟用同一个 task_id 再查：${id}`;
    }
    const charged = `实际收费：$${Number(clip.usd_payg_charged).toFixed(2)}`;
    const remote = clip.video?.url;
    const name = `${id}.mp4`;
    const target = path.join(ctx.env.PROJECT_BASE_PATH || path.resolve(__dirname, '..', '..'), 'file', 'looplingvideogen', name);
    if (!fs.existsSync(target)) {
        if (!remote) throw new Error(`视频已生成，但文件已在 loopling 上删除，无法再下载。${charged}`);
        if (!await download(remote, target, ctx)) {
            throw new Error(`视频已生成，但没有下载成功。${charged}\n用同一个 task_id 再查会重新下载，不再收费；也可以直接打开（7 天内有效）：${remote}`);
        }
    }
    return [
        `视频已生成。${charged}`,
        `已保存到 file/looplingvideogen/${name}`,
        remote && `loopling 链接（7 天内有效）：${remote}`,
        '请用以下方式展示给用户：',
        `<video controls src="${localUrl(ctx.env, name) || remote}" style="max-width:100%"></video>`,
    ].filter(Boolean).join('\n');
}

async function main(input, options = {}) {
    const ctx = { env: process.env, fetchImpl: globalThis.fetch, wait: ms => new Promise(resolve => setTimeout(resolve, ms)), ...options };
    try {
        const args = readArgs(input);
        const command = text(args.command).toLowerCase();
        let answer;
        if (command === 'models') answer = await listModels(ctx);
        else if (command === 'submit') answer = await submit(args, ctx);
        else if (command === 'query') answer = await query(args, ctx);
        else throw new Error('command 只有 models、submit、query');
        return { status: 'success', result: { content: [{ type: 'text', text: answer }] } };
    } catch (error) {
        return { status: 'error', error: `LooplingVideoGen：${error.message}` };
    }
}

if (require.main === module) {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { raw += chunk; });
    process.stdin.on('end', async () => {
        let input;
        try {
            input = JSON.parse(raw);
        } catch (_) {
            input = null;
        }
        process.stdout.write(JSON.stringify(await main(input || {})));
    });
}

module.exports = { main, MODELS };
