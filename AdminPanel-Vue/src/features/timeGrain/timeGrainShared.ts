import type {
  AgentDetailResponse,
  AstrolabeNodeDto,
  MoodHandoverItem,
  MoodRootItem,
  MoodShortTagItem,
  MoodSpectrumSnapshot,
  MoodTensionPair,
  MultimodalMood,
} from "@/api/timeGrain";

export type MainStage = "star" | "footprints";
export type DomainTabId = "armillary" | "life" | "bond";
export type EngineTabId = "metabolism" | "preview";
export type PersonalDrawerId =
  | "moodlog" | "leisure" | "interests" | "works"
  | "cognition" | "habits" | "threads" | "milestones"
  | "pills" | "rhythm" | "engine" | "preview" | null;

export const CATEGORY_LABELS: Record<string, string> = {
  fact: "事实",
  preference: "偏好",
  relationship: "关系",
  boundary: "偏好",
  core_identity: "核心",
};

export const THREAD_KIND_LABELS: Record<string, string> = {
  follow_up: "惦记",
  agreement: "约定",
  shared_event: "共同经历",
  curiosity: "好奇",
};

export const STATUS_LABELS: Record<string, string> = {
  open: "进行中",
  deferred: "暂缓",
  resolved: "已解决",
  no_follow_up: "不再追问",
  dismissed: "已放下",
  active: "生效中",
  trial: "试用中",
  retired: "已撤回",
  paused: "已暂停",
  archived: "已归档",
  withdrawn: "已撤下",
  pending: "待确认",
  approved: "已批准",
  superseded: "已更新",
  revoked: "已撤销",
  explored: "已探索",
  created: "已创作",
  shared: "已分享",
  rest: "安静休息",
  ok: "完成",
  error: "异常",
};

export const WORK_STAGE_LABELS: Record<string, string> = {
  idea: "构想",
  draft: "草稿",
  completed: "完稿",
};

export const LEISURE_WAIT_LABELS: Record<string, string> = {
  ready: "已满足时间资格",
  baseline_initialized: "已建初始计时基准（尚未唤醒）",
  active_recently: "近期已有自主活动，无需保底",
  wake_cooldown: "唤醒冷却休息中",
  busy_chat: "正在对话避让中",
  quiet_hours: "安静时段休息中",
  global_daily_cap: "今日自动配额已满",
  floor_disabled: "保底唤醒已关闭",
  reflector_busy: "闲时反刍整理中",
  paused: "已暂停",
  disabled: "未启用",
  agent_not_enabled: "不在白名单中",
};

export const SKIP_REASON_LABELS: Record<string, string> = {
  identity_missing: "未识别成员身份",
  agent_not_enabled: "成员不在白名单中",
  invalid_context: "渲染结果为空或异常",
  error: "处理过程报错",
};

export const TOOL_GROUP_LABELS: Record<string, string> = {
  search: "搜索",
  web: "阅读/观看",
  create: "文坊与多媒体",
  memory: "记忆/日记",
  vability: "V能力按需手册",
  share: "交流分享",
};

export const PROPOSAL_KIND_META: Record<string, { label: string; icon: string; tone: string }> = {
  reflector_protected_change: { label: "受保护认知更新", icon: "shield_lock", tone: "pill-amber" },
  reflector_protected_revoke: { label: "受保护认知撤回", icon: "shield_lock", tone: "pill-amber" },
  reflector_interest_idea: { label: "新兴趣苗头", icon: "lightbulb", tone: "pill-indigo" },
  pause_interest: { label: "久置兴趣暂缓", icon: "bedtime", tone: "pill-amber" },
  merge_fact: { label: "相近认知合并", icon: "merge", tone: "pill-indigo" },
  defer_thread: { label: "到期事项暂缓", icon: "schedule", tone: "pill-accent" },
  promote_experience: { label: "习惯升格", icon: "upgrade", tone: "pill-green" },
};

export const REFLECT_TRIGGER_META: Record<string, { label: string; icon: string; cls: string }> = {
  diary: { label: "日记触发", icon: "menu_book", cls: "rtl-diary" },
  idle: { label: "闲时触发", icon: "nights_stay", cls: "rtl-idle" },
  admin: { label: "手动复盘", icon: "bolt", cls: "rtl-manual" },
  manual: { label: "手动复盘", icon: "bolt", cls: "rtl-manual" },
};

export const CATEGORY_META: Record<string, { icon: string; tone: string }> = {
  preference: { icon: "favorite", tone: "pill-amber" },
  fact: { icon: "fact_check", tone: "pill-indigo" },
  relationship: { icon: "diversity_1", tone: "pill-rose" },
  core_identity: { icon: "shield", tone: "pill-green" },
  boundary: { icon: "favorite", tone: "pill-amber" },
};

export const THREAD_KIND_META: Record<string, { icon: string; cls: string }> = {
  follow_up: { icon: "bookmark_heart", cls: "rtl-idle" },
  agreement: { icon: "handshake", cls: "rtl-manual" },
  shared_event: { icon: "auto_stories", cls: "rtl-diary" },
  curiosity: { icon: "explore", cls: "rtl-diary" },
};

export const CURVE_COLORS = ["#f59e0b", "#38bdf8", "#fb7185", "#34d399", "#a78bfa", "#f97316"];
export const WARM_PALETTE = ["#f59e0b", "#fb923c", "#fb7185", "#fbbf24", "#f97316"];
export const COOL_PALETTE = ["#38bdf8", "#60a5fa", "#818cf8", "#94a3b8"];
export const SHY_PALETTE = ["#f472b6", "#fb7185", "#fda4af"];
export const NEUTRAL_PALETTE = ["#2dd4bf", "#5eead4"];
const SHY_KINDS = new Set(["embarrassment", "sheepish"]);

const CLIENT_KIND_LABELS: Record<string, string> = {
  joy: "开心", delight: "雀跃", warmth: "温暖", relief: "安心", satisfaction: "满足",
  pride: "自豪", admiration: "欣赏", gratitude: "感激", hope: "期待", curiosity: "好奇",
  surprise: "惊讶", embarrassment: "害羞", concern: "牵挂", sadness: "难过",
  disappointment: "失落", frustration: "挫败", irritation: "烦躁", anger: "生气",
  regret: "懊恼", uncertainty: "拿不准", amusement: "好笑", resonance: "共鸣",
  clarity: "澄明", serenity: "沉静", focus: "专注", vigor: "酣畅", tension: "焦灼",
  vigilance: "警醒", sting: "刺痛", heaviness: "沉重", affection: "眷恋",
  playful: "促狭", trust: "信赖", bittersweet: "百感交集", reluctance: "不舍", sheepish: "理亏",
};

