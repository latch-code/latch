const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu
const RGB_COLOR =
  /^rgba?\(\s*\d{1,3}%?\s*(?:,\s*\d{1,3}%?\s*,\s*\d{1,3}%?(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?|\s+\d{1,3}%?\s+\d{1,3}%?(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}%))?)\s*\)$/iu
const HSL_COLOR =
  /^hsla?\(\s*-?\d{1,4}(?:\.\d+)?(?:deg|rad|grad|turn)?\s*(?:,\s*\d{1,3}(?:\.\d+)?%\s*,\s*\d{1,3}(?:\.\d+)?%(?:\s*,\s*(?:0|1|0?\.\d+|\d{1,3}%))?|\s+\d{1,3}(?:\.\d+)?%\s+\d{1,3}(?:\.\d+)?%(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}%))?)\s*\)$/iu
const OKLCH_COLOR =
  /^oklch\(\s*\d{1,3}(?:\.\d+)?%?\s+\d+(?:\.\d+)?\s+-?\d{1,4}(?:\.\d+)?(?:deg|rad|grad|turn)?(?:\s*\/\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)$/iu

/**
 * Returns a safe, self-contained CSS colour string when inline code is a literal hex, rgb(), hsl() or oklch() value,
 * and undefined for everything else (never `var()`, `url()`, named keywords or compound declarations).
 */
export function parseInlineColor(raw: string): string | undefined {
  const value = raw.trim()
  if (value.length < 4 || value.length > 64) return undefined
  if (HEX_COLOR.test(value) || RGB_COLOR.test(value) || HSL_COLOR.test(value) || OKLCH_COLOR.test(value)) return value
  return undefined
}

/** Keeps the colour swatch glued to `#hex` or `fn(` so narrow 320px lines never strand the swatch alone at a line end. */
export function splitInlineColorHead(text: string): [head: string, rest: string] {
  const paren = text.indexOf('(')
  return paren >= 0 ? [text.slice(0, paren + 1), text.slice(paren + 1)] : [text, '']
}
