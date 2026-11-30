VCPTavern 是一个强大的消息预处理插件，专为 VCP 系统设计。它允许用户通过预设规则，动态地向 AI 对话中注入系统提示、时间感知信息和其他上下文数据，从而增强 AI 的角色扮演能力和环境感知能力。

## ✨ 核心功能

1.  **动态消息注入**：
    *   支持在对话的不同位置（System Prompt 前/后、最后一条用户消息前/后、所有用户消息前/后）注入自定义内容。
    *   支持深度注入（Depth Injection），将内容插入到聊天记录的特定深度。

2.  **智能时间感知 (Smart Time Perception)**：
    *   **时间固化**：配合 `Last User Message` 注入位置，只有最新消息会带上当前时间，历史消息保持“过去”状态，完美解决时间线收束问题。
    *   **会话记忆**：自动记录上次对话时间，让 AI 知道“距离上次见面过去了多久”。
    *   **双锚点身份识别**：即使所有角色共用同一个预设，插件也能通过“角色名”和“话题哈希”自动区分不同角色和话题，互不干扰。

3.  **灵活的触发机制**：
    *   通过在 System Prompt 或 World Info 中添加简单的触发词（如 `{{VCPTavern::dailychat}}`）即可激活特定预设。
    *   支持显式 ID 指定（如 `{{VCPTavern::dailychat::MyTopic}}`）以强制绑定特定会话。

## 🚀 快速开始

### 1. 配置预设 (Preset)

在 VCP 控制面板的 VCPTavern 插件页面（或直接编辑 `presets/` 目录下的 JSON 文件）创建一个预设。

**推荐配置 (实现完美时间感)：**

*   **预设名称**：`dailychat` (示例)
*   **注入规则**：
    *   **类型**：相对注入 (Relative)
    *   **目标**：最后的用户消息 (Last User Message)
    *   **位置**：之后 (After)
    *   **内容**：
        ```text
        [系统提示:]
        当前时间：{{Date}} {{Time}}
        {{TimeSinceLastChat}}
        {{LastChatTime}}
        ```

### 2. 激活预设

在你的 AI 角色卡 (Character Card) 的 **System Prompt** 或 **World Info** 的最前方，添加触发词：

```text
{{VCPTavern::dailychat}}
```

### 3. 享受对话！

现在，你的 AI 将拥有真实的时间观念：
*   **首次对话**：AI 会知道这是第一次见面。
*   **重逢**：AI 会感叹“好久不见，都过去 3 天了”。
*   **连续对话**：AI 会知道这是刚刚才说过的话。

---

## 🛠️ 进阶用法

### 万能 JSON 规则包注入引擎（v0.3.0）

除传统的 `{{VCPTavern::PresetName}}` 显式占位符外，VCPTavern 现已升级为**全周期按需激活的声明式 JSON 注入底座**——只需将任意 `.json` 规则文件丢进 `Plugin/VCPTavern/presets/` 目录（支持目录热加载，无需重启服务），即可分享与传递任意注入玩法：

1. **全周期惰性接口（无规则订阅时 O(1) 零开销跳过，连 token 预算估算也不执行）**：
   - **`turn_start`（首拍入口）**：变量替换与语义模型路由之前触发；适合含 `{{VCP...}}` 占位符的注入、久别重逢（`idle_gap`）、心流接力（`flowlock_relay`）与轮次兜底（`turn_cadence`）。注意：该阶段尚未执行变量展开、语义模型路由与 `OneRing` 注入，因此 `model` 为请求原始模型名、`agentName` 仅来自 `assistant.name` 或 `System Prompt` 中的 `Name:/角色:/{{agent:...}}`。
   - **`post_preprocess`（预处理后）**：变量展开、语义路由、`$StaticPlaceholderInjection`、RAG、`OneRing` 完成后触发；可识别路由后真实模型、展开后的 `OneRing` 元数据（`messages.__oneRingMeta.agentName`）及召回正文。如需按真实 Agent 名称或路由后模型过滤，建议将规则绑定到 `post_preprocess` / `before_upstream`。
   - **`before_upstream`（首跳出站前）**：`Detector`、`RoleDivider` 与 `ContextBudget`（工具结果压缩 `slimToFit` / 消息裁剪 `pruneMessagesSmart`）完成后触发；可精确感知真实 token 水位与压缩事件，且不会被后续拆分或裁剪破坏。
   - **`tool_loop`（工具循环步前）**：流式与非流式工具循环将本步结果压入消息后、下一跳发往上游前触发；可匹配任意工具调用参数/截断摘要输出、报错纠偏与循环触顶收敛。
   - 规则可省略 `phase` / `phases`（引擎根据 `when.type` 自动路由：`context_pressure` 与 `fact(budget.*)` 默认覆盖 `before_upstream` + `tool_loop`），也可显式指定 `"phase": "before_upstream"` 或 `"phases": ["post_preprocess", "tool_loop"]`。

