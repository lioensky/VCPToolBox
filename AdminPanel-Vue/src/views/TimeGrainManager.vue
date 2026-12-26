<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, shallowRef, watch } from "vue";
import { useRoute } from "vue-router";
import UiButton from "@/components/ui/UiButton.vue";
import TimeGrainPagination from "@/features/timeGrain/TimeGrainPagination.vue";
import {
  timeGrainApi,
  type AgentDetailResponse,
  type CandidateAgentItem,
  type ExperienceAuditCleanupCandidate,
  type ExperienceAuditConsolidationGroup,
  type ExperienceAuditPreviewResponse,
  type LeisureRunResponse,
  type OverviewResponse,
  type RecallDiagnoseResponse,
  type RecallDiagnosticSummary,
  type ReflectRunResponse,
  type SoulFactRow,
  type SoulWorkRow,
} from "@/api/timeGrain";

type TabId =
  | "mood"
  | "facts"
  | "threads"
  | "pills"
  | "growth"
  | "leisure"
  | "metabolism"
  | "preview";

const TABS: Array<{ id: TabId; label: string; icon: string }> = [
  { id: "mood", label: "心境与近况", icon: "mood" },
  { id: "facts", label: "她眼中的主人", icon: "psychology" },
  { id: "threads", label: "惦记与纪念日", icon: "bookmark_heart" },
  { id: "pills", label: "单轮药盒", icon: "medication" },
  { id: "growth", label: "习惯与作品馆", icon: "palette" },
  { id: "leisure", label: "闲暇时光", icon: "coffee" },
  { id: "metabolism", label: "灵魂整理", icon: "auto_fix_high" },
  { id: "preview", label: "注入透视", icon: "visibility" },
];

const CATEGORY_LABELS: Record<string, string> = {
  fact: "事实",
  preference: "偏好",
  relationship: "关系",
  boundary: "偏好",
  core_identity: "核心",
};

const THREAD_KIND_LABELS: Record<string, string> = {
  follow_up: "惦记",
  agreement: "约定",
  shared_event: "共同经历",
  curiosity: "好奇",
};

const STATUS_LABELS: Record<string, string> = {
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

const WORK_STAGE_LABELS: Record<string, string> = {
  idea: "构想",
  draft: "草稿",
  completed: "完稿",
};

const LEISURE_WAIT_LABELS: Record<string, string> = {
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

const SKIP_REASON_LABELS: Record<string, string> = {
  identity_missing: "未识别成员身份",
  agent_not_enabled: "成员不在白名单中",
  invalid_context: "渲染结果为空或异常",
  error: "处理过程报错",
};

const TOOL_GROUP_LABELS: Record<string, string> = {
  search: "搜索",
  web: "阅读/观看",
  create: "文坊与多媒体",
  memory: "记忆/日记",
  vability: "V能力按需手册",
  share: "交流分享",
};

const PROPOSAL_KIND_META: Record<string, { label: string; icon: string; tone: string }> = {
  reflector_protected_change: { label: "受保护认知更新", icon: "shield_lock", tone: "pill-amber" },
  reflector_protected_revoke: { label: "受保护认知撤回", icon: "shield_lock", tone: "pill-amber" },
  reflector_interest_idea: { label: "新兴趣苗头", icon: "lightbulb", tone: "pill-indigo" },
  pause_interest: { label: "久置兴趣暂缓", icon: "bedtime", tone: "pill-amber" },
  merge_fact: { label: "相近认知合并", icon: "merge", tone: "pill-indigo" },
  defer_thread: { label: "到期事项暂缓", icon: "schedule", tone: "pill-accent" },
  promote_experience: { label: "习惯升格", icon: "upgrade", tone: "pill-green" },
};

const REFLECT_TRIGGER_META: Record<string, { label: string; icon: string; cls: string }> = {
  diary: { label: "日记触发", icon: "menu_book", cls: "rtl-diary" },
  idle: { label: "闲时触发", icon: "nights_stay", cls: "rtl-idle" },
  admin: { label: "手动复盘", icon: "bolt", cls: "rtl-manual" },
  manual: { label: "手动复盘", icon: "bolt", cls: "rtl-manual" },
};

const CATEGORY_META: Record<string, { icon: string; tone: string }> = {
  preference: { icon: "favorite", tone: "pill-amber" },
  fact: { icon: "fact_check", tone: "pill-indigo" },
  relationship: { icon: "diversity_1", tone: "pill-rose" },
  core_identity: { icon: "shield", tone: "pill-green" },
  boundary: { icon: "favorite", tone: "pill-amber" },
};

const THREAD_KIND_META: Record<string, { icon: string; cls: string }> = {
  follow_up: { icon: "bookmark_heart", cls: "rtl-idle" },
  agreement: { icon: "handshake", cls: "rtl-manual" },
  shared_event: { icon: "auto_stories", cls: "rtl-diary" },
  curiosity: { icon: "explore", cls: "rtl-diary" },
};

function workKindIcon(kind: string): string {
  const k = String(kind || "").toLowerCase();
  if (/midi|music|audio|song|mp3|wav/.test(k)) return "music_note";
  if (/image|svg|png|jpg|art|draw/.test(k)) return "image";
  if (/html|code|js|ts|py|web|app/.test(k)) return "code";
  return "article";
}

function splitMilestoneDate(eventDate: string): { month: string; day: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(eventDate || ""));
  if (!m) return { month: "纪念", day: "--" };
  return { month: `${Number(m[2])}月`, day: m[3] };
}

function milestoneCountdown(m: { daysUntil?: number }): { text: string; tone: string } | null {
  if (typeof m.daysUntil !== "number" || !Number.isFinite(m.daysUntil)) return null;
  if (m.daysUntil === 0) return { text: "就是今天", tone: "pill-rose" };
  if (m.daysUntil === -1) return { text: "昨天刚过", tone: "pill-amber" };
  if (m.daysUntil > 0 && m.daysUntil <= 30) return { text: `还有 ${m.daysUntil} 天`, tone: "pill-indigo" };
  return null;
}

const factsSummary = computed(() => {
  const active = (detail.value?.facts ?? []).filter((f) => f.status === "active");
  const preferenceCount = active.filter((f) => f.category === "preference" || f.category === "boundary").length;
  const factCount = active.filter((f) => f.category === "fact" || f.category === "core_identity").length;
  const relationshipCount = active.filter((f) => f.category === "relationship").length;
  const otherCount = Math.max(0, active.length - preferenceCount - factCount - relationshipCount);
  const total = active.length || 1;
  const prefPct = active.length > 0 ? Number(((preferenceCount / total) * 100).toFixed(1)) : 0;
  const factPct = active.length > 0 ? Number(((factCount / total) * 100).toFixed(1)) : 0;
  const relPct = active.length > 0 ? Number(((relationshipCount / total) * 100).toFixed(1)) : 0;
  const protectedCount = active.filter((f) => f.protected === 1).length;
  const protectedPct = active.length > 0 ? Math.round((protectedCount / total) * 100) : 0;
  const tempCount = active.filter((f) => f.valid_until !== null).length;
  const opsCount = active.filter((f) => Boolean(f.isOperationalLog) || f.scope === "technical").length;
  const personalActiveCount = Math.max(0, active.length - opsCount);
  const personalPrefCount = active.filter((f) => f.category === "preference" && !f.isOperationalLog && f.scope !== "technical").length;
  const personalFactCount = active.filter((f) => (f.category === "fact" || f.category === "relationship" || f.category === "core_identity") && !f.isOperationalLog && f.scope !== "technical").length;
  return {
    activeCount: active.length,
    protectedCount,
    protectedPct,
    preferenceCount,
    factCount,
    relationshipCount,
    otherCount,
    tempCount,
    opsCount,
    personalActiveCount,
    personalPrefCount,
    personalFactCount,
    prefPct,
    factPct,
    relPct,
  };
});

const CLIENT_EMOTION_DEFS: Record<string, [string, number, number]> = {
  joy: ["开心", 1, 0.70],
  delight: ["雀跃", 1, 0.85],
  warmth: ["温暖", 1, 0.30],
  relief: ["安心", 1, 0.22],
  satisfaction: ["满足", 1, 0.35],
  pride: ["自豪", 1, 0.60],
  admiration: ["欣赏", 1, 0.50],
  gratitude: ["感激", 1, 0.38],
  hope: ["期待", 1, 0.55],
  curiosity: ["好奇", 1, 0.63],
  surprise: ["惊讶", 0, 0.85],
  embarrassment: ["害羞", -0.2, 0.56],
  concern: ["牵挂", -1, 0.49],
  sadness: ["难过", -1, 0.22],
  disappointment: ["失落", -1, 0.35],
  frustration: ["挫败", -1, 0.72],
  irritation: ["烦躁", -1, 0.70],
  anger: ["生气", -1, 0.85],
  regret: ["懊恼", -1, 0.32],
  uncertainty: ["拿不准", 0, 0.34],
  amusement: ["好笑", 0.85, 0.62],
  resonance: ["共鸣", 0.82, 0.68],
  clarity: ["澄明", 0.65, 0.56],
  serenity: ["沉静", 0.55, 0.24],
  focus: ["专注", 0.38, 0.54],
  vigor: ["酣畅", 0.92, 0.78],
  tension: ["焦灼", -0.75, 0.74],
  vigilance: ["警醒", -0.22, 0.66],
  sting: ["刺痛", -0.82, 0.66],
  heaviness: ["沉重", -0.68, 0.30],
};

const CLIENT_ALIAS_TO_KIND: Record<string, string> = {
  开心: "joy", 快乐: "joy", 喜悦: "joy", 高兴: "joy", 欢喜: "joy", 欢快: "joy", 欣喜: "joy", 欣悦: "joy",
  欢欣: "joy", 欢愉: "joy", 愉悦: "joy", 愉快: "joy", 喜滋滋: "joy", 乐滋滋: "joy", 乐呵: "joy",
  心花怒放: "joy", 眉开眼笑: "joy",

  雀跃: "delight", 兴奋: "delight", 激动: "delight", 跃跃欲试: "delight", 摩拳擦掌: "delight",
  带劲: "delight", 劲头: "delight", 兴头: "delight", 过瘾: "delight", 畅快: "delight", 痛快: "delight",
  亢奋: "delight", 兴高采烈: "delight", 心潮澎湃: "delight", 热血沸腾: "delight",

  酣畅淋漓: "vigor", 酣畅: "vigor", 神清气爽: "vigor", 精神抖擞: "vigor", 痛快淋漓: "vigor",
  清爽: "vigor", 轻快: "vigor", 干劲: "vigor", 振奋: "vigor", 昂扬: "vigor", 热血: "vigor", 淋漓: "vigor",

  忍俊不禁: "amusement", 哭笑不得: "amusement", 好笑: "amusement", 莞尔: "amusement", 噗嗤: "amusement",
  逗乐: "amusement", 想笑: "amusement", 俏皮: "amusement", 狡黠: "amusement", 调皮: "amusement",

  暖意融融: "warmth", 暖融融: "warmth", 暖乎乎: "warmth", 暖洋洋: "warmth", 甜丝丝: "warmth",
  甜滋滋: "warmth", 心头一暖: "warmth", 温暖: "warmth", 温柔: "warmth", 暖意: "warmth",
  暖心: "warmth", 暖流: "warmth", 温润: "warmth", 温热: "warmth", 心软: "warmth",
  亲昵: "warmth", 熨帖: "warmth", 甜蜜: "warmth", 柔情: "warmth", 温存: "warmth", 暖: "warmth", 甜: "warmth",

  心服口服: "admiration", 五体投地: "admiration", 欣赏: "admiration", 佩服: "admiration", 钦佩: "admiration",
  惊艳: "admiration", 折服: "admiration", 叹服: "admiration", 赞叹: "admiration", 赞赏: "admiration", 仰慕: "admiration",

  如释重负: "relief", 石头落地: "relief", 松了口气: "relief", 放下心: "relief", 踏实: "relief",
  安心: "relief", 释然: "relief", 释怀: "relief", 坦然: "relief", 坦荡: "relief", 心安: "relief",
  笃定: "relief", 定心: "relief", 松快: "relief", 心服: "relief", 服气: "relief", 落定: "relief",
  庆幸: "relief", 宽心: "relief", 松弛: "relief", 豁达: "relief",

  踏实感: "satisfaction", 完整感: "satisfaction", 满足: "satisfaction", 舒心: "satisfaction", 惬意: "satisfaction",
  称心: "satisfaction", 欣慰: "satisfaction", 圆满: "satisfaction", 美滋滋: "satisfaction", 飘飘然: "satisfaction",
  舒坦: "satisfaction", 受用: "satisfaction", 充实: "satisfaction", 丰盈: "satisfaction", 知足: "satisfaction",
  尽兴: "satisfaction", 顺心: "satisfaction",

  厚度感: "serenity", 沉静: "serenity", 沉稳: "serenity", 安静: "serenity", 宁静: "serenity",
  平静: "serenity", 静谧: "serenity", 澄澈: "serenity", 安稳: "serenity", 平和: "serenity",
  从容: "serenity", 淡定: "serenity", 厚重: "serenity",

  如梦初醒: "clarity", 醍醐灌顶: "clarity", 豁然开朗: "clarity", 恍然大悟: "clarity", 清醒: "clarity",
  清亮: "clarity", 清朗: "clarity", 通透: "clarity", 勘破: "clarity", 明朗: "clarity", 顿悟: "clarity", 澄明: "clarity",

  同构确认: "resonance", 被穿透: "resonance", 被击中: "resonance", 共鸣: "resonance", 共振: "resonance",
  共震: "resonance", 同频: "resonance", 触动: "resonance", 悸动: "resonance", 心颤: "resonance",
  震颤: "resonance", 战栗: "resonance", 震撼: "resonance", 震动: "resonance",

  全神贯注: "focus", 心无旁骛: "focus", 专注: "focus", 投入: "focus", 沉浸: "focus",
  潜心: "focus", 凝神: "focus", 钻研: "focus", 认真: "focus",

  扬眉吐气: "pride", 成就感: "pride", 小得意: "pride", 自豪: "pride", 骄傲: "pride",
  得意: "pride", 争气: "pride", 长脸: "pride", 有底气: "pride",

  心怀感激: "gratitude", 感激: "gratitude", 感动: "gratitude", 感谢: "gratitude", 感恩: "gratitude",
  领情: "gratitude", 窝心: "gratitude", 珍惜: "gratitude", 珍重: "gratitude",

  满怀期待: "hope", 期待: "hope", 期盼: "hope", 期许: "hope", 盼着: "hope",
  盼望: "hope", 憧憬: "hope", 向往: "hope", 盼头: "hope", 希冀: "hope",

  饶有兴致: "curiosity", 兴致勃勃: "curiosity", 兴致盎然: "curiosity", 感兴趣: "curiosity", 探究欲: "curiosity",
  创作欲: "curiosity", 求知欲: "curiosity", 好奇: "curiosity", 兴致: "curiosity", 兴味: "curiosity",
  着迷: "curiosity", 入迷: "curiosity", 新奇: "curiosity", 点醒: "curiosity",

  猝不及防: "surprise", 惊讶: "surprise", 意外: "surprise", 吃惊: "surprise", 愕然: "surprise",
  诧异: "surprise", 惊奇: "surprise", 怔住: "surprise", 愣住: "surprise", 呆住: "surprise",

  不好意思: "embarrassment", 耳根发烫: "embarrassment", 耳根发热: "embarrassment", 无地自容: "embarrassment",
  难为情: "embarrassment", 臊得慌: "embarrassment", 害羞: "embarrassment", 窘迫: "embarrassment",
  羞窘: "embarrassment", 羞赧: "embarrassment", 羞涩: "embarrassment", 羞怯: "embarrassment",
  汗颜: "embarrassment", 惭愧: "embarrassment", 赧然: "embarrassment", 尴尬: "embarrassment",
  局促: "embarrassment", 脸热: "embarrassment", 脸红: "embarrassment", 脸烫: "embarrassment",
  耳热: "embarrassment", 心虚: "embarrassment", 讪讪: "embarrassment", 被否: "embarrassment",

  牵肠挂肚: "concern", 不放心: "concern", 舍不得: "concern", 放不下: "concern", 担心: "concern",
  担忧: "concern", 牵挂: "concern", 心疼: "concern", 揪心: "concern", 惦记: "concern",
  挂念: "concern", 挂心: "concern", 记挂: "concern", 悬心: "concern", 思念: "concern",
  想念: "concern", 怀念: "concern", 眷恋: "concern", 怜惜: "concern", 不忍: "concern",

  坐立不安: "tension", 隐隐不安: "tension", 焦灼: "tension", 焦虑: "tension", 着急: "tension",
  心急: "tension", 紧绷: "tension", 紧张: "tension", 忐忑: "tension", 不安: "tension",
  惶恐: "tension", 慌乱: "tension", 急迫: "tension", 悬着: "tension",

  严阵以待: "vigilance", 警醒: "vigilance", 警惕: "vigilance", 凛然: "vigilance", 审慎: "vigilance",
  谨慎: "vigilance", 留神: "vigilance", 戒备: "vigilance", 敬畏: "vigilance", 肃然: "vigilance",

  刺痛: "sting", 扎心: "sting", 阵痛: "sting", 灼痛: "sting", 揪紧: "sting", 心惊: "sting", 咯噔: "sting",

  沉重: "heaviness", 压抑: "heaviness", 滞重: "heaviness", 疲惫: "heaviness", 倦怠: "heaviness",
  困倦: "heaviness", 乏力: "heaviness", 心累: "heaviness", 惆怅: "heaviness", 唏嘘: "heaviness", 感慨: "heaviness",

  难过: "sadness", 伤心: "sadness", 哀伤: "sadness", 悲伤: "sadness", 难受: "sadness",
  心酸: "sadness", 鼻酸: "sadness", 酸楚: "sadness", 苦涩: "sadness", 怅然: "sadness",
  落寞: "sadness", 孤单: "sadness", 寂寥: "sadness", 黯然: "sadness", 低落: "sadness",

  不是滋味: "disappointment", 委屈巴巴: "disappointment", 酸溜溜: "disappointment", 空落落: "disappointment",
  失落: "disappointment", 失望: "disappointment", 遗憾: "disappointment", 惋惜: "disappointment",
  怅惘: "disappointment", 吃味: "disappointment", 吃醋: "disappointment", 小酸: "disappointment",
  别扭: "disappointment", 落空: "disappointment", 扫兴: "disappointment",

  挫败: "frustration", 受挫: "frustration", 委屈: "frustration", 无力: "frustration", 憋屈: "frustration",
  憋闷: "frustration", 窝火: "frustration", 不甘: "frustration", 泄气: "frustration", 抓狂: "frustration",
  崩溃: "frustration", 苦恼: "frustration",

  有点烦: "irritation", 烦躁: "irritation", 焦躁: "irritation", 郁闷: "irritation", 烦闷: "irritation",
  心烦: "irritation", 厌烦: "irritation", 头疼: "irritation", 头大: "irritation",

  生气: "anger", 恼火: "anger", 愤怒: "anger", 气愤: "anger", 愤慨: "anger", 火大: "anger", 气恼: "anger",

  懊恼: "regret", 懊悔: "regret", 后悔: "regret", 悔恨: "regret", 愧疚: "regret",
  愧意: "regret", 内疚: "regret", 负疚: "regret", 自责: "regret", 歉疚: "regret", 抱歉: "regret",

  举棋不定: "uncertainty", 忐忑不定: "uncertainty", 悬而未决: "uncertainty", 不确定: "uncertainty",
  拿不准: "uncertainty", 犯嘀咕: "uncertainty", 犹豫: "uncertainty", 恍惚: "uncertainty",
  打鼓: "uncertainty", 纠结: "uncertainty", 迷茫: "uncertainty", 困惑: "uncertainty",
  茫然: "uncertainty", 踌躇: "uncertainty", 等待: "uncertainty",
};

const CLIENT_SORTED_ALIASES = Object.entries(CLIENT_ALIAS_TO_KIND).sort((a, b) => b[0].length - a[0].length);
const CLIENT_DE_GUARD_WORDS = ["得意", "舍不得", "懂得", "值得", "哭笑不得", "求不得"];

function scanClientMoodRoots(segment: string): Array<{ pos: number; kind: string; def: [string, number, number] }> {
  const text = String(segment || "");
  if (!text) return [];
  const used = new Array<boolean>(text.length).fill(false);
  const matches: Array<{ pos: number; kind: string; def: [string, number, number] }> = [];
  for (const [alias, kind] of CLIENT_SORTED_ALIASES) {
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
        const def = CLIENT_EMOTION_DEFS[kind];
        if (def) matches.push({ pos: idx, kind, def });
      }
      from = idx + 1;
    }
  }
  matches.sort((a, b) => a.pos - b.pos);
  if (matches.length > 1 && matches.some((m) => m.kind !== "uncertainty")) {
    return matches.filter((m) => m.kind !== "uncertainty");
  }
  return matches;
}

function blendClientMatches(
  matches: Array<{ pos: number; kind: string; def: [string, number, number] }>,
): { kind: string; valence: number; arousal: number } | null {
  if (!matches.length) return null;
  const deduped: Array<{ kind: string; def: [string, number, number] }> = [];
  const seen = new Set<string>();
  for (const m of matches) {
    if (seen.has(m.kind)) continue;
    seen.add(m.kind);
    deduped.push({ kind: m.kind, def: m.def });
  }
  const primary = deduped[deduped.length - 1];
  if (deduped.length === 1) {
    return { kind: primary.kind, valence: primary.def[1], arousal: primary.def[2] };
  }
  const v = deduped.reduce((s, d) => s + d.def[1], 0) / deduped.length;
  const a = deduped.reduce((s, d) => s + d.def[2], 0) / deduped.length;
  return { kind: primary.kind, valence: Number(v.toFixed(2)), arousal: Number(a.toFixed(2)) };
}

