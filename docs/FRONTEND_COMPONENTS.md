# VCPToolBox 前端与多端接入体系概览

> **定位**：本文全景梳理 VCPToolBox 面向管理员、开发者工作台、桌面/Web 聊天客户端及浏览器自动化环境的四类前端与多端接入平面，阐明三端口网络拓扑、信任边界与各端协同机制。
>
> **关联手册**：
> - 管理面板与 Admin API 全栈开发指南：[`./ADMINPANEL_DEVELOPMENT.md`](./ADMINPANEL_DEVELOPMENT.md)
> - 全量 HTTP API 与认证边界手册：[`./API_ROUTES.md`](./API_ROUTES.md)
> - 仪表盘第三方贡献卡片指南：[`./DASHBOARD_CONTRIB_GUIDE.md`](./DASHBOARD_CONTRIB_GUIDE.md)
> - 霁月（Moonlight / ChiYue）上下文工作台规范：[`./MOONLIGHT_CHIYUE_V1.md`](./MOONLIGHT_CHIYUE_V1.md)
> - 紧急停止（`/v1/interrupt`）前端接入指南：[`./emergency_stop_frontend_guide.md`](./emergency_stop_frontend_guide.md)
> - 本地信任边界架构规范：[`./施工图/上下文工具与信任边界/LOCAL_TRUST_BOUNDARY_PHASE1.md`](./施工图/上下文工具与信任边界/LOCAL_TRUST_BOUNDARY_PHASE1.md)

---

## 目录

