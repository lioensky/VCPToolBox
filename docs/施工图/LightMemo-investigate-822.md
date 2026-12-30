# #822 LightMemo investigate V2 · p1vme
基线 bcd873b0。P0/P1/P2 同工程，分层验收。仅 direct 调查使用续取协议；网页不改生命周期。
- 控制面：每个会话一个 run 保留异步栈，按派发点协作暂停，独立 active/draining/paused/terminal；direct 快照同步且不分词。暂停不消耗新一轮额度，取消才 abort。状态查询不派工。进程失效明确拒绝；校验来源、作用域、TTL、容量。已提交/在途/失败区分，usage 与本地计量分列。
- 几何面：原生 tracked task 在回表时持有 FP32；跨路合并后按优先级贪心首匹配 .92，灰区与中心排重 .97。禁止逐对 N-API、全矩阵与长期数据库事务。现役 KBM 仍要求 queryVector，先仅导出实际扩展中心。独立测试新颖度策略，不默认改变排序。
- 验收：冻结语料对照 JS 与原生的组、顺序、边界；direct 实际超时/收尾/并发续取/取消/失效；无重复嵌入评审；投影保序保同分；依赖失败不得假完成。核验构建路径和 ABI，区分本地与服务器。

## 本地进度 2026-12-30（b4917–b4938）
- investigate 首次不变；续取只传 command=investigate,resume=<码>，action=resume（默认）/status/cancel。返回累计结果。55s 软预算，Direct 硬截止只取同步进度；draining 结束前不可再启动，paused 后显式续取。最多 8 会话，软估 96 MiB/个、256 MiB 合计，停派后 300s TTL。来源域按 humanPolicy、IP、sourceNode、桥区分，不等同每 Agent 身份；范围重验、全库 generation 漂移拒绝，进程重启无恢复。无持久化、无冷淘汰。
- 新 Windows x64 MSVC Release 本地实载，其他平台须同步构建；无新 API 的运行区不得只更新 JS。仅 direct 使用原生几何，实际扩展中心仍导出至 KBM。网页沿用原 run 生命周期。1024×3072 正交输入单次纯聚类原生 798ms vs JS 2324ms，均 1024 组，不含回表。
- VCP_THREAD_EXPERIMENT 未设/off 默认；observe 新颖度统计；gain 对通过门控的中心按新颖度和历史文档覆盖重排；window 有界窗口；all 两者。off/all 各 144 项定向 Node 测试正常退出。未做真实语料质量消融、供应商长时压测、跨平台产物、生产部署。后续关注真实代际变化频率、精细身份绑定、投影同步延迟和零跨界扩展。

## V脉络热调参（b4940–b4951）
浪潮 RAG 调参 → V脉络 · 深度调查 → 保存 V脉络参数。独立于 RAG 预设，GET/POST /admin_api/memory-thread-params，POST 提交 version + values；409 时先核查文件再重新读取。ToolConfigs/memory_thread.json 是运行时真源，experiment 取代生产 VCP_THREAD_EXPERIMENT。老配置缺新增字段按出厂值补齐；ANN 阈值可整对省略。archiveDir 仅启动读取。
面板原子替换并立即发布；文件轮询 500ms，运行中非法修改保留上一版，冷启动非法配置仍报错。新调查固定快照（续取不换），共享池立即调整，新会话按新容量准入。每个版本统计四类候选边直方图，不保存内容；非实际 JEV 用量。Direct 使用原生比较，网页保持 JS 路径。升级需配套新原生二进制、后端与管理面板并首次重启。
本地验证：Windows MSVC release、vue-tsc + Vite、改动面板及 API ESLint、87 项定向 Node 测试。未做生产部署及实际浏览器点击验收。
