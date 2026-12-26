'use strict';

const HOUR_MS = 3600000;
const MAX_HALF_LIFE_MS = 30 * 24 * HOUR_MS;
const DEFAULT_HALF_LIFE_HOURS = 6;
const DEFAULT_RESIDUAL_RESOLVED = 0.2;

// [canonicalKind, chineseLabel, valence, arousal, defaultHalfLifeHours]
const EMOTION_DEFS = Object.freeze([
  ['joy', '开心', 1, 0.70, 3],
  ['delight', '雀跃', 1, 0.85, 2],
  ['warmth', '温暖', 1, 0.30, 8],
  ['relief', '安心', 1, 0.22, 5],
  ['satisfaction', '满足', 1, 0.35, 6],
  ['pride', '自豪', 1, 0.60, 4],
  ['admiration', '欣赏', 1, 0.50, 5],
  ['gratitude', '感激', 1, 0.38, 6],
  ['hope', '期待', 1, 0.55, 6],
  ['curiosity', '好奇', 1, 0.63, 4],
  ['surprise', '惊讶', 0, 0.85, 0.5],
  ['embarrassment', '害羞', -0.2, 0.56, 1],
  ['concern', '牵挂', -1, 0.49, 8],
  ['sadness', '难过', -1, 0.22, 6],
  ['disappointment', '失落', -1, 0.35, 4],
  ['frustration', '挫败', -1, 0.72, 3],
  ['irritation', '烦躁', -1, 0.70, 2],
  ['anger', '生气', -1, 0.85, 1.5],
  ['regret', '懊恼', -1, 0.32, 4],
  ['uncertainty', '拿不准', 0, 0.34, 3],
  // Fine-grained literary & affective roots
  ['amusement', '好笑', 0.85, 0.62, 2.5],
  ['resonance', '共鸣', 0.82, 0.68, 5],
  ['clarity', '澄明', 0.65, 0.56, 5],
  ['serenity', '沉静', 0.55, 0.24, 7],
  ['focus', '专注', 0.38, 0.54, 4],
  ['vigor', '酣畅', 0.92, 0.78, 3.5],
  ['tension', '焦灼', -0.75, 0.74, 3.5],
  ['vigilance', '警醒', -0.22, 0.66, 4.5],
  ['sting', '刺痛', -0.82, 0.66, 4],
  ['heaviness', '沉重', -0.68, 0.30, 6]
]);

