// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Opening } from '../src/agents/AgentChat.tsx'
import { OpeningReach, OpeningSteps } from '../src/agents/OpeningFirstDay.tsx'
import { firstSteps, neverSpokenTo, reachRows, type FirstStep } from '../src/agents/opening.ts'
import { setLocale } from '../src/core/i18n.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { fakeHostApi } from './host-api.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('under a new Agent’s opening', () => {
  let root: Root | undefined
  let host: HTMLElement | undefined

  const mount = (element: ReactElement) => {
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => {
      root!.render(element)
    })
    return host
  }
  const press = (element: Element | null | undefined) => {
    if (!(element instanceof HTMLElement)) throw new Error('nothing to press')
    act(() => {
      element.click()
    })
  }

  afterEach(() => {
    act(() => {
      root?.unmount()
    })
    root = undefined
    host?.remove()
    host = undefined
    setLocale('zh-CN')
  })

  describe('它会这样来找你', () => {
    const rows = () => reachRows({ canAutomate: true, canDispatchCode: true })
    const shown = (container: HTMLElement) =>
      [...container.querySelectorAll<HTMLElement>('[data-reach]')].map(row => [row.dataset.reach, row.querySelector('dt')?.textContent])

    it('shows a short row per kind of news, under a title that folds', () => {
      const container = mount(createElement(OpeningReach, { rows: rows(), folded: false }))
      const title = container.querySelector('button')!
      expect(title.textContent).toBe('它会这样来找你')
      expect(title.getAttribute('aria-expanded')).toBe('true')
      expect(shown(container)).toEqual([
        ['decide', '需要你时'],
        ['schedule', '按时间自动开始时'],
        ['returned', '派的活做完时'],
      ])
      expect(container.querySelector('[data-reach="decide"] dd')?.textContent).toContain('「需要你」')
      // Words only: one button, the title.
      expect(container.querySelectorAll('button')).toHaveLength(1)
    })

    it('is one line on a phone until its title is pressed', () => {
      const container = mount(createElement(OpeningReach, { rows: rows(), folded: true }))
      const title = container.querySelector('button')!
      expect(title.getAttribute('aria-expanded')).toBe('false')
      expect(shown(container)).toEqual([])
      press(title)
      expect(title.getAttribute('aria-expanded')).toBe('true')
      expect(shown(container)).toHaveLength(3)
    })
  })

  describe('上手三步', () => {
    const view = (steps: FirstStep[], disabled = false) => {
      const onStep = vi.fn<(id: FirstStep['id']) => void>()
      const onHide = vi.fn<() => void>()
      const container = mount(createElement(OpeningSteps, { steps, disabled, onStep, onHide }))
      const step = (id: FirstStep['id']) => container.querySelector<HTMLElement>(`[data-step="${id}"]`)
      const listed = () => [...container.querySelectorAll<HTMLElement>('[data-step]')]
      return { container, onStep, onHide, step, listed }
    }

    it('lists the steps in order, each a quiet button that only leads to its place', () => {
      const { container, onStep, onHide, step, listed } = view(firstSteps({ canConnect: true, canSchedule: true, scheduled: false }))
      const group = container.querySelector('[data-opening-steps]')!
      expect(group.getAttribute('role')).toBe('group')
      expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toBe('上手三步')
      expect(listed().map(item => item.dataset.step)).toEqual(['connect', 'schedule', 'first-task'])
      expect(listed().map(item => item.querySelector('.agent-opening-step-label')?.textContent)).toEqual([
        '连上飞书或别的聊天工具',
        '选好它什么时候自动开始',
        '交给它第一件事',
      ])
      // Nothing is done yet: each mark is its number.
      expect(listed().map(item => item.querySelector('.agent-opening-step-mark')?.textContent)).toEqual(['1', '2', '3'])
      expect(container.querySelector('[data-done]')).toBeNull()
      expect(container.textContent).not.toContain('已完成')
      // No primary action here: the one on this screen is the input's own.
      expect(container.querySelector('[data-variant="primary"]')).toBeNull()

      for (const id of ['connect', 'schedule', 'first-task'] as const) press(step(id))
      expect(onStep.mock.calls.map(call => call[0])).toEqual(['connect', 'schedule', 'first-task'])
      expect(onHide).not.toHaveBeenCalled()
    })

    it('marks a step done from what the snapshot says, in words as well as the mark', () => {
      const { step, listed } = view(firstSteps({ canConnect: true, canSchedule: true, scheduled: true }))
      expect(listed().map(item => item.hasAttribute('data-done'))).toEqual([false, true, false])
      expect(step('schedule')?.querySelector('.agent-opening-step-state')?.textContent).toBe('已完成')
      expect(step('schedule')?.querySelector('.agent-opening-step-mark')?.textContent).toBe('')
      expect(step('schedule')?.querySelector('.agent-opening-step-mark svg')).not.toBeNull()
      // The step without a state keeps its number, and the last one waits for the first message.
      expect(step('connect')?.querySelector('.agent-opening-step-mark')?.textContent).toBe('1')
      expect(step('first-task')?.querySelector('.agent-opening-step-state')).toBeNull()
    })

    it('goes with 收起, and names as many steps as it has', () => {
      const { container, onHide, onStep } = view(firstSteps({ canConnect: false, canSchedule: false, scheduled: false }))
      const group = container.querySelector('[data-opening-steps]')!
      expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toBe('上手第一步')
      press([...container.querySelectorAll('button')].find(item => item.textContent === '收起'))
      expect(onHide).toHaveBeenCalledTimes(1)
      expect(onStep).not.toHaveBeenCalled()
    })

    it('holds only the step that writes while this device cannot send', () => {
      const { onStep, step } = view(firstSteps({ canConnect: true, canSchedule: true, scheduled: false }), true)
      expect(step('first-task')?.getAttribute('aria-disabled')).toBe('true')
      expect(step('connect')?.getAttribute('aria-disabled')).toBeNull()
      press(step('first-task'))
      expect(onStep).not.toHaveBeenCalled()
      press(step('connect'))
      expect(onStep.mock.calls.map(call => call[0])).toEqual(['connect'])
    })

    it('reads in English', () => {
      setLocale('en')
      const { container, step } = view(firstSteps({ canConnect: true, canSchedule: true, scheduled: true }))
      const group = container.querySelector('[data-opening-steps]')!
      expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toBe('Three steps to get going')
      expect(step('schedule')?.textContent).toBe('Choose when it starts by itselfDone')
      expect(container.textContent).not.toMatch(/\p{Script=Han}/u)
    })
  })
})

