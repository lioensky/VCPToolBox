# VMPChatGPT — VMP ChatGPT 订阅

> Official **OpenAI Sign in with ChatGPT (SIWC)** subscription provider plugin for **VCPToolBox** (`VMP`). Zero external npm dependencies. Default disabled (`plugin-manifest.json.block`).

**`VMPChatGPT`（VMP ChatGPT 订阅）** 是配套 **`VMP`** 底座的第三方订阅供应商插件，将你本人授权的 ChatGPT 套餐模型（如 `vmp/chatgpt-plan/gpt-6.3-astra`、`gpt-6.2-sol` 等）直接带进 VCPChat 原生模型选择器。

---

## 先说清楚：这是官方 SIWC，不是反代

本插件 **不是逆向抓包，不是 Cookie 提取，也不是中转反代**：

- 使用 OpenAI 官方 **Sign in with ChatGPT (SIWC)** 标准 **OAuth 2.0 + PKCE** 授权流程，浏览器跳转至 `https://auth.openai.com` 由用户亲自确认授权范围。
- 授权完成后直连官方 `https://api.openai.com/v1/models` 与 `https://api.openai.com/v1/responses`，不经过任何第三方中转服务器。
- 仅面向**本地个人 VCP 实例**使用，严禁将订阅额度改造为共享或对外分发的通用 API 代理。
- 现有普通 API 渠道（New API / 官方 API 等）**原样保留、互不干扰**；扩展模型故障时显式报错，**绝不静默回退**到付费 API 渠道。
- 请遵守 OpenAI 服务条款与 SIWC 使用边界。

---

## 核心特性

- **零外部 npm 依赖**（`Plugin/VMPChatGPT/package.json` 的 `dependencies` 为 `{}`）：
  - 凭据本地存储：Node 原生 `crypto` AES-256-GCM 原子加密文件（`accounts.vmp.enc`），损坏时 fail-closed 不覆盖。
  - ID Token 验签：动态 OIDC Discovery + Node 原生 `crypto` RS256/ES256 JWKS 验签。
  - 系统代理感知：自动读取环境变量代理与 Windows 注册表系统代理（异步 `execFile` + 60s 缓存防阻塞，切换代理自动释放旧连接池；复用宿主 `undici` 的 `ProxyAgent`）。
  - 浏览器唤起：Windows 使用 `rundll32 url.dll,FileProtocolHandler` 安全传参，避免 `&` 截断 OAuth 查询串。
- **原生图片输入（含扫描版 PDF 与工具看图）**：
  - 当账户 `/v1/models` 目录标明模型支持 `image` 时，自动将用户消息中的 PNG、JPEG、WebP、GIF Base64 图片或 `https://` 图片链接以 Responses API `input_image` 原样发送（支持透传 `detail: low | high | auto`，默认 `auto`）。
  - 同步打通 VCPChat 扫描版 PDF（前端已自动转为 JPEG `image_url`）以及 Agent 工具返回图片（如截图、浏览器视图）。
  - 音频、视频或不支持的图片格式（如 SVG、非用户角色图片）会柔和替换为文字说明占位，**防止损坏内容写入历史造成话题永久报错**。
  - 单次请求上限 `48 MB`；纯文本消息仍保持字符串形态，不影响既有缓存前缀；缓存诊断指纹对长 Base64 图片采用头尾轻量摘要，降低多图对话哈希开销。
  - 模型目录未声明 `image` 的模型仍拒绝图片输入；管理面板「当前支持」列会如实显示「text」或「text / image」。
  - 注意：图片随历史消息重复发送会占用订阅额度。
- **可开关的「思考过程」摘要展示（默认开启）**：
  - 通过 `VMP` 管理面板的 **「显示思考过程」** 开关可实时开启/关闭（持久化至 `state.json`），也可通过插件配置项 `VMP_SHOW_REASONING_SUMMARY`（默认 `true`）设置初始默认值。
  - 开启时向支持推理的模型请求 `reasoning.summary = "auto"`，将上游返回的公开思考摘要流转成聊天框原生可折叠的 `reasoning_content`（不混入正文，不传内部原始思维链）；若某模型返回 HTTP 400 拒绝 `reasoning.summary`，自动按模型缓存并无感回退重试。
  - 关闭时不请求 `summary`，也不输出任何 `reasoning_content`。
