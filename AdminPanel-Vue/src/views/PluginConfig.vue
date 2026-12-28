<template>
  <section class="config-section active-section">
    <Teleport to="#page-header-actions">
      <UiPageActions>
        <UiBadge v-if="statusMessage" :variant="getStatusVariant(statusType)">
          {{ statusMessage }}
        </UiBadge>
        <UiButton
          v-if="pluginData"
          type="button"
          @click="togglePlugin"
          :variant="pluginData.enabled ? 'danger' : 'secondary'"
          :disabled="isDistributedPlugin"
          :title="isDistributedPlugin ? '分布式插件状态由所属节点管理' : undefined"
        >
          {{ pluginData.enabled ? '禁用插件' : '启用插件' }}
        </UiButton>
        <UiButton
          v-if="canSwitchToConfig"
          type="button"
          variant="outline"
          @click="customViewMode = showCustomPanel ? 'config' : 'panel'"
        >
          <template #leading>
            <span class="material-symbols-outlined">{{ showCustomPanel ? 'tune' : 'dashboard' }}</span>
          </template>
          {{ showCustomPanel ? '插件配置' : '返回插件面板' }}
        </UiButton>
        <UiButton
          v-if="pluginData && !showCustomPanel && !inlineConfig"
          type="button"
          variant="secondary"
          @click="savePluginConfig"
        >
          <template #leading>
            <span class="material-symbols-outlined">save</span>
          </template>
          保存 {{ pluginName }} 配置
        </UiButton>
      </UiPageActions>
    </Teleport>

    <p v-if="pluginName && !showCustomPanel" class="description">配置插件：{{ pluginName }}</p>

    <component v-if="showCustomPanel" :is="customPanel" :key="pluginName" />
    <div v-else-if="pluginData" class="plugin-config-container">
      <form @submit.prevent="!inlineConfig && savePluginConfig()">
        <div class="plugin-metadata-section">
          <div class="plugin-metadata-heading">
            <h3>插件描述</h3>
            <UiButton
              v-if="pluginData.hasReadme"
              type="button"
              variant="outline"
              size="sm"
              :disabled="isReadmeLoading"
              @click="openReadme"
            >
              <template #leading>
                <span class="material-symbols-outlined">menu_book</span>
              </template>
              {{ isReadmeLoading ? '读取中…' : '阅读 README' }}
            </UiButton>
          </div>
          <p class="plugin-manifest-description">
            {{ pluginData.manifest.description?.trim() || '该插件暂未提供描述信息。' }}
          </p>
        </div>

        <PluginJevDeclaration :declaration="pluginData.manifest.jev" />

        <template v-if="inlineConfig">
          <component v-if="pluginData.enabled" :is="inlineConfig" :key="pluginName" />
          <p v-else class="description">启用插件后可查看和修改设置。</p>
        </template>
        <template v-else>
        <div v-if="!hasEnvContent && !hasConfigSchema" class="config-warning">
          <div class="warning-content">
            <p class="warning-title">该插件暂无配置文件</p>
            <p class="warning-text">
              插件 <code>{{ pluginName }}</code> 目录下不存在 <code>config.env</code> 文件。
            </p>
            <p class="warning-text">
              您可以在下方添加配置项，点击保存后将自动创建 <code>config.env</code> 文件。
            </p>
          </div>
        </div>

        <template v-if="hasSchemaFields">
        <div
          v-for="group in schemaGroups"
          :key="group.name"
          class="schema-fields-section"
        >
          <h3>{{ group.name }}</h3>
          <UiField
            v-for="(entry, index) in group.entries"
            :key="entry.key || `schema-${index}`"
            :label="entry.key || ''"
            :for-id="`plugin-${entry.key}`"
            class="config-field"
          >

            <template v-if="entry.type === 'boolean'" #action>
              <AppSwitch
                :input-id="`plugin-${entry.key}`"
                :model-value="Boolean(entry.value)"
                :label="entry.value ? '启用' : '禁用'"
                @update:model-value="entry.value = $event"
              />
            </template>

            <UiInput
              v-if="entry.type === 'integer'"
              type="number"
              :id="`plugin-${entry.key}`"
              :model-value="toNumberInputValue(entry.value)"
              @update:model-value="entry.value = $event"
            />

            <div v-if="entry.type !== 'boolean' && (entry.isMultilineQuoted || String(entry.value || '').length > 60)" class="textarea-wrapper">
              <div v-if="entry.key && isSensitiveKey(entry.key)" class="input-with-toggle">
                <UiTextarea
                  :id="`plugin-${entry.key}`"
                  :value="entry.value as unknown as TextareaValue"
                  @update:model-value="entry.value = $event"
                  rows="4"
                  :class="{ 'password-masked': !sensitiveFields[entry.key] }"
                />
                <UiIconButton
                  class="toggle-visibility-btn"
                  :label="sensitiveFields[entry.key] ? '隐藏值' : '显示值'"
                  :title="sensitiveFields[entry.key] ? '隐藏值' : '显示值'"
                  @click="toggleSensitiveField(entry.key)"
                  :aria-pressed="sensitiveFields[entry.key]"
                >
                  <span class="material-symbols-outlined">
                    {{ sensitiveFields[entry.key] ? 'visibility_off' : 'visibility' }}
                  </span>
                </UiIconButton>
              </div>
              <UiTextarea
                v-else
                :id="`plugin-${entry.key}`"
                :value="entry.value as unknown as TextareaValue"
                @update:model-value="entry.value = $event"
                rows="4"
              />
            </div>

            <div v-else-if="entry.type !== 'boolean' && entry.key && isSensitiveKey(entry.key)" class="input-with-toggle">
              <UiInput
                :type="sensitiveFields[entry.key] ? 'text' : 'password'"
                :id="`plugin-${entry.key}`"
                :model-value="toTextInputValue(entry.value)"
                @update:model-value="entry.value = $event"
              />
              <UiIconButton
                class="toggle-visibility-btn"
                :label="sensitiveFields[entry.key] ? '隐藏值' : '显示值'"
                :title="sensitiveFields[entry.key] ? '隐藏值' : '显示值'"
                @click="toggleSensitiveField(entry.key)"
                :aria-pressed="sensitiveFields[entry.key]"
              >
                <span class="material-symbols-outlined">
                  {{ sensitiveFields[entry.key] ? 'visibility_off' : 'visibility' }}
                </span>
              </UiIconButton>
            </div>

            <UiInput
              v-else-if="entry.type !== 'boolean'"
              type="text"
              :id="`plugin-${entry.key}`"
              :model-value="toTextInputValue(entry.value)"
              @update:model-value="entry.value = $event"
            />

            <span v-if="entry.key" class="description">
              {{ getSchemaDescription(entry.key) }}
              <span class="defined-in" v-if="isKeyInEnv(entry.key)">(当前在插件 .env 中定义)</span>
              <span class="defined-in" v-else-if="hasDefault(entry.key)">(使用插件清单默认值)</span>
              <span class="defined-in" v-else>(未设置，将继承全局或为空)</span>
            </span>
          </UiField>
        </div>
        </template>

        <div v-if="hasCustomFields || hasCommentEntries" class="custom-fields-section">
          <h3>自定义 .env 配置项 (及注释/空行)</h3>
          <div v-for="(entry, index) in customEntries" :key="entry.key || `custom-${index}`" class="custom-entry-row">
            <div v-if="entry.isCommentOrEmpty" class="custom-entry-comment">
              <pre>{{ entry.value }}</pre>
            </div>

            <div v-else>
              <UiField
                :label="entry.key || ''"
                :for-id="`plugin-${entry.key}`"
                class="config-field"
              >
                <template v-if="entry.key && !isKeyInSchema(entry.key)" #action>
                  <UiButton
                    variant="danger"
                    size="xs"
                    @click="removeCustomField(entry.key)"
                    :title="`删除自定义项 ${entry.key}`"
                  >
                    删除
                  </UiButton>
                </template>

              <div v-if="entry.type === 'boolean'" class="switch-container">
                <AppSwitch
                  :input-id="`plugin-${entry.key}`"
                  :model-value="Boolean(entry.value)"
                  :label="entry.value ? '启用' : '禁用'"
                  @update:model-value="entry.value = $event"
                />
              </div>

              <UiInput
                v-else-if="entry.type === 'integer'"
                type="number"
                :id="`plugin-${entry.key}`"
                :model-value="toNumberInputValue(entry.value)"
                @update:model-value="entry.value = $event"
              />

              <div v-if="entry.isMultilineQuoted || String(entry.value || '').length > 60" class="textarea-wrapper">
                <div v-if="entry.key && isSensitiveKey(entry.key)" class="input-with-toggle">
                  <UiTextarea
                    :id="`plugin-${entry.key}`"
                    :value="entry.value as unknown as TextareaValue"
                    @update:model-value="entry.value = $event"
                    rows="4"
                    :class="{ 'password-masked': !sensitiveFields[entry.key] }"
                  />
                  <UiIconButton
                    class="toggle-visibility-btn"
                    :label="sensitiveFields[entry.key] ? '隐藏值' : '显示值'"
                    :title="sensitiveFields[entry.key] ? '隐藏值' : '显示值'"
                    @click="toggleSensitiveField(entry.key)"
                    :aria-pressed="sensitiveFields[entry.key]"
                  >
                    <span class="material-symbols-outlined">
                      {{ sensitiveFields[entry.key] ? 'visibility_off' : 'visibility' }}
                    </span>
                  </UiIconButton>
                </div>
                <UiTextarea
                  v-else
                  :id="`plugin-${entry.key}`"
                  :value="entry.value as unknown as TextareaValue"
                  @update:model-value="entry.value = $event"
                  rows="4"
                />
              </div>

              <div v-else-if="entry.key && isSensitiveKey(entry.key)" class="input-with-toggle">
                <UiInput
                  :type="sensitiveFields[entry.key] ? 'text' : 'password'"
                  :id="`plugin-${entry.key}`"
                  :model-value="toTextInputValue(entry.value)"
                  @update:model-value="entry.value = $event"
                />
                <UiIconButton
                  class="toggle-visibility-btn"
                  :label="sensitiveFields[entry.key] ? '隐藏值' : '显示值'"
                  :title="sensitiveFields[entry.key] ? '隐藏值' : '显示值'"
                  @click="toggleSensitiveField(entry.key)"
                  :aria-pressed="sensitiveFields[entry.key]"
                >
                  <span class="material-symbols-outlined">
                    {{ sensitiveFields[entry.key] ? 'visibility_off' : 'visibility' }}
                  </span>
                </UiIconButton>
              </div>

              <UiInput
                v-else
                type="text"
                :id="`plugin-${entry.key}`"
                :model-value="toTextInputValue(entry.value)"
                @update:model-value="entry.value = $event"
              />

              <span v-if="entry.key" class="description">自定义配置项：{{ entry.key }} <span class="defined-in">(当前在插件 .env 中定义)</span></span>
              </UiField>
            </div>
          </div>
        </div>

        </template>
        <div v-if="invocationCommands.length > 0" class="invocation-commands-section">
          <h3>调用命令 AI 指令编辑</h3>
          <div
            v-for="(cmd, index) in invocationCommands"
            :key="`cmd-${getCommandIdentifier(cmd) || index}`"
            class="command-item"
          >
            <h4>命令: {{ getCommandIdentifier(cmd) }}</h4>
            <UiField label="指令描述 (AI Instructions)" :for-id="`cmd-desc-${getCommandIdentifier(cmd)}`">
              <UiTextarea
                :id="`cmd-desc-${getCommandIdentifier(cmd)}`"
                class="command-description-edit"
                rows="5"
                v-model="commandDescriptions[getCommandIdentifier(cmd)]"
              />
              <UiButton
                type="button"
                @click="saveInvocationCommandDescription(cmd)"
                variant="outline"
                size="sm"
                class="command-save-btn"
              >保存此指令描述</UiButton>
              <UiBadge
                v-if="commandStatuses[getCommandIdentifier(cmd)]?.message"
                class="command-status"
                :variant="getStatusVariant(commandStatuses[getCommandIdentifier(cmd)]?.type)"
              >
                {{ commandStatuses[getCommandIdentifier(cmd)]?.message }}
              </UiBadge>
            </UiField>
            <UiField label="调用示例（可选）" :for-id="`cmd-example-${index}`">
              <p class="description">
                {{ typeof cmd.example === 'string' ? '已设置调用示例。' : '未设置调用示例，可在下方添加。' }}
                描述与示例分别保存；清空后保存会保留空字符串，“移除示例”才会删除字段。
              </p>
              <p v-if="isDistributedPlugin" class="description">分布式插件的调用示例需在所属节点侧编辑。</p>
              <UiTextarea
                :id="`cmd-example-${index}`"
                v-model="commandExamples[getCommandIdentifier(cmd)]"
                class="command-example-edit"
                rows="7"
                spellcheck="false"
                placeholder="可粘贴完整工具调用示例，保留原始格式及换行。"
                :disabled="isDistributedPlugin || !getCommandIdentifier(cmd) || commandExamplePending[getCommandIdentifier(cmd)]"
              />
              <div class="command-example-actions">
                <UiButton
                  type="button"
                  variant="outline"
                  size="sm"
                  :disabled="isDistributedPlugin || !getCommandIdentifier(cmd) || commandExamplePending[getCommandIdentifier(cmd)]"
                  @click="saveInvocationCommandExample(cmd)"
                >{{ commandExamplePending[getCommandIdentifier(cmd)] ? '保存中…' : '保存此调用示例' }}</UiButton>
                <UiButton
                  v-if="typeof cmd.example === 'string'"
                  type="button"
                  variant="danger"
                  size="sm"
                  :disabled="isDistributedPlugin || !getCommandIdentifier(cmd) || commandExamplePending[getCommandIdentifier(cmd)]"
                  @click="saveInvocationCommandExample(cmd, true)"
                >移除示例</UiButton>
              </div>
              <UiBadge
                v-if="commandExampleStatuses[getCommandIdentifier(cmd)]?.message"
                class="command-status"
                role="status"
                :variant="getStatusVariant(commandExampleStatuses[getCommandIdentifier(cmd)]?.type)"
              >{{ commandExampleStatuses[getCommandIdentifier(cmd)]?.message }}</UiBadge>
            </UiField>
          </div>
        </div>

        <div v-if="manifestJev" class="jev-declaration-section" aria-labelledby="jev-declaration-title">
          <div class="plugin-metadata-heading">
            <h3 id="jev-declaration-title">JEV 声明（实验，只读）</h3>
            <UiBadge v-if="jevEntry" :variant="jevEntry.validation.status === 'valid' ? 'success' : 'danger'">
              {{ jevEntry.validation.status === 'valid' ? '校验通过' : '校验未通过' }}
            </UiBadge>
            <UiBadge v-else-if="jevEntryError" variant="warning">{{ jevEntryError }}</UiBadge>
          </div>

          <dl class="jev-meta">
            <div>
              <dt>能力目录</dt>
              <dd>{{ jevEntry?.categoryLabel || manifestJev.category || '未填写' }}</dd>
            </div>
            <div>
              <dt>精确工具名</dt>
              <dd><code>{{ jevEntry?.toolName || pluginName }}</code></dd>
            </div>
            <div v-if="jevEntry?.callTemplate">
              <dt>调用模板</dt>
              <dd><code>{{ jevEntry.callTemplate }}</code></dd>
            </div>
            <div v-if="jevEntry && !jevEntry.pluginEnabled">
              <dt>状态</dt>
              <dd>插件已禁用，不可通过 JEV 调用</dd>
            </div>
          </dl>

          <div class="jev-prompt-block">
            <h4>jevDescPrompt（发给 JEV：插件职责简介）</h4>
            <pre>{{ displayPrompt(manifestJev.jevDescPrompt) }}</pre>
          </div>
          <div class="jev-prompt-block">
            <h4>jevPrompt（发给 JEV：插件内部裁决规则）</h4>
            <pre>{{ displayPrompt(manifestJev.jevPrompt) }}</pre>
          </div>
          <div v-if="manifestJev.agentPrompt" class="jev-prompt-block">
            <h4>agentPrompt（给 Agent 的使用说明素材，不自动注入）</h4>
            <pre>{{ displayPrompt(manifestJev.agentPrompt) }}</pre>
          </div>

          <div v-if="jevEntry && jevEntry.validation.errors.length > 0" class="jev-diagnostics" role="alert">
            <h4>校验错误</h4>
            <ul>
              <li v-for="(error, index) in jevEntry.validation.errors" :key="`jev-err-${index}`">{{ error }}</li>
            </ul>
          </div>
          <div v-if="jevEntry && jevEntry.validation.warnings.length > 0" class="jev-diagnostics jev-warnings">
            <h4>提示</h4>
            <ul>
              <li v-for="(warning, index) in jevEntry.validation.warnings" :key="`jev-warn-${index}`">{{ warning }}</li>
            </ul>
          </div>
        </div>

        <div v-if="!inlineConfig" class="form-actions">
          <UiButton variant="outline" @click="addCustomField">添加自定义配置项</UiButton>
        </div>
      </form>
    </div>

    <UiEmptyState v-else title="加载插件配置中…" />

    <BaseModal
      v-model="isReadmeOpen"
      :aria-label="`${pluginName} README`"
    >
      <template #default="{ overlayAttrs, panelAttrs, panelRef }">
        <div v-bind="overlayAttrs" class="plugin-readme-modal">
          <article :ref="panelRef" v-bind="panelAttrs" class="plugin-readme-panel">
            <header class="plugin-readme-header">
              <div>
                <h3>{{ pluginData?.manifest.displayName || pluginName }}</h3>
                <p>{{ readmeFileName || 'README.md' }}</p>
              </div>
              <UiIconButton
                type="button"
                label="关闭 README"
                title="关闭"
                @click="isReadmeOpen = false"
              >
                <span class="material-symbols-outlined">close</span>
              </UiIconButton>
            </header>
            <div class="plugin-readme-body markdown-body" v-html="renderedReadme"></div>
          </article>
        </div>
      </template>
    </BaseModal>
  </section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch, type Component } from 'vue'
