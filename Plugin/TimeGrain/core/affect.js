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
  ['heaviness', '沉重', -0.68, 0.30, 6],
  // P20 nuanced companion roots (existing 30 roots untouched)
  ['affection', '眷恋', 0.88, 0.42, 7],
  ['playful', '促狭', 0.78, 0.58, 2.5],
  ['trust', '信赖', 0.90, 0.28, 8],
  ['bittersweet', '百感交集', 0.12, 0.54, 5],
  ['reluctance', '不舍', -0.35, 0.44, 6],
  ['sheepish', '理亏', -0.18, 0.48, 2]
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
  茫然: 'uncertainty', 踌躇: 'uncertainty', 等待: 'uncertainty',

  // P20 companion aliases (zero overrides of existing entries)
  依恋: 'affection', 宠溺: 'affection', 粘人: 'affection', 心头柔软: 'affection', 亲爱: 'affection',
  促狭: 'playful', 小促狭: 'playful', 打趣: 'playful', 逗弄: 'playful', 坏笑: 'playful',
  信赖: 'trust', 被托底: 'trust', 归属感: 'trust', 托底: 'trust', 安心依赖: 'trust',
  百感交集: 'bittersweet', 悲喜交加: 'bittersweet', 喜极而泣: 'bittersweet', 五味杂陈: 'bittersweet',
  恋恋不舍: 'reluctance', 不舍: 'reluctance', 怅然不舍: 'reluctance', 依依不舍: 'reluctance',
  理亏: 'sheepish', 露怯: 'sheepish', 嘴硬: 'sheepish', 小理亏: 'sheepish', 心口发虚: 'sheepish'
});

const SORTED_ALIASES = Object.freeze(
  Object.entries(ALIAS_TO_KIND).sort((a, b) => b[0].length - a[0].length)
);
const DE_GUARD_WORDS = ['得意', '舍不得', '懂得', '值得', '哭笑不得', '求不得'];
const ASTROLABE_PALETTE = Object.freeze(['#f59e0b', '#38bdf8', '#fb7185', '#34d399', '#a78bfa', '#f97316']);
const WARM_PALETTE = Object.freeze(['#f59e0b', '#fb923c', '#fb7185', '#fbbf24', '#f97316']);
const COOL_PALETTE = Object.freeze(['#38bdf8', '#60a5fa', '#818cf8', '#94a3b8']);
const SHY_PALETTE = Object.freeze(['#f472b6', '#fb7185', '#fda4af']);
const NEUTRAL_PALETTE = Object.freeze(['#2dd4bf', '#5eead4']);
const SHY_KINDS = new Set(['embarrassment', 'sheepish']);

// P20.2 true 3D Z-axis: +Z = partner-facing / warmth / outward presence, -Z = inward / solitary / reflective craft
const KIND_Z_AXIS = Object.freeze({
  affection: 0.92, concern: 0.85, warmth: 0.82, trust: 0.78, reluctance: 0.76,
  gratitude: 0.74, playful: 0.68, pride: 0.64, delight: 0.62, admiration: 0.58,
  joy: 0.56, anger: 0.54, amusement: 0.52, vigor: 0.48, resonance: 0.46,
  hope: 0.44, bittersweet: 0.40,
  embarrassment: 0.32, satisfaction: 0.28, sheepish: 0.24, relief: 0.20, surprise: 0.14,
  disappointment: -0.16, regret: -0.22, tension: -0.28, irritation: -0.36, sting: -0.42,
  frustration: -0.46, sadness: -0.50, uncertainty: -0.54, vigilance: -0.58, heaviness: -0.64,
  curiosity: -0.68, serenity: -0.74, clarity: -0.80, focus: -0.86
});

const PARTNER_CUE_RE = /(?:主人|对方|他干等|夸|来信|第一封信|陪你|哄|挂念|心疼)/;
const SOLITARY_CUE_RE = /(?:检索|查资料|源码|单测|复盘|闲暇|论坛|重构)/;

