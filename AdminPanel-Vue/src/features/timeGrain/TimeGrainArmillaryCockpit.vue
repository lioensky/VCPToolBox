<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import UiButton from "@/components/ui/UiButton.vue";
import {
  timeGrainApi,
  type AgentDetailResponse,
  type MoodHandoverItem,
} from "@/api/timeGrain";
import {
  ArmillaryEngine,
  type ArmillaryFramePayload,
  type ProjectedAxisPole,
  type ProjectedStar,
  type ProjectedTensionMid,
} from "./armillaryEngine";
import {
  astrolabeHoursTo,
  astrolabeValAt,
  buildClientAstrolabeStars,
  formatRelativeAge,
  projectClientMoodSpectrum,
} from "./timeGrainShared";

const props = defineProps<{
  detail: AgentDetailResponse;
  active: boolean;
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: "action", payload: { fn: () => Promise<unknown>; okMsg: string }): void;
}>();

const cockpitEl = ref<HTMLDivElement | null>(null);
const centerStageEl = ref<HTMLDivElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);

const hours = ref(0);
const playing = ref(false);
const lockView = ref(false);
const selectedId = ref<string | null>(null);
const hoveredId = ref<string | null>(null);
const hoveredTensionKey = ref<string | null>(null);
const tickBase = ref(Date.now());
const composerOpen = ref(false);
const affectForm = reactive({ mood: "", reason: "", intensity: 0.6 });

const cockpitW = ref(1160);
const cockpitH = ref(560);
const engineMode = ref<"webgl" | "canvas2d">("webgl");
const coreLabelOffset = ref(42);
let pendingPick: { x: number; y: number; id: string; pointer: number } | null = null;

const projectedStars = ref<ProjectedStar[]>([]);
const projectedTensions = ref<ProjectedTensionMid[]>([]);
const projectedAxes = ref<ProjectedAxisPole[]>([]);

// Cached DOM anchors relative to cockpitEl (never queried inside RAF)
interface CachedAnchor {
  ax: number;
  ay: number;
  onRight: boolean;
}
const cardAnchors = ref<Record<string, CachedAnchor>>({});
const stageOffset = ref({ x: 0, y: 0, w: 520, h: 360 });
const cardEls = new Map<string, HTMLElement>();

let engine: ArmillaryEngine | null = null;
let playRaf = 0;
let playLastTs = 0;
let lastHandoverKey = "";
let resizeObs: ResizeObserver | null = null;

function setCardEl(id: string, el: unknown) {
  if (el instanceof HTMLElement) cardEls.set(id, el);
  else cardEls.delete(id);
}

watch(
  () => props.detail.agentId,
  () => {
    hours.value = 0;
    playing.value = false;
    selectedId.value = null;
    hoveredId.value = null;
    hoveredTensionKey.value = null;
    pendingPick = null;
    lastHandoverKey = '';
    projectedStars.value = [];
    projectedTensions.value = [];
    engine?.setHoveredTension(null);
    engine?.resetView();
    tickBase.value = Date.now();
    composerOpen.value = false;
    void nextTick(() => measureLayout());
  },
);

const stars = computed(() => buildClientAstrolabeStars(props.detail, tickBase.value));

const spectrum = computed(() =>
  projectClientMoodSpectrum(stars.value, hours.value, props.detail.multimodal.spectrum),
);

const displayStageCounts = computed(() => {
  if (spectrum.value.isProjected) {
    return {
      active: spectrum.value.activeCount,
      echo: spectrum.value.echoCount,
      tooltip: `当前推演时刻（T+${hours.value.toFixed(1)}h）星图内情绪统计`,
    };
  }
  const totalActive = props.detail.affects.active.length;
  const totalEcho = props.detail.affects.echo.length;
  const shown = stars.value.length;
  const total = totalActive + totalEcho;
  return {
    active: totalActive,
    echo: totalEcho,
    tooltip: total > shown
      ? `共在燃 ${totalActive} · 余韵 ${totalEcho}（星仪展示最强的 ${shown} 颗）`
      : `当前在燃 ${totalActive} · 余韵 ${totalEcho}`,
  };
});

const leadColor = computed(() => {
  const ranked = stars.value
    .map((s) => ({ s, v: astrolabeValAt(s, hours.value) }))
    .sort((a, b) => b.v - a.v);
  return ranked[0] && ranked[0].v >= 0.1 ? ranked[0].s.color : "#38bdf8";
});

const rawById = computed(() => new Map((props.detail.affects.raw ?? []).map((r) => [r.id, r])));

// Nebula aura tint dynamically balances warm vs cool weight
const nebulaStyle = computed(() => {
  const warmW = stars.value
    .filter((s) => s.valence > 0.12 || s.kind === "embarrassment" || s.kind === "sheepish")
    .reduce((sum, s) => sum + astrolabeValAt(s, hours.value), 0);
  const coolW = stars.value
    .filter((s) => s.valence < -0.12 && s.kind !== "embarrassment" && s.kind !== "sheepish")
    .reduce((sum, s) => sum + astrolabeValAt(s, hours.value), 0);
  const warmOp = Math.min(0.24, 0.05 + warmW * 0.11).toFixed(3);
  const coolOp = Math.min(0.24, 0.05 + coolW * 0.11).toFixed(3);
  return {
    "--nebula-warm": `rgba(245, 158, 11, ${warmOp})`,
    "--nebula-cool": `rgba(56, 189, 248, ${coolOp})`,
    "--lead-color": leadColor.value,
  };
});

// Balanced left vs right wings (strictly <= 3 per side so cards NEVER overlap)
const wingSplit = computed(() => {
  const list = stars.value.slice(0, 6);
  const byX = list.slice().sort((a, b) => a.valence - b.valence || a.angle - b.angle || a.id.localeCompare(b.id));
  const leftCount = Math.ceil(byX.length / 2);
  const leftRaw = byX.slice(0, leftCount);
  const rightRaw = byX.slice(leftCount);
  const sortByY = (arr: typeof list) =>
    arr.slice().sort((a, b) => b.arousal - a.arousal || b.initAtNow - a.initAtNow);
  return {
    left: sortByY(leftRaw),
    right: sortByY(rightRaw),
  };
});

const projectedStarMap = computed(() => new Map(projectedStars.value.map((p) => [p.id, p])));

// Only the selected label moves to avoid collisions. The projected data never move for layout.
const focusBadge = computed(() => {
  const id = hoveredId.value || selectedId.value;
  const point = id ? projectedStarMap.value.get(id) : undefined;
  if (!point || point.stage === 'faded') return null;
  const { w, h } = stageOffset.value;
  if (w < 138 || h < 130 || point.x < 0 || point.x > w || point.y < 0 || point.y > h) return null;
  const star = stars.value.find(s => s.id === id);
  const text = `${star?.shortLabel || point.label.slice(0, 5)} · ${point.pct}%`;
  const width = Math.min(128, w - 14);
  const candidates = [[1,-1],[-1,-1],[1,1],[-1,1],[0,-2],[0,2]];
  let best = { x: w / 2, y: 50, cost: Infinity };
  for (const [dx, dy] of candidates) {
    const x = Math.min(w - width / 2 - 5, Math.max(width / 2 + 5, point.x + dx * (width / 2 + 10)));
    const y = Math.min(h - 44, Math.max(45, point.y + dy * 28));
    const covers = (px: number, py: number, pad = 0) => Math.abs(px - x) < width / 2 + pad && Math.abs(py - y) < 13 + pad;
    let cost = Math.hypot(x - point.x, y - point.y);
    if (covers(w / 2, h / 2, coreLabelOffset.value - 8) || covers(w / 2, h / 2 + coreLabelOffset.value, 10)) cost += 900;
    for (const p of projectedStars.value) if (p.stage !== 'faded' && covers(p.x, p.y, 9)) cost += 180;
    for (const pole of projectedAxes.value) if (pole.opacity && covers(pole.x, pole.y, 8)) cost += 100;
    if (cost < best.cost) best = { x, y, cost };
  }
  return best.cost >= 900 ? null : { ...best, width, text, point };
});

