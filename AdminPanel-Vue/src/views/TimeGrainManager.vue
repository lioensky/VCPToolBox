<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, reactive, ref, shallowRef } from "vue";
import { useRoute } from "vue-router";
import UiButton from "@/components/ui/UiButton.vue";
import TimeGrainFootprintsPanel from "@/features/timeGrain/TimeGrainFootprintsPanel.vue";
import TimeGrainLifeGallery from "@/features/timeGrain/TimeGrainLifeGallery.vue";
import TimeGrainMemoryBond from "@/features/timeGrain/TimeGrainMemoryBond.vue";
import TimeGrainEngineDrawer from "@/features/timeGrain/TimeGrainEngineDrawer.vue";
import "@/features/timeGrain/timeGrainShared.css";
import {
  timeGrainApi,
  type AgentDetailResponse,
  type CandidateAgentItem,
  type OverviewResponse,
  type TodayProactiveQuotaItem,
} from "@/api/timeGrain";
import {
  buildClientAstrolabeStars,
  formatPulseTime,
  formatTime,
  getMemberChipMoodText,
  isFactCurrentlyActive,
  milestoneCountdown,
  projectClientMoodSpectrum,
  SKIP_REASON_LABELS,
  type PersonalDrawerId,
} from "@/features/timeGrain/timeGrainShared";

// Async-split 3D Oriental Armillary Cockpit
const TimeGrainArmillaryCockpit = defineAsyncComponent(
  () => import("@/features/timeGrain/TimeGrainArmillaryCockpit.vue"),
);

const lifetime = new AbortController();
const route = useRoute();

const overview = shallowRef<OverviewResponse | null>(null);
const selectedAgent = ref("");
const detail = shallowRef<AgentDetailResponse | null>(null);
const loading = ref(false);
const busy = ref(false);
const notice = ref("");
const errorText = ref("");

// Layer 2: Global expand panels (collapsed by default)
const footprintsOpen = ref(false);
const footprintsEverOpened = ref(false);
const footprintsFocusSearchToken = ref(0);
const footprintsRefreshToken = ref(0);
const globalDrawerOpen = ref(false);

// Layer 3: Personal inline drawer (default null -> pure one-screen armillary!)
const personalDrawer = ref<PersonalDrawerId>(null);

const candidates = shallowRef<CandidateAgentItem[]>([]);
const globalConfig = reactive<Record<string, string>>({});
const configLoaded = ref(false);

interface PulseRibbonEntry {
  id: string;
  agentId: string;
  timeText: string;
  headline: string;
}
const pulseEntries = shallowRef<PulseRibbonEntry[]>([]);
const fallbackProactiveContacts = shallowRef<TodayProactiveQuotaItem[]>([]);
const fallbackLeisureAgents = shallowRef<string[]>([]);

const effectiveTodayProactiveContacts = computed<TodayProactiveQuotaItem[]>(() => {
  const fromApi = overview.value?.todaySummary?.proactiveQuota.quotaItems;
  return Array.isArray(fromApi) ? fromApi : fallbackProactiveContacts.value;
});

const proactiveWhoShortText = computed(() => {
  const names = Array.from(new Set(
    effectiveTodayProactiveContacts.value
      .filter((c) => c.status !== "failed")
      .map((c) => c.agentId)
      .filter(Boolean),
  ));
  if (names.length === 0) return "";
  return names.length <= 2 ? names.join("、") : `${names.slice(0, 2).join("、")}等${names.length}人`;
});

const effectiveTodayLeisureAgents = computed<string[]>(() => {
  const used = overview.value?.leisure?.usedToday ?? overview.value?.todaySummary?.leisureQuota.used ?? 0;
  if (used <= 0) return [];
  const autoFromApi = overview.value?.todaySummary?.leisureQuota.autoAgentIds;
  if (Array.isArray(autoFromApi)) return autoFromApi;
  const fromApi = overview.value?.todaySummary?.leisureQuota.agentIds;
  if (Array.isArray(fromApi) && fromApi.length > 0) return fromApi;
  return fallbackLeisureAgents.value;
});

const leisureWhoShortText = computed(() => {
  const names = effectiveTodayLeisureAgents.value;
  if (names.length === 0) return "";
  return names.length <= 2 ? names.join("、") : `${names.slice(0, 2).join("、")}等${names.length}人`;
});

const proactivePillTooltip = computed(() => {
  const base = "全家共享每日主动联系占用上限（计入预占/已发/模拟/结果未知）";
  if (effectiveTodayProactiveContacts.value.length === 0) return base;
  const lines = effectiveTodayProactiveContacts.value.map((c) => {
    const t = formatPulseTime(c.sentAt || c.createdAt);
    return `${t ? `${t} ` : ""}${c.agentId} · ${c.kindLabel} ${c.topicName ? `《${c.topicName}》` : (c.summary || "")}`;
  });
  return `${lines.join("\n")}\n\n${base}`;
});

const leisurePillTooltip = computed(() => {
  const items = overview.value?.todaySummary?.leisureQuota.quotaItems ?? [];
  const base = "全家共享每日自动闲暇上限";
  if (items.length === 0) {
    return effectiveTodayLeisureAgents.value.length > 0
      ? `今日闲暇成员：${effectiveTodayLeisureAgents.value.join("、")}\n\n${base}`
      : base;
  }
  const lines = items.slice(0, 8).map((it) => {
    const t = formatPulseTime(it.createdAt);
    return `${t ? `${t} ` : ""}${it.agentId} · ${it.summary || it.triggerKind}`;
  });
  return `${lines.join("\n")}\n\n${base}`;
});

const todayFootprintBadgeCount = computed(() => {
  const ts = overview.value?.todaySummary;
  if (!ts) return 0;
  return (ts.proactiveQuota.confirmedCreatedCount || 0) + (ts.leisureQuota.autoRunCount || 0) + (ts.leisureQuota.autonomousRecordCount || 0);
});

const pendingProposalsCount = computed(
  () => (detail.value?.metabolismProposals ?? []).filter((p) => p.status === "pending").length,
);

const recentSkips = computed(() => overview.value?.recentSkips ?? []);

