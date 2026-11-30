'use strict';

const DEFAULT_TODO_TOOLS = ['projectforge'];
const DEFAULT_TODO_COMMANDS = ['updatetodos', 'submitreport', 'taskaction'];
const DEFAULT_TODO_TASK_ACTIONS = ['complete', 'advance', 'start', 'handoff'];
const DEFAULT_DIARY_TOOLS = ['dailynote'];
const FLOWLOCK_REQUEST_ID_RE = /^flowlock_/i;
const DEFAULT_FLOWLOCK_PROMPT_RE = /\[\[Flowlock::Stop\]\]|^\s*\[系统提示[:：]\][^\n]*(?:心流锁|心流心跳)/i;
const ONERING_AGENT_MARKER_RE = /\[OneRing系统已启动[，,]?\s*当前Agent([^\]]+)\]/i;
const MAX_TOOL_OUTPUT_INSPECT_LEN = 8000;

function extractTextFromContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .filter(part => part && part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text)
            .join('\n');
    }
    return '';
}

function normalizeLowerList(value, fallback = []) {
    if (value === undefined || value === null) return fallback;
    const raw = Array.isArray(value) ? value : [value];
    return raw
        .map(item => String(item || '').trim().toLowerCase())
        .filter(Boolean);
}

function getLastMessageByRole(messages, role) {
    if (!Array.isArray(messages)) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i] && messages[i].role === role) return messages[i];
    }
    return null;
}

function detectAgentName(messages, tavernContext = null) {
    if (tavernContext && typeof tavernContext.agentName === 'string' && tavernContext.agentName.trim()) {
        return tavernContext.agentName.trim();
    }
    if (!Array.isArray(messages)) return '';
    if (messages.__oneRingMeta && typeof messages.__oneRingMeta.agentName === 'string' && messages.__oneRingMeta.agentName.trim()) {
        return messages.__oneRingMeta.agentName.trim();
    }
    const assistantMsg = messages.find(m => m && m.role === 'assistant' && m.name);
    if (assistantMsg && assistantMsg.name) {
        return String(assistantMsg.name).trim();
    }
    const systemMsg = messages.find(m => m && m.role === 'system');
    if (systemMsg && systemMsg.content) {
        const text = extractTextFromContent(systemMsg.content);
        const oneRingMatch = text.match(ONERING_AGENT_MARKER_RE);
        if (oneRingMatch && oneRingMatch[1]) {
            return oneRingMatch[1].trim();
        }
        const match = text.match(/(?:Name|Char|Character|姓名|角色)\s*[:：]\s*([^\n\r]+)/i)
            || text.match(/\{\{agent:([^}]+)\}\}/i);
        if (match && match[1]) {
            return match[1].trim();
        }
    }
    return '';
}

function matchesPatternList(value, patterns) {
    const normalizedValue = String(value || '').trim().toLowerCase();
    if (!normalizedValue) return false;
    return patterns.some(pattern => {
        if (!pattern) return false;
        if (pattern === '*') return true;
        return normalizedValue === pattern || normalizedValue.includes(pattern);
    });
}

function matchPresetFilter(preset, { agentName = '', model = '', source = '' } = {}) {
    const match = preset && typeof preset.match === 'object' ? preset.match : null;
    if (!match) return true;

    const agents = normalizeLowerList(match.agents);
    const excludeAgents = normalizeLowerList(match.excludeAgents);
    const models = normalizeLowerList(match.models);
    const excludeModels = normalizeLowerList(match.excludeModels);
    const sources = normalizeLowerList(match.sources);
    const excludeSources = normalizeLowerList(match.excludeSources);

    if (agents.length > 0 && !matchesPatternList(agentName, agents)) {
        return false;
    }
    if (excludeAgents.length > 0 && matchesPatternList(agentName, excludeAgents)) {
        return false;
    }
    if (models.length > 0 && !matchesPatternList(model, models)) {
        return false;
    }
    if (excludeModels.length > 0 && matchesPatternList(model, excludeModels)) {
        return false;
    }
    if (sources.length > 0 && !matchesPatternList(source || 'chat', sources)) {
        return false;
    }
    if (excludeSources.length > 0 && matchesPatternList(source || 'chat', excludeSources)) {
        return false;
    }
    return true;
}

