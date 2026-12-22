<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, reactive, ref, watch } from 'vue'

type Action = 'enable' | 'disable' | 'connect' | 'cancelSignIn' |
  'disconnect' | 'refreshModels' | 'resumeAfterUsageReview' | 'acknowledgePlanUse' |
  'toggleModel' | 'setModelReasoning' | 'testInference'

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
}

interface Connection {
  phase: string
  ready: boolean
  signedIn: boolean
  planEnabled: boolean
  accounts: Account[]
  omitSampling: boolean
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
  error: string | null
  operation: Operation | null
  connection: Connection | null
  actions: Action[]
  models: { updatedAt: number | null; items: Model[] } | null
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
const submitting = reactive<Record<string, boolean>>(Object.create(null))
const actionErrors = reactive<Record<string, string>>(Object.create(null))
const compatibility = reactive<Record<string, boolean>>(Object.create(null))
const search = reactive<Record<string, string>>(Object.create(null))
const lifetime = new AbortController()
const welcomeDialog = ref<HTMLDialogElement | null>(null)
const dismissed = new Set<string>()
const dismissalVersion = ref(0)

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

let timer: ReturnType<typeof setTimeout> | undefined
let revision = 0
let disposed = false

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
  PLAN_DISCONNECT_BEFORE_SWITCH: '请先断开当前账号，再选择其他账号。',
  PLAN_USAGE_LIMIT: '已达到套餐或应用用量限制，请查看官方用量设置。',
  PLAN_USAGE_UNAVAILABLE: '暂时无法确认用量，请稍后重试。',
  PLAN_REAUTH_REQUIRED: '授权已失效，请重新登录。',
  PROVIDER_QUOTA_EXCEEDED: '已达到套餐或应用用量限制。',
  PROVIDER_RATE_LIMITED: '请求频率或用量受到限制。',
  PROVIDER_NOT_READY: '供应商尚未就绪。',
  PROVIDER_ACCESS_DENIED: '当前请求未获供应商许可。',
  VMP_PROVIDER_CONFLICT: '存在重复供应商标识，请检查插件安装情况。',
  VMP_PROVIDER_BUSY: '供应商正在执行其他操作。',
  VMP_OPERATION_FAILED: '操作未完成，请检查供应商状态。'
}

function describeError(code?: string | null) {
  if (!code) return ''
  return Object.prototype.hasOwnProperty.call(messages, code) ? messages[code] : `操作未完成（${code}）`
}

function phaseOf(row: Provider) {
  const phase = row.connection?.phase ?? row.phase
  return Object.prototype.hasOwnProperty.call(phases, phase) ? phases[phase] : '状态未知'
}

function busy(row: Provider) {
  return Boolean(submitting[row.providerId] || row.operation?.pending)
}

function available(row: Provider, action: Action) {
  return row.actions.includes(action)
}

function accountLabel(account: Account) {
  return account.email ? `${account.label} · ${account.email}` : account.label
}

function filteredModels(row: Provider) {
  const query = (search[row.providerId] || '').trim().toLowerCase()
  return (row.models?.items ?? []).filter(model =>
    !query || model.id.toLowerCase().includes(query) ||
      model.displayName.toLowerCase().includes(query))
}

