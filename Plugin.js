// Plugin.js
const fs = require('fs').promises;
const fsSync = require('fs');
const EventEmitter = require('events');
const path = require('path');
const { spawn } = require('child_process');
const schedule = require('node-schedule');
const dotenv = require('dotenv'); // Ensures dotenv is available
const FileFetcherServer = require('./FileFetcherServer.js');
const express = require('express'); // For plugin API routing
const chokidar = require('chokidar');
const { getAuthCode } = require('./modules/captchaDecoder'); // 导入统一的解码函数
const ToolApprovalManager = require('./modules/toolApprovalManager');
const jevToolReview = require('./modules/jevToolReview');
const { hasFoldMarkers, buildDynamicFoldObject } = require('./modules/foldProtocol');
const { sanitizeToolResult } = require('./modules/toolResultPrivacyGuard');
const toolCallRecordStore = require('./modules/toolCallRecordStore');
const humanScope = require('./modules/humanScope');
const { assertToolArgsWithinLimit } = require('./modules/payloadLimits');
const { referencesVault } = require('./modules/protectedToolArgs');
const trust = require('./modules/trustRuntime');
const { issueCallbackToken } = require('./modules/pluginCallbackCredential');
const CORE_API_CONFIG_CONSUMERS = new Set(['AgentAssistant', 'AgentDream', 'OneRing', 'VCPBridgeServer', 'VCPTimeLine']);

function addTrustedStdioUpstream(plugin, env) {
    if (plugin.pluginType !== 'synchronous' || plugin.communication?.protocol !== 'stdio') return;
    const schema = plugin.configSchema;
    if (!schema || !['API_URL', 'API_Key'].every(key => Object.hasOwn(schema, key))) return;

    // A manifest can request the fields but cannot grant itself access.
    const allowed = (process.env.VCP_SYNC_UPSTREAM_PLUGINS || '').split(',').map(name => name.trim());
    if (!plugin.name || !plugin.basePath || path.basename(plugin.basePath) !== plugin.name || !allowed.includes(plugin.name)) return;

    // Treat URL and key as a pair, including case variants on Windows.
    if (Object.entries(env).some(([key, value]) =>
        /^(?:API_URL|API_KEY)$/i.test(key) && typeof value === 'string' && value.trim())) return;

    const { apiUrl, apiKey } = trust.upstream();
    if (!apiUrl || !apiKey) return;
    for (const key of Object.keys(env)) {
        if (/^(?:API_URL|API_KEY)$/i.test(key)) delete env[key];
    }
    env.API_URL = apiUrl;
    env.API_Key = apiKey;
}

function stripTcrAssetEnv(env) {
    for (const key of Object.keys(env)) {
        if (key.toUpperCase() === 'TCR_ASSET_HMAC_KEY') {
            delete env[key];
        }
    }
}
const { ToolLifecycleVcpInfo } = require('./modules/toolLifecycleVcpInfo');
const {
    createDefaultDependencyBridgeRegistry,
    createDefaultExecutionBridgeRegistry
} = require('./modules/pluginBridgeRegistry');
const jevThirdPartyRegistry = require('./modules/jevThirdPartyRegistry');
const {
    resolveRouteContract,
    compileInfPlugin,
    compileInfCatalog
} = require('./modules/manifestContractCompiler');