function isNonEmptyValue(val) {
    if (val === undefined || val === null) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    if (Array.isArray(val)) return val.length > 0;
    if (typeof val === 'object') return Object.keys(val).length > 0;
    return true;
}

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getByPath(obj, pathStr) {
    if (!obj || typeof obj !== 'object' || !pathStr || typeof pathStr !== 'string') {
        return undefined;
    }
    if (FORBIDDEN_PATH_KEYS.has(pathStr)) {
        return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(obj, pathStr)) {
        return obj[pathStr];
    }
    const parts = pathStr.split('.').map(p => p.trim()).filter(Boolean);
    let cur = obj;
    for (const part of parts) {
        if (FORBIDDEN_PATH_KEYS.has(part)) return undefined;
        if (cur === undefined || cur === null || typeof cur !== 'object') return undefined;
        if (Object.prototype.hasOwnProperty.call(cur, part)) {
            cur = cur[part];
        } else {
            const lowerPart = part.toLowerCase();
            const matchedKey = Object.keys(cur).find(k => !FORBIDDEN_PATH_KEYS.has(k) && k.toLowerCase() === lowerPart);
            cur = matchedKey !== undefined ? cur[matchedKey] : undefined;
        }
    }
    return cur;
}

function matchPrimitiveEqual(actual, expected) {
    if (actual === expected) return true;
    if (actual === undefined || actual === null || expected === undefined || expected === null) return false;
    if (typeof actual === 'number' && typeof expected === 'number') return actual === expected;
    if (typeof actual === 'boolean' && typeof expected === 'boolean') return actual === expected;
    return String(actual).trim().toLowerCase() === String(expected).trim().toLowerCase();
}

const DECLARATIVE_OPERATOR_KEYS = new Set([
    'exists', 'notEmpty', 'eq', 'ne', 'in', 'notIn',
    'gt', 'gte', 'lt', 'lte', 'mod', 'regex', 'flags', 'includes',
]);

function isOperatorObject(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
    const keys = Object.keys(spec);
    return keys.length > 0 && keys.every(k => DECLARATIVE_OPERATOR_KEYS.has(k));
}

function matchDeclarativeValue(actual, spec) {
    if (Array.isArray(spec)) {
        return spec.some(item => matchDeclarativeValue(actual, item));
    }
    if (isOperatorObject(spec)) {
        if (spec.exists !== undefined) {
            const exists = actual !== undefined && actual !== null;
            if (exists !== Boolean(spec.exists)) return false;
        }
        if (spec.notEmpty !== undefined) {
            if (isNonEmptyValue(actual) !== Boolean(spec.notEmpty)) return false;
        }
        if (spec.eq !== undefined && !matchPrimitiveEqual(actual, spec.eq)) {
            return false;
        }
        if (spec.ne !== undefined && matchPrimitiveEqual(actual, spec.ne)) {
            return false;
        }
        if (Array.isArray(spec.in) && !spec.in.some(item => matchPrimitiveEqual(actual, item))) {
            return false;
        }
        if (Array.isArray(spec.notIn) && spec.notIn.some(item => matchPrimitiveEqual(actual, item))) {
            return false;
        }
        if (spec.gt !== undefined) {
            const num = Number(actual);
            if (!Number.isFinite(num) || !(num > Number(spec.gt))) return false;
        }
        if (spec.gte !== undefined) {
            const num = Number(actual);
            if (!Number.isFinite(num) || !(num >= Number(spec.gte))) return false;
        }
        if (spec.lt !== undefined) {
            const num = Number(actual);
            if (!Number.isFinite(num) || !(num < Number(spec.lt))) return false;
        }
        if (spec.lte !== undefined) {
            const num = Number(actual);
            if (!Number.isFinite(num) || !(num <= Number(spec.lte))) return false;
        }
        if (spec.mod !== undefined) {
            const num = Number(actual);
            const divisor = Array.isArray(spec.mod) ? Number(spec.mod[0]) : Number(spec.mod);
            const remainder = Array.isArray(spec.mod) ? Number(spec.mod[1] || 0) : 0;
            if (!Number.isFinite(num) || !Number.isFinite(divisor) || divisor <= 0) return false;
            if ((num % divisor) !== remainder) return false;
        }
        if (spec.includes !== undefined) {
            if (Array.isArray(actual)) {
                if (!actual.some(item => matchPrimitiveEqual(item, spec.includes))) return false;
            } else {
                const hay = String(actual ?? '').toLowerCase();
                const needle = String(spec.includes ?? '').toLowerCase();
                if (!hay.includes(needle)) return false;
            }
        }
        if (spec.regex !== undefined) {
            const re = compileRegex(String(spec.regex), spec.flags || 'i');
            if (!re || !re.test(String(actual ?? ''))) return false;
        }
        return true;
    }
    if (Array.isArray(actual)) {
        return actual.some(item => matchPrimitiveEqual(item, spec));
    }
    return matchPrimitiveEqual(actual, spec);
}

