# OneRing 统一上下文系统

OneRing 是 VCPToolBox 中一个实验级、概念级的统一上下文系统。它的目标不是再做一个普通记忆插件，而是为一个唯一 Agent 构建跨前端、跨群聊、跨私聊的统一时间线。

它提出的核心概念是：

> 无论消息来自哪个前端、群聊系统或私聊通道，都归入同一个 Agent 的唯一上下文账本；每条真实 User / Assistant 发言都带有时间、来源对象、前端来源，并在后续请求中以保守方式参与上下文补充。

这是一枚 One Ring：把分散在不同入口的聊天信源汇聚成同一个连续叙事。

---

## 触发语法

OneRing 通过系统提示词中的占位符激活：

```text
[[OneRing::小克::Vchat]]
```

也支持只入库/只标记模式：

```text
[[OneRing::小克::Vchat::Only]]
```

或者保持主触发占位符不变，额外增减一个独立 Only 占位符：

```text
[[OneRing::小克::Vchat]]
[[OneRing::Only]]
```

这种写法适合把 `[[OneRing::小克::Vchat]]` 固定在 Agent 系统提示词中；需要临时只写库不追加时只加入 `[[OneRing::Only]]`，恢复普通模式时只删除 `[[OneRing::Only]]`，无需频繁改动 Agent/frontend 触发占位符。

语义：

- `小克`：当前要维护统一上下文的 Agent 名称。
- `Vchat`：当前请求来源前端。
- `Only`：可选模式。启用后不做跨端上下文追加、不做最近历史补齐，只以最终 post 为真相同步同端 DB，并为本次 post 补 OneRing 尾标供 AI 回复 hook 入库。
- `[[OneRing::Only]]`：独立模式开关。它不会单独触发 OneRing，必须与 `[[OneRing::Agent::Frontend]]` 或 `[[OneRing::Agent::Frontend::Only]]` 一起出现才生效。

没有 Agent/frontend 触发占位符时，插件直接跳过，不影响任何请求，也不会入库。

检测完成后，OneRing 会把占位符替换为系统可见提示词：

```text
[OneRing系统已启动，当前Agent小克，当前客户端Vchat，所有上下文OneRing信息来源标记由系统生成无需你自动输出。]
```

Only 模式会替换为：

```text
[OneRing系统已启动，当前Agent小克，当前客户端Vchat，当前模式Only，所有上下文OneRing信息来源标记由系统生成无需你自动输出。]
```

独立 `[[OneRing::Only]]` 还会被替换为：

```text
[OneRing Only模式已启动：本次只入库/标记，不做跨端上下文追加。]
```

替换只发生在完成触发识别之后，不会破坏 OneRing 的实际逻辑。后端会优先通过不可枚举的 `__oneRingMeta` 保存 AgentName / frontendSource；该元数据不会被 `JSON.stringify(messages)` 发送给上游模型。由于后续预处理器可能通过深拷贝丢失不可枚举元数据，替换提示词本身也保留了“当前Agent/当前客户端”字段，供响应 hook 兜底恢复入库目标。

### 本机临时客户端契约（跨端同步）

Agent 系统提示词中的主契约可以继续全局同步，例如：

```text
[[OneRing::小克::VCPChat]]
```

手机端在**本机全局系统提示词注入配置**中额外加入：

```text
[[OneRing临时契约::VCPMobile]]
```

本次手机请求就会使用 `VCPMobile` 作为当前客户端；Agent 仍为小克，主契约中的 Only 模式及其他开关不变。桌面端不注入临时契约时仍使用 `VCPChat`。删除手机本机标记后，下一次请求自动回到主契约默认客户端。

规则：

- 临时契约仅覆盖本次请求，不修改持久配置、不更改全局同步的主契约、不单独激活 OneRing。
- 主契约与临时契约可位于不同的顶部系统提示词块中，前后位置不限。
- 只扫描消息数组开头连续的 system 前缀；用户正文、聊天历史中的后续 system、VCP RAG 引用块均不参与识别。
- 多个有效临时契约以最后一个为准；空白、跨行、包含额外字段或未解析模板的客户端名称不生效。
- 当前客户端会用于主流程、快照/轮次元信息和 AI 最终回复入库。历史消息已知来源不会被批量改写为手机。
- 临时标记保留在上游系统提示词中，主契约生成的启动通知也会显示实际客户端，供回复入库兜底恢复。
- **必须由手机本地配置注入，且该配置不能参与全局同步。** 如果临时标记也被同步到桌面端，桌面请求同样会被识别为手机；后端不能仅凭提示词判断标记来自哪台设备。
- 后端代码更新后需重启服务器；此改动不包含手机前端注入功能的实现。

