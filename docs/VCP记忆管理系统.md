# VCP 记忆管理系统

> 本文面向 VCPToolBox 使用者、Agent 配置者和插件开发者，说明当前记忆系统的分层、写入方式、检索入口、占位符语法与部署边界。
>
> 涉及底层数学推导、N-API 接口和存储格式细节时，请配合下方专项技术手册查阅。

---

## 1. 文档定位与事实来源

VCP 的“记忆”是由多种时间尺度、数据来源和检索方式协同组成的立体系统：

- **日记文件（`dailynote/`）** 负责持久化 Agent 的经历、项目进展和结构化知识。
- **`RAGDiaryPlugin`** 负责把相关日记片段、冷知识库切片与 `[[VCP元思考V3]]` 动态认知罗盘自动注入模型上下文。
- **`KnowledgeBaseManager`** 与 **`rust-vexus-lite`** 负责热记忆的原生监听、单写者 SQLite 存储、双曲扭曲场与 RiverMemo V5 拓扑检索。
- **Vexus 原生冷知识库（`modules/nativeColdKnowledge.js`）** 负责百科、手册、论文和大型静态资料的独立双曲检索。
- **`LightMemo`、`DailyNoteSearcher`、`DeepMemo`、`TopicMemo`** 允许 Agent 按语义、脉络或字面正则主动发起回忆与核查。
- **`RiverFix`** 维护共享局部关系见证，精确校准父子概念的属门授权。
- **`OneRing` 与 `OneRingMemo`** 负责跨窗口、跨前端的近期对话连续性。
- **`VCPTimeLine`** 负责月级到多年级的长期阶段概览与按需展开。
- **`POST /v1/memory/search`** 将同源浪潮召回能力安全开放给 Claude Code、Codex CLI 等外部 Agent 宿主。
- **`AgentDream`** 提供可选启用的离线联想与记忆重构流程。

本文采用以下状态定义：

| 状态 | 含义 |
|---|---|
| 默认启用 | 仓库当前存在有效插件清单，满足配置后会由主服务加载 |
| 可选启用 | 功能实现完整，但以 `.json.block` 或环境变量门禁形态分发，需要用户配置后启用 |
| 外部/分布式 | 工具协议由 VCPToolBox 使用，实现位于 VCPChat、分布式节点或配套前端 |
| 历史名称 | 旧文档或旧知识切片中的名称，当前已退役或由新入口接管 |

专项技术手册：

- 系统架构概览：[`./MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md)
- RiverMemo V5 / Topology V3 与 V6.1 路线态 $\Omega$：[`./RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md)
- MetaThinking V3 纯张量三体元思考引擎：[`./META_THINKING_V3.md`](./META_THINKING_V3.md)
- Rust Vexus-Lite 向量与双曲引擎：[`./RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md)
- Vexus 原生冷知识库：[`./TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md)
- ContextBridge v1.4 插件共享接口：[`./CONTEXT_BRIDGE.md`](./CONTEXT_BRIDGE.md)
- 记忆检索 HTTP 接口与外部被动召回 Hook：[`./MEMORY_SEARCH_HOOK.md`](./MEMORY_SEARCH_HOOK.md)
- 日记批量 Tag 处理工具：[`./DIARY_TAG_BATCH_PROCESSOR.md`](./DIARY_TAG_BATCH_PROCESSOR.md)
- TagMemo V9.1 浪潮传播理论演进：[`./TagMemo_Wave_Algorithm_Deep_Dive.md`](./TagMemo_Wave_Algorithm_Deep_Dive.md)
- 全局参数与调优配置：[`./CONFIGURATION.md`](./CONFIGURATION.md)
- 运维排障：[`./OPERATIONS.md`](./OPERATIONS.md)

---

## 2. 记忆层级总览