- **推理档位选择（默认档位 + 按模型展开后缀变体）**：
  - 在 VMP 管理页「模型目录」中可为支持多档位的模型设置默认 `reasoning_effort`（如 `默认（不传）` / `low` / `medium` / `high` / `xhigh` / `max`，以账户模型目录为准）。
  - 勾选 **「展开后缀」** 后，`/v1/models` 额外暴露 `vmp/chatgpt-plan/<modelId>-low` / `-medium` / `-high` / `-xhigh` / `-max` 变体，方便不同 Agent 在原生下拉列表各自选档。
  - 账户模型目录为该模型列出 `priority` 服务档时，另行展开 `-fast` 与 `-<档位>-fast` 快速变体（请求附带 `service_tier: priority`）；未列出时不展开，也不接受该参数。
  - 回复详细程度：`-verbosity(low|medium|high)` 后缀或 VMP 面板默认值会作为 Responses 的 `text.verbosity` 发送；账户目录写明 `support_verbosity: false` 的模型不发送也不接受该后缀，未写明时视为支持。
- **完整工具块之后的异常输出截停**：
  - 模型写完 VCP 文本工具块后若持续输出空白或重复内容，插件停止上游请求并按 `finish_reason: "stop"` 正常结束本轮，工具照常执行；流式与非流式一致。
  - 被截停的一轮没有上游用量回报，缓存看板不累加该轮 token；日志标记为 `[VMPChatGPT][tool-tail]`，只记字数，不含正文。
- **GPT-6.2 / GPT-6.3 Prompt Caching 适配**：
  - 将全部 `system` / `developer` 消息统一投影到 `input[]` 的 `role: "developer"`（避免 GPT-6.2/6.3 将顶层 `instructions` 视为不可缓存的本轮附加字段）。
  - 请求同步携带话题级稳定 `session_id` 请求头与 `prompt_cache_key`（若上游以 HTTP 400 拒绝 `prompt_cache_key`，自动回退为仅发送 `session_id` 请求头）。
  - 支持 `<!-- VMP_CACHE_SPLIT -->` 显式消息边界切分，多轮对话中自动将动态 `developer` 块与动态 `MemoryThinkingTray` / RAG 托盘一并沉底至本轮最后一条 `user` 消息之前（等效 `depth=1`）。
  - 插件配置项 `VMP_FREEZE_DYNAMIC_IN_LOOP`（默认 `true`）：在同一次回复的多轮工具续写循环内冻结首轮动态块与托盘内容，消除第 2 轮工具返回触发 RAG 刷新导致的缓存塌方；新用户提问时自动解除冻结并全量刷新。

---

## 启用与使用步骤

1. 先启用 `Plugin/VMP/`（将 `plugin-manifest.json.block` 重命名为 `plugin-manifest.json`）。
2. 将本目录下的 `plugin-manifest.json.block` 重命名为 `plugin-manifest.json`。
3. 重启 VCPToolBox，打开 Web 管理面板，在左侧 **「工具 & 插件」** 下进入 **「VMP 模型供应商管理」**。
4. 在 **VMP ChatGPT 订阅** 卡片中启用供应商（可按需勾选「采样兼容」与「显示模型思考过程」），点击 **Continue with ChatGPT** 在浏览器中完成官方授权。
5. 切回 VCPChat，在任意 Agent 的原生模型下拉列表中选择 `vmp/chatgpt-plan/...`（或勾选展开后的 `...-high` 等档位变体）即可开始对话与传图。

### 插件配置项（`config.env` / 后台插件配置）

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :---: | :---: | :--- |
| `VMP_FREEZE_DYNAMIC_IN_LOOP` | boolean | `true` | 工具循环内冻结首轮动态提示与记忆托盘内容，防止第 2 轮工具续写击穿缓存。 |
| `VMP_SHOW_REASONING_SUMMARY` | boolean | `true` | 思考摘要初始默认开关（在 VMP 管理页手动切换后以管理页持久化状态为准）。 |

---

## Prompt Caching 深度优化（插件底层做了哪些改造）

VCP 的 Agent 提示词、工具指南与日记 RAG 叠加后，单次输入很容易达到 `40k–60k+ tokens`，而一次带工具调用的回复往往要连续发 `3–8` 轮请求。如果静态前缀在任一环节被改写，整段提示词都会退回冷计费，快速耗尽 ChatGPT 的 5 小时订阅额度。

为此，`VMPChatGPT` 在底层做了 **5 项专门适配**：

1. **`system` 统一投影为 `input[]` 内的 `role: "developer"`（弃用顶层 `instructions`）**：
   GPT-6.2 / GPT-6.3 在 `/v1/responses` 中会将顶层 `instructions` 视为本轮附加字段，不参与跨轮前缀缓存；且首轮与追问时记忆托盘搬运会造成 `instructions` 与 `input[0]` 边界漂移。统一投影为 `input[]` 内的 `developer` 消息后，前缀起点彻底锁死。
2. **话题级稳定 `session_id` 请求头 + `prompt_cache_key` 双重亲和路由**：
   插件会跨全部 `developer` 块提取当前话题的不可变聊天记录路径（无路径时回退为静态首块哈希），派生确定性 `vmp-s-<hash>` 同时写入 `session_id` 请求头与 `prompt_cache_key`，将同一话题稳定路由至同一缓存节点并隔离不同话题。若上游对某个模型返回 HTTP 400 拒绝 `prompt_cache_key`，自动无感回退为仅发送 `session_id` 请求头。
