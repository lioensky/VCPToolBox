'use strict';

// 双曲场图的后端插件（service，接口挂在 /api/plugins/WarpedFieldAtlas/ 下，走后端已有的接口认证）。
// 只读：读知识库目录里的双曲场快照和 SQLite，不写知识库；缓存只写在本目录的 state/ 里。
// 单独进程读 SQLite，避免与主服的 Vexus 共享 POSIX 进程级文件锁；空闲十分钟回收。
// 界面在 Chat 的应用功能模块 modules/warpedFieldAtlas；命令行查看见同目录 cli.js。

const path = require('node:path');
const { fork } = require('node:child_process');
const { parseExactMegabytes } = require('./lib/compact');
const { ReplayError, parseReplayInput, runLiveReplay } = require('./lib/replayService');

const IDLE_MS = 10 * 60 * 1000;
const KILL_GRACE_MS = 1000;
const ROUTES = ['/status', '/messages', '/diaries', '/field/:kind', '/field/:kind/node/:id', '/field/:kind/query'];
// 检索回放：真实跑一次检索并带回过程记录。一次只跑一条，超时就放弃。
const REPLAY_TIMEOUT_MS = 75_000;

let projectBase = null;
let settings = {};
let exactMegabytes;
let worker = null;
let idleTimer = null;
let sequence = 0;
let activeReplay = null;
const waiting = new Map();

/**
 * 知识库在哪由后端自己说：和 KnowledgeBaseManager 用同一个目录，不猜。
 * 插件配置里写了 WARPED_ATLAS_LIBRARY 时改看那个目录（看一份库的副本时用）。
 */
function storeDirectory() {
    if (settings.WARPED_ATLAS_LIBRARY) return path.resolve(String(settings.WARPED_ATLAS_LIBRARY));
    const manager = require(path.join(projectBase, 'KnowledgeBaseManager.js'));
    const directory = manager && manager.config && manager.config.storePath;
    if (!directory) throw Object.assign(new Error('知识库还没有就绪。'), { status: 503 });
    return directory;
}

function stopWorker(reason) {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    const current = worker;
    worker = null;
    for (const [, entry] of waiting) entry.reject(Object.assign(new Error(reason || '双曲场图已停止。'), { status: 503 }));
    waiting.clear();
    if (!current || current.exitCode !== null || current.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => {
        let finished = false;
        const done = () => {
            if (finished) return;
            finished = true;
            clearTimeout(killTimer);
            resolve();
        };
        current.once('exit', done);
        current.once('close', done);
        const killTimer = setTimeout(() => {
            try { current.kill('SIGKILL'); } catch {}
        }, KILL_GRACE_MS);
        if (killTimer.unref) killTimer.unref();
        if (current.connected) {
            try {
                current.disconnect();
                return;
            } catch {}
        }
        try { current.kill('SIGKILL'); } catch { done(); }
    });
}

function armIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    if (!worker) return;
    idleTimer = setTimeout(() => { void stopWorker('双曲场图空闲，已释放。'); }, IDLE_MS);
    if (idleTimer.unref) idleTimer.unref();
}

function ensureWorker() {
    if (worker && worker.connected && worker.exitCode === null && worker.signalCode === null) return worker;
    if (worker) void stopWorker('双曲场图的子进程连接已断开。');
    const workerData = {
            directory: storeDirectory(),
            cacheDirectory: path.join(__dirname, 'state'),
            ...(exactMegabytes === undefined ? {} : { exactMegabytes }),
            // 对话消息的向量：ContextFolding（RAGDiaryPlugin）存的那一份，只读。没有这个文件就没有“以对话消息为查询”。
            messageStore: settings.WARPED_ATLAS_MESSAGES ? path.resolve(String(settings.WARPED_ATLAS_MESSAGES))
                : path.join(projectBase, 'Plugin', 'RAGDiaryPlugin', 'folding_store.db'),
    };
    const started = fork(path.join(__dirname, 'lib', 'worker.js'), [JSON.stringify(workerData)], {
        execArgv: [],
        // 检索回放要在两个进程之间传查询向量（Float32Array）和 Map，JSON 序列化传不了。
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
    });
    started.stderr?.on('data', chunk => process.stderr.write(chunk));
    started.on('message', message => {
        if (worker !== started) return;
        armIdleTimer();
        const entry = waiting.get(message.id);
        if (!entry) return;
        waiting.delete(message.id);
        if (message.ok) entry.resolve(message.body);
        else entry.reject(Object.assign(new Error(message.message), { status: message.status }));
    });
    started.on('error', error => { if (worker === started) void stopWorker(`双曲场图的子进程出错：${error.message}`); });
    started.on('exit', () => { if (worker === started) void stopWorker('双曲场图的子进程已退出。'); });
    started.on('close', () => { if (worker === started) void stopWorker('双曲场图的子进程已退出。'); });
    worker = started;
    armIdleTimer();
    return started;
}

