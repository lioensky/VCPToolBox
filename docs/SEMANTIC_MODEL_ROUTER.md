# 语义任务智能模型路由器（Semantic Model Router）

> **定位**：本文阐述语义模型路由器（`VCPModelAuto` 与多预设虚拟模型）的配置结构、上下文加权向量匹配与容灾候选链算法，以及现行 `/admin_api/semantic-router/*` 管理接口与 `AdminPanel-Vue` 可视化规则编辑器。

## 1. 功能概述

语义模型路由器允许客户端使用一个虚拟模型名（默认 `VCPModelAuto`，或任意自定义预设名）发起聊天请求。VCPToolBox 收到请求后按以下确定性管线完成分流与容灾：

1. 提取消息上下文中的最后一条有效用户消息与最后一条 AI 回复，分别执行向量化。
2. 按预设或全局权重合并为归一化的**上下文向量**。
3. 与目标预设下每条启用路由项的 `description` 向量计算余弦相似度。
4. 选出相似度最高且达到 `matchThreshold` 的候选路由作为本次请求的主选后端模型。
5. 将同预设内达到阈值的可容灾路由（`failoverPool !== false`）与 `defaultModel`、`fallbackModels` 按序去重拼接为**容灾候选链**，注入 `fetchWithRetry` 指数退避机制；上游单模型故障时下一次重试自动切换至下一候选模型。
6. 当向量化不可用、最高相似度低于阈值或 `RAGDiaryPlugin` 未就绪时，平滑回退至 `defaultModel` 与 `fallbackModels`。

对外完整兼容 OpenAI `/v1/chat/completions`、`/v1/models` 及 [`routes/protocolBridge.js`](../routes/protocolBridge.js) 多协议入口，客户端仅需在 `model` 字段选择 `VCPModelAuto` 或任一预设名即可启用。

## 2. 涉及文件

| 文件 | 角色 |
|------|------|
| [`SemanticModelRouter.json.example`](../SemanticModelRouter.json.example) | 默认模板配置；运行时读取根目录 `SemanticModelRouter.json`（缺失时自动生成示例并支持 `fs.watch` 热加载） |
| [`modules/semanticModelRouter.js`](../modules/semanticModelRouter.js) | 核心引擎：配置归一化与热加载、上下文向量合成、余弦路由解析、容灾候选链构建、虚拟模型清单生成 |
| [`modules/chatCompletionHandler.js`](../modules/chatCompletionHandler.js) | 在变量替换前执行语义路由解析，将真实目标模型写入上下文并将容灾候选链注入 `fetchWithRetry` |
| [`modules/handlers/streamHandler.js`](../modules/handlers/streamHandler.js) | VCP 流式工具循环内的后续模型调用持续复用同一容灾候选链 |
| [`modules/handlers/nonStreamHandler.js`](../modules/handlers/nonStreamHandler.js) | VCP 非流式工具循环内的后续模型调用持续复用同一容灾候选链 |
| [`server.js`](../server.js) | 实例化并初始化路由器、向 `GET /v1/models` 注入虚拟模型条目、向 `adminPanelRoutes` 注入运行时实例 |
| [`routes/admin/semanticRouter.js`](../routes/admin/semanticRouter.js) | 管理后端路由：提供配置读取/保存、上游模型列表拉取及在线语义匹配预览 API |
| [`adminServer.js`](../adminServer.js) | 独立管理面板进程：本地挂载配置读写与模型拉取，并将 `POST /admin_api/semantic-router/preview` 显式代理至主进程运行态 |
| [`AdminPanel-Vue/src/api/semanticRouter.ts`](../AdminPanel-Vue/src/api/semanticRouter.ts) | 前端强类型 API 客户端（`getConfig`、`saveConfig`、`getUpstreamModels`、`preview`） |
| [`AdminPanel-Vue/src/views/SemanticModelRouterEditor.vue`](../AdminPanel-Vue/src/views/SemanticModelRouterEditor.vue) | `AdminPanel-Vue` 可视化预设编辑器与在线匹配阈值调试工作台（路由路径 `/semantic-model-router-editor`） |

## 3. JSON 配置规范

### 3.1 顶层字段

