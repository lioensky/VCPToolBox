# VCP Context Lens V1 · 三协议上下文楼层投影桥施工图

> 2026-12-14 当前里程碑以 §9 为准：Responses 首包上下文编译。§7–8 的生产放行条件仍有效，不是离线编译验收前提。

2026-12-13 · p3l57 · 设计评审稿，非运行时承诺。源码定位基线 98db1f6e 工作树；行号仅作导航。

## 1. 范围与红线

统一插件可读写的上下文，不统一供应商请求。原生树为唯一回写底稿；一次请求一次建索引，各阶段更新投影草稿，出口一次编译。无编辑时解析后的原生 JSON 深相等（不承诺原始 HTTP 字节）；只改一块时差异只能落在其许可路径。未触及的字段、缺省、空值、顺序、媒体引用和扩展保留。不把原生请求降到 Chat 再升回去。

只给普通预处理器 model、楼层、role、文本/媒体块和 VCP 身份。既有插件配置、signal、时间绑定沿独立运行参数传递，不借此泄露原始 body。原生推理、工具声明、调用与结果、签名、未知事件不进入普通视图；历史中作为普通文本保存的工具记录不据正则臆删，沿用现有保护规则。工具执行器、预算器等特权消费者另走内核。V1 不建设云文件上传、工具增删、视频声明、响应流收集或跨轮恢复；完整保存入站状态不等于实现了出站签名采集与续传。

### 1.1 两条时间线（莱恩确认）

- VChat 新请求：以前端本次实际发送的持久化历史为输入。纯工具摘要、含完整回执的摘要均为历史文本，保留现有文本保护与 RoleDivider 分割语义，不反推原生调用或补 ID。Tavern 深度按规则执行时的可见楼计，含此前插楼，不预数未来裂解结果。
- 当轮后端 ToolLoop：首轮提交后，原生请求、回执及签名由循环维护，续跑不重进预处理，不续租投影票据。无需跨轮保存血缘或按文本恢复工具树。此为主路径契约，接线前核对重试、压缩重建及旁路入口。
- 外部原生客户端首包自带历史工具事件仍须无损保留；隐藏组约束限于确有该类输入的场景。确定性指给定阶段输入、规则和已解析变量的结构操作，不要求跨请求动态值相同。
- 联合验收：同一轮多次工具续跑，Tavern/Divider 各仅执行一次（启用时）；下一请求分别回放两类历史，校验回执内角色标签不误切，且无重复注入、无原生事件重建。

## 2. 实勘边界

- routes/protocolBridge.js:1242–1299,1442,1495,1527：现有 Responses /v1/responses 与 Gemini /v1beta/models/{model}:generateContent 或 streamGenerateContent 经本机 HTTP 转 Chat；/v1/messages 不在本期。原生新路径须在降维前分流，旧桥保留作显式兼容模式，禁止同请求跑两次插件。
- modules/chatCompletionHandler.js:853,1004,1064–1099：requestId || messageId；已有模型重定向，Tavern 在变量之前且早于语义选模。model 表示当前阶段有效模型，选模后刷新，原请求名、路由名私存。Gemini 模型来自路由。不能把第一次看到的 model 冻死。
- 同文件 1164–1319：变量逐消息/块复制与替换 → 配置顺序插件（跳过 Tavern，静态占位符、媒体选择有特殊分支）→ 后处理与 detectors → RoleDivider。不能仅包装 Plugin.js。1328–1397：预算、裁剪、回填、loopCompaction、OneRing 元信息及请求启动；282 的 copyArrayMetadata 复制非索引属性，数组 JSON 克隆不能代替它。
- Plugin.js:810–837 调 processMessages(messages, config)，普通异常返回传入数组，AbortError 另行传播。插件先原地写再抛错时，返回值不能证明成功。新调用层须有明确成功/失败信号。
- Plugin/VCPTavern/VCPTavern.js:383–389,534–656 同时有原位替换、嵌入、system/首末及每个 user/深度 splice。modules/roleDivider.js:1502–1581 有多块缓冲、切分和保护恢复。Plugin/ContextFoldingV2/ContextFoldingV2.js:203 整数组 JSON 深拷贝。Plugin/OneRing/OneRing.js:924 起含时间绑定及顶部连续 system 前缀的 Memo 收尾。RAGDiaryPlugin.js:1034 起经 Timeline 分发，1094 附近有 system/user 判定。
- 上述是定点核查，不是全部写点清单。接线前补查 handler 前置处理、循环内重入、旁路请求、插件内部吞错、媒体消费、缓存指纹及所有非索引属性；逐项登记读写能力和旧基线。现有 tests/protocolBridgeResponses.test.js、roleDividerToolResults.test.js、oneRingUntriggeredPassthrough.test.js、contextEmbeddingWiring.test.js 等作回归入口。