function displayList(items: string[] | null) {
  if (items === null) return '未知'
  return items.length ? items.join(' / ') : '无'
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
      if (active) selections[row.providerId] = active.id
      else if (selections[row.providerId] === undefined ||
        (selections[row.providerId] !== '' && !accounts.some(item => item.id === selections[row.providerId]))) {
        selections[row.providerId] = accounts[0]?.id || ''
      }
      if (row.connection) compatibility[row.providerId] = row.connection.omitSampling
      else if (compatibility[row.providerId] === undefined) compatibility[row.providerId] = true
    }
    schedule(data.providers.some(row => row.operation?.pending) ? 1200 : 30000)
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
    body.profileId = selections[id] || null
    body.requestConsent = extra === true
  }
  if (action === 'acknowledgePlanUse') {
    const active = row.connection?.accounts.find(item => item.active)
    if (!active || !row.connection?.welcomePending) return
    body.profileId = active.id
  }
  if (action === 'enable') body.omitSampling = compatibility[id] !== false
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
  timer = undefined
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
        <h3 id="vmp-welcome-title">{{ welcome.connection?.welcomeTitle || '正在使用你的套餐' }}</h3>
        <p>{{ welcome.connection?.welcomeMessage || '符合条件的请求将使用当前账号的套餐额度。' }}</p>
        <p v-if="welcome.operation?.ok === false" class="vmp-error" role="alert">
          {{ describeError(welcome.operation.error) }}
        </p>
        <p v-if="actionErrors[welcome.providerId]" class="vmp-warning">
          {{ actionErrors[welcome.providerId] }}
        </p>
        <div class="vmp-row">
          <a v-if="usageUrl(welcome.connection?.usageUrl)"
             :href="usageUrl(welcome.connection?.usageUrl) || undefined"
             target="_blank" rel="noopener noreferrer">Manage usage ↗</a>
          <button class="primary" :disabled="busy(welcome)" @click="acknowledgeWelcome">
            {{ busy(welcome) ? '正在保存…' : '知道了 · Got it' }}
          </button>
        </div>
      </template>
    </dialog>
    <header class="vmp-header">
      <div>
        <div class="vmp-eyebrow">VCP MODEL PROVIDERS · 第三方插件</div>
        <h2>VMP 模型供应商管理</h2>
        <p>管理扩展模型来源。原生 New API 渠道保持独立。</p>
      </div>
      <button :disabled="loading" @click="refresh">刷新状态</button>
    </header>

    <p v-if="offline" class="vmp-warning" role="alert">
      暂时无法读取管理服务。以下可能是旧状态，操作已暂停。
    </p>
    <p v-else-if="!snapshot" role="status">正在读取供应商状态…</p>

    <template v-if="snapshot">
      <p v-if="!snapshot.applicationConfigured" class="vmp-warning">
        应用模型扩展尚未接通，当前仅可管理供应商连接，不能通过聊天调用扩展模型。
      </p>
      <div v-if="!snapshot.providers.length" class="vmp-empty">
        <strong>尚未发现扩展供应商</strong>
        <p>请通过原有插件管理功能安装并启用兼容的 VMP 供应商插件。</p>
      </div>

      <article v-for="row in snapshot.providers" :key="row.providerId" class="vmp-card">
        <div class="vmp-row">
          <div>
            <h3>{{ row.displayName }}</h3>
            <small>{{ row.providerId }} · {{ row.version || '版本未知' }}</small>
          </div>
          <span class="vmp-status" :class="{ ready: row.connection?.ready }">
            {{ phaseOf(row) }}
          </span>
        </div>

        <p v-if="row.error" class="vmp-error">{{ describeError(row.error) }}</p>
        <p v-if="row.connection?.lastError" class="vmp-error">
          {{ describeError(row.connection.lastError) }}
        </p>
        <p v-if="actionErrors[row.providerId]" class="vmp-warning">
          {{ actionErrors[row.providerId] }}
        </p>
        <p v-if="row.operation?.pending" role="status">
          {{ row.operation.action === 'connect' ? '请在系统浏览器中完成授权。' : '管理操作进行中…' }}
        </p>
        <p v-else-if="row.operation?.ok === false" class="vmp-error">
          {{ describeError(row.operation.error) }}
        </p>
        <p v-else-if="row.operation?.remoteRevocationConfirmed === false" class="vmp-warning">
          已退出本地账号，但远端撤销尚未确认。请在供应商官方设置中检查连接。
        </p>
        <p v-else-if="row.operation?.ok === true && row.operation.testResult" class="vmp-status ready">
          测试推理通过 · {{ row.operation.testResult.model }}<template v-if="row.operation.testResult.reasoningEffort"> · 档位：{{ row.operation.testResult.reasoningEffort }}</template> · {{ row.operation.testResult.latencyMs }}ms · 回复：{{ row.operation.testResult.preview }}
        </p>

        <fieldset :disabled="offline">
          <div v-if="!row.enabled && available(row, 'enable')" class="vmp-controls">
            <label>
              <input v-model="compatibility[row.providerId]" type="checkbox" />
              允许省略供应商不支持的采样与输出上限参数
            </label>
            <button class="primary" :disabled="busy(row)" @click="perform(row, 'enable')">
              启用供应商
            </button>
          </div>

          <template v-if="row.connection">
            <div class="vmp-controls">
              <label v-if="row.connection.accounts.length">
                账号
                <select v-model="selections[row.providerId]"
                        :disabled="busy(row) || row.connection.signedIn">
                  <option v-for="account in row.connection.accounts"
                          :key="account.id" :value="account.id">
                    {{ accountLabel(account) }}
                  </option>
                  <option value="">添加其他账号</option>
                </select>
              </label>
              <button v-if="available(row, 'connect') && !row.connection.signedIn"
                      class="primary" :disabled="busy(row)" @click="perform(row, 'connect')">
                {{ row.connection.signInLabel || '连接账号' }}
              </button>
              <button v-if="available(row, 'connect') && row.connection.signedIn && !row.connection.planEnabled"
                      :disabled="busy(row)" @click="perform(row, 'connect', true)">
                重新授权套餐使用
              </button>
              <button v-if="row.operation?.pending && row.operation.action === 'connect'"
                      @click="perform(row, 'cancelSignIn')">
                取消登录
              </button>
              <button v-if="row.connection.signedIn && available(row, 'disconnect')"
                      :disabled="busy(row)" @click="perform(row, 'disconnect')">
                退出登录
              </button>
              <a v-if="usageUrl(row.connection.usageUrl)"
                 :href="usageUrl(row.connection.usageUrl) || undefined"
                 target="_blank" rel="noopener noreferrer">Manage usage ↗</a>
              <button v-if="available(row, 'resumeAfterUsageReview') && row.connection.phase === 'usage-paused'"
                      :disabled="busy(row)" @click="perform(row, 'resumeAfterUsageReview')">
                已查看用量，恢复使用
              </button>
            </div>

            <p v-if="row.connection.phase === 'usage-paused'" class="vmp-warning">
              套餐或当前应用的用量可能已达到限制。请先查看官方用量设置，确认可用后再恢复。
            </p>
            <p v-if="row.connection.omitSampling" class="vmp-warning">
              采样兼容模式已开启。供应商不支持的采样参数与输出长度上限不会发送，生成行为可能与原设置不同。
            </p>
            <div class="vmp-grid">
              <div>授权状态<strong>{{ row.connection.planEnabled ? '已授权' : '未授权' }}</strong></div>
              <div>可用模型<strong>{{ row.models?.items.length ?? '—' }}</strong></div>
              <div>采样兼容<strong>{{ row.connection.omitSampling ? '允许省略' : '严格' }}</strong></div>
              <div v-if="row.stats">
                本轮统计
                <strong>{{ row.stats.succeeded }}/{{ row.stats.requests }}</strong>
                <small v-if="row.stats.totalTokens">Tokens: {{ row.stats.totalTokens.toLocaleString() }}</small>
              </div>
            </div>
            <p v-if="row.connection.omittedParameters?.length" class="vmp-warning">
              最近一次适配省略了：{{ row.connection.omittedParameters.join('、') }}
            </p>

            <div class="vmp-row">
              <h4>模型目录</h4>
              <div class="vmp-controls">
                <button v-if="available(row, 'testInference') && row.models?.items.length"
                        :disabled="busy(row) || !row.connection.ready"
                        @click="perform(row, 'testInference', { model: row.models.items[0]?.id })">
                  测试推理
                </button>
                <button v-if="available(row, 'refreshModels')"
                        :disabled="busy(row) || !row.connection.ready"
                        @click="perform(row, 'refreshModels')">刷新模型</button>
              </div>
            </div>
            <p v-if="!row.models">尚未取得有效目录。刷新模型不会发起推理。</p>
            <template v-else>
              <div class="vmp-row">
                <input v-model="search[row.providerId]" type="search"
                       placeholder="搜索模型名称或 ID" aria-label="搜索模型" />
                <small v-if="row.models.updatedAt">
                  更新于 {{ new Date(row.models.updatedAt).toLocaleString() }}
                </small>
              </div>
              <div class="vmp-table">
                <table>
                  <thead>
                    <tr><th>显示</th><th>模型</th><th>上下文窗口</th><th>官方输入能力</th><th>当前支持</th><th>推理档位</th></tr>
                  </thead>
                  <tbody>
                    <tr v-for="item in filteredModels(row)" :key="item.id">
                      <td>
                        <input type="checkbox"
                               :checked="item.visible !== false"
                               :disabled="busy(row) || !available(row, 'toggleModel')"
                               @change="perform(row, 'toggleModel', { modelId: item.id, visible: ($event.target as HTMLInputElement).checked })" />
                      </td>
                      <td>
                        <strong>{{ item.displayName }}</strong>
                        <code>vmp/{{ row.providerId }}/{{ item.id }}</code>
                        <small v-if="item.expandReasoningVariants && item.reasoningLevels?.length" class="vmp-variant-hint">
                          已展开：{{ item.reasoningLevels.map(l => '-' + l).join(' / ') }}
                        </small>
                      </td>
                      <td>{{ item.contextWindow?.toLocaleString() ?? '未知' }}</td>
                      <td>{{ displayList(item.inputModalities) }}</td>
                      <td>{{ displayList(item.supportedInput) }}</td>
                      <td>
                        <div v-if="item.reasoningLevels?.length" class="vmp-reasoning-cell">
                          <select :value="item.reasoningEffort || ''"
                                  :disabled="busy(row) || !available(row, 'setModelReasoning')"
                                  aria-label="默认推理档位"
                                  @change="perform(row, 'setModelReasoning', { modelId: item.id, reasoningEffort: ($event.target as HTMLSelectElement).value || null })">
                            <option value="">默认（不传）</option>
                            <option v-for="level in item.reasoningLevels" :key="level" :value="level">
                              {{ level }}
                            </option>
                          </select>
                          <label class="vmp-expand-toggle"
                                 title="勾上后在 VCPChat 模型列表中额外展开 -low / -medium / -high / -xhigh 等变体，便于不同 Agent 各自选档">
                            <input type="checkbox"
                                   :checked="item.expandReasoningVariants === true"
                                   :disabled="busy(row) || !available(row, 'setModelReasoning')"
                                   @change="perform(row, 'setModelReasoning', { modelId: item.id, expandVariants: ($event.target as HTMLInputElement).checked })" />
                            展开后缀
                          </label>
                        </div>
                        <span v-else>{{ displayList(item.reasoningLevels) }}</span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p v-if="!filteredModels(row).length">没有匹配的模型。</p>
            </template>
          </template>
          <footer v-if="available(row, 'disable')">
            <button :disabled="busy(row)" @click="perform(row, 'disable')">停用供应商</button>
          </footer>
        </fieldset>
      </article>
    </template>
  </section>
