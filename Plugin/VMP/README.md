# VMP — VCP 模型供应商管理

> Vendor-neutral model provider extension for **VCPToolBox**. Zero VCPChat frontend changes. Default disabled (`plugin-manifest.json.block`).

**`VMP`（VMP 模型供应商管理）** 是内置于 **VCPToolBox** 的厂商中立模型供应商扩展底座插件。它在**完整保留原有 API 渠道（New API / 官方 API 等）**的前提下，负责第三方模型供应商的发现、启停、模型目录增量分发、请求级严格绑定、推理档位与思考摘要开关、状态持久化及管理面板入口（按需挂载于后台左侧 **「工具 & 插件」** 下）。

虽然当前首发配套的供应商插件是 **`VMPChatGPT`**，但底层模块（`modules/modelProvider/`）与具体厂商解耦，后续可按相同契约继续接入其他模型商或订阅源。

---

## 架构概览

```mermaid
flowchart TD
    UI["VCPChat 原生模型选择器\n(零前端改动)"] --> TB["VCPToolBox"]
    TB -->|"普通模型 (原链路不变)"| API["原有 API / New API 等渠道"]
    TB -->|"vmp/<providerId>/<model>"| VMP["VMP 模型供应商管理\n(modules/modelProvider + Plugin/VMP)"]
    VMP --> GPT["VMPChatGPT 插件\n(零外部依赖 · SIWC)"]
    VMP -.->|"可扩展其他供应商"| OTHER["未来其他模型商 / 订阅源"]
    GPT --> OAUTH["OpenAI 官方 SIWC\nOAuth 2.0 + PKCE"]
    GPT --> RESP["api.openai.com/v1/responses\n(SSE · 图片 · 思考摘要 · 缓存)"]
```

---

## 核心设计

- **默认禁用、按需挂载**：随仓库以 `plugin-manifest.json.block` 提供。未启用插件的用户零行为变化、左侧导航零额外入口；启用 `VMP` 后，管理面板左侧 **「工具 & 插件」** 下才会出现 **「VMP 模型供应商管理」** 入口（组件位于 `AdminPanel-Vue/src/pluginPanels/VMP/`）。
- **零 VCPChat 前端改动**：扩展模型在 `/v1/models` 返回完整成功原生目录后增量追加为 `vmp/<providerId>/<model>`（响应头附 `Cache-Control: private, no-store`），直接出现在 VCPChat 原生模型下拉列表中。
- **请求级严格绑定、零静默回退**：仅拦截前缀为 `vmp/` 的请求；普通模型完全走原有链路。扩展供应商未就绪或出错时显式返回错误，**绝不静默回退**至付费 API 渠道。
- **推理档位与后缀变体展开**：
  - 支持在管理页「模型目录」为每个支持多档位的模型设置默认 `reasoning_effort`（持久化至 `state.json`）。
  - 勾选 **「展开后缀」** 后，`/v1/models` 额外暴露 `vmp/<providerId>/<modelId>-low` / `-medium` / `-high` / `-xhigh` / `-max` 变体（以供应商目录实际提供的档位为准），便于不同 Agent 在下拉列表中各自选档；隐藏基础模型时连带隐藏并拒绝其展开变体。
  - 供应商目录标明某模型支持快速档位（`service_tiers` 含 `priority`）时，展开后再额外暴露 `-fast`（默认档位）与 `-<档位>-fast` 变体，请求时附带 `service_tier: priority`；目录未标明的模型不出现快速变体。
  - `/v1/models` 中有档位的 `vmp/` 模型行（含展开变体）附带 `reasoning_levels` 字段，列出该模型可接受的 `reasoning_effort`，客户端可据此提供手动选档；请求体显式携带的 `reasoning_effort` 优先于后缀档位。
  - 支持快速档位的模型可在「默认参数」中打开 **「快速模式」**：请求基础模型名（不带后缀）时也附带 `service_tier: priority`，与 `-fast` 变体相同；带档位后缀的名字不受影响。
  - 回复详细程度：供应商声明支持的模型可加 `-verbosity(low|medium|high)` 后缀（发送为 Responses 的 `text.verbosity`）。带 `-verbosity(...)` 的名字不列入 `/v1/models`，可手写调用，也可建为预设。「默认参数」中的 **「详细程度」** 作用于名字里未写 `-verbosity(...)` 的调用。
  - 后缀顺序任意，每种最多一个：`-<档位>`、`-fast`、`-verbosity(...)`，例如 `gpt-6.3-astra-verbosity(low)-high`。档位与 `-fast` 后缀仍需先开启「展开后缀」；后缀写错、重复或该模型不支持时按“模型不在目录”处理。默认快速档与默认详细程度存于 `state.json`（`fastDefaults`、`verbosityDefaults`）。
  - **预设**：每个模型下方的「预设」表可把一组参数（推理档位、详细程度、快速）存为一个模型名，打开显示的预设列入 `/v1/models`，不需要开启「展开后缀」。名称可留空（使用后缀写法，例如 `gpt-6.3-astra-high-fast`），也可自定义（限英文字母、数字及 `. _ -`，不得与基础模型名、后缀写法或其他预设重名）。预设未设定的参数沿用该模型的默认参数；快速开关关闭也表示沿用默认快速档（未命名且设了档位的预设与手写的同名后缀一致，不沿用默认快速档）。基础模型隐藏时其预设一并隐藏并拒绝调用；关闭显示的预设不再列出，也不能调用。预设存于 `state.json` 的 `presets`（`[{ id, model, name, effort, verbosity, fast, visible }]`），管理接口为 `savePreset` / `removePreset`。
