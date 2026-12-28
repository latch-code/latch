'use strict'

const { pageAvailable, viewVisible, renderLayout, queueEmulation, withHiddenViewport, withTimeout } = require('./browser-view.cjs')

/** The scale of the representation nearest 1x, which toPNG encodes.
 * @param {Electron.NativeImage} image
 */
function pixelScale(image) {
  const scales = typeof image.getScaleFactors === 'function' ? image.getScaleFactors() : []
  return scales.reduce((best, scale) => (Math.abs(scale - 1) < Math.abs(best - 1) ? scale : best), scales[0] ?? 1)
}

// The physical/DIP ratio alone cannot detect an obsolete view with the same aspect ratio. Compare the
// main-owned layout against native bounds and emulation, then pin that coordinate space until painting.
async function captureMasked(tab, rect, options, inspect) {
  const { contents, documentEpoch, viewport, bounds } = tab
  const { scale, bounds: view, size } = renderLayout(tab)
  const zoom = contents.getZoomFactor() * scale
  const url = contents.getURL()
  let committed = false
  const invalidate = () => {
    committed = true
  }
  function valid() {
    if (
      tab.dialog
      || contents !== tab.contents
      || !pageAvailable(tab)
      || committed
      || contents.getURL() !== url
      || tab.documentEpoch !== documentEpoch
      || bounds !== tab.bounds
      || viewport !== tab.viewport
      || !!size !== tab.emulated
      || tab.scale !== scale
      || contents.getZoomFactor() * scale !== zoom
    )
      return false
    const current = tab.view.getBounds()
    return view.width === current.width && view.height === current.height
  }
  if (!valid()) return undefined
  const capture = async () => {
    if (!valid()) return undefined
    const permitted = info => !info.echo && (!options.agent || !info.tainted || options.confirmed)
    const before = await inspect(tab, { capture: options.agent === true })
    if (!valid() || !permitted(before)) return undefined
    const image = await withTimeout(viewVisible(tab) ? contents.capturePage(rect) : contents.capturePage(rect, { stayHidden: true }), 3000)
    if (!image || image.isEmpty() || !valid()) return undefined
    const after = await inspect(tab)
    if (!valid() || !permitted(after) || before.boxes.length !== after.boxes.length) return undefined
    const visual = before.visual
    if (visual?.scale !== after.visual?.scale || visual?.left !== after.visual?.left || visual?.top !== after.visual?.top) return undefined
    if (visual && (!Number.isFinite(visual.scale) || visual.scale <= 0 || !Number.isFinite(visual.left) || !Number.isFinite(visual.top)))
      return undefined
    const boxes = [...before.boxes]
    for (const [index, box] of before.boxes.entries()) {
      const other = after.boxes[index]
      let moved = false
      for (const key of ['x', 'y', 'width', 'height']) {
        const delta = Math.abs(box[key] - other[key])
        if (!Number.isFinite(delta) || delta > 1) return undefined
        if (delta) moved = true
      }
      if (moved) boxes.push(other)
    }
    return paintCapture({
      image,
      nativeImage: tab.nativeImage,
      ratio: pixelScale(image),
      view,
      zoom: zoom * (visual?.scale ?? 1),
      offsetX: visual?.left ?? 0,
      offsetY: visual?.top ?? 0,
      crop: rect,
      boxes,
      labels: options.labels,
    })
  }
  contents.once('did-navigate', invalidate)
  try {
    const result = await queueEmulation(tab, () => (bounds ? capture() : withHiddenViewport(tab, valid, capture)))
    return valid() ? result : undefined
  } finally {
    contents.removeListener('did-navigate', invalidate)
  }
}

// A tiny bitmap font keeps annotation text in the image encoder, away from guest DOM, CSS and scripts.
const GLYPHS = {
  e: [0, 0, 14, 17, 31, 16, 15],
  0: [14, 17, 19, 21, 25, 17, 14],
  1: [4, 12, 4, 4, 4, 4, 14],
  2: [14, 17, 1, 2, 4, 8, 31],
  3: [30, 1, 1, 14, 1, 1, 30],
  4: [2, 6, 10, 18, 31, 2, 2],
  5: [31, 16, 16, 30, 1, 1, 30],
  6: [14, 16, 16, 30, 17, 17, 14],
  7: [31, 1, 2, 4, 8, 8, 8],
  8: [14, 17, 17, 14, 17, 17, 14],
  9: [14, 17, 17, 15, 1, 1, 14],
}

