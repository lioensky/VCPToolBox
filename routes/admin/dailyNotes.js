const express = require('express');

module.exports = function(options) {
    const {
        dailyNoteRootPath,
        knowledgeRootPath,
        DEBUG_MODE,
        vectorDBManager,
    } = options;

    const router = express.Router();

    // 日记管理：文件变更交给持有 SQLite/Rust 索引的主进程协调器。
    // 使用显式依赖注入，避免通用路由自行加载 KnowledgeBaseManager，
    // 也避免独立 adminServer 意外创建第二套进程级“单例”。
    const runExternalFileMutation = (
        vectorDBManager
        && typeof vectorDBManager.runExternalFileMutation === 'function'
    )
        ? vectorDBManager.runExternalFileMutation.bind(vectorDBManager)
        : null;
    const dailyNotesRoutes = require('../dailyNotesRoutes')(dailyNoteRootPath, DEBUG_MODE, {
        resourceLabel: '日记',
        allowedExtensions: 'md,txt',
        ignoredFolders: 'VectorStore,DebugLog',
        runExternalFileMutation,
    });
    const links = express.Router();
    links.use((req,res,next) => {
        res.set('Cache-Control','no-store');
        if (!vectorDBManager?.riverFixCatalog) return res.status(503).json({error:'RiverFix 未就绪'});
        next();
    });
    const action = fn => async (req,res) => {
        try { res.json(await fn(vectorDBManager.riverFixCatalog, req)); }
        catch (err) {
            const code = String(err.message).match(/RF_[A-Z_]+(?::\d+)*/)?.[0];
            const status = !code ? 500 : code === 'RF_FILE_NOT_FOUND' ? 404 : /CONFLICT|COLLISION|UNSTABLE/.test(code) ? 409 : /OFFLINE|SHUTDOWN/.test(code) ? 503 : 400;
            res.status(status).json({error:code || '链接文件操作失败'});
        }
    };
    links.get('/', action(async catalog => ({files:await catalog.files(undefined, true)})));
    links.get('/read', action((catalog,req) => {
        if (typeof req.query.path !== 'string') throw Error('RF_INVALID_PATH');
        return catalog.files(req.query.path);
    }));
    links.post('/:op', action((catalog,req) => {
        const {path,text,expectedHash} = req.body || {};
        const op = req.params.op;
        if (!['create','save','delete'].includes(op) || (op !== 'create' && (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)))) throw Error('RF_BAD_CHANGE');
        return catalog.change({path,expectedHash:op === 'create' ? null : expectedHash,deleted:op === 'delete',text:op === 'delete' ? undefined : text});
    }));
    router.use('/dailynotes/riverfix', links);
    router.use('/dailynotes', dailyNotesRoutes);

    // 知识库管理：独立 knowledge 目录不属于热日记 KnowledgeBaseManager.rootPath，
    // 不注入热记忆协调器，避免错误地把冷知识文件送入日记 SQLite。
    if (knowledgeRootPath) {
        const knowledgeRoutes = require('../dailyNotesRoutes')(knowledgeRootPath, DEBUG_MODE, {
            resourceLabel: '知识库',
            allowedExtensions: 'md,txt,json,html,pdf',
            ignoredFolders: 'VectorStore,DebugLog,TDBdocs',
        });
        router.use('/knowledge', knowledgeRoutes);
    }

    return router;
};
