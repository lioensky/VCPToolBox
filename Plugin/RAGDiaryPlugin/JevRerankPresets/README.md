# JEV Rerank 命名预设目录（热加载）

将特定领域或角色的 JEV 记忆重排指令保存为本目录下的 `<presetName>.txt`（命名规则：`^[A-Za-z_][\w-]{0,47}$`），即可在任意日记本占位符中通过 `::Jev:<presetName>` 或 `::Jev:<presetName>+<rrfAlpha>` 按名调用，无需争抢环境变量中的 `JevRerankPrompt1` ~ `JevRerankPrompt4` 全局数字槽：

- `[[项目日记本::Group::RiverMemo::Jev:code_debug+0.65]]`
- `[[研发笔记日记本:1.2::Group::RiverMemo::Jev:arch_review+0.7]]`
- `[[历史归档日记本::Group::RiverMemo::Jev:archive_audit+0.7]]`

## 特性
- **免重启热加载**：按文件 `mtimeMs + size` 缓存，修改 `.txt` 后下一轮请求即刻生效；
- **防脏缓存**：提示词内容自动计入 `RAGDiaryPlugin._generateCacheKey` 的 `promptHash`，改文件自动失效旧缓存；
- **安全边界**：严格限制文件名字符集、校验真实路径防符号链接逃逸，并限制单文件体积（≤ 64 KiB）；
- **向下兼容**：完全兼容既有 `::Jev` 与 `::Jev1` ~ `::Jev4`；命名文件缺失或为空时安全回退默认 `JevRerankPrompt`。
