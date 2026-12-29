# AdminPanel-Vue 与 Admin API 全栈开发指南

> **定位**：本文阐述 VCPToolBox 双进程管理面的运行时拓扑、`AdminPanel-Vue` 前端分层架构，以及新增 `/admin_api/*` 后端路由、Vue 页面视图、插件动态配置面板与仪表盘贡献卡片的标准全栈工作流。
>
> **关联手册**：
> - 前端与多端接入全景：[`./FRONTEND_COMPONENTS.md`](./FRONTEND_COMPONENTS.md)
> - 全量 HTTP API 与三端口鉴权规范：[`./API_ROUTES.md`](./API_ROUTES.md)
> - 仪表盘第三方贡献卡片开发指南：[`./DASHBOARD_CONTRIB_GUIDE.md`](./DASHBOARD_CONTRIB_GUIDE.md)
> - 霁月（Moonlight / ChiYue）上下文工作台规范：[`./MOONLIGHT_CHIYUE_V1.md`](./MOONLIGHT_CHIYUE_V1.md)
> - AdminPanel-Vue 工程内聚文档中心：[`../AdminPanel-Vue/docs/README.md`](../AdminPanel-Vue/docs/README.md)

---

## 目录

1. [双进程管理面架构与自愈构建管线](#1-双进程管理面架构与自愈构建管线)
2. [AdminPanel-Vue 前端架构与文档矩阵](#2-adminpanel-vue-前端架构与文档矩阵)
3. [工作流 A：新增 `/admin_api/<domain>` 后端路由](#3-工作流-a新增-admin_apidomain-后端路由)
4. [工作流 B：新增 Vue 视图、路由与强类型 API 服务](#4-工作流-b新增-vue-视图路由与强类型-api-服务)
5. [工作流 C：插件专属动态面板与仪表盘贡献卡片](#5-工作流-c插件专属动态面板与仪表盘贡献卡片)
6. [本地联调、构建校验与排障速查](#6-本地联调构建校验与排障速查)

---

## 1. 双进程管理面架构与自愈构建管线

VCPToolBox 将 Web 管理面与高负载 AI 对话/SSE 流式主进程物理隔离为双进程协同架构（由 [`ecosystem.config.js`](../ecosystem.config.js) 中的 `vcp-main` 与 `vcp-admin` 编排），确保主进程执行大规模向量检索或长耗时工具循环时，管理控制台始终保持毫秒级交互响应。

```mermaid
flowchart LR
    Browser["浏览器客户端\nAdminPanel-Vue SPA"]

    subgraph AdminProc["管理面板独立进程 · adminServer.js (ADMIN_PORT = PORT + 1)"]
        AuthA["adminAuth 中间件\ntrustRuntime.checkAdmin"]
        Static["静态资源与 SPA History 托管\nAdminPanel-Vue/dist + ensure_admin_panel.js"]
        LocalR["localAdminRouter (15 个无状态/文件 I/O 模块)\nsystem · logs · server · config · rag · agents ..."]
        Override["运行态显式代理覆盖\nmemory/profile · rag-tag-consistency · rag-active-full-training\nsemantic-router/preview · server/restart"]
        Proxy["兜底 HTTP 反向代理\n未匹配 /admin_api/* (含 multipart 流式透传)"]
    end

    subgraph MainProc["业务主进程 · server.js (PORT)"]
        Redirect["/AdminPanel 302 重定向\n跳转至 PORT + 1"]
        AuthM["adminAuth('api') + adminRoot"]
        FullAdmin["routes/adminPanelRoutes.js (全量 33 模块)\n+ /admin_api/forum/* + /admin_api/memory/threads/*"]
        PluginRoutes["插件四参数动态路由\nmodule.registerRoutes(app, adminApiRouter, ...)"]
        WS["WebSocketServer.js\n/VCPlog/browser-notifications?ticket=..."]
    end

    Browser -->|"GET /AdminPanel/*"| AuthA --> Static
    Browser -->|"HTTP /admin_api/*"| AuthA --> Override
    Override -->|"本地可闭环"| LocalR
    Override -->|"需主进程运行态"| Proxy
    LocalR -.->|"未命中本地路由"| Proxy
    Proxy -->|"http://127.0.0.1:PORT/admin_api/*"| AuthM
    AuthM --> FullAdmin
    AuthM --> PluginRoutes
    Browser -.->|"访问主端口 /AdminPanel"| Redirect
    Browser <-->|"60s HMAC Ticket 实时通知"| WS
```

### 1.1 职责切分与请求路由契约

| 运行节点 | 入口文件与监听端口 | 核心职责 | 路由与状态所有权边界 |
| :--- | :--- | :--- | :--- |
| **业务主进程** (`vcp-main`) | [`server.js`](../server.js) (`PORT`，默认 `6005`) | 承载 `/v1/*` AI 对话管线、`KnowledgeBaseManager`、`PluginManager`、`WebSocketServer` 与全量 `adminRoot` 路由树 | 浏览器直接访问主端口 `/AdminPanel` 时，经 `adminAuth('panel')` 校验后返回 `302` 重定向至 `PORT + 1`；持有唯一 SQLite/Rust 记忆运行时与活跃插件实例 |
| **管理面板进程** (`vcp-admin`) | [`adminServer.js`](../adminServer.js) (`ADMIN_PORT = PORT + 1`，默认 `6006`) | 托管 `AdminPanel-Vue/dist` 生产产物、处理 SPA History 回退、本地响应纯文件 I/O 管理接口并反向代理运行态接口 | 本地挂载 15 个轻量模块（`system`、`logs`、`server`、`config`、`rag`、`toolbox`、`agents`、`tvs`、`placeholderExplorer`、`schedules`、`newapiMonitor`、`cache`、`emojis`、`aiChat`、`semanticRouter`）；其余模块及插件动态路由全部透传至 `127.0.0.1:PORT` |
| **实时通知通道** | [`modules/browserNotificationTicket.js`](../modules/browserNotificationTicket.js) + [`WebSocketServer.js`](../WebSocketServer.js) | 向管理面板推送实时日志、插件事件与连接通知 | 前端先请求 `GET /admin_api/notifications/connection` 换取 60 秒有效期的 HMAC 签名票据（不暴露明文 `VCP_Key`），再直连主端口 `ws(s)://<host>:<PORT>/VCPlog/browser-notifications?ticket=<ticket>` |

### 1.2 运行态显式代理不变量

在 `adminServer.js` 中，部分本地挂载模块的个别子端点依赖主进程内存单例（如 `KnowledgeBaseManager`、`semanticModelRouter` 或主进程生命周期）。`adminServer.js` 在 `localAdminRouter` 之前注册了 5 组显式转发规则：

1. `GET /admin_api/system-monitor/memory/profile`：转发主进程采集热/冷记忆库真实内存剖面。
2. `POST|GET /admin_api/rag-tag-consistency/*`：转发主进程执行 Tag 一致性预检与写入。
3. `POST|GET /admin_api/rag-active-full-training*`：转发主进程触发主动浪潮全量训练。
4. `POST /admin_api/semantic-router/preview`：转发主进程借由 `RAGDiaryPlugin` 与 `semanticModelRouter` 计算实时余弦相似度排序。
5. `POST /admin_api/server/restart`：通知主进程执行 `gracefulShutdown` 优雅重启，避免误杀管理面板自身进程；同时提供 `POST /admin_api/config/main/reload-notify` 供主配置落盘后通知主进程热重载。

### 1.3 前端产物完整性校验与自愈构建

[`scripts/ensure_admin_panel.js`](../scripts/ensure_admin_panel.js) 负责保障 `AdminPanel-Vue/dist` 与源码同步：

- **完整性与新鲜度双检**：校验 `dist/index.html` 中引用的所有 `/AdminPanel/assets/*.js` 与 `*.css` 物理文件均存在且非空，并递归比对 `AdminPanel-Vue/src/`、`public/`、`package.json`、`vite.config.ts` 的最新 `mtime`。源码更新后会自动触发增量重编译。
- **缺省自愈占位页**：当 `adminServer.js` 启动或收到页面请求时若发现 `dist/index.html` 缺失，后台自动派生 `node scripts/ensure_admin_panel.js` 子进程构建，同时向浏览器返回每 3 秒自动刷新的初始化状态页（HTTP `503`），构建完成后自动切入正式 SPA。
- **手工构建命令**：仓库根目录提供 `npm run ensure:admin`（按需增量校验构建）与 `npm run build:admin`（`--force` 强制全量构建）。

---

## 2. AdminPanel-Vue 前端架构与文档矩阵

[`AdminPanel-Vue/`](../AdminPanel-Vue/) 基于 **Vue 3.5 + TypeScript 5.9 + Vite 8 + Pinia 3 + Vue Router 5** 构建，打包基础路径固定为 `base: "/AdminPanel/"`（见 [`AdminPanel-Vue/vite.config.ts`](../AdminPanel-Vue/vite.config.ts)）。

### 2.1 分层目录拓扑

```text
AdminPanel-Vue/src/
├── views/                  # 顶层业务页面视图（Dashboard、DailyNotesManager、PluginsHub 等）
├── components/             # 通用 UI 原语 (ui/)、布局骨架 (layout/) 与仪表盘卡片 (dashboard/)
│   └── dashboard/contrib/  # 零后端改动的发现式第三方贡献卡片与只读 cardSdk
├── pluginPanels/           # 按插件名动态挂载的专属配置面板（如 VMP/、GuanLan/）
├── dashboard/              # 仪表盘网格布局引擎、内置卡片注册表与宿主容器
├── app/routes/             # 路由单一真源（manifest.ts 元数据 + components.ts 懒加载映射）
├── router/                 # Vue Router 实例、登录态路由守卫与标题同步
├── stores/                 # Pinia 状态仓库（auth、app、diary、pluginConfig、notifications 等）
├── api/                    # 强类型领域 API 服务模块（基于 requestWithUi 与统一错误信封）
├── platform/               # 平台基础设施层（HTTP 客户端、401 会话过期总线、全局 Feedback 总线）
├── composables/            # 可复用组合式函数（防抖、异步轮询、脏状态守卫等）
└── types/                  # 跨模块共享 TypeScript 接口定义
```

### 2.2 前端子系统权威文档导航

`AdminPanel-Vue/docs/` 维护了前端内部各层的深度设计文档，开发前端特性时可按职责查阅：

| 专题领域 | 权威文档路径 | 核心覆盖内容 |
| :--- | :--- | :--- |
| **文档中心入口** | [`../AdminPanel-Vue/docs/README.md`](../AdminPanel-Vue/docs/README.md) | 前端新人上手路径、开发与排障索引 |
| **分层架构设计** | [`../AdminPanel-Vue/docs/ARCHITECTURE.md`](../AdminPanel-Vue/docs/ARCHITECTURE.md) | 五层垂直职责边界、单向依赖规则与数据流向 |
| **路由与导航真源** | [`../AdminPanel-Vue/docs/ROUTING.md`](../AdminPanel-Vue/docs/ROUTING.md) | `APP_ROUTE_MANIFEST` 元数据驱动侧栏、权限守卫与懒加载分割 |
| **状态管理规范** | [`../AdminPanel-Vue/docs/STATE_MANAGEMENT.md`](../AdminPanel-Vue/docs/STATE_MANAGEMENT.md) | Pinia Store 拆分准则、持久化策略与跨组件响应式协作 |
| **API 通信层** | [`../AdminPanel-Vue/docs/API_LAYER.md`](../AdminPanel-Vue/docs/API_LAYER.md) | `requestWithUi` 封装、超时重试、UI Loading/Toast 自动联动 |
| **平台基础设施** | [`../AdminPanel-Vue/docs/PLATFORM.md`](../AdminPanel-Vue/docs/PLATFORM.md) | `auth/session` 401 统一拦截、`feedbackBus` 消息反馈解耦 |
| **仪表盘网格系统** | [`../AdminPanel-Vue/docs/DASHBOARD_SYSTEM.md`](../AdminPanel-Vue/docs/DASHBOARD_SYSTEM.md) | V2 响应式网格引擎、内置卡片宿主与布局本地持久化 |
| **第三方卡片贡献** | [`./DASHBOARD_CONTRIB_GUIDE.md`](./DASHBOARD_CONTRIB_GUIDE.md) | `contrib/*Card.vue` 自动发现协议、`cardMeta` 与只读 `cardSdk` 白名单 |

---

## 3. 工作流 A：新增 `/admin_api/<domain>` 后端路由

后端管理接口统一挂载在 `/admin_api` 命名空间下，按业务域拆分为 [`routes/admin/`](../routes/admin/) 下的独立工厂模块（现行共 33 个域模块），由 [`routes/adminPanelRoutes.js`](../routes/adminPanelRoutes.js) 集中装配。

### 3.1 标准实现步骤

#### 步骤 1：在 `routes/admin/` 下创建域路由模块

新建 `routes/admin/<domain>.js`，导出接收依赖注入对象 `options` 的路由工厂函数（可参照 [`routes/admin/schedules.js`](../routes/admin/schedules.js) 或 [`routes/admin/semanticRouter.js`](../routes/admin/semanticRouter.js)）：

```javascript
'use strict';

const express = require('express');
const { safeFilePath } = require('../../modules/safeFilePath');

module.exports = function createDomainRoutes(options) {
    const { DEBUG_MODE, pluginManager, dailyNoteRootPath } = options;
    const router = express.Router();

    router.get('/<domain>/items', async (req, res) => {
        try {
            res.json({ success: true, items: [] });
        } catch (error) {
            if (DEBUG_MODE) console.error('[AdminAPI:<domain>] Read failed:', error);
            res.status(500).json({ error: 'Failed to load items', details: error.message });
        }
    });

    router.post('/<domain>/file', async (req, res) => {
        try {
            const { relativePath, content } = req.body || {};
            const targetPath = await safeFilePath(dailyNoteRootPath, relativePath);
            // 在已校验的安全路径边界内执行读写
            res.json({ success: true, path: targetPath });
        } catch (error) {
            const status = error.code === 'UNSAFE_PATH' ? 400 : 500;
            res.status(status).json({ error: error.message });
        }
    });

    return router;
};
```

#### 步骤 2：在 `routes/adminPanelRoutes.js` 注册挂载

打开 [`routes/adminPanelRoutes.js`](../routes/adminPanelRoutes.js)，在模块挂载区添加一行扁平挂载声明：

```javascript
mount("/", "<domain>"); // Handles /<domain>/*
```

`options` 注入容器由 `adminPanelRoutes.js` 统一构建，包含 `DEBUG_MODE`、`dailyNoteRootPath`、`pluginManager`、`knowledgeRootPath`、`getCurrentServerLogPath`、`agentDirPath`、`cachedEmojiLists`、`tvsDirPath`、`triggerRestart`、`semanticModelRouter`、`modelRedirectHandler`、`apiUrl`、`apiKey`、`tdbKnowledgeManager` 等核心句柄。

#### 步骤 3：确定双进程亲和策略

- **依赖主进程运行态的路由（推荐默认）**：只要路由访问了 `pluginManager`、热/冷记忆库管理器或内存态队列，**无需修改 `adminServer.js`**。`adminServer.js` 的兜底反向代理会自动将 `/admin_api/<domain>/*`（含 JSON、文本、表单及 `multipart/form-data` 文件流）转发给 `server.js`。
- **纯文件读写或无状态外部查询路由**：若希望在主进程重启期间仍由 `adminServer.js` 本地独立响应，可将该模块名加入 [`adminServer.js`](../adminServer.js) 的 `localModules` 数组，并确保其中任何写后热重载逻辑兼容 `mockPluginManager` 的空操作契约。

### 3.2 插件自托管 Admin API（零核心侵入扩展）

如果新增的管理接口归属于某个 `service` 或 `hybridservice` 插件（如 `Plugin/VMP/`、`Plugin/TimeGrain/`、`Plugin/VCPTavern/`、`Plugin/GuanLan/`），直接在插件入口导出**严格 4 参数签名**的 `registerRoutes` 钩子（[`Plugin.js`](../Plugin.js) 通过 `module.registerRoutes.length >= 4` 识别并传入已受 `adminAuth('api')` 保护的 `adminApiRouter`）：

```javascript
// Plugin/<MyPlugin>/index.js
function registerRoutes(app, adminApiRouter, pluginConfig, projectBasePath) {
    // 必须保留 4 个显式形参（勿在最后参数设默认值导致 function.length < 4）
    adminApiRouter.get('/my-plugin/status', (req, res) => {
        res.json({ enabled: true });
    });
}
```

### 3.3 安全与路径边界不变量

1. **统一凭据源**：所有 `/admin_api/*` 请求均须通过 `adminAuth` 校验。管理员凭据（`AdminUsername` / `AdminPassword`）存储于本地信任库 `VCPSafe`（由 [`modules/trustRuntime.js`](../modules/trustRuntime.js) 的 `checkAdmin()` 以进程级 HMAC 指纹和异步校验验证，绝不在常规环境变量或接口响应中回显明文）。
2. **安全文件路径守卫**：任何接受客户端文件名或相对路径的读写接口，统一调用 [`modules/safeFilePath.js`](../modules/safeFilePath.js)（`safeFilePath` / `resolveSafePath` / `assertSafePath`），一次性拦截 `..` 路径穿越、绝对路径、控制字符、Windows 保留设备名（`CON`/`NUL`/`COM1` 等）以及符号链接/目录联接点（Symlink / Junction）。
3. **高危操作二次动态验证码**：涉及宿主机敏感配置或命令审批的管理操作，结合 [`modules/captchaDecoder.js`](../modules/captchaDecoder.js) 读取 `Plugin/UserAuth` 生成的 6 位动态认证码进行二次核验。

---

## 4. 工作流 B：新增 Vue 视图、路由与强类型 API 服务

在 `AdminPanel-Vue` 中新增一个完整管理分区遵循 **API 服务 → 页面视图 → 路由清单单一真源** 的三步闭环，无需手动编写侧边栏 DOM。

```mermaid
flowchart LR
    S1["1. 定义强类型 API\nsrc/api/{domain}.ts\n导出至 src/api/index.ts"] --> S2["2. 编写 Vue 3 视图组件\nsrc/views/{FeatureView}.vue"]
    S2 --> S3["3. 注册路由单一真源\nsrc/app/routes/manifest.ts\nsrc/app/routes/components.ts"]
    S3 --> Auto["自动生效\n侧边栏分组导航 · 懒加载分包 · 登录守卫"]
```

### 步骤 1：在 `AdminPanel-Vue/src/api/` 创建领域 API 模块

使用 [`AdminPanel-Vue/src/api/requestWithUi.ts`](../AdminPanel-Vue/src/api/requestWithUi.ts) 发起请求，自动继承会话 Cookie / Basic Auth 认证、401 登录跳转拦截与统一错误提示（参照 [`AdminPanel-Vue/src/api/semanticRouter.ts`](../AdminPanel-Vue/src/api/semanticRouter.ts)）：

```typescript
// AdminPanel-Vue/src/api/<domain>.ts
import { requestWithUi, type RequestUiOptions } from "./requestWithUi";

export interface DomainItem {
  id: string;
  name: string;
  enabled: boolean;
}

const API_BASE = "/admin_api/<domain>";

export const domainApi = {
  async listItems(uiOptions: RequestUiOptions = { showLoader: false }) {
    return requestWithUi<{ success: boolean; items: DomainItem[] }>(
      { url: `${API_BASE}/items`, method: "GET" },
      uiOptions
    );
  },

  async saveItem(payload: DomainItem, uiOptions: RequestUiOptions = {}) {
    return requestWithUi<{ success: boolean }>(
      { url: `${API_BASE}/items`, method: "POST", body: payload },
      uiOptions
    );
  },
};
```

随后在 [`AdminPanel-Vue/src/api/index.ts`](../AdminPanel-Vue/src/api/index.ts) 中统一导出 `export { domainApi } from "./<domain>"` 及关联类型。

### 步骤 2：在 `AdminPanel-Vue/src/views/` 创建页面视图

复用 `src/components/ui/` 标准设计系统原语（`UiSettingsCard`、`UiButton`、`UiPageActions` 等），并通过 `<Teleport to="#page-header-actions">` 将页面主操作按钮挂载至顶栏操作区（参照 [`AdminPanel-Vue/src/views/ScheduleManager.vue`](../AdminPanel-Vue/src/views/ScheduleManager.vue) 或 [`AdminPanel-Vue/src/views/SemanticModelRouterEditor.vue`](../AdminPanel-Vue/src/views/SemanticModelRouterEditor.vue)）。

### 步骤 3：在 `src/app/routes/` 注册路由元数据与异步组件

1. **声明路由元数据**：在 [`AdminPanel-Vue/src/app/routes/manifest.ts`](../AdminPanel-Vue/src/app/routes/manifest.ts) 中将新 ID 加入 `AppRouteId` 联合类型，并在 `APP_ROUTE_MANIFEST` 中登记分组（`core` | `agentContent` | `knowledge` | `toolsPlugins`）、图标（Material Symbols 名称）与可选的插件依赖条件 `requiresPlugin`：

```typescript
{
  id: "my-feature-manager",
  routeName: "MyFeatureManager",
  path: "/my-feature-manager",
  title: "新功能管理",
  icon: "tune",
  requiresAuth: true,
  // requiresPlugin: "MyPlugin", // 可选：仅当指定插件启用时在侧栏展示并允许访问
  navGroup: "toolsPlugins",
  showInSidebar: true,
}
```

2. **绑定懒加载组件**：在 [`AdminPanel-Vue/src/app/routes/components.ts`](../AdminPanel-Vue/src/app/routes/components.ts) 的 `APP_ROUTE_COMPONENTS` 中补充同名键的动态导入：

```typescript
"my-feature-manager": () => import("@/views/MyFeatureManager.vue"),
```

完成后，[`AdminPanel-Vue/src/components/layout/Sidebar.vue`](../AdminPanel-Vue/src/components/layout/Sidebar.vue) 与 [`AdminPanel-Vue/src/router/index.ts`](../AdminPanel-Vue/src/router/index.ts) 会自动渲染侧栏入口并施加登录与插件启停守卫。

---

## 5. 工作流 C：插件专属动态面板与仪表盘贡献卡片

除了固定业务视图，`AdminPanel-Vue` 还提供两种基于 `import.meta.glob` 编译期自动发现的声明式扩展机制。

### 5.1 插件专属动态配置面板 (`src/pluginPanels/<PluginName>/index.vue`)

当某个本地插件拥有复杂的交互式管理界面（如供应商凭证状态机、内嵌实时终端等），无需在全局 `APP_ROUTE_MANIFEST` 硬编码独立一级路由，而是放入 `AdminPanel-Vue/src/pluginPanels/`：

- **自动发现契约**：[`AdminPanel-Vue/src/pluginPanels.ts`](../AdminPanel-Vue/src/pluginPanels.ts) 扫描 `./pluginPanels/*/index.vue`。目录名必须与插件 `plugin-manifest.json` 中的 `name` 严格一致（匹配正则 `/^[A-Za-z][A-Za-z0-9_-]{0,79}$/`）。
- **按需激活守卫**：`localPluginPanel(plugin)` 仅在 `!plugin.isDistributed && plugin.enabled === true` 时返回对应的异步组件。插件处于 `.json.block` 禁用态时，左侧导航与插件详情页零额外入口；一旦在面板启用该插件，侧栏 **「工具 & 插件」** 分组与 [`AdminPanel-Vue/src/views/PluginConfig.vue`](../AdminPanel-Vue/src/views/PluginConfig.vue) 会自动呈现其专属管理视图。
- **现网参考实现**：
  - [`AdminPanel-Vue/src/pluginPanels/VMP/index.vue`](../AdminPanel-Vue/src/pluginPanels/VMP/index.vue)（配合 `VmpProviders.vue` 调用 `/admin_api/vmp/providers` 与 `POST /admin_api/vmp/providers/:id/actions` 管理多模型供应商）。
  - [`AdminPanel-Vue/src/pluginPanels/GuanLan/index.vue`](../AdminPanel-Vue/src/pluginPanels/GuanLan/index.vue)（探测插件路由挂载态并内嵌观澜终端工作台）。

### 5.2 仪表盘第三方贡献卡片 (`src/components/dashboard/contrib/*Card.vue`)

若扩展目标是向首页仪表盘添加只读数据可视化小组件：

- 在 [`AdminPanel-Vue/src/components/dashboard/contrib/`](../AdminPanel-Vue/src/components/dashboard/contrib/) 下新建以 `Card.vue` 结尾的单文件组件并导出 `cardMeta`。
- 通过只读白名单 SDK [`AdminPanel-Vue/src/components/dashboard/contrib/_sdk.ts`](../AdminPanel-Vue/src/components/dashboard/contrib/_sdk.ts) 读取现有监控、日记、天气、日程等数据，无需改动任何后端路由或核心注册表。
- 完整的 `CardMeta` 字段规范、网格尺寸约束与样式主题壳层详见 [`./DASHBOARD_CONTRIB_GUIDE.md`](./DASHBOARD_CONTRIB_GUIDE.md)（示例见 [`ExampleCard.vue`](../AdminPanel-Vue/src/components/dashboard/contrib/ExampleCard.vue)、[`TimeGrainCard.vue`](../AdminPanel-Vue/src/components/dashboard/contrib/TimeGrainCard.vue)）。

---

## 6. 本地联调、构建校验与排障速查

### 6.1 前后端联调与质量门禁命令

```bash
# 1. 启动后端主服务 (PORT, 默认 6005)
node server.js

# 2. 前端热更新开发模式 (监听 5173，自动将 /admin_api 代理至 config.env 中的 PORT)
cd AdminPanel-Vue
npm run dev

# 3. 代码质量与类型检查（含排版守卫 check-typography-guard + ESLint + vue-tsc + Vitest）
npm run lint
npm run test
npm run build

# 4. 回到仓库根目录，执行产物完整性校验并启动独立管理面板进程 (PORT + 1)
cd ..
npm run build:admin
node adminServer.js
```

> 若需要将 Vite 开发服务器的 `/admin_api` 代理指向自定义后端地址（如指向 `adminServer.js` 的 `PORT + 1` 验证双进程代理行为），可在启动 `npm run dev` 时设置环境变量 `VCP_ADMIN_API_TARGET=http://localhost:6006`。

### 6.2 常见故障定位表

| 现象 | 根因定位 | 解决路径 |
| :--- | :--- | :--- |
| 访问 `/AdminPanel/` 显示「VCP 管理面板正在准备」 | `AdminPanel-Vue/dist/` 构建目录尚未生成 `dist/index.html` 或正在后台自愈编译 | 等待自动刷新完成，或在仓库根目录执行 `npm run build:admin` 查看详细编译输出 |
| 新增 `/admin_api/*` 接口在 `:5173` 可用，但在 `PORT + 1` 返回 `503` 或空运行态数据 | 该接口所在的模块被列入了 `adminServer.js` 的 `localModules`，但新端点依赖主进程 `pluginManager` 或 `KnowledgeBaseManager` | 将该端点移入独立路由模块（走 `adminServer.js` 兜底代理），或在 `adminServer.js` 的 `localAdminRouter` 之前添加显式主进程转发规则 |
| 插件 `registerRoutes` 中注册的 `adminApiRouter` 路由返回 `404` | `registerRoutes` 函数形参少于 4 个（或使用了默认参数导致 `fn.length < 4`），`Plugin.js` 按旧版 3 参数签名调用 | 确保导出函数签名为 `function registerRoutes(app, adminApiRouter, pluginConfig, projectBasePath)`，不带默认参数，并重启主服务完成挂载 |
| 新建 `pluginPanels/<Name>/index.vue` 未出现在侧栏 | 目录名与插件 `plugin-manifest.json` 的 `name` 大小写不一致，或插件当前处于禁用/分布式节点状态 | 核对 `plugin-manifest.json` 的 `name` 字段并在管理面板启用该本地插件，然后重新构建前端产物 |
