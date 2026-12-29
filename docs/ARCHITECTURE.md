# VCPToolBox 全景系统架构

本文档基于现役源码梳理 VCPToolBox 的双进程三端口运行拓扑、启动与优雅停机状态机、多协议对话编排管线、Inf 同源四态工具契约、RiverMemo V5/V6.1 双曲记忆场及跨节点分布式执行架构。

---

## 1. 宏观定位与双进程三端口拓扑

VCPToolBox 是以 Node.js（CommonJS）为主控编排层、Rust N-API（[`rust-vexus-lite/`](../rust-vexus-lite/)）为双曲几何与向量存储底座、多语言子进程（Node.js / Python / Rust）为插件执行体的 AI 运行时中间层。

生产与本地标准部署通过 [`ecosystem.config.js`](../ecosystem.config.js) 运行两个进程、暴露三个职责解耦的监听端口：

| 进程 / 监听器 | 入口文件 | 默认端口规则 | 核心职责 |
|--------------|---------|-------------|---------|
| 主运行时进程（`vcp-main`） | [`server.js`](../server.js) | `PORT`（典型配置 `6005`，代码回退 `3000`） | 承载多协议对话流（OpenAI / Responses / Anthropic / Gemini）、记忆检索 API、异步回调、WebSocket 分布式节点与 `VCPLog`/`VCPInfo` 通道 |
| 独立管理面进程（`vcp-admin`） | [`adminServer.js`](../adminServer.js) | `PORT + 1`（典型 `6006`） | 独立托管 [`AdminPanel-Vue/dist/`](../AdminPanel-Vue/)（缺失时触发 [`scripts/ensure_admin_panel.js`](../scripts/ensure_admin_panel.js) 后台自愈构建），将管理控制台与主进程高并发 SSE 流彻底隔离 |
| 独立人类/外部工具监听器 | [`modules/localHumanTool.js`](../modules/localHumanTool.js)（由 `server.js` 拉起） | `HUMAN_TOOL_PORT`（默认 `PORT + 2`，典型 `6007`） | 面向外部 Agent、CLI 与工作流客户端提供受 `VCPSafe` 动作级白名单与 SHA-256 令牌保护的 `/v1/human/tool`、`/v1/human/tools` 与 `/v1/human/workflow*` 接口 |

```mermaid
flowchart TB
    subgraph Clients["客户端与外部调用方"]
        VChat["VCPChat / 跨端客户端"]
        ExtSDK["OpenAI / Claude / Gemini 兼容客户端"]
        AdminBrowser["管理员浏览器"]
        HumanCLI["外部 Agent / CLI / 工作流调用方"]
        DistNode["VCPDistributedServer 远程节点"]
    end

    subgraph AdminProc["vcp-admin 独立进程 (PORT + 1)"]
        AdminSrv["adminServer.js + AdminPanel-Vue"]
    end

    subgraph MainProc["vcp-main 主进程 (PORT & PORT + 2)"]
        Trust["trustRuntime.js + VCPSafe 本地信任保险库"]
        Proto["routes/protocolBridge.js 多协议桥接"]
        CCH["modules/chatCompletionHandler.js 对话编排主链"]
        MP["modules/messageProcessor.js 多阶段变量与预处理管线"]
        Loop["modules/vcpLoop/* + nativeToolLoop.js 工具循环"]
        PM["Plugin.js (PluginManager + Inf M0-M3 契约编译器)"]
        KBM["KnowledgeBaseManager.js + RiverMemoEngine.js"]
        Cold["modules/nativeColdKnowledge.js 原生冷库"]
        WSS["WebSocketServer.js + FileFetcherServer.js"]
        HumanSrv["modules/localHumanTool.js + workflowEngine.js (PORT + 2)"]
    end

    subgraph RustEngine["Rust N-API 原生底座"]
        Vexus["rust-vexus-lite (单写者 SQLite WAL + TDB QuIVer + 双曲场)"]
    end

    VChat --> Proto
    ExtSDK --> Proto
    VChat <--> WSS
    DistNode <--> WSS
    AdminBrowser --> AdminSrv
    AdminSrv --> MainProc
    HumanCLI --> HumanSrv

    Trust --> CCH
    Trust --> HumanSrv
    Proto --> CCH
    CCH --> MP
    MP --> KBM
    MP --> Cold
    CCH --> Loop
    Loop --> PM
    HumanSrv --> PM
    PM <--> WSS
    KBM --> Vexus
    Cold --> Vexus
```

