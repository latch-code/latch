import type { ITheme, Terminal } from '@xterm/xterm'

/** Both local and SSH terminals keep their live buffer across appearance, palette and accent changes. */
export function watchTerminalTheme(element: Element, terminal: Terminal, layout: () => void) {
  let frame = 0
  let dirtyWhileHidden = false
  const apply = () => {
    const { fontFamily, fontSize, ...next } = terminalTheme(element)
    terminal.options.theme = next
    if (terminal.options.fontFamily !== fontFamily) terminal.options.fontFamily = fontFamily
    if (terminal.options.fontSize !== fontSize) terminal.options.fontSize = fontSize
    layout()
  }
  const retheme = () => {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      if (!element.isConnected) return
      // Defer canvas layout work on hidden background tabs until they become visible.
      if ((element as HTMLElement).offsetParent === null) {
        dirtyWhileHidden = true
        const { fontFamily, fontSize, ...next } = terminalTheme(element)
        terminal.options.theme = next
        if (terminal.options.fontFamily !== fontFamily) terminal.options.fontFamily = fontFamily
        if (terminal.options.fontSize !== fontSize) terminal.options.fontSize = fontSize
        return
      }
      dirtyWhileHidden = false
      apply()
    })
  }
  const scheme = matchMedia('(prefers-color-scheme: dark)')
  scheme.addEventListener('change', retheme)
  const attributes = new MutationObserver(retheme)
  attributes.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-palette', 'data-device-accent'],
  })
  const visibility =
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(entries => {
          if (dirtyWhileHidden && entries.some(entry => entry.isIntersecting)) {
            dirtyWhileHidden = false
            apply()
          }
        })
      : undefined
  visibility?.observe(element)
  return () => {
    if (frame) cancelAnimationFrame(frame)
    visibility?.disconnect()
    scheme.removeEventListener('change', retheme)
    attributes.disconnect()
  }
}

const token = (style: CSSStyleDeclaration, name: string) => style.getPropertyValue(name).trim()

function isDarkColorScheme(style: CSSStyleDeclaration): boolean {
  const rootTheme = document.documentElement.dataset.theme
  if (rootTheme === 'dark') return true
  if (rootTheme === 'light') return false
  if (style.colorScheme === 'dark') return true
  if (style.colorScheme === 'light') return false
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches
}

function normalizeHex(raw: string): string | undefined {
  const hex6 = /^#[0-9a-f]{6}$/iu.exec(raw)
  if (hex6) return raw.toLowerCase()
  const hex3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/iu.exec(raw)
  if (hex3) return `#${hex3[1]}${hex3[1]}${hex3[2]}${hex3[2]}${hex3[3]}${hex3[3]}`.toLowerCase()
  return undefined
}

function rgbToHex(raw: string): string | undefined {
  const channels = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*1(?:\.0+)?)?\s*\)$/iu.exec(raw)
  if (!channels) return undefined
  return `#${channels
    .slice(1, 4)
    .map(channel =>
      Math.max(0, Math.min(255, Number(channel)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`
}

/**
 * Resolves a CSS custom property to `#rrggbb` (or `rgba(...)` for translucent overlays) without mutating the DOM
 * inside `[data-secure]`, so xterm's contrast ratio calculator parses every slot deterministically and never falls
 * back to default VGA neon colors.
 */
function resolveColor(style: CSSStyleDeclaration, name: string, preferDark: boolean, fallback: string): string {
  const raw = token(style, name)
  if (!raw) return fallback
  const direct = normalizeHex(raw) ?? rgbToHex(raw)
  if (direct) return direct
  if (/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*[\d.]+\s*\)$/iu.test(raw)) return raw
  const pair = /^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/iu.exec(raw)
  if (pair) {
    const chosen = (preferDark ? pair[2] : pair[1])?.trim() ?? ''
    return normalizeHex(chosen) ?? rgbToHex(chosen) ?? (chosen || fallback)
  }
  return raw
}

export const terminalFont = (style: CSSStyleDeclaration) => ({
  fontFamily: token(style, '--mono'),
  fontSize: Number.parseFloat(token(style, '--fs-term')) || 12.5,
})

function dark(hex: string): boolean {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(hex)
  if (!match) return false
  const [r, g, b] = match.slice(1).map(part => Number.parseInt(part, 16))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! < 128
}

/**
 * Unified terminal palette for both local and remote SSH terminals. Foreground, background, selection and scrollbar
 * follow the active surface tokens; the 16 ANSI slots map directly to Latch's WCAG 4.5:1-audited `--ansi-*` and
 * syntax tokens so shell prompts, ls output and CLI diagnostics match across every theme and computer.
 */
export function terminalTheme(element: Element): ITheme & { fontFamily: string; fontSize: number } {
  const style = getComputedStyle(element)
  const preferDark = isDarkColorScheme(style)
  const canvas = resolveColor(style, '--canvas', preferDark, preferDark ? '#161616' : '#fcfcfc')
  const night = dark(canvas)
  const ink = resolveColor(style, '--ink', night, night ? '#ececef' : '#141418')
  const ink2 = resolveColor(style, '--ink-2', night, night ? '#c8c8cf' : '#3a3a42')
  const muted = resolveColor(style, '--muted', night, night ? '#94949e' : '#63636e')
  const faint = resolveColor(style, '--faint', night, night ? '#6e6e78' : '#8b8b94')
  const red = resolveColor(style, '--ansi-red', night, resolveColor(style, '--red', night, night ? '#f47c75' : '#b4231f'))
  const green = resolveColor(style, '--ansi-green', night, resolveColor(style, '--green', night, night ? '#5ccc8e' : '#166f3b'))
  const yellow = resolveColor(style, '--ansi-yellow', night, night ? '#e6c45c' : '#7a5c00')
  const brightYellow = resolveColor(style, '--syn-string', night, yellow)
  const blue = resolveColor(style, '--ansi-blue', night, night ? '#7fa6f5' : '#2557b8')
  const magenta = resolveColor(style, '--ansi-magenta', night, night ? '#e09ade' : '#9b3d97')
  const cyan = resolveColor(style, '--ansi-cyan', night, night ? '#79d0d6' : '#0f6e78')
  const black = night ? faint : ink
  const white = night ? ink2 : faint
  return {
    ...terminalFont(style),
    background: canvas,
    foreground: ink,
    cursor: ink,
    cursorAccent: canvas,
    selectionBackground: resolveColor(style, '--accent-soft', night, night ? 'rgba(59, 118, 246, 0.18)' : 'rgba(36, 97, 224, 0.1)'),
    selectionInactiveBackground: resolveColor(style, '--press', night, night ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.08)'),
    scrollbarSliderBackground: resolveColor(style, '--scroll-thumb', night, 'rgba(128, 128, 128, 0.35)'),
    scrollbarSliderHoverBackground: resolveColor(style, '--scroll-thumb-hover', night, 'rgba(128, 128, 128, 0.5)'),
    scrollbarSliderActiveBackground: resolveColor(style, '--scroll-thumb-active', night, 'rgba(128, 128, 128, 0.65)'),
    black,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white,
    brightBlack: muted,
    brightRed: red,
    brightGreen: green,
    brightYellow,
    brightBlue: blue,
    brightMagenta: magenta,
    brightCyan: cyan,
    brightWhite: night ? ink : muted,
  }
}
