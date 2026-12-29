# VCPToolBox 记忆系统架构概览

> **定位**：本文阐述 VCPToolBox 现行记忆子系统的三层拓扑、Rust 单写者 SQLite 存储纪律、代际向量与双曲扭曲场资产、检索引擎分发体系以及高并发自愈机制。
>
> **关联手册**：
> - 使用者配置与占位符大全：[`./VCP记忆管理系统.md`](./VCP记忆管理系统.md)
> - RiverMemo V5 / Topology V3 与 V6.1 路线态 $\Omega$ 数学规范：[`./RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md)
> - 动态虫洞与双场投影预算专项：[`./MEMO_DYNAMIC_WORMHOLES.md`](./MEMO_DYNAMIC_WORMHOLES.md)、[`./MEMO_FIELD_PROJECTION_BUDGET.md`](./MEMO_FIELD_PROJECTION_BUDGET.md)
> - MetaThinking V3 纯张量三体元思考引擎：[`./META_THINKING_V3.md`](./META_THINKING_V3.md)
> - Rust Vexus-Lite 原生引擎与 N-API 契约：[`./RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md)
> - Vexus 原生冷知识库与迁移手册：[`./TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md)
> - ContextBridge v1.4 插件间上下文桥接接口：[`./CONTEXT_BRIDGE.md`](./CONTEXT_BRIDGE.md)
> - 只读 HTTP 记忆检索与外部被动召回 Hook：[`./MEMORY_SEARCH_HOOK.md`](./MEMORY_SEARCH_HOOK.md)
> - TagMemo V9.1 浪潮传播与测地线理论深潜：[`./TagMemo_Wave_Algorithm_Deep_Dive.md`](./TagMemo_Wave_Algorithm_Deep_Dive.md)
> - 架构演进施工图与双曲几何推导档案：[`./施工图/记忆与双曲几何/`](./施工图/记忆与双曲几何/)

---

## 1. 三层记忆拓扑与核心职责

VCPToolBox 将 Agent 记忆按**可塑性、时间尺度与拓扑耦合度**划分为三条平行协作的数据通道，避免静态百科淹没个体经历，同时将高频 I/O 与高维张量运算全部收敛至 Rust 原生运行时：

```mermaid
flowchart TB
    subgraph Entry["检索与写入入口层"]
        RAG["RAGDiaryPlugin<br/>被动日记/知识库占位符 &amp; [[VCP元思考V3]]"]
        LM["LightMemo<br/>SearchRAG / investigate / memory_ab"]
        DN["DailyNote &amp; DailyNoteManager<br/>FIFO 串行写入 / 整理 / 归档"]
        RF["RiverFix<br/>有符号局部归属见证维护"]
        HTTP["POST /v1/memory/search<br/>POST /v1/memory/threads"]
        CB["ContextBridge v1.4 &amp; VCPContextBridge"]
    end

    subgraph Tier1["第一层：活跃热记忆 (Active Hot Memory)"]
        KBM["KnowledgeBaseManager.js<br/>控制面编排 &amp; 生命周期管理"]
        NKR["NativeKnowledgeRuntime (Rust)<br/>ABI v2 · 单写者 Write Actor + Read Pool"]
        SQL[("VectorStore/knowledge_base.sqlite<br/>唯一权威事实与原始 FP32 向量真源")]
        WARP["双曲扭曲场与代际索引<br/>.vcpwc / .vcpwi / .vcpwf / _a.vec &amp; _b.vec"]
        RM["RiverMemo V5 · Topology V3<br/>AGS 几何 + 动态虫洞 + 双场 + V6.1 路线态 Ω"]
    end

    subgraph Tier2["第二层：Vexus 原生冷知识库 (Native Cold Knowledge)"]
        NCK["modules/nativeColdKnowledge.js<br/>分库生命周期与增量对账"]
        VCK["VexusColdKnowledge (Rust)<br/>独立 SQLite + 2-bit 双曲度量快照"]
        CSQL[("VectorStoreTDB/native-uuid/*.sqlite<br/>cold-chunk-metric-v1")]
    end

    subgraph Tier3["第三层：多跳脉络调查与跨尺度连续性"]
        MT["Memory Threads (V脉络)<br/>modules/memoryThread*.js + JEV 概率审阅"]
        AD["Associative Discovery<br/>modules/associativeDiscovery.js &amp; ::Associate"]
        TL["OneRing / OneRingMemo / VCPTimeLine<br/>跨端近期账本 · 数日摘要 · 月度时间线"]
    end

    RAG --> KBM
    RAG --> NCK
    RAG --> TL
    LM --> KBM
    LM --> NCK
    LM --> MT
    DN --> KBM
    RF --> KBM
    HTTP --> CB
    HTTP --> MT
    CB --> RAG
    KBM --> NKR
    NKR --> SQL
    NKR --> WARP
    NKR --> RM
    NCK --> VCK
    VCK --> CSQL
    MT --> KBM
    AD --> KBM
```

| 记忆层级 | 物理数据源与持久化位置 | 核心编排与原生执行模块 | 拓扑与检索特征 |
| :--- | :--- | :--- | :--- |
| **活跃热记忆层**<br/>(Active Hot Memory) | `dailynote/<日记本>/*.{md,txt}`<br/>`VectorStore/knowledge_base.sqlite`<br/>`VectorStore/*.{vec,vcpwc,vcpwi}` | [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js)<br/>[`RiverMemoEngine.js`](../RiverMemoEngine.js)<br/>`NativeKnowledgeRuntime` / `VexusIndex` | 提取文档末尾有序 `Tag:` 构建共现传输图、AGS 双尺度统一几何与双曲扭曲场，默认运行 **RiverMemo V5 (Topology V3 / V6.1)** 恢复因果与叙事支流 |
| **原生冷知识库层**<br/>(Vexus Cold Knowledge) | `knowledge/<知识库>/*.{md,txt,json,html}`<br/>`VectorStoreTDB/vexus-cold-active.json`<br/>`VectorStoreTDB/native-<uuid>/<hex>.sqlite` | [`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js)<br/>[`modules/coldKnowledgeStore.js`](../modules/coldKnowledgeStore.js)<br/>`VexusColdKnowledge` | 每库独立 SQLite + 2-bit 双曲 `WarpedFieldIndex` 快照（`cold-chunk-metric-v1`），零 Tag 图开销，面向大规模百科、规范与静态手册的精确事实召回 |
| **脉络调查与时间连续层**<br/>(Threads & Continuity) | `ToolConfigs/memory_thread.json`<br/>OneRing SQLite / `dailynote/<Agent>timeline/` | [`modules/memoryThread.js`](../modules/memoryThread.js)<br/>[`modules/associativeDiscovery.js`](../modules/associativeDiscovery.js)<br/>`Plugin/OneRing/`、`Plugin/VCPTimeLine/` | 结合多子查询扩散、MAD 统计前沿筛查与 JEV `include`/`expand` 双概率审阅按时间序重组跨篇证据链，并衔接跨端近期对话与月度归纳 |

---

## 2. 核心源码模块拓扑映射

### 2.1 根目录总控与引擎门面

| 模块路径 | 核心职责与所有权边界 |
| :--- | :--- |
| [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js) | 热记忆系统单例总控：完成 `NativeKnowledgeRuntime` ABI v2 能力握手、协调摄取与删除批次、管理 `AsyncLocalStorage` 请求级共享观测作用域（`memoObservationScope`）并向外暴露检索与运维接口 |
| [`RiverMemoEngine.js`](../RiverMemoEngine.js) | RiverMemo V5 公共控制门面：合并 `memoConfig.js` 配置契约、度量河网可观测性 $\Omega$、拼装 Native Query Plan V2 请求载荷并归一化 `rivermemo-topology-v3-result-v1` 返回协议 |
| [`TagMemoEngine.js`](../TagMemoEngine.js) | 派生资产训练调度器：管理 `1%` 累计变更 Tag 阈值轮询、启动后延迟预热与手动全量重训队列（`geometry -> artifact -> publishing -> warped-tags -> warped-chunks`），持有原生 `v9` 控制句柄 |
| [`TagMemoV10Engine.js`](../TagMemoV10Engine.js) | 原生图资产轻量句柄容器：校验并发布 `storageMode: 'rust-memo-runtime'` 快照元数据；历史 JS 图计算与 SQL 派生维护入口均显式标记退休（`TAGMEMO_JS_GRAPH_RUNTIME_RETIRED`） |
| [`TextChunker.js`](../TextChunker.js) | 基于 `cl100k_base` BPE 编码与 4096 项有界 LRU 缓存的智能句子切分器，配合 [`modules/embeddingTokenBudget.js`](../modules/embeddingTokenBudget.js) 实施 UTF-8 快速放行与重叠滑窗核验 |
| [`EmbeddingUtils.js`](../EmbeddingUtils.js) | OpenAI 兼容 `/v1/embeddings` 批处理客户端：支持 Token 预算动态分批、最多 9 级备援模型故障转移（`EmbeddingModelBackups`）、并发限流以及 `AbortSignal` 调用方无泄漏脱离 |
| [`ResultDeduplicator.js`](../ResultDeduplicator.js) | 检索后处理双层去重器：先按 `chunkId`、规范化正文与路径执行确定性硬去重（优先级 `rag > time > bm25 > continuity > associate`），再通过原生向量补水执行默认阈值 `0.92` 的余弦近重复抑制 |

### 2.2 `modules/knowledgeBase/` 子模块矩阵（13 模块）

| 子模块路径 | 职责说明 |
| :--- | :--- |
| [`modules/knowledgeBase/databaseCoordinator.js`](../modules/knowledgeBase/databaseCoordinator.js) | 外部文件变更 FIFO 串行协调器：通过 `runExternalFileMutation` 隔离 `DailyNote`、`DailyNoteManager` 与管理端写入，支持强一致路径回执等待（`awaitIndexedFilePaths` / `awaitDeletedFilePaths`）与 `RiverFix` 目录变更分流 |
| [`modules/knowledgeBase/fileWatcher.js`](../modules/knowledgeBase/fileWatcher.js) | 运行时原生监听器桥接：驱动 `NativeKnowledgeRuntime` 内置 Rust `notify` 线程（`100ms` 轮询拉取有界队列）、按单调递增 `generation` 丢弃陈旧事件，并在启动与队列溢出时执行数据库路径快照对账 |
| [`modules/knowledgeBase/ingestionPipeline.js`](../modules/knowledgeBase/ingestionPipeline.js) | 增量摄取与删除管线：实施固定时间窗批收集、读取前后 `stat` 双重校验、MD5 无变更元数据快刷、跨目录移动/重命名墓碑向量零重算复用（`probeMigrationReuse`）及失败向量指数退避修复队列 |
| [`modules/knowledgeBase/indexRepository.js`](../modules/knowledgeBase/indexRepository.js) | 多索引生命周期仓库：按需串行恢复日记本 `VexusIndex`、调度全局 Tag / 全局 Chunk / 分日记本双槽代际基线落盘（`*_a.vec` / `*_b.vec`），并按 `indexIdleTTL`（默认 2 小时）淘汰空闲内存索引 |
| [`modules/knowledgeBase/searchService.js`](../modules/knowledgeBase/searchService.js) | 统一检索服务门面：封装 `search` / `searchMany`（路由至 `executeNativeRiverQuery`）、`searchKnn`（路由至全局双曲纯 ANN `warped_ann`）、`getChunksByFilePaths` 与 `searchSimilarTags` |
| [`modules/knowledgeBase/memoConfig.js`](../modules/knowledgeBase/memoConfig.js) | `rag_params.json` 生产白名单清洗器：维护 `RIVER_DEFAULTS` 标准默认值，自动迁移旧版 `dstc` 与 `intrinsicResidual` 字段并剥离已退役实验室开关 |
| [`modules/knowledgeBase/tagConsistencyService.js`](../modules/knowledgeBase/tagConsistencyService.js) | Tag 一致性对账服务：调用 Rust `prepareTagConsistency` 生成带 30 分钟有效期与 64 位十六进制 SHA-256 `token` 的差异快照，补齐缺失 Tag 向量后经 `commitTagConsistency` 原子修正关系与序位 |
| [`modules/knowledgeBase/riverFixCatalog.js`](../modules/knowledgeBase/riverFixCatalog.js) | `dailynote/RiverFix/` 共享关系目录编排器：实施双遍 `bigint` `lstat` 稳定扫描、乐观哈希并发控制、缺失见证向量补齐、候选快照编译以及主控授权下的线上代次发布 |
| [`modules/knowledgeBase/diaryMetadataCache.js`](../modules/knowledgeBase/diaryMetadataCache.js) | 日记本元数据缓存：通过 Rust Read Pool 构建并缓存日记日期倒序索引（`getDiaryDateIndex`）以及存储在 `kv_store` 中的日记本名称向量（`diary_name:<name>`） |
| [`modules/knowledgeBase/lightMemoAdmission.js`](../modules/knowledgeBase/lightMemoAdmission.js) | LightMemo 查询并发准入门控：按 `WeakMap` 实例绑定信号量（默认并发上限 `8`、排队上限 `256`、排队超时 `30000ms`），支持 `AbortSignal` 即时退队 |
| [`modules/knowledgeBase/memoryProfiler.js`](../modules/knowledgeBase/memoryProfiler.js) | 零副作用内存剖析器：汇总进程 RSS/Heap、索引堆驻留 `hotBytes`、文件映射 `mmapBytes`、Rust `MemoRuntime` CSR 下界、请求观测池统计及最近 32 个生命周期采样点 |
| [`modules/knowledgeBase/textPreprocessor.js`](../modules/knowledgeBase/textPreprocessor.js) | 文本净化与末尾 Tag 解析器：剥离装饰性 Emoji 与特殊标记，严格仅从文档末尾连续 `Tag:` 行反向提取有序标签，执行黑名单、日期正则与长度过滤（中文 `<=20` 字、非中文 `<=40` 字符、单篇上限 `50`） |
| [`modules/knowledgeBase/vectorCodec.js`](../modules/knowledgeBase/vectorCodec.js) | 二进制向量编解码器：校验字节长度与 4 字节内存对齐，在 Node `Buffer` 与 `Float32Array` 之间执行零越界视图转换或安全对齐拷贝 |

### 2.3 脉络调查、联想发现与原生冷库模块

| 模块路径 | 职责说明 |
| :--- | :--- |
| [`modules/associativeDiscovery.js`](../modules/associativeDiscovery.js) | 单篇或多篇种子日记的跨库拓扑联想器：优先复用数据库已有首块向量，在显式日记本权限域上执行单次 Rust RiverMemo Topology V3 联合检索并按文件聚合最高分与匹配标签 |
| [`modules/memoryThread.js`](../modules/memoryThread.js) | V 脉络多跳调查核心状态机：组织主查询与加权子查询多波次探测、灰区跨文档互证、聚类代表优先审阅、JEV 预算/断路器控制（最多 64 次审阅、单波 24 次）及按记录时间重排 |
| [`modules/memoryThreadFrontier.js`](../modules/memoryThreadFrontier.js) | 探测结果局部统计筛查器：计算同批次得分中位数与 MAD 离群度 $z$、稀有词覆盖率与相邻块连续性，将候选边划分为 `strong`、`gray` 与 `background` 并执行 `0.92` 聚类与 `0.97` 冗余中心抑制 |
| [`modules/memoryThreadBackend.js`](../modules/memoryThreadBackend.js) | V 脉络后端适配器：桥接 `RAGDiaryPlugin` 正文 BM25 稀疏种子、`KnowledgeBaseManager.executeNativeRiverQuery` 与 `hydrateChunksByIds`，并提供等置信度不截断的 `projectMemoryThread` Token 预算投影 |
| [`modules/memoryThreadArchive.js`](../modules/memoryThreadArchive.js) | V 脉络作业持久化归档：单进程原子写入 `0600` JSON 归档、启动时将未结束作业标记为 `interrupted`（`server-restart`），按 `maxEntries=200` 与 7 天保留期自动清理并支持同缓存键历史命中复用 |
| [`modules/memoryThreadConfig.js`](../modules/memoryThreadConfig.js) | 读取并校验 [`ToolConfigs/memory_thread.json`](../ToolConfigs/memory_thread.json) 中的 JEV 并发度、归档目录与四模式（`query:river`、`chunk:river`、`query:warped_ann`、`chunk:warped_ann`）强弱阈值策略 |
| [`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js) | Vexus 原生冷知识库运行时管理器：校验源目录 `realpath:dev:ino` 挂载身份、驱动子进程无阻塞旧库自动迁移、轮询 `VexusWatcher` 并在多冷库独立双曲度量上扇出检索 |

---

## 3. Rust 单写者 SQLite 事实真源与摄取管线

### 3.1 双运行时 WAL 纪律与所有权唯一性

中央数据库 `VectorStore/knowledge_base.sqlite` 是热记忆系统的**唯一权威事实源（Single Source of Truth）**，保存文件元数据、文本切片、原始 FP32 向量、有序文件标签关系与持久化图资产。

为彻底消除 Node.js `better-sqlite3` 与 Rust `rusqlite` 双驱动混写同一 WAL 文件引发的锁竞争与快照损坏，现行架构实施严格的**单运行时所有权制度**：

1. **JavaScript 零直连**：Node.js 控制面不打开、不初始化、也不直接查询 `knowledge_base.sqlite`。启动时 `KnowledgeBaseManager.initialize()` 构造 `NativeKnowledgeRuntime`，首先校验 `abiVersion === 2` 及 17 项核心能力标签（`sqlite.storage-engine.v1`、`sqlite.write-actor.v1`、`river.warped-production.v1` 等）。
2. **单写者 Actor + 有界只读池**：Rust [`storage.rs`](../rust-vexus-lite/src/storage.rs) 为每个规范化数据库路径注册唯一 `SqliteStorageEngine`，内部由 **1 个专属 Write Actor 线程**串行消费有界通道中的 `IMMEDIATE` 写事务，并维护 **2–8 个只读连接组成的 Read Pool**（默认 `4` 连接、每连接 `16 MiB` 页缓存、`64 MiB` mmap、`30s` busy timeout）。
3. **零 Vector BLOB 跨界**：高维向量（如 3072 维 FP32）在探测、索引恢复、候选精排、语义去重与 RiverMemo 读出全链路中均留在 Rust 内存或 SQLite 事务内；跨 N-API 边界仅传输查询/新增向量的紧凑 `Float32Array` 以及轻量 JSON 计划与回执。

### 3.2 原生文件监听、外部写入协调与增量摄取流

```mermaid
sequenceDiagram
    participant FS as "dailynote/ 文件系统<br/>或 DailyNote 插件"
    participant Coord as "DatabaseCoordinator<br/>&amp; FileWatcher"
    participant Pipe as "IngestionPipeline (JS)"
    participant Embed as "TextChunker &amp;<br/>EmbeddingUtils"
    participant Rust as "NativeKnowledgeRuntime<br/>Read Pool &amp; Write Actor"

    FS->>Coord: 文件变更 / runExternalFileMutation
    Coord->>Pipe: 过滤陈旧 generation · 投递 pendingFiles
    Pipe->>Rust: probeIngestionFiles(relativePaths)
    Rust-->>Pipe: mtime/size/checksum + 向量完整性摘要
    Pipe->>FS: stat -> readFile -> statAfterRead (防并发半写)
    alt 内容未变且向量完整
        Pipe->>Rust: refreshFileMetadata (仅同步 mtime/size)
    else 新增或正文/Tag 变更
        Pipe->>Rust: prepareText / 提取末尾有序 Tag
        Pipe->>Rust: probeIngestionTags + probeMigrationReuse
        Rust-->>Pipe: 缺失向量的 chunk/tag 计划 (命中迁移墓碑直接复用)
        Pipe->>Embed: getEmbeddingsBatch (仅对缺失项请求 API)
        Embed-->>Pipe: Float32Array 批次向量
        Pipe->>Rust: commitIngestionBatch(planJson, chunkVectors, tagVectors)
        Rust-->>Pipe: 原子写事务提交 + databaseGeneration 递增
        Pipe->>Rust: VexusIndex.applyChunkDelta / applyTagDelta
    end
    Pipe->>Coord: notifyIndexedFilePaths 唤醒外部等待回执
```

关键不变式与容错语义：

- **读取窗口真相防线**：`IngestionPipeline` 在 `fs.readFile` 前后各取一次 `fs.stat`；若 `size` 或 `mtimeMs` 在读取期间发生变化，立即将该文件标为 `unstableFiles` 延后重排，杜绝半写文本进入切块与向量库。
- **跨目录移动零重算复用**：文件删除或 `DailyNoteManager` 归档时，`commitDeleteBatch` 将被删文件的 `checksum`、`size` 与原始 Chunk 向量暂存入 `migration_deleted_files` / `migration_deleted_chunks`（默认 TTL `2 分钟`）。同文件随后在新路径出现时，`probeMigrationReuse` 在 Rust 内部直接匹配并划转原向量，零外部 Embedding API 消耗。
- **向量修复指数退避**：当上游 Embedding 服务限流或瞬时故障导致部分向量缺失时，受影响文件转入独立 `_vectorRepairFiles` 队列，按基础延迟 `5s`、退避倍率 `3×`、上限 `15 分钟`（含 `10%` 抖动）后台自愈，不阻塞新近写入的正常日记摄取。

---

## 4. 代际向量资产、双曲扭曲场与 AGS 统一几何

热记忆系统中，SQLite 承担持久事实权威，所有磁盘索引与双曲快照均为**经 SQL 背书、可随时从 SQLite 无损重建的派生加速资产**。

### 4.1 派生资产全景对比

| 资产类别 | 磁盘路径模式 / SQLite 表 | 魔数与校验 | 生命周期与更新机制 |
| :--- | :--- | :--- | :--- |
| **全局 Tag / 分库 QuIVer 基线** | `VectorStore/index_global_tags_{a,b}.vec`<br/>`VectorStore/index_diary_<md5>_{a,b}.vec`<br/>SQLite `*_index_baselines` | `vcp-tdb-index` `VectorAsset` 格式 + 文件摘要校验 | 热更新走内存 `applyTagDelta` / `applyChunkDelta`；累计差异达 `5%`（星池 `*簇` 为 `0%` 即改即存）时，后台向非活动槽写入新基线并由 SQLite 原子翻转活动槽 |
| **全局 Chunk 双曲扭曲场** | `VectorStore/knowledge_base.sqlite.warped-*.vcpwc`<br/>增量侧车 `*.vcpwi` | `VCPWC001` (SHA-256 尾签名)<br/>`VCPWI001` (绑定主快照摘要) | 全量重训时计算全局均值轴（$\beta=0.7$）与 64 点对齐度经验分位映射 $r(v)\in[0.35,0.65]$；日常写入范围增量 $\le 32$ 时精确读取 SQL 原件计分，$> 32$ 时单次查询渐进转换至多 `1024` 条进入 `.vcpwi` 侧车 |
| **Tag 双曲扭曲场** | `VectorStore/knowledge_base.sqlite.warped-<sha256>-locked_2.vcpwf` | `VCPWF001` + 尾部 CRC32 + `artifact_sig` 绑定 | 绑定 `rivermemo_artifacts` 与 `epa_basis_cache` 签名；采用生产预设 `locked_2`（软化 $\alpha=0.15$、喉部 $\phi_0=1.5$、角尺度 $\kappa=2.0$），按 EPA 逻辑深度与残差能量比动态导航各层半径 |
| **AGS 双尺度统一几何** | SQLite `tag_intrinsic_residuals`、`memo_local_cone_diagnostics`、`kv_store.epa_basis_cache` | `artifact_sig` + `config_hash` + FP64 KKT 闭合核验 | 局部 Cone-AGS 求解原 Tag 列非负最小二乘残差与锚增益 $a_t\in[0.5,2.0]$；全局 Span 星团混合提取前缀主题面与均值轴 |
| **RiverMemo 共享传输图** | SQLite `rivermemo_artifacts`（`gzip-json-v1`）+ 内存 `Arc<NativeArtifact>` | SHA-256 载荷校验和 + 数据库/图代际双重校验 | 从文件内有序共现构建有向传导核 CSR（支持 `identityOnly` 虫洞资格与传导分离），预计算按权重降序邻接行与虫洞位图，多请求零拷贝共享 `Arc` |
| **RiverFix 关系见证覆盖代** | `dailynote/RiverFix/*.{md,txt}` + SQLite `fix_*` 表 | 乐观文件哈希 + 双重探针验证票据 | 独立于主传输图的局部归属补证（权重 $[-1, 2]$）；通过 `Refresh -> Probe & Search -> Apply` 发布新代次，读出期零修改 CSR 即可校准父概念属门 |

### 4.2 换代训练流水线

当 SQLite `kbm_memo_changed_tags` 记录的唯一变更 Tag 达到基线总量的 **1%**（经历默认 `300s` 固定静默窗口防抖），或管理员通过 `POST /api/admin/rag-active-full-training` 主动触发全量训练时，`TagMemoEngine.doMatrixRebuild({ includeWarped: true })` 按严格顺序推进五阶段任务：

1. **`geometry`**：Rust `computeMemoGeometry` 并行重算局部 Cone-AGS 锚增益与全局 Span EPA 主题基底，同事务写入诊断表。
2. **`artifact`**：Rust `rebuildMemoArtifact` 编译有向传输图 CSR（管理员主动全训时同步冻结最新 `RiverFix` 目录清单），持久化至 `rivermemo_artifacts` 并常驻 `MemoRuntime`。
3. **`publishing`**：JavaScript 控制面更新 `TagMemoEngine` 与 `TagMemoV10Engine` 的不可变句柄快照。
4. **`warped-tags`**：强制重建匹配新 `artifactSig` 的 `.vcpwf` Tag 双曲扭曲场快照。
5. **`warped-chunks`**：强制重建全局 Chunk `.vcpwc` 双曲扭曲场并刷新成员版本基线，淘汰旧增量 `.vcpwi` 侧车。

---

## 5. 检索与认知引擎分发体系

### 5.1 查询路由总览

| 检索入口 / 模式 | 底层执行路径 | 适用场景与回退行为 |
| :--- | :--- | :--- |
| **`[[日记本]]` / `《《日记本》》`**<br/>（默认 `::RiverMemo`） | `RAGDiaryPlugin` $\rightarrow$ `prepareUnifiedMemoObservation` $\rightarrow$ `executeRiverQuery` / `executeRiverQueryHybrid` (**RiverMemo V5**) | 聊天主链路被动记忆召回；融合多轮加权查询、历史主题分段（Shotgun）、`::Time`、`::BM25` 与幽灵锚；观测尚未就绪时自动降级为全局双曲 ANN（`warped_ann`） |
| **`LightMemo` `SearchRAG`**<br/>（`enginemode=rivermemo` \| `knn`） | `NativeKnowledgeRuntime.executeLightMemoQuery` | Agent 主动定向检索热日记；默认运行 V5，指定 `knn` 时跳过 Tag 感应直接在全局双曲 Chunk 场上按精确负双曲距离排序；附 `[知识库]` 时分流至 `NativeColdKnowledge` |
| **`LightMemo` `memory_ab`** | `executeLightMemoQuery` 六轨实验室模式 | 单次请求按需加载并对比：旧 TDB-SM 余弦、外部 Rerank、JEV、TDB 候选上的 RiverMemo V3/4、双曲 Chunk 纯 ANN、以及生产双曲 RiverMemo V5（常规查询完成后自动释放旧轨载荷） |
| **`LightMemo` `investigate`**<br/>& `/v1/memory/threads` | `modules/memoryThreadBackend.js` $\rightarrow$ `createMemoryThread` | 多跳演进类复杂问题调查（V 脉络）：结合正文 BM25 种子、RiverMemo V5 多波次扩散、MAD 前沿筛查与 JEV 概率审阅，在 `tokenBudget` 内输出完整时间序证据链 |
| **`[[VCP元思考V3]]`** | `MetaThinkingManager.processMetaThinkingV3` + `readMetaStarPool` | 零侵入复用同轮 RiverMemo V5 观测句柄、河网形态与可见日记 `topologyBonus`，在二层去中心化星池切空间求解 1 行三体动态认知罗盘，阅后即焚不入历史 |
| **`POST /v1/memory/search`** | `routes/memorySearch.js` $\rightarrow$ `ContextBridge.recallMemory` | 面向 Claude Code / Codex CLI 等外部宿主的 SHA-256 只读令牌授权接口，复用与聊天完全同构的 RiverMemo V5 + 可选联想共现 + MetaThinking V3 管线 |

### 5.2 RiverMemo V5 (Topology V3 / V6.1) 核心闭环

RiverMemo V5 是热记忆的唯一生产拓扑检索引擎（详细方程推导见 [`./RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md)）：

1. **请求级共享观测（`memoObservationScope`）**：在同一轮聊天预处理中，`KnowledgeBaseManager` 通过 `AsyncLocalStorage` 维护请求级观测作用域。相同语义轨道的多个日记本占位符与 `[[VCP元思考V3]]` 共享同一个 Rust `observationHandle` 与请求内原始 FP32 标签向量池，待全部内部消费者结束后统一调用 `releaseMemoObservation` 释放，杜绝重复感应与句柄泄漏。
2. **双曲 Tag 金字塔与动态虫洞**：在 `epa_basis_cache` 上评估域内门控与逻辑深度，逐层经 `.vcpwf` 双曲 Tag 场选取候选并在原空间求解 NNLS 残差剥离；脉冲传播（`memo_sensing.rs`）在静态有向导电率之上允许深层未解释残差激活至多 2 个动态虫洞席位（见 [`./MEMO_DYNAMIC_WORMHOLES.md`](./MEMO_DYNAMIC_WORMHOLES.md)）。
3. **共享算子双场与流域预算投影**：用同一传输算子求解局部场（$\alpha_L=0.15$）与迁移场（$\alpha_T=0.55$），在活跃河网骨架外按多源最短路扩展共享去重预算 $K=256$ 的高维场向量投影（见 [`./MEMO_FIELD_PROJECTION_BUDGET.md`](./MEMO_FIELD_PROJECTION_BUDGET.md)）。
4. **属门、RiverFix 见证与 V6.1 查询平面运输**：剥离父概念轴提取查询种差方向，利用父轴属门与已发布的 `RiverFix` 有符号关系见证防止跨属错配；选取路线态 $\Omega_e$ 最强的首跳虫洞在固定焦点正交补平面内对查询方向执行单次旋转运输，最后在共享拓扑预算 $C_T=0.08$ 内结算基础分 $B(c)$、路径奖励 $P(c)$ 与候选/Hop-1 代理互补图奖励 $G(c)$。
5. **并行外部精排无锁化**：启用 `::Rerank+` 时，Rust `executeParallelRerank` 让原生观测/检索与外部 `/v1/rerank` HTTP 请求（`reqwest` + `rustls-tls`）并发推进，HTTP 等待期间绝不持有任何 SQLite 锁，最终以 RRF 融合排序。

### 5.3 TagMemo 历史引擎的现行代码定位

早期 JavaScript 版 TagMemo（V3.7–V9.1）中的独立 `::TagMemo` / `::TagMemo+` 占位符后缀与 JS 侧图传播运行时已正式退役：在 `RAGDiaryPlugin` 或 `SearchService` 中传入 `::TagMemo` 会显式抛出 `TAGMEMO_RETRIEVAL_RETIRED`，引导迁移至 `::RiverMemo`。

现行仓库保留 [`TagMemoEngine.js`](../TagMemoEngine.js) 与 [`TagMemoV10Engine.js`](../TagMemoV10Engine.js) 作为**后台派生训练调度器与原生资产控制句柄层**，而 V9.1 确立的有界出流预算、入流枢纽幂律校正、软非回溯脉冲传播与有序 Tag 曲线读出思想已完整演进并固化入 Rust 原生管线（历史算法推导保留于 [`./TagMemo_Wave_Algorithm_Deep_Dive.md`](./TagMemo_Wave_Algorithm_Deep_Dive.md)）。

---

## 6. 并发准入、健康自愈与内存可观测性

- **两级并发背压**：主动检索侧由 `LightMemoAdmission` 限制并发原生查询数（默认 `8`）与最大等待队列（`256`）；V 脉络侧由 `routes/memoryThreads.js` 限制最大并发运行作业（`maxActive = 4`）、单作业硬截止时间（`deadlineMs = 60s`）及每实例 JEV 审阅并发池（`ToolConfigs/memory_thread.json`）。
- **启动孤儿清理与运行时健康自检**：`KnowledgeBaseManager.initialize()` 在恢复任何内存索引前，先由 Rust `cleanupDatabaseOrphans` 扫描磁盘清理失效文件记录、孤儿关联与过期迁移墓碑；每次几何与图资产发布后均调用 `NativeKnowledgeRuntime.healthCheck()` 验证读写连接池健康状态。
- **精细内存账本**：通过 `KnowledgeBaseManager.getMemoryProfile()`（由 `/api/admin/system-monitor` 消费），系统严格区分**堆常驻开销（`hotBytes`）**与**文件内存映射虚拟长度（`mmapBytes`）**，并实时汇报已加载日记索引空闲时长、Rust `MemoRuntime` 常驻节点/边规模以及活跃请求观测句柄占用的 FP32 载荷字节数。
