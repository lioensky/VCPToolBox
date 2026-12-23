# GuanLan 定时任务提示词模板（生产同款脱敏全集）

本目录提供与作者生产环境**完全一致**（仅脱敏个人企微 ID 与称呼）的 **4 份提示词契约**，完整对应全部 **6 个推荐定时任务**，可直接复制到 `VCPTaskAssistant` 使用。

## 6 个任务 ↔ 4 份模板总览

| 任务名称 | Cron（北京时间） | `taskDelegation` | `wakeupTimeoutMs` | 对应模板文件 | 主要职责 |
| :--- | :--- | :---: | :---: | :--- | :--- |
| 开盘补扫 | `33 9 * * 1-5` | `false` | `900000` | [`intraday_scan_template.md`](./intraday_scan_template.md) | 缩短早盘空窗，复用 R7 盘中契约 |
| 盘中异动扫描 | `*/20 9-15 * * 1-5` | `false` | `900000` | [`intraday_scan_template.md`](./intraday_scan_template.md) | 实盘风险告警、结构化买点提醒、模拟盘执行与采样、成交后复核 |
| 尾盘补扫 | `52 14 * * 1-5` | `false` | `900000` | [`intraday_scan_template.md`](./intraday_scan_template.md) | 尾盘关键价位复核（不代替正式收盘确认） |
| 盘后漏斗预热 | `45 20 * * 1-5` | `true` | 默认 | [`funnel_preheat_template.md`](./funnel_preheat_template.md) | 提前落盘 `kline_daily` / `final_pool` / `left_pool`，不通知不写日记 |
| 盘后日报 | `5 21 * * 1-5` | `true` | 默认 | [`daily_report_template.md`](./daily_report_template.md) | 两包直读 + 逐仓四问 + 模拟盘管理 + 双轨推荐 + 收割结算 + 投递归档 |
| 月度复盘与进化报告 | `0 20 1 * *` | `true` | 默认 | [`monthly_review_template.md`](./monthly_review_template.md) | 六栏月报（账单/推荐/模拟/校准与盲评/纪律/下月提案） |

> 所有任务均推荐启用 `temporaryContact: true`（临时独立会话，避免污染日常主对话上下文）。

## 使用前占位符替换清单

1. **`观澜`**：替换为你自己的 Agent 名称与日记目录名（以及 `DailyNote` 的 `maid` / `folder`、`SmtpMailer` 的 `senderName`、`WeComBridge` 的 `agent`）；
2. **`<你的企微userId>`**：替换为你自己的企业微信 `userId`（仅在会话里看报告时，删去邮件/企微外发步骤即可）；
3. **邮件收件人**：模板沿用 `SmtpMailer` 默认配置不显式传 `to`，请先在你的 `SmtpMailer` 插件里配置好默认收件人。

## 为什么盘后日报采用「`daily_brief` + `daily_pack`」两包直读？

早期串行调用 40–60 次底层行情/选股/账本接口易造成上下文膨胀或撞爆网关超时。新版插件内部完成确定性聚合：
- **`daily_brief`（`view=plain`）**：负责实盘 + 模拟盘的精确估值与内部三角对账；
- **`daily_pack`**：一次只读返回市场环境、市场广度、申万行业轮动摘要、趋势终池与左侧双轨池（含 `event_flags` 排雷标红）、实盘/模拟盘风险卡（含 `needs_deep_review` 自动分诊）以及待办/盲评计数。

两次调用通常仅占 ~10–20 KB，**无需魔改 VCP 公共宿主**，让模型把轮次留给真正需要深查的焦点标的。

## 新用户冷启动兼容性

| 本地环境状态 | `daily_pack` 行为 | 提示词处理方式 |
| :--- | :--- | :--- |
| 全新安装、无实盘/模拟账本 | `holdings.*.status = "empty"`，不报错 | 如实标注“暂无活跃持仓” |
| 尚未运行过 `funnel_daily` | `pools.*.status = "not_built_yet"` 并附操作提示 | 提前跑 `funnel_preheat` 或按需手动起跑 `funnel_daily` |
| 未配置 `TUSHARE_TOKEN` | 在线接口降级或走免费兜底，单段标 `unavailable` | 不编造缺失数据，继续完成其余可用段落 |
| 无本地三年历史 SQLite 库 | 左侧池自动降级绝对估值口径，不影响 `daily_pack` | 正常阅读 `valuation_basis` 说明 |
| 未开启 `GUANLAN_BOOKING_FOLLOWUP_ENABLED` | `pending.booking_followup.status = "disabled"` | 跳过复核待办段 |

## 部署建议

1. 建议先用空账户或隔离数据手动试跑一遍 `funnel_preheat` 和 `daily_report`（关闭外发），确认工具权限和时钟正常；
2. 再逐条开启盘中三班扫与月度复盘；
3. 如不想启用模拟盘，可在盘中/盘后模板中删除 GL-JCL 相关段落，不影响实盘监控与研究。