import { storeToRefs } from 'pinia'
import { useRoute } from 'vue-router'
import { localPluginPanel } from '@/pluginPanels'
import { pluginApi, jevRegistryApi, type JevRegistryEntry } from '@/api'
import PluginJevDeclaration from '@/components/plugins/PluginJevDeclaration.vue'
import BaseModal from '@/components/ui/BaseModal.vue'
import AppSwitch from '@/components/ui/AppSwitch.vue'
import UiBadge from '@/components/ui/UiBadge.vue'
import UiButton from '@/components/ui/UiButton.vue'
import UiEmptyState from '@/components/ui/UiEmptyState.vue'
import UiField from '@/components/ui/UiField.vue'
import UiIconButton from '@/components/ui/UiIconButton.vue'
import UiInput from '@/components/ui/UiInput.vue'
import UiPageActions from '@/components/ui/UiPageActions.vue'
import UiTextarea from '@/components/ui/UiTextarea.vue'
import { useMarkdownRenderer } from '@/composables/useMarkdownRenderer'
import { usePluginConfigStore, type InvocationCommand } from '@/stores/pluginConfig'
import { showMessage } from '@/utils'

type TextareaValue = string | number | readonly string[] | null

const route = useRoute()
const pluginName = computed(() => route.params.pluginName as string)
const pluginConfigStore = usePluginConfigStore()
const {
  pluginData,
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
  schemaGroups,
  customEntries,
  hasSchemaFields,
  hasCommentEntries,
  hasCustomFields,
  invocationCommands
} = storeToRefs(pluginConfigStore)
const isDistributedPlugin = computed(() => Boolean(pluginData.value?.isDistributed))
// config.vue replaces only the env editor; index.vue owns a standalone sidebar page.
const editors = import.meta.glob<{ default: Component }>('../pluginPanels/*/config.vue')
const inlineConfig = computed(() => {
  const plugin = pluginData.value
  if (!plugin || plugin.isDistributed || plugin.manifest.name !== pluginName.value) return undefined
  const load = editors[`../pluginPanels/${plugin.manifest.name}/config.vue`]
  return load ? defineAsyncComponent(async () => (await load()).default) : undefined
})
const customPanel = computed(() => {
  const plugin = pluginData.value
  if (!plugin || plugin.manifest.name !== pluginName.value) return undefined
  return localPluginPanel(plugin)
})
const customViewMode = ref<'panel' | 'config'>('panel')
const canSwitchToConfig = computed(() =>
  Boolean(customPanel.value && (hasConfigSchema.value || hasEnvContent.value))
)
const showCustomPanel = computed(() =>
  Boolean(customPanel.value) && customViewMode.value === 'panel'
)
const isReadmeOpen = ref(false)
const isReadmeLoading = ref(false)
const readmeFileName = ref('')
const renderedReadme = ref('')
const { renderMarkdown } = useMarkdownRenderer()

