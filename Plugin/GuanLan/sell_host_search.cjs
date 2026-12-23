'use strict';

const { performance } = require('node:perf_hooks');
const { adaptHostSearchReply } = require('./sell_host_search_reply.cjs');

const pendingByHost = new WeakMap();
const MAX_WAIT_MS = 240000;

function buildPublicArgs(provider, symbol, company, sector = null) {
    if (typeof symbol !== 'string' || !/^[0-9]{6}$/.test(symbol)
        || typeof company !== 'string' || company.length > 120) {
        return null;
    }
    const name = company.trim();
    if (!name || !/^[\p{L}\p{N} *·（）().&-]{1,80}$/u.test(name)) return null;
    let sectorAnchor = '';
    if (sector !== null && sector !== undefined) {
        if (typeof sector !== 'string' || sector.length > 80) return null;
        const cleanedSector = sector.trim();
        if (cleanedSector && !/^[\p{L}\p{N} *·（）().&-]{1,60}$/u.test(cleanedSector)) {
            return null;
        }
        sectorAnchor = cleanedSector;
    }

    const subject = sectorAnchor ? `${symbol} ${name}（行业/产业链：${sectorAnchor}）` : `${symbol} ${name}`;
    const topics = [
        '行业与产业链突发热点：海外/国内龙头与关键人物最新表态、技术路线变动、行业政策、关税与地缘冲突、上下游供需与订单异动',
        '个股突发舆情与经营变化：管理层/大股东动向、舆情争议、经营事故、供应链与产能异动',
        '公司及交易所公告：财报业绩、监管问询、更正或减持',
    ];
    if (provider === 'YouSearch') {
        return {
            SearchTopic: `聚焦近7-14天可能影响上市公司 ${subject} 的突发时事与产业链催化（不等公司公告）：`
                + `${topics.join('；')}。优先最新一手新闻，列标题、发布时间、原始出处和链接；`
                + '区分独立报道、转载与待核传闻。仅提供公开线索，不给交易建议。',
            research_effort: 'standard',
        };
    }
    if (provider === 'VSearch') {
        const prefix = sectorAnchor ? `${name} ${symbol} ${sectorAnchor}` : `${name} ${symbol}`;
        return {
            SearchTopic: `聚焦近7-14天可能影响上市公司 ${subject} 的突发时事与产业链催化（不等公司公告）：`
                + `${topics.join('；')}。优先最新一手新闻并附来源链接，不给交易建议。`,
            Keywords: `${prefix} 最新 行业热点 产业链 政策 关税 龙头表态, ${name} ${symbol} 突发舆情 经营 业绩 公告`,
            ShowURL: true,
        };
    }
    if (provider === 'TavilySearch') {
        const prefix = sectorAnchor ? `${name} ${symbol} ${sectorAnchor}` : `${name} ${symbol}`;
        return {
            query: `${prefix} 最新 行业热点 产业链 政策 关税 突发舆情 龙头表态 业绩`,
            topic: 'news',
            time_range: 'month',
            search_depth: 'advanced',
            max_results: 8,
        };
    }
    return null;
}

function createHostSearch(pluginManager) {
    if (!pluginManager || typeof pluginManager.processToolCall !== 'function') {
        throw new TypeError('Host tool dispatcher unavailable.');
    }
    let pending = pendingByHost.get(pluginManager);
    if (!pending) {
        pending = new Map();
        pendingByHost.set(pluginManager, pending);
    }

    return async function search(provider, { symbol, company, sector = null, deadline, signal,
        requestIp = null } = {}) {
        if (provider !== 'YouSearch' && provider !== 'VSearch' && provider !== 'TavilySearch') {
            return { status: 'unavailable', reason: 'provider_not_allowed' };
        }
        const args = buildPublicArgs(provider, symbol, company, sector);
        if (!args || !Number.isFinite(deadline)) {
            return { status: 'unavailable', reason: 'invalid_public_search_input' };
        }
        const until = Math.min(deadline, performance.now() + MAX_WAIT_MS);
        if (signal?.aborted || performance.now() >= until) {
            return { status: 'timeout', started: false };
        }
        if (pending.has(provider)) {
            return { status: 'unavailable', reason: 'provider_busy' };
        }

        const timeout = () => ({
            status: 'timeout', started: true, cancellation_confirmed: false,
        });
        const work = Promise.resolve().then(async () => {
            if (signal?.aborted || performance.now() >= until) {
                return { status: 'timeout', started: false };
            }
            try {
                const reply = await pluginManager.processToolCall(
                    provider, args, requestIp, 'guanlan/sell-check',
                );
                if (signal?.aborted || performance.now() >= until) return timeout();
                return adaptHostSearchReply(provider, reply);
            } catch {
                return { status: 'error', reason: 'host_call_failed' };
            }
        }).finally(() => pending.delete(provider));
        pending.set(provider, work);

        let timer;
        let onAbort;
        try {
            return await Promise.race([
                work,
                new Promise(resolve => {
                    onAbort = () => resolve(timeout());
                    timer = setTimeout(onAbort, Math.max(0, Math.ceil(until - performance.now())));
                    signal?.addEventListener('abort', onAbort, { once: true });
                    if (signal?.aborted) onAbort();
                }),
            ]);
        } finally {
            clearTimeout(timer);
            if (onAbort) signal?.removeEventListener('abort', onAbort);
        }
    };
}

module.exports = { createHostSearch };