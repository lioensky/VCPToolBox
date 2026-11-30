// VCPTavern.js
const fsSync = require('fs');
const fs = fsSync.promises;
const path = require('path');
const { safeFilePath } = require('../../modules/safeFilePath');
const express = require('express');
const ruleEngine = require(path.join(__dirname, 'ruleEngine'));

const PRESETS_DIR = path.join(__dirname, 'presets');
const ACCESS_LOG_FILE = path.join(__dirname, 'access_logs.json');
const SESSION_STATE_FILE = path.join(__dirname, 'session_state.json');
const REPORT_TIMEZONE = process.env.REPORT_TIMEZONE || 'Asia/Shanghai';
const MAX_SESSION_STATE_ENTRIES = 500;
const PRESET_EXT_KEYS = ['autoTrigger', 'priority', 'match'];
const RULE_EXT_KEYS = ['when', 'phase', 'phases', 'tailMode', 'cooldown', 'suppressIfToolUsedInTurn', 'suppressIfToolUsedRecently'];

class VCPTavern {
    constructor() {
        this.presets = new Map();
        this.activePhases = new Set(['turn_start']); // 当前所有启用规则订阅的管线相位索引（O(1) 惰性门）
        this.accessLogs = new Map(); // 存储预设的最后访问时间
        this.sessionStates = new Map(); // 存储会话级万能注入计数与冷却态
        this.debugMode = false;
        this.pluginManager = null;
        this.accessLogSaveQueue = Promise.resolve();
        this.sessionStateSaveQueue = Promise.resolve();
        this._presetLoadQueue = Promise.resolve();
        this._lastSelfWriteAt = 0;
        this.presetsWatcher = null;
        this._reloadPresetsTimer = null;
    }

