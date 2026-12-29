# VCPToolBox 全景文档总索引

本文档为 VCPToolBox 现役源码级说明书体系的统一导航枢纽，按技术域索引 `docs/` 根目录下的全部现役手册，并划分历史施工图与版本归档分册。

---

## 1. 必读核心总纲

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | 双进程三端口拓扑（`PORT` / `PORT+1` / `PORT+2`）、启动与十阶段停机状态机、多协议对话管线、双曲记忆与分布式总线全景 |
| [`TECHNICAL_LITE.md`](./TECHNICAL_LITE.md) | 介于 [`README.md`](../README.md) 与源码级手册之间的轻量技术地图与阅读路线图 |
| [`vcp-whitepaper.md`](./vcp-whitepaper.md) | VCP 2.0 系统设计白皮书，阐述协议哲学、上下文工程、RiverMemo 演进与跨端工业协作架构 |
| [`FEATURE_MATRIX.md`](./FEATURE_MATRIX.md) | 全量核心功能矩阵：源码入口、触发条件、配置文件与专项手册对照表 |
| [`FILE_INVENTORY.md`](./FILE_INVENTORY.md) | 根目录、`modules/`、`routes/`、`Plugin/`、`AdminPanel-Vue/`、`rust-vexus-lite/`、`scripts/` 全仓文件职责总账 |
| [`CONFIGURATION.md`](./CONFIGURATION.md) | `VCPSafe` 本地信任保险库、`config.env` 分层优先级、全量参数语义与边界约束 |
| [`OPERATIONS.md`](./OPERATIONS.md) | 双进程 PM2（`vcp-main` + `vcp-admin`）、Docker 容器部署、Rust 原生构建、托管浏览器与故障排查指南 |

---

## 2. 插件生态、工具契约、双轨循环与多智能体

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md) | 六类插件协议（87 启用 + 25 默认禁用）、`PluginManager` 生命周期、配置合并与跨语言执行规范 |
| [`VCP同步异步插件开发手册.md`](./VCP同步异步插件开发手册.md) | 同步/异步/混合服务插件从零开发、标准 I/O 协议、回调回传与调试实战教程 |
| [`INF_MANIFEST_CONTRACT_SSOT.md`](./INF_MANIFEST_CONTRACT_SSOT.md) | `manifestContractCompiler.js` 同源四态工具契约（M0 `{{InfCatalog}}`、M1 路由卡、M2 `{{Inf*}}`、M3 JSON Schema）与正向提示词规范 |
| [`NATIVE_FUNCTION_CALLING.md`](./NATIVE_FUNCTION_CALLING.md) | `nativeToolLoop.js` 原生 Function Calling 接入、托管桥接 Profile（`pluginBridgeRegistry.js`）与多模态回执映射 |
| [`TOOL_RESULT_BATCH_PROTOCOL.md`](./TOOL_RESULT_BATCH_PROTOCOL.md) | `toolResultBatch.js` 与 `toolResultNormalizer.js` 批量工具回执归并信封协议 |
| [`LOOP_CONTEXT_COMPACTION.md`](./LOOP_CONTEXT_COMPACTION.md) | `modules/vcpLoop/breakpointCompaction.js` 长程工具循环断点压缩、检查点存档与跨回复接续协议 |
| [`审核系统开发文档和适配说明.md`](./审核系统开发文档和适配说明.md) | `toolApprovalManager.js` 人工/JEV 协同审批门禁、变更预览生成与多前端响应对接指南 |
| [`TOOL_APPROVAL_REASON_PROTOCOL.md`](./TOOL_APPROVAL_REASON_PROTOCOL.md) | 工具调用审批请求中的 `reason` 意图透传协议与前端卡片展示规范 |
| [`AGENT_AND_TASK_SYSTEM_GUIDE.md`](./AGENT_AND_TASK_SYSTEM_GUIDE.md) | 多智能体 Flowlock 委托协议、两阶段预算守卫（`agentDelegationBudget.js`）、逻辑时钟（`agentClock.js`）与异步任务编排 |
| [`MOONLIGHT_CHIYUE_V1.md`](./MOONLIGHT_CHIYUE_V1.md) | 皓月/赤月专项认知编排与高阶 Agent 协同规范 |
| [`Markdown_Output_Guideline.md`](./Markdown_Output_Guideline.md) | 面向 VCPChat 富内容渲染管线的结构化 Markdown 输出排版规范 |

