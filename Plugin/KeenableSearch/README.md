# KeenableSearch

用 [Keenable](https://keenable.ai) 做网页搜索，返回标题、链接和摘要组成的 Markdown 列表。

- **不填 Key**：调用 `POST https://api.keenable.ai/v1/search/public`（请求头 `X-Keenable-Title`），每个 IP 每小时 1,000 次、每秒 10 次。
- **填写 `KeenableKey`**：调用 `POST https://api.keenable.ai/v1/search`（请求头 `X-API-Key`），每月 10 万次免费额度；支持英文逗号分隔多个 Key 自动负载均衡与故障轮换，并可通过 `KEENABLE_FALLBACK_PUBLIC=true` 在 Key 配额耗尽时自动降级免 Key 公共池保底。
- **代理与连接韧性**：Node.js 原生 `fetch` 默认不会读取操作系统级系统代理。若本地网络直连 `api.keenable.ai`（Google Cloud 全球接入点）超时或遇到 TLS 重置，可在 `config.env` 中配置 `KEENABLE_PROXY=http://127.0.0.1:7890`（基于仓库内置 `undici.ProxyAgent`，代理不可用时自动平滑回退直连，支持瞬时故障指数退避重试与真实底层错误码脱敏透出）。

可选调用参数：`max_results`（1–20）、`site`（只搜某个域名）、`published_after`（`YYYY-MM-DD`）。

## 测试

```bash
node --test Plugin/KeenableSearch/KeenableSearch.test.js
echo '{"query":"VCPToolBox"}' | node Plugin/KeenableSearch/KeenableSearch.js
```

English: Keenable web search plugin for VCPToolBox. Works out-of-the-box without an API key; `KeenableKey` enables the keyed API (supports comma-separated multi-key rotation and optional keyless fallback via `KEENABLE_FALLBACK_PUBLIC=true`), and `KEENABLE_PROXY` enables explicit HTTP(S) proxy routing with automatic direct-connection fallback. Docs: https://docs.keenable.ai