3. **`<!-- VMP_CACHE_SPLIT -->` 显式消息边界切分 + 动态尾块自动沉底**：
   GPT-6.2 / GPT-6.3 严格按**消息边界**匹配前缀缓存。插件在 `<!-- VMP_CACHE_SPLIT -->` 处将系统提示词切分为「静态 `developer` 首块」与「动态 `developer` 尾块」（同时移除标记本身），并在多轮对话中将 **动态 `developer` 尾块 + 动态 `MemoryThinkingTray`（记忆思维托盘）** 一并沉底至本轮最后一条 `user` 消息之前（等效 `depth=1`，精准识别带换行的托盘块，不误伤单行静态 `dailychat` 系统规则）：
   ```text
   [静态 developer 前缀]
     → [第 1..N-1 轮完整历史对话与工具回执（逐字节不变）]
     → [沉底的动态 developer 尾块 + 记忆思维托盘]
     → [本轮最新 user 消息]
   ```
   跨消息追问时，不仅静态人设命中缓存，**已发生的全部历史对话与大型工具返回结果也能整段命中缓存**。
4. **同轮多步工具循环动态冻结（`VMP_FREEZE_DYNAMIC_IN_LOOP`，默认 `true`）**：
   在同一次用户提问触发的多步工具调用循环内，插件会自动锁定首步沉底锚点并冻结动态 `developer` 尾块与记忆托盘文本，消除第 2 步工具返回时因时间戳更新或重跑 RAG 造成的缓存塌方（实测工具续写命中率可达 **99.6%**）。用户发下一条新消息时自动解冻并全量刷新；若中途发生历史压缩（消息数变短），也会自动安全重锚定。
5. **零隐私泄露的 `[VMPChatGPT][cache]` 分块指纹诊断与管理端缓存看板**：
   插件按 8KB 分块计算短哈希（**零正文、零凭据**，长 Base64 图片仅取头尾轻量摘要），在日志中打印 `match=X/Y` 与精确失配位置（如 `diff=item[0]~char10240` 或 `diff=append@5`）；同时 `VMP` 管理面板的 **「Token 与缓存」** 卡片会实时汇总 `缓存命中数 (命中率%)`。

---

## `Agent/<名称>.txt` 占位符排布建议（无需固定模板）

每位用户的 `Agent/<名称>.txt` 人设结构与自装插件各不相同，**无需套用固定模板或推倒重写**。只需遵循 **「静态在上、动态在下、RAG 进托盘」** 这条原则，把混在人设前中段的“每轮必变”占位符挪到 `<!-- VMP_CACHE_SPLIT -->` 下方（或原生记忆思维托盘内）即可。

### VCP 官方常见占位符静 / 动态分类速查

| 推荐分区 | 常见官方占位符（参考 `config.env.example` / `toolbox_map.json` / 默认 Agent） | 为什么放这里 |
| :--- | :--- | :--- |
| **① 记忆思维托盘区**<br>（顶部 `<---VCP记忆思维区Start--->` … `End`） | `[[...日记本::...]]`、`<<...日记本>>`、`《《...日记本...》》`、`《《...知识库...》》`、`[[VCP元思考...]]` | 随每句提问语义检索变化的 RAG 记忆与元思考块。圈入原生托盘后，`VMPChatGPT` 会在多轮对话中自动将其沉底至末条 `user` 消息前，并在工具循环内冻结。 |
| **② 静态前缀区**<br>（`<!-- VMP_CACHE_SPLIT -->` 上方） | 角色人设正文、长期准则、手写工具速查、`{{VarUser}}`、`{{VarSystemInfo}}`、`{{VarToolList}}` / `{{VarToolLite}}`、`{{VarDailyNoteGuide}}`、`{{VarJEVTool}}`、`{{VarRendering}}`、`{{TarEmojiPrompt}}`、`{{*表情包}}`（以及指向静态文件的 `{{VarForum}}`、固定文本的 `{{VarHome}}`） | 跨轮次逐字不变的内容。放在上半区作为稳定缓存前缀，静态占比越高，跨消息追问省额度越明显。 |
| **③ 每轮动态尾区**<br>（`<!-- VMP_CACHE_SPLIT -->` 下方，或一并放入记忆思维托盘） | **实时时间 / 天气 / 日程（最常见的隐蔽缓存杀手）**：`{{TarSysPrompt}}`（官方默认展开含 `{{VarTimeNow}}` 当前时间与 `{{VCPWeatherInfo}}`！不少默认人设将其写在人设中段、`{{VarToolList}}` 之前，每分钟变动都会连累后方数万字工具说明整段失效）、`{{VarTimeNow}}`、`{{Date}}`、`{{Today}}`、`{{VCPWeatherInfo}}` / `{{VCPWeatherInfoNow}}`、`{{VCPNextSchedule}}` | 每分钟或每小时都会变化，必须放到切分标记下方，避免打断上方静态前缀。 |
| **③ 每轮动态尾区**<br>（同上） | **按问法动态展开/折叠的工具收纳箱（`toolbox_map.json`）**：`{{VCPFileToolBox}}`、`{{VCPMemoToolBox}}`、`{{VCPMediaToolBox}}`、`{{VCPSearchToolBox}}`、`{{VCPContactToolBox}}` 等 | 默认随每句提问语义动态切换展开/折叠状态，放在静态区中段会在追问时击穿前缀；移至 `<!-- VMP_CACHE_SPLIT -->` 下方即可（若希望留在静态区，也可搭配 VCP 原生 `[[VCPStaticFold::Lite]]` / `[[VCPStaticFold::Full]]` 固化折叠态，代价是关闭按问法动态折叠）。 |
| **③ 每轮动态尾区**<br>（同上） | **定时刷新或实时状态类插件占位符**：如 `{{VCPForumLister}}`（5 分钟刷新帖子列表）、被插件动态改写的首页/状态变量，以及自行安装的各类跨端流水、心境状态、实时看板类占位符 | 只要内容可能跨轮次变动，统一放到切分标记下方就能隔离开对静态前缀的影响。 |

