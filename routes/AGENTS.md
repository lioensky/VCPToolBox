# routes 目录知识库

## 概览

`routes/` 是 VCPToolBox 的 Express HTTP API 路由层，承载多协议 AI 对话桥接、特殊模型透传、受限只读记忆检索、V 脉络异步调查、VCP 论坛以及模块化管理面板 API（`routes/admin/*.js` 共 33 个业务域模块）。

在运行时拓扑上，HTTP 接口按安全信任域分布在**三端口边界**上：
1. **`PORT`（主进程 `server.js`）**：挂载 `/v1/*`（含 `protocolBridge.js`、`specialModelRouter.js`、`memorySearch.js`）、`/plugin-callback/*`、`/AdminPanel`（302 重定向至 `PORT + 1`）以及全量 `/admin_api/*`（`adminPanelRoutes.js` + `forumApi.js` + `memoryThreads.js` + 插件四参数 `registerRoutes`）。
2. **`ADMIN_PORT = PORT + 1`（独立管理面板进程 `adminServer.js`）**：托管 `AdminPanel-Vue/dist` 前端 SPA，本地直挂载 15 个无状态/文件 I/O 类 `routes/admin/*.js` 模块，并将依赖主进程运行态的 `/admin_api/*` 请求透明反向代理至 `127.0.0.1:PORT`。
3. **`HUMAN_TOOL_PORT = PORT + 2`（本地人类信任监听器 `modules/localHumanTool.js`）**：独立于 `routes/` 之外挂载 `/v1/human/*`（工具契约目录、直调、调用账本与 DAG 工作流 SSE 网关），使用本地信任库专属 `humanTool.token` 与协议动作白名单。

## 顶层模块映射 (`routes/*.js`)

| 文件 | 类型 | 挂载位置与前缀 | 职责说明 |
|------|------|----------------|----------|
| `adminPanelRoutes.js` | Router 工厂 | `/admin_api` | 管理面板 API 总装配器，构建统一 `options` 依赖容器并扁平挂载 `routes/admin/` 下全部 33 个域模块 |
| `dailyNotesRoutes.js` | Router 工厂 | `/admin_api/dailynotes`、`/admin_api/knowledge` | 通用文档树浏览、全文并行检索、笔记读写/移动/批量删除与关联发现路由（支持注入 `runExternalFileMutation` 与主进程 SQLite/Rust 索引协调） |
| `forumApi.js` | Express Router | `/admin_api/forum` | VCP 论坛帖子与楼层 CRUD API，配备严格参数边界校验与文件级异步并发写锁 |
| `memorySearch.js` | 挂载函数 (`mountMemorySearch`) | `POST /v1/memory/search` | 基于 `MEMORY_READ_GRANTS`（SHA-256 令牌哈希 → 授权日记本集合）的外部只读记忆检索端点，与主服务 `Key` 严格隔离 |
| `memoryThreads.js` | 挂载函数 (`mountMemoryThreads`) | `/admin_api/memory/threads` | V 脉络（Memory Threads）异步多跳记忆调查任务管理（创建、列表、详情、取消与 `:id/events` SSE 进度流，按管理员身份哈希隔离归档） |
| `protocolBridge.js` | Express Router | `POST /v1/responses`、`POST /v1/messages`、`POST /v1beta/models/:model:*` | 多协议入站桥接器，将 OpenAI Responses（含短窗重复重试抑制）、Anthropic Messages、Google Gemini 请求与流式响应双向转换为内部 `/v1/chat/completions` 管线 |
| `specialModelRouter.js` | Express Router | `POST /v1/chat/completions`、`POST /v1/embeddings` | 白名单特殊模型（`WhitelistImageModel`、`WhitelistEmbeddingModel`）高速透传路由，绕过常规 VCP 提示词与工具循环 |
| `searchWorker.js` | Worker Thread | 内部工作线程 | 由 `dailyNotesRoutes.js` 派生的并行文件全文搜索工作线程（非 HTTP Router） |
| `taskScheduler.js` | 调度编排模块 | 内部核心服务 | 定时任务（`VCPTimedContacts`）持久化加载、`node-schedule` 触发与生命周期管理（非 HTTP Router） |

## 管理面板子路由全景 (`routes/admin/*.js` · 33 个域模块)

所有子模块统一导出 `function(options) -> express.Router`，由 `routes/adminPanelRoutes.js` 挂载于 `/admin_api` 下（辅助库位于 `routes/admin/lib/dashboardCards.js`）：

