<script setup lang="ts">
import { computed } from "vue";

const props = withDefaults(
  defineProps<{
    total: number;
    page: number;
    pageSize: number;
    sizeOptions?: number[];
    itemLabel?: string;
  }>(),
  {
    sizeOptions: () => [10, 20, 50],
    itemLabel: "条",
  },
);

const emit = defineEmits<{
  "update:page": [page: number];
  "update:pageSize": [size: number];
}>();

const minSizeOption = computed(() =>
  props.sizeOptions.length > 0 ? Math.min(...props.sizeOptions) : props.pageSize,
);

const visible = computed(() => props.total > minSizeOption.value);

const totalPages = computed(() => Math.max(1, Math.ceil(props.total / Math.max(1, props.pageSize))));

const safePage = computed(() => Math.min(Math.max(1, props.page), totalPages.value));

const rangeStart = computed(() => {
  if (props.total <= 0) return 0;
  return (safePage.value - 1) * props.pageSize + 1;
});

const rangeEnd = computed(() => Math.min(props.total, safePage.value * props.pageSize));

type PageToken = number | "ellipsis-left" | "ellipsis-right";

const pageTokens = computed<PageToken[]>(() => {
  const total = totalPages.value;
  const current = safePage.value;
  if (total <= 7) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  const tokens: PageToken[] = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) tokens.push("ellipsis-left");
  for (let p = start; p <= end; p += 1) tokens.push(p);
  if (end < total - 1) tokens.push("ellipsis-right");
  tokens.push(total);
  return tokens;
});

function goTo(target: number) {
  const clamped = Math.min(Math.max(1, target), totalPages.value);
  if (clamped !== props.page) {
    emit("update:page", clamped);
  }
}

function onSizeChange(event: Event) {
  const el = event.target as HTMLSelectElement | null;
  const next = Number(el?.value);
  if (!Number.isFinite(next) || next <= 0) return;
  emit("update:pageSize", next);
  emit("update:page", 1);
}
</script>

<template>
  <nav v-if="visible" class="soul-pager" aria-label="列表分页">
    <span class="soul-pager-summary">
      显示 <b>{{ rangeStart }}–{{ rangeEnd }}</b> / 共 <b>{{ total }}</b> {{ itemLabel }}
    </span>

    <div class="soul-pager-controls">
      <div v-if="totalPages > 1" class="soul-pager-nav">
        <button
          type="button"
          class="soul-pager-btn soul-pager-step"
          :disabled="safePage <= 1"
          aria-label="上一页"
          @click="goTo(safePage - 1)"
        >
          <span class="material-symbols-outlined soul-pager-icon" aria-hidden="true">chevron_left</span>
          上一页
        </button>

        <template v-for="tok in pageTokens" :key="tok">
          <span v-if="typeof tok === 'string'" class="soul-pager-ellipsis" aria-hidden="true">…</span>
          <button
            v-else
            type="button"
            class="soul-pager-btn soul-pager-num"
            :class="{ active: tok === safePage }"
            :aria-current="tok === safePage ? 'page' : undefined"
            @click="goTo(tok)"
          >
            {{ tok }}
          </button>
        </template>

        <button
          type="button"
          class="soul-pager-btn soul-pager-step"
          :disabled="safePage >= totalPages"
          aria-label="下一页"
          @click="goTo(safePage + 1)"
        >
          下一页
          <span class="material-symbols-outlined soul-pager-icon" aria-hidden="true">chevron_right</span>
        </button>
      </div>

      <label class="soul-pager-size">
        <select
          class="soul-pager-select"
          :value="pageSize"
          aria-label="每页显示条数"
          @change="onSizeChange"
        >
          <option v-for="opt in sizeOptions" :key="opt" :value="opt">
            {{ opt }} {{ itemLabel }}/页
          </option>
        </select>
      </label>
    </div>
  </nav>
</template>

<style scoped>
.soul-pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.55rem 0.85rem;
  margin-top: 0.45rem;
  padding: 0.5rem 0.72rem;
  border-radius: 0.65rem;
  border: 1px solid var(--soul-border);
  background: var(--soul-subcard-bg);
  color: var(--secondary-text);
  font-size: 0.78rem;
}

.soul-pager-summary {
  color: var(--secondary-text);
  font-variant-numeric: tabular-nums;
}

.soul-pager-summary b {
  color: var(--primary-text);
  font-weight: 600;
}

.soul-pager-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.55rem;
}

.soul-pager-nav {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.25rem;
}

.soul-pager-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.12rem;
  min-width: 1.75rem;
  height: 1.7rem;
  padding: 0 0.45rem;
  border-radius: 999px;
  border: 1px solid var(--soul-border-strong);
  background: var(--surface-overlay-soft);
  color: var(--primary-text);
  font-size: 0.78rem;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}

.soul-pager-btn:hover:not(:disabled):not(.active) {
  border-color: color-mix(in srgb, var(--soul-accent-bright) 48%, var(--soul-border-strong));
  background: color-mix(in srgb, var(--soul-accent-bright) 14%, transparent);
}

.soul-pager-btn.active {
  background: var(--soul-accent);
  border-color: transparent;
  color: #fff;
  font-weight: 600;
}

.soul-pager-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.soul-pager-step {
  padding: 0 0.52rem;
}

.soul-pager-icon {
  font-size: 0.95rem;
  line-height: 1;
}

.soul-pager-ellipsis {
  padding: 0 0.2rem;
  color: var(--secondary-text);
  user-select: none;
}

.soul-pager-size {
  display: inline-flex;
  align-items: center;
}

.soul-pager-select {
  height: 1.7rem;
  padding: 0 0.5rem;
  border-radius: 999px;
  border: 1px solid var(--soul-border-strong);
  background: var(--surface-overlay-soft);
  color: var(--primary-text);
  font-size: 0.78rem;
  cursor: pointer;
}

.soul-pager-select:hover {
  border-color: color-mix(in srgb, var(--soul-accent-bright) 48%, var(--soul-border-strong));
}

@media (prefers-reduced-motion: reduce) {
  .soul-pager-btn {
    transition: none;
  }
}
</style>
