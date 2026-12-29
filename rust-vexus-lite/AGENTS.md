# `rust-vexus-lite` 子项目知识库

## 概览

`rust-vexus-lite/` 是 VCPToolBox 的高性能 Rust N-API 原生存储、双曲扭曲场与拓扑检索子项目（Rust `1.89.0`）。它将主运行时 Crate `vexus-lite`（Edition 2021，46 个模块）与内部检索内核子 Crate `crates/vcp-tdb-index/`（Edition 2024，隔离移植自 TriviumDB 0.8.9 QuIVer 与双曲图算子）静态链接为单一跨平台 `.node` 原生模块，向 Node.js 导出 `NativeKnowledgeRuntime`、`VexusIndex`、`VexusColdKnowledge` 与 `VexusWatcher` 四大核心类。

深度技术文档：
- 原生引擎架构与 N-API 契约手册：[`../docs/RUST_VECTOR_ENGINE.md`](../docs/RUST_VECTOR_ENGINE.md)
- RiverMemo V5 / Topology V3 与 V6.1 路线态 $\Omega$ 数学规范：[`../docs/RIVERMEMO_TOPOLOGY_V3.md`](../docs/RIVERMEMO_TOPOLOGY_V3.md)
- 记忆系统全局架构：[`../docs/MEMORY_SYSTEM.md`](../docs/MEMORY_SYSTEM.md)
- Vexus 原生冷知识库手册：[`../docs/TDB_COLD_KNOWLEDGE_BASE.md`](../docs/TDB_COLD_KNOWLEDGE_BASE.md)

## 快速定位

| 任务 / 子系统 | 位置 | 说明 |
| :--- | :--- | :--- |
| 构建与工具链配置 | `rust-vexus-lite/package.json`, `rust-vexus-lite/Cargo.toml`, `rust-vexus-lite/rust-toolchain.toml` | `@napi-rs/cli` 发布/调试脚本、依赖与 Rust `1.89.0` 版本锁定 |
| JS 平台加载与 TS 契约 | `rust-vexus-lite/index.js`, `rust-vexus-lite/index.d.ts` | 多平台 `.node` 二进制自动解析与 N-API 自动生成类型声明 |
| 顶层装配与任务门禁 | `rust-vexus-lite/src/lib.rs`, `src/knowledge_runtime.rs`, `src/task_lifecycle.rs`, `src/publication_gate.rs` | ABI v2 能力握手、`TrackedTask` RAII 准入释放与原子文件发布 |
| 单写者 SQLite 存储与摄取 | `rust-vexus-lite/src/storage.rs`, `src/schema.rs`, `src/ingestion.rs`, `src/tag_consistency.rs`, `src/text.rs` | 中央库 Write Actor + Read Pool、Schema v2、增量摄取/墓碑复用与 `cl100k_base` 切块 |
| 双槽代际 `.vec` 索引 | `rust-vexus-lite/src/retrieval_index.rs`, `src/index_handle.rs`, `src/index_source.rs`, `src/index_lifecycle.rs`, `src/index_maintenance.rs` | `_a.vec` / `_b.vec` 双槽乒乓持久化、SQL 背书校验与差异回放 |
| 双曲扭曲场与检索数据面 | `rust-vexus-lite/src/chunk_metric.rs`, `src/global_chunks.rs`, `src/warped_chunks.rs`, `src/warped_tag_field.rs`, `src/warped_field_snapshot.rs`, `src/light_memo.rs` | `.vcpwc` 全局双曲块场、`.vcpwi` 增量转换侧车、`.vcpwf` 双曲标签场与六轨 AB 数据面 |
| AGS 统一几何与查询观测 | `rust-vexus-lite/src/memo_geometry.rs`, `src/memo_nnls.rs`, `src/memo_workspace.rs`, `src/memo_local_reuse.rs`, `src/memo_artifact_builder.rs`, `src/memo_pipeline.rs`, `src/memo_sensing.rs`, `src/memo_projection.rs`, `src/memo_thinking.rs` | Cone-AGS + Global Span、QR/SVD NNLS、CSR 传输图、动态虫洞与双场流域投影 |
| RiverMemo V5/V6.1 读出与精排 | `rust-vexus-lite/src/rivermemo_topology_v3.rs`, `src/rivermemo_route_omega.rs`, `src/rivermemo_chart_rotation.rs`, `src/rivermemo_wormhole.rs`, `src/result_deduplicator.rs`, `src/native_rerank.rs` | Rayon 候选读出、属门、路线态 $\Omega_e$ 查询旋转、Hop-1 互补预算与无锁并行 HTTP Rerank |
| RiverFix 局部关系见证 | `rust-vexus-lite/src/riverfix/` (`mod.rs`, `catalog.rs`, `compile.rs`, `candidate.rs`, `maintenance.rs`, `memory.rs`, `release.rs`) | `dailynote/RiverFix/` 有符号关系边（`[-1, 2]`）解析、编译、探针与代际发布 |
| Vexus 原生冷知识库 | `rust-vexus-lite/src/cold_knowledge.rs` | 每冷库独立 SQLite WAL 存储与 2-bit 双曲度量自动训练/增量精确补查 |
| TDB QuIVer 与双曲内核 Crate | `rust-vexus-lite/crates/vcp-tdb-index/src/` | 2-bit 非对称量化、Corrected-SM 路由图、`WarpedFieldIndex` 束搜索与 `memmap2` 向量资产 |
| Node 主运行时集成点 | `KnowledgeBaseManager.js`, `RiverMemoEngine.js`, `TagMemoEngine.js`, `modules/nativeColdKnowledge.js` | 控制面编排、派生训练调度与冷知识库运行时 |

## 开发与构建约定

- **单写者数据库纪律**：中央 `VectorStore/knowledge_base.sqlite` 所有权完全归属 Rust `SqliteStorageEngine`（单写者 Actor + 只读连接池）；Node.js 层不直接打开中央 SQLite 连接，也不跨 N-API 搬运全库原始 Vector BLOB。
- **确定性浮点归约**：使用 Rayon 并行构建几何或评分时，涉及资产签名的浮点累加须按稳定实体 ID 顺序归约，禁止依赖线程调度次序。
- **ABI 兼容与能力握手**：变更 `#[napi]` 导出签名或新增原生能力时，同步运行 `npm run build` 更新 `index.d.ts`，并核对 `NativeKnowledgeRuntime::capabilities()`（ABI v2）与 `KnowledgeBaseManager.js` 的握手清单。
- **常用命令**：
  ```bash
  cd rust-vexus-lite
  npm run build          # Release 构建 (napi build --platform --release)
  npm run build:debug    # Debug 构建
  cargo test --workspace # 运行主 Crate 与 vcp-tdb-index 全部单元测试
  ```
