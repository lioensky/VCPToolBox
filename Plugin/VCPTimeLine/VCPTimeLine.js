'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { createHash, randomUUID } = require('node:crypto');
const { resolveLatestIntentMessage } = require('../../modules/messageProcessor.js');

const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const DEFAULT_GRANULARITY = 'month';
const DEFAULT_AUTO_SYNC = Object.freeze({
    enabled: false,
    agents: Object.freeze([]),
    cron: '30 0 * * *',
    currentMonthMinIntervalDays: 7,
    currentDayMinIntervalHours: 6,
    runOnStartupDelayMs: 120000
});

function hash(value) {
    return createHash('sha256').update(value).digest('hex');
}

const TimelinePlaceholderProcessor = require('../RAGDiaryPlugin/TimelinePlaceholderProcessor');
const PLACEHOLDER_REGEX = /\[\[VCPTimeLine(Summary|Recall)?::([^:\]\r\n]+?)(?::([^:\]\r\n]+?))?(?::([^:\]\r\n]+?))?(?::([^:\]\r\n]+?))?\]\]/g;
const HEADER_REGEX = /^\[?\s*(\d{4})[.-](\d{1,2})[.-](\d{1,2})(?:\.\d+)?\s*\]?\s*-\s*(.+?)\s*$/;
const MONTH_KEY_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DAY_KEY_REGEX = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH_FILE_REGEX = /^(\d{4})-(0[1-9]|1[0-2])\.md$/i;
const DAY_FILE_REGEX = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\.md$/i;

const VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER = '[[VCPToolUse=Forbidden]]';

const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    granularity: DEFAULT_GRANULARITY,
    summaryRecentLimit: 0,
    defaultExpandK: 3,
    defaultThreshold: 0.5,
    model: '',
    modelTimeoutMs: 120000,
    maxContextTokens: 60000,
    maxOutputTokens: 4000,
    maxConcurrentTasks: 3,
    publicFolderPrefixes: ['公共'],
    ignoreFolders: ['node_modules', '.git'],
    timelinePrompt: '',
    summaryPrompt: '',
    compactPrompt: '',
    aliases: {},
    agentFolders: {},
    agentGranularity: {}
});

class VCPTimeLine {
    constructor() {
        this.projectBasePath = path.join(__dirname, '..', '..');
        this.dailyNoteRoot = path.join(this.projectBasePath, 'dailynote');
        this.contextBridge = null;
        this.runtimeConfig = {};
        this.config = { ...DEFAULT_CONFIG };
        this.generationLocks = new Map();
        this.generationStatuses = new Map();
        this.summaryWrites = Promise.resolve();
        this.autoSyncTask = null;
        this.autoSyncJob = null;
        this.autoSyncTimer = null;
    }

    async initialize(config = {}, dependencies = {}) {
        this.runtimeConfig = config;
        this.projectBasePath = config.PROJECT_BASE_PATH || this.projectBasePath;
        this.dailyNoteRoot = process.env.KNOWLEDGEBASE_ROOT_PATH || path.join(this.projectBasePath, 'dailynote');
        this.contextBridge = dependencies.contextBridge || null;
        this.isTimelineManagedByRag = dependencies.isTimelineManagedByRag || (() => false);
        this.config = await this.readConfig();
        this.startAutoSync();
        console.log(`[VCPTimeLine] Initialized. root=${this.dailyNoteRoot}, contextBridge=${!!this.contextBridge}`);
    }

    getConfigPath() {
        return path.join(__dirname, 'config.json');
    }

    normalizePositiveInteger(value, fallback, min = 1, max = 1000000) {
        const parsed = Math.floor(Number(value));
        return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
    }

    normalizeThreshold(value, fallback) {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0.01 && parsed <= 0.99 ? parsed : fallback;
    }

    normalizeGranularity(value, fallback = DEFAULT_GRANULARITY) {
        const normalized = String(value ?? '').trim().toLowerCase();
        if (normalized === 'day' || normalized === 'daily') return 'day';
        if (normalized === 'month' || normalized === 'monthly') return 'month';
        return fallback;
    }

    _normalizeGranularityMap(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const result = {};
        for (const [key, value] of Object.entries(raw)) {
            const name = String(key || '').trim();
            const granularity = this.normalizeGranularity(value, null);
            if (name && granularity) result[name] = granularity;
        }
        return result;
    }

    getAgentGranularity(agentName, overrideGranularity = null) {
        const explicit = this.normalizeGranularity(overrideGranularity, null);
        if (explicit) return explicit;
        const perAgent = this.normalizeGranularity(this.config.agentGranularity?.[agentName], null);
        if (perAgent) return perAgent;
        return this.normalizeGranularity(this.config.granularity, DEFAULT_GRANULARITY);
    }

    isValidDateParts(year, month, day) {
        const date = new Date(Date.UTC(year, month - 1, day));
        return date.getUTCFullYear() === year
            && date.getUTCMonth() === month - 1
            && date.getUTCDate() === day;
    }

    detectPeriodGranularity(period) {
        const text = String(period || '').trim();
        if (MONTH_KEY_REGEX.test(text)) return 'month';
        const dayMatch = DAY_KEY_REGEX.exec(text);
        if (dayMatch && this.isValidDateParts(Number(dayMatch[1]), Number(dayMatch[2]), Number(dayMatch[3]))) {
            return 'day';
        }
        return null;
    }

    isValidPeriodKey(period, granularity = 'any') {
        const detected = this.detectPeriodGranularity(period);
        if (!detected) return false;
        return granularity === 'any' || detected === granularity;
    }

    parseTimelineFileName(fileName, granularity = 'month') {
        const name = String(fileName || '').trim();
        if (granularity === 'day' || granularity === 'all') {
            const dayMatch = DAY_FILE_REGEX.exec(name);
            if (dayMatch && this.isValidDateParts(Number(dayMatch[1]), Number(dayMatch[2]), Number(dayMatch[3]))) {
                return `${dayMatch[1]}-${dayMatch[2]}-${dayMatch[3]}`;
            }
        }
        if (granularity === 'month' || granularity === 'all') {
            const monthMatch = MONTH_FILE_REGEX.exec(name);
            if (monthMatch) return `${monthMatch[1]}-${monthMatch[2]}`;
        }
        return null;
    }

