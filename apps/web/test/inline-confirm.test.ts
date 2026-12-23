// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { HarnessInfo } from '@latch-code/protocol'
import { InlineConfirm } from '../src/components/InlineConfirm.tsx'
import { pageApi } from '../src/core/api.ts'
import { confirmationStore } from '../src/core/confirmations.ts'
import { readHarnessCatalogue, useReading } from '../src/composer/harnessCatalogue.tsx'

let root: Root | undefined
let container: HTMLElement | undefined
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  container = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const ticket = {
  id: 'cfm_1',
  action: 'mcp.server.apply' as const,
  title: '添加 MCP 服务器',
  status: 'pending' as const,
  hashDisplay: 'a1b2-c3d4-e5f6-0718',
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
  reason: '允许添加 MCP 服务器「files」',
  form: 'mcp.server.apply' as const,
  lines: [],
}

it('shows where to confirm while the system sheet is open, and 取消 takes the request back', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(createElement(InlineConfirm, { active: true })))
  const cancel = vi.fn()
  const presenter = confirmationStore.begin()
  await act(async () => presenter.show({ phase: 'waiting', ticket }, { cancel, dismiss: () => {} }))
  const line = container.querySelector<HTMLElement>('.inline-confirm')
  expect(line?.dataset.confirmationPhase).toBe('waiting')
  expect(line?.textContent).toContain('在系统窗口中确认')
  // The sheet's own sentence is not repeated.
  expect(line?.textContent).not.toContain(ticket.reason)
  const button = [...line!.querySelectorAll('button')].find(item => item.textContent === '取消')
  expect(button).toBeDefined()
  await act(async () => button!.click())
  expect(cancel).toHaveBeenCalledOnce()
  await act(async () => presenter.close())
})

it('routes an offered preset catalogue read confirmation to InlineConfirm while useReading is active', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
  const offered = {
    id: 'copilot',
    status: 'ready',
    offer: { presetId: 'copilot' },
    catalogueRead: { when: 'request', modes: true },
  } as unknown as HarnessInfo
  const harnessTicket = {
    ...ticket,
    id: 'cfm_copilot',
    action: 'harness.command.apply' as const,
    title: '确认 Harness 命令',
    form: 'harness.command.apply' as const,
    reason: '允许运行 GitHub Copilot（/Users/me/.local/bin/copilot）',
  }
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('/link/api/agents') && init?.method === 'POST') {
      const confirmation = new Headers(init.headers).get('x-latch-confirmation')
      if (!confirmation) {
        return new Response(JSON.stringify({ error: 'stepup-required', message: '需要在本机确认', confirmation: harnessTicket }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ agent: { id: 'copilot' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/link/api/confirmations/cfm_copilot') && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ confirmation: { ...harnessTicket, status: 'approved' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/link/api/agents/copilot/catalogue') && init?.method === 'POST') {
      return new Response(JSON.stringify({ ran: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({ error: 'not-found', message: url }), { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)

  function Host() {
    const reading = useReading(offered)
    return createElement(InlineConfirm, { active: reading })
  }

  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(createElement(Host)))
  await act(async () => {
    await expect(readHarnessCatalogue(pageApi, offered, false)).resolves.toBeUndefined()
  })
  expect(
    fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/link/api/agents/copilot/catalogue') && init?.method === 'POST'),
  ).toBe(true)
})
