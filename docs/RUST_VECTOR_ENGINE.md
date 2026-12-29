# VCPToolBox Rust 向量与双曲拓扑引擎技术手册 (`rust-vexus-lite`)

> **定位**：本文档完整刻画 `rust-vexus-lite/` 原生 N-API 子项目的双 Crate 架构、46 个核心模块职责、TypeScript/N-API ABI v2 导出契约、SQLite 单写者存储引擎、TDB 0.8.9 QuIVer 双槽代际索引、双曲扭曲场（`.vcpwc` / `.vcpwi` / `.vcpwf`）、AGS 统一几何、RiverMemo V5/V6.1 原生读出与跨平台构建规范。
>
> **关联手册**：
> - 记忆系统全局架构：[`./MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md)
> - RiverMemo V5 / Topology V3 与 V6.1 路线态 $\Omega$ 数学规范：[`./RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md)
> - 请求级动态虫洞与双场投影预算：[`./MEMO_DYNAMIC_WORMHOLES.md`](./MEMO_DYNAMIC_WORMHOLES.md)、[`./MEMO_FIELD_PROJECTION_BUDGET.md`](./MEMO_FIELD_PROJECTION_BUDGET.md)
> - Vexus 原生冷知识库手册：[`./TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md)
> - TypeScript 权威生成声明：[`../rust-vexus-lite/index.d.ts`](../rust-vexus-lite/index.d.ts)

---

## 1. 架构总览与双 Crate 拓扑

`rust-vexus-lite` 编译为单一跨平台 Node.js N-API 动态库（`.node`），在编译期将主运行时 Crate `vexus-lite`（Edition 2021）与内部隔离检索内核 Crate `vcp-tdb-index`（Edition 2024，移植自 TriviumDB 0.8.9 QuIVer 与双曲扭曲场算子）静态链接为一体，无需外部动态库依赖。

```mermaid
flowchart TB
    subgraph NodeJS["Node.js 控制面 (V8 主线程零重型 I/O)"]
        KBM["KnowledgeBaseManager.js<br/>RiverMemoEngine / TagMemoEngine"]
        NCK["modules/nativeColdKnowledge.js"]
    end

    subgraph NAPI["rust-vexus-lite (N-API v2.16 · Rust 1.89.0)"]
        Exports["四大导出类<br/>NativeKnowledgeRuntime · VexusIndex<br/>VexusColdKnowledge · VexusWatcher"]
        TL["TaskLifecycle &amp; TrackedTask<br/>compute 结束即释放 RAII 准入计数"]

        subgraph Store["中央 SQLite 存储与摄取面"]
            SE["SqliteStorageEngine (storage.rs)<br/>1 Write Actor + 2..8 Read Pool (bundled rusqlite)"]
            SC["schema.rs · ingestion.rs<br/>tag_consistency.rs · text.rs (cl100k_base)"]
        end

        subgraph Memo["AGS 几何 · 双曲观测 · RiverMemo V5/V6.1"]
            GEO["memo_geometry.rs · memo_nnls.rs<br/>memo_workspace.rs · memo_local_reuse.rs"]
            ART["memo_artifact_builder.rs<br/>CSR 传输图 &amp; MemoRuntime (Arc 常驻)"]
            PIPE["memo_pipeline.rs · memo_sensing.rs<br/>memo_projection.rs · warped_tag_field.rs (.vcpwf)"]
            TOPO["rivermemo_topology_v3.rs (Rayon)<br/>route_omega · chart_rotation · wormhole"]
            RFIX["src/riverfix/*<br/>有符号局部归属见证编译与发布"]
        end

        subgraph IndexLayer["代际索引与全局双曲块场"]
            IL["index_lifecycle.rs · publication_gate.rs<br/>双槽 _a.vec / _b.vec + SQL 背书"]
            GC["global_chunks.rs · warped_chunks.rs<br/>.vcpwc 主快照 + .vcpwi 增量转换侧车"]
            CK["cold_knowledge.rs<br/>每冷库独立 SQLite + 2-bit 双曲度量"]
        end
    end

    subgraph TDB["crates/vcp-tdb-index (Edition 2024 静态链接内核)"]
        QV["QuIVer &amp; Corrected-SM<br/>2-bit Asymmetric BQ · Flat/Dynamic Navigation"]
        HYP["hyperbolic/WarpedFieldIndex<br/>64-Knot 分位径向映射 · Shell Landmarks · Beam Search"]
        ASSET["asset.rs · engine.rs · metric_math.rs<br/>mmap VectorAsset &amp; AVX/SIMD 距离核"]
    end

    KBM --> Exports
    NCK --> Exports
    Exports --> TL
    TL --> Store
    TL --> Memo
    TL --> IndexLayer
    Memo --> TDB
    IndexLayer --> TDB
```

### 1.1 核心依赖栈（[`rust-vexus-lite/Cargo.toml`](../rust-vexus-lite/Cargo.toml)）

| 依赖 Crate | 版本与特性 | 用途 |
| :--- | :--- | :--- |
| `napi` / `napi-derive` | `2.16` (`napi4`, `tokio_rt`) | Node.js N-API 绑定、后台 `AsyncTask` 与 Tokio 异步运行时桥接 |
| `vcp-tdb-index` | `0.8.9` (`path = "crates/vcp-tdb-index"`) | TDB QuIVer 2-bit 非对称量化、Corrected-SM 路由图与 `WarpedFieldIndex` 双曲图导航内核 |
| `rusqlite` | `0.29` (`bundled`) | 内置编译 SQLite 驱动，支撑中央单写者存储引擎与原生冷知识库 |
| `rayon` | `1.10` | AGS 局部锥几何构建与 RiverMemo Topology V3 候选级并行评分 |
| `nalgebra` | `0.32` | QR 分解、SVD 奇异值分解与主动集非负最小二乘（NNLS）求解 |
| `reqwest` | `0.12` (`json`, `rustls-tls`) | `native_rerank.rs` 原生并行外部 HTTP Reranker 调用（纯 Rust TLS，调用期零 SQL 持锁） |
| `tiktoken-rs` | `0.12.1` | 与 JS `TextChunker.js` 完全对齐的 `cl100k_base` BPE 分词与切块预算计算 |
| `memmap2` / `bytemuck` | `0.9` / `1` | 向量资产只读内存映射与 AGS 几何构建期零精度损失临时工作区 |
| `flate2` / `sha2` / `md5` | `1.0` / `0.10` / `0.7` | RiverMemo 图资产 Gzip 编解码、CRC32/SHA-256 快照完整性校验与文件摘要 |
| `notify` | `6.1` | 跨平台原生文件系统事件监听与后台对账 |

---

## 2. 模块全量清单

### 2.1 主 Crate 模块（`rust-vexus-lite/src/`，共 46 个源码文件）

| 领域分组 | 模块文件 | 核心职责 |
| :--- | :--- | :--- |
| **入口与任务门禁** | `lib.rs` | 模块装配、`VexusIndex` 与 `VexusWatcher` N-API 导出、跨平台原子文件发布（含 Windows 句柄冲突有界重试与回滚 `publish_index_file`） |
| | `knowledge_runtime.rs` | `NativeKnowledgeRuntime` N-API 方法总控、ABI v2 能力握手、日记索引注册表与联合检索编排 |
| | `task_lifecycle.rs` | `TaskLifecycle` 与 `TrackedTask<T>` 包装器，确保后台计算结束或 panic 展开时立即归还准入计数 |
| | `publication_gate.rs` | 进程内按数据库与索引作用域隔离的读写发布门禁，串行化双槽 checkpoint 与恢复 |
| **SQLite 存储与摄取** | `storage.rs` | `SqliteStorageEngine` 全局路径注册表、单写者 Actor 线程、有界 Read Pool、请求级向量差集批量加载 |
| | `schema.rs` | 中央库 Schema v2 建表、增量列迁移、旧 `tag_pair_similarity` 表清理及 `vector_version` / `global_chunk_facts` 触发器 |
| | `ingestion.rs` | 文件/Tag 事实探测（`probeIngestionFiles` / `probeIngestionTags`）、迁移墓碑向量复用探测、批次写入与删除事务提交、孤儿清理 |
| | `text.rs` | 原生文本净化、末尾 `Tag:` 提取、`cl100k_base` 分词计数与句子切块（`prepareText`） |
| | `tag_consistency.rs` | 全库磁盘文件与 SQLite `file_tags` 差异扫描、SHA-256 预览 `token` 签发与快照事务提交 |
| **QuIVer 代际索引** | `retrieval_index.rs` | 基于 `vcp-tdb-index::engine::TdbIndex` 的可变内存向量索引封装（支持实时 upsert、墓碑删除与余弦精确重排） |
| | `index_handle.rs` | 带 `RwLock`、排他维护锁、惰性 Tag 路由开关与原子统计缓存的 `IndexHandle` |
| | `index_source.rs` | 从 SQLite 只读事务流式构建 `TdbIndex` 私有恢复映射文件（Windows 安全先解映射后删临时文件） |
| | `index_lifecycle.rs` | 日记索引与全局 Tag 索引的后台恢复、差异回放及 `_a.vec` / `_b.vec` 双槽代际 checkpoint |
| | `index_maintenance.rs` | SQL 权威驱动的内存索引碎片整理与墓碑压缩（不触碰磁盘已发布基线） |
| **双曲扭曲场与检索** | `chunk_metric.rs` | 双曲 `WarpedFieldConfig` 标准参数、单位向量对齐度、64 点经验分位结（knots）与径向映射公式 |
| | `global_chunks.rs` | 无图依赖的全局 Chunk 检索表管理，按需挂载旧轨 `CorrectedSmIndex`（仅 AB）与生产双曲场 |
| | `warped_chunks.rs` | 全局 Chunk 双曲场 `.vcpwc` 快照构建/校验/恢复、实时范围过滤、小范围精确扫描及 `.vcpwi` 增量转换侧车 |
| | `warped_tag_field.rs` | 绑定 Memo 资产与 EPA 均值的双曲 Tag 场（`locked_0` / `locked_2` 预设、EPA 引导与残差能量半径路由） |
| | `warped_field_snapshot.rs` | `.vcpwf` 双曲 Tag 快照的 `VCPWF001` 二进制编码、CRC32 校验、原子持久化与过期快照清理 |
| | `warped_lifecycle_tests.rs` | 双曲 Tag / Chunk 场跨代恢复、增量侧车转换与失效边界单元测试 |
| | `light_memo.rs` | `executeLightMemoQuery` 原生数据面：统一调度生产 V5、纯双曲 KNN 与六轨 `memory_ab` 实验对比 |
| **AGS 几何与观测管线** | `memo_geometry.rs` | 双尺度统一几何主控：局部 Cone-AGS 贪心选列与全局 Span 星团混合主题轴（严格按 ID 序归约浮点，消除 Rayon 线程非确定性） |
| | `memo_nnls.rs` | QR 降维 + 主动集 SVD 非负最小二乘（FP64 累积），内置非负性、对偶可行性、互补松弛与能量闭合复核 |
| | `memo_workspace.rs` | 构建期从 SQLite 流式导出的 `memmap2` 临时原始向量工作区，避免大库全量向量常驻堆内存 |
| | `memo_local_reuse.rs` | 阈值增量重训时的局部 Cone-AGS 追加式缓存复用校验 |
| | `memo_workspace_build_tests.rs` / `memo_local_reuse_tests.rs` | 几何工作区构建与局部复用一致性回归测试 |
| | `memo_artifact_builder.rs` | 有序共现双账本（资格账 $I$ 与传导账 $D$）、入流枢纽幂律校正、CSR 邻接预排序与 `rivermemo_artifacts` Gzip 发布 |
| | `memo_pipeline.rs` | 统一查询观测管线（`runMemoPipeline`）：EPA 门控、双曲 Tag 残差金字塔、字面/别名/显式核心种子门控与标量双场迭代求解 |
| | `memo_sensing.rs` | 软非回溯有限时域脉冲传播（FIR $\gamma=0.6$）与深层残差共鸣驱动的请求级动态虫洞选边 |
| | `memo_projection.rs` | 种子流域多源最短路森林与共享去重预算（默认 $K=256$）下的双场高维向量投影 |
| | `memo_thinking.rs` | 基于已有观测句柄的方法模块思维规划与 `readMetaStarPool` 星池指纹快照读取 |
| **RiverMemo 读出与精排** | `rivermemo_topology_v3.rs` | `MemoRuntime` 资产与观测句柄池、七源候选超集收缩、Span-1/2 路径几何、一对一拓扑对齐、属门种差混合、场共振、$\Omega$ 门控与 Rayon 并行终排 |
| | `rivermemo_route_omega.rs` | 首跳虫洞捷径性 $J$、局部对照支撑度 $K$ 与路线态 $\Omega_e$ 计算 |
| | `rivermemo_chart_rotation.rs` | 固定显式焦点子空间后，在正交补源—目标平面内执行半角数值稳定的单次查询旋转运输 |
| | `rivermemo_wormhole.rs` | 普通 Hop-1 代理边证据提取与共享拓扑预算 $C_T$ 下的幂等互补结算 |
| | `result_deduplicator.rs` | 原生联合查询管线内部的确定性候选向量余弦近重复抑制 |
| | `native_rerank.rs` | `executeExternalRerank` 与 `executeParallelRerank`：原生并发发起外部 `/v1/rerank` HTTP 请求并与 RiverMemo 执行 RRF 融合 |
| **RiverFix 见证子系统** | `riverfix/mod.rs` | `RiverFix` 关系文档语法解析器（`Title` / `Reason` / `Link: 源 → 目标 [权重]`）与 `WitnessIndex` 一跳最佳亲和度查询 |
| | `riverfix/catalog.rs` | SQLite `fix_files` / `fix_releases` 目录版本追踪与增量暂存同步（`syncRiverFix` / `stageRiverFix`） |
| | `riverfix/compile.rs` | 关系边编译、源标签活跃度休眠判定、负边真实 Tag 强制约束（`RF_NEGATIVE_REQUIRES_TAG`）与缺失目标向量检查 |
| | `riverfix/memory.rs` | 见证目标向量的维度/范数校验与代内不可变 `Arc<Payload>` 驻留池 |
| | `riverfix/candidate.rs` | 冻结清单构建待审候选快照（`riverFixCandidate`）与同池基线对照探针（`probeRiverFix`） |
| | `riverfix/release.rs` | 乐观代次校验下的发布/撤销事务提交（`commitRiverFixRelease`）与读出快照绑定 |
| | `riverfix/maintenance.rs` | `auditRiverFix` 全目录一致性审计、漂移统计与修复辅助 |
| **原生冷知识库** | `cold_knowledge.rs` | `VexusColdKnowledge` N-API 类：单冷库独立 SQLite WAL 存储、2-bit 双曲度量自动训练、增量精确补查与阈值重训 |

### 2.2 检索内核子 Crate（`rust-vexus-lite/crates/vcp-tdb-index/src/`）

| 模块路径 | 核心职责 |
| :--- | :--- |
| `lib.rs` / `engine.rs` | 暴露 `TdbIndex`、`QuIVer`、`VectorType`；封装无 WAL、无外部查询语言的纯粹派生检索状态机 |
| `asset.rs` / `vector.rs` / `metric_math.rs` | 双槽 `.vec` 磁盘资产格式（`AssetIdentity` + CRC32 + `memmap2` 零拷贝原件映射）与 SIMD 加速余弦/L2 距离核 |
| `index/bq.rs` / `index/sm_counts.rs` | 二值/2-bit 非对称量化编码（BQ2 SoA 冲程表）与子流形统计计数 |
| `index/quiver.rs` / `index/quiver/asymmetric.rs` / `sketch.rs` | QuIVer 分层图索引主体、非对称查询核（`AsymKernel`）与紧凑草图过滤 |
| `index/quiver/corrected_sm/*` | Corrected-SM 扁平与动态图构建（`build.rs`、`dynamic.rs`、`dynamic_search.rs`、`flat.rs`、`production.rs`、`routing_snapshot.rs`） |
| `index/quiver/hyperbolic/*` | 变曲率双曲扭曲场几何（`warped_geometry.rs`）、紧凑图构建（`warped_graph.rs`）、壳层地标与径向界束搜索（`beam.rs`、`search.rs`、`routing.rs`）、快照编解码（`warped_snapshot.rs`） |

---

## 3. N-API 导出契约与 TypeScript 签名

[`rust-vexus-lite/index.js`](../rust-vexus-lite/index.js) 按运行平台与 CPU 架构自动加载对应 `.node` 二进制，并导出四个顶层原生类（完整声明见 [`../rust-vexus-lite/index.d.ts`](../rust-vexus-lite/index.d.ts)）：

```typescript
export declare class NativeKnowledgeRuntime {
  constructor(tagIndex: VexusIndex)
  capabilities(): NativeRuntimeCapabilities
  openAndInitStore(dbPath: string, optionsJson?: string | null): NativeStoreState
  storeState(): NativeStoreState | null
  healthCheck(): Promise<unknown>
  databaseGeneration(): number
  shutdown(): void
  stats(): NativeKnowledgeRuntimeStats

  // 摄取、删除、文本准备与 Tag 一致性
  prepareText(requestJson: string): Promise<unknown>
  probeIngestionFiles(dbPath: string, filePaths: Array<string>): Promise<unknown>
  probeIngestionTags(dbPath: string, tagNames: Array<string>): Promise<unknown>
  probeMigrationReuse(dbPath: string, requestsJson: string): Promise<unknown>
  refreshFileMetadata(dbPath: string, requestJson: string): Promise<unknown>
  commitIngestionBatch(dbPath: string, planJson: string, chunkVectors: Float32Array, tagVectors: Float32Array): Promise<unknown>
  commitDeleteBatch(dbPath: string, filePaths: Array<string>, ttlMs: number, rootPath?: string | null): Promise<unknown>
  cleanupDatabaseOrphans(dbPath: string, rootPath: string, storePath?: string | null): Promise<unknown>
  prepareTagConsistency(requestJson: string): Promise<unknown>
  getTagConsistencySnapshot(dbPath: string): Promise<unknown>
  commitTagConsistency(dbPath: string, planJson: string, tagVectors: Float32Array): Promise<unknown>
  cancelPreparedPlan(token: string): Promise<unknown>

  // 代际索引恢复、双槽 Checkpoint 与双曲全局块场
  registerDiaryIndex(diaryName: string, diaryIndex: VexusIndex): RegisteredDiaryIndexState
  unregisterDiaryIndex(diaryName: string, expectedGeneration: number): boolean
  restoreDiaryIndex(dbPath: string, diaryName: string, indexPath: string, modelSig: string, capacity: number, diaryIndex: VexusIndex): Promise<unknown>
  restoreGlobalTagIndex(dbPath: string, indexPath: string, modelSig: string, capacity: number, lazyRouting?: boolean | null): Promise<unknown>
  checkpointDiaryIndex(dbPath: string, diaryName: string, indexPath: string, modelSig: string, threshold: number, force?: boolean | null, allowInitial?: boolean | null): Promise<unknown>
  checkpointGlobalTagIndex(dbPath: string, indexPath: string, modelSig: string, threshold: number, force?: boolean | null, allowInitial?: boolean | null): Promise<unknown>
  checkpointGlobalChunkIndex(modelSig: string, threshold: number, allowInitial?: boolean | null): Promise<unknown>
  prepareGlobalWarpedChunkIndex(modelSig: string, force?: boolean | null): Promise<unknown>

  // 联合检索、RiverMemo V5、并行精排与补水
  executeRiverQuery(dbPath: string, artifactSig: string, riverInputJson: string, diaryNames: Array<string>, query: Float32Array, perIndexK: number, candidateK: number, semanticThreshold: number): Promise<unknown>
  executeRiverQueryHybrid(dbPath: string, artifactSig: string, riverInputJson: string, diaryNames: Array<string>, query: Float32Array, supplementalVectors: Float32Array, hybridPlanJson: string, perIndexK: number, candidateK: number, semanticThreshold: number): Promise<unknown>
  executeLightMemoQuery(planJson: string, query: Float32Array): Promise<unknown>
  executeExternalRerank(requestJson: string, query: Float32Array): Promise<string>
  executeParallelRerank(requestJson: string, query: Float32Array, ghosts: Float32Array): Promise<string>
  searchGlobalTags(query: Float32Array, limit: number): Promise<unknown>
  hydrateChunksByIds(dbPath: string, chunkIds: Array<number>): Promise<unknown>
  hydrateChunksByFilePaths(dbPath: string, filePaths: Array<string>): Promise<unknown>
  hydrateTagNamesByIds(dbPath: string, tagIds: Array<number>): Promise<unknown>
  readMetaStarPool(dbPath: string, diaries: Array<string>, knownFingerprint?: string | null): Promise<unknown>

  // RiverFix 关系见证维护与发布
  previewRiverFix(text: string): string
  syncRiverFix(dbPath: string, changes?: string | null): Promise<unknown>
  stageRiverFix(dbPath: string, path: string, expected: number, deleted: boolean, text: string): Promise<unknown>
  checkRiverFix(dbPath: string, manifest: string, model?: string | null): Promise<unknown>
  cacheRiverFix(dbPath: string, manifest: string, model: string, names: Array<string>, vectors: Float32Array): Promise<unknown>
  riverFixCandidate(dbPath: string, input: string, inspect: boolean): Promise<unknown>
  probeRiverFix(base: string, id: string, input: string): Promise<unknown>
  auditRiverFix(base: string, model: string): Promise<unknown>
  commitRiverFixRelease(actor: string, decision: string): Promise<unknown>

  // 运行时托管文件监听
  startWatch(config: WatcherConfig): void
  drainWatchEvents(maxEvents?: number | null): Array<WatchEvent>
  reconcileWatch(): void
  reconcileWatchWithPaths(paths: Array<string>): void
  stopWatch(): void
}

export declare class VexusIndex {
  constructor(dim: number, capacity: number)
  static load(indexPath: string, unusedMapPath: string | null | undefined, dim: number, capacity: number): VexusIndex
  save(indexPath: string): void
  saveAsync(indexPath: string): Promise<unknown>
  applyChunkDelta(removeIds: Array<number>, upsertIds: Array<number>, upsertVectors: Float32Array): Promise<unknown>
  applyTagDelta(removeIds: Array<number>, upsertIds: Array<number>, upsertVectors: Float32Array): Promise<unknown>
  search(query: Float32Array, k: number): Array<SearchResult>
  searchWithOptions(query: Float32Array, k: number, optionsJson: string): Array<SearchResult>
  computeMemoGeometry(dbPath: string, modelSig: string, configJson: string): Promise<unknown>
  rebuildMemoArtifact(dbPath: string, inputJson: string): Promise<unknown>
  warmupWarpedTagField(dbPath: string, artifactSig: string, preset?: string | null, force?: boolean | null): Promise<unknown>
  runMemoPipeline(dbPath: string, artifactSig: string, inputJson: string, queryVector: Float32Array, ghostVectors: Float32Array): Promise<unknown>
  rerankRivermemoTopologyV3(dbPath: string, artifactSig: string, inputJson: string): Promise<unknown>
  planMemoThinking(dbPath: string, artifactSig: string, inputJson: string): Promise<unknown>
  releaseMemoObservation(handle: string): boolean
  memoObservationMemoryStats(): string
  memoRuntimeStats(): MemoRuntimeStats
  warpedRuntimeStats(): string
  clearMemoRuntime(): void
  stats(): VexusStats
  get revision(): number
}

export declare class VexusColdKnowledge {
  constructor(database: string, dimension: number, model: string)
  fileChecksum(path: string): Promise<unknown>
  listPaths(): Promise<unknown>
  replaceFile(path: string, checksum: string, chunks: Array<ColdChunkInput>): Promise<unknown>
  removeFile(path: string): Promise<unknown>
  search(vector: Buffer, topK: number): Promise<unknown>
}

export declare class VexusWatcher {
  constructor()
  startWatch(config: WatcherConfig): void
  reconcileWatch(): void
  stopWatch(): void
  drainEvents(maxEvents: number): Array<WatchEvent>
}
```

---

## 4. SQLite 单写者运行时与代际资产机制

### 4.1 `SqliteStorageEngine` 与 `TrackedTask` 优雅停机保障

- **单写者串行队列**：`openAndInitStore()` 启动专属 `writer_thread`，打开带 `WAL` 模式与 `busy_timeout` 的主写连接，并在同一写事务中完成 Schema v2 建表、Windows 旧反斜杠路径规范化及触发器挂载。后续所有摄取、删除、Tag 一致性提交、基线背书和图资产发布均作为闭包送入写队列，每次更改中央事实表时递增原子 `database_generation`。
- **只读连接池**：并发检索、观测构建和批量向量补水从 `read_pool` 借用只读连接并在 `DEFERRED` 只读事务内完成快照一致读取，读写互不阻塞。
- **独立于 V8 微任务的准入释放**：`TrackedTask<T>` 在 libuv 后台线程执行 `Task::compute()` 时把 `TaskAdmission` 绑定为栈局部变量。无论是正常返回、`Err` 还是线程 panic 展开，准入计数都在 `compute()` 退出瞬间归零，无需等待 Node.js 事件循环执行 Promise `resolve/finally`，保证 `shutdown()` 调用 `close_and_wait()` 永不因 JS 主线程繁忙而死锁。

### 4.2 双槽代际 `.vec` 基线（`index_lifecycle.rs`）

全局 Tag 索引与分日记本索引均采用 **`_a.vec` / `_b.vec` 双槽乒乓持久化**：

1. **恢复（Restore）**：读取 SQLite `tag_index_baselines` 或 `chunk_index_baselines` 中状态为 `ready` 且 `model_sig`、`dimension` 匹配的最新代次，映射对应槽位 `.vec` 文件，再与当前 SQLite 事实表比对 `vector_version` / `chunk_vector_sig`，仅对差集条目在内存中回放增删；无可用基线时直接从 SQLite 全量流式构建。
2. **检查点（Checkpoint）**：当变更比率 `delta / max(current, baseline) >= threshold` 时，向另一空闲槽写入 `.vec.tmp`，调用 `sync_all()` 刷盘并原子重命名为目标槽文件，最后通过 Write Actor 写入新 `generation` 背书记录（`factsCommitted: false`，不推进事实代际）。任何崩溃留下的无 SQL 背书 `.tmp` 或旧槽文件都不会污染启动恢复。

### 4.3 双曲扭曲场快照（`.vcpwc` / `.vcpwi` / `.vcpwf`）

`vcp-tdb-index` 中的 `WarpedFieldIndex` 将高维球面嵌入向量通过公共均值轴去中心化与分位径向赋值映射到变曲率双曲流形，结合 2-bit 紧凑导航图与壳层地标（Shell Landmarks）执行径向有界束搜索（Beam Search）：

- **全局 Chunk 场（`warped_chunks.rs`）**：同库同模型共享一张全局双曲图（`.vcpwc`，魔数 `VCPWC001`）。查询时将日记本、时间、文件允许/拒绝集合下推为原生范围谓词；范围有效块数 $\le 128$ 时直接精确计算双曲距离，更大范围先走双曲图导航再从 SQLite 读取候选原始 FP32 向量精排（预算 `clamp(2*topK, 64, 256)`）。两次全训之间的日常新增或改版向量若在范围内累计超过 `32` 条，查询顺带将其按冻结均值轴与分位结批量转入 `.vcpwi`（魔数 `VCPWI001`）侧车，兼顾零重训实时可见性与稳定查询延迟。
- **双曲 Tag 场（`warped_tag_field.rs`）**：快照 `.vcpwf`（魔数 `VCPWF001`，附 CRC32）绑定当前 `rivermemo_artifacts.artifact_sig` 与 `epa_basis_cache`。残差金字塔 L0 层由 EPA 域内门控 $g$、熵 $H$ 与逻辑深度 $D$ 定位内层半径，后续层随剩余残差能量比 $\rho_\ell = \|r_\ell\|^2 / \|q\|^2$ 向外缘壳推进，每层召回图内有效 Tag 送入原空间 NNLS 分解。

---

## 5. 原生冷知识库内核（`cold_knowledge.rs`）

`VexusColdKnowledge` 为每个冷知识库维护独立的单文件 SQLite 数据库（格式标识 `cold-chunk-metric-v1`），内部包含 `cold_meta`、`cold_files`、`cold_chunks` 与 `cold_metric` 四张表：

- `replaceFile` 与 `removeFile` 在 `IMMEDIATE` 事务内按文件 SHA-256 校验和幂等替换切片与 FP32 向量，并递增 `cold_meta.revision`。
- `search` 自动校验内存度量视图与 `revision`：小库（$\le 128$ 块）直接精确扫描；大库在已训练的 `WarpedFieldIndex` 上过滤已删 ID，并对新增 `delta` ID 执行精确双曲距离补查合并。当新增与退役块之和超过 `clamp(N / 8, 32, 128)` 时，自动触发重训并将新快照连同 SHA-256 摘要回写至 `cold_metric` 表。详见 [`./TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md)。

---

## 6. 跨平台构建与部署规范

### 6.1 工具链要求

- **Rust 工具链**：[`rust-vexus-lite/rust-toolchain.toml`](../rust-vexus-lite/rust-toolchain.toml) 固定使用 **`1.89.0`**（`vcp-tdb-index` 使用 Edition 2024 及稳定版 SIMD 内建指令，要求 `rustc >= 1.89`）。
- **Node.js 与 CLI**：Node.js `>= 18`（包引擎最低声明 `>= 14`），构建脚本使用 `@napi-rs/cli`（`^2.16.0`）。
- **编译平台依赖**：Windows 需安装 Visual Studio C++ Build Tools（MSVC x64/arm64）；Linux 需具备标准 GCC/Clang 工具链（`rusqlite` 启用 `bundled`，无需系统预装 `libsqlite3-dev`）。

### 6.2 标准构建与测试命令

```bash
cd rust-vexus-lite

# 安装 @napi-rs/cli 开发依赖
npm install

# 生产 Release 构建（开启 LTO、codegen-units=1、opt-level=3、strip）
npm run build

# 调试构建
npm run build:debug

# 运行主 Crate 与 vcp-tdb-index 内核全部 Rust 单元测试
cargo test --workspace
```

构建完成后会在 `rust-vexus-lite/` 目录下生成对应平台产物（例如 Windows x64 生成 `vexus-lite.win32-x64-msvc.node`，Linux glibc x64 生成 `vexus-lite.linux-x64-gnu.node`，macOS Apple Silicon 生成 `vexus-lite.darwin-arm64.node`）。

### 6.3 生产替换与二进制热更注意事项

1. **停机替换**：Windows 下正在运行的 Node.js 进程会锁定已加载的 `.node` 动态库句柄。升级原生模块时，应先停止 VCPToolBox 服务进程，备份旧 `.node` 文件，拷入新编译产物并核对 SHA-256，再启动服务。
2. **ABI 强校验保护**：服务启动时 `KnowledgeBaseManager` 会立即调用 `capabilities()` 校验 `abiVersion`、向量维度与 17 项能力标识；若 `.node` 版本与当前 JS 代码不匹配，启动阶段即明确报错中止，不会静默运行在半兼容状态。