const BY_KIND = Object.freeze(Object.fromEntries(EMOTION_DEFS.map((d) => [d[0], d])));
const ALIAS_TO_KIND = Object.freeze({
  开心: 'joy', 快乐: 'joy', 喜悦: 'joy', 高兴: 'joy', 欢喜: 'joy', 欢快: 'joy', 欣喜: 'joy', 欣悦: 'joy',
  欢欣: 'joy', 欢愉: 'joy', 愉悦: 'joy', 愉快: 'joy', 喜滋滋: 'joy', 乐滋滋: 'joy', 乐呵: 'joy',
  心花怒放: 'joy', 眉开眼笑: 'joy',

  雀跃: 'delight', 兴奋: 'delight', 激动: 'delight', 跃跃欲试: 'delight', 摩拳擦掌: 'delight',
  带劲: 'delight', 劲头: 'delight', 兴头: 'delight', 过瘾: 'delight', 畅快: 'delight', 痛快: 'delight',
  亢奋: 'delight', 兴高采烈: 'delight', 心潮澎湃: 'delight', 热血沸腾: 'delight',

  酣畅淋漓: 'vigor', 酣畅: 'vigor', 神清气爽: 'vigor', 精神抖擞: 'vigor', 痛快淋漓: 'vigor',
  清爽: 'vigor', 轻快: 'vigor', 干劲: 'vigor', 振奋: 'vigor', 昂扬: 'vigor', 热血: 'vigor', 淋漓: 'vigor',

  忍俊不禁: 'amusement', 哭笑不得: 'amusement', 好笑: 'amusement', 莞尔: 'amusement', 噗嗤: 'amusement',
  逗乐: 'amusement', 想笑: 'amusement', 俏皮: 'amusement', 狡黠: 'amusement', 调皮: 'amusement',

  暖意融融: 'warmth', 暖融融: 'warmth', 暖乎乎: 'warmth', 暖洋洋: 'warmth', 甜丝丝: 'warmth',
  甜滋滋: 'warmth', 心头一暖: 'warmth', 温暖: 'warmth', 温柔: 'warmth', 暖意: 'warmth',
  暖心: 'warmth', 暖流: 'warmth', 温润: 'warmth', 温热: 'warmth', 心软: 'warmth',
  亲昵: 'warmth', 熨帖: 'warmth', 甜蜜: 'warmth', 柔情: 'warmth', 温存: 'warmth', 暖: 'warmth', 甜: 'warmth',

  心服口服: 'admiration', 五体投地: 'admiration', 欣赏: 'admiration', 佩服: 'admiration', 钦佩: 'admiration',
  惊艳: 'admiration', 折服: 'admiration', 叹服: 'admiration', 赞叹: 'admiration', 赞赏: 'admiration', 仰慕: 'admiration',

  如释重负: 'relief', 石头落地: 'relief', 松了口气: 'relief', 放下心: 'relief', 踏实: 'relief',
  安心: 'relief', 释然: 'relief', 释怀: 'relief', 坦然: 'relief', 坦荡: 'relief', 心安: 'relief',
  笃定: 'relief', 定心: 'relief', 松快: 'relief', 心服: 'relief', 服气: 'relief', 落定: 'relief',
  庆幸: 'relief', 宽心: 'relief', 松弛: 'relief', 豁达: 'relief',

  踏实感: 'satisfaction', 完整感: 'satisfaction', 满足: 'satisfaction', 舒心: 'satisfaction', 惬意: 'satisfaction',
  称心: 'satisfaction', 欣慰: 'satisfaction', 圆满: 'satisfaction', 美滋滋: 'satisfaction', 飘飘然: 'satisfaction',
  舒坦: 'satisfaction', 受用: 'satisfaction', 充实: 'satisfaction', 丰盈: 'satisfaction', 知足: 'satisfaction',
  尽兴: 'satisfaction', 顺心: 'satisfaction',

  厚度感: 'serenity', 沉静: 'serenity', 沉稳: 'serenity', 安静: 'serenity', 宁静: 'serenity',
  平静: 'serenity', 静谧: 'serenity', 澄澈: 'serenity', 安稳: 'serenity', 平和: 'serenity',
  从容: 'serenity', 淡定: 'serenity', 厚重: 'serenity',

  如梦初醒: 'clarity', 醍醐灌顶: 'clarity', 豁然开朗: 'clarity', 恍然大悟: 'clarity', 清醒: 'clarity',
  清亮: 'clarity', 清朗: 'clarity', 通透: 'clarity', 勘破: 'clarity', 明朗: 'clarity', 顿悟: 'clarity', 澄明: 'clarity',

  同构确认: 'resonance', 被穿透: 'resonance', 被击中: 'resonance', 共鸣: 'resonance', 共振: 'resonance',
  共震: 'resonance', 同频: 'resonance', 触动: 'resonance', 悸动: 'resonance', 心颤: 'resonance',
  震颤: 'resonance', 战栗: 'resonance', 震撼: 'resonance', 震动: 'resonance',

  全神贯注: 'focus', 心无旁骛: 'focus', 专注: 'focus', 投入: 'focus', 沉浸: 'focus',
  潜心: 'focus', 凝神: 'focus', 钻研: 'focus', 认真: 'focus',

  扬眉吐气: 'pride', 成就感: 'pride', 小得意: 'pride', 自豪: 'pride', 骄傲: 'pride',
  得意: 'pride', 争气: 'pride', 长脸: 'pride', 有底气: 'pride',

  心怀感激: 'gratitude', 感激: 'gratitude', 感动: 'gratitude', 感谢: 'gratitude', 感恩: 'gratitude',
  领情: 'gratitude', 窝心: 'gratitude', 珍惜: 'gratitude', 珍重: 'gratitude',

  满怀期待: 'hope', 期待: 'hope', 期盼: 'hope', 期许: 'hope', 盼着: 'hope',
  盼望: 'hope', 憧憬: 'hope', 向往: 'hope', 盼头: 'hope', 希冀: 'hope',

  饶有兴致: 'curiosity', 兴致勃勃: 'curiosity', 兴致盎然: 'curiosity', 感兴趣: 'curiosity', 探究欲: 'curiosity',
  创作欲: 'curiosity', 求知欲: 'curiosity', 好奇: 'curiosity', 兴致: 'curiosity', 兴味: 'curiosity',
  着迷: 'curiosity', 入迷: 'curiosity', 新奇: 'curiosity', 点醒: 'curiosity',

  猝不及防: 'surprise', 惊讶: 'surprise', 意外: 'surprise', 吃惊: 'surprise', 愕然: 'surprise',
  诧异: 'surprise', 惊奇: 'surprise', 怔住: 'surprise', 愣住: 'surprise', 呆住: 'surprise',

  不好意思: 'embarrassment', 耳根发烫: 'embarrassment', 耳根发热: 'embarrassment', 无地自容: 'embarrassment',
  难为情: 'embarrassment', 臊得慌: 'embarrassment', 害羞: 'embarrassment', 窘迫: 'embarrassment',
  羞窘: 'embarrassment', 羞赧: 'embarrassment', 羞涩: 'embarrassment', 羞怯: 'embarrassment',
  汗颜: 'embarrassment', 惭愧: 'embarrassment', 赧然: 'embarrassment', 尴尬: 'embarrassment',
  局促: 'embarrassment', 脸热: 'embarrassment', 脸红: 'embarrassment', 脸烫: 'embarrassment',
  耳热: 'embarrassment', 心虚: 'embarrassment', 讪讪: 'embarrassment', 被否: 'embarrassment',

  牵肠挂肚: 'concern', 不放心: 'concern', 舍不得: 'concern', 放不下: 'concern', 担心: 'concern',
  担忧: 'concern', 牵挂: 'concern', 心疼: 'concern', 揪心: 'concern', 惦记: 'concern',
  挂念: 'concern', 挂心: 'concern', 记挂: 'concern', 悬心: 'concern', 思念: 'concern',
  想念: 'concern', 怀念: 'concern', 眷恋: 'concern', 怜惜: 'concern', 不忍: 'concern',

  坐立不安: 'tension', 隐隐不安: 'tension', 焦灼: 'tension', 焦虑: 'tension', 着急: 'tension',
  心急: 'tension', 紧绷: 'tension', 紧张: 'tension', 忐忑: 'tension', 不安: 'tension',
  惶恐: 'tension', 慌乱: 'tension', 急迫: 'tension', 悬着: 'tension',

  严阵以待: 'vigilance', 警醒: 'vigilance', 警惕: 'vigilance', 凛然: 'vigilance', 审慎: 'vigilance',
  谨慎: 'vigilance', 留神: 'vigilance', 戒备: 'vigilance', 敬畏: 'vigilance', 肃然: 'vigilance',

  刺痛: 'sting', 扎心: 'sting', 阵痛: 'sting', 灼痛: 'sting', 揪紧: 'sting', 心惊: 'sting', 咯噔: 'sting',

  沉重: 'heaviness', 压抑: 'heaviness', 滞重: 'heaviness', 疲惫: 'heaviness', 倦怠: 'heaviness',
  困倦: 'heaviness', 乏力: 'heaviness', 心累: 'heaviness', 惆怅: 'heaviness', 唏嘘: 'heaviness', 感慨: 'heaviness',

  难过: 'sadness', 伤心: 'sadness', 哀伤: 'sadness', 悲伤: 'sadness', 难受: 'sadness',
  心酸: 'sadness', 鼻酸: 'sadness', 酸楚: 'sadness', 苦涩: 'sadness', 怅然: 'sadness',
  落寞: 'sadness', 孤单: 'sadness', 寂寥: 'sadness', 黯然: 'sadness', 低落: 'sadness',

  不是滋味: 'disappointment', 委屈巴巴: 'disappointment', 酸溜溜: 'disappointment', 空落落: 'disappointment',
  失落: 'disappointment', 失望: 'disappointment', 遗憾: 'disappointment', 惋惜: 'disappointment',
  怅惘: 'disappointment', 吃味: 'disappointment', 吃醋: 'disappointment', 小酸: 'disappointment',
  别扭: 'disappointment', 落空: 'disappointment', 扫兴: 'disappointment',

  挫败: 'frustration', 受挫: 'frustration', 委屈: 'frustration', 无力: 'frustration', 憋屈: 'frustration',
  憋闷: 'frustration', 窝火: 'frustration', 不甘: 'frustration', 泄气: 'frustration', 抓狂: 'frustration',
  崩溃: 'frustration', 苦恼: 'frustration',

  有点烦: 'irritation', 烦躁: 'irritation', 焦躁: 'irritation', 郁闷: 'irritation', 烦闷: 'irritation',
  心烦: 'irritation', 厌烦: 'irritation', 头疼: 'irritation', 头大: 'irritation',

  生气: 'anger', 恼火: 'anger', 愤怒: 'anger', 气愤: 'anger', 愤慨: 'anger', 火大: 'anger', 气恼: 'anger',

  懊恼: 'regret', 懊悔: 'regret', 后悔: 'regret', 悔恨: 'regret', 愧疚: 'regret',
  愧意: 'regret', 内疚: 'regret', 负疚: 'regret', 自责: 'regret', 歉疚: 'regret', 抱歉: 'regret',

  举棋不定: 'uncertainty', 忐忑不定: 'uncertainty', 悬而未决: 'uncertainty', 不确定: 'uncertainty',
  拿不准: 'uncertainty', 犯嘀咕: 'uncertainty', 犹豫: 'uncertainty', 恍惚: 'uncertainty',
  打鼓: 'uncertainty', 纠结: 'uncertainty', 迷茫: 'uncertainty', 困惑: 'uncertainty',
  茫然: 'uncertainty', 踌躇: 'uncertainty', 等待: 'uncertainty'
});

