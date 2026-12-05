const tags = new Set([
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
  'textPath',
  'marker',
  'pattern',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'title',
  'desc',
  'use',
])
const attrs = new Set([
  'xmlns',
  'xmlns:xlink',
  'id',
  'class',
  'style',
  'role',
  'aria-label',
  'aria-labelledby',
  'aria-describedby',
  'aria-roledescription',
  'viewBox',
  'preserveAspectRatio',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'dx',
  'dy',
  'd',
  'points',
  'transform',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'lengthAdjust',
  'textLength',
  'marker-start',
  'marker-mid',
  'marker-end',
  'markerWidth',
  'markerHeight',
  'refX',
  'refY',
  'orient',
  'markerUnits',
  'clip-path',
  'clipPathUnits',
  'mask',
  'patternUnits',
  'patternTransform',
  'gradientUnits',
  'gradientTransform',
  'offset',
  'stop-color',
  'stop-opacity',
  'href',
  'xlink:href',
  'tabindex',
  'focusable',
  'data-id',
  'data-node',
  'data-look',
])
function safeValue(value: string): boolean {
  if (/[&\\\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value) || /@|(?:javascript|data|https?|file)\s*:/iu.test(value)) return false
  return !/url\s*\(/iu.test(value.replace(/url\(\s*['"]?#[A-Za-z0-9_.:-]+['"]?\s*\)/giu, ''))
}

/** What one kind of SVG may hold, and how much of it. */
interface SvgProfile {
  tags: ReadonlySet<string>
  attrs: ReadonlySet<string>
  length: number
  tokens: number
  depth: number
  /** A value the lexer is about to judge, as the profile reads it. */
  value(text: string, style: boolean): boolean
  /** Every opening tag, its attributes and the open elements above it. */
  element?(name: string, attributes: ReadonlyMap<string, string>, stack: readonly string[]): boolean
  end?(): boolean
}

/** A bounded XML lexer, so the Trusted Types protected parent never parses SVG into DOM. */
function lexSvg(svg: string, profile: SvgProfile): boolean {
  if (
    svg.length > profile.length
    || !svg.trimStart().startsWith('<svg')
    || /<\?|<!|&(?!(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-f]{1,6});)/iu.test(svg)
  )
    return false
  const stack: string[] = [],
    token = /<[^>]*>|[^<]+/gu
  let end = 0,
    count = 0,
    root = false
  for (const match of svg.matchAll(token)) {
    if (match.index !== end || ++count > profile.tokens) return false
    end = match.index + match[0].length
    const value = match[0]
    if (!value.startsWith('<')) {
      if (!stack.length && value.trim()) return false
      if (stack.at(-1) === 'style' && !profile.value(value, true)) return false
      continue
    }
    const parsed = /^<(\/)?([A-Za-z][A-Za-z0-9]*)([\s\S]*?)(\/)?>$/u.exec(value)
    if (!parsed || !profile.tags.has(parsed[2]!)) return false
    const name = parsed[2]!
    if (parsed[1]) {
      if (parsed[3]!.trim() || parsed[4] || stack.pop() !== name) return false
      continue
    }
    if (!root) {
      if (name !== 'svg') return false
      root = true
    } else if (!stack.length) return false
    let rest = parsed[3]!,
      attributes = 0
    const seen = new Map<string, string>()
    while (rest.trim()) {
      const attr = /^\s+([A-Za-z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/u.exec(rest)
      if (!attr || ++attributes > 100 || !profile.attrs.has(attr[1]!) || attr[0].length > 200_000) return false
      const text = attr[2] ?? attr[3] ?? ''
      if ((!attr[1]!.startsWith('xmlns') && !profile.value(text, false)) || text.includes('<')) return false
      if ((attr[1] === 'href' || attr[1] === 'xlink:href') && !/^#[A-Za-z0-9_.:-]+$/u.test(text)) return false
      if (attr[1] === 'xmlns' && text !== 'http://www.w3.org/2000/svg') return false
      if (attr[1] === 'xmlns:xlink' && text !== 'http://www.w3.org/1999/xlink') return false
      seen.set(attr[1]!, text)
      rest = rest.slice(attr[0].length)
    }
    if (profile.element && !profile.element(name, seen, stack)) return false
    if (!parsed[4]) {
      stack.push(name)
      if (stack.length > profile.depth) return false
    }
  }
  return end === svg.length && root && !stack.length && (profile.end?.() ?? true)
}

const MERMAID: SvgProfile = { tags, attrs, length: 2_000_000, tokens: 50_000, depth: 128, value: safeValue }

/** Mermaid's own output, after the frame took out filters, data attributes and keyframes. */
export function isSafeDiagramSvg(svg: string): boolean {
  return lexSvg(svg, MERMAID)
}

export function validDiagramSource(source: string): boolean {
  return new TextEncoder().encode(source).length <= 50_000 && !/%%\s*\{|^\s*---|^\s*(?:click|linkStyle|classDef|style)\s/imu.test(source)
}

/**
 * A drawing an agent wrote by hand (a ```svg fence, or an .svg file it named): a narrower subset than Mermaid's output.
 * No `use`, `symbol`, `pattern`, `mask` or `textPath`, so nothing is drawn more than once by reference and nothing
 * links anywhere: no `href` at all. A marker holds a few shapes and no marker of its own.
 */
export const DRAWING_LIMITS = {
  /** The source as written, in UTF-8 bytes. */
  sourceBytes: 100_000,
  /** The checked drawing: what the frame sends back, after theme values and the size are written into it. */
  length: 400_000,
  elements: 3_000,
  depth: 32,
  markerElements: 8,
  /** The longer side of the drawing's own size, in CSS pixels. */
  side: 4_096,
} as const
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
const NOT_FOR_DRAWINGS = new Set([
  'xmlns:xlink',
  'href',
  'xlink:href',
  'marker-mid',
  'mask',
  'patternUnits',
  'patternTransform',
  'tabindex',
  'focusable',
  'data-id',
  'data-node',
  'data-look',
])
/** Presentation and geometry that only change how a shape is painted; their values pass the same check as every other. */
const DRAWING_PRESENTATION = [
  'letter-spacing',
  'word-spacing',
  'text-decoration',
  'visibility',
  'display',
  'vector-effect',
  'paint-order',
  'shape-rendering',
  'text-rendering',
  'clip-rule',
  'spreadMethod',
  'fx',
  'fy',
  'fr',
  'pathLength',
  'overflow',
  'font-variant',
  'baseline-shift',
] as const
export const DRAWING_ATTRIBUTES: ReadonlySet<string> = new Set([
  ...[...attrs].filter(name => !NOT_FOR_DRAWINGS.has(name)),
  ...DRAWING_PRESENTATION,
])
/**
 * The CSS functions a drawing's values may call: colours, variables, arithmetic, transforms and selector
 * pseudo-classes. None takes an image or a string it would load; `url()` is only ever `#id` (`safeValue`).
 */
const DRAWING_FUNCTIONS = new Set([
  '',
  'url',
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'var',
  'calc',
  'min',
  'max',
  'clamp',
  'translate',
  'translatex',
  'translatey',
  'scale',
  'scalex',
  'scaley',
  'rotate',
  'skewx',
  'skewy',
  'matrix',
  'not',
  'is',
  'where',
  'nth-child',
  'nth-last-child',
  'nth-of-type',
  'nth-last-of-type',
])
function drawingValue(text: string, style: boolean): boolean {
  // A serializer writes a style sheet's child combinator as `&gt;`; a named entity cannot spell a letter.
  const value = style ? text.replaceAll('&gt;', '>') : text
  if (!safeValue(value)) return false
  for (const match of value.matchAll(/([\w-]*)\s*\(/gu)) if (!DRAWING_FUNCTIONS.has(match[1]!.toLowerCase())) return false
  return true
}
const LENGTH = /^\s*(\d+(?:\.\d+)?|\.\d+)(?:px)?\s*$/u
/** A root's own size: plain numbers, both at least 1 and at most `DRAWING_LIMITS.side`. */
function drawingSide(value: string | undefined): number | undefined {
  const number = value === undefined ? NaN : Number(LENGTH.exec(value)?.[1])
  return Number.isFinite(number) && number >= 1 && number <= DRAWING_LIMITS.side ? number : undefined
}
export function viewBoxOf(value: string | undefined): { width: number; height: number } | undefined {
  const parts = value
    ?.trim()
    .split(/[\s,]+/u)
    .map(Number)
  if (parts?.length !== 4 || !parts.every(Number.isFinite) || parts[2]! <= 0 || parts[3]! <= 0) return undefined
  return { width: parts[2]!, height: parts[3]! }
}

/**
 * The drawing as the frame sends it back: the subset above, a root in the SVG namespace with a view box and its own
 * size in bounds, at most `DRAWING_LIMITS.elements` elements nested at most `depth` deep.
 */
export function isSafeDrawingSvg(svg: string): boolean {
  let elements = 0,
    inMarker = 0
  return lexSvg(svg, {
    tags: DRAWING_TAGS,
    attrs: DRAWING_ATTRIBUTES,
    length: DRAWING_LIMITS.length,
    tokens: DRAWING_LIMITS.elements * 4,
    depth: DRAWING_LIMITS.depth,
    value: drawingValue,
    element(name, attributes, stack) {
      if (++elements > DRAWING_LIMITS.elements) return false
      if (!stack.length)
        return (
          attributes.get('xmlns') === 'http://www.w3.org/2000/svg'
          && drawingSide(attributes.get('width')) !== undefined
          && drawingSide(attributes.get('height')) !== undefined
          && viewBoxOf(attributes.get('viewBox')) !== undefined
        )
      if (stack.includes('marker')) {
        if (name === 'marker' || ++inMarker > DRAWING_LIMITS.markerElements) return false
        if ([...attributes.keys()].some(key => key.startsWith('marker'))) return false
      } else if (name === 'marker') inMarker = 0
      return true
    },
  })
}

/** Cheap checks on the source before a frame is made for it: size, an SVG root, and no document type or entities. */
export function validDrawingSource(source: string): boolean {
  return (
    new TextEncoder().encode(source).length <= DRAWING_LIMITS.sourceBytes
    && /^﻿?(?:\s|<\?xml[^>]*\?>|<!--(?:(?!-->)[\s\S])*-->)*<svg[\s>/]/u.test(source)
    && !/<!(?!--)/u.test(source)
  )
}

/** The shape the source asks for, read from its root tag alone, to hold the drawing's place while it is drawn. */
export function drawingSizeHint(source: string): { width: number; height: number } | undefined {
  const tag = /<svg[\s>/][^>]*>/u.exec(source.slice(0, 4096))?.[0]
  if (!tag) return undefined
  const read = (name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'u').exec(tag)?.slice(1).find(Boolean)
  const box = viewBoxOf(read('viewBox'))
  let width = drawingSide(read('width')),
    height = drawingSide(read('height'))
  if (box) {
    if (width && !height) height = (width * box.height) / box.width
    else if (height && !width) width = (height * box.width) / box.height
    else if (!width && !height) ({ width, height } = box)
  }
  if (!width || !height) return undefined
  const scale = Math.min(1, DRAWING_LIMITS.side / Math.max(width, height))
  return { width: width * scale, height: height * scale }
}