| 记忆层 | 典型时间尺度 | 数据来源 | 主要入口 | 核心用途 |
|---|---:|---|---|---|
| 当前聊天窗口 | 当前会话 | 请求上下文 | 原生消息 | 保留正在进行的对话 |
| MetaThinking V3 | 当前单轮（阅后即焚） | `dailynote/*簇/` + 同轮观测 | `[[VCP元思考V3]]` | 注入一行三体动态认知罗盘，引导深钻与跨界思奇 |
| OneRing | 跨窗口的近期原始消息 | OneRing SQLite | `[[OneRing::Agent::Frontend]]` | 补齐跨端近期上下文 |
| OneRingMemo | 1–7 天 | OneRing 消息摘要 | `[[OneRingMemo::Agent]]` | 压缩近期客观事件线 |
| VCPTimeLine | 月至多年 | 日记月度归纳 | `[[VCPTimeLine::Agent]]` 等 | 长期阶段概览与按月展开 |
| 热记忆日记 | 长期或永久 | `dailynote/` + `knowledge_base.sqlite` | 日记占位符、`LightMemo`、`DailyNoteSearcher` | 经历、关系、反思、项目状态与因果支流 |
| Vexus 原生冷知识库 | 长期稳定资料 | `knowledge/` + `VectorStoreTDB/` | 知识库占位符、`LightMemo`、`DailyNoteSearcher` | 百科、手册、论文、规范等静态事实资料 |
| 历史聊天库 | 长期聊天历史 | VCPChat / 分布式侧 | `DeepMemo`、`TopicMemo` | 精确回查原始聊天记录与完整话题楼层 |

分层协同准则：

1. 当前窗口保存正在发生的原始对话；`[[VCP元思考V3]]` 提供每轮实时重算、不写历史的思维方向标。
2. `OneRing` 系列负责短期跨端连续性；`VCPTimeLine` 负责月度宏观阶段脉络。
3. 热日记 RAG 默认通过 **RiverMemo V5** 按当前语境语义与标签河网召回细粒度经历。
4. Vexus 原生冷知识库负责大规模静态事实检索，不进入热记忆的 Tag 共现拓扑。
5. `DeepMemo` 与 `TopicMemo` 负责回查原始对话信源，与整理后的日记知识互补。

### 2.1 核心范式：有限资源下的主动上下文

传统记忆 Agent 的基本句式是“我意识到需要回忆，于是发起一次工具查询”；VCP 的基本句式则是：

> 在意识到自己需要回忆之前，相关过去已经参与了正在形成的想法。

被动日记占位符把记忆检索置于模型形成本轮回答之前：当前多轮语境先塑造查询场，相关日记支流随之进入模型可见视野，模型在这些过往经历的共同在场下理解、思考与回应。VCP 构造的是有限 Token、有限 $K$ 与有限算力预算下的**主动上下文**：

\[
\boxed{
\text{过去根据现在的形状，自动进入视野}
}
\]

主题门控、动态 $K$、RiverMemo V5 双曲拓扑、外部 Rerank/JEV 精排与 `Truncate` 共同决定哪些过去此刻有资格进入视野；而当 Agent 已经明确知道需要核查哪条事实、哪段源码日志或哪场历史对话时，再调用 `LightMemo`、`DailyNoteSearcher`、`DeepMemo` 或 `TopicMemo` 定向补证。

---

## 3. 创建、更新、整理与校准日记

### 3.1 `DailyNote`：统一创建与局部更新入口

现行日记写入常驻服务插件为 [`Plugin/DailyNote/dailynote.js`](../Plugin/DailyNote/dailynote.js)，所有写入通过单一 FIFO 队列与 `KnowledgeBaseManager` 协调，支持两条核心命令：

- **`create`**：创建新日记（支持独立 `folder`、`maid`、`Date`、`fileName`、`Content`、`Tag` 与 `preserveFileUrls`）。
- **`update`**：在指定 `folder` 或 `maid` 前缀目录（可选配 `fileName` 子串筛选）内将唯一命中的 `target` 原文替换为 `replace`。`target` 至少包含一个非空白字符。少于 15 个字符时逐字匹配，区分大小写、空白和标点。达到 15 个字符时也会统计宽松匹配。

创建示例：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」DailyNote「末」,
command:「始」create「末」,
folder:「始」小克的知识「末」,
maid:「始」小克「末」,
Date:「始」2026-12-21「末」,
fileName:「始」记忆系统修订「末」,
Content:「始」[14:30] 完成了 VCP 记忆系统与双曲 Vexus 架构手册的同源对齐。
Tag: VCPToolBox, 记忆系统, RiverMemo, 双曲几何「末」
<<<[END_TOOL_REQUEST]>>>
```

更新示例：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」DailyNote「末」,
command:「始」update「末」,
folder:「始」小克的知识「末」,
maid:「始」小克「末」,
fileName:「始」记忆系统修订「末」,
target:「始」完成了 VCP 记忆系统与双曲 Vexus 架构手册的同源对齐。「末」,
replace:「始」完成了 VCP 记忆系统、双曲 Vexus 与原生冷库集群手册的全景对齐。「末」
<<<[END_TOOL_REQUEST]>>>
```

