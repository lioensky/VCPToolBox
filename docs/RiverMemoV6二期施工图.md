# RiverMemo V6 二期施工图｜6A 几何收敛 → 6B RiverFix

2026-12-21 · pcg4a · rivermemov6 · 源码基点 30a0a4c2 · 设计稿 r3，未实施。承接 [一期研究图](RiverMemo几何统一与旧读出消融研究施工图.md)。本图不授权部署、修改生产库或发布关系。

**6A 改规律，不改知识；6B 改知识，不给候选保送。** 验收必须分别比较 V5、6A 无修订、6B 空库、6B 已发布。不得用修订掩盖基础回归。先冻结 6A 接口与结果，再做 6B。

## 0. 实验边界与真值

- 本地隔离 H:/VCP/rm-pcg4a-01，冻结代 1329，原始资产 9ee1d79f58…；原件只读，写入仅限一次性副本。无生产 watcher、迁移、外发正文或查询。向量、样本、密钥、逐题结果不入 Git。新编译模块按绝对路径加载，记录 SHA256、commit、features、模型签名、配置、资产及代际；默认构建不得依赖 pcg4a 环境开关。
- 回放入口 scripts/river_pcg4a_lab.cjs；run-EjRwWD 八臂，run-hy1e1q / run-eoIvu3 路线，pcg4a_split/cross/scale/lift/motion/order.py 为诊断仪，不替代原生打分。先收齐 run-53X1y5 六臂原生回环，未通过前协变结果仅算离线证据。注意旧脚本 Q5 引用 q6.json。签名不明或池、来源漂移时停止归因。
- 五题仅开发。10460 运输 #11→3、全开 #12；11220 是鸿蒙电脑；50792 来自检索研究记录。12916 装备实战运输 #13、全开 #2；9889 所在未点火分量无法靠 CSR 扩散抵达；7343 作为拓展证据独立标注。10883/10884、8776/8781 等建桥记录不充当独立目标。不同轨道不混算。

## 1. 6A｜确定性施工清单

### A0 基线闸门

1. 先锁 50–100 条分层题，至少一半为真实被动上下文梯度，补日常、旧钉子户、别名、同名异义、跨域、噪声、稀疏案例。按事件/近重复/时间分组切开发与封存，去除未来信息；无法重放者单列。冻结 query、scope、CoreTag、预算、目标与负例；盲标直接、解释、拓展价值。无可用本地向量不擅自联网。
2. 两条跑道：固定同一 observationHandle、同候选、同路线测读出，A→变体→A 逐项比对；改变图、源或召回则重新感知，按各自代际独立冻结，另报公共池和入池差异。固定请求覆盖 > 运行配置含 0 > 资产 > 默认。
3. 等价重构要求排名、并列比较器、候选及路由一致；浮点非逐位一致须预设误差且不得改变分支。行为变更默认硬门：同预算封存集整体及各层 Recall@30、直接证据 nDCG@10、拓展覆盖@10 均不下降，关键锚点不得新跌出 Top-K；报告每题输赢、配对区间与样本不足。相同机器交错重复测冷/热 p50/p95、RSS、SQL、构图耗时，超出基线重复波动须复审。封存失败回退，重调后换新封存集。

### A1 先合并可证等价的表达

- memo_pipeline.rs：统一 Local/Transfer 的尺度描述、残差诊断与求解契约，保留现有双场单遍 CSR、各自收敛、原始质量与阈值。若所有行和为 r，P=W/r，β=rα，τ=β/(1−β)，归一化稳态为 (I+τ(I−Pᵀ))⁻¹s，单位源原始质量 (1−α)/(1−β)。仅对满足条件的完整稳态成立；有限步、空行、裁剪场、Spike 不套用。不得直接删除 outboundMass 或把两尺度合成一个采样点。
- rivermemo_topology_v3.rs / rivermemo_wormhole.rs：单源预算账本，分列 base、field、path、graphRequested、graphBeforeProxy、proxyRequested、graphApplied、clip、final；保留 Noisy-OR 运算顺序、旧 trace 字段语义、ranking_score==final_score。9002/9179 三条差额已解释，不是额外虫洞 RRF。trace 开关不得改分。
- rivermemo_chart_rotation.rs / rivermemo_route_omega.rs：复用运输平面，记录 θ、参与振幅 h、实际偏转 φ（cosφ=1−h²(1−cosθ)）、源总流和局部份额。无运输、退化和固定焦点有测试；不新增热路径 SQL。

### A2 有行为变化的减法，逐项过闸

