<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, reactive, ref, watch } from 'vue'

type Action = 'enable' | 'disable' | 'connect' | 'activate' | 'cancelSignIn' |
  'disconnect' | 'refreshModels' | 'resumeAfterUsageReview' | 'acknowledgePlanUse' |
  'toggleModel' | 'setModelReasoning' | 'setReasoningSummary' | 'testInference' |
  'savePreset' | 'removePreset'

type ModelFilter = 'all' | 'visible' | 'image' | 'reasoning'

interface TestResult {
  model: string
  reasoningEffort?: string | null
  latencyMs: number
  preview: string
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null
}

interface Operation {
  serial: number
  action: Action
  pending: boolean
  ok?: boolean
  error?: string
  remoteRevocationConfirmed?: boolean
  testResult?: TestResult | null
}

interface Stats {
  requests: number
  succeeded: number
  failed: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens?: number
  reasoningTokens?: number
  lastLatencyMs: number | null
}

interface Account {
  id: string
  label: string
  email: string | null
  signedIn: boolean
  active: boolean
}

interface Model {
  id: string
  displayName: string
  visible?: boolean
  contextWindow: number | null
  inputModalities: string[] | null
  supportedInput: string[] | null
  reasoningLevels: string[] | null
  reasoningEffort?: string | null
  expandReasoningVariants?: boolean
  fast?: boolean
  fastDefault?: boolean
  verbosityLevels?: string[] | null
  verbosity?: string | null
}

// 预设 = 基础模型 + 固定参数；chatName 是 模型列表中的完整名字。
interface Preset {
  id: string
  model: string
  name: string
  effort: string | null
  verbosity: string | null
  fast: boolean
  visible: boolean
  chatName: string
}

interface Connection {
  phase: string
  ready: boolean
  signedIn: boolean
  planEnabled: boolean
  accounts: Account[]
  omitSampling: boolean
  showReasoningSummary?: boolean
  omittedParameters: string[] | null
  lastError: string | null
  signInLabel?: string
  usageUrl?: string | null
  welcomePending: boolean
  welcomeTitle: string | null
  welcomeMessage: string | null
}

interface Provider {
  providerId: string
  displayName: string
  version: string | null
  phase: string
  enabled: boolean
  omitSampling?: boolean
  showReasoningSummary?: boolean
  error: string | null
  operation: Operation | null
  connection: Connection | null
  actions: Action[]
  models: { updatedAt: number | null; items: Model[] } | null
  presets?: Preset[]
  stats?: Stats | null
}

interface Snapshot {
  applicationConfigured: boolean
  providers: Provider[]
}

const props = defineProps<{
  loadProviders: (signal: AbortSignal) => Promise<Snapshot>
  submit: (id: string, body: Record<string, unknown>,
    signal: AbortSignal) => Promise<{ operation: Operation }>
}>()

const snapshot = ref<Snapshot | null>(null)
const loading = ref(false)
const offline = ref(false)
const selections = reactive<Record<string, string>>(Object.create(null))
const activeSeen: Record<string, string | null> = {}
const submitting = reactive<Record<string, boolean>>(Object.create(null))
const actionErrors = reactive<Record<string, string>>(Object.create(null))
const compatibility = reactive<Record<string, boolean>>(Object.create(null))
const reasoningSummaryPref = reactive<Record<string, boolean>>(Object.create(null))
const search = reactive<Record<string, string>>(Object.create(null))
const filterMode = reactive<Record<string, ModelFilter>>(Object.create(null))
const copiedModelKey = ref<string | null>(null)
// 新增但尚未保存的预设行（按 供应商/模型 分组）和各预设行的校验错误。
const presetDrafts = reactive<Record<string, string[]>>(Object.create(null))
const presetErrors = reactive<Record<string, string>>(Object.create(null))
// 正在输入或保存失败的名称，轮询刷新时不能被冲掉。
const presetNameInput = reactive<Record<string, string>>(Object.create(null))
// 刚改、还在保存的字段先按新值显示，保存期间不禁用、不回跳，避免整块闪一下。
const presetPending = reactive<Record<string, Record<string, unknown>>>(Object.create(null))
const presetQueue: Record<string, Promise<void>> = Object.create(null)
let draftSequence = 0
const lifetime = new AbortController()
const welcomeDialog = ref<HTMLDialogElement | null>(null)
const dismissed = new Set<string>()
const dismissalVersion = ref(0)

let timer: ReturnType<typeof setTimeout> | undefined
let copyTimer: ReturnType<typeof setTimeout> | undefined
let revision = 0
let autoWarmPolls = 0
let disposed = false

function welcomeKey(row: Provider) {
  const account = row.connection?.accounts.find(item => item.active)
  return account ? `${row.providerId}:${account.id}` : null
}

const welcome = computed(() => {
  if (offline.value || !snapshot.value || dismissalVersion.value < 0) return null
  return snapshot.value.providers.find(row => {
    const key = welcomeKey(row)
    return key !== null && !dismissed.has(key) &&
      row.connection?.welcomePending === true && row.connection.planEnabled &&
      row.actions.includes('acknowledgePlanUse')
  }) ?? null
})

const readyCount = computed(() =>
  snapshot.value ? snapshot.value.providers.filter(row => row.connection?.ready).length : 0
)

watch(welcome, value => {
  const dialog = welcomeDialog.value
  if (!dialog || disposed) return
  if (value && !dialog.open) dialog.showModal()
  else if (!value && dialog.open) dialog.close()
}, { flush: 'post' })

async function acknowledgeWelcome() {
  const row = welcome.value
  if (!row || busy(row)) return
  const key = welcomeKey(row)
  if (!key) return
  await perform(row, 'acknowledgePlanUse')
  if (disposed || offline.value) return
  const updated = snapshot.value?.providers.find(item => item.providerId === row.providerId)
  if (updated && welcomeKey(updated) === key && updated.connection?.welcomePending === false) {
    dismissed.add(key)
    dismissalVersion.value++
  }
}

const phases: Record<string, string> = {
  disabled: '未启用',
  enabled: '已启用',
  enabling: '正在启用',
  disabling: '正在停用',
  failed: '初始化失败',
  conflict: '供应商标识冲突',
  initializing: '初始化中',
  disconnected: '未登录',
  'signing-in': '等待浏览器授权',
  connected: '已连接',
  'plan-disabled': '已登录，未授权套餐',
  'usage-paused': '用量受限，已暂停',
  'reauth-required': '需要重新授权',
  'account-changed': '账号状态已变化',
  closed: '已关闭',
  unknown: '状态未知'
}

const messages: Record<string, string> = {
  PLAN_LOGIN_DECLINED: '用户未同意授权。',
  PLAN_LOGIN_CANCELLED: '登录已取消。',
  PLAN_LOGIN_TIMEOUT: '登录等待超时，请重新发起。',
  PLAN_LOGIN_BROWSER_FAILED: '无法打开系统浏览器。',
  PLAN_LOGIN_LISTENER_FAILED: '无法建立本地授权回调。',
  PLAN_LOGIN_GRANT_REJECTED: '授权未完成，请核对账号资格和授权状态。',
  PLAN_IDENTITY_UNCONFIRMED: '未能确认账号身份，未启用该连接。',
  PLAN_STORAGE_PLATFORM_UNSUPPORTED: '当前系统暂不支持此插件的安全存储。',
  PLAN_STORAGE_PROTECTION_UNAVAILABLE: '本地凭据保护组件不可用，请检查插件依赖。',
  PLAN_STORAGE_UNREADABLE: '无法读取已有授权资料，原有数据未被覆盖。',
  PLAN_STORAGE_BUSY: '账号存储正在使用，请稍后重试。',
  PLAN_USAGE_LIMIT: '当前已触发套餐用量限制，额度恢复后下次发消息会自动继续使用（无需手动点恢复），也可前往官方用量设置查看。',
  PLAN_USAGE_UNAVAILABLE: '暂时无法确认用量，请稍后重试。',
  PLAN_REAUTH_REQUIRED: '授权已失效，请重新登录。',
  PROVIDER_QUOTA_EXCEEDED: '已达到套餐或应用用量限制。',
  PROVIDER_RATE_LIMITED: '请求频率或用量受到限制。',
  PROVIDER_NOT_READY: '供应商尚未就绪。',
  PROVIDER_ACCESS_DENIED: '当前请求未获供应商许可。',
  PROVIDER_UNSUPPORTED_CAPABILITY: '所选模型或当前渠道不支持本次请求的部分内容。',
  PROVIDER_CONTEXT_BUDGET_EXCEEDED: '本轮输入体积超出限制，请缩短上下文或减少图片数量后重试。',
  VMP_PROVIDER_CONFLICT: '存在重复供应商标识，请检查插件安装情况。',
  VMP_PROVIDER_BUSY: '供应商正在执行其他操作。',
  VMP_STATE_WRITE_FAILED: '配置保存失败，请检查文件权限或磁盘空间后重试。',
  VMP_PRESET_INVALID: '所选参数不适用于该模型，请刷新模型目录后重试。',
  VMP_PRESET_NAME_INVALID: '名称仅可使用英文字母、数字及 . _ -，须以字母或数字开头，长度不超过 128 个字符。',
  VMP_PRESET_NAME_TAKEN: '该名称已被模型、后缀写法或其他预设占用，请另行命名。',
  VMP_PRESET_EMPTY: '未命名的预设须至少设定一项参数。',
  VMP_PRESET_NOT_FOUND: '该预设已不存在，请刷新后重试。',
  VMP_OPERATION_FAILED: '操作未完成，请检查供应商状态。'
}

function describeError(code?: string | null) {
  if (!code) return ''
  return Object.prototype.hasOwnProperty.call(messages, code) ? messages[code] : `操作未完成（${code}）`
}

function phaseKeyOf(row: Provider) {
  return row.connection?.phase ?? row.phase
}

function phaseOf(row: Provider) {
  const phase = phaseKeyOf(row)
  return Object.prototype.hasOwnProperty.call(phases, phase) ? phases[phase] : '状态未知'
}

function phaseTone(row: Provider): 'ready' | 'pending' | 'warn' | 'danger' | 'idle' {
  if (row.connection?.ready) return 'ready'
  const phase = phaseKeyOf(row)
  if (phase === 'signing-in' || phase === 'initializing' || phase === 'enabling' || phase === 'disabling') {
    return 'pending'
  }
  if (phase === 'failed' || phase === 'conflict' || phase === 'reauth-required') {
    return 'danger'
  }
  if (phase === 'plan-disabled' || phase === 'usage-paused' || phase === 'account-changed') {
    return 'warn'
  }
  return 'idle'
}

function providerIcon(row: Provider) {
  return row.providerId.toLowerCase().includes('chatgpt') ? 'auto_awesome' : 'deployed_code'
}

function busy(row: Provider) {
  // 预设保存在后台排队，不让其他控件跟着变灰。
  const op = row.operation
  return Boolean(submitting[row.providerId] || (op?.pending && !isPresetAction(op.action)))
}

// 预设控件只在其他操作进行中时禁用；自己的保存排队进行。
function presetLocked(row: Provider, target?: Preset | string) {
  if (typeof target === 'string' && presetPending[target]) return true
  return Boolean(submitting[row.providerId] || (row.operation?.pending && !isPresetAction(row.operation.action)))
}

function presetField(target: Preset | string, field: 'effort' | 'verbosity' | 'fast' | 'visible'): unknown {
  const pending = presetPending[presetKey(target)]
  if (pending && Object.prototype.hasOwnProperty.call(pending, field)) return pending[field]
  if (typeof target === 'string') return field === 'visible'
  return target[field]
}

function available(row: Provider, action: Action) {
  return row.actions.includes(action)
}

// 下拉框中选中的非当前账号（仍保持登录的可直接切换），或已有账号在用时的“添加其他账号”。
function switchTarget(row: Provider): { id: string, signedIn: boolean } | null {
  if (!row.connection) return null
  const id = selections[row.providerId]
  if (id === '') return row.connection.signedIn ? { id: '', signedIn: false } : null
  const account = row.connection.accounts.find(item => item.id === id)
  return account && !account.active ? { id: account.id, signedIn: account.signedIn } : null
}

function accountLabel(account: Account) {
  return account.email ? `${account.label} · ${account.email}` : account.label
}

function activeAccount(row: Provider): Account | null {
  return row.connection?.accounts.find(item => item.active) ?? null
}

function activeAccountText(row: Provider): string {
  const active = activeAccount(row)
  if (active) return active.email || active.label
  return row.connection?.signedIn ? '已连接账号' : '未连接账号'
}

function modelFilterOf(row: Provider): ModelFilter {
  return filterMode[row.providerId] || 'all'
}

