# TagMemo “浪潮”算法 V9.1 深度技术文档

> **架构定位说明（现行生产演进关系）**：
> - **主生产引擎**：VCPToolBox 当前热记忆生产检索已统一演进至原生双曲拓扑管线 **`::RiverMemo` V5（Topology V3 / V6.1 路线态 $\Omega$）**，完整生产数学方程与双曲场规范请以 [`./RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md) 与 [`./MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md) 为准。
> - **本篇技术价值与职责共存边界**：本文系统阐述的 **有界出流预算、对数证据压缩、入流枢纽幂律校正、软非回溯有限时域脉冲传播（FIR）、局部残差锚增益（AGS）以及候选有序 Tag 曲线读出**，构成了现行 Rust 原生 Memo 算子（`memo_geometry.rs`、`memo_artifact_builder.rs`、`memo_pipeline.rs`、`memo_sensing.rs`）的直接动力学基石。
> - **运行时代码分工**：旧版 JavaScript 侧 `::TagMemo` / `::TagMemo+` 占位符后缀与 JS 内存图计算已正式退役（返回 `TAGMEMO_RETRIEVAL_RETIRED`）；现行 [`TagMemoEngine.js`](../TagMemoEngine.js) 与 [`TagMemoV10Engine.js`](../TagMemoV10Engine.js) 作为后台 `1%` Tag 阈值/手动全量派生训练调度器与原生 `MemoRuntime` 资产句柄管理层持续服役。
> - 历史发布结论归档见：[TagMemo V9.1 正式版更新说明](./施工图/记忆与双曲几何/TAGMEMO_V9_1正式版更新说明_2026-07-14.md)。

---

## 1. 系统定位

TagMemo Wave Algorithm 是 VCP 记忆系统中位于向量召回之前与候选重排阶段之间的结构检索引擎。

它不替代 embedding，也不把向量数据库改造成另一种语言模型。它解决的是纯 KNN 难以完整表达的问题：

- 哪些概念在长期记忆中共同出现；
- 标签出现顺序是否携带叙事方向；
- 当前概念更可能沿哪条局部关系继续展开；
- 哪些低频概念虽然向量距离较远，却拥有可靠的结构支持；
- 哪些候选只是高频枢纽、同义复读或短周期回流产生的噪声；
- 如何把图传播产生的查询级能量场重新用于候选排序。

V9.1 的生产链可以概括为：

```text
查询向量
→ EPA 语义状态分析
→ Residual Pyramid 多层标签感应
→ Core Tag / Ghost Tag 补全
→ V9.1 有界图传播
→ 标签上下文向量融合
→ Vexus KNN 候选召回
→ 查询能量场向 Tag 向量空间局部连续化
→ 候选文件有序 Tag 曲线评估
→ direct / structural / thematic 证据分级
→ 绝对标度与等级上限约束的正向奖励
→ 后续时间、BM25、Rerank 与结果去重管线
```

TagMemo 的目标不是“猜一个更像查询的向量”，而是：

> 利用知识库内部已经形成的关系，恢复一条能够继续推理的记忆路径。

---

## 2. 已验证的核心假设

TagMemo 建立在一个可检验的工程假设上：

> AI 在写入记忆时产生的标签集合、标签顺序与重复共现，包含向量距离之外的叙事结构信息。

该假设拆分为四个层次。

### 2.1 共现是局部关系证据

两个标签出现在同一篇记忆中，不代表它们必然同义，但说明它们在该记忆事件中存在关系。

重复共现会提高证据可信度，但 V9.1 不再允许累计次数线性垄断传播权限。

### 2.2 顺序是有噪声的叙事方向

标签顺序可能反映：

- 原因在结果之前；
- 主体在属性之前；
- 问题在解决方案之前；
- 背景在结论之前；
- 高优先级概念被更早写出。

顺序不是绝对因果证明，因此图保持双向可达；顺流和逆流只具有不同阻尼。

### 2.3 向量是边与节点的语义质量，而非完整拓扑

embedding 适合回答“两个表达有多接近”，但不完整回答：

- 它们是否在私有知识体系中存在关系；
- 哪个方向更符合长期记忆叙事；
- 某概念是否是局部不可替代的信息锚；
- 某条远距离边是否是稀有但真实的跨域桥。

所以 V9.1 把向量相似度、共现拓扑和叙事方向作为不同物理量处理。

### 2.4 图传播必须守恒并有边界

历史 V8.3 已证明共现传播方向有效，但累计边权、枢纽吸积和循环回流会污染候选边界。

V9.1 的基本纪律是：

- 累计证据先压缩；
- 每个节点的总出流受固定预算约束；
- 虫洞只能在预算内竞争；
- 通用枢纽按全图入流温和抑制；
- 立即回流被软抑制；
- 传播只在有限跳与有限状态中进行；
- 不求全局稳态；
- 不允许传播过程创造无限能量。

---

## 3. 当前模块架构与代码落位

### 3.1 KnowledgeBaseManager

[`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js) 是热记忆总控，负责：

- 启动阶段与 `NativeKnowledgeRuntime` 执行 ABI v2 能力握手并托管中央 SQLite 存储；
- 协调增量摄取管线（[`modules/knowledgeBase/ingestionPipeline.js`](../modules/knowledgeBase/ingestionPipeline.js)）与删除批次；
- 管理 Vexus 多日记本代际索引生命周期（[`modules/knowledgeBase/indexRepository.js`](../modules/knowledgeBase/indexRepository.js)）；
- 初始化 `TagMemoEngine`、`TagMemoV10Engine` 与 `RiverMemoEngine` 控制面；
- 通过 `AsyncLocalStorage` 维护请求级共享观测作用域（`memoObservationScope`）；
- 通过 [`modules/knowledgeBase/databaseCoordinator.js`](../modules/knowledgeBase/databaseCoordinator.js) 串行协调外部 `DailyNote` 写入；
- 调度派生重训与原生存储健康自检（`healthCheck()`）。

### 3.2 TagMemoEngine 与 TagMemoV10Engine（控制面与训练调度）

[`TagMemoEngine.js`](../TagMemoEngine.js) 与 [`TagMemoV10Engine.js`](../TagMemoV10Engine.js) 构成现行派生训练与原生资产句柄控制面：

- 轮询 SQLite `kbm_memo_changed_tags` 的唯一变更 Tag 累计值，达到基线 `1%` 阈值（经静默防抖）或收到管理端 `requestActiveFullTraining` 请求时排队触发重训；
- 依次编排 `geometry -> artifact -> publishing -> warped-tags -> warped-chunks` 五阶段原生构建；
- 发布不可变的 `storageMode: 'rust-memo-runtime'` 资产控制句柄，所有高维图结构与 CSR 矩阵均常驻 Rust `MemoRuntime`（`Arc<NativeArtifact>`），不在 V8 堆内存复制图结构。

### 3.3 Rust Vexus-Lite（原生数值与存储内核）

[`rust-vexus-lite/src/lib.rs`](../rust-vexus-lite/src/lib.rs) 与静态链接子 Crate [`rust-vexus-lite/crates/vcp-tdb-index/`](../rust-vexus-lite/crates/vcp-tdb-index/Cargo.toml) 提供（完整模块表见 [`./RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md)）：

