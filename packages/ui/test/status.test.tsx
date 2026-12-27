import { StrictMode, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-react'
import { Circle, CircleDot } from 'lucide-react'
import {
  Count,
  Icon,
  LiveChanges,
  LiveScope,
  Spinner,
  StatusGlyph,
  StatusPill,
  StatusSlot,
  StatusWord,
  StatusWords,
  setReducedMotion,
  useLiveMount,
  useLivePrevious,
  type SlotStatus,
  CheckGlyph,
  TerminalGlyph,
} from '../src/index.ts'
import { emulateMedia } from './helpers.ts'

const frames = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))

/** The CSS animation running on `element`, if any. */
function animation(element: Element): CSSAnimation | undefined {
  return element.getAnimations().find((item): item is CSSAnimation => item instanceof CSSAnimation)
}
async function expectSpinnersInPhase(elements: Element[]): Promise<void> {
  const turns = () => elements.map(animation)
  await expect
    .poll(() =>
      turns().map(turn => {
        const start = turn?.startTime
        return typeof start === 'number' ? start % 800 : null
      }),
    )
    .toEqual(elements.map(() => 0))
  const running = turns()
  expect(running.map(turn => turn?.playState)).toEqual(elements.map(() => 'running'))
  const [first, ...peers] = running.map(turn => turn!.effect!.getComputedTiming().progress)
  expect(first).not.toBeNull()
  for (const peer of peers) expect(peer).toBeCloseTo(first!, 6)
}
/** The duration and curve an element animates with. */
function timing(element: Element): { duration: string; easing: string } {
  const style = getComputedStyle(element)
  return { duration: style.animationDuration, easing: style.animationTimingFunction }
}
function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

/** Emulates `prefers-reduced-motion: reduce` for the duration of `run`. */
function reducedMotion(run: () => Promise<void>): Promise<void> {
  return emulateMedia({ 'prefers-reduced-motion': 'reduce' }, run)
}

/** `epoch` stands for the page's resynchronization epoch: a change made under a new epoch was not seen live. */
function Live({ epoch, children }: { epoch: number; children: ReactNode }) {
  return <LiveChanges value={epoch}>{children}</LiveChanges>
}

const slot = (epoch: number, status: SlotStatus) => (
  <Live epoch={epoch}>
    <StatusSlot status={status} time="2 分钟" />
  </Live>
)

/** A row that shows its waiting count only above zero, as the sidebar's 等你处理 row does. */
function Waiting({ value }: { value: number }) {
  const before = useLivePrevious(value)
  return <div>{value > 0 && <Count value={value} tone="warn" from={before} />}</div>
}

type ProcessState = 'running' | 'completed'

/** A process row: its glyph and the words of its state. */
const row = (epoch: number, state: ProcessState) => (
  <Live epoch={epoch}>
    <StatusGlyph running={state === 'running'} size={14}>
      <Icon icon={TerminalGlyph} size={16} />
    </StatusGlyph>
    <StatusWords state={state}>{state === 'running' ? '执行中' : '完成'}</StatusWords>
  </Live>
)

const step = (epoch: number, state: 'pending' | 'in_progress' | 'completed') => (
  <Live epoch={epoch}>
    <StatusGlyph state={state}>
      <Icon icon={state === 'completed' ? CheckGlyph : state === 'in_progress' ? CircleDot : Circle} size={14} />
    </StatusGlyph>
  </Live>
)

