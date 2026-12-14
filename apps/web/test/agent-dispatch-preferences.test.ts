// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { DispatchCatalog, DispatchPreferences } from '@latch-code/protocol'
import { DispatchPreferencesSetting, dispatchPreferenceProblem } from '../src/agents/DispatchPreferencesSetting.tsx'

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
    expect(find('派发确认')?.value).toBe('smart')
    expect(find('执行配置')?.value).toBe('code')
    expect(find('自动交回')?.value).toBe('summary-and-evidence')
    expect(find('Harness')).toBeUndefined()
    change('派发确认', 'defaults')
    change('执行配置', 'custom')
    change('模型', 'model')
    change('思考强度', 'high')
    change('权限档位', 'ask')
    change('工作树', 'current')
    change('自动交回', 'none')
    const settings = { mode: 'defaults', worktree: false, returnScope: 'none' }
    expect(value).toEqual({ ...settings, profile: { harnessId: 'standard', modelId: 'model', effort: 'high', permission: 'ask' } })
    expect(dispatchPreferenceProblem(catalog, value)).toBeUndefined()
    catalog.harnesses = []
    render()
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