## 3. 最小契约

```ts
type Role = 'system' | 'developer' | 'user' | 'assistant';
type Part = {vcpSig:string, type:'text', text:string}
  | {vcpSig:string, type:'image'|'audio'|'video'|'file', mime?:string, ref:string};
type Floor = {vcpSig:string, role:Role, content:Part[]};
type Projection = {model:string, messages:Floor[]};
```

规范层一律数组，单字符串也是单文本块；无编辑保持原形。媒体 ref 是请求内只读句柄，不是可重放 URL；普通插件不自动下载、解码或展开。需要实际载荷的媒体处理器由内核专门适配，未知媒体不可降级成空文本。新楼由桥分配签名，插件不自造。系统头及对话同为楼层，内部记录所属区域；可见编号只用于展示。VCP 签名不拼入文本。

私有 Session 保存 raw、外部 messageId/requestId、独立随机请求域、单调序号、节点表、原生槽位/间隙、保护组、编辑记录、数组元信息、historyCompleteness。没有外部 ID 仍可工作；同 ID 重试、分支和并发不共用表。签名是不透明局部票据，例如随机域 + f/p + 序号，仅查表，不是内容哈希、供应商签名或认证凭据。每块绑定父楼、原始路径、类型、保护策略；父楼绑定区域及原生顺序。内容改变不换身份；复制/派生必须领新票。原始哈希仅可作调试校验。拒绝外来、重复、过期、错父、错类型和丢失来源；不按文本、下标或相邻相似度猜测。入口仅白名单投影，不接受客户端提供的票据；出口从底稿按路径写，不递归删除上游同名业务字段。内部票据不进提示词、日志正文、向量键、历史、插件持久化或网络。

## 4. 三种适配器

|原生入口|投影|提交|
|---|---|---|
|Chat|messages 中普通角色；字符串/多块；tool、调用字段内核保留|保留原 role、name、类型、扩展；含调用的混合楼只允许确认独立的文本编辑|
|Gemini|systemInstruction 单独头区，contents 中 model→assistant，user→user，parts 逐个绑定；thought、functionCall/Response、未知块隐藏|回到原头区和 parts；不合并相邻同角色，不移动签名、不拼接跨块文本；缺省角色仅在能确定语义时投影|
|Responses|instructions 独立头区；input 字符串虚拟 user 或数组中的消息；原生 developer 保留；reasoning、调用/输出、引用、未知 item 隐藏|保留 input/output 文本类型、id、annotations 等；单字符串仅在结构增加且目标允许时升为消息数组；instructions 不擅自改成 input 消息|

头区逻辑 system 仅供占位符等读取，不等于权限可互换。developer 不自动提升到 system；旧插件需逐个确认是否匹配。Gemini 无法表达的对话中间 system/developer 插入默认拒绝，不静默前移、伪装 user 或拼回头部。签名关联的块及依赖组默认不允许改写、切分、重排或删除；无法确定绑定范围时扩大保护至整组。普通插件可见的关联正文只读，禁止修改时返回结构化冲突，不泄露签名。隐藏项不能导致最后一条 assistant 被误判为本轮真人输入；纯工具续跑不重进首轮插件链。

## 5. 签名只回答来源；位置由带方向的边界回答

对原生楼层序列及每楼块序列分别建有序槽位。隐藏节点保留在原位，不投影成假楼。若原生 A,H1,H2,B 投影为 A,B，则 after(A) 在 H1 前，before(B) 在 H2 后。仅凭返回 A,X,B 无法判别。若 H 与某楼组成不可分割组，落点进入保护区直接拒绝，不自动跳到组外。头区与正文边界由适配器单独验证。