    formatDatePartsInTz(now, tz) {
        const parts = new Intl.DateTimeFormat('en', {
            timeZone: tz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(now);
        const year = Number(parts.find(part => part.type === 'year').value);
        const month = Number(parts.find(part => part.type === 'month').value);
        const day = Number(parts.find(part => part.type === 'day').value);
        const monthKey = `${year}-${String(month).padStart(2, '0')}`;
        const dayKey = `${monthKey}-${String(day).padStart(2, '0')}`;
        return { year, month, day, monthKey, dayKey };
    }

    matchesPeriodRange(period, startPeriod, endPeriod) {
        const start = String(startPeriod || '').trim();
        const end = String(endPeriod || '').trim();
        if (start) {
            const lower = start.length === 7 && period.length === 10 ? `${start}-01` : start;
            const compared = start.length === 10 && period.length === 7 ? `${period}-31` : period;
            if (compared < lower) return false;
        }
        if (end) {
            const upper = end.length === 7 && period.length === 10 ? `${end}-31` : end;
            const compared = end.length === 10 && period.length === 7 ? `${period}-01` : period;
            if (compared > upper) return false;
        }
        return true;
    }

    normalizeConfig(raw = {}) {
        return {
            enabled: raw.enabled !== false,
            granularity: this.normalizeGranularity(raw.granularity, DEFAULT_CONFIG.granularity),
            summaryRecentLimit: this.normalizePositiveInteger(
                raw.summaryRecentLimit ?? DEFAULT_CONFIG.summaryRecentLimit,
                DEFAULT_CONFIG.summaryRecentLimit,
                0,
                3650
            ),
            defaultExpandK: this.normalizePositiveInteger(raw.defaultExpandK, DEFAULT_CONFIG.defaultExpandK, 1, 100),
            defaultThreshold: this.normalizeThreshold(raw.defaultThreshold, DEFAULT_CONFIG.defaultThreshold),
            model: String(raw.model || '').trim(),
            modelTimeoutMs: this.normalizePositiveInteger(raw.modelTimeoutMs ?? DEFAULT_CONFIG.modelTimeoutMs, DEFAULT_CONFIG.modelTimeoutMs, 100, 600000),
            maxContextTokens: this.normalizePositiveInteger(raw.maxContextTokens, DEFAULT_CONFIG.maxContextTokens, 1024),
            maxOutputTokens: this.normalizePositiveInteger(raw.maxOutputTokens, DEFAULT_CONFIG.maxOutputTokens, 128),
            maxConcurrentTasks: this.normalizePositiveInteger(raw.maxConcurrentTasks, DEFAULT_CONFIG.maxConcurrentTasks, 1, 20),
            publicFolderPrefixes: Array.isArray(raw.publicFolderPrefixes)
                ? raw.publicFolderPrefixes.map(String).map(item => item.trim()).filter(Boolean)
                : [...DEFAULT_CONFIG.publicFolderPrefixes],
            ignoreFolders: Array.isArray(raw.ignoreFolders)
                ? raw.ignoreFolders.map(String).map(item => item.trim()).filter(Boolean)
                : [...DEFAULT_CONFIG.ignoreFolders],
            timelinePrompt: String(raw.timelinePrompt || '').trim(),
            summaryPrompt: String(raw.summaryPrompt || '').trim(),
            compactPrompt: String(raw.compactPrompt || '').trim(),
            aliases: this._normalizeStringArrayMap(raw.aliases),
            agentFolders: this._normalizeStringArrayMap(raw.agentFolders),
            agentGranularity: this._normalizeGranularityMap(raw.agentGranularity),
            autoSync: this.normalizeAutoSync(raw.autoSync)
        };
    }

    normalizeAutoSync(raw = {}) {
        raw = raw || {};
        const agents = new Set();
        for (const name of Array.isArray(raw.agents) ? raw.agents : []) {
            try {
                agents.add(this.safeAgentName(name));
            } catch {
                console.warn('[VCPTimeLine] Ignoring invalid autoSync agent name');
            }
        }
        return {
            enabled: raw.enabled === true,
            agents: [...agents],
            cron: String(raw.cron || '').trim() || DEFAULT_AUTO_SYNC.cron,
            maxConcurrentAgents: Math.min(agents.size, 3),
            currentMonthMinIntervalDays: this.normalizePositiveInteger(
                raw.currentMonthMinIntervalDays, DEFAULT_AUTO_SYNC.currentMonthMinIntervalDays, 1, 366
            ),
            currentDayMinIntervalHours: this.normalizePositiveInteger(
                raw.currentDayMinIntervalHours, DEFAULT_AUTO_SYNC.currentDayMinIntervalHours, 1, 168
            ),
            runOnStartupDelayMs: this.normalizePositiveInteger(
                raw.runOnStartupDelayMs, DEFAULT_AUTO_SYNC.runOnStartupDelayMs, 0, 2147483647
            )
        };
    }

    startAutoSync() {
        if (this.autoSyncJob || !this.config.enabled || !this.config.autoSync?.enabled || !this.config.autoSync.agents.length) return;
        const { cron, runOnStartupDelayMs } = this.config.autoSync;
        const tz = process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai';
        const run = () => {
            if (this.autoSyncJob) {
                void this.runAutoSync(new Date(), tz)
                    .catch(error => console.warn('[VCPTimeLine] Auto sync failed:', error.message));
            }
        };
        try {
            new Intl.DateTimeFormat('en', { timeZone: tz });
            this.autoSyncJob = require('node-schedule').scheduleJob({ rule: cron, tz }, run);
            if (!this.autoSyncJob) throw new Error('无效的巡检 Cron');
            this.autoSyncTimer = setTimeout(run, runOnStartupDelayMs);
        } catch (error) {
            console.warn('[VCPTimeLine] Auto sync not scheduled:', error.message);
        }
    }

    async shutdown() {
        clearTimeout(this.autoSyncTimer);
        this.autoSyncTimer = null;
        this.autoSyncJob?.cancel();
        this.autoSyncJob = null;
        await this.autoSyncTask?.catch(() => {});
        await this.summaryWrites;
    }

    getAutoSyncStatePath() {
        return path.join(__dirname, 'auto_sync_state.json');
    }

    async runAutoSync(now = new Date(), tz = process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai') {
        const config = this.config.autoSync;
        if (this.autoSyncTask || !this.config.enabled || !config?.enabled) return;
        const task = this.syncRecentMonths(now, tz, config);
        this.autoSyncTask = task;
        try {
            await task;
        } finally {
            this.autoSyncTask = null;
        }
    }

    async syncRecentMonths(now, tz, config) {
        const { year, month, day, monthKey: currentMonth, dayKey: currentDay } = this.formatDatePartsInTz(now, tz);
        const previousMonth = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
        const previousDay = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
        const statePath = this.getAutoSyncStatePath();
        let state = {};
        try {
            state = JSON.parse(await fsp.readFile(statePath, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }

        let stateWrites = Promise.resolve();
        const saveProgress = (agent, period, patch) => {
            const write = stateWrites.then(async () => {
                const periods = Object.hasOwn(state, agent) ? state[agent] : {};
                const next = {
                    ...state,
                    [agent]: { ...periods, [period]: { ...periods[period], ...patch } }
                };
                await this.writeJsonAtomic(statePath, next);
                state = next;
            });
            stateWrites = write.catch(() => {});
            return write;
        };
        const getProgress = (agent, period) => Object.hasOwn(state, agent) ? state[agent][period] : undefined;
        const agents = config.agents.values();
        const worker = async () => {
            for (const agent of agents) {
                try {
                    const granularity = this.getAgentGranularity(agent);
                    if (granularity === 'day') {
                        await this.syncAgentDays(agent, previousDay, currentDay, now, config, getProgress, saveProgress);
                    } else {
                        await this.syncAgentMonths(agent, previousMonth, currentMonth, now, config, getProgress, saveProgress);
                    }
                } catch (error) {
                    console.warn(`[VCPTimeLine] Auto sync failed for ${agent}:`, error.message);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(config.maxConcurrentAgents, config.agents.length) }, worker));
    }

    async syncAgentMonths(agent, previous, current, now, config, getProgress, saveProgress) {
        const memories = await this.discoverMemories(agent, previous, current, 'month');
        for (const key of [previous, current]) {
            const notes = memories.get(key);
            if (!notes?.length) continue; // Preserve existing artifacts when the month is empty.
            const status = getProgress(agent, key) ?? {};
            const inputDigest = hash(JSON.stringify([...notes].sort()));
            try {
                let [file] = await this.listTimelineFiles(agent, [key], 'month');
                const lastGenerated = status.generatedAt ?? (file ? (await fsp.stat(file.fullPath)).mtimeMs : 0);
                const due = key === previous || now.getTime() - lastGenerated >= config.currentMonthMinIntervalDays * DAY_MS;
                if (!file || (status.inputDigest !== inputDigest && due)) {
                    await this.generateTimelines(agent, { overwrite: true, granularity: 'month' }, new Map([[key, notes]]));
                    await saveProgress(agent, key, { inputDigest, generatedAt: now.getTime() });
                    [file] = await this.listTimelineFiles(agent, [key], 'month');
                }
                if (!file) continue;
                const store = await this.readSummaryStore();
                if (!store[agent]?.[key] || status.summarySourceHash !== hash(file.content)) {
                    await this.generateSummaries(agent, { periods: [key], granularity: 'month', overwrite: true }, source =>
                        saveProgress(agent, key, { summarySourceHash: hash(source.content) })
                    );
                }
            } catch (error) {
                if (error.code !== 'TIMELINE_GENERATION_IN_PROGRESS') {
                    console.warn(`[VCPTimeLine] Auto sync failed for ${agent}/${key}:`, error.message);
                }
            }
        }
    }

    async syncAgentDays(agent, previousDay, currentDay, now, config, getProgress, saveProgress) {
        const memories = await this.discoverMemories(agent, previousDay, currentDay, 'day');
        const minIntervalMs = (config.currentDayMinIntervalHours ?? DEFAULT_AUTO_SYNC.currentDayMinIntervalHours) * HOUR_MS;
        for (const key of [previousDay, currentDay]) {
            const notes = memories.get(key);
            if (!notes?.length) continue; // Preserve existing artifacts when the day is empty.
            const status = getProgress(agent, key) ?? {};
            const inputDigest = hash(JSON.stringify([...notes].sort()));
            try {
                let [file] = await this.listTimelineFiles(agent, [key], 'day');
                const lastGenerated = status.generatedAt ?? (file ? (await fsp.stat(file.fullPath)).mtimeMs : 0);
                const due = key === previousDay || now.getTime() - lastGenerated >= minIntervalMs;
                if (!file || (status.inputDigest !== inputDigest && due)) {
                    await this.generateTimelines(agent, { overwrite: true, granularity: 'day' }, new Map([[key, notes]]));
                    await saveProgress(agent, key, { inputDigest, generatedAt: now.getTime() });
                    [file] = await this.listTimelineFiles(agent, [key], 'day');
                }
                if (!file) continue;
                const store = await this.readSummaryStore();
                if (!store[agent]?.[key] || status.summarySourceHash !== hash(file.content)) {
                    await this.generateSummaries(agent, { periods: [key], granularity: 'day', overwrite: true }, source =>
                        saveProgress(agent, key, { summarySourceHash: hash(source.content) })
                    );
                }
            } catch (error) {
                if (error.code !== 'TIMELINE_GENERATION_IN_PROGRESS') {
                    console.warn(`[VCPTimeLine] Auto sync failed for ${agent}/${key}:`, error.message);
                }
            }
        }
    }

    _normalizeStringArrayMap(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const result = {};
        for (const [key, arr] of Object.entries(raw)) {
            if (Array.isArray(arr)) {
                const cleaned = arr.map(String).map(s => s.trim()).filter(Boolean);
                if (cleaned.length) result[key] = cleaned;
            }
        }
        return result;
    }

    _getValidAuthorNames(agentName) {
        const aliases = this.config.aliases?.[agentName];
        return new Set([agentName, ...(Array.isArray(aliases) ? aliases : [])]);
    }

    async _discoverAliases(agentName) {
        const authors = new Set();
        let topEntries = [];
        try {
            topEntries = await fsp.readdir(this.dailyNoteRoot, { withFileTypes: true });
        } catch { return []; }

        for (const entry of topEntries) {
            if (entry.isDirectory() && this.shouldScanTopLevel(entry.name, agentName)) {
                await this._scanAuthors(path.join(this.dailyNoteRoot, entry.name), authors, 0);
            }
        }
        authors.delete(agentName);
        return [...authors].sort();
    }

    async _scanAuthors(dir, authors, depth) {
        if (depth > 5) return;
        let entries = [];
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (!this.config.ignoreFolders.includes(entry.name)) {
                    await this._scanAuthors(path.join(dir, entry.name), authors, depth + 1);
                }
                continue;
            }
            if (!entry.isFile() || !/\.(md|txt)$/i.test(entry.name)) continue;
            const fd = await fsp.open(path.join(dir, entry.name), 'r');
            try {
                const buf = Buffer.alloc(512);
                await fd.read(buf, 0, 512, 0);
                const firstLine = buf.toString('utf8').split(/\r?\n/).find(l => l.trim());
                if (firstLine) {
                    const header = this.parseMemoryHeader(firstLine + '\n');
                    if (header) authors.add(header.author);
                }
            } finally { await fd.close(); }
        }
    }

    async readConfig() {
        try {
            return this.normalizeConfig(JSON.parse(await fsp.readFile(this.getConfigPath(), 'utf8')));
        } catch (error) {
            if (error.code === 'ENOENT') return this.normalizeConfig(DEFAULT_CONFIG);
            throw error;
        }
    }

    async saveConfig(raw) {
        // Older admin clients send only the fields displayed in their form.
        const config = this.normalizeConfig({
            granularity: this.config.granularity,
            summaryRecentLimit: this.config.summaryRecentLimit,
            agentGranularity: this.config.agentGranularity,
            autoSync: this.config.autoSync,
            modelTimeoutMs: this.config.modelTimeoutMs,
            timelinePrompt: this.config.timelinePrompt,
            summaryPrompt: this.config.summaryPrompt,
            compactPrompt: this.config.compactPrompt,
            ...raw
        });
        await this.writeJsonAtomic(this.getConfigPath(), config);
        this.config = config;
        return config;
    }

    safeAgentName(agentName) {
        const normalized = String(agentName || '').trim();
        if (!normalized || normalized === '.' || normalized === '..' || /[<>:"/\\|?*\x00-\x1F]/.test(normalized)) {
            throw new Error('Agent 名称无效');
        }
        return normalized;
    }

    getTimelineDir(agentName, create = false) {
        const safeName = this.safeAgentName(agentName);
        const expectedName = `${safeName}timeline`;
        let actualName = expectedName;

        // Linux 文件系统大小写敏感。优先复用服务器上已经存在的
        // <Agent>timeline / <Agent>TimeLine / <Agent>TIMELINE 等真实目录，
        // 避免读取时落到另一个大小写不同的新路径。
        try {
            const entries = fs.readdirSync(this.dailyNoteRoot, { withFileTypes: true });
            const existing = entries.find(entry =>
                entry.isDirectory() && entry.name.toLocaleLowerCase() === expectedName.toLocaleLowerCase()
            );
            if (existing) actualName = existing.name;
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }

        const dir = path.join(this.dailyNoteRoot, actualName);
        if (create) fs.mkdirSync(dir, { recursive: true });
        return dir;
    }

    getSummaryPath() {
        return path.join(__dirname, 'timeline_summaries.json');
    }

    async readSummaryStore() {
        try {
            const value = JSON.parse(await fsp.readFile(this.getSummaryPath(), 'utf8'));
            return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
        } catch (error) {
            if (error.code === 'ENOENT') return {};
            throw error;
        }
    }

    async writeJsonAtomic(target, value) {
        await fsp.mkdir(path.dirname(target), { recursive: true });
        const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
        await fsp.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
        await fsp.rename(temp, target);
    }

    extractText(content) {
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) return content.map(part => part?.type === 'text' ? part.text || '' : '').join('');
        if (content && typeof content.text === 'string') return content.text;
        return '';
    }

    replaceText(content, replacer) {
        if (typeof content === 'string') return replacer(content);
        if (Array.isArray(content)) {
            return content.map(part => part?.type === 'text' && typeof part.text === 'string'
                ? { ...part, text: replacer(part.text) }
                : part);
        }
        if (content && typeof content.text === 'string') return { ...content, text: replacer(content.text) };
        return content;
    }

    parsePlaceholder(match) {
        return TimelinePlaceholderProcessor.parsePlaceholder(match, this.config);
    }

    findLatestRealMessage(messages, role, pluginConfig = {}, excludeIndex = -1) {
        if (!Array.isArray(messages)) return '';
        if (role === 'user') {
            // 不传恒等 sanitize，保留内置 stripSystemNotificationBlocks，避免纯 [系统通知] 块被误认成有效提问
            return resolveLatestIntentMessage(messages, {
                vcpIntentContext: pluginConfig?.vcpIntentContext || null
            }).rawContent;
        }
        for (let index = messages.length - 1; index >= 0; index--) {
            if (index === excludeIndex) continue;
            const message = messages[index];
            if (message?.role !== role) continue;
            const text = this.extractText(message.content);
            if (!text.trim()) continue;
            return text;
        }
        return '';
    }

    async buildQueryContext(messages, pluginConfig = {}) {
        if (!this.contextBridge) return { queryVector: null, userText: '', aiText: '' };
        const intent = resolveLatestIntentMessage(messages, {
            vcpIntentContext: pluginConfig?.vcpIntentContext || null,
            sanitize: (text, role) => this.contextBridge.sanitize(text, role)
        });
        const userText = intent.sanitizedContent || '';
        const aiText = this.contextBridge.sanitize(
            this.findLatestRealMessage(messages, 'assistant', pluginConfig, intent.index),
            'assistant'
        );
        const [userVector, aiVector] = await Promise.all([
            userText ? this.contextBridge.embedText(userText, { contextRole: 'user' }) : null,
            aiText ? this.contextBridge.embedText(aiText, { contextRole: 'assistant' }) : null
        ]);
        return {
            queryVector: this.contextBridge.weightedAverage([userVector, aiVector], [0.7, 0.3]),
            userText,
            aiText
        };
    }

    async listTimelineFiles(agentName, periods, granularity = null) {
        const dir = this.getTimelineDir(agentName, false);
        const targetGranularity = granularity === 'all'
            ? 'all'
            : this.getAgentGranularity(agentName, granularity);
        try {
            const names = await fsp.readdir(dir);
            const files = [];
            for (const name of [...names].sort()) {
                const period = this.parseTimelineFileName(name, targetGranularity);
                if (!period) continue;
                if (Array.isArray(periods) && !periods.includes(period)) continue;
                const fullPath = path.join(dir, name);
                const content = await fsp.readFile(fullPath, 'utf8');
                files.push({
                    month: period,
                    period,
                    granularity: this.detectPeriodGranularity(period),
                    name,
                    fullPath,
                    content
                });
            }
            return files;
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
    }

    async buildInjection(agentName, queryContext, k, threshold, options = {}) {
        const [summary, recall] = await Promise.all([
            this.buildSummaryInjection(agentName, options),
            this.buildRecallInjection(agentName, queryContext, k, threshold, options)
        ]);
        return [summary, recall].filter(Boolean).join('\n\n');
    }

    async buildSummaryInjection(agentName, options = {}) {
        const granularity = this.getAgentGranularity(agentName, options?.granularity);
        const rawLimit = options?.limit ?? this.config.summaryRecentLimit ?? 0;
        const limit = this.normalizePositiveInteger(rawLimit, 0, 0, 3650);
        const store = await this.readSummaryStore();
        const agentSummaries = store[agentName] || {};
        let periods = Object.keys(agentSummaries)
            .filter(key => this.isValidPeriodKey(key, granularity))
            .sort();
        if (limit > 0 && periods.length > limit) {
            periods = periods.slice(-limit);
        }
        const summaryLines = periods
            .map(period => `- ${period}：${agentSummaries[period]}`)
            .filter(Boolean);
        const unitLabel = granularity === 'day' ? '日' : '月';
        const emptyLabel = granularity === 'day' ? '（暂无按日时间线摘要）' : '（暂无月度时间线摘要）';
        return [
            `## ${agentName}的所有时间线（${unitLabel}）`,
            summaryLines.length > 0 ? summaryLines.join('\n') : emptyLabel
        ].join('\n\n');
    }

    async buildRecallInjection(agentName, queryContext, k, threshold, options = {}) {
        const { queryVector, userText = '', aiText = '' } = queryContext || {};
        const sections = [];
        const canRetrieve = typeof this.contextBridge?.retrieveDiary === 'function';
        const canSearch = typeof this.contextBridge?.searchDiary === 'function';
        if (
            !queryVector ||
            !this.contextBridge ||
            (!canRetrieve && !canSearch) ||
            k < 1
        ) {
            return '';
        }
        const granularity = this.getAgentGranularity(agentName, options?.granularity);
        const files = await this.listTimelineFiles(agentName, undefined, granularity);
        if (files.length === 0) return '';

        // Timeline 文档已经位于 dailynote/<Agent>timeline，由 KnowledgeBaseManager 自动建立向量索引。
        // 此处只复用 RAG 生成的 queryVector 搜索现有 chunk，绝不重新向量化 Timeline 文档。
        // 优先由 Rust Native River Query 完成 ANN、候选融合、hydrate、语义去重与
        // Topology V3；桥接层仅在异常或能力不可用时明确回退纯 KNN。
        // 索引名称必须与服务器上的真实目录名完全一致（Linux 大小写敏感）。
        const indexName = path.basename(this.getTimelineDir(agentName, false));
        const candidateK = Math.max(k * 8, 20);
        let chunks = [];
        let retrievalMeta = null;

        if (canRetrieve) {
            const queryText = [userText, aiText]
                .filter(text => String(text || '').trim())
                .join('\n');
            const retrieval = await this.contextBridge.retrieveDiary({
                diaryNames: indexName,
                queryVector,
                k: candidateK,
                candidateK: Math.max(candidateK * 4, 100),
                engine: 'rivermemo',
                fallback: 'knn',
                queryText,
                userText,
                aiText
            });
            chunks = retrieval?.results || [];
            retrievalMeta = retrieval?.meta || null;
        } else {
            // 兼容 ContextBridge 1.0：桥接层未升级时退化为普通 KNN。
            chunks = await this.contextBridge.searchDiary(indexName, queryVector, candidateK);
        }

        const fileByPeriod = new Map(files.map(file => [file.period || file.month, file]));
        const bestScoreByPeriod = new Map();

        for (const chunk of Array.isArray(chunks) ? chunks : []) {
            const sourcePath = String(chunk?.fullPath || chunk?.sourceFile || '').replace(/\\/g, '/');
            const fileName = path.posix.basename(sourcePath);
            const period = this.parseTimelineFileName(fileName, granularity);
            if (!period || !fileByPeriod.has(period)) continue;
            const score = Number(chunk?.rerank_score ?? chunk?.score ?? -1);
            if (!Number.isFinite(score)) continue;
            if (!bestScoreByPeriod.has(period) || score > bestScoreByPeriod.get(period)) {
                bestScoreByPeriod.set(period, score);
            }
        }

        const expanded = [...bestScoreByPeriod.entries()]
            .map(([period, score]) => ({ ...fileByPeriod.get(period), period, score }))
            .filter(file => file.score >= threshold)
            .sort((a, b) => b.score - a.score)
            .slice(0, k);

        if (expanded.length > 0) {
            let retrievalMode = '纯 KNN 检索';
            if (retrievalMeta?.riverMemoUsed) {
                retrievalMode = retrievalMeta.nativeJointQueryUsed
                    ? 'Rust 原生 RiverMemo 联合检索'
                    : 'RiverMemo 原生拓扑检索（兼容路径）';
            }
            const scopeLabel = granularity === 'day' ? '按日' : '月度';
            sections.push([
                `## 与当前对话相关的完整${scopeLabel}时间线（Top ${expanded.length}，阈值 ${threshold}，${retrievalMode}）`,
                ...expanded.map(file => `### ${file.period || file.month}（相关度 ${file.score.toFixed(4)}）\n${file.content.trim()}`)
            ].join('\n\n'));
        }
        return sections.join('\n\n');
    }

    async processMessages(messages, pluginConfig = {}) {
        // RAG 已基于原始声明统一调度并回填，绝不扫描其召回正文。
        if (this.isTimelineManagedByRag?.()) return messages;
        if (!this.config.enabled || !Array.isArray(messages)) return messages;

        // 三种入口共用可信规则，每种仅接受第一个可信声明。
        // 单次替换清除其余声明，不递归展开注入内容。
        const declarations = new Map();
        for (let index = 0; index < messages.length; index++) {
            const message = messages[index];
            const text = this.extractText(message?.content);
            const trusted = message?.role === 'system'
                || (message?.role === 'user' && /^\s*\[系统/.test(text));
            if (!trusted) continue;

            for (const match of text.matchAll(new RegExp(PLACEHOLDER_REGEX.source, PLACEHOLDER_REGEX.flags))) {
                const declaration = this.parsePlaceholder(match);
                if (!declarations.has(declaration.kind)) {
                    declarations.set(declaration.kind, { index, ...declaration });
                }
            }
        }

        const needsQuery = [...declarations.keys()].some(kind => kind !== 'Summary');
        const queryContext = needsQuery ? await this.buildQueryContext(messages, pluginConfig) : null;
        const injections = new Map();
        for (const [kind, declaration] of declarations) {
            const agentName = this.safeAgentName(declaration.agentName);
            const options = (declaration.granularity || declaration.limit)
                ? { granularity: declaration.granularity, limit: declaration.limit }
                : undefined;
            const injection = kind === 'Summary'
                ? (options ? await this.buildSummaryInjection(agentName, options) : await this.buildSummaryInjection(agentName))
                : kind === 'Recall'
                    ? (options ? await this.buildRecallInjection(agentName, queryContext, declaration.k, declaration.threshold, options) : await this.buildRecallInjection(agentName, queryContext, declaration.k, declaration.threshold))
                    : (options ? await this.buildInjection(agentName, queryContext, declaration.k, declaration.threshold, options) : await this.buildInjection(agentName, queryContext, declaration.k, declaration.threshold));
            injections.set(kind, injection);
        }

        const accepted = new Set();
        return messages.map((message, index) => ({
            ...message,
            content: this.replaceText(message.content, text =>
                text.replace(
                    new RegExp(PLACEHOLDER_REGEX.source, PLACEHOLDER_REGEX.flags),
                    (placeholder, suffix) => {
                        const kind = suffix || 'combined';
                        const declaration = declarations.get(kind);
                        if (!accepted.has(kind) && declaration && index === declaration.index && placeholder === declaration.placeholder) {
                            accepted.add(kind);
                            return injections.get(kind);
                        }
                        return '';
                    }
                )
            )
        }));
    }

    parseMemoryHeader(content) {
        for (const line of String(content || '').split(/\r?\n/)) {
            if (!line.trim()) continue;
            const match = HEADER_REGEX.exec(line.trim());
            if (!match) return null;
            const year = Number(match[1]);
            const monthNumber = Number(match[2]);
            const dayNumber = Number(match[3]);
            if (!this.isValidDateParts(year, monthNumber, dayNumber)) return null;
            const month = `${match[1]}-${String(monthNumber).padStart(2, '0')}`;
            const day = `${month}-${String(dayNumber).padStart(2, '0')}`;
            return {
                month,
                day,
                author: match[4].trim()
            };
        }
        return null;
    }

    shouldScanTopLevel(name, agentName) {
        const isTimelineDirectory = name.toLocaleLowerCase() === `${agentName}timeline`.toLocaleLowerCase();
        if (isTimelineDirectory) return false;
        const explicitFolders = this.config.agentFolders?.[agentName];
        if (Array.isArray(explicitFolders) && explicitFolders.length > 0) {
            return explicitFolders.includes(name);
        }
        return [agentName, ...this.config.publicFolderPrefixes].some(prefix => name.startsWith(prefix));
    }

    async discoverMemories(agentName, startPeriod, endPeriod, granularity = null) {
        const resolvedGranularity = this.getAgentGranularity(agentName, granularity);
        const grouped = new Map();
        let topEntries = [];
        try {
            topEntries = await fsp.readdir(this.dailyNoteRoot, { withFileTypes: true });
        } catch (error) {
            if (error.code === 'ENOENT') throw new Error(`dailynote 目录不存在：${this.dailyNoteRoot}`);
            throw error;
        }

        const walk = async dir => {
            const entries = await fsp.readdir(dir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isDirectory()) {
                    if (!this.config.ignoreFolders.includes(entry.name)) await walk(path.join(dir, entry.name));
                    continue;
                }
                if (!entry.isFile() || !/\.(md|txt)$/i.test(entry.name)) continue;
                const fullPath = path.join(dir, entry.name);
                const content = await fsp.readFile(fullPath, 'utf8');
                const header = this.parseMemoryHeader(content);
                const validNames = this._getValidAuthorNames(agentName);
                if (!header || !validNames.has(header.author)) continue;
                const period = resolvedGranularity === 'day' ? header.day : header.month;
                if (!this.matchesPeriodRange(period, startPeriod, endPeriod)) continue;
                const lines = content.split(/\r?\n/);
                const firstNonEmpty = lines.findIndex(line => line.trim());
                const headerLine = firstNonEmpty >= 0 ? lines[firstNonEmpty].trim() : '';
                const body = lines.filter((_, index) => index !== firstNonEmpty).join('\n').trim();
                if (!body) continue;
                if (!grouped.has(period)) grouped.set(period, []);
                // 保留日记原始首行的具体日期，让时间线总结模型能够建立事件级时间线。
                grouped.get(period).push(`${headerLine}\n${body}`);
            }
        };

        for (const entry of topEntries) {
            if (entry.isDirectory() && this.shouldScanTopLevel(entry.name, agentName)) {
                await walk(path.join(this.dailyNoteRoot, entry.name));
            }
        }
        return grouped;
    }

    estimateTokens(text) {
        const chinese = (String(text || '').match(/[\u4e00-\u9fff]/g) || []).length;
        return Math.ceil(chinese * 1.5 + (String(text || '').length - chinese) * 0.25);
    }

    splitByBudget(items, budget) {
        const chunks = [];
        let current = [];
        let tokens = 0;
        for (const item of items) {
            const count = this.estimateTokens(item);
            if (current.length > 0 && tokens + count > budget) {
                chunks.push(current.join('\n\n---\n\n'));
                current = [];
                tokens = 0;
            }
            current.push(item);
            tokens += count;
        }
        if (current.length > 0) chunks.push(current.join('\n\n---\n\n'));
        return chunks;
    }

    withToolUseForbidden(systemPrompt) {
        const normalized = String(systemPrompt || '').trim();
        if (normalized.includes(VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER)) {
            return normalized;
        }
        return normalized
            ? `${VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER}\n${normalized}`
            : VCP_TOOL_USE_FORBIDDEN_PLACEHOLDER;
    }

    renderPromptTemplate(customPrompt, fallbackPrompt, variables = {}) {
        const custom = String(customPrompt || '').trim();
        if (!custom) return fallbackPrompt;
        const agentName = String(variables.agentName ?? '');
        const period = String(variables.period ?? variables.month ?? '');
        const month = String(variables.month ?? period);
        const day = String(variables.day ?? period);
        const granularity = String(variables.granularity ?? (this.detectPeriodGranularity(period) || DEFAULT_GRANULARITY));
        return custom
            .replace(/\{\{\s*(?:agentName|agent)\s*\}\}/g, () => agentName)
            .replace(/\{\{\s*month\s*\}\}/g, () => month)
            .replace(/\{\{\s*period\s*\}\}/g, () => period)
            .replace(/\{\{\s*(?:day|date)\s*\}\}/g, () => day)
            .replace(/\{\{\s*granularity\s*\}\}/g, () => granularity);
    }

    async callModel(systemPrompt, userPrompt, maxTokens = this.config.maxOutputTokens) {
        const port = this.runtimeConfig.PORT || process.env.PORT || 3000;
        const key = this.runtimeConfig.Key || process.env.Key || '';
        if (!key) throw new Error('服务器 Key 未配置');
        if (!this.config.model) throw new Error('VCPTimeLine 模型未配置');
        const { default: fetch } = await import('node-fetch');
        const traceId = randomUUID();
        const timeoutMs = this.config.modelTimeoutMs;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const guardedSystemPrompt = this.withToolUseForbidden(systemPrompt);
        let stage = 'response_headers';
        try {
            const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
                method: 'POST',
                signal: controller.signal,
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'X-VCP-Timeline-Trace': traceId },
                body: JSON.stringify({
                    model: this.config.model,
                    stream: false,
                    max_tokens: maxTokens,
                    messages: [
                        { role: 'system', content: guardedSystemPrompt },
                        { role: 'user', content: userPrompt }
                    ]
                })
            });
            stage = 'response_body';
            const text = await response.text();
            if (!response.ok) throw new Error(`模型返回 ${response.status}: ${text.slice(0, 500)}`);
            const payload = JSON.parse(text);
            const output = payload?.choices?.[0]?.message?.content;
            if (typeof output !== 'string' || !output.trim()) throw new Error('模型未返回有效内容');
            return output.trim();
        } catch (error) {
            if (!controller.signal.aborted) throw error;
            const waitingFor = stage === 'response_headers' ? '等待 ToolBox 响应头' : '读取 ToolBox 响应正文';
            throw Object.assign(new Error(`VCPTimeLine 模型请求超时（${timeoutMs} ms，${waitingFor}；诊断 ID：${traceId}）`, { cause: error }), {
                code: 'TIMELINE_MODEL_TIMEOUT'
            });
        } finally {
            clearTimeout(timer);
        }
    }