function compileRegex(pattern, flags = 'i') {
    if (!pattern || typeof pattern !== 'string') return null;
    try {
        return new RegExp(pattern, typeof flags === 'string' ? flags : 'i');
    } catch {
        return null;
    }
}

function isFlowlockRequest(messages, tavernContext = {}, promptPattern = null) {
    if (tavernContext?.isFlowlock === true) {
        return true;
    }
    const reqId = String(tavernContext?.requestId || '').trim();
    if (reqId && FLOWLOCK_REQUEST_ID_RE.test(reqId)) {
        return true;
    }
    const lastUser = getLastMessageByRole(messages, 'user');
    if (!lastUser) return false;
    const text = extractTextFromContent(lastUser.content).trim();
    if (!text) return false;
    const re = promptPattern ? compileRegex(promptPattern, 'i') : DEFAULT_FLOWLOCK_PROMPT_RE;
    return re ? re.test(text) : false;
}

function getEventCommand(event) {
    const args = event && typeof event.args === 'object' && event.args !== null ? event.args : {};
    const raw = args.command ?? args.action ?? '';
    return String(raw).trim();
}

function describeToolEvent(event) {
    const name = String(event?.name || 'UnknownTool').trim();
    const cmd = getEventCommand(event);
    const args = event?.args && typeof event.args === 'object' ? event.args : {};
    if (cmd.toLowerCase() === 'updatetodos') {
        const tags = [];
        if (args.done !== undefined && String(args.done).trim() !== '') tags.push(`done=${args.done}`);
        if (args.doing !== undefined && String(args.doing).trim() !== '') tags.push(`doing=${args.doing}`);
        if (args.blocked !== undefined && String(args.blocked).trim() !== '') tags.push(`blocked=${args.blocked}`);
        return tags.length > 0 ? `${name}:${cmd}(${tags.join(',')})` : `${name}:${cmd}`;
    }
    if (cmd.toLowerCase() === 'taskaction' && args.taskAction) {
        return `${name}:${cmd}(${args.taskAction})`;
    }
    return cmd ? `${name}:${cmd}` : name;
}

function isTodoRelayEvent(event, cond = {}) {
    if (!event || !event.name) return false;
    const onlySuccess = cond.onlySuccess !== false;
    if (onlySuccess && event.success === false) return false;

    const tools = normalizeLowerList(cond.tools, DEFAULT_TODO_TOOLS);
    const toolName = String(event.name).trim().toLowerCase();
    if (tools.length > 0 && !tools.includes(toolName)) return false;

    const commands = normalizeLowerList(cond.commands, DEFAULT_TODO_COMMANDS);
    const cmd = getEventCommand(event).toLowerCase();
    if (commands.length > 0 && !commands.includes(cmd)) return false;

    if (cmd === 'submitreport') return true;

    const args = event.args && typeof event.args === 'object' ? event.args : {};
    if (cmd === 'taskaction') {
        const allowedActions = normalizeLowerList(cond.taskActions, DEFAULT_TODO_TASK_ACTIONS);
        const taskAction = String(args.taskAction || '').trim().toLowerCase();
        return allowedActions.length === 0 || allowedActions.includes(taskAction);
    }

    if (cmd === 'updatetodos') {
        if (cond.requireStatusChange === false) return true;
        const hasValue = (val) => val !== undefined && val !== null && String(val).trim() !== '';
        return hasValue(args.done) || hasValue(args.doing) || hasValue(args.blocked);
    }

    return true;
}