function setModelFilter(row: Provider, mode: ModelFilter) {
  filterMode[row.providerId] = mode
}

function supportsImage(model: Model): boolean {
  return Boolean(model.supportedInput?.includes('image') || model.inputModalities?.includes('image'))
}

function matchesFilter(model: Model, mode: ModelFilter): boolean {
  if (mode === 'visible') return model.visible !== false
  if (mode === 'image') return supportsImage(model)
  if (mode === 'reasoning') return Boolean(model.reasoningLevels?.length)
  return true
}

function filterCounts(row: Provider) {
  const items = row.models?.items ?? []
  return {
    all: items.length,
    visible: items.filter(m => m.visible !== false).length,
    image: items.filter(supportsImage).length,
    reasoning: items.filter(m => Boolean(m.reasoningLevels?.length)).length
  }
}

function filterTabs(row: Provider): Array<{ key: ModelFilter; label: string; count: number }> {
  const counts = filterCounts(row)
  return [
    { key: 'all', label: '全部', count: counts.all },
    { key: 'visible', label: '已显示', count: counts.visible },
    { key: 'image', label: '支持看图', count: counts.image },
    { key: 'reasoning', label: '推理档位', count: counts.reasoning }
  ]
}

function filteredModels(row: Provider) {
  const query = (search[row.providerId] || '').trim().toLowerCase()
  const mode = modelFilterOf(row)
  return (row.models?.items ?? []).filter(model => {
    if (!matchesFilter(model, mode)) return false
    if (!query) return true
    return model.id.toLowerCase().includes(query) ||
      model.displayName.toLowerCase().includes(query)
  })
}

function visibleCount(row: Provider) {
  return (row.models?.items ?? []).filter(item => item.visible !== false).length
}

function totalCount(row: Provider) {
  return row.models?.items.length ?? 0
}

function visionCount(row: Provider) {
  return (row.models?.items ?? []).filter(supportsImage).length
}

function preferredTestModel(row: Provider): string | undefined {
  const items = row.models?.items ?? []
  return (items.find(m => m.visible !== false) ?? items[0])?.id
}

