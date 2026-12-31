import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { page, userEvent } from 'vitest/browser'
import {
  Button,
  CopyButton,
  Group,
  Kbd,
  Modal,
  ModalHeader,
  Popover,
  ProgressBar,
  Row,
  Scrim,
  Toast,
  Tooltip,
  keyGlyphs,
  useScrollHover,
} from '../src/index.ts'

afterEach(() => {
  vi.useRealTimers()
})

describe('keyGlyphs and the tooltip words', () => {
  it('writes a shortcut for the platform', async () => {
    expect(keyGlyphs('mod+shift+k', true)).toBe('⌘⇧K')
    expect(keyGlyphs('mod+shift+k', false)).toBe('Ctrl+Shift+K')
    expect(keyGlyphs('alt+mod+b', true)).toBe('⌥⌘B')
    expect(keyGlyphs('enter', true)).toBe('⏎')
    const screen = await render(<Kbd keys="shift+esc" />)
    expect(screen.container.textContent).toMatch(/Esc$/u)
  })

  it('reads 标签 (⌘X) after a 400ms wait', async () => {
    const screen = await render(<div>别处</div>)
    // Park the pointer away from where the button will mount, then wait out any warm window from an earlier test.
    await screen.getByText('别处').hover()
    await new Promise(resolve => setTimeout(resolve, 350))
    await screen.rerender(
      <div>
        <div>别处</div>
        <Tooltip content="侧边面板" shortcut="⌘B" describe={false}>
          <button type="button">面板</button>
        </Tooltip>
      </div>,
    )
    const tooltip = () => screen.container.querySelector('[role="tooltip"]')
    // Fake timers, so a hover that takes longer than the wait on a busy machine does not open it early.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await screen.getByRole('button', { name: '面板' }).hover()
      await vi.advanceTimersByTimeAsync(399)
      expect(tooltip()?.matches(':popover-open')).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
    } finally {
      vi.useRealTimers()
    }
    await expect.poll(() => tooltip()?.matches(':popover-open')).toBe(true)
    expect(tooltip()?.textContent).toBe('侧边面板(⌘B)')
  })

  it('places right-side tooltips centered beside rail buttons and end-aligned popovers flush at the bottom', async () => {
    const screen = await render(
      <div style={{ padding: '120px 24px', display: 'flex', flexDirection: 'column', gap: '24px', alignItems: 'flex-start' }}>
        <Tooltip side="right" content="全局看板" shortcut="⌥⌘L" describe={false}>
          <button type="button" style={{ width: '36px', height: '36px' }}>
            看板
          </button>
        </Tooltip>
        <Popover
          label="更多"
          side="right"
          align="end"
          size="xs"
          trigger={props => (
            <button {...props} type="button" style={{ width: '36px', height: '36px' }}>
              更多
            </button>
          )}>
          <div style={{ height: '72px' }}>快捷菜单内容</div>
        </Popover>
      </div>,
    )
    await userEvent.tab()
    const tip = screen.container.querySelector<HTMLElement>('[role="tooltip"]:popover-open')!
    expect(tip).not.toBeNull()
    expect(tip.dataset.side).toBe('right')
    // It enters from a scale of .98: measured before that ends, its box is still up to 1% narrower on each side.
    await Promise.all(tip.getAnimations().map(animation => animation.finished))
    const boardBox = screen.getByRole('button', { name: '看板' }).element().getBoundingClientRect()
    const tipBox = tip.getBoundingClientRect()
    expect(Math.abs(tipBox.left - boardBox.right - 6)).toBeLessThanOrEqual(1)
    expect(Math.abs(tipBox.top + tipBox.height / 2 - (boardBox.top + boardBox.height / 2))).toBeLessThanOrEqual(1)
    await screen.getByRole('button', { name: '更多' }).click()
    const pop = document.querySelector<HTMLElement>('.ui-popover:popover-open')!
    expect(pop.dataset.side).toBe('right')
    const moreBox = screen.getByRole('button', { name: '更多' }).element().getBoundingClientRect()
    const popBox = pop.getBoundingClientRect()
    expect(Math.abs(popBox.bottom - moreBox.bottom)).toBeLessThanOrEqual(1)
  })

  it('keeps a link preview out of prose and preserves its focus, description and native menu', async () => {
    const screen = await render(
      <>
        <span id="source">来源</span>
        <p>
          查看
          <Tooltip variant="preview" content={<strong>示例仓库</strong>}>
            <a href="#example" aria-describedby="source">
              代码
            </a>
          </Tooltip>
          。
        </p>
        <button type="button">下一步</button>
      </>,
    )
    const link = screen.getByRole('link', { name: '代码' })
    const anchor = link.element()
    const preview = () => anchor.ownerDocument.querySelector<HTMLElement>('.ui-tooltip[data-variant="preview"]')
    expect(preview()).toBeNull()
    await userEvent.tab()
    await expect.element(link).toHaveAccessibleDescription('来源 示例仓库')
    await expect.element(link).toHaveFocus()
    expect(preview()?.matches(':popover-open')).toBe(true)
    expect(preview()?.dataset).toMatchObject({ side: 'bottom', align: 'start' })
    expect(screen.container.querySelector('p')?.textContent).toBe('查看代码。')
    expect(anchor.dispatchEvent(new MouseEvent('contextmenu', { cancelable: true }))).toBe(true)
    await userEvent.tab()
    await expect.poll(preview).toBeNull()
    expect(link.element()).toBe(anchor)
    expect(anchor.getAttribute('aria-describedby')).toBe('source')
  })

  it('shows only the hovered preview when a different link has keyboard focus', async () => {
    const screen = await render(
      <div>
        <Tooltip variant="preview" content="甲的说明">
          <a href="#first">甲</a>
        </Tooltip>
        <Tooltip variant="preview" content="乙的说明">
          <a href="#second">乙</a>
        </Tooltip>
      </div>,
    )
    const first = screen.getByRole('link', { name: '甲' })
    const second = screen.getByRole('link', { name: '乙' })
    await userEvent.tab()
    await expect.element(first).toHaveAccessibleDescription('甲的说明')
    await second.hover()
    await expect.element(second).toHaveAccessibleDescription('乙的说明')
    await expect.element(first).toHaveFocus()
    await expect.element(first).not.toHaveAttribute('aria-describedby')
    expect(document.querySelectorAll('.ui-tooltip:popover-open')).toHaveLength(1)
  })

  it('clears a held link preview on Escape even when the browser sends no click after the hold', async () => {
    const screen = await render(
      <Tooltip variant="preview" content="代码托管">
        <a href="#example">项目</a>
      </Tooltip>,
    )
    const link = screen.getByRole('link').element()
    const touch = (type: string) => link.dispatchEvent(new PointerEvent(type, { pointerType: 'touch' }))
    touch('pointerdown')
    await expect.element(page.getByRole('tooltip')).toBeVisible()
    touch('pointerup')
    touch('pointerleave')
    await userEvent.keyboard('{Escape}')
    await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument()
    expect(link.dispatchEvent(new MouseEvent('contextmenu', { cancelable: true }))).toBe(true)
  })

  it('keeps a preview under the pointer and takes Escape without moving focus from the editor', async () => {
    const screen = await render(
      <div>
        <input aria-label="输入框" />
        <Tooltip variant="preview" content="仓库详情">
          <a href="#example">源代码</a>
        </Tooltip>
      </div>,
    )
    const field = screen.getByRole('textbox')
    const link = screen.getByRole('link')
    const tip = page.getByRole('tooltip')
    await field.click()
    await link.hover()
    await expect.element(tip).toBeVisible()
    await tip.hover()
    await new Promise(resolve => setTimeout(resolve, 250))
    await expect.element(tip).toBeVisible()
    await userEvent.keyboard('{Escape}')
    await expect.element(tip).not.toBeInTheDocument()
    await expect.element(field).toHaveFocus()
    await link.hover()
    await expect.element(tip).toBeVisible()
    await tip.hover()
    screen.container.dispatchEvent(new Event('scroll'))
    await expect.element(tip).not.toBeInTheDocument()
  })

  it('attaches a portaled preview to an external editor chip and dismisses on typing without polluting editable text', async () => {
    const chip = document.createElement('span')
    chip.textContent = '/plan'
    // Mount Tooltip before `chip` enters `[contenteditable="true"]` to mirror CodeMirror `WidgetType.toDOM()`.
    const screen = await render(<Tooltip variant="preview" side="top" anchor={chip} content={<strong>切换到规划模式</strong>} />)
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.append(chip, ' 设计方案')
    screen.container.prepend(editor)
    expect(editor.textContent).toBe('/plan 设计方案')
    expect(document.querySelector('.ui-tooltip')).toBeNull()
    await page.elementLocator(chip).hover()
    const tip = page.getByRole('tooltip')
    await expect.element(tip).toBeVisible()
    expect(tip.element().textContent).toBe('切换到规划模式')
    expect(editor.textContent).toBe('/plan 设计方案')
    expect(chip.getAttribute('aria-describedby')).toBeTruthy()
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    await expect.element(tip).not.toBeInTheDocument()

    // A touch hold opened inside an editable area resets `held` on typing so the next tap is not swallowed.
    vi.useFakeTimers()
    try {
      chip.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', clientX: 10, clientY: 10, bubbles: true }))
      vi.advanceTimersByTime(600)
      chip.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', clientX: 10, clientY: 10, bubbles: true }))
    } finally {
      vi.useRealTimers()
    }
    await expect.element(tip).toBeVisible()
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }))
    await expect.element(tip).not.toBeInTheDocument()
    let clicked = 0
    chip.addEventListener('click', () => {
      clicked++
    })
    chip.click()
    expect(clicked).toBe(1)
  })

  it('waits for the pointer itself to move when a trigger slides under it, and goes when its list scrolls', async () => {
    function List() {
      const ref = useRef<HTMLDivElement>(null)
      useScrollHover(ref)
      return (
        <div ref={ref} data-testid="list" style={{ height: 120, overflowY: 'auto' }}>
          {['一', '二', '三', '四'].map(name => (
            <Tooltip key={name} content={`会话${name}`} describe={false}>
              <button type="button" style={{ display: 'block', height: 60, width: 200 }}>
                {name}
              </button>
            </Tooltip>
          ))}
        </div>
      )
    }
    const screen = await render(<List />)
    const list = screen.getByTestId('list').element() as HTMLElement
    const tip = (name: string) =>
      [...screen.container.querySelectorAll('[role="tooltip"]')].find(item => item.textContent === `会话${name}`)
    const at = { x: 0, y: 0 }
    const record = (event: PointerEvent) => Object.assign(at, { x: event.clientX, y: event.clientY })
    window.addEventListener('pointermove', record)
    await screen.getByRole('button', { name: '一' }).hover()
    window.removeEventListener('pointermove', record)
    await expect.poll(() => tip('一')?.matches(':popover-open')).toBe(true)

    // The list scrolls: the open tooltip goes, and the row that arrives under the still pointer shows nothing.
    list.scrollTop = 60
    list.dispatchEvent(new Event('scroll'))
    await expect.poll(() => tip('一')?.matches(':popover-open')).toBe(false)
    expect(list.hasAttribute('data-scrolling')).toBe(true)
    const second = screen.getByRole('button', { name: '二' }).element()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      second.dispatchEvent(new PointerEvent('pointerenter', { clientX: at.x, clientY: at.y, pointerType: 'mouse' }))
      await vi.advanceTimersByTimeAsync(1000)
      expect(tip('二')?.matches(':popover-open')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
    // The pointer moves on the row: hover is back, for the list's rows and the tooltip after its wait.
    await screen.getByRole('button', { name: '二' }).hover({ position: { x: 20, y: 20 } })
    expect(list.hasAttribute('data-scrolling')).toBe(false)
    await expect.poll(() => tip('二')?.matches(':popover-open')).toBe(true)
  })

  it('wraps an unbroken URL inside its own box without pushing a shortcut onto multiple lines', async () => {
    const content =
      '请结合代码以及 https://example.com/docs/abcdefghijklmnopqrstuvwxyz01234567890123456789 和说明 · Codex · gpt-5 · feat/long-branch-name'
    const screen = await render(
      <>
        <Tooltip content={content} describe={false}>
          <button type="button">会话</button>
        </Tooltip>
        <Tooltip content={content} shortcut="⌘K" describe={false}>
          <button type="button">操作</button>
        </Tooltip>
      </>,
    )
    await userEvent.tab()
    const tip = screen.getByRole('tooltip').element()
    await expect.poll(() => tip.matches(':popover-open')).toBe(true)
    const tipBox = tip.getBoundingClientRect()
    const textBox = tip.firstElementChild!.getBoundingClientRect()
    expect(tipBox.width).toBeLessThanOrEqual(320.5)
    expect(tip.scrollWidth).toBeLessThanOrEqual(tip.clientWidth + 1)
    expect(textBox.right).toBeLessThanOrEqual(tipBox.right + 0.5)

    await userEvent.tab()
    const withShortcut = screen.getByRole('tooltip').element()
    await expect.poll(() => withShortcut.matches(':popover-open')).toBe(true)
    const box = withShortcut.getBoundingClientRect()
    const labelBox = withShortcut.children[0].getBoundingClientRect()
    const shortcutBox = withShortcut.children[1].getBoundingClientRect()
    expect(box.width).toBeLessThanOrEqual(320.5)
    expect(withShortcut.scrollWidth).toBeLessThanOrEqual(withShortcut.clientWidth + 1)
    expect(labelBox.right).toBeLessThanOrEqual(box.right + 0.5)
    expect(shortcutBox.right).toBeLessThanOrEqual(box.right + 0.5)
    // The shortcut stays one line beside the wrapped label.
    expect(shortcutBox.height).toBeLessThanOrEqual(20)

    await page.viewport(280, 600)
    try {
      await expect.poll(() => withShortcut.getBoundingClientRect().width).toBeLessThanOrEqual(264.5)
      expect(withShortcut.scrollWidth).toBeLessThanOrEqual(withShortcut.clientWidth + 1)
      expect(withShortcut.getBoundingClientRect().right).toBeLessThanOrEqual(280)
    } finally {
      await page.viewport(1280, 800)
    }
  })
})