- 单写者 SQLite 存储引擎与有界只读连接池（[`storage.rs`](../rust-vexus-lite/src/storage.rs)、[`schema.rs`](../rust-vexus-lite/src/schema.rs)）；
- TDB 0.8.9 QuIVer 双槽代际 `.vec` 索引与双曲扭曲场 `.vcpwc` / `.vcpwi` / `.vcpwf`（[`index_lifecycle.rs`](../rust-vexus-lite/src/index_lifecycle.rs)、[`warped_chunks.rs`](../rust-vexus-lite/src/warped_chunks.rs)、[`warped_tag_field.rs`](../rust-vexus-lite/src/warped_tag_field.rs)）；
- 双尺度统一几何 AGS 与 QR/SVD 主动集 NNLS（[`memo_geometry.rs`](../rust-vexus-lite/src/memo_geometry.rs)、[`memo_nnls.rs`](../rust-vexus-lite/src/memo_nnls.rs)）；
- 有序共现双账本传输图构建（[`memo_artifact_builder.rs`](../rust-vexus-lite/src/memo_artifact_builder.rs)）；
- EPA、双曲 Tag 残差金字塔、脉冲传播与双场流域投影（[`memo_pipeline.rs`](../rust-vexus-lite/src/memo_pipeline.rs)、[`memo_sensing.rs`](../rust-vexus-lite/src/memo_sensing.rs)、[`memo_projection.rs`](../rust-vexus-lite/src/memo_projection.rs)）；
- RiverMemo Topology V3 / V6.1 路线态 $\Omega$ 并行读出（[`rivermemo_topology_v3.rs`](../rust-vexus-lite/src/rivermemo_topology_v3.rs)）及原生稳定文件监听器。

### 3.4 EPA（全局语义子空间投影分析）

EPA（Embedding Projection Analysis）用于度量查询在全局语义主题面上的域内解释率与集中度：

- `inDomainGate`：中心化查询在前缀主题面上的解释率相对各向同性随机基线的门控值；
- `entropy`：语义前缀内的归一化投影熵；
- `logicDepth`：逻辑深度 $(1 - H_Q)g_Q$。

现行全局 EPA 主题面由 [`memo_geometry.rs`](../rust-vexus-lite/src/memo_geometry.rs) 的全局 Span 星团混合算子统一计算并发布至 SQLite `kv_store.epa_basis_cache`，查询期由 [`memo_pipeline.rs`](../rust-vexus-lite/src/memo_pipeline.rs) 直接读取，用于引导双曲 Tag 场的起始径向位置与种子门控。

### 3.5 残差金字塔（Residual Pyramid）

残差金字塔在 [`rust-vexus-lite/src/memo_pipeline.rs`](../rust-vexus-lite/src/memo_pipeline.rs) 中原生实现多层非负锥残差分解：

每一层在当前未解释残差上通过双曲 Tag 场（`.vcpwf`）检索图内候选标签，在原始单位 Tag 列空间求解主动集 NNLS 剥离已解释分量，再将剩余残差送往更外层半径继续感应（最多三层），从而防止宏观高频主题吞没深层弱信号，并为后续动态虫洞提供深层路由残差。

### 3.6 ResultDeduplicator

[`ResultDeduplicator.js`](../ResultDeduplicator.js)（及联合查询内部的 [`rust-vexus-lite/src/result_deduplicator.rs`](../rust-vexus-lite/src/result_deduplicator.rs)）位于多路候选合并与输出阶段，结合精确身份硬去重与余弦近重复抑制消除冗余切片：

- 标签门控去重避免多个共线近义 Tag 重复占据查询种子权重；
- 结果去重避免高度相似的多个文本切片重复占据模型上下文窗口。

### 3.7 LightMemo 多轨对照实验（`command=memory_ab`）

[`Plugin/LightMemo/LightMemo.js`](../Plugin/LightMemo/LightMemo.js) 现已将历史三路对照升级为原生**六轨 `memory_ab` 实验室**（详见 [`./VCP记忆管理系统.md`](./VCP记忆管理系统.md)），在同一次请求内对比：

1. 原生 TDB-SM 召回 + 原始查询余弦排序；
2. 外部 HTTP Reranker 重排；
3. JEV 叙事相关性重排；
4. TDB 候选池上的 RiverMemo V3/4 拓扑读出；
5. 全局双曲 Chunk 纯 ANN（负精确双曲距离排序）；
6. 生产双曲 RiverMemo V5（双曲 Chunk 候选 + 双曲 Tag 观测 + Topology V3/V6.1 读出）。

开启 `ab_details=true` 时可完整审查各候选的有序 Tag 链、属门证据、路线态 $\Omega_e$ 与拓扑预算分解。

### 3.8 TagMemo 与 Rerank：记忆寻址和知识判别的不同目标

TagMemo 与 Rerank 并不互斥。生产管线可以先用 TagMemo 校准查询和恢复结构候选，再让 Rerank 对候选进行语言级相关性判断。

但两者的底层设计哲学不同。

如果把通用 Rerank 理解为对 KNN 候选的一次语义重排，那么 TagMemo 更接近对向量空间的一次手术刀式校准：

- Rerank 接收已经召回的“问题—文本”对，判断候选是否直接回答当前问题；
- TagMemo 在召回前重塑查询方向，并在召回后读取长期记忆图产生的查询级能量场；
- Rerank 主要优化当前候选“是什么、是否相关、能否直接作答”；
- TagMemo 主要恢复“为何发生、如何演变、从哪里开始、下一步关联到哪里”；
- Rerank 更擅长静态知识判别；
- TagMemo 面向运动、连续和流动的记忆过程。

可将二者的典型目标概括为：

| 维度 | 通用 Rerank | TagMemo |
|:--|:--|:--|
| 主要输入 | 查询与候选文本 | 查询向量、Tag 感应、长期关系图 |
| 主要问题 | “这段内容是不是当前问题的直接答案？” | “哪段记忆属于当前叙事链，且最有助于继续理解？” |
| 强项 | 定义、事实、显式答案、概念可解释性 | 前因、演变、私有关系、跨段联想、连续认知 |
| 候选边界 | 通常只能重排已进入候选池的内容 | 可在 KNN 前改变寻址方向，并通过图传播引出结构候选 |
| 主要风险 | 把不直接作答但重要的个体记忆降权 | 图噪声、枢纽吸积与回流；V9.1 通过守恒和门控抑制 |
| 对记忆主体性的态度 | 容易偏向通用、客观、答案化表达 | 有意保留主体观点、认知路径、感悟与偏见 |

#### “是什么”与“为何、怎么、从哪”

知识问答通常偏向静态对象：

> 这是什么？定义是什么？哪段文字最直接包含答案？

但记忆不是静态词典条目。记忆包含时间、经历和主体状态：

> 为什么当时形成这个判断？
> 它从哪段经历开始？
> 中间发生了什么变化？
> 当前观点继承了哪些旧约束？

因此，直接定义并不总是最重要的第一条记忆。V9.1 测试中反复出现的“因 → 果”排序倾向，正体现了这种差异：TagMemo 有时会把形成某个概念的前因排在概念解释之前。对百科问答，这可能不是最短答案；对 Agent 连续记忆，它往往是更有价值的上下文。

#### 为什么通用 Rerank 可能抹平记忆主体性

通用 Rerank 通常奖励：

- 与查询词面或命题直接对应；
- 信息完整；
- 事实明确；
- 可独立回答；
- 语言客观、结论清晰。

而 Agent 记忆中最具主体性的内容可能恰恰是：

- 尚未形成结论的感悟；
- 带情绪和立场的个人观点；
- 后来被修正的旧认知；
- 看似偏离问题、却解释行为动机的经历；
- 偏见、误判与犹豫留下的认知轨迹。

这些内容不一定是当前问题最标准的“答案”，但它们决定了 Agent 为什么成为现在的 Agent。若只按直接可回答性排序，系统可能持续保留客观定义，却系统性压低观点、认知、感悟和偏见，最终把人格记忆清洗成一套无主体百科。

因此，TagMemo 不把所有偏见都视为正确事实，也不要求回答采纳旧观点；它保留的是：

