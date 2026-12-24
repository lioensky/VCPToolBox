// routes/taskScheduler.js
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const schedule = require('node-schedule');
const { safeFilePath } = require('../modules/safeFilePath');

let pluginManager;
let webSocketServer;
let DEBUG_MODE = false;

let TIMED_CONTACTS_DIR = path.join(__dirname, '..', 'VCPTimedContacts');
let TIMED_RESULTS_DIR = path.join(__dirname, '..', 'VCPTimedResults');
const scheduledJobs = new Map(); // 重命名以反映其存储的是 Job 对象

// 到点时目标工具可能还没上线（主服务刚启动、分布式节点正在重连）。这类任务保留文件等待，
// 工具注册后再执行；超过等待上限才记为失败。
const DEFAULT_TOOL_WAIT_MS = 24 * 60 * 60 * 1000;
const waitingTasks = new Map(); // taskId -> { task, filePath, timer }
const dispatchedTasks = new Set(); // 本进程已派发过的任务，防止目录事件或重复注册造成二次执行
let toolWaitMs = DEFAULT_TOOL_WAIT_MS;
let contactsWatcher = null;
let toolsChangedTimer = null;

function formatToLocalDateTimeWithOffset(date) {
    const pad = (value, length = 2) => String(value).padStart(length, '0');
    const timezoneOffsetMinutes = date.getTimezoneOffset();
    const offsetSign = timezoneOffsetMinutes > 0 ? '-' : '+';
    const offsetHours = pad(Math.floor(Math.abs(timezoneOffsetMinutes) / 60));
    const offsetMinutes = pad(Math.abs(timezoneOffsetMinutes) % 60);

    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${offsetSign}${offsetHours}:${offsetMinutes}`;
}

async function persistTimedTaskResult(task, status, payload = {}) {
    try {
        await fs.mkdir(TIMED_RESULTS_DIR, { recursive: true });
        const taskId = task?.taskId || `unknown-${Date.now()}`;
        const toolName = task?.tool_call?.tool_name || 'UnknownPlugin';
        const resultFilePath = await safeFilePath(TIMED_RESULTS_DIR, String(taskId) + '.json', { singleSegment: true });
        const resultData = {
            taskId,
            toolName,
            status,
            createdAt: task?.createdAt || null,
            scheduledLocalTime: task?.scheduledLocalTime || null,
            executedAt: new Date().toISOString(),
            requestor: task?.requestor || null,
            arguments: task?.tool_call?.arguments || null,
            timedCall: task?.timedCall || null,
            ...payload
        };
        await fs.writeFile(resultFilePath, JSON.stringify(resultData, null, 2), 'utf-8');
        if (DEBUG_MODE) {
            console.log(`[TaskScheduler] 已持久化定时任务结果: ${resultFilePath}`);
        }
    } catch (persistError) {
        console.error(`[TaskScheduler] 持久化定时任务 ${task?.taskId || 'unknown'} 结果失败:`, persistError);
    }
}

/**
 * 查找任务的目标工具。返回本次执行的路由选项；工具暂时不在线时返回 null。
 * 分布式节点每次连接都会换新的 serverId，因此按登记时的节点名找回同一台设备；
 * 同名节点多于一个时不猜测。
 */
function resolveTaskTarget(task) {
    const { tool_name: toolName, arguments: toolArgs } = task.tool_call;
    const pinned = task.pinnedServerId;
    if (!pinned) {
        const device = typeof toolArgs._target_device === 'string' ? toolArgs._target_device.trim() : '';
        const lookupName = device && pluginManager.distributedRouter && !toolName.includes('#') ? `${toolName}#${device}` : toolName;
        return pluginManager.getPlugin(lookupName) ? {} : null;
    }
    if (pinned === 'local') return { pinnedServerId: 'local' };
    if (webSocketServer.getDistributedToolManifests(pinned)?.has(toolName)) return { pinnedServerId: pinned };
    // 旧任务没有登记节点名，原连接断开后无法再找到，按原有方式执行并报告失败。
    if (!task.pinnedServerName) return { pinnedServerId: pinned };
    const matches = webSocketServer.getDistributedServerSnapshot()
        .filter(server => server.connected && server.serverName === task.pinnedServerName
            && webSocketServer.getDistributedToolManifests(server.serverId)?.has(toolName));
    return matches.length === 1 ? { pinnedServerId: matches[0].serverId } : null;
}

