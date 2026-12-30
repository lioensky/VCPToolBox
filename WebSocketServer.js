// WebSocketServer.js
const WebSocket = require('ws');
const url = require('url');
const fs = require('fs').promises;
const path = require('path');
const { resultPath, writeJson } = require('./modules/asyncResultStore');
const { syncDistributedMusicDiary } = require('./modules/distributedMusicDiarySync');
const vcpLogReplayManager = require('./modules/vcpLogReplayManager');

let wssInstance;
let pluginManager = null; // 为 PluginManager 实例占位
let attachedHttpServer = null;
let upgradeHandler = null;
let heartbeatInterval = null;
let isDraining = false;
let shutdownPromise = null;

const WEBSOCKET_HEARTBEAT_INTERVAL_MS = 60 * 1000;
const MAX_DISTRIBUTED_CALLBACK_BYTES = 256 * 1024;
const MAX_CONCURRENT_DISTRIBUTED_CALLBACKS = 4;
const DISTRIBUTED_WRITE_LIMITS = new Map([
    ['plugin_callback_forward', { bytes: MAX_DISTRIBUTED_CALLBACK_BYTES, perMinute: 60 }],
    ['music_playlist_update', { bytes: 8 * 1024 * 1024, perMinute: 6 }],
    ['update_static_placeholders', { bytes: 512 * 1024, perMinute: 30 }]
]);
let activeDistributedCallbacks = 0;

function acceptDistributedWrite(server, type, bytes) {
    const limits = DISTRIBUTED_WRITE_LIMITS.get(type);
    if (!limits) return true;
    if (!server || bytes > limits.bytes) return false;
    const minute = Math.floor(Date.now() / 60000);
    if (server.writeMinute !== minute) {
        server.writeMinute = minute;
        server.writeCounts = new Map();
    }
    const count = server.writeCounts.get(type) || 0;
    if (count >= limits.perMinute) return false;
    server.writeCounts.set(type, count + 1);
    return true;
}

function isBoundedCallbackData(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    let count = 0;
    function visit(value, depth) {
        if (++count > 4096 || depth > 16) return false;
        if (!value || typeof value !== 'object') return true;
        return Object.values(value).every(child => visit(child, depth + 1));
    }
    return visit(data, 0)
        && Buffer.byteLength(JSON.stringify(data, null, 2)) <= MAX_DISTRIBUTED_CALLBACK_BYTES;
}

let serverConfig = {
    debugMode: false,
    vcpKey: null,
    distributedMusicPlaylistSyncEnabled: false,
    heartbeatEnabled: false
};

// 用于存储不同类型的客户端
const clients = new Map(); // VCPLog 等普通客户端
const distributedServers = new Map(); // 分布式服务器客户端
const chromeControlClients = new Map(); // ChromeControl 客户端
const chromeObserverClients = new Map(); // 新增：ChromeObserver 客户端
const adminPanelClients = new Map(); // 新增：管理面板客户端
const pendingToolRequests = new Map(); // 跨服务器工具调用的待处理请求
const distributedServerIPs = new Map(); // 新增：存储分布式服务器的IP信息
const waitingControlClients = new Map(); // 新增：存储等待页面更新的ChromeControl客户端 (clientId -> requestId)
const VCP_ASYNC_RESULTS_DIR = path.join(__dirname, 'VCPAsyncResults');
const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai';

function normalizeNodeMetadata(value) {
    if (!value || typeof value !== 'object' || typeof value.appVersion !== 'string' ||
        !/^[a-zA-Z0-9._+-]{1,128}$/.test(value.appVersion)) return null;
    const appMode = value.appMode === 'development' || value.appMode === 'release'
        ? value.appMode
        : undefined;
    return { appVersion: value.appVersion, ...(appMode ? { appMode } : {}) };
}

function formatDateTimeForConfiguredTimezone(date = new Date()) {
    try {
        const parts = new Intl.DateTimeFormat('zh-CN', {
            timeZone: DEFAULT_TIMEZONE,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
            timeZoneName: 'longOffset'
        }).formatToParts(date);

        const getPart = (type) => parts.find(part => part.type === type)?.value;
        const offset = (getPart('timeZoneName') || '').replace('GMT', '') || DEFAULT_TIMEZONE;
        return `${getPart('year')}-${getPart('month')}-${getPart('day')}T${getPart('hour')}:${getPart('minute')}:${getPart('second')}${offset}`;
    } catch (error) {
        console.error(`[WebSocketServer] Failed to format date with timezone ${DEFAULT_TIMEZONE}:`, error.message);
        return date.toISOString();
    }
}

function generateClientId() {
    // 用于生成客户端ID和请求ID
    return `${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 9)}`;
}

function normalizeDeviceName(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;

    // deviceName 会进入 VCPLog 离线补发 deviceKey,限制字符集避免日志污染和异常 key。
    const normalized = trimmed
        .replace(/[^\w.\-:@()[\]\u4e00-\u9fa5]/g, '_')
        .substring(0, 80);

    return normalized || null;
}

async function writeLog(message) {
    // 实际项目中，这里可以对接更完善的日志系统
    // 为了简化，暂时只在 debugMode 开启时打印到控制台
    if (serverConfig.debugMode) {
        console.log(`[WebSocketServer] ${new Date().toISOString()} - ${message}`);
    }
}

async function ensureAsyncResultsDir() {
    try {
        await fs.mkdir(VCP_ASYNC_RESULTS_DIR, { recursive: true });
    } catch (error) {
        console.error(`[WebSocketServer] Failed to create VCPAsyncResults directory: ${VCP_ASYNC_RESULTS_DIR}`, error);
    }
}

async function handleDistributedPluginCallback(serverId, message) {
    const callbackData = message?.data?.callbackData;
    if (!isBoundedCallbackData(callbackData)) {
        writeLog(`Invalid plugin_callback_forward payload from server ${serverId}.`);
        return;
    }

    const pluginName = callbackData.pluginName || callbackData.PLUGIN_NAME_FOR_CALLBACK;
    const taskId = callbackData.taskId || callbackData.task_id || callbackData.TaskId;

    if (!pluginName || !taskId) {
        writeLog(`Distributed plugin callback missing pluginName or taskId from server ${serverId}.`);
        return;
    }

    const pluginManifest = pluginManager.getPlugin(pluginName);
    if (pluginManifest?.isDistributed !== true || pluginManifest.serverId !== serverId
        || pluginManifest.pluginType !== 'asynchronous'
        || activeDistributedCallbacks >= MAX_CONCURRENT_DISTRIBUTED_CALLBACKS) return;
    activeDistributedCallbacks++;
    try {
        const resultFilePath = resultPath(VCP_ASYNC_RESULTS_DIR, pluginName, taskId);
        await writeJson(VCP_ASYNC_RESULTS_DIR, resultFilePath, callbackData, { createOnly: true });
        if (serverConfig.debugMode) {
            console.log(`[WebSocketServer] Saved distributed async result for ${pluginName}-${taskId} to ${resultFilePath}`);
        }
    } catch (fileError) {
        if (fileError.code !== 'EEXIST') {
            console.error('[WebSocketServer] Distributed callback rejected:', fileError.code || fileError.name);
        }
        return;
    } finally {
        activeDistributedCallbacks--;
    }

    if (pluginManifest.webSocketPush && pluginManifest.webSocketPush.enabled) {
        const targetClientType = pluginManifest.webSocketPush.targetClientType || null;
        const wsMessage = {
            type: pluginManifest.webSocketPush.messageType || 'plugin_callback_notification',
            data: callbackData
        };
        broadcast(wsMessage, targetClientType);
        if (serverConfig.debugMode) {
            console.log(`[WebSocketServer] Distributed callback WebSocket push for ${pluginName} (taskId: ${taskId}) processed.`);
        }
    } else if (serverConfig.debugMode) {
        console.log(`[WebSocketServer] WebSocket push not configured or disabled for distributed callback plugin: ${pluginName}`);
    }
}

