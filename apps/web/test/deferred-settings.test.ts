import { createElement } from 'react'
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server'
import type { McpServersResponse } from '@latch-code/protocol'
import { describe, expect, it, vi } from 'vitest'
import { deferredComponent } from '../src/components/DeferredContent.tsx'
import { SettingsNavigationProvider } from '../src/settings/navigation.tsx'
import { SectionMemory, useSectionRead } from '../src/settings/sectionMemory.ts'
import { searchSections, settingsPanel, type SettingsSection } from '../src/settings/SettingsPage.tsx'
import { pairingQr } from '../src/settings/pairingQr.ts'

describe('optional settings loading', () => {
  it('does not run an optional module loader until its body is actually rendered', async () => {
    const load = vi.fn(async () => ({ default: ({ value }: { value: string }) => createElement('p', null, value) }))
    const Content = deferredComponent(load, '测试设置')
    renderToStaticMarkup(createElement('section', null))
    expect(load).not.toHaveBeenCalled()
    const stream = await renderToReadableStream(createElement(Content, { value: 'Actual body props retained' }))
    await stream.allReady
    expect(await new Response(stream).text()).toContain('Actual body props retained')
    const reopened = await renderToReadableStream(createElement(Content, { value: 'Reopened with new props' }))
    await reopened.allReady
    expect(await new Response(reopened).text()).toContain('Reopened with new props')
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('fetches a body ahead once asked, then draws it without waiting, and fetches again after a failed try', async () => {
    const load = vi.fn(async () => ({ default: ({ value }: { value: string }) => createElement('p', null, value) }))
    const Content = deferredComponent(load, '测试设置')
    Content.preload()
    Content.preload()
    expect(load).toHaveBeenCalledTimes(1)
    await load.mock.results[0]!.value
    await Promise.resolve()
    // Drawn in one pass: no fallback line, so opening the section shows its body at once.
    const html = renderToStaticMarkup(createElement(Content, { value: 'Drawn at once' }))
    expect(html).toContain('Drawn at once')
    expect(html).not.toContain('正在加载')
    expect(load).toHaveBeenCalledTimes(1)

    let fail = true
    const flaky = vi.fn(async () => {
      if (fail) throw new Error('offline')
      return { default: () => createElement('p', null, 'Second try') }
    })
    const Later = deferredComponent(flaky, '测试设置')
    Later.preload()
    await vi.waitFor(() => expect(flaky).toHaveBeenCalledTimes(1))
    await new Promise(resolve => setTimeout(resolve, 0))
    fail = false
    const stream = await renderToReadableStream(createElement(Later))
    await stream.allReady
    expect(await new Response(stream).text()).toContain('Second try')
    expect(flaky).toHaveBeenCalledTimes(2)
  })

  it('starts a section from what it last read in this visit, and a new audience starts empty', () => {
    const read: McpServersResponse = { servers: [], revision: 7 }
    const Probe = () => {
      const [value] = useSectionRead('mcp')
      return createElement('p', null, value ? `kept ${value.revision}` : 'nothing yet')
    }
    const visit = new SectionMemory('audience-a')
    const draw = (memory: SectionMemory) =>
      renderToStaticMarkup(
        createElement(
          SettingsNavigationProvider,
          { value: { phone: false, section: '', layers: null, setDepth: () => {}, memory } },
          createElement(Probe),
        ),
      )
    expect(draw(visit)).toContain('nothing yet')
    visit.keep('mcp', read)
    expect(draw(visit)).toContain('kept 7')
    expect(draw(new SectionMemory('audience-b'))).toContain('nothing yet')
  })

  it('unselects an already chosen or remembered private section as soon as its actual permission disappears', () => {
    const permitted: SettingsSection[] = ['general', 'plugins', 'devices', 'about']
    const revoked: SettingsSection[] = ['general', 'devices', 'about']
    expect(settingsPanel(permitted, 'plugins', false, 'plugins')).toEqual({ active: 'plugins', panel: 'plugins' })
    expect(settingsPanel(revoked, 'plugins', false, 'plugins')).toEqual({ active: 'general', panel: 'general' })
    expect(settingsPanel(revoked, 'plugins', true, 'plugins')).toEqual({ active: null, panel: null })
    expect(settingsPanel(revoked, null, true, 'plugins')).toEqual({ active: null, panel: null })
    expect(settingsPanel(permitted, null, true, 'plugins')).toEqual({ active: null, panel: 'plugins' })
    expect(settingsPanel(revoked, 'providers', true, 'providers')).toEqual({ active: null, panel: null })
  })

  it('encodes real QR pixels only when requested, respecting dimensions and never reusing another payload', async () => {
    const options = { width: 160, margin: 1 }
    const first = await pairingQr('Latch fixture one', options)
    const second = await pairingQr('Latch fixture two', options)
    expect(first).toMatch(/^data:image\/png;base64,/u)
    expect(second).not.toBe(first)
    const bytes = Buffer.from(first.split(',')[1]!, 'base64')
    expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(bytes.readUInt32BE(16)).toBe(160)
    expect(bytes.readUInt32BE(20)).toBe(160)
    await expect(pairingQr('', options)).rejects.toThrow()
    expect(await pairingQr('Latch fixture one', options)).toBe(first)
  })

  it('finds a section by its name or by the words on its rows', () => {
    const list: Array<{ id: SettingsSection; label: string }> = [
      { id: 'general', label: '通用' },
      { id: 'providers', label: '模型' },
      { id: 'shortcuts', label: '快捷键' },
    ]
    expect(searchSections(list, '').map(item => item.id)).toEqual(['general', 'providers', 'shortcuts'])
    expect(searchSections(list, '模型').map(item => item.id)).toEqual(['providers'])
    // 深色 moved to 外观 with the theme; 通用 still answers to the words on its own rows.
    expect(searchSections(list, '深色').map(item => item.id)).toEqual([])
    expect(searchSections(list, '语言').map(item => item.id)).toEqual(['general'])
    expect(searchSections(list, 'KEY').map(item => item.id)).toEqual(['providers'])
    expect(searchSections(list, '没有这个')).toEqual([])
    expect(searchSections(list, '添加模型服务').map(item => item.id)).toEqual(['providers'])
  })

  it('prioritizes a matching section title and finds device palettes by name', () => {
    const list = [
      { id: 'extensions', label: '扩展' },
      { id: 'plugins', label: '插件' },
      { id: 'appearance', label: '外观' },
    ] as const
    expect(searchSections(list, '插件').map(section => section.id)).toEqual(['plugins', 'extensions'])
    expect(searchSections(list, '暖灰')).toEqual([list[2]])
    expect(searchSections(list, '通透')).toEqual([list[2]])
  })

  it('finds 设备 by its name and by the words people used for it before', () => {
    const list: Array<{ id: SettingsSection; label: string }> = [
      { id: 'general', label: '通用' },
      { id: 'devices', label: '设备' },
    ]
    for (const query of ['设备', '连接手机', '在浏览器中打开'])
      expect(searchSections(list, query).map(item => item.id)).toEqual(['devices'])
    // 通用 has 手机推送 too.
    expect(searchSections(list, '手机').map(item => item.id)).toEqual(['general', 'devices'])
  })
})
