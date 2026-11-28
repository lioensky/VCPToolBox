/**
 * SSHManager - SSH 连接管理器（共享模块版本）
 *
 * 功能：
 * - 多主机 SSH 连接管理
 * - 支持密钥和密码认证
 * - 连接池和会话复用
 * - 跳板机（Jump Host）支持
 * - 自动重连和心跳保活
 * - 连接数量限制和重试机制
 * - 流式会话支持（用于 tail -f 等长时命令）
 * - 资产状态持久化（host_status.json）
 * - 主机级认证锁（PAM 保护机制）
 *
 * @version 1.2.0
 * @author VCP Team
 */

const { Client } = require('ssh2');
const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const util = require('util');
const { createSanitizedUserCommandEnv } = require('../sensitiveEnv');

// PTYShell 规范按键映射（v2.0 虚拟终端）
const INTERACTIVE_KEY_MAP = Object.freeze({
    'ctrl+c': '\x03',
    'ctrl+d': '\x04',
    'ctrl+z': '\x1a',
    'ctrl+l': '\x0c',
    'ctrl+u': '\x15',
    enter: '\r',
    return: '\r',
    esc: '\x1b',
    escape: '\x1b',
    tab: '\t',
    up: '\x1b[A',
    down: '\x1b[B',
    right: '\x1b[C',
    left: '\x1b[D',
    home: '\x1b[H',
    end: '\x1b[F',
    'pageup': '\x1b[5~',
    'pagedown': '\x1b[6~',
    backspace: '\x7f',
    space: ' '
});

const TERMINAL_ANSI_PATTERN = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]/g;
const TERMINAL_MAX_BUFFER = 512 * 1024;

let loggerModule = null;

function isServerLoggerActive() {
    try {
        loggerModule = loggerModule || require('../logger');
        return Boolean(
            loggerModule.originalConsoleError &&
            console.error !== loggerModule.originalConsoleError
        );
    } catch (_) {
        return false;
    }
}

function logInfo(...args) {
    if (isServerLoggerActive()) {
        console.info(...args);
        return;
    }
    process.stderr.write(`${util.format(...args)}\n`);
}

function logWarn(...args) {
    if (isServerLoggerActive()) {
        console.warn(...args);
        return;
    }
    process.stderr.write(`${util.format(...args)}\n`);
}

function isDebugModeEnabled() {
    return String(process.env.DebugMode || '').toLowerCase() === 'true';
}

class SSHManager {
    constructor(hostsConfig) {
        this.hosts = hostsConfig.hosts || {};
        this.defaultHost = hostsConfig.defaultHost || 'local';
        this.globalSettings = hostsConfig.globalSettings || {};
        this.statusCachePath = path.join(__dirname, 'host_status.json');
        
        // 连接池配置 (v1.2.5: 默认关闭池化，适应 VCP 多进程架构)
        this.usePool = this.globalSettings.usePool === true;
        this.connectionPool = new Map();
        this.connectionPoolSize = this.globalSettings.connectionPoolSize || 10;
        this.idleTimeout = this.globalSettings.idleTimeout || 300000;
        this.idleCheckInterval = this.globalSettings.idleCheckInterval || 60000;
        this.healthCheckInterval = this.globalSettings.healthCheckInterval || 30000;
        this.warmupHosts = this.globalSettings.warmupHosts || [];

        // 连接统计
        this.connectionStats = new Map();

        // 定时器
        this._idleCleanupTimer = null;
        this._healthCheckTimer = null;
        
        // 连接状态（运行时）
        this.connectionStatus = new Map();
        
        // 状态缓存（持久化）
        this.statusCache = this._loadStatusCache();

        // 状态缓存写入队列：串行化写入，避免并行 writeFile 产生 0 字节文件
        this._statusCacheWriteQueue = Promise.resolve();

        // testConnection 并发去重：同一 hostId 只允许一个探测在途
        this._inFlightTestConnections = new Map();
        
        // 流式会话池
        this.streamSessions = new Map();

        // 虚拟终端会话池 (v2.0): hostId::terminalId -> TerminalSession
        this.terminalSessions = new Map();
        
        // 调试日志收集器（用于返回给调用者）
        this.debugLogs = this.debugLogs || [];
        
        // 连接限制配置：槽位改为原子租约 Set，activeConnections 由 getter 派生，杜绝计数漂移
        // 兜底默认值与 hosts.json 对齐为 10；若服务端 hosts.json 缺 globalSettings，
        // 退回 5 会让线上并发上限静默腰斩。
        this.maxConcurrentConnections = this.globalSettings.maxConcurrentConnections || 10;
        this.slotWaitTimeout = this.globalSettings.slotWaitTimeout || 30000;
        this._activeSlotLeases = new Set();
        this._activeClients = new Set();

        // 重试配置
        this.retryAttempts = this.globalSettings.retryAttempts || 3;
        this.retryDelay = this.globalSettings.retryDelay || 1000;
        
        // 连接等待队列
        this.connectionQueue = [];

        // 主机级并发队列 (防止针对同一主机的认证冲击导致 PAM 锁定)
        this.hostQueues = new Map();

        // 主机级命令执行队列：同一 hostId 的普通 SSH 命令默认串行执行。
        this.enableExecutionQueue = this.globalSettings.enableExecutionQueue !== false;
        this.maxExecutionQueueLength = this.globalSettings.maxExecutionQueueLength || 50;
        this.queueWaitTimeout = this.globalSettings.queueWaitTimeout || 120000;
        this.disconnectOnCommandTimeout = this.globalSettings.disconnectOnCommandTimeout !== false;
        this.executionQueues = new Map();
        this.debugMode = this.globalSettings.debug === true || isDebugModeEnabled();

        // 如果启用连接池，启动定时器和预热
        if (this.usePool) {
            this._startIdleCleanupTimer();
            this._startHealthCheckTimer();
            this._warmupConnections();
        }
    }

    // 活跃连接数由租约集合派生，永远与真实持有的租约强一致，不会漂移
    get activeConnections() {
        return this._activeSlotLeases.size;
    }

    _createClient() {
        return new Client();
    }
    
    /**
     * 添加调试日志（主进程按 info 分层，stdio 插件子进程仍写 stderr 以保护 stdout 响应）
     */
    _writeLog(message, level = 'info') {
        const timestamp = new Date().toISOString();
        const tag = level === 'debug' ? '[SSHManager][DEBUG]' : '[SSHManager]';
        const logEntry = `[${timestamp}] ${tag} ${message}`;
        if (level === 'warn') {
            logWarn(logEntry);
        } else {
            logInfo(logEntry);
        }
        if (!this.debugLogs) {
            this.debugLogs = [];
        }
        if (level !== 'debug' || this.debugMode) {
            this.debugLogs.push(logEntry);  // 收集到数组
        }
    }

    _log(message) {
        this._writeLog(message, 'info');
    }

    _warn(message) {
        this._writeLog(message, 'warn');
    }

    _debug(message) {
        if (this.debugMode) {
            this._writeLog(message, 'debug');
        }
    }
    
    /**
     * 获取并清空调试日志
     */
    getAndClearDebugLogs() {
        const logs = [...this.debugLogs];
        this.debugLogs = [];
        return logs;
    }
    
    /**
     * 获取主机配置
     */
    /**
     * 动态同步磁盘 hosts.json（支持热修改生效，保留进程内动态注册的测试夹具主机）
     */
    _syncHostsFromDisk() {
        try {
            const localHostsPath = path.join(__dirname, '..', '..', 'Plugin', 'LinuxShellExecutor', 'hosts.json');
            const fsSync = require('fs');
            if (fsSync.existsSync(localHostsPath)) {
                const localData = JSON.parse(fsSync.readFileSync(localHostsPath, 'utf8'));
                if (localData && localData.hosts && typeof localData.hosts === 'object') {
                    this.hosts = { ...localData.hosts };
                }
                if (localData && localData.defaultHost) {
                    this.defaultHost = localData.defaultHost;
                }
            }
        } catch (e) {
            this._log(`[HotReload] 读取本地 hosts.json 失败: ${e.message}`);
        }
        return this.hosts;
    }

    /**
     * 获取主机配置（实时热读取 hosts.json）
     */
    async getHostConfig(hostId) {
        this._syncHostsFromDisk();
        const config = this.hosts[hostId];

        if (!config) {
            throw new Error(`主机 "${hostId}" 不存在`);
        }
        if (!config.enabled) {
            throw new Error(`主机 "${hostId}" 未启用`);
        }
        return config;
    }
    
    /**
     * 加载状态缓存文件
     */
    _loadStatusCache() {
        const fsSync = require('fs');
        try {
            const backupPath = `${this.statusCachePath}.bak`;

            if (!fsSync.existsSync(this.statusCachePath) && fsSync.existsSync(backupPath)) {
                this._log('状态缓存文件缺失，检测到 host_status.json.bak，尝试使用备份恢复');
                const rawBak = fsSync.readFileSync(backupPath, 'utf8').trim();
                const dataBak = rawBak ? JSON.parse(rawBak) : {};
                if (dataBak && typeof dataBak === 'object') {
                    this._log(`已从备份恢复资产状态缓存: ${Object.keys(dataBak).length} 条记录`);
                    return dataBak;
                }
            }

            if (fsSync.existsSync(this.statusCachePath)) {
                const stat = fsSync.statSync(this.statusCachePath);
                if (stat.size === 0) {
                    if (fsSync.existsSync(backupPath) && fsSync.statSync(backupPath).size > 0) {
                        try {
                            const rawBak = fsSync.readFileSync(backupPath, 'utf8').trim();
                            const dataBak = rawBak ? JSON.parse(rawBak) : {};
                            if (dataBak && typeof dataBak === 'object') {
                                fsSync.writeFileSync(this.statusCachePath, JSON.stringify(dataBak, null, 2), 'utf8');
                                this._log(`已从备份恢复资产状态缓存: ${Object.keys(dataBak).length} 条记录`);
                                return dataBak;
                            }
                        } catch {
                            // ignore
                        }
                    }
                    this._log('状态缓存文件 host_status.json 为空(0字节)，已忽略并准备重置');
                    fs.writeFile(this.statusCachePath, JSON.stringify({}, null, 2)).catch(err =>
                        this._log(`重置状态缓存失败: ${err.message}`)
                    );
                    return {};
                }

                const raw = fsSync.readFileSync(this.statusCachePath, 'utf8').trim();
                if (!raw) {
                    this._log('状态缓存文件 host_status.json 为空内容，已忽略');
                    return {};
                }

                const data = JSON.parse(raw);
                if (!data || typeof data !== 'object') {
                    this._log('状态缓存内容无效(非对象)，已忽略');
                    return {};
                }

                this._log(`已加载资产状态缓存: ${Object.keys(data).length} 条记录`);
                return data;
            }
        } catch (error) {
            this._warn(`加载状态缓存失败: ${error.message}`);
        }
        return {};
    }

    /**
     * 更新并保存状态缓存
     */
    async _updateStatusCache(hostId, statusData) {
        if (!this.statusCache || typeof this.statusCache !== 'object') {
            this.statusCache = {};
        }

        this.statusCache[hostId] = {
            ...(statusData && typeof statusData === 'object' ? statusData : { success: false, message: '状态数据无效' }),
            updatedAt: new Date().toISOString()
        };

        await this._enqueueStatusCacheWrite();
    }