const activeTensionWhisper = computed(() => {
  const key = hoveredTensionKey.value;
  if (!key) {
    const vibrating = projectedTensions.value.find((t) => t.vibration > 0.06);
    if (!vibrating) return null;
    return vibrating;
  }
  return projectedTensions.value.find((t) => t.key === key) || null;
});

function measureLayout() {
  const root = cockpitEl.value;
  if (!root) return;
  const cRect = root.getBoundingClientRect();
  if (root.clientWidth <= 0 || root.clientHeight <= 0) return;
  // SVG overlays use the padding box, not the outer border rectangle.
  const originX = cRect.left + root.clientLeft;
  const originY = cRect.top + root.clientTop;
  cockpitW.value = root.clientWidth;
  cockpitH.value = root.clientHeight;

  if (centerStageEl.value) {
    const sRect = centerStageEl.value.getBoundingClientRect();
    stageOffset.value = {
      x: sRect.left - originX,
      y: sRect.top - originY,
      w: sRect.width,
      h: sRect.height,
    };
  }

  const nextAnchors: Record<string, CachedAnchor> = {};
  const leftIds = new Set(wingSplit.value.left.map((s) => s.id));
  for (const [id, el] of cardEls.entries()) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const onRight = !leftIds.has(id);
    nextAnchors[id] = {
      ax: onRight ? r.left - originX : r.right - originX,
      ay: r.top - originY + r.height * 0.5,
      onRight,
    };
  }
  cardAnchors.value = nextAnchors;
}

// Keep this threshold in sync with the named inline-size container below.
const isWideThreeCol = computed(() => cockpitW.value >= 860);

interface LeaderLineItem {
  id: string;
  color: string;
  sx: number;
  sy: number;
  ax: number;
  ay: number;
  elbowX: number;
  isFocus: boolean;
}

const leaderLines = computed<LeaderLineItem[]>(() => {
  if (!isWideThreeCol.value || stars.value.length === 0) return [];
  const off = stageOffset.value;
  const anchors = cardAnchors.value;
  const focusId = hoveredId.value || selectedId.value || stars.value[0]?.id || null;
  const out: LeaderLineItem[] = [];
  for (const p of projectedStars.value) {
    const anc = anchors[p.id];
    if (!anc || p.stage === 'faded') continue;
    const sx = off.x + p.x;
    const sy = off.y + p.y;
    const elbowX = anc.onRight ? anc.ax - 20 : anc.ax + 20;
    out.push({
      id: p.id,
      color: p.color,
      sx,
      sy,
      ax: anc.ax,
      ay: anc.ay,
      elbowX,
      isFocus: p.id === focusId,
    });
  }
  return out;
});

function handleProject(payload: ArmillaryFramePayload) {
  engineMode.value = payload.engine;
  coreLabelOffset.value = payload.coreLabelOffset;
  projectedStars.value = payload.stars;
  projectedTensions.value = payload.tensions;
  projectedAxes.value = payload.axes;
  hoveredTensionKey.value = payload.hoveredTensionKey;
}

function pushEngineState() {
  if (!engine) return;
  engine.updateState({
    stars: stars.value,
    tensionPairs: spectrum.value.tension.pairs,
    hours: hours.value,
    focusId: selectedId.value || stars.value[0]?.id || null,
    hoveredId: hoveredId.value,
    leadColor: leadColor.value,
    warmthHint: spectrum.value.warmthHint,
    active: props.active && stars.value.length > 0,
    lockView: lockView.value,
  });
}

function mountEngine() {
  if (!canvasEl.value || engine) return;
  engine = new ArmillaryEngine(canvasEl.value, handleProject);
  pushEngineState();
  measureLayout();
  if (typeof ResizeObserver !== "undefined" && cockpitEl.value) {
    resizeObs = new ResizeObserver(() => measureLayout());
    resizeObs.observe(cockpitEl.value);
    if (centerStageEl.value) resizeObs.observe(centerStageEl.value);
  }
}

function stopPlayLoop() {
  if (playRaf) {
    cancelAnimationFrame(playRaf);
    playRaf = 0;
  }
  playLastTs = 0;
}

function playStep(ts: number) {
  if (!playing.value || !props.active) {
    stopPlayLoop();
    return;
  }
  if (!playLastTs) playLastTs = ts;
  const dt = Math.min(0.05, (ts - playLastTs) / 1000);
  playLastTs = ts;
  let next = hours.value + dt * 2.2;
  if (next > 24) next = 0;
  checkHandoverCrossing(hours.value, next);
  hours.value = next;
  playRaf = requestAnimationFrame(playStep);
}

function checkHandoverCrossing(prevH: number, nextH: number) {
  if (nextH <= prevH) return;
  for (const ho of spectrum.value.handovers) {
    const key = `${ho.fromId}->${ho.toId}`;
    if (prevH < ho.atHours && nextH >= ho.atHours && lastHandoverKey !== key) {
      lastHandoverKey = key;
      engine?.triggerHandoverFlash();
    }
  }
}

watch(playing, (on) => {
  if (on && props.active) {
    lastHandoverKey = "";
    playRaf = requestAnimationFrame(playStep);
  } else {
    stopPlayLoop();
  }
});

watch([stars, hours, selectedId, hoveredId, leadColor, lockView, () => props.active], pushEngineState);
watch([stars, selectedId, () => spectrum.value.shortTags.length, () => spectrum.value.handovers.length], () => {
  void nextTick(measureLayout);
});

function releaseEngine() {
  stopPlayLoop();
  playing.value = false;
  pendingPick = null;
  resizeObs?.disconnect();
  resizeObs = null;
  engine?.dispose();
  engine = null;
  projectedStars.value = [];
  projectedTensions.value = [];
  projectedAxes.value = [];
}

// The stage is conditional. Never retain a renderer bound to a detached canvas.
watch(canvasEl, (canvas, previous) => {
  if (previous) releaseEngine();
  if (canvas) mountEngine();
}, { flush: 'post' });
watch(() => props.active, active => { if (!active) playing.value = false; });
watch(stars, list => {
  if (!list.length) hours.value = 0;
  if (!list.some(s => s.id === selectedId.value)) selectedId.value = null;
  if (!list.some(s => s.id === hoveredId.value)) hoveredId.value = null;
});
onMounted(() => { mountEngine(); measureLayout(); });
onUnmounted(releaseEngine);