```json
{
  "enabled": true,
  "autoModelName": "VCPModelAuto",
  "defaultPreset": "default",
  "matchThreshold": 0.18,
  "contextWeights": [0.7, 0.3],
  "presets": {}
}
```

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `enabled` | boolean | `true` | 总开关。设为 `false` 时跳过语义路由，`GET /v1/models` 亦不再追加虚拟模型 |
| `autoModelName` | string | `"VCPModelAuto"` | 默认预设对外暴露的虚拟模型 ID |
| `defaultPreset` | string | `"default"` | 客户端请求 `autoModelName` 时实际命中的预设键名 |
| `matchThreshold` | number | `0.18` | 全局余弦相似度阈值，单个预设可独立覆盖 |
| `contextWeights` | number[] | `[0.7, 0.3]` | `[user向量权重, assistant向量权重]`，单个预设可独立覆盖 |
| `presets` | object | 必填 | 预设字典，键名即为对外暴露的预设虚拟模型 ID |

### 3.2 预设字段

```json
{
  "presets": {
    "default": {
      "displayName": "VCPModelAuto",
      "defaultModel": "gemini-2.5-flash",
      "fallbackModels": ["gemini-2.5-pro", "gpt-4.1"],
      "matchThreshold": 0.18,
      "contextWeights": [0.7, 0.3],
      "routes": []
    }
  }
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `displayName` | string | 否 | 在 `/v1/models` 与管理面板标签页中展示的名称 |
| `defaultModel` | string | 是 | 兜底主模型；向量化不可用或未达相似度阈值时采用 |
| `fallbackModels` | string[] | 否 | 当命中模型与 `defaultModel` 均失败时按序尝试的容灾模型列表 |
| `matchThreshold` | number | 否 | 当前预设专属相似度阈值（覆盖顶层 `matchThreshold`） |
| `contextWeights` | number[] | 否 | 当前预设专属上下文向量权重（覆盖顶层 `contextWeights`） |
| `routes` | object[] | 是 | 参与语义相似度匹配的候选路由规则列表 |

### 3.3 路由项字段

```json
{
  "name": "coding",
  "model": "claude-sonnet-4",
  "description": "编程、代码修改、软件架构、调试、命令行、工程实现、技术方案",
  "failoverPool": true,
  "enabled": true
}
```

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | string | 否 | 规则名称，用于服务端日志与管理面板预览表展示 |
| `model` | string | 是 | 命中后实际发往上游（或经 `ModelRedirect.json` 映射）的模型标识 |
| `description` | string | 是 | 该模型擅长的任务语义描述，经向量化后与对话上下文向量计算余弦相似度 |
| `failoverPool` | boolean | 否（默认 `true`） | 是否加入同预设容灾轮换池；设为 `false` 时仅在自身直接居首命中时使用，失败后直接跳至 `defaultModel + fallbackModels` |
| `enabled` | boolean | 否（默认 `true`） | 设为 `false` 时该路由项不参与向量匹配 |

### 3.4 模板参考

仓库根目录提供 [`SemanticModelRouter.json.example`](../SemanticModelRouter.json.example)，内置 `default`（通用编码/创作/快速问答分流）与 `VCPModelCoding`（工程落地/架构评审专项分流）两套完整预设模板。

## 4. 触发条件

聊天请求满足以下任一条件即进入语义路由：

- `model === autoModelName`（默认 `"VCPModelAuto"`），解析至 `defaultPreset` 指向的预设；
- `model` 等于 `presets` 字典中的某个键名，直接解析至对应预设。

判定逻辑由 [`modules/semanticModelRouter.js`](../modules/semanticModelRouter.js) 中的 `SemanticModelRouter.isRoutingModel()` 与 `SemanticModelRouter.resolvePresetName()` 执行。非语义路由模型（如常规固定模型 ID）保持原有 `modelRedirectHandler` 路径不变。

## 5. 核心处理流程

### 5.1 启动期

在 [`server.js`](../server.js) 启动序列中：

```text
startServer()
  ├─ modelRedirectHandler.loadModelRedirectConfig('ModelRedirect.json')
  └─ semanticModelRouter.initialize('SemanticModelRouter.json', DEBUG_MODE)
       ├─ ensureConfigFile（文件不存在时自动写入默认示例配置）
       ├─ loadConfig（读取 JSON 并经 normalizeConfig 归一化校验）
       └─ startWatcher（fs.watch 监听变更，250ms 防抖自动热重载）
