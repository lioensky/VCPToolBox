# VCP 日记批量 Tag 处理工具使用指南

> **源码位置**：[`scripts/diary-tag-batch-processor.js`](../scripts/diary-tag-batch-processor.js)  
> **配套模板**：[`tag-processor-config.env.example`](../tag-processor-config.env.example)、[`diary-tag-processor-package.json`](../diary-tag-processor-package.json)、[`Plugin/DailyNote/TagMaster.txt`](../Plugin/DailyNote/TagMaster.txt)

---

## 1. 概述与核心功能

`scripts/diary-tag-batch-processor.js` 是面向存量 `.txt` 与 `.md` 日记文件的批量末尾标签（`Tag:`）巡检、格式规范化与 AI 自动补标命令行工具：

1. **合规性检测**：递归扫描目标目录，检查每篇日记最后一行是否包含严格以 `Tag: ` 开头的标签元数据行。
2. **标点与空白自动修复**：清除首行缩进，将中文冒号 `：`、全角逗号 `，` 与顿号 `、` 统一规范化为英文半角逗号加单空格（`, `），不改动日记正文。
3. **缺失 Tag 智能生成**：对无 `Tag:` 行的日记读取 `TagMaster` 系统提示词，调用 OpenAI 兼容 `/v1/chat/completions` 接口提取 `[[Tag: ...]]` 并规范化落盘，内置 429 限流 `Retry-After` 感知与 500/503 指数退避重试（`1s -> 2s -> 4s`）。
4. **双模式凭证解析**：在 VCPToolBox 仓库内运行时自动接入 **`VCPSafe` 本地信任保险库**（[`modules/trustRuntime.js`](../modules/trustRuntime.js) / [`modules/localTrustVault.js`](../modules/localTrustVault.js)）获取上游 API 密钥；独立拷出部署时自动回退读取脚本同目录的 `config.env`。

---

## 2. 两种运行模式与凭证解析机制

脚本通过检测自身是否位于仓库 `scripts/` 目录且上级目录存在 [`diary-tag-processor-package.json`](../diary-tag-processor-package.json) 自动判定运行模式：

| 运行模式 | 触发条件 | `API_Key` 与 `API_URL` 来源 | 模型与提示词配置来源 |
| :--- | :--- | :--- | :--- |
| **仓库内维护模式**（推荐） | 直接运行 `node scripts/diary-tag-batch-processor.js ...` | 调用 `trustRuntime.loadTrustForMaintenance(vcpRoot)`，从 **`VCPSafe` 本地信任保险库**（由根目录 `config.env` 中 `VCP_LOCAL_TRUST_DIR` 指向或默认保险库位置）安全读取 `upstream()` | 读取根目录 `config.env` 中的普通非敏感配置（`TagModel`、`TagModelMaxTokens`、`TagModelPrompt`）及当前进程环境变量 |
| **独立目录部署模式** | 将脚本单独复制到外部文件夹运行 | 通过 `dotenv` 读取**脚本同目录**下的 `config.env`（`API_Key`、`API_URL`）或进程环境变量 | 读取脚本同目录 `config.env` 中的 `TagModel`、`TagModelMaxTokens`、`TagModelPrompt` |

### 2.1 `TagMaster.txt` 提示词路径约定

脚本以 `path.join(__dirname, TAG_MODEL_PROMPT_FILE)` 解析提示词文件（`TagModelPrompt` 默认值为 `TagMaster.txt`）：

- **在 VCPToolBox 仓库内运行时**：`__dirname` 为 `scripts/`，因此可在运行前设置环境变量（或在根目录 `config.env` 写入）：
  ```env
  TagModelPrompt=../Plugin/DailyNote/TagMaster.txt
  ```
  或将 [`Plugin/DailyNote/TagMaster.txt`](../Plugin/DailyNote/TagMaster.txt) 复制一份到 `scripts/` 目录下的 `TagMaster.txt`。
- **在独立部署目录运行时**：直接将 [`Plugin/DailyNote/TagMaster.txt`](../Plugin/DailyNote/TagMaster.txt) 复制到脚本同目录即可。

---

## 3. 快速上手

### 3.1 方式一：在 VCPToolBox 仓库中直接运行（推荐）

确保主项目已完成 `npm install` 且本地信任库已初始化（日常能正常启动 `node server.js` 即代表就绪）：

