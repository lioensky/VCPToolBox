# VCPToolBox 退役文档与历史代码标本归档

本目录封存已退出生产运行链路的历史调参手册、早期断更日志与纯算法原型标本。查阅现役说明书请前往 [`docs/DOCUMENTATION_INDEX.md`](../DOCUMENTATION_INDEX.md)。

## 归档清单

- [`tagmemoV10/`](./tagmemoV10/)：TagMemo V10 早期纯 JS 相对拓扑实验原型（由 `tests/kbmDeadCodeCleanup.test.js` 强隔离守卫，确保生产引擎依赖图零引用）。
- [`memo_dtsc.rs`](./memo_dtsc.rs)：早期 DTSC 实验阶段遗留的独立 Rust 算法代码快照（未接入 `rust-vexus-lite` 现役编译树）。
- [`RIVERMEMO_TOPOLOGY_V3.wormhole-v2.5.backup-20261029-000519.md`](./RIVERMEMO_TOPOLOGY_V3.wormhole-v2.5.backup-20261029-000519.md)：虫洞 v2.5 读出阶段草稿备份（已被 [`docs/RIVERMEMO_TOPOLOGY_V3.md`](../RIVERMEMO_TOPOLOGY_V3.md) V6.1 路线态旋转读出正式取代）。
- [`TAGMEMO_TUNING_GUIDE.md`](./TAGMEMO_TUNING_GUIDE.md) / [`SpikeRouting_Params_Guide.md`](./SpikeRouting_Params_Guide.md)：TagMemo V3.7 与早期面板滑块调参旧稿（现役参数契约统一见 [`docs/CONFIGURATION.md`](../CONFIGURATION.md) 与 `AdminPanel-Vue/src/features/rag-tuning/metadata.ts`）。
- [`ChangeLog.md`](./ChangeLog.md)：2025 年 VCP 2.0 早期局部更新记录存档。
