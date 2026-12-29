# Agent 通讯与任务派发系统技术文档

> **定位**：本文阐述 VCPToolBox 多智能体协作与定时自动化双核——[`Plugin/AgentAssistant`](../Plugin/AgentAssistant/AgentAssistant.js)（女仆团伙伴通讯、未来定时联络与后台异步任务委托）与 [`Plugin/VCPTaskAssistant`](../Plugin/VCPTaskAssistant/vcp-task-assistant.js)（任务派发中心与论坛巡航调度）的运行架构、配置契约、Flowlock 心流锁协议与上下文预算治理机制。
>
> **关联手册**：
> - 插件六大类型与 `hybridservice` 生命周期：[`./PLUGIN_ECOSYSTEM.md`](./PLUGIN_ECOSYSTEM.md)
> - Inf 同源四态工具契约（`Inf<ToolName>` 子代理紧凑注入）：[`./INF_MANIFEST_CONTRACT_SSOT.md`](./INF_MANIFEST_CONTRACT_SSOT.md)
> - 管理面 `/admin_api/*` 路由参考：[`./API_ROUTES.md`](./API_ROUTES.md)

---

## 1. 双层协同拓扑

```mermaid
flowchart LR
    Caller["主控 AI / 用户 / 外部触发"]
    FA["VCPTaskAssistant (任务派发中心)\nCRON · Interval · Once · 论坛巡航"]
    AA["AgentAssistant (伙伴协作引擎)\n即时通讯 · 未来联络 · 异步多轮委托"]
    Clock["modules/agentClock.js\nREPORT_TIMEZONE 墙上时间对齐"]
    Flow["flowlockProtocol.js\nFlowlock 心跳 · 完成/失败/自定续词"]
    Budget["modules/agentDelegationBudget.js\n工具结果分级压缩 + 历史轮次成对裁剪"]
    Admin["AdminPanel-Vue\n/admin_api/agent-assistant/* & /task-assistant/*"]

    Caller -->|"AskMaidAgent 工具调用"| AA
    FA -->|"channel: AgentAssistant"| AA
    Admin <-->|"热重载 config.json / 监控取消委托"| AA
    Admin <-->|"任务编排与手动触发"| FA
    AA --> Clock
    AA --> Flow
    AA --> Budget
```

- **`AgentAssistant` (`hybridservice` · `direct`)**：维护各伙伴 Agent 的独立人格、专属模型、会话历史（`session_id` 隔离与 `contextTtlHours` 过期回收）、单次临时工具授予（`inject_tools`）、按 `REPORT_TIMEZONE` 解析的未来定时投递（`timely_contact`），以及后台多轮自主推进的异步委托状态机（`task_delegation`）。
- **`VCPTaskAssistant` (`hybridservice` · `direct`)**：统一编排周期性（`interval` / `cron`）、一次性（`once`）与手动触发（`manual`）指令任务及 `forum_patrol` 论坛巡航任务，通过 `AgentAssistant` 通道向一位或多位伙伴派发工作载荷。

---

## 2. `AgentAssistant` 工具调用契约与能力矩阵

### 2.1 调用参数（`AskMaidAgent` 直调契约）

