'use strict'

/**
 * The viewport presets, in CSS pixels upright, with the device pixel ratio the page renders at; 「适应面板」 (`fit`) is
 * the panel's own size. Only the size and the ratio are emulated: no user agent and no touch events.
 */
const VIEWPORTS = Object.freeze({
  'phone-small': Object.freeze({ width: 375, height: 667, scale: 2 }),
  phone: Object.freeze({ width: 390, height: 844, scale: 3 }),
  'phone-large': Object.freeze({ width: 440, height: 956, scale: 3 }),
  android: Object.freeze({ width: 412, height: 915, scale: 2.625 }),
  tablet: Object.freeze({ width: 820, height: 1180, scale: 2 }),
  desktop: Object.freeze({ width: 1280, height: 800, scale: 0 }),
})
const MINI_VIEWPORT = Object.freeze({ width: 720, height: 460 })

// A suspended workbench must not operate its tabs. Hidden tabs can still be inspected by the Agent.
function pageAvailable(tab) {
  return !tab.suspended && !tab.contents.isDestroyed()
}

// Binding input and picking an element both operate under a trusted overlay. Neither is available in a mini player.
function panelPresented(tab) {
  return !!tab?.bounds && !tab.mini && pageAvailable(tab)
}

function canInspectPanel(tab) {
  return panelPresented(tab) && tab.occluded && !tab.dialog
}

// A mini player can receive native shortcuts. A frozen frame cannot.
function viewVisible(tab) {
  return !!tab?.bounds && !tab.occluded && pageAvailable(tab) && !tab.window.isDestroyed()
}

function viewInteractive(tab) {
  return viewVisible(tab) && !tab.dialog
}

/** The page sees a tab only while it has bounds and no overlay of the page covers it; a hidden tab gives up focus. */
function applyVisibility(tab) {
  const visible = viewVisible(tab)
  tab.view.setVisible(visible)
  // A tab out of sight makes no sound; a frozen frame (an overlay, 选取元素) still counts as in sight.
  if (!tab.contents.isDestroyed()) tab.contents.setAudioMuted(tab.bounds === null || tab.suspended === true)
  if (!visible && !tab.contents.isDestroyed() && tab.contents.isFocused() && !tab.window.isDestroyed()) tab.window.webContents.focus()
}

const clamp = (value, max) => Math.min(Math.max(value, 0), max)

/**
 * The panel rectangle the page sends (CSS pixels of the page) as view bounds in the window's content area: scaled by
 * the page's zoom, rounded and clamped to the content size. Null when nothing of it is left.
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {number} zoom  the page's zoom factor
 * @param {{ width: number, height: number }} content
 */
function viewBounds(rect, zoom, content) {
  const x = clamp(Math.round(rect.x * zoom), content.width)
  const y = clamp(Math.round(rect.y * zoom), content.height)
  const right = clamp(Math.round((rect.x + rect.width) * zoom), content.width)
  const bottom = clamp(Math.round((rect.y + rect.height) * zoom), content.height)
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

/** A preset's size in CSS pixels, turned when rotated; null for 「适应面板」. */
function viewportSize(viewport) {
  const size = viewport && viewport.preset !== 'fit' ? VIEWPORTS[viewport.preset] : undefined
  if (!size) return null
  return viewport.rotated ? { width: size.height, height: size.width } : { width: size.width, height: size.height }
}

/** How far a preset's page is scaled to fit the view (its DIP), never up. */
function emulationScale(size, bounds) {
  if (!size || !bounds || bounds.width <= 0 || bounds.height <= 0) return 1
  return Math.min(1, bounds.width / size.width, bounds.height / size.height)
}

// Hidden tabs still need a real backing view for screenshots, ref crops and input coordinates.
// A mini player's scale describes its slot, never the unscaled viewport used in the background.
function renderLayout(tab) {
  const size = viewportSize(tab.viewport) ?? (tab.bounds && tab.mini ? MINI_VIEWPORT : null)
  const bounds = tab.bounds ?? { x: 0, y: 0, ...(size ?? MINI_VIEWPORT) }
  return { size, bounds, scale: emulationScale(size, bounds) }
}

/** Lays a preset's page out at its size, scaled into the view; 「适应面板」 lets the view's own size be the page's. */
function applyEmulation(tab, force = true) {
  if (tab.contents.isDestroyed()) return
  const { size, bounds, scale } = renderLayout(tab)
  // Chromium only commits the new backing size while the old slot is still attached.
  tab.view.setBounds(bounds)
  if (!tab.bounds) tab.view.setVisible(false)
  if (!size) {
    tab.scale = 1
    if (tab.emulated) tab.contents.disableDeviceEmulation()
    tab.emulated = false
    return
  }
  // A drag that only moves the view must not reconfigure Chromium on each frame.
  if (!force && tab.emulated && scale === tab.scale) return
  tab.contents.enableDeviceEmulation({
    screenPosition: ['desktop', 'fit'].includes(tab.viewport.preset) ? 'desktop' : 'mobile',
    screenSize: size,
    viewPosition: { x: 0, y: 0 },
    deviceScaleFactor: VIEWPORTS[tab.viewport.preset]?.scale ?? 0,
    viewSize: size,
    scale,
  })
  tab.scale = scale
  tab.emulated = true
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// Appearance and hidden captures share one main-owned debugger. Never take over a DevTools attachment.
function queueEmulation(tab, work) {
  const next = tab.emulationQueue.then(work)
  tab.emulationQueue = next.then(
    () => {},
    () => {},
  )
  return next
}

// A hidden native view can keep returning the last visible frame even after getBounds() and innerWidth
// have changed. Commit the exact preset to the compositor before measuring any masks. Neither the site
// nor the agent supplies a debugger command, a clip or a device size.
async function withHiddenViewport(tab, valid, capture) {
  const { contents } = tab
  const debug = contents.debugger
  if (!valid() || tab.inspecting || (debug.isAttached() && !tab.debugging)) return
  const { width, height } = renderLayout(tab).bounds
  const { preset } = tab.viewport
  const temporary = !debug.isAttached()
  if (temporary) debug.attach('1.3')
  tab.capturingHidden = true
  try {
    await withTimeout(
      debug.sendCommand('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        screenWidth: width,
        screenHeight: height,
        deviceScaleFactor: VIEWPORTS[preset]?.scale ?? 0,
        mobile: !['desktop', 'fit'].includes(preset),
      }),
      1800,
    )
    if (valid() && debug.isAttached()) {
      const image = await capture()
      if (valid() && debug.isAttached()) return image
    }
    return undefined
  } finally {
    try {
      if (!contents.isDestroyed() && debug.isAttached()) {
        if (temporary) debug.detach()
        else if (tab.debugging) {
          try {
            await withTimeout(debug.sendCommand('Emulation.clearDeviceMetricsOverride'), 1800)
          } catch (error) {
            // The detach handler resets the appearance setting. Never retain an uncertain override.
            if (tab.debugging && debug.isAttached()) debug.detach()
            throw error
          }
        }
      }
    } finally {
      tab.capturingHidden = false
      if (tab.contents === contents && !tab.parked) applyEmulation(tab)
    }
  }
}

module.exports = {
  queueEmulation,
  withTimeout,
  withHiddenViewport,
  VIEWPORTS,
  pageAvailable,
  panelPresented,
  canInspectPanel,
  viewVisible,
  viewInteractive,
  applyVisibility,
  viewBounds,
  viewportSize,
  emulationScale,
  renderLayout,
  applyEmulation,
}