describe('status words', () => {
  it('says a state in 12/16·500 words with tabular digits, after its 12px glyph in the colour of what it means', async () => {
    const screen = await render(
      <div>
        <StatusWord tone="waiting">等你处理</StatusWord>
        <StatusWord tone="running">运行中 1:12</StatusWord>
        <StatusWord tone="failed">失败</StatusWord>
        <StatusWord tone="done">已完成</StatusWord>
        <StatusWord tone="warn">不可用</StatusWord>
        <StatusWord>已取消</StatusWord>
      </div>,
    )
    const words = Array.from(screen.container.querySelectorAll<HTMLElement>('.ui-status-word'))
    const style = (element: Element) => getComputedStyle(element)
    expect(words.map(item => [item.textContent, style(item).color])).toEqual([
      ['等你处理', 'rgb(136, 74, 6)'],
      ['运行中 1:12', 'rgb(23, 23, 26)'],
      ['失败', 'rgb(180, 35, 31)'],
      ['已完成', 'rgb(23, 23, 26)'],
      ['不可用', 'rgb(136, 74, 6)'],
      ['已取消', 'rgb(86, 86, 95)'],
    ])
    expect(
      words.every(item => style(item).fontSize === '12px' && style(item).lineHeight === '16px' && style(item).fontWeight === '500'),
    ).toBe(true)
    expect(style(words[1]!).fontVariantNumeric).toBe('tabular-nums')
    // Waiting has the shield in the amber of icons, running the spinner, failed circle-alert, done a check; the rest none.
    const glyph = (index: number) => words[index]!.querySelector('.ui-status-word-glyph')
    expect(glyph(0)?.classList.contains('latch-glyph-shield')).toBe(true)
    expect(style(glyph(0)!).color).toBe('rgb(196, 111, 6)')
    expect(glyph(1)?.classList.contains('ui-spinner')).toBe(true)
    expect(glyph(1)?.getAttribute('data-size')).toBe('12')
    expect(glyph(2)?.classList.contains('latch-glyph-alert')).toBe(true)
    expect(glyph(3)?.classList.contains('latch-glyph-check')).toBe(true)
    expect([glyph(4), glyph(5)]).toEqual([null, null])
    // Glyphs are decorative: the words say the state.
    expect(
      words.flatMap(item => Array.from(item.querySelectorAll('svg, .ui-spinner'), element => element.getAttribute('aria-hidden'))),
    ).toEqual(Array(4).fill('true'))
  })

  it('draws a StatusPill as a status word without a pill, red with circle-alert for a risk', async () => {
    const screen = await render(
      <div>
        <StatusPill>已取消</StatusPill>
        <StatusPill tone="err">高风险</StatusPill>
      </div>,
    )
    const [neutral, risk] = Array.from(screen.container.querySelectorAll<HTMLElement>('.ui-status-word'))
    expect([neutral?.dataset.tone, risk?.dataset.tone]).toEqual(['neutral', 'failed'])
    expect(getComputedStyle(risk!).backgroundColor).toBe('rgba(0, 0, 0, 0)')
    expect(risk?.querySelector('.latch-glyph-alert')).not.toBeNull()
  })
})