describe('CopyButton', () => {
  it('copies the latest committed text as a reply grows, including during feedback for the previous copy', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    try {
      const screen = await render(<CopyButton text="原文" label="复制回复" />)
      const button = screen.getByRole('button', { name: '复制回复' })
      const first = button.element()
      await button.click()
      await expect.element(screen.getByRole('status')).toHaveTextContent('已复制')
      await screen.rerender(<CopyButton text="原文**续" label="复制回复" />)
      await screen.rerender(<CopyButton text="原文**续写**" label="复制回复" />)
      expect(button.element()).toBe(first)
      await button.click()
      expect(writeText.mock.calls).toEqual([['原文'], ['原文**续写**']])
    } finally {
      writeText.mockRestore()
    }
  })

  it('morphs to a check and says 已复制 anchored to the button for a second', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    try {
      const screen = await render(<CopyButton text="路径" label="复制路径" />)
      await screen.getByRole('button', { name: '复制路径' }).click()
      expect(writeText).toHaveBeenCalledWith('路径')
      const bubble = screen.container.querySelector<HTMLElement>('.ui-copied')!
      await expect.poll(() => bubble.matches(':popover-open')).toBe(true)
      expect(bubble.textContent).toBe('已复制')
      expect(screen.container.querySelector('.latch-glyph-check')).not.toBeNull()
      await expect.element(screen.getByRole('status')).toHaveTextContent('已复制')
      await expect.poll(() => bubble.matches(':popover-open'), { timeout: 1600 }).toBe(false)
    } finally {
      writeText.mockRestore()
    }
  })

  it('copies through a selection when the Clipboard API refuses, and gives focus back', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    const copied: string[] = []
    const execCommand = vi.spyOn(document, 'execCommand').mockImplementation(command => {
      copied.push(`${command}:${(document.activeElement as HTMLTextAreaElement).value}`)
      return true
    })
    try {
      const screen = await render(<CopyButton text="路径" />)
      const button = screen.getByRole('button', { name: '复制' })
      await button.click()
      await expect.element(screen.getByRole('status')).toHaveTextContent('已复制')
      expect(copied).toEqual(['copy:路径'])
      expect(document.querySelector('textarea')).toBeNull()
      expect(document.activeElement).toBe(button.element())
    } finally {
      writeText.mockRestore()
      execCommand.mockRestore()
    }
  })

  it('never looks like a success when both ways of copying fail', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    const execCommand = vi.spyOn(document, 'execCommand').mockReturnValue(false)
    try {
      const screen = await render(
        <div style={{ paddingTop: 80 }}>
          <CopyButton text="路径" tipSide="bottom" />
        </div>,
      )
      await screen.getByRole('button', { name: '复制' }).click()
      const bubble = screen.container.querySelector<HTMLElement>('.ui-copied')!
      await expect.poll(() => bubble.textContent).toBe('复制不可用，请手动选择')
      expect(bubble.dataset.side).toBe('bottom')
      expect(screen.container.querySelector('.latch-glyph-check')).toBeNull()
    } finally {
      writeText.mockRestore()
      execCommand.mockRestore()
    }
  })
})

