import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-react'
import { commands } from 'vitest/browser'

import { Collapse, EASING, IconButton, MOTION, Shimmer, Swap, switchTheme, usePresence, CheckGlyph, CopyGlyph } from '../src/index.ts'
import { emulateMedia } from './helpers.ts'

const frames = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
const pause = (ms: number) => new Promise(done => setTimeout(done, ms))
/** The first CSS animation running on an element. */
const cssAnimation = (element: Element) => element.getAnimations().find((item): item is CSSAnimation => item instanceof CSSAnimation)
/** Emulates `prefers-reduced-motion: reduce` for the duration of `run`. */
function reducedMotion(run: () => Promise<void>): Promise<void> {
  return emulateMedia({ 'prefers-reduced-motion': 'reduce' }, run)
}

function Disclosure({ initial = false, onReveal }: { initial?: boolean; onReveal?: () => void }) {
  const [open, setOpen] = useState(initial)
  return (
    <div>
      <button
        type="button"
        onClick={() => {
          setOpen(!open)
        }}>
        toggle
      </button>
      <Collapse
        open={open}
        onReveal={() => {
          onReveal?.()
          setOpen(true)
        }}>
        <p>Body text that the browser&apos;s find can reach</p>
      </Collapse>
    </div>
  )
}

function Leaving({ show }: { show: boolean }) {
  const { present, leaving } = usePresence(show, MOTION.microExit)
  return <div>{present && <span data-leaving={leaving ? '' : undefined}>pill</span>}</div>
}

/** A copy button whose icon turns into a check once pressed. */
function Copying() {
  const [copied, setCopied] = useState(false)
  return (
    <IconButton
      label="复制"
      icon={copied ? CheckGlyph : CopyGlyph}
      swap
      onClick={() => {
        setCopied(true)
      }}
    />
  )
}