- 种差：分离父概念的背景剥离与候选门控输入；分别做移除单父、仅去门控、场参考 Q→T、保持 T 系数的残差对照。禁止关键词特判。检查 4693/11203 泛词反弹、9889 与 12916 退化。不得将 confidence 当布尔：现役残差 norm/0.1 有连续区间。
- 构图：A 双钟形对 C 仅身份钟形为首选对照；C 五题路线一致不是退休证书。B 全关、D 仅传导作负对照。只改一轴，复算完整 Spike 和双场。禁止以新权重硬凑原虫洞总数。
- 只在独立消融通过后退役 Path/Graph/首跳代理或投影；保留向量召回用途及无历史路由退路。词面部分覆盖、跨源竞争、q∪q′ 等额外改造分开立项，不混入等价提交。不得恢复见证 SQL、虫洞 RRF 或设 omegaGamma=0。
- A3 交付：默认构建与实验构建分离测试，原生单测、JS 契约、主动 LightMemo 与被动 RAGDiary 回归、可重放清单及逐算子保留/合并/回退表。即使只完成等价简并也可交付，收益不作硬指标。

## 2. 6B｜RiverFix 套件（以下均为拟议接口）

### B0 分层与唯一真源

- Plugin/RiverFix/{plugin-manifest.json,RiverFix.js}：仿 LightMemo 的 hybridservice + direct，initialize 注入 KBM，processToolCall 与受权管理接口共用命令层，shutdown 取消未完成探针。接入前核实 Plugin.js 实际依赖注入与预处理契约；不改聊天正文，不在每轮查询触发工具。JS 仅校验、展示、传递身份与取消令牌，不拼 SQL、不打分。
- KnowledgeBaseManager.js → NativeKnowledgeRuntime/N-API → rust-vexus-lite/src/riverfix/：catalog（库与版本）、compile（端点解析/行覆盖）、probe（原生双跑）、publish（代际发布）；更新 index.d.ts、写 Actor、读快照与请求级 Observation key。主动/被动共用同一资产路径。
- `dailynote/RiverFix/**/*.{txt,md}` 是人和 Agent 共用的编辑源；插件同样走文件 CAS + 原子替换，不另开 SQL 编辑通道。专属摄取分流必须覆盖 watcher、启动重扫和修复路径，禁止普通日记重复收录。SQLite WAL 是已收纳版本与代际的运行时真源。按规范路径、内容哈希幂等对账，稳定写入后事务解析；半写/非法文档标错保留上次有效版，目录离线或扫描失败不得当作删除。确认删除撤销该来源，其他文件与历史基础边不受影响；下次成功换代才从在线图剥离。
- 只向量化关系端点，复用同模型既有 Tag；新端点经宿主既有向量化管线去重入库，歧义、失败、未就绪不得静默绑定或带病编译。核对无 file_tags 的 Fix 专属端点纳入索引、GC 引用及代际保活。绝不产生正文 Chunk、普通共现或正文召回。
- 首版采用单库共享发布，不支持私有链接混入共享 CSR。只有允许全库共享且端点可见的事实才能发布；权限无法证明则保持草稿。后续私域须隔离图、缓存、探针与导出。

### B1 FixLink 库与操作契约

输入示例（仅提案）：

```text
Title: 车系关系
Link: 华为汽车 → 鸿蒙智行 → 尊界
Link: 尊界 ↔ MAEXTRO
Reason: 业务关联及品牌别名，非实体所有权断言
```

- 仅展开相邻有向边，双向展开为两条绑定边；不做全对、等价闭包或跨链推断。首版不支持 ≡。拒绝空端点、自环、无效字符、越限链、冲突版本；重复边归并并保留出处，不重复累计。允许合法环，测试循环放大。业务关系与别名分别记录 kind，不推导所有权。
- 拟增 fix_documents、fix_revisions、fix_edges、fix_probe_runs、fix_releases、fix_audit；稳定 docId/revision、端点 ID+名称快照、kind、方向、理由、证据引用、作者、范围、时间、父版本、内容哈希、状态。审计追加，删除为停用新版本；共享边按仍生效的来源集合编译。Tag 删除/重命名、模型代际变化必须复核。
- 工具：List/Get（同时报文件、收纳、在线状态）、Draft/Edit/Diff/History、Delete、GenerationStatus、BuildGeneration(expectedBase,expectedFixRevision)、Probe(candidateId,suite)、ProbeStatus/Cancel、Publish(candidateId,probeId,expectedGeneration)、Rollback。写入需宿主认证、幂等键和预期版本；回退通过恢复文件版本再换代。管理视图显示待增删改、向量就绪度、构建进度、代际差异与探针报告。
- 文件批量维护 → SQL 收纳与向量就绪 → 候选代构建 → 同代探针 → 授权发布。Agent 可手动触发构建，不必等常规阈值；与常规换代共用单飞队列，同快照合并，编辑不逐条触发。后台例行换代不得夹带未审新增，使用已批准清单并剥离确认撤销的来源；删除不得因无新增而漏调度。发布暂保留管理员确认，身份不取文本署名。

