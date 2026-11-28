'use strict';

/**
 * SSHManager 并发槽位租约化 · 鲁棒性测试套件
 *
 * 目标：零外部 VPS 依赖、100% 确定性复现并验证以下不变量
 *   1. 永不超卖：任意时刻 activeConnections <= maxConcurrentConnections
 *   2. 零槽位泄漏：结束后 activeConnections === 0 && connectionPool.size === 0 && connectionQueue.length === 0
 *   3. 无孤儿连接：池化模式下同一 hostId 最多 1 条活跃底层 Client
 *   4. 队列不死锁：超时/断连/抛错后，同主机后续排队命令毫秒级恢复
 *
 * 运行：node --test tests/sshManagerQueueRobustness.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const SSHManager = require('../modules/SSHManager/SSHManager');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 可控 Fake SSH2 Client：
 * 精确模拟慢握手、握手失败、晚到 ready、命令执行、底层断连、跳板机 forwardOut。
 */
class FakeSSHClient extends EventEmitter {
    constructor(behavior = {}) {
        super();
        this.behavior = behavior;
        this.ended = false;
        this.destroyed = false;
        this.connectCalls = 0;
        this.execCalls = [];
        this.forwardCalls = 0;
        this._connectConfig = null;
    }

    connect(cfg) {
        this.connectCalls++;
        this._connectConfig = cfg;
        const {
            handshakeDelayMs = 15,
            failHandshakeError = null,
            neverReady = false,
            lateReadyAfterMs = null,
            onConnect = null
        } = this.behavior;

        if (onConnect) {
            onConnect(this, cfg);
        }

        if (failHandshakeError) {
            setTimeout(() => {
                this.emit('error', new Error(failHandshakeError));
                this.emit('close');
            }, handshakeDelayMs);
            return;
        }

        if (neverReady) {
            if (lateReadyAfterMs !== null) {
                setTimeout(() => {
                    this.emit('ready');
                }, lateReadyAfterMs);
            }
            return;
        }

        setTimeout(() => {
            if (!this.destroyed && !this.ended) {
                this.emit('ready');
            }
        }, handshakeDelayMs);
    }

    exec(command, cb) {
        this.execCalls.push(command);
        const handler = this.behavior.onExec;
        if (handler) {
            return handler(this, command, cb);
        }

        const stream = new EventEmitter();
        stream.stderr = new EventEmitter();
        stream.close = () => {
            stream.emit('close', 0, null);
        };
        stream.destroy = () => {
            stream.emit('close', 1, null);
        };
        stream.signal = () => {};

        const delayMs = this.behavior.execDelayMs ?? 10;
        cb(null, stream);
        setTimeout(() => {
            stream.emit('data', Buffer.from(`ok:${command}`));
            stream.emit('close', 0, null);
        }, delayMs);
    }

    forwardOut(srcIP, srcPort, dstIP, dstPort, cb) {
        this.forwardCalls++;
        const tunnelStream = new EventEmitter();
        tunnelStream.destroy = () => tunnelStream.emit('close');
        setTimeout(() => cb(null, tunnelStream), 5);
    }

    end() {
        if (this.ended || this.destroyed) return;
        this.ended = true;
        setImmediate(() => {
            this.emit('end');
            this.emit('close');
        });
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.ended = true;
        setImmediate(() => {
            this.emit('close');
        });
    }
}

/**
 * 构造隔离的 SSHManager 实例：
 * - 禁掉真实磁盘 hosts.json 热覆盖，防止读到生产主机配置
 * - 禁掉 host_status.json 落盘，防止污染生产状态文件
 */
function createIsolatedManager({ hosts, globalSettings = {}, clientFactory }) {
    const manager = new SSHManager({
        defaultHost: 'local',
        hosts,
        globalSettings: {
            usePool: true,
            idleTimeout: 60_000,
            idleCheckInterval: 60_000,
            healthCheckInterval: 60_000,
            retryAttempts: 3,
            retryDelay: 20,
            slotWaitTimeout: 500,
            ...globalSettings
        }
    });

    // 阻止测试期间读取/写入生产磁盘配置
    manager._syncHostsFromDisk = () => manager.hosts;
    manager._enqueueStatusCacheWrite = async () => {};

    const createdClients = [];
    manager._createClient = () => {
        const client = clientFactory
            ? clientFactory(createdClients.length)
            : new FakeSSHClient();
        createdClients.push(client);
        return client;
    };

    return { manager, createdClients };
}