interface ManifestJevDeclaration {
  category?: unknown
  jevDescPrompt?: unknown
  jevPrompt?: unknown
  agentPrompt?: unknown
}

const manifestJev = computed<ManifestJevDeclaration | null>(() => {
  const manifest = pluginData.value?.manifest as Record<string, unknown> | undefined
  const jev = manifest?.jev
  return jev && typeof jev === 'object' && !Array.isArray(jev) ? (jev as ManifestJevDeclaration) : null
})
const jevEntry = ref<JevRegistryEntry | null>(null)
const jevEntryError = ref('')

function displayPrompt(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value : '（未填写）'
}

async function loadJevEntry(name: string) {
  jevEntry.value = null
  jevEntryError.value = ''
  if (!manifestJev.value || !name) return
  try {
    jevEntry.value = await jevRegistryApi.getEntry(name)
  } catch {
    // enabled 不为 true 的声明不会进入注册表，属于正常情况。
    jevEntryError.value = '未进入注册表（jev.enabled 不为 true 或尚未重建）'
  }
}

const {
  isSensitiveKey,
  toggleSensitiveField,
  getCommandIdentifier,
  isKeyInSchema,
  isKeyInEnv,
  hasDefault,
  getSchemaDescription,
  removeCustomField,
  addCustomField
} = pluginConfigStore