const SORTED_ALIASES = Object.freeze(
  Object.entries(ALIAS_TO_KIND).sort((a, b) => b[0].length - a[0].length)
);
const DE_GUARD_WORDS = ['得意', '舍不得', '懂得', '值得', '哭笑不得', '求不得'];
const ASTROLABE_PALETTE = Object.freeze(['#f59e0b', '#38bdf8', '#fb7185', '#34d399', '#a78bfa', '#f97316']);

const LEVELS = Object.freeze({ slight: 0.25, moderate: 0.55, strong: 0.85 });

function clamp01(value, fallback = 0.5) {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (Object.hasOwn(LEVELS, trimmed)) return LEVELS[trimmed];
    const num = Number(trimmed);
    if (Number.isFinite(num)) value = num;
    else return fallback;
  }
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function clampValence(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(-1, Math.min(1, num));
}

function round2(value) {
  return Number(Number(value).toFixed(2));
}

function scanMoodRoots(segment) {
  const text = String(segment || '');
  if (!text) return [];
  const used = new Array(text.length).fill(false);
  const matches = [];
  for (const [alias, kind] of SORTED_ALIASES) {
    let from = 0;
    while (from <= text.length - alias.length) {
      const idx = text.indexOf(alias, from);
      if (idx === -1) break;
      let overlaps = false;
      for (let i = idx; i < idx + alias.length; i++) {
        if (used[i]) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        for (let i = idx; i < idx + alias.length; i++) used[i] = true;
        matches.push({ pos: idx, def: BY_KIND[kind] });
      }
      from = idx + 1;
    }
  }
  matches.sort((a, b) => a.pos - b.pos);
  if (matches.length > 1 && matches.some((m) => m.def[0] !== 'uncertainty')) {
    return matches.filter((m) => m.def[0] !== 'uncertainty');
  }
  return matches;
}

