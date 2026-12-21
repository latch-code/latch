import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { themeColorFor } from '../src/preferences.ts'

/**
 * The page's stylesheets, its own and the design system's (@latch-code/ui/ui.css with the element defaults and the
 * primitives), read the design tokens of @latch-code/ui and keep to its scales.
 */
const stylesDir = new URL('../src/styles/', import.meta.url)
const lazyStylesDir = new URL('../src/styles/lazy/', import.meta.url)
const files = readdirSync(stylesDir).filter(name => name.endsWith('.css'))
const lazyFiles = readdirSync(lazyStylesDir).filter(name => name.endsWith('.css'))
const read = (url: URL | string) => readFileSync(url, 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '')
const resolve = createRequire(import.meta.url).resolve
const tokens = read(resolve('@latch-code/ui/tokens.css'))
const uiEntry = pathToFileURL(resolve('@latch-code/ui/ui.css'))
const uiFiles = [...read(uiEntry).matchAll(/@import '\.\/([\w/-]+\.css)'/gu)].map(match => match[1])
const sheets = new Map([
  ...files.map(name => [name, read(new URL(name, stylesDir))] as const),
  ...lazyFiles.map(name => [`lazy/${name}`, read(new URL(name, lazyStylesDir))] as const),
  ...uiFiles.map(name => [`@latch-code/ui/${name}`, read(new URL(name, uiEntry))] as const),
])

interface Declaration {
  file: string
  selector: string
  property: string
  value: string
}

/** Every declaration of every innermost block (rules inside @media and @supports included). */
function declarations(): Declaration[] {
  const found: Declaration[] = []
  for (const [file, text] of sheets) {
    for (const rule of text.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
      const selector = rule[1].trim().replace(/\s+/gu, ' ')
      for (const part of rule[2].split(';')) {
        const colon = part.indexOf(':')
        if (colon < 0) continue
        found.push({
          file,
          selector,
          property: part.slice(0, colon).trim(),
          // The security layer pins some values with !important; the value is what the scales and tokens govern.
          value: part
            .slice(colon + 1)
            .replace(/\s+/gu, ' ')
            .replace(/\s*!important$/u, '')
            .trim(),
        })
      }
    }
  }
  return found
}

/** The inside of the block whose `{` is at `open`. */
const body = (text: string, open: number) => {
  let depth = 0
  let end = open
  do {
    if (text[end] === '{') depth++
    else if (text[end] === '}') depth--
    end++
  } while (depth > 0)
  return text.slice(open + 1, end - 1)
}
/** A comma-separated list split at its top level (commas inside parentheses stay), each item tidied. */
const list = (selector: string) => {
  const parts: string[] = []
  let depth = 0
  let part = ''
  for (const char of selector) {
    if (char === '(') depth++
    if (char === ')') depth--
    if (char === ',' && depth === 0) {
      parts.push(part)
      part = ''
    } else part += char
  }
  return [...parts, part].map(item => item.replace(/\s+/gu, ' ').replaceAll('"', "'").trim()).filter(Boolean)
}

const where = ({ file, selector, property, value }: Declaration) => `${file} ${selector} { ${property}: ${value} }`

/** The first hex value a token takes in `text`. */
const hexOf = (text: string, name: string) => new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'iu').exec(text)?.[1]

/** Masks use black for opacity, and a pairing QR code stays dark on white in both themes so scanners can read it. */
const literalAllowed = (item: Declaration) =>
  item.property.endsWith('mask-image') || (item.selector === '.pair-qr' && item.property === 'background' && item.value === '#ffffff')

