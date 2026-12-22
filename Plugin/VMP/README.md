# VMP — VCP 模型供应商管理

**作者**：瑶序@冬竹子（翔）

`VMP` 是面向 **VCPToolBox** 的厂商中立模型供应商扩展底座插件，用于在保留原有 API 渠道（如 New API / 官方 API 等）的前提下，将第三方供应商模型以 `vmp/<providerId>/<model>` 形式增量分发到 `/v1/models`，供 VCPChat 原生模型选择器直接选用。

## 核心设计

- **默认禁用**：随仓库以 `plugin-manifest.json.block` 提供；不需要扩展供应商的用户不会加载本插件，也不会在管理面板左侧栏看到额外入口。
- **按需挂载管理入口**：启用 `VMP` 后，管理面板左侧 **「工具 & 插件」** 下会出现 **「VMP 模型供应商管理」** 入口（组件位于 `AdminPanel-Vue/src/pluginPanels/VMP/`）。
- **请求级严格绑定与零静默回退**：仅拦截前缀为 `vmp/` 的请求；普通模型完全保持原生链路。扩展供应商故障时显式报错，绝不静默回退至付费 API 渠道。
- **可扩展供应商契约**：任意 `service` / `direct` 插件只需在 manifest 中声明 `vmpProvider` 字段，并导出 `descriptor` 与 `attachVmp({ ProviderError, omitSampling })`，即可接入供应商注册表、目录协调、显隐开关及持久化状态管理。

## 启用方式

1. 将本目录下的 `plugin-manifest.json.block` 重命名为 `plugin-manifest.json`。
2. 如需使用 ChatGPT 订阅供应商，同步启用 `Plugin/VMPChatGPT/`。
3. 重启 VCPToolBox，在管理面板左侧 **「工具 & 插件」→「VMP 模型供应商管理」** 中配置供应商与模型展示策略。

## 离线测试

```bash
node --test tests/vmpModelProviders.test.js
```