async function openReadme() {
  if (!pluginData.value?.hasReadme || isReadmeLoading.value) return

  isReadmeLoading.value = true
  try {
    const readme = await pluginApi.getPluginReadme(pluginName.value, {
      showLoader: false
    })
    readmeFileName.value = readme.fileName
    renderedReadme.value = await renderMarkdown(readme.content)
    isReadmeOpen.value = true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    showMessage(`读取插件 README 失败：${message}`, 'error')
  } finally {
    isReadmeLoading.value = false
  }
}

async function saveInvocationCommandDescription(cmd: InvocationCommand) {
  await pluginConfigStore.saveInvocationCommandDescription(pluginName.value, cmd)
}

async function saveInvocationCommandExample(cmd: InvocationCommand, remove = false) {
  await pluginConfigStore.saveInvocationCommandExample(pluginName.value, cmd, remove)
}

async function togglePlugin() {
  await pluginConfigStore.togglePlugin(pluginName.value)
}

async function savePluginConfig() {
  await pluginConfigStore.savePluginConfig(pluginName.value)
}

function getStatusVariant(status?: string): "secondary" | "success" | "warning" | "danger" | "info" {
  switch (status) {
    case "success":
      return "success"
    case "error":
      return "danger"
    case "warning":
      return "warning"
    default:
      return "info"
  }
}

