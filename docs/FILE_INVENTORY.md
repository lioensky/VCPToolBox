# VCPToolBox 仓库文件职责总账

本文档提供 VCPToolBox 仓库现役源码文件与关键目录的精确映射表。项目采用根目录扁平化编排（无顶层 `src/` 嵌套），按「根目录核心运行时 → `modules/` 内部模块层 → `routes/` HTTP 路由层 → `Plugin/` 插件生态层 → `AdminPanel-Vue/` 管理前端 → `rust-vexus-lite/` 原生引擎 → `scripts/` 运维与探针工具」分层归口。

---

## 1. 根目录核心运行时与编排入口

### 1.1 核心 JavaScript 运行时文件

| 文件 | 角色分类 | 核心职责与关键导出 |
|-----|---------|------------------|
| [`server.js`](../server.js) | 主进程入口 | `vcp-main` 主 HTTP/SSE 服务（监听 `PORT`）、十阶段优雅停机状态机、中间件与核心路由挂载、拉起 `PORT + 2` 独立 `localHumanTool` 监听器 |
| [`adminServer.js`](../adminServer.js) | 管理面独立进程 | `vcp-admin` 独立管理控制台服务（监听 `PORT + 1`），托管 `AdminPanel-Vue/dist`（含缺失自动自愈构建）并代理管理 API/WebSocket |
| [`Plugin.js`](../Plugin.js) | 插件总控内核 | `PluginManager` 单例：6 类插件扫描加载、Inf M0–M3 契约编译、审批挂起、跨节点转发、同步/异步/服务/预处理/静态生命周期调度 |
| [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js) | 记忆与向量总控 | 热日记向量库、`ContextBridge` 上下文向量引力场、元思考簇、TagMemo / RiverMemo 召回编排与 `rust-vexus-lite` 协调总入口 |
| [`RiverMemoEngine.js`](../RiverMemoEngine.js) | 双曲浪潮引擎 | RiverMemo V5/V6.1 主召回引擎：双曲召回几何、局部场/迁移场共享预算、非负锥残差分解与动态虫洞跨文件传播 |
| [`TagMemoEngine.js`](../TagMemoEngine.js) | 标签浪潮引擎 | TagMemo V9 全上下文降噪与语义标签共振传播底座 |
| [`TagMemoV10Engine.js`](../TagMemoV10Engine.js) | 演进几何引擎 | TagMemo V10 统一几何与不可变快照实验运行器（配合 [`modules/tagmemoV10/`](../modules/tagmemoV10/)） |
| [`WebSocketServer.js`](../WebSocketServer.js) | 实时与分布式总线 | 统一管理 `/vcp-distributed-server`、`/VCPlog`（集成离线补发器）、`/VCPinfo` 与 `/vcp-admin-panel` 四条 WebSocket 通道 |
| [`FileFetcherServer.js`](../FileFetcherServer.js) | 跨节点文件桥 | 工具执行前透明解析并跨节点拉取 `file://`、本地媒体与分布式节点文件引用 |
| [`EmbeddingUtils.js`](../EmbeddingUtils.js) | 向量化客户端 | 多渠道 Embedding API 批处理封装、并发限流、维度校验与重试回退 |
| [`TextChunker.js`](../TextChunker.js) | 语义分块器 | 面向日记与冷库语料的段落/句子感知自适应分块器 |
| [`ResultDeduplicator.js`](../ResultDeduplicator.js) | 回执去重器 | 跨工具循环轮次检测并折叠重复大体积工具返回内容，节约上下文预算 |
| [`modelRedirectHandler.js`](../modelRedirectHandler.js) | 模型别名重定向 | 加载并热应用 `ModelRedirect.json` 模型名称映射规则 |
| [`vcpInfoHandler.js`](../vcpInfoHandler.js) | VCPInfo 格式化器 | 构建面向前端实时状态栏的 `VCPInfo` 事件负载 |
| [`WorkerPool.js`](../WorkerPool.js) | 工作线程池 | Node `worker_threads` 通用计算池封装（配合 [`routes/searchWorker.js`](../routes/searchWorker.js)） |
| [`reset_vectordb.js`](../reset_vectordb.js) | 索引重建工具 | 安全清理并重建本地向量数据库索引的命令行维护入口 |
| [`validate-plugin-json.js`](../validate-plugin-json.js) | 清单校验脚本 | 批量校验 `Plugin/*/plugin-manifest.json` 语法与必填契约字段 |
| [`normalize-plugin-examples.js`](../normalize-plugin-examples.js) | 示例规范化工具 | 批量审计并标准化插件清单中的调用示例格式 |