type DrawerKey = Exclude<PersonalDrawerId, null>;
type PersonalCard = { icon: string; meta: string; accent?: 'amber' | 'rose' | 'cool' };
const drawerTitles: Record<DrawerKey, string> = {
  moodlog: '心境记录', leisure: '闲暇时光', interests: '个人兴趣', works: '作品馆',
  cognition: '眼中的你', habits: '习惯养成', threads: '惦记与约定', milestones: '纪念日',
  pills: '单轮药盒', rhythm: '心跳节律', engine: '灵魂整理', preview: '注入透视',
};
const personalGroups: { title: string; tone: string; ids: DrawerKey[] }[] = [
  { title: '日常与创作', tone: 'jade', ids: ['moodlog', 'leisure', 'interests', 'works'] },
  { title: '相知与牵挂', tone: 'peach', ids: ['cognition', 'habits', 'threads', 'milestones'] },
  { title: '叮嘱与运转', tone: 'iris', ids: ['pills', 'rhythm', 'engine', 'preview'] },
];
const personalNavGroups = computed(() => {
  const d = detail.value;
  if (!d) return [];
  const activeInterests = (d.interests ?? []).filter((i) => i.status === "active").length;
  const leisureActive = Boolean(d.leisure?.agent?.effectiveEnabled);
  const lastLeisure = d.meta.lastLeisureActivityAt ? formatPulseTime(d.meta.lastLeisureActivityAt) : "";
  const leisureState = !leisureActive ? "未启用" : lastLeisure ? `最近 ${lastLeisure}` : "静候中";

  const activeWorks = (d.works ?? []).filter((w) => w.status === "active");
  const wipWorks = activeWorks.filter((w) => w.stage === "idea" || w.stage === "draft").length;

  const activeFacts = (d.facts ?? []).filter((f) => isFactCurrentlyActive(f)).length;
  const activeExps = (d.experiences ?? []).filter((e) => e.status === "active" || e.status === "trial").length;

  const openThreads = (d.threads ?? []).filter((t) => t.status === "open" || t.status === "deferred").length;
  let msTag = `纪念 ${d.milestones?.length ?? 0}`;
  let msAccent: "rose" | undefined;
  const countdowns = (d.milestones ?? [])
    .map((m) => milestoneCountdown(m))
    .filter((cd): cd is NonNullable<ReturnType<typeof milestoneCountdown>> => Boolean(cd));
  countdowns.sort((a, b) => {
    const rank = (dVal: number) => (dVal === 0 ? 0 : dVal > 0 ? 1 : 2);
    return rank(a.daysUntil) - rank(b.daysUntil) || a.daysUntil - b.daysUntil;
  });
  if (countdowns.length > 0) {
    msTag = countdowns[0].text;
    if (countdowns[0].daysUntil === 0) msAccent = "rose";
  }

  const pills = d.pills?.length ?? 0;
  const pendingProp = pendingProposalsCount.value;
  const reflectCount = d.reflectionLogs?.length ?? 0;
  const budget = overview.value?.contextBudget || 1100;

  const cards: Record<DrawerKey, PersonalCard> = {
    moodlog: { icon: 'auto_awesome', meta: `在燃 ${d.affects.active.length} · 余韵 ${d.affects.echo.length}` },
    leisure: { icon: 'coffee', meta: leisureState, accent: leisureActive ? 'cool' : undefined },
    interests: { icon: 'interests', meta: `${activeInterests} 项在探 · 共 ${d.interests?.length ?? 0} 项` },
    works: { icon: 'palette', meta: `${activeWorks.length} 件作品${wipWorks ? ` · 草稿 ${wipWorks}` : ''}` },
    cognition: { icon: 'psychology', meta: `${activeFacts} 条有效认知` },
    habits: { icon: 'spa', meta: `${activeExps} 项生效或试行` },
    threads: { icon: 'bookmark_heart', meta: `${openThreads} 件未了` },
    milestones: { icon: 'celebration', meta: msTag, accent: msAccent },
    pills: { icon: 'medication', meta: pills ? `${pills} 条待生效` : '暂无叮嘱', accent: pills ? 'rose' : undefined },
    rhythm: { icon: 'monitor_heart', meta: d.meta.paused ? '注入已暂停' : `每 ${d.meta.heartbeatHours} 小时`, accent: d.meta.paused ? 'rose' : undefined },
    engine: { icon: 'settings_suggest', meta: pendingProp ? `待审 ${pendingProp} · 近 ${reflectCount} 次反刍` : `近 ${reflectCount} 次反刍`, accent: pendingProp ? 'amber' : undefined },
    preview: { icon: 'pageview', meta: `预算 ${budget} 字 · 召回诊断` },
  };
  return personalGroups.map(group => ({
    ...group,
    cards: group.ids.map(id => ({ id, title: drawerTitles[id], ...cards[id] })),
  }));
});

const HIDDEN_CANDIDATES_KEY = "timegrain_v1_hidden_candidates";
const SYSTEM_HELPER_NAME_RE = /^(?:Dream.+|MemoMaster)$/i;
const OFFICIAL_PRESET_NAMES = new Set(["Aemeath", "DeepSeekOfficial", "Hornet", "Kerr", "Metis", "ThemeMaidCoco", "Weiming", "ExampleMaid"]);
const NONE_WHITELIST_RE = /^(?:none|__none__|disabled|off|\[\]|无|停用)$/i;
const ALL_WHITELIST_RE = /^(?:\*|all|全部)$/i;

