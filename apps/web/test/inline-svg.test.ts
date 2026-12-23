import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { FileMetadata } from '@latch-code/protocol'
import { MessageContent } from '../src/MessageContent.tsx'
import { DRAWING_LIMITS, drawingSizeHint, isSafeDiagramSvg, isSafeDrawingSvg, validDrawingSource } from '../src/preview/diagram-svg.ts'
import { DIAGRAM_THEMES, DRAWING_COLOURS, followsTheme, themeDrawingValue } from '../src/preview/diagramTheme.ts'
import { drawingFromAnswer, drawingTypeOf } from '../src/preview/fileImages.ts'
import { isFrameEvent } from '../src/preview/types.ts'
import { fakeHostApi } from './host-api.ts'

const ROOT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 240" width="680" height="240">'
const drawing = (body: string, root = ROOT) => `${root}${body}</svg>`

/** A drawing as an agent writes one, after the frame wrote the theme in: boxes, arrows with a marker, labels and a title. */
const ARCHITECTURE = drawing(
  [
    '<title>请求路径</title>',
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="#56565f"/></marker>',
    '<linearGradient id="fade" x1="0" x2="1"><stop offset="0" stop-color="#f3f3f6"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/></linearGradient>',
    '<clipPath id="clip"><rect width="680" height="240" rx="12"/></clipPath></defs>',
    '<style>.label{font:500 14px system-ui,sans-serif;fill:#17171a} g &gt; rect:not(.ghost){stroke:#dedee0}</style>',
    '<g clip-path="url(#clip)"><rect class="box" x="20" y="80" width="160" height="64" rx="10" fill="#f3f3f6" stroke="#dedee0"/>',
    '<text class="label" x="100" y="117" text-anchor="middle" dominant-baseline="middle" letter-spacing="0.2">客户端</text>',
    '<path d="M180 112H300" stroke="#56565f" stroke-width="1.5" marker-end="url(#arrow)" vector-effect="non-scaling-stroke"/>',
    '<text x="240" y="100" text-anchor="middle" font-size="12" fill="#56565f"><tspan font-weight="600">HTTPS</tspan> + SSE</text>',
    '<circle cx="600" cy="112" r="24" fill="url(#fade)" stroke="#00876a" paint-order="stroke"/></g>',
  ].join(''),
)

