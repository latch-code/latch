import { expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { ChevronRightGlyph, Icon, StatusSlot, SuggestPanel } from '../src/index.ts'
import { onTouchScreen } from './helpers.ts'

it('keeps the status of a row with actions on a touch screen', async () => {
  await onTouchScreen(async () => {
    const screen = await render(
      <div data-status-row="" style={{ width: 200 }}>
        <StatusSlot status="time" time="2 分钟" actions={<button type="button">归档</button>} />
      </div>,
    )
    const slot = screen.container.querySelector('.ui-status-slot')!
    const actions = screen.container.querySelector('.ui-status-swap-actions')!
    expect(getComputedStyle(slot).opacity).toBe('1')
    expect(getComputedStyle(actions).display).toBe('none')
  })
})

it('gives an inline suggestion row action a 44px touch target without choosing the row', async () => {
  await onTouchScreen(async () => {
    const drill = vi.fn()
    const choose = vi.fn()
    const screen = await render(
      <SuggestPanel
        id="touch-suggest"
        label="引用项目文件"
        groups={[
          {
            id: 'files',
            items: [
              {
                id: 'dir-0',
                label: 'tests/',
                action: { label: '进入目录', icon: <Icon icon={ChevronRightGlyph} size={14} />, onAction: drill },
              },
            ],
          },
        ]}
        onActiveChange={() => {}}
        onChoose={choose}
      />,
    )
    const action = screen.container.querySelector<HTMLElement>('[data-suggest-action]')!
    expect(getComputedStyle(action, '::after').inset).not.toBe('auto')
    action.click()
    expect(drill).toHaveBeenCalledTimes(1)
    expect(choose).not.toHaveBeenCalled()
  })
})