function isValidToolCall(task) {
    return Boolean(task.tool_call?.tool_name && task.tool_call.arguments);
}

function stopWaiting(taskId) {
    const waiting = waitingTasks.get(taskId);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    waitingTasks.delete(taskId);
}

// 到点入口：工具在线就执行，不在线就保留任务文件等待。每个任务在本进程内只派发一次。
async function runDueTask(task, filePath) {
    if (dispatchedTasks.has(task.taskId) || waitingTasks.has(task.taskId)) return;
    const target = isValidToolCall(task) ? resolveTaskTarget(task) : {};
    if (target) {
        dispatchedTasks.add(task.taskId);
        await executeTimedContact(task, filePath, target);
        return;
    }

    const timer = setTimeout(() => {
        stopWaiting(task.taskId);
        dispatchedTasks.add(task.taskId);
        // 不带替代目标执行，由插件管理器给出未找到工具的原因，走原有的失败记录和通知。
        executeTimedContact(task, filePath, task.pinnedServerId ? { pinnedServerId: task.pinnedServerId } : {});
    }, toolWaitMs);
    timer.unref?.();
    waitingTasks.set(task.taskId, { task, filePath, timer });
    const content = `定时任务 ${task.taskId} 已到点，但工具 ${task.tool_call.tool_name} 尚未上线。任务已保留，上线后自动执行。`;
    console.warn(`[TaskScheduler] ${content}`);
    webSocketServer.broadcast({
        type: 'vcp_log',
        data: {
            tool_name: `${task.tool_call.tool_name} (Timed)`,
            status: 'waiting',
            content,
            source: 'task_scheduler_waiting'
        }
    }, 'VCPLog');
}

async function resumeWaitingTasks() {
    for (const [taskId, { task, filePath }] of [...waitingTasks]) {
        const target = resolveTaskTarget(task);
        if (!target) continue;
        stopWaiting(taskId);
        dispatchedTasks.add(taskId);
        // 等待期间任务文件被删除表示任务已取消。
        const exists = await fs.access(filePath, fsSync.constants.F_OK).then(() => true, () => false);
        if (exists) executeTimedContact(task, filePath, target);
    }
}

// 注册事件在节点清单写入前同步触发，推迟到下一轮再检查。
function onToolsChanged() {
    if (waitingTasks.size === 0 || toolsChangedTimer) return;
    toolsChangedTimer = setTimeout(() => {
        toolsChangedTimer = null;
        resumeWaitingTasks().catch(error => console.error('[TaskScheduler] 检查等待中的任务失败:', error));
    }, 0);
}

