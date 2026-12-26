'use strict';

const { createHash } = require('node:crypto');
const {
    detectParameterDialect,
    normalizeCommandParameters,
    resolveRouteContract,
    stripProtocolBoilerplate,
    sanitizeReactivePlaceholders
} = require('./manifestContractCompiler');

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanGuiText(raw, maxLen = 240) {
    if (typeof raw !== 'string') return '';
    const stripped = sanitizeReactivePlaceholders(stripProtocolBoilerplate(raw))
        .replace(/\s+/g, ' ')
        .trim();
    if (!stripped) return '';
    return stripped.length > maxLen ? `${stripped.slice(0, maxLen - 1)}…` : stripped;
}

function inferToolCategory(manifest) {
    if (typeof manifest.category === 'string' && manifest.category.trim()) {
        return manifest.category.trim();
    }
    const text = `${manifest.name || ''} ${manifest.displayName || ''} ${manifest.description || ''}`.toLowerCase();
    if (/image|comfy|flux|doubao|seedream|banana|video|audio|midi|music|tts|media|生图|画|视频|音频|音乐/.test(text)) {
        return 'media';
    }
    if (/memo|diary|dailynote|knowledge|rag|记忆|日记|知识库/.test(text)) {
        return 'memory';
    }
    if (/search|fetch|arxiv|wiki|web|bilibili|youtube|novel|browser|搜索|检索|网页|论文/.test(text)) {
        return 'search';
    }
    if (/code|shell|powershell|forge|git|ssh|file|sql|python|代码|终端|文件/.test(text)) {
        return 'engineering';
    }
    if (/agent|topic|forum|feishu|qq|mail|alarm|委托|话题|论坛/.test(text)) {
        return 'collaboration';
    }
    return 'utility';
}

function extractRawParamHints(cmd) {
    const hints = Object.create(null);
    const dialect = detectParameterDialect(cmd);
    const recordHint = (name, spec) => {
        if (!name || !isPlainObject(spec)) return;
        const entry = {};
        if (typeof spec['x-ui-widget'] === 'string') entry.uiWidget = spec['x-ui-widget'];
        else if (typeof spec.uiWidget === 'string') entry.uiWidget = spec.uiWidget;
        else if (spec.type === 'dragdrop_image') entry.uiWidget = 'image';
        if (isPlainObject(spec.dependsOn)) entry.dependsOn = spec.dependsOn;
        else if (isPlainObject(spec['x-depends-on'])) entry.dependsOn = spec['x-depends-on'];
        if (isPlainObject(spec.optionLabels)) entry.optionLabels = spec.optionLabels;
        if (typeof spec.placeholder === 'string' && spec.placeholder.trim()) {
            entry.placeholder = spec.placeholder.trim();
        }
        if (typeof spec.step === 'number') entry.step = spec.step;
        if (typeof spec.advanced === 'boolean') entry.advanced = spec.advanced;
        if (isPlainObject(spec.items)) entry.items = spec.items;
        if (Object.keys(entry).length > 0) hints[name] = entry;
    };

    if (dialect === 'json_schema_object' && isPlainObject(cmd.parameters?.properties)) {
        for (const [name, prop] of Object.entries(cmd.parameters.properties)) {
            recordHint(name, prop);
        }
    } else if (dialect === 'parameter_array' || dialect === 'cmd_args_object_array') {
        const arr = dialect === 'parameter_array' ? cmd.parameters : cmd.args;
        for (const item of arr) {
            if (isPlainObject(item) && typeof item.name === 'string') {
                recordHint(item.name.trim(), item);
            }
        }
    } else if (dialect === 'flat_param_map') {
        const map = isPlainObject(cmd.parameters) ? cmd.parameters : cmd.args;
        for (const [name, prop] of Object.entries(map)) {
            recordHint(name, prop);
        }
    }
    return hints;
}

/**
 * Build a fast route lookup table for localHumanTool allowlist evaluation:
 * toolName -> { directCallable: boolean, routeKeys: Set<string> }
 */
function buildToolRouteIndex(pluginManager) {
    const index = new Map();
    const plugins = pluginManager?.plugins;
    if (!plugins || typeof plugins.values !== 'function') return index;

    for (const manifest of plugins.values()) {
        if (!manifest || typeof manifest.name !== 'string') continue;
        const cmds = manifest.capabilities?.invocationCommands;
        if (!Array.isArray(cmds) || cmds.length === 0) continue;

        let directCallable = false;
        const routeKeys = new Set();
        for (const cmd of cmds) {
            if (!cmd) continue;
            const route = resolveRouteContract(manifest, cmd);
            if (!route.injectCommand || !route.routeKey) {
                directCallable = true;
            } else {
                routeKeys.add(route.routeKey);
            }
        }
        index.set(manifest.name, { directCallable, routeKeys });
    }
    return index;
}