describe('motion tokens', () => {
  it('gives scripts the durations and curves of the stylesheet, each exit at 70% of its entrance', async () => {
    const tokens = (await commands.readFile('packages/ui/src/tokens.css')).replace(/\/\*[\s\S]*?\*\//gu, '')
    const value = (name: string) => {
      const match = new RegExp(`${name}:\\s*([\\d.]+)(ms|s);`, 'u').exec(tokens)
      if (!match) throw new Error(`${name} is not in tokens.css`)
      return Number(match[1]) * (match[2] === 's' ? 1000 : 1)
    }
    const curve = (name: string) => new RegExp(`${name}:\\s*(cubic-bezier\\([^)]*\\));`, 'u').exec(tokens)?.[1]
    const durations = {
      micro: value('--m-micro'),
      enter: value('--m-enter'),
      panel: value('--m-panel'),
      sheet: value('--m-sheet'),
      push: value('--m-push'),
    }
    const exits = Object.fromEntries(Object.entries(durations).map(([name, ms]) => [`${name}Exit`, Math.round(ms * 0.7)]))
    // The v9 durations have no exit of their own: what they time leaves on one of the five above.
    const named = Object.fromEntries(
      ['press', 'wipe', 'settle', 'roll', 'stagger', 'edge', 'breath', 'sheen'].map(name => [name, value(`--m-${name}`)]),
    )
    expect({ ...durations, ...exits, ...named }).toEqual(MOTION)
    const spring = (name: string) =>
      new RegExp(`${name}:\\s*(linear\\([^)]*\\));`, 'u').exec(tokens)?.[1]?.replace(/\s+/gu, ' ').replace('( ', '(').replace(' )', ')')
    expect({ spring: spring('--e-spring'), settle: spring('--e-settle') }).toEqual({ spring: EASING.spring, settle: EASING.settle })
    const { spring: _spring, settle: _settle, ...curves } = EASING
    expect({
      micro: curve('--e-micro'),
      enter: curve('--e-enter'),
      panel: curve('--e-panel'),
      sheet: curve('--e-sheet'),
      push: curve('--e-push'),
      exit: curve('--e-exit'),
    }).toEqual(curves)
  })

  it('resolves to the same values on the page', () => {
    const probe = document.createElement('div')
    document.body.append(probe)
    try {
      const read = (duration: string, easing: string) => {
        probe.style.transition = `opacity ${duration} var(${easing})`
        const style = getComputedStyle(probe)
        return [style.transitionDuration, style.transitionTimingFunction]
      }
      expect([
        read('var(--m-micro)', '--e-micro'),
        read('var(--m-enter)', '--e-enter'),
        read('var(--m-panel)', '--e-panel'),
        read('var(--m-sheet)', '--e-sheet'),
        read('var(--m-push)', '--e-push'),
        read('calc(var(--m-sheet) * 0.7)', '--e-exit'),
      ]).toEqual([
        ['0.12s', EASING.micro],
        ['0.16s', EASING.enter],
        ['0.2s', EASING.panel],
        ['0.26s', EASING.sheet],
        ['0.32s', EASING.push],
        ['0.182s', EASING.exit],
      ])
    } finally {
      probe.remove()
    }
  })

  it('shortens every duration to 120ms or less under reduced motion', async () => {
    await reducedMotion(async () => {
      await pause(20)
      const root = getComputedStyle(document.documentElement)
      const durations = ['--m-micro', '--m-enter', '--m-panel', '--m-sheet', '--m-push'].map(name =>
        parseFloat(root.getPropertyValue(name)),
      )
      expect(durations.every(ms => ms <= 120)).toBe(true)
    })
  })

  it('switches a theme without transitions, and lets them back on two frames later', async () => {
    const button = document.createElement('button')
    button.className = 'ui-button'
    button.dataset.variant = 'secondary'
    document.body.append(button)
    const previous = document.documentElement.dataset.theme
    try {
      switchTheme(() => {
        document.documentElement.dataset.theme = 'dark'
      })
      expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(true)
      expect(
        getComputedStyle(button)
          .transitionDuration.split(', ')
          .every(value => value === '0s'),
      ).toBe(true)
      expect(button.getAnimations()).toHaveLength(0)
      await frames()
      await frames()
      expect(document.documentElement.hasAttribute('data-theme-switching')).toBe(false)
      expect(getComputedStyle(button).transitionDuration).toContain('0.12s')
    } finally {
      button.remove()
      if (previous === undefined) delete document.documentElement.dataset.theme
      else document.documentElement.dataset.theme = previous
    }
  })
})

describe('disclosures', () => {
  it('grows downward through its grid row over --m-panel and closes in 70% of it on the exit curve, staying in the page', async () => {
    const screen = await render(<Disclosure />)
    const box = screen.container.querySelector<HTMLElement>('.ui-collapse')!
    const inner = box.querySelector<HTMLElement>('.ui-collapse-inner')!
    // Closed: out of the focus order and the accessibility tree, but there for the browser's find.
    expect(box.dataset.state).toBe('closed')
    expect(inner.getAttribute('hidden')).toBe('until-found')
    expect(inner.textContent).toContain('Body text')
    await screen.getByRole('button', { name: 'toggle' }).click()
    expect(box.dataset.state).toBe('open')
    expect(inner.hasAttribute('hidden')).toBe(false)
    const opening = getComputedStyle(box)
    expect([opening.transitionProperty, opening.transitionDuration, opening.transitionTimingFunction]).toEqual([
      'grid-template-rows',
      `${MOTION.panel / 1000}s`,
      EASING.panel,
    ])
    // The content fades in with the box, not after it.
    expect([getComputedStyle(inner).transitionDuration, getComputedStyle(inner).transitionDelay]).toEqual([`${MOTION.panel / 1000}s`, '0s'])
    await expect.poll(() => box.hasAttribute('data-settled'), { timeout: 2000 }).toBe(true)

    await screen.getByRole('button', { name: 'toggle' }).click()
    expect(box.dataset.state).toBe('closing')
    // Closing, the body is inert; once closed it is hidden until found.
    expect(inner.inert).toBe(true)
    const closing = getComputedStyle(box)
    expect([closing.transitionDuration, closing.transitionTimingFunction]).toEqual([`${MOTION.panelExit / 1000}s`, EASING.exit])
    await expect.poll(() => box.dataset.state, { timeout: 2000 }).toBe('closed')
    expect(inner.inert).toBe(false)
    expect(inner.getAttribute('hidden')).toBe('until-found')
  })

  it('keeps closing through an end the browser reports after no time, and closes at the one that took its time', async () => {
    const screen = await render(<Disclosure initial />)
    const box = screen.container.querySelector<HTMLElement>('.ui-collapse')!
    const inner = box.querySelector<HTMLElement>('.ui-collapse-inner')!
    await screen.getByRole('button', { name: 'toggle' }).click()
    expect(box.dataset.state).toBe('closing')
    // A transition whose start was moved later ends once with no time elapsed, and then runs.
    box.dispatchEvent(new TransitionEvent('transitionend', { bubbles: true, propertyName: 'grid-template-rows', elapsedTime: 0 }))
    await frames()
    expect(box.dataset.state).toBe('closing')
    expect(inner.hasAttribute('hidden')).toBe(false)
    await expect.poll(() => box.dataset.state, { timeout: 2000 }).toBe('closed')
    expect(inner.getAttribute('hidden')).toBe('until-found')
  })

  it('only fades under reduced motion: the box opens at once', async () => {
    await reducedMotion(async () => {
      const screen = await render(<Disclosure />)
      await screen.getByRole('button', { name: 'toggle' }).click()
      const box = screen.container.querySelector<HTMLElement>('.ui-collapse')!
      expect(getComputedStyle(box).transitionProperty).not.toContain('grid-template-rows')
      const inner = getComputedStyle(box.querySelector('.ui-collapse-inner')!)
      expect(inner.transitionProperty).toContain('opacity')
      expect(parseFloat(inner.transitionDuration)).toBeLessThanOrEqual(0.12)
    })
  })

  it('opens when the browser finds text inside it', async () => {
    let revealed = 0
    const screen = await render(
      <Disclosure
        onReveal={() => {
          revealed++
        }}
      />,
    )
    const inner = screen.container.querySelector<HTMLElement>('.ui-collapse-inner')!
    inner.dispatchEvent(new Event('beforematch'))
    await expect.poll(() => screen.container.querySelector<HTMLElement>('.ui-collapse')?.dataset.state).toBe('open')
    expect(revealed).toBe(1)
  })

  it('shows an open body at once on its first render, as a restored page does, and renders a lazy body only once it opens', async () => {
    const screen = await render(<Disclosure initial />)
    const box = screen.container.querySelector<HTMLElement>('.ui-collapse')!
    expect(box.dataset.state).toBe('open')
    expect(box.hasAttribute('data-settled')).toBe(true)
    expect(box.getAnimations({ subtree: true })).toHaveLength(0)
    const lazy = await render(
      <Collapse open={false} lazy>
        <p>heavy</p>
      </Collapse>,
    )
    expect(lazy.container.textContent).not.toContain('heavy')
  })

  it('constrains its grid column to the parent width so long unbreakable children cannot overflow', async () => {
    const screen = await render(
      <div style={{ width: 240 }}>
        <Collapse open>
          <div style={{ display: 'flex', minWidth: 0 }}>
            <span
              data-testid="long"
              style={{ display: 'inline-block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {'/very/long/path/'.repeat(12)}file.png
            </span>
          </div>
        </Collapse>
      </div>,
    )
    const box = screen.container.querySelector<HTMLElement>('.ui-collapse')!
    const long = screen.getByTestId('long').element() as HTMLElement
    expect(box.getBoundingClientRect().width).toBeLessThanOrEqual(241)
    expect(long.getBoundingClientRect().right).toBeLessThanOrEqual(box.getBoundingClientRect().right + 1)
    expect(long.scrollWidth).toBeGreaterThan(long.clientWidth)
  })

  it('clips on the outer grid box so fractional fr frames never cut content short, and switches at once when immediate', async () => {
    const screen = await render(
      <div>
        <Collapse open={false}>
          <div data-testid="body" style={{ height: 180 }}>
            tall content
          </div>
        </Collapse>
      </div>,
    )
    const box = screen.container.querySelector<HTMLElement>('.ui-collapse')!
    const inner = box.querySelector<HTMLElement>('.ui-collapse-inner')!
    expect(getComputedStyle(box).overflowY).toBe('clip')
    expect(getComputedStyle(inner).overflowY).toBe('visible')

    // At 0.5fr the outer grid box is 90px while the 0.5fr track is 45px; inner content must remain unclipped down to 90px.
    await screen.rerender(
      <div>
        <Collapse open style={{ gridTemplateRows: '0.5fr', transition: 'none' }}>
          <div data-testid="body" style={{ height: 180 }}>
            tall content
          </div>
        </Collapse>
      </div>,
    )
    const body = screen.getByTestId('body').element() as HTMLElement
    expect(box.getBoundingClientRect().height).toBeCloseTo(90, 0)
    expect(body.getBoundingClientRect().height).toBeCloseTo(180, 0)

    const swapped = await render(
      <Collapse open immediate>
        <p>swapped</p>
      </Collapse>,
    )
    const immediateBox = swapped.container.querySelector<HTMLElement>('.ui-collapse')!
    expect(getComputedStyle(immediateBox).transitionProperty).toBe('none')
    await swapped.rerender(
      <Collapse open={false} immediate>
        <p>swapped</p>
      </Collapse>,
    )
    expect(immediateBox.dataset.state).toBe('closed')
  })

  it('contains absolutely positioned descendants so .sr-only never inflates an ancestor scroller mid-transition', async () => {
    const content = (
      <ul style={{ margin: 0, padding: 0, listStyle: 'none' }}>
        {Array.from({ length: 5 }, (_, index) => (
          <li key={index} style={{ height: 36 }}>
            item {index}
            <span className="sr-only">, status</span>
          </li>
        ))}
      </ul>
    )
    const screen = await render(
      <div data-testid="scroller" style={{ height: 160, overflowY: 'auto' }}>
        <div style={{ height: 220 }} />
        <div style={{ position: 'relative' }}>
          <div style={{ height: 36 }}>header</div>
          <Collapse open={false}>{content}</Collapse>
        </div>
      </div>,
    )
    await screen.rerender(
      <div data-testid="scroller" style={{ height: 160, overflowY: 'auto' }}>
        <div style={{ height: 220 }} />
        <div style={{ position: 'relative' }}>
          <div style={{ height: 36 }}>header</div>
          <Collapse open style={{ gridTemplateRows: '0.25fr', transition: 'none' }}>
            {content}
          </Collapse>
        </div>
      </div>,
    )
    const scroller = screen.getByTestId('scroller').element() as HTMLElement
    const box = screen.container.querySelector<HTMLElement>('.ui-collapse')!
    expect(getComputedStyle(box).position).toBe('relative')
    expect(box.hasAttribute('data-settled')).toBe(false)
    // 220 spacer + 36 header + 0.25 * 180 = 301; escaped .sr-only rows would push scrollHeight past 430.
    expect(scroller.scrollHeight).toBeLessThanOrEqual(304)
  })
})

describe('swaps and presence', () => {
  it('swaps a copy icon for a check that scales in over --m-micro, but not on the first render', async () => {
    const screen = await render(<Copying />)
    const swap = () => screen.container.querySelector<HTMLElement>('.ui-swap')!
    expect(swap().hasAttribute('data-swapped')).toBe(false)
    expect(swap().getAnimations()).toHaveLength(0)
    await screen.getByRole('button', { name: '复制' }).click()
    await expect.poll(() => swap().hasAttribute('data-swapped')).toBe(true)
    const animation = cssAnimation(swap())
    expect(animation?.animationName).toBe('ui-swap-in')
    expect(animation?.effect?.getTiming().duration).toBe(MOTION.micro)
  })

  it('cross-fades words in place without scaling them', async () => {
    const screen = await render(
      <Swap value="live" effect="fade">
        正在思考
      </Swap>,
    )
    await screen.rerender(
      <Swap value="settled" effect="fade">
        思考了 6 秒
      </Swap>,
    )
    const swap = screen.container.querySelector<HTMLElement>('.ui-swap')!
    expect(cssAnimation(swap)?.animationName).toBe('ui-fade-in')
  })

  it('keeps what leaves on screen for its exit, marked as leaving', async () => {
    const screen = await render(<Leaving show />)
    expect(screen.container.querySelector('[data-leaving]')).toBeNull()
    await screen.rerender(<Leaving show={false} />)
    expect(screen.container.querySelector('[data-leaving]')).not.toBeNull()
    await expect.poll(() => screen.container.textContent).toBe('')
  })
})

describe('the thinking shimmer', () => {
  it('waits 600ms, then sweeps the light behind its words once over 1s of every 4s', async () => {
    const screen = await render(<Shimmer>正在思考</Shimmer>)
    const label = screen.container.querySelector<HTMLElement>('.ui-shimmer')!
    await frames()
    const moving = cssAnimation(label)
    expect(moving?.animationName).toBe('ui-think')
    const timing = moving?.effect?.getTiming()
    expect([timing?.duration, timing?.delay, timing?.iterations]).toEqual([4000, 600, Infinity])
    const keyframes = moving?.effect instanceof KeyframeEffect ? moving.effect.getKeyframes() : []
    // Only the gradient behind the text moves, and the sweep is the first quarter of the cycle: 1s.
    expect(
      new Set(
        keyframes.flatMap(frame => Object.keys(frame).filter(key => !['offset', 'computedOffset', 'easing', 'composite'].includes(key))),
      ),
    ).toEqual(new Set(['backgroundPositionX', 'backgroundPositionY']))
    expect(keyframes.map(frame => frame.computedOffset)).toContain(0.25)
  })

  it('pauses while it is out of view and goes on when it comes back', async () => {
    const screen = await render(
      <div style={{ height: 120, overflow: 'auto' }} data-testid="scroller">
        <div style={{ height: 600 }} />
        <Shimmer>正在思考</Shimmer>
      </div>,
    )
    const label = screen.container.querySelector<HTMLElement>('.ui-shimmer')!
    await expect.poll(() => label.hasAttribute('data-offscreen')).toBe(true)
    await expect.poll(() => cssAnimation(label)?.playState).toBe('paused')
    screen.getByTestId('scroller').element().scrollTop = 600
    await expect.poll(() => label.hasAttribute('data-offscreen')).toBe(false)
    await expect.poll(() => cssAnimation(label)?.playState).toBe('running')
  })

  it('pauses the working label out of view as well', async () => {
    const screen = await render(<Shimmer variant="working">运行中</Shimmer>)
    const label = screen.container.querySelector<HTMLElement>('.ui-shimmer')!
    label.toggleAttribute('data-offscreen', true)
    expect(getComputedStyle(label).animationPlayState).toBe('paused')
  })

  it('stands still under reduced motion, as plain words in muted ink', async () => {
    const screen = await render(<Shimmer>正在思考</Shimmer>)
    const label = screen.container.querySelector<HTMLElement>('.ui-shimmer')!
    await reducedMotion(async () => {
      await pause(50)
      expect(label.getAnimations()).toHaveLength(0)
      expect(getComputedStyle(label).backgroundImage).toBe('none')
      expect(getComputedStyle(label).color).toBe('rgb(86, 86, 95)')
    })
  })
})