function onStagePointerMove(e: PointerEvent) {
  if (!centerStageEl.value) return;
  const r = centerStageEl.value.getBoundingClientRect();
  const lx = e.clientX - r.left;
  const ly = e.clientY - r.top;
  const nx = (lx / Math.max(1, r.width)) * 2 - 1;
  const ny = (ly / Math.max(1, r.height)) * 2 - 1;
  if (pendingPick && Math.hypot(e.clientX - pendingPick.x, e.clientY - pendingPick.y) > 6) pendingPick = null;
  engine?.setParallax(nx, ny);
  engine?.dragMove(e.clientX, e.clientY);
  const hit = engine?.hitTestTensionArc(lx, ly, 16) || null;
  engine?.setHoveredTension(hit ? hit.key : null);
}

function onStagePointerLeave() {
  engine?.setParallax(0, 0);
  engine?.setHoveredTension(null);
}

function onStagePointerDown(e: PointerEvent) {
  if (!e.isPrimary || e.button !== 0 || (e.target as HTMLElement)?.closest('.arm-toolbar')) return;
  pendingPick = null;
  if (centerStageEl.value) {
    const r = centerStageEl.value.getBoundingClientRect();
    const lx = e.clientX - r.left, ly = e.clientY - r.top;
    const hits = projectedStars.value.filter(p => p.stage !== 'faded' && Math.hypot(lx - p.x, ly - p.y) <= Math.max(13, p.radiusPx));
    hits.sort((a, b) => Math.hypot(lx - a.x, ly - a.y) - Math.hypot(lx - b.x, ly - b.y) || a.id.localeCompare(b.id));
    if (hits.length) {
      const next = (hits.findIndex(p => p.id === selectedId.value) + 1) % hits.length;
      pendingPick = { x: e.clientX, y: e.clientY, id: hits[next].id, pointer: e.pointerId };
    } else {
      const hit = engine?.hitTestTensionArc(lx, ly, 15);
      if (hit) { engine?.pluckString(hit.key); selectedId.value = hit.fromId; }
    }
  }
  (e.currentTarget as HTMLElement)?.setPointerCapture?.(e.pointerId);
  engine?.startDrag(e.clientX, e.clientY);
}

function onStagePointerUp(e: PointerEvent) {
  const pick = pendingPick;
  pendingPick = null;
  const stage = e.currentTarget as HTMLElement;
  if (stage.hasPointerCapture?.(e.pointerId)) stage.releasePointerCapture(e.pointerId);
  engine?.endDrag();
  if (e.type === 'pointerup' && pick && pick.pointer === e.pointerId && Math.hypot(e.clientX - pick.x, e.clientY - pick.y) <= 6) {
    focusStarFromTag(pick.id);
  }
}

function onStageWheel(e: WheelEvent) {
  if (!e.shiftKey) return;
  e.preventDefault();
  engine?.nudgeZoom(e.deltaY < 0 ? 0.08 : -0.08);
}

function resetArmillaryView() {
  engine?.resetView();
}

function zoomArmillary(delta: number) {
  engine?.nudgeZoom(delta);
}

function setTime(h: number) {
  checkHandoverCrossing(hours.value, h);
  hours.value = h;
  playing.value = false;
}

function jumpToHandover(ho: MoodHandoverItem) {
  playing.value = false;
  hours.value = ho.atHours;
  selectedId.value = ho.toId;
  engine?.triggerHandoverFlash();
}

function focusStarFromTag(starId: string) {
  selectedId.value = selectedId.value === starId ? null : starId;
  engine?.triggerShockwave();
  void nextTick(() => measureLayout());
}

function cardValPct(id: string, fallbackInit: number): number {
  const p = projectedStarMap.value.get(id);
  if (p) return p.pct;
  return Math.round(fallbackInit * 100);
}

function cardMeta(id: string) {
  const s = stars.value.find((x) => x.id === id);
  const raw = rawById.value.get(id);
  const ts = s?.startedAt || raw?.started_at || s?.updatedAt || raw?.updated_at || 0;
  return {
    sourceText: s?.source === "reflector" || raw?.conversation_id === "reflector" ? "反刍" : "当轮",
    timeText: ts ? formatRelativeAge(ts) : "",
    remEcho: s ? Math.max(0, astrolabeHoursTo(s, 0.3) - hours.value) : 0,
    remFade: s ? Math.max(0, astrolabeHoursTo(s, 0.1) - hours.value) : 0,
  };
}

function submitAffect() {
  if (!affectForm.mood.trim()) return;
  const mood = affectForm.mood.trim();
  const reason = affectForm.reason.trim();
  const intensity = Number(affectForm.intensity) || 0.6;
  emit("action", {
    fn: async () => {
      await timeGrainApi.addAffect(props.detail.agentId, { mood, reason, intensity });
      affectForm.mood = "";
      affectForm.reason = "";
      composerOpen.value = false;
    },
    okMsg: "已记下心境",
  });
}

function resolveAffect(id: string, action: "resolve" | "reappraise") {
  emit("action", {
    fn: () => timeGrainApi.resolveAffect(props.detail.agentId, id, action),
    okMsg: action === "resolve" ? "已标记放下（保留余韵）" : "已重评归零",
  });
}

// P20 v3: describe actual changes rather than duplicating the slider with a chart.
const journeyText = computed(() => {
  const h = hours.value;
  const rows = stars.value.map((star) => ({
    star,
    now: astrolabeValAt(star, 0),
    projected: astrolabeValAt(star, h),
  }));
  if (!rows.length) return '暂无可推演的情绪';
  const rank = (a: typeof rows[number], b: typeof rows[number]) => b.projected - a.projected || a.star.id.localeCompare(b.star.id);
  const first = rows.slice().sort((a, b) => b.now - a.now || a.star.id.localeCompare(b.star.id))[0];
  const leading = rows.slice().sort(rank)[0];
  const focus = rows.find(row => row.star.id === (hoveredId.value || selectedId.value)) || first;
  const name = (row: typeof focus) => row.star.shortLabel || row.star.label;
  const pct = (v: number) => v > 0 && v < 0.005 ? '<1%' : `${Math.round(v * 100)}%`;
  const stage = (v: number) => v >= 0.30 ? '在燃' : v >= 0.10 ? '余韵' : '淡出';
  const eta = astrolabeHoursTo(focus.star, focus.projected >= 0.30 ? 0.30 : 0.10) - h;
  const next = focus.projected < 0.10 ? '' : `，约 ${Math.max(0, eta).toFixed(1)} 小时后${focus.projected >= 0.30 ? '转为余韵' : '淡出'}`;
  const neutral = Math.hypot(focus.star.valence, focus.star.arousal - 0.5, focus.star.zAxis) < 1e-6;
  const axis = neutral ? ' · 三轴中性，无指向' : '';
  if (h <= 0.05) return `${name(focus)} ${pct(focus.now)} · ${stage(focus.now)}${next}${axis}`;
  const change = `${name(focus)} ${pct(focus.now)} → ${pct(focus.projected)} · ${stage(focus.projected)}`;
  if (leading.projected < 0.10) return `${change}，所有情绪均已淡出`;
  if (Math.abs(first.projected - leading.projected) < 1e-6 && first.star.id !== leading.star.id) return `${change}，${name(first)}与${name(leading)}并列`;
  if (first.star.id !== leading.star.id) return `${change}，${name(leading)}衰减较慢，现为最强`;
  return `${change}${next}${axis}`;
});