function pickEmotionColor(valence, arousal, kind, counters = null) {
  const bucket = counters && typeof counters === 'object' ? counters : { warm: 0, cool: 0, shy: 0, neutral: 0 };
  if (kind && SHY_KINDS.has(kind)) {
    const c = SHY_PALETTE[bucket.shy % SHY_PALETTE.length];
    bucket.shy += 1;
    return c;
  }
  const v = Number(valence) || 0;
  if (v > 0.12) {
    const c = WARM_PALETTE[bucket.warm % WARM_PALETTE.length];
    bucket.warm += 1;
    return c;
  }
  if (v < -0.12) {
    const c = COOL_PALETTE[bucket.cool % COOL_PALETTE.length];
    bucket.cool += 1;
    return c;
  }
  const c = NEUTRAL_PALETTE[bucket.neutral % NEUTRAL_PALETTE.length];
  bucket.neutral += 1;
  return c;
}

function computeEmotionZAxis(kind, label = '', reason = '') {
  const base = Object.hasOwn(KIND_Z_AXIS, kind) ? KIND_Z_AXIS[kind] : 0;
  const text = `${String(label || '')} ${String(reason || '')}`;
  let z = base;
  if (PARTNER_CUE_RE.test(text)) z = clampValence(z + 0.28, z);
  else if (SOLITARY_CUE_RE.test(text)) z = clampValence(z - 0.16, z);
  return round2(Math.max(-0.92, Math.min(0.96, z)));
}

function deriveAxisTag(kind, zAxis, valence) {
  if (kind && SHY_KINDS.has(kind)) return '微敛';
  if (zAxis >= 0.35) return '牵系';
  if (zAxis <= -0.32) return '独思';
  return (Number(valence) || 0) >= 0 ? '舒展' : '内省';
}

const SINGLE_CHAR_MOOD_EXPAND = Object.freeze({ 暖: '暖心', 甜: '甜丝丝' });

function extractShortMoodWords(label, fallbackKind = '') {
  const text = String(label || '').trim();
  if (!text) return fallbackKind && Object.hasOwn(BY_KIND, fallbackKind) ? [BY_KIND[fallbackKind][1]] : [];
  if (Object.hasOwn(BY_KIND, text.toLowerCase())) return [BY_KIND[text.toLowerCase()][1]];
  if (Object.hasOwn(ALIAS_TO_KIND, text)) {
    const pretty = Object.hasOwn(SINGLE_CHAR_MOOD_EXPAND, text) ? SINGLE_CHAR_MOOD_EXPAND[text] : text;
    return [pretty];
  }

  const used = new Array(text.length).fill(false);
  const hits = [];
  for (const [alias, kind] of SORTED_ALIASES) {
    let from = 0;
    while (from <= text.length - alias.length) {
      const idx = text.indexOf(alias, from);
      if (idx === -1) break;
      let overlaps = false;
      for (let i = idx; i < idx + alias.length; i++) {
        if (used[i]) { overlaps = true; break; }
      }
      if (!overlaps) {
        for (let i = idx; i < idx + alias.length; i++) used[i] = true;
        const word = Object.hasOwn(SINGLE_CHAR_MOOD_EXPAND, alias) ? SINGLE_CHAR_MOOD_EXPAND[alias] : alias;
        hits.push({ pos: idx, word, kind });
      }
      from = idx + 1;
    }
  }
  hits.sort((a, b) => a.pos - b.pos);
  const words = [];
  const seen = new Set();
  for (const h of hits) {
    if (h.kind === 'uncertainty' && hits.length > 1) continue;
    if (seen.has(h.word)) continue;
    seen.add(h.word);
    words.push(h.word);
    if (words.length >= 2) break;
  }
  if (words.length > 0) return words;
  if (text.length <= 4) return [text];
  return fallbackKind && Object.hasOwn(BY_KIND, fallbackKind) ? [BY_KIND[fallbackKind][1]] : [text.slice(0, 4)];
}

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