function blendMatches(matches) {
  if (!matches || matches.length === 0) return null;
  const deduped = [];
  const seen = new Set();
  for (const m of matches) {
    const kind = m.def[0];
    if (seen.has(kind)) continue;
    seen.add(kind);
    deduped.push(m.def);
  }
  const primary = deduped[deduped.length - 1];
  if (deduped.length === 1) {
    return {
      kind: primary[0],
      label: primary[1],
      valence: primary[2],
      arousal: primary[3],
      defaultHours: primary[4]
    };
  }
  const sumV = deduped.reduce((s, d) => s + d[2], 0);
  const sumA = deduped.reduce((s, d) => s + d[3], 0);
  const sumH = deduped.reduce((s, d) => s + d[4], 0);
  return {
    kind: primary[0],
    label: primary[1],
    valence: round2(sumV / deduped.length),
    arousal: round2(sumA / deduped.length),
    defaultHours: round2(sumH / deduped.length)
  };
}

function findSplitDeIndex(text) {
  let idx = text.lastIndexOf('得');
  while (idx > 0 && idx < text.length - 1) {
    const guarded = DE_GUARD_WORDS.some((w) => {
      let from = 0;
      while (from <= text.length - w.length) {
        const wi = text.indexOf(w, from);
        if (wi === -1) break;
        if (idx >= wi && idx < wi + w.length) return true;
        from = wi + 1;
      }
      return false;
    });
    if (!guarded) return idx;
    idx = text.lastIndexOf('得', idx - 1);
  }
  return -1;
}