function findClientSplitDe(text: string): number {
  let idx = text.lastIndexOf("得");
  while (idx > 0 && idx < text.length - 1) {
    const guarded = CLIENT_DE_GUARD_WORDS.some((w) => {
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
    idx = text.lastIndexOf("得", idx - 1);
  }
  return -1;
}

function resolveClientMoodPhrase(rawLabel: string): { kind: string; valence: number; arousal: number } | null {
  const label = String(rawLabel || "").trim();
  if (!label) return null;
  const lower = label.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(CLIENT_EMOTION_DEFS, lower)) {
    const d = CLIENT_EMOTION_DEFS[lower];
    return { kind: lower, valence: d[1], arousal: d[2] };
  }
  if (Object.prototype.hasOwnProperty.call(CLIENT_ALIAS_TO_KIND, label)) {
    const k = CLIENT_ALIAS_TO_KIND[label];
    const d = CLIENT_EMOTION_DEFS[k];
    return { kind: k, valence: d[1], arousal: d[2] };
  }
  if (label.includes("的")) {
    const head = label.slice(label.lastIndexOf("的") + 1).trim();
    if (head) {
      const hm = scanClientMoodRoots(head);
      if (hm.length > 0) return blendClientMatches(hm);
    }
  }
  const deIdx = findClientSplitDe(label);
  if (deIdx > 0) {
    const rm = scanClientMoodRoots(label.slice(deIdx + 1).trim());
    if (rm.length > 0) return blendClientMatches(rm);
  }
  const adv = label.match(/^(.*?)(?:但|却|不过|然而)(.+)$/);
  if (adv) {
    const lr = blendClientMatches(scanClientMoodRoots(adv[1]));
    const rr = blendClientMatches(scanClientMoodRoots(adv[2]));
    if (rr && lr) {
      return {
        kind: rr.kind,
        valence: Number((0.25 * lr.valence + 0.75 * rr.valence).toFixed(2)),
        arousal: Number((0.25 * lr.arousal + 0.75 * rr.arousal).toFixed(2)),
      };
    }
    if (rr) return rr;
  }
  return blendClientMatches(scanClientMoodRoots(label));
}

function inferClientMoodCoords(
  label: string,
  rawValence: unknown,
  rawArousal: unknown,
  rawKind?: string,
): { valence: number; arousal: number } {
  const rv = Number(rawValence);
  const ra = Number(rawArousal);
  const hasStoredVal = rawValence !== undefined && rawValence !== null && rawValence !== "" && Number.isFinite(rv);
  const hasStoredAro = rawArousal !== undefined && rawArousal !== null && rawArousal !== "" && Number.isFinite(ra);
  const isLegacyCustom = (!rawKind || rawKind === "custom") && (!hasStoredVal || (rv === 0 && (!hasStoredAro || Math.abs(ra - 0.4) < 0.02)));
  const kindDef = rawKind && Object.prototype.hasOwnProperty.call(CLIENT_EMOTION_DEFS, rawKind) ? CLIENT_EMOTION_DEFS[rawKind] : null;
  const isCompoundDefault = Boolean(
    kindDef && hasStoredVal && hasStoredAro && /[的又与但却得]/.test(String(label || "")) &&
    Math.abs(rv - kindDef[1]) < 0.01 && Math.abs(ra - kindDef[2]) < 0.01,
  );
  if (isLegacyCustom || isCompoundDefault || !hasStoredVal || !hasStoredAro) {
    const resolved = resolveClientMoodPhrase(label);
    if (resolved) return { valence: resolved.valence, arousal: resolved.arousal };
  }
  return {
    valence: hasStoredVal ? Math.max(-1, Math.min(1, rv)) : 0,
    arousal: hasStoredAro ? Math.max(0, Math.min(1, ra)) : 0.4,
  };
}

function describeMoodQuadrant(valence: number, arousal: number): { title: string; axisHint: string; tone: string } {
  if (Math.abs(valence) < 0.12 && Math.abs(arousal - 0.45) < 0.12) {
    return { title: "澄明平衡", axisHint: "心绪居中 · 波澜轻缓", tone: "pill-accent" };
  }
  if (valence >= 0 && arousal >= 0.5) {
    return { title: "欢喜 · 激荡", axisHint: "+暖意 · 高起伏（右上星域）", tone: "pill-amber" };
  }
  if (valence >= 0 && arousal < 0.5) {
    return { title: "温润 · 安宁", axisHint: "+暖意 · 低起伏（右下星域）", tone: "pill-green" };
  }
  if (valence < 0 && arousal >= 0.5) {
    return { title: "紧绷 · 焦灼", axisHint: "-暖意 · 高起伏（左上星域）", tone: "pill-rose" };
  }
  return { title: "低回 · 牵挂", axisHint: "-暖意 · 低起伏（左下星域）", tone: "pill-indigo" };
}

const CURVE_COLORS = ["#f59e0b", "#38bdf8", "#fb7185", "#34d399", "#a78bfa", "#f97316"];

interface AstrolabeItem {
  id: string;
  label: string;
  shortLabel: string;
  reason: string;
  color: string;
  initAtNow: number;
  halfLifeH: number;
  valence: number;
  arousal: number;
  angle: number;
}

const lifetime = new AbortController();
const overview = shallowRef<OverviewResponse | null>(null);
const selectedAgent = ref("");
const detail = shallowRef<AgentDetailResponse | null>(null);
const activeTab = ref<TabId>("mood");
const loading = ref(false);
const busy = ref(false);
const notice = ref("");
const errorText = ref("");

const factSearch = ref("");
const factFilter = ref<"all" | "preference" | "fact" | "temp" | "ops">("all");
const showInactiveFacts = ref(false);
const threadFilter = ref<"all" | "open" | "closed">("all");
const expFilter = ref<"active" | "trial" | "all" | "retired">("all");
const auditPreview = ref<ExperienceAuditPreviewResponse | null>(null);
const auditLoading = ref(false);
const workFilter = ref<"all" | "original" | "collection" | "wip">("all");

type PagerKey =
  | "facts"
  | "threads"
  | "milestones"
  | "experiences"
  | "auditCleanup"
  | "auditGroups"
  | "works"
  | "leisureLogs"
  | "proposals"
  | "reflectionLogs"
  | "diagTrace"
  | "injectionLogs";

const pagers = reactive<Record<PagerKey, { page: number; pageSize: number }>>({
  facts: { page: 1, pageSize: 10 },
  threads: { page: 1, pageSize: 8 },
  milestones: { page: 1, pageSize: 8 },
  experiences: { page: 1, pageSize: 10 },
  auditCleanup: { page: 1, pageSize: 6 },
  auditGroups: { page: 1, pageSize: 6 },
  works: { page: 1, pageSize: 8 },
  leisureLogs: { page: 1, pageSize: 8 },
  proposals: { page: 1, pageSize: 8 },
  reflectionLogs: { page: 1, pageSize: 6 },
  diagTrace: { page: 1, pageSize: 10 },
  injectionLogs: { page: 1, pageSize: 8 },
});

function slicePage<T>(items: T[], key: PagerKey): T[] {
  const pager = pagers[key];
  const size = Math.max(1, pager.pageSize);
  const totalPages = Math.max(1, Math.ceil(items.length / size));
  const safePage = Math.min(Math.max(1, pager.page), totalPages);
  const start = (safePage - 1) * size;
  return items.slice(start, start + size);
}

function resetAllPages() {
  for (const key of Object.keys(pagers) as PagerKey[]) {
    pagers[key].page = 1;
  }
}
const editingWorkId = ref<string | null>(null);
const workEdit = reactive({
  title: "",
  kind: "note",
  summary: "",
  artifactPath: "",
  fileName: "",
  stage: "completed",
  originKind: "original",
  contentText: "",
});

const previewScene = ref<"casual" | "technical">("casual");
const previewText = ref("");
const previewChars = ref(0);
const previewBudget = ref(1100);
const diagQueryText = ref("");
const diagScene = ref<"" | "casual" | "technical">("");
const diagLoading = ref(false);
const diagResult = shallowRef<RecallDiagnoseResponse | null>(null);
const recentDiagnostics = shallowRef<RecallDiagnosticSummary[]>([]);

const leisureDryRunDialog = ref(false);
const leisureDryRunResult = shallowRef<LeisureRunResponse | null>(null);
const leisureSerendipityPreview = ref(false);

const reflectDryRunDialog = ref(false);
const reflectDryRunResult = shallowRef<ReflectRunResponse | null>(null);

// Holographic Soul Astrolabe V2 state
const astrolabeCanvas = ref<HTMLCanvasElement | null>(null);
const astrolabeHours = ref(0);
const astrolabePlaying = ref(false);
const selectedAffectId = ref<string | null>(null);
const hoveredAffectId = ref<string | null>(null);
const astrolabeTickBase = ref(Date.now());

const candidates = shallowRef<CandidateAgentItem[]>([]);
const globalConfig = reactive<Record<string, string>>({});
const configLoaded = ref(false);
const globalDrawerOpen = ref(false);

const HIDDEN_CANDIDATES_KEY = "timegrain_v1_hidden_candidates";
const SYSTEM_HELPER_NAME_RE = /^(?:Dream.+|MemoMaster)$/i;
const OFFICIAL_PRESET_NAMES = new Set([
  "Aemeath", "DeepSeekOfficial", "Hornet", "Kerr",
  "Metis", "ThemeMaidCoco", "Weiming", "ExampleMaid",
]);

function loadHiddenCandidates(): string[] {
  try {
    const raw = localStorage.getItem(HIDDEN_CANDIDATES_KEY) || localStorage.getItem("agentsoul_v8_hidden_candidates");
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const hiddenCandidates = ref<string[]>(loadHiddenCandidates());

function saveHiddenCandidates(list: string[]) {
  hiddenCandidates.value = list;
  try {
    localStorage.setItem(HIDDEN_CANDIDATES_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

const NONE_WHITELIST_RE = /^(?:none|__none__|disabled|off|\[\]|无|停用)$/i;
const ALL_WHITELIST_RE = /^(?:\*|all|全部)$/i;

const isExplicitNoneWhitelist = computed(() =>
  NONE_WHITELIST_RE.test(String(globalConfig.TIMEGRAIN_ENABLED_AGENTS || "").trim()),
);

const enabledWhitelistList = computed(() => {
  const raw = String(globalConfig.TIMEGRAIN_ENABLED_AGENTS || "").trim();
  if (!raw || NONE_WHITELIST_RE.test(raw) || ALL_WHITELIST_RE.test(raw)) return [];
  return raw
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter((s) => s && !NONE_WHITELIST_RE.test(s) && !ALL_WHITELIST_RE.test(s));
});

const visibleOverviewAgents = computed(() => {
  const all = overview.value?.agents ?? [];
  if (!configLoaded.value) return all;
  if (isExplicitNoneWhitelist.value) return [];
  if (enabledWhitelistList.value.length > 0) {
    const set = new Set(enabledWhitelistList.value);
    return all.filter((m) => set.has(m.name));
  }
  if (candidates.value.length > 0) {
    const slottedSet = new Set(candidates.value.filter((c) => c.hasSlot).map((c) => c.name));
    return all.filter((m) => slottedSet.has(m.name));
  }
  return all;
});

const tieredCandidates = computed(() => {
  const clean = candidates.value.filter((c) => !SYSTEM_HELPER_NAME_RE.test(c.name));
  const allNamesSet = new Set(clean.map((c) => c.name));
  const hiddenSet = new Set(hiddenCandidates.value);
  const hasFootprintSignal = clean.some((c) => typeof c.hasActivityFootprint === "boolean" && c.hasActivityFootprint);

  const primary: CandidateAgentItem[] = [];
  const folded: CandidateAgentItem[] = [];

  for (const c of clean) {
    const onboarded = c.hasSlot && c.isEnabled;
    if (onboarded) {
      primary.push(c);
      continue;
    }
    const isVariant = /V\d+$/i.test(c.name) && allNamesSet.has(c.name.replace(/V\d+$/i, ""));
    const isPreset = c.isPresetSample === true || OFFICIAL_PRESET_NAMES.has(c.name);
    const noFootprint = hasFootprintSignal && c.hasActivityFootprint === false && !c.hasSlot && !c.inDb;
    const isHidden = hiddenSet.has(c.name);
    if (isHidden || isPreset || isVariant || noFootprint) {
      folded.push(c);
    } else {
      primary.push(c);
    }
  }

  if (primary.length === 0 && folded.length > 0) {
    const keepFolded: CandidateAgentItem[] = [];
    for (const c of folded) {
      const isPreset = c.isPresetSample === true || OFFICIAL_PRESET_NAMES.has(c.name);
      if (!hiddenSet.has(c.name) && !isPreset) primary.push(c);
      else keepFolded.push(c);
    }
    return { primary, folded: keepFolded, hiddenSet };
  }

  return { primary, folded, hiddenSet };
});

const affectForm = reactive({ mood: "", reason: "", intensity: 0.6 });
const factForm = reactive({
  category: "preference",
  key: "",
  value: "",
  scope: "global",
  mode: "auto" as "auto" | "append" | "replace",
  temporaryHours: "",
  protected: false,
});
const threadForm = reactive({ title: "", summary: "", kind: "follow_up", followUpAfterHours: "" });
const milestoneForm = reactive({ title: "", eventDate: "", note: "", annual: false, remindBeforeDays: 3 });
const pillForm = reactive({ text: "" });
const expForm = reactive({ scene: "casual", triggerCue: "", guidance: "" });
const interestForm = reactive({ topic: "", question: "", progressNote: "", nextStep: "" });
const workForm = reactive({
  title: "",
  kind: "note",
  summary: "",
  artifactPath: "",
  fileName: "",
  stage: "completed",
  originKind: "original",
  contentText: "",
});

const heartbeatInput = ref(18);
const leisureOverride = reactive({
  enabled: -1,
  floorHours: 0,
  shareEnabled: -1,
});

const filteredFacts = computed(() => {
  const rows = detail.value?.facts ?? [];
  const q = factSearch.value.trim().toLowerCase();
  return rows.filter((f) => {
    if (!showInactiveFacts.value && f.status !== "active") return false;
    const isOps = Boolean(f.isOperationalLog) || f.scope === "technical";
    if (factFilter.value === "preference" && !(f.category === "preference" && !isOps)) return false;
    if (factFilter.value === "fact" && !((f.category === "fact" || f.category === "relationship" || f.category === "core_identity") && !isOps)) return false;
    if (factFilter.value === "temp" && f.valid_until === null) return false;
    if (factFilter.value === "ops" && !isOps) return false;
    if (!q) return true;
    return `${f.key} ${f.value} ${f.category} ${f.scope} ${f.domainLabel || ""} ${f.topicGroup || ""}`.toLowerCase().includes(q);
  });
});

const filteredExperiences = computed(() => {
  const rows = detail.value?.experiences ?? [];
  return rows.filter((e) => {
    if (expFilter.value === "active") return e.status === "active";
    if (expFilter.value === "trial") return e.status === "trial";
    if (expFilter.value === "retired") return e.status === "retired";
    return true;
  });
});

const experienceLayerCounts = computed(() => {
  const rows = detail.value?.experiences ?? [];
  return {
    active: rows.filter((e) => e.status === "active").length,
    trial: rows.filter((e) => e.status === "trial").length,
    retired: rows.filter((e) => e.status === "retired").length,
    total: rows.length,
  };
});

const filteredWorks = computed(() => {
  const rows = detail.value?.works ?? [];
  return rows.filter((w) => {
    if (workFilter.value === "original") return (w.origin_kind || "original") === "original";
    if (workFilter.value === "collection") return w.origin_kind === "collection";
    if (workFilter.value === "wip") return w.stage === "idea" || w.stage === "draft";
    return true;
  });
});

const threadCounts = computed(() => {
  const rows = detail.value?.threads ?? [];
  const open = rows.filter((t) => t.status === "open" || t.status === "deferred").length;
  return {
    all: rows.length,
    open,
    closed: rows.length - open,
  };
});

const filteredThreads = computed(() => {
  const rows = detail.value?.threads ?? [];
  if (threadFilter.value === "open") {
    return rows.filter((t) => t.status === "open" || t.status === "deferred");
  }
  if (threadFilter.value === "closed") {
    return rows.filter((t) => t.status !== "open" && t.status !== "deferred");
  }
  return rows;
});

const pagedFacts = computed(() => slicePage(filteredFacts.value, "facts"));
const pagedThreads = computed(() => slicePage(filteredThreads.value, "threads"));
const pagedMilestones = computed(() => slicePage(detail.value?.milestones ?? [], "milestones"));
const pagedExperiences = computed(() => slicePage(filteredExperiences.value, "experiences"));
const pagedAuditCleanup = computed(() => slicePage(auditPreview.value?.cleanupCandidates ?? [], "auditCleanup"));
const pagedAuditGroups = computed(() => slicePage(auditPreview.value?.consolidationGroups ?? [], "auditGroups"));
const pagedWorks = computed(() => slicePage(filteredWorks.value, "works"));
const pagedLeisureLogs = computed(() => slicePage(detail.value?.leisureLogs ?? [], "leisureLogs"));
const pagedProposals = computed(() => slicePage(detail.value?.metabolismProposals ?? [], "proposals"));
const pagedReflectionLogs = computed(() => slicePage(detail.value?.reflectionLogs ?? [], "reflectionLogs"));
const pagedDiagTrace = computed(() => slicePage(diagResult.value?.trace ?? [], "diagTrace"));
const pagedInjectionLogs = computed(() => slicePage(detail.value?.injectionLogs ?? [], "injectionLogs"));

const pendingProposalsCount = computed(
  () => (detail.value?.metabolismProposals ?? []).filter((p) => p.status === "pending").length,
);

const activeInterestsCount = computed(
  () => (detail.value?.interests ?? []).filter((i) => i.status === "active").length,
);

const moodHintLabel = computed(() => {
  const hint = liveMoodTelemetry.value.warmthHint;
  if (hint === "warm") return "温热明亮";
  if (hint === "soft_concerned") return "轻声牵挂";
  if (hint === "calm") return "宁静安稳";
  return "平和舒缓";
});

const recentSkips = computed(() => overview.value?.recentSkips ?? []);

interface SpectrumSegment {
  key: string;
  label: string;
  chars: number;
  pct: number;
  color: string;
}

const PREVIEW_SECTION_SPECS: Array<{ prefix: string; key: string; label: string; color: string; exempt?: boolean }> = [
  { prefix: "【单轮提醒", key: "pill", label: "单轮药盒", color: "#f43f5e", exempt: true },
  { prefix: "【记录速查】", key: "hint", label: "速查尾注", color: "#94a3b8", exempt: true },
  { prefix: "【此刻心境】", key: "affect", label: "心境", color: "#f59e0b" },
  { prefix: "【还惦记着的事】", key: "threads", label: "惦记", color: "#38bdf8" },
  { prefix: "【临近的日子】", key: "milestones", label: "纪念日", color: "#fb7185" },
  { prefix: "【关于对方】", key: "facts", label: "关于对方", color: "#818cf8" },
  { prefix: "【近期沉淀的习惯】", key: "experiences", label: "习惯", color: "#34d399" },
  { prefix: "【最近在琢磨的事】", key: "interests", label: "兴趣", color: "#a78bfa" },
  { prefix: "【屋里近况】", key: "family", label: "屋里近况", color: "#fb923c" },
  { prefix: "【轻声自省】", key: "drift", label: "自省提醒", color: "#2dd4bf" },
  { prefix: "【轻声提醒】", key: "nudge", label: "自省提醒", color: "#2dd4bf" },
];

const previewBreakdown = computed(() => {
  const budget = Math.max(100, previewBudget.value || 1100);
  const raw = previewText.value.trim();
  const dynamicRaw: Array<Omit<SpectrumSegment, "pct">> = [];
  const exempt: Array<{ key: string; label: string; chars: number; color: string }> = [];

  if (raw) {
    const blocks = raw.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
    for (const block of blocks) {
      const chars = Array.from(block).length;
      const spec = PREVIEW_SECTION_SPECS.find((s) => block.startsWith(s.prefix));
      if (spec?.exempt) {
        exempt.push({ key: spec.key, label: spec.label, chars, color: spec.color });
      } else {
        dynamicRaw.push({
          key: spec ? `${spec.key}-${dynamicRaw.length}` : `other-${dynamicRaw.length}`,
          label: spec?.label || "状态提示",
          chars,
          color: spec?.color || "#94a3b8",
        });
      }
    }
  }

  const sepChars = dynamicRaw.length > 1 ? (dynamicRaw.length - 1) * 2 : 0;
  const dynamicChars = dynamicRaw.reduce((sum, s) => sum + s.chars, 0) + sepChars;
  const denom = Math.max(budget, dynamicChars, 1);
  const dynamic: SpectrumSegment[] = dynamicRaw.map((s) => ({
    ...s,
    pct: Number(((s.chars / denom) * 100).toFixed(1)),
  }));
  const remainingChars = Math.max(0, budget - dynamicChars);
  const dynamicPct = Math.min(100, Math.round((dynamicChars / budget) * 100));
  const overBudget = dynamicChars > budget;
  const exemptChars = exempt.reduce((sum, e) => sum + e.chars, 0);

  return {
    budget,
    dynamic,
    exempt,
    dynamicChars,
    dynamicPct,
    remainingChars,
    overBudget,
    exemptChars,
  };
});

// Holographic Soul Astrolabe V2 data derived from real half-life decay formula
const astrolabeItems = computed<AstrolabeItem[]>(() => {
  const raw = detail.value?.affects.raw ?? [];
  const now = astrolabeTickBase.value;
  const candidates: Array<Omit<AstrolabeItem, "angle">> = [];

  if (raw.length > 0) {
    for (let i = 0; i < raw.length; i++) {
      const row = raw[i];
      if (!row || row.status === "archived") continue;
      const halfLifeMs = Number(row.half_life_ms) || 3600000 * 6;
      const halfLifeH = Math.max(0.5, halfLifeMs / 3600000);
      const elapsedMs = Math.max(0, now - Number(row.started_at || now));
      const base = Number(row.initial_strength || 0) * Math.pow(0.5, elapsedMs / halfLifeMs);
      const factor = row.status === "active" ? 1 : Number(row.residual_factor ?? 0.2);
      const valNow = Math.max(0, Math.min(1, base * factor));
      if (valNow < 0.10) continue;
      const label = row.mood_label || row.kind || "心境";
      const coords = inferClientMoodCoords(label, row.valence, row.arousal, row.kind);
      candidates.push({
        id: row.id,
        label,
        shortLabel: label.length > 5 ? `${label.slice(0, 5)}…` : label,
        reason: (row.reason || "").trim(),
        color: CURVE_COLORS[0],
        initAtNow: valNow,
        halfLifeH: Number(halfLifeH.toFixed(1)),
        valence: coords.valence,
        arousal: coords.arousal,
      });
    }
  } else {
    const fallbackViews = [...(detail.value?.affects.active ?? []), ...(detail.value?.affects.echo ?? [])];
    for (const v of fallbackViews) {
      if (v.intensity < 0.10) continue;
      const coords = inferClientMoodCoords(v.moodLabel, v.valence, v.arousal, v.kind);
      candidates.push({
        id: v.id,
        label: v.moodLabel,
        shortLabel: v.moodLabel.length > 5 ? `${v.moodLabel.slice(0, 5)}…` : v.moodLabel,
        reason: (v.reason || "").trim(),
        color: CURVE_COLORS[0],
        initAtNow: Math.max(0, Math.min(1, v.intensity)),
        halfLifeH: 6,
        valence: coords.valence,
        arousal: coords.arousal,
      });
    }
  }

  candidates.sort((a, b) => b.initAtNow - a.initAtNow || a.id.localeCompare(b.id));
  const seenLabels = new Set<string>();
  const picked: Array<Omit<AstrolabeItem, "angle">> = [];
  for (const item of candidates) {
    const key = item.label.trim().toLowerCase();
    if (seenLabels.has(key)) continue;
    seenLabels.add(key);
    picked.push(item);
    if (picked.length >= 6) break;
  }

  const angled: AstrolabeItem[] = picked.map((item, idx) => {
    const vNorm = Math.abs(item.valence) >= 0.06 ? item.valence : (idx % 2 === 0 ? 0.28 : -0.28);
    const angle = Math.atan2(-(item.arousal - 0.5) * 1.18, vNorm);
    return { ...item, color: CURVE_COLORS[idx % CURVE_COLORS.length], angle };
  });

  // Repulsion solver to avoid overlapping stars (>= 30 deg separation)
  const sortedByAngle = angled.slice().sort((a, b) => a.angle - b.angle || a.id.localeCompare(b.id));
  const minGap = (30 * Math.PI) / 180;
  for (let iter = 0; iter < 8; iter++) {
    for (let i = 0; i < sortedByAngle.length; i++) {
      const cur = sortedByAngle[i];
      const nxt = sortedByAngle[(i + 1) % sortedByAngle.length];
      let diff = nxt.angle - cur.angle;
      if (i === sortedByAngle.length - 1) diff += Math.PI * 2;
      if (diff < minGap) {
        const push = (minGap - diff) * 0.5;
        cur.angle -= push;
        nxt.angle += push;
      }
    }
  }
  return angled;
});

function astrolabeValAt(item: AstrolabeItem, h: number): number {
  return Math.max(0, Math.min(1, item.initAtNow * Math.pow(0.5, h / Math.max(0.5, item.halfLifeH))));
}

function astrolabeHoursTo(item: AstrolabeItem, threshold: number): number {
  if (item.initAtNow <= threshold) return 0;
  return item.halfLifeH * Math.log2(item.initAtNow / threshold);
}

function astrolabeHexRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const n = parseInt(clean, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

const ASTROLABE_STARS = Array.from({ length: 68 }, (_, i) => ({
  x: ((i * 73.137 + 11.3) % 100) / 100,
  y: ((i * 41.779 + 29.7) % 100) / 100,
  r: 0.5 + (i % 4) * 0.38,
  phase: i * 1.43,
  hue: i % 5 === 0 ? "253,230,138" : i % 3 === 0 ? "165,243,252" : "226,232,240",
}));

let astrolabeRaf = 0;
let astrolabeLastTs = 0;
let astrolabeAnimTime = 0;
let astrolabeWidth = 680;
let astrolabeHeight = 360;
let astrolabeHitNodes: Array<{ id: string; x: number; y: number; r: number }> = [];
let astrolabeHitBoxes: Array<{ id: string; x: number; y: number; w: number; h: number }> = [];
let astrolabeResizeObs: ResizeObserver | null = null;
const astrolabeReduceMotion =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;

const focusedAstrolabeItem = computed(() => {
  const items = astrolabeItems.value;
  if (items.length === 0) return null;
  const hrs = astrolabeHours.value;
  const ranked = items.map((a) => ({ a, v: astrolabeValAt(a, hrs) })).sort((x, y) => y.v - x.v);
  const focusId = hoveredAffectId.value || selectedAffectId.value || ranked[0].a.id;
  const item = items.find((a) => a.id === focusId) || ranked[0].a;
  const val = astrolabeValAt(item, hrs);
  const remEcho = Math.max(0, astrolabeHoursTo(item, 0.30) - hrs);
  const remFade = Math.max(0, astrolabeHoursTo(item, 0.10) - hrs);
  const activeCount = ranked.filter((x) => x.v >= 0.30).length;
  const echoCount = ranked.filter((x) => x.v >= 0.10 && x.v < 0.30).length;
  const totalW = ranked.reduce((s, x) => s + x.v, 0) || 1;
  const avgValence = Number((ranked.reduce((s, x) => s + x.a.valence * x.v, 0) / totalW).toFixed(2));
  const avgArousal = Number((ranked.reduce((s, x) => s + x.a.arousal * x.v, 0) / totalW).toFixed(2));
  return {
    item,
    val,
    pct: Math.round(val * 100),
    stateLabel: val >= 0.30 ? "活跃" : val >= 0.10 ? "余韵" : "已淡出",
    remEcho,
    remFade,
    activeCount,
    echoCount,
    avgValence,
    avgArousal,
    quadrant: describeMoodQuadrant(avgValence, avgArousal),
    leadColor: ranked[0].v >= 0.10 ? ranked[0].a.color : "#64748b",
  };
});

const liveMoodTelemetry = computed(() => {
  const items = astrolabeItems.value;
  if (items.length > 0) {
    const hrs = activeTab.value === "mood" ? astrolabeHours.value : 0;
    const weights = items.map((a) => ({ a, v: astrolabeValAt(a, hrs) }));
    const totalW = weights.reduce((s, x) => s + x.v, 0);
    if (totalW <= 0.001) {
      return {
        valence: 0,
        arousal: 0.3,
        warmthHint: "neutral",
        quadrant: { title: "心境平和", axisHint: "暂无显著波动 · 心绪安然", tone: "pill-tag" },
        isProjected: activeTab.value === "mood" && hrs > 0.05,
      };
    }
    const valence = Number((weights.reduce((s, x) => s + x.a.valence * x.v, 0) / totalW).toFixed(2));
    const arousal = Number((weights.reduce((s, x) => s + x.a.arousal * x.v, 0) / totalW).toFixed(2));
    const warmthHint = valence > 0.25
      ? "warm"
      : valence < -0.25
        ? "soft_concerned"
        : "calm";
    return {
      valence,
      arousal,
      warmthHint,
      quadrant: describeMoodQuadrant(valence, arousal),
      isProjected: activeTab.value === "mood" && hrs > 0.05,
    };
  }
  const mm = detail.value?.multimodal;
  if (!mm || mm.intensity <= 0.05 || mm.dominantMood === "平静") {
    return {
      valence: 0,
      arousal: 0.3,
      warmthHint: "neutral",
      quadrant: { title: "心境平和", axisHint: "暂无显著波动 · 心绪安然", tone: "pill-tag" },
      isProjected: false,
    };
  }
  const valence = Number(mm.valence.toFixed(2));
  const arousal = Number(mm.arousal.toFixed(2));
  return {
    valence,
    arousal,
    warmthHint: mm.warmthHint || "neutral",
    quadrant: describeMoodQuadrant(valence, arousal),
    isProjected: false,
  };
});

function resizeAstrolabeCanvas() {
  const canvas = astrolabeCanvas.value;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  astrolabeWidth = Math.max(300, Math.round(rect.width));
  astrolabeHeight = Math.max(320, Math.round(rect.height));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.round(astrolabeWidth * dpr);
  const targetH = Math.round(astrolabeHeight * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function drawAstrolabeFrame() {
  const canvas = astrolabeCanvas.value;
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const items = astrolabeItems.value;
  if (items.length === 0) return;

  const w = astrolabeWidth;
  const h = astrolabeHeight;
  const cx = w * 0.5;
  const cy = h * 0.5;
  const outerR = Math.min(w * 0.30, h * 0.415);
  const rInnerCore = outerR * 0.23;
  const r70 = outerR * 0.40;
  const rEcho = outerR * 0.69;
  const rFade = outerR * 0.90;
  const rVernier = outerR;
  const rGimbal = outerR * 1.085;
  const hrs = astrolabeHours.value;
  const tRot = astrolabeReduceMotion ? 0 : astrolabeAnimTime;

  const ranked = items.map((a) => ({ a, v: astrolabeValAt(a, hrs) })).sort((x, y) => y.v - x.v);
  const leadColor = ranked[0].v >= 0.08 ? ranked[0].a.color : "#64748b";
  const activeCount = ranked.filter((x) => x.v >= 0.30).length;
  const echoCount = ranked.filter((x) => x.v >= 0.10 && x.v < 0.30).length;
  const totalW = ranked.reduce((s, x) => s + x.v, 0) || 1;
  const avgValence = ranked.reduce((s, x) => s + x.a.valence * x.v, 0) / totalW;
  const avgArousal = ranked.reduce((s, x) => s + x.a.arousal * x.v, 0) / totalW;

  // Deep obsidian-nebula backdrop
  const bg = ctx.createRadialGradient(cx, cy, 12, cx, cy, Math.max(w, h) * 0.72);
  bg.addColorStop(0, "#13203b");
  bg.addColorStop(0.45, "#0b1326");
  bg.addColorStop(1, "#050811");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const neb = ctx.createRadialGradient(cx, cy, 4, cx, cy, outerR * 1.25);
  neb.addColorStop(0, astrolabeHexRgba(leadColor, 0.22));
  neb.addColorStop(0.55, astrolabeHexRgba("#38bdf8", 0.06));
  neb.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = neb;
  ctx.fillRect(0, 0, w, h);

  for (const s of ASTROLABE_STARS) {
    const tw = 0.2 + 0.34 * Math.sin(tRot * 1.25 + s.phase);
    ctx.fillStyle = `rgba(${s.hue},${tw})`;
    ctx.beginPath();
    ctx.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Dual-sector radar scan
  ctx.save();
  ctx.translate(cx, cy);
  if (typeof ctx.createConicGradient === "function") {
    const sweep = ctx.createConicGradient(tRot * 0.42, 0, 0);
    sweep.addColorStop(0, astrolabeHexRgba(leadColor, 0.16));
    sweep.addColorStop(0.08, astrolabeHexRgba("#38bdf8", 0.04));
    sweep.addColorStop(0.14, "rgba(0,0,0,0)");
    sweep.addColorStop(0.5, astrolabeHexRgba("#38bdf8", 0.08));
    sweep.addColorStop(0.56, "rgba(0,0,0,0)");
    sweep.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = sweep;
    ctx.beginPath();
    ctx.arc(0, 0, rVernier, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = astrolabeHexRgba(leadColor, 0.42);
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(Math.cos(tRot * 0.42) * rInnerCore, Math.sin(tRot * 0.42) * rInnerCore);
  ctx.lineTo(Math.cos(tRot * 0.42) * rVernier, Math.sin(tRot * 0.42) * rVernier);
  ctx.stroke();
  ctx.restore();

  // Polar spoke guides
  ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
  ctx.lineWidth = 1;
  for (let k = 0; k < 12; k++) {
    const ang = (k * Math.PI) / 6;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(ang) * rInnerCore, cy + Math.sin(ang) * rInnerCore);
    ctx.lineTo(cx + Math.cos(ang) * rFade, cy + Math.sin(ang) * rFade);
    ctx.stroke();
  }

  // Outer counter-rotating gimbal arc ring
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-tRot * 0.075);
  ctx.strokeStyle = "rgba(56, 189, 248, 0.34)";
  ctx.lineWidth = 1.6;
  for (const [s, e] of [[0.08, 0.92], [1.62, 2.38], [3.22, 4.10], [4.80, 5.56]]) {
    ctx.beginPath();
    ctx.arc(0, 0, rGimbal, s, e);
    ctx.stroke();
  }
  ctx.restore();

  // 72-tick rotating vernier degree ring
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tRot * 0.045);
  ctx.strokeStyle = "rgba(203, 213, 225, 0.24)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(0, 0, rVernier, 0, Math.PI * 2);
  ctx.stroke();
  for (let i = 0; i < 72; i++) {
    const ang = (i * Math.PI * 2) / 72;
    const isMajor = i % 6 === 0;
    const isMid = i % 2 === 0;
    const tickLen = isMajor ? 7.5 : isMid ? 4.5 : 2.5;
    ctx.strokeStyle = isMajor ? "rgba(245, 196, 105, 0.65)" : "rgba(148, 163, 184, 0.30)";
    ctx.lineWidth = isMajor ? 1.3 : 0.8;
    ctx.beginPath();
    ctx.moveTo(Math.cos(ang) * (rVernier - tickLen), Math.sin(ang) * (rVernier - tickLen));
    ctx.lineTo(Math.cos(ang) * rVernier, Math.sin(ang) * rVernier);
    ctx.stroke();
  }
  ctx.restore();

  // Concentric rings (70%, 30% echo horizon, 10% fade horizon)
  ctx.save();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.20)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, r70, 0, Math.PI * 2);
  ctx.stroke();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
  ctx.beginPath();
  ctx.arc(cx, cy, rFade, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = "rgba(245, 184, 72, 0.72)";
  ctx.lineWidth = 1.4;
  ctx.shadowColor = "#f59e0b";
  ctx.shadowBlur = 8;
  ctx.beginPath();
  ctx.arc(cx, cy, rEcho, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.strokeStyle = "rgba(253, 224, 71, 0.82)";
  ctx.lineWidth = 2.2;
  for (const a of [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5]) {
    ctx.beginPath();
    ctx.arc(cx, cy, rEcho, a - 0.08, a + 0.08);
    ctx.stroke();
  }

  ctx.font = "12px sans-serif";
  ctx.textAlign = "center";
  ctx.fillStyle = "rgba(251, 191, 36, 0.90)";
  ctx.fillText("30% 余韵界", cx, cy + rEcho - 6);
  ctx.fillStyle = "rgba(148, 163, 184, 0.68)";
  ctx.fillText("10% 视界", cx, cy + rFade - 5);

  // Subtle 暖意 (X) × 起伏 (Y) coordinate axes & 4-quadrant watermarks
  ctx.save();
  const hAxisGrad = ctx.createLinearGradient(cx - rVernier, cy, cx + rVernier, cy);
  hAxisGrad.addColorStop(0, "rgba(129, 140, 248, 0.28)");
  hAxisGrad.addColorStop(0.5, "rgba(148, 163, 184, 0.12)");
  hAxisGrad.addColorStop(1, "rgba(251, 191, 36, 0.32)");
  ctx.strokeStyle = hAxisGrad;
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 5]);
  ctx.beginPath();
  ctx.moveTo(cx - rVernier + 4, cy);
  ctx.lineTo(cx + rVernier - 4, cy);
  ctx.stroke();

  const vAxisGrad = ctx.createLinearGradient(cx, cy - rVernier, cx, cy + rVernier);
  vAxisGrad.addColorStop(0, "rgba(244, 63, 94, 0.24)");
  vAxisGrad.addColorStop(0.5, "rgba(148, 163, 184, 0.12)");
  vAxisGrad.addColorStop(1, "rgba(52, 211, 153, 0.24)");
  ctx.strokeStyle = vAxisGrad;
  ctx.beginPath();
  ctx.moveTo(cx, cy - rVernier + 4);
  ctx.lineTo(cx, cy + rVernier - 4);
  ctx.stroke();
  ctx.setLineDash([]);

  // Quadrant watermarks engraved inside the echo horizon
  const qR = rEcho * 0.72;
  const qOff = qR * 0.707;
  ctx.font = "11px sans-serif";
  ctx.textAlign = "center";
  ctx.fillStyle = "rgba(251, 191, 36, 0.30)";
  ctx.fillText("欢喜·激荡", cx + qOff, cy - qOff + 3);
  ctx.fillStyle = "rgba(52, 211, 153, 0.28)";
  ctx.fillText("温润·安宁", cx + qOff, cy + qOff + 3);
  ctx.fillStyle = "rgba(251, 113, 133, 0.26)";
  ctx.fillText("紧绷·焦灼", cx - qOff, cy - qOff + 3);
  ctx.fillStyle = "rgba(129, 140, 248, 0.28)";
  ctx.fillText("低回·牵挂", cx - qOff, cy + qOff + 3);

  // Cardinal axis micro-labels just outside gimbal ring
  if (h >= 340) {
    ctx.font = "10.5px sans-serif";
    ctx.fillStyle = "rgba(251, 113, 133, 0.50)";
    ctx.fillText("↑ 高起伏 · 激荡", cx, Math.max(18, cy - rGimbal - 9));
    ctx.fillStyle = "rgba(52, 211, 153, 0.50)";
    ctx.fillText("↓ 低起伏 · 安宁", cx, Math.min(h - 10, cy + rGimbal + 15));
  }
  ctx.restore();

  const posAt = (a: AstrolabeItem, t: number) => {
    const val = astrolabeValAt(a, t);
    const norm = Math.max(0.02, Math.min(1, val));
    const r = rInnerCore + (1 - norm) * (rFade - rInnerCore);
    const ang = a.angle + (1 - norm) * 0.42;
    return { x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r, r, ang, val };
  };

  // Constellation chords
  const activeNodes = items.map((a) => ({ a, p: posAt(a, hrs) })).filter((x) => x.p.val >= 0.30);
  if (activeNodes.length >= 2) {
    ctx.save();
    ctx.lineWidth = 1;
    for (let i = 0; i < activeNodes.length; i++) {
      for (let j = i + 1; j < activeNodes.length; j++) {
        const p1 = activeNodes[i].p;
        const p2 = activeNodes[j].p;
        const g = ctx.createLinearGradient(p1.x, p1.y, p2.x, p2.y);
        g.addColorStop(0, astrolabeHexRgba(activeNodes[i].a.color, 0.22));
        g.addColorStop(1, astrolabeHexRgba(activeNodes[j].a.color, 0.22));
        ctx.strokeStyle = g;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  const focusId = hoveredAffectId.value || selectedAffectId.value || ranked[0].a.id;
  const labelQueue: Array<{
    a: AstrolabeItem;
    cur: ReturnType<typeof posAt>;
    onRight: boolean;
    isFocus: boolean;
    lx: number;
    ly: number;
  }> = [];
  astrolabeHitNodes = [];
  astrolabeHitBoxes = [];

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    const cur = posAt(a, hrs);
    const isFocus = a.id === focusId;

    // Future dashed spiral curve
    const endT = Math.min(30, Math.max(24, astrolabeHoursTo(a, 0.10)));
    ctx.save();
    ctx.setLineDash([2.5, 4]);
    ctx.beginPath();
    for (let s = 0; s <= 24; s++) {
      const pt = posAt(a, hrs + ((endT - hrs) * s) / 24);
      if (s === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    ctx.strokeStyle = astrolabeHexRgba(a.color, isFocus ? 0.42 : 0.18);
    ctx.lineWidth = isFocus ? 1.5 : 1;
    ctx.stroke();
    ctx.restore();

    // Luminous swept trail from t=0 to current hours
    if (hrs > 0.05) {
      ctx.beginPath();
      for (let s = 0; s <= 20; s++) {
        const pt = posAt(a, (hrs * s) / 20);
        if (s === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.strokeStyle = astrolabeHexRgba(a.color, isFocus ? 0.85 : 0.50);
      ctx.lineWidth = isFocus ? 2.6 : 1.9;
      ctx.stroke();

      const p0 = posAt(a, 0);
      ctx.strokeStyle = astrolabeHexRgba(a.color, 0.55);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(p0.x, p0.y, 3, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Active energy tether to Soul Core with travelling pulse dot
    if (cur.val >= 0.30) {
      const midAng = cur.ang - 0.18;
      const midR = cur.r * 0.54;
      const cpx = cx + Math.cos(midAng) * midR;
      const cpy = cy + Math.sin(midAng) * midR;
      ctx.save();
      const tg = ctx.createLinearGradient(cur.x, cur.y, cx, cy);
      tg.addColorStop(0, astrolabeHexRgba(a.color, isFocus ? 0.78 : 0.42));
      tg.addColorStop(1, astrolabeHexRgba(leadColor, isFocus ? 0.42 : 0.16));
      ctx.strokeStyle = tg;
      ctx.lineWidth = isFocus ? 1.8 : 1.1;
      ctx.beginPath();
      ctx.moveTo(cur.x, cur.y);
      ctx.quadraticCurveTo(cpx, cpy, cx, cy);
      ctx.stroke();

      const u = (tRot * (0.38 + a.arousal * 0.35) + i * 0.27) % 1;
      const inv = 1 - u;
      const bx = inv * inv * cur.x + 2 * inv * u * cpx + u * u * cx;
      const by = inv * inv * cur.y + 2 * inv * u * cpy + u * u * cy;
      ctx.fillStyle = "#ffffff";
      ctx.shadowColor = a.color;
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.arc(bx, by, isFocus ? 2.6 : 1.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const alpha = Math.max(0.32, Math.min(1, cur.val + 0.28));
    const orbR = 5.5 + cur.val * 5.2;
    const arcR = orbR + 4.8;

    ctx.strokeStyle = astrolabeHexRgba(a.color, 0.22);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cur.x, cur.y, arcR, 0, Math.PI * 2);
    ctx.stroke();

    ctx.save();
    ctx.strokeStyle = astrolabeHexRgba(a.color, alpha);
    ctx.shadowColor = a.color;
    ctx.shadowBlur = isFocus ? 14 : 8;
    ctx.lineWidth = isFocus ? 2.4 : 2;
    ctx.beginPath();
    ctx.arc(cur.x, cur.y, arcR, -Math.PI * 0.5, -Math.PI * 0.5 + cur.val * Math.PI * 2);
    ctx.stroke();

    const og = ctx.createRadialGradient(cur.x - 1.5, cur.y - 1.5, 1, cur.x, cur.y, orbR);
    og.addColorStop(0, "#ffffff");
    og.addColorStop(0.45, astrolabeHexRgba(a.color, alpha));
    og.addColorStop(1, astrolabeHexRgba(a.color, alpha * 0.35));
    ctx.fillStyle = og;
    ctx.beginPath();
    ctx.arc(cur.x, cur.y, orbR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (a.arousal >= 0.5 && cur.val >= 0.25) {
      const satAng = tRot * (1.8 + a.arousal * 1.6) + i;
      ctx.fillStyle = "#f8fafc";
      ctx.beginPath();
      ctx.arc(cur.x + Math.cos(satAng) * (arcR + 3.5), cur.y + Math.sin(satAng) * (arcR + 3.5), 1.5, 0, Math.PI * 2);
      ctx.fill();
    }

    if (isFocus) {
      const lr = arcR + 7.5;
      ctx.save();
      ctx.translate(cur.x, cur.y);
      ctx.rotate(tRot * 0.85);
      ctx.strokeStyle = a.color;
      ctx.lineWidth = 1.6;
      for (let c = 0; c < 4; c++) {
        const ba = c * Math.PI * 0.5 + Math.PI * 0.25;
        ctx.beginPath();
        ctx.arc(0, 0, lr, ba - 0.28, ba + 0.28);
        ctx.stroke();
      }
      ctx.restore();
    }

    astrolabeHitNodes.push({ id: a.id, x: cur.x, y: cur.y, r: arcR + 9 });

    const onRight = Math.cos(cur.ang) >= 0;
    labelQueue.push({
      a,
      cur,
      onRight,
      isFocus,
      lx: onRight ? cx + rGimbal + 22 : cx - rGimbal - 22,
      ly: Math.max(46, Math.min(h - 36, cur.y)),
    });
  }

  // Side FUI optical rangefinder scales for wide cockpit viewports
  if (w >= 640) {
    const scaleTop = cy - outerR * 0.72;
    const scaleBot = cy + outerR * 0.72;
    const scaleSpan = scaleBot - scaleTop;
    const cursorPos = scaleTop + (hrs / 24) * scaleSpan;
    ctx.save();
    for (const sideX of [22, w - 22]) {
      const dir = sideX < cx ? 1 : -1;
      ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(sideX, scaleTop);
      ctx.lineTo(sideX, scaleBot);
      ctx.stroke();
      for (let i = 0; i <= 12; i++) {
        const yy = scaleTop + (scaleSpan * i) / 12;
        const tLen = i % 3 === 0 ? 9 : 4.5;
        ctx.strokeStyle = i % 3 === 0 ? "rgba(245, 196, 105, 0.42)" : "rgba(148, 163, 184, 0.20)";
        ctx.beginPath();
        ctx.moveTo(sideX, yy);
        ctx.lineTo(sideX + dir * tLen, yy);
        ctx.stroke();
      }
      // Sliding vernier pointer synced to T+hrs
      ctx.fillStyle = astrolabeHexRgba(leadColor, 0.85);
      ctx.beginPath();
      ctx.moveTo(sideX + dir * 2, cursorPos);
      ctx.lineTo(sideX + dir * 10, cursorPos - 3.5);
      ctx.lineTo(sideX + dir * 10, cursorPos + 3.5);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // Adaptive wide callout leader lines + glass tags
  const availSide = w * 0.5 - rGimbal - 48;
  if (availSide >= 122) {
    const tagW = Math.min(224, Math.max(132, Math.floor(availSide)));
    const tagH = 28;
    const maxChars = Math.max(5, Math.min(13, Math.floor((tagW - 58) / 13)));
    for (const side of [true, false]) {
      const group = labelQueue.filter((q) => q.onRight === side).sort((u, v) => u.ly - v.ly);
      const gap = 44;
      for (let i = 1; i < group.length; i++) {
        if (group[i].ly - group[i - 1].ly < gap) group[i].ly = group[i - 1].ly + gap;
      }
      const maxY = h - 34;
      for (let i = group.length - 1; i >= 0; i--) {
        if (group[i].ly > maxY) group[i].ly = maxY - (group.length - 1 - i) * gap;
      }
      for (let i = 0; i < group.length; i++) {
        if (group[i].ly < 46) group[i].ly = 46 + i * gap;
      }
    }

    for (const item of labelQueue) {
      const { a, cur, onRight, isFocus, lx, ly } = item;
      const elbowX = onRight ? lx - 11 : lx + 11;
      const tx = onRight ? lx : lx - tagW;
      const ty = ly - tagH * 0.5;
      if (tx < 34 || tx + tagW > w - 34) continue;
      astrolabeHitBoxes.push({ id: a.id, x: tx, y: ty, w: tagW, h: tagH });

      ctx.strokeStyle = astrolabeHexRgba(a.color, isFocus ? 0.88 : 0.44);
      ctx.lineWidth = isFocus ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(cur.x + (onRight ? 9 : -9), cur.y);
      ctx.lineTo(elbowX, ly);
      ctx.lineTo(onRight ? tx : tx + tagW, ly);
      ctx.stroke();

      ctx.fillStyle = isFocus ? "rgba(15, 23, 42, 0.92)" : "rgba(9, 14, 28, 0.78)";
      ctx.strokeStyle = astrolabeHexRgba(a.color, isFocus ? 0.9 : 0.36);
      ctx.lineWidth = isFocus ? 1.25 : 1;
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") ctx.roundRect(tx, ty, tagW, tagH, 7);
      else ctx.rect(tx, ty, tagW, tagH);
      ctx.fill();
      ctx.stroke();

      const displayLabel = a.label.length > maxChars ? `${a.label.slice(0, maxChars)}…` : a.label;
      ctx.font = "12px sans-serif";
      ctx.textAlign = "left";
      ctx.fillStyle = "#f1f5f9";
      ctx.fillText(displayLabel, tx + 10, ly + 4);
      ctx.font = "12px monospace";
      ctx.textAlign = "right";
      ctx.fillStyle = a.color;
      ctx.fillText(`${Math.round(cur.val * 100)}%`, tx + tagW - 10, ly + 4);
    }
  }

  // Solar-Corona Singularity Core (pure circular arcs + heartbeat ripple + pearl center)
  const pulse = 1 + 0.1 * Math.sin(tRot * 2.2);
  const cg = ctx.createRadialGradient(cx, cy, 2, cx, cy, 34 * pulse);
  cg.addColorStop(0, "rgba(255,255,255,0.96)");
  cg.addColorStop(0.24, astrolabeHexRgba(leadColor, 0.85));
  cg.addColorStop(0.58, astrolabeHexRgba(leadColor, 0.18));
  cg.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = cg;
  ctx.beginPath();
  ctx.arc(cx, cy, 34 * pulse, 0, Math.PI * 2);
  ctx.fill();

  // Gentle expanding heartbeat ripple ring
  if (!astrolabeReduceMotion) {
    const ripplePhase = (tRot * 0.42) % 1;
    const rippleR = 9 + ripplePhase * 28;
    const rippleAlpha = (1 - ripplePhase) * 0.40;
    ctx.save();
    ctx.strokeStyle = astrolabeHexRgba(leadColor, rippleAlpha);
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.arc(cx, cy, rippleR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // 3 nested counter-rotating luminous crescent arcs with end-star pearls
  const coronaRings = [
    { r: 12.5, speed: 0.92, span: 1.75, width: 1.5, color: "rgba(255, 255, 255, 0.80)", pearl: "#ffffff" },
    { r: 18.5, speed: -0.62, span: 1.45, width: 1.4, color: astrolabeHexRgba(leadColor, 0.82), pearl: leadColor },
    { r: 24.5, speed: 0.36, span: 1.15, width: 1.2, color: "rgba(125, 211, 252, 0.56)", pearl: "#bae6fd" },
  ];
  for (const ring of coronaRings) {
    const base = tRot * ring.speed;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.strokeStyle = ring.color;
    ctx.lineWidth = ring.width;
    ctx.lineCap = "round";
    for (let s = 0; s < 2; s++) {
      const start = base + s * Math.PI;
      const end = start + ring.span;
      ctx.beginPath();
      ctx.arc(0, 0, ring.r, start, end);
      ctx.stroke();
      // Glowing pearl bead at leading tip
      ctx.fillStyle = ring.pearl;
      ctx.shadowColor = ring.pearl;
      ctx.shadowBlur = 7;
      ctx.beginPath();
      ctx.arc(Math.cos(end) * ring.r, Math.sin(end) * ring.r, 1.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }
    ctx.restore();
  }

  // Luminous pure pearl core center
  ctx.save();
  ctx.fillStyle = "#ffffff";
  ctx.shadowColor = leadColor;
  ctx.shadowBlur = 12;
  ctx.beginPath();
  ctx.arc(cx, cy, 4.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Composite mood centroid crosshair (⊕ 心境重心) + 24h equilibrium drift trail
  const centroidAt = (t: number) => {
    let sumW = 0;
    let sumV = 0;
    let sumA = 0;
    let invProd = 1;
    for (const a of items) {
      const wt = astrolabeValAt(a, t);
      sumW += wt;
      sumV += a.valence * wt;
      sumA += a.arousal * wt;
      invProd *= 1 - wt;
    }
    const energy = 1 - invProd;
    if (sumW < 0.001) return { x: cx, y: cy, energy: 0, vAvg: 0, aAvg: 0.45 };
    const vAvg = sumV / sumW;
    const aAvg = sumA / sumW;
    const maxSpan = rEcho * 0.80;
    let dx = vAvg * energy * maxSpan;
    let dy = -(aAvg - 0.45) * 1.55 * energy * maxSpan;
    const dist = Math.hypot(dx, dy);
    const maxR = rFade * 0.84;
    if (dist > maxR) {
      const k = maxR / dist;
      dx *= k;
      dy *= k;
    }
    return { x: cx + dx, y: cy + dy, energy, vAvg, aAvg };
  };

  const cNow = centroidAt(hrs);
  if (cNow.energy >= 0.06) {
    ctx.save();
    // 24h drift curve returning gently toward equilibrium center
    ctx.setLineDash([2, 3.5]);
    ctx.strokeStyle = "rgba(186, 230, 253, 0.34)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (let s = 0; s <= 24; s++) {
      const pt = centroidAt(hrs + ((24 - hrs) * s) / 24);
      if (s === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    // Past drift segment when scrubbed
    if (hrs > 0.05) {
      ctx.strokeStyle = "rgba(253, 224, 71, 0.56)";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      for (let s = 0; s <= 16; s++) {
        const pt = centroidAt((hrs * s) / 16);
        if (s === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.stroke();
    }

    // Subtle tether from core to centroid
    ctx.strokeStyle = "rgba(253, 224, 71, 0.25)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cNow.x, cNow.y);
    ctx.stroke();

    // Precision compass reticle at current centroid
    ctx.translate(cNow.x, cNow.y);
    const cgGrad = ctx.createRadialGradient(0, 0, 1, 0, 0, 15);
    cgGrad.addColorStop(0, "rgba(253, 224, 71, 0.36)");
    cgGrad.addColorStop(1, "rgba(56, 189, 248, 0)");
    ctx.fillStyle = cgGrad;
    ctx.beginPath();
    ctx.arc(0, 0, 15, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.rotate(-tRot * 0.5);
    ctx.strokeStyle = "rgba(253, 224, 71, 0.86)";
    ctx.lineWidth = 1.25;
    for (let k = 0; k < 4; k++) {
      const a0 = k * Math.PI * 0.5 + 0.18;
      ctx.beginPath();
      ctx.arc(0, 0, 9.5, a0, a0 + 0.85);
      ctx.stroke();
    }
    ctx.restore();

    // 4 compass crosshair ticks
    ctx.strokeStyle = "rgba(224, 242, 254, 0.82)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(-13, 0); ctx.lineTo(-6.5, 0);
    ctx.moveTo(6.5, 0); ctx.lineTo(13, 0);
    ctx.moveTo(0, -13); ctx.lineTo(0, -6.5);
    ctx.moveTo(0, 6.5); ctx.lineTo(0, 13);
    ctx.stroke();

    // Glowing inner diamond jewel
    ctx.fillStyle = "#fef08a";
    ctx.shadowColor = "#38bdf8";
    ctx.shadowBlur = 9;
    ctx.beginPath();
    ctx.moveTo(0, -4.4);
    ctx.lineTo(4.4, 0);
    ctx.lineTo(0, 4.4);
    ctx.lineTo(-4.4, 0);
    ctx.closePath();
    ctx.fill();
    ctx.shadowBlur = 0;

    // Subtle micro-label
    if (cNow.energy >= 0.08) {
      ctx.font = "10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.fillStyle = "rgba(254, 240, 138, 0.88)";
      ctx.fillText("心境重心", 0, cNow.y > cy + rEcho * 0.3 ? -16 : 22);
    }
    ctx.restore();
  }

  // Corner FUI brackets & telemetry header
  const m = 10;
  const len = 14;
  ctx.strokeStyle = "rgba(245, 196, 105, 0.58)";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(m, m + len); ctx.lineTo(m, m); ctx.lineTo(m + len, m);
  ctx.moveTo(w - m - len, m); ctx.lineTo(w - m, m); ctx.lineTo(w - m, m + len);
  ctx.moveTo(m, h - m - len); ctx.lineTo(m, h - m); ctx.lineTo(m + len, h - m);
  ctx.moveTo(w - m - len, h - m); ctx.lineTo(w - m, h - m); ctx.lineTo(w - m, h - m - len);
  ctx.stroke();

  ctx.font = "12px monospace";
  ctx.textAlign = "left";
  ctx.fillStyle = "rgba(251, 191, 36, 0.90)";
  ctx.fillText(`TG-1.0 // T+${hrs.toFixed(1)}H`, 20, 26);

  ctx.textAlign = "right";
  ctx.fillStyle = "rgba(186, 230, 253, 0.86)";
  const vStr = `${avgValence >= 0 ? "+" : ""}${avgValence.toFixed(2)}`;
  ctx.fillText(
    w < 430 ? `燃${activeCount} 余${echoCount}` : `暖意 ${vStr} · 起伏 ${avgArousal.toFixed(2)} · 燃${activeCount} 余${echoCount}`,
    w - 20,
    26,
  );
}

function stopAstrolabeLoop() {
  if (astrolabeRaf) {
    cancelAnimationFrame(astrolabeRaf);
    astrolabeRaf = 0;
  }
  astrolabeLastTs = 0;
}

function astrolabeStep(ts: number) {
  if (!astrolabeLastTs) astrolabeLastTs = ts;
  const dt = Math.min(0.05, (ts - astrolabeLastTs) / 1000);
  astrolabeLastTs = ts;
  astrolabeAnimTime += dt;
  if (astrolabePlaying.value) {
    let next = astrolabeHours.value + dt * 2.4;
    if (next > 24) next = 0;
    astrolabeHours.value = next;
  }
  drawAstrolabeFrame();
  astrolabeRaf = requestAnimationFrame(astrolabeStep);
}

function syncAstrolabeLoop() {
  const shouldRun = activeTab.value === "mood" && astrolabeItems.value.length > 0 && Boolean(astrolabeCanvas.value);
  if (!shouldRun) {
    stopAstrolabeLoop();
    return;
  }
  resizeAstrolabeCanvas();
  if (astrolabeResizeObs) astrolabeResizeObs.disconnect();
  if (typeof ResizeObserver !== "undefined" && astrolabeCanvas.value) {
    astrolabeResizeObs = new ResizeObserver(() => {
      resizeAstrolabeCanvas();
      drawAstrolabeFrame();
    });
    astrolabeResizeObs.observe(astrolabeCanvas.value);
  }
  if (!astrolabeRaf) {
    astrolabeRaf = requestAnimationFrame(astrolabeStep);
  }
}

function findAstrolabeHit(e: PointerEvent): string | null {
  const canvas = astrolabeCanvas.value;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;
  const curId = hoveredAffectId.value;
  if (curId) {
    const curNode = astrolabeHitNodes.find((n) => n.id === curId);
    if (curNode && Math.hypot(mx - curNode.x, my - curNode.y) <= curNode.r + 5) return curNode.id;
  }
  for (const n of astrolabeHitNodes) {
    const pad = curId === n.id ? 5 : 0;
    if (Math.hypot(mx - n.x, my - n.y) <= n.r + pad) return n.id;
  }
  if (curId) {
    const curBox = astrolabeHitBoxes.find((b) => b.id === curId);
    if (curBox && mx >= curBox.x - 3 && mx <= curBox.x + curBox.w + 3 && my >= curBox.y - 3 && my <= curBox.y + curBox.h + 3) {
      return curBox.id;
    }
  }
  for (const b of astrolabeHitBoxes) {
    const pad = curId === b.id ? 3 : 0;
    if (mx >= b.x - pad && mx <= b.x + b.w + pad && my >= b.y - pad && my <= b.y + b.h + pad) return b.id;
  }
  return null;
}

function onAstrolabeMove(e: PointerEvent) {
  const hit = findAstrolabeHit(e);
  if (hoveredAffectId.value !== hit) {
    hoveredAffectId.value = hit;
  }
}

function onAstrolabeClick(e: PointerEvent) {
  const hit = findAstrolabeHit(e);
  if (hit) selectedAffectId.value = hit;
}

function setAstrolabeTime(h: number) {
  astrolabeHours.value = h;
  astrolabePlaying.value = false;
}

const groupedTools = computed(() => {
  const tools = detail.value?.leisure?.availableTools ?? overview.value?.leisure?.availableTools ?? [];
  const groups: Record<string, typeof tools> = { search: [], web: [], create: [], memory: [], vability: [], share: [] };
  for (const t of tools) {
    if (!groups[t.group]) groups[t.group] = [];
    groups[t.group].push(t);
  }
  return groups;
});

function formatTime(value: string | number | null | undefined): string {
  if (!value) return "暂无";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "暂无" : d.toLocaleString("zh-CN", { hour12: false });
}

const rawAffectById = computed(
  () => new Map((detail.value?.affects.raw ?? []).map((r) => [r.id, r])),
);

function formatRelativeAge(ms: number): string {
  const diffMs = Math.max(0, Date.now() - ms);
  const mins = diffMs / 60000;
  if (mins < 2) return "刚刚";
  if (mins < 60) return `${Math.floor(mins)} 分钟前`;
  const hours = mins / 60;
  if (hours < 24) return `${hours >= 10 ? Math.floor(hours) : hours.toFixed(1)} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

function resolveAffectTimeText(item: { id: string; startedAt?: number | null; updatedAt?: number | null }): string {
  const raw = rawAffectById.value.get(item.id);
  const ms = item.startedAt || raw?.started_at || item.updatedAt || raw?.updated_at || 0;
  if (!ms || !Number.isFinite(ms)) return "";
  return `${formatTime(ms)}（${formatRelativeAge(ms)}）`;
}

function resolveAffectSourceText(item: { id: string; source?: string }): string {
  const raw = rawAffectById.value.get(item.id);
  if (item.source === "reflector" || raw?.conversation_id === "reflector") return "闲时反刍";
  return "当轮落笔";
}

function moodDotClass(hint: string | undefined): string {
  if (hint === "warm") return "dot-warm";
  if (hint === "soft_concerned") return "dot-concern";
  if (hint === "calm") return "dot-calm";
  return "dot-neutral";
}

function leisureModeIcon(mode: string): string {
  if (mode === "create") return "palette";
  if (mode === "explore") return "explore";
  if (mode === "share") return "share";
  if (mode === "rest") return "bedtime";
  return "coffee";
}

function parseEvidence(jsonStr: string): Record<string, unknown> {
  try {
    return JSON.parse(jsonStr || "{}");
  } catch {
    return {};
  }
}

function asObjArray(val: unknown): Array<Record<string, unknown>> {
  return Array.isArray(val) ? val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object")) : [];
}

function strField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v.trim() : v !== undefined && v !== null ? String(v) : "";
}

function parseReflectApplied(appliedInput: string | Record<string, unknown> | null | undefined) {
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

  const affects = asObjArray(raw.affects);
  if (affects.length > 0) {
    badges.push({ label: `心境 +${affects.length}`, icon: "favorite", tone: "pill-amber" });
    for (const a of affects) {
      const mood = strField(a, "mood") || "心境";
      const reason = strField(a, "reason");
      details.push({ tag: "心境", text: reason ? `${mood}：${reason}` : mood });
    }
  }

  const resolvedAffects = asObjArray(raw.resolvedAffects);
  if (resolvedAffects.length > 0) {
    badges.push({ label: `松开心境 ${resolvedAffects.length}`, icon: "mood", tone: "pill-green" });
    for (const a of resolvedAffects) {
      details.push({ tag: "松开心境", text: strField(a, "mood") || strField(a, "id") });
    }
  }

  const threads = asObjArray(raw.threads);
  if (threads.length > 0) {
    badges.push({ label: `惦记 +${threads.length}`, icon: "bookmark_heart", tone: "pill-accent" });
    for (const t of threads) {
      const title = strField(t, "title") || "事项";
      const summary = strField(t, "summary");
      details.push({ tag: "惦记", text: summary ? `${title}：${summary}` : title });
    }
  }

  const resolvedThreads = asObjArray(raw.resolvedThreads);
  if (resolvedThreads.length > 0) {
    badges.push({ label: `结案 ${resolvedThreads.length}`, icon: "task_alt", tone: "pill-green" });
    for (const t of resolvedThreads) {
      details.push({ tag: "惦记结案", text: strField(t, "title") || strField(t, "id") });
    }
  }

  const facts = asObjArray(raw.facts);
  if (facts.length > 0) {
    badges.push({ label: `认知 +${facts.length}`, icon: "psychology", tone: "pill-indigo" });
    for (const f of facts) {
      const k = strField(f, "key");
      const v = strField(f, "value");
      details.push({ tag: "认知", text: k && v ? `${k}：${v}` : k || v });
    }
  }

  const mergedFacts = asObjArray(raw.mergedFacts);
  if (mergedFacts.length > 0) {
    badges.push({ label: `合并认知 ${mergedFacts.length}`, icon: "merge", tone: "pill-indigo" });
    for (const f of mergedFacts) {
      const k = strField(f, "key") || strField(f, "keepId");
      const drops = Array.isArray(f.dropIds) ? f.dropIds.length : 0;
      const mv = strField(f, "mergedValue");
      details.push({ tag: "认知合并", text: `保留 ${k}${drops ? `（撤回 ${drops} 条）` : ""}${mv ? `：${mv}` : ""}` });
    }
  }

  const revokedFacts = asObjArray(raw.revokedFacts);
  if (revokedFacts.length > 0) {
    badges.push({ label: `撤销认知 ${revokedFacts.length}`, icon: "remove_circle_outline", tone: "pill-amber" });
    for (const f of revokedFacts) {
      details.push({ tag: "撤销认知", text: strField(f, "key") || strField(f, "id") });
    }
  }

  const experiences = asObjArray(raw.experiences);
  if (experiences.length > 0) {
    badges.push({ label: `新习惯 +${experiences.length}`, icon: "auto_fix_high", tone: "pill-green" });
    for (const e of experiences) {
      details.push({ tag: "新习惯", text: strField(e, "guidance") || strField(e, "id") });
    }
  }

  const supportedExperiences = asObjArray(raw.supportedExperiences);
  if (supportedExperiences.length > 0) {
    badges.push({ label: `习惯印证 ${supportedExperiences.length}`, icon: "thumb_up", tone: "pill-green" });
    for (const e of supportedExperiences) {
      const cnt = e.supportCount ? `（第 ${e.supportCount} 次）` : "";
      details.push({ tag: "习惯印证", text: `${strField(e, "guidance") || strField(e, "id")}${cnt}` });
    }
  }

  const retiredExperiences = asObjArray(raw.retiredExperiences);
  if (retiredExperiences.length > 0) {
    badges.push({ label: `淘汰习惯 ${retiredExperiences.length}`, icon: "archive", tone: "pill-amber" });
    for (const e of retiredExperiences) {
      details.push({ tag: "淘汰习惯", text: strField(e, "guidance") || strField(e, "id") });
    }
  }

  const milestones = asObjArray(raw.milestones);
  if (milestones.length > 0) {
    badges.push({ label: `纪念日 +${milestones.length}`, icon: "celebration", tone: "pill-rose" });
    for (const m of milestones) {
      const dt = strField(m, "eventDate");
      details.push({ tag: "纪念日", text: `${strField(m, "title")}${dt ? `（${dt}）` : ""}` });
    }
  }

  if (raw.familyPulse && typeof raw.familyPulse === "object") {
    const pulse = raw.familyPulse as Record<string, unknown>;
    badges.push({ label: "屋里近况", icon: "home", tone: "pill-accent" });
    details.push({ tag: "屋里近况", text: strField(pulse, "summary") || "已更新近况" });
  }

  return { badges, details, totalChanges: details.length };
}

const reflectStats = computed(() => {
  const logs = detail.value?.reflectionLogs ?? [];
  const proposals = detail.value?.metabolismProposals ?? [];
  let totalMessages = 0;
  let totalDiaries = 0;
  let totalChanges = 0;
  for (const log of logs) {
    totalMessages += Number(log.input_messages) || 0;
    totalDiaries += Number(log.input_diaries) || 0;
    totalChanges += parseReflectApplied(log.applied_json).totalChanges;
  }
  const pendingProposals = proposals.filter((p) => p.status === "pending").length;
  return {
    totalRuns: logs.length,
    totalMessages,
    totalDiaries,
    totalChanges,
    pendingProposals,
  };
});

function flash(msg: string) {
  errorText.value = "";
  notice.value = msg;
}

function showError(err: unknown, fallback = "操作未完成") {
  notice.value = "";
  errorText.value = err instanceof Error ? err.message : fallback;
}

async function loadAll(agentName?: string) {
  if (loading.value || lifetime.signal.aborted) return;
  loading.value = true;
  errorText.value = "";
  try {
    const [ov] = await Promise.all([
      timeGrainApi.getOverview(lifetime.signal),
      loadAdminExtras(),
    ]);
    if (lifetime.signal.aborted) return;
    overview.value = ov;
    previewBudget.value = ov.contextBudget || 1100;
    const visible = visibleOverviewAgents.value;
    const nextName =
      (agentName && visible.some((a) => a.name === agentName) ? agentName : "") ||
      (visible.some((a) => a.name === selectedAgent.value)
        ? selectedAgent.value
        : visible[0]?.name || "");
    selectedAgent.value = nextName;
    if (!nextName) {
      detail.value = null;
      globalDrawerOpen.value = true;
      return;
    }
    const det = await timeGrainApi.getAgent(nextName, lifetime.signal);
    if (lifetime.signal.aborted) return;
    detail.value = det;
    heartbeatInput.value = det.meta.heartbeatHours;
    leisureOverride.enabled = det.meta.leisureEnabled ?? -1;
    leisureOverride.floorHours = det.meta.leisureFloorHours ?? 0;
    leisureOverride.shareEnabled = det.meta.leisureShareEnabled ?? -1;
    if (activeTab.value === "preview") {
      await loadPreview();
    }
  } catch (err) {
    showError(err, "暂时无法读取 TimeGrain 1.0 状态");
  } finally {
    loading.value = false;
  }
}

async function loadAdminExtras() {
  try {
    const [candRes, cfgRes] = await Promise.all([
      timeGrainApi.getCandidates(),
      timeGrainApi.getConfig(),
    ]);
    candidates.value = candRes.candidates;
    Object.keys(globalConfig).forEach((k) => delete globalConfig[k]);
    Object.assign(globalConfig, cfgRes.config);
    configLoaded.value = true;
  } catch {
    // Non-blocking
  }
}

async function selectAgent(name: string) {
  if (name === selectedAgent.value && detail.value) return;
  selectedAgent.value = name;
  editingWorkId.value = null;
  auditPreview.value = null;
  await loadAll(name);
}

async function toggleGlobalDrawer() {
  globalDrawerOpen.value = !globalDrawerOpen.value;
  if (globalDrawerOpen.value) {
    await loadAdminExtras();
  }
}

function toggleHideCandidate(name: string) {
  const set = new Set(hiddenCandidates.value);
  if (set.has(name)) {
    set.delete(name);
    saveHiddenCandidates(Array.from(set));
    flash(`已恢复显示 ${name}`);
  } else {
    set.add(name);
    saveHiddenCandidates(Array.from(set));
    flash(`已折叠隐藏 ${name}（可在「官方示例与闲置模板」里恢复）`);
  }
}

async function offboardMember(c: CandidateAgentItem) {
  await runAction(async () => {
    try {
      await timeGrainApi.offboardAgent(c.name, true);
    } catch {
      const list = enabledWhitelistList.value;
      if (list.includes(c.name)) {
        const nextList = list.filter((x) => x !== c.name);
        const res = await timeGrainApi.saveConfig({ TIMEGRAIN_ENABLED_AGENTS: nextList.length > 0 ? nextList.join(",") : "none" });
        Object.assign(globalConfig, res.config);
      } else {
        throw new Error("请先重启 VCPToolBox 后再移除槽位");
      }
    }
    await loadAdminExtras();
  }, `已停用 ${c.name}（历史记忆完整保留）`);
}

async function switchTab(tab: TabId) {
  activeTab.value = tab;
  if (tab === "preview") {
    await loadPreview();
  }
}

async function loadPreview() {
  if (!selectedAgent.value) return;
  try {
    const res = await timeGrainApi.getContextPreview(selectedAgent.value, previewScene.value);
    previewText.value = res.text;
    previewChars.value = res.charCount;
    if (res.budget) previewBudget.value = res.budget;
    recentDiagnostics.value = Array.isArray(res.recallDiagnostics) ? res.recallDiagnostics : [];
  } catch (err) {
    showError(err, "无法生成注入预览");
  }
}

async function runRecallDiagnosis() {
  if (!selectedAgent.value || diagLoading.value) return;
  diagLoading.value = true;
  try {
    diagResult.value = await timeGrainApi.diagnoseRecall(selectedAgent.value, {
      queryText: diagQueryText.value.trim(),
      scene: diagScene.value,
    });
  } catch (err) {
    showError(err, "无法运行召回模拟诊断");
  } finally {
    diagLoading.value = false;
  }
}

function formatDropReason(reason: string | null): string {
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

function formatAbsorbedBadge(absorbedInto: string | null): string {
  if (!absorbedInto) return "入选";
  const hashIdx = absorbedInto.indexOf("#");
  if (hashIdx > -1) {
    return `合并入选（第 ${absorbedInto.slice(hashIdx + 1)} 组）`;
  }
  return "合并入选（同组多值）";
}

function formatVectorMode(mode: string): string {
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

function formatScoreChannel(channel: string): string {
  const map: Record<string, string> = {
    hybrid: "混合（语义+词法）",
    lexical_only: "纯词法",
    lexical_partial_unwarmed: "词法（候选待热）",
    no_query: "无查询词",
    custom_scorer: "自定义评分",
  };
  return map[channel] || channel;
}

async function runAction(fn: () => Promise<unknown>, okMsg: string) {
  if (busy.value) return;
  busy.value = true;
  try {
    await fn();
    flash(okMsg);
    await loadAll(selectedAgent.value);
  } catch (err) {
    showError(err);
  } finally {
    busy.value = false;
  }
}

async function submitAffect() {
  if (!affectForm.mood.trim()) return;
  await runAction(async () => {
    await timeGrainApi.addAffect(selectedAgent.value, {
      mood: affectForm.mood.trim(),
      reason: affectForm.reason.trim(),
      intensity: Number(affectForm.intensity) || 0.6,
    });
    affectForm.mood = "";
    affectForm.reason = "";
  }, "已记下心境");
}

async function submitFact() {
  if (!factForm.key.trim() || !factForm.value.trim()) return;
  const rawHours = String(factForm.temporaryHours ?? "").trim();
  let temporaryHours: number | null = null;
  if (rawHours !== "") {
    const parsed = Number(rawHours);
    if (!Number.isFinite(parsed) || parsed < 0.25 || parsed > 8760) {
      flash("临时有效时长须在 0.25～8760 小时之间");
      return;
    }
    temporaryHours = parsed;
  }
  await runAction(async () => {
    await timeGrainApi.saveFact(selectedAgent.value, {
      category: factForm.category,
      key: factForm.key.trim(),
      value: factForm.value.trim(),
      scope: factForm.scope || "global",
      mode: factForm.mode,
      temporaryHours,
      protected: factForm.protected,
    });
    factForm.key = "";
    factForm.value = "";
    factForm.temporaryHours = "";
    factForm.protected = false;
  }, "已更新认知");
}

function confirmHardDeleteFact(f: SoulFactRow) {
  if (!detail.value) return;
  const isProtected = f.protected === 1 || f.category === "core_identity";
  const msg = isProtected
    ? `「${f.key}」是受保护核心认知，彻底删除后无法恢复且不再参与旧日记防复活纠偏，确定彻底删除吗？`
    : `确定彻底删除「${f.key}」这条记录吗？（若希望保留防旧日记复活纠偏，建议改用「撤销」）`;
  if (!window.confirm(msg)) return;
  const agentId = detail.value.agentId;
  runAction(() => timeGrainApi.deleteFact(agentId, f.id, true), "已彻底删除");
}

async function submitThread() {
  if (!threadForm.title.trim()) return;
  const hours = threadForm.followUpAfterHours ? Number(threadForm.followUpAfterHours) : undefined;
  await runAction(async () => {
    await timeGrainApi.addThread(selectedAgent.value, {
      title: threadForm.title.trim(),
      summary: threadForm.summary.trim(),
      kind: threadForm.kind,
      followUpAfterHours: Number.isFinite(hours) ? hours : undefined,
    });
    threadForm.title = "";
    threadForm.summary = "";
    threadForm.followUpAfterHours = "";
  }, "已添加惦记事项");
}

async function submitMilestone() {
  if (!milestoneForm.title.trim() || !milestoneForm.eventDate) return;
  await runAction(async () => {
    await timeGrainApi.addMilestone(selectedAgent.value, { ...milestoneForm });
    milestoneForm.title = "";
    milestoneForm.eventDate = "";
    milestoneForm.note = "";
    milestoneForm.annual = false;
  }, "已添加纪念点");
}

async function submitPill() {
  if (!pillForm.text.trim()) return;
  await runAction(async () => {
    await timeGrainApi.addPill(selectedAgent.value, pillForm.text.trim());
    pillForm.text = "";
  }, "已放进单轮药盒，下轮回复生效后自动清除");
}

async function submitExperience() {
  if (!expForm.guidance.trim()) return;
  await runAction(async () => {
    await timeGrainApi.addExperience(selectedAgent.value, { ...expForm, status: "trial" });
    expForm.triggerCue = "";
    expForm.guidance = "";
  }, "已添加习惯经验");
}

async function loadExperienceAuditPreview() {
  if (!selectedAgent.value || auditLoading.value) return;
  auditLoading.value = true;
  try {
    auditPreview.value = await timeGrainApi.getExperienceAuditPreview(selectedAgent.value);
  } catch (err) {
    showError(err, "无法生成历史经验体检预览");
  } finally {
    auditLoading.value = false;
  }
}

async function applyCleanupCandidate(item: ExperienceAuditCleanupCandidate) {
  await runAction(async () => {
    await timeGrainApi.applyExperienceAudit(selectedAgent.value, {
      kind: "retire_operational",
      id: item.id,
      note: "历史经验整理：归档技术操作流水账（原记录保留，可随时恢复）",
    });
    auditPreview.value = await timeGrainApi.getExperienceAuditPreview(selectedAgent.value);
  }, "已归档该条技术操作流水（可随时恢复）");
}

async function applyConsolidationGroup(group: ExperienceAuditConsolidationGroup) {
  await runAction(async () => {
    await timeGrainApi.applyExperienceAudit(selectedAgent.value, {
      kind: "consolidate_group",
      keepId: group.keepId,
      memberIds: group.memberIds,
      candidateGuidance: group.candidateGuidance,
      candidateTriggerCue: group.candidateTriggerCue,
    });
    auditPreview.value = await timeGrainApi.getExperienceAuditPreview(selectedAgent.value);
  }, "已归纳相近原则（原记录已保留可恢复）");
}

async function submitInterest() {
  if (!interestForm.topic.trim()) return;
  await runAction(async () => {
    await timeGrainApi.addInterest(selectedAgent.value, { ...interestForm });
    interestForm.topic = "";
    interestForm.question = "";
    interestForm.progressNote = "";
    interestForm.nextStep = "";
  }, "已新增兴趣线");
}

async function submitWork() {
  if (!workForm.title.trim()) return;
  await runAction(async () => {
    await timeGrainApi.addWork(selectedAgent.value, { ...workForm });
    workForm.title = "";
    workForm.summary = "";
    workForm.artifactPath = "";
    workForm.fileName = "";
    workForm.contentText = "";
    workForm.stage = "completed";
    workForm.originKind = "original";
  }, "已收录作品");
}

async function startEditWork(w: SoulWorkRow) {
  if (editingWorkId.value === w.id) {
    editingWorkId.value = null;
    return;
  }
  editingWorkId.value = w.id;
  workEdit.title = w.title;
  workEdit.kind = w.kind;
  workEdit.summary = w.summary;
  workEdit.artifactPath = w.artifact_path;
  workEdit.fileName = "";
  workEdit.stage = w.stage || "completed";
  workEdit.originKind = w.origin_kind || "original";
  workEdit.contentText = w.content_text || "";
  try {
    const res = await timeGrainApi.getWorkContent(selectedAgent.value, w.id);
    if (editingWorkId.value === w.id) {
      if (res.drawerFileName) workEdit.fileName = res.drawerFileName;
      if (res.drawerContent !== null && !workEdit.contentText) {
        workEdit.contentText = res.drawerContent;
      }
    }
  } catch {
    // Non-blocking
  }
}

async function saveWorkEdit(workId: string) {
  await runAction(async () => {
    await timeGrainApi.updateWork(selectedAgent.value, workId, { ...workEdit });
    editingWorkId.value = null;
  }, "已保存作品修改");
}

async function saveLeisureSettings() {
  await runAction(async () => {
    await timeGrainApi.updateSettings(selectedAgent.value, {
      leisureEnabled: leisureOverride.enabled,
      leisureFloorHours: leisureOverride.floorHours,
      leisureShareEnabled: leisureOverride.shareEnabled,
    });
  }, "已保存该成员的闲暇时光覆盖设置");
}

async function toggleGlobalLeisure() {
  const nextEnabled = !(detail.value?.leisure?.enabled ?? overview.value?.leisure?.enabled ?? false);
  await runAction(async () => {
    const res = await timeGrainApi.saveConfig({
      TIMEGRAIN_LEISURE_ENABLED: nextEnabled ? "true" : "false",
    });
    if (configLoaded.value) {
      Object.assign(globalConfig, res.config);
    }
    const label = nextEnabled ? "已开启全局闲暇时光" : "已关闭全局闲暇时光";
    flash(res.liveApplied ? `${label}并实时生效` : `${label}（已写入 config.env，重启后生效）`);
  }, nextEnabled ? "已开启全局闲暇时光" : "已关闭全局闲暇时光");
}

async function previewLeisurePrompt() {
  if (busy.value) return;
  busy.value = true;
  try {
    const res = await timeGrainApi.runLeisure(selectedAgent.value, true, true, leisureSerendipityPreview.value);
    leisureDryRunResult.value = res;
    leisureDryRunDialog.value = true;
  } catch (err) {
    showError(err, "无法生成闲暇提示词预览");
  } finally {
    busy.value = false;
  }
}

async function triggerLeisureNow() {
  await runAction(async () => {
    const res = await timeGrainApi.runLeisure(
      selectedAgent.value,
      false,
      true,
      leisureSerendipityPreview.value ? true : undefined,
    );
    if (res.status === "error") throw new Error(res.error || "执行失败");
    if (res.background || res.resultStatus === "running") {
      flash(res.summary || "自由活动已在后台启动，稍后点刷新即可查看最新记录");
      return;
    }
    flash(`闲暇活动已完成：${res.summary || STATUS_LABELS[res.status] || res.status}`);
  }, "已触发闲暇时光");
}

async function onboardCandidate(name: string) {
  await runAction(async () => {
    const res = await timeGrainApi.onboardAgent(name, true);
    const notes = [];
    if (res.slotInserted) notes.push("已插入槽位");
    if (res.enabledUpdated) notes.push("已加入白名单");
    flash(`成员 ${name} 接入完成${notes.length ? `（${notes.join("，")}）` : ""}`);
    await loadAdminExtras();
  }, `已接入成员 ${name}`);
}

async function saveGlobalConfig() {
  await runAction(async () => {
    const res = await timeGrainApi.saveConfig({ ...globalConfig });
    Object.assign(globalConfig, res.config);
    flash(res.liveApplied ? "全局配置已保存并实时生效" : "全局配置已写入 config.env（重启插件后生效）");
  }, "已保存全局配置");
}

async function runMetabolismCheck() {
  await runAction(async () => {
    const res = await timeGrainApi.runMetabolism(selectedAgent.value);
    flash(`整理完成：自动处理 ${res.autoApplied.length} 项，新增 ${res.proposalsCreated} 条待审建议`);
  }, "已完成灵魂整理体检");
}

async function runReflectNow() {
  await runAction(async () => {
    const res = await timeGrainApi.runReflect(selectedAgent.value, false);
    if (res.status === "skipped") {
      flash(res.reason === "no_new_input" ? "暂无新增对话或日记，无需反刍。" : `已跳过（${res.reason || "繁忙"}）`);
      return;
    }
    if (res.status === "error") throw new Error(res.error || "反刍失败");
    if (res.background || res.resultStatus === "running") {
      flash(res.summary || "闲时反刍已在后台继续执行，稍后点刷新即可查看记录");
      return;
    }
    flash(`反刍完成：${res.summary || "已处理"}（待审建议 +${res.proposalsCreated || 0}）`);
  }, "已完成闲时反刍复盘");
}

async function toggleGlobalReflect() {
  const nextEnabled = !(detail.value?.reflector?.enabled ?? false);
  await runAction(async () => {
    const res = await timeGrainApi.saveConfig({
      TIMEGRAIN_REFLECT_ENABLED: nextEnabled ? "true" : "false",
    });
    if (configLoaded.value) {
      Object.assign(globalConfig, res.config);
    }
    const label = nextEnabled ? "已开启闲时反刍" : "已关闭闲时反刍";
    flash(res.liveApplied ? `${label}并实时生效` : `${label}（已写入 config.env，重启后生效）`);
  }, nextEnabled ? "已开启闲时反刍" : "已关闭闲时反刍");
}

async function previewReflectNow() {
  if (busy.value) return;
  busy.value = true;
  try {
    const res = await timeGrainApi.runReflect(selectedAgent.value, true);
    if (res.status === "error") {
      showError(new Error(res.error || "反刍预览失败"));
      return;
    }
    reflectDryRunResult.value = res;
    reflectDryRunDialog.value = true;
  } catch (err) {
    showError(err, "无法生成反刍预览");
  } finally {
    busy.value = false;
  }
}

const route = useRoute();

const QUERY_TAB_ALIASES: Record<string, TabId> = {
  mood: "mood",
  affect: "mood",
  facts: "facts",
  threads: "threads",
  pills: "pills",
  growth: "growth",
  works: "growth",
  leisure: "leisure",
  metabolism: "metabolism",
  reflect: "metabolism",
  preview: "preview",
};

function resolveQueryTab(raw: unknown): TabId | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  return QUERY_TAB_ALIASES[key] || null;
}

function readQueryAgent(): string | undefined {
  return typeof route.query.agent === "string"
    ? route.query.agent.trim() || undefined
    : undefined;
}

watch(
  () => [route.query.agent, route.query.tab],
  async ([qAgent, qTab]) => {
    const nextTab = resolveQueryTab(qTab);
    if (nextTab && nextTab !== activeTab.value) {
      await switchTab(nextTab);
    }
    const targetAgent = typeof qAgent === "string" ? qAgent.trim() : "";
    if (targetAgent && targetAgent !== selectedAgent.value) {
      const exists = visibleOverviewAgents.value.some((a) => a.name === targetAgent);
      if (exists || !overview.value) {
        await loadAll(targetAgent);
      }
    }
  },
);

watch(
  [activeTab, astrolabeItems, astrolabeCanvas],
  () => {
    nextTick(() => syncAstrolabeLoop());
  },
);

watch(selectedAgent, () => {
  astrolabeHours.value = 0;
  astrolabePlaying.value = false;
  selectedAffectId.value = null;
  hoveredAffectId.value = null;
  threadFilter.value = "all";
  resetAllPages();
});

watch([factFilter, factSearch, showInactiveFacts], () => {
  pagers.facts.page = 1;
});
watch(threadFilter, () => {
  pagers.threads.page = 1;
});
watch(expFilter, () => {
  pagers.experiences.page = 1;
});
watch(auditPreview, () => {
  pagers.auditCleanup.page = 1;
  pagers.auditGroups.page = 1;
});
watch(workFilter, () => {
  pagers.works.page = 1;
});
watch(diagResult, () => {
  pagers.diagTrace.page = 1;
});

watch(detail, () => {
  astrolabeTickBase.value = Date.now();
});

onMounted(() => {
  const initialTab = resolveQueryTab(route.query.tab);
  if (initialTab) activeTab.value = initialTab;
  loadAll(readQueryAgent());
});
onUnmounted(() => {
  stopAstrolabeLoop();
  if (astrolabeResizeObs) {
    astrolabeResizeObs.disconnect();
    astrolabeResizeObs = null;
  }
  lifetime.abort();
});
</script>

<template>
  <section class="soul-page">
    <header class="soul-header">
      <div class="header-left">
        <div class="title-row">
          <span class="material-symbols-outlined title-icon" aria-hidden="true">auto_stories</span>
          <h1 class="soul-title">岁月有痕 · TimeGrain 1.0</h1>
        </div>
        <div v-if="overview" class="status-pills">
          <span class="stat-pill" :class="overview.live ? 'stat-online' : 'stat-offline'">
            <span class="live-dot" />
            {{ overview.live ? "实时在线" : "直连数据库" }}
          </span>
          <span class="stat-pill">预算 {{ overview.contextBudget || 1100 }} 字</span>
          <span class="stat-pill">主动 {{ overview.globalProactiveToday }}/{{ overview.maxGlobalDailyProactive }}</span>
          <span class="stat-pill" :class="overview.leisure?.enabled || overview.leisure?.anyEnabled ? 'stat-warm' : ''">
            闲暇 {{
              overview.leisure?.enabled
                ? `${overview.leisure.usedToday}/${overview.leisure.maxDailyGlobal}`
                : overview.leisure?.anyEnabled
                  ? `部分成员 ${overview.leisure.usedToday}/${overview.leisure.maxDailyGlobal}`
                  : "已关"
            }}
          </span>
        </div>
        <p v-else class="soul-sub">正在读取家里人的状态…</p>
      </div>
      <div class="header-actions">
        <UiButton :variant="globalDrawerOpen ? 'primary' : 'outline'" @click="toggleGlobalDrawer">
          <span class="material-symbols-outlined btn-icon" aria-hidden="true">manage_accounts</span>
          接入成员与配置
        </UiButton>
        <UiButton variant="outline" :loading="loading" @click="loadAll(selectedAgent)">
          <span class="material-symbols-outlined btn-icon" aria-hidden="true">refresh</span>
          刷新
        </UiButton>
      </div>
    </header>

    <div v-if="notice" class="banner banner-ok">
      <span class="material-symbols-outlined banner-icon" aria-hidden="true">check_circle</span>
      <span>{{ notice }}</span>
    </div>
    <div v-if="errorText" class="banner banner-err">
      <span class="material-symbols-outlined banner-icon" aria-hidden="true">warning</span>
      <span>{{ errorText }}</span>
    </div>

    <details v-if="recentSkips.length > 0" class="skip-banner">
      <summary>
        <span class="material-symbols-outlined banner-icon" aria-hidden="true">warning</span>
        最近发现 {{ recentSkips.length }} 条注入跳过诊断记录（点开查看）
      </summary>
      <div class="skip-list">
        <div v-for="(skip, idx) in recentSkips.slice().reverse().slice(0, 8)" :key="idx" class="skip-item">
          <span class="pill-tag">{{ SKIP_REASON_LABELS[skip.reason] || skip.reason }}</span>
          <strong>{{ skip.agentId || "未知成员" }}</strong>
          <span class="muted">{{ formatTime(skip.at) }}<span v-if="skip.detail"> · {{ skip.detail }}</span></span>
        </div>
      </div>
    </details>

    <!-- 全局：接入成员与运行配置（顶置折叠控制台） -->
    <div v-if="globalDrawerOpen" class="global-console-card">
      <div class="global-console-head">
        <div class="global-console-title-wrap">
          <span class="material-symbols-outlined inline-icon" aria-hidden="true">tune</span>
          <div>
            <h2 class="global-console-title">接入成员与全局配置</h2>
            <p class="row-desc">管理参与 TimeGrain 的成员名单与全局运行参数（作用于全站，不影响单个成员历史记忆）</p>
          </div>
        </div>
        <UiButton variant="outline" @click="globalDrawerOpen = false">
          <span class="material-symbols-outlined btn-icon" aria-hidden="true">expand_less</span>
          收起
        </UiButton>
      </div>

      <div class="sub-card">
        <div class="toolbar-row space-between">
          <div class="sub-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">groups</span>
            成员接入管理（{{ tieredCandidates.primary.length }} 位常用成员）
          </div>
          <span class="muted">已自动过滤 Dream* / MemoMaster 等内部辅助角色</span>
        </div>
        <div v-if="tieredCandidates.primary.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">group_off</span>
          <span>暂无常用候选成员，可展开下方模板区挑选接入</span>
        </div>
        <div v-else class="candidate-grid">
          <div v-for="c in tieredCandidates.primary" :key="c.name" class="candidate-item fancy-item">
            <div class="row-main">
              <strong>{{ c.name }}</strong>
              <div class="cand-tags">
                <span class="pill-tag" :class="c.hasSlot ? 'pill-green' : ''">{{ c.hasSlot ? "已有槽位" : "未加槽位" }}</span>
                <span class="pill-tag" :class="c.isEnabled ? 'pill-accent' : ''">{{ c.isEnabled ? "已启用" : "未启用" }}</span>
              </div>
            </div>
            <div class="cand-actions">
              <UiButton v-if="!c.hasSlot || !c.isEnabled" variant="outline" :disabled="busy" @click="onboardCandidate(c.name)">
                <span class="material-symbols-outlined btn-icon" aria-hidden="true">add</span>
                接入
              </UiButton>
              <button
                v-if="c.isEnabled && (c.hasSlot || enabledWhitelistList.includes(c.name))"
                type="button"
                class="cand-link-btn"
                :disabled="busy"
                title="移出启用名单并移除占位符（保留历史数据）"
                @click="offboardMember(c)"
              >
                停用
              </button>
              <button
                v-if="!c.isEnabled"
                type="button"
                class="cand-link-btn"
                title="折叠到下方模板区"
                @click="toggleHideCandidate(c.name)"
              >
                隐藏
              </button>
            </div>
          </div>
        </div>

        <details v-if="tieredCandidates.folded.length > 0" class="folded-cand-drawer">
          <summary>
            <span class="material-symbols-outlined mini-icon" aria-hidden="true">inventory_2</span>
            展开官方示例与闲置模板（{{ tieredCandidates.folded.length }}）
          </summary>
          <div class="candidate-grid folded-cand-grid">
            <div v-for="c in tieredCandidates.folded" :key="`folded-${c.name}`" class="candidate-item muted-row">
              <div class="row-main">
                <strong>{{ c.name }}</strong>
                <div class="cand-tags">
                  <span v-if="c.isPresetSample" class="pill-tag">官方示例</span>
                  <span v-else-if="tieredCandidates.hiddenSet.has(c.name)" class="pill-tag">已隐藏</span>
                  <span v-else class="pill-tag">闲置/变体</span>
                  <span class="pill-tag">{{ c.hasSlot ? "已有槽位" : "未加槽位" }}</span>
                </div>
              </div>
              <div class="cand-actions">
                <UiButton variant="outline" :disabled="busy" @click="onboardCandidate(c.name)">
                  <span class="material-symbols-outlined btn-icon" aria-hidden="true">add</span>
                  接入
                </UiButton>
                <button
                  v-if="tieredCandidates.hiddenSet.has(c.name)"
                  type="button"
                  class="cand-link-btn"
                  @click="toggleHideCandidate(c.name)"
                >
                  恢复
                </button>
              </div>
            </div>
          </div>
        </details>
      </div>

      <div v-if="configLoaded" class="sub-card">
        <div class="toolbar-row space-between">
          <div class="sub-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">settings</span>
            全局运行配置（写入 config.env 并尝试热更新）
          </div>
          <UiButton variant="primary" :disabled="busy" @click="saveGlobalConfig">
            <span class="material-symbols-outlined btn-icon" aria-hidden="true">save</span>
            保存全局配置
          </UiButton>
        </div>
        <div class="cfg-grid">
          <label class="cfg-field">
            <span>启用成员名单（留空表示全部槽位；填 none 全部停用）</span>
            <input v-model="globalConfig.TIMEGRAIN_ENABLED_AGENTS" class="input-field" placeholder="留空表示全部已接入槽位成员；填 none 全部停用；或逗号分隔成员名" />
          </label>
          <label class="cfg-field">
            <span>注入字数预算</span>
            <input v-model="globalConfig.TIMEGRAIN_CONTEXT_BUDGET" class="input-field" type="number" min="200" max="4096" />
          </label>
          <label class="cfg-field">
            <span>安静时段（开始 / 结束）</span>
            <div class="pair-inputs">
              <input v-model="globalConfig.TIMEGRAIN_QUIET_START" class="input-field" placeholder="23:00" />
              <input v-model="globalConfig.TIMEGRAIN_QUIET_END" class="input-field" placeholder="08:30" />
            </div>
          </label>
          <label class="cfg-field">
            <span>主动节律总开关</span>
            <select v-model="globalConfig.TIMEGRAIN_PROACTIVE_ENABLED" class="input-select">
              <option value="false">关闭</option>
              <option value="true">开启</option>
            </select>
            <span class="cfg-hint">回响/分享/灵光/心跳，主动敲门发话题</span>
          </label>
          <label class="cfg-field">
            <span>闲时反刍开关</span>
            <select v-model="globalConfig.TIMEGRAIN_REFLECT_ENABLED" class="input-select">
              <option value="false">关闭</option>
              <option value="true">开启</option>
            </select>
          </label>
          <label class="cfg-field">
            <span>反刍模型（留空自动继承）</span>
            <input v-model="globalConfig.TIMEGRAIN_REFLECT_MODEL" class="input-field" placeholder="留空自动回退" />
          </label>
          <label class="cfg-field">
            <span>闲暇时光总开关</span>
            <select v-model="globalConfig.TIMEGRAIN_LEISURE_ENABLED" class="input-select">
              <option value="false">关闭</option>
              <option value="true">开启</option>
            </select>
          </label>
          <label class="cfg-field">
            <span>闲暇保底阈值（小时）</span>
            <input v-model="globalConfig.TIMEGRAIN_LEISURE_FLOOR_HOURS" class="input-field" type="number" min="6" max="336" />
          </label>
          <label class="cfg-field">
            <span>闲暇每日全家上限</span>
            <input v-model="globalConfig.TIMEGRAIN_LEISURE_DAILY_GLOBAL_LIMIT" class="input-field" type="number" min="0" max="20" />
          </label>
          <label class="cfg-field">
            <span>闲暇允许主动分享</span>
            <select v-model="globalConfig.TIMEGRAIN_LEISURE_SHARE_ENABLED" class="input-select">
              <option value="false">关闭（安静独处）</option>
              <option value="true">开启</option>
            </select>
          </label>
        </div>
      </div>
    </div>

    <!-- 全家福成员栏 -->
    <div v-if="overview && visibleOverviewAgents.length > 0" class="family-strip">
      <button
        v-for="member in visibleOverviewAgents"
        :key="member.name"
        type="button"
        class="member-chip"
        :class="{ active: member.name === selectedAgent, paused: member.paused }"
        @click="selectAgent(member.name)"
      >
        <span class="member-top">
          <span
            class="mood-dot"
            :class="moodDotClass(member.name === selectedAgent && detail ? liveMoodTelemetry.warmthHint : member.multimodal.warmthHint)"
          />
          <strong>{{ member.name }}</strong>
          <span v-if="member.paused" class="badge">暂停</span>
          <span v-if="member.hasPendingContinuation" class="badge badge-cont">续约</span>
          <span v-if="member.pendingPillsCount > 0" class="badge badge-pill">药×{{ member.pendingPillsCount }}</span>
        </span>
        <span class="member-meta">
          {{ member.multimodal.dominantMood }} · 惦记{{ member.openThreadsCount }} · 认知{{ member.factsCount }}
        </span>
      </button>
    </div>

    <!-- 首次使用 / 零成员空态引导 -->
    <div v-if="overview && visibleOverviewAgents.length === 0" class="onboarding-welcome-card">
      <div class="hero-orb orb-indigo" aria-hidden="true">
        <span class="material-symbols-outlined reflect-orb-icon">group_add</span>
      </div>
      <div class="row-main">
        <h2 class="global-console-title">欢迎使用岁月有痕 · TimeGrain 1.0</h2>
        <p class="row-desc">
          当前还没有接入任何成员。在上方「接入成员与全局配置」中点任意一位成员旁的 <strong>「+ 接入」</strong>，
          系统会自动为她写入占位符并建档——接入后，她的角色卡和全部功能页签就会出现在这里。
        </p>
      </div>
    </div>

    <!-- 选中成员 Hero Bar + 呼吸情绪光球 -->
    <div v-if="detail" class="agent-bar">
      <div class="agent-hero">
        <div class="aura-orb" :class="`aura-${liveMoodTelemetry.warmthHint}`" aria-hidden="true">
          <span class="aura-core" />
        </div>
        <div class="agent-bar-info">
          <div class="agent-name-row">
            <h2>{{ detail.agentId }}</h2>
            <span class="pill-tag pill-accent">{{ astrolabeItems[0]?.label || detail.multimodal.dominantMood }} · {{ moodHintLabel }}</span>
          </div>
          <span class="muted">
            累计 {{ detail.meta.turnCount }} 轮 · 上次来聊：{{ formatTime(detail.meta.lastUserAt) }}
            <span v-if="detail.meta.lastLeisureActivityAt"> · 上次闲暇：{{ formatTime(detail.meta.lastLeisureActivityAt) }}</span>
          </span>
          <div class="va-bars">
            <div class="va-item" :title="`合成暖意（-1 牵挂 ~ +1 欢喜）当前：${liveMoodTelemetry.valence >= 0 ? '+' : ''}${liveMoodTelemetry.valence.toFixed(2)}`">
              <span class="va-label">暖意</span>
              <div class="va-track">
                <div class="va-fill va-valence" :style="{ width: `${Math.round(((liveMoodTelemetry.valence + 1) / 2) * 100)}%` }" />
              </div>
              <span class="va-num">{{ liveMoodTelemetry.valence >= 0 ? "+" : "" }}{{ liveMoodTelemetry.valence.toFixed(2) }}</span>
            </div>
            <div class="va-item" :title="`合成起伏（0 沉静 ~ 1 激荡）当前：${liveMoodTelemetry.arousal.toFixed(2)}`">
              <span class="va-label">起伏</span>
              <div class="va-track">
                <div class="va-fill va-arousal" :style="{ width: `${Math.round(liveMoodTelemetry.arousal * 100)}%` }" />
              </div>
              <span class="va-num">{{ liveMoodTelemetry.arousal.toFixed(2) }}</span>
            </div>
            <span class="pill-tag" :class="liveMoodTelemetry.quadrant.tone" :title="liveMoodTelemetry.quadrant.axisHint">
              {{ liveMoodTelemetry.quadrant.title }}<span v-if="liveMoodTelemetry.isProjected"> · +{{ astrolabeHours.toFixed(1) }}h</span>
            </span>
          </div>
        </div>
      </div>

      <div class="agent-bar-controls">
        <label class="inline-label">
          心跳(小时)
          <input v-model.number="heartbeatInput" type="number" min="2" max="168" class="input-mini" />
        </label>
        <UiButton
          variant="outline"
          :disabled="busy"
          @click="runAction(() => timeGrainApi.updateSettings(detail!.agentId, { heartbeatHours: heartbeatInput }), '已更新心跳间隔')"
        >
          保存
        </UiButton>
        <UiButton
          :variant="detail.meta.paused ? 'primary' : 'outline'"
          :disabled="busy"
          @click="runAction(() => timeGrainApi.updateSettings(detail!.agentId, { paused: !detail!.meta.paused }), detail!.meta.paused ? '已恢复注入' : '已暂停注入')"
        >
          <span class="material-symbols-outlined btn-icon" aria-hidden="true">{{ detail.meta.paused ? "play_circle" : "pause_circle" }}</span>
          {{ detail.meta.paused ? "恢复启用" : "暂停" }}
        </UiButton>
      </div>
    </div>

    <!-- 标签导航 -->
    <nav v-if="detail" class="tab-row">
      <button
        v-for="tab in TABS"
        :key="tab.id"
        type="button"
        class="tab-btn"
        :class="{ active: activeTab === tab.id }"
        @click="switchTab(tab.id)"
      >
        <span class="material-symbols-outlined tab-icon" aria-hidden="true">{{ tab.icon }}</span>
        <span>{{ tab.label }}</span>
        <span v-if="tab.id === 'metabolism' && pendingProposalsCount > 0" class="badge badge-alert">{{ pendingProposalsCount }}</span>
        <span v-if="tab.id === 'leisure' && (detail?.pendingContinuations?.length || 0) > 0" class="badge badge-cont">1</span>
      </button>
    </nav>

    <!-- 主内容 -->
    <div v-if="detail" class="panel-card">
      <!-- 1. 心境与近况 -->
      <div v-show="activeTab === 'mood'" class="tab-pane">
        <div class="composer-card">
          <div class="composer-title">
            <span class="material-symbols-outlined mini-icon" aria-hidden="true">add_reaction</span>
            随手记一笔此刻心境
          </div>
          <div class="form-row">
            <input v-model="affectForm.mood" placeholder="情绪词（如：开心、牵挂、温暖）" class="input-field" />
            <input v-model="affectForm.reason" placeholder="原因（自然说明为什么）" class="input-field grow" />
            <input v-model.number="affectForm.intensity" type="number" step="0.1" min="0.1" max="1" class="input-mini" />
            <UiButton variant="primary" :disabled="busy" @click="submitAffect">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">favorite</span>
              记一笔心境
            </UiButton>
          </div>
        </div>

        <!-- 全息心域星盘 · 24h 半衰期星轨推演 -->
        <div v-if="astrolabeItems.length > 0" class="astrolabe-card">
          <div class="astrolabe-head">
            <span class="chart-title">
              <span class="material-symbols-outlined inline-icon" aria-hidden="true">orbit</span>
              全息心域星盘 · 24 小时半衰期星轨推演
            </span>
            <div class="astrolabe-controls">
              <button
                type="button"
                class="chip-btn astrolabe-play"
                :class="{ active: astrolabePlaying }"
                @click="astrolabePlaying = !astrolabePlaying"
              >
                <span class="material-symbols-outlined mini-icon" aria-hidden="true">
                  {{ astrolabePlaying ? "pause" : "play_arrow" }}
                </span>
                {{ astrolabePlaying ? "暂停" : "星轨推演" }}
              </button>
              <div class="astrolabe-ticks" role="group" aria-label="快捷时间刻度">
                <button
                  v-for="tk in [0, 6, 12, 24]"
                  :key="tk"
                  type="button"
                  class="chip-btn"
                  :class="{ active: Math.abs(astrolabeHours - tk) < 0.15 }"
                  @click="setAstrolabeTime(tk)"
                >
                  {{ tk === 0 ? "此刻" : `+${tk}h` }}
                </button>
              </div>
              <input
                v-model.number="astrolabeHours"
                type="range"
                min="0"
                max="24"
                step="0.1"
                aria-label="未来 24 小时时间推演滑块"
                class="astrolabe-slider"
                @input="astrolabePlaying = false"
              />
              <span class="astrolabe-time">{{ astrolabeHours <= 0.05 ? "此刻" : `+${astrolabeHours.toFixed(1)}h` }}</span>
            </div>
          </div>

          <div class="astrolabe-cockpit">
            <div class="astrolabe-stage-pane">
              <canvas
                ref="astrolabeCanvas"
                class="astrolabe-canvas"
                :style="{ cursor: hoveredAffectId ? 'pointer' : 'crosshair' }"
                @pointermove="onAstrolabeMove"
                @pointerleave="hoveredAffectId = null"
                @click="onAstrolabeClick"
              />
            </div>

            <aside v-if="focusedAstrolabeItem" class="astrolabe-hud-pane">
              <!-- 合成心域遥测三格 -->
              <div class="hud-metrics">
                <div class="hud-metric">
                  <span class="hud-metric-label">暖意</span>
                  <strong class="hud-metric-val">{{ focusedAstrolabeItem.avgValence >= 0 ? "+" : "" }}{{ focusedAstrolabeItem.avgValence.toFixed(2) }}</strong>
                  <div class="hud-mini-track">
                    <div class="hud-mini-fill va-valence" :style="{ width: `${Math.round(((focusedAstrolabeItem.avgValence + 1) / 2) * 100)}%` }" />
                  </div>
                </div>
                <div class="hud-metric">
                  <span class="hud-metric-label">起伏</span>
                  <strong class="hud-metric-val">{{ focusedAstrolabeItem.avgArousal.toFixed(2) }}</strong>
                  <div class="hud-mini-track">
                    <div class="hud-mini-fill va-arousal" :style="{ width: `${Math.round(focusedAstrolabeItem.avgArousal * 100)}%` }" />
                  </div>
                </div>
                <div class="hud-metric">
                  <span class="hud-metric-label">在燃 / 余韵</span>
                  <strong class="hud-metric-val">{{ focusedAstrolabeItem.activeCount }} / {{ focusedAstrolabeItem.echoCount }}</strong>
                  <span class="hud-quad-chip">{{ focusedAstrolabeItem.quadrant.title }}</span>
                </div>
              </div>
              <div class="hud-centroid-hint">
                <span class="centroid-gem" aria-hidden="true" />
                <span>心境重心象限：<strong>{{ focusedAstrolabeItem.quadrant.title }}</strong>（{{ focusedAstrolabeItem.quadrant.axisHint }}）</span>
              </div>

              <!-- 锁定星体深度检视卡 -->
              <div
                class="hud-focus-card"
                :style="{ '--focus-color': focusedAstrolabeItem.item.color }"
              >
                <div class="hud-focus-head">
                  <span class="hud-focus-dot" :style="{ background: focusedAstrolabeItem.item.color, boxShadow: `0 0 10px ${focusedAstrolabeItem.item.color}` }" />
                  <strong class="hud-focus-title">{{ focusedAstrolabeItem.item.label }}</strong>
                  <span class="hud-focus-pct" :style="{ color: focusedAstrolabeItem.item.color }">{{ focusedAstrolabeItem.pct }}%</span>
                </div>
                <p class="hud-focus-reason">{{ focusedAstrolabeItem.item.reason || "（未注明具体缘由）" }}</p>
                <div class="hud-focus-pills">
                  <span class="hud-pill">{{ focusedAstrolabeItem.stateLabel }}</span>
                  <span class="hud-pill">t½ {{ focusedAstrolabeItem.item.halfLifeH }}h</span>
                  <span v-if="focusedAstrolabeItem.val < 0.10" class="hud-pill">已自然淡出</span>
                  <span v-else-if="focusedAstrolabeItem.remEcho > 0.05" class="hud-pill">{{ focusedAstrolabeItem.remEcho.toFixed(1) }}h→余韵</span>
                  <span v-if="focusedAstrolabeItem.val >= 0.10" class="hud-pill">{{ focusedAstrolabeItem.remFade.toFixed(1) }}h→平复</span>
                  <span v-if="resolveAffectTimeText(focusedAstrolabeItem.item)" class="hud-pill">{{ resolveAffectTimeText(focusedAstrolabeItem.item) }}</span>
                </div>
              </div>

              <!-- 星轨快选列表 -->
              <div class="hud-star-list">
                <button
                  v-for="s in astrolabeItems"
                  :key="s.id"
                  type="button"
                  class="hud-star-row"
                  :class="{ locked: focusedAstrolabeItem.item.id === s.id }"
                  :style="{ '--star-color': s.color }"
                  @click="selectedAffectId = s.id"
                  @pointerenter="hoveredAffectId = s.id"
                  @pointerleave="hoveredAffectId = null"
                >
                  <span class="hud-star-dot" :style="{ background: s.color, boxShadow: `0 0 6px ${s.color}` }" />
                  <span class="hud-star-name">{{ s.label }}</span>
                  <div class="hud-star-track">
                    <div class="hud-star-fill" :style="{ width: `${Math.round(astrolabeValAt(s, astrolabeHours) * 100)}%`, background: s.color }" />
                  </div>
                  <span class="hud-star-pct">{{ Math.round(astrolabeValAt(s, astrolabeHours) * 100) }}%</span>
                </button>
              </div>
            </aside>
          </div>
        </div>

        <h3 class="sec-title">
          <span class="material-symbols-outlined inline-icon" aria-hidden="true">favorite</span>
          活跃心境（{{ detail.affects.active.length }}）
        </h3>
        <div v-if="detail.affects.active.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">spa</span>
          <span>此刻心境平稳，没有强烈的起伏</span>
        </div>
        <div v-for="item in detail.affects.active" :key="item.id" class="row-item fancy-item accent-amber">
          <div class="row-main">
            <div class="row-title-line">
              <strong>{{ item.moodLabel }}</strong>
              <span class="pill-tag pill-amber">强度 {{ Math.round(item.intensity * 100) }}%</span>
              <span class="pill-tag">{{ resolveAffectSourceText(item) }}</span>
              <span v-if="resolveAffectTimeText(item)" class="pill-tag">{{ resolveAffectTimeText(item) }}</span>
            </div>
            <div class="intensity-track">
              <div class="intensity-fill" :style="{ width: `${Math.round(item.intensity * 100)}%` }" />
            </div>
            <p class="row-desc">{{ item.reason || "（未注明具体缘由）" }}</p>
          </div>
          <div class="row-actions">
            <UiButton variant="outline" @click="runAction(() => timeGrainApi.resolveAffect(detail!.agentId, item.id, 'resolve'), '已标记放下（保留余韵）')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">spa</span>
              放下
            </UiButton>
            <UiButton variant="outline" @click="runAction(() => timeGrainApi.resolveAffect(detail!.agentId, item.id, 'reappraise'), '已重评归零')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">restart_alt</span>
              归零
            </UiButton>
          </div>
        </div>

        <h3 class="sec-title">
          <span class="material-symbols-outlined inline-icon" aria-hidden="true">blur_on</span>
          淡淡余韵（{{ detail.affects.echo.length }}）
        </h3>
        <div v-if="detail.affects.echo.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">air</span>
          <span>暂无残留余韵</span>
        </div>
        <div v-for="item in detail.affects.echo" :key="item.id" class="row-item fancy-item muted-row">
          <div class="row-main">
            <div class="row-title-line">
              <strong>{{ item.moodLabel }}</strong>
              <span class="pill-tag">余韵 {{ Math.round(item.intensity * 100) }}%</span>
              <span class="pill-tag">{{ resolveAffectSourceText(item) }}</span>
              <span v-if="resolveAffectTimeText(item)" class="pill-tag">{{ resolveAffectTimeText(item) }}</span>
            </div>
            <p class="row-desc">{{ item.reason }}</p>
          </div>
        </div>

        <h3 class="sec-title">
          <span class="material-symbols-outlined inline-icon" aria-hidden="true">home</span>
          屋里近况（家族轻感知）
        </h3>
        <div v-if="detail.familyPulse.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">cottage</span>
          <span>暂时没有其他家人的近期动态</span>
        </div>
        <div v-for="p in detail.familyPulse" :key="p.id" class="timeline-item fancy-item">
          <span class="avatar-chip" aria-hidden="true">{{ p.agent_id.slice(0, 1) }}</span>
          <div class="row-main">
            <strong>{{ p.agent_id }}</strong>
            <p class="row-desc">{{ p.summary }}</p>
          </div>
          <span class="muted">{{ formatTime(p.created_at) }}</span>
        </div>
      </div>

      <!-- 2. 她眼中的主人 -->
      <div v-show="activeTab === 'facts'" class="tab-pane">
        <div class="section-hero hero-indigo">
          <div class="reflect-hero-left">
            <div class="hero-orb orb-indigo">
              <span class="reflect-orb-ring" />
              <span class="material-symbols-outlined reflect-orb-icon" aria-hidden="true">psychology</span>
            </div>
            <div class="reflect-hero-meta">
              <div class="row-title-line">
                <h3 class="reflect-hero-title">她眼中的主人</h3>
                <span class="stat-pill">{{ factsSummary.activeCount }} 条有效认知</span>
                <span v-if="factsSummary.protectedCount > 0" class="stat-pill stat-warm">
                  <span class="material-symbols-outlined mini-icon" aria-hidden="true">shield_lock</span>
                  受保护 {{ factsSummary.protectedCount }}
                </span>
                <span class="stat-pill">偏好 {{ factsSummary.preferenceCount }}</span>
              </div>
              <p class="row-desc">记录你提过的偏好、事实与相处脉络，随新对话动态合并更新，旧认知不会再从旧日记诈尸。</p>
              <div v-if="factsSummary.activeCount > 0" class="fact-ribbon-wrap">
                <div class="fact-ribbon-track" aria-label="有效认知构成比例">
                  <div
                    v-if="factsSummary.preferenceCount > 0"
                    class="fact-seg fact-seg-pref"
                    :style="{ width: `${factsSummary.prefPct}%` }"
                    :title="`偏好 ${factsSummary.preferenceCount} 条 (${factsSummary.prefPct}%)`"
                  />
                  <div
                    v-if="factsSummary.factCount > 0"
                    class="fact-seg fact-seg-fact"
                    :style="{ width: `${factsSummary.factPct}%` }"
                    :title="`事实 ${factsSummary.factCount} 条 (${factsSummary.factPct}%)`"
                  />
                  <div
                    v-if="factsSummary.relationshipCount > 0"
                    class="fact-seg fact-seg-rel"
                    :style="{ width: `${factsSummary.relPct}%` }"
                    :title="`关系 ${factsSummary.relationshipCount} 条 (${factsSummary.relPct}%)`"
                  />
                </div>
                <div class="fact-ribbon-legend">
                  <span class="ribbon-dot-item"><i class="ribbon-dot dot-pref" />偏好 {{ factsSummary.preferenceCount }}</span>
                  <span class="ribbon-dot-item"><i class="ribbon-dot dot-fact" />事实 {{ factsSummary.factCount }}</span>
                  <span class="ribbon-dot-item"><i class="ribbon-dot dot-rel" />关系 {{ factsSummary.relationshipCount }}</span>
                  <span class="ribbon-dot-item ribbon-lock">
                    <span class="material-symbols-outlined mini-icon" aria-hidden="true">shield_lock</span>
                    受保护 {{ factsSummary.protectedCount }}/{{ factsSummary.activeCount }}（{{ factsSummary.protectedPct }}%）
                  </span>
                </div>
              </div>
            </div>
          </div>
          <div class="reflect-hero-actions">
            <input v-model="factSearch" placeholder="搜索认知或偏好…" class="input-field" />
            <label class="inline-label"><input v-model="showInactiveFacts" type="checkbox" /> 显示已更新/撤销历史</label>
          </div>
        </div>

        <div class="composer-card">
          <div class="composer-title">
            <span class="material-symbols-outlined mini-icon" aria-hidden="true">edit_note</span>
            新增或更新一条认知
          </div>
          <div class="form-row">
            <select v-model="factForm.category" class="input-select">
              <option value="preference">偏好</option>
              <option value="fact">事实</option>
              <option value="relationship">关系</option>
            </select>
            <input v-model="factForm.key" placeholder="键名（推荐中文主题，如：观影偏好）" class="input-field" />
            <input v-model="factForm.value" placeholder="内容" class="input-field grow" />
            <select v-model="factForm.scope" class="input-select" aria-label="适用场景">
              <option value="global">全局通用</option>
              <option value="casual">日常闲聊</option>
              <option value="technical">工作 / 技术</option>
            </select>
            <select v-model="factForm.mode" class="input-select" aria-label="写入模式" title="同主题多项喜好可选并存追加">
              <option value="auto">自动并存/更新</option>
              <option value="append">并存追加（多值）</option>
              <option value="replace">覆盖替换同键</option>
            </select>
            <input
              v-model="factForm.temporaryHours"
              type="number"
              min="0.25"
              max="8760"
              step="0.5"
              placeholder="临时小时(可空)"
              class="input-field"
              style="max-width: 8.5rem"
            />
            <label class="inline-label"><input v-model="factForm.protected" type="checkbox" /> 受保护</label>
            <UiButton variant="primary" :disabled="busy" @click="submitFact">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">save</span>
              保存
            </UiButton>
          </div>
        </div>

        <div class="sec-head-row">
          <div class="filter-chips">
            <button type="button" class="chip-btn" :class="{ active: factFilter === 'all' }" @click="factFilter = 'all'">
              全部 ({{ factsSummary.activeCount }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: factFilter === 'preference' }" @click="factFilter = 'preference'">
              生活偏好 ({{ factsSummary.personalPrefCount }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: factFilter === 'fact' }" @click="factFilter = 'fact'">
              事实与关系 ({{ factsSummary.personalFactCount }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: factFilter === 'temp' }" @click="factFilter = 'temp'">
              临时状态 ({{ factsSummary.tempCount }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: factFilter === 'ops' }" @click="factFilter = 'ops'">
              技术与流水 ({{ factsSummary.opsCount }})
            </button>
          </div>
        </div>

        <div v-if="filteredFacts.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">search_off</span>
          <span>暂无匹配条目</span>
        </div>
        <div
          v-for="f in pagedFacts"
          :key="f.id"
          class="row-item fancy-item"
          :class="f.status !== 'active' ? 'muted-row' : (f.protected === 1 ? 'accent-amber' : 'accent-indigo')"
        >
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill-tag" :class="CATEGORY_META[f.category]?.tone || 'pill-accent'">
                <span class="material-symbols-outlined mini-icon" aria-hidden="true">{{ CATEGORY_META[f.category]?.icon || "info" }}</span>
                {{ CATEGORY_LABELS[f.category] || f.category }}
              </span>
              <span v-if="f.protected === 1" class="pill-tag pill-amber">
                <span class="material-symbols-outlined mini-icon" aria-hidden="true">shield_lock</span>
                受保护
              </span>
              <span v-if="f.domainLabel && f.domainLabel !== f.key" class="pill-tag pill-accent">
                {{ f.domainLabel }}
              </span>
              <span v-if="f.status === 'active' && (f.siblingCount || 0) > 1" class="pill-tag pill-green">
                并存 ×{{ f.siblingCount }}
              </span>
              <span v-if="f.valid_until" class="pill-tag pill-amber">
                临时 · 至 {{ formatTime(f.valid_until) }}
              </span>
              <span v-if="f.isOperationalLog || f.scope === 'technical'" class="pill-tag">
                技术/流水
              </span>
              <strong>{{ f.key }}</strong>
            </div>
            <p class="row-desc">{{ f.value }} <span class="muted">（{{ f.scope }} · {{ STATUS_LABELS[f.status] || f.status }}）</span></p>
          </div>
          <div class="row-actions">
            <UiButton
              v-if="f.status === 'active'"
              variant="outline"
              @click="runAction(() => timeGrainApi.deleteFact(detail!.agentId, f.id, false), '已撤销')"
            >
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">undo</span>
              撤销
            </UiButton>
            <UiButton variant="outline" @click="confirmHardDeleteFact(f)">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">delete_outline</span>
              删除
            </UiButton>
          </div>
        </div>
        <TimeGrainPagination
          :total="filteredFacts.length"
          v-model:page="pagers.facts.page"
          v-model:page-size="pagers.facts.pageSize"
          :size-options="[10, 20, 50]"
        />
      </div>

      <!-- 3. 惦记的事 & 纪念点 -->
      <div v-show="activeTab === 'threads'" class="tab-pane">
        <div class="composer-card">
          <div class="composer-title">
            <span class="material-symbols-outlined mini-icon" aria-hidden="true">bookmark_add</span>
            记下一件惦记或约定
          </div>
          <div class="form-row">
            <input v-model="threadForm.title" placeholder="事项标题" class="input-field" />
            <input v-model="threadForm.summary" placeholder="简要说明" class="input-field grow" />
            <select v-model="threadForm.kind" class="input-select">
              <option value="follow_up">惦记</option>
              <option value="agreement">约定</option>
              <option value="shared_event">共同经历</option>
              <option value="curiosity">好奇（不催回响）</option>
            </select>
            <input v-model="threadForm.followUpAfterHours" type="number" min="0" placeholder="几小时后回响" class="input-mini-wide" />
            <UiButton variant="primary" :disabled="busy" @click="submitThread">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">add_task</span>
              记下
            </UiButton>
          </div>
        </div>

        <div class="sec-head-row">
          <h3 class="sec-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">bookmark_heart</span>
            事项列表（{{ filteredThreads.length }}/{{ threadCounts.all }}）
          </h3>
          <div class="filter-chips">
            <button type="button" class="chip-btn" :class="{ active: threadFilter === 'all' }" @click="threadFilter = 'all'">
              全部 ({{ threadCounts.all }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: threadFilter === 'open' }" @click="threadFilter = 'open'">
              进行中 ({{ threadCounts.open }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: threadFilter === 'closed' }" @click="threadFilter = 'closed'">
              已了结历史 ({{ threadCounts.closed }})
            </button>
          </div>
        </div>
        <div v-if="filteredThreads.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">bookmark_border</span>
          <span>当前筛选下没有挂着的事项</span>
        </div>
        <div
          v-for="t in pagedThreads"
          :key="t.id"
          class="timeline-item fancy-item"
          :class="t.status === 'open' ? 'accent-amber' : 'muted-row'"
        >
          <div class="tl-icon" :class="THREAD_KIND_META[t.kind]?.cls || 'rtl-idle'">
            <span class="material-symbols-outlined" aria-hidden="true">{{ THREAD_KIND_META[t.kind]?.icon || "bookmark_heart" }}</span>
          </div>
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill-tag" :class="t.kind === 'curiosity' ? 'pill-indigo' : ''">{{ THREAD_KIND_META[t.kind] ? THREAD_KIND_LABELS[t.kind] : t.kind }}</span>
              <span class="pill-tag">{{ STATUS_LABELS[t.status] || t.status }}</span>
              <strong>{{ t.title }}</strong>
            </div>
            <p class="row-desc">{{ t.summary || "（无补充说明）" }}</p>
          </div>
          <div class="row-actions">
            <UiButton v-if="t.status === 'open'" variant="outline" @click="runAction(() => timeGrainApi.updateThreadStatus(detail!.agentId, t.id, 'resolved'), '已解决，关联牵挂已联动松开')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">task_alt</span>
              已解决
            </UiButton>
            <UiButton v-if="t.status === 'open'" variant="outline" @click="runAction(() => timeGrainApi.updateThreadStatus(detail!.agentId, t.id, 'no_follow_up'), '已设为不再追问')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">notifications_off</span>
              别再问
            </UiButton>
            <UiButton variant="outline" @click="runAction(() => timeGrainApi.deleteThread(detail!.agentId, t.id), '已删除事项')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">delete_outline</span>
              删除
            </UiButton>
          </div>
        </div>
        <TimeGrainPagination
          :total="filteredThreads.length"
          v-model:page="pagers.threads.page"
          v-model:page-size="pagers.threads.pageSize"
          :size-options="[8, 16, 40]"
        />

        <div class="composer-card">
          <div class="composer-title">
            <span class="material-symbols-outlined mini-icon" aria-hidden="true">event_available</span>
            登记一个重要日子 / 纪念点
          </div>
          <div class="form-row">
            <input v-model="milestoneForm.title" placeholder="纪念点名称" class="input-field" />
            <input v-model="milestoneForm.eventDate" type="date" class="input-field" />
            <input v-model="milestoneForm.note" placeholder="想提醒的一句话" class="input-field grow" />
            <label class="inline-label"><input v-model="milestoneForm.annual" type="checkbox" /> 每年</label>
            <UiButton variant="primary" :disabled="busy" @click="submitMilestone">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">add</span>
              添加
            </UiButton>
          </div>
        </div>

        <h3 class="sec-title">
          <span class="material-symbols-outlined inline-icon" aria-hidden="true">celebration</span>
          重要日子 / 共同纪念点（{{ detail.milestones.length }}）
        </h3>
        <div v-if="detail.milestones.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">calendar_today</span>
          <span>尚未登记纪念点</span>
        </div>
        <div v-for="m in pagedMilestones" :key="m.id" class="milestone-card fancy-item accent-rose">
          <div class="cal-badge" aria-hidden="true">
            <span class="cal-month">{{ splitMilestoneDate(m.event_date).month }}</span>
            <span class="cal-day">{{ splitMilestoneDate(m.event_date).day }}</span>
          </div>
          <div class="row-main">
            <div class="row-title-line">
              <strong>{{ m.title }}</strong>
              <span class="pill-tag">{{ m.event_date }}</span>
              <span v-if="milestoneCountdown(m)" class="pill-tag" :class="milestoneCountdown(m)!.tone">
                {{ milestoneCountdown(m)!.text }}
              </span>
              <span v-if="m.annual === 1" class="pill-tag pill-indigo">
                <span class="material-symbols-outlined mini-icon" aria-hidden="true">event_repeat</span>
                每年
              </span>
            </div>
            <p v-if="m.note" class="row-desc">{{ m.note }}</p>
          </div>
          <UiButton variant="outline" @click="runAction(() => timeGrainApi.deleteMilestone(detail!.agentId, m.id), '已删除纪念点')">
            <span class="material-symbols-outlined btn-icon" aria-hidden="true">delete_outline</span>
            删除
          </UiButton>
        </div>
        <TimeGrainPagination
          :total="detail.milestones.length"
          v-model:page="pagers.milestones.page"
          v-model:page-size="pagers.milestones.pageSize"
          :size-options="[8, 16, 40]"
        />
      </div>

      <!-- 4. 单轮药盒 -->
      <div v-show="activeTab === 'pills'" class="tab-pane">
        <div class="section-hero hero-rose">
          <div class="reflect-hero-left">
            <div class="hero-orb orb-rose">
              <span class="reflect-orb-ring" />
              <span class="material-symbols-outlined reflect-orb-icon" aria-hidden="true">medication</span>
            </div>
            <div class="reflect-hero-meta">
              <div class="row-title-line">
                <h3 class="reflect-hero-title">单轮药盒 · 一次性轻声叮嘱</h3>
                <span class="stat-pill" :class="detail.pills.length > 0 ? 'stat-warm' : ''">
                  {{ detail.pills.length > 0 ? `待生效 ${detail.pills.length} 颗` : "当前空盒" }}
                </span>
              </div>
              <p class="row-desc">只在下一次回复悄悄生效一次，注入后立即销毁，不会写进长期档案。</p>
            </div>
          </div>
        </div>

        <div class="composer-card">
          <div class="form-row">
            <input v-model="pillForm.text" placeholder="例如：下次回复短一点，控制在两三句内" class="input-field grow" />
            <UiButton variant="primary" :disabled="busy" @click="submitPill">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">add_circle</span>
              放入药盒
            </UiButton>
          </div>
        </div>

        <div v-if="detail.pills.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">inventory_2</span>
          <span>药盒是空的，下轮交流按平时来</span>
        </div>
        <div v-for="p in detail.pills" :key="p.id" class="timeline-item fancy-item accent-rose">
          <div class="tl-icon rtl-rose">
            <span class="material-symbols-outlined" aria-hidden="true">medication_liquid</span>
          </div>
          <div class="row-main">
            <strong>{{ p.text }}</strong>
            <p class="row-desc">放入时间：{{ formatTime(p.created_at) }} · 下轮回复用完即消</p>
          </div>
          <UiButton variant="outline" @click="runAction(() => timeGrainApi.deletePill(detail!.agentId, p.id), '已取出')">
            <span class="material-symbols-outlined btn-icon" aria-hidden="true">eject</span>
            取出
          </UiButton>
        </div>
      </div>

      <!-- 5. 习惯与作品馆 -->
      <div v-show="activeTab === 'growth'" class="tab-pane">
        <div class="sec-head-row">
          <h3 class="sec-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">auto_fix_high</span>
            沉淀的行为经验（{{ filteredExperiences.length }}/{{ experienceLayerCounts.total }}）
          </h3>
          <div class="filter-chips">
            <button type="button" class="chip-btn" :class="{ active: expFilter === 'active' }" @click="expFilter = 'active'">
              成熟习惯 ({{ experienceLayerCounts.active }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: expFilter === 'trial' }" @click="expFilter = 'trial'">
              形成中原则 ({{ experienceLayerCounts.trial }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: expFilter === 'all' }" @click="expFilter = 'all'">
              全部 ({{ experienceLayerCounts.total }})
            </button>
            <button type="button" class="chip-btn" :class="{ active: expFilter === 'retired' }" @click="expFilter = 'retired'">
              已撤回历史 ({{ experienceLayerCounts.retired }})
            </button>
            <UiButton variant="outline" :loading="auditLoading" @click="loadExperienceAuditPreview">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">fact_check</span>
              历史经验只读整理预览
            </UiButton>
          </div>
        </div>
        <div v-if="auditPreview" class="audit-preview-card">
          <div class="sec-head-row">
            <div class="row-title-line">
              <span class="pill-tag pill-indigo">只读预览 · 未改动原记录</span>
              <strong>共 {{ auditPreview.total }} 条</strong>
              <span class="muted">
                成熟 {{ auditPreview.counts.activeHabits }} · 形成中 {{ auditPreview.counts.formingPrinciples }} · 疑似技术流水 {{ auditPreview.counts.cleanupCandidates }} · 可归纳 {{ auditPreview.counts.consolidationGroups }} 组 · 冲突 {{ auditPreview.counts.potentialConflicts }}
              </span>
            </div>
            <UiButton variant="outline" @click="auditPreview = null">收起预览</UiButton>
          </div>
          <div v-if="auditPreview.cleanupCandidates.length > 0" class="audit-section">
            <div class="audit-sub-title">疑似技术操作/命令流水账（建议归档，可随时恢复）</div>
            <div v-for="cand in pagedAuditCleanup" :key="cand.id" class="audit-row">
              <div class="row-main">
                <span class="pill-tag pill-amber">操作流水</span>
                <strong>{{ cand.guidance }}</strong>
                <p v-if="cand.evidenceNote" class="row-desc">{{ cand.evidenceNote }}</p>
              </div>
              <UiButton variant="outline" :disabled="busy" @click="applyCleanupCandidate(cand)">确认归档（可恢复）</UiButton>
            </div>
            <TimeGrainPagination
              :total="auditPreview.cleanupCandidates.length"
              v-model:page="pagers.auditCleanup.page"
              v-model:page-size="pagers.auditCleanup.pageSize"
              :size-options="[6, 15, 30]"
            />
          </div>
          <div v-if="auditPreview.consolidationGroups.length > 0" class="audit-section">
            <div class="audit-sub-title">可归纳相近原则（保守保留最高印证次数，不虚增）</div>
            <div v-for="group in pagedAuditGroups" :key="group.keepId" class="audit-row">
              <div class="row-main">
                <span class="pill-tag pill-indigo">保守印证 {{ group.conservativelyVerifiedSupportCount }}</span>
                <strong>{{ group.candidateGuidance }}</strong>
                <p class="row-desc">
                  拟保留主条 + 归并 {{ group.members.length - 1 }} 条相近记录：{{ group.members.map((m) => m.guidance).join(" / ") }}
                </p>
              </div>
              <UiButton variant="outline" :disabled="busy" @click="applyConsolidationGroup(group)">确认归纳</UiButton>
            </div>
            <TimeGrainPagination
              :total="auditPreview.consolidationGroups.length"
              v-model:page="pagers.auditGroups.page"
              v-model:page-size="pagers.auditGroups.pageSize"
              :size-options="[6, 15, 30]"
              item-label="组"
            />
          </div>
          <div v-if="auditPreview.potentialConflicts.length > 0" class="audit-section">
            <div class="audit-sub-title">潜在方向冲突（请人工判断保留哪条或拆清条件）</div>
            <div v-for="cf in auditPreview.potentialConflicts" :key="`${cf.aId}-${cf.bId}`" class="audit-row">
              <div class="row-main">
                <span class="pill-tag pill-amber">冲突</span>
                <p class="row-desc">A：{{ cf.aGuidance }} ｜ B：{{ cf.bGuidance }}</p>
              </div>
            </div>
          </div>
          <div
            v-if="auditPreview.cleanupCandidates.length === 0 && auditPreview.consolidationGroups.length === 0 && auditPreview.potentialConflicts.length === 0"
            class="row-desc"
          >
            当前记录结构挺清爽，没有检测到明显的操作流水账、重复组或冲突。
          </div>
        </div>
        <div class="composer-card">
          <div class="form-row">
            <select v-model="expForm.scene" class="input-select">
              <option value="casual">日常闲聊</option>
              <option value="technical">工作/技术</option>
              <option value="global">通用</option>
            </select>
            <input v-model="expForm.triggerCue" placeholder="触发情境" class="input-field" />
            <input v-model="expForm.guidance" placeholder="长期行为/相处原则（勿填命令或文件路径）" class="input-field grow" />
            <UiButton variant="primary" :disabled="busy" @click="submitExperience">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">add</span>
              添加
            </UiButton>
          </div>
        </div>
        <div v-if="filteredExperiences.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">psychology_alt</span>
          <span>当前筛选下暂无经验记录，会在相处与反刍里慢慢长出来</span>
        </div>
        <div
          v-for="e in pagedExperiences"
          :key="e.id"
          class="row-item fancy-item"
          :class="e.status === 'retired' ? 'muted-row' : (e.status === 'active' ? 'accent-emerald' : 'accent-amber')"
        >
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill-tag" :class="e.status === 'active' ? 'pill-green' : e.status === 'trial' ? 'pill-amber' : ''">
                <span class="material-symbols-outlined mini-icon" aria-hidden="true">
                  {{ e.status === "active" ? "verified" : e.status === "trial" ? "science" : "archive" }}
                </span>
                {{ STATUS_LABELS[e.status] || e.status }}
              </span>
              <span class="pill-tag">{{ e.scene }}</span>
              <span class="pill-tag pill-indigo">
                <span class="material-symbols-outlined mini-icon" aria-hidden="true">thumb_up</span>
                印证 {{ e.support_count }} 次
              </span>
              <span class="star-ladder" :class="{ retired: e.status === 'retired' }" aria-label="习惯晋升星阶">
                <span class="ladder-node" :class="{ lit: e.status !== 'retired' && e.support_count >= 1 }">初试</span>
                <span class="ladder-line" :class="{ lit: e.status !== 'retired' && (e.support_count >= 2 || e.status === 'active') }" />
                <span class="ladder-node" :class="{ lit: e.status !== 'retired' && (e.support_count >= 2 || e.status === 'active') }">复验</span>
                <span class="ladder-line" :class="{ lit: e.status === 'active' }" />
                <span class="ladder-star" :class="{ active: e.status === 'active' }">
                  {{ e.status === "active" ? "★ 生效" : e.status === "retired" ? "已撤回" : "☆ 待升格" }}
                </span>
              </span>
            </div>
            <p class="row-desc"><strong v-if="e.trigger_cue">{{ e.trigger_cue }}时：</strong>{{ e.behavior_guidance }}</p>
            <p v-if="e.evidence_note" class="row-desc muted">形成依据：{{ e.evidence_note }}</p>
            <p v-if="e.counter_note" class="row-desc muted">调整/撤回说明：{{ e.counter_note }}</p>
          </div>
          <div class="row-actions">
            <UiButton v-if="e.status === 'trial'" variant="outline" @click="runAction(() => timeGrainApi.updateExperience(detail!.agentId, e.id, 'promote'), '已升格生效')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">upgrade</span>
              升格
            </UiButton>
            <UiButton v-if="e.status !== 'retired'" variant="outline" @click="runAction(() => timeGrainApi.updateExperience(detail!.agentId, e.id, 'retire'), '已撤回经验')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">archive</span>
              撤回
            </UiButton>
            <UiButton v-if="e.status === 'retired'" variant="outline" @click="runAction(() => timeGrainApi.updateExperience(detail!.agentId, e.id, 'restore'), '已恢复经验')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">restore</span>
              恢复
            </UiButton>
            <UiButton variant="outline" @click="runAction(() => timeGrainApi.deleteExperience(detail!.agentId, e.id), '已删除')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">delete_outline</span>
              删除
            </UiButton>
          </div>
        </div>
        <TimeGrainPagination
          :total="filteredExperiences.length"
          v-model:page="pagers.experiences.page"
          v-model:page-size="pagers.experiences.pageSize"
          :size-options="[10, 20, 50]"
        />

        <div class="sec-head-row">
          <h3 class="sec-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">explore</span>
            个人兴趣（活跃 {{ activeInterestsCount }}/3）
          </h3>
          <div class="cap-dots" aria-hidden="true">
            <span v-for="n in 3" :key="n" class="cap-dot" :class="{ filled: n <= activeInterestsCount }" />
          </div>
        </div>
        <div class="composer-card">
          <div class="form-row">
            <input v-model="interestForm.topic" placeholder="兴趣主题" class="input-field" />
            <input v-model="interestForm.progressNote" placeholder="当前进展" class="input-field grow" />
            <input v-model="interestForm.nextStep" placeholder="下一步打算" class="input-field" />
            <UiButton variant="primary" :disabled="busy" @click="submitInterest">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">add</span>
              添加兴趣
            </UiButton>
          </div>
        </div>
        <div v-if="detail.interests.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">lightbulb</span>
          <span>暂无兴趣线</span>
        </div>
        <div v-for="i in detail.interests" :key="i.id" class="row-item fancy-item" :class="i.status === 'active' ? 'accent-indigo' : 'muted-row'">
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill-tag" :class="i.status === 'active' ? 'pill-indigo' : ''">{{ STATUS_LABELS[i.status] || i.status }}</span>
              <strong>{{ i.topic }}</strong>
            </div>
            <p class="row-desc">{{ i.progress_note || "刚开始琢磨" }}<span v-if="i.next_step"> · 下一步：{{ i.next_step }}</span></p>
          </div>
          <div class="row-actions">
            <UiButton v-if="i.status === 'active'" variant="outline" @click="runAction(() => timeGrainApi.updateInterest(detail!.agentId, i.id, { status: 'paused' }), '已暂停兴趣')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">pause</span>
              暂停
            </UiButton>
            <UiButton v-if="i.status === 'paused'" variant="outline" @click="runAction(() => timeGrainApi.updateInterest(detail!.agentId, i.id, { status: 'active' }), '已恢复兴趣')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">play_arrow</span>
              恢复
            </UiButton>
          </div>
        </div>

        <div class="sec-head-row">
          <h3 class="sec-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">palette</span>
            作品馆（{{ filteredWorks.length }}）
          </h3>
          <div class="filter-chips">
            <button type="button" class="chip-btn" :class="{ active: workFilter === 'all' }" @click="workFilter = 'all'">全部</button>
            <button type="button" class="chip-btn" :class="{ active: workFilter === 'original' }" @click="workFilter = 'original'">原创</button>
            <button type="button" class="chip-btn" :class="{ active: workFilter === 'collection' }" @click="workFilter = 'collection'">收藏</button>
            <button type="button" class="chip-btn" :class="{ active: workFilter === 'wip' }" @click="workFilter = 'wip'">构想/草稿</button>
          </div>
        </div>
        <div class="composer-card">
          <div class="form-row">
            <input v-model="workForm.title" placeholder="作品名" class="input-field" />
            <select v-model="workForm.stage" class="input-select">
              <option value="idea">构想</option>
              <option value="draft">草稿</option>
              <option value="completed">完稿</option>
            </select>
            <select v-model="workForm.originKind" class="input-select">
              <option value="original">原创</option>
              <option value="collection">外部收藏</option>
            </select>
            <input v-model="workForm.kind" placeholder="类型（note/midi/image）" class="input-mini-wide" />
            <input v-model="workForm.summary" placeholder="简介" class="input-field grow" />
            <input v-model="workForm.artifactPath" placeholder="文件路径或链接（可选）" class="input-field" />
            <input v-model="workForm.fileName" placeholder="存入个人抽屉文件名（如 sketch.md）" class="input-field" />
            <UiButton variant="primary" :disabled="busy" @click="submitWork">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">library_add</span>
              收录
            </UiButton>
          </div>
          <textarea v-model="workForm.contentText" rows="2" placeholder="可选：直接填写正文内容，有正文的作品会被自动标记为「已核验」" class="input-textarea" />
        </div>

        <div v-if="filteredWorks.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">brush</span>
          <span>当前筛选下还没有作品</span>
        </div>
        <div v-for="w in pagedWorks" :key="w.id" class="work-card fancy-item" :class="w.status !== 'active' ? 'muted-row' : (w.stage === 'completed' ? 'accent-emerald' : 'accent-amber')">
          <div class="work-head">
            <div class="tl-icon rtl-diary">
              <span class="material-symbols-outlined" aria-hidden="true">{{ workKindIcon(w.kind) }}</span>
            </div>
            <div class="row-main">
              <div class="row-title-line">
                <span class="pill-tag">{{ w.kind }}</span>
                <span class="pill-tag" :class="w.stage === 'completed' ? 'pill-green' : 'pill-amber'">
                  <span v-if="w.stage === 'completed'" class="material-symbols-outlined mini-icon" aria-hidden="true">check_circle</span>
                  {{ WORK_STAGE_LABELS[w.stage || 'completed'] || w.stage }}
                </span>
                <span class="pill-tag" :class="w.origin_kind === 'collection' ? 'pill-indigo' : ''">{{ w.origin_kind === 'collection' ? '收藏' : '原创' }}</span>
                <span v-if="w.verified === 1" class="pill-tag pill-green">
                  <span class="material-symbols-outlined mini-icon" aria-hidden="true">verified</span>
                  已核验
                </span>
                <strong>{{ w.title }}</strong> <span class="muted">v{{ w.version }}</span>
              </div>
              <p class="row-desc">{{ w.summary }} <span v-if="w.artifact_path" class="muted">（{{ w.artifact_path }}）</span></p>
            </div>
            <div class="row-actions">
              <UiButton variant="outline" @click="startEditWork(w)">
                <span class="material-symbols-outlined btn-icon" aria-hidden="true">edit</span>
                {{ editingWorkId === w.id ? "收起" : "阅读/编辑" }}
              </UiButton>
              <UiButton v-if="w.status === 'active'" variant="outline" @click="runAction(() => timeGrainApi.withdrawWork(detail!.agentId, w.id), '已撤下作品')">
                <span class="material-symbols-outlined btn-icon" aria-hidden="true">unpublished</span>
                撤下
              </UiButton>
            </div>
          </div>
          <div v-if="editingWorkId === w.id" class="work-editor">
            <div class="form-row">
              <input v-model="workEdit.title" class="input-field grow" placeholder="作品标题" />
              <select v-model="workEdit.stage" class="input-select">
                <option value="idea">构想</option>
                <option value="draft">草稿</option>
                <option value="completed">完稿</option>
              </select>
              <select v-model="workEdit.originKind" class="input-select">
                <option value="original">原创</option>
                <option value="collection">外部收藏</option>
              </select>
              <input v-model="workEdit.artifactPath" class="input-field" placeholder="产物路径或 URL" />
              <input v-model="workEdit.fileName" class="input-field" placeholder="个人抽屉文件名（如 card.html）" />
            </div>
            <input v-model="workEdit.summary" class="input-field" placeholder="简介" />
            <textarea v-model="workEdit.contentText" rows="5" class="input-textarea" placeholder="作品正文或笔记内容…" />
            <div class="row-actions">
              <UiButton variant="primary" :disabled="busy" @click="saveWorkEdit(w.id)">
                <span class="material-symbols-outlined btn-icon" aria-hidden="true">save</span>
                保存修改
              </UiButton>
            </div>
          </div>
        </div>
        <TimeGrainPagination
          :total="filteredWorks.length"
          v-model:page="pagers.works.page"
          v-model:page-size="pagers.works.pageSize"
          :size-options="[8, 16, 40]"
          item-label="件"
        />
      </div>

      <!-- 6. 闲暇时光 -->
      <div v-show="activeTab === 'leisure'" class="tab-pane">
        <div class="section-hero hero-emerald" :class="{ 'hero-emerald-on': detail.leisure?.enabled || detail.leisure?.agent?.effectiveEnabled }">
          <div class="reflect-hero-left">
            <div class="hero-orb" :class="detail.leisure?.enabled || detail.leisure?.agent?.effectiveEnabled ? 'orb-emerald' : 'orb-neutral'">
              <span class="reflect-orb-ring" />
              <span class="material-symbols-outlined reflect-orb-icon" aria-hidden="true">coffee</span>
            </div>
            <div class="reflect-hero-meta">
              <div class="row-title-line">
                <h3 class="reflect-hero-title">闲暇时光 · 自主生活</h3>
                <span class="stat-pill" :class="detail.leisure?.enabled ? 'stat-warm' : ''">
                  {{ detail.leisure?.enabled ? "全局已开启" : "全局已关闭" }}
                </span>
                <span class="stat-pill" :class="detail.leisure?.agent?.effectiveEnabled ? 'stat-online' : ''">
                  <span v-if="detail.leisure?.agent?.effectiveEnabled" class="live-dot" />
                  {{ detail.leisure?.agent?.effectiveEnabled ? "该成员已启用" : "该成员暂未启用" }}
                </span>
              </div>
              <div class="reflect-param-pills">
                <span class="pill-tag">保底阈值 {{ detail.leisure?.agent?.effectiveFloorHours ?? 48 }}h</span>
                <span class="pill-tag">今日全家 {{ detail.leisure?.usedToday ?? 0 }}/{{ detail.leisure?.maxDailyGlobal ?? 2 }}</span>
                <span class="pill-tag">{{ detail.leisure?.agent?.effectiveShareEnabled ? "允许主动分享" : "安静独处模式" }}</span>
                <span class="pill-tag">{{ detail.leisure?.timerRunning ? "巡检运行中" : "巡检未启动" }}</span>
                <span v-if="detail.leisure?.agent?.waitingReason" class="pill-tag pill-indigo">
                  {{ LEISURE_WAIT_LABELS[detail.leisure.agent.waitingReason] || detail.leisure.agent.waitingReason }}
                </span>
                <span v-if="detail.leisure?.agent?.earliestEligibleAt" class="pill-tag">
                  最早资格 {{ formatTime(detail.leisure.agent.earliestEligibleAt) }}
                </span>
              </div>
              <p v-if="detail.leisure?.lastError" class="err-line">
                最近巡检异常：{{ detail.leisure.lastError.message }}
              </p>
              <p class="roam-hint">
                日常自动唤醒默认含 35%「无界漫游」概率；点亮右侧按钮可让本次预览或立即活动暂隐既有兴趣，去未知领域自由采风。
              </p>
            </div>
          </div>
          <div class="reflect-hero-actions">
            <UiButton
              :variant="detail.leisure?.enabled ? 'outline' : 'primary'"
              :disabled="busy"
              @click="toggleGlobalLeisure"
            >
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">
                {{ detail.leisure?.enabled ? "pause_circle" : "play_circle" }}
              </span>
              {{ detail.leisure?.enabled ? "关闭全局闲暇" : "开启全局闲暇" }}
            </UiButton>
            <button
              type="button"
              class="roam-toggle-btn"
              :class="{ active: leisureSerendipityPreview }"
              :aria-pressed="leisureSerendipityPreview"
              title="仅作用于本次预览或立即自由活动"
              @click="leisureSerendipityPreview = !leisureSerendipityPreview"
            >
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">travel_explore</span>
              {{ leisureSerendipityPreview ? "无界漫游 · 本次开启" : "无界漫游" }}
            </button>
            <UiButton variant="outline" :disabled="busy" @click="previewLeisurePrompt">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">visibility</span>
              预览提示词
            </UiButton>
            <UiButton variant="primary" :disabled="busy" @click="triggerLeisureNow">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">bolt</span>
              立即自由活动
            </UiButton>
          </div>
        </div>

        <!-- 已检测工具生态 -->
        <div class="sub-card">
          <div class="sub-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">construction</span>
            已检测到的可用工具生态
          </div>
          <div class="tool-groups">
            <div v-for="(tools, grp) in groupedTools" :key="grp" class="tool-group">
              <span class="muted">{{ TOOL_GROUP_LABELS[grp] || grp }}：</span>
              <span v-if="tools.length === 0" class="muted">暂无</span>
              <span v-for="t in tools" :key="t.name" class="pill-tag pill-accent">{{ t.label }}（{{ t.name }}）</span>
            </div>
          </div>
        </div>

        <!-- 成员级覆盖设置 -->
        <div class="sub-card">
          <div class="sub-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">tune</span>
            该成员的闲暇时光单独设置
          </div>
          <div class="form-row">
            <label class="inline-label">
              总开关
              <select v-model.number="leisureOverride.enabled" class="input-select">
                <option :value="-1">继承全局</option>
                <option :value="1">强制开启</option>
                <option :value="0">强制关闭</option>
              </select>
            </label>
            <label class="inline-label">
              保底小时（0=继承）
              <input v-model.number="leisureOverride.floorHours" type="number" min="0" max="336" class="input-mini" />
            </label>
            <label class="inline-label">
              分享权限
              <select v-model.number="leisureOverride.shareEnabled" class="input-select">
                <option :value="-1">继承全局</option>
                <option :value="1">允许分享</option>
                <option :value="0">安静独处</option>
              </select>
            </label>
            <UiButton variant="outline" :disabled="busy" @click="saveLeisureSettings">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">save</span>
              保存成员设置
            </UiButton>
          </div>
          <p class="row-desc" style="margin-top: 0.45rem;">
            全局关闭时，把单个成员设为「强制开启」也会自动拉起该成员的后台巡检，适合先挑一人试跑。
          </p>
        </div>

        <!-- 待执行续约卡片（最多并存 3 条不同话题书签） -->
        <div
          v-for="cont in (detail.pendingContinuations || [])"
          :key="cont.id"
          class="cont-card"
        >
          <div class="row-main">
            <span class="pill-tag pill-indigo">待续书签（第 {{ cont.chain_depth }}/2 步）</span>
            <strong>{{ cont.topic }}</strong>
            <p class="row-desc">
              {{ cont.note || "下次闲暇继续看看" }}
              · 预计 {{ formatTime(cont.due_at) }}
            </p>
          </div>
          <UiButton
            variant="outline"
            :disabled="busy"
            @click="runAction(() => timeGrainApi.cancelContinuation(detail!.agentId, cont.id), '已取消续约')"
          >
            取消
          </UiButton>
        </div>

        <!-- 活动时间轴 -->
        <h3 class="sec-title">
          <span class="material-symbols-outlined inline-icon" aria-hidden="true">timeline</span>
          闲暇活动记录（{{ detail.leisureLogs?.length || 0 }}）
        </h3>
        <div v-if="!detail.leisureLogs || detail.leisureLogs.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">local_cafe</span>
          <span>还没有闲暇记录。可以先点「预览提示词」看看她醒来会收到什么线索</span>
        </div>
        <div v-for="log in pagedLeisureLogs" :key="log.id" class="timeline-item fancy-item">
          <div class="tl-icon" :class="`tl-${log.status}`">
            <span class="material-symbols-outlined" aria-hidden="true">{{ leisureModeIcon(log.mode) }}</span>
          </div>
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill-tag">{{ STATUS_LABELS[log.status] || log.status }}</span>
              <span class="pill-tag">{{ log.trigger_kind }}</span>
              <span v-if="parseEvidence(log.evidence_json).serendipity" class="pill-tag pill-indigo">无界漫游</span>
              <span v-if="parseEvidence(log.evidence_json).unauthorizedShareAttempt" class="pill-tag pill-amber">越权分享已拦截</span>
              <strong>{{ log.summary }}</strong>
            </div>
            <p class="row-desc">
              {{ formatTime(log.created_at) }}
              <span v-if="log.tool_used"> · 工具：{{ log.tool_used }}</span>
              <span v-if="Number(parseEvidence(log.evidence_json).newWorks) > 0"> · 作品+{{ parseEvidence(log.evidence_json).newWorks }}</span>
              <span v-if="parseEvidence(log.evidence_json).diaryChanged"> · 日记已更新</span>
              <span v-if="parseEvidence(log.evidence_json).toolCallRecordVerified"> · 已核验调用记录</span>
            </p>
            <p v-if="log.error" class="err-line">{{ log.error }}</p>
          </div>
        </div>
        <TimeGrainPagination
          :total="detail.leisureLogs?.length || 0"
          v-model:page="pagers.leisureLogs.page"
          v-model:page-size="pagers.leisureLogs.pageSize"
          :size-options="[8, 16, 30]"
        />
      </div>

      <!-- 7. 灵魂整理 -->
      <div v-show="activeTab === 'metabolism'" class="tab-pane">
        <!-- 反刍引擎仪态卡 -->
        <div class="reflect-hero" :class="{ 'reflect-hero-on': detail.reflector?.enabled, 'reflect-hero-busy': detail.reflector?.running }">
          <div class="reflect-hero-left">
            <div class="reflect-orb" :class="{ 'reflect-orb-on': detail.reflector?.enabled, 'reflect-orb-busy': detail.reflector?.running }">
              <span class="reflect-orb-ring" />
              <span class="material-symbols-outlined reflect-orb-icon" aria-hidden="true">
                {{ detail.reflector?.running ? "autorenew" : detail.reflector?.enabled ? "auto_awesome" : "nights_stay" }}
              </span>
            </div>
            <div class="reflect-hero-meta">
              <div class="row-title-line">
                <h3 class="reflect-hero-title">闲时与日记反刍</h3>
                <span class="stat-pill" :class="detail.reflector?.running ? 'stat-warm' : detail.reflector?.enabled ? 'stat-online' : ''">
                  <span v-if="detail.reflector?.enabled || detail.reflector?.running" class="live-dot" />
                  {{ detail.reflector?.running ? "反刍消化中" : detail.reflector?.enabled ? "静候巡检中" : "已关闭" }}
                </span>
              </div>
              <div class="reflect-param-pills">
                <span class="pill-tag">
                  <span class="material-symbols-outlined mini-icon" aria-hidden="true">smart_toy</span>
                  {{ detail.reflector?.model || "默认继承" }}
                </span>
                <span class="pill-tag">
                  <span class="material-symbols-outlined mini-icon" aria-hidden="true">hourglass_empty</span>
                  静默 {{ detail.reflector?.idleMinutes ?? 15 }}m
                </span>
                <span class="pill-tag">
                  <span class="material-symbols-outlined mini-icon" aria-hidden="true">schedule</span>
                  冷却 {{ detail.reflector?.cooldownMinutes ?? 30 }}m
                </span>
                <span v-if="detail.reflector?.lastReflectAt" class="pill-tag">
                  <span class="material-symbols-outlined mini-icon" aria-hidden="true">history</span>
                  上次 {{ formatTime(detail.reflector.lastReflectAt) }}
                </span>
              </div>
              <p v-if="detail.reflector?.lastReflectSummary" class="reflect-quote">
                {{ detail.reflector.lastReflectSummary }}
              </p>
            </div>
          </div>
          <div class="reflect-hero-actions">
            <UiButton
              :variant="detail.reflector?.enabled ? 'outline' : 'primary'"
              :disabled="busy"
              @click="toggleGlobalReflect"
            >
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">
                {{ detail.reflector?.enabled ? "pause_circle" : "play_circle" }}
              </span>
              {{ detail.reflector?.enabled ? "关闭闲时反刍" : "开启闲时反刍" }}
            </UiButton>
            <UiButton variant="outline" :disabled="busy" @click="previewReflectNow">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">visibility</span>
              预览反刍
            </UiButton>
            <UiButton variant="outline" :disabled="busy" @click="runReflectNow">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">auto_awesome</span>
              立即反刍复盘
            </UiButton>
            <UiButton variant="primary" :disabled="busy" @click="runMetabolismCheck">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">cleaning_services</span>
              立即体检整理
            </UiButton>
          </div>
        </div>

        <!-- 4 格统计微卡 -->
        <div class="reflect-kpi-grid">
          <div class="reflect-kpi">
            <span class="material-symbols-outlined kpi-icon kpi-amber" aria-hidden="true">auto_stories</span>
            <div class="kpi-body">
              <span class="kpi-val">{{ reflectStats.totalRuns }}</span>
              <span class="kpi-label">近期反刍次数</span>
            </div>
          </div>
          <div class="reflect-kpi">
            <span class="material-symbols-outlined kpi-icon kpi-indigo" aria-hidden="true">forum</span>
            <div class="kpi-body">
              <span class="kpi-val">{{ reflectStats.totalMessages }} / {{ reflectStats.totalDiaries }}</span>
              <span class="kpi-label">已消化 对话 / 日记</span>
            </div>
          </div>
          <div class="reflect-kpi">
            <span class="material-symbols-outlined kpi-icon kpi-green" aria-hidden="true">auto_fix_high</span>
            <div class="kpi-body">
              <span class="kpi-val">{{ reflectStats.totalChanges }}</span>
              <span class="kpi-label">自动沉淀改动</span>
            </div>
          </div>
          <div class="reflect-kpi" :class="{ 'kpi-alert': reflectStats.pendingProposals > 0 }">
            <span class="material-symbols-outlined kpi-icon" :class="reflectStats.pendingProposals > 0 ? 'kpi-rose' : 'kpi-muted'" aria-hidden="true">verified_user</span>
            <div class="kpi-body">
              <span class="kpi-val">
                {{ reflectStats.pendingProposals }}
                <span v-if="reflectStats.pendingProposals > 0" class="live-dot kpi-dot" />
              </span>
              <span class="kpi-label">待你拍板</span>
            </div>
          </div>
        </div>

        <!-- 上半区：待你拍板的整理建议 -->
        <div class="sec-head-row">
          <h3 class="sec-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">verified_user</span>
            待你拍板的整理建议
          </h3>
          <span class="pill-tag" :class="reflectStats.pendingProposals > 0 ? 'pill-amber' : 'pill-green'">
            {{ reflectStats.pendingProposals > 0 ? `${reflectStats.pendingProposals} 条待确认` : "全部已处理" }}
          </span>
        </div>
        <div v-if="detail.metabolismProposals.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">spa</span>
          <span>心镜澄明，暂无需要你拍板的整理建议</span>
        </div>
        <div
          v-for="prop in pagedProposals"
          :key="prop.id"
          class="row-item prop-card"
          :class="prop.status === 'pending' ? 'prop-pending' : 'muted-row'"
        >
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill-tag" :class="PROPOSAL_KIND_META[prop.kind]?.tone || 'pill-accent'">
                <span class="material-symbols-outlined mini-icon" aria-hidden="true">
                  {{ PROPOSAL_KIND_META[prop.kind]?.icon || "info" }}
                </span>
                {{ PROPOSAL_KIND_META[prop.kind]?.label || prop.kind }}
              </span>
              <span class="pill-tag">{{ STATUS_LABELS[prop.status] || prop.status }}</span>
            </div>
            <p class="row-desc prop-summary">{{ prop.summary }}</p>
          </div>
          <div v-if="prop.status === 'pending'" class="row-actions">
            <UiButton variant="primary" @click="runAction(() => timeGrainApi.decideProposal(detail!.agentId, prop.id, 'approve'), '已批准执行')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">check_circle</span>
              批准
            </UiButton>
            <UiButton variant="outline" @click="runAction(() => timeGrainApi.decideProposal(detail!.agentId, prop.id, 'dismiss'), '已忽略')">
              <span class="material-symbols-outlined btn-icon" aria-hidden="true">close</span>
              忽略
            </UiButton>
          </div>
        </div>
        <TimeGrainPagination
          :total="detail.metabolismProposals.length"
          v-model:page="pagers.proposals.page"
          v-model:page-size="pagers.proposals.pageSize"
          :size-options="[8, 20, 50]"
        />

        <!-- 下半区：闲时反刍战报时间轴 -->
        <div class="sec-head-row">
          <h3 class="sec-title">
            <span class="material-symbols-outlined inline-icon" aria-hidden="true">history_edu</span>
            闲时反刍战报（{{ detail.reflectionLogs?.length || 0 }}）
          </h3>
        </div>
        <div v-if="!detail.reflectionLogs || detail.reflectionLogs.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">nights_stay</span>
          <span>暂无反刍战报（对话静默或写完新日记后会自动沉淀）</span>
        </div>
        <div v-for="log in pagedReflectionLogs" :key="log.id" class="timeline-item reflect-log-card">
          <div
            class="tl-icon"
            :class="log.status === 'error' ? 'rtl-error' : (REFLECT_TRIGGER_META[log.trigger_reason]?.cls || 'rtl-idle')"
          >
            <span class="material-symbols-outlined" aria-hidden="true">
              {{ log.status === "error" ? "error_outline" : (REFLECT_TRIGGER_META[log.trigger_reason]?.icon || "auto_awesome") }}
            </span>
          </div>
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill-tag">{{ REFLECT_TRIGGER_META[log.trigger_reason]?.label || log.trigger_reason }}</span>
              <span class="pill-tag" :class="log.status === 'error' ? 'pill-rose' : 'pill-green'">
                {{ STATUS_LABELS[log.status] || log.status }}
              </span>
              <strong>{{ log.summary || log.error || "已执行" }}</strong>
            </div>
            <p class="row-desc">
              {{ formatTime(log.created_at) }} · 模型 {{ log.model || "-" }} · 对话 {{ log.input_messages }} 条 · 日记 {{ log.input_diaries }} 篇
              <span v-if="log.proposals_created > 0"> · 待审建议 +{{ log.proposals_created }}</span>
            </p>
            <div class="battle-badges">
              <span
                v-for="(badge, bIdx) in parseReflectApplied(log.applied_json).badges"
                :key="bIdx"
                class="pill-tag"
                :class="badge.tone"
              >
                <span class="material-symbols-outlined mini-icon" aria-hidden="true">{{ badge.icon }}</span>
                {{ badge.label }}
              </span>
              <span
                v-if="log.status !== 'error' && parseReflectApplied(log.applied_json).badges.length === 0 && log.proposals_created === 0"
                class="muted"
              >
                平稳消化，无需改写状态
              </span>
            </div>
            <details v-if="parseReflectApplied(log.applied_json).details.length > 0" class="reflect-details">
              <summary>展开查看本轮改动明细（{{ parseReflectApplied(log.applied_json).details.length }} 项）</summary>
              <ul class="reflect-detail-list">
                <li v-for="(d, dIdx) in parseReflectApplied(log.applied_json).details" :key="dIdx">
                  <span class="pill-tag">{{ d.tag }}</span>
                  <span>{{ d.text }}</span>
                </li>
              </ul>
            </details>
          </div>
        </div>
        <TimeGrainPagination
          :total="detail.reflectionLogs?.length || 0"
          v-model:page="pagers.reflectionLogs.page"
          v-model:page-size="pagers.reflectionLogs.pageSize"
          :size-options="[6, 12, 24]"
        />
      </div>

      <!-- 8. 注入透视 -->
      <div v-show="activeTab === 'preview'" class="tab-pane">
        <div class="sub-card">
          <div class="toolbar-row space-between">
            <div class="sub-title">
              <span class="material-symbols-outlined inline-icon" aria-hidden="true">visibility</span>
              注入透视预览
            </div>
            <div class="row-actions">
              <label class="inline-label">
                场景：
                <select v-model="previewScene" class="input-select" @change="loadPreview">
                  <option value="casual">日常闲聊</option>
                  <option value="technical">工作 / 技术</option>
                </select>
              </label>
              <UiButton variant="outline" @click="loadPreview">
                <span class="material-symbols-outlined btn-icon" aria-hidden="true">refresh</span>
                重新生成
              </UiButton>
            </div>
          </div>

          <!-- 分段光谱预算条 -->
          <div class="spectrum-wrap">
            <div class="budget-meta">
              <span>动态注入光谱占比（不含预算外尾注/药盒）</span>
              <strong>
                {{ previewBreakdown.dynamicChars }} / {{ previewBreakdown.budget }} 字
                （{{ previewBreakdown.dynamicPct }}%<span v-if="previewBreakdown.overBudget" class="over-warn"> · 超出</span>）
              </strong>
            </div>
            <div class="spectrum-track" role="img" :aria-label="`已占用 ${previewBreakdown.dynamicChars} / ${previewBreakdown.budget} 字`">
              <div
                v-for="seg in previewBreakdown.dynamic"
                :key="seg.key"
                class="spectrum-seg"
                :style="{ width: `${seg.pct}%`, background: seg.color }"
                :title="`${seg.label}：${seg.chars} 字 (${seg.pct}%)`"
              />
            </div>
            <div class="spectrum-legend">
              <span v-for="seg in previewBreakdown.dynamic" :key="`leg-${seg.key}`" class="spectrum-chip">
                <i class="spectrum-dot" :style="{ background: seg.color }" />
                {{ seg.label }} <b>{{ seg.chars }}</b>
              </span>
              <span class="spectrum-chip chip-remain">
                <i class="spectrum-dot dot-remain" />
                剩余留白 <b>{{ previewBreakdown.remainingChars }}</b>
              </span>
              <span
                v-for="ex in previewBreakdown.exempt"
                :key="`ex-${ex.key}`"
                class="spectrum-chip chip-exempt"
                :title="`${ex.label} 不计入 ${previewBreakdown.budget} 字动态预算`"
              >
                <i class="spectrum-dot" :style="{ background: ex.color }" />
                +{{ ex.label }} <b>{{ ex.chars }}</b>（预算外）
              </span>
            </div>
          </div>

          <pre class="preview-box">{{ previewText || "（暂无内容）" }}</pre>
        </div>

        <!-- P17 召回透视与模拟诊断 -->
        <div class="sub-card">
          <div class="toolbar-row space-between">
            <div class="sub-title">
              <span class="material-symbols-outlined inline-icon" aria-hidden="true">troubleshoot</span>
              召回透视与模拟诊断（只读，不消耗药盒/不写库）
            </div>
            <div class="row-actions">
              <select v-model="diagScene" class="input-select" aria-label="模拟场景">
                <option value="">自动判定场景</option>
                <option value="casual">日常闲聊</option>
                <option value="technical">工作 / 技术</option>
              </select>
              <UiButton variant="outline" :disabled="diagLoading" @click="runRecallDiagnosis">
                <span class="material-symbols-outlined btn-icon" aria-hidden="true">science</span>
                {{ diagLoading ? "模拟中…" : "模拟本轮召回" }}
              </UiButton>
            </div>
          </div>
          <input
            v-model="diagQueryText"
            class="diag-query-input"
            type="text"
            placeholder="输入想验证的用户提问（例如：今晚想找部电影看看，按我的喜好推荐几部）"
            @keyup.enter="runRecallDiagnosis"
          />

          <div v-if="diagResult" class="diag-summary-wrap">
            <div class="status-pills">
              <span class="stat-pill">场景：{{ diagResult.scene }}</span>
              <span class="stat-pill">
                清洗：{{ diagResult.queryCleanup.rawLength }} → {{ diagResult.queryCleanup.cleanLength }} 字
                <template v-if="diagResult.queryCleanup.strippedWrappers.length">（已剥离 {{ diagResult.queryCleanup.strippedWrappers.join(", ") }}）</template>
              </span>
              <span class="stat-pill">
                向量通道：{{ formatVectorMode(diagResult.vectorPrep.mode) }} · {{ diagResult.vectorPrep.elapsedMs }}ms
                （{{ diagResult.vectorPrep.queryVectorReady ? diagResult.vectorPrep.queryVectorSource : "无查询向量" }}）
              </span>
              <span class="stat-pill">
                渲染条目/覆盖原条：{{ diagResult.renderedFactCount }} / {{ diagResult.coveredFactCount }}
              </span>
              <span class="stat-pill">
                动态预算：{{ diagResult.usedChars }} / {{ diagResult.budget }} 字
              </span>
            </div>
            <div class="diag-table-wrap">
              <table class="diag-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>ID / 主题</th>
                    <th>字面 · 语义 · 融合</th>
                    <th>通道</th>
                    <th>关联来源</th>
                    <th>状态 / 落选原因</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="item in pagedDiagTrace" :key="item.id" :class="{ 'diag-row-hit': item.selected }">
                    <td>{{ item.rank }}</td>
                    <td>
                      <span class="diag-id">{{ item.id }}</span>
                      <span v-if="item.key" class="diag-key"> {{ item.key }}</span>
                      <span v-if="item.topicGroup" class="pill-tag">{{ item.topicGroup }}</span>
                    </td>
                    <td>{{ item.lex.toFixed(2) }} · {{ item.sem === null ? "—" : item.sem.toFixed(2) }} · <b>{{ item.fused.toFixed(2) }}</b></td>
                    <td>{{ formatScoreChannel(item.channel) }}</td>
                    <td>{{ item.associationSource || (item.ragTopicCueHit ? "RAG线索" : "直召") }}</td>
                    <td>
                      <span v-if="item.selected" class="diag-hit-badge">
                        {{ formatAbsorbedBadge(item.absorbedInto) }}
                      </span>
                      <span v-else>{{ formatDropReason(item.dropReason) }}</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <TimeGrainPagination
              :total="diagResult.trace.length"
              v-model:page="pagers.diagTrace.page"
              v-model:page-size="pagers.diagTrace.pageSize"
              :size-options="[10, 20, 50]"
            />
          </div>

          <div v-if="recentDiagnostics.length > 0" class="diag-recent-wrap">
            <div class="audit-sub-title">最近实时请求摘要（内存脱敏保留 {{ recentDiagnostics.length }} 条）</div>
            <div v-for="d in recentDiagnostics.slice(0, 5)" :key="d.requestId" class="diag-recent-row">
              <span>{{ formatTime(d.timestamp) }}</span>
              <span>话题 {{ d.conversationId }}（{{ d.conversationIdSource }}）</span>
              <span>{{ d.scene }}</span>
              <span>{{ formatVectorMode(d.vectorPrep.mode) }} · {{ d.vectorPrep.elapsedMs }}ms</span>
              <span>渲染 {{ d.renderedFactCount }} / 覆盖 {{ d.coveredFactCount }}</span>
              <span>{{ d.usedChars }}/{{ d.budget }} 字</span>
            </div>
          </div>
        </div>

        <h3 class="sec-title">
          <span class="material-symbols-outlined inline-icon" aria-hidden="true">receipt_long</span>
          最近实际注入记录（{{ detail.injectionLogs.length }}）
        </h3>
        <div v-if="detail.injectionLogs.length === 0" class="zen-empty">
          <span class="material-symbols-outlined zen-icon" aria-hidden="true">receipt</span>
          <span>暂无实际注入记录（开聊后会自动出现在这里）</span>
        </div>
        <details v-for="log in pagedInjectionLogs" :key="log.id" class="log-item fancy-item">
          <summary>
            {{ formatTime(log.created_at) }} · {{ log.conversation_id }} · {{ log.scene }} · {{ log.char_count }} 字
            （心境{{ log.affect_count }} / 事项{{ log.thread_count }} / 认知{{ log.fact_count }} / 药{{ log.pill_count }}）
          </summary>
          <pre class="preview-box preview-sm">{{ log.preview_text }}</pre>
        </details>
        <TimeGrainPagination
          :total="detail.injectionLogs.length"
          v-model:page="pagers.injectionLogs.page"
          v-model:page-size="pagers.injectionLogs.pageSize"
          :size-options="[8, 16, 30]"
        />
      </div>
    </div>

    <!-- 闲暇时光提示词 dryRun 预览弹窗 -->
    <div v-if="leisureDryRunDialog && leisureDryRunResult" class="modal-mask" @click.self="leisureDryRunDialog = false">
      <div class="modal-box modal-wide">
        <h3>闲暇时光提示词预览（dryRun，无副作用）</h3>
        <div v-if="leisureDryRunResult.eligibility" class="status-pills">
          <span class="stat-pill" :class="leisureDryRunResult.eligibility.eligible ? 'stat-online' : ''">
            资格：{{ leisureDryRunResult.eligibility.eligible ? "可触发" : leisureDryRunResult.eligibility.reason }}
          </span>
          <span class="stat-pill">保底 {{ leisureDryRunResult.eligibility.effectiveFloorHours }}h</span>
          <span class="stat-pill">距上次活动 {{ leisureDryRunResult.eligibility.hoursSinceActivity ?? "无记录" }}h</span>
          <span class="stat-pill">{{ leisureDryRunResult.eligibility.effectiveShareEnabled ? "可分享" : "安静独处" }}</span>
        </div>
        <pre class="preview-box preview-scroll">{{ leisureDryRunResult.promptPreview }}</pre>
        <div class="modal-actions">
          <UiButton variant="outline" @click="leisureDryRunDialog = false">关闭</UiButton>
        </div>
      </div>
    </div>

    <!-- 反刍干跑预览弹窗 -->
    <div v-if="reflectDryRunDialog && reflectDryRunResult" class="modal-mask" @click.self="reflectDryRunDialog = false">
      <div class="modal-box modal-wide">
        <div class="row-title-line">
          <span class="material-symbols-outlined title-icon" aria-hidden="true">auto_awesome</span>
          <h3 style="margin: 0;">反刍预览（dryRun，不会落库）</h3>
        </div>
        <div class="status-pills">
          <span class="stat-pill" :class="reflectDryRunResult.status === 'skipped' ? '' : 'stat-online'">
            状态：{{
              reflectDryRunResult.status === "skipped"
                ? (reflectDryRunResult.reason === "no_new_input" ? "暂无新增内容" : reflectDryRunResult.reason || "已跳过")
                : "已生成预览"
            }}
          </span>
          <span v-if="reflectDryRunResult.model" class="stat-pill">模型 {{ reflectDryRunResult.model }}</span>
          <span class="stat-pill">新对话 {{ reflectDryRunResult.inputMessages ?? 0 }} 条</span>
          <span class="stat-pill">新日记 {{ reflectDryRunResult.inputDiaries ?? 0 }} 篇</span>
        </div>
        <p v-if="reflectDryRunResult.summary" class="reflect-quote">{{ reflectDryRunResult.summary }}</p>
        <div v-if="reflectDryRunResult.applied">
          <div class="sub-title">预计自动沉淀</div>
          <div class="battle-badges">
            <span
              v-for="(badge, bIdx) in parseReflectApplied(reflectDryRunResult.applied).badges"
              :key="bIdx"
              class="pill-tag"
              :class="badge.tone"
            >
              <span class="material-symbols-outlined mini-icon" aria-hidden="true">{{ badge.icon }}</span>
              {{ badge.label }}
            </span>
            <span v-if="parseReflectApplied(reflectDryRunResult.applied).badges.length === 0" class="muted">
              本轮无自动改写项
            </span>
          </div>
          <ul v-if="parseReflectApplied(reflectDryRunResult.applied).details.length > 0" class="reflect-detail-list modal-detail-list">
            <li v-for="(d, dIdx) in parseReflectApplied(reflectDryRunResult.applied).details" :key="dIdx">
              <span class="pill-tag">{{ d.tag }}</span>
              <span>{{ d.text }}</span>
            </li>
          </ul>
        </div>
        <div v-if="reflectDryRunResult.proposals && reflectDryRunResult.proposals.length > 0">
          <div class="sub-title">预计提交待审建议（{{ reflectDryRunResult.proposals.length }}）</div>
          <ul class="reflect-detail-list modal-detail-list">
            <li v-for="(p, pIdx) in reflectDryRunResult.proposals" :key="pIdx">
              <span class="pill-tag pill-amber">{{ (p.kind && PROPOSAL_KIND_META[p.kind]?.label) || p.kind || "待确认" }}</span>
              <span>{{ p.summary }}</span>
            </li>
          </ul>
        </div>
        <div class="modal-actions">
          <UiButton variant="outline" @click="reflectDryRunDialog = false">关闭</UiButton>
          <UiButton
            v-if="reflectDryRunResult.status !== 'skipped'"
            variant="primary"
            :disabled="busy"
            @click="reflectDryRunDialog = false; runReflectNow()"
          >
            <span class="material-symbols-outlined btn-icon" aria-hidden="true">check_circle</span>
            确认正式落库
          </UiButton>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.soul-page {
  --soul-accent: #d97706;
  --soul-accent-bright: #f59e0b;
  --soul-accent-text: color-mix(in srgb, #f59e0b 76%, var(--primary-text));
  --soul-card-bg: var(--secondary-bg);
  --soul-subcard-bg: color-mix(in srgb, var(--tertiary-bg) 55%, var(--secondary-bg));
  --soul-border: color-mix(in srgb, var(--primary-text) 14%, var(--border-color));
  --soul-border-strong: color-mix(in srgb, var(--primary-text) 22%, var(--border-color));
  display: flex;
  flex-direction: column;
  gap: 1rem;
  padding: 1.25rem;
  color: var(--primary-text);
}
.soul-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  flex-wrap: wrap;
}
.header-left { display: flex; flex-direction: column; gap: 0.45rem; }
.title-row { display: flex; align-items: center; gap: 0.5rem; }
.title-icon { font-size: 1.55rem; color: var(--soul-accent-text); }
.soul-title { margin: 0; font-size: 1.4rem; font-weight: 700; color: var(--primary-text); }
.soul-sub { margin: 0; color: var(--secondary-text); font-size: 0.88rem; }
.header-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.btn-icon { font-size: 1.05rem; margin-right: 0.2rem; vertical-align: middle; }
.inline-icon { font-size: 1.1rem; vertical-align: middle; margin-right: 0.25rem; }
.status-pills { display: flex; gap: 0.4rem; flex-wrap: wrap; align-items: center; }
.stat-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.16rem 0.55rem;
  border-radius: 999px;
  font-size: 0.78rem;
  border: 1px solid var(--soul-border);
  background: color-mix(in srgb, var(--soul-card-bg) 82%, transparent);
  backdrop-filter: blur(8px);
  color: var(--primary-text);
}
.stat-online {
  border-color: color-mix(in srgb, #10b981 48%, var(--soul-border));
  background: color-mix(in srgb, #10b981 18%, var(--soul-card-bg));
  color: color-mix(in srgb, #10b981 74%, var(--primary-text));
}
.stat-warm {
  border-color: color-mix(in srgb, #f59e0b 48%, var(--soul-border));
  background: color-mix(in srgb, #f59e0b 18%, var(--soul-card-bg));
  color: color-mix(in srgb, #f59e0b 76%, var(--primary-text));
}
.live-dot {
  width: 0.45rem;
  height: 0.45rem;
  border-radius: 999px;
  background: currentColor;
  animation: livePulse 2.4s ease-in-out infinite;
}
.stat-online .live-dot { background: #10b981; }
.stat-offline .live-dot { background: var(--secondary-text); animation: none; }

.banner {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  padding: 0.65rem 0.9rem;
  border-radius: 0.6rem;
  font-size: 0.88rem;
}
.banner-icon { font-size: 1.1rem; flex-shrink: 0; }
.banner-ok {
  background: color-mix(in srgb, #10b981 16%, var(--soul-card-bg));
  border: 1px solid color-mix(in srgb, #10b981 40%, var(--soul-border));
  color: color-mix(in srgb, #10b981 72%, var(--primary-text));
}
.banner-err {
  background: color-mix(in srgb, #ef4444 16%, var(--soul-card-bg));
  border: 1px solid color-mix(in srgb, #ef4444 40%, var(--soul-border));
  color: color-mix(in srgb, #ef4444 74%, var(--primary-text));
}
.skip-banner {
  padding: 0.6rem 0.9rem;
  border-radius: 0.6rem;
  background: color-mix(in srgb, #f59e0b 12%, var(--soul-card-bg));
  border: 1px solid color-mix(in srgb, #f59e0b 36%, var(--soul-border));
  color: var(--primary-text);
  font-size: 0.85rem;
}
.skip-banner summary { display: flex; align-items: center; gap: 0.4rem; cursor: pointer; }
.skip-list { display: flex; flex-direction: column; gap: 0.35rem; margin-top: 0.55rem; }
.skip-item { display: flex; gap: 0.45rem; align-items: center; flex-wrap: wrap; }

.family-strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: 0.65rem; }
.member-chip {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  text-align: left;
  padding: 0.72rem 0.88rem;
  border-radius: 0.75rem;
  cursor: pointer;
  border: 1px solid var(--soul-border);
  background: var(--soul-card-bg);
  backdrop-filter: blur(12px);
  color: var(--primary-text);
  transition: border-color 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease, background 0.2s ease;
}
.member-chip:hover {
  transform: translateY(-0.12rem);
  border-color: color-mix(in srgb, var(--soul-accent-bright) 42%, var(--soul-border));
  box-shadow: var(--shadow-overlay-soft, 0 0.25rem 0.75rem rgba(0, 0, 0, 0.14));
}
.member-chip.active {
  border-color: var(--soul-accent-bright);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #f59e0b 12%, var(--soul-card-bg)) 0%,
    var(--soul-card-bg) 75%
  );
  box-shadow: 0 0 0 1px var(--soul-accent-bright), 0 0.35rem 1.1rem color-mix(in srgb, #f59e0b 20%, transparent);
}
.member-chip.paused { opacity: 0.62; }
.member-top { display: flex; align-items: center; gap: 0.4rem; }
.member-meta { font-size: 0.78rem; color: var(--secondary-text); }
.mood-dot { width: 0.55rem; height: 0.55rem; border-radius: 999px; display: inline-block; flex-shrink: 0; }
.dot-warm { background: #f59e0b; }
.dot-concern { background: #ef4444; }
.dot-calm { background: #3b82f6; }
.dot-neutral { background: #9ca3af; }
.badge {
  font-size: 0.72rem;
  padding: 0.06rem 0.4rem;
  border-radius: 999px;
  background: var(--surface-overlay-strong, rgba(128, 128, 128, 0.18));
  color: var(--primary-text);
}
.badge-pill {
  background: color-mix(in srgb, #f59e0b 24%, transparent);
  color: color-mix(in srgb, #f59e0b 78%, var(--primary-text));
}
.badge-cont {
  background: color-mix(in srgb, #6366f1 24%, transparent);
  color: color-mix(in srgb, #6366f1 76%, var(--primary-text));
}
.badge-alert {
  background: color-mix(in srgb, #ef4444 24%, transparent);
  color: color-mix(in srgb, #ef4444 78%, var(--primary-text));
}

.agent-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.9rem;
  padding: 0.95rem 1.15rem;
  border-radius: 0.85rem;
  border: 1px solid color-mix(in srgb, #f59e0b 30%, var(--soul-border));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #f59e0b 10%, var(--soul-card-bg)) 0%,
    var(--soul-card-bg) 68%
  );
  backdrop-filter: blur(14px);
  box-shadow: var(--shadow-overlay-soft, 0 0.2rem 0.9rem rgba(0, 0, 0, 0.1));
}
.agent-hero { display: flex; align-items: center; gap: 0.9rem; min-width: 0; }
.aura-orb {
  position: relative;
  width: 3rem;
  height: 3rem;
  border-radius: 999px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  animation: auraBreath 4.6s ease-in-out infinite;
}
.aura-core { width: 1.45rem; height: 1.45rem; border-radius: 999px; background: currentColor; opacity: 0.88; }
.aura-warm { color: #f59e0b; background: radial-gradient(circle, rgba(245, 158, 11, 0.42), rgba(245, 158, 11, 0.05) 70%); }
.aura-soft_concerned { color: #f43f5e; background: radial-gradient(circle, rgba(244, 63, 94, 0.36), rgba(244, 63, 94, 0.05) 70%); }
.aura-calm { color: #3b82f6; background: radial-gradient(circle, rgba(59, 130, 246, 0.36), rgba(59, 130, 246, 0.05) 70%); }
.aura-neutral { color: #9ca3af; background: radial-gradient(circle, rgba(156, 163, 175, 0.32), rgba(156, 163, 175, 0.05) 70%); }

.agent-name-row { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.agent-bar-info h2 { margin: 0; font-size: 1.2rem; }
.agent-bar-controls { display: flex; align-items: center; gap: 0.55rem; flex-wrap: wrap; }
.va-bars { display: flex; gap: 0.85rem; margin-top: 0.35rem; flex-wrap: wrap; align-items: center; }
.va-item { display: flex; align-items: center; gap: 0.35rem; }
.va-label { font-size: 0.74rem; opacity: 0.7; }
.va-track { width: 5.2rem; height: 0.38rem; border-radius: 999px; background: rgba(128, 128, 128, 0.2); overflow: hidden; }
.va-fill { height: 100%; border-radius: 999px; transition: width 0.45s ease; }
.va-num { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.74rem; font-variant-numeric: tabular-nums; opacity: 0.82; min-width: 2.3rem; }
.va-valence { background: linear-gradient(90deg, #60a5fa, #f59e0b); }
.va-arousal { background: linear-gradient(90deg, #34d399, #f43f5e); }

.tab-row { display: flex; gap: 0.4rem; flex-wrap: wrap; }
.tab-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.45rem 0.85rem;
  border-radius: 0.6rem;
  cursor: pointer;
  border: 1px solid var(--soul-border);
  background: color-mix(in srgb, var(--soul-card-bg) 76%, transparent);
  backdrop-filter: blur(10px);
  color: var(--primary-text);
  font-size: 0.88rem;
  transition: background 0.18s ease, border-color 0.18s ease, transform 0.15s ease, box-shadow 0.18s ease;
}
.tab-btn:hover {
  border-color: color-mix(in srgb, var(--soul-accent-bright) 48%, var(--soul-border));
  background: color-mix(in srgb, var(--soul-accent-bright) 16%, var(--soul-card-bg));
}
.tab-btn.active {
  background: linear-gradient(135deg, #d97706, #f59e0b);
  border-color: transparent;
  color: #ffffff;
  box-shadow: 0 0.2rem 0.75rem rgba(245, 158, 11, 0.28);
}
.tab-icon { font-size: 1.05rem; }

.panel-card {
  padding: 1.05rem 1.2rem;
  border-radius: 0.85rem;
  border: 1px solid var(--soul-border);
  background: var(--soul-card-bg);
  backdrop-filter: var(--glass-blur, blur(16px));
}
.tab-pane { display: flex; flex-direction: column; gap: 0.8rem; animation: tabFade 0.2s ease; }
.form-row, .toolbar-row { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; }
.space-between { justify-content: space-between; }
.input-field, .input-select, .input-mini, .input-mini-wide, .input-textarea {
  padding: 0.42rem 0.65rem;
  border-radius: 0.48rem;
  border: 1px solid var(--soul-border-strong);
  background: var(--input-bg);
  color: var(--primary-text);
  font-size: 0.88rem;
  font-family: inherit;
  transition: border-color 0.18s ease, box-shadow 0.18s ease;
}
.input-field::placeholder,
.input-mini::placeholder,
.input-mini-wide::placeholder,
.input-textarea::placeholder {
  color: var(--secondary-text);
  opacity: 0.82;
}
.input-field:focus,
.input-select:focus,
.input-mini:focus,
.input-mini-wide:focus,
.input-textarea:focus {
  outline: none;
  border-color: color-mix(in srgb, #f59e0b 72%, var(--highlight-text));
  box-shadow: 0 0 0 2px color-mix(in srgb, #f59e0b 20%, transparent);
}
.input-select option {
  background: var(--primary-bg);
  color: var(--primary-text);
}
.input-textarea { width: 100%; box-sizing: border-box; resize: vertical; }
.grow { flex: 1; min-width: 11rem; }
.input-mini { width: 4.8rem; }
.input-mini-wide { width: 7.5rem; }
.inline-label { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.85rem; }
.sec-head-row { display: flex; justify-content: space-between; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
.sec-title { margin: 0.4rem 0 0.1rem; font-size: 0.96rem; font-weight: 600; }

.chart-card {
  padding: 0.8rem 0.95rem;
  border-radius: 0.7rem;
  border: 1px solid var(--soul-border);
  background: var(--surface-overlay-soft);
}
.chart-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.45rem; gap: 0.5rem; flex-wrap: wrap; }
.chart-title { font-size: 0.88rem; font-weight: 600; }
.decay-svg { width: 100%; max-height: 11rem; display: block; }
.axis-line { stroke: currentColor; stroke-opacity: 0.22; stroke-width: 1; }
.echo-line { stroke: #f59e0b; stroke-opacity: 0.55; stroke-width: 1.2; stroke-dasharray: 4 4; }
.axis-text { fill: currentColor; opacity: 0.62; font-size: 0.66rem; }
.curve-path { transition: d 0.35s ease; }
.chart-legend { display: flex; flex-wrap: wrap; gap: 0.7rem; margin-top: 0.4rem; }
.legend-item { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.78rem; opacity: 0.85; }
.legend-dot { width: 0.5rem; height: 0.5rem; border-radius: 999px; }

.row-item, .work-card, .sub-card, .cont-card, .timeline-item {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 0.75rem;
  padding: 0.7rem 0.85rem;
  border-radius: 0.6rem;
  border: 1px solid var(--soul-border);
  background: var(--surface-overlay-soft);
}
.work-card, .sub-card { flex-direction: column; align-items: stretch; }
.work-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 0.75rem; }
.work-editor { display: flex; flex-direction: column; gap: 0.5rem; padding-top: 0.6rem; border-top: 1px dashed var(--soul-border-strong); }
.cont-card {
  border-color: color-mix(in srgb, #6366f1 42%, var(--soul-border));
  background: color-mix(in srgb, #6366f1 10%, var(--surface-overlay-soft));
}
.sub-title { font-size: 0.9rem; font-weight: 600; margin-bottom: 0.35rem; }
.tool-groups { display: flex; flex-direction: column; gap: 0.35rem; }
.tool-group { display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap; }
.timeline-item { justify-content: flex-start; }
.tl-icon {
  width: 2rem;
  height: 2rem;
  border-radius: 999px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--surface-overlay-strong);
}
.tl-created { background: color-mix(in srgb, #f59e0b 22%, transparent); color: color-mix(in srgb, #f59e0b 78%, var(--primary-text)); }
.tl-explored { background: color-mix(in srgb, #3b82f6 22%, transparent); color: color-mix(in srgb, #3b82f6 76%, var(--primary-text)); }
.tl-shared { background: color-mix(in srgb, #10b981 22%, transparent); color: color-mix(in srgb, #10b981 74%, var(--primary-text)); }
.tl-error { background: color-mix(in srgb, #ef4444 22%, transparent); color: color-mix(in srgb, #ef4444 78%, var(--primary-text)); }

.muted-row { opacity: 0.64; }
.row-main { flex: 1; min-width: 0; }
.row-title-line { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }
.row-desc { margin: 0.25rem 0 0; font-size: 0.85rem; opacity: 0.82; }
.row-actions { display: flex; gap: 0.4rem; flex-shrink: 0; flex-wrap: wrap; }
.intensity-track { width: 100%; max-width: 12rem; height: 0.32rem; border-radius: 999px; background: var(--surface-overlay-strong); margin-top: 0.32rem; overflow: hidden; }
.intensity-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #f59e0b, #fbbf24); transition: width 0.4s ease; }

.cap-dots { display: flex; gap: 0.3rem; }
.cap-dot { width: 0.6rem; height: 0.6rem; border-radius: 999px; border: 1px solid var(--soul-border-strong); }
.cap-dot.filled { background: var(--soul-accent-bright); border-color: var(--soul-accent-bright); }
.filter-chips { display: flex; gap: 0.3rem; flex-wrap: wrap; }
.chip-btn {
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  cursor: pointer;
  font-size: 0.78rem;
  border: 1px solid var(--soul-border-strong);
  background: var(--surface-overlay-soft);
  color: var(--primary-text);
  transition: background 0.16s ease, border-color 0.16s ease;
}
.chip-btn:hover {
  border-color: color-mix(in srgb, var(--soul-accent-bright) 48%, var(--soul-border-strong));
  background: color-mix(in srgb, var(--soul-accent-bright) 14%, transparent);
}
.chip-btn.active { background: var(--soul-accent); border-color: transparent; color: #fff; }

.pill-tag {
  display: inline-block;
  padding: 0.08rem 0.45rem;
  margin-right: 0.25rem;
  border-radius: 0.35rem;
  font-size: 0.74rem;
  background: var(--surface-overlay-strong);
  color: var(--primary-text);
  border: 1px solid transparent;
}
.pill-accent {
  background: color-mix(in srgb, #f59e0b 20%, transparent);
  border-color: color-mix(in srgb, #f59e0b 28%, transparent);
  color: color-mix(in srgb, #f59e0b 76%, var(--primary-text));
}
.pill-green {
  background: color-mix(in srgb, #10b981 20%, transparent);
  border-color: color-mix(in srgb, #10b981 28%, transparent);
  color: color-mix(in srgb, #10b981 74%, var(--primary-text));
}
.pill-amber {
  background: color-mix(in srgb, #f59e0b 22%, transparent);
  border-color: color-mix(in srgb, #f59e0b 32%, transparent);
  color: color-mix(in srgb, #f59e0b 78%, var(--primary-text));
}
.pill-indigo {
  background: color-mix(in srgb, #6366f1 22%, transparent);
  border-color: color-mix(in srgb, #6366f1 32%, transparent);
  color: color-mix(in srgb, #6366f1 74%, var(--primary-text));
}
.pill-rose {
  background: color-mix(in srgb, #f43f5e 20%, transparent);
  border-color: color-mix(in srgb, #f43f5e 28%, transparent);
  color: color-mix(in srgb, #f43f5e 76%, var(--primary-text));
}
.mini-icon { font-size: 0.88rem; vertical-align: -0.14rem; margin-right: 0.14rem; }

/* 灵魂整理：反刍引擎仪态卡、KPI 与战报时间轴 */
.reflect-hero {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 1rem;
  padding: 1.05rem 1.2rem;
  border-radius: 0.85rem;
  border: 1px solid var(--soul-border);
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #f59e0b 10%, var(--surface-overlay-soft)) 0%,
    color-mix(in srgb, #6366f1 9%, var(--surface-overlay-soft)) 100%
  );
  transition: border-color 0.25s ease, box-shadow 0.25s ease;
}
.reflect-hero-on {
  border-color: color-mix(in srgb, #f59e0b 40%, var(--soul-border));
  box-shadow: 0 0.25rem 1.1rem color-mix(in srgb, #f59e0b 12%, transparent);
}
.reflect-hero-left { display: flex; align-items: flex-start; gap: 0.95rem; flex: 1; min-width: 16rem; }
.reflect-orb {
  position: relative;
  width: 3.2rem;
  height: 3.2rem;
  border-radius: 999px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--secondary-text);
  background: radial-gradient(circle, rgba(156, 163, 175, 0.28), rgba(156, 163, 175, 0.05) 72%);
}
.reflect-orb-ring {
  position: absolute;
  inset: -0.18rem;
  border-radius: 999px;
  border: 1.5px solid currentColor;
  opacity: 0.3;
}
.reflect-orb-on {
  color: var(--soul-accent-text);
  background: radial-gradient(circle, rgba(245, 158, 11, 0.34), rgba(99, 102, 241, 0.08) 72%);
  animation: reflectPulse 4.2s ease-in-out infinite;
}
.reflect-orb-on .reflect-orb-ring { opacity: 0.48; }
.reflect-orb-icon { font-size: 1.5rem; position: relative; z-index: 1; }
.reflect-orb-busy .reflect-orb-icon { animation: slowSpin 2.4s linear infinite; }
.reflect-hero-meta { display: flex; flex-direction: column; gap: 0.4rem; flex: 1; min-width: 0; }
.reflect-hero-title { margin: 0; font-size: 1.06rem; font-weight: 700; }
.reflect-param-pills { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; }
.reflect-quote {
  margin: 0.2rem 0 0;
  padding: 0.45rem 0.72rem;
  border-left: 3px solid color-mix(in srgb, #f59e0b 70%, transparent);
  border-radius: 0 0.42rem 0.42rem 0;
  background: color-mix(in srgb, #f59e0b 8%, transparent);
  font-size: 0.84rem;
  line-height: 1.5;
  opacity: 0.92;
}
.reflect-hero-actions { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; }

.reflect-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(10.5rem, 1fr));
  gap: 0.65rem;
}
.reflect-kpi {
  display: flex;
  align-items: center;
  gap: 0.68rem;
  padding: 0.72rem 0.88rem;
  border-radius: 0.7rem;
  border: 1px solid var(--soul-border);
  background: var(--surface-overlay-soft);
  transition: transform 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
}
.reflect-kpi:hover {
  transform: translateY(-0.1rem);
  border-color: color-mix(in srgb, var(--soul-accent-bright) 42%, var(--soul-border));
  box-shadow: var(--shadow-overlay-soft, 0 0.2rem 0.65rem rgba(0, 0, 0, 0.08));
}
.kpi-alert {
  border-color: color-mix(in srgb, #f43f5e 46%, var(--soul-border));
  background: color-mix(in srgb, #f43f5e 10%, var(--surface-overlay-soft));
}
.kpi-icon { font-size: 1.45rem; flex-shrink: 0; }
.kpi-amber { color: var(--soul-accent-text); }
.kpi-indigo { color: color-mix(in srgb, #6366f1 74%, var(--primary-text)); }
.kpi-green { color: color-mix(in srgb, #10b981 74%, var(--primary-text)); }
.kpi-rose { color: color-mix(in srgb, #f43f5e 76%, var(--primary-text)); }
.kpi-muted { opacity: 0.55; }
.kpi-body { display: flex; flex-direction: column; gap: 0.1rem; min-width: 0; }
.kpi-val { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 1.12rem; font-weight: 700; }
.kpi-dot { background: #f43f5e; }
.kpi-label { font-size: 0.76rem; color: var(--secondary-text); }

.zen-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  padding: 1.35rem 1rem;
  border-radius: 0.7rem;
  border: 1px dashed var(--soul-border-strong);
  background: var(--surface-overlay-soft);
  font-size: 0.86rem;
  opacity: 0.82;
}
.zen-icon { font-size: 1.65rem; opacity: 0.78; color: var(--soul-accent-text); }

.prop-card { align-items: center; }
.prop-pending {
  border-left: 3px solid #f59e0b;
  background: color-mix(in srgb, #f59e0b 9%, var(--surface-overlay-soft));
}
.prop-summary { font-size: 0.88rem; opacity: 0.92; }

.reflect-log-card { transition: border-color 0.2s ease, transform 0.18s ease; }
.reflect-log-card:hover { border-color: color-mix(in srgb, var(--soul-accent-bright) 38%, var(--soul-border)); }
.rtl-diary { background: color-mix(in srgb, #6366f1 22%, transparent); color: color-mix(in srgb, #6366f1 74%, var(--primary-text)); }
.rtl-idle { background: color-mix(in srgb, #f59e0b 22%, transparent); color: color-mix(in srgb, #f59e0b 78%, var(--primary-text)); }
.rtl-manual { background: color-mix(in srgb, #10b981 22%, transparent); color: color-mix(in srgb, #10b981 74%, var(--primary-text)); }
.rtl-error { background: color-mix(in srgb, #ef4444 22%, transparent); color: color-mix(in srgb, #ef4444 78%, var(--primary-text)); }

.battle-badges { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; margin-top: 0.4rem; }
.reflect-details {
  margin-top: 0.5rem;
  padding-top: 0.4rem;
  border-top: 1px dashed var(--soul-border-strong);
}
.reflect-details summary { cursor: pointer; font-size: 0.82rem; opacity: 0.8; }
.reflect-detail-list {
  list-style: none;
  margin: 0.45rem 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.32rem;
  font-size: 0.83rem;
}
.reflect-detail-list li { display: flex; align-items: flex-start; gap: 0.35rem; line-height: 1.45; }
.modal-detail-list { max-height: 12rem; overflow: auto; }

/* 全站统一暖玉琉璃视觉体系 */
.section-hero {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.95rem;
  padding: 0.98rem 1.18rem;
  border-radius: 0.85rem;
  border: 1px solid var(--soul-border);
  transition: border-color 0.25s ease, box-shadow 0.25s ease;
}
.hero-indigo {
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #6366f1 11%, var(--surface-overlay-soft)) 0%,
    color-mix(in srgb, #3b82f6 8%, var(--surface-overlay-soft)) 100%
  );
  border-color: color-mix(in srgb, #6366f1 34%, var(--soul-border));
}
.hero-rose {
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #f43f5e 11%, var(--surface-overlay-soft)) 0%,
    color-mix(in srgb, #f59e0b 8%, var(--surface-overlay-soft)) 100%
  );
  border-color: color-mix(in srgb, #f43f5e 34%, var(--soul-border));
}
.hero-emerald {
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #10b981 11%, var(--surface-overlay-soft)) 0%,
    color-mix(in srgb, #f59e0b 8%, var(--surface-overlay-soft)) 100%
  );
}
.hero-emerald-on {
  border-color: color-mix(in srgb, #10b981 42%, var(--soul-border));
  box-shadow: 0 0.25rem 1.1rem color-mix(in srgb, #10b981 12%, transparent);
}

.hero-orb {
  position: relative;
  width: 3rem;
  height: 3rem;
  border-radius: 999px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.orb-indigo {
  color: color-mix(in srgb, #6366f1 74%, var(--primary-text));
  background: radial-gradient(circle, rgba(99, 102, 241, 0.3), rgba(99, 102, 241, 0.05) 72%);
  animation: auraBreath 4.6s ease-in-out infinite;
}
.orb-rose {
  color: color-mix(in srgb, #f43f5e 76%, var(--primary-text));
  background: radial-gradient(circle, rgba(244, 63, 94, 0.3), rgba(244, 63, 94, 0.05) 72%);
  animation: auraBreath 4.6s ease-in-out infinite;
}
.orb-emerald {
  color: color-mix(in srgb, #10b981 74%, var(--primary-text));
  background: radial-gradient(circle, rgba(16, 185, 129, 0.3), rgba(16, 185, 129, 0.05) 72%);
  animation: auraBreath 4.6s ease-in-out infinite;
}
.orb-neutral {
  color: var(--secondary-text);
  background: radial-gradient(circle, rgba(156, 163, 175, 0.26), rgba(156, 163, 175, 0.05) 72%);
}

.composer-card {
  display: flex;
  flex-direction: column;
  gap: 0.48rem;
  padding: 0.72rem 0.88rem;
  border-radius: 0.7rem;
  border: 1px solid var(--soul-border);
  background: var(--surface-overlay-soft);
}
.composer-title {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  font-size: 0.82rem;
  font-weight: 600;
  opacity: 0.86;
}

.fancy-item {
  transition: transform 0.18s ease, border-color 0.2s ease, box-shadow 0.2s ease;
}
.fancy-item:hover {
  transform: translateY(-0.08rem);
  border-color: color-mix(in srgb, var(--soul-accent-bright) 38%, var(--soul-border));
  box-shadow: var(--shadow-overlay-soft, 0 0.18rem 0.6rem rgba(0, 0, 0, 0.08));
}
.accent-amber { border-left: 3px solid color-mix(in srgb, #f59e0b 75%, transparent); }
.accent-indigo { border-left: 3px solid color-mix(in srgb, #6366f1 70%, transparent); }
.accent-emerald { border-left: 3px solid color-mix(in srgb, #10b981 72%, transparent); }
.accent-rose { border-left: 3px solid color-mix(in srgb, #f43f5e 70%, transparent); }

.rtl-rose { background: color-mix(in srgb, #f43f5e 20%, transparent); color: color-mix(in srgb, #f43f5e 76%, var(--primary-text)); }

.avatar-chip {
  width: 2.1rem;
  height: 2.1rem;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 0.88rem;
  font-weight: 700;
  color: var(--soul-accent-text);
  background: radial-gradient(circle, rgba(245, 158, 11, 0.3), rgba(245, 158, 11, 0.1));
}

.milestone-card {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.85rem;
  padding: 0.68rem 0.85rem;
  border-radius: 0.65rem;
  border: 1px solid var(--soul-border);
  background: var(--surface-overlay-soft);
}
.cal-badge {
  width: 2.9rem;
  border-radius: 0.5rem;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, #f43f5e 38%, var(--soul-border));
  background: var(--soul-subcard-bg);
  color: var(--primary-text);
  display: flex;
  flex-direction: column;
  align-items: center;
  flex-shrink: 0;
  text-align: center;
}
.cal-month {
  width: 100%;
  padding: 0.1rem 0;
  font-size: 0.68rem;
  font-weight: 600;
  color: #fff;
  background: linear-gradient(90deg, #f43f5e, #f59e0b);
}
.cal-day {
  padding: 0.16rem 0;
  font-size: 1.05rem;
  font-weight: 700;
  line-height: 1.1;
}

.cfg-hint { font-size: 0.72rem; color: var(--secondary-text); }

/* 全息心域星盘 V2 */
.astrolabe-card {
  display: flex;
  flex-direction: column;
  gap: 0.62rem;
  padding: 0.85rem 0.98rem;
  border-radius: 0.85rem;
  border: 1px solid color-mix(in srgb, #38bdf8 30%, var(--soul-border));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #0f172a 10%, var(--surface-overlay-soft)) 0%,
    color-mix(in srgb, #f59e0b 6%, var(--surface-overlay-soft)) 100%
  );
}
.astrolabe-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.55rem;
}
.astrolabe-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.42rem;
}
.astrolabe-ticks { display: inline-flex; gap: 0.25rem; }
.astrolabe-play { display: inline-flex; align-items: center; gap: 0.12rem; }
.astrolabe-slider {
  width: 8.5rem;
  accent-color: var(--soul-accent-bright);
  cursor: pointer;
}
.astrolabe-time {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.78rem;
  font-variant-numeric: tabular-nums;
  min-width: 3.1rem;
  text-align: right;
  opacity: 0.88;
}
.astrolabe-cockpit {
  width: 100%;
  border-radius: 0.78rem;
  overflow: hidden;
  border: 1px solid rgba(56, 189, 248, 0.28);
  background: #060a15;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
@media (min-width: 64rem) {
  .astrolabe-cockpit {
    grid-template-columns: minmax(0, 1.52fr) minmax(20rem, 25.5rem);
    align-items: stretch;
    height: 33.5rem;
  }
}
.astrolabe-stage-pane {
  position: relative;
  min-width: 0;
  height: 24rem;
  min-height: 24rem;
  background: #050811;
}
@media (min-width: 64rem) {
  .astrolabe-stage-pane {
    height: 33.5rem;
    min-height: 33.5rem;
  }
}
.astrolabe-canvas {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
}
.astrolabe-hud-pane {
  display: flex;
  flex-direction: column;
  gap: 0.72rem;
  padding: 0.92rem 1rem;
  background: linear-gradient(180deg, rgba(11, 19, 38, 0.95) 0%, rgba(6, 10, 21, 0.98) 100%);
  color: #e2e8f0;
  border-top: 1px solid rgba(56, 189, 248, 0.16);
}
@media (min-width: 64rem) {
  .astrolabe-hud-pane {
    height: 33.5rem;
    box-sizing: border-box;
    overflow: hidden;
    border-top: none;
    border-left: 1px solid rgba(56, 189, 248, 0.16);
  }
}
.hud-metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.45rem;
}
.hud-metric {
  display: flex;
  flex-direction: column;
  gap: 0.12rem;
  padding: 0.48rem 0.58rem;
  border-radius: 0.52rem;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.16);
}
.hud-metric-label {
  font-size: 0.72rem;
  color: rgba(186, 230, 253, 0.72);
}
.hud-metric-val {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.94rem;
  font-variant-numeric: tabular-nums;
  color: #f8fafc;
}
.hud-mini-track {
  width: 100%;
  height: 0.24rem;
  margin-top: 0.14rem;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.2);
  overflow: hidden;
}
.hud-mini-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.35s ease;
}
.hud-quad-chip {
  font-size: 0.68rem;
  color: #fde68a;
  opacity: 0.88;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hud-centroid-hint {
  display: flex;
  align-items: center;
  gap: 0.42rem;
  padding: 0.34rem 0.56rem;
  border-radius: 0.46rem;
  background: rgba(56, 189, 248, 0.08);
  border: 1px solid rgba(56, 189, 248, 0.18);
  font-size: 0.72rem;
  color: rgba(224, 242, 254, 0.88);
}
.centroid-gem {
  width: 0.5rem;
  height: 0.5rem;
  flex-shrink: 0;
  transform: rotate(45deg);
  background: #fef08a;
  box-shadow: 0 0 0.45rem #38bdf8;
}
.hud-focus-card {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  gap: 0.45rem;
  padding: 0.72rem 0.82rem;
  border-radius: 0.62rem;
  background: rgba(15, 23, 42, 0.78);
  border: 1px solid color-mix(in srgb, var(--focus-color, #f59e0b) 52%, transparent);
  box-shadow: inset 0 0 1.2rem color-mix(in srgb, var(--focus-color, #f59e0b) 10%, transparent);
}
.hud-focus-head {
  display: flex;
  align-items: center;
  gap: 0.48rem;
}
.hud-focus-dot {
  width: 0.6rem;
  height: 0.6rem;
  border-radius: 999px;
  flex-shrink: 0;
}
.hud-focus-title {
  flex: 1;
  min-width: 0;
  font-size: 0.9rem;
  line-height: 1.35;
  color: #f8fafc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.hud-focus-pct {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 1.05rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.hud-focus-reason {
  margin: 0;
  height: 3.6rem;
  min-height: 3.6rem;
  max-height: 3.6rem;
  overflow-y: auto;
  scrollbar-width: thin;
  font-size: 0.8rem;
  line-height: 1.5;
  color: rgba(226, 232, 240, 0.82);
}
.hud-focus-pills {
  display: flex;
  flex-wrap: wrap;
  align-content: flex-start;
  gap: 0.32rem;
  min-height: 3.1rem;
  max-height: 3.1rem;
  overflow: hidden;
}
.hud-pill {
  padding: 0.1rem 0.46rem;
  border-radius: 999px;
  font-size: 0.72rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  background: rgba(148, 163, 184, 0.16);
  color: rgba(226, 232, 240, 0.9);
}
.hud-star-list {
  display: flex;
  flex-direction: column;
  gap: 0.34rem;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: thin;
}
.hud-star-row {
  display: grid;
  grid-template-columns: 0.55rem minmax(0, 1fr) 3.8rem 2.5rem;
  align-items: center;
  gap: 0.48rem;
  width: 100%;
  padding: 0.4rem 0.56rem;
  border-radius: 0.48rem;
  border: 1px solid rgba(148, 163, 184, 0.12);
  background: rgba(15, 23, 42, 0.52);
  color: rgba(226, 232, 240, 0.88);
  font-size: 0.78rem;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.18s ease, background 0.18s ease;
}
.hud-star-row:hover {
  border-color: color-mix(in srgb, var(--star-color, #38bdf8) 55%, transparent);
  background: rgba(30, 41, 59, 0.72);
}
.hud-star-row.locked {
  border-color: var(--star-color, #f59e0b);
  background: color-mix(in srgb, var(--star-color, #f59e0b) 16%, rgba(15, 23, 42, 0.78));
}
.hud-star-dot {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 999px;
}
.hud-star-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hud-star-track {
  height: 0.28rem;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.2);
  overflow: hidden;
}
.hud-star-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.2s ease;
}
.hud-star-pct {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.74rem;
  font-variant-numeric: tabular-nums;
  text-align: right;
  color: #cbd5e1;
}

/* 认知构成比例细光带 */
.fact-ribbon-wrap {
  display: flex;
  flex-direction: column;
  gap: 0.36rem;
  margin-top: 0.26rem;
  max-width: 34rem;
}
.fact-ribbon-track {
  display: flex;
  width: 100%;
  height: 0.42rem;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(128, 128, 128, 0.16);
  gap: 1px;
}
.fact-seg {
  height: 100%;
  transition: width 0.45s ease;
}
.fact-seg-pref { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
.fact-seg-fact { background: linear-gradient(90deg, #6366f1, #818cf8); }
.fact-seg-rel { background: linear-gradient(90deg, #f43f5e, #fb7185); }
.fact-ribbon-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem;
  font-size: 0.74rem;
  opacity: 0.84;
}
.ribbon-dot-item { display: inline-flex; align-items: center; gap: 0.28rem; }
.ribbon-dot { width: 0.48rem; height: 0.48rem; border-radius: 999px; display: inline-block; }
.dot-pref { background: #f59e0b; }
.dot-fact { background: #6366f1; }
.dot-rel { background: #f43f5e; }
.ribbon-lock { opacity: 0.78; margin-left: auto; }

/* 习惯晋升星阶 */
.star-ladder {
  display: inline-flex;
  align-items: center;
  gap: 0.24rem;
  padding: 0.08rem 0.48rem;
  border-radius: 999px;
  background: var(--surface-overlay-strong);
  border: 1px solid var(--soul-border);
  font-size: 0.7rem;
}
.star-ladder.retired { opacity: 0.56; }
.ladder-node {
  color: inherit;
  opacity: 0.45;
  transition: opacity 0.25s ease, color 0.25s ease;
}
.ladder-node.lit {
  opacity: 0.98;
  color: var(--soul-accent-text);
  font-weight: 600;
}
.ladder-line {
  width: 0.85rem;
  height: 0.14rem;
  border-radius: 999px;
  background: var(--surface-overlay-strong);
  transition: background 0.25s ease;
}
.ladder-line.lit {
  background: linear-gradient(90deg, #f59e0b, #10b981);
}
.ladder-star {
  opacity: 0.62;
  font-weight: 500;
}
.ladder-star.active {
  opacity: 1;
  color: color-mix(in srgb, #10b981 74%, var(--primary-text));
  font-weight: 700;
}

/* 多段光谱预算条 */
.spectrum-wrap { display: flex; flex-direction: column; gap: 0.42rem; }
.budget-meta { display: flex; justify-content: space-between; font-size: 0.84rem; gap: 0.5rem; flex-wrap: wrap; }
.over-warn { color: color-mix(in srgb, #ef4444 78%, var(--primary-text)); }
.spectrum-track {
  display: flex;
  width: 100%;
  height: 0.62rem;
  border-radius: 999px;
  background: rgba(128, 128, 128, 0.15);
  overflow: hidden;
  gap: 1.5px;
  padding: 1px;
  box-sizing: border-box;
}
.spectrum-seg {
  height: 100%;
  border-radius: 999px;
  min-width: 0.22rem;
  transition: width 0.45s ease;
}
.spectrum-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 0.36rem 0.62rem;
  align-items: center;
  font-size: 0.74rem;
}
.spectrum-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.24rem;
  opacity: 0.88;
}
.spectrum-chip b {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
.chip-remain { opacity: 0.62; }
.chip-exempt {
  padding: 0.04rem 0.4rem;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.14);
  opacity: 0.78;
}
.spectrum-dot { width: 0.48rem; height: 0.48rem; border-radius: 999px; display: inline-block; flex-shrink: 0; }
.dot-remain { border: 1px dashed rgba(128, 128, 128, 0.55); background: transparent; box-sizing: border-box; }

.candidate-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: 0.55rem; }
.candidate-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
  padding: 0.55rem 0.7rem;
  border-radius: 0.55rem;
  border: 1px solid var(--soul-border);
  background: var(--surface-overlay-soft);
}
.cand-tags { margin-top: 0.25rem; }
.cand-actions { display: flex; flex-direction: column; align-items: flex-end; gap: 0.24rem; flex-shrink: 0; }
.cand-link-btn {
  padding: 0.08rem 0.35rem;
  border: none;
  background: transparent;
  color: var(--secondary-text);
  font-size: 0.72rem;
  opacity: 0.85;
  cursor: pointer;
}
.cand-link-btn:hover { color: var(--primary-text); opacity: 1; text-decoration: underline; }
.global-console-card {
  display: flex;
  flex-direction: column;
  gap: 0.78rem;
  padding: 1rem 1.15rem;
  border-radius: 0.88rem;
  border: 1px solid color-mix(in srgb, #6366f1 36%, var(--soul-border));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #6366f1 10%, var(--soul-card-bg)) 0%,
    var(--soul-card-bg) 72%
  );
  backdrop-filter: var(--glass-blur, blur(16px));
  box-shadow: var(--shadow-overlay-soft, 0 0.35rem 1.1rem rgba(0, 0, 0, 0.12));
  animation: tabFade 0.2s ease;
}
.global-console-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.8rem;
  flex-wrap: wrap;
}
.global-console-title-wrap { display: flex; align-items: flex-start; gap: 0.55rem; }
.global-console-title { margin: 0; font-size: 1.02rem; font-weight: 700; }
.onboarding-welcome-card {
  display: flex;
  align-items: center;
  gap: 0.95rem;
  padding: 1.2rem 1.35rem;
  border-radius: 0.88rem;
  border: 1px dashed color-mix(in srgb, #6366f1 42%, var(--soul-border));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #6366f1 10%, var(--soul-card-bg)) 0%,
    color-mix(in srgb, #f59e0b 8%, var(--soul-card-bg)) 100%
  );
  backdrop-filter: blur(12px);
}
.folded-cand-drawer {
  margin-top: 0.65rem;
  padding-top: 0.5rem;
  border-top: 1px dashed var(--soul-border-strong);
}
.folded-cand-drawer summary {
  cursor: pointer;
  font-size: 0.8rem;
  color: var(--secondary-text);
  user-select: none;
}
.folded-cand-drawer summary:hover { color: var(--primary-text); }
.folded-cand-grid { margin-top: 0.55rem; }
.roam-hint {
  margin: 0.1rem 0 0;
  font-size: 0.76rem;
  line-height: 1.45;
  color: var(--secondary-text);
}
.roam-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.42rem 0.78rem;
  border-radius: 999px;
  cursor: pointer;
  font-size: 0.84rem;
  font-weight: 500;
  border: 1px solid color-mix(in srgb, #6366f1 40%, var(--soul-border-strong));
  background: color-mix(in srgb, #6366f1 12%, var(--surface-overlay-soft));
  color: var(--primary-text);
  transition: background 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease, color 0.2s ease;
}
.roam-toggle-btn:hover {
  border-color: color-mix(in srgb, #6366f1 68%, transparent);
  background: color-mix(in srgb, #6366f1 22%, var(--surface-overlay-soft));
}
.roam-toggle-btn.active {
  color: #fff;
  border-color: transparent;
  background: linear-gradient(135deg, #6366f1, #0ea5e9);
  box-shadow: 0 0 0.85rem color-mix(in srgb, #6366f1 42%, transparent);
}
.cfg-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: 0.65rem; margin-top: 0.4rem; }
.cfg-field { display: flex; flex-direction: column; gap: 0.28rem; font-size: 0.82rem; }
.pair-inputs { display: grid; grid-template-columns: 1fr 1fr; gap: 0.4rem; }

.muted { color: var(--secondary-text); font-size: 0.84rem; }
.empty { padding: 0.65rem; color: var(--secondary-text); font-size: 0.88rem; }
.preview-box {
  margin: 0;
  padding: 0.85rem;
  border-radius: 0.55rem;
  white-space: pre-wrap;
  background: color-mix(in srgb, var(--primary-bg) 48%, var(--tertiary-bg));
  border: 1px solid var(--soul-border);
  color: var(--primary-text);
  font-family: inherit;
  font-size: 0.86rem;
  line-height: 1.55;
}
.preview-scroll { max-height: 22rem; overflow: auto; }
.preview-sm { margin-top: 0.45rem; }
.log-item {
  padding: 0.5rem 0.7rem;
  border-radius: 0.5rem;
  border: 1px solid var(--soul-border);
  background: var(--surface-overlay-soft);
}
.log-item summary { cursor: pointer; font-size: 0.86rem; }
.modal-mask {
  position: fixed;
  inset: 0;
  z-index: var(--z-index-modal, 10000);
  background: var(--overlay-backdrop, rgba(0, 0, 0, 0.6));
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.modal-box {
  width: min(36rem, 100%);
  padding: 1.25rem;
  border-radius: 0.85rem;
  background: color-mix(in srgb, var(--secondary-bg) 95%, var(--primary-bg));
  border: 1px solid var(--soul-border-strong);
  box-shadow: var(--overlay-panel-shadow, 0 10px 40px rgba(0, 0, 0, 0.4));
  backdrop-filter: blur(18px);
  color: var(--primary-text);
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
.modal-wide { width: min(46rem, 100%); }
.err-line { color: color-mix(in srgb, #ef4444 78%, var(--primary-text)); font-size: 0.84rem; margin: 0.25rem 0 0; }
.audit-preview-card {
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
  padding: 0.85rem 0.95rem;
  border-radius: 0.78rem;
  border: 1px dashed var(--soul-border-strong);
  background: var(--surface-overlay-soft);
}
.audit-section {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}
.audit-sub-title {
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--secondary-text);
}
.audit-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.55rem 0.72rem;
  border-radius: 0.55rem;
  border: 1px solid var(--soul-border);
  background: var(--soul-subcard-bg);
}
.modal-actions { display: flex; justify-content: flex-end; gap: 0.5rem; }
.diag-query-input {
  width: 100%;
  box-sizing: border-box;
  margin: 0.55rem 0 0.7rem;
  padding: 0.5rem 0.72rem;
  border-radius: 0.58rem;
  border: 1px solid var(--soul-border-strong);
  background: var(--soul-subcard-bg);
  color: var(--primary-text);
  font-size: 0.85rem;
}
.diag-summary-wrap { display: flex; flex-direction: column; gap: 0.65rem; }
.diag-table-wrap { overflow-x: auto; }
.diag-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.78rem;
}
.diag-table th, .diag-table td {
  text-align: left;
  padding: 0.36rem 0.5rem;
  border-bottom: 1px solid var(--soul-border);
  white-space: nowrap;
}
.diag-row-hit { background: color-mix(in srgb, var(--accent-color, #4f46e5) 8%, transparent); }
.diag-hit-badge { color: #16a34a; font-weight: 600; }
.diag-id { font-family: ui-monospace, monospace; opacity: 0.75; font-size: 0.72rem; }
.diag-key { font-weight: 500; margin-right: 0.3rem; }
.diag-recent-wrap { margin-top: 0.7rem; display: flex; flex-direction: column; gap: 0.3rem; }
.diag-recent-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem;
  font-size: 0.75rem;
  opacity: 0.85;
  padding: 0.25rem 0.45rem;
  border-radius: 0.42rem;
  background: var(--surface-overlay-soft);
}

@keyframes auraBreath {
  0%, 100% { transform: scale(1); opacity: 0.92; }
  50% { transform: scale(1.08); opacity: 1; }
}
@keyframes livePulse {
  0%, 100% { opacity: 0.7; transform: scale(1); }
  50% { opacity: 1; transform: scale(1.22); }
}
@keyframes reflectPulse {
  0%, 100% { transform: scale(1); box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.28); }
  50% { transform: scale(1.05); box-shadow: 0 0 1.1rem 0.2rem rgba(245, 158, 11, 0.16); }
}
@keyframes slowSpin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@keyframes tabFade {
  from { opacity: 0; transform: translateY(0.25rem); }
  to { opacity: 1; transform: translateY(0); }
}
@media (prefers-reduced-motion: reduce) {
  .aura-orb, .live-dot, .tab-pane, .reflect-orb-on, .reflect-orb-busy .reflect-orb-icon, .orb-indigo, .orb-rose, .orb-emerald { animation: none; }
  .member-chip, .tab-btn, .va-fill, .hud-mini-fill, .fact-seg, .ladder-node, .ladder-line, .spectrum-seg, .intensity-fill, .reflect-hero, .reflect-kpi, .reflect-log-card, .section-hero, .fancy-item, .roam-toggle-btn, .global-console-card { transition: none; animation: none; }
}
</style>
