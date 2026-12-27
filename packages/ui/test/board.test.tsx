import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { render } from 'vitest-browser-react'
import { ModeStrip, PickerBoard, Popover, Tooltip, ValuePicker, type MenuTriggerProps } from '../src/index.ts'
import { GALLERY_MODES, GALLERY_SOURCES, galleryLevels } from './gallery/Boards.tsx'
import { press } from './helpers.ts'

const stripTrigger = (props: MenuTriggerProps) => (
  <button {...props} type="button">
    权限
  </button>
)

function Strip({ onChoose, initial = 'ask' }: { onChoose: (value: string) => void; initial?: string }) {
  const [value, setValue] = useState(initial)
  return (
    <Popover label="权限" trigger={stripTrigger}>
      <ModeStrip
        label="什么时候问你？"
        value={value}
        options={GALLERY_MODES.map(mode => (mode.value === 'rule' ? { ...mode, disabledReason: '这台设备不能改' } : mode))}
        onChoose={next => {
          setValue(next)
          onChoose(next)
        }}
      />
    </Popover>
  )
}

const shown = () => document.querySelector('.ui-mode-strip-name')?.textContent
const line = () => document.querySelector('.ui-mode-strip-line')?.textContent

describe('the mode strip', () => {
  it('opens on the chosen mode, previews with the arrows and hover without choosing, and chooses with Enter', async () => {
    const onChoose = vi.fn()
    const screen = await render(<Strip onChoose={onChoose} />)
    await screen.getByRole('button', { name: '权限' }).click()
    const ask = screen.getByRole('radio', { name: '先问你' })
    await expect.element(ask).toHaveFocus()
    await expect.element(ask).toHaveAttribute('aria-checked', 'true')
    expect(shown()).toBe('先问你')
    const height = document.querySelector<HTMLElement>('.ui-mode-strip')!.offsetHeight
    await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}')
    // Moved to the loosest mode: previewed, in amber, not chosen.
    const never = screen.getByRole('radio', { name: '不再询问' })
    await expect.element(never).toHaveFocus()
    expect(shown()).toBe('不再询问')
    expect(line()).toBe('改文件、运行命令都不再问你。')
    expect(never.element().hasAttribute('data-preview')).toBe(true)
    expect(getComputedStyle(never.element()).color).not.toBe(getComputedStyle(ask.element()).color)
    expect(onChoose).not.toHaveBeenCalled()
    // Layout size, not the opening's scale.
    expect(document.querySelector<HTMLElement>('.ui-mode-strip')!.offsetHeight).toBe(height)
    await userEvent.hover(screen.getByRole('radio', { name: '只看不改' }))
    expect(shown()).toBe('只看不改')
    await userEvent.keyboard('{Enter}')
    expect(onChoose).toHaveBeenCalledWith('never')
  })

  it('wraps more than five modes onto a second row of the same segments, the arrows going on through it', async () => {
    const onChoose = vi.fn()
    const options = [
      ...GALLERY_MODES,
      { ...GALLERY_MODES[0]!, value: 'six', label: '六' },
      { ...GALLERY_MODES[1]!, value: 'seven', label: '七' },
    ]
    const screen = await render(<ModeStrip label="什么时候问你？" value="ask" options={options} onChoose={onChoose} />)
    const tops = Array.from(document.querySelectorAll('.ui-mode-strip-option'), option => Math.round(option.getBoundingClientRect().top))
    expect(new Set(tops.slice(0, 5)).size).toBe(1)
    expect(tops[5]).toBeGreaterThan(tops[0]!)
    expect(tops[6]).toBe(tops[5])
    ;(screen.getByRole('radio', { name: '不再询问' }).element() as HTMLElement).focus()
    await userEvent.keyboard('{ArrowRight}')
    await expect.element(screen.getByRole('radio', { name: '六' })).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(onChoose).toHaveBeenCalledWith('six')
  })

  it('keeps a mode that cannot be chosen focusable, with its reason, and never chooses it', async () => {
    const onChoose = vi.fn()
    const screen = await render(<Strip onChoose={onChoose} />)
    await screen.getByRole('button', { name: '权限' }).click()
    const rule = screen.getByRole('radio', { name: '按规则放行' })
    await expect.element(rule).toHaveAttribute('aria-disabled', 'true')
    press(rule)
    await userEvent.keyboard('{ArrowRight}{Enter}')
    expect(onChoose).not.toHaveBeenCalled()
    await expect.element(rule).toHaveAccessibleDescription(/这台设备不能改/u)
  })
})

