'use strict'

// Coordinates belong to the guest, so the cursor follows native zoom, density and device emulation in either slot.
// Only fixed drawing code and finite coordinates enter this isolated world. No page script can acknowledge an input.
function drawCursor(x, y, scale, kind, reduced) {
  const { document, matchMedia } = /** @type {any} */ (globalThis)
  const previous = globalThis.__latchPointer
  if (kind === 'hide') {
    if (previous?.host) {
      clearTimeout(previous.timer)
      delete globalThis.__latchPointer
      if (reduced || matchMedia('(prefers-reduced-motion: reduce)').matches) previous.host.remove()
      else {
        previous.arrow.getAnimations().forEach(animation => animation.cancel())
        previous.host
          .animate([{ opacity: 1 }, { opacity: 0.15, offset: 0.18 }, { opacity: 0.15, offset: 0.8 }, { opacity: 0 }], {
            duration: 520,
            easing: 'ease-out',
          })
          .finished.then(
            () => previous.host.remove(),
            () => previous.host.remove(),
          )
      }
    }
    return
  }
  const el = tag => document.createElement(tag)
  const make = () => {
    const host = el('div')
    host.setAttribute('aria-hidden', 'true')
    host.inert = true
    host.style.cssText =
      'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;contain:strict!important;overflow:hidden!important'
    const root = host.attachShadow({ mode: 'closed' })
    const arrow = el('div')
    arrow.style.cssText =
      'position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform,opacity;filter:drop-shadow(0 1px 2px #0005)'
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    for (const [key, value] of Object.entries({ viewBox: '-2 -2 26 29', width: '26', height: '29' })) svg.setAttribute(key, value)
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    for (const [key, value] of Object.entries({
      d: 'M0 0 20 11 11.2 13.2 7 22Z',
      stroke: 'white',
      'stroke-width': '1.7',
      'stroke-linejoin': 'round',
      fill: '#191b21',
    }))
      path.setAttribute(key, value)
    svg.append(path)
    arrow.append(svg)
    root.append(arrow)
    document.documentElement.append(host)
    return { host, root, arrow, x, y }
  }
  const pointer = previous?.host?.isConnected ? previous : make()
  globalThis.__latchPointer = pointer
  const { arrow, root } = pointer
  clearTimeout(pointer.timer)
  const quiet = reduced || matchMedia('(prefers-reduced-motion: reduce)').matches
  const factor = Math.max(0.65, Math.min(3, 1 / scale))
  if (kind === 'press') {
    if (!quiet) {
      const wave = el('span')
      wave.style.cssText =
        'position:absolute;border:2px solid #181a20a6;box-shadow:0 0 0 1px #fff9;border-radius:50%;width:36px;height:36px;box-sizing:border-box;transform-origin:center'
      wave.style.left = x - 18 + 'px'
      wave.style.top = y - 18 + 'px'
      root.prepend(wave)
      wave
        .animate(
          [
            { transform: 'scale(0.12)', opacity: 1 },
            { transform: 'scale(' + 1.25 * factor + ')', opacity: 0 },
          ],
          { duration: 450, easing: 'ease-out' },
        )
        .finished.then(
          () => wave.remove(),
          () => wave.remove(),
        )
      arrow.animate([{ scale: '1' }, { scale: '0.78', offset: 0.34 }, { scale: '1' }], { duration: 210 })
    }
  } else {
    const dx = x - pointer.x,
      dy = y - pointer.y
    const distance = Math.hypot(dx, dy)
    const duration = quiet ? 0 : !previous ? 92 : Math.min(365, 165 + distance * 0.32)
    // Integrate the springs at 240 Hz. Chromium interpolates on its actual display clock.
    const steps = Math.max(1, Math.ceil(duration * 0.24))
    const spring = value => {
      let velocity = 0
      return (goal, rate) => {
        velocity += (rate * rate * (goal - value) - 1.85 * rate * velocity) / 240
        value += velocity / 240
        return value
      }
    }
    const sx = spring(pointer.x),
      sy = spring(pointer.y),
      heading = spring(0),
      stretch = spring(1),
      lean = spring(0),
      squash = spring(1),
      visibility = spring(previous ? 1 : 0)
    const frames = []
    const key = (px, py, angle, length, tilt, press, opacity) => ({
      transform:
        'translate3d('
        + px
        + 'px,'
        + py
        + 'px,0) rotate('
        + angle
        + 'deg) skewX('
        + tilt
        + 'deg) scale('
        + factor * press
        + ','
        + factor * length * press
        + ') translate(-2px,-2px)',
      opacity: Math.min(1, Math.max(0, opacity)),
    })
    const arc = distance > 60 ? Math.min(30, distance / 13) : 0
    for (let i = 0; i < steps; i++) {
      const p = Math.min(1, i / (steps * 0.71))
      const t = p * p * (3 - 2 * p)
      const pulse = Math.sin(Math.PI * t)
      const px = sx(pointer.x + t * dx + (pulse * arc * dy) / (distance || 1), 65)
      const py = sy(pointer.y + t * dy - (pulse * arc * dx) / (distance || 1), 65)
      frames.push(
        key(
          px,
          py,
          heading(16 * pulse * Math.sign(dx), 45),
          stretch(1 + 0.11 * pulse, 50),
          lean(5 * pulse * Math.sign(dy), 52),
          squash(1 - 0.04 * pulse, 52),
          visibility(1, 75),
        ),
      )
    }
    const end = key(x, y, 0, 1, 0, 1, 1)
    frames.push(end)
    arrow.getAnimations().forEach(animation => animation.cancel())
    arrow.style.transform = end.transform
    pointer.x = x
    pointer.y = y
    if (duration) pointer.flight = arrow.animate(frames, { duration }).finished.catch(() => {})
  }
  pointer.timer = setTimeout(() => {
    const clear = () => {
      if (globalThis.__latchPointer === pointer) {
        pointer.host.remove()
        delete globalThis.__latchPointer
      }
    }
    if (quiet) clear()
    else arrow.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180 }).finished.then(clear, () => {})
  }, 850)
  return kind === 'move' ? pointer.flight : undefined
}

function cursorScript(point, scale, kind, reduced = false) {
  return '(' + drawCursor.toString() + ')(' + [point.x, point.y, scale, kind, reduced].map(value => JSON.stringify(value)).join(',') + ')'
}

module.exports = { cursorScript }