    async _writeFileAtomic(filePath, content) {
        if (typeof fs.rename !== 'function') {
            await fs.writeFile(filePath, content, 'utf-8');
            return;
        }
        const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
        try {
            await fs.writeFile(tmpPath, content, 'utf-8');
            let lastErr = null;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    await fs.rename(tmpPath, filePath);
                    return;
                } catch (err) {
                    lastErr = err;
                    if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') && attempt < 2) {
                        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
                        continue;
                    }
                    throw err;
                }
            }
            if (lastErr) throw lastErr;
        } catch (err) {
            if (typeof fs.unlink === 'function') {
                try { await fs.unlink(tmpPath); } catch { /* ignore cleanup error */ }
            }
            throw err;
        }
    }

    _rebuildActivePhases() {
        const phases = new Set(['turn_start']);
        for (const preset of this.presets.values()) {
            if (!preset || !Array.isArray(preset.rules)) continue;
            // 未开启 autoTrigger 的预设不会被动激活 tool_loop / post_preprocess / before_upstream，
            // 仅显式 {{VCPTavern::PresetName}} 或开启 autoTrigger 时才会按规则相位生效。
            if (preset.autoTrigger !== true) continue;
            for (const rule of preset.rules) {
                if (!rule?.enabled) continue;
                const rulePhases = ruleEngine.getRulePhases(rule);
                for (const p of rulePhases) phases.add(p);
            }
        }
        this.activePhases = phases;
    }

    shouldRunPhase(phase, requestPreprocessorConfig = null) {
        const normalized = String(phase || 'turn_start').trim().toLowerCase();
        if (normalized === 'turn_start') return true;
        if (this.activePhases.has(normalized)) return true;
        const explicitPhases = requestPreprocessorConfig?.tavernInteraction?._tavernMeta?.explicitPhases;
        if (explicitPhases instanceof Set && explicitPhases.has(normalized)) {
            return true;
        }
        return false;
    }

    _startPresetsWatcher() {
        if (this.presetsWatcher || typeof fsSync.watch !== 'function') return;
        try {
            this.presetsWatcher = fsSync.watch(PRESETS_DIR, (eventType, filename) => {
                if (filename && !String(filename).endsWith('.json')) return;
                if (Date.now() - this._lastSelfWriteAt < 400) return;
                if (this._reloadPresetsTimer) clearTimeout(this._reloadPresetsTimer);
                this._reloadPresetsTimer = setTimeout(() => {
                    this._reloadPresetsTimer = null;
                    this._loadPresets().catch(err => {
                        console.error('[VCPTavern] 热重载 presets 目录失败:', err);
                    });
                }, 200);
                this._reloadPresetsTimer.unref?.();
            });
            this.presetsWatcher.unref?.();
            this.presetsWatcher.on?.('error', (err) => {
                if (this.debugMode) console.warn('[VCPTavern] presets 热监听异常:', err.message);
            });
        } catch (err) {
            if (this.debugMode) console.warn('[VCPTavern] 无法开启 presets 目录热监听:', err.message);
        }
    }

    _stopPresetsWatcher() {
        if (this._reloadPresetsTimer) {
            clearTimeout(this._reloadPresetsTimer);
            this._reloadPresetsTimer = null;
        }
        if (this.presetsWatcher) {
            try { this.presetsWatcher.close(); } catch { /* ignore */ }
            this.presetsWatcher = null;
        }
    }

    async _loadAccessLogs() {
        try {
            const data = await fs.readFile(ACCESS_LOG_FILE, 'utf-8');
            const logs = JSON.parse(data);
            this.accessLogs = new Map(Object.entries(logs));
        } catch (error) {
            if (error.code !== 'ENOENT') {
                console.error('[VCPTavern] 加载访问日志失败:', error);
            }
        }
    }

    _saveAccessLogs() {
        this.accessLogSaveQueue = this.accessLogSaveQueue.then(async () => {
            const logs = Object.fromEntries(this.accessLogs);
            await this._writeFileAtomic(ACCESS_LOG_FILE, JSON.stringify(logs, null, 2));
        }).catch(error => {
            console.error('[VCPTavern] 保存访问日志失败:', error);
        });
        return this.accessLogSaveQueue;
    }

    async _loadSessionStates() {
        try {
            const data = await fs.readFile(SESSION_STATE_FILE, 'utf-8');
            const parsed = JSON.parse(data);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const validEntries = Object.entries(parsed).filter(([, value]) => (
                    value && typeof value === 'object' && typeof value.turnCount === 'number'
                ));
                this.sessionStates = new Map(validEntries);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') {
                console.error('[VCPTavern] 加载会话注入状态失败:', error);
            }
        }
    }

    _saveSessionStates() {
        this.sessionStateSaveQueue = this.sessionStateSaveQueue.then(async () => {
            if (this.sessionStates.size > MAX_SESSION_STATE_ENTRIES) {
                const sorted = Array.from(this.sessionStates.entries())
                    .sort((a, b) => (Number(a[1]?.updatedAt) || 0) - (Number(b[1]?.updatedAt) || 0));
                const overflow = sorted.length - MAX_SESSION_STATE_ENTRIES;
                for (let i = 0; i < overflow; i++) {
                    this.sessionStates.delete(sorted[i][0]);
                }
            }
            const serialized = Object.fromEntries(this.sessionStates);
            await this._writeFileAtomic(SESSION_STATE_FILE, JSON.stringify(serialized, null, 2));
        }).catch(error => {
            console.error('[VCPTavern] 保存会话注入状态失败:', error);
        });
        return this.sessionStateSaveQueue;
    }

    _registerInteractionCommit(config, callback) {
        const interaction = config?.tavernInteraction;
        if (!interaction || typeof callback !== 'function') return;
        if (!Array.isArray(interaction._commitCallbacks)) {
            interaction._commitCallbacks = [];
            let committed = false;
            interaction.commit = async () => {
                if (committed) return;
                committed = true;
                for (const fn of interaction._commitCallbacks) {
                    await fn();
                }
            };
        }
        interaction._commitCallbacks.push(callback);
    }

    _collectTrackedTools(presetList) {
        const tracked = new Set(ruleEngine.DEFAULT_DIARY_TOOLS);
        const addToolName = (raw) => {
            const key = String(raw || '').trim().toLowerCase();
            if (key) tracked.add(key);
        };
        for (const item of presetList) {
            const rules = Array.isArray(item?.preset?.rules) ? item.preset.rules : [];
            for (const rule of rules) {
                if (!rule?.enabled) continue;
                const resetTools = rule?.when?.resetByTools;
                if (Array.isArray(resetTools)) {
                    resetTools.forEach(addToolName);
                }
                const recentTools = rule?.suppressIfToolUsedRecently?.tools;
                if (Array.isArray(recentTools)) {
                    recentTools.forEach(addToolName);
                }
                if (rule.when) {
                    const whenJson = JSON.stringify(rule.when);
                    for (const match of whenJson.matchAll(/turnsSinceTool\.([a-zA-Z0-9_-]+)/gi)) {
                        addToolName(match[1]);
                    }
                }
                const contentStr = typeof rule.content === 'string'
                    ? rule.content
                    : (typeof rule.content?.content === 'string' ? rule.content.content : '');
                if (contentStr.includes('{{TurnsSinceTool:')) {
                    for (const match of contentStr.matchAll(/\{\{TurnsSinceTool:([^}]+)\}\}/g)) {
                        addToolName(match[1]);
                    }
                }
            }
        }
        return tracked;
    }

    async _commitSessionState(sessionKey, { isFlowlock, observedTools = [], firedRuleKeys = [], trackedTools = [], now = Date.now() }) {
        const prev = this.sessionStates.get(sessionKey) || {};
        const nextTurnCount = (Number(prev.turnCount) || 0) + 1;
        const nextFlowlockRounds = isFlowlock ? ((Number(prev.flowlockRounds) || 0) + 1) : 0;
        const prevToolStats = prev.toolStats || {};
        const toolStats = {};
        const ruleStats = { ...(prev.ruleStats || {}) };

        const succeededTools = new Set();
        for (const event of observedTools) {
            if (!event || !event.name || event.success === false) continue;
            succeededTools.add(String(event.name).trim().toLowerCase());
        }

        // 仅持久化规则实际追踪的工具集合，避免任意一次性工具永久粘在 session_state.json 里无限膨胀
        const trackedSet = new Set(
            (Array.isArray(trackedTools) ? trackedTools : Array.from(trackedTools || []))
                .map(t => String(t || '').trim().toLowerCase())
                .filter(Boolean)
        );
        for (const fallbackTool of ruleEngine.DEFAULT_DIARY_TOOLS) {
            trackedSet.add(fallbackTool);
        }

        for (const toolKey of trackedSet) {
            if (succeededTools.has(toolKey)) {
                toolStats[toolKey] = {
                    turnsSince: 0,
                    lastUsedAt: now,
                    lastUsedTurn: nextTurnCount,
                };
            } else {
                const existing = prevToolStats[toolKey];
                toolStats[toolKey] = {
                    turnsSince: existing && typeof existing.turnsSince === 'number'
                        ? existing.turnsSince + 1
                        : nextTurnCount,
                    lastUsedAt: existing?.lastUsedAt || 0,
                    lastUsedTurn: existing?.lastUsedTurn || 0,
                };
            }
        }

        for (const ruleKey of firedRuleKeys) {
            ruleStats[ruleKey] = {
                lastFiredAt: now,
                lastFiredTurn: nextTurnCount,
            };
        }

        this.sessionStates.set(sessionKey, {
            turnCount: nextTurnCount,
            flowlockRounds: nextFlowlockRounds,
            toolStats,
            ruleStats,
            updatedAt: now,
        });
        await this._saveSessionStates();
        if (this.debugMode) {
            console.log(`[VCPTavern] 会话注入状态已提交 (Key: ${sessionKey}, turn=${nextTurnCount}, flowlock=${nextFlowlockRounds}, fired=${firedRuleKeys.length})`);
        }
    }

    _resolveDynamicVariables(text, dynamicVars) {
        if (!text || typeof text !== 'string' || !dynamicVars) return text;
        let resolved = text
            .replace(/\{\{TavernPhase\}\}/g, String(dynamicVars.phase ?? ''))
            .replace(/\{\{RequestSource\}\}/g, String(dynamicVars.source ?? 'chat'))
            .replace(/\{\{AgentName\}\}/g, String(dynamicVars.agentName ?? ''))
            .replace(/\{\{ModelName\}\}/g, String(dynamicVars.model ?? ''))
            .replace(/\{\{TurnCount\}\}/g, String(dynamicVars.turnCount ?? 0))
            .replace(/\{\{TurnsSinceDiary\}\}/g, String(dynamicVars.turnsSinceDiary ?? 0))
            .replace(/\{\{FlowlockRound\}\}/g, String(dynamicVars.flowlockRound ?? 0))
            .replace(/\{\{TriggeredTools\}\}/g, String(dynamicVars.triggeredTools ?? ''))
            .replace(/\{\{LoopDepth\}\}/g, String(dynamicVars.loopStep ?? 0))
            .replace(/\{\{RemainingLoopSteps\}\}/g, dynamicVars.remainingLoopSteps !== null && dynamicVars.remainingLoopSteps !== undefined ? String(dynamicVars.remainingLoopSteps) : '')
            .replace(/\{\{ContextTokens\}\}/g, String(dynamicVars.contextTokens ?? 0))
            .replace(/\{\{ContextLimit\}\}/g, String(dynamicVars.contextLimit ?? 0))
            .replace(/\{\{ContextUsagePercent\}\}/g, dynamicVars.contextUsagePercent !== null && dynamicVars.contextUsagePercent !== undefined ? `${dynamicVars.contextUsagePercent}%` : '')
            .replace(/\{\{SlimmedToolCount\}\}/g, String(dynamicVars.slimmedToolCount ?? 0))
            .replace(/\{\{IdleMinutes\}\}/g, dynamicVars.idleMinutes !== null && dynamicVars.idleMinutes !== undefined ? String(dynamicVars.idleMinutes) : '');

        if (resolved.includes('{{TurnsSinceTool:')) {
            resolved = resolved.replace(/\{\{TurnsSinceTool:([^}]+)\}\}/g, (_, toolName) => {
                const key = String(toolName || '').trim().toLowerCase();
                if (!key) return '0';
                const val = ruleEngine.getTurnsSinceDiary(dynamicVars.sessionState, [key]);
                return String(val);
            });
        }
        if (resolved.includes('{{Fact:') && dynamicVars.facts) {
            resolved = resolved.replace(/\{\{Fact:([^}]+)\}\}/g, (_, factPath) => {
                const val = ruleEngine.getByPath(dynamicVars.facts, String(factPath || '').trim());
                if (val === undefined || val === null) return '';
                return typeof val === 'object' ? JSON.stringify(val) : String(val);
            });
        }
        return resolved;
    }

    _cloneMessageWithContent(message, nextContent) {
        if (!message || typeof message !== 'object') return message;
        return { ...message, content: nextContent };
    }

    _mergePreservedPresetExtensions(incoming, existing) {
        if (!incoming || typeof incoming !== 'object' || !existing || typeof existing !== 'object') {
            return incoming;
        }
        const merged = { ...incoming };
        for (const key of PRESET_EXT_KEYS) {
            if (!Object.prototype.hasOwnProperty.call(merged, key) && Object.prototype.hasOwnProperty.call(existing, key)) {
                merged[key] = existing[key];
            }
        }
        if (Array.isArray(merged.rules) && Array.isArray(existing.rules)) {
            const existingById = new Map();
            for (const oldRule of existing.rules) {
                if (oldRule && oldRule.id) existingById.set(oldRule.id, oldRule);
            }
            merged.rules = merged.rules.map(rule => {
                if (!rule || typeof rule !== 'object' || !rule.id) return rule;
                const oldRule = existingById.get(rule.id);
                if (!oldRule) return rule;
                const nextRule = { ...rule };
                for (const key of RULE_EXT_KEYS) {
                    if (!Object.prototype.hasOwnProperty.call(nextRule, key) && Object.prototype.hasOwnProperty.call(oldRule, key)) {
                        nextRule[key] = oldRule[key];
                    }
                }
                return nextRule;
            });
        }
        return merged;
    }

    // 计算字符串哈希
    _computeHash(str) {
        let hash = 0;
        if (str.length === 0) return hash.toString(16);
        for (let i = 0; i < str.length; i++) {
            const char = str.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash;
        }
        return hash.toString(16);
    }

    // 辅助方法：从消息内容中提取纯文本（兼容多模态数组）
    _getTextFromContent(content) {
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
            return content
                .filter(part => part && part.type === 'text' && typeof part.text === 'string')
                .map(part => part.text)
                .join('\n');
        }
        return '';
    }

    // 辅助方法：更新消息内容中的文本（兼容多模态数组，非破坏性浅拷贝）
    _updateTextInContent(content, updateFn) {
        if (typeof content === 'string') {
            return updateFn(content);
        }
        if (Array.isArray(content)) {
            let updated = false;
            const nextParts = content.map(part => {
                if (!updated && part && part.type === 'text' && typeof part.text === 'string') {
                    updated = true;
                    return { ...part, text: updateFn(part.text) };
                }
                return part;
            });
            if (!updated) {
                nextParts.push({ type: 'text', text: updateFn('') });
            }
            return nextParts;
        }
        return content;
    }

    // 辅助方法：更新消息内容中最后一个文本块（专为 tail 尾部内联追加设计，避免插到多模态图片前面）
    _updateLastTextInContent(content, updateFn) {
        if (typeof content === 'string') {
            return updateFn(content);
        }
        if (Array.isArray(content)) {
            let lastTextIdx = -1;
            for (let i = content.length - 1; i >= 0; i--) {
                const part = content[i];
                if (part && part.type === 'text' && typeof part.text === 'string') {
                    lastTextIdx = i;
                    break;
                }
            }
            const nextParts = content.slice();
            if (lastTextIdx !== -1) {
                nextParts[lastTextIdx] = { ...nextParts[lastTextIdx], text: updateFn(nextParts[lastTextIdx].text) };
            } else {
                nextParts.push({ type: 'text', text: updateFn('') });
            }
            return nextParts;
        }
        return content;
    }

    // 获取会话唯一标识 (Session Key) - 双锚点机制
    _getSessionKey(messages, explicitId) {
        // 1. 显式 ID (最高优先级)
        if (explicitId) return explicitId;

        // --- 锚点 1: 角色身份 (CharID) ---
        let charId = 'UnknownChar';

        // A. 尝试从 name 字段获取
        const assistantMsg = messages.find(m => m.role === 'assistant' && m.name);
        if (assistantMsg && assistantMsg.name) {
            charId = assistantMsg.name;
        } else {
            // B. 尝试从 System Prompt 正则提取 Name/Char
            const systemMsg = messages.find(m => m.role === 'system');
            if (systemMsg && systemMsg.content) {
                const contentStr = this._getTextFromContent(systemMsg.content);
                // 匹配 Name: xxx, Char: xxx, 角色: xxx 等常见格式
                // 忽略大小写，取第一行非空内容
                const nameMatch = contentStr.match(/(?:Name|Char|Character|姓名|角色)\s*[:：]\s*([^\n\r]+)/i) || contentStr.match(/\{\{agent:(\w+)\}\}/i);
                if (nameMatch && nameMatch[1]) {
                    charId = nameMatch[1].trim();
                } else {
                    // C. 实在找不到名字，计算 System Prompt 的哈希 (作为最后的兜底)
                    // 为了抵抗 RAG 变动，我们取 System Prompt 的 *后半部分* (假设破限词在最后且相对固定)
                    // 或者取整个内容的哈希，虽然不稳定，但总比没有好
                    charId = 'SysHash_' + this._computeHash(contentStr.slice(-500)); // 取后500字符
                }
            }
        }

        // --- 锚点 2: 话题标识 (TopicID) ---
        // 使用第一条 User 消息的哈希作为话题指纹
        // 同一个话题内，第一条用户消息通常是不变的
        let topicId = 'DefaultTopic';
        const firstUserMsg = messages.find(m => m.role === 'user');
        if (firstUserMsg && firstUserMsg.content) {
            // 如果内容是数组(多模态)，转字符串处理
            const contentStr = typeof firstUserMsg.content === 'string'
                ? firstUserMsg.content
                : JSON.stringify(firstUserMsg.content);
            topicId = this._computeHash(contentStr);
        }

        // 组合最终 Key: 角色_话题
        // 例如: "Keqing_a1b2c3d4"
        return `${charId}_${topicId}`;
    }

    _formatDuration(ms) {
        if (ms < 1000) return '刚刚';
        const seconds = Math.floor(ms / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);
        const days = Math.floor(hours / 24);

        if (days > 0) return `${days}天${hours % 24}小时`;
        if (hours > 0) return `${hours}小时${minutes % 60}分钟`;
        if (minutes > 0) return `${minutes}分钟`;
        return `${seconds}秒`;
    }

    // 即时解析时间占位符，将当前时间"烤死"进内容中
    _resolveTimeVariables(text) {
        if (!text || typeof text !== 'string') return text;

        const now = new Date();
        const date = now.toLocaleDateString('zh-CN', { timeZone: REPORT_TIMEZONE });
        const time = now.toLocaleTimeString('zh-CN', { timeZone: REPORT_TIMEZONE });
        const today = now.toLocaleDateString('zh-CN', { weekday: 'long', timeZone: REPORT_TIMEZONE });

        return text
            .replace(/\{\{Date\}\}/g, date)
            .replace(/\{\{Time\}\}/g, time)
            .replace(/\{\{Today\}\}/g, today);
    }

    _normalizePlaceholderKey(value) {
        return String(value || '')
            .trim()
            .replace(/^\{\{|\}\}$/g, '');
    }

    _getPresetPlaceholderAllowlist(preset) {
        const configured = Array.isArray(preset?.placeholderAllowlist)
            ? preset.placeholderAllowlist
            : [];

        return new Set(
            configured
                .map(value => this._normalizePlaceholderKey(value))
                .filter(Boolean)
        );
    }

    _isPseudoSystemMessage(text) {
        const normalizedText = String(text || '').trimStart();
        if (!normalizedText) return false;

        const systemPrefixMatch = normalizedText.match(/^\[系统[^\]]*\]/);
        if (!systemPrefixMatch) return false;

        const marker = systemPrefixMatch[0].replace(/[:：]\]$/, ']');
        const isSystemNotification = marker === '[系统通知]';
        if (!isSystemNotification) {
            return true;
        }

        return /\[系统通知结束\]/.test(normalizedText);
    }

    _resolveAllowedPlaceholders(text, allowlist) {
        if (!text || typeof text !== 'string' || !allowlist || allowlist.size === 0) {
            return text;
        }

        if (!this._isPseudoSystemMessage(text)) {
            return text;
        }

        const getAllPlaceholderValues = this.pluginManager?.getAllPlaceholderValues;
        if (typeof getAllPlaceholderValues !== 'function') {
            if (this.debugMode) {
                console.warn('[VCPTavern] 未注入 pluginManager，无法解析预设白名单占位符。');
            }
            return text;
        }

        const values = getAllPlaceholderValues.call(this.pluginManager);
        if (!(values instanceof Map)) {
            if (this.debugMode) {
                console.warn('[VCPTavern] pluginManager.getAllPlaceholderValues() 未返回 Map。');
            }
            return text;
        }

        const placeholderRegex = /\{\{([a-zA-Z0-9_:@#%&^+\-\u2e80-\u2fff\u3040-\u9fff]+)\}\}/g;
        return text.replace(placeholderRegex, (fullPlaceholder, rawKey) => {
            const key = this._normalizePlaceholderKey(rawKey);
            if (!allowlist.has(key) || !values.has(key)) {
                return fullPlaceholder;
            }

            const value = values.get(key);
            if (value === null || value === undefined) {
                return fullPlaceholder;
            }

            if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
                return String(value);
            }

            if (this.debugMode) {
                console.warn(`[VCPTavern] 占位符 ${fullPlaceholder} 的值不是文本，保留原占位符。`);
            }
            return fullPlaceholder;
        });
    }

    // 深度解析消息对象中的时间变量
    _resolveMessageTimeVariables(messageObj) {
        if (!messageObj) return messageObj;

        const resolved = JSON.parse(JSON.stringify(messageObj));

        if (typeof resolved.content === 'string') {
            resolved.content = this._resolveTimeVariables(resolved.content);
        } else if (Array.isArray(resolved.content)) {
            resolved.content = resolved.content.map(part => {
                if (part.type === 'text' && typeof part.text === 'string') {
                    return { ...part, text: this._resolveTimeVariables(part.text) };
                }
                return part;
            });
        }

        return resolved;
    }

  // 检测预设是否需要时间追踪（使用了时间变量或 idle_gap 条件）
  _presetNeedsTimeTracking(preset) {
    if (!preset || !Array.isArray(preset.rules)) return false;

    const timeVarRegex = /\{\{(LastChatTime|TimeSinceLastChat|IdleMinutes)\}\}/;

    for (const rule of preset.rules) {
      if (!rule.enabled) continue;

      if (rule.when) {
        const whenStr = JSON.stringify(rule.when);
        if (/idle_gap|idleMinutes|idleMs/i.test(whenStr)) {
          return true;
        }
      }

      // 提取规则内容的文本（兼容字符串和对象两种格式）
      let textContent = "";
      if (typeof rule.content === "string") {
        textContent = rule.content;
      } else if (rule.content && typeof rule.content.content === "string") {
        textContent = rule.content.content;
      } else if (rule.content && typeof rule.content === "object") {
        // 兜底：序列化搜索
        textContent = JSON.stringify(rule.content);
      }

      if (timeVarRegex.test(textContent)) {
        return true;
      }
    }

    return false;
  }

    async initialize(config, dependencies = {}) {
        this.debugMode = config.DebugMode || false;
        this.pluginManager = dependencies.pluginManager || null;
        await this._loadPresets();
        await this._loadAccessLogs();
        await this._loadSessionStates();
        this._startPresetsWatcher();
        console.log('[VCPTavern] 插件已初始化。');
    }

    async _loadPresets() {
        const runLoad = async () => {
            try {
                await fs.mkdir(PRESETS_DIR, { recursive: true });
                const presetFiles = await fs.readdir(PRESETS_DIR);
                const nextPresets = new Map();
                for (const file of presetFiles) {
                    if (file.endsWith('.json')) {
                        const presetName = path.basename(file, '.json');
                        try {
                            const content = await fs.readFile(path.join(PRESETS_DIR, file), 'utf-8');
                            nextPresets.set(presetName, JSON.parse(content));
                            if (this.debugMode) console.log(`[VCPTavern] 已加载预设: ${presetName}`);
                        } catch (e) {
                            const previous = this.presets.get(presetName);
                            if (previous) {
                                nextPresets.set(presetName, previous);
                                console.warn(`[VCPTavern] 预设文件 ${file} 解析失败，已保留旧快照避免失效:`, e.message);
                            } else {
                                console.error(`[VCPTavern] 加载预设文件失败 ${file}:`, e);
                            }
                        }
                    }
                }
                this.presets = nextPresets;
                this._rebuildActivePhases();
            } catch (error) {
                console.error('[VCPTavern] 加载预设目录失败:', error);
            }
        };
        this._presetLoadQueue = this._presetLoadQueue.then(runLoad, runLoad);
        return this._presetLoadQueue;
    }

    _parseTriggerSpec(triggerContent) {
        const parts = triggerContent.split('::');
        const presetName = (parts[0] || '').trim();
        let explicitSessionId;
        let blacklistRules = [];

        for (let i = 1; i < parts.length; i++) {
            const part = parts[i];
            if (part.startsWith('blacklist:')) {
                const listStr = part.slice('blacklist:'.length);
                blacklistRules = listStr
                    .split(',')
                    .map(s => s.trim())
                    .filter(s => s.length > 0);
            } else if (part.trim()) {
                explicitSessionId = part.trim();
            }
        }
        return { presetName, explicitSessionId, blacklistRules };
    }

    _extractAndStripTriggers(messages) {
        const systemIndex = messages.findIndex(m => m && m.role === 'system' && m.content);
        if (systemIndex === -1) {
            return { messages, explicit: null, autoBlacklist: [] };
        }

        const systemContentStr = this._getTextFromContent(messages[systemIndex].content);
        const triggerRegex = /\{\{VCPTavern::(.+?)\}\}/g;
        const matches = Array.from(systemContentStr.matchAll(triggerRegex));
        if (matches.length === 0) {
            return { messages, explicit: null, autoBlacklist: [] };
        }

        let explicit = null;
        const autoBlacklist = [];
        const cleanupPresets = new Set();

        for (const match of matches) {
            const parsed = this._parseTriggerSpec(match[1]);
            if (!parsed.presetName) continue;
            cleanupPresets.add(parsed.presetName);
            if (parsed.presetName.toLowerCase() === 'auto') {
                autoBlacklist.push(...parsed.blacklistRules);
            } else if (!explicit) {
                explicit = parsed;
            }
        }

        let cleanedMessages = messages;
        const ensureCloned = () => {
            if (cleanedMessages === messages) {
                cleanedMessages = [...messages];
            }
        };

        for (const nameToClean of cleanupPresets) {
            const escapedPreset = nameToClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const globalCleanupRegex = new RegExp(`\\{\\{VCPTavern::${escapedPreset}(?:::[^}]*)?\\}\\}`, 'g');

            for (let i = 0; i < cleanedMessages.length; i++) {
                const msg = cleanedMessages[i];
                if (!msg || !msg.content) continue;
                const beforeText = this._getTextFromContent(msg.content);
                if (!globalCleanupRegex.test(beforeText)) {
                    globalCleanupRegex.lastIndex = 0;
                    continue;
                }
                globalCleanupRegex.lastIndex = 0;
                ensureCloned();
                const updatedContent = this._updateTextInContent(msg.content, (text) => text.replace(globalCleanupRegex, '').trim());
                cleanedMessages[i] = this._cloneMessageWithContent(msg, updatedContent);
                if (this.debugMode && i !== systemIndex) {
                    console.log(`[VCPTavern] 已清除 ${msg.role} 消息中的重复占位符 {{VCPTavern::${nameToClean}}}`);
                }
            }
        }

        return { messages: cleanedMessages, explicit, autoBlacklist };
    }

    _presetNeedsSessionState(preset) {
        if (!preset || !Array.isArray(preset.rules)) return false;
        if (preset.autoTrigger === true) return true;
        return preset.rules.some(rule => {
            if (!rule?.enabled) return false;
            if (rule.cooldown || rule.suppressIfToolUsedRecently) return true;
            const whenStr = rule.when ? JSON.stringify(rule.when) : '';
            if (/flowlock_relay|turn_cadence/i.test(whenStr)) return true;
            const contentStr = typeof rule.content === 'string'
                ? rule.content
                : (typeof rule.content?.content === 'string' ? rule.content.content : '');
            return /\{\{(TurnsSinceDiary|FlowlockRound)\}\}/.test(contentStr);
        });
    }

    _applyPresetRules(newMessages, ctx) {
        const {
            presetName,
            preset,
            blacklistRules,
            phase,
            tavernContext,
            config,
            sessionKey,
            sessionState,
            isFlowlock,
            turnObservedTools,
            turnFiredCounts,
            firedRuleKeys,
            now,
        } = ctx;

        if (!preset || !Array.isArray(preset.rules)) return newMessages;

        const skipRuleByName = (rule) => blacklistRules.length > 0 && blacklistRules.includes(rule.name);
        const nonBlacklistedRules = preset.rules.filter(r => !skipRuleByName(r));
        const skippedRules = preset.rules.filter(r => r.enabled && skipRuleByName(r));
        if (this.debugMode && skippedRules.length > 0) {
            console.log(`[VCPTavern] 黑名单已静默规则 (${presetName}): ${skippedRules.map(r => `"${r.name}"`).join(', ')}`);
        }

        const logKey = `${presetName}:${sessionKey}`;
        const presetNeedsTimeTracking = this._presetNeedsTimeTracking(preset);
        let idleMs = null;
        let idleMinutes = null;
        let lastChatTimeStr = '';
        let timeSinceLastChatStr = '';

        if (presetNeedsTimeTracking) {
            if (this.accessLogs.has(logKey)) {
                const lastTime = this.accessLogs.get(logKey);
                const diff = Math.max(0, now - lastTime);
                idleMs = diff;
                idleMinutes = Math.floor(diff / 60000);
                const lastDate = new Date(lastTime);
                lastChatTimeStr = `上次对话时间：${lastDate.toLocaleString('zh-CN', { timeZone: REPORT_TIMEZONE })}`;
                timeSinceLastChatStr = `距离上次对话已过去 ${this._formatDuration(diff)}`;

                if (this.debugMode) {
                    console.log(`[VCPTavern] 预设 ${presetName} (ID:${sessionKey}) 上次访问: ${lastChatTimeStr}, 间隔: ${timeSinceLastChatStr}`);
                }
            }

            const interactionRef = config?.tavernInteraction;
            const timeCommitKeys = interactionRef
                ? (interactionRef._timeCommitKeys = interactionRef._timeCommitKeys || new Set())
                : null;
            if (!timeCommitKeys || !timeCommitKeys.has(logKey)) {
                timeCommitKeys?.add(logKey);
                this._registerInteractionCommit(config, async () => {
                    const completedAt = Date.now();
                    this.accessLogs.set(logKey, Math.max(completedAt, Number(this.accessLogs.get(logKey)) || 0));
                    await this._saveAccessLogs();
                    if (this.debugMode) console.log(`[VCPTavern] 成功交互时间已更新 (Key: ${logKey})`);
                });
            }
        }

        const turnsSinceDiary = ruleEngine.getTurnsSinceDiary(sessionState);
        const flowlockRound = isFlowlock ? ((Number(sessionState?.flowlockRounds) || 0) + 1) : (Number(sessionState?.flowlockRounds) || 0);
        const loopDepth = Number(tavernContext?.recursionDepth) || 0;
        const loopStep = phase === 'tool_loop' ? (loopDepth + 1) : 0;
        const maxLoopSteps = Number(tavernContext?.maxRecursion) || 0;
        const remainingLoopSteps = (phase === 'tool_loop' && maxLoopSteps > 0)
            ? Math.max(0, maxLoopSteps - loopStep)
            : null;
        const rawBudget = tavernContext?.budget && typeof tavernContext.budget === 'object' ? tavernContext.budget : {};
        const contextTokens = Number(rawBudget.estimated) || 0;
        const contextLimit = Number(rawBudget.limit) || 0;
        const contextRatio = contextLimit > 0 ? (contextTokens / contextLimit) : (Number(rawBudget.ratio) || 0);
        const contextUsagePercent = contextLimit > 0 ? Math.round(contextRatio * 100) : null;
        const slimmedToolCount = Number(rawBudget.slimmedCount) || 0;
        const budgetPruned = Boolean(rawBudget.pruned);
        const requestSource = String(tavernContext?.source || 'chat').trim().toLowerCase() || 'chat';
        const hasMedia = newMessages.some(m => Array.isArray(m?.content) && m.content.some(p => p && p.type === 'image_url'));
        const turnsSinceToolMap = {};
        if (sessionState?.toolStats && typeof sessionState.toolStats === 'object') {
            for (const [k, v] of Object.entries(sessionState.toolStats)) {
                if (v && typeof v.turnsSince === 'number') turnsSinceToolMap[k] = v.turnsSince;
            }
        }

        const facts = {
            phase,
            session: {
                key: sessionKey,
                turnCount: Number(sessionState?.turnCount) || 0,
                turnsSinceDiary,
                turnsSinceTool: turnsSinceToolMap,
                idleMs,
                idleMinutes,
            },
            request: {
                id: tavernContext?.requestId || null,
                source: requestSource,
                isFlowlock: Boolean(isFlowlock),
                flowlockRound,
                agent: ctx.agentName || '',
                model: ctx.model || '',
                requestedModel: tavernContext?.requestedModel || ctx.model || '',
            },
            loop: {
                depth: loopDepth,
                step: loopStep,
                maxSteps: maxLoopSteps,
                remaining: remainingLoopSteps,
                toolCount: turnObservedTools.length,
            },
            budget: {
                estimated: contextTokens,
                limit: contextLimit,
                ratio: contextRatio,
                percent: contextUsagePercent,
                slimmedCount: slimmedToolCount,
                pruned: budgetPruned,
            },
            message: {
                count: newMessages.length,
                hasMedia,
            },
        };

        const evalContext = {
            presetName,
            phase,
            messages: newMessages,
            tavernContext,
            toolEvents: Array.isArray(tavernContext?.toolEvents) ? tavernContext.toolEvents : [],
            turnObservedTools,
            sessionState,
            isFlowlock,
            turnFiredCounts,
            idleMs,
            facts,
            now,
        };

        const matchedEntries = [];
        for (const rule of nonBlacklistedRules) {
            const evalResult = ruleEngine.evaluateRule(rule, evalContext);
            if (evalResult.matched) {
                matchedEntries.push({ rule, triggeredTools: evalResult.triggeredTools || [] });
            }
        }

        if (matchedEntries.length === 0) {
            return newMessages;
        }

        const matchedRules = matchedEntries.map(item => item.rule);
        const needsTimeTracking = this._presetNeedsTimeTracking({ ...preset, rules: matchedRules });
        const placeholderAllowlist = this._getPresetPlaceholderAllowlist(preset);

        const resolveExtendedVariables = (content, triggeredTools) => {
            if (!content) return content;
            const dynamicVars = {
                phase,
                source: requestSource,
                agentName: ctx.agentName || '',
                model: ctx.model || '',
                turnCount: Number(sessionState?.turnCount) || 0,
                turnsSinceDiary,
                flowlockRound,
                triggeredTools: (triggeredTools || []).join(', '),
                loopStep,
                remainingLoopSteps,
                contextTokens,
                contextLimit,
                contextUsagePercent,
                slimmedToolCount,
                idleMinutes,
                sessionState,
                facts,
            };
            const replaceFn = (text) => {
                if (typeof text !== 'string') return text;
                let resolved = this._resolveTimeVariables(text);
                resolved = this._resolveDynamicVariables(resolved, dynamicVars);
                resolved = this._resolveAllowedPlaceholders(resolved, placeholderAllowlist);
                if (needsTimeTracking || presetNeedsTimeTracking) {
                    resolved = resolved
                        .replace(/\{\{LastChatTime\}\}/g, lastChatTimeStr)
                        .replace(/\{\{TimeSinceLastChat\}\}/g, timeSinceLastChatStr);
                }
                return resolved;
            };

            if (typeof content === 'string') {
                return replaceFn(content);
            }
            if (Array.isArray(content)) {
                return content.map(part => {
                    if (part && part.type === 'text' && typeof part.text === 'string') {
                        return { ...part, text: replaceFn(part.text) };
                    }
                    return part;
                });
            }
            if (content && typeof content === 'object') {
                const resolved = { ...content };
                if (Object.prototype.hasOwnProperty.call(resolved, 'content')) {
                    resolved.content = resolveExtendedVariables(resolved.content, triggeredTools);
                }
                return resolved;
            }
            return content;
        };

        const ensureMessageObject = (content, defaultRole = 'system') => {
            if (typeof content === 'string') {
                return { role: defaultRole, content };
            }
            return { ...content };
        };

        const recordFired = (rule, triggeredTools) => {
            const ruleKey = `${presetName}:${rule.id || rule.name || 'unnamed'}`;
            turnFiredCounts[ruleKey] = (turnFiredCounts[ruleKey] || 0) + 1;
            firedRuleKeys.add(ruleKey);
            if (this.debugMode) {
                console.log(`[VCPTavern] [${phase}] 规则命中并注入: ${presetName}/${rule.name || rule.id} (type=${rule.type}, tools=${(triggeredTools || []).join(', ') || 'none'})`);
            }
        };

        const embedEntries = matchedEntries.filter(({ rule }) => rule.type === 'embed');
        const relativeEntries = matchedEntries
            .filter(({ rule }) => rule.type === 'relative' && rule.target !== 'tail')
            .sort((a, b) => (a.rule.position === 'before' ? -1 : 1));
        const depthEntries = matchedEntries
            .filter(({ rule }) => rule.type === 'depth')
            .sort((a, b) => (Number(b.rule.depth) || 0) - (Number(a.rule.depth) || 0));
        const tailEntries = matchedEntries.filter(({ rule }) => rule.type === 'tail' || (rule.type === 'relative' && rule.target === 'tail'));

        // 1. 嵌入注入 (直接修改现有消息内容，浅拷贝避免篡改外部对象)
        for (const { rule, triggeredTools } of embedEntries) {
            let textToEmbed = typeof rule.content === 'object' ? rule.content.content : rule.content;
            if (typeof textToEmbed !== 'string') continue;

            textToEmbed = resolveExtendedVariables(textToEmbed, triggeredTools);
            const embedFn = (content) => this._updateTextInContent(content, (originalText) => {
                if (rule.position === 'before') {
                    return textToEmbed.trim() + '\n\n' + originalText.trim();
                }
                return originalText.trim() + '\n\n' + textToEmbed.trim();
            });

            if (rule.target === 'system') {
                const systemIdx = newMessages.findIndex(m => m && m.role === 'system');
                if (systemIdx !== -1) {
                    newMessages[systemIdx] = this._cloneMessageWithContent(newMessages[systemIdx], embedFn(newMessages[systemIdx].content));
                    recordFired(rule, triggeredTools);
                }
            } else if (rule.target === 'last_user') {
                let lastUserIndex = -1;
                for (let i = newMessages.length - 1; i >= 0; i--) {
                    if (newMessages[i]?.role === 'user') {
                        lastUserIndex = i;
                        break;
                    }
                }
                if (lastUserIndex !== -1) {
                    newMessages[lastUserIndex] = this._cloneMessageWithContent(newMessages[lastUserIndex], embedFn(newMessages[lastUserIndex].content));
                    recordFired(rule, triggeredTools);
                }
            } else if (rule.target === 'first_user') {
                const firstUserIndex = newMessages.findIndex(m => m?.role === 'user');
                if (firstUserIndex !== -1) {
                    newMessages[firstUserIndex] = this._cloneMessageWithContent(newMessages[firstUserIndex], embedFn(newMessages[firstUserIndex].content));
                    recordFired(rule, triggeredTools);
                }
            }
        }

        // 2. 相对注入
        for (const { rule, triggeredTools } of relativeEntries) {
            const contentToInject = resolveExtendedVariables(rule.content, triggeredTools);
            const msgObj = ensureMessageObject(contentToInject);

            if (rule.target === 'system') {
                const systemIndex = newMessages.findIndex(m => m?.role === 'system');
                if (systemIndex !== -1) {
                    newMessages.splice(rule.position === 'before' ? systemIndex : systemIndex + 1, 0, msgObj);
                    recordFired(rule, triggeredTools);
                }
            } else if (rule.target === 'last_user') {
                let lastUserIndex = -1;
                for (let i = newMessages.length - 1; i >= 0; i--) {
                    if (newMessages[i]?.role === 'user') {
                        lastUserIndex = i;
                        break;
                    }
                }
                if (lastUserIndex !== -1) {
                    newMessages.splice(rule.position === 'after' ? lastUserIndex + 1 : lastUserIndex, 0, msgObj);
                    recordFired(rule, triggeredTools);
                }
            } else if (rule.target === 'first_user') {
                const firstUserIndex = newMessages.findIndex(m => m?.role === 'user');
                if (firstUserIndex !== -1) {
                    newMessages.splice(rule.position === 'after' ? firstUserIndex + 1 : firstUserIndex, 0, msgObj);
                    recordFired(rule, triggeredTools);
                }
            } else if (rule.target === 'all_user') {
                const userIndices = [];
                for (let i = 0; i < newMessages.length; i++) {
                    if (newMessages[i]?.role === 'user') userIndices.push(i);
                }
                for (let j = userIndices.length - 1; j >= 0; j--) {
                    const userIndex = userIndices[j];
                    const clonedMsgObj = ensureMessageObject(resolveExtendedVariables(rule.content, triggeredTools));
                    newMessages.splice(rule.position === 'after' ? userIndex + 1 : userIndex, 0, clonedMsgObj);
                }
                if (userIndices.length > 0) recordFired(rule, triggeredTools);
            }
        }

        // 3. 深度注入
        for (const { rule, triggeredTools } of depthEntries) {
            if (rule.depth > 0) {
                const msgObj = ensureMessageObject(resolveExtendedVariables(rule.content, triggeredTools));
                if (rule.depth < newMessages.length) {
                    const injectionIndex = newMessages.length - rule.depth;
                    newMessages.splice(injectionIndex, 0, msgObj);
                    recordFired(rule, triggeredTools);
                } else {
                    const systemIndex = newMessages.findIndex(m => m?.role === 'system');
                    if (systemIndex !== -1) {
                        newMessages.splice(systemIndex + 1, 0, msgObj);
                        recordFired(rule, triggeredTools);
                    }
                }
            }
        }

        // 4. 保缓存尾部注入（优先内联追加到末条 user/tool 消息末尾，避免破坏 Native FC tool_calls->tool 角色序列或改变消息数）
        for (const { rule, triggeredTools } of tailEntries) {
            const resolvedContent = resolveExtendedVariables(rule.content, triggeredTools);
            const textToAppend = typeof resolvedContent === 'object' ? resolvedContent?.content : resolvedContent;
            const lastIdx = newMessages.length - 1;
            const lastMsg = lastIdx >= 0 ? newMessages[lastIdx] : null;
            const canAppendInline = rule.tailMode !== 'push'
                && typeof textToAppend === 'string'
                && textToAppend.trim().length > 0
                && lastMsg
                && (lastMsg.role === 'user' || lastMsg.role === 'tool')
                && lastMsg.content !== undefined
                && lastMsg.content !== null;

            if (canAppendInline) {
                const updatedContent = this._updateLastTextInContent(lastMsg.content, (originalText) => {
                    const base = String(originalText || '').trimEnd();
                    return base ? `${base}\n\n${textToAppend.trim()}` : textToAppend.trim();
                });
                newMessages[lastIdx] = this._cloneMessageWithContent(lastMsg, updatedContent);
            } else {
                const msgObj = ensureMessageObject(resolvedContent, 'user');
                newMessages.push(msgObj);
            }
            recordFired(rule, triggeredTools);
        }

        return newMessages;
    }

    // 作为 messagePreprocessor 的核心方法（同时支持 turn_start 首拍入口与 tool_loop 工具内循环步前）
    async processMessages(messages, config = {}) {
        if (!Array.isArray(messages) || messages.length === 0) return messages;

        const tavernContext = config?.tavernContext && typeof config.tavernContext === 'object'
            ? config.tavernContext
            : {};
        const phase = String(tavernContext.phase || 'turn_start').trim().toLowerCase();
        const interaction = config?.tavernInteraction && typeof config.tavernInteraction === 'object'
            ? config.tavernInteraction
            : null;
        const now = Date.now();

        let workingMessages = messages;
        let explicit = null;
        let autoBlacklist = [];

        if (phase === 'turn_start') {
            const extracted = this._extractAndStripTriggers(messages);
            workingMessages = extracted.messages;
            explicit = extracted.explicit;
            autoBlacklist = extracted.autoBlacklist;
        } else if (interaction?._tavernMeta) {
            explicit = interaction._tavernMeta.activeExplicit || null;
            autoBlacklist = interaction._tavernMeta.autoBlacklist || [];
        }

        const detectedNow = ruleEngine.detectAgentName(workingMessages, tavernContext);
        const agentName = detectedNow || interaction?._tavernMeta?.agentName || '';
        const model = String(tavernContext.model || interaction?._tavernMeta?.model || '').trim();
        const source = String(tavernContext.source || interaction?._tavernMeta?.source || 'chat').trim().toLowerCase() || 'chat';
        const sessionKey = interaction?._tavernMeta?.sessionKey
            ?? this._getSessionKey(workingMessages, explicit?.explicitSessionId);
        const isFlowlock = phase === 'turn_start'
            ? ruleEngine.isFlowlockRequest(workingMessages, tavernContext)
            : Boolean(tavernContext.isFlowlock === true || interaction?._tavernMeta?.isFlowlock);

        if (interaction) {
            if (phase === 'turn_start' || !interaction._tavernMeta) {
                const explicitPhases = new Set();
                if (explicit?.presetName) {
                    const explicitPresetObj = this.presets.get(explicit.presetName);
                    if (explicitPresetObj && Array.isArray(explicitPresetObj.rules)) {
                        for (const r of explicitPresetObj.rules) {
                            if (!r?.enabled) continue;
                            for (const p of ruleEngine.getRulePhases(r)) explicitPhases.add(p);
                        }
                    }
                }
                interaction._tavernMeta = {
                    activeExplicit: explicit,
                    explicitPhases,
                    autoBlacklist,
                    sessionKey,
                    isFlowlock,
                    agentName,
                    model,
                    source,
                };
            } else {
                if (agentName) interaction._tavernMeta.agentName = agentName;
                if (model) interaction._tavernMeta.model = model;
                if (tavernContext.isFlowlock === true) interaction._tavernMeta.isFlowlock = true;
            }
        }

        // 汇总本步待评估的预设列表：显式预设优先，随后按 priority 升序追加匹配条件的 autoTrigger 预设
        const presetsToEvaluate = [];
        const seenNames = new Set();

        if (explicit?.presetName) {
            const explicitPreset = this.presets.get(explicit.presetName);
            if (!explicitPreset || !Array.isArray(explicitPreset.rules)) {
                if (phase === 'turn_start') {
                    console.warn(`[VCPTavern] 预设 "${explicit.presetName}" 未找到或其 'rules' 格式无效。`);
                }
            } else {
                if (this.debugMode && phase === 'turn_start') {
                    console.log(`[VCPTavern] 检测到触发器，使用预设: ${explicit.presetName}`);
                }
                seenNames.add(explicit.presetName);
                presetsToEvaluate.push({
                    presetName: explicit.presetName,
                    preset: explicitPreset,
                    blacklistRules: explicit.blacklistRules || [],
                });
            }
        }

        const autoCandidates = [];
        for (const [name, preset] of this.presets.entries()) {
            if (!preset || preset.autoTrigger !== true || !Array.isArray(preset.rules)) continue;
            if (seenNames.has(name)) continue;
            if (!ruleEngine.matchPresetFilter(preset, { agentName, model, source })) continue;
            autoCandidates.push({ name, preset, priority: Number(preset.priority) || 100 });
        }
        autoCandidates.sort((a, b) => (a.priority - b.priority) || a.name.localeCompare(b.name));

        for (const candidate of autoCandidates) {
            seenNames.add(candidate.name);
            presetsToEvaluate.push({
                presetName: candidate.name,
                preset: candidate.preset,
                blacklistRules: autoBlacklist,
            });
        }

        if (presetsToEvaluate.length === 0) {
            return workingMessages;
        }

        const sessionState = this.sessionStates.get(sessionKey) || {
            turnCount: 0,
            flowlockRounds: 0,
            toolStats: {},
            ruleStats: {},
        };

        const turnObservedTools = Array.isArray(interaction?.observedTools) ? interaction.observedTools : [];
        const turnFiredCounts = interaction
            ? (interaction.turnFiredCounts = interaction.turnFiredCounts || {})
            : {};
        const firedRuleKeys = interaction
            ? (interaction.firedRuleKeys = interaction.firedRuleKeys || new Set())
            : new Set();

        const trackedTools = this._collectTrackedTools(presetsToEvaluate);
        if (interaction && !interaction._sessionStateCommitRegistered && presetsToEvaluate.some(item => this._presetNeedsSessionState(item.preset))) {
            interaction._sessionStateCommitRegistered = true;
            this._registerInteractionCommit(config, async () => {
                await this._commitSessionState(sessionKey, {
                    isFlowlock: Boolean(interaction._tavernMeta?.isFlowlock),
                    observedTools: Array.isArray(interaction.observedTools) ? interaction.observedTools : [],
                    firedRuleKeys: Array.from(interaction.firedRuleKeys || []),
                    trackedTools: Array.from(trackedTools),
                    now: Date.now(),
                });
            });
        }

        let newMessages = workingMessages === messages ? [...messages] : workingMessages;
        for (const item of presetsToEvaluate) {
            newMessages = this._applyPresetRules(newMessages, {
                presetName: item.presetName,
                preset: item.preset,
                blacklistRules: item.blacklistRules,
                phase,
                tavernContext: { ...tavernContext, source },
                config,
                sessionKey,
                sessionState,
                isFlowlock,
                agentName,
                model,
                turnObservedTools,
                turnFiredCounts,
                firedRuleKeys,
                now,
            });
        }

        if (this.debugMode) {
            console.log(`[VCPTavern] [${phase}] 原始消息数量: ${messages.length}, 注入后消息数量: ${newMessages.length}`);
        }

        return newMessages;
    }

    // 作为 service 插件的核心方法
    registerRoutes(app, adminApiRouter, config, projectBasePath) {
        const router = express.Router();
        router.use(express.json({ limit: '10mb' }));

        // 获取所有预设名称
        router.get('/presets', (req, res) => {
            res.json(Array.from(this.presets.keys()));
        });

        // 获取特定预设的详细内容
        router.get('/presets/:name', (req, res) => {
            const preset = this.presets.get(req.params.name);
            if (preset) {
                res.json(preset);
            } else {
                res.status(404).json({ error: 'Preset not found' });
            }
        });

        // 保存/更新预设（兼容旧版前端：未显式传入扩展字段时保留既有 autoTrigger / match / when / cooldown）
        router.post('/presets/:name', async (req, res) => {
            const presetName = req.params.name.replace(/[^a-zA-Z0-9_-]/g, ''); // Sanitize
            if (!presetName) {
                return res.status(400).json({ error: 'Invalid preset name.' });
            }
            const existingPreset = this.presets.get(presetName);
            const presetData = this._mergePreservedPresetExtensions(req.body, existingPreset);
            try {
                const filePath = await safeFilePath(PRESETS_DIR, `${presetName}.json`, { singleSegment: true });
                this._lastSelfWriteAt = Date.now();
                await this._writeFileAtomic(filePath, JSON.stringify(presetData, null, 2));
                this.presets.set(presetName, presetData);
                this._rebuildActivePhases();
                if (this.debugMode) console.log(`[VCPTavern] 预设已保存: ${presetName}`);
                res.status(200).json({ message: 'Preset saved', name: presetName });
            } catch (error) {
                console.error(`[VCPTavern] 保存预设失败 ${presetName}:`, error);
                res.status(500).json({ error: 'Failed to save preset' });
            }
        });

        // 只读状态诊断：查看当前已启用的 autoTrigger 预设、活跃管线相位与会话计数状态
        router.get('/state', (req, res) => {
            const autoTriggerPresets = [];
            for (const [name, preset] of this.presets.entries()) {
                if (preset?.autoTrigger === true) {
                    autoTriggerPresets.push({
                        name,
                        priority: Number(preset.priority) || 100,
                        description: preset.description || '',
                        enabledRules: Array.isArray(preset.rules) ? preset.rules.filter(r => r?.enabled).map(r => r.name || r.id) : [],
                    });
                }
            }
            res.json({
                activePhases: Array.from(this.activePhases),
                autoTriggerPresets,
                sessionCount: this.sessionStates.size,
                sessions: Object.fromEntries(this.sessionStates),
            });
        });

        // 删除预设
        router.delete('/presets/:name', async (req, res) => {
            const presetName = req.params.name;
            try {
                const filePath = await safeFilePath(PRESETS_DIR, `${presetName}.json`, { singleSegment: true });
                this._lastSelfWriteAt = Date.now();
                await fs.unlink(filePath);
                this.presets.delete(presetName);
                this._rebuildActivePhases();
                if (this.debugMode) console.log(`[VCPTavern] 预设已删除: ${presetName}`);
                res.status(200).json({ message: 'Preset deleted' });
            } catch (error) {
                if (error.code === 'ENOENT') {
                    return res.status(404).json({ error: 'Preset not found' });
                }
                console.error(`[VCPTavern] 删除预设失败 ${presetName}:`, error);
                res.status(error.code === 'UNSAFE_PATH' ? 400 : 500).json({ error: 'Failed to delete preset' });
            }
        });

        // 将路由挂载到传入的 adminApiRouter 上
        adminApiRouter.use('/vcptavern', router);

        if (this.debugMode) console.log('[VCPTavern] API 路由已通过 adminApiRouter 注册到 /vcptavern');
    }

    async shutdown() {
        this._stopPresetsWatcher();
        await this.accessLogSaveQueue;
        await this.sessionStateSaveQueue;
        console.log('[VCPTavern] 插件已卸载。');
    }
}

const vcPTavernInstance = new VCPTavern();

// 使得插件能被 Plugin.js 正确加载和初始化
module.exports = {
    VCPTavern,
    shouldRunPhase: (phase, requestPreprocessorConfig) => vcPTavernInstance.shouldRunPhase(phase, requestPreprocessorConfig),
    initialize: (config, dependencies) => vcPTavernInstance.initialize(config, dependencies),
    processMessages: (messages, config) => vcPTavernInstance.processMessages(messages, config),
    registerRoutes: (app, adminApiRouter, config, projectBasePath) => vcPTavernInstance.registerRoutes(app, adminApiRouter, config, projectBasePath),
    shutdown: () => vcPTavernInstance.shutdown(),
};
