# Inf 同源四态工具契约与正向风尚指南

**版本：** 1.0.0  
**最后更新：** 2026-12-25  
**适用版本：** VCPToolBox 6.5+ / VCPChat 同步版本

---

## 目录

1. [设计背景与第一性原理](#1-设计背景与第一性原理)
2. [同源四态投影模型（M0 / M1 / M2 / M3）](#2-同源四态投影模型m0--m1--m2--m3)
3. [Manifest 契约 Schema 完整规范（确定性归代码）](#3-manifest-契约-schema-完整规范确定性归代码)
4. [正向纯白提示词风尚（高维心法归风尚）](#4-正向纯白提示词风尚高维心法归风尚)
5. [角色系统提示词「黄金混搭」与渐进暴露范式](#5-角色系统提示词黄金混搭与渐进暴露范式)
6. [三阶插件契约实战样张与开发者自检清单](#6-三阶插件契约实战样张与开发者自检清单)

---

## 1. 设计背景与第一性原理

随着 VCP 插件生态扩展至上百个本地与分布式工具，传统的纯自然语言工具说明书（`{{VCPAllTools}}` / `{{VCP<PluginName>}}`）在工程演进中面临三重张力：

1. **常驻上下文膨胀**：全量加载上百个插件的散文描述与 `<<<[TOOL_REQUEST]>>>` 示例块动辄消耗数十万字符，挤占有效推理窗口并抬高首字延迟。
2. **多端重复维护与口径漂移**：同一插件的参数与路由规则往往同时散落在 `invocationCommands[].description` 自然语言、`example` 示例块、早期前端工具箱正则抠参逻辑、外部桥接 Schema 以及人工手写的 `TVStxt/*.txt` 工具手册中，任一处更新遗漏都会产生契约脑裂。
3. **负向禁令堆砌干扰注意力**：早期说明书习惯用大量「严禁 / 禁止 / 切勿 / 不得」围堵模型错误，既拉长 Token 长度，又在模型自回归注意力中反复激活错误路径词元。

**Inf 同源四态工具契约**（*Infimum* 信息下确界 · *Information* 高信噪结构化契约 · *infinite-vector* 渐进暴露流形）从第一性原理出发确立两条核心铁律：

- **唯一真值源（SSOT）**：确立各插件目录下的 `plugin-manifest.json` 为唯一权威真值源，通过零 I/O 纯函数编译器 `modules/manifestContractCompiler.js` 一次性确定性投影出目录态、紧凑签名态、按需查询态与跨端结构化表单态。
- **确定性归代码 ⊥ 高维心法归风尚**：凡参数名、类型、必填性、默认值、枚举集合与路由键（`command` / `action` / 直调 / 编号批处理），一律交由结构化 `invocation + parameters` 承载并编译为统一的 TypeScript 函数签名；凡跨命令状态流转、内嵌 DSL 子协议与前置不变量，一律以澄澈的正向陈述安放于 `infDescription` 与 `shortDescription` 中。

---

## 2. 同源四态投影模型（M0 / M1 / M2 / M3）

```mermaid
flowchart LR
    SSOT["plugin-manifest.json (唯一真值源 SSOT)"] --> Compiler["manifestContractCompiler.js (零 I/O 纯函数编译器)"]
    Compiler --> M0["M0 全域速查路标: {{InfCatalog}} / ToolQuery(mode='list')"]
    Compiler --> M1["M1 紧凑 TS 签名: {{InfPlugin}} / {{InfAllTools}} / ToolQuery(mode='inf')"]
    Compiler --> M2["M2 渐进展开与子代理注入: ToolQuery 批量查询 / AgentAssistant.inject_tools"]
    Compiler --> M3["M3 结构化同源消费: VCPToolBridge / SnowBridge / HumanToolBox V2 / WorkflowEngine"]
```

### 2.1 四态职责与占位符对照表

| 投影态 | 占位符 / 调用入口 | 典型体积压缩比 | 承载内容与适用场景 |
| :--- | :--- | :--- | :--- |
| **M0 全域路标** | `{{InfCatalog}}`<br>`ToolQuery(mode:"list", keyword?, origin?)` | **~25× – 30×** | 单插件一行：正式名称、中文显示名、核心定位与可用子命令列表（或 `[直调]` 标记）。适合常驻角色提示词，赋予模型零幻觉的全局工具感知。 |
| **M1 紧凑契约** | `{{Inf<PluginName>}}`<br>`{{InfAllTools}}`<br>`ToolQuery(mode:"inf", targetTool\|targetTools)` | **~3.5× – 6×** | TypeScript 风格函数签名（必填参数在前、可选参数在后，内联类型、枚举与默认值）+ 一句话功能摘要 + 可选 `> 核心契约`（`infDescription`）。适合高频主力工具常驻或运行期按需拉取。 |
| **M2 渐进自举** | `ToolQuery(targetTools:[...], mode:"inf", ink:"mark_history")`<br>`AgentAssistant(inject_tools:["InfPluginA"])` | **按需 O(1) 展开** | 模型在 M0 路标中定位到低频工具后，单轮批量拉取多个工具的 M1 紧凑签名（附加 `ink:"mark_history"` 可跨轮留存）；主代理向子代理派工时可直接注入紧凑版 `Inf<PluginName>`。 |
| **M3 多端 Schema** | `VCPToolBridge` / `SnowBridge`<br>`GET /v1/human/catalog` ➔ `HumanToolBox V2` & `WorkflowEngine` | **零正则猜测** | 外部 Function Calling 桥接器、人类工具箱 V2 原生类型表单与无头工作流引擎（`WorkflowEngine` / `WorkflowManager`）直接读取同一份 `invocation + parameters` JSON Schema，彻底消除正则抠参失真与动态 `routeKey` 拼参错位。 |

> **向后兼容与物理分轨保证**：`PluginManager` 内部同时维护 `individualPluginDescriptions`（服务原有的 `{{VCP<PluginName>}}` 与 `{{VCPAllTools}}`）和 `individualInfDescriptions`（服务新增的 `{{Inf<PluginName>}}`、`{{InfAllTools}}` 与 `{{InfCatalog}}`）两张物理隔离映射表。既有角色模板无需任何改动即可原样运行，支持按角色或按单个工具平滑演进。

### 2.2 核心源码证据定位

```text
📁 modules/manifestContractCompiler.js:1-886
📍 resolveRouteContract() / normalizeCommandParameters() / compileInfCommand() / compileInfPlugin() / compileInfCatalog()
💡 零 I/O 纯函数编译器：归一化五种参数方言与四类路由契约，按「必填在前、可选在后」稳定输出 TS 函数签名与 M0 目录

📁 Plugin.js:177-179, 1175-1243, 2680-2698, 2983-2987
📍 buildVCPDescription() / getIndividualInfDescriptions() / getInfCatalogText() / _refreshPluginManifestMetadata()
💡 插件加载、分布式注册与热重载时同步构建 VCP 传统描述表与 Inf 对偶契约表

📁 modules/nodeToolScope.js:32-36
📍 createNodeScopedPluginManager()
💡 多分布式节点并发作用域下对 individualInfDescriptions 与 infCatalogText 提供自有属性隔离，防止原型链串台

📁 modules/messageProcessor.js:1452-1505
📍 {{Inf<PluginName>}} / {{InfAllTools}} / {{InfCatalog}} 展开与 expandedVcpTools 去重管线
💡 支持单工具精确展开、全域目录单次展开防重，并与 {{VCP*}} 占位符共享去重账本

📁 Plugin/ToolQuery/index.js:54-139
📍 processToolCall({ targetTool, targetTools, mode, keyword, origin })
💡 支持 full / inf / list 三态投影、JEV 别名解析、数组或逗号分隔批量查询（保序去重，单批上限 25 项）

📁 Plugin/AgentAssistant/AgentAssistant.js:520-538
📍 buildInjectedToolsPrompt()
💡 子代理工具注入支持传入 "Inf<PluginName>" 前缀，按需向子代理投递紧凑版契约
```

---

## 3. Manifest 契约 Schema 完整规范（确定性归代码）

### 3.1 顶层扩展字段

在既有 `plugin-manifest.json` 顶层结构基础上，新增以下可选契约字段：

| 字段 | 类型 | 必需 | 说明 |
| :--- | :--- | :--- | :--- |
| `shortDescription` | string | 可选 | 插件一句话高信噪定位（优先用于 `{{InfCatalog}}` M0 目录行；省略时由编译器从 `description` 首句安全提炼，自动保护 `Node.js`、`v1.4.0` 等英文技术句点不被误切）。 |
| `infDescription` | string | 推荐（复杂插件） | 插件级跨命令协作协议、内嵌 DSL 语法心法或关键前置不变量。编译 M1 `{{Inf<PluginName>}}` 时以 `>` 引用块附于函数签名列表下方。轻量自明插件可省略。 |
| `invocation` | object | 可选 | 插件级默认路由契约，可被 `capabilities.invocationCommands[]` 中的命令级 `invocation` 覆盖。 |

### 3.2 命令级 `invocation` 四类路由契约

`capabilities.invocationCommands[]` 中的每一条指令通过 `invocation` 显式声明运行时真实分派方式，使编译器、工作流引擎与外部工具桥无需猜测参数组装逻辑：

#### 类型 A：标准 `command` 子命令路由（默认）
插件入口通过 `args.command` 分发子命令：
```json
"invocation": {
  "routeKey": "command",
  "command": "ReadFile",
  "injectCommand": true
}
```
- **M1 编译形态**：`- ReadFile(filePath:string, encoding?:string='utf8', offset?:integer, limit?:integer) — 读取文件内容`
- 当 `commandIdentifier`（用于 JEV 锚点或历史工作流节点引用）与真实发送的 `command` 值不同时（例如 `commandIdentifier: "GPTGenerateImage"` 而运行时接收 `command: "generate"`），编译器严格以 `invocation.command` 作为函数签名头，确保模型按签名发出的请求 100% 命中插件 `switch` 分支。

#### 类型 B：非标路由键（`action` / `mode` / `op` / `type`）
部分插件通过 `args.action` 等非 `command` 字段路由（如 `YoutubeFetch`、`NeteaseMusic`、`SynBiliVision`、`MCPO`）：
```json
"invocation": {
  "routeKey": "action",
  "command": "history",
  "injectCommand": true
}
```
- **M1 编译形态**：`- [action='history'] history(limit?:integer=20, days?:integer=7) — 查询近期观看历史`
- 签名头部显式标注 `[action='history']`，直观提示模型传入 `action:「始」history「末」` 而非 `command`，前端 `HumanToolBox V2` 与后端 `WorkflowEngine` 亦同步按 `routeKey` 动态拼装请求。

#### 类型 C：无子命令直调（`injectCommand: false`）
单功能插件直接读取顶层业务字段（如 `SciCalculator`、`VSearch`、`KeenableSearch`、`ServerPowerShellExecutor`）：
```json
"invocation": {
  "injectCommand": false
}
```
- **M0 目录形态**：`- SciCalculator (科学计算器): 执行数学表达式计算。 [直调]`
- **M1 编译形态**：`- SciCalculator(expression:string) — 计算数学表达式，支持常用数学函数、统计量和积分。`
- **Shell 类业务参数保护**：对于 `ServerPowerShellExecutor`、`OldPowerShellExecutor`、`LinuxShellExecutor` 这类「直调且业务参数本身就叫 `command`（待执行 Shell 命令文本）」的执行器，编译器内置 `SHELL_COMMAND_PARAM_PLUGINS` 保护集，完整保留 `command:string` 必填业务参数，绝不将其误判为子命令路由键剥离。

#### 类型 D：递增编号串行批处理与纯教学引导卡
支持 `command1..N` / `powershell1..N` / `url1..N` 批量编排的插件，可附加 `numberedBatch` 声明；仅用于 `full` 模式说明批量语法而不对应独立 `switch` 分支的卡片，可标记 `tutorialOnly: true`（在 Inf 签名列表中自动折叠为紧凑批处理提示，避免模型误传死命令名）：
```json
"invocation": {
  "routeKey": "command",
  "command": "fetch_video",
  "injectCommand": true,
  "numberedBatch": "command1..N / url1..N"
}
```

### 3.3 命令级 `parameters` JSON Schema 规范

推荐统一采用标准 **JSON Schema (`type: "object"`)** 描述每条命令的业务入参（系统信封字段 `tool_name`、`maid`、`archery`、`ink`、`river`、`vref` 由宿主协议统一接管，无需在各命令中重复声明；若插件如 `SnowBridge` 需要向第三方桥显式暴露 `maid`，在 `properties` 中显式声明即可自动获保留）：

```json
"parameters": {
  "type": "object",
  "required": ["keyword"],
  "properties": {
    "keyword": {
      "type": "string",
      "description": "搜索关键词"
    },
    "search_type": {
      "type": "string",
      "enum": ["video", "bili_user"],
      "default": "video",
      "description": "搜索目标类别：video 视频，bili_user UP 主"
    },
    "page": {
      "type": "integer",
      "default": 1,
      "description": "分页页码（从 1 开始）"
    },
    "options": {
      "type": "object",
      "description": "高级检索选项",
      "properties": {
        "caseSensitive": { "type": "boolean" },
        "fileType": { "type": "string" }
      }
    }
  }
}
```

**编译器确定性投影特性：**
1. **必填优先稳定排序**：无论 JSON 文件中 `properties` 键书写顺序如何，编译生成的 TS 函数签名一律将 `required` 必填参数排在前面、可选参数（`?:`）排在后面，保持同组内原始相对顺序不变。
2. **高密度类型还原**：
   - 字符串/数值枚举（`<= 32` 项）直接内联为联合字面量类型，如 `'video'|'bili_user'='video'`；
   - 数组带 `items` 自动投影为泛型，如 `Array<string>` 或 `Array<string|number>`；
   - 嵌套对象带子 `properties` 自动投影为内联结构提示，如 `options?:{caseSensitive?, fileType?}`。
3. **五种历史方言兼容**：编译器与前端 `ToolManager` 同时兼容 `json_schema_object`、`parameter_array`（`[{name, type, required, description}]`）、`args_object_array`、`args_string_array` 与 `flat_param_map` 五种历史声明，新开发与重构插件统一推荐标准 JSON Schema。

---

## 4. 正向纯白提示词风尚（高维心法归风尚）

当参数类型、枚举和路由全部由 JSON Schema 确定性接管后，`shortDescription`、`infDescription` 与 `description` 得以从繁琐的格式套话中彻底解放，专注于传达代码签名无法自明的**高维领域心法**。撰写时推荐践行以下三条风尚准则：

### 4.1 准则一：结构与示例各归其位，正文不留协议外壳

- **旧习惯**：在 `description` 里手抄一遍参数列表，末尾再粘一段 `<<<[TOOL_REQUEST]>>>...<<<[END_TOOL_REQUEST]>>>` 代码块。
- **Inf 风尚**：
  - 完整调用示例统一放入 `example` 字段（供 `{{VCP<Plugin>}}` 传统视图、`ToolQuery(mode:"full")` 与前端示例面板按需消费）；
  - 参数清单统一放入 `parameters` JSON Schema（每个属性附带精准简练的中文 `description`）；
  - `shortDescription` 凝练为一句话纯功能陈述；`description` 保留 `full` 模式所需的深度背景与返回结构说明，正文内零 `<<<[TOOL_REQUEST]>>>` 残留。

### 4.2 准则二：正向澄澈立论（零禁令式风尚 / 注意力最小作用量）

大语言模型的注意力机制对「直接指明目标状态与条件映射」的正向陈述具有最短推理路径；反之，「严禁在 A 情况下传 B，切勿忘记先调 C，绝对不要把 D 写成 E」会在上下文表征中持续激活错误参数组合。

在撰写 `shortDescription` 与 `infDescription` 时，推荐在合理范围内采用**零禁令式（Zero-Prohibition）正向表达**——把每一条「防坑禁令」转化为**「前置条件 ➔ 确定性有效路径」**：

| 场景 | ❌ 传统负向围堵式写法 | ✅ Inf 正向纯白风尚写法 |
| :--- | :--- | :--- |
| **非标路由键** | `警告：本插件绝对不要传 command 参数！切勿写错成 command，必须使用 action 字段！` | `路由契约: 本插件以 action 字段分发查询维度（all \| history \| favorites），直接传入对应 action 与业务参数。` |
| **跨轮并发时序** | `严禁在同一轮消息里同时调用 WriteFile 和 broadcast_draft_file！禁止并发读写导致 ENOENT！` | `两步流契约: 前一轮先调用文件写入工具落盘 draft_morning_brief.txt 并等待回执，下一轮再单独调用 broadcast_draft_file() 广播。` |
| **高清采样策略** | `不要盲目开启 hd_snapshot=true 浪费上下文！没看清小字前禁止全片截图！` | `采样契约: 常规浏览使用默认分镜预览；精读画面代码或 PPT 小字时指定精确秒数并设 hd_snapshot=true。` |
| **状态机前置发现** | `未知远端工具名时严禁瞎猜参数直接调 call_tool！不得跳过 schema 检查！` | `渐进发现契约: 操作远端编辑器时按 list_domains ➔ discover_tools(domain) ➔ get_tool_schema(tool) ➔ call_tool(tool, arguments?) 顺序调用。` |

### 4.3 准则三：反应式占位符安全边界

VCP 的 `messageProcessor` 会扫描系统提示词中的 `{{Var*}}`、`{{Tar*}}`、`{{Sar*}}`、`{{VCP*}}`、`{{Inf*}}`、`{{Port}}`、`{{Date}}` 等双花括号反应式占位符并执行递归替换：

- **引用系统变量名时**：在 `description`、`shortDescription` 或 `infDescription` 中讲解 VCP 占位符机制（如 `PlaceholderExplorerCommand`）时，直接以反引号书写裸变量名（例如 `` `VarToolList` ``、`` `InfCatalog` ``），避免包裹双花括号引发运行期自指展开。
- **插件自有模板语法保留**：插件内部消费的非系统级局部占位符（例如 `MediaRenderer` 的 `{{SOURCE_IMAGE}}` 或页面模板 `{{question}}`）可正常书写；`manifestContractCompiler.js` 内置 `sanitizeReactivePlaceholders()` 精确白名单脱敏守卫，仅对宿主反应式前缀脱敏，完整保留插件自有模板语法。

---

## 5. 角色系统提示词「黄金混搭」与渐进暴露范式

在实际角色卡（Agent Prompt）或 `TVStxt` 模块化提示词工程中，无需在「全量塞入上百个工具（费 Token）」与「完全不给工具（丢能力）」之间二选一，推荐采用 **M1 常驻本能核 + M0 全域路标 + M2 按需拉取** 的三层黄金混搭架构：

```markdown
## 核心本能工具（M1 常驻紧凑签名，零轮次等待直调）
{{InfToolQuery}}
{{InfLightMemo}}
{{InfDailyNote}}
{{InfAnySearch}}
{{InfBilibiliFetch}}
{{InfServerPowerShellExecutor}}

## 全城可用工具路标（M0 单行目录，~15K 字符覆盖上百工具）
{{InfCatalog}}

> 调用指引：核心本能工具可直接按上方函数签名调用；当任务涉及目录中的其他专业工具时，先调用 `ToolQuery(mode:"inf", targetTools:["工具A", "工具B"], ink:"mark_history")` 一次性获取精确参数签名，随后即可直接调用目标工具（若需查阅原始完整示例块，传 `mode:"full"`）。
```

**工程收益：**
1. **常驻体积骤降 20× ~ 30×**：上百个启用插件的常驻工具区从近 45 万~48 万字符降至 ~2 万字符以内。
2. **最大化上游 KV Cache 命中率**：`{{InfCatalog}}` 与核心 `{{Inf<Plugin>}}` 均为纯确定性静态编译文本，多轮对话前缀 100% 稳定不变；按需通过 `ToolQuery` 拉取的低频契约作为对话历史消息追加在尾部，绝不破坏 System Prompt 缓存前缀。
3. **跨节点动态感知**：当分布式客户端（如 `VCPChat` 内置 `VCPDistributedServer` 节点）上线或离线时，`PluginManager` 自动增量刷新 `{{InfCatalog}}` 与 `ToolQuery` 注册表，本地与云端工具无缝同构呈现。

---

## 6. 三阶插件契约实战样张与开发者自检清单

### 6.1 Tier-1 轻量直调型样张（`SciCalculator`）

无需子命令、一句话即自明的插件，省略 `infDescription` 或仅保留极简公式提示：

```json
{
  "name": "SciCalculator",
  "displayName": "科学计算器",
  "pluginType": "synchronous",
  "capabilities": {
    "invocationCommands": [
      {
        "commandIdentifier": "SciCalculatorRequest",
        "invocation": { "injectCommand": false },
        "shortDescription": "执行代数与三角函数运算、统计假设检验、误差传递及符号定积分/不定积分计算",
        "description": "支持基础算术、三角与双曲函数、统计量（mean/variance/stdev/t_test）及符号微积分 integral('expr', lower?, upper?)。",
        "example": "<<<[TOOL_REQUEST]>>>\ntool_name:「始」SciCalculator「末」,\nexpression:「始」integral('exp(-x**2)', '-inf', 'inf')「末」\n<<<[END_TOOL_REQUEST]>>>",
        "parameters": {
          "type": "object",
          "required": ["expression"],
          "properties": {
            "expression": {
              "type": "string",
              "description": "待计算的数学、统计或符号微积分表达式"
            }
          }
        }
      }
    ]
  },
  "infDescription": "核心契约: 支持三角/双曲函数、统计检验 (`mean, variance, stdev, t_test, linear_regression`)、误差传递 `error_propagation(\"expr\", vars)` 与符号微积分 `integral(\"expr\", lower?, upper?)`（代数表达式参数以引号包裹为字符串）。"
}
```

**编译产出的 `{{InfSciCalculator}}`：**
```markdown
### SciCalculator (科学计算器)
- SciCalculator(expression:string) — 执行代数与三角函数运算、统计假设检验、误差传递及符号定积分/不定积分计算
> 核心契约: 支持三角/双曲函数、统计检验 (`mean, variance, stdev, t_test, linear_regression`)、误差传递 `error_propagation("expr", vars)` 与符号微积分 `integral("expr", lower?, upper?)`（代数表达式参数以引号包裹为字符串）。
```

### 6.2 Tier-2 多命令与批量编排型样张（`BilibiliFetch`）

多个子动作一律拆分为独立的 `invocationCommands` 卡片（避免将 10 个子命令塞进同一张单卡长文），每张卡各自声明精确的 `required` 与 `properties`：

```markdown
### BilibiliFetch (Bilibili 内容获取插件)
- fetch_video(url:string, lang?:string, sub_range?:string, danmaku_num?:integer=0, comment_num?:integer=0, snapshots?:string|Array<string|number>, hd_snapshot?:boolean, need_subs?:boolean, need_pbp?:boolean) — 获取 B 站视频、番剧单集或课堂的内容。
- search(keyword:string, search_type?:'video'|'bili_user'='video', page?:integer=1) — 按关键词搜索 B 站视频或 UP 主，返回视频 BV 号或用户 MID 等结果，支持分页。
- get_up_videos(mid:string, pn?:integer=1, ps?:integer=30) — 按发布时间倒序列出指定 B 站 UP 主的投稿视频，返回 BV 号并支持分页。
> 核心契约: `snapshots` 支持 `"none" | "cover" | "all" | "起-止秒" | "10,60,120"`；精读画面代码或 PPT 小字时指定精确秒数并设 `hd_snapshot=true`；超长视频字幕按回执提示的 `sub_range` 分段续读；支持 `command1..N / url1..N` 批量调用。
```

### 6.3 Tier-3 重型内嵌 DSL / 状态机型样张（`MediaRenderer` / `ProjectForge`）

对于拥有数十条指令及外部不可见页面钩子（如 `window.__MEDIA_RENDERER__`、15 鼠标角色槽位、`path#符号` AST 语法）的重型插件：
- **所有命令名、参数类型、枚举项**全部收归各命令的 `parameters` JSON Schema；
- **外部不可见的嵌入式 JS 生命周期钩子、DOM 契约、乐观锁版本号流转**以编号分条的正向陈述凝练于顶层 `infDescription`（控制在 3~5 条高密度不变量以内），在实现 4×~5× 体积压缩的同时 100% 保全内嵌子协议精度。

### 6.4 新插件开发与契约升级十项自检清单

在提交新插件或修改既有 `plugin-manifest.json` 前，建议逐项核对：

1. **源码真值一致**：`parameters.properties` 中的每个字段名（含大小写、驼峰/下划线）均与插件入口脚本实际读取的 `args.<key>` 精确一致，不凭印象虚增未实现参数。
2. **路由契约显式化**：多命令插件逐卡填写 `invocation: { routeKey, command, injectCommand: true }`；无子命令插件填写 `invocation: { injectCommand: false }`。
3. **单卡分发器拆卡**：若插件支持多个子命令/动作，按命令拆分为多条 `invocationCommands`（拆卡时首卡保留原 `commandIdentifier` 以兼容历史工作流引用）。
4. **属性中文描述全覆盖**：`parameters.properties` 下每一个参数均附带简明准确的中文 `description`、精确的 JSON 类型（`string` / `integer` / `number` / `boolean` / `array` / `object`）以及真实的 `enum` / `default`。
5. **正文与示例物理分离**：`<<<[TOOL_REQUEST]>>>...<<<[END_TOOL_REQUEST]>>>` 完整块统一置于 `example` 字段，顶层与命令级 `description` 正文内不残留工具调用块或空代码围栏，且 `example` 中的 `「始」` 与 `「末」` 成对闭合。
6. **正向零禁令风尚**：`shortDescription` 与 `infDescription` 直接陈述有效调用路径与前置条件，避免堆砌负向禁令套话。
7. **重型插件必配核心心法**：指令数 `>= 6` 或含跨命令状态依赖的插件，顶层提供结构清晰的 `infDescription`。
8. **反应式占位符脱敏**：说明文字中提及 VCP 系统占位符名称时使用反引号裸名（如 `` `InfCatalog` ``），不写未转义双花括号。
9. **JEV 路由对齐**：若插件启用了 `manifest.jev`，确保 `jev.defaultCommand` 与 `jev.commands[].commandIdentifier` 均指向真实已实现的命令标识。
10. **实时预览核验**：启动后可通过 `ToolQuery(mode:"inf", targetTool:"YourPlugin")` 或 `PlaceholderExplorerCommand` 预览 `InfYourPlugin`，确认编译出的 TS 签名必填在前、语义一目了然。

---

## 相关文档

- [PLUGIN_ECOSYSTEM.md](./PLUGIN_ECOSYSTEM.md) — 插件六大类型、生命周期与完整 Manifest 规范
- [VCP同步异步插件开发手册.md](./VCP同步异步插件开发手册.md) — 从零开发同步/异步插件全流程教程
- [JEV_PROMPT_REGISTRY_MANAGEMENT_SPEC.md](./施工图/上下文工具与信任边界/JEV_PROMPT_REGISTRY_MANAGEMENT_SPEC.md) — JEV 意图路由与第三方插件声明历史设计规范
- [VCP_TOOL_RESULT_PIPELINE_REFACTOR_SPEC.md](./施工图/上下文工具与信任边界/VCP_TOOL_RESULT_PIPELINE_REFACTOR_SPEC.md) — 工具返回管线重构方案归档