</template>

<style scoped>
.vmp-page{max-width:1200px;margin:0 auto;padding:clamp(12px,3vw,32px);color:inherit}
.vmp-header,.vmp-row,.vmp-controls{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.vmp-header{margin-bottom:24px}
.vmp-eyebrow{font-size:11px;letter-spacing:1.5px;opacity:.7}
.vmp-page h2,.vmp-page h3,.vmp-page h4{margin:6px 0;font-weight:600}
.vmp-page h2{font-size:24px}
.vmp-page h3{font-size:19px}
.vmp-page h4{font-size:16px}
.vmp-page p{line-height:1.65;font-size:14px;margin:9px 0}
.vmp-page small,.vmp-page code{opacity:.72;font-size:12px}
.vmp-card,.vmp-empty{border:1px solid var(--border-color,#8796ae50);border-radius:14px;padding:20px;margin:16px 0;background:var(--panel-bg,transparent)}
.vmp-empty{text-align:center;padding:50px 20px}
.vmp-status{border-radius:20px;padding:5px 12px;background:#8894a025;font-size:13px}
.vmp-status.ready{background:#31ad7c24;color:var(--success-color,#248963)}
.vmp-controls{justify-content:flex-start;margin:18px 0}
.vmp-controls label{display:flex;align-items:center;gap:8px;font-size:14px}
.vmp-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:12px;margin:18px 0}
.vmp-grid>div{padding:13px;border-radius:9px;background:#829bb014;font-size:13px}
.vmp-grid strong{display:block;font-size:17px;margin-top:7px}
.vmp-table{overflow:auto}
.vmp-page table{width:100%;border-collapse:collapse;margin-top:12px;font-size:13px}
.vmp-page th,.vmp-page td{padding:12px 10px;border-bottom:1px solid var(--border-color,#8796ae40);text-align:left;white-space:nowrap}
.vmp-page td code{display:block;margin-top:5px}
.vmp-page button,.vmp-page select,.vmp-page input[type=search]{font:inherit;font-size:13px;border:1px solid var(--border-color,#8796ae70);border-radius:8px;padding:8px 13px;background:transparent;color:inherit}
.vmp-page button{cursor:pointer}
.vmp-page button:disabled{opacity:.45;cursor:not-allowed}
.vmp-page button.primary{background:#186b63;color:#fff;border-color:#186b63}
.vmp-page button:not(:disabled):hover{filter:brightness(1.12);box-shadow:0 2px 8px #0001}
.vmp-page a{color:var(--highlight-text,#368fc4);font-size:14px}
.vmp-page fieldset{border:0;min-width:0;padding:0;margin:0}
.vmp-page footer{display:flex;justify-content:flex-end;margin-top:16px}
.vmp-warning,.vmp-error{padding:10px 13px;border-radius:8px;font-size:13px}
.vmp-warning{background:#ce98271c;border:1px solid #ce982747}
.vmp-error{background:#d4525220;border:1px solid #d4525245}
.vmp-welcome{width:min(430px,85vw);box-sizing:border-box;padding:26px;border:1px solid var(--border-color,#829bb050);border-radius:16px;color:var(--primary-text,CanvasText);background:var(--panel-bg,Canvas);box-shadow:0 16px 60px #0003}
.vmp-welcome::backdrop{background:#09152280;backdrop-filter:blur(3px)}
.vmp-welcome .vmp-row{margin-top:22px}
.vmp-welcome h3{font-size:20px}
.vmp-welcome p{margin:14px 0}
.vmp-page button:focus-visible,.vmp-page a:focus-visible{outline:2px solid #37af9e;outline-offset:3px}
.vmp-reasoning-cell{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
.vmp-reasoning-cell select{font-size:12px;padding:4px 8px;border-radius:6px}
.vmp-expand-toggle{display:inline-flex;align-items:center;gap:4px;font-size:12px;white-space:nowrap;cursor:pointer;opacity:.9}
.vmp-variant-hint{display:block;opacity:.72;margin-top:2px}
</style>