const { BROWSER_NOTIFICATION_PATH, verifyBrowserNotificationTicket } = require('./modules/browserNotificationTicket');

function initialize(httpServer, config) {
    if (!httpServer) {
        console.error('[WebSocketServer] Cannot initialize without an HTTP server instance.');
        return;
    }

    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }

    serverConfig = { ...serverConfig, ...config };
    attachedHttpServer = httpServer;
    isDraining = false;
    shutdownPromise = null;

    if (!serverConfig.vcpKey && serverConfig.debugMode) {
        console.warn('[WebSocketServer] VCP_Key not set. WebSocket connections will not be authenticated if default path is used.');
    }

    const configuredMaxPayloadMB = Number(process.env.WEBSOCKET_MAX_PAYLOAD_MB);
    const maxPayloadBytes = (Number.isFinite(configuredMaxPayloadMB) && configuredMaxPayloadMB > 0
        ? configuredMaxPayloadMB
        : 256) * 1024 * 1024;
    wssInstance = new WebSocket.Server({ noServer: true, maxPayload: maxPayloadBytes });

    upgradeHandler = (request, socket, head) => {
        if (isDraining) {
            writeLog('Rejecting WebSocket upgrade during draining.');
            try {
                socket.destroy();
            } catch (e) {
                // ignore
            }
            return;
        }

        const parsedUrl = url.parse(request.url, true);
        const pathname = parsedUrl.pathname;
        const browserNotification = pathname === BROWSER_NOTIFICATION_PATH;

        const vcpLogPathRegex = /^\/VCPlog\/VCP_Key=(.+)$/;
        const vcpInfoPathRegex = /^\/vcpinfo\/VCP_Key=(.+)$/; // 新增：VCPInfo 通道
        const distServerPathRegex = /^\/vcp-distributed-server\/VCP_Key=(.+)$/;
        const chromeControlPathRegex = /^\/vcp-chrome-control\/VCP_Key=(.+)$/;
        const chromeObserverPathRegex = /^\/vcp-chrome-observer\/VCP_Key=(.+)$/;
        const adminPanelPathRegex = /^\/vcp-admin-panel\/VCP_Key=(.+)$/; // 新增

        const vcpMatch = pathname.match(vcpLogPathRegex);
        const vcpInfoMatch = pathname.match(vcpInfoPathRegex); // 新增匹配
        const distMatch = pathname.match(distServerPathRegex);
        const chromeControlMatch = pathname.match(chromeControlPathRegex);
        const chromeObserverMatch = pathname.match(chromeObserverPathRegex);
        const adminPanelMatch = pathname.match(adminPanelPathRegex); // 新增

        let isAuthenticated = false;
        let clientType = null;
        let connectionKey = null;

        if (browserNotification) {
            clientType = 'VCPLog';
        } else if (vcpMatch && vcpMatch[1]) {
            clientType = 'VCPLog';
            connectionKey = vcpMatch[1];
            writeLog(`VCPLog client attempting to connect.`);
        } else if (vcpInfoMatch && vcpInfoMatch[1]) { // 新增 VCPInfo 客户端处理
            clientType = 'VCPInfo';
            connectionKey = vcpInfoMatch[1];
            writeLog(`VCPInfo client attempting to connect.`);
        } else if (distMatch && distMatch[1]) {
            clientType = 'DistributedServer';
            connectionKey = distMatch[1];
            writeLog(`Distributed Server attempting to connect.`);
        } else if (chromeObserverMatch && chromeObserverMatch[1]) {
           clientType = 'ChromeObserver';
           connectionKey = chromeObserverMatch[1];
           writeLog(`ChromeObserver client attempting to connect.`);
        } else if (chromeControlMatch && chromeControlMatch[1]) {
           clientType = 'ChromeControl';
           connectionKey = chromeControlMatch[1];
           writeLog(`Temporary ChromeControl client attempting to connect.`);
        } else if (adminPanelMatch && adminPanelMatch[1]) {
            clientType = 'AdminPanel';
            connectionKey = adminPanelMatch[1];
            writeLog(`Admin Panel client attempting to connect.`);
        } else {
            writeLog('WebSocket upgrade request for unhandled path. Ignoring.');
            socket.destroy();
            return;
        }

        const validCredential = browserNotification
            ? verifyBrowserNotificationTicket(serverConfig.vcpKey, parsedUrl.query.ticket)
            : serverConfig.vcpKey && connectionKey === serverConfig.vcpKey;
        if (validCredential) {
            isAuthenticated = true;
        } else {
            writeLog(`${clientType} connection denied. Invalid or missing VCP_Key.`);
            socket.destroy();
            return;
        }

        // 提前提取一次 clientIp,供 VCPLog 类型在 handleUpgrade 内部使用(此处仍能拿到 socket)
        const rawRemoteAddress =
            (request.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
            socket.remoteAddress ||
            '';
        const clientIp = rawRemoteAddress.startsWith('::ffff:')
            ? rawRemoteAddress.substring(7)
            : rawRemoteAddress;

        // 通用设备名识别:前端可通过 ?deviceName=xxx 上报稳定设备名,用于 VCPLog 离线补发区分设备。
        // 兼容 device_name / devicename,便于不同前端渐进接入。
        const deviceName = normalizeDeviceName(
            parsedUrl.query.deviceName ||
            parsedUrl.query.device_name ||
            parsedUrl.query.devicename
        );

        if (isAuthenticated) {
            wssInstance.handleUpgrade(request, socket, head, (ws) => {
                const clientId = generateClientId();
                ws.clientId = clientId;
                ws.clientType = clientType;
                ws.clientIp = clientIp || null;
                ws.deviceName = browserNotification ? 'AdminPanel-Vue-Notifications' : deviceName;
                ws.browserNotification = browserNotification;

                if (clientType === 'DistributedServer') {
                    const serverId = `dist-${clientId}`;
                    ws.serverId = serverId;
                    distributedServers.set(serverId, {
                        ws,
                        tools: [],
                        capabilities: {},
                        ips: {},
                        connectedAt: formatDateTimeForConfiguredTimezone(),
                        lastSeenAt: formatDateTimeForConfiguredTimezone()
                    }); // 初始化ips字段
                    writeLog(`Distributed Server ${serverId} authenticated and connected.`);
                } else if (clientType === 'ChromeObserver') {
                    console.log(`[WebSocketServer FORCE LOG] A client with type 'ChromeObserver' (ID: ${clientId}) has connected.`); // 强制日志
                   chromeObserverClients.set(clientId, ws); // 将客户端存入Map
                   writeLog(`ChromeObserver client ${clientId} connected and stored.`);
                   
                   // 优先尝试 ChromeBridge，回退到 ChromeObserver
                   const chromeBridgeModule = pluginManager.getServiceModule('ChromeBridge');
                   const chromeObserverModule = pluginManager.getServiceModule('ChromeObserver');
                   
                   if (chromeBridgeModule && typeof chromeBridgeModule.handleNewClient === 'function') {
                       console.log(`[WebSocketServer] ✅ Found ChromeBridge module. Calling handleNewClient...`);
                       chromeBridgeModule.handleNewClient(ws);
                   } else if (chromeObserverModule && typeof chromeObserverModule.handleNewClient === 'function') {
                       console.log(`[WebSocketServer] Found ChromeObserver module. Calling handleNewClient...`);
                       chromeObserverModule.handleNewClient(ws);
                   } else {
                        writeLog(`Warning: ChromeObserver client connected, but neither ChromeBridge nor ChromeObserver module found.`);
                        console.log(`[WebSocketServer FORCE LOG] Neither ChromeBridge nor ChromeObserver module found or handleNewClient is missing.`);
                   }
                } else if (clientType === 'ChromeControl') {
                   chromeControlClients.set(clientId, ws);
                   writeLog(`Temporary ChromeControl client ${clientId} connected.`);
                } else if (clientType === 'AdminPanel') {
                   adminPanelClients.set(clientId, ws);
                   writeLog(`Admin Panel client ${clientId} connected.`);
                } else {
                    clients.set(clientId, ws);
                    writeLog(`Client ${clientId} (Type: ${clientType}) authenticated and connected.`);

                    // VCPLog 类型客户端接入设备识别 + 离线补发管理器
                    if (clientType === 'VCPLog') {
                        const deviceKey = ws.deviceName
                            ? `deviceName:${ws.deviceName}`
                            : (ws.clientIp || `noip-${clientId}`);
                        ws.vcpLogDeviceKey = deviceKey;
                        ws.vcpLogDeviceName = ws.deviceName || null;
                        console.log(`[WebSocketServer] VCPLog replay device resolved: deviceKey=${deviceKey}, deviceName=${ws.vcpLogDeviceName || 'N/A'}, ip=${ws.clientIp || 'N/A'}, clientId=${clientId}`);
                        try {
                            vcpLogReplayManager.registerOnline({
                                deviceKey,
                                clientIp: ws.clientIp,
                                clientId,
                                sendFn: (payload) => {
                                    if (ws.readyState === WebSocket.OPEN) {
                                        ws.send(JSON.stringify(payload));
                                    } else {
                                        throw new Error('VCPLog ws not open during replay.');
                                    }
                                }
                            });
                        } catch (e) {
                            console.error(`[WebSocketServer] VcpLogReplayManager.registerOnline failed for ${clientId}:`, e.message);
                        }
                    }
                }
                
                wssInstance.emit('connection', ws, request);
            });
        }
    };

    httpServer.on('upgrade', upgradeHandler);

    wssInstance.on('connection', (ws, request) => {
        ws.isAlive = true;
        ws.on('pong', () => {
            ws.isAlive = true;
        });

        if (serverConfig.debugMode) {
            console.log(`[WebSocketServer] Client ${ws.clientId} connected.`);
        }

        // 发送连接确认消息给特定类型的客户端
        if (ws.clientType === 'VCPLog') {
            ws.send(JSON.stringify({ type: 'connection_ack', message: 'WebSocket connection successful for VCPLog.' }));
        } else if (ws.clientType === 'VCPInfo') { // 新增 VCPInfo 确认消息
            ws.send(JSON.stringify({ type: 'connection_ack', message: 'WebSocket connection successful for VCPInfo.' }));
        } else if (ws.clientType === 'DistributedServer') {
            // 分布式服务器连接确认，告知分配的 serverId
            ws.send(JSON.stringify({
                type: 'connection_ack',
                message: 'WebSocket connection successful for DistributedServer.',
                data: {
                    serverId: ws.serverId,
                    clientId: ws.clientId,
                    capabilities: { nodeCallback: true, aioAgentCallback: true }
                }
            }));
        }
        // 可以根据 ws.clientType 或其他标识符发送不同的欢迎消息

        ws.on('message', (message, isBinary) => {
            let parsedMessage;
            if (ws.browserNotification) {
                // A browser ticket grants approval replies only, not general VCPLog writes.
                if (!isBinary) {
                    try { parsedMessage = JSON.parse(message); } catch { /* Rejected below. */ }
                }
                const data = parsedMessage?.data;
                if (parsedMessage?.type !== 'tool_approval_response' ||
                    typeof data?.requestId !== 'string' || !data.requestId.trim() ||
                    typeof data.approved !== 'boolean' ||
                    (data.reason !== undefined && typeof data.reason !== 'string')) {
                    ws.close(1008, 'Only valid tool approval responses are allowed');
                    return;
                }
            }
            ws.isAlive = true;
            const messageString = message.toString();
            
            try {
                parsedMessage ??= JSON.parse(message);
                
                // ChromeObserver 的消息日志降级到 debugMode
                if (ws.clientType === 'ChromeObserver' && serverConfig.debugMode) {
                    console.log(`[WebSocketServer] 📨 收到 ChromeObserver 消息，类型: ${parsedMessage.type}`);
                }
                
                if (serverConfig.debugMode) {
                    console.log(`[WebSocketServer] Received message from ${ws.clientId} (${ws.clientType}): ${messageString.substring(0, 300)}...`);
                }
                if (ws.clientType === 'DistributedServer') {
                    if (!acceptDistributedWrite(distributedServers.get(ws.serverId), parsedMessage?.type, message.length)) return;
                    module.exports.handleDistributedServerMessage(ws.serverId, parsedMessage).catch(error => {
                        console.warn('[WebSocketServer] Distributed message rejected:', error.code || error.name);
                    });
                } else if (ws.clientType === 'ChromeObserver') {
                    if (parsedMessage.type === 'heartbeat') {
                        // 收到心跳包，发送确认
                        ws.send(JSON.stringify({ type: 'heartbeat_ack', timestamp: Date.now() }));
                        if (serverConfig.debugMode) {
                            console.log(`[WebSocketServer] Received heartbeat from ChromeObserver client ${ws.clientId}, sent ack.`);
                        }
                    } else if (parsedMessage.type === 'command_result' && parsedMessage.data && parsedMessage.data.sourceClientId) {
                        // 如果是命令结果，则将其路由回原始的ChromeControl客户端
                        const sourceClientId = parsedMessage.data.sourceClientId;
                        
                        // 为ChromeControl客户端重新构建消息
                        const resultForClient = {
                            type: 'command_result',
                            data: {
                                requestId: parsedMessage.data.requestId,
                                status: parsedMessage.data.status,
                            }
                        };
                        if (parsedMessage.data.status === 'success') {
                            // 直接透传 message 字段，保持与 content_script 的一致性
                            resultForClient.data.message = parsedMessage.data.message;
                        } else {
                            resultForClient.data.error = parsedMessage.data.error;
                        }

                        const sent = sendMessageToClient(sourceClientId, resultForClient);
                        if (!sent) {
                            writeLog(`Warning: Could not find original ChromeControl client ${sourceClientId} to send command result.`);
                        }
                    }

                    // 无论如何，都让Chrome服务插件处理消息（优先ChromeBridge，回退ChromeObserver）
                    const chromeBridgeModule = pluginManager.getServiceModule('ChromeBridge');
                    const chromeObserverModule = pluginManager.getServiceModule('ChromeObserver');
                    const activeModule = chromeBridgeModule || chromeObserverModule;
                    
                    if (activeModule && typeof activeModule.handleClientMessage === 'function') {
                        // 避免将命令结果再次传递给状态处理器
                        if (parsedMessage.type !== 'command_result' && parsedMessage.type !== 'heartbeat') {
                            activeModule.handleClientMessage(ws.clientId, parsedMessage);

                            // 新增：检查是否有等待的Control客户端，并转发页面信息
                            if (parsedMessage.type === 'pageInfoUpdate') {
                                if (serverConfig.debugMode) {
                                    console.log(`[WebSocketServer] 🔔 收到 pageInfoUpdate, 当前等待客户端数: ${waitingControlClients.size}`);
                                }
                                
                                if (waitingControlClients.size > 0) {
                                    const pageInfoMarkdown = parsedMessage.data.markdown;
                                    if (serverConfig.debugMode) {
                                        console.log(`[WebSocketServer] 📤 准备转发页面信息，markdown 长度: ${pageInfoMarkdown?.length || 0}`);
                                    }
                                    
                                    // 遍历所有等待的客户端
                                    waitingControlClients.forEach((requestId, clientId) => {
                                        if (serverConfig.debugMode) {
                                            console.log(`[WebSocketServer] 🎯 尝试转发给客户端 ${clientId}, requestId: ${requestId}`);
                                        }
                                        const messageForControl = {
                                            type: 'page_info_update',
                                            data: {
                                                requestId: requestId, // 关联到原始请求
                                                markdown: pageInfoMarkdown
                                            }
                                        };
                                        const sent = sendMessageToClient(clientId, messageForControl);
                                        if (sent) {
                                            if (serverConfig.debugMode) {
                                                console.log(`[WebSocketServer] ✅ 成功转发页面信息给客户端 ${clientId}`);
                                            }
                                            // 发送后即从等待列表移除
                                            waitingControlClients.delete(clientId);
                                        } else {
                                            if (serverConfig.debugMode) {
                                                console.log(`[WebSocketServer] ❌ 转发失败，客户端 ${clientId} 可能已断开`);
                                            }
                                        }
                                    });
                                } else {
                                    if (serverConfig.debugMode) {
                                        console.log(`[WebSocketServer] ⚠️ 收到 pageInfoUpdate 但没有等待的客户端`);
                                    }
                                }
                            }
                        }
                    }
                } else if (ws.clientType === 'ChromeControl') {
                    // ChromeControl客户端只应该发送'command'类型的消息
                    if (parsedMessage.type === 'command') {
                        const observerClient = Array.from(chromeObserverClients.values())[0]; // 假设只有一个Observer
                        if (observerClient) {
                            // 附加源客户端ID以便结果可以被路由回来
                            parsedMessage.data.sourceClientId = ws.clientId;

                            // 新增：如果命令请求等待页面信息，则注册该客户端
                            if (parsedMessage.data.wait_for_page_info) {
                                waitingControlClients.set(ws.clientId, parsedMessage.data.requestId);
                                console.log(`[WebSocketServer] 📝 客户端 ${ws.clientId} 注册等待页面信息，requestId: ${parsedMessage.data.requestId}`);
                                console.log(`[WebSocketServer] 📋 当前等待列表大小: ${waitingControlClients.size}`);
                            }

                            observerClient.send(JSON.stringify(parsedMessage));
                        } else {
                            // 如果没有找到浏览器插件，立即返回错误
                            ws.send(JSON.stringify({ type: 'command_result', data: { requestId: parsedMessage.data.requestId, status: 'error', error: 'No active Chrome browser extension found.' }}));
                        }
                    }
                } else if (parsedMessage.type === 'tool_approval_response') {
                    const { requestId, approved, reason } = parsedMessage.data || {};
                    if (pluginManager) {
                        const success = pluginManager.handleApprovalResponse(requestId, approved, reason);
                        if (serverConfig.debugMode) {
                            const reasonPreview = typeof reason === 'string' && reason.trim()
                                ? ` Reason: ${reason.trim().substring(0, 200)}`
                                : '';
                            console.log(`[WebSocketServer] Approval response for ${requestId}: ${approved ? 'APPROVED' : 'REJECTED'}. Handled: ${success}.${reasonPreview}`);
                        }
                    }
                } else if (ws.clientType === 'AdminPanel') {
                    // 保持原有的 AdminPanel 逻辑，如果将来有其他 AdminPanel 专用消息
                } else {
                    // 未来处理其他客户端类型的消息
                }
            } catch (e) {
                console.error(`[WebSocketServer] Failed to parse message from client ${ws.clientId}:`, message.toString(), e);
            }
        });

        ws.on('close', () => {
            if (ws.clientType === 'DistributedServer') {
                try {
                    pluginManager?.unregisterAllDistributedTools(ws.serverId);
                } catch (error) {
                    console.error(`[WebSocketServer] Failed to unregister distributed tools for ${ws.serverId}:`, error);
                }
                rejectPendingToolRequestsForServer(ws.serverId);
                distributedServers.delete(ws.serverId);
                distributedServerIPs.delete(ws.serverId); // 新增：移除IP信息
                writeLog(`Distributed Server ${ws.serverId} disconnected. Its tools and IP info have been unregistered.`);
            } else if (ws.clientType === 'ChromeObserver') {
              chromeObserverClients.delete(ws.clientId);
              writeLog(`ChromeObserver client ${ws.clientId} disconnected and removed.`);
           } else if (ws.clientType === 'ChromeControl') {
              chromeControlClients.delete(ws.clientId);
              waitingControlClients.delete(ws.clientId); // 新增：确保客户端断开连接时被清理
              writeLog(`ChromeControl client ${ws.clientId} disconnected and removed.`);
           } else if (ws.clientType === 'AdminPanel') {
              adminPanelClients.delete(ws.clientId);
              writeLog(`Admin Panel client ${ws.clientId} disconnected and removed.`);
           } else {
               clients.delete(ws.clientId);
               // VCPLog 设备离线通知给 replay 管理器
               if (ws.clientType === 'VCPLog' && ws.vcpLogDeviceKey) {
                   try {
                       vcpLogReplayManager.handleOffline({
                           deviceKey: ws.vcpLogDeviceKey,
                           clientId: ws.clientId
                       });
                   } catch (e) {
                       console.error(`[WebSocketServer] VcpLogReplayManager.handleOffline failed for ${ws.clientId}:`, e.message);
                   }
               }
           }
            if (serverConfig.debugMode) {
                console.log(`[WebSocketServer] Client ${ws.clientId} (${ws.clientType}) disconnected.`);
            }
        });

        ws.on('error', (error) => {
            console.error(`[WebSocketServer] Error with client ${ws.clientId}:`, error);
            writeLog(`WebSocket error for client ${ws.clientId}: ${error.message}`);
            // 确保在出错时也从 clients Map 中移除
            if(ws.clientId) clients.delete(ws.clientId);
        });
    });

    if (serverConfig.heartbeatEnabled) {
        const { heartbeatIntervalMs } = config ?? {};
        const intervalMs = typeof heartbeatIntervalMs === 'string' ? Number(heartbeatIntervalMs) : heartbeatIntervalMs;
        // Node uses a 1 ms delay for values outside the timer's supported range.
        const effectiveHeartbeatIntervalMs = Number.isInteger(intervalMs) && intervalMs >= 1 && intervalMs <= 2_147_483_647
            ? intervalMs
            : WEBSOCKET_HEARTBEAT_INTERVAL_MS;

        heartbeatInterval = setInterval(() => {
            if (!wssInstance || isDraining) return;

            let pingedClientCount = 0;
            let terminatedClientCount = 0;
            wssInstance.clients.forEach(client => {
                if (client.readyState !== WebSocket.OPEN) return;

                if (client.isAlive !== false) {
                    client.isAlive = false;
                    try {
                        client.ping();
                        pingedClientCount++;
                        return;
                    } catch (error) {
                        console.warn(`[WebSocketServer] Heartbeat ping failed for client ${client.clientId || 'unknown'}: ${error.message}`);
                    }
                } else {
                    writeLog(`Client ${client.clientId || 'unknown'} (${client.clientType || 'unknown'}) missed heartbeat response; terminating stale connection.`);
                }

                try {
                    client.terminate();
                    terminatedClientCount++;
                } catch (error) {
                    console.warn(`[WebSocketServer] Failed to terminate stale client ${client.clientId || 'unknown'}: ${error.message}`);
                }
            });

            if (serverConfig.debugMode && (pingedClientCount > 0 || terminatedClientCount > 0)) {
                console.log(`[WebSocketServer] Heartbeat sweep: pinged=${pingedClientCount}, terminated=${terminatedClientCount}.`);
            }
        }, effectiveHeartbeatIntervalMs);
        heartbeatInterval.unref();

        console.log(`[WebSocketServer] Protocol heartbeat enabled (interval: ${effectiveHeartbeatIntervalMs / 1000}s).`);
    }

    if (serverConfig.debugMode) {
        console.log(`[WebSocketServer] Initialized. Waiting for HTTP server upgrades.`);
    }
}

