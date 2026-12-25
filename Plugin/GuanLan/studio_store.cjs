'use strict';

// GL-STUDIO storage & prompt template workshop core.
// Manages studio_config.json, pulse_custom_rules.json, audited risk_config.json tuning,
// Agent discovery, and dual wakeup prompt presets with non-removable safety guardrails.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STUDIO_CONFIG_FILE = 'studio_config.json';
const CUSTOM_RULES_FILE = 'pulse_custom_rules.json';
const RISK_CONFIG_FILE = 'risk_config.json';
const AUDIT_LOG_REL = path.join('logs', 'studio_config_audit.jsonl');

const VALID_SYM6 = /^[0-9]{6}$/;
const VALID_INDEX_CODES = new Set(['sh000001', 'sh000300', 'sz399001', 'sz399006', 'sh000688', 'sh000905']);
const FALLBACK_ETF_NAMES = Object.freeze({
    '510300': '沪深300ETF',
    '510050': '上证50ETF',
    '510500': '中证500ETF',
    '159915': '创业板ETF',
    '588000': '科创50ETF',
    '512880': '证券ETF',
    '512100': '中证1000ETF',
    '513050': '中概互联ETF',
    '518880': '黄金ETF',
    sh000001: '上证指数',
    sh000300: '沪深300',
    sz399001: '深证成指',
    sz399006: '创业板指',
    sh000688: '科创50',
    sh000905: '中证500',
});
const _nameMapCache = new Map();

function loadStockNameMap(root) {
    if (!root) return { ...FALLBACK_ETF_NAMES };
    const indPath = path.join(root, 'market_data', 'industry_map.json');
    const wlPath = path.join(root, 'watchlist.json');
    let sigInd = '0:0';
    let sigWl = '0:0';
    try {
        const st = fs.lstatSync(indPath);
        if (st.isFile()) sigInd = `${Math.trunc(st.mtimeMs)}:${st.size}`;
    } catch { /* ignore */ }
    try {
        const st = fs.lstatSync(wlPath);
        if (st.isFile()) sigWl = `${Math.trunc(st.mtimeMs)}:${st.size}`;
    } catch { /* ignore */ }
    const sig = `${sigInd}|${sigWl}`;
    const prev = _nameMapCache.get(root);
    if (prev && prev.sig === sig) return prev.map;

    const map = { ...FALLBACK_ETF_NAMES };
    if (sigInd !== '0:0') {
        const data = readJsonRegular(indPath, null);
        if (data && typeof data === 'object' && !Array.isArray(data)) {
            for (const [k, v] of Object.entries(data)) {
                const sym = String(k || '').split('.')[0].trim();
                if (!VALID_SYM6.test(sym)) continue;
                const nm = (v && typeof v === 'object') ? v.name : (typeof v === 'string' ? v : '');
                const cleaned = String(nm || '').trim();
                if (cleaned && cleaned !== sym && !VALID_SYM6.test(cleaned)) {
                    map[sym] = cleaned;
                }
            }
        }
    }
    if (sigWl !== '0:0') {
        const wl = readJsonRegular(wlPath, null);
        const rows = Array.isArray(wl?.stocks) ? wl.stocks
            : (Array.isArray(wl?.watchlist) ? wl.watchlist
                : (Array.isArray(wl?.items) ? wl.items : (Array.isArray(wl) ? wl : [])));
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            const sym = String(row.symbol || row.code || '').trim().slice(0, 6);
            const nm = String(row.name || '').trim();
            if (VALID_SYM6.test(sym) && nm && nm !== sym && !VALID_SYM6.test(nm) && !map[sym]) {
                map[sym] = nm;
            }
        }
    }
    _nameMapCache.set(root, { sig, map });
    return map;
}

function resolveStockName(root, symbol, rawName = '') {
    const symRaw = String(symbol || '').trim();
    const sym6 = VALID_SYM6.test(symRaw.slice(0, 6)) ? symRaw.slice(0, 6) : symRaw;
    const nm = String(rawName || '').trim();
    if (nm && nm !== sym6 && nm !== symRaw && !VALID_SYM6.test(nm)) return nm;
    if (!sym6) return '';
    const map = loadStockNameMap(root);
    return map[sym6] || map[symRaw] || '';
}

function formatStockDisplay(root, symbol, rawName = '') {
    const symRaw = String(symbol || '').trim();
    const sym6 = VALID_SYM6.test(symRaw.slice(0, 6)) ? symRaw.slice(0, 6) : symRaw;
    const nm = resolveStockName(root, sym6, rawName);
    if (nm && sym6) return `${nm}(${sym6})`;
    return sym6 || nm || '';
}

const BUILTIN_ROUTINE_META = Object.freeze({
    patrol_v4: { id: 'patrol_v4', label: '盘中主角坐镇', has_prompt: true, mode_tag: 'temporary_contact', mode_label: 'AI 轻量会话' },
    catalyst: { id: 'catalyst', label: '晚间静默内务', has_prompt: true, mode_tag: 'silent_homework', mode_label: '0待办免跑 + 静默内务' },
    funnel_preheat: { id: 'funnel_preheat', label: '盘后漏斗预热', has_prompt: false, mode_tag: 'python_0token', mode_label: '纯代码 0-Token' },
    daily_report: { id: 'daily_report', label: '盘后四栏日报', has_prompt: true, mode_tag: 'async_delegation', mode_label: '后台异步长任务' },
    blind_eval: { id: 'blind_eval', label: '独立盲评实验', has_prompt: true, mode_tag: 'blind_0token_gate', mode_label: '0盲包免跑 + 隔离会话' },
    monthly_review: { id: 'monthly_review', label: '月度进化复盘', has_prompt: true, mode_tag: 'async_delegation', mode_label: '后台异步长任务' },
});
const BUILTIN_PROTECTED_IDS = new Set([...Object.keys(BUILTIN_ROUTINE_META), 'pulse']);
const VALID_CUSTOM_ROUTINE_ID = /^custom_[a-z0-9_]{4,32}$/;
const VALID_SCHEDULE_MODES = new Set(['trading_day', 'daily', 'weekly', 'monthly']);
const VALID_EXEC_MODES = new Set(['temporary_contact', 'async_delegation']);
const DEFAULT_CUSTOM_ROUTINE_TEMPLATE = [
    '你是{{agent_name}}，正在执行自定义投研任务「{{task_name}}」（日期：{{target_date}}）。',
    '',
    '请先调用 `GuanLan` 的 `self_check` 核对插件与服务器时间，然后按需查询行情、持仓或公告：',
    '- 区分已核实事实、合理推断与未知信息；证据不足直说看不清。',
    '- 仅在确有必要时通过授权渠道通知（企微 userId：{{wecom_user_id}}）。',
].join('\n');

function sanitizeCustomRoutine(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = String(raw.id || '').trim();
    if (!VALID_CUSTOM_ROUTINE_ID.test(id)) return null;
    const name = String(raw.name || '').trim().slice(0, 32);
    if (!name) return null;
    const schedule_mode = VALID_SCHEDULE_MODES.has(raw.schedule_mode) ? raw.schedule_mode : 'trading_day';
    const weekdays = Array.isArray(raw.weekdays)
        ? [...new Set(raw.weekdays.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 7))].sort((a, b) => a - b)
        : [1, 2, 3, 4, 5];
    const day_of_month = clampInt(raw.day_of_month, 1, 28, 1);
    const time = (typeof raw.time === 'string' && VALID_HHMM.test(raw.time.trim())) ? raw.time.trim() : '09:15';
    const execution_mode = VALID_EXEC_MODES.has(raw.execution_mode) ? raw.execution_mode : 'temporary_contact';
    const prompt_template = (typeof raw.prompt_template === 'string' && raw.prompt_template.trim())
        ? raw.prompt_template.slice(0, 24000)
        : DEFAULT_CUSTOM_ROUTINE_TEMPLATE;
    return {
        id,
        name,
        enabled: raw.enabled !== false,
        schedule_mode,
        weekdays: weekdays.length ? weekdays : [1, 2, 3, 4, 5],
        day_of_month,
        time,
        execution_mode,
        prompt_template,
        created_at: typeof raw.created_at === 'string' ? raw.created_at : new Date().toISOString(),
        updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
    };
}

