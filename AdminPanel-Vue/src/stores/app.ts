/**
 * 应用状态管理 Store
 * 管理主题、动画、固定导航与插件数据
 */

import { defineStore } from "pinia";
import { computed, ref, watch } from "vue";
import {
  buildSidebarNavItems,
  type AppNavItem,
} from "@/app/routes/manifest";
import { pluginApi } from "@/api";
import { useLocalStorage } from "@/composables/useLocalStorage";
import {
  applyActiveTheme,
  syncBrowserThemeColor,
} from "@/features/theme-editor/themeEngine";
import type { ThemeMode } from "@/features/theme-editor/themeEngine";
import type { PluginInfo } from "@/types/api.plugin";

export type NavItem = AppNavItem;

const PINNED_PLUGINS_STORAGE_KEY = "pinnedPlugins";

function getPluginName(plugin: PluginInfo): string {
  return plugin.manifest.name || plugin.name;
}

function getPluginLabel(plugin: PluginInfo): string {
  return plugin.manifest.displayName?.trim() || getPluginName(plugin);
}

function comparePluginLabels(a: PluginInfo, b: PluginInfo): number {
  return getPluginLabel(a).localeCompare(getPluginLabel(b), "zh-CN", {
    sensitivity: "base",
  });
}

function parseThemeStorageValue(value: string): ThemeMode {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed === "dark" || parsed === "light") {
      return parsed;
    }
  } catch {
    // 兼容旧版裸字符串 localStorage.theme = dark/light
  }

  if (value === "dark" || value === "light") {
    return value;
  }

  return "dark";
}

export interface ImmersiveCelestialAngle {
  planet: string;
  angle: number;
}

export const useAppStore = defineStore("app", () => {
  const theme = useLocalStorage<ThemeMode>("theme", "dark", {
    parser: parseThemeStorageValue,
    serializer: (value) => value,
  });
  const resolvedTheme = ref<"dark" | "light">("dark");
  const animationsEnabled = useLocalStorage<boolean>("animationsEnabled", true);
  const isImmersiveMode = ref(false);
  const immersiveCelestialAngles = ref<Record<string, number>>({});
  const pinnedPluginNames = useLocalStorage<string[]>(
    PINNED_PLUGINS_STORAGE_KEY,
    []
  );

  const plugins = ref<PluginInfo[]>([]);
  const pluginsLoaded = ref(false);
  let pluginsLoadPromise: Promise<PluginInfo[]> | null = null;

  const enabledPluginNames = computed(
    () =>
      new Set(
        plugins.value
          .filter((plugin) => plugin.enabled === true)
          .map((plugin) => getPluginName(plugin))
      )
  );
  const navItems = computed<NavItem[]>(() =>
    buildSidebarNavItems({
      enabledPluginNames: enabledPluginNames.value,
      pluginsLoaded: pluginsLoaded.value,
    })
  );

  function syncThemeToDom(newTheme: ThemeMode) {
    if (typeof document === "undefined") {
      return;
    }

    resolvedTheme.value = newTheme;
    document.documentElement.setAttribute("data-theme", newTheme);
    syncBrowserThemeColor();
  }

  // 自动同步主题状态到 DOM，确保 CSS 变量正确应用
  watch(
    theme,
    (newTheme) => {
      syncThemeToDom(newTheme);
    },
    { immediate: true }
  );

  // 启动时应用保存的自定义主题（覆盖 -dark/-light 变量，切换模式时 CSS 自动选择）
  applyActiveTheme();

  const pluginMap = computed(
    () => new Map(plugins.value.map((plugin) => [getPluginName(plugin), plugin]))
  );
  const pinnedPlugins = computed(() =>
    pinnedPluginNames.value
      .map((pluginName) => pluginMap.value.get(pluginName))
      .filter((plugin): plugin is PluginInfo => plugin !== undefined)
  );

  function setTheme(newTheme: ThemeMode) {
    theme.value = newTheme;
  }

  function toggleAnimations() {
    animationsEnabled.value = !animationsEnabled.value;
  }

  function enterImmersiveMode() {
    isImmersiveMode.value = true;
    document.body.style.overflow = "hidden";
  }

  function exitImmersiveMode() {
    isImmersiveMode.value = false;
    document.body.style.overflow = "";
  }

  function setImmersiveCelestialAngles(angles: ImmersiveCelestialAngle[]) {
    immersiveCelestialAngles.value = Object.fromEntries(
      angles.map((item) => [item.planet, item.angle])
    );
  }

  function loadPlugins(pluginList: PluginInfo[]) {
    const sortedPlugins = [...pluginList].sort(comparePluginLabels);
    plugins.value = sortedPlugins;
    pluginsLoaded.value = true;

    const validPluginNames = new Set(sortedPlugins.map(getPluginName));
    pinnedPluginNames.value = pinnedPluginNames.value.filter((pluginName) =>
      validPluginNames.has(pluginName)
    );
  }

  async function refreshPlugins(): Promise<PluginInfo[]> {
    if (pluginsLoadPromise) {
      return pluginsLoadPromise;
    }

    pluginsLoadPromise = pluginApi
      .getPlugins()
      .then((pluginList) => {
        loadPlugins(pluginList);
        return plugins.value;
      })
      .finally(() => {
        pluginsLoadPromise = null;
      });

    return pluginsLoadPromise;
  }

  async function ensurePluginsLoaded(): Promise<PluginInfo[]> {
    if (pluginsLoaded.value) {
      return plugins.value;
    }

    return refreshPlugins();
  }

  function getNavLabel(target: string): string | undefined {
    return navItems.value.find((item) => item.target === target)?.label;
  }

  function getPluginByName(pluginName: string): PluginInfo | undefined {
    return pluginMap.value.get(pluginName);
  }

  function getPluginDisplayName(pluginName: string): string {
    const plugin = getPluginByName(pluginName);
    return plugin ? getPluginLabel(plugin) : pluginName;
  }

  function getPluginDescription(pluginName: string): string {
    return getPluginByName(pluginName)?.manifest.description?.trim() || "";
  }

  function getPluginIcon(pluginName: string): string {
    return getPluginByName(pluginName)?.manifest.icon || "extension";
  }

  function isPluginPinned(pluginName: string): boolean {
    return pinnedPluginNames.value.includes(pluginName);
  }

  function pinPlugin(pluginName: string) {
    if (!pluginMap.value.has(pluginName) || isPluginPinned(pluginName)) {
      return;
    }

    pinnedPluginNames.value = [...pinnedPluginNames.value, pluginName];
  }

  function unpinPlugin(pluginName: string) {
    pinnedPluginNames.value = pinnedPluginNames.value.filter(
      (item) => item !== pluginName
    );
  }

  function togglePinnedPlugin(pluginName: string) {
    if (isPluginPinned(pluginName)) {
      unpinPlugin(pluginName);
      return;
    }

    pinPlugin(pluginName);
  }

  return {
    theme,
    resolvedTheme,
    animationsEnabled,
    isImmersiveMode,
    immersiveCelestialAngles,
    navItems,
    plugins,
    pluginsLoaded,
    pinnedPluginNames,
    pinnedPlugins,
    setTheme,
    toggleAnimations,
    enterImmersiveMode,
    exitImmersiveMode,
    setImmersiveCelestialAngles,
    loadPlugins,
    refreshPlugins,
    ensurePluginsLoaded,
    getNavLabel,
    getPluginByName,
    getPluginDisplayName,
    getPluginDescription,
    getPluginIcon,
    isPluginPinned,
    pinPlugin,
    unpinPlugin,
    togglePinnedPlugin,
  };
});