// 广播给所有已连接且认证的客户端，或者根据 clientType 筛选
function broadcast(data, targetClientType = null, abortController = null) {
    // 新增：检查中止信号，如果请求已被中止，则跳过广播
    if (abortController && abortController.signal && abortController.signal.aborted) {
        if (serverConfig.debugMode) {
            writeLog(`[Abort Check] Broadcast skipped due to aborted request.`);
        }
        return;
    }
    
    if (!wssInstance) return;

    // VCPLog 通道:进入离线补发缓存(只对 targetClientType === 'VCPLog' 的广播缓存,
    //              其它通道维持原行为不变,避免影响 VCPInfo / 通用广播)
    let cacheEntryId = null;
    if (targetClientType === 'VCPLog' && data && typeof data === 'object') {
        try {
            const entry = vcpLogReplayManager.enqueue(data);
            cacheEntryId = entry ? entry.id : null;
        } catch (e) {
            console.error('[WebSocketServer] vcpLogReplayManager.enqueue failed:', e.message);
        }
    }

    const messageString = JSON.stringify(data);
    
    const clientsToBroadcast = new Map([
       ...clients,
       ...Array.from(distributedServers.values()).map(ds => [ds.ws.clientId, ds.ws])
   ]);

    clientsToBroadcast.forEach(clientWs => {
        if (clientWs.readyState === WebSocket.OPEN) {
            if (targetClientType === null || clientWs.clientType === targetClientType) {
                try {
                    clientWs.send(messageString);
                    // 投递成功 → 记入对应设备的 deliveredIds
                    if (cacheEntryId && clientWs.clientType === 'VCPLog' && clientWs.vcpLogDeviceKey) {
                        vcpLogReplayManager.recordDelivered(clientWs.vcpLogDeviceKey, cacheEntryId);
                    }
                } catch (sendErr) {
                    if (serverConfig.debugMode) {
                        console.warn(`[WebSocketServer] broadcast send failed to ${clientWs.clientId}: ${sendErr.message}`);
                    }
                }
            }
        }
    });
    writeLog(`Broadcasted (Target: ${targetClientType || 'All'}): ${messageString.substring(0, 200)}...`);
}

