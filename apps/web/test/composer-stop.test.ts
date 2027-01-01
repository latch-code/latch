// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AgentMentions } from '../src/agents/AgentMentions.tsx'
import { Composer } from '../src/composer/Composer.tsx'

// happy-dom has no popover layout.
vi.mock('@latch-code/ui', async importOriginal => ({ ...(await importOriginal<typeof import('@latch-code/ui')>()), Suggest: () => null }))
const noop = () => {}

describe('the stop button', () => {
  it('stops on a press, a key or a click, but not on the second press of a double click that began on 发送', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const onCancel = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() =>
        root.render(
          createElement(Composer, {
            textareaRef: { current: null },
            variant: 'session',
            label: 'Continue',
            placeholder: 'Continue',
            draft: '',
            onDraft: noop,
            pending: null,
            sending: false,
            error: '',
            onRetry: noop,
            canSend: true,
            onSubmit: noop,
            sendKey: 'enter',
            coarse: false,
            controls: null,
            run: { cancel: 'idle', onCancel },
          }),
        ),
      )
      const stop = host.querySelector<HTMLButtonElement>('button[aria-label="停止"]')!
      act(() => {
        stop.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
      })
      expect(onCancel).not.toHaveBeenCalled()
      act(() => {
        stop.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      })
      expect(onCancel).toHaveBeenCalledTimes(1)
      // Enter or Space on the focused button clicks with no count.
      act(() => {
        stop.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
      })
      expect(onCancel).toHaveBeenCalledTimes(2)
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
})

describe('the notices over the composer', () => {
  const base = {
    textareaRef: { current: null },
    variant: 'session' as const,
    label: 'Continue',
    placeholder: 'Continue',
    draft: '',
    onDraft: noop,
    pending: null,
    sending: false,
    onRetry: noop,
    canSend: true,
    onSubmit: noop,
    sendKey: 'enter' as const,
    coarse: false,
    controls: null,
  }
  // Only what the composer reads of a private message that was not delivered.
  const refused = {
    source: 'session',
    canRun: true,
    targets: [],
    select: noop,
    takeDelivered: noop,
    online: true,
    abandon: noop,
    attempt: { state: 'failed', reason: '对方没有收到', request: { body: { text: '你好' } } },
  } as unknown as AgentMentions

  it('draws one notice as it always was, and a send failure with a private message result as one card, the failure first', () => {
    const alone = renderToStaticMarkup(createElement(Composer, { ...base, error: '没有发出去' }))
    expect(alone).toContain('没有发出去')
    expect(alone).not.toContain('composer-notices')
    const both = renderToStaticMarkup(createElement(Composer, { ...base, error: '没有发出去', agentMentions: refused }))
    const card = both.slice(both.indexOf('class="composer-notices"'))
    expect(both.match(/class="composer-notices"/g)).toHaveLength(1)
    expect(card.indexOf('没有发出去')).toBeGreaterThan(0)
    expect(card.indexOf('没有发出去')).toBeLessThan(card.indexOf('对方没有收到'))
    expect(card.match(/role="alert"/g)).toHaveLength(2)
  })

  it('offers an explicit close button on settled composer and peer errors', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const onDismissError = vi.fn()
    const abandonPeer = vi.fn()
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() =>
        root.render(
          createElement(Composer, {
            ...base,
            error: '请等这一轮结束。',
            onDismissError,
            agentMentions: { ...refused, abandon: abandonPeer } as unknown as AgentMentions,
          }),
        ),
      )
      const closes = host.querySelectorAll<HTMLButtonElement>('.composer-notices button[aria-label="关闭"]')
      expect(closes).toHaveLength(2)
      act(() => closes[0]!.click())
      expect(onDismissError).toHaveBeenCalledTimes(1)
      act(() => closes[1]!.click())
      expect(abandonPeer).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
})

describe('a draft while a run is active', () => {
  const base = {
    textareaRef: { current: null },
    variant: 'session' as const,
    label: 'Continue',
    placeholder: 'Continue',
    onDraft: noop,
    pending: null,
    sending: false,
    error: '',
    onRetry: noop,
    canSend: true,
    onSubmit: noop,
    onQueue: noop,
    sendKey: 'enter' as const,
    coarse: false,
    controls: null,
    run: { cancel: 'idle' as const, onCancel: noop },
  }
  const fileRefs = { enabled: true, harnessId: 'standard', refs: [{ root: 'w', path: 'src/a.ts' }], onRefs: noop }
  /** The slot's one control, and the words of its tooltip. */
  const slot = (html: string) => {
    const from = html.indexOf('class="composer-slot"')
    return html.slice(from, html.indexOf('</div>', from))
  }

  it('keeps the send in the slot, held, with why, when the running turn cannot take it', () => {
    for (const [props, reason] of [
      [{ draft: '顺便看看 @src/a.ts', queueable: true, steerable: true, fileMentions: fileRefs }, '本轮结束后才能发送文件引用'],
      [{ draft: '下一句' }, '本轮结束后才能发送'],
    ] as const) {
      const html = slot(renderToStaticMarkup(createElement(Composer, { ...base, ...props })))
      expect(html).not.toContain('aria-label="停止"')
      expect(html).toContain('aria-label="发送"')
      expect(html).toContain('aria-disabled="true"')
      expect(html).toContain(reason)
    }
  })

  it('offers the delivery a turn can take, and stop with nothing written', () => {
    expect(slot(renderToStaticMarkup(createElement(Composer, { ...base, draft: '下一句', queueable: true })))).toContain('排队')
    expect(slot(renderToStaticMarkup(createElement(Composer, { ...base, draft: '' })))).toContain('aria-label="停止"')
  })

  it('offers Esc Esc on stop only where Esc stops', () => {
    expect(slot(renderToStaticMarkup(createElement(Composer, { ...base, draft: '' })))).toContain('<kbd>Esc Esc</kbd>')
    expect(slot(renderToStaticMarkup(createElement(Composer, { ...base, draft: '', approvalWaits: true })))).not.toContain('Esc Esc')
  })
})