    async summarizeMonth(agentName, month, memories) {
        const defaultPrompt = `为 Agent「${agentName}」整理 ${month} 的月度记忆，用 Markdown 写给以后想找回某件事来龙去脉的人。
先找出材料中能辨认的几条具体事件脉络：同一个问题如何解决、同一项计划如何推进，或一次相处怎样改变了双方的决定。每条用“## 具体事件名”作标题，以一小段写清谁遇到了什么、后来哪一步改变了局面、到本月最后一次记录时进展如何。标题要能认出是哪件事，不用“工作”“生活”“上旬”这类大筐。按材料决定条数，不凑数；没有连续进展的独立大事也可单写。
同一件事即使跨日、跨作者或跨输入分段，也只写一处；归并分段稿时重新对齐事件，不拼接各段目录。同一天发生的两件事不一定有关。把有据可查的 YYYY-MM-DD 放在关键节点旁，不把日期当目录；“[YYYY-MM-DD] - 作者”是记录的日期和署名，不一定是事件发生的日期和当事人。保留观点归属，未决就写未决，不补造动机、因果或结局。
主线之后用“## 零星补充”收下未纳入主线但值得回忆的小事，用简短条目写出具体的人、事或细节，不重复主线；只有零星材料就只写补充，没有则省略。全文最后仅留一行“Tag: 标签1, 标签2, ...”。`;
        const prompt = this.renderPromptTemplate(this.config.timelinePrompt, defaultPrompt, { agentName, month });
        const budget = Math.max(512, this.config.maxContextTokens - this.config.maxOutputTokens - 1000);
        let chunks = this.splitByBudget(memories, budget);
        let outputs = [];
        for (let index = 0; index < chunks.length; index++) {
            outputs.push(await this.callModel(prompt, `第 ${index + 1}/${chunks.length} 段记忆：\n\n${chunks[index]}`));
        }
        while (outputs.length > 1) {
            const combined = outputs.map((value, index) => `【分段 ${index + 1}】\n${value}`).join('\n\n');
            const mergeChunks = this.splitByBudget([combined], budget);
            if (mergeChunks.length === 1) {
                outputs = [await this.callModel(prompt, `合并以下分段时间线，去重并按逻辑排序：\n\n${combined}`)];
            } else {
                outputs = [];
                for (const chunk of mergeChunks) outputs.push(await this.callModel(prompt, chunk));
            }
        }
        return outputs[0] || '';
    }

