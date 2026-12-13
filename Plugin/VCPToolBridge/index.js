// Plugin/VCPToolBridge/index.js
const { normalizeHumanToolRequest } = require('../../modules/humanToolRequest');

class VCPToolBridge {
    constructor() {
        this.pluginManager = null;
        this.wss = null;
        this.config = {};
        this.debugMode = false;
        this.isHooked = false;
        this.taskToClientMap = new Map(); // taskId -> originating socket/request, or unresolved collision
    }

    /**
     * 初始化插件，接收 PluginManager 注入
     */
    async initialize(config, dependencies) {
        this.config = config;
        this.debugMode = config.DebugMode === true;
        this.log = dependencies.vcpLogFunctions || { pushVcpLog: () => { }, pushVcpInfo: () => { } };

        // 拿到核心 PluginManager 实例
        try {
            this.pluginManager = require('../../Plugin.js');
            this.setupEventListeners();
        } catch (e) {
            console.error('[VCPToolBridge] Failed to load PluginManager for event listening:', e.message);
        }

        if (this.debugMode) console.log('[VCPToolBridge] Initialized with Event Listeners.');
    }

    /**
     * 设置核心事件监听
     */
    setupEventListeners() {
        if (!this.pluginManager) return;

        // 1. 监听进度日志 (vcp_log / vcp_info)
        const forwardLog = (type, data) => {
            if (this.config.Bridge_Enabled === false) return;
            
            const taskId = data.job_id || data.taskId;
            const serverId = this.taskToClientMap.get(taskId)?.serverId;
            
            if (serverId && this.wss) {
                if (this.debugMode) console.log(`[VCPToolBridge] 📡 Forwarding ${type} for task ${taskId} to ${serverId}`);
                this.wss.sendMessageToClient(serverId.replace('dist-', ''), {
                    type: 'vcp_tool_status',
                    data: {
                        ...data,
                        bridgeType: type
                    }
                });
            }
        };

        this.pluginManager.on('vcp_log', (data) => forwardLog('log', data));
        this.pluginManager.on('vcp_info', (data) => forwardLog('info', data));

        // 2. 监听异步回调结果 (plugin_async_callback)
        this.pluginManager.on('plugin_async_callback', (info) => {
            if (this.config.Bridge_Enabled === false) return;

            const { taskId, data } = info;
            const owner = this.taskToClientMap.get(taskId);
            if (!owner) return;
            if (owner.collisions) {
                if (--owner.collisions === 0) this.taskToClientMap.delete(taskId);
                return;
            }
            const { serverId } = owner;

            if (serverId && this.wss) {
                if (this.debugMode) console.log(`[VCPToolBridge] ✅ Forwarding async result for task ${taskId} to ${serverId}`);
                this.wss.sendMessageToClient(serverId.replace('dist-', ''), {
                    type: 'vcp_tool_result',
                    data: {
                        requestId: taskId, // 客户端用异步任务 ID 关联最终回执
                        status: 'success',
                        result: data
                    }
                });
                
                // 任务完成，清理映射
                this.taskToClientMap.delete(taskId);
            }
        });
    }

    /**
     * 注册 API 路由，这是拿到 WebSocketServer 实例的最佳时机
     */
    registerApiRoutes(router, config, projectBasePath, wss) {
        this.wss = wss;
        this.config = { ...this.config, ...config }; // 合并配置

        if (!this.wss) {
            console.error('[VCPToolBridge] WebSocketServer instance is missing in registerApiRoutes.');
            return;
        }

        // 核心：执行 Monkey Patch
        this.applyMonkeyPatch();

        // 提供一个简单的状态查询接口
        router.get('/status', (req, res) => {
            res.json({
                status: 'active',
                hooked: this.isHooked,
                bridgeEnabled: this.config.Bridge_Enabled !== false
            });
        });

        if (this.debugMode) console.log('[VCPToolBridge] API routes registered and Monkey Patch applied.');
    }

    /**
     * 劫持 WebSocketServer 的消息处理逻辑
     */
    applyMonkeyPatch() {
        if (this.isHooked) return;

        const self = this;
        const wss = this.wss;

        // 1. 尝试获取 PluginManager 的引用
        let pluginManager;
        try {
            pluginManager = require('../../Plugin.js');
        } catch (e) {
            console.error('[VCPToolBridge] Error requiring Plugin.js:', e.message);
        }

        if (!pluginManager) {
            console.error('[VCPToolBridge] Could not obtain PluginManager instance.');
            return;
        }

        // 2. 劫持 handleDistributedServerMessage
        const originalHandler = wss.handleDistributedServerMessage;

        if (typeof originalHandler !== 'function') {
            console.error('[VCPToolBridge] WebSocketServer.handleDistributedServerMessage is not a function. Hook failed.');
            return;
        }

        // 替换原始处理器
        wss.handleDistributedServerMessage = async function (serverId, message) {
            if (self.config.Bridge_Enabled === false) {
                return originalHandler.call(wss, serverId, message);
            }

            try {
                if (self.debugMode) console.log(`[VCPToolBridge] Intercepted message type: ${message.type} from ${serverId}`);

                switch (message.type) {
                    case 'get_vcp_manifests':
                        await self.handleGetManifests(serverId, message, pluginManager);
                        return; // 拦截

                    case 'execute_vcp_tool':
                        await self.handleExecuteTool(serverId, message, pluginManager);
                        return; // 拦截
                }
            } catch (err) {
                console.error(`[VCPToolBridge] Error handling bridged message ${message.type}:`, err);
            }

            return originalHandler.call(wss, serverId, message);
        };

        this.isHooked = true;
        console.log('[VCPToolBridge] 🛡️ Monkey Patch successful: VCP Tool Bridge is now active.');
    }