async function executeTimedContact(task, filePath, executionOptions) {
    // 核心逻辑变更：现在执行一个通用的 tool_call
    try {
        const scheduledTime = new Date(task.scheduledLocalTime);
        const formattedTime = `${scheduledTime.getFullYear()}-${(scheduledTime.getMonth() + 1).toString().padStart(2, '0')}-${scheduledTime.getDate().toString().padStart(2, '0')} ${scheduledTime.getHours().toString().padStart(2, '0')}:${scheduledTime.getMinutes().toString().padStart(2, '0')}:${scheduledTime.getSeconds().toString().padStart(2, '0')}`;
        
        if (!task.tool_call || !task.tool_call.tool_name || !task.tool_call.arguments) {
            console.error(`[TaskScheduler] 任务文件 ${path.basename(filePath)} 格式无效，缺少 'tool_call' 对象或其 'tool_name', 'arguments' 属性。`);
            const errorMessage = `执行定时任务 ${task.taskId} 失败: 无效的任务格式。`;
            await persistTimedTaskResult(task, 'error', {
                error: errorMessage,
                details: 'Missing tool_call/tool_name/arguments'
            });
            webSocketServer.broadcast({
                type: 'vcp_log',
                data: {
                    tool_name: 'TaskScheduler',
                    status: 'error',
                    content: errorMessage,
                    source: 'task_scheduler_executor_error'
                }
            }, 'VCPLog');
            return;
        }

        const { tool_name, arguments: toolArgs } = task.tool_call;
        const executedAt = formatToLocalDateTimeWithOffset(new Date());
        const timedCallMeta = {
            taskId: task.taskId,
            requestedAt: task.createdAt || null,
            scheduledFor: task.scheduledLocalTime || null,
            triggeredAt: executedAt,
            originalTimelyContact: toolArgs.timely_contact || null,
            source: task.requestor || null
        };
        task.timedCall = timedCallMeta;
        toolArgs.__vcp_timed_call = timedCallMeta;
        delete toolArgs.timely_contact;

        // 定时调用上下文统一通过 __vcp_timed_call 传递给目标工具。
        // 不再对 AgentAssistant 做 prompt 特判，避免不同工具出现不一致的定时语义。
        console.log(`[TaskScheduler] 正在执行任务 ${task.taskId}: 调用插件 '${tool_name}'...`);
        const result = await pluginManager.processToolCall(tool_name, toolArgs, null, 'scheduler', executionOptions);
        
        console.log(`[TaskScheduler] 任务 ${task.taskId} (${tool_name}) 已处理。`);
        
        let resultSummary = `[无法从插件获取明确的回复内容]`;
        if (result) {
            resultSummary = typeof result === 'object' ? JSON.stringify(result) : String(result);
        }

        await persistTimedTaskResult(task, 'success', {
            result,
            resultSummary
        });

        webSocketServer.broadcast({
            type: 'vcp_log',
            data: {
                tool_name: `${tool_name} (Timed)`,
                status: 'success',
                content: `定时任务 ${task.taskId} 已成功执行。\n插件响应: ${resultSummary.substring(0, 500)}`,
                source: 'task_scheduler_executor'
            }
        }, 'VCPLog');

    } catch (error) {
        console.error(`[TaskScheduler] 执行任务 ${task.taskId} 时发生错误:`, error);
        await persistTimedTaskResult(task, 'error', {
            error: error.message || '未知错误',
            details: error.stack || JSON.stringify(error)
        });
        webSocketServer.broadcast({
            type: 'vcp_log',
            data: {
                tool_name: `${task.tool_call?.tool_name || 'UnknownPlugin'} (Timed)`,
                status: 'error',
                content: `执行定时任务 ${task.taskId} 失败: ${error.message || '未知错误'}`,
                details: error.stack || JSON.stringify(error),
                source: 'task_scheduler_executor_error'
            }
        }, 'VCPLog');
    } finally {
        try {
            await fs.unlink(filePath);
            dispatchedTasks.delete(task.taskId); // 文件已删除，同名任务可以再次登记
            console.log(`[TaskScheduler] 已删除任务文件: ${path.basename(filePath)}`);
        } catch (unlinkError) {
            if (unlinkError.code === 'ENOENT') dispatchedTasks.delete(task.taskId);
            console.error(`[TaskScheduler] 删除任务文件 ${path.basename(filePath)} 失败:`, unlinkError);
        }
    }
}

async function scheduleTaskFromFile(filePath) {
    try {
        const content = await fs.readFile(filePath, 'utf-8');
        const task = JSON.parse(content);
        if (!task.scheduledLocalTime || !task.taskId) {
            console.error(`[TaskScheduler] 任务文件 ${path.basename(filePath)} 格式错误，缺少 scheduledLocalTime 或 taskId。正在跳过...`);
            return;
        }

        if (scheduledJobs.has(task.taskId) || waitingTasks.has(task.taskId) || dispatchedTasks.has(task.taskId)) {
            if (DEBUG_MODE) console.log(`[TaskScheduler] 任务 ${task.taskId} 已被调度，跳过重复调度。`);
            return;
        }

        const scheduledTime = new Date(task.scheduledLocalTime);

        if (scheduledTime.getTime() <= Date.now()) {
            console.warn(`[TaskScheduler] 任务 ${task.taskId} (${path.basename(filePath)}) 已过期，立即执行...`);
            runDueTask(task, filePath).catch(error => console.error(`[TaskScheduler] 处理到点任务 ${task.taskId} 失败:`, error));
        } else {
            const job = schedule.scheduleJob(scheduledTime, () => {
                console.log(`[TaskScheduler] 正在执行定时任务: ${task.taskId}`);
                scheduledJobs.delete(task.taskId); // 任务执行后从 Map 中移除
                runDueTask(task, filePath).catch(error => console.error(`[TaskScheduler] 处理到点任务 ${task.taskId} 失败:`, error));
            });
            
            scheduledJobs.set(task.taskId, job);
            console.log(`[TaskScheduler] 已调度任务 ${task.taskId} 在 ${scheduledTime.toLocaleString()} 执行。`);
        }
    } catch (e) {
        if (e.code !== 'ENOENT') {
            console.error(`[TaskScheduler] 处理任务文件 ${path.basename(filePath)} 失败:`, e);
        }
    }
}

