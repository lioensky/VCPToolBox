'use strict';

/**
 * #41 GuanLan Terminal — Pure Read-Only Express Routes & Static UI Server
 *
 * Security & Architecture Guardrails:
 * 1. Zero mutations: ONLY GET (and OPTIONS for local CORS preflight) are accepted.
 *    Never writes any ledger/config file under Plugin/GuanLan/.
 * 2. Local-only static serving from Plugin/GuanLan/ui/ with path traversal guard.
 * 3. In-memory TTL cache + in-flight single-flight deduplication to protect upstream APIs.
 * 4. Strict parameter validation (:symbol must be 6 digits, month must be YYYY-MM).
 */

const fs = require('node:fs');
const path = require('node:path');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.cjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.map': 'application/json; charset=utf-8',
};

const VALID_SYMBOL = /^[0-9]{6}$/;
const VALID_MONTH = /^[0-9]{4}-[0-9]{2}$/;
const ALLOWED_ORIGINS = /^https?:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?$/i;

function safeReadJson(filePath, fallback = null) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const stat = fs.lstatSync(filePath);
        if (stat.isSymbolicLink() || !stat.isFile()) return fallback;
        const raw = fs.readFileSync(filePath, 'utf8');
        if (!raw.trim()) return fallback;
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
}

function safeReadJsonl(filePath) {
    const rows = [];
    let skipped = 0;
    try {
        if (!fs.existsSync(filePath)) return { rows, skipped, exists: false, mtime: null };
        const stat = fs.lstatSync(filePath);
        if (stat.isSymbolicLink() || !stat.isFile()) return { rows, skipped, exists: false, mtime: null };
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
            if (!line.trim()) continue;
            try {
                const parsed = JSON.parse(line);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    rows.push(parsed);
                } else {
                    skipped += 1;
                }
            } catch {
                skipped += 1;
            }
        }
        return { rows, skipped, exists: true, mtime: stat.mtime.toISOString() };
    } catch {
        return { rows, skipped, exists: false, mtime: null };
    }
}

function findLatestMarketFile(marketDir, prefix, suffix = '.json') {
    try {
        if (!fs.existsSync(marketDir)) return null;
        const files = fs.readdirSync(marketDir)
            .filter(name => name.startsWith(prefix) && name.endsWith(suffix))
            .sort();
        if (!files.length) return null;
        const latest = files[files.length - 1];
        return { name: latest, path: path.join(marketDir, latest) };
    } catch {
        return null;
    }
}

function num(v, fallback = null) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

function round(v, digits = 2) {
    if (!Number.isFinite(v)) return null;
    const f = 10 ** digits;
    return Math.round(v * f) / f;
}

function createSingleFlightCache({ maxEntries = 256, now = Date.now } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1
        || typeof now !== 'function') {
        throw new TypeError('Invalid cache configuration.');
    }
    const cache = new Map();
    const inflight = new Map();
    let generation = 0;

    function remember(key, value, ttlMs) {
        const stamp = now();
        for (const [id, entry] of cache) {
            if (entry.expiresAt <= stamp || entry.createdAt > stamp) cache.delete(id);
        }
        cache.delete(key);
        if (ttlMs <= 0 || value == null) return;
        cache.set(key, { value, createdAt: stamp, expiresAt: stamp + ttlMs });
        while (cache.size > maxEntries) {
            cache.delete(cache.keys().next().value);
        }
    }

    async function get(key, ttlMs, loader, { forceRefresh = false } = {}) {
        if (!Number.isFinite(ttlMs) || ttlMs < 0 || typeof loader !== 'function') {
            throw new TypeError('Invalid cache request.');
        }
        const stamp = now();
        const entry = cache.get(key);
        if (entry) {
            const ageMs = stamp - entry.createdAt;
            if (!forceRefresh && ageMs >= 0 && ageMs < ttlMs
                && entry.expiresAt > stamp) {
                cache.delete(key);
                cache.set(key, entry);
                return { data: entry.value, cached: true, ageMs };
            }
            cache.delete(key);
        }
        if (inflight.has(key)) {
            const value = await inflight.get(key);
            return { data: value, cached: false, deduped: true };
        }
        const stampGeneration = generation;
        const promise = Promise.resolve().then(() => loader());
        inflight.set(key, promise);
        try {
            const value = await promise;
            if (generation === stampGeneration && inflight.get(key) === promise) {
                remember(key, value, ttlMs);
            }
            return { data: value, cached: false, deduped: false };
        } finally {
            if (inflight.get(key) === promise) inflight.delete(key);
        }
    }

    function clear() {
        generation += 1;
        cache.clear();
        inflight.clear();
    }

    return { get, clear };
}

function unwrapToolResult(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    if (raw.status === 'success' && Object.prototype.hasOwnProperty.call(raw, 'result')) {
        return raw.result;
    }
    return raw;
}

function quoteNumber(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function extractQuotePrice(q) {
    if (!q || typeof q !== 'object' || q.error) return null;
    const price = quoteNumber(q['最新价'] ?? q.price ?? q.close ?? q.current);
    return price !== null && price > 0 ? price : null;
}

function extractQuotePct(q) {
    if (!q || typeof q !== 'object' || q.error) return null;
    return quoteNumber(q['涨跌幅'] ?? q.pct_chg ?? q.change_pct);
}

// Use the same completeness rule for overview, real and paper pages.
// A partial market value is not the value of the complete portfolio.
function summarizeValuation(positions) {
    let known = 0;
    let cost = 0;
    const missing = [];
    for (const p of positions) {
        if (Number.isFinite(p.market_value)) known += p.market_value;
        else missing.push(p.symbol);
        cost += p.cost_value;
    }
    const complete = missing.length === 0;
    return {
        valuation_complete: complete,
        quotes_complete: complete,
        missing_quotes: missing,
        known_market_value: round(known, 2),
        market_value: complete ? round(known, 2) : null,
        cost_value: round(cost, 2),
        unrealized_pnl: complete ? round(known - cost, 2) : null,
    };
}

function toSinaSymbol(code) {
    const s = String(code || '').trim();
    if (/^(sh|sz|bj)[0-9]{6}$/i.test(s)) return s.toLowerCase();
    if (/^[0-9]{6}$/.test(s)) {
        if (s.startsWith('6') || s.startsWith('5')) return `sh${s}`;
        if (s.startsWith('4') || s.startsWith('8') || s.startsWith('9')) return `bj${s}`;
        return `sz${s}`;
    }
    return null;
}

async function fetchSinaQuotesDirect(codes) {
    const pairs = [];
    for (const c of codes) {
        const sina = toSinaSymbol(c);
        if (sina) pairs.push({ orig: c, sina });
    }
    if (!pairs.length) return {};
    const listStr = [...new Set(pairs.map(p => p.sina))].join(',');
    const resp = await fetch(`https://hq.sinajs.cn/list=${listStr}`, {
        headers: { Referer: 'https://finance.sina.com.cn', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(6000),
    });
    if (!resp.ok) return {};
    const buf = await resp.arrayBuffer();
    let text;
    try { text = new TextDecoder('gbk').decode(buf); }
    catch { text = Buffer.from(buf).toString('utf8'); }

    const bySina = {};
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/var hq_str_([a-z0-9]+)="([^"]*)"/i);
        if (!m || !m[2]) continue;
        const fields = m[2].split(',');
        if (fields.length < 32) continue;
        const name = fields[0];
        const open = num(fields[1]);
        const preClose = num(fields[2]);
        const price = num(fields[3]);
        const high = num(fields[4]);
        const low = num(fields[5]);
        const vol = num(fields[8]);
        const amount = num(fields[9]);
        const dateStr = fields[30] || '';
        const timeStr = fields[31] || '';
        const effPrice = price && price > 0 ? price : preClose;
        const pct = effPrice != null && preClose && preClose > 0
            ? round((effPrice / preClose - 1) * 100, 2) : null;
        bySina[m[1].toLowerCase()] = {
            name,
            price: effPrice,
            open,
            pre_close: preClose,
            high,
            low,
            volume: vol,
            amount,
            pct_chg: pct,
            timestamp: `${dateStr} ${timeStr}`.trim(),
            source: 'sina_direct',
        };
    }
    const out = {};
    for (const p of pairs) {
        if (bySina[p.sina]) {
            out[p.orig] = bySina[p.sina];
            out[p.sina] = bySina[p.sina];
        }
    }
    return out;
}