最小内部操作（不是给每个插件开放整棵树）：

- replaceText(partSig,text)：原块原位；同一阶段后续操作读最新草稿。
- insertBefore/After(floorSig, floors[])：桥发新楼及块票，按传入顺序插入。每次调用在当前草稿上执行，连续同锚操作遵循实际 splice 顺序；无楼时显式 begin/end + 区域。块级新增同理。
- split(floorSig, fragments)：显式记录来源块/片段范围、角色、媒体归属。原楼原块退役，所有片段新票并记录 lineage；仅一处承继允许保留的原生元信息，不复制供应商 ID。无唯一归属的扩展、隐藏块或保护组跨切口拒绝。未切分的媒体保持原生引用和顺序，迁移父楼由 split 授权并重发票据。
- removeGroup 仅供内核预算/裁剪按闭合依赖组执行；普通插件缺楼不代表删除。V1 不推断 move、merge、跨角色替换。物理上无法表达的编辑必须在阶段提交前报告。

### 5.1 Tavern：在规则执行时定位，不在返回后猜位置

- 保留现有规则解析、变量时序和排序。embed/清理走原块 replaceText；无文本时显式新增块。结构注入在原 splice 点改用带方向的插入；模板只复用值，每次由桥分配独立楼票与块票。
- all_user 对每条规则冻结当前 user 票列表，逆序执行；本条插出的 user 不递归，后续规则看得到。连续 after(A,X)、after(A,Y) 得 A,Y,X。禁止按锚点聚合后改变顺序。
- 深度阶段逐规则读取当前序列，含此前插楼。Lens 模式确定按可见楼数 N：0<d<N 选 before(floors[N-d])；d>=N 选首个 system 之后，无 system 不插；非正不插。只接收整数深度。隐藏事件不计深度，与旧 Chat 含 tool 计数的差异需以对照样例评审，不能无声切换。首末用户和 system 锚点也必须校验协议区域。

### 5.2 RoleDivider：复用扫描器，增加来源输出

- 在 processArrayMessage 缓冲与 flush 处同步记录来源；以本阶段入口文本为坐标，使用 JS UTF-16 半开区间。保护替身需映射回原区间，标记消耗、清理及生成文本单列；恢复后验证，不用 indexOf 反查重复文本。保持 ignoreList、扫描开关、禁用标签和文本工具结果保护。
- 无变化保票，同角色单块改文原位写；即使只输出一楼，换角色也必须走受检 split。示例 user [图,甲|乙,音频]（竖线示意切到 assistant）→ user [图,甲]、assistant [乙]、user [音频]。非文本块随 baseRole 缓冲，不自动跟最近的新角色。纯空结果沿用原扫描器回退。cache_control 对照旧 basePartInherited 分支验收，不得随 spread 复制给每段。
- 联合样例：A,H,B → Tavern before(B,T) → T 经变量/检测器产生分角色文本 → Divider 拆 T1,T2 → 原生 A,H,T1,T2,B；after(A,T) 则 A,T1,T2,H,B。要求切分继承 T 的物理槽位，T 退役；隐藏组禁止穿插。测试同文重复、首尾媒体、连续同锚、深度溢出、无 system、受保护组与阶段失败回滚。

## 6. 旧接口、事务与执行顺序