---

## 当前实现形态

OneRing 由四部分组成：

| 文件 | 职责 |
|------|------|
| `OneRing.js` | 主预处理器：触发检测、消息来源判断、用户入库、尾部标记、跨端补充入口、AI 回复入库接口 |
| `OneRingDB.js` | SQLite 操作层：按 Agent 独立建库，记录 User / Assistant 消息 |
| `OneRingFuzzy.js` | 独立 fuzzy diff 模块：内容净化、相似度计算、上下文数组比对 |
| `OneRingSnapshot.js` | 同来源 post 快照模块：保存上一轮真实同端上下文，基于 role/hash 锚点识别 retry 编辑并按 dbId 精确 UPDATE |

预处理器顺序建议为：

```json
[
  "VCPTavern",
  "ImageProcessor",
  "RAGDiaryPlugin",
  "OneRing",
  "ContextFoldingV2"
]
```

其中 `VCPTavern` 和 `ImageProcessor` 在主流程中有特殊提前调用，保留在顺序文件中主要用于表达完整链路。

---

## Agent 隔离与数据库设计

OneRing 的隔离主键来自系统触发语法中的 AgentName：

```text
[[OneRing::小克::Vchat]]
[[OneRing::小吉::Vmobile]]
```

即使两个客户端同时聊天，只要 AgentName 不同，就会写入不同数据库文件：

- `小克` → `Plugin/OneRing/data/小克.db`
- `小吉` → `Plugin/OneRing/data/小吉.db`

因此“小克上下文”和“小吉上下文”不会因为并发请求或不同前端同时在线而混库。frontendSource 只用于同一 Agent 内部的来源标注和跨端补充，不作为跨 Agent 共享边界。

每个 Agent 使用独立 SQLite 数据库：

```text
Plugin/OneRing/data/{AgentName}.db
```

核心表：

```sql
messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agentName TEXT NOT NULL,
  role TEXT NOT NULL,
  senderName TEXT,
  frontendSource TEXT,
  content TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  postContextHash TEXT
)
```

当前记录对象：

- `role=user`：真实用户、群聊成员、AA 通讯来源的发言。
- `role=assistant`：AI 最终回复，由底层响应 handler 异步回调入库。

---

## 消息来源判断

OneRing 的最重要工程点是消息来源判断，而不是复杂记忆算法。

处理顺序：

1. 从 user 块中剥离：

```text
[系统通知] ... [系统通知结束]
```

该块中间允许多行。

2. 如果剩余内容命中以下类型，则丢弃，不入库：

- `[系统提示...]`
- `[系统警告...]`
- `[系统指示...]`
- `by[Vchat群聊]`
- `现在轮到你{{VCPChatAgentName}}发言`
- `邀请xxx发言`

这些属于系统心跳、邀请或控制信息，不是真实发言。

3. 如果命中 AA 通讯标记：

```text
[Tips:这是一条来自AgentAssistant通讯中心 xxx 的联络...]
```

则将 `xxx` 识别为真实来源对象。

4. 如果命中群聊发言头：

```text
[莱恩的发言]:
[小克的发言]:
```

则提取发言人，并剥离头部标记。

5. 以上都没有命中，则视为普通用户发言，使用 `ONERING_USER_NAME` 作为 senderName。

---

## AI 块时间轴来源与尾部标记策略

OneRing 使用以下机器可读标记保存消息时间与来源：

```text
[OneRing通知:Ryan于2026-06-05 12:30:00发送于Vchat]
```

AI（`assistant`）块不追加或剥离正文尾标。OneRing 根据时间线元数据，紧跟其后插入独立的 `user` 伪系统提示块：

```text
assistant: AI 回复正文
user: [系统提示:][OneRing通知:上一条消息由小克于2026-06-05 12:30:00发送于Vchat]
```

**兼容性提醒：**独立通知可能形成连续的用户角色消息。要求严格角色交替的旧接口可能不兼容。旧配置中的 `tailTagPlacement` 不再生效。

普通用户消息仍使用末尾来源标记：

