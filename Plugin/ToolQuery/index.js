'use strict';
const jev = require('../../modules/jevToolCallExp');
const {
    compileInfPlugin,
    compileInfCatalog
} = require('../../modules/manifestContractCompiler');
let manager;

exports.initialize = (_, { pluginManager }) => { manager = pluginManager; };

function block(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const fence = '`'.repeat(Math.max(2, ...(text.match(/`+/g) || []).map(s => s.length)) + 1);
    return `${fence}text\n${text}\n${fence}`;
}

const MAX_BATCH_TARGETS = 25;

function cleanFullDescription(desc) {
    if (typeof desc !== 'string') return '';
    return desc.replace(/```(?:Tool|text)?[\s\r\n]*```/gi, '').trim();
}

function renderFullSingle(queryName) {
    const names = jev.queryToolNames(queryName.trim(), manager.plugins);
    if (!names.length) return '未找到已注册的插件。';
    if (names.length > 1) return `别名有歧义，请指定正式插件名：${names.join('、')}`;
    const plugin = manager.plugins.get(names[0]);
    const lines = [`# ${plugin.name}${plugin.displayName ? ` · ${plugin.displayName}` : ''}`];
    const commands = plugin.capabilities?.invocationCommands;
    if (!Array.isArray(commands) || !commands.length) return `${lines[0]}\n\n该插件配置文件未暴露调用指令。`;
    if (plugin.agentCallable === false) return `${lines[0]}\n\n该插件未开放模型调用。`;
    if (plugin.description) lines.push(plugin.description);
    commands.forEach((cmd, i) => {
        if (!cmd) return;
        lines.push(`## ${i + 1}. ${cmd.commandIdentifier || cmd.command || cmd.name || '未命名指令'}`);
        const cleanedDesc = cleanFullDescription(cmd.description);
        if (cleanedDesc) lines.push(cleanedDesc);
        const example = cmd.example || cmd.examples;
        if (example) lines.push('**调用示例**', block(example));
        if (cmd.shortDescription && cmd.shortDescription !== cleanedDesc) lines.push(cmd.shortDescription);
        if (cmd.invocation?.injectCommand === false) {
            lines.push('**结构化调用**：桥接端仅发送业务参数，省略 command。');
        } else if (cmd.invocation?.routeKey && cmd.invocation.routeKey !== 'command' && cmd.invocation.command) {
            lines.push(`**结构化调用**：桥接端自动填写 ${cmd.invocation.routeKey}=${cmd.invocation.command}，只需提供业务参数。`);
        } else if (cmd.invocation?.command) {
            lines.push(`**结构化调用**：桥接端自动填写 command=${cmd.invocation.command}，只需提供业务参数。`);
        }
        if (cmd.parameters) lines.push('**参数**', block(cmd.parameters));
    });
    return lines.join('\n\n');
}

function renderInfSingle(queryName) {
    const trimmed = queryName.trim();
    const names = jev.queryToolNames(trimmed, manager.plugins);
    if (!names.length) return `### ${trimmed}\n未找到已注册的插件。`;
    if (names.length > 1) return `### ${trimmed}\n别名有歧义，请指定正式插件名：${names.join('、')}`;
    const plugin = manager.plugins.get(names[0]);
    if (plugin.agentCallable === false) return `### ${plugin.name}\n该插件未开放模型调用。`;
    const compiled = compileInfPlugin(plugin);
    if (!compiled) return `### ${plugin.name}\n该插件配置文件未暴露调用指令。`;
    return compiled.infText;
}

function dedupTargets(items) {
    const seen = new Set();
    const out = [];
    for (const raw of items) {
        const clean = String(raw ?? '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
    }
    return out;
}

function normalizeTargetList(targetTools, fallbackInput) {
    if (Array.isArray(targetTools)) {
        return dedupTargets(targetTools);
    }
    if (typeof targetTools === 'string' && targetTools.trim()) {
        const raw = targetTools.trim();
        if (raw.startsWith('[')) {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    return dedupTargets(parsed);
                }
            } catch {
                // Fall through to delimiter splitting.
            }
        }
        return dedupTargets(raw.split(/[,，\n]+/));
    }
    if (typeof fallbackInput === 'string' && /[,，]/.test(fallbackInput)) {
        return dedupTargets(fallbackInput.split(/[,，]+/));
    }
    return [];
}

exports.processToolCall = (rawArgs = {}) => {
    const { targetTool, toolName, toolname, targetTools, mode, keyword, query, origin } = rawArgs;
    const normalizedMode = typeof mode === 'string' ? mode.trim().toLowerCase() : 'full';
    const input = targetTool ?? toolName ?? toolname;

    if (normalizedMode === 'list' || normalizedMode === 'catalog') {
        const filterKeyword = keyword ?? query ?? (typeof input === 'string' ? input : '');
        return compileInfCatalog(manager.plugins.values(), {
            keyword: filterKeyword,
            origin
        });
    }

    const allBatchTargets = normalizeTargetList(targetTools, input);
    if (allBatchTargets.length > 0) {
        const truncatedCount = Math.max(0, allBatchTargets.length - MAX_BATCH_TARGETS);
        const batchTargets = allBatchTargets.slice(0, MAX_BATCH_TARGETS);
        const footer = truncatedCount > 0
            ? `\n\n> 已展示前 ${MAX_BATCH_TARGETS} 个目标工具，其余 ${truncatedCount} 个请分批查询。`
            : '';
        if (normalizedMode === 'inf') {
            return batchTargets.map(renderInfSingle).join('\n\n') + footer;
        }
        return batchTargets.map(renderFullSingle).join('\n\n---\n\n') + footer;
    }

    if (typeof input !== 'string' || !input.trim()) {
        throw new Error('请指定 targetTool（插件名或 JEV 别名）');
    }

    if (normalizedMode === 'inf') {
        return renderInfSingle(input);
    }

    return renderFullSingle(input);
};
