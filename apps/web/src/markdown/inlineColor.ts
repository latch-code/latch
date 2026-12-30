// Only 6-digit `#RRGGBB` and 8-digit `#RRGGBBAA` hex literals qualify (never 3-digit `#RGB` or 4-digit `#RGBA`, which
// collide with `#100`–`#9999` Issue/PR numbers and flash mid-stream). Pure-digit tokens (`#123456`, `#000042`, `#20261230`)
// stay plain code unless they are equal-channel neutral greys/black (`#000000`, `#111111`, `#161616`, `#222222`).
const HEX_COLOR = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/iu
const HAS_HEX_LETTER = /[a-f]/iu
const DECIMAL_GRAY_HEX = /^#(\d{2})\1\1(?:\d{2})?$/u

// Shared CSS Color 4 numeric & channel building blocks (compiled into zero-allocation, linear-time regexes).
const BYTE_255 = '(?:25[0-5](?:\\.0+)?|(?:2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?:\\.\\d+)?|\\.\\d+)'
const PCT_100 = '(?:100(?:\\.0+)?|\\d{1,2}(?:\\.\\d+)?|\\.\\d+)%'
const NUM_100 = '(?:100(?:\\.0+)?|\\d{1,2}(?:\\.\\d+)?|\\.\\d+)'
const NUM_150 = '(?:150(?:\\.0+)?|(?:1[0-4]\\d|\\d{1,2})(?:\\.\\d+)?|\\.\\d+)'
const UNIT_1 = '(?:1(?:\\.0+)?|0(?:\\.\\d+)?|\\.\\d+)'
const CHROMA_2 = '(?:2(?:\\.0+)?|[01](?:\\.\\d+)?|\\.\\d+)'
const SIGNED_1 = `[+-]?${UNIT_1}`
const SIGNED_2 = `[+-]?${CHROMA_2}`
const SIGNED_125 = '[+-]?(?:125(?:\\.0+)?|(?:1[01]\\d|12[0-4]|\\d{1,2})(?:\\.\\d+)?|\\.\\d+)'
const SIGNED_PCT_100 = `[+-]?${PCT_100}`
const SIGNED_PCT_200 = '[+-]?(?:200(?:\\.0+)?|(?:1\\d\\d|\\d{1,2})(?:\\.\\d+)?|\\.\\d+)%'
const ALPHA = `(?:${UNIT_1}|${PCT_100})`
const HUE = '[+-]?(?:\\d{1,4}(?:\\.\\d+)?|\\.\\d+)(?:deg|rad|grad|turn)?'
const SLASH_ALPHA = `(?: */ *${ALPHA})?`
const COMMA_ALPHA = `(?: *, *${ALPHA})?`

const RGB_COLOR = new RegExp(
  `^rgba?\\( *(?:${BYTE_255} *, *${BYTE_255} *, *${BYTE_255}${COMMA_ALPHA}|${PCT_100} *, *${PCT_100} *, *${PCT_100}${COMMA_ALPHA}|${BYTE_255} +${BYTE_255} +${BYTE_255}${SLASH_ALPHA}|${PCT_100} +${PCT_100} +${PCT_100}${SLASH_ALPHA}) *\\)$`,
  'iu',
)
const HSL_OR_HWB_COLOR = new RegExp(
  `^(?:hsla?\\( *${HUE} *(?:, *${PCT_100} *, *${PCT_100}${COMMA_ALPHA}| +${PCT_100} +${PCT_100}${SLASH_ALPHA}) *\\)|hwb\\( *${HUE} +${PCT_100} +${PCT_100}${SLASH_ALPHA} *\\))$`,
  'iu',
)
const LAB_OR_LCH_COLOR = new RegExp(
  `^(?:lab\\( *(?:${PCT_100}|${NUM_100}) +(?:${SIGNED_PCT_100}|${SIGNED_125}) +(?:${SIGNED_PCT_100}|${SIGNED_125})${SLASH_ALPHA} *\\)|lch\\( *(?:${PCT_100}|${NUM_100}) +(?:${PCT_100}|${NUM_150}) +${HUE}${SLASH_ALPHA} *\\))$`,
  'iu',
)
const OKLAB_OR_OKLCH_COLOR = new RegExp(
  `^(?:oklab\\( *(?:${PCT_100}|${UNIT_1}) +(?:${SIGNED_PCT_100}|${SIGNED_1}) +(?:${SIGNED_PCT_100}|${SIGNED_1})${SLASH_ALPHA} *\\)|oklch\\( *(?:${PCT_100}|${UNIT_1}) +(?:${PCT_100}|${CHROMA_2}) +${HUE}${SLASH_ALPHA} *\\))$`,
  'iu',
)
const PREDEFINED_SPACE_COLOR = new RegExp(
  `^color\\( *(?:srgb(?:-linear)?|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d50|-d65)?)(?: +(?:${SIGNED_PCT_200}|${SIGNED_2})){3}${SLASH_ALPHA} *\\)$`,
  'iu',
)

/**
 * Returns a safe, browser-valid CSS colour literal when inline code is an exact `#RRGGBB[AA]`, `rgb[a]()`, `hsl[a]()`,
 * `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()` or `color()` value with no leading/trailing spaces, and undefined for
 * issue/ticket numbers, named keywords, `var()`, `calc()`, `url()`, relative `from` expressions or compound declarations.
 */
export function parseInlineColor(raw: string): string | undefined {
  const len = raw.length
  if (len < 7 || len > 64) return undefined
  const first = raw.charCodeAt(0)
  if (first === 35) {
    if ((len !== 7 && len !== 9) || !HEX_COLOR.test(raw)) return undefined
    return HAS_HEX_LETTER.test(raw) || DECIMAL_GRAY_HEX.test(raw) ? raw : undefined
  }
  if (raw.charCodeAt(len - 1) !== 41) return undefined
  switch (first | 32) {
    case 114: // 'r': rgb(), rgba()
      return RGB_COLOR.test(raw) ? raw : undefined
    case 104: // 'h': hsl(), hsla(), hwb()
      return HSL_OR_HWB_COLOR.test(raw) ? raw : undefined
    case 108: // 'l': lab(), lch()
      return LAB_OR_LCH_COLOR.test(raw) ? raw : undefined
    case 111: // 'o': oklab(), oklch()
      return OKLAB_OR_OKLCH_COLOR.test(raw) ? raw : undefined
    case 99: // 'c': color()
      return PREDEFINED_SPACE_COLOR.test(raw) ? raw : undefined
    default:
      return undefined
  }
}

/** Keeps the colour swatch glued to `#hex` or `fn(` so narrow 320px lines never strand the swatch alone at a line end. */
export function splitInlineColorHead(text: string): [head: string, rest: string] {
  const paren = text.indexOf('(')
  return paren >= 0 ? [text.slice(0, paren + 1), text.slice(paren + 1)] : [text, '']
}