    async summarizeDay(agentName, day, memories) {
        const defaultPrompt = `为 Agent「${agentName}」整理 ${day} 当日的记忆时间线，用 Markdown 写给以后想找回这一天来龙去脉的人。
先找出当日材料中能辨认的几条具体事件脉络：遇到了什么问题、如何推进或决定、到当日最后一次记录时结果如何。每条用“## 具体事件名”作标题，以一小段写清经过与转折。标题要能认出是哪件事，不用“上午”“日常”“工作”这类大筐。按材料决定条数，不凑数；没有连续进展的独立大事也可单写。
同一件事即使跨篇日记或跨输入分段，也只写一处；归并分段稿时重新对齐事件，不拼接各段目录。保留观点归属，未决就写未决，不补造动机、因果或结局。
主线之后用“## 零星补充”收下未纳入主线但值得回忆的小事，用简短条目写出具体的人、事或细节，不重复主线；只有零星材料就只写补充，没有则省略。全文最后仅留一行“Tag: 标签1, 标签2, ...”。`;
        const prompt = this.renderPromptTemplate(this.config.timelinePrompt, defaultPrompt, {
            agentName,
            month: day,
            period: day,
            day,
            granularity: 'day'
        });
        const budget = Math.max(512, this.config.maxContextTokens - this.config.maxOutputTokens - 1000);
        const chunks = this.splitByBudget(memories, budget);
        let outputs = [];
        for (let index = 0; index < chunks.length; index++) {
            outputs.push(await this.callModel(prompt, `第 ${index + 1}/${chunks.length} 段记忆：\n\n${chunks[index]}`));
        }
        while (outputs.length > 1) {
            const combined = outputs.map((value, index) => `【分段 ${index + 1}】\n${value}`).join('\n\n');
            const mergeChunks = this.splitByBudget([combined], budget);
            if (mergeChunks.length === 1) {
                outputs = [await this.callModel(prompt, `合并以下分段时间线，去重并按逻辑排序：\n\n${combined}`)];
            } else {
                outputs = [];
                for (const chunk of mergeChunks) outputs.push(await this.callModel(prompt, chunk));
            }
        }
        return outputs[0] || '';
    }

