<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import UiButton from "@/components/ui/UiButton.vue";
import TimeGrainPagination from "./TimeGrainPagination.vue";
import {
  timeGrainApi,
  type AgentDetailResponse,
  type RecallDiagnoseResponse,
  type RecallDiagnosticSummary,
  type ReflectRunResponse,
} from "@/api/timeGrain";
import {
  formatAbsorbedBadge,
  formatDropReason,
  formatScoreChannel,
  formatTime,
  formatVectorMode,
  parseReflectApplied,
  PROPOSAL_KIND_META,
  REFLECT_TRIGGER_META,
  STATUS_LABELS,
  type EngineTabId,
} from "./timeGrainShared";

const props = defineProps<{
  open: boolean;
  detail: AgentDetailResponse;
  busy: boolean;
  initialTab?: EngineTabId;
  contextBudget: number;
  inline?: boolean;
  panelMode?: "rhythm" | "pills" | "moodlog" | "engine" | EngineTabId;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "action", payload: { fn: () => Promise<unknown>; okMsg: string }): void;
  (e: "error", msg: string): void;
}>();

const activeMode = computed(() => props.panelMode || "engine");
const heartbeatInput = ref(props.detail.meta.heartbeatHours || 18);
const pillText = ref("");

watch(
  () => props.detail.agentId,
  () => {
    heartbeatInput.value = props.detail.meta.heartbeatHours || 18;
    pillText.value = "";
  },
);

watch(
  () => props.detail.meta.heartbeatHours,
  (val) => {
    if (typeof val === "number" && val > 0) heartbeatInput.value = val;
  },
);

function submitHeartbeat() {
  const val = heartbeatInput.value;
  emit("action", {
    fn: () => timeGrainApi.updateSettings(props.detail.agentId, { heartbeatHours: val }),
    okMsg: "已更新心跳间隔",
  });
}

function togglePaused() {
  const next = !props.detail.meta.paused;
  emit("action", {
    fn: () => timeGrainApi.updateSettings(props.detail.agentId, { paused: next }),
    okMsg: next ? "已暂停注入" : "已恢复注入",
  });
}

function submitPill() {
  if (!pillText.value.trim()) return;
  const text = pillText.value.trim();
  emit("action", {
    fn: async () => {
      await timeGrainApi.addPill(props.detail.agentId, text);
      pillText.value = "";
    },
    okMsg: "已放入单轮药盒，下轮用完即消",
  });
}

function resolveAffect(id: string, action: "resolve" | "reappraise") {
  emit("action", {
    fn: () => timeGrainApi.resolveAffect(props.detail.agentId, id, action),
    okMsg: action === "resolve" ? "已标记放下（保留余韵）" : "已重评归零",
  });
}

const activeTab = ref<EngineTabId>(props.initialTab || "metabolism");
const previewScene = ref<"casual" | "technical">("casual");
const previewText = ref("");
const previewChars = ref(0);
const previewBudget = ref(props.contextBudget || 1100);
const diagQueryText = ref("");
const diagScene = ref<"" | "casual" | "technical">("");
const diagLoading = ref(false);
const diagResult = ref<RecallDiagnoseResponse | null>(null);
const recentDiagnostics = ref<RecallDiagnosticSummary[]>([]);
const reflectDryRunDialog = ref(false);
const reflectDryRunResult = ref<ReflectRunResponse | null>(null);

const pagers = reactive({
  proposals: { page: 1, pageSize: 8 },
  reflectionLogs: { page: 1, pageSize: 6 },
  diagTrace: { page: 1, pageSize: 10 },
  injectionLogs: { page: 1, pageSize: 8 },
});

function slice<T>(items: T[], p: { page: number; pageSize: number }): T[] {
  const start = (Math.max(1, p.page) - 1) * p.pageSize;
  return items.slice(start, start + p.pageSize);
}

watch(() => props.initialTab, (val) => {
  if (val) activeTab.value = val;
});

const previewVisible = computed(() => props.open && (activeMode.value === 'preview'
  || (activeMode.value === 'engine' && activeTab.value === 'preview')));
