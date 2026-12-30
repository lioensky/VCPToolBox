<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import UiButton from "@/components/ui/UiButton.vue";
import TimeGrainExperienceCard from "./TimeGrainExperienceCard.vue";
import TimeGrainPagination from "./TimeGrainPagination.vue";
import {
  timeGrainApi,
  type ActivityExperienceItem,
  type AgentDetailResponse,
  type LeisureRunResponse,
  type SoulWorkRow,
} from "@/api/timeGrain";
import {
  formatTime,
  LEISURE_WAIT_LABELS,
  parseEvidence,
  STATUS_LABELS,
  TOOL_GROUP_LABELS,
  WORK_STAGE_LABELS,
  workKindIcon,
} from "./timeGrainShared";

const props = defineProps<{
  detail: AgentDetailResponse;
  busy: boolean;
  viewMode?: "all" | "leisure" | "interests" | "works";
}>();

const activeMode = computed(() => props.viewMode || "all");

const emit = defineEmits<{
  (e: "action", payload: { fn: () => Promise<unknown>; okMsg: string }): void;
  (e: "error", msg: string): void;
}>();

const interestOpen = ref(false);
const workOpen = ref(false);
const workFilter = ref<"all" | "original" | "collection" | "wip">("all");
const editingWorkId = ref<string | null>(null);
const serendipity = ref(false);
const dryRunDialog = ref(false);
const dryRunResult = ref<LeisureRunResponse | null>(null);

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
const leisureOverride = reactive({
  enabled: props.detail.meta.leisureEnabled ?? -1,
  floorHours: props.detail.meta.leisureFloorHours ?? 0,
  shareEnabled: props.detail.meta.leisureShareEnabled ?? -1,
});
const pagers = reactive({
  leisure: { page: 1, pageSize: 8 },
  works: { page: 1, pageSize: 8 },
});

watch(() => props.detail.agentId, () => {
  editingWorkId.value = null;
  interestOpen.value = false;
  workOpen.value = false;
  leisureOverride.enabled = props.detail.meta.leisureEnabled ?? -1;
  leisureOverride.floorHours = props.detail.meta.leisureFloorHours ?? 0;
  leisureOverride.shareEnabled = props.detail.meta.leisureShareEnabled ?? -1;
});

const activeInterestsCount = computed(() =>
  (props.detail.interests ?? []).filter((i) => i.status === "active").length,
);

const groupedTools = computed(() => {
  const tools = props.detail.leisure?.availableTools ?? [];
  const groups: Record<string, typeof tools> = { search: [], web: [], create: [], memory: [], vability: [], share: [] };
  for (const t of tools) {
    if (!groups[t.group]) groups[t.group] = [];
    groups[t.group].push(t);
  }
  return groups;
});

