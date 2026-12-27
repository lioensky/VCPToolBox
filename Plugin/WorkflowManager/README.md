# WorkflowManager · 无头确定性工作流编排与历史账本淬炼插件

> VCPToolBox 原生 `direct` 元插件（底层驱动 `modules/workflowEngine.js`）：实现 **「Agent 编排与淬炼工作流 ⊥ 后端无 eval 确定性执行与持久化 ⊥ 前端 HumanToolBox V2 拓扑投影与 Pin-Data 断点重放」** 的正交闭环。

---

## 1. 核心架构与设计原则

1. **置换群封闭编排**：所有已启用的本地与分布式 VCP 插件（基于 `manifestContractCompiler` 同源契约）均可在工作流 DAG 中自由组合，甚至支持通过 `WorkflowManager#RunWorkflow` 进行有界深度套娃重入（$W_{\text{outer}} \circ W_{\text{inner}}$）。
2. **五算子无 `eval` 纯净内核**：仅用五个正交算子（`tool`、`transform`、`map`、`switch`、`llm`）覆盖工具调用、数据清洗、受控并发批处理、条件路由与宿主模型结构化推理；表达式路径严格阻断 `__proto__` / `constructor` / `prototype` 与 `vault://` 密文穿透。
3. **调度时序无关的业务确定性**：
   - **语法层与值层严格分界**：静态依赖扫描器仅在工作流语法层跳过节点 `label` / `description` 等元数据，进入 `args`、`input`、`outputs` 等业务值层后完整遍历任意键名（哪怕业务参数本身名为 `name`、`description` 或 `dependsOn`），确保编译期依赖图与运行期求值 100% 同构。
   - **按依赖就绪唤醒 + 全局叶调用并发信号量**：独立慢节点与 `fallbackStepId` 备用节点的自身上游依赖全部就绪后方可唤醒，两层或多层 `map` 共享全局叶调用并发预算，杜绝并发度或单步耗时波动改变业务输出。
4. **`settleStep()` 双轨降级账本结算**：主节点失败并由单级或多级 `fallbackStepId` 救场成功时，主节点自身失败 `tcrId` 保留于原始记录，同时在 `rescueChain` 与 `effectiveTcrId` 清晰记录救场链路（若终点为无 `tcrId` 的 `transform` / `llm` 算子，`effectiveTcrId` 保持 `null`，绝不误拾前序失败凭证）。
5. **`Pin-Data` (`tcr-*`) 断点秒级重放**：任意工具节点可直接钉住一条历史成功的 SQLite `tcr-*` 记录 ID，运行期 `0ms` 直接复用归一化结果（标记为 `cached`），仅增量重跑下游改动分支。

---

## 2. 指令速查（`WorkflowManager`）

| `command` | 核心用途 | 关键参数 |
| :--- | :--- | :--- |
| `ListWorkflows` | 列出 `Workflows/*.workflow.json` 所有在库工作流摘要 | 无 |
| `GetWorkflow` | 读取指定工作流的完整 JSON 定义 | `workflowId` |
| `SaveWorkflow` | 静态编译校验（环检测、引用完整性、`static` 插件门禁）并原子落盘 | `workflow`（完整定义对象） |
| `DeleteWorkflow` | 删除指定工作流定义文件 | `workflowId` |
| `ValidateWorkflow` | 只读执行静态拓扑分层与契约校验，不写盘 | `workflow` |
| `RunWorkflow` | 执行工作流并返回整单终态、`outputs`、节点账本与归档快照 ID (`wfr-*`) | `workflowId`, `inputs?`, `pinnedSteps?`, `callerMaid?`, `maxConcurrency?` |
| `ListRecentRecords` | 自查 SQLite 近期成功/失败的 `tcr-*` 工具调用轨迹（默认剔除 `WorkflowManager` 自身管理调用防自指污染） | `callerMaid?`, `allCallers?`, `toolNames?`, `limit?`, `includeWorkflowManager?` |
| `DistillFromRecords` | 从显式 `recordIds` 或 `recentFilter` 一键逆向提炼并可选落盘为可重放工作流（自动保留数组/布尔原生类型与扫描诊断 `scannedCount` / `partial`） | `workflowId`, `name`, `recordIds?`, `recentFilter?`, `save?` |

