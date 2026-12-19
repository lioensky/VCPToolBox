import { computed, reactive, ref } from 'vue'
import { defineStore } from 'pinia'
import { pluginApi } from '@/api'
import { askConfirm, askInput } from '@/platform/feedback/feedbackBus'
import { useAppStore } from '@/stores/app'
import type { PluginInfo, PluginInvocationCommand } from '@/types/api.plugin'
import { 
  parseEnvToList, 
  serializeEnvAssignment, 
  showMessage,
  castEnvValue,
  isSensitiveConfigKey
} from '@/utils'

export type ConfigValue = string | boolean | number | null

export interface ConfigEntry {
  key: string | null
  value: ConfigValue
  isCommentOrEmpty: boolean
  isMultilineQuoted: boolean
  type: 'string' | 'boolean' | 'integer'
  group?: string
}

export type InvocationCommand = PluginInvocationCommand

export const usePluginConfigStore = defineStore('plugin-config', () => {
  const appStore = useAppStore()
  const pluginData = ref<PluginInfo | null>(null)
  const configEntries = ref<ConfigEntry[]>([])
  const statusMessage = ref('')
  const statusType = ref<'info' | 'success' | 'error'>('info')
  const sensitiveFields = reactive<Record<string, boolean>>({})
  const commandDescriptions = reactive<Record<string, string>>({})
  const commandStatuses = reactive<Record<string, { type: 'info' | 'success' | 'error'; message: string }>>({})
  const commandExamples = reactive<Record<string, string>>({})
  const commandExampleStatuses = reactive<Record<string, { type: 'info' | 'success' | 'error'; message: string }>>({})
  const commandExamplePending = reactive<Record<string, boolean>>({})

  const envKeys = computed(() => new Set(
    configEntries.value
      .filter((entry) => !entry.isCommentOrEmpty && !!entry.key)
      .map((entry) => entry.key as string)
  ))

  const hasEnvContent = computed(() => configEntries.value.some((entry) => !entry.isCommentOrEmpty))
  const hasConfigSchema = computed(() => {
    const schema = pluginData.value?.manifest.configSchema
    return !!schema && Object.keys(schema).length > 0
  })

  const schemaEntries = computed(() => {
    const schema = pluginData.value?.manifest.configSchema || {}
    const defaults = pluginData.value?.manifest.defaults || {}

    return Object.keys(schema).map((key) => {
      const existing = configEntries.value.find((entry) => !entry.isCommentOrEmpty && entry.key === key)
      const schemaDef = schema[key] as unknown
      const declaredType = schemaDef && typeof schemaDef === 'object' && typeof (schemaDef as { type?: unknown }).type === 'string'
        ? (schemaDef as { type: string }).type
        : (typeof schemaDef === 'string' ? schemaDef : '')
      const expectedType = normalizeSchemaType(declaredType)
      const group = schemaDef && typeof schemaDef === 'object' && typeof (schemaDef as { group?: unknown }).group === 'string'
        ? (schemaDef as { group: string }).group.trim()
        : ''
      const fallback = defaults[key] ?? ''
      const rawValue = existing ? String(existing.value ?? '') : fallback

      return {
        key,
        value: castEnvValue(rawValue, expectedType),
        isCommentOrEmpty: false,
        isMultilineQuoted: existing?.isMultilineQuoted ?? String(rawValue).includes('\n'),
        type: expectedType,
        group
      } as ConfigEntry
    })
  })

  const DEFAULT_SCHEMA_GROUP = 'Schema 定义的配置'

  const schemaGroups = computed(() => {
    const groups: { name: string; entries: ConfigEntry[] }[] = []
    const index = new Map<string, { name: string; entries: ConfigEntry[] }>()
    for (const entry of schemaEntries.value) {
      const name = entry.group || DEFAULT_SCHEMA_GROUP
      let bucket = index.get(name)
      if (!bucket) {
        bucket = { name, entries: [] }
        index.set(name, bucket)
        groups.push(bucket)
      }
      bucket.entries.push(entry)
    }
    return groups
  })

  const customEntries = computed(() => configEntries.value.filter((entry) => {
    if (entry.isCommentOrEmpty) return true
    if (!entry.key) return false
    return !isKeyInSchema(entry.key)
  }))

  const hasSchemaFields = computed(() => schemaEntries.value.length > 0)
  const hasCommentEntries = computed(() => configEntries.value.some((entry) => entry.isCommentOrEmpty))
  const hasCustomFields = computed(() => configEntries.value.some((entry) => !entry.isCommentOrEmpty && !!entry.key && !isKeyInSchema(entry.key)))
  const invocationCommands = computed(() => pluginData.value?.manifest.capabilities?.invocationCommands || [])

  function clearTransientUiState() {
    Object.keys(sensitiveFields).forEach((key) => {
      delete sensitiveFields[key]
    })
    Object.keys(commandDescriptions).forEach((key) => {
      delete commandDescriptions[key]
    })
    for (const state of [commandExamples, commandExampleStatuses, commandExamplePending]) {
      Object.keys(state).forEach((key) => { delete state[key] })
    }
    Object.keys(commandStatuses).forEach((key) => {
      delete commandStatuses[key]
    })
  }

  function isSensitiveKey(key: string): boolean {
    return isSensitiveConfigKey(key)
  }

  function toggleSensitiveField(key: string) {
    sensitiveFields[key] = !sensitiveFields[key]
  }

  function getCommandIdentifier(cmd: InvocationCommand): string {
    return cmd.commandIdentifier || cmd.command || ''
  }

  function normalizeSchemaType(type: string): ConfigEntry['type'] {
    if (type === 'boolean' || type === 'integer' || type === 'string') {
      return type
    }
    return 'string'
  }

  function inferInputType(key: string | null, value: string): ConfigEntry['type'] {
    // 如果是敏感字段（Token/Key等），强制设为字符串，防止被误判为整数
    if (key && isSensitiveConfigKey(key)) return 'string'

    if (/^(true|false)$/i.test(value)) {
      return 'boolean'
    }
    if (!Number.isNaN(Number.parseFloat(value)) && Number.isFinite(Number.parseFloat(value)) && !value.includes('.')) {
      return 'integer'
    }
    return 'string'
  }

  function serializeConfigEntry(entry: ConfigEntry): string {
    const raw = entry.value
    let value = String(raw ?? '')

    if (entry.type === 'boolean') {
      value = raw ? 'true' : 'false'
    } else if (entry.type === 'integer') {
      const parsed = Number.parseInt(String(raw), 10)
      value = Number.isNaN(parsed) ? '' : String(parsed)
    }

    return serializeEnvAssignment(entry.key!, value)
  }

  function isKeyInSchema(key: string): boolean {
    return !!pluginData.value?.manifest.configSchema?.[key]
  }

  function isKeyInEnv(key: string): boolean {
    return envKeys.value.has(key)
  }

  function hasDefault(key: string): boolean {
    return pluginData.value?.manifest.defaults?.[key] !== undefined
  }

  function getSchemaDescription(key: string): string {
    const explicitDesc = pluginData.value?.manifest.configSchemaDescriptions?.[key]
    if (explicitDesc) {
      return explicitDesc
    }
    const schemaEntry = pluginData.value?.manifest.configSchema?.[key]
    if (schemaEntry && typeof schemaEntry === 'object' && typeof schemaEntry.description === 'string' && schemaEntry.description.trim()) {
      return schemaEntry.description.trim()
    }
    return `Schema 定义: ${key}`
  }

  async function removeCustomField(key: string) {
    if (!(await askConfirm({
      message: `确定要删除自定义配置项 "${key}" 吗？更改将在保存后生效。`,
      danger: true,
      confirmText: '删除'
    }))) {
      return
    }

    configEntries.value = configEntries.value.filter((entry) => entry.isCommentOrEmpty || entry.key !== key)
  }

  async function addCustomField() {
    const key = await askInput({
      title: '添加自定义配置项',
      message: '请输入新自定义配置项的键名（例如 MY_PLUGIN_VAR）',
      placeholder: 'MY_PLUGIN_VAR',
      confirmText: '添加',
      validate: (value) => {
        const normalized = value.trim().replace(/\s+/g, '_')
        if (!normalized) return '键名不能为空'
        const exists = configEntries.value.some(
          (entry) => !entry.isCommentOrEmpty && entry.key === normalized
        )
        if (exists) return `配置项 "${normalized}" 已存在`
        return null
      },
    })
    if (!key || !key.trim()) {
      return
    }

    const normalizedKey = key.trim().replace(/\s+/g, '_')

    configEntries.value.push({
      key: normalizedKey,
      value: '',
      isCommentOrEmpty: false,
      isMultilineQuoted: false,
      type: 'string'
    })

    showMessage(`已添加自定义配置项 "${normalizedKey}"`, 'success')
  }

  async function loadPluginConfig(pluginName: string, options: { forceRefresh?: boolean } = {}) {
    clearTransientUiState()
    pluginData.value = null
    configEntries.value = []

    try {
      const plugins = options.forceRefresh
        ? await appStore.refreshPlugins()
        : await appStore.ensurePluginsLoaded()
      const plugin = plugins.find((item) => item.manifest.name === pluginName || item.name === pluginName)

      if (!plugin) {
        pluginData.value = null
        configEntries.value = []
        return
      }

      pluginData.value = plugin
      const configText = plugin.configEnvContent ?? ''
      const entries = parseEnvToList(configText)

      configEntries.value = entries.map((entry) => {
        const inferredType: ConfigEntry['type'] = entry.isCommentOrEmpty || !entry.key
          ? 'string'
          : inferInputType(entry.key, entry.value)

        return {
          ...entry,
          type: inferredType,
          value: entry.isCommentOrEmpty || !entry.key ? entry.value : castEnvValue(entry.value, inferredType)
        }
      })

      invocationCommands.value.forEach((cmd) => {
        const identifier = getCommandIdentifier(cmd)
        if (!identifier) return
        commandDescriptions[identifier] = cmd.description || ''
        commandExamples[identifier] = typeof cmd.example === 'string' ? cmd.example : ''
      })
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      showMessage(`加载插件配置失败：${errorMessage}`, 'error')
    }
  }

  async function saveInvocationCommandDescription(pluginName: string, cmd: InvocationCommand) {
    const identifier = getCommandIdentifier(cmd)
    if (!identifier) return

    commandStatuses[identifier] = {
      type: 'info',
      message: '正在保存描述...'
    }

    try {
      await pluginApi.saveInvocationCommandDescription(
        pluginName,
        identifier,
        commandDescriptions[identifier] || '',
        {
        loadingKey: 'plugin-config.command-description.save'
        }
      )

      commandStatuses[identifier] = {
        type: 'success',
        message: '描述已保存!'
      }
      showMessage(`指令 "${identifier}" 的描述已成功保存!`, 'success')
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      commandStatuses[identifier] = {
        type: 'error',
        message: `保存失败: ${errorMessage}`
      }
      showMessage(`保存指令描述失败：${errorMessage}`, 'error')
    }
  }

  async function saveInvocationCommandExample(pluginName: string, cmd: InvocationCommand, remove = false) {
    const identifier = getCommandIdentifier(cmd)
    const currentPlugin = pluginData.value
    if (!identifier || !currentPlugin || commandExamplePending[identifier]) return
    if (currentPlugin.isDistributed) {
      showMessage('分布式插件的调用示例需要在所属节点侧编辑。', 'warning')
      return
    }
    const example = remove ? null : (commandExamples[identifier] ?? '')
    if (remove && !(await askConfirm({
      message: `确定移除指令 "${identifier}" 的调用示例吗？此操作立即保存。`,
      danger: true,
      confirmText: '移除'
    }))) return
    if (pluginData.value !== currentPlugin || commandExamplePending[identifier]) return
    commandExamplePending[identifier] = true
    commandExampleStatuses[identifier] = { type: 'info', message: '正在保存示例…' }
    try {
      await pluginApi.saveInvocationCommandExample(pluginName, identifier, example, {
        loadingKey: 'plugin-config.command-example.save'
      })
      if (example === null) delete cmd.example
      else cmd.example = example
      if (pluginData.value !== currentPlugin) return
      if (remove) commandExamples[identifier] = ''
      commandExampleStatuses[identifier] = { type: 'success', message: remove ? '示例已移除' : '示例已保存' }
      showMessage(remove ? '调用示例已移除。' : '调用示例已保存。', 'success')
    } catch (error) {
      if (pluginData.value !== currentPlugin) return
      const message = error instanceof Error ? error.message : String(error)
      commandExampleStatuses[identifier] = { type: 'error', message: `保存失败：${message}` }
      showMessage(`保存调用示例失败：${message}`, 'error')
    } finally {
      if (pluginData.value === currentPlugin) commandExamplePending[identifier] = false
    }
  }

  async function togglePlugin(pluginName: string) {
    if (!pluginData.value) {
      showMessage('插件信息尚未加载完成。', 'warning')
      return
    }

    if (pluginData.value.isDistributed) {
      showMessage('分布式插件的启停状态需要在所属节点侧管理。', 'warning')
      return
    }

    const enable = !pluginData.value.enabled
    const action = enable ? '启用' : '禁用'

    if (!(await askConfirm({
      message: `确定要${action}插件 "${pluginData.value?.manifest.displayName || pluginName}" 吗？`,
      danger: !enable,
      confirmText: action
    }))) {
      return
    }

    try {
      const result = await pluginApi.togglePlugin(pluginName, enable, {
        loadingKey: 'plugin-config.toggle'
      })
      showMessage(result.message || `${action}插件成功`, 'success')
      await loadPluginConfig(pluginName, { forceRefresh: true })
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      showMessage(`${action}插件失败：${errorMessage}`, 'error')
    }
  }

  function shouldPersistUnsetSchemaEntry(entry: ConfigEntry): boolean {
    if (!entry.key) {
      return false
    }
    if (hasDefault(entry.key)) {
      return true
    }
    if (entry.type === 'boolean') {
      // 未在 config.env 定义且无 manifest.defaults 的布尔项默认渲染为 false；
      // 仅用户显式启用（true）时落盘，避免保存其它字段时误写入 DebugMode=false / USE_PUBLIC_URL=false 覆盖全局配置。
      return entry.value === true
    }
    if (entry.type === 'integer') {
      const normalized = String(entry.value ?? '').trim()
      if (!normalized) {
        return false
      }
      const parsed = Number.parseInt(normalized, 10)
      return !Number.isNaN(parsed) && parsed !== 0
    }
    // 未在 config.env 定义且无 manifest.defaults 的可选字符串项留空时不写入 KEY=''，
    // 保持界面提示的「未设置，将继承全局或为空」语义。
    return String(entry.value ?? '').trim() !== ''
  }

  async function savePluginConfig(pluginName: string) {
    const allEntriesMap = new Map<string, ConfigEntry>()

    schemaEntries.value.forEach((entry) => {
      if (entry.key) {
        allEntriesMap.set(entry.key, entry)
      }
    })

    customEntries.value.forEach((entry) => {
      if (!entry.isCommentOrEmpty && entry.key) {
        allEntriesMap.set(entry.key, entry)
      }
    })

    const remainingKeys = new Set(allEntriesMap.keys())
    const finalLines: string[] = []

    configEntries.value.forEach((entry) => {
      if (entry.isCommentOrEmpty || !entry.key) {
        finalLines.push(String(entry.value))
        return
      }

      const currentEntry = allEntriesMap.get(entry.key)
      if (!currentEntry) {
        return
      }

      finalLines.push(serializeConfigEntry(currentEntry))
      remainingKeys.delete(entry.key)
    })

    remainingKeys.forEach((key) => {
      const entry = allEntriesMap.get(key)
      if (!entry || !shouldPersistUnsetSchemaEntry(entry)) {
        return
      }

      finalLines.push(serializeConfigEntry(entry))
    })

    const configString = finalLines.join('\n')

    try {
      await pluginApi.savePluginConfig(pluginName, configString, {
        loadingKey: 'plugin-config.save'
      })
      statusMessage.value = '插件配置已保存！'
      statusType.value = 'success'
      showMessage('插件配置已保存！', 'success')
      await loadPluginConfig(pluginName, { forceRefresh: true })
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      statusMessage.value = `保存失败：${errorMessage}`
      statusType.value = 'error'
      showMessage(`保存失败：${errorMessage}`, 'error')
    }
  }

  return {
    pluginData,
    configEntries,
    statusMessage,
    statusType,
    sensitiveFields,
    commandDescriptions,
    commandStatuses,
    commandExamples,
    commandExampleStatuses,
    commandExamplePending,
    hasEnvContent,
    hasConfigSchema,
    schemaEntries,
    schemaGroups,
    customEntries,
    hasSchemaFields,
    hasCommentEntries,
    hasCustomFields,
    invocationCommands,
    isSensitiveKey,
    toggleSensitiveField,
    getCommandIdentifier,
    isKeyInSchema,
    isKeyInEnv,
    hasDefault,
    getSchemaDescription,
    removeCustomField,
    addCustomField,
    loadPluginConfig,
    saveInvocationCommandDescription,
    saveInvocationCommandExample,
    togglePlugin,
    savePluginConfig
  }
})
