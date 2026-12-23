# GuanLan 卖出参考接口约定（#37）

「卖出参考」是只读决策辅助，内部命令仍为 `sell_check`。它不下单、不改线、不登记成交。未查、查失败或参考结论与实际操作不一致，都不应阻拦券商已确认的成交按事实登记；只在账目事实无法核对时标待核，不要求走越闸入口。成交登记常规化属 #38，独立验收。」

适用版本：本机 GuanLan v4.8.0。卖出参考和 #39 后台取证已在本机启用；2026-12-04 16:19 的线上回执确认三仓证据已备，定时评判写回与日报投递仍待实跑。退出计划确认和凭证登记受独立写入开关约束，不因取证启用而自动开放；实盘退出计划尚未接管监控。施工依据见 `decision_audit_plan_v1.md`。

## 调用方式

三条命令均把六位字符串证券代码放在顶层 `symbol`，业务字段放进 `params` JSON 对象。调用方不传搜索工具名、运行路径或凭据。

| 命令 | 参数 | 行为 |
|---|---|---|
| `sell_check` | 可选 `domain`（`real` 或 `paper`，默认 `real`）、`fast`（布尔）、`force_refresh`（布尔）；后两项不可同时为真 | 只读计划及账本。完整检查自动检索或复用未过期的事件线索；快检不执行事件检索或补充研究，但仍可调用行情接口。 |
| `sell_plan_confirm` | `confirm: true`，可选 `domain`；必填 `position_id`、`expected_version`、`thesis`、`invalidation`、`hard_stop`、`confirmation`（`intraday` 或 `close`） | 仅在用户明确确认计划后调用。首次版本预期值为 `0`，修改时传当前版本；插件记录生效时间，只写相应域的退出计划文件，不改持仓风控线。 |
| `sell_evidence_record` | `confirm: true`，以及下表所列对应凭证字段 | 仅转录用户或操作员已核对的凭证，不发交易、不改现金、持仓或流水。 |

计划可附 `structure_review`（结构复核依据）、`structure_price`（高于硬保护线，有价位时按同日正式收盘确认）、`catalyst_review_date`（`YYYY-MM-DD`）。目标价 `target` 和 `target_action` 成对传；动作选 `review`、`reduce`、`exit`、`review_protection`。选 `reduce` 另传 `target_shares`，须为正整数且小于当前持仓。到价只报告约定动作及待核事项；部分减仓流水无法归到该目标时，不声称该档尚未执行。

## 凭证登记

| `kind` | 除 `confirm`、`kind` 外的字段 |
|---|---|
| `sellable` | `position_id`、`evidence_ref`、带时区的 `observed_at`、`sellable_shares`。只用于实盘；时效按观测时间计算，零股与未知不同。 |
| `dividend_lots` | `position_id`、`evidence_ref`、当日 `as_of_sale_date`、`lots`。按已核对的 FIFO 顺序列全部剩余批次，每批含 `remaining_shares`、`acquired_on`、`dividends`；未获息批次显式用空数组。每项股息含 `record_date`、`gross_per_share_cny`、经核实的 `rate_10_from`、`exempt_from` 和 `evidence_ref`。 |
| `hard_trigger` | `domain`、`position_id`、`plan_version`、带时区的 `observed_at`、`observation_kind`（`intraday` 或 `official_close`）、`price`、`evidence_ref`。按观测当时生效的版本校验，不能用新计划回填旧行情。 |

GuanLan 不连接券商；引用编号或本地转录不等于插件独立验真。只录实际能够核对的凭证。没有新鲜可卖凭证仍报未知；没有对齐批次、分红权益及税档转换日期则不估红利税。税估算与券商实扣分开，不将普通分红到账金额直接当作税基。

## 执行限制怎么看

- **停复牌**：完整检查列出数据源返回的当日记录；零成交量不证明停牌，没返回记录也不代表确认可交易。
- **跌停价**：以来源明确的同日数据为准。触及跌停价不代表已经排队，也不代表一定卖不出。
- **T+1**：仅在开市日已确认、且当前实盘沪深 A 股持仓的剩余批次已核对时，估算当日买入受限股数和未受该项限制的股数。这个估算不扣冻结或在途委托，不是券商可卖量。
- **券商可卖量**：单独使用新鲜且已人工核对的券商凭证；有凭证的零股与无凭证的未知不同。以上信息都不代表实际成交。

## 如何读卖出结果

- `strategy_signal` 分开显示计划触发价、确认触发的观测价、时点和口径。`confirmed_trigger_history` 保留当前持仓周期的历史触发，不替新版计划判定。`exit_condition_review` 单列结构、目标和期限复核。
- `execution` 给带时点的参考价、可用盘口和连续竞价复核窗口；窗口表示何时可重新核价，不是券商可卖或成交承诺。盘口量未核实单位时只报供应商原始数量。`recorded_sales` 仅为本地已登记的成交，不推断券商委托已全部完成。
- `review_evidence` 汇集 Q2/Q5 与趋势、近期量价与 ATR、同日大盘与行业对照、两种资金流、结构化事件日历及按记录成本计算的行业集中度。超买单列为开仓位置提示，不是持仓退出依据。数据源未覆盖则读缺项状态，不填零。
- `events` 通过 VCP 现有 YouSearch 主源和 TavilySearch 备源取得公开线索。主备共享总预算，最多切换一次；缓存只存线索，不存报价、可卖量或卖出结论。搜不到不等于没有风险，转载和盘面波动都不能单独证实传闻。事件定性由观澜结合原文和买入假设完成，插件不改线、不发单。
- 完整检查总上限 240 秒，包括最终核价和持仓复核。报价太旧就重新取证或报不可用；换仓或计划变更，不沿用旧结果。提前确认的触发与最新执行参考价分开，热点失败不撤销已确认的触发。

正式登记和正式启用以集中验收回执为准。验收只使用公开标的及临时账本；既有记账入口的兼容回归不在真实账本造单。VCP 官方文件、其他插件及任务不属于本批改动范围。

## 成交后联动（#39）

既有任务唤醒观澜后，使用 `booking_followup_review_list`、`booking_followup_review_read`、`booking_followup_review_submit` 列待办、读证据并写回评判。字段、回执及任务增补步骤见 [盘中与盘后任务增补稿](position_lifecycle_task_drafts_20261204.md)。业务状态 `evidence_ready` 只表示证据准备完成，`recorded` 才表示评判已落档。正式收盘价缺失时，后台仅在同一交易日限频补取，日报不等待补取，也不以其他日期行情顶替。

对已落档建议，`booking_followup_plan_confirm` 只在用户明确确认该份建议后调用。`params` 原样传 `domain`、`event_id`、`position_id`、`work_kind`，另传读回的 `review_digest` 及布尔 `confirm: true`；不重填建议价位。定时任务不得调用该入口。发布回执不等于盘中已采用，监控所用版本另行核对。

`sell_evidence_record` 另支持实盘 `kind: "target_fill"`。仅在用户明确确认某笔已入账卖出的止盈归属后调用：顶层 `symbol`，`params` 传 `kind`、`confirm: true`、`position_id`、`event_id`、`plan_version`、`evidence_ref`。股数由原流水确定；必须能核对成交时点生效的计划版本。相同登记不累加，冲突或缺可信时刻不得自行归档。卖出参考的档位进度与整仓卖出量分列；归属覆盖不全时，剩余股数为未知。凭证登记不改成交、不改计划、不下单，也不是已成交登记的前置条件。