import { hostEvents } from '../core/hostEvents.ts'

/** Saves of a plugin's options in this shell, so every view of them (its 选项 group, its own page) reads them again. */
const saves = hostEvents<string>()

export const pluginSettingsSaved = saves.emit
export const onPluginSettingsSaved = saves.on