describe('ProgressBar', () => {
  it('is an indeterminate 2px line that completes and goes', async () => {
    const screen = await render(<ProgressBar active />)
    const bar = screen.getByRole('progressbar')
    expect(bar.element().getBoundingClientRect().height).toBe(2)
    expect(bar.element().hasAttribute('aria-valuenow')).toBe(false)
    await screen.rerender(<ProgressBar active={false} />)
    expect(bar.element().getAttribute('data-state')).toBe('done')
    await expect.poll(() => screen.container.querySelector('.ui-progress')).toBeNull()
  })
})

describe('Group and Row', () => {
  it('gives rows and whatever else it holds the inner padding', async () => {
    const screen = await render(
      <Group title="通用">
        <Row title="主题" description="跟随系统">
          <button type="button">改</button>
        </Row>
        <p>说明</p>
      </Group>,
    )
    const row = screen.container.querySelector('.ui-row')!
    const note = screen.getByText('说明').element()
    for (const element of [row, note]) expect(getComputedStyle(element).padding).toBe('12px 16px')
    expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(52)
    expect(getComputedStyle(screen.container.querySelector('.ui-group-card')!).borderRadius).toBe('12px')
  })
})

describe('Toast', () => {
  it('stands at the bottom centre and goes after 1.8 seconds', async () => {
    const dismissed = vi.fn()
    const screen = await render(
      <Toast placement="bottom" duration={null} onDismiss={dismissed}>
        已处理
      </Toast>,
    )
    const toast = screen.getByRole('status').element()
    await expect.poll(() => innerHeight - toast.getBoundingClientRect().bottom).toBe(24)
    const box = toast.getBoundingClientRect()
    expect(Math.abs((box.left + box.right) / 2 - innerWidth / 2)).toBeLessThan(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await screen.rerender(
        <Toast placement="bottom" onDismiss={dismissed}>
          已处理
        </Toast>,
      )
      await vi.advanceTimersByTimeAsync(1799)
      expect(dismissed).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(dismissed).toHaveBeenCalledOnce()
    } finally {
      await screen.unmount()
      vi.useRealTimers()
    }
  })
})

