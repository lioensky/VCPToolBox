'use strict';

const { HOUR_MS } = require('../core/affect');
const { parseEnabledAgentsSpec, isAgentAllowedBySpec } = require('../core/agent-scope');

function parseHHMM(str, fallbackMinutes) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || '').trim());
  if (!m) return fallbackMinutes;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
  return h * 60 + min;
}

function isInQuietHours(now, quietStartStr = '23:00', quietEndStr = '08:30') {
  const d = new Date(now);
  const current = d.getHours() * 60 + d.getMinutes();
  const start = parseHHMM(quietStartStr, 23 * 60);
  const end = parseHHMM(quietEndStr, 8 * 60 + 30);
  if (start === end) return false;
  if (start > end) {
    // Overnight window, e.g. 23:00 -> 08:30
    return current >= start || current < end;
  }
  return current >= start && current < end;
}

function dateKey(now) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function finiteNum(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === null || typeof value === 'boolean' || String(value).trim() === '') {
    return Math.max(min, Math.min(max, fallback));
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return Math.max(min, Math.min(max, fallback));
  return Math.max(min, Math.min(max, n));
}

function normalizeDispatchOutcome(raw) {
  if (raw === true) return { status: 'sent', delivered: true, topicId: null, recordId: null, sentAt: null, reason: null, candidateTopicId: null, candidateRecordId: null, error: null };
  if (raw === false || raw === null || raw === undefined) {
    return { status: 'skipped', delivered: false, topicId: null, recordId: null, sentAt: null, reason: null, candidateTopicId: null, candidateRecordId: null, error: null };
  }
  if (typeof raw === 'object') {
    const st = String(raw.status || (raw.delivered ? 'sent' : 'skipped')).toLowerCase();
    const safeStatus = ['sent', 'skipped', 'deferred', 'failed', 'unknown'].includes(st) ? st : 'unknown';
    return {
      status: safeStatus,
      delivered: safeStatus === 'sent',
      topicId: raw.topicId || null,
      recordId: raw.recordId || null,
      sentAt: Number.isFinite(Number(raw.sentAt)) && Number(raw.sentAt) > 0 ? Math.floor(Number(raw.sentAt)) : null,
      reason: raw.reason || null,
      candidateTopicId: raw.candidateTopicId || null,
      candidateRecordId: raw.candidateRecordId || null,
      error: raw.error || null
    };
  }
  return { status: 'skipped', delivered: false, topicId: null, recordId: null, sentAt: null, reason: null, candidateTopicId: null, candidateRecordId: null, error: null };
}

/**
 * Unified proactive rhythm scheduler for R5 (Echo / Share / Spark / Heartbeat).
 * Principles:
 * - Never punishes silence.
 * - Shares a global daily budget across all agents.
 * - Respects quiet hours, busy chat avoidance, per-agent cooldown, paused flag, and idempotent dedup_key.
 * - Formal proactive contacts uniformly create a fresh topic via TopicSponsor -> CreateTopic (D09 / R22).
 */