let previewGeneration = 0;
watch(
  [previewVisible, () => props.detail.agentId],
  ([visible], _previous, onCleanup) => {
    onCleanup(() => { previewGeneration++; });
    if (visible) void loadPreview();
  },
  { immediate: true },
);

const pendingProposals = computed(() =>
  (props.detail.metabolismProposals ?? []).filter((p) => p.status === "pending").length,
);

const reflectStats = computed(() => {
  const logs = props.detail.reflectionLogs ?? [];
  let msgs = 0;
  let diaries = 0;
  let changes = 0;
  for (const log of logs) {
    msgs += Number(log.input_messages) || 0;
    diaries += Number(log.input_diaries) || 0;
    changes += parseReflectApplied(log.applied_json).totalChanges;
  }
  return { runs: logs.length, msgs, diaries, changes, pending: pendingProposals.value };
});

const pagedProposals = computed(() => slice(props.detail.metabolismProposals ?? [], pagers.proposals));
const pagedLogs = computed(() => slice(props.detail.reflectionLogs ?? [], pagers.reflectionLogs));
const pagedTrace = computed(() => slice(diagResult.value?.trace ?? [], pagers.diagTrace));
const pagedInjections = computed(() => slice(props.detail.injectionLogs ?? [], pagers.injectionLogs));

const SECTION_SPECS = [
  { prefix: "【单轮提醒", label: "单轮药盒", color: "#f43f5e", exempt: true },
  { prefix: "【记录速查】", label: "速查尾注", color: "#94a3b8", exempt: true },
  { prefix: "【此刻心境】", label: "心境", color: "#f59e0b" },
  { prefix: "【还惦记着的事】", label: "惦记", color: "#38bdf8" },
  { prefix: "【临近的日子】", label: "纪念日", color: "#fb7185" },
  { prefix: "【关于对方】", label: "关于对方", color: "#818cf8" },
  { prefix: "【近期沉淀的习惯】", label: "习惯", color: "#34d399" },
  { prefix: "【最近在琢磨的事】", label: "兴趣", color: "#a78bfa" },
  { prefix: "【屋里近况】", label: "屋里近况", color: "#fb923c" },
  { prefix: "【轻声自省】", label: "自省提醒", color: "#2dd4bf" },
  { prefix: "【轻声提醒】", label: "自省提醒", color: "#2dd4bf" },
];

const previewBreakdown = computed(() => {
  const budget = Math.max(100, previewBudget.value || 1100);
  const raw = previewText.value.trim();
  const dynamic: Array<{ key: string; label: string; chars: number; pct: number; color: string }> = [];
  const exempt: Array<{ key: string; label: string; chars: number; color: string }> = [];
  if (raw) {
    const blocks = raw.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const chars = Array.from(block).length;
      const spec = SECTION_SPECS.find((s) => block.startsWith(s.prefix));
      if (spec?.exempt) exempt.push({ key: `${spec.label}-${i}`, label: spec.label, chars, color: spec.color });
      else dynamic.push({ key: `${spec?.label || "other"}-${i}`, label: spec?.label || "状态提示", chars, pct: 0, color: spec?.color || "#94a3b8" });
    }
  }
  const sep = dynamic.length > 1 ? (dynamic.length - 1) * 2 : 0;
  const dynamicChars = dynamic.reduce((s, d) => s + d.chars, 0) + sep;
  const denom = Math.max(budget, dynamicChars, 1);
  for (const d of dynamic) d.pct = Number(((d.chars / denom) * 100).toFixed(1));
  return {
    budget,
    dynamic,
    exempt,
    dynamicChars,
    pct: Math.min(100, Math.round((dynamicChars / budget) * 100)),
    over: dynamicChars > budget,
    remain: Math.max(0, budget - dynamicChars),
  };
});

