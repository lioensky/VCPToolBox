// Plugin/MessagePreprocessor/RAGDiaryPlugin/RAGDiaryPlugin.js

const fs = require('fs').promises;
const path = require('path');
const RAGConfigManager = require('./RAGConfigManager.js');
const EmbeddingService = require('./EmbeddingService.js');
const RerankService = require('./RerankService.js');
const createAIMemoBridge = require('./AIMemoBridge.js');
const createContextBridge = require('./ContextBridge.js');
const crypto = require('crypto');
const TimeExpressionParser = require('./TimeExpressionParser.js');
const MetaThinkingManager = require('./MetaThinkingManager.js');
const SemanticGroupManager = require('./SemanticGroupManager.js');
const AIMemoHandler = require('./AIMemoHandler.js');
const ContextVectorManager = require('./ContextVectorManager.js');
const FoldingStore = require('./FoldingStore.js'); // 🌟 V2折叠：SQLite 迷你数据库
const CacheManager = require('./CacheManager.js'); // 🌟 新增：统一缓存管理器
const TDBPlaceholderProcessor = require('./TDBPlaceholderProcessor.js'); // 🧊 冷知识库占位符适配层
const DirectDiaryTextProcessor = require('./DirectDiaryTextProcessor.js'); // 📝 纯文本日记占位符处理器（{{...日记本...}}）
const TimelinePlaceholderProcessor = require('./TimelinePlaceholderProcessor.js');
const MessageContentUtils = require('./MessageContentUtils.js');
const TextSanitizer = require('./TextSanitizer.js');
const VectorMathUtils = require('./VectorMathUtils.js');
const AttachmentMemoUtils = require('./AttachmentMemoUtils.js');
const RAGResultFormatter = require('./RAGResultFormatter.js');
const BM25QueryOptimizer = require('./BM25QueryOptimizer.js');
const { projectContextEmbeddingInput } = require('../../modules/contextEmbeddingInput');
const {
    resolveLatestIntentMessage,
    isBetaSystemUserText,
    isMetaThinkingV3Message,
    isSystemNotificationText
} = require('../../modules/messageProcessor.js');


const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
dayjs.extend(utc);
dayjs.extend(timezone);

const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai';
// 日记日期在配置时区的零点只取决于日期字符串，按字符串复用，
// 避免 ::Time 每次请求对日记本里的每篇日记重做一次时区换算。
const diaryDayStartMs = new Map();
function diaryDayStart(dateStr) {
    let ms = diaryDayStartMs.get(dateStr);
    if (ms === undefined) {
        ms = dayjs.tz(dateStr, DEFAULT_TIMEZONE).startOf('day').valueOf();
        diaryDayStartMs.set(dateStr, ms);
    }
    return new Date(ms);
}
// 从 DailyNoteGet 插件借鉴的常量和路径逻辑
const projectBasePath = process.env.PROJECT_BASE_PATH;
const dailyNoteRootPath = process.env.KNOWLEDGEBASE_ROOT_PATH || (projectBasePath ? path.join(projectBasePath, 'dailynote') : path.join(__dirname, '..', '..', 'dailynote'));

const GLOBAL_SIMILARITY_THRESHOLD = 0.6; // 全局默认余弦相似度阈值

//####################################################################################
//## TimeExpressionParser - 时间表达式解析器
//####################################################################################


class RAGDiaryPlugin {
    constructor() {
        this.name = 'RAGDiaryPlugin';
        this.vectorDBManager = null;
        this.ragConfig = {};
        this.rerankConfig = {};
        this.jevClient = null;
        this.pushVcpInfo = null;
        this.enhancedVectorCache = {};
        this.timeParser = new TimeExpressionParser('zh-CN', DEFAULT_TIMEZONE);
        this.semanticGroups = new SemanticGroupManager(this);
        this.contextVectorManager = new ContextVectorManager(this);
        this.metaThinkingManager = new MetaThinkingManager(this);
        this.aiMemoHandler = null;
        this.isInitialized = false;
        this.lastConfigHash = null;
        this.ragParams = {};
        this.ragParamsWatcher = null;
        this.ragTagsWatcher = null;
        this.ragParamsReloadTimer = null;
        this.ragTagsReloadTimer = null;
        this.ragParamsReloadPromise = Promise.resolve();
        this.ragTagsReloadPromise = Promise.resolve();

        // 🌟 统一缓存管理器
        this.cacheManager = new CacheManager();
        this.queryCacheEnabled = true;

        // 🌟 Embedding 并发去重：同一文本在同一时间只允许一个 API 请求飞行
        this.pendingEmbeddingRequests = new Map();

        // 🌟 Embedding 文本索引：供 ContextBridge / ContextFoldingV2 做高阈值近似复用
        // 注意：RAG 主链路不会自动 fuzzy 复用，避免影响主检索精度；只暴露只读查询能力给折叠链路按需使用。
        this.embeddingTextIndex = new Map();
        this.embeddingTextIndexMaxSize = parseInt(process.env.EMBEDDING_TEXT_INDEX_MAX_SIZE, 10) || 500;

        // 🌟 V2折叠：FoldingStore 迷你数据库
        this.foldingStore = null;

        // 🧊 冷知识库占位符适配层（[[xx知识库]] / 《《xx知识库》》）
        this.tdbProcessor = new TDBPlaceholderProcessor(this);

        // 📝 纯文本日记占位符处理器（{{xx日记本}} / {{xx日记本::LastN}}）
        // 该管线不依赖向量库、不调用 Embedding API，用于直接文本引入和后续纯文本匹配扩展。
        this.directDiaryTextProcessor = new DirectDiaryTextProcessor({
            dailyNoteRootPath,
            logger: console
        });

        // 🔎 BM25 查询优化器：实体词提升、AI 主题漂移门控、查询 token 限频
        this.bm25QueryOptimizer = new BM25QueryOptimizer({ logger: console });
        this.timelineProcessor = new TimelinePlaceholderProcessor(this);
        this.getTimelineService = null;
    }

    async loadConfig() {
        RAGConfigManager.loadEnvironment(this);

        // --- 初始化并加载 AIMemo 配置 ---
        console.log('[RAGDiaryPlugin] Initializing AIMemo handler...');
        // 注意：传入完整的 CacheManager 实例（不是其内部的 Map），
        // 因为 AIMemoHandler 需要调用 cacheManager.get/set/generateKey 等方法。
        this.aiMemoHandler = new AIMemoHandler(this, this.cacheManager);
        await this.aiMemoHandler.loadConfig();
        console.log('[RAGDiaryPlugin] AIMemo handler initialized.');

        await RAGConfigManager.loadTagVectors(this);

        // --- 加载元思考链配置 ---
        await this.metaThinkingManager.loadConfig();

        // --- 🌟 V2折叠：初始化 FoldingStore（热重载安全：先关旧实例再开新实例） ---
        try {
            const foldingDbPath = path.join(__dirname, 'folding_store.db');
            const foldingStoreOptions = {
                maxEntries: parseInt(process.env.FOLDING_STORE_MAX_ENTRIES) || 200,
                evictCount: parseInt(process.env.FOLDING_STORE_EVICT_COUNT) || 20
            };

            console.log(
                `[RAGDiaryPlugin] FoldingStore 初始化开始: ` +
                `dbPath=${foldingDbPath}, ` +
                `cwd=${process.cwd()}, ` +
                `pluginDir=${__dirname}, ` +
                `options=${JSON.stringify(foldingStoreOptions)}`
            );

            // 防止热重载时产生幽灵实例：如果旧 store 存在，先优雅关闭
            if (this.foldingStore) {
                console.log('[RAGDiaryPlugin] 检测到 FoldingStore 旧实例，正在关闭以防竞态...');
                this.foldingStore.shutdown();
                this.foldingStore = null;
                console.log('[RAGDiaryPlugin] FoldingStore 旧实例已关闭。');
            }

            this.foldingStore = new FoldingStore(foldingDbPath, foldingStoreOptions);

            if (this.foldingStore) {
                const stats = this.foldingStore.getStats();
                console.log(
                    `[RAGDiaryPlugin] FoldingStore 初始化完成: ` +
                    `available=${stats.available}, count=${stats.count}, maxEntries=${stats.maxEntries}`
                );
            } else {
                console.warn('[RAGDiaryPlugin] FoldingStore 初始化结束，但实例为空，折叠功能将不可用。');
            }
        } catch (e) {
            console.error('[RAGDiaryPlugin] FoldingStore 初始化失败，折叠功能将不可用。');
            console.error(`[RAGDiaryPlugin] FoldingStore 初始化失败详情: dbPath=${path.join(__dirname, 'folding_store.db')}, cwd=${process.cwd()}, pluginDir=${__dirname}`);
            console.error('[RAGDiaryPlugin] FoldingStore 初始化错误消息:', e.message);
            if (e.stack) {
                console.error('[RAGDiaryPlugin] FoldingStore 初始化错误堆栈:', e.stack);
            }
            this.foldingStore = null;
        }
    }

    /**
     * ✅ 新增：加载 RAG 热调控参数
     */
    loadRagParams() {
        return RAGConfigManager.loadRagParams(this, projectBasePath);
    }

    /**
     * ✅ 新增：启动参数监听器
     */
    _startRagParamsWatcher() {
        return RAGConfigManager._startRagParamsWatcher(this, projectBasePath);
    }

    /**
     * ✅ 新增：启动 rag_tags.json 热更新监听器
     * 文件变更时自动重新加载配置并重建向量缓存
     */
    _startRagTagsWatcher() {
        return RAGConfigManager._startRagTagsWatcher(this);
    }

    _buildAndSaveCache(configHash, cachePath) {
        return RAGConfigManager._buildAndSaveCache(this, configHash, cachePath);
    }


    // 当前嵌入模型的语义空间签名（与 KnowledgeBaseManager 的取值顺序一致），用于判断磁盘上的派生向量是否仍可使用。
    getEmbeddingModelSig() {
        return process.env.EmbeddingModelSig || process.env.WhitelistEmbeddingModel || '';
    }

    _getFileHash(filePath) {
        return RAGConfigManager._getFileHash(this, filePath);
    }

    _sleep(ms) {
        return RAGConfigManager._sleep(this, ms);
    }

    _readTextFileStable(filePath, options = {}) {
        return RAGConfigManager._readTextFileStable(this, filePath, options);
    }

    _readJsonFileStable(filePath, fallback = null, options = {}) {
        return RAGConfigManager._readJsonFileStable(this, filePath, fallback, options);
    }

    _writeJsonFileAtomic(filePath, data) {
        return RAGConfigManager._writeJsonFileAtomic(this, filePath, data);
    }

    _reloadRagTagsConfig(configPath) {
        return RAGConfigManager._reloadRagTagsConfig(this, configPath);
    }

    async initialize(config, dependencies) {
        // 惰性解析运行时实例，避免初始化顺序和热重载造成实例快照失效。
        this.getTimelineService = dependencies?.getTimelineService || null;
        this.jevClient = dependencies?.jevClient || null;
        if (this.jevClient) {
            console.log('[RAGDiaryPlugin] JevClient 通用决策服务已注入。');
        }

        if (dependencies.vectorDBManager) {
            this.vectorDBManager = dependencies.vectorDBManager;
            console.log('[RAGDiaryPlugin] VectorDBManager 依赖已注入。');
        }
        if (dependencies.vcpLogFunctions && typeof dependencies.vcpLogFunctions.pushVcpInfo === 'function') {
            this.pushVcpInfo = dependencies.vcpLogFunctions.pushVcpInfo;
            console.log('[RAGDiaryPlugin] pushVcpInfo 依赖已成功注入。');
        } else {
            console.error('[RAGDiaryPlugin] 警告：pushVcpInfo 依赖注入失败或未提供。');
        }

        // 🧊 注入冷知识库管理器（用于 [[xx知识库]] / 《《xx知识库》》 占位符）
        if (dependencies.tdbKnowledgeManager) {
            this.tdbProcessor.setTdbKnowledgeManager(dependencies.tdbKnowledgeManager);
            console.log(dependencies.tdbKnowledgeManager.initialized
                ? '[RAGDiaryPlugin] 🧊 冷知识库已就绪，占位符可用。'
                : '[RAGDiaryPlugin] 🧊 已接入冷知识库管理器；冷库初始化完成后占位符才可用。');
        } else {
            console.log('[RAGDiaryPlugin] 未注入 TDBKnowledgeManager，[[xx知识库]] 占位符将不可用。');
        }

        // ✅ 关键修复：确保配置加载完成后再处理消息
        console.log('[RAGDiaryPlugin] 开始加载配置...');
        await this.loadConfig();
        await this.loadRagParams();
        await this.tdbProcessor.loadConfig(); // 🧊 加载 tdb_tags.json（可选）
        this._startRagParamsWatcher();
        this._startRagTagsWatcher();

        // 启动缓存清理任务
        if (this.queryCacheEnabled) {
            this.cacheManager.startCleanup('query');
        }
        this.cacheManager.startCleanup('embedding');
        this.cacheManager.startCleanup('aimemo');

        this.semanticGroups.resumeStatsFlush();
        console.log('[RAGDiaryPlugin] 插件初始化完成，统一缓存系统已启动');
    }

    /**
     * 🌟 新增：内存级幽灵节点获取器（只读 DB 或查 API，绝不 Insert）
     * 🌟 优化：支持批量向量化，减少 API 请求次数
     */
    async _resolveGhostAnchors(tags, isCore) {
        const ghostTags = [];
        if (!tags || tags.length === 0) return ghostTags;

        const getTagVector = typeof this.vectorDBManager?.getTagVectorByName === 'function'
            ? this.vectorDBManager.getTagVectorByName.bind(this.vectorDBManager)
            : null;

        const tagsToEmbed = [];
        const tagResults = new Array(tags.length).fill(null);

        // 1. 通过 Rust 高层接口读取已有 Tag 向量。
        if (getTagVector) {
            const nativeVectors = await Promise.all(
                tags.map(async (tagName) => {
                    try {
                        return await getTagVector(tagName);
                    } catch (_) {
                        return null;
                    }
                })
            );
            nativeVectors.forEach((vector, index) => {
                if (vector) {
                    tagResults[index] = vector instanceof Float32Array
                        ? vector
                        : new Float32Array(vector);
                }
            });
        }

        tags.forEach((tagName, index) => {
            if (!tagResults[index]) {
                tagsToEmbed.push({ name: tagName, index });
            }
        });

        // 2. 数据库没有的，批量调 API 动态向量化（依赖内存缓存）
        if (tagsToEmbed.length > 0) {
            const apiVecs = await this.getBatchEmbeddingsCached(tagsToEmbed.map(t => t.name));
            apiVecs.forEach((vec, i) => {
                if (vec) {
                    const originalIndex = tagsToEmbed[i].index;
                    tagResults[originalIndex] = new Float32Array(vec);
                }
            });
        }

        // 3. 组装成带有本体向量的幽灵对象
        tags.forEach((tagName, index) => {
            if (tagResults[index]) {
                ghostTags.push({
                    name: tagName,
                    vector: tagResults[index],
                    isCore: isCore // 标记它是强引力还是弱引力
                });
            }
        });

        return ghostTags;
    }

    cosineSimilarity(vecA, vecB) {
        return VectorMathUtils.cosineSimilarity(vecA, vecB);
    }

    _getWeightedAverageVector(vectors, weights) {
        return VectorMathUtils.getWeightedAverageVector(vectors, weights, { logger: console });
    }

    /**
     * 计算多个向量的平均值
     */
    _getAverageVector(vectors) {
        return VectorMathUtils.getAverageVector(vectors);
    }

    async getDiaryContent(characterName) {
        return this.directDiaryTextProcessor.getDiaryContent(characterName);
    }

    _buildWeightedBM25QueryText(userContent, aiContent) {
        const config = this.ragParams?.RAGDiaryPlugin || {};
        const weights = Array.isArray(config.mainSearchWeights) ? config.mainSearchWeights : [0.7, 0.3];

        const optimized = this.bm25QueryOptimizer.createQueryText({
            userText: userContent,
            aiText: aiContent,
            baseWeights: weights,
            normalize: (text) => this.directDiaryTextProcessor.normalizeBM25QueryInput(String(text || '')),
            tokenize: (text) => this.directDiaryTextProcessor.tokenize(text),
            options: config.bm25QueryOptimizer || {}
        });

        if (optimized.queryText) {
            console.log(
                `[RAGDiaryPlugin] BM25 query optimized: ` +
                `tokens=${optimized.queryTokens.length}, terms=${optimized.selectedTerms.length}, ` +
                `userRatio=${optimized.userRatio.toFixed(2)}, aiRatio=${optimized.aiRatio.toFixed(2)}, ` +
                `aiGate=${optimized.aiTopicGate.toFixed(2)}, overlap=${optimized.topicOverlap.toFixed(3)}`
            );
        }

        return optimized.queryText;
    }

    async _getBM25FileCandidates(dbName, userContent, aiContent, limit, mode, bm25Weight = 0.6) {
        const diaryNames = Array.isArray(dbName)
            ? [...new Set(dbName.map(name => String(name || '').trim()).filter(Boolean))]
            : [String(dbName || '').trim()].filter(Boolean);
        const weightedQueryText = this._buildWeightedBM25QueryText(
            userContent,
            aiContent
        );
        const safeLimit = Math.max(1, parseInt(limit, 10) || 10);
        const sparseWeight = Math.max(
            0,
            Math.min(
                1,
                Number.isFinite(Number(bm25Weight))
                    ? Number(bm25Weight)
                    : 0.6
            )
        );
        const perDiaryResults = await Promise.all(
            diaryNames.map(async diaryName => {
                const result =
                    await this.directDiaryTextProcessor.getBM25DiaryCandidates(
                        diaryName,
                        weightedQueryText,
                        safeLimit,
                        mode
                    );
                const entries = Array.isArray(result.entries)
                    ? result.entries
                    : [];
                const maxScore = entries.reduce(
                    (maximum, entry) =>
                        Math.max(maximum, Number(entry.bm25Score) || 0),
                    0
                ) || 1;
                return {
                    diaryName,
                    result,
                    files: entries.map(entry => ({
                        path: entry.relativePath
                            || path.join(diaryName, entry.file),
                        bm25Score: Math.max(
                            0,
                            Number(entry.bm25Score) || 0
                        ),
                        normalizedBM25Score: Math.max(
                            0,
                            Math.min(
                                1,
                                (Number(entry.bm25Score) || 0) / maxScore
                            )
                        ),
                        source: mode === 'body'
                            ? 'bm25_body'
                            : 'bm25_tag'
                    }))
                };
            })
        );
        const byPath = new Map();
        for (const item of perDiaryResults) {
            for (const file of item.files) {
                const existing = byPath.get(file.path);
                if (
                    !existing
                    || file.normalizedBM25Score
                        > existing.normalizedBM25Score
                ) {
                    byPath.set(file.path, file);
                }
            }
        }
        const files = Array.from(byPath.values())
            .sort((left, right) =>
                right.normalizedBM25Score - left.normalizedBM25Score
                || left.path.localeCompare(right.path)
            )
            .slice(0, safeLimit * Math.max(1, diaryNames.length));
        return {
            matched: files.length > 0,
            files,
            queryTokens: [...new Set(
                perDiaryResults.flatMap(item =>
                    item.result.queryTokens || []
                )
            )],
            matchedCount: perDiaryResults.reduce(
                (sum, item) =>
                    sum + (Number(item.result.matchedCount) || 0),
                0
            ),
            weightedQueryText,
            bm25Weight: sparseWeight,
            vectorWeight: 1 - sparseWeight
        };
    }

    async _getBM25RagCandidates(dbName, userContent, aiContent, limit, mode, queryVector, contextDiaryPrefixes = new Set(), requestCache = null, bm25Weight = 0.6) {
        // 虚拟联合索引的稀疏召回：各成员按自身语料统计归一化 BM25，
        // 再合并为一个候选池。最终 K、Rerank、Truncate 仍只在上层执行一次。
        if (Array.isArray(dbName)) {
            const diaryNames = [...new Set(dbName.map(name => String(name || '').trim()).filter(Boolean))];
            const perDiaryResults = await Promise.all(diaryNames.map(name =>
                this._getBM25RagCandidates(
                    name, userContent, aiContent, limit, mode, queryVector,
                    contextDiaryPrefixes, requestCache, bm25Weight
                )
            ));
            const merged = perDiaryResults.flatMap(result => result.results || []);
            const byChunk = new Map();
            for (const result of merged) {
                const key = result.chunkId || `${result.fullPath || result.sourceFile || ''}|${result.text || ''}`;
                const existing = byChunk.get(key);
                if (!existing || (result.score || 0) > (existing.score || 0)) byChunk.set(key, result);
            }
            const results = Array.from(byChunk.values())
                .sort((a, b) => (b.score || 0) - (a.score || 0))
                .slice(0, Math.max(1, parseInt(limit, 10) || 10));
            return {
                matched: results.length > 0,
                results,
                queryTokens: [...new Set(perDiaryResults.flatMap(result => result.queryTokens || []))],
                matchedCount: perDiaryResults.reduce((sum, result) => sum + (result.matchedCount || 0), 0),
                weightedQueryText: perDiaryResults[0]?.weightedQueryText || '',
                bm25Weight: Math.max(0, Math.min(1, Number(bm25Weight) || 0.6)),
                vectorWeight: 1 - Math.max(0, Math.min(1, Number(bm25Weight) || 0.6))
            };
        }

        const weightedQueryText = this._buildWeightedBM25QueryText(userContent, aiContent);
        const safeLimit = Math.max(1, parseInt(limit, 10) || 10);
        const sparseWeight = Math.max(0, Math.min(1, Number.isFinite(Number(bm25Weight)) ? Number(bm25Weight) : 0.6));
        const vectorWeight = 1 - sparseWeight;
        const bm25Candidates = await this.directDiaryTextProcessor.getBM25DiaryCandidates(
            dbName,
            weightedQueryText,
            safeLimit,
            mode
        );

        if (!bm25Candidates.matched || !Array.isArray(bm25Candidates.entries) || bm25Candidates.entries.length === 0) {
            return {
                matched: false,
                results: [],
                queryTokens: bm25Candidates.queryTokens || [],
                matchedCount: 0,
                weightedQueryText
            };
        }

        const maxBm25Score = bm25Candidates.entries.reduce((max, entry) => Math.max(max, entry.bm25Score || 0), 0) || 1;
        const scoreByPath = new Map();
        for (const entry of bm25Candidates.entries) {
            const relativePath = entry.relativePath || path.join(dbName, entry.file);
            scoreByPath.set(relativePath, {
                bm25Score: entry.bm25Score || 0,
                normalizedBM25Score: Math.min(1, (entry.bm25Score || 0) / maxBm25Score),
                matchText: entry.matchText || ''
            });
        }

        let chunks = [];
        try {
            chunks = await this._getChunksByFilePathsCached(Array.from(scoreByPath.keys()), requestCache);
        } catch (error) {
            console.warn(`[RAGDiaryPlugin] BM25 getChunksByFilePaths failed for "${dbName}":`, error.message);
            chunks = [];
        }

        let results = chunks.map(chunk => {
            const chunkPath = chunk.fullPath || chunk.sourceFile || '';
            const bm25Info = scoreByPath.get(chunkPath) || { bm25Score: 0, normalizedBM25Score: 0, matchText: '' };
            const vectorScore = queryVector && chunk.vector
                ? this.cosineSimilarity(queryVector, chunk.vector)
                : 0;
            const hybridScore = (bm25Info.normalizedBM25Score * sparseWeight) + (vectorScore * vectorWeight);

            return {
                ...chunk,
                score: hybridScore,
                original_score: vectorScore,
                bm25Score: bm25Info.bm25Score,
                normalizedBM25Score: bm25Info.normalizedBM25Score,
                bm25MatchText: bm25Info.matchText,
                source: mode === 'body' ? 'bm25_body' : 'bm25_tag'
            };
        });

        results = this._filterContextDuplicates(results, contextDiaryPrefixes);
        results.sort((a, b) => (b.score || 0) - (a.score || 0));

        return {
            matched: results.length > 0,
            results,
            queryTokens: bm25Candidates.queryTokens || [],
            matchedCount: bm25Candidates.matchedCount || results.length,
            weightedQueryText,
            bm25Weight: sparseWeight,
            vectorWeight
        };
    }

    /**
     * 解析全量召回专用的 ::Last 后缀。
     * 支持 ::Last（默认10）、::Last5、::Last20。
     * 仅由 <<...>> 与 {{...}} 两类全量召回入口调用。
     */
    _extractLastLimit(modifiers) {
        return this.directDiaryTextProcessor.extractLastLimit(modifiers);
    }

    /**
     * 获取指定日记本内最近创建/编辑的 N 个日记文件内容。
     * 排序依据为文件系统时间：max(mtimeMs, birthtimeMs, ctimeMs)，不读取文件名和内容做判定。
     */
    async getLastDiaryContent(characterName, limit = 10) {
        return this.directDiaryTextProcessor.getLastDiaryContent(characterName, limit);
    }

    _sigmoid(x) {
        return VectorMathUtils.sigmoid(x);
    }

    _extractTextFromContent(content) {
        return MessageContentUtils.extractTextFromContent(content);
    }

    _replaceTextInContent(content, replacer) {
        return MessageContentUtils.replaceTextInContent(content, replacer);
    }

    /**
     * 对消息数组执行 copy-on-write：只克隆即将修改的消息对象。
     * content 的文本替换由 MessageContentUtils 以纯函数方式返回新值，
     * 因此无需复制未修改的历史正文、多模态数据或 Base64 payload。
     */
    _cloneMessagesAtIndices(messages, indices = []) {
        const cloned = Array.isArray(messages) ? messages.slice() : [];
        for (const rawIndex of new Set(indices)) {
            const index = Number(rawIndex);
            if (
                Number.isInteger(index)
                && index >= 0
                && index < cloned.length
                && cloned[index]
                && typeof cloned[index] === 'object'
            ) {
                cloned[index] = { ...cloned[index] };
            }
        }
        return cloned;
    }

    /**
     * V3 动态参数计算：结合逻辑深度 (L)、共振 (R) 和语义宽度 (S)
     */
    async _calculateDynamicParams(queryVector, userText, aiText) {
        // 1. 基础 K 值计算 (基于文本长度)
        const userLen = userText ? userText.length : 0;
        let k_base = 3;
        if (userLen > 100) k_base = 6;
        else if (userLen > 30) k_base = 4;

        if (aiText) {
            const tokens = aiText.match(/[a-zA-Z0-9]+|[^\s\x00-\xff]/g) || [];
            const uniqueTokens = new Set(tokens).size;
            if (uniqueTokens > 100) k_base = Math.max(k_base, 6);
            else if (uniqueTokens > 40) k_base = Math.max(k_base, 4);
        }

        // 2. 获取 EPA 指标 (L, R)
        const epa = await this.vectorDBManager.getEPAAnalysis(queryVector);
        const L = epa.logicDepth;
        const R = epa.resonance;

        // 3. 获取语义宽度 (S)
        const S = this.contextVectorManager.computeSemanticWidth(queryVector);

        // 4. 计算动态 Beta (TagWeight)
        // β = σ(L · log(1 + R) - S · noise_penalty)
        const config = this.ragParams?.RAGDiaryPlugin || {};
        const noise_penalty = config.noise_penalty ?? 0.05;
        const betaInput = L * Math.log(1 + R + 1) - S * noise_penalty;
        const beta = this._sigmoid(betaInput);

        // 将 beta 映射到合理的 RAG 权重范围，例如 [0.05, 0.45]，默认基准 0.15
        const weightRange = config.tagWeightRange || [0.05, 0.45];
        const finalTagWeight = weightRange[0] + beta * (weightRange[1] - weightRange[0]);

        // 5. 计算动态 K
        // 逻辑越深(L)且共振越强(R)，说明信息量越大，需要更高的 K 来覆盖
        const kAdjustment = Math.round(L * 3 + Math.log1p(R) * 2);
        const finalK = Math.max(3, Math.min(10, k_base + kAdjustment));

        console.log(`[RAGDiaryPlugin][V3] L=${L.toFixed(3)}, R=${R.toFixed(3)}, S=${S.toFixed(3)} => Beta=${beta.toFixed(3)}, TagWeight=${finalTagWeight.toFixed(3)}, K=${finalK}`);

        // 6. 计算动态 Tag 截断比例 (Truncation Ratio)
        // 逻辑：逻辑越深(L)说明意图越明确，可以保留更多 Tag；语义宽度(S)越大说明噪音或干扰越多，应收紧截断。
        // 基础比例 0.6，范围 [0.5, 0.9] (调优：防止截断过于激进)
        let tagTruncationRatio = (config.tagTruncationBase ?? 0.6) + (L * 0.3) - (S * 0.2) + (Math.min(R, 1) * 0.1);
        const truncationRange = config.tagTruncationRange || [0.5, 0.9];
        tagTruncationRatio = Math.max(truncationRange[0], Math.min(truncationRange[1], tagTruncationRatio));

        return {
            k: finalK,
            tagWeight: finalTagWeight,
            tagTruncationRatio: tagTruncationRatio,
            metrics: { L, R, S, beta }
        };
    }

