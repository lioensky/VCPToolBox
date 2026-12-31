'use strict';

const { projectAffects } = require('./affect');
const { sanitizeSlotLiterals } = require('./inject');
const { scoreTextRelevance } = require('../services/memory-bridge');
const {
  selectAndFormatFactsForContext,
  finalizeFactDiagnostics
} = require('./cognition-view');

const TECHNICAL_PATTERN = /代码|源码|数据库|报错|调试|编译|测试|接口|函数|部署|重构|架构|SQLite|JavaScript|TypeScript|Node\.js|Python|\bbug\b|\bPR\b|\bgit\b/i;
const CASUAL_HINT_PATTERN = /晚安|早安|吃饭|累了|烦死|开心|无聊|聊聊|想你|陪我| weekend|周末|电影|书|歌|散步|下雨|天气/i;

const STATIC_TOOL_HINT =
  '【记录速查】有变化时静默调 TimeGrain（勿提“系统/记录”）：' +
  'affect(mood,reason)|remember(category,key,value,mode,temporaryHours)|thread(open|resolve|no_follow_up,title,id)|pill(text)|experience(trigger,guidance)|interest(topic)|milestone(title,date)|leisure(record|continue,topic,summary)|share(title,message)';
const PAUSED_NOTICE_TEXT = '（当前已暂停动态状态注入；正常交流即可。）';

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

