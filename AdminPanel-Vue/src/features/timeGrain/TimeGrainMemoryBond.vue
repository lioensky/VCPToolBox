<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import UiButton from "@/components/ui/UiButton.vue";
import TimeGrainPagination from "./TimeGrainPagination.vue";
import {
  timeGrainApi,
  type AgentDetailResponse,
  type ExperienceAuditCleanupCandidate,
  type ExperienceAuditConsolidationGroup,
  type ExperienceAuditPreviewResponse,
  type SoulFactRow,
} from "@/api/timeGrain";
import {
  CATEGORY_LABELS,
  CATEGORY_META,
  formatTime,
  isFactCurrentlyActive,
  milestoneCountdown,
  splitMilestoneDate,
  STATUS_LABELS,
  THREAD_KIND_LABELS,
  THREAD_KIND_META,
} from "./timeGrainShared";

const props = defineProps<{
  detail: AgentDetailResponse;
  busy: boolean;
  focusSection?: "" | "facts" | "experiences" | "threads";
  viewMode?: "all" | "cognition" | "habits" | "threads" | "milestones";
}>();

const activeMode = computed(() => props.viewMode || "all");

const emit = defineEmits<{
  (e: "action", payload: { fn: () => Promise<unknown>; okMsg: string }): void;
  (e: "error", msg: string): void;
}>();

const section = ref<"all" | "facts" | "experiences" | "threads">(props.focusSection || "all");
const factOpen = ref(false);
const expOpen = ref(false);
const threadOpen = ref(false);
const milestoneOpen = ref(false);

const factSearch = ref("");
const factFilter = ref<"all" | "preference" | "fact" | "temp" | "ops">("all");
const showInactiveFacts = ref(false);
const expFilter = ref<"active" | "trial" | "all" | "retired">("active");
const threadFilter = ref<"all" | "open" | "closed">("open");
const auditPreview = ref<ExperienceAuditPreviewResponse | null>(null);
const auditLoading = ref(false);

const factForm = reactive({
  category: "preference",
  key: "",
  value: "",
  scope: "global",
  mode: "auto" as "auto" | "append" | "replace",
  temporaryHours: "",
  protected: false,
});
const expForm = reactive({ scene: "casual", triggerCue: "", guidance: "" });
const threadForm = reactive({ title: "", summary: "", kind: "follow_up", followUpAfterHours: "" });
const milestoneForm = reactive({ title: "", eventDate: "", note: "", annual: false, remindBeforeDays: 3 });

const pagers = reactive({
  facts: { page: 1, pageSize: 10 },
  experiences: { page: 1, pageSize: 8 },
  threads: { page: 1, pageSize: 8 },
  milestones: { page: 1, pageSize: 6 },
});

watch(() => props.focusSection, (val) => {
  if (val) section.value = val;
});

watch(() => props.detail.agentId, () => {
  auditPreview.value = null;
  factOpen.value = false;
  expOpen.value = false;
  threadOpen.value = false;
  milestoneOpen.value = false;
});

const factsSummary = computed(() => {
  const now = Date.now();
  const active = (props.detail.facts ?? []).filter((f) => isFactCurrentlyActive(f, now));
  const opsCount = active.filter((f) => Boolean(f.isOperationalLog) || f.scope === "technical").length;
  return {
    activeCount: active.length,
    prefCount: active.filter((f) => f.category === "preference" && !f.isOperationalLog && f.scope !== "technical").length,
    factCount: active.filter((f) => (f.category === "fact" || f.category === "relationship" || f.category === "core_identity") && !f.isOperationalLog && f.scope !== "technical").length,
    tempCount: active.filter((f) => f.valid_until !== null).length,
    opsCount,
  };
});