// 新增：专门广播给 VCPInfo 客户端
function broadcastVCPInfo(data) {
    broadcast(data, 'VCPInfo');
}

// 发送给特定客户端
function sendMessageToClient(clientId, data) {
   // Check all client maps
   const clientWs = clients.get(clientId) ||
                    (Array.from(distributedServers.values()).find(ds => ds.ws.clientId === clientId) || {}).ws ||
                    chromeObserverClients.get(clientId) ||
                    chromeControlClients.get(clientId);

    if (clientWs && clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(data));
        writeLog(`Sent message to client ${clientId}: ${JSON.stringify(data)}`);
        return true;
    }
    writeLog(`Failed to send message to client ${clientId}: Not found or not open.`);
    return false;
}

async function beginDrain() {
    if (isDraining) {
        return;
    }

    isDraining = true;

    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }

    writeLog('WebSocketServer entered draining mode.');

    if (attachedHttpServer && upgradeHandler) {
        attachedHttpServer.off('upgrade', upgradeHandler);
        writeLog('WebSocket upgrade handler detached from HTTP server.');
    }
}

function shutdown() {
    if (shutdownPromise) {
        return shutdownPromise;
    }

    shutdownPromise = (async () => {
        if (serverConfig.debugMode) {
            console.log('[WebSocketServer] Shutting down...');
        }

        await beginDrain();

        if (wssInstance) {
            await new Promise((resolve) => {
                try {
                    wssInstance.clients.forEach(client => {
                        try {
                            client.close();
                        } catch (e) {
                            // ignore
                        }
                    });

                    wssInstance.close(() => {
                        if (serverConfig.debugMode) {
                            console.log('[WebSocketServer] Server closed.');
                        }
                        resolve();
                    });
                } catch (error) {
                    console.error('[WebSocketServer] Error during shutdown:', error);
                    resolve();
                }
            });
        }

        writeLog('WebSocketServer shutdown.');
    })();

    return shutdownPromise;
}