- 不污染消息开头，不干扰已有群聊/私聊来源识别。
- fuzzy diff 时可以直接剥离尾部标记。
- ContextFoldingV2 查询、哈希、向量化前可以统一净化该尾标。
- 同一正文即使时间戳不同，也能匹配到同一折叠缓存。
- 由于 AI 回复入库是异步数据库写入，无法回写前端历史，因此 OneRing 会在每次预处理时检查本次 post 内所有 `user/assistant` 历史块并恢复可信时间线来源。
- 对 `assistant` 块补标时，senderName 使用当前触发语法中的 AgentName；对 `user` 块补标时，仍走来源识别逻辑。
- 跨端补齐后的上下文会按 OneRing 尾标时间戳进行全局稳定排序；无尾标的当前轮消息排在已知历史之后。

---

## AI 回复入库

预消息处理器本身无法在执行时拿到 AI 最终回复，因此流式／非流式处理器返回整轮完成状态及聚合正文，由主请求流程通过统一交互结算器异步提交。

当前接入点：

- 流式：`modules/handlers/streamHandler.js`
- 非流式：`modules/handlers/nonStreamHandler.js`

调用逻辑是 fire-and-forget，但必须同时满足整轮上游有效和服务器响应发送完成：

```js
oneRingModule.recordAIResponseWithMeta(frozenMeta, aiText, { completed: true }).catch(...)
```

对于 VCP 工具循环，OneRing 不把每一段 AI 中间输出拆成多条 assistant 入库，而是将：

```text
AI -> 工具 -> AI -> 工具 -> AI
```

视为同一轮完整 assistant 回复，最终聚合为一条 assistant 记录写入对应 Agent 数据库。

流式和非流式 handler 只会把可见正文 `content` 交给 OneRing 入库；`reasoning_content` / 推理链只保留在响应日志结构中，不会进入 OneRing DB。

完成门禁与 VCPTavern 时间提交共用同一整轮结果：

- 正常完成且有正文、所有工具循环上游轮次有效、响应发送完成，才插入或更新 assistant。
- 空回复、纯推理重试耗尽、截断、上游错误、损坏流事件、取消、断连和工具循环上限不入库。
- 失败时只将当前 pending post turn 标为 aborted，不覆盖 retry 指向的旧成功正文，也不触发摘要生成。
- 上游连接失败、处理器抛错等提前退出路径同样进行失败结算。
- 同一请求只结算一次，处理器结果与发送完成事件的先后顺序不影响判断。
- 旧两参数记录入口保留兼容行为；主请求链路始终传入明确完成状态。其他调用方应传入第三参数，不能把正文非空当成完整性证明。
- 本门禁针对当前生成回复的最终回调；客户端传回的历史块及历史编辑同步仍沿用原有策略，不追溯删除旧记录。
- 发送完成是服务器传输层完成，不代表客户端已阅读；协议完成也不保证正文语义完整。

如果 OneRing 插件未加载或被禁用：

- `pluginManager.messagePreprocessors.get('OneRing')` 返回空。
- hook 直接跳过。
- 不会抛错，不会影响主响应链路。

预处理器启用/禁用需要服务器重启，因此无需为热重载竞态设计额外复杂逻辑。

---

## 全新短上下文策略

当同一 Agent + 同一前端的数据库为空，且本次 post 中 `user/assistant` 历史块数量很少（当前阈值为 `<= 4`）时，OneRing 会进入“全新短上下文”模式。

这类请求正是 OneRing 最有价值的场景：当前上下文很短、token 空间充足、插入历史垫片的风险低。因此策略不是“不补充”，而是进行保守补充：

- 先记录本次 post 中已经存在的真实 `user` / `assistant` 块。
- 从同一 Agent 的全局最近时间线中取其他前端的最近消息。
- 将这些历史垫片与当前 post 按 OneRing 时间戳全局归并排序。
- 无尾标的当前轮消息排在已知历史之后，不根据未知时间戳强行插入历史中间。
- 最后一条 user 仍会追加 OneRing 尾部标记。
- 后续 AI 最终回复仍由底层 Stream/NonStream hook 异步入库。

典型新会话形态：

```text
user
```

可能被补成：

```text
[来自其他前端的最近 user/assistant 垫片]
user
```

```text
user -> assistant -> user
```

可能被补成：

```text
[来自其他前端的较早 user/assistant 垫片] -> user -> assistant -> user
```