### 3.2 推荐日记格式与末尾 `Tag:` 纪律

热记忆摄取管线（[`modules/knowledgeBase/textPreprocessor.js`](../modules/knowledgeBase/textPreprocessor.js)）**严格只从文档末尾连续的 `Tag:` 行反向提取标签**，遇到最后一行非 `Tag:` 正文即停止，避免正文代码示例中的 `Tag:` 被误解析。建议每篇日记遵循：

```markdown
[2026-12-21] - 小克

[14:30] 完成 VCP 记忆管理文档重构，统一了双曲热记忆、Vexus 原生冷知识库、主动回忆和时间线系统的边界。

Tag: VCPToolBox, 记忆系统, RiverMemo, Vexus冷知识库
```

高质量 Tag 规范：

- 使用半角逗号加空格分隔（`Tag: 专名锚点, 核心机制, 领域原语`），单个中文标签不超过 20 字，非中文标签不超过 40 字符，单篇上限 50 个。
- 避免写入纯日期字符串（摄取器会自动过滤日期型标签）、整句口语或同义词堆砌。
- 对历史存量缺失或标点不规范的日记，可使用离线批量修复脚本 [`./DIARY_TAG_BATCH_PROCESSOR.md`](./DIARY_TAG_BATCH_PROCESSOR.md)。

### 3.3 先看见过去，再续写 Tag 河流

要让 Agent 编织长期连贯的“Tag 之河”，写入新日记前应让 Agent 有机会通过被动日记本占位符看见相关旧日记：

\[
\text{当前语境}
\rightarrow
\text{相关旧日记进入上下文}
\rightarrow
\text{AI 在旧记忆参与下形成理解}
\rightarrow
\text{写入新日记与延续性 Tag}
\rightarrow
\text{SQLite 与双曲场同步}
\rightarrow
\text{未来再次唤醒}
\]

看见旧记忆后落笔，能够自然延续已稳定的实体名与项目概念名，并在正文中写清“延续、转折、修正或收官”的叙事脉络，使文件内有序 Tag 共现真正反映长期因果拓扑。

### 3.4 `DailyNoteManager`：按期检索、筛选、合并与归档

[`Plugin/DailyNoteManager/daily-note-manager.js`](../Plugin/DailyNoteManager/daily-note-manager.js) 提供四项批量维护指令：

| 命令 | 作用 |
|---|---|
| `list` | 按 `folder` 与 `startDate` / `endDate` 列出日记全文；可选传 `jevprompt` 让 JEV 服务并发筛选符合特定条件的日记 |
| `organize` | 将多篇源日记合并写入一篇结构化新日记，并把原文件移入 `已整理` 归档目录（享迁移墓碑向量复用保护） |
| `archive` | 仅将 `urls` 指定的日记移入 `已整理` 目录，不生成合并新篇 |
| `associate` | 以一篇或多篇日记相对路径为种子，底层调用 RiverMemo Topology V3 跨文件夹发现关联记忆 |

### 3.5 `RiverFix`：有符号局部归属见证维护

当特定专名与上位概念之间需要显式补充归属证据（正边，如具体车型归属某车企），或需要切断表面字面相似造成的跨属误授权（负边，如手机系列在查询汽车焦点时撤销自然属门）时，可通过 [`Plugin/RiverFix/`](../Plugin/RiverFix/plugin-manifest.json) 维护 `dailynote/RiverFix/` 下的共享关系文件：

- **关系语法**：文档包含 `Title:`、可选 `Reason:` 以及若干 `Link: 源 → 目标 [权重]`（或双向 `↔`，权重范围 `[-1, 2]`，`0` 表示停用）。
- **乐观并发与双重验证发布**：修改或删除需传入 `Read` 返回的 `expectedHash`；变更落盘后依次执行 `Refresh`（冻结候选快照并可选 `fill=true` 补齐目标向量）$\rightarrow$ `Probe`（同池排名与属门证人对照）与 `Search`（候选图正文核验）获取授权 `ticket` $\rightarrow$ `Apply(candidate, ticket, confirm: true)` 原子发布新代次，无需重训主传输图即可在读出期生效。

### 3.6 多模态附件

