<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  timeGrainApi,
  type ActivityExperienceItem,
  type FootprintActionView,
  type FootprintOutcomeView,
  type OutcomePreviewResponse,
} from "@/api/timeGrain";

const props = withDefaults(
  defineProps<{
    item: ActivityExperienceItem;
    showAgent?: boolean;
    defaultExpanded?: boolean;
  }>(),
  {
    showAgent: true,
    defaultExpanded: false,
  },
);

const emit = defineEmits<{
  (e: "select-agent", agentId: string): void;
}>();

const expanded = ref(props.defaultExpanded);
const showAuxSteps = ref(false);
const showTechRefs = ref(false);
const detailLoading = ref(false);
const liveItem = ref<ActivityExperienceItem | null>(null);

const previewOpen = ref(false);
const previewLoading = ref(false);
const previewError = ref("");
const previewData = ref<OutcomePreviewResponse | null>(null);

let detailSeq = 0;
let previewSeq = 0;

watch(
  () => [props.item.id, props.item.createdAt, props.item.headline],
  () => {
    detailSeq += 1;
    liveItem.value = null;
    detailLoading.value = false;
  },
);

const viewItem = computed(() => liveItem.value || props.item);
const primaryActions = computed(() => viewItem.value.actions.filter((a) => !a.isAuxiliary));
const auxActions = computed(() => viewItem.value.actions.filter((a) => a.isAuxiliary));

const TRIGGER_LABELS: Record<string, string> = {
  floor: "保底唤醒",
  continuation: "待续跟进",
  manual: "手动触发",
  autonomous: "自主记录",
  proactive_heartbeat: "主动问候",
  proactive_echo: "惦记回响",
  proactive_share: "作品分享",
  proactive_spark: "灵光分享",
  proactive_leisure_share: "闲暇分享",
  proactive_contact: "主动联系",
};

const SETTLEMENT_TONES: Record<string, string> = {
  completed: "tone-green",
  rest_after_activity: "tone-amber",
  explicit_rest: "tone-muted",
  no_detected_activity: "tone-indigo",
  evidence_unavailable: "tone-rose",
  error: "tone-rose",
  legacy_summary: "tone-muted",
};

const EXEC_STATUS_LABELS: Record<string, string> = {
  success: "成功",
  failure: "失败",
  running: "执行中",
  unknown: "未知",
};

const OUTCOME_KIND_LABELS: Record<string, string> = {
  diary: "日记",
  work: "作品",
  interest: "兴趣",
  thread: "惦记",
  continuation: "待续书签",
  forum: "论坛",
  share: "新话题分享",
  diary_mtime_hint: "文件线索",
};

const NOTEBOOK_KIND_LABELS: Record<string, string> = {
  personal_main: "个人日记本",
  personal_knowledge: "知识日记本",
  shared: "共享目录",
  other: "其他目录",
};