const filteredFacts = computed(() => {
  const now = Date.now();
  const rows = props.detail.facts ?? [];
  const q = factSearch.value.trim().toLowerCase();
  return rows.filter((f) => {
    if (!showInactiveFacts.value && !isFactCurrentlyActive(f, now)) return false;
    const isOps = Boolean(f.isOperationalLog) || f.scope === "technical";
    if (factFilter.value === "preference" && !(f.category === "preference" && !isOps)) return false;
    if (factFilter.value === "fact" && !((f.category === "fact" || f.category === "relationship" || f.category === "core_identity") && !isOps)) return false;
    if (factFilter.value === "temp" && f.valid_until === null) return false;
    if (factFilter.value === "ops" && !isOps) return false;
    if (!q) return true;
    return `${f.key} ${f.value} ${f.category} ${f.scope} ${f.domainLabel || ""}`.toLowerCase().includes(q);
  });
});

const pagedFacts = computed(() => {
  const start = (Math.max(1, pagers.facts.page) - 1) * pagers.facts.pageSize;
  return filteredFacts.value.slice(start, start + pagers.facts.pageSize);
});

const expCounts = computed(() => {
  const rows = props.detail.experiences ?? [];
  return {
    active: rows.filter((e) => e.status === "active").length,
    trial: rows.filter((e) => e.status === "trial").length,
    retired: rows.filter((e) => e.status === "retired").length,
    total: rows.length,
  };
});

const filteredExps = computed(() =>
  (props.detail.experiences ?? []).filter((e) => expFilter.value === "all" || e.status === expFilter.value),
);

const pagedExps = computed(() => {
  const start = (Math.max(1, pagers.experiences.page) - 1) * pagers.experiences.pageSize;
  return filteredExps.value.slice(start, start + pagers.experiences.pageSize);
});

const threadCounts = computed(() => {
  const rows = props.detail.threads ?? [];
  const open = rows.filter((t) => t.status === "open" || t.status === "deferred").length;
  return { all: rows.length, open, closed: rows.length - open };
});

const filteredThreads = computed(() =>
  (props.detail.threads ?? []).filter((t) => {
    if (threadFilter.value === "open") return t.status === "open" || t.status === "deferred";
    if (threadFilter.value === "closed") return t.status !== "open" && t.status !== "deferred";
    return true;
  }),
);

const pagedThreads = computed(() => {
  const start = (Math.max(1, pagers.threads.page) - 1) * pagers.threads.pageSize;
  return filteredThreads.value.slice(start, start + pagers.threads.pageSize);
});

const pagedMilestones = computed(() => {
  const start = (Math.max(1, pagers.milestones.page) - 1) * pagers.milestones.pageSize;
  return (props.detail.milestones ?? []).slice(start, start + pagers.milestones.pageSize);
});

function submitFact() {
  if (!factForm.key.trim() || !factForm.value.trim()) return;
  const rawHours = String(factForm.temporaryHours ?? "").trim();
  let temporaryHours: number | null = null;
  if (rawHours !== "") {
    const parsed = Number(rawHours);
    if (!Number.isFinite(parsed) || parsed < 0.25 || parsed > 8760) {
      emit("error", "临时有效时长须在 0.25～8760 小时之间");
      return;
    }
    temporaryHours = parsed;
  }
  const payload = {
    category: factForm.category,
    key: factForm.key.trim(),
    value: factForm.value.trim(),
    scope: factForm.scope,
    mode: factForm.mode,
    temporaryHours,
    protected: factForm.protected,
  };
  emit("action", {
    fn: async () => {
      await timeGrainApi.saveFact(props.detail.agentId, payload);
      factForm.key = "";
      factForm.value = "";
      factForm.temporaryHours = "";
      factForm.protected = false;
      factOpen.value = false;
    },
    okMsg: "已更新认知",
  });
}

function confirmHardDeleteFact(f: SoulFactRow) {
  const msg = f.protected === 1 || f.category === "core_identity"
    ? `「${f.key}」是受保护核心认知，确定彻底删除吗？`
    : `确定彻底删除「${f.key}」这条记录吗？`;
  if (!window.confirm(msg)) return;
  emit("action", {
    fn: () => timeGrainApi.deleteFact(props.detail.agentId, f.id, true),
    okMsg: "已彻底删除",
  });
}

function submitExp() {
  if (!expForm.guidance.trim()) return;
  const payload = { ...expForm, status: "trial" };
  emit("action", {
    fn: async () => {
      await timeGrainApi.addExperience(props.detail.agentId, payload);
      expForm.triggerCue = "";
      expForm.guidance = "";
      expOpen.value = false;
    },
    okMsg: "已添加习惯经验",
  });
}