function hasToolUsage(events, tools, { commands = null, onlySuccess = true } = {}) {
    if (!Array.isArray(events) || events.length === 0) return false;
    const toolSet = new Set(normalizeLowerList(tools));
    if (toolSet.size === 0) return false;
    const cmdList = commands ? normalizeLowerList(commands) : [];

    return events.some(event => {
        if (!event || !event.name) return false;
        if (onlySuccess && event.success === false) return false;
        const name = String(event.name).trim().toLowerCase();
        if (!toolSet.has(name)) return false;
        if (cmdList.length > 0) {
            const cmd = getEventCommand(event).toLowerCase();
            if (!cmdList.includes(cmd)) return false;
        }
        return true;
    });
}

function getToolEventOutputText(event, maxLen = MAX_TOOL_OUTPUT_INSPECT_LEN) {
    if (!event) return '';
    const parts = [];
    if (event.error) parts.push(String(event.error));
    if (typeof event.resultText === 'string' && event.resultText) parts.push(event.resultText);
    if (!event.resultText && event.raw !== undefined && event.raw !== null) {
        if (typeof event.raw === 'string') {
            parts.push(event.raw.slice(0, maxLen));
        } else {
            try {
                parts.push(JSON.stringify(event.raw).slice(0, maxLen));
            } catch {
                parts.push(String(event.raw).slice(0, maxLen));
            }
        }
    }
    const joined = parts.filter(Boolean).join('\n');
    return joined.length > maxLen ? joined.slice(0, maxLen) : joined;
}

function matchesDeclarativeToolEvent(event, cond = {}) {
    if (!event || !event.name) return false;
    if (cond.onlySuccess === true && event.success === false) return false;
    if (cond.onlyError === true && event.success !== false) return false;
    if (cond.archery !== undefined && Boolean(event.archery) !== Boolean(cond.archery)) return false;

    const tools = normalizeLowerList(cond.tools);
    const name = String(event.name).trim().toLowerCase();
    if (tools.length > 0 && !tools.includes(name)) return false;

    const commands = normalizeLowerList(cond.commands);
    if (commands.length > 0 && !commands.includes(getEventCommand(event).toLowerCase())) return false;

    const args = event.args && typeof event.args === 'object' ? event.args : {};

    if (Array.isArray(cond.argsAnyPresent) && cond.argsAnyPresent.length > 0) {
        const hitAny = cond.argsAnyPresent.some(key => isNonEmptyValue(getByPath(args, String(key))));
        if (!hitAny) return false;
    }

    if (Array.isArray(cond.argsAllPresent) && cond.argsAllPresent.length > 0) {
        const hitAll = cond.argsAllPresent.every(key => isNonEmptyValue(getByPath(args, String(key))));
        if (!hitAll) return false;
    }

    if (cond.argsMatch && typeof cond.argsMatch === 'object' && !Array.isArray(cond.argsMatch)) {
        for (const [keyPath, expectedSpec] of Object.entries(cond.argsMatch)) {
            const actualVal = getByPath(args, keyPath);
            if (!matchDeclarativeValue(actualVal, expectedSpec)) return false;
        }
    }

    const patternStr = cond.resultPattern || cond.errorPattern;
    if (patternStr) {
        const re = compileRegex(patternStr, cond.flags || 'i');
        if (!re || !re.test(getToolEventOutputText(event))) return false;
    }

    return true;
}