function formatTime(val: number | string | null | undefined): string {
  if (!val) return "未知时间";
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function evidenceBadge(): { label: string; tone: string } {
  const it = viewItem.value;
  if (it.recordSource === "disabled") return { label: "记录源未启用", tone: "tone-rose" };
  if (it.recordSource === "query_error") return { label: "记录查询异常", tone: "tone-rose" };
  if (it.coverage === "legacy_summary") return { label: "历史汇总（无逐笔记录）", tone: "tone-muted" };
  if (it.coverage === "window_reconstructed") return { label: "窗口回溯候选", tone: "tone-amber" };
  if (it.associationLevel === "direct") return { label: "直接回执关联", tone: "tone-green" };
  if (it.associationLevel === "window_candidate") return { label: "同成员窗口候选", tone: "tone-amber" };
  if (it.actions.length === 0 && it.outcomes.length === 0) return { label: "无调用记录", tone: "tone-muted" };
  return { label: "记录已核对", tone: "tone-indigo" };
}

function categoryIcon(cat: string): string {
  const map: Record<string, string> = {
    search: "travel_explore",
    reading: "menu_book",
    diary: "edit_note",
    creation: "palette",
    music: "music_note",
    entertainment: "casino",
    forum: "forum",
    share: "chat_bubble",
    soul: "favorite",
    auxiliary: "build",
  };
  return map[cat] || "bolt";
}

function actionHeading(act: FootprintActionView): string {
  return act.summary || act.tool;
}

const auxSummaryLabel = computed(() => {
  const counts = new Map<string, number>();
  for (const a of auxActions.value) {
    const label = a.summary.replace(/（[^）]*）$/g, "").trim() || a.tool;
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  const top = Array.from(counts.entries())
    .slice(0, 2)
    .map(([k, n]) => (n > 1 ? `${k} ×${n}` : k))
    .join("、");
  return `展开 ${auxActions.value.length} 项辅助准备步骤${top ? `（${top}）` : ""}`;
});

async function toggleExpand() {
  expanded.value = !expanded.value;
  if (expanded.value && !liveItem.value && !viewItem.value.isLegacy && viewItem.value.actions.length > 0 && !detailLoading.value) {
    const seq = ++detailSeq;
    detailLoading.value = true;
    try {
      const res = await timeGrainApi.getFootprintDetail(viewItem.value.id);
      if (seq === detailSeq && res?.item) liveItem.value = res.item;
    } catch {
      // Keep snapshot projection on offline/error without breaking UX.
    } finally {
      if (seq === detailSeq) detailLoading.value = false;
    }
  }
}

async function openOutcomePreview(o: FootprintOutcomeView) {
  const seq = ++previewSeq;
  previewOpen.value = true;
  previewLoading.value = true;
  previewError.value = "";
  previewData.value = null;
  try {
    const data = await timeGrainApi.getOutcomePreview(viewItem.value.agentId, {
      kind: o.kind,
      id: o.id || o.topicId || o.postUid || undefined,
      folder: o.folder,
      file: o.fileName,
    });
    if (seq !== previewSeq) return;
    previewData.value = data;
  } catch (err) {
    if (seq !== previewSeq) return;
    previewError.value = err instanceof Error ? err.message : "暂时无法读取成果内容";
  } finally {
    if (seq === previewSeq) previewLoading.value = false;
  }
}
</script>

<template>
  <article class="exp-card" :class="{ expanded }">
    <div class="exp-head" @click="toggleExpand">
      <div class="exp-main">
        <div class="exp-meta-row">
          <button
            v-if="showAgent"
            type="button"
            class="agent-chip"
            title="切换查看该成员的完整档案"
            @click.stop="emit('select-agent', viewItem.agentId)"
          >
            {{ viewItem.agentId }}
          </button>
          <span class="exp-time">{{ formatTime(viewItem.occurredAt) }}</span>
          <span class="exp-pill">{{ TRIGGER_LABELS[viewItem.triggerKind] || viewItem.triggerKind }}</span>
          <span class="exp-pill" :class="SETTLEMENT_TONES[viewItem.settlementReason] || 'tone-muted'">
            {{ viewItem.settlementReasonLabel }}
          </span>
          <span class="exp-pill" :class="evidenceBadge().tone">
            {{ evidenceBadge().label }}
          </span>
          <span v-if="viewItem.serendipity" class="exp-pill tone-indigo">无界漫游</span>
          <span v-if="viewItem.unauthorizedShareAttempt" class="exp-pill tone-amber">未授权分享已拦截</span>
          <span v-if="viewItem.concurrentUserTurn" class="exp-pill tone-amber">同期有用户对话</span>
        </div>

        <h4 class="exp-headline">{{ viewItem.headline }}</h4>

        <div class="exp-tags-row">
          <span v-for="label in viewItem.categoryLabels" :key="label" class="exp-cat-tag">{{ label }}</span>
          <span v-for="topic in viewItem.exploredTopics.slice(0, 3)" :key="topic" class="exp-topic-tag">
            # {{ topic }}
          </span>
          <span v-if="viewItem.searchResultCandidateCount > 0" class="exp-hint">
            搜索返回 {{ viewItem.searchResultCandidateCount }} 条候选
          </span>
          <span v-if="viewItem.fetchedCount > 0" class="exp-hint">
            实际获取 {{ viewItem.fetchedCount }} 份资料
          </span>
          <span v-if="viewItem.outcomes.length > 0" class="exp-hint">
            记录成果 {{ viewItem.outcomes.filter((o) => o.verified).length }} 项
          </span>
          <span v-if="viewItem.isLegacy && viewItem.toolUsedLegacy && viewItem.actions.length === 0" class="exp-hint">
            历史工具汇总：{{ viewItem.toolUsedLegacy }}
          </span>
        </div>
        <p v-if="viewItem.error" class="exp-err">{{ viewItem.error }}</p>
      </div>

      <button type="button" class="exp-toggle-btn" :aria-expanded="expanded" @click.stop="toggleExpand">
        <span class="material-symbols-outlined" aria-hidden="true">{{ expanded ? "expand_less" : "expand_more" }}</span>
        <span>{{ expanded ? "收起" : "过程" }}</span>
      </button>
    </div>

    <div v-if="expanded" class="exp-body">
      <div v-if="detailLoading" class="exp-muted">正在核对最新宿主状态…</div>

      <!-- 1. 过程时间线 -->
      <section class="exp-section">
        <div class="exp-sec-title">
          <span class="material-symbols-outlined mini-icon" aria-hidden="true">timeline</span>
          过程时间线
        </div>
        <div v-if="primaryActions.length === 0 && auxActions.length === 0" class="exp-muted">
          {{
            viewItem.isLegacy
              ? "这是升级前的历史汇总记录，未留存逐笔时间线与具体参数（不会据此补造次数或命令）。"
              : viewItem.recordSource !== "available"
                ? "宿主工具调用记录源未启用或查询异常，无法还原逐笔步骤。"
                : viewItem.explicitRest
                  ? "本次明确选择安静休息，未执行外部操作。"
                  : "本次未检出具体的外部工具步骤。"
          }}
        </div>

        <ol v-if="primaryActions.length > 0" class="exp-timeline">
          <li v-for="(act, idx) in primaryActions" :key="act.recordId || `${act.tool}-${idx}`" class="tl-step">
            <span class="tl-dot" :class="`st-${act.executionStatus}`">
              <span class="material-symbols-outlined" aria-hidden="true">{{ categoryIcon(act.category) }}</span>
            </span>
            <div class="tl-content">
              <div class="tl-line">
                <span class="tl-time">{{ formatTime(act.startedAtMs || act.startedAt) }}</span>
                <strong class="tl-title">{{ actionHeading(act) }}</strong>
                <span class="exp-pill tiny" :class="act.executionStatus === 'success' ? 'tone-green' : act.executionStatus === 'failure' ? 'tone-rose' : 'tone-amber'">
                  {{ EXEC_STATUS_LABELS[act.executionStatus] || act.executionStatus }}
                </span>
                <span class="exp-pill tiny" :class="act.association === 'direct' ? 'tone-green' : 'tone-amber'">
                  {{ act.associationLabel }}
                </span>
                <span v-if="act.hostRecordState === 'expired_in_host'" class="exp-pill tiny tone-muted">
                  宿主原记录已过期
                </span>
              </div>

              <!-- 搜索查询词与返回候选标题（严格区分于实际获取资料） -->
              <div v-if="act.detail?.queries && act.detail.queries.length > 0" class="tl-sub-box">
                <span class="sub-label">查询词：</span>
                <span v-for="q in act.detail.queries" :key="q" class="query-chip">{{ q }}</span>
              </div>
              <div v-if="act.detail?.results && act.detail.results.length > 0" class="tl-sub-box col">
                <span class="sub-label">搜索返回候选（未代表全部已阅读）：</span>
                <ul class="cand-list">
                  <li v-for="(r, ri) in act.detail.results" :key="ri">
                    <span>{{ r.title }}</span>
                    <span v-if="r.host" class="host-hint">· {{ r.host }}</span>
                  </li>
                </ul>
              </div>
              <div v-if="act.category === 'search' && act.detail?.formatDegraded && act.executionStatus === 'success'" class="exp-muted tiny">
                注：返回文本格式未完整解析或已截断，仅展示已核实字段。
              </div>
              <div v-if="act.category === 'diary' && act.detail?.indexStatus === 'queued'" class="exp-muted tiny">
                已写入文件；知识库索引排队中（不等同已完成检索入库）。
              </div>
              <div v-if="act.category === 'music' && act.detail?.missingSong" class="exp-muted tiny">
                未取得曲目名参数，不推测具体歌曲。
              </div>
            </div>
          </li>
        </ol>

        <!-- 可折叠辅助步骤（保留真实笔数与顺序） -->
        <div v-if="auxActions.length > 0" class="aux-wrap">
          <button type="button" class="link-btn" @click="showAuxSteps = !showAuxSteps">
            {{ showAuxSteps ? "收起辅助准备步骤" : auxSummaryLabel }}
          </button>
          <ul v-if="showAuxSteps" class="aux-list">
            <li v-for="(act, idx) in auxActions" :key="act.recordId || `aux-${idx}`">
              <span class="tl-time">{{ formatTime(act.startedAtMs || act.startedAt) }}</span>
              <span>{{ act.summary }}</span>
              <span class="host-hint">({{ act.tool }} · {{ EXEC_STATUS_LABELS[act.executionStatus] || act.executionStatus }})</span>
            </li>
          </ul>
        </div>
      </section>

      <!-- 2. 留下的成果 -->
      <section v-if="viewItem.outcomes.length > 0" class="exp-section">
        <div class="exp-sec-title">
          <span class="material-symbols-outlined mini-icon" aria-hidden="true">inventory_2</span>
          留下的成果与关联
        </div>
        <div class="outcome-grid">
          <div v-for="(o, idx) in viewItem.outcomes" :key="`${o.kind}-${o.id || o.fileName || idx}`" class="outcome-item">
            <div class="outcome-top">
              <span class="exp-pill tiny" :class="o.verified ? 'tone-green' : 'tone-amber'">
                {{ OUTCOME_KIND_LABELS[o.kind] || o.kind }}
              </span>
              <strong>{{ o.title }}</strong>
              <span v-if="o.notebookKind" class="host-hint">
                {{ NOTEBOOK_KIND_LABELS[o.notebookKind] || "" }} · {{ o.folder }}
              </span>
              <span v-if="o.state === 'withdrawn'" class="exp-pill tiny tone-rose">已撤回</span>
              <span v-if="o.indexStatus === 'queued'" class="exp-pill tiny tone-indigo">索引排队中</span>
            </div>
            <div class="outcome-bottom">
              <span class="rel-hint">{{ o.relationLabel }}</span>
              <span v-if="o.fileName" class="host-hint">{{ o.fileName }}</span>
              <button
                v-if="o.previewable && o.state !== 'withdrawn' && o.state !== 'missing'"
                type="button"
                class="link-btn"
                @click="openOutcomePreview(o)"
              >
                查看内容
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- 3. 成员自述（独立来源） -->
      <section v-if="viewItem.selfReports.length > 0" class="exp-section">
        <div class="exp-sec-title">
          <span class="material-symbols-outlined mini-icon" aria-hidden="true">format_quote</span>
          成员自述（独立来源，不替代执行证据）
        </div>
        <div v-for="(sr, idx) in viewItem.selfReports" :key="sr.id || idx" class="self-report-box">
          <span>{{ sr.summary }}</span>
          <span class="host-hint">{{ formatTime(sr.at) }}</span>
        </div>
      </section>

      <!-- 4. 技术凭据（默认折叠） -->
      <div class="tech-wrap">
        <button type="button" class="link-btn muted" @click="showTechRefs = !showTechRefs">
          {{ showTechRefs ? "收起技术凭据" : "查看技术凭据（记录 ID / 覆盖度）" }}
        </button>
        <div v-if="showTechRefs" class="tech-box">
          <div>活动编号：<code>{{ viewItem.id }}</code> · 结算时间：{{ formatTime(viewItem.createdAt) }} · 覆盖度：<code>{{ viewItem.coverage }}</code></div>
          <div v-if="viewItem.possibleRelatedActivityId">弱关联提示：可能与 <code>{{ viewItem.possibleRelatedActivityId }}</code> 时间相近（未强行合并）</div>
          <div v-if="viewItem.verifiedTopicId">已核验话题：<code>{{ viewItem.verifiedTopicId }}</code></div>
          <div v-if="viewItem.sourceLogs.length > 1">
            已归组记录：{{ viewItem.sourceLogs.map((s) => `${s.id}(${s.triggerKind})`).join("、") }}
          </div>
          <div v-if="viewItem.actions.length > 0" class="tech-recs">
            <div v-for="(a, i) in viewItem.actions" :key="a.recordId || i">
              <code>{{ a.recordId || "no-id" }}</code> · {{ a.tool }} · source=<code>{{ a.sourceNode || "unknown" }}</code> · {{ a.executionStatus }} · {{ a.association }}
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 受控成果只读预览弹窗 -->
    <div v-if="previewOpen" class="preview-backdrop" @click.self="previewOpen = false">
      <div class="preview-modal" role="dialog" aria-modal="true">
        <div class="preview-head">
          <div>
            <strong>{{ previewData?.title || previewData?.fileName || "成果预览" }}</strong>
            <span v-if="previewData?.folder" class="host-hint" style="margin-left: 0.5rem;">{{ previewData.folder }}</span>
          </div>
          <button type="button" class="link-btn" @click="previewOpen = false">关闭</button>
        </div>
        <div v-if="previewLoading" class="exp-muted">正在安全读取内容…</div>
        <div v-else-if="previewError" class="exp-err">{{ previewError }}</div>
        <div v-else-if="previewData && previewData.state !== 'ok'" class="exp-muted">
          {{ previewData.message || previewData.content || "当前内容不可预览。" }}
        </div>
        <div v-else-if="previewData" class="preview-body">
          <pre class="preview-pre">{{ previewData.content }}</pre>
          <p v-if="previewData.truncated" class="exp-muted tiny">内容较长，仅展示前段只读预览。</p>
        </div>
      </div>
    </div>
  </article>
</template>

<style scoped>
.exp-card {
  border: 1px solid color-mix(in srgb, var(--primary-text) 12%, var(--border-color));
  border-radius: 0.75rem;
  background: var(--surface-overlay-soft, transparent);
  padding: 0.78rem 0.92rem;
  transition: border-color 0.16s ease;
}
.exp-card.expanded {
  border-color: color-mix(in srgb, #f59e0b 45%, var(--border-color));
}
.exp-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 0.75rem;
  cursor: pointer;
}
.exp-main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 0.35rem; }
.exp-meta-row, .exp-tags-row, .tl-line, .outcome-top, .outcome-bottom, .tl-sub-box {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.36rem;
}
.tl-sub-box.col { flex-direction: column; align-items: flex-start; gap: 0.2rem; }
.agent-chip {
  border: 1px solid color-mix(in srgb, #f59e0b 45%, var(--border-color));
  background: color-mix(in srgb, #f59e0b 14%, transparent);
  color: var(--primary-text);
  border-radius: 999px;
  padding: 0.08rem 0.55rem;
  font-size: 0.76rem;
  font-weight: 600;
  cursor: pointer;
}
.exp-time, .tl-time { font-size: 0.74rem; color: var(--secondary-text); font-variant-numeric: tabular-nums; }
.exp-headline { margin: 0; font-size: 0.93rem; font-weight: 600; color: var(--primary-text); line-height: 1.42; }
.exp-pill {
  font-size: 0.71rem;
  padding: 0.06rem 0.44rem;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--primary-text) 14%, var(--border-color));
  color: var(--secondary-text);
}
.exp-pill.tiny { font-size: 0.67rem; padding: 0.02rem 0.36rem; }
.tone-green { background: color-mix(in srgb, #10b981 14%, transparent); border-color: color-mix(in srgb, #10b981 36%, transparent); color: color-mix(in srgb, #059669 80%, var(--primary-text)); }
.tone-amber { background: color-mix(in srgb, #f59e0b 14%, transparent); border-color: color-mix(in srgb, #f59e0b 36%, transparent); color: color-mix(in srgb, #d97706 80%, var(--primary-text)); }
.tone-indigo { background: color-mix(in srgb, #6366f1 14%, transparent); border-color: color-mix(in srgb, #6366f1 36%, transparent); color: color-mix(in srgb, #4f46e5 80%, var(--primary-text)); }
.tone-rose { background: color-mix(in srgb, #ef4444 13%, transparent); border-color: color-mix(in srgb, #ef4444 36%, transparent); color: color-mix(in srgb, #dc2626 80%, var(--primary-text)); }
.tone-muted { opacity: 0.82; }
.exp-cat-tag {
  font-size: 0.72rem;
  padding: 0.05rem 0.42rem;
  border-radius: 0.35rem;
  background: color-mix(in srgb, var(--primary-text) 7%, transparent);
  color: var(--primary-text);
}
.exp-topic-tag { font-size: 0.73rem; color: color-mix(in srgb, #d97706 75%, var(--primary-text)); }
.exp-hint, .host-hint, .rel-hint { font-size: 0.73rem; color: var(--secondary-text); }
.exp-err { margin: 0.15rem 0 0; font-size: 0.76rem; color: #dc2626; }
.exp-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.15rem;
  padding: 0.2rem 0.5rem;
  border-radius: 0.45rem;
  border: 1px solid color-mix(in srgb, var(--primary-text) 14%, var(--border-color));
  background: transparent;
  color: var(--secondary-text);
  font-size: 0.75rem;
  cursor: pointer;
  white-space: nowrap;
}
.exp-body {
  margin-top: 0.7rem;
  padding-top: 0.7rem;
  border-top: 1px dashed color-mix(in srgb, var(--primary-text) 14%, var(--border-color));
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
.exp-section { display: flex; flex-direction: column; gap: 0.42rem; }
.exp-sec-title {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--secondary-text);
}
.mini-icon { font-size: 0.98rem; }
.exp-muted { font-size: 0.78rem; color: var(--secondary-text); }
.exp-muted.tiny { font-size: 0.72rem; }
.exp-timeline { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.55rem; }
.tl-step { display: flex; gap: 0.55rem; align-items: flex-start; }
.tl-dot {
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--primary-text) 8%, transparent);
  color: var(--secondary-text);
}
.tl-dot .material-symbols-outlined { font-size: 0.9rem; }
.tl-dot.st-success { background: color-mix(in srgb, #10b981 15%, transparent); color: #059669; }
.tl-dot.st-failure { background: color-mix(in srgb, #ef4444 14%, transparent); color: #dc2626; }
.tl-content { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 0.25rem; }
.tl-title { font-size: 0.82rem; color: var(--primary-text); font-weight: 500; }
.tl-sub-box { font-size: 0.75rem; padding-left: 0.1rem; }
.sub-label { color: var(--secondary-text); font-size: 0.72rem; }
.query-chip {
  padding: 0.06rem 0.42rem;
  border-radius: 0.35rem;
  background: color-mix(in srgb, #38bdf8 13%, transparent);
  color: var(--primary-text);
  font-size: 0.73rem;
}
.cand-list { margin: 0; padding-left: 1.1rem; font-size: 0.74rem; color: var(--primary-text); display: flex; flex-direction: column; gap: 0.14rem; }
.aux-wrap { margin-top: 0.15rem; }
.aux-list { margin: 0.3rem 0 0; padding-left: 1.1rem; font-size: 0.74rem; color: var(--secondary-text); display: flex; flex-direction: column; gap: 0.18rem; }
.outcome-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: 0.48rem; }
.outcome-item {
  border: 1px solid color-mix(in srgb, var(--primary-text) 10%, var(--border-color));
  border-radius: 0.55rem;
  padding: 0.5rem 0.65rem;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}
.outcome-bottom { justify-content: space-between; }
.self-report-box {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
  font-size: 0.78rem;
  padding: 0.4rem 0.6rem;
  border-left: 3px solid color-mix(in srgb, #f59e0b 65%, transparent);
  background: color-mix(in srgb, var(--primary-text) 4%, transparent);
  border-radius: 0 0.4rem 0.4rem 0;
}
.link-btn {
  border: none;
  background: transparent;
  padding: 0;
  color: color-mix(in srgb, #d97706 85%, var(--primary-text));
  font-size: 0.74rem;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.link-btn.muted { color: var(--secondary-text); text-decoration: none; }
.tech-wrap { padding-top: 0.2rem; }
.tech-box {
  margin-top: 0.35rem;
  padding: 0.5rem 0.65rem;
  border-radius: 0.45rem;
  background: color-mix(in srgb, var(--primary-text) 4%, transparent);
  font-size: 0.72rem;
  color: var(--secondary-text);
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
  word-break: break-all;
}
.tech-recs { display: flex; flex-direction: column; gap: 0.14rem; margin-top: 0.2rem; }
.preview-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: rgba(15, 23, 42, 0.52);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.preview-modal {
  width: min(44rem, 100%);
  max-height: 82vh;
  overflow: auto;
  border-radius: 0.85rem;
  border: 1px solid color-mix(in srgb, var(--primary-text) 18%, var(--border-color));
  background: var(--card-bg, var(--bg-color, #1f2937));
  padding: 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}
.preview-head { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
.preview-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 0.82rem;
  line-height: 1.55;
  color: var(--primary-text);
  background: color-mix(in srgb, var(--primary-text) 4%, transparent);
  padding: 0.75rem;
  border-radius: 0.5rem;
}
</style>
