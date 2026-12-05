import { DRAWING_ATTRIBUTES, DRAWING_LIMITS, isSafeDrawingSvg, validDrawingSource, viewBoxOf } from './diagram-svg.ts'
import { followsTheme, themeDrawingValue, type DiagramTheme } from './diagramTheme.ts'

// Frame only: the frame entry hands in its parser, as the parent never parses SVG into DOM (Trusted Types); the parent
// re-checks what this returns with `isSafeDrawingSvg` before it becomes an image.

const SVG = 'http://www.w3.org/2000/svg'
const XMLNS = 'http://www.w3.org/2000/xmlns/'
const DRAWING_TAGS = new Set([
  'svg',
  'g',
  'defs',
  'style',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'marker',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'title',
  'desc',
])
/** Editor and animation leftovers that draw nothing in a still image: taken out, the rest is drawn. */
const DROPPED_TAGS = new Set(['metadata', 'filter', 'animate', 'animateTransform', 'animateMotion', 'animateColor', 'set'])
const DROPPED_ATTRIBUTES = new Set(['version', 'baseProfile', 'filter', 'enable-background'])

class Refused extends Error {}

/**
 * The drawing an agent wrote, as an image the parent may show: anything active or external refuses the whole drawing
 * (it stays code); comments, editor metadata, filters, animation and unknown presentation attributes are left out. The
 * theme's colours are written in, and the root gets a view box and its own size within bounds.
 */
export function prepareDrawing(source: string, theme: DiagramTheme, parser: DOMParser): { svg: string; label?: string } | undefined {
  if (!validDrawingSource(source)) return undefined
  // Written as it would be inline in HTML, without a namespace: the XML parser would not know it as SVG.
  const root = /<svg(?=[\s>/])[^>]*>/u.exec(source)
  const text =
    root && !/\sxmlns\s*=/u.test(root[0]) ? `${source.slice(0, root.index + 4)} xmlns="${SVG}"${source.slice(root.index + 4)}` : source
  const document = parser.parseFromString(text, 'image/svg+xml')
  const svg = document.documentElement
  if (document.getElementsByTagName('parsererror').length || svg.namespaceURI !== SVG || svg.localName !== 'svg') return undefined
  let elements = 0,
    themed = false
  const paint = (value: string) => {
    if (followsTheme(value)) themed = true
    return themeDrawingValue(value, theme)
  }
  const walk = (element: Element, depth: number) => {
    // One element is kept for the paper a dark page may need.
    if (depth > DRAWING_LIMITS.depth || ++elements >= DRAWING_LIMITS.elements) throw new Refused()
    for (const attribute of [...element.attributes]) {
      const name = attribute.name
      if (/^on/iu.test(attribute.localName) || attribute.localName === 'href') throw new Refused()
      if (name === 'xmlns') continue
      if (
        attribute.namespaceURI === XMLNS
        || (attribute.namespaceURI !== null && attribute.namespaceURI !== XMLNS)
        || name.startsWith('data-')
        || DROPPED_ATTRIBUTES.has(name)
        || !DRAWING_ATTRIBUTES.has(name)
      ) {
        element.removeAttributeNode(attribute)
        continue
      }
      const value = paint(attribute.value)
      if (value !== attribute.value) element.setAttribute(name, value)
    }
    for (const child of [...element.childNodes]) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const node = child as Element
        if (node.namespaceURI !== SVG) throw new Refused()
        if (DROPPED_TAGS.has(node.localName)) node.remove()
        else if (!DRAWING_TAGS.has(node.localName)) throw new Refused()
        else walk(node, depth + 1)
      } else if (child.nodeType === Node.CDATA_SECTION_NODE) {
        child.replaceWith(document.createTextNode((child as CDATASection).data))
      } else if (child.nodeType !== Node.TEXT_NODE) child.remove()
    }
    if (element.localName === 'style') element.textContent = paint(element.textContent ?? '')
  }
  try {
    walk(svg, 1)
  } catch (error) {
    if (error instanceof Refused) return undefined
    throw error
  }
  const box = viewBoxOf(svg.getAttribute('viewBox') ?? undefined)
  // A percentage or other relative size reads as unset: the view box gives the shape.
  const length = (name: string) => {
    const value = Number(/^\s*(\d+(?:\.\d+)?|\.\d+)(?:px)?\s*$/u.exec(svg.getAttribute(name) ?? '')?.[1])
    return Number.isFinite(value) && value > 0 ? value : undefined
  }
  let width = length('width'),
    height = length('height')
  if (box) {
    if (width && !height) height = (width * box.height) / box.width
    else if (height && !width) width = (height * box.width) / box.height
    else if (!width && !height) ({ width, height } = box)
  }
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height)) return undefined
  if (!box) svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
  const scale = Math.min(1, DRAWING_LIMITS.side / Math.max(width, height))
  const round = (value: number) => Math.round(value * scale * 100) / 100
  if (round(width) < 1 || round(height) < 1) return undefined
  svg.setAttribute('width', String(round(width)))
  svg.setAttribute('height', String(round(height)))
  // A drawing with fixed colours was made for a light page: on a dark one it is shown on paper, as a picture would be.
  if (!themed && theme === 'dark') {
    const view = viewBoxOf(svg.getAttribute('viewBox') ?? undefined)!
    const [x, y] = (svg.getAttribute('viewBox') ?? '')
      .trim()
      .split(/[\s,]+/u)
      .map(Number)
    const paper = document.createElementNS(SVG, 'rect')
    for (const [name, value] of [
      ['x', x],
      ['y', y],
      ['width', view.width],
      ['height', view.height],
    ] as const)
      paper.setAttribute(name, String(value))
    paper.setAttribute('fill', '#ffffff')
    svg.insertBefore(paper, svg.firstChild)
  }
  const title = [...svg.children].find(child => child.localName === 'title')
  const label = title?.textContent?.replace(/\s+/gu, ' ').trim().slice(0, 120)
  const output = new XMLSerializer().serializeToString(svg)
  return isSafeDrawingSvg(output) ? { svg: output, ...(label ? { label } : {}) } : undefined
}