describe('page stylesheets', () => {
  it('imports every stylesheet into a cascade layer, with the security surfaces last', () => {
    const index = sheets.get('index.css') ?? ''
    expect(index).toMatch(/^\s*@import '@latch-code\/ui\/tokens\.css';/u)
    const layered = [...index.matchAll(/@import '\.\/([\w-]+\.css)' layer\(([\w.-]+)\);/gu)].map(match => [match[1], match[2]])
    expect(layered.map(([name]) => name).toSorted()).toEqual(files.filter(name => name !== 'index.css').toSorted())
    expect(layered.at(-1)).toEqual(['security.css', 'security'])
    expect(
      index
        .replace(/@import [^;]+;/gu, '')
        .replace(/@layer [^;]+;/gu, '')
        .trim(),
    ).toBe('')
  })

  it('wraps every lazy route/panel stylesheet strictly inside @layer app so @layer security always wins regardless of load order', () => {
    expect(lazyFiles.length).toBeGreaterThan(0)
    const violations: string[] = []
    for (const name of lazyFiles) {
      const text = (sheets.get(`lazy/${name}`) ?? '').trim()
      // Allow optional @import ... layer(app...); statements before the @layer app... { ... } block, and nothing else at top level.
      let rest = text
      for (;;) {
        const imported = /^@import\s+'[^']+'\s+layer\(app(?:\.[\w-]+)?\);\s*/u.exec(rest)
        if (!imported) break
        rest = rest.slice(imported[0].length)
      }
      const layerHead = /^@layer\s+app(?:\.[\w-]+)?\s*\{/u.exec(rest)
      if (!layerHead) {
        violations.push(`lazy/${name}: missing top-level @layer app { ... } wrapper`)
        continue
      }
      const open = rest.indexOf('{')
      const inner = body(rest, open)
      const after = rest.slice(open + 1 + inner.length + 1).trim()
      if (after.length > 0) violations.push(`lazy/${name}: unexpected top-level rules outside @layer app { ... }`)
    }
    expect(violations).toEqual([])
  })

  it('reads only tokens that @latch-code/ui defines', () => {
    // A primitive may also keep its own geometry in a custom property it declares (--tile-size, --track-width).
    const defined = new Set([tokens, ...sheets.values()].flatMap(text => [...text.matchAll(/(--[\w-]+)\s*:/gu)].map(match => match[1])))
    const missing = [...sheets].flatMap(([file, text]) =>
      [...text.matchAll(/var\((--[\w-]+)/gu)].filter(match => !defined.has(match[1])).map(match => `${file} ${match[1]}`),
    )
    expect(missing).toEqual([])
  })

  it('takes every colour from the tokens', () => {
    const literal = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|lab|lch)\(|\b(?:white|black)\b/iu
    expect(
      declarations()
        .filter(item => literal.test(item.value) && !literalAllowed(item))
        .map(where),
    ).toEqual([])
  })

  it('sets type only through the role tokens, with weights 400, 500 and 600', () => {
    const wrong = declarations().filter(item => {
      if (item.property === 'font-size') return !/^(?:var\(--fs-[\w-]+\)|inherit)$/u.test(item.value)
      if (item.property === 'line-height') return !/^(?:var\(--lh-[\w-]+\)|inherit)$/u.test(item.value)
      if (item.property === 'font') return item.value !== 'inherit'
      if (item.property === 'font-weight') return !/^(?:400|500|600)$/u.test(item.value)
      if (item.property === 'letter-spacing') return !/^(?:var\(--ls-[\w-]+\)|0|inherit)$/u.test(item.value)
      return false
    })
    expect(wrong.map(where)).toEqual([])
  })

  it('keeps padding, margins and gaps off the values between the spacing steps', () => {
    const between = /(?:^|[^\d.])(?:14|18|22|26)px/u
    const wrong = declarations().filter(
      item => /^(?:padding|margin|gap|row-gap|column-gap)/u.test(item.property) && between.test(item.value),
    )
    expect(wrong.map(where)).toEqual([])
  })

  it('uses opacity only to hide, to fade in and out, and for the 45% of a disabled control', () => {
    // A keyframe is a step of a fade, such as the breathing of a skeleton.
    const keyframe = /^(?:from|to|\d+%)$/u
    const wrong = declarations().filter(
      item => item.property === 'opacity' && !keyframe.test(item.selector) && !/^(?:0|1|0\.45)$/u.test(item.value),
    )
    expect(wrong.map(where)).toEqual([])
  })

  it('colours the browser bar with the sidebar grey, the colour of the window, at every width, in both themes', () => {
    const dark = tokens.slice(tokens.indexOf(":root[data-theme='dark']"))
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
    const metas = [...html.matchAll(/<meta name="theme-color" content="([^"]+)" media="([^"]+)" \/>/gu)]
    expect(metas.map(match => [match[2], match[1]])).toEqual([
      ['(prefers-color-scheme: light)', hexOf(tokens, '--sidebar')],
      ['(prefers-color-scheme: dark)', hexOf(dark, '--sidebar')],
    ])
    // A chosen theme overrides the scheme of each media query.
    for (const [, content, media] of metas) {
      expect(themeColorFor(media, 'system')).toBe(content)
      const scheme = media.includes('dark') ? 'dark' : 'light'
      const other = scheme === 'dark' ? 'light' : 'dark'
      expect(themeColorFor(media, scheme)).toBe(content)
      expect(themeColorFor(media, other)).toBe(metas.find(item => item[2] === media.replace(scheme, other))?.[1])
    }
  })

  it('draws the keyboard ring outside every control filled in the accent, where it shows', () => {
    const all = declarations()
    const filled = all.filter(
      item =>
        (/^background(-color)?$/u.test(item.property) && /^var\(--accent(-hover)?\)$/u.test(item.value))
        || (item.property === 'box-shadow' && /^inset 0 0 0 \d+px var\(--accent\)$/u.test(item.value) && item.selector.includes('radio'))
        || item.property === 'accent-color',
    )
    const firstClass = (selector: string) => /\.(?!ui-input)[\w-]+/u.exec(selector.replace(/\[data-secure\]\s*/u, ''))?.[0]
    const ringed = all.filter(
      item => item.selector.includes(':focus-visible') && item.property === 'outline-offset' && item.value === '2px',
    )
    const missing = filled.filter(item => {
      // A simple selector that requires inert on its subject cannot match a focusable control.
      if (/^\.[\w-]+\[inert\]$/u.test(item.selector)) return false
      const name = firstClass(item.selector)
      return !name || !ringed.some(ring => ring.selector.includes(name))
    })
    expect(filled.length).toBeGreaterThan(5)
    expect(missing.map(where)).toEqual([])
  })

  it('runs every loop only under no-preference, so reduced motion stands still', () => {
    const outsideNoPreference = (text: string) => {
      let rest = text
      for (;;) {
        const start = rest.indexOf('@media (prefers-reduced-motion: no-preference)')
        if (start < 0) return rest
        let depth = 0
        let end = rest.indexOf('{', start)
        do {
          if (rest[end] === '{') depth++
          else if (rest[end] === '}') depth--
          end++
        } while (depth > 0)
        rest = rest.slice(0, start) + rest.slice(end)
      }
    }
    const loops = [...sheets].filter(([, text]) => /\binfinite\b/u.test(outsideNoPreference(text))).map(([name]) => name)
    expect(loops).toEqual([])
  })

  it('fades hover and press fills over --m-micro both ways: no rule snaps them on', () => {
    expect(
      declarations()
        .filter(item => item.property === 'transition-duration' && /^0s/u.test(item.value))
        .map(where),
    ).toEqual([])
  })

  it('writes every reduced-motion rule a second time for 减弱 on the root', () => {
    const pending = new Set<string>()
    // A mirror may group its subjects as `:is(…)`; each one in it counts.
    const spread = (selector: string): string[] => {
      const at = selector.indexOf(':is(')
      if (at < 0) return [selector]
      let depth = 0
      let end = at + 3
      do {
        if (selector[end] === '(') depth++
        else if (selector[end] === ')') depth--
        end++
      } while (depth > 0)
      return list(selector.slice(at + 4, end - 1)).flatMap(item => spread(selector.slice(0, at) + item + selector.slice(end)))
    }
    const missing: string[] = []
    for (const [file, text] of sheets) {
      if (pending.has(file)) continue
      const mirrored = new Set(
        [...text.matchAll(/([^{};]+)\{/gu)]
          .map(match => match[1].trim())
          .filter(head => !head.startsWith('@'))
          .flatMap(head => list(head).flatMap(spread)),
      )
      // The subjects of the rules in a block, @starting-style included; @keyframes there are redefinitions, not rules.
      const subjects = (block: string) =>
        [...block.replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/gu, '').matchAll(/([^{};]+)\{/gu)]
          .map(match => match[1].trim())
          .filter(head => !head.startsWith('@'))
          .flatMap(list)
      for (const media of text.matchAll(/@media[^{]*prefers-reduced-motion: reduce[^{]*\{/gu)) {
        for (const subject of new Set(subjects(body(text, (media.index ?? 0) + media[0].length - 1)))) {
          if (!mirrored.has(`:root[data-motion='reduce'] ${subject}`) && !mirrored.has(`:where(:root[data-motion='reduce']) ${subject}`))
            missing.push(`${file} ${subject}`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  it('times the pairing chip, the team drawing and the upload bar on the motion tokens', () => {
    const files = new Set(['security-devices.css', 'lazy/teams.css', 'attachments.css'])
    // A time written inside calc() or var() is not a literal.
    const literal = (value: string) => {
      let flat = value
      while (/\w*\([^()]*\)/u.test(flat)) flat = flat.replace(/\w*\([^()]*\)/gu, 'X')
      return flat.split(/[\s,]+/u).some(word => /^\d*\.?\d+m?s$/u.test(word) && !/^0m?s$/u.test(word))
    }
    const raw = declarations().filter(
      item => files.has(item.file) && /^(?:animation|transition)(?:-duration)?$/u.test(item.property) && literal(item.value),
    )
    expect(raw.map(where)).toEqual([])
  })

  it('balances headings and keeps the sticky search row of a menu opaque, so rows do not show through', () => {
    const all = declarations()
    expect(all.some(item => item.selector.includes('h1') && item.property === 'text-wrap' && item.value === 'balance')).toBe(true)
    expect(all.find(item => item.selector === '.ui-menu-search' && item.property === 'background')?.value).toBe('var(--raised)')
  })

  it('rounds corners only on the radius scale, without a corner shape', () => {
    // The scale (4, 6, 8, 12, 16, full and 2 for bars), circles, and what follows from it: a tile's size × 0.225, a
    // nested radius, a primitive's or an overlay kind's own radius property (--layer-radius) and the app icon's ring,
    // which follows its own artwork's corner.
    const allowed = (value: string) => {
      // A value per corner, each a step of the scale or 0, or one value that follows from the scale.
      const steps = value.replace(/var\(--(?:r-(?:2|4|6|8|12|16|full)|(?:tip|layer|modal)-radius)\)/gu, 'R')
      return (
        /^(?:(?:R|0)(?: |$))+$/u.test(steps)
        || /^(?:inherit|50%|20%|var\(--[\w-]+-radius\)|round\(calc\(.*\* 0\.225\), 1px\)|calc\(.*\))$/u.test(value)
      )
    }
    const wrong = declarations().filter(
      item => (/^border(?:-[a-z]+)*-radius$/u.test(item.property) && !allowed(item.value)) || item.property === 'corner-shape',
    )
    expect(wrong.map(where)).toEqual([])
  })

  /*
   * The overlays, by kind: each surface a layer is drawn on, as the class that names it. A rule styles the surface when
   * the class is its selector's subject (what the last compound selects), with or without attributes and states.
   */
  const OVERLAYS = {
    tooltip: ['ui-tooltip'],
    popover: ['ui-popover', 'ui-suggest', 'ui-toast', 'side-question', 'conversation-rail-preview'],
    drawer: ['ui-drawer'],
    modal: [
      'ui-dialog-surface',
      'ui-modal-surface',
      'ui-modal-dialog',
      'ui-sheet-surface',
      'command-palette',
      'shortcuts-overlay',
      'history-dialog',
      'pair-sheet',
    ],
  } as const
  const RULES: Record<keyof typeof OVERLAYS, { radius: string; shadow: string }> = {
    tooltip: { radius: '--tip-radius', shadow: '--sh-tip|--sh-pop' },
    popover: { radius: '--layer-radius', shadow: '--sh-pop' },
    drawer: { radius: '--modal-radius', shadow: '--sh-lift' },
    modal: { radius: '--modal-radius', shadow: '--sh-dialog' },
  }
  const kindOf = (selector: string): keyof typeof OVERLAYS | undefined => {
    // A popover drawn as a phone sheet is a sheet.
    if (/\[data-sheet\]$/u.test(selector)) return 'modal'
    const subject = selector.split(',').map(part => part.trim().split(/\s+|>/u).at(-1) ?? '')
    return (Object.keys(OVERLAYS) as Array<keyof typeof OVERLAYS>).find(kind =>
      subject.some(compound => OVERLAYS[kind].some(name => new RegExp(`\\.${name}(?![\\w-])`, 'u').test(compound))),
    )
  }

  it('sizes every overlay from the five steps of the layer scale, never a width of its own', () => {
    const wrong = declarations().filter(
      item =>
        kindOf(item.selector)
        && /^(?:min-|max-)?width$/u.test(item.property)
        && /\b\d{3,}px/u.test(item.value)
        && !item.value.includes('var(--layer-'),
    )
    expect(wrong.map(where)).toEqual([])
  })

  it('gives each kind of overlay its one radius and one shadow', () => {
    const wrong = declarations().filter(item => {
      const kind = kindOf(item.selector)
      if (!kind) return false
      if (/^border(?:-[a-z]+)*-radius$/u.test(item.property))
        return !item.value.split(' ').every(part => part === '0' || part === `var(${RULES[kind].radius})`)
      if (item.property === 'box-shadow') return !new RegExp(`^(?:none|var\\((?:${RULES[kind].shadow})\\))$`, 'u').test(item.value)
      return false
    })
    expect(wrong.map(where)).toEqual([])
  })

  it('stacks what is not in the top layer by the z-order table: no high z-index of its own', () => {
    const wrong = declarations().filter(item => item.property === 'z-index' && /^\d{2,}$/u.test(item.value))
    expect(wrong.map(where)).toEqual([])
  })

  it('opens popovers and menus on --m-enter, drawers on --m-panel, and dialogs and sheets on --m-sheet', () => {
    const timing: Record<keyof typeof OVERLAYS, string> = {
      tooltip: '--m-enter',
      popover: '--m-enter',
      drawer: '--m-panel',
      modal: '--m-sheet',
    }
    const wrong = declarations().filter(item => {
      const kind = kindOf(item.selector)
      if (!kind || !/^(?:animation|transition)$/u.test(item.property)) return false
      const durations = [...item.value.matchAll(/var\((--m-[\w-]+)\)/gu)].map(match => match[1])
      return durations.some(duration => duration !== timing[kind] && duration !== '--m-micro')
    })
    expect(wrong.map(where)).toEqual([])
  })
})
