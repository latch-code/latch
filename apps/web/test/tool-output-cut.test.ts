// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@latch-code/protocol'
import { outputCut, ToolCard } from '../src/components/ToolCard.tsx'
import { TranscriptHydrationContext } from '../src/components/transcriptHydration.ts'

const numbered = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')

describe('outputCut', () => {
  it('keeps the first and last lines and counts the ones between', () => {
    expect(outputCut(numbered(10), 3, 2)).toEqual({ head: 'line 1\nline 2\nline 3', tail: 'line 9\nline 10', hidden: 5 })
    // Trailing blank lines are not lines of the output, and stay with the tail.
    expect(outputCut(`${numbered(10)}\n\n`, 3, 2)).toEqual({ head: 'line 1\nline 2\nline 3', tail: 'line 9\nline 10\n\n', hidden: 5 })
    expect(outputCut(numbered(6), 3, 2)).toEqual({ head: 'line 1\nline 2\nline 3', tail: 'line 5\nline 6', hidden: 1 })
    expect(outputCut(numbered(5), 3, 2)).toBeUndefined()
    expect(outputCut(numbered(3), 3, 2)).toBeUndefined()
  })
})

describe('a very long settled output', () => {
  let root: Root | undefined
  let container: HTMLElement | undefined
  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    container?.remove()
    root = undefined
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const output = `\u001b[32mPASS\u001b[0m first\n${numbered(2000)}\nlast line\n`
  const message = {
    id: 'tool',
    role: 'tool',
    toolName: 'bash',
    state: 'completed',
    text: '',
    tool: { kind: 'execute', input: '{"command":"pnpm test"}', output },
  } as Message
  const opened = async (wrap: (card: ReactNode) => ReactNode = card => card) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root!.render(wrap(createElement(ToolCard, { message }))))
    await act(async () => container!.querySelector<HTMLElement>('.tool-card-header')!.click())
    return container.querySelector<HTMLElement>('.tool-output')!
  }

  it('draws its first and last lines, copies all of it, and draws the rest when opened whole', async () => {
    const pre = await opened()
    const shown = pre.textContent ?? ''
    expect(shown).toContain('PASS first\nline 1\n')
    expect(shown).toContain('\nline 199')
    expect(shown).not.toContain('line 200\n')
    expect(shown).not.toContain('line 1901\n')
    expect(shown).toContain('line 1902\n')
    expect(shown).toContain('line 2000\nlast line\n')
    expect(pre.querySelector('.tool-output-gap')?.getAttribute('data-gap')).toBe('1,702 行已收起')
    // 已复制 shows in a popover, which happy-dom does not have.
    const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
    layer.showPopover ??= () => {}
    layer.hidePopover ??= () => {}
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    await act(async () => container!.querySelector<HTMLElement>('.tool-output-copy')!.click())
    expect(writeText).toHaveBeenCalledWith(`PASS first\n${numbered(2000)}\nlast line\n`)
    const more = container!.querySelector<HTMLElement>('.tool-output-more')!
    expect(more.textContent).toBe('展开全部 2,002 行')
    await act(async () => more.click())
    expect(container!.querySelector('.tool-output-gap')).toBeNull()
    expect(container!.querySelector('.tool-output')?.textContent).toBe(`PASS first\n${numbered(2000)}\nlast line\n`)
  })

  it('draws all of it while in-session find is open', async () => {
    const pre = await opened(card => createElement(TranscriptHydrationContext.Provider, { value: { forceMount: true } }, card))
    expect(pre.querySelector('.tool-output-gap')).toBeNull()
    expect(pre.textContent).toBe(`PASS first\n${numbered(2000)}\nlast line\n`)
  })
})