### 1.2 根目录核心配置与部署脚本

| 文件 | 用途说明 |
|-----|---------|
| [`ecosystem.config.js`](../ecosystem.config.js) | PM2 生产双进程编排配置（`vcp-main` -> `server.js`，`vcp-admin` -> `adminServer.js`） |
| [`package.json`](../package.json) / `requirements.txt` | Node.js（CommonJS）与 Python 插件共享运行时依赖声明 |
| `config.env.example` | 全局环境变量模板（运行期复制为 `config.env`，核心密钥由 `VCPSafe/` 接管） |
| [`rag_params.json`](../rag_params.json) | RiverMemo / TagMemo 浪潮传播、双曲曲率、动态虫洞与场投影预算超参数表 |
| [`SemanticModelRouter.json`](../SemanticModelRouter.json) | `VCPModelAuto` 语义模型路由规则与候选模型组配置 |
| [`preprocessor_order.json`](../preprocessor_order.json) | `messagePreprocessor` 类插件的确定性执行顺序声明 |
| [`toolApprovalConfig.json`](../toolApprovalConfig.json) | 工具人工/JEV 审批规则、超时与默认策略持久化文件 |
| [`toolbox_map.json`](../toolbox_map.json) | `{{Tar*}}` 工具箱文档映射与语义折叠配置 |
| [`pluginStoreSources.json`](../pluginStoreSources.json) | 管理面板插件商店远程源清单 |
| `Dockerfile` / [`docker-compose.yml`](../docker-compose.yml) | 容器化构建（含 Rust 原生模块编译）与持久化卷编排定义 |
| [`一键启动服务器start_server.bat`](../一键启动服务器start_server.bat) / [`update.bat`](../update.bat) / [`update.sh`](../update.sh) | Windows / Linux 一键启动与增量升级维护脚本 |

---

## 2. `modules/` 内部复用模块层

详见 [`modules/AGENTS.md`](../modules/AGENTS.md)。按领域归口如下：

### 2.1 对话主链、上下文管线与协议处理

| 模块路径 | 核心职责 |
|---------|---------|
| [`modules/chatCompletionHandler.js`](../modules/chatCompletionHandler.js) | 对话请求全生命周期主控制器（幂等回放缓存、RAG 块刷新、预处理、选模、上游重试、工具回路衔接） |
| [`modules/messageProcessor.js`](../modules/messageProcessor.js) | 多阶段变量替换（`Agent`/`Tar`/`Var`/`Sar`）、静态与 `Inf` 占位符展开、`messagePreprocessor` 调度 |
| [`modules/context/`](../modules/context/) | 结构化上下文管线：`contextPipeline.js`、`contextStructure.js`、`contextLens.js`、`contextTypes.js`、`tavernRoles.js` |
| [`modules/handlers/`](../modules/handlers/) | 上游响应流式处理器 `streamHandler.js`、非流式处理器 `nonStreamHandler.js` 与完成结算 `interactionCompletion.js` |
| [`modules/roleDivider.js`](../modules/roleDivider.js) | `<<<[ROLE_DIVIDE_*]>>>` 多角色消息切分器 |
| [`modules/contextBudget.js`](../modules/contextBudget.js) / [`contextManager.js`](../modules/contextManager.js) | 多模态与文本 Token 预算估算、优先级裁剪守卫 |
| [`modules/finalContextStore.js`](../modules/finalContextStore.js) | 缓存最近发往上游模型的最终请求体，供管理面板调试复盘 |
| [`modules/reasoningContentAdapter.js`](../modules/reasoningContentAdapter.js) | 跨供应商推理链（`reasoning_content` / `<think>`）双向规范化适配 |
| [`modules/geminiContextImages.js`](../modules/geminiContextImages.js) / [`markdownDataImageGuard.js`](../modules/markdownDataImageGuard.js) | Gemini 上下文内联图像提取与 Markdown `data:image/*` 膨胀防护 |
| [`modules/streamUsageOption.js`](../modules/streamUsageOption.js) / [`vcpIntentContext.js`](../modules/vcpIntentContext.js) | 流式 Token 用量统计包装与请求级语义意图上下文传递 |