describe('Popover side', () => {
  function Sample({ top }: { top: number }) {
    return (
      <div style={{ position: 'fixed', top }}>
        <Popover
          label="选择"
          side="auto"
          maxHeight={100}
          trigger={menu => (
            <button type="button" ref={menu.ref} onClick={menu.onClick}>
              打开
            </button>
          )}>
          <div style={{ height: 300 }}>内容</div>
        </Popover>
      </div>
    )
  }

  it('opens toward the side with more room and caps its height', async () => {
    const screen = await render(<Sample top={innerHeight - 40} />)
    await screen.getByRole('button', { name: '打开' }).click()
    const layer = screen.container.querySelector<HTMLElement>('.ui-popover')!
    await expect.poll(() => layer.dataset.side).toBe('top')
    expect(layer.getBoundingClientRect().height).toBeLessThanOrEqual(100)
    expect(layer.scrollHeight).toBeGreaterThan(100)
  })

  it('opens below when that has more room', async () => {
    const screen = await render(<Sample top={8} />)
    await screen.getByRole('button', { name: '打开' }).click()
    const layer = screen.container.querySelector<HTMLElement>('.ui-popover')!
    await expect.poll(() => layer.dataset.side).toBe('bottom')
  })

  it('above its trigger, grows away from it in the frame its content grows, clamped from that frame', async () => {
    const screen = await render(
      <div style={{ position: 'fixed', top: innerHeight - 60 }}>
        <Popover
          label="选择"
          side="auto"
          maxHeight={240}
          trigger={menu => (
            <button type="button" ref={menu.ref} onClick={menu.onClick}>
              打开
            </button>
          )}>
          <div id="grows" style={{ height: 20 }}>
            读取中
          </div>
        </Popover>
      </div>,
    )
    const trigger = screen.getByRole('button', { name: '打开' }).element()
    await screen.getByRole('button', { name: '打开' }).click()
    const layer = screen.container.querySelector<HTMLElement>('.ui-popover')!
    await expect.poll(() => layer.dataset.side).toBe('top')
    // The list arrives: read the boxes in the same task, before any frame could place the layer again.
    document.querySelector<HTMLElement>('#grows')!.style.height = '600px'
    const box = layer.getBoundingClientRect()
    expect(box.bottom).toBeLessThanOrEqual(trigger.getBoundingClientRect().top)
    expect(box.height).toBeLessThanOrEqual(240)
  })
})