describe('the spinner', () => {
  it('is a ring of its colour at 22% with one full quarter, 12 to 20 wide, turning once every 800ms in 24 steps', async () => {
    const screen = await render(
      <div style={{ color: 'rgb(23, 23, 26)' }}>
        <Spinner size={12} />
        <Spinner size={14} />
        <Spinner size={16} />
        <Spinner size={20} />
      </div>,
    )
    const spinners = Array.from(screen.container.querySelectorAll<HTMLElement>('.ui-spinner'))
    // The box, not its turning bounds.
    expect(spinners.map(item => item.offsetWidth)).toEqual([12, 14, 16, 20])
    const style = getComputedStyle(spinners[0]!)
    expect([style.borderTopColor, style.borderRightColor]).toEqual(['rgb(23, 23, 26)', 'color(srgb 0.0901961 0.0901961 0.101961 / 0.22)'])
    // 1.5px (whole device pixels at a ratio of 1), and 2px at 20.
    expect(parseFloat(style.borderTopWidth)).toBeGreaterThanOrEqual(1)
    expect(getComputedStyle(spinners[3]!).borderTopWidth).toBe('2px')
    const turn = animation(spinners[0]!)
    expect([turn?.animationName, turn?.effect?.getTiming().duration, turn?.effect?.getTiming().iterations]).toEqual([
      'ui-spin',
      800,
      Infinity,
    ])
    // 30 steps a second, as the working shimmer: the window draws at that rate, not the display's, while only it moves.
    expect(style.animationTimingFunction).toBe('steps(24)')
    expect(spinners.every(item => item.getAttribute('aria-hidden') === 'true')).toBe(true)
  })

  it('turns every spinner on the page in one phase, whenever it mounted and however long its first frame took', async () => {
    const first = await render(<Spinner size={12} />)
    await pause(130)
    const second = await render(<Spinner size={12} />)
    // A busy page: the second spinner's turn starts several frames after it mounted.
    const busy = performance.now() + 120
    while (performance.now() < busy);
    const turns = [first, second].map(screen => animation(screen.container.querySelector('.ui-spinner')!)!)
    await Promise.all(turns.map(turn => turn.ready))
    // Pinned to whole turns on the document timeline, so the phase does not depend on when either frame came.
    await expect.poll(() => turns.map(turn => (turn.startTime as number) % 800)).toEqual([0, 0])
    const [a, b] = turns.map(turn => turn.effect!.getComputedTiming().progress!)
    expect(a).toBeCloseTo(b!, 6)
    expect(turns.map(turn => turn.playState)).toEqual(['running', 'running'])
    // The pinned turn still pauses out of view and runs again in view.
    const element = second.container.querySelector('.ui-spinner')!
    element.setAttribute('data-offscreen', '')
    await expect.poll(() => turns[1]!.playState).toBe('paused')
    element.removeAttribute('data-offscreen')
    await expect.poll(() => turns[1]!.playState).toBe('running')
  })

  it.each(['system', 'device'] as const)('does not enumerate animations when %s motion is reduced at mount', async preference => {
    let spinner: Element | undefined
    const mount = async () => {
      const lookups = vi.spyOn(Element.prototype, 'getAnimations')
      try {
        const screen = await render(<Spinner label="正在载入" />)
        spinner = screen.getByRole('img', { name: '正在载入' }).element()
        expect(lookups.mock.contexts.filter(element => element === spinner)).toHaveLength(0)
        expect(getComputedStyle(spinner).borderTopColor).not.toBe(getComputedStyle(spinner).borderRightColor)
      } finally {
        lookups.mockRestore()
      }
    }
    if (preference === 'system') await reducedMotion(mount)
    else {
      setReducedMotion(true)
      try {
        await mount()
      } finally {
        setReducedMotion(false)
      }
    }
    // The ring is still mounted when the preference is restored.
    await expect.poll(() => animation(spinner!)?.playState).toBe('running')
  })

  it.each(['system', 'device'] as const)('restores a common phase after %s motion was reduced', async preference => {
    const mount = async () => (await render(<Spinner />)).container.querySelector('.ui-spinner')!
    const first = await mount()
    await expectSpinnersInPhase([first])
    const original = animation(first)!
    const reduced: Element[] = []
    const mountWhileReduced = async () => {
      reduced.push(await mount())
      await pause(130)
      reduced.push(await mount())
      await frames()
      if (preference === 'system') expect(animation(first)).toBeUndefined()
      else expect(original.playState).toBe('finished')
    }
    if (preference === 'system') await reducedMotion(mountWhileReduced)
    else {
      setReducedMotion(true)
      try {
        await mountWhileReduced()
      } finally {
        setReducedMotion(false)
      }
    }
    const reference = await mount()
    await expectSpinnersInPhase([first, ...reduced, reference])
    expect(animation(first) === original).toBe(preference === 'device')
  })

  it('keeps a single motion observer for mounted spinners and releases it after Strict Mode cleanup', async () => {
    const observers = new Set<MutationObserver>()
    const observe = MutationObserver.prototype.observe
    const disconnect = MutationObserver.prototype.disconnect
    const observes = vi.spyOn(MutationObserver.prototype, 'observe').mockImplementation(function (this: MutationObserver, root, options) {
      if (root === document.documentElement && options?.attributeFilter?.includes('data-motion')) observers.add(this)
      observe.call(this, root, options)
    })
    const disconnects = vi.spyOn(MutationObserver.prototype, 'disconnect').mockImplementation(function (this: MutationObserver) {
      observers.delete(this)
      disconnect.call(this)
    })
    const mount = () =>
      render(
        <StrictMode>
          <Spinner />
        </StrictMode>,
      )
    try {
      const first = await mount()
      const second = await mount()
      expect(observers.size).toBe(1)
      await first.unmount()
      expect(observers.size).toBe(1)
      await second.unmount()
      expect(observers.size).toBe(0)
    } finally {
      disconnects.mockRestore()
      observes.mockRestore()
    }
  })

  it('pauses out of view and stops on its still frame under reduced motion', async () => {
    const screen = await render(
      <>
        <Spinner label="可见" />
        <div style={{ height: 80, overflow: 'auto' }} data-testid="scroller">
          <div style={{ height: 400 }} />
          <Spinner size={12} />
        </div>
      </>,
    )
    const reference = screen.getByRole('img', { name: '可见' }).element()
    const scroller = screen.getByTestId('scroller').element()
    const spinner = scroller.querySelector<HTMLElement>('.ui-spinner')!
    await expect.poll(() => spinner.hasAttribute('data-offscreen')).toBe(true)
    await expect.poll(() => animation(spinner)?.playState).toBe('paused')
    const lookups = vi.spyOn(Element.prototype, 'getAnimations')
    try {
      setReducedMotion(true)
      await frames()
      setReducedMotion(false)
      await frames()
      expect(lookups.mock.contexts).not.toContain(spinner)
    } finally {
      setReducedMotion(false)
      lookups.mockRestore()
    }
    expect(animation(spinner)?.playState).toBe('paused')
    scroller.scrollTop = 400
    await expectSpinnersInPhase([reference, spinner])
    await reducedMotion(async () => {
      await pause(50)
      expect(spinner.getAnimations()).toHaveLength(0)
      // The still frame still reads as waiting: the faint ring with its full quarter.
      expect(getComputedStyle(spinner).borderTopColor).not.toBe(getComputedStyle(spinner).borderRightColor)
    })
  })
})