| 领域分类 | 模块文件 (`routes/admin/`) | 路由前缀 (`/admin_api/...`) | `adminServer.js` 处理策略 |
|----------|----------------------------|-----------------------------|---------------------------|
| **系统、认证与日志** | `server.js` | `/verify-login`、`/logout`、`/check-auth`、`/server/restart` | 本地挂载（`/server/restart` 显式代理至主进程） |
| | `system.js` | `/system-monitor/*`、`/user-auth-code`、`/weather`、`/dailyhot`、`/notifications/connection` | 本地挂载（`/system-monitor/memory/profile` 显式代理至主进程） |
| | `logs.js` | `/server-log`、`/server-log/clear` | 本地挂载 |
| | `config.js` | `/config/main*`、`/tool-approval-config`、`/jev-tool-review-config` | 本地挂载（配 `/config/main/reload-notify` 通知主进程） |
| | `newapiMonitor.js` | `/newapi-monitor/summary`、`/trend`、`/models` | 本地挂载 |
| **模型路由与上下文治理** | `semanticRouter.js` | `/semantic-router/config`、`/upstream-models`、`/preview` | 本地挂载（`/semantic-router/preview` 显式代理至主进程） |
| | `finalContext.js` | `/final-context*`、`/onering-config`、`/onering-memos/*`、`/bridge-config` | 代理至主进程 |
| | `bridgeProfiles.js` | `/bridge-profiles*` | 代理至主进程 |
| | `multimodalConfig.js` | `/multimodal-config` | 代理至主进程 |
| | `aiChat.js` | `/ai/chat`、`/ai/chatvcp`、`/ai/models` | 本地挂载（内部转发主进程 `/v1/chat*`，免前端暴露 `Key`） |
| **知识库、记忆与缓存** | `dailyNotes.js` | `/dailynotes/riverfix/*`、`/dailynotes/*`、`/knowledge/*` | 代理至主进程（写操作经唯一 `KnowledgeBaseManager` 协调） |
| | `rag.js` | `/rag-params`、`/rag-param-themes*`、`/semantic-groups`、`/thinking-chains`、`/available-clusters`、`/vectordb-status`、`/rag-tag-consistency/*`、`/rag-active-full-training*` | 本地挂载文件参数（运行态训练/一致性/状态代理至主进程） |
| | `dream.js` | `/dream-logs*` | 代理至主进程 |
| | `cache.js` | `/multimodal-cache*`、`/image-cache` | 本地挂载 |
| | `emojis.js` | `/emojis/*` | 本地挂载 |
| **Agent、提示词与伙伴生态** | `agents.js` | `/agents*` | 本地挂载 |
| | `tvs.js` | `/tvsvars*` | 本地挂载 |
| | `sarPrompts.js` | `/sarprompts` | 代理至主进程 |
| | `toolbox.js` | `/toolbox/*` | 本地挂载 |
| | `placeholders.js` | `/placeholders`、`/placeholders/detail` | 代理至主进程（读取活跃插件实时占位符快照） |
| | `placeholderExplorer.js` | `/placeholder-explorer/*` | 本地挂载 |
| | `agentAssistant.js` | `/agent-assistant/config`、`/delegations*`、`/scores` | 代理至主进程 |
| | `taskAssistant.js` | `/task-assistant/*` | 代理至主进程 |
| | `openHerPersona.js` | `/openher-persona/*` | 代理至主进程 |
| | `clawMail.js` | `/claw-mail/*` | 代理至主进程 |
| | `tarotDivination.js` | `/tarot-divination/*` | 代理至主进程 |
| **插件、工具桥与调度审计** | `plugins.js` | `/plugins*`、`/preprocessors/order` | 代理至主进程 |
| | `pluginStore.js` | `/plugin-store/*` | 代理至主进程 |
| | `dynamicTools.js` | `/dynamic-tools/*` | 代理至主进程 |
| | `toolListEditor.js` | `/tool-list-editor/*` | 代理至主进程 |
| | `toolCallRecords.js` | `/tool-call-records*` | 代理至主进程 |
| | `jevRegistry.js` | `/jev/registry*` | 代理至主进程 |
| | `schedules.js` | `/schedules*` | 本地挂载 |

## 开发约定与安全边界

- **挂载层统一鉴权**：安全域由挂载点决定（`server.js` 的 `/admin_api` `adminAuth('api')`、Bearer `<Key>` 鉴权链、`MEMORY_READ_GRANTS` 作用域校验、`adminServer.js` 的 `adminAuth`）；管理员凭据由 `modules/trustRuntime.js` 的 `checkAdmin()` 对照本地信任库 `VCPSafe` 校验。
- **文件路径强制守卫**：所有接受客户端文件名或相对路径的接口必须调用 `modules/safeFilePath.js`（`safeFilePath` / `resolveSafePath` / `assertSafePath`）或 `dailyNotesRoutes.js` 的 `isPathSafe` + `isSymlink` 校验，阻断路径穿越、Windows 保留设备名与符号链接/目录联接点越界。
- **双进程状态单一真源**：凡涉及 `KnowledgeBaseManager`、`tdbKnowledgeManager`、`pluginManager` 活跃实例或热重载状态的写接口，统一交由主进程 `server.js` 处理（不加入 `adminServer.js` 的 `localModules`），确保磁盘写入与内存/SQLite/Rust 索引处于同一协调时序。
- **明确状态码与错误信封**：各处理器保持显式 `try/catch`，区分 `400`（参数/路径非法）、`401/403`（凭据或作用域拒绝）、`404`（资源不存在）、`409`（版本/哈希冲突）、`429`（限流封禁）、`502/503/504`（运行态未就绪或跨进程代理超时）与 `500`（内部异常）。