const CLIENT_KIND_Z_AXIS: Record<string, number> = {
  affection: 0.92, concern: 0.85, warmth: 0.82, trust: 0.78, reluctance: 0.76,
  gratitude: 0.74, playful: 0.68, pride: 0.64, delight: 0.62, admiration: 0.58,
  joy: 0.56, anger: 0.54, amusement: 0.52, vigor: 0.48, resonance: 0.46,
  hope: 0.44, bittersweet: 0.40,
  embarrassment: 0.32, satisfaction: 0.28, sheepish: 0.24, relief: 0.20, surprise: 0.14,
  disappointment: -0.16, regret: -0.22, tension: -0.28, irritation: -0.36, sting: -0.42,
  frustration: -0.46, sadness: -0.50, uncertainty: -0.54, vigilance: -0.58, heaviness: -0.64,
  curiosity: -0.68, serenity: -0.74, clarity: -0.80, focus: -0.86,
};

const CLIENT_ALIAS_TO_KIND: Record<string, string> = {
  开心: "joy", 快乐: "joy", 喜悦: "joy", 高兴: "joy", 欢喜: "joy", 欢快: "joy", 欣喜: "joy", 欣悦: "joy", 欢愉: "joy", 愉悦: "joy",
  雀跃: "delight", 兴奋: "delight", 激动: "delight", 过瘾: "delight", 畅快: "delight", 痛快: "delight", 跃跃欲试: "delight", 手痒: "delight", 兴头: "delight",
  酣畅: "vigor", 轻快: "vigor", 振奋: "vigor", 昂扬: "vigor", 清爽: "vigor",
  好笑: "amusement", 忍俊不禁: "amusement", 莞尔: "amusement", 逗乐: "amusement", 俏皮: "amusement",
  温暖: "warmth", 温柔: "warmth", 暖意: "warmth", 暖心: "warmth", 暖乎乎: "warmth", 暖融融: "warmth", 温润: "warmth", 心软: "warmth", 甜蜜: "warmth", 甜丝丝: "warmth", 甜滋滋: "warmth", 熨帖: "warmth", 温存: "warmth", 心热: "warmth", 暖: "warmth", 甜: "warmth",
  欣赏: "admiration", 佩服: "admiration", 惊艳: "admiration", 赞叹: "admiration", 钦佩: "admiration", 服气: "admiration", 心服: "admiration", 心服口服: "admiration", 折服: "admiration", 赞赏: "admiration",
  安心: "relief", 踏实: "relief", 踏实感: "relief", 笃定: "relief", 松快: "relief", 释然: "relief", 释怀: "relief", 心安: "relief", 宽慰: "relief", 落定: "relief", 松了口气: "relief", 庆幸: "relief", 松弛: "relief",
  满足: "satisfaction", 舒心: "satisfaction", 惬意: "satisfaction", 美滋滋: "satisfaction", 欣慰: "satisfaction", 充实: "satisfaction", 知足: "satisfaction", 圆满: "satisfaction",
  沉静: "serenity", 安静: "serenity", 宁静: "serenity", 平静: "serenity", 安稳: "serenity", 平和: "serenity", 从容: "serenity", 淡定: "serenity",
  澄明: "clarity", 清醒: "clarity", 通透: "clarity", 明朗: "clarity", 顿悟: "clarity", 豁然开朗: "clarity",
  共鸣: "resonance", 同频: "resonance", 触动: "resonance", 悸动: "resonance", 震撼: "resonance", 默契: "resonance", 合拍: "resonance", 契合: "resonance",
  专注: "focus", 投入: "focus", 沉浸: "focus", 认真: "focus", 钻研: "focus",
  自豪: "pride", 骄傲: "pride", 得意: "pride", 小得意: "pride", 成就感: "pride", 利落: "pride",
  感激: "gratitude", 感动: "gratitude", 感谢: "gratitude", 窝心: "gratitude", 珍惜: "gratitude",
  期待: "hope", 期盼: "hope", 盼着: "hope", 憧憬: "hope", 向往: "hope",
  好奇: "curiosity", 兴致: "curiosity", 着迷: "curiosity", 入迷: "curiosity", 新奇: "curiosity", 兴致勃勃: "curiosity", 心痒: "curiosity",
  惊讶: "surprise", 意外: "surprise", 吃惊: "surprise", 愣住: "surprise",
  害羞: "embarrassment", 微羞: "embarrassment", 羞涩: "embarrassment", 羞赧: "embarrassment", 赧然: "embarrassment", 耳根发热: "embarrassment", 耳根发烫: "embarrassment", 脸红: "embarrassment", 脸热: "embarrassment", 不好意思: "embarrassment", 心虚: "embarrassment", 惭愧: "embarrassment", 尴尬: "embarrassment", 局促: "embarrassment",
  牵挂: "concern", 心疼: "concern", 担心: "concern", 担忧: "concern", 揪心: "concern", 惦记: "concern", 惦念: "concern", 挂念: "concern", 牵肠挂肚: "concern", 想念: "concern", 思念: "concern", 舍不得: "concern", 眷恋: "concern", 怜惜: "concern", 不忍: "concern",
  焦灼: "tension", 焦虑: "tension", 着急: "tension", 紧绷: "tension", 紧张: "tension", 忐忑: "tension", 不安: "tension", 悬着: "tension",
  警醒: "vigilance", 警惕: "vigilance", 审慎: "vigilance", 谨慎: "vigilance", 敬畏: "vigilance",
  刺痛: "sting", 扎心: "sting", 阵痛: "sting",
  沉重: "heaviness", 压抑: "heaviness", 疲惫: "heaviness", 倦怠: "heaviness", 心累: "heaviness", 惆怅: "heaviness", 感慨: "heaviness",
  难过: "sadness", 伤心: "sadness", 悲伤: "sadness", 难受: "sadness", 心酸: "sadness", 鼻酸: "sadness", 酸楚: "sadness", 苦涩: "sadness", 落寞: "sadness", 低落: "sadness",
  失落: "disappointment", 失望: "disappointment", 遗憾: "disappointment", 惋惜: "disappointment", 怅惘: "disappointment", 酸溜溜: "disappointment", 吃醋: "disappointment", 别扭: "disappointment", 小酸: "disappointment", 委屈巴巴: "disappointment",
  挫败: "frustration", 委屈: "frustration", 无力: "frustration", 憋屈: "frustration", 不甘: "frustration", 苦恼: "frustration",
  烦躁: "irritation", 心烦: "irritation", 郁闷: "irritation", 焦躁: "irritation", 头疼: "irritation",
  生气: "anger", 恼火: "anger", 愤怒: "anger", 气愤: "anger", 火大: "anger",
  懊恼: "regret", 懊悔: "regret", 后悔: "regret", 愧疚: "regret", 歉疚: "regret", 愧意: "regret", 内疚: "regret", 自责: "regret", 抱歉: "regret",
  拿不准: "uncertainty", 犹豫: "uncertainty", 纠结: "uncertainty", 迷茫: "uncertainty", 困惑: "uncertainty", 打鼓: "uncertainty",
  依恋: "affection", 宠溺: "affection", 粘人: "affection", 心头柔软: "affection",
  促狭: "playful", 小促狭: "playful", 打趣: "playful", 逗弄: "playful", 坏笑: "playful",
  信赖: "trust", 托底: "trust", 被托底: "trust", 归属感: "trust",
  百感交集: "bittersweet", 悲喜交加: "bittersweet", 五味杂陈: "bittersweet",
  不舍: "reluctance", 恋恋不舍: "reluctance", 依依不舍: "reluctance",
  理亏: "sheepish", 露怯: "sheepish", 嘴硬: "sheepish",
};