日记正文可记录受支持的 HTTP/HTTPS、`file://`（`DailyNote create` 支持 `preserveFileUrls: true` 原样保留定位符）或本地媒体链接。后续召回时若占位符挂载了 `::Base64Memo` 且当前模型支持对应模态，系统会按大小与数量上限提取附件注入多模态消息。

---

## 4. 被动记忆：四类日记本占位符

`RAGDiaryPlugin` 支持四类热日记入口，按“是否先过主题相似度门控”与“返回文件全文还是检索切片”正交划分：

| 语法 | 主题门控 | 返回粒度 | 执行管线 |
|---|---:|---|---|
| `{{角色日记本}}` | 否 | 文件全文 | `DirectDiaryTextProcessor` 纯文本快速路径（零 Embedding 开销） |
| `<<角色日记本>>` | 是 | 文件全文 | 门控通过后复用纯文本文件筛选管线 |
| `[[角色日记本]]` | 否 | 相关切片 | RiverMemo V5 原生双曲拓扑 RAG 管线 |
| `《《角色日记本》》` | 是 | 相关切片 | 门控通过后进入 RiverMemo V5 原生双曲拓扑 RAG 管线 |

### 4.1 `{{角色日记本}}` 与 `<<角色日记本>>`：纯文本全文引入

```text
{{小克日记本::Last5}}
{{小克日记本::Random3}}
{{小克日记本::BM25::Last30}}
<<VCP开发进度日记本::BM25+::Last50>>
```

- `::LastN`：按文件修改时间读取最近 $N$ 个文件（省略 $N$ 默认 10）。
- `::RandomN`：随机抽取 $N$ 个文件（省略 $N$ 默认 1）。
- `::BM25` / `::BM25+`：在最近候选文件的底部 `Tag:` 行（`::BM25`）或全文正文（`::BM25+`）上执行 BM25 匹配。
- `<<>>` 先用当前对话查询向量比对日记本主题向量（可在 `rag_tags.json` 配置每本阈值与描述），达标后再按上述后缀读取全文。

### 4.2 `[[角色日记本]]`、`《《角色日记本》》` 与 `|` 联合检索

```text
[[小克日记本]]
[[小克日记本:1.5::RiverMemo::Rerank+0.7::Truncate0.4]]
《《物理|哲学|工程日记本:1.2::RiverMemo::Jev::Associate》》
```

- 名称后的 `:数字` 为动态 $K$ 倍率；`|` 支持在单次请求中组建跨多本日记的**请求级虚拟联合作用域**（共享一次 RiverMemo 观测与全局 Top-$K$ 竞争，不复制底层存储）。
- 现行热日记 `[[]]` 与 `《《》》` **默认且统一运行 RiverMemo V5 原生双曲拓扑管线**（写或不写 `::RiverMemo` 均启用 V5；当双曲观测尚未初始化完成时自动回退至全局双曲纯 ANN `warped_ann`）。

---

## 5. RAG 修饰符与元思考罗盘

### 5.1 修饰符兼容性总表

| 修饰符 | `{{}}` / `<<>>` | `[[]]` / `《《》》` 热日记 | `[[]]` / `《《》》` 冷知识库 | 作用简述 |
|---|---:|---:|---:|---|
| `::LastN` / `::RandomN` | ✅ | — | — | 纯文本模式按时间或随机取全文 |
| `::BM25` / `::BM25+` | ✅ 筛全文 | ✅ 稀疏文件候选注入 | ✅ 优化查询词 | 热日记区分 Tag 行与正文；冷库均面向切片正文 |
| `::RoleValve@...` | ✅ | ✅ | — | 按当前会话各角色消息条数条件开关 |
| `::Time` | — | ✅ | — | 解析自然语言时间范围并按比例混入时间路召回 |
| `::Group` | — | ✅ | — | 激活 `SemanticGroupEditor` 维护的语义词元组增强查询 |
| `::RiverMemo` | — | ✅（默认生产引擎） | — | RiverMemo V5 双曲召回 + Tag 河网双场 + Topology V3/V6.1 读出 |
| `::Rerank` / `::Rerank+` | — | ✅ | ✅ | 外部 Reranker 重排或 RRF 排位融合（如 `::Rerank+0.7`） |
| `::Jev` / `::Jev:Preset` | — | ✅ | — | 使用 JEV 决策模型执行叙事相关性精排或 `+alpha` 融合 |
| `::TimeDecay` | — | ✅ | — | 按半衰期对旧记忆分数施加平滑衰减（如 `::TimeDecay30/0.5/白名单`） |
| `::TruncateX` | — | ✅ | ✅ | 按最终得分执行硬阈值过滤（如 `::Truncate0.4`） |
| `::Expand` | — | ✅ | ✅ | 命中切片后展开所属父文档全文并按路径去重 |
| `::Associate` | — | ✅ | — | 以主召回切片为种子执行跨种子拓扑联想共现发现 |
| `::Base64Memo` | — | ✅ | — | 提取召回正文中的受支持媒体附件并以多模态块注入 |
| `::AIMemo` / `::AIMemo+` | — | ✅（需许可开关） | — | 由摘要模型通读整本（`AIMemo`）或精炼 $5\times K$ 检索候选（`AIMemo+`） |

