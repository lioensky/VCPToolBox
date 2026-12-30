<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from "vue";
import {
  timeGrainApi,
  type ActivityExperienceItem,
  type AgentOverviewItem,
  type FootprintsListResponse,
  type TodayProactiveQuotaItem,
  type TodaySummary,
} from "@/api/timeGrain";
import TimeGrainExperienceCard from "./TimeGrainExperienceCard.vue";
import TimeGrainPagination from "./TimeGrainPagination.vue";

const props = defineProps<{
  agents: AgentOverviewItem[];
  todaySummary?: TodaySummary | null;
  proactiveContacts?: TodayProactiveQuotaItem[];
  refreshToken?: number;
  focusSearchToken?: number;
}>();

const emit = defineEmits<{
  (e: "select-agent", agentId: string): void;
  (e: "back-to-star"): void;
}>();

const filterAgent = ref("");
const filterCategory = ref("all");
const filterQuery = ref("");
const filterRange = ref<"today" | "7d" | "all">("7d");
const includeUnlinked = ref(true);
const page = ref(1);
const pageSize = ref(6);
const unlinkedExpanded = ref(false);
const searchInputRef = ref<HTMLInputElement | null>(null);

const loading = ref(false);
const errorText = ref("");
const result = shallowRef<FootprintsListResponse | null>(null);

const CATEGORIES = [
  { id: "all", label: "全部行为" },
  { id: "search", label: "搜索探索" },
  { id: "reading", label: "阅读资料" },
  { id: "diary", label: "日记记录" },
  { id: "creation", label: "创作推进" },
  { id: "entertainment", label: "娱乐消遣" },
  { id: "music", label: "音乐聆听" },
  { id: "forum", label: "论坛互动" },
  { id: "share", label: "主动分享" },
  { id: "rest", label: "休息轮次" },
];

const EMPTY_MESSAGES: Record<string, string> = {
  record_store_disabled: "宿主工具调用记录源未启用，暂时无法还原全部行为足迹。",
  record_query_error: "查询宿主工具调用记录时遇到异常，请稍后重试。",
  no_filter_match: "当前筛选条件下没有找到对应的活动或行为。",
  no_activity_in_range: "所选时间范围内暂无自主生活足迹记录。",
};

const emptyMessage = computed(() => {
  const key = result.value?.emptyState || "no_activity_in_range";
  return EMPTY_MESSAGES[key] || "暂无符合条件的足迹。";
});

const proactivePct = computed(() => {
  const q = props.todaySummary?.proactiveQuota;
  if (!q) return 0;
  return Math.min(100, Math.round((q.used / Math.max(1, q.max)) * 100));
});

const visibleProactiveContacts = computed<TodayProactiveQuotaItem[]>(() => {
  if (props.proactiveContacts && props.proactiveContacts.length > 0) {
    return props.proactiveContacts;
  }
  return props.todaySummary?.proactiveQuota.quotaItems ?? [];
});

const PROACTIVE_STATUS_LABELS: Record<string, string> = {
  sent: "已发送",
  reserved: "预占中",
  unknown: "结果未知",
  simulated: "模拟",
  failed: "失败",
};