function toTextInputValue(value: unknown): string {
  return value == null ? "" : String(value)
}

function toNumberInputValue(value: unknown): number {
  const numericValue = Number(value)
  return Number.isFinite(numericValue) ? numericValue : 0
}

watch(
  () => pluginName.value,
  () => {
    customViewMode.value = 'panel'
    pluginConfigStore.loadPluginConfig(pluginName.value)
  },
  { immediate: true }
)

watch(
  () => [pluginName.value, manifestJev.value] as const,
  ([name]) => {
    loadJevEntry(name)
  },
  { immediate: true }
)
</script>

<style scoped>
.plugin-config-container {
  max-width: 900px;
  display: grid;
  gap: var(--space-4);
}

.config-warning {
  display: flex;
  gap: var(--space-4);
  align-items: flex-start;
  padding: var(--space-4);
  background: var(--warning-bg);
  border: 1px solid var(--warning-border);
  border-radius: var(--radius-sm);
}

.warning-content {
  flex: 1;
}

.warning-title {
  font-weight: 600;
  color: var(--warning-text);
  margin: 0 0 var(--space-2) 0;
}

.warning-text {
  margin: var(--space-1) 0;
  color: var(--warning-text);
}

.schema-fields-section,
.custom-fields-section {
  margin: 0;
}

