'use strict';

// Natural-day silent internal catalyst wakeup scheduler.
// Covers Mon-Sun (no weekend skip). Zero LLM calls when 0 items are due.
const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
const HHMM_RE = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;

function parseCheckTime(checkTime) {
    const raw = typeof checkTime === 'string' ? checkTime.trim() : '19:30';
    const match = HHMM_RE.exec(raw);
    if (!match) {
        return { text: '19:30', hour: 19, minute: 30 };
    }
    return { text: raw, hour: Number(match[1]), minute: Number(match[2]) };
}

function nextNaturalCheckDelay(nowMs, checkTime = '19:30') {
    const { hour, minute } = parseCheckTime(checkTime);
    const local = new Date(nowMs + CHINA_OFFSET_MS);
    const target = new Date(local.getTime());
    target.setUTCHours(hour, minute, 0, 0);
    if (target.getTime() <= local.getTime()) {
        target.setUTCDate(target.getUTCDate() + 1);
    }
    return Math.max(1000, target.getTime() - local.getTime());
}

function formatLessonLines(lessons) {
    if (!Array.isArray(lessons) || !lessons.length) {
        return '（当前无特定历史准则命中，请逐项对照正式披露原文与交易纪律）';
    }
    return lessons.map((l, i) => {
        const tag = l.kind === 'pinned_warning' ? '置顶警钟' : (l.stage === 'hardened' ? '已固化' : '常驻');
        const warn = l.demotion_warning ? ' [⚠️反例偏多]' : '';
        return `${i + 1}. [${tag}]${warn} ${l.title}：${l.rule_summary}`;
    }).join('\n');
}

function buildWakeupPrompt(items, reviewItems, targetDate, relevantLessonsText = '') {
    const catList = Array.isArray(items) ? items : [];
    const revList = Array.isArray(reviewItems) ? reviewItems : [];
    const lines = [
        `【内部静默内务｜晚间催化复核 & 错题自评｜${targetDate}】`,
        '这是 GuanLan 系统的内部投研工作提醒，不是用户交易提醒。',
        '纪律：单纯到期、到期自动结算与正常核销/延期/自评均严禁向用户发送邮件、企微或桌面提醒；只有发现重大新风险且触及正式计划变更/硬止损规则时，才走既有授权风控通道。',
    ];
    if (catList.length) {
        lines.push('', '一、请逐项通过公司/交易所正式披露原文核查以下待核催化（搜索摘要仅作线索，不得凭摘要核销）：');
        for (let i = 0; i < catList.length; i += 1) {
            const it = catList[i];
            const title = it.title ? it.title : '【待辨识：仅存旧计划日期，请先核实原假设】';
            const hyp = it.hypothesis ? ` | 原假设：${it.hypothesis}` : '';
            lines.push(
                `${i + 1}. ${it.name || it.symbol}(${it.symbol}) · position_id=${it.position_id} · catalyst_id=${it.catalyst_id} · 原到期日=${it.due_date} · ${title}${hyp}`
            );
        }
        lines.push(
            '核查完逐项调用 `GuanLan` 的 `catalyst_review` 落档：有原文 `action="resolve"`, `outcome="verified"`；尚未披露/无原文 `action="defer"` 保持 open；新事项 `action="upsert"` 独立建档。'
        );
    }
    if (revList.length) {
        lines.push('', `二、以下 ${revList.length} 项客观结果已结算/平仓归档，请诚实完成观澜自评（` + '`growth_archive`' + `）：`);
        for (let i = 0; i < revList.length; i += 1) {
            const r = revList[i];
            lines.push(
                `${i + 1}. [${r.priority_label || '待自评'}] ${r.symbol || '-'} · ${r.target_kind}:${r.target_id} · ${r.summary || ''}`
            );
        }
        lines.push(
            '请逐项调用 `growth_archive(action="evaluate", actor="agent", target_kind=..., target_id=..., process_score=1..5, quadrant=..., note=...)`；若对既有经验有独立正/反例印证，调用 `record_evidence`（绑定唯一 `evidence_id`）；形成新可检验假说则 `upsert_lesson(stage="trial")` 留档。'
        );
    }
    if (relevantLessonsText) {
        lines.push('', '核查与自评前必看历史准则/警钟：', relevantLessonsText);
    }
    return lines.join('\n');
}

