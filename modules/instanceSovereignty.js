'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SOVEREIGNTY_MAGIC = 'vcp-main-sovereignty-v1';
const ACTIVE_STATES = new Set(['STARTING', 'BOOTING', 'RUNNING']);
const DRAINING_STATES = new Set(['DRAINING', 'SHUTTING_DOWN', 'EXITING']);

function isPidAlive(pid) {
    const numericPid = Number(pid);
    if (!Number.isInteger(numericPid) || numericPid <= 0) {
        return false;
    }
    try {
        process.kill(numericPid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

function normalizePortNumber(portValue) {
    if (portValue === undefined || portValue === null || portValue === '') {
        return null;
    }
    if (typeof portValue === 'object' && portValue !== null && 'port' in portValue) {
        return normalizePortNumber(portValue.port);
    }
    const trimmed = String(portValue).trim();
    if (!/^\d+$/.test(trimmed)) {
        return null;
    }
    const numeric = Number(trimmed);
    return Number.isInteger(numeric) && numeric >= 1 && numeric <= 65535 ? numeric : null;
}

function readInstanceLedger(ledgerPath) {
    if (!ledgerPath) return null;
    try {
        const raw = fs.readFileSync(ledgerPath, 'utf8');
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

let activeControlServer = null;
let currentSovereigntyState = 'STARTING';
let currentTargetPort = null;

function startLocalControlBeacon(targetPort) {
    if (activeControlServer) {
        const addr = activeControlServer.address();
        return Promise.resolve(typeof addr === 'object' && addr ? addr.port : null);
    }

    currentTargetPort = normalizePortNumber(targetPort);

    return new Promise((resolve) => {
        const srv = net.createServer((socket) => {
            try {
                const payload = JSON.stringify({
                    magic: SOVEREIGNTY_MAGIC,
                    pid: process.pid,
                    port: currentTargetPort,
                    state: currentSovereigntyState
                });
                socket.end(`${payload}\n`);
            } catch {
                socket.destroy();
            }
        });
        srv.on('error', () => {
            resolve(null);
        });
        srv.listen(0, '127.0.0.1', () => {
            srv.unref();
            activeControlServer = srv;
            const addr = srv.address();
            resolve(typeof addr === 'object' && addr ? addr.port : null);
        });
    });
}

function closeLocalControlBeacon() {
    if (!activeControlServer) return;
    try {
        activeControlServer.close();
    } catch {
        // Ignore close errors on exit
    }
    activeControlServer = null;
}

/**
 * 向账本登记的本地回环控制信标发起身份握手，彻底消除 Docker 容器重启 / OS PID 回绕导致的 PID 重用假阳性。
 * 返回值：
 * - { verified: true, state, pid, port }：确认为存活的 vcp-main 本尊；
 * - { verified: false }：信标不可达或身份不匹配（说明账本对应的旧 vcp-main 已死，PID 已被其他进程重用）。
 */
function queryControlBeacon(controlPort, expectedPid, timeoutMs = 300) {
    const validPort = normalizePortNumber(controlPort);
    if (!validPort) {
        return Promise.resolve({ verified: false });
    }

    return new Promise((resolve) => {
        let settled = false;
        let buffer = '';
        const finish = (result) => {
            if (settled) return;
            settled = true;
            try {
                socket.destroy();
            } catch {
                // Ignore
            }
            resolve(result);
        };

        const socket = net.createConnection({ host: '127.0.0.1', port: validPort });
        socket.setTimeout(timeoutMs);
        socket.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            if (buffer.length > 4096) {
                finish({ verified: false });
            }
        });
        socket.on('end', () => {
            try {
                const parsed = JSON.parse(buffer.trim());
                if (
                    parsed?.magic === SOVEREIGNTY_MAGIC &&
                    Number(parsed.pid) === Number(expectedPid)
                ) {
                    finish({
                        verified: true,
                        pid: Number(parsed.pid),
                        port: parsed.port ?? null,
                        state: parsed.state
                    });
                    return;
                }
            } catch {
                // Malformed response from unrelated process
            }
            finish({ verified: false });
        });
        socket.on('timeout', () => finish({ verified: false }));
        socket.on('error', () => finish({ verified: false }));
    });
}

function writeInstanceLedger(ledgerPath, patch) {
    if (patch && typeof patch.state === 'string') {
        currentSovereigntyState = patch.state;
    }
    if (patch && 'port' in patch && patch.port !== undefined) {
        const normalized = normalizePortNumber(patch.port);
        if (normalized !== null) currentTargetPort = normalized;
    }
    if (!ledgerPath) return null;
    const existing = readInstanceLedger(ledgerPath) || {};
    const next = {
        ...existing,
        ...patch,
        updatedAt: Date.now()
    };
    const payload = JSON.stringify(next);
    const dir = path.dirname(ledgerPath);
    const tmpPath = `${ledgerPath}.${process.pid}.tmp`;
    try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(tmpPath, payload, 'utf8');
        try {
            fs.renameSync(tmpPath, ledgerPath);
        } catch {
            fs.writeFileSync(ledgerPath, payload, 'utf8');
        }
    } catch {
        // Non-fatal runtime ledger write failure
    } finally {
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
            // Ignore temp cleanup error
        }
    }
    return next;
}

function releaseInstanceLedgerIfOwned(ledgerPath, { workerPid = null, supervisorPid = null } = {}) {
    if (workerPid !== null && Number(workerPid) === process.pid) {
        closeLocalControlBeacon();
    }
    if (!ledgerPath) return false;
    const current = readInstanceLedger(ledgerPath);
    if (!current) return false;

    if (workerPid !== null) {
        if (Number(current.workerPid) !== Number(workerPid)) {
            return false;
        }
    } else if (supervisorPid !== null) {
        if (Number(current.supervisorPid) !== Number(supervisorPid)) {
            return false;
        }
        if (current.workerPid && isPidAlive(current.workerPid)) {
            return false;
        }
    } else {
        return false;
    }

    try {
        fs.unlinkSync(ledgerPath);
        return true;
    } catch {
        return false;
    }
}

function forceKillProcessTree(targetPid) {
    const numericPid = Number(targetPid);
    if (!Number.isInteger(numericPid) || numericPid <= 0 || !isPidAlive(numericPid)) {
        return;
    }
    if (process.platform === 'win32') {
        try {
            spawnSync('taskkill', ['/PID', String(numericPid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore',
                timeout: 4000
            });
            return;
        } catch {
            // Fallback below
        }
    }
    try {
        process.kill(numericPid, 'SIGKILL');
    } catch {
        // Already exited
    }
}

/**
 * Windows + PM2 零原生模块轻量守护屏障：
 * 隔离 ~450MB 内存与数十个 Rust/C++ 原生 .node 模块卸载耗时（~120-200ms > PM2 100ms processIsDead 轮询）引发的脑裂。
 * hardShutdownTimeoutMs 默认 62000ms，严格包裹 server.js 原生 gracefulShutdown 的 60000ms 总排空预算（并早于 PM2 65000ms kill_timeout）。
 */
function runWindowsPm2SupervisorIfNeeded({
    entryScript,
    ledgerPath,
    hardShutdownTimeoutMs = 62000
}) {
    if (
        process.platform !== 'win32' ||
        process.env.pm_id === undefined ||
        process.env.VCP_PM2_SUPERVISED === '1'
    ) {
        return false;
    }

    const worker = spawn(process.execPath, [entryScript, ...process.argv.slice(2)], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            VCP_PM2_SUPERVISED: '1',
            VCP_SUPERVISOR_PID: String(process.pid)
        },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        windowsHide: true
    });

    writeInstanceLedger(ledgerPath, {
        supervisorPid: process.pid,
        workerPid: worker.pid,
        controlPort: null,
        state: 'SPAWNING'
    });

    let forwardShutdown = false;
    let hardKillTimer = null;

    const clearHardKillTimer = () => {
        if (hardKillTimer) {
            clearTimeout(hardKillTimer);
            hardKillTimer = null;
        }
    };

    const requestWorkerShutdown = () => {
        if (forwardShutdown) return;
        forwardShutdown = true;

        hardKillTimer = setTimeout(() => {
            console.error(`[ServerSupervisor] Worker PID=${worker.pid} did not exit within ${hardShutdownTimeoutMs}ms; force-cleaning process tree.`);
            forceKillProcessTree(worker.pid);
        }, hardShutdownTimeoutMs);
        if (typeof hardKillTimer.unref === 'function') {
            hardKillTimer.unref();
        }

        if (worker.connected) {
            try {
                worker.send('shutdown');
                return;
            } catch {
                // Fallback to signal below
            }
        }
        try {
            worker.kill('SIGTERM');
        } catch {
            // Worker already exited
        }
    };

    worker.on('message', (msg) => {
        if (msg === 'ready' && typeof process.send === 'function') {
            try {
                process.send('ready');
            } catch {
                // PM2 IPC closed
            }
        }
    });

    worker.once('exit', (code) => {
        clearHardKillTimer();
        releaseInstanceLedgerIfOwned(ledgerPath, { supervisorPid: process.pid });
        process.exit(forwardShutdown ? 0 : (code ?? 1));
    });

    worker.once('error', (err) => {
        clearHardKillTimer();
        console.error('[ServerSupervisor] Failed to spawn VCP worker:', err);
        releaseInstanceLedgerIfOwned(ledgerPath, { supervisorPid: process.pid });
        process.exit(1);
    });

    process.on('message', (msg) => {
        if (msg === 'shutdown') requestWorkerShutdown();
    });
    process.on('SIGINT', requestWorkerShutdown);
    process.on('SIGTERM', requestWorkerShutdown);
    return true;
}

