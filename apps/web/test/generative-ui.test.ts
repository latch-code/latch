// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LatchUiDeclarativeDocument, Message, TaskDetail } from '@latch-code/protocol'
import { isUiRow, turnBlocks, turnsOf } from '../src/conversation.ts'
import { transcriptMarkdown } from '../src/exportMarkdown.ts'
import { GenerativeUiActionContext, type GenerativeUiActions } from '../src/generative-ui/actionContext.tsx'
import { DeclarativeRenderer } from '../src/generative-ui/DeclarativeRenderer.tsx'
import { GenerativeUiCard, GenerativeUiFence } from '../src/generative-ui/GenerativeUiCard.tsx'
import { GenerativeUiStage } from '../src/generative-ui/GenerativeUiStage.tsx'
import { GenerativeUiStageProvider } from '../src/generative-ui/stageContext.tsx'
import { activateWidgetSlot, clearWidgetPool, isWidgetSlotActive } from '../src/generative-ui/widgetPool.ts'
import { MessageContent } from '../src/MessageContent.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

function mount(node: ReactNode) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => {
    root.render(node)
  })
  mounted.push({ root, host })
  return { root, host }
}

afterEach(() => {
  for (const item of mounted.splice(0).reverse()) {
    act(() => {
      item.root.unmount()
    })
    item.host.remove()
  }
  clearWidgetPool()
})

const calculatorDoc: LatchUiDeclarativeDocument = {
  version: 1,
  kind: 'declarative',
  title: 'Latency Estimator',
  state: { rate: 10, burst: false },
  blocks: [
    {
      type: 'controls',
      items: [
        { type: 'slider', bind: 'rate', label: 'Rate', min: 1, max: 100, step: 1, unit: 'req/s' },
        { type: 'switch', bind: 'burst', label: 'Burst mode' },
      ],
    },
    {
      type: 'metrics',
      items: [
        { label: 'Hourly', value: '{{ fmt(rate * 3600) }}' },
        { label: 'Mode', value: '{{ burst ? "Burst" : "Steady" }}' },
      ],
    },
    {
      type: 'progress',
      items: [{ label: 'Capacity', value: 10, valueExpr: 'rate', max: 100 }],
    },
    {
      type: 'callout',
      when: 'burst == true',
      tone: 'warn',
      text: 'Burst warning enabled',
    },
  ],
}