### 2.2 工具契约、双轨循环、审批与工作流

| 模块路径 | 核心职责 |
|---------|---------|
| [`modules/manifestContractCompiler.js`](../modules/manifestContractCompiler.js) | `plugin-manifest.json` → M0 `{{InfCatalog}}`、M1 路由卡、M2 `{{Inf*}}` 说明书、M3 JSON Schema 同源纯函数编译器 |
| [`modules/dynamicToolRegistry.js`](../modules/dynamicToolRegistry.js) / [`dynamicToolSemantics.js`](../modules/dynamicToolSemantics.js) | 动态工具分类索引、向量相似度匹配与 `{{VCPDynamicTools}}` 按需注入 |
| [`modules/vcpLoop/`](../modules/vcpLoop/) | VCP 文本工具循环：`toolCallParser.js`、`toolMarkerFuzzyMatcher.js`、`toolExecutor.js`、`protocolCorrection.js`、`breakpointCompaction.js`、`breakpointCompactionPrompt.js`、`handoffGate.js`、`projectHome.js` |
| [`modules/nativeToolLoop.js`](../modules/nativeToolLoop.js) / [`nativeToolResultMedia.js`](../modules/nativeToolResultMedia.js) / [`nativeToolDebug.js`](../modules/nativeToolDebug.js) | 原生 Function Calling 工具回路、多模态回执桥接与调试追踪 |
| [`modules/pluginBridgeRegistry.js`](../modules/pluginBridgeRegistry.js) | 外部客户端托管工具桥接 Profile 注册表 |
| [`modules/toolApprovalManager.js`](../modules/toolApprovalManager.js) | Human-in-the-loop 工具审批状态机、超时控制与规则匹配 |
| [`modules/toolResultNormalizer.js`](../modules/toolResultNormalizer.js) / [`toolResultBatch.js`](../modules/toolResultBatch.js) / [`toolResultPrivacyGuard.js`](../modules/toolResultPrivacyGuard.js) | 工具返回结果统一信封化、批处理聚合与敏感路径/凭据脱敏守卫 |
| [`modules/toolCallRecordStore.js`](../modules/toolCallRecordStore.js) / [`toolCallRecordInternalFilter.js`](../modules/toolCallRecordInternalFilter.js) / [`toolLifecycleVcpInfo.js`](../modules/toolLifecycleVcpInfo.js) | 工具调用全量持久化审计仓库与 `VCPInfo` 实时生命周期推送 |
| [`modules/localHumanTool.js`](../modules/localHumanTool.js) / [`humanCatalogBuilder.js`](../modules/humanCatalogBuilder.js) / [`humanToolRequest.js`](../modules/humanToolRequest.js) / [`humanToolToken.js`](../modules/humanToolToken.js) | `PORT + 2` 独立外部工具调用监听器、目录 ETag 构建与请求/令牌校验 |
| [`modules/workflowEngine.js`](../modules/workflowEngine.js) | 服务端有向无环图（DAG）多步工具与回环 LLM 工作流编排引擎 |
| [`modules/agentDelegationBudget.js`](../modules/agentDelegationBudget.js) / [`agentClock.js`](../modules/agentClock.js) / [`asyncResultStore.js`](../modules/asyncResultStore.js) | 多智能体两阶段委托预算、逻辑时钟与异步插件回调结果存储 |

### 2.3 记忆协调、冷知识库、Memory Threads 与 JEV

