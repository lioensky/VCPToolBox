'use strict';
// AsyncToolRunner: run any tool in the background, the same way asynchronous plugins return.
//
// A synchronous tool that takes minutes (image or video generation, a long command) holds the whole reply
// until it returns. This plugin starts the tool in the background through the plugin manager (so the tool's
// own approval rules, permissions and call records apply unchanged) and returns at once with a task ID and
// a {{VCP_ASYNC_RESULT::AsyncToolRunner::<id>}} placeholder. When the tool finishes, the result is written
// to VCPAsyncResults and pushed to clients exactly as a /plugin-callback would do it (same file name, same
// payload fields, the manifest's webSocketPush), so the placeholder resolves and clients are notified the
// same way as for AgentAssistant delegations or VideoGenerator tasks.
//
// Tasks live in this process: a server restart ends tasks still running, and their placeholders stay pending.

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { resultPath, writeJson } = require('../../modules/asyncResultStore');

const PLUGIN_NAME = 'AsyncToolRunner';
const RESULTS_DIR = path.join(__dirname, '..', '..', 'VCPAsyncResults');
const MAX_RESULT_CHARS = 8000;

let config = { maxRunning: 6, debug: false };
let deps = {
    pluginManager: () => require('../../Plugin.js'),
    broadcast: (message, target) => require('../../WebSocketServer.js').broadcast(message, target),
    writeResult: (taskId, payload) => writeJson(RESULTS_DIR, resultPath(RESULTS_DIR, PLUGIN_NAME, taskId), payload),
};
const running = new Map();

function initialize(pluginConfig = {}) {
    const max = Number.parseInt(pluginConfig.ASYNC_TOOL_RUNNER_MAX_RUNNING, 10);
    config = { maxRunning: Number.isInteger(max) && max > 0 ? max : 6, debug: pluginConfig.DebugMode === true };
}

function fail(message) {
    throw new Error(JSON.stringify({ plugin_error: String(message) }));
}

/** The tool's result as text: its text parts plus a count of images, cut at MAX_RESULT_CHARS. */
function resultText(result) {
    let value = result;
    if (value && typeof value === 'object' && value.status === 'success' && value.result !== undefined) value = value.result;
    let text;
    if (typeof value === 'string') text = value;
    else if (Array.isArray(value?.content)) {
        const texts = value.content.filter(part => part?.type === 'text').map(part => part.text);
        const images = value.content.filter(part => part?.type === 'image_url').length;
        text = texts.join('\n') + (images ? `\n(${images} image part(s) not included here)` : '');
    } else text = JSON.stringify(value, null, 2);
    text = String(text ?? '');
    return text.length > MAX_RESULT_CHARS
        ? `${text.slice(0, MAX_RESULT_CHARS)}\n…(${text.length} characters in total, the rest cut)`
        : text;
}

function errorText(error) {
    const message = String(error?.message || error);
    try {
        const parsed = JSON.parse(message);
        return String(parsed.plugin_error || parsed.plugin_execution_error || parsed.error || message);
    } catch { return message; }
}

async function publish(taskId, payload) {
    try {
        await deps.writeResult(taskId, payload);
    } catch (error) {
        console.error(`[${PLUGIN_NAME}] Failed to write result for ${taskId}: ${error.message}`);
    }
    try {
        const push = deps.pluginManager().getPlugin?.(PLUGIN_NAME)?.webSocketPush;
        if (push?.enabled) {
            deps.broadcast({ type: push.messageType || 'plugin_callback_notification', data: payload },
                push.targetClientType || null);
        }
    } catch (error) {
        console.error(`[${PLUGIN_NAME}] Failed to push result for ${taskId}: ${error.message}`);
    }
}

async function processToolCall(args = {}, directContext = {}) {
    const command = String(args.command || 'Run');
    if (command !== 'Run') fail(`Unknown command: ${command}`);
    const tool = String(args.tool || '').trim();
    if (!tool) fail('Run needs "tool": the name of the tool to run in the background.');
    if (tool === PLUGIN_NAME) fail('AsyncToolRunner cannot run itself.');
    const pluginManager = deps.pluginManager();
    if (!pluginManager.getPlugin?.(tool)) fail(`No tool named ${tool}.`);
    if (running.size >= config.maxRunning) {
        fail(`${running.size} background tasks are already running; start this one after one of them finishes.`);
    }

    const toolArgs = { ...args };
    delete toolArgs.tool;
    delete toolArgs.tool_name;
    delete toolArgs.command;
    if (args.tool_command !== undefined) toolArgs.command = args.tool_command;
    delete toolArgs.tool_command;

    const taskId = `atr-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const label = toolArgs.command ? `${tool} · ${toolArgs.command}` : tool;
    const startedAt = Date.now();
    running.set(taskId, { tool: label, startedAt });

    void (async () => {
        let status = 'Succeed';
        let text;
        try {
            text = resultText(await pluginManager.processToolCall(tool, toolArgs, directContext.requestIp || null,
                directContext.sourceNode || null));
        } catch (error) {
            status = 'Failed';
            text = errorText(error);
        } finally {
            running.delete(taskId);
        }
        const seconds = Math.round((Date.now() - startedAt) / 1000);
        if (config.debug) console.log(`[${PLUGIN_NAME}] ${taskId} ${label} ${status} after ${seconds}s`);
        await publish(taskId, {
            requestId: taskId,
            pluginName: PLUGIN_NAME,
            status,
            tool,
            message: `### 后台工具 ${label} ${status === 'Succeed' ? '已完成' : '失败'}（任务 ${taskId}，用时 ${seconds} 秒）\n\n${text}`,
        });
    })();

    return {
        content: [{
            type: 'text',
            text: `已在后台开始 ${label}（任务 ID: ${taskId}）。完成后结果会自动填入下面的占位符，无需轮询。\n`
                + `请在你的回复中包含以下占位符原文：{{VCP_ASYNC_RESULT::${PLUGIN_NAME}::${taskId}}}`,
        }],
    };
}

module.exports = {
    initialize,
    processToolCall,
    _setDepsForTest: overrides => { deps = { ...deps, ...overrides }; },
    _runningForTest: () => running,
};