### B2 原生关系覆盖层

- 保持基础 CSR、原始向量、正文与历史来源只读。以 Tag ID 编译稀疏行差量，不能拿数组下标跨代复用。先试局部保质量覆盖：受影响非空行 W′ᵢ=(1−λᵢ)Wᵢ+λᵢ rᵢFᵢ，Fᵢ 为去重目标上的单位分布。λ=0 必须逐位退化到基线；强度只作实验扫描，未验收不定生产默认值。缺行/缺向量拒绝。显式关系存在≠查询必走，固定虫洞资格与普通边分别对照，保留 Ω、预算与自动选路。
- 编译统一邻接视图，更新受影响行排序、入流、虫洞位、普通两跳、逆向索引及相关缓存，Spike、双场、路线和候选一律同代；基础边与 Fix 来源分账，不能伪造文件见证。审查 AGS inbound/quantile、双场 Hub、快照等派生依赖，若固定几何必须显式标识，不能混用新旧视图。原 storage.rs 依赖仅 memo_tag_facts/derived_geometry，新增独立 fixGeneration 与组合签名，不直接废弃旧基图。
- 写 Actor 先构建验证不可见资产，代际 CAS 原子切换；发布期间旧请求固定旧快照，新请求只见完整新代。baseSig、fixHash、modelSig、configHash、scope、版本进入签名与共享句柄键。空库走现役快路。异常不发布；撤销按上个版本重编译并形成新代，基图变化禁止直接复挂旧资产。无查询期额外逐候选 SQL。

### B3 同一构建队列，两种发布策略

**管理面板管理员显式点击整图重新训练＝直接更新代际。** 按钮旁明示含待生效 FixLink 增删改及批量范围（包含 Agent 编辑）；该操作本身即对本批的发布授权，无需逐条批准、强制效果探针或二次 Publish。由受信管理端鉴权，不接受工具自报来源；非整图训练、后台任务及 Agent 手动 BuildGeneration 不继承直发权限。

直发前对账目录，冻结本批文件清单与哈希，等待对应 SQL 收纳和端点向量就绪。扫描不完整、解析失败、权限不符、端点未就绪或构建校验失败则保留旧代并列出阻塞项，不静默发布半批。构建后校验签名、依赖及图结构，CAS 原子切换，记录操作人、清单、前后代际；可选事后探针。冻结后新编辑留待下批；基代冲突不得覆盖。队列仅共享同签名构建产物，不共享发布授权。验收含积压 watcher、纯删除、多来源混批、构建中再编辑、并发 Agent 构建不越权及失败保旧代。

**Agent 提案路径：先构建候选代，再探针，最后授权切换在线代。**

冻结收纳清单及签名，绑定 CSR、双曲资产与 Link 覆盖层为一个 candidateId；仅依赖签名相同时复用未变资产。基图也变更时，对照为同一新基图+旧清单，另报相对线上总代差。探针绑定候选签名与对照签名，发布复用已测资产，不再重建。并发编辑留下一批；清单或基代漂移则拒绝旧票发布并重建复测。失败/取消不动在线代。验收覆盖原子保存、改名、共享边删源、末文件删除、断线重扫、批量单飞和跨代缓存隔离。

1. 只读沙箱，冻结基图、作用域与输入；计算 P₀/P₁ 的行质量、负值、端点、可达性、桥接分量、挤占边与分布漂移。对固定源、同 β，δμ=β(I−βP₁ᵀ)⁻¹(P₁−P₀)ᵀμ₀。单行改动可做秩一响应复用，不构造稠密逆；与直接双求解对拍。跨岛后按新图核验守恒，不强求旧岛守恒。
2. 真实端到端双跑：分别重建感知与点火，比较入池、首跳流、Ω/Ωₑ、胜出路线、实际角度、门控限制父、分项和最终名次。记录无效原因：未点火/未通行/路线落败/召回截断/读出抵消。不得把固定源差分当作端到端结果。
3. RF0 无改；RF1 单向；RF2 双向；RF3 两段链；RF4 具体车型；RF5 只改资格；RF6 多种子同度/频率/距离/预算匹配伪桥。用独立目标、同义改写、邻域负例、无关题、被动上下文，排除建桥文件和同源转述。监测 10460/11129/10640、11220 及泛幽默。记录收益、污染、最坏回归、总变差、延迟，不只看点亮。无独立样本标证据不足，不自动发布。
4. 报告绑定 revision、基图/配置/模型/二进制/题集哈希和随机种子；任何漂移强制复测。默认仅返回授权范围内摘要，正文与逐题明细留隔离区。限制并发、工作量、内存和超时，支持取消与清理，禁止污染在线共享句柄。