function startSupervisorWatchdog({
    supervisorPid = Number(process.env.VCP_SUPERVISOR_PID) || null,
    intervalMs = 2000,
    checkPidAlive = isPidAlive,
    onSupervisorLost
}) {
    if (process.env.VCP_PM2_SUPERVISED !== '1' || typeof onSupervisorLost !== 'function') {
        return null;
    }

    let triggered = false;
    const triggerOnce = (reason) => {
        if (triggered) return;
        triggered = true;
        if (timer) clearInterval(timer);
        onSupervisorLost(reason);
    };

    process.on('disconnect', () => triggerOnce('supervisor_disconnect'));

    let timer = null;
    if (Number.isInteger(supervisorPid) && supervisorPid > 0) {
        timer = setInterval(() => {
            if (!checkPidAlive(supervisorPid)) {
                triggerOnce('supervisor_pid_gone');
            }
        }, intervalMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
    }
    return () => {
        if (timer) clearInterval(timer);
    };
}

/**
 * 即测即放 TCP 端口探针：仅对合法数字端口 (1..65535) 做 1ms 级绑定探测并立即释放；
 * 若未配置端口或使用 Unix Domain Socket 路径，则直接放行交由原生 app.listen 处理。
 */
function probePortAvailableOnce(targetPort) {
    let listenArg = null;
    if (typeof targetPort === 'object' && targetPort !== null && 'port' in targetPort) {
        const num = normalizePortNumber(targetPort.port);
        if (num === null) return Promise.resolve();
        listenArg = { ...targetPort, port: num };
    } else {
        const num = normalizePortNumber(targetPort);
        if (num === null) return Promise.resolve();
        listenArg = num;
    }

    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.unref();
        probe.once('error', (err) => {
            reject(err);
        });
        probe.listen(listenArg, () => {
            probe.close(() => resolve());
        });
    });
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verifyLedgerOwner(ledger, checkPidAlive, verifyBeacon) {
    const ownerPid = Number(ledger?.workerPid);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid) {
        return { alive: false, state: null, ownerPid: null };
    }
    if (!checkPidAlive(ownerPid)) {
        return { alive: false, state: null, ownerPid };
    }
    // When a controlPort is recorded, verify cryptographic/magic identity via loopback handshake
    // so Docker container PID reuse (e.g. vcp-admin reusing stale vcp-main PID 18) never causes false blocks.
    if (ledger.controlPort) {
        const beacon = await verifyBeacon(ledger.controlPort, ownerPid);
        if (!beacon.verified) {
            return { alive: false, state: null, ownerPid };
        }
        return { alive: true, state: beacon.state || ledger.state, ownerPid };
    }
    // SPAWNING transitional window (supervisor just spawned worker <50ms ago, beacon not yet bound)
    if (ledger.state === 'SPAWNING' && typeof ledger.updatedAt === 'number' && Date.now() - ledger.updatedAt < 5000) {
        return { alive: true, state: 'STARTING', ownerPid };
    }
    return { alive: false, state: null, ownerPid };
}