    async summarizePeriod(agentName, period, memories, granularity = null) {
        const resolved = this.normalizeGranularity(granularity, this.detectPeriodGranularity(period) || DEFAULT_GRANULARITY);
        if (resolved === 'day') return this.summarizeDay(agentName, period, memories);
        return this.summarizeMonth(agentName, period, memories);
    }

    async generateOneLineSummary(agentName, period, timeline, granularity = null) {
        const resolved = this.normalizeGranularity(granularity, this.detectPeriodGranularity(period) || DEFAULT_GRANULARITY);
        const defaultPrompt = resolved === 'day'
            ? `把 Agent「${agentName}」在 ${period} 的当日时间线写成一句能认出这一天的摘要。优先点名当天最重要的具体事件，说清发生了什么变化或推进到哪一步；若只有独立小事，选最有辨识度的一件，不强造主线。不把零星补充硬塞进一句话。只输出有原文依据的一句话，不要标题、列表、Tag、解释或前后缀。`
            : `把 Agent「${agentName}」在 ${period} 的月度时间线写成一句能认出这个月的摘要。优先点名最重要的具体事件，说清发生了什么变化或截至月末仍在推进什么；若只有独立小事，选最有辨识度的一件，不强造主线。不罗列日期，不把零星补充硬塞进一句话。只输出有原文依据的一句话，不要标题、列表、Tag、解释或前后缀。`;
        const prompt = this.renderPromptTemplate(this.config.summaryPrompt, defaultPrompt, {
            agentName,
            month: period,
            period,
            day: period,
            granularity: resolved
        });
        return this.callModel(prompt, timeline, this.config.maxOutputTokens);
    }

