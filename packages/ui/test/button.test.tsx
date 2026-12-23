import { afterEach, describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { render } from 'vitest-browser-react'

import { Button, Count, Hint, IconButton, InlineNotice, PlusGlyph, SettingsGlyph, Tooltip } from '../src/index.ts'
import { onTouchScreen, press } from './helpers.ts'

const style = (element: Element, pseudo?: string) => getComputedStyle(element, pseudo)
/** The open tooltips' text; a closed one is hidden, so role queries no longer find it. */
const openTooltips = () => Array.from(document.querySelectorAll('.ui-tooltip:popover-open'), element => element.textContent)
const wait = (ms: number) => new Promise(done => setTimeout(done, ms))

afterEach(() => {
  vi.useRealTimers()
})

describe('buttons', () => {
  it('keeps an accessible shortcut without drawing or reserving key caps', async () => {
    const screen = await render(
      <Button variant="primary" keys={['2']} showKeys={false}>
        允许
      </Button>,
    )
    const button = screen.getByRole('button', { name: '允许', exact: true })
    await expect.element(button).toHaveAttribute('aria-keyshortcuts', '2')
    expect(button.element().querySelector('kbd')).toBeNull()
    const before = button.element().getBoundingClientRect()
    const words = document.createRange()
    words.selectNodeContents(button.element())
    const label = words.getBoundingClientRect()
    expect(Math.abs(label.left + label.width / 2 - before.left - before.width / 2)).toBeLessThan(1)
    await screen.rerender(<Button variant="primary">允许</Button>)
    expect(button.element().getBoundingClientRect().width).toBeCloseTo(before.width, 1)
    await expect.element(button).not.toHaveAttribute('aria-keyshortcuts')
  })
  it('keeps a disabled button focusable with its reason, and ignores its clicks, even as a form submit', async () => {
    const submitted = vi.fn()
    const clicked = vi.fn()
    const screen = await render(
      <form
        onSubmit={event => {
          event.preventDefault()
          submitted()
        }}>
        <input aria-label="名称" />
        <Button type="submit" variant="primary" disabled tooltip="填写名称后可以创建" onClick={clicked}>
          创建
        </Button>
      </form>,
    )
    const button = screen.getByRole('button', { name: '创建' })
    await expect.element(button).toHaveAttribute('aria-disabled', 'true')
    await expect.element(button).not.toHaveAttribute('disabled')
    press(button)
    await userEvent.click(screen.getByRole('textbox', { name: '名称' }))
    await userEvent.keyboard('{Enter}')
    expect(clicked).not.toHaveBeenCalled()
    expect(submitted).not.toHaveBeenCalled()
    expect(style(button.element()).opacity).toBe('0.45')

    await userEvent.tab()
    await expect.element(button).toHaveFocus()
    await expect.element(screen.getByRole('tooltip')).toHaveTextContent('填写名称后可以创建')
    await expect.element(button).toHaveAccessibleDescription('填写名称后可以创建')
  })

  it('keeps its width, swaps the label and the leading glyph, and takes no clicks while it runs', async () => {
    const clicked = vi.fn()
    const screen = await render(
      <Button variant="primary" icon={PlusGlyph} onClick={clicked}>
        添加服务
      </Button>,
    )
    const button = screen.getByRole('button')
    const before = button.element().getBoundingClientRect().width
    expect(button.element().querySelector('.latch-glyph-plus')).not.toBeNull()
    await screen.rerender(
      <Button variant="primary" icon={PlusGlyph} loading loadingLabel="中" onClick={clicked}>
        添加服务
      </Button>,
    )
    await expect.element(button).toHaveAttribute('aria-busy', 'true')
    await expect.element(button).toHaveTextContent('中')
    expect(button.element().querySelector('.latch-glyph-plus')).toBeNull()
    expect(button.element().querySelector('.ui-spinner')).not.toBeNull()
    expect(Math.abs(button.element().getBoundingClientRect().width - before)).toBeLessThan(1)
    press(button)
    expect(clicked).not.toHaveBeenCalled()
    // The primary keeps the accent while it runs.
    expect(style(button.element()).backgroundColor).toBe('rgb(36, 97, 224)')
  })

  it('stays busy, not disabled, at full strength while it runs, even when the caller also disables it', async () => {
    const clicked = vi.fn()
    const screen = await render(
      <Button variant="primary" disabled loading onClick={clicked}>
        保存
      </Button>,
    )
    const button = screen.getByRole('button', { name: '保存' })
    await expect.element(button).toHaveAttribute('aria-busy', 'true')
    await expect.element(button).not.toHaveAttribute('aria-disabled')
    expect(style(button.element()).opacity).toBe('1')
    expect(style(button.element()).backgroundColor).toBe('rgb(36, 97, 224)')
    press(button)
    expect(clicked).not.toHaveBeenCalled()
  })

  it('puts a shortcut that is not drawn on the button in the tooltip', async () => {
    const screen = await render(
      <Button variant="primary" shortcut="⌘⏎">
        允许一次
      </Button>,
    )
    const button = screen.getByRole('button', { name: '允许一次' })
    expect(button.element().querySelector('kbd')).toBeNull()
    await userEvent.tab()
    const tooltip = screen.getByRole('tooltip')
    await expect.element(tooltip).toBeVisible()
    expect(tooltip.element().querySelector('kbd')?.textContent).toBe('⌘⏎')
    await userEvent.keyboard('{Escape}')
    await expect.poll(openTooltips).toEqual([])
  })

  it('writes the keys as one quiet run after the words, keeps the name to the words and does not repeat the keys in the tooltip', async () => {
    const screen = await render(
      <div>
        <Button variant="outline" keys={['esc']}>
          拒绝
        </Button>
        <Button variant="primary" keys={['mod', 'enter']} shortcut="mod+enter" tooltip="允许这一次">
          允许
        </Button>
      </div>,
    )
    const allow = screen.getByRole('button', { name: '允许' })
    await expect.element(allow).toHaveAccessibleName('允许')
    const caps = Array.from(allow.element().querySelectorAll('kbd'), cap => cap.textContent)
    const mac = /Mac|iPhone|iPad/u.test(navigator.platform)
    expect(caps).toEqual(mac ? ['⌘⏎'] : ['Ctrl+⏎'])
    await expect.element(allow).toHaveAttribute('aria-keyshortcuts', mac ? 'Meta+Enter' : 'Control+Enter')
    const reject = screen.getByRole('button', { name: '拒绝' })
    expect(Array.from(reject.element().querySelectorAll('kbd'), cap => cap.textContent)).toEqual(['Esc'])
    await expect.element(reject).toHaveAttribute('aria-keyshortcuts', 'Escape')
    // The keys follow the words as text without a box; on the accent they take its ink.
    const keys = allow.element().querySelector('.ui-button-keys')!
    expect(keys.previousSibling?.textContent).toBe('允许')
    expect(style(keys).columnGap).toBe('2px')
    expect(style(allow.element().querySelector('kbd')!).color).toBe('rgb(255, 255, 255)')
    expect(style(reject.element().querySelector('kbd')!).backgroundColor).toBe('rgba(0, 0, 0, 0)')
    expect(style(reject.element().querySelector('kbd')!).boxShadow).toBe('none')
    // The tooltip says what the button does, without the keys already on it.
    await userEvent.tab()
    await userEvent.tab()
    await expect.element(screen.getByRole('tooltip')).toHaveTextContent('允许这一次')
    expect(screen.getByRole('tooltip').element().querySelector('kbd')).toBeNull()
    await userEvent.keyboard('{Escape}')
    await expect.poll(openTooltips).toEqual([])
    // A button with keys and no tooltip of its own has none.
    await screen.rerender(
      <Button variant="primary" keys={['mod', 'enter']} shortcut="mod+enter">
        允许
      </Button>,
    )
    expect(document.querySelectorAll('.ui-tooltip')).toHaveLength(0)
  })

  it('hides the key caps on touch screens, where no key presses the button', async () => {
    const screen = await render(
      <Button variant="primary" keys={['mod', 'enter']}>
        允许
      </Button>,
    )
    const allow = screen.getByRole('button', { name: '允许' }).element()
    const keys = allow.querySelector('.ui-button-keys')!
    expect(style(keys).display).toBe('flex')
    const wide = allow.getBoundingClientRect().width
    await onTouchScreen(async () => {
      await expect.poll(() => style(keys).display).toBe('none')
      expect(allow.getBoundingClientRect().width).toBeLessThan(wide)
    })
  })

  it('shows a tooltip after 400ms of hover, glides it to a neighbour at once, and hides it on leaving', async () => {
    const screen = await render(<div>别处</div>)
    // Park the pointer away from where the buttons will mount, then wait out any warm window from an earlier test.
    await userEvent.hover(screen.getByText('别处'))
    await wait(350)
    await screen.rerender(
      <div>
        <div>别处</div>
        <div>
          <IconButton label="设置" icon={SettingsGlyph} />
          <IconButton label="添加" icon={PlusGlyph} />
        </div>
      </div>,
    )
    const settings = screen.getByRole('button', { name: '设置' })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await userEvent.hover(settings)
      await vi.advanceTimersByTimeAsync(399)
      expect(openTooltips()).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
    } finally {
      vi.useRealTimers()
    }
    await expect.poll(openTooltips, { timeout: 2000 }).toEqual(['设置'])
    // It fades in from a scale of .98 over --m-enter, inverted.
    const first = document.querySelector<HTMLElement>('.ui-tooltip:popover-open')!
    expect(style(first).animationName).toBe('ui-pop')
    expect([style(first).backgroundColor, style(first).color]).toEqual(['rgb(23, 23, 26)', 'rgb(250, 250, 250)'])
    // The label already names the button, so the tooltip does not describe it a second time.
    expect(settings.element().hasAttribute('aria-describedby')).toBe(false)
    await userEvent.hover(screen.getByRole('button', { name: '添加' }))
    await expect.poll(openTooltips).toEqual(['添加'])
    // The neighbour's tooltip glides via compositor transform instead of popping in again or transitioning layout offsets.
    const next = document.querySelector<HTMLElement>('.ui-tooltip:popover-open')!
    expect([next.hasAttribute('data-glide'), style(next).animationName]).toEqual([true, 'none'])
    await userEvent.hover(screen.getByText('别处'))
    expect(openTooltips()).toEqual([])
  })

  it('shows a tooltip on a press and hold by touch, keeps it as the finger lifts, swallows that click and goes on the next touch', async () => {
    let pressed = 0
    const screen = await render(
      <div>
        <Tooltip content="以你的账户运行，不是沙箱">
          <button
            type="button"
            onClick={() => {
              pressed += 1
            }}>
            终端
          </button>
        </Tooltip>
        <span>别处</span>
      </div>,
    )
    const trigger = screen.getByRole('button', { name: '终端' }).element()
    const touch = (type: string, target: Element = trigger) =>
      target.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', bubbles: true, clientX: 10, clientY: 10 }))
    // A tap is a press: no tooltip.
    touch('pointerdown')
    touch('pointerup')
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await wait(600)
    expect([openTooltips(), pressed]).toEqual([[], 1])
    // A hold shows it; lifting the finger (which also leaves the trigger) keeps it, and the hold's click is not a press.
    touch('pointerdown')
    await expect.poll(openTooltips, { timeout: 2000 }).toEqual(['以你的账户运行，不是沙箱'])
    touch('pointerup')
    touch('pointerleave')
    trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect([openTooltips(), pressed]).toEqual([['以你的账户运行，不是沙箱'], 1])
    // The text describes the trigger for assistive tech.
    expect(document.getElementById(trigger.getAttribute('aria-describedby')!)?.textContent).toBe('以你的账户运行，不是沙箱')
    touch('pointerdown', screen.getByText('别处').element())
    await expect.poll(openTooltips).toEqual([])
  })

  it('leaves the hold to a row whose press and hold opens its menu', async () => {
    const screen = await render(
      <div data-context-gesture="">
        <Tooltip content="说明">
          <span tabIndex={0}>行</span>
        </Tooltip>
      </div>,
    )
    const trigger = screen.getByText('行').element()
    trigger.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }))
    await wait(700)
    expect(openTooltips()).toEqual([])
  })

  it('keeps a hint to its label, with the detail as the label’s tooltip on focus, and an ⓘ only when inline', async () => {
    const screen = await render(
      <div>
        <Hint label="这台 Mac 的时间">按这台 Mac 当前的时区。</Hint>
        <Hint inline label="仍可以开始会话">
          版本可能不配套。
        </Hint>
      </div>,
    )
    const label = screen.getByText('这台 Mac 的时间').element()
    // The inline hint's ⓘ is a mark with a tooltip, not a button: nothing to press.
    expect(screen.container.querySelectorAll('.ui-hint .ui-icon-button')).toHaveLength(0)
    expect(screen.container.querySelectorAll('.ui-hint .ui-hint-more')).toHaveLength(1)
    // One mark at most: none before the words where the ⓘ follows them.
    expect(screen.container.querySelector('.ui-hint-lead')).toBeNull()
    await userEvent.keyboard('{Tab}')
    expect(document.activeElement).toBe(label)
    await expect.poll(openTooltips).toEqual(['按这台 Mac 当前的时区。'])
    expect(document.getElementById(label.getAttribute('aria-describedby')!)?.textContent).toBe('按这台 Mac 当前的时区。')
    await userEvent.keyboard('{Escape}')
    await expect.poll(openTooltips).toEqual([])
  })

  it('names icon buttons by their label, shows a toggle as a neutral press and makes them 44px targets on touch', async () => {
    const screen = await render(<IconButton label="会话信息" icon={SettingsGlyph} pressed />)
    const button = screen.getByRole('button', { name: '会话信息' })
    await expect.element(button).toHaveAttribute('aria-pressed', 'true')
    // On: the hover fill and ink, never the accent.
    expect(style(button.element(), '::before').backgroundColor).toBe('rgba(18, 18, 28, 0.05)')
    expect(style(button.element()).color).toBe('rgb(23, 23, 26)')
    expect(button.element().getBoundingClientRect().width).toBe(28)
    await onTouchScreen(async () => {
      const box = button.element().getBoundingClientRect()
      expect([box.width, box.height]).toEqual([44, 44])
      // Only the box grows: the face keeps its size, centred.
      expect([style(button.element(), '::before').width, style(button.element(), '::before').top]).toEqual(['28px', '8px'])
    })
  })

  it('puts a spinner of the glyph size in place of a busy icon button glyph', async () => {
    const screen = await render(<IconButton label="检查更新" icon={SettingsGlyph} busy />)
    const button = screen.getByRole('button', { name: '检查更新' })
    await expect.element(button).toHaveAttribute('aria-busy', 'true')
    expect(button.element().querySelector('svg')).toBeNull()
    const spinner = button.element().querySelector<HTMLElement>('.ui-spinner')!
    expect(spinner.dataset.size).toBe('16')
    expect(button.element().getBoundingClientRect().width).toBe(28)
  })

  it('shows the trigger of an open menu as a neutral press, like a toggle that is on', async () => {
    const screen = await render(
      <>
        <IconButton label="更多" icon={SettingsGlyph} aria-haspopup="menu" aria-expanded />
        <IconButton label="收起" icon={SettingsGlyph} aria-haspopup="menu" aria-expanded={false} />
      </>,
    )
    const open = screen.getByRole('button', { name: '更多' }).element()
    const closed = screen.getByRole('button', { name: '收起' }).element()
    expect(style(open, '::before').backgroundColor).toBe('rgba(18, 18, 28, 0.05)')
    expect(getComputedStyle(open).color).toBe(getComputedStyle(document.documentElement).color)
    expect(style(closed, '::before').backgroundColor).toBe('rgba(0, 0, 0, 0)')
  })

  it('keeps a 44px target around a box a dense row keeps small, and sets a count past the corner on the surface', async () => {
    const screen = await render(
      <IconButton label="2 项待批准" icon={SettingsGlyph} style={{ minWidth: 0, minHeight: 0 }} badge={<Count value={2} tone="warn" />} />,
    )
    const button = screen.getByRole('button', { name: '2 项待批准' }).element()
    const face = button.getBoundingClientRect()
    const badge = button.querySelector('.ui-icon-button-badge')!
    // The count's corner sits 4px past the face's, on an opaque pill of the surface with a 2px cut-out ring.
    expect([badge.getBoundingClientRect().right - face.right, face.top - badge.getBoundingClientRect().top]).toEqual([4, 4])
    expect(style(badge).backgroundColor).toBe('rgb(255, 255, 255)')
    expect(style(badge).boxShadow).toBe('rgb(255, 255, 255) 0px 0px 0px 2px')
    await onTouchScreen(async () => {
      expect([button.getBoundingClientRect().width, style(button, '::after').width, style(button, '::after').height]).toEqual([
        28,
        '44px',
        '44px',
      ])
    })
  })

  it('draws a secondary button as a soft fill, and outlined (the pop face inside a line-strong ring) as outline or inside a tint', async () => {
    const screen = await render(
      <div>
        <Button>稍后</Button>
        <Button variant="outline">拒绝</Button>
        <Button variant="danger">撤销此设备</Button>
        <InlineNotice tone="warn" title="连接已中断" action={<Button size="xs">重试</Button>} />
      </div>,
    )
    const plain = style(screen.getByRole('button', { name: '稍后' }).element())
    expect([plain.backgroundColor, plain.boxShadow]).toEqual(['rgba(18, 18, 28, 0.05)', 'none'])
    for (const name of ['拒绝', '撤销此设备', '重试']) {
      const outlined = style(screen.getByRole('button', { name }).element())
      expect([outlined.backgroundColor, outlined.boxShadow.startsWith('rgba(18, 18, 28, 0.14) 0px 0px 0px 1px inset')], name).toEqual([
        'rgb(255, 255, 255)',
        true,
      ])
    }
    expect(style(screen.getByRole('button', { name: '撤销此设备' }).element()).color).toBe('rgb(180, 35, 31)')
  })

  it('presses a button to .97 over --m-micro, but not one that opens a menu, and rings the keyboard focus in the accent', async () => {
    const screen = await render(
      <div>
        <Button variant="primary">允许</Button>
        <Button menu>计划</Button>
      </div>,
    )
    const button = screen.getByRole('button', { name: '允许' }).element()
    expect(style(button).transitionProperty).toContain('transform')
    // The press, as the stylesheet declares it: every button but a disabled, busy or menu-opening one.
    const presses: CSSStyleRule[] = []
    const walk = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSStyleRule && /^\.ui-button:active/u.test(rule.selectorText)) presses.push(rule)
        else if (rule instanceof CSSGroupingRule) walk(rule.cssRules)
      }
    }
    for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules)
    expect(presses.map(rule => [rule.style.transform, /\[data-menu\]/u.test(rule.selectorText)])).toContainEqual([
      'scale(var(--s-press))',
      true,
    ])
    // A filled button draws the keyboard ring outside it; a quiet one inside its own edge.
    await userEvent.tab()
    expect(document.activeElement).toBe(button)
    expect([style(button).outlineColor, style(button).outlineWidth, style(button).outlineOffset]).toEqual([
      'rgb(36, 97, 224)',
      '2px',
      '2px',
    ])
    await userEvent.tab()
    expect(style(screen.getByRole('button', { name: '计划' }).element()).outlineOffset).toBe('-2px')
  })

  it('sizes buttons on the scale of 24, 28, 32 and 44', async () => {
    const screen = await render(
      <div>
        {(['xs', 'sm', 'md', 'lg'] as const).map(size => (
          <Button key={size} size={size}>
            {size}
          </Button>
        ))}
      </div>,
    )
    const heights = ['xs', 'sm', 'md', 'lg'].map(
      size => screen.getByRole('button', { name: size }).element().getBoundingClientRect().height,
    )
    expect(heights).toEqual([24, 28, 32, 44])
  })
})
