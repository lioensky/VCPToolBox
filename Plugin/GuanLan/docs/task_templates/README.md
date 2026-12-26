# GuanLan 内置投研日程与提示词模板（生产同款脱敏全集）

> **GL-SCHEDULER（2026-12-25）**：本目录现已作为 GuanLan **全内置投研日程中心** 的官方默认模板来源——新用户装好插件后，无需再到 `VCPTaskAssistant` 手动粘贴五六套长提示词，直接在 GuanLan 工作台「📅 全内置投研日程中心」一键开关即可运行。当然，如你仍偏好使用外部调度器，也随时可以直接复制下方模板使用。

## 5 大内置投研日程 ↔ 官方模板总览

| 内置日程 ID | 默认触发时间（北京时间） | 执行方式 | 对应模板文件 | 主要职责 |
| :--- | :--- | :---: | :--- | :--- |
| `patrol_v4`（盘中主角坐镇） | 工作日 `09:35 / 10:30 / 13:30 / 14:45` | 临时会话 | [`protagonist_patrol_v4_template.md`](./protagonist_patrol_v4_template.md) | 开盘定调、早盘主巡、午后接力、尾盘收官与模拟盘执行 |
| `funnel_preheat`（盘后漏斗预热） | 工作日 `20:45` | **纯 Python 0-Token** | [`funnel_preheat_template.md`](./funnel_preheat_template.md) | 内置自动校验交易日并落盘 `kline_daily` / `final_pool` / `left_pool` |
| `daily_report`（盘后四栏日报） | 工作日 `21:05` | 异步委托 | [`daily_report_template.md`](./daily_report_template.md) | 两包直读 + 逐仓四问 + 模拟盘管理 + 双轨推荐 + 结算与投递 |
| `blind_eval`（独立盲评实验） | 工作日 `21:30` | **0盲包0-Token** + 隔离会话 | [`blind_eval_template.md`](./blind_eval_template.md) | Python 预检/封存后在零污染会话走 `judge(I)→reveal_q→reveal(H)` |
| `monthly_review`（月度进化复盘） | 每月 1 日 `20:00`（休市不跳过） | 异步委托 | [`monthly_review_template.md`](./monthly_review_template.md) | 六栏月报（账单/推荐/模拟/校准与盲评/纪律/下月提案） |

> 此外，GuanLan 还内置 **Pulse 盘中动态变频盯盘**（60s/25s）与 **19:30 晚间静默内务**（到期自动结算 + 催化到期核查 + 新结算错题自评），均可在工作台统一开关与调参。  
> 历史模板 [`intraday_scan_template.md`](./intraday_scan_template.md) 仅作旧版 R7 参考归档。

## 使用前占位符替换清单

1. **`观澜`**：内置调度器会自动按工作台配置的目标 `agent_name` 动态替换；手动复制时替换为你自己的 Agent 名称；
2. **`<你的企微userId>`**：在 GuanLan 工作台「企微接收 userId」填写即可（录屏自动脱敏，留空则自动跳过企微推送）；
3. **邮件收件人**：模板沿用 `SmtpMailer` 默认配置不显式传 `to`，请先在你的 `SmtpMailer` 插件里配置好默认收件人。