> **退役提示**：历史 `::TagMemo` 与 `::TagMemo+` 占位符后缀已在 `RAGDiaryPlugin` 中正式退役（继续书写会抛出 `TAGMEMO_RETRIEVAL_RETIRED`），请统一使用 `::RiverMemo`。

### 5.2 RiverMemo V5：双曲几何与 Topology V3/V6.1 统一动力学引擎

RiverMemo V5 在 Rust 原生层一气呵成完成候选召回、Tag 河网感应与结构化精排（完整数学方程见 [`./RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md)）：

\[
\text{全局双曲 Chunk 候选 + 双曲 Tag 残差金字塔}
\rightarrow
\text{有界脉冲与动态虫洞}
\rightarrow
\text{局部/迁移双标量场}
\rightarrow
\text{属门校准 + 路线态 }\Omega_e\text{ 查询运输 + }\Omega\text{ 有界拓扑评分}
\]

核心工程特性：

- **显式权限域下推**：严格限制在占位符声明的日记本、时间与允许文件集合内检索，不越权读取未挂载目录。
- **有界非负拓扑奖励**：路径质量 $P(c)$ 与图/Hop-1 代理互补证据 $G(c)$ 共享默认上限 $C_T = 0.08$，并受全网可观测性 $\Omega^\gamma$ 门控；河网稀疏或坍缩时不强行扭曲基础语义分。
- **并行无锁精排**：搭配 `::Rerank+` 时，原生检索与外部 HTTP Reranker 并行运行，HTTP 阶段不占用任何 SQLite 连接锁。

### 5.3 `[[VCP元思考V3]]`：纯张量三体动态认知罗盘

在系统提示词（或思忆托盘）中并排挂载 `[[VCP元思考V3]]`，可在每轮最新用户发言正上方注入一行不到 40 Token 的高奇异值纯符号认知公式（详见 [`./META_THINKING_V3.md`](./META_THINKING_V3.md)）：

```text
[[我的日记本::RiverMemo::Rerank+]]
[[VCP元思考V3]]
[[VCP元思考V3:希夷星池簇|工程星池簇]]
```

输出形态示例：

```text
$$势陷[∂星1  ∧  ∇星2]_φ  ⊢  思奇 σ_∞(星3 ⊖ φ  | ℳ)  ∥ ⊘(∂_2)  →_{τ,x} ?$$
```

- **同轮零双跑协同**：高载荷正题下，V3 直接共享同轮 RiverMemo V5 的 Rust 观测句柄、河网形态（`↦ / ⊢ / ⇝`）以及裁剪后真正送入模型眼前的可见日记足迹；当某篇暗流个人记忆在星池边缘翻盘点亮思奇星时，自动亮起 `| ℳ`。
- **阅后即焚与防闲聊污染**：遇到寒暄、附和或技术夸赞时自动切断外侧日记桥防带偏；注入消息由全栈协议隔离，永不写入历史账本或污染下一轮向量。
- **星池目录约定**：自定义星池目录名统一以 `簇` 结尾（如 `dailynote/希夷星池簇/`、`dailynote/工程星池簇/`），一星一独立 `.md` 文件。

---

## 6. Vexus 原生冷知识库占位符

冷知识库文档存放在 `knowledge/<库名>/` 下，由 [`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js) 与 Rust `VexusColdKnowledge` 管理（完整说明见 [`./TDB_COLD_KNOWLEDGE_BASE.md`](./TDB_COLD_KNOWLEDGE_BASE.md)）。启用 `TDB_KNOWLEDGE_ENABLED=true` 后支持：