const SORTED_CLIENT_ALIASES = Object.entries(CLIENT_ALIAS_TO_KIND).sort((a, b) => b[0].length - a[0].length);
const SINGLE_CHAR_EXPAND: Record<string, string> = { 暖: "暖心", 甜: "甜丝丝" };
const PARTNER_CUE_RE = /(?:主人|对方|他干等|夸|来信|第一封信|陪你|哄|挂念|心疼)/;
const SOLITARY_CUE_RE = /(?:检索|查资料|源码|单测|复盘|闲暇|论坛|重构)/;

export interface EmotionColorCounters {
  warm: number;
  cool: number;
  shy: number;
  neutral: number;
}

export function pickEmotionColor(
  valence: number,
  _arousal: number,
  kind?: string,
  counters?: EmotionColorCounters,
): string {
  const bucket = counters || { warm: 0, cool: 0, shy: 0, neutral: 0 };
  if (kind && SHY_KINDS.has(kind)) {
    const c = SHY_PALETTE[bucket.shy % SHY_PALETTE.length];
    bucket.shy += 1;
    return c;
  }
  if (valence > 0.12) {
    const c = WARM_PALETTE[bucket.warm % WARM_PALETTE.length];
    bucket.warm += 1;
    return c;
  }
  if (valence < -0.12) {
    const c = COOL_PALETTE[bucket.cool % COOL_PALETTE.length];
    bucket.cool += 1;
    return c;
  }
  const c = NEUTRAL_PALETTE[bucket.neutral % NEUTRAL_PALETTE.length];
  bucket.neutral += 1;
  return c;
}

export function computeEmotionZAxis(kind: string, label = "", reason = ""): number {
  const base = Object.prototype.hasOwnProperty.call(CLIENT_KIND_Z_AXIS, kind) ? CLIENT_KIND_Z_AXIS[kind] : 0;
  const text = `${label} ${reason}`;
  let z = base;
  if (PARTNER_CUE_RE.test(text)) z = Math.max(-1, Math.min(1, z + 0.28));
  else if (SOLITARY_CUE_RE.test(text)) z = Math.max(-1, Math.min(1, z - 0.16));
  return Number(Math.max(-0.92, Math.min(0.96, z)).toFixed(2));
}

export function deriveAxisTag(kind: string, zAxis: number, valence: number): string {
  if (SHY_KINDS.has(kind)) return "微敛";
  if (zAxis >= 0.35) return "牵系";
  if (zAxis <= -0.32) return "独思";
  return valence >= 0 ? "舒展" : "内省";
}

export function extractShortMoodWords(label: string, fallbackKind = ""): string[] {
  const text = String(label || "").trim();
  if (!text) return fallbackKind && CLIENT_KIND_LABELS[fallbackKind] ? [CLIENT_KIND_LABELS[fallbackKind]] : [];
  if (CLIENT_ALIAS_TO_KIND[text]) return [SINGLE_CHAR_EXPAND[text] || text];
  const used = new Array<boolean>(text.length).fill(false);
  const hits: Array<{ pos: number; word: string; kind: string }> = [];
  for (const [alias, kind] of SORTED_CLIENT_ALIASES) {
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
        hits.push({ pos: idx, word: SINGLE_CHAR_EXPAND[alias] || alias, kind });
      }
      from = idx + 1;
    }
  }
  hits.sort((a, b) => a.pos - b.pos);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    if (h.kind === "uncertainty" && hits.length > 1) continue;
    if (seen.has(h.word)) continue;
    seen.add(h.word);
    out.push(h.word);
    if (out.length >= 2) break;
  }
  if (out.length > 0) return out;
  if (text.length <= 4) return [text];
  return fallbackKind && CLIENT_KIND_LABELS[fallbackKind] ? [CLIENT_KIND_LABELS[fallbackKind]] : [text.slice(0, 4)];
}

const CLIENT_KIND_COORDS: Record<string, [number, number]> = {
  joy: [1, 0.70], delight: [1, 0.85], warmth: [1, 0.30], relief: [1, 0.22], satisfaction: [1, 0.35],
  pride: [1, 0.60], admiration: [1, 0.50], gratitude: [1, 0.38], hope: [1, 0.55], curiosity: [1, 0.63],
  surprise: [0, 0.85], embarrassment: [-0.2, 0.56], concern: [-1, 0.49], sadness: [-1, 0.22],
  disappointment: [-1, 0.35], frustration: [-1, 0.72], irritation: [-1, 0.70], anger: [-1, 0.85],
  regret: [-1, 0.32], uncertainty: [0, 0.34], amusement: [0.85, 0.62], resonance: [0.82, 0.68],
  clarity: [0.65, 0.56], serenity: [0.55, 0.24], focus: [0.38, 0.54], vigor: [0.92, 0.78],
  tension: [-0.75, 0.74], vigilance: [-0.22, 0.66], sting: [-0.82, 0.66], heaviness: [-0.68, 0.30],
  affection: [0.88, 0.42], playful: [0.78, 0.58], trust: [0.90, 0.28], bittersweet: [0.12, 0.54],
  reluctance: [-0.35, 0.44], sheepish: [-0.18, 0.48],
};

function inferClientCoordsFromLabel(label: string, rawKind: string, rawValence: number, rawArousal: number): { kind: string; valence: number; arousal: number } {
  const isCustomNeutral = (!rawKind || rawKind === "custom") && Math.abs(rawValence) < 0.05;
  if (!isCustomNeutral) return { kind: rawKind || "custom", valence: rawValence, arousal: rawArousal };
  const text = String(label || "").trim();
  const matched: Array<[number, number]> = [];
  let pickedKind = rawKind || "custom";
  const used = new Array<boolean>(text.length).fill(false);
  for (const [alias, k] of SORTED_CLIENT_ALIASES) {
    let from = 0;
    while (from <= text.length - alias.length) {
      const idx = text.indexOf(alias, from);
      if (idx === -1) break;
      let overlap = false;
      for (let i = idx; i < idx + alias.length; i++) {
        if (used[i]) { overlap = true; break; }
      }
      if (!overlap && CLIENT_KIND_COORDS[k]) {
        for (let i = idx; i < idx + alias.length; i++) used[i] = true;
        matched.push(CLIENT_KIND_COORDS[k]);
        pickedKind = k;
      }
      from = idx + 1;
    }
  }
  if (matched.length === 0) return { kind: pickedKind, valence: rawValence, arousal: rawArousal };
  const avgV = matched.reduce((s, c) => s + c[0], 0) / matched.length;
  const avgA = matched.reduce((s, c) => s + c[1], 0) / matched.length;
  return {
    kind: pickedKind,
    valence: Number(Math.max(-1, Math.min(1, avgV)).toFixed(2)),
    arousal: Number(Math.max(0, Math.min(1, avgA)).toFixed(2)),
  };
}