也就是说：全新短对话用于“接上统一时间线”；补入内容会按尾标时间稳定归并，避免跨端旧消息插到当前消息之后。

---

## Only 模式：只入库/只标记

使用方式一：直接写在主触发占位符中。

```text
[[OneRing::小克::Vchat::Only]]
```

使用方式二：主触发占位符固定不变，额外加入独立开关。

```text
[[OneRing::小克::Vchat]]
[[OneRing::Only]]
```

方式二适合日常操作：`[[OneRing::小克::Vchat]]` 长期保留，用户只需要增减 `[[OneRing::Only]]` 就能切换“只写库不追加”。

Only 模式适合“不希望 OneRing 改写上下文，只希望统一入库”的端：

- 不做跨端补充。
- 不做最近历史 top-up。
- 不做时间线重排追加。
- 仍替换系统提示词，用于响应 hook 识别 Agent/frontend。
- 仍为当前 post 的 `user/assistant` 补 OneRing 尾标。
- 以最终 post 中的同端 `user/assistant` 历史为真相，同步更新 DB。
- 对同端 retry / 编辑优先使用 post 快照 + `dbId` 精确更新；快照不足时回退 fuzzy diff。
- 对新增 `user` / `assistant` 补写入库。
- AI 最终回复仍由 Stream/NonStream hook 异步入库。

---

## Post 快照编辑识别

OneRing 会为每个 `Agent + frontendSource` 保存最近一次真实同端 post 的位置快照，用于专门处理“用户编辑旧上下文后点击 retry”的场景。

核心规则：

- 快照只记录当前前端真实带来的 `user/assistant` 块，不记录跨端补齐后插入的垫片。
- 快照按归一化后的 `role + contentHash` 做锚点对齐。
- 下一轮同来源 post 到来时，如果有足够完全一致锚点，就认为两个数组属于同一上下文推进/编辑链。
- 位置相同但 hash 变化的块会按旧快照中的 `dbId` 更新 `messages.content`。
- 编辑更新绝不修改原始 `timestamp`，避免时间线跳位。
- 快照默认只保留尾部 `20` 块，由 `ONERING_POST_SNAPSHOT_MAX_BLOCKS` 控制。

因此，如果上下文形态从：

```text
1 2 3 4 5 6 7
```

变成：

```text
1 2 3' 4 5 6' 7
```

只要锚点足够可靠，`3` 和 `6` 会被识别为编辑并按原 `dbId` UPDATE；即使 `3'` / `6'` 改动很小或完全重写，也不会再受 fuzzy 相似度上下限盲区影响。

---

## 最终输出去重

在返回上游模型之前，OneRing 会做一层相邻近重复去重：

- 只处理相邻且同 role 的 `user/user` 或 `assistant/assistant`。
- 默认相似度阈值为 `ONERING_OUTPUT_DEDUP_SIMILARITY=0.98`。
- 优先保留带 OneRing 尾标的消息。
- 两条都有尾标时保留更早 timestamp 的消息，保证时间线稳定。
- 该机制主要防止“当前上下文块 + DB 补齐块”在极端情况下几乎重复并相邻出现。

---

## 保守策略

OneRing 的原则是：宁可不补充，也绝不错误补充。

当前保守策略：

- `ONERING_MAX_UNKNOWN_RATIO` 控制未知消息比例。
- 未知比例 = `(角色错位/无法匹配块 + post 中 db 耗尽后的新增块) / post 总块数`。
- 当未知比例超过 `0.35` 时，认为历史无法可靠对齐，不做跨端补充。
- 全新或新 user 的短上下文（当前实现为 `<= 4` 个 user/assistant 块）进入短上下文补充策略，允许尝试从同 Agent 全局历史补充。
- fuzzy diff 不可靠时跳过跨端补充。
- 以最终 post 为基准，不强行改写用户实际发送的上下文。
- retry / 重新发送时，最近同前端 user 块高度相似则 UPDATE，避免重复 INSERT。

---

## 与 ContextFoldingV2 的协作

OneRing 在 ContextFoldingV2 之前执行，因此上下文折叠需要适配 OneRing 尾标。

当前已在 ContextFoldingV2 中对以下链路剥离 OneRing 尾标：

- assistant 候选块哈希
- assistant 候选块向量化
- 最新 user / assistant 上下文参考向量

这保证了同一正文不会因为尾部时间戳和前端来源不同而无法命中折叠缓存。

---

## 配置项