```text
[[VCP开发文档知识库]]
《《业务规则知识库:6::BM25::Rerank+0.7》》
[[产品文档|运维手册|接口规范知识库:8::Rerank+::Truncate0.35::Expand]]
```

关键边界：

- 每个冷库在活动代目录下拥有独立的 SQLite 文件与 2-bit 双曲扭曲场快照，当冷热库共享同一嵌入模型签名时直接复用本轮查询向量，零重复 Embedding 开销。
- 支持 `:K`、`::BM25` / `::BM25+`、`::Rerank` / `::Rerank+`、`::TruncateX`、`::Expand` 与 `|` 多库联合；不参与热记忆的 RiverMemo 标签拓扑、`::Time` 或 `::Associate`。
- 若冷知识库未启用，占位符会被安全清空，不会将原始语法泄露给模型。

---

## 7. 主动回忆工具与外部检索接口

### 7.1 `LightMemo`（v1.8.0）：语义检索、V 脉络调查与六轨实验

[`Plugin/LightMemo/`](../Plugin/LightMemo/plugin-manifest.json) 提供三种主动检索工作模式：

1. **常规语义检索（`SearchRAG`，默认模式）**：默认 `enginemode="rivermemo"` 运行原生双曲 RiverMemo V5（`tag_boost` 为 `0~1` 数值，默认 `0.5`；亦可选 `enginemode="knn"` 运行纯双曲 ANN，或配 `jev=true` / `rerank=true` / `aimemo=true`）：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」LightMemo「末」,
folder:「始」VCP开发「末」,
query:「始」[2026-10-01~2026-12-21] 双曲扭曲场与增量侧车的同步机制「末」,
k:「始」5「末」,
bm25:「始」true「末」,
tag_boost:「始」0.6「末」
<<<[END_TOOL_REQUEST]>>>
```

2. **V 脉络深度调查（`command="investigate"`）**：面向跨时间演进、改名、纠偏或多阶段事件链。支持主 `query` 加最多 8 条带权重 `subqueries`，通过多波次 RiverMemo 探测、MAD 统计前沿筛查与 JEV `include`/`expand` 双概率审阅，在 `tokenBudget`（默认 `12000`–`32000`，上限 `200000`）内按**真实记录时间升序**输出完整原文证据链（同时开放管理端异步任务路由 `/v1/memory/threads`）：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」LightMemo「末」,
command:「始」investigate「末」,
query:「始」热记忆存储从双驱动迁移到 Rust 单写者的完整演进「末」,
subqueries:「始」[{"text":"双槽代际索引与 SQL 背书","weight":0.8},{"text":"双曲 Chunk 场与侧车","weight":0.7}]「末」,
folder:「始」VCP开发|架构审计「末」,
tokenBudget:「始」16000「末」
<<<[END_TOOL_REQUEST]>>>
```

3. **六轨召回对比实验室（`command="memory_ab"`）**：在同一请求内并行对比旧 TDB-SM 余弦、外部 Rerank、JEV、RiverMemo V3/4、双曲 Chunk 纯 ANN 与生产双曲 RiverMemo V5，支持 `ab_details=true` 输出完整数学诊断与有序 Tag 链。

4. **冷知识库分流**：在 `query` 前缀写入 `[知识库]` 或 `[知识库:库名1,库名2]`（或传 `knowledge_base` 参数），自动分流至 Vexus 原生冷知识库。

### 7.2 `DailyNoteSearcher`：Rust 极速字面、正则与 BM25 搜索

[`Plugin/DailyNoteSearcher/`](../Plugin/DailyNoteSearcher/plugin-manifest.json) 以本地常驻 Rust HTTP 服务提供毫秒级精确核查：

- **`mode="text"`（默认）**：支持单关键词 `query`、多词 AND 数组 `queries`、Rust 正则 `is_regex=true`、全词匹配、跨文件夹词频统计以及 `return_mode`（`full` 全文 / `window` 关键词前后窗口 / `paragraph` 自然段去重）。
- **`mode="bm25"`**：在指定 `folder` 的最近 `bm25_limit` 篇文件上按正文（`bm25_search_mode="body"`）或底部标签行（`"tag"`）执行相关性排序。
- **冷热通吃**：默认 `root_path="dailynote"`；传入 `root_path="knowledge"` 即可直接搜索冷知识库源文档。