export function getMemberChipMoodText(mm: MultimodalMood | null | undefined): string {
  if (!mm) return "澄明安然";
  if (mm.spectrum?.chipSummary) return mm.spectrum.chipSummary;
  const raw = String(mm.spectrum?.headline || mm.dominantMood || "").trim();
  if (!raw || raw === "平静" || mm.intensity <= 0.05) return "澄明安然";
  const parts = raw.split(/\s*·\s*/).filter(Boolean);
  const words: string[] = [];
  const seen = new Set<string>();
  let hasWarmWord = false;
  let hasCoolWord = false;
  for (const p of parts) {
    for (const w of extractShortMoodWords(p, mm.dominantKind)) {
      if (seen.has(w)) continue;
      seen.add(w);
      const k = CLIENT_ALIAS_TO_KIND[w] || mm.dominantKind;
      const v = CLIENT_KIND_COORDS[k]?.[0] ?? 0;
      if (SHY_KINDS.has(k) || v > 0.12) hasWarmWord = true;
      else if (v < -0.12) hasCoolWord = true;
      words.push(w);
      if (words.length >= 3) break;
    }
    if (words.length >= 3) break;
  }
  let text = words.length > 0 ? words.join(" · ") : raw.slice(0, 12);
  if (mm.mixed) {
    if (!hasWarmWord && mm.positive >= 0.25) text = `${text} · 伴暖意`;
    else if (!hasCoolWord && mm.negative >= 0.25) text = `${text} · 夹牵挂`;
  }
  return text;
}

export interface AstrolabeStarItem {
  id: string;
  kind: string;
  label: string;
  shortLabel: string;
  reason: string;
  color: string;
  initAtNow: number;
  halfLifeH: number;
  valence: number;
  arousal: number;
  angle: number;
  zDepth: number;
  zAxis: number;
  axisTag: string;
  roots: MoodRootItem[];
  startedAt: number | null;
  updatedAt: number | null;
  source: string;
}

export interface ProjectedMoodSpectrum extends MoodSpectrumSnapshot {
  humanHeadline: string;
  chipSummary: string;
  shortTags: MoodShortTagItem[];
  avgValence: number;
  avgArousal: number;
  warmthHint: "warm" | "soft_concerned" | "calm" | "neutral";
  activeCount: number;
  echoCount: number;
  isProjected: boolean;
}

export function workKindIcon(kind: string): string {
  const k = String(kind || "").toLowerCase();
  if (/midi|music|audio|song|mp3|wav/.test(k)) return "music_note";
  if (/image|svg|png|jpg|art|draw/.test(k)) return "image";
  if (/html|code|js|ts|py|web|app/.test(k)) return "code";
  return "article";
}

export function splitMilestoneDate(eventDate: string): { month: string; day: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(eventDate || ""));
  if (!m) return { month: "纪念", day: "--" };
  return { month: `${Number(m[2])}月`, day: m[3] };
}

export function isFactCurrentlyActive(
  f: { status?: string; valid_until?: number | null },
  now = Date.now(),
): boolean {
  if (f.status !== "active") return false;
  if (f.valid_until === null || f.valid_until === undefined) return true;
  return Number(f.valid_until) > now;
}

export function resolveMilestoneDaysUntil(
  m: { daysUntil?: number; event_date?: string; annual?: number },
  now = Date.now(),
): number | null {
  if (typeof m.daysUntil === "number" && Number.isFinite(m.daysUntil)) return m.daysUntil;
  const parts = String(m.event_date || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const target = m.annual === 1
    ? new Date(today.getFullYear(), parts[1] - 1, parts[2])
    : new Date(parts[0], parts[1] - 1, parts[2]);
  if (m.annual === 1 && target.getTime() < today.getTime() - 86400000) {
    target.setFullYear(today.getFullYear() + 1);
  }
  const diffDays = Math.round((target.getTime() - today.getTime()) / 86400000);
  return Number.isFinite(diffDays) ? diffDays : null;
}

export function milestoneCountdown(
  m: { daysUntil?: number; event_date?: string; annual?: number },
  now = Date.now(),
): { text: string; tone: string; daysUntil: number } | null {
  const days = resolveMilestoneDaysUntil(m, now);
  if (days === null) return null;
  if (days === 0) return { text: "就是今天", tone: "pill-rose", daysUntil: days };
  if (days === -1) return { text: "昨天刚过", tone: "pill-amber", daysUntil: days };
  if (days > 0 && days <= 30) return { text: `还有 ${days} 天`, tone: "pill-indigo", daysUntil: days };
  return null;
}

export function formatTime(value: string | number | null | undefined): string {
  if (!value) return "暂无";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "暂无" : d.toLocaleString("zh-CN", { hour12: false });
}

export function formatRelativeAge(ms: number): string {
  const diffMs = Math.max(0, Date.now() - ms);
  const mins = diffMs / 60000;
  if (mins < 2) return "刚刚";
  if (mins < 60) return `${Math.floor(mins)} 分钟前`;
  const hours = mins / 60;
  if (hours < 24) return `${hours >= 10 ? Math.floor(hours) : hours.toFixed(1)} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export function formatPulseTime(val: number | string | null | undefined): string {
  if (!val) return "";
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${d.getMonth() + 1}-${pad(d.getDate())}`;
}

export function parseEvidence(jsonStr: string): Record<string, unknown> {
  try {
    return JSON.parse(jsonStr || "{}");
  } catch {
    return {};
  }
}

export function formatDropReason(reason: string | null): string {
  if (!reason) return "—";
  const map: Record<string, string> = {
    below_relevance: "相关性不足",
    below_relevance_preference: "无关偏好抑制",
    below_relevance_domain_fact: "无关领域抑制",
    unrelated_long_or_operational: "无关长文/运维项",
    unrelated_temp_suppressed: "无关临时项让位",
    budget_exceeded: "预算不足",
    entry_limit: "超出条目上限",
  };
  return map[reason] || reason;
}

export function formatAbsorbedBadge(absorbedInto: string | null): string {
  if (!absorbedInto) return "入选";
  const hashIdx = absorbedInto.indexOf("#");
  if (hashIdx > -1) return `合并入选（第 ${absorbedInto.slice(hashIdx + 1)} 组）`;
  return "合并入选（同组多值）";
}

export function formatVectorMode(mode: string): string {
  const map: Record<string, string> = {
    warm_hit: "热缓存命中",
    cold_ready: "首轮向量就绪",
    partial_timeout: "部分超时降级",
    lexical_fallback_timeout: "超时回退词法",
    lexical_fallback: "词法降级",
    no_bridge: "纯词法模式",
    bridge_error: "向量桥退避/异常",
    skipped: "已跳过",
  };
  return map[mode] || mode;
}

export function formatScoreChannel(channel: string): string {
  const map: Record<string, string> = {
    hybrid: "混合（语义+词法）",
    lexical_only: "纯词法",
    lexical_partial_unwarmed: "词法（候选待热）",
    no_query: "无查询词",
    custom_scorer: "自定义评分",
  };
  return map[channel] || channel;
}

function asObjArray(val: unknown): Array<Record<string, unknown>> {
  return Array.isArray(val) ? val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object")) : [];
}

function strField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v.trim() : v !== undefined && v !== null ? String(v) : "";
}