function createScheduler({
  store,
  config = {},
  dispatcher = null,
  isExternalBusy = null,
  onProactiveSent = null,
  clock = Date.now,
  rng = Math.random
} = {}) {
  const cfg = {
    enabled: Boolean(config.enabled),
    quietStart: config.quietStart || '23:00',
    quietEnd: config.quietEnd || '08:30',
    maxDailyGlobal: Math.round(finiteNum(config.maxDailyGlobal, 3, { min: 0, max: 50 })),
    maxPerTick: Math.round(finiteNum(config.maxPerTick ?? config.maxDailyGlobal, 3, { min: 1, max: 20 })),
    agentCooldownHours: finiteNum(config.agentCooldownHours, 6, { min: 0, max: 168 }),
    busyChatMinutes: Math.round(finiteNum(config.busyChatMinutes, 15, { min: 0, max: 240 })),
    sparkProbability: finiteNum(config.sparkProbability, 0.25, { min: 0, max: 1 }),
    tickIntervalMs: Math.round(finiteNum(config.tickIntervalMs, 30 * 60000, { min: 60000 })),
    enabledMode: parseEnabledAgentsSpec(config.targetAgents, config.enabledMode).mode,
    targetAgents: parseEnabledAgentsSpec(config.targetAgents, config.enabledMode).agents
  };

  function isTargetAllowed(agentId) {
    return isAgentAllowedBySpec(agentId, { mode: cfg.enabledMode, agents: cfg.targetAgents });
  }

  const pendingSparks = new Map();
  const inFlightReservations = new Map();
  let timer = null;
  let lastTickAt = 0;
  let lastTickStatus = 'never';
  let lastError = null;
  let nextPlannedTickAt = 0;

  function queueSpark(agentId, cue = '') {
    if (!agentId) return;
    pendingSparks.set(agentId, String(cue || '').trim());
  }

  function resolveShareDedupKey(agentId, work, now) {
    if (typeof store.hasUnresolvedProactiveForRef === 'function' && store.hasUnresolvedProactiveForRef(agentId, 'share', work.id)) {
      return null;
    }
    const baseKey = `share:${agentId}:${work.id}:v${work.version || 1}`;
    const legacyKey = `share:${agentId}:${work.id}`;
    const getInfo = (k) => (typeof store.getProactiveDedupInfo === 'function' ? store.getProactiveDedupInfo(k) : null);
    const isUsed = (k) => typeof store.hasProactiveDedup === 'function' && store.hasProactiveDedup(k);
    if (isUsed(legacyKey)) return null;
    const baseInfo = getInfo(baseKey);
    if (!baseInfo) return baseKey;
    if (baseInfo.status === 'failed' && now - baseInfo.created_at >= 6 * HOUR_MS) {
      const retryKey = `${baseKey}:retry1`;
      if (!isUsed(retryKey)) return retryKey;
    }
    return null;
  }

  function pickCandidate(agentMeta, now) {
    const agentId = agentMeta.agent_id;
    const day = dateKey(now);
    const isUsed = (dedupKey) => typeof store.hasProactiveDedup === 'function' && store.hasProactiveDedup(dedupKey);

    // 1. Echo: open scheduled thread whose follow_up_after has arrived (excludes curiosity / shared_event / non-scheduled / already used)
    const threads = store.listThreads(agentId, { statuses: ['open'], now });
    const dueEcho = threads.find((t) =>
      t.kind !== 'curiosity' &&
      t.kind !== 'shared_event' &&
      t.follow_up_after !== null &&
      t.follow_up_after <= now &&
      !isUsed(`echo:${agentId}:${t.id}`)
    );
    if (dueEcho) {
      return {
        kind: 'echo',
        refId: dueEcho.id,
        dedupKey: `echo:${agentId}:${dueEcho.id}`,
        summary: `约定的事到了合适时机：${dueEcho.title}`,
        prompt: `[EchoTrigger] 之前约好要接着聊的「${dueEcho.title}」${dueEcho.summary ? `（背景：${dueEcho.summary}）` : ''}现在时间到了。正式发起交流时请开一个独立新话题，并在开头自然交代一句旧约定背景，不必让对方翻找原话题；若眼下不合适就安静跳过。`
      };
    }

    // 2. Share: real unshared verified completed original work/artifact
    const unsharedWorks = store.listWorks(agentId, { shareableOnly: true });
    for (const rawWork of unsharedWorks) {
      const work = typeof store.reverifyWork === 'function'
        ? store.reverifyWork(agentId, rawWork.id, now)
        : rawWork;
      if (!work || work.verified !== 1 || work.shared_at !== null) continue;
      const dedupKey = resolveShareDedupKey(agentId, work, now);
      if (!dedupKey) continue;
      return {
        kind: 'share',
        refId: work.id,
        workVersion: work.version || 1,
        dedupKey,
        summary: `有真实新作品未分享：${work.title}`,
        prompt: `[ShareTrigger] 你最近完成了「${work.title}」${work.summary ? `（${work.summary}）` : ''}。如果觉得值得给主人看看，就开一个独立新话题自然分享（传 workId="${work.id}"）；不想打扰也可以先收着。`
      };
    }

    // 3. Spark: event hook or probability gate
    if (pendingSparks.has(agentId)) {
      const cue = pendingSparks.get(agentId);
      const sparkKey = `spark:${agentId}:${day}:${cue || 'hook'}`;
      if (!isUsed(sparkKey)) {
        return {
          kind: 'spark',
          refId: cue || null,
          dedupKey: sparkKey,
          summary: cue ? `灵光线索：${cue}` : '事件触发灵光',
          prompt: `[SparkTrigger] 你刚冒出一个念头${cue ? `（关于：${cue}）` : ''}。翻翻日记或感兴趣的话题，真有想聊的就开一个独立新话题说两句，没啥可说就安静跳过。`
        };
      }
      pendingSparks.delete(agentId);
    }

    const activeInterests = store.listInterests(agentId, { statuses: ['active'] });
    const randSparkKey = `spark:${agentId}:${day}:rand`;
    if (activeInterests.length > 0 && !isUsed(randSparkKey) && rng() < cfg.sparkProbability) {
      const topic = activeInterests[0].topic;
      return {
        kind: 'spark',
        refId: activeInterests[0].id,
        dedupKey: randSparkKey,
        summary: `兴趣灵光：${topic}`,
        prompt: `[SparkTrigger] 闲下来突然想到自己最近在琢磨的「${topic}」。若真有新想法或发现，可以开一个独立新话题自然跟主人分享；没有灵感就什么都不做。`
      };
    }

    // 4. Heartbeat: gentle check-in after long quiet interval (never guilt/penalty)
    const hoursThreshold = Math.max(2, Number(agentMeta.heartbeat_hours) || 18);
    const heartbeatKey = `heartbeat:${agentId}:${day}`;
    if (!isUsed(heartbeatKey) && agentMeta.last_user_at > 0 && now - agentMeta.last_user_at >= hoursThreshold * HOUR_MS) {
      const hours = Math.round((now - agentMeta.last_user_at) / HOUR_MS);
      return {
        kind: 'heartbeat',
        refId: null,
        dedupKey: heartbeatKey,
        summary: `距上次交流已约 ${hours} 小时`,
        prompt: `[HeartbeatTrigger] 距上次交流已经过了约 ${hours} 小时。不是打卡任务，也不需要猜对方为什么没回；如果单纯想轻轻打个招呼或分享点日常，就开一个独立新话题说一句，没有就算了。`
      };
    }

    return null;
  }

  function getInFlightReservation(agentId) {
    return inFlightReservations.get(agentId) || null;
  }

  function claimInFlightDelivery(agentId) {
    const entry = inFlightReservations.get(agentId);
    if (!entry) return { allowed: true, entry: null };
    if (entry.consumed || entry.claiming) {
      return { allowed: false, reason: 'already_handled_in_wakeup', entry };
    }
    entry.claiming = true;
    return { allowed: true, entry };
  }

  function releaseInFlightClaim(agentId, failedOutcome = null) {
    const entry = inFlightReservations.get(agentId);
    if (!entry) return;
    entry.claiming = false;
    if (failedOutcome) entry.lastFailedOutcome = failedOutcome;
  }

  function completeInFlightDelivery(agentId, receipt = null) {
    const entry = inFlightReservations.get(agentId);
    if (!entry) return;
    entry.claiming = false;
    entry.consumed = true;
    if (receipt) entry.receipt = receipt;
  }

  function markInFlightConsumed(agentId) {
    const entry = inFlightReservations.get(agentId);
    if (entry) {
      entry.claiming = false;
      entry.consumed = true;
    }
  }

  function checkShareGate(agentId, now = clock(), { ignoreInFlight = false } = {}) {
    const meta = store.getMeta(agentId);
    if (meta && meta.paused === 1) return { allowed: false, reason: 'paused' };
    if (!cfg.enabled) return { allowed: false, reason: 'proactive_disabled' };
    if (!isTargetAllowed(agentId)) {
      return { allowed: false, reason: 'agent_not_enabled' };
    }
    if (isInQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
      return { allowed: false, reason: 'quiet_hours' };
    }
    if (cfg.busyChatMinutes > 0 && (meta?.last_user_at || 0) > 0 && now - meta.last_user_at < cfg.busyChatMinutes * 60000) {
      return { allowed: false, reason: 'busy_chat' };
    }
    const excludeReservedId = inFlightReservations.get(agentId)?.entryId || null;
    if (!ignoreInFlight && typeof store.hasActiveReservedProactive === 'function' && store.hasActiveReservedProactive(agentId, now, { excludeId: excludeReservedId })) {
      return { allowed: false, reason: 'in_flight' };
    }
    const cooldownMs = cfg.agentCooldownHours * HOUR_MS;
    if (cooldownMs > 0 && (meta?.last_proactive_at || 0) > 0 && now - meta.last_proactive_at < cooldownMs) {
      return { allowed: false, reason: 'agent_cooldown' };
    }
    const rawUsed = store.countGlobalProactiveToday(now);
    const usedToday = (ignoreInFlight && inFlightReservations.has(agentId)) ? Math.max(0, rawUsed - 1) : rawUsed;
    if (usedToday >= cfg.maxDailyGlobal) {
      return { allowed: false, reason: 'global_budget_exhausted', usedToday, maxDailyGlobal: cfg.maxDailyGlobal };
    }
    return { allowed: true, reason: 'ready', remainingBudget: cfg.maxDailyGlobal - usedToday, usedToday };
  }

  async function evaluateTick(now = clock(), { dryRun = false } = {}) {
    if (!dryRun) {
      lastTickAt = now;
      nextPlannedTickAt = timer ? now + cfg.tickIntervalMs : 0;
    }
    try {
      if (isInQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
        if (!dryRun) lastTickStatus = 'quiet_hours';
        return { status: 'quiet_hours', actions: [] };
      }

      if (!dryRun && typeof store.expireStaleProactive === 'function') {
        store.expireStaleProactive(now);
      }

      const usedToday = store.countGlobalProactiveToday(now);
      let remaining = cfg.maxDailyGlobal - usedToday;
      if (remaining <= 0) {
        if (!dryRun) lastTickStatus = 'global_budget_exhausted';
        return { status: 'global_budget_exhausted', usedToday, actions: [] };
      }
      let tickRemaining = Math.min(remaining, cfg.maxPerTick);

      const cooldownMs = cfg.agentCooldownHours * HOUR_MS;
      const busyMs = cfg.busyChatMinutes * 60000;
      // Fair ordering: least-recently-proactive agent first (deterministic tie-break by agent_id).
      const allAgents = store.listAgents()
        .filter((m) => m.paused === 0 && isTargetAllowed(m.agent_id))
        .sort((a, b) => ((a.last_proactive_at || 0) - (b.last_proactive_at || 0)) || (String(a.agent_id) < String(b.agent_id) ? -1 : String(a.agent_id) > String(b.agent_id) ? 1 : 0));

      const actions = [];
      for (const meta of allAgents) {
        if (remaining <= 0 || tickRemaining <= 0) break;
        if (!dryRun && !cfg.enabled) break;
        const freshMeta = store.getMeta(meta.agent_id);
        if (freshMeta && freshMeta.paused === 1) continue;
        if (!dryRun && typeof isExternalBusy === 'function' && isExternalBusy(meta.agent_id)) {
          continue;
        }
        if (busyMs > 0 && meta.last_user_at > 0 && now - meta.last_user_at < busyMs) {
          continue;
        }
        if (cooldownMs > 0 && meta.last_proactive_at > 0 && now - meta.last_proactive_at < cooldownMs) {
          continue;
        }

        const candidate = pickCandidate(meta, now);
        if (!candidate) continue;

        if (dryRun) {
          actions.push({ agentId: meta.agent_id, ...candidate, status: 'dry_run' });
          remaining--;
          tickRemaining--;
          continue;
        }

        if (!dispatcher) {
          const res = store.reserveProactive({
            agentId: meta.agent_id,
            kind: candidate.kind,
            dedupKey: candidate.dedupKey,
            refId: candidate.refId,
            summary: candidate.summary,
            now
          });
          if (!res.reserved) continue;
          store.finishProactive(res.entry.id, 'simulated', now);
          if (candidate.kind === 'spark') pendingSparks.delete(meta.agent_id);
          actions.push({ agentId: meta.agent_id, ...candidate, status: 'simulated' });
          remaining--;
          tickRemaining--;
          continue;
        }

        const res = store.reserveProactive({
          agentId: meta.agent_id,
          kind: candidate.kind,
          dedupKey: candidate.dedupKey,
          refId: candidate.refId,
          summary: candidate.summary,
          now
        });
        if (!res.reserved) continue;

        const reservation = {
          entryId: res.entry.id,
          kind: candidate.kind,
          refId: candidate.refId || null,
          dedupKey: candidate.dedupKey,
          workVersion: candidate.workVersion || null,
          startedAt: now,
          claiming: false,
          consumed: false,
          receipt: null,
          lastFailedOutcome: null,
          workMarkedShared: false
        };
        inFlightReservations.set(meta.agent_id, reservation);
        try {
          const rawOutcome = await dispatcher({ agentId: meta.agent_id, reservationId: res.entry.id, ...candidate });
          const outcome = (reservation.receipt && (reservation.receipt.status === 'sent' || reservation.receipt.status === 'unknown'))
            ? normalizeDispatchOutcome(reservation.receipt)
            : normalizeDispatchOutcome(rawOutcome);
          const settleNow = clock();
          store.finishProactive(res.entry.id, outcome.status, settleNow, {
            topicId: outcome.topicId,
            recordId: outcome.recordId,
            sentAt: outcome.sentAt || settleNow,
            reason: outcome.reason,
            candidateTopicId: outcome.candidateTopicId,
            candidateRecordId: outcome.candidateRecordId,
            error: outcome.error
          });
          if (outcome.status === 'sent') {
            if (candidate.kind === 'share' && candidate.refId && !reservation.workMarkedShared) {
              reservation.workMarkedShared = true;
              store.markWorkShared(meta.agent_id, candidate.refId, settleNow, { expectedVersion: candidate.workVersion });
            }
            if (typeof onProactiveSent === 'function') {
              try { onProactiveSent({ agentId: meta.agent_id, kind: candidate.kind }); } catch { /* ignore hook err */ }
            }
          }
          if (candidate.kind === 'spark') pendingSparks.delete(meta.agent_id);
          actions.push({
            agentId: meta.agent_id,
            ...candidate,
            status: outcome.status,
            topicId: outcome.topicId || null,
            recordId: outcome.recordId || null,
            reason: outcome.reason || null,
            candidateTopicId: outcome.candidateTopicId || null,
            candidateRecordId: outcome.candidateRecordId || null,
            error: outcome.error || null
          });
          // Every actual agent wakeup consumes per-tick wakeup budget (even on QuietSkip/failed),
          // while daily delivery quota (`remaining`) is only deducted on sent/unknown.
          tickRemaining--;
          if (outcome.status === 'sent' || outcome.status === 'unknown') {
            remaining--;
          }
        } catch (err) {
          const errMsg = String(err?.message || err || 'dispatch_exception').slice(0, 200);
          lastError = { at: clock(), message: errMsg };
          // Mark unknown so we never blindly spam-retry the same trigger.
          store.finishProactive(res.entry.id, 'unknown', now, { reason: 'dispatch_exception', error: errMsg });
          actions.push({ agentId: meta.agent_id, ...candidate, status: 'unknown', reason: 'dispatch_exception', error: errMsg });
          remaining--;
          tickRemaining--;
        } finally {
          inFlightReservations.delete(meta.agent_id);
        }
      }

      if (!dryRun) {
        lastTickStatus = actions.length > 0 ? 'dispatched' : 'idle';
      }
      return { status: 'ok', usedToday: store.countGlobalProactiveToday(now), actions };
    } catch (err) {
      const errMsg = String(err?.message || err || 'scheduler_tick_error').slice(0, 200);
      if (!dryRun) {
        lastTickStatus = 'error';
        lastError = { at: now, message: errMsg };
      }
      return { status: 'error', error: errMsg, actions: [] };
    }
  }

  function start() {
    if (!cfg.enabled || timer) return false;
    nextPlannedTickAt = clock() + cfg.tickIntervalMs;
    timer = setInterval(() => {
      evaluateTick(clock(), { dryRun: false }).catch((err) => {
        lastTickStatus = 'error';
        lastError = { at: clock(), message: String(err?.message || err || 'timer_error').slice(0, 200) };
      });
    }, cfg.tickIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return true;
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    nextPlannedTickAt = 0;
  }

  function updateConfig(patch = {}) {
    if (patch.enabled !== undefined) cfg.enabled = Boolean(patch.enabled);
    if (patch.quietStart !== undefined) cfg.quietStart = String(patch.quietStart || '23:00');
    if (patch.quietEnd !== undefined) cfg.quietEnd = String(patch.quietEnd || '08:30');
    if (patch.maxDailyGlobal !== undefined) cfg.maxDailyGlobal = Math.round(finiteNum(patch.maxDailyGlobal, 3, { min: 0, max: 50 }));
    if (patch.maxPerTick !== undefined) cfg.maxPerTick = Math.round(finiteNum(patch.maxPerTick, 1, { min: 1, max: 20 }));
    if (patch.agentCooldownHours !== undefined) cfg.agentCooldownHours = finiteNum(patch.agentCooldownHours, 6, { min: 0, max: 168 });
    if (patch.busyChatMinutes !== undefined) cfg.busyChatMinutes = Math.round(finiteNum(patch.busyChatMinutes, 15, { min: 0, max: 240 }));
    if (patch.sparkProbability !== undefined) cfg.sparkProbability = finiteNum(patch.sparkProbability, 0.25, { min: 0, max: 1 });
    if (patch.tickIntervalMs !== undefined) cfg.tickIntervalMs = Math.round(finiteNum(patch.tickIntervalMs, 30 * 60000, { min: 60000 }));
    if (patch.targetAgents !== undefined || patch.enabledMode !== undefined) {
      const spec = parseEnabledAgentsSpec(
        patch.targetAgents !== undefined ? patch.targetAgents : cfg.targetAgents,
        patch.enabledMode !== undefined ? patch.enabledMode : cfg.enabledMode
      );
      cfg.enabledMode = spec.mode;
      cfg.targetAgents = spec.agents;
    }
    stop();
    if (cfg.enabled && cfg.enabledMode !== 'none') start();
    return { ...cfg };
  }

  function getStatus(agentId = null, now = clock()) {
    const base = {
      enabled: cfg.enabled,
      timerRunning: Boolean(timer),
      quietStart: cfg.quietStart,
      quietEnd: cfg.quietEnd,
      maxDailyGlobal: cfg.maxDailyGlobal,
      maxPerTick: cfg.maxPerTick,
      agentCooldownHours: cfg.agentCooldownHours,
      busyChatMinutes: cfg.busyChatMinutes,
      usedToday: store.countGlobalProactiveToday(now),
      lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
      lastTickStatus,
      lastError,
      nextPlannedTickAt: nextPlannedTickAt ? new Date(nextPlannedTickAt).toISOString() : null
    };
    if (!agentId) return base;
    return { ...base, agentGate: checkShareGate(agentId, now) };
  }

  return {
    config: cfg,
    queueSpark,
    getInFlightReservation,
    claimInFlightDelivery,
    releaseInFlightClaim,
    completeInFlightDelivery,
    markInFlightConsumed,
    checkShareGate,
    evaluateTick,
    start,
    stop,
    updateConfig,
    getStatus,
    isInQuietHours
  };
}

module.exports = { createScheduler, isInQuietHours, finiteNum };
