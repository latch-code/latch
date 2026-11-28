/** Saves of a plugin's options in this shell, so every view of them (its 选项 group, its own page) reads them again. */
const listeners = new Set<(pluginId: string) => void>()

export function pluginSettingsSaved(pluginId: string): void {
  for (const listener of [...listeners]) listener(pluginId)
}

export function onPluginSettingsSaved(listener: (pluginId: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