describe('DeclarativeRenderer reactive state and streaming reconciliation', () => {
  it('updates computed templates and conditional blocks live when user adjusts controls, and preserves user edits across streaming updates', () => {
    const { root, host } = mount(createElement(DeclarativeRenderer, { document: calculatorDoc }))
    expect(host.textContent).toContain('36,000')
    expect(host.textContent).toContain('Steady')
    expect(host.textContent).not.toContain('Burst warning enabled')

    const slider = host.querySelector('input[type="range"]') as HTMLInputElement
    expect(slider).toBeTruthy()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(slider, '50')
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      slider.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).toContain('180,000')

    // Simulate a streaming update appending a new block while repeating the original default state (`rate: 10`).
    const streamedNext: LatchUiDeclarativeDocument = {
      ...calculatorDoc,
      state: { rate: 10, burst: false, addedKey: 7 },
      blocks: [...calculatorDoc.blocks, { type: 'text', text: 'Appended {{ addedKey }}' }],
    }
    act(() => {
      root.render(createElement(DeclarativeRenderer, { document: streamedNext }))
    })
    // User's slider edit (50 -> 180,000) must survive while the newly streamed default key merges in.
    expect(host.textContent).toContain('180,000')
    expect(host.textContent).toContain('Appended 7')
  })

  it('sorts and filters table rows', () => {
    const doc: LatchUiDeclarativeDocument = {
      version: 1,
      kind: 'declarative',
      title: 'Services',
      blocks: [
        {
          type: 'table',
          searchable: true,
          columns: [
            { key: 'name', label: 'Name' },
            { key: 'ms', label: 'Latency', numeric: true },
          ],
          rows: [
            { name: 'beta', ms: 240 },
            { name: 'alpha', ms: 80 },
            { name: 'gamma', ms: 120 },
          ],
        },
      ],
    }
    const { host } = mount(createElement(DeclarativeRenderer, { document: doc }))
    const sortButtons = host.querySelectorAll('button.genui-sort-btn')
    expect(sortButtons.length).toBe(2)

    // Click Latency sort -> ascending (80, 120, 240)
    act(() => {
      ;(sortButtons[1] as HTMLButtonElement).click()
    })
    const cellsAsc = [...host.querySelectorAll('tbody tr td:first-child')].map(el => el.textContent)
    expect(cellsAsc).toEqual(['alpha', 'gamma', 'beta'])

    // Filter to gamma
    const search = host.querySelector('input[type="search"]') as HTMLInputElement
    expect(search).toBeTruthy()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(search, 'gam')
      search.dispatchEvent(new Event('input', { bubbles: true }))
      search.dispatchEvent(new Event('change', { bubbles: true }))
    })
    const filtered = [...host.querySelectorAll('tbody tr td:first-child')].map(el => el.textContent)
    expect(filtered).toEqual(['gamma'])
  })

  it('requires visible confirmation for send-prompt, fills draft for fill-prompt, and blocks secret-like form input', () => {
    const fillPrompt = vi.fn()
    const sendPrompt = vi.fn()
    const actions: GenerativeUiActions = { canWrite: true, canRunWidgetScripts: false, fillPrompt, sendPrompt }
    const doc: LatchUiDeclarativeDocument = {
      version: 1,
      kind: 'declarative',
      title: 'Actions & Form',
      blocks: [
        {
          type: 'actions',
          items: [
            { id: 'draft', label: 'Fill draft', action: { type: 'fill-prompt', prompt: 'Check module A' } },
            {
              id: 'run',
              label: 'Deploy',
              variant: 'primary',
              action: { type: 'send-prompt', prompt: 'Run full production rollout with verification' },
            },
          ],
        },
        {
          type: 'form',
          id: 'cfg',
          title: 'Quick config',
          submitLabel: 'Apply',
          fields: [{ id: 'note', label: 'Note', type: 'text', required: true }],
        },
      ],
    }
    const { host } = mount(
      createElement(GenerativeUiActionContext.Provider, { value: actions }, createElement(DeclarativeRenderer, { document: doc })),
    )

    const buttons = [...host.querySelectorAll('button')]
    const draftBtn = buttons.find(b => b.textContent?.includes('Fill draft'))!
    const deployBtn = buttons.find(b => b.textContent?.includes('Deploy'))!

    act(() => {
      draftBtn.click()
    })
    expect(fillPrompt).toHaveBeenCalledWith('Check module A')

    // Clicking send-prompt whose prompt differs from button label must open confirmation strip first.
    act(() => {
      deployBtn.click()
    })
    expect(sendPrompt).not.toHaveBeenCalled()
    expect(host.querySelector('.genui-confirm-strip')?.textContent).toContain('Run full production rollout with verification')

    const confirmSend = [...host.querySelectorAll('.genui-confirm-actions button')][0] as HTMLButtonElement
    act(() => {
      confirmSend.click()
    })
    expect(sendPrompt).toHaveBeenCalledWith('Run full production rollout with verification')

    // Form blocks secret-looking tokens
    const input = host.querySelector('form input') as HTMLInputElement
    const form = host.querySelector('form') as HTMLFormElement
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, 'sk-1234567890abcdefghijklmnop')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(fillPrompt).toHaveBeenCalledTimes(1)
    expect(host.textContent).toMatch(/密钥|secrets/i)
  })
})