### 7.3 `DeepMemo`、`TopicMemo` 与 `SemanticGroupEditor`

- **`DeepMemo`**：通常由 VCPChat 或分布式节点提供，基于 Rust/Tantivy 检索历史原始聊天记录，支持精确短语 `"..."`、正向权重 `(词:1.5)`、负向排除 `[词]`、OR `{A|B}` 与时间过滤 `@30d`。
- **`TopicMemo`**：VCPChat 话题级历史工具，适合在 `LightMemo` 或 `DeepMemo` 定位线索后按话题 ID 精读完整原始对话上下文。
- **`SemanticGroupEditor`**：查询与维护 `::Group` 消费的语义词元组（`QueryGroups` / `UpdateGroups`），用于绑定项目黑话与跨领域固定搭配。

### 7.4 只读 HTTP 记忆接口与外部 Agent 被动召回 Hook

通过配置 `MEMORY_READ_GRANTS`（只保存高熵只读令牌的 SHA-256 摘要及其授权日记库白名单），VCPToolBox 可暴露 `POST /v1/memory/search` 接口。配合零依赖脚本 [`scripts/vcp-memory-recall-hook.js`](../scripts/vcp-memory-recall-hook.js)，可将同源 RiverMemo V5 召回与 `[[VCP元思考V3]]` 挂载到 Claude Code 或 Codex CLI 的 `UserPromptSubmit` 钩子中，实现外部终端编码时的无感被动回忆。接入步骤详见 [`./MEMORY_SEARCH_HOOK.md`](./MEMORY_SEARCH_HOOK.md)。

---

## 8. 热记忆底层架构速览

`KnowledgeBaseManager` 与 `rust-vexus-lite` 共同维护热记忆生命周期（架构深潜见 [`./MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md) 与 [`./RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md)）：

1. **Runtime 托管原生监听**：Rust `notify` 线程对每个路径维护单调递增 `generation` 与元数据稳定采样，启动与事件队列溢出时自动与数据库已索引路径快照对账。
2. **Rust 单写者 SQLite 真源**：中央库 `VectorStore/knowledge_base.sqlite` 由 Rust `SqliteStorageEngine` 的单一 Write Actor 串行写入、Read Pool 并发只读；所有原始 FP32 向量与有序 `file_tags` 均以此为准。
3. **双槽代际 `.vec` 与双曲扭曲场**：分日记本与全局 Tag 索引使用经 SQL 背书的 `_a.vec` / `_b.vec` 双槽基线与空闲 TTL 自动卸载；RiverMemo V5 使用全局双曲 Chunk 场（`.vcpwc` + `.vcpwi` 增量侧车）、双曲 Tag 场（`.vcpwf`）与 AGS 双尺度统一几何。
4. **渐进可见与换代重训**：日常增删改文件经微批摄取后立即可被双曲检索同步感知（无需每次重训几何场）；当唯一变更 Tag 累计达基线 `1%` 或管理员在面板点击主动全量训练时，后台统一刷新 AGS 几何、CSR 传输图与双曲场快照。

---

## 9. `OneRing`、`OneRingMemo` 与 `VCPTimeLine`

### 9.1 `OneRing` 与 `OneRingMemo`

- **`[[OneRing::小克::VCPChat]]`**：为每个 Agent 维护跨前端近期消息账本，按保守锚点对齐原则补齐跨窗口对话（加 `::Only` 则仅记录不注入）。
- **`[[OneRingMemo::小克]]`**：后台异步将近期 1–7 天 `OneRing` 对话压缩为客观事件摘要，生成期间继续服务上一份完整快照，完成后原子替换。

### 9.2 `VCPTimeLine`：月度时间线三态入口

[`Plugin/VCPTimeLine/`](../Plugin/VCPTimeLine/plugin-manifest.json) 将 Agent 日记按月归纳为 `dailynote/<Agent>timeline/YYYY-MM.md` 与一句话月摘要，通过 `ContextBridge` 复用原生检索，提供三种精细化占位符：

```text
[[VCPTimeLine::小克:2:0.5]]         # 注入全部月份一句话总览 + 展开最多 2 篇相关度 >= 0.5 的完整月度时间线
[[VCPTimeLineSummary::小克]]        # 仅注入全部月份的一句话总览（极省 Token）
[[VCPTimeLineRecall::小克:2:0.5]]   # 仅按当前语义注入展开的完整月份详情
```

