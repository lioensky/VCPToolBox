import { computed, ref } from 'vue';

export type DialogueRole = 'user' | 'assistant' | 'custom';
export interface DialoguePreset {
  id: string;
  name: string;
  depth: number;
  customRole?: string;
  messages: { role: DialogueRole; content: string; enabled: boolean }[];
}
export interface DialogueConfig {
  activeId: string | null;
  presets: DialoguePreset[];
}
export function useDialogueDraft() {
  const config = ref<DialogueConfig>({ activeId: null, presets: [] });
  const selectedId = ref('');
  const selected = computed(() => config.value.presets.find((p) => p.id === selectedId.value));
  const missingCustomRole = computed(() => config.value.presets.find(p =>
    !p.customRole?.trim() && p.messages.some(m => m.enabled && m.role === 'custom')
  ));
  function load(value: DialogueConfig) {
    config.value = value;
    selectedId.value = value.activeId ?? value.presets[0]?.id ?? '';
  }
  function addPreset() {
    // Works on an HTTP LAN admin origin as well as HTTPS.
    const id = Array.from(crypto.getRandomValues(new Uint32Array(3)), (v) => v.toString(36)).join('-');
    config.value.presets.push({ id, name: '新预设', depth: 1, messages: [] });
    selectedId.value = id;
  }
  function removePreset() {
    const id = selectedId.value;
    config.value.presets = config.value.presets.filter((p) => p.id !== id);
    if (config.value.activeId === id) config.value.activeId = null;
    selectedId.value = config.value.presets[0]?.id ?? '';
  }
  function addMessage(role: DialogueRole) {
    selected.value?.messages.push({ role, content: '', enabled: true });
  }
  function move(index: number, delta: -1 | 1) {
    const rows = selected.value?.messages,
      to = index + delta;
    if (rows && rows[index] && rows[to]) [rows[index], rows[to]] = [rows[to], rows[index]];
  }
  return {
    config,
    selectedId,
    selected,
    missingCustomRole,
    load,
    addPreset,
    removePreset,
    addMessage,
    move,
  };
}