> 该观点曾经存在、为何形成、如何影响后续记忆，以及它后来是否被修正。

事实裁决与记忆保存是两个不同任务。Rerank 可以帮助判断哪段材料更适合回答；TagMemo 负责避免主体经历在进入裁决前就从候选空间消失。

#### 当前生产观测与适用边界

现有用户反馈、多轮固定测试和 Zero-shot 私有概念测试显示，TagMemo 相对纯 KNN 几乎总是正收益；其本地内存图传播没有新增远程模型调用，在当前测试环境中未产生可感知的交互延迟。

这是一项有明确边界的生产观测，而不是对任意知识库、参数和硬件的无条件保证。V9.1 仍通过以下机制控制负收益：

- 固定出流预算；
- 入流枢纽校正；
- 软非回溯；
- 有限时域场；
- 最大状态与涌现节点上限；
- Potential Field 低可信地图回退。

推荐的职责分工不是“TagMemo 或 Rerank 二选一”，而是：

```text
TagMemo：先保护并恢复连续记忆链
→ KNN：形成向量候选
→ Potential Field：注入查询级结构证据
→ Rerank：在不丢失候选多样性的前提下判断直接相关性
→ 回答层：区分事实、观点、旧认知与当前结论
```

其中 Rerank 不应过早截断候选池，也不应把“非客观表达”直接等同于“无关内容”。对于 Agent 私有记忆，理想的精排器必须知道自己面对的不只是知识片段，也是一条主体连续性记录。

---

## 4. 偏振语义舵：删除原因与思想继承

### 4.1 历史目标

偏振语义舵（Polarization Semantic Rudder，PSR）曾试图在向量召回阶段识别观点 A 与观点 B 的对冲关系，并自动召回反向材料。

其目标是正确的：

- 打破单一观点回声壁垒；
- 在犹豫、争议和价值判断中补充反方证据；
- 提升 Agent 的辩证能力；
- 避免“相似即正确”的单向确认偏误。

但该向量模块现已从 TagMemo 生产链删除。

### 4.2 为什么不能用简单向量数学可靠识别对冲关系

在 embedding 空间中，A 与反对 A 的表达经常同时靠近同一主题锚点。

例如：

```text
锚点：某项政策
A：该政策能提高效率
B：该政策不能提高效率
```

A 与 B 都包含相同主体、对象和语义域。embedding 首先编码的是“它们在谈同一件事”，而赞成或反对往往只体现为高维空间中的细小方向差异。

因此常见现象是：

\[
\cos(A, Anchor)\approx\cos(B, Anchor)
\]

同时：

\[
\cos(A,B)
\]

仍可能很高。

简单余弦、向量减法、锚点投影或少量人工方向轴，很难稳定区分：

- 否定；
- 反事实；
- 条件性反对；
- 讽刺；
- 引述他人观点；
- “先赞成后转折”；
- 同一结论但不同原因；
- 不同结论但共享事实前提。

为了在纯向量空间中恢复这些方向，通常需要：

- 大量领域相关对冲样本；
- 稳定的极性标注；
- 多锚点校准；
- 专门的分类器或交叉编码器；
- 对语言、领域和写作风格分别调参。

这已经不再是“简单数学、低成本增强”。如果仍用简单投影强行裁决，就会产生三个问题：

1. **区分成本极高**：需要构造和维护大量极性轴；
2. **幻觉明显**：主题相同容易被误判为立场相反，立场相反也可能因措辞不同而漏判；
3. **单元测试不稳定**：换 embedding 模型、语言或领域后，方向轴很容易漂移。

所以删除 PSR 不是因为“辩证对冲”方向错误，而是因为：

> 在通用 embedding 空间中，用低阶静态数学从主题邻近中分离观点方向，缺乏足够可靠的工程可辨识性。

### 4.3 为什么 TagMemo 的叙事方向仍然成立

PSR 的失败不否定 TagMemo 的有向传播。

二者依赖的证据不同：

- PSR 尝试仅从一次向量几何中推断“赞成还是反对”；
- TagMemo 使用长期写入形成的共现、顺序、重复关系和局部图结构；
- PSR 试图判断命题极性；
- TagMemo 判断记忆网络中哪条关联路径更值得继续；
- PSR 要求从向量直接恢复逻辑符号；
- TagMemo 只要求传播统计在宏观上稳定改善寻址。

TagMemo 不声称某条边等于形式逻辑中的因果或否定。它只把叙事顺序作为带噪声但可累计的方向证据，并始终允许逆流。

### 4.4 思想迁移：动态提示词驱动的主动对冲搜索

PSR 的目标已经迁移到动态提示词工程。

现在由具备语言理解能力的模型在以下时机主动生成对冲检索：

- 检索网络信息；
- 主动查阅知识库；
- 处理争议性事实；
- 形成决策建议；
- 发现证据只支持单一立场；
- 用户明确要求比较、审视或反驳。

模型可以根据当前命题动态生成：

- 支持该命题的检索式；
- 反对该命题的检索式；
- 使结论失效的条件；
- 替代解释；
- 反事实场景；
- 利益相关方不同视角；
- 可证伪证据；
- 与主结论冲突的历史案例。

示意流程：

```text
原始问题
→ 模型识别核心命题与隐含前提
→ 生成正向检索
→ 生成反向/对冲检索
→ 分别进入网络或知识库
→ 对齐证据来源、时间与可信度
→ 在回答阶段综合，而非在向量层伪造极性
```

这种方案的优势是：

- 不要求 embedding 自己理解逻辑否定；
- 对冲方向随上下文动态变化；
- 可显式审计生成了哪些反向问题；
- 可针对领域和任务改变辩证策略；
- 成本远低于训练专用极性模型；
- 在实际使用中仍能稳定提升 AI 的辩证能力。

因此，偏振语义舵的正式结论是：

> 向量极性模块被删除，但“主动寻找反证”的认知目标被保留，并迁移到更适合处理命题、否定与条件逻辑的动态提示词层。

---

## 5. 从事实矩阵到 V9.1 传播核

### 5.1 有序双向事实矩阵

对同一文件中的标签 \(t_i,t_j\)，系统依据位置构造顺流与逆流事实边。

序位势能近似位于：

\[
\Phi\in[0.5,0.9]
\]

基础权重结合：

- 标签序位势能；
- 位置距离衰减；
- 顺流或逆流阻尼；
- Pairwise cosine 的钟形语义增益；
- Intrinsic Residual 概念锚；
- 逆流不超过顺流一定比例的反转守卫。

这一矩阵仍是累计事实层，不直接作为最终传播概率。

### 5.2 共现对余弦（Pairwise Cosine）与内存即算复用

系统只评估实际在文件中共现过的无序 Tag 对，避免全量 \(N^2\) 复杂度爆炸。

早期 V8/V9 曾将共现余弦持久化在独立 SQLite 表中；现行 Rust 原生构建器（[`rust-vexus-lite/src/memo_artifact_builder.rs`](../rust-vexus-lite/src/memo_artifact_builder.rs)）与 Schema v2（[`rust-vexus-lite/src/schema.rs`](../rust-vexus-lite/src/schema.rs)）已裁撤冗余的共现余弦持久化表，改为在构建期从原始 Tag 向量工作区按无序 Tag 对即算并内存复用钟形语义增益（同时支持 `identityOnly` 模式将语义增益仅用于虫洞资格判定而不直接乘入基础传导率）。

构建出的图资产严格绑定：

- embedding 模型语义签名与向量维度；
- 数据库事实代际与图代际；
- 统一几何 `artifact_sig`；
- 算法版本与实际配置哈希。

### 5.3 累计证据压缩

V9.1 先把事实边转换为未归一化证据：

\[
e_{ij}=\log(1+\lambda W_{ij})
\]

