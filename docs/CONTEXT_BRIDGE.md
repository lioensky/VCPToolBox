# ContextBridge — 上下文向量引力场与结构化召回公开接口

**当前版本：** `1.4`  
**实现模块：** [`Plugin/RAGDiaryPlugin/ContextBridge.js`](../Plugin/RAGDiaryPlugin/ContextBridge.js)  
**宿主与注入入口：** [`Plugin/RAGDiaryPlugin/RAGDiaryPlugin.js`](../Plugin/RAGDiaryPlugin/RAGDiaryPlugin.js) `getContextBridge()` $\rightarrow$ [`Plugin.js`](../Plugin.js) `loadPlugins()` 依赖注入循环

> **命名区分**：本文介绍的是 VCP 主进程内部由 `RAGDiaryPlugin` 暴露给其他后端插件与路由的只读 JavaScript 对象 `ContextBridge`（`dependencies.contextBridge`）。若外部分布式客户端需要在请求模型前通过 WebSocket 远程展开系统消息环境宏与记忆占位符，请参阅独立混合服务插件 [`Plugin/VCPContextBridge/README.md`](../Plugin/VCPContextBridge/README.md)（`ResolveContext`）。

---

## 1. 概述与设计原则

`ContextBridge` v1.4 是 `RAGDiaryPlugin` 向其他 VCP 插件及内部只读 HTTP 路由（如 `POST /v1/memory/search`）暴露的**冻结只读能力桥**，零重复维护即可安全共享：

- 当前会话按楼层指数衰减的聚合上下文向量（`user` / `assistant`）与历史逐轮向量序列；
- 基于相邻相似度阈值的连续对话主题分段（Topic Segmentation）；
- 向量逻辑深度 $L$ 与语义宽度 $S$ 指标计算；
- 与聊天主链路共享内存缓存与去重飞行锁的 Embedding 向量化及高阈值模糊缓存复用；
- 基于 Rust 原生 **RiverMemo V5** 或纯双曲 **KNN** 的结构化日记检索（`retrieveDiary` / `searchDiary`）；
- 与聊天完全同构的多轮投影 + RiverMemo V5 + 联想共现 + `[[VCP元思考V3]]` 共享观测召回（`recallMemory` / `resolveStarPoolDiaries`）；
- 面向 `ContextFoldingV2` 动态上下文折叠的延迟绑定 `foldingStore` 访问器。

**四大契约不变式**：
1. **不可变封装**：顶层对象与 `foldingStore` 子视图均经 `Object.freeze()` 冻结，外部调用者无法篡改 `RAGDiaryPlugin` 内部状态。
2. **零文档重嵌入**：所有日记检索接口直接消费 `KnowledgeBaseManager` 与 `NativeKnowledgeRuntime` 已维护的权威索引，绝不触发文档重切块或重向量化。
3. **观测句柄自动回收**：`recallMemory` 在内部共享 `ownedMemoObservations`，并在 `finally` 块中确定性调用 `releaseMemoObservation` 释放原生观测载荷。
4. **时序竞态免疫**：`foldingStore` 采用动态 `getter` 暴露，即使插件注入时刻 `FoldingStore` 尚未完成热重载初始化，后续运行期访问仍能透明取得最新有效实例。

---

## 2. 插件快速接入指南

### Step 1：在 `plugin-manifest.json` 声明依赖

```json
{
  "name": "MyMemoryConsumerPlugin",
  "pluginType": "hybridservice",
  "requiresContextBridge": true,
  "entryPoint": {
    "script": "MyPlugin.js"
  },
  "communication": {
    "protocol": "direct"
  }
}
```

### Step 2：在 `initialize(config, dependencies)` 接收实例

```javascript
class MyMemoryConsumerPlugin {
  constructor() {
    this.contextBridge = null;
  }

  initialize(config, dependencies) {
    if (dependencies?.contextBridge) {
      this.contextBridge = dependencies.contextBridge;
      console.log(`[MyPlugin] ContextBridge v${this.contextBridge.version} injected.`);
    }
  }
}
```

---

## 3. 架构委托关系图

