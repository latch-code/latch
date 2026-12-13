import { describe, expect, it } from 'vitest'
import { paletteSettingsSections, searchSettings, settingsKeywords } from '../src/settings/search.ts'
import { settingsSectionsAt, type SettingsSection } from '../src/shell/routes.ts'

const list: Array<{ id: SettingsSection; label: string }> = [
  { id: 'general', label: '通用' },
  { id: 'appearance', label: '外观' },
  { id: 'providers', label: '模型' },
  { id: 'mcp', label: 'MCP' },
]

const found = (query: string) =>
  searchSettings(list, query).map(hit => (hit.group ? `${hit.section.id}#${hit.group.anchor}` : hit.section.id))

describe('settings search by group', () => {
  it('leads the words of a group to that group, with its name for the second line', () => {
    expect(found('通知')).toEqual(['general#notifications'])
    expect(found('通透')).toEqual(['appearance#look'])
    expect(found('动效')).toEqual(['appearance#look'])
    expect(found('暖灰')).toEqual(['appearance#theme'])
    expect(found('隐藏')).toEqual(['providers#visible-models'])
    expect(searchSettings(list, '通知')[0]?.group?.label).toBe('通知')
  })

  it('opens a section at its top when its name or its other words match', () => {
    // The name wins over a group of the same section.
    expect(found('外观')).toEqual(['appearance'])
    // 界面语言 is in 通用's first group, which has no name of its own.
    expect(found('界面语言')).toEqual(['general'])
    expect(found('npx')).toEqual(['mcp'])
    expect(found('')).toEqual(['general', 'appearance', 'providers', 'mcp'])
    expect(found('没有这个')).toEqual([])
  })

  it('gives each section one entry, sections named by the words first', () => {
    // 模型 names 模型 and is also a word of 显示的模型's group: one entry, the section's.
    expect(found('模型')).toEqual(['providers'])
    expect(new Set(found('设备')).size).toBe(found('设备').length)
  })
})

describe('command palette settings', () => {
  it('lists every section this device can open, in the page order, at this width', () => {
    const all = settingsSectionsAt(false)
    expect(paletteSettingsSections(all, false)).toEqual([...all])
    for (const section of ['mcp', 'extensions', 'relays', 'data', 'computers', 'appearance'] as const)
      expect(paletteSettingsSections(all, false)).toContain(section)
    expect(paletteSettingsSections(['about', 'general', 'devices'], false)).toEqual(['general', 'devices', 'about'])
    expect(paletteSettingsSections(['general', 'shortcuts'], true)).toEqual(['general'])
  })

  it('answers to the same words as the settings search, its groups included', () => {
    expect(settingsKeywords('appearance')).toContain('暖灰')
    expect(settingsKeywords('appearance')).toContain('动效')
    expect(settingsKeywords('general')).toContain('通知')
    expect(settingsKeywords('mcp')).toContain('npx')
    for (const section of settingsSectionsAt(false)) expect(settingsKeywords(section)).not.toBe('')
  })
})