```

`ChatCompletionHandler` 构造时注入 `semanticModelRouter` 单例。

### 5.2 请求期

[`modules/chatCompletionHandler.js`](../modules/chatCompletionHandler.js) 按以下时序衔接语义路由与变量管线：

1. **前置识别**：若 `req.body.model` 命中语义路由虚拟模型，暂不执行前置 `modelRedirectHandler`，保留虚拟模型名进入上下文组装阶段。
2. **前置预处理**：完成角色分割、`{{TransBase64}}` 剥离与 `VCPTavern` 预设注入。
3. **语义路由解析**（位于统一变量替换之前）：
   - 调用 `semanticModelRouter.resolveRoute()` 计算最佳模型与容灾候选链；
   - 将选出的 `selectedModel` 经 `modelRedirectHandler.redirectModelForBackend` 映射为真实后端模型并写入 `originalBody.model`；
   - 应用 `applyChinaModelThinkingControl` 思维链控制参数。
4. **模型感知变量替换**：进入 `replaceAgentVariables` / `replaceOtherVariables`（如 [`modules/sarPromptManager.js`](../modules/sarPromptManager.js)），此时 `originalBody.model` 已是解析后的真实模型，确保按模型条件触发的 `{{Sar*}}` 提示词精准生效。
5. **容灾链贯穿工具循环**：将 `semanticModelFallbackCandidates` 传入 `fetchWithRetry`；后续 [`modules/handlers/streamHandler.js`](../modules/handlers/streamHandler.js) 与 [`modules/handlers/nonStreamHandler.js`](../modules/handlers/nonStreamHandler.js) 工具循环内的每一次上游请求均共享同一份容灾候选链。

### 5.3 路由解析与 `buildFallbackPlan`

`SemanticModelRouter.resolveRoute()` 执行步骤：

```text
preset = resolvePresetName(requestedModel)
ragPlugin = pluginManager.messagePreprocessors.get('RAGDiaryPlugin')
  ↳ 未就绪 → 返回 buildDefaultPlan(reason='rag_plugin_unavailable')

contextVector = buildContextVector(messages, ragPlugin, preset)
  ├─ findLastMessageText(messages, 'user')       // 自动跳过 [系统提示:] / [系统邀请指令:] / VCP_TOOL_PAYLOAD
  ├─ findLastMessageText(messages, 'assistant')
  ├─ ragPlugin.sanitizeForEmbedding（若可用）
  ├─ 并发 getSingleEmbeddingCached(user) + getSingleEmbeddingCached(assistant)
  └─ ragPlugin._getWeightedAverageVector(vectors, contextWeights)
  ↳ 向量化不可用 → 返回 buildDefaultPlan(reason='context_embedding_unavailable')

scoredRoutes = preset.routes.filter(r => r.enabled !== false).map(route => {
  descVector = getDescriptionVector(ragPlugin, route.description)
                ↳ 优先调用 KnowledgeBaseManager.getPluginDescriptionVector（持久化于 SQLite kv_store）
                ↳ 回退调用 ragPlugin.getSingleEmbeddingCached
  similarity = cosineSimilarity(contextVector, descVector)
})

scoredRoutes.sort(by similarity desc)
matchedRoutes = scoredRoutes.filter(similarity >= threshold)
candidates = buildFallbackPlan(preset, matchedRoutes)
selectedModel = candidates[0] || preset.defaultModel || requestedModel
```

`SemanticModelRouter.buildFallbackPlan()` 组装规则：

```text
if matchedRoutes 非空:
  primary = matchedRoutes[0]                  // 相似度居首的命中项
  push primary.model
  if primary.failoverPool !== false:
    for route in matchedRoutes[1..]:
      if route.failoverPool !== false: push route.model