### B4 交付闸门与顺序

先做只读 RF0–RF6 验证最小可行性，再接库表与 CRUD、探针作业、原子发布、管理视图。必须通过：空库与 λ=0 等价、并发编辑冲突、重复导入、越权/跨域、缺端点、过期探针、取消重启、崩溃恢复、发布与查询并发、撤销恢复、零正文污染、默认构建双入口回归。只在隔离库演练迁移和回滚。若桥已通但读出否决，独立回报 6A，不在 FixLink 内塞候选 ID 或临时加分。

## 3. 进度与交接

- [x] 二期路线与证据边界成稿；未改运行区。
- [ ] A0 原生回环核验、冻结题集和基准；A1 等价重构；A2 单变量消融；A3 非劣验收。
- [ ] B0 接口核对；B3 只读探针原型；B1 库管理；B2 发布；B4 双入口验收。
- r2 已定：txt/md 物理日记本、SQL 收纳、端点向量化、批量代际构建后探针。r3：Agent 手动构建不等于发布；管理员面板显式整图重训直接换代，后台自动发布新增关系未开放。Git 提交、同步与部署分别授权。

### A1 施工记录 · 2026-12-21
- b4478–4481：run-u1PM81 六臂 35 文件/70 轨检查、10 回环通过；398 条折叠向量只用于压力测试，不算完整梯度。
- b4482–4484：运动诊断；run-hrFHQa 内部回环通过，跨构建 Q5 普通 river 首层候选漂移，尚未通过严格等价验收。
- b4485–4486：lazy_tag_routing 只核对 SQL 基线元数据，普通检索 ensure_routing 从 SQL 冷构图。cold_graph_schedule_probe 固定 512 行、排序邻接后四组双建：单线程全 0 差异，4 线程分别 147/88/159/150 行不同。--serial-rayon 仅是隔离对照，不能当性能基线；不改 ef 默认值。后续需同图复用或确定性构图、实库对拍及独立性能测试。

### 6A 主轨裁决 · 2026-12-21
- b4488–4492：68 项 Rust 专测通过。run-i4K6qt 对 run-hrFHQa，五题 warpedRiver 候选与排名分一致（扣除新增预算账本）；普通 river Q5 冷构图漂移单列，不改生产 ef。
- b4493–4494：run-axdRMK。莱恩确认保留现役属门控与种差混合，不为华为改单。Drop1 使 10460 得分升而名次 12→15；T/Plus 使 12916 从 2 降至 3/4。仅作实验，不改默认。
- A2.2 复核既有 A/C（run-ZB7lI4 / run-bCdUSr，warpedRiver，mask 6）：五题 Top5 集合各 5/5，Top10 合计 49/50；Q3 出 9891 入 8192。胜出路线权重有变，只保留身份钟形并非严格等价；须独立评估，不能直接切默认。扩样非劣未验收。
- b4496–4499：莱恩选择 C 为 6A 简并方向。orderedCooccurrence.semanticGainMode=identityOnly（需语义增益打开），钟形仅参与资格，虫洞增益及保留预算仍间接影响流量；缺省/legacy 走旧构图。配置入签名，切换须重新构图。未改生产配置。两种构建各 17 项构图测试通过。无 pcg4a 特性 Release run-CymG1e / fa08ce30e676 对旧 C run-bCdUSr / 723d80d9e3b2：CSR 四数组与 10868 虫洞一致，warpedRiver 五题八臂 40 组候选次序、分数、胜出路线及 5 回环一致。对拍命令 python scripts/pcg4a_identity_check.py run-CymG1e。证明实现复现旧 C，不证明 C 与 A 等价或黎曼已完全替代钟形；默认切换前仍需扩样、构图峰值内存与耗时验收。

