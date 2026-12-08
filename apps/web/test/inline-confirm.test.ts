// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { InlineConfirm } from '../src/components/InlineConfirm.tsx'
import { confirmationStore } from '../src/core/confirmations.ts'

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
