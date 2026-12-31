/**
 * ContextVectorManager - 上下文向量对应映射管理模块
 * 
 * 功能：
 * 1. 维护当前会话中所有消息（除最后一条 AI 和用户消息外）的向量映射。
 * 2. 提供模糊匹配技术，处理 AI 或用户对上下文的微小编辑。
 * 3. 为后续的“上下文向量衰减聚合系统”提供底层数据支持。
 */

const crypto = require('crypto');
const { extractTextFromContent } = require('./MessageContentUtils');
const { projectContextEmbeddingInput } = require('../../modules/contextEmbeddingInput');
const { isMetaThinkingV3Message } = require('../../modules/messageProcessor');
const { isToolResultBatchMessage } = require('../../modules/toolResultBatch');

class ContextVectorManager {
    constructor(plugin, maxVectorMapSize = 1000) {
        this.plugin = plugin;
        // 核心映射：normalizedHash -> { vector, role, normalizedText, timestamp }，有界 LRU。
        this.vectorMap = new Map();
        this.maxVectorMapSize = maxVectorMapSize;
        // 原始消息 -> { normalized, hash }，有界 LRU。
        this.normalizationCache = new Map();
        this.maxNormalizationCacheSize = 512;
        // 顺序索引：用于按顺序获取向量
        this.historyAssistantVectors = [];
        this.historyUserVectors = [];

        // 模糊匹配阈值 (0.0 ~ 1.0)，用于判断两个文本是否足够相似以复用向量，因为是用于提取特征向量所以模糊程度可以大一点
        this.fuzzyThreshold = 0.85;
        this.decayRate = 0.75; // 🌟 衰减率加快 (0.85 -> 0.75)
        this.maxContextWindow = 10; // 🌟 限制聚合窗口为最近 10 楼
    }

    /**
     * 文本归一化处理
     */
    /**
     * 提取消息文本内容（兼容 string 与多模态文本块数组）
     */
    _extractContent(msg) {
        return extractTextFromContent(msg?.content);
    }