function Board({
  lazy = false,
  onLevel = () => {},
  onItem = () => {},
}: {
  lazy?: boolean
  onLevel?: (item: string | undefined, level: string) => void
  onItem?: (item: string) => void
}) {
  const [value, setValue] = useState<string | undefined>('lab/beta')
  return (
    <ValuePicker
      label="模型"
      value="face"
      options={[{ value: 'face', label: value ?? '' }]}
      onValueChange={() => {}}
      width="lg"
      panel={
        <PickerBoard
          lazy={lazy}
          label="模型"
          levelsLabel="思考"
          sources={GALLERY_SOURCES}
          value={value}
          levels={galleryLevels}
          onItem={next => {
            setValue(next)
            onItem(next)
          }}
          onLevel={onLevel}
          keyCaps={index => `⌘${index + 1}`}
          pickIndex={event => (event.metaKey && /^Digit[1-9]$/u.test(event.code) ? Number(event.code.slice(5)) - 1 : undefined)}
        />
      }
    />
  )
}

const board = () => document.querySelector<HTMLElement>('.ui-board')!
const levelNames = () => Array.from(document.querySelectorAll('.ui-board-level'), level => level.getAttribute('aria-label'))

describe('the picker board', () => {
  it('does not mount a closed lazy board and reopens on the selected model with keyboard focus', async () => {
    const screen = await render(<Board lazy />)
    const trigger = screen.getByRole('button', { name: /^模型/u })
    expect(board()).toBeNull()
    await trigger.click()
    await expect.element(screen.getByRole('menuitemradio', { name: 'beta' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}{Enter}')
    await expect.poll(() => board()).toBeNull()
    await expect.element(trigger).toHaveFocus()
    await trigger.click()
    await expect.element(screen.getByRole('menuitemradio', { name: 'gamma' })).toHaveFocus()
  })

  it('shows named sources sharing one icon and reports which source the person chose', async () => {
    const onSourceChange = vi.fn()
    const sources = ['Work', 'Personal'].map(name => ({
      id: name,
      label: name,
      icon: GALLERY_SOURCES[1]!.icon,
      items: [{ value: name, label: 'Same model' }],
    }))
    const screen = await render(
      <PickerBoard
        label="Model"
        levelsLabel="Thinking"
        sources={sources}
        sourceLabels
        value="Work"
        onSourceChange={onSourceChange}
        levels={galleryLevels}
        onItem={() => {}}
        onLevel={() => {}}
      />,
    )
    const personal = screen.getByRole('tab', { name: 'Personal' })
    await expect.element(personal).toHaveTextContent('Personal')
    await personal.click()
    expect(onSourceChange).toHaveBeenCalledWith('Personal')
    await expect.element(personal).toHaveAttribute('aria-selected', 'true')
  })

  it('shows a fixed level as text in a short board and keeps keyboard focus on the model', async () => {
    const choose = vi.fn()
    const sources = [{ ...GALLERY_SOURCES[1]!, items: [{ value: 'lab/gamma', label: 'gamma' }] }]
    const screen = await render(
      <ValuePicker
        label="模型"
        value="gamma"
        options={[{ value: 'gamma', label: 'gamma' }]}
        onValueChange={() => {}}
        width="md"
        panel={
          <PickerBoard
            compact
            fixedLevelPlacement="inline"
            focus="levels"
            keepOpen
            label="模型"
            levelsLabel="思考"
            sources={sources}
            value="lab/gamma"
            levels={galleryLevels}
            onItem={choose}
            onLevel={() => {}}
          />
        }
      />,
    )
    const trigger = screen.getByRole('button', { name: /^模型/u })
    await trigger.click()
    const model = page.getByRole('menuitemradio', { name: 'gamma' })
    await expect.element(model).toHaveFocus()
    await expect.element(page.getByRole('group', { name: '思考' }).getByText('默认', { exact: true })).toBeVisible()
    await expect.element(page.getByRole('menuitemradio', { name: '默认' })).not.toBeInTheDocument()
    expect(board().querySelector('.ui-board-levels')).toBeNull()
    expect(board().offsetHeight).toBeLessThan(210)
    await userEvent.keyboard('{ArrowRight}{Enter}')
    expect(choose).toHaveBeenCalledWith('lab/gamma')
    await expect.element(model).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    await expect.element(trigger).toHaveFocus()
  })

  it('opens on the chosen item, and the levels follow the highlight without the board changing size', async () => {
    const screen = await render(<Board />)
    await screen.getByRole('button', { name: /^模型/u }).click()
    await expect.element(screen.getByRole('menuitemradio', { name: 'beta' })).toHaveFocus()
    expect(document.querySelector('.ui-board-source[aria-selected="true"]')?.getAttribute('aria-label')).toBe('Lab · 经 Latch')
    // Rows carry their keys, the first nine only.
    expect(Array.from(document.querySelectorAll('.ui-board-item .ui-kbd'), kbd => kbd.textContent)).toEqual(
      ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(digit => `⌘${digit}`),
    )
    const size = [board().offsetWidth, board().offsetHeight]
    expect(levelNames()).toEqual(['默认', '低', '中', '高'])
    await userEvent.keyboard('{ArrowDown}')
    await expect.element(screen.getByRole('menuitemradio', { name: 'gamma' })).toHaveFocus()
    expect(levelNames()).toEqual(['默认'])
    expect(document.querySelector('.ui-board-note')?.textContent).toBe('用模型默认值')
    expect([board().offsetWidth, board().offsetHeight]).toEqual(size)
  })

  it('keeps the board open on the levels of a chosen item that has them, and closes on a level', async () => {
    const onLevel = vi.fn()
    const onItem = vi.fn()
    const screen = await render(<Board onLevel={onLevel} onItem={onItem} />)
    await screen.getByRole('button', { name: /^模型/u }).click()
    await userEvent.keyboard('{ArrowUp}{Enter}')
    expect(onItem).toHaveBeenCalledWith('lab/alpha')
    await expect.element(screen.getByRole('menuitemradio', { name: '默认' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(onLevel).toHaveBeenCalledWith('lab/alpha', 'medium')
    await expect.poll(() => document.querySelector('.ui-board')?.closest('[popover]')?.matches(':popover-open')).toBe(false)
  })

  it('closes on an item without levels, and takes the printed key for a row', async () => {
    const onItem = vi.fn()
    const screen = await render(<Board onItem={onItem} />)
    await screen.getByRole('button', { name: /^模型/u }).click()
    await userEvent.keyboard('{Meta>}3{/Meta}')
    expect(onItem).toHaveBeenCalledWith('lab/gamma')
    await expect.poll(() => document.querySelector('.ui-board')?.closest('[popover]')?.matches(':popover-open')).toBe(false)
  })

  it('goes between the rail, the list and the levels with the arrows, and searches every source by typing', async () => {
    const screen = await render(<Board />)
    await screen.getByRole('button', { name: /^模型/u }).click()
    await userEvent.keyboard('{ArrowRight}')
    await expect.element(screen.getByRole('menuitemradio', { name: '高' })).toHaveFocus()
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}')
    await expect.element(screen.getByRole('tab', { name: 'Lab · 经 Latch' })).toHaveFocus()
    await userEvent.keyboard('{ArrowUp}')
    await expect.element(screen.getByRole('tab', { name: '最近使用' })).toHaveAttribute('aria-selected', 'true')
    expect(Array.from(document.querySelectorAll('.ui-board-item .ui-menu-item-title'), item => item.textContent)).toEqual([
      'alpha-long-model-name-2026-preview',
    ])
    await userEvent.keyboard('{ArrowRight}')
    await userEvent.keyboard('alph')
    const search = screen.getByRole('searchbox', { name: '搜索模型' })
    await expect.element(search).toHaveFocus()
    await expect.element(search).toHaveValue('alph')
    // Across sources, under each source's name.
    expect(Array.from(document.querySelectorAll('.ui-board-item .ui-menu-item-title'), item => item.textContent)).toEqual([
      'alpha-long-model-name-2026-preview',
      'alpha',
    ])
    await userEvent.keyboard('{Escape}')
    await expect.element(search).toHaveValue('')
    expect(document.querySelector('.ui-board')?.closest('[popover]')?.matches(':popover-open')).toBe(true)
    await userEvent.keyboard('{Escape}')
    await expect.poll(() => document.querySelector('.ui-board')?.closest('[popover]')?.matches(':popover-open')).toBe(false)
    await expect.element(screen.getByRole('button', { name: /^模型/u })).toHaveFocus()
  })

  it('keeps focus in the board when the list it was on is replaced while open, so Escape still closes it', async () => {
    let finishRead: () => void = () => {}
    const response = new Promise<void>(resolve => {
      finishRead = resolve
    })
    function Reading() {
      const [read, setRead] = useState(false)
      const sources = read
        ? [{ id: 'own', label: 'Harness', icon: null, items: [{ value: 'own/large', label: 'Large' }] }]
        : [{ id: 'own', label: 'Harness', icon: null, items: [{ value: 'own', label: '默认模型' }] }]
      return (
        <>
          <ValuePicker
            label="模型"
            value="face"
            options={[{ value: 'face', label: '默认模型' }]}
            onValueChange={() => {}}
            width="lg"
            onOpenChange={open => {
              // As a draft's panel does: opening it starts a read whose answer replaces the rows.
              if (open) void response.then(() => setRead(true))
            }}
            panel={
              <PickerBoard
                label="模型"
                levelsLabel="思考"
                sources={sources}
                value={read ? undefined : 'own'}
                levels={() => ({ value: 'default', options: [{ value: 'default', label: '默认' }] })}
                onItem={() => {}}
                onLevel={() => {}}
              />
            }
          />
        </>
      )
    }
    const screen = await render(<Reading />)
    await screen.getByRole('button', { name: /^模型/u }).click()
    await expect.element(screen.getByRole('menuitemradio', { name: '默认模型' })).toHaveFocus()
    finishRead()
    await expect.element(screen.getByRole('menuitemradio', { name: 'Large' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    await expect.poll(() => document.querySelector('.ui-board')?.closest('[popover]')?.matches(':popover-open')).toBe(false)
    await expect.element(screen.getByRole('button', { name: /^模型/u })).toHaveFocus()
  })

  it('lists a source of several groups under each one’s heading, its note on the heading and only its name on the rail', async () => {
    const hint = '请求由 Latch 在这台 Mac 上转发，用设置里的密钥。'
    const screen = await render(
      <ValuePicker
        label="模型"
        value="face"
        options={[{ value: 'face', label: 'own' }]}
        onValueChange={() => {}}
        width="lg"
        panel={
          <PickerBoard
            label="模型"
            levelsLabel="思考"
            sources={[
              { id: 'own', label: 'Harness', icon: null, items: [{ value: 'own', label: '默认模型' }] },
              {
                id: 'gateway',
                label: 'Latch 网关',
                tip: 'Latch 网关 · 实验性',
                icon: null,
                groups: [
                  {
                    id: 'deepseek',
                    label: 'DeepSeek',
                    tag: <span className="ui-badge">实验性</span>,
                    hint,
                    items: [{ value: 'd/1', label: 'deepseek-chat' }],
                  },
                  { id: 'relay', label: 'Relay', hint, items: [{ value: 'r/1', label: 'relay-model' }] },
                ],
              },
            ]}
            value="own"
            levels={() => ({ value: 'default', options: [{ value: 'default', label: '默认' }] })}
            onItem={() => {}}
            onLevel={() => {}}
          />
        }
      />,
    )
    await screen.getByRole('button', { name: /^模型/u }).click()
    const tab = screen.getByRole('tab', { name: 'Latch 网关', exact: true })
    await expect.element(tab).toHaveAccessibleDescription('Latch 网关 · 实验性')
    await tab.click()
    expect(Array.from(document.querySelectorAll('.ui-board-section'), section => section.getAttribute('aria-label'))).toEqual([
      'DeepSeek',
      'Relay',
    ])
    // Nothing here is chosen, so no row is filled, and the bar on the rail's edge is the shown source's.
    expect(document.querySelectorAll('.ui-board-item[data-highlight]')).toHaveLength(0)
    expect(getComputedStyle(document.querySelector('.ui-board-item')!).backgroundColor).toBe('rgba(0, 0, 0, 0)')
    const bar = (name: string) => getComputedStyle(screen.getByRole('tab', { name, exact: true }).element(), '::after').content
    expect(bar('Latch 网关')).not.toBe('none')
    expect(bar('Harness')).toBe('none')
    expect(document.querySelector('.ui-board-heading')?.textContent).toBe('DeepSeek实验性')
    await expect.element(screen.getByRole('group', { name: 'Relay' })).toHaveAccessibleDescription(hint)
    // Typing searches every group, each under its own heading.
    await userEvent.keyboard('{ArrowRight}')
    await userEvent.keyboard('model')
    expect(Array.from(document.querySelectorAll('.ui-board-section'), section => section.getAttribute('aria-label'))).toEqual(['Relay'])
  })

  it('folds and unfolds groups in a multi-group source, renumbers visible shortcuts, and expands matches while searching', async () => {
    const onItem = vi.fn()
    const multiSources = [
      { id: 'own', label: 'Harness', icon: null, items: [{ value: 'own', label: '默认模型' }] },
      {
        id: 'gateway',
        label: 'Latch 网关',
        icon: null,
        groups: [
          {
            id: 'deepseek',
            label: 'DeepSeek',
            tag: <span className="ui-badge">实验性</span>,
            hint: '由 Latch 转发',
            items: [
              { value: 'd/flash', label: 'deepseek-flash' },
              { value: 'd/pro', label: 'deepseek-v4-pro' },
            ],
          },
          {
            id: 'openai',
            label: 'OpenAI',
            items: [
              { value: 'o/sol', label: 'gpt-6.2-sol' },
              { value: 'o/astra', label: 'gpt-6.2-astra' },
            ],
          },
          {
            id: 'anthropic',
            label: 'Anthropic',
            items: [{ value: 'a/sonnet', label: 'claude-sonnet' }],
          },
        ],
      },
    ]
    function MultiGroup() {
      const [value, setValue] = useState('o/astra')
      return (
        <ValuePicker
          label="模型"
          value="face"
          options={[{ value: 'face', label: value }]}
          onValueChange={() => {}}
          width="lg"
          panel={
            <PickerBoard
              keepOpen
              label="模型"
              levelsLabel="思考"
              sources={multiSources}
              value={value}
              levels={() => ({ value: 'default', options: [{ value: 'default', label: '默认' }] })}
              onItem={next => {
                setValue(next)
                onItem(next)
              }}
              onLevel={() => {}}
              keyCaps={index => `⌘${index + 1}`}
              pickIndex={event => (event.metaKey && /^Digit[1-9]$/u.test(event.code) ? Number(event.code.slice(5)) - 1 : undefined)}
            />
          }
        />
      )
    }
    const screen = await render(<MultiGroup />)
    await screen.getByRole('button', { name: /^模型/u }).click()
    await expect.element(screen.getByRole('menuitemradio', { name: 'gpt-6.2-astra' })).toHaveFocus()
    // Folding DeepSeek hides its rows, shows its count, and shifts shortcuts onto the remaining visible rows.
    const deepseek = screen.getByRole('button', { name: /DeepSeek/u })
    await expect.element(deepseek).toHaveAttribute('aria-expanded', 'true')
    await deepseek.click()
    await expect.element(deepseek).toHaveAttribute('aria-expanded', 'false')
    expect(deepseek.element().querySelector('.ui-board-heading-meta')?.textContent).toBe('2')
    await expect.poll(() => document.querySelector<HTMLElement>('[data-value="d/flash"]')?.checkVisibility()).toBeFalsy()
    expect(
      Array.from(document.querySelectorAll('.ui-board-section:not([data-folded]) .ui-board-item .ui-kbd'), kbd => kbd.textContent),
    ).toEqual(['⌘1', '⌘2', '⌘3'])
    await userEvent.keyboard('{Meta>}1{/Meta}')
    expect(onItem).toHaveBeenCalledWith('o/sol')
    // Folding the group that holds the chosen model marks its heading as current and shows its check and count.
    const openai = screen.getByRole('button', { name: /OpenAI/u })
    await openai.click()
    await expect.element(openai).toHaveAttribute('aria-expanded', 'false')
    expect(openai.element().hasAttribute('data-current')).toBe(true)
    expect(openai.element().querySelector('.ui-board-heading-check')).not.toBeNull()
    expect(openai.element().querySelector('.ui-board-heading-meta')?.textContent).toBe('2')
    // Folding every group never shows the empty-list fallback, and keyboard navigation steps cleanly across headings.
    const anthropic = screen.getByRole('button', { name: /Anthropic/u })
    await anthropic.click()
    await expect.element(anthropic).toHaveAttribute('aria-expanded', 'false')
    expect(document.querySelector('.ui-board-empty')).toBeNull()
    await userEvent.keyboard('{ArrowUp}')
    await expect.element(openai).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    await expect.element(openai).toHaveAttribute('aria-expanded', 'true')
    await userEvent.keyboard('{ArrowDown}')
    await expect.element(screen.getByRole('menuitemradio', { name: 'gpt-6.2-sol' })).toHaveFocus()
    // Typing searches across folded groups and reveals matches, then Escape restores the folded state.
    await userEvent.keyboard('flash')
    const flash = screen.getByRole('menuitemradio', { name: 'deepseek-flash' })
    await expect.element(flash).toBeVisible()
    await userEvent.keyboard('{Escape}')
    await expect.element(screen.getByRole('button', { name: /DeepSeek/u })).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps folding and the group note separate on a phone when a source has several groups', async () => {
    const screen = await render(
      <PickerBoard
        label="模型"
        levelsLabel="思考"
        layout="sheet"
        sources={[
          {
            id: 'gateway',
            label: 'Latch 网关',
            icon: null,
            groups: [
              {
                id: 'deepseek',
                label: 'DeepSeek',
                hint: '请求由 Latch 转发。',
                note: { lead: '请求由 Latch 转发。协议转换，实验性。', fold: { label: '略去或受限', items: ['音频'] } },
                items: [{ value: 'd/1', label: 'deepseek-chat' }],
              },
              {
                id: 'openai',
                label: 'OpenAI',
                hint: '请求由 Latch 转发。',
                items: [{ value: 'o/1', label: 'gpt-6' }],
              },
            ],
          },
        ]}
        value="o/1"
        levels={() => ({ value: 'default', options: [{ value: 'default', label: '默认' }] })}
        onItem={() => {}}
        onLevel={() => {}}
      />,
    )
    const fold = screen.getByRole('button', { name: /^DeepSeek(?:\s+\d+)?$/u })
    const info = screen.getByRole('button', { name: 'DeepSeek · 说明' })
    await fold.click()
    await expect.element(fold).toHaveAttribute('aria-expanded', 'false')
    expect(document.querySelector('.ui-board-hint')).toBeNull()
    await info.click()
    await expect.element(info).toHaveAttribute('aria-expanded', 'true')
    expect(document.querySelector('.ui-board-hint p')?.textContent).toBe('请求由 Latch 转发。协议转换，实验性。')
    await fold.click()
    await expect.element(fold).toHaveAttribute('aria-expanded', 'true')
  })

  it('supports controlled foldedGroups and focuses the folded group holding the chosen item on open', async () => {
    const onGroupFold = vi.fn()
    function Controlled() {
      const [folded, setFolded] = useState<string[]>(['openai'])
      return (
        <ValuePicker
          label="模型"
          value="face"
          options={[{ value: 'face', label: 'gpt-6.2-astra' }]}
          onValueChange={() => {}}
          width="lg"
          panel={
            <PickerBoard
              label="模型"
              levelsLabel="思考"
              sources={[
                {
                  id: 'gateway',
                  label: 'Latch 网关',
                  icon: null,
                  groups: [
                    { id: 'deepseek', label: 'DeepSeek', items: [{ value: 'd/1', label: 'deepseek-chat' }] },
                    { id: 'openai', label: 'OpenAI', items: [{ value: 'o/astra', label: 'gpt-6.2-astra' }] },
                  ],
                },
              ]}
              foldedGroups={folded}
              onGroupFold={(id, next) => {
                onGroupFold(id, next)
                setFolded(current => (next ? [...current, id] : current.filter(item => item !== id)))
              }}
              value="o/astra"
              levels={() => ({
                value: 'high',
                options: [
                  { value: 'default', label: '默认' },
                  { value: 'high', label: '高' },
                ],
              })}
              onItem={() => {}}
              onLevel={() => {}}
            />
          }
        />
      )
    }
    const screen = await render(<Controlled />)
    await screen.getByRole('button', { name: /^模型/u }).click()
    const openai = screen.getByRole('button', { name: /OpenAI/u })
    await expect.element(openai).toHaveFocus()
    await expect.element(openai).toHaveAttribute('aria-expanded', 'false')
    expect(levelNames()).toEqual(['默认', '高'])
    await userEvent.keyboard('{Enter}')
    expect(onGroupFold).toHaveBeenCalledWith('openai', false)
    await expect.element(openai).toHaveAttribute('aria-expanded', 'true')
  })

  it('shows a long note on a phone as its lead, with its list folded behind one row', async () => {
    const screen = await render(
      <PickerBoard
        label="模型"
        levelsLabel="思考"
        layout="sheet"
        sources={[
          { id: 'own', label: 'Harness', icon: null, items: [{ value: 'own', label: '默认模型' }] },
          {
            id: 'gateway',
            label: 'Latch 网关',
            icon: null,
            groups: [
              {
                id: 'deepseek',
                label: 'DeepSeek',
                hint: '请求由 Latch 转发。协议转换，实验性：略去或受限的有音频、引用标注。',
                note: { lead: '请求由 Latch 转发。协议转换，实验性。', fold: { label: '略去或受限', items: ['音频', '引用标注'] } },
                items: [{ value: 'd/1', label: 'deepseek-chat' }],
              },
            ],
          },
        ]}
        value="own"
        levels={() => ({ value: 'default', options: [{ value: 'default', label: '默认' }] })}
        onItem={() => {}}
        onLevel={() => {}}
      />,
    )
    await screen.getByRole('tab', { name: 'Latch 网关' }).click()
    await screen.getByRole('button', { name: /DeepSeek/u }).click()
    const note = document.querySelector<HTMLElement>('.ui-board-hint')!
    expect(note.querySelector('p')?.textContent).toBe('请求由 Latch 转发。协议转换，实验性。')
    const fold = screen.getByRole('button', { name: /略去或受限/u })
    await expect.element(fold).toHaveAttribute('aria-expanded', 'false')
    expect(note.querySelector('li')?.checkVisibility()).toBeFalsy()
    await fold.click()
    await expect
      .poll(() => Array.from(note.querySelectorAll('li'), item => item.checkVisibility() && item.textContent))
      .toEqual(['音频', '引用标注'])
  })

  it('opens on the levels when its trigger asks', async () => {
    const screen = await render(
      <ValuePicker
        label="思考"
        value="face"
        options={[{ value: 'face', label: '高' }]}
        onValueChange={() => {}}
        panel={
          <PickerBoard
            label="模型"
            levelsLabel="思考"
            sources={GALLERY_SOURCES}
            value="lab/beta"
            levels={galleryLevels}
            focus="levels"
            onItem={() => {}}
            onLevel={() => {}}
          />
        }
      />,
    )
    await screen.getByRole('button', { name: /^思考/u }).click()
    await expect.element(page.getByRole('menuitemradio', { name: '高' })).toHaveFocus()
  })

  it('with keepOpen and a foot: stays open through an item, a level and the foot, opens on the foot when asked, and Escape closes', async () => {
    const onItem = vi.fn()
    const onLevel = vi.fn()
    const onMode = vi.fn()
    function Footed() {
      const [mode, setMode] = useState('ask')
      return (
        <ValuePicker
          label="模型"
          value="face"
          options={[{ value: 'face', label: 'beta' }]}
          onValueChange={() => {}}
          width="lg"
          mark={<span data-testid="mark">{mode}</span>}
          pending
          panel={
            <PickerBoard
              keepOpen
              focus="foot"
              label="模型"
              levelsLabel="思考"
              sources={GALLERY_SOURCES}
              value="lab/beta"
              levels={galleryLevels}
              onItem={onItem}
              onLevel={onLevel}
              foot={
                <ModeStrip
                  compact
                  label="权限"
                  value={mode}
                  options={GALLERY_MODES}
                  onChoose={next => {
                    setMode(next)
                    onMode(next)
                  }}
                />
              }
            />
          }
        />
      )
    }
    const open = () => document.querySelector('.ui-board')?.closest('[popover]')?.matches(':popover-open')
    const screen = await render(<Footed />)
    // The mark stays while the trigger waits on a write; the second value (trailing) would not.
    await expect.element(screen.getByTestId('mark')).toBeVisible()
    await screen.getByRole('button', { name: /^模型/u }).click()
    await expect.element(page.getByRole('radio', { name: '先问你' })).toHaveFocus()
    await userEvent.keyboard('{ArrowRight}{Enter}')
    expect(onMode).toHaveBeenCalledWith('rule')
    expect(open()).toBe(true)
    await page.getByRole('menuitemradio', { name: 'alpha' }).click()
    expect(onItem).toHaveBeenCalledWith('lab/alpha')
    await page.getByRole('menuitemradio', { name: '高' }).click()
    expect(onLevel).toHaveBeenCalled()
    expect(open()).toBe(true)
    // The foot runs under all three columns, inside the layer.
    const foot = document.querySelector<HTMLElement>('.ui-board-foot')!.getBoundingClientRect()
    const whole = board().getBoundingClientRect()
    expect(Math.round(foot.width)).toBe(Math.round(whole.width))
    expect(document.querySelector('.ui-mode-strip-shown')?.textContent).toContain('按规则放行')
    await userEvent.keyboard('{Escape}')
    await expect.poll(open).toBe(false)
  })

  it('opens on a search asked for (a slash argument), with the field filled and focused', async () => {
    function Asked() {
      const [request, setRequest] = useState<{ query: string; revision: number }>()
      return (
        <>
          <button type="button" onClick={() => setRequest({ query: 'gam', revision: 1 })}>
            ask
          </button>
          <ValuePicker
            label="模型"
            value="face"
            options={[{ value: 'face', label: 'beta' }]}
            onValueChange={() => {}}
            searchRequest={request}
            panel={
              <PickerBoard
                label="模型"
                levelsLabel="思考"
                sources={GALLERY_SOURCES}
                value="lab/beta"
                levels={galleryLevels}
                query={request}
                onItem={() => {}}
                onLevel={() => {}}
              />
            }
          />
        </>
      )
    }
    const screen = await render(<Asked />)
    await screen.getByRole('button', { name: 'ask' }).click()
    const search = screen.getByRole('searchbox', { name: '搜索模型' })
    await expect.element(search).toHaveFocus()
    await expect.element(search).toHaveValue('gam')
    expect(Array.from(document.querySelectorAll('.ui-board-item .ui-menu-item-title'), item => item.textContent)).toEqual(['gamma'])
    // The search it was asked to open on is not the person's typing: Escape closes the board over it at once.
    await userEvent.keyboard('{Escape}')
    await expect.poll(() => document.querySelector('.ui-board')?.closest('[popover]')?.matches(':popover-open')).toBe(false)
  })

  it('closes a sheet over the search it was opened on, as the popover does', async () => {
    // A sheet is a dialog that no layer key handler closes, and Chromium's own Escape in a search field clears it.
    function Asked() {
      const [request, setRequest] = useState<{ query: string; revision: number }>()
      return (
        <>
          <button type="button" onClick={() => setRequest({ query: 'gam', revision: 1 })}>
            ask
          </button>
          <ValuePicker
            label="模型"
            value="face"
            variant="row"
            options={[{ value: 'face', label: 'beta' }]}
            onValueChange={() => {}}
            searchRequest={request}
            panel={
              <PickerBoard
                label="模型"
                levelsLabel="思考"
                layout="sheet"
                sources={GALLERY_SOURCES}
                value="lab/beta"
                levels={galleryLevels}
                query={request}
                onItem={() => {}}
                onLevel={() => {}}
              />
            }
          />
        </>
      )
    }
    const screen = await render(<Asked />)
    await screen.getByRole('button', { name: 'ask' }).click()
    const search = screen.getByRole('searchbox', { name: '搜索模型' })
    await expect.element(search).toHaveValue('gam')
    await userEvent.click(search)
    await userEvent.keyboard('{Escape}')
    await expect.poll(() => document.querySelector('dialog[open] .ui-board')).toBeNull()
  })

  it('opens in one place from either of two triggers placed against the same element', async () => {
    const first = (trigger: HTMLElement) => trigger.parentElement!.querySelector<HTMLElement>('.first')!
    const screen = await render(
      <div style={{ display: 'flex', gap: 120, padding: 40 }}>
        {(['first', 'second'] as const).map(name => (
          <ValuePicker
            key={name}
            label={name}
            className={name}
            value="face"
            options={[{ value: 'face', label: name }]}
            onValueChange={() => {}}
            anchor={first}
            panel={<p>panel</p>}
          />
        ))}
      </div>,
    )
    const left = async (name: string) => {
      await screen.getByRole('button', { name: new RegExp(`^${name}`, 'u') }).click()
      await expect.poll(() => document.querySelector('[popover]:popover-open')?.getBoundingClientRect().left).toBeDefined()
      const value = document.querySelector('[popover]:popover-open')!.getBoundingClientRect().left
      await userEvent.keyboard('{Escape}')
      return value
    }
    expect(await left('second')).toBe(await left('first'))
  })

  it('keeps one desktop height whether a model adds a foot setting or not, and hides a trigger tooltip while its popover is open', async () => {
    function DynamicFoot() {
      const [foot, setFoot] = useState(true)
      return (
        <Popover
          label="模型"
          size="lg"
          trigger={props => (
            <Tooltip content="悬浮说明">
              <button {...props} type="button">
                模型入口
              </button>
            </Tooltip>
          )}>
          <PickerBoard
            label="模型"
            levelsLabel="思考"
            keepOpen
            sources={GALLERY_SOURCES}
            value="lab/beta"
            levels={galleryLevels}
            foot={foot ? <div>速度设置</div> : undefined}
            onItem={() => setFoot(current => !current)}
            onLevel={() => {}}
          />
        </Popover>
      )
    }
    const screen = await render(<DynamicFoot />)
    const trigger = screen.getByRole('button', { name: '模型入口' })
    await trigger.click()
    await expect.poll(() => board()?.getBoundingClientRect().height).toBe(400)
    expect(document.querySelector('.ui-tooltip:popover-open')).toBeNull()
    await userEvent.hover(trigger)
    expect(document.querySelector('.ui-tooltip:popover-open')).toBeNull()
    await screen.getByRole('menuitemradio', { name: 'alpha' }).click()
    await expect.poll(() => board().hasAttribute('data-foot')).toBe(false)
    expect(board().getBoundingClientRect().height).toBe(400)
  })
})
