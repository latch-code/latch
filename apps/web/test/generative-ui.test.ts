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
import { isFrameEvent, type FrameInput } from '../src/preview/types.ts'
import * as frames from '../src/preview/FileSandbox.tsx'
import { MessageContent } from '../src/MessageContent.tsx'
import { RoomAgentText } from '../src/agents/rooms/RoomMessageText.tsx'
import { pageApi } from '../src/core/api.ts'
import * as viewport from '../src/preview/viewportGate.ts'
import { secureSurfaceOpen } from '../src/plugin-pages/secureCover.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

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
  vi.restoreAllMocks()
  api.mockReset()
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

  it('requires visible confirmation for send-prompt, fills draft for fill-prompt, and blocks secret-like form input', async () => {
    const fillPrompt = vi.fn()
    const sendPrompt = vi.fn().mockResolvedValue(true)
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
    await act(async () => {
      confirmSend.click()
    })
    expect(sendPrompt).toHaveBeenCalledWith('Run full production rollout with verification')
    expect(host.querySelector('.genui-feedback')?.textContent).toMatch(/已发送|Sent/u)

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

  it('shows a restart notice instead of mounting a broken widget iframe when running on an older desktop shell', () => {
    const widgetDoc = {
      version: 1 as const,
      kind: 'widget' as const,
      title: '03 八步鼓机',
      summary: '8-step beat box',
      html: '<p>beats</p>',
    }
    const actions: GenerativeUiActions = {
      canWrite: true,
      canRunWidgetScripts: false,
      widgetShellNeedsRestart: true,
    }
    const { host } = mount(
      createElement(
        GenerativeUiActionContext.Provider,
        { value: actions },
        createElement(GenerativeUiCard, { document: widgetDoc, rawSource: JSON.stringify(widgetDoc) }),
      ),
    )
    expect(host.textContent).toContain('重启 Latch 桌面端')
    expect(host.querySelector('iframe')).toBeNull()
  })

  it('validates widget-download events strictly and rejects unsafe MIME types or path traversal', () => {
    expect(
      isFrameEvent({
        type: 'widget-download',
        filename: 'poster-01.png',
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      }),
    ).toBe(true)
    expect(
      isFrameEvent({
        type: 'widget-download',
        filename: '../evil.png',
        mimeType: 'image/png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      }),
    ).toBe(false)
    expect(
      isFrameEvent({
        type: 'widget-download',
        filename: 'run.html',
        mimeType: 'text/html',
        dataUrl: 'data:text/html,<script>alert(1)</script>',
      }),
    ).toBe(false)
    expect(
      isFrameEvent({
        type: 'widget-download',
        filename: 'mismatch.png',
        mimeType: 'image/png',
        dataUrl: 'https://evil.example/a.png',
      }),
    ).toBe(false)
  })
})

describe('Generative UI delivery and revision boundaries', () => {
  it('requires confirmation for matching button labels and never reports an unconfirmed request as sent', async () => {
    let resolve!: (ok: boolean) => void
    const sendPrompt = vi.fn(
      () =>
        new Promise<boolean>(done => {
          resolve = done
        }),
    )
    const actions: GenerativeUiActions = { canWrite: true, canRunWidgetScripts: false, sendPrompt }
    const doc: LatchUiDeclarativeDocument = {
      version: 1,
      kind: 'declarative',
      blocks: [{ type: 'actions', items: [{ id: 'continue', label: 'Continue', action: { type: 'send-prompt', prompt: 'Continue' } }] }],
    }
    const { host } = mount(
      createElement(GenerativeUiActionContext.Provider, { value: actions }, createElement(DeclarativeRenderer, { document: doc })),
    )
    act(() => host.querySelector('button')!.click())
    expect(sendPrompt).not.toHaveBeenCalled()
    const send = host.querySelector<HTMLButtonElement>('.genui-confirm-strip[data-secure] button')!
    act(() => {
      send.click()
      send.click()
    })
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.genui-feedback')).toBeNull()
    await act(async () => resolve(false))
    expect(host.querySelector('.genui-feedback')?.textContent).toMatch(/发送状态|delivery status/u)
    expect(host.querySelector('.genui-confirm-strip')).toBeNull()
  })

  it('only exempts the canvas’s own non-secure dialog', () => {
    const own = document.createElement('dialog')
    own.className = 'genui-modal'
    own.open = true
    const frame = document.createElement('div')
    own.append(frame)
    const other = document.createElement('dialog')
    other.open = true
    for (const d of [own, other]) Object.defineProperty(d, 'getClientRects', { value: () => [new DOMRect()] })
    const root = { querySelectorAll: () => [own] }
    expect(secureSurfaceOpen(root, frame)).toBe(false)
    expect(secureSurfaceOpen({ querySelectorAll: () => [own, other] }, frame)).toBe(true)
    own.dataset.secure = ''
    expect(secureSurfaceOpen(root, frame)).toBe(true)
  })

  it('keeps a stable revision when older Markdown history loads or remounts', () => {
    const render = (ids: string[]) =>
      createElement(
        GenerativeUiStageProvider,
        null,
        ...ids.map(id =>
          createElement(MessageContent, {
            key: id,
            messageId: id,
            messageAt: `2026-01-0${id}T00:00:00Z`,
            text: [
              'before',
              '',
              '```latch-ui',
              JSON.stringify({ id: 'demo', title: 'rev ' + id, blocks: [{ type: 'text', text: 'Body' }] }),
              '```',
            ].join('\n'),
          }),
        ),
        createElement(GenerativeUiStage, { key: 'stage' }),
      )
    const { host, root } = mount(render(['2']))
    act(() => host.querySelector<HTMLButtonElement>('.genui-pin-btn')!.click())
    act(() => root.render(render(['1', '2'])))
    expect(host.querySelector('[data-genui-stage]')?.textContent).toContain('rev 2')
    act(() => root.render(render(['1'])))
    act(() => root.render(render(['1', '2'])))
    expect(host.querySelectorAll('.genui-version-pill')).toHaveLength(2)
    expect(host.querySelector('.genui-version-pill[aria-pressed=true]')?.textContent).toBe('v2')
  })

  it('starts another conversation with nothing pinned, in the tree that is there', () => {
    const doc = (title: string): LatchUiDeclarativeDocument => ({
      version: 1,
      kind: 'declarative',
      id: 'panel',
      title,
      blocks: [{ type: 'text', text: title }],
    })
    const [kept, left, next] = [doc('一直在屏上'), doc('上一个会话'), doc('下一个会话')]
    const render = (scope: string, cards: Array<[string, LatchUiDeclarativeDocument]>) =>
      createElement(GenerativeUiStageProvider, {
        scope,
        children: [
          createElement('textarea', { key: 'input' }),
          ...cards.map(([key, document]) => createElement(GenerativeUiCard, { key, revisionId: key, document })),
          createElement(GenerativeUiStage, { key: 'stage' }),
        ],
      })
    const stage = () => mounted.host.querySelector('[data-genui-stage]')
    const pin = (index: number) => act(() => mounted.host.querySelectorAll<HTMLButtonElement>('.genui-pin-btn')[index]!.click())
    const mounted = mount(
      render('starting', [
        ['kept', kept],
        ['left', left],
      ]),
    )
    pin(1)
    expect(stage()?.textContent).toContain('上一个会话')
    const input = mounted.host.querySelector('textarea')
    act(() =>
      mounted.root.render(
        render('s1', [
          ['kept', kept],
          ['next', next],
        ]),
      ),
    )
    // The input is the same element, what was pinned is not carried over, and the versions are this conversation's own.
    expect(mounted.host.querySelector('textarea')).toBe(input)
    expect(stage()).toBeNull()
    pin(1)
    expect(stage()?.textContent).toContain('下一个会话')
    expect(mounted.host.querySelectorAll('.genui-version-pill')).toHaveLength(2)
  })

  it('fetches tool cards only near the room viewport and cancels obsolete loads', async () => {
    const seen = vi.spyOn(viewport, 'useSeen').mockReturnValue(false)
    const load = api.mockResolvedValue({ cards: [{ messageId: 'tool1', document: calculatorDoc }] })
    const message = (id: string) =>
      createElement(RoomAgentText, {
        key: id,
        roomId: 'r1',
        messageId: id,
        messageAt: '2026-12-01T00:00:00Z',
        text: 'Results',
        agents: [],
        hasUi: true,
      })
    const { host, root } = mount(message('m1'))
    expect(load).not.toHaveBeenCalled()
    seen.mockReturnValue(true)
    await act(async () => root.render(message('m2')))
    expect(load).toHaveBeenCalledWith('agent-rooms/r1/messages/m2/ui', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(host.querySelector('.genui-card')?.textContent).toContain(calculatorDoc.title!)
    act(() => root.render(null))
    expect(load.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  })
})

describe('MCP view lifetimes', () => {
  const card = (canRunWidgetScripts: boolean) =>
    createElement(
      GenerativeUiActionContext.Provider,
      { value: { sessionId: 's1', canWrite: true, canRunWidgetScripts } },
      createElement(GenerativeUiCard, {
        mcpApp: {
          viewId: 'view1',
          serverId: 'server1',
          serverName: 'Preview',
          toolName: 'chart',
          resourceUri: 'ui://preview/chart',
        },
      }),
    )

  it('does not evict live widgets for a late resource after unmount or an unopened static preview', async () => {
    vi.spyOn(viewport, 'useSeen').mockReturnValue(true)
    let resolve!: (value: { html: string }) => void
    const load = api
      .mockReturnValueOnce(
        new Promise(done => {
          resolve = done
        }),
      )
      .mockResolvedValueOnce({ html: '<p>ready</p>' })
    for (const id of ['s1', 's2', 's3', 's4']) activateWidgetSlot(id)
    const first = mount(card(true))
    act(() => first.host.querySelector<HTMLButtonElement>('.genui-widget-gate button')!.click())
    expect(load).toHaveBeenCalledTimes(1)
    act(() => first.root.render(null))
    expect(load.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    await act(async () => resolve({ html: '<p>late</p>' }))
    expect(isWidgetSlotActive('s1')).toBe(true)

    const second = mount(card(false))
    await act(async () => second.host.querySelector<HTMLButtonElement>('.genui-widget-gate button')!.click())
    expect(second.host.textContent).toMatch(/静态|Static preview/u)
    expect(second.host.querySelector('iframe')).toBeNull()
    expect(isWidgetSlotActive('s1')).toBe(true)
  })

  it('does not deliver an old UI tool response to a replacement frame reusing the same request ID', async () => {
    vi.spyOn(viewport, 'useSeen').mockReturnValue(true)
    let frame!: FrameInput
    vi.spyOn(frames, 'FileSandbox').mockImplementation(props => {
      frame = props
      return createElement('div')
    })
    let resolve!: (value: { text: string }) => void
    const load = api
      .mockResolvedValueOnce({ html: '<p>ready</p>' })
      .mockReturnValueOnce(
        new Promise(done => {
          resolve = done
        }),
      )
      .mockResolvedValueOnce({ text: 'current' })
    const { host } = mount(card(true))
    await act(async () => host.querySelector<HTMLButtonElement>('.genui-widget-gate button')!.click())
    const send = () =>
      frame.onMessage!({ type: 'mcp-call', id: 'm1', tool: 'read', argsJson: '{}' }, { versionKey: frame.versionKey, data: frame.data })
    const old = vi.fn()
    const current = vi.fn()
    frame.onChannel!(old)
    send()
    expect(load).toHaveBeenCalledTimes(2)
    frame.onChannel!(undefined)
    frame.onChannel!(current)
    await act(async () => resolve({ text: 'obsolete' }))
    expect(current).not.toHaveBeenCalled()
    await act(async () => send())
    expect(current).toHaveBeenCalledExactlyOnceWith({ type: 'mcp-result', id: 'm1', text: 'current' })
  })
})
