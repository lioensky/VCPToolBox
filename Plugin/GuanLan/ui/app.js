/* global echarts, LightweightCharts */
'use strict';

(() => {
  const API_BASE = './api';
  const URL_PARAMS = new URLSearchParams(window.location.search);
  const IS_DEMO = URL_PARAMS.get('demo') === '1';
  const INIT_THEME = URL_PARAMS.get('theme');
  const INIT_TAB = URL_PARAMS.get('tab');
  const INIT_DRAWER = URL_PARAMS.get('drawer');

  const NATIVE_API = (typeof window !== 'undefined')
    ? ((window.utilityAPI && typeof window.utilityAPI.guanlanTerminalGet === 'function')
        ? window.utilityAPI
        : (window.electronAPI && typeof window.electronAPI.guanlanTerminalGet === 'function')
          ? window.electronAPI
          : null)
    : null;

  async function rawApiGet(routeWithQuery) {
    if (NATIVE_API) {
      const res = await NATIVE_API.guanlanTerminalGet(routeWithQuery);
      if (!res || !res.success) {
        throw new Error((res && res.message) || '无法连接后端 GuanLan 插件');
      }
      return res.data;
    }
    const res = await fetch(API_BASE + routeWithQuery, { method: 'GET', cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  const state = {
    activeTab: 'real',
    theme: localStorage.getItem('gl_theme') || 'dark',
    rotPeriod: '5',
    data: {},
    charts: {},
    drawerSymbol: null,
    drawerData: null,
    drawerShowMa: false,
    drawerShowBoll: false,
    klineChart: null,
  };

  // ---------- 工具函数 ----------
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function fmt(v, d = 2) {
    const n = num(v);
    return n === null ? '--' : n.toFixed(d);
  }
  function fmtMoney(v) {
    const n = num(v);
    return n === null ? '--' : '¥' + n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function fmtSigned(v, suffix = '', d = 2) {
    const n = num(v);
    if (n === null) return '--';
    return `${n > 0 ? '+' : ''}${n.toFixed(d)}${suffix}`;
  }
  function clsDir(v) {
    const n = num(v);
    if (n === null || n === 0) return '';
    return n > 0 ? 'up' : 'down';
  }
  function themeColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      bg: cs.getPropertyValue('--card').trim() || '#111827',
      text: cs.getPropertyValue('--text').trim() || '#E2E8F0',
      muted: cs.getPropertyValue('--muted').trim() || '#94A3B8',
      border: cs.getPropertyValue('--border').trim() || '#1E293B',
      up: cs.getPropertyValue('--up').trim() || '#F43F5E',
      down: cs.getPropertyValue('--down').trim() || '#10B981',
      accent: cs.getPropertyValue('--accent').trim() || '#38BDF8',
      warn: cs.getPropertyValue('--warn').trim() || '#F59E0B',
    };
  }

  let demoHeldRe = null;
  async function ensureDemoHeldRegex() {
    if (demoHeldRe) return demoHeldRe;
    try {
      const raw = await rawApiGet('/real');
      const tokens = [];
      for (const p of (raw?.positions || [])) {
        if (p.symbol) tokens.push(String(p.symbol).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        if (p.name) tokens.push(String(p.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      }
      demoHeldRe = tokens.length ? new RegExp(tokens.join('|'), 'g') : /$^/;
    } catch {
      demoHeldRe = /$^/;
    }
    return demoHeldRe;
  }

  const DEMO_SCAN_HEALTH = {
    scan_time: '2026-12-21 10:30:05',
    source: 'tencent_direct',
    degraded: false,
    active_positions_count: 3,
    positions_missing: 0,
    anomaly_count: 1,
    timings_ms: { scan_total_ms: 820 },
  };

  function buildDemoPositions() {
    return [
      {
        symbol: '600036', name: '招商银行', shares: 600, cost: 41.20, live_price: 42.51, pct_chg: 0.45,
        market_value: 25506.00, unrealized_pnl: 786.00, unrealized_pnl_pct: 3.18,
        effective_stop: 39.20, ledger_stop_loss: 38.40,
        effective_target: 46.50, ledger_target: 46.50,
        structure_price: 40.80,
        catalyst_review_date: '2027-01-15', catalyst_due: false,
        dist_to_stop_pct: -7.79, dist_to_target_pct: 9.39,
        range_progress_pct: 45.3, alert_state: 'normal', entry_date: '2026-11-24',
        quote_available: true, quote_time: '2026-12-21T10:30:00+08:00',
        event_flags: [],
        latest_review: {
          verdict: 'maintain', assessed_at: '2026-12-18T15:20:00+08:00', has_proposal: false,
          rationale: '温和沿均线推升，正式计划硬止损 39.20 生效（高于原账本 38.40）。',
        },
        exit_plan: {
          version: 2, confirmation: '收盘确认', effective_at: '2026-12-11T15:10',
          hard_stop: 39.20, structure_price: 40.80, target: 46.50,
          target_action: '到价执行 target_crowding_review 拥挤度复核（温和沿轨续持 vs 拥挤减半）',
          catalyst_review_date: '2027-01-15',
          thesis: 'B组金融龙头，ROE与现金分红安全垫厚实，日线站稳中期均线温和推升。',
          invalidation: '收盘有效跌破硬止损线 39.20，或大单+主动买卖双口径连续3日大幅净流出。',
        },
        demo_crowding: {
          status: 'not_near_target', label: '距目标尚远', rsi6: 54.2, amp_pct: 1.65, vol_ratio: 0.96,
          recommendation: '未入目标复核区，按正式退出计划继续跟踪结构位 40.80 与硬止损 39.20。',
        },
        demo_lifecycle: [
          { event_type: 'exit_plan_confirmed (v2)', recorded_at: '2026-12-11 15:10', rationale: '随ATR吊灯棘轮上移硬止损保护线至 39.20，增设结构位 40.80' },
          { event_type: 'fill_imported (buy)', recorded_at: '2026-11-24 10:15', rationale: '演示建仓记录：右侧质量趋势过筛 600股 @ 41.20' },
        ],
      },
      {
        symbol: '600900', name: '长江电力', shares: 900, cost: 27.04, live_price: 30.55, pct_chg: 0.87,
        market_value: 27495.00, unrealized_pnl: 3159.00, unrealized_pnl_pct: 12.98,
        effective_stop: 28.10, ledger_stop_loss: 26.20,
        effective_target: 31.00, ledger_target: 30.50,
        structure_price: 29.60,
        catalyst_review_date: '2026-12-21', catalyst_due: true,
        dist_to_stop_pct: -8.02, dist_to_target_pct: 1.47,
        range_progress_pct: 84.5, alert_state: 'near_target', entry_date: '2026-11-18',
        quote_available: true, quote_time: '2026-12-21T10:30:00+08:00',
        event_flags: [],
        latest_review: {
          verdict: 'propose_revision', assessed_at: '2026-12-20T15:35:00+08:00', has_proposal: true,
          rationale: '临近目标 31.00 且催化到期，建议复核是否温和续持或分批锁利。',
        },
        exit_plan: {
          version: 3, confirmation: '盘中确认', effective_at: '2026-12-16T09:25',
          hard_stop: 28.10, structure_price: 29.60, target: 31.00,
          target_action: '接近目标执行拥挤度复核，确认放量滞涨则分批止盈',
          catalyst_review_date: '2026-12-21',
          thesis: '稳定红利核心资产，现金流确定性高，吊灯保护线已上移锁定浮盈。',
          invalidation: '收盘有效跌破保护止损 28.10，或催化复核后基本面假设证伪。',
        },
        demo_crowding: {
          status: 'calm_trail_hold', label: '温和沿轨', rsi6: 58.6, amp_pct: 1.42, vol_ratio: 1.08,
          recommendation: '虽距目标仅 1.47%，但振幅与量比温和，暂可按计划跟踪催化复核，避免盲目抛售。',
        },
        demo_lifecycle: [
          { event_type: 'review_proposed', recorded_at: '2026-12-20 15:35', rationale: '演示复评：催化复核日 2026-12-21 到期，提示确认目标位处理方案' },
          { event_type: 'exit_plan_confirmed (v3)', recorded_at: '2026-12-16 09:25', rationale: '保护止损上移至 28.10（高于原账本止损 26.20），设结构位 29.60' },
          { event_type: 'fill_imported (buy)', recorded_at: '2026-11-18 10:08', rationale: '演示建仓记录：红利稳定组过筛 900股 @ 27.04' },
        ],
      },
      {
        symbol: '601899', name: '紫金矿业', shares: 1000, cost: 16.12, live_price: 16.90, pct_chg: 1.93,
        market_value: 16900.00, unrealized_pnl: 780.00, unrealized_pnl_pct: 4.84,
        effective_stop: 15.30, ledger_stop_loss: 15.30,
        effective_target: 18.60, ledger_target: 18.60,
        structure_price: 16.20,
        catalyst_review_date: '2027-01-20', catalyst_due: false,
        dist_to_stop_pct: -9.47, dist_to_target_pct: 10.06,
        range_progress_pct: 48.5, alert_state: 'normal', entry_date: '2026-12-02',
        quote_available: true, quote_time: '2026-12-21T10:30:00+08:00',
        event_flags: [{ level: 'YELLOW', kind: 'demo_notice', label: '演示排雷标：业绩预告临近' }],
        latest_review: {
          verdict: 'maintain', assessed_at: '2026-12-19T15:18:00+08:00', has_proposal: false,
          rationale: '趋势完好，保留排雷黄旗提醒关注后续业绩预告窗口。',
        },
        exit_plan: {
          version: 1, confirmation: '收盘确认', effective_at: '2026-12-02T15:05',
          hard_stop: 15.30, structure_price: 16.20, target: 18.60,
          target_action: '目标位执行拥挤度复核与商品周期景气度核验',
          catalyst_review_date: '2027-01-20',
          thesis: 'A组周期龙头，资源自给率与盈利弹性兼备，量价健康推进。',
          invalidation: '收盘跌破硬止损 15.30，或排雷窗口出现重大负向公告。',
        },
        demo_crowding: {
          status: 'not_near_target', label: '距目标尚远', rsi6: 56.1, amp_pct: 2.38, vol_ratio: 1.18,
          recommendation: '未近目标位，重点跟踪结构位 16.20 及业绩预告披露进展。',
        },
        demo_lifecycle: [
          { event_type: 'exit_plan_confirmed (v1)', recorded_at: '2026-12-02 15:05', rationale: '初始退出计划生效：硬止损 15.30 / 结构位 16.20 / 目标 18.60' },
          { event_type: 'fill_imported (buy)', recorded_at: '2026-12-02 10:25', rationale: '演示建仓记录：周期质量趋势过筛 1000股 @ 16.12' },
        ],
      },
    ];
  }

  function demoSwapCompare(endpoint) {
    const qStr = endpoint.includes('?') ? endpoint.slice(endpoint.indexOf('?') + 1) : '';
    const sp = new URLSearchParams(qStr);
    const curPrice = num(sp.get('cur_price')) || 0;
    const curShares = Math.max(0, Math.round(num(sp.get('cur_shares')) || 0));
    const candPrice = num(sp.get('cand_price')) || 0;
    const curRet = num(sp.get('cur_exp_ret')) || 0;
    const candRet = num(sp.get('cand_exp_ret')) || 0;
    const horizon = Math.max(1, Math.round(num(sp.get('horizon_days')) || 20));
    const bufPct = num(sp.get('no_trade_buffer_pct')) ?? 1.5;
    const hardStop = sp.get('hard_stop_triggered') === '1';

    const calcSellFee = (amt) => Math.max(5, amt * 0.00025) + amt * 0.0005 + amt * 0.00001;
    const calcBuyFee = (amt) => Math.max(5, amt * 0.00025) + amt * 0.00001;

    const curValue = curPrice * curShares;
    const holdEnd = curValue * (1 + curRet / 100);
    const sellFee = curValue > 0 ? calcSellFee(curValue) : 0;
    const sellProceeds = Math.max(0, curValue - sellFee);
    const cashEnd = sellProceeds * (1 + 0.02 * horizon / 365);

    const maxLots = candPrice > 0 ? Math.floor(sellProceeds / (candPrice * 100)) : 0;
    let swapShares = maxLots * 100;
    let buyAmt = swapShares * candPrice;
    let buyFee = swapShares > 0 ? calcBuyFee(buyAmt) : 0;
    while (swapShares >= 100 && buyAmt + buyFee > sellProceeds) {
      swapShares -= 100;
      buyAmt = swapShares * candPrice;
      buyFee = swapShares > 0 ? calcBuyFee(buyAmt) : 0;
    }
    const residual = Math.max(0, sellProceeds - buyAmt - buyFee);
    const swapEnd = buyAmt * (1 + candRet / 100) + residual * (1 + 0.02 * horizon / 365);
    const swapFriction = sellFee + buyFee;

    const holdRetPct = curValue > 0 ? (holdEnd - curValue) / curValue * 100 : 0;
    const cashRetPct = curValue > 0 ? (cashEnd - curValue) / curValue * 100 : 0;
    const swapRetPct = curValue > 0 ? (swapEnd - curValue) / curValue * 100 : 0;

    let recommendation = 'HOLD_NO_TRADE_BUFFER';
    let reason = '演示模式模拟测算：换股与持现净优势均未超过无交易缓冲阈值。';
    if (hardStop) {
      recommendation = 'EXIT_CURRENT_FIRST';
      reason = '演示模式模拟测算：原仓触发硬止损，优先退出保护本金。';
    } else if (swapShares >= 100 && swapRetPct - holdRetPct > bufPct && swapRetPct >= cashRetPct) {
      recommendation = 'SWAP_CANDIDATE';
      reason = `演示模式模拟测算：扣费后换股净预期优于续持 ${(swapRetPct - holdRetPct).toFixed(2)}%，越过缓冲。`;
    } else if (cashRetPct - holdRetPct > bufPct) {
      recommendation = 'SELL_TO_CASH';
      reason = `演示模式模拟测算：现金路径优于续持 ${(cashRetPct - holdRetPct).toFixed(2)}%，越过缓冲。`;
    }
    return {
      comparison: {
        status: 'ok',
        demo: true,
        result: {
          recommendation,
          reason,
          horizon_days: horizon,
          no_trade_buffer_pct: bufPct,
          swap_executable: swapShares >= 100,
          paths: {
            hold_current: {
              shares: curShares,
              expected_net_value: Number(holdEnd.toFixed(2)),
              expected_net_return_pct: Number(holdRetPct.toFixed(2)),
              total_friction: 0,
            },
            swap_to_candidate: {
              shares: swapShares,
              residual_cash: Number(residual.toFixed(2)),
              expected_net_value: Number(swapEnd.toFixed(2)),
              expected_net_return_pct: Number(swapRetPct.toFixed(2)),
              total_friction: Number(swapFriction.toFixed(2)),
              incremental_friction: Number(swapFriction.toFixed(2)),
            },
            sell_to_cash: {
              expected_net_value: Number(cashEnd.toFixed(2)),
              expected_net_return_pct: Number(cashRetPct.toFixed(2)),
              total_friction: Number(sellFee.toFixed(2)),
            },
          },
        },
      },
    };
  }

  async function desensitizeForDemo(endpoint, json) {
    if (!json || typeof json !== 'object') return json;
    const HELD_RE = await ensureDemoHeldRegex();
    const DEMO_POS = buildDemoPositions();
    const DEMO_SYMS = new Set(DEMO_POS.map(p => p.symbol));

    if (endpoint.startsWith('/overview')) {
      json.real = {
        total_assets: 106341.00, total_capital: 100000.00, available_cash: 36440.00,
        market_value: 69901.00, total_pnl: 6341.00, total_pnl_pct: 6.34,
        active_count: 3, valuation_complete: true, ledger_status: 'ok',
      };
      json.scan_health = { ...DEMO_SCAN_HEALTH };
      return json;
    }
    if (endpoint.startsWith('/real')) {
      return {
        ledger_status: 'ok',
        plan_source_status: 'ok',
        as_of: '2026-12-21T10:30:00+08:00',
        scan_health: { ...DEMO_SCAN_HEALTH },
        account: {
          total_assets: 106341.00, total_capital: 100000.00, market_value: 69901.00,
          cost_value: 65176.00, available_cash: 36440.00, cumulative_dividends: 620.00,
          unrealized_pnl: 4725.00, realized_pnl: 1616.00, total_pnl: 6341.00, total_pnl_pct: 6.34,
          valuation_complete: true, ledger_updated_at: '2026-12-21T10:30:00+08:00',
        },
        positions: DEMO_POS,
        equity_curve: [
          { date: '2026-10-15', cum_pnl: 420, label: '初始建仓周期' },
          { date: '2026-10-29', cum_pnl: 1180, label: '分批止盈锁利' },
          { date: '2026-11-12', cum_pnl: 860, label: '纪律止损回撤' },
          { date: '2026-11-26', cum_pnl: 2340, label: '趋势主升跟进' },
          { date: '2026-12-11', cum_pnl: 4260, label: '吊灯止损上移' },
          { date: '2026-12-21', cum_pnl: 6341, label: '当前演示净值（含浮盈）' },
        ],
        lifecycle: [
          { symbol: '600900', event_type: 'review_proposed', recorded_at: '2026-12-20T15:35:00', rationale: '催化复核日 2026-12-21 到期，提示复核目标位处理' },
          { symbol: '600036', event_type: 'exit_plan_confirmed (v2)', recorded_at: '2026-12-11T15:10:00', rationale: 'ATR吊灯棘轮上移保护线至 39.20，增设结构位 40.80' },
          { symbol: '601899', event_type: 'fill_imported (buy)', recorded_at: '2026-12-02T10:25:00', rationale: '周期质量趋势过筛建仓 1000股' },
        ],
        closed_count: 6,
        recent_closed: [
          { symbol: '600519', name: '贵州茅台', cost: 1480.00, close_price: 1542.00, pnl: 1180.00, close_date: '2026-11-29' },
          { symbol: '000333', name: '美的集团', cost: 68.50, close_price: 72.10, pnl: 760.00, close_date: '2026-11-14' },
          { symbol: '300750', name: '宁德时代', cost: 248.00, close_price: 244.60, pnl: -324.00, close_date: '2026-11-08' },
        ],
      };
    }
    if (endpoint.startsWith('/market')) {
      // Demo entry examples are independent of the user's private decisions.
      json.recommendation_status = 'ok';
      json.recommendation_date = '2026-12-21';
      json.real_ledger_status = 'ok';
      json.active_positions = [];
      json.watchlist = DEMO_POS.map(p => ({
        symbol: p.symbol, name: p.name, live_price: p.live_price,
        pct_chg: p.pct_chg, in_position: true,
      }));
      json.recommendations = [{
        symbol: '600036', name: '招商银行', tier: 'conditional',
        tier_label: '条件复核', entry_mode: 'left_side_dual', date: '2026-12-21',
        review_status: 'already_held', watch_eligible: false,
        in_position: true, position_shares: 600,
        entry_low: 40.90, entry_high: 41.30, planned_entry: 41.20,
        stop_loss: 39.20, target: 46.50, live_price: 42.51, pct_chg: 0.45,
        conditions: '演示数据：符合条件后复核，已有持仓停止首次建仓提醒。',
        thesis: '演示用结构化推荐，不构成真实建议。',
      }];
      if (json.left_pool && Array.isArray(json.left_pool.items)) {
        json.left_pool.items = json.left_pool.items.map(it => ({
          ...it, in_position: DEMO_SYMS.has(String(it.symbol || '')),
        }));
      }
      if (json.final_pool && Array.isArray(json.final_pool.items)) {
        json.final_pool.items = json.final_pool.items.map(it => ({
          ...it, in_position: DEMO_SYMS.has(String(it.symbol || '')),
        }));
      }
      if (json.pool_overview) {
        Object.assign(json.pool_overview, {
          active_positions: 3, watchlist: 3,
          recommendations_formal: 0, recommendations_conditional: 0,
          recommendations_total: 1,
        });
      }
      return json;
    }
    if (endpoint.startsWith('/calibration')) {
      if (Array.isArray(json.judgments)) {
        json.judgments = json.judgments
          .filter(j => !(j.domain === 'real' && HELD_RE.test(String(j.symbol || '') + String(j.thesis || ''))))
          .map(j => ({ ...j, thesis: String(j.thesis || '').replace(HELD_RE, '同板块标的') }));
      }
      if (Array.isArray(json.pending_settlement)) {
        json.pending_settlement = json.pending_settlement.filter(j => !HELD_RE.test(String(j.symbol || '')));
      }
      return json;
    }
    if (endpoint.startsWith('/blotter')) {
      if (Array.isArray(json.trades)) {
        json.trades = json.trades.filter(t => t.domain !== 'real');
      }
      if (Array.isArray(json.reviews)) {
        json.reviews = json.reviews.filter(r => r.domain !== 'real');
      }
      return json;
    }
    const mStock = endpoint.match(/^\/stock\/([0-9]{6})(?:\?|$)/);
    if (mStock) {
      const sym = mStock[1];
      const dp = DEMO_POS.find(p => p.symbol === sym);
      if (dp) {
        const bars = json.kline?.bars || [];
        const lastBar = bars[bars.length - 1] || { close: dp.live_price, time: '2026-12-21' };
        const entryBar = bars.find(b => b.time >= dp.entry_date) || bars[Math.max(0, bars.length - 30)] || { close: dp.cost, time: dp.entry_date };
        const live = Number(Number(json.quote?.price || lastBar.close || dp.live_price).toFixed(2));
        const pnlPct = Number(((live - dp.cost) / dp.cost * 100).toFixed(2));
        json.real_ledger_status = 'ok';
        json.plan_source_status = 'ok';
        json.real_position = {
          symbol: dp.symbol, name: dp.name, shares: dp.shares, cost: dp.cost,
          live_price: live, unrealized_pnl_pct: pnlPct,
          effective_stop: dp.effective_stop, effective_target: dp.effective_target,
        };
        json.exit_plan = { ...dp.exit_plan };
        json.target_crowding_review = { ...dp.demo_crowding };
        json.event_flags = dp.event_flags.map(f => ({ ...f }));
        json.trade_markers = [
          ...(Array.isArray(json.trade_markers) ? json.trade_markers.filter(m => m.domain !== 'real') : []),
          { time: entryBar.time, action: 'buy', domain: 'real', price: dp.cost },
        ];
        json.lifecycle = dp.demo_lifecycle.map(e => ({ ...e }));
      } else {
        // Strip private real-account details if user clicks a real holding in Demo mode.
        json.real_position = null;
        json.exit_plan = null;
        json.lifecycle = [];
        if (Array.isArray(json.trade_markers)) {
          json.trade_markers = json.trade_markers.filter(m => m.domain !== 'real');
        }
      }
      return json;
    }
    return json;
  }

  async function apiGet(endpoint, { forceRefresh = false } = {}) {
    if (IS_DEMO && endpoint.startsWith('/swap-compare')) {
      return demoSwapCompare(endpoint);
    }
    const sep = endpoint.includes('?') ? '&' : '?';
    const route = endpoint + (forceRefresh ? `${sep}refresh=1` : '');
    const data = await rawApiGet(route);
    return IS_DEMO ? desensitizeForDemo(endpoint, data) : data;
  }

  function getOrInitChart(key, el) {
    if (!el || typeof echarts === 'undefined') return null;
    if (state.charts[key] && !state.charts[key].isDisposed()) {
      state.charts[key].resize();
      return state.charts[key];
    }
    const ch = echarts.init(el);
    state.charts[key] = ch;
    return ch;
  }

  // ---------- 顶部全局栏 ----------
  async function loadOverview(forceRefresh = false) {
    try {
      const ov = await apiGet('/overview', { forceRefresh });
      state.data.overview = ov;
      renderTopbar(ov);
    } catch {
      $('hdr-health-dot').className = 'dot err';
      $('hdr-health-text').textContent = '连接异常';
    }
  }

  function renderTopbar(ov) {
    if (ov?.health?.version) $('hdr-version').textContent = 'v' + ov.health.version;

    const idxWrap = $('hdr-indices');
    const items = ov?.indices?.indices || ov?.indices?.items || [];
    if (Array.isArray(items) && items.length) {
      idxWrap.innerHTML = items.map(it => {
        const pct = num(it.pct_chg ?? it.change_pct ?? it['涨跌幅']);
        const px = it.price ?? it.close ?? it['最新价'];
        const name = it.name || it['名称'] || it.code;
        return `<span class="idx-chip">
          <span class="idx-name">${esc(name)}</span>
          <span class="num ${clsDir(pct)}">${fmt(px, 2)}</span>
          <span class="num ${clsDir(pct)}">${fmtSigned(pct, '%')}</span>
        </span>`;
      }).join('');
    } else if (ov?.market?.close) {
      const pct = num(ov.market.pct_chg);
      idxWrap.innerHTML = `<span class="idx-chip">
        <span class="idx-name">沪深300(日频)</span>
        <span class="num ${clsDir(pct)}">${fmt(ov.market.close, 2)}</span>
        <span class="num ${clsDir(pct)}">${fmtSigned(pct, '%')}</span>
      </span>`;
    } else {
      idxWrap.innerHTML = '<span class="idx-chip muted">指数暂不可用</span>';
    }

    const rf = ov?.market?.risk_factor;
    $('hdr-risk-factor').textContent = rf != null ? `${rf} (${ov.market.trend || '--'})` : '--';

    const realAssets = ov?.real?.total_assets;
    const realPnlPct = ov?.real?.total_pnl_pct;
    const raEl = $('hdr-real-assets');
    raEl.textContent = realAssets != null
      ? `${fmtMoney(realAssets)}${realPnlPct != null ? ` (${fmtSigned(realPnlPct, '%')})` : ''}`
      : (ov?.real?.ledger_status === 'unavailable'
        ? '账本待核' : (ov?.real?.valuation_complete === false ? '估值不完整' : '--'));
    raEl.className = 'mini-val num ' + clsDir(realPnlPct);

    const util = ov?.paper?.utilization_pct;
    $('hdr-paper-util').textContent = util != null ? `${fmt(util, 1)}% (${ov.paper.active_count}仓)` : '--';

    const verdict = ov?.health?.verdict;
    const dot = $('hdr-health-dot');
    const txt = $('hdr-health-text');
    if (verdict === 'MATCH') {
      dot.className = 'dot ok';
      txt.textContent = `MATCH · ${ov.health.manifest_registered}/${ov.health.code_branches}`;
    } else if (verdict) {
      dot.className = 'dot warn';
      txt.textContent = verdict;
    } else {
      dot.className = 'dot';
      txt.textContent = '未知';
    }
    renderCockpitBar(ov);
  }

  function renderCockpitBar(ov) {
    const bar = $('real-cockpit-bar');
    if (!bar) return;
    const mc = ov?.market || {};
    const mb = ov?.market_breadth || mc.market_breadth || {};
    const lp = ov?.left_pool_summary || {};
    const fp = ov?.final_pool_summary || {};
    const pol = ov?.strategy_policy || {};
    const trend = mc.trend || '未知';
    const toneCls = trend === '空头排列' ? 'tone-bear' : (trend === '多头排列' ? 'tone-bull' : 'tone-warn');
    const mbOk = mb && mb.status === 'ok';
    const advTxt = mbOk && mb.advance_ratio_pct != null ? `${fmt(mb.advance_ratio_pct, 1)}%` : '--';
    const ma20Txt = mbOk && mb.pct_above_ma20 != null ? `${fmt(mb.pct_above_ma20, 1)}%` : '--';
    const capWan = pol.delegation_cap_cny ? `${Math.round(pol.delegation_cap_cny / 10000)}万` : '22万';

    bar.innerHTML = [
      `<div class="cockpit-card ${toneCls} clickable" data-goto-tab="market" title="点击跳转市场雷达与选股漏斗">
        <div class="cockpit-k"><span>大盘天气 / 当前战场</span><span>系数 ${mc.risk_factor != null ? fmt(mc.risk_factor, 1) : '--'}</span></div>
        <div class="cockpit-v">${esc(trend)}</div>
        <div class="cockpit-s">${esc(pol.active_battlefield || mc.action || '等待日频天气')}</div>
      </div>`,
      `<div class="cockpit-card clickable" data-goto-tab="market" title="点击查看全市场宽度详情">
        <div class="cockpit-k"><span>全市场宽度快照</span><span>${esc(mb.as_of_date || '--')}</span></div>
        <div class="cockpit-v num">涨比 ${advTxt} · MA20 ${ma20Txt}</div>
        <div class="cockpit-s">${mbOk ? `涨 ${mb.advance_count ?? 0} / 跌 ${mb.decline_count ?? 0} · 申万上涨 ${mb.sector_up_count ?? 0}/${mb.sector_total_count ?? 0}` : '纯本地 pre_close 链式宽度加载中'}</div>
      </div>`,
      `<div class="cockpit-card clickable" data-goto-tab="market" title="点击进入双引擎分槽工作区">
        <div class="cockpit-k"><span>双引擎候选水位</span><span>${esc(lp.trade_date || fp.trade_date || '--')}</span></div>
        <div class="cockpit-v num">左侧 ${lp.total ?? '--'} · 趋势 ${fp.count ?? '--'}</div>
        <div class="cockpit-s">超跌 ${lp.short_rebound_count ?? '--'} / 优质错杀 ${lp.quality_mispriced_count ?? '--'} · L1 ${fp.l1 ?? '--'}</div>
      </div>`,
      `<div class="cockpit-card clickable" data-goto-tab="research" title="点击查看三年跨周期实证依据">
        <div class="cockpit-k"><span>v3.0 生产红线宪法</span><span>查看实证 →</span></div>
        <div class="policy-pills">
          <span class="policy-pill up">RSI6 ≤ ${pol.rsi6_cap ?? 60}</span>
          <span class="policy-pill down">空头严停新</span>
          <span class="policy-pill">左侧双轨主轨</span>
          <span class="policy-pill warn">委托上限 ${capWan}</span>
        </div>
        <div class="cockpit-s">718 日 SQLite 底座实证约束 · 固定目标冻结 C 线</div>
      </div>`,
    ].join('');
  }

  // ---------- ① 实盘指挥台 ----------
  async function loadReal(forceRefresh = false) {
    const d = await apiGet('/real', { forceRefresh });
    state.data.real = d;
    renderReal(d);
  }

  function formatLedgerStamp(value) {
    if (typeof value !== 'string') return '未记录';
    const raw = value.trim();
    if (!raw || raw.length > 45) return '未记录';
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6)}`;
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
      const clock = new Date(raw);
      if (!Number.isFinite(clock.getTime())) return '待核';
      return new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit',
        second: '2-digit', hourCycle: 'h23'
      }).format(clock) + ' 北京时间';
    }
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(raw)) {
      return raw.replace('T', ' ') + '（原始时间）';
    }
    return '待核';
  }

  function renderLedgerTimes(gridId, data) {
    const grid = $(gridId);
    if (!grid) return;
    const account = data.account || {};
    const positions = Array.isArray(data.positions) ? data.positions : null;
    const stamps = (positions || []).map(p =>
      p?.quote_available === false ? '待核' : formatLedgerStamp(p?.quote_time));
    const known = stamps.filter(x => x !== '未记录' && x !== '待核');
    const distinct = [...new Set(known)];
    let quoteText = '待核';
    if (positions && positions.length === 0) {
      quoteText = '无活跃持仓';
    } else if (known.length) {
      quoteText = distinct.length === 1
        ? distinct[0]
        : `多时点（${distinct.length}个）`;
      quoteText += ` · 时间覆盖 ${known.length}/${stamps.length}`;
    }
    const box = document.createElement('div');
    box.className = 'kpi-card ledger-time-panel';
    box.style.cssText = 'grid-column:1/-1;display:flex;flex-wrap:wrap;gap:8px 22px;align-items:center;font-size:12px;line-height:1.7';
    const items = [
      ['持仓行情源', quoteText],
      ['资金账本', formatLedgerStamp(account.account_updated)],
      ['持仓账本', formatLedgerStamp(account.positions_updated)],
      ['接口快照', formatLedgerStamp(data.as_of)]
    ];
    for (const [label, value] of items) {
      const cell = document.createElement('span');
      const title = document.createElement('span');
      title.className = 'muted';
      title.textContent = label + ' · ';
      cell.append(title, document.createTextNode(value));
      if (label === '持仓行情源' && positions) {
        cell.title = positions.map((p, i) =>
          `${p?.symbol || '--'}：${stamps[i]}`).join('\n');
      }
      box.appendChild(cell);
    }
    box.title = '账本时间只反映本地记录变更；接口快照时间不代表行情时间或数据新鲜度。';
    grid.appendChild(box);
  }

  function renderReal(d) {
    if (d.ledger_status === 'unavailable') {
      $('real-kpi-grid').innerHTML = '<div class="kpi-card" style="grid-column:1/-1;color:var(--warn)">实盘账本暂不可用或正在更新，请稍后刷新。当前状态不代表空仓。</div>';
      $('real-pos-count').textContent = '--';
      $('real-position-cards').innerHTML = '<div class="empty-state">持仓数据待核</div>';
      $('real-lifecycle-list').textContent = '暂不可用';
      $('real-closed-count').textContent = '--';
      $('real-closed-table').querySelector('tbody').innerHTML = '<tr><td colspan="5">账本待核</td></tr>';
      for (const key of ['realEquity', 'realAlloc']) {
        const chart = state.charts[key];
        if (chart && !chart.isDisposed()) chart.clear();
      }
      return;
    }
    const acc = d.account || {};
    const posRatio = acc.total_assets > 0 && acc.market_value != null
      ? (acc.market_value / acc.total_assets) * 100 : null;
    $('real-kpi-grid').innerHTML = [
      { l: '实盘总资产', v: fmtMoney(acc.total_assets), s: `总本金 ${fmtMoney(acc.total_capital)}` },
      { l: '持仓总市值', v: fmtMoney(acc.market_value), s: `仓位占比 ${fmt(posRatio, 1)}% · 成本 ${fmtMoney(acc.cost_value)}` },
      { l: '可用现金', v: fmtMoney(acc.available_cash), s: `累计分红 ${fmtMoney(acc.cumulative_dividends)}` },
      { l: '当前浮盈亏', v: fmtSigned(acc.unrealized_pnl, ' 元'), c: clsDir(acc.unrealized_pnl), s: `已实现 ${fmtSigned(acc.realized_pnl, ' 元')}` },
      { l: '账面总盈亏', v: fmtSigned(acc.total_pnl, ' 元'), c: clsDir(acc.total_pnl), s: `总收益率 ${fmtSigned(acc.total_pnl_pct, '%')}` },
    ].map(k => `<div class="kpi-card">
      <div class="kpi-label">${k.l}</div>
      <div class="kpi-val num ${k.c || ''}">${k.v}</div>
      <div class="kpi-sub">${k.s}</div>
    </div>`).join('');
    if (acc.valuation_complete === false) {
      const missing = (acc.missing_quotes || []).map(esc).join('、');
      $('real-kpi-grid').insertAdjacentHTML('beforeend',
        `<div class="kpi-card" style="grid-column:1/-1;color:var(--warn)">
          行情缺失：${missing || '待核'} · 已知市值 ${fmtMoney(acc.known_market_value)}。
          总资产及浮盈亏暂不计算，缺价不代表亏损。
        </div>`);
    }

    renderLedgerTimes('real-kpi-grid', d);
    const sh = d.scan_health || null;
    const scanHealthEl = document.createElement('div');
    scanHealthEl.className = 'kpi-card';
    scanHealthEl.style.cssText = 'grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 14px;font-size:12px;';
    if (sh && sh.scan_time) {
      const degraded = Boolean(sh.degraded);
      const dotCls = degraded ? 'warn' : 'accent';
      const dotText = degraded ? '降级运行' : '监控正常';
      const totalMs = sh.timings_ms && Number.isFinite(sh.timings_ms.scan_total_ms)
        ? ` · 耗时 ${(sh.timings_ms.scan_total_ms / 1000).toFixed(1)}s` : '';
      scanHealthEl.innerHTML = `<span><b>盘中雷达</b> <span class="tag ${dotCls}">${dotText}</span> · 最近扫描 <b class="num">${esc(sh.scan_time)}</b>${totalMs}</span><span class="muted">行情源：${esc(sh.source || '--')} · 持仓 ${Number(sh.active_positions_count ?? 0)} 只（缺失 ${Number(sh.positions_missing ?? 0)}）· 异动 ${Number(sh.anomaly_count ?? 0)} 条</span>`;
    } else {
      scanHealthEl.innerHTML = `<span><b>盘中雷达</b> <span class="tag">待首扫</span> · 尚无最新扫描健康快照</span><span class="muted">下次盘中扫描后自动点亮</span>`;
    }
    $('real-kpi-grid').appendChild(scanHealthEl);
    const positions = d.positions || [];
    $('real-pos-count').textContent = positions.length;
    const cardsEl = $('real-position-cards');
    if (!positions.length) {
      cardsEl.innerHTML = '<div class="empty-state">当前无活跃实盘持仓</div>';
    } else {
      cardsEl.innerHTML = positions.map(p => {
        const alertCls = p.alert_state === 'near_stop' ? 'alert-stop' : (p.alert_state === 'near_target' ? 'alert-target' : '');
        const prog = p.range_progress_pct == null ? null
          : Math.max(0, Math.min(100, p.range_progress_pct));
        const badge = p.alert_state === 'quote_missing'
          ? '<span class="tag warn">行情待核</span>'
          : p.alert_state === 'near_stop'
            ? '<span class="tag up">贴近止损</span>'
            : (p.alert_state === 'near_target' ? '<span class="tag warn">接近目标</span>' : '<span class="tag accent">监控中</span>');
        const planTag = p.exit_plan
          ? `退出计划 v${p.exit_plan.version} (${p.exit_plan.confirmation})`
          : (d.plan_source_status === 'invalid' ? '退出计划数据待核' : '未匹配已确认退出计划');
        const catalystBadge = p.catalyst_due
          ? ` <span class="tag warn">催化到期 ${esc(p.catalyst_review_date || '')}</span>` : '';
        const structNote = p.structure_price != null
          ? `<div class="muted" style="font-size:11px;margin-top:3px;">结构复核位 <b class="num">${fmt(p.structure_price)}</b>（破位待复核，非硬止损）</div>` : '';
        const takeoverNote = (p.ledger_stop_loss != null && p.effective_stop != null
          && Math.abs(p.ledger_stop_loss - p.effective_stop) > 0.001)
          ? ` · 原账本止损 ${fmt(p.ledger_stop_loss)}` : '';
        const lr = p.latest_review || null;
        const lrVerdictMap = {
          maintain: '维持',
          propose_revision: '建议调整',
          needs_review: '待核',
          evaluated: '已评',
        };
        const lrHtml = lr
          ? `<div class="pos-plan-foot" style="border-top:none;padding-top:2px;font-size:11px;color:var(--muted);"><span>最近复评：<b style="color:var(--accent)">${esc(lrVerdictMap[lr.verdict] || lr.verdict || '--')}</b>${lr.assessed_at ? ` (${esc(String(lr.assessed_at).slice(0, 10))})` : ''}${lr.has_proposal ? ' · 含未生效建议' : ''}</span><span title="${esc(lr.rationale || '')}">${esc(String(lr.rationale || '').slice(0, 26))}${String(lr.rationale || '').length > 26 ? '…' : ''}</span></div>`
          : `<div class="pos-plan-foot" style="border-top:none;padding-top:2px;font-size:11px;color:var(--muted);"><span>最近复评：暂无记录</span><span>与正式退出计划分开展示</span></div>`;
        const flagHtml = Array.isArray(p.event_flags) && p.event_flags.length
          ? `<div class="pos-flags-row">${renderEventFlagBadges(p.event_flags)}</div>`
          : '';
        const weight = acc.total_assets > 0 ? roundPct(p.market_value / acc.total_assets * 100) : '--';
        return `<div class="pos-card ${alertCls}" data-symbol="${esc(p.symbol)}">
          <div class="pos-top">
            <div>
              <span class="pos-title">${esc(p.name || p.symbol)}</span>
              <span class="pos-code num">${esc(p.symbol)}</span>
              <div style="margin-top:4px;">${badge}${catalystBadge} <span class="muted" style="font-size:11px;margin-left:4px;">${p.shares}股 · 占比 ${weight}%</span></div>
              ${flagHtml}
            </div>
            <div class="pos-price">
              <div class="pos-live num ${clsDir(p.pct_chg)}">${fmt(p.live_price)}</div>
              <div class="pos-chg num ${clsDir(p.pct_chg)}">${p.pct_chg != null ? fmtSigned(p.pct_chg, '%') : '休市/待价'}</div>
            </div>
          </div>
          <div class="pos-metrics">
            <div class="pm-item"><span class="pm-lbl">摊薄成本</span><span class="pm-val num">${fmt(p.cost, 3)}</span></div>
            <div class="pm-item"><span class="pm-lbl">浮动盈亏</span><span class="pm-val num ${clsDir(p.unrealized_pnl)}">${fmtSigned(p.unrealized_pnl)}</span></div>
            <div class="pm-item"><span class="pm-lbl">盈亏比例</span><span class="pm-val num ${clsDir(p.unrealized_pnl_pct)}">${fmtSigned(p.unrealized_pnl_pct, '%')}</span></div>
          </div>
          <div class="range-wrap">
            <div class="range-labels">
              <span>止损 <b class="num down">${fmt(p.effective_stop)}</b> (${p.dist_to_stop_pct != null ? fmtSigned(p.dist_to_stop_pct, '%') : '--'})</span>
              <span>目标 <b class="num warn">${fmt(p.effective_target)}</b> (${p.dist_to_target_pct != null ? fmtSigned(p.dist_to_target_pct, '%') : '--'})</span>
            </div>
            <div class="range-track">${prog === null ? '' : `<div class="range-pin" style="left:${prog}%"></div>`}</div>
            ${structNote}
          </div>
          <div class="pos-plan-foot">
            <span>${esc(planTag)}${esc(takeoverNote)}</span>
            <span>市值 ${fmtMoney(p.market_value)} · 建仓 ${esc(p.entry_date || p.added || '--')}</span>
          </div>
          ${lrHtml}
        </div>`;
      }).join('');
    }

    // 实盘累计盈亏曲线
    const tc = themeColors();
    const curve = d.equity_curve || [];
    const eqCh = getOrInitChart('realEquity', $('chart-real-equity'));
    if (eqCh) {
      eqCh.setOption({
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          formatter: (params) => {
            const p = params[0];
            const item = curve[p.dataIndex];
            return `${esc(item?.date)}<br/>累计盈亏：<b>${fmtSigned(item?.cum_pnl, ' 元')}</b><br/><span style="opacity:.8">${esc(item?.label || '')}</span>`;
          },
        },
        grid: { left: 54, right: 20, top: 20, bottom: 32 },
        xAxis: { type: 'category', data: curve.map(c => c.date), axisLabel: { color: tc.muted, fontSize: 11 } },
        yAxis: { type: 'value', axisLabel: { color: tc.muted }, splitLine: { lineStyle: { color: tc.border } } },
        series: [{
          type: 'line',
          smooth: true,
          symbolSize: 6,
          data: curve.map(c => c.cum_pnl),
          lineStyle: { color: tc.accent, width: 2.5 },
          itemStyle: { color: tc.accent },
          areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: tc.accent + '44' }, { offset: 1, color: tc.accent + '03' }]) },
        }],
      });
    }

    // 实盘资金分布环形图
    const allocCh = getOrInitChart('realAlloc', $('chart-real-alloc'));
    if (allocCh) {
      const allocationReady = acc.valuation_complete !== false
        && acc.total_assets != null && acc.available_cash != null
        && positions.every(p => Number.isFinite(p.market_value));
      const allocData = allocationReady ? [
        ...positions.map(p => ({ name: p.name || p.symbol, value: p.market_value })),
        { name: '可用现金', value: acc.available_cash },
      ].filter(x => x.value > 0) : [];
      allocCh.setOption({
        backgroundColor: 'transparent',
        title: {
          show: !allocationReady,
          text: '估值不完整，暂不展示资金占比',
          left: 'center', top: 'middle',
          textStyle: { color: tc.muted, fontSize: 13, fontWeight: 'normal' },
        },
        tooltip: { trigger: 'item', formatter: '{b}: ¥{c} ({d}%)' },
        legend: { bottom: 0, textStyle: { color: tc.muted, fontSize: 11 } },
        series: [{
          type: 'pie',
          radius: ['42%', '68%'],
          center: ['50%', '45%'],
          label: { color: tc.text, formatter: '{b}\n{d}%', fontSize: 11 },
          data: allocData,
        }],
      });
    }

    // 生命周期事件轴
    const lc = d.lifecycle || [];
    $('real-lifecycle-list').innerHTML = lc.length
      ? lc.map(e => `<div class="tl-item" style="cursor:pointer" data-symbol="${esc(e.symbol || '')}">
          <div class="tl-top">
            <span>${esc(e.symbol || '')} · ${esc(e.event_type || '')}</span>
            <span class="muted num">${esc(String(e.recorded_at || '').slice(0, 16).replace('T', ' '))}</span>
          </div>
          <div class="tl-sub">${esc(e.rationale || e.request_id || '')}</div>
        </div>`).join('')
      : '<div class="empty-state">暂无生命周期事件</div>';

    // 近期已平仓
    $('real-closed-count').textContent = `${d.closed_count || 0} 笔`;
    const tbody = $('real-closed-table').querySelector('tbody');
    const rc = d.recent_closed || [];
    tbody.innerHTML = rc.length
      ? rc.map(c => `<tr class="clickable" data-symbol="${esc(c.symbol)}">
          <td><b>${esc(c.name || c.symbol)}</b> <span class="muted num">${esc(c.symbol)}</span></td>
          <td class="num">${fmt(c.cost, 3)}</td>
          <td class="num">${fmt(c.sell_price, 3)}</td>
          <td class="num ${clsDir(c.pnl)}">${fmtSigned(c.pnl)}</td>
          <td class="num muted">${esc(c.closed || '--')}</td>
        </tr>`).join('')
      : '<tr><td colspan="5" class="empty-state">暂无已平仓记录</td></tr>';
    syncSwapSelector(d);
  }

  function syncSwapSelector(d) {
    const sel = $('swap-cur-select');
    if (!sel) return;
    const prev = sel.value;
    const positions = d?.positions || [];
    sel.innerHTML = positions.length
      ? positions.map(p => `<option value="${esc(p.symbol)}">${esc(p.name || p.symbol)} (${esc(p.symbol)} · ${p.shares}股)</option>`).join('')
      : '<option value="">当前无活跃实盘仓</option>';
    if (prev && positions.some(p => p.symbol === prev)) sel.value = prev;
    applySwapSelectedPosition();
  }

  function applySwapSelectedPosition() {
    const sel = $('swap-cur-select');
    const sym = sel?.value;
    const pos = (state.data.real?.positions || []).find(p => p.symbol === sym);
    if (!pos) return;
    if ($('swap-cur-price') && pos.live_price != null) $('swap-cur-price').value = fmt(pos.live_price, 2);
    if ($('swap-cur-shares') && pos.shares != null) $('swap-cur-shares').value = String(pos.shares);
    if ($('swap-cur-stop')) $('swap-cur-stop').value = pos.effective_stop != null ? fmt(pos.effective_stop, 2) : '';
  }

  async function fetchSwapCandidatePrice() {
    const sym = ($('swap-cand-symbol')?.value || '').trim();
    const out = $('real-swap-result');
    if (!/^[0-9]{6}$/.test(sym)) {
      if (out) out.textContent = '请输入 6 位备选股票代码后再拉价。';
      return;
    }
    if (out) out.textContent = `正在拉取 ${sym} 最新行情…`;
    try {
      const resp = await apiGet(`/stock/${sym}`, { forceRefresh: false });
      const px = num(resp?.quote?.price ?? resp?.quote?.['最新价'] ?? resp?.kline?.indicators?.['收盘']);
      if (px != null && px > 0 && $('swap-cand-price')) {
        $('swap-cand-price').value = fmt(px, 2);
        if (out) out.textContent = `已填入 ${resp?.quote?.name || sym} 参考价 ${fmt(px, 2)}，确认预期收益后点「三路径试算」。`;
      } else if (out) {
        out.textContent = `未能取得 ${sym} 有效报价，可手动填写参考价。`;
      }
    } catch {
      if (out) out.textContent = `拉取 ${sym} 行情失败，可手动填写参考价。`;
    }
  }

  async function runSwapCompare() {
    const out = $('real-swap-result');
    if (!out) return;
    const curSym = ($('swap-cur-select')?.value || '').trim();
    const candSym = ($('swap-cand-symbol')?.value || '').trim();
    const curPrice = $('swap-cur-price')?.value?.trim();
    const curShares = $('swap-cur-shares')?.value?.trim();
    const candPrice = $('swap-cand-price')?.value?.trim();
    if (!/^[0-9]{6}$/.test(curSym) || !/^[0-9]{6}$/.test(candSym)) {
      out.textContent = '请先选择在仓持仓并填写 6 位备选代码。';
      return;
    }
    if (!(num(curPrice) > 0) || !(num(curShares) > 0) || !(num(candPrice) > 0)) {
      out.textContent = '请确保原仓现价、股数及备选现价均为正数。';
      return;
    }
    const qs = new URLSearchParams({
      cur_symbol: curSym,
      cand_symbol: candSym,
      cur_price: curPrice,
      cur_shares: curShares,
      cand_price: candPrice,
      cur_exp_ret: $('swap-cur-ret')?.value?.trim() || '0',
      cand_exp_ret: $('swap-cand-ret')?.value?.trim() || '0',
      horizon_days: $('swap-horizon')?.value?.trim() || '20',
      no_trade_buffer_pct: $('swap-buffer')?.value?.trim() || '1.5',
    });
    const curStop = $('swap-cur-stop')?.value?.trim();
    if (curStop) qs.set('cur_stop', curStop);
    if ($('swap-hard-stop')?.checked) qs.set('hard_stop_triggered', '1');

    out.textContent = '正在执行同期限单次扣费三路径对比…';
    try {
      const resp = await apiGet(`/swap-compare?${qs.toString()}`, { forceRefresh: true });
      const cmp = resp?.comparison;
      const res = cmp?.result || cmp;
      if (!res || cmp?.status === 'error' || !res.paths) {
        out.textContent = `对比不可用：${cmp?.message || resp?.reason || '参数或后端返回异常'}`;
        return;
      }
      const recMap = {
        EXIT_CURRENT_FIRST: '硬止损优先 · 立即退出原仓',
        SWAP_CANDIDATE: '净优势越过缓冲 · 支持换股',
        SELL_TO_CASH: '现金路径占优 · 卖出持现',
        HOLD_NO_TRADE_BUFFER: '优势未过缓冲 · 续持原仓',
      };
      const isDanger = res.recommendation === 'EXIT_CURRENT_FIRST';
      const pHold = res.paths.hold_current || {};
      const pSwap = res.paths.swap_to_candidate || {};
      const pCash = res.paths.sell_to_cash || {};
      const cards = [
        {
          key: 'hold_current',
          rec: res.recommendation === 'HOLD_NO_TRADE_BUFFER',
          title: `路径 1 · 续持 ${curSym}`,
          val: fmtMoney(pHold.expected_net_value),
          ret: pHold.expected_net_return_pct,
          sub: `${pHold.shares ?? curShares} 股 · 增量摩擦 ¥0.00`,
        },
        {
          key: 'swap_to_candidate',
          rec: res.recommendation === 'SWAP_CANDIDATE',
          title: `路径 2 · 换股 ${candSym}`,
          val: fmtMoney(pSwap.expected_net_value),
          ret: pSwap.expected_net_return_pct,
          sub: res.swap_executable === false ? '卖出净额不足 1 手' : `${pSwap.shares ?? '--'} 股 · 余现 ${fmtMoney(pSwap.residual_cash)} · 摩擦 ${fmtMoney(pSwap.total_friction ?? pSwap.incremental_friction)}`,
        },
        {
          key: 'sell_to_cash',
          rec: res.recommendation === 'SELL_TO_CASH' || isDanger,
          danger: isDanger,
          title: '路径 3 · 卖出持现',
          val: fmtMoney(pCash.expected_net_value),
          ret: pCash.expected_net_return_pct,
          sub: `周期 ${res.horizon_days}d · 含年化现金息`,
        },
      ];
      out.innerHTML = `<div class="swap-banner ${isDanger ? 'danger' : ''}">
        <span><b>裁决：${esc(recMap[res.recommendation] || res.recommendation)}</b>（<code>${esc(res.recommendation)}</code>）</span>
        <span class="muted">周期 ${res.horizon_days}d · 无交易缓冲 ${fmt(res.no_trade_buffer_pct, 1)}% · 原因：${esc(res.reason || '--')}</span>
      </div>
      <div class="swap-paths">${cards.map(c => `<div class="swap-path-card ${c.danger ? 'danger' : (c.rec ? 'recommended' : '')}">
        <div class="kpi-label">${esc(c.title)}</div>
        <div class="kpi-val num" style="font-size:19px;">${c.val}</div>
        <div class="num ${clsDir(c.ret)}" style="font-size:12px;font-weight:700;">净预期 ${c.ret != null ? fmtSigned(c.ret, '%') : '--'}</div>
        <div class="kpi-sub">${esc(c.sub)}</div>
      </div>`).join('')}</div>`;
    } catch {
      out.textContent = '换股三路径对比请求失败，请稍后重试。';
    }
  }

  function roundPct(v) { return Number.isFinite(v) ? v.toFixed(1) : '--'; }

  // ---------- ② GL-JCL 模拟实验室 ----------
  async function loadPaper(forceRefresh = false) {
    const d = await apiGet('/paper', { forceRefresh });
    state.data.paper = d;
    renderPaper(d);
  }

  function renderPaper(d) {
    if (d.ledger_status === 'unavailable') {
      $('paper-kpi-grid').innerHTML = '<div class="kpi-card" style="grid-column:1/-1;color:var(--warn)">模拟盘账本暂不可用或正在更新，请稍后刷新。当前状态不代表空仓。</div>';
      $('paper-slippage-grid').textContent = '暂不可用';
      $('paper-positions-table').querySelector('tbody').innerHTML = '<tr><td colspan="9">持仓数据待核</td></tr>';
      $('paper-closed-count').textContent = '--';
      $('paper-closed-table').querySelector('tbody').innerHTML = '<tr><td colspan="7">账本待核</td></tr>';
      for (const key of ['paperGroups', 'paperGauge', 'paperEquity']) {
        const chart = state.charts[key];
        if (chart && !chart.isDisposed()) chart.clear();
      }
      return;
    }
    const acc = d.account || {};
    $('paper-kpi-grid').innerHTML = [
      { l: '模拟总资本', v: fmtMoney(acc.paper_capital), s: `总资产 ${fmtMoney(acc.total_assets)}` },
      { l: '模拟可用现金', v: fmtMoney(acc.available_cash), s: `资金利用率 ${fmt(acc.utilization_pct, 1)}%` },
      { l: '当前浮盈亏', v: fmtSigned(acc.unrealized_pnl, ' 元'), c: clsDir(acc.unrealized_pnl), s: `活跃 ${d.positions?.length || 0} 仓` },
      { l: '流水已实现盈亏', v: fmtSigned(acc.realized_pnl, ' 元'), c: clsDir(acc.realized_pnl), s: `卖出 ${Number.isSafeInteger(d.recorded_sell_count) ? d.recorded_sell_count : '--'} 笔 · 含部分卖出` },
      { l: '制度损耗 (exec_delayed)', v: fmtSigned(d.slippage?.exec_delayed?.total_cny, ' 元'), s: `发生 ${d.slippage?.exec_delayed?.count || 0} 次` },
    ].map(k => `<div class="kpi-card">
      <div class="kpi-label">${k.l}</div>
      <div class="kpi-val num ${k.c || ''}">${k.v}</div>
      <div class="kpi-sub">${k.s}</div>
    </div>`).join('');
    if (acc.valuation_complete === false) {
      const missing = (acc.missing_quotes || []).map(esc).join('、');
      $('paper-kpi-grid').insertAdjacentHTML('beforeend',
        `<div class="kpi-card" style="grid-column:1/-1;color:var(--warn)">
          模拟盘估值不完整：${missing || '待核'} · 已知市值 ${fmtMoney(acc.known_market_value)}。
          暂不计算完整组合浮盈亏。
        </div>`);
    }

    renderLedgerTimes('paper-kpi-grid', d);
    if (d.inventory_status !== 'matched' || d.group_history_complete !== true) {
      const warning = document.createElement('div');
      warning.className = 'kpi-card paper-inventory-warning';
      warning.style.cssText = 'grid-column:1/-1;color:var(--warn);line-height:1.7';
      const codes = Array.isArray(d.inventory_conflicts)
        ? d.inventory_conflicts.join('、') : '';
      const reason = d.inventory_status === 'mismatch'
        ? `模拟盘库存与成交流水不一致：${codes || '待核'}`
        : (d.inventory_status !== 'matched'
          ? '模拟盘流水不完整或库存尚未核实' : '模拟盘历史分组归属待核');
      warning.textContent = reason + '。当前资产仅按可见持仓估值，不作为可信策略绩效。完整现金及成本对账以模拟盘总览为准。';
      $('paper-kpi-grid').appendChild(warning);
    }
    const tc = themeColors();
    const groups = d.groups || [];
    const quality = d.experiment_quality;
    const qualityBox = document.createElement('div');
    qualityBox.className = 'kpi-card paper-sample-quality';
    qualityBox.style.cssText = 'grid-column:1/-1;line-height:1.8';
    const heading = document.createElement('div');
    heading.className = 'kpi-label';
    heading.textContent = '实验样本质量 · 与账户账面盈亏分开统计';
    qualityBox.appendChild(heading);
    const subtitle = document.createElement('div');
    subtitle.style.cssText = 'font-size:12px;color:var(--muted)';
    subtitle.textContent = '下方账面图表保留所有已记录交易，包括被排除的实验样本。实验评价仅统计已复盘的完整持仓周期。';
    qualityBox.appendChild(subtitle);
    if (!quality || !['ok', 'partial'].includes(quality.status)) {
      const warning = document.createElement('div');
      warning.style.color = 'var(--warn)';
      warning.textContent = '实验排除登记或复盘统计尚未核实，不能据账面胜率评价策略。';
      qualityBox.appendChild(warning);
    } else {
      const labels = { exp: '实验组', ctrl_a: '直觉对照组', ctrl_b: '随机对照组' };
      for (const [key, label] of Object.entries(labels)) {
        const group = quality.groups?.[key];
        const item = document.createElement('div');
        item.className = 'paper-sample-quality-row';
        item.style.cssText = 'font-size:13px;margin-top:5px';
        if (!group || !['available', 'insufficient'].includes(group.status)) {
          item.textContent = `${label}：证据不足，暂停比较`;
          item.style.color = 'var(--warn)';
        } else {
          const n = group.usable_return_samples;
          const excluded = group.excluded_reviews;
          const validCounts = Number.isSafeInteger(n) && n >= 0
            && Number.isSafeInteger(excluded) && excluded >= 0;
          if (!validCounts) {
            item.textContent = `${label}：统计数量待核`;
          } else {
            const metricsValid = group.comparison_eligible === true
              && n > 0 && Number.isFinite(group.equal_weight_net_return);
            const metric = metricsValid
              ? `等权净收益 ${(group.equal_weight_net_return * 100).toFixed(2)}%`
              : '无可比较收益样本';
            const suffix = metricsValid && n < 30 ? ' · 样本不足，仅作记录' : '';
            item.textContent = `${label}：有效收益样本 ${n} · 排除 ${excluded} · ${metric}${suffix}`;
          }
        }
        qualityBox.appendChild(item);
      }
    }
    $('paper-kpi-grid').appendChild(qualityBox);
    const ch1 = getOrInitChart('paperGroups', $('chart-paper-groups'));
    if (ch1) {
      ch1.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis' },
        legend: { data: ['已实现盈亏', '当前浮盈亏', '账面胜率%'], textStyle: { color: tc.muted } },
        grid: { left: 48, right: 48, top: 36, bottom: 28 },
        xAxis: { type: 'category', data: groups.map(g => g.group), axisLabel: { color: tc.text } },
        yAxis: [
          { type: 'value', name: '元', axisLabel: { color: tc.muted }, splitLine: { lineStyle: { color: tc.border } } },
          { type: 'value', name: '%', min: 0, max: 100, axisLabel: { color: tc.muted }, splitLine: { show: false } },
        ],
        series: [
          { name: '已实现盈亏', type: 'bar', data: groups.map(g => g.realized_pnl), itemStyle: { color: tc.up } },
          { name: '当前浮盈亏', type: 'bar', data: groups.map(g => g.unrealized_pnl), itemStyle: { color: tc.accent } },
          { name: '账面胜率%', type: 'line', yAxisIndex: 1, data: groups.map(g => g.win_rate_pct ?? null), itemStyle: { color: tc.warn }, smooth: true },
        ],
      });
    }

    const ch2 = getOrInitChart('paperGauge', $('chart-paper-gauge'));
    if (ch2) {
      ch2.setOption({
        backgroundColor: 'transparent',
        series: [{
          type: 'gauge',
          startAngle: 200, endAngle: -20,
          min: 0, max: 100,
          progress: { show: true, width: 14, itemStyle: { color: tc.accent } },
          axisLine: { lineStyle: { width: 14, color: [[1, tc.border]] } },
          axisTick: { show: false }, splitLine: { show: false }, axisLabel: { show: false },
          pointer: { show: false },
          title: { offsetCenter: [0, '35%'], color: tc.muted, fontSize: 11 },
          detail: { valueAnimation: true, fontSize: 22, offsetCenter: [0, '0%'], color: tc.text, formatter: '{value}%' },
          data: acc.utilization_pct == null ? [] : [{ value: acc.utilization_pct, name: '资金利用率' }],
        }],
      });
    }

    // 模拟盘累计盈亏演进曲线
    const pCurve = d.inventory_status === 'matched' ? (d.equity_curve || []) : [];
    const peq = getOrInitChart('paperEquity', $('chart-paper-equity'));
    if (peq && d.inventory_status !== 'matched') {
      peq.clear();
      peq.setOption({
        title: { text: '库存或流水待核，暂停展示累计绩效',
          left: 'center', top: 'middle', textStyle: { color: tc.muted, fontSize: 13 } }
      });
    } else if (peq) {
      peq.clear();
      peq.setOption({
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          formatter: (params) => {
            const p = params[0];
            const item = pCurve[p.dataIndex];
            return `${esc(item?.date)}<br/>累计盈亏：<b>${fmtSigned(item?.cum_pnl, ' 元')}</b><br/><span style="opacity:.8">${esc(item?.label || '')}</span>`;
          },
        },
        grid: { left: 54, right: 20, top: 20, bottom: 32 },
        xAxis: { type: 'category', data: pCurve.map(c => c.date), axisLabel: { color: tc.muted, fontSize: 11 } },
        yAxis: { type: 'value', axisLabel: { color: tc.muted }, splitLine: { lineStyle: { color: tc.border } } },
        series: [{
          type: 'line',
          smooth: true,
          symbolSize: 6,
          data: pCurve.map(c => c.cum_pnl),
          lineStyle: { color: tc.up, width: 2.5 },
          itemStyle: { color: tc.up },
          areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: tc.up + '44' }, { offset: 1, color: tc.up + '03' }]) },
        }],
      });
    }

    $('paper-slippage-grid').innerHTML = `
      <div class="slip-box">
        <div class="kpi-label">制度损耗 (T+1/跌停顺延)</div>
        <div class="pm-val num ${clsDir(d.slippage?.exec_delayed?.total_cny)}">${fmtSigned(d.slippage?.exec_delayed?.total_cny, ' 元')}</div>
        <div class="kpi-sub">${d.slippage?.exec_delayed?.count || 0} 笔</div>
      </div>
      <div class="slip-box">
        <div class="kpi-label">纪律损耗 (delayed_execution)</div>
        <div class="pm-val num ${clsDir(d.slippage?.delayed_execution?.total_cny)}">${fmtSigned(d.slippage?.delayed_execution?.total_cny, ' 元')}</div>
        <div class="kpi-sub">${d.slippage?.delayed_execution?.count || 0} 笔</div>
      </div>`;

    const tbody = $('paper-positions-table').querySelector('tbody');
    const pos = d.positions || [];
    tbody.innerHTML = pos.length
      ? pos.map(p => `<tr class="clickable" data-symbol="${esc(p.symbol)}">
          <td><span class="tag accent">${esc(p.group || 'exp')}</span></td>
          <td><b>${esc(p.name || p.symbol)}</b> <span class="muted num">${esc(p.symbol)}</span></td>
          <td class="muted">${esc(p.intent || '--')}</td>
          <td class="num">${p.shares}</td>
          <td class="num">${fmt(p.cost, 3)}</td>
          <td class="num">${fmt(p.live_price, 3)}</td>
          <td class="num ${clsDir(p.unrealized_pnl)}">${fmtSigned(p.unrealized_pnl)} (${fmtSigned(p.unrealized_pnl_pct, '%')})</td>
          <td class="num">${fmt(p.effective_stop)} / ${fmt(p.effective_target)}</td>
          <td>${p.has_pending ? '<span class="tag warn">顺延待卖</span>' : '<span class="tag">活跃</span>'}${p.live_price == null ? ' <span class="tag warn">行情待核</span>' : ''}</td>
        </tr>`).join('')
      : '<tr><td colspan="9" class="empty-state">当前模拟盘空仓</td></tr>';

    $('paper-closed-count').textContent = `${d.closed_count || 0} 笔`;
    const cbody = $('paper-closed-table').querySelector('tbody');
    const rc = d.recent_closed || [];
    cbody.innerHTML = rc.length
      ? rc.map(c => `<tr class="clickable" data-symbol="${esc(c.symbol)}">
          <td><span class="tag">${esc(c.group || 'exp')}</span></td>
          <td><b>${esc(c.name || c.symbol)}</b> <span class="muted num">${esc(c.symbol)}</span></td>
          <td class="muted">${esc(c.intent || '--')}</td>
          <td class="num">${fmt(c.cost, 3)}</td>
          <td class="num">${fmt(c.exit_price ?? c.sell_price, 3)}</td>
          <td class="num ${clsDir(c.pnl)}">${fmtSigned(c.pnl)}</td>
          <td class="num muted">${esc(c.closed_date || c.closed || '--')}</td>
        </tr>`).join('')
      : '<tr><td colspan="7" class="empty-state">暂无已平仓模拟单</td></tr>';

    const trGrid = $('paper-tracks-grid');
    if (trGrid) {
      const tb = d.track_breakdown || {};
      const trackMeta = [
        { k: 'trend', label: '趋势突破轨 (trend)', cls: 'up' },
        { k: 'mean_reversion', label: '短期超跌 (mean_reversion)', cls: 'down' },
        { k: 'quality_mispriced', label: '优质错杀 (quality_mispriced)', cls: 'accent' },
        { k: 'unclassified', label: '历史未标轨', cls: '' },
      ];
      trGrid.innerHTML = trackMeta.map(tm => {
        const row = tb[tm.k] || { active_count: 0, trade_count: 0, realized_pnl: 0 };
        return `<div class="track-card">
          <div class="kpi-label">${esc(tm.label)}</div>
          <div class="kpi-val num ${clsDir(row.realized_pnl)}" style="font-size:19px;">${fmtSigned(row.realized_pnl, ' 元')}</div>
          <div class="kpi-sub">活跃 ${row.active_count ?? 0} 仓 · 流水 ${row.trade_count ?? 0} 笔</div>
        </div>`;
      }).join('');
    }
    const feeNote = $('paper-fee-note');
    if (feeNote) {
      const ff = d.fee_friction || {};
      const recordedTxt = ff.recorded_fee_count > 0 && ff.total_fee_cny != null
        ? `当前模拟流水已显式记录手续费 ${ff.recorded_fee_count} 笔，合计 ${fmtMoney(ff.total_fee_cny)}。`
        : '当前模拟流水未单独拆分 fee 字段，以下参考三年实证摩擦基准。';
      feeNote.textContent = `${recordedTxt} ${ff.reference_note || ''}`;
    }
  }

  // ---------- ③ 概率校准中心 ----------
  async function loadCalibration(forceRefresh = false) {
    const month = $('cal-month-input').value.trim();
    const qs = month ? `?month=${encodeURIComponent(month)}` : '';
    const d = await apiGet('/calibration' + qs, { forceRefresh });
    state.data.calibration = d;
    renderCalibration(d);
  }

  function renderCalibration(d) {
    const rep = d.report || {};
    const dirStats = rep.directional || rep.direction_scoring || {};
    const matched = dirStats.matched ?? dirStats.sample_size ?? d.results_total ?? 0;
    const brier = dirStats.brier_score ?? rep.brier_score;
    const hitRate = dirStats.hit_rate ?? dirStats.accuracy;
    const sampleStatus = matched < 30 ? `样本不足 (${matched}/30)，暂不下校准优劣定论` : `已达标 (${matched} 条)`;
    $('cal-sample-note').textContent = sampleStatus;

    $('cal-kpi-grid').innerHTML = [
      { l: '判断账本总数', v: d.judgments_total ?? 0, s: `已结算 ${d.results_total ?? 0} 条` },
      { l: 'Brier 评分', v: brier != null ? fmt(brier, 4) : '--', s: '越低越精准 (0=完美)' },
      { l: '方向命中率', v: hitRate != null ? fmt(hitRate * 100, 1) + '%' : '--', s: sampleStatus },
      { l: '待结算队列', v: d.pending_settlement?.length ?? 0, s: '窗口到期自动结算' },
    ].map(k => `<div class="kpi-card">
      <div class="kpi-label">${k.l}</div>
      <div class="kpi-val num">${k.v}</div>
      <div class="kpi-sub">${k.s}</div>
    </div>`).join('');

    const bNote = $('cal-blind-note');
    const bGrid = $('cal-blind-kpi');
    if (bNote && bGrid) {
      const be = d.blind_eval;
      if (!be || be.status !== 'ok') {
        bNote.textContent = '盲评台账暂无数据或暂不可用';
        bGrid.innerHTML = '<div class="kpi-card"><div class="kpi-label">盲评状态</div><div class="kpi-val">--</div><div class="kpi-sub">等待首批 seal / judge 记录</div></div>';
      } else {
        const ps = be.paired_summary || {};
        const minN = be.min_samples_for_verdict ?? 30;
        const mCnt = ps.matured_paired_count ?? 0;
        const verdictMap = {
          INSUFFICIENT_SAMPLE_DESCRIPTIVE_ONLY: `样本不足 (${mCnt}/${minN}) · 仅描述统计`,
          POSITIVE_INCREMENT: `正向增量 (${mCnt} 对已成熟)`,
          NO_POSITIVE_INCREMENT: `未见正增量 (${mCnt} 对已成熟)`,
        };
        bNote.textContent = `${be.protocol_id || 'blind_eval'} · ${be.horizon_days ?? 20}日窗口 · ${verdictMap[be.verdict] || be.verdict || '--'}`;
        const f = be.funnel || {};
        const deltaAll = ps.mean_delta_all_pct;
        const randBase = ps.random_veto_baseline_pct;
        const skill = ps.skill_over_random_pct;
        bGrid.innerHTML = [
          { l: '配对成熟样本', v: `${mCnt} / ${minN}`, s: `封存 ${f.sealed ?? 0} · 首判I ${f.judged_I ?? 0} · 揭晓H ${f.revealed_H ?? 0}` },
          { l: '全分母平均增量', v: deltaAll != null ? fmtSigned(deltaAll, '%') : '--', c: clsDir(deltaAll), s: `一致 ${ps.agreements_count ?? 0} · 否决 ${ps.veto_count ?? 0}` },
          { l: '技巧差 (vs 随机删票)', v: skill != null ? fmtSigned(skill, '%') : '--', c: clsDir(skill), s: `随机基线 ${randBase != null ? fmtSigned(randBase, '%') : '--'}` },
          { l: '否决避险 / 错失', v: `${ps.avoided_losses_count ?? 0} / ${ps.missed_gains_count ?? 0}`, s: `首判I-Q均值 ${ps.mean_i_minus_q_pct != null ? fmtSigned(ps.mean_i_minus_q_pct, '%') : '--'}` },
        ].map(k => `<div class="kpi-card">
          <div class="kpi-label">${esc(k.l)}</div>
          <div class="kpi-val num ${k.c || ''}">${esc(k.v)}</div>
          <div class="kpi-sub">${esc(k.s)}</div>
        </div>`).join('');
      }
    }

    const bSteps = $('cal-blind-steps');
    if (bSteps) {
      const be = d.blind_eval || {};
      const f = be.funnel || {};
      const ps = be.paired_summary || {};
      const minN = be.min_samples_for_verdict ?? 30;
      const steps = [
        { idx: 'STEP 01', title: '脱敏封存', val: f.sealed ?? 0, desc: '隐去代码与名称 · daily_cap=4' },
        { idx: 'STEP 02', title: '锁定首判 I', val: f.judged_I ?? 0, desc: '不可覆盖 · 先于任何揭晓' },
        { idx: 'STEP 03', title: '揭晓二判 H', val: f.revealed_H ?? 0, desc: '核验独立判断前后偏移' },
        { idx: 'STEP 04', title: `${be.horizon_days ?? 20}d 配对成熟`, val: `${ps.matured_paired_count ?? 0}/${minN}`, desc: '满 30 对后才下优劣定论' },
      ];
      bSteps.innerHTML = steps.map(s => `<div class="blind-step">
        <div class="blind-step-idx">${esc(s.idx)}</div>
        <div class="blind-step-title">${esc(s.title)}</div>
        <div class="blind-step-val num">${esc(s.val)}</div>
        <div class="blind-step-desc">${esc(s.desc)}</div>
      </div>`).join('');
    }

    const brBody = $('cal-blind-recent-table')?.querySelector('tbody');
    if (brBody) {
      const rows = Array.isArray(d.blind_eval_recent) ? d.blind_eval_recent : [];
      brBody.innerHTML = rows.length
        ? rows.map(r => {
            const symTxt = r.symbol ? `${esc(r.name || '')} ${esc(r.symbol)}`.trim() : '<span class="muted">脱敏隐匿</span>';
            return `<tr>
              <td class="num">${esc(r.sample_id || '--')}</td>
              <td><span class="tag">${esc(r.status || '--')}</span></td>
              <td class="num muted">${esc(String(r.sealed_at || '--').slice(0, 10))}</td>
              <td>${symTxt}</td>
              <td class="num">${esc(r.i_decision ?? '--')}</td>
              <td class="num">${esc(r.h_decision ?? '--')}</td>
              <td class="num ${clsDir(r.paired_delta_pct)}">${r.paired_delta_pct != null ? fmtSigned(r.paired_delta_pct, '%') : '--'}</td>
            </tr>`;
          }).join('')
        : '<tr><td colspan="7" class="empty-state">盲评台账暂无记录（可在盘后运行 blind_eval seal_from_pool 封存首批脱敏盲包）</td></tr>';
    }

    const sdGrid = $('cal-six-dim-grid');
    if (sdGrid) {
      const sd = d.six_dim_index || d.report?.six_dim_index || {};
      const dims = [
        { k: 'strategy_return', label: '① 策略收益' },
        { k: 'indicator_ablation', label: '② 指标消融' },
        { k: 'screening_funnel', label: '③ 选股漏斗' },
        { k: 'timing_execution', label: '④ 择时执行' },
        { k: 'independent_judgment', label: '⑤ 独立判断' },
        { k: 'market_regime', label: '⑥ 市场体制' },
      ];
      sdGrid.innerHTML = dims.map(dm => {
        const info = sd[dm.k] || {};
        const st = info.status || (info.statistical_ready === true ? 'ready' : (info.statistical_ready === false ? 'collecting' : 'unknown'));
        const tagCls = (st === 'ready' || st === 'archived_report') ? 'down' : (st === 'collecting' ? 'warn' : '');
        const extra = dm.k === 'independent_judgment'
          ? `成熟配对 ${info.matured_paired_count ?? 0}/30 · ${info.verdict || '--'}`
          : (dm.k === 'market_regime'
            ? `方向已配 ${info.directional_matched ?? 0}/30`
            : `数据源：${info.source || '--'}`);
        return `<div class="six-dim-card">
          <div class="six-dim-top">
            <span class="six-dim-name">${esc(dm.label)}</span>
            <span class="tag ${tagCls}">${esc(st)}</span>
          </div>
          <div class="six-dim-meta">${esc(extra)}</div>
        </div>`;
      }).join('');
    }

    const tc = themeColors();
    const curve = d.reliability_curve || [];
    const ch = getOrInitChart('calibration', $('chart-calibration'));
    if (ch) {
      ch.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'item' },
        grid: { left: 48, right: 24, top: 24, bottom: 34 },
        xAxis: { type: 'value', name: '标称概率', min: 0.4, max: 1, axisLabel: { color: tc.muted }, splitLine: { lineStyle: { color: tc.border } } },
        yAxis: { type: 'value', name: '实际命中', min: 0, max: 1, axisLabel: { color: tc.muted }, splitLine: { lineStyle: { color: tc.border } } },
        series: [
          {
            name: '完美校准线',
            type: 'line',
            data: [[0.4, 0.4], [1, 1]],
            lineStyle: { type: 'dashed', color: tc.muted },
            symbol: 'none',
          },
          {
            name: '实际校准',
            type: 'scatter',
            symbolSize: (val) => Math.max(10, Math.min(28, (val[2] || 1) * 4)),
            itemStyle: { color: tc.accent },
            data: curve.filter(c => c.actual != null).map(c => [c.predicted, c.actual, c.count]),
          },
        ],
      });
    }

    const ptbody = $('cal-pending-table').querySelector('tbody');
    const pend = d.pending_settlement || [];
    ptbody.innerHTML = pend.length
      ? pend.map(j => `<tr class="clickable" data-symbol="${esc(j.symbol)}">
          <td class="num"><b>${esc(j.symbol)}</b></td>
          <td><span class="tag">${esc(j.domain)}</span></td>
          <td>${esc(j.direction || '--')}</td>
          <td class="num">${j.probability != null ? fmt(j.probability * 100, 0) + '%' : '--'}</td>
          <td class="num">${fmt(j.planned_entry)} / ${fmt(j.stop_loss)} / ${fmt(j.target)}</td>
          <td class="num ${j.days_left <= 2 ? 'warn' : ''}">${j.days_left != null ? `${j.days_left}天` : '--'}</td>
        </tr>`).join('')
      : '<tr><td colspan="6" class="empty-state">无待结算方向判断</td></tr>';

    renderJudgmentsTable();
  }

  function renderJudgmentsTable() {
    const d = state.data.calibration;
    if (!d) return;
    const dom = $('cal-domain-filter').value;
    const kw = $('cal-search-input').value.trim().toLowerCase();
    const list = (d.judgments || []).filter(j => {
      if (dom !== 'all' && j.domain !== dom) return false;
      if (kw && !(`${j.symbol} ${j.thesis} ${j.invalidation}`).toLowerCase().includes(kw)) return false;
      return true;
    });
    const tbody = $('cal-judgments-table').querySelector('tbody');
    tbody.innerHTML = list.length
      ? list.map(j => `<tr class="clickable" data-symbol="${esc(j.symbol || '')}">
          <td class="num muted">${esc(String(j.timestamp || '').slice(0, 16).replace('T', ' '))}</td>
          <td class="num"><b>${esc(j.symbol || '--')}</b></td>
          <td><span class="tag">${esc(j.domain)}</span> <span class="muted">${j.record_kind === 'directional_forecast' ? '预测' : '理由'}</span></td>
          <td class="num">${esc(j.direction || '--')} ${j.probability != null ? fmt(j.probability * 100, 0) + '%' : ''}</td>
          <td class="num">${fmt(j.planned_entry)} / ${fmt(j.stop_loss)} / ${fmt(j.target)}</td>
          <td style="max-width:360px;">${esc(j.thesis).slice(0, 90)}${j.thesis.length > 90 ? '…' : ''}</td>
          <td>${j.settled
            ? `<span class="tag ${clsDir(j.outcome?.actual_return)}">已结 ${fmtSigned(j.outcome?.actual_return, '%')}</span>`
            : '<span class="tag accent">待跟踪</span>'}</td>
        </tr>`).join('')
      : '<tr><td colspan="7" class="empty-state">无匹配记录</td></tr>';
  }

  // ---------- ④ 市场雷达与选股漏斗 ----------
  async function loadMarket(forceRefresh = false) {
    // 快路径：漏斗 + 自选实时价 + 终池/批筛，200ms 秒出
    const d = await apiGet('/market', { forceRefresh });
    state.data.market = d;
    renderMarket(d);
    // 慢路径：板块轮动独立异步加载，绝不阻塞全页
    await loadSectorRotation(forceRefresh);
  }

  async function loadSectorRotation(forceRefresh = false) {
    const hint = $('rot-status-hint');
    if (hint) hint.textContent = '(计算行业动量中…)';
    try {
      const r = await apiGet('/sector-rotation', { forceRefresh });
      state.data.sectorRotation = r.sector_rotation;
      if (r.sector_rotation && !r.sector_rotation.error) {
        const dt = r.sector_rotation.trade_date || r.sector_rotation.data_as_of || '待核';
        const cnt = r.sector_rotation.total_industries ?? r.sector_rotation.total_sectors
          ?? (r.sector_rotation.all_industries || []).length;
        const srcTxt = r.sector_rotation.source_mode === 'sw2021_constituent_composite'
          ? 'SW2021 成分股等权合成 · pre_close 链式'
          : (r.sector_rotation.source === 'local_kline_archive'
            ? (r.sector_rotation.trading_calendar_verified === false
              ? '本地复权快照 · 交易日连续性未核验' : '本地复权日线')
            : '申万一级');
        if (hint) hint.textContent = r.sector_rotation.mode === 'snapshot_only'
          ? '(仅有行业快照，不能计算历史动量)'
          : `(${srcTxt} · 截至 ${dt} · 共${cnt}行业${cnt > 34 ? '，展示强弱前15/后15' : ''})`;
      } else {
        if (hint) hint.textContent = `(${r.sector_rotation?.error || r.error || '暂不可用'})`;
      }
      renderSectorRotationChart(r.sector_rotation);
    } catch {
      state.data.sectorRotation = null;
      if (hint) hint.textContent = '(行业数据暂不可用，稍后刷新)';
      renderSectorRotationChart(null);
    }
  }

  function renderMarket(d) {
    if (state.data.sectorRotation) renderSectorRotationChart(state.data.sectorRotation);
    const funnel = d.funnel || {};
    const ov = d.pool_overview || {};
    $('funnel-meta-label').textContent = funnel.trade_date
      ? `终池日 ${funnel.trade_date} · ${funnel.policy || funnel.file || ''}`
      : '无终池文件';

    // 五层池全景 KPI 卡
    const l1 = ov.l1 ?? 0;
    const fina = ov.fina_pool ?? 0;
    const l2 = ov.l2 ?? 0;
    const fin = ov.final_pool ?? (funnel.items || []).length;
    const convPct = l1 > 0 ? fmt((fin / l1) * 100, 1) : '--';
    const recReady = d.recommendation_status === 'ok';
    const recNote = recReady
      ? `${esc(d.recommendation_date || '')} · 仅计仍待复核的建仓记录`
      : (d.recommendation_status === 'no_structured_records'
        ? '当日尚无结构化登记' : '推荐数据待核');
    const lp = d.left_pool || {};
    $('market-pools-kpi').innerHTML = [
      { l: '① L1 流动性/市值池', v: `${l1} 只`, s: `财务合格 ${fina} · 技术过筛 ${l2}` },
      { l: '② 每日趋势终池', v: `${fin} 只`, c: 'accent', s: `L2 ∩ 财务 · 转化率 ${convPct}%` },
      { l: '③ 左侧双轨候选池', v: `${lp.total ?? 0} 只`, c: (lp.total ?? 0) > 0 ? 'down' : '', s: `超跌 ${lp.short_rebound_count ?? 0} / 优质错杀 ${lp.quality_mispriced_count ?? 0}` },
      { l: '④ 自选观察池', v: `${ov.watchlist ?? (d.watchlist || []).length} 只`, s: 'watchlist.json 长期跟踪' },
      { l: '⑤ 正式推荐 / 条件复核', v: recReady ? `${ov.recommendations_formal ?? '--'} / ${ov.recommendations_conditional ?? '--'}` : '-- / --', c: recReady && ov.recommendations_formal > 0 ? 'up' : '', s: recNote },
      { l: '⑥ 当前实盘持仓', v: ov.active_positions == null ? '--' : `${ov.active_positions} 只`, s: d.real_ledger_status === 'ok' ? '已建仓闭环跟踪' : '账户数据待核' },
    ].map(k => `<div class="kpi-card">
      <div class="kpi-label">${k.l}</div>
      <div class="kpi-val num ${k.c || ''}">${k.v}</div>
      <div class="kpi-sub">${k.s}</div>
    </div>`).join('');

    const brMeta = $('market-breadth-meta');
    const brGrid = $('market-breadth-grid');
    if (brMeta && brGrid) {
      const mc = d.market_check || null;
      const mb = d.market_breadth || mc?.market_breadth || null;
      const regimeMap = {
        broad_strength: '普涨偏强',
        broad_bounce_weak_index: '指数弱·个股普反',
        index_led_narrow: '指数强·窄幅分化',
        systemic_weakness: '系统偏弱',
        neutral: '中性轮动',
        unknown: '未知',
      };
      if (!mc && (!mb || mb.status !== 'ok')) {
        brMeta.textContent = '市场宽度或天气数据暂不可用';
        brGrid.innerHTML = '<div class="kpi-card"><div class="kpi-label">市场状态</div><div class="kpi-val">--</div><div class="kpi-sub">请稍后刷新重试</div></div>';
      } else {
        const mbOk = mb && mb.status === 'ok';
        brMeta.textContent = [
          mbOk ? `截至 ${mb.as_of_date || '--'} · 样本 ${mb.sample_stocks ?? '--'} 只` : '宽度暂缺',
          mbOk ? `宽度状态：${regimeMap[mb.breadth_regime] || mb.breadth_regime || '--'}` : '',
        ].filter(Boolean).join(' · ');
        const mcTrend = mc?.trend || '--';
        const mcCls = mcTrend === '多头排列' ? 'up' : (mcTrend === '空头排列' ? 'down' : 'warn');
        const advRatio = mbOk ? mb.advance_ratio_pct : null;
        const ma20p = mbOk ? mb.pct_above_ma20 : null;
        const ma60p = mbOk ? mb.pct_above_ma60 : null;
        const ewRet = mbOk ? mb.equal_weight_return_pct : null;
        const hsRet = mbOk ? mb.hs300_return_pct : (mc?.pct_chg ?? null);
        const ewDiff = mbOk ? mb.ew_minus_hs300_pp : null;
        brGrid.innerHTML = [
          {
            l: '沪深300天气 / 风险系数',
            v: mc ? `${mcTrend} · ${fmt(mc.risk_factor, 1)}` : '--',
            c: mcCls,
            s: mc?.action ? esc(String(mc.action).slice(0, 32)) : '无日频天气缓存',
          },
          {
            l: '涨跌比 (上涨占比)',
            v: advRatio != null ? `${fmt(advRatio, 1)}%` : '--',
            c: advRatio == null ? '' : (advRatio >= 55 ? 'up' : (advRatio <= 35 ? 'down' : '')),
            s: mbOk ? `涨 ${mb.advance_count ?? 0} / 跌 ${mb.decline_count ?? 0} / 平 ${mb.flat_count ?? 0}` : '--',
          },
          {
            l: '站上 MA20 / MA60',
            v: ma20p != null ? `${fmt(ma20p, 1)}% / ${ma60p != null ? fmt(ma60p, 1) + '%' : '--'}` : '--',
            c: ma20p == null ? '' : (ma20p >= 55 ? 'up' : (ma20p < 35 ? 'down' : '')),
            s: 'pre_close 链式均线口径',
          },
          {
            l: '等权均值 vs 沪深300',
            v: ewRet != null ? fmtSigned(ewRet, '%') : '--',
            c: clsDir(ewRet),
            s: `HS300 ${hsRet != null ? fmtSigned(hsRet, '%') : '--'} · 差值 ${ewDiff != null ? fmtSigned(ewDiff, 'pp') : '--'}`,
          },
          {
            l: '涨跌停 / 行业扩散',
            v: mbOk ? `${mb.limit_up_count ?? 0} / ${mb.limit_down_count ?? 0}` : '--',
            c: mbOk && (mb.limit_down_ratio_pct ?? 0) >= 1.5 ? 'down' : '',
            s: mbOk ? `申万上涨 ${mb.sector_up_count ?? 0}/${mb.sector_total_count ?? 0} (${fmt(mb.sector_diffusion_pct, 1)}%)` : '--',
          },
        ].map(k => `<div class="kpi-card">
          <div class="kpi-label">${esc(k.l)}</div>
          <div class="kpi-val num ${k.c || ''}">${esc(k.v)}</div>
          <div class="kpi-sub">${esc(k.s)}</div>
        </div>`).join('');
      }
    }

    renderMarketRecTable();

    const fch = getOrInitChart('funnel', $('chart-funnel'));
    if (fch) {
      const stages = funnel.stages || [];
      const base = stages[0]?.count || 1;
      fch.setOption({
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'item',
          formatter: p => {
            const pct = base > 0 ? ((p.value / base) * 100).toFixed(1) : '0.0';
            return `${p.name}<br/><b>${p.value} 只</b>（占 L1 ${pct}%）`;
          },
        },
        series: [{
          type: 'funnel',
          left: '8%', width: '84%', top: 14, bottom: 14,
          minSize: '22%',
          sort: 'none',
          gap: 3,
          label: {
            show: true,
            position: 'inside',
            color: '#F8FAFC',
            fontWeight: 600,
            formatter: p => `${p.name}: ${p.value} 只`,
          },
          data: stages.map((s, i) => ({
            name: s.name,
            value: s.count || 0,
            itemStyle: { color: ['#0284C7', '#0EA5E9', '#38BDF8', '#F59E0B'][i % 4] },
          })),
        }],
      });
    }

    const wl = d.watchlist || [];
    $('wl-count').textContent = `${wl.length} 只`;
    $('market-watchlist-table').querySelector('tbody').innerHTML = wl.length
      ? wl.map(w => `<tr class="clickable" data-symbol="${esc(w.symbol)}">
          <td><b>${esc(w.name || w.symbol)}</b> <span class="muted num">${esc(w.symbol)}</span></td>
          <td class="num">${fmt(w.live_price)}</td>
          <td class="num ${clsDir(w.pct_chg)}">${fmtSigned(w.pct_chg, '%')}</td>
          <td class="num muted">${esc(w.added || w.quote_time || '--')}${w.in_position ? ' <span class="tag up">持仓</span>' : ''}</td>
        </tr>`).join('')
      : '<tr><td colspan="4" class="empty-state">自选池为空</td></tr>';

    renderMarketLeftPoolTable();
    renderMarketPoolTable();
  }

  function renderMarketRecTable() {
    const d = state.data.market;
    if (!d) return;
    const tbody = $('market-rec-table').querySelector('tbody');
    if (d.recommendation_status !== 'ok') {
      $('market-rec-count').textContent = '--';
      const text = d.recommendation_status === 'no_structured_records'
        ? '当日尚无结构化推荐登记。历史判断可在概率校准中心查阅。'
        : (d.recommendation_status === 'snapshot_changed'
          ? '查询期间记录发生变化，请刷新后查看。'
          : '推荐记录暂不可用，不能据此认定今天没有推荐。');
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">${esc(text)}</td></tr>`;
      return;
    }
    const filterVal = $('market-rec-filter')?.value || 'all';
    const list = (d.recommendations || []).filter(r =>
      filterVal === 'all' || (filterVal === 'watch' ? r.watch_eligible : r.tier === filterVal));
    $('market-rec-count').textContent = `${list.length} 只`;
    const statuses = {
      already_held: '已持仓 · 停止首买提醒',
      traded_this_session: '当日已成交 · 停止首买提醒',
      withdrawn: '已撤销',
      research_only: '等待研究',
      review_conditions: '等待条件复核',
      review_entry: '等待入场复核',
    };
    tbody.innerHTML = list.length
      ? list.map(r => {
          const tierCls = r.watch_eligible && r.tier === 'formal'
            ? 'up' : (r.tier === 'research_only' ? 'warn' : '');
          const status = statuses[r.review_status] || '状态待核';
          const badge = `<span class="tag">${esc(status)}</span>`;
          const range = r.entry_low != null && r.entry_high != null
            ? `${fmt(r.entry_low)}–${fmt(r.entry_high)}` : '--';
          const modeLabels = {
            trend: '趋势轨',
            mean_reversion: '超跌轨',
            quality_mispriced: '优质错杀',
            event_catalyst: '事件驱动',
          };
          const modeBadge = r.entry_mode
            ? ` <span class="tag accent">${esc(modeLabels[r.entry_mode] || r.entry_mode)}</span>`
            : '';
          const text = [r.conditions, r.thesis, r.invalidation]
            .filter(Boolean).join(' · ');
          return `<tr class="clickable" data-symbol="${esc(r.symbol)}">
            <td><span class="tag ${tierCls}">${esc(r.tier_label)}</span>${modeBadge}</td>
            <td class="num muted">${esc(r.date)}</td>
            <td><b>${esc(r.name || r.symbol)}</b> <span class="muted num">${esc(r.symbol)}</span></td>
            <td class="num"><b>${fmt(r.live_price)}</b> <span class="${clsDir(r.pct_chg)}">${fmtSigned(r.pct_chg, '%')}</span></td>
            <td class="num">${range} / ${fmt(r.stop_loss)} / ${fmt(r.target)}</td>
            <td>${badge}</td>
            <td class="muted" title="${esc(text)}">${esc(text.slice(0, 100))}${text.length > 100 ? '…' : ''}</td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="7" class="empty-state">当前筛选条件下没有匹配记录</td></tr>';
  }

  function renderSectorRotationChart(rot) {
    const tc = themeColors();
    const isPartial = rot?.mode === 'partial_rotation';
    const isFull = rot?.mode === 'full_rotation';
    const list = !rot || rot.error || rot.mode === 'snapshot_only' ? []
      : isPartial ? (rot.observations || [])
      : isFull ? (rot.all_sectors || [])
      : (rot.all_industries || rot.industries || rot.sectors || []);
    const periodValue = (row, period) => {
      const value = row?.[`chg_${period}d`] ?? row?.[`pct_${period}d`] ?? row?.[`${period}日涨幅`];
      if (typeof value !== 'number' && typeof value !== 'string') return null;
      if (typeof value === 'string' && !value.trim()) return null;
      return num(value);
    };

    let rows = (Array.isArray(list) ? list : [])
      .map(it => ({
        name: it.industry || it.name || it['行业'] || '--',
        val: periodValue(it, state.rotPeriod),
        c5: periodValue(it, '5'),
        c10: periodValue(it, '10'),
        c20: periodValue(it, '20'),
        cnt: it.stock_count ?? null,
        mom: it.momentum || '',
      }))
      .filter(row => Number.isFinite(row.val))
      .sort((a, b) => a.val - b.val);

    if ((isPartial || isFull) && !rot.error) {
      const hint = $('rot-status-hint');
      const period = String(state.rotPeriod);
      const base = rot.basis_dates?.[period] || '待核';
      const expected = rot.total_sectors ?? '--';
      const disclosed = rot.period_coverage?.[period];
      const coverageMismatch = Number.isInteger(disclosed) && disclosed !== rows.length;
      if (coverageMismatch) rows = [];
      const qualification = coverageMismatch ? '覆盖计数矛盾，暂停展示'
        : isPartial ? '窗口缺口 · 仅供研究，不用于豁免'
        : rot.calendar_verified === true ? '交易日历已核验' : '交易日历未核验';
      const rotSrcLabel = rot.source_mode === 'sw2021_constituent_composite'
        ? 'SW2021 成分股等权合成' : '申万一级';
      if (hint) hint.textContent = `(${rotSrcLabel} · 截至 ${rot.data_as_of || '待核'}`
        + ` · ${period}日基准 ${base} · 有效 ${rows.length}/${expected} · ${qualification})`;
    }

    // 若行业总数超过 34，展示领跌 15 + 领涨 15，确保图表高度清晰易读
    if (rows.length > 34) {
      rows = [...rows.slice(0, 15), ...rows.slice(-15)];
    }

    const ch = getOrInitChart('sectorRot', $('chart-sector-rotation'));
    if (!ch) return;
    if (!rows.length) {
      ch.clear();
      ch.setOption({
        title: {
          text: `${state.rotPeriod}日行业数据不足或暂不可用`,
          left: 'center', top: 'middle',
          textStyle: { color: tc.muted, fontSize: 14, fontWeight: 'normal' },
        },
      }, true);
      return;
    }
    ch.setOption({
      title: { show: false },
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: (params) => {
          const p = params?.[0];
          const r = rows[p?.dataIndex];
          if (!r) return '';
          return `<b>${esc(r.name)}</b>${r.cnt ? `（${r.cnt}只成分股）` : ''}<br/>`
            + `5日: <b>${fmtSigned(r.c5, '%')}</b> · 10日: <b>${fmtSigned(r.c10, '%')}</b> · 20日: <b>${fmtSigned(r.c20, '%')}</b>`
            + (r.mom ? `<br/>动量状态: ${esc(r.mom)}` : '');
        },
      },
      grid: { left: 86, right: 36, top: 10, bottom: 24 },
      xAxis: { type: 'value', axisLabel: { color: tc.muted, formatter: '{value}%' }, splitLine: { lineStyle: { color: tc.border } } },
      yAxis: { type: 'category', data: rows.map(r => r.name), axisLabel: { color: tc.text, fontSize: 11 } },
      series: [{
        type: 'bar',
        data: rows.map(r => ({
          value: r.val,
          itemStyle: { color: r.val >= 0 ? tc.up : tc.down },
        })),
      }],
    });
  }

  function renderEventFlagBadges(flags) {
    if (!Array.isArray(flags) || !flags.length) return '';
    return ' ' + flags.map(f => {
      const cls = f.level === 'RED' ? 'up' : 'warn';
      return `<span class="tag ${cls}" title="${esc(f.label || '')}">${esc(f.label || f.kind || '风险')}</span>`;
    }).join(' ');
  }

  function renderMarketLeftPoolTable() {
    const d = state.data.market;
    const metaEl = $('market-left-pool-meta');
    const tbody = $('market-left-pool-table')?.querySelector('tbody');
    const cntEl = $('market-left-pool-count');
    if (!d || !tbody) return;
    const lp = d.left_pool || {};
    const filterVal = $('market-left-pool-filter')?.value || 'all';
    const rawItems = Array.isArray(lp.items) ? lp.items : [];
    const list = rawItems.filter(it => {
      if (filterVal === 'all') return true;
      return Array.isArray(it.tracks) && it.tracks.includes(filterVal);
    });
    if (metaEl) {
      metaEl.textContent = lp.trade_date
        ? `(截至 ${lp.trade_date} · 超跌 ${lp.short_rebound_count ?? 0} / 优质错杀 ${lp.quality_mispriced_count ?? 0} · ${lp.valuation_basis || 'pre_close 链式'})`
        : '(暂未生成 left_pool 文件，可运行 gl_left_pool.py)';
    }
    if (cntEl) cntEl.textContent = `${list.length} 只`;
    const flagsMap = d.event_flags || {};
    const trackLabel = { short_rebound: '短期超跌', quality_mispriced: '优质错杀' };
    tbody.innerHTML = list.length
      ? list.map(it => {
          const sym = String(it.code || it.ts_code || '').slice(0, 6);
          const tracks = (Array.isArray(it.tracks) ? it.tracks : []).map(t =>
            `<span class="tag ${t === 'short_rebound' ? 'down' : 'accent'}">${esc(trackLabel[t] || t)}</span>`
          ).join(' ');
          const m = it.metrics || {};
          const metricTxt = `RSI6 ${m.rsi6 != null ? fmt(m.rsi6, 1) : '--'} · BIAS20 ${m.bias20 != null ? fmtSigned(m.bias20, '%', 1) : '--'} · 地量比 ${m.vol_dry60 != null ? fmt(m.vol_dry60, 2) : '--'} · PE ${m.pe_ttm != null ? fmt(m.pe_ttm, 1) : '--'}`;
          const fHtml = renderEventFlagBadges(flagsMap[sym]) || '<span class="muted">无预警</span>';
          return `<tr class="clickable" data-symbol="${esc(sym)}">
            <td class="num"><b>${esc(sym)}</b></td>
            <td>${esc(it.name || '--')}</td>
            <td class="muted">${esc(it.industry || '--')}</td>
            <td>${tracks || '--'}</td>
            <td class="num muted">${esc(metricTxt)}</td>
            <td>${fHtml}</td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="6" class="empty-state">当前筛选条件下无左侧候选标的</td></tr>';
  }

  function renderMarketPoolTable() {
    const d = state.data.market;
    if (!d) return;
    const kw = $('market-pool-search').value.trim().toLowerCase();
    const batchMap = new Map();
    for (const s of (d.latest_batch?.summary || [])) {
      if (s.symbol) batchMap.set(s.symbol, s);
    }
    const flagsMap = d.event_flags || {};
    const items = (d.funnel?.items || []).filter(it => {
      if (!kw) return true;
      return `${it.code} ${it.name} ${it.industry}`.toLowerCase().includes(kw);
    });
    $('market-pool-count').textContent = `${items.length} 只`;
    $('market-pool-table').querySelector('tbody').innerHTML = items.length
      ? items.map(it => {
          const sym = String(it.code || '').slice(0, 6);
          const b = batchMap.get(sym);
          const researchOnly = b?.screening_scope === 'research_only';
          const verdict = researchOnly ? '仅研究' : (b?.verdict || '--');
          const vCls = researchOnly ? 'warn' : (verdict === 'PASS' ? 'up' : (verdict === 'REJECT' ? 'muted' : ''));
          const fHtml = renderEventFlagBadges(flagsMap[sym]);
          return `<tr class="clickable" data-symbol="${esc(sym)}">
            <td class="num"><b>${esc(sym)}</b></td>
            <td>${esc(it.name || '--')}${fHtml}</td>
            <td class="muted">${esc(it.industry || '--')}</td>
            <td><span class="tag ${vCls}">${esc(verdict)}</span></td>
            <td class="muted">${esc(b?.reason || b?.one_line || '--')}</td>
          </tr>`;
        }).join('')
      : '<tr><td colspan="5" class="empty-state">无匹配终池标的</td></tr>';
  }

  // ---------- ⑤ 交易与复盘台账（含日期筛选 + 区间汇总 + 自动诊断） ----------
  async function loadBlotter(forceRefresh = false) {
    const d = await apiGet('/blotter', { forceRefresh });
    state.data.blotter = d;
    renderBlotter(d);
  }

  function renderBlotter(d) {
    const adh = d.adherence_stats || {};
    $('blotter-adherence-summary').textContent = `总复盘 ${adh.total || 0} · 守纪 ${adh.followed_plan || 0} · 违纪 ${adh.broke_plan || 0} · 未知 ${adh.unknown || 0}`;
    renderBlotterFiltered();

    const revs = d.reviews || [];
    $('blotter-reviews-list').innerHTML = revs.length
      ? revs.map(r => {
          const a = r.process_evaluation?.plan_adherence || r.plan_adherence || 'unknown';
          const cls = a === 'followed_plan' ? 'down' : (a === 'broke_plan' ? 'up' : '');
          return `<div class="review-card" style="cursor:pointer" data-symbol="${esc(r.symbol || '')}">
            <div class="review-card-head">
              <span><b>${esc(r.symbol || '--')}</b> <span class="tag">${esc(r.domain || '')}</span> <span class="tag ${cls}">${esc(a)}</span></span>
              <span class="muted num">${esc(String(r.recorded_at || '').slice(0, 16).replace('T', ' '))}</span>
            </div>
            <div class="review-card-body">${esc(r.lesson_hypothesis || r.thesis_verification?.summary || JSON.stringify(r.process_evaluation || '').slice(0, 140))}</div>
          </div>`;
        }).join('')
      : '<div class="empty-state">暂无复盘记录</div>';
  }

  function renderBlotterFiltered() {
    const d = state.data.blotter;
    if (!d) return;
    const dom = $('blotter-domain-filter').value;
    const kw = $('blotter-search-input').value.trim().toLowerCase();
    const sDate = $('blotter-start-date').value;
    const eDate = $('blotter-end-date').value;

    const list = (d.trades || []).filter(t => {
      if (dom !== 'all' && t.domain !== dom) return false;
      const day = String(t.date || '').slice(0, 10);
      if (sDate && day && day < sDate) return false;
      if (eDate && day && day > eDate) return false;
      if (kw && !(`${t.symbol} ${t.name} ${t.reason}`).toLowerCase().includes(kw)) return false;
      return true;
    });

    // 区间汇总计算
    let buys = 0;
    let sells = 0;
    let turnover = 0;
    let wins = 0;
    let losses = 0;
    let winSum = 0;
    let lossSum = 0;
    let netPnl = 0;
    let best = null;
    let worst = null;

    for (const t of list) {
      if (t.action === 'buy') buys += 1;
      else if (t.action === 'sell') sells += 1;
      if (t.price != null && t.shares != null) turnover += t.price * t.shares;
      if (t.pnl != null) {
        netPnl += t.pnl;
        if (t.pnl > 0) { wins += 1; winSum += t.pnl; }
        else if (t.pnl < 0) { losses += 1; lossSum += Math.abs(t.pnl); }
        if (!best || t.pnl > best.pnl) best = t;
        if (!worst || t.pnl < worst.pnl) worst = t;
      }
    }
    const closedCount = wins + losses;
    const winRate = closedCount > 0 ? (wins / closedCount) * 100 : null;
    const avgWin = wins > 0 ? winSum / wins : null;
    const avgLoss = losses > 0 ? lossSum / losses : null;
    const payoffRatio = (avgWin != null && avgLoss != null && avgLoss > 0) ? avgWin / avgLoss : null;

    $('blotter-summary-kpis').innerHTML = [
      { l: '区间总成交笔数', v: `${list.length} 笔`, s: `买入 ${buys} · 卖出 ${sells}` },
      { l: '区间总成交额', v: fmtMoney(turnover), s: sDate || eDate ? `${sDate || '起'} ~ ${eDate || '今'}` : '全历史区间' },
      { l: '已实现净盈亏', v: fmtSigned(netPnl, ' 元'), c: clsDir(netPnl), s: `盈利 ${wins} 笔 / 亏损 ${losses} 笔` },
      { l: '区间平仓胜率', v: winRate != null ? `${fmt(winRate, 1)}%` : '--', s: closedCount > 0 ? `基于 ${closedCount} 笔含盈亏平仓` : '区间无平仓盈亏' },
      { l: '平均盈亏比', v: payoffRatio != null ? `${fmt(payoffRatio, 2)} : 1` : '--', s: avgWin != null ? `均盈 ${fmt(avgWin, 0)} / 均亏 ${fmt(avgLoss, 0)}` : '--' },
    ].map(k => `<div class="kpi-card">
      <div class="kpi-label">${k.l}</div>
      <div class="kpi-val num ${k.c || ''}">${k.v}</div>
      <div class="kpi-sub">${k.s}</div>
    </div>`).join('');

    // 生成直白结论性诊断
    const rangeTxt = (sDate || eDate) ? `在 <b>${sDate || '最早'}</b> 至 <b>${eDate || '今日'}</b> 区间内` : '在<b>全历史</b>区间内';
    const parts = [`${rangeTxt}共发生 <b>${list.length}</b> 笔记录（买 ${buys} / 卖 ${sells}），累计成交额 <b>${fmtMoney(turnover)}</b>。`];
    if (closedCount > 0) {
      parts.push(`已结算盈亏 <b class="${clsDir(netPnl)}">${fmtSigned(netPnl, ' 元')}</b>，胜率 <b>${fmt(winRate, 1)}%</b>${payoffRatio != null ? `，盈亏比 <b>${fmt(payoffRatio, 2)}:1</b>` : ''}。`);
      if (best && best.pnl > 0) parts.push(`最大盈利来自 <b>${esc(best.name || best.symbol)}</b>（<span class="up">+${fmt(best.pnl)} 元</span>）`);
      if (worst && worst.pnl < 0) parts.push(`最大回撤来自 <b>${esc(worst.name || worst.symbol)}</b>（<span class="down">${fmt(worst.pnl)} 元</span>）。`);
      if (winRate < 45 && (payoffRatio == null || payoffRatio < 1.5)) {
        parts.push('<b>诊断建议：</b>该区间胜率与盈亏比偏弱，重点复查是否存在追高入场或止损执行滞后。');
      } else if (netPnl > 0) {
        parts.push('<b>诊断建议：</b>区间整体保持正期望，继续坚持“止损纪律 + 温和趋势上移吊灯线”。');
      }
    } else {
      parts.push('该区间内尚无带已实现盈亏的平仓单，以建仓/调参记录为主。');
    }
    $('blotter-diagnosis-text').innerHTML = parts.join(' ');

    $('blotter-count-hint').textContent = `${list.length} 笔`;
    $('blotter-trades-table').querySelector('tbody').innerHTML = list.length
      ? list.map(t => `<tr class="clickable" data-symbol="${esc(t.symbol)}">
          <td class="num muted">${esc(String(t.date || '').slice(0, 16))}</td>
          <td><span class="tag">${esc(t.group || t.domain)}</span></td>
          <td><b>${esc(t.name || t.symbol)}</b> <span class="muted num">${esc(t.symbol)}</span></td>
          <td><span class="tag ${t.action === 'buy' ? 'up' : 'down'}">${esc(t.action)}</span></td>
          <td class="num">${fmt(t.price, 3)}</td>
          <td class="num">${t.shares ?? '--'}</td>
          <td class="num ${clsDir(t.pnl)}">${t.pnl != null ? fmtSigned(t.pnl) : '--'}</td>
          <td class="muted">${esc(String(t.reason || '').slice(0, 42))}</td>
        </tr>`).join('')
      : '<tr><td colspan="8" class="empty-state">该日期范围内无成交记录</td></tr>';
  }

  // ---------- ⑤.5 三年实证与策略红线 ----------
  async function loadResearch(forceRefresh = false) {
    const d = await apiGet('/research', { forceRefresh });
    state.data.research = d;
    renderResearch(d);
  }

  function renderResearch(d) {
    if (!d) return;
    const arch = d.archive || {};
    const sq = arch.sqlite || {};
    const kGrid = $('research-kpi-grid');
    if (kGrid) {
      kGrid.innerHTML = [
        { l: 'SQLite 历史底座', v: sq.exists && sq.size_mb != null ? `${sq.size_mb} MB` : '未检测', s: `daily/basic/flow ${arch.daily_days ?? 718}/${arch.daily_basic_days ?? 718}/${arch.moneyflow_days ?? 718} 日` },
        { l: '正式评估窗口', v: `${arch.eval_days ?? 660} 日`, s: esc(arch.eval_period || '2024-04-01 ~ 2026-12-18') },
        { l: '同期沪深300基准', v: arch.hs300_eval_return_pct != null ? fmtSigned(arch.hs300_eval_return_pct, '%') : '--', c: clsDir(arch.hs300_eval_return_pct), s: `hs300_daily ${arch.hs300_rows ?? 778} 行` },
        { l: '消融实验规模', v: esc(arch.simulation_groups || '150+'), s: `全市场本地耗时 ${arch.runtime_sec ?? '--'}s` },
      ].map(k => `<div class="kpi-card">
        <div class="kpi-label">${esc(k.l)}</div>
        <div class="kpi-val num ${k.c || ''}">${esc(k.v)}</div>
        <div class="kpi-sub">${esc(k.s)}</div>
      </div>`).join('');
    }

    const cGrid = $('research-constitution-grid');
    if (cGrid) {
      const rules = Array.isArray(d.constitution) ? d.constitution : [];
      cGrid.innerHTML = rules.map(r => {
        const isFrozen = String(r.status || '').includes('冻结');
        return `<div class="const-card ${isFrozen ? 'frozen' : ''}">
          <div class="const-head">
            <span class="const-id">${esc(r.id)}</span>
            <span class="tag ${isFrozen ? 'warn' : 'down'}">${esc(r.status)}</span>
          </div>
          <div class="const-title">${esc(r.title)}</div>
          <div class="const-metric num">${esc(r.metric)}</div>
          <div class="const-detail">${esc(r.detail)}</div>
        </div>`;
      }).join('');
    }

    const tc = themeColors();
    const ab = d.ablation || {};

    // C2: 三年牛熊周期双轨收益对比
    const c2Ch = getOrInitChart('ablationC2', $('chart-ablation-c2'));
    const c2Wins = ab.c2_cycles?.windows || [];
    if (c2Ch && c2Wins.length) {
      c2Ch.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
        legend: { textStyle: { color: tc.muted, fontSize: 11 }, top: 0 },
        grid: { left: 48, right: 18, top: 32, bottom: 28 },
        xAxis: { type: 'category', data: c2Wins.map(w => w.label), axisLabel: { color: tc.text, fontSize: 11 } },
        yAxis: { type: 'value', axisLabel: { color: tc.muted, formatter: '{value}%' }, splitLine: { lineStyle: { color: tc.border } } },
        series: [
          { name: 'HS300基准', type: 'bar', data: c2Wins.map(w => w.hs300), itemStyle: { color: tc.muted } },
          { name: '趋势突破(trend)', type: 'bar', data: c2Wins.map(w => w.trend), itemStyle: { color: tc.down } },
          { name: '短期超跌(oversold)', type: 'bar', data: c2Wins.map(w => w.oversold), itemStyle: { color: tc.up } },
          { name: '优质错杀(quality)', type: 'bar', data: c2Wins.map(w => w.quality_mispriced), itemStyle: { color: tc.accent } },
        ],
      });
    }

    // C5: RSI6 防追高红线 3 折样本外悬崖
    const c5Ch = getOrInitChart('ablationC5', $('chart-ablation-c5'));
    const c5Rows = ab.c5_rsi_oos || [];
    if (c5Ch && c5Rows.length) {
      c5Ch.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis' },
        legend: { textStyle: { color: tc.muted, fontSize: 11 }, top: 0 },
        grid: { left: 48, right: 18, top: 32, bottom: 28 },
        xAxis: { type: 'category', data: c5Rows.map(r => r.label), axisLabel: { color: tc.text, fontSize: 11 } },
        yAxis: { type: 'value', axisLabel: { color: tc.muted, formatter: '{value}%' }, splitLine: { lineStyle: { color: tc.border } } },
        series: [
          { name: '全周期660d', type: 'line', smooth: true, symbolSize: 7, data: c5Rows.map(r => r.full), lineStyle: { color: tc.up, width: 2.5 }, itemStyle: { color: tc.up } },
          { name: '2024', type: 'line', smooth: true, data: c5Rows.map(r => r.y2024), lineStyle: { color: tc.accent, width: 1.8 }, itemStyle: { color: tc.accent } },
          { name: '2025', type: 'line', smooth: true, data: c5Rows.map(r => r.y2025), lineStyle: { color: tc.warn, width: 1.8 }, itemStyle: { color: tc.warn } },
          { name: '2026', type: 'line', smooth: true, data: c5Rows.map(r => r.y2026), lineStyle: { color: tc.down, width: 1.8 }, itemStyle: { color: tc.down } },
        ],
      });
    }

    // C1: 空头期拦截方式消融 + 蒙特卡洛基线
    const c1Ch = getOrInitChart('ablationC1', $('chart-ablation-c1'));
    const c1Rows = (ab.c1_bear_gate?.rows || []).slice().reverse();
    const mcMean = ab.c1_bear_gate?.mc_random_mean_pct ?? -46.07;
    if (c1Ch && c1Rows.length) {
      c1Ch.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
        grid: { left: 94, right: 28, top: 20, bottom: 26 },
        xAxis: { type: 'value', axisLabel: { color: tc.muted, formatter: '{value}%' }, splitLine: { lineStyle: { color: tc.border } } },
        yAxis: { type: 'category', data: c1Rows.map(r => r.label), axisLabel: { color: tc.text, fontSize: 11 } },
        series: [{
          name: '三年总收益',
          type: 'bar',
          data: c1Rows.map(r => ({
            value: r.return_pct,
            itemStyle: { color: r.key === 'stop_new' ? tc.up : (r.key === 'proof_all_3' || r.key === 'proof_moneyflow' ? tc.accent : tc.down) },
          })),
          markLine: {
            symbol: 'none',
            label: { color: tc.warn, formatter: `随机均值 ${mcMean}%`, fontSize: 10 },
            lineStyle: { color: tc.warn, type: 'dashed', width: 1.5 },
            data: [{ xAxis: mcMean }],
          },
        }],
      });
    }

    // C4: 五档本金最低佣金摩擦与跳单
    const c4Ch = getOrInitChart('ablationC4', $('chart-ablation-c4'));
    const c4Rows = ab.c4_capital_tiers || [];
    if (c4Ch && c4Rows.length) {
      c4Ch.setOption({
        backgroundColor: 'transparent',
        tooltip: { trigger: 'axis' },
        legend: { textStyle: { color: tc.muted, fontSize: 11 }, top: 0 },
        grid: { left: 48, right: 48, top: 34, bottom: 28 },
        xAxis: { type: 'category', data: c4Rows.map(r => r.label), axisLabel: { color: tc.text, fontSize: 11 } },
        yAxis: [
          { type: 'value', name: '费率拖累%', axisLabel: { color: tc.muted, formatter: '{value}%' }, splitLine: { lineStyle: { color: tc.border } } },
          { type: 'value', name: '跳单次', axisLabel: { color: tc.muted }, splitLine: { show: false } },
        ],
        series: [
          { name: '三年手续费拖累%', type: 'bar', data: c4Rows.map(r => r.fee_pct), itemStyle: { color: tc.warn } },
          { name: '资金不足跳单(次)', type: 'line', yAxisIndex: 1, symbolSize: 7, data: c4Rows.map(r => r.skipped_cash), lineStyle: { color: tc.accent, width: 2.2 }, itemStyle: { color: tc.accent } },
        ],
      });
    }

    const c3Body = $('research-c3-table')?.querySelector('tbody');
    if (c3Body) {
      const c3Rows = ab.c3_exits || [];
      c3Body.innerHTML = c3Rows.map(r => `<tr>
        <td><b>${esc(r.label)}</b></td>
        <td class="num ${clsDir(r.return_pct)}">${fmtSigned(r.return_pct, '%')}</td>
        <td class="num down">${fmt(r.max_dd_pct, 2)}%</td>
        <td class="num">${r.trades}</td>
        <td class="num">${fmt(r.win_rate_pct, 2)}%</td>
        <td class="num">${fmt(r.profit_factor, 2)}</td>
        <td class="num">${fmt(r.avg_hold_d, 2)}</td>
        <td class="num warn">${fmt(r.fee_pct, 2)}%</td>
      </tr>`).join('');
    }
    const limEl = $('research-limits');
    if (limEl) {
      const lims = Array.isArray(d.limitations) ? d.limitations : [];
      limEl.innerHTML = `<b>方法边界声明：</b>` + lims.map(x => esc(x)).join(' · ');
    }
  }

  // ---------- ⑥ 系统健康与监控 ----------
  async function loadHealth(forceRefresh = false) {
    const d = await apiGet('/health', { forceRefresh });
    state.data.health = d;
    renderHealth(d);
  }

  function renderHealth(d) {
    const sc = d.self_check || {};
    const rec = d.daily_reconcile || {};
    const aq = d.audit_queue || {};
    $('health-kpi-grid').innerHTML = [
      { l: 'self_check', v: sc.verdict || '--', c: sc.verdict === 'MATCH' ? 'down' : 'warn', s: `v${sc.declared_version || '--'} · ${sc.manifest_registered ?? '--'}/${sc.code_branches ?? '--'}` },
      { l: '对账三闸', v: rec.status || '--', c: rec.status === 'PASS' ? 'down' : 'warn', s: 'daily_reconcile' },
      { l: '审计待办状态', v: esc(aq.status || '--'), s: `近7日未关联 ${aq.status === 'ok' && Array.isArray(aq.unlinked_executions) ? aq.unlinked_executions.length : '待核'}` },
      { l: '告警冷却条数', v: d.cooldowns?.count ?? '--', s: `取证工作总数 ${d.followup_queue?.total ?? '待核'} 项` },
    ].map(k => `<div class="kpi-card">
      <div class="kpi-label">${k.l}</div>
      <div class="kpi-val num ${k.c || ''}">${k.v}</div>
      <div class="kpi-sub">${k.s}</div>
    </div>`).join('');

    $('health-reconcile-box').textContent = JSON.stringify({ daily_reconcile: rec, audit_queue: aq }, null, 2);

    const queue = d.followup_queue;
    const fbs = queue?.by_status || {};
    const classification = queue?.status === 'ok' ? queue.classification : null;
    const bucket = classification?.needs_review_by_bucket;
    const safeCount = n => Number.isSafeInteger(n) && n >= 0 ? String(n) : '待核';
    const reviewRow = (label, value) =>
      `<div class="kv-row"><span>${esc(label)}</span><b class="num">${esc(String(value))}</b></div>`;
    const reviewInfo = classification && bucket ? [
      reviewRow('今日持仓待核', safeCount(bucket.current_daily)),
      reviewRow('历史持仓待核（非当前执行任务）', safeCount(bucket.historical_daily)),
      reviewRow('其中已有人工评判', safeCount(classification.historical_assessed)),
      reviewRow('其中原收盘取证未确认', safeCount(classification.historical_close_unverified)),
      reviewRow('其他类型待核', safeCount(bucket.other_work)),
      reviewRow('日期无法确认', safeCount(bucket.date_unverified)),
      reviewRow('最早历史待核日期', classification.historical_oldest_date ?? '无'),
    ] : [reviewRow('复核分类', '不可用，不能推定为零')];
    const rows = [
      ...reviewInfo,
      ...Object.entries(fbs).map(([k, v]) => reviewRow(`原始工作状态 · ${k}`, safeCount(v))),
      `<div class="kv-row"><span>告警冷却键总数</span><b class="num">${d.cooldowns?.count ?? 0}</b></div>`,
      `<div class="kv-row"><span>main.py SHA-256</span><span class="num muted">${esc(String(sc.main_py_sha256 || '--').slice(0, 16))}…</span></div>`,
    ];
    $('health-queues-box').innerHTML = rows.join('');
  }

  // ---------- 右侧个股深度抽屉（200ms 秒开 + 异步补资金流与基本面） ----------
  let drawerGeneration = 0;
  let drawerReturnFocus = null;

  function drawerQuoteSummary(d) {
    const q = d?.quote || {};
    const value = q.price ?? q['最新价'];
    const px = !q.error && (typeof value === 'number' || typeof value === 'string')
      ? num(value) : null;
    const available = px !== null && px > 0;
    const change = available ? num(q.pct_chg ?? q['涨跌幅']) : null;
    const close = num(d?.kline?.indicators?.['收盘']);
    const stamp = q.timestamp || q['时间戳'] || '';
    const text = available
      ? `报价 ${fmt(px)} (${fmtSigned(change, '%')})${stamp ? ' · ' + stamp : ' · 时点待核'}`
      : (close > 0 ? `实时行情待核 · 日线收盘参考 ${fmt(close)}` : '行情暂不可用');
    return { price: available ? px : null, change, text };
  }

  async function openStockDrawer(symbol, forceRefresh = false) {
    if (!/^[0-9]{6}$/.test(symbol)) return;
    const generation = ++drawerGeneration;
    const drawer = $('stock-drawer');
    if (!drawer.classList.contains('open')) {
      const focused = document.activeElement;
      drawerReturnFocus = focused instanceof HTMLElement
        && focused !== document.body && !drawer.contains(focused)
        ? focused : null;
    }
    state.drawerSymbol = symbol;
    const isCurrent = () => state.drawerSymbol === symbol && generation === drawerGeneration;
    $('drawer-metrics').textContent = '';
    $('drawer-plan').textContent = '正在核对退出计划…';
    $('drawer-lifecycle').textContent = '正在读取持仓记录…';
    if (state.klineChart) {
      try { state.klineChart.remove(); } catch { /* chart already disposed */ }
      state.klineChart = null;
    }
    $('drawer-kline').textContent = '';
    const oldFlow = state.charts.drawerFlow;
    if (oldFlow && !oldFlow.isDisposed()) oldFlow.clear();
    const oldRsi = state.charts.drawerRsi;
    if (oldRsi && !oldRsi.isDisposed()) oldRsi.clear();
    if ($('drawer-crowding-box')) $('drawer-crowding-box').innerHTML = '<span class="muted">等待行情与指标核验…</span>';
    $('drawer-symbol').textContent = symbol;
    $('drawer-name').textContent = '秒速加载中…';
    $('drawer-sub').textContent = '正在直连日K与持仓计划…';
    drawer.removeAttribute('inert');
    drawer.style.pointerEvents = '';
    $('drawer-backdrop').classList.add('open');
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');

    try {
      // 第一段：200ms 秒出 120日K线 + 全部技术指标 + 持仓/退出计划/生命周期
      const d = await apiGet(`/stock/${symbol}`, { forceRefresh });
      if (!isCurrent()) return;
      renderStockDrawer(d);

      // 第二段：异步无阻塞补齐资金流 + Tushare 基本面
      apiGet(`/stock/${symbol}/extra`, { forceRefresh }).then(extra => {
        if (!isCurrent()) return;
        const info = extra.info || {};
        const pe = info['PE(TTM)'] ?? info['PE_TTM'] ?? info.pe_ttm ?? info['市盈率(动态)'];
        const pb = info['PB'] ?? info.pb ?? info['市净率'];
        const mv = info['总市值'] ?? info['总市值(亿)'];
        const parts = [drawerQuoteSummary(d).text];
        if (info['行业'] || info.industry) parts.push(info['行业'] || info.industry);
        if (pe != null) parts.push(`PE(TTM) ${fmt(pe, 1)}`);
        if (pb != null) parts.push(`PB ${fmt(pb, 2)}`);
        if (mv != null && typeof mv === 'string') parts.push(`总市值 ${mv}`);
        parts.push(`均线 ${d.kline?.summary?.['均线排列'] || '--'}`);
        $('drawer-sub').textContent = parts.join(' · ');
        renderDrawerFlow(extra);
      }).catch(() => {
        if (!isCurrent()) return;
        $('drawer-sub').textContent = drawerQuoteSummary(d).text + ' · 补充资料暂不可用';
      });
    } catch {
      if (!isCurrent()) return;
      $('drawer-name').textContent = symbol;
      $('drawer-sub').textContent = '加载失败，请稍后刷新';
      $('drawer-plan').textContent = '退出计划待核';
      $('drawer-lifecycle').textContent = '持仓记录待核';
    }
  }

  function closeStockDrawer() {
    const drawer = $('stock-drawer');
    const wasOpen = drawer.classList.contains('open');
    const focusInside = drawer.contains(document.activeElement);
    drawerGeneration++;
    state.drawerSymbol = null;

    // Logical closure must release hit testing immediately, even while
    // the transform transition is still moving the panel off screen.
    drawer.style.pointerEvents = 'none';
    if (wasOpen && focusInside) {
      const target = drawerReturnFocus?.isConnected
        ? drawerReturnFocus : $('btn-refresh');
      target?.focus({ preventScroll: true });
      if (drawer.contains(document.activeElement)) {
        document.activeElement?.blur?.();
      }
    }
    drawerReturnFocus = null;
    drawer.setAttribute('inert', '');
    $('drawer-backdrop').classList.remove('open');
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
  }

  function renderStockDrawer(d) {
    const kl = d.kline || {};
    const ind = kl.indicators || {};
    const q = d.quote || {};
    state.drawerData = d;
    const name = d.real_position?.name || d.paper_position?.name || q.name || d.symbol;
    $('drawer-name').textContent = name;
    const quoteView = drawerQuoteSummary(d);
    $('drawer-sub').textContent = `${quoteView.text} · 均线 ${kl.summary?.['均线排列'] || '--'} · 基本面与资金流后台补齐中…`;

    const rsiVal = ind.RSI6 ?? ind.RSI;
    $('drawer-metrics').innerHTML = [
      { l: '行情报价', v: fmt(quoteView.price), c: clsDir(quoteView.change) },
      { l: 'RSI6', v: fmt(rsiVal, 1), c: rsiVal == null ? '' : (rsiVal > 60 ? 'up' : (rsiVal < 30 ? 'down' : '')) },
      { l: 'ATR14', v: fmt(ind.ATR, 2) },
      { l: 'BIAS20', v: fmtSigned(ind.BIAS20, '%') },
      { l: '实盘持仓', v: d.real_ledger_status === 'unavailable' ? '账本待核' : (d.real_position ? `${esc(d.real_position.shares)}股 (${fmtSigned(d.real_position.unrealized_pnl_pct, '%')})` : '无'), c: clsDir(d.real_position?.unrealized_pnl_pct) },
      { l: '模拟持仓', v: d.paper_ledger_status === 'unavailable' ? '账本待核' : (d.paper_position ? `${esc(d.paper_position.shares)}股 (${esc(d.paper_position.group)})` : '无') },
    ].map(m => `<div class="dm-box"><div class="dm-lbl">${m.l}</div><div class="dm-val num ${m.c || ''}">${m.v}</div></div>`).join('');

    renderDrawerKline(d);
    renderDrawerRsi(d);

    const crowdEl = $('drawer-crowding-box');
    if (crowdEl) {
      const cr = d.target_crowding_review || {};
      const stClsMap = {
        crowded_trim_half: 'up',
        near_target_mixed: 'warn',
        calm_trail_hold: 'down',
        near_target_unverified: 'warn',
        not_near_target: 'accent',
        no_target: '',
      };
      const flagsHtml = Array.isArray(d.event_flags) && d.event_flags.length
        ? renderEventFlagBadges(d.event_flags)
        : '<span class="muted">近 30 日无解禁 / 负向业绩预告预警</span>';
      const metaParts = [];
      if (cr.rsi6 != null) metaParts.push(`RSI6 ${fmt(cr.rsi6, 1)}`);
      if (cr.amp_pct != null) metaParts.push(`振幅 ${fmt(cr.amp_pct, 2)}%`);
      if (cr.vol_ratio != null) metaParts.push(`量比 ${fmt(cr.vol_ratio, 2)}`);
      crowdEl.innerHTML = `<div class="crowding-head">
        <span class="tag ${stClsMap[cr.status] || ''}">${esc(cr.label || cr.status || '待核')}</span>
        ${metaParts.length ? `<span class="num muted">${esc(metaParts.join(' · '))}</span>` : ''}
      </div>
      <div class="muted">${esc(cr.recommendation || '--')}</div>
      <div class="crowding-head" style="margin-top:2px;"><span class="muted">排雷标红：</span>${flagsHtml}</div>`;
    }

    const entryInput = $('drawer-size-entry');
    const stopInput = $('drawer-size-stop');
    const sizeRes = $('drawer-size-result');
    if (entryInput && quoteView.price != null && Number.isFinite(quoteView.price)) {
      entryInput.value = fmt(quoteView.price, 2);
    }
    if (stopInput) {
      const effStop = num(d.exit_plan?.hard_stop ?? d.real_position?.effective_stop ?? d.paper_position?.effective_stop);
      stopInput.value = effStop != null && effStop > 0 ? fmt(effStop, 2) : '';
    }
    if (sizeRes) {
      sizeRes.textContent = '输入价格后点「试算」，只读调用后端 position_size 唯一算仓核心';
    }

    const plan = d.exit_plan;
    $('drawer-plan').innerHTML = plan
      ? `<div><b>版本 v${plan.version}</b>（确认口径：${esc(plan.confirmation)} · 生效：${esc(String(plan.effective_at || '').slice(0, 16))}）</div>
         <div style="margin-top:6px;"><b>硬止损：</b><span class="num down">${fmt(plan.hard_stop)}</span> · <b>目标：</b><span class="num warn">${fmt(plan.target)}</span> (${esc(plan.target_action || '--')}) · <b>催化复核：</b>${esc(plan.catalyst_review_date || '--')}</div>
         <div style="margin-top:6px;"><b>买入逻辑：</b>${esc(plan.thesis || '--')}</div>
         <div style="margin-top:4px;"><b>失效条件：</b>${esc(plan.invalidation || '--')}</div>`
      : (d.real_ledger_status === 'unavailable' || d.plan_source_status === 'invalid'
        ? '<div class="muted">退出计划数据待核</div>'
        : '<div class="muted">当前未匹配已确认的实盘退出计划</div>');

    const lc = d.lifecycle || [];
    $('drawer-lifecycle').innerHTML = lc.length
      ? lc.map(e => `<div class="tl-item">
          <div class="tl-top"><span>${esc(e.event_type)}</span><span class="muted num">${esc(String(e.recorded_at || '').slice(0, 16).replace('T', ' '))}</span></div>
          <div class="tl-sub">${esc(e.rationale || e.request_id || '')}</div>
        </div>`).join('')
      : (d.real_ledger_status === 'unavailable'
        ? '<div class="muted">持仓记录待核</div>'
        : '<div class="muted">暂无该股生命周期记录</div>');
  }

  function renderDrawerKline(d) {
    const el = $('drawer-kline');
    el.innerHTML = '';
    if (state.klineChart) {
      try { state.klineChart.remove(); } catch { /* ignore */ }
      state.klineChart = null;
    }
    const bars = d.kline?.bars || [];
    if (!bars.length || typeof LightweightCharts === 'undefined') {
      el.innerHTML = '<div class="empty-state">暂无日K数据（可能离线或接口暂不可用）</div>';
      return;
    }
    const tc = themeColors();
    const chart = LightweightCharts.createChart(el, {
      width: el.clientWidth || 640,
      height: el.clientHeight || 265,
      layout: { background: { color: tc.bg }, textColor: tc.muted },
      grid: { vertLines: { color: tc.border }, horzLines: { color: tc.border } },
      timeScale: { borderColor: tc.border },
      rightPriceScale: { borderColor: tc.border },
    });
    state.klineChart = chart;

    const candle = chart.addCandlestickSeries({
      upColor: tc.up, downColor: tc.down,
      borderUpColor: tc.up, borderDownColor: tc.down,
      wickUpColor: tc.up, wickDownColor: tc.down,
    });
    candle.setData(bars.map(b => ({
      time: b.time, open: b.open ?? b.close, high: b.high ?? b.close, low: b.low ?? b.close, close: b.close,
    })));

    const ma20Data = bars.filter(b => b.ma20 != null).map(b => ({ time: b.time, value: b.ma20 }));
    if (ma20Data.length) {
      const ma20 = chart.addLineSeries({ color: tc.accent, lineWidth: 1.5, priceLineVisible: false });
      ma20.setData(ma20Data);
    }
    if (state.drawerShowMa) {
      const maConfigs = [
        { k: 'ma5', color: '#F59E0B' },
        { k: 'ma10', color: '#A855F7' },
        { k: 'ma60', color: '#94A3B8' },
      ];
      for (const mc of maConfigs) {
        const seriesData = bars.filter(b => b[mc.k] != null).map(b => ({ time: b.time, value: b[mc.k] }));
        if (seriesData.length) {
          chart.addLineSeries({ color: mc.color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false }).setData(seriesData);
        }
      }
    }
    if (state.drawerShowBoll) {
      const bollConfigs = [
        { k: 'boll_up', color: '#F43F5E' },
        { k: 'boll_dn', color: '#10B981' },
      ];
      for (const bc of bollConfigs) {
        const seriesData = bars.filter(b => b[bc.k] != null).map(b => ({ time: b.time, value: b[bc.k] }));
        if (seriesData.length) {
          chart.addLineSeries({ color: bc.color, lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false }).setData(seriesData);
        }
      }
    }

    const pos = d.real_position || d.paper_position;
    const cost = num(pos?.cost);
    const stop = num(d.exit_plan?.hard_stop ?? pos?.stop_loss);
    const struct = num(d.exit_plan?.structure_price);
    const target = num(d.exit_plan?.target ?? pos?.target);
    if (cost) candle.createPriceLine({ price: cost, color: tc.accent, lineWidth: 1, lineStyle: 2, title: `成本 ${fmt(cost)}` });
    if (stop) candle.createPriceLine({ price: stop, color: tc.down, lineWidth: 2, lineStyle: 0, title: `止损 ${fmt(stop)}` });
    if (struct) candle.createPriceLine({ price: struct, color: tc.muted || '#9aa8b8', lineWidth: 1, lineStyle: 2, title: `结构位 ${fmt(struct)}` });
    if (target) candle.createPriceLine({ price: target, color: tc.warn, lineWidth: 2, lineStyle: 2, title: `目标 ${fmt(target)}` });

    const validDates = new Set(bars.map(b => b.time));
    const markers = (d.trade_markers || [])
      .filter(m => validDates.has(m.time))
      .sort((a, b) => a.time.localeCompare(b.time))
      .map(m => ({
        time: m.time,
        position: m.action === 'buy' ? 'belowBar' : 'aboveBar',
        color: m.action === 'buy' ? tc.up : tc.down,
        shape: m.action === 'buy' ? 'arrowUp' : 'arrowDown',
        text: `${m.action === 'buy' ? 'B' : 'S'}${m.domain === 'paper' ? '(拟)' : ''} ${fmt(m.price, 2)}`,
      }));
    if (markers.length) candle.setMarkers(markers);

    chart.timeScale().fitContent();
  }

  function renderDrawerRsi(d) {
    const el = $('drawer-rsi');
    if (!el) return;
    const ch = getOrInitChart('drawerRsi', el);
    if (!ch) return;
    const bars = (d?.kline?.bars || []).filter(b => b && b.rsi6 != null);
    if (!bars.length) {
      ch.clear();
      return;
    }
    const tc = themeColors();
    ch.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis', formatter: (params) => {
        const p = params?.[0];
        return p ? `${esc(p.axisValue)}<br/>Wilder RSI6: <b>${fmt(p.value, 1)}</b>` : '';
      } },
      grid: { left: 36, right: 34, top: 10, bottom: 20 },
      xAxis: { type: 'category', data: bars.map(b => b.time.slice(5)), axisLabel: { color: tc.muted, fontSize: 10 } },
      yAxis: { type: 'value', min: 0, max: 100, splitNumber: 2, axisLabel: { color: tc.muted, fontSize: 10 }, splitLine: { lineStyle: { color: tc.border } } },
      series: [{
        name: 'RSI6',
        type: 'line',
        showSymbol: false,
        smooth: true,
        data: bars.map(b => b.rsi6),
        lineStyle: { color: tc.accent, width: 1.7 },
        markLine: {
          symbol: 'none',
          silent: true,
          data: [
            { yAxis: 60, lineStyle: { color: tc.up, type: 'dashed', width: 1.2 }, label: { formatter: '60', color: tc.up, fontSize: 10 } },
            { yAxis: 30, lineStyle: { color: tc.down, type: 'dashed', width: 1.2 }, label: { formatter: '30', color: tc.down, fontSize: 10 } },
          ],
        },
      }],
    });
  }

  async function runDrawerSizing() {
    const sym = state.drawerSymbol;
    const out = $('drawer-size-result');
    if (!sym || !out) return;
    const qs = new URLSearchParams();
    const entryVal = $('drawer-size-entry')?.value?.trim();
    const highVal = $('drawer-size-high')?.value?.trim();
    const stopVal = $('drawer-size-stop')?.value?.trim();
    if (entryVal) qs.set('entry', entryVal);
    if (highVal) qs.set('entry_high', highVal);
    if (stopVal) qs.set('stop_loss', stopVal);
    qs.set('tiers', '20000,100000,500000');
    out.textContent = '计算多档本金整手与含费风险中…';
    try {
      const resp = await apiGet(`/stock/${sym}/sizing?${qs.toString()}`, { forceRefresh: true });
      const sz = resp?.sizing;
      if (!sz || sz.error) {
        out.textContent = `算仓暂不可用：${sz?.error || resp?.reason || '未知原因'}`;
        return;
      }
      const tiers = Array.isArray(sz.capital_tiers) ? sz.capital_tiers : [];
      if (!tiers.length) {
        out.textContent = `参考价上限 ${sz.shares_final ?? '--'} 股 · 止损 ${fmt(sz.stop_loss)} · 风险 ${fmtMoney(sz.risk_yuan)}`;
        return;
      }
      out.innerHTML = `<table class="data-table" style="font-size:11px;">
        <thead><tr><th>本金档</th><th>整手上限</th><th>上沿保守</th><th>含费风险</th><th>状态/原因</th></tr></thead>
        <tbody>${tiers.map(t => `<tr>
          <td class="num">${fmt((t.capital || 0) / 10000, 0)}万</td>
          <td class="num"><b>${t.shares_final ?? '--'}股</b></td>
          <td class="num">${t.conservative_zone_shares != null ? `${t.conservative_zone_shares}股` : '--'}</td>
          <td class="num">${t.risk_yuan != null ? fmtMoney(t.risk_yuan) : '--'}</td>
          <td class="muted">${esc(t.action || t.skip_reason || t.reason || (t.shares_final > 0 ? 'OK' : '不足一手'))}</td>
        </tr>`).join('')}</tbody>
      </table>`;
    } catch {
      out.textContent = '多档本金试算请求失败，请稍后重试';
    }
  }

  function renderDrawerFlow(d) {
    const tc = themeColors();
    const cf = d.capital_flow || {};
    const rows = cf.recent_flow || cf.recent_5days || cf.daily || cf.rows || [];
    const ch = getOrInitChart('drawerFlow', $('drawer-flow'));
    if (!ch) return;
    if (!Array.isArray(rows) || !rows.length) {
      ch.clear();
      return;
    }
    const flowNumber = value => {
      if (typeof value !== 'number' && typeof value !== 'string') return null;
      if (typeof value === 'string' && !value.trim()) return null;
      return num(value);
    };
    const ordered = rows.filter(r => r && typeof r === 'object').slice().sort((a, b) =>
      String(a.trade_date || a['日期'] || '').localeCompare(String(b.trade_date || b['日期'] || '')));
    if (!ordered.length) {
      ch.clear();
      return;
    }
    ch.setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis' },
      legend: { data: ['大单+特大单', '主动买卖'], top: 0, textStyle: { color: tc.muted, fontSize: 11 } },
      grid: { left: 56, right: 18, top: 26, bottom: 22 },
      xAxis: { type: 'category', data: ordered.map(r => r.trade_date || r['日期'] || ''), axisLabel: { color: tc.muted, fontSize: 11 } },
      yAxis: { type: 'value', axisLabel: { color: tc.muted, fontSize: 11 }, splitLine: { lineStyle: { color: tc.border } } },
      series: [
        {
          name: '大单+特大单', type: 'bar',
          data: ordered.map(r => flowNumber(r.large_plus_extra_large_net ?? r['主力净流入'] ?? r.main_net)),
          itemStyle: { color: tc.up },
        },
        {
          name: '主动买卖', type: 'bar',
          data: ordered.map(r => flowNumber(r.active_order_net ?? r['主动买卖净流入'] ?? r['主动买卖净额'] ?? r.active_net)),
          itemStyle: { color: tc.accent },
        },
      ],
    });
  }

  // ---------- 路由切换与事件绑定 ----------
  async function loadTab(tab, forceRefresh = false) {
    state.activeTab = tab;
    document.querySelectorAll('.nav-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `panel-${tab}`));
    try {
      if (tab === 'real') await loadReal(forceRefresh);
      else if (tab === 'paper') await loadPaper(forceRefresh);
      else if (tab === 'calibration') await loadCalibration(forceRefresh);
      else if (tab === 'market') await loadMarket(forceRefresh);
      else if (tab === 'blotter') await loadBlotter(forceRefresh);
      else if (tab === 'research') await loadResearch(forceRefresh);
      else if (tab === 'health') await loadHealth(forceRefresh);
    } catch (e) {
      console.error(`[GuanLan Terminal] tab=${tab} load error:`, e);
    }
  }

  // ---------- 赛博专业电路板：鼠标点亮铜箔 + 随机闪电电流脉冲 ----------
  const cyberFx = (() => {
    let stage = null;
    let surgeEl = null;
    let surgeTimer = null;
    let flashTimer = null;

    function onMove(e) {
      if (!stage) return;
      stage.style.setProperty('--mx', `${e.clientX}px`);
      stage.style.setProperty('--my', `${e.clientY}px`);
    }

    function triggerSurge() {
      if (!surgeEl) return;
      const x = Math.round(8 + Math.random() * 84);
      const y = Math.round(10 + Math.random() * 80);
      const palettes = [
        ['#FFFFFF', 'rgba(0, 240, 255, 0.98)', 'rgba(0, 229, 255, 0.35)'],
        ['#FFFBE6', 'rgba(245, 199, 122, 0.96)', 'rgba(245, 199, 122, 0.32)'],
        ['#FFFFFF', 'rgba(255, 42, 133, 0.95)', 'rgba(0, 240, 255, 0.35)'],
      ];
      const pal = palettes[Math.floor(Math.random() * palettes.length)];
      const r = 160 + Math.round(Math.random() * 140);
      surgeEl.style.background = `radial-gradient(${r}px circle at ${x}% ${y}%, ${pal[0]} 0%, ${pal[1]} 24%, ${pal[2]} 52%, transparent 74%)`;
      surgeEl.classList.add('flash');
      clearTimeout(flashTimer);
      flashTimer = setTimeout(() => {
        surgeEl.classList.remove('flash');
      }, 110 + Math.random() * 90);

      surgeTimer = setTimeout(triggerSurge, 650 + Math.random() * 950);
    }

    return {
      start() {
        stage = $('cyber-bg-stage');
        surgeEl = $('cyber-circuit-surge');
        window.removeEventListener('mousemove', onMove);
        window.addEventListener('mousemove', onMove, { passive: true });
        clearTimeout(surgeTimer);
        surgeTimer = setTimeout(triggerSurge, 400);
      },
      stop() {
        window.removeEventListener('mousemove', onMove);
        clearTimeout(surgeTimer);
        clearTimeout(flashTimer);
        if (surgeEl) surgeEl.classList.remove('flash');
      },
    };
  })();

  // ---------- 自定义壁纸 / 动态视频背景管理（纯前端本地生效） ----------
  let customBgObjectUrl = null;

  function applyCustomBg(src, isVideo = false, persist = false) {
    const layer = $('custom-bg-layer');
    const resetBtn = $('btn-bg-reset');
    if (!layer) return;
    if (!src) {
      layer.classList.remove('active');
      layer.style.backgroundImage = '';
      layer.innerHTML = '';
      document.body.classList.remove('has-custom-bg');
      if (resetBtn) resetBtn.style.display = 'none';
      if (customBgObjectUrl) { URL.revokeObjectURL(customBgObjectUrl); customBgObjectUrl = null; }
      localStorage.removeItem('gl_custom_bg');
      return;
    }
    if (isVideo) {
      layer.style.backgroundImage = '';
      layer.innerHTML = `<video src="${src}" autoplay loop muted playsinline></video>`;
    } else {
      layer.innerHTML = '';
      layer.style.backgroundImage = `url("${src}")`;
      if (persist) {
        try { localStorage.setItem('gl_custom_bg', src); } catch { /* quota exceeded: session-only */ }
      }
    }
    layer.classList.add('active');
    document.body.classList.add('has-custom-bg');
    if (resetBtn) resetBtn.style.display = 'inline-block';
  }

  function initCustomBg() {
    const saved = localStorage.getItem('gl_custom_bg');
    if (saved) applyCustomBg(saved, false, false);
    const pickBtn = $('btn-bg-pick');
    const resetBtn = $('btn-bg-reset');
    const fileInput = $('bg-file-input');
    if (pickBtn && fileInput) {
      pickBtn.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const isVideo = file.type.startsWith('video/');
        if (isVideo) {
          if (customBgObjectUrl) URL.revokeObjectURL(customBgObjectUrl);
          customBgObjectUrl = URL.createObjectURL(file);
          applyCustomBg(customBgObjectUrl, true, false);
        } else {
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === 'string') applyCustomBg(reader.result, false, true);
          };
          reader.readAsDataURL(file);
        }
        fileInput.value = '';
      });
    }
    if (resetBtn) {
      resetBtn.addEventListener('click', () => applyCustomBg(null));
    }
  }

  function applyTheme(theme, persist = true) {
    state.theme = ['dark', 'cyberpunk', 'light'].includes(theme) ? theme : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    if (persist && !IS_DEMO) localStorage.setItem('gl_theme', state.theme);
    document.querySelectorAll('.theme-opt').forEach(b => b.classList.toggle('active', b.dataset.theme === state.theme));
    if (state.theme === 'cyberpunk' && !document.hidden) cyberFx.start();
    else cyberFx.stop();
    if (state.data.real && state.activeTab === 'real') renderReal(state.data.real);
    if (state.data.paper && state.activeTab === 'paper') renderPaper(state.data.paper);
    if (state.data.calibration && state.activeTab === 'calibration') renderCalibration(state.data.calibration);
    if (state.data.market && state.activeTab === 'market') renderMarket(state.data.market);
    if (state.data.research && state.activeTab === 'research') renderResearch(state.data.research);
    if (state.drawerData && $('stock-drawer')?.classList.contains('open')) {
      renderDrawerKline(state.drawerData);
      renderDrawerRsi(state.drawerData);
    }
  }

  function setBlotterQuickRange(range) {
    // Work with the exchange's calendar date, independent of browser timezone.
    const today = new Date(Date.now() + 8 * 3600000);
    const iso = dt => dt.toISOString().slice(0, 10);
    if (range === 'all') {
      $('blotter-start-date').value = '';
      $('blotter-end-date').value = '';
    } else if (range === 'month') {
      const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
      $('blotter-start-date').value = iso(first);
      $('blotter-end-date').value = iso(today);
    } else {
      const days = Number(range);
      const start = new Date(today.getTime() - days * 86400000);
      $('blotter-start-date').value = iso(start);
      $('blotter-end-date').value = iso(today);
    }
    renderBlotterFiltered();
  }

  const refreshController = window.GuanLanRefresh?.createRefreshController({
    visible: () => !document.hidden,
    refresh: async force => {
      await Promise.allSettled([
        loadOverview(force),
        loadTab(state.activeTab, force),
      ]);
    },
    onError: err => console.warn('[GuanLan Terminal] refresh failed:', err),
  });

  function syncPageVisibility() {
    refreshController?.visibilityChanged();
    if (document.hidden) {
      cyberFx.stop();
    } else if (state.theme === 'cyberpunk') {
      cyberFx.start();
    }
  }
  function bindEvents() {
    $('nav-tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.nav-tab');
      if (btn) loadTab(btn.dataset.tab);
    });
    $('btn-refresh').addEventListener('click', () => {
      if (refreshController) {
        void refreshController.manual();
      } else {
        void loadOverview(true);
        void loadTab(state.activeTab, true);
      }
    });
    $('theme-switcher').addEventListener('click', (e) => {
      const btn = e.target.closest('.theme-opt');
      if (btn) applyTheme(btn.dataset.theme);
    });
    const autoToggle = $('auto-refresh-chk');
    if (refreshController) {
      autoToggle.addEventListener('change', e => {
        refreshController.setEnabled(e.target.checked);
      });
    } else {
      autoToggle.checked = false;
      autoToggle.disabled = true;
      autoToggle.title = '自动刷新模块不可用，请手动刷新';
    }
    document.addEventListener('visibilitychange', syncPageVisibility);
    window.addEventListener('pagehide', event => {
      cyberFx.stop();
      if (event.persisted) refreshController?.setEnabled(false);
      else refreshController?.stop();
    });
    window.addEventListener('pageshow', event => {
      if (!event.persisted) return;
      refreshController?.setEnabled(autoToggle.checked);
      syncPageVisibility();
    });

    $('quick-symbol-btn').addEventListener('click', () => {
      const s = $('quick-symbol-input').value.trim();
      if (/^[0-9]{6}$/.test(s)) openStockDrawer(s);
    });
    $('quick-symbol-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('quick-symbol-btn').click();
    });

    document.body.addEventListener('click', (e) => {
      const el = e.target.closest('[data-symbol]');
      if (el && /^[0-9]{6}$/.test(el.dataset.symbol)) {
        openStockDrawer(el.dataset.symbol);
      }
    });

    $('drawer-backdrop').addEventListener('click', closeStockDrawer);
    $('drawer-close-btn').addEventListener('click', closeStockDrawer);
    $('drawer-refresh-btn').addEventListener('click', () => {
      if (state.drawerSymbol) openStockDrawer(state.drawerSymbol, true);
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeStockDrawer(); });

    $('cal-apply-btn').addEventListener('click', () => loadCalibration(true));
    $('cal-reset-btn').addEventListener('click', () => { $('cal-month-input').value = ''; loadCalibration(true); });
    $('cal-domain-filter').addEventListener('change', renderJudgmentsTable);
    $('cal-search-input').addEventListener('input', renderJudgmentsTable);

    $('rot-period-ctrl').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      state.rotPeriod = b.dataset.period;
      $('rot-period-ctrl').querySelectorAll('.seg-btn').forEach(x => x.classList.toggle('active', x === b));
      if (state.data.sectorRotation) renderSectorRotationChart(state.data.sectorRotation);
    });
    $('market-pool-search').addEventListener('input', renderMarketPoolTable);
    $('market-left-pool-filter')?.addEventListener('change', renderMarketLeftPoolTable);
    $('market-rec-filter').addEventListener('change', renderMarketRecTable);
    $('drawer-size-btn')?.addEventListener('click', runDrawerSizing);
    $('swap-cur-select')?.addEventListener('change', applySwapSelectedPosition);
    $('swap-fetch-cand-btn')?.addEventListener('click', fetchSwapCandidatePrice);
    $('swap-run-btn')?.addEventListener('click', runSwapCompare);
    $('drawer-toggle-ma')?.addEventListener('click', (e) => {
      state.drawerShowMa = !state.drawerShowMa;
      e.currentTarget.classList.toggle('active', state.drawerShowMa);
      if (state.drawerData) renderDrawerKline(state.drawerData);
    });
    $('drawer-toggle-boll')?.addEventListener('click', (e) => {
      state.drawerShowBoll = !state.drawerShowBoll;
      e.currentTarget.classList.toggle('active', state.drawerShowBoll);
      if (state.drawerData) renderDrawerKline(state.drawerData);
    });
    $('real-cockpit-bar')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-goto-tab]');
      if (card) loadTab(card.dataset.gotoTab);
    });

    $('blotter-domain-filter').addEventListener('change', renderBlotterFiltered);
    $('blotter-search-input').addEventListener('input', renderBlotterFiltered);
    $('blotter-start-date').addEventListener('change', renderBlotterFiltered);
    $('blotter-end-date').addEventListener('change', renderBlotterFiltered);
    document.querySelectorAll('[data-range]').forEach(btn => {
      btn.addEventListener('click', () => setBlotterQuickRange(btn.dataset.range));
    });

    window.addEventListener('resize', () => {
      Object.values(state.charts).forEach(ch => ch && !ch.isDisposed() && ch.resize());
      if (state.klineChart && $('drawer-kline')) {
        state.klineChart.applyOptions({ width: $('drawer-kline').clientWidth || 640 });
      }
    });
  }

  applyTheme(INIT_THEME || state.theme, !INIT_THEME && !IS_DEMO);
  if (!IS_DEMO) initCustomBg();
  if (IS_DEMO) {
    if (!document.title.startsWith('[DEMO] ')) document.title = '[DEMO] ' + document.title;
    const brandSub = document.querySelector('.brand-sub');
    if (brandSub && !$('demo-mode-badge')) {
      const badge = document.createElement('span');
      badge.id = 'demo-mode-badge';
      badge.className = 'tag warn';
      badge.style.marginLeft = '6px';
      badge.textContent = '演示模式 DEMO';
      brandSub.appendChild(badge);
    }
  }
  bindEvents();
  const startTab = ['real', 'paper', 'calibration', 'market', 'blotter', 'research', 'health'].includes(INIT_TAB) ? INIT_TAB : 'real';
  const firstOverview = loadOverview(false);
  const firstTab = loadTab(startTab, false).then(() => {
    if (INIT_DRAWER && /^[0-9]{6}$/.test(INIT_DRAWER)) {
      return openStockDrawer(INIT_DRAWER, false);
    }
  });
  Promise.allSettled([firstOverview, firstTab]).then(() => {
    refreshController?.markLoaded();
    refreshController?.setEnabled($('auto-refresh-chk').checked);
  });
})();