2. **免占位符自动激活与即插即用热加载（默认零侵入）**：
   - 在预设 JSON 顶层设置 `"autoTrigger": true`（可选 `priority` 升序优先级，默认 `100`；可选 `match: { agents, excludeAgents, models, excludeModels, sources, excludeSources }` 按来源通道过滤，内置通道头覆盖 `chat` / `delegation` / `agent_assistant` / `dream` / `onering_memo` / `timeline`），放入 `presets/` 目录即自动热加载生效（单文件语法损坏时自动保留内存中旧快照，不清空可用预设）。
   - 单次对话临时屏蔽规则：在 System Prompt 中加入 `{{VCPTavern::auto::blacklist:规则名1,规则名2}}`。
   - 已有旧预设（无 `autoTrigger` / 无 `when`）默认仅在 `turn_start` 生效，且内置范本默认 `autoTrigger: false`，对未启用该功能的老用户 100% 零侵入。

3. **保缓存尾部注入（`type: "tail"` 或 `target: "tail"`）**：
   - 默认优先**内联追加到末条 `user` 或 `tool` 消息末尾**（多模态数组精确落在最后一段 `text` 之后，不改变 `messages.length`，不破坏原生 Function Calling 的 `assistant(tool_calls) -> tool` 角色序列），可有效避免改写 System Prompt 导致的历史前缀缓存雪崩失效。
   - 若上游模型对 `tool` 消息内的指令文本启用严厉 IPI（间接提示词注入）护栏，建议避免在 `content` 中使用 `[系统提示:]` 伪装前缀，或为对应规则显式设置 `"tailMode": "push"` 改为独立 `user` 消息追加。

4. **纯 JSON 声明式条件原语（`rule.when`，支持 `all` / `any` / `not` 任意组合）**：
   - **`tool_call` / `tool_error`**：支持 `tools`、`commands`、`archery`、`argsMatch`（键值精确/数组枚举/算子 `{ exists, notEmpty, eq, ne, in, notIn, gt, gte, lt, lte, mod, regex, includes }`）、`argsAnyPresent`、`argsAllPresent`、`resultPattern` / `errorPattern`——无需改代码即可精确钩住任意插件的任何命令与参数。
   - **`fact`（通用事实树断言）**：直接对运行时 `facts` 树任意路径做声明式断言（如 `{ "type": "fact", "path": "budget.ratio", "gte": 0.75 }`、`{ "type": "fact", "path": "session.turnsSinceTool.gitoperator", "gte": 5 }`、`{ "type": "fact", "path": "message.hasMedia", "eq": true }`）。
   - **快捷场景原语**：
     - `idle_gap`：距离上次成功对话间隔超过 `minMinutes`（或 `minMs`）时触发（连续热聊静默，久别重逢唤醒）。
     - `loop_depth`：工具循环步数达到 `minDepth`、`everyNSteps` 或距上限仅剩 `remainingSteps` 步时触发。
     - `context_pressure`：上下文占用达到 `minRatio` / `minTokens`，或刚发生 `onSlimmed` / `onPruned` 压缩裁剪时触发。
     - `todo_relay` / `flowlock_relay` / `turn_cadence` / `regex` / `always`。
   - **防骚扰冷却与抑制**：支持 `suppressIfToolUsedInTurn`、`suppressIfToolUsedRecently: { tools, withinTurns, withinMs }` 与 `cooldown: { maxPerTurn, minTurns, minIntervalMs }`；会话计数仅持久化规则追踪工具集合，且仅在整轮成功完成（`tavernInteraction.commit`）后原子落盘 `session_state.json`，失败轮零污染。
   - **全量动态模板变量**：`{{TavernPhase}}`、`{{RequestSource}}`、`{{AgentName}}`、`{{ModelName}}`、`{{TurnCount}}`、`{{TurnsSinceDiary}}`、`{{TurnsSinceTool:工具名}}`、`{{FlowlockRound}}`、`{{TriggeredTools}}`、`{{LoopDepth}}`、`{{RemainingLoopSteps}}`、`{{ContextTokens}}`、`{{ContextLimit}}`、`{{ContextUsagePercent}}`、`{{SlimmedToolCount}}`、`{{IdleMinutes}}` 与通用 `{{Fact:path.to.field}}`。
   - **诊断与兼容接口**：`GET /admin_api/vcptavern/state` 查看当前活跃相位 `activePhases`、`autoTrigger` 预设与会话状态；`POST /admin_api/vcptavern/presets/:name` 自动保留旧版前端未提交的扩展字段。

5. **内置范本（默认关闭，按需开启）**：`presets/diary_relay.json` 已用纯通用 JSON 写法内置「V工程Todo接力」「心流接力」（已排除 `dream` / `onering_memo` / `timeline` 通道）以及「长对话兜底」「上下文高水位与压缩后」「工具循环触顶收敛」模板。为保证升级主线零侵入，该范本默认 `"autoTrigger": false`；如需启用，将其改为 `true`（热加载立即生效）或复制改造成自己的 JSON 规则包即可。

### 变量列表

你可以在注入内容中使用以下变量，它们会在发送给 AI 时被自动替换：