// --- 新增分布式服务器相关函数 ---

function setPluginManager(pm) {
    pluginManager = pm;
    if (serverConfig.debugMode) console.log('[WebSocketServer] PluginManager instance has been set.');
}

async function handleDistributedServerMessage(serverId, message) {
    if (!pluginManager) {
        console.error('[WebSocketServer] PluginManager not set, cannot handle distributed server message.');
        return;
    }
    if (!message || typeof message.type !== 'string') return;
    switch (message.type) {
        case 'register_tools':
            const serverEntry = distributedServers.get(serverId);
            if (serverEntry && message.data && Array.isArray(message.data.tools)) {
                // 过滤掉内部工具，不让它们显示在插件列表中
                const externalTools = message.data.tools.filter(t => t.name !== 'internal_request_file');
                if (message.data.serverName) {
                    serverEntry.serverName = message.data.serverName;
                }
                const registered = pluginManager.registerDistributedTools(serverId, externalTools, serverEntry.serverName || null);
                // A registration replaces this connection's entire tool set, including removals.
                serverEntry.toolManifests = new Map((registered || []).map(tool => [tool.name, tool]));
                serverEntry.tools = externalTools.map(t => t.name);
                serverEntry.capabilities = message.data.capabilities && typeof message.data.capabilities === 'object'
                    ? { ...message.data.capabilities }
                    : {};
                serverEntry.nodeMetadata = normalizeNodeMetadata(message.data.nodeMetadata);
                serverEntry.lastSeenAt = formatDateTimeForConfiguredTimezone();
                distributedServers.set(serverId, serverEntry);
                const build = serverEntry.nodeMetadata;
                writeLog(`Registered ${externalTools.length} external tools from server ${serverId}${serverEntry.serverName ? ` (${serverEntry.serverName})` : ''}${build ? ` [${build.appMode || 'unknown'} ${build.appVersion}]` : ''}.`);
            }
            break;
       case 'report_ip':
           const serverInfo = distributedServers.get(serverId);
           if (serverInfo && message.data) {
               const ipData = {
                   localIPs: message.data.localIPs || [],
                   publicIP: message.data.publicIP || null,
                   serverName: message.data.serverName || serverInfo.serverName || serverId
               };
               distributedServerIPs.set(serverId, ipData);
               
               // 将 serverName 和 IP 信息也存储在主连接对象中，以便通过名字查找和提示词快照读取
               serverInfo.serverName = ipData.serverName;
               serverInfo.ips = {
                   localIPs: ipData.localIPs,
                   publicIP: ipData.publicIP
               };
               serverInfo.lastSeenAt = formatDateTimeForConfiguredTimezone();
               distributedServers.set(serverId, serverInfo);
               if (typeof pluginManager.recordDistributedServerIpReport === 'function') {
                   pluginManager.recordDistributedServerIpReport(serverId, ipData);
               }

               // 强制日志记录，无论debug模式如何
               console.log(`[IP Tracker] Received IP report from Distributed Server '${ipData.serverName}': Local IPs: [${ipData.localIPs.join(', ')}], Public IP: [${ipData.publicIP || 'N/A'}]`);
           }
           break;
        case 'update_static_placeholders':
            // 新增：处理分布式服务器发送的静态占位符更新
            if (message.data && message.data.placeholders) {
                const serverName = message.data.serverName || serverId;
                const placeholders = message.data.placeholders;
                
                if (serverConfig.debugMode) {
                    console.log(`[WebSocketServer] Received static placeholder update from ${serverName} with ${Object.keys(placeholders).length} placeholders.`);
                }
                
                // 将分布式服务器的静态占位符更新推送到主服务器的插件管理器
                pluginManager.updateDistributedStaticPlaceholders(serverId, serverName, placeholders);
            }
            break;
        case 'music_playlist_update':
            try {
                const serverInfo = distributedServers.get(serverId);
                const payload = message.data;
                if (!serverInfo || !payload || typeof payload !== 'object' || Array.isArray(payload)) break;
                const shortText = (value, max) => typeof value === 'string'
                    && Buffer.byteLength(value) <= max && !/[\x00-\x1f\x7f]/.test(value) ? value : '';
                const data = {
                    serverName: shortText(payload.serverName, 128) || shortText(serverInfo.serverName, 128) || serverId,
                    tracks: payload.tracks,
                    exists: payload.exists === true,
                    playlistPath: shortText(payload.playlistPath, 1024),
                    updatedAt: shortText(payload.updatedAt, 64) || null,
                    error: payload.error ? 'remote_playlist_error' : null
                };

                if (!serverConfig.distributedMusicPlaylistSyncEnabled) {
                    if (serverInfo) {
                        serverInfo.serverName = data.serverName;
                        serverInfo.lastSeenAt = formatDateTimeForConfiguredTimezone();
                        serverInfo.musicPlaylist = {
                            exists: data.exists === true,
                            count: Array.isArray(data.tracks) ? data.tracks.length : 0,
                            playlistPath: data.playlistPath || '',
                            updatedAt: data.updatedAt || null,
                            lastSyncedAt: null,
                            syncResult: {
                                skipped: true,
                                reason: 'disabled_by_config',
                                added: 0,
                                removed: 0,
                                kept: 0,
                                desiredCount: 0
                            }
                        };
                        distributedServers.set(serverId, serverInfo);
                    }

                    if (serverConfig.debugMode) {
                        console.log(`[WebSocketServer] Distributed music playlist sync disabled by config. Received ${Array.isArray(data.tracks) ? data.tracks.length : 0} tracks from ${data.serverName}.`);
                    }
                    break;
                }

                const result = await syncDistributedMusicDiary(data, { logger: console });
                if (serverInfo) {
                    serverInfo.serverName = data.serverName;
                    serverInfo.lastSeenAt = formatDateTimeForConfiguredTimezone();
                    serverInfo.musicPlaylist = {
                        exists: data.exists === true,
                        count: Array.isArray(data.tracks) ? data.tracks.length : 0,
                        playlistPath: data.playlistPath || '',
                        updatedAt: data.updatedAt || null,
                        lastSyncedAt: formatDateTimeForConfiguredTimezone(),
                        syncResult: {
                            skipped: result.skipped,
                            reason: result.reason || null,
                            added: result.added?.length || 0,
                            removed: result.removed?.length || 0,
                            kept: result.kept?.length || 0,
                            desiredCount: result.desiredCount || 0
                        }
                    };
                    distributedServers.set(serverId, serverInfo);
                }

                if (serverConfig.debugMode) {
                    console.log(`[WebSocketServer] Music playlist sync from ${data.serverName}:`, result);
                }
            } catch (error) {
                console.error(`[WebSocketServer] Failed to sync distributed music playlist from ${serverId}:`, error);
            }
            break;
        case 'tool_result': {
            const pending = pendingToolRequests.get(message.data.requestId);
            if (!pending) break;

            // requestId 虽然随机生成，仍不能作为跨节点信任边界；只接受目标
            // serverId 返回的结果，其他节点的同 ID 消息不得完成该 Promise。
            if (pending.serverId !== serverId) {
                console.warn(`[WebSocketServer] Ignoring tool_result for ${message.data.requestId} from non-target server ${serverId}; expected ${pending.serverId}.`);
                break;
            }

            clearTimeout(pending.timeout);
            // Audit-only wire metadata. Never inspect user-visible result text.
            if (pending.toolName === 'PowerShellExecutor') {
                const allowed = message.data.status === 'success'
                    ? ['backgrounded_on_sync_timeout', 'backgrounded_explicit']
                    : ['terminal_queue_timeout', 'terminal_queue_full', 'terminal_blocked'];
                if (allowed.includes(message.data.outcomeCode)) pending.onOutcome?.(message.data.outcomeCode);
            }
            if (message.data.status === 'success') {
                pending.resolve(message.data.result);
            } else {
                pending.reject(new Error(message.data.error || 'Distributed tool execution failed.'));
            }
            pendingToolRequests.delete(message.data.requestId);
            break;
        }
        case 'plugin_callback_forward':
            await handleDistributedPluginCallback(serverId, message);
            break;
        default:
            writeLog(`Unknown message type '${message.type}' from server ${serverId}.`);
    }
}