async function loadPreview() {
  if (!previewVisible.value) return;
  const request = ++previewGeneration;
  const agentId = props.detail.agentId;
  const scene = previewScene.value;
  const stillCurrent = () => request === previewGeneration && previewVisible.value
    && agentId === props.detail.agentId && scene === previewScene.value;
  previewText.value = '';
  previewChars.value = 0;
  previewBudget.value = props.contextBudget || 1100;
  recentDiagnostics.value = [];
  try {
    const res = await timeGrainApi.getContextPreview(agentId, scene);
    if (!stillCurrent()) return;
    previewText.value = res.text;
    previewChars.value = res.charCount;
    if (res.budget) previewBudget.value = res.budget;
    recentDiagnostics.value = Array.isArray(res.recallDiagnostics) ? res.recallDiagnostics : [];
  } catch (err) {
    if (stillCurrent()) emit('error', err instanceof Error ? err.message : '无法生成注入预览');
  }
}

async function runDiagnosis() {
  if (diagLoading.value) return;
  diagLoading.value = true;
  try {
    diagResult.value = await timeGrainApi.diagnoseRecall(props.detail.agentId, {
      queryText: diagQueryText.value.trim(),
      scene: diagScene.value,
    });
  } catch (err) {
    emit("error", err instanceof Error ? err.message : "无法运行召回模拟诊断");
  } finally {
    diagLoading.value = false;
  }
}

async function previewReflect() {
  try {
    const res = await timeGrainApi.runReflect(props.detail.agentId, true);
    reflectDryRunResult.value = res;
    reflectDryRunDialog.value = true;
  } catch (err) {
    emit("error", err instanceof Error ? err.message : "无法预览反刍");
  }
}

function toggleGlobalReflect() {
  const next = !props.detail.reflector?.enabled;
  emit("action", {
    fn: () => timeGrainApi.saveConfig({ TIMEGRAIN_REFLECT_ENABLED: String(next) }),
    okMsg: next ? "已开启全局闲时反刍" : "已关闭全局闲时反刍",
  });
}

function runReflectNow() {
  emit("action", {
    fn: () => timeGrainApi.runReflect(props.detail.agentId, false),
    okMsg: "已完成一轮反刍复盘",
  });
}

function runMetabolism() {
  emit("action", {
    fn: () => timeGrainApi.runMetabolism(props.detail.agentId),
    okMsg: "已完成体检整理",
  });
}
</script>