### A3 工程验证（非封存非劣验收）
- b4501–4503：默认 cargo test --lib 270 通过/1 ignored；隔离 a2-identity.node SHA256 118b72cf5125a599b2a35f1e39b67c7714582d10327dd65bf3df5903eaedb8e4，nativeMemoManifestCompatibility 通过。旧 ragNativeChainAudit 在原版与新版均报 warped insufficient joint coverage（3 个 Tag，默认最少 3 邻居），旧审计未过。新 riverV6NativeInjection 以 3×8 合成 Tag 验证两模式原生联合召回、真实 RAG 占位注入、同代签名与域外排除，2/2 通过，不代替旧审计全部断言。
- 仅隔离目录：PCG_ARM=A 或 C，node scripts/river_pcg4a_lab.cjs --freeze 12345 --stress（C 追加 --identity-only）。同机重构 legacy 8036b57ef433 与原冻结 9ee1d79f58 的 CSR 边结构相同，1460 权重不同，峰差 1.11e-16，成因未定，不混用。A/C/C/A run-qxoj42、856Wxw、3KMQhn、GwIuzn；同模式跨进程 64/64 重现，A/C Top1 63/64、Top5 316/320、Top10 636/640。两轮构图耗时 A 2884/2953 ms、C 3030/2841 ms，构图结束进程峰值 RSS C 多约 22 MiB。只使用折叠向量，无文本、BM25、显式焦点及胜出运输，不是召回质量指标。封存集、完整多轮梯度、性能非劣仍未验收；保持缺省 legacy。

### RF-B 第一轮（b4505–4509，2026-12-21）
- 隔离 pcg4a rfb.node eeb50fa2cdc8，legacy 同机重构，PCG_ARM=A PCG_RF=direct PCG_LAMBDA=0.25 node scripts/river_pcg4a_lab.cjs --freeze 1 --rf-main。只改既有边，按源行分配，资格独立；未强制选路。AB base/zero 132lTS/96Ah7P 与主轨 k30 base 1ryQwz 的30项 ID/分数一致。以下均 run- 前缀。
- Q1 华为汽车的幽默操作，全部同池30，10460：基线12；gate zBgWey、flow NxWsxC、direct .05 8SGJqJ 均12；direct .10 P19VaM 与 .25 1Xe6hp 均17。model COPp8F 13；loop UUZvCp 20；ring AQNLwT 16。both kaXki5 17、chain IXIwyW 20（超时后由落盘签名配置确认首读，回环未确认）。未注明强度为.25，gate只改资格。主轨只测原句，未覆盖外部影响或 RF6。仅证明此网格无修复，非否定循环岛。下一实验隔离资格与分流，固定旧路线做因果对照，避免将单首跳换道混作传播收益。

### RF 事件方向与逐边权重提案（2026-12-21）
- b4511：仅换事故舆论查询，rK29hu→DCtVrS，同池 30，实体直连 λ=.25 使 11124 从 6→3，10460 从 16→14；原查询同一修订 10460 从 12→17。
- b4512–4514：run-Ld8bod，rfe.node ed1080c0fbf0，原查询，借自然胜出的 40770→39492 保留原 pins、固定图与候选，只换旋转端点。原授权 .42488759 下 base/source/target/both 的 10460 名次 12/12/16/13；仅换源距第十差从 -.019286 缩至 -.015264。双换扫旋转比例 .25/.75/1 时 10460 为 17/12/12，11124 为 4/3/3；基线回环一致。非新节点自然点火，非 CSR 权重扫描。
- 莱恩提出 Link 可定义权重。待确认语义：单向边可指定 weight=w 为分配的源行质量比例，去重后 λᵢ=Σwᵢⱼ<1，W′ᵢⱼ=(1−λᵢ)Wᵢⱼ+rᵢwᵢⱼ。0 表示禁用该贡献（不删除历史边、不新增资格），缺省不等于 0；超配或同边冲突拒绝并报来源。对外展示原权重、分配额、最终边权、实际首跳份额和 Ωₑ；不得把 weight 当作 Ωₑ、旋转比例或候选奖励。正式解析器、缺省策略与新端点接入未实现。

### RF-W 属见证反事实（b4516–4518）
- 隔离 pcg4a rfw.node baf39547c136，PCG_ARM=A PCG_RF=base node scripts/river_pcg4a_lab.cjs --freeze 1 --witness。两个事件 Tag 各仅见一文件。对照单跳继承目标向量为额外属证据，逐父取最大亲和后仍取最弱父；不改历史 file_tags。并非现役传导 Link 已能修复。实验 trace 的 bestTag 仍指原 Tag，不能作为新增见证归因。
- Q1 FmGrQD、事故舆论 ZTnAnW，华为汽车单目标与四目标组同效，原图内仅两项目标得分变化；同题候选与路线不变、撤销回环一致。MUfGVO 仅四目标普通 CSR 分流 .25 未改善 Q1 两项目标排名。具体逐题数据留隔离区。未验证泛化、负例、权重标定及新入池；非生产策略。

