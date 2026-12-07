<template>
  <section class="config-section active-section dialogue-page">
    <Teleport to="#page-header-actions"
      ><UiButton variant="primary" :disabled="busy || !loaded || !dirty || !!missingCustomRole" @click="save"
        >保存配置</UiButton
      ></Teleport
    >
    <p>
      在系统模板、Agent 提示词、已启用的 Tavern 规则或匹配当前模型的 SarPrompt 正文中放置 <code>{{ placeholder }}</code
      >。保存后，下一个匹配请求使用所选预设，正在进行的对话轮次不受影响。
    </p>
    <p v-if="missingCustomRole" role="alert">预设「{{ missingCustomRole.name }}」启用了自定义消息，请填写自定义角色值。</p>
    <p v-if="status" role="status">{{ status }}</p>
    <p v-if="loaded && !pluginEnabled">插件当前未加载。可以编辑预设，但不会注入。</p>
    <UiButton v-if="!loaded && !busy" variant="outline" @click="reload">重新读取配置</UiButton>
    <fieldset v-if="loaded" :disabled="busy" class="dialogue-fields">
      <UiCard title="预设管理" size="sm">
        <div class="dialogue-tools">
          <UiField label="启用的预设" for-id="dialogue-active"
            ><select id="dialogue-active" v-model="config.activeId">
              <option :value="null">全部停用</option>
              <option v-for="p in config.presets" :key="p.id" :value="p.id">{{ p.name }}</option>
            </select></UiField
          >
          <UiField label="正在编辑" for-id="dialogue-edit"
            ><select id="dialogue-edit" v-model="selectedId">
              <option v-for="p in config.presets" :key="p.id" :value="p.id">{{ p.name }}</option>
            </select></UiField
          >
          <UiButton variant="outline" @click="addPreset">新建预设</UiButton
          ><UiButton v-if="selected" variant="danger" @click="removePreset">移除预设</UiButton>
        </div>
      </UiCard>
      <UiCard v-if="selected" title="对话块" size="sm">
        <div class="dialogue-tools">
          <UiField label="预设名称" for-id="dialogue-name"
            ><UiInput id="dialogue-name" v-model="selected.name"
          /></UiField>
          <UiField label="整块深度" for-id="dialogue-depth"
            ><UiInput id="dialogue-depth" v-model.number="selected.depth" type="number" min="1" step="1"
          /></UiField>
          <UiField label="自定义角色值" for-id="dialogue-custom-role" description="此预设内选为「自定义」的消息共用此值。请填写上游支持的 role。">
            <UiInput id="dialogue-custom-role" v-model.trim="selected.customRole" placeholder="例如 narrator" />
          </UiField>
        </div>
        <p>
          1 表示最后一条真实用户消息之前，2 表示倒数第二条之前。历史不足时取最早一条；无真实用户则不插入。
        </p>
        <article v-for="(m, i) in selected.messages" :key="i" class="dialogue-row">
          <div class="dialogue-tools">
            <strong>#{{ i + 1 }}</strong
            ><select v-model="m.role" :aria-label="`第 ${i + 1} 条角色`">
              <option value="assistant">assistant</option>
              <option value="user">user</option>
              <option value="custom">自定义</option>
            </select>
            <AppSwitch v-model="m.enabled" label="启用此条" />
            <UiButton variant="outline" :disabled="i === 0" @click="move(i, -1)">上移</UiButton
            ><UiButton variant="outline" :disabled="i === selected.messages.length - 1" @click="move(i, 1)"
              >下移</UiButton
            ><UiButton variant="danger" @click="selected.messages.splice(i, 1)">移除</UiButton>
          </div>
          <UiTextarea v-model="m.content" :aria-label="`第 ${i + 1} 条内容`" rows="3" />
        </article>
        <div class="dialogue-tools">
          <UiButton variant="outline" @click="addMessage('assistant')">添加 assistant</UiButton
          ><UiButton variant="outline" @click="addMessage('user')">添加 user</UiButton>
          <UiButton variant="outline" @click="addMessage('custom')">添加自定义消息</UiButton>
        </div>
      </UiCard>
    </fieldset>
  </section>
</template>
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { requestWithUi } from '@/api/requestWithUi';
import { useDialogueDraft, type DialogueConfig } from '@/features/contextDialogue';
import UiCard from '@/components/ui/UiCard.vue';
import UiField from '@/components/ui/UiField.vue';
import UiInput from '@/components/ui/UiInput.vue';
import UiTextarea from '@/components/ui/UiTextarea.vue';
import UiButton from '@/components/ui/UiButton.vue';
import AppSwitch from '@/components/ui/AppSwitch.vue';
const { config, selected, selectedId, missingCustomRole, load, addPreset, removePreset, move, addMessage } = useDialogueDraft();
const busy = ref(false),
  loaded = ref(false),
  status = ref(''),
  baseline = ref(''),
  pluginEnabled = ref(false);
const dirty = computed(() => JSON.stringify(config.value) !== baseline.value);
const placeholder = '{{VCPContextPreset}}';
const url = '/admin_api/context-dialogue';
interface State {
  config: DialogueConfig;
  pluginEnabled: boolean;
}
async function reload() {
  busy.value = true;
  try {
    const data = await requestWithUi<State>({ url });
    load(data.config);
    pluginEnabled.value = data.pluginEnabled;
    baseline.value = JSON.stringify(config.value);
    loaded.value = true;
    status.value = '';
  } catch {
    status.value = '读取失败，未用空配置覆盖现有预设。';
  } finally {
    busy.value = false;
  }
}
async function save() {
  busy.value = true;
  try {
    const data = await requestWithUi<State>({ url, method: 'PUT', body: config.value });
    baseline.value = JSON.stringify(config.value);
    pluginEnabled.value = data.pluginEnabled;
    status.value = data.pluginEnabled ? '已保存，下一次请求生效。' : '已保存，插件尚未加载。';
  } catch {
    status.value = '保存失败，编辑内容已保留。';
  } finally {
    busy.value = false;
  }
}
onMounted(reload);
</script>
<style scoped>
.dialogue-page,
.dialogue-fields {
  display: grid;
  gap: 1rem;
}
.dialogue-fields {
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
}
.dialogue-tools {
  display: flex;
  align-items: end;
  flex-wrap: wrap;
  gap: 0.6rem;
}
.dialogue-row {
  display: grid;
  gap: 0.5rem;
  margin: 1rem 0;
}
.dialogue-tools select {
  font: inherit;
  color: inherit;
  background: var(--input-bg);
  border: 1px solid var(--border-color);
  border-radius: 6px;
  padding: 0.45rem;
}
</style>