1. [多端接入全景与三端口拓扑](#1-多端接入全景与三端口拓扑)
2. [Web 管理控制台 (`AdminPanel-Vue` + `adminServer.js`)](#2-web-管理控制台-adminpanel-vue--adminserverjs)
3. [本地人类信任端点与工作流网关 (`PORT + 2` · `localHumanTool.js`)](#3-本地人类信任端点与工作流网关-port--2--localhumantooljs)
4. [浏览器自动化与扩展桥接 (`Plugin/ChromeBridge` + 托管浏览器运行时)](#4-浏览器自动化与扩展桥接-pluginchromebridge--托管浏览器运行时)
5. [多协议桥接与第三方前端生态适配](#5-多协议桥接与第三方前端生态适配)

---

## 1. 多端接入全景与三端口拓扑

VCPToolBox 按调用主体与安全信任等级将外部接入流量划分为三个独立监听端口，使对话推理流量、后台运维管理流量以及人类/本地工作流直调流量互不阻塞、凭据彼此隔离：

```mermaid
flowchart TB
    subgraph Clients["前端与多端调用主体"]
        AdminUI["Web 管理控制台\nAdminPanel-Vue SPA"]
        HumanUI["VCPChat HumanToolBox V2\n& 本地开发者 CLI / Agent 工作流"]
        ChatClients["多协议聊天客户端\nVCPChat · OpenWebUI · SillyTavern\nClaude Code / Anthropic · Gemini SDK"]
        ChromeExt["浏览器自动化扩展\nPlugin/ChromeBridge/VCPChrome"]
    end

    subgraph Ports["VCPToolBox 三端口接入边界"]
        P1["PORT + 1 (默认 6006)\nadminServer.js · 管理面板进程\n凭据: AdminUsername / AdminPassword"]
        P0["PORT (默认 6005)\nserver.js + WebSocketServer.js · 业务主进程\n凭据: Key / VCP_Key / MEMORY_READ_GRANTS"]
        P2["HUMAN_TOOL_PORT = PORT + 2 (默认 6007)\nmodules/localHumanTool.js · 人类信任监听器\n凭据: humanTool.token + 协议动作白名单"]
    end

    AdminUI -->|"HTTP /AdminPanel/* & /admin_api/*"| P1
    P1 -->|"运行态 /admin_api/* 反向代理"| P0
    AdminUI <-->|"WS /VCPlog/browser-notifications (60s Ticket)"| P0
    HumanUI -->|"HTTP(S) /v1/human/catalog · tool · records · workflows"| P2
    ChatClients -->|"HTTP /v1/chat/* · /v1/responses · /v1/messages · /v1beta/models/*"| P0
    ChromeExt <-->|"WS 扩展控制与按需页面快照"| P0
```

| 接入平面 | 监听端口与宿主模块 | 核心服务对象 | 认证凭据与安全边界 |
| :--- | :--- | :--- | :--- |
| **AI 主服务与多协议网关** | `PORT`（默认 `6005`）· [`server.js`](../server.js) + [`WebSocketServer.js`](../WebSocketServer.js) | VCPChat、OpenWebUI、SillyTavern、OpenAI/Anthropic/Gemini 客户端、分布式节点、浏览器扩展 | HTTP `/v1/*` 使用 `Bearer <Key>`；`/v1/memory/search` 使用独立的 `MEMORY_READ_GRANTS` 只读令牌；WebSocket 节点使用 `VCP_Key` |
| **Web 管理控制台** | `ADMIN_PORT = PORT + 1`（默认 `6006`）· [`adminServer.js`](../adminServer.js) + [`AdminPanel-Vue/`](../AdminPanel-Vue/) | 系统管理员与 Agent 提示词/记忆库运维人员 | HTTP Basic Auth / `admin_auth` 会话 Cookie（由 [`modules/trustRuntime.js`](../modules/trustRuntime.js) 对照本地信任库 `VCPSafe` 校验） |
| **本地人类信任端点** | `HUMAN_TOOL_PORT = PORT + 2`（默认 `6007`）· [`modules/localHumanTool.js`](../modules/localHumanTool.js) | VCPChat `HumanToolBox V2` 可视化工具舱、本地 CLI 与确定性 DAG 工作流 | 独立 `Bearer <humanTool.token>`（SHA-256 常量时间校验）、HTTP/HTTPS 分级动作白名单与 `vault://` 参数拦截守卫 |

---

## 2. Web 管理控制台 (`AdminPanel-Vue` + `adminServer.js`)

VCPToolBox 内置基于 Vue 3 + TypeScript + Pinia 的现代化单页管理应用 [`AdminPanel-Vue/`](../AdminPanel-Vue/)，由独立进程 [`adminServer.js`](../adminServer.js) 在 `PORT + 1` 托管其编译产物 `AdminPanel-Vue/dist`（缺失或源码变更时通过 [`scripts/ensure_admin_panel.js`](../scripts/ensure_admin_panel.js) 自动执行增量自愈构建）。当用户访问主服务端口的 `/AdminPanel` 时，`server.js` 会自动发出 `302` 重定向跳转至 `PORT + 1`。

### 2.1 四大功能导航域

根据路由清单单一真源 [`AdminPanel-Vue/src/app/routes/manifest.ts`](../AdminPanel-Vue/src/app/routes/manifest.ts)，控制台功能按职责收敛为四大侧边栏分组：

| 导航分组 | 代表视图模块 (`AdminPanel-Vue/src/views/`) | 核心运维能力 |
| :--- | :--- | :--- |
| **核心 (`core`)** | `Dashboard.vue`、`BaseConfig.vue`、`ThemeEditor.vue`、`ServerLogViewer.vue`、`SemanticModelRouterEditor.vue`、`FinalContextViewer.vue`、`BridgeHijackConfig.vue` | 响应式监控仪表盘、全局配置编辑、实时增量服务器日志、语义模型路由器可视化编排与在线预览、最终上下文与桥接配置管理 |
| **Agent & 内容 (`agentContent`)** | `AgentFilesEditor.vue`、`AgentAssistantConfig.vue`、`OneRingManager.vue`、`AgentTimeLineManager.vue`、`ClawMailManager.vue`、`AgentEmotionManager.vue`、`TimeGrainManager.vue`、`VcpForum.vue`、`VcptavernEditor.vue` | Agent 提示词文件与映射管理、伙伴委托配置与评分、OneRing 跨端记忆摘要、时间线、ClawMail 邮件、OpenHerPersona 复合心境、TimeGrain 岁月状态、VCP 论坛与酒馆预设管理 |
| **知识 & RAG (`knowledge`)** | `DailyNotesManager.vue`（热日记与冷知识库双实例复用）、`RagTuning.vue`、`SemanticGroupsEditor.vue`、`ThinkingChainsEditor.vue`、`DreamManager.vue`、`ImageCacheEditor.vue`、`EmojiGallery.vue` | 热记忆日记与冷知识库在线浏览/编辑/关联发现、RiverFix 链接维护、RAG 浪潮参数主题调优与一致性校验、语义词组、元思考链、梦境日志及多模态缓存画廊 |
| **工具 & 插件 (`toolsPlugins`)** | `PluginsHub.vue`、`PluginStore.vue`、`PluginConfig.vue`、`DynamicToolsManager.vue`、`ToolListEditor.vue`、`PreprocessorOrderManager.vue`、`ToolApprovalManager.vue`、`ToolCallRecordsManager.vue`、`PlaceholderViewer.vue`、`PlaceholderExplorerManager.vue`、`ScheduleManager.vue`、`ToolboxManager.vue`、`TvsFilesEditor.vue`、`SarPromptEditor.vue` | 插件启停/配置/商店安装、动态工具折叠桥接、工具列表导出、预处理器执行顺序、工具审批与 JEV 审阅策略、`tcr-*` 工具调用账本审计、占位符全链路探测与定时任务管理 |

### 2.2 核心特色工作台与扩展点

- **霁月（Moonlight / ChiYue）上下文透镜与 JEV 注册表工作台**：通过 `FinalContextViewer.vue`、`BridgeHijackConfig.vue` 与插件详情页的 `PluginJevDeclaration.vue` 直观透视进入上游模型前的最终消息序列、上下文桥接剖面（`routes/admin/bridgeProfiles.js`）以及第三方插件 JEV 提示词注册表状态（详见 [`./MOONLIGHT_CHIYUE_V1.md`](./MOONLIGHT_CHIYUE_V1.md)）。
- **发现式仪表盘贡献卡片**：社区开发者只需在 [`AdminPanel-Vue/src/components/dashboard/contrib/`](../AdminPanel-Vue/src/components/dashboard/contrib/) 下放置 `*Card.vue` 并通过只读 `cardSdk` 聚合现有监控/日记数据，即可零后端改动扩展主页仪表盘（详见 [`./DASHBOARD_CONTRIB_GUIDE.md`](./DASHBOARD_CONTRIB_GUIDE.md)）。
- **按需激活的插件专属面板**：[`AdminPanel-Vue/src/pluginPanels/`](../AdminPanel-Vue/src/pluginPanels/) 为复杂本地插件（如 `VMP` 多供应商扩展网关、`GuanLan` 观澜终端）提供独立 Vue 面板，仅在插件启用时动态出现在导航与配置页。
- **零密钥泄露的浏览器通知票据**：前端通过 `GET /admin_api/notifications/connection` 获取由 [`modules/browserNotificationTicket.js`](../modules/browserNotificationTicket.js) 签发的 60 秒一次性 HMAC 票据，直连主进程 `/VCPlog/browser-notifications` WebSocket 接收实时通知，浏览器端全程不接触 `VCP_Key`。

> 架构分层与扩展步骤详见 [`./ADMINPANEL_DEVELOPMENT.md`](./ADMINPANEL_DEVELOPMENT.md) 及 [`../AdminPanel-Vue/docs/ARCHITECTURE.md`](../AdminPanel-Vue/docs/ARCHITECTURE.md)。

---

## 3. 本地人类信任端点与工作流网关 (`PORT + 2` · `localHumanTool.js`)

为支持人类用户在 GUI（如 VCPChat 的 **HumanToolBox V2** 面板）或本地研发脚本中直接发现、调用 VCP 插件并编排多步工作流，同时严格防止大模型提示词注入越权借用高权限接口，[`modules/localHumanTool.js`](../modules/localHumanTool.js) 在独立端口 `HUMAN_TOOL_PORT`（默认 `PORT + 2`，配置 `HUMAN_TOOL_TLS_KEY_PATH` 与 `HUMAN_TOOL_TLS_CERT_PATH` 时自动升级为 `TLSv1.2+` HTTPS）运行隔离的 `/v1/human/*` 网关。

### 3.1 信任隔离与安全守卫

1. **独立令牌体系**：仅接受本地信任库 `VCPSafe` 中 `humanTool.token`（以 SHA-256 `timingSafeEqual` 比对 `tokenHash`）；常规聊天 `Key`、`VCP_Key` 或管理员密码均无法访问此端口。
2. **协议感知动作白名单**：基于 [`modules/humanCatalogBuilder.js`](../modules/humanCatalogBuilder.js) 解析出的插件真实路由键（如 `command`、`action` 等 `routeKeys`），对每次单工具调用和工作流子步骤强制执行 `compileAllowlist` 白名单校验，支持为明文 HTTP 与加密 HTTPS 分别配置不同放行策略。
3. **凭据引用阻断**：通过 [`modules/protectedToolArgs.js`](../modules/protectedToolArgs.js) 的 `referencesVault()` 扫描请求参数、工作流定义及错误回执，阻断任何试图读取或回显 `vault://` 敏感凭据的载荷。

### 3.2 四大核心能力端点

| 端点路径 | 核心职责 | 前端/客户端消费场景 |
| :--- | :--- | :--- |
| `GET /v1/human/catalog` | 由 `buildHumanToolCatalog` 基于 `manifestContractCompiler` 同源编译当前已启用本地与分布式插件的 JSON Schema 参数契约及工作流摘要，支持 `ETag` / `If-None-Match` `304` 协商缓存 | VCPChat `HumanToolBox V2` 零硬编码动态渲染工具分类树、命令下拉框与类型化表单 |
| `POST /v1/human/tool` | 执行单工具直调（支持 JSON 或原始 VCP 键值对文本）；传入请求头 `X-VCP-Envelope: normalized` 或 `?envelope=normalized` 时，经 [`modules/toolResultNormalizer.js`](../modules/toolResultNormalizer.js) 返回 `{ raw, normalized }` 统一信封 | 人类用户一键测试工具、本地 Agent 辅助脚本直调常驻插件（如 `LightMemo`、`DailyNote`、`CodeSearcher`） |
| `GET /v1/human/records`<br/>`GET /v1/human/records/:recordId` | 分页检索与单条查阅由 `toolCallRecordStore` 持久化的 `tcr-*` 工具调用审计账本，支持按工具名、调用方签名、状态与全文关键词过滤 | 前端展示可追溯历史执行记录与归一化多媒体/结构化结果，无需污染客户端本地设置文件 |
| `GET\|POST /v1/human/workflows`<br/>`GET\|DELETE /v1/human/workflows/:id`<br/>`POST /v1/human/workflows/:id/run`<br/>`GET\|POST /v1/human/workflows/runs/*` | 由 [`modules/workflowEngine.js`](../modules/workflowEngine.js) 驱动的确定性 DAG 工作流 CRUD、`_inline` 临时执行、运行历史查询与取消；当 `Accept: text/event-stream` 或 `stream: true` 时建立带 20 秒心跳的 **SSE 视图投影流**（客户端断开 SSE 仅解绑视图监听，后台持久化任务继续推进） | VCPChat 可视化工作流编排器实时追踪每个节点的开始、输出与终态事件 |

---

## 4. 浏览器自动化与扩展桥接 (`Plugin/ChromeBridge` + 托管浏览器运行时)

VCPToolBox 通过混合型插件 [`Plugin/ChromeBridge/`](../Plugin/ChromeBridge/)、随仓捆绑的 Manifest V3 浏览器扩展 [`Plugin/ChromeBridge/VCPChrome/`](../Plugin/ChromeBridge/VCPChrome/) 以及服务端托管运行时 [`modules/browserRuntimeManager.js`](../modules/browserRuntimeManager.js) 构建完整的浏览器感知与交互闭环。

```mermaid
sequenceDiagram
    participant Agent as "AI Agent · 预处理器管线"
    participant CB as "Plugin/ChromeBridge · browserRuntimeManager"
    participant WS as "WebSocketServer.js (PORT)"
    participant Ext as "Plugin/ChromeBridge/VCPChrome (MV3)"
    participant DOM as "目标网页 DOM · ComfyUI 页面"

    opt 托管浏览器按需拉起 (VCP_BROWSER_RUNTIME_ENABLED=true)
        CB->>Ext: 启动隔离 managed-profile 并注入 staged 扩展与临时令牌
        Ext->>WS: WebSocket 握手注册 (VCP_Key / managedToken)
    end

    alt 请求时页面观察 ({{VCPChromePageInfo}})
        Agent->>CB: 授权 system 消息含页面占位符 (每 POST 至多采样 1 次)
        CB->>WS: 下发按需快照请求 (8s 超时保护)
        WS->>Ext: 请求当前活跃标签页快照
        Ext->>DOM: content_script / webcore 抽取结构化语义树
        DOM-->>Agent: 返回带交互锚点 ID 的不可信网页正文
    else 主动浏览器控制 (ChromeBridge Direct Tool)
        Agent->>CB: open_url / click / type / Web Agent 动作
        CB->>WS: 投递控制指令并等待导航代次稳定
        WS->>Ext: 执行标签页操控与 JEV 实体消歧
        Ext->>DOM: 触发交互并采集刷新后最新快照
        DOM-->>Agent: 返回操作状态 + 最新 page_info
    end
```

### 4.1 组件职责拆解

- **混合插件后端 ([`Plugin/ChromeBridge/ChromeBridge.js`](../Plugin/ChromeBridge/ChromeBridge.js))**：
  - **按需请求式观察 ([`Plugin/ChromeBridge/pageInfoPreprocessor.js`](../Plugin/ChromeBridge/pageInfoPreprocessor.js))**：仅当请求的真实 `system` 消息（或授权系统前缀消息）包含 `{{VCPChromePageInfo}}` 时按需采样一次当前页面；空闲态零轮询、零后台 DOM 监听开销，且将抽取结果明确标记为不可信外部网页数据。
  - **直接操控与智能刷新等待**：暴露 `open_url`、`click`、`type` 等同步工具动作，内置导航代次追踪与 [`Plugin/ChromeBridge/jevEntityService.js`](../Plugin/ChromeBridge/jevEntityService.js) 页面实体仲裁，操作完成后直接附带刷新后的最新页面快照返回。
- **内置 MV3 浏览器扩展 ([`Plugin/ChromeBridge/VCPChrome/`](../Plugin/ChromeBridge/VCPChrome/))**：
  - 包含 `manifest.json`、`background.js`、`content_script.js`、`popup.html` / `popup.js` 及 `webcore/` 运行时核心（含通用 Web Agent 协议、实体仲裁器与 ComfyUI 页面专用桥接适配器 `comfyui-page-adapter.js`）。用户在扩展弹窗中可一键开闭「页面监控」授权开关。
- **服务端托管浏览器运行时 ([`modules/browserRuntimeManager.js`](../modules/browserRuntimeManager.js))**：
  - 当开启 `VCP_BROWSER_RUNTIME_ENABLED=true` 时，自动探测本机 Chrome / Chromium / Edge 可执行文件，使用独立 `Plugin/ChromeBridge/managed-profile` 用户目录、暂存扩展副本与带 TTL 的 `managed-runtime-token.json` 按需拉起受控浏览器实例，并在空闲超时（`VCP_BROWSER_IDLE_TIMEOUT_MS`）或服务停机时完整回收进程树。

---

## 5. 多协议桥接与第三方前端生态适配

除官方桌面与移动端主力客户端 `VCPChat` 外，VCPToolBox 通过协议归一化路由与随仓前端增强脚本，无缝接入主流开源 AI 界面与多厂商 SDK。

### 5.1 多协议入站桥接 (`routes/protocolBridge.js` & `server.js`)

所有接入客户端均自动享有 VCPToolBox 的消息预处理器链、RAG 记忆召回、语义模型路由（`VCPModelAuto`）、VMP 多供应商模型目录扩展以及 `<<<[TOOL_REQUEST]>>>` 多轮工具执行循环：

| 协议标准 | 入站端点 | 承载模块 | 核心适配特性 |
| :--- | :--- | :--- | :--- |
| **OpenAI Chat Completions** | `POST /v1/chat/completions`<br/>`POST /v1/chatvcp/completions` | [`server.js`](../server.js) + [`modules/chatCompletionHandler.js`](../modules/chatCompletionHandler.js) | 原生主力协议；`/v1/chatvcp/completions` 强制回显 VCP 工具调用过程块；支持传入 `messageId` / `requestId` 配合 `POST /v1/interrupt` 实现流式优雅急停（详见 [`./emergency_stop_frontend_guide.md`](./emergency_stop_frontend_guide.md)） |
| **OpenAI Responses API** | `POST /v1/responses` | [`routes/protocolBridge.js`](../routes/protocolBridge.js) | 解析 `input` 消息项与推理内容，内置短窗重复重试抑制器（防止上游超时触发客户端重复提交导致二次 RAG 与工具副作用），输出标准 Responses JSON 或 SSE 事件流 |
| **Anthropic Messages API** | `POST /v1/messages` | [`routes/protocolBridge.js`](../routes/protocolBridge.js) | 转换 `system` 与多模态 `content` 块（文本/图像/工具结果），按 Anthropic `message_start` / `content_block_delta` / `message_stop` 规范回传流式或非流式响应 |
| **Google Gemini API** | `POST /v1beta/models/:model:generateContent`<br/>`POST /v1beta/models/:model:streamGenerateContent` | [`routes/protocolBridge.js`](../routes/protocolBridge.js) | 提取 `systemInstruction`、`contents` 与 `generationConfig`，兼容 Gemini 原生 SDK 与客户端直连 |
| **特殊模型白名单透传** | `POST /v1/chat/completions`<br/>`POST /v1/embeddings` | [`routes/specialModelRouter.js`](../routes/specialModelRouter.js) | 命中 `WhitelistImageModel` 或 `WhitelistEmbeddingModel` 时绕过提示词预处理与工具循环，直接向后端 API 高速透传多模态生图或向量化请求 |

### 5.2 OpenWebUI 增强套件 (`OpenWebUISub/`)

[`OpenWebUISub/`](../OpenWebUISub/) 目录提供面向 OpenWebUI 前端的 Tampermonkey 用户脚本与 Action Pipe 扩展：

- **零延迟多气泡 HTML 自动渲染器 ([`OpenWebUISub/openwebui_html_auto_render/`](../OpenWebUISub/openwebui_html_auto_render/))**：由前端脚本 `openwebui_html_auto_render_0.5.5.js` 与后端 Action 插件 `html_live_preview_0.3.0.py` 协同工作（原理详见 [`openwebui_html_auto_render.md`](../OpenWebUISub/openwebui_html_auto_render/openwebui_html_auto_render.md)），监听消息生成完毕信号自动拆分多代码块 `srcdoc` 并完成原生级自适应高度 iframe 挂载。
- **VCP 工具调用折叠美化脚本 (`OpenWebUI VCP Tool Call Display Enhancer.user.js`)**：自动识别对话流中的 VCP 工具请求与回执块，渲染为可折叠的结构化状态卡片。
- **图像灯箱与日记侧边栏增强**：`OpenWebUI Force HTML Image Renderer with Lightbox.user.js` 提供图片自适应渲染与全屏预览灯箱；`VCP_DailyNote_SidePanel.user.js` 在 OpenWebUI 界面旁挂载便捷的 VCP 日记查阅侧栏。

### 5.3 SillyTavern 与酒馆生态集成 (`Plugin/VCPTavern/` & `SillyTavernSub/`)

针对角色扮演与酒馆前端生态，VCPToolBox 提供前后端一体化的双层接入方案：

- **后端预设与世界书注入引擎 ([`Plugin/VCPTavern/`](../Plugin/VCPTavern/))**：作为消息预处理器在服务端接管复杂的提示词拼装、预设切换（`presets/*.json`，如日常对话、记忆增强、RPG 主持等）与世界书动态触发，并在管理控制台提供专属可视化编辑器 [`AdminPanel-Vue/src/views/VcptavernEditor.vue`](../AdminPanel-Vue/src/views/VcptavernEditor.vue)（说明见 [`Plugin/VCPTavern/README.md`](../Plugin/VCPTavern/README.md)）。
- **SillyTavern 前端配套资源 ([`SillyTavernSub/`](../SillyTavernSub/))**：随仓提供开箱即用的酒馆油猴脚本（`ST油猴插件-酒馆VCP-通知栏.js`、`ST油猴插件-酒馆VCP-VCP渲染.js`、`ST油猴插件-酒馆VCP-VCP时钟.js`）、工具调用正则优化规则（`ST正则 vcp调用优化1.json`、`ST正则 vcp调用优化2.json`）以及配套主题布局预设。
