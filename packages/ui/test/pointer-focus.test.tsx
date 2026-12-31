import { describe, expect, it } from 'vitest'
import { userEvent } from 'vitest/browser'
import { render } from 'vitest-browser-react'
import { Button, Tooltip, isKeyboardFocusVisible, watchPointer } from '../src/index.ts'

describe('pointer focus and Shift modality guard', () => {
  it('does not show a focus ring or tooltip when pressing Shift after clicking a UI control', async () => {
    watchPointer()
    const screen = await render(
      <div>
        <Tooltip content="会话操作">
          <Button variant="secondary">会话项</Button>
        </Tooltip>
        <Button variant="secondary">下一项</Button>
      </div>,
    )
    const first = screen.getByRole('button', { name: '会话项' }).element() as HTMLButtonElement
    const second = screen.getByRole('button', { name: '下一项' }).element() as HTMLButtonElement

    await userEvent.click(first)
    expect(document.activeElement).toBe(first)
    expect(first.hasAttribute('data-pointer-focus')).toBe(true)

    // Pressing bare Shift (e.g. IME toggle) flips Chromium's :focus-visible, which must remain suppressed on pointer-focused UI.
    await userEvent.keyboard('{Shift>}{/Shift}')
    expect(isKeyboardFocusVisible(first)).toBe(false)
    expect(getComputedStyle(first).outlineStyle).toBe('none')
    expect(document.querySelector('.ui-tooltip:popover-open')).toBeNull()

    // Real Tab navigation clears pointer modality and restores the keyboard focus ring.
    await userEvent.tab()
    expect(document.activeElement).toBe(second)
    expect(isKeyboardFocusVisible(second)).toBe(true)
    expect(getComputedStyle(second).outlineStyle).toBe('solid')

    await userEvent.tab({ shift: true })
    expect(document.activeElement).toBe(first)
    expect(isKeyboardFocusVisible(first)).toBe(true)
    expect(getComputedStyle(first).outlineStyle).toBe('solid')

    // Programmatic focus immediately after a pointer click does not inherit pointer-focus suppression.
    await userEvent.click(first)
    expect(first.hasAttribute('data-pointer-focus')).toBe(true)
    second.focus()
    expect(document.activeElement).toBe(second)
    expect(second.hasAttribute('data-pointer-focus')).toBe(false)
  })

  it('clears a collapsed prose caret when Shift-clicking UI chrome so layout text is not selected', async () => {
    watchPointer()
    const screen = await render(
      <div>
        <div className="message-content">
          <p>一段可以正常划词复制的回复正文</p>
        </div>
        <div className="sidebar-body" style={{ userSelect: 'none' }}>
          <button type="button">侧栏会话</button>
        </div>
      </div>,
    )
    const prose = screen.container.querySelector('.message-content p')!
    const chromeButton = screen.getByRole('button', { name: '侧栏会话' }).element()
    const selection = window.getSelection()!
    selection.collapse(prose.firstChild, 4)
    expect(selection.rangeCount).toBe(1)
    expect(selection.isCollapsed).toBe(true)

    chromeButton.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        shiftKey: true,
        pointerType: 'mouse',
      }),
    )
    expect(selection.rangeCount).toBe(0)
  })
})