describe('the status slot', () => {
  it('shows one thing per status in the vocabulary: 运行中, 等你处理, 失败, the unread check or the time', async () => {
    const screen = await render(
      <div>
        <StatusSlot status="running" />
        <StatusSlot status="waiting" />
        <StatusSlot status="failed" />
        <StatusSlot status="unread" />
        <StatusSlot status="time" time="周三" dateTime="2026-10-21T09:15:00+08:00" />
        <StatusSlot status="none" time="09:15" />
        <StatusSlot status="failed" failed="权限已变化" />
        <StatusSlot status="running" running="运行中 1:12" />
        <StatusSlot status="attention" attention="没有动静 3 分钟" />
        <StatusSlot status="ended" ended="已停止" />
      </div>,
    )
    const slots = Array.from(screen.container.querySelectorAll('.ui-status-slot'))
    expect(slots.map(item => item.getAttribute('aria-hidden'))).toEqual(Array(10).fill('true'))
    expect(slots.map(item => item.textContent)).toEqual([
      '运行中',
      '等你处理',
      '失败',
      '',
      '周三',
      '',
      '权限已变化',
      '运行中 1:12',
      '没有动静 3 分钟',
      '已停止',
    ])
    expect(slots.map(item => item.querySelector('.ui-status-word')?.getAttribute('data-tone') ?? null)).toEqual([
      'running',
      'waiting',
      'failed',
      null,
      null,
      null,
      'failed',
      'running',
      'warn',
      'neutral',
    ])
    expect(slots[8]?.querySelector('svg')).toBeNull()
    // Unread is a 12px ink check; the time is faint, at the regular weight.
    const check = slots[3]?.querySelector('.ui-status-unread')
    expect(check?.classList.contains('latch-glyph-check')).toBe(true)
    expect(getComputedStyle(check!).color).toBe('rgb(23, 23, 26)')
    const time = slots[4]?.querySelector('time')
    expect([time?.getAttribute('dateTime'), getComputedStyle(time!).color, getComputedStyle(time!).fontWeight]).toEqual([
      '2026-10-21T09:15:00+08:00',
      'rgb(102, 102, 111)',
      '400',
    ])
  })

  it('cross-fades a change of status over --m-micro, only when the page saw it happen', async () => {
    const screen = await render(slot(1, 'running'))
    const element = () => screen.container.querySelector('.ui-status-slot')!
    expect(element().hasAttribute('data-shift')).toBe(false)
    await screen.rerender(slot(1, 'unread'))
    expect(element().hasAttribute('data-shift')).toBe(true)
    const leaving = element().querySelector('.ui-status-leaving')!
    const shown = element().querySelector('.ui-status-shown')!
    expect(leaving.querySelector('.ui-status-word[data-tone="running"]')).not.toBeNull()
    expect(shown.querySelector('.ui-status-unread')).not.toBeNull()
    expect([animation(leaving)?.animationName, animation(shown)?.animationName]).toEqual(['ui-fade-out', 'ui-fade-in'])
    expect([timing(leaving), timing(shown)]).toEqual([
      { duration: '0.084s', easing: token('--e-exit') },
      { duration: '0.12s', easing: token('--e-micro') },
    ])
    await screen.rerender(slot(1, 'time'))
    expect(element().hasAttribute('data-shift')).toBe(true)
    expect(element().querySelector('.ui-status-leaving > .ui-status-unread')).not.toBeNull()
    expect(element().querySelector('.ui-status-shown > .ui-status-time')).not.toBeNull()
    // A switch of session or a resynchronization changes the slot at once.
    await screen.rerender(slot(2, 'running'))
    await screen.rerender(slot(3, 'waiting'))
    expect([element().hasAttribute('data-shift'), element().querySelector('.ui-status-leaving')]).toEqual([false, null])
    // Without an epoch from the page nothing is known to be live.
    const bare = await render(<StatusSlot status="running" />)
    await bare.rerender(<StatusSlot status="unread" />)
    expect(bare.container.querySelector('.ui-status-slot')?.hasAttribute('data-shift')).toBe(false)
  })
})

