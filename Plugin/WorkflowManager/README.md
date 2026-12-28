# WorkflowManager · 无头确定性工作流编排与历史账本淬炼插件

> VCPToolBox 原生 `hybridservice`（`communication.protocol: "direct"`）元插件，底层驱动 `modules/workflowEngine.js`：实现 **「Agent 编排与淬炼工作流 ⊥ 后端无 eval 确定性执行与持久化 ⊥ 前端 HumanToolBox V2 拓扑投影与 Pin-Data 断点重放」** 的正交闭环。

---

## 1. 核心架构与设计原则

1. **置换群封闭编排**：所有可执行本地插件（`synchronous` / `asynchronous` 的 `stdio` 工具、`hybridservice` 与 `ChromeControl` 的 `direct` 服务）及分布式 VCP 插件均可在工作流 DAG 中自由组合，支持通过 `WorkflowManager#RunWorkflow` 进行套娃重入（$W_{\text{outer}} \circ W_{\text{inner}}$）；编译期自动拦截 `pluginType: "static"` 的静态占位符插件并引导在 `llm` 提示词中通过 `{{占位符}}` 消费。
2. **五算子无 `eval` 纯净内核**：仅用五个正交算子（`tool`、`transform`、`map`、`switch`、`llm`）覆盖工具调用、纯函数管道变换、受控并发批处理、多路条件分支与宿主模型结构化推理；表达式路径严格阻断 `__proto__` / `constructor` / `prototype` 与 `vault://` 密文穿透。
3. **调度时序无关的业务确定性**：
   - **语法层与值层严格分界**：静态依赖扫描器按工作流语法槽位进入 `args`、`input`、`outputs`、`prompt` 等业务值层后完整递归遍历任意键名（哪怕业务参数本身名为 `name`、`description` 或 `dependsOn`），确保编译期依赖图与运行期求值 100% 同构。
   - **按依赖就绪唤醒 + 全局叶调用并发信号量**：独立慢节点与 `fallbackStepId` 备用节点的自身上游依赖全部就绪后方可唤醒；多层并发节点与 `map` 批处理共享 `config.maxConcurrency`（默认 `8`）全局叶调用并发限制器，杜绝并发度或单步耗时波动改变业务输出。
4. **`settleStep()` 单一结算原语与双轨降级血缘**：节点每一次状态跃迁统一经 `settleStep()` 同步写入内存快照与 `step.state` SSE 事件；主节点失败并由单级或多级 `fallbackStepId`（最多 `MAX_FALLBACK_DEPTH = 3` 跳）救场成功时，主节点保留自身失败 `tcrId` 与 `originalError`，同时通过 `rescuedBy`、`rescueChain` 与 `effectiveTcrId` 记录救场血缘（若终点为无 `tcrId` 的 `transform` / `llm` 算子，`effectiveTcrId` 保持 `null`）。
5. **`Pin-Data` (`tcr-*`) 断点秒级重放**：任意节点可通过 `pinnedSteps: { [stepId]: "tcr-..." }` 钉住一条历史成功的 SQLite 调用记录（或内联 `ok: true` 归一化信封），运行期 `0ms` 直接复用（状态标为 `cached`，自动拒绝失败、运行中或空回执记录），仅增量重跑下游分支。

---

## 2. 指令速查（`WorkflowManager`）

| `command` | 核心用途 | 参数契约（与 `index.js` / `plugin-manifest.json` 同源） |
| :--- | :--- | :--- |
| `ListWorkflows` | 列出 `Workflows/*.workflow.json` 全部工作流摘要及可选近期运行记录 | `includeRuns?: boolean = false`, `limit?: integer = 15`（`1..100`） |
| `GetWorkflow` | 读取指定工作流的完整 JSON 定义、Kahn 分层 `layers` 与依赖边表 | `workflowId: string`, `includeRuns?: boolean = true`（默认附带最近 10 条运行摘要） |
| `ValidateWorkflow` | 只读执行编译级静态门禁校验（无环、算子契约、引用存在性与插件必填参），不写盘 | `definition: object \| string`, `verifyPlugins?: boolean = true` |
| `SaveWorkflow` | 静态门禁校验通过后以临时文件原子落盘至 `Workflows/<id>.workflow.json` | `definition: object \| string`, `verifyPlugins?: boolean = true` |
| `DeleteWorkflow` | 按 ID 删除磁盘上的工作流定义文件 | `workflowId: string` |
| `RunWorkflow` | 执行工作流并返回 `runId`、`workflowStatus`、`steps` 账本与最终 `outputs` | `workflowId: string`, `inputs?: object \| string`, `pinnedSteps?: object \| string`, `maid?: string` |
| `ListRecentRecords` | 自查 SQLite 近期成功的 `tcr-*` 工具调用轨迹（默认排除 `WorkflowManager` 与 `ToolCallRecordQuery` 元调用） | `caller?: string`（省略时按 `caller \|\| callerMaid \|\| maid` 回退取调用者署名；均未传或 `allCallers=true` 时检索全局）, `allCallers?: boolean = false`, `limit?: integer = 10`（`1..50`）, `toolNames?: string[] \| string`, `includeMetaTools?: boolean = false` |
| `DistillFromRecords` | 从显式 `recordIds` 或 `recentFilter` 逆向还原原生类型、提升首步入参至 `inputsSchema` 并缝合 `$steps` 引用（返回含 `scannedCount` / `partial` 扫描诊断） | `workflowId: string`, `name: string`, `recordIds?: string[] \| string`, `recentFilter?: { limit?: 1..25, callerMaid?, toolNames?, allCallers?, includeMetaTools? }`, `description?: string`, `save?: boolean = false` |

