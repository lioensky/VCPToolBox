const express = require('express');
const fs = require('fs').promises;
const path = require('path');
const { exec } = require('child_process');
const os = require('os');
const util = require('util');
const execAsync = util.promisify(exec);
const pm2 = require('pm2');
let pidusage = null;
try {
    pidusage = require('pidusage');
} catch {
    try {
        const pm2Dir = path.dirname(require.resolve('pm2/package.json'));
        pidusage = require(require.resolve('pidusage', { paths: [pm2Dir] }));
    } catch {
        pidusage = null;
    }
}
const { getAuthCode } = require('../../modules/captchaDecoder');
const { getFreshWeather } = require('../../Plugin/WeatherReporter/weather-data');
const trust = require('../../modules/trustRuntime');
const { BROWSER_NOTIFICATION_PATH, issueBrowserNotificationTicket } = require('../../modules/browserNotificationTicket');

const CPU_TEMPERATURE_URL = 'http://localhost:8085/data.json';
const CPU_TEMPERATURE_TIMEOUT_MS = 800;
const CPU_TEMPERATURE_PRIORITY = [
    'CPU Package',
    'Core Max',
    'Core Average',
    'CPU Core #1'
];

function parseTemperatureValue(value) {
    if (!value || typeof value !== 'string') {
        return null;
    }

    const matched = value.match(/-?\d+(?:\.\d+)?/);
    if (!matched) {
        return null;
    }

    const parsed = Number.parseFloat(matched[0]);
    return Number.isFinite(parsed) ? parsed : null;
}

function collectCpuTemperatureSensors(node, output = []) {
    if (!node || typeof node !== 'object') {
        return output;
    }

    if (
        node.Type === 'Temperature' &&
        typeof node.SensorId === 'string' &&
        node.SensorId.includes('/intelcpu/')
    ) {
        output.push(node);
    }

    if (Array.isArray(node.Children)) {
        node.Children.forEach(child => collectCpuTemperatureSensors(child, output));
    }

    return output;
}

function pickCpuTemperatureSensor(sensors) {
    for (const preferredName of CPU_TEMPERATURE_PRIORITY) {
        const matched = sensors.find(sensor => sensor.Text === preferredName);
        if (matched) {
            return matched;
        }
    }

    return sensors.find(sensor => !String(sensor.Text || '').includes('Distance to TjMax')) || null;
}

async function getCpuTemperature() {
    if (typeof fetch !== 'function' || typeof AbortController !== 'function') {
        return null;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CPU_TEMPERATURE_TIMEOUT_MS);

    try {
        const response = await fetch(CPU_TEMPERATURE_URL, {
            signal: controller.signal,
            cache: 'no-store'
        });

        if (!response.ok) {
            return null;
        }

        const data = await response.json();
        const sensor = pickCpuTemperatureSensor(collectCpuTemperatureSensors(data));
        const value = parseTemperatureValue(sensor?.Value || sensor?.RawValue);

        if (value === null) {
            return null;
        }

        return {
            value,
            unit: '°C',
            source: sensor?.Text || '',
            sensorId: sensor?.SensorId || '',
            updatedAt: new Date().toISOString()
        };
    } catch (error) {
        return null;
    } finally {
        clearTimeout(timeout);
    }
}