function startTimedContactWatcher() {
    console.log(`[TaskScheduler] 启动目录监视: ${TIMED_CONTACTS_DIR}`);
    try {
        contactsWatcher = fsSync.watch(TIMED_CONTACTS_DIR, (eventType, filename) => {
            if (filename && filename.endsWith('.json')) {
                const filePath = path.join(TIMED_CONTACTS_DIR, filename);
                const taskId = filename.replace('.json', '');

                fs.access(filePath, fsSync.constants.F_OK)
                  .then(() => {
                      if (DEBUG_MODE) console.log(`[TaskScheduler] 监视器发现文件新增/变更: ${filename}。尝试调度...`);
                      scheduleTaskFromFile(filePath);
                  })
                  .catch(() => {
                      stopWaiting(taskId);
                      if (scheduledJobs.has(taskId)) {
                          console.log(`[TaskScheduler] 监视器发现文件删除: ${filename}。取消已调度的任务。`);
                          const job = scheduledJobs.get(taskId);
                          if (job) {
                              job.cancel();
                          }
                          scheduledJobs.delete(taskId);
                      }
                  });
            }
        });
    } catch (error) {
        console.error(`[TaskScheduler] 启动目录监视失败 ${TIMED_CONTACTS_DIR}:`, error);
    }
}

async function scheduleAllPendingTasks() {
    try {
        await fs.mkdir(TIMED_CONTACTS_DIR, { recursive: true });
        const files = await fs.readdir(TIMED_CONTACTS_DIR);
        const jsonFiles = files.filter(f => f.endsWith('.json'));
        
        if (jsonFiles.length > 0) {
            console.log(`[TaskScheduler] 发现 ${jsonFiles.length} 个待处理的定时任务，开始调度...`);
            for (const file of jsonFiles) {
                const filePath = path.join(TIMED_CONTACTS_DIR, file);
                await scheduleTaskFromFile(filePath);
            }
        } else {
            console.log(`[TaskScheduler] 未发现待处理的定时任务。调度器将保持待命。`);
        }
    } catch (error) {
        console.error('[TaskScheduler] 初始化定时任务调度器失败:', error);
    }
}

function initialize(_pluginManager, _webSocketServer, _debugMode, options = {}) {
    pluginManager = _pluginManager;
    webSocketServer = _webSocketServer;
    DEBUG_MODE = _debugMode;
    if (options.contactsDir) TIMED_CONTACTS_DIR = options.contactsDir;
    if (options.resultsDir) TIMED_RESULTS_DIR = options.resultsDir;
    toolWaitMs = options.toolWaitMs ?? DEFAULT_TOOL_WAIT_MS;
    pluginManager.on?.('tools_changed', onToolsChanged);
    
    console.log('正在初始化通用任务调度器...');
    scheduleAllPendingTasks();
    startTimedContactWatcher();
    console.log('通用任务调度器已初始化并开始监视任务。');
}

function shutdown() {
    pluginManager?.off?.('tools_changed', onToolsChanged);
    clearTimeout(toolsChangedTimer);
    toolsChangedTimer = null;
    contactsWatcher?.close();
    contactsWatcher = null;
    for (const taskId of [...waitingTasks.keys()]) stopWaiting(taskId); // 任务文件保留，下次启动继续
    if (scheduledJobs.size > 0) {
        console.log(`[TaskScheduler] 正在清除 ${scheduledJobs.size} 个已调度的任务...`);
        for (const [taskId, job] of scheduledJobs.entries()) {
            if (job) {
                job.cancel();
                console.log(`  - 已取消任务ID: ${taskId}`);
            }
        }
        scheduledJobs.clear();
    }
}

module.exports = {
    initialize,
    shutdown
};