function sendCancelToolIfSupported(pending) {
    const ws = pending.server?.ws;
    const supportsCancelTool = pending.server?.capabilities?.cancelTool === true;
    if (!supportsCancelTool || !ws || ws.readyState !== WebSocket.OPEN || pending.cancelSent) {
        return false;
    }

    try {
        ws.send(JSON.stringify({
            type: 'cancel_tool',
            data: { requestId: pending.requestId }
        }));
        pending.cancelSent = true;
        writeLog(`Sent cancel_tool for timed-out request ${pending.requestId} to server ${pending.serverId}.`);
        return true;
    } catch (error) {
        console.warn(`[WebSocketServer] Failed to send cancel_tool for ${pending.requestId}:`, error.message);
        return false;
    }
}

function rejectPendingToolRequestsForServer(serverId) {
    for (const [requestId, pending] of pendingToolRequests.entries()) {
        if (pending.serverId !== serverId) continue;

        clearTimeout(pending.timeout);
        pendingToolRequests.delete(requestId);
        pending.reject(new Error(`Distributed server ${serverId} disconnected while executing request ${requestId}.`));
    }
}

async function executeDistributedTool(serverIdOrName, toolName, toolArgs, timeout, onDispatch, onOutcome) {
    // 优先从插件 manifest 获取超时设置
    // Legacy callers pass an ID or name. A chat can pin a specific connection instead.
    const binding = typeof serverIdOrName === 'object' && serverIdOrName;
    if (binding) serverIdOrName = binding.serverId;
    const plugin = binding ? getDistributedToolManifests(serverIdOrName)?.get(toolName) : pluginManager.getPlugin(toolName);
    if (binding && (!plugin || plugin.agentCallable === false)) {
        throw new Error(`目标节点已断开或未开放工具 ${toolName}，请重新连接后重试。`);
    }
    const defaultTimeout = plugin?.communication?.timeout || 180000;
    const effectiveTimeout = timeout ?? defaultTimeout;

    let targetServerId = serverIdOrName;
    let server = distributedServers.get(serverIdOrName); // 优先尝试通过 ID 查找

    // 如果通过 ID 找不到，则遍历并尝试通过 name 查找
    if (!server && !binding) {
        for (const [candidateServerId, srv] of distributedServers.entries()) {
            if (srv.serverName === serverIdOrName) {
                targetServerId = candidateServerId;
                server = srv;
                break;
            }
        }
    }

    if (!server || server.ws.readyState !== WebSocket.OPEN) {
        throw new Error(`Distributed server ${serverIdOrName} is not connected or ready.`);
    }

    const requestId = generateClientId();
    const target = {
        serverId: targetServerId,
        serverName: typeof server.serverName === 'string' ? server.serverName.slice(0, 256) : null,
        requestId,
        ...server.nodeMetadata
    };
    const payload = {
        type: 'execute_tool',
        data: {
            requestId,
            toolName,
            toolArgs
        }
    };
    if (binding?.callbackToken) {
        if (server.capabilities?.nodeCallback === true) payload.data.callbackToken = binding.callbackToken;
        else if (server.capabilities?.aioAgentCallback === true) payload.data.aioCallbackToken = binding.callbackToken;
    }

    return new Promise((resolve, reject) => {
        const pending = {
            requestId,
            serverId: targetServerId,
            toolName, onOutcome,
            server,
            resolve,
            reject,
            timeout: null,
            cancelSent: false
        };
        pending.timeout = setTimeout(() => {
            pendingToolRequests.delete(requestId);
            sendCancelToolIfSupported(pending);
            reject(Object.assign(new Error(`Request to distributed tool ${toolName} on server ${serverIdOrName} timed out after ${effectiveTimeout / 1000}s.`), { code: 'DISTRIBUTED_TOOL_TIMEOUT' }));
        }, effectiveTimeout);

        pendingToolRequests.set(requestId, pending);

        try {
            server.ws.send(JSON.stringify(payload));
        } catch (error) {
            clearTimeout(pending.timeout);
            pendingToolRequests.delete(requestId);
            reject(error);
            return;
        }
        onDispatch?.(target);
        writeLog(`Sent tool execution request ${requestId} for ${toolName} to server ${target.serverId}.`);
    });
}