function formatAffectLines(projection, { maxActive = 3, maxEcho = 2, includeMixedNote = true } = {}) {
  const lines = [];
  for (const item of projection.active.slice(0, maxActive)) {
    lines.push(item.reason ? `· 心里正${item.moodLabel}（因为${item.reason}）` : `· 心里正带着几分${item.moodLabel}`);
  }
  for (const item of projection.echo.slice(0, maxEcho)) {
    lines.push(item.reason ? `· 心里还留着一点淡淡的${item.moodLabel}（之前因为${item.reason}）` : `· 心里还留着一点淡淡的${item.moodLabel}`);
  }
  if (!lines.length) return [];
  if (includeMixedNote && projection.mixed) {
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
 * Assemble natural, de-clinicalized context for {{TimeGrain}} (and legacy {{AgentSoul}}).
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
  pausedInterests = [],
  pendingContinuations = [],
  needDriftCheck = false,
  needReflectNudge = false,
  paused = false,
  now = Date.now(),
  budget = 1100,
  queryText = '',
  scoreItems = null,
  scoreItemsDetailed = null,
  ragContext = null,
  diagnosticsCollector = null,
  isSingletonPreferenceKey = null,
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
    fixedBlocks.push(PAUSED_NOTICE_TEXT);
    return {
      text: sanitizeSlotLiterals(fixedBlocks.join('\n\n')),
      staticAnchorText: PAUSED_NOTICE_TEXT,
      dynamicText: '',
      scene,
      consumedPillIds: [],
      mentionedThreadIds: [],
      usedChars: 0,
      affectCount: 0,
      includedKeys: [],
      nudgeShown: false,
      driftShown: false,
      renderedFactCount: 0,
      coveredFactCount: 0,
      coveredFactIds: [],
      factDiagnostics: null
    };
  }

  const getScoresDetailed = (items, getFields, stage = 'generic') => {
    const scores = new Map();
    const details = new Map();
    if (!queryText || !Array.isArray(items) || items.length === 0) {
      if (Array.isArray(items)) {
        for (const item of items) {
          scores.set(item, 0);
          details.set(item, { lex: 0, sem: null, fused: 0, channel: 'no_query', vectorCached: false });
        }
      }
      return { scores, details };
    }
    if (typeof scoreItemsDetailed === 'function') {
      return scoreItemsDetailed(items, getFields, queryText, { stage, collector: diagnosticsCollector });
    }
    if (typeof scoreItems === 'function') {
      const sMap = scoreItems(items, getFields, queryText, { stage, collector: diagnosticsCollector });
      for (const item of items) {
        const sc = sMap.get(item) || 0;
        scores.set(item, sc);
        details.set(item, { lex: sc, sem: null, fused: sc, channel: 'custom_scorer', vectorCached: false });
      }
      return { scores, details };
    }
    for (const item of items) {
      const { text = '', cue = '' } = getFields(item) || {};
      const lex = scoreTextRelevance(queryText, text, cue);
      scores.set(item, lex);
      details.set(item, { lex, sem: null, fused: lex, channel: 'lexical_only', vectorCached: false });
    }
    return { scores, details };
  };

  const getScores = (items, getFields, stage = 'generic') => getScoresDetailed(items, getFields, stage).scores;

  const dynamicBlocks = [];
  let affectCount = 0;
  let mentionedThreadIds = [];

  // Pre-score experiences so genuinely relevant learned habits can reserve a compact slot
  // inside the 1100-char dynamic budget instead of being starved by earlier blocks (TimeGrain 1.1).
  const STRONG_EXP_SCORE = 0.40;
  const hasExpQuery = Boolean(String(queryText || '').trim());
  const expScores = getScores(experiences, (e) => ({
    text: `${e.trigger_cue || ''} ${e.behavior_guidance || ''}`,
    cue: e.trigger_cue || ''
  }), 'experiences');
  const filteredExp = experiences
    .map((e) => ({ e, score: expScores.get(e) || 0 }))
    .filter(({ e, score }) => {
      if (hasExpQuery && score < 0.18) {
        return false;
      }
      return !e.scene || e.scene === 'global' || e.scene === 'all' || e.scene === scene || score >= 0.35;
    });
  const hasRelevantExp = filteredExp.some((x) => x.score >= 0.18);
  const rankedExp = filteredExp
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
    .slice(0, 2);
  const matchingExp = rankedExp.map((x) => x.e);
  const expLines = matchingExp.map((e) => {
    const cue = e.trigger_cue ? `${e.trigger_cue}时：` : '';
    const trialTag = e.status === 'trial' ? '（还在试）' : '';
    return `· ${cue}${e.behavior_guidance}${trialTag}`;
  });
  const hasStrongExp = hasExpQuery && rankedExp.length > 0 && rankedExp[0].score >= STRONG_EXP_SCORE;

  // 1. Affect (active + echo; softly compacted to top 2 lines when a strongly relevant habit needs room)
  const affectProj = projectAffects(affects, now);
  affectCount = affectProj.count;
  const affectLines = hasStrongExp
    ? formatAffectLines(affectProj, { maxActive: 2, maxEcho: affectProj.active.length === 0 ? 1 : 0, includeMixedNote: false })
    : formatAffectLines(affectProj);
  if (affectLines.length > 0) {
    dynamicBlocks.push({
      key: 'affect',
      header: '【此刻心境】',
      lines: affectLines,
      text: '【此刻心境】\n' + affectLines.join('\n')
    });
  }

  // 2. Open threads (up to 3 normally, compacted to top 1 when a strongly relevant habit needs room)
  let rankedThreads = threads;
  if (queryText && threads.length > 1) {
    const threadScores = getScores(threads, (t) => ({
      text: `${t.title || ''} ${t.summary || ''}`,
      cue: t.title || ''
    }), 'threads');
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
  const visibleThreads = rankedThreads.slice(0, hasStrongExp ? 1 : 3);
  if (visibleThreads.length > 0) {
    const threadLines = visibleThreads.map(formatThreadLine);
    dynamicBlocks.push({
      key: 'threads',
      header: '【还惦记着的事】',
      lines: threadLines,
      threadIds: visibleThreads.map((t) => t.id),
      text: '【还惦记着的事】\n' + threadLines.join('\n')
    });
  }

  // 2.5 Upcoming milestones (rare meaningful dates)
  if (milestones.length > 0) {
    const msLines = milestones.slice(0, 3).map((m) => {
      const when = m.daysUntil === 0
        ? '就是今天'
        : m.daysUntil === -1
          ? '昨天刚过'
          : `还有 ${m.daysUntil} 天`;
      return `· ${m.title}（${m.event_date}，${when}）${m.note ? `：${m.note}` : ''}`;
    });
    dynamicBlocks.push({
      key: 'milestones',
      header: '【临近的日子】',
      lines: msLines,
      text: '【临近的日子】\n' + msLines.join('\n')
    });
  }

  // 3. User facts & preferences + anti-resurrection notes (P17 view, co-recall, compact multi-value, noise suppression)
  const factSelection = selectAndFormatFactsForContext({
    facts,
    staleConflicts,
    queryText,
    scene,
    ragContext,
    maxEntries: 6,
    maxPoolEntries: 12,
    isSingletonPreferenceKey,
    scoreFacts: (views) => getScoresDetailed(
      views,
      (v) => ({ text: v.searchText, cue: v.cueText }),
      'facts'
    )
  });
  const factEntries = factSelection.lineEntries;
  if (factEntries.length > 0) {
    // Default block text caps rendered fact lines to maxFactEntries while budget fitter can backfill shorter candidates from pool
    const defaultLines = [];
    let defaultFactCount = 0;
    for (const e of factEntries) {
      if (e.isFact && defaultFactCount >= factSelection.maxFactEntries) continue;
      defaultLines.push(e.text);
      if (e.isFact) defaultFactCount += 1;
    }
    dynamicBlocks.push({
      key: 'facts',
      header: '【关于对方】',
      lines: factEntries.map((e) => e.text),
      lineMeta: factEntries,
      maxFactEntries: factSelection.maxFactEntries,
      text: '【关于对方】\n' + defaultLines.join('\n')
    });
  }

  // 4. Experiences (whole-line partial fitting + reserved slot for strongly relevant match)
  if (expLines.length > 0) {
    dynamicBlocks.push({
      key: 'experiences',
      header: '【近期沉淀的习惯】',
      lines: expLines,
      text: '【近期沉淀的习惯】\n' + expLines.join('\n')
    });
  }

  // 5. Personal interests (only in casual scene, max 1, semantic boost with baseline fallback)
  if (scene === 'casual' && interests.length > 0) {
    let item = interests[0];
    if (queryText && interests.length > 1) {
      const interestScores = getScores(interests, (i) => ({
        text: `${i.topic || ''} ${i.progress_note || ''} ${i.next_step || ''}`,
        cue: i.topic || ''
      }), 'interests');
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

  // 5.1 Read-only historical recall of paused interests (never reactivates or schedules)
  if (queryText && Array.isArray(pausedInterests) && pausedInterests.length > 0) {
    const pausedScores = getScores(pausedInterests, (i) => ({
      text: `${i.topic || ''} ${i.question || ''} ${i.progress_note || ''}`,
      cue: i.topic || ''
    }), 'paused_interests');
    const bestPaused = pausedInterests
      .map((i, idx) => ({ i, idx, score: pausedScores.get(i) || 0 }))
      .filter((x) => x.score >= 0.28)
      .sort((a, b) => {
        if (Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
        return a.idx - b.idx;
      })[0];
    if (bestPaused) {
      const pItem = bestPaused.i;
      const progress = pItem.progress_note ? `——${pItem.progress_note}` : '';
      dynamicBlocks.push({
        key: 'paused_interests',
        text: `【曾搁置的旧兴趣（仅作历史回忆，当前仍处于暂停状态）】\n· ${pItem.topic}${progress}（未恢复活跃，勿自动安排探索）`
      });
    }
  }

  // 5.2 Lightweight reminder of existing bookmarks in casual scene (prevents duplicate continuation spam)
  if (scene === 'casual' && Array.isArray(pendingContinuations) && pendingContinuations.length > 0) {
    const bookmarkText = pendingContinuations
      .slice(0, 3)
      .map((c) => `「${c.topic}」`)
      .join('、');
    dynamicBlocks.push({
      key: 'bookmarks',
      text: `【留给稍后的小书签（${pendingContinuations.length}/3）】\n· ${bookmarkText}（同话题可续更新，无关新念头可并存）`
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
  let fittedFactEntries = [];
  const skippedFactEntries = [];
  let usedChars = 0;

  // Reserve space for the top strongly-relevant experience line so earlier blocks never starve it.
  const firstExpBlockCost = hasStrongExp && expLines.length > 0
    ? 2 + charLength(`【近期沉淀的习惯】\n${expLines[0]}`)
    : 0;
  let reservedExpChars = (budget > 0 && firstExpBlockCost > 0 && budget >= firstExpBlockCost + 240)
    ? firstExpBlockCost
    : 0;

  for (const block of dynamicBlocks) {
    if (block.key === 'experiences') reservedExpChars = 0;
    const effectiveBudget = budget > 0 ? Math.max(0, budget - reservedExpChars) : 0;
    const sepCost = kept.length > 0 ? 2 : 0;
    const cost = charLength(block.text) + sepCost;

    // Facts block always uses whole-line budget fitting + short-candidate backfill (P17.5 / A61)
    if (block.key === 'facts' && Array.isArray(block.lineMeta) && block.header) {
      const remaining = budget > 0 ? (effectiveBudget - usedChars - sepCost) : Infinity;
      let acc = charLength(block.header);
      const fittedLines = [];
      let fittedFacts = 0;
      const cap = block.maxFactEntries || 6;

      for (let i = 0; i < block.lineMeta.length; i++) {
        const entry = block.lineMeta[i];
        if (entry.isFact && fittedFacts >= cap) {
          skippedFactEntries.push({ entry, reason: 'entry_limit' });
          continue;
        }
        const lineCost = 1 + charLength(entry.text);
        if (acc + lineCost > remaining) {
          skippedFactEntries.push({ entry, reason: 'budget_exceeded' });
          continue;
        }
        fittedLines.push(entry.text);
        fittedFactEntries.push(entry);
        acc += lineCost;
        if (entry.isFact) fittedFacts += 1;
      }

      if (fittedLines.length > 0) {
        const blockText = `${block.header}\n${fittedLines.join('\n')}`;
        kept.push(blockText);
        includedKeys.push(block.key);
        usedChars += sepCost + charLength(blockText);
      }
      continue;
    }

    if (budget > 0 && usedChars + cost > effectiveBudget) {
      if (Array.isArray(block.lines) && block.header) {
        const remaining = effectiveBudget - usedChars - sepCost;
        let acc = charLength(block.header);
        const fitted = [];
        const keptThreadIds = [];
        for (let i = 0; i < block.lines.length; i++) {
          const line = block.lines[i];
          const lineCost = 1 + charLength(line);
          if (acc + lineCost > remaining) continue;
          fitted.push(line);
          if (block.threadIds && block.threadIds[i]) keptThreadIds.push(block.threadIds[i]);
          acc += lineCost;
        }
        if (fitted.length > 0) {
          const partialText = `${block.header}\n${fitted.join('\n')}`;
          kept.push(partialText);
          includedKeys.push(block.key);
          usedChars += sepCost + charLength(partialText);
          if (keptThreadIds.length > 0) mentionedThreadIds = keptThreadIds;
        }
      }
      continue;
    }
    kept.push(block.text);
    includedKeys.push(block.key);
    usedChars += cost;
    if (block.threadIds) mentionedThreadIds = block.threadIds;
  }

  const factDiagnostics = finalizeFactDiagnostics(
    factSelection.records,
    fittedFactEntries,
    skippedFactEntries
  );

  const dynamicBlocksJoined = [...fixedBlocks, ...kept].join('\n\n');
  const dynamicText = dynamicBlocksJoined ? sanitizeSlotLiterals(dynamicBlocksJoined) : '';
  const allBlocks = [...fixedBlocks, ...kept];
  if (includeToolHint) {
    allBlocks.push(STATIC_TOOL_HINT);
  }

  return {
    text: sanitizeSlotLiterals(allBlocks.join('\n\n')),
    staticAnchorText: includeToolHint ? STATIC_TOOL_HINT : '',
    dynamicText,
    scene,
    consumedPillIds: selectedPills.map((p) => p.id),
    mentionedThreadIds,
    usedChars,
    affectCount,
    includedKeys,
    nudgeShown: includedKeys.includes('nudge'),
    driftShown: includedKeys.includes('drift'),
    renderedFactCount: factDiagnostics.renderedFactCount,
    coveredFactCount: factDiagnostics.coveredFactCount,
    coveredFactIds: factDiagnostics.coveredFactIds,
    factDiagnostics
  };
}

module.exports = {
  STATIC_TOOL_HINT,
  PAUSED_NOTICE_TEXT,
  detectScene,
  renderSoulContext
};