对数压缩保留“重复共现更可信”，但降低高频边的线性统治力。

### 5.4 残差张力与预算内虫洞

目标节点的 V9.1 锚增益记为 \(r_j\)。边张力近似为：

\[
T_{ij}=e_{ij}r_j
\]

达到阈值的边获得虫洞增益：

\[
g_{ij}=e_{ij}G_{\text{wormhole}}
\]

但虫洞增益发生在归一化之前，所以它只能争夺更多固定预算，不能凭空增加节点总出流。

### 5.5 入流枢纽校正

统计每个目标节点的全图未归一化入流：

\[
s_j^{in}=\sum_i g_{ij}
\]

以正入流中位数为尺度，计算夹逼后的幂律校正：

\[
h_j=
\operatorname{clip}
\left(
\left(
\frac{s_j^{in}}
{\operatorname{median}(s^{in})+\epsilon}
\right)^{-\eta},
h_{\min},
h_{\max}
\right)
\]

调整传导率：

\[
\tilde g_{ij}=g_{ij}h_j
\]

高入流通用节点受到温和抑制，低频节点获得有限补偿。上下界防止真实核心概念被过度压低，也防止罕见节点被无限奖励。

### 5.6 固定出流预算

每个源节点的传播核归一化为：

\[
P_{ij}
=
m_{\text{out}}
\frac{\tilde g_{ij}}
{\sum_k\tilde g_{ik}}
\]

并满足：

\[
\sum_jP_{ij}\leq m_{\text{out}}\leq1
\]

若存在虫洞边，可从同一总预算中预留 association reserve；预留质量仍包含在 `outboundMass` 中，不产生额外能量。

这一步把“全库累计流量”转换为“当前节点有限预算下的局部选择”。

---

## 6. V9.1 软非回溯有限时域传播

### 6.1 种子节点

Residual Pyramid 感应到的 Tag 作为种子，其初始能量来自：

- 层级贡献；
- 层级衰减；
- Core Boost；
- 语言置信度门控；
- EPA 动态激活。

### 6.2 前驱状态

V9.1 的传播状态不是单个节点，而是：

```text
(previousNodeId, nodeId, energy, momentum)
```

同一个节点从不同前驱到达时保留不同状态，以识别立即回流。

### 6.3 软非回溯

若发生：

\[
u\rightarrow i\rightarrow u
\]

回流质量乘以默认系数：

\[
\rho_{\text{return}}=0.15
\]

系统没有彻底禁止回流，因为真实记忆允许回溯；它只抑制最容易形成二节点振荡的立即返回。

虫洞可以免除普通动量成本，但不能免除立即回流抑制。

### 6.4 动量、阈值与状态上限

每个传播状态还受以下约束：

- 最大安全跳数；
- firing threshold；
- 普通边衰减；
- 虫洞边衰减；
- 普通边动量消耗；
- 每节点最大邻居数；
- 最大传播状态数；
- 最终涌现节点数上限。

状态超过上限时仅保留能量最高者，避免高分支图指数增长。

### 6.5 归一化有限脉冲响应

每一跳的场权重为：

\[
w_t=
\frac{\gamma^t}
{\sum_{r=0}^{T}\gamma^r}
\]

查询级能量场为：

\[
E=\sum_{t=0}^{T}w_th^{(t)}
\]

默认 \(\gamma=0.60\)。

该场强调近跳结构，保留有限远端联想，但不把每一跳残余能量无权相加。

---

## 7. Intrinsic Residual：稳定节点测量

### 7.1 定义

对单位化标签向量 \(v_i\)，构造局部邻域基底 \(U_i\)，原始残差比例为：

\[
r_i=
\left\|
(I-U_iU_i^\top)v_i
\right\|_2
\]

单位化输入下：

\[
0\leq r_i\leq1
\]

高残差表示该标签不能被局部邻居充分解释，更适合作为独立概念锚。

### 7.2 Anchored Gram-Schmidt

生产默认方法为 `anchored_gs`。

它不对每个节点执行完整局部 SVD，而是迭代选择最能解释当前残差的邻居方向：

```text
residual = tag
basis = []

重复最多 maxBasis 次：
  对每个候选邻居做正交化
  计算 explainGain × topology × semantic
  选择最佳方向
  从 residual 中消去该方向
```

备选方法还包括：

- `centroid`：低成本邻居质心；
- `svd`：对照和校准路径。

### 7.3 固定锚增益映射

V9.1 不再用全库 Min-Max、median 或 MAD 重标定所有节点。

锚增益采用数据库无关的固定单调映射：

\[
a(r)=
\operatorname{clip}
\left(
a_0+kr^\gamma,
a_{\min},
a_{\max}
\right)
\]

这样新增离群标签不会改变其他历史节点的尺度。

### 7.4 数值与处理状态分离

数值表只保存成功计算的 residual；状态表同时记录：

- `computed`；
- `insufficient_neighbors`；
- `failed`。

邻居不足也是已处理状态。缓存完整性不再因为“没有数值可写”而永久为假。

---

## 8. 查询向量融合

传播完成后，系统合并：

- 原始感应 Tag；
- 图传播涌现 Tag；
- 显式 Core Tag；
- 带向量的 Ghost Tag。

### 8.1 Core Tag

字符串 Core Tag 如果未被向量感应命中，可从 SQLite 补全。

Core Tag 是最终融合锚点，不再作为扩大拓扑传播范围的隐式种子。

### 8.2 Ghost Tag

调用方可提供尚未进入 Tag 数据库、但拥有向量的临时概念。

Ghost Tag 使用负 ID，只参与本轮向量融合，不向持久图写入虚构节点或边。

### 8.3 标签级语义去重

Tag 按权重降序处理。若两个 Tag 的余弦超过阈值：

- 保留高权重代表；
- 将少量能量合并给代表；
- 保留 Core 属性；
- 避免同义词重复占用融合预算。

### 8.4 最终融合

Tag 上下文向量先加权平均并单位化，再与原查询向量混合：

\[
q'=(1-\alpha)q+\alpha c
\]

其中 \(\alpha\) 被夹逼到 \([0,1]\)，防止过量 boost 导致原向量反向外推。

最终向量再次单位化后进入 Vexus 搜索。

---

## 9. 查询诱导式候选曲线测地重排

## 序:重构浪潮测地线算法。
**浪潮 V9.1 测地线算法重构**
为什么要重构： 旧算法像是拿着一张地图，只检查候选记忆有没有踩中几个完全相同的地标的地势。重构后，V9 对整片能量场做了统一整理，却意外把许多远距离道路压成了局部连接；只要地标名称没有直接重合，即使两段记忆之间存在清晰的语义路线，系统也可能看不见并退回普通排序。
现在变成了什么： 新算法不再只数“碰中了几个地标”，而是把查询唤醒的 Tag 当作一片有高低起伏的地形，把每篇候选记忆中按顺序排列的 Tag 看作一条穿过地形的道路。系统会观察这条路是否持续经过相关区域、转折是否自然、是否只是偶然擦过一个热点，以及它最终能否回到候选正文表达的主题。
带来的效果：浪潮现在可以识别“地标名称不同，但确实沿着同一条记忆河道相连”的内容，也能区分完整的语义路径与宽泛词语造成的偶然接触。证据不足时仍会守卫回退，不强行改变原有结果。
实验支持： LightMemo 对照模式现会同时展示原始近邻、V9.1 无测地线和 V9.1 新测地线三条结果，便于直接观察新算法究竟移动了哪些记忆，以及依据了哪些 Tag 路径。


### 9.1 为什么替换离散 Tag 交集平均分

V9.1 初版 Potential Field 对候选文件 Tag 与查询 `energyField` 做离散 ID 交集，并使用命中能量平均值评分。该方法在工程上过于严格：