---

## 3. 双曲记忆场、Rust Vexus 引擎与原生冷知识库

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md) | 记忆子系统源码级总纲：`KnowledgeBaseManager.js`、`RiverMemoEngine.js`、`TagMemoEngine.js`、Memory Threads 与单写者协调器 |
| [`VCP记忆管理系统.md`](./VCP记忆管理系统.md) | 日记本组织、标签治理、记忆注入占位符与管理面板日常运维上手指南 |
| [`RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md) | `rust-vexus-lite` N-API 接口、SQLite WAL 单写者运行时、TDB QuIVer `_a.vec/_b.vec` 与双曲 `.vcpwc`/`.vcpwf`/`.vcpwi` 索引架构 |
| [`RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md) | RiverMemo 拓扑传播底座、双尺度场、相对拓扑与 $\Omega$ 统一泛函理论定义 |
| [`TagMemo_Wave_Algorithm_Deep_Dive.md`](./TagMemo_Wave_Algorithm_Deep_Dive.md) | TagMemo V9 全上下文降噪、语义脉冲传播与浪潮共振算法数学推导 |
| [`MEMO_FIELD_PROJECTION_BUDGET.md`](./MEMO_FIELD_PROJECTION_BUDGET.md) | 局部场与迁移场共享投影预算分配策略及请求级向量池复用机制 |
| [`MEMO_DYNAMIC_WORMHOLES.md`](./MEMO_DYNAMIC_WORMHOLES.md) | 深层残差驱动的动态虫洞弱边激活与跨日记联合见证机制 |
| [`META_THINKING_V3.md`](./META_THINKING_V3.md) | MetaThinking V3 纯张量三体动态思考引擎、动态符号契约与星池簇向量结构指南 |
| [`TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md) | `modules/nativeColdKnowledge.js` 与 `cold_knowledge.rs` Vexus 原生冷知识库摄入、检索与旧库迁移指南 |
| [`CONTEXT_BRIDGE.md`](./CONTEXT_BRIDGE.md) | 上下文向量引力场公开共享接口，供插件零额外 Embedding 开销复用当前对话语义向量 |
| [`MEMORY_SEARCH_HOOK.md`](./MEMORY_SEARCH_HOOK.md) | `/v1/memory/search` 独立网络记忆接口与 `scripts/vcp-memory-recall-hook.js` 外部 Agent 接入指南 |
| [`DIARY_TAG_BATCH_PROCESSOR.md`](./DIARY_TAG_BATCH_PROCESSOR.md) | `scripts/diary-tag-batch-processor.js` 日记标签一致性巡检与批量补齐工具手册 |

---

## 4. API 路由、语义选模、JEV 套件与前端管理面

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`API_ROUTES.md`](./API_ROUTES.md) | 三端口全量 HTTP/SSE 端点、`routes/protocolBridge.js` 多协议桥接、记忆接口与 33 个 `routes/admin/*.js` 管理子路由契约 |
| [`ADMINPANEL_DEVELOPMENT.md`](./ADMINPANEL_DEVELOPMENT.md) | `AdminPanel-Vue`（Vue 3 + Vite + Pinia）工程架构、`adminServer.js`（`PORT + 1`）自愈构建与二次开发规范 |
| [`FRONTEND_COMPONENTS.md`](./FRONTEND_COMPONENTS.md) | `AdminPanel-Vue`、`OpenWebUISub`、`SillyTavernSub` 与外部前端生态集成架构 |
| [`DASHBOARD_CONTRIB_GUIDE.md`](./DASHBOARD_CONTRIB_GUIDE.md) | 管理面板仪表盘卡片与监控组件扩展贡献规范 |
| [`SEMANTIC_MODEL_ROUTER.md`](./SEMANTIC_MODEL_ROUTER.md) | `modules/semanticModelRouter.js`（`VCPModelAuto`）语义选模路由、回退链与 `Sar` 联动机制 |
| [`jev调用文档.md`](./jev调用文档.md) | `modules/jevClient.js` 等 JEV 语义评分、折叠过滤、RiverMemo 重排与上下文裁剪接口规范 |
| [`JEV_SEMANTIC_TOOL_CALL_EXPERIMENT.md`](./JEV_SEMANTIC_TOOL_CALL_EXPERIMENT.md) | `modules/jevToolCallExp.js` JEV 语义工具召回与工具注入实验管线说明 |
| [`JEV_THIRD_PARTY_PANEL.md`](./JEV_THIRD_PARTY_PANEL.md) | `modules/jevThirdPartyRegistry.js` 与管理面板第三方 JEV 提示词登记装配指南 |
| [`emergency_stop_frontend_guide.md`](./emergency_stop_frontend_guide.md) | 活跃请求紧急停止接口与前端急停按钮状态联动接入说明 |
| [`NEWAPI_MONITOR_前端接入与配置说明.md`](./NEWAPI_MONITOR_前端接入与配置说明.md) | `Plugin/NewApiMonitor` 与 `routes/admin/newapiMonitor.js` 渠道额度及健康监控接入手册 |
| [`OPENHER_PERSONA_MOBILE_CARD_API.md`](./OPENHER_PERSONA_MOBILE_CARD_API.md) | `Plugin/OpenHerPersona` 与 `routes/admin/openHerPersona.js` 人格卡片及移动端 API 契约 |

---

## 5. 分布式架构、容器发布与硬件监控

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`DISTRIBUTED_ARCHITECTURE.md`](./DISTRIBUTED_ARCHITECTURE.md) | `WebSocketServer.js` 四通道协议、分布式节点工具注册、作用域隔离与 `FileFetcherServer.js` 跨节点文件透明拉取 |
| [`VCPLog 离线通知缓存补发.md`](./VCPLog%20离线通知缓存补发.md) | `modules/vcpLogReplayManager.js` 按 `deviceName` 离线差集补发状态机与审批消解即时撤回协议 |
| [`DOCKER_RELEASE_WORKFLOW.md`](./DOCKER_RELEASE_WORKFLOW.md) | 多架构 Docker 镜像自动构建、Rust N-API 编译缓存与容器发布流水线 |
| [`CPU_TEMPERATURE_MONITOR.md`](./CPU_TEMPERATURE_MONITOR.md) | Windows / Linux 主机硬件温度采集（LibreHardwareMonitor 等）与管理面板状态栏集成 |

---

## 6. 目录级知识库与历史分册

- **代码目录级知识库**：
  - 仓库根级导航：[`../AGENTS.md`](../AGENTS.md)
  - 内部模块层知识库：[`../modules/AGENTS.md`](../modules/AGENTS.md)
  - 路由层知识库：[`../routes/AGENTS.md`](../routes/AGENTS.md)
  - 插件生态目录知识库：[`../Plugin/AGENTS.md`](../Plugin/AGENTS.md)
  - Rust 向量引擎知识库：[`../rust-vexus-lite/AGENTS.md`](../rust-vexus-lite/AGENTS.md)
- **历史设计施工图与归档分册**：
  - [`./施工图/README.md`](./施工图/README.md)：按主题归类的架构设计提案、阶段重构施工图与专项实验草稿（不作为现役运行时契约）
  - [`./归档/README.md`](./归档/README.md)：早期版本里程碑报告与历史 [`./归档/ChangeLog.md`](./归档/ChangeLog.md)

---

## 7. 推荐阅读路径

- **首次接手仓库**：[`ARCHITECTURE.md`](./ARCHITECTURE.md) → [`PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md) → [`FILE_INVENTORY.md`](./FILE_INVENTORY.md)
- **新增或改造插件**：[`VCP同步异步插件开发手册.md`](./VCP同步异步插件开发手册.md) → [`INF_MANIFEST_CONTRACT_SSOT.md`](./INF_MANIFEST_CONTRACT_SSOT.md) → [`审核系统开发文档和适配说明.md`](./审核系统开发文档和适配说明.md)
- **深入记忆与双曲几何引擎**：[`VCP记忆管理系统.md`](./VCP记忆管理系统.md) → [`MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md) → [`RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md) → [`RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md)
- **生产部署与排障**：[`CONFIGURATION.md`](./CONFIGURATION.md) → [`OPERATIONS.md`](./OPERATIONS.md) → [`API_ROUTES.md`](./API_ROUTES.md)
