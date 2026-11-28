// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginSettingsView } from '@latch/protocol'
import { setLocale } from '../src/core/i18n.ts'
import { PluginSettingsGroup } from '../src/settings/PluginSettingsGroup.tsx'

const VIEW: PluginSettingsView = {
  pluginId: 'notes',
  revision: 'a'.repeat(64),
  fields: [
    { key: 'name', title: 'Name', type: 'text', default: 'notes' },
    { key: 'folder', title: 'Folder', type: 'path' },
    { key: 'token', title: 'Token', type: 'secret' },
  ],
  values: { folder: '/Users/me/notes' },
  secrets: { token: { set: true } },
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

async function mount(local: boolean, fetch: (url: string, init?: RequestInit) => Promise<Response>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn(fetch))
  setLocale('zh-CN')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => root.render(createElement(PluginSettingsGroup, { pluginId: 'notes', local, disabled: false })))
  return host
}
function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const button = (host: HTMLElement, text: string) => [...host.querySelectorAll('button')].find(item => item.textContent === text)

describe('plugin settings group', () => {
  it('keeps secrets and paths read-only away from this Mac and never shows a secret', async () => {
    const host = await mount(false, async () => Response.json(VIEW))
    const inputs = [...host.querySelectorAll<HTMLInputElement>('input')]
    expect(inputs.map(input => input.value)).toEqual(['notes', '/Users/me/notes'])
    expect(inputs[1]!.readOnly).toBe(true)
    expect(host.textContent).toContain('已设置')
    expect(host.textContent).toContain('只能在这台 Mac 上修改')
    expect(button(host, '更换')).toBeUndefined()
    expect(host.querySelector('input[type="password"]')).toBeNull()
  })

  it('sends only what changed, and repeats the same request after an unknown result', async () => {
    const bodies: Array<Record<string, unknown>> = []
    let attempts = 0
    const host = await mount(true, async (_url, init) => {
      if (init?.method !== 'PUT') return Response.json(VIEW)
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      attempts++
      return attempts === 1
        ? Response.json({ error: 'internal', message: '没有回应' }, { status: 503 })
        : Response.json({ ...VIEW, values: { ...VIEW.values, name: 'work' } })
    })
    type(host.querySelector<HTMLInputElement>('input')!, 'work')
    await act(async () => button(host, '保存')!.click())
    await act(async () => button(host, '保存')!.click())
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toMatchObject({ baseRevision: VIEW.revision, values: { name: 'work' } })
    expect(bodies[1]!.requestId).toBe(bodies[0]!.requestId)
    expect(host.textContent).toContain('已保存')

    await act(async () => button(host, '更换')!.click())
    type(host.querySelector<HTMLInputElement>('input[type="password"]')!, 'new-secret-value')
    await act(async () => button(host, '保存')!.click())
    expect(bodies[2]).toMatchObject({ values: { token: 'new-secret-value' } })
    expect(bodies[2]!.requestId).not.toBe(bodies[0]!.requestId)
  })
})