async function fetchSinaKlineDirect(symbol, days = 120) {
    const sina = toSinaSymbol(symbol);
    if (!sina) return null;
    const url = `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketData.getKLineData?symbol=${sina}&scale=240&ma=no&datalen=${days}`;
    const resp = await fetch(url, {
        headers: { Referer: 'https://finance.sina.com.cn', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(7000),
    });
    if (!resp.ok) return null;
    const arr = await resp.json();
    if (!Array.isArray(arr) || !arr.length) return null;

    const bars = arr.map(r => ({
        time: String(r.day || '').slice(0, 10),
        open: num(r.open),
        high: num(r.high),
        low: num(r.low),
        close: num(r.close),
        volume: num(r.volume, 0),
    })).filter(b => b.time && b.close != null);

    const closes = bars.map(b => b.close);
    const ma = (idx, w) => {
        if (idx + 1 < w) return null;
        let s = 0;
        for (let j = idx - w + 1; j <= idx; j++) s += closes[j];
        return round(s / w, 2);
    };
    for (let i = 0; i < bars.length; i++) {
        bars[i].ma5 = ma(i, 5);
        bars[i].ma10 = ma(i, 10);
        bars[i].ma20 = ma(i, 20);
        bars[i].ma60 = ma(i, 60);
        if (i >= 19) {
            const mean = bars[i].ma20;
            let v = 0;
            for (let j = i - 19; j <= i; j++) v += (closes[j] - mean) ** 2;
            const std = Math.sqrt(v / 20);
            bars[i].boll_mid = mean;
            bars[i].boll_up = round(mean + 2 * std, 2);
            bars[i].boll_dn = round(mean - 2 * std, 2);
        }
    }

    const last = bars[bars.length - 1];
    let rsi6 = null;
    if (closes.length >= 7) {
        let g = 0;
        let l = 0;
        for (let i = 1; i <= 6; i++) {
            const diff = closes[i] - closes[i - 1];
            if (diff > 0) g += diff;
            else l += -diff;
        }
        let avgGain = g / 6;
        let avgLoss = l / 6;
        const calcRsiVal = (ag, al) => {
            if (ag === 0 && al === 0) return null;
            if (al === 0) return 100;
            if (ag === 0) return 0;
            return round(100 - 100 / (1 + ag / al), 1);
        };
        bars[6].rsi6 = calcRsiVal(avgGain, avgLoss);
        for (let i = 7; i < closes.length; i++) {
            const diff = closes[i] - closes[i - 1];
            const gain = diff > 0 ? diff : 0;
            const loss = diff < 0 ? -diff : 0;
            avgGain = (avgGain * 5 + gain) / 6;
            avgLoss = (avgLoss * 5 + loss) / 6;
            bars[i].rsi6 = calcRsiVal(avgGain, avgLoss);
        }
        rsi6 = bars[bars.length - 1].rsi6 ?? null;
    }
    let volRatio = null;
    if (bars.length >= 6 && Number.isFinite(last.volume) && last.volume >= 0) {
        let vSum = 0;
        let vCnt = 0;
        for (let i = bars.length - 6; i < bars.length - 1; i++) {
            if (Number.isFinite(bars[i].volume) && bars[i].volume > 0) {
                vSum += bars[i].volume;
                vCnt += 1;
            }
        }
        if (vCnt > 0 && vSum > 0) {
            volRatio = round(last.volume / (vSum / vCnt), 2);
        }
    }
    let ampPct = null;
    if (bars.length >= 2) {
        const prev = bars[bars.length - 2];
        if (Number.isFinite(last.high) && Number.isFinite(last.low)
            && Number.isFinite(prev.close) && prev.close > 0) {
            ampPct = round(((last.high - last.low) / prev.close) * 100, 2);
        }
    }
    let atr14 = null;
    if (bars.length >= 15) {
        let trSum = 0;
        for (let i = bars.length - 14; i < bars.length; i++) {
            const b = bars[i];
            const pc = bars[i - 1].close;
            const tr = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
            trSum += tr;
        }
        atr14 = round(trSum / 14, 2);
    }
    const bias20 = last.ma20 ? round((last.close / last.ma20 - 1) * 100, 2) : null;
    let align = '交叉缠绕';
    if (last.ma5 && last.ma20 && last.ma60) {
        if (last.ma5 > last.ma20 && last.ma20 > last.ma60) align = '多头排列';
        else if (last.ma5 < last.ma20 && last.ma20 < last.ma60) align = '空头排列';
    }
    return {
        symbol,
        source: 'sina_direct',
        indicators: {
            '收盘': last.close,
            MA5: last.ma5,
            MA10: last.ma10,
            MA20: last.ma20,
            MA60: last.ma60,
            RSI: rsi6,
            RSI6: rsi6,
            ATR: atr14,
            BIAS20: bias20,
            VOL_RATIO: volRatio,
            AMP_PCT: ampPct,
            'BOLL上': last.boll_up,
            'BOLL中': last.boll_mid,
            'BOLL下': last.boll_dn,
        },
        summary: { '均线排列': align },
        bars,
    };
}

function latestConfirmedPlansByPosition(planRows, asOf = Date.now()) {
    const byPos = new Map();
    for (const row of planRows) {
        if (!row || row.state !== 'confirmed'
            || (row.domain && row.domain !== 'real')) continue;
        const pid = row.position_id;
        const ver = row.version;
        if (typeof pid !== 'string' || !pid.trim()
            || !Number.isSafeInteger(ver) || ver < 1) continue;
        const effective = row.effective_at ?? row.confirmed_at;
        if (effective != null) {
            if (typeof effective !== 'string'
                || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(effective)) continue;
            const stamp = Date.parse(effective);
            if (!Number.isFinite(stamp) || stamp > asOf) continue;
        }
        const prev = byPos.get(pid);
        if (!prev || ver > prev.version) byPos.set(pid, row);
    }
    return { byPos };
}

function foldCatalystReviewsByPosition(rows) {
    const byPos = new Map();
    if (!Array.isArray(rows)) return byPos;
    for (const ev of rows) {
        if (!ev || (ev.domain && ev.domain !== 'real')) continue;
        const pid = ev.position_id;
        const cid = ev.catalyst_id;
        const state = ev.state;
        if (typeof pid !== 'string' || !pid || typeof cid !== 'string' || !cid
            || !['open', 'verified', 'cancelled'].includes(state)) continue;
        if (!byPos.has(pid)) byPos.set(pid, new Map());
        const bucket = byPos.get(pid);
        const prev = bucket.get(cid);
        bucket.set(cid, {
            ...(prev || {}),
            catalyst_id: cid,
            due_date: ev.due_date ?? prev?.due_date ?? null,
            legacy_plan_date: ev.legacy_plan_date ?? prev?.legacy_plan_date ?? null,
            next_check_date: state === 'open' ? (Object.hasOwn(ev, 'next_check_date') ? ev.next_check_date : (prev?.next_check_date ?? null)) : null,
            state,
            title: ev.title ?? prev?.title ?? null,
            note: ev.note ?? prev?.note ?? null,
        });
    }
    return byPos;
}

function summarizeCatalystsForView(pos, plan, catalystRows, todayChinaIso) {
    const planDate = (plan && typeof plan.catalyst_review_date === 'string'
        && plan.catalyst_review_date.trim()) ? plan.catalyst_review_date.trim() : null;
    if (!Array.isArray(catalystRows) || !catalystRows.length || !pos?.position_id) {
        const legacyDue = Boolean(planDate && planDate <= todayChinaIso);
        return {
            catalystReviewDate: planDate,
            catalystDue: legacyDue,
            catalystOpenCount: planDate ? 1 : 0,
            openCatalysts: planDate ? [{
                catalyst_id: 'legacy_plan',
                title: '退出计划约定复核日',
                due_date: planDate,
                next_check_date: null,
                is_due: legacyDue,
                note: null,
            }] : [],
        };
    }
    const byPos = foldCatalystReviewsByPosition(catalystRows);
    const items = byPos.has(pos.position_id) ? [...byPos.get(pos.position_id).values()] : [];
    const matchesDate = (rec, d) => rec.due_date === d || rec.catalyst_id === `legacy_plan_date:${d}` || rec.legacy_plan_date === d;
    if (planDate && !items.some(r => matchesDate(r, planDate))) {
        items.push({ catalyst_id: `legacy_plan_date:${planDate}`, title: '退出计划约定复核日', due_date: planDate, next_check_date: null, state: 'open', note: null });
    }
    const openItems = items.filter(r => r.state === 'open');
    const isDueItem = r => {
        if (!r.due_date || todayChinaIso < r.due_date) return false;
        return !r.next_check_date || todayChinaIso >= r.next_check_date;
    };
    const dueItems = openItems.filter(isDueItem);
    const openDates = openItems.map(r => r.due_date).filter(Boolean).sort();
    const summaryDate = openDates.length ? openDates[0] : (planDate && items.some(r => matchesDate(r, planDate) && r.state !== 'open') ? null : planDate);
    const openCatalysts = openItems
        .slice()
        .sort((a, b) => String(a.due_date || '9999').localeCompare(String(b.due_date || '9999')))
        .map(r => ({
            catalyst_id: r.catalyst_id,
            title: r.title || '待核催化事项',
            due_date: r.due_date || null,
            next_check_date: r.next_check_date || null,
            is_due: isDueItem(r),
            note: r.note || null,
        }));
    return {
        catalystReviewDate: summaryDate,
        catalystDue: dueItems.length > 0,
        catalystOpenCount: openItems.length,
        openCatalysts,
    };
}

function computePositionView(pos, quote, plan, catalystRows = null) {
    const shares = num(pos.shares, 0);
    const cost = num(pos.cost, 0);
    const livePrice = extractQuotePrice(quote);
    const pctChg = extractQuotePct(quote);
    const ledgerStopLoss = quoteNumber(pos.stop_loss);
    const ledgerTarget = quoteNumber(pos.target);
    const stopLoss = quoteNumber(plan?.hard_stop ?? pos.stop_loss);
    const target = quoteNumber(plan?.target ?? pos.target);
    const structurePrice = quoteNumber(plan?.structure_price);
    const todayChinaIso = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const { catalystReviewDate, catalystDue, catalystOpenCount, openCatalysts } = summarizeCatalystsForView(pos, plan, catalystRows, todayChinaIso);
    const marketValue = livePrice !== null && shares > 0
        ? round(shares * livePrice, 2) : null;
    const hasBasis = Object.prototype.hasOwnProperty.call(pos, 'cost_basis_cents');
    const costValue = hasBasis
        ? pos.cost_basis_cents / 100
        : (shares > 0 && cost > 0 ? round(shares * cost, 2) : 0);
    const pnl = marketValue !== null && costValue > 0
        ? round(marketValue - costValue, 2) : null;
    const pnlPct = marketValue !== null && costValue > 0
        ? round((marketValue / costValue - 1) * 100, 2)
        : null;
    const distToStopPct = livePrice != null && stopLoss != null && stopLoss > 0
        ? round((livePrice / stopLoss - 1) * 100, 2)
        : null;
    const distToTargetPct = livePrice != null && target != null && target > 0
        ? round((livePrice / target - 1) * 100, 2)
        : null;

    let rangeProgress = null;
    if (livePrice != null && stopLoss != null && target != null && target > stopLoss) {
        rangeProgress = round(((livePrice - stopLoss) / (target - stopLoss)) * 100, 1);
    }

    let alertState = 'normal';
    if (livePrice === null) alertState = 'quote_missing';
    else if (distToStopPct != null && distToStopPct <= 3) alertState = 'near_stop';
    else if (distToTargetPct != null && distToTargetPct >= -5) alertState = 'near_target';

    const resolvedName = (pos.name && !/^[0-9]{6}$/.test(String(pos.name).trim()))
        ? pos.name
        : (quote?.name || quote?.['名称'] || pos.name || pos.symbol);

    return {
        ...pos,
        name: resolvedName,
        live_price: livePrice,
        quote_available: livePrice !== null,
        pct_chg: livePrice !== null ? pctChg : null,
        quote_time: quote?.['时间戳'] || quote?.timestamp || null,
        quote_source: quote?.source || null,
        market_value: marketValue,
        cost_value: costValue,
        basis_source: pos.basis_source || 'legacy_unit_estimate_v1',
        unrealized_pnl: pnl,
        unrealized_pnl_pct: pnlPct,
        effective_stop: stopLoss,
        effective_target: target,
        ledger_stop_loss: ledgerStopLoss,
        ledger_target: ledgerTarget,
        structure_price: structurePrice,
        catalyst_review_date: catalystReviewDate,
        catalyst_due: catalystDue,
        catalyst_open_count: catalystOpenCount,
        open_catalysts: openCatalysts,
        dist_to_stop_pct: distToStopPct,
        dist_to_target_pct: distToTargetPct,
        range_progress_pct: rangeProgress,
        alert_state: alertState,
        exit_plan: plan || null,
    };
}

function createGuanLanRouter({ root, callTool, cache = createSingleFlightCache(), getPulseStatus = null, getPulseQuotes = null, applyStudioConfig = null, invalidatePulseTargets = null, getRoutineStatus = null, runRoutineNow = null }) {
    const uiDir = path.resolve(root, 'ui');
    const marketDir = path.join(root, 'market_data');

    async function safeCall(cacheKey, ttlMs, args, { forceRefresh = false } = {}) {
        if (typeof callTool !== 'function') {
            return { ok: false, error: 'tool_dispatcher_unavailable', data: null };
        }
        try {
            const res = await cache.get(
                cacheKey,
                ttlMs,
                async () => unwrapToolResult(await callTool(args)),
                { forceRefresh }
            );
            return { ok: true, data: res.data, cached: Boolean(res.cached) };
        } catch (err) {
            return { ok: false, error: err?.message || 'tool_call_failed', data: null };
        }
    }

    async function fetchBatchQuotes(symbols, { forceRefresh = false } = {}) {
        const uniq = [...new Set(symbols.filter(
            s => typeof s === 'string' && VALID_SYMBOL.test(s)))].sort();
        if (!uniq.length) return {};
        const map = {};
        if (!forceRefresh && typeof getPulseQuotes === 'function') {
            try {
                const snap = getPulseQuotes(uniq);
                if (snap && typeof snap === 'object') {
                    return snap;
                }
            } catch { /* fall through to direct HTTP */ }
        }
        const key = `quotes_direct:${uniq.join(',')}`;
        function usable(item, symbol) {
            if (!item || typeof item !== 'object' || Array.isArray(item)
                || extractQuotePrice(item) === null) return false;
            for (const field of ['代码', 'symbol']) {
                const identity = item[field];
                if (identity !== undefined && identity !== null && identity !== symbol)
                    return false;
            }
            return true;
        }
        try {
            const direct = await cache.get(key, 15000,
                () => fetchSinaQuotesDirect(uniq), { forceRefresh });
            const quotes = direct?.data;
            if (quotes && typeof quotes === 'object' && !Array.isArray(quotes)) {
                for (const symbol of uniq) {
                    if (Object.prototype.hasOwnProperty.call(quotes, symbol)
                        && usable(quotes[symbol], symbol)) {
                        map[symbol] = quotes[symbol];
                    }
                }
            }
        } catch { /* Missing symbols are handled by the public quote adapter. */ }
        const missing = uniq.filter(symbol =>
            !Object.prototype.hasOwnProperty.call(map, symbol));
        if (!missing.length) return map;
        const result = await safeCall(
            `quotes_tool:${missing.join(',')}`,
            20000,
            { command: 'batch_quotes', symbols: missing.join(',') },
            { forceRefresh }
        );
        const data = result?.data;
        if (!result?.ok || !data || data.error
            || ['error', 'unavailable', 'blocked'].includes(data.status)) return map;
        const wanted = new Set(missing);
        const seen = new Set();
        const conflicts = new Set();
        const candidates = new Map();
        function accept(symbol, item) {
            if (typeof symbol !== 'string' || !wanted.has(symbol)) return;
            if (seen.has(symbol)) {
                conflicts.add(symbol);
                return;
            }
            seen.add(symbol);
            if (usable(item, symbol)) candidates.set(symbol, item);
        }
        if (Array.isArray(data) || Array.isArray(data.stocks)) {
            const rows = Array.isArray(data) ? data : data.stocks;
            if (!Array.isArray(data) && data.count !== undefined
                && (!Number.isSafeInteger(data.count) || data.count !== rows.length)) {
                return map;
            }
            for (const item of rows) {
                accept(item?.['代码'] ?? item?.symbol, item);
            }
        } else if (typeof data === 'object') {
            for (const symbol of missing) {
                if (Object.prototype.hasOwnProperty.call(data, symbol))
                    accept(symbol, data[symbol]);
            }
        }
        for (const [symbol, item] of candidates) {
            if (!conflicts.has(symbol)) map[symbol] = item;
        }
        return map;
    }

    async function fetchIndicesFast({ forceRefresh = false } = {}) {
        const idxCodes = ['sh000300', 'sh000001', 'sz399001', 'sz399006'];
        try {
            const res = await cache.get('indices_direct', 15000, () => fetchSinaQuotesDirect(idxCodes), { forceRefresh });
            const map = res.data || {};
            const items = idxCodes.filter(c => map[c]).map(c => ({
                code: c,
                name: map[c].name,
                price: map[c].price,
                pct_chg: map[c].pct_chg,
                timestamp: map[c].timestamp,
            }));
            if (items.length) return { indices: items, source: 'sina_direct' };
        } catch { /* fallback */ }
        const r = await safeCall('index_realtime', 20000, { command: 'index_realtime' }, { forceRefresh });
        return r.data || null;
    }

    function calibrationView(account) {
        // Independent prior balance annotations, not deposits or investment PnL.
        if (!account || typeof account !== 'object') return null;
        if (!Object.prototype.hasOwnProperty.call(account, 'balance_calibrations_v1')) {
            return 0;
        }
        const rows = account.balance_calibrations_v1;
        if (!Array.isArray(rows)) return null;
        const seen = new Set();
        const refs = new Set();
        const identities = new Set();
        let total = 0;
        const asCents = value => {
            if (typeof value !== 'string' || !/^-?\d+\.\d{2}$/.test(value)) return null;
            const n = Number(value.replace('.', ''));
            return Number.isSafeInteger(n) ? n : null;
        };
        const { createHash } = require('node:crypto');
        const { isDeepStrictEqual } = require('node:util');
        for (const row of rows) {
            const arg = row?.arguments;
            if (!arg || typeof arg !== 'object' || Array.isArray(arg)
                || arg.confirm !== true || arg.event_type !== 'balance_calibration'
                || !Number.isSafeInteger(row.delta_cents) || row.delta_cents === 0
                || typeof arg.request_id !== 'string'
                || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(arg.request_id)
                || typeof arg.evidence_ref !== 'string' || !arg.evidence_ref.trim()
                || typeof arg.note !== 'string' || !arg.note.trim()
                || typeof arg.effective_date !== 'string'
                || !/^\d{4}-\d{2}-\d{2}$/.test(arg.effective_date)) return null;
            const stamp = Date.parse(row.recorded_at);
            const day = Date.parse(arg.effective_date + 'T00:00:00+08:00');
            if (!Number.isFinite(stamp) || !Number.isFinite(day)
                || stamp > Date.now() || stamp < day) return null;
            const before = asCents(arg.cash_before);
            const after = asCents(arg.cash_after);
            const expected = asCents(arg.expected_cash);
            if (before === null || after === null || expected === null
                || after - before !== row.delta_cents) return null;
            const identity = JSON.stringify([arg.effective_date, arg.cash_before, arg.cash_after]);
            if (seen.has(arg.request_id) || refs.has(arg.evidence_ref)
                || identities.has(identity)) return null;
            seen.add(arg.request_id);
            refs.add(arg.evidence_ref);
            identities.add(identity);
            const receipt = account._booking_receipts_v1?.[arg.request_id];
            const canonicalArgs = Object.fromEntries(
                Object.keys(arg).sort().map(key => [key, arg[key]]));
            const fingerprint = createHash('sha256').update(JSON.stringify({
                arguments: canonicalArgs, operation: 'balance_calibration_v1',
            }), 'utf8').digest('hex');
            if (!receipt || receipt.digest !== fingerprint
                || receipt.result?.status !== 'recorded'
                || receipt.result?.cash_changed !== false
                || receipt.result?.capital_changed !== false
                || !isDeepStrictEqual(receipt.result?.event, row)) return null;
            total += row.delta_cents;
            if (!Number.isSafeInteger(total)) return null;
        }
        return total / 100;
    }

    function readCoreSnapshot(paper = false) {
        const prefix = paper ? 'paper_' : '';
        const journal = path.join(root, paper
            ? '.ledger-recovery.json' : '.real-ledger-recovery.json');
        const accountPath = path.join(root, `${prefix}account.json`);
        const positionsPath = path.join(root, `${prefix}positions.json`);
        const unavailable = reason => ({
            ledger_status: 'unavailable', ledger_reason: reason,
            account: null, active: [], closed: [], updated: null,
        });
        function signature(file) {
            const s = fs.lstatSync(file, { bigint: true });
            if (s.isSymbolicLink() || !s.isFile()) throw new Error('invalid file');
            return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
        }
        try {
            if (fs.existsSync(journal)) return unavailable('transaction_pending');
            const beforeAccount = signature(accountPath);
            const beforePositions = signature(positionsPath);
            const tradePath = path.join(root, 'paper_trades.jsonl');
            const tradeSignature = () => fs.existsSync(tradePath) ? signature(tradePath) : null;
            const beforeTrades = paper ? tradeSignature() : null;
            const tradeSnapshot = paper ? safeReadJsonl(tradePath) : null;
            const account = safeReadJson(accountPath, null);
            const posFile = safeReadJson(positionsPath, null);
            if (fs.existsSync(journal)
                || beforeAccount !== signature(accountPath)
                || beforePositions !== signature(positionsPath)
                || (paper && beforeTrades !== tradeSignature())
                || fs.existsSync(journal)) {
                return unavailable('snapshot_changed');
            }
            const capital = paper ? account?.paper_capital : account?.total_capital;
            if (!account || typeof account !== 'object' || Array.isArray(account)
                || !Number.isFinite(account.available_cash)
                || !Number.isFinite(capital) || capital < 0) {
                return unavailable('account_invalid_or_missing');
            }
            if (!posFile || !Array.isArray(posFile.positions)) {
                return unavailable('positions_invalid_or_missing');
            }
            const active = [];
            const closed = [];
            for (const p of posFile.positions) {
                if (!p || typeof p !== 'object' || Array.isArray(p)
                    || !['active', 'closed'].includes(p.status)) {
                    return unavailable('position_status_invalid');
                }
                const resolvedName = require('./studio_store.cjs').resolveStockName(root, p.symbol, p.name);
                const enrichedPos = resolvedName ? { ...p, name: resolvedName } : p;
                if (p.status === 'closed') {
                    closed.push(enrichedPos);
                    continue;
                }
                if (typeof p.symbol !== 'string' || !VALID_SYMBOL.test(p.symbol)
                    || !Number.isSafeInteger(p.shares) || p.shares <= 0
                    || !Number.isFinite(p.cost) || p.cost <= 0) {
                    return unavailable('active_position_invalid');
                }
                const hasCents = Object.prototype.hasOwnProperty.call(p, 'cost_basis_cents');
                const hasSource = Object.prototype.hasOwnProperty.call(p, 'basis_source');
                if (hasCents !== hasSource || (hasCents && (
                    !Number.isSafeInteger(p.cost_basis_cents)
                    || p.cost_basis_cents <= 0
                    || !['cash_debits_v1', 'legacy_unit_estimate_v1'].includes(p.basis_source)
                ))) {
                    return unavailable('active_position_basis_invalid');
                }
                active.push(enrichedPos);
            }
            return {
                ledger_status: 'ok', ledger_reason: null,
                account, active, closed,
                ...(paper ? {
                    trades: tradeSnapshot.rows,
                    trade_source_status: tradeSnapshot.skipped ? 'partial'
                        : (tradeSnapshot.exists ? 'ok' : 'missing'),
                } : {}),
                updated: posFile.updated || account.updated || null,
                positions_updated: typeof posFile.updated === 'string' ? posFile.updated : null,
                account_updated: typeof account.updated === 'string' ? account.updated : null,
            };
        } catch {
            return unavailable('ledger_read_unavailable');
        }
    }

    function readRealSnapshot() {
        const core = readCoreSnapshot(false);
        if (core.ledger_status !== 'ok') {
            return { ...core, plans: [], lifecycle: [] };
        }
        const plans = safeReadJsonl(path.join(root, 'real_exit_plans.jsonl'));
        const lifecycle = safeReadJsonl(path.join(root, 'real_lifecycle.jsonl'));
        const catalysts = safeReadJsonl(path.join(root, 'catalyst_reviews.jsonl'));
        return {
            ...core,
            plans: plans.skipped ? [] : plans.rows,
            plan_source_status: plans.skipped ? 'invalid' : (plans.exists ? 'ok' : 'missing'),
            catalysts: catalysts.skipped ? [] : catalysts.rows,
            lifecycle: lifecycle.rows,
            lifecycle_skipped: lifecycle.skipped,
        };
    }

    function readPaperSnapshot() {
        const core = readCoreSnapshot(true);
        if (core.ledger_status !== 'ok') return { ...core, trades: [] };
        return core;
    }

    function unavailableAccount(snapshot) {
        return {
            ledger_status: 'unavailable',
            ledger_reason: snapshot.ledger_reason,
            valuation_complete: false, quotes_complete: false,
            missing_quotes: [], known_market_value: null,
            market_value: null, cost_value: null, available_cash: null,
            total_capital: null, paper_capital: null,
            total_assets: null, unrealized_pnl: null, realized_pnl: null,
            total_pnl: null, total_pnl_pct: null, utilization_pct: null,
            active_count: null, updated: null,
        };
    }

    function unavailablePortfolio(snapshot) {
        return {
            status: 'unavailable', ledger_status: 'unavailable',
            reason: snapshot.ledger_reason, as_of: new Date().toISOString(),
            account: unavailableAccount(snapshot),
            positions: [], groups: [], equity_curve: [], lifecycle: [],
            closed_count: null, recent_closed: [],
        };
    }

    function matchingPlan(position, byPos) {
        if (!position || typeof position.position_id !== 'string'
            || !position.position_id.trim()) return null;
        const plan = byPos.get(position.position_id);
        if (!plan || plan.symbol !== position.symbol
            || (plan.domain && plan.domain !== 'real')) return null;
        if (plan.effective_at != null) {
            const stamp = Date.parse(plan.effective_at);
            if (!Number.isFinite(stamp) || stamp > Date.now()) return null;
        }
        return plan;
    }

    function readLastScanHealth() {
        const data = safeReadJson(path.join(root, 'logs', 'last_scan_health.json'), null);
        return (data && typeof data === 'object' && !Array.isArray(data)) ? data : null;
    }

    function readPulseHealth() {
        if (typeof getPulseStatus === 'function') {
            try {
                const st = getPulseStatus();
                if (st && typeof st === 'object') return st;
            } catch { /* fallback to file */ }
        }
        const file = safeReadJson(path.join(root, 'logs', 'pulse_heartbeat.json'), null);
        if (file && typeof file === 'object' && !Array.isArray(file)) return file;
        return { enabled: false, mode: 'disabled' };
    }

    async function handleOverview(req) {
        const forceRefresh = req.query?.refresh === '1';
        const real = readRealSnapshot();
        const paper = readPaperSnapshot();
        const allActiveSyms = [
            ...real.active.map(p => p.symbol),
            ...paper.active.map(p => p.symbol),
        ];

        const [idxData, mktRes, scRes, quotes] = await Promise.all([
            fetchIndicesFast({ forceRefresh }),
            safeCall('market_check', 180000, { command: 'market_check' }, { forceRefresh }),
            safeCall('self_check', 300000, { command: 'self_check' }, { forceRefresh }),
            fetchBatchQuotes(allActiveSyms, { forceRefresh }),
        ]);
        const idxRes = { data: idxData };

        const realVal = summarizeValuation(real.active.map(p =>
            computePositionView(p, quotes[p.symbol], null)));
        const realCash = quoteNumber(real.account?.available_cash);
        const realTotalCap = quoteNumber(real.account?.total_capital);
        const realTotalAssets = realCash !== null && realVal.valuation_complete
            ? round(realCash + realVal.market_value, 2) : null;
        const realAdjustment = calibrationView(real.account);
        const realTotalPnl = realTotalAssets !== null && realTotalCap > 0
            && realAdjustment !== null
            ? round(realTotalAssets - realTotalCap - realAdjustment, 2) : null;

        const paperVal = summarizeValuation(paper.active.map(p =>
            computePositionView(p, quotes[p.symbol], null)));
        const paperCash = quoteNumber(paper.account?.available_cash);
        const paperCap = quoteNumber(paper.account?.paper_capital);
        const paperTotalAssets = paperCash !== null && paperVal.valuation_complete
            ? round(paperCash + paperVal.market_value, 2) : null;
        const paperUtilizationPct = paperCash !== null && paperCap > 0
            ? round(((paperCap - paperCash) / paperCap) * 100, 1) : null;

        const latestLeftRef = findLatestMarketFile(marketDir, 'left_pool_');
        const leftJson = latestLeftRef ? safeReadJson(latestLeftRef.path, null) : null;
        const leftMeta = leftJson?._meta || {};
        const leftPoolSummary = leftJson ? {
            trade_date: leftMeta.trade_date || null,
            short_rebound_count: num(leftMeta.short_rebound_count ?? leftJson?.short_rebound?.length, 0),
            quality_mispriced_count: num(leftMeta.quality_mispriced_count ?? leftJson?.quality_mispriced?.length, 0),
            total: num(leftMeta.total ?? leftJson?.items?.length, 0),
            valuation_basis: leftMeta.valuation_basis || null,
        } : null;

        const latestFinalRef = findLatestMarketFile(marketDir, 'final_pool_');
        const finalJson = latestFinalRef ? safeReadJson(latestFinalRef.path, null) : null;
        const finalMeta = finalJson?._meta || finalJson?.meta || {};
        const finalPoolSummary = finalJson ? {
            trade_date: finalMeta.trade_date || null,
            count: num(finalMeta.final ?? finalJson?.items?.length, 0),
            l1: num(finalMeta.l1, 0),
        } : null;

        const mktTrend = mktRes.data?.trend || '';
        const activeBattlefield = mktTrend === '空头排列'
            ? '空头严停新 · 主攻左侧双轨'
            : (mktTrend === '多头排列'
                ? '趋势轨(RSI6≤60) + 左侧双轨并行'
                : '震荡精挑 · 严守RSI6≤60 + 左侧双轨');

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            indices: idxRes.data || null,
            market: mktRes.data || null,
            market_breadth: mktRes.data?.market_breadth || null,
            left_pool_summary: leftPoolSummary,
            final_pool_summary: finalPoolSummary,
            strategy_policy: {
                rsi6_cap: 60,
                bear_trend_policy: 'stop_new_default',
                left_dual_main_track: true,
                delegation_cap_cny: 220000,
                active_battlefield: activeBattlefield,
            },
            health: {
                verdict: scRes.data?.verdict || 'UNKNOWN',
                version: scRes.data?.declared_version || null,
                manifest_registered: scRes.data?.manifest_registered ?? null,
                code_branches: scRes.data?.code_branches ?? null,
            },
            scan_health: readLastScanHealth(),
            pulse_health: readPulseHealth(),
            real: real.ledger_status !== 'ok' ? unavailableAccount(real) : {
                ledger_status: 'ok',
                ...realVal,
                total_capital: realTotalCap,
                available_cash: realCash === null ? null : round(realCash, 2),
                total_assets: realTotalAssets,
                balance_calibration_total: realAdjustment,
                calibration_status: realAdjustment === null ? 'unverified' : 'ok',
                total_pnl: realTotalPnl,
                total_pnl_pct: realTotalCap > 0 && realTotalPnl !== null
                    ? round((realTotalPnl / realTotalCap) * 100, 2) : null,
                active_count: real.active.length,
                updated: real.updated,
                positions_updated: real.positions_updated,
                account_updated: real.account_updated,
            },
            paper: paper.ledger_status !== 'ok' ? unavailableAccount(paper) : {
                ledger_status: 'ok',
                ...paperVal,
                paper_capital: paperCap,
                available_cash: paperCash === null ? null : round(paperCash, 2),
                total_assets: paperTotalAssets,
                utilization_pct: paperUtilizationPct,
                active_count: paper.active.length,
                updated: paper.updated,
                positions_updated: paper.positions_updated,
                account_updated: paper.account_updated,
            },
        };
    }

    let cachedFollowupSig = null;
    let cachedFollowupMap = null;

    function readLatestFollowupReviews() {
        const filePath = path.join(root, 'real_booking_followup_state.json');
        let sig = 'missing';
        try {
            const st = fs.lstatSync(filePath);
            if (!st.isSymbolicLink() && st.isFile()) {
                sig = `${st.size}:${st.mtimeMs}`;
            }
        } catch {
            sig = 'missing';
        }
        if (cachedFollowupSig === sig && cachedFollowupMap) {
            return new Map(cachedFollowupMap);
        }
        const map = new Map();
        const raw = sig === 'missing' ? null : safeReadJson(filePath, null);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            cachedFollowupSig = sig;
            cachedFollowupMap = map;
            return new Map();
        }
        for (const rec of Object.values(raw)) {
            if (!rec || typeof rec !== 'object' || !rec.assessment || typeof rec.assessment !== 'object') continue;
            const wk = rec.work_key;
            if (!Array.isArray(wk) || wk.length < 4 || wk[0] !== 'real' || typeof wk[2] !== 'string') continue;
            const posId = wk[2];
            const tsNum = typeof rec.assessed_at === 'number' && Number.isFinite(rec.assessed_at)
                ? rec.assessed_at : 0;
            const prev = map.get(posId);
            if (prev && prev._ts >= tsNum) continue;
            const iso = tsNum > 0 ? new Date(tsNum * 1000).toISOString() : null;
            map.set(posId, {
                _ts: tsNum,
                work_kind: String(wk[3] || ''),
                verdict: String(rec.assessment.verdict || ''),
                rationale: String(rec.assessment.rationale || '').slice(0, 140),
                assessed_at: iso,
                has_proposal: Boolean(rec.assessment.proposal),
            });
        }
        for (const v of map.values()) {
            delete v._ts;
        }
        cachedFollowupSig = sig;
        cachedFollowupMap = map;
        return new Map(map);
    }

    const latestRefCache = new Map();
    let cachedEventFlagsSig = null;
    let cachedEventFlagsBySymbol = null;

    function findLatestCached(prefix) {
        const now = Date.now();
        const hit = latestRefCache.get(prefix);
        if (hit && (now - hit.at) < 15000) return hit.ref;
        const ref = findLatestMarketFile(marketDir, prefix);
        latestRefCache.set(prefix, { at: now, ref });
        return ref;
    }

    function fileSigOf(ref) {
        if (!ref) return 'missing';
        try {
            const st = fs.lstatSync(ref.path);
            if (st.isSymbolicLink() || !st.isFile()) return `${ref.name}:invalid`;
            return `${ref.name}:${st.size}:${st.mtimeMs}`;
        } catch {
            return `${ref.name}:missing`;
        }
    }

    function readEventFlagsLocal(symbols) {
        const wanted = new Set(
            (Array.isArray(symbols) ? symbols : [])
                .map(s => String(s || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(0, 6))
                .filter(s => VALID_SYMBOL.test(s))
        );
        const nowChina = Date.now() + 8 * 3600000;
        const todayIso = new Date(nowChina).toISOString().slice(0, 10);
        const unlockRef = findLatestCached('unlock_report_');
        const efRef = findLatestCached('earnings_forecast_');
        const sig = `${todayIso}|${fileSigOf(unlockRef)}|${fileSigOf(efRef)}`;

        if (cachedEventFlagsSig !== sig || !cachedEventFlagsBySymbol) {
            const allFlags = {};
            const pushFlag = (sym, flag) => {
                if (!allFlags[sym]) allFlags[sym] = [];
                allFlags[sym].push(flag);
            };
            const todayMs = Date.parse(`${todayIso}T00:00:00Z`);
            const endMs = todayMs + 30 * 86400000;

            const parseDayIso = (val) => {
                const s = String(val || '').trim();
                if (/^[0-9]{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}`;
                if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(s)) return s.slice(0, 10);
                return null;
            };

            if (unlockRef) {
                const doc = safeReadJson(unlockRef.path, null);
                for (const row of (Array.isArray(doc?.items) ? doc.items : [])) {
                    const sym = String(row?.ts_code || row?.symbol || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(0, 6);
                    if (!VALID_SYMBOL.test(sym)) continue;
                    const dayIso = parseDayIso(row?.float_date);
                    if (!dayIso) continue;
                    const ms = Date.parse(`${dayIso}T00:00:00Z`);
                    if (!Number.isFinite(ms) || ms < todayMs || ms > endMs) continue;
                    const lvl = String(row?.level || '').toUpperCase();
                    if (lvl !== 'RED' && lvl !== 'YELLOW') continue;
                    const pct = typeof row.total_ratio === 'number' && Number.isFinite(row.total_ratio)
                        ? ` ${(row.total_ratio * 100).toFixed(1)}%` : '';
                    pushFlag(sym, {
                        kind: 'unlock',
                        level: lvl,
                        date: dayIso,
                        label: `解禁 ${dayIso.slice(5).replace('-', '/')}${pct}`,
                    });
                }
            }

            if (efRef) {
                const doc = safeReadJson(efRef.path, null);
                const rows = Array.isArray(doc) ? doc : (Array.isArray(doc?.items) ? doc.items : []);
                for (const row of rows) {
                    const sym = String(row?.['股票代码'] || row?.ts_code || row?.symbol || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(0, 6);
                    if (!VALID_SYMBOL.test(sym)) continue;
                    const annIso = parseDayIso(row?.['公告日期'] || row?.ann_date);
                    if (annIso && annIso > todayIso) continue;
                    const ftype = String(row?.['预告类型'] || row?.type || '').trim();
                    let lvl = null;
                    if (/预亏|首亏|续亏/.test(ftype)) lvl = 'RED';
                    else if (/预减|略减/.test(ftype)) lvl = 'YELLOW';
                    if (!lvl) continue;
                    pushFlag(sym, {
                        kind: 'earnings',
                        level: lvl,
                        date: annIso,
                        label: `业绩${ftype}${annIso ? ` (${annIso.slice(5).replace('-', '/')})` : ''}`,
                    });
                }
            }
            cachedEventFlagsSig = sig;
            cachedEventFlagsBySymbol = allFlags;
        }

        if (!wanted.size) return { ...cachedEventFlagsBySymbol };
        const flags = {};
        for (const sym of wanted) {
            if (cachedEventFlagsBySymbol[sym]) flags[sym] = cachedEventFlagsBySymbol[sym];
        }
        return flags;
    }

    function readExitLifecycleSummaryMap(domain = 'real') {
        const data = safeReadJsonl(path.join(root, 'exit_lifecycle.jsonl'));
        const eventsByPos = new Map();
        const asmByPos = new Map();
        const todayIso = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
        for (const r of data.rows) {
            if (r.domain !== domain || typeof r.position_id !== 'string' || !r.position_id) continue;
            const pid = String(r.position_id);
            if (r.record_type === 'review_event' && typeof r.event_id === 'string' && r.event_id) {
                if (!eventsByPos.has(pid)) eventsByPos.set(pid, new Map());
                eventsByPos.get(pid).set(r.event_id, { status: r.status || 'open' });
            } else if (r.record_type === 'event_status_update' && r.event_id) {
                const m = eventsByPos.get(pid);
                if (m && m.has(r.event_id)) m.get(r.event_id).status = r.status || 'closed';
            } else if (r.record_type === 'exit_assessment') {
                const prev = asmByPos.get(pid);
                if (!prev || String(r.assessed_at || '') >= String(prev.assessed_at || '')) {
                    asmByPos.set(pid, r);
                }
            }
        }
        const out = new Map();
        for (const pid of new Set([...eventsByPos.keys(), ...asmByPos.keys()])) {
            let openCount = 0;
            const em = eventsByPos.get(pid);
            if (em) {
                for (const ev of em.values()) { if (ev.status === 'open') openCount += 1; }
            }
            const la = asmByPos.get(pid) || null;
            const dueDate = la?.action === 'hold' ? (la.next_review_due || null) : null;
            const reviewDue = Boolean(dueDate && todayIso >= String(dueDate).slice(0, 10));
            out.set(pid, {
                open_events_count: openCount + (reviewDue ? 1 : 0),
                latest_action: la?.action || null,
                next_review_due: dueDate,
                assessment_review_due: reviewDue,
                repeated_rationale_warning: Boolean(la?.repeated_rationale_warning),
            });
        }
        return out;
    }

    function readExitQualitySummary() {
        const data = safeReadJsonl(path.join(root, 'exit_quality_ledger.jsonl'));
        const records = new Map();
        const settledSet = new Set();
        for (const r of data.rows) {
            if (r.record_type === 'exit_quality_decision' && typeof r.quality_id === 'string' && r.quality_id) {
                records.set(r.quality_id, r);
            } else if (r.record_type === 'exit_quality_settlement' && r.quality_id) {
                if (r.horizons && r.horizons.d20) settledSet.add(r.quality_id);
            }
        }
        let contaminated = 0;
        let validSettled = 0;
        for (const [qid, rec] of records.entries()) {
            if (rec.contaminated) contaminated += 1;
            else if (settledSet.has(qid)) validSettled += 1;
        }
        return {
            total_records: records.size,
            valid_settled_count: validSettled,
            contaminated_excluded_count: contaminated,
            min_skill_samples: 30,
            verdict: validSettled < 30 ? 'INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY' : 'READY_FOR_REVIEW',
        };
    }

    function readRealEntryPlansLocal(activeRealSymbols) {
        const store = require('./studio_store.cjs');
        const jData = safeReadJsonl(path.join(root, 'judgments.jsonl'));
        const rows = Array.isArray(jData.rows) ? jData.rows : [];
        const supersededIds = new Set();
        const recs = [];
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue;
            if (typeof row.corrects === 'string' && row.corrects.trim()) {
                supersededIds.add(row.corrects.trim());
            }
            const rec = row.recommendation;
            if (rec && typeof rec === 'object' && typeof rec.previous_id === 'string' && rec.previous_id.trim()) {
                supersededIds.add(rec.previous_id.trim());
            }
            if (row.domain !== 'real' || !rec || typeof rec !== 'object') continue;
            const validOn = typeof rec.valid_on === 'string' ? rec.valid_on.trim() : '';
            const sym = typeof row.symbol === 'string' ? row.symbol.trim() : '';
            if (!VALID_SYMBOL.test(sym) || !/^\d{4}-\d{2}-\d{2}$/.test(validOn)) continue;
            if (!['formal', 'conditional', 'research_only', 'withdrawn'].includes(rec.tier)) continue;
            recs.push(row);
        }
        const bySymDate = new Map();
        for (const row of recs) {
            const jid = typeof row.judgment_id === 'string' ? row.judgment_id.trim() : '';
            if (jid && supersededIds.has(jid)) continue;
            const sym = row.symbol.trim();
            const validOn = row.recommendation.valid_on.trim();
            bySymDate.set(`${sym}:${validOn}`, row);
        }
        const activeRows = [...bySymDate.values()];
        if (!activeRows.length) {
            return { items: [], meta: { scope: 'empty', valid_on: null, total: 0 } };
        }
        const todayChinaIso = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
        const dates = [...new Set(activeRows.map(r => r.recommendation.valid_on.trim()))].sort();
        const upcomingDates = dates.filter(d => d >= todayChinaIso);
        let targetDate = null;
        let scope = 'empty';
        if (upcomingDates.length) {
            targetDate = upcomingDates[0];
            scope = targetDate === todayChinaIso ? 'today' : 'upcoming';
        } else {
            targetDate = dates[dates.length - 1];
            scope = 'latest_historical';
        }
        const tierOrder = { formal: 0, conditional: 1, research_only: 2, withdrawn: 3 };
        const items = activeRows
            .filter(r => r.recommendation.valid_on.trim() === targetDate)
            .map(row => {
                const rec = row.recommendation;
                const sym = row.symbol.trim();
                return {
                    judgment_id: row.judgment_id || null,
                    symbol: sym,
                    name: store.resolveStockName(root, sym, row.name) || sym,
                    valid_on: targetDate,
                    tier: rec.tier,
                    entry_mode: rec.entry_mode || null,
                    screening_scope: rec.screening_scope || null,
                    entry_low: num(rec.entry_low),
                    entry_high: num(rec.entry_high),
                    planned_entry: num(row.planned_entry),
                    stop_loss: num(row.stop_loss),
                    target: num(row.target),
                    conditions: typeof rec.conditions === 'string' ? rec.conditions : '',
                    thesis: typeof row.thesis === 'string' ? row.thesis : '',
                    invalidation: typeof row.invalidation === 'string' ? row.invalidation : '',
                    in_position: Boolean(activeRealSymbols && activeRealSymbols.has(sym)),
                    live_price: null,
                    pct_chg: null,
                };
            })
            .sort((a, b) => (tierOrder[a.tier] ?? 9) - (tierOrder[b.tier] ?? 9) || a.symbol.localeCompare(b.symbol));
        return {
            items,
            meta: {
                scope,
                valid_on: targetDate,
                total: items.length,
                today: todayChinaIso,
            },
        };
    }

    function readPaperTodosLocal() {
        const store = require('./studio_store.cjs');
        const todoDoc = safeReadJson(path.join(root, 'paper_next_day_todos.json'), null);
        const rows = Array.isArray(todoDoc?.items)
            ? todoDoc.items
            : (Array.isArray(todoDoc?.todos) ? todoDoc.todos : (Array.isArray(todoDoc) ? todoDoc : []));
        const normalized = rows
            .filter(td => td && typeof td === 'object' && typeof td.symbol === 'string' && VALID_SYMBOL.test(td.symbol.trim()))
            .map(td => {
                const sym = td.symbol.trim();
                return {
                    todo_id: td.todo_id || null,
                    valid_on: td.valid_on || null,
                    kind: td.kind || 'exp_entry_watch',
                    group: td.group || 'exp',
                    symbol: sym,
                    name: store.resolveStockName(root, sym, td.name) || td.name || sym,
                    intent: td.intent || '',
                    conditions: td.conditions || '',
                    status: td.status || 'pending',
                    trigger_price: num(td.trigger_price),
                    trigger_direction: td.trigger_direction || null,
                    entry_low: num(td.entry_low),
                    entry_high: num(td.entry_high),
                    stop_loss: num(td.stop_loss),
                    target: num(td.target),
                    entry_mode: td.entry_mode || null,
                    planned_shares: Number.isSafeInteger(td.planned_shares) ? td.planned_shares : null,
                    note: td.note || '',
                    execution_ref: td.execution_ref || null,
                };
            });
        normalized.sort((a, b) => {
            const pa = a.status === 'pending' ? 0 : 1;
            const pb = b.status === 'pending' ? 0 : 1;
            if (pa !== pb) return pa - pb;
            return String(b.valid_on || '').localeCompare(String(a.valid_on || ''));
        });
        return {
            items: normalized.slice(0, 30),
            pending_count: normalized.filter(x => x.status === 'pending').length,
            total_count: normalized.length,
        };
    }

    async function handleReal(req) {
        const forceRefresh = req.query?.refresh === '1';
        const real = readRealSnapshot();
        if (real.ledger_status !== 'ok') return unavailablePortfolio(real);
        const activeRealSet = new Set(real.active.map(p => p.symbol));
        const entryPlansLocal = readRealEntryPlansLocal(activeRealSet);
        const quoteSyms = [
            ...real.active.map(p => p.symbol),
            ...entryPlansLocal.items.map(e => e.symbol),
        ];
        const quotes = await fetchBatchQuotes(quoteSyms, { forceRefresh });
        const entryPlans = entryPlansLocal.items.map(e => {
            const q = quotes[e.symbol];
            const lp = extractQuotePrice(q);
            return {
                ...e,
                name: (e.name && e.name !== e.symbol) ? e.name : (q?.name || q?.['名称'] || e.symbol),
                live_price: lp,
                pct_chg: lp !== null ? extractQuotePct(q) : null,
            };
        });
        const { byPos } = latestConfirmedPlansByPosition(real.plans);
        const reviewMap = readLatestFollowupReviews();
        const realFlags = readEventFlagsLocal(real.active.map(p => p.symbol));
        const exitLcMap = readExitLifecycleSummaryMap('real');

        const activePositions = real.active.map(p => {
            const plan = matchingPlan(p, byPos);
            const view = computePositionView(p, quotes[p.symbol], plan, real.catalysts);
            const sym = String(p.symbol || '').slice(0, 6);
            return {
                ...view,
                latest_review: (p.position_id && reviewMap.get(p.position_id)) || null,
                event_flags: realFlags[sym] || [],
                exit_lifecycle: (p.position_id && exitLcMap.get(p.position_id)) || null,
            };
        });

        const valuation = summarizeValuation(activePositions);
        const marketValue = valuation.market_value;
        const costValue = valuation.cost_value;
        const cash = round(quoteNumber(real.account?.available_cash), 2);
        const totalCapital = round(quoteNumber(real.account?.total_capital), 2);
        const totalAssets = cash !== null && valuation.valuation_complete
            ? round(cash + marketValue, 2) : null;

        const adjustment = calibrationView(real.account);
        const strategyPnl = totalAssets !== null && totalCapital > 0
            && adjustment !== null
            ? round(totalAssets - totalCapital - adjustment, 2) : null;
        const realCurve = [];
        let cumRealized = 0;
        const closedSorted = real.closed
            .filter(c => c && num(c.pnl) != null)
            .slice()
            .sort((a, b) => String(a.closed || a.exit_date || '').localeCompare(String(b.closed || b.exit_date || '')));
        for (const c of closedSorted) {
            cumRealized = round(cumRealized + num(c.pnl, 0), 2);
            realCurve.push({
                date: String(c.closed || c.exit_date || '').slice(0, 10) || '--',
                cum_pnl: cumRealized,
                label: `${c.name || c.symbol} (${num(c.pnl, 0) >= 0 ? '+' : ''}${round(num(c.pnl, 0), 1)})`,
            });
        }
        const unrealPnl = valuation.unrealized_pnl;
        if (unrealPnl !== null) realCurve.push({
            date: '当前(含浮盈)',
            cum_pnl: round(cumRealized + unrealPnl, 2),
            label: `含当前浮盈亏 ${unrealPnl >= 0 ? '+' : ''}${unrealPnl}`,
        });

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            account: {
                ...valuation,
                total_capital: totalCapital,
                available_cash: cash,
                market_value: marketValue,
                cost_value: costValue,
                total_assets: totalAssets,
                unrealized_pnl: unrealPnl,
                realized_pnl: cumRealized,
                balance_calibration_total: adjustment,
                calibration_status: adjustment === null ? 'unverified' : 'ok',
                total_pnl: strategyPnl,
                total_pnl_pct: strategyPnl !== null && totalCapital > 0
                    ? round((strategyPnl / totalCapital) * 100, 2) : null,
                cumulative_dividends: num(real.account?.cumulative_dividends, 0),
                updated: real.updated,
                positions_updated: real.positions_updated,
                account_updated: real.account_updated,
            },
            ledger_status: real.ledger_status,
            plan_source_status: real.plan_source_status,
            lifecycle_skipped: real.lifecycle_skipped,
            scan_health: readLastScanHealth(),
            pulse_health: readPulseHealth(),
            positions: activePositions,
            entry_plans: entryPlans,
            entry_plans_meta: entryPlansLocal.meta,
            equity_curve: realCurve,
            closed_count: real.closed.length,
            recent_closed: real.closed.slice(-15).reverse(),
            lifecycle: real.lifecycle.slice(-30).reverse(),
            exit_lifecycle_summary: { tracked_positions: exitLcMap.size, open_events_total: [...exitLcMap.values()].reduce((a, x) => a + (x.open_events_count || 0), 0), due_count: [...exitLcMap.values()].filter(x => x.assessment_review_due).length },
        };
    }

    async function handlePaper(req) {
        const forceRefresh = req.query?.refresh === '1';
        const paper = readPaperSnapshot();
        if (paper.ledger_status !== 'ok') return unavailablePortfolio(paper);
        const quotes = await fetchBatchQuotes(paper.active.map(p => p.symbol), { forceRefresh });

        const activePositions = paper.active.map(p => {
            const view = computePositionView(p, quotes[p.symbol], null);
            view.has_pending = Boolean(p.pending_action);
            return view;
        });

        const groups = {};
        for (const g of ['exp', 'ctrl_a', 'ctrl_b']) {
            groups[g] = {
                group: g,
                active_count: 0,
                closed_count: 0,
                wins: 0,
                losses: 0,
                win_rate_pct: null,
                realized_pnl: 0,
                unrealized_pnl: 0,
            };
        }

        for (const p of activePositions) {
            const g = groups[p.group] ? p.group : 'exp';
            groups[g].active_count += 1;
            groups[g].unrealized_pnl = groups[g].unrealized_pnl !== null
                && Number.isFinite(p.unrealized_pnl)
                ? round(groups[g].unrealized_pnl + p.unrealized_pnl, 2) : null;
        }
        // This is an inventory and sale-history check, not a cash reconciliation.
        const replay = new Map();
        const inventory = new Map();
        const conflicts = new Set();
        const sales = [];
        let historyComplete = paper.trade_source_status === 'ok';
        let grouped = true;
        const validGroup = value => typeof value === 'string'
            && Object.prototype.hasOwnProperty.call(groups, value);
        for (const p of paper.active) {
            if (inventory.has(p.symbol)) conflicts.add(p.symbol);
            inventory.set(p.symbol, (inventory.get(p.symbol) || 0) + p.shares);
        }
        for (const t of paper.trades) {
            if (['buy_rejected', 'sell_rejected', 'update_params'].includes(t.action)) continue;
            if (!['buy', 'sell'].includes(t.action)
                || typeof t.symbol !== 'string' || !VALID_SYMBOL.test(t.symbol)
                || !Number.isSafeInteger(t.shares) || t.shares <= 0) {
                historyComplete = false;
                continue;
            }
            const symbol = t.symbol;
            let entry = replay.get(symbol);
            if (!entry) {
                entry = { qty: 0, group: null, cycleCents: 0 };
                replay.set(symbol, entry);
            }
            if (!validGroup(t.group)) grouped = false;
            if (t.action === 'buy') {
                if (entry.qty === 0) {
                    entry.group = t.group;
                    entry.cycleCents = 0;
                } else if (entry.group !== t.group) grouped = false;
                entry.qty += t.shares;
                if (!Number.isSafeInteger(entry.qty)) historyComplete = false;
                continue;
            }
            entry.qty -= t.shares;
            if (entry.qty < 0) conflicts.add(symbol);
            if (entry.group !== t.group) grouped = false;
            if (!Number.isFinite(t.pnl) || !Number.isSafeInteger(Math.round(t.pnl * 100))
                || typeof t.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(t.date)) {
                historyComplete = false;
                continue;
            }
            const cents = Math.round(t.pnl * 100);
            sales.push({ ...t, cents });
            entry.cycleCents += cents;
            if (validGroup(t.group)) {
                const g = groups[t.group];
                g.realized_pnl = round(g.realized_pnl + cents / 100, 2);
                if (entry.qty === 0) {
                    g.closed_count += 1;
                    if (entry.cycleCents > 0) g.wins += 1;
                    if (entry.cycleCents < 0) g.losses += 1;
                }
            }
        }
        for (const symbol of new Set([...replay.keys(), ...inventory.keys()])) {
            if ((replay.get(symbol)?.qty ?? 0) !== (inventory.get(symbol) ?? 0)) {
                conflicts.add(symbol);
            }
        }
        const inventoryStatus = !historyComplete ? 'unverified'
            : (conflicts.size ? 'mismatch' : 'matched');
        const inventoryVerified = inventoryStatus === 'matched';
        for (const g of Object.values(groups)) {
            if (!historyComplete || !grouped) g.realized_pnl = null;
            if (!inventoryVerified || !grouped) {
                g.closed_count = null;
                g.wins = null;
                g.losses = null;
            } else if (g.closed_count > 0) {
                g.win_rate_pct = round((g.wins / g.closed_count) * 100, 1);
            }
        }

        // Slippage decomposition: exec_delayed (institutional) vs delayed_execution (discipline)
        let execDelayedCount = 0;
        let execDelayedSum = 0;
        let disciplineDelayedCount = 0;
        let disciplineDelayedSum = 0;
        for (const t of paper.trades) {
            const slip = num(t.exec_slippage ?? t.slippage_cny);
            const cls = String(t.delay_class || t.slippage_class || '');
            if (cls === 'exec_delayed' || t.institutional_delay) {
                execDelayedCount += 1;
                if (slip != null) execDelayedSum += slip;
            } else if (cls === 'delayed_execution') {
                disciplineDelayedCount += 1;
                if (slip != null) disciplineDelayedSum += slip;
            }
        }

        const valuation = summarizeValuation(activePositions);
        const paperCap = quoteNumber(paper.account?.paper_capital);
        const cash = round(quoteNumber(paper.account?.available_cash), 2);
        const marketValue = valuation.market_value;

        const paperCurve = [];
        let realizedCents = 0;
        if (historyComplete) {
            sales.sort((a, b) => a.date.localeCompare(b.date));
            for (const sale of sales) {
                realizedCents += sale.cents;
                if (inventoryVerified) paperCurve.push({
                    date: sale.date,
                    group: validGroup(sale.group) ? sale.group : 'unknown',
                    cum_pnl: realizedCents / 100,
                    label: `[${validGroup(sale.group) ? sale.group : '待核'}] ${sale.symbol} 卖出 ${sale.shares}股 (${sale.pnl >= 0 ? '+' : ''}${sale.pnl})`,
                });
            }
        }
        const pCum = historyComplete ? realizedCents / 100 : null;
        const pUnreal = valuation.unrealized_pnl;
        // Accounting remains an unfiltered record of actual paper executions.
        // Experimental evidence has a different population: reviewed lifecycles.
        const sampleRes = await safeCall('paper_experiment_quality_v1', 30000,
            { command: 'calibration_report', params: {} }, { forceRefresh });
        const calibration = sampleRes?.data;
        const reviews = calibration?.reviews;
        const quality = reviews?.sample_quality;
        const sampleGroups = {};
        const isCount = value => Number.isSafeInteger(value) && value >= 0;
        const registryValid = calibration?.status === 'ok'
            && reviews?.status === 'ok' && quality?.status === 'ok'
            && isCount(quality?.configured_exclusions)
            && typeof quality?.registry_sha256 === 'string'
            && /^[0-9a-f]{64}$/.test(quality.registry_sha256);
        for (const groupName of ['exp', 'ctrl_a', 'ctrl_b']) {
            const stats = reviews?.execution_by_group?.['paper:' + groupName];
            const sq = stats?.sample_quality;
            const summary = stats?.equal_weight_net_return;
            const coherent = registryValid
                && sq?.status === 'explicit_exclusions_applied'
                && [sq.raw_reviews, sq.excluded_reviews,
                    sq.unverified_reviews, sq.included_reviews,
                    sq.usable_return_samples].every(isCount)
                && sq.unverified_reviews === 0
                && sq.raw_reviews === sq.included_reviews + sq.excluded_reviews
                && sq.included_reviews === stats.reviews
                && sq.usable_return_samples === summary?.n
                && sq.usable_return_samples <= sq.included_reviews
                && (summary.n === 0 ? summary.mean === null : Number.isFinite(summary.mean));
            const eligible = coherent && inventoryVerified && grouped
                && sq.comparison_eligible === true && summary.n > 0;
            sampleGroups[groupName] = {
                status: !coherent ? 'unverified'
                    : !inventoryVerified || !grouped ? 'accounting_unverified'
                    : eligible ? 'available' : 'insufficient',
                raw_reviews: coherent ? sq.raw_reviews : null,
                excluded_reviews: coherent ? sq.excluded_reviews : null,
                included_reviews: coherent ? sq.included_reviews : null,
                usable_return_samples: coherent ? sq.usable_return_samples : null,
                equal_weight_net_return: eligible ? summary.mean : null,
                statistical_evidence: eligible ? sq.statistical_evidence : null,
                comparison_eligible: Boolean(eligible),
            };
        }
        const experimentQuality = {
            status: !registryValid ? 'unavailable'
                : Object.values(sampleGroups).every(g =>
                    ['available', 'insufficient'].includes(g.status)) ? 'ok' : 'partial',
            configured_exclusions: registryValid ? quality.configured_exclusions : null,
            groups: sampleGroups,
            scope: 'reviewed_paper_lifecycles_only_not_account_return',
        };
        if (inventoryVerified && pCum !== null && pUnreal !== null) paperCurve.push({
            date: '当前(含浮盈)',
            group: 'all',
            cum_pnl: round(pCum + pUnreal, 2),
            label: `含当前浮盈亏 ${pUnreal >= 0 ? '+' : ''}${pUnreal}`,
        });

        // Track breakdown (trend / mean_reversion / quality_mispriced / unclassified) & fee friction
        const normalizeTrack = (row) => {
            const raw = String(row?.entry_mode || row?.track || row?.intent || '').toLowerCase();
            if (/quality_mispriced|quality|mispric/.test(raw)) return 'quality_mispriced';
            if (/mean_reversion|short_rebound|oversold|reversion/.test(raw)) return 'mean_reversion';
            if (/trend|breakout|momentum/.test(raw)) return 'trend';
            return 'unclassified';
        };
        const trackBreakdown = {
            trend: { track: 'trend', active_count: 0, trade_count: 0, realized_pnl: 0 },
            mean_reversion: { track: 'mean_reversion', active_count: 0, trade_count: 0, realized_pnl: 0 },
            quality_mispriced: { track: 'quality_mispriced', active_count: 0, trade_count: 0, realized_pnl: 0 },
            unclassified: { track: 'unclassified', active_count: 0, trade_count: 0, realized_pnl: 0 },
        };
        for (const p of paper.active) {
            trackBreakdown[normalizeTrack(p)].active_count += 1;
        }
        let recordedFeeCount = 0;
        let totalFeeCny = 0;
        for (const t of paper.trades) {
            if (['buy', 'sell'].includes(t.action)) {
                const tk = trackBreakdown[normalizeTrack(t)];
                tk.trade_count += 1;
                if (t.action === 'sell' && Number.isFinite(t.pnl)) {
                    tk.realized_pnl = round(tk.realized_pnl + t.pnl, 2);
                }
            }
            const feeVal = num(t.fee ?? t.commission ?? t.total_fee);
            if (feeVal != null && feeVal >= 0) {
                recordedFeeCount += 1;
                totalFeeCny += feeVal;
            }
        }
        const feeFriction = {
            recorded_fee_count: recordedFeeCount,
            total_fee_cny: recordedFeeCount > 0 ? round(totalFeeCny, 2) : null,
            reference_note: 'C4 实证：2万本金高频趋势三年最低佣金拖累 18.98%，10万+ 降至 6.34%–7.69%；左侧低频仅 3.50%–3.88%。',
        };

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            account: {
                ...valuation,
                paper_capital: paperCap,
                available_cash: cash,
                market_value: marketValue,
                total_assets: cash !== null && valuation.valuation_complete
                    ? round(cash + marketValue, 2) : null,
                realized_pnl: pCum,
                unrealized_pnl: pUnreal,
                utilization_pct: paperCap > 0 && cash !== null
                    ? round(((paperCap - cash) / paperCap) * 100, 1) : null,
                updated: paper.updated,
                positions_updated: paper.positions_updated,
                account_updated: paper.account_updated,
            },
            ledger_status: paper.ledger_status,
            trade_source_status: paper.trade_source_status,
            inventory_status: inventoryStatus,
            inventory_conflicts: [...conflicts].sort(),
            sale_history_complete: historyComplete,
            recorded_sell_count: historyComplete ? sales.length : null,
            group_history_complete: historyComplete && grouped,
            reconciliation_scope: 'inventory_and_recorded_sales_only',
            group_accounting_scope: 'raw_recorded_executions_including_excluded_samples',
            experiment_quality: experimentQuality,
            track_breakdown: trackBreakdown,
            fee_friction: feeFriction,
            groups: Object.values(groups),
            equity_curve: paperCurve,
            positions: activePositions,
            paper_todos: readPaperTodosLocal(),
            closed_count: paper.closed.length,
            recent_closed: paper.closed.slice(-20).reverse(),
            slippage: {
                exec_delayed: { count: execDelayedCount, total_cny: round(execDelayedSum, 2) },
                delayed_execution: { count: disciplineDelayedCount, total_cny: round(disciplineDelayedSum, 2) },
            },
        };
    }

    async function handleCalibration(req) {
        const forceRefresh = req.query?.refresh === '1';
        const month = typeof req.query?.month === 'string' && req.query.month.trim()
            ? req.query.month.trim() : null;
        if (month && !VALID_MONTH.test(month)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_month_format' };
        }

        const calRes = await safeCall(
            `calibration:${month || 'all'}`,
            60000,
            { command: 'calibration_report', params: month ? { month } : {} },
            { forceRefresh }
        );
        const jData = safeReadJsonl(path.join(root, 'judgments.jsonl'));
        const rData = safeReadJsonl(path.join(root, 'results.jsonl'));

        const resultsById = new Map();
        const resultsByLegacyKey = new Map();
        for (const r of rData.rows) {
            if (!r || typeof r !== 'object') continue;
            if (typeof r.judgment_id === 'string' && r.judgment_id.trim()) {
                const jid = r.judgment_id.trim();
                const prev = resultsById.get(jid);
                if (!prev || String(r.timestamp || '') >= String(prev.timestamp || '')) {
                    resultsById.set(jid, r);
                }
            } else if (r.symbol && r.window_end) {
                const lk = `${r.symbol}|${r.window_end}|${r.model_version || ''}`;
                const prev = resultsByLegacyKey.get(lk);
                if (!prev || String(r.timestamp || '') >= String(prev.timestamp || '')) {
                    resultsByLegacyKey.set(lk, r);
                }
            }
        }

        const existingIds = new Set(
            jData.rows
                .filter(j => j && typeof j.judgment_id === 'string' && j.judgment_id.trim())
                .map(j => j.judgment_id.trim())
        );
        const replacedIds = new Set();
        for (const j of jData.rows) {
            if (j && typeof j.corrects === 'string' && j.corrects.trim()) {
                const parentId = j.corrects.trim();
                if (existingIds.has(parentId) && parentId !== String(j.judgment_id || '').trim()) {
                    replacedIds.add(parentId);
                }
            }
        }

        const today = new Date().toISOString().slice(0, 10);
        const activeRows = jData.rows.filter(j => {
            if (!j || typeof j !== 'object') return false;
            const jid = typeof j.judgment_id === 'string' ? j.judgment_id.trim() : '';
            if (jid && replacedIds.has(jid)) return false;
            return !month || String(j.timestamp || '').startsWith(month);
        });
        const compactJudgments = activeRows.slice().reverse().slice(0, 120).map(j => {
            const jid = typeof j.judgment_id === 'string' ? j.judgment_id.trim() : '';
            let matched = null;
            if (jid) {
                // Strictly match explicit judgment_id; NEVER fall back to symbol|window_end.
                const cand = resultsById.get(jid) || null;
                if (cand
                    && (!j.symbol || !cand.symbol || cand.symbol === j.symbol)
                    && (!j.time_window_end || !cand.window_end || cand.window_end === j.time_window_end)) {
                    matched = cand;
                }
            } else if (j.symbol && j.time_window_end) {
                const mv = j.model_version || '';
                const isPaper = String(mv).startsWith('paper-')
                    || j.source === 'paper-trade'
                    || String(j.state || '').startsWith('paper_');
                matched = resultsByLegacyKey.get(`${j.symbol}|${j.time_window_end}|${mv}`)
                    || (!isPaper ? resultsByLegacyKey.get(`${j.symbol}|${j.time_window_end}|`) : null)
                    || null;
            }
            let daysLeft = null;
            if (j.time_window_end && !matched) {
                const diff = Math.ceil((Date.parse(j.time_window_end) - Date.parse(today)) / 86400000);
                if (Number.isFinite(diff)) daysLeft = diff;
            }
            let outcome = null;
            if (matched) {
                const ver = matched.result_schema_version === 2 ? 2 : 1;
                const isLegacyStop = ver !== 2 && String(matched.judge_meta?.source || '').includes('stop_scan');
                const pathObj = matched.path_outcome && typeof matched.path_outcome === 'object' ? matched.path_outcome : null;
                const scoredDirection = ver === 2
                    ? (matched.horizon_direction ?? null)
                    : (isLegacyStop ? null : (matched.actual_direction ?? null));
                const scoredReturn = ver === 2
                    ? num(matched.horizon_return ?? matched.actual_return)
                    : num(matched.actual_return);
                const stopHit = (ver === 2 && pathObj?.first_event === 'stop_hit') || isLegacyStop;
                outcome = {
                    scored_direction: scoredDirection,
                    actual_direction: scoredDirection ?? matched.actual_direction ?? null,
                    settled_direction: matched.actual_direction ?? null,
                    horizon_direction: matched.horizon_direction ?? null,
                    actual_return: scoredReturn,
                    stop_return: num(pathObj?.stop_return),
                    stop_hit: stopHit,
                    excluded_from_direction_score: isLegacyStop,
                    direction_hit: (scoredDirection && j.direction) ? (scoredDirection === j.direction) : null,
                    path_outcome: pathObj,
                };
            }
            return {
                judgment_id: jid || null,
                timestamp: j.timestamp || null,
                symbol: j.symbol || null,
                domain: j.domain || (String(j.model_version || '').startsWith('paper-') ? 'paper' : 'real'),
                record_kind: j.record_kind || 'directional_forecast',
                direction: j.direction || null,
                probability: num(j.probability),
                time_window_end: j.time_window_end || null,
                planned_entry: num(j.planned_entry),
                stop_loss: num(j.stop_loss),
                target: num(j.target),
                thesis: j.thesis || '',
                invalidation: j.invalidation || '',
                settled: Boolean(matched),
                days_left: daysLeft,
                outcome,
            };
        });

        // Prefer authoritative backend reliability curve (respects matched >= 30 suppression rule).
        let curve = [];
        if (calRes.data && calRes.data.status === 'ok') {
            if (Array.isArray(calRes.data.reliability_curve)) {
                curve = calRes.data.reliability_curve.map(b => ({
                    bucket: b.bucket,
                    predicted: num(b.avg_pred),
                    actual: num(b.actual_hit_rate),
                    count: num(b.n, 0),
                }));
            }
        } else {
            const bucketDefs = [
                { label: '0.50-0.59', min: 0.50, max: 0.60, mid: 0.55 },
                { label: '0.60-0.69', min: 0.60, max: 0.70, mid: 0.65 },
                { label: '0.70-0.79', min: 0.70, max: 0.80, mid: 0.75 },
                { label: '0.80-1.00', min: 0.80, max: 1.01, mid: 0.85 },
            ];
            curve = bucketDefs.map(b => {
                const items = compactJudgments.filter(j =>
                    j.settled && j.record_kind === 'directional_forecast'
                    && !j.outcome?.excluded_from_direction_score
                    && j.outcome?.scored_direction != null
                    && j.probability != null && j.probability >= b.min && j.probability < b.max
                );
                const hits = items.filter(j => j.outcome?.scored_direction === j.direction).length;
                return {
                    bucket: b.label,
                    predicted: b.mid,
                    actual: items.length ? round(hits / items.length, 3) : null,
                    count: items.length,
                };
            });
        }

        const blindRes = await safeCall(
            `blind_eval:${month || 'all'}`,
            60000,
            { command: 'blind_eval', params: month ? { action: 'report', month } : { action: 'report' } },
            { forceRefresh }
        );

        const blindLedger = safeReadJsonl(path.join(root, 'blind_eval_ledger.jsonl'));
        const hasPhaseEvents = blindLedger.rows.some(r => r && typeof r.phase === 'string' && typeof r.opportunity_id === 'string');
        let blindRecent;
        if (hasPhaseEvents) {
            const byOp = new Map();
            for (const ev of blindLedger.rows) {
                if (!ev || typeof ev.opportunity_id !== 'string') continue;
                let slot = byOp.get(ev.opportunity_id);
                if (!slot) {
                    slot = { seal: null, I: null, q_reveal: null, H: null, outcomes: {} };
                    byOp.set(ev.opportunity_id, slot);
                }
                if (ev.phase === 'T0_SEAL') slot.seal = ev;
                else if (ev.phase === 'I') slot.I = ev;
                else if (ev.phase === 'Q_REVEAL') slot.q_reveal = ev;
                else if (ev.phase === 'H') slot.H = ev;
                else if (ev.phase === 'OUTCOME' && ev.horizon != null) slot.outcomes[Number(ev.horizon)] = ev;
            }
            blindRecent = [...byOp.entries()]
                .filter(([, s]) => s.seal && (!month || String(s.seal.as_of_date || '').startsWith(month)))
                .map(([oid, s]) => {
                    const out20 = s.outcomes[20] || null;
                    const out5 = s.outcomes[5] || null;
                    const isRevealed = Boolean(s.q_reveal || s.H || (out20 && out20.outcome_status === 'matured'));
                    const st = out20 && out20.outcome_status === 'matured'
                        ? 'settled'
                        : (s.H ? 'revealed' : (s.q_reveal ? 'q_revealed' : (s.I ? 'judged_i' : 'sealed')));
                    let pairedDelta = null;
                    if (out20 && out20.outcome_status === 'matured' && num(out20.net_return_pct) !== null
                        && s.seal?.q_baseline?.action === 'include' && s.H?.action && ['include', 'veto'].includes(s.H.action)) {
                        const r = Number(out20.net_return_pct);
                        pairedDelta = s.H.action === 'veto' ? round(-r, 4) : 0;
                    }
                    return {
                        sample_id: s.seal.blind_packet?.handle || oid,
                        status: st,
                        sealed_at: s.seal.as_of_date || s.seal.recorded_at || null,
                        horizon_days: out20 ? 20 : (out5 ? 5 : 20),
                        i_decision: s.I?.action ?? null,
                        h_decision: s.H?.action ?? null,
                        paired_delta_pct: pairedDelta,
                        // Strictly redact symbol/name before reveal to prevent look-ahead leakage
                        symbol: isRevealed ? (s.seal.symbol || null) : null,
                        name: isRevealed ? (require('./studio_store.cjs').resolveStockName(root, s.seal.symbol) || null) : null,
                    };
                })
                .reverse()
                .slice(0, 20);
        } else {
            blindRecent = blindLedger.rows.slice().reverse().slice(0, 20).map(row => {
                const st = String(row.status || row.stage || 'sealed').toLowerCase();
                const isRevealed = st === 'revealed' || st === 'settled' || Boolean(row.revealed_at);
                return {
                    sample_id: row.sample_id || row.id || '--',
                    status: st,
                    sealed_at: row.sealed_at || row.created_date || row.as_of_date || null,
                    horizon_days: num(row.horizon_days, 20),
                    i_decision: row.i_decision ?? row.initial_decision ?? null,
                    h_decision: row.h_decision ?? row.final_decision ?? null,
                    paired_delta_pct: num(row.paired_delta_pct ?? row.delta_pct),
                    // Strictly redact symbol/name before reveal to prevent look-ahead leakage
                    symbol: isRevealed ? (row.symbol || null) : null,
                    name: isRevealed ? (row.name || null) : null,
                };
            });
        }

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            month: month || 'all',
            matched: calRes.data?.matched ?? null,
            judgments_usable: calRes.data?.judgments_usable ?? null,
            report: calRes.data || null,
            six_dim_index: calRes.data?.six_dim_index || null,
            blind_eval: blindRes.ok ? (blindRes.data || null) : null,
            blind_eval_recent: blindRecent,
            exit_quality_summary: readExitQualitySummary(),
            reliability_curve: curve,
            judgments_total: jData.rows.length,
            results_total: rData.rows.length,
            judgments: compactJudgments,
            pending_settlement: compactJudgments.filter(j => !j.settled && j.time_window_end).slice(0, 30),
        };
    }

    async function handleMarket(req) {
        const forceRefresh = req.query?.refresh === '1';
        const latestPoolRef = findLatestMarketFile(marketDir, 'final_pool_');
        const poolJson = latestPoolRef ? safeReadJson(latestPoolRef.path, null) : null;
        const latestBatchRef = findLatestMarketFile(marketDir, 'batch_result_');
        const batchJson = latestBatchRef ? safeReadJson(latestBatchRef.path, null) : null;
        const watchlistJson = safeReadJson(path.join(root, 'watchlist.json'), { stocks: [] });
        const watchlistRaw = Array.isArray(watchlistJson?.stocks) ? watchlistJson.stocks : [];

        // Read active real positions for cross-referencing pool status
        const realSnap = readRealSnapshot();
        const activeRealMap = new Map(realSnap.active.map(p => [String(p.symbol).slice(0, 6), p]));

        // Normalize watchlist symbols (supports both `code` and `symbol`)
        const watchlistNorm = watchlistRaw.map(w => {
            const sym = String(w.symbol || w.code || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(0, 6);
            return { ...w, symbol: sym };
        }).filter(w => VALID_SYMBOL.test(w.symbol));

        // Use the same structured entry view as the intraday task.
        // File signatures are cache invalidation hints, not transaction proof.
        const recommendationDay = new Date(Date.now() + 8 * 3600000)
            .toISOString().slice(0, 10);
        function watchSignature() {
            try {
                for (const name of ['.ledger-recovery.json', '.real-ledger-recovery.json']) {
                    if (fs.existsSync(path.join(root, name))) return null;
                }
                return ['judgments.jsonl', 'positions.json', 'trades.json'].map(name => {
                    const st = fs.lstatSync(path.join(root, name), { bigint: true });
                    if (!st.isFile() || st.isSymbolicLink()) throw new Error('invalid source');
                    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
                }).join('|');
            } catch {
                return null;
            }
        }
        const watchStart = watchSignature();
        let recommendationStatus = 'unavailable';
        let recommendationsRaw = [];
        if (realSnap.ledger_status === 'ok' && watchStart !== null
            && typeof callTool === 'function') {
            try {
                const loaded = await cache.get(
                    `entry_watch:${recommendationDay}:${watchStart}`, 60000,
                    async () => {
                        const rows = [];
                        const seen = new Set();
                        let offset = 0;
                        let total = null;
                        for (let pageNo = 0; pageNo < 100; pageNo++) {
                            const response = unwrapToolResult(await callTool({
                                command: 'judgment_list',
                                params: {
                                    domain: 'real', recommendation_date: recommendationDay,
                                    limit: 100, offset,
                                },
                            }));
                            if (!response || response.status !== 'ok'
                                || response.view !== 'entry_watch'
                                || response.valid_on !== recommendationDay
                                || !Array.isArray(response.items)
                                || response.offset !== offset
                                || response.returned !== response.items.length
                                || !Number.isSafeInteger(response.total_matched)
                                || response.total_matched < 0) {
                                throw new Error('entry view unavailable');
                            }
                            if (total === null) total = response.total_matched;
                            if (total !== response.total_matched) {
                                throw new Error('entry view changed');
                            }
                            for (const item of response.items) {
                                if (!item || item.domain !== 'real'
                                    || typeof item.symbol !== 'string'
                                    || !VALID_SYMBOL.test(item.symbol)
                                    || seen.has(item.symbol)
                                    || item.recommendation?.valid_on !== recommendationDay
                                    || !['formal', 'conditional', 'research_only', 'withdrawn']
                                        .includes(item.recommendation?.tier)
                                    || typeof item.watch_eligible !== 'boolean') {
                                    throw new Error('invalid entry view');
                                }
                                seen.add(item.symbol);
                                rows.push(item);
                            }
                            if (response.next_offset == null) {
                                if (rows.length !== total || watchSignature() !== watchStart) {
                                    throw new Error('entry view incomplete');
                                }
                                return rows;
                            }
                            if (!Number.isSafeInteger(response.next_offset)
                                || response.next_offset <= offset
                                || response.next_offset !== rows.length) {
                                throw new Error('invalid entry pagination');
                            }
                            offset = response.next_offset;
                        }
                        throw new Error('entry view page limit exceeded');
                    }, { forceRefresh });
                const entries = loaded.data;
                if (!Array.isArray(entries)) throw new Error('entry data unavailable');
                recommendationStatus = entries.length ? 'ok' : 'no_structured_records';
                const labels = {
                    formal: '正式推荐', conditional: '条件复核',
                    research_only: '仅研究', withdrawn: '已撤销',
                };
                const order = { formal: 0, conditional: 1, research_only: 2, withdrawn: 3 };
                recommendationsRaw = entries.map(item => {
                    const rec = item.recommendation;
                    const held = activeRealMap.has(item.symbol);
                    const tierConflict = ['formal', 'conditional'].includes(rec.tier)
                        && rec.screening_scope !== 'screened_candidate';
                    const displayTier = tierConflict ? 'research_only' : rec.tier;
                    const eligible = !tierConflict && item.watch_eligible && !held
                        && rec.screening_scope === 'screened_candidate'
                        && ((rec.tier === 'formal' && item.status === 'review_entry')
                            || (rec.tier === 'conditional' && item.status === 'review_conditions'));
                    return {
                        symbol: item.symbol,
                        judgment_id: item.judgment_id,
                        tier: displayTier,
                        tier_label: tierConflict ? '资格待核' : labels[displayTier],
                        entry_mode: rec.entry_mode || null,
                        timestamp: item.timestamp,
                        date: rec.valid_on,
                        watch_eligible: eligible,
                        review_status: held ? 'already_held' : (tierConflict ? 'research_only' : item.status),
                        qualification_conflict: tierConflict,
                        entry_low: rec.entry_low ?? null,
                        entry_high: rec.entry_high ?? null,
                        planned_entry: item.planned_entry ?? null,
                        stop_loss: item.stop_loss ?? null,
                        target: item.target ?? null,
                        conditions: rec.conditions,
                        thesis: item.thesis || '',
                        invalidation: item.invalidation || '',
                        in_position: held || item.status === 'already_held',
                        position_shares: activeRealMap.get(item.symbol)?.shares ?? null,
                    };
                }).sort((a, b) => order[a.tier] - order[b.tier]
                    || String(a.symbol).localeCompare(String(b.symbol)));
            } catch {
                recommendationStatus = 'unavailable';
                recommendationsRaw = [];
            }
        }

        // Batch fetch live quotes for watchlist + recommendations + active positions in ONE fast call
        const quoteSyms = [
            ...watchlistNorm.map(w => w.symbol),
            ...recommendationsRaw.map(r => r.symbol),
            ...realSnap.active.map(p => String(p.symbol).slice(0, 6)),
        ];
        const liveQuotes = await fetchBatchQuotes(quoteSyms, { forceRefresh });
        const watchChanged = watchStart !== watchSignature()
            || recommendationDay !== new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
        if (watchChanged) {
            recommendationStatus = 'snapshot_changed';
            recommendationsRaw = [];
        }

        // Build name lookup map from pool + watchlist + positions
        const nameMap = new Map();
        for (const it of (poolJson?.items || [])) {
            const sym = String(it.code || it.symbol || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(0, 6);
            if (sym && it.name) nameMap.set(sym, it.name);
        }
        for (const w of watchlistNorm) {
            if (w.symbol && w.name) nameMap.set(w.symbol, w.name);
        }
        for (const p of [...realSnap.active, ...realSnap.closed]) {
            const sym = String(p.symbol || '').slice(0, 6);
            if (sym && p.name) nameMap.set(sym, p.name);
        }

        const watchlistEnriched = watchlistNorm.map(w => {
            const q = liveQuotes[w.symbol];
            return {
                ...w,
                name: (w.name && !/^[0-9]{6}$/.test(String(w.name))) ? w.name : (q?.name || w.name || w.symbol),
                live_price: extractQuotePrice(q),
                pct_chg: extractQuotePct(q),
                quote_time: q?.timestamp || q?.['时间戳'] || null,
                in_position: activeRealMap.has(w.symbol),
            };
        });

        const recommendations = recommendationsRaw.map(r => {
            const q = liveQuotes[r.symbol];
            const livePx = extractQuotePrice(q);
            const distEntryPct = (livePx != null && r.planned_entry != null && r.planned_entry > 0)
                ? round(((livePx - r.planned_entry) / r.planned_entry) * 100, 2)
                : null;
            return {
                ...r,
                name: nameMap.get(r.symbol) || q?.name || r.symbol,
                live_price: livePx,
                pct_chg: extractQuotePct(q),
                dist_entry_pct: distEntryPct,
            };
        });

        // Read `_meta` (current schema) with fallback to `meta`
        const funnelMeta = poolJson?._meta || poolJson?.meta || {};
        const finaPass = num(funnelMeta.fina_pool ?? funnelMeta.financial_quality?.final_counts?.pass, 0);
        const l1Count = num(funnelMeta.l1, 0);
        const l2Count = num(funnelMeta.l2, 0);
        const finalCount = num(funnelMeta.final ?? poolJson?.items?.length, 0);

        const funnel = {
            file: latestPoolRef?.name || null,
            trade_date: funnelMeta.trade_date || null,
            generated_at: funnelMeta.generated_at || null,
            policy: funnelMeta.financial_policy || funnelMeta.funnel || null,
            stages: [
                { name: 'L1 流动性/市值', count: l1Count },
                { name: '财务质量池', count: finaPass },
                { name: 'L2 技术面过筛', count: l2Count },
                { name: '最终候选池', count: finalCount },
            ],
            items: Array.isArray(poolJson?.items) ? poolJson.items : [],
        };

        const poolOverview = {
            l1: l1Count,
            fina_pool: finaPass,
            l2: l2Count,
            final_pool: finalCount,
            watchlist: watchlistEnriched.length,
            recommendations_formal: recommendationStatus === 'ok'
                ? recommendations.filter(r => r.watch_eligible && r.tier === 'formal').length : null,
            recommendations_conditional: recommendationStatus === 'ok'
                ? recommendations.filter(r => r.watch_eligible && r.tier === 'conditional').length : null,
            recommendations_total: recommendationStatus === 'ok' ? recommendations.length : null,
            active_positions: realSnap.ledger_status === 'ok' && !watchChanged
                ? realSnap.active.length : null,
        };

        const mktCheckRes = await safeCall(
            'market_check',
            120000,
            { command: 'market_check' },
            { forceRefresh }
        );
        const mktCheckData = (mktCheckRes.ok && mktCheckRes.data && !mktCheckRes.data.error)
            ? mktCheckRes.data : null;
        const mktBreadth = mktCheckData?.market_breadth || null;

        const latestLeftRef = findLatestMarketFile(marketDir, 'left_pool_');
        const leftJson = latestLeftRef ? safeReadJson(latestLeftRef.path, null) : null;
        const leftMeta = leftJson?._meta || {};
        const leftPool = {
            file: latestLeftRef?.name || null,
            trade_date: leftMeta.trade_date || null,
            valuation_basis: leftMeta.valuation_basis || null,
            adjustment: leftMeta.adjustment || null,
            short_rebound_count: num(leftMeta.short_rebound_count ?? leftJson?.short_rebound?.length, 0),
            quality_mispriced_count: num(leftMeta.quality_mispriced_count ?? leftJson?.quality_mispriced?.length, 0),
            total: num(leftMeta.total ?? leftJson?.items?.length, 0),
            items: Array.isArray(leftJson?.items) ? leftJson.items : [],
        };
        const flagSymbols = [
            ...(Array.isArray(funnel.items) ? funnel.items.map(it => it.code || it.symbol) : []),
            ...leftPool.items.map(it => it.code || it.symbol),
        ];
        const eventFlags = readEventFlagsLocal(flagSymbols);

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            pool_overview: poolOverview,
            market_check: mktCheckData,
            market_breadth: mktBreadth,
            left_pool: leftPool,
            event_flags: eventFlags,
            real_ledger_status: watchChanged ? 'snapshot_changed' : realSnap.ledger_status,
            recommendation_status: recommendationStatus,
            recommendation_date: recommendationDay,
            recommendation_scope: 'structured_entry_review_only',
            funnel,
            recommendations,
            latest_batch: batchJson ? {
                file: latestBatchRef?.name || null,
                meta: batchJson._meta || batchJson.meta || null,
                summary: Array.isArray(batchJson.summary) ? batchJson.summary : [],
            } : null,
            watchlist: watchlistEnriched,
            active_positions: realSnap.active.map(p => {
                const sym = String(p.symbol).slice(0, 6);
                const q = liveQuotes[sym];
                return {
                    symbol: sym,
                    name: require('./studio_store.cjs').resolveStockName(root, sym, p.name || q?.name) || p.name || q?.name || sym,
                    shares: num(p.shares, 0),
                    cost: num(p.cost, 0),
                    live_price: extractQuotePrice(q),
                    pct_chg: extractQuotePct(q),
                };
            }),
        };
    }

    function computeSwCompositeLocal(dailyFiles, pendingDays) {
        const swDoc = safeReadJson(path.join(marketDir, 'sw2021_members_cache.json'), null);
        if (!swDoc || !Array.isArray(swDoc.fields) || !Array.isArray(swDoc.items) || !swDoc.items.length) {
            return null;
        }
        const fCode = swDoc.fields.indexOf('l1_code');
        const fName = swDoc.fields.indexOf('l1_name');
        const fTs = swDoc.fields.indexOf('ts_code');
        if (fCode < 0 || fName < 0 || fTs < 0) return null;

        const stockToL1 = new Map();
        const l1Names = new Map();
        for (const row of swDoc.items) {
            if (!Array.isArray(row) || row.length !== swDoc.fields.length) continue;
            const code = String(row[fCode] || '').trim();
            const name = String(row[fName] || '').trim();
            const ts = String(row[fTs] || '').trim();
            if (!code || !name || !ts) continue;
            l1Names.set(code, name);
            if (!stockToL1.has(ts)) stockToL1.set(ts, code);
        }
        if (l1Names.size < 20) return null;

        const windowFiles = dailyFiles.slice(-20);
        const navByL1 = new Map();
        const latestCntByL1 = new Map();
        const lastRetByL1 = new Map();
        const usedDays = [];

        for (const file of windowFiles) {
            const day = file.slice('kline_daily_'.length, 'kline_daily_'.length + 8);
            const pendingFile = path.join(marketDir, `.kline_pending_${day}.json`);
            if (pendingDays.has(day) || fs.existsSync(pendingFile)) continue;
            const kd = safeReadJson(path.join(marketDir, file), null);
            if (!kd || kd._meta?.trade_date !== day || !Array.isArray(kd.fields) || !Array.isArray(kd.items)) continue;
            const ci = kd.fields.indexOf('ts_code');
            const cli = kd.fields.indexOf('close');
            const pi = kd.fields.indexOf('pre_close');
            const vi = kd.fields.indexOf('vol');
            if (ci < 0 || cli < 0 || pi < 0) continue;

            const sums = new Map();
            const cnts = new Map();
            for (const row of kd.items) {
                if (!Array.isArray(row) || row.length !== kd.fields.length) continue;
                const ts = row[ci];
                const l1 = stockToL1.get(ts);
                if (!l1) continue;
                const close = quoteNumber(row[cli]);
                const pre = quoteNumber(row[pi]);
                const vol = vi >= 0 ? quoteNumber(row[vi]) : 1;
                if (!(close > 0) || !(pre > 0) || (vi >= 0 && !(vol > 0))) continue;
                const ret = (close - pre) / pre;
                if (!Number.isFinite(ret) || Math.abs(ret) > 0.35) continue;
                sums.set(l1, (sums.get(l1) || 0) + ret);
                cnts.set(l1, (cnts.get(l1) || 0) + 1);
            }
            if (!cnts.size) continue;
            usedDays.push(day);
            for (const l1 of l1Names.keys()) {
                let series = navByL1.get(l1);
                if (!series) { series = [1000.0]; navByL1.set(l1, series); }
                const c = cnts.get(l1) || 0;
                const r = c > 0 ? (sums.get(l1) / c) : 0;
                series.push(series[series.length - 1] * (1 + r));
                latestCntByL1.set(l1, c);
                lastRetByL1.set(l1, c > 0 ? r * 100 : null);
            }
        }
        if (usedDays.length < 6) return null;

        const industries = [];
        for (const [l1, name] of l1Names.entries()) {
            const series = navByL1.get(l1);
            if (!series || series.length < 6) continue;
            const lastIdx = series.length - 1;
            const pctOver = (n) => {
                if (lastIdx < n || !(series[lastIdx - n] > 0)) return null;
                return round(((series[lastIdx] / series[lastIdx - n]) - 1) * 100, 2);
            };
            const c1 = lastRetByL1.get(l1) != null ? round(lastRetByL1.get(l1), 2) : null;
            const c5 = pctOver(5);
            const c10 = pctOver(10);
            const c20 = pctOver(20);
            let momentum = 'neutral';
            if (![c5, c10, c20].every(Number.isFinite)) momentum = 'insufficient_data';
            else if (c5 > c10 && c10 > c20 && c5 > 0) momentum = 'accelerating';
            else if (c5 < c10 && c10 < c20 && c5 < 0) momentum = 'decelerating';
            else if (c5 > 0 && c10 > 0 && c20 > 0) momentum = 'uptrend';
            else if (c5 < 0 && c10 < 0 && c20 < 0) momentum = 'downtrend';
            else if (c5 > 0 && c20 < 0) momentum = 'rebounding';
            else if (c5 < 0 && c20 > 0) momentum = 'pulling_back';
            const stkCnt = latestCntByL1.get(l1) || 0;
            industries.push({
                code: l1,
                industry: name,
                stock_count: stkCnt,
                sample_counts: { d1: stkCnt, d5: stkCnt, d10: stkCnt, d20: stkCnt },
                chg_1d: c1,
                chg_5d: c5,
                chg_10d: c10,
                chg_20d: c20,
                momentum,
            });
        }
        if (industries.length < 20) return null;
        return {
            source: 'local_kline_archive',
            source_mode: 'sw2021_constituent_composite',
            trade_date: usedDays[usedDays.length - 1],
            window_basis: 'pre_close_chained_equal_weight',
            trading_calendar_verified: false,
            window_days: {
                d5: usedDays.length >= 5 ? usedDays[usedDays.length - 5] : null,
                d10: usedDays.length >= 10 ? usedDays[usedDays.length - 10] : null,
                d20: usedDays.length >= 20 ? usedDays[usedDays.length - 20] : null,
            },
            total_industries: industries.length,
            all_industries: industries,
        };
    }

    function computeLocalSectorRotation() {
        let dailyFiles = [];
        const pendingDays = new Set();
        try {
            const names = fs.readdirSync(marketDir);
            const days = new Set();
            const today = new Date(Date.now() + 8 * 3600000)
                .toISOString().slice(0, 10).replace(/-/g, '');
            for (const name of names) {
                const match = /^(kline_daily_|kline_adj_|\.kline_pending_)([0-9]{8})\.json$/.exec(name);
                if (!match || match[2] > today) continue;
                const day = match[2];
                const iso = `${day.slice(0,4)}-${day.slice(4,6)}-${day.slice(6)}`;
                const stamp = Date.parse(`${iso}T00:00:00Z`);
                if (!Number.isFinite(stamp)
                    || new Date(stamp).toISOString().slice(0,10) !== iso) continue;
                days.add(day);
                if (match[1] === '.kline_pending_') pendingDays.add(day);
            }
            dailyFiles = [...days].sort().map(day => `kline_daily_${day}.json`);
        } catch { return null; }
        if (dailyFiles.length < 6) return null;

        // Prefer SW2021 constituent pre_close-chained composite (immune to 2026-11-23 adj_factor cliff)
        const swComposite = computeSwCompositeLocal(dailyFiles, pendingDays);
        if (swComposite) return swComposite;

        const indMap = safeReadJson(path.join(marketDir, 'industry_map.json'), null);
        if (!indMap || typeof indMap !== 'object') return null;

        const latestIdx = dailyFiles.length - 1;
        const pickIdx = offset => latestIdx - offset;
        const daySlots = {
            d0: dailyFiles[latestIdx],
            d5: dailyFiles[pickIdx(5)],
            d10: dailyFiles[pickIdx(10)],
            d20: dailyFiles[pickIdx(20)],
        };

        const loadAdjCloseMap = dailyFile => {
            const unavailable = () => ({ day: null, map: new Map() });
            if (!dailyFile) return unavailable();
            const day = dailyFile.slice('kline_daily_'.length, 'kline_daily_'.length + 8);
            const pendingFile = path.join(marketDir, `.kline_pending_${day}.json`);
            if (pendingDays.has(day) || fs.existsSync(pendingFile)) return unavailable();
            const kd = safeReadJson(path.join(marketDir, dailyFile), null);
            const ka = safeReadJson(path.join(marketDir, `kline_adj_${day}.json`), null);
            if (fs.existsSync(pendingFile)) return unavailable();
            function validSchema(doc, required) {
                return doc && doc._meta?.trade_date === day
                    && Array.isArray(doc.fields) && Array.isArray(doc.items)
                    && doc.items.length > 0
                    && new Set(doc.fields).size === doc.fields.length
                    && required.every(field => doc.fields.includes(field));
            }
            if (!validSchema(kd, ['ts_code', 'close'])
                || !validSchema(ka, ['ts_code', 'adj_factor'])) return unavailable();
            const codeIndex = kd.fields.indexOf('ts_code');
            const closeIndex = kd.fields.indexOf('close');
            const preIndex = kd.fields.indexOf('pre_close');
            const adjCodeIndex = ka.fields.indexOf('ts_code');
            const adjIndex = ka.fields.indexOf('adj_factor');
            const adjMap = new Map();
            for (const row of ka.items) {
                if (!Array.isArray(row) || row.length !== ka.fields.length) return unavailable();
                const code = row[adjCodeIndex];
                if (typeof code !== 'string' || !code || adjMap.has(code)) return unavailable();
                const factor = quoteNumber(row[adjIndex]);
                adjMap.set(code, factor !== null && factor > 0 ? factor : null);
            }
            const seen = new Set();
            const out = new Map();
            for (const row of kd.items) {
                if (!Array.isArray(row) || row.length !== kd.fields.length) return unavailable();
                const code = row[codeIndex];
                if (typeof code !== 'string' || !code || seen.has(code)) return unavailable();
                seen.add(code);
                const close = quoteNumber(row[closeIndex]);
                const adj = adjMap.get(code);
                if (!(close > 0) || !(adj > 0)
                    || !Number.isFinite(close * adj)) continue;
                const pre = preIndex < 0 ? null : quoteNumber(row[preIndex]);
                out.set(code, {
                    adjClose: close * adj,
                    pct1d: pre > 0 ? ((close - pre) / pre) * 100 : null,
                });
            }
            return out.size ? { day, map: out } : unavailable();
        };

        const s0 = loadAdjCloseMap(daySlots.d0);
        if (!s0.day) return null;
        const s5 = loadAdjCloseMap(daySlots.d5);
        const s10 = loadAdjCloseMap(daySlots.d10);
        const s20 = loadAdjCloseMap(daySlots.d20);

        const buckets = new Map();
        for (const [code, meta] of Object.entries(indMap)) {
            const ind = typeof meta === 'string' ? meta : meta?.industry;
            if (!ind) continue;
            const cur = s0.map.get(code);
            if (!cur) continue;
            let b = buckets.get(ind);
            if (!b) {
                b = { industry: ind, count: 0, s1: 0, n1: 0, s5: 0, n5: 0, s10: 0, n10: 0, s20: 0, n20: 0 };
                buckets.set(ind, b);
            }
            b.count += 1;
            if (cur.pct1d != null && Math.abs(cur.pct1d) < 35) { b.s1 += cur.pct1d; b.n1 += 1; }
            const p5 = s5.map.get(code);
            if (p5 && p5.adjClose > 0) {
                const chg = ((cur.adjClose - p5.adjClose) / p5.adjClose) * 100;
                if (Math.abs(chg) < 120) { b.s5 += chg; b.n5 += 1; }
            }
            const p10 = s10.map.get(code);
            if (p10 && p10.adjClose > 0) {
                const chg = ((cur.adjClose - p10.adjClose) / p10.adjClose) * 100;
                if (Math.abs(chg) < 200) { b.s10 += chg; b.n10 += 1; }
            }
            const p20 = s20.map.get(code);
            if (p20 && p20.adjClose > 0) {
                const chg = ((cur.adjClose - p20.adjClose) / p20.adjClose) * 100;
                if (Math.abs(chg) < 300) { b.s20 += chg; b.n20 += 1; }
            }
        }

        const industries = [];
        for (const b of buckets.values()) {
            if (b.count < 8 || Math.max(b.n5, b.n10, b.n20) < 5) continue;
            const c1 = b.n1 ? round(b.s1 / b.n1, 2) : null;
            const c5 = b.n5 >= 5 ? round(b.s5 / b.n5, 2) : null;
            const c10 = b.n10 >= 5 ? round(b.s10 / b.n10, 2) : null;
            const c20 = b.n20 >= 5 ? round(b.s20 / b.n20, 2) : null;
            let momentum = 'neutral';
            if (![c5, c10, c20].every(Number.isFinite)) momentum = 'insufficient_data';
            else if (c5 > c10 && c10 > c20 && c5 > 0) momentum = 'accelerating';
            else if (c5 < c10 && c10 < c20 && c5 < 0) momentum = 'decelerating';
            else if (c5 > 0 && c10 > 0 && c20 > 0) momentum = 'uptrend';
            else if (c5 < 0 && c10 < 0 && c20 < 0) momentum = 'downtrend';
            else if (c5 > 0 && c20 < 0) momentum = 'rebounding';
            else if (c5 < 0 && c20 > 0) momentum = 'pulling_back';
            industries.push({
                industry: b.industry,
                stock_count: b.count,
                sample_counts: { d1: b.n1, d5: b.n5, d10: b.n10, d20: b.n20 },
                chg_1d: c1,
                chg_5d: c5,
                chg_10d: c10,
                chg_20d: c20,
                momentum,
            });
        }
        if (!industries.length) return null;
        return {
            source: 'local_kline_archive',
            trade_date: s0.day,
            window_basis: 'local_snapshot_offsets',
            trading_calendar_verified: false,
            window_days: { d5: s5.day, d10: s10.day, d20: s20.day },
            total_industries: industries.length,
            all_industries: industries,
        };
    }

    async function handleSectorRotation(req) {
        const forceRefresh = req.query?.refresh === '1';
        const { data } = await cache.get('sector_rotation_local', 300000, async () => {
            const local = computeLocalSectorRotation();
            if (local) return local;
            const rotRes = await safeCall('sector_rotation', 600000, { command: 'sector_rotation' }, { forceRefresh });
            return rotRes.data || null;
        }, { forceRefresh });
        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            sector_rotation: data,
            error: data?.error || null,
        };
    }

    async function handleBlotter() {
        const realTrades = safeReadJson(path.join(root, 'trades.json'), []);
        const paperTrades = safeReadJsonl(path.join(root, 'paper_trades.jsonl')).rows;
        const reviews = safeReadJsonl(path.join(root, 'reviews.jsonl')).rows;

        const store = require('./studio_store.cjs');
        const unified = [];
        if (Array.isArray(realTrades)) {
            for (const t of realTrades) {
                if (!t || typeof t !== 'object') continue;
                unified.push({
                    domain: 'real',
                    group: 'real',
                    date: t.date || t.executed_at || '',
                    symbol: t.symbol || '',
                    name: store.resolveStockName(root, t.symbol, t.name) || t.name || '',
                    action: t.action || t.side || '',
                    price: num(t.price),
                    shares: num(t.shares),
                    pnl: num(t.pnl),
                    reason: t.reason || '',
                });
            }
        }
        for (const t of paperTrades) {
            unified.push({
                domain: 'paper',
                group: t.group || 'paper',
                date: t.date || t.recorded_at || '',
                symbol: t.symbol || '',
                name: store.resolveStockName(root, t.symbol, t.name) || t.name || '',
                action: t.action || '',
                price: num(t.price ?? t.exec_price),
                shares: num(t.shares),
                pnl: num(t.pnl),
                reason: t.reason || t.intent || t.reason_code || '',
            });
        }
        unified.sort((a, b) => String(b.date).localeCompare(String(a.date)));

        let followed = 0;
        let broke = 0;
        let unknown = 0;
        for (const r of reviews) {
            const adh = r?.process_evaluation?.plan_adherence || r?.plan_adherence || 'unknown';
            if (adh === 'followed_plan') followed += 1;
            else if (adh === 'broke_plan') broke += 1;
            else unknown += 1;
        }

        const eqRes = safeReadJsonl(path.join(root, 'exit_quality_ledger.jsonl'));
        const eqRecords = new Map();
        const exitQualityBySymbol = {};
        for (const row of eqRes.rows) {
            if (!row || typeof row !== 'object') continue;
            if (row.record_type === 'exit_quality_decision' && typeof row.quality_id === 'string' && row.quality_id) {
                eqRecords.set(row.quality_id, row);
            } else if (row.record_type === 'exit_quality_settlement' && row.quality_id && eqRecords.has(row.quality_id)) {
                const dec = eqRecords.get(row.quality_id);
                const sym = String(dec.symbol || '').slice(0, 6);
                if (!VALID_SYMBOL.test(sym) || dec.contaminated) continue;
                const horizons = row.horizons && typeof row.horizons === 'object' ? row.horizons : {};
                for (const h of [20, 10, 5]) {
                    const hv = horizons[`d${h}`];
                    if (hv && typeof hv === 'object') {
                        const prev = exitQualityBySymbol[sym];
                        if (!prev || h >= num(prev.horizon_days, 0)) {
                            exitQualityBySymbol[sym] = {
                                horizon_days: h,
                                hold_increment_net_pct: num(hv.hold_increment_net_pct),
                                post_exit_return_pct: num(hv.unconstrained_close_increment_pct ?? hv.hold_increment_net_pct),
                                decision_action: dec.decision || null,
                                ambiguous: Boolean(hv.ambiguous_same_day_stop_target),
                                settled_at: row.settled_at || null,
                            };
                        }
                        break;
                    }
                }
            } else if (row.record_type === 'settlement' && VALID_SYMBOL.test(String(row.symbol || '').slice(0, 6))) {
                const sym = String(row.symbol).slice(0, 6);
                const prev = exitQualityBySymbol[sym];
                const h = num(row.horizon_days, 0);
                if (!prev || h >= num(prev.horizon_days, 0)) {
                    exitQualityBySymbol[sym] = {
                        horizon_days: h,
                        hold_increment_net_pct: num(row.hold_increment_net_pct),
                        post_exit_return_pct: num(row.post_exit_return_pct),
                        decision_action: row.decision_action || null,
                        ambiguous: Boolean(row.ambiguous_same_day_stop_target),
                        settled_at: row.settled_at || row.recorded_at || null,
                    };
                }
            }
        }
        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            trades: unified.slice(0, 200),
            total_trades: unified.length,
            reviews: reviews.slice().reverse().map(r => (r && typeof r === 'object' ? {
                ...r,
                name: store.resolveStockName(root, r.symbol, r.name) || r.name || '',
            } : r)),
            exit_quality_by_symbol: exitQualityBySymbol,
            adherence_stats: {
                total: reviews.length,
                followed_plan: followed,
                broke_plan: broke,
                unknown,
            },
        };
    }

    async function handleHealth(req) {
        const forceRefresh = req.query?.refresh === '1';
        const [scRes, recRes] = await Promise.all([
            safeCall('self_check', 120000, { command: 'self_check' }, { forceRefresh }),
            safeCall('daily_reconcile', 60000, { command: 'daily_reconcile' }, { forceRefresh }),
        ]);
        const aqRes = await safeCall('audit_queue_7d', 60000,
            { command: 'audit_queue', params: { domain: 'all', unlinked_days: 7 } },
            { forceRefresh });
        const followupRes = await safeCall('followup_summary_v2', 30000, {
            command: 'booking_followup_review_list',
            params: { limit: 1, offset: 0 },
        }, { forceRefresh });
        const cooldowns = safeReadJson(path.join(root, 'alert_cooldowns.json'), {});
        const followup = followupRes?.data;
        const requiredStates = [
            'pending', 'leased', 'needs_review', 'not_applicable',
            'completed', 'evidence_ready',
        ];
        const requiredBuckets = [
            'historical_daily', 'current_daily', 'other_work', 'date_unverified',
        ];
        const validCount = n => Number.isSafeInteger(n) && n >= 0;
        const classified = followup?.review_classification;
        const buckets = classified?.needs_review_by_bucket;
        const countsOK = followup?.status === 'ok'
            && requiredStates.every(key => validCount(followup?.counts?.[key]));
        const classificationOK = countsOK
            && requiredBuckets.every(key => validCount(buckets?.[key]))
            && requiredBuckets.reduce((sum, key) => sum + buckets[key], 0)
                === followup.counts.needs_review
            && validCount(classified?.historical_assessed)
            && validCount(classified?.historical_close_unverified)
            && classified.historical_assessed + classified.historical_close_unverified
                <= buckets.historical_daily;
        const followupSummary = {
            status: classificationOK ? 'ok' : 'unavailable',
            total: countsOK
                ? requiredStates.reduce((sum, key) => sum + followup.counts[key], 0)
                : null,
            by_status: countsOK ? Object.fromEntries(
                requiredStates.map(key => [key, followup.counts[key]])) : null,
            classification: classificationOK ? {
                as_of_date: classified.as_of_date,
                needs_review_by_bucket: Object.fromEntries(
                    requiredBuckets.map(key => [key, buckets[key]])),
                historical_oldest_date: classified.historical_oldest_date ?? null,
                historical_assessed: classified.historical_assessed,
                historical_close_unverified: classified.historical_close_unverified,
            } : null,
            scope: 'historical_classification_only_no_status_mutation',
        };

        const studioStore = require('./studio_store.cjs');
        const studioCfgHealth = studioStore.readStudioConfig(root);
        const exHealthRes = safeReadJsonl(path.join(root, 'exit_lifecycle.jsonl'));
        const openExIds = new Set();
        const closedExIds = new Set();
        for (const r of exHealthRes.rows) {
            if (!r) continue;
            if (r.record_type === 'event' && r.event_id) openExIds.add(String(r.event_id));
            if (r.record_type === 'assessment' && r.event_id && r.action !== 'needs_evidence') closedExIds.add(String(r.event_id));
        }
        let openExitCount = 0;
        for (const eid of openExIds) {
            if (!closedExIds.has(eid)) openExitCount += 1;
        }
        const catHealthRes = safeReadJsonl(path.join(root, 'catalyst_reviews.jsonl'));
        const catLatestMap = new Map();
        for (const r of catHealthRes.rows) {
            if (r && r.catalyst_id) {
                catLatestMap.set(String(r.catalyst_id), { ...(catLatestMap.get(String(r.catalyst_id)) || {}), ...r });
            }
        }
        const todayIsoHealth = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
        let catOpenCount = 0;
        let catDueCount = 0;
        for (const c of catLatestMap.values()) {
            if (c.status === 'open') {
                catOpenCount += 1;
                if (typeof c.due_date === 'string' && c.due_date.slice(0, 10) <= todayIsoHealth) catDueCount += 1;
            }
        }

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            agent_name: studioCfgHealth.agent_name,
            self_check: scRes.data || { verdict: 'UNKNOWN', error: scRes.error },
            daily_reconcile: recRes.data || { status: 'unknown', error: recRes.error },
            audit_queue: aqRes.data || { status: 'unknown', error: aqRes.error },
            cooldowns: {
                count: cooldowns && typeof cooldowns === 'object' ? Object.keys(cooldowns).length : 0,
                keys: cooldowns && typeof cooldowns === 'object' ? Object.keys(cooldowns).slice(0, 30) : [],
            },
            followup_queue: followupSummary,
            pulse_health: readPulseHealth(),
            routine_health: (typeof getRoutineStatus === 'function' ? getRoutineStatus() : null)
                || require('./routine_scheduler.cjs').buildRoutineStatusSnapshot(root, studioCfgHealth),
            exit_lifecycle_summary: {
                total_events: openExIds.size,
                open_events: openExitCount,
            },
            catalyst_summary: {
                open_count: catOpenCount,
                due_count: catDueCount,
            },
        };
    }

    async function handleStockDrawer(req) {
        const symbol = String(req.params?.symbol || '').trim();
        if (!VALID_SYMBOL.test(symbol)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_symbol' };
        }
        const forceRefresh = req.query?.refresh === '1';
        let klineData = null;
        try {
            const directKl = await cache.get(`kline_direct:${symbol}`, 60000, () => fetchSinaKlineDirect(symbol, 120), { forceRefresh });
            klineData = directKl.data;
        } catch { /* fallback below */ }
        if (!klineData) {
            const kr = await safeCall(`kline:${symbol}`, 60000, { command: 'kline_indicators', symbol, params: { days: 120, include_bars: true } }, { forceRefresh });
            klineData = kr.data || null;
        }
        const quotes = await fetchBatchQuotes([symbol], { forceRefresh });
        const q = quotes[symbol] || null;

        const real = readRealSnapshot();
        const paper = readPaperSnapshot();
        const { byPos } = latestConfirmedPlansByPosition(real.plans);

        const realPos = real.active.find(p => p.symbol === symbol) || null;
        const paperPos = paper.active.find(p => p.symbol === symbol) || null;
        const plan = matchingPlan(realPos, byPos);
        const lifecycle = real.lifecycle.filter(e => e.symbol === symbol).slice(-15).reverse();

        const realTrades = safeReadJson(path.join(root, 'trades.json'), []);
        const markers = [];
        if (Array.isArray(realTrades)) {
            for (const t of realTrades) {
                if (t && t.symbol === symbol && t.date) {
                    markers.push({
                        time: String(t.date).slice(0, 10),
                        action: t.action || 'buy',
                        price: num(t.price),
                        shares: num(t.shares),
                        domain: 'real',
                    });
                }
            }
        }
        for (const t of paper.trades) {
            if (t && t.symbol === symbol && (t.date || t.recorded_at) && ['buy', 'sell'].includes(t.action)) {
                markers.push({
                    time: String(t.date || t.recorded_at).slice(0, 10),
                    action: t.action,
                    price: num(t.price ?? t.exec_price),
                    shares: num(t.shares),
                    domain: 'paper',
                });
            }
        }

        const liveForReview = extractQuotePrice(q) ?? num(klineData?.indicators?.['收盘']);
        const targetForReview = num(plan?.target ?? realPos?.target ?? paperPos?.target);
        let targetCrowdingReview;
        if (!(targetForReview != null && targetForReview > 0)) {
            targetCrowdingReview = {
                status: 'no_target',
                label: '未设目标位',
                recommendation: '尚未登记目标复核位，按硬止损与日常证据跟踪。',
            };
        } else if (!(liveForReview != null && liveForReview > 0)) {
            targetCrowdingReview = {
                status: 'near_target_unverified',
                label: '报价待核',
                recommendation: '当前缺少可用现价，无法判读距目标区状态。',
            };
        } else if (liveForReview < targetForReview * 0.95) {
            const distPct = round((liveForReview / targetForReview - 1) * 100, 2);
            targetCrowdingReview = {
                status: 'not_near_target',
                label: '未入目标复核区',
                distance_to_target_pct: distPct,
                recommendation: `距目标位尚有 ${distPct != null ? Math.abs(distPct).toFixed(2) : '--'}% 空间（进入 95% 区域后启动四态拥挤度判读）。`,
            };
        } else {
            const rsi6 = num(klineData?.indicators?.RSI6 ?? klineData?.indicators?.RSI);
            const dailyAmpPct = num(klineData?.indicators?.AMP_PCT);
            const dailyVolRatio = num(klineData?.indicators?.VOL_RATIO);
            const quoteDateMatch = String(q?.timestamp ?? q?.['时间戳'] ?? '').match(/^(\d{4}-\d{2}-\d{2})/);
            const quoteDate = quoteDateMatch ? quoteDateMatch[1] : null;
            const bars = Array.isArray(klineData?.bars) ? klineData.bars : [];
            const lastBar = bars.length ? bars[bars.length - 1] : null;
            const barDate = lastBar && typeof lastBar.time === 'string' ? lastBar.time.slice(0, 10) : null;
            const crossDateLag = Boolean(quoteDate && barDate && barDate < quoteDate);
            const qHigh = num(q?.high ?? q?.['最高']);
            const qLow = num(q?.low ?? q?.['最低']);
            const qPrev = num(q?.pre_close ?? q?.['昨收'] ?? lastBar?.close);
            const intradayAmpPct = (qHigh != null && qLow != null && qHigh >= qLow && qPrev != null && qPrev > 0)
                ? round(((qHigh - qLow) / qPrev) * 100, 2) : null;
            const intradayPullbackPct = (qHigh != null && qHigh > 0 && liveForReview > 0)
                ? round(((qHigh - liveForReview) / qHigh) * 100, 2) : null;

            if (crossDateLag) {
                const wideOrPullback = (intradayAmpPct != null && intradayAmpPct > 5.0)
                    || (intradayPullbackPct != null && intradayPullbackPct >= 2.0);
                targetCrowdingReview = wideOrPullback ? {
                    status: 'near_target_mixed',
                    label: '盘中宽幅 · 日K滞后',
                    reason: 'intraday_wide_swing_with_lagged_daily_bars',
                    rsi6,
                    amp_pct: intradayAmpPct,
                    prev_daily_amp_pct: dailyAmpPct,
                    intraday_pullback_pct: intradayPullbackPct,
                    vol_ratio: null,
                    cross_date_lag: true,
                    price_as_of_date: quoteDate,
                    daily_bar_as_of_date: barDate,
                    recommendation: `已入目标区且盘中宽幅/回落（振幅 ${intradayAmpPct ?? '--'}% / 自高回落 ${intradayPullbackPct ?? '--'}%）；日 K 停在 ${barDate} 滞后于报价日 ${quoteDate}，禁沿用昨日温和口径，请复核减仓或上移保护。`,
                } : {
                    status: 'near_target_unverified',
                    label: '日K滞后 · 待同日核验',
                    reason: 'daily_bars_lag_intraday_quote',
                    rsi6,
                    amp_pct: intradayAmpPct,
                    prev_daily_amp_pct: dailyAmpPct,
                    vol_ratio: null,
                    cross_date_lag: true,
                    price_as_of_date: quoteDate,
                    daily_bar_as_of_date: barDate,
                    recommendation: `已入目标区，但日 K 停在 ${barDate} 滞后于报价日 ${quoteDate}；未同日对齐前禁判温和推升，请结合当日盘中量价与资金核对。`,
                };
            } else {
                const highAmpOrVol = (dailyAmpPct != null && dailyAmpPct > 5.0) || (dailyVolRatio != null && dailyVolRatio > 1.5);
                if (rsi6 == null || (dailyAmpPct == null && dailyVolRatio == null)) {
                    targetCrowdingReview = {
                        status: 'near_target_unverified',
                        label: '证据不足 · 待人工核验',
                        rsi6,
                        amp_pct: dailyAmpPct,
                        vol_ratio: dailyVolRatio,
                        cross_date_lag: false,
                        recommendation: '已进入目标复核区，但缺 RSI6 或振幅/量比证据；禁判温和推升，请人工核对后再定减半或移线。',
                    };
                } else if (rsi6 >= 70.0 && highAmpOrVol) {
                    targetCrowdingReview = {
                        status: 'crowded_trim_half',
                        label: '拥挤衰竭 · 建议减半',
                        rsi6,
                        amp_pct: dailyAmpPct,
                        vol_ratio: dailyVolRatio,
                        cross_date_lag: false,
                        recommendation: '已入目标区且出现量价拥挤（RSI6≥70 叠加高振幅/放量），建议分批减半落袋并将余仓止损上移至保本/吊灯线。',
                    };
                } else if (highAmpOrVol) {
                    targetCrowdingReview = {
                        status: 'near_target_mixed',
                        label: '信号分歧 · 综合复核',
                        rsi6,
                        amp_pct: dailyAmpPct,
                        vol_ratio: dailyVolRatio,
                        cross_date_lag: false,
                        recommendation: '已入目标区且出现高振幅或放量（但 RSI6 未达 70 拥挤门槛），不属温和推升；请结合资金流与结构复核。',
                    };
                } else {
                    targetCrowdingReview = {
                        status: 'calm_trail_hold',
                        label: '温和推升 · 移线续持',
                        rsi6,
                        amp_pct: dailyAmpPct,
                        vol_ratio: dailyVolRatio,
                        cross_date_lag: false,
                        recommendation: '已入目标区但属低振幅温和推升（未见拥挤衰竭），建议不急于机械清仓，优先上移保护线续持。',
                    };
                }
            }
        }
        const drawerEventFlags = readEventFlagsLocal([symbol])[symbol] || [];
        let exitMemory = null;
        try {
            const exRows = safeReadJsonl(path.join(root, 'exit_lifecycle.jsonl')).rows
                .filter(r => r && String(r.symbol || '').slice(0, 6) === symbol);
            const openEvs = [];
            const closedIds = new Set();
            const asms = [];
            for (const r of exRows) {
                if (r.record_type === 'assessment') {
                    asms.push(r);
                    if (r.event_id && r.action !== 'needs_evidence') closedIds.add(String(r.event_id));
                }
            }
            for (const r of exRows) {
                if (r.record_type === 'event' && r.event_id && !closedIds.has(String(r.event_id))) {
                    openEvs.push({
                        event_id: r.event_id,
                        event_type: r.event_type,
                        observed_at: r.observed_at || r.recorded_at,
                        summary: r.summary || '',
                    });
                }
            }
            const latestAsm = asms.length ? asms[asms.length - 1] : null;
            const lcRecallRes = await safeCall(`recall:${symbol}`, 30000, {
                command: 'growth_archive',
                symbol,
                params: { action: 'recall', symbol, scenario: 'hold_vs_exit', limit: 3 },
            });
            exitMemory = {
                open_events: openEvs.slice(-5),
                latest_assessment: latestAsm ? {
                    action: latestAsm.action,
                    recorded_at: latestAsm.recorded_at,
                    forward_thesis: latestAsm.forward_thesis || '',
                    strongest_counter_evidence: latestAsm.strongest_counter_evidence || '',
                    next_review_due: latestAsm.next_review_due || null,
                    repeated_rationale_warning: Boolean(latestAsm.repeated_rationale_warning),
                } : null,
                active_lessons: Array.isArray(lcRecallRes?.data?.active_lessons) ? lcRecallRes.data.active_lessons : [],
            };
        } catch { exitMemory = null; }

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            symbol,
            quote: q,
            kline: klineData,
            real_ledger_status: real.ledger_status,
            paper_ledger_status: paper.ledger_status,
            plan_source_status: real.plan_source_status ?? 'unavailable',
            real_position: realPos ? computePositionView(realPos, q, plan, real.catalysts) : null,
            paper_position: paperPos ? computePositionView(paperPos, q, null) : null,
            exit_plan: plan,
            target_crowding_review: targetCrowdingReview,
            event_flags: drawerEventFlags,
            exit_memory: exitMemory,
            lifecycle,
            trade_markers: markers,
        };
    }

    async function handleStockExtra(req) {
        const symbol = String(req.params?.symbol || '').trim();
        if (!VALID_SYMBOL.test(symbol)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_symbol' };
        }
        const forceRefresh = req.query?.refresh === '1';
        const [flowRes, infoRes] = await Promise.all([
            safeCall(`flow:${symbol}`, 120000, { command: 'capital_flow', symbol }, { forceRefresh }),
            safeCall(`info:${symbol}`, 300000, { command: 'stock_info', symbol }, { forceRefresh }),
        ]);
        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            symbol,
            info: infoRes.data || null,
            capital_flow: flowRes.data || null,
        };
    }

    async function handleStockSizing(req) {
        const symbol = String(req.params?.symbol || '').trim();
        if (!VALID_SYMBOL.test(symbol)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_symbol' };
        }
        const entry = quoteNumber(req.query?.entry);
        const entryHigh = quoteNumber(req.query?.entry_high);
        const stopLoss = quoteNumber(req.query?.stop_loss);
        let tiers = [20000, 100000, 500000];
        if (typeof req.query?.tiers === 'string' && req.query.tiers.trim()) {
            const parsed = req.query.tiers.split(',')
                .map(x => Number(x.trim()))
                .filter(n => Number.isFinite(n) && n > 0)
                .slice(0, 6);
            if (parsed.length) tiers = parsed;
        }
        const params = { capital_tiers: tiers };
        if (entry != null && entry > 0) params.entry = entry;
        if (entryHigh != null && entryHigh > 0) params.entry_high = entryHigh;
        if (stopLoss != null && stopLoss > 0) params.stop_loss = stopLoss;
        const key = `sizing:${symbol}:${JSON.stringify(params)}`;
        const res = await safeCall(key, 30000, { command: 'position_size', symbol, params }, { forceRefresh: req.query?.refresh === '1' });
        if (!res.ok) {
            return { status: 'error', symbol, reason: res.error || 'sizing_unavailable', sizing: null };
        }
        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            symbol,
            params,
            sizing: res.data || null,
        };
    }

    async function handleSwapCompare(req) {
        const q = req.query || {};
        const curSymbol = String(q.cur_symbol || '').trim();
        const candSymbol = String(q.cand_symbol || '').trim();
        const hasCandidate = candSymbol.length > 0;
        if (!VALID_SYMBOL.test(curSymbol) || (hasCandidate && !VALID_SYMBOL.test(candSymbol))) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_symbol' };
        }
        const curPrice = quoteNumber(q.cur_price);
        const curShares = quoteNumber(q.cur_shares);
        if (!(curPrice != null && curPrice > 0)
            || !(curShares != null && Number.isSafeInteger(curShares) && curShares > 0)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_price_or_shares' };
        }
        let candPrice = null;
        if (hasCandidate) {
            candPrice = quoteNumber(q.cand_price);
            if (!(candPrice != null && candPrice > 0)) {
                return { __httpStatus: 400, status: 'error', reason: 'invalid_price_or_shares' };
            }
        }
        const curExpBlank = q.cur_exp_ret === undefined || String(q.cur_exp_ret).trim() === '';
        const curExpRet = curExpBlank ? null : quoteNumber(q.cur_exp_ret);
        if (!curExpBlank && curExpRet == null) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_expected_return' };
        }
        const candExpBlank = q.cand_exp_ret === undefined || String(q.cand_exp_ret).trim() === '';
        const candExpRet = candExpBlank ? 0 : quoteNumber(q.cand_exp_ret);
        if (hasCandidate && !candExpBlank && candExpRet == null) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_expected_return' };
        }
        const curStop = q.cur_stop === undefined || q.cur_stop === '' ? null : quoteNumber(q.cur_stop);
        const candStop = q.cand_stop === undefined || q.cand_stop === '' ? null : quoteNumber(q.cand_stop);
        const horizonDays = q.horizon_days === undefined || q.horizon_days === '' ? 20 : quoteNumber(q.horizon_days);
        const noTradeBuffer = q.no_trade_buffer_pct === undefined || q.no_trade_buffer_pct === '' ? 1.5 : quoteNumber(q.no_trade_buffer_pct);
        if (!(horizonDays != null && Number.isSafeInteger(horizonDays) && horizonDays >= 1 && horizonDays <= 250)
            || !(noTradeBuffer != null && noTradeBuffer >= 0 && noTradeBuffer <= 20)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_horizon_or_buffer' };
        }
        const hardStopTriggered = q.hard_stop_triggered === '1' || q.hard_stop_triggered === 'true';

        const currentHolding = {
            symbol: curSymbol,
            price: curPrice,
            shares: curShares,
            hard_stop_triggered: hardStopTriggered,
        };
        if (curExpRet !== null) currentHolding.expected_return_pct = curExpRet;
        if (curStop != null && curStop > 0) currentHolding.stop_loss = curStop;

        const params = {
            current_holding: currentHolding,
            horizon_days: horizonDays,
            no_trade_buffer_pct: noTradeBuffer,
        };
        if (hasCandidate) {
            const candidate = {
                symbol: candSymbol,
                price: candPrice,
                expected_return_pct: candExpRet,
            };
            if (candStop != null && candStop > 0) candidate.stop_loss = candStop;
            params.candidate = candidate;
        } else if (curExpRet === null) {
            params.candidate = null;
        } else {
            params.candidate = null;
        }
        const res = await safeCall(
            `swap_compare:${JSON.stringify(params)}`,
            15000,
            { command: 'swap_compare', params },
            { forceRefresh: q.refresh === '1' }
        );
        if (!res.ok) {
            return { status: 'error', reason: res.error || 'swap_compare_unavailable', comparison: null };
        }
        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            params,
            comparison: res.data || null,
        };
    }

    async function handleResearch() {
        const store = require('./studio_store.cjs');
        const risk = store.readRiskConfig(root) || {};
        const cfg = store.readStudioConfig(root) || {};
        const livePolicy = {
            agent_name: cfg.agent_name || '观澜',
            single_trade_risk_pct: num(risk.single_trade_risk_pct) ?? 0.02,
            daily_circuit_breaker_pct: num(risk.daily_circuit_breaker_pct) ?? 0.03,
            consecutive_loss_halt: Number.isSafeInteger(risk.consecutive_loss_halt) ? risk.consecutive_loss_halt : 3,
            min_lot_threshold: num(risk.min_lot_threshold) ?? 0.5,
            bear_policy: risk.bear_policy === 'proof_all_3' ? 'proof_all_3' : 'stop_new',
            portfolio_risk_cap_pct: 0.06,
            left_rebound_risk_pct: 0.01,
            trend_rsi6_cap: 60,
            pulse_enabled: Boolean(cfg.pulse_enabled),
            pulse_calm_seconds: Number.isFinite(cfg.pulse_calm_seconds) ? cfg.pulse_calm_seconds : 60,
            pulse_fast_seconds: Number.isFinite(cfg.pulse_fast_seconds) ? cfg.pulse_fast_seconds : 25,
            pulse_buffer_pct: num(cfg.pulse_buffer_pct) ?? 2.2,
            pulse_fast_enter_pct: num(cfg.pulse_fast_enter_pct) ?? 3.8,
            pulse_hard_stop_push_enabled: cfg.pulse_hard_stop_push_enabled !== false,
        };
        const sqlitePath = path.join(marketDir, 'research_history_v1.sqlite');
        const reportPath = path.join(root, 'docs', 'cross_cycle_ablation_report_20261219.md');
        const summaryPath = path.join(root, 'docs', 'ablation_summary_v1.json');
        const summary = safeReadJson(summaryPath, null);
        if (!summary || typeof summary !== 'object' || !summary.ablation || !Array.isArray(summary.constitution)) {
            return {
                status: 'unavailable',
                reason: 'ablation_summary_missing',
                as_of: new Date().toISOString(),
                summary_file: 'docs/ablation_summary_v1.json',
                live_policy: livePolicy,
            };
        }
        let sqliteInfo = { exists: false, size_mb: null, mtime: null };
        try {
            if (fs.existsSync(sqlitePath)) {
                const st = fs.statSync(sqlitePath);
                if (st.isFile()) {
                    sqliteInfo = {
                        exists: true,
                        size_mb: round(st.size / (1024 * 1024), 1),
                        mtime: st.mtime.toISOString(),
                    };
                }
            }
        } catch { /* ignore */ }
        let reportInfo = { exists: false, mtime: null };
        try {
            if (fs.existsSync(reportPath)) {
                const st = fs.statSync(reportPath);
                if (st.isFile()) {
                    reportInfo = { exists: true, mtime: st.mtime.toISOString() };
                }
            }
        } catch { /* ignore */ }

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            source_report: summary.source_report || 'docs/cross_cycle_ablation_report_20261219.md',
            summary_file: 'docs/ablation_summary_v1.json',
            archive: {
                ...(summary.archive && typeof summary.archive === 'object' ? summary.archive : {}),
                sqlite: sqliteInfo,
                report: reportInfo,
            },
            constitution: summary.constitution,
            ablation: summary.ablation,
            limitations: Array.isArray(summary.limitations) ? summary.limitations : [],
            exit_empirical: safeReadJson(path.join(root, 'docs', 'exit_empirical_summary_v1.json'), null),
            live_policy: livePolicy,
        };
    }

    async function handleStudioGet(req) {
        const store = require('./studio_store.cjs');
        const routineMod = require('./routine_scheduler.cjs');
        const isDemo = req?.query?.demo === '1';
        const cfg = store.readStudioConfig(root);
        const rules = store.readCustomRules(root);
        const risk = store.readRiskConfig(root);
        const agents = store.discoverAvailableAgents(root, cfg.agent_name);
        const audit = store.readRecentAudit(root, 20);
        const pulseHealthRaw = readPulseHealth();
        const pulseHealth = pulseHealthRaw && typeof pulseHealthRaw === 'object'
            ? {
                ...pulseHealthRaw,
                nearest_name: pulseHealthRaw.nearest_symbol
                    ? (store.resolveStockName(root, pulseHealthRaw.nearest_symbol, pulseHealthRaw.nearest_name) || pulseHealthRaw.nearest_symbol)
                    : null,
                recent_wakeups: Array.isArray(pulseHealthRaw.recent_wakeups)
                    ? pulseHealthRaw.recent_wakeups.map(w => {
                        if (!w || typeof w !== 'object' || typeof w.summary !== 'string') return w;
                        const replaced = w.summary.replace(/(?<![(\d])([036]\d{5})(?![)\d])/g, (m) => store.formatStockDisplay(root, m));
                        return { ...w, summary: replaced };
                    })
                    : [],
            }
            : pulseHealthRaw;
        const routineStatus = (typeof getRoutineStatus === 'function' ? getRoutineStatus() : null)
            || routineMod.buildRoutineStatusSnapshot(root, cfg);
        const real = readRealSnapshot();
        const paper = readPaperSnapshot();
        const { byPos } = latestConfirmedPlansByPosition(real.plans);
        const derivedTargets = [];
        for (const p of real.active || []) {
            const plan = matchingPlan(p, byPos);
            derivedTargets.push({
                domain: 'real',
                symbol: p.symbol,
                name: store.resolveStockName(root, p.symbol, p.name) || p.name || p.symbol,
                stop_loss: num(plan?.hard_stop ?? p.stop_loss),
                target: num(plan?.target ?? p.target),
                structure_price: num(plan?.structure_price ?? p.structure_price),
                plan_version: plan?.version ?? null,
                confirmation: plan?.confirmation || 'intraday',
                buffer_pct: cfg.pulse_buffer_pct,
            });
        }
        for (const p of paper.active || []) {
            derivedTargets.push({
                domain: 'paper',
                symbol: p.symbol,
                name: store.resolveStockName(root, p.symbol, p.name) || p.name || p.symbol,
                stop_loss: num(p.atr_stop_loss ?? p.stop_loss),
                target: num(p.target),
                structure_price: null,
                plan_version: null,
                confirmation: 'intraday',
                buffer_pct: cfg.pulse_buffer_pct,
            });
        }
        const todoRows = readPaperTodosLocal().items;
        for (const td of todoRows) {
            if (!td || td.status !== 'pending' || !td.symbol) continue;
            const tSym = String(td.symbol).slice(0, 6);
            derivedTargets.push({
                domain: 'paper_todo',
                symbol: tSym,
                name: store.resolveStockName(root, tSym, td.name) || td.name || td.kind || '模拟待办',
                stop_loss: null,
                target: num(td.trigger_price ?? td.entry_high),
                structure_price: num(td.entry_low),
                plan_version: null,
                confirmation: String(td.kind || 'todo'),
                buffer_pct: cfg.pulse_buffer_pct,
            });
        }
        const catRes = safeReadJsonl(path.join(root, 'catalyst_reviews.jsonl'));
        const catMap = new Map();
        for (const c of catRes.rows) {
            if (c && c.catalyst_id) {
                const cKey = `${c.domain || 'real'}:${c.position_id || c.symbol || ''}:${c.catalyst_id}`;
                catMap.set(cKey, { ...(catMap.get(cKey) || {}), ...c });
            }
        }
        for (const c of catMap.values()) {
            const cState = c.status || c.state;
            if (cState !== 'open') continue;
            const cSym = String(c.symbol || '').slice(0, 6);
            const cName = store.resolveStockName(root, cSym, c.name);
            derivedTargets.push({
                domain: 'catalyst',
                symbol: cSym,
                name: cName ? `${cName} · ${c.title || '待核催化'}` : (c.title || '待核催化'),
                stop_loss: null,
                target: null,
                structure_price: null,
                plan_version: null,
                confirmation: `到期 ${String(c.due_date || '--').slice(0, 10)}`,
                buffer_pct: 0,
            });
        }
        const rulesEnriched = (rules || []).map(r => (r && typeof r === 'object' ? {
            ...r,
            resolved_name: store.resolveStockName(root, r.symbol, r.name) || r.name || '',
        } : r));
        const routineDefaults = {
            patrol_v4: store.loadDefaultRoutineTemplate(root, 'patrol_v4'),
            daily_report: store.loadDefaultRoutineTemplate(root, 'daily_report'),
            blind_eval: store.loadDefaultRoutineTemplate(root, 'blind_eval'),
            monthly_review: store.loadDefaultRoutineTemplate(root, 'monthly_review'),
        };
        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            config: store.redactStudioConfigForApi(cfg, { isDemo }),
            available_agents: agents,
            presets: store.PROMPT_PRESETS,
            routine_defaults: routineDefaults,
            template_vars: store.TEMPLATE_VARS,
            safety_footers: {
                pulse: store.PULSE_SAFETY_FOOTER,
                catalyst: store.CATALYST_SAFETY_FOOTER,
                routine: store.ROUTINE_SAFETY_FOOTER,
            },
            routine_status: routineStatus,
            custom_rules: rulesEnriched,
            builtin_routine_meta: store.BUILTIN_ROUTINE_META,
            default_custom_routine_template: store.DEFAULT_CUSTOM_ROUTINE_TEMPLATE,
            derived_targets: derivedTargets,
            step_locks: Object.fromEntries(
                Object.entries(pulseHealth?.step_locks_snapshot || {}).map(([lk, lv]) => {
                    const parts = String(lk).split('|');
                    const sym = parts.length >= 2 && /^[0-9]{6}$/.test(parts[1]) ? parts[1] : '';
                    return [lk, lv && typeof lv === 'object' ? { ...lv, symbol: sym || lv.symbol || '', name: sym ? (store.resolveStockName(root, sym, lv.name) || '') : '' } : lv];
                })
            ),
            risk_config: risk,
            recent_audit: audit,
            pulse_health: pulseHealth,
        };
    }

    async function handleStudioAction(req, body) {
        const store = require('./studio_store.cjs');
        const action = String(body?.action || '').trim();
        if (action === 'save_config') {
            const res = store.saveStudioConfig(root, body.patch || {});
            if (res.status === 'ok') {
                try { applyStudioConfig?.(res.config); } catch { /* non-fatal */ }
                cache.clear();
                return { status: 'ok', config: store.redactStudioConfigForApi(res.config) };
            }
            return { __httpStatus: 400, ...res };
        }
        if (action === 'upsert_custom_routine') {
            const res = store.upsertCustomRoutine(root, body.routine || {});
            if (res.status === 'ok') {
                try { applyStudioConfig?.(res.config); } catch { /* non-fatal */ }
                cache.clear();
                return { status: 'ok', routine: res.routine, config: store.redactStudioConfigForApi(res.config) };
            }
            return { __httpStatus: 400, ...res };
        }
        if (action === 'delete_custom_routine') {
            const res = store.deleteCustomRoutine(root, body.job_id || body.id);
            if (res.status === 'ok') {
                try { applyStudioConfig?.(res.config); } catch { /* non-fatal */ }
                cache.clear();
                return { status: 'ok', deleted_id: res.deleted_id, config: store.redactStudioConfigForApi(res.config) };
            }
            return { __httpStatus: res.status === 'not_found' ? 404 : 400, ...res };
        }
        if (action === 'run_routine_now') {
            const jobId = String(body?.job_id || '').trim();
            const cfgNow = store.readStudioConfig(root);
            const isBuiltin = ['patrol_v4', 'catalyst', 'funnel_preheat', 'daily_report', 'blind_eval', 'monthly_review'].includes(jobId);
            const isCustom = Array.isArray(cfgNow.custom_routines) && cfgNow.custom_routines.some(r => r && r.id === jobId);
            if (!isBuiltin && !isCustom) {
                return { __httpStatus: 400, status: 'rejected', reason: 'unknown_routine_job' };
            }
            if (typeof runRoutineNow !== 'function') {
                return { __httpStatus: 503, status: 'unavailable', reason: 'routine_scheduler_not_initialized' };
            }
            const res = await runRoutineNow(jobId, { slotLabel: typeof body?.slot_label === 'string' ? body.slot_label.slice(0, 12) : '' });
            if (res?.status === 'rejected') return { __httpStatus: 409, ...res };
            if (res?.status === 'error') return { __httpStatus: 500, ...res };
            return res;
        }
        if (action === 'upsert_rule') {
            const res = store.upsertCustomRule(root, body.rule || {});
            if (res.status === 'ok') {
                try { invalidatePulseTargets?.(); } catch { /* non-fatal */ }
            }
            return res.status === 'ok' ? res : { __httpStatus: 400, ...res };
        }
        if (action === 'toggle_rule') {
            const res = store.toggleCustomRule(root, body.rule_id, body.enabled);
            if (res.status === 'ok') {
                try { invalidatePulseTargets?.(); } catch { /* non-fatal */ }
            }
            return res.status === 'ok' ? res : { __httpStatus: res.status === 'not_found' ? 404 : 400, ...res };
        }
        if (action === 'delete_rule') {
            const res = store.deleteCustomRule(root, body.rule_id);
            if (res.status === 'ok') {
                try { invalidatePulseTargets?.(); } catch { /* non-fatal */ }
            }
            return res.status === 'ok' ? res : { __httpStatus: res.status === 'not_found' ? 404 : 400, ...res };
        }
        if (action === 'update_risk_config') {
            const res = store.updateRiskConfig(root, body.patch || {}, body.reason);
            return res.status === 'ok' ? res : { __httpStatus: 400, ...res };
        }
        if (action === 'preview_prompt') {
            const rawKind = String(body.kind || 'pulse').trim();
            const cfg = store.readStudioConfig(root);
            const nowLabel = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
            if (['patrol_v4', 'daily_report', 'blind_eval', 'monthly_review'].includes(rawKind)) {
                const effCfg = { ...cfg, agent_name: String(body.agent_name || cfg.agent_name).slice(0, 32) };
                const prevMonthDt = new Date(Date.now() + 8 * 3600000);
                prevMonthDt.setUTCDate(1);
                prevMonthDt.setUTCMonth(prevMonthDt.getUTCMonth() - 1);
                const rendered = store.renderRoutinePrompt(root, rawKind, effCfg, {
                    target_date: nowLabel.slice(0, 10),
                    target_month: prevMonthDt.toISOString().slice(0, 7),
                    slot_label: (cfg.patrol_v4_times && cfg.patrol_v4_times[0]) || '09:35',
                }, {
                    redactSecrets: true,
                    customTemplateOverride: typeof body.template === 'string' ? body.template : null,
                });
                return { status: 'ok', kind: rawKind, rendered };
            }
            if (rawKind.startsWith('custom_')) {
                const customJob = (cfg.custom_routines || []).find(r => r && r.id === rawKind);
                if (!customJob) return { __httpStatus: 404, status: 'not_found', reason: 'custom_routine_not_found' };
                const effCfg = { ...cfg, agent_name: String(body.agent_name || cfg.agent_name).slice(0, 32) };
                const rendered = store.renderCustomRoutinePrompt(root, customJob, effCfg, {
                    target_date: nowLabel.slice(0, 10),
                }, {
                    redactSecrets: true,
                    customTemplateOverride: typeof body.template === 'string' ? body.template : null,
                });
                return { status: 'ok', kind: rawKind, rendered };
            }
            const kind = rawKind === 'catalyst' ? 'catalyst' : 'pulse';
            const real = readRealSnapshot();
            const sampleEvents = (real.active || []).slice(0, 3).map((p, i) => (
                `${i + 1}. [real/备战区] ${p.name || p.symbol}(${p.symbol}) · 目标=${p.target ?? '--'} · 止损=${p.stop_loss ?? '--'} · 距目标进入备战区`
            )).join('\n') || '1. [real/备战区] 示例标的(600000) · 距目标 1.80%';
            let lessonsText = '1. [到价续持五要素约束] 须写明前瞻理由、反证、止损与下次重审日。';
            try {
                const lRes = await safeCall('recall:preview', 5000, { command: 'growth_archive', params: { action: 'recall', scenario: kind === 'catalyst' ? 'catalyst' : 'hold_vs_exit', limit: 3 } });
                if (Array.isArray(lRes?.data?.active_lessons) && lRes.data.active_lessons.length) {
                    lessonsText = lRes.data.active_lessons.map((l, i) => `${i + 1}. [${l.title}] ${l.rule_summary}`).join('\n');
                }
            } catch { /* fallback sample */ }
            const rendered = store.renderPromptTemplate(body.template, {
                agent_name: String(body.agent_name || cfg.agent_name).slice(0, 32),
                time: nowLabel,
                target_date: nowLabel.slice(0, 10),
                events_count: Math.max(1, (real.active || []).slice(0, 3).length),
                events_list: sampleEvents,
                items_count: 1,
                due_catalysts: '1. 示例催化(600000) · 原到期日=2026-12-25 · 正式业绩预告核验',
                reviews_count: 1,
                pending_reviews: '1. [高把握看错] 600000 · judgment:demo.1 · 预测 up (70%) → 实际 down',
                relevant_lessons: lessonsText,
            }, kind);
            return { status: 'ok', kind, rendered };
        }
        return { __httpStatus: 400, status: 'rejected', reason: 'unknown_studio_action' };
    }

    async function handleArchiveGet(req) {
        const limitRaw = Number(req.query?.limit);
        const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 80;
        const res = await safeCall(`archive_overview:${limit}`, 2000, {
            command: 'growth_archive',
            params: { action: 'overview', limit },
        }, { forceRefresh: true });
        if (!res.ok) return { __httpStatus: 500, status: 'error', reason: res.error || 'archive_unavailable' };
        return res.data;
    }

    async function handleArchiveTimeline(req) {
        const symbol = String(req.params?.symbol || '').trim();
        if (!VALID_SYMBOL.test(symbol)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_symbol' };
        }
        const res = await safeCall(`archive_timeline:${symbol}`, 2000, {
            command: 'growth_archive',
            symbol,
            params: { action: 'timeline', symbol },
        }, { forceRefresh: true });
        if (!res.ok) return { __httpStatus: 500, status: 'error', reason: res.error || 'timeline_unavailable' };
        return res.data;
    }

    async function handleArchiveAction(req, body) {
        const action = String(body?.action || '').trim();
        if (!['evaluate', 'upsert_lesson', 'transition_lesson', 'record_evidence'].includes(action)) {
            return { __httpStatus: 400, status: 'rejected', reason: 'unknown_archive_action' };
        }
        const res = await safeCall(`archive_mut:${Date.now()}`, 0, {
            command: 'growth_archive',
            symbol: typeof body.symbol === 'string' && VALID_SYMBOL.test(body.symbol) ? body.symbol : undefined,
            params: { ...body, action },
        }, { forceRefresh: true });
        cache.clear();
        if (!res.ok) return { __httpStatus: 500, status: 'error', reason: res.error || 'archive_action_failed' };
        const st = res.data?.status;
        if (st === 'rejected') return { __httpStatus: 400, ...res.data };
        if (st === 'conflict') return { __httpStatus: 409, ...res.data };
        if (st === 'not_found') return { __httpStatus: 404, ...res.data };
        return res.data;
    }

    function readBodyLimited(req, maxBytes = 65536) {
        return new Promise((resolve, reject) => {
            if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
                const sz = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
                if (sz > maxBytes) return reject(Object.assign(new Error('payload_too_large'), { code: 413 }));
                return resolve(req.body);
            }
            const chunks = [];
            let total = 0;
            let tooLarge = false;
            req.on('data', chunk => {
                total += chunk.length;
                if (total > maxBytes) {
                    tooLarge = true;
                    chunks.length = 0;
                    if (total > 1024 * 1024) {
                        req.destroy();
                        reject(Object.assign(new Error('payload_too_large'), { code: 413 }));
                    }
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => {
                if (tooLarge) {
                    return reject(Object.assign(new Error('payload_too_large'), { code: 413 }));
                }
                const raw = Buffer.concat(chunks).toString('utf8').trim();
                if (!raw) return resolve({});
                try {
                    const parsed = JSON.parse(raw);
                    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                        return reject(Object.assign(new Error('invalid_json_object'), { code: 400 }));
                    }
                    resolve(parsed);
                } catch {
                    reject(Object.assign(new Error('invalid_json'), { code: 400 }));
                }
            });
            req.on('error', err => reject(err));
        });
    }

    function wrapPostJson(handler) {
        return async (req, res) => {
            applyCors(req, res);
            if (req.method === 'OPTIONS') {
                res.status(204).end();
                return;
            }
            if (req.method !== 'POST') {
                res.status(405).json({ status: 'error', reason: 'write_endpoint_post_only' });
                return;
            }
            const origin = req.headers?.origin;
            if (origin && !ALLOWED_ORIGINS.test(origin)) {
                res.status(403).json({ status: 'error', reason: 'origin_not_allowed' });
                return;
            }
            if (req.headers?.['x-guanlan-client'] !== '1') {
                res.status(403).json({ status: 'error', reason: 'missing_csrf_client_header' });
                return;
            }
            if (req.query?.demo === '1') {
                res.status(403).json({ status: 'error', reason: 'demo_mode_read_only' });
                return;
            }
            try {
                const body = await readBodyLimited(req, 65536);
                if (body?.demo === true) {
                    res.status(403).json({ status: 'error', reason: 'demo_mode_read_only' });
                    return;
                }
                const payload = await handler(req, body);
                const code = payload?.__httpStatus || 200;
                if (payload && Object.prototype.hasOwnProperty.call(payload, '__httpStatus')) {
                    delete payload.__httpStatus;
                }
                res.setHeader('Cache-Control', 'no-store');
                res.status(code).json(payload);
            } catch (err) {
                const code = err?.code === 413 ? 413 : (err?.code === 400 ? 400 : 500);
                res.status(code).json({ status: 'error', reason: err?.message || 'internal_error' });
            }
        };
    }

    function applyCors(req, res) {
        const origin = req.headers?.origin;
        if (origin && ALLOWED_ORIGINS.test(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-GuanLan-Client');
        }
    }

    function buildDemoApiResponse(routeKey, req) {
        const asOf = '2026-12-26T10:30:00+08:00';
        const demoPositions = [
            {
                position_id: 'demo.pos.1', symbol: '600036', name: '招商银行', shares: 600, cost: 41.20,
                live_price: 42.51, pct_chg: 0.45, quote_available: true, quote_time: asOf, quote_source: 'demo_synthetic',
                market_value: 25506.00, cost_value: 24720.00, unrealized_pnl: 786.00, unrealized_pnl_pct: 3.18,
                effective_stop: 39.20, ledger_stop_loss: 38.40, effective_target: 46.50, ledger_target: 46.50,
                structure_price: 40.80, catalyst_review_date: '2027-01-15', catalyst_due: false, catalyst_open_count: 1,
                open_catalysts: [{ catalyst_id: 'demo.cat.1', title: '2026年业绩快报核查', due_date: '2027-01-15', is_due: false }],
                dist_to_stop_pct: -7.79, dist_to_target_pct: 9.39, range_progress_pct: 45.3, alert_state: 'normal',
                entry_date: '2026-11-24', event_flags: [],
                exit_lifecycle: { open_events_count: 0, assessment_review_due: false, next_review_due: '2027-01-08', repeated_rationale_warning: false },
                latest_review: { verdict: 'maintain', assessed_at: '2026-12-24T15:20:00+08:00', has_proposal: false, rationale: '温和沿均线推升，正式计划硬止损 39.20 生效（高于账本 38.40）。' },
                exit_plan: {
                    version: 2, confirmation: 'close', effective_at: '2026-12-11T15:10:00+08:00',
                    hard_stop: 39.20, structure_price: 40.80, target: 46.50,
                    target_action: '到价执行拥挤度复核（温和沿轨续持 vs 拥挤减半）',
                    catalyst_review_date: '2027-01-15',
                    thesis: '金融龙头高分红安全垫厚实，日线站稳中期均线温和推升。',
                    invalidation: '收盘有效跌破 39.20，或双口径资金连续 3 日大幅净流出。',
                },
            },
            {
                position_id: 'demo.pos.2', symbol: '600900', name: '长江电力', shares: 900, cost: 27.04,
                live_price: 30.55, pct_chg: 0.87, quote_available: true, quote_time: asOf, quote_source: 'demo_synthetic',
                market_value: 27495.00, cost_value: 24336.00, unrealized_pnl: 3159.00, unrealized_pnl_pct: 12.98,
                effective_stop: 28.10, ledger_stop_loss: 26.20, effective_target: 31.00, ledger_target: 30.50,
                structure_price: 29.60, catalyst_review_date: '2026-12-26', catalyst_due: true, catalyst_open_count: 1,
                open_catalysts: [{ catalyst_id: 'demo.cat.2', title: '四季度发电量公告跟进', due_date: '2026-12-26', is_due: true }],
                dist_to_stop_pct: -8.02, dist_to_target_pct: 1.47, range_progress_pct: 84.5, alert_state: 'near_target',
                entry_date: '2026-11-18', event_flags: [],
                exit_lifecycle: { open_events_count: 1, assessment_review_due: true, next_review_due: '2026-12-26', repeated_rationale_warning: false },
                latest_review: { verdict: 'propose_revision', assessed_at: '2026-12-25T15:35:00+08:00', has_proposal: true, rationale: '临近目标 31.00 且催化到期，复核温和续持或分批锁利。' },
                exit_plan: {
                    version: 3, confirmation: 'intraday', effective_at: '2026-12-16T09:25:00+08:00',
                    hard_stop: 28.10, structure_price: 29.60, target: 31.00,
                    target_action: '接近目标执行拥挤度复核，确认放量滞涨则分批止盈',
                    catalyst_review_date: '2026-12-26',
                    thesis: '稳定公用事业现金流核心资产，吊灯保护线已上移锁定浮盈。',
                    invalidation: '盘中跌破保护止损 28.10 或基本面假设证伪。',
                },
            },
            {
                position_id: 'demo.pos.3', symbol: '601899', name: '紫金矿业', shares: 1000, cost: 16.12,
                live_price: 16.90, pct_chg: 1.93, quote_available: true, quote_time: asOf, quote_source: 'demo_synthetic',
                market_value: 16900.00, cost_value: 16120.00, unrealized_pnl: 780.00, unrealized_pnl_pct: 4.84,
                effective_stop: 15.30, ledger_stop_loss: 15.30, effective_target: 18.60, ledger_target: 18.60,
                structure_price: 16.20, catalyst_review_date: '2027-01-20', catalyst_due: false, catalyst_open_count: 1,
                open_catalysts: [{ catalyst_id: 'demo.cat.3', title: '年度业绩预告核查', due_date: '2027-01-20', is_due: false }],
                dist_to_stop_pct: -9.47, dist_to_target_pct: 10.06, range_progress_pct: 48.5, alert_state: 'normal',
                entry_date: '2026-12-02',
                event_flags: [{ level: 'YELLOW', kind: 'demo_notice', label: '演示排雷标：业绩预告窗口' }],
                exit_lifecycle: { open_events_count: 0, assessment_review_due: false, next_review_due: '2027-01-12', repeated_rationale_warning: false },
                latest_review: { verdict: 'maintain', assessed_at: '2026-12-24T15:18:00+08:00', has_proposal: false, rationale: '趋势完好，保留黄旗提示关注业绩预告窗口。' },
                exit_plan: {
                    version: 1, confirmation: 'close', effective_at: '2026-12-02T15:05:00+08:00',
                    hard_stop: 15.30, structure_price: 16.20, target: 18.60,
                    target_action: '目标位执行拥挤度复核与周期景气度核验',
                    catalyst_review_date: '2027-01-20',
                    thesis: '周期资源龙头，盈利弹性与量价推进健康。',
                    invalidation: '收盘跌破硬止损 15.30，或出现重大负向公告。',
                },
            },
        ];
        const demoPulse = {
            enabled: true,
            mode: 'fast',
            interval_seconds: 25,
            agent_name: '观澜',
            demo: true,
            nearest_symbol: '600900',
            nearest_name: '长江电力',
            nearest_dist_pct: 1.45,
            recent_wakeups: [
                {
                    at: '2026-12-26T10:18:12+08:00',
                    summary: '600900 长江电力 进入目标备战区（距 31.00 仅 1.45%）',
                    conclusion: '温和沿轨续持，保护止损维持 28.10',
                    ledger_assessment_status: 'recorded',
                },
            ],
        };
        const demoScanHealth = {
            scan_time: '2026-12-26 10:28:15',
            source: 'tencent_direct',
            degraded: false,
            active_positions_count: 3,
            positions_missing: 0,
            anomaly_count: 1,
            timings_ms: { scan_total_ms: 760 },
        };
        const demoBreadth = {
            status: 'ok',
            as_of_date: '2026-12-26',
            sample_stocks: 5120,
            breadth_regime: 'broad_strength',
            advance_ratio_pct: 62.1,
            advance_count: 3180,
            decline_count: 1740,
            flat_count: 200,
            pct_above_ma20: 54.8,
            pct_above_ma60: 48.2,
            equal_weight_return_pct: 0.89,
            hs300_return_pct: 0.35,
            ew_minus_hs300_pp: 0.54,
            limit_up_count: 74,
            limit_down_count: 6,
            limit_down_ratio_pct: 0.12,
            sector_up_count: 22,
            sector_total_count: 31,
            sector_diffusion_pct: 71.0,
        };
        const demoEntryPlans = [
            {
                judgment_id: 'demo.entry.1', symbol: '601318', name: '中国平安', valid_on: '2026-12-28',
                tier: 'formal', entry_mode: 'trend', screening_scope: 'screened_candidate',
                entry_low: 51.80, entry_high: 53.00, planned_entry: 52.60, stop_loss: 49.50, target: 58.60,
                live_price: 52.60, pct_chg: 0.64, in_position: false,
                conditions: '均线多头排列、RSI6=53.8 未追高，回踩区间缩量企稳',
                thesis: '演示合成预案：金融核心资产趋势走强且估值低位。',
                invalidation: '收盘跌破 49.50 或大盘转为空头排列。',
            },
            {
                judgment_id: 'demo.entry.2', symbol: '600519', name: '贵州茅台', valid_on: '2026-12-28',
                tier: 'conditional', entry_mode: 'quality_mispriced', screening_scope: 'screened_candidate',
                entry_low: 1480.00, entry_high: 1515.00, planned_entry: 1500.00, stop_loss: 1420.00, target: 1640.00,
                live_price: 1528.40, pct_chg: 0.85, in_position: false,
                conditions: '回踩区间且 MA10 / 5 日主力资金转正后再评估',
                thesis: '演示合成预案：五年估值低位高质量白马左侧跟踪。',
                invalidation: '收盘有效跌破 1420.00 或出现负面业绩预警。',
            },
        ];

        if (routeKey === 'overview') {
            return {
                status: 'ok', demo: true, as_of: asOf,
                indices: {
                    indices: [
                        { code: 'sh000300', name: '沪深300', price: 4018.50, pct_chg: 0.35 },
                        { code: 'sh000001', name: '上证指数', price: 3588.20, pct_chg: 0.22 },
                        { code: 'sz399001', name: '深证成指', price: 10885.64, pct_chg: 0.88 },
                        { code: 'sz399006', name: '创业板指', price: 2378.20, pct_chg: 1.12 },
                    ],
                },
                market: { trend: '交叉缠绕', risk_factor: 0.7, action: '震荡轮动：严控单笔风险预算，优先低位高质量标的', market_breadth: demoBreadth },
                market_breadth: demoBreadth,
                left_pool_summary: { trade_date: '2026-12-26', total: 43, short_rebound_count: 25, quality_mispriced_count: 18 },
                final_pool_summary: { trade_date: '2026-12-26', count: 55, l1: 1737 },
                real: { total_assets: 106341.00, total_capital: 100000.00, available_cash: 36440.00, market_value: 69901.00, total_pnl: 6341.00, total_pnl_pct: 6.34, active_count: 3, valuation_complete: true, ledger_status: 'ok' },
                paper: { total_assets: 510516.67, paper_capital: 500000.00, utilization_pct: 28.2, active_count: 4, ledger_status: 'ok' },
                strategy_policy: { rsi6_cap: 60, delegation_cap_cny: 220000, active_battlefield: '演示环境 · 左侧双轨 + 质量趋势' },
                pulse_health: demoPulse,
                scan_health: demoScanHealth,
                health: { self_check: 'MATCH', version: '5.3.0', manifest_registered: 45, code_branches: 83 },
            };
        }
        if (routeKey === 'real') {
            return {
                status: 'ok', demo: true, ledger_status: 'ok', plan_source_status: 'ok', as_of: asOf,
                account: {
                    total_assets: 106341.00, total_capital: 100000.00, market_value: 69901.00, cost_value: 65176.00,
                    available_cash: 36440.00, cumulative_dividends: 620.00, unrealized_pnl: 4725.00, realized_pnl: 1616.00,
                    total_pnl: 6341.00, total_pnl_pct: 6.34, valuation_complete: true, quotes_complete: true,
                    updated: asOf, account_updated: asOf, positions_updated: asOf,
                },
                scan_health: demoScanHealth,
                pulse_health: demoPulse,
                positions: demoPositions,
                entry_plans_meta: { scope: 'upcoming', valid_on: '2026-12-28', total: demoEntryPlans.length },
                entry_plans: demoEntryPlans,
                equity_curve: [
                    { date: '2026-10-15', cum_pnl: 420, label: '初始建仓周期' },
                    { date: '2026-10-29', cum_pnl: 1180, label: '分批止盈锁利' },
                    { date: '2026-11-12', cum_pnl: 860, label: '纪律止损回撤' },
                    { date: '2026-11-26', cum_pnl: 2340, label: '趋势主升跟进' },
                    { date: '2026-12-11', cum_pnl: 4260, label: '吊灯止损上移' },
                    { date: '2026-12-26', cum_pnl: 6341, label: '演示净值（含浮盈）' },
                ],
                closed_count: 3,
                recent_closed: [
                    { symbol: '600519', name: '贵州茅台', cost: 1480.00, close_price: 1542.00, pnl: 1180.00, close_date: '2026-11-29' },
                    { symbol: '000333', name: '美的集团', cost: 68.50, close_price: 72.10, pnl: 760.00, close_date: '2026-11-14' },
                    { symbol: '300750', name: '宁德时代', cost: 248.00, close_price: 244.60, pnl: -324.00, close_date: '2026-11-08' },
                ],
                lifecycle: [
                    { symbol: '600900', event_type: 'review_proposed', recorded_at: '2026-12-25T15:35:00+08:00', rationale: '发电量催化到期，提示复核目标位 31.00 处理' },
                    { symbol: '600036', event_type: 'exit_plan_confirmed (v2)', recorded_at: '2026-12-11T15:10:00+08:00', rationale: '保护止损上移至 39.20，增设结构复核位 40.80' },
                    { symbol: '601899', event_type: 'fill_imported (buy)', recorded_at: '2026-12-02T10:25:00+08:00', rationale: '周期质量趋势过筛建仓 1000 股 @ 16.12' },
                    { symbol: '600519', event_type: 'position_closed', recorded_at: '2026-11-29T14:50:00+08:00', rationale: '目标区间止盈结清，净盈亏 +1,180.00 元' },
                ],
                exit_lifecycle_summary: { tracked_positions: 3, open_events_total: 1, due_count: 1 },
            };
        }
        if (routeKey === 'paper') {
            return {
                status: 'ok', demo: true, ledger_status: 'ok', trade_source_status: 'ok', inventory_status: 'matched',
                group_history_complete: true, inventory_conflicts: [], sale_history_complete: true, recorded_sell_count: 6,
                as_of: asOf,
                account: {
                    paper_capital: 500000.00, available_cash: 359078.20, market_value: 151438.47, total_assets: 510516.67,
                    realized_pnl: 5026.67, unrealized_pnl: 5490.00, utilization_pct: 28.2, valuation_complete: true,
                    updated: asOf, account_updated: asOf, positions_updated: asOf,
                },
                groups: [
                    { group: 'exp', active_count: 2, closed_count: 4, wins: 3, losses: 1, win_rate_pct: 75.0, realized_pnl: 4120.00, unrealized_pnl: 4690.00 },
                    { group: 'ctrl_a', active_count: 1, closed_count: 2, wins: 1, losses: 1, win_rate_pct: 50.0, realized_pnl: 560.00, unrealized_pnl: 980.00 },
                    { group: 'ctrl_b', active_count: 1, closed_count: 2, wins: 1, losses: 1, win_rate_pct: 50.0, realized_pnl: 346.67, unrealized_pnl: -180.00 },
                ],
                track_breakdown: {
                    trend: { active_count: 1, trade_count: 5, realized_pnl: 2290.00 },
                    mean_reversion: { active_count: 0, trade_count: 2, realized_pnl: 840.00 },
                    quality_mispriced: { active_count: 2, trade_count: 4, realized_pnl: 3442.40 },
                    unclassified: { active_count: 1, trade_count: 3, realized_pnl: -1545.73 },
                },
                fee_friction: { recorded_fee_count: 14, total_fee_cny: 168.40, reference_note: '含印花税、佣金及过户费的模拟演示口径。' },
                experiment_quality: {
                    status: 'ok',
                    groups: {
                        exp: { status: 'insufficient', usable_return_samples: 4, excluded_reviews: 0, comparison_eligible: true, equal_weight_net_return: 0.0312 },
                        ctrl_a: { status: 'insufficient', usable_return_samples: 2, excluded_reviews: 0, comparison_eligible: true, equal_weight_net_return: 0.0085 },
                        ctrl_b: { status: 'insufficient', usable_return_samples: 2, excluded_reviews: 0, comparison_eligible: true, equal_weight_net_return: 0.0042 },
                    },
                },
                equity_curve: [
                    { date: '2026-10-12', cum_pnl: 0, label: '演示模拟启动' },
                    { date: '2026-10-26', cum_pnl: 1820, label: '首轮趋势止盈' },
                    { date: '2026-11-09', cum_pnl: 1240, label: '回撤与纪律止损' },
                    { date: '2026-11-23', cum_pnl: 4680, label: '错杀反弹兑现' },
                    { date: '2026-12-07', cum_pnl: 7940, label: '多仓顺势推升' },
                    { date: '2026-12-26', cum_pnl: 10516.67, label: '演示模拟累计' },
                ],
                positions: [
                    { symbol: '600519', name: '贵州茅台', group: 'exp', intent: 'quality_mispriced', shares: 100, cost: 1482.50, live_price: 1528.40, unrealized_pnl: 4590.00, unrealized_pnl_pct: 3.10, stop_loss: 1420.00, target: 1640.00, pending_action: null },
                    { symbol: '601318', name: '中国平安', group: 'exp', intent: 'trend_follow', shares: 700, cost: 51.90, live_price: 52.60, unrealized_pnl: 490.00, unrealized_pnl_pct: 1.35, stop_loss: 49.50, target: 58.60, pending_action: null },
                    { symbol: '600887', name: '伊利股份', group: 'ctrl_a', intent: 'intuition', shares: 400, cost: 28.03, live_price: 28.15, unrealized_pnl: 48.00, unrealized_pnl_pct: 0.43, stop_loss: 26.50, target: 31.20, pending_action: null },
                    { symbol: '000858', name: '五粮液', group: 'ctrl_b', intent: 'random_baseline', shares: 100, cost: 134.21, live_price: 133.20, unrealized_pnl: -101.00, unrealized_pnl_pct: -0.75, stop_loss: 127.50, target: 147.60, pending_action: null },
                ],
                paper_todos: {
                    pending_count: 2, total_count: 2,
                    items: [
                        {
                            todo_id: 'demo.todo.1', valid_on: '2026-12-28', kind: 'partial_profit', group: 'exp',
                            symbol: '600900', name: '长江电力', intent: 'partial_profit',
                            conditions: '演示待办：盘中现价 ≥ 31.00 执行首次减半止盈，余仓上移保护止损',
                            status: 'pending', trigger_price: 31.00, trigger_direction: 'at_or_above', planned_shares: 200,
                        },
                        {
                            todo_id: 'demo.todo.2', valid_on: '2026-12-28', kind: 'exp_entry_watch', group: 'exp',
                            symbol: '600519', name: '贵州茅台', intent: 'quality_mispriced',
                            conditions: '演示待办：回踩 1480-1515 企稳且资金转正再评估试单',
                            status: 'pending', entry_low: 1480.00, entry_high: 1515.00, stop_loss: 1420.00, target: 1640.00, entry_mode: 'quality_mispriced',
                        },
                    ],
                },
                closed_count: 3,
                recent_closed: [
                    { symbol: '600900', name: '长江电力', group: 'exp', intent: 'trend_follow', cost: 26.80, close_price: 29.10, pnl: 2290.00, close_date: '2026-12-10' },
                    { symbol: '000333', name: '美的集团', group: 'exp', intent: 'quality_mispriced', cost: 72.10, close_price: 78.40, pnl: 2360.20, close_date: '2026-12-03' },
                    { symbol: '300750', name: '宁德时代', group: 'ctrl_b', intent: 'random_baseline', cost: 241.00, close_price: 256.00, pnl: 1922.20, close_date: '2026-11-28' },
                ],
                slippage: { exec_delayed: { count: 1, total_cny: -12.40 }, delayed_execution: { count: 0, total_cny: 0 } },
            };
        }
        if (routeKey === 'calibration') {
            return {
                status: 'ok', demo: true, as_of: asOf,
                report: { directional: { matched: 6, brier_score: 0.184 }, blind_eval_appendix: { verdict: 'INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY', paired_summary: { matured_paired_count: 3 } }, six_dim_index: {} },
                judgments: [], pending_settlement: [],
                exit_quality_summary: { total_records: 8, valid_settled_count: 4, min_skill_samples: 30, contaminated_excluded_count: 0, verdict: 'INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY' },
            };
        }
        if (routeKey === 'market') {
            const demoRecommendations = [
                { symbol: '600519', name: '贵州茅台', tier: 'conditional', tier_label: '条件复核', entry_mode: 'quality_mispriced', date: '2026-12-26', review_status: 'review_conditions', watch_eligible: true, in_position: false, entry_low: 1480.00, entry_high: 1515.00, stop_loss: 1420.00, target: 1640.00, live_price: 1528.40, pct_chg: 0.85, conditions: '演示数据：等待回踩 MA10 且 5 日主力资金转正，估值位于近五年 24% 分位。' },
                { symbol: '000858', name: '五粮液', tier: 'conditional', tier_label: '条件复核', entry_mode: 'mean_reversion', date: '2026-12-26', review_status: 'review_conditions', watch_eligible: true, in_position: false, entry_low: 128.00, entry_high: 132.00, stop_loss: 121.50, target: 148.00, live_price: 133.20, pct_chg: 1.12, conditions: '演示数据：短期超跌企稳、地量比 0.62，待公告核查完成。' },
                { symbol: '601318', name: '中国平安', tier: 'formal', tier_label: '正式推荐', entry_mode: 'trend', date: '2026-12-26', review_status: 'review_entry', watch_eligible: true, in_position: false, entry_low: 51.80, entry_high: 53.00, stop_loss: 49.50, target: 58.60, live_price: 52.60, pct_chg: 0.64, conditions: '演示数据：均线多头、RSI6=53.8 未追高，单笔含费风险不超过 2%。' },
                { symbol: '601888', name: '中国中免', tier: 'research_only', tier_label: '仅供参考', entry_mode: 'quality_mispriced', date: '2026-12-26', review_status: 'research_only', watch_eligible: false, in_position: false, entry_low: null, entry_high: null, stop_loss: 62.00, target: 79.00, live_price: 68.40, pct_chg: -0.45, conditions: '演示数据：基本面修复斜率待验证，暂列观察名单。' },
                { symbol: '600036', name: '招商银行', tier: 'conditional', tier_label: '条件复核', entry_mode: 'trend', date: '2026-12-26', review_status: 'already_held', watch_eligible: false, in_position: true, position_shares: 600, entry_low: 40.90, entry_high: 41.30, stop_loss: 39.20, target: 46.50, live_price: 42.51, pct_chg: 0.45, conditions: '演示数据：已有实盘持仓，自动停止首次建仓提醒。' },
            ];
            const demoLeftItems = [
                { code: '600519', name: '贵州茅台', industry: '食品饮料', tracks: ['quality_mispriced'], metrics: { rsi6: 38.4, bias20: -3.2, vol_dry60: 0.68, pe_ttm: 22.1 } },
                { code: '000858', name: '五粮液', industry: '食品饮料', tracks: ['short_rebound', 'quality_mispriced'], metrics: { rsi6: 29.6, bias20: -5.8, vol_dry60: 0.62, pe_ttm: 16.4 } },
                { code: '600887', name: '伊利股份', industry: '食品饮料', tracks: ['quality_mispriced'], metrics: { rsi6: 41.2, bias20: -2.4, vol_dry60: 0.74, pe_ttm: 15.8 } },
                { code: '601888', name: '中国中免', industry: '商贸零售', tracks: ['short_rebound'], metrics: { rsi6: 33.0, bias20: -4.9, vol_dry60: 0.65, pe_ttm: 24.6 } },
                { code: '000651', name: '格力电器', industry: '家用电器', tracks: ['quality_mispriced'], metrics: { rsi6: 27.4, bias20: -6.1, vol_dry60: 0.59, pe_ttm: 8.2 } },
                { code: '600276', name: '恒瑞医药', industry: '医药生物', tracks: ['quality_mispriced'], metrics: { rsi6: 39.5, bias20: -2.9, vol_dry60: 0.71, pe_ttm: 36.2 } },
            ];
            const demoFinalItems = [
                { code: '601318', name: '中国平安', industry: '非银金融' },
                { code: '600036', name: '招商银行', industry: '银行' },
                { code: '600900', name: '长江电力', industry: '公用事业' },
                { code: '000333', name: '美的集团', industry: '家用电器' },
                { code: '300750', name: '宁德时代', industry: '电力设备' },
                { code: '600309', name: '万华化学', industry: '基础化工' },
            ];
            return {
                status: 'ok', demo: true, as_of: asOf,
                recommendation_status: 'ok', recommendation_date: '2026-12-26', real_ledger_status: 'ok',
                market_check: { trend: '交叉缠绕', risk_factor: 0.7, action: '中性震荡：严控单笔风险预算，优先低位高质量标的', market_breadth: demoBreadth },
                market_breadth: demoBreadth,
                active_positions: demoPositions.map(p => p.symbol),
                watchlist: [
                    { symbol: '600036', name: '招商银行', live_price: 42.51, pct_chg: 0.45, added: '2026-07-30', in_position: true },
                    { symbol: '600900', name: '长江电力', live_price: 30.55, pct_chg: 0.87, added: '2026-08-15', in_position: true },
                    { symbol: '000333', name: '美的集团', live_price: 83.98, pct_chg: 1.24, added: '2026-09-02', in_position: false },
                    { symbol: '600519', name: '贵州茅台', live_price: 1528.40, pct_chg: 0.85, added: '2026-09-18', in_position: false },
                    { symbol: '601318', name: '中国平安', live_price: 52.60, pct_chg: 0.64, added: '2026-10-08', in_position: false },
                    { symbol: '000858', name: '五粮液', live_price: 133.20, pct_chg: 1.12, added: '2026-10-21', in_position: false },
                    { symbol: '300750', name: '宁德时代', live_price: 256.80, pct_chg: 2.04, added: '2026-11-04', in_position: false },
                    { symbol: '600887', name: '伊利股份', live_price: 28.15, pct_chg: -0.21, added: '2026-11-19', in_position: false },
                ],
                recommendations: demoRecommendations,
                left_pool: { status: 'ok', trade_date: '2026-12-26', valuation_basis: 'sqlite_3y_pct', total: 43, short_rebound_count: 25, quality_mispriced_count: 18, items: demoLeftItems },
                event_flags: { '601888': [{ level: 'RED', kind: 'demo_unlock', label: '近30日解禁(演示)' }] },
                latest_batch: {
                    summary: [
                        { symbol: '601318', verdict: 'PASS', reason: 'ROE 稳健、估值低位、RSI6=53.8' },
                        { symbol: '600036', verdict: 'PASS', reason: '高股息安全垫，均线温和多头' },
                        { symbol: '600900', verdict: 'PASS', reason: '现金流充裕，波动率低' },
                        { symbol: '000333', verdict: 'PASS', reason: '出口景气延续，双口径资金正流入' },
                        { symbol: '300750', verdict: '仅研究', screening_scope: 'research_only', reason: '龙头趋势待量能进一步确认' },
                        { symbol: '600309', verdict: 'PASS', reason: '化工龙头估值修复，均线拐头' },
                    ],
                },
                pool_overview: { l1: 1737, fina_pool: 368, l2: 284, final_pool: 55, watchlist: 8, recommendations_formal: 1, recommendations_conditional: 3, recommendations_total: 5, active_positions: 3 },
                funnel: {
                    trade_date: '2026-12-26', policy: 'cashflow-v2', items: demoFinalItems,
                    stages: [
                        { name: 'L1 流动性/市值池', count: 1737 },
                        { name: '财务合格池', count: 368 },
                        { name: 'L2 技术面过筛', count: 284 },
                        { name: '最终趋势终池', count: 55 },
                    ],
                },
                sector_rotation: { status: 'ok', all_sectors: [] },
            };
        }
        if (routeKey === 'sector_rotation') {
            const rawSectors = [
                ['电子', 5.82, 8.40, 12.15, 420], ['通信', 4.65, 6.92, 9.80, 130],
                ['计算机', 3.94, 5.18, 7.62, 330], ['家用电器', 3.21, 4.45, 6.10, 95],
                ['电力设备', 2.88, 3.60, 4.95, 340], ['医药生物', 2.41, 2.95, 3.40, 460],
                ['食品饮料', 2.05, 1.80, 2.15, 120], ['银行', 1.72, 2.54, 4.30, 42],
                ['机械设备', 1.38, 1.90, 2.45, 510], ['非银金融', 1.04, 1.65, 3.10, 86],
                ['公用事业', 0.85, 1.40, 2.88, 130], ['汽车', 0.62, 0.95, 1.25, 255],
                ['社会服务', 0.25, -0.40, 0.80, 78], ['商贸零售', -0.18, -0.65, -0.92, 102],
                ['农林牧渔', -0.42, -1.10, -0.55, 108], ['交通运输', -0.78, -1.25, -1.80, 125],
                ['基础化工', -1.15, -1.70, -2.10, 390], ['建筑材料', -1.48, -2.05, -2.65, 72],
                ['环保', -1.72, -2.20, -2.90, 128], ['有色金属', -2.08, -1.95, -1.40, 135],
                ['钢铁', -2.35, -2.85, -3.40, 45], ['石油石化', -2.68, -3.10, -3.85, 48],
                ['房地产', -3.12, -3.95, -4.60, 106], ['煤炭', -3.55, -4.20, -5.15, 36],
            ];
            return {
                status: 'ok', demo: true,
                sector_rotation: {
                    status: 'ok', mode: 'full_rotation', source_mode: 'sw2021_constituent_composite',
                    data_as_of: '2026-12-26', calendar_verified: true, total_sectors: rawSectors.length,
                    basis_dates: { '5': '2026-12-19', '10': '2026-12-12', '20': '2026-11-28' },
                    period_coverage: { '5': rawSectors.length, '10': rawSectors.length, '20': rawSectors.length },
                    all_sectors: rawSectors.map(([name, d5, d10, d20, cnt]) => ({
                        name, industry: name, chg_5d: d5, chg_10d: d10, chg_20d: d20, stock_count: cnt,
                        momentum: d5 >= 2 ? '强势领涨' : (d5 >= 0 ? '温和轮动' : '短期回调'),
                    })),
                },
            };
        }
        if (routeKey === 'research') {
            const summary = safeReadJson(path.join(root, 'docs', 'ablation_summary_v1.json'), null);
            const exEmp = safeReadJson(path.join(root, 'docs', 'exit_empirical_summary_v1.json'), null);
            const fallbackSummary = {
                archive: { eval_days: 660, eval_period: '2024-04-01 ~ 2026-12-18', hs300_eval_return_pct: 10.99, daily_days: 718, daily_basic_days: 718, moneyflow_days: 718, hs300_rows: 778, simulation_groups: '150+', runtime_sec: 146.5 },
                constitution: [],
                ablation: { c2_cycles: { windows: [] }, c5_rsi_oos: [], c1_bear_gate: { rows: [] }, c4_capital_tiers: [], c3_exits: [] },
                limitations: ['演示模式展示随包公开历史研究摘要，未读取任何私有账本。'],
            };
            const eff = (summary && typeof summary === 'object') ? summary : fallbackSummary;
            return {
                status: 'ok', demo: true, as_of: asOf,
                source_report: eff.source_report || 'docs/ablation_summary_v1.json',
                summary_file: 'docs/ablation_summary_v1.json',
                archive: {
                    ...(eff.archive && typeof eff.archive === 'object' ? eff.archive : {}),
                    sqlite: { exists: true, size_mb: 1014.4, mtime: asOf },
                    report: { exists: true, mtime: asOf },
                },
                constitution: Array.isArray(eff.constitution) ? eff.constitution : [],
                ablation: eff.ablation || {},
                limitations: Array.isArray(eff.limitations) ? eff.limitations : [],
                exit_empirical: exEmp,
                live_policy: {
                    agent_name: '观澜', single_trade_risk_pct: 0.02, daily_circuit_breaker_pct: 0.03,
                    consecutive_loss_halt: 3, min_lot_threshold: 0.5, bear_policy: 'stop_new',
                    portfolio_risk_cap_pct: 0.06, left_rebound_risk_pct: 0.01, trend_rsi6_cap: 60,
                    pulse_enabled: true, pulse_calm_seconds: 60, pulse_fast_seconds: 25,
                    pulse_buffer_pct: 2.2, pulse_fast_enter_pct: 3.8, pulse_hard_stop_push_enabled: true,
                },
            };
        }
        if (routeKey === 'blotter') {
            return { status: 'ok', demo: true, as_of: asOf, trades: [], reviews: [] };
        }
        if (routeKey === 'health') {
            return {
                status: 'ok', demo: true, as_of: asOf, agent_name: '观澜',
                self_check: { verdict: 'MATCH', declared_version: '5.3.0', manifest_registered: 45, code_branches: 83, main_py_sha256: 'demo000000000000' },
                daily_reconcile: { status: 'PASS', note: '演示模式纯合成健康快照' },
                audit_queue: { status: 'ok', unlinked_executions: [] },
                cooldowns: { count: 0 }, followup_queue: { status: 'ok', total: 0, by_status: {} },
                pulse_health: demoPulse,
                routine_health: { routines_enabled: true, jobs: [{ enabled: true }, { enabled: true }, { enabled: true }, { enabled: true }, { enabled: true }] },
                catalyst_summary: { open_count: 3, due_count: 1 },
                exit_lifecycle_summary: { open_events: 1, total_events: 12 },
            };
        }
        if (routeKey === 'studio') {
            const store = require('./studio_store.cjs');
            const rtJobs = [
                { id: 'patrol_v4', label: '盘中主角坐镇巡检', builtin: true, self_enabled: true, enabled: true, has_prompt: true, prompt_customized: false, mode_label: '临时会话', status_code: 'ok', status_label_cn: '今日已完成', next_run_text: '12-28 09:35', last_run: { at: '2026-12-25T14:46:12+08:00', summary: '已完成 14:45 尾盘巡检，3 笔实盘持仓未触线' } },
                { id: 'catalyst', label: '晚间静默内务（结算/催化/自评）', builtin: true, self_enabled: true, enabled: true, has_prompt: true, prompt_customized: false, mode_label: '临时会话', status_code: 'ok', status_label_cn: '昨日已完成', next_run_text: '今日 19:30', last_run: { at: '2026-12-25T19:31:40+08:00', summary: '到期自动结算 2 笔、核验催化 1 条、提交错题自评 1 条' } },
                { id: 'funnel_preheat', label: '盘后漏斗预热', builtin: true, self_enabled: true, enabled: true, has_prompt: false, mode_label: '纯Python 0-Token', status_code: 'ok', status_label_cn: '昨日已完成', next_run_text: '12-28 20:45', last_run: { at: '2026-12-25T20:48:05+08:00', summary: 'L1=1737 → 财务=368 → 终池=55，左侧双轨=43' } },
                { id: 'daily_report', label: '盘后四栏研究日报', builtin: true, self_enabled: true, enabled: true, has_prompt: true, prompt_customized: true, mode_label: '异步委托', status_code: 'ok', status_label_cn: '昨日已完成', next_run_text: '12-28 21:05', last_run: { at: '2026-12-25T21:18:32+08:00', summary: '两包直读完毕，邮件与企微推送回执均为已送达' } },
                { id: 'blind_eval', label: '独立盲评实验', builtin: true, self_enabled: true, enabled: true, has_prompt: true, prompt_customized: false, mode_label: '隔离会话', status_code: 'skipped', status_label_cn: '0盲包跳过', next_run_text: '12-28 21:30', last_run: { at: '2026-12-25T21:30:02+08:00', summary: '今日待评盲包为 0，自动 0-Token 跳过' } },
                { id: 'monthly_review', label: '月度进化复盘报告', builtin: true, self_enabled: true, enabled: true, has_prompt: true, prompt_customized: false, mode_label: '异步委托', status_code: 'idle', status_label_cn: '待命中', next_run_text: '01-01 20:00' },
                { id: 'custom_weekend_scan', label: '周末行业景气度深研', builtin: false, self_enabled: true, enabled: true, has_prompt: true, prompt_customized: true, schedule_text: '每周六 10:00', mode_label: '自定义任务', status_code: 'idle', status_label_cn: '待命中', next_run_text: '12-27 10:00' },
            ];
            return {
                status: 'ok', demo: true, as_of: asOf,
                config: {
                    agent_name: '观澜', pulse_enabled: true, pulse_calm_seconds: 60, pulse_fast_seconds: 25,
                    pulse_buffer_pct: 2.2, pulse_fast_enter_pct: 3.8, pulse_hard_stop_push_enabled: true,
                    wecom_user_id_configured: true, wecom_user_id_masked: 'demo***', routines_enabled: true,
                    patrol_v4_times: ['09:35', '10:30', '13:30', '14:45'], catalyst_check_time: '19:30',
                    funnel_preheat_time: '20:45', daily_report_time: '21:05', blind_eval_time: '21:30',
                    monthly_review_day: 1, monthly_review_time: '20:00',
                    custom_routines: [{ id: 'custom_weekend_scan', name: '周末行业景气度深研', prompt_template: '请基于本周 SW2021 轮动与财报预告，整理下周重点观察的 3 个行业主线。' }],
                    pulse_prompt_template: '检测到 {{symbol}} {{name}} 进入备战区，请核查最新公告与资金流并更新复核结论。',
                },
                available_agents: ['观澜', '演示Agent'],
                routine_status: {
                    enabled: true, has_running: false, jobs: rtJobs,
                    recent_runs: [
                        {
                            job_id: 'daily_report', job_label: '盘后四栏研究日报', status: 'ok', status_label_cn: '已完成',
                            at: '2026-12-25T21:18:32+08:00', duration_seconds: 184,
                            summary: '两包直读完毕，3 笔实盘持仓复核完成，双渠道投递成功',
                            steps: [
                                { ok: true, at: '21:05:04', text: '校验交易日历：2026-12-25 为正常交易日' },
                                { ok: true, at: '21:05:38', text: '读取 daily_pack 聚合事实包与候选池（耗时 32.8s）' },
                                { ok: true, at: '21:12:15', text: '完成 600036 招商银行 / 600900 长江电力 / 601899 紫金矿业 逐仓复核' },
                                { ok: true, at: '21:18:32', text: '邮件与企微通道回执均已送达' },
                            ],
                        },
                        {
                            job_id: 'catalyst', job_label: '晚间静默内务（结算/催化/自评）', status: 'ok', status_label_cn: '已完成',
                            at: '2026-12-25T19:31:40+08:00', duration_seconds: 95,
                            summary: '到期结算 2 笔、核验催化 1 条、提交错题自评 1 条',
                            steps: [
                                { ok: true, at: '19:30:05', text: '扫描到期判断：发现 2 笔满 20 日窗口待结算' },
                                { ok: true, at: '19:31:40', text: '已静默写回成长档案库，未打扰用户' },
                            ],
                        },
                    ],
                },
                presets: store.PROMPT_PRESETS || {},
                template_vars: store.TEMPLATE_VARS || {},
                routine_defaults: {},
                safety_footers: {
                    pulse: '安全护栏：禁止自动执行实盘买卖、严禁伪造报价或绕过冷却账本。',
                    routine: '安全护栏：实盘由用户拍板，仅在授权范围内管理模拟盘与通知。',
                },
                custom_rules: [
                    { rule_id: 'demo.r1', enabled: true, archived: false, symbol: '600519', resolved_name: '贵州茅台', rule_type: 'price_at_or_below', threshold: 1500.00, cooldown_mode: 'daily_cooldown', action_mode: 'wakeup', note_for_agent: '回踩左侧区间时复核主力资金流向', trigger_count: 1 },
                    { rule_id: 'demo.r2', enabled: true, archived: false, symbol: '', resolved_name: '月初风控自查', rule_type: 'date_followup', trigger_date: '2027-01-04', cooldown_mode: 'once_archive', action_mode: 'log_only', note_for_agent: '核对 2027 年首月仓位风险预算与熔断线', trigger_count: 0 },
                ],
                builtin_routine_meta: [], default_custom_routine_template: '请执行演示自定义研究任务。',
                derived_targets: demoPositions.map(p => ({
                    domain: 'real', symbol: p.symbol, name: p.name, stop_loss: p.effective_stop, target: p.effective_target,
                    structure_price: p.structure_price, plan_version: p.exit_plan.version, confirmation: p.exit_plan.confirmation, buffer_pct: 2.2,
                })),
                step_locks: {},
                risk_config: { single_trade_risk_pct: 0.02, daily_circuit_breaker_pct: 0.03, consecutive_loss_halt: 3, min_lot_threshold: 0.5, bear_policy: 'stop_new', _bear_policy_provenance: '660日跨周期消融实证（demo 只读展示）' },
                recent_audit: [],
                pulse_health: demoPulse,
            };
        }
        if (routeKey === 'archive') {
            return {
                status: 'ok', demo: true, as_of: asOf,
                growth_scorecard: {
                    stage1_calibration: { observed_hit_rate_pct: 61.5, matched_count: 26, avg_brier: 0.184, blind_spots: ['追高 RSI6>65'] },
                    stage2_lessons: { active: 2, hardened: 2, trial: 1, retired: 1, promotion_ready_count: 1, demotion_warning_count: 0 },
                    stage3_checklist: { total_injected_pool: 4, active_rules: 3, pinned_warnings: 2 },
                    stage4_alignment: { self_vs_partner_delta: -0.25, agent_eval_count: 14, partner_eval_count: 6, quadrant_agreement_pct: 83.3 },
                },
                pending_self_reviews: {
                    total_pending: 2, high_priority_miss_count: 1,
                    items: [
                        { target_kind: 'judgment', target_id: 'demo.j.miss1', symbol: '300750', name: '宁德时代', priority: 3, priority_label: '高优错题', summary: '高估突破持续性，20日窗口收跌 -1.37%，需复核当时量价证据。' },
                        { target_kind: 'catalyst', target_id: 'demo.c.1', symbol: '600900', name: '长江电力', priority: 2, priority_label: '催化待复核', summary: '四季度发电量公告窗口到期，等待正式披露核销。' },
                    ],
                },
                lessons: [
                    { lesson_id: 'lsn.seed.rsi6_60', title: '趋势轨 RSI6 ≤ 60 防追高红线', category: 'entry_selection', stage: 'hardened', applicable_regime: 'all', scenarios: ['entry'], symbol_labels: ['全部通用'], rule_summary: '趋势轨新开仓严格遵守 Wilder RSI6 ≤ 60，禁放宽至 70+ 追高。', support_count: 6, counter_count: 0, pinned: true, evidence_ref: '660日 3折样本外实证', updated_at: '2026-12-19' },
                    { lesson_id: 'lsn.seed.bear_stop_new', title: '空头期趋势轨严停新仓，转研左侧双轨', category: 'sizing_and_risk', stage: 'hardened', applicable_regime: 'bear', scenarios: ['entry', 'risk_sizing'], symbol_labels: ['全部通用'], rule_summary: '大盘确认空头排列时趋势轨停开新仓，机会研究转向超跌与优质错杀双轨。', support_count: 5, counter_count: 0, pinned: true, evidence_ref: '660日跨周期消融实证', updated_at: '2026-12-22' },
                    { lesson_id: 'lsn.demo.trial_ready', title: '左侧错杀标的需确认资金连续两日收窄流出', category: 'entry_selection', stage: 'trial', applicable_regime: 'oscillating', scenarios: ['entry'], symbol_labels: ['600519 贵州茅台', '000858 五粮液'], rule_summary: '仅凭低估值分位易过早接刀，结合大单净流出显著收窄后企稳胜率更高。', support_count: 3, counter_count: 0, promotion_ready: true, pinned: false, evidence_ref: '演示：已满足 3 次支持且跨 2 个标的', updated_at: '2026-12-25' },
                    { lesson_id: 'lsn.seed.early_be3_falsified', title: '浮盈 +3% 立即提保本止损（已证伪）', category: 'hold_and_exit', stage: 'retired', applicable_regime: 'all', scenarios: ['hold_vs_exit'], symbol_labels: ['全部通用'], rule_summary: '旧直觉认为涨 3% 就提保本最安全；校准实证显示趋势轨胜率仅 16.9%（均值 -0.70%），极易被正常波动洗出，改用浮盈 ≥10% 再锁盈。', support_count: 0, counter_count: 3, pinned: false, evidence_ref: 'docs/exit_empirical_report_20261225.md', updated_at: '2026-12-26' },
                ],
                cabinets: {
                    entry_judgments: [
                        { target_kind: 'judgment', target_id: 'demo.j.1', symbol: '600036', name: '招商银行', record_kind: 'directional_forecast', timestamp: '2026-11-24T10:15:00+08:00', thesis: '演示档案：高分红金融龙头回踩 MA20 企稳，20 日看涨概率 65%。', evaluations: { agent: { process_score: 4, quadrant: 'good_process_good_outcome', note: '入场位置与止损纪律均合规。' }, partner: { process_score: 4, quadrant: 'good_process_good_outcome', note: '逻辑清晰，控制好了仓位。' } } },
                    ],
                    exit_decisions: [], catalyst_verifications: [], trade_reviews: [],
                },
            };
        }
        if (routeKey === 'archive_timeline') {
            const sym = String(req?.params?.symbol || '600036');
            return {
                status: 'ok', demo: true, symbol: sym, name: sym === '600036' ? '招商银行' : `演示标的${sym}`,
                events: [
                    { kind: 'judgment', timestamp: '2026-11-24T10:08:00+08:00', title: '买前首判与入场预案', detail: '质量趋势过筛，设定买入区间 40.90–41.30、硬止损 38.40、目标 46.50。' },
                    { kind: 'exit_event', timestamp: '2026-11-24T10:15:00+08:00', title: '演示建仓成交 600 股 @ 41.20', detail: '按 2% 单笔含费风险预算计算整手上限，落账并启动退出计划 V1。' },
                    { kind: 'exit_assessment', timestamp: '2026-12-11T15:10:00+08:00', title: '棘轮上移保护止损 V1 → V2', detail: '浮盈扩大后将硬止损由 38.40 上移至 39.20，增设结构位 40.80。' },
                    { kind: 'catalyst', timestamp: '2026-12-24T15:20:00+08:00', title: '日常复评：温和沿轨续持', detail: 'RSI6=54.2 健康，下一催化节点锁定 2027-01-15 业绩快报。' },
                ],
            };
        }
        if (routeKey === 'stock_sizing') {
            const sym = String(req?.params?.symbol || '600036');
            return {
                status: 'ok', demo: true, symbol: sym,
                sizing: {
                    shares_final: 600, stop_loss: 39.20, risk_yuan: 1998.60,
                    capital_tiers: [
                        { capital: 20000, shares_final: 100, conservative_zone_shares: 100, risk_yuan: 342.40, action: 'OK' },
                        { capital: 100000, shares_final: 600, conservative_zone_shares: 500, risk_yuan: 1998.60, action: 'OK' },
                        { capital: 500000, shares_final: 2900, conservative_zone_shares: 2500, risk_yuan: 9632.80, action: 'OK' },
                    ],
                },
            };
        }
        if (routeKey === 'stock' || routeKey === 'stock_extra') {
            const sym = String(req?.params?.symbol || '600036');
            const dp = demoPositions.find(p => p.symbol === sym) || { symbol: sym, name: `演示标的${sym}`, live_price: 42.51, pct_chg: 0.45, cost: 41.20, effective_stop: 39.20, effective_target: 46.50, structure_price: 40.80, shares: 600, unrealized_pnl_pct: 3.18 };
            if (routeKey === 'stock_extra') {
                return {
                    status: 'ok', demo: true, symbol: sym,
                    info: { '行业': '银行', 'PE(TTM)': 7.0, 'PB': 0.91, '总市值': '10,720亿' },
                    capital_flow: {
                        recent_5days: [
                            { trade_date: '2026-12-20', large_plus_extra_large_net: -6200, active_order_net: -4100 },
                            { trade_date: '2026-12-23', large_plus_extra_large_net: 8400, active_order_net: 5200 },
                            { trade_date: '2026-12-24', large_plus_extra_large_net: 12100, active_order_net: 7900 },
                            { trade_date: '2026-12-25', large_plus_extra_large_net: 4300, active_order_net: 2800 },
                            { trade_date: '2026-12-26', large_plus_extra_large_net: 9600, active_order_net: 6400 },
                        ],
                    },
                    event_flags: [],
                };
            }
            const bars = [];
            const closes = [];
            let curMs = new Date('2026-08-18T00:00:00Z').getTime();
            for (let i = 0; i < 90; i++) {
                let dt = new Date(curMs);
                while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) {
                    curMs += 86400000;
                    dt = new Date(curMs);
                }
                const tStr = dt.toISOString().slice(0, 10);
                curMs += 86400000;
                const drift = -0.06 + (i / 89) * 0.10;
                const wave = Math.sin(i * 0.34) * 0.025 + Math.cos(i * 0.17) * 0.018;
                const rawClose = dp.live_price * (1 + drift + wave * (1 - i / 120));
                closes.push(i === 89 ? dp.live_price : Number(rawClose.toFixed(2)));
                const cl = closes[i];
                const prev = i > 0 ? closes[i - 1] : cl * 0.996;
                const op = Number((prev + (cl - prev) * 0.3).toFixed(2));
                const hi = Number((Math.max(op, cl) * (1 + 0.008 + (i % 5) * 0.002)).toFixed(2));
                const lo = Number((Math.min(op, cl) * (1 - 0.008 - (i % 4) * 0.002)).toFixed(2));
                const sma = (n) => i + 1 >= n ? Number((closes.slice(i + 1 - n, i + 1).reduce((a, b) => a + b, 0) / n).toFixed(2)) : null;
                const ma20 = sma(20);
                let std20 = 0;
                if (ma20 !== null) {
                    const sl = closes.slice(i - 19, i + 1);
                    std20 = Math.sqrt(sl.reduce((a, b) => a + (b - ma20) ** 2, 0) / 20);
                }
                const rsi6 = i >= 6 ? Number((50 + Math.sin(i * 0.42) * 16 + (cl > prev ? 6 : -5)).toFixed(1)) : null;
                bars.push({
                    time: tStr, open: op, high: hi, low: lo, close: cl,
                    ma5: sma(5), ma10: sma(10), ma20, ma60: sma(60),
                    boll_up: ma20 !== null ? Number((ma20 + 2 * std20).toFixed(2)) : null,
                    boll_dn: ma20 !== null ? Number((ma20 - 2 * std20).toFixed(2)) : null,
                    rsi6: i === 89 ? 54.2 : (rsi6 !== null ? Math.max(18, Math.min(82, rsi6)) : null),
                });
            }
            const entryTime = bars[Math.max(0, bars.length - 25)].time;
            return {
                status: 'ok', demo: true, symbol: sym, as_of: asOf,
                real_ledger_status: 'ok', plan_source_status: 'ok', paper_ledger_status: 'ok',
                quote: { symbol: sym, name: dp.name, price: dp.live_price, pct_chg: dp.pct_chg, timestamp: '2026-12-26 10:30:00', source: 'demo_synthetic' },
                kline: {
                    indicators: { '收盘': dp.live_price, RSI6: 54.2, RSI: 54.2, ATR: 0.74, BIAS20: 1.18 },
                    summary: { '均线排列': '多头温和沿轨' },
                    bars,
                },
                real_position: demoPositions.some(p => p.symbol === sym) ? dp : null,
                exit_plan: dp.exit_plan || null,
                target_crowding_review: {
                    status: 'not_near_target', label: '未近目标 · 常规监控', rsi6: 54.2, amp_pct: 1.65, vol_ratio: 0.96,
                    recommendation: '距目标尚有 +9.39% 空间，RSI6 位于 60 红线以内，继续按正式计划持有观察。',
                },
                exit_memory: {
                    open_events: [],
                    latest_assessment: {
                        action: 'hold', next_review_due: '2027-01-08', repeated_rationale_warning: false,
                        forward_thesis: '业绩快报前估值安全垫厚，双口径资金温和回流。',
                        strongest_counter_evidence: '若银行业净息差超预期下行或跌破 39.20 立即退出。',
                    },
                    active_lessons: [
                        { title: '趋势轨 RSI6 ≤ 60 防追高红线', rule_summary: '当前 RSI6=54.2，未触及过热区间。' },
                        { title: '到价续持五要素约束', rule_summary: '下审日 2027-01-08，已记录最强反证与新增变化。' },
                    ],
                },
                trade_markers: [{ time: entryTime, action: 'buy', domain: 'real', price: dp.cost }],
                lifecycle: [
                    { event_type: 'exit_plan_confirmed (v2)', recorded_at: '2026-12-11T15:10:00+08:00', rationale: '保护止损上移至 39.20，增设结构位 40.80' },
                    { event_type: 'fill_imported (buy)', recorded_at: '2026-11-24T10:15:00+08:00', rationale: '演示建仓 600 股 @ 41.20' },
                ],
                event_flags: [],
            };
        }
        return { status: 'ok', demo: true, as_of: asOf };
    }
    function wrapJson(handler, demoRouteKey = null) {
        return async (req, res) => {
            applyCors(req, res);
            if (req.method === 'OPTIONS') {
                res.status(204).end();
                return;
            }
            if (req.method !== 'GET') {
                res.status(405).json({ status: 'error', reason: 'read_only_endpoint_get_only' });
                return;
            }
            try {
                // Backend-level strict demo isolation: NEVER read real ledgers or call real tools under ?demo=1!
                const payload = (req.query?.demo === '1' && demoRouteKey)
                    ? buildDemoApiResponse(demoRouteKey, req)
                    : await handler(req);
                const code = payload?.__httpStatus || 200;
                if (payload && Object.prototype.hasOwnProperty.call(payload, '__httpStatus')) {
                    delete payload.__httpStatus;
                }
                res.setHeader('Cache-Control', 'no-store');
                res.status(code).json(payload);
            } catch (err) {
                res.status(500).json({ status: 'error', reason: 'internal_error', message: err?.message || String(err) });
            }
        };
    }

    function serveStatic(req, res) {
        applyCors(req, res);
        if (req.method !== 'GET') {
            res.status(405).end('Method Not Allowed');
            return;
        }
        const rawSub = (req.path || '/').replace(/^\/+/, '');
        const rel = rawSub === '' ? 'index.html' : rawSub;
        const resolved = path.resolve(uiDir, rel);
        if (!resolved.startsWith(uiDir + path.sep) && resolved !== uiDir) {
            res.status(403).end('Forbidden');
            return;
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
            res.status(404).end('Not Found');
            return;
        }
        const ext = path.extname(resolved).toLowerCase();
        res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
        res.setHeader('Cache-Control', rel.startsWith('vendor/') ? 'public, max-age=86400' : 'no-cache');
        fs.createReadStream(resolved).pipe(res);
    }

    function mount(app) {
        app.all('/guanlan/api/overview', wrapJson(handleOverview, 'overview'));
        app.all('/guanlan/api/real', wrapJson(handleReal, 'real'));
        app.all('/guanlan/api/paper', wrapJson(handlePaper, 'paper'));
        app.all('/guanlan/api/calibration', wrapJson(handleCalibration, 'calibration'));
        app.all('/guanlan/api/market', wrapJson(handleMarket, 'market'));
        app.all('/guanlan/api/sector-rotation', wrapJson(handleSectorRotation, 'sector_rotation'));
        app.all('/guanlan/api/blotter', wrapJson(handleBlotter, 'blotter'));
        app.all('/guanlan/api/health', wrapJson(handleHealth, 'health'));
        app.all('/guanlan/api/research', wrapJson(handleResearch, 'research'));
        app.all('/guanlan/api/swap-compare', wrapJson(handleSwapCompare));
        app.all('/guanlan/api/studio/action', wrapPostJson(handleStudioAction));
        app.all('/guanlan/api/studio', wrapJson(handleStudioGet, 'studio'));
        app.all('/guanlan/api/archive/action', wrapPostJson(handleArchiveAction));
        app.all('/guanlan/api/archive/timeline/:symbol', wrapJson(handleArchiveTimeline, 'archive_timeline'));
        app.all('/guanlan/api/archive', wrapJson(handleArchiveGet, 'archive'));
        app.all('/guanlan/api/stock/:symbol/sizing', wrapJson(handleStockSizing, 'stock_sizing'));
        app.all('/guanlan/api/stock/:symbol/extra', wrapJson(handleStockExtra, 'stock_extra'));
        app.all('/guanlan/api/stock/:symbol', wrapJson(handleStockDrawer, 'stock'));
        // API fallback after registered endpoints. Prefix middleware works
        // with Express 4/5 and the local server without wildcard parsing.
        app.use('/guanlan/api', (req, res) => {
            applyCors(req, res);
            if (req.method !== 'GET') {
                res.status(405).json({ status: 'error', reason: 'read_only_endpoint_get_only' });
                return;
            }
            res.status(404).json({ status: 'error', reason: 'unknown_guanlan_api_endpoint' });
        });

        app.get('/guanlan', (req, res, next) => {
            // Express matches both /guanlan and /guanlan/ by default.
            // A slash-terminated request must fall through to static serving.
            if (req.path.endsWith('/')) return next();
            const orig = req.originalUrl || req.url || '/guanlan';
            const queryAt = orig.indexOf('?');
            const query = queryAt < 0 ? '' : orig.slice(queryAt);
            const prefix = req.baseUrl || '';
            return res.redirect(302, `${prefix}/guanlan/${query}`);
        });
        app.use('/guanlan', serveStatic);
    }

    function mountApi(app) {
        app.all('/api/overview', wrapJson(handleOverview, 'overview'));
        app.all('/api/real', wrapJson(handleReal, 'real'));
        app.all('/api/paper', wrapJson(handlePaper, 'paper'));
        app.all('/api/calibration', wrapJson(handleCalibration, 'calibration'));
        app.all('/api/market', wrapJson(handleMarket, 'market'));
        app.all('/api/sector-rotation', wrapJson(handleSectorRotation, 'sector_rotation'));
        app.all('/api/blotter', wrapJson(handleBlotter, 'blotter'));
        app.all('/api/health', wrapJson(handleHealth, 'health'));
        app.all('/api/research', wrapJson(handleResearch, 'research'));
        app.all('/api/swap-compare', wrapJson(handleSwapCompare));
        app.all('/api/studio/action', wrapPostJson(handleStudioAction));
        app.all('/api/studio', wrapJson(handleStudioGet, 'studio'));
        app.all('/api/archive/action', wrapPostJson(handleArchiveAction));
        app.all('/api/archive/timeline/:symbol', wrapJson(handleArchiveTimeline, 'archive_timeline'));
        app.all('/api/archive', wrapJson(handleArchiveGet, 'archive'));
        app.all('/api/stock/:symbol/sizing', wrapJson(handleStockSizing, 'stock_sizing'));
        app.all('/api/stock/:symbol/extra', wrapJson(handleStockExtra, 'stock_extra'));
        app.all('/api/stock/:symbol', wrapJson(handleStockDrawer, 'stock'));
        app.use('/api', (req, res) => {
            applyCors(req, res);
            if (req.method !== 'GET') {
                res.status(405).json({ status: 'error', reason: 'read_only_endpoint_get_only' });
                return;
            }
            res.status(404).json({ status: 'error', reason: 'unknown_guanlan_api_endpoint' });
        });
    }

    return {
        mount,
        mountApi,
        handlers: {
            handleOverview,
            handleReal,
            handlePaper,
            handleCalibration,
            handleMarket,
            handleBlotter,
            handleHealth,
            handleResearch,
            handleSwapCompare,
            handleStudioGet,
            handleStudioAction,
            handleArchiveGet,
            handleArchiveTimeline,
            handleArchiveAction,
            handleStockDrawer,
            handleStockSizing,
        },
        cache,
    };
}

function startLocalUiServer({ root, callTool, port = 6088, host = '127.0.0.1', getPulseStatus = null, getPulseQuotes = null, applyStudioConfig = null, invalidatePulseTargets = null, getRoutineStatus = null, runRoutineNow = null }) {
    const http = require('node:http');
    const routes = [];
    const middlewares = [];
    const miniApp = {
        all(pattern, handler) { routes.push({ method: 'ALL', pattern, handler }); },
        get(pattern, handler) { routes.push({ method: 'GET', pattern, handler }); },
        use(prefix, handler) { middlewares.push({ prefix, handler }); },
    };
    const router = createGuanLanRouter({ root, callTool, getPulseStatus, getPulseQuotes, applyStudioConfig, invalidatePulseTargets, getRoutineStatus, runRoutineNow });
    router.mount(miniApp);

    const server = http.createServer(async (req, res) => {
        try {
            const urlObj = new URL(req.url, `http://${req.headers.host || `${host}:${port}`}`);
            req.originalUrl = req.url;
            req.path = urlObj.pathname;
            req.query = Object.fromEntries(urlObj.searchParams.entries());
            req.params = {};
            res.status = (code) => { res.statusCode = code; return res; };
            res.json = (obj) => {
                if (!res.headersSent) res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.end(JSON.stringify(obj));
            };
            res.redirect = (code, loc) => {
                res.statusCode = code;
                res.setHeader('Location', loc);
                res.end();
            };

            if (req.path === '/') {
                res.redirect(302, '/guanlan/');
                return;
            }
            for (const r of routes) {
                if (r.method !== 'ALL' && r.method !== req.method) continue;
                if (r.pattern === req.path) {
                    await r.handler(req, res);
                    return;
                }
                if (r.pattern === '/guanlan/api/archive/timeline/:symbol' && req.path.startsWith('/guanlan/api/archive/timeline/')) {
                    req.params.symbol = decodeURIComponent(req.path.slice('/guanlan/api/archive/timeline/'.length));
                    await r.handler(req, res);
                    return;
                }
                if (r.pattern === '/guanlan/api/stock/:symbol/sizing' && req.path.startsWith('/guanlan/api/stock/') && req.path.endsWith('/sizing')) {
                    req.params.symbol = decodeURIComponent(req.path.slice('/guanlan/api/stock/'.length, -'/sizing'.length));
                    await r.handler(req, res);
                    return;
                }
                if (r.pattern === '/guanlan/api/stock/:symbol/extra' && req.path.startsWith('/guanlan/api/stock/') && req.path.endsWith('/extra')) {
                    req.params.symbol = decodeURIComponent(req.path.slice('/guanlan/api/stock/'.length, -'/extra'.length));
                    await r.handler(req, res);
                    return;
                }
                if (r.pattern === '/guanlan/api/stock/:symbol' && req.path.startsWith('/guanlan/api/stock/') && !req.path.endsWith('/extra') && !req.path.endsWith('/sizing')) {
                    req.params.symbol = decodeURIComponent(req.path.slice('/guanlan/api/stock/'.length));
                    await r.handler(req, res);
                    return;
                }

            }
            for (const m of middlewares) {
                if (req.path === m.prefix || req.path.startsWith(m.prefix + '/')) {
                    req.path = req.path.slice(m.prefix.length) || '/';
                    await m.handler(req, res);
                    return;
                }
            }
            res.statusCode = 404;
            res.end('Not Found');
        } catch (err) {
            if (!res.headersSent) {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.end(JSON.stringify({ status: 'error', message: err?.message || String(err) }));
            }
        }
    });

    server.on('error', (err) => {
        console.warn(`[GuanLan UI] Local server on ${host}:${port} skipped/error: ${err.message}`);
    });
    server.listen(port, host, () => {
        console.log(`[GuanLan UI] Terminal ready at http://${host}:${port}/guanlan/`);
    });
    return {
        server,
        router,
        close() {
            router.cache.clear();
            try { server.close(); } catch { /* ignore */ }
        },
    };
}

if (require.main === module) {
    const { spawn } = require('node:child_process');
    const root = __dirname;
    const env = { ...process.env };
    try {
        const envPath = path.join(root, 'config.env');
        if (fs.existsSync(envPath)) {
            for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
                const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
                if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
            }
        }
    } catch { /* ignore */ }

    const callTool = (args) => new Promise((resolve, reject) => {
        const child = spawn('python', [path.join(root, 'main.py')], { cwd: root, env, windowsHide: true });
        let out = '';
        let err = '';
        child.stdout.on('data', d => { out += d.toString('utf8'); });
        child.stderr.on('data', d => { err += d.toString('utf8'); });
        child.on('error', reject);
        child.on('close', () => {
            try { resolve(JSON.parse(out.trim().split(/\r?\n/).pop())); }
            catch { reject(new Error(err || out || 'python_parse_failed')); }
        });
        child.stdin.write(JSON.stringify(args));
        child.stdin.end();
    });
    const port = Number(process.env.GUANLAN_UI_PORT) || 6088;
    startLocalUiServer({ root, callTool, port, host: '127.0.0.1' });
}

module.exports = {
    createGuanLanRouter,
    createSingleFlightCache,
    computePositionView,
    fetchSinaQuotesDirect,
    startLocalUiServer,
};