    async compactTimelineContent(agentName, period, content) {
        agentName = this.safeAgentName(agentName);
        const granularity = this.detectPeriodGranularity(period);
        if (!granularity) throw new Error('周期必须为 YYYY-MM 或 YYYY-MM-DD');

        const normalized = String(content || '').replace(/\r\n/g, '\n').trim();
        if (!normalized) throw new Error('当前 Timeline 内容为空');

        const lines = normalized.split('\n');
        const firstLine = lines.shift()?.trim() || '';
        let lastNonEmptyIndex = lines.length - 1;
        while (lastNonEmptyIndex >= 0 && !lines[lastNonEmptyIndex].trim()) lastNonEmptyIndex--;

        let tagLine = '';
        if (lastNonEmptyIndex >= 0 && /^Tag\s*[:：]/i.test(lines[lastNonEmptyIndex].trim())) {
            tagLine = lines[lastNonEmptyIndex].trim();
            lines.splice(lastNonEmptyIndex, 1);
        }

        const body = lines.join('\n').trim();
        if (!body) throw new Error('当前 Timeline 没有可精简的正文');

        const defaultPrompt = granularity === 'day'
            ? `精简 Agent「${agentName}」在 ${period} 的当日时间线。目标是用更少的字留住当天事情的来龙去脉。
把同一件事的多次记录收拢到一个具体的 Markdown 二级标题下；若已有清晰的事件标题，沿用它，不另造分类。每条主线用短段保留关键人物、起因、转折和最后可确认的结果或未决状态，删掉重复汇报、例行过程和空泛评价。不补写原文没有的因果，不把个人看法写成事实。
没进入主线、但以后可能想找的小事集中在末尾“## 零星补充”，一事一句，不用“其他日常若干”代替具体内容。原文只有零星小事时不硬造主线；没有补充则省略此节。只输出精简后的 Markdown 正文，不要添加日期作者行、Tag 行、解释、前后缀或代码围栏。`
            : `精简 Agent「${agentName}」在 ${period} 的月度时间线。目标是用更少的字留住事情的来龙去脉，而不是把每一天缩成一句“几号做了什么”。
若原文按日排列，把跨日反复出现的同一件事收拢到一个具体的 Markdown 二级标题下；若已有清晰的事件标题，沿用它，不另造分类。每条主线用短段保留关键人物、起因、真正的转折和最后可确认的结果或未决状态，删掉重复汇报、例行过程和空泛评价。关键日期贴在对应变化旁；不要因时间相近就合并不同事件，不补写原文没有的因果，不把个人看法写成事实。
没进入主线、但以后可能想找的小事集中在末尾“## 零星补充”，一事一句，不用“其他日常若干”代替具体内容。原文只有零星小事时不硬造主线；没有补充则省略此节。只输出精简后的 Markdown 正文，不要添加日期作者行、Tag 行、解释、前后缀或代码围栏。`;
        const prompt = this.renderPromptTemplate(this.config.compactPrompt, defaultPrompt, {
            agentName,
            month: period,
            period,
            day: period,
            granularity
        });
        let compactedBody = await this.callModel(prompt, body, this.config.maxOutputTokens);
        compactedBody = compactedBody
            .replace(/^```(?:markdown|md)?\s*\n?/i, '')
            .replace(/\n?```\s*$/i, '')
            .trim();

        if (!compactedBody) throw new Error('模型未返回有效的精简正文');
        return [firstLine, compactedBody, tagLine].filter(Boolean).join('\n\n') + '\n';
    }