function ask(message, signal) {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const target = ensureWorker();
        const id = ++sequence;
        const cleanup = () => signal?.removeEventListener('abort', abort);
        const abort = () => {
            if (!waiting.delete(id)) return;
            cleanup();
            reject(signal.reason);
        };
        waiting.set(id, {
            resolve: body => { cleanup(); resolve(body); },
            reject: error => { cleanup(); reject(error); },
        });
        signal?.addEventListener('abort', abort, { once: true });
        const onSend = error => {
            if (!error || !waiting.delete(id)) return;
            cleanup();
            reject(Object.assign(error, { status: 503 }));
        };
        try {
            target.send({ id, ...message }, onSend);
        } catch (error) {
            onSend(error);
            return;
        }
        armIdleTimer();
    });
}

/**
 * POST /replay  { text, folder }
 * 用正式知识库真实跑一次这条查询（会调用一次嵌入接口），返回一份可逐步重放的记录。
 * 只读：不写知识库，也不改检索结果。
 */
async function handleReplay(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    let input;
    try {
        input = parseReplayInput(req.body);
    } catch (error) {
        return res.status(400).json({ message: error.message });
    }
    if (settings.WARPED_ATLAS_LIBRARY) {
        return res.status(409).json({ message: '当前场图指向库副本，不能混用正式知识库运行实时回放。' });
    }
    if (activeReplay) {
        return res.status(409).json({ message: '上一条检索回放还没完成。' });
    }
    const controller = new AbortController();
    activeReplay = controller;
    const replyError = (status, message) => {
        if (!res.destroyed && !res.writableEnded) res.status(status).json({ message });
    };
    const onClose = () => controller.abort();
    res.once('close', onClose);
    const timer = setTimeout(() => {
        controller.abort();
        replyError(504, '检索回放超时，请稍后重试。');
    }, REPLAY_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    const { signal } = controller;
    try {
        const kb = require(path.join(projectBase, 'KnowledgeBaseManager.js'));
        if (!kb.nativeKnowledgeRuntime) throw new ReplayError(503, '知识库还没有就绪。');
        const record = await runLiveReplay(input, {
            kb, signal,
            getDiaries: async () => JSON.parse(await ask({ pathname: '/diaries' }, signal)).diaries,
            getContext: replay => ask({ replay }, signal),
        });
        if (!res.destroyed && !res.writableEnded) res.json(record);
    } catch (error) {
        if (!signal.aborted) {
            if (error instanceof ReplayError) replyError(error.status, error.message);
            else if (error.status === 409) replyError(409, '没有与本次 V5 记录匹配的场图快照。');
            else if (error.status === 503) replyError(503, '场图子进程暂不可用，请重试。');
            else {
                console.error('[WarpedFieldAtlas] replay', error);
                replyError(500, '生成检索回放失败；未使用对照结果替代。');
            }
        }
    } finally {
        clearTimeout(timer);
        res.removeListener('close', onClose);
        activeReplay = null;
    }
}

function registerApiRoutes(router, config, projectBasePath) {
    projectBase = projectBasePath;
    settings = config || {};
    exactMegabytes = parseExactMegabytes(settings.WARPED_ATLAS_EXACT_MB);
    router.get(ROUTES, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const search = new URLSearchParams(Object.entries(req.query || {}).filter(([, value]) => typeof value === 'string')).toString();
            const body = await ask({ pathname: req.path, search });
            res.type('application/json').send(body);
        } catch (error) {
            const status = Number.isInteger(error.status) ? error.status : 500;
            if (status === 500) console.error('[WarpedFieldAtlas]', error);
            res.status(status).json({ message: status === 500 ? '读取双曲场失败。' : error.message });
        }
    });
    router.post('/replay', handleReplay);
}

function initialize() {}

function shutdown() {
    activeReplay?.abort();
    return stopWorker('后端正在关闭。');
}

module.exports = { initialize, registerApiRoutes, shutdown };