describe('counts', () => {
  it('writes tabular digits in the tone of what they count, and caps them at 99+', async () => {
    const screen = await render(
      <div>
        <Count value={3} />
        <Count value={12} tone="strong" />
        <Count value={128} tone="warn" />
      </div>,
    )
    const counts = Array.from(screen.container.querySelectorAll<HTMLElement>('.ui-count'))
    expect(counts.map(item => item.textContent)).toEqual(['3', '12', '99+'])
    expect(counts.map(item => getComputedStyle(item).color).slice(1)).toEqual(['rgb(23, 23, 26)', 'rgb(136, 74, 6)'])
    expect(getComputedStyle(counts[0]!).fontVariantNumeric).toBe('tabular-nums')
    expect(getComputedStyle(counts[0]!).backgroundColor).toBe('rgba(0, 0, 0, 0)')
  })

  it('fades a new number in only for a change seen live, the first arrival of a count shown above zero too', async () => {
    const count = (epoch: number, value: number) => (
      <Live epoch={epoch}>
        <Count value={value} tone="warn" />
      </Live>
    )
    const screen = await render(count(1, 2))
    const element = () => screen.container.querySelector('.ui-count')!
    expect(element().hasAttribute('data-shift')).toBe(false)
    await screen.rerender(count(2, 3))
    expect([element().hasAttribute('data-shift'), element().textContent]).toEqual([false, '3'])
    await screen.rerender(count(2, 4))
    expect([element().hasAttribute('data-shift'), animation(element())?.animationName]).toEqual([true, 'ui-fade-in'])

    const arrival = (epoch: number, value: number) => (
      <Live epoch={epoch}>
        <Waiting value={value} />
      </Live>
    )
    const rows = await render(arrival(1, 0))
    const shown = () => rows.container.querySelector('.ui-count')
    expect(shown()).toBeNull()
    await rows.rerender(arrival(1, 1))
    expect(shown()?.hasAttribute('data-shift')).toBe(true)
    // 0 → 1 that arrives with a resynchronization just shows.
    await rows.rerender(arrival(1, 0))
    await rows.rerender(arrival(2, 1))
    expect(shown()?.hasAttribute('data-shift')).toBe(false)
  })
})

describe('process rows', () => {
  it('runs the spinner in a process row and cross-fades it into the row’s icon over --m-micro, only for a change seen live', async () => {
    const screen = await render(row(1, 'running'))
    const glyph = () => screen.container.querySelector('.ui-status-glyph')!
    const words = () => screen.container.querySelector('.ui-status-words')!
    expect([glyph().hasAttribute('data-shift'), words().hasAttribute('data-shift')]).toEqual([false, false])
    expect(glyph().querySelector('.ui-status-glyph-current .ui-spinner[data-size="14"]')).not.toBeNull()
    expect(glyph().getAttribute('aria-hidden')).toBe('true')
    await screen.rerender(row(1, 'completed'))
    const leaving = glyph().querySelector('.ui-status-glyph-leaving')!
    const current = glyph().querySelector('.ui-status-glyph-current')!
    expect(leaving.querySelector('.ui-spinner')).not.toBeNull()
    expect(current.querySelector('.latch-glyph-terminal')).not.toBeNull()
    expect([animation(leaving)?.animationName, animation(current)?.animationName, animation(words())?.animationName]).toEqual([
      'ui-fade-out',
      'ui-swap-in',
      'ui-fade-in',
    ])
    expect([timing(leaving), timing(current), timing(words())]).toEqual([
      { duration: '0.084s', easing: token('--e-exit') },
      { duration: '0.12s', easing: token('--e-micro') },
      { duration: '0.12s', easing: token('--e-micro') },
    ])
    expect(words().textContent).toBe('完成')
    // A switch of session or a resynchronization shows the new state at once.
    await screen.rerender(row(2, 'running'))
    expect([
      glyph().hasAttribute('data-shift'),
      glyph().querySelector('.ui-status-glyph-leaving'),
      words().hasAttribute('data-shift'),
    ]).toEqual([false, null, false])
  })

  it('cross-fades a plan step’s still mark when its state changes live, with no spinner', async () => {
    const screen = await render(step(1, 'pending'))
    const glyph = () => screen.container.querySelector('.ui-status-glyph')!
    await screen.rerender(step(1, 'in_progress'))
    expect([
      glyph().querySelector('.ui-status-glyph-leaving .lucide-circle') !== null,
      glyph().querySelector('.ui-status-glyph-current .lucide-circle-dot') !== null,
    ]).toEqual([true, true])
    await screen.rerender(step(1, 'completed'))
    expect(glyph().querySelector('.ui-status-glyph-current .latch-glyph-check')).not.toBeNull()
    expect(glyph().querySelector('.ui-spinner')).toBeNull()
  })
})