/**
 * Compile the authoritative HumanToolBox V2 catalog directly from backend manifests
 * (using manifestContractCompiler with preserveExplicitMaid: true) plus disk workflows.
 */
function buildHumanToolCatalog({ pluginManager, workflowEngine = null, isActionAllowed = null } = {}) {
    const tools = [];
    const plugins = pluginManager?.plugins;
    const iter = plugins && typeof plugins.values === 'function'
        ? Array.from(plugins.values())
        : (Array.isArray(plugins) ? plugins : []);

    for (const manifest of iter) {
        if (!manifest || typeof manifest.name !== 'string' || !manifest.name.trim()) continue;
        if (manifest.humanCallable === false) continue;
        if (manifest.agentCallable === false && manifest.humanCallable !== true) continue;

        const rawCommands = manifest.capabilities?.invocationCommands;
        if (!Array.isArray(rawCommands) || rawCommands.length === 0) continue;

        const compiledCommands = [];
        const usedIds = new Set();

        for (let idx = 0; idx < rawCommands.length; idx++) {
            const cmd = rawCommands[idx];
            if (!isPlainObject(cmd)) continue;

            const route = resolveRouteContract(manifest, cmd);
            if (route.routeType === 'tutorial_only') continue;

            const dispatchAction = route.injectCommand ? (route.routeValue || null) : null;
            if (typeof isActionAllowed === 'function') {
                const probeArgs = {};
                if (route.injectCommand && route.routeKey && dispatchAction) {
                    probeArgs[route.routeKey] = dispatchAction;
                }
                if (!isActionAllowed(manifest.name, probeArgs)) continue;
            }

            const normalized = normalizeCommandParameters(cmd, {
                injectCommand: route.injectCommand,
                routeKey: route.routeKey,
                routeValue: route.routeValue,
                fallbackExtractFromDescription: true,
                preserveExplicitMaid: true
            });

            const rawHints = extractRawParamHints(cmd);
            const properties = {};
            for (const [paramName, propSpec] of Object.entries(normalized.jsonSchema.properties || {})) {
                properties[paramName] = {
                    ...propSpec,
                    ...(rawHints[paramName] ? rawHints[paramName] : {})
                };
            }

            const parametersSchema = {
                type: 'object',
                properties,
                ...(Array.isArray(normalized.jsonSchema.required) && normalized.jsonSchema.required.length > 0
                    ? { required: normalized.jsonSchema.required }
                    : {})
            };

            let cmdId = route.routeValue || route.displayIdentifier || `cmd_${idx + 1}`;
            if (usedIds.has(cmdId)) {
                cmdId = `${cmdId}__${route.displayIdentifier || idx + 1}`;
            }
            usedIds.add(cmdId);

            compiledCommands.push({
                id: cmdId,
                commandIdentifier: route.displayIdentifier || cmdId,
                label: cmd.displayName || route.displayIdentifier || route.routeValue || manifest.displayName || manifest.name,
                shortDescription: cleanGuiText(cmd.shortDescription || cmd.description || ''),
                invocation: {
                    injectCommand: Boolean(route.injectCommand),
                    routeKey: route.injectCommand ? (route.routeKey || 'command') : null,
                    routeValue: route.injectCommand ? (route.routeValue || null) : null
                },
                hasExplicitMaid: Boolean(Object.hasOwn(properties, 'maid')),
                dynamicImages: Boolean(cmd.dynamicImages),
                parametersSchema
            });
        }

        if (compiledCommands.length === 0) continue;

        tools.push({
            name: manifest.name,
            displayName: manifest.displayName || manifest.name,
            pluginType: manifest.pluginType || 'synchronous',
            category: inferToolCategory(manifest),
            shortDescription: cleanGuiText(manifest.shortDescription || manifest.description || ''),
            source: manifest.isDistributed || manifest.__distributedServerId ? 'distributed' : 'local',
            commands: compiledCommands
        });
    }

    tools.sort((a, b) => a.name.localeCompare(b.name));

    const workflows = workflowEngine && typeof workflowEngine.listWorkflowSummaries === 'function'
        ? workflowEngine.listWorkflowSummaries()
        : [];

    const hashPayload = JSON.stringify({ tools, workflows });
    const hashHex = createHash('sha256').update(hashPayload).digest('hex').slice(0, 20);
    const etag = `W/"${hashHex}"`;

    return {
        version: '2.0',
        etag,
        generatedAt: new Date().toISOString(),
        tools,
        workflows
    };
}

module.exports = {
    inferToolCategory,
    buildToolRouteIndex,
    buildHumanToolCatalog
};