function resolveSegmentMeta(label) {
  const lower = label.toLowerCase();
  if (Object.hasOwn(BY_KIND, lower)) {
    const d = BY_KIND[lower];
    return { kind: d[0], label: d[1], valence: d[2], arousal: d[3], defaultHours: d[4], exactKind: true };
  }
  if (Object.hasOwn(ALIAS_TO_KIND, label)) {
    const d = BY_KIND[ALIAS_TO_KIND[label]];
    return { kind: d[0], label: d[1], valence: d[2], arousal: d[3], defaultHours: d[4], exactKind: false };
  }

  // Attributive '的' head check first so causal prefixes don't hijack head emotion
  if (label.includes('的')) {
    const head = label.slice(label.lastIndexOf('的') + 1).trim();
    if (head) {
      const headMatches = scanMoodRoots(head);
      if (headMatches.length > 0) {
        return { ...blendMatches(headMatches), exactKind: false };
      }
    }
  }

  // Complement '得' split (skipping lexicalized words like 得意 / 舍不得 / 哭笑不得)
  const deIdx = findSplitDeIndex(label);
  if (deIdx > 0) {
    const right = label.slice(deIdx + 1).trim();
    const rightMatches = scanMoodRoots(right);
    if (rightMatches.length > 0) {
      return { ...blendMatches(rightMatches), exactKind: false };
    }
  }

  // Adversative clause (但 / 却 / 不过 / 然而): weight right side 75% / left side 25%
  const advMatch = label.match(/^(.*?)(?:但|却|不过|然而)(.+)$/);
  if (advMatch) {
    const leftRes = blendMatches(scanMoodRoots(advMatch[1]));
    const rightRes = blendMatches(scanMoodRoots(advMatch[2]));
    if (rightRes && leftRes) {
      return {
        kind: rightRes.kind,
        label: rightRes.label,
        valence: round2(0.25 * leftRes.valence + 0.75 * rightRes.valence),
        arousal: round2(0.25 * leftRes.arousal + 0.75 * rightRes.arousal),
        defaultHours: rightRes.defaultHours,
        exactKind: false
      };
    }
    if (rightRes) return { ...rightRes, exactKind: false };
  }

  const allMatches = scanMoodRoots(label);
  if (allMatches.length > 0) {
    return { ...blendMatches(allMatches), exactKind: false };
  }
  return null;
}

/**
 * Accept any natural Chinese or English mood expression.
 * Known words get tuned valence/arousal/half-life; compound phrases blend roots;
 * explicit LLM-provided valence/arousal override lexical guesses.
 */