    buildTimestamp(agentName, period) {
        if (this.detectPeriodGranularity(period) === 'day') {
            const [year, monthNumber, dayNumber] = period.split('-').map(Number);
            return `[${year}-${monthNumber}-${dayNumber}] - ${agentName}`;
        }
        const [year, monthNumber] = period.split('-').map(Number);
        const lastDay = new Date(year, monthNumber, 0).getDate();
        return `[${year}-${monthNumber}-${lastDay}] - ${agentName}`;
    }

    createStatus(agentName, kind) {
        return {
            agentName,
            kind,
            running: true,
            phase: 'preparing',
            phaseLabel: '准备源数据',
            completed: 0,
            total: 0,
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            finishedAt: null,
            error: null
        };
    }

    updateStatus(agentName, patch) {
        const current = this.generationStatuses.get(agentName) || this.createStatus(agentName, patch.kind || 'timeline');
        const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
        this.generationStatuses.set(agentName, next);
        return next;
    }

    getGenerationStatus(agentName) {
        return this.generationStatuses.get(agentName) || {
            agentName, kind: null, running: false, phase: 'idle', phaseLabel: '空闲',
            completed: 0, total: 0, startedAt: null, updatedAt: null, finishedAt: null, error: null
        };
    }

    async generateTimelines(agentName, options = {}, scannedMemories) {
        agentName = this.safeAgentName(agentName);
        if (this.generationLocks.has(agentName)) throw Object.assign(new Error('该 Agent 已有生成任务运行中'), { code: 'TIMELINE_GENERATION_IN_PROGRESS' });
        const status = this.createStatus(agentName, 'timeline');
        this.generationStatuses.set(agentName, status);
        const granularity = this.getAgentGranularity(agentName, options.granularity);
        const startPeriod = options.startPeriod ?? options.startMonth;
        const endPeriod = options.endPeriod ?? options.endMonth;
        const unitName = granularity === 'day' ? '按日' : '月度';

        const task = (async () => {
            const memories = scannedMemories ?? await this.discoverMemories(agentName, startPeriod, endPeriod, granularity);
            const periods = [...memories.keys()].sort();
            this.updateStatus(agentName, { phase: 'generating', phaseLabel: `生成${unitName}时间线`, total: periods.length });
            const dir = this.getTimelineDir(agentName, true);
            const generated = [];
            for (let index = 0; index < periods.length; index++) {
                const period = periods[index];
                const target = path.join(dir, `${period}.md`);
                if (!options.overwrite && fs.existsSync(target)) {
                    this.updateStatus(agentName, { completed: index + 1, phaseLabel: `跳过已存在周期 ${period}` });
                    continue;
                }
                const timeline = await this.summarizePeriod(agentName, period, memories.get(period), granularity);
                const document = `${this.buildTimestamp(agentName, period)}\n# ${period} ${agentName}时间线\n\n${timeline.trim()}\n`;
                await fsp.writeFile(target, document, 'utf8');
                generated.push(period);
                this.updateStatus(agentName, { completed: index + 1, phaseLabel: `已生成 ${period}` });
            }
            this.updateStatus(agentName, {
                running: false, phase: 'completed', phaseLabel: `${unitName}时间线生成完成`,
                finishedAt: new Date().toISOString()
            });
            return { generated, total: periods.length, granularity };
        })().catch(error => {
            this.updateStatus(agentName, {
                running: false, phase: 'failed', phaseLabel: '生成失败',
                finishedAt: new Date().toISOString(), error: error.message
            });
            throw error;
        }).finally(() => this.generationLocks.delete(agentName));

        this.generationLocks.set(agentName, task);
        return task;
    }

    async generateSummaries(agentName, options = {}, onSaved) {
        agentName = this.safeAgentName(agentName);
        if (this.generationLocks.has(agentName)) throw Object.assign(new Error('该 Agent 已有生成任务运行中'), { code: 'TIMELINE_GENERATION_IN_PROGRESS' });
        this.generationStatuses.set(agentName, this.createStatus(agentName, 'summary'));
        const granularity = this.getAgentGranularity(agentName, options.granularity);
        const targetPeriods = options.periods ?? options.months;
        const unitName = granularity === 'day' ? '按日' : '月度';

        const task = (async () => {
            const files = await this.listTimelineFiles(agentName, targetPeriods, granularity);
            let summaries = (await this.readSummaryStore())[agentName] || {};
            this.updateStatus(agentName, { phase: 'summarizing', phaseLabel: `生成${unitName}一句话摘要`, total: files.length });
            for (let index = 0; index < files.length; index++) {
                const file = files[index];
                const period = file.period || file.month;
                if (options.overwrite || !summaries[period]) {
                    const summary = await this.generateOneLineSummary(agentName, period, file.content, granularity);
                    summaries = await this.storeSummary(agentName, period, summary, options.overwrite);
                    if (onSaved) await onSaved(file);
                }
                this.updateStatus(agentName, { completed: index + 1, phaseLabel: `已处理 ${period}` });
            }
            this.updateStatus(agentName, {
                running: false, phase: 'completed', phaseLabel: '一句话摘要生成完成',
                finishedAt: new Date().toISOString()
            });
            return summaries;
        })().catch(error => {
            this.updateStatus(agentName, {
                running: false, phase: 'failed', phaseLabel: '摘要生成失败',
                finishedAt: new Date().toISOString(), error: error.message
            });
            throw error;
        }).finally(() => this.generationLocks.delete(agentName));

        this.generationLocks.set(agentName, task);
        return task;
    }

