const express = require('express');
const fs = require('fs').promises;
const path = require('path');
const finalContextStore = require('../../modules/finalContextStore.js');
const oneRingMemo = require('../../Plugin/OneRing/OneRingMemo.js');
const {
    CONFIG_PATH: BRIDGE_CONFIG_PATH,
    DESCRIPTION: BRIDGE_CONFIG_DESCRIPTION,
    readBridgeConfig,
    saveBridgeConfig,
    normalizeBridgeConfig
} = require('../../Plugin/VCPBridgeServer/bridgeConfig.js');

const DEFAULT_ONERING_CONFIG = Object.freeze({
    enabled: true,
    tailTagPlacement: 'system_user_block',
    maxContextBlocks: 10,
    timeInsert: true,
    timeInsertPrepend: true,
    timeInsertMiddle: true,
    asyncOnlyMode: true,
    memo: { ...oneRingMemo.DEFAULT_CONFIG }
});

function normalizeBoolean(value, defaultValue) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) return true;
        if (['false', '0', 'no', 'n', 'off'].includes(normalized)) return false;
    }
    return defaultValue;
}

function normalizePositiveInteger(value, defaultValue) {
    const parsed = parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

function normalizeTailTagPlacement(value) {
    const normalized = String(value || DEFAULT_ONERING_CONFIG.tailTagPlacement).trim().toLowerCase();
    if (['system_user_block', 'system-user-block', 'user_block', 'user-block', 'pseudo_system_user'].includes(normalized)) {
        return 'system_user_block';
    }
    return 'inline';
}

function normalizeOneRingConfig(raw = {}) {
    return {
        enabled: normalizeBoolean(raw.enabled, DEFAULT_ONERING_CONFIG.enabled),
        tailTagPlacement: normalizeTailTagPlacement(raw.tailTagPlacement),
        maxContextBlocks: normalizePositiveInteger(raw.maxContextBlocks, DEFAULT_ONERING_CONFIG.maxContextBlocks),
        timeInsert: normalizeBoolean(raw.timeInsert, DEFAULT_ONERING_CONFIG.timeInsert),
        timeInsertPrepend: normalizeBoolean(raw.timeInsertPrepend, DEFAULT_ONERING_CONFIG.timeInsertPrepend),
        timeInsertMiddle: normalizeBoolean(raw.timeInsertMiddle, DEFAULT_ONERING_CONFIG.timeInsertMiddle),
        asyncOnlyMode: normalizeBoolean(raw.asyncOnlyMode, DEFAULT_ONERING_CONFIG.asyncOnlyMode),
        memo: oneRingMemo.normalizeConfig(raw.memo)
    };
}

async function readOneRingConfig() {
    try {
        return normalizeOneRingConfig(JSON.parse(await fs.readFile(getOneRingConfigPath(), 'utf8')));
    } catch (error) {
        if (error.code === 'ENOENT') return normalizeOneRingConfig(DEFAULT_ONERING_CONFIG);
        throw error;
    }
}

function getOneRingConfigPath() {
    return path.join(__dirname, '..', '..', 'Plugin', 'OneRing', 'OneRingConfig.json');
}

module.exports = function() {
    const router = express.Router();
    let bridgeConfigWatcher = null;

    router.get('/final-context', (req, res) => {
        // 支持通过 ?id=xxx 切换查看历史快照；不传 id 则返回最新一条
        const requestedId = req.query?.id;
        const list = finalContextStore.listFinalContexts();

        if (list.length === 0) {
            return res.json({
                available: false,
                message: '尚未捕获任何最终上下文。请先发起一次 /v1/chat/completions 请求。',
                list: [],
                maxSnapshots: finalContextStore.MAX_SNAPSHOTS
            });
        }

        const snapshot = requestedId !== undefined && requestedId !== ''
            ? finalContextStore.getFinalContextById(requestedId)
            : finalContextStore.getLastFinalContext();

        if (!snapshot) {
            return res.json({
                available: false,
                message: `未找到 id=${requestedId} 的快照，可能已被新请求挤出 ${finalContextStore.MAX_SNAPSHOTS} 组缓存。`,
                list,
                maxSnapshots: finalContextStore.MAX_SNAPSHOTS
            });
        }

        res.json({
            available: true,
            snapshot,
            list,
            maxSnapshots: finalContextStore.MAX_SNAPSHOTS
        });
    });

    // 仅返回快照元信息列表（轻量），用于前端下拉刷新而无需重传整份 body
    router.get('/final-context/list', (req, res) => {
        const list = finalContextStore.listFinalContexts();
        res.json({
            success: true,
            list,
            maxSnapshots: finalContextStore.MAX_SNAPSHOTS
        });
    });

    router.get('/onering-config', async (req, res) => {
        const configPath = getOneRingConfigPath();
        try {
            const content = await fs.readFile(configPath, 'utf8');
            const parsed = JSON.parse(content);
            res.json({
                success: true,
                config: normalizeOneRingConfig(parsed),
                raw: parsed,
                path: 'Plugin/OneRing/OneRingConfig.json'
            });
        } catch (error) {
            if (error.code === 'ENOENT') {
                return res.json({
                    success: true,
                    config: { ...DEFAULT_ONERING_CONFIG },
                    raw: { ...DEFAULT_ONERING_CONFIG },
                    path: 'Plugin/OneRing/OneRingConfig.json',
                    message: 'OneRingConfig.json 不存在，已返回默认配置。保存后会创建该文件。'
                });
            }
            console.error('[FinalContext] Failed to read OneRing config:', error);
            res.status(500).json({ success: false, error: '读取 OneRingConfig.json 失败', details: error.message });
        }
    });

    router.put('/onering-config', async (req, res) => {
        const configPath = getOneRingConfigPath();
        try {
            const existingConfig = await readOneRingConfig().catch(() => normalizeOneRingConfig(DEFAULT_ONERING_CONFIG));
            const rawBody = req.body && typeof req.body === 'object' ? req.body : {};
            const rawMemo = rawBody.memo && typeof rawBody.memo === 'object' ? rawBody.memo : {};
            const nextConfig = normalizeOneRingConfig({
                ...rawBody,
                memo: {
                    ...(Object.hasOwn(rawMemo, 'summaryPrompt') ? {} : { summaryPrompt: existingConfig.memo.summaryPrompt }),
                    ...rawMemo
                }
            });
            const payload = {
                ...nextConfig,
                description: {
                    enabled: 'OneRing 热开关。false 时插件直接透传 messages，不再读取 ONERING_ENABLED 环境开关。',
                    tailTagPlacement: 'AI 块时间轴来源设置。system_user_block（默认）=使用独立 user 伪系统块，可大幅提升 AI 的时间理解能力并降低 AI 世界幻觉，但部分老模型不兼容 AI/User/User/User/AI 形式的连续消息数组；inline=追加到原消息块，可保持严格数组兼容，但会显著增加 AI 对时间与消息来源产生幻觉的风险。',
                    maxContextBlocks: '最大补充后上下文 block 数。block 指 role=user 或 role=assistant 的消息块；若当前 post 已经接近或超过该数量，OneRing 不再继续插入补充消息。',
                    timeInsert: '是否允许基于时间戳顺序进行 Post 内插入。true=按时间线合并补入消息；false=不做时间线内插入。',
                    memo: 'OneRingMemo 独立短期时间线摘要配置。摘要生成与请求注入异步解耦。'
                }
            };
            await fs.writeFile(configPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
            res.json({
                success: true,
                config: nextConfig,
                path: 'Plugin/OneRing/OneRingConfig.json',
                message: 'OneRing 配置已保存，运行中插件会通过 chokidar 自动热加载。'
            });
        } catch (error) {
            console.error('[FinalContext] Failed to save OneRing config:', error);
            res.status(500).json({ success: false, error: '保存 OneRingConfig.json 失败', details: error.message });
        }
    });

    router.get('/onering-memos', async (req, res) => {
        try {
            const agents = oneRingMemo.listAgentNames().map(agentName => ({
                agentName,
                memo: oneRingMemo.readMemo(agentName)
            }));
            res.json({ success: true, agents });
        } catch (error) {
            res.status(500).json({ success: false, error: '读取 OneRingMemo 列表失败', details: error.message });
        }
    });

    router.get('/onering-memos/:agentName/status', async (req, res) => {
        const agentName = String(req.params.agentName || '').trim();
        if (!agentName) return res.status(400).json({ success: false, error: 'agentName 不能为空' });
        res.json({
            success: true,
            agentName,
            status: oneRingMemo.getGenerationStatus(agentName),
            memo: oneRingMemo.readMemo(agentName)
        });
    });

    router.get('/onering-memos/:agentName', async (req, res) => {
        const agentName = String(req.params.agentName || '').trim();
        if (!agentName) return res.status(400).json({ success: false, error: 'agentName 不能为空' });
        res.json({
            success: true,
            agentName,
            memo: oneRingMemo.readMemo(agentName),
            status: oneRingMemo.getGenerationStatus(agentName)
        });
    });

    router.put('/onering-memos/:agentName', async (req, res) => {
        const agentName = String(req.params.agentName || '').trim();
        if (!agentName) return res.status(400).json({ success: false, error: 'agentName 不能为空' });
        try {
            const memo = oneRingMemo.updateMemoText(agentName, req.body?.summary || '');
            res.json({ success: true, agentName, memo, message: 'OneRingMemo 摘要已保存。' });
        } catch (error) {
            const conflict = error.code === 'MEMO_GENERATION_IN_PROGRESS';
            res.status(conflict ? 409 : 500).json({
                success: false,
                error: conflict ? '摘要生成中，暂时禁止人工覆写' : '保存 OneRingMemo 摘要失败',
                details: error.message,
                status: oneRingMemo.getGenerationStatus(agentName)
            });
        }
    });

    router.post('/onering-memos/:agentName/generate', async (req, res) => {
        const agentName = String(req.params.agentName || '').trim();
        if (!agentName) return res.status(400).json({ success: false, error: 'agentName 不能为空' });
        try {
            const config = await readOneRingConfig();
            const started = oneRingMemo.startGeneration(agentName, config.memo, 'manual');
            if (!started.accepted) {
                return res.status(409).json({
                    success: false,
                    agentName,
                    status: started.status,
                    error: '该 Agent 的摘要生成任务已在运行，请等待当前任务完成。'
                });
            }
            res.status(202).json({
                success: true,
                agentName,
                status: started.status,
                memo: oneRingMemo.readMemo(agentName),
                message: 'OneRingMemo 摘要任务已启动。'
            });
        } catch (error) {
            console.error(`[OneRingMemo] Manual generation start failed for "${agentName}":`, error);
            res.status(500).json({ success: false, error: '启动 OneRingMemo 摘要任务失败', details: error.message });
        }
    });

    router.get('/bridge-config', async (req, res) => {
        try {
            const config = readBridgeConfig();
            res.json({
                success: true,
                config,
                path: 'Plugin/VCPBridgeServer/bridge-config.json',
                description: BRIDGE_CONFIG_DESCRIPTION,
                message: '前端劫持配置已读取。该 JSON 文件是 VCPBridgeServer 的运行真相源。'
            });
        } catch (error) {
            console.error('[FinalContext] Failed to read VCPBridge config:', error);
            res.status(500).json({ success: false, error: '读取 VCPBridgeServer 配置失败', details: error.message });
        }
    });

    router.put('/bridge-config', async (req, res) => {
        try {
            const currentConfig = readBridgeConfig();
            const nextConfig = normalizeBridgeConfig({ ...currentConfig, ...(req.body || {}) });
            const saved = saveBridgeConfig(nextConfig);
            res.json({
                success: true,
                config: normalizeBridgeConfig(saved),
                path: 'Plugin/VCPBridgeServer/bridge-config.json',
                description: BRIDGE_CONFIG_DESCRIPTION,
                message: '前端劫持配置已保存，运行中的 VCPBridgeServer 会通过 chokidar 自动热加载。端口变更需重启后生效。'
            });
        } catch (error) {
            console.error('[FinalContext] Failed to save VCPBridge config:', error);
            res.status(500).json({ success: false, error: '保存 VCPBridgeServer 配置失败', details: error.message });
        }
    });

    function ensureBridgeConfigWatcher() {
        if (bridgeConfigWatcher) return;
        try {
            const chokidar = require('chokidar');
            bridgeConfigWatcher = chokidar.watch(BRIDGE_CONFIG_PATH, {
                ignoreInitial: true,
                awaitWriteFinish: {
                    stabilityThreshold: 250,
                    pollInterval: 50
                }
            });
            bridgeConfigWatcher.on('add', () => console.log('[FinalContext] VCPBridge config file created:', BRIDGE_CONFIG_PATH));
            bridgeConfigWatcher.on('change', () => console.log('[FinalContext] VCPBridge config file changed:', BRIDGE_CONFIG_PATH));
            bridgeConfigWatcher.on('error', error => console.error('[FinalContext] VCPBridge config watcher error:', error));
        } catch (error) {
            console.error('[FinalContext] Failed to watch VCPBridge config:', error);
        }
    }

    ensureBridgeConfigWatcher();

    return router;
};