const experiences = computed<ActivityExperienceItem[]>(() => {
  if (props.detail.leisureExperiences && props.detail.leisureExperiences.length > 0) {
    return props.detail.leisureExperiences;
  }
  return (props.detail.leisureLogs ?? [])
    .filter((log) => log.trigger_kind !== "baseline")
    .map((log) => {
      const ev = parseEvidence(log.evidence_json);
      const isRest = log.status === "rest";
      return {
        id: log.id,
        agentId: log.agent_id,
        triggerKind: log.trigger_kind,
        mode: log.mode,
        status: log.status,
        settlementReason: isRest ? (ev.explicitRest ? "explicit_rest" : "legacy_summary") : "legacy_summary",
        settlementReasonLabel: isRest ? (ev.explicitRest ? "明确选择休息" : "历史记录") : "历史记录",
        headline: log.summary || "历史闲暇汇总",
        summary: log.summary || "",
        error: log.error || "",
        createdAt: log.created_at,
        createdAtIso: new Date(log.created_at).toISOString(),
        occurredAt: log.created_at,
        occurredAtIso: new Date(log.created_at).toISOString(),
        isLegacy: true,
        serendipity: Boolean(ev.serendipity),
        explicitRest: Boolean(ev.explicitRest),
        quotedRestMarker: false,
        unauthorizedShareAttempt: Boolean(ev.unauthorizedShareAttempt),
        concurrentUserTurn: false,
        recordSource: "available",
        coverage: "legacy_summary",
        associationLevel: "legacy",
        toolUsedLegacy: log.tool_used || "",
        exploredTopics: [],
        fetchedCount: 0,
        searchResultCandidateCount: 0,
        categories: [],
        categoryLabels: [],
        actions: [],
        primaryActionsCount: 0,
        auxiliaryActionsCount: 0,
        outcomes: [],
        selfReports: [],
        sourceLogs: [{ id: log.id, triggerKind: log.trigger_kind, mode: log.mode, status: log.status, createdAt: log.created_at, summary: log.summary }],
        verifiedTopicId: null,
        toolCallRecordVerified: Boolean(ev.toolCallRecordVerified),
        diaryChangedHint: Boolean(ev.diaryChanged),
        possibleRelatedActivityId: null,
      };
    });
});

const pagedExperiences = computed(() => {
  const start = (Math.max(1, pagers.leisure.page) - 1) * pagers.leisure.pageSize;
  return experiences.value.slice(start, start + pagers.leisure.pageSize);
});

const filteredWorks = computed(() => {
  const rows = props.detail.works ?? [];
  return rows.filter((w) => {
    if (workFilter.value === "original") return (w.origin_kind || "original") === "original";
    if (workFilter.value === "collection") return w.origin_kind === "collection";
    if (workFilter.value === "wip") return w.stage === "idea" || w.stage === "draft";
    return true;
  });
});

const pagedWorks = computed(() => {
  const start = (Math.max(1, pagers.works.page) - 1) * pagers.works.pageSize;
  return filteredWorks.value.slice(start, start + pagers.works.pageSize);
});

async function previewLeisurePrompt() {
  try {
    const res = await timeGrainApi.runLeisure(props.detail.agentId, true, serendipity.value);
    dryRunResult.value = res;
    dryRunDialog.value = true;
  } catch (err) {
    emit("error", err instanceof Error ? err.message : "无法预览闲暇提示词");
  }
}

function triggerLeisureNow() {
  const useSer = serendipity.value;
  emit("action", {
    fn: () => timeGrainApi.runLeisure(props.detail.agentId, false, useSer),
    okMsg: useSer ? "已触发一次无界漫游" : "已触发一次自由活动",
  });
}

function toggleGlobalLeisure() {
  const next = !props.detail.leisure?.enabled;
  emit("action", {
    fn: () => timeGrainApi.saveConfig({ TIMEGRAIN_LEISURE_ENABLED: String(next) }),
    okMsg: next ? "已开启全局闲暇时光" : "已关闭全局闲暇时光",
  });
}

function saveLeisureSettings() {
  emit("action", {
    fn: () =>
      timeGrainApi.updateSettings(props.detail.agentId, {
        leisureEnabled: leisureOverride.enabled,
        leisureFloorHours: leisureOverride.floorHours,
        leisureShareEnabled: leisureOverride.shareEnabled,
      }),
    okMsg: "已保存该成员的闲暇设置",
  });
}

function submitInterest() {
  if (!interestForm.topic.trim()) return;
  const payload = { ...interestForm };
  emit("action", {
    fn: async () => {
      await timeGrainApi.addInterest(props.detail.agentId, payload);
      interestForm.topic = "";
      interestForm.question = "";
      interestForm.progressNote = "";
      interestForm.nextStep = "";
      interestOpen.value = false;
    },
    okMsg: "已新增兴趣线",
  });
}