```bash
# 1. 在根目录 config.env（或当前终端会话）指定 Tag 模型与提示词相对路径
#    TagModel=claude-sonnet-4-20250514
#    TagModelPrompt=../Plugin/DailyNote/TagMaster.txt

# 2. 扫描并修复整个 dailynote 目录或指定子日记本
node scripts/diary-tag-batch-processor.js ./dailynote/小克的知识

# 3. 处理外部归档目录
node scripts/diary-tag-batch-processor.js ./dailynote
```

### 3.2 方式二：独立目录部署运行

如需在未部署完整 VCPToolBox 的机器上单独整理日记文本：

```bash
mkdir my-tag-tool
cp scripts/diary-tag-batch-processor.js my-tag-tool/
cp diary-tag-processor-package.json my-tag-tool/package.json
cp tag-processor-config.env.example my-tag-tool/config.env
cp Plugin/DailyNote/TagMaster.txt my-tag-tool/TagMaster.txt

cd my-tag-tool
npm install
# 编辑 my-tag-tool/config.env 填入 API_Key、API_URL 与 TagModel
node diary-tag-batch-processor.js /data/my-diaries
```

---

## 4. 配置参数说明

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `API_URL` | 仓库模式取自 `VCPSafe` 保险库 | OpenAI 兼容服务根地址（无需附带 `/v1/chat/completions`，若已包含完整路径亦自动兼容） |
| `API_Key` | 仓库模式取自 `VCPSafe` 保险库 | 上游模型访问密钥 |
| `TagModel` | `gemini-2.5-flash-preview-09-2025-thinking` | 用于为无标签日记生成 `[[Tag: ...]]` 的聊天模型 ID（推荐 `claude-sonnet-4-20250514` 或 `gpt-4o` 等格式遵从度高的模型） |
| `TagModelMaxTokens` | `40000` | 请求 `max_tokens` 上限 |
| `TagModelPrompt` | `TagMaster.txt` | 相对于 `scripts/`（仓库模式）或脚本所在目录（独立模式）的提示词文件路径 |

---

## 5. 处理流程与判定规范

```mermaid
flowchart TD
    A["扫描目标目录下全部 .txt / .md 文件"] --> B{"末行匹配 ^Tag:\\s*.+ ?"}
    B -->|"是"| C{"严格以 'Tag: ' 开头、无中文标点<br/>且每个逗号后恰有 1 个空格?"}
    C -->|"合规"| D["跳过文件 (skipped++)"]
    C -->|"需修复"| E["本地规范化标点与空格并写回 (fixed++)<br/>零 API 调用、零限流等待"]
    B -->|"否"| F["读取 TagMaster 提示词请求模型<br/>解析 [[Tag: ...]] (含 3 次退避重试)"]
    F -->|"提取成功"| G["规范化格式并追加至文件末尾 (generated++)<br/>间隔 1000ms 防触发上游限流"]
    F -->|"重试耗尽或未匹配"| H["记录错误并继续下一文件 (errors++)"]
```

格式转换对照：

```text
✅ 合规跳过: Tag: RiverMemo, 双曲几何, 增量侧车
🔧 自动修复: Tag：RiverMemo，双曲几何、增量侧车   --> Tag: RiverMemo, 双曲几何, 增量侧车
🔧 自动修复:   tag: RiverMemo,双曲几何,  增量侧车 --> Tag: RiverMemo, 双曲几何, 增量侧车
```

---

## 6. 运维建议与常见排障

1. **先备份后批跑**：批量改写大量历史日记前，建议先通过 Git 快照或文件备份保存原目录，并先在单个子文件夹上试跑核验模型产出的 Tag 颗粒度。
2. **与在线热记忆联动**：若 VCPToolBox 主服务正在运行并监听 `dailynote/`，批量修改完成后，`KnowledgeBaseManager` 的原生监听器会自动分批捕获变更并更新 SQLite `file_tags`；大批量补标结束后，可在管理面板手动触发一次 **Tag 一致性对账** 或 **主动全量重训** 以立即刷新全局共现传输图。
3. **常见错误速查**：
   - `缺少 API 配置`：仓库内运行时检查 `VCPSafe` 信任库是否已通过 `node scripts/init-local-trust.js` 或主服务初始化；独立运行时检查同目录 `config.env`。
   - `Failed to read TagMaster prompt file`：确认根目录 `config.env` 已设置 `TagModelPrompt=../Plugin/DailyNote/TagMaster.txt`，或已将 [`Plugin/DailyNote/TagMaster.txt`](../Plugin/DailyNote/TagMaster.txt) 复制至 `scripts/` 目录下的 `TagMaster.txt`。
   - `API returned 429`：脚本会自动读取响应头 `retry-after`（无该头时按 `10s / 20s` 指数等待）；大库补标建议选择配额充裕的时段执行。
