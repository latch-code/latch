// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BackgroundWork, TaskSummary } from '@latch-code/protocol'
import { LocalSessionRow } from '../src/components/LocalSessionRow.tsx'
import { BackgroundStrip } from '../src/composer/BackgroundStrip.tsx'

const server: BackgroundWork = { id: 'w1', kind: 'command', label: 'pnpm dev', stoppable: true }
const build: BackgroundWork = { id: 'w2', kind: 'task', label: 'build the docs', stoppable: true }
const timer: BackgroundWork = { id: 'w3', kind: 'timer', label: 'check again', since: '2027-01-01T08:00:00.000Z' }

let host: HTMLElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // happy-dom has no popover layout.
  if (!('showPopover' in HTMLElement.prototype)) Object.assign(HTMLElement.prototype, { showPopover: vi.fn(), hidePopover: vi.fn() })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
const show = (props: ComponentProps<typeof BackgroundStrip>) => act(() => root.render(createElement(BackgroundStrip, props)))
const words = () => host.querySelector('.goal-strip-text')?.textContent
const stops = () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="停止"]')]
const names = () => stops().map(button => button.getAttribute('aria-label'))

it('shows one piece of work by itself, and several as a count with the list behind it', () => {
  const onStop = vi.fn(async () => true)
  const since = new Date(Date.now() - 65_000).toISOString()
  show({ work: [{ ...server, since }], onStop })
  expect(words()).toBe('pnpm dev')
  expect(host.querySelector('.background-clock')?.textContent).toMatch(/^1:0\d$/)
  expect(names()).toEqual(['停止 pnpm dev'])
  show({ work: [server, build, timer], onStop })
  expect(words()).toBe('后台 3 项')
  act(() => host.querySelector<HTMLButtonElement>('.goal-strip-text')!.click())
  expect([...host.querySelectorAll('.background-label')].map(label => label.textContent)).toEqual([
    'pnpm dev',
    'build the docs',
    'check again',
  ])
  // What cannot be stopped alone has no button, and a timer that waits has no running time.
  expect(names()).toEqual(['停止 pnpm dev', '停止 build the docs'])
  expect(host.querySelector('.background-clock')).toBeNull()
})

it('asks once, and keeps the work until the list says it ended', async () => {
  let answer!: (taken: boolean) => void
  const onStop = vi.fn(() => new Promise<boolean>(resolve => (answer = resolve)))
  show({ work: [server], onStop })
  const busy = () => stops()[0]!.getAttribute('aria-busy') === 'true'
  act(() => stops()[0]!.click())
  expect(onStop).toHaveBeenCalledExactlyOnceWith('w1')
  expect(busy()).toBe(true)
  act(() => stops()[0]!.click())
  expect(onStop).toHaveBeenCalledOnce()
  // No answer: the same request can be made again.
  await act(async () => answer(false))
  expect(busy()).toBe(false)
  act(() => stops()[0]!.click())
  expect(onStop.mock.calls).toEqual([['w1'], ['w1']])
  await act(async () => answer(true))
  expect(busy()).toBe(true)
  expect(words()).toBe('pnpm dev')
  show({ work: [{ ...server, stopping: true }], onStop })
  expect(busy()).toBe(true)
  // The Harness said it goes on after all.
  show({ work: [server], onStop })
  expect(busy()).toBe(false)
  show({ work: undefined, onStop })
  expect(host.querySelector('.goal-strip-place')?.getAttribute('data-open')).not.toBe('true')
})

it('has no button on a device that may not stop a session', () => {
  show({ work: [server] })
  expect(words()).toBe('pnpm dev')
  expect(stops()).toEqual([])
})

it('marks the row of a session at rest, with the count in its name only', () => {
  const row = (task: Partial<TaskSummary>) => {
    act(() =>
      root.render(
        createElement(LocalSessionRow, {
          task: { id: 's', title: '会话', harnessId: 'codex', status: 'idle', updatedAt: '2027-01-01T08:00:00.000Z', ...task },
          approval: undefined,
          harnessLabel: 'Codex',
          project: undefined,
          inWaitingShelf: false,
          selected: false,
          unread: false,
          stopping: false,
          frozen: null,
          leaving: false,
          onSelect: () => {},
          menu: () => [],
        }),
      ),
    )
    const icon = host.querySelector('.session-background')
    return {
      icon: icon !== null,
      iconWords: icon?.textContent ?? '',
      name: host.querySelector('.session-item-main .sr-only')!.textContent!,
    }
  }
  const background = { tasks: 1, commands: 1 }
  const resting = row({ background })
  expect(resting).toMatchObject({ icon: true, iconWords: '' })
  expect(resting.name).toContain('后台 2 项')
  expect(row({ background, status: 'running' }).icon).toBe(false)
  expect(row({}).icon).toBe(false)
  expect(row({ background: { tasks: 0, commands: 0 } }).icon).toBe(false)
})