function polarityClass(s: { kind: string; valence: number }): string {
  if (s.kind === "embarrassment" || s.kind === "sheepish") return "pol-shy";
  if (s.valence > 0.12) return "pol-warm";
  if (s.valence < -0.12) return "pol-cool";
  return "pol-neutral";
}
</script>

<template>
  <div ref="cockpitEl" class="arm-holo-cockpit" :style="nebulaStyle">
    <!-- Decorative FUI corner reticles -->
    <span class="fui-corner tl" aria-hidden="true" />
    <span class="fui-corner tr" aria-hidden="true" />
    <span class="fui-corner bl" aria-hidden="true" />
    <span class="fui-corner br" aria-hidden="true" />

    <!-- Cross-column 45° glowing leader lines (SVG over whole cockpit, zero pointer events) -->
    <svg
      v-if="isWideThreeCol && leaderLines.length > 0"
      class="arm-leaders"
      :viewBox="`0 0 ${cockpitW} ${cockpitH}`"
      aria-hidden="true"
    >
      <g v-for="ln in leaderLines" :key="`ln-${ln.id}`">
        <polyline
          :points="`${ln.sx.toFixed(1)},${ln.sy.toFixed(1)} ${ln.elbowX.toFixed(1)},${ln.ay.toFixed(1)} ${ln.ax.toFixed(1)},${ln.ay.toFixed(1)}`"
          fill="none"
          :stroke="ln.color"
          :stroke-opacity="ln.isFocus ? 0.77 : 0.24"
          :stroke-width="ln.isFocus ? 1.35 : 0.85"
        />
        <circle :cx="ln.sx" :cy="ln.sy" :r="ln.isFocus ? 4 : 2.5" :fill="ln.color" />
        <circle :cx="ln.ax" :cy="ln.ay" r="2.2" :fill="ln.color" :opacity="ln.isFocus ? 0.95 : 0.55" />
      </g>
    </svg>

    <!-- 三栏一体：左翼心情列 · 中央全息浑天星冕 · 右翼心情列 -->
    <div class="arm-grid" :class="{ 'is-single': stars.length === 0 }">
      <!-- 左翼心情列表（最多 3 张，Flex 纵排零重叠） -->
      <aside class="arm-wing left-wing">
        <div class="wing-head">
          <span class="wing-title">
            <span class="wing-dot cool-dot" />
            左翼星录
          </span>
          <span class="wing-count">{{ wingSplit.left.length }}</span>
        </div>

        <div v-if="wingSplit.left.length > 0" class="wing-list">
          <div
            v-for="star in wingSplit.left"
            :key="star.id"
            :ref="(el) => setCardEl(star.id, el)"
            class="mood-card"
            :class="[
              polarityClass(star),
              {
                focused: (hoveredId || selectedId || stars[0]?.id) === star.id,
                expanded: selectedId === star.id,
              },
            ]"
            :style="{ '--star-color': star.color }"
            @pointerenter="hoveredId = star.id"
            @pointerleave="hoveredId = null"
            @click="focusStarFromTag(star.id)"
          >
            <div class="mc-head">
              <span class="mc-dot" />
              <strong class="mc-label">{{ star.label }}</strong>
              <span class="mc-pct">{{ cardValPct(star.id, star.initAtNow) }}%</span>
            </div>
            <p class="mc-reason">{{ star.reason || "（未注明缘由）" }}</p>
            <div class="mc-meta">
              <span class="mc-axis">{{ star.axisTag }}</span>
              <span>t½ {{ star.halfLifeH }}h</span>
              <span v-if="cardMeta(star.id).timeText">{{ cardMeta(star.id).timeText }}</span>
            </div>
            <div v-if="selectedId === star.id" class="mc-actions" @click.stop>
              <button type="button" class="mc-act" :disabled="busy" @click="resolveAffect(star.id, 'resolve')">放下</button>
              <button type="button" class="mc-act danger" :disabled="busy" @click="resolveAffect(star.id, 'reappraise')">归零</button>
              <span v-if="cardMeta(star.id).remEcho > 0.05" class="mc-eta">{{ cardMeta(star.id).remEcho.toFixed(1) }}h→余韵</span>
              <span v-else-if="cardMeta(star.id).remFade > 0.05" class="mc-eta">{{ cardMeta(star.id).remFade.toFixed(1) }}h→平复</span>
            </div>
          </div>
        </div>
        <div v-else class="wing-empty">左侧星轨澄明</div>
      </aside>

      <!-- 常驻星冕与天枢心核，时间推演共用同一空间 -->
      <div class="arm-center">
        <!-- 悬浮全息星冕 HUD（融于星空，无厚灰框） -->
        <header class="center-crown">
          <div class="cc-top-row">
            <h2 class="cc-agent">{{ detail.agentId }}</h2>
            <span class="cc-headline" :style="{ color: leadColor }">{{ spectrum.humanHeadline }}</span>
            <span v-if="spectrum.isProjected" class="tg-pill pill-warm">T+{{ hours.toFixed(1) }}h</span>
            <span v-if="detail.meta.paused" class="tg-pill pill-rose">已暂停</span>
          </div>
          <div class="cc-tags-row">
            <button
              v-for="tag in spectrum.shortTags"
              :key="`st-${tag.starId}-${tag.label}`"
              type="button"
              class="cc-mood-tag"
              :class="tag.polarity"
              :style="{ '--tag-color': tag.color }"
              @click="focusStarFromTag(tag.starId)"
            >
              <span class="cc-tag-dot" />
              {{ tag.label }} {{ tag.pct }}%
            </button>
            <span class="cc-count-pill" :title="displayStageCounts.tooltip">在燃 {{ displayStageCounts.active }} · 余韵 {{ displayStageCounts.echo }}</span>
            <span v-if="activeTensionWhisper" class="cc-tension-whisper">
              ✦ {{ activeTensionWhisper.fromLabel.slice(0, 6) }} ↔ {{ activeTensionWhisper.toLabel.slice(0, 6) }}
            </span>
          </div>
        </header>

        <!-- 3D 东方浑天仪主视窗 -->
        <div
          v-if="stars.length > 0"
          ref="centerStageEl"
          class="arm-stage"
          @pointermove="onStagePointerMove"
          @pointerleave="onStagePointerLeave"
          @pointerdown="onStagePointerDown"
          @pointerup="onStagePointerUp"
          @pointercancel="onStagePointerUp"
          @dblclick="resetArmillaryView"
          @wheel="onStageWheel"
        >
          <canvas ref="canvasEl" class="arm-canvas" aria-label="三维心境星仪。天枢是固定的三维呼吸星云与灵枢光缕心核。点选情绪星查看强度和衰减，拖拽旋转，双击归位。" />
          <div class="tianshu-name" :style="{ top: `calc(50% + ${coreLabelOffset}px)` }" aria-hidden="true">
            <span class="tianshu-line"></span><strong>天枢</strong><span class="tianshu-line"></span>
          </div>
          <template v-if="focusBadge">
            <svg class="focus-stem" aria-hidden="true" width="100%" height="100%">
              <line :x1="focusBadge.point.x" :y1="focusBadge.point.y" :x2="focusBadge.x" :y2="focusBadge.y" :stroke="focusBadge.point.color" stroke-opacity=".76" />
              <circle :cx="focusBadge.point.x" :cy="focusBadge.point.y" r="10" :stroke="focusBadge.point.color" fill="none" />
            </svg>
            <span class="focus-badge" :style="{ left: `${focusBadge.x}px`, top: `${focusBadge.y}px`, maxWidth: `${focusBadge.width}px`, borderColor: focusBadge.point.color }">{{ focusBadge.text }}</span>
          </template>

          <!-- 3D Rotating Axis Poles -->
          <span
            v-for="ax in projectedAxes"
            :key="ax.id"
            class="axis-pole"
            :style="{
              left: `${ax.x.toFixed(1)}px`,
              top: `${ax.y.toFixed(1)}px`,
              color: ax.color,
              opacity: ax.opacity.toFixed(2),
            }"
            aria-hidden="true"
          >
            {{ ax.label }}
          </span>

          <!-- Subtle Top-Left Telemetry & Top-Right View Controls -->
          <span class="arm-tele-tag">心境星冕 · {{ engineMode === 'webgl' ? '三维浑天' : '投影模式' }}</span>
          <div class="arm-toolbar">
            <button type="button" class="arm-tool-btn" :class="{ active: lockView }" :aria-pressed="lockView" :aria-label="lockView ? '解除视角锁定' : '锁定视角'" title="锁定视角（关闭自动回正）" @click="lockView = !lockView">
              <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">{{ lockView ? "lock" : "lock_open" }}</span>
            </button>
            <button type="button" class="arm-tool-btn" aria-label="视角归位" title="归位（双击也可）" @click="resetArmillaryView">
              <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">center_focus_strong</span>
            </button>
            <button type="button" class="arm-tool-btn" title="放大" @click="zoomArmillary(0.12)">+</button>
            <button type="button" class="arm-tool-btn" title="缩小" @click="zoomArmillary(-0.12)">−</button>
          </div>

          <div class="arm-hint">点星看走势 · 拖拽旋转 · 双击归位<template v-if="projectedTensions.length"> · 点弧拨弦</template></div>
        </div>

        <div v-else class="arm-zen-center">
          <span class="material-symbols-outlined tg-zen-icon" aria-hidden="true">spa</span>
          <span>此刻心镜澄明，暂无在燃或余韵情绪。点右上「+ 记一笔心境」，星仪便会点亮。</span>
        </div>

      <!-- 24h 推演：时间轴与自然语言读数，保留交接节点 -->
        <div v-if="stars.length > 0" class="center-dock">
          <div class="dock-controls">
            <div class="dock-btns">
              <button type="button" class="dock-chip" :class="{ active: playing }" @click="playing = !playing">
                <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">{{ playing ? "pause" : "play_arrow" }}</span>
                {{ playing ? "暂停" : "推演" }}
              </button>
              <button
                v-for="tk in [0, 6, 12, 24]"
                :key="tk"
                type="button"
                class="dock-chip"
                :class="{ active: Math.abs(hours - tk) < 0.15 }"
                @click="setTime(tk)"
              >
                {{ tk === 0 ? "此刻" : `+${tk}h` }}
              </button>
            </div>
            <div class="dock-slider-wrap">
              <input v-model.number="hours" type="range" min="0" max="24" step="0.1" aria-label="24小时时间推演" class="dock-slider" @input="playing = false" />
              <span class="dock-readout">{{ hours <= 0.05 ? "此刻" : `+${hours.toFixed(1)}h` }}</span>
            </div>
          </div>

        <div class="journey-summary">
          <span class="journey-time">{{ hours > 0.05 ? '衰减推演' : '此刻' }}</span>
          <span class="journey-text">{{ journeyText }}</span>
        </div>
          <div class="journey-legend" aria-label="星仪读图说明">
            <span>距天枢越近，情绪越强</span>
            <span><i class="jl-tether" aria-hidden="true"></i>心电向心</span>
            <span><i class="jl-arc" aria-hidden="true"></i>弧弦交汇</span>
            <span>虚线 · 后续衰减</span>
          </div>
          <details class="arm-guide">
            <summary>怎么看星位、脉冲和走势？</summary>
            <p><b>天枢</b>是固定的三维心核，不是另一份情绪。双股三维五线谱与星云微雾随此刻情绪起伏、冷暖和星位方向自然塑形，拖动视角时也会立体旋转。它不代表生理心率，也不改变后台心跳。</p>
            <p><b>方向看性质，远近看强度。</b>X 轴是冷暖，Y 轴是动静，Z 轴是牵系与独思。拖动只改变视角，星点重合时可以连续点选，或点两翼卡片。三轴都中性时只读强度，不指定方向。</p>
            <p><b>心电弦</b>把在燃的星连向天枢，波形随情绪起伏变化（热烈呈利落心电尖峰，沉静呈柔缓声波），波峰撞入五线谱时点亮谱线共鸣。<b>弧弦</b>表示两份情绪间的张力，两端的脉冲在弧顶相遇。</p>
            <p><b>推演</b>假设没有新事件。每过一个半衰期，强度减半；实线尾迹是已推演的路，虚线是余下的路。强度低于 30% 转为余韵，低于 10% 淡出。接棒表示另一份情绪变得相对更强，不一定是它在增强。</p>
          </details>

          <div v-if="spectrum.handovers.length > 0" class="dock-handovers">
            <button
              v-for="ho in spectrum.handovers"
              :key="`hob-${ho.fromId}-${ho.toId}`"
              type="button"
              class="dock-ho-btn"
              @click="jumpToHandover(ho)"
            >
              ◆ +{{ ho.atHours }}h「{{ ho.toLabel.slice(0, 8) }}」接棒「{{ ho.fromLabel.slice(0, 8) }}」
            </button>
          </div>
        </div>
      </div>

      <!-- 右翼心情列表（最多 3 张）+ 舱内记一笔入口 -->
      <aside class="arm-wing right-wing">
        <div class="wing-head">
          <span class="wing-title">
            <span class="wing-dot warm-dot" />
            右翼星录
            <span class="wing-count">{{ wingSplit.right.length }}</span>
          </span>
          <button
            type="button"
            class="wing-add-btn"
            :class="{ active: composerOpen }"
            @click="composerOpen = !composerOpen"
          >
            <span class="material-symbols-outlined tg-mini-icon" aria-hidden="true">{{ composerOpen ? "close" : "add_reaction" }}</span>
            {{ composerOpen ? "收起" : "记一笔" }}
          </button>
        </div>

        <div v-if="composerOpen || stars.length === 0" class="wing-composer">
          <input v-model="affectForm.mood" placeholder="情绪词（如：开心、害羞、歉疚）" class="wing-input" />
          <input v-model="affectForm.reason" placeholder="缘由说明" class="wing-input" />
          <div class="wing-comp-row">
            <label class="wing-int-label">强度 <input v-model.number="affectForm.intensity" type="number" step="0.1" min="0.1" max="1" class="wing-num" /></label>
            <UiButton variant="primary" :disabled="busy" @click="submitAffect">记下</UiButton>
          </div>
        </div>

        <div v-if="wingSplit.right.length > 0" class="wing-list">
          <div
            v-for="star in wingSplit.right"
            :key="star.id"
            :ref="(el) => setCardEl(star.id, el)"
            class="mood-card"
            :class="[
              polarityClass(star),
              {
                focused: (hoveredId || selectedId || stars[0]?.id) === star.id,
                expanded: selectedId === star.id,
              },
            ]"
            :style="{ '--star-color': star.color }"
            @pointerenter="hoveredId = star.id"
            @pointerleave="hoveredId = null"
            @click="focusStarFromTag(star.id)"
          >
            <div class="mc-head">
              <span class="mc-dot" />
              <strong class="mc-label">{{ star.label }}</strong>
              <span class="mc-pct">{{ cardValPct(star.id, star.initAtNow) }}%</span>
            </div>
            <p class="mc-reason">{{ star.reason || "（未注明缘由）" }}</p>
            <div class="mc-meta">
              <span class="mc-axis">{{ star.axisTag }}</span>
              <span>t½ {{ star.halfLifeH }}h</span>
              <span v-if="cardMeta(star.id).timeText">{{ cardMeta(star.id).timeText }}</span>
            </div>
            <div v-if="selectedId === star.id" class="mc-actions" @click.stop>
              <button type="button" class="mc-act" :disabled="busy" @click="resolveAffect(star.id, 'resolve')">放下</button>
              <button type="button" class="mc-act danger" :disabled="busy" @click="resolveAffect(star.id, 'reappraise')">归零</button>
              <span v-if="cardMeta(star.id).remEcho > 0.05" class="mc-eta">{{ cardMeta(star.id).remEcho.toFixed(1) }}h→余韵</span>
              <span v-else-if="cardMeta(star.id).remFade > 0.05" class="mc-eta">{{ cardMeta(star.id).remFade.toFixed(1) }}h→平复</span>
            </div>
          </div>
        </div>
        <div v-else-if="!composerOpen" class="wing-empty">右侧星轨澄明</div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.arm-holo-cockpit {
  position: relative;
  box-sizing: border-box;
  container: tg-armillary / inline-size;
  isolation: isolate;
  width: 100%;
  min-width: 0;
  border-radius: 1.1rem;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--lead-color, #f59e0b) 23%, rgba(148, 163, 184, 0.32));
  background:
    radial-gradient(ellipse 44% 72% at 22% 49%, var(--nebula-cool, rgba(56, 189, 248, 0.12)), transparent 76%),
    radial-gradient(ellipse 44% 72% at 78% 49%, var(--nebula-warm, rgba(245, 158, 11, 0.12)), transparent 76%),
    radial-gradient(ellipse 42% 75% at 50% 44%, #14263d 0%, #0b1527 48%, #060c1a 78%, #030711 100%);
  box-shadow: inset 0 0 4rem rgba(0, 0, 0, 0.54), 0 0.85rem 2.2rem rgba(0, 0, 0, 0.32);
  color: #f1f5f9;
}
.arm-holo-cockpit *,
.arm-holo-cockpit *::before,
.arm-holo-cockpit *::after {
  box-sizing: border-box;
}

.fui-corner {
  position: absolute;
  width: 0.9rem;
  height: 0.9rem;
  pointer-events: none;
  z-index: 4;
  border-color: rgba(251, 191, 36, 0.48);
  border-style: solid;
}

.fui-corner.tl {
  top: 0.45rem;
  left: 0.45rem;
  border-width: 1.5px 0 0 1.5px;
  border-top-left-radius: 0.35rem;
}

.fui-corner.tr {
  top: 0.45rem;
  right: 0.45rem;
  border-width: 1.5px 1.5px 0 0;
  border-top-right-radius: 0.35rem;
}

.fui-corner.bl {
  bottom: 0.45rem;
  left: 0.45rem;
  border-width: 0 0 1.5px 1.5px;
  border-bottom-left-radius: 0.35rem;
}

.fui-corner.br {
  bottom: 0.45rem;
  right: 0.45rem;
  border-width: 0 1.5px 1.5px 0;
  border-bottom-right-radius: 0.35rem;
}

.arm-leaders {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 2;
}

/* The chart follows its actual available width, including in a narrow admin shell. */
.arm-grid {
  position: relative;
  z-index: 3;
  display: grid;
  grid-template-columns: max(13.5rem, 20%) minmax(0, 1fr) max(13.5rem, 20%);
  align-items: stretch;
  min-width: 0;
  min-height: 33rem;
}
.arm-grid:not(.is-single) {
  /* 40% of inline size is a 2.5:1 stage. Content can still expand naturally. */
  min-height: clamp(35rem, 40cqi, 68rem);
}
.arm-wing {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: .72rem;
  padding: clamp(.85rem, 1.05cqi, 1.4rem) clamp(.72rem, .92cqi, 1.3rem);
  background: linear-gradient(180deg, rgba(5, 12, 25, .50), rgba(7, 14, 27, .20) 52%, rgba(5, 11, 22, .46));
}

.left-wing {
  border-right: 1px solid rgba(148, 163, 184, 0.14);
}

.right-wing {
  border-left: 1px solid rgba(148, 163, 184, 0.14);
}

.wing-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.wing-title {
  display: inline-flex;
  align-items: center;
  gap: 0.34rem;
  font-size: 0.74rem;
  font-weight: 700;
  letter-spacing: 0.06em;
  color: rgba(203, 213, 225, 0.82);
}

.wing-dot {
  width: 0.42rem;
  height: 0.42rem;
  border-radius: 50%;
}

.wing-dot.cool-dot {
  background: #38bdf8;
  box-shadow: 0 0 0.45rem #38bdf8;
}

.wing-dot.warm-dot {
  background: #f59e0b;
  box-shadow: 0 0 0.45rem #f59e0b;
}

.wing-count {
  font-size: 0.68rem;
  color: rgba(148, 163, 184, 0.8);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.wing-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.2rem;
  padding: 0.18rem 0.56rem;
  border-radius: 999px;
  border: 1px solid rgba(251, 191, 36, 0.42);
  background: rgba(245, 158, 11, 0.12);
  color: #fde68a;
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
}

.wing-add-btn:hover,
.wing-add-btn.active {
  background: rgba(245, 158, 11, 0.24);
  border-color: rgba(251, 191, 36, 0.76);
}

.wing-composer {
  display: flex;
  flex-direction: column;
  gap: 0.38rem;
  padding: 0.55rem;
  border-radius: 0.68rem;
  border: 1px dashed rgba(251, 191, 36, 0.42);
  background: rgba(8, 14, 28, 0.68);
}

.wing-input,
.wing-num {
  padding: 0.3rem 0.5rem;
  border-radius: 0.44rem;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(4, 8, 18, 0.78);
  color: #f1f5f9;
  font-size: 0.75rem;
  outline: none;
}

.wing-input:focus,
.wing-num:focus {
  border-color: rgba(251, 191, 36, 0.65);
}

.wing-comp-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
}

