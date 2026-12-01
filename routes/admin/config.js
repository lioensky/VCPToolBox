const express = require('express');
const fs = require('fs').promises;
const path = require('path');
const { partitionConfig } = require('../../modules/localTrustVault');
const { scanDotenv } = require('../../modules/dotenvPatch');
const jevToolReview = require('../../modules/jevToolReview');
const hostSetting = key => /^(?:HUMAN_TOOL_|VCP_LOCAL_TRUST_)/i.test(key);
function projectHostSettings(content) {
    const { entries, text } = scanDotenv(content);
    const settings = [];
    let ordinary = '';
    let cursor = 0;
    for (const { key, start, end } of entries) {
        if (!hostSetting(key)) continue;
        ordinary += text.slice(cursor, start) + '\n';
        settings.push(text.slice(start, end));
        cursor = end;
    }
    return { ordinary: ordinary + text.slice(cursor), settings };
}
const publicConfig = content => projectHostSettings(partitionConfig(content).content).ordinary;

module.exports = function(options) {
    const router = express.Router();
    const { pluginManager } = options;

    async function readFileIfExists(filePath) {
        try {
            const content = await fs.readFile(filePath, 'utf-8');
            return { exists: true, content };
        } catch (error) {
            if (error.code === 'ENOENT') {
                return { exists: false, content: '' };
            }
            throw error;
        }
    }

    function normalizeEnvContent(content) {
        return String(content || '').replace(/\r\n/g, '\n').trimEnd();
    }

    // --- Tool Approval Config API ---
    router.get('/tool-approval-config', async (req, res) => {
        const configPath = path.join(__dirname, '..', '..', 'toolApprovalConfig.json');
        try {
            const content = await fs.readFile(configPath, 'utf-8');
            res.json(JSON.parse(content));
        } catch (error) {
            if (error.code === 'ENOENT') {
                res.json({ enabled: false, timeoutMinutes: 5, approveAll: false, approvalList: [], whitelist: [] });
            } else {
                console.error('[AdminPanelRoutes API] Error reading tool approval config:', error);
                res.status(500).json({ error: 'Failed to read tool approval config', details: error.message });
            }
        }
    });

    router.post('/tool-approval-config', async (req, res) => {
        const { config } = req.body;
        if (typeof config !== 'object' || config === null) {
            return res.status(400).json({ error: 'Invalid configuration data. Object expected.' });
        }
        const configPath = path.join(__dirname, '..', '..', 'toolApprovalConfig.json');
        try {
            await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');
            res.json({ success: true, message: '工具调用审核配置已成功保存。' });
        } catch (error) {
            console.error('[AdminPanelRoutes API] Error writing tool approval config:', error);
            res.status(500).json({ error: 'Failed to write tool approval config', details: error.message });
        }
    });

    router.get('/jev-tool-review-config', async (_req, res) => {
        try {
            res.json(await jevToolReview.loadConfig());
        } catch (error) {
            console.error('[AdminPanelRoutes API] Failed to load JEV tool review config:', error.code || error.name);
            res.status(500).json({ error: '无法读取 JEV 工具审查配置，请检查服务器上的配置文件。' });
        }
    });

    router.post('/jev-tool-review-config', async (req, res) => {
        try {
            res.json(await jevToolReview.saveConfig(req.body?.config));
        } catch (error) {
            if (error instanceof jevToolReview.InvalidReviewConfig) {
                return res.status(400).json({ error: error.message });
            }
            console.error('[AdminPanelRoutes API] Failed to save JEV tool review config:', error.code || error.name);
            res.status(500).json({ error: '无法保存 JEV 工具审查配置。' });
        }
    });

    // --- Main Config API ---
    router.get('/config/main', async (req, res) => {
        try {
            const configPath = path.join(__dirname, '..', '..', 'config.env');
            const examplePath = path.join(__dirname, '..', '..', 'config.env.example');
            const [configResult, exampleResult] = await Promise.all([
                readFileIfExists(configPath),
                readFileIfExists(examplePath),
            ]);

            const configExists = configResult.exists;
            const exampleExists = exampleResult.exists;
            const configMatchesExample =
                configExists &&
                exampleExists &&
                normalizeEnvContent(configResult.content) ===
                    normalizeEnvContent(exampleResult.content);
            const hasCustomConfig = configExists && (!exampleExists || !configMatchesExample);

            let source = 'none';
            let content = '';

            if (hasCustomConfig) {
                source = 'config.env';
                content = configResult.content;
            } else if (exampleExists) {
                source = 'config.env.example';
                content = exampleResult.content;
            } else if (configExists) {
                source = 'config.env';
                content = configResult.content;
            }

            res.json({
                content: publicConfig(content),
                exampleContent: exampleExists ? publicConfig(exampleResult.content) : '',
                source,
                configExists,
                exampleExists,
                configMatchesExample,
                hasCustomConfig,
            });
        } catch (error) {
            console.error('Error reading main config for admin panel:', error);
            res.status(500).json({ error: 'Failed to read main config file', details: error.message });
        }
    });

    router.get('/config/main/raw', async (req, res) => {
        try {
            const configPath = path.join(__dirname, '..', '..', 'config.env');
            const content = await fs.readFile(configPath, 'utf-8');
            res.json({ content: publicConfig(content) });
        } catch (error) {
            console.error('Error reading raw main config for admin panel:', error);
            res.status(500).json({ error: 'Failed to read raw main config file', details: error.message });
        }
    });

    router.post('/config/main', async (req, res) => {
        const { content } = req.body;
        if (typeof content !== 'string') {
            return res.status(400).json({ error: 'Invalid content format. String expected.' });
        }
        try {
            const configPath = path.join(__dirname, '..', '..', 'config.env');
            let parsed;
            try { parsed = partitionConfig(content); } catch {
                return res.status(400).json({ error: 'Invalid or reserved configuration fields' });
            }
            if (parsed.changed || projectHostSettings(content).settings.length) {
                return res.status(400).json({ error: 'Local trust settings must be managed on the host' });
            }
            const current = await readFileIfExists(configPath);
            if (current.exists && partitionConfig(current.content).changed) {
                return res.status(409).json({ error: 'Migrate legacy trust settings on the host before saving this file' });
            }
            const { settings } = projectHostSettings(current.content);
            await fs.writeFile(configPath, settings.length ? `${settings.join('\n')}\n${content}` : content, 'utf-8');
            await pluginManager.loadPlugins();
            res.json({ message: '主配置已成功保存并已重新加载。' });
        } catch (error) {
            console.error('Error writing main config for admin panel:', error);
            res.status(500).json({ error: 'Failed to write main config file', details: error.message });
        }
    });

    return router;
};
