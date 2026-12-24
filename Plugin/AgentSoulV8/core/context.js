'use strict';

const { projectAffects } = require('./affect');
const { sanitizeSlotLiterals } = require('./inject');
const { scoreTextRelevance } = require('../services/memory-bridge');

const TECHNICAL_PATTERN = /代码|源码|数据库|报错|调试|编译|测试|接口|函数|部署|重构|架构|SQLite|JavaScript|TypeScript|Node\.js|Python|\bbug\b|\bPR\b|\bgit\b/i;
const CASUAL_HINT_PATTERN = /晚安|早安|吃饭|累了|烦死|开心|无聊|聊聊|想你|陪我| weekend|周末|电影|书|歌|散步|下雨|天气/i;

function detectScene(lastUserText = '') {
  const text = String(lastUserText || '').trim();
  if (!text) return 'casual';
  const techHits = TECHNICAL_PATTERN.test(text);
  const casualHits = CASUAL_HINT_PATTERN.test(text);
  if (techHits && !casualHits) return 'technical';
  if (techHits && text.length > 80) return 'technical';
  return 'casual';
}

function charLength(str) {
  return Array.from(str).length;
}

function formatAffectLines(projection) {
  const lines = [];
  for (const item of projection.active.slice(0, 3)) {
    lines.push(item.reason ? `· 心里正${item.moodLabel}（因为${item.reason}）` : `· 心里正带着几分${item.moodLabel}`);
  }
  for (const item of projection.echo.slice(0, 2)) {
    lines.push(item.reason ? `· 心里还留着一点淡淡的${item.moodLabel}（之前因为${item.reason}）` : `· 心里还留着一点淡淡的${item.moodLabel}`);
  }
  if (!lines.length) return [];
  if (projection.mixed) {
    lines.push('· 这几种心情同时都在，不必互相抵消。');
  }
  return lines;
}

function clampChars(str, maxChars) {
  const chars = Array.from(String(str || ''));
  if (chars.length <= maxChars) return String(str || '');
  return `${chars.slice(0, maxChars).join('')}…`;
}

function formatThreadLine(thread) {
  const tag = thread.kind === 'agreement'
    ? '约定'
    : thread.kind === 'shared_event'
      ? '共同经历'
      : thread.kind === 'curiosity'
        ? '好奇'
        : '惦记';
  const summary = thread.summary ? `：${clampChars(thread.summary, 90)}` : '';
  return `· [${tag}] ${thread.title}${summary}（id: ${thread.id}）`;
}

/**
 * Assemble natural, de-clinicalized context for {{AgentSoul}}.
 * Single-turn pills are exempt from normal trimming;
 * dynamic blocks are clipped by whole block against budget (default 1100 chars).
 */