    /**
     * 判断是否为以 [系统...] 开头的虚拟系统用户消息或元思考 V3 注入块：
     * - 显式 __vcpMetaThinkingV3__ 恒视为注入块；
     * - 失标（浅/深拷贝后）的纯公式消息，仅当其紧邻同一轮后续真实 user 发言上方时视为注入块，
     *   保留用户单独发送纯公式作为真实历史发言的能力。
     */
    _isVirtualSystemUser(msg, messages = null, index = -1) {
        if (msg?.role !== 'user') return false;
        const text = this._extractContent(msg);
        if (
            msg.__vcpMetaThinkingV3__
            || /^\s*\[系统/.test(text)
            || /^\s*<!--\s*VCP_TOOL_PAYLOAD\s*-->/.test(text)
            || isToolResultBatchMessage(msg)
        ) {
            return true;
        }
        if (Array.isArray(messages) && index >= 0 && isMetaThinkingV3Message(msg)) {
            for (let j = index + 1; j < messages.length; j++) {
                const next = messages[j];
                if (!next || next.role === 'assistant') break;
                if (next.role !== 'user' || next.__vcpMetaThinkingV3__ || isMetaThinkingV3Message(next)) continue;
                const nextText = this._extractContent(next);
                if (/^\s*\[系统/.test(nextText) || /^\s*<!--\s*VCP_TOOL_PAYLOAD\s*-->/.test(nextText) || isToolResultBatchMessage(next)) continue;
                return true;
            }
        }
        return false;
    }

    _normalize(text) {
        if (!text) return '';
        // 复用插件的清理逻辑
        let cleaned = this.plugin._stripHtml(text);
        cleaned = this.plugin._stripEmoji(cleaned);
        cleaned = this.plugin._stripToolMarkers(cleaned); // ✅ 新增：同步净化工具调用噪音
        // 移除多余空格、换行，转小写
        return cleaned.toLowerCase()
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * 生成内容哈希
     */
    _generateHash(text) {
        return crypto.createHash('sha256').update(text).digest('hex');
    }

    /** 复用历史消息归一化结果与哈希（>64KB 自动切换为定长 SHA-256 缓存键，支持任意长度历史消息跨轮 O(1) 命中）。 */
    _getNormalizedAndHash(content, role) {
        if (!content) return { input: '', normalized: '', hash: this._generateHash('') };
        const cacheKey = `${role ?? ''}:${content.length <= 65536
            ? content
            : `__raw_sha256:${content.length}:${this._generateHash(content)}`}`;
        const cached = this.normalizationCache.get(cacheKey);
        if (cached !== undefined) {
            this.normalizationCache.delete(cacheKey);
            this.normalizationCache.set(cacheKey, cached);
            return cached;
        }

        const input = typeof this.plugin.sanitizeForEmbedding === 'function'
            ? projectContextEmbeddingInput(this.plugin.sanitizeForEmbedding(content, role), role)
            : content;
        const normalized = this._normalize(input);
        const hash = this._generateHash(typeof this.plugin.sanitizeForEmbedding === 'function' ? input : normalized);
        const record = { input, normalized, hash };
        if (normalized.length <= 5000000) {
            if (this.normalizationCache.size >= this.maxNormalizationCacheSize) {
                const oldestKey = this.normalizationCache.keys().next().value;
                if (oldestKey !== undefined) this.normalizationCache.delete(oldestKey);
            }
            this.normalizationCache.set(cacheKey, record);
        }
        return record;
    }

    _getBigrams(str) {
        const bigrams = new Set();
        for (let i = 0; i < str.length - 1; i++) {
            bigrams.add(str.substring(i, i + 2));
        }
        return bigrams;
    }

    /** 字符 Bigram Set Dice 相似度。 */
    _calculateSimilarity(str1, str2) {
        if (str1 === str2) return 1.0;
        if (str1.length < 2 || str2.length < 2) return 0;
        const b1 = this._getBigrams(str1);
        const b2 = this._getBigrams(str2);
        return this._calculateSimilarityFromBigrams(b1, b2);
    }

    _calculateSimilarityFromBigrams(b1, b2) {
        if (b1.size === 0 || b2.size === 0) return 0;
        const [smaller, larger] = b1.size <= b2.size ? [b1, b2] : [b2, b1];
        let intersect = 0;
        for (const b of smaller) {
            if (larger.has(b)) intersect++;
        }
        return (2.0 * intersect) / (b1.size + b2.size);
    }

    /** 复用 normalizedText 与惰性驻留的 Bigram Set，并以严格成立的集合基数上界剪枝。 */
    _findFuzzyMatch(normalizedText) {
        if (!normalizedText || normalizedText.length < 2) return null;
        let queryBigrams = null;

        for (const entry of this.vectorMap.values()) {
            const targetNormalized = entry.normalizedText;

            if (!targetNormalized || targetNormalized.length < 2) continue;
            if (normalizedText === targetNormalized) return entry.vector;

            if (!queryBigrams) queryBigrams = this._getBigrams(normalizedText);
            if (!entry.bigrams) entry.bigrams = this._getBigrams(targetNormalized);
            if ((2.0 * Math.min(queryBigrams.size, entry.bigrams.size)) / (queryBigrams.size + entry.bigrams.size) < this.fuzzyThreshold) {
                continue;
            }

            const similarity = this._calculateSimilarityFromBigrams(queryBigrams, entry.bigrams);
            if (similarity >= this.fuzzyThreshold) {
                return entry.vector;
            }
        }
        return null;
    }

    /**
     * 更新上下文映射
     * @param {Array} messages - 当前会话的消息数组
     * @param {Object} options - 配置项 { allowApi: false }
     */
    async updateContext(messages, options = {}) {
        if (!Array.isArray(messages)) return;
        const { allowApi = false, signal = null } = options;
        if (signal?.aborted) {
            const abortErr = new Error('ContextVectorManager update aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }

        const newAssistantVectors = [];
        const newUserVectors = [];
        const snapshotVectorByHash = new Map();

        const stats = {
            totalHistoricalAssistantMessages: 0,
            totalHistoricalUserMessages: 0,
            vectorizedAssistantMessages: 0,
            vectorizedUserMessages: 0,
            exactHashHits: 0,
            fuzzyHits: 0,
            embeddingCacheHits: 0,
            apiGenerated: 0,
            unresolved: 0,
            skippedSystemMessages: 0,
            skippedLastTurnMessages: 0,
            skippedEmptyMessages: 0
        };

        // 识别最后的消息索引以进行排除（排除最后一轮真实用户消息和最后 AI 消息）
        const lastUserIndex = Number.isInteger(options.resolvedLastIntentIndex)
            ? options.resolvedLastIntentIndex
            : messages.findLastIndex((m, idx) => m.role === 'user' && !this._isVirtualSystemUser(m, messages, idx));
        const lastAiIndex = Number.isInteger(options.resolvedLastAiIndex)
            ? options.resolvedLastAiIndex
            : messages.findLastIndex(m => m.role === 'assistant');

        const tasks = messages.map(async (msg, index) => {
            // 排除逻辑：系统消息、最后一个用户消息、最后一个 AI 消息
            if (msg.role === 'system') {
                stats.skippedSystemMessages++;
                return;
            }
            if (index === lastUserIndex || index === lastAiIndex) {
                stats.skippedLastTurnMessages++;
                return;
            }

            const content = this._extractContent(msg);

            if (!content || content.length < 2) {
                stats.skippedEmptyMessages++;
                return;
            }

            // 排除虚拟系统消息（以 [系统...] 开头的 user 消息，与全库 findLastRealUserMessage 规则保持一致）
            if (this._isVirtualSystemUser(msg, messages, index)) {
                stats.skippedSystemMessages++;
                return;
            }

            if (msg.role === 'assistant') {
                stats.totalHistoricalAssistantMessages++;
            } else if (msg.role === 'user') {
                stats.totalHistoricalUserMessages++;
            }

            const { input, normalized, hash } = this._getNormalizedAndHash(content, msg.role);
            if (!input) return;

            let vector = null;
            let vectorSource = 'none';

            // 1. 精确匹配 (vectorMap)
            if (this.vectorMap.has(hash)) {
                vector = this.vectorMap.get(hash).vector;
                vectorSource = 'exact';
            }
            else {
                // 2. 统一缓存的精确投影优先于 O(N) 历史模糊近似，避免先做无谓 Bigram 扫描
                const cached = this.plugin._getEmbeddingFromCacheOnly(input);
                if (cached) {
                    vector = cached;
                    vectorSource = 'embeddingCache';
                }

                // 3. 模糊匹配 (处理微小编辑)
                if (!vector) {
                    vector = this._findFuzzyMatch(normalized);
                    if (vector) {
                        vectorSource = 'fuzzy';
                    }
                }

                // 4. 如果缓存也没有，且允许 API，则请求新向量（触发 API）
                if (!vector && allowApi) {
                    if (signal?.aborted) {
                        const abortErr = new Error('ContextVectorManager update aborted');
                        abortErr.name = 'AbortError';
                        throw abortErr;
                    }
                    vector = await this.plugin.getSingleEmbeddingCached(input, { signal });
                    if (vector) {
                        vectorSource = 'api';
                    }
                }

                // 存入映射
                if (vector) {
                    // 按写入先后淘汰：不刷新顺序，上限以内模糊匹配的扫描顺序与原来相同
                    if (!this.vectorMap.has(hash) && this.vectorMap.size >= this.maxVectorMapSize) {
                        const oldestKey = this.vectorMap.keys().next().value;
                        if (oldestKey !== undefined) this.vectorMap.delete(oldestKey);
                    }
                    this.vectorMap.set(hash, {
                        vector,
                        role: msg.role,
                        normalizedText: normalized,
                        timestamp: Date.now()
                    });
                }
            }

            if (vectorSource === 'exact') stats.exactHashHits++;
            else if (vectorSource === 'fuzzy') stats.fuzzyHits++;
            else if (vectorSource === 'embeddingCache') stats.embeddingCacheHits++;
            else if (vectorSource === 'api') stats.apiGenerated++;
            else stats.unresolved++;

            if (vector) {
                snapshotVectorByHash.set(hash, vector);
                const entry = { vector, index, role: msg.role };
                if (msg.role === 'assistant') {
                    newAssistantVectors.push(entry);
                    stats.vectorizedAssistantMessages++;
                } else if (msg.role === 'user') {
                    newUserVectors.push(entry);
                    stats.vectorizedUserMessages++;
                }
            }
        });

        await Promise.all(tasks);
        if (signal?.aborted) {
            const abortErr = new Error('ContextVectorManager update aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }

        // 保持原始顺序，同时返回请求级独立快照以隔离多 Agent 并发场景
        const historyAssistantVectors = newAssistantVectors.sort((a, b) => a.index - b.index).map(v => v.vector);
        const historyUserVectors = newUserVectors.sort((a, b) => a.index - b.index).map(v => v.vector);
        this.historyAssistantVectors = historyAssistantVectors;
        this.historyUserVectors = historyUserVectors;

        console.log(
            `[ContextVectorManager] 上下文向量映射已更新。` +
            ` 历史AI消息: ${stats.totalHistoricalAssistantMessages}, 已向量化AI: ${stats.vectorizedAssistantMessages};` +
            ` 历史用户消息: ${stats.totalHistoricalUserMessages}, 已向量化用户: ${stats.vectorizedUserMessages};` +
            ` 命中统计[精确:${stats.exactHashHits}, 模糊:${stats.fuzzyHits}, 缓存:${stats.embeddingCacheHits}, API:${stats.apiGenerated}, 未解析:${stats.unresolved}]` +
            `；跳过[system:${stats.skippedSystemMessages}, 最后一轮:${stats.skippedLastTurnMessages}, 空消息:${stats.skippedEmptyMessages}]` +
            `；历史向量API开关=${allowApi}`
        );

        return {
            historyAssistantVectors,
            historyUserVectors,
            snapshotVectorByHash
        };
    }

    /**
     * 公共查询接口：获取所有历史 AI 输出的向量
     */
    getHistoryAssistantVectors() {
        return this.historyAssistantVectors;
    }

    /**
     * 公共查询接口：获取所有历史用户输入的向量
     */
    getHistoryUserVectors() {
        return this.historyUserVectors;
    }

    /**
     * 聚合多楼层向量，近期楼层权重更高 (衰减聚合)
     * @param {string} role - 'assistant' 或 'user'
     * @returns {Float32Array|null} 聚合后的向量
     */
    aggregateContext(role = 'assistant') {
        let vectors = role === 'assistant' ? this.historyAssistantVectors : this.historyUserVectors;
        if (vectors.length === 0) return null;

        // 🌟 限制窗口：只取最近的 maxContextWindow 楼层
        if (vectors.length > this.maxContextWindow) {
            vectors = vectors.slice(-this.maxContextWindow);
        }

        const dim = vectors[0].length;
        const aggregated = new Float32Array(dim);
        let totalWeight = 0;

        // 这里的 index 越大表示越接近当前楼层
        vectors.forEach((vector, idx) => {
            // 指数衰减：越早的楼层权重越低
            const age = vectors.length - idx;
            const weight = Math.pow(this.decayRate, age);

            for (let i = 0; i < dim; i++) {
                aggregated[i] += vector[i] * weight;
            }
            totalWeight += weight;
        });

        if (totalWeight > 0) {
            for (let i = 0; i < dim; i++) {
                aggregated[i] /= totalWeight;
            }
        }

        return aggregated;
    }

    /**
     * 计算向量的"逻辑深度指数" L
     * 核心思想：如果向量能量集中在少数维度，说明逻辑聚焦
     *
     * @param {Array|Float32Array} vector - 向量
     * @param {number} topK - 只看前K个最大分量
     * @returns {number} L ∈ [0, 1]，越高表示逻辑越集中
     */
    computeLogicDepth(vector, topK = 64) {
        if (!vector || vector.length === 0) return 0;
        const dim = vector.length;
        const energies = new Float32Array(dim);
        let totalEnergy = 0;

        for (let i = 0; i < dim; i++) {
            const value = Number(vector[i]);
            if (!Number.isFinite(value)) return 0;
            energies[i] = value * value;
            totalEnergy += energies[i];
        }

        if (!Number.isFinite(totalEnergy) || totalEnergy < 1e-9) return 0;

        // topK 必须严格小于 dim，否则 expectedUniform=1 会使归一化分母为零。
        // 对低维向量保留至少一个非 Top-K 维度，维持“相对均匀分布”的定义。
        const requestedTopK = Number.isFinite(Number(topK)) ? Math.floor(Number(topK)) : 64;
        const actualTopK = Math.max(1, Math.min(requestedTopK, dim - 1));

        const sorted = Array.from(energies).sort((a, b) => b - a);
        let topKEnergy = 0;
        for (let i = 0; i < actualTopK; i++) {
            topKEnergy += sorted[i];
        }

        const concentration = topKEnergy / totalEnergy;
        const expectedUniform = actualTopK / dim;
        const denominator = 1 - expectedUniform;
        if (denominator <= 0) return 0;

        const L = (concentration - expectedUniform) / denominator;
        if (!Number.isFinite(L)) return 0;

        return Math.max(0, Math.min(1, L));
    }

    /**
     * 计算语义宽度指数 S
     * 核心思想：将各维平方能量按总能量归一化为概率分布，
     * 用归一化熵衡量能量的分散程度。
     * S ≈ 1 → 能量均匀分布，语义宽泛
     * S ≈ 0 → 能量集中少数维度，语义精准
     *
     * @param {Array|Float32Array} vector - 任意非零向量（无需预先 L2 归一化）
     * @returns {number} S ∈ [0, 1]
     */
    computeSemanticWidth(vector) {
        if (!vector || vector.length <= 1) return 0;
        const dim = vector.length;
        let totalEnergy = 0;

        for (let i = 0; i < dim; i++) {
            const value = Number(vector[i]);
            if (!Number.isFinite(value)) return 0;
            totalEnergy += value * value;
        }

        if (!Number.isFinite(totalEnergy) || totalEnergy < 1e-12) return 0;

        // p_i = v_i² / Σv_j²，避免依赖模型输出或聚合向量已经 L2 归一化。
        let entropy = 0;
        for (let i = 0; i < dim; i++) {
            const value = Number(vector[i]);
            const p = (value * value) / totalEnergy;
            if (p > 1e-12) {
                entropy -= p * Math.log(p);
            }
        }

        // 均匀分布时熵最大为 log(dim)，并钳制浮点误差导致的轻微越界。
        const semanticWidth = entropy / Math.log(dim);
        return Math.max(0, Math.min(1, semanticWidth));
    }

    /**
     * 获取特定索引范围的向量（高级查询）
     */
    getVectorsByRange(role, start, end) {
        // 预留接口
        return [];
    }

    /**
     * 清理过期或过多的映射
     */
    cleanup(maxSize = 1000) {
        if (this.vectorMap.size > maxSize) {
            // 简单的 LRU 或全部清空
            this.vectorMap.clear();
        }
    }

    /**
     * 🌟 Tagmemo V4: 基于语义向量的上下文分段 (Semantic Segmentation)
     * 将连续的、高相似度的消息归并为一个段落 (Segment/Topic)
     * 
     * @param {Array} messages - 消息列表 (通常是 history)
     * @param {number} similarityThreshold - 分段阈值，低于此值则断开 (默认 0.70)
     * @returns {Array<{vector: Float32Array, text: string, role: string, range: [number, number]}>}
     */
    segmentContext(messages, similarityThreshold = 0.70, snapshotVectorByHash = null, resolvedIndices = null) {
        // 1. 重新遍历消息，按原始顺序对齐向量并排除最后一轮
        const lastUserIndex = Number.isInteger(resolvedIndices?.resolvedLastIntentIndex)
            ? resolvedIndices.resolvedLastIntentIndex
            : messages.findLastIndex((m, idx) => m.role === 'user' && !this._isVirtualSystemUser(m, messages, idx));
        const lastAiIndex = Number.isInteger(resolvedIndices?.resolvedLastAiIndex)
            ? resolvedIndices.resolvedLastAiIndex
            : messages.findLastIndex(m => m.role === 'assistant');

        const sequence = [];
        messages.forEach((msg, index) => {
            // 跳过系统消息和无关消息
            if (msg.role === 'system') return;
            if (index === lastUserIndex || index === lastAiIndex) return;

            const content = this._extractContent(msg);

            if (!content || content.length < 2) return;
            if (this._isVirtualSystemUser(msg, messages, index)) return;

            const { input, hash } = this._getNormalizedAndHash(content, msg.role);

            // 优先从本次请求级快照读取，防止高并发下共享 vectorMap FIFO 淘汰导致静默丢段；若已淘汰则兜底读统一 embedding 缓存
            const vector = (snapshotVectorByHash instanceof Map ? snapshotVectorByHash.get(hash) : null)
                || this.vectorMap.get(hash)?.vector
                || (input && typeof this.plugin?._getEmbeddingFromCacheOnly === 'function'
                    ? this.plugin._getEmbeddingFromCacheOnly(input)
                    : null);

            if (vector) {
                sequence.push({
                    index,
                    role: msg.role,
                    text: content,
                    vector
                });
            }
        });

        if (sequence.length === 0) return [];

        // 2. 执行分段
        const segments = [];
        let currentSegment = {
            vectors: [sequence[0].vector],
            assistantVectors: sequence[0].role === 'assistant' ? [sequence[0].vector] : [],
            texts: [sequence[0].text],
            startIndex: sequence[0].index,
            endIndex: sequence[0].index,
            roles: [sequence[0].role]
        };

        for (let i = 1; i < sequence.length; i++) {
            const curr = sequence[i];
            const prev = sequence[i - 1];

            // 计算与上一条的相似度
            const sim = this._cosineSimilarity(prev.vector, curr.vector);

            // 角色变化也可以作为分段的弱信号，但在这里我们主要看语义
            // 如果相似度高，即使角色不同也可以合并（例如连续的问答对，讨论同一个话题）
            // 如果相似度低，即使角色相同也应该断开

            if (sim >= similarityThreshold) {
                // 合并
                currentSegment.vectors.push(curr.vector);
                if (curr.role === 'assistant') currentSegment.assistantVectors.push(curr.vector);
                currentSegment.texts.push(curr.text);
                currentSegment.endIndex = curr.index;
                currentSegment.roles.push(curr.role);
            } else {
                // 断开，保存旧段
                segments.push(this._finalizeSegment(currentSegment));
                // 开启新段
                currentSegment = {
                    vectors: [curr.vector],
                    assistantVectors: curr.role === 'assistant' ? [curr.vector] : [],
                    texts: [curr.text],
                    startIndex: curr.index,
                    endIndex: curr.index,
                    roles: [curr.role]
                };
            }
        }
        // 保存最后一个段
        segments.push(this._finalizeSegment(currentSegment));

        return segments;
    }

    _finalizeSegment(seg) {
        // 计算平均向量
        const count = seg.vectors.length;
        const dim = seg.vectors[0].length;
        const avgVec = new Float32Array(dim);

        for (const v of seg.vectors) {
            for (let d = 0; d < dim; d++) {
                avgVec[d] += v[d];
            }
        }

        // 归一化
        let mag = 0;
        for (let d = 0; d < dim; d++) {
            avgVec[d] /= count;
            mag += avgVec[d] * avgVec[d];
        }
        mag = Math.sqrt(mag);
        if (mag > 1e-9) {
            for (let d = 0; d < dim; d++) avgVec[d] /= mag;
        }

        let assistantVector = null;
        if (Array.isArray(seg.assistantVectors) && seg.assistantVectors.length > 0) {
            const aiVec = new Float32Array(dim);
            for (const v of seg.assistantVectors) {
                for (let d = 0; d < dim; d++) aiVec[d] += v[d];
            }
            let aiMag = 0;
            for (let d = 0; d < dim; d++) {
                aiVec[d] /= seg.assistantVectors.length;
                aiMag += aiVec[d] * aiVec[d];
            }
            aiMag = Math.sqrt(aiMag);
            if (aiMag > 1e-9) {
                for (let d = 0; d < dim; d++) aiVec[d] /= aiMag;
                assistantVector = aiVec;
            }
        }

        return {
            vector: avgVec,
            assistantVector,
            // 组合文本用于展示或日志
            text: seg.texts.join('\n'),
            roles: [...new Set(seg.roles)], // 去重角色
            range: [seg.startIndex, seg.endIndex],
            count: count
        };
    }

    _cosineSimilarity(vecA, vecB) {
        let dot = 0;
        let normA = 0;
        let normB = 0;
        for (let i = 0; i < vecA.length; i++) {
            dot += vecA[i] * vecB[i];
            normA += vecA[i] * vecA[i];
            normB += vecB[i] * vecB[i];
        }
        if (normA === 0 || normB === 0) return 0;
        return dot / (Math.sqrt(normA) * Math.sqrt(normB));
    }

}

module.exports = ContextVectorManager;