function normalizeIpForLookup(ip) {
    if (typeof ip !== 'string') return ip;
    const trimmed = ip.trim();
    const v4 = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
    return v4 === '::1' ? '127.0.0.1' : v4;
}

// 按节点 report_ip 自报的 publicIP / localIPs 查找所有当前处于 OPEN 状态的节点 serverId（最新连接排最前）
function findServersByReportedIp(ip) {
    const normalizedIp = normalizeIpForLookup(ip);
    if (!normalizedIp) return [];
    const list = [];
    for (const [serverId, ipInfo] of distributedServerIPs.entries()) {
        const serverEntry = distributedServers.get(serverId);
        if (!serverEntry || !serverEntry.ws || serverEntry.ws.readyState !== WebSocket.OPEN) {
            continue;
        }
        const publicMatched = ipInfo.publicIP && (
            ipInfo.publicIP === ip ||
            normalizeIpForLookup(ipInfo.publicIP) === normalizedIp
        );
        const localMatched = Array.isArray(ipInfo.localIPs) && ipInfo.localIPs.some(
            candidate => candidate === ip || normalizeIpForLookup(candidate) === normalizedIp
        );
        if (publicMatched || localMatched) {
            list.push(serverId);
        }
    }
    return list.reverse();
}

function hasDuplicateOpenServerName(targetName) {
    if (!targetName) return false;
    let count = 0;
    for (const [, info] of distributedServers.entries()) {
        if (info.ws && info.ws.readyState === WebSocket.OPEN && info.serverName === targetName) {
            count++;
            if (count > 1) return true;
        }
    }
    return false;
}