function formatCustomScheduleText(job) {
    if (!job) return '';
    const wkMap = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '日' };
    if (job.schedule_mode === 'daily') return `每天 ${job.time}`;
    if (job.schedule_mode === 'weekly') {
        const ws = (job.weekdays || [1, 2, 3, 4, 5]).map(d => `周${wkMap[d] || d}`).join('/');
        return `${ws} ${job.time}`;
    }
    if (job.schedule_mode === 'monthly') return `每月 ${job.day_of_month || 1} 日 ${job.time}`;
    return `仅交易日 ${job.time}`;
}

function renderCustomRoutinePrompt(root, job, cfg = {}, vars = {}, { redactSecrets = false, customTemplateOverride = null } = {}) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const agentName = sanitizeAgentName(c.agent_name, '观澜');
    const uid = typeof c.wecom_user_id === 'string' ? c.wecom_user_id.trim() : '';
    const uidToken = redactSecrets
        ? (uid ? '[已配置企微userId·预览已脱敏]' : '[未配置企微userId·自动跳过企微]')
        : (uid || '未配置_请跳过企微推送');
    const safeVars = {
        agent_name: agentName,
        task_name: String(job?.name || vars.task_name || '自定义任务'),
        target_date: String(vars.target_date || ''),
        wecom_user_id: uidToken,
    };
    const base = (typeof customTemplateOverride === 'string' && customTemplateOverride.trim())
        ? customTemplateOverride.trim()
        : (String(job?.prompt_template || '').trim() || DEFAULT_CUSTOM_ROUTINE_TEMPLATE);
    let body = base
        .replace(/<你的企微userId>/g, uidToken)
        .replace(/\{\{([a-z_]+)\}\}/g, (match, key) => (
            Object.prototype.hasOwnProperty.call(safeVars, key) ? safeVars[key] : match
        ));
    if (!redactSecrets && !uid && body.includes('未配置_请跳过企微推送')) {
        body += '\n\n【企微通道提示】当前工作台未配置 wecom_user_id，本次请跳过 WeComBridge 推送（其余允许通道照常）。';
    }
    const footer = ROUTINE_SAFETY_FOOTER.trim();
    if (!body.trimEnd().endsWith(footer)) {
        body = `${body.trimEnd()}\n${ROUTINE_SAFETY_FOOTER}`;
    }
    return body;
}
const VALID_HHMM = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const VALID_DATE = /^\d{4}-\d{2}-\d{2}$/;
const VALID_RULE_TYPES = new Set([
    'price_at_or_above',
    'price_at_or_below',
    'pct_chg_at_or_above',
    'pct_chg_at_or_below',
    'date_followup',
]);
const VALID_BEAR_POLICIES = new Set(['stop_new', 'proof_all_3']);

const PULSE_SAFETY_FOOTER = [
    '',
    '【系统锁定安全护栏 · 不可移除】',
    '- 严禁自动下达实盘买卖单；实盘最终拍板与执行永远归用户。',
    '- 涉及持仓触发或续持决定（尤其含 exit_event_id 时），复核后必须调用 exit_lifecycle(action="assess") 落账闭环。',
    '- 模拟盘 GL-JCL 买卖/调参仅使用原 suggested_request_id，成交后调用 paper_todo(action="mark") 销账。',
].join('\n');

const CATALYST_SAFETY_FOOTER = [
    '',
    '【系统锁定安全护栏 · 不可移除】',
    '- 单纯催化到期、到期自动结算与新结算错题自评均属内部静默内务，严禁向用户发送邮件、企微或桌面提醒；仅重大新风险且触及正式计划/硬止损规则才走授权通道。',
    '- 催化核查逐项调用 catalyst_review（verified 必须附正式披露原文，未披露则 defer 保持 open）；错题自评调用 growth_archive(action="evaluate", actor="agent")，需要记实战印证时调 record_evidence。',
].join('\n');

const ROUTINE_SAFETY_FOOTER = [
    '',
    '【系统锁定安全护栏 · 不可移除】',
    '- 严禁修改任何插件源码、配置文件或生产账本底层文件；插件调用失败只如实报告，不得自行降级修复。',
    '- 严禁自动下达实盘买卖单；实盘最终拍板与执行永远归用户。',
].join('\n');

const VALID_WECOM_UID = /^[A-Za-z0-9_.@-]{0,64}$/;
const ROUTINE_TEMPLATE_FILES = Object.freeze({
    patrol_v4: 'protagonist_patrol_v4_template.md',
    daily_report: 'daily_report_template.md',
    blind_eval: 'blind_eval_template.md',
    monthly_review: 'monthly_review_template.md',
});
const DEFAULT_PATROL_TIMES = Object.freeze(['09:35', '10:30', '13:30', '14:45']);

function maskWecomUserId(uid) {
    const s = typeof uid === 'string' ? uid.trim() : '';
    if (!s) return '';
    if (s.length <= 4) return '***';
    return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

function normalizeTimeList(raw, fallback = DEFAULT_PATROL_TIMES) {
    let arr = null;
    if (Array.isArray(raw)) {
        arr = raw;
    } else if (typeof raw === 'string') {
        arr = raw.split(/[,，;\s]+/).filter(Boolean);
    } else {
        return { ok: true, times: [...fallback] };
    }
    const unique = new Set();
    for (const item of arr) {
        const s = String(item || '').trim();
        if (!s) continue;
        if (!VALID_HHMM.test(s)) return { ok: false, times: [] };
        unique.add(s);
    }
    const sorted = [...unique].sort();
    if (!sorted.length || sorted.length > 8) return { ok: false, times: [] };
    return { ok: true, times: sorted };
}

function loadDefaultRoutineTemplate(root, kind) {
    const fname = ROUTINE_TEMPLATE_FILES[kind];
    if (!fname) return '';
    const full = path.join(root, 'docs', 'task_templates', fname);
    try {
        if (!fs.existsSync(full)) return '';
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) return '';
        const text = fs.readFileSync(full, 'utf8');
        const m = /```text\s*\r?\n([\s\S]*?)\r?\n```/.exec(text);
        return (m ? m[1] : text).trim();
    } catch {
        return '';
    }
}

function renderRoutinePrompt(root, kind, cfg = {}, vars = {}, { redactSecrets = false, customTemplateOverride = null } = {}) {
    const c = cfg && typeof cfg === 'object' ? cfg : {};
    const agentName = sanitizeAgentName(c.agent_name, '观澜');
    const overrideKey = `${kind}_prompt_template`;
    const customTpl = typeof customTemplateOverride === 'string'
        ? customTemplateOverride.trim()
        : (typeof c[overrideKey] === 'string' ? c[overrideKey].trim() : '');
    let body = customTpl || loadDefaultRoutineTemplate(root, kind);
    if (!body) {
        body = `你是${agentName}，执行 GuanLan 内置任务：${kind}。`;
    }
    if (agentName !== '观澜') {
        body = body
            .replace(/你是观澜，/g, `你是${agentName}，`)
            .replace(/maid=观澜/g, `maid=${agentName}`)
            .replace(/senderName=观澜/g, `senderName=${agentName}`)
            .replace(/agent=观澜/g, `agent=${agentName}`)
            .replace(/folder=观澜/g, `folder=${agentName}`);
    }
    const uid = typeof c.wecom_user_id === 'string' ? c.wecom_user_id.trim() : '';
    const uidToken = redactSecrets
        ? (uid ? '[已配置企微userId·预览已脱敏]' : '[未配置企微userId·自动跳过企微]')
        : (uid || '未配置_请跳过企微推送');
    const safeVars = {
        agent_name: agentName,
        target_date: String(vars.target_date || ''),
        target_month: String(vars.target_month || ''),
        slot_label: String(vars.slot_label || ''),
        wecom_user_id: uidToken,
    };
    body = body
        .replace(/<你的企微userId>/g, uidToken)
        .replace(/\{\{([a-z_]+)\}\}/g, (match, key) => (
            Object.prototype.hasOwnProperty.call(safeVars, key) ? safeVars[key] : match
        ));
    if (kind === 'patrol_v4' && safeVars.slot_label && !body.startsWith('【当前预设班次：')) {
        body = `【当前预设班次：${safeVars.slot_label}】\n${body}`;
    }
    if (kind === 'monthly_review' && safeVars.target_month) {
        body = `【本次指定目标月份 M：${safeVars.target_month}】\n${body}`;
    }
    if (!redactSecrets && !uid && body.includes('未配置_请跳过企微推送')) {
        body += '\n\n【企微通道提示】当前工作台未配置 wecom_user_id，本次请跳过 WeComBridge 推送（其余允许通道照常）。';
    }
    const footer = ROUTINE_SAFETY_FOOTER.trim();
    if (!body.trimEnd().endsWith(footer)) {
        body = `${body.trimEnd()}\n${ROUTINE_SAFETY_FOOTER}`;
    }
    return body;
}