    _getFreshConversationKMultiplier() {
        const rawMultiplier = parseFloat(process.env.RAG_FRESH_CONVERSATION_K_MULTIPLIER);
        if (!Number.isFinite(rawMultiplier) || rawMultiplier <= 0) return 1.2;
        return rawMultiplier;
    }

    _applyFreshConversationKCompensation(baseK, assistantMessageCount, hasValidUserMessage) {
        const safeBaseK = Math.max(1, Math.round(Number(baseK) || 1));
        const isFreshConversationStart = hasValidUserMessage && assistantMessageCount < 2;

        if (!isFreshConversationStart) {
            return {
                k: safeBaseK,
                applied: false,
                multiplier: 1.0
            };
        }

        const multiplier = this._getFreshConversationKMultiplier();
        const compensatedK = Math.max(safeBaseK, Math.round(safeBaseK * multiplier));

        if (compensatedK > safeBaseK) {
            console.log(`[RAGDiaryPlugin] Fresh conversation K compensation: assistantCount=${assistantMessageCount}, K=${safeBaseK} -> ${compensatedK} (x${multiplier})`);
        }

        return {
            k: compensatedK,
            applied: compensatedK > safeBaseK,
            multiplier
        };
    }

    // 保留旧方法作为回退或基础参考
    _calculateDynamicK(userText, aiText = null) {
        const userLen = userText ? userText.length : 0;
        let k_user = 3;
        if (userLen > 100) k_user = 7;
        else if (userLen > 30) k_user = 5;
        if (!aiText) return k_user;
        const tokens = aiText.match(/[a-zA-Z0-9]+|[^\s\x00-\xff]/g) || [];
        const uniqueTokens = new Set(tokens).size;
        let k_ai = 3;
        if (uniqueTokens > 100) k_ai = 7;
        else if (uniqueTokens > 40) k_ai = 5;
        return Math.round((k_user + k_ai) / 2);
    }

    /**
     * 核心标签截断技术：规避尾部噪音
     * 基于动态比例保留最重要的标签
     */
    _truncateCoreTags(tags, ratio, metrics) {
        // 如果标签较少（<=5个），不进行截断，保留原始语义
        if (!tags || tags.length <= 5) return tags;

        // 动态计算保留数量，最小保留 5 个（除非原始数量不足）
        const targetCount = Math.max(5, Math.ceil(tags.length * ratio));
        const truncated = tags.slice(0, targetCount);

        if (truncated.length < tags.length) {
            console.log(`[RAGDiaryPlugin][Truncation] ${tags.length} -> ${truncated.length} tags (Ratio: ${ratio.toFixed(2)}, L:${(metrics?.L ?? 0).toFixed(2)}, S:${(metrics?.S ?? 0).toFixed(2)})`);
        }
        return truncated;
    }

    _stripHtml(html) {
        return TextSanitizer.stripHtml(html);
    }

    _stripEmoji(text) {
        return TextSanitizer.stripEmoji(text);
    }

    /**
     * 🌟 V3.7 新增：工具调用净化器 (Tool Call Sanitizer)
     * 移除 AI 工具调用的技术标记，防止其作为“英文偏好”噪音干扰向量搜索
     */
    _stripToolMarkers(text) {
        return TextSanitizer.stripToolMarkers(text);
    }

    /**
     * 移除系统追加在用户消息末尾的“系统通知”部分，避免将其混入向量化。
     */
    _stripSystemNotification(text) {
        return TextSanitizer.stripSystemNotification(text);
    }

    /**
     * 🌟 统一内容净化器 - 确保 RAGDiaryPlugin 和 messageProcessor 向量化请求完全一致
     * @param {string} content 原始文本
     * @param {string} role 角色 ('user' 或 'assistant')
     * @returns {string} 净化后的文本
     */
    sanitizeForEmbedding(content, role) {
        return TextSanitizer.sanitizeForEmbedding(content, role);
    }

    /**
     * 🌟 V4.1 新增：上下文日记去重 - 提取前缀索引
     * 扫描所有 assistant 消息中的 DailyNote create 工具调用，
     * 提取 Content 字段的前 80 个字符作为去重索引。
     * @param {Array} messages - 完整的消息数组
     * @returns {Set<string>} 去重前缀索引集合
     */
    _extractContextDiaryPrefixes(messages) {
        const prefixes = new Set();
        const PREFIX_LEN = 80;

        for (const msg of messages) {
            if (msg.role !== 'assistant') continue;

            const content = this._extractTextFromContent(msg.content);

            if (!content.includes('TOOL_REQUEST')) continue;

            // 匹配普通和 ESCAPE 形式的工具调用块。
            // ESCAPE 形式常见于工具调用 Content 内可能包含「始」/「末」时，
            // 例如：Content:「始ESCAPE」...「末」。
            const blockRegex = /(?:<<<\[?TOOL_REQUEST_ESCAPE\]?>>>([\s\S]*?)<<<\[?END_TOOL_REQUEST_ESCAPE\]?>>>|<<<\[?TOOL_REQUEST\]?>>>([\s\S]*?)<<<\[?END_TOOL_REQUEST\]?>>>)/gi;
            let blockMatch;
            while ((blockMatch = blockRegex.exec(content)) !== null) {
                const block = blockMatch[1] ?? blockMatch[2];

                // 这里只做最小识别：
                // 1. 已经位于 TOOL_REQUEST 块内；
                // 2. 块内包含 tool_name 与 DailyNote；
                // 3. 直接定位 Content 的前 80 个字符。
                // 不再解析 command，也不要求字段前必须有逗号或换行。
                const lowerBlock = block.toLowerCase();
                if (!lowerBlock.includes('tool_name')) continue;
                if (!lowerBlock.includes('dailynote')) continue;

                const extractContent = () => {
                    const markers = [
                        ['Content:「始ESCAPE」', '「末ESCAPE」'],
                        ['Content:「始」', '「末」'],
                        ['content:「始ESCAPE」', '「末ESCAPE」'],
                        ['content:「始」', '「末」']
                    ];

                    for (const [opening, closing] of markers) {
                        const start = block.indexOf(opening);
                        if (start === -1) continue;

                        const valueStart = start + opening.length;
                        const valueEnd = block.indexOf(closing, valueStart);
                        if (valueEnd === -1) continue;

                        return block.substring(valueStart, valueEnd).trim();
                    }

                    // 字段名大小写兼容，但仍保持简单的直接定位逻辑。
                    const contentLabelMatch = block.match(/content\s*:/i);
                    if (!contentLabelMatch) return '';

                    const tail = block.substring(contentLabelMatch.index + contentLabelMatch[0].length);
                    const escapedOpening = tail.indexOf('「始ESCAPE」');
                    if (escapedOpening !== -1) {
                        const valueStart = escapedOpening + '「始ESCAPE」'.length;
                        const valueEnd = tail.indexOf('「末ESCAPE」', valueStart);
                        return valueEnd === -1 ? '' : tail.substring(valueStart, valueEnd).trim();
                    }

                    const normalOpening = tail.indexOf('「始」');
                    if (normalOpening !== -1) {
                        const valueStart = normalOpening + '「始」'.length;
                        const valueEnd = tail.indexOf('「末」', valueStart);
                        return valueEnd === -1 ? '' : tail.substring(valueStart, valueEnd).trim();
                    }

                    return '';
                };

                const diaryContent = extractContent();
                if (diaryContent) {
                    const prefix = diaryContent.substring(0, PREFIX_LEN).trim();
                    if (prefix.length > 0) {
                        prefixes.add(prefix);
                    }
                }
            }
        }

        if (prefixes.size > 0) {
            console.log(`[RAGDiaryPlugin] 🧹 Context Dedup: 从上下文提取了 ${prefixes.size} 条日记写入前缀索引`);
        }
        return prefixes;
    }

    /**
     * 🌟 V4.1 新增：上下文日记去重 - 过滤已在上下文中的召回结果
     * @param {Array} results - RAG 搜索结果数组 [{text, score, ...}]
     * @param {Set<string>} prefixes - 上下文日记前缀索引
     * @returns {Array} 过滤后的结果
     */
    _filterContextDuplicates(results, prefixes) {
        if (!prefixes || prefixes.size === 0 || !results || results.length === 0) {
            return results;
        }

        const PREFIX_LEN = 80;
        const before = results.length;

        const filtered = results.filter(r => {
            if (!r.text) return true;

            // 日记条目格式:
            // "[2026-02-15] - 角色名\n[14:00]\n内容..."
            // 先跳过日期头。时间行不能无条件跳过：
            // DailyNote 会把 Content 以 [HH:mm] 开头的情况视为 AI 时间前缀，
            // 此时该时间本身就是 Content 的一部分；普通 Content 则会由 DailyNote
            // 自动追加一个独立时间行。因此下面同时比较两种正文视图。
            let body = r.text.trim();
            const headerMatch = body.match(/^\[\d{4}[-.]\d{2}[-.]\d{2}\]\s*-\s*.*?(?:\r?\n|$)/);
            if (headerMatch) {
                body = body.substring(headerMatch[0].length);
            }

            const resultBodies = [body];
            const timeHeaderMatch = body.match(/^\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s*(?:\r?\n|$)/);
            if (timeHeaderMatch) {
                resultBodies.push(body.substring(timeHeaderMatch[0].length));
            }

            const resultPrefixes = resultBodies
                .map(candidateBody => candidateBody.substring(0, PREFIX_LEN).trim())
                .filter(Boolean);
            if (resultPrefixes.length === 0) return true;

            // 前缀匹配：检查任一正文视图是否与任一上下文前缀相同
            for (const resultPrefix of resultPrefixes) {
                for (const ctxPrefix of prefixes) {
                    const compareLen = Math.min(resultPrefix.length, ctxPrefix.length);
                    if (compareLen > 10 && resultPrefix.substring(0, compareLen) === ctxPrefix.substring(0, compareLen)) {
                        return false; // 命中去重，过滤掉
                    }
                }
            }
            return true;
        });

        const removed = before - filtered.length;
        if (removed > 0) {
            console.log(`[RAGDiaryPlugin] 🧹 Context Dedup: 过滤了 ${removed} 条与上下文工具调用重复的召回结果`);
        }
        return filtered;
    }

    /**
     * 更精确的 Base64 检测函数
     * @param {string} str - 要检测的字符串
     * @returns {boolean} 是否可能是 Base64 数据
     */
    _isLikelyBase64(str) {
        return TextSanitizer.isLikelyBase64(str);
    }

    /**
     * 将 JSON 对象转换为 Markdown 文本，减少向量噪音
     * @param {any} obj - 要转换的对象
     * @param {number} depth - 当前递归深度
     * @returns {string}
     */
    _jsonToMarkdown(obj, depth = 0) {
        return TextSanitizer.jsonToMarkdown(obj, depth);
    }

    /**
     * 🌟 V4.2 新增：RoleValve 语义解析与逻辑判断
     * 基于上下文消息角色数量判断是否激活
     */
    _evaluateRoleValve(modifiers, messages) {
        if (!modifiers.includes('::RoleValve')) return true;

        const valveMatch = modifiers.match(/::RoleValve(@[\w|&@<>=!]+)/);
        if (!valveMatch) return true;

        const fullExpression = valveMatch[1];

        // 1. 统计各角色消息数量
        const counts = messages.reduce((acc, msg) => {
            let role = 'User';
            const rawRole = String(msg.role).toLowerCase();
            if (rawRole === 'assistant') role = 'Assistant';
            else if (rawRole === 'system') role = 'System';

            acc[role] = (acc[role] || 0) + 1;
            return acc;
        }, { User: 0, Assistant: 0, System: 0 });

        // 2. 解析与求值
        // 支持逻辑：& (AND), | (OR)
        // 优先级：单个条件 > & > |

        const evaluateCondition = (cond) => {
            const match = cond.trim().match(/^@?(User|Assistant|System)(?:([<>]=?|=)(\d+))?$/i);
            if (!match) return true;

            let [_, roleName, op, value] = match;
            roleName = roleName.charAt(0).toUpperCase() + roleName.slice(1).toLowerCase();
            const currentCount = counts[roleName] || 0;

            if (!op) return currentCount > 0;

            const targetValue = parseInt(value);
            switch (op) {
                case '<': return currentCount < targetValue;
                case '>': return currentCount > targetValue;
                case '<=': return currentCount <= targetValue;
                case '>=': return currentCount >= targetValue;
                case '=': return currentCount === targetValue;
                default: return true;
            }
        };

        // 处理 OR 组
        const orGroups = fullExpression.split('|');
        return orGroups.some(group => {
            // 处理 AND 组
            const andConditions = group.split('&');
            return andConditions.every(cond => evaluateCondition(cond));
        });
    }

    _isRagPlaceholderCarrierUserText(text) {
        const normalizedText = String(text || '');
        if (!normalizedText) return false;
        return isBetaSystemUserText(normalizedText) || isSystemNotificationText(normalizedText);
    }

    // processMessages 是 messagePreprocessor 的标准接口
    async processMessages(messages, pluginConfig) {
        const run = () => this.timelineProcessor.processMessages(
            messages,
            workingMessages => this._processMessagesWithMemoScope(workingMessages, pluginConfig),
            pluginConfig
        );
        return typeof this.vectorDBManager?.withMemoObservationScope === 'function'
            ? this.vectorDBManager.withMemoObservationScope(run)
            : run();
    }

