// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginProvidesView } from '@latch-code/protocol'
import { setLocale } from '../src/core/i18n.ts'
import { PluginProvidesGroup } from '../src/settings/PluginProvidesGroup.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

async function mount(view: PluginProvidesView | 404) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      urls.push(url)
      return view === 404 ? Response.json({ error: 'plugin-not-found', message: '找不到' }, { status: 404 }) : Response.json(view)
    }),
  )
  setLocale('zh-CN')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => root.render(createElement(PluginProvidesGroup, { pluginId: 'local-models', revision: 1 })))
  return { host, urls }
}

describe('the 提供 group of a plugin', () => {
  it('shows each model service and Harness with its state', async () => {
    const { host, urls } = await mount({
      models: [
        { id: 'chat', name: 'Local chat', kind: 'openai-compatible', providerId: 'local-models-chat', state: 'running', models: 2 },
        { id: 'keyed', name: 'Keyed', kind: 'anthropic', providerId: 'local-models-keyed', state: 'key-missing', models: 0 },
        { id: 'moved', name: 'Moved', kind: 'openai-responses', providerId: 'local-models-moved', state: 'moved', models: 1 },
        { id: 'gateway', name: 'Gateway', kind: 'openai-compatible', state: 'stopped', models: 0 },
      ],
      harnesses: [
        { id: 'vendor', name: 'Vendor Agent', found: true, agentId: 'vendor' },
        { id: 'later', name: 'Later Agent', found: false },
      ],
    })
    expect(urls.at(-1)).toContain('plugins/local-models/provides')
    const rows = [...host.querySelectorAll('.settings-row')].map(row => row.textContent)
    expect(host.textContent).toContain('提供')
    expect(rows.find(text => text?.includes('Local chat'))).toContain('2 个模型')
    expect(rows.find(text => text?.includes('Local chat'))).toContain('可用')
    expect(rows.find(text => text?.includes('Keyed'))).toContain('需要 Key')
    expect(rows.find(text => text?.includes('Moved'))).toContain('地址变了')
    expect(rows.find(text => text?.includes('Gateway'))).toContain('未运行')
    expect(rows.find(text => text?.includes('Vendor Agent'))).toContain('已接好')
    expect(rows.find(text => text?.includes('Later Agent'))).toContain('未安装')
  })

  it('shows nothing for a plugin that offers nothing', async () => {
    expect((await mount({ models: [], harnesses: [] })).host.textContent).toBe('')
    document.body.replaceChildren()
    expect((await mount(404)).host.textContent).toBe('')
  })

  it('offers direct navigation buttons for wired model services and Harnesses', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          models: [
            { id: 'chat', name: 'Local chat', kind: 'openai-compatible', providerId: 'local-models-chat', state: 'running', models: 2 },
            { id: 'gateway', name: 'Gateway', kind: 'openai-compatible', state: 'stopped', models: 0 },
          ],
          harnesses: [
            { id: 'vendor', name: 'Vendor Agent', found: true, agentId: 'vendor' },
            { id: 'later', name: 'Later Agent', found: false },
          ],
        } satisfies PluginProvidesView),
      ),
    )
    setLocale('zh-CN')
    const onOpenProvider = vi.fn()
    const onOpenHarness = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () =>
      root.render(
        createElement(PluginProvidesGroup, {
          pluginId: 'local-models',
          revision: 1,
          onOpenProvider,
          onOpenHarness,
        }),
      ),
    )
    const providerButtons = [...host.querySelectorAll('button')].filter(button => button.textContent === '查看模型服务')
    const harnessButtons = [...host.querySelectorAll('button')].filter(button => button.textContent === '查看 Harness')
    expect(providerButtons).toHaveLength(1)
    expect(harnessButtons).toHaveLength(1)
    await act(async () => providerButtons[0]!.click())
    await act(async () => harnessButtons[0]!.click())
    expect(onOpenProvider).toHaveBeenCalledExactlyOnceWith('local-models-chat')
    expect(onOpenHarness).toHaveBeenCalledExactlyOnceWith('vendor')
  })
})