describe('GenerativeUiFence and MessageContent integration', () => {
  it('renders progressive partial latch-ui while streaming and switches cleanly when closed', () => {
    const partial =
      '{"title":"Live Build","blocks":[{"type":"metrics","items":[{"label":"Passed","value":"12"}]},{"type":"facts","items":[{"label":"St'
    const { root, host } = mount(createElement(GenerativeUiFence, { language: 'latch-ui', source: partial, closed: false }))
    expect(host.textContent).toContain('Live Build')
    expect(host.textContent).toContain('12')

    const complete = '{"title":"Live Build","blocks":[{"type":"metrics","items":[{"label":"Passed","value":"12"}]}]}'
    act(() => {
      root.render(createElement(GenerativeUiFence, { language: 'latch-ui', source: complete, closed: true }))
    })
    expect(host.textContent).toContain('Live Build')
    expect(host.querySelector('.genui-streaming-pill')).toBeNull()
  })

  it('intercepts latch-ui and latch-widget fences inside MessageContent with safe remote fallback for widgets', () => {
    const md = [
      'Before card.',
      '',
      '```latch-ui',
      '{"title":"Summary Card","blocks":[{"type":"text","text":"All green"}]}',
      '```',
      '',
      '```latch-widget',
      '{"title":"Mini Sim","summary":"Simulates wave","html":"<div>hello</div>"}',
      '```',
    ].join('\n')
    const { host } = mount(createElement(MessageContent, { text: md }))
    expect(host.textContent).toContain('Summary Card')
    expect(host.textContent).toContain('All green')
    expect(host.textContent).toContain('Mini Sim')
    expect(host.textContent).toContain('Simulates wave')
    // Default inert context has canRunWidgetScripts = false -> shows Mac-only notice, no script iframe mounted yet.
    expect(host.querySelector('iframe')).toBeNull()
  })
})