function loadHiddenCandidates(): string[] {
  try {
    const raw = localStorage.getItem(HIDDEN_CANDIDATES_KEY) || localStorage.getItem("agentsoul_v8_hidden_candidates");
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const hiddenCandidates = ref<string[]>(loadHiddenCandidates());

function saveHiddenCandidates(list: string[]) {
  hiddenCandidates.value = list;
  try { localStorage.setItem(HIDDEN_CANDIDATES_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

const isExplicitNoneWhitelist = computed(() => NONE_WHITELIST_RE.test(String(globalConfig.TIMEGRAIN_ENABLED_AGENTS || "").trim()));
const enabledWhitelistList = computed(() => {
  const raw = String(globalConfig.TIMEGRAIN_ENABLED_AGENTS || "").trim();
  if (!raw || NONE_WHITELIST_RE.test(raw) || ALL_WHITELIST_RE.test(raw)) return [];
  return raw.split(/[,，]/).map((s) => s.trim()).filter((s) => s && !NONE_WHITELIST_RE.test(s) && !ALL_WHITELIST_RE.test(s));
});

const activeMemberChipSummary = computed(() => {
  if (!detail.value) return "";
  const stars = buildClientAstrolabeStars(detail.value);
  return projectClientMoodSpectrum(stars, 0, detail.value.multimodal.spectrum).chipSummary;
});

function memberChipSummary(member: { name: string; multimodal: Parameters<typeof getMemberChipMoodText>[0] }): string {
  if (member.name === selectedAgent.value && detail.value?.agentId === member.name && activeMemberChipSummary.value) {
    return activeMemberChipSummary.value;
  }
  return getMemberChipMoodText(member.multimodal);
}

const visibleOverviewAgents = computed(() => {
  const all = overview.value?.agents ?? [];
  if (!configLoaded.value) return all;
  if (isExplicitNoneWhitelist.value) return [];
  if (enabledWhitelistList.value.length > 0) {
    const set = new Set(enabledWhitelistList.value);
    return all.filter((m) => set.has(m.name));
  }
  if (candidates.value.length > 0) {
    const slotted = new Set(candidates.value.filter((c) => c.hasSlot).map((c) => c.name));
    return all.filter((m) => slotted.has(m.name));
  }
  return all;
});

const tieredCandidates = computed(() => {
  const clean = candidates.value.filter((c) => !SYSTEM_HELPER_NAME_RE.test(c.name));
  const hiddenSet = new Set(hiddenCandidates.value);
  const primary: CandidateAgentItem[] = [];
  const folded: CandidateAgentItem[] = [];
  for (const c of clean) {
    if (c.hasSlot && c.isEnabled) { primary.push(c); continue; }
    if (hiddenSet.has(c.name) || c.isPresetSample === true || OFFICIAL_PRESET_NAMES.has(c.name)) folded.push(c);
    else primary.push(c);
  }
  return { primary, folded, hiddenSet };
});

function moodDotClass(hint: string | undefined): string {
  if (hint === "warm") return "dot-warm";
  if (hint === "soft_concerned") return "dot-cool";
  if (hint === "calm") return "dot-calm";
  return "dot-neutral";
}

function flash(msg: string) { errorText.value = ""; notice.value = msg; }
function showError(err: unknown, fallback = "操作未完成") {
  notice.value = "";
  errorText.value = err instanceof Error ? err.message : fallback;
}

function toggleFootprints(forceOpen?: boolean, focusSearch = false) {
  const next = typeof forceOpen === "boolean" ? forceOpen : !footprintsOpen.value;
  footprintsOpen.value = next;
  if (next) {
    footprintsEverOpened.value = true;
    globalDrawerOpen.value = false;
    if (focusSearch) footprintsFocusSearchToken.value += 1;
  }
}

function toggleGlobalDrawer() {
  globalDrawerOpen.value = !globalDrawerOpen.value;
  if (globalDrawerOpen.value) {
    footprintsOpen.value = false;
    void loadAdminExtras();
  }
}

function togglePersonalDrawer(id: Exclude<PersonalDrawerId, null>) {
  if (personalDrawer.value === id) {
    personalDrawer.value = null;
    return;
  }
  personalDrawer.value = id;
}

function handleFootprintSelectAgent(agentId: string) {
  if (!agentId) return;
  footprintsOpen.value = false;
  void selectAgent(agentId);
}

function todayDateKeyLocal(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function loadPulseRibbon() {
  const hasApiProactive = Array.isArray(overview.value?.todaySummary?.proactiveQuota.quotaItems);
  const needProactiveFallback = !hasApiProactive && (overview.value?.globalProactiveToday ?? 0) > 0;
  const hasApiLeisure = Array.isArray(overview.value?.todaySummary?.leisureQuota.agentIds);
  const needLeisureFallback = !hasApiLeisure && (overview.value?.leisure?.usedToday ?? 0) > 0;
  try {
    const [fpRes, shareRes, todayRes] = await Promise.all([
      timeGrainApi.getFootprints({ limit: 3, includeUnlinked: true }),
      needProactiveFallback
        ? timeGrainApi.getFootprints({ category: "share", from: todayDateKeyLocal(), includeUnlinked: true, limit: 10 })
        : Promise.resolve(null),
      needLeisureFallback
        ? timeGrainApi.getFootprints({ from: todayDateKeyLocal(), includeUnlinked: false, limit: 15 })
        : Promise.resolve(null),
    ]);
    if (lifetime.signal.aborted) return;

    if (shareRes) {
      const seen = new Set<string>();
      const found: TodayProactiveQuotaItem[] = [];
      for (const it of shareRes.items) {
        const shareOut = it.outcomes.find((o) => o.kind === "share");
        const key = shareOut?.topicId || it.verifiedTopicId || it.id;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({
          id: it.id, agentId: it.agentId, kind: "share",
          kindLabel: it.triggerKind.startsWith("proactive_") ? "主动问候" : "主动分享",
          status: "sent", createdAt: it.occurredAt || it.createdAt, sentAt: it.occurredAt || it.createdAt,
          topicId: shareOut?.topicId || it.verifiedTopicId || null, recordId: shareOut?.recordId || null,
          topicName: shareOut?.title || null, summary: it.headline || it.summary,
        });
      }
      found.sort((a, b) => (b.sentAt || b.createdAt) - (a.sentAt || a.createdAt));
      fallbackProactiveContacts.value = found;
    } else if (hasApiProactive) {
      fallbackProactiveContacts.value = [];
    }

    if (todayRes) {
      const names = Array.from(new Set(
        todayRes.items
          .filter((it) => it.triggerKind === "floor" || it.triggerKind === "continuation")
          .map((it) => it.agentId)
          .filter(Boolean),
      ));
      fallbackLeisureAgents.value = names;
    } else if (hasApiLeisure) {
      fallbackLeisureAgents.value = [];
    }

    const list: Array<{ ts: number; key: string; entry: PulseRibbonEntry }> = [];
    const seen = new Set<string>();
    for (const c of effectiveTodayProactiveContacts.value.slice(0, 2)) {
      const ts = Number(c.sentAt || c.createdAt) || 0;
      const key = c.topicId || c.id;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ ts, key, entry: { id: c.id, agentId: c.agentId, timeText: formatPulseTime(ts), headline: c.topicName ? `发起《${c.topicName}》` : (c.summary || c.kindLabel) } });
    }
    for (const it of fpRes.items.slice(0, 3)) {
      const ts = Number(it.occurredAt || it.createdAt) || 0;
      const key = it.verifiedTopicId || it.id;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ ts, key, entry: { id: it.id, agentId: it.agentId, timeText: formatPulseTime(ts), headline: it.headline || it.summary || "记录了一段活动" } });
    }
    list.sort((a, b) => b.ts - a.ts);
    if (list.length > 0) {
      pulseEntries.value = list.slice(0, 3).map((x) => x.entry);
      return;
    }
  } catch { /* non-blocking */ }
  pulseEntries.value = (overview.value?.familyPulse ?? []).slice(0, 3).map((p) => ({
    id: p.id, agentId: p.agent_id, timeText: formatPulseTime(p.created_at), headline: p.summary,
  }));
}

async function loadAdminExtras() {
  try {
    const [candRes, cfgRes] = await Promise.all([timeGrainApi.getCandidates(), timeGrainApi.getConfig()]);
    candidates.value = candRes.candidates;
    Object.keys(globalConfig).forEach((k) => delete globalConfig[k]);
    Object.assign(globalConfig, cfgRes.config);
    configLoaded.value = true;
  } catch { /* non-blocking */ }
}

async function loadAll(agentName?: string) {
  if (loading.value || lifetime.signal.aborted) return;
  loading.value = true;
  errorText.value = "";
  try {
    const [ov] = await Promise.all([timeGrainApi.getOverview(lifetime.signal), loadAdminExtras()]);
    if (lifetime.signal.aborted) return;
    overview.value = ov;
    void loadPulseRibbon();
    const visible = visibleOverviewAgents.value;
    const nextName =
      (agentName && visible.some((a) => a.name === agentName) ? agentName : "") ||
      (visible.some((a) => a.name === selectedAgent.value) ? selectedAgent.value : visible[0]?.name || "");
    selectedAgent.value = nextName;
    if (!nextName) {
      detail.value = null;
      globalDrawerOpen.value = true;
      return;
    }
    const det = await timeGrainApi.getAgent(nextName, lifetime.signal);
    if (lifetime.signal.aborted) return;
    detail.value = det;
  } catch (err) {
    showError(err, "暂时无法读取 TimeGrain 1.1 状态");
  } finally {
    loading.value = false;
  }
}

async function selectAgent(name: string) {
  if (name === selectedAgent.value && detail.value) return;
  selectedAgent.value = name;
  await loadAll(name);
}

async function runAction(payload: { fn: () => Promise<unknown>; okMsg: string }) {
  if (busy.value) return;
  busy.value = true;
  try {
    await payload.fn();
    flash(payload.okMsg);
    await loadAll(selectedAgent.value);
  } catch (err) {
    showError(err);
  } finally {
    busy.value = false;
  }
}

async function saveGlobalConfig() {
  await runAction({
    fn: async () => {
      const res = await timeGrainApi.saveConfig({ ...globalConfig });
      Object.assign(globalConfig, res.config);
    },
    okMsg: "已保存全局配置",
  });
}

async function onboardCandidate(name: string) {
  await runAction({
    fn: async () => {
      await timeGrainApi.onboardAgent(name, true);
      await loadAdminExtras();
    },
    okMsg: `已接入 ${name}`,
  });
}

async function offboardMember(c: CandidateAgentItem) {
  await runAction({
    fn: async () => {
      await timeGrainApi.offboardAgent(c.name, true);
      await loadAdminExtras();
    },
    okMsg: `已停用 ${c.name}（历史记忆保留）`,
  });
}

function toggleHideCandidate(name: string) {
  const set = new Set(hiddenCandidates.value);
  if (set.has(name)) { set.delete(name); flash(`已恢复显示 ${name}`); }
  else { set.add(name); flash(`已折叠隐藏 ${name}`); }
  saveHiddenCandidates(Array.from(set));
}

function applyRouteDeepLink() {
  const qView = typeof route.query.view === "string" ? route.query.view.trim().toLowerCase() : "";
  const qTab = typeof route.query.tab === "string" ? route.query.tab.trim().toLowerCase() : "";
  if (qView === "footprints" || qTab === "footprints") { toggleFootprints(true, false); return; }
  const aliases: Partial<Record<string, DrawerKey>> = {
    growth: 'leisure', interest: 'interests', facts: 'cognition', bond: 'cognition',
    experiences: 'habits', milestone: 'milestones', affects: 'moodlog',
    heartbeat: 'rhythm', metabolism: 'engine',
  };
  const id = Object.prototype.hasOwnProperty.call(aliases, qTab) ? aliases[qTab] : qTab;
  if (id && Object.prototype.hasOwnProperty.call(drawerTitles, id)) personalDrawer.value = id as DrawerKey;
}

onMounted(() => {
  applyRouteDeepLink();
  const qAgent = typeof route.query.agent === "string" ? route.query.agent.trim() : "";
  void loadAll(qAgent || undefined);
});
onUnmounted(() => lifetime.abort());
</script>

<template>
  <section class="soul-page">
    <!-- 第 1 层：全局天际双排栏（管全家的事） -->
    <header class="global-skybar">
      <div class="sky-row">
        <div class="sky-left">
          <div class="title-row">
            <span class="material-symbols-outlined title-icon" aria-hidden="true">auto_stories</span>
            <h1 class="soul-title">岁月有痕 · TimeGrain</h1>
          </div>
          <div v-if="overview" class="status-pills">
            <span class="stat-pill" :class="overview.live ? 'stat-online' : 'stat-offline'">
              <span class="live-dot" />
              {{ overview.live ? "在线" : "直连库" }}
            </span>
            <button type="button" class="stat-pill stat-clickable" :title="proactivePillTooltip" @click="toggleFootprints(true, false)">
              主动 {{ overview.globalProactiveToday }}/{{ overview.maxGlobalDailyProactive }}<span v-if="proactiveWhoShortText"> · {{ proactiveWhoShortText }}</span>
            </button>
            <button type="button" class="stat-pill stat-clickable" :title="leisurePillTooltip" @click="toggleFootprints(true, false)">
              闲暇 {{ overview.leisure?.usedToday ?? 0 }}/{{ overview.leisure?.maxDailyGlobal ?? 0 }}<span v-if="leisureWhoShortText"> · {{ leisureWhoShortText }}</span>
            </button>
          </div>
        </div>

        <div class="sky-actions">
          <UiButton :variant="globalDrawerOpen ? 'primary' : 'outline'" @click="toggleGlobalDrawer">
            <span class="material-symbols-outlined tg-btn-icon" aria-hidden="true">settings</span>
            全局设置
          </UiButton>
          <UiButton variant="outline" :loading="loading" @click="footprintsRefreshToken++; loadAll(selectedAgent)">
            <span class="material-symbols-outlined tg-btn-icon" aria-hidden="true">refresh</span>
          </UiButton>
        </div>
      </div>

      <!-- 下排：屋里脉搏 + 全家画卷开关 -->
      <div v-if="overview" class="pulse-row">
        <span class="pulse-tag">
          <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">auto_awesome</span>
          脉搏
        </span>
        <div class="pulse-feed">
          <template v-if="pulseEntries.length > 0">
            <button v-for="p in pulseEntries" :key="p.id" type="button" class="pulse-item" @click="handleFootprintSelectAgent(p.agentId)">
              <span v-if="p.timeText" class="pulse-time">{{ p.timeText }}</span>
              <strong>{{ p.agentId }}</strong>
              <span class="pulse-text">{{ p.headline }}</span>
            </button>
          </template>
          <span v-else class="tg-muted">屋里此刻安安静静，大家都在歇着或待命</span>
        </div>
        <button
          type="button"
          class="footprints-toggle"
          :class="{ active: footprintsOpen }"
          @click="toggleFootprints()"
        >
          <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">travel_explore</span>
          <span>全家画卷</span>
          <span v-if="todayFootprintBadgeCount > 0" class="fp-badge">{{ todayFootprintBadgeCount }}</span>
          <span class="fp-caret">{{ footprintsOpen ? "▴" : "▾" }}</span>
        </button>
      </div>
    </header>

    <div v-if="notice" class="banner banner-ok"><span>{{ notice }}</span></div>
    <div v-if="errorText" class="banner banner-err"><span>{{ errorText }}</span></div>

    <details v-if="recentSkips.length > 0" class="tg-details-fold skip-bar">
      <summary>最近发现 {{ recentSkips.length }} 条注入跳过记录（点击展开）</summary>
      <div class="tg-stack" style="margin-top: 0.35rem;">
        <div v-for="(skip, idx) in recentSkips.slice().reverse().slice(0, 6)" :key="idx" class="tg-muted">
          {{ SKIP_REASON_LABELS[skip.reason] || skip.reason }} · {{ skip.agentId || "未知" }} · {{ formatTime(skip.at) }}
        </div>
      </div>
    </details>

    <!-- 第 2 层：全局功能展开区（平时收起不占屏） -->
    <div v-if="globalDrawerOpen" class="tg-subcard global-console">
      <div class="tg-sec-head">
        <strong class="tg-sub-title">接入成员与全局配置</strong>
        <UiButton variant="outline" @click="globalDrawerOpen = false">收起 ▲</UiButton>
      </div>
      <div class="cand-grid">
        <div v-for="c in tieredCandidates.primary" :key="c.name" class="tg-row-item">
          <div class="tg-row-main">
            <strong>{{ c.name }}</strong>
            <div class="tg-filter-chips">
              <span class="tg-pill" :class="c.hasSlot ? 'pill-green' : ''">{{ c.hasSlot ? "有槽" : "无槽" }}</span>
              <span class="tg-pill" :class="c.isEnabled ? 'pill-accent' : ''">{{ c.isEnabled ? "启用" : "停用" }}</span>
            </div>
          </div>
          <div class="tg-row-actions">
            <UiButton v-if="!c.hasSlot || !c.isEnabled" variant="outline" :disabled="busy" @click="onboardCandidate(c.name)">接入</UiButton>
            <button v-else type="button" class="tg-link-btn" :disabled="busy" @click="offboardMember(c)">停用</button>
            <button v-if="!c.isEnabled" type="button" class="tg-link-btn" @click="toggleHideCandidate(c.name)">隐藏</button>
          </div>
        </div>
      </div>
      <details v-if="tieredCandidates.folded.length > 0" class="tg-details-fold">
        <summary>展开官方示例与已隐藏模板（{{ tieredCandidates.folded.length }}）</summary>
        <div class="cand-grid" style="margin-top: 0.4rem;">
          <div v-for="c in tieredCandidates.folded" :key="`f-${c.name}`" class="tg-row-item muted-row">
            <strong>{{ c.name }}</strong>
            <div class="tg-row-actions">
              <UiButton variant="outline" :disabled="busy" @click="onboardCandidate(c.name)">接入</UiButton>
              <button v-if="tieredCandidates.hiddenSet.has(c.name)" type="button" class="tg-link-btn" @click="toggleHideCandidate(c.name)">恢复</button>
            </div>
          </div>
        </div>
      </details>
      <div v-if="configLoaded" class="tg-stack">
        <div class="tg-sec-head">
          <span class="tg-sub-title">全局运行参数（config.env）</span>
          <UiButton variant="primary" :disabled="busy" @click="saveGlobalConfig">保存全局配置</UiButton>
        </div>
        <div class="cfg-grid">
          <label class="cfg-field cfg-span-2"><span>启用名单</span><input v-model="globalConfig.TIMEGRAIN_ENABLED_AGENTS" class="tg-input" type="text" /></label>
          <label class="cfg-field"><span>字数预算</span><input v-model="globalConfig.TIMEGRAIN_CONTEXT_BUDGET" class="tg-input" type="number" /></label>
          <label class="cfg-field">
            <span>注入模式（护缓存）</span>
            <select v-model="globalConfig.TIMEGRAIN_INJECT_PLACEMENT" class="tg-select">
              <option value="">尾部动态托盘（默认护缓存）</option>
              <option value="tail">尾部动态托盘（护缓存）</option>
              <option value="inline">系统原位（旧版兼容）</option>
            </select>
          </label>
          <label class="cfg-field">
            <span>Claude 缓存书签</span>
            <select v-model="globalConfig.TIMEGRAIN_CACHE_BREAKPOINT" class="tg-select">
              <option value="">关闭（自动缓存模型免开）</option>
              <option value="false">关闭</option>
              <option value="true">开启（附 ephemeral 断点）</option>
            </select>
          </label>
          <label class="cfg-field"><span>安静时段</span><div class="pair-row"><input v-model="globalConfig.TIMEGRAIN_QUIET_START" class="tg-input" type="text" placeholder="23:00" /><span class="pair-sep" aria-hidden="true">~</span><input v-model="globalConfig.TIMEGRAIN_QUIET_END" class="tg-input" type="text" placeholder="08:30" /></div></label>
          <label class="cfg-field"><span>主动总开关</span><select v-model="globalConfig.TIMEGRAIN_PROACTIVE_ENABLED" class="tg-select"><option value="true">开启</option><option value="false">关闭</option></select></label>
          <label class="cfg-field"><span>闲时反刍</span><select v-model="globalConfig.TIMEGRAIN_REFLECT_ENABLED" class="tg-select"><option value="true">开启</option><option value="false">关闭</option></select></label>
          <label class="cfg-field"><span>反刍模型</span><input v-model="globalConfig.TIMEGRAIN_REFLECT_MODEL" class="tg-input" type="text" placeholder="留空自动回退" /></label>
          <label class="cfg-field"><span>闲暇总开关</span><select v-model="globalConfig.TIMEGRAIN_LEISURE_ENABLED" class="tg-select"><option value="true">开启</option><option value="false">关闭</option></select></label>
          <label class="cfg-field"><span>保底小时</span><input v-model="globalConfig.TIMEGRAIN_LEISURE_FLOOR_HOURS" class="tg-input" type="number" /></label>
          <label class="cfg-field"><span>每日上限</span><input v-model="globalConfig.TIMEGRAIN_LEISURE_DAILY_GLOBAL_LIMIT" class="tg-input" type="number" /></label>
        </div>
      </div>
    </div>

    <div v-if="overview && footprintsEverOpened" v-show="footprintsOpen" class="tg-drawer-shell">
      <div class="tg-drawer-head" style="margin-bottom: 0.65rem;">
        <span class="tg-sub-title">
          <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">travel_explore</span>
          全家生活画卷与今日额度明细
        </span>
        <UiButton variant="outline" @click="footprintsOpen = false">收起 ▲</UiButton>
      </div>
      <TimeGrainFootprintsPanel
        :agents="visibleOverviewAgents"
        :today-summary="overview.todaySummary"
        :proactive-contacts="effectiveTodayProactiveContacts"
        :refresh-token="footprintsRefreshToken"
        :focus-search-token="footprintsFocusSearchToken"
        @select-agent="handleFootprintSelectAgent"
        @back-to-star="footprintsOpen = false"
      />
    </div>

    <!-- 第 3 层：个人区（选人栏 → 常驻三栏全息星冕 → 6格实时状态功能栏 → 按需展开面板） -->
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
          <span class="mood-dot" :class="moodDotClass(member.multimodal.warmthHint)" />
          <strong>{{ member.name }}</strong>
          <span v-if="member.pendingPillsCount > 0" class="chip-pill">药{{ member.pendingPillsCount }}</span>
        </span>
        <span class="member-meta">{{ memberChipSummary(member) }}</span>
      </button>
    </div>

    <div v-if="detail" class="personal-stage">
      <!-- 常驻主角：三栏一体深空全息东方浑天星冕 -->
      <TimeGrainArmillaryCockpit
        :detail="detail"
        :active="Boolean(detail)"
        :busy="busy"
        @action="runAction"
      />

          <!-- 同类功能相邻，但每张卡均可直接进入，不再嵌套二级页签。 -->
          <nav class="personal-nav-grid" aria-label="成员个人功能与状态">
            <section v-for="group in personalNavGroups" :key="group.tone" class="pnav-group" :class="`tone-${group.tone}`" :aria-label="group.title">
              <h3 class="pnav-heading">{{ group.title }}</h3>
              <div class="pnav-items">
                <button v-for="card in group.cards" :key="card.id" type="button" class="pnav-card"
                  :class="[card.accent ? `acc-${card.accent}` : '', { active: personalDrawer === card.id }]"
                  :aria-expanded="personalDrawer === card.id"
                  :aria-controls="personalDrawer === card.id ? 'tg-personal-drawer' : undefined"
                  :title="`${card.title} · ${card.meta}`" @click="togglePersonalDrawer(card.id)">
                  <span class="pnav-top">
                    <span class="material-symbols-outlined pnav-icon" aria-hidden="true">{{ card.icon }}</span>
                    <strong>{{ card.title }}</strong>
                    <span class="pnav-caret" aria-hidden="true">{{ personalDrawer === card.id ? '▴' : '▾' }}</span>
                  </span>
                  <span class="pnav-meta">{{ card.meta }}</span>
                </button>
              </div>
            </section>
          </nav>

      <!-- 按需内联展开的对应功能页 -->
          <div v-if="personalDrawer" :key="detail.agentId" id="tg-personal-drawer" class="tg-drawer-shell personal-drawer" role="region" :aria-label="drawerTitles[personalDrawer]">
        <div class="tg-drawer-head" style="margin-bottom: 0.65rem;">
          <strong class="tg-sub-title">{{ detail.agentId }} · {{ drawerTitles[personalDrawer] }}</strong>
          <UiButton variant="outline" @click="personalDrawer = null">收起 ▲</UiButton>
        </div>

        <TimeGrainLifeGallery
              v-show="personalDrawer === 'leisure' || personalDrawer === 'interests' || personalDrawer === 'works'"
          :detail="detail"
          :busy="busy"
              :view-mode="personalDrawer === 'works' || personalDrawer === 'interests' ? personalDrawer : 'leisure'"
          @action="runAction"
          @error="showError"
        />

        <TimeGrainMemoryBond
              v-show="personalDrawer === 'cognition' || personalDrawer === 'habits' || personalDrawer === 'threads' || personalDrawer === 'milestones'"
          :detail="detail"
          :busy="busy"
              :view-mode="personalDrawer === 'threads' || personalDrawer === 'milestones' || personalDrawer === 'habits' ? personalDrawer : 'cognition'"
          @action="runAction"
          @error="showError"
        />

        <TimeGrainEngineDrawer
              v-if="personalDrawer === 'rhythm' || personalDrawer === 'pills' || personalDrawer === 'moodlog' || personalDrawer === 'engine' || personalDrawer === 'preview'"
          :open="true"
          :inline="true"
              :panel-mode="personalDrawer === 'engine' ? 'metabolism' : personalDrawer"
          :detail="detail"
          :busy="busy"
          :context-budget="overview?.contextBudget || 1100"
          @close="personalDrawer = null"
          @action="runAction"
          @error="showError"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.soul-page {
  --soul-accent: #d97706;
  --soul-accent-bright: #f59e0b;
  --soul-accent-text: color-mix(in srgb, #f59e0b 78%, var(--primary-text));
  --soul-card-bg: var(--secondary-bg);
  --soul-subcard-bg: color-mix(in srgb, var(--tertiary-bg) 55%, var(--secondary-bg));
  --soul-border: color-mix(in srgb, var(--primary-text) 14%, var(--border-color));
  --soul-border-strong: color-mix(in srgb, var(--primary-text) 24%, var(--border-color));
  display: flex;
  flex-direction: column;
  gap: 0.62rem;
  padding: 0.85rem 1.1rem;
  color: var(--primary-text);
}

/* 第 1 层：全局天际双排栏 */
.global-skybar {
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
  padding: 0.62rem 0.88rem;
  border-radius: 0.88rem;
  border: 1px solid var(--soul-border-strong);
  background: color-mix(in srgb, var(--soul-card-bg) 82%, transparent);
  backdrop-filter: blur(10px);
}

.sky-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.7rem;
  flex-wrap: wrap;
}

.sky-left {
  display: flex;
  align-items: center;
  gap: 0.72rem;
  flex-wrap: wrap;
}

.title-row {
  display: flex;
  align-items: center;
  gap: 0.36rem;
}

.title-icon {
  font-size: 1.32rem;
  color: var(--soul-accent-text);
}

.soul-title {
  margin: 0;
  font-size: 1.18rem;
  font-weight: 700;
}

.sky-actions {
  display: flex;
  gap: 0.4rem;
  align-items: center;
}

.status-pills {
  display: flex;
  gap: 0.34rem;
  flex-wrap: wrap;
  align-items: center;
}

.stat-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  padding: 0.14rem 0.52rem;
  border-radius: 999px;
  font-size: 0.74rem;
  border: 1px solid var(--soul-border);
  background: color-mix(in srgb, var(--soul-subcard-bg) 80%, transparent);
  color: var(--primary-text);
}

.stat-clickable {
  cursor: pointer;
}

.stat-clickable:hover {
  border-color: color-mix(in srgb, #f59e0b 60%, var(--soul-border));
}

.live-dot {
  width: 0.44rem;
  height: 0.44rem;
  border-radius: 50%;
  background: #10b981;
}

.stat-offline .live-dot {
  background: #94a3b8;
}

.pulse-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding-top: 0.38rem;
  border-top: 1px solid var(--soul-border);
}

.pulse-tag {
  display: inline-flex;
  align-items: center;
  gap: 0.22rem;
  font-size: 0.73rem;
  font-weight: 700;
  color: var(--soul-accent-text);
  white-space: nowrap;
}

.pulse-feed {
  display: flex;
  gap: 0.6rem;
  flex: 1;
  min-width: 0;
  overflow-x: auto;
}

.pulse-item {
  display: inline-flex;
  align-items: center;
  gap: 0.26rem;
  border: none;
  background: transparent;
  color: var(--primary-text);
  font-size: 0.74rem;
  cursor: pointer;
  white-space: nowrap;
}

.pulse-time {
  color: var(--secondary-text);
  font-size: 0.69rem;
}

.pulse-text {
  color: var(--secondary-text);
  max-width: 17rem;
  overflow: hidden;
  text-overflow: ellipsis;
}

.footprints-toggle {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  padding: 0.2rem 0.62rem;
  border-radius: 999px;
  border: 1px solid var(--soul-border-strong);
  background: color-mix(in srgb, var(--soul-subcard-bg) 78%, transparent);
  color: var(--primary-text);
  font-size: 0.74rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.footprints-toggle.active {
  border-color: #f59e0b;
  background: linear-gradient(135deg, #d97706, #f59e0b);
  color: #ffffff;
}

.fp-badge {
  font-size: 0.65rem;
  padding: 0.02rem 0.32rem;
  border-radius: 999px;
  background: rgba(245, 158, 11, 0.22);
}

.footprints-toggle.active .fp-badge {
  background: rgba(255, 255, 255, 0.24);
}

.fp-caret {
  font-size: 0.66rem;
  opacity: 0.8;
}

/* 第 3 层：选人栏 */
.family-strip {
  display: flex;
  gap: 0.45rem;
  overflow-x: auto;
  padding-bottom: 0.08rem;
}

.member-chip {
  display: flex;
  flex-direction: column;
  gap: 0.14rem;
  padding: 0.4rem 0.76rem;
  border-radius: 0.72rem;
  min-width: 8.2rem;
  border: 1px solid var(--soul-border);
  background: color-mix(in srgb, var(--soul-card-bg) 78%, transparent);
  color: var(--primary-text);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s ease, background 0.15s ease, transform 0.15s ease;
}

.member-chip:hover {
  border-color: var(--soul-border-strong);
}

.member-chip.active {
  border-color: #f59e0b;
  background: color-mix(in srgb, #f59e0b 14%, var(--soul-card-bg));
  transform: translateY(-1px);
}

.member-chip.paused {
  opacity: 0.62;
}

.member-top {
  display: flex;
  align-items: center;
  gap: 0.32rem;
  font-size: 0.82rem;
}

.member-meta {
  font-size: 0.7rem;
  color: var(--secondary-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 11.5rem;
}

.mood-dot {
  width: 0.48rem;
  height: 0.48rem;
  border-radius: 50%;
  background: #94a3b8;
}

.mood-dot.dot-warm {
  background: #f59e0b;
  box-shadow: 0 0 0.35rem rgba(245, 158, 11, 0.7);
}

.mood-dot.dot-cool {
  background: #38bdf8;
  box-shadow: 0 0 0.35rem rgba(56, 189, 248, 0.7);
}

.mood-dot.dot-calm {
  background: #2dd4bf;
}

.chip-pill {
  font-size: 0.64rem;
  padding: 0.02rem 0.3rem;
  border-radius: 999px;
  background: rgba(244, 63, 94, 0.2);
  color: #fda4af;
}

.personal-stage {
  display: flex;
  flex-direction: column;
  gap: 0.62rem;
}

/* Three equal groups; the crown stays mounted above the navigation. */
.personal-nav-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: .65rem;
  container-type: inline-size;
}
.pnav-group {
  --group-ink: #2eb7a5;
  min-width: 0;
  padding: .64rem;
  border-radius: .94rem;
  border: 1px solid color-mix(in srgb, var(--group-ink) 22%, var(--soul-border));
  background: linear-gradient(140deg, color-mix(in srgb, var(--group-ink) 8%, var(--soul-card-bg)), var(--soul-card-bg));
  color: var(--primary-text);
}
.tone-peach { --group-ink: #ec8a68; }
.tone-iris { --group-ink: #9584ed; }
.pnav-heading {
  display: flex;
  align-items: center;
  gap: .48rem;
  margin: 0 0 .52rem .14rem;
  font-size: .81rem;
  font-weight: 650;
  letter-spacing: .07em;
  color: color-mix(in srgb, var(--group-ink) 36%, var(--primary-text));
}
.pnav-heading::before { content: ''; height: .74rem; width: .2rem; background: var(--group-ink); border-radius: .2rem; }
.pnav-heading::after { content: ''; height: 1px; flex: 1; background: linear-gradient(90deg, color-mix(in srgb, var(--group-ink) 32%, transparent), transparent); }
.pnav-items { display: grid; gap: .42rem; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.pnav-card {
  --card-ink: var(--group-ink);
  display: flex;
  flex-direction: column;
  align-items: stretch;
  min-width: 0;
  gap: .23rem;
  padding: .55rem .62rem;
  border: 1px solid var(--soul-border);
  border-radius: .72rem;
  background: color-mix(in srgb, var(--soul-card-bg) 96%, var(--card-ink));
  color: var(--primary-text);
  text-align: left;
  cursor: pointer;
  transition: background .15s ease, border-color .15s ease;
}
.pnav-card.acc-rose { --card-ink: #fb7185; }
.pnav-card.acc-amber { --card-ink: #f59e0b; }
.pnav-card.acc-cool { --card-ink: #38bdf8; }
.pnav-card:hover { border-color: color-mix(in srgb, var(--card-ink) 68%, var(--soul-border)); }
.pnav-card:focus-visible { outline: .13rem solid var(--card-ink); outline-offset: .12rem; }
.pnav-card.active {
  border-color: var(--card-ink);
  box-shadow: inset .17rem 0 var(--card-ink);
  background: color-mix(in srgb, var(--card-ink) 16%, var(--soul-card-bg));
}
.pnav-top { display: flex; align-items: center; gap: .35rem; font-size: .82rem; }
.pnav-top strong { line-height: 1.35; }
.pnav-icon {
  flex-shrink: 0;
  display: inline-grid;
  place-items: center;
  width: 1.52rem;
  height: 1.52rem;
  border-radius: .5rem;
  font-size: 1.05rem;
  background: color-mix(in srgb, var(--card-ink) 14%, transparent);
  color: color-mix(in srgb, var(--card-ink) 72%, var(--primary-text));
}
.pnav-caret { margin-left: auto; font-size: .7rem; color: var(--secondary-text); }
.pnav-meta { font-size: .72rem; color: var(--secondary-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pnav-card:is(.acc-amber,.acc-rose) .pnav-meta { color: color-mix(in srgb, var(--card-ink) 48%, var(--primary-text)); }
@container (max-width: 62rem) {
  .pnav-group { grid-column: 1 / -1; }
  .pnav-items { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
@container (max-width: 42rem) {
  .pnav-items { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pnav-card { padding: .48rem; }
}
@container (max-width: 19rem) {
  .pnav-items { grid-template-columns: minmax(0, 1fr); }
}

.personal-drawer {
  animation: fadeDrawer 0.18s ease;
}

.banner {
  padding: 0.42rem 0.8rem;
  border-radius: 0.6rem;
  font-size: 0.8rem;
}

.banner-ok {
  background: color-mix(in srgb, #10b981 14%, transparent);
  border: 1px solid color-mix(in srgb, #10b981 42%, transparent);
  color: #6ee7b7;
}

.banner-err {
  background: color-mix(in srgb, #f43f5e 14%, transparent);
  border: 1px solid color-mix(in srgb, #f43f5e 42%, transparent);
  color: #fda4af;
}

.skip-bar {
  padding: 0.2rem 0.5rem;
  border-radius: 0.6rem;
  border: 1px solid var(--soul-border);
}

.global-console {
  border-color: color-mix(in srgb, #f59e0b 35%, var(--soul-border));
}

.cand-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(13rem, 1fr));
  gap: 0.45rem;
}

.cfg-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 0.62rem 0.72rem;
  align-items: end;
}

.cfg-field {
  display: flex;
  flex-direction: column;
  gap: 0.26rem;
  min-width: 0;
  font-size: 0.76rem;
  color: var(--secondary-text);
}

.cfg-field.cfg-span-2 {
  grid-column: span 2;
}

.cfg-field > .tg-input,
.cfg-field > .tg-select {
  width: 100%;
  min-width: 0;
}

.pair-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 0.28rem;
  width: 100%;
  min-width: 0;
}

.pair-row .tg-input {
  width: 100%;
  min-width: 0;
  text-align: center;
  padding-left: 0.35rem;
  padding-right: 0.35rem;
}

.pair-sep {
  color: var(--secondary-text);
  font-size: 0.76rem;
  user-select: none;
}

@media (max-width: 1280px) {
  .cfg-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}

@media (max-width: 860px) {
  .cfg-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 540px) {
  .cfg-grid {
    grid-template-columns: 1fr;
  }
  .cfg-field.cfg-span-2 {
    grid-column: span 1;
  }
}

@keyframes fadeDrawer {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}
</style>