const PLUGIN_DIR = path.join(__dirname, 'Plugin');
const manifestFileName = 'plugin-manifest.json';
const PREPROCESSOR_ORDER_FILE = path.join(__dirname, 'preprocessor_order.json');
const STATIC_PLACEHOLDER_INJECTION_STAGE = '$StaticPlaceholderInjection';
const PREPROCESSOR_VIRTUAL_STAGES = Object.freeze({
    [STATIC_PLACEHOLDER_INJECTION_STAGE]: {
        name: STATIC_PLACEHOLDER_INJECTION_STAGE,
        kind: 'stage',
        displayName: '静态/混合插件占位符注入',
        description: '在此位置注入静态、混合及分布式插件上报的系统提示词占位符内容。可拖动以隔离动态网页文本与前置捕获指令。'
    }
});
const SSH_MANAGER_ENV_PLUGIN_ALLOWLIST = new Set([
    'LinuxShellExecutor',
    'LinuxLogMonitor'
]);
const LOG_MONITOR_ENV_PLUGIN_ALLOWLIST = new Set([
    'LinuxLogMonitor'
]);
const EMBEDDED_FILE_URL_REGEX = /file:\/\/[^\s"'()\]\}\>，。？！）\r\n]+/g;

function getFormattedLocalTimestamp() {
    const date = new Date();
    const year = date.getFullYear();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const day = date.getDate().toString().padStart(2, '0');
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    const seconds = date.getSeconds().toString().padStart(2, '0');
    const milliseconds = date.getMilliseconds().toString().padStart(3, '0');
    const timezoneOffsetMinutes = date.getTimezoneOffset();
    const offsetSign = timezoneOffsetMinutes > 0 ? '-' : '+';
    const offsetHours = Math.abs(Math.floor(timezoneOffsetMinutes / 60)).toString().padStart(2, '0');
    const offsetMinutes = Math.abs(timezoneOffsetMinutes % 60).toString().padStart(2, '0');
    return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}.${milliseconds}${offsetSign}${offsetHours}:${offsetMinutes}`;
}

function getCaseInsensitiveToolArg(toolArgs, ...candidateNames) {
    if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        return undefined;
    }

    for (const name of candidateNames) {
        if (Object.prototype.hasOwnProperty.call(toolArgs, name) && toolArgs[name] !== undefined) {
            return toolArgs[name];
        }
    }

    const normalizedNames = candidateNames.map(name => String(name).toLowerCase());
    for (const [key, value] of Object.entries(toolArgs)) {
        if (value !== undefined && normalizedNames.includes(key.toLowerCase())) {
            return value;
        }
    }

    return undefined;
}

function buildToolChangePreview(toolArgs) {
    // 新字段优先；旧字段及任意键名大小写均兼容，让旧 Agent 提示词也能获得审核 diff。
    const target = getCaseInsensitiveToolArg(toolArgs, 'target', 'searchString');
    const replace = getCaseInsensitiveToolArg(toolArgs, 'replace', 'replaceString');

    if (typeof target !== 'string' || typeof replace !== 'string') {
        return null;
    }

    return { target, replace };
}

function filterFuzzyDiff(resultObj, timestamp) {
    if (
        resultObj &&
        typeof resultObj === 'object' &&
        resultObj.fuzzyDiff &&
        typeof resultObj.fuzzyDiff === 'object'
    ) {
        const { candidateFile, diff } = resultObj.fuzzyDiff;
        resultObj.fuzzyDiff = { candidateFile, diff, timestamp };
    }
}

async function resolveArgsFileUrls(obj, requestIp, debugMode = false, skipKeys = null) {
    if (!obj || typeof obj !== 'object') return;

        for (const key of Object.keys(obj)) {
        if (skipKeys?.has(key)) continue;
        const value = obj[key];
        if (typeof value === 'string') {
            if (value.startsWith('file://')) {
                if (debugMode) console.log(`[PluginManager] Intercepted file URL in args: ${value}`);
                obj[key] = await FileFetcherServer.resolveFileUrl(value, requestIp);
            } else if (value.includes('file://')) {
                const matches = value.match(EMBEDDED_FILE_URL_REGEX);
                if (!matches) continue;

                let resolvedValue = value;
                for (const matchUrl of matches) {
                    if (debugMode) console.log(`[PluginManager] Intercepted embedded file URL in args: ${matchUrl}`);
                    const resolvedUrl = await FileFetcherServer.resolveFileUrl(matchUrl, requestIp);
                    resolvedValue = resolvedValue.split(matchUrl).join(resolvedUrl);
                }
                obj[key] = resolvedValue;
            }
        } else if (value && typeof value === 'object') {
            await resolveArgsFileUrls(value, requestIp, debugMode);
        }
    }
}

class PluginManager extends EventEmitter {
    constructor() {
        super();
        this.plugins = new Map(); // 存储所有插件（本地和分布式）
        this.staticPlaceholderValues = new Map();
        this.scheduledJobs = new Map();
        this.messagePreprocessors = new Map();
        this.preprocessorOrder = []; // 新增：用于存储预处理器的最终加载顺序
        this.serviceModules = new Map();
        this.projectBasePath = null;
        this.individualPluginDescriptions = new Map(); // New map for individual descriptions
        this.individualInfDescriptions = new Map(); // 对偶紧凑 Inf 契约表（与 VCPAllTools 物理隔离）
        this.infCatalogText = '';
        this.debugMode = (process.env.DebugMode || "False").toLowerCase() === "true";
        this.webSocketServer = null; // 为 WebSocketServer 实例占位
        this.isReloading = false;
        this.reloadTimeout = null;
        this.reloadPending = false;
        this.reloadChangedPaths = new Set();
        this.pluginWatcher = null;
        this.pluginLoadPromise = null;
        this.pluginLoadRequested = false;
        this.staticPluginsInitialized = false;
        this.staticPluginSignatures = new Map();
        this.staticPluginPlaceholderKeys = new Map();
        this.vectorDBManager = null; // 修复：不再自己创建，等待注入
        this.tdbKnowledgeManager = null; // 冷知识库管理器，等待 server.js 注入
        this.toolApprovalManager = new ToolApprovalManager(path.join(__dirname, 'toolApprovalConfig.json'));
        this.pendingApprovals = new Map(); // requestId -> { resolve, reject, timeoutId }
        this.toolLifecycleVcpInfo = new ToolLifecycleVcpInfo({
            pushVcpInfo: data => this.getVCPLogFunctions().pushVcpInfo(data),
            debugMode: this.debugMode
        });
        this.dependencyBridgeRegistry = createDefaultDependencyBridgeRegistry();
        this.executionBridgeRegistry = createDefaultExecutionBridgeRegistry();
        this.jevRegistryGeneration = 0; // 防止并发重建时旧结果覆盖新结果
        this.distributedRouter = null;
    }

    registerDistributedRouter(router) {
        this.distributedRouter = router || null;
        if (this.distributedRouter && typeof this.distributedRouter.bind === 'function') {
            this.distributedRouter.bind({
                pluginManager: this,
                webSocketServer: this.webSocketServer
            });
        }
        return this.distributedRouter;
    }

    unregisterDistributedRouter(router = null) {
        if (!router || this.distributedRouter === router) {
            this.distributedRouter = null;
        }
    }

    _sanitizeToolResultForAi(result) {
        try {
            if (trust.containsVaultMarker(result)) {
                return { status: 'error', plugin_execution_error: 'Tool output blocked: protected credential material.' };
            }
        } catch {
            return { status: 'error', plugin_execution_error: 'Tool output blocked: protection check failed.' };
        }
        try {
            const privacyConfig = this.toolApprovalManager?.getPrivacyProtectionConfig
                ? this.toolApprovalManager.getPrivacyProtectionConfig()
                : { enabled: false };
            return sanitizeToolResult(result, privacyConfig);
        } catch (error) {
            console.error(`[PluginManager] Tool result privacy protection failed, returning original result to avoid breaking tool flow: ${error.message}`);
            return result;
        }
    }

    setWebSocketServer(wss) {
        this.webSocketServer = wss;
        if (this.distributedRouter && typeof this.distributedRouter.setWebSocketServer === 'function') {
            this.distributedRouter.setWebSocketServer(wss);
        }
        if (this.debugMode) console.log('[PluginManager] WebSocketServer instance has been set.');
    }

    setVectorDBManager(vdbManager) {
        this.vectorDBManager = vdbManager;
        if (this.debugMode) console.log('[PluginManager] VectorDBManager instance has been set.');
    }

    setTdbKnowledgeManager(tdbManager) {
        this.tdbKnowledgeManager = tdbManager;
        if (this.debugMode) console.log('[PluginManager] TDBKnowledgeManager instance has been set.');
    }

    async _getDecryptedAuthCode() {
        try {
            const authCodePath = path.join(__dirname, 'Plugin', 'UserAuth', 'code.bin');
            // 物理文件缺失自愈：通知 UserAuth 插件更新以同步内存占位符与磁盘文件
            if (!fsSync.existsSync(authCodePath)) {
                console.warn('[PluginManager] Plugin/UserAuth/code.bin 缺失，正在触发自愈生成...');
                const userAuthPlugin = this.plugins.get('UserAuth');
                if (userAuthPlugin) {
                    await this._updateStaticPluginValue(userAuthPlugin);
                }
            }
            // 使用正确的 getAuthCode 函数，并传递文件路径
            return await getAuthCode(authCodePath);
        } catch (error) {
            if (this.debugMode) {
                console.error('[PluginManager] Failed to read or decrypt auth code for plugin execution:', error.message);
            }
            return null; // Return null if code cannot be obtained
        }
    }

    setProjectBasePath(basePath) {
        this.projectBasePath = basePath;
        if (this.debugMode) console.log(`[PluginManager] Project base path set to: ${this.projectBasePath}`);
    }

    _resolvePluginEnvRawValue(key, pluginSpecificEnv, globalEnv) {
        const hasPluginKey = Object.prototype.hasOwnProperty.call(pluginSpecificEnv, key);
        const hasGlobalKey = Object.prototype.hasOwnProperty.call(globalEnv, key);

        if (hasPluginKey) {
            const pluginVal = pluginSpecificEnv[key];
            if (pluginVal !== undefined && pluginVal !== null && String(pluginVal).trim() !== '') {
                return { found: true, value: pluginVal };
            }
            // 插件级配置项为空白值（例如管理面板保存或示例文件残留的 KEY='' / KEY=）：
            // 若全局环境存在非空同名共享配置（如 USE_PUBLIC_URL、HTTP_PROXY、DebugMode 等），
            // 回退至全局配置，避免空字符串静默屏蔽全局值；
            // 若全局环境无该键（普通插件私有键，如 SAFETY_BYPASS_TEXT=''），
            // 保留插件显式置空值，兼容显式置空以关闭插件源码内置默认值的语义。
            if (hasGlobalKey) {
                const globalVal = globalEnv[key];
                if (globalVal !== undefined && globalVal !== null && String(globalVal).trim() !== '') {
                    return { found: true, value: globalVal };
                }
            }
            return { found: true, value: pluginVal };
        }

        if (hasGlobalKey) {
            return { found: true, value: globalEnv[key] };
        }

        return { found: false, value: undefined };
    }

    _getPluginConfig(pluginManifest) {
        const config = {};
        const globalEnv = process.env;
        const pluginSpecificEnv = pluginManifest.pluginSpecificEnvConfig || {};

        if (pluginManifest.configSchema) {
            for (const key in pluginManifest.configSchema) {
                const schemaEntry = pluginManifest.configSchema[key];
                // 兼容两种格式：对象格式 { type: "string", ... } 和简单字符串格式 "string"
                const expectedType = (typeof schemaEntry === 'object' && schemaEntry !== null)
                    ? schemaEntry.type
                    : schemaEntry;
                const resolved = this._resolvePluginEnvRawValue(key, pluginSpecificEnv, globalEnv);
                if (!resolved.found) {
                    continue;
                }
                const rawValue = resolved.value;

                let value = rawValue;
                if (expectedType === 'integer') {
                    value = parseInt(value, 10);
                    if (isNaN(value)) {
                        if (this.debugMode) console.warn(`[PluginManager] Config key '${key}' for ${pluginManifest.name} expected integer, got NaN from raw value '${rawValue}'. Using undefined.`);
                        value = undefined;
                    }
                } else if (expectedType === 'boolean') {
                    value = String(value).trim().toLowerCase() === 'true';
                }
                config[key] = value;
            }
        }

        const resolvedDebugMode = this._resolvePluginEnvRawValue('DebugMode', pluginSpecificEnv, globalEnv);
        if (resolvedDebugMode.found) {
            config.DebugMode = String(resolvedDebugMode.value).trim().toLowerCase() === 'true';
        } else if (!Object.prototype.hasOwnProperty.call(config, 'DebugMode')) {
            config.DebugMode = false;
        }
        return config;
    }

    getResolvedPluginConfigValue(pluginName, configKey) {
        const pluginManifest = this.plugins.get(pluginName);
        if (!pluginManifest) {
            return undefined;
        }
        const effectiveConfig = this._getPluginConfig(pluginManifest);
        return effectiveConfig ? effectiveConfig[configKey] : undefined;
    }

    _shouldInjectSSHManagerEnv(pluginName) {
        return SSH_MANAGER_ENV_PLUGIN_ALLOWLIST.has(pluginName);
    }

    _shouldInjectLogMonitorEnv(pluginName) {
        return LOG_MONITOR_ENV_PLUGIN_ALLOWLIST.has(pluginName);
    }

    _isLinuxShellExecutorLocalUserCommand(plugin, inputData) {
        if (!plugin || !inputData) return false;

        let args;
        try {
            args = typeof inputData === 'string' ? JSON.parse(inputData) : inputData;
        } catch (e) {
            return false;
        }

        if (!args || typeof args !== 'object' || !args.command) {
            return false;
        }

        const hostId = args.hostId;
        if (!hostId) {
            return true;
        }

        try {
            const hostsPath = path.join(plugin.basePath, 'hosts.json');
            delete require.cache[require.resolve(hostsPath)];
            const hostsConfig = require(hostsPath);
            const hostConfig = hostsConfig.hosts?.[hostId];
            return hostConfig ? hostConfig.type !== 'ssh' : hostId === 'local';
        } catch (e) {
            return hostId === 'local';
        }
    }

    _shouldInjectSSHManagerEnvForExecution(pluginName, plugin, inputData) {
        if (!this._shouldInjectSSHManagerEnv(pluginName)) {
            return false;
        }
        if (
            pluginName === 'LinuxShellExecutor' &&
            this._isLinuxShellExecutorLocalUserCommand(plugin, inputData)
        ) {
            return false;
        }
        return true;
    }

    /**
     * 跨平台进程树终止方法。
     * Windows 上 shell:true 会创建 cmd.exe 包装进程，直接 kill 只杀 cmd 不杀子进程，
     * 导致孤儿进程。此方法使用 taskkill /T /F 递归杀死整个进程树。
     * Linux/macOS 上使用负 PID 发送信号给进程组，或回退到普通 SIGKILL。
     */
    _killProcessTree(pid, pluginName) {
        if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return;
        const normalizedPid = Number(pid);

        if (process.platform === 'win32') {
            // Windows 没有 POSIX 进程组；taskkill /T 是系统原生的递归进程树终止方式。
            const killer = spawn('taskkill', ['/T', '/F', '/PID', String(normalizedPid)], {
                windowsHide: true,
                stdio: 'ignore'
            });
            killer.once('error', error => {
                console.warn(
                    `[PluginManager] taskkill failed for plugin "${pluginName}" (PID: ${normalizedPid}): ${error.message}`
                );
                try { process.kill(normalizedPid, 'SIGKILL'); } catch (_) { /* process already exited */ }
            });
            if (this.debugMode) {
                console.log(`[PluginManager] Sent taskkill /T /F /PID ${normalizedPid} for plugin "${pluginName}"`);
            }
            return;
        }

        // Linux/macOS: plugin children are spawned as detached process-group leaders.
        // Sending to a negative PID therefore terminates the shell wrapper and every descendant.
        try {
            process.kill(-normalizedPid, 'SIGKILL');
            if (this.debugMode) {
                console.log(`[PluginManager] Sent SIGKILL to process group -${normalizedPid} for plugin "${pluginName}"`);
            }
        } catch (groupError) {
            try {
                process.kill(normalizedPid, 'SIGKILL');
                if (this.debugMode) {
                    console.log(`[PluginManager] Process group kill failed; killed PID ${normalizedPid} for plugin "${pluginName}"`);
                }
            } catch (processError) {
                if (processError.code !== 'ESRCH' && this.debugMode) {
                    console.warn(
                        `[PluginManager] Failed to kill plugin "${pluginName}" (PID: ${normalizedPid}): ${processError.message}`
                    );
                }
            }
        }
    }

    async _executeStaticPluginCommand(plugin) {
        if (!plugin || plugin.pluginType !== 'static' || !plugin.entryPoint || !plugin.entryPoint.command) {
            console.error(`[PluginManager] Invalid static plugin or command for execution: ${plugin ? plugin.name : 'Unknown'}`);
            return Promise.reject(new Error(`Invalid static plugin or command for ${plugin ? plugin.name : 'Unknown'}`));
        }

        return new Promise((resolve, reject) => {
            const pluginConfig = this._getPluginConfig(plugin);
            const envForProcess = { ...process.env };
            for (const key in pluginConfig) {
                if (pluginConfig.hasOwnProperty(key) && pluginConfig[key] !== undefined) {
                    envForProcess[key] = String(pluginConfig[key]);
                }
            }
            if (this.projectBasePath) { // Add projectBasePath for static plugins too if needed
                envForProcess.PROJECT_BASE_PATH = this.projectBasePath;
            }
            // 无论系统默认 PATH 是什么，子进程优先继承运行当前 VCP 主服务的同一个 Node.js 运行时
            const currentNodeBinDir = path.dirname(process.execPath);
            envForProcess.PATH = `${currentNodeBinDir}${path.delimiter}${envForProcess.PATH || process.env.PATH || ''}`;
            stripTcrAssetEnv(envForProcess);

            const [command, ...args] = plugin.entryPoint.command.split(' ');
            const pluginProcess = spawn(command, args, {
                cwd: plugin.basePath,
                shell: true,
                env: envForProcess,
                windowsHide: true,
                detached: process.platform !== 'win32'
            });
            let output = '';
            let errorOutput = '';
            let processExited = false;
            let timedOut = false;
            const timeoutDuration = plugin.communication?.timeout || 60000; // 增加默认超时时间到 1 分钟

            const timeoutId = setTimeout(() => {
                if (!processExited) {
                    timedOut = true;
                    console.log(`[PluginManager] Static plugin "${plugin.name}" has completed its work cycle (${timeoutDuration}ms), terminating background process.`);
                    this._killProcessTree(pluginProcess.pid, plugin.name);
                    // 超时不作为错误 - static 插件完成工作周期后返回已收集的输出
                    resolve(output.trim());
                }
            }, timeoutDuration);

            pluginProcess.stdout.on('data', (data) => { output += data.toString(); });
            pluginProcess.stderr.on('data', (data) => { errorOutput += data.toString(); });

            pluginProcess.on('error', (err) => {
                processExited = true;
                clearTimeout(timeoutId);
                console.error(`[PluginManager] Failed to start static plugin ${plugin.name}: ${err.message}`);
                reject(err);
            });

            pluginProcess.on('exit', (code, signal) => {
                processExited = true;
                clearTimeout(timeoutId);
                if (timedOut) {
                    // 超时已返回收集的输出；Windows taskkill 的退出码/信号及 stderr 不代表插件崩溃。
                    return;
                }
                if (signal === 'SIGKILL' || signal === 'SIGTERM') {
                    // 被强制终止（超时），已经在 timeout 回调中 resolve 了，这里直接返回
                    return;
                }
                if (code === 1 && !output.trim() && !errorOutput.trim()) {
                    // Windows taskkill 导致的退出码 1，且无有效输出，视为超时终止
                    return;
                }
                if (code !== 0) {
                    const errMsg = `Static plugin ${plugin.name} exited with code ${code}. Stderr: ${errorOutput.trim()}`;
                    console.error(`[PluginManager] ${errMsg}`);
                    reject(new Error(errMsg));
                } else {
                    if (errorOutput.trim() && this.debugMode) {
                        console.warn(`[PluginManager] Static plugin ${plugin.name} produced stderr output: ${errorOutput.trim()}`);
                    }
                    resolve(output.trim());
                }
            });
        });
    }

    async _updateStaticPluginValue(plugin) {
        let newValue = null;
        let executionError = null;
        try {
            if (this.debugMode) console.log(`[PluginManager] Updating static plugin: ${plugin.name}`);
            newValue = await this._executeStaticPluginCommand(plugin);
        } catch (error) {
            console.error(`[PluginManager] Error executing static plugin ${plugin.name} script:`, error.message);
            executionError = error;
        }

        if (plugin.capabilities && plugin.capabilities.systemPromptPlaceholders) {
            plugin.capabilities.systemPromptPlaceholders.forEach(ph => {
                const placeholderKey = ph.placeholder;
                const currentValueEntry = this.staticPlaceholderValues.get(placeholderKey);
                const currentValue = currentValueEntry ? currentValueEntry.value : undefined;

                let parsedValue = newValue;
                if (newValue !== null) {
                    const trimmedValue = newValue.trim();
                    parsedValue = trimmedValue;

                    try {
                        // 优先兼容原有 JSON dynamic fold 协议
                        if (trimmedValue.startsWith('{')) {
                            const jsonObj = JSON.parse(trimmedValue);
                            if (jsonObj && jsonObj.vcp_dynamic_fold) {
                                parsedValue = jsonObj; // 保持对象形式以供折叠处理
                            }
                        } else if (hasFoldMarkers(trimmedValue)) {
                            // 兼容共享的文本折叠协议，支持 [===vcp_fold: x ::desc: ...===]
                            parsedValue = buildDynamicFoldObject({
                                content: trimmedValue,
                                pluginDescription: plugin.description || plugin.displayName || plugin.name,
                                strategy: 'toolbox_block_similarity'
                            });
                        }
                    } catch (e) {
                        if (hasFoldMarkers(trimmedValue)) {
                            parsedValue = buildDynamicFoldObject({
                                content: trimmedValue,
                                pluginDescription: plugin.description || plugin.displayName || plugin.name,
                                strategy: 'toolbox_block_similarity'
                            });
                        } else {
                            parsedValue = trimmedValue;
                        }
                    }
                }

                if (parsedValue !== null && parsedValue !== "") {
                    this.staticPlaceholderValues.set(placeholderKey, { value: parsedValue, serverId: 'local' });
                    if (this.debugMode) {
                        const logVal = typeof parsedValue === 'object' ? JSON.stringify(parsedValue) : parsedValue;
                        console.log(`[PluginManager] Placeholder ${placeholderKey} for ${plugin.name} updated with value: "${logVal.substring(0, 70)}..."`);
                    }
                } else if (executionError) {
                    const errorMessage = `[Error updating ${plugin.name}: ${executionError.message.substring(0, 100)}...]`;
                    if (!currentValue || (typeof currentValue === 'string' && currentValue.startsWith("[Error"))) {
                        this.staticPlaceholderValues.set(placeholderKey, { value: errorMessage, serverId: 'local' });
                        if (this.debugMode) console.warn(`[PluginManager] Placeholder ${placeholderKey} for ${plugin.name} set to error state: ${errorMessage}`);
                    } else {
                        if (this.debugMode) console.warn(`[PluginManager] Placeholder ${placeholderKey} for ${plugin.name} failed to update. Keeping stale value: "${(typeof currentValue === 'string' ? currentValue : JSON.stringify(currentValue)).substring(0, 70)}..."`);
                    }
                } else {
                    if (this.debugMode) console.warn(`[PluginManager] Static plugin ${plugin.name} produced no new output for ${placeholderKey}. Keeping stale value (if any).`);
                    if (!currentValueEntry) {
                        this.staticPlaceholderValues.set(placeholderKey, { value: `[${plugin.name} data currently unavailable]`, serverId: 'local' });
                        if (this.debugMode) console.log(`[PluginManager] Placeholder ${placeholderKey} for ${plugin.name} set to 'unavailable'.`);
                    }
                }
            });
        }
    }

    _getStaticPluginSignature(plugin) {
        return JSON.stringify({
            entryPoint: plugin.entryPoint,
            communication: plugin.communication,
            refreshIntervalCron: plugin.refreshIntervalCron || null,
            configSchema: plugin.configSchema || null,
            pluginSpecificEnvConfig: plugin.pluginSpecificEnvConfig || {},
            placeholders: plugin.capabilities?.systemPromptPlaceholders || []
        });
    }

    async initializeStaticPlugins() {
        const wasInitialized = this.staticPluginsInitialized;
        this.staticPluginsInitialized = true;
        console.log('[PluginManager] Initializing static plugins...');

        const activeStaticPluginNames = new Set();
        const activeLocalPlaceholderKeys = new Set();
        for (const plugin of this.plugins.values()) {
            if (plugin.pluginType !== 'static') continue;

            activeStaticPluginNames.add(plugin.name);
            const placeholderKeys = new Set(
                (plugin.capabilities?.systemPromptPlaceholders || [])
                    .map(placeholder => placeholder.placeholder)
                    .filter(Boolean)
            );
            this.staticPluginPlaceholderKeys.set(plugin.name, placeholderKeys);
            placeholderKeys.forEach(key => activeLocalPlaceholderKeys.add(key));

            const signature = this._getStaticPluginSignature(plugin);
            const previousSignature = this.staticPluginSignatures.get(plugin.name);
            const missingPlaceholder = Array.from(placeholderKeys).some(
                key => !this.staticPlaceholderValues.has(key)
            );
            // 物理产物缺失检测（例如切分支导致动态生成的 code.bin 被清理）
            const isMissingPhysicalArtifact = (plugin.name === 'UserAuth' && !fsSync.existsSync(path.join(__dirname, 'Plugin', 'UserAuth', 'code.bin')));
            const needsRefresh = !wasInitialized || previousSignature !== signature || missingPlaceholder || isMissingPhysicalArtifact;

            if (needsRefresh) {
                placeholderKeys.forEach(placeholderKey => {
                    if (!this.staticPlaceholderValues.has(placeholderKey)) {
                        this.staticPlaceholderValues.set(placeholderKey, {
                            value: `[${plugin.displayName} a-zheng-zai-jia-zai-zhong... ]`,
                            serverId: 'local'
                        });
                    }
                });

                this._updateStaticPluginValue(plugin).catch(err => {
                    console.error(`[PluginManager] Initial background update for ${plugin.name} failed: ${err.message}`);
                });
            }

            const existingJob = this.scheduledJobs.get(plugin.name);
            if (!plugin.refreshIntervalCron) {
                if (existingJob) existingJob.cancel();
                this.scheduledJobs.delete(plugin.name);
            } else if (needsRefresh || !existingJob) {
                if (existingJob) existingJob.cancel();
                try {
                    const job = schedule.scheduleJob(plugin.refreshIntervalCron, () => {
                        if (this.debugMode) console.log(`[PluginManager] Scheduled update for static plugin: ${plugin.name}`);
                        this._updateStaticPluginValue(plugin).catch(err => {
                            console.error(`[PluginManager] Scheduled background update for ${plugin.name} failed: ${err.message}`);
                        });
                    });
                    this.scheduledJobs.set(plugin.name, job);
                    if (this.debugMode) console.log(`[PluginManager] Scheduled ${plugin.name} with cron: ${plugin.refreshIntervalCron}`);
                } catch (error) {
                    console.error(`[PluginManager] Invalid cron string for ${plugin.name}: ${plugin.refreshIntervalCron}. Error: ${error.message}`);
                    this.scheduledJobs.delete(plugin.name);
                }
            }

            this.staticPluginSignatures.set(plugin.name, signature);
        }

        this._cancelObsoleteStaticPluginJobs(activeStaticPluginNames);

        if (this.distributedRouter && typeof this.distributedRouter.getProtectedPlaceholderKeys === 'function') {
            for (const key of this.distributedRouter.getProtectedPlaceholderKeys() || []) {
                activeLocalPlaceholderKeys.add(key);
            }
        }

        // 清理已删除插件或已删除 placeholder 声明留下的本地值；
        // 分布式值始终由 serverId 所有权管理，不受本地重载影响。
        for (const [placeholder, entry] of this.staticPlaceholderValues.entries()) {
            if (entry?.serverId === 'local' && !activeLocalPlaceholderKeys.has(placeholder)) {
                this.staticPlaceholderValues.delete(placeholder);
            }
        }

        console.log('[PluginManager] Static plugins initialization process has been started (updates will run in the background).');
    }

    _cancelObsoleteStaticPluginJobs(activeStaticPluginNames = null) {
        const activeNames = activeStaticPluginNames || new Set(
            Array.from(this.plugins.values())
                .filter(plugin => plugin.pluginType === 'static')
                .map(plugin => plugin.name)
        );

        for (const [pluginName, job] of this.scheduledJobs.entries()) {
            const plugin = this.plugins.get(pluginName);
            if (activeNames.has(pluginName) && plugin?.refreshIntervalCron) continue;
            try {
                job.cancel();
            } catch (error) {
                if (this.debugMode) {
                    console.warn(`[PluginManager] Failed to cancel obsolete static job for ${pluginName}: ${error.message}`);
                }
            }
            this.scheduledJobs.delete(pluginName);
        }

        for (const pluginName of this.staticPluginSignatures.keys()) {
            if (!activeNames.has(pluginName)) {
                this.staticPluginSignatures.delete(pluginName);
                this.staticPluginPlaceholderKeys.delete(pluginName);
            }
        }
    }

    async prewarmPythonPlugins() {
        console.log('[PluginManager] Checking for Python plugins to pre-warm...');
        if (this.plugins.has('SciCalculator')) {
            console.log('[PluginManager] SciCalculator found. Starting pre-warming of Python scientific libraries in the background.');
            try {
                const command = 'python';
                const args = ['-c', 'import sympy, scipy.stats, scipy.integrate, numpy'];
                const prewarmProcess = spawn(command, args, {
                    // 移除 shell: true
                    windowsHide: true
                });

                prewarmProcess.on('error', (err) => {
                    console.warn(`[PluginManager] Python pre-warming process failed to start. Is Python installed and in the system's PATH? Error: ${err.message}`);
                });

                prewarmProcess.stderr.on('data', (data) => {
                    console.warn(`[PluginManager] Python pre-warming process stderr: ${data.toString().trim()}`);
                });

                prewarmProcess.on('exit', (code) => {
                    if (code === 0) {
                        console.log('[PluginManager] Python scientific libraries pre-warmed successfully.');
                    } else {
                        console.warn(`[PluginManager] Python pre-warming process exited with code ${code}. Please ensure required libraries are installed (pip install sympy scipy numpy).`);
                    }
                });
            } catch (e) {
                console.error(`[PluginManager] An exception occurred while spawning the Python pre-warming process: ${e.message}`);
            }
        } else {
            if (this.debugMode) console.log('[PluginManager] SciCalculator not found, skipping Python pre-warming.');
        }
    }


    getPlaceholderValue(placeholder) {
        // First, try the modern, clean key (e.g., "VCPChromePageInfo")
        let entry = this.staticPlaceholderValues.get(placeholder);

        // If not found, try the legacy key with brackets (e.g., "{{VCPChromePageInfo}}")
        if (entry === undefined) {
            entry = this.staticPlaceholderValues.get(`{{${placeholder}}}`);
        }

        // If still not found, return the "not found" message
        if (entry === undefined) {
            return `[Placeholder ${placeholder} not found]`;
        }

        // Now, handle the value format
        // Modern format: { value: "...", serverId: "..." }
        if (typeof entry === 'object' && entry !== null && entry.hasOwnProperty('value')) {
            return entry.value;
        }

        // Legacy format: raw string
        if (typeof entry === 'string') {
            return entry;
        }

        // Fallback for unexpected formats
        return `[Invalid value format for placeholder ${placeholder}]`;
    }

    async executeMessagePreprocessor(pluginName, messages, requestConfig = {}) {
        const processorModule = this.messagePreprocessors.get(pluginName);
        const pluginManifest = this.plugins.get(pluginName);
        if (!processorModule || !pluginManifest) {
            console.error(`[PluginManager] Message preprocessor plugin "${pluginName}" not found.`);
            return messages;
        }
        if (typeof processorModule.processMessages !== 'function') {
            console.error(`[PluginManager] Plugin "${pluginName}" does not have 'processMessages' function.`);
            return messages;
        }
        try {
            if (this.debugMode) console.log(`[PluginManager] Executing message preprocessor: ${pluginName}`);
            const pluginSpecificConfig = this._getPluginConfig(pluginManifest);
            const processedMessages = await processorModule.processMessages(messages, { ...pluginSpecificConfig, ...requestConfig });
            if (this.debugMode) console.log(`[PluginManager] Message preprocessor ${pluginName} finished.`);
            return processedMessages;
        } catch (error) {
            if (error?.name === 'AbortError' || requestConfig?.signal?.aborted) {
                const abortErr = error instanceof Error ? error : new Error(`Preprocessor ${pluginName} aborted`);
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            console.error(`[PluginManager] Error in message preprocessor ${pluginName}:`, error);
            return messages;
        }
    }

    async shutdownAllPlugins() {
        console.log('[PluginManager] Shutting down all plugins...'); // Keep

        clearTimeout(this.reloadTimeout);
        this.reloadTimeout = null;
        this.reloadChangedPaths.clear();

        if (this.pluginWatcher) {
            try {
                await this.pluginWatcher.close();
            } catch (error) {
                console.error('[PluginManager] Error closing plugin file watcher:', error);
            } finally {
                this.pluginWatcher = null;
            }
        }

        for (const [requestId, approval] of this.pendingApprovals.entries()) {
            clearTimeout(approval.timeoutId);
            approval.reject(new Error(JSON.stringify({
                plugin_error: 'Plugin manager is shutting down; pending manual approval was cancelled.',
                error_type: 'plugin_manager_shutdown'
            })));
            try {
                if (this.webSocketServer && typeof this.webSocketServer.cancelVcpLogApprovalCache === 'function') {
                    this.webSocketServer.cancelVcpLogApprovalCache(requestId);
                }
            } catch (error) {
                if (this.debugMode) {
                    console.warn(`[PluginManager] Failed to clear approval cache for ${requestId}: ${error.message}`);
                }
            }
        }
        this.pendingApprovals.clear();

        // VectorDBManager 是 server.js 注入并持有生命周期的外部依赖。
        // 必须先让 DailyNote 等常驻服务排空自身队列，再由 server.js 统一关闭 KBD；
        // 禁止在此提前/重复 shutdown 数据库。
        for (const [name, pluginModuleData] of this.messagePreprocessors) {
            const pluginModule = pluginModuleData.module || pluginModuleData;
            if (pluginModule && typeof pluginModule.shutdown === 'function') {
                try {
                    if (this.debugMode) console.log(`[PluginManager] Calling shutdown for ${name}...`);
                    await pluginModule.shutdown();
                } catch (error) {
                    console.error(`[PluginManager] Error during shutdown of plugin ${name}:`, error); // Keep error
                }
            }
        }
        for (const [name, serviceData] of this.serviceModules) {
            if (serviceData.module && typeof serviceData.module.shutdown === 'function') {
                try {
                    if (this.debugMode) console.log(`[PluginManager] Calling shutdown for service plugin ${name}...`);
                    await serviceData.module.shutdown();
                } catch (error) {
                    console.error(`[PluginManager] Error during shutdown of service plugin ${name}:`, error); // Keep error
                }
            }
        }
        for (const job of this.scheduledJobs.values()) {
            job.cancel();
        }
        this.scheduledJobs.clear();
        console.log('[PluginManager] All plugin shutdown processes initiated and scheduled jobs cancelled.'); // Keep
    }

    async _validateLocalPluginManifestsBeforeReload() {
        const hasLoadedLocalPlugins = Array.from(this.plugins.values()).some(manifest => !manifest.isDistributed);
        if (!hasLoadedLocalPlugins) return;

        const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
        const validationTasks = pluginFolders
            .filter(folder => folder.isDirectory())
            .map(async folder => {
                const manifestPath = path.join(PLUGIN_DIR, folder.name, manifestFileName);
                try {
                    const manifestContent = await fs.readFile(manifestPath, 'utf-8');
                    JSON.parse(manifestContent);
                } catch (error) {
                    if (error.code === 'ENOENT') return;
                    throw new Error(`Manifest pre-validation failed for ${folder.name}: ${error.message}`);
                }
            });
        await Promise.all(validationTasks);
    }

    async loadPlugins() {
        this.pluginLoadRequested = true;

        if (!this.pluginLoadPromise) {
            this.pluginLoadPromise = (async () => {
                let result;
                do {
                    this.pluginLoadRequested = false;
                    result = await this._loadPluginsOnce();
                } while (this.pluginLoadRequested);
                return result;
            })().finally(() => {
                this.pluginLoadPromise = null;
                if (this.pluginLoadRequested) {
                    queueMicrotask(() => {
                        this.loadPlugins().catch(error => {
                            console.error('[PluginManager] Deferred plugin reload failed:', error);
                        });
                    });
                }
            });
        }

        return this.pluginLoadPromise;
    }

    async _loadPluginsOnce() {
        console.log('[PluginManager] Starting plugin discovery...');

        // 在关闭任何现有模块前先验证全部启用清单，避免编辑中的半截 JSON
        // 将一个正常运行的插件注册表破坏为部分加载状态。
        await this._validateLocalPluginManifestsBeforeReload();

        // 1. 清理现有插件状态
        // 1.1 识别并关闭本地插件，保留分布式插件
        const distributedPlugins = new Map();
        const localModulesToShutdown = new Set();

        for (const [name, manifest] of this.plugins.entries()) {
            if (manifest.isDistributed) {
                distributedPlugins.set(name, manifest);
            } else {
                // 收集本地插件模块以进行清理
                const preprocessor = this.messagePreprocessors.get(name);
                if (preprocessor) localModulesToShutdown.add(preprocessor);

                const service = this.serviceModules.get(name)?.module;
                if (service) localModulesToShutdown.add(service);
            }
        }

        // 执行清理：在重新加载前关闭旧的本地插件实例，释放资源
        for (const module of localModulesToShutdown) {
            if (typeof module.shutdown === 'function') {
                try {
                    await module.shutdown();
                } catch (e) {
                    console.error(`[PluginManager] Error during hot-reload shutdown of a plugin:`, e.message);
                }
            }
        }

        this.plugins = distributedPlugins; // 仅保留分布式插件，本地插件将被重新发现
        this.messagePreprocessors.clear();
        // 占位符值在候选清单完成加载前保持可用。静态插件协调阶段会精确清理
        // 已删除的本地占位符，分布式值则始终按 serverId 生命周期管理。
        this.serviceModules.clear();

        const discoveredPreprocessors = new Map();
        const modulesToInitialize = [];

        try {
            // 2. 发现并加载所有插件模块，但不初始化
            const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
            for (const folder of pluginFolders) {
                if (folder.isDirectory()) {
                    const pluginPath = path.join(PLUGIN_DIR, folder.name);
                    const manifestPath = path.join(pluginPath, manifestFileName);
                    try {
                        const manifestContent = await fs.readFile(manifestPath, 'utf-8');
                        const manifest = JSON.parse(manifestContent);
                        if (!manifest.name || !manifest.pluginType || !manifest.entryPoint) continue;
                        if (this.plugins.has(manifest.name)) continue;

                        manifest.basePath = pluginPath;
                        manifest.pluginSpecificEnvConfig = {};
                        try {
                            const pluginEnvContent = await fs.readFile(path.join(pluginPath, 'config.env'), 'utf-8');
                            manifest.pluginSpecificEnvConfig = dotenv.parse(pluginEnvContent);
                        } catch (envError) {
                            if (envError.code !== 'ENOENT') console.warn(`[PluginManager] Error reading config.env for ${manifest.name}:`, envError.message);
                        }

                        this.plugins.set(manifest.name, manifest);
                        console.log(`[PluginManager] Loaded manifest: ${manifest.displayName} (${manifest.name}, Type: ${manifest.pluginType})`);

                        const isPreprocessor = manifest.pluginType === 'messagePreprocessor' || manifest.pluginType === 'hybridservice';
                        const isService = manifest.pluginType === 'service' || manifest.pluginType === 'hybridservice';

                        if ((isPreprocessor || isService) && manifest.entryPoint.script && manifest.communication?.protocol === 'direct') {
                            try {
                                const scriptPath = path.join(pluginPath, manifest.entryPoint.script);
                                const module = require(scriptPath);

                                modulesToInitialize.push({ manifest, module });

                                if (isPreprocessor && typeof module.processMessages === 'function') {
                                    discoveredPreprocessors.set(manifest.name, module);
                                }
                                if (isService) {
                                    this.serviceModules.set(manifest.name, { manifest, module });
                                }
                            } catch (e) {
                                console.error(`[PluginManager] Error loading module for ${manifest.name}:`, e);
                            }
                        }
                    } catch (error) {
                        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
                            console.error(`[PluginManager] Error loading plugin from ${folder.name}:`, error);
                        }
                    }
                }
            }

            // 3. 确定预处理器与虚拟管线阶段的加载顺序
            const availablePlugins = new Set(discoveredPreprocessors.keys());
            const availableStages = new Set(Object.keys(PREPROCESSOR_VIRTUAL_STAGES));
            let finalOrder = [];
            let savedOrderHasVirtualStage = false;
            try {
                const orderContent = await fs.readFile(PREPROCESSOR_ORDER_FILE, 'utf-8');
                const savedOrder = JSON.parse(orderContent);
                if (Array.isArray(savedOrder)) {
                    savedOrder.forEach(pluginName => {
                        if (availablePlugins.has(pluginName)) {
                            finalOrder.push(pluginName);
                            availablePlugins.delete(pluginName);
                        } else if (availableStages.has(pluginName)) {
                            finalOrder.push(pluginName);
                            availableStages.delete(pluginName);
                            savedOrderHasVirtualStage = true;
                        }
                    });
                }
            } catch (error) {
                if (error.code !== 'ENOENT') console.error(`[PluginManager] Error reading existing ${PREPROCESSOR_ORDER_FILE}:`, error);
            }

            // 旧版顺序文件没有虚拟阶段时，将其置于最前，严格保持“变量展开后、
            // 所有消息预处理器前注入静态占位符”的历史行为。
            if (!savedOrderHasVirtualStage) {
                finalOrder.unshift(...Array.from(availableStages));
                availableStages.clear();
            }

            finalOrder.push(...Array.from(availablePlugins).sort());
            finalOrder.push(...Array.from(availableStages));

            // 4. 注册真实预处理器；虚拟阶段仅存在于 preprocessorOrder 中，
            // 由主消息管线识别执行，不注册为伪插件模块。
            for (const pluginName of finalOrder) {
                const processor = discoveredPreprocessors.get(pluginName);
                if (processor) {
                    this.messagePreprocessors.set(pluginName, processor);
                }
            }
            this.preprocessorOrder = finalOrder;
            if (finalOrder.length > 0) console.log('[PluginManager] Final message preprocessor order: ' + finalOrder.join(' -> '));

            // 5. VectorDBManager 应该已经由 server.js 初始化，这里不再重复初始化
            if (!this.vectorDBManager) {
                console.warn('[PluginManager] VectorDBManager not set! Plugins requiring it may fail.');
            }

            // 6. 按顺序初始化所有模块
            const allModulesMap = new Map(modulesToInitialize.map(m => [m.manifest.name, m]));
            const initializationOrder = [...this.preprocessorOrder];
            allModulesMap.forEach((_, name) => {
                if (!initializationOrder.includes(name)) {
                    initializationOrder.push(name);
                }
            });

            for (const pluginName of initializationOrder) {
                const item = allModulesMap.get(pluginName);
                if (!item || typeof item.module.initialize !== 'function') continue;

                const { manifest, module } = item;
                try {
                    const initialConfig = this._getPluginConfig(manifest);
                    initialConfig.PORT = process.env.PORT;
                    if (CORE_API_CONFIG_CONSUMERS.has(pluginName)) initialConfig.Key = trust.apiKey();
                    initialConfig.PROJECT_BASE_PATH = this.projectBasePath;

                    const dependencies = await this.dependencyBridgeRegistry.buildDependencies(
                        manifest,
                        {
                            vcpLogFunctions: this.getVCPLogFunctions(),
                            pluginManager: this
                        },
                        {
                            vectorDBManager: this.vectorDBManager,
                            tdbKnowledgeManager: this.tdbKnowledgeManager,
                            getMessagePreprocessor: name => this.messagePreprocessors.get(name),
                            debugLog: (...args) => {
                                if (this.debugMode) console.log('[PluginManager]', ...args);
                            }
                        }
                    );

                    await module.initialize(initialConfig, dependencies);
                } catch (e) {
                    console.error(`[PluginManager] Error initializing module for ${manifest.name}:`, e instanceof Error ? e.message : JSON.stringify(e));
                    if (e instanceof Error && e.stack) {
                        console.error(`[PluginManager] Stack trace for ${manifest.name}:`, e.stack);
                    }
                }
            }

            this.buildVCPDescription();
            await this.buildJevPromptRegistry('local_reload');
            this.emit('tools_changed', { reason: 'local_reload' });

            // 首次启动由 server.js 显式初始化静态插件；后续重载则在这里协调
            // 新增、删除、禁用及 cron 变更，避免遗留旧任务或漏掉新任务。
            if (this.staticPluginsInitialized) {
                await this.initializeStaticPlugins();
            } else {
                this._cancelObsoleteStaticPluginJobs();
            }

            console.log(`[PluginManager] Plugin discovery finished. Loaded ${this.plugins.size} plugins.`);
        } catch (error) {
            if (error.code === 'ENOENT') console.error(`[PluginManager] Plugin directory ${PLUGIN_DIR} not found.`);
            else console.error('[PluginManager] Error reading plugin directory:', error);
        }
    }

    buildVCPDescription() {
        if (!Object.prototype.hasOwnProperty.call(this, 'individualPluginDescriptions') || !(this.individualPluginDescriptions instanceof Map)) {
            this.individualPluginDescriptions = new Map();
        } else {
            this.individualPluginDescriptions.clear();
        }
        if (!Object.prototype.hasOwnProperty.call(this, 'individualInfDescriptions') || !(this.individualInfDescriptions instanceof Map)) {
            this.individualInfDescriptions = new Map();
        } else {
            this.individualInfDescriptions.clear();
        }
        let overallLog = ['[PluginManager] Building individual VCP & Inf descriptions:'];

        for (const plugin of this.plugins.values()) {
            if (plugin.agentCallable === false) continue;
            if (plugin.capabilities && plugin.capabilities.invocationCommands && plugin.capabilities.invocationCommands.length > 0) {
                let pluginSpecificDescriptions = [];
                plugin.capabilities.invocationCommands.forEach(cmd => {
                    if (cmd.description) {
                        const route = resolveRouteContract(plugin, cmd);
                        let commandDescription = `- ${plugin.displayName} (${plugin.name}) - ${route.legacyHeaderLabel}:\n`;
                        const indentedCmdDescription = cmd.description.split('\n').map(line => `    ${line}`).join('\n');
                        commandDescription += `${indentedCmdDescription}`;

                        if (cmd.example) {
                            const exampleHeader = `\n  调用示例:\n`;
                            const indentedExample = cmd.example.split('\n').map(line => `    ${line}`).join('\n');
                            commandDescription += exampleHeader + indentedExample;
                        }
                        pluginSpecificDescriptions.push(commandDescription);
                    }
                });

                if (pluginSpecificDescriptions.length > 0) {
                    const placeholderKey = `VCP${plugin.name}`;
                    const fullDescriptionForPlugin = pluginSpecificDescriptions.join('\n\n');
                    this.individualPluginDescriptions.set(placeholderKey, fullDescriptionForPlugin);
                    overallLog.push(`  - Generated description for {{${placeholderKey}}} (Length: ${fullDescriptionForPlugin.length})`);
                }

                const compiledInf = compileInfPlugin(plugin);
                if (compiledInf && compiledInf.infText) {
                    const infPlaceholderKey = `Inf${plugin.name}`;
                    this.individualInfDescriptions.set(infPlaceholderKey, compiledInf.infText);
                    overallLog.push(`  - Generated Inf contract for {{${infPlaceholderKey}}} (Length: ${compiledInf.infText.length})`);
                }
            }
        }

        this.infCatalogText = compileInfCatalog(this.plugins.values());

        if (this.individualPluginDescriptions.size === 0) {
            overallLog.push("  - No VCP plugins with invocation commands found to generate descriptions for.");
        }
        if (this.debugMode) console.log(overallLog.join('\n'));
    }

    // New method to get all individual descriptions
    getIndividualPluginDescriptions() {
        return this.individualPluginDescriptions;
    }

    getIndividualInfDescriptions() {
        if (!Object.prototype.hasOwnProperty.call(this, 'individualInfDescriptions') || !(this.individualInfDescriptions instanceof Map)) {
            return new Map();
        }
        return this.individualInfDescriptions;
    }

    getInfCatalogText() {
        if (Object.prototype.hasOwnProperty.call(this, 'infCatalogText') && typeof this.infCatalogText === 'string' && this.infCatalogText) {
            return this.infCatalogText;
        }
        return compileInfCatalog(this.plugins ? this.plugins.values() : []);
    }

    /**
     * JEV 第三方声明注册表（实验）。只收集和校验 manifest.jev，不改变任何运行时行为；
     * 声明错误仅标记为 invalid，永不阻断普通插件加载。
     */
    async buildJevPromptRegistry(reason = 'rebuild') {
        const generation = ++this.jevRegistryGeneration;
        try {
            const items = [];
            for (const manifest of this.plugins.values()) {
                if (!manifest || manifest.jev === undefined) continue;
                items.push({
                    manifest,
                    enabled: true,
                    origin: manifest.isDistributed ? 'cloud' : 'local',
                    serverId: manifest.serverId || null,
                    manifestFile: manifest.basePath
                        ? path.relative(__dirname, path.join(manifest.basePath, manifestFileName))
                        : null
                });
            }

            let disabledPlugins = [];
            try {
                disabledPlugins = await this._discoverDisabledPluginManifests();
            } catch (error) {
                if (this.debugMode) console.warn(`[PluginManager] JEV registry skipped disabled manifests: ${error.message}`);
            }
            // 禁用插件只作为“不可用素材”展示，永远不可执行。
            for (const item of disabledPlugins) {
                if (item.manifest.jev === undefined || this.plugins.has(item.manifest.name)) continue;
                items.push({
                    manifest: item.manifest,
                    enabled: false,
                    origin: 'local',
                    serverId: null,
                    manifestFile: path.relative(__dirname, item.manifestPath)
                });
            }

            if (generation !== this.jevRegistryGeneration) return null; // 已有更新的一轮重建
            jevThirdPartyRegistry.reloadConfig();
            const snapshot = jevThirdPartyRegistry.build(items);
            if (snapshot.total > 0 || this.debugMode) {
                console.log(`[PluginManager] JEV third-party registry rebuilt (${reason}): ${snapshot.validCount} valid, ${snapshot.invalidCount} invalid.`);
            }
            this.emit('jev_registry_changed', {
                reason,
                total: snapshot.total,
                validCount: snapshot.validCount,
                invalidCount: snapshot.invalidCount
            });
            return snapshot;
        } catch (error) {
            console.error(`[PluginManager] Failed to build JEV third-party registry (${reason}):`, error.message);
            return null;
        }
    }

    getJevPromptRegistry() {
        return jevThirdPartyRegistry.getSnapshot();
    }

    _scheduleJevRegistryRebuild(reason) {
        this.buildJevPromptRegistry(reason).catch(error => {
            console.error(`[PluginManager] JEV registry rebuild failed (${reason}):`, error.message);
        });
    }

    getAllPlaceholderValues() {
        const valuesMap = new Map();
        for (const [key, entry] of this.staticPlaceholderValues.entries()) {
            const sanitizedKey = key.replace(/^{{|}}$/g, '');
            let value;
            if (typeof entry === 'object' && entry !== null && Object.prototype.hasOwnProperty.call(entry, 'value')) {
                value = entry.value;
            } else if (typeof entry === 'string') {
                value = entry;
            } else {
                value = `[Invalid format for placeholder ${sanitizedKey}]`;
            }
            valuesMap.set(sanitizedKey, value || `[Placeholder ${sanitizedKey} has no value]`);
        }
        return valuesMap;
    }

    // getVCPDescription() { // This method is no longer needed as VCPDescription is deprecated
    //     return this.vcpDescription;
    // }

    getPlugin(name) {
        const direct = this.plugins.get(name);
        if (direct) return direct;
        if (this.distributedRouter && typeof this.distributedRouter.resolvePlugin === 'function') {
            return this.distributedRouter.resolvePlugin(name, this.plugins);
        }
        return undefined;
    }

    getServiceModule(name) {
        return this.serviceModules.get(name)?.module;
    }

    _executeDirectToolCallWithTimeout(plugin, toolName, serviceModule, pluginSpecificArgs, directContext, markOutcome) {
        const timeoutDuration = plugin.communication?.timeout || 60000;
        const externalSignal = directContext?.callerSignal;
        if (externalSignal?.aborted) {
            const abortError = externalSignal.reason instanceof Error
                ? externalSignal.reason
                : Object.assign(new Error(`Plugin "${toolName}" direct tool call aborted.`), { name: 'AbortError', code: 'ABORT_ERR' });
            return Promise.reject(abortError);
        }
        const abortController = typeof AbortController === 'function'
            ? new AbortController()
            : null;
        if (abortController) {
            directContext.signal = abortController.signal;
        }
        let snapshot;
        Object.defineProperty(directContext, 'registerTimeoutSnapshot', {
            configurable: true, value: provider => { if (typeof provider === 'function') snapshot = provider; }
        });
        const directCallPromise = Promise.resolve().then(() => (
            serviceModule.processToolCall(pluginSpecificArgs, directContext)
        ));

        return new Promise((resolve, reject) => {
            let settled = false;
            let removeExternalAbort = null;
            const cleanup = () => {
                clearTimeout(timeoutId);
                if (removeExternalAbort) {
                    removeExternalAbort();
                    removeExternalAbort = null;
                }
            };
            const timeoutId = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                const timeoutError = new Error(`Plugin "${toolName}" direct tool call timed out after ${timeoutDuration}ms.`);
                timeoutError.code = 'DIRECT_TOOL_TIMEOUT';
                let report;
                try { report = snapshot?.(); } catch { /* retain ordinary timeout */ }
                if (abortController) {
                    try {
                        abortController.abort(timeoutError);
                    } catch (_) {
                        abortController.abort();
                    }
                }
                if (report?.status === 'success' && Array.isArray(report.result?.content)) {
                    markOutcome?.('plugin_timeout_snapshot');
                    resolve(report);
                } else reject(timeoutError);
            }, timeoutDuration);

            if (externalSignal && typeof externalSignal.addEventListener === 'function') {
                const onExternalAbort = () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    const abortError = externalSignal.reason instanceof Error
                        ? externalSignal.reason
                        : Object.assign(new Error(`Plugin "${toolName}" direct tool call aborted.`), { name: 'AbortError', code: 'ABORT_ERR' });
                    if (abortController) {
                        try { abortController.abort(abortError); } catch { abortController.abort(); }
                    }
                    reject(abortError);
                };
                externalSignal.addEventListener('abort', onExternalAbort, { once: true });
                removeExternalAbort = () => {
                    try { externalSignal.removeEventListener('abort', onExternalAbort); } catch { /* ignore */ }
                };
            }

            directCallPromise.then(
                result => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve(result);
                },
                error => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(error);
                }
            );
        });
    }

    _tryTriggerDreamForVCPSleep(plugin, pluginSpecificArgs) {
        if (!plugin || plugin.name !== 'VCPSleep') return;

        const sleepConfig = this._getPluginConfig(plugin);
        if (sleepConfig.VCPSLEEP_DREAM_ENABLED !== true) return;

        // AgentDream 使用 .block 清单时不会进入 serviceModules；此处静默跳过，
        // 让 VCPSleep 在梦系统未启用时仍保持完全独立可用。
        const agentDreamModule = this.getServiceModule('AgentDream');
        if (!agentDreamModule || typeof agentDreamModule.tryTriggerDreamFromSleep !== 'function') {
            if (this.debugMode) {
                console.log('[PluginManager] VCPSleep dream integration skipped: AgentDream is not enabled.');
            }
            return;
        }

        const agentName = String(
            pluginSpecificArgs?.maid ||
            pluginSpecificArgs?.Maid ||
            pluginSpecificArgs?.agent_name ||
            ''
        ).trim();
        if (!agentName) {
            if (this.debugMode) {
                console.log('[PluginManager] VCPSleep dream integration skipped: no maid/agent_name was provided.');
            }
            return;
        }

        const configuredProbability = Number(sleepConfig.VCPSLEEP_DREAM_PROBABILITY);
        const probability = Number.isFinite(configuredProbability)
            ? Math.min(1, Math.max(0, configuredProbability))
            : 1;

        // 梦与睡眠计时并行执行。梦境由 AgentDream 自己广播并持久化，
        // 不应让一次较慢的模型请求延长用户指定的 VCPSleep 时长。
        Promise.resolve(
            agentDreamModule.tryTriggerDreamFromSleep(agentName, probability)
        ).then(result => {
            if (this.debugMode) {
                console.log(
                    `[PluginManager] VCPSleep dream integration result for ${agentName}: ${JSON.stringify(result)}`
                );
            }
        }).catch(error => {
            console.error(
                `[PluginManager] VCPSleep dream integration failed for ${agentName}; sleep continues normally: ${error.message}`
            );
        });
    }

    // 新增：获取 VCPLog 插件的推送函数，供其他插件依赖注入
    getVCPLogFunctions() {
        const vcpLogModule = this.getServiceModule('VCPLog');
        const self = this;
        return {
            pushVcpLog: (data) => {
                if (vcpLogModule && typeof vcpLogModule.pushVcpLog === 'function') {
                    vcpLogModule.pushVcpLog(data);
                }
                self.emit('vcp_log', data);
            },
            pushVcpInfo: (data) => {
                if (vcpLogModule && typeof vcpLogModule.pushVcpInfo === 'function') {
                    vcpLogModule.pushVcpInfo(data);
                }
                self.emit('vcp_info', data);
            }
        };
    }

    async processToolCall(toolName, toolArgs, requestIp = null, sourceNode = null, executionOptions = {}) {
        assertToolArgsWithinLimit(toolArgs);
        humanScope.assertTool(toolName, toolArgs || {});
        if (referencesVault(toolArgs) || trust.shellInputReferencesVaultDirectory(toolName, toolArgs)) {
            throw new Error('Tool arguments reference a protected resource.');
        }
        // 旧调用方传 null 仍由 Plugin 建档；外层明确接管后，即使没有句柄也不重试。
        const shouldManageToolCallRecord = !executionOptions?.toolCallRecordHandle && executionOptions?.toolCallRecordManaged !== true;
        const managedToolCallRecord = shouldManageToolCallRecord
            ? toolCallRecordStore.beginRecord({ toolName, args: toolArgs || {}, requestIp, sourceNode })
            : null;

        const auditHandle = managedToolCallRecord || executionOptions?.toolCallRecordHandle;
        const markOutcome = code => { if (auditHandle) auditHandle.outcomeCode = code; };
        let effectiveToolName = toolName;
        let effectiveExecutionOptions = executionOptions ? { ...executionOptions } : {};
        const pluginSpecificArgs = { ...toolArgs };
        let plugin = this.plugins.get(toolName);

        // A bound chat selects its manifest before approval.
        // Policy-aware delegates must stay on the same host and async context.
        const target = humanScope.current()?.allow && humanScope.isProxy(toolName)
            ? 'local' : effectiveExecutionOptions.pinnedServerId;
        if (target === 'local') {
            if (plugin?.isDistributed) plugin = null;
        } else if (target) {
            plugin = this.webSocketServer.getDistributedToolManifests(target)?.get(toolName);
        } else if (this.distributedRouter && typeof this.distributedRouter.prepareToolCall === 'function') {
            try {
                const prepared = !effectiveExecutionOptions.fromToolBridge && this.distributedRouter.prepareToolCall({
                    toolName,
                    toolArgs: pluginSpecificArgs,
                    requestIp,
                    sourceNode,
                    executionOptions: effectiveExecutionOptions,
                    localPlugin: plugin,
                    plugins: this.plugins,
                    webSocketServer: this.webSocketServer
                });
                if (prepared) {
                    if (prepared.toolName) effectiveToolName = prepared.toolName;
                    if (prepared.plugin !== undefined) plugin = prepared.plugin;
                    if (prepared.executionOptions) effectiveExecutionOptions = prepared.executionOptions;
                }
            } catch (routingErr) {
                toolCallRecordStore.finishRecord(managedToolCallRecord, {
                    success: false,
                    result: { plugin_execution_error: routingErr.message },
                    error: routingErr
                });
                throw new Error(JSON.stringify({ plugin_execution_error: routingErr.message }));
            }
        }

        if (!plugin) {
            const notFoundError = new Error(target
                ? `目标节点已断开或未开放工具 ${effectiveToolName}，请重新连接后重试。`
                : `[PluginManager] Plugin "${effectiveToolName}" not found for tool call.`);
            toolCallRecordStore.finishRecord(managedToolCallRecord, {
                success: false,
                result: { plugin_execution_error: notFoundError.message },
                error: notFoundError
            });
            throw notFoundError;
        }

        // 路由可能改选分布式实例；定时任务执行时清单也可能已更新。
        if (plugin.agentCallable === false && (sourceNode === 'post' || sourceNode === 'scheduler')) {
            const error = new Error(`插件 "${effectiveToolName}" 未开放模型调用`);
            toolCallRecordStore.finishRecord(managedToolCallRecord, { success: false, error });
            throw error;
        }

        const maidNameFromArgs = toolArgs && toolArgs.maid ? toolArgs.maid : null;

        if (maidNameFromArgs && sourceNode) {
            console.log(`[VCPToolUse]来自${sourceNode}节点(${requestIp || '未知IP'})的${maidNameFromArgs}调用了${toolName}`);
        }

        if (maidNameFromArgs) {
            // The 'maid' parameter is intentionally passed through for plugins like DeepMemo.
            // delete pluginSpecificArgs.maid;
        }

        // --- 预先拉取所有的异地文件，将其透明化 ---
        // 逻辑漏洞修复：如果是分布式插件，则不进行预拉取，直接透传 file:// 协议，由分布式端自行处理
        if (!plugin.isDistributed) {
            try {
                                const literalDiary = toolName === 'DailyNote' && String(pluginSpecificArgs.command).trim().toLowerCase() === 'create' && [true, 'true'].includes(pluginSpecificArgs.preserveFileUrls);
                await resolveArgsFileUrls(pluginSpecificArgs, requestIp, this.debugMode, literalDiary ? new Set(['Content', 'content', 'contentText']) : null);
            } catch (resolveError) {
                throw new Error(JSON.stringify({ plugin_error: `Failed to pre-fetch files: ${resolveError.message}` }));
            }
        }
        // --- 透明化处理结束 ---

        // JEV 升级请求不经过人工规则或白名单豁免，且只发一次人工审核通知。
        const jevReview = await jevToolReview.review(toolName, pluginSpecificArgs, {
            origin: plugin.isDistributed ? 'distributed' : 'local',
            ...(!plugin.isDistributed ? { platform: process.platform, workingDirectory: plugin.basePath } : {})
        });

        // 审核留言属于回执元信息，不得混入插件执行参数。
        let approvalFeedback = '';
        const approvalDecision = jevReview
            ? { requiresApproval: true, notifyAiOnReject: true }
            : this.toolApprovalManager.getApprovalDecision(toolName, pluginSpecificArgs);
        if (approvalDecision.requiresApproval) {
            const requestId = `approve-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
            if (this.debugMode) {
                console.log(
                    `[PluginManager] Tool call for "${toolName}" requires manual approval. Request ID: ${requestId}. notifyAiOnReject=${approvalDecision.notifyAiOnReject !== false}`
                );
            }

            const approvalPromise = new Promise((resolve, reject) => {
                const timeoutDuration = this.toolApprovalManager.getTimeoutMs();
                const timeoutId = setTimeout(() => {
                    if (this.pendingApprovals.has(requestId)) {
                        this.pendingApprovals.delete(requestId);
                        markOutcome('approval_timeout');
                        reject(new Error(JSON.stringify({ plugin_error: `Manual approval for "${toolName}" timed out after ${timeoutDuration / 60000} minutes.` })));
                    }
                }, timeoutDuration);

                this.pendingApprovals.set(requestId, {
                    markRejected: () => markOutcome('approval_rejected'),
                    resolve,
                    reject,
                    timeoutId,
                    notifyAiOnReject: approvalDecision.notifyAiOnReject !== false
                });
            });

            let silentRecordWritten = false;
            try {
                if (!this.webSocketServer) {
                    throw new Error(JSON.stringify({ plugin_error: 'WebSocketServer not initialized, cannot request manual approval.' }));
                }
                const approvalTtlMs = this.toolApprovalManager.getTimeoutMs();
                const approvalArgs = jevReview ? jevToolReview.approvalArgs(pluginSpecificArgs) : pluginSpecificArgs;
                const changePreview = buildToolChangePreview(approvalArgs);
                const approvalRequest = {
                    type: 'tool_approval_request',
                    data: {
                        requestId,
                        toolName,
                        maid: jevReview ? approvalArgs.maid || null : maidNameFromArgs,
                        args: approvalArgs,
                        ...(jevReview ? { jevReview } : {}),
                        // 提供稳定的文件变更预览协议，前端无需了解各插件的新旧参数别名。
                        ...(changePreview ? { changePreview } : {}),
                        timestamp: getFormattedLocalTimestamp(),
                        approvalTtlMs // 同步给 VCPLog 补发缓存使用,确保超时后能自动清除
                    }
                };
                this.webSocketServer.broadcast(approvalRequest, 'VCPLog');
                console.log(`[PluginManager] 🔔 正在等待工具调用人工审核: ${toolName} (ID: ${requestId})`);
                const approvalResult = await approvalPromise;
                if (approvalResult && approvalResult.silentRejected === true) {
                    const userFeedback = typeof approvalResult.userFeedback === 'string'
                        ? approvalResult.userFeedback.trim()
                        : '';
                    const silentRejectionRecord = {
                        status: 'rejected',
                        success: false,
                        silentRejected: true,
                        error_type: 'approval_rejected',
                        rejected_by_user: true,
                        message: userFeedback
                            ? `Tool call "${toolName}" was rejected by manual approval with user feedback.`
                            : `Tool call "${toolName}" was rejected silently by manual approval.`,
                        ...(userFeedback ? { user_feedback: userFeedback } : {})
                    };
                    toolCallRecordStore.finishRecord(managedToolCallRecord, {
                        success: false,
                        result: silentRejectionRecord,
                        error: silentRejectionRecord.message
                    });

                    silentRecordWritten = true;
                    // 无用户输入：archery 语义生效，静默吞掉回执，AI 完全无感。
                    if (!userFeedback) {
                        if (this.debugMode) {
                            console.log(`[PluginManager] Tool call for "${toolName}" (ID: ${requestId}) was rejected silently. Returning empty result to AI.`);
                        }
                        return undefined;
                    }

                    // 有用户输入：优先传递用户反馈。
                    // 走与普通拒绝完全同构的抛错路径，让上层既有错误链产出 isError=true，
                    // archery 分支才能把内容写回对话而不是静默终止。
                    if (this.debugMode) {
                        console.log(`[PluginManager] Tool call for "${toolName}" (ID: ${requestId}) was rejected with user feedback; raising rejection to surface feedback to AI.`);
                    }
                    throw new Error(JSON.stringify({
                        plugin_error: `Tool call "${toolName}" was REJECTED by manual approval. User feedback: ${userFeedback}`,
                        error_type: 'approval_rejected',
                        rejected_by_user: true,
                        user_feedback: userFeedback
                    }));
                }
                approvalFeedback = typeof approvalResult?.userFeedback === 'string'
                    ? approvalResult.userFeedback.trim()
                    : '';
                if (this.debugMode) console.log(`[PluginManager] Tool call for "${toolName}" (ID: ${requestId}) approved.`);
            } catch (error) {
                const pending = this.pendingApprovals.get(requestId);
                if (pending) {
                    clearTimeout(pending.timeoutId);
                    this.pendingApprovals.delete(requestId);
                    markOutcome('approval_unavailable');
                }
                if (managedToolCallRecord && !silentRecordWritten) {
                    toolCallRecordStore.finishRecord(managedToolCallRecord, { success: false, error });
                }
                if (this.debugMode) console.warn(`[PluginManager] Tool call for "${toolName}" (ID: ${requestId}) rejected: ${error.message}`);
                throw error;
            }
        }
        // --- 人工审核逻辑结束 ---

        // Manifest 驱动的工具生命周期 VCPInfo 由主进程统一发送。
        // 同步插件子进程退出、被杀或超时，都不会影响已发送的 WebSocket 通知。
        const lifecycleContext = this.toolLifecycleVcpInfo.createContext(
            plugin,
            pluginSpecificArgs,
            {
                requestIp,
                sourceNode,
                pluginConfig: this._getPluginConfig(plugin)
            }
        );
        this.toolLifecycleVcpInfo.emit(lifecycleContext, 'start');

        try {
            if (humanScope.current()?.allow) {
                humanScope.assertTool(effectiveToolName, pluginSpecificArgs);
                if ((humanScope.isProxy(effectiveToolName) || humanScope.isProxy(plugin.name)) &&
                    (effectiveToolName !== plugin.name || plugin.isDistributed ||
                     plugin.pluginType !== 'hybridservice' || plugin.communication?.protocol !== 'direct')) {
                    throw humanScope.denied();
                }
            }
            const executionResult = await this.executionBridgeRegistry.execute(
                plugin,
                pluginSpecificArgs,
                {
                    toolName: effectiveToolName,
                    requestIp,
                    sourceNode,
                    executionOptions: effectiveExecutionOptions,
                    distributedRouter: this.distributedRouter,
                    onDistributedOutcome: markOutcome,
                    onDistributedDispatch: target => toolCallRecordStore.recordDistributedTarget(
                        managedToolCallRecord || executionOptions?.toolCallRecordHandle, target
                    ),
                    webSocketServer: this.webSocketServer,
                    debugMode: this.debugMode,
                    debugLog: (...args) => {
                        if (this.debugMode) console.log('[PluginManager]', ...args);
                    },
                    debugWarn: (...args) => {
                        if (this.debugMode) console.warn('[PluginManager]', ...args);
                    },
                    getServiceModule: name => this.getServiceModule(name),
                    getDecryptedAuthCode: () => this._getDecryptedAuthCode(),
                    executeDirectWithTimeout: (...args) => this._executeDirectToolCallWithTimeout(...args, markOutcome),
                    executeStdio: (...args) => this.executePlugin(...args),
                    triggerSleepDream: (...args) => this._tryTriggerDreamForVCPSleep(...args),
                    filterFuzzyDiff,
                    getTimestamp: getFormattedLocalTimestamp
                }
            );

            if (Object.prototype.hasOwnProperty.call(executionResult, 'shortCircuitResult')) {
                const originalShortCircuitResult = executionResult.shortCircuitResult;
                const shortCircuitResult = approvalFeedback
                    ? this._sanitizeToolResultForAi({
                        ...(originalShortCircuitResult && typeof originalShortCircuitResult === 'object'
                            ? originalShortCircuitResult
                            : { original_plugin_output: originalShortCircuitResult }),
                        __vcpApprovalFeedback: approvalFeedback
                    })
                    : this._sanitizeToolResultForAi(originalShortCircuitResult);
                this.toolLifecycleVcpInfo.emit(lifecycleContext, 'success', {
                    result: shortCircuitResult
                });
                toolCallRecordStore.finishRecord(managedToolCallRecord, {
                    success: true,
                    result: shortCircuitResult
                });
                if (
                    managedToolCallRecord?.id &&
                    shortCircuitResult &&
                    typeof shortCircuitResult === 'object' &&
                    !shortCircuitResult.tool_call_record_id
                ) {
                    shortCircuitResult.tool_call_record_id = managedToolCallRecord.id;
                }
                return shortCircuitResult;
            }

            let resultFromPlugin = executionResult.result;

            // --- 通用结果处理 ---
            // direct/distributed 插件不会经过上方 stdio 的 pluginOutput 状态分支，
            // 因此必须在这里解释统一的 { status, result/error } 业务返回契约。
            // 顶层 status:error 代表工具业务失败，即使 Promise 正常 fulfilled，
            // 也必须进入异常链，不能被 ToolExecutor 误报为“发包 success”。
            if (
                resultFromPlugin &&
                typeof resultFromPlugin === 'object' &&
                resultFromPlugin.status === 'error'
            ) {
                const normalizedPluginOutput = {};
                if (resultFromPlugin.result !== undefined) {
                    normalizedPluginOutput.result = resultFromPlugin.result;
                }
                normalizedPluginOutput.plugin_error =
                    resultFromPlugin.error ||
                    resultFromPlugin.message ||
                    `Plugin "${toolName}" reported an unspecified error.`;
                if (resultFromPlugin.code !== undefined) {
                    normalizedPluginOutput.code = resultFromPlugin.code;
                }
                throw new Error(JSON.stringify(normalizedPluginOutput));
            }

            // 兼容 direct/hybrid 插件主动返回 stdio 风格的 { status, result } 包装。
            // stdio 插件会在上方被解包到 pluginOutput.result；direct 插件没有这一步，
            // 因此这里补齐一次，使 direct 插件也能返回与 VSearch 相同的
            // { status: "success", result: { content: [...] } } 形态。
            if (
                resultFromPlugin &&
                typeof resultFromPlugin === 'object' &&
                resultFromPlugin.status === 'success' &&
                resultFromPlugin.result &&
                typeof resultFromPlugin.result === 'object'
            ) {
                resultFromPlugin = resultFromPlugin.result;
            }

            let finalResultObject = Array.isArray(resultFromPlugin)
                ? { content: resultFromPlugin }
                : ((typeof resultFromPlugin === 'object' && resultFromPlugin !== null) ? resultFromPlugin : { original_plugin_output: resultFromPlugin });

            if (maidNameFromArgs) {
                finalResultObject.MaidName = maidNameFromArgs;
            }
            finalResultObject.timestamp = getFormattedLocalTimestamp();
            filterFuzzyDiff(finalResultObject, getFormattedLocalTimestamp());

            if (approvalFeedback) {
                finalResultObject.__vcpApprovalFeedback = approvalFeedback;
            }
            const sanitizedResult = this._sanitizeToolResultForAi(finalResultObject);
            this.toolLifecycleVcpInfo.emit(lifecycleContext, 'success', {
                result: sanitizedResult
            });
            toolCallRecordStore.finishRecord(managedToolCallRecord, {
                success: true,
                result: sanitizedResult
            });
            if (managedToolCallRecord?.id && sanitizedResult && typeof sanitizedResult === 'object' && !sanitizedResult.tool_call_record_id) {
                sanitizedResult.tool_call_record_id = managedToolCallRecord.id;
            }
            return sanitizedResult;

        } catch (e) {
            try {
                if (trust.containsVaultMarker(e)) {
                    e = new Error('Tool output blocked: protected credential material.');
                }
            } catch {
                e = new Error('Tool output blocked: protection check failed.');
            }
            if (e?.code === 'DIRECT_TOOL_TIMEOUT' || e?.code === 'STDIO_TOOL_TIMEOUT') markOutcome('plugin_timeout');
            if (e?.code === 'DISTRIBUTED_TOOL_TIMEOUT') markOutcome('distributed_timeout');
            this.toolLifecycleVcpInfo.emit(lifecycleContext, 'error', { error: e });
            console.error(`[PluginManager processToolCall] Error during execution for plugin ${toolName}:`, e.message);
            let errorObject;
            try {
                errorObject = JSON.parse(e.message);
            } catch (jsonParseError) {
                errorObject = { plugin_execution_error: e.message || 'Unknown plugin execution error' };
            }

            if (maidNameFromArgs && !errorObject.MaidName) {
                errorObject.MaidName = maidNameFromArgs;
            }
            if (!errorObject.timestamp) {
                errorObject.timestamp = getFormattedLocalTimestamp();
            }
            filterFuzzyDiff(errorObject, getFormattedLocalTimestamp());
            if (approvalFeedback) {
                errorObject.__vcpApprovalFeedback = approvalFeedback;
            }
            const sanitizedErrorObject = this._sanitizeToolResultForAi(errorObject);
            toolCallRecordStore.finishRecord(managedToolCallRecord, {
                success: false,
                result: sanitizedErrorObject,
                error: e
            });
            if (managedToolCallRecord?.id && sanitizedErrorObject && typeof sanitizedErrorObject === 'object' && !sanitizedErrorObject.tool_call_record_id) {
                sanitizedErrorObject.tool_call_record_id = managedToolCallRecord.id;
            }
            throw new Error(JSON.stringify(sanitizedErrorObject));
        }
    }

    async executePlugin(pluginName, inputData, requestIp = null, executionOptions = {}) {
        if (trust.shellInputReferencesVaultDirectory(pluginName, inputData)) {
            throw new Error('Tool arguments reference a protected resource.');
        }
        const plugin = this.plugins.get(pluginName);
        if (!plugin) {
            // This case should ideally be caught by processToolCall before calling executePlugin
            throw new Error(`[PluginManager executePlugin] Plugin "${pluginName}" not found.`);
        }
        // Validations for pluginType, communication, entryPoint remain important
        if (!((plugin.pluginType === 'synchronous' || plugin.pluginType === 'asynchronous') && plugin.communication?.protocol === 'stdio')) {
            throw new Error(`[PluginManager executePlugin] Plugin "${pluginName}" (type: ${plugin.pluginType}, protocol: ${plugin.communication?.protocol}) is not a supported stdio plugin. Expected synchronous or asynchronous stdio plugin.`);
        }
        if (!plugin.entryPoint || !plugin.entryPoint.command) {
            throw new Error(`[PluginManager executePlugin] Entry point command undefined for plugin "${pluginName}".`);
        }

        const pluginConfig = this._getPluginConfig(plugin);
        const envForProcess = { ...process.env };

        for (const key in pluginConfig) {
            if (pluginConfig.hasOwnProperty(key) && pluginConfig[key] !== undefined) {
                envForProcess[key] = String(pluginConfig[key]);
            }
        }
        // 无论系统默认 PATH 是什么，子进程优先继承运行当前 VCP 主服务的同一个 Node.js 运行时
        const currentNodeBinDir = path.dirname(process.execPath);
        envForProcess.PATH = `${currentNodeBinDir}${path.delimiter}${envForProcess.PATH || process.env.PATH || ''}`;

        const additionalEnv = {};
        if (this.projectBasePath) {
            additionalEnv.PROJECT_BASE_PATH = this.projectBasePath;
        } else {
            if (this.debugMode) console.warn("[PluginManager executePlugin] projectBasePath not set, PROJECT_BASE_PATH will not be available to plugins.");
        }

        // 如果插件需要管理员权限，则获取解密后的验证码并注入环境变量
        if (plugin.requiresAdmin) {
            const decryptedCode = await this._getDecryptedAuthCode();
            if (decryptedCode) {
                additionalEnv.DECRYPTED_AUTH_CODE = decryptedCode;
                if (this.debugMode) console.log(`[PluginManager] Injected DECRYPTED_AUTH_CODE for admin-required plugin: ${pluginName}`);
            } else {
                console.error(`[PluginManager] Failed to obtain auth code for admin-required plugin: ${pluginName}. Execution denied.`);
                throw new Error(JSON.stringify({ plugin_error: `Plugin "${pluginName}" requires admin authentication, but auth code could not be obtained. Execution denied.` }));
            }
        }
        // 将 requestIp 添加到环境变量
        if (requestIp) {
            additionalEnv.VCP_REQUEST_IP = requestIp;
        }
        if (process.env.PORT) {
            additionalEnv.SERVER_PORT = process.env.PORT;
        }
        const imageServerKey = this.getResolvedPluginConfigValue('ImageServer', 'Image_Key');
        if (imageServerKey) {
            additionalEnv.IMAGESERVER_IMAGE_KEY = imageServerKey;
        }
        const fileServerKey = this.getResolvedPluginConfigValue('ImageServer', 'File_Key');
        if (fileServerKey) {
            additionalEnv.IMAGESERVER_FILE_KEY = fileServerKey;
        }

        // 新增：注入 SSHManagerService 的 UDS 路径（如果服务已启动）
        const sshManagerSock = global.__vcp_ssh_manager_sock;
        if (sshManagerSock && this._shouldInjectSSHManagerEnvForExecution(pluginName, plugin, inputData)) {
            additionalEnv.SSH_MANAGER_SOCK = sshManagerSock;
            if (global.__vcp_ssh_manager_token) {
                additionalEnv.SSH_MANAGER_TOKEN = global.__vcp_ssh_manager_token;
            }
            if (this.debugMode) console.log(`[PluginManager] 注入 SSH_MANAGER_SOCK=${sshManagerSock} 到插件 ${pluginName}`);
        } else if (sshManagerSock && this.debugMode) {
            console.log(`[PluginManager] 跳过向非白名单插件 ${pluginName} 注入 SSH_MANAGER_SOCK`);
        }

        // 注入 LinuxLogMonitorServer 的 UDS 路径和 token（仅限白名单插件）
        const logMonitorSock = global.__vcp_log_monitor_sock;
        if (logMonitorSock && this._shouldInjectLogMonitorEnv(pluginName, plugin)) {
            additionalEnv.LOG_MONITOR_SOCK = logMonitorSock;
            if (global.__vcp_log_monitor_token) {
                additionalEnv.LOG_MONITOR_TOKEN = global.__vcp_log_monitor_token;
            }
            if (this.debugMode) console.log(`[PluginManager] 注入 LOG_MONITOR_SOCK=${logMonitorSock} 到插件 ${pluginName}`);
        } else if (logMonitorSock && this.debugMode) {
            console.log(`[PluginManager] 跳过向非白名单插件 ${pluginName} 注入 LOG_MONITOR_SOCK`);
        }

        const callbackToken = issueCallbackToken(pluginName);
        if (plugin.pluginType === 'asynchronous' || callbackToken) {
            const callbackBaseUrl = pluginConfig.CALLBACK_BASE_URL || process.env.CALLBACK_BASE_URL; // Prefer plugin-specific, then global
            if (callbackBaseUrl) {
                additionalEnv.CALLBACK_BASE_URL = callbackBaseUrl;
            } else {
                if (this.debugMode) console.warn(`[PluginManager executePlugin] CALLBACK_BASE_URL not configured for asynchronous plugin ${pluginName}. Callback functionality might be impaired.`);
            }
            additionalEnv.PLUGIN_NAME_FOR_CALLBACK = pluginName;
            if (callbackToken) additionalEnv.VCP_PLUGIN_CALLBACK_TOKEN = callbackToken;
        }

        // Force Python stdio encoding to UTF-8
        additionalEnv.PYTHONIOENCODING = 'utf-8';
        const finalEnv = { ...envForProcess, ...additionalEnv };
        addTrustedStdioUpstream(plugin, finalEnv);
        stripTcrAssetEnv(finalEnv);

        if (this.debugMode && plugin.pluginType === 'asynchronous') {
            console.log(`[PluginManager executePlugin] Prepared environment for async plugin ${pluginName}.`);
        }

        const externalSignal = executionOptions?.signal || executionOptions?.callerSignal;
        if (externalSignal?.aborted) {
            const abortErr = externalSignal.reason instanceof Error
                ? externalSignal.reason
                : Object.assign(new Error(`Plugin "${pluginName}" execution aborted.`), { name: 'AbortError', code: 'ABORT_ERR' });
            throw abortErr;
        }

        return new Promise((resolve, reject) => {
            if (this.debugMode) console.log(`[PluginManager executePlugin Internal] For plugin "${pluginName}", manifest entryPoint command is: "${plugin.entryPoint.command}"`);
            const [command, ...args] = plugin.entryPoint.command.split(' ');
            if (this.debugMode) console.log(`[PluginManager executePlugin Internal] Attempting to spawn command: "${command}" with args: [${args.join(', ')}] in cwd: ${plugin.basePath}`);

            const pluginProcess = spawn(command, args, {
                cwd: plugin.basePath,
                shell: true,
                env: finalEnv,
                windowsHide: true,
                detached: process.platform !== 'win32'
            });


            const outputChunks = []; // 收集 stdout 分块，避免同步插件大输出时反复触发 ConsString 扁平化与正则回溯
            let errorOutput = '';
            let processExited = false;
            let initialResponseSent = false; // Flag for async plugins
            const isAsyncPlugin = plugin.pluginType === 'asynchronous';
            let removeAbortListener = null;
            const detachAbort = () => {
                if (removeAbortListener) {
                    removeAbortListener();
                    removeAbortListener = null;
                }
            };

            // 线性 O(N) 括号深度平衡扫描器：支持嵌套对象、格式化换行与前置杂音日志，零正则回溯
            const extractFirstStatusJsonObject = (text) => {
                if (!text || typeof text !== 'string') return null;
                const len = text.length;
                let searchFrom = 0;
                while (searchFrom < len) {
                    const startIdx = text.indexOf('{', searchFrom);
                    if (startIdx === -1) return null;
                    let depth = 0;
                    let inString = false;
                    let escape = false;
                    let endIdx = -1;
                    for (let i = startIdx; i < len; i++) {
                        const ch = text.charCodeAt(i);
                        if (inString) {
                            if (escape) {
                                escape = false;
                            } else if (ch === 92) { // '\\'
                                escape = true;
                            } else if (ch === 34) { // '"'
                                inString = false;
                            }
                            continue;
                        }
                        if (ch === 34) { // '"'
                            inString = true;
                        } else if (ch === 123) { // '{'
                            depth++;
                        } else if (ch === 125) { // '}'
                            depth--;
                            if (depth === 0) {
                                endIdx = i;
                                break;
                            }
                        }
                    }
                    if (endIdx === -1) {
                        // 当前顶层 '{' 尚未闭合，等待后续 chunk 或尝试下一个 '{'（防止前置日志含孤立 '{'）
                        const nextBrace = text.indexOf('{', startIdx + 1);
                        if (nextBrace === -1) return null;
                        searchFrom = startIdx + 1;
                        continue;
                    }
                    const candidate = text.slice(startIdx, endIdx + 1);
                    try {
                        const parsed = JSON.parse(candidate);
                        if (parsed && typeof parsed === 'object' && (parsed.status === 'success' || parsed.status === 'error')) {
                            return parsed;
                        }
                    } catch {
                        // 非合法 JSON，继续从下一个 '{' 扫描
                    }
                    searchFrom = startIdx + 1;
                }
                return null;
            };
            const isArcheryNoReply = isAsyncPlugin && executionOptions?.archeryNoReply === true;
            const noReplyGraceMs = Number.isFinite(Number(executionOptions?.archeryNoReplyGraceMs))
                ? Math.max(0, Number(executionOptions.archeryNoReplyGraceMs))
                : 3000;

            const timeoutDuration = plugin.communication.timeout || (isAsyncPlugin ? 1800000 : 60000); // Use manifest timeout, or 30min for async, 1min for sync

            const timeoutId = setTimeout(() => {
                if (!processExited && !initialResponseSent && isAsyncPlugin) {
                    // For async, if initial response not sent by timeout, it's an error for that phase
                    console.error(`[PluginManager executePlugin Internal] Async plugin "${pluginName}" initial response timed out after ${timeoutDuration}ms.`);
                    this._killProcessTree(pluginProcess.pid, pluginName);
                    reject(Object.assign(new Error(`Plugin "${pluginName}" initial response timed out.`), { code: 'STDIO_TOOL_TIMEOUT' }));
                } else if (!processExited && !isAsyncPlugin) {
                    // For sync plugins, or if async initial response was sent but process hangs
                    console.error(`[PluginManager executePlugin Internal] Plugin "${pluginName}" execution timed out after ${timeoutDuration}ms.`);
                    this._killProcessTree(pluginProcess.pid, pluginName);
                    reject(Object.assign(new Error(`Plugin "${pluginName}" execution timed out.`), { code: 'STDIO_TOOL_TIMEOUT' }));
                } else if (!processExited && isAsyncPlugin && initialResponseSent) {
                    // Async plugin's initial response was sent, but the process is still running (e.g. for background tasks)
                    // We let it run, but log if it exceeds the overall timeout.
                    // The process will be managed by its own non-daemon threads.
                    if (this.debugMode) console.log(`[PluginManager executePlugin Internal] Async plugin "${pluginName}" process is still running in background after timeout. This is expected for non-daemon threads.`);
                }
            }, timeoutDuration);

            const resolveArcheryNoReplySilent = (reason) => {
                if (!isArcheryNoReply || processExited || initialResponseSent) return false;
                initialResponseSent = true;
                if (this.debugMode) {
                    console.log(`[PluginManager executePlugin Internal] Async no-reply plugin "${pluginName}" resolved silently. reason=${reason}`);
                }
                resolve({
                    status: "success",
                    __vcpArcheryNoReplySilent: true,
                    result: {
                        status: "success",
                        noReply: true,
                        __vcpArcheryNoReplySilent: true,
                        toolName: pluginName,
                        message: `Async no-reply tool "${pluginName}" accepted silently (${reason}).`
                    }
                });
                return true;
            };

            const noReplyTimerId = isArcheryNoReply ? setTimeout(() => {
                if (resolveArcheryNoReplySilent(`no_response_after_${noReplyGraceMs}ms`)) detachAbort();
            }, noReplyGraceMs) : null;

            if (externalSignal && typeof externalSignal.addEventListener === 'function') {
                const onAbort = () => {
                    detachAbort();
                    if (processExited || (isAsyncPlugin && initialResponseSent)) return;
                    clearTimeout(timeoutId);
                    if (noReplyTimerId) clearTimeout(noReplyTimerId);
                    this._killProcessTree(pluginProcess.pid, pluginName);
                    const abortErr = externalSignal.reason instanceof Error
                        ? externalSignal.reason
                        : Object.assign(new Error(`Plugin "${pluginName}" execution aborted.`), { name: 'AbortError', code: 'ABORT_ERR' });
                    reject(abortErr);
                };
                if (externalSignal.aborted) {
                    onAbort();
                } else {
                    externalSignal.addEventListener('abort', onAbort, { once: true });
                    removeAbortListener = () => {
                        try { externalSignal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
                    };
                }
            }

            pluginProcess.stdout.setEncoding('utf8');
            pluginProcess.stdout.on('data', (data) => {
                if (processExited || (isAsyncPlugin && initialResponseSent)) {
                    // If async and initial response sent, or process exited, ignore further stdout for this Promise.
                    if (this.debugMode && isAsyncPlugin && initialResponseSent) console.log(`[PluginManager executePlugin Internal] Async plugin ${pluginName} (initial response sent) produced more stdout: ${data.substring(0, 100)}...`);
                    return;
                }
                outputChunks.push(data);

                // 同步插件固定在 exit 事件一次性拼接并解析，绝不在每个 64KB chunk 上重复扫描几十 MB 缓冲区
                if (!isAsyncPlugin) {
                    return;
                }

                // 异步插件首包探测：只有当新到达的分块包含 '}' 时才可能刚闭合一个顶层 JSON 对象
                if (!data.includes('}')) {
                    return;
                }

                const currentAsyncBuffer = outputChunks.join('');
                const parsedOutput = extractFirstStatusJsonObject(currentAsyncBuffer);
                if (parsedOutput && !initialResponseSent) {
                    if (noReplyTimerId) clearTimeout(noReplyTimerId);
                    outputChunks.length = 0; // 首包已提取，释放缓冲区防止后台长耗时任务 stdout 累积占内存
                    if (isArcheryNoReply && parsedOutput.status === "success") {
                        resolveArcheryNoReplySilent('initial_success_json');
                        detachAbort();
                        return;
                    }
                    if (this.debugMode) console.log(`[PluginManager executePlugin Internal] Async plugin "${pluginName}" sent initial JSON response. Resolving promise.`);
                    initialResponseSent = true;
                    detachAbort();
                    resolve(parsedOutput);
                }
            });

            pluginProcess.stderr.setEncoding('utf8');
            pluginProcess.stderr.on('data', (data) => {
                errorOutput += data;
                if (this.debugMode) console.warn(`[PluginManager executePlugin Internal stderr] Plugin "${pluginName}": ${data.trim()}`);
            });

            pluginProcess.on('error', (err) => {
                processExited = true; clearTimeout(timeoutId);
                detachAbort();
                if (noReplyTimerId) clearTimeout(noReplyTimerId);
                if (!initialResponseSent) { // Only reject if initial response (for async) or any response (for sync) hasn't been sent
                    reject(new Error(`Failed to start plugin "${pluginName}": ${err.message}`));
                } else if (this.debugMode) {
                    console.error(`[PluginManager executePlugin Internal] Error after initial response for async plugin "${pluginName}": ${err.message}. Process might have been expected to continue.`);
                }
            });

            pluginProcess.on('exit', (code, signal) => {
                processExited = true;
                detachAbort();
                clearTimeout(timeoutId); // Clear the main timeout once the process exits.
                if (noReplyTimerId) clearTimeout(noReplyTimerId);

                if (isAsyncPlugin && initialResponseSent) {
                    // For async plugins where initial response was already sent, log exit but don't re-resolve/reject.
                    if (this.debugMode) console.log(`[PluginManager executePlugin Internal] Async plugin "${pluginName}" process exited with code ${code}, signal ${signal} after initial response was sent.`);
                    return;
                }

                // If we are here, it's either a sync plugin, or an async plugin whose initial response was NOT sent before exit.

                if (signal === 'SIGKILL' || signal === 'SIGTERM') { // Typically means timeout killed it
                    if (!initialResponseSent) reject(new Error(`Plugin "${pluginName}" execution timed out or was killed.`));
                    return;
                }

                const finalStdout = outputChunks.join('').trim();
                outputChunks.length = 0;
                try {
                    let parsedOutput = null;
                    try {
                        parsedOutput = JSON.parse(finalStdout);
                    } catch (directParseErr) {
                        // 若 stdout 前后混有非 JSON 调试行，回退至线性括号平衡提取器捞取完整状态 JSON
                        parsedOutput = extractFirstStatusJsonObject(finalStdout);
                        if (!parsedOutput) throw directParseErr;
                    }
                    if (parsedOutput && (parsedOutput.status === "success" || parsedOutput.status === "error")) {
                        if (code !== 0 && parsedOutput.status === "success" && this.debugMode) {
                            console.warn(`[PluginManager executePlugin Internal] Plugin "${pluginName}" exited with code ${code} but reported success in JSON. Trusting JSON.`);
                        }
                        if (code === 0 && parsedOutput.status === "error" && this.debugMode) {
                            console.warn(`[PluginManager executePlugin Internal] Plugin "${pluginName}" exited with code 0 but reported error in JSON. Trusting JSON.`);
                        }
                        if (errorOutput.trim()) parsedOutput.pluginStderr = errorOutput.trim();

                        if (!initialResponseSent) resolve(parsedOutput); // Ensure resolve only once
                        else if (this.debugMode) console.log(`[PluginManager executePlugin Internal] Plugin ${pluginName} exited, initial async response already sent.`);
                        return;
                    }
                    if (this.debugMode) console.warn(`[PluginManager executePlugin Internal] Plugin "${pluginName}" final stdout was not in the expected JSON format: ${finalStdout.substring(0, 100)}`);
                } catch (e) {
                    if (this.debugMode) console.warn(`[PluginManager executePlugin Internal] Failed to parse final stdout JSON from plugin "${pluginName}". Error: ${e.message}. Stdout: ${finalStdout.substring(0, 100)}`);
                }

                if (!initialResponseSent) { // Only reject if no response has been sent yet
                    if (isArcheryNoReply && code === 0) {
                        initialResponseSent = true;
                        if (this.debugMode) {
                            console.log(`[PluginManager executePlugin Internal] Async no-reply plugin "${pluginName}" exited with code 0 before initial JSON. Resolving silently.`);
                        }
                        resolve({
                            status: "success",
                            __vcpArcheryNoReplySilent: true,
                            result: {
                                status: "success",
                                noReply: true,
                                __vcpArcheryNoReplySilent: true,
                                toolName: pluginName,
                                message: `Async no-reply tool "${pluginName}" exited successfully before initial JSON.`
                            }
                        });
                    } else if (code !== 0) {
                        let detailedError = `Plugin "${pluginName}" exited with code ${code}.`;
                        if (finalStdout) detailedError += ` Stdout: ${finalStdout.substring(0, 200)}`;
                        if (errorOutput.trim()) detailedError += ` Stderr: ${errorOutput.trim().substring(0, 200)}`;
                        reject(new Error(detailedError));
                    } else {
                        // Exit code 0, but no valid initial JSON response was sent/parsed.
                        reject(new Error(`Plugin "${pluginName}" exited successfully but did not provide a valid initial JSON response. Stdout: ${finalStdout.substring(0, 200)}`));
                    }
                }
            });

            try {
                if (inputData !== undefined && inputData !== null) {
                    pluginProcess.stdin.write(inputData.toString());
                }
                pluginProcess.stdin.end();
            } catch (e) {
                console.error(`[PluginManager executePlugin Internal] Stdin write error for "${pluginName}": ${e.message}`);
                if (!initialResponseSent) { // Only reject if no response has been sent yet
                    reject(new Error(`Stdin write error for "${pluginName}": ${e.message}`));
                }
            }
        });
    }

    handleApprovalResponse(requestId, approved, reason) {
        const approval = this.pendingApprovals.get(requestId);
        if (approval) {
            this.pendingApprovals.delete(requestId);
            clearTimeout(approval.timeoutId);

            // 用户已经响应,把对应的 VCPLog 缓存条目清除,避免后续重连时把已处理的审核请求补发
            try {
                if (this.webSocketServer && typeof this.webSocketServer.cancelVcpLogApprovalCache === 'function') {
                    this.webSocketServer.cancelVcpLogApprovalCache(requestId);
                }
            } catch (e) {
                if (this.debugMode) console.warn(`[PluginManager] cancelVcpLogApprovalCache failed for ${requestId}: ${e.message}`);
            }

            const normalizedReason = typeof reason === 'string' ? reason.trim() : '';

            if (!approved) approval.markRejected?.();
            if (approved) {
                if (this.debugMode && normalizedReason) {
                    console.log(`[PluginManager] Manual approval for ${requestId} included user note: ${normalizedReason.substring(0, 300)}`);
                }
                approval.resolve(normalizedReason ? { userFeedback: normalizedReason } : undefined);
            } else if (approval.notifyAiOnReject === false) {
                // 静默拒绝只屏蔽“无用户输入”的回执；用户在审核框中填写的反馈必须优先回传给 AI。
                if (normalizedReason) {
                    if (this.debugMode) {
                        console.log(`[PluginManager] Silent manual rejection for ${requestId} carries user feedback to AI: ${normalizedReason.substring(0, 300)}`);
                    }
                    approval.resolve({ silentRejected: true, userFeedback: normalizedReason });
                } else {
                    if (this.debugMode) {
                        console.log(`[PluginManager] Silent manual rejection for ${requestId} without user note; nothing returned to AI.`);
                    }
                    approval.resolve({ silentRejected: true });
                }
            } else {
                const rejectionMessage = normalizedReason
                    ? `Manual approval was REJECTED by user. User reason: ${normalizedReason}`
                    : 'Manual approval was REJECTED by user.';
                approval.reject(new Error(JSON.stringify({
                    plugin_error: rejectionMessage,
                    error_type: 'approval_rejected',
                    rejected_by_user: true
                })));
            }
            return true;
        }
        return false;
    }

    initializeServices(app, adminApiRouter, projectBasePath) {
        if (!app) {
            console.error('[PluginManager] Cannot initialize services without Express app instance.');
            return;
        }
        if (!adminApiRouter) {
            console.error('[PluginManager] Cannot initialize services without adminApiRouter instance.');
            return;
        }
        if (!projectBasePath) {
            console.error('[PluginManager] Cannot initialize services without projectBasePath.'); // Keep error
            return;
        }
        console.log('[PluginManager] Initializing service plugins...'); // Keep
        for (const [name, serviceData] of this.serviceModules) {
            try {
                const pluginConfig = this._getPluginConfig(serviceData.manifest);
                const manifest = serviceData.manifest;
                const module = serviceData.module;

                // 新的、带命名空间的API路由注册机制
                if (manifest.hasApiRoutes && typeof module.registerApiRoutes === 'function') {
                    if (this.debugMode) console.log(`[PluginManager] Registering namespaced API routes for service plugin: ${name}`);
                    const pluginRouter = express.Router();
                    // 将 router 和其他上下文传递给插件
                    module.registerApiRoutes(pluginRouter, pluginConfig, projectBasePath, this.webSocketServer);
                    // 统一挂载到带命名空间的前缀下
                    app.use(`/api/plugins/${name}`, pluginRouter);
                    if (this.debugMode) console.log(`[PluginManager] Mounted API routes for ${name} at /api/plugins/${name}`);
                }

                // VCPLog 特殊处理：注入 WebSocketServer 的广播函数
                if (name === 'VCPLog' && this.webSocketServer && typeof module.setBroadcastFunctions === 'function') {
                    if (typeof this.webSocketServer.broadcastVCPInfo === 'function') {
                        module.setBroadcastFunctions(this.webSocketServer.broadcastVCPInfo);
                        if (this.debugMode) console.log(`[PluginManager] Injected broadcastVCPInfo into VCPLog.`);
                    } else {
                        console.warn(`[PluginManager] WebSocketServer is missing broadcastVCPInfo function. VCPInfo will not be broadcastable.`);
                    }
                }

                // 兼容旧的、直接在 app 上注册的 service 插件
                if (typeof module.registerRoutes === 'function') {
                    if (this.debugMode) console.log(`[PluginManager] Registering legacy routes for service plugin: ${name}`);
                    if (module.registerRoutes.length >= 4) {
                        if (this.debugMode) console.log(`[PluginManager] Calling new-style legacy registerRoutes for ${name} (4+ args).`);
                        module.registerRoutes(app, adminApiRouter, pluginConfig, projectBasePath);
                    } else {
                        if (this.debugMode) console.log(`[PluginManager] Calling legacy-style registerRoutes for ${name} (3 args).`);
                        module.registerRoutes(app, pluginConfig, projectBasePath);
                    }
                }

            } catch (e) {
                console.error(`[PluginManager] Error initializing service plugin ${name}:`, e); // Keep error
            }
        }
        console.log('[PluginManager] Service plugins initialized.'); // Keep
    }
    // --- 新增分布式插件管理方法 ---
    registerDistributedTools(serverId, tools, serverName = null) {
        if (this.debugMode) console.log(`[PluginManager] Registering ${tools.length} tools from distributed server: ${serverId}`);
        const acceptedTools = [];
        for (const toolManifest of tools) {
            if (!toolManifest.name || !toolManifest.pluginType || !toolManifest.entryPoint) {
                if (this.debugMode) console.warn(`[PluginManager] Invalid manifest from ${serverId} for tool '${toolManifest.name}'. Skipping.`);
                continue;
            }

            // 标记为分布式插件并存储其来源服务器ID（浅拷贝避免污染原对象）
            const normalizedManifest = { ...toolManifest };
            normalizedManifest.isDistributed = true;
            normalizedManifest.serverId = serverId;

            // 在显示名称前加上[云端]前缀（避免重连或重复注册时叠加前缀）
            const rawDisplayName = String(normalizedManifest.displayName || normalizedManifest.name);
            normalizedManifest.displayName = rawDisplayName.startsWith('[云端] ')
                ? rawDisplayName
                : `[云端] ${rawDisplayName}`;

            acceptedTools.push(normalizedManifest);

            const existing = this.plugins.get(toolManifest.name);
            if (existing && existing.isDistributed !== true) {
                if (this.debugMode) console.warn(`[PluginManager] Distributed tool '${toolManifest.name}' from ${serverId} conflicts with an existing local tool in primary map; delegated to distributedRouter.`);
                continue;
            }
            if (existing && existing.serverId !== serverId) {
                console.log(`[PluginManager] Reassigning distributed tool '${toolManifest.name}' from ${existing.serverId} to ${serverId}.`);
            }

            this.plugins.set(normalizedManifest.name, normalizedManifest);
            console.log(`[PluginManager] Registered distributed tool: ${normalizedManifest.displayName} (${normalizedManifest.name}) from ${serverId}`);
        }
        if (this.distributedRouter && typeof this.distributedRouter.onRegisterServerTools === 'function') {
            this.distributedRouter.onRegisterServerTools(serverId, acceptedTools, serverName);
        }
        // 注册后重建描述，以包含新插件
        this.buildVCPDescription();
        this._scheduleJevRegistryRebuild('distributed_register');
        this.emit('tools_changed', { reason: 'distributed_register', serverId });
        return acceptedTools;
    }

    recordDistributedServerIpReport(serverId, ipData = {}) {
        if (this.distributedRouter && typeof this.distributedRouter.onServerIpReport === 'function') {
            this.distributedRouter.onServerIpReport(serverId, ipData);
        }
    }

    unregisterAllDistributedTools(serverId) {
        if (this.debugMode) console.log(`[PluginManager] Unregistering all tools from distributed server: ${serverId}`);
        const failoverState = (this.distributedRouter && typeof this.distributedRouter.onUnregisterServerTools === 'function')
            ? this.distributedRouter.onUnregisterServerTools(serverId)
            : null;
        const failoverTools = failoverState?.failoverTools || new Map();

        let unregisteredCount = 0;
        let failoverCount = 0;
        const unregisteredPluginNames = [];
        const unregisteredManifests = [];
        for (const [name, manifest] of this.plugins.entries()) {
            if (manifest.isDistributed && manifest.serverId === serverId) {
                const fallback = failoverTools.get(name);
                if (fallback && fallback.manifest) {
                    this.plugins.set(name, fallback.manifest);
                    failoverCount++;
                    console.log(`[PluginManager] Failover distributed tool '${name}' from disconnected ${serverId} to active ${fallback.serverId}.`);
                    continue;
                }
                unregisteredPluginNames.push(name);
                unregisteredManifests.push(JSON.parse(JSON.stringify(manifest)));
            }
        }
        if (unregisteredPluginNames.length > 0) {
            this.emit('distributed_tools_offline', { serverId, pluginNames: unregisteredPluginNames, manifests: unregisteredManifests });
        }
        for (const name of unregisteredPluginNames) {
            if (this.plugins.delete(name)) {
                unregisteredCount++;
                if (this.debugMode) console.log(`  - Unregistered: ${name}`);
            }
        }
        if (unregisteredCount > 0 || failoverCount > 0) {
            if (unregisteredCount > 0) {
                console.log(`[PluginManager] Unregistered ${unregisteredCount} tools from server ${serverId}.`);
            }
            // 注销后重建描述
            this.buildVCPDescription();
            this._scheduleJevRegistryRebuild('distributed_unregister');
            this.emit('tools_changed', { reason: 'distributed_unregister', serverId, pluginNames: unregisteredPluginNames });
        }
        this.clearDistributedStaticPlaceholders(serverId);
    }

    // 新增：更新分布式静态占位符
    updateDistributedStaticPlaceholders(serverId, serverName, placeholders) {
        if (!placeholders || typeof placeholders !== 'object' || Array.isArray(placeholders)) return false;
        const updates = Object.entries(placeholders);
        if (updates.length > 64) return false;

        const owned = new Set();
        let distributedCount = 0;
        for (const [key, entry] of this.staticPlaceholderValues) {
            if (entry?.serverId && entry.serverId !== 'local') distributedCount++;
            if (entry?.serverId === serverId) owned.add(key);
        }

        const staged = new Map();
        for (const [key, value] of updates) {
            const placeholder = key.match(/^(?:\{\{([A-Za-z0-9_.-]{1,96})\}\}|([A-Za-z0-9_.-]{1,96}))$/)?.slice(1).find(Boolean);
            if (!placeholder || staged.has(placeholder)) return false;
            const aliases = [placeholder, `{{${placeholder}}}`];
            if (aliases.some(alias => this.staticPlaceholderValues.has(alias)
                && this.staticPlaceholderValues.get(alias)?.serverId !== serverId)) return false;

            let nodes = 0;
            const bounded = (item, depth = 0) => {
                if (++nodes > 1024 || depth > 12) return false;
                if (item === null || typeof item === 'boolean'
                    || (typeof item === 'number' && Number.isFinite(item))) return true;
                if (typeof item === 'string') return Buffer.byteLength(item) <= 16 * 1024;
                return item && typeof item === 'object' && Object.entries(item).every(([name, child]) =>
                    Buffer.byteLength(name) <= 128 && bounded(child, depth + 1));
            };
            if (typeof value !== 'string'
                && (!value || typeof value !== 'object' || Array.isArray(value) || value.vcp_dynamic_fold !== true)) return false;
            if (!bounded(value) || Buffer.byteLength(JSON.stringify(value)) > 16 * 1024) return false;
            // 兼容 JSON 折叠对象与共享文本折叠协议
            let parsedValue = value;
            if (typeof value === 'string') {
                const trimmedValue = value.trim();
                parsedValue = trimmedValue;

                if (trimmedValue.startsWith('{')) {
                    try {
                        const jsonObj = JSON.parse(trimmedValue);
                        if (jsonObj && jsonObj.vcp_dynamic_fold === true) {
                            parsedValue = jsonObj; // 保持对象形式以供折叠处理
                        }
                    } catch (e) {
                        if (hasFoldMarkers(trimmedValue)) {
                            parsedValue = buildDynamicFoldObject({
                                content: trimmedValue,
                                pluginDescription: placeholder,
                                strategy: 'toolbox_block_similarity'
                            });
                        }
                    }
                } else if (hasFoldMarkers(trimmedValue)) {
                    parsedValue = buildDynamicFoldObject({
                        content: trimmedValue,
                        pluginDescription: placeholder,
                        strategy: 'toolbox_block_similarity'
                    });
                }
            }

            nodes = 0;
            if (!bounded(parsedValue) || Buffer.byteLength(JSON.stringify(parsedValue)) > 16 * 1024) return false;
            // 保留已存在的同节点键形态；新值统一存为无括号键。
            const storedKey = aliases.find(alias => owned.has(alias)) || placeholder;
            staged.set(placeholder, { storedKey, value: parsedValue });
        }

        const additions = [...staged.values()].filter(item => !owned.has(item.storedKey)).length;
        if (owned.size + additions > 64 || distributedCount + additions > 512) return false;

        for (const { storedKey, value } of staged.values()) {
            this.staticPlaceholderValues.set(storedKey, { value, serverId });
        }
        if (this.debugMode) {
            console.log(`[PluginManager] Updated ${staged.size} distributed static placeholders (${serverId}).`);
        }
        return true;
    }

    // 新增：清理分布式静态占位符
    clearDistributedStaticPlaceholders(serverId) {
        const placeholdersToRemove = [];

        for (const [placeholder, entry] of this.staticPlaceholderValues.entries()) {
            if (entry && entry.serverId === serverId) {
                placeholdersToRemove.push(placeholder);
            }
        }

        for (const placeholder of placeholdersToRemove) {
            this.staticPlaceholderValues.delete(placeholder);
            if (this.debugMode) {
                console.log(`[PluginManager] Removed distributed placeholder ${placeholder} from disconnected server ${serverId}`);
            }
        }

        if (placeholdersToRemove.length > 0) {
            console.log(`[PluginManager] Cleared ${placeholdersToRemove.length} static placeholders from disconnected server ${serverId}.`);
        }
    }

    // --- 新增方法 ---
    async hotReloadPluginsAndOrder() {
        console.log('[PluginManager] Hot reloading plugins and preprocessor order...');
        // 重新加载所有插件，这将自动应用新的顺序
        await this.loadPlugins();
        console.log('[PluginManager] Hot reload complete.');
        return this.getPreprocessorOrder();
    }

    _normalizePluginCommands(manifest) {
        const commands = manifest?.capabilities?.invocationCommands;
        if (!Array.isArray(commands)) return [];
        return commands.map((cmd, index) => {
            const identifier = cmd.commandIdentifier || cmd.command || cmd.name || `command_${index + 1}`;
            return {
                commandIdentifier: cmd.commandIdentifier || null,
                command: cmd.command || null,
                name: cmd.name || null,
                identifier,
                shortDescription: cmd.shortDescription || null,
                invocation: cmd.invocation || null,
                parameters: cmd.parameters || cmd.args || null,
                description: cmd.description || '',
                example: cmd.example || null
            };
        });
    }

    _summarizePluginRegistryEntry(manifest, enabled, extra = {}) {
        const isDistributed = !!manifest.isDistributed;
        const commands = this._normalizePluginCommands(manifest);
        const placeholderKey = `VCP${manifest.name}`;
        const infPlaceholderKey = `Inf${manifest.name}`;
        return {
            name: manifest.name,
            displayName: manifest.displayName || manifest.name,
            description: manifest.description || '',
            version: manifest.version || null,
            pluginType: manifest.pluginType || 'unknown',
            enabled,
            status: enabled ? 'enabled' : 'disabled',
            origin: isDistributed ? 'cloud' : 'local',
            isDistributed,
            serverId: manifest.serverId || null,
            requiresAdmin: !!manifest.requiresAdmin,
            hasApiRoutes: !!manifest.hasApiRoutes,
            communicationProtocol: manifest.communication?.protocol || null,
            commandCount: commands.length,
            commands: commands.map(cmd => cmd.identifier),
            agentCallable: manifest.agentCallable !== false,
            placeholder: commands.length > 0 && manifest.agentCallable !== false ? `{{${placeholderKey}}}` : null,
            infPlaceholder: commands.length > 0 && manifest.agentCallable !== false ? `{{${infPlaceholderKey}}}` : null,
            basePath: manifest.basePath || null,
            manifestFile: extra.manifestFile || (enabled ? manifestFileName : `${manifestFileName}.block`),
            folderName: extra.folderName || null
        };
    }

    async _discoverDisabledPluginManifests() {
        const disabledPlugins = [];
        const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
        for (const folder of pluginFolders) {
            if (!folder.isDirectory()) continue;
            const pluginPath = path.join(PLUGIN_DIR, folder.name);
            const blockedManifestPath = path.join(pluginPath, `${manifestFileName}.block`);
            try {
                const manifestContent = await fs.readFile(blockedManifestPath, 'utf-8');
                const manifest = JSON.parse(manifestContent);
                if (!manifest.name) continue;
                manifest.basePath = pluginPath;
                disabledPlugins.push({
                    manifest,
                    folderName: folder.name,
                    manifestPath: blockedManifestPath
                });
            } catch (error) {
                if (error.code !== 'ENOENT' && this.debugMode) {
                    console.warn(`[PluginManager] Error reading disabled plugin manifest in ${folder.name}: ${error.message}`);
                }
            }
        }
        return disabledPlugins;
    }

    async listPluginRegistry() {
        const pluginDataMap = new Map();

        for (const manifest of this.plugins.values()) {
            if (!manifest || !manifest.name) continue;
            pluginDataMap.set(manifest.name, this._summarizePluginRegistryEntry(manifest, true));
        }

        const disabledPlugins = await this._discoverDisabledPluginManifests();
        for (const item of disabledPlugins) {
            if (pluginDataMap.has(item.manifest.name)) continue;
            pluginDataMap.set(
                item.manifest.name,
                this._summarizePluginRegistryEntry(item.manifest, false, {
                    manifestFile: `${manifestFileName}.block`,
                    folderName: item.folderName
                })
            );
        }

        const plugins = Array.from(pluginDataMap.values()).sort((a, b) => {
            if (a.origin !== b.origin) return a.origin.localeCompare(b.origin);
            if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
            return a.name.localeCompare(b.name);
        });

        return {
            status: 'success',
            total: plugins.length,
            enabledCount: plugins.filter(p => p.enabled).length,
            disabledCount: plugins.filter(p => !p.enabled).length,
            cloudCount: plugins.filter(p => p.isDistributed).length,
            localCount: plugins.filter(p => !p.isDistributed).length,
            plugins
        };
    }

    async getPluginRegistryDetail(pluginName) {
        const name = String(pluginName || '').trim();
        if (!name) {
            throw new Error('pluginName is required.');
        }

        let manifest = this.plugins.get(name);
        let enabled = !!manifest;
        let folderName = manifest?.basePath ? path.basename(manifest.basePath) : null;
        let manifestFile = manifestFileName;

        if (!manifest) {
            const disabledPlugins = await this._discoverDisabledPluginManifests();
            const disabled = disabledPlugins.find(item => item.manifest.name === name);
            if (!disabled) {
                throw new Error(`Plugin "${name}" not found.`);
            }
            manifest = disabled.manifest;
            enabled = false;
            folderName = disabled.folderName;
            manifestFile = `${manifestFileName}.block`;
        }

        const commands = this._normalizePluginCommands(manifest);
        const placeholderKey = `VCP${manifest.name}`;
        const infPlaceholderKey = `Inf${manifest.name}`;
        const descriptionEntry = this.individualPluginDescriptions.get(placeholderKey) || null;
        const infDescriptionEntry = this.getIndividualInfDescriptions().get(infPlaceholderKey) || null;

        return {
            status: 'success',
            plugin: {
                ...this._summarizePluginRegistryEntry(manifest, enabled, { folderName, manifestFile }),
                author: manifest.author || null,
                manifestVersion: manifest.manifestVersion || null,
                entryPoint: manifest.entryPoint || null,
                communication: manifest.communication || null,
                configSchema: manifest.configSchema || null,
                capabilities: manifest.capabilities || null,
                commands,
                placeholderDescription: descriptionEntry,
                infPlaceholderDescription: infDescriptionEntry,
                rawManifest: manifest
            }
        };
    }

    async _findLocalPluginManifestPaths(pluginName) {
        const name = String(pluginName || '').trim();
        if (!name) {
            throw new Error('pluginName is required.');
        }

        const pluginFolders = await fs.readdir(PLUGIN_DIR, { withFileTypes: true });
        for (const folder of pluginFolders) {
            if (!folder.isDirectory()) continue;

            const pluginPath = path.join(PLUGIN_DIR, folder.name);
            const enabledManifestPath = path.join(pluginPath, manifestFileName);
            const disabledManifestPath = `${enabledManifestPath}.block`;

            for (const candidate of [
                { manifestPath: enabledManifestPath, enabled: true },
                { manifestPath: disabledManifestPath, enabled: false }
            ]) {
                try {
                    const manifestContent = await fs.readFile(candidate.manifestPath, 'utf-8');
                    const manifest = JSON.parse(manifestContent);
                    if (manifest.name === name) {
                        return {
                            pluginPath,
                            folderName: folder.name,
                            manifest,
                            enabled: candidate.enabled,
                            enabledManifestPath,
                            disabledManifestPath
                        };
                    }
                } catch (error) {
                    if (error.code !== 'ENOENT' && this.debugMode) {
                        console.warn(`[PluginManager] Error checking manifest for ${folder.name}: ${error.message}`);
                    }
                }
            }
        }

        throw new Error(`Local plugin "${name}" not found.`);
    }

    _assertPluginToggleAllowed(pluginName, enable, manifest = null) {
        const toggleAllowedTypes = new Set(['synchronous', 'asynchronous', 'static']);
        const protectedPlugins = new Set([
            'PluginManager',
            'UserAuth',
            'VCPLog',
            'VCPInfo',
            'VCPToolBridge'
        ]);

        if (!enable && protectedPlugins.has(pluginName)) {
            throw new Error(`Plugin "${pluginName}" is protected and cannot be disabled by PluginManager.`);
        }

        if (manifest && !toggleAllowedTypes.has(manifest.pluginType)) {
            throw new Error(`Plugin "${pluginName}" is type "${manifest.pluginType}". PluginManager can only enable/disable synchronous, asynchronous, and static plugins.`);
        }
    }

    async setLocalPluginEnabled(pluginName, enable) {
        if (typeof enable !== 'boolean') {
            throw new Error('enable must be a boolean.');
        }

        const name = String(pluginName || '').trim();

        const loadedManifest = this.plugins.get(name);
        if (loadedManifest?.isDistributed) {
            throw new Error(`Plugin "${name}" is a cloud/distributed tool and cannot be enabled or disabled locally.`);
        }

        const target = await this._findLocalPluginManifestPaths(name);
        this._assertPluginToggleAllowed(name, enable, target.manifest);

        if (target.manifest.isDistributed) {
            throw new Error(`Plugin "${name}" is marked as distributed and cannot be toggled locally.`);
        }

        if (enable && target.enabled) {
            return {
                status: 'success',
                changed: false,
                message: `插件 ${name} 已经是启用状态。`,
                plugin: this._summarizePluginRegistryEntry(target.manifest, true, {
                    folderName: target.folderName,
                    manifestFile: manifestFileName
                })
            };
        }

        if (!enable && !target.enabled) {
            return {
                status: 'success',
                changed: false,
                message: `插件 ${name} 已经是禁用状态。`,
                plugin: this._summarizePluginRegistryEntry(target.manifest, false, {
                    folderName: target.folderName,
                    manifestFile: `${manifestFileName}.block`
                })
            };
        }

        if (enable) {
            await fs.rename(target.disabledManifestPath, target.enabledManifestPath);
        } else {
            await fs.rename(target.enabledManifestPath, target.disabledManifestPath);
        }

        await this.loadPlugins();

        if (this.webSocketServer && typeof this.webSocketServer.broadcastToAdminPanel === 'function') {
            this.webSocketServer.broadcastToAdminPanel({
                type: 'plugins-reloaded',
                message: `Plugin ${name} has been ${enable ? 'enabled' : 'disabled'} by PluginManager.`
            });
        }

        const detail = await this.getPluginRegistryDetail(name);
        return {
            status: 'success',
            changed: true,
            message: `插件 ${name} 已${enable ? '启用' : '禁用'}。`,
            plugin: detail.plugin
        };
    }

    async enableLocalPlugin(pluginName) {
        return this.setLocalPluginEnabled(pluginName, true);
    }

    async disableLocalPlugin(pluginName) {
        return this.setLocalPluginEnabled(pluginName, false);
    }

    getPreprocessorOrder() {
        // 返回所有已发现、已排序的真实预处理器和虚拟管线阶段。
        return this.preprocessorOrder.map(name => {
            const virtualStage = PREPROCESSOR_VIRTUAL_STAGES[name];
            if (virtualStage) {
                return { ...virtualStage };
            }

            const manifest = this.plugins.get(name);
            return {
                name: name,
                kind: 'preprocessor',
                displayName: manifest ? manifest.displayName : name,
                description: manifest ? manifest.description : 'N/A'
            };
        });
    }
    startPluginWatcher() {
        if (this.pluginWatcher) {
            if (this.debugMode) console.log('[PluginManager] Plugin file watcher is already running.');
            return this.pluginWatcher;
        }
        if (this.debugMode) console.log('[PluginManager] Starting plugin file watcher...');

        // 强约束：只监听各插件根目录下的 plugin-manifest.json / plugin-manifest.json.block。
        // depth: 1 严格限定只下潜到 Plugin/<PluginName> 这一层，深层子目录完全不建立文件系统监听句柄；
        // ignored 函数在递归入口处立即阻断所有与 manifest 无关的子目录和文件，避免任何运行时数据（如浏览器 Profile）被扫描。
        this.pluginWatcher = chokidar.watch(PLUGIN_DIR, {
            depth: 1,
            ignored: (targetPath, stats) => {
                if (!targetPath) return false;
                const normalized = targetPath.replace(/\\/g, '/');
                if (normalized === PLUGIN_DIR.replace(/\\/g, '/')) return false;

                const base = path.basename(targetPath);
                if (base.startsWith('.')) return true;

                // 目录层级判断：只允许 Plugin/<PluginFolder>，禁止进入第三层及以后的子目录
                const rel = path.relative(PLUGIN_DIR, targetPath);
                const segments = rel.split(/[\\/]/).filter(Boolean);

                if (stats ? stats.isDirectory() : !base.includes('.')) {
                    // segments.length >= 2 说明已经进入插件子文件夹内部（如 Plugin/ChromeBridge/managed-profile）
                    return segments.length >= 2;
                }

                // 文件层级判断：只接收 segments.length === 2 且名字匹配 manifestFileName 的文件
                if (segments.length !== 2) return true;
                return base !== manifestFileName && base !== `${manifestFileName}.block`;
            },
            persistent: true,
            ignoreInitial: true,
            awaitWriteFinish: {
                stabilityThreshold: 500,
                pollInterval: 100
            }
        });

        const filterManifest = (filePath) => {
            const rel = path.relative(PLUGIN_DIR, filePath);
            const segments = rel.split(/[\\/]/).filter(Boolean);
            if (segments.length !== 2) return false;
            const fileName = path.basename(filePath);
            return fileName === manifestFileName || fileName === `${manifestFileName}.block`;
        };

        const enqueueManifestChange = (eventType, filePath) => {
            if (filterManifest(filePath)) this.handlePluginManifestChange(eventType, filePath);
        };

        this.pluginWatcher
            .on('add', filePath => enqueueManifestChange('add', filePath))
            .on('change', filePath => enqueueManifestChange('change', filePath))
            .on('unlink', filePath => enqueueManifestChange('unlink', filePath))
            .on('error', error => console.error('[PluginManager] Plugin watcher error:', error));

        console.log(`[PluginManager] Chokidar is now watching ${PLUGIN_DIR} (depth: 1, strict manifest filter).`);
        return this.pluginWatcher;
    }

    _getManifestRuntimeSignature(manifest) {
        const capabilities = { ...(manifest.capabilities || {}) };
        delete capabilities.invocationCommands;

        return JSON.stringify({
            name: manifest.name,
            pluginType: manifest.pluginType,
            entryPoint: manifest.entryPoint,
            communication: manifest.communication,
            configSchema: manifest.configSchema,
            capabilities,
            refreshIntervalCron: manifest.refreshIntervalCron,
            requiresAdmin: manifest.requiresAdmin,
            requiresKnowledgeBaseManager: manifest.requiresKnowledgeBaseManager,
            requiresContextBridge: manifest.requiresContextBridge,
            requiresJevClient: manifest.requiresJevClient,
            hasApiRoutes: manifest.hasApiRoutes,
            webSocketPush: manifest.webSocketPush,
            vcpInfoLifecycle: manifest.vcpInfoLifecycle
        });
    }

    async _refreshPluginManifestMetadata(filePath) {
        if (path.basename(filePath) !== manifestFileName) {
            return { refreshed: false };
        }

        let content;
        try {
            content = await fs.readFile(filePath, 'utf-8');
        } catch (error) {
            if (error.code === 'ENOENT') return { refreshed: false };
            throw error;
        }

        const freshManifest = JSON.parse(content);
        if (!freshManifest.name) return { refreshed: false };

        const currentManifest = this.plugins.get(freshManifest.name);
        if (!currentManifest || currentManifest.isDistributed) {
            return { refreshed: false };
        }

        const runtimeChanged =
            this._getManifestRuntimeSignature(currentManifest) !==
            this._getManifestRuntimeSignature(freshManifest);

        if (runtimeChanged && currentManifest.communication?.protocol !== 'direct') {
            return { refreshed: false, runtimeChanged: true };
        }

        if (runtimeChanged) {
            // 常驻 direct 模块不自动重启。只合并展示字段，运行字段继续沿用内存中
            // 已初始化的版本，避免清单与真实运行实例发生半热更新。
            const mergedCapabilities = {
                ...(currentManifest.capabilities || {}),
                invocationCommands: freshManifest.capabilities?.invocationCommands ||
                    currentManifest.capabilities?.invocationCommands
            };
            this.plugins.set(freshManifest.name, {
                ...currentManifest,
                displayName: freshManifest.displayName || freshManifest.name,
                description: freshManifest.description || '',
                version: freshManifest.version,
                author: freshManifest.author,
                agentCallable: freshManifest.agentCallable,
                shortDescription: freshManifest.shortDescription,
                infDescription: freshManifest.infDescription,
                invocation: freshManifest.invocation,
                capabilities: mergedCapabilities,
                // jev 声明是纯提示词素材，不影响运行实例，可随元数据热更新。
                jev: freshManifest.jev
            });
        } else {
            freshManifest.basePath = currentManifest.basePath || path.dirname(filePath);
            freshManifest.pluginSpecificEnvConfig = currentManifest.pluginSpecificEnvConfig || {};
            this.plugins.set(freshManifest.name, freshManifest);
        }

        return {
            refreshed: true,
            pluginName: freshManifest.name,
            restartRequired: runtimeChanged
        };
    }

    async refreshPluginManifestMetadata(filePath) {
        const refreshResult = await this._refreshPluginManifestMetadata(filePath);
        if (!refreshResult.refreshed) return refreshResult;

        this.buildVCPDescription();
        await this.buildJevPromptRegistry('manifest_metadata_refresh');
        this.emit('tools_changed', {
            reason: 'manifest_metadata_refresh',
            pluginNames: [refreshResult.pluginName],
            restartRequiredPluginNames: refreshResult.restartRequired
                ? [refreshResult.pluginName]
                : []
        });

        if (this.webSocketServer && typeof this.webSocketServer.broadcastToAdminPanel === 'function') {
            this.webSocketServer.broadcastToAdminPanel({
                type: 'plugins-reloaded',
                message: refreshResult.restartRequired
                    ? `Plugin ${refreshResult.pluginName} metadata was refreshed; runtime changes require a process restart.`
                    : `Plugin ${refreshResult.pluginName} metadata was refreshed.`
            });
        }

        return refreshResult;
    }

    async _flushPluginManifestChanges() {
        if (this.isReloading) {
            this.reloadPending = true;
            return;
        }

        this.isReloading = true;
        try {
            do {
                this.reloadPending = false;
                const changedPaths = Array.from(this.reloadChangedPaths);
                this.reloadChangedPaths.clear();
                if (changedPaths.length === 0) continue;

                let metadataOnly = true;
                const refreshedNames = [];
                const restartRequiredNames = [];
                for (const changedPath of changedPaths) {
                    try {
                        const refreshResult = await this._refreshPluginManifestMetadata(changedPath);
                        if (refreshResult.refreshed) {
                            refreshedNames.push(refreshResult.pluginName);
                            if (refreshResult.restartRequired) {
                                restartRequiredNames.push(refreshResult.pluginName);
                            }
                        } else {
                            metadataOnly = false;
                        }
                    } catch (error) {
                        // 保存过程中的短暂不完整 JSON 不破坏当前运行状态，交给下一次事件；
                        // 若没有后续事件，则保留旧清单并输出明确错误。
                        console.warn(`[PluginManager] Manifest metadata refresh deferred for ${changedPath}: ${error.message}`);
                        metadataOnly = false;
                    }
                }

                if (metadataOnly && refreshedNames.length > 0) {
                    this.buildVCPDescription();
                    await this.buildJevPromptRegistry('manifest_metadata_refresh');
                    this.emit('tools_changed', {
                        reason: 'manifest_metadata_refresh',
                        pluginNames: refreshedNames,
                        restartRequiredPluginNames: restartRequiredNames
                    });
                    console.log(`[PluginManager] Refreshed plugin metadata without restarting runtime: ${refreshedNames.join(', ')}`);
                    if (restartRequiredNames.length > 0) {
                        console.warn(`[PluginManager] Resident plugin runtime changes require a process restart to take effect: ${restartRequiredNames.join(', ')}`);
                    }
                } else {
                    console.log(`[PluginManager] Manifest state changed (${changedPaths.length} path(s)). Hot-reloading plugins...`);
                    await this.loadPlugins();
                    console.log('[PluginManager] Hot-reload complete.');
                }

                if (this.webSocketServer && typeof this.webSocketServer.broadcastToAdminPanel === 'function') {
                    this.webSocketServer.broadcastToAdminPanel({
                        type: 'plugins-reloaded',
                        message: metadataOnly
                            ? 'Plugin metadata has been refreshed without restarting resident services.'
                            : 'Plugin list has been updated due to file changes.'
                    });
                }
            } while (this.reloadPending || this.reloadChangedPaths.size > 0);
        } catch (error) {
            console.error('[PluginManager] Error during hot-reload:', error);
        } finally {
            this.isReloading = false;
            if (this.reloadChangedPaths.size > 0) {
                this.handlePluginManifestChange('pending', Array.from(this.reloadChangedPaths)[0]);
            }
        }
    }

    handlePluginManifestChange(eventType, filePath) {
        this.reloadChangedPaths.add(filePath);
        if (this.isReloading) this.reloadPending = true;

        clearTimeout(this.reloadTimeout);
        if (this.debugMode) {
            console.log(`[PluginManager] Queued manifest '${eventType}' event for: ${path.basename(filePath)}`);
        }

        this.reloadTimeout = setTimeout(() => {
            this.reloadTimeout = null;
            this._flushPluginManifestChanges().catch(error => {
                console.error('[PluginManager] Failed to flush manifest changes:', error);
            });
        }, 500);
    }
}

const pluginManager = new PluginManager();

module.exports = pluginManager;