function resolveEmotionMeta(rawMood, customHalfLifeHours, explicitCoords = null) {
  const cleaned = String(rawMood ?? '').trim();
  const label = cleaned || '平静';

  const resolved = resolveSegmentMeta(label);
  const kind = resolved ? resolved.kind : 'custom';
  const moodLabel = resolved && resolved.exactKind ? resolved.label : label;

  let valence = resolved ? resolved.valence : 0;
  let arousal = resolved ? resolved.arousal : 0.4;
  if (explicitCoords && typeof explicitCoords === 'object') {
    const ev = explicitCoords.valence;
    const ea = explicitCoords.arousal;
    if (ev !== undefined && ev !== null && ev !== '' && Number.isFinite(Number(ev))) {
      valence = round2(clampValence(ev, valence));
    }
    if (ea !== undefined && ea !== null && ea !== '' && Number.isFinite(Number(ea))) {
      arousal = round2(clamp01(Number(ea), arousal));
    }
  }
  const defaultHours = resolved ? resolved.defaultHours : DEFAULT_HALF_LIFE_HOURS;

  const hours = Number.isFinite(Number(customHalfLifeHours)) && Number(customHalfLifeHours) > 0
    ? Number(customHalfLifeHours)
    : defaultHours;
  const halfLifeMs = Math.max(60000, Math.min(MAX_HALF_LIFE_MS, Math.round(hours * HOUR_MS)));

  return { kind, moodLabel, valence, arousal, halfLifeMs };
}

/**
 * Re-infer coordinates for legacy unmapped `custom` rows (0, 0.4) or old first-substring compound rows.
 */
function inferAffectCoords(label, rawValence, rawArousal, rawKind) {
  const rv = Number(rawValence);
  const ra = Number(rawArousal);
  const hasVal = rawValence !== undefined && rawValence !== null && rawValence !== '' && Number.isFinite(rv);
  const hasAro = rawArousal !== undefined && rawArousal !== null && rawArousal !== '' && Number.isFinite(ra);
  const isLegacyCustom = (!rawKind || rawKind === 'custom') && (!hasVal || (rv === 0 && (!hasAro || Math.abs(ra - 0.4) < 0.02)));
  const kindDef = rawKind && Object.hasOwn(BY_KIND, rawKind) ? BY_KIND[rawKind] : null;
  const isCompoundDefault = Boolean(
    kindDef && hasVal && hasAro && /[的又与但却得]/.test(String(label || '')) &&
    Math.abs(rv - kindDef[2]) < 0.01 && Math.abs(ra - kindDef[3]) < 0.01
  );

  if (isLegacyCustom || isCompoundDefault || !hasVal || !hasAro) {
    const meta = resolveEmotionMeta(label);
    if (meta.kind !== 'custom') {
      return { kind: meta.kind, valence: meta.valence, arousal: meta.arousal };
    }
  }
  return {
    kind: rawKind || 'custom',
    valence: hasVal ? clampValence(rv, 0) : 0,
    arousal: hasAro ? clamp01(ra, 0.4) : 0.4
  };
}

/**
 * Absolute-time exponential half-life decay with resolution residual.
 * Repeated reads never double-decay because calculation always derives from startedAt.
 */
function intensityAt(record, now) {
  if (!record || record.status === 'archived') return 0;
  const startedAt = Number(record.started_at ?? record.startedAt);
  const halfLifeMs = Number(record.half_life_ms ?? record.halfLifeMs);
  const initial = clamp01(record.initial_strength ?? record.initialStrength, 0);
  if (!Number.isFinite(startedAt) || !Number.isFinite(halfLifeMs) || halfLifeMs <= 0) return 0;
  if (!Number.isFinite(now) || now < startedAt) return initial;

  const base = initial * Math.pow(2, -(now - startedAt) / halfLifeMs);
  if (record.status === 'active') return base;

  const resolvedAt = Number(record.resolved_at ?? record.resolvedAt);
  const residual = clamp01(record.residual_factor ?? record.residualFactor, DEFAULT_RESIDUAL_RESOLVED);
  if (!Number.isFinite(resolvedAt) || now < resolvedAt) return base;
  return base * residual;
}