### r4 首版生产契约（覆盖前文冲突提案，b4520–4524）
- 莱恩确认 AI 按目标集合与竞争集合的特异性残差挑 Tag，避免把全库罕见直接等同于归属。AGS/NNIL 自动选点不列入首版。Link 默认仅单跳 Witness，不改 CSR、点火、旋转或候选集合。无权限证明的文档不得发布。
- 必填 Title、至少一行 Link，选填 Reason。例 Link: 甲 → 乙 → 丙 [0.5]，链仅展开相邻边，↔ 双向，不混向；省略权重为 1，w∈[0,2]，0 禁用。每父亲和 A 与见证端点余弦 C，仅 C>A 取 min(1,A+w(C−A))，各边以相同原始 A 独立求最大，父间仍取最弱。不把 w 当 CoreTag 点火或旋转强度。
- 已落盘 Rust 解析/previewRiverFix，保留目录普通扫描、修复和摄取防线，SQL 草稿 stageRiverFix（显式墓碑、版本 CAS、历史来源），默认资产空索引与读出、fixWitnesses 诊断。默认构建专项 40/40，JS 9/9。实验 rfw2.node cc8db2768a5a（早于 SQL 接口）run-hteFi1、run-yNn0jd；0/撤销等基线、1 等旧 RF-W、未关联 28 项分数不变。只验证隔离注入，不证明线上加载或泛化。
- 接续：核验默认构建 NAPI/Write Actor；文件 CAS 和漏扫对账、SQL 版本读取、唯一端点绑定及向量化/保活；授权清单编译、组合签名、持久化与冷恢复、原子发布/撤销及双入口；插件与管理端。未接通前不可部署或将 RiverFix 目录视为生效。

### B1.4 / B2.2 第一段 · b4526–4534
- KBM.riverFixCatalog.reconcile(confirmed) 按需双扫，缺目录失败，缺文件仅报 missing；显式确认 path+revision 后再扫才写墓碑。未挂自动 watcher。syncRiverFix 读清单或经 Write Actor 整批 CAS，非法文本回滚。双扫不能代替文件编辑 CAS，确认删除与写入仍需发布前再次对账。
- checkRiverFix 输入显式 [path,revision,digest][]，只读事务内验版本及正文、同边去重、权重冲突拒绝，精确绑定既有 Tag，检查维度和有效性，生成临时 WitnessIndex 后丢弃，仅报告就绪与内容指纹。未绑定模型、共享权限或在线代，不可作为发布票据。缺向量只报告，不调用外部服务。
- 隔离默认特性 debug rfcheck.node b55674ccbcae，tests/riverFixCatalog.test.js 1/1（真实 Actor、并发、故障回滚、重开、端点、清单乱序与撤销）；Rust riverfix/path 6/6。接续文件 CRUD/CAS、端点向量化保活、权限清单与持久发布；不部署。

### r5 先验声明与非对称端点（b4536–4539，覆盖前文端点保活提案）
- Link 仍为候选 Tag → 归属概念的一跳 Witness，既非逆向边，也不执行查询侧 Associate。两端均无日记仍可收纳。预检按普通 file_tags + files 绑定源，无引用方向 RF_DORMANT_SOURCE，不请求目标向量；下一次编译重判，非自动发布。ready 仅表示有效子集预检通过，须区分 edges / compiledEdges / warnings，禁止据此空代覆盖在线资产。
- 目标优先复用库内向量，否则独立 fix_semantic_vectors(model,dimension,name)，负槽仅在候选代有效，不能作为普通 Tag ID。KBM.riverFixCatalog.prepareWitnesses 默认只读，显式宿主 provider 才补缺；每批≤128，Actor 内复核清单及缺口。未接实际网络提供者。普通 tags 表没有逐行模型签名，发布前需验证整库模型与权限，复核源引用及休眠转激活，保留语义槽名映射，完善缓存回收。
- 隔离 rfprior.node 846150f63a1c 默认特性 debug；Rust 专项 40/40，Node 原生目录集成 1/1，合成向量验证双向分别休眠、缺口、错误回滚、缓存重启复用与模型隔离。尚非正式在线代际，继续编译持久化、授权发布及冷恢复。

### B2.2 候选快照 b4541–4544
- 默认特性 riverFixCandidate(dbPath,input,inspect)：false 接收 JSON {baseSig,modelSig,manifest,fingerprint}，验证基础资产存在/ready/模型、重算清单指纹，拒绝空有效集。按规范序列化清单、槽名映射、边、向量、基代及模型，内容寻址，Actor 幂等写入 fix_candidates；true 按候选 ID 校验冷解码并返回摘要。不是发布凭证，读快照与写入之间的变化容许形成历史候选，不得据此切在线代。
- rfcandidate.node b3dd4b6c6871（隔离默认 debug）目录 N-API 集成 1/1：重复构建、模型和过期指纹拒绝、撤稿后拒绝重建，重开仍可读取旧候选。Rust 42/42：冷解码正 ID/语义槽、方向和权重、损坏拒绝。未测线上代际恢复。
- 接续：候选探针及发布重新核验完整清单/撤销、共享权限、模型与维度、当前基础及依赖、授权身份、预期在线代 CAS；显式空代撤销独立授权。在线快照需绑定 Observation，候选不可直接挂到现役查询。补快照配额与回收。