export function parseReflectApplied(appliedInput: string | Record<string, unknown> | null | undefined) {
  let raw: Record<string, unknown> = {};
  if (typeof appliedInput === "string") {
    try {
      const parsed = JSON.parse(appliedInput || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
    } catch {
      raw = {};
    }
  } else if (appliedInput && typeof appliedInput === "object" && !Array.isArray(appliedInput)) {
    raw = appliedInput;
  }

  const badges: Array<{ label: string; icon: string; tone: string }> = [];
  const details: Array<{ tag: string; text: string }> = [];

  const pushGroup = (
    key: string,
    label: string,
    icon: string,
    tone: string,
    tag: string,
    fmt: (item: Record<string, unknown>) => string,
  ) => {
    const arr = asObjArray(raw[key]);
    if (arr.length === 0) return;
    badges.push({ label: label.replace("{n}", String(arr.length)), icon, tone });
    for (const item of arr) details.push({ tag, text: fmt(item) });
  };

  pushGroup("affects", "心境 +{n}", "favorite", "pill-amber", "心境", (a) => {
    const mood = strField(a, "mood") || "心境";
    const reason = strField(a, "reason");
    return reason ? `${mood}：${reason}` : mood;
  });
  pushGroup("resolvedAffects", "松开心境 {n}", "mood", "pill-green", "松开心境", (a) => strField(a, "mood") || strField(a, "id"));
  pushGroup("threads", "惦记 +{n}", "bookmark_heart", "pill-accent", "惦记", (t) => {
    const title = strField(t, "title") || "事项";
    const summary = strField(t, "summary");
    return summary ? `${title}：${summary}` : title;
  });
  pushGroup("resolvedThreads", "结案 {n}", "task_alt", "pill-green", "惦记结案", (t) => strField(t, "title") || strField(t, "id"));
  pushGroup("facts", "认知 +{n}", "psychology", "pill-indigo", "认知", (f) => {
    const k = strField(f, "key");
    const v = strField(f, "value");
    return k && v ? `${k}：${v}` : k || v;
  });
  pushGroup("mergedFacts", "合并认知 {n}", "merge", "pill-indigo", "认知合并", (f) => {
    const k = strField(f, "key") || strField(f, "keepId");
    const drops = Array.isArray(f.dropIds) ? f.dropIds.length : 0;
    const mv = strField(f, "mergedValue");
    return `保留 ${k}${drops ? `（撤回 ${drops} 条）` : ""}${mv ? `：${mv}` : ""}`;
  });
  pushGroup("revokedFacts", "撤销认知 {n}", "remove_circle_outline", "pill-amber", "撤销认知", (f) => strField(f, "key") || strField(f, "id"));
  pushGroup("experiences", "新习惯 +{n}", "auto_fix_high", "pill-green", "新习惯", (e) => strField(e, "guidance") || strField(e, "id"));
  pushGroup("supportedExperiences", "习惯印证 {n}", "thumb_up", "pill-green", "习惯印证", (e) => {
    const cnt = e.supportCount ? `（第 ${e.supportCount} 次）` : "";
    return `${strField(e, "guidance") || strField(e, "id")}${cnt}`;
  });
  pushGroup("retiredExperiences", "淘汰习惯 {n}", "archive", "pill-amber", "淘汰习惯", (e) => strField(e, "guidance") || strField(e, "id"));
  pushGroup("milestones", "纪念日 +{n}", "celebration", "pill-rose", "纪念日", (m) => {
    const dt = strField(m, "eventDate");
    return `${strField(m, "title")}${dt ? `（${dt}）` : ""}`;
  });

  if (raw.familyPulse && typeof raw.familyPulse === "object") {
    const pulse = raw.familyPulse as Record<string, unknown>;
    badges.push({ label: "屋里近况", icon: "home", tone: "pill-accent" });
    details.push({ tag: "屋里近况", text: strField(pulse, "summary") || "已更新近况" });
  }

  return { badges, details, totalChanges: details.length };
}

export function astrolabeValAt(item: { initAtNow: number; halfLifeH: number }, h: number): number {
  return Math.max(0, Math.min(1, item.initAtNow * Math.pow(0.5, h / Math.max(0.5, item.halfLifeH))));
}

export function astrolabeHoursTo(item: { initAtNow: number; halfLifeH: number }, threshold: number): number {
  if (item.initAtNow <= threshold) return 0;
  return Math.max(0.5, item.halfLifeH) * Math.log2(item.initAtNow / threshold);
}

function computeZDepthClient(intensity: number): number {
  const v = Math.max(0, Math.min(1, intensity));
  if (v >= 0.30) return Number((0.08 + 0.28 * Math.min(1, (v - 0.30) / 0.70)).toFixed(2));
  return Number((-0.32 + 0.22 * Math.min(1, (v - 0.10) / 0.20)).toFixed(2));
}

function solveAngleRepulsion(items: AstrolabeStarItem[]): AstrolabeStarItem[] {
  const sorted = items.slice().sort((a, b) => a.angle - b.angle || a.id.localeCompare(b.id));
  const minGap = (32 * Math.PI) / 180;
  for (let iter = 0; iter < 8; iter++) {
    for (let i = 0; i < sorted.length; i++) {
      const cur = sorted[i];
      const nxt = sorted[(i + 1) % sorted.length];
      let diff = nxt.angle - cur.angle;
      if (i === sorted.length - 1) diff += Math.PI * 2;
      if (diff < minGap) {
        const push = (minGap - diff) * 0.5;
        cur.angle -= push;
        nxt.angle += push;
      }
    }
  }
  return items;
}

export function buildClientAstrolabeStars(detail: AgentDetailResponse | null, tickNow = Date.now()): AstrolabeStarItem[] {
  if (!detail) return [];
  const rawById = new Map((detail.affects.raw ?? []).map((r) => [r.id, r]));
  const backendAstro = detail.affects.astrolabe;
  const fromRaw: AstrolabeStarItem[] = [];

  if (Array.isArray(backendAstro) && backendAstro.length > 0) {
    const colorCounters: EmotionColorCounters = { warm: 0, cool: 0, shy: 0, neutral: 0 };
    backendAstro.slice(0, 6).forEach((node: AstrolabeNodeDto) => {
      const raw = rawById.get(node.id);
      const initAtNow = Math.max(0, Math.min(1, Number(node.initAtNow ?? node.intensity ?? 0)));
      if (!Number.isFinite(initAtNow) || initAtNow < 0.10) return;
      const label = String(node.label || node.moodLabel || node.kind || "心境").trim();
      const rawKind = String(node.kind || raw?.kind || "custom");
      const reason = String(node.reason ?? raw?.reason ?? "").trim();
      const rawValence = Number.isFinite(Number(node.valence)) ? Math.max(-1, Math.min(1, Number(node.valence))) : 0;
      const rawArousal = Number.isFinite(Number(node.arousal)) ? Math.max(0, Math.min(1, Number(node.arousal))) : 0.4;
      const hasBackendV2 = typeof node.zAxis === "number" && Number.isFinite(node.zAxis);
      const inferred = hasBackendV2 ? { kind: rawKind, valence: rawValence, arousal: rawArousal } : inferClientCoordsFromLabel(label, rawKind, rawValence, rawArousal);
      const kind = inferred.kind;
      const valence = inferred.valence;
      const arousal = inferred.arousal;
      const hlH = Number.isFinite(Number(node.halfLifeH ?? node.halfLifeHours))
        ? Math.max(0.5, Number(node.halfLifeH ?? node.halfLifeHours))
        : 6;
      const zAxis = hasBackendV2 ? Number(node.zAxis) : computeEmotionZAxis(kind, label, reason);
      const axisTag = node.axisTag || deriveAxisTag(kind, zAxis, valence);
      const color = hasBackendV2 && node.color ? node.color : pickEmotionColor(valence, arousal, kind, colorCounters);
      fromRaw.push({
        id: node.id,
        kind,
        label,
        shortLabel: label.length > 5 ? `${label.slice(0, 5)}…` : label,
        reason,
        color,
        initAtNow,
        halfLifeH: Number(hlH.toFixed(1)),
        valence,
        arousal,
        angle: Number.isFinite(Number(node.angle)) ? Number(node.angle) : Math.atan2(-(arousal - 0.5) * 1.18, valence),
        zDepth: Number.isFinite(Number(node.zDepth)) ? Number(node.zDepth) : computeZDepthClient(initAtNow),
        zAxis,
        axisTag,
        roots: Array.isArray(node.roots) ? node.roots : [],
        startedAt: node.startedAt ?? raw?.started_at ?? null,
        updatedAt: node.updatedAt ?? raw?.updated_at ?? null,
        source: node.source || (raw?.conversation_id === "reflector" ? "reflector" : "direct"),
      });
    });
    return fromRaw;
  }

  // Fallback for pre-restart backend without affects.astrolabe
  const candidates: AstrolabeStarItem[] = [];
  const rawList = detail.affects.raw ?? [];
  for (let i = 0; i < rawList.length; i++) {
    const row = rawList[i];
    if (!row || row.status === "archived") continue;
    const hlMs = Number(row.half_life_ms) || 3600000 * 6;
    const hlH = Math.max(0.5, hlMs / 3600000);
    const elapsedMs = Math.max(0, tickNow - Number(row.started_at || tickNow));
    const base = Number(row.initial_strength || 0) * Math.pow(0.5, elapsedMs / hlMs);
    const factor = row.status === "active" ? 1 : Number(row.residual_factor ?? 0.2);
    const initAtNow = Math.max(0, Math.min(1, base * factor));
    if (!Number.isFinite(initAtNow) || initAtNow < 0.10) continue;
    const label = String(row.mood_label || row.kind || "心境").trim();
    const rawKind = String(row.kind || "custom");
    const reason = String(row.reason || "").trim();
    const rawValence = Number.isFinite(Number(row.valence)) ? Math.max(-1, Math.min(1, Number(row.valence))) : 0;
    const rawArousal = Number.isFinite(Number(row.arousal)) ? Math.max(0, Math.min(1, Number(row.arousal))) : 0.4;
    const { kind, valence, arousal } = inferClientCoordsFromLabel(label, rawKind, rawValence, rawArousal);
    const zAxis = computeEmotionZAxis(kind, label, reason);
    candidates.push({
      id: row.id,
      kind,
      label,
      shortLabel: label.length > 5 ? `${label.slice(0, 5)}…` : label,
      reason,
      color: "#f59e0b",
      initAtNow,
      halfLifeH: Number(hlH.toFixed(1)),
      valence,
      arousal,
      angle: Math.atan2(-(arousal - 0.5) * 1.18, valence),
      zDepth: computeZDepthClient(initAtNow),
      zAxis,
      axisTag: deriveAxisTag(kind, zAxis, valence),
      roots: [],
      startedAt: row.started_at ?? null,
      updatedAt: row.updated_at ?? null,
      source: row.conversation_id === "reflector" ? "reflector" : "direct",
    });
  }
  candidates.sort((a, b) => b.initAtNow - a.initAtNow || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  const picked: AstrolabeStarItem[] = [];
  const colorCounters: EmotionColorCounters = { warm: 0, cool: 0, shy: 0, neutral: 0 };
  for (const c of candidates) {
    const k = c.label.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    picked.push({ ...c, color: pickEmotionColor(c.valence, c.arousal, c.kind, colorCounters) });
    if (picked.length >= 6) break;
  }
  return solveAngleRepulsion(picked);
}

export function detectClientHandovers(stars: AstrolabeStarItem[], horizonHours = 24): MoodHandoverItem[] {
  if (stars.length < 2) return [];
  const hits: MoodHandoverItem[] = [];
  for (let i = 0; i < stars.length; i++) {
    for (let j = i + 1; j < stars.length; j++) {
      const a = stars[i];
      const b = stars[j];
      const rateDiff = (1 / Math.max(0.5, a.halfLifeH)) - (1 / Math.max(0.5, b.halfLifeH));
      if (Math.abs(rateDiff) < 1e-6 || a.initAtNow <= 0.01 || b.initAtNow <= 0.01) continue;
      const t = Math.log2(a.initAtNow / b.initAtNow) / rateDiff;
      if (!Number.isFinite(t) || t <= 0.1 || t > horizonHours) continue;
      const valAtT = astrolabeValAt(a, t);
      if (valAtT < 0.10) continue;
      const before = stars.map((n) => ({ n, v: astrolabeValAt(n, Math.max(0, t - 0.02)) })).sort((x, y) => y.v - x.v);
      const after = stars.map((n) => ({ n, v: astrolabeValAt(n, t + 0.02) })).sort((x, y) => y.v - x.v);
      const prev = before[0]?.n;
      const next = after[0]?.n;
      if (!prev || !next || prev.id === next.id) continue;
      if ((prev.id === a.id && next.id === b.id) || (prev.id === b.id && next.id === a.id)) {
        hits.push({
          atHours: Number(t.toFixed(2)),
          fromId: prev.id,
          fromLabel: prev.label,
          toId: next.id,
          toLabel: next.label,
          intensity: Number(valAtT.toFixed(2)),
        });
      }
    }
  }
  hits.sort((x, y) => x.atHours - y.atHours);
  const out: MoodHandoverItem[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    const key = `${h.fromId}->${h.toId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
    if (out.length >= 3) break;
  }
  return out;
}

function buildShortMoodInsights(ranked: Array<{ s: AstrolabeStarItem; v: number }>, fallbackHeadline: string) {
  const shortTags: MoodShortTagItem[] = [];
  const seenWords = new Set<string>();
  for (const { s, v } of ranked) {
    const words = extractShortMoodWords(s.label, s.kind);
    const polarity: MoodShortTagItem["polarity"] = SHY_KINDS.has(s.kind)
      ? "warm"
      : s.valence > 0.12
        ? "warm"
        : s.valence < -0.12
          ? "cool"
          : "neutral";
    for (const w of words) {
      if (seenWords.has(w)) continue;
      seenWords.add(w);
      shortTags.push({
        label: w,
        starId: s.id,
        polarity,
        color: s.color,
        pct: Math.round(v * 100),
        stage: v >= 0.30 ? "active" : "echo",
      });
      if (shortTags.length >= 5) break;
    }
    if (shortTags.length >= 5) break;
  }

  const warmTags = shortTags.filter((t) => t.polarity === "warm");
  const coolTags = shortTags.filter((t) => t.polarity === "cool");
  const warmWeight = ranked.filter((x) => x.s.valence > 0.12 || SHY_KINDS.has(x.s.kind)).reduce((sum, x) => sum + x.v, 0);
  const coolWeight = ranked.filter((x) => x.s.valence < -0.12 && !SHY_KINDS.has(x.s.kind)).reduce((sum, x) => sum + x.v, 0);
  const totalW = ranked.reduce((sum, x) => sum + x.v, 0) || 1;
  const avgArousal = ranked.reduce((sum, x) => sum + x.s.arousal * x.v, 0) / totalW;

  let chipSummary = "";
  if (warmTags.length > 0 && coolTags.length > 0) {
    chipSummary = warmWeight >= coolWeight
      ? `${warmTags.slice(0, 2).map((t) => t.label).join(" · ")} · 一丝${coolTags[0].label}`
      : `${coolTags[0].label} · 伴着${warmTags[0].label}`;
  } else {
    chipSummary = shortTags.slice(0, 3).map((t) => t.label).join(" · ") || fallbackHeadline;
  }

  let humanHeadline = fallbackHeadline;
  if (warmTags.length > 0 && coolTags.length > 0) {
    const wText = warmTags.slice(0, 2).map((t) => t.label).join("与");
    const cText = coolTags.slice(0, 2).map((t) => t.label).join("、");
    if (Math.abs(warmWeight - coolWeight) < 0.25 && warmWeight >= 0.4 && coolWeight >= 0.4) {
      humanHeadline = `一边是${wText}，一边是${cText}，两头都在心上`;
    } else if (warmWeight > coolWeight) {
      humanHeadline = `${wText}占了上风，心里还记挂着一丝${coolTags[0].label}`;
    } else {
      humanHeadline = `心里正为${cText}揪着，好在还有${wText}托底`;
    }
  } else if (warmTags.length >= 2) {
    const wMain = warmTags.slice(0, 2).map((t) => t.label).join("与");
    const wExtra = warmTags[2] ? `，还带着几分${warmTags[2].label}` : "";
    humanHeadline = avgArousal >= 0.62
      ? `心里满是${wMain}，整个人都轻快跃动着${wExtra}`
      : `此刻心里暖融融的，满是${wMain}${wExtra}`;
  } else if (warmTags.length === 1) {
    humanHeadline = avgArousal >= 0.62
      ? `心里正泛着明快的${warmTags[0].label}`
      : `心里满是${warmTags[0].label}的暖意`;
  } else if (coolTags.length >= 2) {
    const cMain = coolTags.slice(0, 2).map((t) => t.label).join("与");
    humanHeadline = `心头正泛着${cMain}，一时还散不太开`;
  } else if (coolTags.length === 1) {
    humanHeadline = `心里正压着一丝${coolTags[0].label}`;
  } else if (shortTags.length > 0) {
    const nText = shortTags.slice(0, 2).map((t) => t.label).join("与");
    humanHeadline = `此刻心境澄明，透着几分${nText}`;
  }

  return { shortTags, chipSummary, humanHeadline };
}

export function projectClientMoodSpectrum(
  stars: AstrolabeStarItem[],
  hours: number,
  baseSpectrum?: MoodSpectrumSnapshot,
): ProjectedMoodSpectrum {
  const isProjected = hours > 0.05;
  const handovers = baseSpectrum?.handovers?.length && !isProjected
    ? baseSpectrum.handovers
    : detectClientHandovers(stars, 24);

  if (stars.length === 0) {
    return {
      headline: "澄明安然",
      humanHeadline: "心镜澄明，此刻风平浪静",
      chipSummary: "澄明安然",
      shortTags: [],
      narrative: "此刻心绪平和，尚无明显波澜",
      primary: null,
      companions: [],
      tension: { kind: "calm", label: "波澜轻缓", pairs: [] },
      energy: { kind: "calm", label: "平和舒缓", familyLabel: "心境平和", avgValence: 0, avgArousal: 0.3 },
      echoLine: "",
      handovers: [],
      avgValence: 0,
      avgArousal: 0.3,
      warmthHint: "neutral",
      activeCount: 0,
      echoCount: 0,
      isProjected,
    };
  }

  const ranked = stars
    .map((s) => ({ s, v: astrolabeValAt(s, hours) }))
    .filter((x) => x.v >= 0.10)
    .sort((a, b) => b.v - a.v || a.s.id.localeCompare(b.s.id));

  if (ranked.length === 0) {
    return {
      headline: "澄明安然",
      humanHeadline: isProjected ? `预计 +${hours.toFixed(1)}h 后诸绪渐平` : "心镜澄明，此刻风平浪静",
      chipSummary: "澄明安然",
      shortTags: [],
      narrative: isProjected ? `预计 +${hours.toFixed(1)}h 后诸绪渐平` : "此刻心绪平和，尚无明显波澜",
      primary: null,
      companions: [],
      tension: { kind: "calm", label: "波澜已平", pairs: [] },
      energy: { kind: "calm", label: "沉静安宁", familyLabel: "心境平和", avgValence: 0, avgArousal: 0.25 },
      echoLine: "",
      handovers,
      avgValence: 0,
      avgArousal: 0.25,
      warmthHint: "neutral",
      activeCount: 0,
      echoCount: 0,
      isProjected,
    };
  }

  const active = ranked.filter((x) => x.v >= 0.30);
  const echo = ranked.filter((x) => x.v < 0.30);
  const totalW = ranked.reduce((sum, x) => sum + x.v, 0) || 1;
  const avgValence = Number((ranked.reduce((sum, x) => sum + x.s.valence * x.v, 0) / totalW).toFixed(2));
  const avgArousal = Number((ranked.reduce((sum, x) => sum + x.s.arousal * x.v, 0) / totalW).toFixed(2));
  const warmthHint: ProjectedMoodSpectrum["warmthHint"] = avgValence > 0.25
    ? "warm"
    : avgValence < -0.25
      ? "soft_concerned"
      : "calm";

  const clientInsights = buildShortMoodInsights(ranked, baseSpectrum?.headline || ranked[0].s.label);
  if (!isProjected && baseSpectrum) {
    return {
      ...baseSpectrum,
      humanHeadline: baseSpectrum.humanHeadline || clientInsights.humanHeadline,
      chipSummary: baseSpectrum.chipSummary || clientInsights.chipSummary,
      shortTags: baseSpectrum.shortTags?.length ? baseSpectrum.shortTags : clientInsights.shortTags,
      handovers: baseSpectrum.handovers?.length ? baseSpectrum.handovers : handovers,
      avgValence,
      avgArousal,
      warmthHint,
      activeCount: active.length,
      echoCount: echo.length,
      isProjected: false,
    };
  }

  let headline = ranked[0].s.label;
  let compPool: typeof ranked = [];
  if (active.length >= 2 && active[1].v >= active[0].v * 0.48) {
    headline = `${active[0].s.label} · ${active[1].s.label}`;
    compPool = active.slice(2, 4);
  } else if (active.length >= 1) {
    headline = active[0].s.label;
    compPool = active.length > 1 ? active.slice(1, 4) : echo.slice(0, 2);
  } else {
    headline = `${echo[0].s.label} · 余温`;
    compPool = echo.slice(1, 3);
  }

  const insights = buildShortMoodInsights(ranked, headline);
  const companions = compPool.map(({ s, v }) => ({
    id: s.id,
    label: s.label,
    phrase: v < 0.42 ? `一丝${s.label}` : `伴着${s.label}`,
    intensity: Number(v.toFixed(2)),
    color: s.color,
  }));

  const pairs: MoodTensionPair[] = [];
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const a = ranked[i];
      const b = ranked[j];
      if (a.v < 0.15 || b.v < 0.15) continue;
      let pos: typeof a | null = null;
      let neg: typeof a | null = null;
      if (a.s.valence >= 0.18 && b.s.valence <= -0.15) { pos = a; neg = b; }
      else if (b.s.valence >= 0.18 && a.s.valence <= -0.15) { pos = b; neg = a; }
      if (!pos || !neg) continue;
      pairs.push({
        key: `${pos.s.id}::${neg.s.id}`,
        fromId: pos.s.id,
        toId: neg.s.id,
        fromLabel: pos.s.label,
        toLabel: neg.s.label,
        strength: Number(Math.min(pos.v, neg.v).toFixed(2)),
        isShySweet: SHY_KINDS.has(neg.s.kind),
      });
    }
  }
  pairs.sort((x, y) => y.strength - x.strength);

  const nonShy = pairs.filter((p) => !p.isShySweet);
  const tensionKind = nonShy.some((p) => p.strength >= 0.32) || active.some((x) => x.s.kind === "bittersweet")
    ? "polar"
    : nonShy.length > 0
      ? "woven"
      : pairs.some((p) => p.isShySweet)
        ? "shy_sweet"
        : active.length >= 2
          ? "layered"
          : active.length === 1
            ? "focused"
            : "linger";
  const tensionLabels: Record<string, string> = {
    polar: "百感交集",
    woven: "正负交织",
    shy_sweet: "欢喜微羞",
    layered: "多绪交织",
    focused: "心绪明朗",
    linger: "余韵轻漾",
  };

  const energyKind = avgArousal >= 0.72 ? "high" : avgArousal >= 0.54 ? "lively" : avgArousal >= 0.34 ? "warm_flow" : "quiet";
  const energyLabel = energyKind === "high" ? "激昂澎湃" : energyKind === "lively" ? "轻快跃动" : energyKind === "warm_flow" ? "温润流转" : "沉静安宁";

  let familyLabel = "澄明 · 平衡";
  if (tensionKind === "polar") familyLabel = "百感交集";
  else if (tensionKind === "shy_sweet") familyLabel = "欢喜 · 微羞";
  else if (SHY_KINDS.has(ranked[0].s.kind)) familyLabel = "羞涩 · 微澜";
  else if (tensionKind === "woven") familyLabel = "悲欣 · 交织";
  else if (avgValence >= 0.12 && avgArousal >= 0.50) familyLabel = "欢愉 · 跃动";
  else if (avgValence >= 0.12) familyLabel = "温润 · 安宁";
  else if (avgValence <= -0.12 && avgArousal >= 0.52) familyLabel = "紧绷 · 悬心";
  else if (avgValence <= -0.12) familyLabel = "低回 · 牵挂";

  const echoLine = echo.length > 0
    ? `余温：${echo.slice(0, 2).map((e) => `${e.s.label}（${Math.round(e.v * 100)}%）`).join("、")}仍在慢慢淡去`
    : "";

  const parts: string[] = [];
  if (companions.length > 0) parts.push(`夹着${companions.map((c) => c.phrase).join("、")}`);
  parts.push(tensionLabels[tensionKind]);
  parts.push(energyLabel);
  if (echoLine) parts.push(echoLine);

  return {
    headline,
    humanHeadline: insights.humanHeadline,
    chipSummary: insights.chipSummary,
    shortTags: insights.shortTags,
    narrative: parts.join(" · "),
    primary: {
      id: ranked[0].s.id,
      label: ranked[0].s.label,
      kind: ranked[0].s.kind,
      intensity: Number(ranked[0].v.toFixed(2)),
      color: ranked[0].s.color,
    },
    companions,
    tension: { kind: tensionKind, label: tensionLabels[tensionKind], pairs },
    energy: { kind: energyKind, label: energyLabel, familyLabel, avgValence, avgArousal },
    echoLine,
    handovers,
    avgValence,
    avgArousal,
    warmthHint,
    activeCount: active.length,
    echoCount: echo.length,
    isProjected,
  };
}