/**
 * Peak-preserving aggregation so many tiny events do not drown a major feeling.
 */
function combine(values) {
  if (!values.length) return 0;
  const ranked = values.slice().sort((a, b) => b - a);
  const peak = ranked[0];
  let secondary = 0;
  let weight = 0.5;
  for (let i = 1; i < ranked.length && weight > Number.EPSILON; i++) {
    secondary += ranked[i] * weight;
    weight *= 0.5;
  }
  return Math.min(1, peak + (1 - peak) * secondary);
}

/**
 * Classify live affect records into active (>=0.30) and echo/linger (0.10..0.30).
 * Records below 0.10 have naturally faded and are omitted.
 * Duplicate mood labels keep only the strongest live entry so stars never stack.
 */
function projectAffects(records, now) {
  const candidates = [];

  for (const item of records || []) {
    const intensity = intensityAt(item, now);
    if (intensity < 0.10) continue;
    const moodLabel = item.mood_label ?? item.moodLabel ?? item.kind;
    const coords = inferAffectCoords(moodLabel, item.valence, item.arousal, item.kind);
    candidates.push({
      id: item.id,
      kind: coords.kind,
      moodLabel,
      reason: (item.reason || '').trim(),
      threadId: item.thread_id ?? item.threadId ?? null,
      valence: coords.valence,
      arousal: coords.arousal,
      intensity,
      stage: intensity >= 0.30 ? 'active' : 'echo',
      status: item.status,
      startedAt: Number(item.started_at ?? item.startedAt) || null,
      updatedAt: Number(item.updated_at ?? item.updatedAt) || null,
      source: (item.conversation_id ?? item.conversationId) === 'reflector' ? 'reflector' : 'direct'
    });
  }

  const byStrength = (a, b) => b.intensity - a.intensity || String(a.id).localeCompare(String(b.id));
  candidates.sort(byStrength);

  const seenLabels = new Set();
  const visible = [];
  for (const entry of candidates) {
    const key = String(entry.moodLabel || '').trim().toLowerCase();
    if (key && seenLabels.has(key)) continue;
    if (key) seenLabels.add(key);
    visible.push(entry);
  }

  const active = visible.filter((x) => x.stage === 'active');
  const echo = visible.filter((x) => x.stage === 'echo');
  const positive = combine(visible.filter((x) => x.valence > 0).map((x) => x.intensity));
  const negative = combine(visible.filter((x) => x.valence < 0).map((x) => x.intensity));
  const mixed = positive >= 0.15 && negative >= 0.15;

  return { active, echo, positive, negative, mixed, count: visible.length };
}

/**
 * Shared top-K astrolabe projection for backend, AdminPanel, and VCPChat SideCard.
 */