| 变量名 | 描述 | 示例 |
| :--- | :--- | :--- |
| `{{Date}}` | 当前日期 | `2026/2/14` |
| `{{Time}}` | 当前时间 | `16:30:00` |
| `{{Today}}` | 当前星期 | `星期六` |
| `{{TimeSinceLastChat}}` | 距离上次对话的完整描述 | `距离上次对话已过去 3天5小时` (首次对话时为空) |
| `{{LastChatTime}}` | 上次对话的时间点描述 | `上次对话时间：2026/2/11 10:00:00` (首次对话时为空) |

### 交互时间刷新条件

时间变量读取的是上一次成功交互的完成时刻，而不是上一次请求到达的时刻：

- 预处理阶段只读取历史时间、冻结会话记录键，不更新日志。
- 流式／非流式处理器确认整轮正常结束且响应发送完成后，才提交当前时间。
- 空正文、纯推理、上游错误、取消、流超时、提前关闭、损坏事件、长度截断和工具循环达到上限，都不刷新。
- 工具循环中的每个上游轮次都必须有效；中间轮有正文不能掩盖后续失败。
- 流式接受正常结束原因，或兼容没有结束原因但收到上游结束标志的接口；非流式要求原始响应明确正常结束。
- 同一请求只提交一次，不再使用一分钟防抖；短时间内的真实成功交互仍会刷新。
- 并发保存串行执行。独立调用预处理插件而不经过主响应流程时，只读取时间，不提交。
- “响应发送完成”指服务器响应发送完成，不代表客户端已阅读；判断的是协议完成情况，不保证模型正文语义完整。

这些条件同时控制 VCPTavern 时间刷新与 OneRing 当前生成回复的最终入库。失败轮不会保存残缺 assistant 正文，也不会覆盖此前成功的重试目标回复。

### Tavern 专属占位符白名单

如果需要在 Tavern 注入的伪系统消息中解析插件提供的其他占位符，可以在预设 JSON 顶层添加 `placeholderAllowlist`。这里只会影响当前 Tavern 预设的注入内容，不会改变全局 user 消息变量权限。

Tavern 只在以下伪系统消息中解析白名单占位符：

- 以 `[系统提示:]`、`[系统邀请指令:]` 或其他 `[系统...]` 标记开头的消息。
- 完整的 `[系统通知] ... [系统通知结束]` 块，也兼容 `[系统通知:] ... [系统通知结束]`。

普通 user 注入、普通 assistant 注入、没有闭合标记的 `[系统通知]` 块，都不会解析 `placeholderAllowlist` 中的占位符。

```json
{
  "placeholderAllowlist": [
    "VCPChromePageInfo",
    "VCPWeatherInfo"
  ],
  "rules": [
    {
      "type": "embed",
      "target": "last_user",
      "position": "before",
      "enabled": true,
      "content": {
        "role": "user",
        "content": "[系统通知]\n{{VCPChromePageInfo}}\n[系统通知结束]"
      }
    }
  ]
}
```

占位符名称可以写成 `VCPChromePageInfo` 或 `{{VCPChromePageInfo}}`。只有列入 `placeholderAllowlist` 且已由插件管理器提供文本值的占位符才会展开；未列入白名单或暂时没有值的占位符会保持原文。

### 身份识别机制 (Identity Recognition)

VCPTavern 如何区分不同的角色和话题？

1.  **显式 ID (最高优先级)**：
    *   用法：`{{VCPTavern::预设名::自定义ID}}`
    *   示例：`{{VCPTavern::dailychat::Keqing_Main}}`
    *   作用：强制指定当前会话的 ID，不同 ID 之间时间互不干扰。

2.  **自动识别 (双锚点机制)**：
    *   **角色锚点**：自动从 System Prompt 中提取 `Name: xxx` 或 `Char: xxx` 字段。如果找不到，则计算 System Prompt 后半部分的哈希值（抗 RAG 干扰）。
    *   **话题锚点**：自动计算“第一条用户消息”的哈希值。
    *   **效果**：
        *   切换角色 -> 自动识别为新会话。
        *   同一角色开启新话题（第一句话变了） -> 自动识别为新会话。
        *   同一话题内继续聊天 -> 自动延续时间记忆。

## 📂 目录结构

*   `VCPTavern.js`: 插件核心逻辑。
*   `presets/`: 存储预设配置文件的目录。
*   `access_logs.json`: 自动生成的会话时间记录文件（请勿手动修改）。
*   `plugin-manifest.json`: 插件元数据。

## ⚠️ 注意事项

*   **注入位置**：为了获得最佳的时间感知体验，强烈建议将时间信息注入到 **`Last User Message`** 之后。如果注入到 `All User Messages`，会导致历史消息的时间也被刷新为当前时间（虽然这在某些特殊场景下可能是有意为之）。
*   **VChat 兼容性**：本插件完美兼容 VChat 及 SillyTavern 等前端，无需特殊配置即可自动识别角色。

---
*Powered by Nova for 辉宝主人❤*