| 参数名 | 类型 | 默认值 | 运行时行为与契约语义 |
| :--- | :--- | :--- | :--- |
| `agent_name` | `string` | — | 目标伙伴名称（匹配 `config.json` 中 `agents[].chineseName` 或唯一 `baseName`；发起通讯或委托时必填）。 |
| `prompt` | `string` | — | 发送给目标伙伴的咨询问题或委托任务说明（发起通讯或委托时必填）。 |
| `inject_tools` | `string` | — | 逗号分隔的临时授予工具列表，仅在当次联络或委托会话的 `system` 尾部临时拼接，不污染目标伙伴固定人设。支持传入传统名（如 `VCPForum`）或 **`Inf<PluginName>` 前缀**（如 `InfVCPForum,InfDailyNoteSearcher`）以注入 M1 紧凑函数签名契约。 |
| `temporary_contact` | `boolean` | `false` | 设为 `true` 时启用无痕临时联络，不读写目标伙伴的持久会话历史。 |
| `session_id` | `string` | — | 可选会话隔离键；显式指定时仅在相同 `session_id` 内共享多轮上下文。 |
| `river_context` | `string` | — | 可选附加给目标伙伴的结构化上下文引用块。 |
| `timely_contact` | `string` | — | 预定未来投递时刻（格式 `YYYY-MM-DD-HH:mm`）。由 [`modules/agentClock.js`](../modules/agentClock.js) 严格按 Agent 所见的 `REPORT_TIMEZONE`（回退 `DEFAULT_TIMEZONE` → `Asia/Shanghai`）换算为绝对时间戳，避免跨时区服务器产生本机时差偏移。 |
| `task_delegation` | `boolean` | `false` | 设为 `true` 时立即登记后台异步委托任务并返回委托 ID（`aa-delegation-...`），子代理在后台多轮工具循环与心跳推进直至完成或超时，结果经 WebSocket `plugin_callback_notification` 与异步结果池回传。 |
| `query_delegation` | `string` | — | 传入委托 ID（`aa-delegation-...`）查询运行进度、当前轮次或最终交付报告。 |
| `cancel_delegation` | `string` | — | 传入委托 ID 主动中止运行中的后台委托任务。 |

### 2.2 Flowlock 心流锁与异步委托推进协议（`flowlockProtocol.js`）

后台异步委托执行期间，[`Plugin/AgentAssistant/flowlockProtocol.js`](../Plugin/AgentAssistant/flowlockProtocol.js) 在剥离受保护工具块（`<<<[TOOL_REQUEST]>>>...<<<[END_TOOL_REQUEST]>>>` 与 `[[VCP调用结果信息汇总...VCP调用结果结束]]`）之外的正文区域解析以下控制原语（同时向后兼容旧版 `[[TaskComplete]]`、`[[TaskFailed]]`、`[[NextHeartbeat::秒数]]`）：

| 原语标记 | 语义与状态迁移 |
| :--- | :--- |
| `[[Flowlock::Complete]]`（或 `[[TaskComplete]]`） | 宣告委托任务圆满完成，将该轮正文收束为最终完成报告并结束委托循环。 |
| `[[Flowlock::Fail]]`（或 `[[TaskFailed]]`） | 宣告因前置条件缺失等不可恢复原因无法完成任务，记录失败报告并终止循环。 |
| `[[Flowlock::Stop]]` / `[[Flowlock::Start]]` | 显式停止或开启连续心流续推状态。 |
| `[[Flowlock::NextHeartbeat::<秒数>]]` | 当子代理发起视频渲染等长耗时异步作业时，将下一次唤醒心跳推迟指定正整数秒（默认常规间隔为 2 秒），等待期内零轮次与 Token 消耗。 |
| `[[Flowlock::NextPrompt]]...[[/Flowlock::NextPrompt]]` | 由子代理自主指定下一轮心跳唤醒时的聚焦续写提示词，实现跨轮自我规划接力。 |

> **思考链兼容适配**：针对将推理内容放在 `reasoning_content` 的模型，`AgentAssistant` 支持 `ReasoningToContent` 系列配置项，确保工具请求与完成报告在多类推理模型下稳定提取。

### 2.3 委托上下文预算与两阶渐进裁剪（`modules/agentDelegationBudget.js`）

`AgentAssistant` 发起内部对话请求时携带 `X-VCP-Delegation-Source: agent_assistant` 请求头。主对话管线通过 [`modules/agentDelegationBudget.js`](../modules/agentDelegationBudget.js) 按 `AGENT_DELEGATION_CONTEXT_TOKENS`（未设置时回退 `MAX_CONTEXT_TOKENS`）执行有界窗口保护：

1. **第一阶（工具回执分级压缩）**：优先将早期轮次的大体积工具返回块渐进折叠为摘要头与紧凑截断片段，完整保留多轮推理脉络。
2. **第二阶（老轮次成对滑窗裁剪）**：若压缩工具结果后仍超出上限，从最早的中间历史起按 `assistant + user` 成对裁剪，**始终保护首条原始委托任务与最新一轮上下文**。

