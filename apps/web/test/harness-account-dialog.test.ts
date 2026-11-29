// @vitest-environment happy-dom
// Adding a Codex or Claude account on this Mac: the person chooses whether it shares the default account's conversation
// history, the desktop app's folder chooser fills an existing folder, and Claude gets a folder Latch makes without a login.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AGENT_PRESETS, harnessAccountDirectories } from '@latch-code/protocol'
import { AccountDialog } from '../src/settings/AgentsSettings.tsx'

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const preset = (id: string) => AGENT_PRESETS.find(item => item.id === id)!
const button = (label: string) => [...document.querySelectorAll('button')].find(node => node.textContent === label)
/** The UI's buttons stay focusable when off, so their tooltip can say why. */
const off = (node: HTMLButtonElement | undefined) => node?.getAttribute('aria-disabled') === 'true'
const radio = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(node => node.textContent?.includes(label))
const field = (label: string) =>
  [...document.querySelectorAll('label')].find(node => node.textContent === label)?.control as HTMLInputElement | undefined
const fill = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function open(id: string, chooseDirectory?: () => Promise<string | undefined>) {
  const onAdded = vi.fn()
  act(() =>
    root.render(
      createElement(AccountDialog, {
        preset: preset(id),
        directories: harnessAccountDirectories(id),
        chooseDirectory,
        onAdded,
        onClose: vi.fn(),
      }),
    ),
  )
  return onAdded
}

it('waits for the history choice, fills a folder from the chooser and sends both', async () => {
  const saved = { id: 'account-work', presetId: 'codex', name: 'Codex · 工作', account: true }
  const fetch = vi.fn(async () => Response.json({ agent: saved }, { status: 201 }))
  vi.stubGlobal('fetch', fetch)
  const chooseDirectory = vi.fn(async () => '/fixture/Codex work')
  const onAdded = open('codex', chooseDirectory)
  act(() => fill(field('账号名称')!, '工作'))
  expect(off(button('添加并登录'))).toBe(true)
  act(() => radio('完全独立')!.click())
  expect(off(button('添加并登录'))).toBe(false)
  act(() => button('使用已有目录…')!.click())
  await act(async () => button('选择文件夹…')!.click())
  expect(chooseDirectory).toHaveBeenCalledTimes(1)
  expect(field('已登录的配置目录')?.value).toBe('/fixture/Codex work')
  await act(async () => button('添加账号')!.click())
  const sent = JSON.parse(String((fetch.mock.calls.at(-1) as unknown as [string, RequestInit])[1].body)) as Record<string, unknown>
  expect(sent).toMatchObject({ presetId: 'codex', name: 'Codex · 工作', accountDirectory: '/fixture/Codex work', sessions: 'separate' })
  expect(onAdded).toHaveBeenCalledWith(saved, false)
})

it('lets Latch make a Claude folder without a login, and asks no history choice of other Harnesses', async () => {
  const saved = { id: 'account-claude', presetId: 'claude-agent', name: 'Claude Agent · 工作', account: true }
  const fetch = vi.fn(async () => Response.json({ agent: saved }, { status: 201 }))
  vi.stubGlobal('fetch', fetch)
  const onAdded = open('claude-agent')
  act(() => fill(field('账号名称')!, '工作'))
  expect(button('添加并登录')).toBeUndefined()
  expect(off(button('添加账号'))).toBe(true)
  act(() => radio('共用会话记录')!.click())
  await act(async () => button('添加账号')!.click())
  const sent = JSON.parse(String((fetch.mock.calls.at(-1) as unknown as [string, RequestInit])[1].body)) as Record<string, unknown>
  expect(sent).toMatchObject({ presetId: 'claude-agent', sessions: 'shared' })
  expect(sent.managedAccount).toMatch(/^[0-9a-f-]{36}$/u)
  expect(onAdded).toHaveBeenCalledWith(saved, true)

  act(() => root.render(createElement('div')))
  open('goose')
  expect(radio('共用会话记录')).toBeUndefined()
  expect(button('选择文件夹…')).toBeUndefined()
})