/**
 * 零侵入确定性单实例主权获取（兼容 Windows / Linux / macOS / Docker，免疫跨重启 PID 重用）：
 * 1. 通过进程探活 + 本地回环控制信标握手确认账本持有者是否为真实的 vcp-main 存活实例；
 * 2. 若存活本尊处于 STARTING/RUNNING：经 1 次短确认后即刻零污染止损退出；
 * 3. 若存活本尊处于 DRAINING/SHUTTING_DOWN：确定性跟踪其完成状态库收尾退出后再无缝接班；
 * 4. 即测即放校验目标 TCP 端口未被外部异构进程占用，随后启动本实例信标并写入 STARTING 账本。
 */
async function acquireInstanceSovereignty({
    port,
    ledgerPath,
    supervisorPid = Number(process.env.VCP_SUPERVISOR_PID) || null,
    maxHandoverWaitMs = 62000,
    handoverPollMs = 150,
    activeConfirmDelayMs = 150,
    transientSocketWaitMs = 1200,
    transientPollMs = 200,
    checkPidAlive = isPidAlive,
    verifyBeacon = queryControlBeacon,
    probePort = probePortAvailableOnce,
    enableBeacon = true,
    logger = console,
    onFatalConflict = (code) => process.exit(code)
}) {
    const startedAt = Date.now();
    let confirmedActiveOwnerPid = null;
    let loggedHandoverPid = null;
    let transientDeadline = null;

    for (;;) {
        const ledger = readInstanceLedger(ledgerPath);
        const ownerStatus = await verifyLedgerOwner(ledger, checkPidAlive, verifyBeacon);

        if (ownerStatus.alive && ACTIVE_STATES.has(ownerStatus.state)) {
            transientDeadline = null;
            if (confirmedActiveOwnerPid === ownerStatus.ownerPid) {
                logger.error(
                    `[Server] 检测到存活主实例 PID=${ownerStatus.ownerPid} (state=${ownerStatus.state}) 正在运行，本实例零状态污染即刻退出。`
                );
                onFatalConflict(1, Object.assign(new Error('INSTANCE_ALREADY_RUNNING'), { code: 'EADDRINUSE' }));
                return false;
            }
            confirmedActiveOwnerPid = ownerStatus.ownerPid;
            await sleep(activeConfirmDelayMs);
            continue;
        }

        confirmedActiveOwnerPid = null;

        if (ownerStatus.alive && DRAINING_STATES.has(ownerStatus.state)) {
            transientDeadline = null;
            if (Date.now() - startedAt >= maxHandoverWaitMs) {
                logger.error(
                    `[Server] 等待前任实例 PID=${ownerStatus.ownerPid} (${ownerStatus.state}) 退出超出上限 ${maxHandoverWaitMs}ms，安全退出。`
                );
                onFatalConflict(1, Object.assign(new Error('HANDOVER_TIMEOUT'), { code: 'EADDRINUSE' }));
                return false;
            }
            if (loggedHandoverPid !== ownerStatus.ownerPid) {
                loggedHandoverPid = ownerStatus.ownerPid;
                logger.log(
                    `[Server] 检测到前任实例 PID=${ownerStatus.ownerPid} 正在优雅退位 (${ownerStatus.state})，等待其完成状态库收尾后接班...`
                );
            }
            await sleep(handoverPollMs);
            continue;
        }

        try {
            await probePort(port);
            const normalizedPort = normalizePortNumber(port);
            const controlPort = enableBeacon ? await startLocalControlBeacon(normalizedPort) : null;
            writeInstanceLedger(ledgerPath, {
                supervisorPid: Number.isInteger(supervisorPid) && supervisorPid > 0 ? supervisorPid : null,
                workerPid: process.pid,
                port: normalizedPort ?? port ?? null,
                controlPort,
                state: 'STARTING'
            });
            return true;
        } catch (error) {
            if (error?.code !== 'EADDRINUSE') {
                logger.error(`[Server] 主端口 ${port} 预检失败（${error?.code || error?.message}），零状态污染安全退出。`);
                onFatalConflict(1, error);
                return false;
            }

            const refreshed = readInstanceLedger(ledgerPath);
            const refreshedOwner = await verifyLedgerOwner(refreshed, checkPidAlive, verifyBeacon);
            if (refreshedOwner.alive) {
                continue;
            }

            if (transientDeadline === null) {
                transientDeadline = Date.now() + transientSocketWaitMs;
            }
            if (Date.now() >= transientDeadline) {
                logger.error(
                    `[Server] 无法使用端口 ${port}（EADDRINUSE）：端口被外部非托管进程持续占用，零状态污染安全退出。`
                );
                onFatalConflict(1, error);
                return false;
            }
            await sleep(transientPollMs);
        }
    }
}

module.exports = {
    SOVEREIGNTY_MAGIC,
    ACTIVE_STATES,
    DRAINING_STATES,
    isPidAlive,
    normalizePortNumber,
    readInstanceLedger,
    writeInstanceLedger,
    releaseInstanceLedgerIfOwned,
    startLocalControlBeacon,
    closeLocalControlBeacon,
    queryControlBeacon,
    forceKillProcessTree,
    runWindowsPm2SupervisorIfNeeded,
    startSupervisorWatchdog,
    probePortAvailableOnce,
    acquireInstanceSovereignty
};