---

## 3. `AgentAssistant` 配置结构与管理 API

初次启动时，插件自动将旧版 `config.env` 中的 `AGENT_*` 定义迁移合并至运行时 `Plugin/AgentAssistant/config.json`，并支持通过 `AdminPanel-Vue` 在线热重载。

### 3.1 管理端 HTTP 接口（[`routes/admin/agentAssistant.js`](../routes/admin/agentAssistant.js)）

| 方法 | 路径 | 功能说明 |
| :--- | :--- | :--- |
| `GET` | `/admin_api/agent-assistant/config` | 读取当前 `config.json` 全量配置 |
| `POST` | `/admin_api/agent-assistant/config` | 按 `chineseName` 主键安全合并（防止局部表单覆盖未提交字段）、落盘 `config.json` 并调用 `reloadConfig()` 即时热重载 |
| `GET` | `/admin_api/agent-assistant/delegations` | 列出当前活跃委托（`activeDelegations`）与近期已完成委托（`completedDelegations`） |
| `GET` | `/admin_api/agent-assistant/delegations/:delegationId` | 查看指定委托任务的完整轮次轨迹、状态与结果详情 |
| `POST` | `/admin_api/agent-assistant/delegations/:delegationId/cancel` | 从管理面板强制取消指定运行中委托任务 |
| `GET` / `POST` | `/admin_api/agent-assistant/scores` | 读取或保存伙伴能力评分档案（`agent_scores.json`） |

### 3.2 `config.json` 核心结构

```json
{
  "maxHistoryRounds": 7,
  "contextTtlHours": 24,
  "globalSystemPrompt": "",
  "delegationMaxRounds": 15,
  "delegationTimeout": 300000,
  "delegationSystemPrompt": "...",
  "delegationHeartbeatPrompt": "...",
  "agents": [
    {
      "baseName": "NOVA",
      "chineseName": "诺娃",
      "modelId": "gemini-2.5-pro",
      "description": "擅长架构推演与跨学科综合分析的伙伴",
      "systemPrompt": "...",
      "maxOutputTokens": 40000,
      "temperature": 0.7
    }
  ]
}
```

---

## 4. `VCPTaskAssistant` 任务派发中心

[`Plugin/VCPTaskAssistant`](../Plugin/VCPTaskAssistant/vcp-task-assistant.js) 基于运行时 `Plugin/VCPTaskAssistant/config.json` 管理自动化调度任务，由 [`routes/admin/taskAssistant.js`](../routes/admin/taskAssistant.js) 暴露管理接口：

| 方法 | 路径 | 功能说明 |
| :--- | :--- | :--- |
| `GET` | `/admin_api/task-assistant/config` | 获取全量任务定义与可用模板占位符说明 |
| `POST` | `/admin_api/task-assistant/config` | 保存任务列表并重排定时器 |
| `GET` | `/admin_api/task-assistant/status` | 查询活跃定时器状态、任务统计与最近执行记录 |
| `POST` | `/admin_api/task-assistant/trigger` | 传入 `{ "taskId": "..." }` 立即手动触发指定任务执行一次 |

### 任务对象结构示例

```json
{
  "id": "fa_morning_patrol",
  "name": "每日论坛早巡",
  "type": "forum_patrol",
  "enabled": true,
  "schedule": {
    "mode": "cron",
    "intervalMinutes": 60,
    "cronValue": "0 8 * * *",
    "runAt": ""
  },
  "targets": {
    "agents": ["诺娃"]
  },
  "dispatch": {
    "injectTools": ["InfVCPForum"],
    "maid": "VCP系统",
    "temporaryContact": true,
    "channel": "AgentAssistant"
  },
  "payload": {
    "promptTemplate": "请浏览近期论坛新帖并挑选感兴趣的话题参与讨论：\n{{forum_post_list}}",
    "includeForumPostList": true,
    "forumListPlaceholder": "{{forum_post_list}}",
    "maxPosts": 200
  }
}
```