- 候选使用 `Grok 4.5`，查询场使用 `Grok` 时，语义上接近但 Tag ID 不同；
- 候选使用 `GPT-5.5蒸馏`，查询场使用“蒸馏 GPT”相关节点时，无法形成直接交集；
- 固定 `minGeoSamples` 偏向天然 Tag 较多的文档；
- 简单平均值无法区分连续多锚走廊与孤立高能尖峰；
- 查询场行预算归一化和有限时域传播会削弱远端节点，使离散终点交集更难触发。

该实现导致测地线在大量真实查询中整体回退。2026-07-15 起，生产评估器改为：

> 把候选文件的有序 Tag 链视为一条待检验曲线，将查询能量场通过 Tag 向量局部核投影到该曲线，再测量它与候选自身地形的接触质量、连续性和闭合程度。

后续 V9.2 读出校准进一步区分“发现关联”与“授予排序权”：直接事实锚点、结构走廊和泛主题共振可以同时被发现，但获得不同的奖励上限。

### 9.2 请求级能量场纪律

搜索链必须显式传递本次请求的 `energyField`。

全局最近能量场只保留兼容和诊断用途，不允许作为并发生产查询的默认数据源。否则一个请求在等待索引时，可能被另一个请求覆盖能量场。

查询场由正能量 Tag 节点组成：

\[
\mathcal{F}_q=\{(z_j,E_j)\mid E_j>0\}
\]

其中 \(z_j\) 是 Tag 向量坐标，\(E_j\) 是有限时域传播能量。场能量先按本轮最大值归一化，而不是跨数据库全局重标定。

查询场同时保留节点来源：

\[
source(z_j)\in
\{core,\ seed,\ emergent(hop)\}
\]

来源不改变势能本身，但用于判断候选接触是查询直接锚点还是传播后的背景关联。

### 9.3 离散能量场的局部连续化

对任意候选 Tag 向量 \(x_i\)，系统同时计算：

1. 精确 Tag ID 接触；
2. 与查询场节点的局部向量核接触。

局部核只接受高于相似度阈值 \(\tau_s\) 的场节点：

\[
k(x_i,z_j)=
\left[
\frac{\cos(x_i,z_j)-\tau_s}{1-\tau_s}
\right]_+^p
\]

场节点贡献还乘以其归一化能量和公共枢纽特异性：

\[
u_{ij}=
\widehat E_j
\cdot k(x_i,z_j)
\cdot specificity(j)
\]

每个候选 Tag 只保留势能最高的有限个场邻居。其插值势能为：

\[
U(x_i)=
\operatorname{clip}_{[0,1]}
\left(
\max
\left(
U_{\text{exact}}(x_i),
\frac{\sum_{j\in TopM(i)}u_{ij}}{\sqrt{|TopM(i)|}}
\right)
\right)
\]

局部阈值、有限邻居和枢纽抑制共同防止“AI、模型、技术”等通用背景把整个向量空间铺满。

### 9.4 候选有序 Tag 曲线

候选 chunk 所属文件在 `file_tags.position` 中保存有序 Tag 链：

\[
\Gamma_c=(t_1,t_2,\dots,t_n)
\]

曲线实际闭合为：

\[
q\rightarrow t_1\rightarrow t_2\rightarrow\dots\rightarrow t_n\rightarrow c
\]

其中 \(q\) 是查询，\(c\) 是候选 chunk 向量。

每个候选 Tag 的自身质量由以下因素共同决定：

- Tag 与候选 chunk 的向量闭合度；
- Intrinsic Residual 概念锚质量；
- Tag 在文件中的叙事位置；
- 公共枢纽特异性。

概念形式为：

\[
M_i=
closure(t_i,c)
\cdot residual(t_i)
\cdot position(t_i)
\cdot specificity(t_i)
\]

并设置非零下界，避免长文档中的局部关键 Tag 因全文向量稀释而完全消失。

### 9.5 加权覆盖而非绝对命中数

候选是否可信，不再由“命中了几个 Tag”决定，而由查询场覆盖了多少候选自身质量决定：

\[
Coverage(c)=
\frac{
\sum_i M_i\cdot \mathbf{1}[U(t_i)\ge\tau_w]
}{
\sum_iM_i
}
\]

接触区平均势能为：

\[
MeanPotential(c)=
\frac{
\sum_i M_iU(t_i)\mathbf{1}[U(t_i)\ge\tau_w]
}{
\sum_i M_i\mathbf{1}[U(t_i)\ge\tau_w]
}
\]

因此，短文档的一个专有核心锚可以比长文档的多个外围公共 Tag 更有价值。

### 9.6 连续性、孤立峰和语义弧长

对相邻 Tag \(t_i,t_{i+1}\)，系统计算：

- Tag 向量角距离；
- 正向或反向传播核导通；
- 两端查询势能；
- 两端候选质量。

语义弧长为：

\[
L(\Gamma_c)=
\sum_i
\frac{\arccos(\cos(t_i,t_{i+1}))}{\pi}
\]

查询势能越高、拓扑导通越强，局部传播阻力越低。离散作用量近似为：

\[
A(\Gamma_c)=
\sum_i
\frac{
d_{\angle}(t_i,t_{i+1})
\sqrt{M_iM_{i+1}}
}{
\epsilon+
\sqrt{U(t_i)U(t_{i+1})}
+\lambda P_{i,i+1}
}
\]

作用量质量采用指数衰减映射。算法同时奖励相邻高势能走廊，并惩罚左右均无有效接触的孤立尖峰。

当前实现允许有限低谷通过弱势能和拓扑导通参与，但尚未显式实现可配置的多步 gap bridge；这是后续精细化方向之一。

### 9.7 候选置信度

有效证据由强接触和精确接触组成。`minGeoSamples` 在新算法中不再是绝对命中门槛，而是证据饱和尺度：

\[
Target(c)=
\max
\left(
1,
\min
\left(
minGeoSamples,
\left\lceil\sqrt{|Tags(c)|}\right\rceil
\right)
\right)
\]

候选置信度近似为：

\[
Confidence(c)=
Coverage(c)
\cdot
\left(
0.55+0.45\cdot EvidenceConfidence(c)
\right)
\cdot
\left(
1-0.65\cdot IsolatedRatio(c)
\right)
\]

最终原始曲线分综合：

- 接触区平均势能；
- 最大势能；
- 曲线连续性；
- 低作用量质量；
- Tag 到 chunk 的闭合质量。

当前权重为：

\[
Geo(c)=
Confidence(c)
\left(
0.30\overline U+
0.20U_{\max}+
0.20Continuity+
0.15ActionQuality+
0.15ClosureQuality
\right)
\]

### 9.8 分级证据与绝对标度奖励

V9.2 不再把批内最高曲线分强制归一化为 1。曲线强度使用固定绝对区间映射：

\[
G(c)=
\operatorname{clip}_{[0,1]}
\left(
\frac{Geo(c)-g_0}{g_1-g_0}
\right)
\]

其中 \(g_0\) 是奖励起点，\(g_1\) 是奖励饱和点。相同曲线分在不同候选批次中具有相同含义。

候选证据分为三档：

1. `direct`：精确接触查询 `core/seed`，或多个高势能候选 Tag 直接语义接触查询 `core/seed`；
2. `structural`：精确接触传播节点，或形成多点、非孤立的连续走廊；
3. `thematic`：仅由局部核插值形成的主题共振。

其奖励上限满足：

\[
B_{\text{direct}}
>
B_{\text{structural}}
>
B_{\text{thematic}}
\]

普通候选奖励为：

\[
Bonus(c)=
\min
\left(
B_{\operatorname{class}(c)},
\alpha\cdot Confidence(c)\cdot G(c)
\right)
\]