function submitWork() {
  if (!workForm.title.trim()) return;
  const payload = { ...workForm };
  emit("action", {
    fn: async () => {
      await timeGrainApi.addWork(props.detail.agentId, payload);
      workForm.title = "";
      workForm.summary = "";
      workForm.artifactPath = "";
      workForm.fileName = "";
      workForm.contentText = "";
      workOpen.value = false;
    },
    okMsg: "已收录作品",
  });
}

function startEditWork(w: SoulWorkRow) {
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
}

function saveWorkEdit(workId: string) {
  const payload = { ...workEdit };
  emit("action", {
    fn: async () => {
      await timeGrainApi.updateWork(props.detail.agentId, workId, payload);
      editingWorkId.value = null;
    },
    okMsg: "已保存作品修改",
  });
}
</script>

<template>
  <div class="tg-stack">
    <!-- 顶部状态卡：闲暇时光 · 自主生活 -->
    <div v-show="activeMode === 'all' || activeMode === 'leisure'" class="tg-hero">
      <div class="tg-hero-left">
        <div class="tg-hero-orb" :class="detail.leisure?.agent?.effectiveEnabled ? 'emerald' : 'neutral'">
          <span class="material-symbols-outlined" aria-hidden="true">coffee</span>
        </div>
        <div class="tg-hero-meta">
          <div class="tg-row-title-line">
          <h3 class="tg-hero-title">闲暇时光 · 自主生活</h3>
            <span class="tg-pill" :class="detail.leisure?.enabled ? 'pill-amber' : ''">{{ detail.leisure?.enabled ? "全局已开" : "全局已关" }}</span>
            <span class="tg-pill" :class="detail.leisure?.agent?.effectiveEnabled ? 'pill-green' : ''">{{ detail.leisure?.agent?.effectiveEnabled ? "该成员启用" : "暂未启用" }}</span>
          </div>
          <div class="tg-filter-chips">
            <span class="tg-pill">保底 {{ detail.leisure?.agent?.effectiveFloorHours ?? 48 }}h</span>
            <span class="tg-pill">今日 {{ detail.leisure?.usedToday ?? 0 }}/{{ detail.leisure?.maxDailyGlobal ?? 2 }}</span>
            <span class="tg-pill">{{ detail.leisure?.agent?.effectiveShareEnabled ? "允许分享" : "安静独处" }}</span>
            <span v-if="detail.leisure?.agent?.waitingReason" class="tg-pill pill-indigo">
              {{ LEISURE_WAIT_LABELS[detail.leisure.agent.waitingReason] || detail.leisure.agent.waitingReason }}
            </span>
          </div>
          <p v-if="detail.leisure?.lastError" class="tg-row-desc" style="color: #fb7185;">最近巡检异常：{{ detail.leisure.lastError.message }}</p>
        </div>
      </div>
      <div class="tg-hero-actions">
        <UiButton :variant="detail.leisure?.enabled ? 'outline' : 'primary'" :disabled="busy" @click="toggleGlobalLeisure">
          {{ detail.leisure?.enabled ? "关闭全局" : "开启全局" }}
        </UiButton>
        <button type="button" class="tg-chip-btn" :class="{ active: serendipity }" @click="serendipity = !serendipity">
          <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">travel_explore</span>
          {{ serendipity ? "无界漫游·开" : "无界漫游" }}
        </button>
        <UiButton variant="outline" :disabled="busy" @click="previewLeisurePrompt">预览提示词</UiButton>
        <UiButton variant="primary" :disabled="busy" @click="triggerLeisureNow">立即活动</UiButton>
      </div>
    </div>

    <!-- 兴趣线有独立入口；续约、经历与设置仍归闲暇时光。 -->
    <div v-show="activeMode === 'all' || activeMode === 'interests'" class="tg-subcard">
      <div class="tg-sec-head">
        <span class="tg-sub-title">
          <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">explore</span>
          个人兴趣线（活跃 {{ activeInterestsCount }}/3）
        </span>
        <button type="button" class="tg-chip-btn" :class="{ active: interestOpen }" @click="interestOpen = !interestOpen">
          {{ interestOpen ? "收起" : "+ 新增兴趣" }}
        </button>
      </div>
      <div v-if="interestOpen" class="tg-composer">
        <div class="tg-form-row">
          <input v-model="interestForm.topic" placeholder="兴趣主题" class="tg-input" />
          <input v-model="interestForm.progressNote" placeholder="当前进展" class="tg-input grow" />
          <input v-model="interestForm.nextStep" placeholder="下一步打算" class="tg-input" />
          <UiButton variant="primary" :disabled="busy" @click="submitInterest">添加</UiButton>
        </div>
      </div>
      <div v-if="detail.interests.length === 0" class="tg-zen-empty">暂无兴趣线</div>
      <div v-for="i in detail.interests" :key="i.id" class="tg-row-item" :class="i.status === 'active' ? 'accent-indigo' : 'muted-row'">
        <div class="tg-row-main">
          <div class="tg-row-title-line">
            <span class="tg-pill" :class="i.status === 'active' ? 'pill-indigo' : ''">{{ STATUS_LABELS[i.status] || i.status }}</span>
            <strong>{{ i.topic }}</strong>
          </div>
          <p class="tg-row-desc">{{ i.progress_note || "刚开始琢磨" }}<span v-if="i.next_step"> · 下一步：{{ i.next_step }}</span></p>
        </div>
        <div class="tg-row-actions">
          <UiButton v-if="i.status === 'active'" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.updateInterest(detail.agentId, i.id, { status: 'paused' }), okMsg: '已暂停兴趣' })">暂停</UiButton>
          <UiButton v-if="i.status === 'paused'" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.updateInterest(detail.agentId, i.id, { status: 'active' }), okMsg: '已恢复兴趣' })">恢复</UiButton>
        </div>
      </div>
    </div>

    <!-- 待执行续约书签 -->
    <div v-for="cont in (activeMode === 'all' || activeMode === 'leisure' ? (detail.pendingContinuations || []) : [])" :key="cont.id" class="tg-row-item accent-indigo">
      <div class="tg-row-main">
        <div class="tg-row-title-line">
          <span class="tg-pill pill-indigo">待续书签 {{ cont.chain_depth }}/2</span>
          <strong>{{ cont.topic }}</strong>
        </div>
        <p class="tg-row-desc">{{ cont.note || "下次闲暇继续看看" }} · 预计 {{ formatTime(cont.due_at) }}</p>
      </div>
      <UiButton variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.cancelContinuation(detail.agentId, cont.id), okMsg: '已取消续约' })">取消</UiButton>
    </div>

    <!-- 闲暇经历档案（P19 单次完整经历卡） -->
    <template v-if="activeMode === 'all' || activeMode === 'leisure'">
    <div class="tg-sec-head">
      <h3 class="tg-sec-title">
        <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">timeline</span>
        闲暇经历档案（{{ experiences.length }}）
      </h3>
    </div>
    <div v-if="experiences.length === 0" class="tg-zen-empty">还没有闲暇记录，可先点「预览提示词」看看线索</div>
    <div v-else class="tg-stack">
      <TimeGrainExperienceCard v-for="exp in pagedExperiences" :key="exp.id" :item="exp" :show-agent="false" />
    </div>
    <TimeGrainPagination :total="experiences.length" v-model:page="pagers.leisure.page" v-model:page-size="pagers.leisure.pageSize" :size-options="[8, 16, 30]" />
    </template>

    <!-- 作品馆（紧接探索之后） -->
    <template v-if="activeMode === 'all' || activeMode === 'works'">
    <div class="tg-sec-head">
      <h3 class="tg-sec-title">
        <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">palette</span>
        作品馆（{{ filteredWorks.length }}）
      </h3>
      <div class="tg-filter-chips">
        <button type="button" class="tg-chip-btn" :class="{ active: workFilter === 'all' }" @click="workFilter = 'all'">全部</button>
        <button type="button" class="tg-chip-btn" :class="{ active: workFilter === 'original' }" @click="workFilter = 'original'">原创</button>
        <button type="button" class="tg-chip-btn" :class="{ active: workFilter === 'collection' }" @click="workFilter = 'collection'">收藏</button>
        <button type="button" class="tg-chip-btn" :class="{ active: workFilter === 'wip' }" @click="workFilter = 'wip'">构想/草稿</button>
        <button type="button" class="tg-chip-btn" :class="{ active: workOpen }" @click="workOpen = !workOpen">{{ workOpen ? "收起" : "+ 收录作品" }}</button>
      </div>
    </div>

    <div v-if="workOpen" class="tg-composer">
      <div class="tg-form-row">
        <input v-model="workForm.title" placeholder="作品名" class="tg-input" />
        <select v-model="workForm.stage" class="tg-select">
          <option value="idea">构想</option>
          <option value="draft">草稿</option>
          <option value="completed">完稿</option>
        </select>
        <select v-model="workForm.originKind" class="tg-select">
          <option value="original">原创</option>
          <option value="collection">外部收藏</option>
        </select>
        <input v-model="workForm.kind" placeholder="类型（note/midi/image）" class="tg-input tg-input-mid" />
        <input v-model="workForm.summary" placeholder="简介" class="tg-input grow" />
        <input v-model="workForm.artifactPath" placeholder="路径或链接（可选）" class="tg-input" />
        <input v-model="workForm.fileName" placeholder="抽屉文件名" class="tg-input tg-input-mid" />
        <UiButton variant="primary" :disabled="busy" @click="submitWork">收录</UiButton>
      </div>
      <textarea v-model="workForm.contentText" rows="2" placeholder="可选：直接填写正文内容" class="tg-textarea" />
    </div>

    <div v-if="filteredWorks.length === 0" class="tg-zen-empty">当前筛选下还没有作品</div>
    <div v-for="w in pagedWorks" :key="w.id" class="tg-subcard">
      <div class="tg-row-item" style="border: none; padding: 0; background: transparent;">
        <div class="tg-tl-icon rtl-diary">
          <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">{{ workKindIcon(w.kind) }}</span>
        </div>
        <div class="tg-row-main">
          <div class="tg-row-title-line">
            <span class="tg-pill">{{ w.kind }}</span>
            <span class="tg-pill" :class="w.stage === 'completed' ? 'pill-green' : 'pill-amber'">{{ WORK_STAGE_LABELS[w.stage || 'completed'] || w.stage }}</span>
            <span class="tg-pill" :class="w.origin_kind === 'collection' ? 'pill-indigo' : ''">{{ w.origin_kind === 'collection' ? '收藏' : '原创' }}</span>
            <span v-if="w.verified === 1" class="tg-pill pill-green">已核验</span>
            <strong>{{ w.title }}</strong> <span class="tg-muted">v{{ w.version }}</span>
          </div>
          <p class="tg-row-desc">{{ w.summary }} <span v-if="w.artifact_path" class="tg-muted">（{{ w.artifact_path }}）</span></p>
        </div>
        <div class="tg-row-actions">
          <UiButton variant="outline" @click="startEditWork(w)">{{ editingWorkId === w.id ? "收起" : "阅读/编辑" }}</UiButton>
          <UiButton v-if="w.status === 'active'" variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.withdrawWork(detail.agentId, w.id), okMsg: '已撤下作品' })">撤下</UiButton>
        </div>
      </div>
      <div v-if="editingWorkId === w.id" class="tg-stack">
        <div class="tg-form-row">
          <input v-model="workEdit.title" class="tg-input grow" placeholder="作品标题" />
          <select v-model="workEdit.stage" class="tg-select">
            <option value="idea">构想</option>
            <option value="draft">草稿</option>
            <option value="completed">完稿</option>
          </select>
          <select v-model="workEdit.originKind" class="tg-select">
            <option value="original">原创</option>
            <option value="collection">外部收藏</option>
          </select>
          <input v-model="workEdit.artifactPath" class="tg-input" placeholder="路径或 URL" />
        </div>
        <input v-model="workEdit.summary" class="tg-input" placeholder="简介" />
        <textarea v-model="workEdit.contentText" rows="4" class="tg-textarea" />
        <div class="tg-modal-actions">
          <UiButton variant="primary" :disabled="busy" @click="saveWorkEdit(w.id)">保存修改</UiButton>
        </div>
      </div>
    </div>
    <TimeGrainPagination :total="filteredWorks.length" v-model:page="pagers.works.page" v-model:page-size="pagers.works.pageSize" :size-options="[8, 16, 40]" item-label="件" />
    </template>

    <!-- 低频配置折叠抽屉：成员覆盖设置 & 工具生态 -->
    <details v-if="activeMode === 'all' || activeMode === 'leisure'" class="tg-details-fold">
      <summary>展开成员级闲暇设置 &amp; 已检测工具生态</summary>
      <div class="tg-stack" style="margin-top: 0.5rem;">
        <div class="tg-subcard">
          <div class="tg-form-row">
            <label class="tg-inline-label">总开关
              <select v-model.number="leisureOverride.enabled" class="tg-select">
                <option :value="-1">继承全局</option>
                <option :value="1">强制开启</option>
                <option :value="0">强制关闭</option>
              </select>
            </label>
            <label class="tg-inline-label">保底小时
              <input v-model.number="leisureOverride.floorHours" type="number" min="0" max="336" class="tg-input tg-input-mini" />
            </label>
            <label class="tg-inline-label">分享权限
              <select v-model.number="leisureOverride.shareEnabled" class="tg-select">
                <option :value="-1">继承全局</option>
                <option :value="1">允许分享</option>
                <option :value="0">安静独处</option>
              </select>
            </label>
            <UiButton variant="outline" :disabled="busy" @click="saveLeisureSettings">保存设置</UiButton>
          </div>
        </div>
        <div class="tg-subcard">
          <div v-for="(tools, grp) in groupedTools" :key="grp" class="tg-filter-chips">
            <span class="tg-muted">{{ TOOL_GROUP_LABELS[grp] || grp }}：</span>
            <span v-if="tools.length === 0" class="tg-muted">暂无</span>
            <span v-for="t in tools" :key="t.name" class="tg-pill pill-accent">{{ t.label }}（{{ t.name }}）</span>
          </div>
        </div>
      </div>
    </details>

    <!-- 预览提示词弹窗 -->
    <div v-if="dryRunDialog && dryRunResult" class="tg-modal-mask" @click.self="dryRunDialog = false">
      <div class="tg-modal-box">
        <h3 class="tg-hero-title">闲暇时光提示词预览（dryRun）</h3>
        <div v-if="dryRunResult.eligibility" class="tg-filter-chips">
          <span class="tg-pill" :class="dryRunResult.eligibility.eligible ? 'pill-green' : ''">资格：{{ dryRunResult.eligibility.eligible ? "可触发" : dryRunResult.eligibility.reason }}</span>
          <span class="tg-pill">保底 {{ dryRunResult.eligibility.effectiveFloorHours }}h</span>
          <span class="tg-pill">{{ dryRunResult.eligibility.effectiveShareEnabled ? "可分享" : "安静独处" }}</span>
        </div>
        <pre class="tg-preview-box tg-preview-scroll">{{ dryRunResult.promptPreview }}</pre>
        <div class="tg-modal-actions">
          <UiButton variant="outline" @click="dryRunDialog = false">关闭</UiButton>
        </div>
      </div>
    </div>
  </div>
</template>
