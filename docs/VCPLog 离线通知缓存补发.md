# VCPLog 离线通知缓存补发与 `deviceName` 设备识别协议

## 一、核心状态机模块

**[`modules/vcpLogReplayManager.js`](../modules/vcpLogReplayManager.js#L1)**（单例）集中维护 VCPLog 通道的离线缓存与按设备差集补发状态机：

- 全局缓存 `cache[]`：最多 **100 条**，每条最长保留 **24 小时**；`tool_approval_request` 类型的缓存条目额外以 `approvalTtlMs` 提前过期。
- 设备表 `devices: Map<deviceKey, DeviceState>`：**断线保留状态并标记离线**；优先使用前端上报的 `deviceName` 识别设备，未上报时回退到同一 IP 归并。
- 每个设备的 `deliveredIds: Set` 记录该设备在当前缓存生命周期内已成功收到的条目，作为补发差集依据。
- 上线后启动 **3 秒稳定窗口**（`onlineStabilityMs`），窗口结束时仍在线才触发补发。
- 逐条补发，条间保持 `replayIntervalMs=80ms` 节流间隔，补发包附加 `_vcpReplay: true` 与 `_vcpReplayOriginalAt` 元数据。
- 周期性 `_sweep()`（每分钟一次）：清理过期缓存、回收失效 `deliveredIds` 引用、淘汰长期不活动设备（默认 7 天 TTL）。

公开 API：
- `registerOnline({ deviceKey, clientIp, clientId, sendFn })`
- `handleOffline({ deviceKey, clientId })`
- `enqueue(payload)` / `recordDelivered(deviceKey, entryId)`
- `cancelApprovalCache(requestId)`（供 `PluginManager` 在用户响应或取消审核后调用）
- `getStats()` / `reset()` / `shutdown()`

## 二、`WebSocketServer.js` 接入拓扑

[`WebSocketServer.js`](../WebSocketServer.js#L8) 在升级握手、连接关闭与消息广播三个生命周期节点挂载补发器：

1. **模块引入**：顶部加载单例 [`vcpLogReplayManager`](../modules/vcpLogReplayManager.js#L1)。
2. **通用设备名规范化**：通过 `normalizeDeviceName(value)` 清洗前端经 WebSocket URL 查询参数上报的 `deviceName`。
3. **升级握手注册**（[`WebSocketServer.js#L370`](../WebSocketServer.js#L370)）：在 `handleUpgrade` 中从 `x-forwarded-for` / `socket.remoteAddress` 解析标准化 `clientIp`，并从 `parsedUrl.query`（兼容 `deviceName` / `device_name` / `devicename`）提取 `vcpLogDeviceName`；对 `clientType === 'VCPLog'` 的连接优先生成 `deviceName:<name>` 作为 `deviceKey`（未上报时回退到 IP 或 `noip-<clientId>`），调用 `registerOnline` 注册并注入 `sendFn`，保证同一 IP 下的网页端、桌面端与酒馆端各自独立维护 `deliveredIds`。
4. **断线状态切换**（[`WebSocketServer.js#L614`](../WebSocketServer.js#L614)）：`ws.on('close')` 中对 VCPLog 连接调用 `handleOffline`，保留设备差集记录并清理稳定窗口计时器。
5. **广播入队与投递记账**（[`WebSocketServer.js#L702`](../WebSocketServer.js#L702)）：`broadcast()` 在 `targetClientType === 'VCPLog'` 时调用 `enqueue` 入缓存；在线投递成功的客户端调用 `recordDelivered(deviceKey, entryId)` 记录已达状态（[`WebSocketServer.js#L725`](../WebSocketServer.js#L725)）。`VCPInfo` 与 `AdminPanel` 实时通道保持纯即时流式广播。
6. **外部控制导出**（[`WebSocketServer.js#L1291`](../WebSocketServer.js#L1291)）：`module.exports` 暴露 `cancelVcpLogApprovalCache(requestId)` 与 `getVcpLogReplayStats()`。

## 三、`Plugin.js` 审核生命周期联动

[`Plugin.js`](../Plugin.js#L1592) 将工具审核超时与响应消解同步至 VCPLog 补发队列：

1. **审核请求广播注入短 TTL**（[`Plugin.js#L1592`](../Plugin.js#L1592)）：构造 `tool_approval_request` 时在 `approvalRequest.data` 中附带 `approvalTtlMs = this.toolApprovalManager.getTimeoutMs()`（[`Plugin.js#L1606`](../Plugin.js#L1606)），补发缓存据此为审核条目设置精确超时，过期后自动剔除。
2. **审核消解主动撤回缓存**（[`Plugin.js#L870`](../Plugin.js#L870)、[`Plugin.js#L2233`](../Plugin.js#L2233)）：当审核请求被批量取消或用户通过 `handleApprovalResponse` 提交响应（批准 / 拒绝 / 静默拒绝）时，先调用 `this.webSocketServer.cancelVcpLogApprovalCache(requestId)` 清除对应缓存条目，再结算业务 Promise，确保重连客户端仅收到仍待处理的有效通知。

## 四、协议约束与缓存机制
| 决策 | 选择 |
|---|---|
| 设备识别 | 优先使用前端上报的 `deviceName`;未上报时回退 IP-based;模块对外仍只感知抽象 `deviceKey` |
| 前端适配 | WebSocket URL 追加 `?deviceName=<稳定设备名>` 即可接入独立补发设备身份 |
| 覆盖广播通道 | 仅 `targetClientType === 'VCPLog'`(VCPInfo / AdminPanel 专用通道不缓存) |
| 上线补发触发 | 重连后启动 3s `setTimeout`,期间若再次断线 → `clearTimeout` 取消 |
| 补发方式 | 逐条原 type 重发,客户端无需改造;条间 80ms 节流 |
| 补发可观测性 | 稳定窗口结束、待补发数量、开始补发、补发结束均输出运行日志 |
| 审核类缓存 | 单条 TTL = `toolApprovalManager.getTimeoutMs()`;用户已响应 → PluginManager 主动取消 |
| 失败投递 | 重发过程中任一条 `send` 失败即视为掉线、停止后续重发,等待下次 stability 窗口 |
| 持久化 | 不持久化,主服务重启后重置;长期未活动设备 7 天后回收 |

## 五、行为示例

1. 某 VCPChat 连入(IP=192.168.1.50)→ device 表记录 `192.168.1.50`,在线。
2. 服务端有 5 条 VCPLog 通知广播 → 该设备每条都收到,deliveredIds 包含全部 5 个 id。
3. VCPChat 断线 → device 保留,标记 offline。
4. 服务端又广播 3 条 VCPLog 通知,其中包括 1 个工具审核请求 → 全部入 cache,该 device 的 deliveredIds 不变,新 id 没有进入。
5. 期间用户在另一台设备上点击"批准"该审核 → `handleApprovalResponse` 触发 `cancelVcpLogApprovalCache` → 缓存中那条审核被剔除。
6. VCPChat 重连(还是 192.168.1.50)→ device 重新置为在线,启动 3s stability 窗口。
7. 3s 内未再次断线 → 触发 replay,把"该 device 没收过 + 仍在 cache 内"的 **2 条**(审核那条已被取消)逐条按 80ms 间隔补发,客户端能据 `_vcpReplay: true` 区分。
8. 同设备又断线 / 再上线 → 重复 4–7。

## 六、前端适配开发说明:deviceName

### 6.1 适配目标

多个通知监听前端可能来自同一 IP,例如:

- AdminPanel 网页通知抽屉;
- VCPChat 桌面端通知栏;
- SillyTavern 油猴通知栏;
- 其它网页端或移动端监听器。

如果只按 IP 识别设备,同 IP 下某个客户端收到通知后会写入该 IP 的 `deliveredIds`,导致另一个客户端重新上线时被误判为"已经收到",从而不再补发。

因此前端应在连接 VCPLog WebSocket 时上报稳定 `deviceName`,让每个前端拥有独立补发状态。

### 6.2 WebSocket URL 约定

前端连接 VCPLog 通道时,在原 URL 后追加查询参数:

```text
/VCPlog/VCP_Key=<VCP_Key>?deviceName=<稳定设备名>
```

后端兼容以下参数名:

```text
deviceName
device_name
devicename
```

后端会把设备键解析为:

```text
deviceName:<稳定设备名>
```

未上报 `deviceName` 的旧客户端保持原兼容行为:继续按 IP 或 `noip-<clientId>` 识别。

### 6.3 AdminPanel 已内置适配

[`routes/admin/system.js`](../routes/admin/system.js#L295) 的 `/admin_api/notifications/connection` 已为 AdminPanel 通知抽屉生成专属设备名:

```text
AdminPanel-Vue-Notifications
```

返回的 `wsUrl` 形如:

```text
ws://<host>:<port>/VCPlog/VCP_Key=<key>?deviceName=AdminPanel-Vue-Notifications
```

因此 [`AdminPanel-Vue/src/stores/notifications.ts`](../AdminPanel-Vue/src/stores/notifications.ts#L403) 直接使用后端返回的 `wsUrl` 即可,无需前端额外拼接。

### 6.4 第三方前端建议

第三方前端应选择一个稳定且能区分客户端类型的名字,例如:

```text
VCPChat-Desktop
SillyTavern-NotificationBar
OpenWebUI-VCPLogPanel
Mobile-Web-Notifications
```

如果同一种前端可能在同一用户环境中打开多个独立实例,建议把本地持久化实例 ID 拼进去:

```text
VCPChat-Desktop:<localInstanceId>
SillyTavern-NotificationBar:<localInstanceId>
```

其中 `localInstanceId` 可保存在浏览器 `localStorage`、桌面端配置文件或客户端本地数据库中。

### 6.5 补发日志排查

VCPLog 客户端连接时,服务端会输出设备解析日志:

```text
[WebSocketServer] VCPLog replay device resolved: deviceKey=deviceName:AdminPanel-Vue-Notifications, deviceName=AdminPanel-Vue-Notifications, ip=127.0.0.1, clientId=...
```

稳定窗口结束后,补发系统会输出:

```text
[VcpLogReplay] device=deviceName:AdminPanel-Vue-Notifications ip=127.0.0.1 clientId=... 已检测到3000ms稳定，当前须补发通知0条。
```

或:

```text
[VcpLogReplay] device=deviceName:AdminPanel-Vue-Notifications ip=127.0.0.1 clientId=... 须补发通知3条，已开始补发。
[VcpLogReplay] device=deviceName:AdminPanel-Vue-Notifications ip=127.0.0.1 clientId=... 补发结束，成功补发3条。
```

若看到两个不同前端拥有不同 `deviceKey`,说明前端适配已生效。