最终只做正向修正：

\[
score(c)=score_{v9}(c)+Bonus(c)
\]

无可信证据或未通过主题奖励资格检查的候选保持：

\[
score(c)=score_{v9}(c)
\]

因此测地读出可以发现泛主题关联，但不会自动赋予其与直接事实锚点相同的排序权限。

#### 语义直接锚点

精确 Tag ID 不同不等于只能归入主题共振。若多个候选 Tag 均以足够高的势能直接采样到查询 `core/seed`，则视为语义直接锚点。

该判定同时要求：

- 来源必须是 `core/seed`，不能是远端传播节点；
- 单点势能达到直锚阈值；
- 独立接触数达到下限。

直锚平均势能形成独立强度，并可设置保守的奖励置信度下限，以避免长文件的低覆盖率稀释多个明确实体锚点。单个弱近义词不能触发该升级。

### 9.9 四层几何影子与受限辅助奖励

直接提高 Tag 命中权重虽然能快速改善特定样本，但容易把测地读出退化为“标签越像、奖励越高”。为保留测地线对**逻辑拟似路径**而非单点语义拟似性的度量，当前实现并行计算一个四层几何读出：

- \(D\)（direct）：查询 `core/seed` 的精确或多点强语义接触；
- \(S\)（structural）：连续性、低作用量、顺向导通、非孤立走廊与传播节点支持；
- \(T\)（thematic）：查询势场对候选自身质量的覆盖和主题共振；
- \(C_4\)（closure）：原查询、V9.1 增强查询与候选 chunk 的闭合一致性。

EPA 与 Residual Pyramid 只决定本次查询对 \(D/S/T\) 三个通道的动态读取权重 \(w_D,w_S,w_T\)。四层融合采用有界并集后再由闭合层收束：

\[
F(c)=
\operatorname{clip}_{[0,1]}
\left(
\left[
1-(1-w_DD)(1-w_SS)(1-w_TT)
\right]C_4
\right)
\]

其中结构层显式读取候选有序 Tag 段的正向与反向传播核。方向一致性近似为：

\[
Dir(c)=
\frac{\sum_e \omega_e
\frac{P_e^{\rightarrow}}
{P_e^{\rightarrow}+P_e^{\leftarrow}}}
{\sum_e\omega_e}
\]

因此，一个候选不能只凭相似 Tag 获得高结构分；它还需要连续接触、合理弧长、较低孤立率以及与候选 Tag 顺序一致的图导通。\(C_4\) 与增强向量提升 `Lift` 只验证路径是否回到候选主题，不能独立创造奖励。

四层读出最初作为影子诊断保留；当前生产仅使用其经过严格门控后的**奖励地板补差**。只有候选已经通过节点场守卫、原有证据资格、类别证据、融合分和闭合分阈值时，才计算几何可靠度：

\[
R_{\text{geo}}=
\sqrt[3]{
R_F\cdot R_{\text{class}}\cdot R_{C_4}
}
\]

对应类别的辅助目标地板为：

\[
L_{\text{geo}}=
C_{\operatorname{class}(c)}
R_{\text{geo}}^{\gamma}
\]

系统还为高势能、非公共枢纽、与 chunk 闭合良好的查询 `core/seed` 精确接触保留一个严格身份锚地板 \(L_{\text{id}}\)。两个地板取最大值而不是相加，最终辅助量只补足主轨尚未达到的差额：

\[
Bonus_{\text{aux}}=
\min
\left(
B_{\text{aux}}^{\max},
\left[
\min(B_{\operatorname{class}(c)},\max(L_{\text{geo}},L_{\text{id}}))
-Bonus_{\text{base}}
\right]_+
\right)
\]

\[
Bonus_{\text{final}}=
\min
\left(
B_{\operatorname{class}(c)},
Bonus_{\text{base}}+Bonus_{\text{aux}}
\right)
\]

这意味着辅助轨不会替换原有曲线分、不会绕过 `direct/structural/thematic` 等级上限，也不会让节点场守卫候选因 KNN 闭合度较高而获奖。它的作用仅是保护“图结构、方向和闭合均成立，但旧标量曲线分偏保守”的候选，避免通过直接放大 Tag 权重制造表面收益。在现行生产架构中，有序 Tag 曲线读出与有界拓扑预算结算已进一步统一收敛至 [`rust-vexus-lite/src/rivermemo_topology_v3.rs`](../rust-vexus-lite/src/rivermemo_topology_v3.rs) 并由 [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js) 与 [`RiverMemoEngine.js`](../RiverMemoEngine.js) 向外透传（详见 [`./RIVERMEMO_TOPOLOGY_V3.md`](./RIVERMEMO_TOPOLOGY_V3.md)）。

### 9.10 低可信守卫

守卫分为两类。

查询场级守卫：

- 最小正能量 Tag 数；
- 最小场熵；
- 场 Tag 向量是否可用。

候选级守卫：

- 缺少 chunk 向量；
- 缺少有序 Tag 链；
- 没有精确接触或可信连续场接触；
- 候选质量无法构造。

批次级守卫：

- 没有任何贡献候选；
- 覆盖率、最高曲线分和强证据联合不足；
- 曲线分区分度、最高曲线分和强证据联合不足。

候选覆盖率不再单独触发整批回退。稀有但精准的查询场只接触少数候选时，低覆盖可能代表高区分力，而不是地图失效。

### 9.11 当前热调参数

[`rag_params.json`](../rag_params.json) 的 `KnowledgeBaseManager.geodesicRerank` 当前包含：

| 参数 | 含义 |
|:--|:--|
| `alpha` | 曲线奖励的全局强度 |
| `candidateKMultiplier` | TagMemo+ 候选池扩展倍率，最终仍返回原始 K |
| `minGeoSamples` | 强/精确接触的证据饱和尺度 |
| `geoRewardFloor` / `geoRewardSaturation` | 曲线分的绝对奖励起点与饱和点 |
| `directBonusCap` | 直接证据奖励上限 |
| `structuralBonusCap` | 结构证据奖励上限 |
| `thematicBonusCap` | 主题证据奖励上限 |
| `directSemanticMinPotential` | 语义直锚最低势能 |
| `directSemanticMinContacts` | 升级为语义直锚所需的最少独立接触 |
| `directConfidenceFloor` | 多语义直锚候选的奖励置信度下限 |
| `geometryAuxiliary.enabled` | 是否启用四层几何的受限奖励地板补差 |
| `geometryAuxiliary.maxAuxBonus` | 单候选辅助补差的独立硬上限 |
| `geometryAuxiliary.directFloorCap` / `structuralFloorCap` / `thematicFloorCap` | 三类证据的辅助地板上限 |
| `geometryAuxiliary.minFusedScore` / `minClosureScore` / `minClassEvidence` | 几何辅助可靠度的三重门槛 |
| `geometryAuxiliary.identityAnchor.*` | 严格精确身份锚的势能、特异性、闭合度、强度与地板配置 |
| `fallbackToKnnOnLowTrust` | 是否启用联合低可信回退 |

当前主配置中辅助补差硬上限为 `0.018`，结构与主题地板上限分别为 `0.012` 和 `0.006`。这些值仍受原有证据等级上限二次约束，不应被理解为新的无条件 Tag 奖励。

代码还支持未显式写入配置时使用默认值的细粒度参数：