1. 路由选适配器，记录原生底稿、作用域和当前有效模型。区分首轮、工具续跑、重试；按现有调用位置嵌入，不先调换插件次序。
2. 新规范以数组工作；旧适配器提供原有 string/Chat parts 形态。单字符串的块票由楼票私表绑定；需跨 JSON 克隆的普通对象可使用保留的可枚举票据，先审计序列化出口。会 stringify 整对象进入 prompt/缓存的插件改用无票文本选择器或专用适配，不让随机票据污染缓存。旧插件若重建对象丢票，不能按位置补票；改写具体写点或暂不接入。结构插件必须记录操作。不能只靠 Symbol/WeakMap。
3. 每阶段在隔离草稿执行，新编辑 API 用写时复制；旧插件仅复制可变视图，媒体载荷不重复复制。私存数组非索引元数据，显式合并授权更新，保留 OneRing 时间与收尾信息。PluginManager 提供可区分失败的调用路径；成功后验票、校验保护边界及目标表达能力，再发布草稿给下一阶段。异常回滚该阶段的上下文；外部 I/O 不可回滚，不自动重跑。取消立即向上传播并清理。必要阶段失败终止请求；可选阶段仅按明确策略跳过并记原因，禁止静默改发旧桥。
4. 保持 Tavern → 语义选模刷新 model → 变量替换 → 配置链/静态占位符/媒体分支 → detectors → RoleDivider → 预算裁剪。OneRing 元数据提取和 loopCompaction 依实际调用边界逐一迁移。预算使用原生候选体或等价计量器，不能仅数投影；隐藏组仍占预算。校验通过后按原生槽位单次顺序编译，不用旧数字下标连续 splice。最终校验、发送、finally 释放会话。
5. 续传仅标明 full/partial/unknown；previous_response_id 等远端引用只保留，不补造前文，不拿本轮增量当完整历史，不将不可见历史再次发出。依赖全历史的插件按能力声明跳过或报错；远端历史预算未知不能记为零。后续单独设计本地影子、分支失效和推理状态回传。

错误建议：SIG_INVALID、SIG_DUPLICATE、SOURCE_LOST、AMBIGUOUS_GAP、PROTECTED_GROUP、UNREPRESENTABLE_ROLE、PARTIAL_HISTORY。只记录协议、阶段、插件、计数、耗时、原因码，不记录票据/原始推理/媒体正文。

## 7. 分批施工及放行条件

- P0 按莱恩决定以 ContextFoldingV2 禁用为前提，不适配、不列放行依赖；部署前核实注册表和残留占位符。与内核 loopCompaction、预算裁剪分开。固定脱敏 fixtures 和写点清单，优先 Tavern、RoleDivider 联合金样，再查隐藏工具对 OneRing 和预算的影响。确认现网输入输出与供应商版本，避免把路由别名当官方字段。
- P1 modules/context/ 下 Session、Bindings、Editor、ChatAdapter + 纯函数测试；不改路由。先离线对照，不在生产双跑有副作用的插件。
- P2 在原 handler 边界抽 Pipeline、LegacyAdapter；Tavern/RoleDivider 专用结构适配；其余逐插件准入。Chat 按请求级开关灰度，旧路径可在请求开始前选择。未迁移路径不得宣称无损。
- P3 GeminiAdapter、ResponsesAdapter 分开接入；原生与兼容派发互斥；仅在对应原生发送和响应链可用后开放端点。P4 另立原生循环、工具声明、文件生命周期及续传方案。

验收矩阵（尚未运行）：①三协议无操作深等，字符串、空块、缺字段、未知扩展、同文重复楼、超大媒体；②单块改写白名单 diff，签名及相邻块不变；③同 messageId 并发、无 ID、跨请求错票、深拷贝、错父/重票、票据不出网不影响缓存；④A,H,B 双向插楼、连续同锚、每用户模板、深度锚、头区不可表达角色；⑤多模态切分、保护切口拒绝、工具调用结果不孤立；⑥插件写后抛错、取消、元数据保留、选模刷新、OneRingMemo 只执行一次；⑦续传仅增量、纯工具轮不重复召回、预算含隐藏项；⑧既有 Chat 回归与协议桥回归，统计大上下文耗时/峰值内存和媒体复制次数。任何未授权字段变化、身份歧义静默通过、重复预处理均阻断放量。

评审待定：不可表达的 Tavern/RoleDivider 规则默认阻断该请求还是按显式可选规则跳过；签名保护楼被旧插件全局替换命中时是阻断还是额外提供只读选择器。建议默认阻断有语义变化的写入，放宽必须逐规则声明。

## 8. 离线实现与上线门禁

