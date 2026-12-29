# 工具循环断点上下文压缩

**更新时间：** 2026-12-06  
**变更摘要：** 增加顶层系统提示词配置；说明工作模式、断点、存档与跨回复接续契约。

断点压缩给长工具循环生成一份状态快照，再用它替换上游请求中的部分旧历史。它不改写客户端保存的聊天记录，也不是上游上下文窗口的硬限流器。是否能命中提示词缓存、能省多少 token，取决于上游和存档本身。

## 快速使用

在原始请求的**第一条消息**（必须为 `system`）里单独放一行：

```text
{{VCP_LOOP_COMPACTION:observe:HL150000:WL500000}}
```

这表示以 15 万 token 为压缩线、50 万 token 为等待线，只观测、不发存档。验证日志后，可把模式换成 `request` 验证存档，或换成 `on` 启用拼接。如果只需选择模式，可写 `{{VCP_LOOP_COMPACTION:on}}`；只想设置其中一条线，也可写 `{{VCP_LOOP_COMPACTION:on:HL150000}}`。

### 指令契约

- 模式必填、区分大小写，只支持 `observe`、`request`、`on`。`HL` 和 `WL` 各自可选，顺序不限，不可重复；值必须是至少 10,000 的十进制安全整数。
- 只认独占一行的标记，可在行首和行尾留空格或制表符。支持字符串和多段消息中的文本段；不能跨文本段拼出一条指令。行内示例、后续系统消息、用户消息、检索内容、工具结果和变量展开生成的文本不作为指令。
- 第一条消息中只允许出现一个独立控制行。多个控制行（即使相同）、未知模式、未知字段、重复字段或非法数字都使整组覆盖失效。可识别为控制行的完整标记即使无效也会移除；残缺标记和普通正文不动。
- 在提示词展开前消费控制行，不把它发给正常模型请求或旁路存档请求。只改变当前请求的策略，不写回环境变量；后续请求要继续采用该策略，仍需提供指令或其他配置。
- 这是客户端可提交的每请求配置，不是权限策略。环境变量设为 `off` 只是默认值，不能阻止有接口访问权限的客户端开启压缩。