describe('Modal exit', () => {
  function Sample({ secure = false, secret = false }: { secure?: boolean; secret?: boolean }) {
    const [open, setOpen] = useState(true)
    return (
      <>
        <Button
          onClick={() => {
            setOpen(true)
          }}>
          打开
        </Button>
        {open && (
          <Modal
            label="窗口"
            secure={secure}
            onClose={() => {
              setOpen(false)
            }}>
            <ModalHeader
              title="标题"
              onClose={() => {
                setOpen(false)
              }}
            />
            <div className="ui-modal-body" id="unique-body">
              {secret ? <input type="password" aria-label="密钥" defaultValue="x" /> : <p>内容</p>}
            </div>
          </Modal>
        )}
      </>
    )
  }
  const ghost = () => document.querySelector<HTMLElement>('.ui-modal-ghost')

  // A modal the last test left open plays its exit when cleanup unmounts it.
  beforeEach(async () => {
    await expect.poll(ghost, { timeout: 2000 }).toBeNull()
  })

  it('leaves a still, inert picture that plays out and goes, with focus back at once', async () => {
    const screen = await render(<Sample />)
    await page.getByRole('button', { name: '关闭' }).click()
    await expect.poll(ghost).not.toBeNull()
    const picture = ghost()!
    expect(picture.getAttribute('aria-hidden')).toBe('true')
    expect(picture.inert).toBe(true)
    expect(picture.querySelector('[id]')).toBeNull()
    expect(picture.tagName).toBe('DIV')
    expect(getComputedStyle(picture).pointerEvents).toBe('none')
    expect(picture.getAnimations({ subtree: true }).length).toBeGreaterThan(0)
    // Nothing in the page can reach it, and the button under it takes the press.
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
    await screen.getByRole('button', { name: '打开' }).click()
    await expect.element(page.getByRole('dialog')).toBeVisible()
    await expect.poll(ghost, { timeout: 800 }).toBeNull()
  })

  it('freezes descendant entrance animations, decodes images synchronously, and keeps canvas pixels in the exit ghost', async () => {
    function MediaModal() {
      const [open, setOpen] = useState(true)
      return open ? (
        <Modal
          label="图片预览"
          onClose={() => {
            setOpen(false)
          }}>
          <ModalHeader
            title="图片预览"
            onClose={() => {
              setOpen(false)
            }}
          />
          <div className="ui-modal-body" data-testid="animated-child" style={{ animation: 'ui-sheet-in var(--m-sheet) var(--e-sheet)' }}>
            <img
              alt="预览"
              loading="lazy"
              decoding="async"
              src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
            />
            <canvas
              width={4}
              height={4}
              ref={node => {
                const ctx = node?.getContext('2d')
                if (ctx) {
                  ctx.fillStyle = '#ff0000'
                  ctx.fillRect(0, 0, 4, 4)
                }
              }}
            />
          </div>
        </Modal>
      ) : null
    }
    const screen = await render(<MediaModal />)
    await page.getByRole('button', { name: '关闭' }).click()
    await expect.poll(ghost).not.toBeNull()
    const picture = ghost()!
    const child = picture.querySelector<HTMLElement>('[data-testid="animated-child"]')!
    expect(child.getAnimations()).toHaveLength(0)
    expect(getComputedStyle(child).opacity).toBe('1')
    const img = picture.querySelector<HTMLImageElement>('img')!
    expect(img.decoding).toBe('sync')
    expect(img.loading).toBe('eager')
    const canvas = picture.querySelector<HTMLCanvasElement>('canvas')!
    expect(Array.from(canvas.getContext('2d')!.getImageData(1, 1, 1, 1).data)).toEqual([255, 0, 0, 255])
    await expect.poll(ghost, { timeout: 800 }).toBeNull()
    await screen.unmount()
  })

  it('leaves no picture of a security surface or of a secret in a field', async () => {
    for (const props of [{ secure: true }, { secret: true }]) {
      const screen = await render(<Sample {...props} />)
      await page.getByRole('button', { name: '关闭' }).click()
      await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(ghost()).toBeNull()
      await screen.unmount()
    }
  })

  it('leaves no picture of a page, and none for the rehearsal of an unmount', async () => {
    const screen = await render(
      <Modal label="页面" variant="page" onClose={() => {}}>
        页面
      </Modal>,
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(ghost()).toBeNull()
    await screen.unmount()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(ghost()).toBeNull()
  })
})

describe('Scrim', () => {
  it('fades out after it closes, taking no press meanwhile', async () => {
    const dismissed = vi.fn()
    const screen = await render(<Scrim open label="关闭列表" onDismiss={dismissed} />)
    const scrim = screen.getByRole('button', { name: '关闭列表' })
    await scrim.click()
    expect(dismissed).toHaveBeenCalledOnce()
    await screen.rerender(<Scrim open={false} label="关闭列表" onDismiss={dismissed} />)
    expect(scrim.element().hasAttribute('data-leaving')).toBe(true)
    await expect.poll(() => screen.container.querySelector('.ui-scrim')).toBeNull()
  })
})