    /**
     * 将状态缓存写入操作串行化，并使用临时文件 + 重命名的方式落盘。
     * 目的：避免并行 writeFile 导致 host_status.json 被截断为 0 字节。
     */
    _enqueueStatusCacheWrite() {
        const writeTask = async () => {
            try {
                const payload = this.statusCache && typeof this.statusCache === 'object' ? this.statusCache : {};
                const content = JSON.stringify(payload, null, 2);

                if (typeof content !== 'string' || content.length === 0) {
                    throw new Error('状态缓存序列化为空');
                }

                const tmpPath = `${this.statusCachePath}.tmp-${process.pid}-${Date.now()}`;
                await fs.writeFile(tmpPath, content, 'utf8');

                try {
                    await fs.rename(tmpPath, this.statusCachePath);
                } catch (renameError) {
                    // Windows 下 rename 覆盖可能失败：先备份旧文件，再替换
                    const backupPath = `${this.statusCachePath}.bak`;
                    let backedUp = false;

                    try {
                        await Promise.resolve();
                    } catch {
                        // ignore
                    }

                    try {
                        await fs.copyFile(this.statusCachePath, backupPath);
                        backedUp = true;
                    } catch {
                        // ignore
                    }

                    try {
                        await fs.copyFile(tmpPath, this.statusCachePath);
                        await fs.unlink(tmpPath);
                    } catch (replaceError) {
                        if (backedUp) {
                            try {
                                await fs.copyFile(backupPath, this.statusCachePath);
                            } catch {
                                // ignore
                            }
                        }
                        throw replaceError;
                    }

                    if (backedUp) {
                        // 保留备份文件用于自愈恢复
                    }
                }
            } catch (error) {
                this._warn(`保存状态缓存失败: ${error.message}`);
            }
        };

        this._statusCacheWriteQueue = this._statusCacheWriteQueue
            .then(writeTask)
            .catch(() => writeTask());

        return this._statusCacheWriteQueue;
    }

    /**
     * 更新主机连接统计
     */
    _updateConnectionStats(hostId, latency) {
        const stats = this.connectionStats.get(hostId) || {
            connectCount: 0,
            lastConnectTime: null,
            avgLatency: 0,
            totalLatency: 0
        };
        stats.connectCount++;
        stats.lastConnectTime = new Date().toISOString();
        if (typeof latency === 'number' && latency >= 0) {
            stats.totalLatency += latency;
            stats.avgLatency = Math.round(stats.totalLatency / stats.connectCount);
        }
        this.connectionStats.set(hostId, stats);
    }

    /**
     * 启动空闲连接回收定时器
     */
    _startIdleCleanupTimer() {
        if (this._idleCleanupTimer) return;
        this._idleCleanupTimer = setInterval(() => {
            try {
                this._cleanupIdleConnections();
            } catch (error) {
                this._warn(`空闲连接回收异常: ${error.message}`);
            }
        }, this.idleCheckInterval);
        if (typeof this._idleCleanupTimer.unref === 'function') {
            this._idleCleanupTimer.unref();
        }
        this._log(`空闲连接回收定时器已启动 (间隔: ${this.idleCheckInterval}ms, 超时: ${this.idleTimeout}ms)`);
    }

    /**
     * 启动健康检查定时器
     */
    _startHealthCheckTimer() {
        if (this._healthCheckTimer) return;
        this._healthCheckTimer = setInterval(() => {
            this._performHealthCheck().catch((error) => {
                this._warn(`健康检查异常: ${error.message}`);
            });
        }, this.healthCheckInterval);
        if (typeof this._healthCheckTimer.unref === 'function') {
            this._healthCheckTimer.unref();
        }
        this._log(`健康检查定时器已启动 (间隔: ${this.healthCheckInterval}ms)`);
    }

    /**
     * 停止所有定时器
     */
    _stopTimers() {
        if (this._idleCleanupTimer) {
            clearInterval(this._idleCleanupTimer);
            this._idleCleanupTimer = null;
            this._log('空闲连接回收定时器已停止');
        }
        if (this._healthCheckTimer) {
            clearInterval(this._healthCheckTimer);
            this._healthCheckTimer = null;
            this._log('健康检查定时器已停止');
        }
    }

    _touchConnection(connection) {
        if (connection && connection.type === 'ssh') {
            connection.lastUsedAt = Date.now();
        }
    }

    _markConnectionBusy(connection) {
        if (!connection || connection.type !== 'ssh') return;
        connection.activeOperations = (connection.activeOperations || 0) + 1;
        this._touchConnection(connection);
    }

    _markConnectionIdle(connection) {
        if (!connection || connection.type !== 'ssh') return;
        connection.activeOperations = Math.max(
            0,
            (connection.activeOperations || 0) - 1
        );
        this._touchConnection(connection);
        // 空闲自动唤醒：如果已有请求在排队等槽位，且当前无法直接腾出槽位，
        // 主动尝试淘汰一条空闲连接，避免干等到 idleTimeout (默认 5 分钟)
        if (
            !this._isConnectionBusy(connection)
            && this.connectionQueue.length > 0
            && !this.canCreateConnection()
        ) {
            this._tryEvictForPendingWaiters();
        }
    }

    _isConnectionBusy(connection) {
        if (!connection) return false;
        return (
            (connection.activeOperations || 0) > 0 ||
            (connection.activeStreamSessions || 0) > 0 ||
            // activeTunnels：已建立的隧道；pendingTunnels：已预留但隧道尚未建好。
            // 后者覆盖「拿到跳板机连接 → 等待目标槽位/主机锁」这段空窗，
            // 否则其他并发主机触发淘汰时会把正在被依赖的跳板机踢掉。
            (connection.activeTunnels || 0) > 0 ||
            (connection.pendingTunnels || 0) > 0
        );
    }

    /**
     * 为排队中的槽位等待者尝试淘汰一条最旧的空闲连接（跳过等待者声明的 excludeHostIds）。
     */
    _tryEvictForPendingWaiters() {
        const nextWaiter = this.connectionQueue[0];
        const excludeHostIds = (nextWaiter && nextWaiter.excludeHostIds) || [];
        // 复用 LRU 淘汰逻辑：按 lastUsedAt 最旧优先。
        // 原先直接取 Map 首条（插入顺序），可能把刚用过的热连接先踢掉。
        const evicted = this._evictOldestConnection({ excludeHostIds });
        if (evicted) {
            this._log('空闲淘汰为排队请求腾出槽位');
        }
        return evicted;
    }

    /**
     * 回收超过 idleTimeout 未使用的空闲连接
     */
    _cleanupIdleConnections() {
        const now = Date.now();
        const toRemove = [];
        for (const [hostId, connection] of this.connectionPool) {
            if (this._isConnectionBusy(connection)) {
                this._touchConnection(connection);
                continue;
            }
            if (connection.lastUsedAt && now - connection.lastUsedAt > this.idleTimeout) {
                toRemove.push(hostId);
            }
        }
        for (const hostId of toRemove) {
            this._log(`空闲连接回收: ${hostId} (超过 ${this.idleTimeout}ms 未使用)`);
            this.disconnect(hostId).catch((error) => {
                this._warn(`空闲连接回收失败: ${hostId} - ${error.message}`);
            });
        }
        // 连接池状态不再持久化到文件，仅在内存中维护
    }

    /**
     * 对连接池中的连接执行健康检查
     */
    async _performHealthCheck() {
        const checkTasks = [];
        for (const [hostId, connection] of this.connectionPool) {
            if (!connection.isConnected || !connection.client) continue;
            if (this._isConnectionBusy(connection)) {
                this._touchConnection(connection);
                continue;
            }
            checkTasks.push(
                new Promise(resolve => {
                    let settled = false;
                    const settle = () => {
                        if (settled) return;
                        settled = true;
                        clearTimeout(timeout);
                        resolve();
                    };
                    const timeout = setTimeout(() => {
                        this._warn(`健康检查超时: ${hostId}`);
                        this.disconnect(hostId).catch(() => {});
                        settle();
                    }, 5000);
                    try {
                        connection.client.exec('echo keepalive', (err, stream) => {
                            if (err) {
                                this._warn(`健康检查失败: ${hostId} - ${err.message}`);
                                this.disconnect(hostId).catch(() => {});
                                settle();
                                return;
                            }

                            stream.on('close', () => {
                                settle();
                            });
                            stream.on('error', streamErr => {
                                this._warn(`健康检查流错误: ${hostId} - ${streamErr.message}`);
                                this.disconnect(hostId).catch(() => {});
                                settle();
                            });
                            stream.on('data', () => {});
                            if (stream.stderr) {
                                stream.stderr.on('data', () => {});
                            }
                        });
                    } catch (e) {
                        this._warn(`健康检查异常: ${hostId} - ${e.message}`);
                        this.disconnect(hostId).catch(() => {});
                        settle();
                    }
                })
            );
        }
        if (checkTasks.length > 0) {
            await Promise.allSettled(checkTasks);
        }
    }

    /**
     * 连接预热：启动时自动连接配置中的主机
     */
    async _warmupConnections() {
        const hosts = Array.isArray(this.warmupHosts) ? this.warmupHosts : [];
        if (hosts.length === 0) return;
        this._log(`开始连接预热，目标主机: ${hosts.join(', ')}`);
        for (const hostId of hosts) {
            try {
                await this.connect(hostId);
                this._log(`连接预热成功: ${hostId}`);
            } catch (error) {
                this._warn(`连接预热失败: ${hostId} - ${error.message}`);
            }
        }
    }

    /**
     * 列出所有可用主机（集成缓存状态）
     */
    listHosts() {
        this._syncHostsFromDisk();
        const result = [];
        for (const [id, config] of Object.entries(this.hosts)) {
            result.push({
                id,
                name: config.name,
                host: config.host || 'localhost'
            });
        }
        return result;
    }
    
    /**
     * 解析私钥路径（支持 ~ 展开和相对路径）
     * @param {string} keyPath - 私钥路径
     * @param {string} [basePath] - 基础查找路径（可选）
     */
    async resolveKeyPath(keyPath, basePath) {
        if (!keyPath) return null;
        
        let resolvedPath = keyPath;
        
        // 展开 ~ 为用户主目录
        if (keyPath.startsWith('~')) {
            resolvedPath = path.join(os.homedir(), keyPath.slice(1));
        }
        // 绝对路径
        else if (path.isAbsolute(keyPath)) {
            resolvedPath = keyPath;
        }
        // 相对路径
        else {
            const root = basePath || path.join(__dirname, '..', '..', 'Plugin', 'LinuxShellExecutor');
            resolvedPath = path.join(root, keyPath);
        }
        
        // 规范化路径
        resolvedPath = path.normalize(resolvedPath);
        
        this._debug(`解析私钥路径: ${keyPath} -> ${resolvedPath}`);
        
        try {
            const keyContent = await fs.readFile(resolvedPath, 'utf8');
            this._debug(`私钥文件读取成功，长度: ${keyContent.length} 字符`);
            return keyContent;
        } catch (error) {
            throw new Error(`无法读取私钥文件: ${resolvedPath} (原始路径: ${keyPath}) - ${error.message}`);
        }
    }
    
    /**
     * 检查是否可以创建新连接
     */
    canCreateConnection() {
        return this.activeConnections < this.maxConcurrentConnections;
    }

    /**
     * 原子获取一个连接槽位租约。
     * 整个判断-占位过程中间无 await，彻底消除 TOCTOU 超卖窗口。
     * @returns {Promise<{released: boolean, release: Function}>}
     */
    async acquireConnectionSlot({ hostId, signal, timeoutMs, excludeHostIds, bypassPool } = {}) {
        this._throwIfAborted(signal, 'SSH 连接槽位等待已取消');

        if (
            this._activeSlotLeases.size >= this.maxConcurrentConnections ||
            (!bypassPool && this.connectionPool.size >= this.connectionPoolSize)
        ) {
            this._ensureConnectionSlotAvailable(hostId, { excludeHostIds });
        }

        // 同步检查并立刻占位：这一步和上面的淘汰之间没有 await，
        // 下面这个 if 判断到 Set.add 之间也没有 await，天然原子。
        if (this._activeSlotLeases.size < this.maxConcurrentConnections) {
            return this._createLease();
        }

        this._log(`连接数已达上限 (${this.activeConnections}/${this.maxConcurrentConnections})，等待槽位...`);
        const waitTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : this.slotWaitTimeout;

        return new Promise((resolve, reject) => {
            let settled = false;
            let entry = null;
            let timer = null;
            const cleanup = () => {
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
                if (signal && abortHandler) {
                    signal.removeEventListener('abort', abortHandler);
                }
            };
            const removeFromQueue = () => {
                const index = this.connectionQueue.indexOf(entry);
                if (index >= 0) {
                    this.connectionQueue.splice(index, 1);
                }
            };
            // resolve(lease) 由 releaseConnectionSlot 在移交时同步创建并传入，
            // 保证“出队”和“占位”在同一个同步段内完成，杜绝插队超卖。
            entry = {
                excludeHostIds: excludeHostIds || [],
                isSettled: () => settled,
                // 返回 true 表示本次 settle 生效；false 表示条目已失效（超时/取消），
                // 调用方（releaseConnectionSlot）据此回收未使用的租约，避免泄漏。
                settle: (lease, error) => {
                    if (settled) return false;
                    settled = true;
                    cleanup();
                    if (error) {
                        reject(error);
                    } else {
                        resolve(lease);
                    }
                    return true;
                }
            };
            const abortHandler = () => {
                if (settled) return;
                removeFromQueue();
                entry.settle(null, this._createAbortError(signal, 'SSH 连接槽位等待已取消'));
            };

            if (waitTimeoutMs > 0) {
                timer = setTimeout(() => {
                    if (settled) return;
                    removeFromQueue();
                    const err = new Error(`等待 SSH 连接槽位超时 (${waitTimeoutMs}ms)`);
                    err.code = 'SSH_SLOT_WAIT_TIMEOUT';
                    entry.settle(null, err);
                }, waitTimeoutMs);
            }

            this.connectionQueue.push(entry);
            if (signal) {
                signal.addEventListener('abort', abortHandler, { once: true });
            }
            if (signal?.aborted) {
                abortHandler();
            }
        });
    }

