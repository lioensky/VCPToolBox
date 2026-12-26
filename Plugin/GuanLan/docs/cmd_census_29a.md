# 29a 老命令普查报告
**日期**: 2026-10-14 | **普查人**: 观澜 | **方法**: PowerShell正则提取 main.py dispatcher全部分支

## 2026-10-19当前结构核对（优先于下文历史基线）

AST提取main入口共46个显式action命令，较下文45个基线新增`pool_show`；`paper_*`另走前缀分派，公开业务命令为paper_buy、paper_sell、paper_portfolio。该结构计数不等于49项实网验收通过，也不证明未知paper_*命令有效。

- pool_show已通过VCP读取20261019新公式56只终池；funnel_daily也读取同一产物，计数一致。
- 本次未重新普查外部中文名对照表或发布版manifest，不再沿用历史“三方完全一致”作为当前结论。
- 当前逐命令实测、未覆盖及隔离写账边界见`live_acceptance_20261019.md`；181项测试方法数不是命令数。
- 本轮只更新生产目录文档，未同步发布仓、打包副本、TVStxt或任务配置。

## 2026-10-14历史结论（非当前验收声明）
**零死命令。** dispatcher elif链共 **45个action分支**，与plugin-manifest.json声明版本(v4.5.2 "45专业命令")、45命令中文名对照表（2026-09-20口径）三方完全一致。注册区无孤儿分支、无幽灵命令。

## 三方对齐明细
- dispatcher提取（`action == "xxx"`去重）: 45个
- manifest版本自述: 45专业命令 ✅
- 45命令对照表: 45条 ✅

## 全命令清单（45）
account_set, account_show, backtest, batch_quotes, batch_screen, block_trade, capital_flow, daily_report, earnings_forecast, exemption_check, full_analysis, funnel_daily, harvest_judgments, kline_indicators, lhb_detail, market_check, market_temperature, portfolio_summary, position_add, position_close, position_remove, position_show, position_size, position_update, realtime_quote, risk_halt_reset, scan_anomalies, scan_events, sector_ranking, sector_rotation, sentiment_rank, sentiment_scan, settle_results, share_unlock, stock_info, stock_screen, stress_test, trade_history, trade_stats, trade_stats_monthly, update_trailing_stops, valuation_percentile, watchlist_add, watchlist_remove, watchlist_show

## 备注
1. manifest的invocationCommands仅列8条（batch_screen/exemption_check等新命令的调用说明），是注册说明不是全集——45命令中其余37条通过对话+日报任务正常调度，非遗漏。
2. 休眠度分析（哪些命令近期零调用）未做：需ToolCallRecordQuery全量扫描，非本次范围。若瑶序动注册区需要，可按需补跑。
3. 普查起因：瑶序批1将动注册区（paper_trading.py新增命令），本报告为动刀前安全基线——基线45全活，动刀后重跑本普查做diff即知是否有命令被误伤。

## 判例沉淀
首轮PowerShell正则零命中（单引号模式 vs 代码实际双引号）——正则审计前先验目标代码的引号风格，与M16"参数形态先验"同族。