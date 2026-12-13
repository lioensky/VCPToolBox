# VCPContextBridge · VCP 上下文桥接器

外部客户端可以在请求模型前，把完整的聊天消息交给 VCP 展开环境宏、召回日记和知识库内容。`ResolveContext` 返回处理后的消息，客户端继续负责模型请求和工具循环。

如果只需要在 VCP 插件内部查询上下文向量，参见 [RAGDiaryPlugin 的 ContextBridge 接口](../../docs/CONTEXT_BRIDGE.md)。

## 接入

1. 启用 `VCPToolBridge` 和 `VCPContextBridge` 后重启 VCP。日记与知识库检索还需要 `RAGDiaryPlugin`。
2. 客户端通过分布式 WebSocket 发送 `get_vcp_manifests`，在 `VCPContextBridge` 的 `capabilities` 中读取 `invocationCommands` 和 `contextMacros`。该插件声明 `agentCallable: false`，由客户端的上下文处理流程调用。
3. 用 `execute_vcp_tool` 发送一次 `ResolveContext` 请求。例如，展开第一条系统消息里的日期，并检索项目日记：

```json
{
  "type": "execute_vcp_tool",
  "data": {
    "requestId": "context-1",
    "toolName": "VCPContextBridge",
    "toolArgs": {
      "command": "ResolveContext",
      "environment": [0],
      "messages": [
        { "role": "system", "content": "今天是 {{Date}}。{{项目日记本::Last1}}" },
        { "role": "user", "content": "上次讨论到哪一步了？" }
      ]
    }
  }
}
```

按 `requestId` 匹配 `vcp_tool_result`。成功时使用 `data.result.messages` 作为下一次请求的完整消息列表。若本轮已展开环境宏，结果还会包含 `environmentResolved: true`。发送到外部模型前，请确认该渠道适合接收检索到的日记、预设和媒体。

## 图片辅助召回

启用 `ImageProcessor` 并配置 VCP 多模态转写模型后，在 `environment` 指定的 system 模板里直接写 `{{TransBase64+}}`。例如将上例的模板改为 `{{TransBase64+}} [[项目日记本::RiverMemo]]`。记忆指令也可以放在另一条系统通知中。`contextMacros` 在转写插件就绪时提供这个选项。

桥接器在有记忆指令时，取最近一条真实用户消息中的内嵌 Base64 图片、音频或视频。缓存未命中时，媒体会发送给 VCP 配置的转写模型。成功后由 `ImageProcessor` 在本机 SQLite 缓存原始媒体和描述。RAG 用用户正文和描述查询，回答模型收到原消息及检索结果，原有媒体顺序和 `::Base64Memo` 追加内容均保留。转写全部失败时沿用普通检索。

## 参数与处理顺序

| 参数 | 用法 |
| --- | --- |
| `messages` | 必填。按原顺序提供完整的 OpenAI 格式消息，包括历史、工具消息和媒体。返回内容可能包含 Base64Memo 追加的图片。 |
| `environment` | 可选。指定需要展开环境宏的 `system` 消息下标，从 0 开始。省略或传空数组时直接走原生记忆预处理。 |
| `model` | 可选。目标模型 ID，供 Sar 匹配提示词。 |

环境宏由分布式工具桥调用，支持 Agent、Toolbox、Var/Tar、Sar、时间、表情包及允许的静态信息。模板中的记忆指令可参与本轮检索。天气、论坛等静态输出在检索结束后填回，避免其中的示例指令触发额外检索。只展开环境宏且没有记忆指令时跳过检索。

检索通过 `PluginManager.executeMessagePreprocessor` 使用当前加载的 `RAGDiaryPlugin` 实例及其配置、向量历史和折叠存储。角色、前缀和检索修饰符沿用原生规则。