```mermaid
flowchart TB
    PM["Plugin.js · loadPlugins()<br/>检测 requiresContextBridge: true"]
    ROUTES["routes/memorySearch.js<br/>POST /v1/memory/search"]
    CB["ContextBridge v1.4 (Object.freeze)<br/>Plugin/RAGDiaryPlugin/ContextBridge.js"]

    subgraph RAG["RAGDiaryPlugin 内部组件"]
        CVM["ContextVectorManager<br/>衰减聚合 · 主题分段 · L/S 指标"]
        EMB["EmbeddingService &amp; CacheManager<br/>单飞缓存向量化 · embeddingTextIndex 模糊复用"]
        META["MetaThinkingManager V3<br/>星池作用域解析 · 三体纯张量公式"]
        FS["FoldingStore (SQLite)<br/>动态 getter · 摘要与折叠向量缓存"]
    end

    subgraph KBM["KnowledgeBaseManager &amp; Rust Vexus-Lite"]
        RIVER["executeNativeRiverQuery<br/>RiverMemo V5 · Topology V3"]
        KNN["searchKnn<br/>全局双曲 Chunk 纯 ANN"]
    end

    PM --> CB
    ROUTES --> CB
    CB --> CVM
    CB --> EMB
    CB --> META
    CB --> FS
    CB --> RIVER
    CB --> KNN
```

---

## 4. 完整 API 契约参考（v1.4）

### 4.1 元属性

| 属性 | 类型 | 值 / 说明 |
| :--- | :--- | :--- |
| `version` | `string` | `'1.4'` — 接口语义版本号，供消费端做能力探测 |

---

### 4.2 会话上下文向量与 EPA 指标

#### `getAggregatedVector(role?)`
获取当前会话按楼层指数衰减聚合后的上下文语义重心向量（常用于获取当前会话的 `contextVector`）。

- **参数**：`role?: 'assistant' | 'user'`（默认 `'assistant'`）
- **返回**：`Float32Array | null`

#### `getHistoryAssistantVectors()` / `getHistoryUserVectors()`
按时间顺序返回当前会话已缓存的全部历史 AI 回复向量或用户输入向量列表。

- **返回**：`Array<Float32Array>`（无历史时返回 `[]`）

#### `getContextSegments(messages, similarityThreshold?)`
将连续高相似度的聊天消息归并为语义主题段落（Segment）。

- **参数**：
  - `messages: Array<{ role: string, content: string | Array }>` — OpenAI 格式消息数组
  - `similarityThreshold?: number` — 分段余弦阈值，默认 `0.70`
- **返回**：`Array<{ vector: Float32Array, text: string, roles: string[], range: [number, number], count: number }>`

#### `computeLogicDepth(vector)` / `computeSemanticWidth(vector)`
- `computeLogicDepth(vector: Array<number> | Float32Array): number` — 返回逻辑深度指数 $L \in [0, 1]$（越接近 `1` 表示能量越聚焦于少数核心语义轴）。
- `computeSemanticWidth(vector: Array<number> | Float32Array): number` — 返回基于归一化熵的语义宽度指数 $S \in [0, 1]$（越接近 `1` 表示语义越宽泛发散）。

---

### 4.3 向量化与缓存复用工具

#### `embedText(text, options?)` — `async`
带内存缓存与并发去重的单文本向量化；缓存未命中时调用上游 Embedding API。

- **参数**：`text: string`, `options?: { contextRole?: 'user' | 'assistant', signal?: AbortSignal }`
- **返回**：`Promise<Array<number> | null>`

#### `embedBatch(texts)` — `async`
带缓存的批量文本向量化。

- **参数**：`texts: string[]`
- **返回**：`Promise<Array<Array<number> | null>>`（与输入等长，单条失败处为 `null`）

#### `getEmbeddingFromCache(text, contextRole?)`
纯内存精确查表获取已缓存向量，**绝不触发外部 API**。

- **参数**：`text: string`, `contextRole?: 'user' | 'assistant'`
- **返回**：`Array<number> | null`

#### `getFuzzyEmbeddingFromCache(text, options?)`
在 `RAGDiaryPlugin` 的 `embeddingTextIndex` 中对经 [`modules/contextEmbeddingInput.js`](../modules/contextEmbeddingInput.js) 投影后的文本执行高阈值近似匹配（**不触发外部 API**）。主要供 `ContextFoldingV2` 在 RAG 主链路完成后直接复用近似相同的最新楼层向量。