function formatHM(ms: number | null | undefined): string {
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const leisurePct = computed(() => {
  const q = props.todaySummary?.leisureQuota;
  if (!q) return 0;
  return Math.min(100, Math.round((q.used / Math.max(1, q.max)) * 100));
});

const effectiveUnlinkedOpen = computed(() => {
  if (unlinkedExpanded.value) return true;
  const hasQuery = Boolean(filterQuery.value.trim());
  const noMainItems = (result.value?.items.length ?? 0) === 0;
  const hasUnlinked = (result.value?.unlinkedVisibleActions.length ?? 0) > 0;
  return hasQuery && noMainItems && hasUnlinked;
});

interface ChronicleChapter {
  key: string;
  label: string;
  isToday: boolean;
  items: ActivityExperienceItem[];
}

function dayKeyLocal(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatChapterLabel(key: string): { label: string; isToday: boolean } {
  const now = new Date();
  const todayKey = dayKeyLocal(now.getTime());
  const yest = new Date(now);
  yest.setDate(yest.getDate() - 1);
  const yestKey = dayKeyLocal(yest.getTime());
  const [y, m, d] = key.split("-").map(Number);
  if (!y || !m || !d) return { label: key, isToday: false };
  if (key === todayKey) return { label: `今日 · ${m}月${d}日`, isToday: true };
  if (key === yestKey) return { label: `昨日 · ${m}月${d}日`, isToday: false };
  if (y === now.getFullYear()) return { label: `${m}月${d}日`, isToday: false };
  return { label: `${y}年${m}月${d}日`, isToday: false };
}

const chronicleChapters = computed<ChronicleChapter[]>(() => {
  const items = result.value?.items ?? [];
  const groups: ChronicleChapter[] = [];
  const byKey = new Map<string, ChronicleChapter>();
  for (const item of items) {
    const key = dayKeyLocal(item.occurredAt || item.createdAt);
    let grp = byKey.get(key);
    if (!grp) {
      const meta = formatChapterLabel(key);
      grp = { key, label: meta.label, isToday: meta.isToday, items: [] };
      byKey.set(key, grp);
      groups.push(grp);
    }
    grp.items.push(item);
  }
  return groups;
});

function computeFromDate(): string | undefined {
  if (filterRange.value === "all") return undefined;
  const d = new Date();
  if (filterRange.value === "7d") d.setDate(d.getDate() - 6);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatShortTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

let latestFetchSeq = 0;

async function fetchFootprints(resetPage = false) {
  if (resetPage) page.value = 1;
  const seq = ++latestFetchSeq;
  loading.value = true;
  errorText.value = "";
  try {
    const data = await timeGrainApi.getFootprints({
      agent: filterAgent.value || undefined,
      category: filterCategory.value,
      q: filterQuery.value.trim() || undefined,
      from: computeFromDate(),
      includeUnlinked: includeUnlinked.value,
      limit: pageSize.value,
      offset: (page.value - 1) * pageSize.value,
    });
    if (seq !== latestFetchSeq) return;
    result.value = data;
  } catch (err) {
    if (seq !== latestFetchSeq) return;
    errorText.value = err instanceof Error ? err.message : "读取全家足迹失败";
  } finally {
    if (seq === latestFetchSeq) loading.value = false;
  }
}

watch([page, pageSize], () => fetchFootprints(false));
watch([filterAgent, filterCategory, filterRange, includeUnlinked], () => fetchFootprints(true));
watch(() => props.refreshToken, () => fetchFootprints(false));
watch(
  () => props.focusSearchToken,
  (val) => {
    if (val) nextTick(() => searchInputRef.value?.focus());
  },
);

onMounted(() => {
  fetchFootprints(true);
  if (props.focusSearchToken) {
    nextTick(() => searchInputRef.value?.focus());
  }
});
</script>

<template>
  <section class="fp-panel">
    <!-- 岁月画卷舞台顶栏 -->
    <div class="fp-stage-head">
      <div class="fp-stage-title-wrap">
        <span class="fp-stage-orb" aria-hidden="true">
          <span class="material-symbols-outlined">auto_stories</span>
        </span>
        <div>
          <h2 class="fp-stage-title">全家岁月画卷</h2>
          <p class="fp-stage-sub">按日汇聚成员自主生活与真实调用足迹，支持双向反查行为来源</p>
        </div>
      </div>
      <button type="button" class="back-star-btn" @click="emit('back-to-star')">
        <span class="material-symbols-outlined mini-icon" aria-hidden="true">arrow_back</span>
        返回心域星图
      </button>
    </div>

    <!-- 双轨微光额度刻度条 -->
    <div v-if="todaySummary" class="quota-ribbon">
      <div
        class="gauge-card gauge-gold"
        title="全家共享每日主动联系占用上限（计入预占/已发/模拟/结果未知），不等于今日实际收到的消息数"
      >
        <div class="gauge-top">
          <span class="gauge-label">
            <span class="material-symbols-outlined gauge-icon" aria-hidden="true">mark_chat_unread</span>
            {{ todaySummary.proactiveQuota.label }}
          </span>
          <strong class="gauge-ratio">
            {{ todaySummary.proactiveQuota.used }}<span> / {{ todaySummary.proactiveQuota.max }}</span>
          </strong>
        </div>
        <div class="gauge-track">
          <div class="gauge-fill fill-gold" :style="{ width: `${proactivePct}%` }" />
        </div>
        <div class="gauge-chips">
          <span>调度 {{ todaySummary.proactiveQuota.scheduledCount }}</span>
          <span>确认建话题 {{ todaySummary.proactiveQuota.confirmedCreatedCount }}</span>
          <span>明确跳过 {{ todaySummary.proactiveQuota.explicitSkippedCount }}</span>
          <span v-if="todaySummary.proactiveQuota.noDeliveryDetectedCount > 0">
            未检出投递 {{ todaySummary.proactiveQuota.noDeliveryDetectedCount }}
          </span>
          <span v-if="todaySummary.proactiveQuota.evidenceUnavailableCount > 0" class="warn">
            取证不足 {{ todaySummary.proactiveQuota.evidenceUnavailableCount }}
          </span>
          <span v-if="todaySummary.proactiveQuota.unknownCount > 0" class="warn">
            结果未知 {{ todaySummary.proactiveQuota.unknownCount }}
          </span>
          <span v-if="todaySummary.proactiveQuota.failedCount > 0" class="err">
            失败 {{ todaySummary.proactiveQuota.failedCount }}
          </span>
        </div>
        <div v-if="visibleProactiveContacts.length > 0" class="proactive-who-list">
          <div v-for="c in visibleProactiveContacts" :key="c.id" class="proactive-who-item">
            <button type="button" class="agent-chip" @click="emit('select-agent', c.agentId)">
              {{ c.agentId }}
            </button>
            <span class="who-time">{{ formatHM(c.sentAt || c.createdAt) }}</span>
            <span class="who-kind" :class="c.status === 'sent' ? 'kind-sent' : 'kind-warn'">
              {{ c.status === "sent" ? c.kindLabel : (PROACTIVE_STATUS_LABELS[c.status] || c.status) }}
            </span>
            <span class="who-topic" :title="c.topicName || c.summary">
              {{ c.topicName ? `《${c.topicName}》` : (c.summary || "已创建新话题") }}
            </span>
          </div>
        </div>
        <div v-if="todaySummary.proactiveQuota.unlinkedCandidates.length > 0" class="cand-alert">
          <span class="material-symbols-outlined cand-icon" aria-hidden="true">warning</span>
          <strong>{{ todaySummary.proactiveQuota.unlinkedCandidates.length }} 条未归属成功话题候选：</strong>
          <span
            v-for="c in todaySummary.proactiveQuota.unlinkedCandidates"
            :key="c.id"
            class="cand-chip"
          >
            {{ c.agentId }} · {{ formatShortTime(c.createdAt) }}
            <span v-if="c.candidateTopicId">({{ c.candidateTopicId }})</span>
          </span>
        </div>
      </div>

      <div
        class="gauge-card gauge-indigo"
        title="仅计自动保底与待续唤醒；自主记录不消耗自动额度，休息也会使用一次自动机会"
      >
        <div class="gauge-top">
          <span class="gauge-label">
            <span class="material-symbols-outlined gauge-icon" aria-hidden="true">auto_awesome</span>
            {{ todaySummary.leisureQuota.label }}
          </span>
          <strong class="gauge-ratio">
            {{ todaySummary.leisureQuota.used }}<span> / {{ todaySummary.leisureQuota.max }}</span>
          </strong>
        </div>
        <div class="gauge-track">
          <div class="gauge-fill fill-indigo" :style="{ width: `${leisurePct}%` }" />
        </div>
        <div class="gauge-chips">
          <span>自动唤醒 {{ todaySummary.leisureQuota.autoRunCount }}</span>
          <span>探索/创作 {{ todaySummary.leisureQuota.completedCount }}</span>
          <span>活动后休息 {{ todaySummary.leisureQuota.restAfterActivityCount }}</span>
          <span>明确休息 {{ todaySummary.leisureQuota.explicitRestCount }}</span>
          <span>自主记录 {{ todaySummary.leisureQuota.autonomousRecordCount }}</span>
          <span v-if="todaySummary.leisureQuota.noDetectedActivityCount > 0">
            未检出活动 {{ todaySummary.leisureQuota.noDetectedActivityCount }}
          </span>
          <span v-if="todaySummary.leisureQuota.errorCount > 0" class="err">
            异常 {{ todaySummary.leisureQuota.errorCount }}
          </span>
        </div>
      </div>
    </div>

    <!-- 双向反查与筛选栏 -->
    <div class="fp-toolbar">
      <form class="fp-search" @submit.prevent="fetchFootprints(true)">
        <span class="material-symbols-outlined search-icon" aria-hidden="true">search</span>
        <input
          ref="searchInputRef"
          v-model="filterQuery"
          type="text"
          class="fp-input"
          placeholder="反查行为：如 超级骰子 / SuperDice / 音乐 / 搜索词 / 日记名"
        />
        <button type="submit" class="fp-btn primary">查找</button>
      </form>

      <select v-model="filterAgent" class="fp-select" aria-label="按成员筛选">
        <option value="">全部成员</option>
        <option v-for="a in agents" :key="a.name" :value="a.name">{{ a.name }}</option>
      </select>

      <select v-model="filterCategory" class="fp-select" aria-label="按行为类别筛选">
        <option v-for="c in CATEGORIES" :key="c.id" :value="c.id">{{ c.label }}</option>
      </select>

      <select v-model="filterRange" class="fp-select" aria-label="按日期范围筛选">
        <option value="today">今天</option>
        <option value="7d">近 7 天</option>
        <option value="all">全部留存</option>
      </select>

      <label class="fp-check">
        <input v-model="includeUnlinked" type="checkbox" />
        <span>含来源待核实</span>
      </label>
    </div>

    <div v-if="errorText" class="fp-err">{{ errorText }}</div>
    <div v-else-if="loading && !result" class="fp-empty">正在展开全家岁月画卷…</div>
    <template v-else-if="result">
      <div v-if="result.recordSourceStatus !== 'available'" class="source-warn">
        {{ result.recordSourceStatus === "disabled" ? "提示：宿主工具调用记录源未启用，以下仅展示插件本地留存的记录。" : "提示：宿主工具调用记录查询异常，当前结果可能不完整。" }}
      </div>

      <div v-if="result.items.length === 0 && result.unlinkedVisibleActions.length === 0" class="fp-empty">
        {{ emptyMessage }}
      </div>

      <!-- 岁月编年长卷 -->
      <div v-if="chronicleChapters.length > 0" class="chronicle-scroll">
        <section v-for="chapter in chronicleChapters" :key="chapter.key" class="chronicle-chapter">
          <div class="chapter-header">
            <span class="chapter-node" :class="{ 'node-today': chapter.isToday }" aria-hidden="true" />
            <h3 class="chapter-heading">{{ chapter.label }}</h3>
            <span class="chapter-count">{{ chapter.items.length }} 段经历</span>
          </div>
          <div class="chapter-items">
            <div v-for="item in chapter.items" :key="item.id" class="chronicle-entry">
              <span class="entry-dot" aria-hidden="true" />
              <TimeGrainExperienceCard
                :item="item"
                :show-agent="true"
                @select-agent="emit('select-agent', $event)"
              />
            </div>
          </div>
        </section>
      </div>

      <TimeGrainPagination
        v-if="result.total > 0"
        :total="result.total"
        v-model:page="page"
        v-model:page-size="pageSize"
        :size-options="[6, 12, 24]"
      />

      <!-- 折叠式「其他可见行为 · 来源待核实」玻璃抽屉 -->
      <div v-if="includeUnlinked && result.unlinkedVisibleActions.length > 0" class="unlinked-drawer">
        <button
          type="button"
          class="unlinked-toggle"
          :aria-expanded="effectiveUnlinkedOpen"
          @click="unlinkedExpanded = !effectiveUnlinkedOpen"
        >
          <span class="unlinked-toggle-left">
            <span class="material-symbols-outlined mini-icon" aria-hidden="true">help_outline</span>
            <strong>其他可见行为 · 来源待核实</strong>
            <span class="unlinked-count-badge">{{ result.unlinkedVisibleActions.length }}</span>
            <span class="muted">已记录署名，但尚未确认归属于哪次自主活动</span>
          </span>
          <span class="material-symbols-outlined chevron-icon" aria-hidden="true">
            {{ effectiveUnlinkedOpen ? "expand_less" : "expand_more" }}
          </span>
        </button>

        <div v-if="effectiveUnlinkedOpen" class="unlinked-list">
          <div v-for="(act, idx) in result.unlinkedVisibleActions" :key="act.recordId || idx" class="unlinked-row">
            <button
              type="button"
              class="agent-chip"
              :disabled="!act.actorId"
              @click="act.actorId && emit('select-agent', act.actorId)"
            >
              {{ act.actorId || "未知" }}
            </button>
            <span class="time-text">{{ act.startedAt ? new Date(act.startedAt).toLocaleString() : "时间未知" }}</span>
            <strong class="unlinked-summary">{{ act.summary }}</strong>
            <span class="tag-amber">{{ act.categoryLabel }}</span>
            <span class="tag-muted">{{ act.executionStatus }}</span>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.fp-panel {
  border: 1px solid color-mix(in srgb, var(--primary-text) 14%, var(--border-color));
  border-radius: 0.95rem;
  background: linear-gradient(
    180deg,
    color-mix(in srgb, #f59e0b 4%, var(--secondary-bg, transparent)) 0%,
    var(--secondary-bg, transparent) 22%
  );
  backdrop-filter: blur(14px);
  padding: 1.05rem 1.2rem;
  display: flex;
  flex-direction: column;
  gap: 0.95rem;
}

.fp-stage-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.8rem;
  flex-wrap: wrap;
}
.fp-stage-title-wrap { display: flex; align-items: center; gap: 0.7rem; }
.fp-stage-orb {
  width: 2.35rem;
  height: 2.35rem;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: color-mix(in srgb, #f59e0b 84%, var(--primary-text));
  background: radial-gradient(circle, rgba(245, 158, 11, 0.28), rgba(99, 102, 241, 0.08) 72%);
  border: 1px solid color-mix(in srgb, #f59e0b 32%, transparent);
}
.fp-stage-title { margin: 0; font-size: 1.08rem; font-weight: 700; color: var(--primary-text); }
.fp-stage-sub { margin: 0.1rem 0 0; font-size: 0.78rem; color: var(--secondary-text); }
.back-star-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  padding: 0.34rem 0.75rem;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, #f59e0b 34%, var(--border-color));
  background: color-mix(in srgb, #f59e0b 10%, transparent);
  color: var(--primary-text);
  font-size: 0.78rem;
  cursor: pointer;
  transition: background 0.18s ease, border-color 0.18s ease, transform 0.15s ease;
}
.back-star-btn:hover {
  background: color-mix(in srgb, #f59e0b 18%, transparent);
  border-color: color-mix(in srgb, #f59e0b 58%, var(--border-color));
  transform: translateX(-1px);
}

/* 双轨微光额度条 */
.quota-ribbon {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(19rem, 1fr));
  gap: 0.75rem;
}
.gauge-card {
  border: 1px solid color-mix(in srgb, var(--primary-text) 12%, var(--border-color));
  border-radius: 0.78rem;
  padding: 0.72rem 0.9rem;
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
  background: color-mix(in srgb, var(--surface-overlay-soft, transparent) 85%, transparent);
}
.gauge-gold {
  border-color: color-mix(in srgb, #f59e0b 26%, var(--border-color));
  background: linear-gradient(135deg, color-mix(in srgb, #f59e0b 7%, transparent), transparent 65%);
}
.gauge-indigo {
  border-color: color-mix(in srgb, #6366f1 28%, var(--border-color));
  background: linear-gradient(135deg, color-mix(in srgb, #6366f1 8%, transparent), transparent 65%);
}
.gauge-top { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
.gauge-label {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.81rem;
  font-weight: 600;
  color: var(--primary-text);
}
.gauge-icon { font-size: 1rem; opacity: 0.85; }
.gauge-gold .gauge-icon { color: #f59e0b; }
.gauge-indigo .gauge-icon { color: #818cf8; }
.gauge-ratio { font-size: 0.98rem; font-variant-numeric: tabular-nums; color: var(--primary-text); }
.gauge-ratio span { font-size: 0.78rem; font-weight: 500; color: var(--secondary-text); }
.gauge-track {
  height: 0.38rem;
  border-radius: 999px;
  background: color-mix(in srgb, var(--primary-text) 10%, transparent);
  overflow: hidden;
}
.gauge-fill { height: 100%; border-radius: 999px; transition: width 0.4s ease; }
.fill-gold {
  background: linear-gradient(90deg, #d97706, #fbbf24);
  box-shadow: 0 0 8px rgba(245, 158, 11, 0.45);
}
.fill-indigo {
  background: linear-gradient(90deg, #6366f1, #38bdf8);
  box-shadow: 0 0 8px rgba(99, 102, 241, 0.45);
}
.gauge-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.32rem 0.68rem;
  font-size: 0.73rem;
  color: var(--secondary-text);
}
.gauge-chips .warn { color: #d97706; font-weight: 600; }
.gauge-chips .err { color: #dc2626; font-weight: 600; }

.proactive-who-list {
  display: flex;
  flex-direction: column;
  gap: 0.28rem;
  margin-top: 0.12rem;
  padding-top: 0.36rem;
  border-top: 1px dashed color-mix(in srgb, #f59e0b 28%, transparent);
}
.proactive-who-item {
  display: flex;
  align-items: center;
  gap: 0.36rem;
  font-size: 0.75rem;
  min-width: 0;
  flex-wrap: wrap;
}
.who-time { font-size: 0.7rem; color: var(--secondary-text); font-variant-numeric: tabular-nums; flex-shrink: 0; }
.who-kind {
  font-size: 0.68rem;
  padding: 0.03rem 0.36rem;
  border-radius: 999px;
  flex-shrink: 0;
}
.kind-sent {
  background: color-mix(in srgb, #10b981 16%, transparent);
  color: color-mix(in srgb, #059669 85%, var(--primary-text));
}
.kind-warn {
  background: color-mix(in srgb, #f59e0b 18%, transparent);
  color: color-mix(in srgb, #d97706 85%, var(--primary-text));
}
.who-topic {
  color: var(--primary-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.cand-alert {
  margin-top: 0.1rem;
  padding: 0.36rem 0.56rem;
  border-radius: 0.5rem;
  background: color-mix(in srgb, #f59e0b 12%, transparent);
  border: 1px solid color-mix(in srgb, #f59e0b 28%, transparent);
  font-size: 0.73rem;
  display: flex;
  flex-wrap: wrap;
  gap: 0.32rem;
  align-items: center;
}
.cand-icon { font-size: 0.95rem; color: #f59e0b; }
.cand-chip {
  padding: 0.04rem 0.38rem;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, #f59e0b 38%, transparent);
  font-size: 0.71rem;
}

/* 反查工具栏 */
.fp-toolbar { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.fp-search {
  flex: 1;
  min-width: 15rem;
  display: flex;
  align-items: center;
  gap: 0.35rem;
  border: 1px solid color-mix(in srgb, var(--primary-text) 16%, var(--border-color));
  border-radius: 0.6rem;
  padding: 0.25rem 0.32rem 0.25rem 0.6rem;
  background: var(--input-bg, var(--surface-overlay-soft, transparent));
}
.fp-search:focus-within {
  border-color: color-mix(in srgb, #f59e0b 62%, var(--border-color));
  box-shadow: 0 0 0 2px color-mix(in srgb, #f59e0b 16%, transparent);
}
.search-icon { font-size: 1rem; color: var(--secondary-text); }
.fp-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--primary-text);
  font-size: 0.82rem;
  outline: none;
}
.fp-select {
  padding: 0.36rem 0.58rem;
  border-radius: 0.55rem;
  border: 1px solid color-mix(in srgb, var(--primary-text) 16%, var(--border-color));
  background: var(--input-bg, var(--surface-overlay-soft, transparent));
  color: var(--primary-text);
  font-size: 0.8rem;
}
.fp-btn {
  padding: 0.28rem 0.72rem;
  border-radius: 0.45rem;
  border: 1px solid transparent;
  font-size: 0.78rem;
  cursor: pointer;
}
.fp-btn.primary { background: linear-gradient(135deg, #d97706, #f59e0b); color: #fff; font-weight: 600; }
.fp-check { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.78rem; color: var(--secondary-text); cursor: pointer; }
.fp-empty { text-align: center; padding: 1.5rem 0.5rem; font-size: 0.85rem; color: var(--secondary-text); }
.fp-err { font-size: 0.8rem; color: #dc2626; }
.source-warn {
  padding: 0.45rem 0.65rem;
  border-radius: 0.5rem;
  background: color-mix(in srgb, #f59e0b 11%, transparent);
  font-size: 0.77rem;
  color: var(--primary-text);
}

/* 岁月编年长卷主轴 */
.chronicle-scroll {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 1.1rem;
  padding-left: 1.35rem;
}
.chronicle-scroll::before {
  content: "";
  position: absolute;
  left: 0.38rem;
  top: 0.5rem;
  bottom: 0.4rem;
  width: 2px;
  border-radius: 999px;
  background: linear-gradient(
    180deg,
    rgba(245, 158, 11, 0.72) 0%,
    rgba(99, 102, 241, 0.36) 72%,
    transparent 100%
  );
}
.chronicle-chapter {
  display: flex;
  flex-direction: column;
  gap: 0.58rem;
}
.chapter-header {
  position: relative;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding-bottom: 0.1rem;
}
.chapter-node {
  position: absolute;
  left: -1.24rem;
  width: 0.62rem;
  height: 0.62rem;
  border-radius: 2px;
  transform: rotate(45deg);
  background: #818cf8;
  box-shadow: 0 0 8px rgba(129, 140, 248, 0.55);
}
.chapter-node.node-today {
  background: #f59e0b;
  box-shadow: 0 0 10px rgba(245, 158, 11, 0.75);
}
.chapter-heading {
  margin: 0;
  font-size: 0.88rem;
  font-weight: 700;
  color: var(--primary-text);
  letter-spacing: 0.02em;
}
.chapter-count {
  font-size: 0.71rem;
  padding: 0.06rem 0.45rem;
  border-radius: 999px;
  background: color-mix(in srgb, var(--primary-text) 7%, transparent);
  color: var(--secondary-text);
}
.chapter-items {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}
.chronicle-entry {
  position: relative;
}
.entry-dot {
  position: absolute;
  left: -1.11rem;
  top: 1.05rem;
  width: 0.36rem;
  height: 0.36rem;
  border-radius: 999px;
  background: color-mix(in srgb, #f59e0b 65%, var(--border-color));
  border: 1px solid var(--secondary-bg, transparent);
}

/* 折叠式待核实行为抽屉 */
.unlinked-drawer {
  border: 1px solid color-mix(in srgb, var(--primary-text) 12%, var(--border-color));
  border-radius: 0.75rem;
  background: color-mix(in srgb, var(--primary-text) 3%, transparent);
  overflow: hidden;
}
.unlinked-toggle {
  width: 100%;
  border: none;
  background: transparent;
  padding: 0.62rem 0.85rem;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.6rem;
  cursor: pointer;
  color: var(--primary-text);
  text-align: left;
  transition: background 0.16s ease;
}
.unlinked-toggle:hover {
  background: color-mix(in srgb, var(--primary-text) 4%, transparent);
}
.unlinked-toggle-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.38rem;
  font-size: 0.8rem;
}
.unlinked-count-badge {
  font-size: 0.71rem;
  padding: 0.04rem 0.44rem;
  border-radius: 999px;
  background: color-mix(in srgb, #f59e0b 18%, transparent);
  color: color-mix(in srgb, #d97706 82%, var(--primary-text));
  font-weight: 600;
}
.mini-icon { font-size: 0.96rem; color: #d97706; }
.chevron-icon { font-size: 1.15rem; color: var(--secondary-text); flex-shrink: 0; }
.muted, .time-text { font-size: 0.73rem; color: var(--secondary-text); }
.unlinked-list {
  padding: 0.35rem 0.85rem 0.75rem;
  border-top: 1px dashed color-mix(in srgb, var(--primary-text) 12%, var(--border-color));
  display: flex;
  flex-direction: column;
  gap: 0.36rem;
}
.unlinked-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.42rem;
  padding: 0.4rem 0.58rem;
  border-radius: 0.5rem;
  background: color-mix(in srgb, var(--primary-text) 4%, transparent);
  font-size: 0.78rem;
}
.agent-chip {
  border: 1px solid color-mix(in srgb, #f59e0b 40%, var(--border-color));
  background: color-mix(in srgb, #f59e0b 12%, transparent);
  color: var(--primary-text);
  border-radius: 999px;
  padding: 0.06rem 0.48rem;
  font-size: 0.74rem;
  font-weight: 600;
  cursor: pointer;
}
.agent-chip:disabled { opacity: 0.55; cursor: default; }
.unlinked-summary { font-weight: 500; color: var(--primary-text); }
.tag-amber, .tag-muted {
  font-size: 0.7rem;
  padding: 0.04rem 0.38rem;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--primary-text) 14%, var(--border-color));
}
.tag-amber { background: color-mix(in srgb, #f59e0b 13%, transparent); }
</style>