function collectDefaultPhasesFromWhen(when, targetSet) {
    if (!when) {
        targetSet.add('turn_start');
        return;
    }
    if (Array.isArray(when)) {
        if (when.length === 0) targetSet.add('turn_start');
        else when.forEach(item => collectDefaultPhasesFromWhen(item, targetSet));
        return;
    }
    if (typeof when === 'string') {
        collectDefaultPhasesFromWhen({ type: when }, targetSet);
        return;
    }
    if (typeof when !== 'object') {
        targetSet.add('turn_start');
        return;
    }
    if (Array.isArray(when.all)) {
        when.all.forEach(item => collectDefaultPhasesFromWhen(item, targetSet));
        return;
    }
    if (Array.isArray(when.any)) {
        when.any.forEach(item => collectDefaultPhasesFromWhen(item, targetSet));
        return;
    }
    if (when.not) {
        collectDefaultPhasesFromWhen(when.not, targetSet);
        return;
    }

    if (typeof when.phase === 'string' && when.phase.trim()) {
        targetSet.add(when.phase.trim().toLowerCase());
        return;
    }

    const type = String(when.type || 'always').trim().toLowerCase();
    if (type === 'todo_relay' || type === 'tool_call' || type === 'tool_error' || type === 'loop_depth') {
        targetSet.add('tool_loop');
    } else if (type === 'regex' && String(when.target || '').trim().toLowerCase() === 'tool_result') {
        targetSet.add('tool_loop');
    } else if (type === 'context_pressure') {
        targetSet.add('before_upstream');
        targetSet.add('tool_loop');
    } else if (type === 'fact' && typeof when.path === 'string') {
        const p = when.path.trim().toLowerCase();
        if (p.startsWith('loop.') || p.startsWith('tool')) {
            targetSet.add('tool_loop');
        } else if (p.startsWith('budget.')) {
            targetSet.add('before_upstream');
            targetSet.add('tool_loop');
        } else {
            targetSet.add('turn_start');
        }
    } else {
        targetSet.add('turn_start');
    }
}

function getRulePhases(rule) {
    if (Array.isArray(rule?.phases) && rule.phases.length > 0) {
        return new Set(rule.phases.map(p => String(p || '').trim().toLowerCase()).filter(Boolean));
    }
    if (typeof rule?.phase === 'string' && rule.phase.trim()) {
        return new Set([rule.phase.trim().toLowerCase()]);
    }
    const phases = new Set();
    collectDefaultPhasesFromWhen(rule?.when, phases);
    return phases;
}