---

## 3. 工作流定义 Schema 与五大算子

工作流定义落盘于 `VCPToolBox/Workflows/<id>.workflow.json`，运行单快照按月份子目录原子归档于 `VCPToolBox/VCPWorkflowRuns/<YYYY-MM>/<runId>.json`（均已纳入 `.gitignore`）。

### 3.1 顶层结构（`WorkflowDefinition`）

> 规范结构中 `steps` 为 `{ [stepId]: StepSpec }` 键值映射对象（`WorkflowManager` 的 `SaveWorkflow` / `ValidateWorkflow` 亦兼容传入 `[{ id, ... }]` 数组并确定性归一化为键值映射）。当省略顶层 `outputs` 时，引擎自动收集所有未被其他主节点依赖且未被剪枝的终端主节点输出（结构为 `{ [terminalStepId]: step.data ?? step.text }`）。

```json
{
  "id": "demo_pipeline",
  "name": "示例多源分析流水线",
  "description": "输入关键词检索并过滤提炼",
  "config": {
    "timeoutMs": 600000,
    "maxConcurrency": 8
  },
  "inputsSchema": {
    "type": "object",
    "required": ["query"],
    "properties": {
      "query": { "type": "string", "description": "检索主题" },
      "deep": { "type": "boolean", "default": false }
    }
  },
  "steps": {
    "search_web": {
      "label": "公网检索",
      "op": "tool",
      "tool": "TavilySearch",
      "args": { "query": "$inputs.query" }
    },
    "extract_urls": {
      "label": "提取并去重链接",
      "op": "transform",
      "input": "$steps.search_web.text",
      "pipeline": [
        { "kind": "regex", "pattern": "https?://[^\\s)\"'>]+", "mode": "matchAll" },
        { "kind": "unique" },
        { "kind": "slice", "start": 0, "end": 3 }
      ]
    },
    "route_mode": {
      "op": "switch",
      "value": "$inputs.deep",
      "cases": [
        { "match": { "==": true }, "branch": "deep_mode", "output": "deep" }
      ],
      "defaultBranch": "fast_mode"
    },
    "batch_fetch": {
      "op": "map",
      "when": { "left": "$steps.route_mode.data.branch", "op": "==", "right": "deep_mode" },
      "items": "$steps.extract_urls.data",
      "concurrency": 2,
      "maxItems": 10,
      "itemErrorPolicy": "continue",
      "iterator": {
        "op": "tool",
        "tool": "UrlFetch",
        "args": { "url": "$item" }
      }
    },
    "summarize": {
      "op": "llm",
      "model": "auto",
      "temperature": 0.3,
      "prompt": "主题：{{$inputs.query}}\n检索摘要：{{$steps.search_web.text}}"
    }
  },
  "outputs": {
    "report": "$steps.summarize.text",
    "urls": "$steps.extract_urls.data"
  }
}
```

### 3.2 表达式与引用上下文

- **整值引用（保留原生类型）**：`"$inputs.deep"`、`"$steps.extract_urls.data"`、`"$item"`、`"$index"`、`"$value"`（或单重包裹 `"{{$steps.extract_urls.data}}"`）直接返回布尔、数值、数组或对象原值。
- **字符串模板插值**：`"主题：{{$inputs.query}}，共 {{$steps.extract_urls.data[0]}}"` 将插值片段拼接为字符串（对象值自动 `JSON.stringify`）。
- **步骤结果字段**：每个步骤结算后在 `$steps.<stepId>` 下暴露归一化信封 `{ ok, status, text, data, media, meta }`。

### 3.3 五大算子契约

1. **`tool`（调用本地或分布式 VCP 插件）**
   - 字段：`tool: string`（必填，目标插件名）、`command?: string`（按插件 Manifest 同源 `routeKey` 自动注入）、`args?: object`。