.wing-int-label {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  font-size: 0.72rem;
  color: #cbd5e1;
}

.wing-num {
  width: 3.6rem;
}

.wing-list {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: clamp(.72rem, 1.1cqi, 1.55rem);
  flex: 1;
  min-width: 0;
}

.wing-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 0.76rem;
  color: rgba(148, 163, 184, 0.55);
}

.mood-card {
  position: relative;
  min-width: 0;
  padding: clamp(.65rem, .78cqi, 1.05rem) clamp(.72rem, .82cqi, 1.12rem);
  border-radius: 0.74rem;
  border: 1px solid color-mix(in srgb, var(--star-color) 36%, rgba(148, 163, 184, 0.16));
  border-left: 3px solid var(--star-color);
  background: rgba(8, 15, 30, 0.76);
  backdrop-filter: blur(10px);
  cursor: pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
}

.mood-card:hover,
.mood-card.focused {
  border-color: var(--star-color);
  box-shadow: 0 0 1.05rem color-mix(in srgb, var(--star-color) 30%, transparent);
  transform: translateY(-1px);
}

.mc-head {
  display: flex;
  align-items: center;
  gap: 0.34rem;
}

.mc-dot {
  width: 0.46rem;
  height: 0.46rem;
  border-radius: 50%;
  background: var(--star-color);
  box-shadow: 0 0 0.45rem var(--star-color);
  flex-shrink: 0;
}