---

## 10. `AgentDream`：可选离线梦系统

`Plugin/AgentDream/` 提供基于记忆种子的离线联想、梦境叙事生成与整理建议能力，默认以 `plugin-manifest.json.block` 关闭分发以避免自动消耗模型额度。启用前请阅读设计说明 [`./施工图/插件平台与安全审计/AgentDream.md`](./施工图/插件平台与安全审计/AgentDream.md)，核对插件级 `config.env.example` 并保持梦操作建议的人工审批边界。

---

## 11. 提示词收纳箱与静态折叠

`ToolboxManager` 支持通过语义折叠按需展开工具说明（如 `{{VCPFileToolBox}}`、`{{VCPMemoToolBox}}`、`{{VCPMediaToolBox}}`、`{{VCPSearchToolBox}}`），并可通过 `[[VCPStaticFold::Auto]]`、`[[VCPStaticFold::Lite]]` 或 `[[VCPStaticFold::Full]]` 控制静态插件折叠块的展开策略。

---

## 12. 推荐生产配置组合

### 12.1 主力深度思考与长期伴生 Agent

```text
[[OneRing::小克::VCPChat]]
[[OneRingMemo::小克]]
[[VCPTimeLine::小克:2:0.5]]
《《小克日记本::RiverMemo::Rerank+::Truncate0.4》》
[[VCP元思考V3]]
```

### 12.2 垂直工程研发与专业知识 Agent

```text
《《项目经验|架构审计日记本:1.2::RiverMemo::Rerank+::Truncate0.42》》
《《产品文档|接口规范|运维手册知识库:6::BM25::Rerank+0.7::Truncate0.38》》
[[VCP元思考V3:工程星池簇]]
```

---

## 13. 运维排障与历史迁移对照

### 13.1 常见排障顺序

1. **新写入内容未召回**：确认文件位于 `dailynote/<日记本>/` 或 `knowledge/<知识库>/` 一级子目录、扩展名在白名单内、未被 `IGNORE_FOLDERS` / `IGNORE_PREFIXES` 排除，且服务器日志已输出微批摄取完成。
2. **RiverMemo 拓扑奖励偏低或 $\Omega$ 处于 `collapsed`**：检查日记末尾是否具有规范半角逗号 `Tag:` 行、是否存在严重同义词漂移，必要时在管理面板运行 **Tag 一致性预览与修复**（`/api/admin/rag-tag-consistency/*`）及 **主动全量重训**（`/api/admin/rag-active-full-training`）。
3. **属门边界个例偏差**：使用 `RiverFix` 编写正/负局部关系边，通过 `Probe` 观察 `genusGate` 与候选排名变化后发布覆盖代。

### 13.2 历史名称与现行方案迁移对照表

| 历史名称或旧配置写法 | 现行标准方案 |
|---|---|
| `::TagMemo` / `::TagMemo+` 占位符后缀 | 已退役（抛出 `TAGMEMO_RETRIEVAL_RETIRED`）；统一迁移为 `::RiverMemo` |
| `LightMemo` `tag_boost: "0.6+"` | `+` 后缀已退役；直接传 `0~1` 数值（如 `tag_boost: 0.6`），默认运行 RiverMemo V5 |
| 旧版日记写入/编辑独立插件名 | 统一使用 `DailyNote` 插件的 `create` 与 `update` 命令 |
| `SGManager` | 现行插件名为 `SemanticGroupEditor` |
| `MeshMemo` | 独立插件已合并退役；使用 `LightMemo`（`SearchRAG` / `investigate`）与 `DailyNoteSearcher` |
| 旧版 JS 向量管理器 / `hnswlib-node` / USearch | 统一由 `KnowledgeBaseManager.js` + `rust-vexus-lite`（TDB QuIVer + 双曲扭曲场 + 单写者 SQLite）承载 |
| TriviumDB npm SDK 冷库 | 统一升级为无 SDK 的 **Vexus 原生冷知识库**（`modules/nativeColdKnowledge.js`），支持开机自动迁移 |
| `TAGMEMO_TUNING_GUIDE.md` | 历史调参文档已移入 `./归档/TAGMEMO_TUNING_GUIDE.md`；现行参数以 [`./CONFIGURATION.md`](./CONFIGURATION.md) 与 `rag_params.json` 白名单为准 |