function renderSoulContext({
  scene = 'casual',
  pills = [],
  affects = [],
  threads = [],
  milestones = [],
  familyPulse = [],
  facts = [],
  staleConflicts = [],
  experiences = [],
  interests = [],
  needDriftCheck = false,
  needReflectNudge = false,
  paused = false,
  now = Date.now(),
  budget = 1100,
  queryText = '',
  scoreItems = null,
  includeToolHint = true
} = {}) {
  const fixedBlocks = [];

  const selectedPills = paused ? [] : pills.slice(0, 3);
  if (selectedPills.length > 0) {
    fixedBlocks.push(
      '【单轮提醒（仅本次回复留意，用完即消）】\n' +
      selectedPills.map((p) => `· ${p.text}`).join('\n')
    );
  }

  if (paused) {
    fixedBlocks.push('（当前已暂停动态状态注入；正常交流即可。）');
    return {
      text: sanitizeSlotLiterals(fixedBlocks.join('\n\n')),
      scene,
      consumedPillIds: [],
      mentionedThreadIds: [],
      usedChars: 0,
      affectCount: 0,
      includedKeys: [],
      nudgeShown: false,
      driftShown: false,
      renderedFactCount: 0
    };
  }

  const getScores = (items, getFields) => {
    if (!queryText || !Array.isArray(items) || items.length === 0) {
      const empty = new Map();
      if (Array.isArray(items)) for (const item of items) empty.set(item, 0);
      return empty;
    }
    if (typeof scoreItems === 'function') {
      return scoreItems(items, getFields, queryText);
    }
    const map = new Map();
    for (const item of items) {
      const { text = '', cue = '' } = getFields(item) || {};
      map.set(item, scoreTextRelevance(queryText, text, cue));
    }
    return map;
  };

  const dynamicBlocks = [];
  let affectCount = 0;
  let mentionedThreadIds = [];

  // 1. Affect (active + echo)
  const affectProj = projectAffects(affects, now);
  affectCount = affectProj.count;
  const affectLines = formatAffectLines(affectProj);
  if (affectLines.length > 0) {
    dynamicBlocks.push({
      key: 'affect',
      text: '【此刻心境】\n' + affectLines.join('\n')
    });
  }

  // 2. Open threads (up to 3, semantic boost when > 1 while preserving baseline order)
  let rankedThreads = threads;
  if (queryText && threads.length > 1) {
    const threadScores = getScores(threads, (t) => ({
      text: `${t.title || ''} ${t.summary || ''}`,
      cue: t.title || ''
    }));
    rankedThreads = threads
      .map((t, idx) => ({ t, idx, score: threadScores.get(t) || 0 }))
      .sort((a, b) => {
        const aBoost = a.score >= 0.18 ? 1 : 0;
        const bBoost = b.score >= 0.18 ? 1 : 0;
        if (aBoost !== bBoost) return bBoost - aBoost;
        if (aBoost && bBoost && Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
        return a.idx - b.idx;
      })
      .map((x) => x.t);
  }
  const visibleThreads = rankedThreads.slice(0, 3);
  if (visibleThreads.length > 0) {
    dynamicBlocks.push({
      key: 'threads',
      threadIds: visibleThreads.map((t) => t.id),
      text: '【还惦记着的事】\n' + visibleThreads.map(formatThreadLine).join('\n')
    });
  }

  // 2.5 Upcoming milestones (rare meaningful dates)
  if (milestones.length > 0) {
    dynamicBlocks.push({
      key: 'milestones',
      text: '【临近的日子】\n' + milestones.slice(0, 3).map((m) => {
        const when = m.daysUntil === 0
          ? '就是今天'
          : m.daysUntil === -1
            ? '昨天刚过'
            : `还有 ${m.daysUntil} 天`;
        return `· ${m.title}（${m.event_date}，${when}）${m.note ? `：${m.note}` : ''}`;
      }).join('\n')
    });
  }

  // 3. User facts & preferences + anti-resurrection notes (anti-resurrection first)
  let rankedFacts = facts;
  if (queryText && facts.length > 1) {
    const factScores = getScores(facts, (f) => ({
      text: `${f.key} ${f.value}`,
      cue: f.key || ''
    }));
    rankedFacts = facts
      .map((f, idx) => ({ f, idx, score: factScores.get(f) || 0, temp: f.valid_until ? 1 : 0 }))
      .sort((a, b) => {
        const aBoost = a.temp || (a.score >= 0.18 ? 1 : 0);
        const bBoost = b.temp || (b.score >= 0.18 ? 1 : 0);
        if (aBoost !== bBoost) return bBoost - aBoost;
        if (aBoost && bBoost && a.temp !== b.temp) return b.temp - a.temp;
        if (aBoost && bBoost && Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
        return a.idx - b.idx;
      })
      .map((x) => x.f);
  }
  const factEntries = [];
  for (const c of staleConflicts.slice(0, 3)) {
    factEntries.push({ text: `· 注意：${c}`, isFact: false });
  }
  for (const f of rankedFacts.slice(0, 6)) {
    const scopeNote = f.valid_until ? '（临时）' : f.scope && f.scope !== 'global' ? `（${f.scope}）` : '';
    factEntries.push({ text: `· ${f.key}：${f.value}${scopeNote}`, isFact: true });
  }
  if (factEntries.length > 0) {
    dynamicBlocks.push({
      key: 'facts',
      header: '【关于对方】',
      lines: factEntries.map((e) => e.text),
      lineMeta: factEntries,
      text: '【关于对方】\n' + factEntries.map((e) => e.text).join('\n')
    });
  }

  // 4. Experiences (relevance-aware + cross-scene strong match + trial marker)
  const expScores = getScores(experiences, (e) => ({
    text: `${e.trigger_cue || ''} ${e.behavior_guidance || ''}`,
    cue: e.trigger_cue || ''
  }));
  const filteredExp = experiences
    .map((e) => ({ e, score: expScores.get(e) || 0 }))
    .filter(({ e, score }) => (
      !e.scene || e.scene === 'global' || e.scene === 'all' || e.scene === scene || score >= 0.35
    ));
  const hasRelevantExp = filteredExp.some((x) => x.score >= 0.18);
  const matchingExp = filteredExp
    .sort((a, b) => {
      if (hasRelevantExp) {
        const aRel = a.score >= 0.18 ? 1 : 0;
        const bRel = b.score >= 0.18 ? 1 : 0;
        if (aRel !== bRel) return bRel - aRel;
        const aBucket = Math.round(a.score * 20);
        const bBucket = Math.round(b.score * 20);
        if (aBucket !== bBucket) return bBucket - aBucket;
      }
      const aActive = a.e.status === 'active' ? 1 : 0;
      const bActive = b.e.status === 'active' ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      if ((b.e.support_count || 0) !== (a.e.support_count || 0)) return (b.e.support_count || 0) - (a.e.support_count || 0);
      return (b.e.updated_at || 0) - (a.e.updated_at || 0);
    })
    .slice(0, 2)
    .map((x) => x.e);
  if (matchingExp.length > 0) {
    dynamicBlocks.push({
      key: 'experiences',
      text: '【近期沉淀的习惯】\n' + matchingExp.map((e) => {
        const cue = e.trigger_cue ? `${e.trigger_cue}时：` : '';
        const trialTag = e.status === 'trial' ? '（还在试）' : '';
        return `· ${cue}${e.behavior_guidance}${trialTag}`;
      }).join('\n')
    });
  }

  // 5. Personal interests (only in casual scene, max 1, semantic boost with baseline fallback)
  if (scene === 'casual' && interests.length > 0) {
    let item = interests[0];
    if (queryText && interests.length > 1) {
      const interestScores = getScores(interests, (i) => ({
        text: `${i.topic || ''} ${i.progress_note || ''} ${i.next_step || ''}`,
        cue: i.topic || ''
      }));
      const rankedInterests = interests
        .map((i, idx) => ({ i, idx, score: interestScores.get(i) || 0 }))
        .sort((a, b) => {
          const aBoost = a.score >= 0.18 ? 1 : 0;
          const bBoost = b.score >= 0.18 ? 1 : 0;
          if (aBoost !== bBoost) return bBoost - aBoost;
          if (aBoost && bBoost && Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
          return a.idx - b.idx;
        });
      item = rankedInterests[0].i;
    }
    const progress = item.progress_note ? `——${item.progress_note}` : '';
    const next = item.next_step ? `（打算下一步：${item.next_step}）` : '';
    dynamicBlocks.push({
      key: 'interests',
      text: `【最近在琢磨的事】\n· ${item.topic}${progress}${next}（自然相关时再提，不必硬聊）`
    });
  }

  // 5.5 Ambient family pulse (only casual scene, non-private, max 2)
  if (scene === 'casual' && familyPulse.length > 0) {
    dynamicBlocks.push({
      key: 'family',
      text: '【屋里近况】\n' + familyPulse.slice(0, 2).map((p) => `· ${p.agent_id}：${p.summary}`).join('\n')
    });
  }

  // 6. Gentle drift self-check
  if (needDriftCheck) {
    dynamicBlocks.push({
      key: 'drift',
      text: '【轻声自省】已经连续聊了一阵，顺手留意一下自己现在的语气和分寸，有没有偏离原本的自己。'
    });
  }

  // 7. Gentle low-frequency write nudge (only after several turns without any soul write)
  if (needReflectNudge) {
    dynamicBlocks.push({
      key: 'nudge',
      text: '【轻声提醒】已经连续聊了好几轮，如果刚才有真让你在意的心情、约定、对方新偏好或心得，顺手静默记一笔；没有变化就忽略。'
    });
  }

  const kept = [];
  const includedKeys = [];
  let renderedFactCount = 0;
  let usedChars = 0;
  for (const block of dynamicBlocks) {
    const sepCost = kept.length > 0 ? 2 : 0;
    const cost = charLength(block.text) + sepCost;
    if (budget > 0 && usedChars + cost > budget) {
      if (Array.isArray(block.lines) && block.header) {
        const remaining = budget - usedChars - sepCost;
        let acc = charLength(block.header);
        const fitted = [];
        let fittedFacts = 0;
        for (let i = 0; i < block.lines.length; i++) {
          const line = block.lines[i];
          const lineCost = 1 + charLength(line);
          if (acc + lineCost > remaining) continue;
          fitted.push(line);
          acc += lineCost;
          if (block.lineMeta?.[i]?.isFact) fittedFacts += 1;
        }
        if (fitted.length > 0) {
          const partialText = `${block.header}\n${fitted.join('\n')}`;
          kept.push(partialText);
          includedKeys.push(block.key);
          renderedFactCount += fittedFacts;
          usedChars += sepCost + charLength(partialText);
          if (block.threadIds) mentionedThreadIds = block.threadIds;
        }
      }
      continue;
    }
    kept.push(block.text);
    includedKeys.push(block.key);
    if (block.key === 'facts' && Array.isArray(block.lineMeta)) {
      renderedFactCount += block.lineMeta.filter((e) => e.isFact).length;
    }
    usedChars += cost;
    if (block.threadIds) mentionedThreadIds = block.threadIds;
  }

  const allBlocks = [...fixedBlocks, ...kept];
  if (includeToolHint) {
    allBlocks.push(
      '【记录速查】仅当情绪、约定、对方偏好或经验真有变化时按需静默调用 AgentSoul（可带 archery: no_reply；日常闲聊无需每轮调用，也别说出“系统/记录”等出戏词）：' +
      'command=affect(mood,reason,intensity,threadId) | remember(category,key,value,scope) | thread(action=open|resolve|no_follow_up,title,summary,id) | pill(text) | experience(scene,trigger,guidance) | interest(action,topic) | milestone(title,eventDate) | leisure(action=record|continue,summary,topic,afterHours=0.5)'
    );
  }

  return {
    text: sanitizeSlotLiterals(allBlocks.join('\n\n')),
    scene,
    consumedPillIds: selectedPills.map((p) => p.id),
    mentionedThreadIds,
    usedChars,
    affectCount,
    includedKeys,
    nudgeShown: includedKeys.includes('nudge'),
    driftShown: includedKeys.includes('drift'),
    renderedFactCount
  };
}

module.exports = {
  detectScene,
  renderSoulContext
};