### B2.2 双 Witness 内存 b4546–4550
- 编译与冷读按目标入池，按边只存 ID/权重。模型+向量内容弱池，Arc 共享，最后持有者释放载荷。v1 借用序列化、顺序读取向量尾表，SQL 借用 BLOB。进程内本模块活动 FP32 容量限 256 MiB、池 32768 项；预检/缓存补写/候选任务竞争返回 RF_WORK_BUSY，非排队。非进程 RSS 限额，未含 SQL、载荷、行元数据及未来探针。
- Windows 默认 debug，python scripts/pcg4a_witness_memory.py <cargo test --lib --no-run 的 exe>。合成单源、3072维，两份权重不同，逐目标校验 Arc 指针。扣空载后双持/冷峰 MiB：1000 全换 26.63/38.31、只改权重 14.66/26.32；5000 全换 123.49/182.11、只改权重 63.39/121.99；10921 全换 266.64/394.74、只改权重 135.42/263.51。旧全换峰 532.24。非线上或全图压测，极限仍超 256 MiB RSS 目标，需联合准入和 Release 实库复核。
- rfstream.node 2a34a15faa05，目录集成 1/1，Rust 专项 43 通过、1 ignored 单独跑 6 组，pcg4a cargo check 通过。下一步授权发布与 Observation 生命周期绑定；不得把候选读回当作已发布。

### B2.3 / B3 第一段 b4552–4560
- fix_releases 追加式 CAS；仅可信宿主 KBM.riverFixCatalog.release(request,authorize)，审批回调须验证身份、全库共享资格并绑定 action/candidate/expectedGeneration。NAPI commitRiverFixRelease 是内部存储原语，不认证 actor，严禁直接挂工具/路由。宿主先核对目录，Actor 内复核全部非墓碑收纳版本、基图与依赖并重编比对，撤销单独核对现役候选。基图换签后旧覆盖不匹配则不挂载，非自动迁移。基图使用 tagMemoEngine.modelSig 而非配置原始模型名。
- MemoQueryObservation 强持有同事务 release 快照；独立读按事务取头；LightMemo 双观察代际冲突拒绝。probeRiverFix 固定候选≤256，同观察两份临时读出池，返回 ID/排名/分数，不颁发审批票。调用方负责授权范围。未接真实身份、端到端探针、取消、插件或管理面板。
- 默认 debug rfcas.node de8010b6890e：目录与发布跨代续读/冷重开/撤销/全量清单冲突/探针权限 1/1，KBM 联合查询与 RAG 注入 legacy/identityOnly 2/2（模拟审批，未证明排名提升）。最终专项 43 通过 1 ignored，pcg4a check、git diff --check 通过；b4557 全量 cargo test --lib 277 通过 2 ignored，b4560 后未重跑全量。上线前补真实授权、基图换代协调、缓存失效、全量重编占用写 Actor 的性能与内存评估、实库 Release 及封存集。未部署。

### r6 共享文件与真迭代（待实施，覆盖此前冲突提案）
- 不建 Agent 私有草稿库。文件是共享关系声明，SQL 记录已收纳版本与向量，生产只认发布快照。编辑/删除/补向量均不直接切代。管理员强制迭代按最新稳定全量真数据（含 AI 已写未 Apply 文件）发布，不受旧候选或验证票限制；复核发现漂移则重新冻结或报冲突，不回写旧图。目录异常不能推断全部删除；确认删除末条有效关系支持显式空覆盖。基图与修订需一致交付，失败保留旧组合。
- 扩展 RagTuning.vue 既有 Tag 一致性 preview/apply：文件↔收纳清单↔按当前基图应有的有效关系及休眠状态↔实际在线快照。分别显示版本/来源差异、方向权重及多来源归并、缺失与多余边、模型/维度/向量完整性与绑定、基图错代。预览只读；确认修复按需补向量再复检，不把正常待发布差异当损坏，不隐式发布。普通 Tag 修复后若基图失效明确提示重建。
- 记忆大师 V3 负责日记原子性、事实冲突与 Link 维护；不引入复杂角色体系。工具提示词仅给专职 Agent，写操作建议复用宿主可信身份/工具范围，不能以文本署名证明。编辑共享文件后按需刷新，Probe 与 Search 对同一候选，Apply 仅推广已测完整快照；文件、基图、在线代或向量漂移则重新验证。未接插件或面板。

