<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import UiBadge from '@/components/ui/UiBadge.vue'
import UiButton from '@/components/ui/UiButton.vue'

type RouteState = 'checking' | 'ready' | 'unmounted'

const demoMode = ref(false)
const reloadKey = ref(0)
const routeState = ref<RouteState>('checking')
const frameLoaded = ref(false)
let probeAbort: AbortController | null = null

const terminalUrl = computed(() => {
  const params = new URLSearchParams()
  if (demoMode.value) params.set('demo', '1')
  const qs = params.toString()
  return `/admin_api/guanlan/${qs ? `?${qs}` : ''}`
})

const iframeSrc = computed(() => {
  const params = new URLSearchParams()
  if (demoMode.value) params.set('demo', '1')
  if (reloadKey.value > 0) params.set('_r', String(reloadKey.value))
  const qs = params.toString()
  return `/admin_api/guanlan/${qs ? `?${qs}` : ''}`
})

const statusVariant = computed<'success' | 'warning' | 'info'>(() => {
  if (routeState.value === 'ready') return demoMode.value ? 'info' : 'success'
  if (routeState.value === 'unmounted') return 'warning'
  return 'info'
})

const statusLabel = computed(() => {
  if (routeState.value === 'checking') return '检测路由中…'
  if (routeState.value === 'unmounted') return '待重启挂载'
  return demoMode.value ? '演示模式' : '已连接'
})

async function probeRoute() {
  probeAbort?.abort()
  const controller = new AbortController()
  probeAbort = controller
  routeState.value = 'checking'
  frameLoaded.value = false
  try {
    const res = await fetch('/admin_api/guanlan/api/health', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (controller.signal.aborted) return
    routeState.value = res.ok ? 'ready' : 'unmounted'
  } catch {
    if (controller.signal.aborted) return
    routeState.value = 'unmounted'
  }
}

function refreshTerminal() {
  reloadKey.value += 1
  void probeRoute()
}

function toggleDemoMode() {
  demoMode.value = !demoMode.value
  reloadKey.value += 1
  frameLoaded.value = false
}

function openInNewTab() {
  window.open(terminalUrl.value, '_blank', 'noopener,noreferrer')
}

function handleFrameLoad() {
  frameLoaded.value = true
}

onMounted(() => {
  void probeRoute()
})

onBeforeUnmount(() => {
  probeAbort?.abort()
})
</script>

<template>
  <div class="guanlan-panel">
    <div class="guanlan-toolbar">
      <div class="guanlan-toolbar-left">
        <span class="material-symbols-outlined guanlan-toolbar-icon">candlestick_chart</span>
        <span class="guanlan-toolbar-title">观澜只读投研终端</span>
        <UiBadge :variant="statusVariant">{{ statusLabel }}</UiBadge>
      </div>
      <div class="guanlan-toolbar-actions">
        <UiButton
          type="button"
          variant="outline"
          size="sm"
          :aria-pressed="demoMode"
          @click="toggleDemoMode"
        >
          <template #leading>
            <span class="material-symbols-outlined">science</span>
          </template>
          {{ demoMode ? '退出演示' : '演示模式' }}
        </UiButton>
        <UiButton
          type="button"
          variant="outline"
          size="sm"
          @click="refreshTerminal"
        >
          <template #leading>
            <span class="material-symbols-outlined">refresh</span>
          </template>
          刷新
        </UiButton>
        <UiButton
          type="button"
          variant="secondary"
          size="sm"
          :disabled="routeState === 'unmounted'"
          @click="openInNewTab"
        >
          <template #leading>
            <span class="material-symbols-outlined">open_in_new</span>
          </template>
          新标签页打开
        </UiButton>
      </div>
    </div>

    <div v-if="routeState === 'unmounted'" class="guanlan-notice" role="status">
      <span class="material-symbols-outlined guanlan-notice-icon">info</span>
      <div class="guanlan-notice-body">
        <strong>插件路由尚未挂载</strong>
        <p>
          若您刚刚启用 <code>GuanLan</code> 插件，请先重启 VCPToolBox 主服务，再点击上方「刷新」重试。
          如果独立终端已启动，也可直接访问本地端口（默认 <code>http://127.0.0.1:6088/guanlan/</code>）。
        </p>
      </div>
    </div>

    <div v-else class="guanlan-frame-wrap">
      <iframe
        :key="`${demoMode ? 'demo' : 'live'}-${reloadKey}`"
        :src="iframeSrc"
        class="guanlan-terminal-frame"
        title="GuanLan Terminal"
        @load="handleFrameLoad"
      />
      <div v-if="!frameLoaded && routeState === 'checking'" class="guanlan-frame-loading">
        正在连接观澜终端…
      </div>
    </div>
  </div>
</template>

<style scoped>
.guanlan-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-3, 12px);
  min-height: calc(100vh - 160px);
}

.guanlan-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3, 12px);
  padding: 10px 14px;
  border-radius: var(--radius-md, 10px);
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.25));
  background: var(--surface-card, var(--card-bg, transparent));
}

.guanlan-toolbar-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.guanlan-toolbar-icon {
  color: var(--primary-color, #38bdf8);
}

.guanlan-toolbar-title {
  font-weight: 600;
  color: var(--text-primary, inherit);
}

.guanlan-toolbar-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.guanlan-notice {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 16px;
  border-radius: var(--radius-md, 10px);
  border: 1px solid var(--border-color, rgba(245, 158, 11, 0.4));
  background: var(--surface-card, var(--card-bg, transparent));
}

.guanlan-notice-icon {
  color: var(--warning-color, #f59e0b);
  flex-shrink: 0;
}

.guanlan-notice-body p {
  margin: 6px 0 0;
  line-height: 1.6;
  color: var(--text-secondary, inherit);
}

.guanlan-frame-wrap {
  position: relative;
  flex: 1 1 auto;
  min-height: calc(100vh - 230px);
  border-radius: var(--radius-md, 10px);
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.25));
  overflow: hidden;
  background: var(--surface-card, transparent);
}

.guanlan-terminal-frame {
  display: block;
  width: 100%;
  height: calc(100vh - 230px);
  min-height: 620px;
  border: 0;
}

.guanlan-frame-loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary, inherit);
  pointer-events: none;
}
</style>