- `modules/context/contextPipeline.js` 是首包事务入口，顺序为 Tavern → 有效模型刷新 → 调用方显式准入的文本阶段 → RoleDivider → 原生提交。取消或失败不提交请求，也不自动重跑旧链；工具续跑不调用此入口。
- 三协议正文支持定向插入、受检角色裂解和显式追加文本。Gemini/Responses 独立头区与 Responses 字符串 input 暂只支持原位文本修改，结构写入显式报 `LENS_REGION`；裂解遇到暂未登记继承规则的元字段（例如 `cache_control`）拒绝，不丢字段。当前裂解保留来源块及物理槽位，尚未提供原始 UTF-16 范围。隐式依赖组边界仍需用协议 fixtures 扩充，不宜直接向生产入口放行。
- ContextFoldingV2 的源码 manifest 已转 `.block`，内核预算/压缩不变；此操作不是确认远端部署或热卸载。
- 尚未替换生产 handler：必须实测常规插件对 string/array 的分支、真实媒体载荷需求、OneRing 数组元信息、预算边界及重试旁路。独立管线不把任意旧插件自动视作已准入。
- 验收：`node --test tests/contextLens.test.js tests/contextPipeline.test.js tests/roleDividerToolResults.test.js tests/oneRingUntriggeredPassthrough.test.js tests/protocolBridgeResponses.test.js`。

## 9. Responses 首包编译契约（2026-12-14 · 莱恩确认）

### 9.1 权威与生命周期

- VChat 持有可编辑、跨模型的本地历史，按目标模型尽可能兼容地组装每次请求。本期基线是 POST /v1/responses 的完整 input[]，不依赖 previous_response_id；不从摘要伪造供应商状态。前端跨模型尽力兼容，不降低后端对已收到的原生底稿的保真要求。
- 后端以本次入站请求为准，在旧桥转 Chat 之前取原件。首包只预处理一次，产物为可交给上游的原生 Responses 请求体。ToolLoop 只维护当轮内存态，不重新注入；重试复用已编译产物，不以失败为由重跑插件。换模型重试的再编译策略另议。
- 本期验收终点是发送前的请求体。无需真实推理、SSE、原生 ToolLoop 或远端续传。旧兼容桥聊天成功不算通过；离线通过也不等于开放原生路由。

### 9.2 编译顺序与条件角色

Tavern 默认角色插楼 → 语义选模及重定向确定有效模型 → 结算条件角色 → 变量、配置顺序插件（含静态占位符、媒体、RAG、OneRing）→ detectors → RoleDivider → 原生候选体预算及受检裁剪 → 最终请求体。发送边界核对 body.model 与有效模型一致，不能只更新管线返回的 model。

- relative/depth 可选 `roleOverride: { modelIncludes: ['gemini-4','gpt-6'], role: 'system' }`。非空关键词去空白、忽略大小写、子串 OR；未命中沿用 content.role。仅变更此次新楼，不改共享模板、历史或 embed 宿主。模型匹配不代表端点能力证明。
- Responses 的 instructions 头区与 input 内 system 消息分开；合法中间 system 保持位置。不可表达的操作显式报告，不擅自移位或提权。Gemini Interactions 与已实现的 generateContent 投影不同，另立适配与验证，不阻塞本期。

### 9.3 联调验收（待执行）

1. 同一首包对照 Request 与 Compiled；用本地捕获出口替代上游发送，不另跑一遍预处理。Response 为可选观察项。预览仅限授权调试环境，默认脱敏，不把原生签名、媒体载荷或内部票据写入日志。无上游请求不等于插件无副作用，不触发成功交互回调。
2. 混合历史含重复文本、媒体、reasoning、工具调用/结果、扩展字段；无操作深等，编辑只允许预期差分。隐含组不拆散、媒体不重编码、票据不出网。验证动态 system 紧邻目标 user、未命中回退、完整回执内标签不误切。
3. 真实插件链核对 OneRing 元数据、媒体处理、预算包含隐藏项、取消与失败不发送、续跑不重复召回。用同一份本地历史再发新请求，确认无上轮临时注入累积。

进度：条件角色已接现役 Chat 和独立投影管线，已有定向回归 146 项通过；完整插件链接线、Responses 原生入口与编译观察仍待验收。