.mc-label {
  flex: 1;
  min-width: 0;
  font-size: 0.8rem;
  font-weight: 700;
  color: #f8fafc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mc-pct {
  font-size: 0.76rem;
  font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--star-color);
}

.mc-reason {
  margin: 0.28rem 0 0.26rem;
  font-size: 0.72rem;
  line-height: 1.4;
  color: #cbd5e1;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.mood-card.expanded .mc-reason {
  -webkit-line-clamp: 6;
}

.mc-meta {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.67rem;
  color: #94a3b8;
  flex-wrap: wrap;
}

.mc-axis {
  padding: 0.02rem 0.34rem;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--star-color) 42%, transparent);
  color: var(--star-color);
  font-weight: 600;
}

.mc-actions {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  margin-top: 0.4rem;
  padding-top: 0.34rem;
  border-top: 1px solid rgba(148, 163, 184, 0.2);
}

.mc-act {
  padding: 0.14rem 0.48rem;
  border-radius: 0.42rem;
  border: 1px solid rgba(251, 191, 36, 0.48);
  background: rgba(245, 158, 11, 0.15);
  color: #fde68a;
  font-size: 0.69rem;
  cursor: pointer;
}

.mc-act.danger {
  border-color: rgba(251, 113, 133, 0.48);
  background: rgba(244, 63, 94, 0.14);
  color: #fda4af;
}