| 参数 | 默认值 | 含义 |
|:--|--:|:--|
| `fieldSimilarityThreshold` | `0.50` | 连续场局部核最低余弦 |
| `strongContactThreshold` | `0.16` | 强接触势能阈值 |
| `weakContactThreshold` | `0.06` | 有效接触势能阈值 |
| `fieldKernelExponent` | `2.0` | 局部核衰减指数 |
| `maxFieldNeighbors` | `4` | 单 Tag 最大场邻居 |
| `candidatePositionDecay` | `0.035` | 候选 Tag 序位衰减 |
| `publicHubFloor` | `0.35` | 公共枢纽特异性下界 |
| `minClosureSimilarity` | `0.20` | Tag 到 chunk 闭合起点 |



---

## 10. 单日记本与虚拟联合索引

多个日记本搜索不是简单地让每个物理索引独立完成全套 TagMemo。

V9.1 将指定日记本集合视为请求级虚拟索引：

1. 只执行一次 TagMemo 增强；
2. 所有物理 Vexus 索引使用同一增强向量；
3. 合并各索引候选；
4. 在合并后使用同一 energy field 重排；
5. 执行统一全局 Top-K；
6. 批量从 SQLite hydrate 文本与真实标签。

这样可避免：

- 同一查询重复运行 TagMemo；
- 不同日记本使用不同资产代际；
- 每个索引先截断造成全局候选偏差；
- 多占位符调用重复计算同一增强向量。

---

## 11. V9.1 原子资产包

### 11.1 为什么需要资产包

传播依赖的不只是一个版本字符串，还包括：

- residual map；
- propagation kernel；
- pairwise view；
- 构建传播核的实际配置；
- 模型签名；
- 图代际；
- 算法版本。

这些物理资产若分别热更新，一个请求可能读到“旧 residual + 新 kernel”的嵌合状态。

候选曲线评估参数属于热调控面，不要求重建图资产。它们在每次重排调用开始时形成一致配置对象，并在该次同步评估中保持不变。

### 11.2 RCU 风格发布

V9.1 重建时创建全新 Map 和配置快照，完成校验后一次性替换活动指针。

旧请求继续持有旧 bundle，新请求获取新 bundle。

发布后的 bundle 包含：

- `version`；
- `artifactSig`；
- `graphGeneration`；
- `modelSig`；
- `effectiveConfig`；
- `residualMap`；
- `propagationKernel`；
- `pairwiseView`；
- `potentialFieldConfig`；
- `wormholeEdges`；
- `kernelDiagnostics`；
- `algorithmVersion`；
- `generation`；
- `publishedAt`。

### 11.3 单轨版本纪律

当前唯一生产版本是 V9.1，对外仍标识为 `v9`。

显式请求退休版本时抛出 `TAGMEMO_VERSION_RETIRED`，不允许执行 V9.1 后把结果标记成旧版本，也不允许实验身份静默回退。

---

## 12. 派生训练与数据库协调

### 12.1 原生五阶段派生训练链

现行 [`TagMemoEngine.doMatrixRebuild()`](../TagMemoEngine.js) 的完整训练顺序为：

```text
Rust Read Pool / memmap2 工作区计算双尺度统一几何 (computeMemoGeometry: Cone-AGS + Global Span)
→ Rust Write Actor 同事务发布 tag_intrinsic_residuals、memo_local_cone_diagnostics 与 epa_basis_cache
→ NativeKnowledgeRuntime.healthCheck() 存储健康核验
→ Rust rebuildMemoArtifact 构建有序共现传输图 CSR 并持久化至 rivermemo_artifacts
→ 原子替换 MemoRuntime 常驻 Arc<NativeArtifact> 并更新 JS 控制句柄
→ 重建并持久化 .vcpwf 双曲 Tag 扭曲场快照 (warmupWarpedTagField)
→ 重建并持久化 .vcpwc 全局双曲 Chunk 扭曲场快照 (prepareGlobalWarpedChunkIndex)
```

任一阶段失败均立即中止，不发布残缺代际；线上进行中的查询继续安全持有上一代 `Arc` 快照。

### 12.2 增量触发与主动全训

矩阵与双曲场换代使用 SQLite `kbm_memo_changed_tags` 持久统计的“唯一变更 Tag ID”数量（覆盖新增、删除与关系变动），而非 `file_tags` 写入次数。

阈值默认为当前基线 Tag 总量的 `1%`（至少 1 个）。达到阈值后进入默认 `300s` 的固定截止时间静默窗口，防止批量写入期间反复重训。

管理面板亦可通过 `POST /api/admin/rag-active-full-training` 主动触发全量重训（同步冻结最新 `RiverFix` 关系清单并强制刷新全部几何、传输图与双曲场快照）。

### 12.3 单写者 SQLite Actor 取代双驱动写租约

历史版本曾通过 JS 侧写租约协调 Node.js SQLite 连接与 Rust `rusqlite` 连接交接。现行架构已将中央 `knowledge_base.sqlite` 的所有权 100% 收归 Rust [`SqliteStorageEngine`](../rust-vexus-lite/src/storage.rs)：

- Node.js 进程不再持有任何中央库直连句柄；
- 所有摄取提交、删除墓碑、Tag 一致性修正、双槽索引背书与派生几何发布均进入同一个 Rust Write Actor 队列串行提交；
- 派生计算长耗时阶段仅借用 Read Pool 只读事务与 `memmap2` 临时工作区，仅在最终成果落盘瞬间提交短写事务，从根源上消除了跨语言 WAL/SHM 视图冲突。

### 12.4 运行时健康检查

每次统一几何与原生资产发布完成后，控制面调用 `NativeKnowledgeRuntime.healthCheck()` 验证 Write Actor 与 Read Pool 连接状态；若检测到不可恢复的 SQLite 损坏错误，系统立即置位 `databaseCorruptionDetected` 拒绝后续破坏性写入，保护现场待运维恢复。

### 12.5 统一 DailyNote 写入

外部 Agent 写入 DailyNote 必须通过统一 mutation 协调入口。

它保证：

- 多 Agent 写入 FIFO 串行；
- 写前等待数据库协调器空闲；
- 写后主动送入索引队列；
- 可等待 SQLite 与 Vexus 更新完成；
- move/rename 先删除旧路径，再提交新路径；
- Rust 派生任务不能抢占外部写入窗口；
- 前台提前返回时，后台入库仍保持内部有序。

这解决了“查询记忆、写入记忆、watcher 入库、Rust 训练”互相争抢数据库线程的问题。

---

## 13. 原生稳定文件监听

Rust watcher 对每个路径维护严格递增 generation。

文件事件流程为：

```text
notify 原始事件
→ 路径过滤
→ generation 更新
→ debounce
→ 连续 metadata 稳定采样
→ 再检查 generation
→ 根据最终文件真相裁决 add/change/unlink
→ 向 JS 提交 stable event
```

JS 只接受比当前记录更新的 generation，并丢弃陈旧事件。

rename 同时遍历旧路径和新路径：

- 旧路径最终不存在，裁决为 `unlink`；
- 新路径最终存在，裁决为 `add` 或 `change`。

---

## 14. Zero-shot 原创概念验证

V9.1 首次加入完全自造词、原创概念和私有知识体系测试。

这些概念不存在于公共语料，对模型预训练知识近似零命中。

实测表现表明：

- 纯 KNN 在缺乏词面和预训练支点时明显退化；
- 常规 rerank 无法补回未进入候选池的结构记忆；
- TagMemo 可沿私有知识体系内部的共现与叙事路径恢复关键上下文；
- 浪潮结果反复表现出“因 → 果”的排序偏好；
- 对连续记忆而言，前因往往比孤立名词定义更有价值。

该结果证明 TagMemo 使用了向量近邻之外的结构信号。

但应保持科学边界：

- 它不证明人类认知在微观上等价于流体力学；
- 它不证明当前方程是逻辑联想的唯一模型；
- 它证明的是宏观上可测试、可消融、可重复的寻址收益。

---

## 15. 版本演进与当前保留项