push preset.defaultModel
push preset.fallbackModels...
按首次出现顺序去重
```

### 5.4 容灾重试与虚拟模型暴露

- **按尝试轮次切换模型**：`fetchWithRetry` 取 `maxAttempts = max(retries, candidates.length)`；遇到 `500 / 503 / 429`、含 `token` 的 `401`、连接超时或网络异常时，`applyModelFallbackForAttempt` 将请求体 `model` 切换为 `candidates[min(attempt, candidates.length - 1)]`。客户端主动中断（`/v1/interrupt`）直接终止，不触发容灾轮换。
- **`GET /v1/models` 虚拟模型注入**：[`server.js`](../server.js) 在返回上游模型目录（及可选 VMP 扩展目录）前调用 `appendSemanticRouterModels(modelsData)`，追加 `autoModelName`（如 `VCPModelAuto`）及所有非默认预设名（固定 `owned_by: "vcp-semantic-router"`）。即便上游 `/v1/models` 暂时离线，该端点仍返回语义路由虚拟模型列表，确保前端模型选择器始终可用。

## 6. 持久化与热加载

- **文件监听热加载**：`SemanticModelRouter.json` 由 `fs.watch`（250ms 防抖）实时监听，磁盘保存或管理面板 `PUT` 写入后自动执行 `loadConfig()` 更新内存配置；若遇到非法 JSON 则保留安全兜底配置并记录告警日志。
- **SQLite 描述向量缓存**：路由描述文本向量以 `plugin_desc_hash:<sha256(description)>` 持久化于 `VectorStore/knowledge_base.sqlite` 的 `kv_store` 表（由 [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js) `getPluginDescriptionVector` 提供），进程重启或热重载后命中 SQLite 即零 API 开销恢复。

## 7. 管理面板与在线匹配调试 API

语义模型路由器配备完整的 `/admin_api/semantic-router/*` 管理接口与 `AdminPanel-Vue` 可视化工作台。

### 7.1 后端管理端点 (`routes/admin/semanticRouter.js`)

所有端点受 `adminAuth`（Basic Auth / `admin_auth` 会话 Cookie）保护：

| 方法 | 完整路径 | 双进程执行位置 | 功能说明 |
|------|----------|----------------|----------|
| `GET` | `/admin_api/semantic-router/config` | `adminServer.js` 本地 / `server.js` | 读取并返回归一化后的 `SemanticModelRouter.json` 配置对象与存在状态 |
| `PUT` | `/admin_api/semantic-router/config` | `adminServer.js` 本地 / `server.js` | 执行结构校验与 `normalizeConfig` 归一化后原子写回 `SemanticModelRouter.json`，由主进程 `fs.watch` 自动热重载 |
| `GET` | `/admin_api/semantic-router/upstream-models` | `adminServer.js` 本地 / `server.js` | 拉取上游 `${API_URL}/v1/models` 并结合 `modelRedirectHandler` 映射规则返回可选模型清单（标记 `redirected` 与 `upstreamId`） |
| `POST` | `/admin_api/semantic-router/preview` | `adminServer.js` 显式代理 → `server.js` 主进程 | 传入 `presetName` / `requestedModel` 及测试用 `userText`、`assistantText` 或 `messages`，调用主进程实时计算各条 route 的余弦相似度排位（`rankedRoutes`）、最终 `selectedModel` 与完整 `candidates` 容灾链 |

### 7.2 AdminPanel-Vue 可视化编辑器 (`SemanticModelRouterEditor.vue`)

在管理控制台左侧 **「核心 → 语义模型路由器」**（路由 `/semantic-model-router-editor`，源码 [`AdminPanel-Vue/src/views/SemanticModelRouterEditor.vue`](../AdminPanel-Vue/src/views/SemanticModelRouterEditor.vue)，API 层 [`AdminPanel-Vue/src/api/semanticRouter.ts`](../AdminPanel-Vue/src/api/semanticRouter.ts)）中提供以下全生命周期运维能力：

- **全局概览与开关**：一键切换 `enabled` 总开关，配置 `autoModelName`、`defaultPreset`、全局 `matchThreshold` 及 User/AI 上下文向量权重，并提供未保存脏状态守卫（`UiDirtyIndicator` + `onBeforeRouteLeave` 离开确认）。
- **多预设标签页编排**：支持新增、复制、删除预设，独立设置每个预设的 `displayName`、`defaultModel`、多行有序 `fallbackModels`、局部阈值与权重，以及路由规则项（`name`、`model`、`description`、`failoverPool`、`enabled`）。所有模型输入框自动绑定来自 `/admin_api/semantic-router/upstream-models` 的候选 `<datalist>`。
- **在线语义匹配预览器**：在页面底部直接输入示例用户消息与上一轮 AI 回复，点击预览即可查看主进程实时计算的命中原因、最终选中模型、容灾候选链序列以及每条路由规则精确到小数点后 4 位的相似度得分表。

## 8. 运行边界说明

- **系统提示与工具载荷自动跳过**：当消息末尾是工具回执占位或系统通知（`[系统提示:]`、`[系统邀请指令:]`、`<!-- VCP_TOOL_PAYLOAD -->`）时，`findLastMessageText` 会自动向上回溯真实对话文本；若整段历史无有效用户文本则平滑使用 `defaultModel`。
- **单次请求内候选链一致性**：同一轮 `/v1/chat/completions` 请求及其触发的多步 VCP 工具循环全程共享首轮解析出的容灾候选链，保证同一回合内的模型推理风格与上下文缓存稳定。
- **协议透明性**：路由器仅决策并替换发往上游的 `model` 字段，不篡改 `messages` 或工具定义；同一预设内的候选模型应选择对当前 Agent 提示词与多模态输入能力兼容的模型族。