---

## 2. 信任根自举与启动生命周期状态机

主进程在 [`server.js`](../server.js) 中维护四态生命周期 `SERVER_LIFECYCLE`（`STARTING` → `RUNNING` → `DRAINING` → `EXITING`）。端口绑定先于重型组件初始化完成，在 `RUNNING` 置位前由生命周期门禁拦截外部业务请求并返回标准排队/未就绪状态。

### 2.1 启动时序（`trust.bootstrapTrust` → `startServer`）

| 阶段 | 源码位置 | 执行动作与架构不变量 |
|-----|---------|-------------------|
| 1. 信任根自举 | [`server.js#L2-L7`](../server.js#L2-L7)、[`modules/trustRuntime.js`](../modules/trustRuntime.js) | 加载 [`modules/localTrustVault.js`](../modules/localTrustVault.js) 管理的 `VCPSafe/vcp-local-trust-vault--7f3c9a2e61d84b0f.json` 与 `config.env`，锁定 6 项核心凭据（`Key`、`VCP_Key`、`AdminUsername`、`AdminPassword`、`CALLBACK_TOKEN`、`HUMAN_TOOL` 令牌哈希与动作白名单），解锁全局连接池 `maxSockets = 10000` 并初始化 [`modules/logger.js`](../modules/logger.js) |
| 2. 主端口绑定与基础目录 | [`server.js#L1607-L1638`](../server.js#L1607-L1638) | `bindMainPort(app, port)` 监听主端口并登记活跃 Socket 集合；加载 `ip_blacklist.json`，确保 `Agent/` 与 `TVStxt/` 目录就绪 |
| 3. 路由与提示词注册中心 | [`server.js#L1640-L1672`](../server.js#L1640-L1672) | 依次初始化 [`modelRedirectHandler.js`](../modelRedirectHandler.js)、[`modules/semanticModelRouter.js`](../modules/semanticModelRouter.js)、[`modules/agentManager.js`](../modules/agentManager.js)、[`modules/tvsManager.js`](../modules/tvsManager.js)、[`modules/toolboxManager.js`](../modules/toolboxManager.js) 与 [`modules/sarPromptManager.js`](../modules/sarPromptManager.js) |
| 4. 热记忆与原生冷库引擎 | [`server.js#L1390-L1400`](../server.js#L1390-L1400) | 启动 [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js)（拉起 `rust-vexus-lite` 单写者 SQLite WAL 协调器、TDB `_a.vec/_b.vec` 热向量库、双曲 `.vcpwc`/`.vcpwf`/`.vcpwi` 场索引与 [`RiverMemoEngine.js`](../RiverMemoEngine.js)），随后初始化 [`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js) 原生冷知识库 |
| 5. 动态工具与六态插件装配 | [`server.js#L1402-L1432`](../server.js#L1402-L1432) | 初始化 [`modules/dynamicToolRegistry.js`](../modules/dynamicToolRegistry.js)；调用 `pluginManager.loadPlugins()` 扫描 [`Plugin/`](../Plugin/) 下全部启用态清单，经 [`modules/manifestContractCompiler.js`](../modules/manifestContractCompiler.js) 编译 M0–M3 `{{Inf*}}` 与 `{{InfCatalog}}` 契约；注入 `webSocketServer` 后初始化 `service` / `hybridservice` 插件并挂载 `/api/admin`（[`routes/adminPanelRoutes.js`](../routes/adminPanelRoutes.js)）与 `/api/admin/forum`（[`routes/forumApi.js`](../routes/forumApi.js)） |
| 6. 跨插件依赖注入与预热 | [`server.js#L1435-L1510`](../server.js#L1435-L1510) | 向 `messagePreprocessor` 与 `service` 模块注入 `{ knowledgeBaseManager, tdbKnowledgeManager, vcpLogFunctions }`；执行 `initializeStaticPlugins()`、`prewarmPythonPlugins()`、表情包列表缓存装载，最后开启 `startPluginWatcher()` 热监听 |
| 7. 独立工具监听器与分布式总线 | [`server.js#L1681-L1720`](../server.js#L1681-L1720) | 预热 `node-fetch` ESM；调用 `startHumanListener()` 在 `PORT + 2` 启动 `localHumanTool` 与共享 [`modules/workflowEngine.js`](../modules/workflowEngine.js)；初始化 [`WebSocketServer.js`](../WebSocketServer.js)、[`FileFetcherServer.js`](../FileFetcherServer.js) 与 [`routes/taskScheduler.js`](../routes/taskScheduler.js)，将状态置为 `RUNNING` 并向 PM2 发送 `ready` 信号 |

### 2.2 十阶段优雅停机（`gracefulShutdown`）

收到 `SIGINT`、`SIGTERM` 或 PM2 `shutdown` 消息后，[`server.js#L1732-L1891`](../server.js#L1732-L1891) 将状态切换为 `DRAINING`，依次关闭 `WorkflowEngine` 与 `humanServer`、排空 WebSocket 升级握手、销毁空闲 Socket、等待活跃对话请求自然排空（最长 30 秒，超时后向流式客户端发送安全中止通知）、关闭定时调度器与各插件服务、落盘关闭 `KnowledgeBaseManager` 底层 SQLite WAL 与索引句柄，最终刷写主日志流退出。

---

## 3. 多协议接入与对话编排主链

外部请求既可直达 `/v1/chat/completions`（标准网关路径）与 `/v1/chatvcp/completions`（透传 VCP 调试帧路径），也可通过 [`routes/protocolBridge.js`](../routes/protocolBridge.js) 以 OpenAI `/v1/responses`、Anthropic `/v1/messages` 或 Gemini `/v1beta/models/:model:generateContent`（含 `:streamGenerateContent`）协议接入。特殊媒体与向量模型白名单请求则由 [`routes/specialModelRouter.js`](../routes/specialModelRouter.js) 优先分流。

进入 [`modules/chatCompletionHandler.js`](../modules/chatCompletionHandler.js) 后，单次对话生命周期按以下确定性阶段推进：

```mermaid
sequenceDiagram
    participant Client as 客户端 / 协议桥
    participant CCH as ChatCompletionHandler
    participant MP as MessageProcessor
    participant KBM as KnowledgeBaseManager / RiverMemo
    participant Router as ModelRedirect / SemanticRouter / VMP
    participant Upstream as 上游 LLM 服务
    participant Loop as vcpLoop / nativeToolLoop
    participant PM as PluginManager

    Client->>CCH: 请求报文 (messages, model, tools)
    CCH->>CCH: 登记 activeRequests + ReplayCache 幂等检查 + RAG 块增量刷新
    CCH->>MP: processMessages (Agent/Tar/Var/Sar 展开 + 静态/Inf 占位符替换)
    MP->>KBM: messagePreprocessors (RAGDiaryPlugin / LightMemo 双曲浪潮检索注入)
    MP-->>CCH: 返回结构化上下文 + JEV/Fold 动态工具折叠结果
    CCH->>Router: 语义模型路由 + 模型别名重定向 + VMP 渠道绑定 + Token 预算守卫
    CCH->>Upstream: fetchUpstreamWithUsage (指数退避 + 备选模型容灾)
    Upstream-->>Loop: 流式 SSE / 非流式响应
    alt 命中 VCP 文本工具块或原生 Function Calling
        Loop->>PM: processToolCall (参数隐私守卫 + 审批门禁 + 本地/分布式执行)
        PM-->>Loop: 归一化回执信封 (toolResultNormalizer + ResultDeduplicator)
        Loop->>CCH: 注入工具回执 (可选触发 breakpointCompaction 断点压缩) 并续接下一轮
    else 最终回答完成
        Loop-->>Client: 协议反投影输出 + VCPInfo 生命周期广播 + 审计归档
    end
```

### 3.1 上下文与多阶段变量管线

[`modules/messageProcessor.js`](../modules/messageProcessor.js) 协同 [`modules/context/`](../modules/context/)（`contextPipeline.js`、`contextStructure.js`、`contextLens.js`、`tavernRoles.js`）与 [`modules/roleDivider.js`](../modules/roleDivider.js) 执行结构化上下文编排：

1. **四类自定义变量展开**：递归解析 `{{Agent*}}`（[`modules/agentManager.js`](../modules/agentManager.js)）、`{{Tar*}}`（[`modules/toolboxManager.js`](../modules/toolboxManager.js) 支持 `foldProtocol` 语义折叠）、`{{Var*}}`（[`modules/tvsManager.js`](../modules/tvsManager.js) 读取 `TVStxt/*.txt`）与 `{{Sar*}}`（[`modules/sarPromptManager.js`](../modules/sarPromptManager.js) 按目标模型匹配注入）。
2. **契约与静态占位符注入**：展开静态插件 `{{VCP*}}` 占位符、动态工具表 `{{VCPDynamicTools}}` 以及同源工具契约 `{{Inf*}}` / `{{InfCatalog}}`。若系统提示词携带 `[[VCPToolUse=Forbidden]]`（例如工作流内部回环调用），`consumeVcpToolUseForbiddenPlaceholder` 在保留变量与记忆展开的同时显式关闭本轮工具循环，杜绝递归死锁。
3. **消息预处理器链**：按 [`preprocessor_order.json`](../preprocessor_order.json) 顺序调用 `RAGDiaryPlugin`、`LightMemo` 等预处理器完成日记浪潮召回、动态虫洞跨文件见证与多模态媒体转译，再由 [`modules/contextBudget.js`](../modules/contextBudget.js) 与 [`modules/contextManager.js`](../modules/contextManager.js) 执行硬预算裁剪，并将最终发往上游的报文快照写入 [`modules/finalContextStore.js`](../modules/finalContextStore.js) 供面板观测复现。

### 3.2 选模路由与 VMP 多渠道绑定

请求发往上游前依次经过三层路由解耦：
- **语义模型路由**（[`modules/semanticModelRouter.js`](../modules/semanticModelRouter.js)）：当请求虚拟模型名（如 `VCPModelAuto`）时，依据当前任务意图向量或轻量判别器自动匹配预设模型池与备选回退链，并联动刷新对应 `{{Sar*}}` 模型提示词。
- **别名重定向**（[`modelRedirectHandler.js`](../modelRedirectHandler.js)）：依据 `ModelRedirect.json` 映射模型别名与思考强度控制参数。
- **多渠道模型供应层**（[`modules/modelProvider/`](../modules/modelProvider/) + [`Plugin/VMP/`](../Plugin/VMP/)）：`hostRequestBinding.js` 与 `providerRegistry.js` 统一管理多供应商端点、密钥轮转、目录探测缓存与错误分类，配合 `fetchWithRetry` 实现跨候选模型的自动故障转移。

### 3.3 双轨工具循环与断点压缩

VCPToolBox 同时支持两套同源对齐的工具执行回路：
- **VCP 文本工具协议回路**（[`modules/vcpLoop/`](../modules/vcpLoop/) + [`modules/handlers/streamHandler.js`](../modules/handlers/streamHandler.js) / [`nonStreamHandler.js`](../modules/handlers/nonStreamHandler.js)）：通过 `toolCallParser.js` 与 `toolMarkerFuzzyMatcher.js` 流式识别 `<<<[TOOL_REQUEST]>>>`（中文分隔符 `「始」「末」`），支持 `archery` 异步并发派发与 `protocolCorrection.js` 格式自愈；长程多步任务可启用 `breakpointCompaction.js` 进行断点状态压缩与跨回复接续（详见 [`LOOP_CONTEXT_COMPACTION.md`](./LOOP_CONTEXT_COMPACTION.md)）。
- **原生 Function Calling 回路**（[`modules/nativeToolLoop.js`](../modules/nativeToolLoop.js)）：对携带标准 `tools` 数组的请求或经 [`modules/pluginBridgeRegistry.js`](../modules/pluginBridgeRegistry.js) 托管的桥接配置，直接将 manifest 编译出的 JSON Schema 下发给上游模型，拦截 `tool_calls` 后复用同一 `PluginManager.processToolCall` 执行内核（详见 [`NATIVE_FUNCTION_CALLING.md`](./NATIVE_FUNCTION_CALLING.md)）。

---

## 4. 插件运行时、Inf 四态契约与安全边界

[`Plugin.js`](../Plugin.js)（`PluginManager`）以每个插件目录下的 `plugin-manifest.json`（禁用态为 `.json.block`）为唯一契约真源，统一编排六类插件（`synchronous`、`asynchronous`、`static`、`messagePreprocessor`、`service`、`hybridservice`）。

1. **Inf 同源四态契约编译**：[`modules/manifestContractCompiler.js`](../modules/manifestContractCompiler.js) 从同一份 manifest 纯函数派生四种视图——**M0** 目录摘要（`{{InfCatalog}}`）、**M1** 紧凑路由卡片、**M2** 完整说明书（`{{Inf<PluginName>}}`）与 **M3** 原生 Function Calling / HumanToolBox JSON Schema（详见 [`INF_MANIFEST_CONTRACT_SSOT.md`](./INF_MANIFEST_CONTRACT_SSOT.md)）。
2. **执行前文件透明拉取与隐私守卫**：工具真正执行前，`PluginManager` 先通过 [`modules/protectedToolArgs.js`](../modules/protectedToolArgs.js) 校验参数未触碰 `VCPSafe` 信任保险库路径，再调用 [`FileFetcherServer.js`](../FileFetcherServer.js) 将 `file://`、跨节点附件及本地媒体引用透明拉取解析为执行节点可直接消费的本地路径或内存缓冲。
3. **人工与 JEV 协同审批门禁**：命中 [`modules/toolApprovalManager.js`](../modules/toolApprovalManager.js) 规则的调用会生成结构化变更预览与 `reason` 说明，可选经 [`modules/jevToolReview.js`](../modules/jevToolReview.js) 进行风险语义评估，并通过 `VCPLog` WebSocket 通道广播至在线前端（离线期间由 [`modules/vcpLogReplayManager.js`](../modules/vcpLogReplayManager.js) 按 `deviceName` 缓存差集、响应后即时撤回）。
4. **回执归一化、脱敏与去重**：插件原始输出经 [`modules/toolResultNormalizer.js`](../modules/toolResultNormalizer.js) 封装为统一信封，由 [`modules/toolResultPrivacyGuard.js`](../modules/toolResultPrivacyGuard.js) 剥离敏感凭据，由 [`ResultDeduplicator.js`](../ResultDeduplicator.js) 消除多轮重复长输出，并持久化至 [`modules/toolCallRecordStore.js`](../modules/toolCallRecordStore.js) 供管理面板审计。

---

## 5. 双曲记忆场与原生冷知识库架构

记忆子系统由 Node 协调层（[`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js)、[`modules/knowledgeBase/`](../modules/knowledgeBase/)、[`RiverMemoEngine.js`](../RiverMemoEngine.js)、[`TagMemoEngine.js`](../TagMemoEngine.js)）与 Rust 原生计算层（[`rust-vexus-lite/`](../rust-vexus-lite/)）紧耦合组成：

- **单写者混合存储底座**：[`modules/knowledgeBase/databaseCoordinator.js`](../modules/knowledgeBase/databaseCoordinator.js) 与 Rust `runtime.rs` 维护单写者队列与 SQLite WAL 元数据账本；向量分片落地为 TDB QuIVer 双槽文件（`_a.vec` / `_b.vec`），双曲图与残差场落地为 `.vcpwc` / `.vcpwf` / `.vcpwi` 二进制索引。
- **RiverMemo V5/V6.1 双曲浪潮召回**：融合局部场与迁移场共享投影预算（[`MEMO_FIELD_PROJECTION_BUDGET.md`](./MEMO_FIELD_PROJECTION_BUDGET.md)）、非负锥残差分解、动态虫洞跨文件弱边激活（[`MEMO_DYNAMIC_WORMHOLES.md`](./MEMO_DYNAMIC_WORMHOLES.md)）与双曲几何距离评分，并可接入 [`modules/jevRiverReranker.js`](../modules/jevRiverReranker.js) 二次精排。
- **多尺度记忆接口**：除对话内 `RAGDiaryPlugin` / `LightMemo` 自动注入外，系统通过 [`routes/memorySearch.js`](../routes/memorySearch.js)（`/v1/memory/search`）与 [`routes/memoryThreads.js`](../routes/memoryThreads.js)（[`modules/memoryThread*.js`](../modules/memoryThread.js) 持久线索）对外暴露独立网络记忆服务，并通过 [`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js)（`rust-vexus-lite/src/cold_knowledge.rs`）承载大规模百科、论文与归档冷库检索（详见 [`MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md) 与 [`TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md)）。

---

## 6. 分布式节点与外部工作流总线

- **WebSocket 四通道复用**：[`WebSocketServer.js`](../WebSocketServer.js) 在同一主端口上按路径前缀承载四类长连接——分布式计算节点（`/vcp-distributed-server`）、离线可补发通知与审批通道（`/VCPlog`）、实时工具状态流（`/VCPinfo`）以及管理面板监控通道（`/vcp-admin-panel`）。远程节点上线后自动向 `PluginManager` 注册节点工具（支持 [`modules/nodeToolScope.js`](../modules/nodeToolScope.js) 作用域隔离），断线后自动卸载降级（详见 [`DISTRIBUTED_ARCHITECTURE.md`](./DISTRIBUTED_ARCHITECTURE.md)）。
- **HumanToolBox V2 与 DAG 工作流引擎**：[`modules/localHumanTool.js`](../modules/localHumanTool.js) 在 `PORT + 2` 暴露独立调用面，内置 [`modules/workflowEngine.js`](../modules/workflowEngine.js)，支持在服务端编排多步工具与回环 LLM 节点的有向无环图工作流、SSE 进度订阅与运行记录追溯，所有步骤均强制通过 `VCPSafe` 的动作级白名单守卫。

---

## 7. 深入阅读导航

- **全局文件职责总账**：[`FILE_INVENTORY.md`](./FILE_INVENTORY.md)
- **核心功能入口与配置矩阵**：[`FEATURE_MATRIX.md`](./FEATURE_MATRIX.md)
- **HTTP 端点与双进程管理路由**：[`API_ROUTES.md`](./API_ROUTES.md)、[`ADMINPANEL_DEVELOPMENT.md`](./ADMINPANEL_DEVELOPMENT.md)
- **插件协议与 Inf 同源契约**：[`PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md)、[`INF_MANIFEST_CONTRACT_SSOT.md`](./INF_MANIFEST_CONTRACT_SSOT.md)
- **记忆引擎与 Rust 向量内核**：[`MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md)、[`RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md)、[`TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md)
- **配置保险库与生产运维**：[`CONFIGURATION.md`](./CONFIGURATION.md)、[`OPERATIONS.md`](./OPERATIONS.md)