function redactStudioConfigForApi(cfg, { isDemo = false } = {}) {
    const out = { ...(cfg || {}) };
    const uid = typeof out.wecom_user_id === 'string' ? out.wecom_user_id.trim() : '';
    delete out.wecom_user_id;
    out.wecom_user_id_configured = Boolean(uid);
    out.wecom_user_id_masked = isDemo ? '' : maskWecomUserId(uid);
    return out;
}

const DEFAULT_PULSE_TEMPLATE = [
    '【内部静默提醒｜GuanLan Pulse 盘中异动预研｜{{time}}】',
    '这是后台脉冲引擎的内部工作提醒，不是用户交易指令。',
    '目标主角：{{agent_name}}',
    '纪律：',
    '- 实盘备战区/目标/结构/买点仅做内部预研（核公告、资金流、大盘强弱、计划口径）；无必要变更请静默留档，不发骚扰通知。',
    '- 模拟盘 GL-JCL 及结构化待办由{{agent_name}}亲自复核执行。',
    '',
    '本波合并事件（共 {{events_count}} 项）：',
    '{{events_list}}',
    '',
    '决策前必看历史准则/警钟：',
    '{{relevant_lessons}}',
].join('\n');

const DEFAULT_CATALYST_TEMPLATE = [
    '【内部静默内务｜催化复核 & 错题自评｜{{target_date}}】',
    '这是 GuanLan 系统的晚间内部静默工作提醒，不是用户交易提醒。目标主角：{{agent_name}}。',
    '一、待核催化事项（共 {{items_count}} 项；搜索摘要仅作线索，不得凭摘要核销）：',
    '{{due_catalysts}}',
    '',
    '二、新结算待自评错题（共 {{reviews_count}} 项；客观结果已落盘，请诚实复盘过程质量与四象限）：',
    '{{pending_reviews}}',
    '',
    '核查与自评相关历史准则：',
    '{{relevant_lessons}}',
].join('\n');

const PROMPT_PRESETS = Object.freeze({
    pulse: Object.freeze([
        {
            id: 'default_balanced',
            name: '默认主角均衡版',
            desc: '预研实盘 + 亲管模拟盘 + 注入相关准则检查单。',
            template: DEFAULT_PULSE_TEMPLATE,
        },
        {
            id: 'strict_quiet',
            name: '严控打扰极简版',
            desc: '极简要点提醒，非重大风险一律静默留档，节省上下文。',
            template: [
                '【静默快检｜{{time}}｜{{agent_name}}】',
                '合并事件（{{events_count}} 项）：',
                '{{events_list}}',
                '原则：仅当真实触及硬止损/正式计划重大变化才通知用户；其余静默记录并完成闭环。',
                '{{relevant_lessons}}',
            ].join('\n'),
        },
        {
            id: 'bear_defense',
            name: '弱市防守优先版',
            desc: '优先排查止损、跌破结构位与资金连续流出，从严核查续持依据。',
            template: [
                '【弱市防守预研｜{{time}}｜{{agent_name}}】',
                '当前启用防守优先口径：先核硬止损与收盘结构位，再核双口径资金流与行业强弱；禁止无新证据续期。',
                '触发清单（{{events_count}} 项）：',
                '{{events_list}}',
                '必看防呆准则：',
                '{{relevant_lessons}}',
            ].join('\n'),
        },
        {
            id: 'paper_autonomy',
            name: '模拟盘自治特化版',
            desc: '重点督促 GL-JCL 模拟盘待办闭环与成交后库存对账。',
            template: [
                '【模拟盘与备战区协同｜{{time}}｜{{agent_name}}】',
                '优先核查本波中的 paper / paper_todo 事项并按规则亲自完成复核与处置，再预研实盘异动。',
                '事件（{{events_count}} 项）：',
                '{{events_list}}',
                '检查单：',
                '{{relevant_lessons}}',
            ].join('\n'),
        },
    ]),
    catalyst: Object.freeze([
        {
            id: 'default_balanced',
            name: '默认严谨核销版',
            desc: '要求正式披露原文核查，未披露则保持 open 延期。',
            template: DEFAULT_CATALYST_TEMPLATE,
        },
        {
            id: 'strict_quiet',
            name: '极简静默核查版',
            desc: '简短清单直奔披露原文核验与晚间错题自评落档。',
            template: [
                '【晚间静默内务｜{{target_date}}｜{{agent_name}}】',
                '待核催化 {{items_count}} 项：',
                '{{due_catalysts}}',
                '待自评错题 {{reviews_count}} 项：',
                '{{pending_reviews}}',
                '无正式公告则 defer 保留原到期日，禁止以新闻摘要核销。',
                '{{relevant_lessons}}',
            ].join('\n'),
        },
        {
            id: 'bear_defense',
            name: '弱市证伪敏感版',
            desc: '重点排查业绩不及预期、减持解禁、逻辑证伪与高把握看错复盘。',
            template: [
                '【晚间证伪与错题优先复核｜{{target_date}}｜{{agent_name}}】',
                '请{{agent_name}}从严核查下列 {{items_count}} 项催化的正式披露，优先关注负向预期差与提前退出风险：',
                '{{due_catalysts}}',
                '同步复盘 {{reviews_count}} 项新结算错题：',
                '{{pending_reviews}}',
                '准则：',
                '{{relevant_lessons}}',
            ].join('\n'),
        },
        {
            id: 'paper_autonomy',
            name: '研究归档优先版',
            desc: '强调同步沉淀进成长档案库与次日日报要点。',
            template: [
                '【晚间复核与档案沉淀｜{{target_date}}｜{{agent_name}}】',
                '核查以下 {{items_count}} 项并在 catalyst_review 落档：',
                '{{due_catalysts}}',
                '并逐项完成 {{reviews_count}} 项待自评错题（growth_archive）：',
                '{{pending_reviews}}',
                '{{relevant_lessons}}',
            ].join('\n'),
        },
    ]),
});

const TEMPLATE_VARS = Object.freeze({
    pulse: ['{{agent_name}}', '{{time}}', '{{events_count}}', '{{events_list}}', '{{relevant_lessons}}'],
    catalyst: ['{{agent_name}}', '{{target_date}}', '{{items_count}}', '{{due_catalysts}}', '{{reviews_count}}', '{{pending_reviews}}', '{{relevant_lessons}}'],
    patrol_v4: ['{{agent_name}}', '{{slot_label}}', '{{target_date}}', '{{wecom_user_id}}'],
    daily_report: ['{{agent_name}}', '{{target_date}}', '{{wecom_user_id}}'],
    blind_eval: ['{{agent_name}}', '{{target_date}}'],
    monthly_review: ['{{agent_name}}', '{{target_month}}', '{{wecom_user_id}}'],
    custom: ['{{agent_name}}', '{{task_name}}', '{{target_date}}', '{{wecom_user_id}}'],
});

function readJsonRegular(filePath, fallback = null) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile()) return fallback;
        const raw = fs.readFileSync(filePath, 'utf8');
        if (!raw.trim()) return fallback;
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    if (fs.existsSync(filePath)) {
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error('refusing_to_overwrite_non_regular_file');
        }
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
}