function mergeRootDefs(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const item of list || []) {
      if (!item || !item.kind || seen.has(item.kind)) continue;
      seen.add(item.kind);
      out.push({
        kind: item.kind,
        label: item.label,
        valence: item.valence,
        arousal: item.arousal
      });
    }
  }
  return out;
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
  const roots = deduped.map((d) => ({ kind: d[0], label: d[1], valence: d[2], arousal: d[3] }));
  const primary = deduped[deduped.length - 1];
  if (deduped.length === 1) {
    return {
      kind: primary[0],
      label: primary[1],
      valence: primary[2],
      arousal: primary[3],
      defaultHours: primary[4],
      roots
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
    defaultHours: round2(sumH / deduped.length),
    roots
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
    return {
      kind: d[0],
      label: d[1],
      valence: d[2],
      arousal: d[3],
      defaultHours: d[4],
      roots: [{ kind: d[0], label: d[1], valence: d[2], arousal: d[3] }],
      exactKind: true
    };
  }
  if (Object.hasOwn(ALIAS_TO_KIND, label)) {
    const d = BY_KIND[ALIAS_TO_KIND[label]];
    return {
      kind: d[0],
      label: d[1],
      valence: d[2],
      arousal: d[3],
      defaultHours: d[4],
      roots: [{ kind: d[0], label: d[1], valence: d[2], arousal: d[3] }],
      exactKind: false
    };
  }

  // Attributive '的' head check first so causal prefixes don't hijack head emotion
  if (label.includes('的')) {
    const head = label.slice(label.lastIndexOf('的') + 1).trim();
    if (head) {
      const headMatches = scanMoodRoots(head);
      if (headMatches.length > 0) {
        const res = blendMatches(headMatches);
        const fullBlend = blendMatches(scanMoodRoots(label));
        return { ...res, roots: mergeRootDefs(res.roots, fullBlend?.roots).slice(0, 3), exactKind: false };
      }
    }
  }

  // Complement '得' split (skipping lexicalized words like 得意 / 舍不得 / 哭笑不得)
  const deIdx = findSplitDeIndex(label);
  if (deIdx > 0) {
    const right = label.slice(deIdx + 1).trim();
    const rightMatches = scanMoodRoots(right);
    if (rightMatches.length > 0) {
      const res = blendMatches(rightMatches);
      const fullBlend = blendMatches(scanMoodRoots(label));
      return { ...res, roots: mergeRootDefs(res.roots, fullBlend?.roots).slice(0, 3), exactKind: false };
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
        roots: mergeRootDefs(leftRes.roots, rightRes.roots).slice(0, 3),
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

function extractCompoundRoots(label, fallbackCoords = null) {
  const cleaned = String(label || '').trim();
  const resolved = cleaned ? resolveSegmentMeta(cleaned) : null;
  if (resolved?.roots?.length) return resolved.roots.slice(0, 3);
  if (fallbackCoords && fallbackCoords.kind && Object.hasOwn(BY_KIND, fallbackCoords.kind)) {
    const d = BY_KIND[fallbackCoords.kind];
    return [{ kind: d[0], label: d[1], valence: d[2], arousal: d[3] }];
  }
  return [];
}

function computeZDepth(intensity) {
  const v = clamp01(intensity, 0);
  if (v >= 0.30) return round2(0.08 + 0.28 * clamp01((v - 0.30) / 0.70, 0));
  return round2(-0.32 + 0.22 * clamp01((v - 0.10) / 0.20, 0));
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

  return { kind, moodLabel, valence, arousal, halfLifeMs, roots: resolved?.roots || [] };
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
    const reason = (item.reason || '').trim();
    const zAxis = computeEmotionZAxis(coords.kind, moodLabel, reason);
    candidates.push({
      id: item.id,
      kind: coords.kind,
      moodLabel,
      reason,
      threadId: item.thread_id ?? item.threadId ?? null,
      valence: coords.valence,
      arousal: coords.arousal,
      intensity,
      zDepth: computeZDepth(intensity),
      zAxis,
      axisTag: deriveAxisTag(coords.kind, zAxis, coords.valence),
      roots: extractCompoundRoots(moodLabel, coords),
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
    const reason = String(row.reason || '').trim();
    const zAxis = computeEmotionZAxis(coords.kind, label, reason);
    candidates.push({
      id: row.id,
      kind: coords.kind,
      label,
      moodLabel: label,
      shortLabel: label.length > 5 ? `${label.slice(0, 5)}…` : label,
      reason,
      initAtNow: Math.max(0, Math.min(1, initAtNow)),
      intensity: Math.max(0, Math.min(1, initAtNow)),
      halfLifeH: Number(hlHours.toFixed(1)),
      halfLifeHours: Number(hlHours.toFixed(1)),
      valence: coords.valence,
      arousal: coords.arousal,
      zDepth: computeZDepth(initAtNow),
      zAxis,
      axisTag: deriveAxisTag(coords.kind, zAxis, coords.valence),
      roots: extractCompoundRoots(label, coords),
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

  const colorCounters = { warm: 0, cool: 0, shy: 0, neutral: 0 };
  const angled = picked.map((item, idx) => {
    const vNorm = Math.abs(item.valence) >= 0.06 ? item.valence : (idx % 2 === 0 ? 0.28 : -0.28);
    return {
      ...item,
      color: pickEmotionColor(item.valence, item.arousal, item.kind, colorCounters),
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

function valueAtHours(node, h) {
  return Math.max(0, Math.min(1, node.initAtNow * Math.pow(0.5, h / Math.max(0.5, node.halfLifeH))));
}

function detectMoodHandovers(nodes, horizonHours = 24) {
  if (!Array.isArray(nodes) || nodes.length < 2 || horizonHours <= 0.1) return [];
  const candidates = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      const rateDiff = (1 / Math.max(0.5, a.halfLifeH)) - (1 / Math.max(0.5, b.halfLifeH));
      if (Math.abs(rateDiff) < 1e-6 || a.initAtNow <= 0.01 || b.initAtNow <= 0.01) continue;
      const t = Math.log2(a.initAtNow / b.initAtNow) / rateDiff;
      if (!Number.isFinite(t) || t <= 0.1 || t > horizonHours) continue;
      const valAtT = valueAtHours(a, t);
      if (valAtT < 0.10) continue;
      // Determine which star leads just before vs just after t
      const before = nodes.map((n) => ({ n, v: valueAtHours(n, Math.max(0, t - 0.02)) })).sort((x, y) => y.v - x.v);
      const after = nodes.map((n) => ({ n, v: valueAtHours(n, t + 0.02) })).sort((x, y) => y.v - x.v);
      const prevLead = before[0]?.n;
      const nextLead = after[0]?.n;
      if (!prevLead || !nextLead || prevLead.id === nextLead.id) continue;
      if ((prevLead.id === a.id && nextLead.id === b.id) || (prevLead.id === b.id && nextLead.id === a.id)) {
        candidates.push({
          atHours: round2(t),
          fromId: prevLead.id,
          fromLabel: prevLead.label,
          toId: nextLead.id,
          toLabel: nextLead.label,
          intensity: round2(valAtT)
        });
      }
    }
  }
  candidates.sort((x, y) => x.atHours - y.atHours);
  const deduped = [];
  const seen = new Set();
  for (const c of candidates) {
    const key = `${c.fromId}->${c.toId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(c);
    if (deduped.length >= 3) break;
  }
  return deduped;
}

/**
 * Deterministic 5-layer Mood Spectrum (P20) — zero LLM calls.
 * Preserves coexisting positive/negative tension instead of canceling them into neutral calm.
 */
function synthesizeMoodSpectrum(records, now = Date.now(), horizonHours = 24) {
  const nodes = buildAstrolabeNodes(records, now, 6);
  if (nodes.length === 0) {
    return {
      headline: '澄明安然',
      humanHeadline: '心镜澄明，此刻风平浪静',
      chipSummary: '澄明安然',
      shortTags: [],
      narrative: '此刻心绪平和，尚无明显波澜',
      primary: null,
      companions: [],
      tension: { kind: 'calm', label: '波澜轻缓', pairs: [] },
      energy: { kind: 'calm', label: '平和舒缓', familyLabel: '心境平和', avgValence: 0, avgArousal: 0.3 },
      echoLine: '',
      handovers: []
    };
  }

  const activeNodes = nodes.filter((n) => n.intensity >= 0.30);
  const echoNodes = nodes.filter((n) => n.intensity >= 0.10 && n.intensity < 0.30);
  const totalW = nodes.reduce((s, n) => s + n.intensity, 0) || 1;
  const avgValence = round2(nodes.reduce((s, n) => s + n.valence * n.intensity, 0) / totalW);
  const avgArousal = round2(nodes.reduce((s, n) => s + n.arousal * n.intensity, 0) / totalW);

  let headline = nodes[0].label;
  let companionPool = [];
  if (activeNodes.length >= 2) {
    if (activeNodes[1].intensity >= activeNodes[0].intensity * 0.48) {
      headline = `${activeNodes[0].label} · ${activeNodes[1].label}`;
      companionPool = activeNodes.slice(2, 4);
    } else {
      headline = activeNodes[0].label;
      companionPool = activeNodes.slice(1, 4);
    }
  } else if (activeNodes.length === 1) {
    headline = activeNodes[0].label;
    companionPool = echoNodes.slice(0, 2);
  } else {
    headline = `${echoNodes[0].label} · 余温`;
    companionPool = echoNodes.slice(1, 3);
  }

  const companions = companionPool.map((n) => ({
    id: n.id,
    label: n.label,
    phrase: n.intensity < 0.42 ? `一丝${n.label}` : `伴着${n.label}`,
    intensity: round2(n.intensity),
    color: n.color
  }));

  // Tension pairs across distinct coexisting stars
  const tensionPairs = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i];
      const b = nodes[j];
      if (a.intensity < 0.15 || b.intensity < 0.15) continue;
      let posNode = null;
      let negNode = null;
      if (a.valence >= 0.18 && b.valence <= -0.15) { posNode = a; negNode = b; }
      else if (b.valence >= 0.18 && a.valence <= -0.15) { posNode = b; negNode = a; }
      if (!posNode || !negNode) continue;
      tensionPairs.push({
        key: `${posNode.id}::${negNode.id}`,
        fromId: posNode.id,
        toId: negNode.id,
        fromLabel: posNode.label,
        toLabel: negNode.label,
        strength: round2(Math.min(posNode.intensity, negNode.intensity)),
        isShySweet: SHY_KINDS.has(negNode.kind)
      });
    }
  }
  tensionPairs.sort((x, y) => y.strength - x.strength);

  // Also check single compound phrase roots for internal polarity
  let singleHasNonShyOpposite = false;
  let singleHasShySweet = false;
  for (const n of activeNodes) {
    const roots = Array.isArray(n.roots) ? n.roots : [];
    if (roots.length < 2) continue;
    const hasPos = roots.some((r) => r.valence >= 0.18);
    const hasNonShyNeg = roots.some((r) => r.valence <= -0.15 && !SHY_KINDS.has(r.kind));
    const hasShyNeg = roots.some((r) => SHY_KINDS.has(r.kind));
    if (hasPos && hasNonShyNeg) singleHasNonShyOpposite = true;
    else if (hasPos && hasShyNeg) singleHasShySweet = true;
  }

  const nonShyPairs = tensionPairs.filter((p) => !p.isShySweet);
  const hasBittersweetRoot = activeNodes.some((n) => n.kind === 'bittersweet');
  let tension;
  if (nonShyPairs.some((p) => p.strength >= 0.32) || hasBittersweetRoot) {
    tension = { kind: 'polar', label: '百感交集', pairs: tensionPairs };
  } else if (nonShyPairs.length > 0 || singleHasNonShyOpposite) {
    tension = { kind: 'woven', label: '正负交织', pairs: tensionPairs };
  } else if (tensionPairs.some((p) => p.isShySweet) || singleHasShySweet) {
    tension = { kind: 'shy_sweet', label: '欢喜微羞', pairs: tensionPairs };
  } else if (activeNodes.length >= 2) {
    tension = { kind: 'layered', label: '多绪交织', pairs: tensionPairs };
  } else if (activeNodes.length === 1) {
    tension = { kind: 'focused', label: '心绪明朗', pairs: tensionPairs };
  } else {
    tension = { kind: 'linger', label: '余韵轻漾', pairs: tensionPairs };
  }

  const energyKind = avgArousal >= 0.72 ? 'high' : avgArousal >= 0.54 ? 'lively' : avgArousal >= 0.34 ? 'warm_flow' : 'quiet';
  const energyLabel = energyKind === 'high' ? '激昂澎湃' : energyKind === 'lively' ? '轻快跃动' : energyKind === 'warm_flow' ? '温润流转' : '沉静安宁';

  let familyLabel = '澄明 · 平衡';
  if (tension.kind === 'polar') familyLabel = '百感交集';
  else if (tension.kind === 'shy_sweet') familyLabel = '欢喜 · 微羞';
  else if (nodes[0] && SHY_KINDS.has(nodes[0].kind)) familyLabel = '羞涩 · 微澜';
  else if (tension.kind === 'woven') familyLabel = '悲欣 · 交织';
  else if (avgValence >= 0.12 && avgArousal >= 0.50) familyLabel = '欢愉 · 跃动';
  else if (avgValence >= 0.12) familyLabel = '温润 · 安宁';
  else if (avgValence <= -0.12 && avgArousal >= 0.52) familyLabel = '紧绷 · 悬心';
  else if (avgValence <= -0.12) familyLabel = '低回 · 牵挂';

  const echoLine = echoNodes.length > 0
    ? `余温：${echoNodes.slice(0, 2).map((e) => `${e.label}（${Math.round(e.intensity * 100)}%）`).join('、')}仍在慢慢淡去`
    : '';
  const handovers = detectMoodHandovers(nodes, horizonHours);

  const parts = [];
  if (companions.length > 0) parts.push(`夹着${companions.map((c) => c.phrase).join('、')}`);
  parts.push(tension.label);
  parts.push(energyLabel);
  if (handovers.length > 0) parts.push(`约 +${handovers[0].atHours}h「${handovers[0].toLabel}」接棒主心境`);
  else if (echoLine) parts.push(echoLine);

  // Intuitive short mood tags (up to 5 unique tags) & human-readable summaries (zero boilerplate repetition)
  const shortTags = [];
  const seenWords = new Set();
  for (const n of nodes) {
    const words = extractShortMoodWords(n.label, n.kind);
    const polarity = SHY_KINDS.has(n.kind)
      ? 'warm'
      : n.valence > 0.12
        ? 'warm'
        : n.valence < -0.12
          ? 'cool'
          : 'neutral';
    for (const w of words) {
      if (seenWords.has(w)) continue;
      seenWords.add(w);
      shortTags.push({
        label: w,
        starId: n.id,
        polarity,
        color: n.color,
        pct: Math.round(n.intensity * 100),
        stage: n.stage || (n.intensity >= 0.30 ? 'active' : 'echo')
      });
      if (shortTags.length >= 5) break;
    }
    if (shortTags.length >= 5) break;
  }

  const warmTags = shortTags.filter((t) => t.polarity === 'warm');
  const coolTags = shortTags.filter((t) => t.polarity === 'cool');
  const warmWeight = nodes.filter((n) => n.valence > 0.12 || SHY_KINDS.has(n.kind)).reduce((s, n) => s + n.intensity, 0);
  const coolWeight = nodes.filter((n) => n.valence < -0.12 && !SHY_KINDS.has(n.kind)).reduce((s, n) => s + n.intensity, 0);

  let chipSummary = '';
  if (warmTags.length > 0 && coolTags.length > 0) {
    if (warmWeight >= coolWeight) {
      const lead = warmTags.slice(0, 2).map((t) => t.label);
      chipSummary = `${lead.join(' · ')} · 一丝${coolTags[0].label}`;
    } else {
      chipSummary = `${coolTags[0].label} · 伴着${warmTags[0].label}`;
    }
  } else {
    const picks = shortTags.slice(0, 3).map((t) => t.label);
    chipSummary = picks.length > 0 ? picks.join(' · ') : headline;
  }
  if (echoNodes.length > 0 && activeNodes.length === 0 && !chipSummary.includes('余温')) {
    chipSummary = `${chipSummary}（余温）`;
  }

  let humanHeadline = headline;
  const allActiveConcise = activeNodes.length > 0 && activeNodes.slice(0, 2).every((n) => n.label.length <= 6);
  if (allActiveConcise && activeNodes.length <= 2) {
    humanHeadline = headline;
  } else if (warmTags.length > 0 && coolTags.length > 0) {
    const wText = warmTags.slice(0, 2).map((t) => t.label).join('与');
    const cText = coolTags.slice(0, 2).map((t) => t.label).join('、');
    if (Math.abs(warmWeight - coolWeight) < 0.25 && warmWeight >= 0.4 && coolWeight >= 0.4) {
      humanHeadline = `一边是${wText}，一边是${cText}，两头都在心上`;
    } else if (warmWeight > coolWeight) {
      humanHeadline = `${wText}占了上风，心里还记挂着一丝${coolTags[0].label}`;
    } else {
      humanHeadline = `心里正为${cText}揪着，好在还有${wText}托底`;
    }
  } else if (shortTags.length > 0) {
    humanHeadline = shortTags.slice(0, 3).map((t) => t.label).join(' · ');
  }

  return {
    headline,
    humanHeadline,
    chipSummary,
    shortTags,
    narrative: parts.join(' · '),
    primary: {
      id: nodes[0].id,
      label: nodes[0].label,
      kind: nodes[0].kind,
      intensity: round2(nodes[0].intensity),
      color: nodes[0].color
    },
    companions,
    tension,
    energy: {
      kind: energyKind,
      label: energyLabel,
      familyLabel,
      avgValence,
      avgArousal
    },
    echoLine,
    handovers
  };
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
    warmthHint,
    spectrum: synthesizeMoodSpectrum(records, now, 24)
  };
}

module.exports = {
  HOUR_MS,
  DEFAULT_HALF_LIFE_HOURS,
  DEFAULT_RESIDUAL_RESOLVED,
  EMOTION_DEFS,
  ASTROLABE_PALETTE,
  WARM_PALETTE,
  COOL_PALETTE,
  SHY_PALETTE,
  NEUTRAL_PALETTE,
  clamp01,
  pickEmotionColor,
  computeEmotionZAxis,
  extractShortMoodWords,
  resolveEmotionMeta,
  inferAffectCoords,
  extractCompoundRoots,
  intensityAt,
  combine,
  projectAffects,
  buildAstrolabeNodes,
  synthesizeMoodSpectrum,
  getMultimodalMoodSnapshot
};
