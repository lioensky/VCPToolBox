# Vexus 原生冷知识库指南

> **定位**：本文档说明 VCPToolBox 现行 **Vexus 原生冷知识库**（[`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js) + [`rust-vexus-lite/src/cold_knowledge.rs`](../rust-vexus-lite/src/cold_knowledge.rs)）的架构设计、磁盘代际布局、2-bit 双曲度量检索原理、占位符与 `LightMemo` 查询语法、开机自动无 SDK 迁移、CLI 迁移归档工具以及管理 API。
>
> **关联手册**：
> - 记忆系统三层全局架构：[`./MEMORY_SYSTEM.md`](./MEMORY_SYSTEM.md)
> - 使用者记忆配置大全：[`./VCP记忆管理系统.md`](./VCP记忆管理系统.md)
> - Rust Vexus-Lite 原生向量引擎：[`./RUST_VECTOR_ENGINE.md`](./RUST_VECTOR_ENGINE.md)
> - 全局环境变量参考：[`./CONFIGURATION.md`](./CONFIGURATION.md)

---

## 1. 架构定位：冷热双轨平行体系

VCPToolBox 将**高频演化的个体热记忆**与**大规模稳定的事实型冷资料**彻底解耦为两条互不污染的平行管线，不再加载外部 TriviumDB npm SDK：

| 维度 | 活跃热记忆 (`dailynote/`) | Vexus 原生冷知识库 (`knowledge/`) |
| :--- | :--- | :--- |
| **管理入口** | [`KnowledgeBaseManager.js`](../KnowledgeBaseManager.js) | [`modules/nativeColdKnowledge.js`](../modules/nativeColdKnowledge.js) |
| **原生内核** | `NativeKnowledgeRuntime` + `VexusIndex` | `VexusColdKnowledge`（`cold-chunk-metric-v1`） |
| **目标数据** | 经历、对话反思、项目进展、关系演化、星池簇 | 技术手册、API 规范、百科全书、论文集、静态档案 |
| **存储粒度** | 单一中央 `knowledge_base.sqlite` + 双槽 `.vec` + 双曲快照 | 活动代目录下**每个知识库独立一个 SQLite 文件** |
| **检索机制** | Tag 共现传输图 + AGS 统一几何 + RiverMemo V5 拓扑读出 | 无 Tag 图开销；**2-bit 双曲扭曲场导航 + SQLite FP32 原件精排** |
| **访问入口** | `{{}}` / `<<>>` / `[[]]` / `《《》》` 日记本占位符、`LightMemo` | `[[xx知识库]]` / `《《xx知识库》》`、`LightMemo` `[知识库]`、`DailyNoteSearcher` |

```mermaid
flowchart LR
    subgraph Source["knowledge/ 源目录"]
        KB1["knowledge/VCP知识/*.md"]
        KB2["knowledge/运维手册/*.html"]
    end

    subgraph Runtime["NativeColdKnowledge (Node.js + Rust)"]
        WATCH["VexusWatcher 原生监听<br/>+ 5 分钟周期对账"]
        CHUNK["SHA-256 校验 &amp; TextChunker<br/>+ EmbeddingUtils 批向量化"]
        VCK["VexusColdKnowledge (Rust)<br/>cold_files / cold_chunks / cold_metric"]
    end

    subgraph Store["VectorStoreTDB/ 活动代存储"]
        PTR["vexus-cold-active.json<br/>硬链接活动代指针"]
        DB1[("native-uuid/564350e79fa5e8af86.sqlite")]
        DB2[("native-uuid/e8bf90e7bbb4e6898be5868c.sqlite")]
    end

    subgraph Query["检索消费面"]
        TDBP["RAGDiaryPlugin<br/>TDBPlaceholderProcessor"]
        LM["LightMemo<br/>[知识库:库名] 路由"]
    end

    Source --> WATCH --> CHUNK --> VCK
    PTR --> DB1
    PTR --> DB2
    VCK --> DB1
    VCK --> DB2
    TDBP -->|"searchWithVector (同签名零重算)"| VCK
    LM -->|"search / Rerank / RRF"| VCK
```

---

## 2. 存储布局与原生双曲度量内核

### 2.1 活动代目录与文件名编码（[`modules/coldKnowledgeStore.js`](../modules/coldKnowledgeStore.js)）

`knowledge/` 下的每个一级子目录对应一个同名冷知识库（根目录直属文件归入 `Root` 库）。存储目录 `VectorStoreTDB/`（由 `TDB_KNOWLEDGE_STORE_PATH` 指定）采用**不可变代际目录 + 排他硬链接指针**布局：

```text
VectorStoreTDB/
├── vexus-cold-active.json                  # 当前已发布活动代指针（与 publication.json 硬链接同源）
├── vexus-cold-migration-status.json        # 仅在开机自动迁移受阻时记录预检诊断与配置指纹
├── native-<uuid>/                          # 原生活动代目录
│   ├── publication.json                    # 代际发布元数据（modelSig、dimension、deferred、迁移报告）
│   ├── <utf8-hex-library-name>.sqlite      # 单库独立 SQLite（库名 UTF-8 十六进制编码，跨平台免大小写冲突）
│   └── <utf8-hex-library-name>.sqlite-wal
└── legacy-archive-native-<uuid>/           # 执行 --archive-legacy 后安全封存的旧版 .tdb 备份（可选）
```

安全与挂载不变式：

- **源目录身份锁**：`NativeColdKnowledge.initialize()` 记录 `realpath:dev:ino` 指纹；运行期每次对账、更新与删除前均调用 `checkRoot()`，一旦挂载卷漂移或目录被替换立即拒绝操作，防止误删已入库数据。
- **拒绝符号链接越界**：`resolveSource()` 逐级调用 `fs.lstatSync` 检查路径分量，遇到任何符号链接或目录联接点（Junction）立即拒绝读取。
- **删除双重确认**：`reconcile()` 发现缺失路径后仅排入 `unlink` 候选；`updateFile()` 必须在同一可读源根下再次捕获真实 `ENOENT` 才调用 `removeFile()`。

### 2.2 单库 SQLite 表结构与 2-bit 双曲度量自愈（[`rust-vexus-lite/src/cold_knowledge.rs`](../rust-vexus-lite/src/cold_knowledge.rs)）

每个 `<hex>.sqlite` 以 `WAL` + `synchronous=FULL` 模式打开，包含四张核心表：

| 表名 | 核心字段 | 职责 |
| :--- | :--- | :--- |
| `cold_meta` | `singleton=1, format, dimension, model, revision` | 强校验 `cold-chunk-metric-v1` 格式、向量维度与嵌入模型语义签名；每次文件增删改事务递增 `revision` |
| `cold_files` | `path PRIMARY KEY, checksum` | 保存库内规范化正斜杠相对路径与全文 SHA-256 校验和（校验和未变时幂等跳过切片与向量化） |
| `cold_chunks` | `id, path, ordinal, text, vector` | 外键级联绑定 `cold_files(path)`，完整保存切片原文与小端序原始 FP32 向量字节 |
| `cold_metric` | `singleton=1, revision, geometry, bytes, digest` | 持久化当前库拟合的全局均值轴、64 点对齐度分位结、`WarpedFieldIndex` 2-bit 双曲图快照与 SHA-256 摘要 |

**查询期自适应增量与重训逻辑**：

1. 当库内有效切片数 `live.len() <= 128` 时，不走近似图导航，直接读取 SQLite 原始 FP32 向量在冻结双曲坐标下执行**全量精确距离扫描**。
2. 当 `live.len() > 128` 时，使用 `cold_metric` 中的 `WarpedFieldIndex` 执行径向有界束搜索（自动过滤已删除 ID），同时对尚未编入图快照的新增切片（`delta`）执行**精确双曲距离补查**并统一排序截断，确保小批写入立即可搜。
3. 当新增块与已删除块之和超过动态预算 `clamp(N / 8, 32, 128)`（或旧快照成员全部退役）时，检索事务自动在后台从 `cold_chunks` 全量重训当前库的均值轴、64 点分位结与壳层地标，并将新快照持久化回 `cold_metric`。
4. Node 层将非负双曲距离平滑映射为单调相关性得分：`score = 1 / (1 + Math.max(0, distance))`。当冷库与热记忆共享同一 `modelSig` 与维度时，`searchWithVector()` 直接复用聊天上下文已算好的查询向量，免除二次 Embedding 请求。

---

## 3. 检索入口与修饰符语法

### 3.1 被动提示词占位符（[`Plugin/RAGDiaryPlugin/TDBPlaceholderProcessor.js`](../Plugin/RAGDiaryPlugin/TDBPlaceholderProcessor.js)）

在 Agent 系统提示词中支持无门控直查 `[[]]` 与主题相似度门控 `《《》》` 两类知识库占位符（冷知识库不提供 `{{}}` 或 `<<>>` 全文倾倒入口）：

```text
[[VCP知识知识库]]
[[VCP知识知识库:8::Rerank+0.7::Truncate0.35]]
《《产品规范|运维手册知识库:6::BM25::Rerank+::Expand》》
```

| 语法组件 | 作用说明 |
| :--- | :--- |
| `[[库A\|库B知识库]]` | 无条件并行检索指定的一个或多个冷知识库，按统一相关性得分合并取全局 Top-K |
| `《《库A知识库》》` | 先将当前查询与库名/增强描述向量比对余弦相似度（可在 `Plugin/RAGDiaryPlugin/` 目录下的 `tdb_tags.json` 配置每库 `threshold`、`tags` 与 `description`，缺省阈值 `0.30`），过门控后才执行检索 |
| `:K` | 指定返回切片条数（如 `:8`）；未写时继承默认动态 K |
| `::BM25` / `::BM25+` | 启用 `BM25QueryOptimizer` 对传给精排层的查询词做实体词提取与去噪（冷库无底部 Tag 行，两者均面向切片正文） |
| `::Rerank` / `::Rerank+0.7` | 调用外部 Reranker 重排候选（预取倍率默认 `2.0×`）；带 `+` 时启用原双曲排名与精排排名的 RRF 融合（默认 $\alpha=0.5$） |
| `::TruncateX` | 按最终得分执行硬阈值裁剪（在 `《《》》` 模式下同时抬高前置门控下限） |
| `::Expand` | 命中切片后回源读取对应 `knowledge/` 源文件全文并按路径去重（源文件瞬时不可读时保留 SQLite 已存切片文本） |

> **歧义保护与防循环注入**：若占位符形如 `[[vcp知识库日记本]]`（紧随 `知识库` 后出现 `日记本`），`isDiaryPlaceholderAmbiguity` 会自动避让并交还热记忆读取 `dailynote/vcp知识库`。所有冷库召回文本在注入上下文前均自动清洗嵌套的日记本、知识库与元思考占位符，杜绝跨系统递归展开。

### 3.2 `LightMemo` 主动冷库检索与 `DailyNoteSearcher` 精确搜索

1. **`LightMemo` 向量语义检索**：在 `query` 开头书写 `[知识库]`（检索全部可用冷库）或 `[知识库:库名1,库名2]`（支持半角/全角冒号），或显式传入 `knowledge_base` 参数：

```text
<<<[TOOL_REQUEST]>>>
tool_name:「始」LightMemo「末」,
query:「始」[知识库:VCP知识] ContextBridge 如何共享检索能力「末」,
k:「始」5「末」,
rerank:「始」rrf0.7「末」
<<<[END_TOOL_REQUEST]>>>
```

2. **`DailyNoteSearcher` 字面/正则/BM25 搜索**：需要精确匹配代码标识符、错误码或正则表达式时，调用 `DailyNoteSearcher` 并传入 `root_path: "knowledge"`（支持 `allowed_extensions: "md,txt,json,html"`）。

---

## 4. 环境变量配置（`config.env`）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `TDB_KNOWLEDGE_ENABLED` | `false` | 设为 `true` 启用 Vexus 原生冷知识库及首次开机旧库无阻塞自检 |
| `TDB_KNOWLEDGE_ROOT_PATH` | `./knowledge` | 冷知识库源文件根目录（一级子目录名即知识库名） |
| `TDB_KNOWLEDGE_STORE_PATH` | `./VectorStoreTDB` | 原生活动代 SQLite 与迁移状态存储目录 |
| `TDB_KNOWLEDGE_MODEL` | 继承 `WhitelistEmbeddingModel` | 冷知识库 Embedding 模型名称；未单独覆盖时与热记忆共用模型 |
| `TDB_KNOWLEDGE_MODEL_SIG` | 继承 `EmbeddingModelSig` | 冷库向量语义空间签名；与热记忆签名一致时自动开启查询向量零重算复用 |
| `TDB_KNOWLEDGE_DIMENSION` | 继承 `VECTORDB_DIMENSION` (`3072`) | 向量维度（整数 `2..=16384`），须与实际模型输出严格一致 |
| `TDB_KNOWLEDGE_EXTENSIONS` | `.md,.txt,.json,.html` | 原生监听器与目录对账接纳的源文件扩展名集合 |
| `TDB_KNOWLEDGE_EXCLUDE_FOLDERS` | `TDBdocs` | 跳过扫描的一级目录列表（逗号分隔） |
| `TDB_KNOWLEDGE_IGNORE_PREFIXES` | 空 | 忽略的文件名或库名前缀列表（逗号分隔） |
| `TDB_KNOWLEDGE_IGNORE_SUFFIXES` | 空 | 忽略的文件名或库名后缀列表（逗号分隔） |
| `TDB_KNOWLEDGE_LEGACY_MODEL_SIG` | 自动继承共享签名 | 仅在旧 `.tdb` 冷库曾使用独立于热记忆的模型时显式声明，用于授权向量复用 |
| `TDB_KNOWLEDGE_MIGRATION_ALIASES` | 空 | JSON 对象字符串（`{"旧相对路径":"新相对路径"}`），供开机迁移识别已改名源文件 |
| `TDB_KNOWLEDGE_MIGRATION_RETRY` | 空 | 修复源文件或挂载后更改此值并重启，使开机迁移跳过上次缓存的 `blocked` 状态重新核查 |

---

## 5. 旧版 `.tdb` 自动迁移、CLI 预检与归档

### 5.1 开机后台无 SDK 自动迁移

启用 `TDB_KNOWLEDGE_ENABLED=true` 后，若 `VectorStoreTDB/` 下尚无 `vexus-cold-active.json` 但存在旧版 `.tdb`、`tdb_knowledge_meta.sqlite` 或 `.tdb-generations`，`NativeColdKnowledge` 会在后台 fork `scripts/migrate-vexus-cold.js --startup-worker`，**不阻塞主 HTTP 服务启动**：

- **零 SDK 离线解析（[`modules/coldLegacyReader.js`](../modules/coldLegacyReader.js)）**：内置二进制读取器直接校验并解析已提交的旧版 TriviumDB 磁盘布局 **v5、v7 与 v15**，按正文 SHA-256 摘要配对复用已存 FP32 向量，**不调用外部 Embedding API，也不修改或删除任何旧文件**。
- **逐库安全隔离**：可完整验证的库直接迁入新原生代并上线监听；源文件整库未挂载、缺少文件清单或存在未匹配切片需补向量的库会被自动列入 `deferred`（暂缓），既不影响其他冷库上线，也不会被后台监听器误当作空库静默重算。
- **逐字节核验发布**：每个迁入文件在落盘后均通过只读 SQLite 二次核对切片序号、全文与 FP32 字节完全一致，并重开 `VexusColdKnowledge` 验证双曲检索与快照恢复结果一致后，才创建 `vexus-cold-active.json`。

### 5.2 CLI 交互式预检、补向量迁移与旧库归档（[`scripts/migrate-vexus-cold.js`](../scripts/migrate-vexus-cold.js)）

对于开机自动迁移标记为 `blocked` 或 `deferred` 的库，管理员可使用 CLI 工具执行细粒度预检与受控迁移：

```bash
# 1. 只读预检（输出复用块数、缺失源文件统计与阻塞原因；加 --details 查看逐文件路径）
node scripts/migrate-vexus-cold.js --details

# 2. 执行迁移：确认已删除源文件无需迁入，并授权仅为改版新增切片调用 Embedding API
node scripts/migrate-vexus-cold.js --apply --confirm-missing --allow-embed

# 3. 使用路径别名映射或显式暂缓特定旧库
node scripts/migrate-vexus-cold.js --apply --aliases ./cold-aliases.json --defer LegacyArchiveLib

# 4. 新原生代验收稳定后，预览旧版 .tdb 文件归档计划
node scripts/migrate-vexus-cold.js --archive-legacy

# 5. 停止 VCP 服务后，校验全部旧制品 SHA-256 指纹未变并移入 legacy-archive-native-<uuid>/
node scripts/migrate-vexus-cold.js --archive-legacy --apply --confirm-server-stopped
```

> **早期中间格式（v6 / v8–v14）离线转换辅助**：`coldLegacyReader.js` 直接支持 v5、v7、v15。若历史部署遗留了稀有的中间磁盘版本，可在停机备份后，在隔离环境编译上游 `v0.9.3` 原生迁移执行器并通过 [`scripts/migrate-tdb-formats.js`](../scripts/migrate-tdb-formats.js)（`npm run tdb:migrate -- --store ./VectorStoreTDB --out ./TDBMigrationStage --tool <triviumdb-migrate可执行文件> --execute`）将其离线暂存转换为 v15，再交由 `scripts/migrate-vexus-cold.js` 迁入 Vexus 原生冷库。

---

## 6. 管理面板 API 与容器化部署

- **门控标签与阈值配置（[`routes/admin/rag.js`](../routes/admin/rag.js)）**：`GET /api/admin/tdb-tags` 与 `POST /api/admin/tdb-tags` 原子读写 `Plugin/RAGDiaryPlugin/` 目录下的 `tdb_tags.json`，配置各冷知识库在 `《《xx知识库》》` 门控下的相似度阈值、主题标签与描述。
- **冷库源文件管理（[`routes/admin/dailyNotes.js`](../routes/admin/dailyNotes.js)）**：挂载于 `/api/admin/knowledge/*`，独立管理 `knowledge/` 目录树与文档增删改，不经过热记忆 `DatabaseCoordinator`，修改后由 `NativeColdKnowledge` 原生监听器在 `250ms` 节拍内自动捕获并增量更新对应冷库 SQLite。
- **运行状态与内存遥测（[`routes/admin/system.js`](../routes/admin/system.js)）**：系统监控端点调用 `tdbKnowledgeManager.getMemoryProfile()`，实时返回 `enabled`、`initialized`、`migration` 状态、`libraries.openedCount` 与 `libraries.deferred` 列表。
- **Docker 持久化挂载**：容器化部署时须将 `knowledge/`（源文档目录）与 `VectorStoreTDB/`（原生 SQLite 与 `vexus-cold-active.json` 活动代目录）同时挂载为持久卷；升级镜像前切勿用空白命名卷覆盖已有 `VectorStoreTDB/`。