/** Apply masks last. Nothing can cause a raw image to be returned on an invalid rectangle or scale. */
function paintCapture({ image, nativeImage, ratio, zoom, offsetX = 0, offsetY = 0, view, crop, boxes, labels = [] }) {
  if (!boxes.length && !labels.length) return image
  const size = image.getSize()
  const width = Math.round(size.width * ratio),
    height = Math.round(size.height * ratio)
  if (!width || !height || width * height > 36_000_000 || !nativeImage) throw new Error('capture-size')
  const pixels = image.toBitmap({ scaleFactor: ratio })
  if (pixels.length !== width * height * 4) throw new Error('capture-size')
  // capturePage can return a 1x NativeImage containing *physical* pixels even on Retina displays.
  // Its representation scale decodes the bitmap. The captured DIP extent maps guest coordinates into it.
  const extent = crop ?? view
  const sx = width / extent.width
  const sy = height / extent.height
  if (![sx, sy, zoom].every(n => Number.isFinite(n) && n > 0) || Math.abs(sx - sy) * Math.min(extent.width, extent.height) > 2)
    throw new Error('capture-bounds')
  const density = Math.max(sx, sy)
  const stroke = Math.max(1, Math.ceil(1.5 * density))
  const rect = (r, pad = 0) => {
    if (![r.x, r.y, r.width, r.height].every(n => Number.isFinite(n)) || r.width <= 0 || r.height <= 0) throw new Error('capture-bounds')
    const x = ((r.x - offsetX) * zoom - (crop?.x ?? 0)) * sx
    const y = ((r.y - offsetY) * zoom - (crop?.y ?? 0)) * sy
    return [Math.floor(x) - pad, Math.floor(y) - pad, Math.ceil(x + r.width * sx * zoom) + pad, Math.ceil(y + r.height * sy * zoom) + pad]
  }
  const fill = (x, y, right, bottom, bgra) => {
    const a = Math.max(0, x),
      b = Math.min(width, right)
    if (a >= b) return
    for (let row = Math.max(0, y); row < Math.min(height, bottom); row++) {
      pixels.fill(bgra, (row * width + a) * 4, (row * width + b) * 4)
    }
  }
  const red = Buffer.from([0x32, 0x24, 0xcf, 0xff])
  const grey = Buffer.from([0x38, 0x34, 0x32, 0xff])
  const dot = Math.max(1, Math.round(2 * density))
  const masks = boxes.map(box => rect(box, Math.ceil(4 * density)))
  const occupied = [...masks]
  for (const entry of labels.slice(0, 100)) {
    if (!/^e[0-9]{1,6}$/.test(entry.id)) continue
    const [x, y, right, bottom] = rect(entry)
    if (right < 0 || x >= width || bottom < 0 || y >= height) continue
    fill(x, y, right, y + stroke, red)
    fill(x, bottom - stroke, right, bottom, red)
    fill(x, y, x + stroke, bottom, red)
    fill(right - stroke, y, right, bottom, red)
    const length = (entry.id.length * 6 + 3) * dot
    const tall = 11 * dot
    const position = [
      [x, y - tall],
      [right + stroke, y],
      [x - length - stroke, y],
      [x, bottom + stroke],
      [x + stroke, y + stroke],
    ].find(
      ([a, b]) =>
        a >= 0
        && b >= 0
        && a + length <= width
        && b + tall <= height
        && !occupied.some(([left, top, r, base]) => a < r && b < base && a + length > left && b + tall > top),
    )
    if (!position) continue
    const [start, top] = position
    occupied.push([start, top, start + length, top + tall])
    fill(start, top, start + length, top + tall, red)
    for (let i = 0; i < entry.id.length; i++) {
      const glyph = GLYPHS[entry.id[i]]
      for (let j = 0; j < 7; j++)
        for (let k = 0; k < 5; k++) {
          if (glyph[j] & (16 >> k)) {
            const xx = start + (2 + i * 6 + k) * dot,
              yy = top + (j + 2) * dot
            fill(xx, yy, xx + dot, yy + dot, 0xff)
          }
        }
    }
  }
  for (const [x, y, right, bottom] of masks) {
    fill(x, y, right, bottom, grey)
  }
  return nativeImage.createFromBitmap(pixels, { width, height, scaleFactor: 1 })
}

// Operate only on an image object the page already decoded. Do not load, fetch, revalidate or probe a URL.
function decodedPageIcon(scope) {
  const { document, Document, location } = scope
  const all = selector => Document.prototype.querySelectorAll.call(document, selector)
  const icons = new Set()
  const links = all('link[rel~="icon" i]')
  for (let i = 0; i < Math.min(8, links.length); i++) {
    const url = new URL(links[i].href, location.href)
    if (url.origin === location.origin && /\.png$/i.test(url.pathname) && !url.username && !url.password) icons.add(url.href)
  }
  if (!icons.size) return
  const images = all('img')
  for (let i = 0; i < Math.min(images.length, 128); i++) {
    const image = images[i]
    if (
      !image.complete
      || !icons.has(image.currentSrc)
      || !image.naturalWidth
      || !image.naturalHeight
      || Math.max(image.naturalWidth, image.naturalHeight) > 512
    )
      continue
    const canvas = Document.prototype.createElement.call(document, 'canvas')
    canvas.width = 24
    canvas.height = 24
    canvas.getContext('2d').drawImage(image, 0, 0, 24, 24)
    return canvas.toDataURL('image/png')
  }
}

function decodedIconScript() {
  return '(' + decodedPageIcon.toString() + ')(globalThis)'
}

module.exports = { captureMasked, paintCapture, decodedIconScript, pixelScale }
