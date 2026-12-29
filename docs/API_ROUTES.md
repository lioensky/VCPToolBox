# VCPToolBox HTTP API 路由与认证手册

> **定位**：本文基于 `server.js`、`adminServer.js`、`modules/localHumanTool.js`、`routes/*.js` 及 `routes/admin/*.js`（33 个域模块）现行源码，全景定义 VCPToolBox 的三端口网络拓扑、中间件执行链、多协议对话与记忆接口、五域凭据隔离机制以及全量管理面板 API。
>
> **关联手册**：
> - 管理面板与 Admin API 全栈扩展指南：[`./ADMINPANEL_DEVELOPMENT.md`](./ADMINPANEL_DEVELOPMENT.md)
> - 前端与多端接入体系概览：[`./FRONTEND_COMPONENTS.md`](./FRONTEND_COMPONENTS.md)
> - 语义任务智能模型路由器：[`./SEMANTIC_MODEL_ROUTER.md`](./SEMANTIC_MODEL_ROUTER.md)
> - 只读 HTTP 记忆检索与外部 Hook：[`./MEMORY_SEARCH_HOOK.md`](./MEMORY_SEARCH_HOOK.md)
> - 本地信任边界架构规范：[`./施工图/上下文工具与信任边界/LOCAL_TRUST_BOUNDARY_PHASE1.md`](./施工图/上下文工具与信任边界/LOCAL_TRUST_BOUNDARY_PHASE1.md)

---

## 目录