function formatContextWindow(tokens: number | null): string {
  if (!tokens || tokens <= 0) return '未知'
  if (tokens >= 1000000) {
    const m = tokens / 1000000
    return Number.isInteger(m) || Math.abs(tokens - 1048576) < 2000 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`
  }
  if (tokens >= 1000) {
    const k = tokens / 1000
    return Number.isInteger(k) ? `${k}K` : `${Math.round(k)}K`
  }
  return tokens.toLocaleString()
}

function formatCacheHit(stats?: Stats | null): string {
  if (!stats?.cachedTokens) return '暂无缓存记录'
  if (stats.promptTokens > 0) {
    const pct = Math.min(100, (stats.cachedTokens / stats.promptTokens) * 100)
    return `缓存命中 ${stats.cachedTokens.toLocaleString()} (${pct.toFixed(1)}%)`
  }
  return `缓存命中 ${stats.cachedTokens.toLocaleString()}`
}

function callSubtext(stats?: Stats | null): string {
  if (!stats || stats.requests === 0) return '等待首次调用'
  const parts: string[] = []
  if (stats.lastLatencyMs !== null) parts.push(`最近延迟 ${stats.lastLatencyMs} ms`)
  if (stats.failed > 0) parts.push(`失败 ${stats.failed}`)
  return parts.length ? parts.join(' · ') : '全部请求成功'
}

function modalityLabel(value: string): string {
  if (value === 'text') return '文本'
  if (value === 'image') return '图片'
  if (value === 'audio') return '音频'
  if (value === 'video') return '视频'
  if (value === 'file') return '文件'
  return value
}

function modalityIcon(value: string): string {
  if (value === 'text') return 'notes'
  if (value === 'image') return 'image'
  if (value === 'audio') return 'graphic_eq'
  if (value === 'video') return 'videocam'
  if (value === 'file') return 'description'
  return 'category'
}

function modalityTone(value: string): string {
  if (value === 'image') return 'is-image'
  if (value === 'text') return 'is-text'
  return 'is-other'
}

// 一行列出可加的后缀，按种类分组；档位与 -fast 需先展开后缀。
function suffixGroups(model: Model): string[] {
  const groups: string[] = []
  if (model.expandReasoningVariants && model.reasoningLevels?.length) {
    groups.push(model.reasoningLevels.map(level => `-${level}`).join(' '))
    if (model.fast) groups.push('-fast')
  }
  if (model.verbosityLevels?.length) groups.push(`-verbosity(${model.verbosityLevels.join('|')})`)
  return groups
}

// 预设表。草稿行在第一次修改时才提交给后端创建。
function presetGroupKey(row: Provider, model: Model): string {
  return `${row.providerId}\n${model.id}`
}

function presetsOf(row: Provider, model: Model): Preset[] {
  return (row.presets || []).filter(item => item.model === model.id)
}

function draftsOf(row: Provider, model: Model): string[] {
  return presetDrafts[presetGroupKey(row, model)] || []
}

function addPresetDraft(row: Provider, model: Model) {
  const key = presetGroupKey(row, model)
  presetDrafts[key] = [...(presetDrafts[key] || []), `draft-${++draftSequence}`]
}

function dropPresetDraft(row: Provider, model: Model, draft: string) {
  const key = presetGroupKey(row, model)
  presetDrafts[key] = (presetDrafts[key] || []).filter(item => item !== draft)
  delete presetErrors[draft]
  delete presetNameInput[draft]
}

function presetKey(target: Preset | string): string {
  return typeof target === 'string' ? target : target.id
}

function presetNameValue(target: Preset | string): string {
  const key = presetKey(target)
  if (Object.prototype.hasOwnProperty.call(presetNameInput, key)) return presetNameInput[key]
  return typeof target === 'string' ? '' : target.name
}

function isPresetAction(action?: Action) {
  return action === 'savePreset' || action === 'removePreset'
}

// 提交后等这次操作结束，再把结果记到对应的预设行。
function submitPreset(row: Provider, body: Record<string, unknown>, key: string, onOk?: () => void) {
  const id = row.providerId
  const run = () => runPreset(id, body, key, onOk)
  presetQueue[id] = (presetQueue[id] || Promise.resolve()).then(run, run)
  return presetQueue[id]
}

async function runPreset(id: string, body: Record<string, unknown>, key: string, onOk?: () => void) {
  const current = () => snapshot.value?.providers.find(item => item.providerId === id)
  // 别的操作还没完就稍等，不丢掉这次改动。
  for (let i = 0; i < 80 && !disposed; i++) {
    const row = current()
    if (!row || !(row.operation?.pending || submitting[id])) break
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  const row = current()
  if (disposed || offline.value || !row || !available(row, body.action as Action)) {
    delete presetPending[key]
    return
  }
  delete presetErrors[key]
  let serial = 0
  try {
    const result = await props.submit(id, body,
      AbortSignal.any([lifetime.signal, AbortSignal.timeout(12000)]))
    serial = result?.operation?.serial ?? 0
    if (!serial) throw new Error('Missing operation')
  } catch {
    if (!disposed) presetErrors[key] = '操作提交未确认，请刷新状态后再决定是否重试。'
  }
  try {
    for (let attempt = 0; serial && attempt < 20 && !disposed; attempt++) {
      await refresh()
      const op = snapshot.value?.providers.find(item => item.providerId === id)?.operation
      if (op?.serial !== serial || op.pending) {
        await new Promise(resolve => setTimeout(resolve, 150))
        continue
      }
      if (op.ok) onOk?.()
      else presetErrors[key] = describeError(op.error)
      break
    }
  } finally {
    if (!disposed) delete presetPending[key]
  }
}

function savePresetField(row: Provider, model: Model, target: Preset | string, patch: Record<string, unknown>) {
  const key = presetKey(target)
  // 草稿行第一次保存会新建预设，建好前不再提交第二次，免得建出两条。
  if (typeof target === 'string' && presetPending[key]) return
  presetPending[key] = { ...(presetPending[key] || {}), ...patch }
  if (typeof target === 'string') {
    void submitPreset(row, { action: 'savePreset', model: model.id, ...patch }, target,
      () => dropPresetDraft(row, model, target))
  } else {
    void submitPreset(row, { action: 'savePreset', presetId: target.id, ...patch }, target.id,
      () => { if (Object.prototype.hasOwnProperty.call(patch, 'name')) delete presetNameInput[target.id] })
  }
}

function commitPresetName(row: Provider, model: Model, target: Preset | string, event: Event) {
  const value = (event.target as HTMLInputElement).value.trim()
  const current = typeof target === 'string' ? '' : target.name
  if (value === current) {
    delete presetNameInput[presetKey(target)]
    delete presetErrors[presetKey(target)]
    return
  }
  presetNameInput[presetKey(target)] = value
  savePresetField(row, model, target, { name: value })
}

function removePresetRow(row: Provider, model: Model, target: Preset | string) {
  if (typeof target === 'string') {
    dropPresetDraft(row, model, target)
    return
  }
  void submitPreset(row, { action: 'removePreset', presetId: target.id }, target.id,
    () => { delete presetErrors[target.id] })
}

function modelRouteId(row: Provider, model: Model): string {
  return `vmp/${row.providerId}/${model.id}`
}

async function copyModelId(row: Provider, model: Model) {
  const fullId = modelRouteId(row, model)
  let ok = false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(fullId)
      ok = true
    }
  } catch {
    ok = false
  }
  if (!ok && typeof document !== 'undefined') {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = fullId
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      ok = document.execCommand('copy')
      document.body.removeChild(textarea)
    } catch {
      ok = false
    }
  }
  if (!ok || disposed) return
  copiedModelKey.value = fullId
  clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    if (copiedModelKey.value === fullId) copiedModelKey.value = null
  }, 1600)
}

function formatTestUsage(usage?: TestResult['usage']): string {
  if (!usage) return ''
  if (typeof usage.total_tokens === 'number') return `${usage.total_tokens.toLocaleString()} tokens`
  return ''
}

function usageUrl(value?: string | null) {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password &&
      !url.search && !url.hash ? url.href : null
  } catch {
    return null
  }
}

function schedule(delay: number) {
  clearTimeout(timer)
  timer = undefined
  if (disposed) return
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  timer = setTimeout(() => void refresh(), delay)
}

function handleVisibilityChange() {
  if (disposed || typeof document === 'undefined') return
  if (document.visibilityState === 'hidden') {
    clearTimeout(timer)
    timer = undefined
  } else if (!loading.value) {
    void refresh()
  }
}

async function refresh() {
  const own = ++revision
  loading.value = true
  try {
    const data = await props.loadProviders(
      AbortSignal.any([lifetime.signal, AbortSignal.timeout(12000)]))
    if (disposed || own !== revision) return
    if (!data || !Array.isArray(data.providers)) throw new Error('Invalid state')
    snapshot.value = data
    offline.value = false
    for (const row of data.providers) {
      const accounts = row.connection?.accounts || []
      const active = accounts.find(item => item.active)
      // 当前账号变化时才跟随，避免轮询覆盖下拉框中正在选择的其他账号。
      if (active && activeSeen[row.providerId] !== active.id) selections[row.providerId] = active.id
      activeSeen[row.providerId] = active?.id ?? null
      if (selections[row.providerId] === undefined ||
        (selections[row.providerId] !== '' && !accounts.some(item => item.id === selections[row.providerId]))) {
        selections[row.providerId] = accounts[0]?.id || ''
      }
      if (row.connection) {
        compatibility[row.providerId] = row.connection.omitSampling
        if (typeof row.connection.showReasoningSummary === 'boolean') {
          reasoningSummaryPref[row.providerId] = row.connection.showReasoningSummary
        }
      } else {
        compatibility[row.providerId] = row.omitSampling !== false
        if (reasoningSummaryPref[row.providerId] === undefined) {
          reasoningSummaryPref[row.providerId] = row.showReasoningSummary !== false
        }
      }
    }
    if (data.providers.some(row => row.operation?.pending)) {
      autoWarmPolls = 0
      schedule(1200)
    } else if (data.providers.some(row => row.connection?.ready && !row.models)) {
      if (autoWarmPolls < 3) {
        autoWarmPolls++
        schedule(2200)
      } else {
        schedule(30000)
      }
    } else {
      autoWarmPolls = 0
      schedule(30000)
    }
  } catch {
    if (disposed || own !== revision) return
    offline.value = true
    schedule(10000)
  } finally {
    if (own === revision) loading.value = false
  }
}

async function perform(
  row: Provider,
  action: Action,
  extra?: boolean | {
    modelId?: string
    visible?: boolean
    model?: string
    reasoningEffort?: string | null
    expandVariants?: boolean
    fast?: boolean
    verbosity?: string | null
    enabled?: boolean
  }
) {
  const id = row.providerId
  if (disposed || offline.value || !available(row, action) || submitting[id]) return
  if (action !== 'cancelSignIn' && busy(row)) return
  if (action === 'disconnect' &&
      !window.confirm('断开当前账号？正在进行的订阅请求将停止，并尝试撤销远端授权。')) return
  if (action === 'disable' &&
      !window.confirm('停用该供应商？已保存的模型选择可能暂时不可用。停用不等于退出账号。')) return
  if (action === 'testInference' &&
      !window.confirm('手动测试推理会向当前已连接账号发送一条极简探测消息，可能消耗少量套餐额度。确认继续？')) return

  const body: Record<string, unknown> = { action }
  if (action === 'connect') {
    // 重新授权始终针对当前账号；其余情况登录下拉框所选账号。
    const active = row.connection?.accounts.find(item => item.active)
    body.profileId = (extra === true ? active?.id : selections[id]) || null
    body.requestConsent = extra === true
  }
  if (action === 'activate') {
    if (!selections[id]) return
    body.profileId = selections[id]
  }
  if (action === 'acknowledgePlanUse') {
    const active = row.connection?.accounts.find(item => item.active)
    if (!active || !row.connection?.welcomePending) return
    body.profileId = active.id
  }
  if (action === 'enable') {
    body.omitSampling = compatibility[id] !== false
    body.showReasoningSummary = reasoningSummaryPref[id] !== false
  }
  if (action === 'setReasoningSummary' && typeof extra === 'object' && extra && typeof extra.enabled === 'boolean') {
    body.enabled = extra.enabled
  }
  if (action === 'toggleModel' && typeof extra === 'object' && extra) {
    body.modelId = extra.modelId
    body.visible = extra.visible
  }
  if (action === 'setModelReasoning' && typeof extra === 'object' && extra) {
    body.modelId = extra.modelId
    if (Object.prototype.hasOwnProperty.call(extra, 'reasoningEffort')) {
      body.reasoningEffort = extra.reasoningEffort
    }
    if (Object.prototype.hasOwnProperty.call(extra, 'expandVariants')) {
      body.expandVariants = extra.expandVariants
    }
    if (typeof extra.fast === 'boolean') body.fast = extra.fast
    // 默认详细程度，null 表示清除。
    if (Object.prototype.hasOwnProperty.call(extra, 'verbosity')) body.verbosity = extra.verbosity
  }
  if (action === 'testInference' && typeof extra === 'object' && extra?.model) {
    body.model = extra.model
  }

  submitting[id] = true
  actionErrors[id] = ''
  try {
    const result = await props.submit(id, body,
      AbortSignal.any([lifetime.signal, AbortSignal.timeout(12000)]))
    if (!result?.operation?.serial) throw new Error('Missing operation')
  } catch {
    if (!disposed) actionErrors[id] = '操作提交未确认，请刷新状态后再决定是否重试。'
  } finally {
    if (!disposed) {
      await refresh()
      submitting[id] = false
    }
  }
}

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange)
  }
  void refresh()
})
onBeforeUnmount(() => {
  disposed = true
  revision++
  clearTimeout(timer)
  clearTimeout(copyTimer)
  timer = undefined
  copyTimer = undefined
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
  welcomeDialog.value?.close()
  lifetime.abort()
})
</script>

<template>
  <section class="vmp-page" aria-label="VMP 模型供应商管理">
    <dialog ref="welcomeDialog" class="vmp-welcome" aria-labelledby="vmp-welcome-title"
            @cancel.prevent="acknowledgeWelcome">
      <template v-if="welcome">
        <div class="vmp-welcome-head">
          <div class="vmp-icon-badge is-accent" aria-hidden="true">
            <span class="material-symbols-outlined">verified_user</span>
          </div>
          <div>
            <div class="vmp-eyebrow">授权确认</div>
            <h3 id="vmp-welcome-title">{{ welcome.connection?.welcomeTitle || '正在使用你的套餐' }}</h3>
          </div>
        </div>
        <p class="vmp-welcome-copy">
          {{ welcome.connection?.welcomeMessage || '符合条件的请求将使用当前账号的套餐额度。' }}
        </p>
        <div v-if="welcome.operation?.ok === false" class="vmp-alert is-danger" role="alert">
          <span class="material-symbols-outlined" aria-hidden="true">error</span>
          <span>{{ describeError(welcome.operation.error) }}</span>
        </div>
        <div v-if="actionErrors[welcome.providerId]" class="vmp-alert is-warning" role="alert">
          <span class="material-symbols-outlined" aria-hidden="true">warning</span>
          <span>{{ actionErrors[welcome.providerId] }}</span>
        </div>
        <div class="vmp-welcome-actions">
          <a v-if="usageUrl(welcome.connection?.usageUrl)"
             class="vmp-link-chip"
             :href="usageUrl(welcome.connection?.usageUrl) || undefined"
             target="_blank" rel="noopener noreferrer">
            <span class="material-symbols-outlined" aria-hidden="true">open_in_new</span>
            <span>Manage usage</span>
          </a>
          <button type="button" class="vmp-btn vmp-btn--primary" :disabled="busy(welcome)"
                  @click="acknowledgeWelcome">
            <span class="material-symbols-outlined" aria-hidden="true">check</span>
            <span>{{ busy(welcome) ? '正在保存…' : '知道了 · Got it' }}</span>
          </button>
        </div>
      </template>
    </dialog>

    <header class="vmp-hero">
      <div class="vmp-hero-main">
        <div class="vmp-hero-emblem" aria-hidden="true">
          <span class="material-symbols-outlined">hub</span>
        </div>
        <div class="vmp-hero-copy">
          <div class="vmp-eyebrow">VCP MODEL PROVIDERS · 扩展模型网关</div>
          <h2>VMP 模型供应商管理</h2>
          <p>统一管理官方 OAuth 订阅与扩展模型来源，与原生 New API 渠道并行互补、互不干扰。</p>
        </div>
      </div>

      <div class="vmp-hero-side">
        <div v-if="snapshot" class="vmp-hero-chips">
          <span class="vmp-chip" :class="snapshot.applicationConfigured ? 'is-success' : 'is-warning'">
            <span class="material-symbols-outlined" aria-hidden="true">
              {{ snapshot.applicationConfigured ? 'check_circle' : 'link_off' }}
            </span>
            <span>{{ snapshot.applicationConfigured ? '聊天链路已接通' : '仅管理模式' }}</span>
          </span>
          <span class="vmp-chip is-neutral">
            <span class="material-symbols-outlined" aria-hidden="true">layers</span>
            <span>已就绪 {{ readyCount }} / {{ snapshot.providers.length }}</span>
          </span>
        </div>
        <button type="button" class="vmp-btn vmp-btn--outline" :disabled="loading" @click="autoWarmPolls = 0; refresh()">
          <span class="material-symbols-outlined" :class="{ 'is-spinning': loading }" aria-hidden="true">
            refresh
          </span>
          <span>{{ loading ? '刷新中…' : '刷新状态' }}</span>
        </button>
      </div>
    </header>

    <div v-if="offline" class="vmp-alert is-warning" role="alert">
      <span class="material-symbols-outlined" aria-hidden="true">wifi_off</span>
      <span>暂时无法读取管理服务。以下可能是旧状态，操作已暂停。</span>
    </div>
    <div v-else-if="!snapshot" class="vmp-alert is-info" role="status">
      <span class="material-symbols-outlined is-spinning" aria-hidden="true">progress_activity</span>
      <span>正在读取供应商状态…</span>
    </div>

    <template v-if="snapshot">
      <div v-if="!snapshot.applicationConfigured" class="vmp-alert is-warning" role="status">
        <span class="material-symbols-outlined" aria-hidden="true">link_off</span>
        <span>应用模型扩展尚未接通，当前仅可管理供应商连接，不能通过聊天调用扩展模型。</span>
      </div>

      <div v-if="!snapshot.providers.length" class="vmp-empty">
        <div class="vmp-empty-icon" aria-hidden="true">
          <span class="material-symbols-outlined">extension_off</span>
        </div>
        <strong>尚未发现扩展供应商</strong>
        <p>请通过原有插件管理功能安装并启用兼容的 VMP 供应商插件。</p>
      </div>

      <article v-for="row in snapshot.providers" :key="row.providerId" class="vmp-card">
        <header class="vmp-card-head">
          <div class="vmp-provider-ident">
            <div class="vmp-provider-emblem" :class="`is-${phaseTone(row)}`" aria-hidden="true">
              <span class="material-symbols-outlined">{{ providerIcon(row) }}</span>
            </div>
            <div class="vmp-provider-meta">
              <div class="vmp-provider-title-row">
                <h3>{{ row.displayName }}</h3>
                <span class="vmp-version-pill">v{{ row.version || '未知' }}</span>
              </div>
              <div class="vmp-provider-sub">
                <code class="vmp-prefix-pill">vmp/{{ row.providerId }}/*</code>
                <span class="vmp-provider-id">{{ row.providerId }}</span>
              </div>
            </div>
          </div>

          <span class="vmp-phase-pill" :class="`is-${phaseTone(row)}`">
            <span class="vmp-status-dot" aria-hidden="true" />
            <span>{{ phaseOf(row) }}</span>
          </span>
        </header>

        <div v-if="row.error" class="vmp-alert is-danger" role="alert">
          <span class="material-symbols-outlined" aria-hidden="true">error</span>
          <span>{{ describeError(row.error) }}</span>
        </div>
        <div v-if="row.connection?.lastError && row.connection.lastError !== 'PLAN_USAGE_LIMIT'" class="vmp-alert is-danger" role="alert">
          <span class="material-symbols-outlined" aria-hidden="true">error</span>
          <span>{{ describeError(row.connection.lastError) }}</span>
        </div>
        <div v-if="actionErrors[row.providerId]" class="vmp-alert is-warning" role="alert">
          <span class="material-symbols-outlined" aria-hidden="true">warning</span>
          <span>{{ actionErrors[row.providerId] }}</span>
        </div>

        <div v-if="row.operation?.pending && !isPresetAction(row.operation.action)" class="vmp-alert is-info" role="status">
          <span class="material-symbols-outlined" aria-hidden="true">
            {{ row.operation.action === 'connect' ? 'open_in_browser' : 'sync' }}
          </span>
          <span>{{ row.operation.action === 'connect' ? '请在系统浏览器中完成授权。' : '管理操作进行中…' }}</span>
        </div>
        <div v-else-if="row.operation?.ok === false && !isPresetAction(row.operation.action)" class="vmp-alert is-danger" role="alert">
          <span class="material-symbols-outlined" aria-hidden="true">error</span>
          <span>{{ describeError(row.operation.error) }}</span>
        </div>
        <div v-else-if="row.operation?.remoteRevocationConfirmed === false" class="vmp-alert is-warning" role="status">
          <span class="material-symbols-outlined" aria-hidden="true">warning</span>
          <span>已退出本地账号，但远端撤销尚未确认。请在供应商官方设置中检查连接。</span>
        </div>
        <div v-else-if="row.operation?.ok === true && row.operation.testResult" class="vmp-test-banner" role="status">
          <div class="vmp-test-banner-head">
            <span class="vmp-test-title">
              <span class="material-symbols-outlined" aria-hidden="true">verified</span>
              <span>测试推理通过</span>
            </span>
            <div class="vmp-test-chips">
              <span class="vmp-meta-chip">{{ row.operation.testResult.model }}</span>
              <span v-if="row.operation.testResult.reasoningEffort" class="vmp-meta-chip">
                档位：{{ row.operation.testResult.reasoningEffort }}
              </span>
              <span class="vmp-meta-chip is-latency">{{ row.operation.testResult.latencyMs }} ms</span>
              <span v-if="formatTestUsage(row.operation.testResult.usage)" class="vmp-meta-chip">
                {{ formatTestUsage(row.operation.testResult.usage) }}
              </span>
            </div>
          </div>
          <p class="vmp-test-preview">回复：{{ row.operation.testResult.preview }}</p>
        </div>

        <fieldset :disabled="offline" class="vmp-fieldset">
          <div v-if="!row.enabled && available(row, 'enable')" class="vmp-enable-panel">
            <div class="vmp-switch-grid">
              <label class="vmp-switch-card">
                <div class="vmp-switch-card-main">
                  <span class="vmp-switch-card-icon" aria-hidden="true">
                    <span class="material-symbols-outlined">tune</span>
                  </span>
                  <div class="vmp-switch-card-copy">
                    <strong>采样兼容模式</strong>
                    <small>自动省略供应商不支持的采样与输出长度上限参数</small>
                  </div>
                </div>
                <span class="vmp-switch">
                  <input v-model="compatibility[row.providerId]" type="checkbox" />
                  <span class="vmp-switch-track" aria-hidden="true">
                    <span class="vmp-switch-thumb" />
                  </span>
                </span>
              </label>

              <label class="vmp-switch-card">
                <div class="vmp-switch-card-main">
                  <span class="vmp-switch-card-icon" aria-hidden="true">
                    <span class="material-symbols-outlined">psychology</span>
                  </span>
                  <div class="vmp-switch-card-copy">
                    <strong>显示思考过程</strong>
                    <small>在聊天框折叠展示模型返回的思考摘要（不混入正文）</small>
                  </div>
                </div>
                <span class="vmp-switch">
                  <input v-model="reasoningSummaryPref[row.providerId]" type="checkbox" />
                  <span class="vmp-switch-track" aria-hidden="true">
                    <span class="vmp-switch-thumb" />
                  </span>
                </span>
              </label>
            </div>

            <div class="vmp-enable-actions">
              <button type="button" class="vmp-btn vmp-btn--primary" :disabled="busy(row)"
                      @click="perform(row, 'enable')">
                <span class="material-symbols-outlined" aria-hidden="true">power_settings_new</span>
                <span>启用供应商</span>
              </button>
            </div>
          </div>

          <template v-if="row.connection">
            <div class="vmp-toolbar">
              <div class="vmp-toolbar-left">
                <label v-if="row.connection.accounts.length" class="vmp-account-picker">
                  <span class="material-symbols-outlined" aria-hidden="true">account_circle</span>
                  <select v-model="selections[row.providerId]"
                          class="vmp-select"
                          aria-label="选择账号"
                          :disabled="busy(row)">
                    <option v-for="account in row.connection.accounts"
                            :key="account.id" :value="account.id">
                      {{ accountLabel(account) }}
                    </option>
                    <option value="">添加其他账号</option>
                  </select>
                </label>

                <button v-if="available(row, 'connect') && !row.connection.signedIn &&
                          !(available(row, 'activate') && switchTarget(row)?.signedIn)"
                        type="button" class="vmp-btn vmp-btn--primary" :disabled="busy(row)"
                        @click="perform(row, 'connect')">
                  <span class="material-symbols-outlined" aria-hidden="true">login</span>
                  <span>{{ row.connection.signInLabel || '连接账号' }}</span>
                </button>
                <button v-if="available(row, 'activate') && switchTarget(row)?.signedIn"
                        type="button" class="vmp-btn vmp-btn--primary" :disabled="busy(row)"
                        @click="perform(row, 'activate')">
                  <span class="material-symbols-outlined" aria-hidden="true">swap_horiz</span>
                  <span>切换到此账号</span>
                </button>
                <button v-else-if="available(row, 'connect') && row.connection.signedIn && switchTarget(row)"
                        type="button" class="vmp-btn vmp-btn--primary" :disabled="busy(row)"
                        @click="perform(row, 'connect')">
                  <span class="material-symbols-outlined" aria-hidden="true">login</span>
                  <span>{{ switchTarget(row)?.id ? '登录此账号' : '登录其他账号' }}</span>
                </button>
                <button v-if="available(row, 'connect') && row.connection.signedIn && !row.connection.planEnabled"
                        type="button" class="vmp-btn vmp-btn--primary" :disabled="busy(row)"
                        @click="perform(row, 'connect', true)">
                  <span class="material-symbols-outlined" aria-hidden="true">verified_user</span>
                  <span>重新授权套餐使用</span>
                </button>
                <button v-if="row.operation?.pending && row.operation.action === 'connect'"
                        type="button" class="vmp-btn vmp-btn--outline"
                        @click="perform(row, 'cancelSignIn')">
                  <span class="material-symbols-outlined" aria-hidden="true">close</span>
                  <span>取消登录</span>
                </button>
                <button v-if="available(row, 'resumeAfterUsageReview') && (row.connection.phase === 'usage-paused' || row.connection.lastError === 'PLAN_USAGE_LIMIT')"
                        type="button" class="vmp-btn vmp-btn--secondary" :disabled="busy(row)"
                        @click="perform(row, 'resumeAfterUsageReview')">
                  <span class="material-symbols-outlined" aria-hidden="true">play_arrow</span>
                  <span>{{ row.connection.phase === 'usage-paused' ? '已查看用量，恢复使用' : '清除限额提示' }}</span>
                </button>
                <button v-if="row.connection.signedIn && available(row, 'disconnect')"
                        type="button" class="vmp-btn vmp-btn--outline vmp-btn--danger-hover" :disabled="busy(row)"
                        @click="perform(row, 'disconnect')">
                  <span class="material-symbols-outlined" aria-hidden="true">logout</span>
                  <span>退出登录</span>
                </button>
                <a v-if="usageUrl(row.connection.usageUrl)"
                   class="vmp-link-chip"
                   :href="usageUrl(row.connection.usageUrl) || undefined"
                   target="_blank" rel="noopener noreferrer">
                  <span class="material-symbols-outlined" aria-hidden="true">open_in_new</span>
                  <span>Manage usage</span>
                </a>
              </div>

              <div class="vmp-toolbar-right">
                <label v-if="available(row, 'setReasoningSummary')"
                       class="vmp-inline-switch"
                       title="开启后在聊天框折叠展示模型返回的思考摘要；关闭后不请求也不显示思考摘要">
                  <span class="material-symbols-outlined" aria-hidden="true">psychology</span>
                  <span>显示思考过程</span>
                  <span class="vmp-switch vmp-switch--sm">
                    <input type="checkbox"
                           :checked="row.connection.showReasoningSummary !== false"
                           :disabled="busy(row)"
                           @change="perform(row, 'setReasoningSummary', { enabled: ($event.target as HTMLInputElement).checked })" />
                    <span class="vmp-switch-track" aria-hidden="true">
                      <span class="vmp-switch-thumb" />
                    </span>
                  </span>
                </label>

                <span class="vmp-compat-badge" :class="row.connection.omitSampling ? 'is-compat' : 'is-strict'"
                      :title="row.connection.omitSampling ? '供应商不支持的采样参数与输出长度上限不会发送' : '严格透传请求参数'">
                  <span class="material-symbols-outlined" aria-hidden="true">tune</span>
                  <span>{{ row.connection.omitSampling ? '采样兼容' : '严格参数' }}</span>
                </span>
              </div>
            </div>

            <div v-if="row.connection.phase === 'usage-paused' || row.connection.lastError === 'PLAN_USAGE_LIMIT'" class="vmp-alert is-warning" role="status">
              <span class="material-symbols-outlined" aria-hidden="true">warning</span>
              <span>当前已触发套餐用量限制。额度恢复后下次发消息会自动继续使用，无需手动点恢复或重新拉模型；也可先前往官方用量设置查看。</span>
            </div>
            <p v-if="row.connection.omittedParameters?.length" class="vmp-omitted-note">
              <span class="material-symbols-outlined" aria-hidden="true">info</span>
              <span>最近一次适配已自动省略不支持的参数：{{ row.connection.omittedParameters.join('、') }}</span>
            </p>

            <div class="vmp-metrics">
              <div class="vmp-metric-card">
                <div class="vmp-metric-label">
                  <span class="material-symbols-outlined" aria-hidden="true">verified_user</span>
                  <span>套餐与账号</span>
                </div>
                <strong class="vmp-metric-value" :class="{ 'is-ready': row.connection.planEnabled }">
                  {{ row.connection.planEnabled ? '已授权' : '未授权' }}
                </strong>
                <small class="vmp-metric-sub" :title="activeAccountText(row)">
                  {{ activeAccountText(row) }}
                </small>
              </div>

              <div class="vmp-metric-card">
                <div class="vmp-metric-label">
                  <span class="material-symbols-outlined" aria-hidden="true">layers</span>
                  <span>模型目录</span>
                </div>
                <strong class="vmp-metric-value">
                  {{ row.models ? `${visibleCount(row)} / ${totalCount(row)}` : '—' }}
                </strong>
                <small class="vmp-metric-sub">
                  {{ row.models ? `已启用展示（含 ${visionCount(row)} 个看图模型）` : '尚未同步模型目录' }}
                </small>
              </div>

              <div class="vmp-metric-card">
                <div class="vmp-metric-label">
                  <span class="material-symbols-outlined" aria-hidden="true">psychology</span>
                  <span>推理与兼容</span>
                </div>
                <strong class="vmp-metric-value">
                  {{ row.connection.showReasoningSummary !== false ? '思考已开启' : '思考已关闭' }}
                </strong>
                <small class="vmp-metric-sub">
                  采样：{{ row.connection.omitSampling ? '自动兼容' : '严格透传' }}
                </small>
              </div>

              <div class="vmp-metric-card">
                <div class="vmp-metric-label">
                  <span class="material-symbols-outlined" aria-hidden="true">bolt</span>
                  <span>本轮调用</span>
                </div>
                <strong class="vmp-metric-value">
                  {{ row.stats ? `${row.stats.succeeded} / ${row.stats.requests}` : '0 / 0' }}
                </strong>
                <small class="vmp-metric-sub">{{ callSubtext(row.stats) }}</small>
              </div>

              <div class="vmp-metric-card is-highlight">
                <div class="vmp-metric-label">
                  <span class="material-symbols-outlined" aria-hidden="true">savings</span>
                  <span>Token 与缓存</span>
                </div>
                <strong class="vmp-metric-value">
                  {{ (row.stats?.totalTokens ?? 0).toLocaleString() }}
                </strong>
                <small class="vmp-metric-sub">{{ formatCacheHit(row.stats) }}</small>
              </div>
            </div>

            <section class="vmp-directory">
              <div class="vmp-directory-head">
                <div class="vmp-directory-title">
                  <span class="material-symbols-outlined" aria-hidden="true">deployed_code</span>
                  <h4>模型目录</h4>
                  <small v-if="row.models?.updatedAt" class="vmp-updated-at">
                    更新于 {{ new Date(row.models.updatedAt).toLocaleString() }}
                  </small>
                </div>

                <div class="vmp-directory-actions">
                  <button v-if="available(row, 'testInference') && row.models?.items.length"
                          type="button" class="vmp-btn vmp-btn--secondary vmp-btn--sm"
                          :disabled="busy(row) || !row.connection.ready"
                          @click="perform(row, 'testInference', { model: preferredTestModel(row) })">
                    <span class="material-symbols-outlined" aria-hidden="true">science</span>
                    <span>测试推理</span>
                  </button>
                  <button v-if="available(row, 'refreshModels')"
                          type="button" class="vmp-btn vmp-btn--outline vmp-btn--sm"
                          :disabled="busy(row) || !row.connection.ready"
                          @click="perform(row, 'refreshModels')">
                    <span class="material-symbols-outlined" aria-hidden="true">sync</span>
                    <span>刷新模型</span>
                  </button>
                </div>
              </div>

              <div v-if="!row.models" class="vmp-directory-empty">
                <span class="material-symbols-outlined" aria-hidden="true">cloud_download</span>
                <p>{{ row.connection.ready ? '正在自动同步模型目录（不消耗套餐额度），也可点击右上角「刷新模型」立即拉取。' : '尚未取得有效目录。刷新模型不会发起推理，也不消耗套餐额度。' }}</p>
              </div>

              <template v-else>
                <div class="vmp-filter-bar">
                  <div class="vmp-search-box">
                    <span class="material-symbols-outlined vmp-search-icon" aria-hidden="true">search</span>
                    <input v-model="search[row.providerId]"
                           type="search"
                           class="vmp-search-input"
                           placeholder="搜索模型名称或 ID…"
                           aria-label="搜索模型" />
                    <button v-if="search[row.providerId]"
                            type="button"
                            class="vmp-search-clear"
                            aria-label="清空搜索"
                            @click="search[row.providerId] = ''">
                      <span class="material-symbols-outlined" aria-hidden="true">close</span>
                    </button>
                  </div>

                  <div class="vmp-filter-chips" role="group" aria-label="模型筛选">
                    <button v-for="tab in filterTabs(row)"
                            :key="tab.key"
                            type="button"
                            class="vmp-filter-chip"
                            :class="{ 'is-active': modelFilterOf(row) === tab.key }"
                            :aria-pressed="modelFilterOf(row) === tab.key"
                            @click="setModelFilter(row, tab.key)">
                      <span>{{ tab.label }}</span>
                      <span class="vmp-filter-count">{{ tab.count }}</span>
                    </button>
                  </div>
                </div>

                <div class="vmp-table-wrap">
                  <table class="vmp-table">
                    <thead>
                      <tr>
                        <th class="col-toggle">显示</th>
                        <th>模型与调用标识</th>
                        <th>上下文窗口</th>
                        <th>官方输入能力</th>
                        <th>当前支持</th>
                        <th>默认参数</th>
                      </tr>
                    </thead>
                    <tbody>
                      <template v-for="item in filteredModels(row)" :key="item.id">
                      <tr class="vmp-model-row" :class="{ 'is-hidden-row': item.visible === false }">
                        <td class="col-toggle">
                          <label class="vmp-switch vmp-switch--sm"
                                 :aria-label="`${item.visible !== false ? '隐藏' : '显示'} ${item.displayName}`">
                            <input type="checkbox"
                                   :checked="item.visible !== false"
                                   :disabled="busy(row) || !available(row, 'toggleModel')"
                                   @change="perform(row, 'toggleModel', { modelId: item.id, visible: ($event.target as HTMLInputElement).checked })" />
                            <span class="vmp-switch-track" aria-hidden="true">
                              <span class="vmp-switch-thumb" />
                            </span>
                          </label>
                        </td>

                        <td>
                          <div class="vmp-model-cell">
                            <strong class="vmp-model-name">{{ item.displayName }}</strong>
                            <button type="button"
                                    class="vmp-code-pill"
                                    :class="{ 'is-copied': copiedModelKey === modelRouteId(row, item) }"
                                    :title="`点击复制：${modelRouteId(row, item)}`"
                                    @click="copyModelId(row, item)">
                              <code>{{ modelRouteId(row, item) }}</code>
                              <span class="material-symbols-outlined" aria-hidden="true">
                                {{ copiedModelKey === modelRouteId(row, item) ? 'check' : 'content_copy' }}
                              </span>
                              <span v-if="copiedModelKey === modelRouteId(row, item)" class="vmp-copied-label">
                                已复制
                              </span>
                            </button>
                            <!-- 后缀可任意顺序组合，每种最多一个。 -->
                            <div v-if="suffixGroups(item).length" class="vmp-suffix-line">
                              <span class="vmp-suffix-label">可加后缀</span>
                              <template v-for="(group, index) in suffixGroups(item)" :key="index">
                                <span v-if="index" class="vmp-suffix-sep" aria-hidden="true">·</span>
                                <code>{{ group }}</code>
                              </template>
                            </div>
                          </div>
                        </td>

                        <td>
                          <div class="vmp-ctx-cell" :title="item.contextWindow ? `${item.contextWindow.toLocaleString()} tokens` : '未知'">
                            <span class="vmp-ctx-badge">{{ formatContextWindow(item.contextWindow) }}</span>
                            <small v-if="item.contextWindow" class="vmp-ctx-raw">
                              {{ item.contextWindow.toLocaleString() }}
                            </small>
                          </div>
                        </td>

                        <td>
                          <div v-if="item.inputModalities?.length" class="vmp-modality-list">
                            <span v-for="mod in item.inputModalities"
                                  :key="mod"
                                  class="vmp-modality-pill"
                                  :class="modalityTone(mod)">
                              <span class="material-symbols-outlined" aria-hidden="true">{{ modalityIcon(mod) }}</span>
                              <span>{{ modalityLabel(mod) }}</span>
                            </span>
                          </div>
                          <span v-else class="vmp-muted-text">未知</span>
                        </td>

                        <td>
                          <div v-if="item.supportedInput?.length" class="vmp-modality-list">
                            <span v-for="mod in item.supportedInput"
                                  :key="mod"
                                  class="vmp-modality-pill"
                                  :class="modalityTone(mod)">
                              <span class="material-symbols-outlined" aria-hidden="true">{{ modalityIcon(mod) }}</span>
                              <span>{{ modalityLabel(mod) }}</span>
                            </span>
                          </div>
                          <span v-else class="vmp-muted-text">
                            {{ item.supportedInput === null ? '未知' : '无' }}
                          </span>
                        </td>

                        <td>
                          <!-- 不带后缀调用时使用的默认参数，一行一项，左侧为参数名。 -->
                          <div v-if="item.reasoningLevels?.length || item.fast || item.verbosityLevels?.length" class="vmp-defaults">
                            <div class="vmp-defaults-row">
                              <span class="vmp-defaults-label">推理档位</span>
                              <select v-if="item.reasoningLevels?.length"
                                      :value="item.reasoningEffort || ''"
                                      class="vmp-select vmp-select--sm"
                                      :disabled="busy(row) || !available(row, 'setModelReasoning')"
                                      aria-label="默认推理档位"
                                      @change="perform(row, 'setModelReasoning', { modelId: item.id, reasoningEffort: ($event.target as HTMLSelectElement).value || null })">
                                <option value="">默认（不传）</option>
                                <option v-for="level in item.reasoningLevels" :key="level" :value="level">
                                  {{ level }}
                                </option>
                              </select>
                              <span v-else class="vmp-muted-text">
                                {{ item.reasoningLevels === null ? '未知' : '不支持' }}
                              </span>
                            </div>
                            <div v-if="item.verbosityLevels?.length" class="vmp-defaults-row">
                              <span class="vmp-defaults-label">详细程度</span>
                              <select :value="item.verbosity || ''"
                                      class="vmp-select vmp-select--sm"
                                      :disabled="busy(row) || !available(row, 'setModelReasoning')"
                                      aria-label="默认详细程度"
                                      @change="perform(row, 'setModelReasoning', { modelId: item.id, verbosity: ($event.target as HTMLSelectElement).value || null })">
                                <option value="">默认（不传）</option>
                                <option v-for="level in item.verbosityLevels" :key="level" :value="level">
                                  {{ level }}
                                </option>
                              </select>
                            </div>
                            <div v-if="item.fast" class="vmp-defaults-row">
                              <span class="vmp-defaults-label">快速模式</span>
                              <label class="vmp-switch vmp-switch--sm" aria-label="默认快速模式">
                                <input type="checkbox"
                                       :checked="item.fastDefault === true"
                                       :disabled="busy(row) || !available(row, 'setModelReasoning')"
                                       @change="perform(row, 'setModelReasoning', { modelId: item.id, fast: ($event.target as HTMLInputElement).checked })" />
                                <span class="vmp-switch-track" aria-hidden="true">
                                  <span class="vmp-switch-thumb" />
                                </span>
                              </label>
                            </div>
                            <div v-if="item.reasoningLevels?.length" class="vmp-defaults-row">
                              <span class="vmp-defaults-label">展开后缀</span>
                              <label class="vmp-switch vmp-switch--sm" aria-label="展开推理档位后缀"
                                     title="开启后在 VCPChat 模型列表中额外展开 -low / -medium / -high / -xhigh 等变体，便于不同 Agent 各自选档">
                                <input type="checkbox"
                                       :checked="item.expandReasoningVariants === true"
                                       :disabled="busy(row) || !available(row, 'setModelReasoning')"
                                       @change="perform(row, 'setModelReasoning', { modelId: item.id, expandVariants: ($event.target as HTMLInputElement).checked })" />
                                <span class="vmp-switch-track" aria-hidden="true">
                                  <span class="vmp-switch-thumb" />
                                </span>
                              </label>
                            </div>
                          </div>
                          <span v-else class="vmp-muted-text">
                            {{ item.reasoningLevels === null ? '未知' : '不支持' }}
                          </span>
                        </td>
                      </tr>
                      <!-- 预设。只有打开显示的预设进入模型列表；没起名时用后缀名。 -->
                      <tr class="vmp-preset-row" :class="{ 'is-hidden-row': item.visible === false }">
                        <td colspan="6">
                          <div class="vmp-presets">
                            <div class="vmp-presets-head">
                              <span class="vmp-presets-title">预设</span>
                              <span v-if="!presetsOf(row, item).length && !draftsOf(row, item).length" class="vmp-muted-text">
                                尚无预设。新增后可在模型列表中直接选用。
                              </span>
                              <button type="button" class="vmp-btn vmp-btn--outline vmp-btn--sm"
                                      :disabled="presetLocked(row) || !available(row, 'savePreset')"
                                      @click="addPresetDraft(row, item)">
                                <span class="material-symbols-outlined" aria-hidden="true">add</span>
                                <span>新增预设</span>
                              </button>
                            </div>
                            <table v-if="presetsOf(row, item).length || draftsOf(row, item).length" class="vmp-preset-table">
                              <thead>
                                <tr>
                                  <th class="col-toggle">显示</th>
                                  <th>名称（可留空）</th>
                                  <th>推理档位</th>
                                  <th v-if="item.verbosityLevels?.length">详细程度</th>
                                  <th v-if="item.fast">快速</th>
                                  <th>模型名</th>
                                  <th class="col-action"></th>
                                </tr>
                              </thead>
                              <tbody>
                                <template v-for="target in [...presetsOf(row, item), ...draftsOf(row, item)]"
                                          :key="typeof target === 'string' ? target : target.id">
                                  <tr :class="{ 'is-off': typeof target !== 'string' && !target.visible }">
                                    <td class="col-toggle">
                                      <label class="vmp-switch vmp-switch--sm" aria-label="在模型列表中显示该预设">
                                        <input type="checkbox"
                                               :checked="presetField(target, 'visible') === true"
                                               :disabled="presetLocked(row, target) || !available(row, 'savePreset')"
                                               @change="savePresetField(row, item, target, { visible: ($event.target as HTMLInputElement).checked })" />
                                        <span class="vmp-switch-track" aria-hidden="true">
                                          <span class="vmp-switch-thumb" />
                                        </span>
                                      </label>
                                    </td>
                                    <td>
                                      <input type="text"
                                             class="vmp-preset-name"
                                             :value="presetNameValue(target)"
                                             placeholder="留空则使用后缀名"
                                             aria-label="预设名称"
                                             spellcheck="false"
                                             autocomplete="off"
                                             maxlength="128"
                                             :disabled="presetLocked(row, target) || !available(row, 'savePreset')"
                                             @input="presetNameInput[presetKey(target)] = ($event.target as HTMLInputElement).value"
                                             @blur="commitPresetName(row, item, target, $event)"
                                             @keydown.enter.prevent="($event.target as HTMLInputElement).blur()" />
                                    </td>
                                    <td>
                                      <select v-if="item.reasoningLevels?.length"
                                              :value="presetField(target, 'effort') || ''"
                                              class="vmp-select vmp-select--sm"
                                              aria-label="预设推理档位"
                                              :disabled="presetLocked(row, target) || !available(row, 'savePreset')"
                                              @change="savePresetField(row, item, target, { effort: ($event.target as HTMLSelectElement).value || null })">
                                        <option value="">跟随默认</option>
                                        <option v-for="level in item.reasoningLevels" :key="level" :value="level">{{ level }}</option>
                                      </select>
                                      <span v-else class="vmp-muted-text">不支持</span>
                                    </td>
                                    <td v-if="item.verbosityLevels?.length">
                                      <select :value="presetField(target, 'verbosity') || ''"
                                              class="vmp-select vmp-select--sm"
                                              aria-label="预设详细程度"
                                              :disabled="presetLocked(row, target) || !available(row, 'savePreset')"
                                              @change="savePresetField(row, item, target, { verbosity: ($event.target as HTMLSelectElement).value || null })">
                                        <option value="">跟随默认</option>
                                        <option v-for="level in item.verbosityLevels" :key="level" :value="level">{{ level }}</option>
                                      </select>
                                    </td>
                                    <td v-if="item.fast">
                                      <label class="vmp-switch vmp-switch--sm" aria-label="预设快速模式">
                                        <input type="checkbox"
                                               :checked="presetField(target, 'fast') === true"
                                               :disabled="presetLocked(row, target) || !available(row, 'savePreset')"
                                               @change="savePresetField(row, item, target, { fast: ($event.target as HTMLInputElement).checked })" />
                                        <span class="vmp-switch-track" aria-hidden="true">
                                          <span class="vmp-switch-thumb" />
                                        </span>
                                      </label>
                                    </td>
                                    <td>
                                      <code v-if="typeof target !== 'string'" class="vmp-preset-chat-name">{{ target.chatName }}</code>
                                      <span v-else class="vmp-muted-text">设定名称或任一参数后保存</span>
                                    </td>
                                    <td class="col-action">
                                      <button type="button" class="vmp-btn vmp-btn--outline vmp-btn--sm vmp-btn--danger-hover"
                                              :disabled="presetLocked(row, target) || !available(row, 'removePreset')"
                                              @click="removePresetRow(row, item, target)">
                                        删除
                                      </button>
                                    </td>
                                  </tr>
                                  <tr v-if="presetErrors[presetKey(target)]" class="vmp-preset-error-row">
                                    <td :colspan="5 + (item.verbosityLevels?.length ? 1 : 0) + (item.fast ? 1 : 0)">
                                      <span class="vmp-preset-error" role="alert">
                                        {{ presetErrors[presetKey(target)] }}
                                      </span>
                                    </td>
                                  </tr>
                                </template>
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                      </template>
                    </tbody>
                  </table>
                </div>

                <div v-if="!filteredModels(row).length" class="vmp-no-match">
                  <span class="material-symbols-outlined" aria-hidden="true">search_off</span>
                  <span>当前筛选条件下没有匹配的模型。</span>
                </div>
              </template>
            </section>
          </template>

          <footer v-if="available(row, 'disable')" class="vmp-card-footer">
            <button type="button" class="vmp-btn vmp-btn--outline vmp-btn--danger-hover"
                    :disabled="busy(row)" @click="perform(row, 'disable')">
              <span class="material-symbols-outlined" aria-hidden="true">block</span>
              <span>停用供应商</span>
            </button>
          </footer>
        </fieldset>
      </article>
    </template>
  </section>
</template>

<style scoped>
.vmp-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-4, 16px);
  max-width: 1260px;
  margin: 0 auto;
  padding: var(--space-2, 8px) 0 var(--space-6, 32px);
  color: var(--primary-text, inherit);
}

.vmp-fieldset {
  display: flex;
  flex-direction: column;
  gap: var(--space-4, 16px);
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}

.vmp-eyebrow {
  color: var(--highlight-text, #38bdf8);
  font-size: var(--font-size-caption);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

/* ── Hero Banner ── */
.vmp-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-4, 16px);
  padding: var(--space-5, 24px);
  border: 1px solid color-mix(in srgb, var(--highlight-text, #38bdf8) 22%, var(--border-color, rgba(148, 163, 184, 0.2)));
  border-radius: var(--radius-lg, 14px);
  background:
    linear-gradient(
      135deg,
      color-mix(in srgb, var(--highlight-text, #38bdf8) 11%, transparent),
      transparent 58%
    ),
    var(--secondary-bg, transparent);
  backdrop-filter: var(--glass-blur, blur(20px));
  -webkit-backdrop-filter: var(--glass-blur, blur(20px));
  box-shadow: var(--shadow-md, 0 4px 16px rgba(0, 0, 0, 0.14));
}

.vmp-hero-main {
  display: flex;
  align-items: center;
  gap: var(--space-4, 16px);
  min-width: 0;
  flex: 1 1 360px;
}

.vmp-hero-emblem {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 52px;
  height: 52px;
  border-radius: var(--radius-lg, 14px);
  border: 1px solid color-mix(in srgb, var(--highlight-text, #38bdf8) 32%, transparent);
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 14%, transparent);
  color: var(--highlight-text, #38bdf8);
}

.vmp-hero-emblem .material-symbols-outlined {
  font-size: var(--font-size-section-icon);
}

.vmp-hero-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.vmp-hero-copy h2 {
  margin: 0;
  color: var(--primary-text, inherit);
  font-size: var(--font-size-display);
  font-weight: 700;
  line-height: 1.25;
}

.vmp-hero-copy p {
  margin: 0;
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-helper);
  line-height: 1.5;
}

.vmp-hero-side {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-3, 12px);
}

.vmp-hero-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2, 8px);
}

.vmp-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.25));
  border-radius: var(--radius-full, 9999px);
  font-size: var(--font-size-caption);
  font-weight: 600;
  white-space: nowrap;
}

.vmp-chip .material-symbols-outlined {
  font-size: var(--font-size-body);
}

.vmp-chip.is-success {
  border-color: var(--success-border, rgba(34, 197, 94, 0.35));
  background: var(--success-bg, rgba(34, 197, 94, 0.14));
  color: var(--success-text, var(--success-color, #22c55e));
}

.vmp-chip.is-warning {
  border-color: var(--warning-border, rgba(245, 158, 11, 0.35));
  background: var(--warning-bg, rgba(245, 158, 11, 0.14));
  color: var(--warning-text, var(--warning-color, #f59e0b));
}

.vmp-chip.is-neutral {
  background: var(--surface-overlay, rgba(148, 163, 184, 0.1));
  color: var(--primary-text, inherit);
}

/* ── Alerts & Empty State ── */
.vmp-alert {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2, 8px);
  padding: 11px 14px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.25));
  border-radius: var(--radius-md, 10px);
  font-size: var(--font-size-helper);
  line-height: 1.5;
}

.vmp-alert .material-symbols-outlined {
  flex: 0 0 auto;
  margin-top: 1px;
  font-size: var(--font-size-emphasis);
}

.vmp-alert.is-info {
  border-color: var(--info-border, rgba(56, 189, 248, 0.32));
  background: var(--info-bg, rgba(56, 189, 248, 0.12));
  color: var(--info-text, var(--primary-text, inherit));
}

.vmp-alert.is-warning {
  border-color: var(--warning-border, rgba(245, 158, 11, 0.35));
  background: var(--warning-bg, rgba(245, 158, 11, 0.12));
  color: var(--warning-text, var(--warning-color, #f59e0b));
}

.vmp-alert.is-danger {
  border-color: var(--danger-border, rgba(239, 68, 68, 0.35));
  background: var(--danger-bg, rgba(239, 68, 68, 0.12));
  color: var(--danger-text, var(--danger-color, #ef4444));
}

.vmp-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2, 8px);
  padding: var(--space-7, 48px) var(--space-5, 24px);
  border: 1px dashed var(--border-color, rgba(148, 163, 184, 0.3));
  border-radius: var(--radius-lg, 14px);
  background: var(--secondary-bg, transparent);
  text-align: center;
}

.vmp-empty-icon {
  display: grid;
  place-items: center;
  width: 56px;
  height: 56px;
  margin-bottom: var(--space-1, 4px);
  border-radius: var(--radius-full, 9999px);
  background: var(--accent-bg, rgba(56, 189, 248, 0.12));
  color: var(--secondary-text, inherit);
}

.vmp-empty-icon .material-symbols-outlined {
  font-size: var(--font-size-icon-empty);
}

.vmp-empty strong {
  font-size: var(--font-size-emphasis);
}

.vmp-empty p {
  margin: 0;
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-helper);
}

/* ── Provider Workbench Card ── */
.vmp-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-4, 16px);
  padding: var(--space-5, 24px);
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.2));
  border-radius: var(--radius-lg, 14px);
  background:
    linear-gradient(180deg, var(--surface-overlay-soft, rgba(255, 255, 255, 0.02)), transparent 120px),
    var(--secondary-bg, transparent);
  backdrop-filter: var(--glass-blur, blur(20px));
  -webkit-backdrop-filter: var(--glass-blur, blur(20px));
  box-shadow: var(--shadow-sm, 0 2px 10px rgba(0, 0, 0, 0.1));
}

.vmp-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3, 12px);
  padding-bottom: var(--space-3, 12px);
  border-bottom: 1px solid var(--border-color, rgba(148, 163, 184, 0.18));
}

.vmp-provider-ident {
  display: flex;
  align-items: center;
  gap: var(--space-3, 12px);
  min-width: 0;
}

.vmp-provider-emblem {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  border-radius: var(--radius-md, 10px);
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.24));
  background: var(--surface-overlay, rgba(148, 163, 184, 0.08));
  color: var(--secondary-text, inherit);
}

.vmp-provider-emblem .material-symbols-outlined {
  font-size: var(--font-size-display);
}

.vmp-provider-emblem.is-ready {
  border-color: var(--success-border, rgba(34, 197, 94, 0.35));
  background: var(--success-bg, rgba(34, 197, 94, 0.14));
  color: var(--success-text, var(--success-color, #22c55e));
}

.vmp-provider-emblem.is-pending {
  border-color: var(--info-border, rgba(56, 189, 248, 0.35));
  background: var(--info-bg, rgba(56, 189, 248, 0.14));
  color: var(--highlight-text, #38bdf8);
}

.vmp-provider-emblem.is-warn {
  border-color: var(--warning-border, rgba(245, 158, 11, 0.35));
  background: var(--warning-bg, rgba(245, 158, 11, 0.14));
  color: var(--warning-text, var(--warning-color, #f59e0b));
}

.vmp-provider-emblem.is-danger {
  border-color: var(--danger-border, rgba(239, 68, 68, 0.35));
  background: var(--danger-bg, rgba(239, 68, 68, 0.14));
  color: var(--danger-text, var(--danger-color, #ef4444));
}

.vmp-provider-meta {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.vmp-provider-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2, 8px);
}

.vmp-provider-title-row h3 {
  margin: 0;
  color: var(--primary-text, inherit);
  font-size: var(--font-size-title);
  font-weight: 700;
  line-height: 1.25;
}

.vmp-version-pill {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 8px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.25));
  border-radius: var(--radius-full, 9999px);
  background: var(--surface-overlay, rgba(148, 163, 184, 0.08));
  color: var(--secondary-text, inherit);
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-caption);
  font-weight: 600;
}

.vmp-provider-sub {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2, 8px);
}

.vmp-prefix-pill {
  padding: 2px 8px;
  border-radius: var(--radius-sm, 6px);
  background: var(--accent-bg, rgba(56, 189, 248, 0.1));
  color: var(--highlight-text, #38bdf8);
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-caption);
}

.vmp-provider-id {
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
}

.vmp-phase-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 30px;
  padding: 0 13px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.25));
  border-radius: var(--radius-full, 9999px);
  background: var(--surface-overlay, rgba(148, 163, 184, 0.1));
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-helper);
  font-weight: 600;
  white-space: nowrap;
}

.vmp-status-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--radius-full, 9999px);
  background: currentColor;
  flex: 0 0 auto;
}

.vmp-phase-pill.is-ready {
  border-color: var(--success-border, rgba(34, 197, 94, 0.4));
  background: var(--success-bg, rgba(34, 197, 94, 0.14));
  color: var(--success-text, var(--success-color, #22c55e));
}

.vmp-phase-pill.is-ready .vmp-status-dot {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--success-color, #22c55e) 24%, transparent);
}

.vmp-phase-pill.is-pending {
  border-color: var(--info-border, rgba(56, 189, 248, 0.4));
  background: var(--info-bg, rgba(56, 189, 248, 0.14));
  color: var(--info-text, var(--highlight-text, #38bdf8));
}

.vmp-phase-pill.is-warn {
  border-color: var(--warning-border, rgba(245, 158, 11, 0.4));
  background: var(--warning-bg, rgba(245, 158, 11, 0.14));
  color: var(--warning-text, var(--warning-color, #f59e0b));
}

.vmp-phase-pill.is-danger {
  border-color: var(--danger-border, rgba(239, 68, 68, 0.4));
  background: var(--danger-bg, rgba(239, 68, 68, 0.14));
  color: var(--danger-text, var(--danger-color, #ef4444));
}

/* ── Test Inference Result Banner ── */
.vmp-test-banner {
  display: flex;
  flex-direction: column;
  gap: var(--space-2, 8px);
  padding: var(--space-3, 12px) var(--space-4, 16px);
  border: 1px solid var(--success-border, rgba(34, 197, 94, 0.35));
  border-radius: var(--radius-md, 10px);
  background:
    linear-gradient(
      90deg,
      color-mix(in srgb, var(--success-color, #22c55e) 13%, transparent),
      color-mix(in srgb, var(--success-color, #22c55e) 5%, transparent)
    );
}

.vmp-test-banner-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2, 8px);
}

.vmp-test-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--success-text, var(--success-color, #22c55e));
  font-size: var(--font-size-helper);
  font-weight: 700;
}

.vmp-test-title .material-symbols-outlined {
  font-size: var(--font-size-emphasis);
}

.vmp-test-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.vmp-meta-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 1px solid color-mix(in srgb, var(--success-color, #22c55e) 26%, transparent);
  border-radius: var(--radius-full, 9999px);
  background: color-mix(in srgb, var(--secondary-bg, #000) 55%, transparent);
  color: var(--primary-text, inherit);
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-caption);
  font-weight: 600;
}

.vmp-meta-chip.is-latency {
  color: var(--success-text, var(--success-color, #22c55e));
}

.vmp-test-preview {
  margin: 0;
  color: var(--primary-text, inherit);
  font-size: var(--font-size-helper);
  line-height: 1.5;
  word-break: break-word;
}

/* ── Pre-Enable Strategy Panel ── */
.vmp-enable-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-3, 12px);
}

.vmp-switch-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: var(--space-3, 12px);
}

.vmp-switch-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3, 12px);
  padding: 14px 16px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.22));
  border-radius: var(--radius-md, 10px);
  background: var(--tertiary-bg, rgba(148, 163, 184, 0.06));
  cursor: pointer;
  transition:
    border-color var(--transition-fast, 0.2s ease),
    background-color var(--transition-fast, 0.2s ease);
}

.vmp-switch-card:hover {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 38%, var(--border-color, transparent));
  background: var(--accent-bg, rgba(56, 189, 248, 0.08));
}

.vmp-switch-card-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.vmp-switch-card-icon {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-sm, 6px);
  background: var(--accent-bg, rgba(56, 189, 248, 0.12));
  color: var(--highlight-text, #38bdf8);
}

.vmp-switch-card-icon .material-symbols-outlined {
  font-size: var(--font-size-emphasis);
}

.vmp-switch-card-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.vmp-switch-card-copy strong {
  color: var(--primary-text, inherit);
  font-size: var(--font-size-helper);
  font-weight: 600;
}

.vmp-switch-card-copy small {
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
  line-height: 1.4;
}

.vmp-enable-actions {
  display: flex;
  justify-content: flex-start;
}

/* ── Custom Pill Switch ── */
.vmp-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  cursor: pointer;
}

.vmp-switch input {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: 0;
  opacity: 0;
  pointer-events: none;
}

.vmp-switch-track {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 40px;
  height: 22px;
  padding: 2px;
  border: 1px solid var(--switch-track-off-border, rgba(148, 163, 184, 0.35));
  border-radius: var(--radius-full, 9999px);
  background: var(--switch-track-off-bg, rgba(148, 163, 184, 0.22));
  transition:
    background-color var(--transition-fast, 0.2s ease),
    border-color var(--transition-fast, 0.2s ease);
}

.vmp-switch-thumb {
  width: 16px;
  height: 16px;
  border-radius: var(--radius-full, 9999px);
  background: var(--on-accent-text, #fff);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28);
  transition: transform var(--transition-fast, 0.2s ease);
}

.vmp-switch--sm .vmp-switch-track {
  width: 34px;
  height: 19px;
}

.vmp-switch--sm .vmp-switch-thumb {
  width: 13px;
  height: 13px;
}

.vmp-switch input:checked + .vmp-switch-track {
  border-color: var(--switch-track-on-border, var(--highlight-text, #38bdf8));
  background: var(--switch-track-on-bg, var(--button-bg, #0284c7));
}

.vmp-switch input:checked + .vmp-switch-track .vmp-switch-thumb {
  transform: translateX(18px);
}

.vmp-switch--sm input:checked + .vmp-switch-track .vmp-switch-thumb {
  transform: translateX(15px);
}

.vmp-switch input:focus-visible + .vmp-switch-track {
  outline: 2px solid var(--highlight-text, #38bdf8);
  outline-offset: 2px;
}

.vmp-switch input:disabled + .vmp-switch-track {
  opacity: 0.45;
  cursor: not-allowed;
}

/* ── Control Toolbar ── */
.vmp-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3, 12px);
  padding: 12px 14px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.2));
  border-radius: var(--radius-md, 10px);
  background: var(--tertiary-bg, rgba(148, 163, 184, 0.06));
}

.vmp-toolbar-left,
.vmp-toolbar-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2, 8px);
}

.vmp-account-picker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--secondary-text, inherit);
}

.vmp-account-picker .material-symbols-outlined {
  font-size: var(--font-size-title);
  color: var(--highlight-text, #38bdf8);
}

.vmp-inline-switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.22));
  border-radius: var(--radius-full, 9999px);
  background: color-mix(in srgb, var(--primary-bg, transparent) 38%, transparent);
  color: var(--primary-text, inherit);
  font-size: var(--font-size-helper);
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.vmp-inline-switch .material-symbols-outlined {
  font-size: var(--font-size-emphasis);
  color: var(--highlight-text, #38bdf8);
}

.vmp-compat-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 11px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.22));
  border-radius: var(--radius-full, 9999px);
  font-size: var(--font-size-caption);
  font-weight: 600;
  white-space: nowrap;
}

.vmp-compat-badge .material-symbols-outlined {
  font-size: var(--font-size-body);
}

.vmp-compat-badge.is-compat {
  border-color: var(--warning-border, rgba(245, 158, 11, 0.35));
  background: var(--warning-bg, rgba(245, 158, 11, 0.12));
  color: var(--warning-text, var(--warning-color, #f59e0b));
}

.vmp-compat-badge.is-strict {
  border-color: var(--info-border, rgba(56, 189, 248, 0.32));
  background: var(--info-bg, rgba(56, 189, 248, 0.1));
  color: var(--info-text, var(--highlight-text, #38bdf8));
}

.vmp-omitted-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: calc(var(--space-2, 8px) * -1) 0 0;
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
}

.vmp-omitted-note .material-symbols-outlined {
  font-size: var(--font-size-body);
  color: var(--warning-text, var(--warning-color, #f59e0b));
}

/* ── Telemetry Metrics Grid ── */
.vmp-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: var(--space-3, 12px);
}

.vmp-metric-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 14px 16px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.2));
  border-radius: var(--radius-md, 10px);
  background: var(--tertiary-bg, rgba(148, 163, 184, 0.06));
  transition:
    border-color var(--transition-fast, 0.2s ease),
    background-color var(--transition-fast, 0.2s ease);
}

.vmp-metric-card:hover {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 28%, var(--border-color, transparent));
}

.vmp-metric-card.is-highlight {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 28%, var(--border-color, transparent));
  background:
    linear-gradient(
      135deg,
      color-mix(in srgb, var(--highlight-text, #38bdf8) 10%, transparent),
      transparent 75%
    ),
    var(--tertiary-bg, rgba(148, 163, 184, 0.06));
}

.vmp-metric-label {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
  font-weight: 600;
}

.vmp-metric-label .material-symbols-outlined {
  font-size: var(--font-size-body);
  color: var(--highlight-text, #38bdf8);
}

.vmp-metric-value {
  color: var(--primary-text, inherit);
  font-size: var(--font-size-metric-secondary);
  font-weight: 700;
  line-height: 1.15;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vmp-metric-value.is-ready {
  color: var(--success-text, var(--success-color, #22c55e));
}

.vmp-metric-sub {
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── Model Directory ── */
.vmp-directory {
  display: flex;
  flex-direction: column;
  gap: var(--space-3, 12px);
  padding-top: var(--space-2, 8px);
}

.vmp-directory-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3, 12px);
}

.vmp-directory-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2, 8px);
}

.vmp-directory-title .material-symbols-outlined {
  color: var(--highlight-text, #38bdf8);
  font-size: var(--font-size-title);
}

.vmp-directory-title h4 {
  margin: 0;
  font-size: var(--font-size-emphasis);
  font-weight: 700;
}

.vmp-updated-at {
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
}

.vmp-directory-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2, 8px);
}

.vmp-directory-empty {
  display: flex;
  align-items: center;
  gap: var(--space-2, 8px);
  padding: var(--space-4, 16px);
  border: 1px dashed var(--border-color, rgba(148, 163, 184, 0.28));
  border-radius: var(--radius-md, 10px);
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-helper);
}

.vmp-directory-empty p {
  margin: 0;
}

.vmp-filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3, 12px);
}

.vmp-search-box {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 240px;
  max-width: 380px;
  min-width: 200px;
}

.vmp-search-icon {
  position: absolute;
  left: 10px;
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-emphasis);
  pointer-events: none;
}

.vmp-search-input {
  width: 100%;
  height: 34px;
  padding: 0 32px 0 34px;
  border: 1px solid color-mix(in srgb, var(--border-color, rgba(148, 163, 184, 0.25)) 95%, transparent);
  border-radius: var(--radius-md, 10px);
  background: color-mix(in srgb, var(--primary-bg, transparent) 44%, transparent);
  color: var(--primary-text, inherit);
  font: inherit;
  font-size: var(--font-size-helper);
  outline: none;
  transition:
    border-color var(--transition-fast, 0.2s ease),
    background-color var(--transition-fast, 0.2s ease);
}

.vmp-search-input::placeholder {
  color: var(--secondary-text, inherit);
  opacity: 0.8;
}

.vmp-search-input:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 38%, var(--border-color, transparent));
}

.vmp-search-input:focus-visible {
  border-color: var(--highlight-text, #38bdf8);
  outline: 2px solid var(--focus-ring, rgba(56, 189, 248, 0.28));
  outline-offset: 1px;
}

.vmp-search-clear {
  position: absolute;
  right: 6px;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: var(--radius-full, 9999px);
  background: transparent;
  color: var(--secondary-text, inherit);
  cursor: pointer;
}

.vmp-search-clear:hover {
  background: var(--surface-overlay-strong, rgba(148, 163, 184, 0.16));
  color: var(--primary-text, inherit);
}

.vmp-search-clear .material-symbols-outlined {
  font-size: var(--font-size-body);
}

.vmp-filter-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.vmp-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.24));
  border-radius: var(--radius-full, 9999px);
  background: transparent;
  color: var(--secondary-text, inherit);
  font: inherit;
  font-size: var(--font-size-caption);
  font-weight: 600;
  cursor: pointer;
  transition:
    color var(--transition-fast, 0.2s ease),
    border-color var(--transition-fast, 0.2s ease),
    background-color var(--transition-fast, 0.2s ease);
}

.vmp-filter-chip:hover {
  color: var(--primary-text, inherit);
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 38%, var(--border-color, transparent));
  background: var(--surface-overlay, rgba(148, 163, 184, 0.08));
}

.vmp-filter-chip.is-active {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 52%, transparent);
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 15%, transparent);
  color: var(--highlight-text, #38bdf8);
}

.vmp-filter-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 16px;
  padding: 0 5px;
  border-radius: var(--radius-full, 9999px);
  background: var(--surface-overlay, rgba(148, 163, 184, 0.14));
  font-size: var(--font-size-caption);
  font-weight: 700;
  line-height: 1;
}

.vmp-filter-chip.is-active .vmp-filter-count {
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 22%, transparent);
}

/* ── Modern Table Frame ── */
.vmp-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.22));
  border-radius: var(--radius-md, 10px);
  background: color-mix(in srgb, var(--primary-bg, transparent) 28%, transparent);
}

.vmp-table {
  width: 100%;
  min-width: 760px;
  border-collapse: collapse;
  font-size: var(--font-size-helper);
}

.vmp-table th,
.vmp-table td {
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-color, rgba(148, 163, 184, 0.16));
  text-align: left;
  vertical-align: middle;
}

.vmp-table th {
  height: 42px;
  background: var(--surface-overlay, rgba(148, 163, 184, 0.06));
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
  font-weight: 700;
  letter-spacing: 0.03em;
  white-space: nowrap;
}

.vmp-table tbody tr {
  transition:
    background-color var(--transition-fast, 0.2s ease),
    opacity var(--transition-fast, 0.2s ease);
}

.vmp-table tbody tr:hover {
  background: var(--surface-overlay, rgba(148, 163, 184, 0.06));
}

.vmp-table tbody tr:last-child td {
  border-bottom: 0;
}

.vmp-table tbody tr.is-hidden-row {
  opacity: 0.56;
}

.vmp-table tbody tr.is-hidden-row:hover {
  opacity: 0.85;
}

.col-toggle {
  width: 62px;
  text-align: center;
}

.vmp-model-cell {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
}

.vmp-model-name {
  color: var(--primary-text, inherit);
  font-size: var(--font-size-helper);
  font-weight: 600;
  line-height: 1.3;
}

.vmp-code-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 2px 7px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.22));
  border-radius: var(--radius-sm, 6px);
  background: var(--surface-overlay, rgba(148, 163, 184, 0.08));
  color: var(--secondary-text, inherit);
  font: inherit;
  cursor: pointer;
  transition:
    border-color var(--transition-fast, 0.2s ease),
    color var(--transition-fast, 0.2s ease),
    background-color var(--transition-fast, 0.2s ease);
}

.vmp-code-pill code {
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-caption);
  color: inherit;
}

.vmp-code-pill .material-symbols-outlined {
  font-size: var(--font-size-helper);
  opacity: 0.72;
}

.vmp-code-pill:hover {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 45%, transparent);
  background: var(--accent-bg, rgba(56, 189, 248, 0.12));
  color: var(--highlight-text, #38bdf8);
}

.vmp-code-pill.is-copied {
  border-color: var(--success-border, rgba(34, 197, 94, 0.45));
  background: var(--success-bg, rgba(34, 197, 94, 0.14));
  color: var(--success-text, var(--success-color, #22c55e));
}

.vmp-copied-label {
  font-size: var(--font-size-caption);
  font-weight: 700;
}

.vmp-suffix-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  column-gap: 6px;
  row-gap: 2px;
  color: var(--highlight-text, #38bdf8);
  font-size: var(--font-size-caption);
  line-height: 1.5;
}

.vmp-suffix-line code {
  font-family: var(--font-mono, monospace);
  font-size: inherit;
  font-weight: 600;
  color: inherit;
}

.vmp-suffix-label {
  color: var(--secondary-text, inherit);
  font-weight: 600;
}

.vmp-suffix-sep {
  color: var(--secondary-text, inherit);
  opacity: 0.6;
}

.vmp-ctx-cell {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
}

.vmp-ctx-badge {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: var(--radius-full, 9999px);
  background: var(--surface-overlay, rgba(148, 163, 184, 0.1));
  color: var(--primary-text, inherit);
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-caption);
  font-weight: 700;
}

.vmp-ctx-raw {
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
}

.vmp-modality-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.vmp-modality-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.24));
  border-radius: var(--radius-full, 9999px);
  font-size: var(--font-size-caption);
  font-weight: 600;
  white-space: nowrap;
}

.vmp-modality-pill .material-symbols-outlined {
  font-size: var(--font-size-helper);
}

.vmp-modality-pill.is-text {
  background: var(--surface-overlay, rgba(148, 163, 184, 0.1));
  color: var(--primary-text, inherit);
}

.vmp-modality-pill.is-image {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 40%, transparent);
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 14%, transparent);
  color: var(--highlight-text, #38bdf8);
}

.vmp-modality-pill.is-other {
  background: transparent;
  color: var(--secondary-text, inherit);
}

.vmp-defaults {
  display: grid;
  grid-template-columns: auto auto;
  justify-content: start;
  align-items: center;
  column-gap: 12px;
  row-gap: 8px;
}

.vmp-defaults-row {
  display: contents;
}

.vmp-defaults-label {
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
  white-space: nowrap;
}

.vmp-defaults .vmp-switch {
  justify-self: start;
}

.vmp-muted-text {
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-caption);
}

/* 每个模型下方的预设表，和模型行连成一组。 */
.vmp-table tbody tr.vmp-model-row td {
  border-bottom: 0;
}

.vmp-table tbody tr.vmp-model-row:hover,
.vmp-table tbody tr.vmp-preset-row:hover {
  background: transparent;
}

.vmp-table tbody tr.vmp-preset-row > td {
  padding-top: 0;
}

.vmp-presets {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-left: 48px;
  padding: 10px 12px;
  border: 1px solid var(--border-color, rgba(148, 163, 184, 0.18));
  border-radius: var(--radius-md, 10px);
  background: var(--surface-overlay, rgba(148, 163, 184, 0.05));
}

.vmp-presets-head {
  display: flex;
  align-items: center;
  gap: 10px;
}

.vmp-presets-head .vmp-btn {
  margin-left: auto;
}

.vmp-presets-title {
  color: var(--primary-text, inherit);
  font-size: var(--font-size-caption);
  font-weight: 700;
}

.vmp-preset-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--font-size-caption);
}

.vmp-table .vmp-preset-table th,
.vmp-table .vmp-preset-table td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--border-color, rgba(148, 163, 184, 0.14));
}

.vmp-table .vmp-preset-table th {
  height: auto;
  background: transparent;
  font-weight: 600;
  text-transform: none;
  letter-spacing: 0;
}

.vmp-table .vmp-preset-table tbody tr:hover {
  background: transparent;
}

.vmp-table .vmp-preset-table tbody tr:last-child td {
  border-bottom: 0;
}

.vmp-preset-table tr.is-off td:not(.col-toggle) {
  opacity: 0.56;
}

.vmp-preset-table .col-action {
  width: 1%;
  text-align: right;
  white-space: nowrap;
}

.vmp-preset-name {
  width: 160px;
  height: 28px;
  padding: 0 9px;
  border: 1px solid color-mix(in srgb, var(--border-color, rgba(148, 163, 184, 0.28)) 95%, transparent);
  border-radius: var(--radius-sm, 6px);
  background: color-mix(in srgb, var(--primary-bg, transparent) 44%, transparent);
  color: var(--primary-text, inherit);
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-caption);
  outline: none;
}

.vmp-preset-name::placeholder {
  color: var(--secondary-text, inherit);
  font-family: inherit;
  opacity: 0.8;
}

.vmp-preset-name:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--highlight-text) 40%, var(--border-color, transparent));
}

.vmp-preset-name:focus-visible {
  border-color: var(--highlight-text);
  outline: 2px solid var(--focus-ring, rgba(56, 189, 248, 0.28));
  outline-offset: 1px;
}

.vmp-preset-name:disabled {
  opacity: 0.5;
}

.vmp-preset-chat-name {
  color: var(--highlight-text);
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-caption);
  font-weight: 600;
  white-space: nowrap;
}

.vmp-table .vmp-preset-table tr.vmp-preset-error-row td {
  padding-top: 0;
}

.vmp-preset-error {
  color: var(--danger-text, var(--danger-color, #ef4444));
  font-size: var(--font-size-caption);
}

.vmp-no-match {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: var(--space-5, 24px);
  border: 1px dashed var(--border-color, rgba(148, 163, 184, 0.24));
  border-radius: var(--radius-md, 10px);
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-helper);
}

/* ── Controls: Buttons, Selects, Links ── */
.vmp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 13px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: var(--primary-text, inherit);
  font: inherit;
  font-size: var(--font-size-helper);
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    color var(--transition-fast, 0.2s ease),
    background-color var(--transition-fast, 0.2s ease),
    border-color var(--transition-fast, 0.2s ease),
    opacity var(--transition-fast, 0.2s ease),
    transform var(--transition-fast, 0.2s ease);
}

.vmp-btn .material-symbols-outlined {
  font-size: var(--font-size-emphasis);
}

.vmp-btn--sm {
  height: 30px;
  padding: 0 10px;
  font-size: var(--font-size-caption);
}

.vmp-btn--sm .material-symbols-outlined {
  font-size: var(--font-size-body);
}

.vmp-btn--primary {
  border-color: var(--button-bg, #0284c7);
  background: var(--button-bg, #0284c7);
  color: var(--on-accent-text, #fff);
}

.vmp-btn--primary:hover:not(:disabled) {
  border-color: var(--button-hover-bg, #0369a1);
  background: var(--button-hover-bg, #0369a1);
}

.vmp-btn--secondary {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 28%, var(--border-color, transparent));
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 12%, transparent);
  color: var(--primary-text, inherit);
}

.vmp-btn--secondary:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 48%, transparent);
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 20%, transparent);
}

.vmp-btn--outline {
  border-color: var(--border-color, rgba(148, 163, 184, 0.3));
  background: color-mix(in srgb, var(--primary-bg, transparent) 24%, transparent);
  color: var(--primary-text, inherit);
}

.vmp-btn--outline:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 44%, var(--border-color, transparent));
  background: var(--accent-bg, rgba(56, 189, 248, 0.1));
}

.vmp-btn--danger-hover:hover:not(:disabled) {
  border-color: var(--danger-border, rgba(239, 68, 68, 0.45));
  background: var(--danger-bg, rgba(239, 68, 68, 0.14));
  color: var(--danger-text, var(--danger-color, #ef4444));
}

.vmp-btn:active:not(:disabled) {
  transform: translateY(1px);
}

.vmp-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.vmp-btn:focus-visible,
.vmp-link-chip:focus-visible,
.vmp-code-pill:focus-visible,
.vmp-filter-chip:focus-visible {
  outline: 2px solid var(--highlight-text, #38bdf8);
  outline-offset: 2px;
}

.vmp-link-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 34px;
  padding: 0 12px;
  border: 1px solid color-mix(in srgb, var(--highlight-text, #38bdf8) 28%, var(--border-color, transparent));
  border-radius: var(--radius-sm, 6px);
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 8%, transparent);
  color: var(--highlight-text, #38bdf8);
  font-size: var(--font-size-helper);
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
  transition:
    background-color var(--transition-fast, 0.2s ease),
    border-color var(--transition-fast, 0.2s ease);
}

.vmp-link-chip .material-symbols-outlined {
  font-size: var(--font-size-body);
}

.vmp-link-chip:hover {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 52%, transparent);
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 16%, transparent);
}

.vmp-select {
  height: 34px;
  min-width: 160px;
  max-width: 280px;
  padding: 0 30px 0 10px;
  border: 1px solid color-mix(in srgb, var(--border-color, rgba(148, 163, 184, 0.28)) 95%, transparent);
  border-radius: var(--radius-sm, 6px);
  background:
    linear-gradient(45deg, transparent 50%, var(--secondary-text, #94a3b8) 50%) calc(100% - 14px) 50% / 5px 5px no-repeat,
    linear-gradient(135deg, var(--secondary-text, #94a3b8) 50%, transparent 50%) calc(100% - 9px) 50% / 5px 5px no-repeat,
    color-mix(in srgb, var(--primary-bg, transparent) 44%, transparent);
  color: var(--primary-text, inherit);
  font: inherit;
  font-size: var(--font-size-helper);
  appearance: none;
  cursor: pointer;
  outline: none;
  transition:
    border-color var(--transition-fast, 0.2s ease),
    background-color var(--transition-fast, 0.2s ease);
}

.vmp-select--sm {
  height: 28px;
  min-width: 112px;
  max-width: 150px;
  padding: 0 26px 0 9px;
  font-size: var(--font-size-caption);
}

.vmp-select:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--highlight-text, #38bdf8) 40%, var(--border-color, transparent));
}

.vmp-select:focus-visible {
  border-color: var(--highlight-text, #38bdf8);
  outline: 2px solid var(--focus-ring, rgba(56, 189, 248, 0.28));
  outline-offset: 1px;
}

.vmp-select:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.vmp-select option {
  background-color: var(--secondary-bg, Canvas);
  color: var(--primary-text, CanvasText);
}

:global(html[data-theme="dark"]) .vmp-select option {
  background-color: oklch(0.18 0.015 230);
  color: var(--primary-text-dark, #f1f5f9);
}

/* ── Card Footer ── */
.vmp-card-footer {
  display: flex;
  justify-content: flex-end;
  padding-top: var(--space-3, 12px);
  border-top: 1px solid var(--border-color, rgba(148, 163, 184, 0.16));
}

/* ── Welcome Modal ── */
.vmp-welcome {
  width: min(460px, 90vw);
  margin: auto;
  padding: var(--space-5, 24px);
  border: 1px solid color-mix(in srgb, var(--highlight-text, #38bdf8) 28%, var(--border-color, rgba(148, 163, 184, 0.24)));
  border-radius: var(--radius-lg, 14px);
  background:
    linear-gradient(
      145deg,
      color-mix(in srgb, var(--highlight-text, #38bdf8) 9%, transparent),
      transparent 55%
    ),
    var(--secondary-bg, Canvas);
  color: var(--primary-text, CanvasText);
  box-shadow: var(--shadow-xl, 0 24px 60px rgba(0, 0, 0, 0.45));
  backdrop-filter: var(--glass-blur, blur(20px));
  -webkit-backdrop-filter: var(--glass-blur, blur(20px));
}

.vmp-welcome::backdrop {
  background: var(--overlay-backdrop, rgba(9, 21, 34, 0.65));
  backdrop-filter: blur(4px);
}

.vmp-welcome-head {
  display: flex;
  align-items: center;
  gap: var(--space-3, 12px);
}

.vmp-welcome-head h3 {
  margin: 2px 0 0;
  font-size: var(--font-size-title);
  font-weight: 700;
}

.vmp-icon-badge {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  border-radius: var(--radius-md, 10px);
  border: 1px solid color-mix(in srgb, var(--highlight-text, #38bdf8) 32%, transparent);
  background: color-mix(in srgb, var(--highlight-text, #38bdf8) 14%, transparent);
  color: var(--highlight-text, #38bdf8);
}

.vmp-icon-badge .material-symbols-outlined {
  font-size: var(--font-size-display);
}

.vmp-welcome-copy {
  margin: var(--space-4, 16px) 0;
  color: var(--secondary-text, inherit);
  font-size: var(--font-size-body);
  line-height: 1.6;
}

.vmp-welcome-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--space-2, 8px);
  margin-top: var(--space-4, 16px);
}

/* ── Spin & Motion ── */
.is-spinning {
  animation: vmp-spin 0.85s linear infinite;
}

@keyframes vmp-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 720px) {
  .vmp-hero,
  .vmp-card {
    padding: var(--space-4, 16px);
  }

  .vmp-hero-emblem {
    width: 44px;
    height: 44px;
  }

  .vmp-search-box {
    max-width: none;
  }

  .vmp-metrics {
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  }
}

@media (prefers-reduced-motion: reduce) {
  .is-spinning {
    animation: none;
  }

  .vmp-switch-track,
  .vmp-switch-thumb,
  .vmp-btn,
  .vmp-metric-card,
  .vmp-switch-card,
  .vmp-filter-chip,
  .vmp-code-pill,
  .vmp-table tbody tr {
    transition: none;
  }
}
</style>