it('animates nothing under reduced motion: changes show at once and every still frame reads', async () => {
  await reducedMotion(async () => {
    const scene = (epoch: number, status: SlotStatus, value: number, state: ProcessState) => (
      <Live epoch={epoch}>
        <StatusWord tone="running">运行中</StatusWord>
        <StatusSlot status={status} time="2 分钟" />
        <Count value={value} tone="warn" />
        <StatusGlyph running={state === 'running'}>
          <Icon icon={TerminalGlyph} size={14} />
        </StatusGlyph>
        <StatusWords state={state}>{state}</StatusWords>
      </Live>
    )
    const screen = await render(scene(1, 'running', 1, 'running'))
    await screen.rerender(scene(1, 'unread', 2, 'completed'))
    await screen.rerender(scene(1, 'time', 3, 'running'))
    await frames()
    expect(document.getAnimations()).toEqual([])
    expect(screen.container.querySelector('.ui-status-leaving, .ui-status-glyph-leaving, [data-shift]')).toBeNull()
    expect(screen.container.querySelector('.ui-status-slot')?.textContent).toBe('2 分钟')
    expect(screen.container.querySelector('.ui-count')?.textContent).toBe('3')
    expect(screen.container.querySelector('.ui-status-word .ui-spinner')).not.toBeNull()
  })
})

describe('what mounted for a change the page saw', () => {
  it('counts a mount only once its epoch has been on screen, never what came with a load or a session', async () => {
    const live: Record<string, boolean> = {}
    function Row({ name }: { name: string }) {
      live[name] = useLiveMount()
      return <span>{name}</span>
    }
    type Scene = { epoch: number | null; names: string[]; scoped?: boolean }
    let show!: (scene: Scene) => void
    function Page({ first }: { first: Scene }) {
      const [scene, setScene] = useState(first)
      show = next => {
        flushSync(() => {
          setScene(next)
        })
      }
      const rows = scene.names.map(name => <Row key={name} name={name} />)
      return scene.scoped === false ? (
        <LiveChanges value={scene.epoch}>{rows}</LiveChanges>
      ) : (
        <LiveScope epoch={scene.epoch}>{rows}</LiveScope>
      )
    }
    await render(<Page first={{ epoch: 1, names: ['loaded'] }} />)
    await frames()
    show({ epoch: 1, names: ['loaded', 'arrived'] })
    // The epoch changes with what it brought, and what follows before its first frame belongs to the same load.
    show({ epoch: 2, names: ['loaded', 'arrived', 'switched'] })
    show({ epoch: 2, names: ['loaded', 'arrived', 'switched', 'same-frame'] })
    await frames()
    show({ epoch: 2, names: ['loaded', 'arrived', 'switched', 'same-frame', 'next'] })
    // No epoch: the state on screen is a held copy, so nothing that mounts is an arrival.
    show({ epoch: null, names: ['held'] })
    await frames()
    show({ epoch: null, names: ['held', 'held-next'] })
    expect(live).toEqual({
      loaded: false,
      arrived: true,
      switched: false,
      'same-frame': false,
      next: true,
      held: false,
      'held-next': false,
    })

    await render(<Page first={{ epoch: 1, names: ['bare'], scoped: false }} />)
    await frames()
    show({ epoch: 1, names: ['bare', 'bare-next'], scoped: false })
    expect(live['bare-next']).toBe(false)
  })
})
