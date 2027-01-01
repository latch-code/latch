import { useRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import { render } from 'vitest-browser-react'
import { ChevronRightGlyph, Icon, Suggest, SuggestPanel } from '../src/index.ts'

function Fixture({ choose = () => {}, top = false }: { choose?: (id: string) => void; top?: boolean }) {
  const anchor = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(true)
  const [active, setActive] = useState<string>()
  const [query, setQuery] = useState('')
  return (
    <>
      <div style={{ height: top ? 8 : 420 }} />
      <div ref={anchor} style={{ width: 480 }}>
        <textarea
          onChange={event => setQuery(event.target.value)}
          aria-label="消息"
          onFocus={() => setOpen(true)}
          aria-controls="suggest"
          aria-activedescendant={active}
        />
      </div>
      <Suggest
        id="suggest"
        listKey={query}
        header={<div>分类</div>}
        label="命令"
        anchorRef={anchor}
        open={open}
        activeId={active}
        onDismiss={() => setOpen(false)}
        onActiveChange={setActive}
        onChoose={choose}
        groups={[
          {
            id: 'commands',
            label: 'Codex',
            items: Array.from({ length: 200 }, (_, index) => ({
              id: `command-${index}`,
              label: `/command-${index}`,
              description: index ? '描述' : '当前不可用',
              disabled: index === 0,
              hint: '<目标>',
              source: 'Codex',
            })),
          },
        ]}
        footer="Tab 补全"
      />
      <button type="button">其他入口</button>
    </>
  )
}

/** 200 rows whose labels say how often each row was drawn, kept across the renders of the highlight. */
function countedRows() {
  const drawn: string[] = []
  const items = Array.from({ length: 200 }, (_, index) => ({
    id: `row-${index}`,
    get label() {
      drawn.push(this.id)
      return this.id
    },
  }))
  return { drawn, groups: [{ id: 'rows', items }] }
}

describe('input suggestions', () => {
  it('draws the two rows that change when the highlight moves, and keeps every row answering to the latest handler', async () => {
    const { drawn, groups } = countedRows()
    const choose = vi.fn()
    const view = (active: number) => (
      <SuggestPanel
        id="counted"
        label="行"
        groups={groups}
        activeId={`row-${active}`}
        onActiveChange={() => {}}
        onChoose={id => choose(id, active)}
      />
    )
    const screen = await render(view(4))
    expect(new Set(drawn).size).toBe(200)
    drawn.length = 0
    await screen.rerender(view(5))
    expect([...new Set(drawn)].toSorted()).toEqual(['row-4', 'row-5'])
    expect([...document.querySelectorAll('[aria-selected="true"]')].map(row => row.id)).toEqual(['row-5'])
    document.getElementById('row-150')!.click()
    expect(choose).toHaveBeenCalledExactlyOnceWith('row-150', 5)
  })

  it.each([
    { width: 390, height: 320 },
    { width: 768, height: 300 },
  ])('keeps the last option reachable in a $width × $height viewport', async viewport => {
    await page.viewport(viewport.width, viewport.height)
    try {
      const choose = vi.fn()
      await render(<Fixture top choose={choose} />)
      await page.getByRole('textbox', { name: '消息' }).click()
      const anchor = document.querySelector('textarea')!.parentElement!
      const top = anchor.getBoundingClientRect().top
      const scroll = window.scrollY
      await page.getByRole('option', { name: '/command-199 ', exact: false }).click()
      expect(choose).toHaveBeenCalledWith('command-199')
      const panel = document.querySelector('.ui-suggest')!.getBoundingClientRect()
      const list = document.querySelector('.ui-suggest-list')!.getBoundingClientRect()
      const last = document.getElementById('command-199')!.getBoundingClientRect()
      expect(panel.top).toBeGreaterThanOrEqual(7)
      expect(panel.bottom).toBeLessThanOrEqual(viewport.height - 7)
      expect(last.top).toBeGreaterThanOrEqual(list.top - 1)
      expect(last.bottom).toBeLessThanOrEqual(list.bottom + 1)
      expect(anchor.getBoundingClientRect().top).toBe(top)
      expect(window.scrollY).toBe(scroll)
      expect(document.activeElement?.getAttribute('aria-label')).toBe('消息')
    } finally {
      await page.viewport(1280, 800)
    }
  })

  it('keeps the header outside the scroll area and starts new results at the top', async () => {
    await render(<Fixture />)
    const input = page.getByRole('textbox', { name: '消息' })
    await input.click()
    const list = document.querySelector<HTMLElement>('.ui-suggest-list')!
    const header = page.getByText('分类', { exact: true }).element()
    expect(list.contains(header)).toBe(false)
    expect(list.parentElement!.contains(header)).toBe(true)
    list.scrollTop = 1000
    expect(list.scrollTop).toBeGreaterThan(0)
    await userEvent.keyboard('/re')
    await expect.poll(() => list.scrollTop).toBe(0)
    expect(document.activeElement).toBe(input.element())
  })

  it('uses the available space below a top-of-page input and keeps options reachable', async () => {
    await render(<Fixture top />)
    await page.getByRole('textbox', { name: '消息' }).click()
    const anchor = document.querySelector('textarea')!.parentElement!.getBoundingClientRect()
    const layer = document.querySelector<HTMLElement>('.ui-suggest')!.getBoundingClientRect()
    expect(layer.top).toBeGreaterThanOrEqual(anchor.bottom + 5)
    expect(layer.bottom).toBeLessThanOrEqual(window.innerHeight - 8)
    expect(document.querySelector('.ui-suggest-list')!.getBoundingClientRect().height).toBeGreaterThan(80)
    await page.getByRole('option', { name: '/command-1 ', exact: false }).first().click()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('消息')
  })

  it('keeps the input focused, shows every option, and suppresses unavailable choices', async () => {
    const choose = vi.fn()
    await render(<Fixture choose={choose} />)
    const input = page.getByRole('textbox', { name: '消息' })
    await input.click()
    await expect.element(page.getByRole('listbox', { name: '命令' })).toBeVisible()
    expect(document.querySelectorAll('.ui-suggest-option')).toHaveLength(200)
    // The driver refuses disabled targets; a synthetic activation must also be harmless.
    document.getElementById('command-0')!.click()
    expect(choose).not.toHaveBeenCalled()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('消息')
    await page.getByRole('option', { name: '/command-1 ', exact: false }).first().click()
    expect(choose).toHaveBeenCalledWith('command-1')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('消息')
  })

  it('anchors above the card without changing layout and closes with an outside press', async () => {
    await render(<Fixture />)
    await page.getByRole('textbox', { name: '消息' }).click()
    const anchor = document.querySelector('textarea')!.parentElement!
    const layer = document.querySelector<HTMLElement>('.ui-suggest')!
    const rectangle = anchor.getBoundingClientRect()
    expect(layer.matches(':popover-open')).toBe(true)
    await Promise.allSettled(layer.getAnimations().map(animation => animation.finished))
    expect(layer.getBoundingClientRect().width).toBe(rectangle.width)
    expect(layer.getBoundingClientRect().bottom).toBeLessThanOrEqual(rectangle.top - 5)
    await page.getByRole('button', { name: '其他入口' }).click()
    expect(layer.matches(':popover-open')).toBe(false)
    expect(anchor.getBoundingClientRect().top).toBe(rectangle.top)
  })

  it('is a sheet across the visible window on a phone, docked on the input, and leaves focus in it', async () => {
    await page.viewport(390, 844)
    try {
      await render(<Fixture />)
      await page.getByRole('textbox', { name: '消息' }).click()
      const anchor = document.querySelector('textarea')!.parentElement!.getBoundingClientRect()
      const layer = document.querySelector<HTMLElement>('.ui-suggest')!
      await expect.poll(() => layer.matches(':popover-open')).toBe(true)
      expect(layer.dataset.sheet).toBe('')
      const box = layer.getBoundingClientRect()
      expect([box.left, box.width]).toEqual([0, 390])
      await expect.poll(() => Math.abs(layer.getBoundingClientRect().bottom - anchor.top)).toBeLessThanOrEqual(1)
      expect(getComputedStyle(layer).borderBottomLeftRadius).toBe('0px')
      expect(document.activeElement?.getAttribute('aria-label')).toBe('消息')
    } finally {
      await page.viewport(1280, 800)
    }
  })

  it('withdraws a top-layer list when its preserved conversation becomes inert', async () => {
    await render(<Fixture />)
    await page.getByRole('textbox', { name: '消息' }).click()
    const anchor = document.querySelector('textarea')!.parentElement!
    anchor.inert = true
    await expect.poll(() => document.querySelector('.ui-suggest')?.matches(':popover-open')).toBe(false)
    await userEvent.keyboard('2')
    expect(document.querySelector('textarea')!.value).toBe('')
  })

  it('runs an inline row action without native title, without choosing the row, and without blurring the input on mouse or touch', async () => {
    const choose = vi.fn()
    const drill = vi.fn()
    const disabledDrill = vi.fn()
    function ActionFixture() {
      const anchor = useRef<HTMLDivElement>(null)
      return (
        <>
          <div style={{ height: 240 }} />
          <div ref={anchor} style={{ width: 360 }}>
            <textarea aria-label="消息" />
          </div>
          <Suggest
            id="dir-suggest"
            label="引用项目文件"
            anchorRef={anchor}
            open
            activeId="dir-0"
            onDismiss={() => {}}
            onActiveChange={() => {}}
            onChoose={choose}
            groups={[
              {
                id: 'files',
                items: [
                  {
                    id: 'dir-0',
                    label: 'tests/',
                    description: 'apps/host',
                    action: { label: '进入目录', icon: <Icon icon={ChevronRightGlyph} size={14} />, onAction: drill },
                  },
                  {
                    id: 'dir-disabled',
                    label: 'locked/',
                    disabled: true,
                    action: { label: '进入目录', icon: <Icon icon={ChevronRightGlyph} size={14} />, onAction: disabledDrill },
                  },
                ],
              },
            ]}
          />
        </>
      )
    }
    await render(<ActionFixture />)
    const input = page.getByRole('textbox', { name: '消息' })
    await input.click()
    const actions = document.querySelectorAll<HTMLElement>('[data-suggest-action]')
    expect(actions).toHaveLength(2)
    expect(actions[0]!.hasAttribute('title')).toBe(false)
    await userEvent.click(actions[0]!)
    expect(drill).toHaveBeenCalledTimes(1)
    expect(choose).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(input.element())
    actions[1]!.click()
    expect(disabledDrill).not.toHaveBeenCalled()
  })
})