function appendAudit(root, entry) {
    try {
        const auditPath = path.join(root, AUDIT_LOG_REL);
        fs.mkdirSync(path.dirname(auditPath), { recursive: true });
        if (fs.existsSync(auditPath)) {
            const st = fs.lstatSync(auditPath);
            if (st.isSymbolicLink() || !st.isFile()) return;
        }
        const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n';
        fs.appendFileSync(auditPath, line, 'utf8');
    } catch { /* non-fatal */ }
}

const SAFE_AGENT_RE = /^[\u4e00-\u9fffA-Za-z0-9_-]{1,24}$/;
const FORBIDDEN_DIARY_AGENTS = new Set(['公共的日常', '公共的知识', 'VCP论坛', '已整理']);

function oneLineClean(val, maxLen) {
    if (val === null || val === undefined) return '';
    const src = String(val);
    let out = '';
    let prevSpace = false;
    for (let i = 0; i < src.length; i += 1) {
        const code = src.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
            if (!prevSpace) { out += ' '; prevSpace = true; }
        } else {
            out += src[i];
            prevSpace = src[i] === ' ';
        }
    }
    return out.trim().slice(0, maxLen);
}

function sanitizeAgentName(raw, fallback = '观澜') {
    if (typeof raw !== 'string') return fallback;
    const s = raw.trim();
    if (!s || FORBIDDEN_DIARY_AGENTS.has(s) || !SAFE_AGENT_RE.test(s)) return fallback;
    return s;
}

function clampInt(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function clampNum(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Number(n.toFixed(2))));
}

function normalizeSymbol(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (VALID_SYM6.test(s)) return s;
    const low = s.toLowerCase();
    if (VALID_INDEX_CODES.has(low)) return low;
    return null;
}

function ensureSafetyFooter(rendered, kind) {
    const text = String(rendered || '');
    const footer = kind === 'catalyst' ? CATALYST_SAFETY_FOOTER : PULSE_SAFETY_FOOTER;
    if (text.trimEnd().endsWith(footer.trim())) {
        return text;
    }
    return text.trimEnd() + '\n' + footer;
}

const BUILTIN_SEED_LESSONS_NODE = Object.freeze([
    {
        lesson_id: 'lsn.seed.rsi6_60',
        title: '趋势轨 RSI6 ≤ 60 防追高红线',
        category: 'entry_selection',
        stage: 'hardened',
        applicable_regime: 'all',
        rule_summary: '趋势轨新开仓严格遵守 Wilder RSI6 ≤ 60，禁放宽至 70+ 追高。',
        symbols: [],
        industries: [],
        scenarios: ['entry'],
        pinned: true,
        updated_at: '2026-12-19T22:00:00+08:00',
    },
    {
        lesson_id: 'lsn.seed.bear_stop_new',
        title: '空头期趋势轨严停新仓，转研左侧双轨',
        category: 'sizing_and_risk',
        stage: 'hardened',
        applicable_regime: 'bear',
        rule_summary: '大盘确认空头排列时，趋势轨默认 stop_new 停开新仓；机会研究转向短期超跌与优质错杀双轨。',
        symbols: [],
        industries: [],
        scenarios: ['entry', 'risk_sizing'],
        pinned: true,
        updated_at: '2026-12-22T20:00:00+08:00',
    },
    {
        lesson_id: 'lsn.seed.early_be3_falsified',
        title: '浮盈 +3% 立即提保本止损（已证伪）',
        category: 'hold_and_exit',
        stage: 'retired',
        applicable_regime: 'all',
        rule_summary: '旧直觉认为涨 3% 就提保本最安全；实证显示趋势轨胜率仅 16.9%（均值 -0.70%），极易被正常波动洗出，改用浮盈 ≥10% 再锁盈。',
        symbols: [],
        industries: [],
        scenarios: ['hold_vs_exit'],
        pinned: false,
        updated_at: '2026-12-25T17:30:00+08:00',
    },
    {
        lesson_id: 'lsn.seed.exit_no_rubber_stamp',
        title: '到价续持五要素约束，禁止雷同理由续期',
        category: 'hold_and_exit',
        stage: 'active',
        applicable_regime: 'all',
        rule_summary: '触及目标或结构位后决定继续持有，必须写明前瞻理由、最大反证、保护止损、下次重审日与较上轮新增变化。',
        symbols: [],
        industries: [],
        scenarios: ['hold_vs_exit'],
        pinned: true,
        updated_at: '2026-12-25T17:30:00+08:00',
    },
]);

function safeRegimeNode(marketTrend) {
    if (typeof marketTrend !== 'string' || !marketTrend.trim()) return null;
    const t = marketTrend.trim().toLowerCase();
    if (t.includes('空头') || t.includes('bear')) return 'bear';
    if (t.includes('多头') || t.includes('bull')) return 'bull';
    if (t.includes('震荡') || t.includes('缠绕') || t.includes('osc')) return 'oscillating';
    return null;
}

function recallActiveLessonsLocal(root, { symbol = null, symbols = null, industry = null, scenario = null, market_trend = null, limit = 3 } = {}) {
    const lessonsMap = new Map();
    for (const s of BUILTIN_SEED_LESSONS_NODE) lessonsMap.set(s.lesson_id, { ...s });
    const evalsByTarget = new Map();
    const evidenceByLesson = new Map();
    try {
        const archPath = path.join(root, 'growth_archive.jsonl');
        if (fs.existsSync(archPath)) {
            const st = fs.lstatSync(archPath);
            if (!st.isSymbolicLink() && st.isFile()) {
                const lines = fs.readFileSync(archPath, 'utf8').split(/\r?\n/);
                for (const ln of lines) {
                    if (!ln.trim()) continue;
                    let row;
                    try { row = JSON.parse(ln); } catch { continue; }
                    if (!row || typeof row !== 'object') continue;
                    if (row.record_type === 'lesson' && typeof row.lesson_id === 'string' && row.lesson_id) {
                        const prev = lessonsMap.get(row.lesson_id) || {};
                        const merged = { ...prev, ...row };
                        if (!Object.prototype.hasOwnProperty.call(row, 'base_counter_count')) {
                            merged.base_counter_count = Number(row.counter_count ?? prev.base_counter_count ?? 0) || 0;
                        }
                        lessonsMap.set(row.lesson_id, merged);
                    } else if (row.record_type === 'lesson_evidence' && row.lesson_id && row.evidence_id && (row.verdict === 'support' || row.verdict === 'counter')) {
                        const bucket = evidenceByLesson.get(row.lesson_id) || new Map();
                        if (!bucket.has(row.evidence_id)) bucket.set(row.evidence_id, row);
                        evidenceByLesson.set(row.lesson_id, bucket);
                    } else if (row.record_type === 'evaluation' && row.target_kind && row.target_id && (row.actor === 'agent' || row.actor === 'partner')) {
                        const key = `${row.target_kind}:${row.target_id}`;
                        const slot = evalsByTarget.get(key) || {};
                        slot[row.actor] = row;
                        evalsByTarget.set(key, slot);
                    }
                }
            }
        }
    } catch { /* fail-soft */ }

    const symSet = new Set();
    if (typeof symbol === 'string' && VALID_SYM6.test(symbol.trim())) symSet.add(symbol.trim());
    if (Array.isArray(symbols)) {
        for (const s of symbols) {
            if (typeof s === 'string' && VALID_SYM6.test(s.trim())) symSet.add(s.trim());
        }
    }
    const ind = typeof industry === 'string' && industry.trim() ? industry.trim() : null;
    const scn = typeof scenario === 'string' && scenario.trim() ? scenario.trim() : null;
    const regime = safeRegimeNode(market_trend);
    const cap = Math.max(1, Math.min(3, Number(limit) || 3));
    const scored = [];

    for (const lsn of lessonsMap.values()) {
        if (lsn.stage !== 'active' && lsn.stage !== 'hardened') continue;
        let score = 0;
        const syms = Array.isArray(lsn.symbols) ? lsn.symbols : [];
        const inds = Array.isArray(lsn.industries) ? lsn.industries : [];
        const scns = Array.isArray(lsn.scenarios) ? lsn.scenarios : [];
        const lreg = lsn.applicable_regime || 'all';
        if (symSet.size && syms.some(s => symSet.has(s))) score += 10;
        if (ind && inds.includes(ind)) score += 5;
        if (scn && (scns.includes(scn) || scns.includes('general'))) score += 4;
        else if (!scn && scns.length) score += 1;
        if (regime && lreg === regime) score += 2;
        else if (lreg === 'all') score += 1;
        if (lsn.pinned) score += 3;
        if (lsn.stage === 'hardened') score += 1;
        if (score <= 0) continue;
        const evBucket = evidenceByLesson.get(lsn.lesson_id);
        let evCnt = 0;
        if (evBucket) {
            for (const e of evBucket.values()) {
                if (e.verdict === 'counter') evCnt += 1;
            }
        }
        const totalCnt = (Number(lsn.base_counter_count ?? lsn.counter_count ?? 0) || 0) + evCnt;
        scored.push({
            score,
            ts: String(lsn.updated_at || ''),
            item: {
                kind: 'lesson',
                id: lsn.lesson_id,
                stage: lsn.stage,
                title: oneLineClean(lsn.title, 80),
                rule_summary: oneLineClean(lsn.rule_summary, 180),
                pinned: Boolean(lsn.pinned),
                demotion_warning: lsn.stage === 'active' && totalCnt >= 2,
            },
        });
    }

    for (const [key, actors] of evalsByTarget.entries()) {
        const chosen = actors.partner || actors.agent;
        if (!chosen || !chosen.pinned_warning || chosen.archived) continue;
        let score = 3;
        if (symSet.size && chosen.symbol && symSet.has(chosen.symbol)) score += 10;
        if (ind && chosen.industry === ind) score += 5;
        if (scn && chosen.scenario === scn) score += 4;
        scored.push({
            score,
            ts: String(chosen.recorded_at || ''),
            item: {
                kind: 'pinned_warning',
                id: `${key}:${chosen.actor}`,
                title: `${chosen.actor === 'partner' ? '搭档' : '自评'}警钟${chosen.symbol ? ' (' + formatStockDisplay(root, chosen.symbol) + ')' : ''}`,
                rule_summary: oneLineClean(chosen.note, 180),
                pinned: true,
            },
        });
    }

    scored.sort((a, b) => (b.score - a.score) || b.ts.localeCompare(a.ts));
    return scored.slice(0, cap).map(x => x.item);
}