- **参数**：
  - `text: string`
  - `options?: { contextRole?: string, threshold?: number, minLength?: number, maxScan?: number, maxLengthDiffRatio?: number, maxLengthDiffAbs?: number }`
- **返回**：`{ vector: Array<number>, similarity: number, textPreview: string, length: number } | null`

---

### 4.4 结构化热日记检索接口

#### `searchDiary(diaryNames, queryVector, k?)` — `async`
在指定日记本上执行只读纯双曲近邻检索（底层委托 `KnowledgeBaseManager.searchKnn`，不运行 Tag 感应或拓扑重排）。

- **参数**：
  - `diaryNames: string | string[]` — 单个或多个日记本目录名
  - `queryVector: Array<number> | Float32Array` — 已生成的查询向量
  - `k?: number` — 返回上限，默认 `10`（自动夹逼至 `1..1000`）
- **返回**：`Promise<Array<object>>`

#### `retrieveDiary(options)` — `async`
面向插件（如 `VCPTimeLine`）的原生结构化日记检索入口，默认优先运行 Rust 原生 **RiverMemo V5**（`executeNativeRiverQuery`），支持按策略显式报错或回退纯 KNN。

| 参数字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `diaryNames` | `string \| string[]` | 必填 | 目标日记本名称或联合检索列表 |
| `queryVector` | `Array \| Float32Array` | 必填 | 查询向量 |
| `k` | `number` | `10` | 返回候选切片上限（`1..1000`） |
| `engine` | `'rivermemo' \| 'knn'` | `'rivermemo'` | 明确指定检索引擎；传其他值抛 `RangeError` |
| `fallback` | `'none' \| 'knn'` | `'none'` | `'none'` 在原生引擎异常时直接上抛错误；`'knn'` 在异常或未就绪时降级至 `searchKnn`（正常空召回不触发回退） |
| `candidateK` | `number` | 原生默认 | RiverMemo 原生候选超集容量覆盖值 |
| `queryText` | `string` | `''` | 传给 RiverMemo 字面焦点与种差校准的查询原文 |
| `userText` / `aiText` | `string` | `''` | 兼容上下文文本字段（`queryText` 为空时回退取 `userText`） |
| `coreTags` | `Array` | `[]` | 显式核心 Tag 或带向量幽灵节点 |

**返回值契约**：

```typescript
interface RetrieveDiaryResponse {
  results: Array<object>;
  meta: {
    engine: 'rivermemo' | 'knn';
    riverMemoUsed: boolean;
    nativeJointQueryUsed?: boolean;
    artifactSig?: string | null;
    queryId?: string | null;
    omega?: number;
    regime?: string | null;
    matchedTags?: string[];
    fallbackReason?: string | null;
  };
}
```

---

### 4.5 聊天同构只读召回接口（供 `/v1/memory/search` 等宿主调用）

#### `resolveStarPoolDiaries(poolScope?)`
将元思考 V3 星池作用域字符串（支持 `|`、`,`、`、` 分隔；留空解析默认星池）解析为实际对应的日记本目录名数组，供调用方在触发任何 Embedding 或检索之前完成权限白名单校验。

- **参数**：`poolScope?: string`
- **返回**：`string[]`

#### `recallMemory(options)` — `async`
复用与在线聊天完全一致的原生召回管线（多轮 `0.7:0.3` 加权投影、Shotgun 历史主题段补充检索、显式幽灵锚、RiverMemo V5、服务端精排修饰符、`::Associate` 跨种子共现、以及共享同一份原生观测句柄的 `[[VCP元思考V3]]` 公式求解），输出脱敏后的结构化 JSON，**不触发 VCPInfo 广播，也不暴露服务器绝对路径、原始向量或内部资产签名**。