async function loadAuditPreview() {
  auditLoading.value = true;
  try {
    auditPreview.value = await timeGrainApi.getExperienceAuditPreview(props.detail.agentId);
  } catch (err) {
    emit("error", err instanceof Error ? err.message : "无法生成历史经验体检预览");
  } finally {
    auditLoading.value = false;
  }
}

function applyCleanup(cand: ExperienceAuditCleanupCandidate) {
  emit("action", {
    fn: async () => {
      await timeGrainApi.applyExperienceAudit(props.detail.agentId, {
        kind: "retire_operational",
        id: cand.id,
        note: "历史经验整理：归档技术操作流水（可随时恢复）",
      });
      auditPreview.value = await timeGrainApi.getExperienceAuditPreview(props.detail.agentId);
    },
    okMsg: "已归档该条流水",
  });
}

function applyGroup(g: ExperienceAuditConsolidationGroup) {
  emit("action", {
    fn: async () => {
      await timeGrainApi.applyExperienceAudit(props.detail.agentId, {
        kind: "consolidate_group",
        keepId: g.keepId,
        memberIds: g.memberIds,
        candidateGuidance: g.candidateGuidance,
        candidateTriggerCue: g.candidateTriggerCue,
      });
      auditPreview.value = await timeGrainApi.getExperienceAuditPreview(props.detail.agentId);
    },
    okMsg: "已归纳相近原则",
  });
}

function submitThread() {
  if (!threadForm.title.trim()) return;
  const hours = threadForm.followUpAfterHours ? Number(threadForm.followUpAfterHours) : undefined;
  const payload = {
    title: threadForm.title.trim(),
    summary: threadForm.summary.trim(),
    kind: threadForm.kind,
    followUpAfterHours: Number.isFinite(hours) ? hours : undefined,
  };
  emit("action", {
    fn: async () => {
      await timeGrainApi.addThread(props.detail.agentId, payload);
      threadForm.title = "";
      threadForm.summary = "";
      threadForm.followUpAfterHours = "";
      threadOpen.value = false;
    },
    okMsg: "已记下事项",
  });
}

function submitMilestone() {
  if (!milestoneForm.title.trim() || !milestoneForm.eventDate) return;
  const payload = { ...milestoneForm };
  emit("action", {
    fn: async () => {
      await timeGrainApi.addMilestone(props.detail.agentId, payload);
      milestoneForm.title = "";
      milestoneForm.eventDate = "";
      milestoneForm.note = "";
      milestoneForm.annual = false;
      milestoneOpen.value = false;
    },
    okMsg: "已添加纪念点",
  });
}
</script>