function renderPromptTemplate(templateStr, vars = {}, kind = 'pulse') {
    const base = (typeof templateStr === 'string' && templateStr.trim())
        ? templateStr
        : (kind === 'catalyst' ? DEFAULT_CATALYST_TEMPLATE : DEFAULT_PULSE_TEMPLATE);
    const safeVars = vars && typeof vars === 'object' ? vars : {};
    const replaced = base.replace(/\{\{([a-z_]+)\}\}/g, (match, key) => {
        if (!Object.prototype.hasOwnProperty.call(safeVars, key)) return match;
        return String(safeVars[key] ?? '');
    });
    return ensureSafetyFooter(replaced, kind);
}

function readStudioConfig(root, env = process.env) {
    const fileDoc = readJsonRegular(path.join(root, STUDIO_CONFIG_FILE), null);
    const f = fileDoc && typeof fileDoc === 'object' && !Array.isArray(fileDoc) ? fileDoc : {};
    const pulseEnvEnabled = env.GUANLAN_PULSE_ENABLED === '1';
    const catEnvEnabled = env.GUANLAN_CATALYST_WAKEUP_ENABLED === '1'
        || (env.GUANLAN_CATALYST_WAKEUP_ENABLED !== '0'
            && env.GUANLAN_EXIT_PLAN_MONITOR_ENABLED === '1'
            && env.GUANLAN_SELL_PLAN_ENABLED === '1');
    const rawCheckTime = typeof f.catalyst_check_time === 'string' && VALID_HHMM.test(f.catalyst_check_time.trim())
        ? f.catalyst_check_time.trim()
        : (typeof env.GUANLAN_CATALYST_CHECK_TIME === 'string' && VALID_HHMM.test(env.GUANLAN_CATALYST_CHECK_TIME.trim())
            ? env.GUANLAN_CATALYST_CHECK_TIME.trim()
            : '19:30');
    return {
        agent_name: sanitizeAgentName(f.agent_name ?? env.GUANLAN_AGENT_NAME, '观澜'),
        pulse_enabled: typeof f.pulse_enabled === 'boolean' ? f.pulse_enabled : pulseEnvEnabled,
        pulse_calm_seconds: clampInt(f.pulse_calm_seconds ?? env.GUANLAN_PULSE_CALM_SECONDS, 15, 600, 60),
        pulse_fast_seconds: clampInt(f.pulse_fast_seconds ?? env.GUANLAN_PULSE_FAST_SECONDS, 10, 180, 25),
        pulse_buffer_pct: clampNum(f.pulse_buffer_pct ?? env.GUANLAN_PULSE_BUFFER_PCT, 0.3, 15, 2.2),
        pulse_fast_enter_pct: clampNum(f.pulse_fast_enter_pct ?? env.GUANLAN_PULSE_FAST_ENTER_PCT, 0.5, 20, 3.8),
        pulse_hard_stop_push_enabled: typeof f.pulse_hard_stop_push_enabled === 'boolean'
            ? f.pulse_hard_stop_push_enabled
            : env.GUANLAN_PULSE_HARD_STOP_PUSH_ENABLED !== '0',
        catalyst_wakeup_enabled: typeof f.catalyst_wakeup_enabled === 'boolean' ? f.catalyst_wakeup_enabled : catEnvEnabled,
        catalyst_check_time: rawCheckTime,
        pulse_prompt_preset: typeof f.pulse_prompt_preset === 'string' ? f.pulse_prompt_preset : 'default_balanced',
        pulse_prompt_template: (typeof f.pulse_prompt_template === 'string' && f.pulse_prompt_template.trim())
            ? f.pulse_prompt_template.slice(0, 4000)
            : DEFAULT_PULSE_TEMPLATE,
        catalyst_prompt_preset: typeof f.catalyst_prompt_preset === 'string' ? f.catalyst_prompt_preset : 'default_balanced',
        catalyst_prompt_template: (typeof f.catalyst_prompt_template === 'string' && f.catalyst_prompt_template.trim())
            ? f.catalyst_prompt_template.slice(0, 8000)
            : DEFAULT_CATALYST_TEMPLATE,
        wecom_user_id: (typeof f.wecom_user_id === 'string' && VALID_WECOM_UID.test(f.wecom_user_id.trim()))
            ? f.wecom_user_id.trim()
            : (typeof env.GUANLAN_WECOM_USER_ID === 'string' && VALID_WECOM_UID.test(env.GUANLAN_WECOM_USER_ID.trim())
                ? env.GUANLAN_WECOM_USER_ID.trim()
                : ''),
        routines_enabled: typeof f.routines_enabled === 'boolean'
            ? f.routines_enabled
            : env.GUANLAN_ROUTINES_ENABLED === '1',
        patrol_v4_enabled: typeof f.patrol_v4_enabled === 'boolean' ? f.patrol_v4_enabled : true,
        patrol_v4_times: normalizeTimeList(f.patrol_v4_times, DEFAULT_PATROL_TIMES).ok
            ? normalizeTimeList(f.patrol_v4_times, DEFAULT_PATROL_TIMES).times
            : [...DEFAULT_PATROL_TIMES],
        patrol_v4_prompt_template: typeof f.patrol_v4_prompt_template === 'string' ? f.patrol_v4_prompt_template.slice(0, 24000) : '',
        funnel_preheat_enabled: typeof f.funnel_preheat_enabled === 'boolean' ? f.funnel_preheat_enabled : true,
        funnel_preheat_time: (typeof f.funnel_preheat_time === 'string' && VALID_HHMM.test(f.funnel_preheat_time.trim()))
            ? f.funnel_preheat_time.trim()
            : '20:45',
        daily_report_enabled: typeof f.daily_report_enabled === 'boolean' ? f.daily_report_enabled : true,
        daily_report_time: (typeof f.daily_report_time === 'string' && VALID_HHMM.test(f.daily_report_time.trim()))
            ? f.daily_report_time.trim()
            : '21:05',
        daily_report_prompt_template: typeof f.daily_report_prompt_template === 'string' ? f.daily_report_prompt_template.slice(0, 24000) : '',
        blind_eval_enabled: typeof f.blind_eval_enabled === 'boolean' ? f.blind_eval_enabled : true,
        blind_eval_time: (typeof f.blind_eval_time === 'string' && VALID_HHMM.test(f.blind_eval_time.trim()))
            ? f.blind_eval_time.trim()
            : '21:30',
        blind_eval_prompt_template: typeof f.blind_eval_prompt_template === 'string' ? f.blind_eval_prompt_template.slice(0, 24000) : '',
        monthly_review_enabled: typeof f.monthly_review_enabled === 'boolean' ? f.monthly_review_enabled : true,
        monthly_review_day: clampInt(f.monthly_review_day, 1, 28, 1),
        monthly_review_time: (typeof f.monthly_review_time === 'string' && VALID_HHMM.test(f.monthly_review_time.trim()))
            ? f.monthly_review_time.trim()
            : '20:00',
        monthly_review_prompt_template: typeof f.monthly_review_prompt_template === 'string' ? f.monthly_review_prompt_template.slice(0, 24000) : '',
        custom_routines: Array.isArray(f.custom_routines)
            ? f.custom_routines.map(sanitizeCustomRoutine).filter(Boolean).slice(0, 20)
            : [],
        updated_at: typeof f.updated_at === 'string' ? f.updated_at : null,
        has_file_override: Boolean(fileDoc),
    };
}