.plugin-metadata-section,
.schema-fields-section,
.custom-fields-section,
.invocation-commands-section {
  display: grid;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  background: transparent;
}

.plugin-metadata-section h3,
.schema-fields-section h3,
.custom-fields-section h3,
.invocation-commands-section h3 {
  margin: 0;
  color: var(--primary-text);
  font-size: var(--font-size-title);
  line-height: 1.35;
}

.plugin-metadata-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.plugin-metadata-heading h3 {
  margin: 0;
}

.plugin-manifest-description {
  margin: 0;
  color: var(--secondary-text);
  font-size: var(--font-size-body);
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.plugin-readme-panel {
  display: flex;
  flex-direction: column;
  width: min(920px, calc(100vw - 32px));
  max-height: min(88vh, 900px);
  overflow: hidden;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  background: var(--primary-bg);
  box-shadow: var(--shadow-lg);
}

.plugin-readme-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--border-color);
}

.plugin-readme-header h3,
.plugin-readme-header p {
  margin: 0;
}

.plugin-readme-header p {
  margin-top: var(--space-1);
  color: var(--secondary-text);
  font-size: var(--font-size-helper);
}

.plugin-readme-body {
  flex: 1;
  min-height: 0;
  box-sizing: border-box;
  overflow: auto;
  padding: clamp(24px, 4vw, 48px);
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.plugin-readme-body :deep(> :first-child) {
  margin-top: 0;
}

.plugin-readme-body :deep(> :last-child) {
  margin-bottom: 0;
}

.plugin-readme-body :deep(img) {
  max-width: 100%;
  height: auto;
}

.plugin-readme-body :deep(pre) {
  overflow-x: auto;
  padding: var(--space-3);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--primary-text) 3%, transparent);
}

