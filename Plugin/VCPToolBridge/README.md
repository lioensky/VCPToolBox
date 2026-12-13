# VCPToolBridge · 分布式工具桥接

连接分布式 WebSocket 后发送 `get_vcp_manifests`，从 `data.plugins` 获取开放的本地插件和命令。清单与执行共用插件名、显示名过滤规则，指向其他节点的调用由分布式路由处理。

清单中的 `pluginType` 标明执行类型。插件声明了正整数超时时间时，清单会带上 `communication.timeout`（毫秒）。同步插件执行结束才返回结果，客户端可按该时限预留回传时间；异步插件的首次回执和后续执行可分别计时。

分布式 `get_vcp_manifests` 的响应 `data.features` 含 `functionCall` 时，客户端可通过 `execute_vcp_tool` 发送 `data: {"requestId":"r1","call":{"name":"SciCalculator","arguments":{"expression":"sqrt(81)"}}}`。`call` 复用 HumanTool 的单次 JSON 调用格式，包括单条 `tool_calls`。桥继续使用分布式连接和 `vcp_tool_result` 回执。旧格式 `data: {"requestId":"r1","toolName":"SciCalculator","toolArgs":{"expression":"sqrt(81)"}}` 仍可使用；同一请求只能选一种格式。HumanTool 的独立 HTTP 监听和授权设置只适用于其 HTTP 入口。

每次调用带独立的 `requestId`。异步插件先返回 `taskId`，后续进度和最终结果由桥接器发回原连接。若多个在途任务返回相同的 `taskId`，桥接器向相关请求报告冲突，并丢弃无法区分的回调。