| 参数字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `query` | `string` | **必填** | 当前用户消息原文 |
| `diaries` | `string[]` | **必填** | 已通过权限校验的目标日记库列表 |
| `k` | `number` | `10` | 主召回条数 |
| `conversation` | `Array<{role, content}> \| null` | `null` | 多轮对话历史；提供时自动启用加权投影、历史分段召回与上下文已出现日记去重 |
| `coreTags` | `string[]` | `[]` | 显式强引力幽灵锚名称（最多取前 16 个） |
| `associate` | `boolean` | `false` | 是否开启跨种子联想共现（结果写入返回值的 `associated` 数组） |
| `rankModifiers` | `string` | `''` | 服务端排名策略修饰符（`''`、`'::Jev'` 或 `'::Rerank'`） |
| `metaThinking` | `{ pool?: string, group?: boolean } \| null` | `null` | 非空时同步复用本轮观测句柄求解 MetaThinking V3 动态公式 |

**返回值契约**：

```typescript
interface RecallMemoryResponse {
  direct: Array<{
    rank: number;
    diary: string;
    file: string;        // 仅文件名 basename
    text: string;
    score: number;
    scoreSource: 'retrieval' | 'rerank' | 'rrf';
    chunkId?: number | string;
  }>;
  associated?: Array<{
    rank: number;
    diary: string;
    file: string;
    text: string;
    score: number;
    scoreSource: 'retrieval' | 'rerank' | 'rrf';
    chunkId?: number | string;
    seedCount: number;
  }>;
  metaFormula?: string | null;
}
```

---

### 4.6 文本净化、向量数学与 `foldingStore` 动态访问器

| 方法 / Getter | 签名 | 说明 |
| :--- | :--- | :--- |
| `sanitize` | `(content: string, role: 'user' \| 'assistant') => string` | 移除系统通知块、`[@tag]` 锚点、HTML、Emoji 与 `<<<[TOOL_REQUEST]>>>` 工具块 |
| `cosineSimilarity` | `(vecA, vecB) => number` | 计算两向量余弦相似度 $\in [-1, 1]$，非法输入安全返回 `0` |
| `weightedAverage` | `(vectors: number[][], weights: number[]) => number[] \| null` | 按权重归一化计算加权平均向量 |
| `averageVector` | `(vectors: number[][]) => number[] \| null` | 计算多向量算术平均向量 |
| `foldingStore` (getter) | `Readonly<FoldingStoreView> \| null` | 动态返回冻结的折叠存储视图：`getEntry(hash)`、`upsertVector(hash, data)`、`upsertSummary(hash, summary, status)`、`markPending(hash)`、`getStats()`、`hashContent(sanitizedContent)` |

---

## 5. 时序边界注意事项

[`modules/messageProcessor.js`](../modules/messageProcessor.js) 中的 `resolveDynamicFoldProtocol()` 在所有 `messagePreprocessor`（含 `RAGDiaryPlugin`）运行**之前**执行变量展开，此时 `contextVectorManager.updateContext()` 尚未刷新本轮楼层向量，因此静态折叠协议直接调用 `RAGDiaryPlugin` 实例方法以对齐后续缓存键，而不经由 `ContextBridge.getAggregatedVector()`。所有在消息预处理之后或工具调用期运行的插件均可直接安全消费 `ContextBridge`。

---

## 6. 版本演进记录

| 版本 | 核心变更内容 |
| :--- | :--- |
| **1.4** | 新增 `resolveStarPoolDiaries(poolScope)` 与 `recallMemory(options)`，支撑 `/v1/memory/search` 只读 HTTP 召回与同轮 MetaThinking V3 观测句柄共享 |
| **1.3** | `retrieveDiary(options)` 切换为 Rust 原生 RiverMemo V5 主导契约（`engine: 'rivermemo' \| 'knn'`、`fallback: 'none' \| 'knn'`），返回 $\Omega$ 与工况诊断 |
| **1.2** | 新增 `getFuzzyEmbeddingFromCache(text, options)` 与动态 `foldingStore` getter，支撑 `ContextFoldingV2` 零额外 API 向量复用与热重载竞态免疫 |
| **1.1** | 新增 `searchDiary` 与初版结构化 `retrieveDiary` 接口，抽离为独立模块 `Plugin/RAGDiaryPlugin/ContextBridge.js` |
| **1.0** | 初始发布：会话衰减聚合向量、主题分段、EPA $L/S$ 指标、缓存向量化、文本净化与基础向量数学工具 |
