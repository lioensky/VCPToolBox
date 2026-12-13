'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SHADOW_PLACEHOLDER = '{{VCPShadowDistributedRouter}}';
const PROTECTED_PLACEHOLDER_KEYS = [
    SHADOW_PLACEHOLDER,
    'VCPShadowDistributedRouter',
    '{{ShadowDistributedRouter}}',
    'ShadowDistributedRouter'
];

function normalizeIp(ip) {
    if (!ip || typeof ip !== 'string') return '';
    const trimmed = ip.trim();
    if (!trimmed) return '';
    if (trimmed === '::1' || trimmed === 'localhost') return '127.0.0.1';
    if (trimmed.startsWith('::ffff:')) return trimmed.slice(7);
    return trimmed;
}

function getLocalNonLoopbackIPv4Set() {
    const result = new Set();
    try {
        const interfaces = os.networkInterfaces();
        for (const list of Object.values(interfaces || {})) {
            if (!Array.isArray(list)) continue;
            for (const item of list) {
                if (!item || item.internal) continue;
                const family = typeof item.family === 'string' ? item.family : (item.family === 4 ? 'IPv4' : '');
                if (family === 'IPv4' && item.address) {
                    result.add(normalizeIp(item.address));
                }
            }
        }
    } catch {
        // ignore os.networkInterfaces errors
    }
    return result;
}

function extractIpsFromPayload(ipData) {
    const ips = new Set();
    if (!ipData) return ips;
    if (typeof ipData === 'string') {
        const norm = normalizeIp(ipData);
        if (norm) ips.add(norm);
        return ips;
    }
    if (typeof ipData !== 'object') return ips;

    const addCandidate = val => {
        const norm = normalizeIp(val);
        if (norm && norm !== '127.0.0.1') ips.add(norm);
    };

    for (const key of ['ip', 'localIp', 'publicIp', 'clientIp']) {
        if (typeof ipData[key] === 'string') addCandidate(ipData[key]);
    }
    for (const arrKey of ['ips', 'localIPs', 'publicIPs', 'addresses']) {
        if (Array.isArray(ipData[arrKey])) {
            for (const item of ipData[arrKey]) {
                if (typeof item === 'string') addCandidate(item);
                else if (item && typeof item.address === 'string') addCandidate(item.address);
            }
        }
    }
    if (ipData.ips && typeof ipData.ips === 'object' && !Array.isArray(ipData.ips)) {
        for (const subKey of ['localIPs', 'publicIPs', 'addresses']) {
            if (Array.isArray(ipData.ips[subKey])) {
                for (const item of ipData.ips[subKey]) {
                    if (typeof item === 'string') addCandidate(item);
                }
            }
        }
    }
    if (Array.isArray(ipData.interfaces)) {
        for (const iface of ipData.interfaces) {
            if (iface && typeof iface.address === 'string') addCandidate(iface.address);
        }
    }
    return ips;
}

class ShadowDistributedRouter {
    constructor(options = {}) {
        this.aliasesPath = options.aliasesPath || path.join(__dirname, 'device-aliases.json');
        this.pluginManager = null;
        this.webSocketServer = null;

        this.toolInstances = new Map();
        this.serverInfoRegistry = new Map();
        this.devices = [];
        this._aliasesMtimeMs = 0;

        this._loadAliasesFile();
    }

    bind({ pluginManager, webSocketServer } = {}) {
        if (pluginManager) this.pluginManager = pluginManager;
        if (webSocketServer) this.webSocketServer = webSocketServer;
        this._syncFromWebSocketServer();
        this.refreshPlaceholder();
        return this;
    }

    setWebSocketServer(wss) {
        this.webSocketServer = wss || null;
        this._syncFromWebSocketServer();
        this.refreshPlaceholder();
    }

    getProtectedPlaceholderKeys() {
        return [...PROTECTED_PLACEHOLDER_KEYS];
    }

    async shutdown() {
        if (this.pluginManager && this.pluginManager.distributedRouter === this) {
            this.pluginManager.unregisterDistributedRouter(this);
        }
    }

    _reloadAliasesIfChanged() {
        try {
            if (!fs.existsSync(this.aliasesPath)) return;
            const stat = fs.statSync(this.aliasesPath);
            if (stat.mtimeMs > this._aliasesMtimeMs) {
                this._loadAliasesFile();
            }
        } catch {
            // ignore stat error
        }
    }