describe('the drawing checker', () => {
  it('accepts a realistic drawing and each presentation attribute it adds to the shared allowlist', () => {
    expect(isSafeDrawingSvg(ARCHITECTURE)).toBe(true)
    for (const [name, value] of [
      ['letter-spacing', '0.5'],
      ['word-spacing', '2'],
      ['text-decoration', 'underline'],
      ['visibility', 'hidden'],
      ['display', 'none'],
      ['vector-effect', 'non-scaling-stroke'],
      ['paint-order', 'stroke fill'],
      ['shape-rendering', 'crispEdges'],
      ['text-rendering', 'geometricPrecision'],
      ['clip-rule', 'evenodd'],
      ['spreadMethod', 'pad'],
      ['fx', '0.5'],
      ['fy', '0.5'],
      ['fr', '0.1'],
      ['pathLength', '100'],
      ['overflow', 'visible'],
      ['font-variant', 'small-caps'],
      ['baseline-shift', 'super'],
    ]) {
      expect(isSafeDrawingSvg(drawing(`<rect ${name}="${value}"/>`)), name).toBe(true)
      // The value check still applies to every one of them.
      expect(isSafeDrawingSvg(drawing(`<rect ${name}="url(https://invalid/x)"/>`)), name).toBe(false)
      expect(isSafeDrawingSvg(drawing(`<rect ${name}="image-set('x.png' 1x)"/>`)), name).toBe(false)
    }
  })

  // Each vector is refused whole: the reply shows the drawing's code.
  it.each([
    ['script', '<script>parent.ran=true</script>'],
    ['event handler', '<rect onload="parent.ran=true"/>'],
    ['event handler on the root', '', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10" onload="x()">'],
    ['foreignObject', '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>'],
    ['link', '<a href="https://invalid/"><text>go</text></a>'],
    ['external href', '<use href="https://invalid/s.svg#x"/>'],
    ['use by id', '<use href="#x"/>'],
    ['xlink:href', '<linearGradient id="g" xlink:href="#h"/>'],
    ['image of a data URL', '<image href="data:image/svg+xml;base64,PHN2Zy8+"/>'],
    ['CSS url()', '<rect style="fill:url(https://invalid/x)"/>'],
    ['CSS url() in a style sheet', '<style>rect{fill:url(//invalid/x)}</style>'],
    ['@import', '<style>@import "https://invalid/x.css";</style>'],
    ['@import without a scheme', '<style>@import "//invalid/x.css";</style>'],
    ['escaped @import', "<style>@\\69mport '//invalid/x.css';</style>"],
    ['escaped url() in an attribute', '<rect style="fill:\\75rl(https://invalid/x)"/>'],
    ['@font-face', '<style>@font-face{font-family:x;src:local(x)}</style>'],
    ['image-set', '<style>svg{background:image-set("//invalid/x.png" 1x)}</style>'],
    ['-webkit-image-set', '<rect style="fill:-webkit-image-set(x 1x)"/>'],
    ['an unknown function with a digit', '<rect style="fill:paint2(x)"/>'],
    ['an unknown function after a closing parenthesis', '<rect transform="rotate(1)image(x)"/>'],
    ['CSS escape', '<style>rect{fill:u\\72l(//invalid/x)}</style>'],
    ['numeric reference', '<style>rect{fill:u&#114;l(//invalid/x)}</style>'],
    ['animation', '<animate attributeName="fill" to="red" dur="1s"/>'],
    ['pattern', '<pattern id="p" width="1" height="1"><rect width="1" height="1"/></pattern>'],
    ['mask', '<mask id="m"><rect/></mask>'],
    ['textPath', '<text><textPath href="#p">x</textPath></text>'],
    ['symbol', '<symbol id="s"><rect/></symbol>'],
    ['marker-mid', '<path d="M0 0L1 1L2 0" marker-mid="url(#m)"/>'],
    ['a marker in a marker', '<marker id="a"><marker id="b"/></marker>'],
    ['a marker that places markers', '<marker id="a"><path d="M0 0L1 1" marker-end="url(#a)"/></marker>'],
    ['a marker with many shapes', `<marker id="a">${'<rect/>'.repeat(DRAWING_LIMITS.markerElements + 1)}</marker>`],
    ['filter attribute', '<rect filter="url(#f)"/>'],
    ['comment', '<!-- note --><rect/>'],
    ['CDATA', '<style><![CDATA[rect{fill:red}]]></style>'],
    ['processing instruction', '<?xml-stylesheet href="https://invalid/x.css"?><rect/>'],
    ['javascript scheme', '<rect style="fill:javascript:alert(1)"/>'],
  ])('refuses %s', (_name, body, root = ROOT) => {
    expect(isSafeDrawingSvg(drawing(body, root))).toBe(false)
  })

  it('refuses entities, document types and expansion before anything parses the source', () => {
    const laughs = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "lol"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;">]>${drawing('<text>&c;</text>')}`
    expect(validDrawingSource(laughs)).toBe(false)
    expect(isSafeDrawingSvg(laughs)).toBe(false)
    expect(validDrawingSource(`<!DOCTYPE svg>${drawing('')}`)).toBe(false)
    expect(isSafeDrawingSvg(drawing('<text>&ext;</text>'))).toBe(false)
    expect(isSafeDrawingSvg(drawing('<text>A &amp; B &lt; C</text>'))).toBe(true)
    // What a serializer writes for labels such as 'R&D -> x'.
    expect(isSafeDrawingSvg(drawing('<title>R&amp;D</title><text>R&amp;D -&gt; x &lt;y&gt;</text>'))).toBe(true)
  })

  it('bounds the size, the element count, the nesting and the root', () => {
    expect(isSafeDrawingSvg(drawing(`<desc>${'x'.repeat(DRAWING_LIMITS.length)}</desc>`))).toBe(false)
    expect(isSafeDrawingSvg(drawing('<rect/>'.repeat(DRAWING_LIMITS.elements - 1)))).toBe(true)
    expect(isSafeDrawingSvg(drawing('<rect/>'.repeat(DRAWING_LIMITS.elements)))).toBe(false)
    const nest = (depth: number) => drawing(`${'<g>'.repeat(depth)}<rect/>${'</g>'.repeat(depth)}`)
    expect(isSafeDrawingSvg(nest(DRAWING_LIMITS.depth - 2))).toBe(true)
    expect(isSafeDrawingSvg(nest(DRAWING_LIMITS.depth))).toBe(false)
    for (const root of [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10">',
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">',
      '<svg viewBox="0 0 10 10" width="10" height="10">',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="4097" height="10">',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="100%" height="10">',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 10" width="10" height="10">',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="0.5" height="10">',
    ])
      expect(isSafeDrawingSvg(drawing('<rect/>', root)), root).toBe(false)
    expect(validDrawingSource(`<svg>${'x'.repeat(DRAWING_LIMITS.sourceBytes)}</svg>`)).toBe(false)
  })

  it('reads a source that starts as models write it, and nothing else', () => {
    expect(validDrawingSource('<?xml version="1.0" encoding="UTF-8"?>\n<!-- made by hand -->\n<svg viewBox="0 0 1 1"></svg>')).toBe(true)
    expect(validDrawingSource('\n  <svg width="10" height="10"/>')).toBe(true)
    expect(validDrawingSource('<html><svg/></html>')).toBe(false)
    expect(validDrawingSource('<svgx/>')).toBe(false)
    expect(validDrawingSource('<svg><!ENTITY x "y"></svg>')).toBe(false)
  })

  it('holds a drawing’s place from its root tag alone', () => {
    expect(drawingSizeHint('<svg viewBox="0 0 680 240">')).toEqual({ width: 680, height: 240 })
    expect(drawingSizeHint('<svg width="340" viewBox="0 0 680 240">')).toEqual({ width: 340, height: 120 })
    expect(drawingSizeHint('<svg width="100%" viewBox="0 0 680 240">')).toEqual({ width: 680, height: 240 })
    expect(drawingSizeHint("<svg width='200px' height='100'>")).toEqual({ width: 200, height: 100 })
    expect(drawingSizeHint('<svg viewBox="0 0 40000 1000">')).toEqual({ width: 4096, height: 102.4 })
    expect(drawingSizeHint('<svg>')).toBeUndefined()
  })

  it('leaves Mermaid’s own allowlist as it was', () => {
    const mermaid = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${body}</svg>`
    expect(isSafeDiagramSvg(mermaid('<use href="#x"/><pattern id="p"/><mask id="m"/><g data-id="a"/>'))).toBe(true)
    expect(isSafeDiagramSvg(mermaid('<rect letter-spacing="1"/>'))).toBe(false)
    expect(isSafeDiagramSvg(mermaid('<rect style="fill:rgb(1,2,3)"/>'))).toBe(true)
  })

  it('takes a bounded label with the drawing from the frame, and nothing else', () => {
    expect(isFrameEvent({ type: 'diagram', svg: ARCHITECTURE, label: '请求路径' })).toBe(true)
    expect(isFrameEvent({ type: 'diagram', svg: ARCHITECTURE, label: 'x'.repeat(121) })).toBe(false)
    expect(isFrameEvent({ type: 'diagram', svg: ARCHITECTURE, label: 1 })).toBe(false)
    expect(isFrameEvent({ type: 'diagram', svg: ARCHITECTURE, href: 'https://invalid/' })).toBe(false)
  })
})

describe('a drawing in the page’s theme', () => {
  const tokens = readFileSync('packages/ui/src/tokens.css', 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '')
  const block = (selector: string) => {
    const start = tokens.indexOf(`${selector} {`)
    const body = tokens.slice(tokens.indexOf('{', start) + 1, tokens.indexOf('}', start))
    return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)].map(match => [match[1], match[2]!.trim()]))
  }
  it('takes every variable from the tokens, light and dark', () => {
    const light = block(':root')
    const dark = new Map([...light, ...block(":root[data-theme='dark']")])
    for (const [theme, values] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      const colours = DRAWING_COLOURS[theme]
      const token = (name: string) => values.get(name)
      expect(colours.text).toBe(token('--ink'))
      expect(colours.muted).toBe(token('--muted'))
      expect(colours.background).toBe(token('--canvas'))
      expect(colours.surface).toBe(token(theme === 'light' ? '--sunken' : '--card'))
      expect(colours.border).toBe(DIAGRAM_THEMES[theme].stroke)
      expect(colours.warning).toBe(token('--amber'))
      expect(colours.danger).toBe(token('--red'))
      for (const series of [1, 2, 3, 4] as const) expect(colours[`chart-${series}`]).toBe(token(`--chart-${series}`))
    }
  })

  it('writes the theme into values, keeping a fallback for a name it does not know', () => {
    expect(themeDrawingValue('var(--latch-text)', 'dark')).toBe('#ececef')
    expect(themeDrawingValue('fill:var( --latch-surface , #fff );stroke:currentColor', 'light')).toBe('fill:#f3f3f6;stroke:#17171a')
    expect(themeDrawingValue('var(--latch-unknown, rgb(1, 2, 3))', 'light')).toBe('rgb(1, 2, 3)')
    expect(themeDrawingValue('var(--latch-unknown)', 'light')).toBe('var(--latch-unknown)')
    expect(themeDrawingValue('var(--other, red)', 'light')).toBe('var(--other, red)')
    expect(themeDrawingValue('CURRENTCOLOR', 'dark')).toBe('#ececef')
    expect(followsTheme('var(--latch-chart-1)')).toBe(true)
    expect(followsTheme('#333')).toBe(false)
  })
})

describe('an SVG file a reply names', () => {
  const file = (overrides: Partial<FileMetadata> = {}) => ({
    status: 'ok',
    file: {
      handle: 'A'.repeat(22),
      name: 'flow.svg',
      root: 'default',
      path: 'out/flow.svg',
      ext: 'svg',
      kind: 'svg',
      mime: 'image/svg+xml',
      size: 2048,
      mtime: 1,
      etag: `"${'a'.repeat(32)}"`,
      limit: 1024 * 1024,
      secret: false,
      actions: { reveal: false, quicklook: false, open: false, download: true, preview: true },
      ...overrides,
    } satisfies FileMetadata,
  })
  const api = fakeHostApi()
  it('is read through its version-bound handle only when the Host would preview it and it is small enough', () => {
    expect(drawingTypeOf('out/Flow.SVG')).toBe(true)
    expect(drawingTypeOf('out/flow.svg.png')).toBe(false)
    expect(drawingFromAnswer(api, file())).toEqual({ url: `/link/api/files/${'A'.repeat(22)}?v=${'a'.repeat(32)}`, name: 'flow.svg' })
    expect(drawingFromAnswer(api, file({ secret: true }))).toBeUndefined()
    expect(
      drawingFromAnswer(api, file({ actions: { reveal: false, quicklook: false, open: false, download: true, preview: false } })),
    ).toBeUndefined()
    expect(drawingFromAnswer(api, file({ size: DRAWING_LIMITS.sourceBytes + 1 }))).toBeUndefined()
    expect(drawingFromAnswer(api, file({ kind: 'text', mime: 'application/octet-stream' }))).toBeUndefined()
    expect(drawingFromAnswer(api, { status: 'outside-roots' })).toBeUndefined()
  })
})

describe('a ```svg fence in a reply', () => {
  const render = (text: string, streaming = false) =>
    renderToStaticMarkup(createElement(MessageContent, { text, streaming, renderFrame: () => null }))
  it('stays code while it is open and becomes a drawing block once it closes', () => {
    expect(render('```svg\n<svg viewBox="0 0 10 10">', true)).not.toContain('message-diagram')
    expect(render('```svg\n<svg viewBox="0 0 10 10"><rect/></svg>\n```', true)).toContain('message-diagram')
  })
  it('is the ordinary code block with a quiet note when its source cannot be drawn', () => {
    const html = render('```svg\n<!DOCTYPE svg><svg viewBox="0 0 10 10"/>\n```')
    expect(html).not.toContain('message-diagram')
    expect(html).toContain('message-code-note')
    expect(html).toContain('按代码显示')
  })
  it('is never drawn without the frame', () => {
    expect(renderToStaticMarkup(createElement(MessageContent, { text: '```svg\n<svg viewBox="0 0 1 1"/>\n```' }))).not.toContain(
      'message-diagram',
    )
  })
})
