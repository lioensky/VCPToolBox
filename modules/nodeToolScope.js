'use strict';

// A chat sees the VCP host plus the tools registered on its own live socket.
// Keep request state off the global PluginManager and the shared dynamic catalog.
function createNodeToolScope(manager, wss, header) {
    if (header === undefined) return null;
    const match = typeof header === 'string' && /^(dist-[\w-]{1,123})\.([\da-f-]{36})$/i.exec(header);
    const sourceServerId = match ? match[1] : 'local';
    const remote = match && wss.getDistributedToolManifests(sourceServerId);
    const plugins = new Map([...manager.plugins].filter(([, plugin]) => !plugin.isDistributed));
    if (remote) for (const [name, manifest] of remote) plugins.set(name, manifest);

    function getPlugin(name, args) {
        if (!name.includes('#') && !args?._target_device) return plugins.get(name);
        const router = manager.distributedRouter;
        if (!remote || !router?.resolveConnectedAlias) return;
        // Parsing may consume _target_device. Lookup must leave the actual call intact.
        const { baseToolName, explicitAlias } = router.parseToolCallTarget(name, { ...args });
        if (!explicitAlias) return;
        const id = router.resolveConnectedAlias(explicitAlias, wss.getDistributedServerSnapshot());
        return id ? wss.getDistributedToolManifests(id)?.get(baseToolName) : undefined;
    }

    function resolveToolDestination(name, args) {
        const plugin = getPlugin(name, args);
        if (!plugin) throw new Error(`当前节点未开放工具 ${name}，请检查连接、设备名称与工具授权。`);
        if (args) delete args._target_device;
        return { name: plugin.name, serverId: plugin.isDistributed ? plugin.serverId : 'local' };
    }

    const scope = Object.assign(Object.create(manager), {
        sourceServerId, plugins, resolveToolDestination,
        individualPluginDescriptions: new Map(),
        individualInfDescriptions: new Map(),
        infCatalogText: '',
        getPlugin,
        processToolCall(name, args, ip, source, options) {
            const params = { ...args };
            const target = resolveToolDestination(name, params);
            return manager.processToolCall(target.name, params, ip, source, {
                ...options, pinnedServerId: target.serverId,
                ...(match && target.serverId === sourceServerId ? { nodeCallbackToken: match[2] } : {})
            });
        }
    });
    scope.buildVCPDescription();
    return scope;
}

module.exports = { createNodeToolScope };