function buildAstrolabeNodes(records, now = Date.now(), maxStars = 6) {
  const candidates = [];
  for (const row of records || []) {
    if (!row || row.status === 'archived') continue;
    const initAtNow = row.started_at !== undefined || row.startedAt !== undefined
      ? intensityAt(row, now)
      : clamp01(row.intensity ?? row.initial_strength ?? row.initialStrength, 0);
    if (initAtNow < 0.10) continue;
    const label = String(row.mood_label ?? row.moodLabel ?? row.kind ?? '心境').trim() || '心境';
    const coords = inferAffectCoords(label, row.valence, row.arousal, row.kind);
    const hlMs = Number(row.half_life_ms ?? row.halfLifeMs);
    const hlHours = Number.isFinite(hlMs) && hlMs > 0
      ? Math.max(0.5, hlMs / HOUR_MS)
      : Math.max(0.5, Number(row.halfLifeHours) || DEFAULT_HALF_LIFE_HOURS);
    candidates.push({
      id: row.id,
      kind: coords.kind,
      label,
      moodLabel: label,
      shortLabel: label.length > 5 ? `${label.slice(0, 5)}…` : label,
      reason: String(row.reason || '').trim(),
      initAtNow: Math.max(0, Math.min(1, initAtNow)),
      intensity: Math.max(0, Math.min(1, initAtNow)),
      halfLifeH: Number(hlHours.toFixed(1)),
      halfLifeHours: Number(hlHours.toFixed(1)),
      valence: coords.valence,
      arousal: coords.arousal,
      stage: initAtNow >= 0.30 ? 'active' : 'echo',
      status: row.status || (initAtNow >= 0.30 ? 'active' : 'resolved'),
      startedAt: Number(row.started_at ?? row.startedAt) || null,
      updatedAt: Number(row.updated_at ?? row.updatedAt) || null,
      source: (row.conversation_id ?? row.conversationId) === 'reflector' ? 'reflector' : 'direct'
    });
  }

  candidates.sort((a, b) => b.initAtNow - a.initAtNow || String(a.id).localeCompare(String(b.id)));
  const seen = new Set();
  const picked = [];
  for (const item of candidates) {
    const key = item.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(item);
    if (picked.length >= Math.max(1, maxStars)) break;
  }

  const angled = picked.map((item, idx) => {
    const vNorm = Math.abs(item.valence) >= 0.06 ? item.valence : (idx % 2 === 0 ? 0.28 : -0.28);
    return {
      ...item,
      color: ASTROLABE_PALETTE[idx % ASTROLABE_PALETTE.length],
      angle: Math.atan2(-(item.arousal - 0.5) * 1.18, vNorm)
    };
  });

  // Repulsion solver to avoid overlapping stars (>= 30 deg separation)
  const byAngle = angled.slice().sort((a, b) => a.angle - b.angle || String(a.id).localeCompare(String(b.id)));
  const minGap = (30 * Math.PI) / 180;
  for (let iter = 0; iter < 8; iter++) {
    for (let i = 0; i < byAngle.length; i++) {
      const cur = byAngle[i];
      const nxt = byAngle[(i + 1) % byAngle.length];
      let diff = nxt.angle - cur.angle;
      if (i === byAngle.length - 1) diff += Math.PI * 2;
      if (diff < minGap) {
        const push = (minGap - diff) * 0.5;
        cur.angle -= push;
        nxt.angle += push;
      }
    }
  }

  return angled;
}

/**
 * Read-only mood snapshot aligned with the top-6 astrolabe barycenter.
 */
function getMultimodalMoodSnapshot(records, now) {
  const proj = projectAffects(records, now);
  const visible = [...proj.active, ...proj.echo];
  const top = visible[0] || null;
  const focusPool = visible.slice(0, 6);
  const totalWeight = focusPool.reduce((sum, x) => sum + x.intensity, 0);
  const weightedValence = top && totalWeight > 0
    ? Number((focusPool.reduce((sum, x) => sum + x.valence * x.intensity, 0) / totalWeight).toFixed(2))
    : 0;
  const weightedArousal = top && totalWeight > 0
    ? Number((focusPool.reduce((sum, x) => sum + x.arousal * x.intensity, 0) / totalWeight).toFixed(2))
    : 0.3;
  const warmthHint = top
    ? weightedValence > 0.25
      ? 'warm'
      : weightedValence < -0.25
        ? 'soft_concerned'
        : 'calm'
    : 'neutral';
  return {
    dominantMood: top ? top.moodLabel : '平静',
    dominantKind: top ? top.kind : 'neutral',
    intensity: top ? Number(top.intensity.toFixed(2)) : 0,
    valence: weightedValence,
    arousal: weightedArousal,
    positive: Number(proj.positive.toFixed(2)),
    negative: Number(proj.negative.toFixed(2)),
    mixed: proj.mixed,
    warmthHint
  };
}

module.exports = {
  HOUR_MS,
  DEFAULT_HALF_LIFE_HOURS,
  DEFAULT_RESIDUAL_RESOLVED,
  EMOTION_DEFS,
  ASTROLABE_PALETTE,
  clamp01,
  resolveEmotionMeta,
  inferAffectCoords,
  intensityAt,
  combine,
  projectAffects,
  buildAstrolabeNodes,
  getMultimodalMoodSnapshot
};
