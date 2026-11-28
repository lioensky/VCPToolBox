/**
 * SSHManager 兼容垫片（Deprecated Shim）
 *
 * 历史背景：本文件曾是一份独立的 v1.1.0 精简实现（618 行），
 * 与 modules/SSHManager/SSHManager.js 长期并存，形成双实现屎山：
 *   - 旧版：activeConnections 手工计数、无原子槽位租约、无执行队列、
 *           无虚拟终端、无流式会话、无连接池持久化
 *   - 新版：原子租约 + 跳板机环路检测 + 底层断连自愈 + 完整 disconnectAll
 *
 * 该旧实现存在 (6/5) 超卖、槽位泄漏、跳板机自死锁等并发缺陷，
 * 已于 2026-11-28 完成租约化改造，统一收敛到 modules/SSHManager/SSHManager.js。
 *
 * 保留本文件的原因：以下调用方仍按旧路径 require，删除会导致加载期崩溃：
 *   - Plugin/LinuxLogMonitor/core/MonitorManager.js:35（顶层 require）
 *   - Plugin/LinuxLogMonitor/core/MonitorManager.js:330（降级分支 new SSHManager）
 *   - modules/SSHManager/index.js:147（loadSSHManagerClass 的 fallback 路径）
 *
 * 因此本文件退化为纯转发垫片，不再持有任何实现。
 * 新增代码请直接 require('../../../modules/SSHManager/SSHManager')。
 *
 * @deprecated 使用 modules/SSHManager/SSHManager.js
 */

module.exports = require('../../../modules/SSHManager/SSHManager');