function saveStudioConfig(root, patch, env = process.env) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return { status: 'rejected', reason: 'invalid_studio_config_patch' };
    }
    const prev = readStudioConfig(root, env);
    const next = { ...prev };
    delete next.has_file_override;

    if (patch.agent_name !== undefined) {
        const cleaned = sanitizeAgentName(patch.agent_name, '');
        if (!cleaned) return { status: 'rejected', reason: 'invalid_agent_name' };
        next.agent_name = cleaned;
    }
    if (patch.pulse_enabled !== undefined) next.pulse_enabled = Boolean(patch.pulse_enabled);
    if (patch.pulse_calm_seconds !== undefined) next.pulse_calm_seconds = clampInt(patch.pulse_calm_seconds, 15, 600, prev.pulse_calm_seconds);
    if (patch.pulse_fast_seconds !== undefined) next.pulse_fast_seconds = clampInt(patch.pulse_fast_seconds, 10, 180, prev.pulse_fast_seconds);
    if (patch.pulse_buffer_pct !== undefined) next.pulse_buffer_pct = clampNum(patch.pulse_buffer_pct, 0.3, 15, prev.pulse_buffer_pct);
    if (patch.pulse_fast_enter_pct !== undefined) next.pulse_fast_enter_pct = clampNum(patch.pulse_fast_enter_pct, 0.5, 20, prev.pulse_fast_enter_pct);
    if (next.pulse_fast_enter_pct < next.pulse_buffer_pct) {
        next.pulse_fast_enter_pct = next.pulse_buffer_pct;
    }
    if (patch.pulse_hard_stop_push_enabled !== undefined) next.pulse_hard_stop_push_enabled = Boolean(patch.pulse_hard_stop_push_enabled);
    if (patch.catalyst_wakeup_enabled !== undefined) next.catalyst_wakeup_enabled = Boolean(patch.catalyst_wakeup_enabled);
    if (patch.catalyst_check_time !== undefined) {
        const t = String(patch.catalyst_check_time || '').trim();
        if (!VALID_HHMM.test(t)) return { status: 'rejected', reason: 'invalid_catalyst_check_time' };
        next.catalyst_check_time = t;
    }
    if (patch.pulse_prompt_preset !== undefined) next.pulse_prompt_preset = String(patch.pulse_prompt_preset || 'custom').slice(0, 48);
    if (patch.pulse_prompt_template !== undefined) {
        const tpl = String(patch.pulse_prompt_template || '').trim();
        if (tpl.length > 8000) return { status: 'rejected', reason: 'template_too_long' };
        next.pulse_prompt_template = tpl || DEFAULT_PULSE_TEMPLATE;
    }
    if (patch.catalyst_prompt_preset !== undefined) next.catalyst_prompt_preset = String(patch.catalyst_prompt_preset || 'custom').slice(0, 48);
    if (patch.catalyst_prompt_template !== undefined) {
        const tpl = String(patch.catalyst_prompt_template || '').trim();
        if (tpl.length > 8000) return { status: 'rejected', reason: 'template_too_long' };
        next.catalyst_prompt_template = tpl || DEFAULT_CATALYST_TEMPLATE;
    }
    if (patch.wecom_user_id !== undefined && patch.wecom_user_id !== '__KEEP__') {
        const rawUid = String(patch.wecom_user_id || '').trim();
        if (rawUid === '' || rawUid === 'CLEAR') {
            next.wecom_user_id = '';
        } else if (!VALID_WECOM_UID.test(rawUid)) {
            return { status: 'rejected', reason: 'invalid_wecom_user_id' };
        } else {
            next.wecom_user_id = rawUid;
        }
    }
    if (patch.routines_enabled !== undefined) next.routines_enabled = Boolean(patch.routines_enabled);
    if (patch.patrol_v4_enabled !== undefined) next.patrol_v4_enabled = Boolean(patch.patrol_v4_enabled);
    if (patch.patrol_v4_times !== undefined) {
        const parsed = normalizeTimeList(patch.patrol_v4_times, prev.patrol_v4_times);
        if (!parsed.ok) return { status: 'rejected', reason: 'invalid_patrol_times' };
        next.patrol_v4_times = parsed.times;
    }
    if (patch.funnel_preheat_enabled !== undefined) next.funnel_preheat_enabled = Boolean(patch.funnel_preheat_enabled);
    if (patch.funnel_preheat_time !== undefined) {
        const t = String(patch.funnel_preheat_time || '').trim();
        if (!VALID_HHMM.test(t)) return { status: 'rejected', reason: 'invalid_funnel_preheat_time' };
        next.funnel_preheat_time = t;
    }
    if (patch.daily_report_enabled !== undefined) next.daily_report_enabled = Boolean(patch.daily_report_enabled);
    if (patch.daily_report_time !== undefined) {
        const t = String(patch.daily_report_time || '').trim();
        if (!VALID_HHMM.test(t)) return { status: 'rejected', reason: 'invalid_daily_report_time' };
        next.daily_report_time = t;
    }
    if (patch.blind_eval_enabled !== undefined) next.blind_eval_enabled = Boolean(patch.blind_eval_enabled);
    if (patch.blind_eval_time !== undefined) {
        const t = String(patch.blind_eval_time || '').trim();
        if (!VALID_HHMM.test(t)) return { status: 'rejected', reason: 'invalid_blind_eval_time' };
        next.blind_eval_time = t;
    }
    if (patch.monthly_review_enabled !== undefined) next.monthly_review_enabled = Boolean(patch.monthly_review_enabled);
    if (patch.monthly_review_day !== undefined) {
        const d = Number(patch.monthly_review_day);
        if (!Number.isInteger(d) || d < 1 || d > 28) {
            return { status: 'rejected', reason: 'invalid_monthly_review_day' };
        }
        next.monthly_review_day = d;
    }
    if (patch.monthly_review_time !== undefined) {
        const t = String(patch.monthly_review_time || '').trim();
        if (!VALID_HHMM.test(t)) return { status: 'rejected', reason: 'invalid_monthly_review_time' };
        next.monthly_review_time = t;
    }
    for (const key of ['patrol_v4_prompt_template', 'daily_report_prompt_template', 'blind_eval_prompt_template', 'monthly_review_prompt_template']) {
        if (patch[key] !== undefined) {
            const tpl = String(patch[key] || '').trim();
            if (tpl.length > 24000) return { status: 'rejected', reason: 'template_too_long' };
            next[key] = tpl;
        }
    }
    if (Array.isArray(patch.custom_routines)) {
        next.custom_routines = patch.custom_routines.map(sanitizeCustomRoutine).filter(Boolean).slice(0, 20);
    }
    next.updated_at = new Date().toISOString();

    writeJsonAtomic(path.join(root, STUDIO_CONFIG_FILE), next);
    appendAudit(root, {
        kind: 'studio_config',
        changed_keys: Object.keys(patch).slice(0, 24),
        agent_name: next.agent_name,
        pulse_enabled: next.pulse_enabled,
        catalyst_wakeup_enabled: next.catalyst_wakeup_enabled,
        routines_enabled: next.routines_enabled,
    });
    return { status: 'ok', config: { ...next, has_file_override: true } };
}