2. **`transform`（11 种确定性纯函数管道变换）**
   - 字段：`input?: any`（省略时默认取顶层 `$inputs`）、`pipeline: Array<Stage>`（单步变换亦支持直接在节点上简写 `kind` 或 `transformOp`；每级阶段内部可通过 `$value` 引用当前流水线值）：
     - `pick`：`{ kind: "pick", path: "a.b[0]" }`
     - `default`：`{ kind: "default", value: ... }`（当输入为 `undefined` / `null` / `""` 时回退）
     - `jsonParse`：`{ kind: "jsonParse", fallback?: ... }`
     - `jsonStringify`：`{ kind: "jsonStringify", pretty?: boolean }`
     - `template`：`{ kind: "template", template: "...{{$value}}..." }`
     - `regex`：`{ kind: "regex", pattern: "...", flags?: "g", mode?: "matchAll" | "match" | "test" | "replace" | "split", group?: integer, replacement?: "..." }`（`matchAll` 未显式指定 `group` 且正则含捕获组时默认提取第 1 捕获组 `m[1]`，否则提取完整匹配 `m[0]`）
     - `filterArray`：`{ kind: "filterArray", field?: "sub.path", op?: PredicateOp, value?: ... }`（默认 `op: "truthy"`）
     - `mapField`：`{ kind: "mapField", path: "sub.path" }`
     - `slice`：`{ kind: "slice", start?: integer, end?: integer }`
     - `unique`：`{ kind: "unique" }`
     - `join`：`{ kind: "join", separator?: "\n" }`
3. **`map`（受控并发批处理，`iterator` 为受限 `AtomicOperator`）**
   - 字段：`items`（数组表达式）、`maxItems?: integer`（`1..200`，默认 `50`）、`concurrency?: integer`（`1..16`，默认 `3`，同时受全局 `config.maxConcurrency` 约束）、`itemErrorPolicy?: "stop" | "continue"`（默认 `"stop"`）、`iterator`（`op` 仅限 `"tool" | "transform" | "llm"`，在 `$item` / `$index` 作用域下求值）。
   - **静态契约边界**：`iterator` 严禁声明 `when`、`joinMode`、`dependsOn`、`retry`、`fallbackStepId`、`onError`、`itemErrorPolicy` 七个调度级字段；逐项过滤请前置使用 `transform`（`filterArray`），重试/降级与单项容错策略统一声明在外层 `map` 节点上。执行完成后在 `meta.mapStats` 中输出 `totalInput`、`processed`、`maxItems`、`truncated`、`truncatedCount`、`succeededCount`、`failedCount` 与逐项 `items` 诊断。
4. **`switch`（结构化多路条件分支）**
   - 字段：`value`（待匹配主值）、`cases: Array<{ match, branch?, output? }>`（`branch` 兼容别名 `target`，默认 `"case_<i>"`）、`defaultBranch?: string`（兼容别名 `defaultTarget`，默认 `"default"`）。
   - `match` 既支持针对 `value` 的简写对象（如 `{ "contains": "foo" }`、`{ "==": "bar" }`），也支持完整条件规格（`{ left?, op, right }` 或 `all` / `any` / `not`）。
   - 输出：`text` 为命中的分支名字符串，`data` 为 `{ matched: boolean, branch: string, value: any }`（命中分支未声明 `output` 时 `value` 默认透传主值）。
5. **`llm`（宿主原生模型回环推理）**
   - 字段：`prompt: string`（必填；在 `server.js` 宿主回环客户端下自动为 `systemPrompt` 前置 `[[VCPToolUse=Forbidden]]` 以阻断嵌套工具循环，同时完整复用本地 `/v1/chat/completions` 展开 `{{VCPWeatherInfoNow}}` 等静态/动态占位符、`SemanticModelRouter` 自动路由与 `ModelRedirect` 模型别名）、`systemPrompt?: string`、`model?: string`（默认 `"auto"`）、`temperature?: number`（默认 `0.3`）、`parseJson?: boolean`（为 `true` 时自动剥离 ```` ```json ```` 代码围栏并解析 JSON 写入 `data`）。

### 3.4 节点级通用控制与条件谓词集

- `dependsOn?: string[]`：显式前置步骤 ID 列表（与表达式扫描出的 `$steps.<id>` 数据依赖自动求并集）。
- `joinMode?: "all" | "any"`：上游剪枝传播门槛（默认 `"all"` 任一上游被剪枝则顺延剪枝；`"any"` 仅在全部上游均被剪枝时才剪枝）。
- `when?: ConditionSpec`：节点执行守卫（不满足时标为 `pruned`），支持布尔值、单字符串表达式（按真值判定）、逻辑组合 `{ all: [...] }` / `{ any: [...] }` / `{ not: ... }`，以及 `{ left, op?, right }`（默认 `op: "=="`）。**全部 18 种合法谓词操作符（`VALID_PREDICATE_OPS`）**：
  `==`、`eq`、`!=`、`neq`、`>`、`>=`、`<`、`<=`、`contains`、`notContains`、`startsWith`、`endsWith`、`matchesRegex`、`in`、`isEmpty`、`isNotEmpty`、`truthy`、`falsy`。
- `retry?: { maxRetries?: 0..8, backoffMs?: integer = 500, multiplier?: number = 2, maxBackoffMs?: integer = 15000 }`：支持取消信号即时唤醒中断的指数退避重试。
- `fallbackStepId?: string`：排他归属的备用救场步骤 ID（常态标为 `standby`；不可被多个主节点共享，亦不可被其他步骤或 `outputs` 直接以 `$steps.<fallbackId>` 引用，链式深度上限 `3` 跳）。
- `onError?: "stop" | "continue"`：`"continue"` 允许单节点失败（且备用救场亦未成功）后携 `ok: false` 错误信封继续推进下游。