- **思考过程摘要开关与实时统计**：
  - 管理页提供 **「显示思考过程」** 实时开关（默认开启，持久化至 `state.json`），关闭后不再向支持推理的模型请求思考摘要，也不在聊天框展示思考折叠框。
  - 管理页统计卡片实时汇总本轮请求成功/总次数、累计 `Tokens` 与 `缓存命中`（`cachedTokens`），避免重复计数。
- **状态持久化**：启停状态、采样兼容选项、思考摘要开关、隐藏模型、默认推理档位及展开设置均持久化至本地 `state.json`（Windows 为 `%LOCALAPPDATA%\VCPToolBox\VMP\state.json`，其他平台为 `~/.vcptoolbox/vmp/state.json`），重启自动恢复。

---

## 启用与使用步骤

1. 将 `Plugin/VMP/plugin-manifest.json.block` 重命名为 `plugin-manifest.json`。
2. 如需使用 ChatGPT 订阅供应商，同步启用 `Plugin/VMPChatGPT/`（将 `plugin-manifest.json.block` 重命名为 `plugin-manifest.json`）。
3. 重启 VCPToolBox，打开 Web 管理面板，在左侧 **「工具 & 插件」** 下进入 **「VMP 模型供应商管理」**。
4. 在对应供应商卡片中启用供应商并完成连接（以 `VMPChatGPT` 为例：点击 **Continue with ChatGPT** 完成官方 SIWC 授权）。
5. 切回 VCPChat，在任意 Agent 的原生模型下拉列表中选择 `vmp/<providerId>/<model>`（或展开后的档位后缀变体）即可使用；原有的人格、记忆/日记与 VCP 文本工具循环全部照常运行。

> **停用 / 回滚**：只需将 `plugin-manifest.json` 改回 `plugin-manifest.json.block` 并重启 VCPToolBox 即可，原有普通 API 渠道不受任何影响。

---

## 订阅额度与 Prompt Caching 优化指引

`VMP` 管理面板的 **「Token 与缓存」** 卡片会实时汇总累计 `Tokens` 与 `缓存命中数 (命中率%)`。如果你搭配 **`VMPChatGPT`** 使用订阅额度，建议在 `Agent/<名称>.txt` 中遵循三条极简原则（**无需套用固定模板**）：

1. **RAG 记忆与元思考放进托盘**：用 VCP 原生的 `<---VCP记忆思维区Start--->` / `<---VCP记忆思维区End--->` 圈住会随每轮提问检索变化的日记、知识库与元思考占位符。
2. **固定人设与工具指南留在上方静态区**：把多轮对话中逐字不变的角色设定、准则及 `{{VarToolList}}` / `{{VarDailyNoteGuide}}` 等放在上半区作为稳定缓存前缀。
3. **动态占位符移到 `<!-- VMP_CACHE_SPLIT -->` 下方**：把包含实时时间/天气的 `{{TarSysPrompt}}` / `{{VarTimeNow}}`、定时刷新的 `{{VCPForumLister}}`、按问法动态折叠的 `{{VCP*ToolBox}}` 以及其他会每轮变化的自定义插件变量统一移至该标记下方。

完整的 **5 项底层 Prompt Caching 改造原理**、**VCP 官方常见占位符静/动态分类速查表**、**3 步 `[VMPChatGPT][cache]` 日志自检方法** 以及 **三阶段实测对比数据**，请查阅配套文档：[`../VMPChatGPT/README.md`](../VMPChatGPT/README.md)。

---

## 扩展新的模型供应商

`VMP` 通过 `service` / `direct` 插件契约发现供应商。新增一个供应商插件只需：

1. 在 `plugin-manifest.json` 中声明 `vmpProvider: { version: 1, providerId: "<id>" }`；
2. 导出 `descriptor`：`{ version: 1, providerId, serviceName, displayName, toolMode }`；
3. 导出 `attachVmp({ version, ProviderError, onChange, omitSampling })`：返回包含 `modelProvider`（实现 `isReady`、`listModels`、`generate`）、`management` 与 `detach()` 的受控句柄。

`generate(request, lifecycle)` 会通过 `lifecycle.reasoningSummary` 接收「显示思考过程」实时开关状态，并通过 `lifecycle.onUsage(usage)` 回报 token / 缓存统计。详细参考 `Plugin/VMPChatGPT/index.js` 与 `Plugin/VMPChatGPT/lib/planProvider.js`。

---

## 运行自测

```bash
node --test tests/vmpModelProviders.test.js tests/vmpChatRequest.test.js
```

覆盖零外部依赖加载、AES-256-GCM 凭据加密与损坏保护、OAuth PKCE + RS256 JWKS 验签、SSE 容错、真实 `ChatCompletionHandler` 端到端文字与图片请求、推理档位与后缀变体、思考过程摘要开关与 HTTP 400 回退、实时 Token/缓存统计累加、Prompt Caching 动态块沉底与工具循环冻结、异步代理探测与存储缓存等。

---

## 作者、声明与许可

- **作者**：瑶序@冬竹子（翔）
- **社区贡献**：感谢 `CI-IISATO`（PR #781）修复纯净主线 `occurrence` 引用并贡献原生图片输入支持。
- **独立一键安装仓**：https://github.com/atmyrx/vcp-model-providers
- **声明**：本插件为社区贡献的可选扩展，与 OpenAI 无隶属关系。