    startTask(agentName, kind, options) {
        agentName = this.safeAgentName(agentName);
        if (this.generationLocks.has(agentName)) {
            return { accepted: false, status: this.getGenerationStatus(agentName) };
        }
        const task = kind === 'summary'
            ? this.generateSummaries(agentName, options)
            : this.generateTimelines(agentName, options);
        task.catch(error => console.warn(`[VCPTimeLine] ${kind} task failed for "${agentName}":`, error.message));
        return { accepted: true, status: this.getGenerationStatus(agentName) };
    }

    async listAgents() {
        const names = new Set();
        try {
            for (const entry of await fsp.readdir(this.dailyNoteRoot, { withFileTypes: true })) {
                if (!entry.isDirectory()) continue;
                const match = /^(.*?)timeline$/i.exec(entry.name.trim());
                if (match?.[1]) names.add(match[1]);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
        const store = await this.readSummaryStore();
        Object.keys(store).forEach(name => names.add(name));
        return [...names].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    }

    async getAgentDetail(agentName) {
        agentName = this.safeAgentName(agentName);
        const [files, store] = await Promise.all([this.listTimelineFiles(agentName, undefined, 'all'), this.readSummaryStore()]);
        return {
            agentName,
            granularity: this.getAgentGranularity(agentName),
            summaries: store[agentName] || {},
            files: files.map(file => ({
                month: file.month,
                period: file.period,
                granularity: file.granularity,
                name: file.name,
                content: file.content
            })),
            status: this.getGenerationStatus(agentName)
        };
    }

    async saveTimelineFile(agentName, period, content) {
        agentName = this.safeAgentName(agentName);
        if (!this.detectPeriodGranularity(period)) throw new Error('周期必须为 YYYY-MM 或 YYYY-MM-DD');
        const dir = this.getTimelineDir(agentName, true);
        await fsp.writeFile(path.join(dir, `${period}.md`), String(content || ''), 'utf8');
    }

    async saveSummary(agentName, period, summary) {
        agentName = this.safeAgentName(agentName);
        if (!this.detectPeriodGranularity(period)) throw new Error('周期必须为 YYYY-MM 或 YYYY-MM-DD');
        return this.storeSummary(agentName, period, String(summary || '').trim(), true);
    }

    async storeSummary(agentName, month, summary, overwrite) {
        const write = this.summaryWrites.then(async () => {
            const store = await this.readSummaryStore();
            const existing = Object.hasOwn(store, agentName) ? store[agentName] : {};
            if (!overwrite && existing[month]) return existing;
            const summaries = { ...existing, [month]: summary };
            await this.writeJsonAtomic(this.getSummaryPath(), { ...store, [agentName]: summaries });
            return summaries;
        });
        this.summaryWrites = write.catch(() => {});
        return write;
    }

    registerRoutes(app, adminApiRouter, pluginConfig, projectBasePath) {
        // PluginManager 通过 registerRoutes.length >= 4 判断是否采用新版签名。
        // 必须保留四个形参，才能收到真正受管理面板鉴权保护的 adminApiRouter；
        // 两参数签名会被当成旧协议，第二个参数实际变成 pluginConfig，导致全部路由注册失败。
        void app;
        void pluginConfig;
        void projectBasePath;
        const route = (method, url, handler) => adminApiRouter[method](url, async (req, res) => {
            try {
                await handler(req, res);
            } catch (error) {
                const conflict = error.code === 'TIMELINE_GENERATION_IN_PROGRESS';
                res.status(conflict ? 409 : 500).json({ success: false, error: error.message });
            }
        });

        route('get', '/vcp-timeline/config', async (_req, res) => {
            this.config = await this.readConfig();
            res.json({ success: true, config: this.config });
        });
        route('put', '/vcp-timeline/config', async (req, res) => {
            res.json({ success: true, config: await this.saveConfig(req.body || {}), message: 'VCPTimeLine 配置已保存' });
        });
        route('get', '/vcp-timeline/agents', async (_req, res) => {
            res.json({ success: true, agents: await this.listAgents() });
        });
        route('get', '/vcp-timeline/agents/:agentName', async (req, res) => {
            res.json({ success: true, detail: await this.getAgentDetail(req.params.agentName) });
        });
        route('get', '/vcp-timeline/agents/:agentName/status', async (req, res) => {
            const agentName = this.safeAgentName(req.params.agentName);
            res.json({ success: true, status: this.getGenerationStatus(agentName) });
        });
        route('put', '/vcp-timeline/agents/:agentName/files/:month', async (req, res) => {
            await this.saveTimelineFile(req.params.agentName, req.params.month, req.body?.content);
            res.json({ success: true, message: '时间线文件已保存' });
        });
        route('post', '/vcp-timeline/agents/:agentName/files/:month/compact', async (req, res) => {
            const content = await this.compactTimelineContent(
                req.params.agentName,
                req.params.month,
                req.body?.content
            );
            res.json({ success: true, content, message: 'Timeline 正文已精简，请确认后保存' });
        });
        route('put', '/vcp-timeline/agents/:agentName/summaries/:month', async (req, res) => {
            const summaries = await this.saveSummary(req.params.agentName, req.params.month, req.body?.summary);
            res.json({ success: true, summaries, message: '月度摘要已保存' });
        });
        route('post', '/vcp-timeline/agents/:agentName/generate-timelines', async (req, res) => {
            const started = this.startTask(req.params.agentName, 'timeline', req.body || {});
            res.status(started.accepted ? 202 : 409).json({ success: started.accepted, ...started });
        });
        route('post', '/vcp-timeline/agents/:agentName/generate-summaries', async (req, res) => {
            const started = this.startTask(req.params.agentName, 'summary', req.body || {});
            res.status(started.accepted ? 202 : 409).json({ success: started.accepted, ...started });
        });
        route('get', '/vcp-timeline/agents/:agentName/discover-aliases', async (req, res) => {
            const agentName = this.safeAgentName(req.params.agentName);
            const suggestions = await this._discoverAliases(agentName);
            res.json({ success: true, suggestions });
        });

        route('get', '/vcp-timeline/agents/:agentName/folders', async (req, res) => {
            const agentName = this.safeAgentName(req.params.agentName);
            const allDirs = (await fsp.readdir(this.dailyNoteRoot, { withFileTypes: true }))
                .filter(e => e.isDirectory())
                .map(e => e.name)
                .filter(name => name.toLocaleLowerCase() !== `${agentName}timeline`.toLocaleLowerCase());
            const explicitFolders = this.config.agentFolders?.[agentName];
            const currentlyIncluded = Array.isArray(explicitFolders) && explicitFolders.length > 0
                ? new Set(explicitFolders)
                : new Set(allDirs.filter(name =>
                    [agentName, ...this.config.publicFolderPrefixes].some(prefix => name.startsWith(prefix))
                  ));
            res.json({
                success: true,
                folders: allDirs.map(name => ({ name, included: currentlyIncluded.has(name) }))
            });
        });
    }
}


module.exports = new VCPTimeLine();