    _loadAliasesFile() {
        try {
            if (!fs.existsSync(this.aliasesPath)) {
                this.devices = [];
                this._aliasesMtimeMs = 0;
                return;
            }
            const stat = fs.statSync(this.aliasesPath);
            this._aliasesMtimeMs = stat.mtimeMs;
            const raw = fs.readFileSync(this.aliasesPath, 'utf8');
            const parsed = JSON.parse(raw);
            const rawDevices = Array.isArray(parsed)
                ? parsed
                : (Array.isArray(parsed?.devices) ? parsed.devices : []);

            const cleaned = [];
            for (const item of rawDevices) {
                if (!item || typeof item !== 'object') continue;
                const serverName = String(item.serverName || '').trim();
                if (!serverName) continue;

                const friendlyNames = Array.isArray(item.friendlyNames)
                    ? Array.from(new Set(item.friendlyNames.map(x => String(x || '').trim()).filter(Boolean)))
                    : [serverName];
                if (friendlyNames.length === 0) friendlyNames.push(serverName);

                const lastKnownIPs = Array.isArray(item.lastKnownIPs)
                    ? Array.from(new Set(item.lastKnownIPs.map(x => normalizeIp(String(x || ''))).filter(Boolean)))
                    : [];

                cleaned.push({
                    serverName,
                    serverId: item.serverId ? String(item.serverId).trim() : '',
                    friendlyNames,
                    note: typeof item.note === 'string' ? item.note : '',
                    enabled: item.enabled !== false,
                    lastKnownIPs,
                    autoGenerated: item.autoGenerated === true,
                    updatedAt: item.updatedAt || new Date().toISOString()
                });
            }
            this.devices = cleaned;
        } catch {
            this.devices = [];
        }
    }

