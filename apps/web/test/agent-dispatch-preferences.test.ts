// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { DispatchCatalog, DispatchPreferences, DispatchReview } from '@latch-code/protocol'
import { DispatchPreferencesSetting, dispatchPreferenceProblem } from '../src/agents/DispatchPreferencesSetting.tsx'
import { canConfirmDispatch, DispatchReviewFields, initialDispatchSelection } from '../src/composer/DispatchReviewFields.tsx'

it('customizes future dispatches and lets the owner recover from a missing Harness without losing other choices', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const catalog: DispatchCatalog = {
    defaultHarnessId: 'standard',
    harnesses: [
      {
        id: 'standard',
        label: 'Latch',
        models: [{ id: 'model', label: 'Model', efforts: [{ id: 'high', label: 'High' }] }],
        permissions: [{ id: 'ask', label: 'Ask' }],
      },
    ],
  }
  let value: DispatchPreferences | undefined
  const render = () =>
    act(() => {
      root.render(
        createElement(DispatchPreferencesSetting, {
          value,
          options: { catalog, retry: vi.fn() },
          disabled: false,
          onChange: next => {
            value = next
          },
        }),
      )
    })
  const find = (label: string) =>
    [...container.querySelectorAll('label')]
      .find(item => item.querySelector('.ui-field-label')?.textContent === label)
      ?.querySelector('select')
  const level = () => container.querySelector('[role="radiogroup"] [role="radio"][aria-checked="true"] .ui-choice-title')?.textContent
  const descriptions = () => [...container.querySelectorAll('.ui-choice-description')].map(node => node.textContent)
  const pickLevel = (title: string) => {
    const radio = [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(
      item => item.querySelector('.ui-choice-title')?.textContent === title,
    )!
    act(() => radio.click())
    render()
  }
  const moreToggle = () => container.querySelector<HTMLButtonElement>('.agent-dispatch-more > .ui-fold-header')!
  const change = (label: string, option: string) => {
    const select = find(label)!
    expect(select.disabled).toBe(false)
    act(() => {
      select.value = option
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    render()
  }
  try {
    render()
    expect(container.querySelector('[role="radiogroup"]')?.getAttribute('aria-label')).toBe('放手程度')
    expect(level()).toBe('熟活直接做')
    expect(descriptions()).toHaveLength(1)
    expect(container.querySelector('.agent-dispatch-actions')).toBeNull()
    expect(moreToggle().getAttribute('aria-expanded')).toBe('false')
    pickLevel('放手做')
    expect(level()).toBe('放手做')
    expect(descriptions()).toHaveLength(1)
    act(() => moreToggle().click())
    expect(moreToggle().getAttribute('aria-expanded')).toBe('true')
    expect(find('执行配置')?.value).toBe('code')
    expect(find('自动交回')?.value).toBe('summary-and-evidence')
    expect(find('Harness')).toBeUndefined()
    change('执行配置', 'custom')
    change('模型', 'model')
    change('思考强度', 'high')
    change('权限档位', 'ask')
    change('工作树', 'current')
    change('自动交回', 'none')
    const settings = { mode: 'defaults', worktree: false, returnScope: 'none' }
    expect(value).toEqual({ ...settings, profile: { harnessId: 'standard', modelId: 'model', effort: 'high', permission: 'ask' } })
    expect(dispatchPreferenceProblem(catalog, value)).toBeUndefined()
    // Folding the defaults closed and then making the saved profile invalid re-opens the fold for recovery.
    act(() => moreToggle().click())
    expect(moreToggle().getAttribute('aria-expanded')).toBe('false')
    catalog.harnesses = []
    render()
    expect(moreToggle().getAttribute('aria-expanded')).toBe('true')
    expect(dispatchPreferenceProblem(catalog, value)).toBeTruthy()
    change('执行配置', 'code')
    expect(value).toEqual(settings)
    expect(dispatchPreferenceProblem(catalog, value)).toBeUndefined()
  } finally {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

function mountReview(review: DispatchReview) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  let selection = initialDispatchSelection(review)
  const render = () =>
    root.render(
      createElement(DispatchReviewFields, {
        review,
        selection,
        disabled: false,
        onChange: next => {
          selection = next
          render()
        },
      }),
    )
  act(render)
  return {
    container,
    get selection() {
      return selection
    },
    click: (selector: string) => act(() => container.querySelector<HTMLElement>(selector)!.click()),
    unmount() {
      act(() => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    },
  }
}

it('requires fresh consent after any change to a plan, even when reverting to the original settings', () => {
  const review: DispatchReview = {
    catalog: {
      defaultHarnessId: 'standard',
      harnesses: [{ id: 'standard', label: 'Latch', models: [{ id: 'model', label: 'Model' }], permissions: [] }],
    },
    tasks: ['one', 'two'].map((id, index) => ({
      id,
      project: 'Payments',
      goal: id,
      worktree: true,
      worktreeSupported: true,
      returnScope: 'summary',
      roles: [{ id: 'lead', name: 'Lead', profile: { harnessId: 'standard' } }],
      ...(index ? { after: ['one'] } : {}),
    })),
    canRemember: false,
    allowAdditions: true,
  }
  const view = mountReview(review)
  const { container, click } = view
  const additions = () => container.querySelector<HTMLInputElement>('.dispatch-additions input')!
  const model = (id: string) =>
    act(() => {
      const field = container.querySelector<HTMLSelectElement>('select[aria-label="模型"]')!
      field.value = id
      field.dispatchEvent(new Event('change', { bubbles: true }))
    })
  try {
    expect(additions().checked).toBe(false)
    act(() => additions().click())
    expect(view.selection.allowAdditions).toBe(true)
    expect(container.querySelector('select')).toBeNull()
    click('.dispatch-settings')
    expect(view.selection.allowAdditions).toBe(true)
    model('model')
    expect(view.selection.allowAdditions).toBeUndefined()
    expect(additions().disabled).toBe(true)
    model('')
    expect(additions().checked).toBe(false)
    act(() => additions().click())
    expect(view.selection.allowAdditions).toBe(true)
    click('.dispatch-flags input')
    expect(view.selection.allowAdditions).toBeUndefined()
    expect(additions().disabled).toBe(true)
    click('.dispatch-flags input')
    expect(additions().checked).toBe(false)
    act(() => additions().click())
    click('.dispatch-task-intro input')
    expect(view.selection.allowAdditions).toBeUndefined()
    expect(view.selection.excluded).toEqual(['one', 'two'])
    expect(container.querySelector('[role="status"]')?.textContent).toContain('已一并取消 1 项后续任务')
    expect(container.querySelectorAll<HTMLInputElement>('.dispatch-task-intro input')[1]!.disabled).toBe(true)
  } finally {
    view.unmount()
  }
})

it('pages large plans, keeping offscreen permissions, dependencies and keyboard focus tied to the full decision', () => {
  const review: DispatchReview = {
    catalog: {
      defaultHarnessId: 'one',
      harnesses: [{ id: 'one', label: 'Latch', models: [], permissions: [{ id: 'rule', label: 'Edit' }] }],
    },
    consultations: Array.from({ length: 103 }, (_, i) => ({
      id: `peer-${i}`,
      agentId: `agent-${i}`,
      name: `Agent ${i}`,
      question: `Question ${i}`,
      mode: i === 102 ? 'own-permissions' : 'text-only',
    })),
    tasks: Array.from({ length: 115 }, (_, i) => ({
      id: `code-${i}`,
      project: 'Payments',
      goal: `Review ${i}`,
      worktree: i !== 114,
      worktreeSupported: true,
      returnScope: 'summary',
      roles: [{ id: 'lead', name: 'Lead', profile: { harnessId: 'one', ...(i === 114 ? { permission: 'rule' as const } : {}) } }],
      ...(i > 0 ? { after: [`code-${i - 1}`] } : {}),
    })),
    canRemember: false,
  }
  const view = mountReview(review)
  const { container, click } = view
  const peers = () => container.querySelectorAll<HTMLInputElement>('.dispatch-consultation input')
  const tasks = () => container.querySelectorAll<HTMLInputElement>('.dispatch-task-intro input')
  try {
    expect(peers()).toHaveLength(20)
    expect(tasks()).toHaveLength(20)
    expect(container.textContent).toContain('还有 178 项已勾选，尚未展开')
    expect(container.textContent).toContain('1 位可按自己的权限使用工具')
    expect(container.textContent).toContain('1 项直接在项目目录执行')
    expect(container.textContent).toContain('1 项允许常规编辑')
    expect(view.selection.consulted).toHaveLength(103)
    expect(view.selection.tasks).toHaveLength(115)
    expect(canConfirmDispatch(review, view.selection)).toBe(true)
    click('.dispatch-page button')
    expect(peers()).toHaveLength(40)
    expect(document.activeElement).toBe(peers()[20])
    expect(document.getElementById(peers()[20]!.getAttribute('aria-describedby')!)?.textContent).toContain('Question 20')
    click('.dispatch-page button:last-child')
    expect(peers()).toHaveLength(103)
    expect(document.activeElement).toBe(peers()[40])
    act(() => peers()[102]!.click())
    expect(view.selection.consulted).toHaveLength(102)
    click('.dispatch-task-intro input')
    expect(view.selection.excluded).toHaveLength(116)
    expect(container.textContent).toContain('已一并取消 114 项后续任务')
    expect(container.textContent).not.toContain('尚未展开')
    click('.dispatch-page button:last-child')
    expect(tasks()).toHaveLength(115)
    expect(document.activeElement).toBe(tasks()[20]!.closest('.dispatch-task'))
    expect(tasks()[114]!.disabled).toBe(true)
    expect(canConfirmDispatch(review, view.selection)).toBe(true)
  } finally {
    view.unmount()
  }
})