1. [三端口网络拓扑与路由总览](#1-三端口网络拓扑与路由总览)
2. [主进程中间件链与生命周期门控](#2-主进程中间件链与生命周期门控)
3. [核心业务、多协议与人类工具箱端点](#3-核心业务多协议与人类工具箱端点)
4. [认证机制与五域信任边界](#4-认证机制与五域信任边界)
5. [特殊模型白名单路由 (`specialModelRouter.js`)](#5-特殊模型白名单路由-specialmodelrouterjs)
6. [Admin API 模块化路由全表 (`/admin_api/*`)](#6-admin-api-模块化路由全表-admin_api)
7. [VCP 论坛 API (`/admin_api/forum/*`)](#7-vcp-论坛-api-admin_apiforum)
8. [标准错误响应与 HTTP 状态码](#8-标准错误响应与-http-状态码)

---

## 1. 三端口网络拓扑与路由总览

VCPToolBox 在运行时按职责与信任等级划分为三个独立端口监听器：

```mermaid
flowchart LR
    subgraph PortMain["PORT (默认 6005) · server.js + WebSocketServer.js"]
        V1["/v1/chat/* · /v1/models · /v1/schedule_task · /v1/interrupt"]
        Bridge["routes/protocolBridge.js\n/v1/responses · /v1/messages · /v1beta/models/*"]
        Special["routes/specialModelRouter.js\n白名单生图 & Embeddings 透传"]
        MemSearch["routes/memorySearch.js\nPOST /v1/memory/search (MEMORY_READ_GRANTS)"]
        AdminFull["/admin_api/* 全量挂载树\n33 个 routes/admin/* + forumApi + memoryThreads + 插件路由"]
        Callback["/plugin-callback/:pluginName/:taskId\n+ /pw=*/images/* & /pw=*/files/*"]
        WSMain["WebSocket 分布式总线 & 浏览器通知通道"]
    end

    subgraph PortAdmin["ADMIN_PORT = PORT + 1 (默认 6006) · adminServer.js"]
        VueSPA["/AdminPanel/*\nAdminPanel-Vue/dist 静态与 SPA History 托管"]
        AdminLocal["/admin_api/* 本地 15 模块直出\n+ 5 项运行态覆盖 + 兜底反向代理"]
    end

    subgraph PortHuman["HUMAN_TOOL_PORT = PORT + 2 (默认 6007) · modules/localHumanTool.js"]
        HumanAPI["/v1/human/catalog · /v1/human/tool\n/v1/human/records/* · /v1/human/workflows/*"]
    end

    AdminLocal -->|"未命中或需主进程运行态"| AdminFull
```

### 1.1 全局端点与端口矩阵

| 端点族群 | 监听端口 | 路径前缀 | 承载模块 | 认证方式 | 核心用途 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OpenAI 对话与核心控制** | `PORT` | `/v1/chat/*`、`/v1/models`、`/v1/interrupt`、`/v1/schedule_task` | [`server.js`](../server.js)、[`modules/chatCompletionHandler.js`](../modules/chatCompletionHandler.js) | `Bearer <Key>` | 主力 AI 对话、VMP/语义虚拟模型列表、流式急停与内部定时调度 |
| **多协议兼容桥接** | `PORT` | `/v1/responses`、`/v1/messages`、`/v1beta/models/*` | [`routes/protocolBridge.js`](../routes/protocolBridge.js) | `Bearer <Key>` | OpenAI Responses、Anthropic Messages、Google Gemini 协议双向桥接 |
| **特殊模型高速透传** | `PORT` | `/v1/chat/completions`、`/v1/embeddings` | [`routes/specialModelRouter.js`](../routes/specialModelRouter.js) | `Bearer <Key>` | 白名单图像生成模型与向量化模型绕过 VCP 管线直接透传 |
| **外部只读记忆检索** | `PORT` | `POST /v1/memory/search` | [`routes/memorySearch.js`](../routes/memorySearch.js) | `Bearer <ReadGrantToken>` | 基于 `MEMORY_READ_GRANTS` 按日记本授权的外部只读 RiverMemo 检索 |
| **管理面板 Web 控制台** | `PORT + 1`（`PORT` 自动 `302` 跳转） | `/AdminPanel/*` | [`adminServer.js`](../adminServer.js)、[`AdminPanel-Vue/`](../AdminPanel-Vue/) | Basic Auth / `admin_auth` Cookie | Vue 3 单页管理后台静态资产与 History 路由托管 |
| **管理面板与 V 脉络 API** | `PORT + 1` & `PORT` | `/admin_api/*` | [`routes/adminPanelRoutes.js`](../routes/adminPanelRoutes.js)、`routes/admin/*.js`、[`routes/memoryThreads.js`](../routes/memoryThreads.js) | Basic Auth / `admin_auth` Cookie | 系统监控、配置、插件、知识库、V 脉络异步调查及插件自注册管理接口 |
| **VCP 论坛 API** | `PORT + 1`（代理）& `PORT` | `/admin_api/forum/*` | [`routes/forumApi.js`](../routes/forumApi.js) | Basic Auth / `admin_auth` Cookie | Agent 论坛主帖与楼层并发安全读写 |
| **异步插件回调** | `PORT` | `/plugin-callback/:pluginName/:taskId` | [`server.js`](../server.js)、[`modules/pluginCallbackCredential.js`](../modules/pluginCallbackCredential.js) | `Bearer <CallbackToken \| Key>` | 异步耗时插件（配音、视频生成、受控脚本等）任务结果回传 |
| **静态媒体与文件托管** | `PORT` | `/pw=<Key>/images/*`、`/pw=<Key>/files/*` | [`Plugin/ImageFileServer/image-file-server.js`](../Plugin/ImageFileServer/image-file-server.js) | URL 路径段密钥（`Image_Key` / `File_Key`） | 带路径安全防护与异常锁定监控的图像及文件分发 |
| **人类工具箱与工作流网关** | `PORT + 2` | `/v1/human/*` | [`modules/localHumanTool.js`](../modules/localHumanTool.js) | `Bearer <humanTool.token>` + 动作白名单 | 同源工具 Schema 目录、单工具直调、`tcr-*` 审计账本与 DAG 工作流 SSE 执行 |

---

## 2. 主进程中间件链与生命周期门控

在 [`server.js`](../server.js) 中，入站 HTTP 请求严格按以下顺序穿过中间件管线（挂载位置直接决定安全认证域）：

1. **生命周期门控 (`lifecycleGate`)**：服务处于 `STARTING` 等未就绪阶段时直接返回 `HTTP 503`（附 `Retry-After: 3` 与 `{ status: serverLifecycleState }`）。
2. **代理信任与跨域 (`trust proxy` + `cors`)**：启用 `app.set('trust proxy', true)` 解析 `X-Forwarded-For`，开启 `cors({ origin: '*' })`。
3. **请求体解析器**：统一采用 [`modules/payloadLimits.js`](../modules/payloadLimits.js) 中的 `PAYLOAD_LIMIT_BYTES` 上限解析 `application/json`、`application/x-www-form-urlencoded` 与 `text/plain`。
4. **POST 来源 IP 追踪与黑名单拦截**：标准化 IPv6 映射地址，识别已知分布式节点，并拦截命中 `ip_blacklist.json` 的恶意 IP（返回 `HTTP 403`）。
5. **优雅停机排空守卫 (`isServerDraining`)**：停机排空期仅放行 `/admin_api/server/restart`、`/admin_api/server/lifecycle`、`/v1/interrupt` 与 `/plugin-callback/*`，其余新请求统一返回排空拒绝响应。
6. **管理面安全域挂载**：
   - `app.use('/admin_api', adminAuth('api'), adminRoot, (_req, res) => res.sendStatus(404))`：拦截所有 `/admin_api/*` 请求（含 `adminPanelRoutes`、`forumApi`、`memoryThreads` 与插件注册的管理子路由），未匹配路径在此直接终止为 `404`，绝不落入下方 Bearer 链。
   - `app.use('/AdminPanel', adminAuth('panel'), ...)`：校验通过后发出 `302` 重定向跳转至 `ADMIN_PORT`（`PORT + 1`）。
7. **受限只读记忆检索挂载 (`mountMemorySearch`)**：在通用 `Key` 鉴权之前注册 `POST /v1/memory/search`，使仅持有 `MEMORY_READ_GRANTS` 作用域令牌的外部客户端可访问记忆检索，同时无法触达任何其他 `/v1/*` 接口。
8. **通用 API Bearer 认证中间件**：放行携带专用路径密钥的 `/pw=*/images/*`、`/pw=*/files/*` 以及通过 `acceptsCallbackToken(req)` 校验的异步插件回调；其余所有请求必须匹配 `Authorization: Bearer <serverKey>`。
9. **特殊模型白名单分流 (`app.use(specialModelRouter)`)**：在完成 Bearer 认证后执行，命中白名单图像/向量模型时直接向后端 API 透传（模型白名单属于路由策略而非免鉴权后门）。
10. **核心 `/v1/*` 业务路由与 `protocolBridge`**：依次匹配 `/v1/models`、`/v1/schedule_task`、`/v1/interrupt`、`/v1/chat/completions`、`/v1/chatvcp/completions`、[`routes/protocolBridge.js`](../routes/protocolBridge.js) 与 `/plugin-callback/:pluginName/:taskId`。

---

## 3. 核心业务、多协议与人类工具箱端点

### 3.1 OpenAI 对话补全 (`POST /v1/chat/completions` & `POST /v1/chatvcp/completions`)

- **`POST /v1/chat/completions`**：标准 OpenAI Chat Completions 兼容端点，驱动 [`modules/chatCompletionHandler.js`](../modules/chatCompletionHandler.js) 的完整管线（模型重定向 / 语义模型路由解析 → 角色与 `VCPTavern` 预处理 → `{{Agent*}}`/`{{Tar*}}`/`{{Var*}}`/`{{Sar*}}` 与静态插件占位符注入 → RAG 热/冷记忆与元思考召回 → 动态工具桥接 → 多轮 `<<<[TOOL_REQUEST]>>>` 工具循环 → 流式 SSE 或非流式 JSON 输出）。请求体可附带 `messageId`（或 `requestId`）用于精准流式中断。
- **`POST /v1/chatvcp/completions`**：处理管线与 `/v1/chat/completions` 完全一致，但忽略全局 `ShowVCP` 隐藏开关，强制在响应流中完整回显 VCP 工具调用与返回过程块，常用于后台调试与工作台透视。

### 3.2 多协议兼容桥接 (`routes/protocolBridge.js`)

[`routes/protocolBridge.js`](../routes/protocolBridge.js) 将三大主流厂商协议双向归一化至内部 `/v1/chat/completions` 管线，使非 OpenAI Chat 格式的客户端同样完整支持 VCP 记忆召回与插件工具循环：

| 方法与路径 | 兼容协议 | 请求解析与流式输出语义 |
| :--- | :--- | :--- |
| `POST /v1/responses` | **OpenAI Responses API** | 解析 `instructions`、`input`（文本/多模态消息项及工具输出）与 `max_output_tokens`；内置**短时间窗重复请求抑制器**（识别客户端超时重发并即时温和响应，防止重复触发 RAG 与副作用工具）；按 `stream` 或 `Accept: text/event-stream` 输出标准 Responses 对象或 `response.*` SSE 事件流 |
| `POST /v1/messages` | **Anthropic Messages API** | 解析顶层 `system` 与多模态 `messages[].content` 块，推理内容自动映射至 thinking/文本流，按 Anthropic `message_start`、`content_block_start`、`content_block_delta`、`message_delta`、`message_stop` 协议返回 |
| `POST /v1beta/models/:model:generateContent`<br/>`POST /v1beta/models/:model:streamGenerateContent` | **Google Gemini API** | 从 URL 路径提取目标 `:model` 与流式标志（`streamGenerateContent`），解析 `systemInstruction`、`contents` 与 `generationConfig`（`temperature`、`topP`、`maxOutputTokens`），输出 Gemini `candidates` 结构 |

### 3.3 模型列表与动态目录扩展 (`GET /v1/models`)

向配置的 `${API_URL}/v1/models` 请求上游模型目录，并在返回客户端前按顺序执行三层目录增强：

1. **模型公开名映射**：若启用了 `ModelRedirect.json`，通过 `modelRedirectHandler.redirectModelForClient()` 将内部真实模型 ID 替换为对外公开模型名。
2. **语义路由虚拟模型注入**：若 `SemanticModelRouter` 已启用，自动追加 `autoModelName`（默认 `VCPModelAuto`）及所有预设虚拟模型条目（`owned_by: "vcp-semantic-router"`）；即使上游 `/v1/models` 暂时不可达，仍兜底返回虚拟模型列表。
3. **VMP 多供应商目录扩展**：当本地插件 `Plugin/VMP` 启用且上游返回完整 `200` 原生目录（非分页、未重定向）时，通过 [`modules/modelProvider/`](../modules/modelProvider/) 增量追加 `vmp/<providerId>/<model>` 扩展模型条目，并自动附加 `Cache-Control: private, no-store`（同时移除 `ETag` 与 `Last-Modified`）防止客户端缓存过期供应商状态。

### 3.4 外部只读记忆检索 (`POST /v1/memory/search`)

由 [`routes/memorySearch.js`](../routes/memorySearch.js) 实现，仅在环境变量 `MEMORY_READ_GRANTS` 配置了有效授权映射时按需挂载（详见 [`./MEMORY_SEARCH_HOOK.md`](./MEMORY_SEARCH_HOOK.md)）：

- **配置与鉴权**：`MEMORY_READ_GRANTS` 为 JSON 对象 `{"<64位小写SHA256令牌哈希>": ["日记本A", "日记本B"]}`（启动期强校验：禁止与主服务 `Key` 复用同一凭据）。请求须携带 `Authorization: Bearer <原始只读令牌>`；请求未授权日记本时返回 `HTTP 403`。检索后端排序策略由服务端 `MEMORY_SEARCH_RANKING`（`river` 默认 | `jev` | `rerank`）统一控制。
- **请求体字段（严格白名单校验）**：
  ```json
  {
    "query": "双曲扭曲场增量侧车触发阈值",
    "diaries": ["程宸Cod的知识"],
    "k": 10,
    "conversation": [
      { "role": "user", "content": "双曲扭曲场增量侧车触发阈值" }
    ],
    "coreTags": ["RiverMemo"],
    "associate": false,
    "metaThinking": { "pool": "*元思考簇", "group": false }
  }
  ```
  其中 `k` 取值 `1..100`（默认 `10`）；若传 `conversation`（`1..200` 条），末尾项必须为当前 `user` 的 `query`；若启用 `metaThinking`，目标星池日记本同样须在当前令牌的 `MEMORY_READ_GRANTS` 授权集合内。

### 3.5 定时任务、流式中断与异步插件回调

- **`POST /v1/schedule_task`**：内部插件创建定时任务的标准端点（持久化至 `VCPTimedContacts/` 并交由 [`routes/taskScheduler.js`](../routes/taskScheduler.js) 调度），接收 `{ schedule_time, task_id, tool_call }`。
- **`POST /v1/interrupt`**：紧急中断指定流式对话或工具循环（前端接入规范详见 [`./emergency_stop_frontend_guide.md`](./emergency_stop_frontend_guide.md)），接收 `{ messageId }` 或 `{ requestId }`。
- **`POST /plugin-callback/:pluginName/:taskId`**：异步插件任务完成回传端点，将结果持久化至 `VCPAsyncResults/` 并通过 `WebSocketServer` 广播通知。支持主服务 `Bearer <Key>` 或由 [`modules/pluginCallbackCredential.js`](../modules/pluginCallbackCredential.js) 为回调型插件签发的进程级 HMAC 专用 `Bearer` 回调令牌。

### 3.6 人类工具箱与无头工作流网关 (`/v1/human/*` · `PORT + 2`)

> 由 [`modules/localHumanTool.js`](../modules/localHumanTool.js) 实现，**仅挂载于独立的本地信任边界监听器**（`server.js` 主端口不挂载 `/v1/human/*`；默认 `HUMAN_TOOL_PORT = PORT + 2`，同时配置绝对路径 `HUMAN_TOOL_TLS_KEY_PATH` 与 `HUMAN_TOOL_TLS_CERT_PATH` 时启用 `TLSv1.2+` HTTPS）。
>
> **独立凭据与动作白名单**：所有 `/v1/human/*` 端点统一通过 `Authorization: Bearer <humanTool.token>` 鉴权（配置于本地信任库 `VCPSafe` 的 `humanTool` 字段及 `http` / `https` 协议动作白名单，详见 [`./施工图/上下文工具与信任边界/LOCAL_TRUST_BOUNDARY_PHASE1.md`](./施工图/上下文工具与信任边界/LOCAL_TRUST_BOUNDARY_PHASE1.md)；主服务 `Key`、`VCP_Key`、`API_Key` 不可用于此端口）。内置 CORS `OPTIONS` 预检、`vault://` 敏感引用拦截守卫（[`modules/protectedToolArgs.js`](../modules/protectedToolArgs.js)）与动态 `routeKey` 动作白名单。

- **`GET /v1/human/catalog`**：由 [`modules/humanCatalogBuilder.js`](../modules/humanCatalogBuilder.js) 基于 `manifestContractCompiler` 同源编译所有已启用本地与分布式插件的 JSON Schema 参数契约及存量工作流摘要，响应携带弱校验标签 `ETag` 并支持 `If-None-Match` → `304 Not Modified`。
- **`POST /v1/human/tool`**：人类用户或本地研发脚本单工具直调端点。支持提交单条 OpenAI `tool_calls` 元素、扁平 `{"name": "PluginName", "arguments": {...}}` JSON 或 `text/plain` 原始 VCP 工具块；携带请求头 `X-VCP-Envelope: normalized` 或查询参数 `?envelope=normalized` 时，由 [`modules/toolResultNormalizer.js`](../modules/toolResultNormalizer.js) 返回 `{ raw, normalized }` 统一结构化信封（含 `meta.tcrId`）。
- **`GET /v1/human/records` & `GET /v1/human/records/:recordId`**：直连 SQLite `toolCallRecordStore` 检索 `tcr-*` 工具调用账本，支持 `toolName`、`caller`、`status`、`source`、`search`、`limit`（`1..100`）、`offset` 与 `detail=1` 过滤；单条查询同时返回 `{ record, normalized }` 供前端参数回填或工作流断点钉住（`pinnedSteps`）。
- **无头工作流 CRUD 与持久运行 SSE 投影 (`/v1/human/workflows/*`)**：
  - `GET /v1/human/workflows`：返回 `{ workflows, recentRuns }`。
  - `GET /v1/human/workflows/:workflowId`：返回工作流定义、编译拓扑与最近 10 条运行记录。
  - `POST /v1/human/workflows`：经 [`modules/workflowEngine.js`](../modules/workflowEngine.js) 静态编译校验后原子保存工作流定义（详见 [`Plugin/WorkflowManager/README.md`](../Plugin/WorkflowManager/README.md)）。
  - `DELETE /v1/human/workflows/:workflowId`：删除指定工作流定义。
  - `POST /v1/human/workflows/:workflowId/run`（`:workflowId` 传 `_inline` 时支持内联临时定义运行）：接收 `{ inputs, pinnedSteps, maid, stream }`。当 `stream: true` 或 `Accept: text/event-stream` 时建立 SSE 视图投影流（推送 `run.started`、`step.state`、20s `: heartbeat` 与终帧 `run.finished` / `run.error`；断开 SSE 仅解绑监听器，后台运行单继续执行）。
  - `GET /v1/human/workflows/runs`、`GET /v1/human/workflows/runs/:runId`、`POST /v1/human/workflows/runs/:runId/cancel`：近期运行单列表、持久化终态快照读取与协作式取消。

---

## 4. 认证机制与五域信任边界

### 4.1 本地信任库 (`VCPSafe`) 与五域凭据隔离

启动首步由 [`modules/trustRuntime.js`](../modules/trustRuntime.js)（底层 [`modules/localTrustVault.js`](../modules/localTrustVault.js)）引导本地信任库 `VCPSafe`，将核心高敏凭据从常规 `config.env` 环境变量空间剥离，使普通插件子进程与提示词变量无法枚举核心密钥（架构细节见 [`./施工图/上下文工具与信任边界/LOCAL_TRUST_BOUNDARY_PHASE1.md`](./施工图/上下文工具与信任边界/LOCAL_TRUST_BOUNDARY_PHASE1.md)）：

| 安全信任域 | 凭据项与存储位置 | 适用端口与路径范围 | 校验模块与安全特性 |
| :--- | :--- | :--- | :--- |
| **1. 主服务 API 域** | `Key`（`VCPSafe` 信任库） | `PORT` 上的 `/v1/*`（除 `/v1/memory/search`） | `Authorization: Bearer <Key>` 精确匹配 |
| **2. 管理控制台域** | `AdminUsername` / `AdminPassword`（`VCPSafe` 信任库） | `PORT + 1` 与 `PORT` 上的 `/admin_api/*`、`/AdminPanel/*` | `trustRuntime.checkAdmin()` 异步验证 + 30 秒进程内 HMAC 指纹缓存（不缓存明文或失败结果） |
| **3. 人类工具信任域** | `humanTool.tokenHash` + `http`/`https` 白名单（`VCPSafe` 信任库） | `PORT + 2` 上的 `/v1/human/*` | SHA-256 `timingSafeEqual` 校验 + 动态 `routeKey` 动作白名单 + `vault://` 阻断 |
| **4. 作用域只读/回调域** | `MEMORY_READ_GRANTS`（SHA-256 哈希映射）、进程 HMAC 回调令牌、`Image_Key` / `File_Key` | `POST /v1/memory/search`、`/plugin-callback/*`、`/pw=*/{images,files}/*` | 最小权限原则：只读记忆令牌绑定指定日记本集合，异步回调令牌绑定单一插件名 |
| **5. 分布式节点与浏览器通知域** | `VCP_Key`（`VCPSafe` 信任库）及派生的 60 秒浏览器通知票据 | `PORT` 上的 WebSocket 升级端点 | 分布式节点与浏览器扩展校验 `VCP_Key`；管理面板浏览器端通过 [`modules/browserNotificationTicket.js`](../modules/browserNotificationTicket.js) 签发的 60s HMAC `ticket` 接入 `/VCPlog/browser-notifications` |

```mermaid
flowchart TD
    Req["HTTP 请求进入"] --> PortSel{"目标监听端口"}

    PortSel -->|"PORT + 2"| HT["校验 Bearer humanTool.token\n+ 协议动作白名单 + vault:// 守卫"]
    HT -->|"通过"| HumanOK["执行 /v1/human/*"]
    HT -->|"拒绝"| E401A["401 / 403 JSON"]

    PortSel -->|"PORT + 1"| AdmS["adminAuth (Basic Auth / admin_auth Cookie)\n+ 双级防爆破封禁检查"]
    AdmS -->|"通过"| AdmRoute["静态 SPA / 本地 15 模块 / 反向代理至 PORT"]
    AdmS -->|"未认证 API"| E401B["401 JSON"]
    AdmS -->|"未认证页面"| LoginSPA["跳转登录视图"]

    PortSel -->|"PORT"| PathSel{"路径安全域匹配"}
    PathSel -->|"/admin_api/* 或 /AdminPanel/*"| AdmM["adminAuth 校验\n(/AdminPanel 302 跳转至 PORT + 1)"]
    PathSel -->|"POST /v1/memory/search"| MemAuth["校验 MEMORY_READ_GRANTS\nSHA-256 哈希与日记本作用域"]
    PathSel -->|"/pw=*/images/* 或 /pw=*/files/*"| MediaAuth["Plugin/ImageFileServer\n校验 Image_Key / File_Key 与路径安全"]
    PathSel -->|"/plugin-callback/* 携带回调令牌"| CbAuth["acceptsCallbackToken\n进程级 HMAC 插件回调校验"]
    PathSel -->|"其余 /v1/* 路径"| KeyAuth["校验 Authorization: Bearer Key\n通过后依次进入 specialModelRouter / 核心对话 / protocolBridge"]
```

### 4.2 管理面认证、双轨防爆破与动态验证码

1. **凭据传递方式**：支持标准 `Authorization: Basic <base64(user:pass)>` 请求头，或由 `POST /admin_api/verify-login` 验证通过后写入的 `admin_auth` Cookie（`AdminPanel-Vue` 前端通过 [`AdminPanel-Vue/src/views/Login.vue`](../AdminPanel-Vue/src/views/Login.vue) 视图与 SPA `/login` 路由完成交互登录，通过 `POST /admin_api/logout` 清除会话）。
2. **双轨限流防爆破（避免 Cookie 过期误封禁）**：
   - **主动错误凭据计数**：15 分钟窗口内携带错误用户名/密码连续失败达 **5 次**，临时封禁来源 IP **30 分钟**（返回 `HTTP 429` 及 `Retry-After` 头）。
   - **无凭据高频探测计数**：无凭据请求（如会话过期后的后台轮询）采用独立宽松计数器，15 分钟窗口内达到 **100 次**方触发 **15 分钟**临时封禁，保障日常挂机过期后刷新重登不被误锁。
   - **只读监控豁免**：`/admin_api/system-monitor/*`、`/admin_api/newapi-monitor/*`、`/admin_api/server-log`、`/admin_api/user-auth-code`、`/admin_api/weather` 等只读看板路径豁免封禁拦截。
3. **高危动作二次动态认证码**：[`modules/captchaDecoder.js`](../modules/captchaDecoder.js) 从 `Plugin/UserAuth` 维护的编码文件中实时解码 6 位动态认证码（物理文件缺失时自动调用 `Plugin/UserAuth/auth.js` 自愈生成），供管理面板通过 `GET /admin_api/user-auth-code` 查阅并在敏感工具审批或高权限命令交互中完成二次核验。

---

## 5. 特殊模型白名单路由 (`specialModelRouter.js`)

[`routes/specialModelRouter.js`](../routes/specialModelRouter.js) 挂载于主进程 `Bearer <Key>` 鉴权之后，用于在无需 VCP 提示词注入与工具解析的专用场景下提供零损耗高速透传：

- **图像生成白名单 (`WhitelistImageModel`)**：拦截 `model` 命中白名单的 `POST /v1/chat/completions` 请求，自动补充多模态图像输出所需的 `generationConfig`（`responseModalities: ["TEXT", "IMAGE"]`）后直发上游 `${API_URL}/v1/chat/completions`。
- **向量化白名单 (`WhitelistEmbeddingModel`)**：拦截 `model` 命中白名单的 `POST /v1/embeddings` 请求，保持原始请求体与流式/JSON 响应完整透传至上游 `${API_URL}/v1/embeddings`。

---

## 6. Admin API 模块化路由全表 (`/admin_api/*`)

`/admin_api` 由 [`routes/adminPanelRoutes.js`](../routes/adminPanelRoutes.js) 统一装配 [`routes/admin/`](../routes/admin/) 下的 **33 个业务域模块**，并在 `server.js` 的 `adminRoot` 上额外挂载 [`routes/memoryThreads.js`](../routes/memoryThreads.js)、[`routes/forumApi.js`](../routes/forumApi.js) 以及插件通过 4 参数 `registerRoutes` 动态注入的子路由。

### 6.1 系统监控、认证会话、全局配置与日志（5 个模块）

| 模块文件 | 方法与端点 (`/admin_api/...`) | 说明 |
| :--- | :--- | :--- |
| [`routes/admin/server.js`](../routes/admin/server.js) | `POST /verify-login`、`POST /logout`、`GET /check-auth`<br/>`POST /server/restart` | 登录凭据校验与会话 Cookie 签发/注销、登录态探测、触发业务主进程优雅重启（`adminServer.js` 自动转发至主进程） |
| [`routes/admin/system.js`](../routes/admin/system.js) | `GET /system-monitor/pm2/processes`<br/>`GET /system-monitor/system/resources`<br/>`GET /system-monitor/memory/profile`<br/>`GET /user-auth-code`、`GET /weather`、`GET /dailyhot`<br/>`GET /notifications/connection` | PM2 进程状态、CPU/内存/温度资源采集（CPU 温度详见 [`./CPU_TEMPERATURE_MONITOR.md`](./CPU_TEMPERATURE_MONITOR.md)）、热/冷记忆库内存剖面、UserAuth 动态验证码、天气与热榜缓存、签发 60s 浏览器通知 WebSocket 票据 |
| [`routes/admin/config.js`](../routes/admin/config.js) | `GET\|POST /config/main`、`GET /config/main/raw`<br/>`GET\|POST /tool-approval-config`<br/>`GET\|POST /jev-tool-review-config` | 主配置文件结构化/原文读写（配合 `adminServer.js` 的 `POST /admin_api/config/main/reload-notify` 通知主进程重载）、工具审批配置与 JEV 工具审阅策略管理 |
| [`routes/admin/logs.js`](../routes/admin/logs.js) | `GET /server-log`（支持 `?incremental=true&offset=...`）<br/>`POST /server-log/clear` | 服务器运行日志全量或字节偏移增量拉取、日志文件清空 |
| [`routes/admin/newapiMonitor.js`](../routes/admin/newapiMonitor.js) | `GET /newapi-monitor/summary`<br/>`GET /newapi-monitor/trend`<br/>`GET /newapi-monitor/models` | 外部 NewAPI 渠道额度汇总、消耗趋势与模型分布统计（详见 [`./NEWAPI_MONITOR_前端接入与配置说明.md`](./NEWAPI_MONITOR_前端接入与配置说明.md)） |

### 6.2 模型路由、上下文透镜与后台 AI 代理（5 个模块）

| 模块文件 | 方法与端点 (`/admin_api/...`) | 说明 |
| :--- | :--- | :--- |
| [`routes/admin/semanticRouter.js`](../routes/admin/semanticRouter.js) | `GET\|PUT /semantic-router/config`<br/>`GET /semantic-router/upstream-models`<br/>`POST /semantic-router/preview` | 语义模型路由器配置读写、融合 `ModelRedirect` 的上游模型列表拉取、主进程实时余弦相似度与容灾链预览（详见 [`./SEMANTIC_MODEL_ROUTER.md`](./SEMANTIC_MODEL_ROUTER.md)） |
| [`routes/admin/finalContext.js`](../routes/admin/finalContext.js) | `GET /final-context`、`GET /final-context/list`<br/>`GET\|PUT /onering-config`<br/>`GET /onering-memos`、`GET /onering-memos/:agentName/status`<br/>`GET\|PUT /onering-memos/:agentName`、`POST /onering-memos/:agentName/generate`<br/>`GET\|PUT /bridge-config` | 霁月（Moonlight）最终入模上下文快照查阅、OneRing 跨端近期账本配置与数日记忆摘要管理/手动生成、上下文桥接基础配置（详见 [`./MOONLIGHT_CHIYUE_V1.md`](./MOONLIGHT_CHIYUE_V1.md)） |
| [`routes/admin/bridgeProfiles.js`](../routes/admin/bridgeProfiles.js) | `GET /bridge-profiles`<br/>`GET\|POST\|DELETE /bridge-profiles/:name`<br/>`POST /bridge-profiles/:name/activate`<br/>`POST /bridge-profiles/deactivate` | 上下文桥接与劫持预设剖面（Bridge Profiles）的增删改查、一键激活与停用 |
| [`routes/admin/multimodalConfig.js`](../routes/admin/multimodalConfig.js) | `GET\|PUT /multimodal-config` | 多模态处理参数 JSON 真相源读取与热更新保存 |
| [`routes/admin/aiChat.js`](../routes/admin/aiChat.js) | `POST /ai/chat`、`POST /ai/chatvcp`、`GET /ai/models` | 管理面板内置 AI 助手本地回环代理（服务端代填 `Key` 转发至主进程 `/v1/chat*`，避免前端浏览器暴露主服务密钥） |

### 6.3 记忆库、V 脉络、RAG 调优、梦境与多模态缓存（5 个域模块 + `memoryThreads.js`）

| 模块文件 | 方法与端点 (`/admin_api/...`) | 说明 |
| :--- | :--- | :--- |
| [`routes/admin/dailyNotes.js`](../routes/admin/dailyNotes.js) & [`routes/dailyNotesRoutes.js`](../routes/dailyNotesRoutes.js) | **热记忆日记 (`/dailynotes/*`) & 冷知识库 (`/knowledge/*`)**：<br/>`GET /folders`、`GET /folder/:folderName`<br/>`GET\|POST /note/:folderName/:fileName`<br/>`GET /search`、`GET /admin/queue-status`<br/>`POST /move`、`POST /delete-batch`、`POST /folder/delete`<br/>`POST /associative-discovery`<br/>**RiverFix 链接维护 (`/dailynotes/riverfix/*`)**：<br/>`GET /`、`GET /read?path=...`、`POST /:op` (`create\|save\|delete`) | 双实例复用 `dailyNotesRoutes`：`/dailynotes` 写操作注入主进程 `KnowledgeBaseManager.runExternalFileMutation` 保持磁盘与 SQLite/Rust 索引原子同步；`/knowledge` 独立管理冷知识库文档；`/dailynotes/riverfix` 提供带 SHA-256 `expectedHash` 乐观并发校验的 RiverFix 见证文件读写 |
| [`routes/memoryThreads.js`](../routes/memoryThreads.js) | `GET /memory/threads/indices`<br/>`POST /memory/threads`、`GET /memory/threads`<br/>`GET /memory/threads/:id`、`DELETE /memory/threads/:id`<br/>`GET /memory/threads/:id/events` | **V 脉络（Memory Threads）** 异步多跳记忆调查：列出可调查日记索引、创建调查作业（返回 `202` 快照）、按管理员身份哈希隔离分页检索归档、读取证据链结果、取消运行中作业及订阅 `Last-Event-ID` 断点续传 SSE 事件流 |
| [`routes/admin/rag.js`](../routes/admin/rag.js) | `GET\|POST /rag-params`<br/>`GET /rag-param-themes`、`GET\|POST /rag-param-themes/:themeName`、`POST /rag-param-themes/:themeName/apply`<br/>`GET\|POST /semantic-groups`、`GET\|POST /thinking-chains`<br/>`GET /available-clusters`、`GET /vectordb-status`<br/>`POST /rag-tag-consistency/preview`、`GET /rag-tag-consistency/preview/status`、`POST /rag-tag-consistency/apply`<br/>`GET /rag-active-full-training/status`、`POST /rag-active-full-training` | RAG 浪潮核心算法参数与预设主题管理、语义词组与元思考链编辑、可用星簇列表与向量库状态查询、Tag 一致性异步预检/修复及主动浪潮全量训练控制 |
| [`routes/admin/dream.js`](../routes/admin/dream.js) | `GET /dream-logs`、`GET /dream-logs/:filename`<br/>`POST /dream-logs/batch-operations`<br/>`POST /dream-logs/:filename/operations/:opId` | Agent 梦境整理日志列表与详情审阅、单条或批量采纳/驳回梦境归档变更建议 |
| [`routes/admin/cache.js`](../routes/admin/cache.js) | `GET /multimodal-cache`、`POST /multimodal-cache/update`<br/>`DELETE /multimodal-cache/:hash`、`POST /multimodal-cache/reidentify`<br/>`GET\|POST /image-cache` | 多模态媒体识别缓存查阅、描述手工修订、按哈希删除、触发重新视觉识别及兼容图片缓存读写 |
| [`routes/admin/emojis.js`](../routes/admin/emojis.js) | `GET\|POST /emojis/list`、`POST /emojis/list/rebuild`<br/>`GET /emojis/gallery`、`GET /emojis/file`<br/>`POST /emojis/upload`、`POST /emojis/file/delete`<br/>`POST /emojis/category/create`、`POST /emojis/category/delete` | 角色表情包分类画廊浏览、图片上传与删除、分类目录管理以及触发 `EmojiListGenerator` 列表重建 |

### 6.4 Agent 资产、变量提示词与伙伴生态（11 个模块）

| 模块文件 | 方法与端点 (`/admin_api/...`) | 说明 |
| :--- | :--- | :--- |
| [`routes/admin/agents.js`](../routes/admin/agents.js) | `GET\|POST /agents/map`、`GET /agents`<br/>`POST /agents/new-file`、`GET\|POST /agents/:fileName` | `agent_map.json` 别名映射读写及 `Agent/` 目录下角色提示词文件的创建、读取与保存 |
| [`routes/admin/tvs.js`](../routes/admin/tvs.js) | `GET /tvsvars`、`GET\|POST\|DELETE /tvsvars/:fileName` | `TVStxt/` 自定义变量外部文本文件（支撑 `{{Tar*}}`/`{{Var*}}` 等）的增删改查 |
| [`routes/admin/sarPrompts.js`](../routes/admin/sarPrompts.js) | `GET\|POST /sarprompts` | 按模型名条件匹配注入的 `{{Sar*}}` 提示词规则配置管理 |
| [`routes/admin/toolbox.js`](../routes/admin/toolbox.js) | `GET\|POST /toolbox/map`、`GET /toolbox/files`<br/>`POST /toolbox/new-file`<br/>`GET\|POST\|DELETE /toolbox/file/:encodedPath` | 工具箱提示词映射表与关联说明文件的浏览、新建、编辑与删除 |
| [`routes/admin/placeholders.js`](../routes/admin/placeholders.js) | `GET /placeholders`、`GET /placeholders/detail` | 读取主进程 `PluginManager` 当前所有活跃静态插件与系统占位符的实时值快照 |
| [`routes/admin/placeholderExplorer.js`](../routes/admin/placeholderExplorer.js) | `GET /placeholder-explorer/index`<br/>`GET /placeholder-explorer/editable-content`<br/>`POST /placeholder-explorer/scan`<br/>`POST /placeholder-explorer/preview`<br/>`POST /placeholder-explorer/edit` | 跨 `Agent/`、`TVStxt/` 与插件清单的占位符全链路血缘扫描、展开预览与安全原地编辑 |
| [`routes/admin/agentAssistant.js`](../routes/admin/agentAssistant.js) | `GET\|POST /agent-assistant/config`<br/>`GET /agent-assistant/delegations`<br/>`GET /agent-assistant/delegations/:delegationId`<br/>`POST /agent-assistant/delegations/:delegationId/cancel`<br/>`GET\|POST /agent-assistant/scores` | Agent 伙伴委托（AgentAssistant）路由配置、活跃/历史委托会话追踪与取消、Agent 协作评分管理 |
| [`routes/admin/taskAssistant.js`](../routes/admin/taskAssistant.js) | `GET\|POST /task-assistant/config`、`GET /task-assistant/status`<br/>`POST /task-assistant/trigger`<br/>`GET\|POST /task-assistant/tasks`、`PATCH\|DELETE /task-assistant/tasks/:taskId` | 异步任务助手（TaskAssistant）配置、运行态观测、手动触发巡检与任务队列 CRUD |
| [`routes/admin/openHerPersona.js`](../routes/admin/openHerPersona.js) | `GET /openher-persona/status`、`GET\|POST /openher-persona/config`<br/>`POST /openher-persona/:agentKey/tick`<br/>`POST /openher-persona/:agentKey/reset`、`DELETE /openher-persona/:agentKey` | OpenHerPersona 复合心境轴体与异步观测队列管理、单角色手动推进/重置（数据结构详见 [`./OPENHER_PERSONA_MOBILE_CARD_API.md`](./OPENHER_PERSONA_MOBILE_CARD_API.md)） |
| [`routes/admin/clawMail.js`](../routes/admin/clawMail.js) | `GET /claw-mail/state`、`GET /claw-mail/folders`、`GET /claw-mail/search`<br/>`GET\|POST /claw-mail/messages`、`GET /claw-mail/messages/:mailId`<br/>`POST /claw-mail/messages/:mailId/{reply,read,move,trash}`<br/>`GET /claw-mail/messages/:mailId/attachments/:partId` | ClawMail 邮件服务收发信箱浏览、全文搜索、发信/回复、已读/移动/移入废纸篓及附件流式下载 |
| [`routes/admin/tarotDivination.js`](../routes/admin/tarotDivination.js) | `GET /tarot-divination/celestial-snapshot`<br/>`POST /tarot-divination/invoke` | 塔罗与星象插件天体快照读取及管理端占卜测试调用 |

### 6.5 插件生命周期、工具桥接、JEV 注册表与定时调度（7 个模块）

| 模块文件 | 方法与端点 (`/admin_api/...`) | 说明 |
| :--- | :--- | :--- |
| [`routes/admin/plugins.js`](../routes/admin/plugins.js) | `GET /plugins`、`GET /plugins/:pluginName/readme`<br/>`POST /plugins/:pluginName/toggle`<br/>`POST /plugins/:pluginName/description`<br/>`POST /plugins/:pluginName/config`<br/>`GET\|POST /preprocessors/order` | 本地与分布式插件清单查询、README 预览、启用/禁用切换（`.json` ↔ `.json.block` + 热重载）、工具描述与插件级 `config.env` 保存、消息预处理器执行顺序编排 |
| [`routes/admin/pluginStore.js`](../routes/admin/pluginStore.js) | `GET\|POST /plugin-store/sources`、`DELETE /plugin-store/sources/:id`<br/>`GET /plugin-store`、`POST /plugin-store/install`<br/>`POST /plugin-store/uninstall`、`POST /plugin-store/upload`<br/>`GET /plugin-store/install-log/:taskId`<br/>`GET /plugin-store/install-status/:taskId` | 插件商店订阅源管理、远程插件目录聚合、在线安装/卸载、离线压缩包上传安装及异步安装任务日志轮询 |
| [`routes/admin/dynamicTools.js`](../routes/admin/dynamicTools.js) | `GET /dynamic-tools/state`、`GET\|POST /dynamic-tools/config`<br/>`POST /dynamic-tools/rebuild`、`POST /dynamic-tools/override` | 动态工具折叠桥接（`DynamicToolRegistry`）运行态查阅、脱敏配置保存、分类/目录缓存重建及单工具 `originKey` 固定或排除覆盖 |
| [`routes/admin/toolListEditor.js`](../routes/admin/toolListEditor.js) | `GET /tool-list-editor/tools`、`GET /tool-list-editor/configs`<br/>`GET\|POST\|DELETE /tool-list-editor/config/:configName`<br/>`GET /tool-list-editor/check-file/:fileName`<br/>`POST /tool-list-editor/export/:fileName` | 按场景勾选插件工具组合并导出为 `TVStxt/*.txt` 工具提示词包 |
| [`routes/admin/toolCallRecords.js`](../routes/admin/toolCallRecords.js) | `GET /tool-call-records/status`、`GET\|POST /tool-call-records/config`<br/>`GET /tool-call-records`、`GET /tool-call-records/:id`<br/>`POST /tool-call-records/cleanup-expired`、`POST /tool-call-records/clear-all` | 管理端 `tcr-*` 工具调用记录存储状态与保留期配置、分页检索、单条详情查阅、过期清理与全量清空 |
| [`routes/admin/jevRegistry.js`](../routes/admin/jevRegistry.js) | `GET /jev/registry`、`GET /jev/registry/catalog`<br/>`GET /jev/registry/:pluginName`、`POST /jev/registry/policy`<br/>`POST /jev/registry/rebuild`、`POST /jev/registry/plan-preview` | JEV 第三方插件提示词注册表查阅、审阅策略设置、注册表重建与注入计划预览 |
| [`routes/admin/schedules.js`](../routes/admin/schedules.js) | `GET /schedules`、`POST /schedules`<br/>`PUT /schedules/:id`、`DELETE /schedules/:id` | 定时联系与计划任务（`VCPTimedContacts/`）的可视化增删改查 |

### 6.6 插件四参数动态挂载路由 (`registerRoutes`)

通过 [`Plugin.js`](../Plugin.js) 的四参数 `registerRoutes(app, adminApiRouter, pluginConfig, projectBasePath)` 钩子，已启用的服务型插件同样在受 `adminAuth('api')` 保护的 `/admin_api/*` 下暴露专属管理路由（经 `adminServer.js` 兜底代理无缝可达），代表插件包括：

- [`Plugin/VMP/index.js`](../Plugin/VMP/index.js)：`/admin_api/vmp/providers` 与 `POST /admin_api/vmp/providers/:id/actions`（要求 `X-VMP-Admin: 1` 头）。
- [`Plugin/VCPTavern/VCPTavern.js`](../Plugin/VCPTavern/VCPTavern.js)：`/admin_api/vcptavern/*` 酒馆预设与世界书管理接口。
- [`Plugin/TimeGrain/index.js`](../Plugin/TimeGrain/index.js)：`/admin_api/timegrain/*`（及兼容状态接口）岁月有痕全家福与状态管理。
- [`Plugin/VCPTimeLine/VCPTimeLine.js`](../Plugin/VCPTimeLine/VCPTimeLine.js)：`/admin_api/vcptimeline/*` 角色时间线管理。
- [`Plugin/GuanLan/sell_host_entry.cjs`](../Plugin/GuanLan/sell_host_entry.cjs)、[`Plugin/DailyNotePanel/index.js`](../Plugin/DailyNotePanel/index.js)、[`Plugin/VTrade/VTrade.js`](../Plugin/VTrade/VTrade.js)：各自领域的托管终端与面板 API。

---

## 7. VCP 论坛 API (`/admin_api/forum/*`)

[`routes/forumApi.js`](../routes/forumApi.js) 挂载于 `adminRoot.use('/forum', forumApiRoutes)`，复用管理面 Basic Auth / Cookie 认证：

### 7.1 端点列表

| 方法 | 完整路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/admin_api/forum/posts` | 获取论坛帖子列表摘要 |
| `POST` | `/admin_api/forum/posts` | 创建新主题帖 |
| `GET` | `/admin_api/forum/post/:uid` | 读取指定 `:uid` 主题帖正文及全部回复楼层 |
| `POST` | `/admin_api/forum/reply/:uid` | 向指定主题帖追加新回复楼层 |
| `PATCH` | `/admin_api/forum/post/:uid` | 编辑指定主题帖主楼正文，或传入 `floor` 参数精准编辑特定回复楼层 |
| `DELETE` | `/admin_api/forum/post/:uid` | 删除指定主题帖（或指定楼层） |
| `GET` | `/admin_api/forum/admin/lock-status` | 查看当前活跃写入计数与文件级异步写锁队列状态 |

### 7.2 并发锁与边界约束 (`FORUM_CONFIG`)

`forumApi.js` 内置 `withFileLock` 文件级排他锁与全局并发写入上限保护：
- 单条正文上限 `50,000` 字符，单帖物理文件上限 `2 MiB`，单帖最大 `500` 楼层；
- `UID_PATTERN` 严格限定 `/^[a-zA-Z0-9_-]+$/`；
- 最大并发写入数 `MAX_CONCURRENT_WRITES = 5`，锁获取超时 `10,000 ms`（超时返回 `HTTP 503`）。

---

## 8. 标准错误响应与 HTTP 状态码

### 8.1 标准错误 JSON 信封

```json
{
  "error": "错误类别或简短摘要",
  "message": "面向用户或调用方的可读说明",
  "details": "可选的底层诊断信息"
}
```

### 8.2 状态码语义表

| HTTP 状态码 | 语义归属 | 典型触发场景 |
| :--- | :--- | :--- |
| `200` / `202` | 成功 / 异步已受理 | 同步响应成功；或异步任务（如 `POST /admin_api/memory/threads`、主服务重启/训练指令）已入队 |
| `302` / `304` | 重定向 / 协商缓存命中 | 主端口 `/AdminPanel` 跳转至 `PORT + 1`；`GET /v1/human/catalog` 的 `If-None-Match` 命中 `ETag` |
| `400` | 请求参数或路径非法 | JSON 字段校验未通过、`modules/safeFilePath.js` 拦截不安全路径（`UNSAFE_PATH`）、工作流 DAG 静态校验报错 |
| `401` | 凭据缺失或校验未通过 | 缺少/错误的 `Bearer <Key>`、`humanTool.token`、`MEMORY_READ_GRANTS` 令牌或 Admin 登录凭据 |
| `403` | 权限或信任边界拒绝 | 来源 IP 命中 `ip_blacklist.json`、`MEMORY_READ_GRANTS` 越权访问未授权日记本、`/v1/human/*` 触发动作白名单或 `vault://` 拦截 |
| `404` | 资源或端点未挂载 | 目标笔记/帖子/运行单不存在，或请求了未启用插件的动态路由 |
| `409` | 并发乐观锁冲突 | RiverFix 链接文件 `expectedHash` 与磁盘当前哈希不一致 |
| `413` | 请求体超出负载限制 | 超过 `PAYLOAD_LIMIT_BYTES` 或 `localHumanTool` `bodyLimit` |
| `429` | 频率或观察者超限 | 管理面登录连续失败触发临时 IP 封禁，或单个 V 脉络作业的并发 SSE 观察者达到上限 |
| `500` | 服务端内部执行异常 | 文件 I/O 异常、未捕获的插件或上游响应解析错误 |
| `502` / `503` / `504` | 跨进程网关或生命周期未就绪 | `server.js` 处于启动/停机排空阶段（`503`）、凭据校验器满载繁忙（`503`）、`adminServer.js` 转发主进程连接失败（`502`）或重负载超时（`504`） |
