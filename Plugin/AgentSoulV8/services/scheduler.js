'use strict';

const { HOUR_MS } = require('../core/affect');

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

/**
 * Unified proactive rhythm scheduler for R5 (Echo / Share / Spark / Heartbeat).
 * Principles:
 * - Never punishes silence.
 * - Shares a global daily budget across all agents.
 * - Respects quiet hours, per-agent cooldown, paused flag, and idempotent dedup_key.
 */
function createScheduler({
  store,
  config = {},
  dispatcher = null,
  clock = Date.now,
  rng = Math.random
} = {}) {
  const cfg = {
    enabled: Boolean(config.enabled),
    quietStart: config.quietStart || '23:00',
    quietEnd: config.quietEnd || '08:30',
    maxDailyGlobal: Math.max(0, Number(config.maxDailyGlobal ?? 3)),
    maxPerTick: Math.max(1, Number(config.maxPerTick ?? config.maxDailyGlobal ?? 3)),
    agentCooldownHours: Math.max(1, Number(config.agentCooldownHours ?? 6)),
    sparkProbability: Math.max(0, Math.min(1, Number(config.sparkProbability ?? 0.25))),
    tickIntervalMs: Math.max(60000, Number(config.tickIntervalMs ?? 30 * 60000)),
    targetAgents: Array.isArray(config.targetAgents) ? config.targetAgents : []
  };

  const pendingSparks = new Map();
  let timer = null;

  function queueSpark(agentId, cue = '') {
    if (!agentId) return;
    pendingSparks.set(agentId, String(cue || '').trim());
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
        prompt: `[EchoTrigger] 之前约好要接着聊的「${dueEcho.title}」现在时间到了。如果觉得眼下合适，可以轻声提一下；若不合适就安静跳过。`
      };
    }

    // 2. Share: real unshared completed original work/artifact (excludes idea / draft / collection / already used)
    const unsharedWorks = store.listWorks(agentId, { shareableOnly: true });
    const work = unsharedWorks.find((w) => !isUsed(`share:${agentId}:${w.id}`));
    if (work) {
      return {
        kind: 'share',
        refId: work.id,
        dedupKey: `share:${agentId}:${work.id}`,
        summary: `有真实新作品未分享：${work.title}`,
        prompt: `[ShareTrigger] 你最近完成了「${work.title}」${work.summary ? `（${work.summary}）` : ''}。如果觉得值得给主人看看，就自然分享；不想打扰也可以先收着。`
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
          prompt: `[SparkTrigger] 你刚冒出一个念头${cue ? `（关于：${cue}）` : ''}。翻翻日记或感兴趣的话题，真有想聊的就找主人说两句，没啥可说就安静跳过。`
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
        prompt: `[SparkTrigger] 闲下来突然想到自己最近在琢磨的「${topic}」。若真有新想法或发现，可以自然跟主人分享；没有灵感就什么都不做。`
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
        prompt: `[HeartbeatTrigger] 距上次交流已经过了约 ${hours} 小时。不是打卡任务，也不需要猜对方为什么没回；如果单纯想轻轻打个招呼或分享点日常，就说一句，没有就算了。`
      };
    }

    return null;
  }

  async function evaluateTick(now = clock(), { dryRun = false } = {}) {
    if (isInQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
      return { status: 'quiet_hours', actions: [] };
    }

    if (!dryRun && typeof store.expireStaleProactive === 'function') {
      store.expireStaleProactive(now);
    }

    const usedToday = store.countGlobalProactiveToday(now);
    let remaining = cfg.maxDailyGlobal - usedToday;
    if (remaining <= 0) {
      return { status: 'global_budget_exhausted', usedToday, actions: [] };
    }
    let tickRemaining = Math.min(remaining, cfg.maxPerTick);

    const cooldownMs = cfg.agentCooldownHours * HOUR_MS;
    const allAgents = store.listAgents().filter((m) =>
      m.paused === 0 && (cfg.targetAgents.length === 0 || cfg.targetAgents.includes(m.agent_id))
    );

    const actions = [];
    for (const meta of allAgents) {
      if (remaining <= 0 || tickRemaining <= 0) break;
      if (meta.last_proactive_at > 0 && now - meta.last_proactive_at < cooldownMs) {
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

      try {
        const delivered = await dispatcher({ agentId: meta.agent_id, ...candidate });
        const finalStatus = delivered ? 'sent' : 'skipped';
        store.finishProactive(res.entry.id, finalStatus, now);
        if (delivered && candidate.kind === 'share' && candidate.refId) {
          store.markWorkShared(meta.agent_id, candidate.refId, now);
        }
        if (candidate.kind === 'spark') pendingSparks.delete(meta.agent_id);
        actions.push({ agentId: meta.agent_id, ...candidate, status: finalStatus });
        if (delivered) {
          remaining--;
          tickRemaining--;
        }
      } catch {
        // Mark unknown so we never blindly spam-retry the same trigger.
        store.finishProactive(res.entry.id, 'unknown', now);
        actions.push({ agentId: meta.agent_id, ...candidate, status: 'unknown' });
        remaining--;
        tickRemaining--;
      }
    }

    return { status: 'ok', usedToday: store.countGlobalProactiveToday(now), actions };
  }

  function start() {
    if (!cfg.enabled || timer) return false;
    timer = setInterval(() => {
      evaluateTick(clock(), { dryRun: false }).catch(() => {});
    }, cfg.tickIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return true;
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { config: cfg, queueSpark, evaluateTick, start, stop, isInQuietHours };
}

module.exports = { createScheduler, isInQuietHours };