.mc-eta {
  margin-left: auto;
  font-size: 0.66rem;
  color: #94a3b8;
}

/* Center Stage */
.arm-center {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: clamp(.75rem, 1cqi, 1.4rem) clamp(.7rem, .95cqi, 1.35rem) .85rem;
  gap: clamp(.42rem, .54cqi, .82rem);
}
.center-crown {
  position: relative;
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: .38rem;
  text-align: center;
  min-width: 0;
  z-index: 1;
}
.center-crown::after {
  content: '';
  width: min(68%, 27rem);
  height: 1px;
  margin-top: .08rem;
  background: linear-gradient(90deg, transparent, rgba(126, 192, 225, .25) 32%, rgba(239, 202, 142, .34) 53%, rgba(226, 173, 98, .18) 70%, transparent);
  pointer-events: none;
}

.cc-top-row {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.cc-agent {
  margin: 0;
  font-size: 1.02rem;
  font-weight: 700;
  color: #f8fafc;
}

.cc-headline {
  font-size: 1.04rem;
  font-weight: 700;
  letter-spacing: 0.02em;
  text-shadow: 0 0 0.85rem color-mix(in srgb, var(--lead-color) 42%, transparent);
}

.cc-tags-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.32rem;
  flex-wrap: wrap;
}

.cc-mood-tag {
  display: inline-flex;
  align-items: center;
  gap: 0.24rem;
  padding: 0.1rem 0.48rem;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--tag-color) 45%, transparent);
  background: color-mix(in srgb, var(--tag-color) 13%, rgba(8, 14, 28, 0.72));
  color: #f1f5f9;
  font-size: 0.7rem;
  font-weight: 600;
  cursor: pointer;
}

.cc-mood-tag:hover {
  border-color: var(--tag-color);
  background: color-mix(in srgb, var(--tag-color) 24%, rgba(8, 14, 28, 0.8));
}

.cc-tag-dot {
  width: 0.36rem;
  height: 0.36rem;
  border-radius: 50%;
  background: var(--tag-color);
}

.cc-count-pill {
  font-size: 0.69rem;
  color: rgba(203, 213, 225, 0.72);
  padding: 0.08rem 0.38rem;
}

.cc-tension-whisper {
  font-size: 0.7rem;
  color: #fde68a;
  padding: 0.08rem 0.46rem;
  border-radius: 999px;
  border: 1px solid rgba(253, 230, 138, 0.4);
  background: rgba(245, 158, 11, 0.14);
}

.arm-stage {
  position: relative;
  /* Allocate remaining height to the real canvas rather than padding the shell. */
  flex: 1 0 auto;
  min-height: clamp(21.5rem, 24cqi, 45rem);
  min-width: 0;
  width: 100%;
  user-select: none;
  touch-action: none;
  cursor: grab;
  isolation: isolate;
  overflow: hidden;
  background:
    radial-gradient(ellipse 31% 47% at 50% 50%, rgba(30, 64, 99, .23), transparent 94%),
    radial-gradient(ellipse 48% 52% at 50% 50%, rgba(6, 13, 29, .52), transparent 100%);
}
.arm-stage::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  pointer-events: none;
  background:
    radial-gradient(ellipse 17% 30% at 50% 50%, rgba(2, 6, 16, .48), transparent 94%),
    radial-gradient(ellipse 33% 48% at 50% 50%, transparent 48%, rgba(109, 178, 239, .035) 72%, transparent 98%);
}

.arm-stage:active {
  cursor: grabbing;
}

.arm-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
}

.axis-pole {
  position: absolute;
  transform: translate(-50%, -50%);
  font-size: 0.84rem;
  line-height: 1.3;
  font-weight: 600;
  letter-spacing: .08em;
  padding: .08rem .22rem;
  border-radius: .3rem;
  background: rgba(3, 10, 23, .54);
  pointer-events: none;
  text-shadow: 0 1px 2px #020711, 0 0 .42rem rgba(0, 0, 0, .92);
  white-space: nowrap;
}

.arm-tele-tag {
  position: absolute;
  top: 0.25rem;
  left: 0.25rem;
  font-size: .7rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: rgba(202, 218, 238, .86);
  letter-spacing: .085em;
  pointer-events: none;
}

.arm-toolbar {
  position: absolute;
  top: 0.15rem;
  right: 0.15rem;
  display: inline-flex;
  gap: 0.24rem;
}

.arm-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 1.75rem;
  height: 1.75rem;
  padding: 0 .36rem;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.3);
  background: rgba(8, 14, 28, 0.66);
  backdrop-filter: blur(6px);
  color: #e2e8f0;
  font-size: 0.72rem;
  cursor: pointer;
}

.arm-tool-btn:hover,
.arm-tool-btn.active {
  border-color: rgba(251, 191, 36, .76);
  color: #fde68a;
  background: rgba(65, 46, 22, .64);
}
.arm-tool-btn:focus-visible,
.dock-chip:focus-visible {
  outline: 2px solid #99d9f9;
  outline-offset: 2px;
}

.arm-hint {
  position: absolute;
  bottom: 0.12rem;
  left: 50%;
  transform: translateX(-50%);
  font-size: 0.72rem;
  color: #c1d2e8;
  white-space: nowrap;
  pointer-events: none;
}