<template>
  <div class="tg-stack">
    <div v-if="activeMode === 'all'" class="tg-sec-head">
      <div class="tg-filter-chips">
        <button type="button" class="tg-chip-btn" :class="{ active: section === 'all' }" @click="section = 'all'">全部印记</button>
        <button type="button" class="tg-chip-btn" :class="{ active: section === 'facts' }" @click="section = 'facts'">她眼中的主人 ({{ factsSummary.activeCount }})</button>
        <button type="button" class="tg-chip-btn" :class="{ active: section === 'experiences' }" @click="section = 'experiences'">习惯星阶 ({{ expCounts.total }})</button>
        <button type="button" class="tg-chip-btn" :class="{ active: section === 'threads' }" @click="section = 'threads'">惦记与纪念日 ({{ threadCounts.open }}/{{ detail.milestones.length }})</button>
      </div>
    </div>

    <!-- 1. 她眼中的主人 -->
    <section v-show="activeMode === 'cognition' || (activeMode === 'all' && (section === 'all' || section === 'facts'))" class="tg-subcard">
      <div class="tg-sec-head">
        <h3 class="tg-sec-title">
          <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">psychology</span>
          她眼中的主人（{{ filteredFacts.length }}）
        </h3>
        <div class="tg-row-actions">
          <input v-model="factSearch" placeholder="搜索认知…" class="tg-input tg-input-mid" />
          <label class="tg-inline-label"><input v-model="showInactiveFacts" type="checkbox" /> 含历史</label>
          <button type="button" class="tg-chip-btn" :class="{ active: factOpen }" @click="factOpen = !factOpen">{{ factOpen ? "收起" : "+ 记一笔" }}</button>
        </div>
      </div>

      <div v-if="factOpen" class="tg-composer">
        <div class="tg-form-row">
          <select v-model="factForm.category" class="tg-select">
            <option value="preference">偏好</option>
            <option value="fact">事实</option>
            <option value="relationship">关系</option>
          </select>
          <input v-model="factForm.key" placeholder="键名" class="tg-input tg-input-mid" />
          <input v-model="factForm.value" placeholder="内容" class="tg-input grow" />
          <select v-model="factForm.scope" class="tg-select">
            <option value="global">全局通用</option>
            <option value="casual">日常闲聊</option>
            <option value="technical">工作/技术</option>
          </select>
          <select v-model="factForm.mode" class="tg-select">
            <option value="auto">自动</option>
            <option value="append">并存追加</option>
            <option value="replace">覆盖同键</option>
          </select>
          <input v-model="factForm.temporaryHours" type="number" placeholder="临时h" class="tg-input tg-input-mini" />
          <label class="tg-inline-label"><input v-model="factForm.protected" type="checkbox" /> 保护</label>
          <UiButton variant="primary" :disabled="busy" @click="submitFact">保存</UiButton>
        </div>
      </div>

      <div class="tg-filter-chips">
        <button type="button" class="tg-chip-btn" :class="{ active: factFilter === 'all' }" @click="factFilter = 'all'">全部 ({{ factsSummary.activeCount }})</button>
        <button type="button" class="tg-chip-btn" :class="{ active: factFilter === 'preference' }" @click="factFilter = 'preference'">偏好 ({{ factsSummary.prefCount }})</button>
        <button type="button" class="tg-chip-btn" :class="{ active: factFilter === 'fact' }" @click="factFilter = 'fact'">事实与关系 ({{ factsSummary.factCount }})</button>
        <button type="button" class="tg-chip-btn" :class="{ active: factFilter === 'temp' }" @click="factFilter = 'temp'">临时 ({{ factsSummary.tempCount }})</button>
        <button type="button" class="tg-chip-btn" :class="{ active: factFilter === 'ops' }" @click="factFilter = 'ops'">技术/流水 ({{ factsSummary.opsCount }})</button>
      </div>

      <div v-if="filteredFacts.length === 0" class="tg-zen-empty">暂无匹配认知</div>
      <div v-for="f in pagedFacts" :key="f.id" class="tg-row-item" :class="!isFactCurrentlyActive(f) ? 'muted-row' : (f.protected === 1 ? 'accent-amber' : 'accent-indigo')">
        <div class="tg-row-main">
          <div class="tg-row-title-line">
            <span class="tg-pill" :class="CATEGORY_META[f.category]?.tone || 'pill-accent'">{{ CATEGORY_LABELS[f.category] || f.category }}</span>
            <span v-if="f.protected === 1" class="tg-pill pill-amber">受保护</span>
            <span v-if="f.valid_until" class="tg-pill pill-amber">{{ isFactCurrentlyActive(f) ? `至 ${formatTime(f.valid_until)}` : `已于 ${formatTime(f.valid_until)} 过期` }}</span>
            <strong>{{ f.key }}</strong>
          </div>
          <p class="tg-row-desc">{{ f.value }} <span class="tg-muted">（{{ f.scope }} · {{ f.status === 'active' && !isFactCurrentlyActive(f) ? '已过期' : (STATUS_LABELS[f.status] || f.status) }}）</span></p>
        </div>
        <div class="tg-row-actions">
          <UiButton v-if="isFactCurrentlyActive(f)" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.deleteFact(detail.agentId, f.id, false), okMsg: '已撤销' })">撤销</UiButton>
          <UiButton variant="outline" :disabled="busy" @click="confirmHardDeleteFact(f)">删除</UiButton>
        </div>
      </div>
      <TimeGrainPagination :total="filteredFacts.length" v-model:page="pagers.facts.page" v-model:page-size="pagers.facts.pageSize" :size-options="[10, 20, 50]" />
    </section>

    <!-- 2. 习惯星阶 -->
    <section v-show="activeMode === 'habits' || (activeMode === 'all' && (section === 'all' || section === 'experiences'))" class="tg-subcard">
      <div class="tg-sec-head">
        <h3 class="tg-sec-title">
          <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">auto_fix_high</span>
          沉淀习惯星阶（{{ filteredExps.length }}/{{ expCounts.total }}）
        </h3>
        <div class="tg-filter-chips">
          <button type="button" class="tg-chip-btn" :class="{ active: expFilter === 'active' }" @click="expFilter = 'active'">成熟 ({{ expCounts.active }})</button>
          <button type="button" class="tg-chip-btn" :class="{ active: expFilter === 'trial' }" @click="expFilter = 'trial'">形成中 ({{ expCounts.trial }})</button>
          <button type="button" class="tg-chip-btn" :class="{ active: expFilter === 'all' }" @click="expFilter = 'all'">全部</button>
          <button type="button" class="tg-chip-btn" :class="{ active: expFilter === 'retired' }" @click="expFilter = 'retired'">已撤回 ({{ expCounts.retired }})</button>
          <UiButton variant="outline" :loading="auditLoading" @click="loadAuditPreview">体检预览</UiButton>
          <button type="button" class="tg-chip-btn" :class="{ active: expOpen }" @click="expOpen = !expOpen">{{ expOpen ? "收起" : "+ 记一笔" }}</button>
        </div>
      </div>

      <div v-if="auditPreview" class="tg-composer">
        <div class="tg-sec-head">
          <span class="tg-muted">只读体检：流水 {{ auditPreview.counts.cleanupCandidates }} · 可归纳 {{ auditPreview.counts.consolidationGroups }} 组 · 冲突 {{ auditPreview.counts.potentialConflicts }}</span>
          <button type="button" class="tg-link-btn" @click="auditPreview = null">收起预览</button>
        </div>
        <div v-for="cand in auditPreview.cleanupCandidates.slice(0, 6)" :key="cand.id" class="tg-row-item">
          <div class="tg-row-main"><strong>{{ cand.guidance }}</strong></div>
          <UiButton variant="outline" :disabled="busy" @click="applyCleanup(cand)">归档</UiButton>
        </div>
        <div v-for="g in auditPreview.consolidationGroups.slice(0, 4)" :key="g.keepId" class="tg-row-item">
          <div class="tg-row-main"><strong>{{ g.candidateGuidance }}</strong><span class="tg-muted">归并 {{ g.members.length - 1 }} 条</span></div>
          <UiButton variant="outline" :disabled="busy" @click="applyGroup(g)">归纳</UiButton>
        </div>
      </div>

      <div v-if="expOpen" class="tg-composer">
        <div class="tg-form-row">
          <select v-model="expForm.scene" class="tg-select">
            <option value="casual">日常闲聊</option>
            <option value="technical">工作/技术</option>
            <option value="global">通用</option>
          </select>
          <input v-model="expForm.triggerCue" placeholder="触发情境" class="tg-input tg-input-mid" />
          <input v-model="expForm.guidance" placeholder="长期相处原则" class="tg-input grow" />
          <UiButton variant="primary" :disabled="busy" @click="submitExp">添加</UiButton>
        </div>
      </div>

      <div v-if="filteredExps.length === 0" class="tg-zen-empty">当前筛选下暂无经验记录</div>
      <div v-for="e in pagedExps" :key="e.id" class="tg-row-item" :class="e.status === 'retired' ? 'muted-row' : (e.status === 'active' ? 'accent-emerald' : 'accent-amber')">
        <div class="tg-row-main">
          <div class="tg-row-title-line">
            <span class="tg-pill" :class="e.status === 'active' ? 'pill-green' : e.status === 'trial' ? 'pill-amber' : ''">{{ STATUS_LABELS[e.status] || e.status }}</span>
            <span class="tg-pill">{{ e.scene }}</span>
            <span class="tg-pill pill-indigo">印证 {{ e.support_count }} 次</span>
          </div>
          <p class="tg-row-desc"><strong v-if="e.trigger_cue">{{ e.trigger_cue }}时：</strong>{{ e.behavior_guidance }}</p>
        </div>
        <div class="tg-row-actions">
          <UiButton v-if="e.status === 'trial'" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.updateExperience(detail.agentId, e.id, 'promote'), okMsg: '已升格生效' })">升格</UiButton>
          <UiButton v-if="e.status !== 'retired'" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.updateExperience(detail.agentId, e.id, 'retire'), okMsg: '已撤回经验' })">撤回</UiButton>
          <UiButton v-if="e.status === 'retired'" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.updateExperience(detail.agentId, e.id, 'restore'), okMsg: '已恢复经验' })">恢复</UiButton>
          <UiButton variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.deleteExperience(detail.agentId, e.id), okMsg: '已删除' })">删除</UiButton>
        </div>
      </div>
      <TimeGrainPagination :total="filteredExps.length" v-model:page="pagers.experiences.page" v-model:page-size="pagers.experiences.pageSize" :size-options="[8, 16, 40]" />
    </section>

    <!-- 3. 惦记与约定 -->
    <section v-show="activeMode === 'threads' || (activeMode === 'all' && (section === 'all' || section === 'threads'))" class="tg-subcard">
      <div class="tg-sec-head">
        <h3 class="tg-sec-title">
          <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">bookmark_heart</span>
          惦记与约定（{{ filteredThreads.length }}/{{ threadCounts.all }}）
        </h3>
        <div class="tg-filter-chips">
          <button type="button" class="tg-chip-btn" :class="{ active: threadFilter === 'open' }" @click="threadFilter = 'open'">进行中 ({{ threadCounts.open }})</button>
          <button type="button" class="tg-chip-btn" :class="{ active: threadFilter === 'closed' }" @click="threadFilter = 'closed'">已了结 ({{ threadCounts.closed }})</button>
          <button type="button" class="tg-chip-btn" :class="{ active: threadFilter === 'all' }" @click="threadFilter = 'all'">全部</button>
          <button type="button" class="tg-chip-btn" :class="{ active: threadOpen }" @click="threadOpen = !threadOpen">{{ threadOpen ? "收起" : "+ 记惦记" }}</button>
        </div>
      </div>

      <div v-if="threadOpen" class="tg-composer">
        <div class="tg-form-row">
          <input v-model="threadForm.title" placeholder="事项标题" class="tg-input" />
          <input v-model="threadForm.summary" placeholder="简要说明" class="tg-input grow" />
          <select v-model="threadForm.kind" class="tg-select">
            <option value="follow_up">惦记</option>
            <option value="agreement">约定</option>
            <option value="shared_event">共同经历</option>
            <option value="curiosity">好奇</option>
          </select>
          <input v-model="threadForm.followUpAfterHours" type="number" placeholder="几h后回响" class="tg-input tg-input-mini" />
          <UiButton variant="primary" :disabled="busy" @click="submitThread">记下</UiButton>
        </div>
      </div>

      <div v-if="filteredThreads.length === 0" class="tg-zen-empty">当前筛选下没有挂着的事项</div>
      <div v-for="t in pagedThreads" :key="t.id" class="tg-row-item" :class="t.status === 'open' ? 'accent-amber' : 'muted-row'">
        <div class="tg-tl-icon" :class="THREAD_KIND_META[t.kind]?.cls || 'rtl-idle'">
          <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">{{ THREAD_KIND_META[t.kind]?.icon || "bookmark_heart" }}</span>
        </div>
        <div class="tg-row-main">
          <div class="tg-row-title-line">
            <span class="tg-pill">{{ THREAD_KIND_LABELS[t.kind] || t.kind }}</span>
            <span class="tg-pill">{{ STATUS_LABELS[t.status] || t.status }}</span>
            <strong>{{ t.title }}</strong>
          </div>
          <p class="tg-row-desc">{{ t.summary || "（无补充说明）" }}</p>
        </div>
        <div class="tg-row-actions">
          <UiButton v-if="t.status === 'open'" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.updateThreadStatus(detail.agentId, t.id, 'resolved'), okMsg: '已解决，牵挂已联动松开' })">已解决</UiButton>
          <UiButton v-if="t.status === 'open'" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.updateThreadStatus(detail.agentId, t.id, 'no_follow_up'), okMsg: '已设为不再追问' })">别再问</UiButton>
          <UiButton variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.deleteThread(detail.agentId, t.id), okMsg: '已删除事项' })">删除</UiButton>
        </div>
      </div>
      <TimeGrainPagination :total="filteredThreads.length" v-model:page="pagers.threads.page" v-model:page-size="pagers.threads.pageSize" :size-options="[8, 16, 40]" />

    </section>

    <!-- 4. 重要日子独立管理；组合视图仍可在惦记分类一并查阅。 -->
    <section v-show="activeMode === 'milestones' || (activeMode === 'all' && (section === 'all' || section === 'threads'))" class="tg-subcard">
      <div class="tg-sec-head">
        <h3 class="tg-sec-title">
          <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">celebration</span>
          纪念日（{{ detail.milestones.length }}）
        </h3>
        <button type="button" class="tg-chip-btn" :class="{ active: milestoneOpen }" @click="milestoneOpen = !milestoneOpen">{{ milestoneOpen ? '收起' : '+ 记纪念日' }}</button>
      </div>
      <div v-if="milestoneOpen" class="tg-composer">
        <div class="tg-form-row">
          <input v-model="milestoneForm.title" placeholder="纪念点名称" class="tg-input" />
          <input v-model="milestoneForm.eventDate" type="date" aria-label="纪念日期" class="tg-input" />
          <input v-model="milestoneForm.note" placeholder="想提醒的一句话" class="tg-input grow" />
          <label class="tg-inline-label"><input v-model="milestoneForm.annual" type="checkbox" /> 每年</label>
          <UiButton variant="primary" :disabled="busy" @click="submitMilestone">添加</UiButton>
        </div>
      </div>
      <div v-if="!detail.milestones.length" class="tg-zen-empty">还没有记下重要的日子</div>
      <div v-for="m in pagedMilestones" :key="m.id" class="tg-row-item accent-rose">
        <div class="mb-cal">
          <span class="mb-cal-m">{{ splitMilestoneDate(m.event_date).month }}</span>
          <strong class="mb-cal-d">{{ splitMilestoneDate(m.event_date).day }}</strong>
        </div>
        <div class="tg-row-main">
          <div class="tg-row-title-line">
            <strong>{{ m.title }}</strong>
            <span class="tg-pill">{{ m.event_date }}</span>
            <span v-if="milestoneCountdown(m)" class="tg-pill" :class="milestoneCountdown(m)!.tone">{{ milestoneCountdown(m)!.text }}</span>
            <span v-if="m.annual === 1" class="tg-pill pill-indigo">每年</span>
          </div>
          <p v-if="m.note" class="tg-row-desc">{{ m.note }}</p>
        </div>
        <UiButton variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.deleteMilestone(detail.agentId, m.id), okMsg: '已删除纪念点' })">删除</UiButton>
      </div>
      <TimeGrainPagination v-if="detail.milestones.length > pagers.milestones.pageSize" :total="detail.milestones.length" v-model:page="pagers.milestones.page" v-model:page-size="pagers.milestones.pageSize" :size-options="[6, 12, 30]" />
    </section>
  </div>
</template>

<style scoped>
.mb-cal {
  width: 2.7rem;
  padding: 0.2rem 0;
  border-radius: 0.55rem;
  border: 1px solid color-mix(in srgb, #fb7185 45%, transparent);
  background: color-mix(in srgb, #fb7185 12%, transparent);
  display: flex;
  flex-direction: column;
  align-items: center;
  flex-shrink: 0;
}
.mb-cal-m { font-size: 0.65rem; color: #fda4af; }
.mb-cal-d { font-size: 0.96rem; line-height: 1.1; }
</style>