function readCustomRules(root) {
    const doc = readJsonRegular(path.join(root, CUSTOM_RULES_FILE), null);
    if (!doc) return [];
    const list = Array.isArray(doc.rules) ? doc.rules : (Array.isArray(doc) ? doc : []);
    return list.filter(r => r && typeof r === 'object' && typeof r.rule_id === 'string');
}

function upsertCustomRule(root, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { status: 'rejected', reason: 'invalid_rule_payload' };
    }
    const ruleType = String(payload.rule_type || '').trim();
    if (!VALID_RULE_TYPES.has(ruleType)) {
        return { status: 'rejected', reason: 'invalid_rule_type' };
    }
    let symbol = '';
    if (ruleType !== 'date_followup') {
        symbol = normalizeSymbol(String(payload.symbol || ''));
        if (!symbol) return { status: 'rejected', reason: 'invalid_rule_symbol' };
    } else if (payload.symbol) {
        const optSym = normalizeSymbol(String(payload.symbol));
        symbol = optSym || '';
    }
    let threshold = null;
    if (ruleType !== 'date_followup') {
        const numVal = Number(payload.threshold);
        if (!Number.isFinite(numVal)) return { status: 'rejected', reason: 'invalid_threshold' };
        if (ruleType.startsWith('price_') && numVal <= 0) return { status: 'rejected', reason: 'price_threshold_must_be_positive' };
        if (ruleType.startsWith('pct_chg_') && (numVal < -35 || numVal > 35)) return { status: 'rejected', reason: 'pct_threshold_out_of_range' };
        threshold = Number(numVal.toFixed(3));
    }
    let triggerDate = null;
    if (ruleType === 'date_followup') {
        const td = String(payload.trigger_date || '').trim();
        if (!VALID_DATE.test(td)) return { status: 'rejected', reason: 'invalid_trigger_date' };
        triggerDate = td;
    }
    let expiresOn = null;
    if (payload.expires_on !== undefined && payload.expires_on !== null && String(payload.expires_on).trim() !== '') {
        const ex = String(payload.expires_on).trim();
        if (!VALID_DATE.test(ex)) return { status: 'rejected', reason: 'invalid_expires_on' };
        expiresOn = ex;
    }
    const rules = readCustomRules(root);
    const rawId = typeof payload.rule_id === 'string' && payload.rule_id.trim() ? payload.rule_id.trim() : '';
    const ruleId = rawId && /^[A-Za-z0-9._-]{3,64}$/.test(rawId)
        ? rawId
        : `rule.${crypto.randomBytes(6).toString('hex')}`;
    const idx = rules.findIndex(r => r.rule_id === ruleId);
    const nowIso = new Date().toISOString();
    const record = {
        rule_id: ruleId,
        symbol,
        name: String(payload.name || symbol || '日程回访').trim().slice(0, 32),
        rule_type: ruleType,
        threshold,
        trigger_date: triggerDate,
        cooldown_mode: payload.cooldown_mode === 'daily_cooldown' ? 'daily_cooldown' : 'once_archive',
        action_mode: payload.action_mode === 'log_only' ? 'log_only' : 'wake_agent',
        expires_on: expiresOn,
        note_for_agent: String(payload.note_for_agent || '').trim().slice(0, 300),
        enabled: payload.enabled !== false,
        archived: payload.archived === true,
        trigger_count: idx >= 0 ? (Number(rules[idx].trigger_count) || 0) : 0,
        last_triggered_at: idx >= 0 ? (rules[idx].last_triggered_at || null) : null,
        created_at: idx >= 0 ? (rules[idx].created_at || nowIso) : nowIso,
        updated_at: nowIso,
    };
    if (idx >= 0) rules[idx] = record;
    else rules.unshift(record);
    writeJsonAtomic(path.join(root, CUSTOM_RULES_FILE), { updated_at: nowIso, rules: rules.slice(0, 100) });
    appendAudit(root, { kind: 'custom_rule_upsert', rule_id: ruleId, symbol, rule_type: ruleType });
    return { status: 'ok', rule: record, rules: rules.slice(0, 100) };
}

function toggleCustomRule(root, ruleId, enabled) {
    const id = String(ruleId || '').trim();
    const rules = readCustomRules(root);
    const target = rules.find(r => r.rule_id === id);
    if (!target) return { status: 'not_found', reason: 'rule_not_found' };
    target.enabled = Boolean(enabled);
    if (target.enabled) target.archived = false;
    target.updated_at = new Date().toISOString();
    writeJsonAtomic(path.join(root, CUSTOM_RULES_FILE), { updated_at: target.updated_at, rules });
    appendAudit(root, { kind: 'custom_rule_toggle', rule_id: id, enabled: target.enabled });
    return { status: 'ok', rule: target, rules };
}

function deleteCustomRule(root, ruleId) {
    const id = String(ruleId || '').trim();
    const rules = readCustomRules(root);
    const next = rules.filter(r => r.rule_id !== id);
    if (next.length === rules.length) return { status: 'not_found', reason: 'rule_not_found' };
    const nowIso = new Date().toISOString();
    writeJsonAtomic(path.join(root, CUSTOM_RULES_FILE), { updated_at: nowIso, rules: next });
    appendAudit(root, { kind: 'custom_rule_delete', rule_id: id });
    return { status: 'ok', deleted: id, rules: next };
}

function readRiskConfig(root) {
    const doc = readJsonRegular(path.join(root, RISK_CONFIG_FILE), null);
    if (!doc || typeof doc !== 'object') return null;
    return {
        single_trade_risk_pct: doc.single_trade_risk_pct,
        daily_circuit_breaker_pct: doc.daily_circuit_breaker_pct,
        consecutive_loss_halt: doc.consecutive_loss_halt,
        min_lot_threshold: doc.min_lot_threshold,
        bear_policy: doc.bear_policy,
        _meta: doc._meta || '',
        _bear_policy_provenance: doc._bear_policy_provenance || '',
        _reserved_unhonored_keys: doc._reserved_unhonored_keys || {},
    };
}

