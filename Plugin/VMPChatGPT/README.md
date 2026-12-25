# VMPChatGPT — VMP ChatGPT 订阅

**作者**：瑶序@冬竹子（翔）

`VMPChatGPT` 是基于 OpenAI 官方 **Sign in with ChatGPT (SIWC)** 协议实现的第三方 VMP 供应商插件，零外部 npm 依赖，依赖 `VMP` 模型供应商管理插件。

## 官方授权与使用边界

- 使用 OpenAI 官方 **Sign in with ChatGPT (SIWC)** 标准 **OAuth 2.0 + PKCE** 授权流程（浏览器跳转 `https://auth.openai.com` 由用户亲自确认）。
- 授权完成后直连官方 `https://api.openai.com/v1/models` 与 `https://api.openai.com/v1/responses`，**不是逆向抓包、Cookie 提取或第三方中转反代**。
- 仅面向**本地个人 VCP 实例**使用，严禁改造为共享或对外分发的通用 API 代理。
- 请遵守 OpenAI 服务条款与 SIWC 使用边界。

## 核心特性

- **零外部 npm 依赖**（`dependencies: {}`）：
  - 凭据加密存储：Node 原生 `crypto` AES-256-GCM 原子加密文件（`accounts.vmp.enc`），损坏时 fail-closed 不覆盖。
  - ID Token 验签：动态 OIDC Discovery + Node 原生 `crypto` RS256/ES256 JWKS 验签。
  - 系统代理感知：支持环境变量代理与 Windows 系统代理异步探测（60s 缓存，变更自动重建连接池；复用宿主 `undici` 的 `ProxyAgent`）。
- **图片输入**：账户模型目录标明支持图片时，用户消息中的图片（PNG、JPEG、WebP、GIF 或 https 链接）原样发送给模型；音频、视频暂不支持，会以一句文字说明代替。单次请求上限 48 MB。
- **推理档位选择**：支持按模型设置默认 `reasoning_effort`，或勾选「展开后缀」额外暴露 `-low / -medium / -high / -xhigh` 变体。
- **GPT-6.2 / GPT-6.3 Prompt Caching 适配**：
  - 将 `system` / `developer` 消息统一投影到 `input[]` 的 `role: "developer"`，并携带话题级稳定 `session_id` 请求头与 `prompt_cache_key`（遇 HTTP 400 自动回退为仅发送 `session_id`）。
  - 可在 `Agent/<名称>.txt` 的静动态分界处插入 `<!-- VMP_CACHE_SPLIT -->`：静态内容放在上方、每轮动态内容放在下方。多轮对话中动态 `developer` 块与动态 `MemoryThinkingTray` / RAG 托盘会一并沉底至本轮最后一条 `user` 消息之前。
  - 插件配置项 `VMP_FREEZE_DYNAMIC_IN_LOOP`（默认 `true`）可在同一次回复的多轮工具续写循环内冻结首轮动态块与托盘内容，避免第 2 轮工具返回击穿缓存；每轮新用户提问仍正常全量刷新。
  - 日志中搜索 `[VMPChatGPT][cache]` 可自检命中情况：若出现 `diff=item[0]~charX`，将对应动态内容移至 `<!-- VMP_CACHE_SPLIT -->` 下方即可；`diff=append@...` 表示前缀命中良好。

## 启用方式

1. 先启用 `Plugin/VMP/`（将 `plugin-manifest.json.block` 重命名为 `plugin-manifest.json`）。
2. 将本目录下的 `plugin-manifest.json.block` 重命名为 `plugin-manifest.json`。
3. 重启 VCPToolBox，打开管理面板 **「工具 & 插件」→「VMP 模型供应商管理」**，启用供应商并点击 **Continue with ChatGPT** 完成授权。
