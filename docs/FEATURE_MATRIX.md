# VCPToolBox 核心功能矩阵

本文档汇总 VCPToolBox 现役核心子系统的功能定位、源码入口、触发机制、关键配置项与配套技术手册，供新功能选型、跨模块联调与问题溯源时快速检索。

---

## 1. 多协议接入、模型路由与渠道管理

| 功能特性 | 核心源码入口 | 触发路径 / 条件 | 关键配置与数据文件 | 深入手册 |
|---------|-------------|---------------|------------------|---------|
| 标准 OpenAI 对话网关与 VCP 透传流 | [`server.js`](../server.js)、[`modules/chatCompletionHandler.js`](../modules/chatCompletionHandler.js) | `POST /v1/chat/completions`（标准输出）或 `POST /v1/chatvcp/completions`（保留 VCP 协议块） | `API_URL`、`API_Key`、`Key`（`VCPSafe` 托管） | [`API_ROUTES.md`](./API_ROUTES.md) |
| 多协议桥接（Responses / Claude / Gemini） | [`routes/protocolBridge.js`](../routes/protocolBridge.js) | `POST /v1/responses`、`POST /v1/messages`、`POST /v1beta/models/:model:generateContent` | 请求头 `Authorization` / `x-api-key` / `x-goog-api-key` | [`API_ROUTES.md`](./API_ROUTES.md) |
| 语义模型自动路由（`VCPModelAuto`） | [`modules/semanticModelRouter.js`](../modules/semanticModelRouter.js)、[`routes/admin/semanticRouter.js`](../routes/admin/semanticRouter.js) | 请求 `model` 命中配置的虚拟路由模型名（默认 `VCPModelAuto`） | [`SemanticModelRouter.json`](../SemanticModelRouter.json) | [`SEMANTIC_MODEL_ROUTER.md`](./SEMANTIC_MODEL_ROUTER.md) |
| 模型别名重定向与思考参数适配 | [`modelRedirectHandler.js`](../modelRedirectHandler.js)、[`modules/reasoningContentAdapter.js`](../modules/reasoningContentAdapter.js) | 请求模型命中重定向映射表或国产/推理模型思考控制规则 | `ModelRedirect.json` | [`CONFIGURATION.md`](./CONFIGURATION.md) |
| VMP 多供应商模型目录与渠道绑定 | [`modules/modelProvider/`](../modules/modelProvider/)、[`Plugin/VMP/`](../Plugin/VMP/) | 上游派发前通过 `hostRequestBinding.js` 与 `providerRegistry.js` 解析目标渠道端点与凭据 | `Plugin/VMP/` 渠道配置与运行态缓存 | [`PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md) |
| 图像与嵌入特殊模型白名单透传 | [`routes/specialModelRouter.js`](../routes/specialModelRouter.js) | `/v1/images/*`、`/v1/embeddings` 等命中特殊模型白名单 | `config.env` 特殊模型路由配置 | [`API_ROUTES.md`](./API_ROUTES.md) |
| 响应幂等回放缓存（`ResponseReplayCache`） | [`modules/chatCompletionHandler.js#L125-L255`](../modules/chatCompletionHandler.js#L125-L255) | 客户端携带重复请求标识重连或网络抖动重放时直接回放缓存帧 | `RESPONSE_REPLAY_CACHE_*` 环境变量 | [`ARCHITECTURE.md`](./ARCHITECTURE.md) |

---

## 2. 上下文编排、变量系统与语义折叠

| 功能特性 | 核心源码入口 | 触发路径 / 条件 | 关键配置与数据文件 | 深入手册 |
|---------|-------------|---------------|------------------|---------|
| 四类自定义变量系统（Agent / Tar / Var / Sar） | [`modules/messageProcessor.js`](../modules/messageProcessor.js)、[`modules/agentManager.js`](../modules/agentManager.js)、[`modules/toolboxManager.js`](../modules/toolboxManager.js)、[`modules/tvsManager.js`](../modules/tvsManager.js)、[`modules/sarPromptManager.js`](../modules/sarPromptManager.js) | 消息文本包含 `{{Agent*}}`、`{{Tar*}}`、`{{Var*}}`、`{{Sar*}}` 占位符 | `Agent/agent_map.json`、[`toolbox_map.json`](../toolbox_map.json)、`TVStxt/*.txt`、`SarPrompt` 配置 | [`ARCHITECTURE.md`](./ARCHITECTURE.md) |
| 单消息多角色切分（`RoleDivider`） | [`modules/roleDivider.js`](../modules/roleDivider.js)、[`modules/context/tavernRoles.js`](../modules/context/tavernRoles.js) | 消息包含 `<<<[ROLE_DIVIDE_*]>>>` 结构化角色切分标记 | 酒馆/多角色前端请求报文 | [`ARCHITECTURE.md`](./ARCHITECTURE.md) |
| 动态工具按需注入与语义折叠 | [`modules/dynamicToolRegistry.js`](../modules/dynamicToolRegistry.js)、[`modules/dynamicToolSemantics.js`](../modules/dynamicToolSemantics.js)、[`modules/foldProtocol.js`](../modules/foldProtocol.js) | 提示词含 `{{VCPDynamicTools}}` 或 `{{Tar*}}` 折叠块时，按对话语义相似度动态展开高相关工具说明 | [`toolbox_map.json`](../toolbox_map.json)、向量嵌入配置 | [`INF_MANIFEST_CONTRACT_SSOT.md`](./INF_MANIFEST_CONTRACT_SSOT.md) |
| JEV 语义工具筛选、折叠精排与上下文裁剪 | [`modules/jevClient.js`](../modules/jevClient.js)、[`modules/jevFoldFilter.js`](../modules/jevFoldFilter.js)、[`modules/jevContextPruner.js`](../modules/jevContextPruner.js)、[`modules/jevToolCallExp.js`](../modules/jevToolCallExp.js)、[`modules/jevThirdPartyRegistry.js`](../modules/jevThirdPartyRegistry.js) | 启用 JEV 服务后，在工具筛选、折叠块过滤、RiverMemo 重排与第三方提示词注册链路生效 | `JEV_*` 配置项、[`routes/admin/jevRegistry.js`](../routes/admin/jevRegistry.js) | [`jev调用文档.md`](./jev调用文档.md)、[`JEV_SEMANTIC_TOOL_CALL_EXPERIMENT.md`](./JEV_SEMANTIC_TOOL_CALL_EXPERIMENT.md)、[`JEV_THIRD_PARTY_PANEL.md`](./JEV_THIRD_PARTY_PANEL.md) |
| 上下文 Token 硬预算守卫与最终报文快照 | [`modules/contextBudget.js`](../modules/contextBudget.js)、[`modules/contextManager.js`](../modules/contextManager.js)、[`modules/finalContextStore.js`](../modules/finalContextStore.js) | 每次上游请求组装完毕后校验预算并按优先级裁剪历史，同时保存最终请求快照 | `ContextMaxToken`、[`routes/admin/finalContext.js`](../routes/admin/finalContext.js) | [`CONFIGURATION.md`](./CONFIGURATION.md) |

---

## 3. 工具契约、双轨循环、审批与外部工作流

| 功能特性 | 核心源码入口 | 触发路径 / 条件 | 关键配置与数据文件 | 深入手册 |
|---------|-------------|---------------|------------------|---------|
| Inf 同源四态契约编译（M0–M3） | [`modules/manifestContractCompiler.js`](../modules/manifestContractCompiler.js)、[`Plugin.js`](../Plugin.js) | 插件加载与热重载时自动从 `plugin-manifest.json` 派生 `{{InfCatalog}}`、`{{Inf*}}` 与 JSON Schema | `Plugin/*/plugin-manifest.json` | [`INF_MANIFEST_CONTRACT_SSOT.md`](./INF_MANIFEST_CONTRACT_SSOT.md) |
| VCP 文本工具循环与协议纠错 | [`modules/vcpLoop/toolCallParser.js`](../modules/vcpLoop/toolCallParser.js)、[`toolExecutor.js`](../modules/vcpLoop/toolExecutor.js)、[`protocolCorrection.js`](../modules/vcpLoop/protocolCorrection.js)、[`modules/handlers/streamHandler.js`](../modules/handlers/streamHandler.js) | 模型输出 `<<<[TOOL_REQUEST]>>>`（含模糊匹配容错与 `archery` 并发执行） | `VCPToolLoop` 相关配置 | [`PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md)、[`TOOL_RESULT_BATCH_PROTOCOL.md`](./TOOL_RESULT_BATCH_PROTOCOL.md) |
| 原生 Function Calling 与托管桥接 | [`modules/nativeToolLoop.js`](../modules/nativeToolLoop.js)、[`modules/pluginBridgeRegistry.js`](../modules/pluginBridgeRegistry.js)、[`routes/admin/bridgeProfiles.js`](../routes/admin/bridgeProfiles.js) | 客户端请求携带 `tools` schema 或命中托管桥接 Profile | Bridge Profiles 配置 | [`NATIVE_FUNCTION_CALLING.md`](./NATIVE_FUNCTION_CALLING.md) |
| 工具循环断点压缩（Breakpoint Compaction） | [`modules/vcpLoop/breakpointCompaction.js`](../modules/vcpLoop/breakpointCompaction.js)、[`handoffGate.js`](../modules/vcpLoop/handoffGate.js) | 多步长程工具循环达到轮次或上下文阈值时生成结构化交接检查点并折叠中间过程 | 断点压缩开关与阈值配置 | [`LOOP_CONTEXT_COMPACTION.md`](./LOOP_CONTEXT_COMPACTION.md) |
| 工具审批门禁、变更预览与 JEV 风险评估 | [`modules/toolApprovalManager.js`](../modules/toolApprovalManager.js)、[`modules/jevToolReview.js`](../modules/jevToolReview.js)、[`Plugin.js`](../Plugin.js) | 工具调用命中审批规则时挂起执行，通过 `VCPLog` 推送审批卡片（含 `reason` 与 diff 预览） | [`toolApprovalConfig.json`](../toolApprovalConfig.json) | [`审核系统开发文档和适配说明.md`](./审核系统开发文档和适配说明.md)、[`TOOL_APPROVAL_REASON_PROTOCOL.md`](./TOOL_APPROVAL_REASON_PROTOCOL.md) |
| 工具回执归一化、隐私脱敏、去重与审计账本 | [`modules/toolResultNormalizer.js`](../modules/toolResultNormalizer.js)、[`modules/toolResultPrivacyGuard.js`](../modules/toolResultPrivacyGuard.js)、[`ResultDeduplicator.js`](../ResultDeduplicator.js)、[`modules/toolCallRecordStore.js`](../modules/toolCallRecordStore.js) | 所有同步/异步/远程工具返回后自动执行信封标准化、凭据擦除、跨轮次重复折叠与落盘记账 | [`routes/admin/toolCallRecords.js`](../routes/admin/toolCallRecords.js) | [`PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md) |
| 多智能体 Flowlock 委托、预算与逻辑时钟 | [`modules/agentDelegationBudget.js`](../modules/agentDelegationBudget.js)、[`modules/agentClock.js`](../modules/agentClock.js)、`Plugin/AgentAssistant/`、`Plugin/TaskAssistant/` | Agent 发起伙伴委托、异步任务流或群聊协同 | `Agent/` 人格配置与两阶段委托预算 | [`AGENT_AND_TASK_SYSTEM_GUIDE.md`](./AGENT_AND_TASK_SYSTEM_GUIDE.md) |
| HumanToolBox V2 独立监听器与 DAG 工作流 | [`modules/localHumanTool.js`](../modules/localHumanTool.js)、[`modules/humanCatalogBuilder.js`](../modules/humanCatalogBuilder.js)、[`modules/workflowEngine.js`](../modules/workflowEngine.js) | 向 `PORT + 2` 请求 `/v1/human/tool`、`/v1/human/tools` 或 `/v1/human/workflow*` | `VCPSafe` 中的 `humanTool` 令牌哈希与动作白名单 | [`API_ROUTES.md`](./API_ROUTES.md)、[`CONFIGURATION.md`](./CONFIGURATION.md) |

---

## 4. 双曲记忆场、Rust Vexus 引擎与原生冷库

| 功能特性 | 核心源码入口 | 触发路径 / 条件 | 关键配置与数据文件 | 深入手册 |
|---------|-------------|---------------|------------------|---------|
| RiverMemo V5/V6.1 双曲浪潮记忆引擎 | [`RiverMemoEngine.js`](../RiverMemoEngine.js)、[`TagMemoEngine.js`](../TagMemoEngine.js)、[`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js) | `RAGDiaryPlugin` / `LightMemo` 预处理检索或直调记忆 API 时，在双曲场与动态虫洞图上传播召回 | [`rag_params.json`](../rag_params.json)、`dailynote/` | [`MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md)、[`RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md)、[`TagMemo_Wave_Algorithm_Deep_Dive.md`](./TagMemo_Wave_Algorithm_Deep_Dive.md) |
| Rust Vexus 原生单写者存储与几何算子 | [`rust-vexus-lite/`](../rust-vexus-lite/)、[`modules/knowledgeBase/databaseCoordinator.js`](../modules/knowledgeBase/databaseCoordinator.js) | Node 层经 N-API 调用 SQLite WAL 事务、TDB QuIVer `_a.vec/_b.vec` 检索、AGS 几何与非负锥分解 | `VectorStore/`（`.sqlite`、`*_a.vec`/`*_b.vec`、`.vcpwc`/`.vcpwf`/`.vcpwi`） | [`RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md) |
| 场投影预算分配与动态虫洞跨文件见证 | [`modules/knowledgeBase/`](../modules/knowledgeBase/)、`rust-vexus-lite/src/` | 多锚点并发召回时统一调度局部场/迁移场预算，并由深层残差激活跨日记弱边虫洞 | [`rag_params.json`](../rag_params.json) | [`MEMO_FIELD_PROJECTION_BUDGET.md`](./MEMO_FIELD_PROJECTION_BUDGET.md)、[`MEMO_DYNAMIC_WORMHOLES.md`](./MEMO_DYNAMIC_WORMHOLES.md) |
| MetaThinking V3 纯张量动态思考簇 | `Plugin/MetaThinking/`、`KnowledgeBaseManager.js` | 启用元思考检索占位符或工具调用时匹配可复用推理拓扑与星池簇向量 | `Plugin/MetaThinking/` 配置与向量簇 | [`META_THINKING_V3.md`](./META_THINKING_V3.md) |
| Vexus 原生冷知识库（百科 / 文献 / 归档） | [`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js)、`rust-vexus-lite/src/cold_knowledge.rs` | `KnowledgeBase` / `LightMemo` 携带冷库检索标签或后台增量摄入冷库语料 | 冷库索引目录与 [`scripts/migrate-vexus-cold.js`](../scripts/migrate-vexus-cold.js) | [`TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md) |
| 独立记忆检索 API 与 Memory Threads | [`routes/memorySearch.js`](../routes/memorySearch.js)、[`routes/memoryThreads.js`](../routes/memoryThreads.js)、[`modules/memoryThread.js`](../modules/memoryThread.js) | 外部 Agent 或 Hook 脚本调用 `POST /v1/memory/search` 或 `/v1/memory/threads*` | [`scripts/vcp-memory-recall-hook.js`](../scripts/vcp-memory-recall-hook.js) | [`MEMORY_SEARCH_HOOK.md`](./MEMORY_SEARCH_HOOK.md) |
| 上下文向量引力场桥接（`ContextBridge`） | [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js)、`Plugin/RAGDiaryPlugin/` | 插件通过公开上下文向量接口读取当前对话引力场中心与残差向量，避免重复调用 Embedding API | `ContextBridge` 共享内存句柄 | [`CONTEXT_BRIDGE.md`](./CONTEXT_BRIDGE.md) |
| 日记实时增量监听与批量标签维护 | [`modules/knowledgeBase/fileWatcher.js`](../modules/knowledgeBase/fileWatcher.js)、[`ingestionPipeline.js`](../modules/knowledgeBase/ingestionPipeline.js)、[`tagConsistencyService.js`](../modules/knowledgeBase/tagConsistencyService.js) | `dailynote/` 文件新增/变更自动增量分块向量化，或通过 CLI/面板执行批量标签补齐 | [`scripts/diary-tag-batch-processor.js`](../scripts/diary-tag-batch-processor.js) | [`VCP记忆管理系统.md`](./VCP记忆管理系统.md)、[`DIARY_TAG_BATCH_PROCESSOR.md`](./DIARY_TAG_BATCH_PROCESSOR.md) |

---

## 5. 分布式网络、安全保险库、管理面板与托管环境

| 功能特性 | 核心源码入口 | 触发路径 / 条件 | 关键配置与数据文件 | 深入手册 |
|---------|-------------|---------------|------------------|---------|
| 分布式节点注册、远程工具执行与文件透明拉取 | [`WebSocketServer.js`](../WebSocketServer.js)、[`FileFetcherServer.js`](../FileFetcherServer.js)、[`modules/nodeToolScope.js`](../modules/nodeToolScope.js) | `VCPDistributedServer` 连入 `/vcp-distributed-server` 上报工具，主服透明转发调用并拉取跨节点 `file://` 资源 | `VCP_Key`（`VCPSafe` 托管） | [`DISTRIBUTED_ARCHITECTURE.md`](./DISTRIBUTED_ARCHITECTURE.md) |
| VCPLog 按设备名离线通知缓存补发 | [`modules/vcpLogReplayManager.js`](../modules/vcpLogReplayManager.js)、[`WebSocketServer.js`](../WebSocketServer.js) | 前端以 `/VCPlog/VCP_Key=...?deviceName=<id>` 重连并保持 3 秒稳定在线后自动补发未达差集 | 内存态 100 条 / 24h 环形缓存（审批项随响应即时撤回） | [`VCPLog 离线通知缓存补发.md`](./VCPLog%20离线通知缓存补发.md) |
| `VCPSafe` 本地信任保险库与路径穿透防护 | [`modules/localTrustVault.js`](../modules/localTrustVault.js)、[`modules/trustRuntime.js`](../modules/trustRuntime.js)、[`modules/protectedToolArgs.js`](../modules/protectedToolArgs.js) | 进程启动自举加载核心密钥，并在所有工具/Shell/文件读写入口拦截对 `VCPSafe` 标记的访问 | `VCPSafe/vcp-local-trust-vault--7f3c9a2e61d84b0f.json`、[`scripts/init-local-trust.js`](../scripts/init-local-trust.js) | [`CONFIGURATION.md`](./CONFIGURATION.md) |
| `AdminPanel-Vue` 双进程控制台与 33 域管理路由 | [`adminServer.js`](../adminServer.js)、[`AdminPanel-Vue/`](../AdminPanel-Vue/)、[`routes/adminPanelRoutes.js`](../routes/adminPanelRoutes.js)、[`routes/admin/`](../routes/admin/) | 访问 `http://<host>:<PORT+1>/AdminPanel/` 或请求 `/api/admin/*`（HTTP Basic Auth 保护） | `AdminUsername`、`AdminPassword`（`VCPSafe` 托管） | [`ADMINPANEL_DEVELOPMENT.md`](./ADMINPANEL_DEVELOPMENT.md)、[`FRONTEND_COMPONENTS.md`](./FRONTEND_COMPONENTS.md)、[`DASHBOARD_CONTRIB_GUIDE.md`](./DASHBOARD_CONTRIB_GUIDE.md) |
| 紧急急停与活跃请求安全中止 | [`server.js#L289-L351`](../server.js#L289-L351)、[`routes/admin/server.js`](../routes/admin/server.js) | 前端或面板调用紧急停止端点，即时中止进行中的上游流与挂起工具链 | 活跃请求注册表 `activeRequests` | [`emergency_stop_frontend_guide.md`](./emergency_stop_frontend_guide.md) |
| 托管浏览器运行时（Managed Browser Runtime） | [`modules/browserRuntimeManager.js`](../modules/browserRuntimeManager.js)、[`scripts/open_managed_browser_setup.js`](../scripts/open_managed_browser_setup.js) | 浏览器自动化类插件申请受管 Chromium 上下文，或人工开启有头登录态配置 | [`人工设置托管浏览器_有头模式.bat`](../人工设置托管浏览器_有头模式.bat)、[`清理托管浏览器残留进程.bat`](../清理托管浏览器残留进程.bat) | [`OPERATIONS.md`](./OPERATIONS.md) |
| 硬件温度与上游渠道额度监控 | [`routes/admin/system.js`](../routes/admin/system.js)、[`routes/admin/newapiMonitor.js`](../routes/admin/newapiMonitor.js) | 管理面板轮询系统状态或 NewAPI 渠道健康度与余额指标 | LibreHardwareMonitor / NewAPI 监控配置 | [`CPU_TEMPERATURE_MONITOR.md`](./CPU_TEMPERATURE_MONITOR.md)、[`NEWAPI_MONITOR_前端接入与配置说明.md`](./NEWAPI_MONITOR_前端接入与配置说明.md) |