function updateRiskConfig(root, patch, reason) {
    const note = String(reason || '').trim();
    if (note.length < 6) {
        return { status: 'rejected', reason: 'reason_required_min_6_chars' };
    }
    const filePath = path.join(root, RISK_CONFIG_FILE);
    const doc = readJsonRegular(filePath, null);
    if (!doc || typeof doc !== 'object') {
        return { status: 'unavailable', reason: 'risk_config_unreadable' };
    }
    const before = readRiskConfig(root);
    const next = { ...doc };
    if (patch.single_trade_risk_pct !== undefined) {
        const v = Number(patch.single_trade_risk_pct);
        if (!Number.isFinite(v) || v < 0.005 || v > 0.10) return { status: 'rejected', reason: 'single_trade_risk_pct_out_of_bounds' };
        next.single_trade_risk_pct = Number(v.toFixed(4));
    }
    if (patch.daily_circuit_breaker_pct !== undefined) {
        const v = Number(patch.daily_circuit_breaker_pct);
        if (!Number.isFinite(v) || v < 0.01 || v > 0.10) return { status: 'rejected', reason: 'daily_circuit_breaker_pct_out_of_bounds' };
        next.daily_circuit_breaker_pct = Number(v.toFixed(4));
    }
    if (patch.consecutive_loss_halt !== undefined) {
        const v = Number(patch.consecutive_loss_halt);
        if (!Number.isInteger(v) || v < 1 || v > 10) return { status: 'rejected', reason: 'consecutive_loss_halt_out_of_bounds' };
        next.consecutive_loss_halt = v;
    }
    if (patch.min_lot_threshold !== undefined) {
        const v = Number(patch.min_lot_threshold);
        if (!Number.isFinite(v) || v < 0.1 || v > 1.0) return { status: 'rejected', reason: 'min_lot_threshold_out_of_bounds' };
        next.min_lot_threshold = Number(v.toFixed(2));
    }
    if (patch.bear_policy !== undefined) {
        const bp = String(patch.bear_policy || '').trim();
        if (!VALID_BEAR_POLICIES.has(bp)) return { status: 'rejected', reason: 'invalid_bear_policy' };
        next.bear_policy = bp;
    }
    writeJsonAtomic(filePath, next);
    const after = readRiskConfig(root);
    appendAudit(root, {
        kind: 'risk_config_update',
        reason: note.slice(0, 300),
        before: {
            single_trade_risk_pct: before.single_trade_risk_pct,
            daily_circuit_breaker_pct: before.daily_circuit_breaker_pct,
            consecutive_loss_halt: before.consecutive_loss_halt,
            min_lot_threshold: before.min_lot_threshold,
            bear_policy: before.bear_policy,
        },
        after: {
            single_trade_risk_pct: after.single_trade_risk_pct,
            daily_circuit_breaker_pct: after.daily_circuit_breaker_pct,
            consecutive_loss_halt: after.consecutive_loss_halt,
            min_lot_threshold: after.min_lot_threshold,
            bear_policy: after.bear_policy,
        },
    });
    return { status: 'ok', risk_config: after };
}

function discoverAvailableAgents(root, currentAgent = '观澜') {
    const names = new Set();
    names.add(sanitizeAgentName(currentAgent, '观澜'));
    names.add('观澜');
    const toolboxRoot = path.resolve(root, '..', '..');
    try {
        const agentDir = path.join(toolboxRoot, 'Agent');
        if (fs.existsSync(agentDir) && fs.statSync(agentDir).isDirectory()) {
            for (const f of fs.readdirSync(agentDir)) {
                if (!f.endsWith('.txt')) continue;
                const base = f.slice(0, -4).trim();
                if (base && base.length <= 24 && !base.startsWith('.')) names.add(base);
            }
        }
    } catch { /* ignore */ }
    return [...names].slice(0, 40);
}

function readRecentAudit(root, limit = 20) {
    try {
        const auditPath = path.join(root, AUDIT_LOG_REL);
        if (!fs.existsSync(auditPath)) return [];
        const st = fs.lstatSync(auditPath);
        if (st.isSymbolicLink() || !st.isFile()) return [];
        const lines = fs.readFileSync(auditPath, 'utf8').split(/\r?\n/).filter(Boolean);
        const out = [];
        for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
            try { out.push(JSON.parse(lines[i])); } catch { /* skip */ }
        }
        return out;
    } catch {
        return [];
    }
}

function upsertCustomRoutine(root, payload, env = process.env) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { status: 'rejected', reason: 'invalid_custom_routine_payload' };
    }
    const rawId = String(payload.id || '').trim();
    if (rawId && BUILTIN_PROTECTED_IDS.has(rawId)) {
        return { status: 'rejected', reason: 'cannot_modify_or_delete_builtin_routine', message: '系统内置任务不可修改或删除' };
    }
    const name = String(payload.name || '').trim().slice(0, 32);
    if (!name) return { status: 'rejected', reason: 'routine_name_required', message: '请输入任务名称' };
    if (rawId && !VALID_CUSTOM_ROUTINE_ID.test(rawId)) {
        return { status: 'rejected', reason: 'invalid_custom_routine_id' };
    }
    const cfg = readStudioConfig(root, env);
    const list = Array.isArray(cfg.custom_routines) ? [...cfg.custom_routines] : [];
    const nowIso = new Date().toISOString();
    const id = rawId || `custom_${crypto.randomBytes(4).toString('hex')}`;
    const existingIdx = list.findIndex(item => item.id === id);
    if (existingIdx < 0 && list.length >= 20) {
        return { status: 'rejected', reason: 'max_custom_routines_reached', message: '最多支持 20 个自定义任务' };
    }
    const prev = existingIdx >= 0 ? list[existingIdx] : null;
    const candidate = sanitizeCustomRoutine({
        id,
        name,
        enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : (prev ? prev.enabled : true),
        schedule_mode: payload.schedule_mode ?? prev?.schedule_mode ?? 'trading_day',
        weekdays: payload.weekdays ?? prev?.weekdays ?? [1, 2, 3, 4, 5],
        day_of_month: payload.day_of_month ?? prev?.day_of_month ?? 1,
        time: payload.time ?? prev?.time ?? '09:15',
        execution_mode: payload.execution_mode ?? prev?.execution_mode ?? 'temporary_contact',
        prompt_template: payload.prompt_template !== undefined ? payload.prompt_template : (prev?.prompt_template ?? DEFAULT_CUSTOM_ROUTINE_TEMPLATE),
        created_at: prev?.created_at || nowIso,
        updated_at: nowIso,
    });
    if (!candidate) return { status: 'rejected', reason: 'invalid_custom_routine_fields' };
    if (payload.time !== undefined && !VALID_HHMM.test(String(payload.time || '').trim())) {
        return { status: 'rejected', reason: 'invalid_custom_routine_time' };
    }
    if (existingIdx >= 0) list[existingIdx] = candidate;
    else list.push(candidate);
    const saved = saveStudioConfig(root, { custom_routines: list }, env);
    if (saved.status !== 'ok') return saved;
    return { status: 'ok', routine: candidate, config: saved.config };
}

function deleteCustomRoutine(root, jobId, env = process.env) {
    const id = String(jobId || '').trim();
    if (!id) return { status: 'rejected', reason: 'invalid_custom_routine_id' };
    if (BUILTIN_PROTECTED_IDS.has(id)) {
        return { status: 'rejected', reason: 'cannot_modify_or_delete_builtin_routine', message: '系统内置任务已锁定，不能删除' };
    }
    const cfg = readStudioConfig(root, env);
    const list = Array.isArray(cfg.custom_routines) ? cfg.custom_routines : [];
    const nextList = list.filter(item => item.id !== id);
    if (nextList.length === list.length) {
        return { status: 'not_found', reason: 'custom_routine_not_found' };
    }
    const saved = saveStudioConfig(root, { custom_routines: nextList }, env);
    if (saved.status !== 'ok') return saved;
    return { status: 'ok', deleted_id: id, config: saved.config };
}

module.exports = {
    STUDIO_CONFIG_FILE,
    CUSTOM_RULES_FILE,
    RISK_CONFIG_FILE,
    DEFAULT_PULSE_TEMPLATE,
    DEFAULT_CATALYST_TEMPLATE,
    DEFAULT_CUSTOM_ROUTINE_TEMPLATE,
    PULSE_SAFETY_FOOTER,
    CATALYST_SAFETY_FOOTER,
    ROUTINE_SAFETY_FOOTER,
    PROMPT_PRESETS,
    TEMPLATE_VARS,
    ROUTINE_TEMPLATE_FILES,
    DEFAULT_PATROL_TIMES,
    BUILTIN_ROUTINE_META,
    BUILTIN_PROTECTED_IDS,
    loadStockNameMap,
    resolveStockName,
    formatStockDisplay,
    sanitizeCustomRoutine,
    formatCustomScheduleText,
    renderCustomRoutinePrompt,
    upsertCustomRoutine,
    deleteCustomRoutine,
    maskWecomUserId,
    normalizeTimeList,
    loadDefaultRoutineTemplate,
    renderRoutinePrompt,
    redactStudioConfigForApi,
    readStudioConfig,
    saveStudioConfig,
    readCustomRules,
    upsertCustomRule,
    toggleCustomRule,
    deleteCustomRule,
    readRiskConfig,
    updateRiskConfig,
    discoverAvailableAgents,
    readRecentAudit,
    renderPromptTemplate,
    ensureSafetyFooter,
    recallActiveLessonsLocal,
};
