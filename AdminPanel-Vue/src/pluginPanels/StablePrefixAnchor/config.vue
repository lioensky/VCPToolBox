<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import UiButton from '@/components/ui/UiButton.vue'
import UiField from '@/components/ui/UiField.vue'
import UiSettingsCard from '@/components/ui/UiSettingsCard.vue'
import UiSettingsSwitchRow from '@/components/ui/UiSettingsSwitchRow.vue'

const auto = ref(false), target = ref(60)
const busy = ref(false), ready = ref(false), note = ref('')
const saved = ref({ auto: false, target: 60 })
const dirty = computed(() => saved.value.auto !== auto.value || saved.value.target !== target.value)
const totals = ref<Record<string, number>>({})
const metrics = { attempts: '尝试次数', completed: '完成次数', confirmed: '后续命中提升次数', input: '输入 Token', cached: '其中缓存 Token', output: '输出 Token' }
async function sync(save = false) {
  if (busy.value || (save && !ready.value)) return
  busy.value = true
  note.value = ''
  try {
    const res = await fetch('/admin_api/cache-prefill', {
      method: save ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' },
      body: save ? JSON.stringify({ auto: auto.value, target: target.value }) : undefined
    })
    if (!res.ok) throw Error()
    const data = await res.json()
    if (typeof data.auto !== 'boolean' || !Number.isInteger(data.target) || !data.totals) throw Error()
    if (save || !dirty.value) { auto.value = data.auto; target.value = data.target }
    saved.value = { auto: data.auto, target: data.target }
    totals.value = data.totals
    ready.value = true
    if (save) note.value = '设置已保存'
  } catch {
    note.value = save ? '保存未确认，请刷新核对。' : '读取失败，请检查登录状态。首次启用后请重启后端再刷新。'
  } finally { busy.value = false }
}
onMounted(() => sync())
</script>
<template>
  <Teleport to="#page-header-actions">
    <UiButton type="button" variant="secondary" :disabled="busy || !ready || !dirty" @click="sync(true)">
      <template #leading><span class="material-symbols-outlined">save</span></template>
      保存配置
    </UiButton>
  </Teleport>
  <UiSettingsCard class="prefill-section" variant="flat" title="默认设置">
    <UiSettingsSwitchRow v-model="auto" label="自动预填充" :disabled="busy || !ready"
      description="仅影响选择「全局」的 Agent。单独开启的 Agent 仍可能产生费用。要全部停止，请禁用插件。" />
    <UiField label="目标缓存命中率" for-id="prefill-target" description="上次对话首次请求的实际命中率低于此值，且有更多历史可缓存时，下次发送前才尝试预填充。">
      <template #action><output for="prefill-target">{{ target }}%</output></template>
      <input id="prefill-target" v-model.number="target" type="range" min="30" max="90" step="1" :disabled="busy || !ready">
    </UiField>
    <span v-if="note || dirty" role="status">{{ note || '有未保存的修改' }}</span>
  </UiSettingsCard>
  <UiSettingsCard class="prefill-section" variant="flat" title="预填充用量" description="从本次插件加载起统计，不含正常对话。">
    <template #action><UiButton type="button" size="sm" variant="outline" :disabled="busy" @click="sync()">刷新</UiButton></template>
    <dl class="metrics">
      <div v-for="(label, key) in metrics" :key="key"><dt>{{ label }}</dt><dd>{{ totals[key]?.toLocaleString() ?? '—' }}</dd></div>
    </dl>
    <template #footer>用量不完整：{{ totals.unknown ?? '—' }} 次。失败请求可能另有费用。</template>
  </UiSettingsCard>
</template>
<style scoped>
.prefill-section.ui-card { border-color: var(--border-color); }
.prefill-section :deep(.ui-card__footer) { background: transparent; }
input[type='range'] { width: 100%; accent-color: var(--highlight-text); }
.metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: var(--space-4); margin: 0; }
dt, [role='status'] { color: var(--secondary-text); font-size: var(--font-size-body); }
dd, output { margin: 0; color: var(--primary-text); font-weight: 600; font-variant-numeric: tabular-nums; }
</style>