describe('widgetPool LRU cap and conversation/export integration', () => {
  it('caps active widget iframes at 4 and evicts the oldest slot', () => {
    for (const id of ['s1', 's2', 's3', 's4']) activateWidgetSlot(id)
    expect(['s1', 's2', 's3', 's4'].every(id => isWidgetSlotActive(id))).toBe(true)

    activateWidgetSlot('s5')
    expect(isWidgetSlotActive('s1')).toBe(false)
    expect(['s2', 's3', 's4', 's5'].every(id => isWidgetSlotActive(id))).toBe(true)
  })

  it('keeps ToolDetail.ui as a standalone TurnBlock and summarizes it in Markdown export', () => {
    const uiMsg: Message = {
      id: 'tool:1',
      role: 'tool',
      toolName: 'generative-ui:render_ui',
      state: 'completed',
      text: '已渲染交互视图「Latency Estimator」',
      tool: {
        kind: 'read',
        ui: calculatorDoc,
      },
    }
    expect(isUiRow(uiMsg)).toBe(true)
    const turns = turnsOf([{ id: 'u1', role: 'user', text: 'Estimate latency' }, uiMsg])
    const blocks = turnBlocks(turns[0]!)
    expect(blocks).toEqual([{ kind: 'ui', message: uiMsg }])

    const detail = {
      summary: { id: 's1', title: 'Test', mode: 'agent', status: 'idle', harnessId: 'standard', updatedAt: new Date().toISOString() },
      messages: [{ id: 'u1', role: 'user', text: 'Estimate latency' }, uiMsg],
      liveText: '',
    } as unknown as TaskDetail
    const md = transcriptMarkdown(detail)
    expect(md).toContain('Latency Estimator')
  })

  it('updates reactive chart values, table selectBind cross-filtering, diff block, and inline bold/code text', () => {
    const doc: LatchUiDeclarativeDocument = {
      version: 1,
      kind: 'declarative',
      title: 'Interactive Analyzer',
      state: { mult: 2, svc: 'auth' },
      blocks: [
        { type: 'controls', items: [{ type: 'slider', bind: 'mult', label: 'Scale', min: 1, max: 10, step: 1 }] },
        {
          type: 'chart',
          variant: 'bar-rows',
          title: 'Cost (x{{ mult }})',
          unit: 'ms',
          rows: [{ label: 'Edge', value: 20, valueExpr: 'mult * 15', detail: 'x{{ mult }}' }],
        },
        {
          type: 'table',
          selectBind: 'svc',
          selectKey: 'id',
          columns: [
            { key: 'id', label: 'Service' },
            { key: 'note', label: 'Note' },
          ],
          rows: [
            { id: 'auth', note: 'OK' },
            { id: 'billing', note: 'Slow (x{{ mult }})' },
          ],
        },
        { type: 'callout', when: 'svc == "billing"', tone: 'warn', text: 'Inspect **billing** in `src/billing.ts`' },
        { type: 'diff', path: 'src/billing.ts', oldText: 'const limit = 10', newText: 'const limit = 25' },
      ],
    }

    const { host } = mount(createElement(DeclarativeRenderer, { document: doc }))
    expect(host.textContent).toContain('Cost (x2)')
    expect(host.textContent).toContain('30 ms')
    expect(host.textContent).not.toContain('Inspect billing')
    expect(host.querySelector('.genui-diff-add-count')?.textContent).toBe('+1')
    expect(host.querySelector('.genui-diff-del-count')?.textContent).toBe('-1')

    // Drag slider 2 -> 6: chart figure updates 30 ms -> 90 ms without touching static diff block.
    const slider = host.querySelector('input[type="range"]') as HTMLInputElement
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(slider, '6')
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      slider.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(host.textContent).toContain('Cost (x6)')
    expect(host.textContent).toContain('90 ms')
    expect(host.textContent).toContain('Slow (x6)')

    // Click second table row ("billing") -> updates `svc` state and reveals conditional callout with inline bold/code.
    const rows = host.querySelectorAll('table.genui-table tbody tr')
    act(() => {
      ;(rows[1] as HTMLTableRowElement).click()
    })
    expect(host.querySelector('.genui-inline-strong')?.textContent).toBe('billing')
    expect(host.querySelector('.genui-inline-code')?.textContent).toBe('src/billing.ts')
  })

  it('docks a versioned card to Split Stage and live-advances v1 -> v2 when a newer card shares document.id', () => {
    const v1: LatchUiDeclarativeDocument = {
      version: 1,
      kind: 'declarative',
      id: 'perf-panel',
      title: 'Perf Report',
      blocks: [{ type: 'metrics', items: [{ label: 'p95', value: '120 ms' }] }],
    }
    const v2: LatchUiDeclarativeDocument = {
      version: 1,
      kind: 'declarative',
      id: 'perf-panel',
      title: 'Perf Report',
      blocks: [{ type: 'metrics', items: [{ label: 'p95', value: '48 ms' }] }],
    }

    const { root, host } = mount(
      createElement(
        GenerativeUiStageProvider,
        null,
        createElement(GenerativeUiCard, { key: 'c1', document: v1, rawSource: JSON.stringify(v1) }),
        createElement(GenerativeUiStage),
      ),
    )

    // Pin v1 into the Split Stage.
    const pinBtn = host.querySelector('.genui-pin-btn') as HTMLButtonElement
    expect(pinBtn).toBeTruthy()
    act(() => {
      pinBtn.click()
    })
    const stageEl = host.querySelector('[data-genui-stage]')
    expect(stageEl?.textContent).toContain('120 ms')

    // Mount a second card in a later turn with the same `document.id`: Split Stage auto-advances to v2!
    act(() => {
      root.render(
        createElement(
          GenerativeUiStageProvider,
          null,
          createElement(GenerativeUiCard, { key: 'c1', document: v1, rawSource: JSON.stringify(v1) }),
          createElement(GenerativeUiCard, { key: 'c2', document: v2, rawSource: JSON.stringify(v2) }),
          createElement(GenerativeUiStage),
        ),
      )
    })
    expect(host.querySelector('[data-genui-stage]')?.textContent).toContain('48 ms')
    const versionBtns = host.querySelectorAll('.genui-version-pill')
    expect(versionBtns.length).toBe(2)

    // Switch back to v1 via version pill.
    act(() => {
      ;(versionBtns[0] as HTMLButtonElement).click()
    })
    expect(host.querySelector('[data-genui-stage]')?.textContent).toContain('120 ms')
  })
})