| 模块路径 | 核心职责 |
|---------|---------|
| [`modules/knowledgeBase/`](../modules/knowledgeBase/) | `KnowledgeBaseManager` 核心子模块群：`databaseCoordinator.js`（单写者协调）、`indexRepository.js`、`ingestionPipeline.js`、`searchService.js`、`fileWatcher.js`、`diaryMetadataCache.js`、`tagConsistencyService.js`、`riverFixCatalog.js`、`memoryProfiler.js`、`lightMemoAdmission.js`、`memoConfig.js`、`textPreprocessor.js`、`vectorCodec.js` |
| [`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js) / [`coldKnowledgeStore.js`](../modules/coldKnowledgeStore.js) / [`coldLegacyReader.js`](../modules/coldLegacyReader.js) / [`coldLegacyArchive.js`](../modules/coldLegacyArchive.js) | Vexus 原生冷知识库运行时管理器及旧版冷库平滑迁移读取器 |
| [`modules/memoryThread.js`](../modules/memoryThread.js) / `memoryThreadBackend.js` / `memoryThreadFrontier.js` / `memoryThreadArchive.js` / `memoryThreadConfig.js` | 跨会话持久记忆线索（Memory Threads）前沿追踪与归档引擎 |
| [`modules/associativeDiscovery.js`](../modules/associativeDiscovery.js) / [`lightMemoInvestigation.js`](../modules/lightMemoInvestigation.js) | 跨日记联想发现引擎与 LightMemo 深度脉络调查辅助模块 |
| [`modules/contextEmbeddingInput.js`](../modules/contextEmbeddingInput.js) / [`embeddingTokenBudget.js`](../modules/embeddingTokenBudget.js) / [`tdbStartupMigration.js`](../modules/tdbStartupMigration.js) | 对话上下文嵌入输入清洗、Token 限额控制与 TDB 启动自动迁移 |
| [`modules/jevClient.js`](../modules/jevClient.js) / `jevScorer.js` / `jevFoldFilter.js` / `jevRiverReranker.js` / `jevRerankBudget.js` / `jevContextPruner.js` / `jevToolReview.js` / `jevToolCallExp.js` / `jevThirdPartyRegistry.js` | JEV 语义评分、折叠过滤、RiverMemo 重排、上下文精简、工具安全初审与第三方提示词注册中心套件 |

### 2.4 模型路由、信任安全、分布式与基础设施

| 模块路径 | 核心职责 |
|---------|---------|
| [`modules/modelProvider/`](../modules/modelProvider/) | 多供应商模型管理：`providerRegistry.js`、`hostRequestBinding.js`、`catalogCoordinator.js`、`catalogRefresh.js`、`catalogSelection.js`、`modelCatalog.js`、`applicationPolicy.js`、`providerTransport.js`、`providerErrors.js` |
| [`modules/semanticModelRouter.js`](../modules/semanticModelRouter.js) / [`multiModalConfigStore.js`](../modules/multiModalConfigStore.js) | 语义模型自动路由器与多模态处理能力热配置仓库 |
| [`modules/agentManager.js`](../modules/agentManager.js) / [`toolboxManager.js`](../modules/toolboxManager.js) / [`tvsManager.js`](../modules/tvsManager.js) / [`sarPromptManager.js`](../modules/sarPromptManager.js) / [`foldProtocol.js`](../modules/foldProtocol.js) | 四大提示词变量注册表与语义折叠协议解析器 |
| [`modules/localTrustVault.js`](../modules/localTrustVault.js) / [`trustRuntime.js`](../modules/trustRuntime.js) / [`protectedToolArgs.js`](../modules/protectedToolArgs.js) / [`sensitiveEnv.js`](../modules/sensitiveEnv.js) / [`pluginCallbackCredential.js`](../modules/pluginCallbackCredential.js) | `VCPSafe` 本地信任保险库读写、启动自举、工具参数防穿透守卫、插件环境变量隔离与回调令牌校验 |
| [`modules/inputAudit.js`](../modules/inputAudit.js) / [`payloadLimits.js`](../modules/payloadLimits.js) / [`safeFilePath.js`](../modules/safeFilePath.js) / [`safeZipExtractor.js`](../modules/safeZipExtractor.js) / [`captchaDecoder.js`](../modules/captchaDecoder.js) | 输入审计、请求体大小门禁、路径越界防护、安全解压与管理员验证码解码 |
| [`modules/vcpLogReplayManager.js`](../modules/vcpLogReplayManager.js) / [`nodeToolScope.js`](../modules/nodeToolScope.js) / [`distributedMusicDiarySync.js`](../modules/distributedMusicDiarySync.js) | `VCPLog` 按设备名离线补发状态机、分布式节点工具作用域守卫与音乐日记同步 |
| [`modules/browserRuntimeManager.js`](../modules/browserRuntimeManager.js) / [`browserNotificationTicket.js`](../modules/browserNotificationTicket.js) | 托管 Chromium 浏览器实例池生命周期管理与通知票据签发 |
| [`modules/SSHManager/`](../modules/SSHManager/) / [`modules/LogMonitor/`](../modules/LogMonitor/) / [`modules/logger.js`](../modules/logger.js) / [`modules/dotenvPatch.js`](../modules/dotenvPatch.js) | 跨插件复用 SSH 连接池、日志异常监控代理、主日志流与环境变量补丁 |

---

## 3. `routes/` Express 路由层

详见 [`routes/AGENTS.md`](../routes/AGENTS.md) 与 [`API_ROUTES.md`](./API_ROUTES.md)。

| 路由文件 / 目录 | 挂载前缀或职责 |
|---------------|--------------|
| [`routes/protocolBridge.js`](../routes/protocolBridge.js) | 多协议入站桥接（OpenAI `/v1/responses`、Anthropic `/v1/messages`、Gemini `/v1beta/models/*`） |
| [`routes/specialModelRouter.js`](../routes/specialModelRouter.js) | 图像生成、向量嵌入等特殊白名单模型的直通转发路由 |
| [`routes/memorySearch.js`](../routes/memorySearch.js) | 外部独立记忆检索接口（`/v1/memory/search`） |
| [`routes/memoryThreads.js`](../routes/memoryThreads.js) | 跨会话记忆线索 CRUD 与前沿检索接口（`/v1/memory/threads*`） |
| [`routes/dailyNotesRoutes.js`](../routes/dailyNotesRoutes.js) | 日记树浏览、读写、全文/正则搜索（配合 `searchWorker.js`）与标签管理 API |
| [`routes/forumApi.js`](../routes/forumApi.js) | VCPForum 多智能体社区论坛管理路由（挂载于 `/api/admin/forum`） |
| [`routes/taskScheduler.js`](../routes/taskScheduler.js) | 持久化定时任务调度器与启动过期补跑引擎 |
| [`routes/adminPanelRoutes.js`](../routes/adminPanelRoutes.js) + [`routes/admin/`](../routes/admin/)（33 个子路由） | 管理面板后端聚合入口，涵盖 `agents`、`agentAssistant`、`aiChat`、`bridgeProfiles`、`cache`、`clawMail`、`config`、`dailyNotes`、`dream`、`dynamicTools`、`emojis`、`finalContext`、`jevRegistry`、`logs`、`multimodalConfig`、`newapiMonitor`、`openHerPersona`、`placeholderExplorer`、`placeholders`、`plugins`、`pluginStore`、`rag`、`sarPrompts`、`schedules`、`semanticRouter`、`server`、`system`、`tarotDivination`、`taskAssistant`、`toolbox`、`toolCallRecords`、`toolListEditor`、`tvs` |

---

## 4. `Plugin/` 插件生态层

详见 [`Plugin/AGENTS.md`](../Plugin/AGENTS.md) 与 [`PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md)。当前仓库包含 **87 个启用态插件**（`plugin-manifest.json`）与 **25 个默认禁用态插件**（`plugin-manifest.json.block`）：

| 插件类型（`pluginType`） | 现役启用数 | 代表性插件目录 |
|------------------------|----------|--------------|
| `synchronous`（同步工具） | 42 | `DailyNote`、`DailyNoteSearcher`、`DailyNoteEditor`、`DailyNoteManager`、`KnowledgeBase`、`SciCalculator`、`UrlFetch`、`TavilySearch`、`ArxivSearcher`、`DeepWikiVCP`、`Bilibili`、`SystemMonitor` |
| `hybridservice`（混合服务+工具） | 26 | `AgentAssistant`、`TaskAssistant`、`AgentDream`、`AgentMessage`、`VCPForum`、`VMP`、`BrowserUse`、`ChromeControl`、`PowerShellExecutor`、`SSHExecutor`、`WorkSpaceManager`、`ClawMail`、`NewApiMonitor`、`OpenHerPersona` |
| `static`（静态环境占位符） | 8 | `EmojiListGenerator`、时间/节气/天气/系统环境类静态占位符插件 |
| `messagePreprocessor`（消息预处理器） | 4 | `RAGDiaryPlugin`、`LightMemo` 等请求前上下文与记忆注入插件 |
| `service`（常驻后台服务） | 4 | `VCPLog`、`ImageFileServer` 等 HTTP/WebSocket 挂载型基础服务 |
| `asynchronous`（长周期异步工具） | 3 | 跨周期媒体合成、深度异步任务类插件（通过 `/plugin-callback/:pluginName/:taskId` 回传） |

---

## 5. `AdminPanel-Vue/` 管理前端与多端适配目录

| 目录 | 定位与职责 |
|-----|----------|
| [`AdminPanel-Vue/`](../AdminPanel-Vue/) | 现役 Vue 3 + Vite + Pinia 管理控制台前端工程，构建产物输出至 `AdminPanel-Vue/dist/` 并由 `adminServer.js`（`PORT + 1`）独立承载（详见 [`ADMINPANEL_DEVELOPMENT.md`](./ADMINPANEL_DEVELOPMENT.md)） |
| [`OpenWebUISub/`](../OpenWebUISub/) / [`SillyTavernSub/`](../SillyTavernSub/) | OpenWebUI 与 SillyTavern 生态对接脚本、通知栏扩展与桥接适配组件（详见 [`FRONTEND_COMPONENTS.md`](./FRONTEND_COMPONENTS.md)） |

---

## 6. `rust-vexus-lite/` 原生向量与双曲几何子项目

详见 [`rust-vexus-lite/AGENTS.md`](../rust-vexus-lite/AGENTS.md) 与 [`RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md)。

| 路径 | 核心职责 |
|-----|---------|
| `rust-vexus-lite/Cargo.toml` / `build.rs` / `index.js` | N-API 原生扩展构建入口与跨平台 `.node` 动态库加载器 |
| `rust-vexus-lite/src/` | 单写者运行时（`runtime.rs`）、SQLite WAL 存储、TDB QuIVer 双槽向量索引、双曲空间与庞加莱球算子、非负锥残差分解、AGS 图几何、动态虫洞传播与原生冷知识库（`cold_knowledge.rs`） |
| `rust-vexus-lite/crates/vcp-tdb-index/` | 独立 TDB 向量索引格式读写与迁移底层 crate |

---

## 7. `scripts/`、`tests/` 与 `docs/` 目录

| 目录 | 核心内容 |
|-----|---------|
| [`scripts/`](../scripts/) | 管理面板自愈构建（`ensure_admin_panel.js`）、信任保险库初始化/迁移（`init-local-trust.js`、`migrate-local-trust.js`）、冷库与 TDB 迁移（`migrate-vexus-cold.js`、`migrate-tdb-formats.js`）、日记批量标签与语义分类（`diary-tag-batch-processor.js`、`diary-semantic-classifier.js`）、记忆检索 Hook（`vcp-memory-recall-hook.js`）、托管浏览器设置与几何算法基准探针 |
| [`tests/`](../tests/) | 针对信任边界、协议桥接、Inf 契约编译、工作流引擎、工具循环、记忆重构等核心链路的 Node `node:test` 回归测试集 |
| [`docs/`](./DOCUMENTATION_INDEX.md) | 46 篇现役源码级说明书、[`docs/施工图/`](./施工图/README.md)（历史设计提案与专项施工图归档）及 [`docs/归档/`](./归档/README.md)（阶段里程碑与旧版变更记录） |
