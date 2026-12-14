// The few idb_companion messages the Host sends, encoded by hand: the `hid` client stream's touch, button and key
// presses, and the empty `describe` request. Field numbers are those of idb's public proto (package `idb`, service
// `CompanionService`), checked against the bytes the idb client itself sends (the Host's input tests). Nothing here
// decodes a picture. Text is typed key by key, printable ASCII only, as a US keyboard's keys; the Host first checks that
// the device's own keyboard is the English (US) QWERTY one, where those keys mean those characters.
import { SimulatorMessageReader, encodeSimulatorFrame } from './simulator-frames.ts'

/** idb's `HIDEvent.HIDButtonType`: only the buttons Latch offers (APPLE_PAY fails on this transport; the rest are media). */
export const IDB_BUTTONS = { home: 1, lock: 2, side: 3, siri: 4 } as const
export type IdbButton = keyof typeof IDB_BUTTONS

/** USB HID usage IDs of the keys Latch sends on their own. */
export const IDB_KEYS = {
  return: 40,
  escape: 41,
  delete: 42,
  tab: 43,
  right: 79,
  left: 80,
  down: 81,
  up: 82,
} as const
export type IdbKey = keyof typeof IDB_KEYS

export type HidEvent =
  | { kind: 'touch'; x: number; y: number; direction: 'down' | 'up' }
  | { kind: 'button'; button: IdbButton; direction: 'down' | 'up' }
  | { kind: 'key'; code: number; direction: 'down' | 'up' }

function varint(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid varint')
  const bytes: number[] = []
  let rest = value
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80)
    rest = Math.floor(rest / 0x80)
  }
  bytes.push(rest)
  return Buffer.from(bytes)
}

/** A length-delimited field (wire type 2). */
function message(field: number, body: Buffer): Buffer {
  return Buffer.concat([varint((field << 3) | 2), varint(body.length), body])
}

/** A double field (wire type 1); proto3 leaves out a zero, as idb's own client does. */
function double(field: number, value: number): Buffer {
  if (!Number.isFinite(value)) throw new RangeError('Invalid coordinate')
  if (value === 0) return Buffer.alloc(0)
  const data = Buffer.allocUnsafe(8)
  data.writeDoubleLE(value, 0)
  return Buffer.concat([varint((field << 3) | 1), data])
}

/** A varint field (wire type 0); a zero is left out. */
function number(field: number, value: number): Buffer {
  return value === 0 ? Buffer.alloc(0) : Buffer.concat([varint(field << 3), varint(value)])
}

/**
 * One `HIDEvent { press: HIDPress { action: HIDPressAction, direction } }`. A touch's action is `HIDTouch { Point }`
 * in points; a touch down at a new point while one is down moves it (a live drag).
 */
export function encodeHidEvent(event: HidEvent): Buffer {
  let action: Buffer
  if (event.kind === 'touch') action = message(1, message(1, Buffer.concat([double(1, event.x), double(2, event.y)])))
  else if (event.kind === 'button') action = message(2, number(1, IDB_BUTTONS[event.button]))
  else {
    if (!Number.isInteger(event.code) || event.code < 0 || event.code > 0xffff) throw new RangeError('Invalid key code')
    action = message(3, number(1, event.code))
  }
  const press = Buffer.concat([message(1, action), number(2, event.direction === 'up' ? 1 : 0)])
  return message(1, press)
}

/** The gRPC length prefix: not compressed, then the length, big-endian. */
export function grpcFrame(payload: Buffer): Buffer {
  return encodeSimulatorFrame(0, payload)
}

/** Splits gRPC length-prefixed messages; throws on a compressed one or one past `limit`. */
export class GrpcReader extends SimulatorMessageReader<Buffer> {
  private readonly limit: number
  private remaining: number
  constructor(limit: number, count = Infinity) {
    super()
    this.limit = limit
    this.remaining = count
  }

  protected checkHeader(compressed: number, size: number): void {
    if (compressed !== 0) throw new RangeError('Compressed gRPC message')
    if (size > this.limit) throw new RangeError('gRPC message too large')
    if (this.remaining-- <= 0) throw new RangeError('Too many gRPC messages')
  }

  protected message(_compressed: number, payload: Buffer): Buffer {
    return payload
  }
}

/** The screen in points from a `TargetDescriptionResponse`, the only fields read; undefined when it has none. */
export function screenPoints(response: Buffer): { width: number; height: number } | undefined {
  const target = field(response, 1)
  const screen = target && field(target, 3)
  if (!screen) return undefined
  const width = varintField(screen, 4)
  const height = varintField(screen, 5)
  return width && height && width <= 10_000 && height <= 10_000 ? { width, height } : undefined
}

/** The JSON payload from an `AccessibilityInfoResponse` (`string json = 1;`); undefined when malformed or missing. */
export function accessibilityJson(response: Buffer): string | undefined {
  const raw = field(response, 1)
  return raw ? raw.toString('utf8') : undefined
}