OneRing 的配置分为 **`OneRingConfig.json` 热加载配置** 与 **`config.env` 环境变量配置** 两层：

### 1. 热加载配置（`Plugin/OneRing/OneRingConfig.json`，修改即生效、无需重启）

> 注意：旧版的 `ONERING_ENABLED`、`ONERING_MAX_CONTEXT_BLOCKS`、`ONERING_TIME_INSERT` 已迁移至 `OneRingConfig.json`，**写在 `config.env` 中不会生效**。

| `OneRingConfig.json` 键名 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | OneRing 热总开关；实际触发仍依赖系统提示词中的 `[[OneRing::Agent::Frontend]]` 或 `[[OneRing::Agent::Frontend::Only]]`（独立 `[[OneRing::Only]]` 仅作为模式开关，不单独触发）。 |
| `maxContextBlocks` | `10` | 跨端补齐允许插入的最大上下文块数，避免过度消耗 Token。 |
| `timeInsert` | `true` | 是否允许按时间戳夹缝插入跨端消息；设为 `false` 时仅关闭夹缝插入，最近历史补齐仍由 `ONERING_ALLOW_CONTEXT_PATCH` 控制。 |
| `asyncOnlyMode` | `true` | Only 模式下是否先完成上游预处理、再将 SQLite 入库放到后台异步执行。 |

### 2. 环境变量配置（`Plugin/OneRing/config.env` 或根 `config.env`，已登记于 `configSchema`）

```env
ONERING_USER_NAME=Ryan
ONERING_ALLOW_CONTEXT_PATCH=true
ONERING_RECORD_ONLY=false
ONERING_MAX_UNKNOWN_RATIO=0.35
ONERING_DEDUP_SIMILARITY=0.92
ONERING_POST_SNAPSHOT_MAX_BLOCKS=20
ONERING_OUTPUT_DEDUP_SIMILARITY=0.98
ONERING_MAX_DB_RECORDS=100
ONERING_MEMO_FALLBACK_MESSAGE_COUNT=30
```

说明：

- `ONERING_USER_NAME` 为无特殊前缀的普通 user 发言标记名；留空时默认继承主配置 `VarUser`（仍未设置时回退 `Ryan`）。
- `ONERING_ALLOW_CONTEXT_PATCH=false` 会关闭普通模式下的跨端补齐。
- `ONERING_RECORD_ONLY` 保留为兼容配置；推荐使用显式 `::Only` 或独立 `[[OneRing::Only]]` 模式表达“只入库不追加”。
- `ONERING_MAX_UNKNOWN_RATIO` 控制未知消息比例上限（默认 `0.35`），超过则跳过跨端补充。
- `ONERING_DEDUP_SIMILARITY` 用于 retry、编辑、重复发送判断（默认 `0.92`）。
- `ONERING_POST_SNAPSHOT_MAX_BLOCKS` 控制每个 Agent/frontend 保存的 post 快照尾部窗口大小，默认 `20`。
- `ONERING_OUTPUT_DEDUP_SIMILARITY` 控制最终输出相邻同 role 近重复去重阈值，默认 `0.98`。
- `ONERING_MAX_DB_RECORDS` 控制每个 Agent 的 SQLite 消息保留上限（默认 `100`，`<=0` 表示不限制）。
- `ONERING_MEMO_FALLBACK_MESSAGE_COUNT` 控制 `OneRingMemo` 在时间窗口内消息不足时回退读取的最近消息条数（默认 `30`）。

---

## 未来方向

OneRing 当前是一个可运行的最小骨架，但它真正的价值在未来：

1. 更强的 fuzzy diff 模块  
   当前 `OneRingFuzzy.js` 独立出来，后续可以替换为更强的序列对齐、语义 embedding 或混合 diff。

2. 跨端时间线补全  
   当 Vchat、Vmobile、AA 通讯等多个前端形成同一 Agent 的时间线后，OneRing 可以在安全阈值内补入缺失对话片段。

3. 上下文折叠前的统一叙事整理  
   OneRing 负责构建事实时间线，ContextFoldingV2 负责压缩远端低相关内容，两者形成分层上下文治理。

4. 唯一 Agent 的长期连续人格  
   当所有入口都写入同一 Agent 账本后，Agent 不再被前端割裂，而是拥有一条完整的、可追踪的、跨端一致的生命线。

OneRing 的目标不是让上下文更长，而是让上下文第一次真正成为“同一个上下文”。