function findServerByIp(ip) {
    const byReported = findServersByReportedIp(ip);
    if (byReported.length === 1) {
        const matchedServerId = byReported[0];
        const ipInfo = distributedServerIPs.get(matchedServerId) || {};
        const candidateName = ipInfo.serverName || distributedServers.get(matchedServerId)?.serverName;
        // 若存在多台在线客户端共用同一默认 serverName，返回唯一 serverId 以防 executeDistributedTool 按名错打到第一台节点
        if (candidateName && !hasDuplicateOpenServerName(candidateName)) {
            return candidateName;
        }
        return matchedServerId;
    }
    if (byReported.length > 1) {
        return null;
    }
    // 经 FRP/SSH 隧道或本地反代接入时请求来源为 127.0.0.1 等地址（reportIPAddress 跳过 internal）；
    // 退一步比对节点 WebSocket 连接来源 IP，在唯一在线节点匹配时直接采用，使跨设备任意文件操作畅通无阻。
    const byConnection = findServersByConnectionIp(ip);
    if (byConnection.length === 1) {
        return byConnection[0];
    }
    return null;
}

// 按节点 WebSocket 连接的真实来源 IP 找已连接的节点（最近连接排最前，减少重连半开旧连接带来的超时等待）
function findServersByConnectionIp(ip) {
    const normalizedIp = normalizeIpForLookup(ip);
    if (!normalizedIp) return [];
    const list = [];
    for (const [serverId, info] of distributedServers.entries()) {
        if (
            info.ws &&
            info.ws.readyState === WebSocket.OPEN &&
            normalizeIpForLookup(info.ws.clientIp) === normalizedIp
        ) {
            list.push(serverId);
        }
    }
    return list.reverse();
}

function getDistributedToolManifests(serverId) {
    const server = distributedServers.get(serverId);
    return server?.ws.readyState === WebSocket.OPEN ? server.toolManifests : undefined;
}

function getDistributedServerSnapshot() {
    return Array.from(distributedServers.entries()).map(([serverId, serverInfo]) => {
        const ipInfo = distributedServerIPs.get(serverId) || {};
        const localIPs = Array.isArray(ipInfo.localIPs)
            ? ipInfo.localIPs
            : (Array.isArray(serverInfo.ips?.localIPs) ? serverInfo.ips.localIPs : []);

        return {
            serverId,
            clientId: serverInfo.ws?.clientId || null,
            serverName: serverInfo.serverName || ipInfo.serverName || serverId,
            localIPs,
            publicIP: ipInfo.publicIP ?? serverInfo.ips?.publicIP ?? null,
            tools: Array.isArray(serverInfo.tools) ? [...serverInfo.tools] : [],
            capabilities: { ...(serverInfo.capabilities || {}) },
            connected: serverInfo.ws?.readyState === WebSocket.OPEN,
            connectedAt: serverInfo.connectedAt || null,
            lastSeenAt: serverInfo.lastSeenAt || null
        };
    });
}

function formatDistributedServerListForPrompt() {
    const servers = getDistributedServerSnapshot()
        .filter(server => server.connected)
        .sort((a, b) => String(a.serverName).localeCompare(String(b.serverName), 'zh-CN'));

    if (servers.length === 0) {
        return [
            '[VCP Distributed Server List]',
            '当前没有已连接的 VCP 分布式服务器。'
        ].join('\n');
    }

    const lines = [
        '[VCP Distributed Server List]',
        `当前已连接 ${servers.length} 个 VCP 分布式服务器。`,
        '说明：serverId 可用于精确定位分布式节点；serverName 是节点自报名称；IP 信息来自节点最近一次上报。'
    ];

    for (const server of servers) {
        lines.push(
            [
                `- serverName: ${server.serverName}`,
                `  serverId: ${server.serverId}`,
                `  clientId: ${server.clientId || 'unknown'}`,
                `  publicIP: ${server.publicIP || 'N/A'}`,
                `  localIPs: ${server.localIPs.length > 0 ? server.localIPs.join(', ') : 'N/A'}`,
                `  connectedAt: ${server.connectedAt || 'unknown'}`,
                `  lastSeenAt: ${server.lastSeenAt || 'unknown'}`
            ].join('\n')
        );
    }

    return lines.join('\n');
}

// 新增：专门广播给管理面板
function broadcastToAdminPanel(data) {
    if (!wssInstance) return;
    const messageString = JSON.stringify(data);
    
    adminPanelClients.forEach(clientWs => {
        if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(messageString);
        }
    });
    console.log(`[WebSocketServer] Broadcasted to ${adminPanelClients.size} Admin Panel clients.`);
    if (serverConfig.debugMode) {
        writeLog(`Broadcasted to Admin Panel: ${messageString.substring(0, 200)}...`);
    }
}

module.exports = {
    initialize,
    beginDrain,
    setPluginManager,
    broadcast,
    broadcastVCPInfo, // 导出新的广播函数
    broadcastToAdminPanel, // 导出给管理面板的广播函数
    sendMessageToClient,
    executeDistributedTool,
    handleDistributedServerMessage,
    findServerByIp,
    findServersByReportedIp,
    findServersByConnectionIp,
    getDistributedServerSnapshot,
    getDistributedToolManifests,
    formatDistributedServerListForPrompt,
    shutdown,
    // 暴露给 PluginManager,在审核响应到达时清除对应缓存
    cancelVcpLogApprovalCache: (requestId) => vcpLogReplayManager.cancelApprovalCache(requestId),
    getVcpLogReplayStats: () => vcpLogReplayManager.getStats(),
    // Narrow test hooks for deterministic lifecycle tests; not used by production callers.
    __testing: {
        distributedServers,
        pendingToolRequests,
        sendCancelToolIfSupported,
        rejectPendingToolRequestsForServer
    }
};