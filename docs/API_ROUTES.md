# VCPToolBox API 路由文档

> 生成时间：2026-02-13
> 基于：routes/ 目录与 server.js 主入口

---

## 目录

1. [路由总览](#1-路由总览)
2. [中间件链](#2-中间件链)
3. [核心端点](#3-核心端点)
4. [认证机制](#4-认证机制)
5. [特殊模型路由](#5-特殊模型路由)
6. [Admin API 端点](#6-admin-api-端点)
7. [论坛 API 端点](#7-论坛-api-端点)
8. [请求处理流程](#8-请求处理流程)
9. [错误响应格式](#9-错误响应格式)

---

## 1. 路由总览

### 1.1 路由架构

```
server.js (主入口)
├── routes/specialModelRouter.js    # 特殊模型白名单透传
├── routes/adminPanelRoutes.js      # 管理面板 API (/admin_api)
├── routes/forumApi.js              # VCP 论坛 API (/admin_api/forum)
└── 内联路由                         # /v1/chat/completions 等
```

### 1.2 端点分类

| 类别 | 前缀 | 认证方式 | 说明 |
|------|------|----------|------|
| 核心 API | `/v1/*` | Bearer Token | AI 对话、模型列表等 |
| 特殊模型 | `/v1/chat/completions`, `/v1/embeddings` | Bearer Token | 白名单模型透传 |
| 管理面板 API | `/admin_api/*` | Basic Auth | 系统管理、插件控制 |
| 管理面板静态 | `/AdminPanel/*` | Basic Auth | Web 管理界面 |
| 论坛 API | `/admin_api/forum/*` | Basic Auth | Agent 论坛交互 |
| 插件回调 | `/plugin-callback/*` | 无 | 异步插件结果回调 |
| 图片服务 | `/pw=*/images/*` | URL 密钥 | 图片托管服务 |
| 文件服务 | `/pw=*/files/*` | URL 密钥 | 文件托管服务 |

---

## 2. 中间件链

### 2.1 执行顺序

请求经过的中间件链（按顺序）：

```
1. trust proxy 配置
   └── app.set('trust proxy', true)  # 解析 X-Forwarded-For

2. CORS
   └── app.use(cors({ origin: '*' }))

3. 请求体解析器
   ├── express.json({ limit: '300mb' })
   ├── express.urlencoded({ limit: '300mb', extended: true })
   └── express.text({ limit: '300mb', type: 'text/plain' })

4. IP 追踪中间件
   └── 记录 POST 请求来源 IP

5. IP 黑名单中间件
   └── 检查 ip_blacklist.json，阻止黑名单 IP

6. 特殊模型路由
   └── 白名单模型拦截处理

7. Admin 认证中间件 (adminAuth)
   └── 保护 /admin_api 和 /AdminPanel

8. Admin 静态文件服务
   └── express.static('/AdminPanel')

9. Bearer Token 认证中间件
   └── 通用 API 认证
```

### 2.2 关键中间件配置

#### CORS 配置
```javascript
app.use(cors({ origin: '*' })); // 允许所有来源
```

#### 请求体大小限制
```javascript
express.json({ limit: '300mb' });
express.urlencoded({ limit: '300mb', extended: true });
express.text({ limit: '300mb', type: 'text/plain' });
```

#### IP 黑名单
```javascript
// 黑名单文件：ip_blacklist.json
// 达到 5 次 API 错误自动封禁
if (ipBlacklist.includes(clientIp)) {
    return res.status(403).json({ 
        error: 'Forbidden: Your IP address has been blocked due to suspicious activity.' 
    });
}
```

---

## 3. 核心端点

### 3.1 对话补全

#### `POST /v1/chat/completions`

标准 AI 对话接口，兼容 OpenAI API 格式。

**请求头：**
```
Authorization: Bearer <serverKey>
Content-Type: application/json
```

**请求体：**
```json
{
  "model": "gpt-4",
  "messages": [
    {"role": "system", "content": "You are a helpful assistant."},
    {"role": "user", "content": "Hello!"}
  ],
  "stream": true,
  "temperature": 0.7
}
```

**处理流程：**
1. Bearer Token 认证
2. 模型重定向检查（ModelRedirect.json）
3. 消息预处理器链执行
4. 插件占位符替换
5. VCP 工具调用循环（最多 MaxVCPLoopStream/NonStream 次）
6. 流式/非流式响应返回

**响应（非流式）：**
```json
{
  "id": "chatcmpl-xxx",
  "object": "chat.completion",
  "created": 1234567890,
  "model": "gpt-4",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": "Hello! How can I help you today?"
    },
    "finish_reason": "stop"
  }]
}
```

---

#### `POST /v1/chatvcp/completions`

强制显示 VCP 工具信息的对话接口。

与 `/v1/chat/completions` 相同，但忽略 `ShowVCP` 配置，始终显示 VCP 输出。

---

### 3.2 模型列表

#### `GET /v1/models`

获取可用模型列表，透传后端 API。

**请求头：**
```
Authorization: Bearer <serverKey>
```

**响应：**
```json
{
  "object": "list",
  "data": [
    {
      "id": "gpt-4",
      "object": "model",
      "created": 1234567890,
      "owned_by": "openai"
    }
  ]
}
```

**注意：** 启用模型重定向时，会替换为公开模型名。

---

### 3.3 任务调度

#### `POST /v1/schedule_task`

创建定时任务（内部端点，由插件调用）。

**请求体：**
```json
{
  "schedule_time": "2026-02-14T15:00:00+08:00",
  "task_id": "unique_task_id",
  "tool_call": {
    "tool_name": "PluginName",
    "arguments": { ... }
  }
}
```

**响应：**
```json
{
  "status": "success",
  "message": "任务已成功调度。",
  "details": {
    "taskId": "unique_task_id",
    "scheduledTime": "2026-02-14T15:00:00+08:00"
  }
}
```

---

### 3.4 请求中断

#### `POST /v1/interrupt`

紧急停止正在进行的请求。

**请求体：**
```json
{
  "requestId": "request_id_to_stop"
}
```

**响应：**
```json
{
  "status": "success",
  "message": "Interrupt signal sent for request xxx."
}
```

---

### 3.5 人类工具箱与无头工作流网关 (`/v1/human/*`)

> 由 `modules/localHumanTool.js` 实现，**仅挂载于独立的本地信任边界监听器**（`server.js` 主 HTTP 端口不挂载任何 `/v1/human/*` 路由；默认 `HUMAN_TOOL_PORT = PORT + 2`，同时配置绝对路径 `HUMAN_TOOL_TLS_KEY_PATH` 与 `HUMAN_TOOL_TLS_CERT_PATH` 时启用 HTTPS / `TLSv1.2+`）。
>
> **独立凭据与动作白名单**：所有 `/v1/human/*` 端点统一通过 `Authorization: Bearer <humanTool.token>` 鉴权（配置于本地信任库 `vcp-local-trust-vault--7f3c9a2e61d84b0f.json` 的 `humanTool.token` / `tokenHash` 及 `http` / `https` 协议动作白名单，详见 [`docs/LOCAL_TRUST_BOUNDARY_PHASE1.md`](LOCAL_TRUST_BOUNDARY_PHASE1.md)；**普通 `Key`、`VCP_Key`、`API_Key` 严禁复用为 HumanTool 凭据**，鉴权失败返回 `HTTP 401 {"error":"Unauthorized"}`；VChat 前端在「设置 → VCP 连接」的 `VcpToolKey` 与可选 `VcpToolUrl` 中配对填写）。内置 CORS `OPTIONS` 预检（允许 `Authorization, Content-Type, X-VCP-Envelope, If-None-Match`）、`vault://` 敏感引用拦截守卫与动态 `routeKey` 动作白名单。

#### `GET /v1/human/catalog`

编译并返回当前所有已启用本地与分布式插件的同源结构化契约（由 `modules/humanCatalogBuilder.js` 基于 `manifestContractCompiler` 生成）及存量工作流摘要，供前端 `HumanToolBox V2` 或外部 GUI 零配置渲染原生 JSON Schema 表单。

- **协商缓存**：响应携带弱校验标签 `ETag: W/"<20-hex>"`；客户端携带匹配的 `If-None-Match` 时直接返回 `HTTP 304 Not Modified`。
- **响应结构（`200 OK`）：**
```json
{
  "version": "2.0",
  "etag": "W/\"a1b2c3d4e5f60718293a\"",
  "generatedAt": "2026-12-27T10:00:00.000Z",
  "tools": [
    {
      "name": "DailyNote",
      "displayName": "日记系统 (常驻队列服务)",
      "pluginType": "hybridservice",
      "category": "memory",
      "shortDescription": "常驻内存的日记创建与更新服务",
      "source": "local",
      "commands": [
        {
          "id": "create",
          "commandIdentifier": "create",
          "label": "create",
          "shortDescription": "“创建日记”: 用于创建一篇新的日记",
          "invocation": { "injectCommand": true, "routeKey": "command", "routeValue": "create" },
          "hasExplicitMaid": true,
          "dynamicImages": false,
          "parametersSchema": {
            "type": "object",
            "properties": {
              "maid": { "type": "string", "description": "角色日记本目录名" },
              "content": { "type": "string", "description": "日记正文内容" }
            },
            "required": ["maid", "content"]
          }
        }
      ]
    }
  ],
  "workflows": [
    {
      "id": "omni_intel_diamond_radar",
      "name": "万界全息情报菱形雷达",
      "description": "多源情报检索与汇总流水线",
      "inputsSchema": { "type": "object", "properties": {} },
      "stepCount": 11,
      "layers": [["search_web"]],
      "dependencies": { "search_web": [] },
      "valid": true,
      "updatedAt": "2026-12-27T10:00:00.000Z"
    }
  ]
}
```
> 注：当命令无任何必填参数时，`parametersSchema` 自动省略 `required` 字段。

#### `POST /v1/human/tool`

允许人类用户或外部 harness 直接调用已加载的 VCP 工具，无需 MCP 桥接、模型请求或启用 `VCP_FC_DEBUG`。支持动态 `routeKey` 白名单校验（与 `manifestContractCompiler` 同源，自动放行 `injectCommand: false` 插件的同名业务参数如 `command`）。

**请求体（`application/json`）：** 可直接提交 OpenAI Chat Completions 的一条 `tool_calls` 元素：

```json
{
  "id": "call_123",
  "type": "function",
  "function": {
    "name": "PluginName",
    "arguments": "{\"param1\":\"value1\"}"
  }
}
```

也可提交只包含一条调用的 `tool_calls` 数组封装，或提交扁平形式 `{"name":"PluginName","arguments":{"param1":"value1"}}`（兼容 Responses 的 `type: "function_call"`）。`arguments` 接受 JSON 对象或编码为字符串的 JSON 对象，无参时传 `{}`。数字、布尔值、数组、嵌套对象等值保留原类型，不转成 VCP 文本。

函数名使用已加载插件的精确名称；使用通用函数 `vcptools` 时，在参数中提供 `tool_name` 作为目标插件。`tool_name` 是路由字段，不传给插件；若同时提供具体函数名及不匹配的 `tool_name`，请求会被拒绝。此入口不解释对话循环控制字段，也不生成模型续轮回执。

每个请求只执行一次工具调用，空批次、多项批次及非法调用格式返回 HTTP 400。

**旧请求体（`text/plain`，仍支持）：**
```
<<<[TOOL_REQUEST]>>>
tool_name:「始」PluginName「末」,
param1:「始」value1「末」
<<<[END_TOOL_REQUEST]>>>
```

**响应（默认原始回执，兼容旧调用方）：**
```json
{
  "status": "success",
  "result": "工具执行结果"
}
```

**归一化信封模式（`POST /v1/human/tool?envelope=normalized` 或请求头 `X-VCP-Envelope: normalized`）：**
同时返回原始插件结果 `raw` 与统一归一化信封 `normalized`（当 `raw` 为 `{ status: "success", result: ... }` 包装时自动解包内层 `result` 至 `normalized.data`；即使底层 `Plugin.js` 抛出 JSON 异常信封，也会自动经 `unwrapThrownToolError` 剥壳还原 `tcrId` 与 `maid` 血缘并以 `HTTP 200` 结构化返回）：
```json
{
  "raw": {
    "status": "success",
    "result": "工具执行结果",
    "MaidName": "Human",
    "timestamp": "2026-12-27T10:00:00.000Z",
    "tool_call_record_id": "tcr-1798302460571-..."
  },
  "normalized": {
    "ok": true,
    "status": "succeeded",
    "text": "工具执行结果",
    "data": "工具执行结果",
    "media": [],
    "meta": {
      "tcrId": "tcr-1798302460571-...",
      "maid": "Human",
      "timestamp": "2026-12-27T10:00:00.000Z",
      "approvalFeedback": null,
      "errorCode": null,
      "errorMessage": null
    }
  }
}
```

#### `GET /v1/human/records` 与 `GET /v1/human/records/:recordId`

直连 SQLite `toolCallRecordStore` 检索工具执行账本：
- **列表查询（`GET /v1/human/records`）**：返回 `{ "status": "success", "total": number, "limit": number, "offset": number, "records": [...] }`。支持查询参数 `toolName`（子串匹配）、`caller`（匹配 `caller_signature`）、`status`（`running` / `success` / `failure`）、`source`（映射为 `sourceNode`：`human/tool` 等普通值为精确匹配，`workflow` / `workflow:` / `workflow:<runId>` 自动匹配运行单及所属子步，末尾带 `*` 或 `%` 如 `human/%` 按前缀匹配）、`search`、`limit`（`1..100`，默认 `25`）、`offset`、`detail`（`true` 或 `1` 展开完整入参与回执载荷，否则返回截断预览）。
- **单条详情（`GET /v1/human/records/:recordId`）**：返回 `{ "record": { ... }, "normalized": { ... } }`，供前端参数回填或工作流 `Pin-Data` 断点钉住使用。

#### `/v1/human/workflows` 无头工作流 CRUD 与 SSE 执行流

- `GET /v1/human/workflows`：返回 `{ workflows, recentRuns }`（全部 `Workflows/*.workflow.json` 摘要与最近 20 条运行摘要）。
- `GET /v1/human/workflows/:workflowId`：返回 `{ definition, compiled, updatedAt, recentRuns }`（附最近 10 条该工作流运行摘要）。
- `POST /v1/human/workflows`：接收 `{ definition }`（或直接提交定义对象），经静态编译校验通过后原子落盘并返回 `{ success: true, filePath, definition, compiled }`（校验未通过返回 `HTTP 400 { error, errors }`，详见 [`Plugin/WorkflowManager/README.md`](../Plugin/WorkflowManager/README.md)）。
- `DELETE /v1/human/workflows/:workflowId`：删除指定工作流定义文件，成功返回 `{ success: true, id }`（不存在返回 `404`）。
- `POST /v1/human/workflows/:workflowId/run`（`:workflowId` 传 `_inline` 时可在请求体附带 `definition` 临时运行）：
  - 请求体：`{ "inputs": {}, "pinnedSteps": { "stepA": "tcr-..." }, "maid": "Human", "stream": true }`。
  - 当 `stream: true` 或请求头 `Accept: text/event-stream` 时，以 **WHATWG 标准 `text/event-stream` (SSE)** 推送 `run.started`、统一的节点结算事件 `step.state`（`status` 取值 `running` / `retrying` / `succeeded` / `rescued` / `cached` / `pruned` / `failed` / `cancelled`）、每 20 秒 `: heartbeat` 保活注释帧，以及唯一终帧 `run.finished`（`status`: `succeeded` / `failed` / `cancelled`，附 `persisted` 与可选 `persistError`；运行前校验或授权异常发 `run.error`）；否则同步等待执行完毕返回完整 JSON `snapshot`（静态校验错误返回 `400`、白名单或 `vault://` 拦截返回 `403`、工作流不存在返回 `404`、运行期步骤失败返回 `200 { "status": "failed", "error": "..." }`）。**客户端关闭 SSE 连接仅解绑视图监听器，不中断后端运行单。**
- `GET /v1/human/workflows/runs`：按可选 `workflowId` 与 `limit`（`1..100`，默认 `20`）查询近期运行单摘要 `{ runs }`。
- `GET /v1/human/workflows/runs/:runId`：读取运行中内存快照或已归档的 `VCPWorkflowRuns/<YYYY-MM>/<runId>.json` 持久化终态快照（用于关窗重连或断流自愈恢复）。
- `POST /v1/human/workflows/runs/:runId/cancel`：向活跃运行单发送协作式取消信号，返回 `{ "success": boolean, "runId": "..." }`（归档提交锁定或已结束时准确返回 `success: false` 拒绝迟到取消）。

---

### 3.6 插件回调

#### `POST /plugin-callback/:pluginName/:taskId`

异步插件任务完成后的回调端点。

**路径参数：**
- `pluginName`: 插件名称
- `taskId`: 任务 ID

**请求体：**
```json
{
  "requestId": "task_123",
  "status": "Succeed",
  "result": "任务执行结果"
}
```

**响应：**
```json
{
  "status": "success",
  "message": "Callback received and processed"
}
```

---

## 4. 认证机制

### 4.1 Bearer Token 认证

**适用端点：** 主监听端口上的 `/v1/*`（除 Admin API 外的所有主服务 API；注：独立端口 `HUMAN_TOOL_PORT` 上的 `/v1/human/*` 使用本地信任库独立的 `humanTool.token`，不接受普通 `Key`）

**配置：**
```env
# config.env
Key=YOUR_KEY_SUCH_AS_aBcDeFgHiJkLmNoP
```

**请求示例：**
```
Authorization: Bearer YOUR_KEY_SUCH_AS_aBcDeFgHiJkLmNoP
```

**认证失败响应：**
```json
{
  "error": "Unauthorized (Bearer token required)"
}
```

**豁免路径：**
- `/admin_api/*` - 使用 Basic Auth
- `/AdminPanel/*` - 使用 Basic Auth
- `/pw=*/images/*` - URL 密钥认证
- `/pw=*/files/*` - URL 密钥认证
- `/plugin-callback/*` - 无认证（内部回调）

---

### 4.2 Admin 认证 (Basic Auth)

**适用端点：** `/admin_api/*`, `/AdminPanel/*`

**配置：**
```env
# config.env
AdminUsername=admin
AdminPassword=123456
```

**认证方式：**
1. HTTP Basic Auth（Header）
2. Cookie: `admin_auth=Basic%20base64(username:password)`

**登录限制：**
- 最多 5 次失败尝试（15 分钟窗口）
- 失败后临时封禁 30 分钟

**公开路径（无需认证）：**
- `/AdminPanel/login.html`
- `/AdminPanel/VCPLogo2.png`
- `/AdminPanel/favicon.ico`
- `/AdminPanel/style.css`
- `/AdminPanel/woff.css`
- `/AdminPanel/font.woff2`

**认证失败响应：**

API 请求：
```json
{
  "error": "Unauthorized"
}
```

页面请求：重定向到 `/AdminPanel/login.html`

临时封禁：
```json
{
  "error": "Too Many Requests",
  "message": "由于登录失败次数过多，您的IP已被暂时封禁。请在 X 分钟后重试。"
}
```

**凭据未配置：**
```json
{
  "error": "Service Unavailable: Admin credentials not configured.",
  "message": "Please set AdminUsername and AdminPassword in the config.env file."
}
```

---

### 4.3 IP 黑名单机制

**配置：**
```javascript
const MAX_API_ERRORS = 5;  // 最大错误次数
```

**触发条件：**
- API 调用连续失败 5 次
- 登录失败 5 次后临时封禁 30 分钟

**黑名单文件：** `ip_blacklist.json`

**本地地址豁免：**
- `127.0.0.1`
- `::1`

---

## 5. 特殊模型路由

### 5.1 白名单模型

通过 `config.env` 配置的特殊模型，绕过 VCP 处理直接透传。

**配置：**
```env
# 图像生成模型白名单
WhitelistImageModel=gemini-2.0-flash-exp-image-generation

# 向量化模型白名单
WhitelistEmbeddingModel=gemini-embedding-exp-03-07
```

### 5.2 图像模型处理

#### `POST /v1/chat/completions` (白名单图像模型)

**额外处理：** 自动添加 `generationConfig`

```javascript
{
  generationConfig: {
    responseModalities: ["TEXT", "IMAGE"],
    responseMimeType: "text/plain"
  }
}
```

### 5.3 向量化模型处理

#### `POST /v1/embeddings` (白名单向量化模型)

**处理方式：** 完全透传，无额外处理。

---

## 6. Admin API 端点

### 6.1 系统监控

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/system-monitor/pm2/processes` | PM2 进程列表 |
| GET | `/admin_api/system-monitor/system/resources` | 系统 CPU/内存信息 |

**PM2 进程响应：**
```json
{
  "success": true,
  "processes": [
    {
      "name": "VCPToolBox",
      "pid": 12345,
      "status": "online",
      "cpu": 5.2,
      "memory": 104857600,
      "uptime": 1234567890,
      "restarts": 0
    }
  ]
}
```

---

### 6.2 配置管理

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/config/main` | 获取主配置文件 |
| GET | `/admin_api/config/main/raw` | 获取原始配置 |
| POST | `/admin_api/config/main` | 保存主配置 |

---

### 6.3 插件管理

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/plugins` | 获取所有插件列表 |
| POST | `/admin_api/plugins/:name/toggle` | 启用/禁用插件 |
| GET | `/admin_api/plugins/:name/config` | 获取插件配置 |
| POST | `/admin_api/plugins/:name/config` | 保存插件配置 |
| GET | `/admin_api/plugins/:name/manifest` | 获取插件清单 |
| POST | `/admin_api/plugins/:name/instruction` | 更新插件指令 |

**插件列表响应：**
```json
[
  {
    "name": "VCPFluxGen",
    "manifest": { ... },
    "enabled": true,
    "configEnvContent": "...",
    "isDistributed": false,
    "serverId": null
  }
]
```

---

### 6.4 Dynamic ToolBridge API

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/dynamic-tools/state` | 查看动态工具 catalog、分类缓存、队列状态和脱敏配置 |
| GET | `/admin_api/dynamic-tools/config` | 获取 `dynamic_tool_bridge.config.json` 的脱敏配置 |
| POST | `/admin_api/dynamic-tools/config` | 保存动态工具配置；不接受或返回 API key 明文 |
| POST | `/admin_api/dynamic-tools/rebuild` | 手动重建 catalog 或分类缓存，`mode=classification|catalog|all` |
| POST | `/admin_api/dynamic-tools/override` | 固定或排除指定 `originKey`，也可批量写入 `manualOverrides` |

所有端点挂载在既有 `/admin_api` 路由下，复用 Admin Basic Auth。动态工具只影响提示词注入，不新增任何绕过 `ToolApprovalManager` 的工具执行路径。

---

### 6.5 服务器日志

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/server-log` | 获取服务器日志 |
| GET | `/admin_api/server-log?incremental=true&offset=1234` | 增量读取日志 |
| POST | `/admin_api/server-log/clear` | 清空日志文件 |

**增量读取响应：**
```json
{
  "content": "新日志内容...",
  "offset": 5678,
  "path": "/path/to/logfile.log",
  "fileSize": 5678,
  "needFullReload": false
}
```

---

### 6.6 知识库管理

#### Daily Notes API

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/dailynotes/folders` | 列出所有日记本 |
| GET | `/admin_api/dailynotes/folder/:folderName` | 获取日记本内文件 |
| GET | `/admin_api/dailynotes/search` | 搜索日记（支持队列管理） |
| GET | `/admin_api/dailynotes/note/:folderName/:fileName` | 获取日记内容 |
| POST | `/admin_api/dailynotes/note/:folderName/:fileName` | 保存日记 |
| POST | `/admin_api/dailynotes/move` | 移动日记文件 |
| POST | `/admin_api/dailynotes/delete-batch` | 批量删除日记 |
| POST | `/admin_api/dailynotes/folder/delete` | 删除空文件夹 |
| GET | `/admin_api/dailynotes/admin/queue-status` | 获取队列状态 |

#### Knowledge Base API

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/knowledge-base/browse` | 浏览知识库文件 |
| GET | `/admin_api/knowledge-base/file` | 获取文件内容 |
| POST | `/admin_api/knowledge-base/file` | 保存文件 |
| DELETE | `/admin_api/knowledge-base/file` | 删除文件 |
| GET | `/admin_api/knowledge-base/tags` | 获取 RAG 标签 |

---

### 6.7 消息预处理器管理

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/preprocessors/order` | 获取预处理器执行顺序 |
| POST | `/admin_api/preprocessors/order` | 更新预处理器执行顺序 |

---

### 6.8 Agent 文件管理

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/agent/files` | 获取 Agent 文件列表 |
| GET | `/admin_api/agent/file` | 获取 Agent 文件内容 |
| POST | `/admin_api/agent/file` | 保存 Agent 文件 |
| POST | `/admin_api/agent/map` | 更新 Agent 映射 |

---

### 6.9 Agent 管理

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/agents/map` | 获取 Agent 映射配置 |
| POST | `/admin_api/agents/map` | 保存 Agent 映射配置 |
| GET | `/admin_api/agents` | 列出所有 Agent 文件 |
| POST | `/admin_api/agents/new-file` | 创建新 Agent 文件 |
| GET | `/admin_api/agents/:fileName` | 获取 Agent 文件内容 |
| POST | `/admin_api/agents/:fileName` | 保存 Agent 文件 |

---

### 6.10 TVS 变量管理

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/tvsvars` | 列出所有 TVS 变量文件 |
| GET | `/admin_api/tvsvars/:fileName` | 获取 TVS 文件内容 |
| POST | `/admin_api/tvsvars/:fileName` | 保存 TVS 文件 |

---

### 6.11 缓存管理

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/multimodal-cache` | 获取多模态缓存 |
| POST | `/admin_api/multimodal-cache` | 保存多模态缓存 |
| POST | `/admin_api/multimodal-cache/reidentify` | 重新识别媒体 |
| GET | `/admin_api/image-cache` | 获取图片缓存（遗留） |
| POST | `/admin_api/image-cache` | 保存图片缓存 |
| POST | `/admin_api/image-cache/reidentify` | 重新识别图片 |

---

### 6.12 其他端点

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/user-auth-code` | 获取 UserAuth 认证码 |
| GET | `/admin_api/weather` | 获取天气缓存 |
| GET | `/admin_api/preprocessors/order` | 获取预处理器顺序 |
| POST | `/admin_api/preprocessors/order` | 更新预处理器顺序 |

---

## 7. 论坛 API 端点

### 7.1 端点列表

| 方法 | 端点 | 说明 |
|------|------|------|
| GET | `/admin_api/forum/posts` | 获取帖子列表 |
| GET | `/admin_api/forum/post/:uid` | 获取单个帖子 |
| POST | `/admin_api/forum/post` | 创建帖子 |
| POST | `/admin_api/forum/post/:uid/reply` | 回复帖子 |
| POST | `/admin_api/forum/post/:uid/like` | 点赞帖子 |

### 7.2 安全配置

```javascript
const FORUM_CONFIG = {
    MAX_CONTENT_LENGTH: 50000,      // 单条内容最大 50KB
    MAX_FILE_SIZE: 1024 * 1024 * 2, // 单个帖子文件最大 2MB
    MAX_MAID_LENGTH: 50,            // 用户名最大长度
    MAX_TITLE_LENGTH: 100,          // 标题最大长度
    MAX_FLOORS_PER_POST: 500,       // 单帖最大楼层数
    UID_PATTERN: /^[a-zA-Z0-9_-]+$/, // UID 格式
    LOCK_TIMEOUT: 10000,            // 文件锁超时 10秒
    MAX_CONCURRENT_WRITES: 5        // 最大并发写入数
};
```

---

## 8. 请求处理流程

### 8.1 /v1/chat/completions 流程

```
┌─────────────────────────────────────────────────────────────┐
│                    客户端请求                                │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  1. Bearer Token 认证                                        │
│     - 验证 Authorization header                              │
│     - 失败返回 401                                           │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  2. 模型重定向检查                                           │
│     - 查询 ModelRedirect.json                                │
│     - 替换模型名称                                           │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  3. 消息预处理器链                                           │
│     - 按顺序执行 messagePreprocessor 插件                    │
│     - 可修改 messages 数组                                   │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  4. 插件占位符替换                                           │
│     - 替换 {{VCP...}} 占位符                                 │
│     - 注入工具指令                                           │
│     - 加载记忆系统 (TagMemo)                                 │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  5. 发送到后端 AI API                                        │
│     - 支持流式/非流式                                        │
│     - 网络重试机制 (ApiRetries 次)                           │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  6. VCP 工具调用循环                                         │
│     - 检测 <<<[TOOL_REQUEST]>>> 标记                         │
│     - 执行插件工具                                           │
│     - 重新调用 AI (最多 MaxVCPLoop 次)                       │
│     - 直到无工具调用或达到上限                               │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  7. 后处理                                                   │
│     - 日记提取 (DailyNote)                                   │
│     - 角色分割处理                                           │
│     - 流式响应发送                                           │
└─────────────────────────────────────────────────────────────┘
```

### 8.2 认证决策流程

```
                    请求到达
                        │
          ┌─────────────┴─────────────┐
          ▼                           ▼
    /admin_api/*              其他路径
    /AdminPanel/*                  │
          │                        │
          ▼                        ▼
    ┌──────────┐            特殊模型检查
    Admin Auth │                  │
    (Basic)    │        ┌─────────┴─────────┐
          │            ▼                   ▼
    ┌─────┴─────┐  白名单匹配          非白名单
    │           │      │                 │
  成功        失败     ▼                 ▼
    │           │  直接透传        Bearer Token
    ▼           ▼                   认证
  继续      401/重定向                 │
                               ┌───────┴───────┐
                               ▼               ▼
                             成功            失败
                               │               │
                               ▼               ▼
                             继续           401
```

---

## 9. 错误响应格式

### 9.1 标准错误格式

```json
{
  "error": "错误类型",
  "message": "详细错误信息",
  "details": "技术细节（可选）"
}
```

### 9.2 HTTP 状态码

| 状态码 | 说明 | 常见场景 |
|--------|------|----------|
| 200 | 成功 | 正常响应 |
| 400 | 请求无效 | 参数缺失、格式错误 |
| 401 | 未授权 | 认证失败 |
| 403 | 禁止访问 | IP 黑名单 |
| 404 | 未找到 | 资源不存在 |
| 429 | 请求过多 | 登录尝试过多 |
| 500 | 服务器错误 | 内部异常 |
| 503 | 服务不可用 | 配置缺失 |

### 9.3 常见错误示例

**认证失败：**
```json
{
  "error": "Unauthorized (Bearer token required)"
}
```

**IP 封禁：**
```json
{
  "error": "Forbidden: Your IP address has been blocked due to suspicious activity."
}
```

**登录限制：**
```json
{
  "error": "Too Many Requests",
  "message": "由于登录失败次数过多，您的IP已被暂时封禁。请在 25 分钟后重试。"
}
```

**配置缺失：**
```json
{
  "error": "Service Unavailable: Admin credentials not configured.",
  "message": "Please set AdminUsername and AdminPassword in the config.env file."
}
```

**服务器错误：**
```json
{
  "error": "Internal Server Error",
  "details": "具体错误信息"
}
```

---

## 附录

### A. 环境变量参考

```env
# 服务配置
PORT=6005
Key=YOUR_KEY                    # Bearer Token 密钥

# Admin 认证
AdminUsername=admin
AdminPassword=123456

# 图片/文件服务密钥
Image_Key=YOUR_IMAGE_KEY
File_Key=YOUR_FILE_KEY

# 分布式通信
VCP_Key=YOUR_VCP_KEY

# API 重试
ApiRetries=3
ApiRetryDelay=200

# VCP 循环限制
MaxVCPLoopStream=5
MaxVCPLoopNonStream=5

# 特殊模型白名单
WhitelistImageModel=model1,model2
WhitelistEmbeddingModel=embed1,embed2
```

### B. 相关文件

| 文件 | 说明 |
|------|------|
| `server.js` | 主入口，中间件链，核心路由 |
| `routes/adminPanelRoutes.js` | Admin API 实现 |
| `routes/specialModelRouter.js` | 特殊模型透传 |
| `routes/forumApi.js` | 论坛 API |
| `routes/dailyNotesRoutes.js` | 日记管理 API |
| `config.env` | 主配置文件 |
| `ip_blacklist.json` | IP 黑名单 |
| `ModelRedirect.json` | 模型重定向配置 |
