// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginSettingsView } from '@latch-code/protocol'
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

async function mount(
  local: boolean,
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  only?: string,
  fromPage?: { appId: string; revision: string },
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn(fetch))
  setLocale('zh-CN')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () =>
    root.render(
      createElement(PluginSettingsGroup, {
        pluginId: 'notes',
        local,
        disabled: false,
        ...(only ? { only } : {}),
        ...(fromPage ? { fromPage } : {}),
      }),
    ),
  )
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
  it('keeps an ordinary remote page’s single-field editor on its own approved route and revision', async () => {
    const page = { appId: 'panel', revision: 'b'.repeat(64) }
    const requests: Array<{ url: string; body?: unknown }> = []
    const host = await mount(
      false,
      async (url, init) => {
        requests.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
        return Response.json(VIEW)
      },
      'name',
      page,
    )
    type(host.querySelector<HTMLInputElement>('input')!, 'work')
    await act(async () => button(host, '保存')!.click())
    const path = '/link/api/apps/notes/pages/panel/settings'
    expect(requests[0]).toEqual({ url: `${path}?revision=${page.revision}` })
    expect(requests[1]).toMatchObject({
      url: path,
      body: { via: { app: 'notes/panel', revision: page.revision }, values: { name: 'work' } },
    })
    expect(requests.every(request => request.url.startsWith(path))).toBe(true)
  })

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

  it('says 填写 for a secret not set yet and 更换 for one that is', async () => {
    const unset = { ...VIEW, secrets: { token: { set: false } } }
    expect(button(await mount(true, async () => Response.json(unset)), '填写')).toBeDefined()
    document.body.replaceChildren()
    const host = await mount(true, async () => Response.json(VIEW))
    expect(button(host, '更换')).toBeDefined()
    expect(button(host, '填写')).toBeUndefined()
  })

  it('opens the one field a page asked for ready to type in: a secret in edit mode, focused', async () => {
    const secret = await mount(true, async () => Response.json(VIEW), 'token')
    const input = secret.querySelector<HTMLInputElement>('input[type="password"]')
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)
    expect(button(secret, '更换')).toBeUndefined()
    document.body.replaceChildren()
    const plain = await mount(false, async () => Response.json(VIEW), 'name')
    expect(document.activeElement).toBe(plain.querySelector('input'))
    document.body.replaceChildren()
    // Away from this Mac a secret is never typed in.
    expect((await mount(false, async () => Response.json(VIEW), 'token')).querySelector('input[type="password"]')).toBeNull()
  })
})