.arm-zen-center {
  flex: 1;
  min-height: 18rem;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  color: #cbd5e1;
  font-size: 0.84rem;
  text-align: center;
  padding: 1rem;
}

/* Time navigation and plain-language interpretation */
.center-dock {
  position: relative;
  display: flex;
  flex: 0 0 auto;
  align-self: center;
  flex-direction: column;
  min-width: 0;
  width: 100%;
  max-width: 68rem;
  gap: .32rem;
  padding: .54rem .8rem .5rem;
  border-radius: .88rem;
  border: 1px solid rgba(148, 176, 206, .19);
  background: linear-gradient(145deg, rgba(10, 23, 42, .80), rgba(5, 12, 25, .74));
  box-shadow: inset 0 1px 0 rgba(196, 222, 255, .045);
  backdrop-filter: blur(8px);
}

.dock-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
  flex-wrap: wrap;
}

.dock-btns {
  display: flex;
  gap: 0.24rem;
  align-items: center;
}

.dock-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.18rem;
  padding: 0.14rem 0.46rem;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(15, 23, 42, 0.6);
  color: #cbd5e1;
  font-size: 0.69rem;
  font-weight: 600;
  cursor: pointer;
}

.dock-chip.active {
  border-color: rgba(251, 191, 36, 0.7);
  color: #fde68a;
  background: rgba(245, 158, 11, 0.16);
}

.dock-slider-wrap {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  flex: 1;
  min-width: 9rem;
}

.dock-slider {
  flex: 1;
  accent-color: #f59e0b;
  cursor: pointer;
}

.dock-readout {
  min-width: 2.8rem;
  text-align: right;
  font-size: 0.72rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-weight: 700;
  color: #fde68a;
}

.tianshu-name {
  position: absolute;
  z-index: 2;
  inset-inline-start: 50%;
  transform: translate(-50%, -50%);
  display: inline-flex;
  align-items: center;
  gap: .48rem;
  pointer-events: none;
  user-select: none;
  color: #f3dfb9;
  font-family: 'STKaiti', 'KaiTi', 'Noto Serif SC', serif;
  font-size: 1rem;
  white-space: nowrap;
  text-shadow: 0 0 .18rem #020711, 0 0 .45rem #020711, 0 0 .75rem rgba(249, 198, 116, .28);
}
.tianshu-name strong { letter-spacing: .34em; padding-inline-start: .34em; font-weight: 600; }
.tianshu-line { position: relative; width: 1.55rem; height: 1px; background: linear-gradient(90deg, transparent, rgba(231, 201, 143, .68)); }
.tianshu-line::after {
  content: '';
  position: absolute;
  inset-inline-end: 0;
  top: 50%;
  width: .22rem;
  height: .22rem;
  transform: translateY(-50%) rotate(45deg);
  background: #e2c89c;
}
.tianshu-line:last-child { transform: rotate(180deg); }
.journey-summary {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: .48rem;
  min-width: 0;
  padding-block: .36rem .12rem;
  color: #e4edf9;
  font-size: .8rem;
  line-height: 1.55;
  font-variant-numeric: tabular-nums;
}
.journey-time { color: #f6cf8b; flex-shrink: 0; font-weight: 600; }
.journey-text { min-width: 0; overflow-wrap: anywhere; }
.journey-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: .18rem .74rem;
  color: #abbdd5;
  font-size: .72rem;
  line-height: 1.5;
}
.journey-legend > span { display: inline-flex; align-items: center; gap: .24rem; white-space: nowrap; }
.journey-legend i { display: inline-block; font-style: normal; color: #a9cff7; }
.jl-tether { width: .88rem; height: 1px; background: linear-gradient(90deg,#a2b9ed,#ffe9a8); }
.jl-arc { width: .88rem; height: .42rem; border-top: 1px solid #d3b5fa; border-radius: 50%; }
.focus-stem, .focus-badge { position: absolute; pointer-events: none; }
.focus-stem { inset: 0; }
.focus-badge {
  transform: translate(-50%, -50%);
  box-sizing: border-box;
  border: 1px solid;
  border-radius: .52rem;
  background: rgba(8, 15, 30, .90);
  padding: .22rem .46rem;
  color: #f6f8ff;
  font-size: .74rem;
  line-height: 1.28;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.arm-guide { font-size: .76rem; color: #c7d7ed; line-height: 1.6; }
.arm-guide summary { text-align: center; cursor: pointer; color: #f3d6a0; }
.arm-guide p { margin: .42rem .25rem; }
.arm-guide b { color: #f9e2b7; }
.dock-handovers {
  display: flex;
  gap: 0.34rem;
  flex-wrap: wrap;
  justify-content: center;
}

.dock-ho-btn {
  padding: 0.12rem 0.46rem;
  border-radius: 999px;
  border: 1px solid rgba(253, 230, 138, 0.38);
  background: rgba(245, 158, 11, 0.12);
  color: #fde68a;
  font-size: 0.68rem;
  cursor: pointer;
}

.dock-ho-btn:hover {
  background: rgba(245, 158, 11, 0.24);
}

@container tg-armillary (width < 860px) {
  .arm-grid,
  .arm-grid:not(.is-single) {
    grid-template-columns: minmax(0, 1fr);
    min-height: 0;
  }
  .left-wing,
  .right-wing {
    border-left: none;
    border-right: none;
    border-top: 1px solid rgba(148, 163, 184, .14);
  }
  .arm-center { order: -1; }
  .arm-stage { min-height: clamp(18rem, 82cqi, 26rem); }
  .arm-hint {
    white-space: normal;
    text-align: center;
    width: 94%;
  }
  .wing-list { gap: .68rem; }
  .center-dock { padding-inline: .6rem; }
}
/* Tablet-sized host panels keep both wings adjacent without overlay lines.
   Only the desktop layout has a continuous left-to-right coordinate system. */
@container tg-armillary (560px <= width < 860px) {
  .arm-grid,
  .arm-grid:not(.is-single) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    min-height: 0;
  }
  .arm-center {
    grid-column: 1 / -1;
    grid-row: 1;
    order: 0;
  }
  .arm-stage { min-height: clamp(24rem, 60cqi, 27rem); }
  .left-wing {
    grid-column: 1;
    grid-row: 2;
  }
  .right-wing {
    grid-column: 2;
    grid-row: 2;
    border-inline-start: 1px solid rgba(148, 163, 184, .16);
  }
  .arm-wing { padding: .9rem .85rem 1rem; }
  .wing-list { justify-content: flex-start; gap: .7rem; }
}
@container tg-armillary (width < 440px) {
  .arm-center { padding-inline: .52rem; }
  .arm-stage { min-height: clamp(17rem, 92cqi, 23rem); }
  .arm-tele-tag { font-size: .63rem; letter-spacing: .025em; }
  .arm-tool-btn { min-width: 1.9rem; height: 1.9rem; }
  .axis-pole { font-size: .875rem; padding-inline: .14rem; }
  .arm-hint { font-size: .66rem; }
  .tianshu-name { font-size: .87rem; }
  .tianshu-line { width: .92rem; }
  .dock-controls { gap: .4rem; }
  .dock-slider-wrap { min-width: 0; flex-basis: 100%; }
  .dock-btns { flex-wrap: wrap; }
}
@media (prefers-reduced-motion: reduce) {
  .mood-card { transition: none; }
}
</style>
