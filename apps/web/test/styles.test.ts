import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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

/** The blocks of `text` with their heads, not those inside them. */
function* blocks(text: string): Generator<[head: string, inner: string]> {
  for (let at = 0, open = text.indexOf('{'); open >= 0; open = text.indexOf('{', at)) {
    const inner = body(text, open)
    yield [text.slice(at, open).split(';').at(-1)!.replace(/\s+/gu, ' ').trim(), inner]
    at = open + inner.length + 2
  }
}

/** One compound of a selector, by its simple selectors, and how it stands to the compound before it. */
interface Step {
  joined: string
  simple: string[]
}
/** A rule of a sub-layer of app, once for each selector it lists. */
interface Placed {
  file: string
  rank: number
  selector: string
  steps: Step[]
  weight: number[]
  /** The window widths it holds in. */
  widths: [number, number]
  set: Array<[property: string, value: string]>
}

const SIMPLE = /::?[\w-]+(?:\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?|\[[^\]]*\]|[.#]?[\w-]+|\*/gu
/** `:is(…)` and `:where(…)` written out, one selector for each choice. */
const choices = (selector: string): string[] => {
  const at = /:(?:is|where)\(/u.exec(selector)
  if (!at) return [selector]
  const open = at.index + at[0].length - 1
  let end = open
  for (let depth = 0; end === open || depth > 0; end++) depth += selector[end] === '(' ? 1 : selector[end] === ')' ? -1 : 0
  return list(selector.slice(open + 1, end - 1)).flatMap(item => choices(selector.slice(0, at.index) + item + selector.slice(end)))
}
const steps = (selector: string): Step[] => {
  const found: Step[] = []
  let joined = ''
  let depth = 0
  let compound = ''
  for (const char of `${selector} `) {
    if (char === '(' || char === '[') depth++
    if (char === ')' || char === ']') depth--
    if (depth > 0 || !/[\s>+~]/u.test(char)) {
      compound += char
      continue
    }
    if (compound) {
      // `:not(a, b)` is `:not(a):not(b)`.
      const simple = [...compound.matchAll(SIMPLE)].flatMap(([part]) =>
        part.startsWith(':not(') ? list(part.slice(5, -1)).map(item => `:not(${item})`) : [part],
      )
      found.push({ joined, simple })
      compound = ''
      joined = ' '
    }
    if (/[>+~]/u.test(char)) joined = char
  }
  return found
}
const compare = (one: number[], other: number[]) => one.map((count, at) => count - other[at]).find(Boolean) ?? 0
/** Specificity: ids, then classes with attributes and states, then elements. */
const weigh = (selector: string): number[] =>
  steps(selector)
    .flatMap(step => step.simple)
    .map(simple => {
      const inside = /^:(is|not|has|where)\((.*)\)$/su.exec(simple)
      if (inside) return inside[1] === 'where' ? [0, 0, 0] : list(inside[2]).map(weigh).toSorted(compare).at(-1)!
      return [simple.startsWith('#'), /^(?:[.[]|:(?!:))/u.test(simple), /^(?:::|[a-z])/u.test(simple)].map(Number)
    })
    .reduce((sum, part) => sum.map((count, at) => count + part[at]), [0, 0, 0])

function place(file: string, rank: number, text: string, widths: [number, number] = [0, Infinity]): Placed[] {
  return [...blocks(text)].flatMap(([head, inner]) => {
    if (/^@(?:media|container|supports)\b/u.test(head)) {
      const bound = (side: string) => [...head.matchAll(new RegExp(`${side}-width: ([\\d.]+)px`, 'gu'))].map(match => Number(match[1]))
      const narrowed = head.startsWith('@media') && !head.includes(',')
      return place(file, rank, inner, narrowed ? [Math.max(widths[0], ...bound('min')), Math.min(widths[1], ...bound('max'))] : widths)
    }
    if (head.startsWith('@')) return []
    const set = inner.split(';').flatMap((part): Array<[string, string]> => {
      const colon = part.indexOf(':')
      return colon < 0
        ? []
        : [
            [
              part.slice(0, colon).trim(),
              part
                .slice(colon + 1)
                .replace(/\s+/gu, ' ')
                .trim(),
            ],
          ]
    })
    return list(head).flatMap(selector =>
      choices(selector).map(choice => ({ file, rank, selector, steps: steps(choice), weight: weigh(selector), widths, set })),
    )
  })
}
/** Everything the page draws stands in these, whether or not a selector says so. */
const ROOMS = new Set(['.app-shell', '.workspace', '.sidebar'])
/** Whether what matches the compound `one` matches `other` too. */
const meetsAll = (one: Step, other: Step) => {
  const element = (step: Step) => step.simple.filter(simple => simple.startsWith('::')).join('')
  return (
    element(one) === element(other)
    && other.simple.every(simple =>
      one.simple.some(own => own === simple || (simple.endsWith(']') && own.startsWith(`${simple.slice(0, -1)}=`))),
    )
  )
}
/** Whether every element the selector `one` matches is matched by `other` too. */
const implies = (one: Step[], other: Step[]): boolean => {
  if (!meetsAll(one.at(-1)!, other.at(-1)!)) return false
  const [before, joined] = [other.slice(0, -1), other.at(-1)!.joined]
  if (before.length === 0 || before.every(step => step.simple.every(simple => ROOMS.has(simple)))) return true
  for (let at = one.length - 1; at > 0; at--) {
    if (joined !== ' ' && (one[at].joined !== joined || at < one.length - 1)) return false
    if (implies(one.slice(0, at), before)) return true
  }
  return false
}
/** Whether two properties set the same thing: one is the other, or its shorthand. */
const meets = (one: string, other: string) => {
  if (one === other) return true
  if (one.startsWith('--') || other.startsWith('--')) return false
  const own =
    /^(?:flex-(?:direction|wrap|flow)|border-(?:.+-)?radius|border-(?:collapse|spacing)|overflow-(?:wrap|anchor)|outline-offset)$/u
  if (own.test(one) || own.test(other)) return false
  const [short, long] = one.length < other.length ? [one, other] : [other, one]
  return (
    long.startsWith(`${short}-`)
    || (short === 'gap' && /^(?:row|column)-gap$/u.test(long))
    || (/^(?:top|right|bottom|left)$/u.test(short) && long.startsWith('inset'))
    || (short === 'inset' && /^(?:top|right|bottom|left)$/u.test(long))
  )
}

interface Module {
  /** What loads with it, and what it loads later. */
  imports: string[]
  opens: string[]
  sheets: string[]
  /** The class names written in its `className`s. */
  classes: Set<string>
}

const sourceDir = fileURLToPath(new URL('../src/', import.meta.url))
function modules(): Map<string, Module> {
  const found = new Map<string, Module>()
  for (const name of readdirSync(sourceDir, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/u.test(name)) continue
    const file = join(sourceDir, name)
    const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gmu, '')
    const paths = (pattern: RegExp) => [...text.matchAll(pattern)].map(match => join(dirname(file), match[1]))
    const named = paths(/^\s*(?:import|export)\s+(?!type\s)(?:[^'"]*?\sfrom\s+)?'(\.[^']+)'/gmu)
    const classes = new Set<string>()
    for (const match of text.matchAll(/\b\w*[cC]lassName=(?:"([^"]*)"|\{)/gu)) {
      const written =
        match[1]
        ?? [...body(text, match.index + match[0].length - 1).matchAll(/(['"`])((?:(?!\1).)*)\1/gsu)].map(literal => literal[2]).join(' ')
      for (const word of written.split(/[\s${}]+/u)) if (/^[a-z][a-z0-9-]*$/u.test(word)) classes.add(word)
    }
    found.set(file, {
      imports: named.filter(path => !path.endsWith('.css')),
      opens: paths(/\bimport\('(\.[^']+)'\)/gu),
      sheets: named.filter(path => path.endsWith('.css')).map(path => `lazy/${basename(path)}`),
      classes,
    })
  }
  return found
}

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
    const violations = lazyFiles.filter(name => {
      // Optional @import … layer(app…) statements, then nothing but @layer app… { … } blocks.
      const text = (sheets.get(`lazy/${name}`) ?? '').replace(/^(?:\s*@import\s+'[^']+'\s+layer\(app(?:\.[\w-]+)?\);)*/u, '').trim()
      const heads = [...blocks(text)].map(([head]) => head)
      return heads.length === 0 || !heads.every(head => /^@layer\s+app(?:\.[\w-]+)?$/u.test(head))
    })
    expect(violations).toEqual([])
  })

  /**
   * Between the sub-layers of app the later one wins whatever the specificity, so a rule for one place in an earlier
   * sub-layer is silently lost to the plain rule of the piece in a later one.
   */
  it('leaves no rule for one place in an earlier sub-layer than the plain rule it refines', () => {
    const order = /@layer ([^;{]+);/u.exec(sheets.get('app-layers.css') ?? '')![1].split(/,\s*/u)
    const layerOf = new Map(
      [...(sheets.get('index.css') ?? '').matchAll(/@import '\.\/([\w-]+\.css)' layer\(app\.([\w-]+)\);/gu)].map(match => [
        match[1],
        match[2],
      ]),
    )
    const placed: Placed[] = []
    for (const [file, text] of sheets) {
      const layered: Array<[string, string]> = layerOf.has(file)
        ? [[layerOf.get(file)!, text]]
        : [...blocks(text)].flatMap(([head, inner]) => {
            const layer = /^@layer app\.([\w-]+)$/u.exec(head)?.[1]
            return layer ? [[layer, inner] as [string, string]] : []
          })
      for (const [layer, inner] of layered) placed.push(...place(file, order.indexOf(layer), inner))
    }
    expect(order.length).toBeGreaterThan(1)
    expect(placed.every(rule => rule.rank >= 0)).toBe(true)
    const bySubject = new Map<string, Placed[]>()
    for (const rule of placed) {
      const subject = rule.steps.at(-1)!.simple.find(simple => /^\.[\w-]+$/u.test(simple)) ?? ''
      const same = bySubject.get(subject)
      if (same) same.push(rule)
      else bySubject.set(subject, [rule])
    }
    const lost = new Set<string>()
    for (const rule of placed) {
      const near = new Set(rule.steps.at(-1)!.simple).add('')
      for (const plain of [...near].flatMap(simple => bySubject.get(simple) ?? [])) {
        if (plain.rank <= rule.rank || compare(plain.weight, rule.weight) >= 0) continue
        if (Math.max(plain.widths[0], rule.widths[0]) > Math.min(plain.widths[1], rule.widths[1]) || !implies(rule.steps, plain.steps))
          continue
        for (const [property, value] of rule.set)
          for (const [other, wins] of plain.set)
            if (value !== wins && meets(property, other) && !`${value}${wins}`.includes('!important'))
              lost.add(
                `${rule.file} ${rule.selector} { ${property}: ${value} } loses to ${plain.file} ${plain.selector} { ${other}: ${wins} }`,
              )
      }
    }
    expect([...lost]).toEqual([])
  })

  /** Else the whole window stands blank, or changes, until somebody opens the page the sheet came with. */
  it('lays out the window itself only in the sheets that are always there', () => {
    const window = /#root|(?:^|[\s>+~])(?::root|html|body)(?:\[[^\]]*\]|:[\w-]+)*$/u
    // What a page holds on the root while it drags is not layout.
    const held = new Set(['cursor', 'user-select'])
    const found = declarations().filter(
      item => item.file.startsWith('lazy/') && !held.has(item.property) && list(item.selector).some(part => window.test(part)),
    )
    expect(found.map(where)).toEqual([])
  })

  /** Else a card in a conversation stays bare until somebody opens the page its sheet came with. */
  it('brings the stylesheet of every class a bundle draws along with the bundle', () => {
    const page = modules()
    const loadedWith = (entry: string) => {
      const files = new Set<string>()
      const next = [entry]
      for (let file = next.pop(); file !== undefined; file = next.pop()) {
        if (files.has(file) || !page.has(file)) continue
        files.add(file)
        next.push(...page.get(file)!.imports)
      }
      return [...files]
    }
    // The first page, and every module that loads on its own, with the bundles that open it.
    const first = join(sourceDir, 'main.tsx')
    const bundles = new Map<string, { files: string[]; openedBy: Set<string> }>()
    const add = (entry: string) => bundles.get(entry) ?? bundles.set(entry, { files: loadedWith(entry), openedBy: new Set() }).get(entry)!
    add(first)
    for (const [entry, { files }] of bundles)
      for (const opened of files.flatMap(file => page.get(file)!.opens)) if (page.has(opened)) add(opened).openedBy.add(entry)
    // With a bundle come its own sheets, over those that every bundle opening it had already.
    const every = lazyFiles.map(name => `lazy/${name}`)
    const present = new Map([...bundles.keys()].map(entry => [entry, new Set(every)]))
    for (let settled = false; !settled;) {
      settled = true
      for (const [entry, { files, openedBy }] of bundles) {
        const before = entry === first ? [] : every.filter(sheet => [...openedBy].every(from => present.get(from)!.has(sheet)))
        const now = new Set([...before, ...files.flatMap(file => page.get(file)!.sheets)])
        if (now.size !== present.get(entry)!.size) settled = false
        present.set(entry, now)
      }
    }
    const styledIn = new Map<string, Set<string>>()
    for (const [sheet, text] of sheets)
      for (const rule of text.matchAll(/([^{}]+)\{/gu))
        for (const [, name] of rule[1].matchAll(/\.([a-z][a-z0-9-]*)/gu)) styledIn.set(name, (styledIn.get(name) ?? new Set()).add(sheet))
    const bare = new Set<string>()
    for (const [entry, { files }] of bundles)
      for (const file of files)
        for (const name of page.get(file)!.classes) {
          const at = [...(styledIn.get(name) ?? [])]
          if (at.length === 0 || at.some(sheet => !sheet.startsWith('lazy/') || present.get(entry)!.has(sheet))) continue
          bare.add(`${relative(sourceDir, file)} draws .${name}, but ${at.join(' or ')} does not come with ${relative(sourceDir, entry)}`)
        }
    expect([...bare]).toEqual([])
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
    // Either copy may group its subjects as `:is(…)`; each one in it counts.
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
        for (const subject of new Set(subjects(body(text, (media.index ?? 0) + media[0].length - 1)).flatMap(spread))) {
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

  it('pins every dialog and modal surface inside [data-secure] to --pop so nested confirmations never turn transparent', () => {
    const security = declarations().filter(item => item.file === 'security.css')
    const expand = (selector: string) => list(selector).flatMap(choices)
    const pinnedSurfaces = security.flatMap(item =>
      item.property === 'background-color' && item.value === 'var(--pop)' ? expand(item.selector) : [],
    )
    expect(pinnedSurfaces).toContain('[data-secure] .ui-dialog-surface')
    expect(pinnedSurfaces).toContain('[data-secure] .ui-modal-surface')
    const pinnedOpenOpacity = security.flatMap(item => (item.property === 'opacity' && item.value === '1' ? expand(item.selector) : []))
    expect(pinnedOpenOpacity).toContain('.ui-modal[data-secure][open]')
    expect(pinnedOpenOpacity).toContain('[data-secure] .ui-modal[open]')
    const pendingWords = security.flatMap(item => (item.property === 'opacity' && item.value === '0' ? expand(item.selector) : []))
    expect(pendingWords).toContain('[data-secure] .ui-button[data-pending] > .ui-button-words')
  })
})

/**
 * What one change on the page restyles. For each class, attribute and state, Blink keeps which elements to match again
 * when it changes on any element. A rule that does not say what it styles makes that the whole subtree; a rule at the
 * top of the page makes it every row and message, so that a new message, a scroll or a key costs a page of styles.
 */
describe('what one change on the page restyles', () => {
  interface Part {
    type: string
    /** A class, an id, a tag's or an attribute's name. */
    name?: string
    /** A combinator. */
    value?: string
    /** A pseudo-class, and the selectors it takes. */
    kind?: string
    selectors?: Part[][]
  }
  /** The parser Vite writes the built sheets with: here too, nested rules are written out before they are read. */
  const { transform, Features } = createRequire(resolve('vite'))('lightningcss') as {
    Features: { Nesting: number }
    transform: (options: { filename: string; code: Uint8Array; include?: number; visitor?: { Selector: (selector: Part[]) => void } }) => {
      code: Uint8Array
    }
  }
  const selectors: { file: string; selector: Part[] }[] = []
  for (const [file, text] of sheets) {
    const { code } = transform({ filename: file, code: Buffer.from(text), include: Features.Nesting })
    transform({ filename: file, code, visitor: { Selector: selector => void selectors.push({ file, selector }) } })
  }

  const COMBINATORS: Record<string, string> = { child: ' > ', descendant: ' ', 'next-sibling': ' + ', 'later-sibling': ' ~ ' }
  /** The compounds of a selector, each with the combinator before it; a pseudo-element belongs to its element. */
  const compounds = (selector: Part[]) => {
    const found: { parts: Part[]; by: string }[] = [{ parts: [], by: '' }]
    for (const part of selector) {
      if (part.type !== 'combinator') found.at(-1)!.parts.push(part)
      else if (COMBINATORS[part.value ?? '']) found.push({ parts: [], by: part.value! })
    }
    return found
  }
  /** Whether a compound says which elements it means, by one of `types`. */
  const names = (parts: Part[], types: string[]): boolean =>
    parts.some(
      part =>
        types.includes(part.type)
        || ((part.kind === 'is' || part.kind === 'where') && part.selectors!.every(item => names(compounds(item).at(-1)!.parts, types))),
    )
  const NAMED = ['class', 'id', 'attribute']
  const written = (selector: Part[]): string =>
    selector
      .map(part => {
        if (part.type === 'combinator') return COMBINATORS[part.value ?? ''] ?? ''
        if (part.type === 'universal') return '*'
        if (part.type === 'pseudo-element') return '::…'
        if (part.type === 'pseudo-class') return `:${part.kind}${part.selectors ? `(${part.selectors.map(written).join(', ')})` : ''}`
        return `${{ class: '.', id: '#', attribute: '[' }[part.type] ?? ''}${part.name}${part.type === 'attribute' ? ']' : ''}`
      })
      .join('')
  const inside = (part: Part): Part[] => [part, ...(part.selectors ?? []).flat().flatMap(inside)]
  const has = (parts: Part[]) => parts.flatMap(inside).some(part => part.kind === 'has')
  const broken = (wrong: (of: ReturnType<typeof compounds>, subject: Part[]) => boolean) => [
    ...new Set(
      selectors
        .filter(({ selector }) => {
          const of = compounds(selector)
          return wrong(of, of.at(-1)!.parts)
        })
        .map(({ file, selector }) => `${file} ${written(selector)}`),
    ),
  ]

  it('names either side of a sibling rule: with neither, every insertion anywhere restyles what follows it', () => {
    expect(
      broken(
        (of, subject) =>
          !names(subject, NAMED) && of.some(({ by }, index) => by.endsWith('-sibling') && !names(of[index - 1].parts, NAMED)),
      ),
    ).toEqual([])
  })

  it('names what a :has() above it styles: these rules share one set, which any of them applies to its whole subtree', () => {
    expect(broken((of, subject) => !names(subject, NAMED) && of.slice(0, -1).some(({ parts }) => has(parts)))).toEqual([])
  })

  it('keeps :has() off the frames that hold the page, which would match all their rules at every change below them', () => {
    const frame = (part: Part) =>
      part.kind === 'root'
      || (part.type === 'type' && ['html', 'body'].includes(part.name!))
      || (part.type === 'class'
        && ['app-shell', 'workspace', 'workspace-view', 'transcript-shell', 'transcript', 'sidebar'].includes(part.name!))
    // Its subject is a layer that is open for a moment, and nothing else on the page can say that one is above it.
    const allowed = /\.reference-dialog\[data-stacked\]::…$/u
    expect(broken(of => of.slice(0, -1).some(({ parts }) => parts.some(frame) && has(parts))).filter(rule => !allowed.test(rule))).toEqual(
      [],
    )
  })

  // Switches of the whole page, on the root; states that only one small element takes, or that change with a drag; and
  // what a modal's picture carries before it is on the page.
  const rare = new Set([
    ...['data-motion', 'data-palette', 'data-theme', 'data-theme-switching', 'data-safe-mode', 'data-capture', 'data-pin-dragging'],
    ...['data-columns', 'data-drop', 'data-dragging', 'data-drag-source', 'data-off', 'data-usage', 'data-bare', 'data-personal'],
    ...[
      'data-moving',
      'data-secure',
      'data-lock',
      'data-presentation',
      'data-file-review',
      'data-undone',
      'data-file-undone',
      'data-modal-picture',
    ],
  ])
  const always = new Set(['is', 'where', 'not', 'has', 'root', 'scope'])
  const state = (part: Part) =>
    (part.type === 'attribute' && !rare.has(part.name!))
    || (part.type === 'pseudo-class' && !always.has(part.kind!))
    || (part.type === 'class' && /^(?:is|has)-/u.test(part.name!))

  it('names what a state styles: with an open subject, that state restyles everything below any element that takes it', () => {
    expect(
      broken(
        (of, subject) => !names(subject, [...NAMED, 'type']) && of.slice(0, -1).some(({ parts }) => parts.flatMap(inside).some(state)),
      ),
    ).toEqual([])
  })

  it('names what a state styles inside :is(), :where() and :not() as well: there the browser reads the inner subject', () => {
    // `.row:hover:not(:where(.list[data-scrolling] *))` restyles everything in the list as it starts and stops scrolling.
    const nested = (part: Part): Part[][] =>
      (part.selectors ?? []).flatMap(selector => [...(part.kind === 'has' ? [] : [selector]), ...selector.flatMap(nested)])
    // What an element is drawn with and keeps: no change of it comes later.
    const drawn = new Set(['popover', 'data-kind'])
    const changes = (part: Part) => state(part) && !(part.type === 'attribute' && drawn.has(part.name!))
    const open = (selector: Part[]) => {
      const of = compounds(selector)
      return of.length > 1 && !names(of.at(-1)!.parts, [...NAMED, 'type']) && of.slice(0, -1).some(({ parts }) => parts.some(changes))
    }
    expect(broken(of => of.some(({ parts }) => parts.flatMap(nested).some(open)))).toEqual([])
  })

  it('names by class what a state of the shell styles: a tag alone would be every such element of the page', () => {
    const shell = (parts: Part[]) =>
      parts.some(part => part.type === 'class' && part.name === 'app-shell')
      && parts.flatMap(inside).some(part => part.type === 'attribute')
    expect(
      broken((of, subject) => of.at(-1)!.by !== 'child' && !names(subject, NAMED) && of.slice(0, -1).some(({ parts }) => shell(parts))),
    ).toEqual([])
  })
})
