# VCPToolBox 插件生态文档

**版本：** 2.0.0  
**最后更新：** 2026-12-29  
**适用版本：** VCPToolBox 6.4+

---

## 目录

1. [概述](#1-概述)
2. [插件类型详解](#2-插件类型详解)
3. [Manifest Schema 完整规范](#3-manifest-schema-完整规范)
4. [配置级联机制](#4-配置级联机制)
5. [插件生命周期](#5-插件生命周期)
6. [执行模式](#6-执行模式)
7. [静态插件占位符机制](#7-静态插件占位符机制)
8. [Python/Rust 集成](#8-pythonrust-集成)
9. [插件分类索引](#9-插件分类索引)
10. [开发者指南](#10-开发者指南)
11. [DynamicToolBridge 动态工具清单](#11-dynamictoolbridge-动态工具清单)
12. [Inf 同源四态工具契约与正向风尚](#12-inf-同源四态工具契约与正向风尚)

---

## 1. 概述

VCPToolBox 插件生态是整个系统的核心能力扩展层。通过统一的 `plugin-manifest.json` 契约文件，系统支持 **6 种插件类型**，覆盖从被动数据注入到主动工具执行的完整能力谱系。

### 1.1 核心设计理念

- **Manifest 驱动**：所有插件行为由 `plugin-manifest.json` 声明式定义
- **协议无关**：支持 stdio、direct、distributed 多种通信协议
- **配置级联**：全局配置 → 插件专属配置 → Schema 默认值三层合并
- **热加载**：支持插件文件变更自动重载（direct 协议插件除外）
- **分布式原生**：插件可透明部署在分布式节点

### 1.2 插件目录结构

```
Plugin/
├── <PluginName>/
│   ├── plugin-manifest.json      # 启用态插件契约（必需）
│   ├── plugin-manifest.json.block # 禁用态标记
│   ├── config.env                 # 插件专属配置（私密，不提交）
│   ├── config.env.example         # 配置模板（提交到仓库）
│   ├── package.json               # Node.js 依赖（可选）
│   ├── requirements.txt           # Python 依赖（可选）
│   └── src/                       # 源码目录（Rust/原生）
```

### 1.3 插件规模与架构编排

当前仓库 `Plugin/` 目录内置 **112 个插件目录**，其中 **87 个默认启用**（携带 `plugin-manifest.json`）、**25 个按需启用**（携带 `plugin-manifest.json.block`），并支持分布式节点（如 `VCPDistributedServer`）通过 WebSocket 动态注册远程插件。

| 类型 | 默认启用 (`plugin-manifest.json`) | 按需启用 (`.json.block`) | 合计 | 核心职责 |
|------|----------------------------------:|-------------------------:|-----:|----------|
| `synchronous` | 42 | 8 | 50 | 同步工具调用与确定性结果返回 |
| `hybridservice` | 26 | 5 | 31 | 常驻内存服务 + 直接工具调用 + 动态占位符 / 预处理 |
| `static` | 8 | 6 | 14 | 定时刷新系统提示词静态占位符 |
| `service` | 4 | 5 | 9 | 常驻 HTTP 路由、模型供应商底座与后台连接池 |
| `messagePreprocessor` | 4 | 1 | 5 | 对话入站多模态提取、记忆托盘与统一上下文编排 |
| `asynchronous` | 3 | 0 | 3 | 长耗时音视频生成与签名回调投递 |
| **总计** | **87** | **25** | **112** | 本地内置插件全集（不含分布式节点动态挂载项） |

```mermaid
flowchart TD
    Manifest["Plugin/*/plugin-manifest.json\n(87 启用 · 25 .block 按需启用)"] --> PM["PluginManager\n(Plugin.js)"]
    Dist["分布式节点 register_tools\n(WebSocketServer.js)"] --> PM
    PM --> Compiler["同源四态契约编译器\n(modules/manifestContractCompiler.js)"]
    PM --> DynReg["动态工具分类与按需注入\n(modules/dynamicToolRegistry.js)"]
    PM --> DepBridge["依赖注入桥接表\n(PluginDependencyBridgeRegistry)"]
    PM --> ExecBridge["执行派发桥接表\n(PluginExecutionBridgeRegistry)"]
    ExecBridge --> Direct["local-direct-hybrid\n同进程超时受控调用"]
    ExecBridge --> Stdio["local-stdio\n子进程 JSON 管道 + 回调令牌"]
    ExecBridge --> Remote["executeDistributedTool\n跨节点透明转发 + 文件预取"]
    Direct --> Norm["统一回执与脱敏归一器\n(modules/toolResultNormalizer.js)"]
    Stdio --> Norm
    Remote --> Norm
```

---

## 2. 插件类型详解

### 2.1 `static` - 静态插件

**用途**：周期性生成静态数据，通过占位符注入系统提示词。

**执行特征**：
- 通过 `cron` 表达式定时刷新
- 输出存储在 `staticPlaceholderValues` Map 中
- 作为后台上下文数据源运行，不参与模型主动工具调用

**Manifest 示例**（[`Plugin/WeatherReporter/plugin-manifest.json`](../Plugin/WeatherReporter/plugin-manifest.json)）：
```json
{
  "manifestVersion": "1.0.0",
  "name": "WeatherReporter",
  "version": "1.1.0",
  "displayName": "天气预报员",
  "description": "提供天气、预报与空气质量，并将来源与更新时间集成到 {{VCPWeatherInfo}}。",
  "author": "System",
  "pluginType": "static",
  "entryPoint": {
    "type": "nodejs",
    "command": "node weather-reporter.js"
  },
  "communication": {
    "protocol": "stdio"
  },
  "capabilities": {
    "systemPromptPlaceholders": [
      {
        "placeholder": "{{VCPWeatherInfo}}",
        "description": "当前的实时天气信息。"
      }
    ],
    "invocationCommands": []
  },
  "refreshIntervalCron": "0 * * * *"
}
```

**生命周期**：
1. 系统启动时立即触发首次执行（后台）
2. 按 `refreshIntervalCron` 周期调度
3. 超时不视为错误，返回已收集的输出

---

### 2.2 `synchronous` - 同步插件

**用途**：执行一次性工具任务，阻塞等待结果返回。

**执行特征**：
- 通过 VCP 指令协议调用
- 默认超时 60 秒
- 必须返回标准 JSON 格式

**Manifest 示例**：
```json
{
  "manifestVersion": "1.0.0",
  "name": "VSearch",
  "version": "1.0.0",
  "displayName": "VSearch 语义并发搜索器",
  "description": "利用小模型内置搜索能力进行深度检索。",
  "author": "VCP",
  "pluginType": "synchronous",
  "entryPoint": {
    "type": "nodejs",
    "command": "node VSearch.js"
  },
  "communication": {
    "protocol": "stdio",
    "timeout": 300000
  },
  "configSchema": {
    "VSearchKey": {
      "type": "string",
      "description": "API Key"
    },
    "VSearchUrl": {
      "type": "string",
      "description": "API 端点 URL"
    }
  },
  "capabilities": {
    "invocationCommands": [
      {
        "commandIdentifier": "VSearch",
        "description": "执行语义级并发搜索...",
        "example": "<<<[TOOL_REQUEST]>>>..."
      }
    ]
  }
}
```

**返回格式**：
```json
{
  "status": "success" | "error",
  "result": "成功时返回的内容或JSON对象",
  "error": "失败时的错误信息",
  "messageForAI": "可选，给AI的额外提示",
  "base64": "可选，Base64编码数据（如图片）"
}
```

---

### 2.3 `asynchronous` - 异步插件

**用途**：执行长时间任务，立即返回任务 ID，完成后通过回调通知。

**执行特征**：
- 立即返回初始响应（包含 `requestId`）
- 后台任务完成后 POST 到 `/plugin-callback/:pluginName/:taskId`
- 默认超时 30 分钟

**Manifest 示例**：
```json
{
  "manifestVersion": "1.0.0",
  "name": "VideoGenerator",
  "pluginType": "asynchronous",
  "entryPoint": {
    "type": "nodejs",
    "command": "node VideoGenerator.js"
  },
  "communication": {
    "protocol": "stdio",
    "timeout": 1800000
  }
}
```

**初始响应格式**：
```json
{
  "status": "success",
  "result": {
    "requestId": "unique_task_id_123",
    "message": "任务已提交，正在后台处理中。"
  },
  "messageForAI": "视频生成任务已提交，ID为 unique_task_id_123。"
}
```

**回调请求格式**：
```json
// POST /plugin-callback/VideoGenerator/unique_task_id_123
// Header: Authorization: Bearer <VCP_PLUGIN_CALLBACK_TOKEN> (对已注册回调凭据白名单的插件自动签发 HMAC 令牌)
{
  "requestId": "unique_task_id_123",
  "status": "Succeed",
  "pluginName": "VideoGenerator",
  "videoUrl": "http://example.com/video.mp4",
  "message": "视频生成成功！"
}
```

回调鉴权由 [`modules/pluginCallbackCredential.js`](../modules/pluginCallbackCredential.js) 提供按插件隔离的进程级 HMAC-SHA256 令牌（如 `MimoDubbing`、`Wan2.1VideoGen` 等），在 `Plugin.js` 启动子进程时通过环境变量 `VCP_PLUGIN_CALLBACK_TOKEN` 自动注入；同进程常驻服务（如 `AgentAssistant`、`AsyncToolRunner`）可直接通过 [`modules/asyncResultStore.js`](../modules/asyncResultStore.js) 原子落盘至 `VCPAsyncResults/` 并触发通知。

---

### 2.4 `service` - 服务插件

**用途**：常驻内存，提供持续性服务（HTTP 路由、WebSocket、模型供应商网关等）。

**执行特征**：
- 使用 `direct` 协议，直接 `require` 模块
- 导出 `initialize` 和可选 `shutdown` 函数
- 可通过 `registerApiRoutes`（挂载于 `/api/plugins/<PluginName>/...`）或 `registerRoutes` 注册 Express 路由

**Manifest 示例**（[`Plugin/ImageFileServer/plugin-manifest.json`](../Plugin/ImageFileServer/plugin-manifest.json)）：
```json
{
  "manifestVersion": "1.0.0",
  "name": "ImageServer",
  "version": "1.0.0",
  "displayName": "图床服务与文件服务",
  "description": "提供受密码保护的静态图片与静态文档服务。",
  "author": "SystemMigration",
  "pluginType": "service",
  "entryPoint": {
    "type": "nodejs",
    "script": "image-file-server.js"
  },
  "communication": {
    "protocol": "direct"
  },
  "configSchema": {
    "Image_Key": "string",
    "File_Key": "string",
    "DebugMode": "boolean"
  },
  "capabilities": {
    "services": [
      {
        "serviceName": "ProtectedImageHosting",
        "description": "通过 /pw=[Image_Key]/images/... 路径提供图片服务。"
      },
      {
        "serviceName": "ProtectedFileHosting",
        "description": "通过 /pw=[File_Key]/files/... 路径提供文件服务。"
      }
    ]
  }
}
```

**模块接口**（[`Plugin/ImageFileServer/image-file-server.js`](../Plugin/ImageFileServer/image-file-server.js)）：
```javascript
// image-file-server.js
module.exports = {
  async initialize(config, dependencies) {
    // 初始化静态托管目录与访问密钥
  },

  registerRoutes(app, config, projectBasePath) {
    // 挂载受控静态资源路由 /pw=:key/images/* 与 /pw=:key/files/*
  },

  registerApiRoutes(router, config, projectBasePath, webSocketServer) {
    // 若 manifest 声明 hasApiRoutes: true，统一挂载至 /api/plugins/<PluginName>/...
  },

  async shutdown() {
    // 清理资源
  }
};
```

---

### 2.5 `messagePreprocessor` - 消息预处理器

**用途**：在消息发送给 LLM 前进行预处理（如图像理解、格式转换）。

**执行特征**：
- 使用 `direct` 协议
- 必须导出 `processMessages` 函数
- 执行顺序可通过 `preprocessor_order.json` 配置

**Manifest 示例**：
```json
{
  "manifestVersion": "1.0.0",
  "name": "ImageProcessor",
  "version": "1.1.0",
  "displayName": "多模态数据提取器",
  "description": "处理用户消息中的多模态数据（图像、音频、视频）。",
  "author": "System",
  "pluginType": "messagePreprocessor",
  "entryPoint": {
    "type": "nodejs",
    "script": "image-processor.js"
  },
  "communication": {
    "protocol": "direct"
  },
  "configSchema": {
    "API_URL": "string",
    "API_Key": "string",
    "MultiModalModel": "string"
  },
  "lifecycle": {
    "loadCache": "initialize",
    "saveCache": "shutdown"
  }
}
```

**模块接口**：
```javascript
// image-processor.js
module.exports = {
  async initialize(config, dependencies) {
    // 加载缓存
  },
  
  async processMessages(messages, config) {
    // 处理消息数组
    return processedMessages;
  },
  
  async shutdown() {
    // 保存缓存
  }
};
```

---

### 2.6 `hybridservice` - 混合服务插件

**用途**：同时具备静态占位符、消息预处理和工具调用能力。

**执行特征**：
- 使用 `direct` 协议
- 可同时实现 `processMessages`、`processToolCall` 和占位符
- 最灵活的插件类型

**Manifest 示例**：
```json
{
  "name": "ChromeBridge",
  "displayName": "Chrome 浏览器桥接器",
  "version": "2.0.0",
  "description": "混合插件：既能提供页面信息，又能执行浏览器控制命令。",
  "pluginType": "hybridservice",
  "entryPoint": {
    "script": "ChromeBridge.js"
  },
  "communication": {
    "protocol": "direct",
    "timeout": 30000
  },
  "capabilities": {
    "systemPromptPlaceholders": [
      {
        "placeholder": "{{VCPChromePageInfo}}",
        "description": "当前Chrome浏览器活动标签页内容",
        "isDynamic": true
      }
    ],
    "invocationCommands": [
      {
        "commandIdentifier": "ChromeControl",
        "description": "执行浏览器控制命令..."
      }
    ]
  }
}
```

**模块接口**：
```javascript
// ChromeBridge.js
module.exports = {
  async initialize(config, dependencies) { },
  
  async processMessages(messages, config) {
    // 预处理：注入页面信息
    return messages;
  },
  
  async processToolCall(args) {
    // 工具调用：执行浏览器命令
    return { status: "success", result: "..." };
  },
  
  async shutdown() { }
};
```

---

## 3. Manifest Schema 完整规范

### 3.1 顶层字段

| 字段 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `manifestVersion` | string | 推荐 | Manifest 版本，如 `"1.0.0"` |
| `name` | string | **必需** | 插件内部标识名（唯一） |
| `displayName` | string | 推荐 | 显示名称 |
| `version` | string | 推荐 | 插件版本 |
| `description` | string | 推荐 | 插件描述（纯功能说明，不含 `<<<[TOOL_REQUEST]>>>` 块） |
| `shortDescription` | string | 推荐 | 插件一句话高信噪定位，用于生成 `{{InfCatalog}}` 全域速查目录 |
| `infDescription` | string | 可选（复杂插件推荐） | 跨命令协作流转、内嵌 DSL 子协议与核心不变量（采用正向零禁令风尚，编译附于 `{{Inf<Plugin>}}` 签名下方） |
| `invocation` | object | 可选 | 插件级默认路由契约（可被命令级 `invocation` 覆盖） |
| `author` | string | 可选 | 作者信息 |
| `pluginType` | string | **必需** | 插件类型：`static`/`synchronous`/`asynchronous`/`service`/`messagePreprocessor`/`hybridservice` |
| `entryPoint` | object | **必需** | 执行入口定义 |
| `communication` | object | 推荐 | 通信协议配置 |
| `configSchema` | object | 可选 | 配置项定义 |
| `capabilities` | object | 可选 | 能力声明 |
| `dependencies` | object | 可选 | 外部依赖声明 |
| `agentCallable` | boolean | 可选 | 默认 `true`。设为 `false` 时，插件保留在管理面板和 `VCPToolBridge` 清单中，退出模型工具提示词、动态发现和 JEV 路由，模型直接调用和定时调用均被拒绝。 |
| `requiresAdmin` | boolean | 可选 | 是否需要管理员授权 |
| `hasApiRoutes` | boolean | 可选 | 是否注册 API 路由 |
| `refreshIntervalCron` | string | static 必需 | 刷新周期（cron 表达式） |
| `lifecycle` | object | 可选 | 生命周期钩子 |
| `compatibility` | object | 可选 | 兼容性要求 |
| `changelog` | object | 可选 | 变更日志 |
| `systemIntegration` | object | 可选 | 系统集成配置 |

### 3.2 entryPoint 字段

```json
{
  "entryPoint": {
    "type": "nodejs" | "python" | "native",
    "command": "node script.js",    // stdio 协议使用
    "script": "script.js"           // direct 协议使用
  }
}
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `type` | string | 运行时类型：`nodejs`/`python`/`native` |
| `command` | string | 完整执行命令（stdio 协议） |
| `script` | string | 脚本文件名（direct 协议） |

### 3.3 communication 字段

```json
{
  "communication": {
    "protocol": "stdio" | "direct",
    "timeout": 60000
  }
}
```

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `protocol` | string | - | 通信协议：`stdio`（进程通信）/ `direct`（内存调用） |
| `timeout` | number | 60000 (sync) / 1800000 (async) | 超时时间（毫秒） |

### 3.4 configSchema 字段

支持两种格式：

**简化格式**：
```json
{
  "configSchema": {
    "API_KEY": "string",
    "DebugMode": "boolean",
    "MaxRetries": "integer"
  }
}
```

**完整格式**：
```json
{
  "configSchema": {
    "API_KEY": {
      "type": "string",
      "description": "API 密钥",
      "default": "",
      "required": true
    },
    "DebugMode": {
      "type": "boolean",
      "description": "调试模式",
      "default": false,
      "required": false
    },
    "MaxRetries": {
      "type": "integer",
      "description": "最大重试次数",
      "default": 3
    }
  }
}
```

**支持类型**：
- `string` - 字符串
- `integer` - 整数
- `boolean` - 布尔值

### 3.5 capabilities 字段

```json
{
  "capabilities": {
    "systemPromptPlaceholders": [
      {
        "placeholder": "{{PlaceholderName}}",
        "description": "占位符描述",
        "isDynamic": false
      }
    ],
    "invocationCommands": [
      {
        "commandIdentifier": "CommandName",
        "description": "命令描述（支持 Markdown）",
        "example": "调用示例"
      }
    ],
    "services": [
      {
        "serviceName": "ServiceName",
        "description": "服务描述"
      }
    ]
  }
}
```

`invocationCommands[]` 可以附带 `parameters` 数组，供外部工具桥读取。每项用 `name`（与插件实际接收的字段同名，区分大小写）、`type`、`required` 和 `description` 描述调用参数。以科学计算器为例：

```json
{
  "commandIdentifier": "SciCalculatorRequest",
  "invocation": { "injectCommand": false },
  "shortDescription": "计算数学表达式，支持常用数学函数、统计量和积分。",
  "description": "计算数学表达式。",
  "parameters": [
    { "name": "expression", "type": "string", "required": true, "description": "待计算的数学表达式，如 sqrt(81) + 2。" }
  ]
}
```

`VCPToolBridge` 随命令清单透传这些字段。`shortDescription` 用于结构化工具调用，简述用途、关键限制与结果；参数细节由 `parameters` 提供。文本调用继续使用 `description` 和 `example`，参数校验由插件处理。省略 `parameters` 表示未提供结构化声明。插件配置项见 `configSchema`，JEV 路由参数见 `jev.commands`。

`parameters` 推荐统一采用带 `properties` 与 `required` 的标准对象 JSON Schema（编译器同时向下兼容历史 `parameters` 参数对象数组与 `args` 声明），可精确描述枚举、默认值、数组泛型和嵌套对象属性；空对象 `{"type":"object","properties":{}}` 用于已确认无参的方法。`invocation` 声明运行时真实路由契约：
- `{"routeKey":"command","command":"memory_ab","injectCommand":true}`：按标准 `command` 字段分发子命令；
- `{"routeKey":"action","command":"history","injectCommand":true}`：按自定义路由键（如 `action` / `mode` / `op`）分发，编译签名自动标出 `[action='history'] history(...)`；
- `{"injectCommand":false}`：无子命令直调（对 `ServerPowerShellExecutor` 等以 `command` 作为待执行脚本业务参数的插件自动保留 `command` 字段）；
- 可选附加 `"numberedBatch": "command1..N"` 声明递增编号批处理能力，或对纯说明卡片设 `"tutorialOnly": true`。

上述 `invocation + parameters + shortDescription + infDescription` 会由 `modules/manifestContractCompiler.js` 在加载与热重载阶段自动编译为对偶的 `{{Inf<PluginName>}}`、`{{InfAllTools}}`、`{{InfCatalog}}` 占位符与 `ToolQuery(mode:"inf"|"list")` 视图，详见 **[INF_MANIFEST_CONTRACT_SSOT.md](./INF_MANIFEST_CONTRACT_SSOT.md)**。

### 3.6 dependencies 字段

```json
{
  "dependencies": {
    "npm": ["ssh2", "dotenv"],
    "pip": ["requests", "numpy"],
    "system": ["ffmpeg", "imagemagick"]
  }
}
```

### 3.7 lifecycle 字段

```json
{
  "lifecycle": {
    "loadCache": "initialize",
    "saveCache": "shutdown"
  }
}
```

### 3.8 compatibility 字段

```json
{
  "compatibility": {
    "vcpVersion": ">=1.0.0",
    "nodeVersion": ">=14.0.0",
    "pythonVersion": ">=3.8"
  }
}
```

---

## 4. 配置级联机制

VCPToolBox 采用 **三层配置级联** 机制，优先级从高到低：

```
插件专属配置 (config.env) > 全局配置 (config.env) > Schema 默认值
```

### 4.1 配置合并流程

```javascript
// Plugin.js - _getPluginConfig 方法
_getPluginConfig(pluginManifest) {
    const config = {};
    const globalEnv = process.env;                           // 第 2 优先级
    const pluginSpecificEnv = pluginManifest.pluginSpecificEnvConfig || {}; // 第 1 优先级
    
    if (pluginManifest.configSchema) {
        for (const key in pluginManifest.configSchema) {
            const schemaEntry = pluginManifest.configSchema[key];
            const expectedType = (typeof schemaEntry === 'object') 
                ? schemaEntry.type 
                : schemaEntry;
            
            let rawValue;
            if (pluginSpecificEnv.hasOwnProperty(key)) {
                rawValue = pluginSpecificEnv[key];     // 优先使用插件专属配置
            } else if (globalEnv.hasOwnProperty(key)) {
                rawValue = globalEnv[key];             // 回退到全局配置
            } else {
                continue;  // 都没有则跳过，使用代码中的默认值
            }
            
            // 类型转换
            let value = rawValue;
            if (expectedType === 'integer') {
                value = parseInt(value, 10);
            } else if (expectedType === 'boolean') {
                value = String(value).toLowerCase() === 'true';
            }
            config[key] = value;
        }
    }
    return config;
}
```

### 4.2 配置示例

**全局配置** (`config.env`)：
```env
DEBUG_MODE=false
API_TIMEOUT=30000
```

**插件专属配置**（基于模板 [`Plugin/VSearch/config.env.example`](../Plugin/VSearch/config.env.example) 创建运行时 `config.env`）：
```env
DEBUG_MODE=true
VSearchKey=sk-xxx
VSearchUrl=https://api.example.com
```

**最终合并结果**：
```javascript
{
    DEBUG_MODE: true,       // 插件专属覆盖全局
    API_TIMEOUT: 30000,     // 使用全局值
    VSearchKey: 'sk-xxx',   // 插件专属
    VSearchUrl: 'https://api.example.com'  // 插件专属
}
```

### 4.3 环境变量注入

插件执行时会自动注入以下环境变量：

| 变量名 | 说明 |
|--------|------|
| `PROJECT_BASE_PATH` | 项目根路径 |
| `PORT` / `SERVER_PORT` | 服务器监听端口 |
| `PYTHONIOENCODING` | Python 标准流 UTF-8 编码（固定为 `utf-8`） |
| `CALLBACK_BASE_URL` | 异步插件回调根地址 |
| `PLUGIN_NAME_FOR_CALLBACK` | 异步回调目标插件名 |
| `VCP_PLUGIN_CALLBACK_TOKEN` | 按插件签发的 HMAC 回调鉴权令牌（由 `modules/pluginCallbackCredential.js` 生成） |
| `VCP_REQUEST_IP` | 请求来源 IP |
| `DECRYPTED_AUTH_CODE` | 管理员动态授权码（当 `requiresAdmin: true` 时注入） |
| `IMAGESERVER_IMAGE_KEY` | `Plugin/ImageFileServer` 图片受控访问密钥 |
| `IMAGESERVER_FILE_KEY` | `Plugin/ImageFileServer` 文档/媒体文件受控访问密钥 |

---

## 5. 插件生命周期

### 5.1 生命周期阶段

```
┌─────────────┐    ┌─────────────┐    ┌─────────────┐    ┌─────────────┐
│   发现      │ → │   加载      │ → │   初始化    │ → │   执行      │
│  Discovery  │    │   Loading   │    │ Initialize  │    │  Execution  │
└─────────────┘    └─────────────┘    └─────────────┘    └─────────────┘
                                                              ↓
                                                         ┌─────────────┐
                                                         │   关闭      │
                                                         │  Shutdown   │
                                                         └─────────────┘
```

### 5.2 发现阶段 (Discovery)

```javascript
// 1. 扫描 Plugin/ 目录
const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });

// 2. 查找 plugin-manifest.json
for (const folder of pluginFolders) {
    if (folder.isDirectory()) {
        const manifestPath = path.join(pluginPath, 'plugin-manifest.json');
        const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
        
        // 3. 基础验证
        if (!manifest.name || !manifest.pluginType || !manifest.entryPoint) {
            continue; // 跳过无效插件
        }
        
        // 4. 加载插件专属配置
        try {
            const pluginEnvContent = await fs.readFile(
                path.join(pluginPath, 'config.env'), 'utf-8'
            );
            manifest.pluginSpecificEnvConfig = dotenv.parse(pluginEnvContent);
        } catch (e) { /* 无配置文件 */ }
        
        // 5. 存储到 plugins Map
        this.plugins.set(manifest.name, manifest);
    }
}
```

### 5.3 加载阶段 (Loading)

**stdio 协议插件**：
- 不预加载，按需 spawn 子进程

**direct 协议插件**：
```javascript
if (manifest.entryPoint.script && manifest.communication?.protocol === 'direct') {
    const scriptPath = path.join(pluginPath, manifest.entryPoint.script);
    const module = require(scriptPath);
    
    // 存储模块引用
    if (manifest.pluginType === 'service' || manifest.pluginType === 'hybridservice') {
        this.serviceModules.set(manifest.name, { manifest, module });
    }
    if (manifest.pluginType === 'messagePreprocessor' || manifest.pluginType === 'hybridservice') {
        this.messagePreprocessors.set(manifest.name, module);
    }
}
```

### 5.4 初始化与依赖桥接阶段 (Initialize & Dependency Bridge)

`PluginManager` 通过 [`modules/pluginBridgeRegistry.js`](../modules/pluginBridgeRegistry.js) 中的 `PluginDependencyBridgeRegistry` 按优先级声明式装配插件依赖（包括 `vcpLogFunctions`、`knowledgeBaseManager`、`jevClient`、`pluginManager`、模型供应商宿主注册句柄等），解耦插件专属注入逻辑：

```javascript
// 按预处理器与常驻服务顺序初始化
for (const pluginName of initializationOrder) {
    const item = allModulesMap.get(pluginName);
    if (!item || typeof item.module.initialize !== 'function') continue;

    const { manifest, module } = item;
    const initialConfig = this._getPluginConfig(manifest);
    initialConfig.PORT = process.env.PORT;
    initialConfig.PROJECT_BASE_PATH = this.projectBasePath;
    if (CORE_API_CONFIG_CONSUMERS.has(manifest.name)) {
        initialConfig.Key = process.env.Key;
    }

    const baseDependencies = {
        vcpLogFunctions: this.getVCPLogFunctions(),
        pluginManager: this
    };
    const dependencies = await this.dependencyBridgeRegistry.buildDependencies(
        manifest,
        baseDependencies,
        this._buildBridgeContext()
    );

    await module.initialize(initialConfig, dependencies);
}
```

### 5.5 执行与回执归一阶段 (Execution & Normalization)

本地插件调用经由 `PluginExecutionBridgeRegistry`（`local-direct-hybrid` 与 `local-stdio` 桥）或分布式 WebSocket 桥派发执行；所有返回载荷与抛出的错误统一流经 [`modules/toolResultNormalizer.js`](../modules/toolResultNormalizer.js)，完成 `content` 多模态块提取、安全媒体 URI 校验、执行记录 ID（`tool_call_record_id`）绑定以及保险库路径脱敏。详见 [第 6 章 - 执行模式](#6-执行模式)。

### 5.6 关闭阶段 (Shutdown)

```javascript
async shutdownAllPlugins() {
    // 1. 停止热重载防抖定时器与文件监听器
    clearTimeout(this.reloadTimeout);
    if (this.pluginWatcher) {
        await this.pluginWatcher.close();
    }

    // 2. 清理挂起中的人工审批请求
    for (const [requestId, approval] of this.pendingApprovals.entries()) {
        clearTimeout(approval.timeoutId);
        approval.reject(new Error('Plugin manager is shutting down'));
    }
    this.pendingApprovals.clear();

    // 3. 依次关闭消息预处理器与常驻服务模块（排空 DailyNote 等内部队列）
    for (const [, pluginModuleData] of this.messagePreprocessors) {
        const mod = pluginModuleData.module || pluginModuleData;
        if (typeof mod?.shutdown === 'function') await mod.shutdown();
    }
    for (const [, serviceData] of this.serviceModules) {
        if (typeof serviceData.module?.shutdown === 'function') {
            await serviceData.module.shutdown();
        }
    }

    // 4. 取消所有静态插件定时刷新任务（底层 KnowledgeBaseManager 由 server.js 在插件排空后统一关闭）
    for (const job of this.scheduledJobs.values()) {
        job.cancel();
    }
    this.scheduledJobs.clear();
}
```

---

## 6. 执行模式

### 6.1 stdio 模式

**适用插件类型**：`synchronous`、`asynchronous`、`static`

**执行流程**：
```
┌──────────┐    stdin     ┌──────────────┐    stdout    ┌──────────┐
│ Plugin   │ ──────────→ │  子进程      │ ──────────→ │ Plugin   │
│ Manager  │   JSON参数   │ (spawn)      │   JSON结果   │ Manager  │
└──────────┘              └──────────────┘              └──────────┘
```

**代码实现**：
```javascript
async executePlugin(pluginName, inputData, requestIp = null) {
    const plugin = this.plugins.get(pluginName);
    const pluginConfig = this._getPluginConfig(plugin);
    
    // 构建环境变量
    const envForProcess = { ...process.env, ...pluginConfig };
    
    // spawn 子进程
    const [command, ...args] = plugin.entryPoint.command.split(' ');
    const pluginProcess = spawn(command, args, {
        cwd: plugin.basePath,
        shell: true,
        env: envForProcess,
        windowsHide: true
    });
    
    // 发送输入
    if (inputData) {
        pluginProcess.stdin.write(inputData.toString());
        pluginProcess.stdin.end();
    }
    
    // 收集输出
    let outputBuffer = '';
    pluginProcess.stdout.on('data', (data) => {
        outputBuffer += data;
    });
    
    // 超时处理
    const timeout = plugin.communication.timeout || 60000;
    setTimeout(() => {
        if (!processExited) {
            pluginProcess.kill('SIGKILL');
        }
    }, timeout);
    
    return new Promise((resolve, reject) => {
        pluginProcess.on('exit', (code) => {
            const result = JSON.parse(outputBuffer);
            resolve(result);
        });
    });
}
```

### 6.2 direct 模式

**适用插件类型**：`service`、`messagePreprocessor`、`hybridservice`

**执行流程**：
```
┌──────────┐    require   ┌──────────────┐    调用方法   ┌──────────┐
│ Plugin   │ ──────────→ │  模块实例    │ ──────────→ │ Plugin   │
│ Manager  │             │ (内存引用)   │             │ Manager  │
└──────────┘              └──────────────┘              └──────────┘
```

**代码实现**：
```javascript
async processToolCall(toolName, toolArgs, requestIp = null) {
    const plugin = this.plugins.get(toolName);
    
    if (plugin.pluginType === 'hybridservice' && plugin.communication?.protocol === 'direct') {
        const serviceModule = this.getServiceModule(toolName);
        if (typeof serviceModule.processToolCall !== 'function') {
            throw new Error(`Plugin "${toolName}" does not have processToolCall function.`);
        }
        return await this._executeDirectToolCallWithTimeout(
            plugin,
            toolName,
            serviceModule,
            toolArgs,
            { requestIp, pluginName: toolName }
        );
    }
}
```

`_executeDirectToolCallWithTimeout()` 使用 `communication.timeout`（默认 60000ms）约束 `processToolCall()`，避免 direct 模块内部 Promise 卡住整个工具调用。

### 6.3 distributed 模式

**适用插件类型**：所有类型（透明代理）

**执行流程**：
```
┌──────────┐    WebSocket    ┌──────────────┐    本地执行    ┌──────────┐
│   主     │ ─────────────→ │  分布式节点  │ ─────────────→ │ 插件     │
│ 服务器   │                │              │                │ 进程     │
└──────────┘ ←───────────── └──────────────┘ ←───────────── └──────────┘
              结果返回
```

**代码实现**：
```javascript
async processToolCall(toolName, toolArgs, requestIp = null) {
    const plugin = this.plugins.get(toolName);
    
    if (plugin.isDistributed) {
        // 分布式插件：通过 WebSocket 转发
        if (!this.webSocketServer) {
            throw new Error('WebSocketServer not initialized.');
        }
        return await this.webSocketServer.executeDistributedTool(
            plugin.serverId, 
            toolName, 
            toolArgs
        );
    }
}
```

### 6.4 执行模式对比

| 模式 | 协议 | 进程模型 | 适用场景 | 热加载 |
|------|------|----------|----------|--------|
| stdio | 子进程通信 | 独立进程 | 一次性任务 | ✅ 支持 |
| direct | 内存调用 | 同进程 | 常驻服务 | ❌ 禁用 |
| distributed | WebSocket | 远程进程 | 分布式部署 | ✅ 支持 |

---

## 7. 静态插件占位符机制

### 7.1 占位符工作流程

```
┌─────────────┐    定时执行    ┌──────────────┐    更新    ┌────────────────┐
│  Cron       │ ────────────→ │  插件脚本    │ ────────→ │ Placeholder    │
│  Scheduler  │               │  (stdio)     │           │ Values Map     │
└─────────────┘               └──────────────┘           └────────────────┘
                                                              ↓
┌─────────────┐    替换        ┌──────────────┐           ┌────────────────┐
│  系统       │ ←──────────── │  提示词模板  │ ←───────── │ {{Placeholder}}│
│  提示词     │               │              │           │                │
└─────────────┘               └──────────────┘           └────────────────┘
```

### 7.2 占位符格式

**标准格式**：`{{PlaceholderName}}`

**使用示例**（系统提示词）：
```
当前天气：{{VCPWeatherInfo}}
日程简报：{{VCPScheduleBriefing}}
浏览器页面：{{VCPChromePageInfo}}
```

### 7.3 占位符存储

```javascript
// 存储格式
this.staticPlaceholderValues.set(placeholderKey, {
    value: "实际内容",
    serverId: "local" | "distributed_node_id"
});

// 获取方法
getPlaceholderValue(placeholder) {
    let entry = this.staticPlaceholderValues.get(placeholder);
    if (entry === undefined) {
        entry = this.staticPlaceholderValues.get(`{{${placeholder}}}`);
    }
    if (entry === undefined) {
        return `[Placeholder ${placeholder} not found]`;
    }
    return entry.value;
}
```

### 7.4 动态占位符

`hybridservice` 插件可提供动态占位符（`isDynamic: true`）：

```json
{
  "placeholder": "{{VCPChromePageInfo}}",
  "description": "当前Chrome页面内容",
  "isDynamic": true
}
```

动态占位符在每次请求时实时计算，而非定时刷新。

---

## 8. Python/Rust 集成

### 8.1 Python 插件

**Manifest 配置**（参考 [`Plugin/SciCalculator/plugin-manifest.json`](../Plugin/SciCalculator/plugin-manifest.json)）：
```json
{
  "entryPoint": {
    "type": "python",
    "command": "python calculator.py"
  }
}
```

**插件代码模板**：
```python
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
import sys
import json

def main():
    input_data = sys.stdin.read()
    try:
        args = json.loads(input_data) if input_data else {}
        result = process_request(args)
        print(json.dumps({"status": "success", "result": result}, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"status": "error", "error": str(e)}, ensure_ascii=False))

def process_request(args):
    return {"content": [{"type": "text", "text": "Hello from Python!"}]}

if __name__ == "__main__":
    main()
```

**运行特性**：
- 自动注入 `PYTHONIOENCODING=utf-8`，并由 `PluginManager.prewarmPythonPlugins()` 在启动期按需预热运行时；
- 可通过 `configSchema` 与环境变量直接读取级联配置。

### 8.2 Rust 原生二进制与 N-API 集成

VCPToolBox 支持两种高性能 Rust 集成范式：

1. **Node 包装层 + Rust 原生检索器**（如 [`Plugin/CodeSearcher/`](../Plugin/CodeSearcher) 与 [`Plugin/DailyNoteSearcher/`](../Plugin/DailyNoteSearcher)）：
   - 插件目录内包含 `src/` Rust 源码工程、预编译原生可执行文件与轻量 Node 调度脚本（如 `DailyNoteSearcher.js`）；
   - `DailyNoteSearcher` 以 `hybridservice` + `direct` 模式常驻，调用本地 Rust 高速流式搜索引擎实现亚秒级正则、精确与模糊检索。
2. **Rust N-API 核心向量与图谱引擎**（[`rust-vexus-lite/`](../rust-vexus-lite)）：
   - 编译为原生 `.node` 扩展，由 [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js) 直接加载至 V8 进程内存；
   - 为 `RAGDiaryPlugin`、`DailyNote`、`LightMemo`、`OneRing` 与 `WarpedFieldAtlas` 提供双曲几何向量检索、HNSW 索引与 TagMemo 浪潮激活能力（详见 [`RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md)）。

```
Plugin/DailyNoteSearcher/
├── plugin-manifest.json      # hybridservice + direct 协议声明
├── DailyNoteSearcher.js      # Node.js 参数校验、安全路径收口与结果格式化层
├── config.env.example        # 检索并发与目录边界配置模板
└── src/                      # Rust 高性能文本与正则检索引擎源码
```

### 8.3 多运行时对比

| 运行时 | 入口类型 | 通信协议 | 性能特征 | 典型代表插件 |
|--------|----------|----------|----------|--------------|
| Node.js | `nodejs` | `stdio` / `direct` | 高并发异步 I/O | `DailyNote`、`AgentAssistant`、`WorkflowManager` |
| Python | `python` | `stdio` | 科学计算与生态库丰富 | `SciCalculator`、`BilibiliFetch`、`DigitalOracle`、`ArtistMatcher` |
| Rust (CLI / N-API) | `nodejs` / `native` | `direct` / `stdio` | 原生多线程与 SIMD 加速 | `CodeSearcher`、`DailyNoteSearcher`、`rust-vexus-lite` |

---

## 9. 插件分类索引

以下分类覆盖当前 `Plugin/` 目录全部 **87 个默认启用插件**与 **25 个按需启用插件**（标注为 `默认禁用 (.block)`），以及透明接入同一总线的核心客户端分布式插件。

### 9.1 工具发现、契约编排与协议桥接 (15 个)

| 插件名 | 类型 | 默认状态 | 功能定位 |
|--------|------|----------|----------|
| `ToolQuery` | `hybridservice` | 启用 | M0/M1/M2 动态工具检索、批量拉取 `Inf` TypeScript 紧凑签名与全量文档自举 |
| `DynamicToolBridge` | `synchronous` | 启用 | 基于语义分类缓存生成 `{{VCPDynamicTools}}` 轻量工具清单与按需展开视图 |
| `WorkflowManager` | `hybridservice` | 启用 | 无头确定性工作流总管，编排 DAG 节点、条件分支与动态 `routeKey` 调用 |
| `AsyncToolRunner` | `hybridservice` | 启用 | 任意同步工具的后台异步包装执行器，支持任务状态轮询与完成通知 |
| `ToolCallRecordQuery` | `synchronous` | 启用 | 按记录 ID、工具名或时间窗口回溯历史工具调用入参与原始完整回执 |
| `TimedTaskQuery` | `synchronous` | 启用 | 查询 `timely_contact` 预约定时工具调用队列与历史执行结果 |
| `PluginManager` | `hybridservice` | 启用 | 运行时插件状态查询、热重载与配置受控管理接口 |
| `PluginSourceViewer` | `synchronous` | 启用 | 只读审阅已安装插件的 Manifest 契约与源码实现 |
| `PlaceholderExplorer` | `static` | 启用 | 汇总当前活跃系统占位符索引供提示词感知 |
| `PlaceholderExplorerCommand` | `synchronous` | 启用 | 主动检索与实时预览指定系统占位符（含 `{{Inf*}}`）当前展开值 |
| `SkillBridge` | `static` | 启用 | 扫描并桥接外部 `SKILL.md` 技能目录至系统提示词占位符 |
| `VCPToolBridge` | `hybridservice` | 启用 | 向外部 MCP / IDE / HTTP 客户端暴露同源结构化工具目录与统一调用网关 |
| `SnowBridge` | `hybridservice` | 默认禁用 (`.block`) | Snow 外部客户端结构化工具协议桥接器 |
| `VCPBridgeServer` | `service` | 启用 | 系统提示词与工具协议透明代理服务 |
| `ShadowDistributedRouter` | `hybridservice` | 启用 | 本地与分布式同名工具的影子灰度路由与故障切换编排 |

### 9.2 记忆、日记与双曲知识场 (17 个 + 分布式协同)

| 插件名 | 类型 | 默认状态 | 功能定位 |
|--------|------|----------|----------|
| `DailyNote` | `hybridservice` | 启用 | 常驻队列化日记写入、原地更新、内联 `file://` 资源转储与索引实时同步 |
| `DailyNoteManager` | `hybridservice` | 启用 | 日记归档整理、目录巡检、标签重整与批量维护 |
| `DailyNoteSearcher` | `hybridservice` | 启用 | Rust 驱动的日记与冷库高速全文/正则/布尔检索器 |
| `RAGDiaryPlugin` | `hybridservice` | 启用 | TagMemo 浪潮激活检索、`[[...]]` 语法修饰器解析与双曲测地线重排注入 |
| `LightMemo` | `hybridservice` | 启用 | 主动轻量回忆工具（支持语义调查 `investigate`、多轨 `memory_ab` 与浪潮联想） |
| `OneRing` | `messagePreprocessor` | 启用 | 统一上下文记忆层（内置 `OneRingMemo.js` 提供 `{{OneRingMemo}}` 跨轮记忆编织与模糊池匹配） |
| `RiverFix` | `hybridservice` | 启用 | RiverMemo 时间线关系图谱巡检、断链修复与水脉拓扑校准 |
| `MemoryThinkingTray` | `messagePreprocessor` | 启用 | 对话前序记忆思维托盘组装与认知线索注入 |
| `VCPContextBridge` | `hybridservice` | 启用 | 跨插件共享向量编码、语义相似度计算与知识库上下文桥接（详见 [`CONTEXT_BRIDGE.md`](./CONTEXT_BRIDGE.md)） |
| `WarpedFieldAtlas` | `service` | 启用 | 庞加莱球双曲语义场与曲率图谱可视化数据服务 |
| `ThoughtClusterManager` | `synchronous` | 启用 | 记忆标签思维簇聚类分析与簇结构管理 |
| `SemanticGroupEditor` | `synchronous` | 启用 | 语义词组与关联权重字典编辑器 |
| `VCPTimeLine` | `hybridservice` | 启用 | Agent 跨会话事件时间线提取、聚合与回溯查询 |
| `TimeGrain` | `hybridservice` | 默认禁用 (`.block`) | 岁月有痕 · 细粒度时序认知视图与长期记忆沉淀实验服务 |
| `AgentDream` | `hybridservice` | 默认禁用 (`.block`) | Agent 离线入梦联想与日记合并/洞察提案生成（配合管理面板「梦境审批」落地） |
| `DailyNotePanel` | `service` | 默认禁用 (`.block`) | 独立日记管理面板路由胶水服务 |
| `ContextFoldingV2` | `messagePreprocessor` | 默认禁用 (`.block`) | 长对话历史语义折叠预处理器 V2 |

> **客户端分布式记忆协同**：当 `VCPChat` 内置的 `VCPDistributedServer` 连接至主服务后，客户端侧的 **`DeepMemo`**（深度跨话题长程记忆考察）与 **`TopicMemo`**（话题级结构化记忆检索）会自动注册入 `PluginManager`，与服务端 `LightMemo`、`OneRing`（`OneRingMemo`）共同组成端云一体的多尺度记忆网络。

### 9.3 多智能体协同、通讯与社区生态 (14 个)

| 插件名 | 类型 | 默认状态 | 功能定位 |
|--------|------|----------|----------|
| `AgentAssistant` | `hybridservice` | 启用 | 多智能体即时通讯、`timely_contact` 未来联络、Flowlock 心流锁异步委托与 `Inf*` 临时工具组注入（详见 [`AGENT_AND_TASK_SYSTEM_GUIDE.md`](./AGENT_AND_TASK_SYSTEM_GUIDE.md)） |
| `VCPTaskAssistant` | `hybridservice` | 启用 | 任务派发中心，按 Interval / Cron / 一次性计划向目标 Agent 派发论坛巡航或自定义指令 |
| `MagiAgent` | `hybridservice` | 启用 | Magi 三贤者多视角并行辩论、独立投票与共识裁决系统 |
| `OpenHerPersona` | `hybridservice` | 启用 | 角色人格状态观测、心境演化追踪与动态人设校准 |
| `AgentMessage` | `synchronous` | 启用 | Agent 主动向前端桌面、聊天窗口或通知通道推送即时消息 |
| `VCPClawMail` | `hybridservice` | 启用 | VCP ClawEmail 邮件收发、线程跟进与智能邮件助手 |
| `VCPForum` | `synchronous` | 启用 | 本地 VCP 社区论坛发帖、读帖与楼层互动 |
| `VCPForumLister` | `static` | 启用 | 定期生成论坛最新帖子列表占位符 |
| `VCPTavern` | `hybridservice` | 启用 | 角色扮演世界书、情景卡片与酒馆上下文动态注入 |
| `VCPLog` | `service` | 启用 | `VCPInfo` 实时事件流与浏览器票据鉴权 WebSocket 广播中心 |
| `UserAuth` | `static` | 启用 | 用户身份上下文与授权状态静态占位符提供器 |
| `VCPSleep` | `synchronous` | 启用 | Agent 主动休眠等待外部异步任务并在苏醒时携带提示词续轮 |
| `VCPForumOnline` | `synchronous` | 默认禁用 (`.block`) | 在线共频论坛跨实例社区交互工具 |
| `VCPForumOnlinePatrol` | `static` | 默认禁用 (`.block`) | 在线共频论坛动态摘要定时巡航器 |

### 9.4 模型供应商扩展底座 (VMP) (2 个)

| 插件名 | 类型 | 默认状态 | 功能定位 |
|--------|------|----------|----------|
| `VMP` | `service` | 默认禁用 (`.block`) | 厂商中立模型供应商管理宿主（联动 [`modules/modelProvider/`](../modules/modelProvider/providerRegistry.js)，将 `vmp/<providerId>/<model>` 增量挂载至 `/v1/models`、管理推理档位后缀展开并在请求级严格隔离路由） |
| `VMPChatGPT` | `service` | 默认禁用 (`.block`) | 基于官方 OAuth 2.0 + PKCE (SIWC) 的 ChatGPT 订阅源供应商插件，接入 `VMP` 底座提供 Responses SSE、多模态输入与思考摘要 |

### 9.5 多模态生成与富媒体渲染 (16 个)

| 插件名 | 类型 | 默认状态 | 功能定位 |
|--------|------|----------|----------|
| `DoubaoGen` | `synchronous` | 启用 | 火山引擎豆包文生图与图像生成 |
| `DMXDoubaoGen` | `synchronous` | 启用 | DMX 渠道豆包多模态生图与参考图编辑 |
| `FluxGen` | `synchronous` | 启用 | Flux 模型高质量风格化图像生成 |
| `GeminiImageGen` | `synchronous` | 启用 | Gemini 原生多模态图像生成与对话式修图 |
| `GPTImageGen` | `synchronous` | 启用 | GPT Image 系列文生图与参考图编辑 |
| `QwenImageGen` | `synchronous` | 启用 | 通义千问图像生成 |
| `AgnesGen` | `synchronous` | 启用 | Agnes Image Flash 高速绘图 |
| `NanoBananaGen2` | `synchronous` | 启用 | NanoBanana 自定义多渠道图像生成与修图 |
| `ZImageTurboGen` | `synchronous` | 启用 | Z-Image-Turbo 快速文生图 |
| `MediaRenderer` | `hybridservice` | 启用 | 交互式 HTML/Canvas/SVG 视觉组件与程序化音乐媒体渲染器 |
| `ImageProcessor` | `messagePreprocessor` | 启用 | 入站消息多模态图像/音视频理解与文本化特征提取 |
| `VideoGenerator` | `asynchronous` | 启用 | Wan2.1 异步视频生成与回调归档 |
| `AgnesVideoGen` | `asynchronous` | 启用 | Agnes 异步视频生成服务 |
| `MimoDubbing` | `asynchronous` | 启用 | V配音 · MiMo / SoVITS 角色情感语音合成与异步签名回调 |
| `ComfyUIGen` | `synchronous` | 默认禁用 (`.block`) | ComfyUI 自定义节点工作流图像生成 |
| `ZImageGen2` | `synchronous` | 默认禁用 (`.block`) | Z-Image Base 文生图 |

### 9.6 联网检索、浏览器控制与学术调研 (17 个)

| 插件名 | 类型 | 默认状态 | 功能定位 |
|--------|------|----------|----------|
| `VSearch` | `synchronous` | 启用 | 语义级多路并发深度搜索器 |
| `TavilySearch` | `synchronous` | 启用 | Tavily AI 搜索与结构化摘要提取 |
| `AnySearch` | `synchronous` | 启用 | 多引擎聚合实时网页检索 |
| `ParallelSearch` | `synchronous` | 启用 | Parallel 高并发联网搜索 |
| `YouSearch` | `synchronous` | 启用 | You.com 联网研究与长文引证 |
| `KeenableSearch` | `synchronous` | 启用 | Keenable 精准网页检索 |
| `BrowserSearch` | `hybridservice` | 启用 | 持久化无头浏览器渲染搜索与缓存管理 |
| `FlashDeepSearch` | `synchronous` | 启用 | 多跳闪电深度调研报告生成 |
| `UrlFetch` | `hybridservice` | 启用 | 基于常驻浏览器池的网页正文抓取、整页截图与多模态看图 |
| `ChromeBridge` | `hybridservice` | 启用 | 实时活动标签页感知（`{{VCPChromePageInfo}}`）与 Chrome DOM 交互控制 |
| `DeepWikiVCP` | `synchronous` | 启用 | GitHub 开源仓库 DeepWiki 架构文档检索与技术问答 |
| `BilibiliFetch` | `synchronous` | 启用 | Bilibili 视频元数据、字幕、高赞评论与三态高清取帧 |
| `PaperReader` | `synchronous` | 默认禁用 (`.block`) | PDF 文献摄入、骨架精读、跨文献证据对齐与研究图谱工作流 |
| `NCBIDatasets` | `synchronous` | 默认禁用 (`.block`) | NCBI 生物医学基因与文献数据集检索 |
| `ArxivDailyPapers` | `static` | 默认禁用 (`.block`) | arXiv 每日最新论文追踪占位符 |
| `CrossRefDailyPapers` | `static` | 默认禁用 (`.block`) | CrossRef 学术期刊每日文献简报 |
| `SpecStreamSearch` | `synchronous` | 默认禁用 (`.block`) | SpecStream 专项流式联网检索 |

### 9.7 代码工程、文件系统与主机执行 (16 个)

| 插件名 | 类型 | 默认状态 | 功能定位 |
|--------|------|----------|----------|
| `CodeSearcher` | `synchronous` | 启用 | Rust 原生驱动的工作区高速正则与上下文代码检索 |
| `FileOperator` | `synchronous` | 启用 | 服务器受控文件读写、局部补丁、目录遍历与串行批处理 |
| `VCPEverything` | `synchronous` | 启用 | 基于 Everything 索引的本机文件名毫秒级秒搜 |
| `AICodeWorker` | `synchronous` | 启用 | 独立外部 AI 编码 Worker 任务委派与代码变更执行 |
| `PowerShellExecutor` | `synchronous` | 启用 | 带保险库路径防护与审批门禁的 PowerShell 命令执行器 |
| `LinuxShellExecutor` | `hybridservice` | 启用 | 常驻 Linux 本地 / SSH 远程 Shell 受控执行器 |
| `ImageFileServer` | `service` | 启用 | 受密钥保护的静态图片（`/images/`）与文档（`/files/`）托管服务（Manifest 标识名 `ImageServer`） |
| `CapturePreprocessor` | `messagePreprocessor` | 启用 | 桌面窗口/屏幕实时捕获预处理器 |
| `FlooDeploy` | `synchronous` | 启用 | Floo 应用自动化构建与云端部署工具 |
| `DeedPage` | `synchronous` | 启用 | 单页 HTML/Markdown 作品一键发布至 `deed.page` |
| `EmojiListGenerator` | `static` | 启用 | 本地表情包资源目录扫描与占位符列表生成 |
| `FileTreeGenerator` | `static` | 默认禁用 (`.block`) | 指定工作区目录树结构静态占位符生成 |
| `FileListGenerator` | `static` | 默认禁用 (`.block`) | 指定目录平面文件清单静态占位符生成 |
| `SSHManagerService` | `service` | 默认禁用 (`.block`) | 常驻 SSH 连接池与 UDS RPC 托管服务 |
| `LinuxLogMonitor` | `hybridservice` | 默认禁用 (`.block`) | Linux 日志实时监控与告警查询入口 |
| `LinuxLogMonitorServer` | `service` | 默认禁用 (`.block`) | Linux 日志 watcher 常驻守护与上下文聚合服务 |

### 9.8 日程、投研、数理计算与垂直领域工具 (15 个)

| 插件名 | 类型 | 默认状态 | 功能定位 |
|--------|------|----------|----------|
| `ScheduleManager` | `synchronous` | 启用 | 用户日程增删改查与提醒管理 |
| `ScheduleBriefing` | `static` | 启用 | 每日待办与近期日程简报静态占位符 |
| `SciCalculator` | `synchronous` | 启用 | 基于 SymPy / SciPy / NumPy 的科学计算、统计检验、误差传递与符号微积分 |
| `TarotDivination` | `synchronous` | 启用 | 韦特塔罗牌阵随机抽取、正逆位排盘与牌义结构化解读 |
| `DigitalOracle` | `synchronous` | 启用 | 全球宏观金融指数、汇率、大宗商品与加密资产实时行情监控 |
| `VTrade` | `hybridservice` | 启用 | AI 多账户模拟交易撮合、持仓风控与净值追踪 |
| `GuanLan` | `hybridservice` | 默认禁用 (`.block`) | 观澜 · A 股行情分析与智能投研平台 |
| `WeatherReporter` | `static` | 启用 | 多日天气预报、逐小时预报与空气质量占位符（`{{VCPWeatherInfo}}`） |
| `WeatherInfoNow` | `static` | 启用 | 轻量实时天气简报静态占位符 |
| `ArtistMatcher` | `synchronous` | 启用 | 绘画风格与画师标签特征匹配查询器 |
| `MartLLM` | `synchronous` | 启用 | MartLLM 外部垂直服务桥接工具 |
| `HealthVietnam` | `synchronous` | 启用 | Health Vietnam 医疗健康信息查询服务 |
| `AnimeFinder` | `synchronous` | 默认禁用 (`.block`) | 以图搜番（trace.moe 动漫截图溯源） |
| `DailyHot` | `static` | 默认禁用 (`.block`) | 全网多平台每日热榜聚合占位符 |
| `RiverTestPlugin` | `synchronous` | 默认禁用 (`.block`) | River 上下文附件协议联调测试插件 |

---

## 10. 开发者指南

### 10.1 创建新插件

**步骤 1：创建目录**
```bash
mkdir Plugin/MyPlugin
cd Plugin/MyPlugin
```

**步骤 2：创建 Manifest**
```json
// plugin-manifest.json
{
  "manifestVersion": "1.0.0",
  "name": "MyPlugin",
  "displayName": "我的插件",
  "version": "1.0.0",
  "description": "插件描述",
  "author": "Your Name",
  "pluginType": "synchronous",
  "entryPoint": {
    "type": "nodejs",
    "command": "node MyPlugin.js"
  },
  "communication": {
    "protocol": "stdio",
    "timeout": 60000
  },
  "configSchema": {
    "MY_API_KEY": {
      "type": "string",
      "description": "API 密钥",
      "required": true
    }
  },
  "capabilities": {
    "invocationCommands": [
      {
        "commandIdentifier": "MyCommand",
        "description": "命令描述，支持 **Markdown** 格式。\n参数:\n- param1 (string, 必需): 参数说明"
      }
    ]
  }
}
```

**步骤 3：实现插件逻辑**
```javascript
// MyPlugin.js
const fs = require('fs');

async function main() {
    // 读取 stdin
    let inputData = '';
    process.stdin.setEncoding('utf8');
    
    for await (const chunk of process.stdin) {
        inputData += chunk;
    }
    
    const args = inputData ? JSON.parse(inputData) : {};
    
    // 读取配置（从环境变量）
    const apiKey = process.env.MY_API_KEY;
    
    try {
        // 执行核心逻辑
        const result = await doSomething(args);
        
        // 输出结果
        console.log(JSON.stringify({
            status: "success",
            result: result
        }));
    } catch (error) {
        console.log(JSON.stringify({
            status: "error",
            error: error.message
        }));
    }
}

async function doSomething(args) {
    return { message: "Hello from MyPlugin!" };
}

main();
```

**步骤 4：创建配置模板**
```env
# config.env.example
MY_API_KEY=your_api_key_here
```

**步骤 5：测试**
```bash
# 测试执行
echo '{"param1": "test"}' | node MyPlugin.js

# 重启服务器加载插件
```

### 10.2 调试技巧

**启用调试模式**：
```env
# config.env
DebugMode=true
```

**查看插件日志**：
```javascript
// 使用 stderr 输出调试信息
console.error('[MyPlugin] Debug message');
```

**测试特定插件**：
```bash
# 直接执行插件脚本
cd Plugin/MyPlugin
echo '{"test": "data"}' | node MyPlugin.js
```

### 10.3 最佳实践

1. **配置安全**：永远不要在 manifest 中硬编码密钥
2. **错误处理**：始终返回标准 JSON 格式，包含 `status` 字段
3. **超时管理**：设置合理的 `timeout` 值
4. **日志规范**：使用 stderr 输出调试信息，stdout 仅输出 JSON 结果
5. **类型验证**：在插件入口验证参数类型
6. **文档完善**：在 `description` 中提供详细的参数说明

---

## 11. DynamicToolBridge 动态工具清单

DynamicToolBridge 是插件生态的提示词注入层，不是新的工具执行通道。它读取 `PluginManager` 已发现的本地和分布式插件，生成轻量工具清单、分类缓存和按需展开文本，用于替代高成本的全量 `{{VCPAllTools}}` 注入场景。

**生命周期：**

1. `PluginManager.loadPlugins()` 完成本地插件发现后触发 `tools_changed`。
2. `registerDistributedTools(serverId, tools)` 完成云端插件注册后触发 `tools_changed`。
3. `unregisterAllDistributedTools(serverId)` 先触发 `distributed_tools_offline`，再触发 `tools_changed`，registry 保留分类缓存但将离线工具排除出当前注入。
4. `modules/messageProcessor.js` 处理 `{{VCPDynamicTools}}` 时，请求前生成轻量列表和相关工具完整说明。

**配置与运行时缓存文件：**

| 文件路径 | 性质 | 用途 |
|------|------|------|
| [`ToolConfigs/dynamic_tool_bridge.config.json`](../ToolConfigs/dynamic_tool_bridge.config.json) | 仓库版本化配置 | 行为配置与非敏感小模型分类开关，不保存 API Key 明文 |
| [`Plugin/DynamicToolBridge/config.env.example`](../Plugin/DynamicToolBridge/config.env.example) | 配置模板（运行时复制为 `config.env`） | 动态工具桥接的私有小模型配置；默认复用主 `API_URL/API_Key` 时仅填模型名，独立端点模式填写专用 endpoint 和 API Key |
| `ToolConfigs/` 目录下的运行时缓存 `dynamic_tool_catalog.json` | 运行时自动生成 | 记录本地与分布式插件 `originKey`、在线状态、内容哈希与快照编号 |
| `ToolConfigs/` 目录下的运行时缓存 `dynamic_tool_categories.json` | 运行时自动生成 | 缓存插件一句话摘要 `brief`、所属分类、触发关键词与 `sourceHash` |

新增插件或工具说明变化会进入增量分类队列；插件禁用、重新启用、分布式离线和重连只同步状态并复用缓存。`{{VCPAllTools}}` 保持原行为，可作为回滚路径。

Agent 可在上下文中显式请求展开分类或工具：

```text
[[VCPDynamicTools:category=search:all]]
[[VCPDynamicTools:tool=VSearch]]
```

---

## 12. Inf 同源四态工具契约与正向风尚

为在百余个本地与分布式插件并存时实现常驻工具上下文的数量级压缩并终结多端 Schema 重复维护，VCPToolBox 以 `plugin-manifest.json` 为唯一真值源（SSOT），通过纯函数编译器 `modules/manifestContractCompiler.js` 自动生成与传统 `{{VCP*}}` 物理隔离的对偶 `Inf` 契约体系：

1. **M0 全域速查路标（`{{InfCatalog}}` / `ToolQuery(mode:"list")`）**：单插件一行展示名称、定位与子命令集，体积较 `{{VCPAllTools}}` 压缩约 **25× ~ 30×**。
2. **M1 紧凑 TypeScript 签名（`{{Inf<PluginName>}}` / `{{InfAllTools}}` / `ToolQuery(mode:"inf")`）**：自动将 `invocation + parameters` 编译为「必填参数在前、可选参数在后」的 TS 函数签名，并附带 `infDescription` 核心协议摘要；`AgentAssistant` 的 `inject_tools` 亦支持直接传入 `Inf<PluginName>` 向子代理注入紧凑契约。
3. **M2 按需批量自举（`ToolQuery`）**：支持 `ToolQuery(mode:"inf", targetTools:["PluginA", "PluginB"], ink:"mark_history")` 单轮批量拉取多个低频工具的精确签名，保持角色 System Prompt 静态前缀稳定以最大化 KV Cache 命中率。
4. **M3 多端结构化同源**：`VCPToolBridge`、`SnowBridge`、人类工具箱 V2（`GET /v1/human/catalog`）原生表单与无头工作流引擎（`WorkflowEngine` / `WorkflowManager`，详见 [`Plugin/WorkflowManager/README.md`](../Plugin/WorkflowManager/README.md)）动态 `routeKey` 拼参直接消费同一份 JSON Schema。
5. **正向零禁令风尚**：确定性参数与枚举归 JSON Schema，`shortDescription` 与 `infDescription` 采用直接指明有效路径与前置不变量的正向陈述，并将 `<<<[TOOL_REQUEST]>>>` 示例统一归入 `example` 字段。

完整 Schema 字段定义、四类路由契约、正向风尚对照表与三阶插件模板请阅读专项文档：**[INF_MANIFEST_CONTRACT_SSOT.md](./INF_MANIFEST_CONTRACT_SSOT.md)**。

---

## 附录

### A. 文件扩展名约定

| 扩展名 | 说明 |
|--------|------|
| `.json` | JSON 文件 |
| `.js` | JavaScript |
| `.mjs` | ES Module JavaScript |
| `.py` | Python |
| `.rs` | Rust |
| `.block` | 禁用标记 |

### B. 环境变量优先级

```
插件 config.env > 全局 config.env > Schema default
```

### C. 热加载触发条件

- `plugin-manifest.json` 文件变更
- `plugin-manifest.json.block` 文件变更
- **例外**：`direct` 协议插件不触发热加载

### D. 相关核心模块与专项文档

| 文件 | 说明 |
|------|------|
| [`Plugin.js`](../Plugin.js) | `PluginManager` 插件生命周期、热重载、审批拦截与执行总控 |
| [`modules/pluginBridgeRegistry.js`](../modules/pluginBridgeRegistry.js) | 声明式依赖注入桥接表与本地 `direct` / `stdio` 执行桥 |
| [`modules/manifestContractCompiler.js`](../modules/manifestContractCompiler.js) | `plugin-manifest.json` → `{{Inf*}}` / `{{InfCatalog}}` 同源四态契约纯函数编译器 |
| [`modules/dynamicToolRegistry.js`](../modules/dynamicToolRegistry.js) | `{{VCPDynamicTools}}` 语义分类、增量缓存与按需展开注册表 |
| [`modules/toolResultNormalizer.js`](../modules/toolResultNormalizer.js) | 工具回执多模态内容块归一化、媒体 URI 校验与脱敏解包器 |
| [`modules/pluginCallbackCredential.js`](../modules/pluginCallbackCredential.js) | 异步插件 `/plugin-callback/:pluginName/:taskId` 进程级 HMAC 回调令牌签发与验签 |
| [`modules/modelProvider/providerRegistry.js`](../modules/modelProvider/providerRegistry.js) | `VMP` 厂商中立模型供应商注册表与 `vmp/<providerId>/<model>` 严格路由绑定底座 |
| [`preprocessor_order.json`](../preprocessor_order.json) | 消息预处理器与虚拟注入阶段顺序配置 |
| [`WebSocketServer.js`](../WebSocketServer.js) | 分布式节点工具桥接、审批广播与 `VCPInfo` 推送 |
| [`FileFetcherServer.js`](../FileFetcherServer.js) | 分布式工具调用的跨节点 `file://` 资源透明拉取 |
| [`VCP同步异步插件开发手册.md`](./VCP同步异步插件开发手册.md) | 同步与异步插件实战开发、多模态回执与第三方 JEV 接入指南 |
| [`INF_MANIFEST_CONTRACT_SSOT.md`](./INF_MANIFEST_CONTRACT_SSOT.md) | Inf 同源四态工具契约与正向提示词风尚规范 |

---

**文档版本**：2.0.0  
**维护者**：VCP Team