    _saveAliasesFile() {
        try {
            const dir = path.dirname(this.aliasesPath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            const serializedDevices = this.devices.map(d => ({
                serverName: d.serverName,
                serverId: d.serverId || '',
                friendlyNames: Array.isArray(d.friendlyNames) && d.friendlyNames.length > 0
                    ? d.friendlyNames
                    : [d.serverName],
                note: typeof d.note === 'string' ? d.note : '',
                enabled: d.enabled !== false,
                lastKnownIPs: Array.isArray(d.lastKnownIPs) ? d.lastKnownIPs : [],
                autoGenerated: d.autoGenerated === true,
                updatedAt: d.updatedAt || new Date().toISOString()
            }));
            fs.writeFileSync(
                this.aliasesPath,
                JSON.stringify({ devices: serializedDevices }, null, 2),
                'utf8'
            );
            try {
                this._aliasesMtimeMs = fs.statSync(this.aliasesPath).mtimeMs;
            } catch {
                // ignore
            }
        } catch {
            // ignore write errors
        }
    }

    _syncFromWebSocketServer(persist = true) {
        this._reloadAliasesIfChanged();
        const wss = this.webSocketServer || this.pluginManager?.webSocketServer;
        if (wss) {
            try {
                let servers = [];
                if (typeof wss.getDistributedServerSnapshot === 'function') {
                    servers = wss.getDistributedServerSnapshot() || [];
                } else if (typeof wss.getDistributedServers === 'function') {
                    const maybeMap = wss.getDistributedServers();
                    servers = maybeMap instanceof Map
                        ? Array.from(maybeMap.entries()).map(([serverId, entry]) => ({ ...(entry || {}), serverId }))
                        : (Array.isArray(maybeMap) ? maybeMap : []);
                }
                for (const entry of servers) {
                    if (!entry || !entry.serverId) continue;
                    if (entry.connected === false) continue;
                    const serverId = entry.serverId;
                    const serverName = String(entry.serverName || '').trim() || null;
                    const ips = extractIpsFromPayload(entry.localIPs || entry.ips || entry);
                    this._upsertServerInfo(serverId, { serverName, ips, persist });
                    if (Array.isArray(entry.tools) && entry.tools.length > 0) {
                        this._ingestServerToolManifests(serverId, entry.tools, serverName);
                    }
                }
            } catch {
                // ignore
            }
        }
        if (this.pluginManager && this.pluginManager.plugins instanceof Map) {
            for (const manifest of this.pluginManager.plugins.values()) {
                if (manifest && manifest.isDistributed === true && manifest.serverId && manifest.name) {
                    const sInfo = this.serverInfoRegistry.get(manifest.serverId);
                    this._ingestServerToolManifests(manifest.serverId, [manifest], sInfo?.serverName || null);
                }
            }
        }
    }

    _ingestServerToolManifests(serverId, manifests = [], serverName = null) {
        if (!serverId || !Array.isArray(manifests)) return;
        for (const manifest of manifests) {
            if (!manifest || !manifest.name) continue;
            let instances = this.toolInstances.get(manifest.name);
            if (!instances) {
                instances = new Map();
                this.toolInstances.set(manifest.name, instances);
            }
            if (!instances.has(serverId)) {
                instances.set(serverId, {
                    serverId,
                    serverName: serverName || this.serverInfoRegistry.get(serverId)?.serverName || null,
                    manifest: {
                        ...manifest,
                        isDistributed: true,
                        serverId
                    },
                    registeredAt: Date.now()
                });
            }
        }
    }

    _upsertServerInfo(serverId, { serverName = null, ips = null, persist = true } = {}) {
        if (!serverId) return null;
        let record = this.serverInfoRegistry.get(serverId);
        if (!record) {
            record = {
                serverId,
                serverName: null,
                ips: new Set(),
                updatedAt: new Date().toISOString()
            };
            this.serverInfoRegistry.set(serverId, record);
        }

        const cleanName = serverName ? String(serverName).trim() : '';
        if (cleanName) {
            record.serverName = cleanName;
        }
        if (ips && ips.size > 0) {
            for (const ip of ips) {
                if (ip) record.ips.add(ip);
            }
        }
        record.updatedAt = new Date().toISOString();

        const effectiveServerName = record.serverName;
        if (effectiveServerName) {
            let device = this.devices.find(d => d.serverName === effectiveServerName);
            let mutated = false;
            if (!device) {
                device = {
                    serverName: effectiveServerName,
                    serverId,
                    friendlyNames: [effectiveServerName],
                    note: '',
                    enabled: true,
                    lastKnownIPs: Array.from(record.ips),
                    autoGenerated: true,
                    updatedAt: record.updatedAt
                };
                this.devices.push(device);
                mutated = true;
            } else {
                if (device.serverId !== serverId) {
                    device.serverId = serverId;
                    mutated = true;
                }
                if (!Array.isArray(device.friendlyNames) || device.friendlyNames.length === 0) {
                    device.friendlyNames = [effectiveServerName];
                    mutated = true;
                }
                if (record.ips.size > 0) {
                    const mergedIps = Array.from(new Set([...(device.lastKnownIPs || []), ...record.ips]));
                    if (mergedIps.length !== (device.lastKnownIPs || []).length) {
                        device.lastKnownIPs = mergedIps;
                        mutated = true;
                    }
                }
                if (mutated) {
                    device.updatedAt = record.updatedAt;
                }
            }
            if (persist && mutated) {
                this._saveAliasesFile();
            }
        } else if (persist) {
            const byId = this.devices.find(d => d.serverId === serverId);
            if (byId && record.ips.size > 0) {
                const mergedIps = Array.from(new Set([...(byId.lastKnownIPs || []), ...record.ips]));
                if (mergedIps.length !== (byId.lastKnownIPs || []).length) {
                    byId.lastKnownIPs = mergedIps;
                    byId.updatedAt = record.updatedAt;
                    this._saveAliasesFile();
                }
            }
        }

        return record;
    }

    parseToolCallTarget(rawName, toolArgs = null, executionOptions = null) {
        const str = String(rawName || '').trim();
        let baseToolName = str;
        let explicitAlias = null;

        const hashIndex = str.indexOf('#');
        if (hashIndex > 0) {
            baseToolName = str.slice(0, hashIndex).trim();
            const suffix = str.slice(hashIndex + 1).trim();
            if (suffix) explicitAlias = suffix;
        }

        if (!explicitAlias && toolArgs && typeof toolArgs === 'object') {
            if (typeof toolArgs._target_device === 'string' && toolArgs._target_device.trim()) {
                explicitAlias = toolArgs._target_device.trim();
                delete toolArgs._target_device;
            }
        }

        if (!explicitAlias && executionOptions && typeof executionOptions === 'object') {
            if (typeof executionOptions.targetDeviceAlias === 'string' && executionOptions.targetDeviceAlias.trim()) {
                explicitAlias = executionOptions.targetDeviceAlias.trim();
            }
        }

        return { baseToolName, explicitAlias };
    }

    _getOnlineServerMap() {
        const online = new Map();
        const wss = this.webSocketServer || this.pluginManager?.webSocketServer;
        if (wss) {
            try {
                let servers = [];
                if (typeof wss.getDistributedServerSnapshot === 'function') {
                    servers = wss.getDistributedServerSnapshot() || [];
                } else if (typeof wss.getDistributedServers === 'function') {
                    const maybeMap = wss.getDistributedServers();
                    servers = maybeMap instanceof Map
                        ? Array.from(maybeMap.entries()).map(([serverId, entry]) => ({ ...(entry || {}), serverId }))
                        : (Array.isArray(maybeMap) ? maybeMap : []);
                }
                for (const entry of servers) {
                    if (!entry || !entry.serverId) continue;
                    if (entry.connected === false) continue;
                    online.set(entry.serverId, entry);
                }
            } catch {
                // ignore
            }
        }
        for (const [sid, info] of this.serverInfoRegistry.entries()) {
            if (!online.has(sid)) {
                online.set(sid, info);
            }
        }
        return online;
    }

    // Bound chats may deliberately address another device. Never infer its identity
    // from a cached connection or IP: multiple AIO instances can share both IP and name.
    resolveConnectedAlias(alias, servers) {
        const online = servers.filter(server => server.connected);
        if (online.some(server => server.serverId === alias)) return alias;
        this._reloadAliasesIfChanged();
        const key = value => String(value || '').trim().toLowerCase();
        const names = new Set([key(alias)]);
        for (const device of this.devices) {
            if (device.enabled !== false && device.friendlyNames?.some(name => key(name) === key(alias))) {
                names.add(key(device.serverName));
            }
        }
        const matches = online.filter(server => names.has(key(server.serverName)));
        return matches.length === 1 ? matches[0].serverId : null;
    }

    _matchAliasToServerId(alias, candidateServerIds = null) {
        if (!alias) return null;
        const needle = String(alias).trim();
        if (!needle) return null;
        const needleLower = needle.toLowerCase();

        const onlineServers = this._getOnlineServerMap();
        const isAllowedOnline = sid => {
            if (!sid) return false;
            if (candidateServerIds && !candidateServerIds.has(sid)) return false;
            return onlineServers.has(sid) || (candidateServerIds ? candidateServerIds.has(sid) : false);
        };

        for (const device of this.devices) {
            if (device.enabled === false) continue;
            const names = [
                device.serverName,
                ...(Array.isArray(device.friendlyNames) ? device.friendlyNames : [])
            ].filter(Boolean);

            const matchedName = names.some(n => String(n).trim().toLowerCase() === needleLower);
            if (!matchedName) continue;

            if (device.serverId && isAllowedOnline(device.serverId)) {
                return device.serverId;
            }

            for (const [sid, info] of onlineServers.entries()) {
                const sName = String(info?.serverName || this.serverInfoRegistry.get(sid)?.serverName || '').trim();
                if (sName && sName.toLowerCase() === String(device.serverName).trim().toLowerCase() && isAllowedOnline(sid)) {
                    return sid;
                }
            }

            if (Array.isArray(device.lastKnownIPs) && device.lastKnownIPs.length > 0) {
                const knownSet = new Set(device.lastKnownIPs.map(ip => normalizeIp(ip)).filter(Boolean));
                for (const [sid, info] of onlineServers.entries()) {
                    if (!isAllowedOnline(sid)) continue;
                    const serverIps = extractIpsFromPayload(info?.ips || info);
                    const regIps = this.serverInfoRegistry.get(sid)?.ips;
                    const allIps = new Set([...serverIps, ...(regIps || [])]);
                    for (const ip of allIps) {
                        if (knownSet.has(ip)) {
                            device.serverId = sid;
                            return sid;
                        }
                    }
                }
            }
        }

        for (const [sid, info] of onlineServers.entries()) {
            if (!isAllowedOnline(sid)) continue;
            const sName = String(info?.serverName || this.serverInfoRegistry.get(sid)?.serverName || '').trim();
            if (sid.toLowerCase() === needleLower || (sName && sName.toLowerCase() === needleLower)) {
                return sid;
            }
        }

        return null;
    }

    _formatOnlineDevicesLabel() {
        const onlineServers = this._getOnlineServerMap();
        if (onlineServers.size === 0) return '无';
        const labels = [];
        for (const [sid, info] of onlineServers.entries()) {
            const sName = String(info?.serverName || this.serverInfoRegistry.get(sid)?.serverName || '').trim();
            const dev = this.devices.find(d => d.serverId === sid || (sName && d.serverName === sName));
            if (dev) {
                const aliases = Array.from(new Set([dev.serverName, ...(dev.friendlyNames || [])])).join('/');
                labels.push(aliases);
            } else if (sName) {
                labels.push(sName);
            } else {
                labels.push(sid);
            }
        }
        return labels.join('、');
    }

    getActiveManifest(toolName) {
        const instances = this.toolInstances.get(toolName);
        if (!instances || instances.size === 0) return null;
        let latest = null;
        for (const record of instances.values()) {
            latest = record;
        }
        return latest ? latest.manifest : null;
    }

    resolvePlugin(rawName, localPluginsMap = null) {
        this._syncFromWebSocketServer(false);
        const { baseToolName, explicitAlias } = this.parseToolCallTarget(rawName);
        const instances = this.toolInstances.get(baseToolName);
        const hasRemote = Boolean(instances && instances.size > 0);
        const localPlugin = localPluginsMap instanceof Map ? localPluginsMap.get(baseToolName) : null;

        if (explicitAlias) {
            if (!hasRemote) {
                return localPlugin || undefined;
            }
            const targetServerId = this._matchAliasToServerId(explicitAlias, new Set(instances.keys()));
            if (targetServerId && instances.has(targetServerId)) {
                return instances.get(targetServerId).manifest;
            }
            return this.getActiveManifest(baseToolName) || localPlugin || undefined;
        }

        if (localPlugin) return localPlugin;
        return this.getActiveManifest(baseToolName) || undefined;
    }

    prepareToolCall({
        toolName,
        toolArgs,
        requestIp,
        executionOptions = {},
        localPlugin = null,
        plugins = null,
        webSocketServer = null
    } = {}) {
        if (webSocketServer) this.webSocketServer = webSocketServer;
        this._syncFromWebSocketServer();

        const effectiveOptions = { ...(executionOptions || {}) };
        const { baseToolName, explicitAlias } = this.parseToolCallTarget(toolName, toolArgs, effectiveOptions);
        if (explicitAlias) {
            effectiveOptions.targetDeviceAlias = explicitAlias;
        }

        const primaryPlugin = localPlugin || (plugins instanceof Map ? plugins.get(baseToolName) : null);
        const instances = this.toolInstances.get(baseToolName);
        const hasRemoteInstances = Boolean(instances && instances.size > 0);

        if (!hasRemoteInstances) {
            return {
                toolName: baseToolName,
                plugin: primaryPlugin || null,
                executionOptions: effectiveOptions
            };
        }

        const candidateServerIds = new Set(instances.keys());

        if (explicitAlias) {
            const matchedServerId = this._matchAliasToServerId(explicitAlias, candidateServerIds);
            if (!matchedServerId) {
                throw new Error(
                    `设备别名“${explicitAlias}”不存在或当前无可匹配在线设备。当前在线设备：${this._formatOnlineDevicesLabel()}`
                );
            }
            const remoteRecord = instances.get(matchedServerId);
            return {
                toolName: baseToolName,
                plugin: remoteRecord ? remoteRecord.manifest : primaryPlugin,
                executionOptions: effectiveOptions
            };
        }

        if (primaryPlugin && primaryPlugin.isDistributed !== true) {
            const affinityServerId = this.resolveTargetServerId({
                webSocketServer: this.webSocketServer || this.pluginManager?.webSocketServer,
                originalServerId: null,
                toolName: baseToolName,
                explicitAlias: null,
                sourceServerName: effectiveOptions.sourceServerName || null,
                requestIp
            });
            if (affinityServerId && instances.has(affinityServerId)) {
                return {
                    toolName: baseToolName,
                    plugin: instances.get(affinityServerId).manifest,
                    executionOptions: effectiveOptions
                };
            }
            return {
                toolName: baseToolName,
                plugin: primaryPlugin,
                executionOptions: effectiveOptions
            };
        }

        const selectedPlugin = primaryPlugin || this.getActiveManifest(baseToolName);
        return {
            toolName: baseToolName,
            plugin: selectedPlugin,
            executionOptions: effectiveOptions
        };
    }

    resolveTargetServerId({
        webSocketServer = null,
        originalServerId = null,
        toolName = null,
        explicitAlias = null,
        sourceServerName = null,
        requestIp = null
    } = {}) {
        if (webSocketServer) this.webSocketServer = webSocketServer;
        this._syncFromWebSocketServer();

        const { baseToolName } = this.parseToolCallTarget(toolName || '');
        const instances = baseToolName ? this.toolInstances.get(baseToolName) : null;
        const candidateServerIds = instances && instances.size > 0 ? new Set(instances.keys()) : null;

        if (explicitAlias) {
            const byAlias = this._matchAliasToServerId(explicitAlias, candidateServerIds);
            if (byAlias) return byAlias;
            throw new Error(
                `设备别名“${explicitAlias}”不存在或当前无可匹配在线设备。当前在线设备：${this._formatOnlineDevicesLabel()}`
            );
        }

        if (sourceServerName) {
            const bySourceName = this._matchAliasToServerId(sourceServerName, candidateServerIds);
            if (bySourceName) return bySourceName;
        }

        const normReqIp = normalizeIp(requestIp);
        const wss = this.webSocketServer || this.pluginManager?.webSocketServer;
        if (normReqIp && normReqIp !== '127.0.0.1') {
            if (wss && typeof wss.findServerByIp === 'function') {
                const found = wss.findServerByIp(normReqIp);
                const foundId = typeof found === 'string' ? found : found?.serverId;
                if (foundId && (!candidateServerIds || candidateServerIds.has(foundId))) {
                    return foundId;
                }
            }
            for (const [sid, info] of this.serverInfoRegistry.entries()) {
                if (candidateServerIds && !candidateServerIds.has(sid)) continue;
                if (info.ips && info.ips.has(normReqIp)) {
                    return sid;
                }
            }
            for (const dev of this.devices) {
                if (dev.enabled === false || !dev.serverId) continue;
                if (candidateServerIds && !candidateServerIds.has(dev.serverId)) continue;
                if (Array.isArray(dev.lastKnownIPs) && dev.lastKnownIPs.includes(normReqIp)) {
                    return dev.serverId;
                }
            }
        }

        if (originalServerId && (!normReqIp || normReqIp === '127.0.0.1')) {
            const localIps = getLocalNonLoopbackIPv4Set();
            if (localIps.size > 0) {
                for (const [sid, info] of this.serverInfoRegistry.entries()) {
                    if (candidateServerIds && !candidateServerIds.has(sid)) continue;
                    if (!info.ips) continue;
                    for (const ip of info.ips) {
                        if (localIps.has(ip)) return sid;
                    }
                }
            }
        }

        if (originalServerId && instances && instances.size === 1) {
            const [onlyId] = instances.keys();
            if (onlyId) return onlyId;
        }

        return originalServerId;
    }

    onRegisterServerTools(serverId, acceptedTools = [], serverName = null) {
        if (!serverId) return;
        this._syncFromWebSocketServer();

        const wss = this.webSocketServer || this.pluginManager?.webSocketServer;
        let wssEntry = null;
        if (wss) {
            try {
                if (typeof wss.getDistributedServerSnapshot === 'function') {
                    const snapshot = wss.getDistributedServerSnapshot() || [];
                    wssEntry = snapshot.find(item => item && item.serverId === serverId) || null;
                } else if (typeof wss.getDistributedServers === 'function') {
                    const maybeMap = wss.getDistributedServers();
                    if (maybeMap instanceof Map) wssEntry = maybeMap.get(serverId) || null;
                }
            } catch {
                // ignore
            }
        }

        const effectiveServerName =
            (serverName && String(serverName).trim()) ||
            (wssEntry?.serverName && String(wssEntry.serverName).trim()) ||
            null;
        const extractedIps = extractIpsFromPayload(wssEntry?.localIPs || wssEntry?.ips || wssEntry);

        this._upsertServerInfo(serverId, {
            serverName: effectiveServerName,
            ips: extractedIps,
            persist: true
        });

        for (const manifest of acceptedTools) {
            if (!manifest || !manifest.name) continue;
            let instances = this.toolInstances.get(manifest.name);
            if (!instances) {
                instances = new Map();
                this.toolInstances.set(manifest.name, instances);
            }
            instances.set(serverId, {
                serverId,
                serverName: effectiveServerName,
                manifest: {
                    ...manifest,
                    isDistributed: true,
                    serverId
                },
                registeredAt: Date.now()
            });
        }

        this.refreshPlaceholder();
    }

    onServerIpReport(serverId, ipData = {}) {
        if (!serverId) return;
        const ips = extractIpsFromPayload(ipData);
        const reportedServerName =
            ipData && typeof ipData.serverName === 'string' && ipData.serverName.trim()
                ? ipData.serverName.trim()
                : null;
        this._upsertServerInfo(serverId, {
            serverName: reportedServerName,
            ips,
            persist: true
        });
        this.refreshPlaceholder();
    }

    onUnregisterServerTools(serverId) {
        const failoverTools = new Map();
        if (!serverId) return { failoverTools };

        for (const [toolName, instances] of this.toolInstances.entries()) {
            if (!instances.has(serverId)) continue;
            instances.delete(serverId);
            if (instances.size === 0) {
                this.toolInstances.delete(toolName);
            } else {
                let latestRecord = null;
                for (const record of instances.values()) {
                    latestRecord = record;
                }
                if (latestRecord) {
                    failoverTools.set(toolName, {
                        serverId: latestRecord.serverId,
                        manifest: latestRecord.manifest
                    });
                }
            }
        }

        this.serverInfoRegistry.delete(serverId);
        this.refreshPlaceholder();
        return { failoverTools };
    }

    refreshPlaceholder() {
        if (!this.pluginManager || !(this.pluginManager.staticPlaceholderValues instanceof Map)) {
            return '';
        }

        const onlineServers = this._getOnlineServerMap();
        const lines = [
            '【ShadowDistributedRouter：分布式设备寻址规则】',
            '',
            '你可以在 tool_name 后追加 #设备别名，指定某台在线设备执行分布式插件。',
            '',
            '格式：',
            'tool_name:「始」插件名#设备别名「末」',
            '',
            '当前在线设备：'
        ];

        const renderedServerIds = new Set();
        for (const dev of this.devices) {
            if (dev.enabled === false) continue;
            const isOnline = dev.serverId && onlineServers.has(dev.serverId);
            if (!isOnline) continue;
            renderedServerIds.add(dev.serverId);
            const aliases = Array.from(new Set([dev.serverName, ...(dev.friendlyNames || [])])).join(' / ');
            lines.push(`- ${dev.serverName}（别名：${aliases}）`);
            if (dev.note) lines.push(`  说明：${dev.note}`);
            lines.push(`  状态：在线`);
        }

        for (const [sid, info] of onlineServers.entries()) {
            if (renderedServerIds.has(sid)) continue;
            const name = String(info?.serverName || this.serverInfoRegistry.get(sid)?.serverName || sid).trim();
            lines.push(`- ${name}`);
            lines.push(`  状态：在线`);
        }

        if (onlineServers.size === 0) {
            lines.push('- （当前无在线分布式设备）');
        }

        const text = lines.join('\n');
        const entry = { value: text, serverId: 'local' };
        this.pluginManager.staticPlaceholderValues.set(SHADOW_PLACEHOLDER, entry);
        this.pluginManager.staticPlaceholderValues.set('VCPShadowDistributedRouter', entry);
        return text;
    }
}

let activeRouterInstance = null;

async function initialize(config = {}, dependencies = {}) {
    void config;
    const pm = dependencies.pluginManager || require('../../Plugin');
    if (!activeRouterInstance) {
        activeRouterInstance = new ShadowDistributedRouter({
            aliasesPath: path.join(__dirname, 'device-aliases.json')
        });
    }
    pm.registerDistributedRouter(activeRouterInstance);
    return activeRouterInstance;
}

async function shutdown() {
    if (activeRouterInstance) {
        await activeRouterInstance.shutdown();
        activeRouterInstance = null;
    }
}

module.exports = {
    ShadowDistributedRouter,
    SHADOW_PLACEHOLDER,
    initialize,
    shutdown
};