const UNPRINTABLE_AX = /[\p{Cc}\p{Cf}\u2028\u2029]/gu
const SECURE_AX = /secure/iu
const INTERACTIVE_AX = new Set([
  'Button',
  'Link',
  'TextField',
  'SearchField',
  'SecureTextField',
  'TextArea',
  'TextView',
  'Switch',
  'CheckBox',
  'RadioButton',
  'Slider',
  'Stepper',
  'Tab',
  'Cell',
  'MenuItem',
  'SegmentedControl',
  'PopUpButton',
  'PickerWheel',
  'AXButton',
  'AXLink',
  'AXTextField',
  'AXSearchField',
  'AXSecureTextField',
  'AXTextArea',
  'AXCheckBox',
  'AXRadioButton',
  'AXSlider',
  'AXTab',
  'AXCell',
  'AXMenuItem',
])

function cleanAxText(value: unknown, max = 120): string {
  if (typeof value !== 'string') return ''
  return value.replace(UNPRINTABLE_AX, ' ').replace(/\s+/gu, ' ').trim().slice(0, max)
}

function axFrame(raw: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const x = Reflect.get(raw, 'x')
  const y = Reflect.get(raw, 'y')
  const width = Reflect.get(raw, 'width')
  const height = Reflect.get(raw, 'height')
  if (
    typeof x !== 'number'
    || typeof y !== 'number'
    || typeof width !== 'number'
    || typeof height !== 'number'
    || ![x, y, width, height].every(Number.isFinite)
    || width <= 0
    || height <= 0
  )
    return undefined
  return { x, y, width, height }
}

/** idb describes the portrait screen even when the app is rotated. Its window may cover only part of the display. */
export function isScreenPoint(screen: { width: number; height: number }, x: number, y: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return false
  return (x <= screen.width && y <= screen.height) || (x <= screen.height && y <= screen.width)
}

/**
 * Turns idb_companion's accessibility JSON (either a flat LEGACY array or a NESTED tree) into a compact, bounded
 * outline. Only suggest center points HID would accept. Secure text field values are never emitted.
 */
export function formatAccessibilityTree(
  rawJson: string,
  options: { interactive?: boolean; maxChars?: number; screen?: { width: number; height: number } } = {},
): string {
  const parsed: unknown = JSON.parse(rawJson)
  if (!parsed || typeof parsed !== 'object') throw new TypeError('Invalid accessibility tree')
  const interactiveOnly = options.interactive === true
  const screen = options.screen ?? { width: 10_000, height: 10_000 }
  const maxChars = Math.min(40_000, Math.max(1_000, options.maxChars ?? 12_000))
  const lines: string[] = []
  let size = 0
  let cut = false
  const push = (line: string): boolean => {
    if (size + line.length + 1 > maxChars) {
      cut = true
      return false
    }
    lines.push(line)
    size += line.length + 1
    return true
  }

  // Bound recursion independently of visible indentation, even for filtered nodes and nested arrays.
  let deep = false
  const visit = (node: unknown, depth: number, indent: number) => {
    if (cut || !node || typeof node !== 'object') return
    if (depth > 64) {
      deep = true
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (cut) return
        visit(item, depth + 1, indent)
      }
      return
    }
    const type = cleanAxText(Reflect.get(node, 'type') ?? Reflect.get(node, 'role'), 48)
    const role = cleanAxText(Reflect.get(node, 'role'), 48)
    const label = cleanAxText(Reflect.get(node, 'AXLabel') ?? Reflect.get(node, 'title'), 120)
    const id = cleanAxText(Reflect.get(node, 'AXUniqueId'), 80)
    const enabled = Reflect.get(node, 'enabled')
    const secure = SECURE_AX.test(type) || SECURE_AX.test(role) || SECURE_AX.test(id)
    const value = secure ? '' : cleanAxText(Reflect.get(node, 'AXValue'), 100)
    const frame = axFrame(Reflect.get(node, 'frame') ?? Reflect.get(node, 'AXFrame'))
    const children = Reflect.get(node, 'children')
    const isInteractive = INTERACTIVE_AX.has(type) || INTERACTIVE_AX.has(role) || (enabled === true && Boolean(id || label))
    const meaningful = Boolean(type || label || id || value)
    if (meaningful && (!interactiveOnly || isInteractive)) {
      const parts: string[] = [type || role || 'Element']
      if (label) parts.push(JSON.stringify(label))
      if (id && id !== label) parts.push(`id=${JSON.stringify(id)}`)
      if (secure) parts.push('(secure, value hidden)')
      else if (value && value !== label) parts.push(`value=${JSON.stringify(value)}`)
      if (enabled === false) parts.push('disabled')
      if (frame) {
        const cx = Math.round((frame.x + frame.width / 2) * 10) / 10
        const cy = Math.round((frame.y + frame.height / 2) * 10) / 10
        if (isScreenPoint(screen, cx, cy)) parts.push(`tap=(${cx}, ${cy}) [${Math.round(frame.width)}×${Math.round(frame.height)}]`)
        else parts.push('(center outside screen)')
      }
      if (!push(`${'  '.repeat(Math.min(indent, 10))}- ${parts.join(' ')}`)) return
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (cut) return
        visit(child, depth + 1, meaningful && !interactiveOnly ? indent + 1 : indent)
      }
    }
  }

  visit(parsed, 0, 0)
  if (cut || deep) {
    const hint = cut && !interactiveOnly ? '…（已截断，可用 interactive: true 只看可交互元素）' : '…（已截断）'
    while (lines.length && size + hint.length > maxChars) size -= lines.pop()!.length + 1
    lines.push(hint)
  }
  if (lines.length === 0) return '没有可读的界面元素。'
  return lines.join('\n')
}

