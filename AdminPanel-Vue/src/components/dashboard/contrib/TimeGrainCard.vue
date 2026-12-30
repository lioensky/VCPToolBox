<script lang="ts">
import type { CardMeta } from "./_types";

export const cardMeta: CardMeta = {
  typeId: "contrib.time-grain",
  title: "岁月有痕 · 家人状态",
  description: "一眼看清家人们此刻的心情、惦记的事和单轮药盒。",
  defaultEnabled: false,
  singleton: true,
  defaultSize: { desktopCols: 6, tabletCols: 6, rows: 14 },
  minSize: { desktopCols: 3, tabletCols: 3, rows: 8 },
  maxSize: { desktopCols: 12, tabletCols: 6, rows: 24 },
  author: "慈珩 & 冬竹子",
  version: "2.1.0",
};
</script>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef } from "vue";
import { useRouter } from "vue-router";
import { cardSdk, type TimeGrainOverview } from "./_sdk";

const router = useRouter();
const overview = shallowRef<TimeGrainOverview | null>(null);
const loading = ref(false);
const errorText = ref("");
const lifetime = new AbortController();

function dotClass(hint: string): string {
  if (hint === "warm") return "warm";
  if (hint === "soft_concerned") return "concern";
  if (hint === "calm") return "calm";
  return "neutral";
}

async function refresh() {
  if (loading.value || lifetime.signal.aborted) return;
  loading.value = true;
  errorText.value = "";
  try {
    overview.value = await cardSdk.timeGrain.getOverview(lifetime.signal);
  } catch {
    errorText.value = "暂未连上 TimeGrain 接口";
  } finally {
    loading.value = false;
  }
}

onMounted(refresh);
onUnmounted(() => lifetime.abort());
</script>

<template>
  <div class="soul-card">
    <div class="card-head">
      <div>
        <strong class="card-title">岁月有痕 · 家人近况</strong>
        <span v-if="overview" class="card-meta" title="全家共享每日上限，不等于实际收到消息数">
          主动联系额度 {{ overview.globalProactiveToday }}/{{ overview.maxGlobalDailyProactive }}
        </span>
      </div>
      <div class="card-actions">
        <button type="button" class="mini-btn" @click="refresh">刷新</button>
        <button type="button" class="mini-btn primary" @click="router.push('/time-grain-manager')">打开</button>
      </div>
    </div>

    <div v-if="errorText" class="card-empty">{{ errorText }}</div>
    <div v-else-if="!overview" class="card-empty">正在读取状态…</div>
    <div v-else-if="overview.agents.length === 0" class="card-empty">暂未接入成员，点击右上角「打开」即可挑选接入</div>
    <div v-else class="grid">
      <div
        v-for="m in overview.agents"
        :key="m.name"
        class="item"
        :class="{ paused: m.paused }"
        @click="router.push('/time-grain-manager')"
      >
        <div class="item-top">
          <span class="dot" :class="dotClass(m.multimodal.warmthHint)" />
          <strong>{{ m.name }}</strong>
          <span v-if="m.pendingPillsCount > 0" class="pill">药×{{ m.pendingPillsCount }}</span>
        </div>
        <div class="item-sub">
          {{ m.multimodal.spectrum?.chipSummary || m.multimodal.dominantMood }} · 惦记 {{ m.openThreadsCount }} · 认知 {{ m.factsCount }}
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.soul-card { display: flex; flex-direction: column; gap: 0.7rem; padding: 0.85rem; height: 100%; color: var(--primary-text); }
.card-head { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
.card-title { font-size: 0.96rem; margin-right: 0.5rem; }
.card-meta { font-size: 0.78rem; color: var(--secondary-text); }
.card-actions { display: flex; gap: 0.35rem; }
.mini-btn {
  padding: 0.22rem 0.6rem; border-radius: 0.4rem; cursor: pointer;
  border: 1px solid color-mix(in srgb, var(--primary-text) 18%, var(--border-color));
  background: var(--surface-overlay-soft, transparent);
  color: var(--primary-text);
  font-size: 0.78rem;
}
.mini-btn.primary { background: linear-gradient(135deg, #d97706, #f59e0b); border-color: transparent; color: #fff; }
.card-empty { color: var(--secondary-text); font-size: 0.85rem; padding: 0.5rem 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(8.75rem, 1fr)); gap: 0.5rem; overflow: auto; }
.item {
  padding: 0.55rem 0.7rem; border-radius: 0.55rem; cursor: pointer;
  border: 1px solid color-mix(in srgb, var(--primary-text) 14%, var(--border-color));
  background: var(--surface-overlay-soft, transparent);
}
.item.paused { opacity: 0.58; }
.item-top { display: flex; align-items: center; gap: 0.35rem; font-size: 0.86rem; }
.item-sub { margin-top: 0.2rem; font-size: 0.76rem; color: var(--secondary-text); }
.dot { width: 0.5rem; height: 0.5rem; border-radius: 999px; animation: soulCardPulse 3.2s ease-in-out infinite; }
.warm { background: #f59e0b; box-shadow: 0 0 0.4rem rgba(245, 158, 11, 0.5); }
.concern { background: #ef4444; box-shadow: 0 0 0.4rem rgba(239, 68, 68, 0.45); }
.calm { background: #3b82f6; box-shadow: 0 0 0.4rem rgba(59, 130, 246, 0.45); }
.neutral { background: #9ca3af; animation: none; }
@keyframes soulCardPulse { 0%, 100% { transform: scale(1); opacity: 0.9; } 50% { transform: scale(1.22); opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .dot { animation: none; } }
.pill {
  margin-left: auto;
  font-size: 0.7rem;
  padding: 0.04rem 0.35rem;
  border-radius: 999px;
  background: color-mix(in srgb, #f59e0b 22%, transparent);
  color: color-mix(in srgb, #f59e0b 78%, var(--primary-text));
}
</style>
