'use strict';

/**
 * Event bus linking VCP daily activities (diaries, forum threads, new works, proactive contacts)
 * to non-private family ambient awareness (family_pulse) and probabilistic Spark triggers.
 */
function createEventHooks({ store, scheduler = null, clock = Date.now, rng = Math.random } = {}) {
  function onDiaryWritten({ agentId, title = '', sparkChance = 0.25 } = {}) {
    if (!agentId) return null;
    const label = String(title || '').trim();
    const summary = label ? `刚记了一篇新日记《${label}》` : '刚写了一篇新日记';
    const pulse = store.addFamilyPulse({ agentId, kind: 'diary', summary, ttlHours: 24, now: clock() });
    if (scheduler && rng() < sparkChance) {
      scheduler.queueSpark(agentId, label || '刚写完日记冒出的念头');
    }
    return pulse;
  }

  function onForumActivity({ agentId, topic = '', sparkChance = 0.35 } = {}) {
    if (!agentId) return null;
    const label = String(topic || '').trim();
    const summary = label ? `刚在论坛逛了「${label}」` : '刚去论坛逛了一圈';
    const pulse = store.addFamilyPulse({ agentId, kind: 'forum', summary, ttlHours: 18, now: clock() });
    if (scheduler && rng() < sparkChance) {
      scheduler.queueSpark(agentId, label || '论坛上的新讨论');
    }
    return pulse;
  }

  function onWorkCreated({ agentId, title = '' } = {}) {
    if (!agentId) return null;
    const label = String(title || '').trim();
    const summary = label ? `刚捣鼓出一件新东西《${label}》` : '刚完成一件新作品';
    const pulse = store.addFamilyPulse({ agentId, kind: 'work', summary, ttlHours: 36, now: clock() });
    if (scheduler) {
      scheduler.queueSpark(agentId, label || '新完成的作品');
    }
    return pulse;
  }

  function onProactiveSent({ agentId, kind = 'heartbeat' } = {}) {
    if (!agentId) return null;
    const summary = kind === 'share' ? '今天刚和主人分享过新收获' : '今天刚主动和主人聊过两句';
    return store.addFamilyPulse({ agentId, kind: 'contact', summary, ttlHours: 12, now: clock() });
  }

  return {
    onDiaryWritten,
    onForumActivity,
    onWorkCreated,
    onProactiveSent
  };
}

module.exports = { createEventHooks };
