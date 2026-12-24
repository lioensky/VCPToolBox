'use strict';

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { invalidPath, resolveSafePath, assertSafePath } = require('./safeFilePath');

// Identifiers are names, never paths. Reject percent escapes as well: decode once only.
function validateResultId(value, maxLength = 120) {
    if (typeof value !== 'string' || value.length > maxLength
        || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(value)
        || value.includes('..') || value.endsWith('.')) {
        throw invalidPath('Invalid task or plugin identifier');
    }
    return value;
}

function resultPath(root, pluginName, taskId) {
    validateResultId(pluginName, 100);
    validateResultId(taskId);
    return resolveSafePath(root, `${pluginName}-${taskId}.json`, { singleSegment: true });
}

function taskPath(root, taskId) {
    validateResultId(taskId);
    return resolveSafePath(root, `${taskId}.json`, { singleSegment: true });
}

// Atomic publication avoids partial JSON and never follows an existing target symlink.
// Directory checks do not defend against a concurrent privileged local directory swap.
async function writeJson(root, destination, data, { createOnly = false } = {}) {
    await assertSafePath(root, destination);
    await fs.mkdir(root, { recursive: true });
    await assertSafePath(root, destination);
    const temporary = resolveSafePath(root, `.result-${crypto.randomUUID()}.tmp`, { singleSegment: true });
    try {
        await fs.writeFile(temporary, JSON.stringify(data, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await assertSafePath(root, destination);
        // Publishing a hard link is atomic and fails if the destination already exists.
        if (createOnly) await fs.link(temporary, destination);
        else await fs.rename(temporary, destination);
    } finally {
        await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
}

function createCallbackHandler({ root, pluginManager, broadcast, debug = false }) {
    return async (req, res) => {
        const { pluginName, taskId } = req.params;
        try {
            const destination = resultPath(root, pluginName, taskId);
            const manifest = pluginManager.getPlugin(pluginName);
            if (!manifest) return res.status(404).json({ status: 'error', message: 'Plugin not found' });
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                return res.status(400).json({ status: 'error', message: 'Expected a JSON object' });
            }
            await writeJson(root, destination, req.body);
            if (manifest.webSocketPush?.enabled) {
                broadcast({
                    type: manifest.webSocketPush.messageType || 'plugin_callback_notification',
                    data: req.body
                }, manifest.webSocketPush.targetClientType || null);
            }
            return res.status(200).json({ status: 'success', message: 'Callback received and processed' });
        } catch (error) {
            if (debug) console.error('[Plugin Callback] Processing failed:', error.code || error.name);
            return res.status(error.code === 'UNSAFE_PATH' ? 400 : 500)
                .json({ status: 'error', message: error.code === 'UNSAFE_PATH' ? 'Invalid callback identifier or path' : 'Callback processing failed' });
        }
    };
}

// 回调失败兜底：AgentAssistant 在发 HTTP 回调之前已同步写好归档 MD。
// 回调落盘失败时 VCPAsyncResults 里没有 JSON，占位符会永久停在「结果待更新...」。
// 这里仅在 JSON 缺失时按 requestId 查找归档报告，解析终态并截断正文，避免把整份长报告灌回上下文。
const DELEGATION_ARCHIVE_DIR = path.resolve(__dirname, '..', 'file', 'document', 'AgentTask');
const ARCHIVE_FALLBACK_MAX_CHARS = 4000;
const ARCHIVE_STATUS_BADGE = Object.freeze({
    Succeed: '✅ 已完成',
    Failed: '❌ 执行异常',
    Stopped: '⏸️ 已停止',
    Cancelled: '⏹️ 已取消'
});

async function readDelegationArchiveFallback(pluginName, requestId, archiveDir = DELEGATION_ARCHIVE_DIR) {
    if (pluginName !== 'AgentAssistant') return null;
    try { validateResultId(requestId); } catch { return null; }
    let names;
    try { names = await fs.readdir(archiveDir); } catch { return null; }
    const name = names.find(entry => entry.endsWith(`_${requestId}.md`));
    if (!name) return null;
    let raw;
    try { raw = await fs.readFile(path.join(archiveDir, name), 'utf8'); } catch { return null; }
    const status = /\*\*任务状态:\*\*\s*([A-Za-z]+)/.exec(raw)?.[1];
    const body = raw.split('## 最终执行结果')[1]?.trim();
    if (!status || !body) return null;
    const clipped = body.length > ARCHIVE_FALLBACK_MAX_CHARS
        ? `${body.slice(0, ARCHIVE_FALLBACK_MAX_CHARS)}\n…（归档正文过长已截断）`
        : body;
    const shortId = String(requestId).split('-').pop();
    const badge = ARCHIVE_STATUS_BADGE[status] || '📌 已回传';
    return `**📋 委托任务回执** · ${badge} · #${shortId}\n\n${clipped}\n\n---\n> 归档兜底：回调未落盘，内容取自本地归档报告 ${name}`;
}

module.exports = { validateResultId, resultPath, taskPath, writeJson, createCallbackHandler, readDelegationArchiveFallback };