describe('where the 上手 steps stand', () => {
  const agent = {
    id: 'agt_1',
    name: '晨报',
    description: '每天早上整理进展',
    harnessId: 'standard',
    mode: 'agent',
    avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
    revision: 1,
    skillCount: 0,
    memoryCount: 0,
    sessionCount: 0,
    available: true,
    canAutomate: true,
  }
  const page = ({
    afterResult = false,
    chat = { state: 'empty' } as object,
    ...extra
  }: { afterResult?: boolean; chat?: object } & Record<string, unknown> = {}) => {
    const catalog = { features: { singleAgentChat: true, automations: true }, harnesses: [], providers: [], workspaces: [] }
    const shell = {
      api: fakeHostApi(),
      snapshot: {
        tasks: [],
        approvals: [],
        automations: [],
        customAgents: [{ ...agent, ...extra }],
        agentChats: { agt_1: chat },
        device: { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] },
        catalog,
      },
      catalog,
      access: { scopes: new Set(['view', 'run', 'admin']), admin: true },
      canBrowseMarketplace: true,
      connection: 'connected',
    } as unknown as ShellState
    const props = { shell, owner: 'agt_1', name: '晨报', draft: '', afterResult, disabled: false, onFill: () => {}, onWrite: () => {} }
    const view = document.createElement('div')
    view.innerHTML = renderToStaticMarkup(createElement(Opening, props))
    return view
  }

  it('is in the open, under the suggestions, for an Agent nobody has talked with', () => {
    const view = page()
    const steps = view.querySelector('.agent-opening-turn > [data-opening-steps]')
    expect([...steps!.querySelectorAll<HTMLElement>('[data-step]')].map(item => item.dataset.step)).toEqual([
      'connect',
      'schedule',
      'first-task',
    ])
    expect(steps!.previousElementSibling?.classList.contains('agent-opening-actions')).toBe(true)
    expect(view.querySelectorAll('[data-opening-steps]')).toHaveLength(1)
    // The rest still waits behind its closed title.
    expect(view.querySelector('.agent-opening-more button')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('goes back behind 更多建议与设置 once there has been a conversation, now or before', () => {
    for (const [why, view] of [
      ['a session of its own', page({ sessionCount: 2 })],
      ['a chat before this one', page({ chat: { state: 'empty', history: ['old'] } })],
      ['a skill it has used', page({ hasSkillUses: true })],
      ['suggestions under a result', page({ afterResult: true })],
    ] as const)
      expect(view.querySelector('[data-opening-steps]'), why).toBeNull()
  })

  it('reads 「never spoken to」 from the snapshot alone, and only when it is sure', () => {
    const summary = { sessionCount: 0, hasSkillUses: undefined } as never
    expect(neverSpokenTo(summary, { state: 'empty' })).toBe(true)
    expect(neverSpokenTo(undefined, { state: 'empty' })).toBe(false)
    expect(neverSpokenTo(summary, undefined)).toBe(false)
    expect(neverSpokenTo(summary, { state: 'starting' } as never)).toBe(false)
    expect(neverSpokenTo(summary, { state: 'ready', sessionId: 's1' } as never)).toBe(false)
  })
})
