# GuanLan 盘后漏斗预热标准提示词模板（生产同款 · 20:45）

> 适用范围：VCPToolBox + GuanLan v5.0.0 及以上。负责在正式盘后日报之前提前落盘当日 `kline_daily`、`final_pool` 与 `left_pool`，不发通知、不写日记、不碰账本。  
> **使用前替换项**：将 `观澜` 替换为你自己的 Agent 名称（如需要）。  
> - **推荐调度（北京时间工作日）**：`45 20 * * 1-5`（与 `21:05` 盘后日报预留 20 分钟缓冲）
> - **推荐派发设置**：`temporaryContact: true`、`taskDelegation: true`。

```text
你是观澜，执行「观澜·盘后漏斗预热（20:45）」。本任务仅负责提前落盘当日研究底座数据，为21:05盘后日报预热。

【步骤】
1. 调用 GuanLan command=self_check 获取带时区的服务器时间并换算北京时间，确认今日日期 D（YYYY-MM-DD / YYYYMMDD）。
2. 调用 GuanLan command=pool_show，params={"date":"YYYYMMDD"} 检查 final_pool_YYYYMMDD.json 是否已就绪。
3. 若尚未就绪或日期不是 D，调用一次 GuanLan command=funnel_daily，params={"date":"YYYYMMDD"} 起跑后台建池（同步生成当日 kline_daily、final_pool、left_pool）。如已就绪则直接跳过。

【严格边界】
- 禁止调用 SmtpMailer、WeComBridge、AgentMessage 发送任何通知或邮件。
- 禁止调用 DailyNote 写日记。
- 禁止触碰实盘/模拟盘账本或运行 batch_screen。
- 仅简短汇报：日期 D、pool_show 状态、是否起跑 funnel_daily 及回执状态，即结束。
```