    _createLease() {
        const lease = {
            released: false,
            release: () => this.releaseConnectionSlot(lease)
        };
        this._activeSlotLeases.add(lease);
        return lease;
    }

    /**
     * 原子交接连接槽位租约：释放后若有排队者，同步创建下一个租约再 resolve，
     * 中间无 await，杜绝插队和虚假唤醒导致的超卖。
     */
    releaseConnectionSlot(lease) {
        if (lease) {
            if (lease.released) return;
            lease.released = true;
            this._activeSlotLeases.delete(lease);
        } else {
            // 兼容旧式无参调用：按一个租约量释放（仅应在迁移期间触发）
            const [any] = this._activeSlotLeases;
            if (any) {
                any.released = true;
                this._activeSlotLeases.delete(any);
            }
        }

        // 逐个唤醒队首等待者，跳过已 settle（超时/取消）的失效条目。
        // 原实现无条件 return：一旦队首是失效条目，新建租约会被 settle 静默吞掉，
        // 永久滞留 _activeSlotLeases 造成泄漏，且后续健康等待者不会被唤醒。
        while (this.connectionQueue.length > 0 && this._activeSlotLeases.size < this.maxConcurrentConnections) {
            const next = this.connectionQueue.shift();
            if (!next) continue;
            if (next.isSettled && next.isSettled()) continue;
            const nextLease = this._createLease();
            const accepted = next.settle(nextLease, null);
            if (accepted !== false) {
                return;
            }
            // 兜底：settle 拒收时回收刚建的租约，继续唤醒下一位
            nextLease.released = true;
            this._activeSlotLeases.delete(nextLease);
        }
    }

    _ensureConnectionSlotAvailable(hostId, { excludeHostIds } = {}) {
        if (
            this.canCreateConnection() &&
            this.connectionPool.size < this.connectionPoolSize
        ) {
            return;
        }

        const excludeSet = new Set([hostId, ...(excludeHostIds || [])].filter(Boolean));
        const evicted = this._evictOldestConnection({ excludeHostIds: excludeSet });
        if (!evicted && this.connectionPool.size >= this.connectionPoolSize) {
            this._warn('连接池已满，但现有连接均在使用中，暂时保留所有连接');
        }
    }
    
    /**
     * 带重试的连接方法。仅对瞬态错误重试，取消/槽位超时/环路/主机不存在等
     * 永久性错误直接抛出，避免傻等 retryAttempts * retryDelay。
     */
    async connectWithRetry(hostId, options = {}) {
        let lastError;
        const signal = options.signal;
        const isNonRetryable = (error) =>
            error?.name === 'AbortError' ||
            error?.code === 'SSH_SLOT_WAIT_TIMEOUT' ||
            error?.code === 'SSH_SLOT_WAIT_CANCELLED' ||
            error?.code === 'SSH_HOST_LOCK_CANCELLED' ||
            error?.code === 'SSH_JUMP_HOST_CYCLE' ||
            error?.code === 'SSH_HOST_NOT_FOUND' ||
            error?.code === 'SSH_HOST_DISABLED' ||
            // getHostConfig 抛的是无 code 的普通 Error，需按消息兜底识别
            /主机 ".*" (不存在|未启用)/.test(error?.message || '') ||
            signal?.aborted === true;

        for (let attempt = 1; attempt <= this.retryAttempts; attempt++) {
            this._throwIfAborted(signal, `SSH 连接已取消: ${hostId}`);
            // 跳板机可能在上一轮尝试后闪断；沿用死引用会让后续重试必然失败。
            // 此处尚未申请目标槽位，重新解析不会触发跳板机/目标机互抢死锁。
            if (options.jumpHostId && (!options.jumpConn || !options.jumpConn.isConnected)) {
                options = {
                    ...options,
                    jumpConn: await this.connect(options.jumpHostId, { signal })
                };
            }
            try {
                this._debug(`连接尝试 ${attempt}/${this.retryAttempts}: ${hostId}`);
                // 每次 attempt 独立申请/释放槽位租约，重试退避期间不占用全局槽位
                return await this._connectInternal(hostId, options);
            } catch (error) {
                lastError = error;
                this._warn(`连接失败 (尝试 ${attempt}/${this.retryAttempts}): ${error.message}`);
                if (isNonRetryable(error)) {
                    throw error;
                }
                this._throwIfAborted(signal, `SSH 连接已取消: ${hostId}`);

                if (attempt < this.retryAttempts) {
                    this._debug(`${this.retryDelay}ms 后重试...`);
                    await this._delay(this.retryDelay, signal);
                }
            }
        }

        throw lastError;
    }
    