/** Walks one message's fields; undefined for bytes that are not a well-formed message. */
function fields(data: Buffer): Array<{ field: number; type: number; value: Buffer | number }> | undefined {
  const out: Array<{ field: number; type: number; value: Buffer | number }> = []
  let at = 0
  const read = (): number | undefined => {
    let value = 0
    let scale = 1
    for (let index = 0; index < 8; index++) {
      if (at >= data.length) return undefined
      const byte = data[at++]!
      value += (byte & 0x7f) * scale
      if ((byte & 0x80) === 0) return Number.isSafeInteger(value) ? value : undefined
      scale *= 0x80
    }
    return undefined
  }
  while (at < data.length) {
    const key = read()
    if (key === undefined) return undefined
    const type = key & 7
    const field = Math.floor(key / 8)
    if (type === 0) {
      const value = read()
      if (value === undefined) return undefined
      out.push({ field, type, value })
    } else if (type === 1 || type === 5) {
      const size = type === 1 ? 8 : 4
      if (at + size > data.length) return undefined
      out.push({ field, type, value: data.subarray(at, at + size) })
      at += size
    } else if (type === 2) {
      const size = read()
      if (size === undefined || at + size > data.length) return undefined
      out.push({ field, type, value: data.subarray(at, at + size) })
      at += size
    } else return undefined
  }
  return out
}

function field(data: Buffer, number: number): Buffer | undefined {
  const found = fields(data)?.find(item => item.field === number && item.type === 2)
  return found && Buffer.isBuffer(found.value) ? found.value : undefined
}

function varintField(data: Buffer, number: number): number | undefined {
  const found = fields(data)?.find(item => item.field === number && item.type === 0)
  return typeof found?.value === 'number' ? found.value : undefined
}

/** The left Shift key. */
const KEY_SHIFT = 225
/** Printable ASCII on a US keyboard: the key and whether Shift is held. */
const US_KEYS: ReadonlyMap<string, { code: number; shift: boolean }> = (() => {
  const keys = new Map<string, { code: number; shift: boolean }>()
  for (let index = 0; index < 26; index++) {
    keys.set(String.fromCharCode(97 + index), { code: 4 + index, shift: false })
    keys.set(String.fromCharCode(65 + index), { code: 4 + index, shift: true })
  }
  ;[...'1234567890'].forEach((digit, index) => keys.set(digit, { code: 30 + index, shift: false }))
  ;[...'!@#$%^&*()'].forEach((symbol, index) => keys.set(symbol, { code: 30 + index, shift: true }))
  const pairs: Array<[string, string, number]> = [
    ['-', '_', 45],
    ['=', '+', 46],
    ['[', '{', 47],
    [']', '}', 48],
    ['\\', '|', 49],
    [';', ':', 51],
    ["'", '"', 52],
    ['`', '~', 53],
    [',', '<', 54],
    ['.', '>', 55],
    ['/', '?', 56],
  ]
  for (const [plain, shifted, code] of pairs) {
    keys.set(plain, { code, shift: false })
    keys.set(shifted, { code, shift: true })
  }
  keys.set(' ', { code: 44, shift: false })
  return keys
})()

/** The key presses that type `text` on a US keyboard; undefined when any character is not printable ASCII. */
export function asciiKeys(text: string): HidEvent[] | undefined {
  const events: HidEvent[] = []
  for (const character of text) {
    const key = US_KEYS.get(character)
    if (!key) return undefined
    if (key.shift) events.push({ kind: 'key', code: KEY_SHIFT, direction: 'down' })
    events.push({ kind: 'key', code: key.code, direction: 'down' }, { kind: 'key', code: key.code, direction: 'up' })
    if (key.shift) events.push({ kind: 'key', code: KEY_SHIFT, direction: 'up' })
  }
  return events
}