module.exports = function(options) {
    const router = express.Router();
    const { vectorDBManager, tdbKnowledgeManager } = options;

    const workerMetaPath = path.join(__dirname, '..', '..', 'config', '.vcp-main-worker.pid');

    // 获取PM2进程列表和资源使用情况
    router.get('/system-monitor/pm2/processes', (req, res) => {
        pm2.list(async (err, list) => {
            if (err) {
                console.error('[SystemMonitor] PM2 API Error:', err);
                return res.status(500).json({ success: false, error: 'Failed to get PM2 processes via API', details: err.message });
            }

            let workerStat = null;
            let supervisedMainPid = null;
            try {
                if (pidusage) {
                    const rawMeta = await fs.readFile(workerMetaPath, 'utf8');
                    const meta = JSON.parse(rawMeta);
                    if (Number.isInteger(meta?.workerPid) && meta.workerPid > 0) {
                        supervisedMainPid = meta.supervisorPid;
                        workerStat = await pidusage(meta.workerPid);
                    }
                }
            } catch {
                // Supervised worker metadata absent on non-Windows or during transition
            }

            const processInfo = list.map(proc => {
                const isSupervisedMain = Boolean(workerStat && proc.name === 'vcp-main' && proc.pid === supervisedMainPid);
                return {
                    name: proc.name,
                    pid: proc.pid,
                    status: proc.pm2_env.status,
                    cpu: isSupervisedMain
                        ? Math.round(((proc.monit.cpu || 0) + (workerStat.cpu || 0)) * 10) / 10
                        : proc.monit.cpu,
                    memory: isSupervisedMain
                        ? (proc.monit.memory || 0) + (workerStat.memory || 0)
                        : proc.monit.memory,
                    uptime: proc.pm2_env.pm_uptime,
                    restarts: proc.pm2_env.restart_time
                };
            });

            res.json({ success: true, processes: processInfo });
        });
    });

    // 获取系统整体资源使用情况
    router.get('/system-monitor/system/resources', async (req, res) => {
        try {
            const systemInfo = {};
            const execOptions = { windowsHide: true };

            if (process.platform === 'win32') {
                try {
                    const { stdout: memInfo } = await execAsync('powershell -NoProfile -Command "Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize,FreePhysicalMemory | ConvertTo-Json"', execOptions);
                    const memData = JSON.parse(memInfo);
                    systemInfo.memory = {
                        total: (memData.TotalVisibleMemorySize || 0) * 1024,
                        free: (memData.FreePhysicalMemory || 0) * 1024,
                        used: ((memData.TotalVisibleMemorySize || 0) - (memData.FreePhysicalMemory || 0)) * 1024
                    };
                } catch (powershellError) {
                    const { stdout: memInfo } = await execAsync('wmic OS get TotalVisibleMemorySize,FreePhysicalMemory /value', execOptions);
                    const memData = Object.fromEntries(memInfo.split('\r\n').filter(line => line.includes('=')).map(line => {
                        const [key, value] = line.split('=');
                        return [key.trim(), parseInt(value.trim()) * 1024];
                    }));
                    systemInfo.memory = {
                        total: memData.TotalVisibleMemorySize || 0,
                        free: memData.FreePhysicalMemory || 0,
                        used: (memData.TotalVisibleMemorySize || 0) - (memData.FreePhysicalMemory || 0)
                    };
                }

                try {
                    const { stdout: cpuInfo } = await execAsync('powershell -NoProfile -Command "Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average | Select-Object Average | ConvertTo-Json"', execOptions);
                    const cpuData = JSON.parse(cpuInfo);
                    systemInfo.cpu = { usage: Math.round(cpuData.Average || 0) };
                } catch (powershellError) {
                    const { stdout: cpuInfo } = await execAsync('wmic cpu get loadpercentage /value', execOptions);
                    const cpuMatch = cpuInfo.match(/LoadPercentage=(\d+)/);
                    systemInfo.cpu = { usage: cpuMatch ? parseInt(cpuMatch[1]) : 0 };
                }
            } else if (process.platform === 'darwin') {
                const totalMemory = os.totalmem();
                const freeMemory = os.freemem();
                systemInfo.memory = {
                    total: totalMemory,
                    free: freeMemory,
                    used: totalMemory - freeMemory
                };
                try {
                    const { stdout: cpuInfo } = await execAsync("top -l 1 | grep 'CPU usage' | awk '{print $3}' | sed 's/%//'", execOptions);
                    systemInfo.cpu = { usage: parseFloat(cpuInfo.trim()) || 0 };
                } catch (cpuErr) {
                    systemInfo.cpu = { usage: 0 };
                }
            } else {
                try {
                    const { stdout: memInfo } = await execAsync('free -b', execOptions);
                    const memLine = memInfo.split('\n')[1].split(/\s+/);
                    systemInfo.memory = { total: parseInt(memLine[1]), used: parseInt(memLine[2]), free: parseInt(memLine[3]) };
                } catch (memErr) {
                    const totalMemory = os.totalmem();
                    const freeMemory = os.freemem();
                    systemInfo.memory = {
                        total: totalMemory,
                        free: freeMemory,
                        used: totalMemory - freeMemory
                    };
                }
                try {
                    const { stdout: cpuInfo } = await execAsync("top -bn1 | grep -E '^\\s*(%?Cpu\\(s\\)?:|CPU:)' | head -1 | awk '{print $2}'", execOptions);
                    systemInfo.cpu = { usage: parseFloat(cpuInfo.trim().replace('%', '')) || 0 };
                } catch (cpuErr) {
                    systemInfo.cpu = { usage: 0 };
                }
            }
            const cpuTemperature = await getCpuTemperature();
            if (cpuTemperature && systemInfo.cpu) {
                systemInfo.cpu.temperature = cpuTemperature;
            }

            systemInfo.nodeProcess = {
                pid: process.pid,
                memory: process.memoryUsage(),
                uptime: process.uptime(),
                version: process.version,
                platform: process.platform,
                arch: process.arch
            };
            res.json({ success: true, system: systemInfo });
        } catch (error) {
            console.error('[SystemMonitor] Error getting system resources:', error);
            res.status(500).json({ success: false, error: 'Failed to get system resources', details: error.message });
        }
    });

    // 获取记忆库内存剖面（估算）：热记忆 KnowledgeBase + 冷知识库 TDB
    router.get('/system-monitor/memory/profile', (req, res) => {
        try {
            const processMemory = process.memoryUsage();
            const knowledgeBase = vectorDBManager && typeof vectorDBManager.getMemoryProfile === 'function'
                ? vectorDBManager.getMemoryProfile()
                : { available: false, error: 'KnowledgeBaseManager profile unavailable', estimatedBytes: 0 };
            const tdbKnowledge = tdbKnowledgeManager && typeof tdbKnowledgeManager.getMemoryProfile === 'function'
                ? tdbKnowledgeManager.getMemoryProfile()
                : { available: false, error: 'TDBKnowledge profile unavailable', estimatedBytes: 0 };

            const estimatedBytes = (knowledgeBase.estimatedBytes || 0) + (tdbKnowledge.estimatedBytes || 0);

            res.json({
                success: true,
                profile: {
                    estimatedBytes,
                    processMemory,
                    knowledgeBase,
                    tdbKnowledge,
                    note: 'estimatedBytes 为诊断级估算；Rust/N-API/SQLite/TriviumDB 原生分配的真实 RSS 不能被 Node.js 按模块精确归因。',
                    generatedAt: new Date().toISOString()
                }
            });
        } catch (error) {
            console.error('[SystemMonitor] Error getting memory profile:', error);
            res.status(500).json({ success: false, error: 'Failed to get memory profile', details: error.message });
        }
    });
 
    // 获取 UserAuth 认证码
    router.get('/user-auth-code', async (req, res) => {
        const authCodePath = path.join(__dirname, '..', '..', 'Plugin', 'UserAuth', 'code.bin');
        try {
            const decryptedCode = await getAuthCode(authCodePath);
            if (decryptedCode) {
                res.json({ success: true, code: decryptedCode });
            } else {
                throw new Error('Failed to get auth code internally.');
            }
        } catch (error) {
            if (error.code === 'ENOENT') {
                res.status(404).json({ success: false, error: '认证码文件未找到。插件可能尚未运行。' });
            } else {
                res.status(500).json({ success: false, error: '读取或解密认证码文件失败。', details: error.message });
            }
        }
    });

    // 获取天气预报数据
    router.get('/weather', async (req, res) => {
        const weatherCachePath = path.join(__dirname, '..', '..', 'Plugin', 'WeatherReporter', 'weather_cache.json');
        try {
            const content = await fs.readFile(weatherCachePath, 'utf-8');
            let data;
            try {
                data = getFreshWeather(JSON.parse(content));
            } catch (error) {
                return res.status(503).json({ success: false, error: error.message });
            }
            res.json(data);
        } catch (error) {
            if (error.code === 'ENOENT') {
                res.status(404).json({ success: false, error: '天气缓存文件未找到。' });
            } else {
                res.status(500).json({ success: false, error: '读取天气缓存失败。', details: error.message });
            }
        }
    });

    // 获取每日热榜数据
    router.get('/dailyhot', async (req, res) => {
        const dailyHotPath = path.join(__dirname, '..', '..', 'Plugin', 'DailyHot', 'dailyhot_cache.md');
        try {
            const content = await fs.readFile(dailyHotPath, 'utf-8');
            const lines = content.split('\n');
            const newsItems = [];
            let currentSource = '';

            for (const line of lines) {
                const sourceMatch = line.match(/^##\s+(.+)$/);
                if (sourceMatch) {
                    currentSource = sourceMatch[1].trim();
                    continue;
                }

                const itemMatch = line.match(/^\d+\.\s+\[(.+?)\]\((.+?)\)/);
                if (itemMatch) {
                    newsItems.push({
                        source: currentSource,
                        title: itemMatch[1],
                        url: itemMatch[2]
                    });
                }
            }

            res.json({ success: true, data: newsItems });
        } catch (error) {
            if (error.code === 'ENOENT') {
                res.status(404).json({ success: false, error: '热榜缓存文件未找到。' });
            } else {
                res.status(500).json({ success: false, error: '读取热榜缓存失败。', details: error.message });
            }
        }
    });

    router.get('/notifications/connection', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const ticket = issueBrowserNotificationTicket(trust.websocketKey());
        if (!ticket) {
            return res.status(503).json({ success: false, error: 'Browser notification credentials are unavailable.' });
        }

        const port = Number(process.env.PORT || 6005);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return res.status(503).json({ success: false, error: 'Invalid notification server port.' });
        }
        const rawHost = (req.get('x-forwarded-host') || req.get('host') || 'localhost').split(',')[0].trim();
        if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d+)?$/i.test(rawHost)) {
            return res.status(400).json({ success: false, error: 'Invalid notification host.' });
        }

        try {
            const hostname = new URL(`http://${rawHost}`).hostname;
            const proto = req.protocol === 'https' ? 'wss' : 'ws';
            const wsUrl = new URL(`${proto}://${hostname}:${port}${BROWSER_NOTIFICATION_PATH}`);
            wsUrl.searchParams.set('ticket', ticket);
            return res.json({ success: true, connection: { port, hostname, wsUrl: wsUrl.href } });
        } catch {
            return res.status(400).json({ success: false, error: 'Invalid notification host.' });
        }
    });

    return router;
};