### r6 管理侧第一批 b4563–4571
- 共享目录 files/change：新建 expectedHash=null，改删比对摘要，宿主串行化，同目录临时文件、独占创建/替换；外部编辑器仍有检查至替换间隙，非跨进程 CAS。staged:false 表示文件已改但未收纳。每 30 秒按需双扫，连续缺失复核墓碑，目录消失不撤销。未测试长时轮询。
- Tag 预检附 RiverFix 文件/收纳/在线差异，Rust 核对 SQL 来源行、方向、权重、当前编译指纹、实际候选、向量、基代；未收纳先确认收纳并重扫，有缺口再单独确认调用现有向量服务。文件漂移时暂不声称磁盘图已比对。差异按槽 ID 汇报，负槽重排可能多报。损坏、冲突只报异常，不自动重写。修复不发布。
- 管理员全量重训练 reason=admin-panel-active-full-training 只在构图前冻结稳定目录；同一 SQLite 写事务提交基图与覆盖头，非空发布比对清单、指纹、代号；显式空目录可清空，目录离线且有旧覆盖拒绝；全休眠不静默清空。前序几何计算和后续双曲预热并非该事务的一部分。普通后台基图换代尚未迁移已发布关系。RAG 查询缓存加入本宿主 epoch。
- 隔离默认 debug rfjoint2.node cfbe41fa32c4：目录 1/1，legacy 与 identityOnly 2/2，含模拟补向量、旧预览拒绝、全量发布/删末文件、文件并发、缓存键；Rust 专项 43 通过 1 ignored，pcg4a check、vue-tsc、git diff --check 通过。管理路由/调度 20 通过，另 watcher+管理 9 通过（有重叠）。未浏览器实点、无外发、未部署。
- 接续：Plugin directContext 仅见 requestIp/sourceNode/fromToolBridge/pluginName/signal，无法靠文本署名确认记忆大师。需接专职工具作用域或宿主可信注入；Agent Probe/Search/Apply 票据、提示词、后台换代、损坏向量修复、Release 实库验收未完成。

### r6 RiverFix 插件 b4573–4577
- Plugin/RiverFix hybridservice/direct，requiresKnowledgeBaseManager，复用已初始化 LightMemo。Status/List/Read、Write(path,text)、Edit(path,expectedHash,text 或 target+replace)、Delete(path,expectedHash)。Refresh 可显式 fill=true 补缺；冻结全部共享文件，候选持久化但不发布。空覆盖仍走管理员。Probe/Search 传 candidate、query、folder，Search k=1..20；复用 LightMemo warped 池最多 256，原生同观察双跑，非独立建图，返回门控和归因或候选正文（每项上限 4096 字符）。
- 单进程一个有效刷新，15 分钟，两种检查均成功才给 ticket；Apply(candidate,ticket,confirm=true) 重核并提交全量共享候选。票据证明执行过而非质量通过、非身份认证。插件串行忙拒，重启丢票；不更改统一 WS 审核名单或提示词。生产前宿主须控制工具可达范围。无 AI 清空路径。普通后台换代继承、候选回收、实网和 Release 验收待办。
- rfplugin.node b82810f6d7fa 隔离默认 debug：两构图模式真实原生数据库、LightMemo 和插件十命令联调（合成向量、模拟 pluginManager），撤票、文件漂移、域外排除、提交后新查询读代通过；目录集成 1/1。默认桥接器 Status 烟测使用模拟 KBM。Rust 专项 43 通过 1 ignored，pcg4a check、LightMemo 与元数据 27 项通过。未上服务器，勿仅复制插件目录配旧 KBM/native。

### r6 全局 notify 分流 b4579–4584（取代 30 秒周期扫描）
- NativeKnowledgeRuntime 在原 dailynote VexusWatcher 上启用 RiverFix 事件，复用原生去抖、稳定性、代号与有界队列；不另开监听。普通路径过滤/初扫/Tag 修复仍排除 RiverFix。JS 既有 100ms drain 分流，75ms 合批后按路径/子树双读，缺失再复核墓碑；根目录离线不删。启动、overflow/rescan、超量与失稳补偿走全量；不自动向量化或发布。作用域内仍枚举祖先目录和读取 SQL 清单，不是纯 O(1)。
- Windows 默认 debug rfnotify2.node 5612321301cf：真实 watcher 新增、替换、删除、移入移出子树、根目录离线、普通日记隔离，模拟 overflow；Node 合计 12 通过，Rust 9 通过 1 ignored，git diff --check 通过。未部署；要求匹配的新 JS 与 native 同步。