.plugin-readme-body :deep(code) {
  font-family: "Consolas", "Monaco", monospace;
}

@media (max-width: 600px) {
  .plugin-readme-panel {
    width: calc(100vw - 16px);
    max-height: 92vh;
  }

  .plugin-readme-header {
    padding: var(--space-3);
  }

  .plugin-readme-body {
    padding: 20px 16px 28px;
  }
}

.config-field {
  min-width: 0;
  padding-bottom: var(--space-3);
  border-bottom: 1px solid color-mix(in srgb, var(--border-color) 70%, transparent);
}

.config-field:last-child {
  padding-bottom: 0;
  border-bottom: none;
}

.defined-in {
  opacity: 0.85;
}

.invocation-commands-section {
  margin: 0;
}

.jev-declaration-section {
  display: grid;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
}

.jev-declaration-section h3 {
  margin: 0;
  color: var(--primary-text);
  font-size: var(--font-size-title);
  line-height: 1.35;
}

.jev-meta {
  display: grid;
  gap: var(--space-2);
  margin: 0;
}

.jev-meta > div {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.jev-meta dt {
  min-width: 88px;
  color: var(--secondary-text);
}

.jev-meta dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.jev-prompt-block,
.jev-diagnostics {
  display: grid;
  gap: var(--space-2);
}

.jev-prompt-block h4,
.jev-diagnostics h4 {
  margin: 0;
  color: var(--primary-text);
  font-size: var(--font-size-body);
}

.jev-prompt-block pre {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  font-family: inherit;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--secondary-text);
  border: 1px solid color-mix(in srgb, var(--border-color) 72%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--primary-text) 2%, transparent);
}

.jev-diagnostics ul {
  margin: 0;
  padding-left: var(--space-4);
  color: var(--danger-text, var(--primary-text));
}

.jev-warnings ul {
  color: var(--warning-text, var(--secondary-text));
}

.command-item {
  display: grid;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid color-mix(in srgb, var(--border-color) 72%, transparent);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--primary-text) 2%, transparent);
}

.command-item h4 {
  margin: 0;
  color: var(--primary-text);
  font-size: var(--font-size-body);
  line-height: 1.35;
}

.command-description-edit {
  width: 100%;
}

.command-example-edit {
  font-family: "Consolas", "Monaco", monospace;
}

.command-example-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.command-save-btn {
  margin-top: var(--space-3);
}

.command-status {
  margin: var(--space-2) 0 0;
  align-self: flex-start;
}

.custom-entry-comment pre {
  color: var(--secondary-text);
  font-family: inherit;
  white-space: pre-wrap;
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid color-mix(in srgb, var(--border-color) 72%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--primary-text) 2%, transparent);
}

.input-with-toggle {
  position: relative;
  display: block;
}

.input-with-toggle :deep(.ui-input) {
  padding-right: 42px;
}

.toggle-visibility-btn {
  position: absolute;
  right: 8px;
  top: 2px;
}

/* 文本掩码样式 (用于 textarea) */
.password-masked {
  -webkit-text-security: disc !important;
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  flex-wrap: wrap;
}

/* .empty-state 已在全局 layout.css 中统一定义 */
</style>
