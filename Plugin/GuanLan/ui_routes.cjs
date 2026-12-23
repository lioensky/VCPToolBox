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

function computePositionView(pos, quote, plan) {
    const shares = num(pos.shares, 0);
    const cost = num(pos.cost, 0);
    const livePrice = extractQuotePrice(quote);
    const pctChg = extractQuotePct(quote);
    const ledgerStopLoss = quoteNumber(pos.stop_loss);
    const ledgerTarget = quoteNumber(pos.target);
    const stopLoss = quoteNumber(plan?.hard_stop ?? pos.stop_loss);
    const target = quoteNumber(plan?.target ?? pos.target);
    const structurePrice = quoteNumber(plan?.structure_price);
    const catalystReviewDate = (plan && typeof plan.catalyst_review_date === 'string'
        && plan.catalyst_review_date.trim()) ? plan.catalyst_review_date.trim() : null;
    const todayChinaIso = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const catalystDue = Boolean(catalystReviewDate && catalystReviewDate <= todayChinaIso);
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
        dist_to_stop_pct: distToStopPct,
        dist_to_target_pct: distToTargetPct,
        range_progress_pct: rangeProgress,
        alert_state: alertState,
        exit_plan: plan || null,
    };
}

function createGuanLanRouter({ root, callTool, cache = createSingleFlightCache() }) {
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
                if (p.status === 'closed') {
                    closed.push(p);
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
                active.push(p);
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
        return {
            ...core,
            plans: plans.skipped ? [] : plans.rows,
            plan_source_status: plans.skipped ? 'invalid' : (plans.exists ? 'ok' : 'missing'),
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

    async function handleReal(req) {
        const forceRefresh = req.query?.refresh === '1';
        const real = readRealSnapshot();
        if (real.ledger_status !== 'ok') return unavailablePortfolio(real);
        const quotes = await fetchBatchQuotes(real.active.map(p => p.symbol), { forceRefresh });
        const { byPos } = latestConfirmedPlansByPosition(real.plans);
        const reviewMap = readLatestFollowupReviews();
        const realFlags = readEventFlagsLocal(real.active.map(p => p.symbol));

        const activePositions = real.active.map(p => {
            const plan = matchingPlan(p, byPos);
            const view = computePositionView(p, quotes[p.symbol], plan);
            const sym = String(p.symbol || '').slice(0, 6);
            return {
                ...view,
                latest_review: (p.position_id && reviewMap.get(p.position_id)) || null,
                event_flags: realFlags[sym] || [],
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
            positions: activePositions,
            equity_curve: realCurve,
            closed_count: real.closed.length,
            recent_closed: real.closed.slice(-15).reverse(),
            lifecycle: real.lifecycle.slice(-30).reverse(),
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

        const resultsByKey = new Map();
        for (const r of rData.rows) {
            if (r.judgment_id) resultsByKey.set(r.judgment_id, r);
            if (r.symbol && r.window_end) resultsByKey.set(`${r.symbol}|${r.window_end}`, r);
        }

        const today = new Date().toISOString().slice(0, 10);
        const compactJudgments = jData.rows.slice().reverse().slice(0, 120).map(j => {
            const matched = (j.judgment_id && resultsByKey.get(j.judgment_id))
                || (j.symbol && j.time_window_end && resultsByKey.get(`${j.symbol}|${j.time_window_end}`))
                || null;
            let daysLeft = null;
            if (j.time_window_end && !matched) {
                const diff = Math.ceil((Date.parse(j.time_window_end) - Date.parse(today)) / 86400000);
                if (Number.isFinite(diff)) daysLeft = diff;
            }
            return {
                judgment_id: j.judgment_id || null,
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
                outcome: matched ? {
                    actual_direction: matched.actual_direction ?? matched.horizon_direction ?? null,
                    actual_return: num(matched.actual_return ?? matched.horizon_return),
                    path_outcome: matched.path_outcome || null,
                } : null,
            };
        });

        // Build reliability curve buckets from settled directional forecasts
        const bucketDefs = [
            { label: '0.50-0.59', min: 0.50, max: 0.60, mid: 0.55 },
            { label: '0.60-0.69', min: 0.60, max: 0.70, mid: 0.65 },
            { label: '0.70-0.79', min: 0.70, max: 0.80, mid: 0.75 },
            { label: '0.80-1.00', min: 0.80, max: 1.01, mid: 0.85 },
        ];
        const curve = bucketDefs.map(b => {
            const items = compactJudgments.filter(j =>
                j.settled && j.record_kind === 'directional_forecast'
                && j.probability != null && j.probability >= b.min && j.probability < b.max
            );
            const hits = items.filter(j => j.outcome?.actual_direction === j.direction).length;
            return {
                bucket: b.label,
                predicted: b.mid,
                actual: items.length ? round(hits / items.length, 3) : null,
                count: items.length,
            };
        });

        const blindRes = await safeCall(
            `blind_eval:${month || 'all'}`,
            60000,
            { command: 'blind_eval', params: month ? { action: 'report', month } : { action: 'report' } },
            { forceRefresh }
        );

        const blindLedger = safeReadJsonl(path.join(root, 'blind_eval_ledger.jsonl'));
        const blindRecent = blindLedger.rows.slice().reverse().slice(0, 20).map(row => {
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

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            month: month || 'all',
            report: calRes.data || null,
            six_dim_index: calRes.data?.six_dim_index || null,
            blind_eval: blindRes.ok ? (blindRes.data || null) : null,
            blind_eval_recent: blindRecent,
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
                    name: p.name || q?.name || sym,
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

        const unified = [];
        if (Array.isArray(realTrades)) {
            for (const t of realTrades) {
                if (!t || typeof t !== 'object') continue;
                unified.push({
                    domain: 'real',
                    group: 'real',
                    date: t.date || t.executed_at || '',
                    symbol: t.symbol || '',
                    name: t.name || '',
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
                name: t.name || '',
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

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            trades: unified.slice(0, 200),
            total_trades: unified.length,
            reviews: reviews.slice().reverse(),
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

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            self_check: scRes.data || { verdict: 'UNKNOWN', error: scRes.error },
            daily_reconcile: recRes.data || { status: 'unknown', error: recRes.error },
            audit_queue: aqRes.data || { status: 'unknown', error: aqRes.error },
            cooldowns: {
                count: cooldowns && typeof cooldowns === 'object' ? Object.keys(cooldowns).length : 0,
                keys: cooldowns && typeof cooldowns === 'object' ? Object.keys(cooldowns).slice(0, 30) : [],
            },
            followup_queue: followupSummary,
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
            const ampPct = num(klineData?.indicators?.AMP_PCT);
            const volRatio = num(klineData?.indicators?.VOL_RATIO);
            const highAmpOrVol = (ampPct != null && ampPct > 5.0) || (volRatio != null && volRatio > 1.5);
            if (rsi6 == null || (ampPct == null && volRatio == null)) {
                targetCrowdingReview = {
                    status: 'near_target_unverified',
                    label: '证据不足 · 待人工核验',
                    rsi6,
                    amp_pct: ampPct,
                    vol_ratio: volRatio,
                    recommendation: '已进入目标复核区，但缺 RSI6 或振幅/量比证据；禁判温和推升，请人工核对后再定减半或移线。',
                };
            } else if (rsi6 >= 70.0 && highAmpOrVol) {
                targetCrowdingReview = {
                    status: 'crowded_trim_half',
                    label: '拥挤衰竭 · 建议减半',
                    rsi6,
                    amp_pct: ampPct,
                    vol_ratio: volRatio,
                    recommendation: '已入目标区且出现量价拥挤（RSI6≥70 叠加高振幅/放量），建议分批减半落袋并将余仓止损上移至保本/吊灯线。',
                };
            } else if (highAmpOrVol) {
                targetCrowdingReview = {
                    status: 'near_target_mixed',
                    label: '信号分歧 · 综合复核',
                    rsi6,
                    amp_pct: ampPct,
                    vol_ratio: volRatio,
                    recommendation: '已入目标区且出现高振幅或放量（但 RSI6 未达 70 拥挤门槛），不属温和推升；请结合资金流与结构复核。',
                };
            } else {
                targetCrowdingReview = {
                    status: 'calm_trail_hold',
                    label: '温和推升 · 移线续持',
                    rsi6,
                    amp_pct: ampPct,
                    vol_ratio: volRatio,
                    recommendation: '已入目标区但属低振幅温和推升（未见拥挤衰竭），建议不急于机械清仓，优先上移保护线续持。',
                };
            }
        }
        const drawerEventFlags = readEventFlagsLocal([symbol])[symbol] || [];

        return {
            status: 'ok',
            as_of: new Date().toISOString(),
            symbol,
            quote: q,
            kline: klineData,
            real_ledger_status: real.ledger_status,
            paper_ledger_status: paper.ledger_status,
            plan_source_status: real.plan_source_status ?? 'unavailable',
            real_position: realPos ? computePositionView(realPos, q, plan) : null,
            paper_position: paperPos ? computePositionView(paperPos, q, null) : null,
            exit_plan: plan,
            target_crowding_review: targetCrowdingReview,
            event_flags: drawerEventFlags,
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
        if (!VALID_SYMBOL.test(curSymbol) || !VALID_SYMBOL.test(candSymbol)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_symbol' };
        }
        const curPrice = quoteNumber(q.cur_price);
        const candPrice = quoteNumber(q.cand_price);
        const curShares = quoteNumber(q.cur_shares);
        if (!(curPrice != null && curPrice > 0)
            || !(candPrice != null && candPrice > 0)
            || !(curShares != null && Number.isSafeInteger(curShares) && curShares > 0)) {
            return { __httpStatus: 400, status: 'error', reason: 'invalid_price_or_shares' };
        }
        const curExpRet = q.cur_exp_ret === undefined || q.cur_exp_ret === '' ? 0 : quoteNumber(q.cur_exp_ret);
        const candExpRet = q.cand_exp_ret === undefined || q.cand_exp_ret === '' ? 0 : quoteNumber(q.cand_exp_ret);
        if (curExpRet == null || candExpRet == null) {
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
            expected_return_pct: curExpRet,
            hard_stop_triggered: hardStopTriggered,
        };
        if (curStop != null && curStop > 0) currentHolding.stop_loss = curStop;

        const candidate = {
            symbol: candSymbol,
            price: candPrice,
            expected_return_pct: candExpRet,
        };
        if (candStop != null && candStop > 0) candidate.stop_loss = candStop;

        const params = {
            current_holding: currentHolding,
            candidate,
            horizon_days: horizonDays,
            no_trade_buffer_pct: noTradeBuffer,
        };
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
        };
    }

    function applyCors(req, res) {
        const origin = req.headers?.origin;
        if (origin && ALLOWED_ORIGINS.test(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
            res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        }
    }

    function wrapJson(handler) {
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
                const payload = await handler(req);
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
        app.all('/guanlan/api/overview', wrapJson(handleOverview));
        app.all('/guanlan/api/real', wrapJson(handleReal));
        app.all('/guanlan/api/paper', wrapJson(handlePaper));
        app.all('/guanlan/api/calibration', wrapJson(handleCalibration));
        app.all('/guanlan/api/market', wrapJson(handleMarket));
        app.all('/guanlan/api/sector-rotation', wrapJson(handleSectorRotation));
        app.all('/guanlan/api/blotter', wrapJson(handleBlotter));
        app.all('/guanlan/api/health', wrapJson(handleHealth));
        app.all('/guanlan/api/research', wrapJson(handleResearch));
        app.all('/guanlan/api/swap-compare', wrapJson(handleSwapCompare));
        app.all('/guanlan/api/stock/:symbol/sizing', wrapJson(handleStockSizing));
        app.all('/guanlan/api/stock/:symbol/extra', wrapJson(handleStockExtra));
        app.all('/guanlan/api/stock/:symbol', wrapJson(handleStockDrawer));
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
        app.all('/api/overview', wrapJson(handleOverview));
        app.all('/api/real', wrapJson(handleReal));
        app.all('/api/paper', wrapJson(handlePaper));
        app.all('/api/calibration', wrapJson(handleCalibration));
        app.all('/api/market', wrapJson(handleMarket));
        app.all('/api/sector-rotation', wrapJson(handleSectorRotation));
        app.all('/api/blotter', wrapJson(handleBlotter));
        app.all('/api/health', wrapJson(handleHealth));
        app.all('/api/research', wrapJson(handleResearch));
        app.all('/api/swap-compare', wrapJson(handleSwapCompare));
        app.all('/api/stock/:symbol/sizing', wrapJson(handleStockSizing));
        app.all('/api/stock/:symbol/extra', wrapJson(handleStockExtra));
        app.all('/api/stock/:symbol', wrapJson(handleStockDrawer));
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
            handleStockDrawer,
            handleStockSizing,
        },
        cache,
    };
}

function startLocalUiServer({ root, callTool, port = 6088, host = '127.0.0.1' }) {
    const http = require('node:http');
    const routes = [];
    const middlewares = [];
    const miniApp = {
        all(pattern, handler) { routes.push({ method: 'ALL', pattern, handler }); },
        get(pattern, handler) { routes.push({ method: 'GET', pattern, handler }); },
        use(prefix, handler) { middlewares.push({ prefix, handler }); },
    };
    const router = createGuanLanRouter({ root, callTool });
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
    startLocalUiServer,
};
