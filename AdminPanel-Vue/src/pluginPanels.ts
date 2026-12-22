import { defineAsyncComponent, type Component } from 'vue'
import type { PluginInfo } from '@/types/api.plugin'

const pages = new Map<string, Component>()
const assets = import.meta.glob<{ default: Component }>('./pluginPanels/*/index.vue')
for (const [file, load] of Object.entries(assets)) {
  const name = file.split('/')[2]
  if (name && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(name)) {
    pages.set(name, defineAsyncComponent(async () => (await load()).default))
  }
}

export function localPluginPanel(plugin: PluginInfo | null | undefined) {
  if (!plugin || plugin.isDistributed || plugin.enabled !== true) return undefined
  return pages.get(plugin.manifest.name)
}