### V4：多点召回与结果多样性

历史贡献：

- Semantic Segmentation；
- Shotgun Query；
- SVD/Residual 结果去重；
- 偏振语义舵实验。

当前状态：

- 多点召回和结果去重思想继续保留；
- PSR 向量模块已删除；
- 对冲检索目标迁移到动态提示词工程。

### V6：无向脉冲扩散

历史贡献：

- EPA 动态激活；
- Residual Pyramid；
- LIF 风格传播；
- Core Boost；
- 语言门控；
- 标签语义去重。

当前状态：

- 作为 V9.1 查询感应与融合底座继续存在；
- 原始无向累计传播已被替换。

### V7：有向序位与虫洞

历史贡献：

- Tag 顺序位置；
- 顺流叙事；
- Intrinsic Residual；
- 动量；
- 残差张力虫洞。

当前状态：

- 顺序、残差、动量和虫洞保留；
- 单向硬切被双向阻尼替换；
- 虫洞改为固定预算内竞争。

### V8/V8.2：Potential Field 与有序双向图

历史贡献：

- 复用传播能量场重排 KNN 候选；
- 拓扑、方向和语义三轴解耦；
- Pairwise cosine 持久化；
- 顺逆流阻尼与反转守卫。

当前状态：

- Potential Field 继续保留，但必须使用查询级 energy field；
- 增加低可信地图整体回退；
- 有序双向事实矩阵成为 V9.1 kernel 的输入，不再直接作为无界传播权重。

### V8.3：工程性能与一致性

历史贡献：

- Rust EPA 密度残差采样；
- Anchored-GS IR；
- Rust 写租约；
- 派生任务队列；
- 数据库二阶段健康检查。

当前状态：

- 全部纳入 V9.1 工程底座；
- V8.3 活动算法轨道已退休。

### V9/V9.1：有界局部选择与查询诱导式曲线测地线

正式贡献：

- 对数证据压缩；
- 固定节点出流预算；
- 预算内虫洞；
- 入流枢纽校正；
- 软非回溯；
- 归一化有限时域场；
- 稳定 residual ratio；
- 固定锚增益；
- 正负派生状态缓存；
- 单轨原子 ArtifactBundle；
- 请求级并发隔离；
- 查询场在 Tag 向量空间的局部连续化；
- 查询场 `core/seed/emergent` 来源追踪；
- 候选文件有序 Tag 曲线；
- 加权覆盖、连续性、孤峰、弧长和闭合度联合评分；
- direct / structural / thematic 三级证据；
- 多个高势能查询锚点的语义直锚识别；
- 绝对标度、等级限幅且只奖励不惩罚的分数修正；
- LightMemo 固定三路 A/B 与接触 Tag 诊断；
- 评估热参数与不可变图资产解耦；
- 统一 DailyNote 写入协调。

---

## 16. 当前最重要的工程纪律

1. embedding 模型签名必须包含语义空间与维度；
2. Tag 向量变化时必须同时失效 Pairwise 正值、负缓存和 IR 状态；
3. Pairwise 低于阈值也是“已处理”，不能无限重算；
4. IR 邻居不足也是“已处理”，不能破坏缓存完整性；
5. Rust 实际配置必须回传并由 JS 验证；
6. residual、kernel、pairwise 和传播配置必须原子发布；
7. 查询必须持有固定 bundle；
8. 测地线必须使用查询级 energy field 及其来源图；
9. 候选曲线必须使用 `file_tags.position` 的稳定顺序；
10. 不得用绝对 Tag 命中数代替候选质量覆盖；
11. 无可信曲线候选必须保留原 V9.1 分数，不能统一降权；
12. 批次覆盖守卫必须适配稀疏曲线，不得沿用直接交集时代的高覆盖假设；
13. 主题共振、结构走廊和直接锚点必须拥有不同排序权限；
14. 曲线奖励必须使用跨批次稳定的绝对标度，不能把每批冠军强制映射为满分；
13. 测地线评估热参数应覆盖 Bundle 旧值，但不得热替换请求持有的图、残差和传播核；
14. 多索引候选必须合并后再全局重排和截断；
15. LightMemo A/B 必须在同一请求内固定比较 KNN、无测地线 V9.1 和开启测地线 V9.1；
16. Rust 写入必须持有统一租约；
17. checkpoint 与健康裁决必须由 JS coordinator 统一执行；
18. 外部 DailyNote 写入必须进入统一 mutation 队列；
19. 显式退休版本必须失败，不能身份伪装式回退；
20. 图传播必须受预算、跳数、状态数和涌现数共同约束；
21. 宏观有效性可以作为工程证据，但不能伪装成微观认知理论证明。

---

## 17. 后续工程化与算法精细化

当前大量生产 A/B 已确认方向有效，剩余工作主要是工程化和精细算法问题：

- 为批次级回退保留候选诊断，避免整批回退被误显示为所有候选 `守卫/0`；
- 增加曲线分、置信度、接触 Tag、覆盖、连续性和作用量的结构化日志；
- 允许可配置的一至两步低谷桥接，识别非相邻但逻辑连续的 Tag 链；
- 研究跨实体事件结构同构，例如“工程优势—降维打击—对手失势”；
- 进一步区分专有模型轴与“算力寒冬、AI行业”等公共背景轴；
- 将精确接触和强连续场接触的证据增益显式参数化；
- 对不同 embedding 模型校准局部核相似度阈值；
- 建立固定正样本、负样本、边界样本和低频原创概念回归集；
- 评估候选全集规模对批次覆盖率守卫的影响；
- 在不牺牲同步热路径延迟的前提下，缓存请求级 Tag 向量与枢纽统计；
- 将 A/B 结果沉淀为可机器比较的结构报告，而不只输出 Markdown 表格。

目标不是把某个测试样本强行拉到第一，而是让正确的多锚结构在不同候选规模和不同查询场下稳定获得更高置信度，同时让公共枢纽、孤立尖峰和错误桥接保持可控。

## 18. 总结

TagMemo 的演进不是不断堆叠比喻，而是不断把曾经有效但不稳定的机制改造成可测量、可消融和可恢复的工程系统。

V8.3 证明了方向：

- 共现关系有价值；
- 标签顺序有价值；
- 局部不可解释性有价值；
- 图传播能找回 KNN 遗漏的结构记忆；
- 查询能量场能改善候选排序。

V9.1 完成了传播底座收敛，V9.2 进一步校准了候选曲线读出权限：

- 高频证据不再线性垄断；
- 节点不能创造额外传播质量；
- 枢纽不能无限吸积；
- 短周期回流受到抑制；
- 远跳场受到有限时域约束；
- 派生资产拥有稳定语义与原子代际；
- 离散 Tag 交集被连续势场曲线取代；
- 文档 Tag 顺序成为可计算的候选路径；
- 场节点来源区分查询锚点与传播背景；
- 多个强语义锚点不再因 Tag ID 不同而退化为主题证据；
- 三级证据和奖励上限约束实际排序权限；
- 无证据候选保持原 V9.1 分数；
- 固定三路 A/B 可以诚实测量测地线净收益；
- 查询、训练、热调参和写入拥有清晰的状态边界。

偏振语义舵的删除也体现了同一原则：

> 正确目标不意味着任意实现都应被保留。无法被通用向量几何可靠识别的命题极性，应交给能够理解语言、条件和否定的提示词推理层；能够被长期共现与叙事顺序稳定测量的关系结构，则继续交给 TagMemo 动力学。

TagMemo V9.1 不宣称已经解释认知本身。它更克制也更实际地证明：

> 在长期私有记忆中，有限预算的有向结构传播可以补足纯向量近邻，并以可重复的方式恢复更适合继续推理的记忆链。