    /**
     * 清单同步和实际调用共用同一份本地插件筛选规则。
     */
    canExport(name, plugin) {
        if (!plugin || plugin.isDistributed || !plugin.capabilities?.invocationCommands?.length) return false;
        const excluded = (this.config.Excluded_Tools || '').split(',').map(item => item.trim());
        const keywords = (this.config.Excluded_Display_Keywords || '').split(',')
            .map(item => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
        return !excluded.includes(name) && !keywords.some(keyword => plugin.displayName?.includes(keyword));
    }

    trackTask(taskId, serverId, requestId) {
        if (typeof taskId !== 'string' || taskId.length > 256) throw new Error('无效的异步任务 ID');
        const previous = this.taskToClientMap.get(taskId);
        if (!previous) {
            this.taskToClientMap.set(taskId, { serverId, requestId });
            return;
        }
        // A callback only has a task ID. Fail both waiters and discard ambiguous callbacks.
        const error = 'VCP 异步任务 ID 重复，无法确定结果归属';
        this.taskToClientMap.set(taskId, { collisions: (previous.collisions || 1) + 1 });
        if (previous.serverId) {
            this.wss.sendMessageToClient(previous.serverId.replace('dist-', ''), {
                type: 'vcp_tool_result', data: { requestId: previous.requestId, status: 'error', error }
            });
        }
        throw new Error(error);
    }

    async handleGetManifests(serverId, message, pluginManager) {
        const requestId = message.data?.requestId;
        if (this.debugMode) console.log(`[VCPToolBridge] 📤 Exporting manifests to server: ${serverId} (Req: ${requestId})`);

        const exportablePlugins = [];
        for (const [name, plugin] of pluginManager.plugins.entries()) {
            if (this.canExport(name, plugin)) {
                const timeout = plugin.communication?.timeout;
                exportablePlugins.push({
                    name: plugin.name,
                    ...(plugin.agentCallable === false ? { agentCallable: false } : {}),
                    displayName: plugin.displayName || plugin.name,
                    description: plugin.description || "",
                    version: plugin.version || "1.0.0",
                    pluginType: plugin.pluginType,
                    ...(Number.isSafeInteger(timeout) && timeout > 0 ? { communication: { timeout } } : {}),
                    capabilities: {
                        invocationCommands: plugin.capabilities.invocationCommands,
                        ...(name === 'VCPContextBridge' && pluginManager.getServiceModule?.(name)?.listMacros
                            ? { contextMacros: pluginManager.getServiceModule(name).listMacros() } : {})
                    }
                });
            }
        }

        this.wss.sendMessageToClient(serverId.replace('dist-', ''), {
            type: 'vcp_manifest_response',
            data: {
                requestId,
                plugins: exportablePlugins,
                features: ['functionCall'],
                vcpVersion: '1.0.0'
            }
        });
    }

    /**
     * 处理远程执行请求
     */
    async handleExecuteTool(serverId, message, pluginManager) {
        const { requestId } = message.data;
        try {
            // Reuse HumanTool's single-call JSON syntax on the existing distributed channel.
            let { toolName, toolArgs } = message.data;
            if (Object.hasOwn(message.data, 'call')) {
                if (Object.hasOwn(message.data, 'toolName') || Object.hasOwn(message.data, 'toolArgs')) {
                    throw new Error('Ambiguous bridge call: use call or toolName/toolArgs.');
                }
                const parsed = normalizeHumanToolRequest(message.data.call, true);
                if (parsed.error) throw new Error(parsed.error);
                toolName = parsed.name;
                toolArgs = parsed.args;
            }
            if (!this.canExport(toolName, pluginManager.plugins.get(toolName)) ||
                toolName.includes('#') || Object.hasOwn(toolArgs || {}, '_target_device')) {
                throw new Error('工具未开放本地桥接调用');
            }
            if (this.debugMode) console.log(`[VCPToolBridge] ⚡ Executing bridged tool: ${toolName} (Req: ${requestId})`);
            const result = await pluginManager.processToolCall(toolName, toolArgs, null, null, { fromToolBridge: true });

            // 如果是异步任务（返回了 taskId），记录映射关系
            // 这样当 vcp_log 或 plugin_async_callback 事件触发时，我们知道发回给谁
            if (result && result.taskId) {
                if (this.debugMode) console.log(`[VCPToolBridge] 📝 Registered async task mapping: ${result.taskId} -> ${serverId}`);
                this.trackTask(result.taskId, serverId, requestId);
            }

            this.wss.sendMessageToClient(serverId.replace('dist-', ''), {
                type: 'vcp_tool_result',
                data: {
                    requestId,
                    status: 'success',
                    result: result
                }
            });
        } catch (error) {
            let errorMsg = error.message;
            try {
                const parsed = JSON.parse(error.message);
                errorMsg = parsed.plugin_error || parsed.plugin_execution_error || error.message;
            } catch (e) { }

            this.wss.sendMessageToClient(serverId.replace('dist-', ''), {
                type: 'vcp_tool_result',
                data: {
                    requestId,
                    status: 'error',
                    error: errorMsg
                }
            });
        }
    }

    /**
     * 实现 VCP 工具调用接口 (GetStatus)
     */
    async processToolCall(args) {
        if (args.command === 'GetStatus') {
            return {
                status: 'running',
                hooked: this.isHooked,
                config: this.config
            };
        }
        throw new Error(`Unknown command: ${args.command}`);
    }

    /**
     * 插件关闭时清理
     */
    shutdown() {
        if (this.debugMode) console.log('[VCPToolBridge] Shutting down...');
    }
}

module.exports = new VCPToolBridge();