<template>
  <div
    v-if="open"
    :class="inline ? 'eng-inline-wrap' : 'tg-modal-mask'"
    @click.self="!inline && emit('close')"
  >
    <div :class="inline ? 'tg-stack' : 'tg-modal-box eng-drawer'">
      <div v-if="!inline" class="tg-sec-head">
        <div class="tg-row-title-line">
          <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">settings_suggest</span>
          <strong class="eng-title">引擎透视 · {{ detail.agentId }}</strong>
          <span class="tg-pill">反刍与注入调试台</span>
        </div>
        <div class="tg-row-actions">
          <div class="tg-filter-chips">
            <button type="button" class="tg-chip-btn" :class="{ active: activeTab === 'metabolism' }" @click="activeTab = 'metabolism'">
              灵魂整理<template v-if="pendingProposals > 0"> ({{ pendingProposals }})</template>
            </button>
            <button type="button" class="tg-chip-btn" :class="{ active: activeTab === 'preview' }" @click="activeTab = 'preview'">
              注入透视
            </button>
          </div>
          <UiButton variant="outline" @click="emit('close')">关闭</UiButton>
        </div>
      </div>

      <!-- 注入调度与视觉心跳相互独立。 -->
      <div v-if="activeMode === 'rhythm' || activeMode === 'pills' || activeMode === 'moodlog'" class="tg-stack">
        <div v-if="activeMode === 'rhythm'" class="tg-subcard">
          <div class="tg-sec-head">
            <span class="tg-sub-title">
              <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">monitor_heart</span>
              心跳节律 · 注入调度
            </span>
            <span class="tg-pill" :class="detail.meta.paused ? 'pill-rose' : 'pill-green'">
              {{ detail.meta.paused ? "注入已暂停" : `心跳 ${detail.meta.heartbeatHours}h` }}
            </span>
          </div>
          <div class="tg-form-row">
            <label class="tg-inline-label">
              心跳间隔(小时)
              <input v-model.number="heartbeatInput" type="number" min="2" max="168" class="tg-input tg-input-mini" />
            </label>
            <UiButton variant="outline" :disabled="busy" @click="submitHeartbeat">保存心跳</UiButton>
            <UiButton :variant="detail.meta.paused ? 'primary' : 'outline'" :disabled="busy" @click="togglePaused">
              <span class="material-symbols-outlined tg-btn-icon" aria-hidden="true">{{ detail.meta.paused ? "play_circle" : "pause_circle" }}</span>
              {{ detail.meta.paused ? "恢复注入" : "暂停注入" }}
            </UiButton>
          </div>
          <p class="tg-muted">这里调整的是后台心跳间隔，不改变星冕中天枢的搏动速度。</p>
        </div>
        <div v-if="activeMode === 'pills'" class="tg-subcard">
          <div class="tg-sec-head">
            <span class="tg-sub-title"><span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">medication</span>单轮药盒 · 一次性叮嘱</span>
            <span class="tg-pill">待生效 {{ detail.pills.length }}</span>
          </div>
          <div class="tg-form-row">
            <input v-model="pillText" placeholder="放一颗一次性叮嘱（如：下轮回复控制在两三句内），用完即消" class="tg-input grow" @keyup.enter="submitPill" />
            <UiButton variant="primary" :disabled="busy" @click="submitPill">放入药盒</UiButton>
          </div>
          <div v-if="detail.pills.length === 0" class="tg-zen-empty">药盒此刻空着，暂无待生效的一次性叮嘱</div>
          <div v-for="p in detail.pills" :key="p.id" class="tg-row-item accent-rose">
            <div class="tg-row-main">
              <strong>{{ p.text }}</strong>
              <span class="tg-muted">放入于 {{ formatTime(p.created_at) }} · 下轮用完即消</span>
            </div>
            <UiButton variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.deletePill(detail.agentId, p.id), okMsg: '已取出药盒叮嘱' })">取出</UiButton>
          </div>
        </div>

        <div v-if="activeMode === 'moodlog'" class="tg-subcard">
          <div class="tg-sec-head">
            <span class="tg-sub-title">
              <span class="material-symbols-outlined tg-inline-icon" aria-hidden="true">history</span>
              全部活跃与余韵心境记录（活跃 {{ detail.affects.active.length }} · 余韵 {{ detail.affects.echo.length }}）
            </span>
          </div>
          <div v-if="detail.affects.active.length === 0 && detail.affects.echo.length === 0" class="tg-zen-empty">此刻无活跃或余韵情绪记录</div>
          <div v-for="item in [...detail.affects.active, ...detail.affects.echo]" :key="`raw-${item.id}`" class="tg-row-item" :class="item.stage === 'echo' ? 'muted-row' : 'accent-amber'">
            <div class="tg-row-main">
              <div class="tg-row-title-line">
                <strong>{{ item.moodLabel }}</strong>
                <span class="tg-pill" :class="item.stage === 'active' ? 'pill-amber' : ''">{{ item.stage === 'active' ? '活跃' : '余韵' }} {{ Math.round(item.intensity * 100) }}%</span>
                <span class="tg-muted">{{ item.source === 'reflector' ? '闲时反刍' : '当轮落笔' }}</span>
              </div>
              <p class="tg-row-desc">{{ item.reason || "（未注明缘由）" }}</p>
            </div>
            <div v-if="item.stage === 'active'" class="tg-row-actions">
              <UiButton variant="outline" :disabled="busy" @click="resolveAffect(item.id, 'resolve')">放下</UiButton>
              <UiButton variant="outline" :disabled="busy" @click="resolveAffect(item.id, 'reappraise')">归零</UiButton>
            </div>
          </div>
        </div>
      </div>

      <!-- 引擎切换条（内联模式下显示） -->
      <div v-if="inline && activeMode === 'engine'" class="tg-filter-chips">
        <button type="button" class="tg-chip-btn" :class="{ active: activeTab === 'metabolism' }" @click="activeTab = 'metabolism'">
          灵魂整理<template v-if="pendingProposals > 0"> ({{ pendingProposals }})</template>
        </button>
        <button type="button" class="tg-chip-btn" :class="{ active: activeTab === 'preview' }" @click="activeTab = 'preview'">
          注入透视与召回诊断
        </button>
      </div>

      <!-- 灵魂整理 -->
      <div v-show="activeMode === 'metabolism' || (activeMode === 'engine' && activeTab === 'metabolism')" class="tg-stack">
        <div class="tg-hero">
          <div class="tg-hero-left">
            <div class="tg-hero-orb" :class="detail.reflector?.enabled ? 'emerald' : 'neutral'">
              <span class="material-symbols-outlined" aria-hidden="true">{{ detail.reflector?.running ? "autorenew" : "auto_awesome" }}</span>
            </div>
            <div class="tg-hero-meta">
              <div class="tg-row-title-line">
                <h3 class="tg-hero-title">闲时与日记反刍</h3>
                <span class="tg-pill" :class="detail.reflector?.enabled ? 'pill-green' : ''">
                  {{ detail.reflector?.running ? "反刍消化中" : detail.reflector?.enabled ? "静候巡检中" : "已关闭" }}
                </span>
                <span class="tg-pill">{{ detail.reflector?.model || "默认继承" }}</span>
              </div>
              <p class="tg-row-desc">
                静默 {{ detail.reflector?.idleMinutes ?? 15 }}m · 冷却 {{ detail.reflector?.cooldownMinutes ?? 30 }}m
                <span v-if="detail.reflector?.lastReflectAt"> · 上次 {{ formatTime(detail.reflector.lastReflectAt) }}</span>
              </p>
            </div>
          </div>
          <div class="tg-hero-actions">
            <UiButton :variant="detail.reflector?.enabled ? 'outline' : 'primary'" :disabled="busy" @click="toggleGlobalReflect">
              {{ detail.reflector?.enabled ? "关闭反刍" : "开启反刍" }}
            </UiButton>
            <UiButton variant="outline" :disabled="busy" @click="previewReflect">预览反刍</UiButton>
            <UiButton variant="outline" :disabled="busy" @click="runReflectNow">立即复盘</UiButton>
            <UiButton variant="primary" :disabled="busy" @click="runMetabolism">立即体检</UiButton>
          </div>
        </div>

        <div class="eng-kpi-grid">
          <div class="eng-kpi"><strong>{{ reflectStats.runs }}</strong><span class="tg-muted">近期反刍次数</span></div>
          <div class="eng-kpi"><strong>{{ reflectStats.msgs }} / {{ reflectStats.diaries }}</strong><span class="tg-muted">对话 / 日记</span></div>
          <div class="eng-kpi"><strong>{{ reflectStats.changes }}</strong><span class="tg-muted">自动沉淀改动</span></div>
          <div class="eng-kpi"><strong>{{ reflectStats.pending }}</strong><span class="tg-muted">待你拍板</span></div>
        </div>

        <h4 class="tg-sec-title">待你拍板的整理建议</h4>
        <div v-if="detail.metabolismProposals.length === 0" class="tg-zen-empty">暂无需要拍板的建议</div>
        <div v-for="prop in pagedProposals" :key="prop.id" class="tg-row-item" :class="prop.status === 'pending' ? 'accent-amber' : 'muted-row'">
          <div class="tg-row-main">
            <div class="tg-row-title-line">
              <span class="tg-pill" :class="PROPOSAL_KIND_META[prop.kind]?.tone || 'pill-accent'">{{ PROPOSAL_KIND_META[prop.kind]?.label || prop.kind }}</span>
              <span class="tg-pill">{{ STATUS_LABELS[prop.status] || prop.status }}</span>
            </div>
            <p class="tg-row-desc">{{ prop.summary }}</p>
          </div>
          <div v-if="prop.status === 'pending'" class="tg-row-actions">
            <UiButton variant="primary" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.decideProposal(detail.agentId, prop.id, 'approve'), okMsg: '已批准执行' })">批准</UiButton>
            <UiButton variant="outline" :disabled="busy" @click="emit('action', { fn: () => timeGrainApi.decideProposal(detail.agentId, prop.id, 'dismiss'), okMsg: '已忽略' })">忽略</UiButton>
          </div>
        </div>
        <TimeGrainPagination :total="detail.metabolismProposals.length" v-model:page="pagers.proposals.page" v-model:page-size="pagers.proposals.pageSize" :size-options="[8, 20, 50]" />

        <h4 class="tg-sec-title">闲时反刍战报（{{ detail.reflectionLogs?.length || 0 }}）</h4>
        <div v-if="!detail.reflectionLogs || detail.reflectionLogs.length === 0" class="tg-zen-empty">暂无反刍战报</div>
        <div v-for="log in pagedLogs" :key="log.id" class="tg-row-item">
          <div class="tg-tl-icon" :class="log.status === 'error' ? 'rtl-error' : (REFLECT_TRIGGER_META[log.trigger_reason]?.cls || 'rtl-idle')">
            <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">{{ log.status === "error" ? "error_outline" : (REFLECT_TRIGGER_META[log.trigger_reason]?.icon || "auto_awesome") }}</span>
          </div>
          <div class="tg-row-main">
            <div class="tg-row-title-line">
              <span class="tg-pill">{{ REFLECT_TRIGGER_META[log.trigger_reason]?.label || log.trigger_reason }}</span>
              <span class="tg-pill" :class="log.status === 'error' ? 'pill-rose' : 'pill-green'">{{ STATUS_LABELS[log.status] || log.status }}</span>
              <strong>{{ log.summary || log.error || "已执行" }}</strong>
            </div>
            <p class="tg-row-desc">{{ formatTime(log.created_at) }} · {{ log.model || "-" }} · 对话 {{ log.input_messages }} · 日记 {{ log.input_diaries }}</p>
            <div class="tg-filter-chips">
              <span v-for="(b, idx) in parseReflectApplied(log.applied_json).badges" :key="idx" class="tg-pill" :class="b.tone">{{ b.label }}</span>
            </div>
          </div>
        </div>
        <TimeGrainPagination :total="detail.reflectionLogs?.length || 0" v-model:page="pagers.reflectionLogs.page" v-model:page-size="pagers.reflectionLogs.pageSize" :size-options="[6, 12, 24]" />
      </div>

      <!-- 注入透视 -->
      <div v-show="previewVisible" class="tg-stack">
        <div class="tg-subcard">
          <div class="tg-sec-head">
            <span class="tg-sub-title">注入透视预览（{{ previewBreakdown.dynamicChars }} / {{ previewBreakdown.budget }} 字 · {{ previewBreakdown.pct }}%）</span>
            <div class="tg-row-actions">
              <select v-model="previewScene" class="tg-select" @change="loadPreview">
                <option value="casual">日常闲聊</option>
                <option value="technical">工作 / 技术</option>
              </select>
              <UiButton variant="outline" @click="loadPreview">重新生成</UiButton>
            </div>
          </div>
          <div class="eng-spectrum-track">
            <div v-for="seg in previewBreakdown.dynamic" :key="seg.key" class="eng-spectrum-seg" :style="{ width: `${seg.pct}%`, background: seg.color }" :title="`${seg.label}：${seg.chars} 字`" />
          </div>
          <div class="tg-filter-chips">
            <span v-for="seg in previewBreakdown.dynamic" :key="`l-${seg.key}`" class="tg-pill">
              <i class="eng-dot" :style="{ background: seg.color }" /> {{ seg.label }} {{ seg.chars }}
            </span>
            <span class="tg-pill">留白 {{ previewBreakdown.remain }}</span>
            <span v-for="ex in previewBreakdown.exempt" :key="`e-${ex.key}`" class="tg-pill">+{{ ex.label }} {{ ex.chars }}（预算外）</span>
          </div>
          <pre class="tg-preview-box tg-preview-scroll">{{ previewText || "（暂无内容）" }}</pre>
        </div>

        <div class="tg-subcard">
          <div class="tg-sec-head">
            <span class="tg-sub-title">P17 召回透视与模拟诊断（只读）</span>
            <div class="tg-row-actions">
              <select v-model="diagScene" class="tg-select">
                <option value="">自动判定场景</option>
                <option value="casual">日常闲聊</option>
                <option value="technical">工作 / 技术</option>
              </select>
              <UiButton variant="outline" :disabled="diagLoading" @click="runDiagnosis">{{ diagLoading ? "模拟中…" : "模拟本轮召回" }}</UiButton>
            </div>
          </div>
          <input v-model="diagQueryText" class="tg-input" placeholder="输入想验证的用户提问…" @keyup.enter="runDiagnosis" />
          <div v-if="diagResult" class="tg-stack">
            <div class="tg-filter-chips">
              <span class="tg-pill">场景 {{ diagResult.scene }}</span>
              <span class="tg-pill">向量 {{ formatVectorMode(diagResult.vectorPrep.mode) }} · {{ diagResult.vectorPrep.elapsedMs }}ms</span>
              <span class="tg-pill">渲染/覆盖 {{ diagResult.renderedFactCount }}/{{ diagResult.coveredFactCount }}</span>
              <span class="tg-pill">动态预算 {{ diagResult.usedChars }}/{{ diagResult.budget }} 字</span>
              <span class="tg-pill" :class="diagResult.placement === 'inline' ? '' : 'pill-green'">
                {{ diagResult.placement === "inline" ? "系统原位模式" : "尾部护缓存模式" }}
              </span>
            </div>
            <div class="eng-table-wrap">
              <table class="eng-table">
                <thead>
                  <tr><th>#</th><th>ID / 主题</th><th>字面·语义·融合</th><th>通道</th><th>状态/落选</th></tr>
                </thead>
                <tbody>
                  <tr v-for="item in pagedTrace" :key="item.id" :class="{ hit: item.selected }">
                    <td>{{ item.rank }}</td>
                    <td>{{ item.id }} <strong v-if="item.key">{{ item.key }}</strong></td>
                    <td>{{ item.lex.toFixed(2) }} · {{ item.sem === null ? "—" : item.sem.toFixed(2) }} · <b>{{ item.fused.toFixed(2) }}</b></td>
                    <td>{{ formatScoreChannel(item.channel) }}</td>
                    <td>{{ item.selected ? formatAbsorbedBadge(item.absorbedInto) : formatDropReason(item.dropReason) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <TimeGrainPagination :total="diagResult.trace.length" v-model:page="pagers.diagTrace.page" v-model:page-size="pagers.diagTrace.pageSize" :size-options="[10, 20, 50]" />
          </div>
          <div v-if="recentDiagnostics.length > 0" class="tg-stack">
            <span class="tg-muted">最近实时请求摘要（{{ recentDiagnostics.length }} 条）</span>
            <div v-for="d in recentDiagnostics.slice(0, 5)" :key="d.requestId" class="tg-muted">
              {{ formatTime(d.timestamp) }} · {{ d.conversationId }} · {{ d.scene }} · {{ formatVectorMode(d.vectorPrep.mode) }} {{ d.vectorPrep.elapsedMs }}ms · {{ d.usedChars }}/{{ d.budget }} 字
              <span v-if="d.placement === 'tail'" class="tg-pill pill-green" style="margin-left: 0.35rem;">
                {{ d.systemPrefixStable ? `尾部护缓存 · 前缀恒定 (${d.systemPrefixStreak || 2}轮)` : "尾部护缓存 · 首轮锚定" }}
              </span>
              <span v-else-if="d.placement === 'inline'" class="tg-pill" style="margin-left: 0.35rem;">系统原位</span>
            </div>
          </div>
        </div>

        <h4 class="tg-sec-title">最近实际注入记录（{{ detail.injectionLogs.length }}）</h4>
        <details v-for="log in pagedInjections" :key="log.id" class="tg-details-fold eng-log-item">
          <summary>{{ formatTime(log.created_at) }} · {{ log.conversation_id }} · {{ log.scene }} · {{ log.char_count }} 字（心{{ log.affect_count }}/惦{{ log.thread_count }}/记{{ log.fact_count }}/药{{ log.pill_count }}）</summary>
          <pre class="tg-preview-box">{{ log.preview_text }}</pre>
        </details>
        <TimeGrainPagination :total="detail.injectionLogs.length" v-model:page="pagers.injectionLogs.page" v-model:page-size="pagers.injectionLogs.pageSize" :size-options="[8, 16, 30]" />
      </div>
    </div>

    <!-- 反刍 dryRun 预览弹窗 -->
    <div v-if="reflectDryRunDialog && reflectDryRunResult" class="tg-modal-mask" @click.self="reflectDryRunDialog = false">
      <div class="tg-modal-box">
        <h3 class="tg-hero-title">反刍预览（dryRun，不会落库）</h3>
        <div class="tg-filter-chips">
          <span class="tg-pill">{{ reflectDryRunResult.status }}</span>
          <span v-if="reflectDryRunResult.model" class="tg-pill">{{ reflectDryRunResult.model }}</span>
          <span class="tg-pill">对话 {{ reflectDryRunResult.inputMessages ?? 0 }} · 日记 {{ reflectDryRunResult.inputDiaries ?? 0 }}</span>
        </div>
        <p v-if="reflectDryRunResult.summary" class="tg-row-desc">{{ reflectDryRunResult.summary }}</p>
        <div v-if="reflectDryRunResult.applied" class="tg-filter-chips">
          <span v-for="(b, idx) in parseReflectApplied(reflectDryRunResult.applied).badges" :key="idx" class="tg-pill" :class="b.tone">{{ b.label }}</span>
        </div>
        <div class="tg-modal-actions">
          <UiButton variant="outline" @click="reflectDryRunDialog = false">关闭</UiButton>
          <UiButton v-if="reflectDryRunResult.status !== 'skipped'" variant="primary" :disabled="busy" @click="reflectDryRunDialog = false; runReflectNow()">确认正式落库</UiButton>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.eng-drawer { width: min(64rem, 100%); }
.eng-inline-wrap { width: 100%; }
.eng-divider { height: 1px; background: var(--soul-border); margin: 0.1rem 0; }
.eng-title { font-size: 1.04rem; }
.eng-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
  gap: 0.55rem;
}
.eng-kpi {
  display: flex;
  flex-direction: column;
  gap: 0.16rem;
  padding: 0.65rem 0.85rem;
  border-radius: 0.7rem;
  border: 1px solid var(--soul-border);
  background: color-mix(in srgb, var(--soul-subcard-bg) 75%, transparent);
}
.eng-kpi strong { font-size: 1.15rem; font-variant-numeric: tabular-nums; }
.eng-spectrum-track {
  display: flex;
  height: 0.62rem;
  border-radius: 999px;
  overflow: hidden;
  background: rgba(148, 163, 184, 0.16);
}
.eng-spectrum-seg { height: 100%; }
.eng-dot {
  display: inline-block;
  width: 0.45rem;
  height: 0.45rem;
  border-radius: 50%;
}
.eng-table-wrap { overflow-x: auto; }
.eng-table { width: 100%; border-collapse: collapse; font-size: 0.76rem; }
.eng-table th, .eng-table td {
  padding: 0.36rem 0.5rem;
  border-bottom: 1px solid var(--soul-border);
  text-align: left;
}
.eng-table tr.hit { background: color-mix(in srgb, #10b981 9%, transparent); }
.eng-log-item {
  padding: 0.35rem 0.6rem;
  border-radius: 0.6rem;
  border: 1px solid var(--soul-border);
}
</style>