入口见 [`consumeLoopCompactionPrompt()`](../modules/vcpLoop/breakpointCompaction.js#L144) 和 [`createLoopCompaction()` 的调用点](../modules/chatCompletionHandler.js#L852)。

### 配置优先级

**按字段**取值：系统提示词指令 ＞ VCPChat 请求扩展中的压缩设置 ＞ 环境变量／默认值。VCPChat 扩展保留原有契约：模式支持 `on`、`off`，也可以分别传压缩线和等待线。比如指令只给模式和压缩线时，等待线仍可以来自前端或环境变量。最终等待线至少等于最终压缩线。

| 环境变量 | 默认值 | 说明 |
|---|---:|---|
| `LoopCompaction` | `off` | 全局默认模式，支持 `off`、`observe`、`request`、`on` |
| `LoopCompactionHardLine` | 150,000 | 压缩线 H；环境变量下限 5,000 |
| `LoopCompactionWaitLine` | 400,000 与最终 H 的 1.5 倍向下取整中的较大值 | 等待线 W；环境变量下限 10,000，最终不低于 H |
| `LoopCompactionMaxPerReply` | 3 | 单条回复压缩状态机的轮次数上限，可设 1–20 |
| `LoopCompactionMaxOutputTokens` | 16,000 | 旁路存档的输出 token 预算 |
| `LoopCompactionTimeoutMs` | 300,000 | 单次旁路请求的超时（毫秒） |
| `LoopCompactionDir` | 项目下的 `DebugLog/loop-compaction/` | 日志、存档与接续记录目录 |

判定细节见 [`parseConfig()`](../modules/vcpLoop/breakpointCompaction.js#L167) 和 [`decideBreakpoint()`](../modules/vcpLoop/breakpointCompaction.js#L193)。

## 模式与断点

| 模式 | 工具断点 | 首轮发出前 | 拼接与等待 |
|---|---|---|---|
| `off` | 不创建压缩实例 | 不处理 | 无 |
| `observe` | 仅记录判定，如是否达到压缩线或等待线 | 不发存档 | 无；日志里的等待只是模拟判定 |
| `request` | 到压缩线时发旁路存档 | 不发存档 | 不拼接、不跨回复接续、不等待 |
| `on` | 到压缩线时发旁路存档，并可拼接 | 可接续旧存档，也可按线触发新存档 | 存档就绪就在可用断点尝试拼接；存档仍在生成且达到等待线才等 |

工具断点优先采用上游 usage 的输入 token，拿不到时估算请求，再加上已知的输出 token；首轮前只能估算。达到 H 不必阻塞主回复；在 `on` 模式下只有达到 W 且有存档在路上才等待。回复结束断点只记录判定，不新发存档。VCPChat 中途交接闸门已就绪时，工具断点的存档发起判定让路；这不是首轮前压缩的全局闸门。指令强制选择的是策略，不是忽略这些条件立即压缩。

首轮逻辑见 [`atRequestStart()`](../modules/vcpLoop/breakpointCompaction.js#L785)，交接状态见 [`gateBusyAt()`](../modules/vcpLoop/breakpointCompaction.js#L252)。

## 存档和拼接契约

1. **旁路请求。** 复用主请求的上游和请求前缀，工具断点优先采用传输层实际发出的请求体；在尾部加一条专用存档指令，以流式方式请求快照。这样有机会复用上游提示词缓存，但仍会产生额外请求与输出费用。失败可重试一次，按请求的中止信号和单次超时退出。
2. **接受条件。** 响应必须有非空的 `<context_checkpoint>` 内容。上游错误、空响应、工具调用响应或缺失有效存档块都不能拼接。存档是模型生成的状态摘要，格式通过不等于内容无损。若最终失败，同一回复不再新发存档，原历史不被失败结果替换。
3. **拼接条件。** 保留连续的顶层系统消息、最后一条可识别的真实用户原话、当次请求动态注入且被识别为伪系统块的消息，以及切点后的消息。切点失效、同一次回复内系统消息已变、原生工具调用与结果不能配对，或拼接后估算 token 数不降时，跳过拼接。
4. **格式兼容。** 接续快照以 VCPChat 可识别的压缩块注入为一条用户角色消息，由后续主模型继续任务；它不是给用户的新回复，也不要求客户端重写历史。

参见 [`startCheckpoint()`](../modules/vcpLoop/breakpointCompaction.js#L517)、[`buildSplice()`](../modules/vcpLoop/breakpointCompaction.js#L430)、[`applySplice()`](../modules/vcpLoop/breakpointCompaction.js#L662) 和 [`continuationMessage()`](../modules/vcpLoop/breakpointCompactionPrompt.js#L56)。

## 跨回复接续契约

- **锚点必须保留。** VCP 文本协议使用服务端生成的工具批次结束标记 `<<<[VCP_TOOL_BATCH_END:时间戳]>>>`；原生工具协议还可用结构化调用 ID。客户端应保留批次标记、调用 ID、关联结果及其历史顺序，无需额外传会话 ID。
- **校验锚点与历史。** `on` 模式从新请求的非系统消息末端向前找，最多检查 64 个候选锚点；命中时校验记录所覆盖的历史前缀指纹。历史在校验范围内被编辑会使记录失配，再找较早记录；锚点之后的消息不被旧存档替换。指纹不是完整原始请求快照，也不是身份或授权凭证。
- **切点必须可重建。** 文本批次标记后同条消息的剩余文本会尽量保留；无法安全切开的多段文本会跳过。原生调用切在该批结果之后；紧跟的批次回执也计入该批。客户端历史已含 VCPChat 压缩块时，不接续服务端旧存档，避免重复替换。
- **接续失败时使用正常历史。** 下一句可以接过还在生成的存档；在途状态只在内存中，重启即丢。已落盘接续记录可跨重启使用，但超过七天不再读取。找不到匹配或安全切点时，不替换客户端历史，后续仍按当前策略判断是否压缩。

参见 [`anchorAt()`](../modules/vcpLoop/breakpointCompaction.js#L619)、[`cutAtAnchor()`](../modules/vcpLoop/breakpointCompaction.js#L449) 和 [`noteRequestIn()`](../modules/vcpLoop/breakpointCompaction.js#L840)。

## 运维与排查

- 按日期写 JSONL；看请求入口事件的有效模式、压缩线及配置来源，看断点事件的两条有效阈值和判定。`fromPrompt` 与 `fromChat` 记录各来源提交的值，不代表其中每个值最终生效。
- 看存档事件的结果、耗时与缓存命中，再看等待、拼接、接续及跳过原因，区分“未达到压缩线”“存档失败”“历史不匹配”和“拼接没有收益”。
- 观测模式不写存档正文；主动模式会把存档正文写入磁盘，接续记录也保存存档内容，可能包含对话、工具结果和工作区信息。请限制目录访问，并按部署要求管理日志和归档。七天清理随相关写入执行，不是独立定时清理；每日 JSONL 不参与该清理。

目录解析见 [`logDir()`](../modules/vcpLoop/breakpointCompaction.js#L257)。

## 流式响应中的上下文统计

以下字段均在 SSE 的 JSON 顶层，客户端可忽略。非流式响应不变。

- `vcp_input_audit: { items, truncated? }`：每次主模型派发在首个含 `usage` 对象的转发帧上附带一次，没有用量帧则不附带。统计对象为本次投影后的请求，不是历次请求的累计量。最多 200 项、16 KiB，省略时 `truncated: true`。
- `items` 按 `kind` 区分。`system`、`message`、`archive` 和其他可计量文本 `other` 汇总 `count`、`chars`、`tokensEstimate`。工具结果 `tool` 分段提供 `chars`、`tokensEstimate` 和可用的 `name`，图片 `image` 在可识别时提供 `width`、`height`。明细用 `source` 标注消息序号，有本次工具循环来源时附 `round`（从 1 开始）。未识别的内容块只记 `other` 和 `source`。不返回原文、图片地址或数据。
- `vcp_checkpoint: { tokensBefore, tokensAfter, triggerTokens, waitTokens, tokenParts }`：存档拼接实际生效后，在读取对应上游响应时发送空 `delta` 通知。前两项为拼接前后的消息估算，后两项为当前压缩线和等待线。`tokenParts` 将拼接后消息分为系统前缀 `system`、存档 `archive`、保留的原文及提示 `retained`、切点后消息 `tail`。这些估算不替代上游 `usage`。
- 同一进程记住最近 4096 个已写出通知的存档，复用时仍重建请求，不重复通知。重启或记录淘汰后可能再次通知。仅生成、未拼接的存档不会产生通知。