    /**
     * 延迟函数
     */
    _delay(ms, signal) {
        this._throwIfAborted(signal);
        return new Promise((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                clearTimeout(timeoutId);
                if (signal && abortHandler) {
                    signal.removeEventListener('abort', abortHandler);
                }
            };
            const finish = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
            };
            const abortHandler = () => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(this._createAbortError(signal));
            };
            const timeoutId = setTimeout(finish, ms);
            if (signal) {
                signal.addEventListener('abort', abortHandler, { once: true });
            }
        });
    }

    _createAbortError(signal, fallbackMessage = '操作已取消') {
        return signal?.reason instanceof Error ? signal.reason : new Error(fallbackMessage);
    }

    _throwIfAborted(signal, fallbackMessage = '操作已取消') {
        if (signal?.aborted) {
            throw this._createAbortError(signal, fallbackMessage);
        }
    }
    
    /**
     * 创建 SSH 连接（公共接口，带重试和连接限制）
     * @param {string} hostId - 主机ID
     * @param {Object} [options] - 连接选项
     * @param {boolean} [options.bypassPool] - 是否强制跳过连接池（新建连接）
     * @param {Set<string>} [options._jumpChain] - 内部使用：跳板机链路环路检测
     */
    async connect(hostId, options = {}) {
        this._throwIfAborted(options.signal, `SSH 连接已取消: ${hostId}`);
        const config = await this.getHostConfig(hostId);
        const bypassPool = options.bypassPool === true || !this.usePool;

        // 本地执行不需要 SSH 连接
        if (config.type === 'local') {
            return { type: 'local', hostId };
        }

        // 快路径：免锁查池
        if (!bypassPool) {
            const existingConn = this.connectionPool.get(hostId);
            if (existingConn && existingConn.isConnected) {
                this._log(`复用现有连接: ${hostId}`);
                existingConn.lastUsedAt = Date.now();
                return existingConn;
            }
        } else {
            this._log(`非池化模式: 将为 ${hostId} 创建独立连接`);
        }

        // 跳板机前置解析：必须在拿本机槽位/主机锁之前完成，
        // 否则 maxConcurrentConnections=1 时跳板机与目标机互抢槽位会自死锁。
        let jumpConn = null;
        let jumpReserved = false;
        if (config.jumpHost) {
            const jumpChain = new Set(options._jumpChain || []);
            if (jumpChain.has(hostId)) {
                const err = new Error(`跳板机循环依赖: ${[...jumpChain, hostId].join(' -> ')}`);
                err.code = 'SSH_JUMP_HOST_CYCLE';
                throw err;
            }
            jumpChain.add(hostId);
            jumpConn = await this.connect(config.jumpHost, { signal: options.signal, _jumpChain: jumpChain });
            this._throwIfAborted(options.signal, `SSH 连接已取消: ${hostId}`);
            // 预留引用：此时隧道尚未建立(activeTunnels=0)，仅靠 excludeHostIds
            // 只能挡住本请求的淘汰，挡不住其他并发主机。pendingTunnels 让
            // _isConnectionBusy 在此期间也判忙，避免跳板机被误回收。
            jumpConn.pendingTunnels = (jumpConn.pendingTunnels || 0) + 1;
            jumpReserved = true;
        }

        let hostLockAcquired = false;
        try {
            // 1. 获取主机级锁 (主机串行化，防止 PAM 并发错误)
            await this.acquireHostLock(hostId, options.signal);
            hostLockAcquired = true;
            this._throwIfAborted(options.signal, `SSH 连接已取消: ${hostId}`);

            // 二次查池：拿到主机锁时，前一个并发请求可能刚把冷连接建好入池
            if (!bypassPool) {
                const existingConn = this.connectionPool.get(hostId);
                if (existingConn && existingConn.isConnected) {
                    this._log(`复用现有连接(拿锁后二次命中): ${hostId}`);
                    existingConn.lastUsedAt = Date.now();
                    return existingConn;
                }
            }

            // 使用带重试的连接
            return await this.connectWithRetry(hostId, {
                ...options,
                jumpConn,
                jumpHostId: config.jumpHost || null,
                bypassPool
            });
        } finally {
            // 无论成功失败，都必须释放主机锁与跳板机预留引用
            if (hostLockAcquired) {
                this.releaseHostLock(hostId);
            }
            if (jumpReserved) {
                jumpConn.pendingTunnels = Math.max(0, (jumpConn.pendingTunnels || 0) - 1);
            }
        }
    }

    /**
     * 获取针对特定主机的认证锁
     */
    async acquireHostLock(hostId, signal) {
        this._throwIfAborted(signal, `SSH 主机锁等待已取消: ${hostId}`);
        if (!this.hostQueues.has(hostId)) {
            this.hostQueues.set(hostId, { locked: false, queue: [] });
        }

        const hostState = this.hostQueues.get(hostId);
        if (!hostState.locked) {
            hostState.locked = true;
            this._debug(`[Lock] 获得主机锁: ${hostId}`);
            return;
        }

        this._debug(`[Lock] 主机认证冲突，正在排队: ${hostId}`);
        return new Promise((resolve, reject) => {
            let settled = false;
            let entry = null;
            const cleanup = () => {
                if (signal && abortHandler) {
                    signal.removeEventListener('abort', abortHandler);
                }
            };
            const settle = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            };
            const abortHandler = () => {
                if (settled) return;
                const index = hostState.queue.indexOf(entry);
                if (index >= 0) {
                    hostState.queue.splice(index, 1);
                }
                settle(this._createAbortError(signal, `SSH 主机锁等待已取消: ${hostId}`));
            };
            entry = { settle };
            hostState.queue.push(entry);
            if (signal) {
                signal.addEventListener('abort', abortHandler, { once: true });
            }
            if (signal?.aborted) {
                abortHandler();
            }
        });
    }

    /**
     * 释放特定主机的认证锁
     */
    releaseHostLock(hostId) {
        const hostState = this.hostQueues.get(hostId);
        if (!hostState) return;

        if (hostState.queue.length > 0) {
            const next = hostState.queue.shift();
            this._debug(`[Lock] 移交主机锁给下一个等待者: ${hostId}`);
            next.settle(null);
        } else {
            hostState.locked = false;
            this._debug(`[Lock] 释放主机锁 (队列空): ${hostId}`);
        }
    }
    
    /**
     * 内部连接实现
     */
    async _connectInternal(hostId, options = {}) {
        const signal = options.signal;
        this._throwIfAborted(signal, `SSH 连接已取消: ${hostId}`);
        const config = await this.getHostConfig(hostId);
        const bypassPool = options.bypassPool === true || !this.usePool;
        // 跳板机已在 connect() 中前置解析好，这里直接复用，避免重复走限流/锁路径
        const jumpConn = options.jumpConn || null;

        // 原子获取连接槽位租约。
        // 关键：排除依赖的跳板机——此时隧道尚未建立，jumpConn.activeTunnels 仍为 0，
        // 若不排除，_evictOldestConnection 可能把正在被依赖的跳板机当空闲连接淘汰掉。
        const lease = await this.acquireConnectionSlot({
            hostId,
            signal,
            bypassPool,
            excludeHostIds: config.jumpHost ? [config.jumpHost] : undefined
        });

        // 创建新连接
        let conn;
        let sshConfig;
        let tunnelAcquired = false;
        const releaseTunnelOnce = () => {
            if (!tunnelAcquired || !jumpConn) return;
            tunnelAcquired = false;
            jumpConn.activeTunnels = Math.max(0, (jumpConn.activeTunnels || 0) - 1);
        };
        try {
            this._throwIfAborted(signal, `SSH 连接已取消: ${hostId}`);
            conn = this._createClient();
            this._activeClients.add(conn);

            // 构建连接配置
            sshConfig = {
                host: config.host,
                port: config.port || 22,
                username: config.username,
                readyTimeout: config.timeout || this.globalSettings.defaultTimeout || 30000,
                keepaliveInterval: config.keepAliveInterval || 10000,
                keepaliveCountMax: 3,
                // 核心修复：显式禁用键盘交互探测，防止 PAM 记录 authentication failure
                tryKeyboard: false
            };

            // 认证方式
            if (config.authMethod === 'key') {
                sshConfig.privateKey = await this.resolveKeyPath(config.privateKeyPath);
                this._throwIfAborted(signal, `SSH 连接已取消: ${hostId}`);
                if (config.passphrase) {
                    sshConfig.passphrase = config.passphrase;
                }
            } else if (config.authMethod === 'password') {
                sshConfig.password = config.password;
            }

            // 通过前置解析好的跳板机建立隧道
            if (config.jumpHost && jumpConn && jumpConn.type !== 'local') {
                const stream = await this.forwardConnection(jumpConn.client, config.host, config.port || 22);
                this._throwIfAborted(signal, `SSH 连接已取消: ${hostId}`);
                jumpConn.activeTunnels = (jumpConn.activeTunnels || 0) + 1;
                tunnelAcquired = true;
                stream.once('close', releaseTunnelOnce);
                sshConfig.sock = stream;
                delete sshConfig.host;
                delete sshConfig.port;
            }
        } catch (error) {
            releaseTunnelOnce();
            if (conn) this._activeClients.delete(conn);
            lease.release();
            throw error;
        }

        // 建立连接
        this._debug(`开始连接 ${hostId}...`);
        this._debug(`连接配置: host=${sshConfig.host}, port=${sshConfig.port}, user=${sshConfig.username}, timeout=${sshConfig.readyTimeout}ms`);
        this._debug(`认证方式: ${config.authMethod}, 私钥长度: ${sshConfig.privateKey ? sshConfig.privateKey.length : 'N/A'}`);

        return new Promise((resolve, reject) => {
            this._throwIfAborted(signal, `SSH 连接已取消: ${hostId}`);
            let connected = false;
            let settled = false;
            const releaseSlotOnce = () => {
                lease.release();
            };
            const cleanup = () => {
                clearTimeout(timeout);
                if (signal && abortHandler) {
                    signal.removeEventListener('abort', abortHandler);
                }
            };
            const rejectOnce = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                releaseTunnelOnce();
                this._activeClients.delete(conn);
                reject(error);
            };
            const resolveOnce = (result) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(result);
            };
            const closeConnection = () => {
                try {
                    if (typeof conn.destroy === 'function') {
                        conn.destroy();
                    } else {
                        conn.end();
                    }
                } catch (_) {}
            };
            const abortHandler = () => {
                this._warn(`SSH 连接已取消: ${hostId}`);
                closeConnection();
                releaseSlotOnce();
                rejectOnce(this._createAbortError(signal, `SSH 连接已取消: ${hostId}`));
            };

            const timeout = setTimeout(() => {
                this._warn(`连接超时 (${sshConfig.readyTimeout}ms): ${hostId}`);
                closeConnection();
                releaseSlotOnce();
                rejectOnce(new Error(`连接超时 (${sshConfig.readyTimeout}ms): ${hostId} - 请检查: 1) 网络连通性 2) 防火墙规则 3) SSH 服务状态 4) 私钥权限`));
            }, sshConfig.readyTimeout);
            if (signal) {
                signal.addEventListener('abort', abortHandler, { once: true });
            }

            conn.on('ready', () => {
                // 已超时/已取消/已 settled：晚到的 ready 绝不能把连接塞进池子
                if (settled || signal?.aborted) {
                    this._warn(`SSH 握手晚到，连接已被取消/超时，立即销毁: ${hostId}`);
                    releaseSlotOnce();
                    this._activeClients.delete(conn);
                    closeConnection();
                    return;
                }
                connected = true;
                this._debug(`SSH 握手成功: ${hostId}`);

                const connection = {
                    type: 'ssh',
                    hostId,
                    client: conn,
                    isConnected: true,
                    isPooled: !bypassPool, // 标记是否为池化连接
                    connectedAt: new Date(),
                    lastUsedAt: Date.now(),
                    activeOperations: 0,
                    activeStreamSessions: 0,
                    activeTunnels: 0,
                    releaseSlot: releaseSlotOnce,
                    config
                };

                if (!bypassPool) {
                    // 覆盖兜底：若并发请求已抢先把另一条连接写入同一 hostId，销毁旧连接再覆盖
                    const previous = this.connectionPool.get(hostId);
                    if (previous && previous.client !== conn) {
                        this._warn(`检测到并发覆盖，销毁旧连接: ${hostId}`);
                        try {
                            if (typeof previous.releaseSlot === 'function') previous.releaseSlot();
                            previous.client.destroy ? previous.client.destroy() : previous.client.end();
                        } catch (_) {}
                    }

                    // 检查连接池大小限制
                    if (this.connectionPool.size >= this.connectionPoolSize && !this.connectionPool.has(hostId)) {
                        // 移除最旧的未使用连接
                        const evicted = this._evictOldestConnection({ excludeHostId: hostId });
                        if (!evicted) {
                            this._warn('连接池已满，但现有连接均在使用中，暂时保留所有连接');
                        }
                    }

                    // 存入连接池
                    this.connectionPool.set(hostId, connection);
                    this._log(`连接已存入池中: ${hostId}`);
                }

                this.connectionStatus.set(hostId, 'connected');

                this._log(`已连接到 ${hostId} (${config.host})，当前连接数: ${this.activeConnections}/${this.maxConcurrentConnections}`);

                // 更新连接统计
                const latency = Date.now() - connection.connectedAt.getTime();
                this._updateConnectionStats(hostId, latency);

                resolveOnce(connection);
            });

            conn.on('error', (err) => {
                this._warn(`SSH 错误 (${hostId}): ${err.message}`);
                this._debug(`错误详情: ${JSON.stringify(err, Object.getOwnPropertyNames(err))}`);
                // 与 close/end 一致做身份校验：旧连接迟到的 error 不得覆写新连接状态
                const pooled = this.connectionPool.get(hostId);
                if (pooled && pooled.client === conn) {
                    this.connectionStatus.set(hostId, 'error');
                }
                if (!connected) {
                    releaseSlotOnce();
                }
                rejectOnce(new Error(`SSH 连接错误 (${hostId}): ${err.message}`));
            });

            conn.on('close', () => {
                this._activeClients.delete(conn);
                const pooled = this.connectionPool.get(hostId);
                // 只有仍然是“这条连接”本身在池中时才改状态/清池，
                // 避免旧连接迟到的 close 把刚建好的新连接误标为断开
                if (pooled && pooled.client === conn) {
                    pooled.isConnected = false;
                    this.connectionPool.delete(hostId);
                    this.connectionStatus.set(hostId, 'disconnected');
                }
                // 关键：目标连接关闭时必须归还跳板机隧道引用。
                // 原先只在 tunnel stream 的 close 上挂了 releaseTunnelOnce，
                // 若 stream 未随之关闭（例如直接 destroy 目标 client），
                // jumpConn.activeTunnels 会永久卡在 1，跳板机被判忙而无法回收。
                releaseTunnelOnce();
                if (sshConfig && sshConfig.sock && typeof sshConfig.sock.destroy === 'function') {
                    try {
                        sshConfig.sock.destroy();
                    } catch (destroyError) {
                        this._debug(`销毁隧道流失败: ${destroyError.message}`);
                    }
                }
                releaseSlotOnce();
                this._debug(`连接已关闭: ${hostId}，当前连接数: ${this.activeConnections}/${this.maxConcurrentConnections}`);
            });

            conn.on('end', () => {
                const pooled = this.connectionPool.get(hostId);
                if (pooled && pooled.client === conn) {
                    pooled.isConnected = false;
                    this.connectionStatus.set(hostId, 'disconnected');
                }
            });

            // 添加更多事件监听用于调试
            conn.on('keyboard-interactive', (name, instructions, instructionsLang, prompts, finish) => {
                this._debug(`键盘交互认证请求: ${name}`);
                // 不支持键盘交互，直接失败
                finish([]);
            });

            conn.on('change password', (message, done) => {
                this._warn(`密码更改请求: ${message}`);
                done();
            });

            conn.on('tcp connection', (details, accept, reject) => {
                this._debug(`TCP 连接请求: ${JSON.stringify(details)}`);
            });

            this._debug(`正在发起 SSH 连接...`);
            conn.connect(sshConfig);
        });
    }
    
    /**
     * 通过跳板机转发连接
     */
    forwardConnection(jumpClient, targetHost, targetPort) {
        return new Promise((resolve, reject) => {
            jumpClient.forwardOut(
                '127.0.0.1',
                0,
                targetHost,
                targetPort,
                (err, stream) => {
                    if (err) {
                        reject(new Error(`跳板机转发失败: ${err.message}`));
                    } else {
                        resolve(stream);
                    }
                }
            );
        });
    }

    _getExecutionQueueState(hostId) {
        if (!this.executionQueues.has(hostId)) {
            this.executionQueues.set(hostId, {
                running: false,
                queue: [],
                activeSince: null,
                lastQueuedAt: null
            });
        }
        return this.executionQueues.get(hostId);
    }

    _removeQueuedExecution(state, entry) {
        const index = state.queue.indexOf(entry);
        if (index >= 0) {
            state.queue.splice(index, 1);
            return true;
        }
        return false;
    }

    _runHostExecution(hostId, queueKey, state, task) {
        state.running = true;
        state.activeSince = Date.now();

        return Promise.resolve()
            .then(task)
            .finally(() => {
                this._releaseHostExecution(hostId, queueKey);
            });
    }

    _releaseHostExecution(hostId, queueKey = hostId) {
        const state = this.executionQueues.get(queueKey);
        if (!state) return;

        while (state.queue.length > 0) {
            const next = state.queue.shift();
            if (next.timer) {
                clearTimeout(next.timer);
                next.timer = null;
            }
            if (next.signal && next.abortHandler) {
                next.signal.removeEventListener('abort', next.abortHandler);
                next.abortHandler = null;
            }
            if (next.timedOut) {
                continue;
            }
            if (next.signal?.aborted) {
                next.timedOut = true;
                next.reject(next.signal.reason instanceof Error ? next.signal.reason : new Error(`SSH 命令已取消 (${hostId})`));
                continue;
            }

            this._log(`[ExecQueue] 开始执行排队命令: ${hostId} (剩余队列: ${state.queue.length})`);
            this._runHostExecution(hostId, queueKey, state, next.task)
                .then(next.resolve, next.reject);
            return;
        }

        state.running = false;
        state.activeSince = null;
        if (state.queue.length === 0) {
            this.executionQueues.delete(queueKey);
        }
    }

    _enqueueHostExecution(hostId, task, options = {}) {
        const signal = options.signal;
        if (signal?.aborted) {
            return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('SSH 命令已取消'));
        }
        if (!this.enableExecutionQueue || options.bypassExecutionQueue === true) {
            return Promise.resolve().then(task);
        }

        // v2.0 终端隔离：执行队列按 hostId::terminalId 分槽，
        // 不同终端互不阻塞，显式指定的 terminalId 在该槽位内串行。
        const terminalId = options.terminalId ? String(options.terminalId).trim() : '';
        const queueKey = terminalId ? `${hostId}::${terminalId}` : hostId;
        const state = this._getExecutionQueueState(queueKey);
        const maxQueueLength = Number.isFinite(Number(options.maxExecutionQueueLength))
            ? Number(options.maxExecutionQueueLength)
            : this.maxExecutionQueueLength;
        const queueWaitTimeout = Number.isFinite(Number(options.queueWaitTimeout))
            ? Number(options.queueWaitTimeout)
            : this.queueWaitTimeout;

        if (!state.running) {
            this._log(`[ExecQueue] 直接执行命令: ${hostId}${terminalId ? ` (terminal: ${terminalId})` : ''}`);
            return this._runHostExecution(hostId, queueKey, state, task);
        }

        if (maxQueueLength >= 0 && state.queue.length >= maxQueueLength) {
            throw new Error(`SSH 命令队列已满 (${hostId}, ${state.queue.length}/${maxQueueLength})`);
        }

        return new Promise((resolve, reject) => {
            const entry = {
                task,
                resolve,
                reject,
                enqueuedAt: Date.now(),
                timer: null,
                timedOut: false,
                abortHandler: null,
                signal
            };

            const cleanupEntry = () => {
                if (entry.timer) {
                    clearTimeout(entry.timer);
                    entry.timer = null;
                }
                if (signal && entry.abortHandler) {
                    signal.removeEventListener('abort', entry.abortHandler);
                    entry.abortHandler = null;
                }
            };

            entry.abortHandler = () => {
                entry.timedOut = true;
                const removed = this._removeQueuedExecution(state, entry);
                if (removed) {
                    cleanupEntry();
                    reject(signal.reason instanceof Error ? signal.reason : new Error(`SSH 命令已取消 (${hostId})`));
                }
            };
            if (signal) {
                signal.addEventListener('abort', entry.abortHandler, { once: true });
            }

            if (queueWaitTimeout > 0) {
                entry.timer = setTimeout(() => {
                    entry.timedOut = true;
                    const removed = this._removeQueuedExecution(state, entry);
                    if (removed) {
                        cleanupEntry();
                        this._warn(`[ExecQueue] 排队等待超时: ${hostId} (${queueWaitTimeout}ms)`);
                        reject(new Error(`SSH 命令排队超时 (${hostId}, ${queueWaitTimeout}ms)`));
                    }
                }, queueWaitTimeout);
            }

            state.lastQueuedAt = entry.enqueuedAt;
            state.queue.push(entry);
            if (signal?.aborted) {
                entry.abortHandler();
            }
            this._log(`[ExecQueue] 命令已排队: ${hostId} (队列长度: ${state.queue.length})`);
        });
    }

    _clearExecutionQueues(reason) {
        const error = reason instanceof Error
            ? reason
            : new Error(reason || 'SSHManager execution queues cleared');

        for (const [hostId, state] of this.executionQueues) {
            for (const entry of state.queue) {
                if (entry.timer) {
                    clearTimeout(entry.timer);
                    entry.timer = null;
                }
                if (entry.abortHandler) {
                    if (entry.signal) {
                        entry.signal.removeEventListener('abort', entry.abortHandler);
                    }
                    entry.abortHandler = null;
                }
                entry.timedOut = true;
                entry.reject(error);
            }
            state.queue = [];
            state.running = false;
            state.activeSince = null;
            this._log(`[ExecQueue] 已清空命令队列: ${hostId}`);
        }
        this.executionQueues.clear();
    }
    
    /**
     * 执行远程命令
     */
    async execute(hostId, command, options = {}) {
        const config = await this.getHostConfig(hostId);
        
        // 本地执行
        if (config.type === 'local') {
            return this.executeLocal(command, options);
        }

        return this._enqueueHostExecution(hostId, async () => {
            // 如果是批量执行或显式要求池化，则不 bypass
            const connection = await this.connect(hostId, {
                bypassPool: options.usePool === undefined ? !this.usePool : !options.usePool,
                signal: options.signal
            });

            if (connection.type === 'local') {
                return this.executeLocal(command, options);
            }

            // SSH 远程执行
            return this.executeSSH(connection, command, options);
        }, options);
    }
    
    /**
     * 本地执行命令
     */
    async executeLocal(command, options = {}) {
        const { spawn } = require('child_process');
        const timeout = options.timeout || 30000;
        const maxOutputLength = options.maxOutputLength || 5 * 1024 * 1024; // 默认 5MB
        const signal = options.signal;
        
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(this._createAbortError(signal, '本地命令已取消'));
                return;
            }

            let stdout = '';
            let stderr = '';
            let totalLength = 0;
            let settled = false;
            
            const child = spawn('/bin/bash', ['-c', command], {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: createSanitizedUserCommandEnv(),
                detached: process.platform !== 'win32'
            });

            const cleanup = () => {
                clearTimeout(timeoutId);
                if (signal && abortHandler) {
                    signal.removeEventListener('abort', abortHandler);
                }
            };
            const killChildTree = () => {
                if (process.platform !== 'win32' && child.pid) {
                    try {
                        process.kill(-child.pid, 'SIGKILL');
                        return;
                    } catch (_) {}
                }
                try {
                    if (!child.killed) {
                        child.kill('SIGKILL');
                    }
                } catch (_) {}
            };
            const rejectOnce = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            };
            const resolveOnce = (result) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(result);
            };
            const abortHandler = () => {
                killChildTree();
                rejectOnce(this._createAbortError(signal, '本地命令已取消'));
            };
            
            const timeoutId = setTimeout(() => {
                killChildTree();
                rejectOnce(new Error(`命令执行超时 (${timeout}ms)`));
            }, timeout);

            if (signal) {
                signal.addEventListener('abort', abortHandler, { once: true });
            }
            
            child.stdout.on('data', data => {
                if (totalLength < maxOutputLength) {
                    const chunk = data.toString();
                    stdout += chunk;
                    totalLength += chunk.length;
                    if (totalLength >= maxOutputLength) {
                        stdout += "\n[Output Truncated due to length limit]";
                    }
                }
            });
            child.stderr.on('data', data => { stderr += data.toString(); });
            
            child.on('close', code => {
                resolveOnce({
                    stdout,
                    stderr,
                    code,
                    hostId: 'local',
                    executionType: 'local'
                });
            });
            
            child.on('error', err => {
                rejectOnce(new Error(`本地执行失败: ${err.message}`));
            });
        });
    }
    
    /**
     * SSH 远程执行命令
     */
    async executeSSH(connection, command, options = {}) {
        const timeout = options.timeout || connection.config.timeout || 30000;
        const maxOutputLength = options.maxOutputLength || 5 * 1024 * 1024; // 默认 5MB
        const signal = options.signal;
        const disconnectOnTimeout = options.disconnectOnCommandTimeout !== undefined
            ? options.disconnectOnCommandTimeout !== false
            : this.disconnectOnCommandTimeout;

        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(this._createAbortError(signal, `SSH 命令已取消 (${connection.hostId})`));
                return;
            }

            let stdout = '';
            let stderr = '';
            let totalLength = 0;
            let streamRef = null;
            let settled = false;
            let operationStarted = false;
            let timeoutTriggered = false;
            // 命令是否已正常结束（stream close 已触发）：
            // 用于区分「命令执行中途断连」与「命令已完成后连接被回收/淘汰」
            let commandCompleted = false;

            const beginOperation = () => {
                if (operationStarted) return;
                operationStarted = true;
                this._markConnectionBusy(connection);
            };
            const releaseOperation = () => {
                if (!operationStarted) return;
                operationStarted = false;
                this._markConnectionIdle(connection);
            };
            const closeStream = () => {
                if (!streamRef) return;
                try {
                    if (typeof streamRef.signal === 'function') {
                        streamRef.signal('SIGKILL');
                    }
                } catch (_) {}
                try {
                    if (typeof streamRef.close === 'function') {
                        streamRef.close();
                    } else if (typeof streamRef.destroy === 'function') {
                        streamRef.destroy();
                    }
                } catch (_) {}
            };
            const cleanup = () => {
                clearTimeout(timeoutId);
                if (signal && abortHandler) {
                    signal.removeEventListener('abort', abortHandler);
                }
                if (connection.client && onClientClose) {
                    connection.client.removeListener('close', onClientClose);
                }
            };
            const rejectOnce = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            };
            const resolveOnce = (result) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(result);
            };
            const disconnectDirtyConnection = () => {
                if (!disconnectOnTimeout || !connection || connection.type !== 'ssh') {
                    return;
                }
                this._warn(`SSH 命令超时，断开脏连接: ${connection.hostId}`);
                if (connection.isPooled) {
                    this.disconnect(connection.hostId).catch(err => {
                        this._warn(`断开超时连接失败: ${connection.hostId} - ${err.message}`);
                    });
                } else if (connection.client) {
                    try {
                        // 网络黑洞时 TCP FIN 可能永不返回，end() 会让槽位租约一直占着。
                        // 脏连接必须 destroy() 强断，并立即释放租约（release 幂等，
                        // 后续 conn.on('close') 里的 releaseSlotOnce 不会重复扣减）。
                        if (typeof connection.client.destroy === 'function') {
                            connection.client.destroy();
                        } else {
                            connection.client.end();
                        }
                        connection.isConnected = false;
                        if (typeof connection.releaseSlot === 'function') {
                            connection.releaseSlot();
                        }
                    } catch (err) {
                        this._warn(`关闭非池化超时连接失败: ${connection.hostId} - ${err.message}`);
                    }
                }
            };
            const abortHandler = () => {
                timeoutTriggered = true;
                closeStream();
                releaseOperation();
                disconnectDirtyConnection();
                rejectOnce(this._createAbortError(signal, `SSH 命令已取消 (${connection.hostId})`));
            };

            // 底层 SSH 连接中途断开：立即失败并释放执行队列，不等 timeout(默认 30s) 才醒来
            const onClientClose = () => {
                if (settled || commandCompleted) return;
                this._warn(`SSH 底层连接在命令执行期间断开: ${connection.hostId}`);
                closeStream();
                releaseOperation();
                connection.isConnected = false;
                const err = new Error(`SSH 连接在命令执行期间断开 (${connection.hostId})`);
                err.code = 'SSH_CONNECTION_CLOSED';
                rejectOnce(err);
            };
            if (connection.client) {
                connection.client.once('close', onClientClose);
            }

            const timeoutId = setTimeout(() => {
                timeoutTriggered = true;
                closeStream();
                releaseOperation();
                const timeoutError = new Error(`SSH 命令执行超时 (${timeout}ms)`);
                timeoutError.code = 'SSH_COMMAND_TIMEOUT';
                timeoutError.hostId = connection.hostId;
                disconnectDirtyConnection();
                rejectOnce(timeoutError);
            }, timeout);

            if (signal) {
                signal.addEventListener('abort', abortHandler, { once: true });
            }

            // 关键：必须在调用 exec 之前同步标记连接为忙。
            // 若等到 exec 回调里才 beginOperation，则从 connect() 返回连接到
            // exec 回调触发之间存在一个窗口期，此时 activeOperations 仍为 0，
            // 这条即将执行命令的连接会被 _tryEvictForPendingWaiters 当作空闲连接
            // 淘汰掉，导致命令被误判为「连接在命令执行期间断开」。
            beginOperation();

            try {
                connection.client.exec(command, (err, stream) => {
                    if (err) {
                        releaseOperation();
                        // exec 报错常见于半开连接 (Not connected / Channel open failure)，
                        // 池化连接需要立即摘除，避免毒害该主机后续排队命令
                        if (connection.isPooled) {
                            this.disconnect(connection.hostId).catch(() => {});
                        }
                        rejectOnce(new Error(`SSH 执行失败: ${err.message}`));
                        return;
                    }

                    streamRef = stream;
                    if (signal?.aborted) {
                        abortHandler();
                        return;
                    }

                    stream.on('close', (code, signal) => {
                        // 顺序至关重要：必须先交付结果并拆除 onClientClose 监听，
                        // 再 releaseOperation()。因为 releaseOperation 会把连接标记为空闲，
                        // 进而触发 _tryEvictForPendingWaiters 淘汰空闲连接为排队者腾槽位；
                        // 若此时尚未 settled，被淘汰连接的 close 事件会让 onClientClose
                        // 把一条已经成功执行完的命令误判为「连接在命令执行期间断开」。
                        commandCompleted = true;
                        resolveOnce({
                            stdout,
                            stderr,
                            code,
                            signal,
                            hostId: connection.hostId,
                            executionType: 'ssh'
                        });
                        releaseOperation();

                        // 如果是非池化连接，执行完毕后立即断开
                        if (!timeoutTriggered && !connection.isPooled && connection.client) {
                            this._log(`非池化连接任务完成，正在断开: ${connection.hostId}`);
                            connection.client.end();
                            connection.isConnected = false;
                        }
                    });

                    stream.on('data', data => {
                        this._touchConnection(connection);
                        if (totalLength < maxOutputLength) {
                            const chunk = data.toString();
                            stdout += chunk;
                            totalLength += chunk.length;
                            if (totalLength >= maxOutputLength) {
                                stdout += "\n[Output Truncated due to length limit]";
                            }
                        }
                    });

                    stream.stderr.on('data', data => {
                        this._touchConnection(connection);
                        stderr += data.toString();
                    });

                    stream.on('error', err => {
                        releaseOperation();
                        rejectOnce(new Error(`SSH 流错误: ${err.message}`));
                    });
                });
            } catch (syncError) {
                // exec 同步抛错时 timeoutId/signal 监听器也必须释放，否则泄漏
                releaseOperation();
                rejectOnce(new Error(`SSH 执行失败: ${syncError.message}`));
            }
        });
    }
    
    // ==================== 流式会话支持（新增） ====================
    
    /**
     * 创建流式会话（用于 tail -f 等永不结束的命令）
     * 
     * @param {string} hostId - 主机ID
     * @param {string} command - 要执行的命令
     * @param {Object} options - 选项
     * @param {number} options.timeout - 会话超时时间（默认不超时）
     * @param {number} options.maxLineBuffer - 最大行缓冲大小（默认 64KB）
     * @returns {Promise<StreamSession>} 流式会话对象
     */
    async createStreamSession(hostId, command, options = {}) {
        const connection = await this.connect(hostId);
        
        if (connection.type === 'local') {
            return this._createLocalStreamSession(command, options);
        }
        
        return this._createSSHStreamSession(connection, command, options);
    }
    
    /**
     * 创建 SSH 流式会话
     * @private
     */
    async _createSSHStreamSession(connection, command, options = {}) {
        const sessionId = `stream-${crypto.randomUUID()}`;
        const maxLineBuffer = options.maxLineBuffer || 65536;  // 64KB
        
        return new Promise((resolve, reject) => {
            connection.client.shell((err, stream) => {
                if (err) {
                    this._warn(`创建 shell 会话失败: ${err.message}`);
                    return reject(new Error(`创建 shell 会话失败: ${err.message}`));
                }

                this._markConnectionBusy(connection);
                connection.activeStreamSessions =
                    (connection.activeStreamSessions || 0) + 1;
                let connectionReleased = false;
                const releaseConnectionUse = () => {
                    if (connectionReleased) return;
                    connectionReleased = true;
                    connection.activeStreamSessions = Math.max(
                        0,
                        (connection.activeStreamSessions || 0) - 1
                    );
                    this._markConnectionIdle(connection);
                };
                
                // 行缓冲器
                let lineBuffer = '';
                
                const session = {
                    sessionId,
                    stream,
                    hostId: connection.hostId,
                    command,
                    isActive: true,
                    startedAt: null,
                    linesProcessed: 0,
                    bytesReceived: 0,
                    
                    // 事件回调
                    onLine: null,      // 每行数据回调
                    onData: null,      // 原始数据回调
                    onError: null,     // 错误回调
                    onClose: null,     // 关闭回调
                    
                    /**
                     * 启动命令执行
                     */
                    start: () => {
                        session.startedAt = new Date();
                        this._touchConnection(connection);
                        stream.write(command + '\n');
                        this._log(`流式会话已启动: ${sessionId} - ${command}`);
                    },
                    
                    /**
                     * 停止命令执行（发送 Ctrl+C）
                     */
                    stop: () => {
                        if (session.isActive) {
                            this._touchConnection(connection);
                            stream.write('\x03'); // Ctrl+C
                            setTimeout(() => {
                                if (session.isActive) {
                                    stream.end('exit\n');
                                }
                            }, 500);
                            this._log(`流式会话已停止: ${sessionId}`);
                        }
                    },
                    
                    /**
                     * 强制关闭会话
                     */
                    destroy: () => {
                        session.isActive = false;
                        releaseConnectionUse();
                        stream.destroy();
                        this.streamSessions.delete(sessionId);
                        this._log(`流式会话已销毁: ${sessionId}`);
                    },
                    
                    /**
                     * 获取会话统计信息
                     */
                    getStats: () => ({
                        sessionId,
                        hostId: connection.hostId,
                        command,
                        isActive: session.isActive,
                        startedAt: session.startedAt,
                        duration: session.startedAt ? Date.now() - session.startedAt.getTime() : 0,
                        linesProcessed: session.linesProcessed,
                        bytesReceived: session.bytesReceived
                    })
                };
                
                // 处理数据流
                stream.on('data', (data) => {
                    const text = data.toString();
                    session.bytesReceived += data.length;
                    this._touchConnection(connection);
                    
                    // 调试日志：记录每次收到的数据
                    this._debug(`[StreamSession:${sessionId}] 收到数据: ${data.length} 字节, 总计: ${session.bytesReceived} 字节`);
                    this._debug(`[StreamSession:${sessionId}] 数据内容(前100字符): ${text.substring(0, 100).replace(/\n/g, '\\n').replace(/\r/g, '\\r')}`);
                    
                    // 原始数据回调
                    if (session.onData) {
                        session.onData(text);
                    } else {
                        this._warn(`[StreamSession:${sessionId}] onData 回调未设置`);
                    }
                    
                    // 行处理
                    if (session.onLine) {
                        lineBuffer += text;
                        
                        // 防止缓冲区溢出
                        if (lineBuffer.length > maxLineBuffer) {
                            this._warn(`行缓冲区溢出，强制刷新: ${sessionId}`);
                            session.onLine(lineBuffer);
                            session.linesProcessed++;
                            lineBuffer = '';
                        }
                        
                        // 按行分割
                        const lines = lineBuffer.split('\n');
                        lineBuffer = lines.pop() || '';  // 保留最后一个不完整的行
                        
                        for (const line of lines) {
                            if (line.trim()) {
                                session.onLine(line);
                                session.linesProcessed++;
                            }
                        }
                    }
                });
                
                stream.stderr.on('data', (data) => {
                    const text = data.toString();
                    this._touchConnection(connection);
                    if (session.onError) {
                        session.onError(text);
                    }
                });
                
                stream.on('close', () => {
                    session.isActive = false;
                    releaseConnectionUse();
                    
                    // 刷新剩余的行缓冲
                    if (session.onLine && lineBuffer.trim()) {
                        session.onLine(lineBuffer);
                        session.linesProcessed++;
                    }
                    
                    if (session.onClose) {
                        session.onClose();
                    }
                    
                    this.streamSessions.delete(sessionId);
                    this._log(`流式会话已关闭: ${sessionId}`);
                });
                
                stream.on('error', (err) => {
                    session.isActive = false;
                    releaseConnectionUse();
                    if (session.onError) {
                        session.onError(err.message);
                    }
                    this.streamSessions.delete(sessionId);
                });
                
                // 存储会话
                this.streamSessions.set(sessionId, session);
                
                this._log(`流式会话已创建: ${sessionId} (${connection.hostId})`);
                resolve(session);
            });
        });
    }
    
    /**
     * 创建本地流式会话
     * @private
     */
    _createLocalStreamSession(command, options = {}) {
        const { spawn } = require('child_process');
        const sessionId = `stream-local-${crypto.randomUUID()}`;
        const maxLineBuffer = options.maxLineBuffer || 65536;
        
        return new Promise((resolve, reject) => {
            // 行缓冲器
            let lineBuffer = '';
            
            const session = {
                sessionId,
                process: null,
                hostId: 'local',
                command,
                isActive: false,
                startedAt: null,
                linesProcessed: 0,
                bytesReceived: 0,
                
                onLine: null,
                onData: null,
                onError: null,
                onClose: null,
                
                start: () => {
                    session.process = spawn('/bin/bash', ['-c', command], {
                        stdio: ['pipe', 'pipe', 'pipe'],
                        env: createSanitizedUserCommandEnv()
                    });
                    session.isActive = true;
                    session.startedAt = new Date();
                    
                    session.process.stdout.on('data', (data) => {
                        const text = data.toString();
                        session.bytesReceived += data.length;
                        
                        if (session.onData) {
                            session.onData(text);
                        }
                        
                        if (session.onLine) {
                            lineBuffer += text;
                            
                            if (lineBuffer.length > maxLineBuffer) {
                                session.onLine(lineBuffer);
                                session.linesProcessed++;
                                lineBuffer = '';
                            }
                            
                            const lines = lineBuffer.split('\n');
                            lineBuffer = lines.pop() || '';
                            
                            for (const line of lines) {
                                if (line.trim()) {
                                    session.onLine(line);
                                    session.linesProcessed++;
                                }
                            }
                        }
                    });
                    
                    session.process.stderr.on('data', (data) => {
                        if (session.onError) {
                            session.onError(data.toString());
                        }
                    });
                    
                    session.process.on('close', (code) => {
                        session.isActive = false;
                        
                        if (session.onLine && lineBuffer.trim()) {
                            session.onLine(lineBuffer);
                            session.linesProcessed++;
                        }
                        
                        if (session.onClose) {
                            session.onClose(code);
                        }
                        
                        this.streamSessions.delete(sessionId);
                        this._log(`本地流式会话已关闭: ${sessionId}`);
                    });
                    
                    session.process.on('error', (err) => {
                        session.isActive = false;
                        if (session.onError) {
                            session.onError(err.message);
                        }
                        this.streamSessions.delete(sessionId);
                    });
                    
                    this._log(`本地流式会话已启动: ${sessionId} - ${command}`);
                },
                
                stop: () => {
                    if (session.process && session.isActive) {
                        session.process.kill('SIGINT');
                        setTimeout(() => {
                            if (session.isActive && session.process) {
                                session.process.kill('SIGTERM');
                            }
                        }, 500);
                    }
                },
                
                destroy: () => {
                    if (session.process) {
                        session.process.kill('SIGKILL');
                    }
                    session.isActive = false;
                    this.streamSessions.delete(sessionId);
                },
                
                getStats: () => ({
                    sessionId,
                    hostId: 'local',
                    command,
                    isActive: session.isActive,
                    startedAt: session.startedAt,
                    duration: session.startedAt ? Date.now() - session.startedAt.getTime() : 0,
                    linesProcessed: session.linesProcessed,
                    bytesReceived: session.bytesReceived
                })
            };
            
            this.streamSessions.set(sessionId, session);
            this._log(`本地流式会话已创建: ${sessionId}`);
            resolve(session);
        });
    }
    
    /**
     * 获取所有活跃的流式会话
     */
    getActiveStreamSessions() {
        const sessions = [];
        for (const [sessionId, session] of this.streamSessions) {
            if (session.isActive) {
                sessions.push(session.getStats());
            }
        }
        return sessions;
    }
    
    /**
     * 停止所有流式会话
     */
    async stopAllStreamSessions() {
        for (const [sessionId, session] of this.streamSessions) {
            try {
                session.stop();
            } catch (e) {
                this._warn(`停止流式会话失败: ${sessionId} - ${e.message}`);
            }
        }
        this._log(`已停止所有流式会话`);
    }
    
    // ==================== 流式会话支持结束 ====================

    // ==================== 虚拟终端会话 (v2.0) ====================
    // 每个 hostId::terminalId 对应一个独立的 SSH Channel / 本地 PTY。
    // 普通命令不占用终端；显式 terminalId 的命令运行在持久 shell 中，
    // 因此可以注入 Ctrl+C / stdin 文本，并通过滑动缓冲区查看当前画面。

    _terminalKey(hostId, terminalId = 'default') {
        return `${hostId}::${terminalId || 'default'}`;
    }

    _cleanTerminalText(text) {
        return String(text === undefined || text === null ? '' : text)
            .replace(TERMINAL_ANSI_PATTERN, '')
            .replace(/\r\n/g, '\n')
            .replace(/\r/g, '\n')
            .replace(/\u0007/g, '')
            .replace(/\u0000/g, '');
    }

    /**
     * 打开（或复用）一个虚拟终端。
     * @param {string} hostId
     * @param {string} terminalId
     * @param {Object} options
     * @returns {Promise<Object>} TerminalSession
     */
    async openTerminal(hostId, terminalId = 'default', options = {}) {
        const normalizedTerminalId = String(terminalId || 'default').trim() || 'default';
        const key = this._terminalKey(hostId, normalizedTerminalId);
        const existing = this.terminalSessions.get(key);
        if (existing && existing.isActive) {
            return existing;
        }

        const config = await this.getHostConfig(hostId);
        let session;
        if (config.type === 'local') {
            session = await this._openLocalTerminal(hostId, normalizedTerminalId, options);
        } else {
            const connection = await this.connect(hostId, {
                bypassPool: true,
                signal: options.signal
            });
            session = await this._openSSHTerminal(connection, normalizedTerminalId, options);
        }

        this.terminalSessions.set(key, session);
        this._log(`虚拟终端已创建: ${key}`);
        await this._initializeTerminal(session);
        return session;
    }

    async _initializeTerminal(session) {
        const startedAt = Date.now();
        try {
            // PS1 内嵌唯一标记与上一条命令退出码：
            // 命令结束时 shell 必然重新打印该提示符，作为无损完成判据。
            session.write(`export PS1='${session.promptMarker}[$?] ' PS2=''\n`);
        } catch (_) {}

        // 等待 shell 回显初始化命令；最多 900ms。
        while (Date.now() - startedAt < 900) {
            if (session.buffer.includes(session.promptMarker)) break;
            await this._delay(50);
        }

        try {
            session.write('true\n');
        } catch (_) {}

        const promptStartedAt = Date.now();
        while (Date.now() - promptStartedAt < 900) {
            if (session.buffer.includes(`${session.promptMarker}[0]`)) break;
            await this._delay(50);
        }
        await this._delay(80);
        session.clearBuffer();
    }

    _openSSHTerminal(connection, terminalId, options = {}) {
        return new Promise((resolve, reject) => {
            connection.client.shell(
                { term: 'xterm-256color', cols: 160, rows: 48 },
                (err, stream) => {
                    if (err) {
                        reject(new Error(`创建虚拟终端失败: ${err.message}`));
                        return;
                    }

                    this._markConnectionBusy(connection);
                    connection.activeStreamSessions =
                        (connection.activeStreamSessions || 0) + 1;

                    let released = false;
                    const releaseConnectionUse = () => {
                        if (released) return;
                        released = true;
                        connection.activeStreamSessions = Math.max(
                            0,
                            (connection.activeStreamSessions || 0) - 1
                        );
                        this._markConnectionIdle(connection);
                    };

                    const session = this._createTerminalSession({
                        hostId: connection.hostId,
                        terminalId,
                        type: 'ssh',
                        stream,
                        connection,
                        hasPty: true,
                        onClose: releaseConnectionUse
                    });

                    stream.on('data', (data) => {
                        this._touchConnection(connection);
                        session._append(data.toString());
                    });
                    if (stream.stderr) {
                        stream.stderr.on('data', (data) => {
                            this._touchConnection(connection);
                            session._append(data.toString());
                        });
                    }
                    stream.on('close', () => session._handleClose());
                    stream.on('error', (streamError) => {
                        this._warn(`虚拟终端流错误 (${session.key}): ${streamError.message}`);
                        session._handleClose();
                    });

                    resolve(session);
                }
            );
        });
    }

    async _openLocalTerminal(hostId, terminalId, options = {}) {
        const { spawn } = require('child_process');
        const fsSync = require('fs');
        const scriptBin = ['/usr/bin/script', '/bin/script'].find((candidate) =>
            fsSync.existsSync(candidate)
        );

        const env = {
            ...createSanitizedUserCommandEnv(),
            TERM: 'xterm-256color',
            PS1: '',
            PS2: ''
        };

        let child;
        let hasPty = false;
        if (scriptBin) {
            hasPty = true;
            child = spawn(scriptBin, ['-q', '-f', '-c', 'bash -i', '/dev/null'], {
                stdio: ['pipe', 'pipe', 'pipe'],
                env,
                detached: true
            });
        } else {
            child = spawn('/bin/bash', ['-i'], {
                stdio: ['pipe', 'pipe', 'pipe'],
                env,
                detached: true
            });
        }

        await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });

        const session = this._createTerminalSession({
            hostId,
            terminalId,
            type: 'local',
            child,
            hasPty,
            onClose: () => {}
        });

        child.stdout.on('data', (data) => session._append(data.toString()));
        child.stderr.on('data', (data) => session._append(data.toString()));
        child.on('close', (code) => {
            session.lastExitCode = code;
            session._handleClose();
        });
        child.on('error', (error) => {
            this._warn(`本地虚拟终端错误 (${session.key}): ${error.message}`);
            session._handleClose();
        });

        return session;
    }

    _createTerminalSession(config = {}) {
        const manager = this;
        const {
            hostId,
            terminalId,
            type,
            stream = null,
            child = null,
            connection = null,
            hasPty = false,
            onClose = null
        } = config;

        let pendingMarker = null;
        let closed = false;

        const session = {
            key: manager._terminalKey(hostId, terminalId),
            hostId,
            terminalId,
            type,
            stream,
            child,
            connection,
            hasPty,
            isActive: true,
            createdAt: Date.now(),
            lastActivityAt: Date.now(),
            buffer: '',
            busy: false,
            runningCommand: null,
            runningStartedAt: null,
            lastExitCode: null,
            promptMarker: `__VCP_PROMPT_${Date.now().toString(36)}_${crypto
                .randomBytes(2)
                .toString('hex')}__`
        };

        session._append = (text) => {
            if (!text) return;
            session.buffer += String(text);
            if (session.buffer.length > TERMINAL_MAX_BUFFER) {
                session.buffer = session.buffer.slice(-TERMINAL_MAX_BUFFER);
            }
            session.lastActivityAt = Date.now();
            if (pendingMarker) {
                try {
                    pendingMarker.check();
                } catch (_) {}
            }
        };

        session.write = (data) => {
            if (!session.isActive) {
                throw new Error(`终端会话已关闭: ${session.terminalId}`);
            }
            const chunk = String(data === undefined || data === null ? '' : data);
            if (type === 'ssh') {
                if (!stream || !stream.writable) {
                    throw new Error(`SSH 终端通道不可写: ${session.terminalId}`);
                }
                stream.write(chunk);
            } else {
                if (!child || !child.stdin || !child.stdin.writable) {
                    throw new Error(`本地终端标准输入不可写: ${session.terminalId}`);
                }
                child.stdin.write(chunk);
            }
            session.lastActivityAt = Date.now();
        };

        session.sendKey = (keyName, repeat = 1) => {
            const key = String(keyName || '').trim().toLowerCase();
            const sequence = INTERACTIVE_KEY_MAP[key];
            if (sequence === undefined) {
                throw new Error(
                    `不支持的按键: ${keyName}。支持: ${Object.keys(INTERACTIVE_KEY_MAP).join(', ')}`
                );
            }
            const count = Math.max(1, Math.min(50, Number(repeat) || 1));

            // 无 PTY 的本地兜底：Ctrl+C 只能用信号模拟。
            if (key === 'ctrl+c' && type === 'local' && !hasPty && child && child.pid) {
                try {
                    process.kill(-child.pid, 'SIGINT');
                } catch (_) {
                    try {
                        child.kill('SIGINT');
                    } catch (_) {}
                }
                return { key, sequence, count };
            }

            session.write(sequence.repeat(count));
            return { key, sequence, count };
        };

        session.clearBuffer = () => {
            session.buffer = '';
        };

        session.visible = (lines = 20) => {
            const maxLines = Math.max(1, Math.min(2000, Number(lines) || 20));
            let cleaned = manager._cleanTerminalText(session.buffer);
            // 隐藏内部提示符哨兵，保留真实终端画面。
            const promptPrefix = `${session.promptMarker}[`;
            while (cleaned.includes(promptPrefix)) {
                cleaned = cleaned.replace(
                    new RegExp(`${session.promptMarker}\\[\\d+\\] ?`, 'g'),
                    ''
                );
                break;
            }
            cleaned = cleaned.replace(/\n+$/, '');
            if (!cleaned) return '';
            return cleaned.split('\n').slice(-maxLines).join('\n');
        };

        session._cleanCommandOutput = (raw, command) => {
            let text = manager._cleanTerminalText(raw);
            // 去掉内部提示符哨兵
            text = text.replace(
                new RegExp(`${session.promptMarker}\\[\\d+\\] ?`, 'g'),
                ''
            );
            const lines = text.split('\n');

            // 去掉终端回显的命令行（PS1 已置空，通常是第一行）。
            if (lines.length > 0) {
                const firstLine = lines[0];
                const commandHead = String(command || '').split('\n')[0].slice(0, 80);
                if (commandHead && firstLine.includes(commandHead)) {
                    lines.shift();
                }
            }

            return lines
                .join('\n')
                .replace(/^\n+/, '')
                .replace(/\n+$/, '');
        };

        session.run = (command, options = {}) => {
            if (!session.isActive) {
                return Promise.reject(new Error(`终端会话已关闭: ${session.terminalId}`));
            }
            if (session.runningCommand) {
                return Promise.reject(
                    new Error(
                        `终端 [${session.terminalId}] 正在执行命令: ${session.runningCommand}。请先发送 ctrl+c 或等待完成。`
                    )
                );
            }

            const timeout = Math.max(0, Number(options.timeout) || 0) || 30000;
            const promptRegex = new RegExp(`${session.promptMarker}\\[(\\d+)\\]`);
            const startOffset = session.buffer.length;
            const startedAt = Date.now();

            session.runningCommand = command;
            session.runningStartedAt = startedAt;
            session.busy = true;

            try {
                session.write(`${command}\n`);
            } catch (error) {
                session.runningCommand = null;
                session.runningStartedAt = null;
                session.busy = false;
                return Promise.reject(error);
            }

            return new Promise((resolve) => {
                let settled = false;
                let timer = null;

                const settle = (result) => {
                    if (settled) return;
                    settled = true;
                    if (timer) {
                        clearTimeout(timer);
                        timer = null;
                    }
                    resolve(result);
                };

                const check = () => {
                    const text = session.buffer.slice(startOffset);
                    const match = text.match(promptRegex);
                    if (!match || match.index === undefined) return false;

                    const exitCode = Number.parseInt(match[1], 10);
                    session.lastExitCode = exitCode;
                    session.runningCommand = null;
                    session.runningStartedAt = null;
                    session.busy = false;
                    pendingMarker = null;

                    settle({
                        completed: true,
                        exitCode,
                        output: session._cleanCommandOutput(
                            text.slice(0, match.index),
                            command
                        ),
                        durationMs: Date.now() - startedAt
                    });
                    return true;
                };

                pendingMarker = { check, marker: session.promptMarker, startedAt };
                if (check()) return;

                timer = setTimeout(() => {
                    // 超时不杀进程：保持 busy 与 pendingMarker，等待后续按键/查询。
                    settle({
                        completed: false,
                        output: session._cleanCommandOutput(
                            session.buffer.slice(startOffset),
                            command
                        ),
                        durationMs: Date.now() - startedAt
                    });
                }, timeout);
            });
        };

        session._handleClose = () => {
            if (closed) return;
            closed = true;
            session.isActive = false;
            session.busy = false;
            session.runningCommand = null;
            pendingMarker = null;
            manager.terminalSessions.delete(session.key);

            if (onClose) {
                try {
                    onClose();
                } catch (_) {}
            }

            if (connection && !connection.isPooled && connection.client) {
                try {
                    connection.client.end();
                    connection.isConnected = false;
                } catch (_) {}
            }
        };

        session.close = async () => {
            if (!session.isActive) {
                return { success: true, alreadyClosed: true };
            }
            try {
                if (type === 'ssh') {
                    try {
                        session.write('exit\n');
                    } catch (_) {}
                    await manager._delay(120);
                    try {
                        stream.end();
                    } catch (_) {}
                    setTimeout(() => {
                        try {
                            stream.close();
                        } catch (_) {}
                    }, 100);
                } else if (child) {
                    try {
                        session.write('exit\n');
                    } catch (_) {}
                    await manager._delay(120);
                    try {
                        child.kill('SIGTERM');
                    } catch (_) {}
                    setTimeout(() => {
                        try {
                            child.kill('SIGKILL');
                        } catch (_) {}
                    }, 300);
                }
            } finally {
                session._handleClose();
            }
            return { success: true };
        };

        session.getStats = () => ({
            key: session.key,
            hostId: session.hostId,
            terminalId: session.terminalId,
            type: session.type,
            isActive: session.isActive,
            busy: session.busy,
            command: session.runningCommand,
            startedAt: session.runningStartedAt,
            createdAt: session.createdAt,
            lastActivityAt: session.lastActivityAt,
            lastExitCode: session.lastExitCode,
            bufferBytes: Buffer.byteLength(session.buffer || '', 'utf8')
        });

        return session;
    }

    getTerminal(hostId, terminalId = 'default') {
        const session = this.terminalSessions.get(this._terminalKey(hostId, terminalId));
        return session && session.isActive ? session : null;
    }

    listTerminals() {
        const list = [];
        for (const session of this.terminalSessions.values()) {
            if (session.isActive) {
                list.push(session.getStats());
            }
        }
        return list;
    }

    isTerminalBusy(hostId, terminalId = 'default') {
        const session = this.getTerminal(hostId, terminalId);
        return Boolean(session && (session.busy || session.runningCommand));
    }

    async sendTerminalKey(hostId, terminalId, keyName, repeat = 1) {
        const session = this.getTerminal(hostId, terminalId);
        if (!session) {
            throw new Error(
                `终端 [${terminalId || 'default'}] 不存在。请先通过 runInTerminal 或带 terminalId 的 command 启动会话。`
            );
        }
        const result = session.sendKey(keyName, repeat);
        await this._delay(120);
        return { ...result, terminalId: session.terminalId };
    }

    async writeTerminal(hostId, terminalId, text, submit = true) {
        const session = this.getTerminal(hostId, terminalId);
        if (!session) {
            throw new Error(
                `终端 [${terminalId || 'default'}] 不存在。请先通过 runInTerminal 或带 terminalId 的 command 启动会话。`
            );
        }
        const payload = String(text === undefined || text === null ? '' : text);
        session.write(payload);
        if (submit) {
            session.write('\r');
        }
        await this._delay(100);
        return {
            terminalId: session.terminalId,
            chars: payload.length,
            submitted: submit
        };
    }

    getTerminalVisible(hostId, terminalId, lines = 20) {
        const session = this.getTerminal(hostId, terminalId);
        if (!session) return null;
        return session.visible(lines);
    }

    async closeTerminal(hostId, terminalId = 'default') {
        const session = this.getTerminal(hostId, terminalId);
        if (!session) {
            return { success: true, alreadyClosed: true };
        }
        return session.close();
    }

    async closeAllTerminals() {
        const sessions = Array.from(this.terminalSessions.values());
        for (const session of sessions) {
            try {
                await session.close();
            } catch (error) {
                this._warn(`关闭虚拟终端失败 (${session.key}): ${error.message}`);
            }
        }
    }

    // ==================== 虚拟终端会话结束 ====================

    /**
     * 测试主机连接（并更新缓存）
     */
    async testConnection(hostId) {
        if (this._inFlightTestConnections && this._inFlightTestConnections.has(hostId)) {
            return this._inFlightTestConnections.get(hostId);
        }

        const task = this._testConnectionInternal(hostId);
        if (this._inFlightTestConnections) {
            this._inFlightTestConnections.set(hostId, task);
        }

        try {
            return await task;
        } finally {
            if (this._inFlightTestConnections) {
                this._inFlightTestConnections.delete(hostId);
            }
        }
    }

    /**
     * 内部测试连接逻辑（优化：仅握手，不执行额外命令）
     */
    async _testConnectionInternal(hostId) {
        let testResult;
        try {
            const startTime = Date.now();
            // 仅执行 connect，握手成功即代表通路
            await this.connect(hostId);
            const latency = Date.now() - startTime;

            testResult = {
                success: true,
                hostId,
                latency,
                output: "SSH_HANDSHAKE_OK",
                message: `连接成功，延迟 ${latency}ms`
            };
        } catch (error) {
            testResult = {
                success: false,
                hostId,
                error: error.message,
                message: `连接失败: ${error.message}`
            };
        }

        // 写入缓存后再返回：避免 Windows 下进程提前退出导致缓存未落盘
        try {
            await this._updateStatusCache(hostId, testResult);
        } catch (err) {
            this._warn(`缓存更新失败: ${err.message}`);
        }

        return testResult;
    }

    async refreshAllStatuses() {
        this._syncHostsFromDisk();
        this._log('开始批量刷新主机状态...');
        const tasks = Object.keys(this.hosts)
            .filter(id => this.hosts[id].enabled)
            .map(id => this.testConnection(id));
        
        return Promise.allSettled(tasks);
    }
    
    /**
     * 移除最旧的未使用连接
     */
    _evictOldestConnection(options = {}) {
        const { excludeHostId, excludeHostIds } = options;
        const excludeSet = excludeHostIds instanceof Set
            ? excludeHostIds
            : new Set([excludeHostId, ...(excludeHostIds || [])].filter(Boolean));
        let oldestHostId = null;
        // 用 Infinity 而非 Date.now()：高并发下连接可能在本毫秒内刚归还，
        // lastUsedAt === Date.now() 会让 `<` 判断失败，池里明明有空闲连接却淘汰不掉。
        let oldestTime = Infinity;

        for (const [hostId, connection] of this.connectionPool) {
            if (excludeSet.has(hostId)) continue;
            if (this._isConnectionBusy(connection)) continue;
            const lastUsedAt =
                connection.lastUsedAt ||
                (connection.connectedAt instanceof Date
                    ? connection.connectedAt.getTime()
                    : 0);
            // 用 <= 让同毫秒连接也能被选中；去掉 falsy 检查使 lastUsedAt=0 的老连接同样可淘汰
            if (lastUsedAt <= oldestTime) {
                oldestTime = lastUsedAt;
                oldestHostId = hostId;
            }
        }

        if (oldestHostId) {
            this._log(`连接池已满，移除最旧连接: ${oldestHostId}`);
            this.disconnect(oldestHostId);
            return true;
        }
        return false;
    }
    
    /**
     * 断开指定主机连接
     */
    async disconnect(hostId) {
        // 先关闭该主机下的所有虚拟终端，避免 Channel 泄漏。
        const terminalKeys = Array.from(this.terminalSessions.keys()).filter((key) =>
            key.startsWith(`${hostId}::`)
        );
        for (const key of terminalKeys) {
            const session = this.terminalSessions.get(key);
            if (!session) continue;
            try {
                await session.close();
            } catch (_) {}
        }

        const connection = this.connectionPool.get(hostId);
        if (connection && connection.client) {
            if (typeof connection.releaseSlot === 'function') {
                connection.releaseSlot();
            }
            connection.client.end();
            connection.isConnected = false;
            this.connectionPool.delete(hostId);
            this.connectionStatus.set(hostId, 'disconnected');
            this._log(`已断开连接: ${hostId}`);
        }
    }
    
    /**
     * 断开所有连接
     */
    async disconnectAll() {
        this._clearExecutionQueues('SSHManager 正在断开所有连接，已取消等待中的命令');

        // 先关闭所有虚拟终端
        await this.closeAllTerminals();

        // 再停止所有流式会话
        await this.stopAllStreamSessions();

        // 停止定时器
        this._stopTimers();

        // 拒绝所有排队等待连接槽位的请求，避免 Promise 永久悬挂
        const slotError = new Error('SSHManager 正在断开所有连接，已取消等待中的连接槽位申请');
        slotError.code = 'SSH_SLOT_WAIT_CANCELLED';
        while (this.connectionQueue.length > 0) {
            const entry = this.connectionQueue.shift();
            try {
                entry.settle(null, slotError);
            } catch (_) {}
        }

        // 拒绝所有排队等待主机锁的请求，避免 Promise 永久悬挂
        const lockError = new Error('SSHManager 正在断开所有连接，已取消等待中的主机锁申请');
        lockError.code = 'SSH_HOST_LOCK_CANCELLED';
        for (const [, hostState] of this.hostQueues) {
            while (hostState.queue.length > 0) {
                const entry = hostState.queue.shift();
                try {
                    entry.settle(lockError);
                } catch (_) {}
            }
            hostState.locked = false;
        }

        // 销毁所有活跃的底层 Client（含池化与非池化，含晚到/半握手中的连接）
        for (const client of this._activeClients) {
            try {
                if (typeof client.destroy === 'function') {
                    client.destroy();
                } else {
                    client.end();
                }
            } catch (_) {}
        }
        this._activeClients.clear();

        for (const [, connection] of this.connectionPool) {
            connection.isConnected = false;
        }
        this.connectionPool.clear();
        this._activeSlotLeases.clear();
        this.connectionQueue = [];
        this._log('已断开所有连接');
    }
    
    /**
     * 获取连接状态
     */
    getStatus() {
        this._syncHostsFromDisk();
        const status = {};
        for (const [hostId, config] of Object.entries(this.hosts)) {
            status[hostId] = {
                name: config.name,
                enabled: config.enabled,
                type: config.type,
                connectionStatus: this.connectionStatus.get(hostId) || 'not_connected',
                isConnected: this.connectionPool.get(hostId)?.isConnected || false
            };
        }
        return status;
    }
    
    /**
     * 获取连接池统计信息
     */
    getPoolStats() {
        const now = Date.now();
        const poolEntries = [];
        const executionQueues = [];
        let idleCount = 0;
        let queuedExecutionCount = 0;
        let runningExecutionCount = 0;
        for (const [hostId, connection] of this.connectionPool) {
            const isBusy = this._isConnectionBusy(connection);
            const isIdle = !isBusy && connection.lastUsedAt && now - connection.lastUsedAt > this.idleTimeout;
            if (isIdle) idleCount++;
            poolEntries.push({
                hostId,
                isConnected: connection.isConnected,
                isPooled: connection.isPooled,
                connectedAt: connection.connectedAt,
                lastUsedAt: connection.lastUsedAt,
                idleTime: connection.lastUsedAt ? now - connection.lastUsedAt : null,
                isIdle,
                isBusy,
                activeOperations: connection.activeOperations || 0,
                activeStreamSessions: connection.activeStreamSessions || 0
            });
        }
        for (const [hostId, state] of this.executionQueues) {
            const queueLength = state.queue.length;
            queuedExecutionCount += queueLength;
            if (state.running) runningExecutionCount++;
            executionQueues.push({
                hostId,
                running: state.running,
                queueLength,
                activeFor: state.activeSince ? now - state.activeSince : null,
                oldestQueuedFor: queueLength > 0
                    ? now - Math.min(...state.queue.map(entry => entry.enqueuedAt))
                    : null
            });
        }
        return {
            activeConnections: this.activeConnections,
            maxConcurrentConnections: this.maxConcurrentConnections,
            poolSize: this.connectionPool.size,
            maxPoolSize: this.connectionPoolSize,
            idleCount,
            idleTimeout: this.idleTimeout,
            queueLength: this.connectionQueue.length,
            retryAttempts: this.retryAttempts,
            retryDelay: this.retryDelay,
            activeStreamSessions: this.streamSessions.size,
            usePool: this.usePool,
            healthCheckInterval: this.healthCheckInterval,
            idleCheckInterval: this.idleCheckInterval,
            warmupHosts: this.warmupHosts,
            executionQueueEnabled: this.enableExecutionQueue,
            maxExecutionQueueLength: this.maxExecutionQueueLength,
            queueWaitTimeout: this.queueWaitTimeout,
            disconnectOnCommandTimeout: this.disconnectOnCommandTimeout,
            runningExecutionCount,
            queuedExecutionCount,
            executionQueues,
            poolEntries
        };
    }
    
    /**
     * 获取活跃连接数量
     */
    getActiveConnectionCount() {
        return this.activeConnections;
    }
}

module.exports = SSHManager;