---

## 3. 工作流定义 Schema 与五大算子

工作流文件落盘于 `VCPToolBox/Workflows/<id>.workflow.json`，运行单快照原子落盘于 `VCPToolBox/VCPWorkflowRuns/<runId>.json`（均已纳入 `.gitignore`）。

### 3.1 顶层结构

```json
{
  "id": "demo_pipeline",
  "name": "示例多源分析流水线",
  "description": "输入关键词并发检索后汇流提炼",
  "inputs": {
    "type": "object",
    "properties": {
      "query": { "type": "string", "description": "检索主题" },
      "deep": { "type": "boolean", "default": false }
    },
    "required": ["query"]
  },
  "steps": [],
  "outputs": {
    "report": "$steps.summarize.text",
    "items": "$steps.clean_urls.data"
  }
}
```

### 3.2 五大算子契约

1. **`tool`（调用本地或分布式 VCP 插件）**
   - 字段：`plugin`（必填，不可为 `invocationCommands: []` 的 `static` 静态占位符插件）、`command?`（按插件同源 `routeKey` 自动注入）、`args`（支持 `$inputs.*` / `$steps.<id>.*` 插值；若整值引用单表达式则保留数组/对象/布尔原生类型）。
2. **`transform`（11 种确定性纯函数管道变换）**
   - 字段：`input`、`ops`（有序变换数组）：
     `pick`、`default`、`jsonParse`（含 `fallback` 自愈）、`jsonStringify`、`template`、`regex`、`filterArray`、`mapField`、`slice`、`unique`、`join`。
3. **`map`（受控并发批处理，子项为受限 `AtomicOperator`）**
   - 字段：`items`（数组表达式）、`concurrency?`、`itemErrorPolicy?`（`'stop'` | `'continue'`）、`iterator`（支持 `tool` / `transform` / `llm` 原子算子及可选逐项条件 `iterator.when`，在 `$item` / `$index` 作用域下求值；节点级 `retry` / `fallbackStepId` / `dependsOn` 统一声明在外层 `map` 节点上）。
4. **`switch`（结构化多路条件路由）**
   - 字段：`cases`（`[{ "when": { ... }, "value": ... }]`）与 `default`。
5. **`llm`（宿主原生模型回环推理）**
   - 字段：`systemPrompt?`、`prompt`（自动展开 `{{VCPWeatherInfoNow}}` 等宿主静态占位符）、`model?`、`temperature?`、`maxTokens?`、`parseJson?`（开启后自动剥离代码围栏并校验 JSON 输出）。

### 3.3 节点级通用控制字段

- `dependsOn?: string[]`：显式拓扑前置依赖（与 `$steps.<id>` 数据引用自动求并集）。
- `joinMode?: 'all' | 'any'`：上游汇流门槛（`'any'` 允许任一活跃分支成功即唤醒，全部分支被剪枝时顺延剪枝）。
- `when?: Predicate`：声明式条件守卫（支持 `eq` / `ne` / `gt` / `gte` / `lt` / `lte` / `in` / `contains` / `exists` / `not` / `all` / `any`），不满足时节点标为 `pruned`。
- `retry?: { maxRetries, delayMs, backoffFactor }`：支持取消信号立即中断等待的指数退避重试。
- `fallbackStepId?: string`：排他归属的备用救场节点 ID（常态标为 `standby`，仅在主节点重试耗尽失败且备用节点自身上游依赖全部就绪后激活，支持多级链式降级）。
- `onError?: 'stop' | 'continue'`：`'continue'` 允许单节点失败后携结构化错误对象继续推进非阻塞下游。