    async _processMessagesWithMemoScope(messages, pluginConfig) {
        const signal = pluginConfig?.signal || null;
        const throwIfRagAborted = () => {
            if (signal?.aborted) {
                const abortErr = new Error('RAGDiaryPlugin preprocessing aborted');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
        };
        throwIfRagAborted();
        const ownedMemoObservations = new Set();
        let systemMessageTasks = [];
        try {
            // 📝 纯文本快速路径：
            // 当虚拟 system 消息仅包含 {{xx日记本}} / {{xx日记本::LastN}} / {{xx日记本::BM25}} 直接引入占位符时，
            // 直接由底层纯文本处理器接管，避免进入上下文向量更新、查询向量化、EPA/TagMemo 等语义管线。
            // ::BM25 与主 RAG 链路统一使用最新真实意图（含 TopicSponsor / CreateFlowlockTopic）
            // + sanitizeForEmbedding 净化后的文本，并在本请求内复用同一份解析结果。
            const directLatestUserMessage = resolveLatestIntentMessage(messages, {
                vcpIntentContext: pluginConfig?.vcpIntentContext || null,
                sanitize: this.sanitizeForEmbedding.bind(this)
            });
            const directTextResult = await this.directDiaryTextProcessor.tryProcessMessages(messages, {
                extractTextFromContent: this._extractTextFromContent.bind(this),
                replaceTextInContent: this._replaceTextInContent.bind(this),
                isVirtualSystemUser: this._isRagPlaceholderCarrierUserText.bind(this),
                sanitizedUserInput: directLatestUserMessage.sanitizedContent || '',
                evaluateRoleValve: this._evaluateRoleValve.bind(this),
                pushVcpInfo: this.pushVcpInfo
            });
            if (directTextResult.processed) {
                return directTextResult.messages;
            }

            const collectedAttachments = []; // 🌟 V7: 用于收集 ::Base64Memo 触发的附件

            // V3.0: 支持多system消息处理
            // 1. 识别所有需要处理的 system 消息（包括日记本、元思考和全局AIMemo开关）
            // 🧪 BETA: 同时支持 role==='user' 且以 [系统xxx] 开头的消息承载占位符
            //          目的是允许把日记本/元思考/AIMemo 占位符放在 user 楼层（例如系统提示注入或前置提示词）
            //          注意：识别为 BETA-system 的 user 消息将被同时排除在"真实用户查询"之外，避免污染向量化输入
            //
            // ✅ [系统通知] 作为独立 user 块时同样允许承载占位符。
            //    findLastRealUserMessage / sanitizeForEmbedding 仍会把它排除在真实用户查询之外，
            //    因此只恢复替换能力，不把通知内容混入向量化输入。
            const SYSTEM_PREFIX_REGEX = /^\s*\[系统[^\]]*\]/;
            const isRagPlaceholderCarrierUser = this._isRagPlaceholderCarrierUserText.bind(this);

            let isAIMemoLicensed = false; // <--- AIMemo许可证 [[AIMemo=True]] 检测标志
            const targetSystemMessageIndices = messages.reduce((acc, m, index) => {
                let isVirtualSystem = false;
                if (m.role === 'system') {
                    isVirtualSystem = true;
                } else if (m.role === 'user') {
                    // 🧪 BETA 通道：user 消息以 [系统xxx] 开头但不是 [系统通知]
                    const userText = this._extractTextFromContent(m.content);
                    if (isRagPlaceholderCarrierUser(userText)) {
                        isVirtualSystem = true;
                    }
                }

                if (isVirtualSystem) {
                    const text = this._extractTextFromContent(m.content);
                    if (!text) return acc;

                    // 检查全局 AIMemo 开关
                    if (text.includes('[[AIMemo=True]]')) {
                        isAIMemoLicensed = true;
                        console.log(`[RAGDiaryPlugin] AIMemo license [[AIMemo=True]] detected (role=${m.role}). ::AIMemo modifier is now active.`);
                    }

                    // 检查 RAG/Meta/AIMemo/冷知识库 占位符
                      if (/\[\[[^\]]*日记本[^\]]*\]\]|<<[^>]*日记本[^>]*>>|《《[^》]*日记本[^》]*》》|\{\{[^}]*日记本[^}]*\}\}|\[\[[^\]]*知识库[^\]]*\]\]|《《[^》]*知识库[^》]*》》|\[\[[^\]]*VCP元思考[^\]]*\]\]|\[\[AIMemo=True\]\]/.test(text)) {
                        if (!acc.includes(index)) {
                            acc.push(index);
                            if (m.role === 'user') {
                                const prefixSample = (text.match(SYSTEM_PREFIX_REGEX) || [''])[0].trim();
                                console.log(`[RAGDiaryPlugin] 🧪 [BETA] 在 user 消息 (index=${index}) 中识别到系统占位符承载体，前缀="${prefixSample}"`);
                            }
                        }
                    }
                }
                return acc;
            }, []);

            // 如果没有找到任何需要处理的 system 消息，则直接返回。
            // 常规对话/编程请求不消费历史上下文向量，因此不应扫描、哈希或模糊匹配整段历史。
            if (targetSystemMessageIndices.length === 0) {
                return messages;
            }

            // 2. 准备共享资源 (V3.3: 精准上下文提取；复用上方已解析的最新意图)
            // 仅排除意图自身下标（不改成 < index），保住 Flowlock 与 AA 委托的 30% AI 进展向量
            const lastUserMessage = directLatestUserMessage;
            const lastUserMessageIndex = lastUserMessage.index;
            const lastAiMessageIndex = messages.findLastIndex(
                (m, idx) => m.role === 'assistant' && idx !== lastUserMessageIndex
            );
            const assistantMessageCount = messages.filter(m => m.role === 'assistant').length;

            // 仅在确实存在 RAG / 记忆 / 元思考占位符时构建上下文向量。
            // CONTEXT_VECTOR_ALLOW_API_HISTORY=false 只禁止 API 请求，并不会自动省略缓存扫描，
            // 因此该门控必须放在调用方，才能让普通请求真正走零开销快速路径。
            throwIfRagAborted();
            const contextVectorsSnapshot = await this.contextVectorManager.updateContext(messages, {
                allowApi: this.contextVectorAllowApi,
                signal,
                resolvedLastIntentIndex: lastUserMessageIndex,
                resolvedLastAiIndex: lastAiMessageIndex
            });

            // V2 折叠同步同样只服务于记忆链路，避免普通请求重复扫描全部 assistant 历史。
            if (this.foldingStore) {
                this._syncContextToFoldingStore(messages);
            }

            let userContent = lastUserMessage.sanitizedContent || '';
            let aiContent = null;

            if (lastAiMessageIndex > -1) {
                const lastAiMessage = messages[lastAiMessageIndex];
                aiContent = this._extractTextFromContent(lastAiMessage.content);
            }

            // 🌟 新增：Time 语法新对话判定
            // 条件：存在有效用户发言，且当前上下文中的 assistant 消息数量小于 3
            // 含义：这通常代表一个较新的对话阶段，允许在 ::Time 模式下补充最近时间 chunk 以增强连续性
            const hasValidUserMessage = lastUserMessageIndex > -1 && !!userContent?.trim();
            const isFreshTimeConversationStart = hasValidUserMessage && assistantMessageCount < 3;

            // V3.1: userContent 已由 resolveLatestIntentMessage 通过统一 sanitizer 净化；
            // 这里仅保留 assistant 净化，避免重复处理并确保独立 [系统通知] 空块不会被误当作查询。
            // 🌟 V6: 解析并剥离 AI / 派工锚点 (Ghost Nodes)，使用 matchAll + Set 去重避免 /g lastIndex 残留
            const anchorRegex = /(?:\[@(!)?([^\]】]+)\]|【@(!)?([^\]】]+)】)/g;
            const hardTagSet = new Set();
            const softTagSet = new Set();
            const collectGhostAnchors = (text) => {
                if (!text || typeof text !== 'string') return;
                for (const anchorMatch of text.matchAll(anchorRegex)) {
                    const tagName = (anchorMatch[2] ?? anchorMatch[4]).trim();
                    if (Array.from(tagName).length > 25) continue; // 防幻觉截断
                    if (tagName === 'tag' || tagName === 'tag名称') continue; // 屏蔽示例标签
                    if (anchorMatch[1] || anchorMatch[3]) hardTagSet.add(tagName);
                    else softTagSet.add(tagName);
                }
            };

            if (aiContent) {
                collectGhostAnchors(aiContent);

                const originalAiContent = aiContent;
                aiContent = this.sanitizeForEmbedding(aiContent, 'assistant');
                if (originalAiContent.length !== aiContent.length) {
                    console.log('[RAGDiaryPlugin] AI content was sanitized (HTML + Emoji removed).');
                }
            }
            // 纯 AI 派工首轮 aiContent 为 null，仍需独立收集派工正文里的 Ghost 锚点（不参与重复向量化）
            if (lastUserMessage.source === 'plugin_intent') {
                collectGhostAnchors(lastUserMessage.rawContent);
            }
            const hardTagNames = Array.from(hardTagSet);
            const softTagNames = Array.from(softTagSet);

            // 准备幽灵节点（并发请求，提升速度）
            const [hardGhostObjects, softGhostObjects] = await Promise.all([
                this._resolveGhostAnchors(hardTagNames, true),
                this._resolveGhostAnchors(softTagNames, false)
            ]);
            const ghostTags = [...hardGhostObjects, ...softGhostObjects];

            // V3.5: 为 VCP Info 创建一个更清晰的组合查询字符串
            const combinedQueryForDisplay = aiContent
                ? `[AI]: ${aiContent}\n[User]: ${userContent}`
                : userContent;

            console.log(`[RAGDiaryPlugin] 🌟 恢复加权平均向量逻辑：分别向量化用户和AI意图...`);
            // 🌟 恢复加权平均逻辑，并支持从 rag_params 动态读取权重
            const config = this.ragParams?.RAGDiaryPlugin || {};
            const mainWeights = config.mainSearchWeights || [0.7, 0.3]; // 默认 用户0.7 : AI 0.3

            throwIfRagAborted();
            const [userVector, aiVector] = await Promise.all([
                userContent ? this.getSingleEmbeddingCached(userContent, { signal, contextRole: 'user' }) : Promise.resolve(null),
                aiContent ? this.getSingleEmbeddingCached(aiContent, { signal, contextRole: 'assistant' }) : Promise.resolve(null)
            ]);
            throwIfRagAborted();

            const queryVector = this._getWeightedAverageVector([userVector, aiVector], mainWeights);

            if (!queryVector) {
                // 检查是否是系统提示导致的空内容（这是正常情况）
                const isSystemPrompt = !userContent || userContent.length === 0;
                if (isSystemPrompt) {
                    console.log('[RAGDiaryPlugin] 检测到系统提示消息，无需向量化，跳过RAG处理。');
                } else {
                    console.error('[RAGDiaryPlugin] 查询向量化失败，跳过RAG处理。');
                    console.error('[RAGDiaryPlugin] userContent length:', userContent?.length);
                    console.error('[RAGDiaryPlugin] aiContent length:', aiContent?.length);
                }
                // 安全起见，移除所有占位符
                // 🧪 BETA: 使用 _replaceTextInContent 兼容 string / array / object 三种 content 形态
                //          （user 消息更可能是 array 形式的多模态 content）
                const newMessages = this._cloneMessagesAtIndices(
                    messages,
                    targetSystemMessageIndices
                );
                for (const index of targetSystemMessageIndices) {
                    newMessages[index].content = this._replaceTextInContent(
                        newMessages[index].content,
                        (text) => text
                            .replace(/\[\[[^\]]*日记本[^\]]*\]\]/g, '')
                            .replace(/<<[^>]*日记本[^>]*>>/g, '')
                            .replace(/《《[^》]*日记本[^》]*》》/g, '')
                            .replace(/\{\{[^}]*日记本[^}]*\}\}/g, '')
                            .replace(/\[\[[^\]]*知识库[^\]]*\]\]/g, '')
                            .replace(/《《[^》]*知识库[^》]*》》/g, '')
                            .replace(/\[\[VCP元思考[^\]]*\]\]/g, '')
                    );
                }
                return newMessages;
            }

            // 🌟 V3 增强：计算动态参数 (K, TagWeight)
            const dynamicParams = await this._calculateDynamicParams(queryVector, userContent, aiContent);

            // 🌟 新对话 K 补偿：当 assistant 块 < 2 时，适度放大所有后续 RAG K，补足全新对话早期背景
            const freshKCompensation = this._applyFreshConversationKCompensation(
                dynamicParams.k,
                assistantMessageCount,
                hasValidUserMessage
            );
            const effectiveDynamicK = freshKCompensation.k;

            // 🌟 Tagmemo V4: 获取上下文分段 (Segments)
            // 结合当前查询向量和历史主题分段，形成"霰弹枪"查询阵列
            const resolvedIndices = {
                resolvedLastIntentIndex: lastUserMessageIndex,
                resolvedLastAiIndex: lastAiMessageIndex
            };
            const historySegments = this.shotgunHistoryEnabled === false
                ? [] : this.contextVectorManager.segmentContext(
                    messages,
                    0.70,
                    contextVectorsSnapshot?.snapshotVectorByHash || null,
                    resolvedIndices
                );
            if (historySegments.length > 0) {
                console.log(`[RAGDiaryPlugin] Tagmemo V4: Detected ${historySegments.length} history segments.`);
            }

            // Time 语法只解析最新真实用户发言；不再读取 AI 输出中的时间范围词，避免 AI 叙述反向约束日记召回范围。
            const timeRanges = this.timeParser.parse(userContent || '');

            // 🌟 V4.1: 上下文日记去重 - 提取当前上下文中所有 DailyNote create 的 Content 前缀
            const contextDiaryPrefixes = this._extractContextDiaryPrefixes(messages);

            // 3. 循环处理每个识别到的 system 消息
            const newMessages = this._cloneMessagesAtIndices(
                messages,
                targetSystemMessageIndices
            );
            const globalProcessedDiaries = new Set(); // 在最外层维护一个 Set
            const requestCache = this._createRequestCache(); // 🌟 单轮请求级缓存：chunks/time/fullDoc/diaryScore/tagBoost
            requestCache.ownedMemoObservations = ownedMemoObservations;
            requestCache.signal = signal;
            requestCache.v3UserVector = userVector || null;
            requestCache.v3AiVector = aiVector || null;
            const parsedV3TagBoost = Number(dynamicParams?.tagWeight);
            requestCache.v3BaseTagBoost = Number.isFinite(parsedV3TagBoost) && parsedV3TagBoost >= 0
                ? parsedV3TagBoost
                : 0.459;
            requestCache.v3CoreTags = ghostTags;
            requestCache.v3HistoryAssistantVectors = Array.isArray(contextVectorsSnapshot?.historyAssistantVectors)
                ? contextVectorsSnapshot.historyAssistantVectors
                : [];
            const hasMetaThinkingV3Placeholder = targetSystemMessageIndices.some(index =>
                /\[\[VCP元思考[vV]3(?:\.\d+)?(?=$|[:\]\s])/.test(this._extractTextFromContent(messages[index].content))
            );
            const riverDiaryUseGroupFlags = new Set();
            let hasVectorDiaryPlaceholder = false;
            for (const index of targetSystemMessageIndices) {
                const sysText = this._extractTextFromContent(messages[index].content);
                for (const m of sysText.matchAll(/\[\[([^\]]*?)日记本([^\]]*?)\]\]|《《([^》]*?)日记本([^》]*?)》》/g)) {
                    const mods = m[2] ?? m[4] ?? '';
                    if (typeof this._evaluateRoleValve === 'function' && !this._evaluateRoleValve(mods, messages)) continue;
                    hasVectorDiaryPlaceholder = true;
                    if (isAIMemoLicensed && this._parseAIMemoModifier(mods).matched) continue;
                    const isGrp = /::Group(?=\s*(?:$|::|:))/i.test(mods);
                    riverDiaryUseGroupFlags.add(isGrp);
                }
            }
            requestCache.hasRiverMemoDiary = riverDiaryUseGroupFlags.size > 0;
            requestCache.riverDiaryUseGroupFlags = riverDiaryUseGroupFlags;
            requestCache.hasVectorDiaryPlaceholder = hasVectorDiaryPlaceholder;
            requestCache.v3HistorySegments = Array.isArray(historySegments) && historySegments.length > 0
                ? historySegments
                : (hasMetaThinkingV3Placeholder && typeof this.contextVectorManager?.segmentContext === 'function'
                    ? (this.contextVectorManager.segmentContext(
                        messages,
                        0.70,
                        contextVectorsSnapshot?.snapshotVectorByHash || null,
                        resolvedIndices
                    ) || [])
                    : []);
            if (this.riverThinkingConfig?.enabled && targetSystemMessageIndices.some(index =>
                /\[\[VCP元思考[^\]]*\]\]/.test(this._extractTextFromContent(messages[index].content))
            )) {
                const ready = [false, true].map(() => {
                    let resolve;
                    const promise = new Promise(done => { resolve = done; });
                    return { promise, resolve };
                });
                requestCache.riverThinking = {
                    config: this.riverThinkingConfig,
                    observations: [],
                    deferred: [],
                    ready
                };
            }
            // 🌟 优化：并发处理所有目标 system 消息，显著提升多日记本场景下的 Rerank 速度
            systemMessageTasks = targetSystemMessageIndices.map(async (index) => {
                throwIfRagAborted();
                console.log(`[RAGDiaryPlugin] Processing system message at index: ${index}`);
                const systemMessage = newMessages[index];

                // 调用新的辅助函数处理单个消息
                const processedContent = await this._processSingleSystemMessage(
                    this._extractTextFromContent(systemMessage.content),
                    queryVector,
                    userContent, // 传递 userContent 用于语义组和时间解析
                    aiContent, // 传递 aiContent 用于 AIMemo
                    combinedQueryForDisplay, // V3.5: 传递组合后的查询字符串用于广播
                    effectiveDynamicK,
                    timeRanges,
                    globalProcessedDiaries, // 传递全局 Set
                    isAIMemoLicensed, // 新增：AIMemo许可证
                    dynamicParams.tagWeight, // 🌟 传递动态 Tag 权重
                    dynamicParams.tagTruncationRatio, // 🌟 传递动态截断比例
                    dynamicParams.metrics, // 传递指标用于日志
                    historySegments, // 🌟 Tagmemo V4: 传递历史分段
                    contextDiaryPrefixes, // 🌟 V4.1: 传递上下文日记去重前缀
                    messages, // 🌟 V4.2: 传递完整消息用于 RoleValve
                    ghostTags, // 🌟 V6: 传递幽灵节点
                    collectedAttachments, // 🌟 V7: 传递附件收集器
                    isFreshTimeConversationStart, // 🌟 Time 新对话补充召回开关
                    requestCache, // 🌟 单轮请求级缓存
                    systemMessage.role === 'system' ? pluginConfig?.diaryDelta : null
                );

                newMessages[index].content = this._replaceTextInContent(
                    systemMessage.content,
                    () => processedContent
                );
            });
            // 元思考只等待同类查询的感应就绪，而非 RiverMemo 读出完成。
            // 独立快照只含日记任务，禁止元思考等待自身造成死锁。
            let deferredTasks = [];
            const diaryTasksSnapshot = Promise.allSettled(systemMessageTasks.slice());
            requestCache.v3DiaryTasksPromise = diaryTasksSnapshot;
            if (requestCache.riverThinking) {
                requestCache.riverThinking.diaryTasks = diaryTasksSnapshot;
                deferredTasks = requestCache.riverThinking.deferred.map(async task => ({
                    token: task.token,
                    result: await task.run()
                }));
                systemMessageTasks.push(...deferredTasks);
            }
            // ⚠️ 隐式时序契约：requestCache.riverThinking.deferred 与 requestCache.metaThinkingV3Tasks
            // 依赖 _processSingleSystemMessage 在首个 await 之前完成同步注册；禁止在其前置逻辑引入异步等待。
            const v3Tasks = Array.from(requestCache.metaThinkingV3Tasks.values(), async ({ token, run }) => ({
                token,
                result: await run()
            }));
            systemMessageTasks.push(...v3Tasks);
            await Promise.all(systemMessageTasks);

            if (requestCache.riverThinking) {
                const deferredResults = await Promise.all(deferredTasks);
                for (const { token, result } of deferredResults) {
                    for (const index of targetSystemMessageIndices) {
                        newMessages[index].content = this._replaceTextInContent(
                            newMessages[index].content,
                            text => text.replace(token, () => String(result.content || ''))
                        );
                    }
                }
            }

            // 同一配置只计算一次，但每个声明都在原承载消息内回填。
            throwIfRagAborted();
            for (const { token, result } of await Promise.all(v3Tasks)) {
                const formula = String(result?.content ?? '').trim();
                const emptyLine = formula ? null : new RegExp(
                    `(?:^|(?<=\\n))[ \\t]*${token}[ \\t]*(?:\\r?\\n|$)`, 'g'
                );
                for (const index of targetSystemMessageIndices) {
                    const message = newMessages[index];
                    if (!this._extractTextFromContent(message.content).includes(token)) continue;
                    message.content = this._replaceTextInContent(message.content, text =>
                        (emptyLine ? text.replace(emptyLine, '') : text).replaceAll(token, () => formula)
                    );
                }
            }

            // 🌟 V7: 处理收集到的多模态附件（支持超栈路径溯源、20MB硬上限与4MB自适应压缩紧邻注入）
            throwIfRagAborted();
            if (collectedAttachments.length > 0) {
                // 限制数量，优先最近的（collectedAttachments 是按召回顺序添加的，通常 RAG 结果已经按相关性/时间排序）
                const limit = parseInt(process.env.BASE64_MEMO_LIMIT) || this.ragParams?.RAGDiaryPlugin?.base64MemoLimit || 5;
                const uniqueAttachmentMap = new Map();
                for (const item of collectedAttachments) {
                    const entryObj = typeof item === 'string'
                        ? { url: item, sourcePath: '', diaryName: '' }
                        : (item && typeof item.url === 'string' ? item : null);
                    if (!entryObj || !entryObj.url) continue;
                    if (!uniqueAttachmentMap.has(entryObj.url)) {
                        uniqueAttachmentMap.set(entryObj.url, entryObj);
                    } else {
                        const existing = uniqueAttachmentMap.get(entryObj.url);
                        if (!existing.sourcePath && entryObj.sourcePath) existing.sourcePath = entryObj.sourcePath;
                        if (!existing.diaryName && entryObj.diaryName) existing.diaryName = entryObj.diaryName;
                    }
                }
                const uniqueAttachments = Array.from(uniqueAttachmentMap.values()).slice(0, limit);
                const resolvedAttachments = [];

                console.log(`[RAGDiaryPlugin] 🌟 V7: 开始处理 ${uniqueAttachments.length} 个多模态附件 (限制: ${limit})`);

                for (const item of uniqueAttachments) {
                    const fetched = await this._fetchAttachmentWithMeta(item.url);
                    if (fetched && fetched.dataUri) {
                        resolvedAttachments.push({
                            ...item,
                            ...fetched
                        });
                    }
                }

                if (resolvedAttachments.length > 0) {
                    // 找到第一个真实用户消息（跳过 V3 注入块与 BETA 虚拟系统 user 块）。若它此前未因占位符
                    // 处理而克隆，此处按需克隆（使用 includes 防止 V3 splice 后索引偏移漏克隆），保持输入 messages 完全不可变。
                    const firstUserIndex = newMessages.findIndex(m =>
                        m.role === 'user'
                        && !isMetaThinkingV3Message(m)
                        && !isBetaSystemUserText(this._extractTextFromContent(m.content))
                    );
                    if (firstUserIndex >= 0) {
                        if (messages.includes(newMessages[firstUserIndex])) {
                            newMessages[firstUserIndex] = {
                                ...newMessages[firstUserIndex]
                            };
                        }
                        const firstUserMsg = newMessages[firstUserIndex];

                        if (typeof firstUserMsg.content === 'string') {
                            firstUserMsg.content = [
                                { type: 'text', text: firstUserMsg.content }
                            ];
                        } else if (Array.isArray(firstUserMsg.content)) {
                            firstUserMsg.content = firstUserMsg.content.slice();
                        } else if (firstUserMsg.content && typeof firstUserMsg.content === 'object' && typeof firstUserMsg.content.text === 'string') {
                            firstUserMsg.content = [
                                { ...firstUserMsg.content, type: 'text' }
                            ];
                        } else {
                            firstUserMsg.content = [];
                        }

                        // 紧邻注入：每张召回附件前紧跟一条标明日记 file:/// 超栈来源路径与半句压缩情形的文本说明
                        const totalCount = resolvedAttachments.length;
                        resolvedAttachments.forEach((att, idx) => {
                            const sourceNote = AttachmentMemoUtils.formatAttachmentSourceNote({
                                sourcePath: att.sourcePath,
                                diaryName: att.diaryName,
                                compressed: att.compressed,
                                originalBytes: att.originalBytes,
                                finalBytes: att.finalBytes,
                                index: idx + 1,
                                total: totalCount
                            });
                            firstUserMsg.content.push({
                                type: 'text',
                                text: sourceNote
                            });
                            firstUserMsg.content.push({
                                type: 'image_url',
                                image_url: { url: att.dataUri }
                            });
                        });
                        console.log(`[RAGDiaryPlugin] 🌟 V7: 已向首条用户消息紧邻注入 ${resolvedAttachments.length} 个带日记溯源的多模态附件`);
                    }
                }
            }

            throwIfRagAborted();
            return newMessages;
        } catch (error) {
            if (error?.name === 'AbortError' || signal?.aborted) {
                throwIfRagAborted();
                throw error;
            }
            console.error('[RAGDiaryPlugin] processMessages 发生严重错误:', error);
            console.error('[RAGDiaryPlugin] Error stack:', error.stack);
            console.error('[RAGDiaryPlugin] Error name:', error.name);
            console.error('[RAGDiaryPlugin] Error message:', error.message);
            // 返回原始消息，移除占位符以避免二次错误
            // 🧪 BETA: 同时清理 BETA 占位符承载体与独立 [系统通知] 承载体。
            const safeMessages = Array.isArray(messages) ? messages.slice() : [];
            safeMessages.forEach((message, index) => {
                let shouldClean = message.role === 'system';
                if (!shouldClean && message.role === 'user') {
                    const text = this._extractTextFromContent(message.content);
                    if (this._isRagPlaceholderCarrierUserText(text)) {
                        shouldClean = true;
                    }
                }
                if (shouldClean) {
                    const clonedMessage = { ...message };
                    clonedMessage.content = this._replaceTextInContent(
                        message.content,
                        (text) => text
                            .replace(/\[\[[^\]]*日记本[^\]]*\]\]/g, '[RAG处理失败]')
                            .replace(/<<[^>]*日记本[^>]*>>/g, '[RAG处理失败]')
                            .replace(/《《[^》]*日记本[^》]*》》/g, '[RAG处理失败]')
                            .replace(/\{\{[^}]*日记本[^}]*\}\}/g, '[RAG处理失败]')
                            .replace(/\[\[[^\]]*知识库[^\]]*\]\]/g, '[冷知识库处理失败]')
                            .replace(/《《[^》]*知识库[^》]*》》/g, '[冷知识库处理失败]')
                            .replace(/\[\[VCP元思考[^\]]*\]\]/g, '')
                    );
                    safeMessages[index] = clonedMessage;
                }
            });
            return safeMessages;
        } finally {
            await Promise.allSettled(systemMessageTasks);
            for (const prepared of ownedMemoObservations) {
                this.vectorDBManager?.releaseMemoObservation?.(prepared);
            }
        }
    }

    // V3.0 新增: 处理单条 system 消息内容的辅助函数
    async _processSingleSystemMessage(content, queryVector, userContent, aiContent, combinedQueryForDisplay, dynamicK, timeRanges, processedDiaries, isAIMemoLicensed, dynamicTagWeight = 0.15, tagTruncationRatio = 0.5, metrics = {}, historySegments = [], contextDiaryPrefixes = new Set(), messages = [], ghostTags = [], collectedAttachments = [], isFreshTimeConversationStart = false, requestCache = null, diaryDelta = null) {
        if (!this.pushVcpInfo) {
            console.warn('[RAGDiaryPlugin] _processSingleSystemMessage: pushVcpInfo is null. Cannot broadcast RAG details.');
        }
        let processedContent = content;

        // 移除全局 AIMemo 开关占位符，因为它只作为许可证，不应出现在最终输出中
        processedContent = processedContent.replace(/\[\[AIMemo=True\]\]/g, '');

        const ragDeclarations = [...processedContent.matchAll(/\[\[([^\]]*?)日记本([^\]]*?)\]\]/g)];
        const fullTextDeclarations = [...processedContent.matchAll(/<<([^>]*?)日记本([^>]*?)>>/g)];
        const hybridDeclarations = [...processedContent.matchAll(/《《([^》]*?)日记本([^》]*?)》》/g)];
        const metaThinkingDeclarations = [...processedContent.matchAll(/\[\[VCP元思考(?![vV]3(?:\.\d+)?(?=$|[:\]\s]))([^\]]*?)\]\]/g)];
        const metaThinkingV3Declarations = [...processedContent.matchAll(/\[\[VCP元思考[vV]3(?:\.\d+)?(?=$|[:\]\s])([^\]]*?)\]\]/g)];
        const directDiariesDeclarations = [...processedContent.matchAll(/\{\{([^}]*?)日记本([^}]*?)\}\}/g)];
        // 🧊 冷知识库占位符：[[xx知识库]] 直接检索 / 《《xx知识库》》 门控检索。
        // "xx知识库日记本"是合法的日记本名称；宽松的知识库正则也会命中它，因此必须让日记本语法优先。
        // 例如 [[vcp知识库日记本]] 只能指向 dailynote/vcp知识库，不能再被解释为 knowledge/vcp。
        const isUnambiguousTdbDeclaration = (match) =>
            !this.tdbProcessor?.isDiaryPlaceholderAmbiguity(match[1], match[2]);
        const tdbDirectDeclarations = [...processedContent.matchAll(/\[\[([^\]]*?)知识库([^\]]*?)\]\]/g)]
            .filter(isUnambiguousTdbDeclaration);
        const tdbHybridDeclarations = [...processedContent.matchAll(/《《([^》]*?)知识库([^》]*?)》》/g)]
            .filter(isUnambiguousTdbDeclaration);
        console.log(`[RAGDiaryPlugin] Found ${directDiariesDeclarations.length} {{...}} declarations`);

        // --- 收集所有占位符处理任务：元思考 / RAG / AIMemo / 冷知识库 最后统一合并注入 ---
        const aiMemoRequests = [];
        const processingPromises = [];

        // --- 1. 处理 [[VCP元思考...]] 元思考链 ---
        // 🌟 性能优化：元思考不再阻塞后续日记/RAG任务收集，而是加入同一批 processingPromises 并发执行。
        for (const match of metaThinkingDeclarations) {
            const placeholder = match[0];
            const modifiersAndParams = match[1] || '';

            const runMetaThinking = async () => {
                // 静默处理元思考占位符

                // 解析参数：链名称和修饰符
                // 格式: [[VCP元思考:<链名称>::<修饰符>]]
                // 示例: [[VCP元思考:creative_writing::Group]]
                //      [[VCP元思考::Group]]  (使用默认链)
                //      [[VCP元思考::Auto::Group]]  (自动模式)

                let chainName = 'default';
                let useGroup = false;
                let isAutoMode = false;
                let autoThreshold = 0.65; // 默认自动切换阈值
                let autoWhitelist = null; // 🌟 auto 白名单
                let autoBlacklist = null; // 🌟 auto 黑名单

                // 分析修饰符字符串
                if (modifiersAndParams) {
                    // 移除开头的所有冒号，然后按 :: 分割
                    const parts = modifiersAndParams.replace(/^:+/, '').split('::').map(p => p.trim()).filter(Boolean);

                    for (const part of parts) {
                        const lowerPart = part.toLowerCase();

                        if (lowerPart.startsWith('auto')) {
                            isAutoMode = true;
                            // 🌟 新语法: auto[:阈值][:范围]
                            // 示例: auto:0.65:Coding,investigation (白名单)
                            //       auto:0.65:!disco (黑名单)
                            //       auto:!disco (黑名单+默认阈值)
                            const autoMatch = part.match(/^auto(?::([\d.]+))?(?::(.+))?$/i);
                            if (autoMatch) {
                                if (autoMatch[1]) {
                                    const parsedThreshold = parseFloat(autoMatch[1]);
                                    if (!isNaN(parsedThreshold)) {
                                        autoThreshold = parsedThreshold;
                                    }
                                }
                                if (autoMatch[2]) {
                                    const scopePart = autoMatch[2];
                                    if (scopePart.startsWith('!')) {
                                        autoBlacklist = scopePart.slice(1).split(',').map(s => s.trim()).filter(Boolean);
                                        console.log(`[RAGDiaryPlugin] Auto 黑名单: ${autoBlacklist.join(', ')}`);
                                    } else {
                                        autoWhitelist = scopePart.split(',').map(s => s.trim()).filter(Boolean);
                                        console.log(`[RAGDiaryPlugin] Auto 白名单: ${autoWhitelist.join(', ')}`);
                                    }
                                }
                            }
                            // 在自动模式下，链名称将由auto逻辑决定
                            chainName = 'default';
                        } else if (lowerPart === 'group') {
                            useGroup = true;
                        } else if (part) {
                            // 如果不是 Auto 模式，才接受指定的链名称
                            if (!isAutoMode) {
                                chainName = part;
                            }
                        }
                    }
                }

                // 参数已解析，开始处理

                try {
                    const metaResult = await this.metaThinkingManager.processMetaThinkingChain(
                        chainName,
                        queryVector,
                        userContent,
                        aiContent,
                        combinedQueryForDisplay,
                        null, // kSequence现在从JSON配置中获取，不再从占位符传递
                        useGroup,
                        isAutoMode,
                        autoThreshold,
                        autoWhitelist,
                        autoBlacklist,
                        requestCache?.riverThinking ? {
                            config: requestCache.riverThinking.config,
                            getObservation: async () => {
                                const thinking = requestCache.riverThinking;
                                await Promise.race([
                                    thinking.ready[Number(useGroup)].promise,
                                    thinking.diaryTasks
                                ]);
                                const eligible = thinking.observations
                                    .filter(entry => entry.useGroup === useGroup)
                                    .sort((a, b) => a.scope.localeCompare(b.scope));
                                return eligible[0]?.prepared || null;
                            },
                            searchNativeCandidates: async (diaryName, vector, options) =>
                                this.vectorDBManager.searchNativeDiaryCandidates(
                                    diaryName,
                                    vector,
                                    options
                                )
                        } : null
                    );

                    // 元思考链处理完成（静默），等待最后统一替换注入
                    return { placeholder, content: metaResult };
                } catch (error) {
                    console.error(`[RAGDiaryPlugin] 处理VCP元思考链时发生错误:`, error);
                    return {
                        placeholder,
                        content: `[VCP元思考链处理失败: ${error.message}]`
                    };
                }
            };
            if (requestCache?.riverThinking) {
                const token = `__VCP_META_PENDING_${crypto.randomUUID()}__`;
                processedContent = processedContent.replace(placeholder, () => token);
                requestCache.riverThinking.deferred.push({ token, run: runMetaThinking });
            } else {
                processingPromises.push(runMetaThinking());
            }
        }

        // --- 1b. 处理 [[VCP元思考V3...]]：延迟计算，原位回填 ---
        for (const match of metaThinkingV3Declarations) {
            const placeholder = match[0];
            const modifiersAndParams = match[1] || '';

            // 语法: [[VCP元思考V3]] | [[VCP元思考V3::Group]] | [[VCP元思考V3:希夷星池簇::Group]] | [[VCP元思考V3:星池A|星池B::Group]]
            let poolScope = '希夷星池簇';
            let useGroup = false;

            if (modifiersAndParams) {
                const parts = modifiersAndParams.replace(/^:+/, '').split('::').map(p => p.trim()).filter(Boolean);
                for (const part of parts) {
                    if (part.toLowerCase() === 'group') {
                        useGroup = true;
                    } else if (part) {
                        poolScope = part;
                    }
                }
            }
            const canonicalScope = typeof this.metaThinkingManager?._resolveV3StarPoolDiaries === 'function'
                ? this.metaThinkingManager._resolveV3StarPoolDiaries(poolScope).slice().sort().join('|')
                : poolScope;
            const v3TaskKey = `${canonicalScope}::${useGroup}`;

            const raceWithAbort = async (promise, sig) => {
                if (!sig) return promise;
                if (sig.aborted) {
                    const abortErr = new Error('RAGDiaryPlugin preprocessing aborted');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                let onAbort = null;
                try {
                    return await Promise.race([
                        promise,
                        new Promise((_, reject) => {
                            onAbort = () => {
                                const abortErr = new Error('RAGDiaryPlugin preprocessing aborted');
                                abortErr.name = 'AbortError';
                                reject(abortErr);
                            };
                            sig.addEventListener('abort', onAbort, { once: true });
                        })
                    ]);
                } finally {
                    if (onAbort) sig.removeEventListener('abort', onAbort);
                }
            };

            const runMetaThinkingV3 = async () => {
                const v3Signal = requestCache?.signal || null;
                try {
                    const v3Result = await this.metaThinkingManager.processMetaThinkingV3(
                        poolScope,
                        queryVector,
                        userContent,
                        aiContent,
                        combinedQueryForDisplay,
                        useGroup,
                        {
                            signal: v3Signal,
                            ...(requestCache?.riverThinking && requestCache?.riverDiaryUseGroupFlags?.has(Boolean(useGroup)) ? {
                                config: requestCache.riverThinking.config,
                                getObservation: async () => {
                                    const thinking = requestCache.riverThinking;
                                    await raceWithAbort(Promise.race([
                                        thinking.ready[Number(useGroup)].promise,
                                        thinking.diaryTasks
                                    ]), v3Signal);
                                    const eligible = thinking.observations
                                        .filter(entry => entry.useGroup === useGroup)
                                        .sort((a, b) => a.scope.localeCompare(b.scope));
                                    return eligible[0]?.prepared || null;
                                }
                            } : {}),
                            getActiveDiaryChunks: async () => {
                                const waitDiary = requestCache?.v3DiaryTasksPromise || requestCache?.riverThinking?.diaryTasks;
                                if (requestCache?.hasVectorDiaryPlaceholder && requestCache.metaThinkingV3Tasks instanceof Map && waitDiary) {
                                    await raceWithAbort(waitDiary, v3Signal);
                                }
                                return Array.isArray(requestCache?.v3ActiveDiaryChunks)
                                    ? requestCache.v3ActiveDiaryChunks
                                    : [];
                            },
                            userVector: requestCache?.v3UserVector || null,
                            aiVector: requestCache?.v3AiVector || null,
                            mainSearchWeights: Array.isArray(this.ragParams?.RAGDiaryPlugin?.mainSearchWeights)
                                ? this.ragParams.RAGDiaryPlugin.mainSearchWeights
                                : null,
                            baseTagBoost: requestCache?.v3BaseTagBoost,
                            coreTags: requestCache?.v3CoreTags,
                            historySegments: requestCache?.v3HistorySegments || [],
                            historyAssistantVectors: requestCache?.v3HistoryAssistantVectors || []
                        }
                    );
                    return { placeholder, content: v3Result };
                } catch (error) {
                    if (error?.name === 'AbortError' || v3Signal?.aborted) {
                        throw error;
                    }
                    console.error(`[RAGDiaryPlugin] 处理VCP元思考V3时发生错误:`, error);
                    return { placeholder, content: '' };
                }
            };

            if (requestCache?.metaThinkingV3Tasks instanceof Map) {
                let task = requestCache.metaThinkingV3Tasks.get(v3TaskKey);
                if (!task) {
                    task = { token: `__VCP_META_V3_PENDING_${crypto.randomUUID()}__`, run: runMetaThinkingV3 };
                    requestCache.metaThinkingV3Tasks.set(v3TaskKey, task);
                }
                processedContent = processedContent.replace(placeholder, () => task.token);
            } else {
                processingPromises.push(runMetaThinkingV3());
            }
        }

        // --- 1. 收集 [[...]] 中的 AIMemo 请求 ---
        for (const match of ragDeclarations) {
            const placeholder = match[0];
            const rawName = match[1];
            const modifiers = match[2] || '';

            // 🌟 V5: 解析聚合语法
            const aggregateInfo = this._parseAggregateSyntax(rawName, modifiers);

            if (aggregateInfo.isAggregate) {
                // --- 聚合模式 ---
                // 核心逻辑：只有在许可证存在的情况下，::AIMemo / ::AIMemo+ 才生效
                const aiMemoInfo = this._parseAIMemoModifier(modifiers);
                const shouldUseAIMemo = isAIMemoLicensed && aiMemoInfo.matched;
                const isAIMemoPlus = shouldUseAIMemo && aiMemoInfo.isPlus;
                const presetName = aiMemoInfo.presetName;

                // 🌟 V4.2: RoleValve 检查
                if (!this._evaluateRoleValve(modifiers, messages)) {
                    console.log(`[RAGDiaryPlugin] RoleValve blocked aggregate retrieval for: ${aggregateInfo.diaryNames.join('|')}`);
                    processingPromises.push(Promise.resolve({ placeholder, content: '' }));
                    continue;
                }

                if (shouldUseAIMemo) {
                    // AIMemo 聚合模式：将所有日记本名收集到 aiMemoRequests
                    console.log(`[RAGDiaryPlugin] 🌟 聚合AIMemo${isAIMemoPlus ? '+' : ''}模式: ${aggregateInfo.diaryNames.join(', ')}${presetName ? ` (预设: ${presetName})` : ''}`);
                    for (const name of aggregateInfo.diaryNames) {
                        if (!processedDiaries.has(name)) {
                            aiMemoRequests.push({ placeholder: placeholder, dbName: name, presetName, isPlus: isAIMemoPlus, modifiers });
                        }
                    }
                } else {
                    // 标准聚合 RAG
                    processingPromises.push((async () => {
                        try {
                            const retrievedContent = await this._processAggregateRetrieval({
                                diaryNames: aggregateInfo.diaryNames,
                                kMultiplier: aggregateInfo.kMultiplier,
                                modifiers, queryVector, userContent, aiContent, combinedQueryForDisplay,
                                dynamicK, timeRanges,
                                defaultTagWeight: dynamicTagWeight,
                                tagTruncationRatio: tagTruncationRatio,
                                metrics: metrics,
                                historySegments: historySegments,
                                processedDiaries: processedDiaries,
                                contextDiaryPrefixes, // 🌟 V4.1
                                ghostTags, // 🌟 修复 3：补齐漏传的幽灵节点参数！
                                collectedAttachments, // 🌟 V7
                                isFreshTimeConversationStart, // 🌟 Time 新对话补充召回
                                requestCache
                            });
                            return { placeholder, content: retrievedContent };
                        } catch (error) {
                            console.error(`[RAGDiaryPlugin] 聚合检索处理失败:`, error);
                            return { placeholder, content: `[聚合检索处理失败: ${error.message}]` };
                        }
                    })());
                }
                continue; // 聚合模式处理完毕，跳过下面的单日记本逻辑
            }

            // --- 单日记本模式（原有逻辑） ---
            const dbName = aggregateInfo.diaryNames[0];

            if (processedDiaries.has(dbName)) {
                console.warn(`[RAGDiaryPlugin] Detected circular reference to "${dbName}" in [[...]]. Skipping.`);
                processingPromises.push(Promise.resolve({ placeholder, content: `[检测到循环引用，已跳过"${dbName}日记本"的解析]` }));
                continue;
            }
            processedDiaries.add(dbName);

            // 核心逻辑：只有在许可证存在的情况下，::AIMemo / ::AIMemo+ 才生效
            const aiMemoInfo = this._parseAIMemoModifier(modifiers);
            const shouldUseAIMemo = isAIMemoLicensed && aiMemoInfo.matched;
            const isAIMemoPlus = shouldUseAIMemo && aiMemoInfo.isPlus;
            const presetName = aiMemoInfo.presetName;

            // 🌟 V4.2: RoleValve 检查
            if (!this._evaluateRoleValve(modifiers, messages)) {
                console.log(`[RAGDiaryPlugin] RoleValve blocked [[${dbName}]] retrieval.`);
                processingPromises.push(Promise.resolve({ placeholder, content: '' }));
                continue;
            }

            if (shouldUseAIMemo) {
                console.log(`[RAGDiaryPlugin] AIMemo${isAIMemoPlus ? '+' : ''} licensed and activated for "${dbName}"${presetName ? ` (预设: ${presetName})` : ''}. Overriding other RAG modes.`);
                aiMemoRequests.push({ placeholder, dbName, presetName, isPlus: isAIMemoPlus, modifiers });
            } else {
                // 标准 RAG 立即处理
                processingPromises.push((async () => {
                    try {
                        const retrievedContent = await this._processRAGPlaceholder({
                            dbName, modifiers, queryVector, userContent, aiContent, combinedQueryForDisplay,
                            dynamicK, timeRanges, allowTimeAndGroup: true,
                            defaultTagWeight: dynamicTagWeight, // 🌟 传入动态权重
                            tagTruncationRatio: tagTruncationRatio, // 🌟 传入截断比例
                            metrics: metrics,
                            historySegments: historySegments, // 🌟 传入历史分段
                            contextDiaryPrefixes, // 🌟 V4.1: 传入上下文日记去重前缀
                            ghostTags, // 🌟 V6: 传入幽灵节点
                            collectedAttachments, // 🌟 V7
                            isFreshTimeConversationStart, // 🌟 Time 新对话补充召回
                            requestCache
                        });
                        // Register only ordinary, role-approved single diaries; never parse scopes from chat.
                        if (diaryDelta && /^(?::\d+(?:\.\d+)?)?(?:::Truncate\d+(?:\.\d+)?)?$/.test(modifiers)) {
                            diaryDelta.record({ dbName, modifiers, queryVector, userContent, aiContent,
                                dynamicK, rendered: retrievedContent });
                        }
                        return { placeholder, content: retrievedContent };
                    } catch (error) {
                        console.error(`[RAGDiaryPlugin] 处理占位符时出错 (${dbName}):`, error);
                        return { placeholder, content: `[处理失败: ${error.message}]` };
                    }
                })());
            }
        }

        // --- 2. 准备 <<...>> RAG 全文检索任务 ---
        for (const match of fullTextDeclarations) {
            const placeholder = match[0];
            const dbName = match[1];
            const modifiers = match[2] || '';

            // 🌟 V4.2: RoleValve 检查 - 无论判定结果如何，都必须替换占位符
            if (!this._evaluateRoleValve(modifiers, messages)) {
                console.log(`[RAGDiaryPlugin] RoleValve blocked <<${dbName}>> retrieval.`);
                // 关键修复：将空内容加入处理队列，确保占位符被替换
                processingPromises.push(Promise.resolve({ placeholder, content: '' }));
                continue;
            }

            if (processedDiaries.has(dbName)) {
                console.warn(`[RAGDiaryPlugin] Detected circular reference to "${dbName}" in <<...>>. Skipping.`);
                processingPromises.push(Promise.resolve({ placeholder, content: `[检测到循环引用，已跳过"${dbName}日记本"的解析]` }));
                continue;
            }
            processedDiaries.add(dbName);

            const lastLimit = this._extractLastLimit(modifiers);

            // ✅ 新增：为<<>>模式生成缓存键
            const cacheKey = this._generateCacheKey({
                userContent,
                aiContent: aiContent || '',
                dbName,
                modifiers,
                dynamicK
            });

            // ✅ 尝试从缓存获取
            const cachedResult = this._getCachedResult(cacheKey);
            if (cachedResult) {
                processingPromises.push(Promise.resolve({ placeholder, content: cachedResult.content }));
                continue; // ⭐ 跳过后续的阈值判断和内容读取
            }

            processingPromises.push((async () => {
                const diaryConfig = this.ragConfig[dbName] || {};
                const localThreshold = diaryConfig.threshold || GLOBAL_SIMILARITY_THRESHOLD;
                const diarySimilarity = await this._getDiarySimilarityCached(dbName, queryVector, requestCache);
                if (!diarySimilarity) {
                    console.warn(`[RAGDiaryPlugin] Could not find cached vector for diary name: "${dbName}". Skipping.`);
                    const emptyResult = '';
                    this._setCachedResult(cacheKey, { content: emptyResult }); // ✅ 缓存空结果
                    return { placeholder, content: emptyResult };
                }

                const finalSimilarity = diarySimilarity.finalSimilarity;

                if (finalSimilarity >= localThreshold) {
                    // <<...>> 仅负责相似度触发/门控；门控通过后的文本读取统一复用 {{...}} 纯文本管线。
                    // 这样 <<xx日记本::LastN / ::RandomN / ::BM25 / ::BM25+>> 会自动继承
                    // DirectDiaryTextProcessor 中持续迭代的纯文本能力。
                    const directPlaceholder = `{{${dbName}日记本${modifiers}}}`;
                    const directContent = await this.directDiaryTextProcessor.processContent(directPlaceholder, {
                        processedDiaries: new Set(),
                        messages,
                        sanitizedUserInput: userContent,
                        evaluateRoleValve: this._evaluateRoleValve.bind(this),
                        pushVcpInfo: this.pushVcpInfo,
                        requestCache
                    });

                    // ✅ 缓存结果
                    this._setCachedResult(cacheKey, { content: directContent });
                    return { placeholder, content: directContent };
                }

                // ✅ 缓存空结果（阈值不匹配）
                const emptyResult = '';
                this._setCachedResult(cacheKey, { content: emptyResult });
                return { placeholder, content: emptyResult };
            })());
        }

        // --- 3. 收集 《《...》》 混合模式中的 AIMemo 请求 ---
        for (const match of hybridDeclarations) {
            const placeholder = match[0];
            const rawName = match[1];
            const modifiers = match[2] || '';

            // 🌟 V5: 解析聚合语法
            const aggregateInfo = this._parseAggregateSyntax(rawName, modifiers);

            if (aggregateInfo.isAggregate) {
                // --- 《《》》聚合模式 ---
                processingPromises.push((async () => {
                    try {
                        // 使用平均阈值进行相似度门控
                        const avgThreshold = this._getAverageThreshold(aggregateInfo.diaryNames);

                        // 计算聚合整体的相似度：取所有日记本的最大相似度
                        let maxSimilarity = 0;
                        // 🌟 V4.2: RoleValve 检查
                        if (!this._evaluateRoleValve(modifiers, messages)) {
                            console.log(`[RAGDiaryPlugin] RoleValve blocked hybrid aggregate retrieval for: ${aggregateInfo.diaryNames.join('|')}`);
                            return { placeholder, content: '' };
                        }

                        for (const name of aggregateInfo.diaryNames) {
                            try {
                                const diarySimilarity = await this._getDiarySimilarityCached(name, queryVector, requestCache);
                                if (diarySimilarity) {
                                    maxSimilarity = Math.max(maxSimilarity, diarySimilarity.finalSimilarity);
                                }
                            } catch (e) {
                                console.warn(`[RAGDiaryPlugin] 《《》》聚合阈值检查: "${name}" 向量获取失败, 跳过`);
                            }
                        }

                        if (maxSimilarity < avgThreshold) {
                            console.log(`[RAGDiaryPlugin] 《《》》聚合模式: 最高相似度 (${maxSimilarity.toFixed(4)}) 低于平均阈值 (${avgThreshold.toFixed(4)})，跳过`);
                            return { placeholder, content: '' };
                        }

                        // 🌟 解析 Truncate 阈值并应用到聚合判断
                        const truncateThreshold = this._extractTruncateThreshold(modifiers);
                        if (truncateThreshold > 0 && maxSimilarity < truncateThreshold) {
                            console.log(`[RAGDiaryPlugin] 《《》》聚合模式: 最高相似度 (${maxSimilarity.toFixed(4)}) 低于 Truncate 阈值 (${truncateThreshold.toFixed(4)})，跳过召回`);
                            return { placeholder, content: '' };
                        }

                        console.log(`[RAGDiaryPlugin] 🌟 《《》》聚合模式: 通过阈值 (${maxSimilarity.toFixed(4)} >= ${Math.max(avgThreshold, truncateThreshold).toFixed(4)})，开始检索...`);

                        // AIMemo 检查
                        const aiMemoInfo = this._parseAIMemoModifier(modifiers);
                        const shouldUseAIMemo = isAIMemoLicensed && aiMemoInfo.matched;
                        const isAIMemoPlus = shouldUseAIMemo && aiMemoInfo.isPlus;
                        const presetName = aiMemoInfo.presetName;

                        if (shouldUseAIMemo) {
                            console.log(`[RAGDiaryPlugin] 🌟 《《》》聚合AIMemo${isAIMemoPlus ? '+' : ''}模式: ${aggregateInfo.diaryNames.join(', ')}${presetName ? ` (预设: ${presetName})` : ''}`);
                            for (const name of aggregateInfo.diaryNames) {
                                if (!processedDiaries.has(name)) {
                                    aiMemoRequests.push({ placeholder: placeholder, dbName: name, presetName, isPlus: isAIMemoPlus, modifiers });
                                }
                            }
                            return { placeholder, content: '' };
                        }

                        // 标准聚合 RAG
                        const retrievedContent = await this._processAggregateRetrieval({
                            diaryNames: aggregateInfo.diaryNames,
                            kMultiplier: aggregateInfo.kMultiplier,
                            modifiers, queryVector, userContent, aiContent, combinedQueryForDisplay,
                            dynamicK, timeRanges,
                            defaultTagWeight: dynamicTagWeight,
                            tagTruncationRatio: tagTruncationRatio,
                            metrics: metrics,
                            historySegments: historySegments,
                            processedDiaries: processedDiaries,
                            contextDiaryPrefixes, // 🌟 V4.1
                            ghostTags, // 🌟 修复 3：补齐漏传的幽灵节点参数！
                            collectedAttachments, // 🌟 V7
                            isFreshTimeConversationStart, // 🌟 Time 新对话补充召回
                            requestCache
                        });
                        return { placeholder, content: retrievedContent };
                    } catch (error) {
                        console.error(`[RAGDiaryPlugin] 《《》》聚合检索处理失败:`, error);
                        return { placeholder, content: `[聚合检索处理失败: ${error.message}]` };
                    }
                })());
                continue; // 聚合模式处理完毕
            }

            // --- 单日记本模式（原有逻辑） ---
            const dbName = aggregateInfo.diaryNames[0];

            if (processedDiaries.has(dbName)) {
                console.warn(`[RAGDiaryPlugin] Detected circular reference to "${dbName}" in 《《...》》. Skipping.`);
                processingPromises.push(Promise.resolve({ placeholder, content: `[检测到循环引用，已跳过"${dbName}日记本"的解析]` }));
                continue;
            }
            processedDiaries.add(dbName);

            // ✅ 新增：为《《》》模式生成缓存键
            const cacheKey = this._generateCacheKey({
                userContent,
                aiContent: aiContent || '',
                dbName,
                modifiers,
                dynamicK
            });

            // ✅ 尝试从缓存获取
            const cachedResult = requestCache?.riverThinking && /::RiverMemo(?=(?::\d+(?:\.\d+)?)?(?:$|::))/i.test(modifiers)
                ? null : this._getCachedResult(cacheKey);
            if (cachedResult) {
                if (Array.isArray(requestCache?.v3ActiveDiaryChunks) && Array.isArray(cachedResult.v3ActiveDiaryChunks) && cachedResult.v3ActiveDiaryChunks.length > 0) {
                    requestCache.v3ActiveDiaryChunks.push(...cachedResult.v3ActiveDiaryChunks);
                }
                processingPromises.push(Promise.resolve({ placeholder, content: cachedResult.content }));
                continue; // ⭐ 跳过后续的阈值判断
            }

            processingPromises.push((async () => {
                try {
                    const diaryConfig = this.ragConfig[dbName] || {};
                    const localThreshold = diaryConfig.threshold || GLOBAL_SIMILARITY_THRESHOLD;
                    const diarySimilarity = await this._getDiarySimilarityCached(dbName, queryVector, requestCache);
                    if (!diarySimilarity) {
                        console.warn(`[RAGDiaryPlugin] Could not find cached vector for diary name: "${dbName}". Skipping.`);
                        const emptyResult = '';
                        this._setCachedResult(cacheKey, { content: emptyResult });
                        return { placeholder, content: emptyResult };
                    }

                    const finalSimilarity = diarySimilarity.finalSimilarity;

                    // 🌟 解析 Truncate 阈值
                    const truncateThreshold = this._extractTruncateThreshold(modifiers);

                    if (finalSimilarity >= localThreshold && finalSimilarity >= truncateThreshold) {
                        // 核心逻辑：只有在许可证存在的情况下，::AIMemo / ::AIMemo+ 才生效
                        const aiMemoInfo = this._parseAIMemoModifier(modifiers);
                        const shouldUseAIMemo = isAIMemoLicensed && aiMemoInfo.matched;
                        const isAIMemoPlus = shouldUseAIMemo && aiMemoInfo.isPlus;
                        const presetName = aiMemoInfo.presetName;

                        // 🌟 V4.2: RoleValve 检查
                        if (!this._evaluateRoleValve(modifiers, messages)) {
                            console.log(`[RAGDiaryPlugin] RoleValve blocked hybrid [[${dbName}]] retrieval (threshold met).`);
                            return { placeholder, content: '' };
                        }

                        if (shouldUseAIMemo) {
                            console.log(`[RAGDiaryPlugin] AIMemo${isAIMemoPlus ? '+' : ''} licensed and activated for "${dbName}" in hybrid mode${presetName ? ` (预设: ${presetName})` : ''}. Similarity: ${finalSimilarity.toFixed(4)} >= ${localThreshold}`);
                            // ✅ 修复：只有在阈值匹配时才收集 AIMemo 请求
                            aiMemoRequests.push({ placeholder, dbName, presetName, isPlus: isAIMemoPlus, modifiers });
                            return { placeholder, content: '' }; // ⚠️ AIMemo不缓存，因为聚合处理
                        } else {
                            // ✅ 混合模式也传递TagMemo参数，并收集同轮个人记忆桥快照存入外层缓存
                            const hybridV3Chunks = [];
                            const retrievedContent = await this._processRAGPlaceholder({
                                dbName, modifiers, queryVector, userContent, aiContent, combinedQueryForDisplay,
                                dynamicK, timeRanges, allowTimeAndGroup: true,
                                defaultTagWeight: dynamicTagWeight, // 🌟 传入动态权重
                                tagTruncationRatio: tagTruncationRatio, // 🌟 传入截断比例
                                metrics: metrics,
                                historySegments: historySegments, // 🌟 传入历史分段
                                contextDiaryPrefixes, // 🌟 V4.1: 传入上下文日记去重前缀
                                ghostTags, // 🌟 V6: 传入幽灵节点
                                collectedAttachments, // 🌟 V7
                                isFreshTimeConversationStart, // 🌟 Time 新对话补充召回
                                requestCache,
                                v3DiaryChunksOut: hybridV3Chunks
                            });

                            // ✅ 缓存结果（保留 v3ActiveDiaryChunks 供外层缓存命中时回灌 V3 记忆桥）
                            this._setCachedResult(cacheKey, {
                                content: retrievedContent,
                                v3ActiveDiaryChunks: hybridV3Chunks
                            });
                            return { placeholder, content: retrievedContent };
                        }
                    } else {
                        // ✅ 修复：阈值不匹配时，即使有 ::AIMemo 修饰符也不处理
                        console.log(`[RAGDiaryPlugin] "${dbName}" similarity (${finalSimilarity.toFixed(4)}) below threshold (${localThreshold}). Skipping ${modifiers.includes('::AIMemo') ? 'AIMemo' : 'RAG'}.`);
                        const emptyResult = '';
                        this._setCachedResult(cacheKey, { content: emptyResult }); // ✅ 缓存空结果
                        return { placeholder, content: emptyResult };
                    }
                } catch (error) {
                    console.error(`[RAGDiaryPlugin] 处理混合模式占位符时出错 (${dbName}):`, error);
                    const errorResult = `[处理失败: ${error.message}]`;
                    this._setCachedResult(cacheKey, { content: errorResult }); // ✅ 缓存错误结果
                    return { placeholder, content: errorResult };
                }
            })());
        }

        // --- 4. 聚合处理所有 AIMemo / AIMemo+ 请求 ---
        if (aiMemoRequests.length > 0) {
            console.log(`[RAGDiaryPlugin] 检测到 ${aiMemoRequests.length} 个 AIMemo 请求，开始聚合处理...`);

            if (!this.aiMemoHandler) {
                console.error(`[RAGDiaryPlugin] AIMemoHandler未初始化`);
                aiMemoRequests.forEach(req => {
                    processingPromises.push(Promise.resolve({
                        placeholder: req.placeholder,
                        content: '[AIMemo功能未初始化，请检查配置]'
                    }));
                });
            } else {
                // 按 isPlus 分组：Plus 复用后缀候选或 RiverMemo 初筛，标准模式走整本日记。
                const plusRequests = aiMemoRequests.filter(r => r.isPlus);
                const normalRequests = aiMemoRequests.filter(r => !r.isPlus);

                const runGroup = async (group, isPlus) => {
                    if (group.length === 0) return;
                    const dbNames = group.map(r => r.dbName);
                    const presetName = group[0].presetName;
                    const label = isPlus ? 'AIMemo+' : 'AIMemo';
                    console.log(`[RAGDiaryPlugin] ${label} 聚合处理日记本: ${dbNames.join(', ')}${presetName ? ` (预设: ${presetName})` : ''}`);

                    try {
                        let aggregatedResult;
                        if (isPlus) {
                            const sourceFiles = await this._collectAIMemoPlusSourceFiles(group, {
                                queryVector, userContent, aiContent, combinedQueryForDisplay,
                                dynamicK, timeRanges,
                                defaultTagWeight: dynamicTagWeight,
                                tagTruncationRatio,
                                metrics,
                                historySegments,
                                contextDiaryPrefixes,
                                ghostTags,
                                collectedAttachments,
                                isFreshTimeConversationStart,
                                requestCache
                            });

                            aggregatedResult = await this.aiMemoHandler.processAIMemoPlusAggregated(
                                dbNames, userContent, aiContent, combinedQueryForDisplay, presetName,
                                {
                                    queryVector,
                                    baseK: dynamicK,
                                    tagWeight: dynamicTagWeight,
                                    tagTruncationRatio,
                                    metrics,
                                    ghostTags,
                                    sourceFiles,
                                    cacheSalt: group.map(req => `${req.dbName}:${req.modifiers || ''}`).sort().join('|')
                                }
                            );
                        } else {
                            aggregatedResult = await this.aiMemoHandler.processAIMemoAggregated(
                                dbNames, userContent, aiContent, combinedQueryForDisplay, presetName
                            );
                        }

                        // 🌟 按 placeholder 去重：聚合 AIMemo 已将所有子日记本合并成一份递归总结，
                        // 同一个聚合占位符（如 [[A|B日记本::AIMemo]]）会拆成多个 dbName 请求，
                        // 但只对应一个 placeholder，必须只生成一次替换结果，否则 replace 会因占位符
                        // 已被首次替换吃掉而抛出 "Placeholder not found" 告警。
                        const uniquePlaceholders = [];
                        const seenPlaceholders = new Set();
                        for (const req of group) {
                            if (!seenPlaceholders.has(req.placeholder)) {
                                seenPlaceholders.add(req.placeholder);
                                uniquePlaceholders.push(req.placeholder);
                            }
                        }

                        // 第一个唯一占位符返回完整结果，后续唯一占位符返回引用提示
                        uniquePlaceholders.forEach((placeholder, index) => {
                            if (index === 0) {
                                processingPromises.push(Promise.resolve({
                                    placeholder,
                                    content: aggregatedResult
                                }));
                            } else {
                                processingPromises.push(Promise.resolve({
                                    placeholder,
                                    content: `[${label}语义推理检索模式] 检索结果已在"${dbNames[0]}"日记本中合并展示，本次为跨库联合检索。`
                                }));
                            }
                        });
                    } catch (error) {
                        console.error(`[RAGDiaryPlugin] ${label} 聚合处理失败:`, error?.message || error);
                        if (error?.stack) console.error(`[RAGDiaryPlugin] Stack:`, error.stack);
                        // 🌟 错误路径同样按 placeholder 去重
                        const seenErrPlaceholders = new Set();
                        for (const req of group) {
                            if (seenErrPlaceholders.has(req.placeholder)) continue;
                            seenErrPlaceholders.add(req.placeholder);
                            processingPromises.push(Promise.resolve({
                                placeholder: req.placeholder,
                                content: `[${label}处理失败: ${error?.message || '未知错误'}]`
                            }));
                        }
                    }
                };

                // 两组并行执行（互不影响）
                await Promise.all([
                    runGroup(plusRequests, true),
                    runGroup(normalRequests, false)
                ]);
            }
        }

        // --- 5. 处理 {{...日记本}} 直接引入模式 ---
        // 注意：仅 {{...}} 的场景已在 processMessages 顶部由 DirectDiaryTextProcessor 快速路径接管，
        // 不会进入向量化流程。这里保留混合占位符场景下的兼容处理（例如同一 system 同时含 [[...]] 与 {{...}}）。
        for (const match of directDiariesDeclarations) {
            const placeholder = match[0];
            const dbName = (match[1] || '').trim();
            const modifiers = match[2] || '';

            processingPromises.push((async () => {
                const content = await this.directDiaryTextProcessor.processContent(placeholder, {
                    processedDiaries,
                    messages,
                    sanitizedUserInput: userContent,
                    evaluateRoleValve: this._evaluateRoleValve.bind(this),
                    pushVcpInfo: this.pushVcpInfo,
                    requestCache
                });
                return { placeholder, content };
            })());
        }

        // --- 6. 🧊 处理冷知识库占位符 [[xx知识库]] / 《《xx知识库》》 ---
        // 复用 host 的向量化 / Rerank / VCPInfo 广播能力；VCPInfo 沿用 RAG_RETRIEVAL_DETAILS 格式（前端二次兼容）。
        if (this.tdbProcessor && this.tdbProcessor.isEnabled()) {
            // 6.1 [[xx知识库]] 直接检索
            for (const match of tdbDirectDeclarations) {
                const placeholder = match[0];
                const rawName = match[1];
                const modifiers = match[2] || '';
                processingPromises.push((async () => {
                    try {
                        const content = await this.tdbProcessor.processDirect(
                            rawName, modifiers, queryVector, combinedQueryForDisplay, dynamicK
                        );
                        return { placeholder, content };
                    } catch (error) {
                        console.error(`[RAGDiaryPlugin] 冷知识库 [[${rawName}知识库]] 处理失败:`, error);
                        return { placeholder, content: `[冷知识库检索失败: ${error.message}]` };
                    }
                })());
            }

            // 6.2 《《xx知识库》》 门控检索
            for (const match of tdbHybridDeclarations) {
                const placeholder = match[0];
                const rawName = match[1];
                const modifiers = match[2] || '';
                processingPromises.push((async () => {
                    try {
                        const content = await this.tdbProcessor.processHybrid(
                            rawName, modifiers, queryVector, combinedQueryForDisplay, dynamicK
                        );
                        return { placeholder, content };
                    } catch (error) {
                        console.error(`[RAGDiaryPlugin] 冷知识库 《《${rawName}知识库》》 处理失败:`, error);
                        return { placeholder, content: `[冷知识库检索失败: ${error.message}]` };
                    }
                })());
            }
        } else if (tdbDirectDeclarations.length > 0 || tdbHybridDeclarations.length > 0) {
            // 未启用冷知识库时，安全移除占位符避免残留
            console.warn('[RAGDiaryPlugin] 检测到知识库占位符，但 TDB 冷知识库未启用，将清空占位符。');
            for (const match of [...tdbDirectDeclarations, ...tdbHybridDeclarations]) {
                processingPromises.push(Promise.resolve({ placeholder: match[0], content: '' }));
            }
        }

        // --- 执行所有任务并替换内容 ---
        console.log(`[RAGDiaryPlugin] Total processing promises: ${processingPromises.length}`);
        const results = await Promise.all(processingPromises);
        console.log(`[RAGDiaryPlugin] Total results to replace: ${results.length}`);

        for (const result of results) {
            const placeholder = typeof result?.placeholder === 'string' ? result.placeholder : '';
            const replacementContent = result?.content === undefined || result?.content === null
                ? ''
                : String(result.content);

            const beforeLength = processedContent.length;
            processedContent = processedContent.replace(placeholder, () => replacementContent);
            const afterLength = processedContent.length;

            if (beforeLength === afterLength && placeholder.length > 0) {
                console.warn(`[RAGDiaryPlugin] ⚠️ Placeholder not found in content: "${placeholder.substring(0, 50)}..."`);
            } else {
                console.log(`[RAGDiaryPlugin] ✓ Replaced placeholder: "${placeholder.substring(0, 50)}..." with ${replacementContent.length} chars`);
            }
        }

        return processedContent;
    }

    _extractTruncateThreshold(modifiers) {
        if (!modifiers) return 0;
        const truncateMatch = modifiers.match(/::Truncate(\d+\.?\d*)/);
        return truncateMatch ? parseFloat(truncateMatch[1]) : 0;
    }

    _extractBM25Weight(modifiers) {
        if (!modifiers || typeof modifiers !== 'string') return 0.6;
        const bm25WeightMatch = modifiers.match(/::BM25\+?(\d*\.?\d+)?(?=$|::|[^\d.])/i);
        if (!bm25WeightMatch || bm25WeightMatch[1] === undefined) return 0.6;

        const parsedWeight = parseFloat(bm25WeightMatch[1]);
        if (!Number.isFinite(parsedWeight)) return 0.6;
        return Math.max(0, Math.min(1, parsedWeight));
    }

    // ::TimeDecay 是独立修饰符，不能被识别为 ::Time
    _hasTimeModifier(modifiers) {
        return typeof modifiers === 'string'
            && /::Time(?!Decay)(?:\d*\.?\d+)?(?=$|::|[^\d.])/i.test(modifiers);
    }

    _extractTimeRatio(modifiers) {
        if (!modifiers || typeof modifiers !== 'string') return 0.2;
        const timeRatioMatch = modifiers.match(/::Time(?!Decay)(\d*\.?\d+)?(?=$|::|[^\d.])/i);
        if (!timeRatioMatch || timeRatioMatch[1] === undefined) return 0.2;

        const parsedRatio = parseFloat(timeRatioMatch[1]);
        if (!Number.isFinite(parsedRatio)) return 0.2;
        return Math.max(0, Math.min(1, parsedRatio));
    }

    /**
     * 显式 Jev 优先于 Rerank；所有选项均为请求局部值，禁止修改共享配置。
     * 支持命名热加载预设 ::Jev:presetName+alpha（读取 JevRerankPresets/<name>.txt）
     * 与历史数字槽 ::Jev1~4+alpha（读取环境变量 JevRerankPrompt1~4）。
     */
    _parseRerankModifiers(modifiers = '') {
        const jevMatch = modifiers.match(/::Jev(?:([1-4])|:([A-Za-z_][\w-]{0,47}))?(\+(?:\d*\.?\d+)?)?(?=$|::|:\d+(?:\.\d+)?(?=$|::))/i);
        const rerankMatch = modifiers.match(/::Rerank(\+(?:\d*\.?\d+)?)?(?=$|::|:\d+(?:\.\d+)?(?=$|::))/i);
        const match = jevMatch || rerankMatch;
        const numericPreset = jevMatch?.[1] || null;
        const namedPreset = jevMatch?.[2] || null;
        const plus = jevMatch ? jevMatch[3] : rerankMatch?.[1];
        const useJev = !!jevMatch || this.rerankConfig.useJev === true;
        const preset = namedPreset || numericPreset || null;
        const configuredPrompt = namedPreset
            ? RAGConfigManager.loadNamedJevPreset(this, namedPreset)
            : (numericPreset ? this.rerankConfig.jevPrompts?.[numericPreset] : null);
        return {
            useRerank: !!match,
            useRerankPlus: !!plus,
            autoRrfAlpha: plus === '+',
            rrfAlpha: plus ? (plus.length > 1
                ? Math.max(0, Math.min(1, Number(plus.slice(1)))) : 0.5) : null,
            useJev,
            jevPreset: preset,
            jevPrompt: configuredPrompt || this.rerankConfig.jevPrompt,
            missingPreset: !!preset && !configuredPrompt
        };
    }

    _parseAIMemoModifier(modifiers = '') {
        if (!modifiers || typeof modifiers !== 'string') {
            return { matched: false, isPlus: false, presetName: null };
        }
        const match = modifiers.match(
            /::AIMemo(\+)?(?::([A-Za-z_][\w-]*|[1-9]\d*(?=$|::|:\d)))?/i
        );
        if (!match) {
            return { matched: false, isPlus: false, presetName: null };
        }
        return {
            matched: true,
            isPlus: Boolean(match[1]),
            presetName: match[2] || null
        };
    }

    _stripAIMemoModifier(modifiers = '') {
        if (!modifiers || typeof modifiers !== 'string') return '';
        return modifiers.replace(
            /::AIMemo\+?(?::(?:[A-Za-z_][\w-]*|[1-9]\d*(?=$|::|:\d)))?/gi,
            ''
        );
    }

    _extractKMultiplier(modifiers) {
        if (!modifiers || typeof modifiers !== 'string') return 1.0;
        const stripped = this._stripAIMemoModifier(modifiers)
            .replace(/::Jev:[A-Za-z_][\w-]{0,47}(?:\+(?:\d*\.?\d+)?)?/gi, '');
        const kMultiplierMatch = stripped.match(/(?:^|[^:]):(\d+\.?\d*)(?=$|::)/);
        return kMultiplierMatch ? parseFloat(kMultiplierMatch[1]) : 1.0;
    }

    //####################################################################################
    //## 🌟 V5 日记聚合检索 (Diary Aggregate Retrieval)
    //####################################################################################

    /**
     * 解析聚合语法：从 rawName 中拆分多日记本名列表和 kMultiplier
     * 语法: "物理|政治|python:1.2" → { diaryNames: ['物理','政治','python'], kMultiplier: 1.2, isAggregate: true }
     * 单日记本: "物理" → { diaryNames: ['物理'], kMultiplier: 1.0, isAggregate: false }
     * @param {string} rawName - 日记本名部分（`日记本`关键字前的所有内容）
     * @param {string} modifiers - 修饰符部分（`日记本`关键字后的所有内容）
     * @returns {{ diaryNames: string[], kMultiplier: number, isAggregate: boolean, cleanedModifiers: string }}
     */
    _parseAggregateSyntax(rawName, modifiers) {
        // 检查是否包含 | 分隔符 → 聚合模式
        if (!rawName.includes('|')) {
            return {
                diaryNames: [rawName],
                kMultiplier: this._extractKMultiplier(modifiers),
                isAggregate: false,
                cleanedModifiers: modifiers
            };
        }

        // 聚合模式: 按 | 拆分，所有部分都是日记本名
        const diaryNames = rawName.split('|').map(p => p.trim()).filter(Boolean);
        // kMultiplier 统一从 modifiers 的 :1.5 提取，保持与单日记本语法一致
        const kMultiplier = this._extractKMultiplier(modifiers);

        // 至少需要 2 个日记本名才算聚合
        if (diaryNames.length < 2) {
            return {
                diaryNames: diaryNames,
                kMultiplier: kMultiplier,
                isAggregate: false,
                cleanedModifiers: modifiers
            };
        }

        console.log(`[RAGDiaryPlugin] 🌟 聚合检索语法解析成功: 日记本=[${diaryNames.join(', ')}], K倍率=${kMultiplier}`);

        return {
            diaryNames: diaryNames,
            kMultiplier: kMultiplier,
            isAggregate: true,
            cleanedModifiers: modifiers
        };
    }

    /**
     * 🌟 AIMemo+ 召回源构建器：复用完整后缀语法管线
     * AIMemo+ 不再只做固定 TagMemo 初筛，而是先按原占位符后缀执行标准 RAG 管线
     * （::Time / ::Group / ::Rerank / ::TagMemo+ / ::TimeDecay / ::Expand / ::Associate / ::Truncate 等），
     * 并把最终候选结果作为 5x K 的知识源交给 AIMemo LLM 总结。
     */
    async _collectAIMemoPlusSourceFiles(requests, options) {
        const {
            queryVector,
            userContent,
            aiContent,
            combinedQueryForDisplay,
            dynamicK,
            timeRanges,
            defaultTagWeight,
            tagTruncationRatio,
            metrics,
            historySegments,
            contextDiaryPrefixes = new Set(),
            ghostTags = [],
            collectedAttachments = [],
            isFreshTimeConversationStart = false,
            requestCache = null
        } = options;

        const seenRequestKeys = new Set();
        const allFiles = [];

        for (const req of requests) {
            const requestKey = `${req.dbName}::${req.modifiers || ''}`;
            if (seenRequestKeys.has(requestKey)) continue;
            seenRequestKeys.add(requestKey);

            const cleanedModifiers = this._stripAIMemoModifier(req.modifiers || '');

            try {
                const rawResults = await this._processRAGPlaceholder({
                    dbName: req.dbName,
                    modifiers: cleanedModifiers,
                    queryVector,
                    userContent,
                    aiContent,
                    combinedQueryForDisplay,
                    dynamicK: Math.max(1, dynamicK * 5),
                    timeRanges,
                    allowTimeAndGroup: true,
                    defaultTagWeight,
                    tagTruncationRatio,
                    metrics,
                    historySegments,
                    contextDiaryPrefixes,
                    ghostTags,
                    collectedAttachments,
                    isFreshTimeConversationStart,
                    returnRawResults: true,
                    requestCache
                });

                const resultFiles = (rawResults || [])
                    .filter(r => r && r.text && r.text.trim())
                    .map((r, idx) => ({
                        name: `${req.dbName}_aimemo_plus_${idx}`,
                        content: r.text,
                        text: r.text,
                        tokens: this._estimateTokens(r.text),
                        dbName: req.dbName,
                        score: r.rerank_score ?? r.score ?? 0,
                        source: r.source || 'rag'
                    }));

                allFiles.push(...resultFiles);
                console.log(`[RAGDiaryPlugin] AIMemo+ suffix pipeline: "${req.dbName}" ${cleanedModifiers || '(default)'} -> ${resultFiles.length} candidates`);
            } catch (error) {
                console.error(`[RAGDiaryPlugin] AIMemo+ suffix pipeline failed for "${req.dbName}":`, error?.message || error);
            }
        }

        allFiles.sort((a, b) => (b.score || 0) - (a.score || 0));
        const seenTexts = new Set();
        const uniqueFiles = [];
        for (const file of allFiles) {
            const key = file.text.trim();
            if (!key || seenTexts.has(key)) continue;
            seenTexts.add(key);
            uniqueFiles.push(file);
        }

        console.log(`[RAGDiaryPlugin] AIMemo+ suffix pipeline collected ${uniqueFiles.length}/${allFiles.length} unique candidates.`);
        return uniqueFiles;
    }

    /**
     * 🌟 聚合检索核心调度器
     * 多个物理日记本在请求期被视作一个虚拟联合索引：共享一个全局 K 和一条完整后处理管线。
     * 子索引不再按名称向量 Softmax 分配配额，信息可以自然集中于任意成员索引。
     */
    async _processAggregateRetrieval(options) {
        const {
            diaryNames,
            kMultiplier,
            modifiers,
            queryVector,
            userContent,
            aiContent,
            combinedQueryForDisplay,
            dynamicK,
            timeRanges,
            defaultTagWeight,
            tagTruncationRatio,
            metrics,
            historySegments,
            processedDiaries,
            contextDiaryPrefixes = new Set(),
            ghostTags = [],
            collectedAttachments = [],
            isFreshTimeConversationStart = false,
            requestCache = null
        } = options;

        const selectedDiaries = [...new Set(
            (diaryNames || []).map(name => String(name || '').trim()).filter(Boolean)
        )].filter(name => !processedDiaries?.has(name));

        if (selectedDiaries.length === 0) {
            console.warn('[RAGDiaryPlugin] 虚拟联合索引: 没有未处理的有效日记本。');
            return '';
        }

        for (const name of selectedDiaries) processedDiaries?.add(name);

        const totalK = Math.max(1, Math.round(dynamicK * kMultiplier));
        // 倍率已计入全局 K，保留修饰符原文供其他 DSL 解析使用。
        console.log(
            `[RAGDiaryPlugin] 🔗 虚拟联合索引启动: [${selectedDiaries.join(', ')}], ` +
            `globalK=${totalK}, suffixes=${modifiers || '(default)'}`
        );

        const content = await this._processRAGPlaceholder({
            dbName: selectedDiaries,
            modifiers,
            kMultiplierApplied: true,
            queryVector,
            userContent,
            aiContent,
            combinedQueryForDisplay,
            dynamicK: totalK,
            timeRanges,
            allowTimeAndGroup: true,
            defaultTagWeight,
            tagTruncationRatio,
            metrics,
            historySegments,
            contextDiaryPrefixes,
            ghostTags,
            collectedAttachments,
            associateDiaries: selectedDiaries,
            isFreshTimeConversationStart,
            requestCache
        });

        console.log(
            `[RAGDiaryPlugin] 🔗 虚拟联合索引完成: members=${selectedDiaries.length}, ` +
            `globalK=${totalK}, contentLength=${content?.length || 0}`
        );
        return content || '';
    }

    /**
     * 🌟 聚合检索: 《《》》全文模式的阈值计算
     * 使用各日记本单独阈值的平均值
     * @param {string[]} diaryNames - 日记本名列表
     * @returns {number} 平均阈值
     */
    _getAverageThreshold(diaryNames) {
        let totalThreshold = 0;
        let count = 0;
        for (const name of diaryNames) {
            const diaryConfig = this.ragConfig[name] || {};
            totalThreshold += diaryConfig.threshold || GLOBAL_SIMILARITY_THRESHOLD;
            count++;
        }
        return count > 0 ? totalThreshold / count : GLOBAL_SIMILARITY_THRESHOLD;
    }

    /**
     * 刷新一个RAG区块
     * @param {object} metadata - 从HTML注释中解析出的元数据 {dbName, modifiers, k}，k 为最终召回配额
     * @param {object} contextData - 包含最新上下文的对象 { lastAiMessage, toolResultsText }
     * @param {string} originalUserQuery - 从 chatCompletionHandler 回溯找到的真实用户查询
     * @returns {Promise<string>} 返回完整的、带有新元数据的新区块文本
     */
    async refreshRagBlock(metadata, contextData, originalUserQuery) {
        console.log(`[VCP Refresh] 正在刷新 "${metadata.dbName}" 的记忆区块 (U:0.5, A:0.35, T:0.15 权重)...`);
        const { lastAiMessage, toolResultsText } = contextData;

        // 1. 分别净化用户、AI 和工具的内容
        const sanitizedUserContent = this.sanitizeForEmbedding(originalUserQuery || '', 'user');
        const sanitizedAiContent = this.sanitizeForEmbedding(lastAiMessage || '', 'assistant');

        // [优化] 处理工具结果：先清理 Base64，再将 JSON 转换为 Markdown 以减少向量噪音
        let toolContentForVector = '';
        try {
            let rawText = typeof toolResultsText === 'string' ? toolResultsText : JSON.stringify(toolResultsText);

            // 1. 预清理：移除各种 Base64 模式
            const preCleanedText = rawText
                // Data URI 格式
                .replace(/"data:[^;]+;base64,[^"]+"/g, '"[Image Base64 Omitted]"')
                // 纯 Base64 长字符串（超过300字符）
                .replace(/"([A-Za-z0-9+/]{300,}={0,2})"/g, '"[Long Base64 Omitted]"');

            // 2. 解析 JSON
            const parsedTool = JSON.parse(preCleanedText);

            // 3. 转换为 Markdown (内部还会进行二次长度/特征过滤)
            toolContentForVector = this._jsonToMarkdown(parsedTool);
        } catch (e) {
            console.warn('[RAGDiaryPlugin] Tool result JSON parse failed, using fallback cleanup');
            toolContentForVector = String(toolResultsText || '')
                // 移除 Data URI
                .replace(/data:[^;]+;base64,[A-Za-z0-9+/=]+/g, '[Base64 Omitted]')
                // 移除可能的长 Base64 块
                .replace(/[A-Za-z0-9+/]{300,}={0,2}/g, '[Long Data Omitted]');
        }

        const sanitizedToolContent = this._stripEmoji(this._stripHtml(toolContentForVector));

        // 2. 并行获取所有向量
        const [userVector, aiVector, toolVector] = await Promise.all([
            sanitizedUserContent ? this.getSingleEmbeddingCached(sanitizedUserContent, { contextRole: 'user' }) : null,
            sanitizedAiContent ? this.getSingleEmbeddingCached(sanitizedAiContent, { contextRole: 'assistant' }) : null,
            sanitizedToolContent ? this.getSingleEmbeddingCached(sanitizedToolContent, { contextRole: 'tool' }) : null
        ]);

        // 3. 按动态权重合并向量
        const config = this.ragParams?.RAGDiaryPlugin || {};
        const weights = config.refreshWeights || [0.5, 0.35, 0.15];
        const vectors = [userVector, aiVector, toolVector];
        console.log(`[VCP Refresh] 合并用户、AI意图和工具结果向量 (权重 ${weights.join(' : ')})`);
        const queryVector = this._getWeightedAverageVector(vectors, weights);

        if (!queryVector) {
            const combinedForError = `${sanitizedUserContent} ${sanitizedAiContent} ${sanitizedToolContent}`;
            console.error(`[VCP Refresh] 记忆刷新失败: 无法向量化新的上下文: "${combinedForError.substring(0, 100)}..."`);
            return `[记忆刷新失败: 无法向量化新的上下文]`;
        }

        // 4. 准备用于日志记录和时间解析的组合文本
        const combinedSanitizedContext = `[User]: ${sanitizedUserContent}\n[AI]: ${sanitizedAiContent}\n[Tool]: ${sanitizedToolContent}`;

        // 5. 复用 _processRAGPlaceholder 的逻辑来获取刷新后的内容。
        // 联合索引区块优先使用结构化 diaryNames；兼容旧元数据时再从 dbName 的 | 语法恢复。
        const refreshDbScope = Array.isArray(metadata.diaryNames) && metadata.diaryNames.length > 0
            ? metadata.diaryNames
            : (metadata.virtualIndex && typeof metadata.dbName === 'string'
                ? metadata.dbName.split('|').map(name => name.trim()).filter(Boolean)
                : metadata.dbName);
        const storedK = Number(metadata.k);
        const refreshK = Number.isSafeInteger(storedK) && storedK > 0 ? storedK : 5;
        const refreshedContent = await this._processRAGPlaceholder({
            dbName: refreshDbScope,
            modifiers: metadata.modifiers,
            // 区块保存的是最终 K，旧版单本区块即使没有标记也不能再次缩放。
            kMultiplierApplied: true,
            queryVector: queryVector, // ✅ 使用加权后的向量
            userContent: combinedSanitizedContext, // ✅ 使用组合后的上下文进行内容处理
            aiContent: null,
            combinedQueryForDisplay: combinedSanitizedContext, // ✅ 使用组合后的上下文进行显示
            dynamicK: refreshK,
            timeRanges: this.timeParser.parse(combinedSanitizedContext), // ✅ 基于组合后的上下文重新解析时间
        });

        // 6. 返回完整的、带有新元数据的新区块文本
        return refreshedContent;
    }

    // Preserve the first turn's user/assistant vector rather than embedding a receipt alone.
    async retrieveDiaryDelta({ sources, evidence, signal }) {
        const clue = this._stripEmoji(this._stripHtml(evidence)).trim();
        if (!clue || signal.aborted) return [];
        const vector = await this.getSingleEmbeddingCached(clue, { contextRole: 'tool', signal });
        if (!vector || signal.aborted) return [];

        const run = async () => {
            const documents = new Map();
            for (const source of sources) {
                if (signal.aborted) return [];
                const { dbName, modifiers, dynamicK, userContent, aiContent } = source;
                if (!dbName || /[\\/:|]/.test(dbName) || dbName === '.' || dbName === '..') continue;
                const queryVector = this._getWeightedAverageVector([source.queryVector, vector], [0.6, 0.4]);
                if (!queryVector) continue;
                const requestCache = this._createRequestCache();
                requestCache.signal = signal;
                const rows = await this._processRAGPlaceholder({
                    dbName, modifiers, queryVector, dynamicK, userContent, aiContent,
                    combinedQueryForDisplay: '[diary delta]', timeRanges: [], requestCache,
                    returnRawResults: true, diaryDelta: true
                });
                if (!Array.isArray(rows) || signal.aborted) continue;
                const threshold = this._extractTruncateThreshold(modifiers) || 0.6;
                for (const row of rows) {
                    if (signal.aborted) return [];
                    const score = row?.rerank_score ?? row?.score;
                    if (!Number.isFinite(score) || score < threshold || typeof row.fullPath !== 'string') continue;
                    const parts = row.fullPath.split(/[\\/]/);
                    if (parts.length < 2 || parts[0] !== dbName || parts.some(p => !p || p === '.' || p === '..' || p.includes(':'))) continue;
                    if (documents.has(row.fullPath)) continue;
                    try {
                        const root = await fs.realpath(dailyNoteRootPath);
                        const absolute = path.join(root, ...parts);
                        if (await fs.realpath(absolute) !== absolute) continue;
                        const text = await fs.readFile(absolute, { encoding: 'utf8', signal });
                        if (text.trim()) documents.set(row.fullPath, { fullPath: row.fullPath, text, score });
                    } catch {
                        // Missing or redirected files never fall back to a partial chunk.
                    }
                }
            }
            return [...documents.values()].sort((a, b) => b.score - a.score);
        };
        return typeof this.vectorDBManager?.withMemoObservationScope === 'function'
            ? this.vectorDBManager.withMemoObservationScope(run) : run();
    }
    async _processRAGPlaceholder(options) {
        const {
            dbName,
            modifiers,
            queryVector,
            userContent,
            aiContent,
            combinedQueryForDisplay,
            dynamicK,
            timeRanges,
            allowTimeAndGroup = true,
            defaultTagWeight = 0.15, // 🌟 新增默认权重参数
            tagTruncationRatio = 0.5, // 🌟 新增截断比例
            metrics = {},
            historySegments = [], // 🌟 Tagmemo V4
            contextDiaryPrefixes = new Set(), // 🌟 V4.1: 上下文日记去重前缀
            ghostTags = [], // 🌟 V6: 幽灵节点
            collectedAttachments = [], // 🌟 V7
            associateDiaries = [], // 🌟 V10: Associate 联想共现搜索范围（聚合模式传入所有日记本名）
            isFreshTimeConversationStart = false, // 🌟 Time 新对话补充召回
            returnRawResults = false, // 🌟 AIMemo+: 返回完整后缀管线处理后的候选结果，供 LLM 总结
            requestCache = null,
            v3DiaryChunksOut = null,
            kMultiplierApplied = false
        } = options;

        const effectiveHistorySegments = this.shotgunHistoryEnabled === false ? [] : historySegments;
        const diaryNames = Array.isArray(dbName)
            ? [...new Set(dbName.map(name => String(name || '').trim()).filter(Boolean))]
            : [String(dbName || '').trim()].filter(Boolean);
        if (diaryNames.length === 0) return returnRawResults ? [] : '';
        const isVirtualIndex = diaryNames.length > 1;
        const dbScopeKey = diaryNames.join('|');

        // 1️⃣ 生成缓存键
        const cacheKey = this._generateCacheKey({
            userContent,
            aiContent: aiContent || '',
            dbName: dbScopeKey,
            modifiers,
            dynamicK,
            kMultiplierApplied,
            ghostTags, // 🌟 修复 2.4：将外部的 ghostTags 传入生成器
            isFreshTimeConversationStart,
            shotgunDecayFactor: this.ragParams?.RAGDiaryPlugin?.shotgunDecayFactor,
            shotgunHistorySegmentLimit: this.ragParams?.RAGDiaryPlugin?.shotgunHistorySegmentLimit,
            nativeTimePerDiaryLimit: this.ragParams?.RAGDiaryPlugin
                ?.nativeTimeCandidates?.perDiaryLimit,
            nativeTimeGlobalLimit: this.ragParams?.RAGDiaryPlugin
                ?.nativeTimeCandidates?.globalLimit
        });

        // 2️⃣ 尝试从缓存获取
        // River 元思考需要本轮原生观测，不能把历史正文缓存当作有效 Sense。
        const cachedResult = options.diaryDelta || requestCache?.riverThinking && /::RiverMemo(?=(?::\d+(?:\.\d+)?)?(?:$|::))/i.test(modifiers)
            ? null : this._getCachedResult(cacheKey);
        if (cachedResult) {
            // 缓存命中时同步回灌同轮个人记忆桥 chunkId，防止 V3 日记桥在缓存命中轮次静默丢失
            if (Array.isArray(cachedResult.v3ActiveDiaryChunks) && cachedResult.v3ActiveDiaryChunks.length > 0) {
                if (Array.isArray(requestCache?.v3ActiveDiaryChunks)) {
                    requestCache.v3ActiveDiaryChunks.push(...cachedResult.v3ActiveDiaryChunks);
                }
                if (Array.isArray(v3DiaryChunksOut)) {
                    v3DiaryChunksOut.push(...cachedResult.v3ActiveDiaryChunks);
                }
            }
            // 缓存命中时，仍需广播VCP Info（可选）
            if (this.pushVcpInfo && cachedResult.vcpInfo) {
                try {
                    this.pushVcpInfo({
                        ...cachedResult.vcpInfo,
                        fromCache: true // 标记为缓存结果
                    });
                } catch (e) {
                    console.error('[RAGDiaryPlugin] Cache hit broadcast failed:', e.message || e);
                }
            }
            return cachedResult.content;
        }

        // 3️⃣ 缓存未命中，执行原有逻辑
        const v3DiarySnapshot = [];

        const kMultiplier = kMultiplierApplied ? 1 : this._extractKMultiplier(modifiers);
        const useTime = allowTimeAndGroup && this._hasTimeModifier(modifiers);
        const timeRatio = useTime ? this._extractTimeRatio(modifiers) : null;
        const useGroup = allowTimeAndGroup && modifiers.includes('::Group');
        if (/::TagMemo/i.test(modifiers)) {
            throw Object.assign(new Error('TagMemo 后缀已退休，请迁移为 ::RiverMemo'), {
                code: 'TAGMEMO_RETRIEVAL_RETIRED'
            });
        }
        const useRiverMemo = true;

        const rankOptions = this._parseRerankModifiers(modifiers);
        const { useRerank, useRerankPlus, useJev, jevPrompt, jevPreset } = rankOptions;
        let rrfAlpha = rankOptions.rrfAlpha;
        let fusionOmega = null;
        if (rankOptions.missingPreset) {
            console.warn(`[RAGDiaryPlugin] JEV 预设 "${jevPreset}" 未配置或文件为空，已回退默认 Jev 提示词。`);
        }

        const bm25Mode = this.directDiaryTextProcessor.getBM25Mode(modifiers);
        const useBM25 = bm25Mode !== null;
        const bm25Weight = useBM25 ? this._extractBM25Weight(modifiers) : null;

        // ✅ 解析 TimeDecay 参数：::TimeDecay[halfLife]/[minScore]/[whitelistTags]
        // 示例：::TimeDecay30/0.5/box归档
        // 统一使用 / 分隔符
        const timeDecayMatch = modifiers.match(/::TimeDecay(\d+)?(?:\/(\d+\.?\d*))?(?:\/([^:]+))?/);
        const useTimeDecay = !!timeDecayMatch;

        const tagWeight = null;
        const searchOptions = undefined;

        // 🌟 解析 Truncate 阈值
        const truncateThreshold = this._extractTruncateThreshold(modifiers);

        // 🌟 V9: 父文档展开修饰符 - 命中任意 chunk 即展开完整日记文件
        const useExpand = modifiers.includes('::Expand');

        // 🌟 V10: 联想共现发现修饰符 - 对已召回 chunk 执行跨索引联想，提取潜在认知共现
        const useAssociate = modifiers.includes('::Associate');

        // TagMemo修饰符检测（静默）

        const displayName = isVirtualIndex
            ? `${diaryNames.join('|')}联合日记本`
            : `${diaryNames[0]}日记本`;
        const finalK = Math.max(1, Math.round(dynamicK * kMultiplier));
        // 🧹 V4.1: 多取 contextDiaryPrefixes.size 条作为去重补偿缓冲
        const dedupBuffer = contextDiaryPrefixes.size;
        const postEngineCandidateK = useRerank
            ? Math.max(1, Math.round(finalK * this.rerankConfig.multiplier) + dedupBuffer)
            : finalK + dedupBuffer;
        // RiverMemo 的六路候选超集只能在调用方提供的候选域内工作，因此初始 KNN
        // 需要覆盖其 union 上限；RiverMemo 自身完成收缩后，外部 Rerank 仍只消费小窗口。
        const riverCandidateConfig = this.ragParams?.KnowledgeBaseManager?.riverMemo?.candidateSuperset || {};
        const riverOfferK = useRiverMemo
            ? Math.max(
                postEngineCandidateK,
                parseInt(riverCandidateConfig.maxUnionCandidates, 10) || 300,
                parseInt(riverCandidateConfig.queryK, 10) || 100
            )
            : postEngineCandidateK;
        const kForSearch = riverOfferK;

        // 准备元数据用于生成自描述区块
        const metadata = {
            dbName: dbScopeKey,
            diaryNames: isVirtualIndex ? diaryNames : undefined,
            virtualIndex: isVirtualIndex || undefined,
            kMultiplierApplied: true, // 元数据中的 k 始终是已应用倍率的最终配额
            modifiers: modifiers,
            k: finalK,
            engine: useRiverMemo ? 'RiverMemo V5' : '双曲 ANN',
            retrievalEngine: 'warped_ann',
            bm25: useBM25 ? bm25Mode : undefined,
            bm25Weight: useBM25 ? bm25Weight : undefined,
            timeRatio: useTime ? timeRatio : undefined
            // V4.0: originalQuery has been removed to save tokens.
        };

        let retrievedContent = '';
        let finalQueryVector = queryVector;
        let activatedGroups = null;
        let finalResultsForBroadcast = null;
        let extraContinuityResults = [];
        let bm25InfoForBroadcast = null;
        let vcpInfoData = null;

        if (useGroup) {
            activatedGroups = this.semanticGroups.detectAndActivateGroups(userContent);
            if (activatedGroups.size > 0) {
                const enhancedVector = await this.semanticGroups.getEnhancedVector(userContent, activatedGroups, queryVector);
                if (enhancedVector) finalQueryVector = enhancedVector;
            }
        }

        // Core 锚点只在最终共享感应阶段注入，候选检索不增强。

        let candidates = [];
        let riverMemoInfoForBroadcast = null;
        let riverMemoAlreadyRanked = false;
        let nativeParallelRanked = false;
        const useGreenLane = useRerankPlus
            && this.vectorDBManager?.config?.nativeRiverQueryEnabled === true
            && typeof this.vectorDBManager?.executeExternalRerank === 'function'
            && typeof this.vectorDBManager?.nativeKnowledgeRuntime?.executeExternalRerank === 'function';
        // Start HTTP preparation before Time plans and shared Sense. Catch immediately
        // so a slow River branch cannot leave a rejected external task unobserved.
        const greenStartedAt = Date.now();
        const sharedSparsePlan = useGreenLane && useBM25
            ? this._getBM25FileCandidates(
                diaryNames, userContent, aiContent,
                Math.max(kForSearch, finalK * (useRerank ? 5 : 3)),
                bm25Mode, bm25Weight
            ) : null;
        const greenTask = useGreenLane ? (async () => {
            const sparse = sharedSparsePlan ? await sharedSparsePlan : null;
            return this.vectorDBManager.executeExternalRerank(
                { text: String(userContent || ''), vector: finalQueryVector },
                {
                    diaryNames, topK: finalK, candidateK: Math.max(postEngineCandidateK * 2, 16),
                    externalK: postEngineCandidateK, useJev, jevPrompt,
                    contextDiaryPrefixes, fileCandidates: sparse?.files || [],
                    bm25Weight: bm25Weight ?? 0.6
                }
            );
        })().then(value => ({ value }), error => ({ error })) : null;
        const useNativeParallelRank = !useGreenLane && useRerankPlus
            && !useTime && !useBM25 && !useTimeDecay
            && !requestCache?.riverThinking
            && typeof this.vectorDBManager?.executeParallelRerank === 'function'
            && typeof this.vectorDBManager?.nativeKnowledgeRuntime?.executeParallelRerank === 'function';

        // Native Query Plan V2：RiverMemo 的当前查询、历史 Shotgun 多向量、
        // Time 文件约束及 BM25 文件级稀疏分数统一交给 Rust。JS 只保留
        // DSL/时间表达式/BM25 分词控制面，不再构造高维 Chunk 候选池。
        const canUseNativeRiverFullPath = Boolean(
            useRiverMemo
            && this.vectorDBManager?.config?.nativeRiverQueryEnabled === true
            && typeof this.vectorDBManager.executeNativeRiverQuery === 'function'
        );
        if (canUseNativeRiverFullPath) {
            // BM25 在 JS 仅保留分词、IDF 与文件级打分控制面。必须在进入
            // 原生联合调用前完成；Chunk 展开、向量融合与去重全部由 Rust 执行。
            if (useBM25) {
                const bm25Limit = Math.max(
                    kForSearch,
                    finalK * (useRerank ? 5 : 3)
                );
                bm25InfoForBroadcast = await (sharedSparsePlan || this._getBM25FileCandidates(
                    diaryNames,
                    userContent,
                    aiContent,
                    bm25Limit,
                    bm25Mode,
                    bm25Weight
                ));
                console.log(
                    `[RAGDiaryPlugin] BM25 file plan: ` +
                    `mode=${bm25Mode}, files=${bm25InfoForBroadcast.files.length}, ` +
                    `matched=${bm25InfoForBroadcast.matchedCount}.`
                );
            }

            const nativeFileCandidates = new Map();
            const mergeNativeFileCandidate = candidate => {
                const candidatePath = String(candidate?.path || '').trim();
                if (!candidatePath) return;
                const existing = nativeFileCandidates.get(candidatePath) || {
                    path: candidatePath,
                    bm25Score: 0,
                    normalizedBM25Score: 0,
                    timeScore: 0,
                    source: ''
                };
                existing.bm25Score = Math.max(
                    existing.bm25Score,
                    Number(candidate?.bm25Score) || 0
                );
                existing.normalizedBM25Score = Math.max(
                    existing.normalizedBM25Score,
                    Number(candidate?.normalizedBM25Score) || 0
                );
                existing.timeScore = Math.max(
                    existing.timeScore,
                    Number(candidate?.timeScore) || 0
                );
                const nextSource = String(candidate?.source || '');
                if (
                    nextSource === 'time'
                    || !existing.source
                    || existing.source === 'rag'
                ) {
                    existing.source = nextSource;
                }
                nativeFileCandidates.set(candidatePath, existing);
            };

            for (const file of bm25InfoForBroadcast?.files || []) {
                mergeNativeFileCandidate(file);
            }

            if (useTime && timeRanges && timeRanges.length > 0) {
                for (const timeRange of timeRanges) {
                    for (const diaryName of diaryNames) {
                        const filePaths = await this._getTimeRangeFilePathsCached(
                            diaryName,
                            timeRange,
                            requestCache
                        );
                        for (const filePath of filePaths) {
                            mergeNativeFileCandidate({
                                path: filePath,
                                timeScore: 1,
                                source: 'time'
                            });
                        }
                    }
                }
            }

            const shotgunConfig = this.ragParams?.RAGDiaryPlugin || {};
            const historySegmentLimit = Math.max(
                0,
                parseInt(shotgunConfig.shotgunHistorySegmentLimit, 10) || 3
            );
            const rawDecayFactor = Number(shotgunConfig.shotgunDecayFactor);
            const decayFactor = Number.isFinite(rawDecayFactor)
                ? Math.max(0, Math.min(1, rawDecayFactor))
                : 0.85;
            const nativeHistorySegments = (effectiveHistorySegments || [])
                .slice(-historySegmentLimit)
                .map((segment, index, selected) => ({
                    vector: segment.vector,
                    weight: Math.pow(
                        decayFactor,
                        selected.length - index
                    )
                }))
                .filter(segment =>
                    segment.vector
                    && typeof segment.vector.length === 'number'
                );

            const nativeHybridRequired = (
                nativeHistorySegments.length > 0
                || nativeFileCandidates.size > 0
            );
            const nativeTimeConfig =
                this.ragParams?.RAGDiaryPlugin?.nativeTimeCandidates || {};
            const timePerDiaryLimit = Math.max(
                1,
                Math.min(
                    50,
                    Math.floor(Number(nativeTimeConfig.perDiaryLimit) || 10)
                )
            );
            const timeGlobalLimit = Math.max(
                1,
                Math.min(
                    500,
                    Math.floor(Number(nativeTimeConfig.globalLimit) || 50)
                )
            );
            const boundedTimeOffer = useTime
                && timeRanges
                && timeRanges.length > 0
                ? Math.min(
                    timeGlobalLimit,
                    timePerDiaryLimit * diaryNames.length
                )
                : 0;
            // Time 最终仍由 JS 按 ::Time ratio 做强制双路配额。原生输出窗口
            // 必须覆盖受限 Time 池，否则 Topology 小 topK 可能在配额执行前
            // 淘汰全部时间候选。
            const riverTopK = Math.max(
                finalK + boundedTimeOffer,
                useRerank
                    ? Math.round(finalK * this.rerankConfig.multiplier)
                    : finalK
            ) + dedupBuffer;
            let thinkingObservation = null;
            if (requestCache?.riverThinking
                && typeof this.vectorDBManager.prepareUnifiedMemoObservation === 'function'
                && typeof this.vectorDBManager.tagIndex?.planMemoThinking === 'function') {
                try {
                    thinkingObservation = await this.vectorDBManager.prepareUnifiedMemoObservation(
                        { text: String(userContent || ''), vector: finalQueryVector },
                        {
                            coreTags: ghostTags,
                            sourceObservationConfig: {
                                baseTagBoost: (Number.isFinite(Number(defaultTagWeight)) && Number(defaultTagWeight) >= 0)
                                    ? Number(defaultTagWeight)
                                    : 0.459,
                                coreBoostFactor: 1.33
                            },
                            maxTransitionRecords: requestCache.riverThinking.config.maxTransitionRecords
                        }
                    );
                    requestCache.ownedMemoObservations?.add(thinkingObservation);
                } catch (error) {
                    console.warn('[RAGDiaryPlugin] River thinking observation unavailable:', error.message);
                }
            }
            if (thinkingObservation) {
                requestCache.riverThinking.observations.push({
                    scope: `${dbScopeKey}:${modifiers}`,
                    useGroup,
                    prepared: thinkingObservation
                });
                requestCache.riverThinking.ready?.[Number(useGroup)]?.resolve();
            }
            const nativeResult =
                await (useNativeParallelRank
                    ? this.vectorDBManager.executeParallelRerank.bind(this.vectorDBManager)
                    : this.vectorDBManager.executeNativeRiverQuery.bind(this.vectorDBManager))(
                    {
                        text: String(userContent || ''),
                        vector: finalQueryVector
                    },
                    {
                        diaryNames,
                        alpha: rrfAlpha,
                        autoRrfAlpha: rankOptions.autoRrfAlpha && canUseNativeRiverFullPath,
                        useJev,
                        jevPrompt,
                        externalK: postEngineCandidateK,
                        contextDiaryPrefixes,
                        preparedMemoObservation: thinkingObservation || undefined,
                        enhancedAnn: useGreenLane,
                        topK: riverTopK,
                        candidateK: riverOfferK,
                        coreTags: Array.isArray(ghostTags) ? ghostTags : [],
                        supplementalQueryVectors: nativeHistorySegments,
                        hybridPlan: nativeHybridRequired ? {
                            supplemental: {
                                perIndexK: Math.max(
                                    2,
                                    Math.round(riverOfferK / 2)
                                )
                            },
                            fileCandidates: Array.from(
                                nativeFileCandidates.values()
                            ),
                            bm25Weight: bm25Weight ?? 0.6,
                            bm25Mode,
                            timePerDiaryLimit,
                            timeGlobalLimit
                        } : null,
                        sourceObservationConfig: {
                            baseTagBoost:
                                Math.max(0, Number(defaultTagWeight) || 0),
                            coreBoostFactor: 1.33
                        },
                        enabled: true
                    }
                );
            nativeParallelRanked = useNativeParallelRank;
            // Preserve missing/invalid Omega rather than coercing it to zero.
            fusionOmega = nativeResult.omega?.omega;
            if (rankOptions.autoRrfAlpha) {
                rrfAlpha = nativeParallelRanked
                    ? (nativeResult.diagnostics?.nativeRerank?.alpha ?? rrfAlpha)
                    : this._omegaRrfAlpha(fusionOmega);
            }
            // 观测在原生读出前发布，元思考与 RiverMemo 均只读借用。
            candidates = this._filterContextDuplicates(
                (nativeResult.results || []).map(item => ({
                    ...item,
                    score: Number(item.score) || 0,
                    original_score: Number(item.originalScore) || 0,
                    // 只有显式 Time 来源需要穿透到后置 80/20 配额；
                    // BM25 已参与 RiverMemo 候选超集，后续仍属于统一语义路。
                    source: item.source === 'time' ? 'time' : 'rag',
                    riverMemoSource: item.source || 'rag',
                    riverMemo: {
                        artifactSig: nativeResult.artifactSig || null,
                        queryId: nativeResult.queryId || null,
                        omega: Number(item.omega) || 0,
                        regime:
                            item.riverRegime
                            || nativeResult.omega?.regime
                            || null,
                        role: item.role || null,
                        topologyBonus: Number(item.topologyBonus) || 0,
                        anchorBonus: Number(item.anchorBonus) || 0
                    }
                })),
                contextDiaryPrefixes
            );
            riverMemoAlreadyRanked = true;
            metadata.retrievalEngine = nativeResult.diagnostics?.degraded ? 'warped_ann' : 'rivermemo_v5';
            metadata.engine = metadata.retrievalEngine === 'warped_ann' ? '双曲 ANN' : 'RiverMemo V5';
            riverMemoInfoForBroadcast = {
                version: 'rivermemo_v5',
                retrievalEngine: metadata.retrievalEngine,
                artifactSig: nativeResult.artifactSig || null,
                queryId: nativeResult.queryId || null,
                omega: Number(nativeResult.omega?.omega) || 0,
                regime: nativeResult.omega?.regime || null,
                queryTags: nativeResult.queryTags || {
                    matchedTags: [],
                    coreTagsMatched: [],
                    sourceMode: null
                },
                offeredCandidates:
                    nativeResult.diagnostics?.offeredCandidates || 0,
                rankedCandidates:
                    nativeResult.diagnostics?.rankedCandidates || 0,
                returnedCandidates: candidates.length,
                nativeJointQuery: true,
                nativeRerank: nativeResult.diagnostics?.nativeRerank || null,
                nativeDiagnostics:
                    nativeResult.diagnostics?.nativeTopologyV3 || null
            };
            console.log(
                `[RAGDiaryPlugin] 🌊 Native River full path V2: ` +
                `diaries=${diaryNames.join('|')}, returned=${candidates.length}, ` +
                `historyVectors=${nativeHistorySegments.length}, ` +
                `fileCandidates=${nativeFileCandidates.size}, ` +
                `jointUsed=${nativeResult.diagnostics?.nativeTopologyV3
                    ?.jointUsed === true}, ` +
                `hybridPlanUsed=${nativeResult.diagnostics?.nativeTopologyV3
                    ?.hybridPlanUsed === true}.`
            );
        }

        // 🌟 Time 连续性补充准备：只要启用 ::Time 且命中新对话判定，就预先准备最近 3 条
        // 注意：不依赖 timeRanges 是否解析成功，最终仍在主召回完成后做 K 外追加
        if (useTime && isFreshTimeConversationStart) {
            extraContinuityResults = await this._getRecentDiaryChunks(diaryNames, 3, finalQueryVector, contextDiaryPrefixes, requestCache);
            if (extraContinuityResults.length > 0) {
                console.log(`[RAGDiaryPlugin] Time continuity recall: Prepared ${extraContinuityResults.length} extra recent chunks for fresh conversation start.`);
            } else {
                console.log('[RAGDiaryPlugin] Time continuity recall: No extra recent chunks found for fresh conversation start.');
            }
        }

        if (useBM25 && !riverMemoAlreadyRanked) {
            const bm25Limit = Math.max(kForSearch, finalK * (useRerank ? 5 : 3));
            bm25InfoForBroadcast = await this._getBM25RagCandidates(
                diaryNames,
                userContent,
                aiContent,
                bm25Limit,
                bm25Mode,
                finalQueryVector,
                contextDiaryPrefixes,
                requestCache,
                bm25Weight
            );

            if (bm25InfoForBroadcast.results.length > 0) {
                console.log(`[RAGDiaryPlugin] BM25 ${bm25Mode === 'body' ? '正文' : 'Tag行'} sparse recall: ${bm25InfoForBroadcast.results.length} chunks from ${bm25InfoForBroadcast.matchedCount} files.`);
            } else {
                console.log(`[RAGDiaryPlugin] BM25 ${bm25Mode === 'body' ? '正文' : 'Tag行'} sparse recall: no positive match, keep vector pipeline only.`);
            }
        }

        if (!riverMemoAlreadyRanked && useTime && timeRanges && timeRanges.length > 0) {
            // --- 🌟 V5: 平衡双路召回 (Balanced Dual-Path Retrieval) ---
            // 目标：默认语义召回占 80%，时间召回占 20%，且时间召回也进行相关性排序。
            // 可用 ::Time0.1 / ::Time0.3 显式控制时间路比例。
            const kTime = Math.max(1, Math.round(finalK * timeRatio));
            const kSemantic = Math.max(1, finalK - kTime);

            // 1. 语义路召回 (多取一些用于后续衰减/重排)
            const standardSearchK = useRerank ? Math.max(kSemantic * 2, 20) : kSemantic + 10;
            const searchK = useRiverMemo
                ? Math.max(standardSearchK, riverOfferK)
                : standardSearchK;
            let ragResults = await this.vectorDBManager.searchKnn(diaryNames, finalQueryVector, searchK + dedupBuffer);
            ragResults = this._filterContextDuplicates(ragResults, contextDiaryPrefixes);
            ragResults = ragResults.map(r => ({ ...r, source: 'rag' }));

            // 2. 时间路召回 (带相关性排序)
            let timeFilePaths = [];
            for (const timeRange of timeRanges) {
                for (const diaryName of diaryNames) {
                    const files = await this._getTimeRangeFilePathsCached(diaryName, timeRange, requestCache);
                    timeFilePaths.push(...files);
                }
            }
            timeFilePaths = [...new Set(timeFilePaths)];

            let timeResults = [];
            if (timeFilePaths.length > 0) {
                const timeChunks = await this._getChunksByFilePathsCached(timeFilePaths, requestCache);
                timeResults = timeChunks.map(chunk => {
                    const sim = chunk.vector ? this.cosineSimilarity(finalQueryVector, chunk.vector) : 0;
                    return { ...chunk, score: sim, source: 'time' };
                });
                console.log(`[RAGDiaryPlugin] Time path: Found ${timeChunks.length} chunks in range.`);
            }

            // 3. 合并候选。统一去重器会处理 chunkId、规范化正文及语义近重复；
            // 这里不再自行用原始正文 Map 去重，避免不同换行/空白格式绕过去重。
            candidates = [
                ...ragResults,
                ...timeResults,
                ...(bm25InfoForBroadcast?.results || [])
            ];
            candidates = await this.vectorDBManager.deduplicateResults(
                candidates,
                finalQueryVector,
                {
                    stage: 'time-candidate-pool',
                    semantic: true,
                    semanticThreshold: this.ragParams?.KnowledgeBaseManager
                        ?.resultDeduplication?.semanticThreshold
                }
            );

        } else if (!riverMemoAlreadyRanked) {
            // --- Standard path (no time filter / no parsed time range) ---
            // 🌟 Tagmemo V4: Shotgun Query Implementation
            let searchVectors = [{ vector: finalQueryVector, type: 'current', weight: 1.0 }];

            if (effectiveHistorySegments && effectiveHistorySegments.length > 0) {
                const config = this.ragParams?.RAGDiaryPlugin || {};
                const historySegmentLimit = Math.max(0, parseInt(config.shotgunHistorySegmentLimit, 10) || 3);
                const rawDecayFactor = Number(config.shotgunDecayFactor);
                const decayFactor = Number.isFinite(rawDecayFactor)
                    ? Math.max(0, Math.min(1, rawDecayFactor))
                    : 0.85;
                const recentSegments = effectiveHistorySegments.slice(-historySegmentLimit);
                recentSegments.forEach((seg, idx) => {
                    const distance = recentSegments.length - idx;
                    const weightMultiplier = Math.pow(decayFactor, distance);
                    searchVectors.push({ vector: seg.vector, type: `history_${idx}`, weight: weightMultiplier });
                });
            }

            console.log(`[RAGDiaryPlugin] Shotgun Query: Executing ${searchVectors.length} parallel searches (historyLimit=${Math.max(0, searchVectors.length - 1)}, decay=${searchVectors.length > 1 ? (searchVectors[1].weight ** (1 / Math.max(1, searchVectors.length - 1))).toFixed(3) : 'n/a'}).`);

            const searchPromises = searchVectors.map(async (qv) => {
                try {
                    const k = qv.type === 'current' ? kForSearch : Math.max(2, Math.round(kForSearch / 2));
                    let results = await this.vectorDBManager.searchKnn(diaryNames, qv.vector, k);
                    if (qv.weight !== 1.0) {
                        results = results.map(r => ({ ...r, score: r.score * qv.weight, original_score: r.score }));
                    }
                    return results;
                } catch (e) {
                    console.error(`[RAGDiaryPlugin] Shotgun search failed for ${qv.type}:`, e.message);
                    return [];
                }
            });

            const resultsArrays = await Promise.all(searchPromises);
            let flattenedResults = resultsArrays.flat();
            if (bm25InfoForBroadcast?.results?.length > 0) {
                flattenedResults.push(...bm25InfoForBroadcast.results);
            }
            flattenedResults = this._filterContextDuplicates(flattenedResults, contextDiaryPrefixes);
            candidates = await this.vectorDBManager.deduplicateResults(
                flattenedResults,
                finalQueryVector,
                {
                    stage: 'shotgun-candidate-pool',
                    semantic: true,
                    semanticThreshold: this.ragParams?.KnowledgeBaseManager
                        ?.resultDeduplication?.semanticThreshold
                }
            );
        }

        // 🌊 RiverMemo 独立引擎重排。
        // 时间路结果是显式日期约束，不交给 RiverMemo 改写；其余语义/BM25 候选统一进入
        // Topology V3。@ 语法产生的 ghostTags 原样作为 coreTags 传给 V9 源观测。
        // 纯原生联合路径已完成 Topology V3 时不得再次重排。
        if (useRiverMemo && !riverMemoAlreadyRanked && candidates.length > 0) {
            const timeOnlyCandidates = candidates.filter(candidate => candidate.source === 'time');
            const riverCandidates = candidates.filter(candidate => candidate.source !== 'time');
            const riverTopK = Math.max(
                finalK,
                useRerank
                    ? Math.round(finalK * this.rerankConfig.multiplier)
                    : finalK
            ) + dedupBuffer;

            if (riverCandidates.length > 0) {
                const riverResult = await this._rerankRAGCandidatesWithRiverMemo({
                    queryVector: finalQueryVector,
                    queryText: userContent,
                    candidates: riverCandidates,
                    diaryNames,
                    topK: riverTopK,
                    coreTags: ghostTags,
                    baseTagBoost: defaultTagWeight
                });
                candidates = [...riverResult.results, ...timeOnlyCandidates];
                riverMemoInfoForBroadcast = riverResult.meta;
                metadata.retrievalEngine = 'rivermemo_v5';
                metadata.engine = 'RiverMemo V5';
            } else {
                candidates = timeOnlyCandidates;
            }
        }

        // --- 🌟 统一后置处理 (TimeDecay -> Rerank -> Truncate) ---

        // 1. TimeDecay: 在截断前对全量结果应用衰减并重排
        if (useTimeDecay && candidates.length > 0) {
            const globalDecayConfig = this.ragParams?.RAGDiaryPlugin?.timeDecay || {};
            candidates = this._applyTimeDecay(candidates, timeDecayMatch, globalDecayConfig);
        }

        // 2. Rerank & Merge: 对处理后的结果进行最终精排与合并
        if (nativeParallelRanked) {
            finalResultsForBroadcast = candidates.slice(0, finalK);
        } else if (useTime && timeRanges && timeRanges.length > 0) {
            // 🌟 V5.4: 在 Time 模式下，强制执行语义/时间双路分配，防止 TimeDecay 或高分语义结果导致时间轴逻辑失效
            // 默认 80/20；可用 ::Time0.1 / ::Time0.3 显式控制时间路比例。
            const riverWindow = useGreenLane ? postEngineCandidateK : finalK;
            const kTime = Math.max(1, Math.round(riverWindow * timeRatio));
            const kSemantic = Math.max(1, riverWindow - kTime);

            const semanticCandidates = candidates.filter(c => c.source === 'rag');
            const timeCandidates = candidates.filter(c => c.source === 'time');

            let finalSemantic = [];
            let finalTime = [];

            if (useRerank && !useGreenLane) {
                // 分别对两路进行 Rerank（如果样本足够）
                // Rerank+ 需要每一路在进入外部精排前保留当前引擎的检索排位。
                semanticCandidates.forEach((doc, idx) => { doc.retrieval_rank = idx + 1; });
                timeCandidates.forEach((doc, idx) => { doc.retrieval_rank = idx + 1; });
                const rrfOpts = useRerankPlus ? { alpha: rrfAlpha } : null;
                // 语义路重排
                if (semanticCandidates.length > 0) {
                    finalSemantic = await this._rerankDocuments(userContent, semanticCandidates, kSemantic, rrfOpts, rankOptions);
                }
                // 时间路重排（时间路通常较少，如果不足 kTime 则全取）
                if (timeCandidates.length > 0) {
                    finalTime = await this._rerankDocuments(userContent, timeCandidates, kTime, rrfOpts, rankOptions);
                }
            } else {
                semanticCandidates.sort((a, b) => (b.score || 0) - (a.score || 0));
                timeCandidates.sort((a, b) => (b.score || 0) - (a.score || 0));
                finalSemantic = semanticCandidates.slice(0, kSemantic);
                finalTime = timeCandidates.slice(0, kTime);
            }
            finalResultsForBroadcast = [...finalSemantic, ...finalTime];
        } else if (useRerank && !useGreenLane && candidates.length > 0) {
            candidates.forEach((doc, idx) => { doc.retrieval_rank = idx + 1; });
            const rrfOpts = useRerankPlus ? { alpha: rrfAlpha } : null;
            finalResultsForBroadcast = await this._rerankDocuments(userContent, candidates, finalK, rrfOpts, rankOptions);
        } else {
            // 默认按 score 排序并截断
            candidates.sort((a, b) => (b.score || 0) - (a.score || 0));
            finalResultsForBroadcast = candidates.slice(0, useGreenLane ? postEngineCandidateK : finalK);
        }

        if (greenTask) {
            const external = await greenTask;
            const timeQuota = useTime ? Math.max(1, Math.round(finalK * timeRatio)) : 0;
            if (external.error) {
                console.warn(`[RAGDiaryPlugin] Green lane failed; keeping River order: ${external.error.message}`);
                finalResultsForBroadcast = this._applyTimeQuota(
                    finalResultsForBroadcast, finalResultsForBroadcast, finalK, timeQuota
                );
            } else {
                finalResultsForBroadcast = this._fuseIndependentRankings(
                    finalResultsForBroadcast, external.value.results, rrfAlpha, finalK, timeQuota
                );
            }
            const diagnostics = {
                ...external.value?.diagnostics?.nativeRerank,
                parallel: true, independentPools: true,
                error: external.error?.message || null,
                totalMs: Date.now() - greenStartedAt,
                alpha: rrfAlpha,
                riverWeight: 1 - rrfAlpha,
                weightMode: rankOptions.autoRrfAlpha && canUseNativeRiverFullPath ? 'omega-v1' : 'fixed',
                omega: typeof fusionOmega === 'number' && Number.isFinite(fusionOmega) ? fusionOmega : null
            };
            riverMemoInfoForBroadcast = { ...riverMemoInfoForBroadcast, nativeRerank: diagnostics };
            console.log(`[RAGDiaryPlugin] Green lane RRF: diaries=${dbScopeKey}, backend=${useJev ? 'jev' : 'rerank'}, httpReadyMs=${diagnostics.httpReadyMs ?? 'n/a'}, totalMs=${diagnostics.totalMs}, returned=${finalResultsForBroadcast.length}, degraded=${!!external.error}.`);
        }

        // 统一添加 source 标识并格式化；时间路 chunk 缺 date 时从本请求已加载的日期索引补上。
        const diaryDates = new Map(diaryNames
            .flatMap(name => requestCache?.diaryDateIndex?.get(name) || [])
            .map(meta => [meta.relativePath, meta.date]));
        finalResultsForBroadcast = finalResultsForBroadcast.map(r => {
            const date = r.source === 'time' && !r.date && diaryDates.get(r.fullPath || r.sourceFile);
            return date ? { ...r, date } : { ...r, source: r.source || 'rag' };
        });

        // 🌟 Time 连续性补充：主召回完成后，额外追加最近 3 条，不占用 K，并与主结果去重
        if (extraContinuityResults.length > 0) {
            const existingTexts = new Set(
                finalResultsForBroadcast
                    .map(r => r.text?.trim())
                    .filter(Boolean)
            );

            const dedupedContinuityResults = extraContinuityResults.filter(r => {
                const textKey = r.text?.trim();
                if (!textKey || existingTexts.has(textKey)) return false;
                existingTexts.add(textKey);
                return true;
            });

            if (dedupedContinuityResults.length > 0) {
                finalResultsForBroadcast = [...finalResultsForBroadcast, ...dedupedContinuityResults];
                console.log(`[RAGDiaryPlugin] Time continuity recall: Appended ${dedupedContinuityResults.length} extra recent chunks outside K=${finalK}.`);
            }
        }

        // 🌟 V10: 联想共现发现 - 每个已召回 chunk 作为种子，在同一虚拟索引范围内搜索并提取共现结果。
        // 所有 ::Associate 二次联想统一进入 RiverMemo，保留跨种子共现和合并规则。
        if (useAssociate && finalResultsForBroadcast && finalResultsForBroadcast.length > 0) {
            const targetDiaries = associateDiaries.length > 0 ? associateDiaries : diaryNames;
            const associateResults = await this._applyAssociativeDiscovery(
                finalResultsForBroadcast,
                targetDiaries,
                finalK,
                useRiverMemo ? null : (tagWeight ?? defaultTagWeight),
                {
                    useRiverMemo,
                    riverBaseTagBoost: defaultTagWeight
                }
            );
            if (associateResults.length > 0) {
                finalResultsForBroadcast = [...finalResultsForBroadcast, ...associateResults];
            }
        }

        // 🌟 V9: 父文档展开 - 将命中的 chunk 展开为完整日记文件（按文件去重）— 始终在最后执行
        if (useExpand && finalResultsForBroadcast && finalResultsForBroadcast.length > 0) {
            finalResultsForBroadcast = await this._expandChunksToFullDocuments(finalResultsForBroadcast, dbScopeKey, requestCache);
        }

        // 🧹 最终输出去重：在 Time 连续性、Associate 与 Expand 全部完成后统一收口。
        // 使用比候选池更高的语义阈值，只消除几乎相同的结果；异常由 KBM 门面安全回退到硬去重。
        if (finalResultsForBroadcast && finalResultsForBroadcast.length > 0) {
            const finalDedupConfig = this.ragParams?.KnowledgeBaseManager?.resultDeduplication || {};
            finalResultsForBroadcast = await this.vectorDBManager.deduplicateResults(
                finalResultsForBroadcast,
                finalQueryVector,
                {
                    stage: 'final-output',
                    semantic: true,
                    semanticThreshold: finalDedupConfig.finalSemanticThreshold ?? 0.97,
                    maxResults: Math.max(1, finalResultsForBroadcast.length)
                }
            );
        }

        if (useTime && timeRanges && timeRanges.length > 0) {
            retrievedContent = this.formatCombinedTimeAwareResults(finalResultsForBroadcast, timeRanges, dbScopeKey, metadata);
        } else if (useGroup) {
            retrievedContent = this.formatGroupRAGResults(finalResultsForBroadcast, displayName, activatedGroups, metadata);
        } else {
            retrievedContent = this.formatStandardResults(finalResultsForBroadcast, displayName, metadata);
        }

        // 🌟 应用 Truncate 过滤逻辑
        if (truncateThreshold > 0 && finalResultsForBroadcast && finalResultsForBroadcast.length > 0) {
            const beforeCount = finalResultsForBroadcast.length;
            finalResultsForBroadcast = finalResultsForBroadcast.filter(r => {
                const score = r.rerank_score ?? r.score ?? 0;
                return score >= truncateThreshold;
            });
            const afterCount = finalResultsForBroadcast.length;

            if (beforeCount !== afterCount) {
                console.log(`[RAGDiaryPlugin] Truncate applied: ${beforeCount} -> ${afterCount} items (Threshold: ${truncateThreshold})`);

                // 如果过滤后变为空，且原本有内容，需要重新生成内容
                if (afterCount === 0) {
                    retrievedContent = '';
                } else if (useTime && timeRanges && timeRanges.length > 0) {
                    retrievedContent = this.formatCombinedTimeAwareResults(finalResultsForBroadcast, timeRanges, dbScopeKey, metadata);
                } else if (useGroup) {
                    retrievedContent = this.formatGroupRAGResults(finalResultsForBroadcast, displayName, activatedGroups, metadata);
                } else {
                    retrievedContent = this.formatStandardResults(finalResultsForBroadcast, displayName, metadata);
                }
            }
        }

        // 在 ::Rerank / ::Truncate / k 裁剪与最终去重全部完成后，统一按 Agent 真实可见结果采集 V3 记忆桥快照
        this._collectV3DiaryBridgeChunks(finalResultsForBroadcast, v3DiarySnapshot, requestCache, true);

        if (returnRawResults) {
            return finalResultsForBroadcast || [];
        }

        // 🌟 V7: Base64Memo 附件提取逻辑（保留单篇日记 file:/// 超栈追踪路径与日记本名）
        if (modifiers.includes('::Base64Memo') && (retrievedContent || (finalResultsForBroadcast && finalResultsForBroadcast.length > 0))) {
            const attachmentItems = AttachmentMemoUtils.extractAttachmentsFromResults(
                finalResultsForBroadcast,
                retrievedContent,
                dbScopeKey
            );
            if (attachmentItems.length > 0) {
                collectedAttachments.push(...attachmentItems);
                console.log(`[RAGDiaryPlugin] 🌟 V7: 从召回内容中提取了 ${attachmentItems.length} 个带路径溯源的附件链接`);
            }
        }

        if (this.pushVcpInfo && finalResultsForBroadcast) {
            try {
                // ✅ 新增：根据相关度分数对结果进行排序
                // 🌟 V10.1: rag/time 优先于 associate，确保原始召回结果在广播中不被挤出
                finalResultsForBroadcast.sort((a, b) => {
                    const aIsAssociate = a.source === 'associate' ? 1 : 0;
                    const bIsAssociate = b.source === 'associate' ? 1 : 0;
                    if (aIsAssociate !== bIsAssociate) return aIsAssociate - bIsAssociate; // rag/time 排前
                    const scoreA = a.rrf_score ?? a.rerank_score ?? a.score ?? -1;
                    const scoreB = b.rrf_score ?? b.rerank_score ?? b.score ?? -1;
                    return scoreB - scoreA;
                });

                const cleanedResults = this._cleanResultsForBroadcast(finalResultsForBroadcast);
                vcpInfoData = {
                    type: 'RAG_RETRIEVAL_DETAILS',
                    dbName: dbScopeKey,
                    diaryNames: isVirtualIndex ? diaryNames : undefined,
                    virtualIndex: isVirtualIndex,
                    query: combinedQueryForDisplay,
                    k: finalK,
                    useTime: useTime,
                    useGroup: useGroup,
                    useRiverMemo: useRiverMemo,
                    riverMemo: riverMemoInfoForBroadcast,
                    useRerank: useRerank,
                    useJevRerank: useRerank && useJev,
                    jevPreset: useRerank && useJev ? jevPreset : undefined,
                    useRerankPlus: useRerankPlus, // 🌟 Rerank+ (RRF) 模式标识
                    rrfAlpha: rrfAlpha, // 🌟 RRF 权重参数
                    useExpand: useExpand, // 🌟 V9: 父文档展开标识
                    useAssociate: useAssociate, // 🌟 V10: 联想共现标识
                    useBM25: useBM25,
                    bm25Mode: bm25Mode,
                    bm25QueryTokens: bm25InfoForBroadcast?.queryTokens,
                    bm25MatchedCount: bm25InfoForBroadcast?.matchedCount,
                    bm25Weight: bm25InfoForBroadcast?.bm25Weight,
                    bm25VectorWeight: bm25InfoForBroadcast?.vectorWeight,
                    associateCount: useAssociate ? (finalResultsForBroadcast?.filter(r => r.source === 'associate').length || 0) : undefined,
                    coreTags: ghostTags.map(tag => tag?.name || String(tag)),
                    timeRatio: useTime ? timeRatio : undefined,
                    timeRanges: (useTime && Array.isArray(timeRanges)) ? timeRanges.map(r => {
                        try {
                            return {
                                start: (r.start && typeof r.start.toISOString === 'function') ? r.start.toISOString() : String(r.start),
                                end: (r.end && typeof r.end.toISOString === 'function') ? r.end.toISOString() : String(r.end)
                            };
                        } catch (e) {
                            return { error: 'Invalid date format', raw: String(r) };
                        }
                    }) : undefined,
                    // 🌟 限制广播结果数量和长度，防止 payload 过大导致广播失败
                    results: cleanedResults.slice(0, 20),
                    // RiverMemo 直接透传曲线投影阶段已有的 per-chunk Tag，
                    // 与 TagMemo 一样生成统计，但不触发任何额外 Tag 查询。
                    tagStats: (useRiverMemo || tagWeight !== null)
                        ? this._aggregateTagStats(cleanedResults)
                        : undefined
                };

                // 🛡️ 优化：移除冗余的 JSON 序列化，直接推送对象以减少 CPU 阻塞
                try {
                    this.pushVcpInfo(vcpInfoData);
                } catch (innerError) {
                    console.error('[RAGDiaryPlugin] VCPInfo broadcast failed:', innerError.message || innerError);
                    // 降级广播：只发送核心元数据
                    try {
                        this.pushVcpInfo({
                            type: 'RAG_RETRIEVAL_DETAILS',
                            dbName: dbScopeKey,
                            error: 'Detailed stats broadcast failed: ' + (innerError.message || 'Unknown error')
                        });
                    } catch (e) { }
                }
            } catch (broadcastError) {
                console.error(`[RAGDiaryPlugin] Critical error during VCPInfo preparation:`, broadcastError.message || broadcastError);
            }
        }

        // 4️⃣ 保存到缓存
        if (Array.isArray(v3DiaryChunksOut) && v3DiarySnapshot.length > 0) {
            v3DiaryChunksOut.push(...v3DiarySnapshot);
        }
        this._setCachedResult(cacheKey, {
            content: retrievedContent,
            vcpInfo: vcpInfoData,
            v3ActiveDiaryChunks: v3DiarySnapshot
        });

        return retrievedContent;
    }

    /**
     * 将限定日记本作用域内的候选交给 RiverMemo Topology V3。
     * 不做静默引擎回退：RiverMemo 不可用或返回坏结果时抛错，由占位符外层生成明确失败信息。
     */
    _omegaRrfAlpha(omega) {
        if (typeof omega !== 'number' || !Number.isFinite(omega) || omega < 0 || omega > 1) return 0.5;
        // Alpha is the EXTERNAL weight: Omega .4 => RM .3; Omega .9 => RM .7.
        return 1 - Math.max(0.3, Math.min(0.7, 0.5 + 0.8 * (omega - 0.65)));
    }

    // timeQuota > 0 keeps the best River-order Time entries (the ::Time route quota);
    // the remaining slots come from the fused ranking of non-Time entries.
    _fuseIndependentRankings(river, external, alpha = 0.5, limit = 10, timeQuota = 0) {
        const weight = Math.max(0, Math.min(1, Number(alpha ?? 0.5)));
        const merged = new Map();
        const identity = doc => {
            const id = Number(doc.chunkId ?? doc.id);
            return Number.isSafeInteger(id) && id > 0 ? `id:${id}` : `text:${String(doc.text || '').trim()}`;
        };
        for (const [items, contribution, rankField] of [
            [river, 1 - weight, 'retrieval_rank'],
            [external, weight, 'rerank_rank']
        ]) {
            const seen = new Set();
            for (const doc of items || []) {
                const key = identity(doc);
                if (seen.has(key)) continue;
                seen.add(key);
                const rank = seen.size;
                const previous = merged.get(key);
                const result = previous || { ...doc, rrf_score: 0 };
                if (rankField === 'rerank_rank' && doc.rerank_score !== undefined) {
                    result.rerank_score = doc.rerank_score;
                }
                result[rankField] = rank;
                result.rrf_score += contribution / (60 + rank);
                merged.set(key, result);
            }
        }
        const ranked = [...merged.values()].filter(doc => doc.rrf_score > 0)
            .sort((a, b) => b.rrf_score - a.rrf_score
                || identity(a).localeCompare(identity(b)));
        return this._applyTimeQuota(ranked, [...merged.values()], limit, timeQuota);
    }

    // ::Time 路名额：语义路按 ordered 的顺序，时间路取 river 顺序里最靠前的 timeQuota 条；
    // 名额规则与非 GreenLane 路径相同（语义路至少 1 条）。没有时间条目时等同于截断到 limit。
    _applyTimeQuota(ordered, river, limit, timeQuota) {
        const time = timeQuota > 0 ? river.filter(doc => doc.source === 'time').slice(0, timeQuota) : [];
        if (time.length === 0) return ordered.slice(0, limit);
        const semantic = ordered.filter(doc => doc.source !== 'time')
            .slice(0, Math.max(1, limit - time.length));
        return [...semantic, ...time];
    }

    async _rerankRAGCandidatesWithRiverMemo({
        queryVector,
        queryText,
        candidates,
        diaryNames,
        topK,
        coreTags = [],
        baseTagBoost = 0.6
    }) {
        if (!this.vectorDBManager || typeof this.vectorDBManager.rerankWithRiverMemoAsync !== 'function') {
            const error = new Error('RiverMemo 异步生产接口不可用');
            error.code = 'RIVERMEMO_ASYNC_INTERFACE_UNAVAILABLE';
            throw error;
        }

        const normalizedCandidates = (Array.isArray(candidates) ? candidates : [])
            .map(candidate => {
                const id = Number(candidate?.chunkId ?? candidate?.id ?? candidate?.label);
                if (!Number.isFinite(id) || id <= 0 || !candidate?.text) return null;
                return {
                    ...candidate,
                    id,
                    chunkId: id,
                    bm25Score: Math.max(0, Number(candidate.bm25Score) || 0)
                };
            })
            .filter(Boolean);
        if (normalizedCandidates.length === 0) {
            return { results: [], meta: null };
        }

        const normalizedDiaryNames = [...new Set(
            (Array.isArray(diaryNames) ? diaryNames : [diaryNames])
                .map(name => String(name || '').trim())
                .filter(Boolean)
        )];
        const allowedFileIds = normalizedDiaryNames.length > 0
            && typeof this.vectorDBManager.getFileIdsByDiaries === 'function'
            ? await this.vectorDBManager.getFileIdsByDiaries(normalizedDiaryNames)
            : [];
        if (allowedFileIds.length === 0) {
            const error = new Error('RiverMemo 无法建立显式日记本文件权限作用域');
            error.code = 'RIVERMEMO_EMPTY_PERMISSION_SCOPE';
            throw error;
        }

        const result = await this.vectorDBManager.rerankWithRiverMemoAsync(
            {
                text: String(queryText || ''),
                vector: queryVector instanceof Float32Array
                    ? queryVector
                    : new Float32Array(queryVector)
            },
            normalizedCandidates,
            {
                agentId: null,
                diaryNames: normalizedDiaryNames,
                allowedFileIds,
                deniedFileIds: [],
                visibilityMode: 'explicit_sql_scope',
                permissions: {
                    allowPublic: false,
                    allowOwn: false,
                    allowAuthorized: true,
                    allowOtherAgentPublic: false,
                    allowUnknownProvenance: false
                }
            },
            {
                topK: Math.max(1, Math.floor(Number(topK) || 1)),
                coreTags: Array.isArray(coreTags) ? coreTags : [],
                sourceObservationConfig: {
                    baseTagBoost: Math.max(0, Number(baseTagBoost) || 0),
                    coreBoostFactor: 1.33
                },
                includeTrace: false
            }
        );

        if (!result || !Array.isArray(result.results)) {
            const error = new Error('RiverMemo 返回了无效结果');
            error.code = 'RIVERMEMO_INVALID_RESULT';
            throw error;
        }

        const results = result.results.map(item => ({
            ...item,
            score: Number(item.score) || 0,
            original_score: Number(item.originalScore ?? item.original_score) || 0,
            // RiverMemo 已将 KNN/BM25 等语义候选统一成一个拓扑排序结果；
            // 对上层 Time 双路分配而言它们都属于语义路。原来源保留在诊断字段。
            source: 'rag',
            riverMemoSource: item.source || 'rag',
            riverMemo: {
                artifactSig: result.artifactSig || null,
                queryId: result.queryId || null,
                omega: Number(item.omega) || 0,
                regime: item.riverRegime || result.omega?.regime || null,
                role: item.role || null,
                topologyBonus: Number(item.topologyBonus) || 0,
                anchorBonus: Number(item.anchorBonus) || 0
            }
        }));

        console.log(
            `[RAGDiaryPlugin] 🌊 RiverMemo: offered=${normalizedCandidates.length}, ` +
            `ranked=${result.diagnostics?.rankedCandidates || 0}, returned=${results.length}, ` +
            `Ω=${Number(result.omega?.omega || 0).toFixed(4)}, ` +
            `regime=${result.omega?.regime || 'unknown'}`
        );

        return {
            results,
            meta: {
                artifactSig: result.artifactSig || null,
                queryId: result.queryId || null,
                omega: Number(result.omega?.omega) || 0,
                regime: result.omega?.regime || null,
                queryTags: result.queryTags || {
                    matchedTags: [],
                    coreTagsMatched: [],
                    sourceMode: null
                },
                offeredCandidates: normalizedCandidates.length,
                rankedCandidates: result.diagnostics?.rankedCandidates || 0,
                returnedCandidates: results.length
            }
        };
    }


    //####################################################################################
    //## 🌟 V9: Parent Document Expansion - 父文档展开
    //####################################################################################

    /**
     * 🌟 V9: 父文档展开 (Parent Document Expansion)
     * 将命中的 chunk 结果展开为其所属的完整日记文件内容。
     * 同一文件的多个 chunk 命中只展开一次，保留最高分。
     *
     * @param {Array} results - 搜索结果数组，每个元素需包含 fullPath 字段
     * @param {string} dbName - 日记本名称
     * @returns {Promise<Array>} 展开后的结果数组（每个元素的 text 为完整文件内容）
     */
    async _expandChunksToFullDocuments(results, dbName, requestCache = null) {
        if (!results || results.length === 0) return results;

        // 1. 按 fullPath 分组，保留每个文件的最高分和元数据
        const fileMap = new Map(); // fullPath → { bestScore, bestResult, chunkCount }
        const noPathResults = []; // 没有 fullPath 的结果保持原样

        for (const r of results) {
            const filePath = r.fullPath;
            if (!filePath) {
                noPathResults.push(r);
                continue;
            }

            if (!fileMap.has(filePath)) {
                fileMap.set(filePath, {
                    bestScore: r.rrf_score ?? r.rerank_score ?? r.score ?? 0,
                    bestResult: r,
                    chunkCount: 1
                });
            } else {
                const existing = fileMap.get(filePath);
                existing.chunkCount++;
                const currentScore = r.rrf_score ?? r.rerank_score ?? r.score ?? 0;
                // 🌟 V10.1 修复：Expand 去重时，rag/time 身份优先于 associate
                // 防止同一文件的 associate chunk（可能分数更高）覆盖原始 rag 的 source 标记
                const existingIsOriginal = existing.bestResult.source !== 'associate';
                const currentIsAssociate = r.source === 'associate';
                if (currentScore > existing.bestScore && !(existingIsOriginal && currentIsAssociate)) {
                    existing.bestScore = currentScore;
                    existing.bestResult = r;
                } else if (!existingIsOriginal && !currentIsAssociate) {
                    // 反向修复：如果现有是 associate 而新来的是 rag/time，无论分数都替换
                    existing.bestScore = Math.max(existing.bestScore, currentScore);
                    existing.bestResult = r;
                }
            }
        }

        // 2. 读取每个唯一文件的完整内容
        const expandedResults = [];
        let expandedFileCount = 0;
        let totalChunksCollapsed = 0;

        const expandedEntries = await Promise.allSettled(
            Array.from(fileMap.entries()).map(async ([filePath, info]) => {
                try {
                    const absolutePath = path.join(dailyNoteRootPath, filePath);
                    let fullContent = requestCache?.fullDocumentCache?.get(filePath);
                    if (!fullContent) {
                        fullContent = await fs.readFile(absolutePath, 'utf-8');
                        requestCache?.fullDocumentCache?.set(filePath, fullContent);
                    }

                    return {
                        ...info.bestResult,
                        text: fullContent,
                        score: info.bestScore,
                        _expanded: true,
                        _originalChunkCount: info.chunkCount,
                        _expandedFilePath: filePath
                    };
                } catch (e) {
                    console.warn(`[RAGDiaryPlugin] Expand: 文件读取失败 "${filePath}": ${e.message}，回退到原始 chunk`);
                    return info.bestResult;
                }
            })
        );

        for (const entry of expandedEntries) {
            if (entry.status !== 'fulfilled') continue;
            const result = entry.value;
            expandedResults.push(result);
            if (result?._expanded) {
                expandedFileCount++;
                totalChunksCollapsed += result._originalChunkCount || 0;
            }
        }

        // 3. 合并无路径结果并按分数排序
        expandedResults.push(...noPathResults);
        expandedResults.sort((a, b) => {
            const scoreA = a.rrf_score ?? a.rerank_score ?? a.score ?? 0;
            const scoreB = b.rrf_score ?? b.rerank_score ?? b.score ?? 0;
            return scoreB - scoreA;
        });

        console.log(`[RAGDiaryPlugin] 🌟 Expand: ${results.length} chunks → ${expandedResults.length} 完整文档 (${expandedFileCount} 文件展开, ${totalChunksCollapsed} chunks 合并)`);
        return expandedResults;
    }

    //####################################################################################
    //## 🌟 V10: Associative Co-occurrence Discovery - 联想共现发现
    //####################################################################################

    /**
     * 🌟 V10: 联想共现发现 (Associative Co-occurrence Discovery)
     * 将已召回的 n 个 chunk 作为种子，每个种子在目标索引中执行联想搜索，
     * 产生 n 组结果。从中提取在 ≥2 组中共现的结果，作为"潜在认知共现"额外追加。
     *
     * ::RiverMemo::Associate 使用 Rust Native Query Plan + RiverMemo Topology V3；
     * 普通 ::Associate 保留既有 KNN/TagMemo 搜索。两条路径共享相同的跨种子
     * 共现判定、原始结果排除和最终排序规则。
     *
     * 聚合模式下，种子会跨所有聚合日记本索引搜索，实现真正的跨域认知关联。
     * 结果为额外追加，不占用原始 K 配额。
     *
     * @param {Array} seedResults - 原始召回结果（每个需包含 text 字段）
     * @param {string[]} targetDiaries - 联想搜索的目标日记本列表
     * @param {number} dynamicK - 每个种子的联想搜索深度
     * @param {number|null} associateTagWeight - 旧路径的 TagMemo 权重
     * @param {{useRiverMemo?: boolean, riverBaseTagBoost?: number}} options - 联想引擎配置
     * @returns {Promise<Array>} 共现结果数组（source='associate'）
     */
    async _applyAssociativeDiscovery(
        seedResults,
        targetDiaries,
        dynamicK,
        associateTagWeight = null,
        options = {}
    ) {
        if (!seedResults || seedResults.length === 0 || !targetDiaries || targetDiaries.length === 0) {
            return [];
        }

        // 1. 为每个种子 chunk 从数据库获取向量
        const seedChunks = [];
        for (const r of seedResults) {
            if (!r.text) continue;
            try {
                let vec = null;
                if (r.vector) {
                    vec = r.vector;
                } else if (r.chunkId && typeof this.vectorDBManager.getVectorByChunkId === 'function') {
                    vec = await this.vectorDBManager.getVectorByChunkId(r.chunkId);
                }

                // 兼容旧结果对象：没有 chunkId 时才回退到全文精确匹配。
                if (!vec) {
                    vec = await this.vectorDBManager.getVectorByText(null, r.text);
                }

                if (vec) {
                    seedChunks.push({ text: r.text.trim(), vector: vec, fullPath: r.fullPath, chunkId: r.chunkId });
                }
            } catch (e) {
                // 向量获取失败，跳过该种子
            }
        }

        // 至少需要 2 个有效种子才能做共现分析
        if (seedChunks.length < 2) {
            console.log(`[RAGDiaryPlugin] Associate: 有效种子不足 (${seedChunks.length}<2)，跳过联想`);
            return [];
        }

        // 2. 构建原始结果的双重排除集（文本指纹 + 文件路径，防止种子交叉引用泄露）
        const originalTextSet = new Set(seedResults.map(r => r.text?.trim()).filter(Boolean));
        const originalPathSet = new Set(seedResults.map(r => r.fullPath).filter(Boolean));

        // 3. 每个种子在同一个虚拟联合索引范围内执行搜索。
        // RiverMemo 分支将 ANN、候选合并、hydrate、语义去重及 Topology V3
        // 收敛到 Rust；旧路径仍由 KnowledgeBaseManager 执行联合索引搜索。
        const selectedDiaries = [...new Set(
            targetDiaries.map(name => String(name || '').trim()).filter(Boolean)
        )];
        const useRiverMemo = true;
        const canUseNativeRiverMemo = useRiverMemo
            && typeof this.vectorDBManager?.executeNativeRiverQuery === 'function';
        if (useRiverMemo && !canUseNativeRiverMemo) {
            const error = new Error('RiverMemo 联想需要原生联合查询接口');
            error.code = 'RIVERMEMO_ASSOCIATE_UNAVAILABLE';
            throw error;
        }

        const safeSearchK = Math.max(
            1,
            Math.min(1000, Math.floor(Number(dynamicK) || 10))
        );
        const riverConfig =
            this.ragParams?.KnowledgeBaseManager?.riverMemo?.candidateSuperset || {};
        const riverCandidateK = Math.max(
            safeSearchK,
            Math.min(
                5000,
                Math.max(
                    safeSearchK * 3,
                    Math.floor(Number(riverConfig.queryK) || 100),
                    Math.floor(Number(riverConfig.maxUnionCandidates) || 300)
                )
            )
        );
        const riverBaseTagBoost = Math.max(
            0,
            Math.min(
                1,
                Number.isFinite(Number(options.riverBaseTagBoost))
                    ? Number(options.riverBaseTagBoost)
                    : 0.6
            )
        );
        const coOccurrenceMap = new Map(); // textKey → { count, bestScore, result }

        for (let seedIdx = 0; seedIdx < seedChunks.length; seedIdx++) {
            const seed = seedChunks[seedIdx];
            const thisGroupHits = new Set(); // 本组去重：同一种子不重复计数同一结果

            let allResults = [];
            try {
                if (canUseNativeRiverMemo) {
                    const riverResult =
                        await this.vectorDBManager.executeNativeRiverQuery(
                            {
                                text: seed.text,
                                vector: seed.vector instanceof Float32Array
                                    ? seed.vector
                                    : new Float32Array(seed.vector)
                            },
                            {
                                diaryNames: selectedDiaries,
                                topK: safeSearchK,
                                candidateK: riverCandidateK,
                                sourceObservationConfig: {
                                    baseTagBoost: riverBaseTagBoost,
                                    coreBoostFactor: 1.33
                                },
                                enabled: true,
                                fallbackToLegacy: true
                            }
                        );
                    allResults = Array.isArray(riverResult?.results)
                        ? riverResult.results.map(result => ({
                            ...result,
                            _associateEngine: 'rivermemo',
                            _associateRiverMemo: {
                                artifactSig: riverResult.artifactSig || null,
                                queryId: riverResult.queryId || null,
                                omega: Number(result.omega) || 0,
                                regime:
                                    result.riverRegime
                                    || riverResult.omega?.regime
                                    || null,
                                topologyBonus:
                                    Number(result.topologyBonus) || 0,
                                anchorBonus:
                                    Number(result.anchorBonus) || 0
                            }
                        }))
                        : [];
                }
            } catch (e) {
                console.warn(
                    `[RAGDiaryPlugin] Associate seed ${seedIdx + 1}/${seedChunks.length} ` +
                    `${canUseNativeRiverMemo ? 'RiverMemo' : 'legacy'} search failed: ${e.message}`
                );
                allResults = [];
            }

            for (const r of allResults) {
                const key = r.text?.trim();
                if (!key) continue;
                // 排除种子自身和原始召回结果（双重保险：文本 + 路径）
                if (originalTextSet.has(key)) continue;
                if (r.fullPath && originalPathSet.has(r.fullPath)) continue;
                // 本组内去重
                if (thisGroupHits.has(key)) continue;
                thisGroupHits.add(key);

                if (!coOccurrenceMap.has(key)) {
                    coOccurrenceMap.set(key, { count: 1, bestScore: r.score || 0, result: r });
                } else {
                    const existing = coOccurrenceMap.get(key);
                    existing.count++;
                    if ((r.score || 0) > existing.bestScore) {
                        existing.bestScore = r.score || 0;
                        existing.result = r;
                    }
                }
            }
        }

        // 4. 提取共现结果（出现在 ≥2 个种子的联想组中）
        const associateResults = [];
        for (const [, data] of coOccurrenceMap) {
            if (data.count >= 2) {
                associateResults.push({
                    ...data.result,
                    source: 'associate',
                    _associateCoCount: data.count,
                    _associateEngine:
                        data.result._associateEngine
                        || (canUseNativeRiverMemo ? 'rivermemo' : 'legacy'),
                    score: data.bestScore
                });
            }
        }

        // 按共现次数降序，次之按分数降序
        associateResults.sort((a, b) => {
            if (b._associateCoCount !== a._associateCoCount) {
                return b._associateCoCount - a._associateCoCount;
            }
            return (b.score || 0) - (a.score || 0);
        });

        console.log(
            `[RAGDiaryPlugin] 🌟 Associate [${canUseNativeRiverMemo
                ? 'RiverMemo V5 · 黎曼双曲 Rust/Rayon'
                : 'Legacy KNN/TagMemo'}]: ` +
            `${seedChunks.length} 种子 × ${selectedDiaries.length} 索引（联合搜索）` +
            `→ ${coOccurrenceMap.size} 候选 → ${associateResults.length} 共现命中 ` +
            `(tagWeight=${canUseNativeRiverMemo
                ? riverBaseTagBoost.toFixed(3)
                : (associateTagWeight?.toFixed(3) ?? 'null')})`
        );

        return associateResults;
    }

    //####################################################################################
    //## Time-Aware RAG Logic - 时间感知RAG逻辑
    //####################################################################################

    /**
     * 🌟 新增：获取某个日记本中时间最近的 chunk
     * 用于 ::Time 场景下，在“新对话起点”补充最近记忆，增强连续性
     * @param {string} dbName
     * @param {number} limit
     * @param {Array<number>|Float32Array|null} queryVector
     * @param {Set<string>} contextDiaryPrefixes
     * @returns {Promise<Array>}
     */
    async _getRecentDiaryChunks(dbName, limit = 3, queryVector = null, contextDiaryPrefixes = new Set(), requestCache = null) {
        if (!dbName || limit <= 0) return [];

        const diaryNames = Array.isArray(dbName) ? dbName : [dbName];
        const metaGroups = await Promise.all(
            diaryNames.map(name => this._getDiaryDateIndexCached(name, requestCache))
        );
        // 连续性唤起是 K 外极小补充，不应先 hydrate 整个日记日期索引。
        // 每本的日期索引已按新到旧排序；联合日记本先各取最近 limit 个再按日期合并。
        const fileMetas = metaGroups.length === 1 ? metaGroups[0] : metaGroups
            .flatMap(metas => metas.slice(0, Math.max(1, limit)))
            .sort((a, b) => b.diaryDate.getTime() - a.diaryDate.getTime()
                || a.relativePath.localeCompare(b.relativePath));

        if (fileMetas.length === 0) return [];
        const recentFileMetas = fileMetas.slice(0, Math.max(1, limit));
        const recentFilePaths = recentFileMetas.map(meta => meta.relativePath);
        const fileDateMap = new Map(
            recentFileMetas.map(meta => [meta.relativePath, meta.date])
        );

        try {
            const chunks = await this._getChunksByFilePathsCached(recentFilePaths, requestCache);
            if (!chunks || chunks.length === 0) return [];

            let recentResults = chunks.map((chunk, index) => {
                const chunkPath = chunk.fullPath || chunk.sourceFile || '';
                const date = fileDateMap.get(chunkPath) || null;
                const sim = queryVector && chunk.vector
                    ? this.cosineSimilarity(queryVector, chunk.vector)
                    : 0;

                return {
                    ...chunk,
                    score: sim,
                    source: 'time',
                    date,
                    _recentIndex: index,
                    _isContinuityExtra: true
                };
            });

            recentResults = this._filterContextDuplicates(recentResults, contextDiaryPrefixes);
            recentResults.sort((a, b) => {
                const dateA = a.date ? diaryDayStart(a.date).getTime() : 0;
                const dateB = b.date ? diaryDayStart(b.date).getTime() : 0;
                if (dateB !== dateA) return dateB - dateA;
                return (b.score || 0) - (a.score || 0);
            });

            return recentResults.slice(0, limit);
        } catch (e) {
            console.error(`[RAGDiaryPlugin] Recent chunk recall failed for "${diaryNames.join('|')}":`, e.message);
            return [];
        }
    }

    _collectV3DiaryBridgeChunks(items, snapshot, requestCache, useRerankScore = false) {
        if (!Array.isArray(items) || items.length === 0) return;
        const ordered = useRerankScore
            ? [...items].sort((a, b) => {
                const aIsAssociate = a?.source === 'associate' ? 1 : 0;
                const bIsAssociate = b?.source === 'associate' ? 1 : 0;
                if (aIsAssociate !== bIsAssociate) return aIsAssociate - bIsAssociate;
                const scoreA = a?.rrf_score ?? a?.rerank_score ?? a?.score ?? -1;
                const scoreB = b?.rrf_score ?? b?.rerank_score ?? b?.score ?? -1;
                return scoreB - scoreA;
            })
            : items;
        for (const item of ordered.slice(0, 8)) {
            const cid = Number(item?.chunkId ?? item?.id);
            const dName = String(item?.diaryName || '');
            if (!Number.isSafeInteger(cid) || cid <= 0) continue;
            if (dName.endsWith('簇')) continue;
            const rawScore = useRerankScore
                ? (item?.rrf_score ?? item?.rerank_score ?? item?.score)
                : item?.score;
            const numRawScore = Number(rawScore);
            const entry = {
                chunkId: cid,
                diaryName: dName,
                score: (Number.isFinite(numRawScore) && numRawScore > 0) ? numRawScore : 0.05,
                topologyBonus: Math.max(0, Number(item?.riverMemo?.topologyBonus ?? item?.topologyBonus) || 0),
                riverRole: item?.riverMemo?.role || item?.riverRole || item?.role || null
            };
            snapshot.push(entry);
            if (Array.isArray(requestCache?.v3ActiveDiaryChunks)) {
                requestCache.v3ActiveDiaryChunks.push(entry);
            }
        }
    }

    _createRequestCache() {
        return {
            chunksByFilePath: new Map(),
            fullDocumentCache: new Map(),
            timeRangeFilePaths: new Map(),
            diarySimilarity: new Map(),
            diaryDateIndex: new Map(),
            metaThinkingV3Tasks: new Map(),
            v3ActiveDiaryChunks: []
        };
    }

    _getQueryVectorCacheKey(queryVector) {
        if (!queryVector || typeof queryVector.length !== 'number') return 'no-vector';
        const dim = queryVector.length;
        const sampleCount = Math.min(16, dim);
        const sample = [];
        for (let i = 0; i < sampleCount; i++) {
            const idx = Math.floor(i * dim / sampleCount);
            sample.push(Number(queryVector[idx] || 0).toFixed(6));
        }
        return `${dim}:${sample.join(',')}`;
    }

    async _getDiaryDateIndexCached(dbName, requestCache = null) {
        if (!dbName) return [];
        if (requestCache?.diaryDateIndex?.has(dbName)) {
            return requestCache.diaryDateIndex.get(dbName);
        }

        const normalizeMetas = (metas) => (Array.isArray(metas) ? metas : [])
            .filter(meta => meta && meta.relativePath && meta.date)
            .map(meta => ({
                relativePath: meta.relativePath,
                date: meta.date,
                diaryDate: meta.diaryDate || diaryDayStart(meta.date)
            }))
            .sort((a, b) => new Date(b.date) - new Date(a.date));

        if (typeof this.vectorDBManager?.getDiaryDateIndex === 'function') {
            const indexedMetas = normalizeMetas(
                await this.vectorDBManager.getDiaryDateIndex(dbName)
            );
            requestCache?.diaryDateIndex?.set(dbName, indexedMetas);
            return indexedMetas;
        }

        const characterDirPath = path.join(dailyNoteRootPath, dbName);
        const fileMetas = [];

        try {
            const files = await fs.readdir(characterDirPath);
            const diaryFiles = files.filter(file => file.toLowerCase().endsWith('.txt') || file.toLowerCase().endsWith('.md'));

            await Promise.all(diaryFiles.map(async (file) => {
                const filePath = path.join(characterDirPath, file);
                try {
                    const fd = await fs.open(filePath, 'r');
                    try {
                        const buffer = Buffer.alloc(100);
                        await fd.read(buffer, 0, 100, 0);

                        const content = buffer.toString('utf-8');
                        const firstLine = content.split('\n')[0];
                        const match = firstLine.match(/^\[?(\d{4}[-.]\d{2}[-.]\d{2})\]?/);

                        if (match) {
                            const normalizedDateStr = match[1].replace(/\./g, '-');
                            fileMetas.push({
                                relativePath: path.join(dbName, file),
                                date: normalizedDateStr,
                                diaryDate: diaryDayStart(normalizedDateStr)
                            });
                        }
                    } finally {
                        await fd.close();
                    }
                } catch (readErr) { }
            }));
        } catch (dirError) {
            if (dirError.code !== 'ENOENT') {
                console.error(`[RAGDiaryPlugin] Diary date index failed while scanning ${characterDirPath}:`, dirError.message);
            }
        }

        const normalizedFileMetas = normalizeMetas(fileMetas);
        requestCache?.diaryDateIndex?.set(dbName, normalizedFileMetas);
        return normalizedFileMetas;
    }

    async _getChunksByFilePathsCached(filePaths, requestCache = null) {
        if (!filePaths || filePaths.length === 0) return [];

        const uniquePaths = [...new Set(filePaths.filter(Boolean))];
        if (!requestCache?.chunksByFilePath) {
            return await this.vectorDBManager.getChunksByFilePaths(uniquePaths);
        }

        const missingPaths = uniquePaths.filter(filePath => !requestCache.chunksByFilePath.has(filePath));
        if (missingPaths.length > 0) {
            const chunks = await this.vectorDBManager.getChunksByFilePaths(missingPaths);
            const grouped = new Map(missingPaths.map(filePath => [filePath, []]));
            for (const chunk of chunks) {
                const chunkPath = chunk.fullPath || chunk.sourceFile || '';
                if (!grouped.has(chunkPath)) grouped.set(chunkPath, []);
                grouped.get(chunkPath).push(chunk);
            }
            for (const filePath of missingPaths) {
                requestCache.chunksByFilePath.set(filePath, grouped.get(filePath) || []);
            }
        }

        return uniquePaths.flatMap(filePath => requestCache.chunksByFilePath.get(filePath) || []);
    }

    async _getDiarySimilarityCached(dbName, queryVector, requestCache = null) {
        if (!dbName || !queryVector) return null;

        const cacheKey = `${dbName}|${this._getQueryVectorCacheKey(queryVector)}`;
        if (requestCache?.diarySimilarity?.has(cacheKey)) {
            return requestCache.diarySimilarity.get(cacheKey);
        }

        let dbNameVector = null;
        try {
            dbNameVector = await this.vectorDBManager.getDiaryNameVector(dbName);
        } catch (e) {
            dbNameVector = null;
        }

        const enhancedVector = this.enhancedVectorCache[dbName];
        if (!dbNameVector && !enhancedVector) return null;

        const baseSimilarity = dbNameVector ? this.cosineSimilarity(queryVector, dbNameVector) : 0;
        const enhancedSimilarity = enhancedVector ? this.cosineSimilarity(queryVector, enhancedVector) : 0;
        const result = {
            baseSimilarity,
            enhancedSimilarity,
            finalSimilarity: Math.max(baseSimilarity, enhancedSimilarity)
        };

        requestCache?.diarySimilarity?.set(cacheKey, result);
        return result;
    }

    async _getTimeRangeFilePathsCached(dbName, timeRange, requestCache = null) {
        if (!timeRange || !timeRange.start || !timeRange.end) return [];
        const startKey = timeRange.start instanceof Date ? timeRange.start.toISOString() : String(timeRange.start);
        const endKey = timeRange.end instanceof Date ? timeRange.end.toISOString() : String(timeRange.end);
        const cacheKey = `${dbName}|${startKey}|${endKey}`;

        if (requestCache?.timeRangeFilePaths?.has(cacheKey)) {
            return requestCache.timeRangeFilePaths.get(cacheKey);
        }

        const paths = await this._getTimeRangeFilePaths(dbName, timeRange, requestCache);
        requestCache?.timeRangeFilePaths?.set(cacheKey, paths);
        return paths;
    }

    /**
     * 🌟 新增：仅获取时间范围内的文件路径列表
     * 用于 V5 平衡召回逻辑
     */
    async _getTimeRangeFilePaths(dbName, timeRange, requestCache = null) {
        let filePathsInRange = [];

        if (!timeRange || !timeRange.start || !timeRange.end) return filePathsInRange;

        const fileMetas = await this._getDiaryDateIndexCached(dbName, requestCache);
        filePathsInRange = fileMetas
            .filter(meta => meta.diaryDate >= timeRange.start && meta.diaryDate <= timeRange.end)
            .map(meta => meta.relativePath);

        return filePathsInRange;
    }

    async getTimeRangeDiaries(dbName, timeRange) {
        // 此方法保留用于兼容旧逻辑，但 V5 逻辑已转向 _getTimeRangeFilePaths + getChunksByFilePaths
        const characterDirPath = path.join(dailyNoteRootPath, dbName);
        let diariesInRange = [];

        // 确保时间范围有效
        if (!timeRange || !timeRange.start || !timeRange.end) {
            console.error('[RAGDiaryPlugin] Invalid time range provided');
            return diariesInRange;
        }

        try {
            const files = await fs.readdir(characterDirPath);
            const diaryFiles = files.filter(file => file.toLowerCase().endsWith('.txt'));

            for (const file of diaryFiles) {
                const filePath = path.join(characterDirPath, file);
                try {
                    const content = await fs.readFile(filePath, 'utf-8');
                    const firstLine = content.split('\n')[0];
                    // V2.6: 兼容 [YYYY-MM-DD] 和 YYYY.MM.DD 两种日记时间戳格式
                    const match = firstLine.match(/^\[?(\d{4}[-.]\d{2}[-.]\d{2})\]?/);
                    if (match) {
                        const dateStr = match[1];
                        // 将 YYYY.MM.DD 格式规范化为 YYYY-MM-DD
                        const normalizedDateStr = dateStr.replace(/\./g, '-');

                        // 使用 dayjs 在配置的时区中解析日期，并获取该日期在配置时区下的开始时间
                        const diaryDate = dayjs.tz(normalizedDateStr, DEFAULT_TIMEZONE).startOf('day').toDate();

                        if (diaryDate >= timeRange.start && diaryDate <= timeRange.end) {
                            diariesInRange.push({
                                date: normalizedDateStr, // 使用规范化后的日期
                                text: content,
                                source: 'time'
                            });
                        }
                    }
                } catch (readErr) {
                    // ignore individual file read errors
                }
            }
        } catch (dirError) {
            if (dirError.code !== 'ENOENT') {
                console.error(`[RAGDiaryPlugin] Error reading character directory for time filter ${characterDirPath}:`, dirError.message);
            }
        }
        return diariesInRange;
    }

    _formatResultPathLine(result) {
        return RAGResultFormatter.formatResultPathLine(result);
    }

    _formatMemoryEntry(result, { prefix = '* ', text = null } = {}) {
        return RAGResultFormatter.formatMemoryEntry(result, { prefix, text });
    }

    formatStandardResults(searchResults, displayName, metadata) {
        return RAGResultFormatter.formatStandardResults(searchResults, displayName, metadata);
    }

    formatCombinedTimeAwareResults(results, timeRanges, dbName, metadata) {
        return RAGResultFormatter.formatCombinedTimeAwareResults(results, timeRanges, dbName, metadata);
    }

    formatGroupRAGResults(searchResults, displayName, activatedGroups, metadata) {
        return RAGResultFormatter.formatGroupRAGResults(searchResults, displayName, activatedGroups, metadata);
    }

    /**
     * 🌟 V5.3: 时间衰减重排 (Time Decay Reranking) - 独立方法
     * 前置执行：在截断前对全量结果应用衰减并重排，确保新鲜记录能顶替旧记录。
     *
     * 日期提取优先级：
     *   1. Tag: 行中的日期（AI 写日记时通常在 Tag 行附上日期，最可靠）
     *   2. 文本中的 [YYYY-MM-DD] 括号日期
     *   3. 文本首行的裸日期
     *   4. 文件名/路径中的日期（最后回退）
     *
     * 目标标签匹配：精准匹配 Tag: 行，而非扫全文，避免误伤。
     *
     * @param {Array} results - 去重后的全量结果（未截断）
     * @param {RegExpMatchArray} timeDecayMatch - ::TimeDecay 修饰符的正则匹配结果
     * @param {object} globalDecayConfig - rag_params.json 中的全局衰减配置
     * @returns {Array} 衰减并重排后的结果（已过滤低分，但未截断到 finalK）
     */
    _applyTimeDecay(results, timeDecayMatch, globalDecayConfig) {
        if (!results || results.length === 0) return results;

        const localHalfLife = timeDecayMatch[1] ? parseInt(timeDecayMatch[1]) : null;
        const localMinScore = timeDecayMatch[2] ? parseFloat(timeDecayMatch[2]) : null;
        const localTargets = timeDecayMatch[3]
            ? timeDecayMatch[3].split(',').map(t => t.trim().toLowerCase()).filter(Boolean)
            : [];

        const halfLife = localHalfLife ?? globalDecayConfig?.halfLifeDays ?? 30;
        const minScore = localMinScore ?? globalDecayConfig?.minScore ?? 0.5;
        const now = dayjs();

        console.log(`[RAGDiaryPlugin] ⏳ TimeDecay (前置): halfLife=${halfLife}d, minScore=${minScore}, targets=${localTargets.length > 0 ? localTargets.join(',') : 'ALL'}, 输入=${results.length}条`);

        let decayCount = 0;
        const decayed = results.map(result => {
            // 🌟 如果是来自 ::Time 模式的时间路结果，跳过衰减，确保显式时间查询不失效
            if (result.source === 'time') return result;

            // --- 0. 目标标签匹配：精准匹配 Tag: 行 ---
            if (localTargets.length > 0) {
                let isTarget = false;

                // 首要：从 Tag: 行精准匹配（AI 写日记时标签在此行）
                const tagLineMatch = result.text.match(/Tag:\s*([^\n]+)/i);
                if (tagLineMatch) {
                    const tagLine = tagLineMatch[1].toLowerCase();
                    isTarget = localTargets.some(tag => tagLine.includes(tag));
                }

                // 回退：匹配向量库结构化标签（支持部分匹配，如 "box" 匹配 "Box审计"）
                if (!isTarget && result.matchedTags && Array.isArray(result.matchedTags)) {
                    isTarget = localTargets.some(tag =>
                        result.matchedTags.some(t => t.toLowerCase().includes(tag))
                    );
                }

                if (!isTarget) return result; // 不在衰减名单，保持原分
            }

            // --- 1. 日期提取（优先级：Tag行 > [括号] > 首行 > 文件名）---
            let dateStr = null;

            // 首要：从 Tag: 行提取日期（格式如 "Tag: 2026-03-12, boxDecay"）
            const tagLineForDate = result.text.match(/Tag:\s*([^\n]+)/i);
            if (tagLineForDate) {
                const tagDateMatch = tagLineForDate[1].match(/(\d{4}[-./]\d{2}[-./]\d{2})/);
                if (tagDateMatch) {
                    dateStr = tagDateMatch[1].replace(/[./]/g, '-');
                }
            }

            // 次要：文本中的 [YYYY-MM-DD] 括号日期
            if (!dateStr) {
                const bracketMatch = result.text.match(/\[(\d{4}[-./]\d{2}[-./]\d{2})\]/);
                if (bracketMatch) {
                    dateStr = bracketMatch[1].replace(/[./]/g, '-');
                }
            }

            // 再次：文本首行的裸日期
            if (!dateStr) {
                const firstLineMatch = result.text.split('\n')[0].match(/^\[?(\d{4}[-./]\d{2}[-./]\d{2})\]?/);
                if (firstLineMatch) {
                    dateStr = firstLineMatch[1].replace(/[./]/g, '-');
                }
            }

            // 最后：文件名/路径中的日期
            if (!dateStr) {
                const pathSource = result.sourceFile || result.fullPath || '';
                const pathDateMatch = pathSource.match(/(\d{4}[-.]\d{2}[-.]\d{2})/);
                if (pathDateMatch) {
                    dateStr = pathDateMatch[1].replace(/\./g, '-');
                }
            }

            if (!dateStr) return result;

            const entryDate = dayjs(dateStr);
            if (!entryDate.isValid()) return result;

            const diffDays = Math.max(0, now.diff(entryDate, 'day'));
            const decayFactor = Math.pow(0.5, diffDays / halfLife);
            const originalScore = result.rerank_score ?? result.score ?? 0;
            const newScore = originalScore * decayFactor;

            decayCount++;
            if (decayCount <= 5) {
                console.log(`[RAGDiaryPlugin][Decay] Date: ${dateStr}, Age: ${diffDays}d, Factor: ${decayFactor.toFixed(4)}, Score: ${originalScore.toFixed(4)} -> ${newScore.toFixed(4)}`);
            }

            return {
                ...result,
                score: newScore,
                original_score: originalScore,
                decay_factor: decayFactor,
                diff_days: diffDays
            };
        });

        console.log(`[RAGDiaryPlugin] ⏳ TimeDecay 完成: ${decayCount}条被衰减，重新排序中...`);

        // 按衰减后的分数重新排序（这是关键：让新鲜记录自然浮上来）
        decayed.sort((a, b) => (b.score || 0) - (a.score || 0));

        // 过滤低分（在截断之前过滤，确保最终 finalK 条都是高质量的）
        if (minScore > 0) {
            const filtered = decayed.filter(r => (r.score || 0) >= minScore);
            console.log(`[RAGDiaryPlugin] ⏳ TimeDecay minScore过滤: ${decayed.length} -> ${filtered.length}条`);
            return filtered;
        }

        return decayed;
    }

    // Helper for token estimation
    _estimateTokens(text) {
        if (!text) return 0;
        // 更准确的中英文混合估算
        const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
        const otherChars = text.length - chineseChars;
        // 中文: ~1.5 token/char, 英文: ~0.25 token/char (1 word ≈ 4 chars)
        return Math.ceil(chineseChars * 1.5 + otherChars * 0.25);
    }

    _rerankDocumentsWithJev(query, documents, originalK, rrfOptions = null, rankOptions = {}) {
        return RerankService._rerankDocumentsWithJev(this, query, documents, originalK, rrfOptions, rankOptions);
    }

    _rerankDocuments(query, documents, originalK, rrfOptions = null, rankOptions = {}) {
        return RerankService._rerankDocuments(this, query, documents, originalK, rrfOptions, rankOptions);
    }

    _cleanResultsForBroadcast(results) {
        return RAGResultFormatter.cleanResultsForBroadcast(results);
    }

    /**
     * ✅ 新增：汇总Tag统计信息
     */
    _aggregateTagStats(results) {
        return RAGResultFormatter.aggregateTagStats(results);
    }

    getSingleEmbedding(text, options = {}) {
        return EmbeddingService.getSingleEmbedding(this, text, options);
    }

    //####################################################################################
    //## Cache System - 缓存系统（使用 CacheManager）
    //####################################################################################

    _generateCacheKey(params) {
        const {
            userContent = '',
            aiContent = '',
            dbName = '',
            modifiers = '',
            chainName = '',
            kSequence = [],
            dynamicK = null,
            useGroup = false,
            isAutoMode = false,
            ghostTags = [],
            autoWhitelist = null,
            autoBlacklist = null,
            isFreshTimeConversationStart = false,
            shotgunDecayFactor = null,
            shotgunHistorySegmentLimit = null,
            nativeTimePerDiaryLimit = null,
            nativeTimeGlobalLimit = null,
            kMultiplierApplied = false
        } = params;

        const currentDate = modifiers.includes('::Time')
            ? dayjs().tz(DEFAULT_TIMEZONE).format('YYYY-MM-DD')
            : 'static';

        const ghostTagString = ghostTags.map(t => `${t.isCore ? '!' : ''}${t.name}`).sort().join(',');

        const ranking = this._parseRerankModifiers(modifiers);
        return this.cacheManager.generateKey({
            riverFixEpoch: this.vectorDBManager?.riverFixCatalog?.cacheEpoch ?? 0,
            ranking: ranking.useRerank ? {
                fusionVersion: ranking.useRerankPlus ? 'independent-omega-v1' : null,
                nativeRiverQueryEnabled: this.vectorDBManager?.config?.nativeRiverQueryEnabled === true,
                useJev: ranking.useJev,
                promptHash: ranking.useJev ? crypto.createHash('sha256')
                    .update(ranking.jevPrompt || '').digest('hex') : null
            } : null,
            user: userContent.trim(),
            ai: aiContent ? aiContent.trim() : null,
            db: dbName,
            mod: modifiers,
            chain: chainName,
            k_seq: kSequence.join('-'),
            k_dyn: dynamicK,
            ...(kMultiplierApplied ? { k_multiplier_applied: true } : {}),
            group: useGroup,
            auto: isAutoMode,
            date: currentDate,
            ghosts: ghostTagString,
            auto_wl: autoWhitelist ? autoWhitelist.sort().join(',') : '',
            auto_bl: autoBlacklist ? autoBlacklist.sort().join(',') : '',
            fresh_time_start: isFreshTimeConversationStart,
            shotgun_decay: shotgunDecayFactor,
            shotgun_history_limit: shotgunHistorySegmentLimit,
            shotgun_history_enabled: this.shotgunHistoryEnabled !== false,
            native_time_per_diary_limit: nativeTimePerDiaryLimit,
            native_time_global_limit: nativeTimeGlobalLimit
        });
    }

    _getCachedResult(cacheKey) {
        if (!this.queryCacheEnabled) return null;
        return this.cacheManager.get('query', cacheKey);
    }

    _setCachedResult(cacheKey, result) {
        if (!this.queryCacheEnabled) return;
        this.cacheManager.set('query', cacheKey, result);
    }

    getCacheStats() {
        return this.cacheManager.getStats('query');
    }

    //####################################################################################
    //## Embedding Cache - 向量缓存系统（使用 CacheManager）
    //####################################################################################

    /**
     * ✅ 批量向量化方法（支持 OpenAI 兼容接口）
     */
    getBatchEmbeddings(texts, options = {}) {
        return EmbeddingService.getBatchEmbeddings(this, texts, options);
    }

    getBatchEmbeddingsCached(texts, options = {}) {
        return EmbeddingService.getBatchEmbeddingsCached(this, texts, options);
    }

    getSingleEmbeddingCached(text, options = {}) {
        return EmbeddingService.getSingleEmbeddingCached(this, text, options);
    }

    _rememberEmbeddingText(cacheKey, normalizedText) {
        return EmbeddingService._rememberEmbeddingText(this, cacheKey, normalizedText);
    }

    _textDiceSimilarity(textA, textB) {
        return EmbeddingService._textDiceSimilarity(this, textA, textB);
    }

    _getFuzzyEmbeddingOptions(options = {}) {
        return EmbeddingService._getFuzzyEmbeddingOptions(this, options);
    }

    _findFuzzyEmbeddingFromCache(text, options = {}) {
        return EmbeddingService._findFuzzyEmbeddingFromCache(this, text, options);
    }

    /**
     * ✅ 仅从缓存获取向量（不触发 API）
     * 恢复此方法以保持与 ContextVectorManager 等模块的兼容性
     */
    _getEmbeddingFromCacheOnly(text, contextRole) {
        return EmbeddingService._getEmbeddingFromCacheOnly(this, text, contextRole);
    }

    /**
     * ✅ 关闭插件，清理定时器
     */
    /**
     * 🌟 V7 新增：从文本中提取附件链接
     * 支持 http, https, file 协议
     * 排除表情包路径
     */
    _extractAttachments(text) {
        return AttachmentMemoUtils.extractAttachments(text);
    }

    /**
     * 🌟 V7 新增：获取链接内容的 Base64 及体积/压缩元数据
     */
    async _fetchAttachmentWithMeta(url) {
        const pluginCfg = this.ragParams?.RAGDiaryPlugin || {};
        return AttachmentMemoUtils.fetchAttachmentWithMeta(url, {
            logger: console,
            maxSizeMB: pluginCfg.base64MemoMaxSizeMB,
            compressThresholdMB: pluginCfg.base64MemoCompressThresholdMB
        });
    }

    /**
     * 🌟 V7 新增：获取链接内容的 Base64（向后兼容包装）
     */
    async _fetchAsBase64(url) {
        return AttachmentMemoUtils.fetchAsBase64(url, { logger: console });
    }

    //####################################################################################
    //## 🌟 V2折叠：上下文同步到 FoldingStore
    //####################################################################################

    /**
     * 将当前上下文中的 assistant 消息同步到 FoldingStore
     * 仅在内存缓存中已有向量的消息才会被写入（不触发额外 API 调用）
     * 若 assistant 块未被向量化，则不创建数据库条目，避免无意义的空向量记录。
     */
    _syncContextToFoldingStore(messages) {
        if (!this.foldingStore) return;

        let syncCount = 0;
        for (const msg of messages) {
            if (msg.role !== 'assistant') continue;

            const content = this._extractTextFromContent(msg.content);

            if (!content || content.length < 10) continue;
            // 跳过已折叠的内容
            if (content.startsWith('[VCP上下文语义折叠-')) continue;

            const sanitized = this.sanitizeForEmbedding(content, 'assistant');
            if (!sanitized) continue;

            const hash = FoldingStore.hashContent(sanitized);
            const embeddingInput = projectContextEmbeddingInput(sanitized, 'assistant');
            const vectorInputHash = FoldingStore.hashContent(embeddingInput);

            const existing = this.foldingStore.getEntry(hash);
            if (existing?.vector && (existing.vector_input_hash ?? hash) === vectorInputHash) continue;

            // 同步只消费已经存在的标准向量，不能因入库而额外调用 API。
            const vector = this._getEmbeddingFromCacheOnly(embeddingInput);

            // 关键修复：未被向量化的 assistant 块不写入 FoldingStore。
            // 空向量条目既无法参与相似度判断，也无法安全触发摘要状态机，应等待 ContextFoldingV2
            // 在真正需要折叠时向量化成功后再创建条目。
            if (!vector) continue;

            this.foldingStore.upsertVector(hash, {
                textPreview: sanitized.substring(0, 80),
                vector,
                vectorInputHash
            });
            syncCount++;
        }

        if (syncCount > 0) {
            console.log(`[RAGDiaryPlugin] V2折叠: 同步了 ${syncCount} 个新 assistant 块到 FoldingStore`);
        }
    }

    //####################################################################################
    //## 🌟 AIMemoBridge - AI 记忆总结公共接口
    //####################################################################################

    /**
     * 暴露只读的 AIMemo 候选总结接口。
     *
     * 调用方负责完成检索，只向这里传入最终候选；桥接层复用 RAGDiaryPlugin
     * 唯一持有的 AIMemoHandler、配置、预设、缓存和 VCPInfo 广播能力。
     * 不向外暴露整本日记读取或内部 TagMemo 检索，避免插件间状态耦合。
     *
     * @returns {Readonly<Object>}
     */
    getAIMemoBridge() {
        return createAIMemoBridge(this);
    }

    //####################################################################################
    //## 🌟 ContextBridge - 上下文向量引力场公开只读接口
    //####################################################################################

    /**
     * 🌟 ContextBridge: 暴露上下文向量引力场的只读查询接口
     * 供其他插件通过 PluginManager 依赖注入使用
     *
     * 设计原则：
     * 1. 只读 — Object.freeze 防止外部修改内部状态
     * 2. 懒计算 — 聚合向量按需计算，不预先生成
     * 3. 安全 — 所有方法都有空值保护，不会因调用方传入无效参数而崩溃
     *
     * 使用方式：
     *   在 plugin-manifest.json 中声明 "requiresContextBridge": true
     *   然后在 initialize(config, dependencies) 中通过 dependencies.contextBridge 获取
     *
     * @returns {Readonly<Object>} 冻结的只读接口对象
     */
    getContextBridge() {
        return createContextBridge(this);
    }

    async shutdown() {
        RAGConfigManager.stopWatchers(this);
        this.cacheManager.shutdown();

        // 🌟 V2折叠：关闭 FoldingStore
        if (this.foldingStore) {
            this.foldingStore.shutdown();
            this.foldingStore = null;
        }

        await this.semanticGroups.shutdown();
        console.log(`[RAGDiaryPlugin] 插件已关闭`);
    }
}

// 导出实例以供 Plugin.js 加载
module.exports = new RAGDiaryPlugin();