function makeSSHHost(name, extra = {}) {
    return {
        name,
        type: 'ssh',
        enabled: true,
        host: `10.0.0.${Math.floor(Math.random() * 200) + 10}`,
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'test',
        timeout: 1000,
        ...extra
    };
}

/** 不变量：永不超卖 */
function assertNoOversell(manager, label) {
    assert.ok(
        manager.activeConnections <= manager.maxConcurrentConnections,
        `${label}: 超卖！activeConnections=${manager.activeConnections} > max=${manager.maxConcurrentConnections}`
    );
}

/** 不变量：零槽位泄漏 */
function assertNoLeak(manager, label) {
    assert.equal(manager.activeConnections, 0, `${label}: 槽位泄漏 activeConnections=${manager.activeConnections}`);
    assert.equal(manager.connectionPool.size, 0, `${label}: 连接池未清空 size=${manager.connectionPool.size}`);
    assert.equal(manager.connectionQueue.length, 0, `${label}: 槽位等待队列未清空 length=${manager.connectionQueue.length}`);
}

// ============================================================================
// UT-01: 同主机 10 并发冷连接去重（复现 bero 并发连覆盖泄漏事故）
// ============================================================================
test('UT-01: same-host concurrent cold connects create only 1 connection and leak 0 slots', async () => {
    const { manager, createdClients } = createIsolatedManager({
        hosts: { bero: makeSSHHost('bero') },
        globalSettings: { maxConcurrentConnections: 5, connectionPoolSize: 5 },
        clientFactory: () => new FakeSSHClient({ handshakeDelayMs: 40 })
    });

    try {
        const conns = await Promise.all(
            Array.from({ length: 10 }, () => manager.connect('bero'))
        );

        assert.equal(createdClients.length, 1, '同主机并发冷启动应只创建 1 条底层 SSH 连接');
        for (const conn of conns) {
            assert.strictEqual(conn, conns[0], '所有并发调用应复用同一池连接对象');
        }
        assert.equal(manager.activeConnections, 1);
        assert.equal(manager.connectionPool.size, 1);
        assertNoOversell(manager, 'UT-01');

        await manager.disconnect('bero');
        await sleep(20);
        assert.equal(manager.activeConnections, 0, '断开后槽位必须严格归 0');
        assert.equal(manager.connectionPool.size, 0);
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-02: 跨主机超上限并发严格限流 + 空闲自动淘汰流转（复现 6/5、7/5 超卖）
// ============================================================================
test('UT-02: cross-host fanout never exceeds maxConcurrentConnections and drains cleanly via idle eviction', async () => {
    const hosts = {};
    for (let i = 1; i <= 8; i++) {
        hosts[`h${i}`] = makeSSHHost(`h${i}`);
    }

    let peakActive = 0;
    let managerRef = null;

    const { manager } = createIsolatedManager({
        hosts,
        globalSettings: {
            maxConcurrentConnections: 3,
            connectionPoolSize: 3,
            slotWaitTimeout: 2000
        },
        clientFactory: () => new FakeSSHClient({
            handshakeDelayMs: 25,
            execDelayMs: 25,
            onConnect: () => {
                if (managerRef) {
                    peakActive = Math.max(peakActive, managerRef.activeConnections);
                }
            }
        })
    });
    managerRef = manager;

    try {
        const results = await Promise.all(
            Object.keys(hosts).map((hostId) => manager.execute(hostId, `echo ${hostId}`))
        );

        assert.equal(results.length, 8);
        for (const res of results) {
            assert.equal(res.code, 0);
        }
        assert.ok(
            peakActive <= 3,
            `活跃连接峰值不允许超过上限 3，实际峰值: ${peakActive}`
        );
        assertNoOversell(manager, 'UT-02');

        await manager.disconnectAll();
        await sleep(20);
        assertNoLeak(manager, 'UT-02-after-disconnectAll');
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-03: 槽位全忙时等待超时快速失败且不重复重试
// ============================================================================
test('UT-03: full busy slots reject with SSH_SLOT_WAIT_TIMEOUT without retrying 3 times', async () => {
    const hosts = {
        h1: makeSSHHost('h1'),
        h2: makeSSHHost('h2'),
        h3: makeSSHHost('h3')
    };

    const { manager, createdClients } = createIsolatedManager({
        hosts,
        globalSettings: {
            maxConcurrentConnections: 2,
            connectionPoolSize: 2,
            slotWaitTimeout: 120,
            retryAttempts: 3,
            retryDelay: 50
        },
        clientFactory: () => new FakeSSHClient({
            handshakeDelayMs: 10,
            execDelayMs: 500 // 持续占忙，无法被淘汰
        })
    });

    try {
        const p1 = manager.execute('h1', 'sleep 1');
        const p2 = manager.execute('h2', 'sleep 1');
        await sleep(40); // 确保 h1、h2 已进入忙碌执行态

        const startedAt = Date.now();
        await assert.rejects(
            manager.connect('h3'),
            (err) => err.code === 'SSH_SLOT_WAIT_TIMEOUT'
        );
        const elapsed = Date.now() - startedAt;

        assert.ok(elapsed >= 100 && elapsed < 350, `应在单次 slotWaitTimeout 内快速失败，实际 ${elapsed}ms`);
        assert.equal(manager.connectionQueue.length, 0, '超时后必须从 connectionQueue 清除');
        assert.equal(createdClients.length, 2, 'h3 未拿到槽位不应创建 Client');

        await Promise.all([p1, p2]);
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-04: 跳板机满槽位防自死锁 + 跳板机隧道引用保护 + 环路检测
// ============================================================================
test('UT-04: jumpHost resolves before target slot without self-deadlock and detects cycles', async () => {
    const hosts = {
        h1: makeSSHHost('h1'),
        jump: makeSSHHost('jump'),
        target: makeSSHHost('target', { jumpHost: 'jump' }),
        cycleA: makeSSHHost('cycleA', { jumpHost: 'cycleB' }),
        cycleB: makeSSHHost('cycleB', { jumpHost: 'cycleA' })
    };

    const { manager } = createIsolatedManager({
        hosts,
        globalSettings: {
            maxConcurrentConnections: 2,
            connectionPoolSize: 2,
            slotWaitTimeout: 500
        },
        clientFactory: () => new FakeSSHClient({ handshakeDelayMs: 15 })
    });

    try {
        // 先占 1 条空闲连接 h1 (1/2)
        await manager.connect('h1');
        assert.equal(manager.activeConnections, 1);

        // 连 target (依赖 jump)：应先连 jump (2/2)，再淘汰空闲的 h1，保护 jump，连上 target (2/2)
        const targetConn = await manager.connect('target');
        assert.equal(targetConn.isConnected, true);
        assert.equal(manager.activeConnections, 2);
        assertNoOversell(manager, 'UT-04');

        const jumpConn = manager.connectionPool.get('jump');
        assert.ok(jumpConn, '跳板机连接不得被淘汰');
        assert.equal(manager.connectionPool.has('target'), true);
        assert.equal(manager.connectionPool.has('h1'), false, '空闲非跳板机 h1 应被精准淘汰');
        assert.equal(jumpConn.activeTunnels, 1, '跳板机应记录 1 条承载隧道，避免被误判空闲回收');

        // 环路检测
        await assert.rejects(
            manager.connect('cycleA'),
            (err) => err.code === 'SSH_JUMP_HOST_CYCLE' || /跳板机循环|cycle/i.test(err.message)
        );
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-05: 握手超时 / 握手错误 / 晚到 ready / AbortSignal 取消均零槽位泄漏
// ============================================================================
test('UT-05: handshake timeout, error, late ready, and abort leak zero slots and never pollute pool', async () => {
    const hosts = {
        errHost: makeSSHHost('errHost'),
        timeoutHost: makeSSHHost('timeoutHost', { timeout: 80 }),
        abortHost: makeSSHHost('abortHost', { timeout: 2000 })
    };

    let lateClient = null;
    const { manager } = createIsolatedManager({
        hosts,
        globalSettings: {
            maxConcurrentConnections: 2,
            retryAttempts: 1,
            retryDelay: 10
        },
        clientFactory: (idx) => {
            if (idx === 0) {
                return new FakeSSHClient({ handshakeDelayMs: 15, failHandshakeError: 'ECONNREFUSED' });
            }
            if (idx === 1) {
                lateClient = new FakeSSHClient({ neverReady: true, lateReadyAfterMs: 150 });
                return lateClient;
            }
            return new FakeSSHClient({ neverReady: true });
        }
    });

    try {
        // 1. 握手报错
        await assert.rejects(manager.connect('errHost'), /ECONNREFUSED/);
        assert.equal(manager.activeConnections, 0);

        // 2. 握手超时 + 150ms 后晚到 ready
        await assert.rejects(manager.connect('timeoutHost'), /连接超时/);
        assert.equal(manager.activeConnections, 0);
        await sleep(180);
        assert.equal(manager.activeConnections, 0, '晚到 ready 不得重新占槽或写入池');
        assert.equal(manager.connectionPool.has('timeoutHost'), false);
        assert.equal(lateClient.destroyed, true);

        // 3. AbortSignal 取消
        const ac = new AbortController();
        setTimeout(() => ac.abort(new Error('USER_ABORTED')), 40);
        await assert.rejects(manager.connect('abortHost', { signal: ac.signal }), /USER_ABORTED/);
        await sleep(20);
        assert.equal(manager.activeConnections, 0);
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-06: 旧连接延迟 close 事件不得误杀同主机新连接状态
// ============================================================================
test('UT-06: stale client close event does not corrupt replacement pooled connection', async () => {
    const { manager, createdClients } = createIsolatedManager({
        hosts: { bero: makeSSHHost('bero') },
        globalSettings: { maxConcurrentConnections: 5 },
        clientFactory: () => new FakeSSHClient({ handshakeDelayMs: 10 })
    });

    try {
        await manager.connect('bero');
        const firstClient = createdClients[0];
        // 阻止 firstClient.end() 立刻 emit close，模拟 TCP 半开延迟关闭
        firstClient.end = () => {};

        await manager.disconnect('bero');
        const secondConn = await manager.connect('bero');
        assert.notStrictEqual(secondConn.client, firstClient);
        assert.equal(secondConn.isConnected, true);

        // 此时旧连接延迟触发 close
        firstClient.emit('close');
        await sleep(20);

        assert.strictEqual(manager.connectionPool.get('bero'), secondConn, '新连接必须留在池中');
        assert.equal(secondConn.isConnected, true, '新连接状态不得被旧 close 误标为 false');
        assert.equal(manager.activeConnections, 1);
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-07: 命令执行中途底层 SSH 断连 -> 立刻失败释放队列，后续排队命令自动重连成功
// ============================================================================
test('UT-07: abrupt client close fails in-flight command immediately and queued commands recover', async () => {
    let clientCount = 0;
    const { manager } = createIsolatedManager({
        hosts: { bero: makeSSHHost('bero') },
        globalSettings: {
            maxConcurrentConnections: 5,
            enableExecutionQueue: true
        },
        clientFactory: () => {
            const id = ++clientCount;
            if (id === 1) {
                return new FakeSSHClient({
                    handshakeDelayMs: 10,
                    onExec: (client, cmd, cb) => {
                        const stream = new EventEmitter();
                        stream.stderr = new EventEmitter();
                        stream.close = () => {};
                        stream.destroy = () => {};
                        cb(null, stream);
                        // 模拟 40ms 后底层 TCP 突然断连（stream 自身不发 close）
                        setTimeout(() => client.emit('close'), 40);
                    }
                });
            }
            return new FakeSSHClient({ handshakeDelayMs: 10, execDelayMs: 15 });
        }
    });

    try {
        const startedAt = Date.now();
        const p1 = manager.execute('bero', 'cmd-1', { timeout: 5000 });
        const p2 = manager.execute('bero', 'cmd-2', { timeout: 5000 });
        const p3 = manager.execute('bero', 'cmd-3', { timeout: 5000 });

        await assert.rejects(p1);
        const [r2, r3] = await Promise.all([p2, p3]);
        const elapsed = Date.now() - startedAt;

        assert.equal(r2.stdout, 'ok:cmd-2');
        assert.equal(r3.stdout, 'ok:cmd-3');
        assert.ok(elapsed < 1000, `断连应快速失败并恢复队列，不应傻等 5000ms，实际 ${elapsed}ms`);
        assert.equal(manager.activeConnections, 1);
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-08: disconnectAll 优雅 reject 所有等待者并关闭非池化连接
// ============================================================================
test('UT-08: disconnectAll rejects queued slot waiters and closes non-pooled connections', async () => {
    const hosts = {
        h1: makeSSHHost('h1'),
        h2: makeSSHHost('h2')
    };

    const { manager, createdClients } = createIsolatedManager({
        hosts,
        globalSettings: {
            maxConcurrentConnections: 1,
            slotWaitTimeout: 5000
        },
        clientFactory: () => new FakeSSHClient({ handshakeDelayMs: 10 })
    });

    // 创建一个 bypassPool 非池化连接占满唯一槽位
    const nonPooled = await manager.connect('h1', { bypassPool: true });
    assert.equal(nonPooled.isPooled, false);
    assert.equal(manager.activeConnections, 1);

    // h2 进入 connectionQueue 排队
    const waitingPromise = manager.connect('h2');
    await sleep(30);
    assert.equal(manager.connectionQueue.length, 1);

    await manager.disconnectAll();
    await assert.rejects(waitingPromise, /断开所有连接|取消/);
    assert.equal(createdClients[0].ended || createdClients[0].destroyed, true, '非池化连接也必须被关闭');
    assertNoLeak(manager, 'UT-08');
});

// ============================================================================
// IT-09: LinuxShellExecutor 后台任务探针防重入（单任务同时最多 1 条在途探针）
// ============================================================================
test('IT-09: LinuxShellExecutor task probe loop never overlaps in-flight probes', async () => {
    const plugin = require('../Plugin/LinuxShellExecutor/LinuxShellExecutor');
    const executor = await plugin.__testing.getExecutor();
    const { taskStore } = plugin.__testing;

    const fakeTask = taskStore.createTask({
        hostId: 'local',
        command: 'echo probe-reentry-test',
        mode: 'detached'
    });

    let inFlight = 0;
    let peakInFlight = 0;
    let totalCalls = 0;
    const originalProbe = executor._probeTask.bind(executor);

    executor._probeTask = async () => {
        inFlight++;
        totalCalls++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await sleep(160);
        inFlight--;
        return { ready: false, task: fakeTask, log: '' };
    };

    try {
        executor._scheduleTaskProbeLoop(fakeTask, { intervalMs: 40 });
        await sleep(360);
        executor._stopTaskProbeLoop(fakeTask.runId);

        assert.ok(totalCalls >= 1, '探针循环应至少触发 1 次');
        assert.equal(peakInFlight, 1, `同一任务在途探针数峰值必须严格为 1，实际: ${peakInFlight}`);
    } finally {
        executor._probeTask = originalProbe;
        executor._stopTaskProbeLoop(fakeTask.runId);
        taskStore.removeTask(fakeTask.runId);
    }
});

// ============================================================================
// UT-09: 同毫秒空闲连接仍可被淘汰
// 修复前：oldestTime = Date.now() + lastUsedAt < oldestTime，同毫秒时判定失败，
//         池里明明全是空闲连接却淘汰不掉，请求被迫排队直到 SSH_SLOT_WAIT_TIMEOUT。
// ============================================================================
test('UT-09: idle connection whose lastUsedAt equals now is still evictable', async () => {
    const { manager } = createIsolatedManager({
        hosts: { h1: makeSSHHost('h1') },
        globalSettings: { maxConcurrentConnections: 2, connectionPoolSize: 2 },
        clientFactory: () => new FakeSSHClient({ handshakeDelayMs: 5 })
    });

    try {
        const c1 = await manager.connect('h1');
        const frozenNow = 1700000000000;
        const realNow = Date.now;
        Date.now = () => frozenNow;
        try {
            // 与淘汰判定时刻严格同毫秒
            c1.lastUsedAt = frozenNow;
            const evicted = manager._evictOldestConnection({});
            assert.equal(evicted, true, '同毫秒空闲连接必须仍可被淘汰');
        } finally {
            Date.now = realNow;
        }
        await sleep(30);
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-10: 目标连接断开后跳板机 activeTunnels 必须归零
// 修复前：releaseTunnelOnce 只挂在 tunnel stream 的 close 上，未挂 conn.on('close')，
//         目标 client 被 end/destroy 而 stream 未关时，activeTunnels 永久卡 1，
//         跳板机被 _isConnectionBusy 判忙，既无法空闲回收也无法淘汰。
// ============================================================================
test('UT-10: disconnecting target releases jumpHost activeTunnels back to 0', async () => {
    const { manager } = createIsolatedManager({
        hosts: {
            jump: makeSSHHost('jump'),
            target: makeSSHHost('target', { jumpHost: 'jump' })
        },
        globalSettings: { maxConcurrentConnections: 3, connectionPoolSize: 3 },
        clientFactory: () => new FakeSSHClient({ handshakeDelayMs: 5 })
    });

    try {
        await manager.connect('target');

        const jumpConn = manager.connectionPool.get('jump');
        assert.ok(jumpConn, '跳板机应已入池');
        assert.equal(jumpConn.activeTunnels, 1, '隧道建立后 activeTunnels 应为 1');
        assert.equal(jumpConn.pendingTunnels || 0, 0, '隧道建好后预留引用应已归还');

        await manager.disconnect('target');
        await sleep(40);

        assert.equal(jumpConn.activeTunnels, 0, '目标断开后跳板机隧道引用必须归 0');
        assert.equal(manager._isConnectionBusy(jumpConn), false, '跳板机不应再被判忙');
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// UT-11: 队首为已失效条目时，释放槽位须跳过它并唤醒后续健康等待者，且零租约泄漏
// 修复前：while 循环无条件 return，且 settle 对已 settled 条目静默吞掉新租约，
//         新建租约永久滞留 _activeSlotLeases，后面的健康等待者不被唤醒。
// ============================================================================
test('UT-11: releaseConnectionSlot skips already-settled waiters without leaking leases', async () => {
    const { manager } = createIsolatedManager({
        hosts: { h1: makeSSHHost('h1'), h2: makeSSHHost('h2') },
        globalSettings: { maxConcurrentConnections: 1, connectionPoolSize: 1, slotWaitTimeout: 1000 },
        clientFactory: () => new FakeSSHClient({ handshakeDelayMs: 5 })
    });

    try {
        // 占满唯一槽位
        const lease = await manager.acquireConnectionSlot({ hostId: 'h1' });
        assert.equal(manager.activeConnections, 1);

        // 白盒注入一个已失效的队首条目（模拟超时/取消后残留的僵尸等待者）
        manager.connectionQueue.push({
            excludeHostIds: [],
            isSettled: () => true,
            settle: () => false
        });

        // 再排一个健康等待者
        const livePromise = manager.acquireConnectionSlot({ hostId: 'h2' });
        assert.equal(manager.connectionQueue.length, 2, '队列应为 [失效条目, 健康等待者]');

        // 释放槽位：必须跳过失效条目并唤醒健康等待者
        lease.release();
        const liveLease = await livePromise;
        assert.ok(liveLease, '健康等待者必须被唤醒');
        assert.equal(manager.activeConnections, 1, '不得因失效条目泄漏或超卖');
        assert.equal(manager.connectionQueue.length, 0, '队列应已排空');

        liveLease.release();
        assert.equal(manager.activeConnections, 0);
        assertNoLeak(manager, 'UT-11');
    } finally {
        await manager.disconnectAll();
    }
});

// ============================================================================
// IT-10: stop + re-schedule 不得撬开探针防重入锁
// 修复前：_stopTaskProbeLoop 无条件 delete inFlightTaskProbes，
//         在探针 A 仍在飞时 stop 再 schedule，探针 B 会被放行与 A 并行；
//         随后 A 的 finally 不校验 owner 直接删掉 B 的锁，滚成雪球。
// ============================================================================
test('IT-10: stopping and rescheduling task probe loop does not break re-entrancy lock', async () => {
    const plugin = require('../Plugin/LinuxShellExecutor/LinuxShellExecutor');
    const executor = await plugin.__testing.getExecutor();
    const { taskStore } = plugin.__testing;

    const fakeTask = taskStore.createTask({
        hostId: 'local',
        command: 'echo probe-stop-reschedule-test',
        mode: 'detached'
    });
    // 让探针循环认为任务仍在运行（否则 tick 会自行停止循环）
    const created = taskStore.getTask(fakeTask.runId);
    if (created) created.status = 'running_detached';

    let inFlight = 0;
    let peakInFlight = 0;
    const originalProbe = executor._probeTask.bind(executor);

    executor._probeTask = async () => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await sleep(180);
        inFlight--;
        return { ready: false, task: fakeTask, log: '' };
    };

    try {
        // T0: 挂上循环，等探针 A 起飞
        executor._scheduleTaskProbeLoop(fakeTask, { intervalMs: 30 });
        await sleep(60);
        assert.equal(inFlight, 1, '探针 A 应在途');

        // T1-T2: A 未结束时手动 stop 并立刻以新间隔重挂
        executor._stopTaskProbeLoop(fakeTask.runId);
        executor._scheduleTaskProbeLoop(fakeTask, { intervalMs: 30 });

        // 等待超过一个完整探针周期，确保即使 A 结束也不会雪球并发
        await sleep(320);
        executor._stopTaskProbeLoop(fakeTask.runId);

        assert.equal(peakInFlight, 1, `stop+reschedule 期间在途探针峰值必须保持为 1，实际: ${peakInFlight}`);
    } finally {
        executor._probeTask = originalProbe;
        executor._stopTaskProbeLoop(fakeTask.runId);
        taskStore.removeTask(fakeTask.runId);
    }
});