function evaluateCondition(cond, ctx) {
    if (!cond) return { matched: true, triggeredTools: [] };
    if (Array.isArray(cond)) {
        const triggered = [];
        for (const item of cond) {
            const res = evaluateCondition(item, ctx);
            if (!res.matched) return { matched: false, triggeredTools: [] };
            if (res.triggeredTools?.length) triggered.push(...res.triggeredTools);
        }
        return { matched: true, triggeredTools: triggered };
    }
    if (typeof cond === 'string') {
        return evaluateCondition({ type: cond }, ctx);
    }
    if (typeof cond !== 'object') {
        return { matched: true, triggeredTools: [] };
    }

    if (Array.isArray(cond.all)) {
        return evaluateCondition(cond.all, ctx);
    }
    if (Array.isArray(cond.any)) {
        const triggered = [];
        let anyMatched = false;
        for (const item of cond.any) {
            const res = evaluateCondition(item, ctx);
            if (res.matched) {
                anyMatched = true;
                if (res.triggeredTools?.length) triggered.push(...res.triggeredTools);
            }
        }
        return { matched: anyMatched, triggeredTools: triggered };
    }
    if (cond.not) {
        const res = evaluateCondition(cond.not, ctx);
        return { matched: !res.matched, triggeredTools: [] };
    }

    const type = String(cond.type || 'always').trim().toLowerCase();
    switch (type) {
        case 'always':
            return { matched: true, triggeredTools: [] };

        case 'todo_relay': {
            if (ctx.phase !== 'tool_loop') return { matched: false, triggeredTools: [] };
            const hits = (ctx.toolEvents || []).filter(event => isTodoRelayEvent(event, cond));
            if (hits.length === 0) return { matched: false, triggeredTools: [] };
            return { matched: true, triggeredTools: hits.map(describeToolEvent) };
        }

        case 'tool_call': {
            if (ctx.phase !== 'tool_loop') return { matched: false, triggeredTools: [] };
            const hits = (ctx.toolEvents || []).filter(event => matchesDeclarativeToolEvent(event, cond));
            return { matched: hits.length > 0, triggeredTools: hits.map(describeToolEvent) };
        }

        case 'tool_error': {
            if (ctx.phase !== 'tool_loop') return { matched: false, triggeredTools: [] };
            const hits = (ctx.toolEvents || []).filter(event => matchesDeclarativeToolEvent(event, { ...cond, onlyError: true }));
            return { matched: hits.length > 0, triggeredTools: hits.map(describeToolEvent) };
        }

        case 'idle_gap': {
            const idleMs = typeof ctx.idleMs === 'number' && Number.isFinite(ctx.idleMs)
                ? ctx.idleMs
                : (typeof ctx.facts?.session?.idleMs === 'number' ? ctx.facts.session.idleMs : null);
            if (idleMs === null) {
                return { matched: cond.triggerOnFirst === true, triggeredTools: [] };
            }
            const minMs = cond.minMs !== undefined
                ? Number(cond.minMs)
                : (Number(cond.minMinutes) || 0) * 60 * 1000;
            const maxMs = cond.maxMs !== undefined
                ? Number(cond.maxMs)
                : (cond.maxMinutes !== undefined ? Number(cond.maxMinutes) * 60 * 1000 : Infinity);
            const matched = idleMs >= minMs && idleMs <= maxMs;
            return { matched, triggeredTools: [] };
        }

        case 'loop_depth': {
            if (ctx.phase !== 'tool_loop') return { matched: false, triggeredTools: [] };
            const step = Number(ctx.facts?.loop?.step ?? ((Number(ctx.tavernContext?.recursionDepth) || 0) + 1));
            const maxSteps = Number(ctx.facts?.loop?.maxSteps ?? ctx.tavernContext?.maxRecursion ?? 0);
            const remaining = maxSteps > 0 ? Math.max(0, maxSteps - step) : null;

            let matched = false;
            let hasConstraint = false;

            if (cond.minDepth !== undefined) {
                hasConstraint = true;
                if (step < Number(cond.minDepth)) return { matched: false, triggeredTools: [] };
                matched = true;
            }
            if (cond.maxDepth !== undefined) {
                hasConstraint = true;
                if (step > Number(cond.maxDepth)) return { matched: false, triggeredTools: [] };
                matched = true;
            }
            if (cond.remainingSteps !== undefined) {
                hasConstraint = true;
                if (remaining === null || remaining > Number(cond.remainingSteps)) {
                    return { matched: false, triggeredTools: [] };
                }
                matched = true;
            }
            if (cond.everyNSteps !== undefined) {
                hasConstraint = true;
                const everyN = Math.max(1, Math.floor(Number(cond.everyNSteps) || 1));
                if ((step % everyN) !== 0) return { matched: false, triggeredTools: [] };
                matched = true;
            }

            return { matched: hasConstraint ? matched : step >= 1, triggeredTools: [] };
        }

        case 'context_pressure': {
            const budget = ctx.facts?.budget || ctx.tavernContext?.budget || {};
            const estimated = Number(budget.estimated) || 0;
            const limit = Number(budget.limit) || 0;
            const ratio = limit > 0 ? (estimated / limit) : (Number(budget.ratio) || 0);
            const slimmedCount = Number(budget.slimmedCount) || 0;
            const pruned = Boolean(budget.pruned);

            const checks = [];
            if (cond.minRatio !== undefined) {
                checks.push(limit > 0 && ratio >= Number(cond.minRatio));
            }
            if (cond.minTokens !== undefined) {
                checks.push(estimated >= Number(cond.minTokens));
            }
            if (cond.onSlimmed === true) {
                checks.push(slimmedCount > 0);
            }
            if (cond.onPruned === true) {
                checks.push(pruned);
            }
            const matched = checks.length > 0 && checks.some(Boolean);
            return { matched, triggeredTools: [] };
        }

        case 'fact': {
            if (!cond.path || typeof cond.path !== 'string') {
                return { matched: false, triggeredTools: [] };
            }
            const actual = getByPath(ctx.facts || {}, cond.path);
            if (cond.value !== undefined) {
                return { matched: matchDeclarativeValue(actual, cond.value), triggeredTools: [] };
            }
            const operatorSpec = {};
            for (const key of DECLARATIVE_OPERATOR_KEYS) {
                if (cond[key] !== undefined) operatorSpec[key] = cond[key];
            }
            return { matched: matchDeclarativeValue(actual, operatorSpec), triggeredTools: [] };
        }

        case 'flowlock_relay': {
            const isFlowlock = cond.promptPattern
                ? isFlowlockRequest(ctx.messages, ctx.tavernContext, cond.promptPattern)
                : ctx.isFlowlock;
            if (!isFlowlock) return { matched: false, triggeredTools: [] };

            const nextRound = (ctx.sessionState?.flowlockRounds || 0) + 1;
            const everyN = Math.max(1, Math.floor(Number(cond.everyNRounds) || 1));
            const triggerOnFirst = cond.triggerOnFirst !== false;
            const matched = everyN === 1
                || (triggerOnFirst && nextRound === 1)
                || (nextRound % everyN === 0);
            return { matched, triggeredTools: [] };
        }

        case 'turn_cadence': {
            if (ctx.isFlowlock && cond.includeFlowlock !== true) {
                return { matched: false, triggeredTools: [] };
            }
            const minUserChars = Math.max(0, Math.floor(Number(cond.minUserChars) || 0));
            if (minUserChars > 0) {
                const lastUser = getLastMessageByRole(ctx.messages, 'user');
                const userLen = extractTextFromContent(lastUser?.content).trim().length;
                if (userLen < minUserChars) return { matched: false, triggeredTools: [] };
            }
            const resetTools = normalizeLowerList(cond.resetByTools, DEFAULT_DIARY_TOOLS);
            const minTurns = Math.max(1, Math.floor(Number(cond.minTurns) || 6));
            const toolStats = ctx.sessionState?.toolStats || {};
            const turnCount = ctx.sessionState?.turnCount || 0;
            let minSince = Infinity;
            for (const toolKey of resetTools) {
                const stat = toolStats[toolKey];
                const since = stat && typeof stat.turnsSince === 'number'
                    ? stat.turnsSince
                    : turnCount;
                if (since < minSince) minSince = since;
            }
            if (!Number.isFinite(minSince)) minSince = turnCount;
            return { matched: minSince >= minTurns, triggeredTools: [] };
        }

        case 'regex': {
            const re = compileRegex(cond.pattern, cond.flags || 'i');
            if (!re) return { matched: false, triggeredTools: [] };
            const target = String(cond.target || 'last_user').trim().toLowerCase();
            let text = '';
            if (target === 'system') {
                const msg = ctx.messages.find(m => m && m.role === 'system');
                text = extractTextFromContent(msg?.content);
            } else if (target === 'last_user') {
                text = extractTextFromContent(getLastMessageByRole(ctx.messages, 'user')?.content);
            } else if (target === 'last_assistant') {
                text = extractTextFromContent(getLastMessageByRole(ctx.messages, 'assistant')?.content);
            } else if (target === 'tool_result') {
                text = (ctx.toolEvents || [])
                    .map(e => [e?.name, getToolEventOutputText(e)].filter(Boolean).join('\n'))
                    .join('\n');
            } else if (target === 'any') {
                text = (ctx.messages || []).map(m => extractTextFromContent(m?.content)).join('\n');
            }
            return { matched: re.test(text), triggeredTools: [] };
        }

        default:
            return { matched: false, triggeredTools: [] };
    }
}