### 三区位置示意骨架

```markdown
<---VCP记忆思维区Start--->
# 随每轮提问变化的 RAG 日记、知识库、元思考
<---VCP记忆思维区End--->

# 静态前缀区：固定人设、长期准则、{{VarUser}}、{{VarSystemInfo}}、
# {{VarToolList}}、{{VarDailyNoteGuide}}、{{VarRendering}}、{{TarEmojiPrompt}} 等

<!-- VMP_CACHE_SPLIT -->

# 每轮动态尾区：{{TarSysPrompt}}（含 {{VarTimeNow}} / {{VCPWeatherInfo}}）、
# {{VCPNextSchedule}}、{{VCPForumLister}}、动态折叠的 {{VCP*ToolBox}}、
# 以及其他会随轮次或时间变化的自定义插件占位符
```

### 3 步用日志自检你的 `Agent.txt`

1. 在同一话题里连续发 2 条普通消息（或触发一次工具调用）。
2. 在 VCPToolBox 日志（`ServerLog.txt`）中搜索 `[VMPChatGPT][cache]`，查看第 2 条请求的 `diff=...` 与 `cached=... / in=...`：
   - 若出现 **`diff=item[0]~charX`**（如 `char4200`）：说明系统提示词首块在约第 `X` 个字符附近发生了变动，击穿了静态前缀。找到该位置对应的动态变量或插件占位符，移至 `<!-- VMP_CACHE_SPLIT -->` 下方（或迁入记忆思维区托盘）即可。
   - 若显示 **`diff=append@...`** 且 `cached` 接近 `in`（扣除本轮新增消息与少量动态尾块）：说明前缀命中已达最优，无需调整。
3. 若单次输入达到 `>= 180000` tokens，日志会打印 `[VMPChatGPT][warn]` 提醒开启新话题或裁剪历史；跨天或长时间静置的旧话题缓存已过期，首轮会全量冷计费，建议长任务适时切新话题。

### 实测参考（`vmp/chatgpt-plan/gpt-6.3-astra`，同 2 条消息 + 1 次工具调用）

| 阶段 | 工具续写缓存命中 | 跨消息缓存命中 | 未缓存总输入 |
| :--- | :---: | :---: | :---: |
| 修复前基线 | 1,718 / 58,491 (`2.9%`) | 0 / 59,055 (`0%`) | 174,891 |
| `developer` 消息化 + `prompt_cache_key` | 57,998 / 58,220 (`99.6%`) | 0 / 58,228 (`0%`) | 116,372 |
| + 移出动态工具箱至分隔线下 | 57,926 / 58,148 (`99.6%`) | 21,888 / 58,509 (`37.4%`) | **94,693 (-45.9%)** |

> 注：以上数据来自本机 `ModelTrajectory` 与上游返回的 `usage.input_tokens_details.cached_tokens`。

---

## 作者、致谢与声明

- **作者**：瑶序@冬竹子（翔）
- **社区贡献**：感谢 `CI-IISATO`（PR #781）贡献原生图片输入支持与纯净主线修复。
- **独立一键安装仓**：https://github.com/atmyrx/vcp-model-providers
- **声明**：本项目为社区第三方插件，与 OpenAI 无隶属关系。请遵守 OpenAI 服务条款与 SIWC 使用边界，仅将订阅授权用于个人本地应用，**切勿**用于共享反代或商业转售。
