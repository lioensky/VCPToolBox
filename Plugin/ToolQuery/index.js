'use strict';
const jev = require('../../modules/jevToolCallExp');
let manager;

exports.initialize = (_, { pluginManager }) => { manager = pluginManager; };

function block(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const fence = '`'.repeat(Math.max(2, ...(text.match(/`+/g) || []).map(s => s.length)) + 1);
    return `${fence}text\n${text}\n${fence}`;
}

exports.processToolCall = ({ targetTool, toolName, toolname }) => {
    const input = targetTool ?? toolName ?? toolname;
    if (typeof input !== 'string' || !input.trim()) throw new Error('请指定 targetTool（插件名或 JEV 别名）');
    const names = jev.queryToolNames(input.trim(), manager.plugins);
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
        if (cmd.description) lines.push(cmd.description);
        const example = cmd.example || cmd.examples;
        if (example) lines.push('**调用示例**', block(example));
        if (cmd.shortDescription && cmd.shortDescription !== cmd.description) lines.push(cmd.shortDescription);
        if (cmd.invocation?.injectCommand === false) {
            lines.push('**结构化调用**：桥接端仅发送业务参数，省略 command。');
        } else if (cmd.invocation?.command) {
            lines.push(`**结构化调用**：桥接端自动填写 command=${cmd.invocation.command}，只需提供业务参数。`);
        }
        if (cmd.parameters) lines.push('**参数**', block(cmd.parameters));
    });
    return lines.join('\n\n');
};