function createCatalystScheduler({
    root = __dirname,
    worker,
    dispatchWakeup,
    stopWorker = () => {},
    agentName = '观澜',
    checkTime = '19:30',
    promptTemplate = null,
    enabled = true,
    startupDelayMs = 20000,
    wakeupGate = null,
    now = Date.now,
    schedule = setTimeout,
    cancel = clearTimeout,
    onError = () => {},
} = {}) {
    if (typeof worker !== 'function' || typeof dispatchWakeup !== 'function') {
        throw new TypeError('Invalid catalyst scheduler dependencies.');
    }
    const curRoot = root || __dirname;
    let curAgentName = agentName || '观澜';
    let curEnabled = enabled !== false;
    let curPromptTemplate = typeof promptTemplate === 'string' && promptTemplate.trim() ? promptTemplate : null;
    let parsedTime = parseCheckTime(checkTime);
    let started = false;
    let stopped = false;
    let running = false;
    let startedAtMs = null;
    let lastRun = null;
    let timer = null;
    let timerGeneration = 0;

    function clearTimer() {
        timerGeneration += 1;
        if (timer !== null) cancel(timer);
        timer = null;
    }

    function arm(delayMs) {
        if (stopped || !started) return;
        clearTimer();
        const generation = timerGeneration;
        const safeDelay = Math.max(1000, Math.floor(delayMs));
        timer = schedule(() => {
            if (stopped || generation !== timerGeneration) return;
            timer = null;
            void run();
        }, safeDelay);
        timer?.unref?.();
    }

    function nextDelayFromClaim(reply) {
        if (reply && typeof reply.retry_after_seconds === 'number' && reply.retry_after_seconds > 0) {
            return Math.min(reply.retry_after_seconds * 1000, nextNaturalCheckDelay(now(), parsedTime.text));
        }
        return nextNaturalCheckDelay(now(), parsedTime.text);
    }

    async function run() {
        if (stopped || !started || running) return;
        if (!curEnabled) {
            arm(nextNaturalCheckDelay(now(), parsedTime.text));
            return;
        }
        running = true;
        startedAtMs = now();
        let nextDelay = nextNaturalCheckDelay(now(), parsedTime.text);
        try {
            const claim = await worker({ op: 'claim_due', check_time: parsedTime.text });
            if (stopped) return;
            const catItems = Array.isArray(claim?.items) ? claim.items : [];
            const revItems = Array.isArray(claim?.review_items) ? claim.review_items : [];
            if (!claim || claim.status !== 'claimed' || (!catItems.length && !revItems.length)) {
                lastRun = {
                    at: new Date(now() + CHINA_OFFSET_MS).toISOString().slice(0, 19) + '+08:00',
                    job_id: 'catalyst',
                    status: 'skipped_empty',
                    summary: '今日 0 项到期催化 / 0 项待自评错题，0-Token 静默跳过',
                    duration_seconds: Math.max(0, Math.round((now() - startedAtMs) / 1000)),
                };
                nextDelay = nextDelayFromClaim(claim);
                return;
            }
            const { recallActiveLessonsLocal, renderPromptTemplate } = require('./studio_store.cjs');
            const claimedSyms = [...new Set(
                [...catItems, ...revItems]
                    .map(it => (typeof it?.symbol === 'string' ? it.symbol.trim() : ''))
                    .filter(s => /^[0-9]{6}$/.test(s))
            )];
            const recalled = recallActiveLessonsLocal(curRoot, {
                symbols: claimedSyms,
                scenario: catItems.length ? 'catalyst' : 'general',
                limit: 3,
            });
            const relevantLessonsText = formatLessonLines(recalled);
            let prompt;
            if (curPromptTemplate) {
                const dueLines = catItems.length
                    ? catItems.map((it, i) => {
                        const title = it.title ? it.title : '【待辨识：仅存旧计划日期，请先核实原假设】';
                        const hyp = it.hypothesis ? ` | 原假设：${it.hypothesis}` : '';
                        return `${i + 1}. ${it.name || it.symbol}(${it.symbol}) · position_id=${it.position_id} · catalyst_id=${it.catalyst_id} · 原到期日=${it.due_date} · ${title}${hyp}`;
                    }).join('\n')
                    : '（今日无到期催化事项）';
                const revLines = revItems.length
                    ? revItems.map((r, i) => `${i + 1}. [${r.priority_label || '待自评'}] ${r.symbol || '-'} · ${r.target_kind}:${r.target_id} · ${r.summary || ''}`).join('\n')
                    : '（今日无新结算待自评错题）';
                let effectiveTpl = curPromptTemplate;
                if (catItems.length && !effectiveTpl.includes('{{due_catalysts}}')) {
                    effectiveTpl += '\n\n【补充待核催化（共 {{items_count}} 项）】\n{{due_catalysts}}';
                }
                if (revItems.length && !effectiveTpl.includes('{{pending_reviews}}')) {
                    effectiveTpl += '\n\n【补充待自评错题（共 {{reviews_count}} 项）】\n{{pending_reviews}}';
                }
                prompt = renderPromptTemplate(effectiveTpl, {
                    agent_name: curAgentName,
                    target_date: claim.target_date || '',
                    items_count: catItems.length,
                    due_catalysts: dueLines,
                    reviews_count: revItems.length,
                    pending_reviews: revLines,
                    relevant_lessons: relevantLessonsText,
                }, 'catalyst');
            } else {
                prompt = buildWakeupPrompt(catItems, revItems, claim.target_date || '', relevantLessonsText);
            }
            try {
                const doDispatch = () => dispatchWakeup({
                    maid: 'GuanLan晚间静默内务',
                    agent_name: curAgentName,
                    temporary_contact: true,
                    prompt,
                });
                await (wakeupGate && typeof wakeupGate.runExclusive === 'function'
                    ? wakeupGate.runExclusive(doDispatch)
                    : doDispatch());
                await worker({
                    op: 'ack_due',
                    dispatch_id: claim.dispatch_id,
                    outcome: 'delivered',
                });
                lastRun = {
                    at: new Date(now() + CHINA_OFFSET_MS).toISOString().slice(0, 19) + '+08:00',
                    job_id: 'catalyst',
                    status: 'completed',
                    summary: `完成静默内务唤醒（催化 ${catItems.length} 项 / 待自评 ${revItems.length} 项）`,
                    duration_seconds: Math.max(0, Math.round((now() - startedAtMs) / 1000)),
                };
                nextDelay = nextDelayFromClaim(claim);
            } catch (err) {
                try { onError(err); } catch { /* diagnostics must not break scheduler */ }
                const summary = String(err?.message || err || 'dispatch_failed').slice(0, 240);
                lastRun = {
                    at: new Date(now() + CHINA_OFFSET_MS).toISOString().slice(0, 19) + '+08:00',
                    job_id: 'catalyst',
                    status: 'failed',
                    summary: `静默内务执行失败：${summary}`,
                    duration_seconds: Math.max(0, Math.round((now() - startedAtMs) / 1000)),
                };
                try {
                    const ack = await worker({
                        op: 'ack_due',
                        dispatch_id: claim.dispatch_id,
                        outcome: 'failed',
                        error_summary: summary,
                    });
                    nextDelay = nextDelayFromClaim(ack);
                } catch (ackErr) {
                    try { onError(ackErr); } catch { /* ignore */ }
                    nextDelay = Math.min(300000, nextNaturalCheckDelay(now(), parsedTime.text));
                }
            }
        } catch (err) {
            try { onError(err); } catch { /* diagnostics must not break scheduler */ }
            nextDelay = Math.min(300000, nextNaturalCheckDelay(now(), parsedTime.text));
        } finally {
            running = false;
            startedAtMs = null;
            if (!stopped && started) {
                arm(nextDelay);
            }
        }
    }

    function start() {
        if (started || stopped) return;
        started = true;
        arm(startupDelayMs);
    }

    function stop() {
        if (stopped) return;
        stopped = true;
        clearTimer();
        stopWorker();
    }

    function updateConfig(patch = {}) {
        if (!patch || typeof patch !== 'object') return;
        if (typeof patch.agentName === 'string' && patch.agentName.trim()) {
            curAgentName = patch.agentName.trim().slice(0, 32);
        }
        if (typeof patch.enabled === 'boolean') {
            curEnabled = patch.enabled;
        }
        if (typeof patch.checkTime === 'string' && patch.checkTime.trim()) {
            parsedTime = parseCheckTime(patch.checkTime.trim());
            if (started && !stopped && !running) {
                arm(nextNaturalCheckDelay(now(), parsedTime.text));
            }
        }
        if (patch.promptTemplate !== undefined) {
            curPromptTemplate = typeof patch.promptTemplate === 'string' && patch.promptTemplate.trim()
                ? patch.promptTemplate.slice(0, 4000)
                : null;
        }
    }

    return {
        start,
        stop,
        runNow: run,
        updateConfig,
        getStatus() {
            return {
                enabled: curEnabled,
                check_time: parsedTime.text,
                running,
                elapsed_seconds: running && startedAtMs ? Math.max(0, Math.round((now() - startedAtMs) / 1000)) : 0,
                last_run: lastRun,
            };
        },
        get checkTime() { return parsedTime.text; },
    };
}

module.exports = { createCatalystScheduler, nextNaturalCheckDelay, buildWakeupPrompt };