function evaluateRule(rule, ctx) {
    if (!rule || !rule.enabled) {
        return { matched: false, reason: 'disabled', triggeredTools: [] };
    }

    const phases = getRulePhases(rule);
    if (!phases.has(ctx.phase)) {
        return { matched: false, reason: 'phase_mismatch', triggeredTools: [] };
    }

    // 1. 本轮已调用过指定工具则静默抑制
    if (Array.isArray(rule.suppressIfToolUsedInTurn) && rule.suppressIfToolUsedInTurn.length > 0) {
        const combined = [...(ctx.turnObservedTools || []), ...(ctx.toolEvents || [])];
        if (hasToolUsage(combined, rule.suppressIfToolUsedInTurn, { onlySuccess: true })) {
            return { matched: false, reason: 'suppressed_in_turn', triggeredTools: [] };
        }
    }

    // 2. 近期刚调用过指定工具则抑制
    if (rule.suppressIfToolUsedRecently && typeof rule.suppressIfToolUsedRecently === 'object') {
        const recent = rule.suppressIfToolUsedRecently;
        const tools = normalizeLowerList(recent.tools, DEFAULT_DIARY_TOOLS);
        const withinTurns = Number(recent.withinTurns) || 0;
        const withinMs = Number(recent.withinMs) || 0;
        const toolStats = ctx.sessionState?.toolStats || {};
        for (const toolKey of tools) {
            const stat = toolStats[toolKey];
            if (!stat) continue;
            if (withinTurns > 0 && typeof stat.turnsSince === 'number' && stat.turnsSince < withinTurns) {
                return { matched: false, reason: 'suppressed_recently_turns', triggeredTools: [] };
            }
            if (withinMs > 0 && stat.lastUsedAt && (ctx.now - stat.lastUsedAt) < withinMs) {
                return { matched: false, reason: 'suppressed_recently_ms', triggeredTools: [] };
            }
        }
    }

    // 3. 规则级冷却
    const ruleKey = `${ctx.presetName}:${rule.id || rule.name || 'unnamed'}`;
    const cooldown = rule.cooldown && typeof rule.cooldown === 'object' ? rule.cooldown : null;
    if (cooldown) {
        const maxPerTurn = Number(cooldown.maxPerTurn) || 0;
        if (maxPerTurn > 0) {
            const firedThisTurn = ctx.turnFiredCounts?.[ruleKey] || 0;
            if (firedThisTurn >= maxPerTurn) {
                return { matched: false, reason: 'cooldown_max_per_turn', triggeredTools: [] };
            }
        }
        const ruleStat = ctx.sessionState?.ruleStats?.[ruleKey];
        if (ruleStat) {
            const minTurns = Number(cooldown.minTurns) || 0;
            if (minTurns > 0) {
                const nextTurn = (ctx.sessionState?.turnCount || 0) + 1;
                if ((nextTurn - (ruleStat.lastFiredTurn || 0)) < minTurns) {
                    return { matched: false, reason: 'cooldown_min_turns', triggeredTools: [] };
                }
            }
            const minIntervalMs = Number(cooldown.minIntervalMs) || 0;
            if (minIntervalMs > 0 && ruleStat.lastFiredAt && (ctx.now - ruleStat.lastFiredAt) < minIntervalMs) {
                return { matched: false, reason: 'cooldown_min_interval', triggeredTools: [] };
            }
        }
    }

    // 4. 求值触发条件
    return evaluateCondition(rule.when, ctx);
}

function getTurnsSinceDiary(sessionState, toolNames = DEFAULT_DIARY_TOOLS) {
    const tools = normalizeLowerList(toolNames, DEFAULT_DIARY_TOOLS);
    const toolStats = sessionState?.toolStats || {};
    const turnCount = sessionState?.turnCount || 0;
    let minSince = Infinity;
    for (const key of tools) {
        const stat = toolStats[key];
        const since = stat && typeof stat.turnsSince === 'number' ? stat.turnsSince : turnCount;
        if (since < minSince) minSince = since;
    }
    return Number.isFinite(minSince) ? minSince : turnCount;
}

module.exports = {
    DEFAULT_DIARY_TOOLS,
    DEFAULT_TODO_TOOLS,
    DEFAULT_TODO_COMMANDS,
    extractTextFromContent,
    detectAgentName,
    matchPresetFilter,
    getByPath,
    matchDeclarativeValue,
    matchesDeclarativeToolEvent,
    isFlowlockRequest,
    isTodoRelayEvent,
    hasToolUsage,
    getRulePhases,
    evaluateCondition,
    evaluateRule,
    describeToolEvent,
    getTurnsSinceDiary,
};
