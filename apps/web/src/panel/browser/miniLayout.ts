import type { BrowserRect } from '../../core/shell.ts'

export const MINI_EDGES = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as const
export type MiniHandle = (typeof MINI_EDGES)[number] | 'move'
export const MINI_BAR = 44
export const MINI_GAP = 4
type Frame = Pick<BrowserRect, 'width' | 'height'>

const clamp = (n: number, lower: number, upper: number) => Math.max(lower, Math.min(upper, n))

/** The parent is the reading area between notices and the composer. Only the page area scales. */
export function miniLayout(area: Frame, aspect: number, wanted?: BrowserRect): BrowserRect | undefined {
  const maxWidth = Math.min(area.width, (area.height - MINI_BAR - MINI_GAP) * aspect + MINI_GAP * 2)
  if (maxWidth < 96 || area.height < 116 || !Number.isFinite(aspect) || aspect <= 0) return
  const initial = Math.min(320, (240 - MINI_BAR - MINI_GAP) * aspect + 2 * MINI_GAP)
  // Keep the three controls and a drag handle reachable, including in portrait emulation.
  const width = clamp(wanted?.width ?? initial, Math.min(maxWidth, Math.max(96, Math.min(204, initial))), maxWidth)
  const height = Math.min(wanted ? area.height : Math.min(area.height, 240), (width - 2 * MINI_GAP) / aspect + MINI_BAR + MINI_GAP)
  return {
    width,
    height,
    x: clamp(wanted?.x ?? area.width - width, 0, area.width - width),
    y: clamp(wanted?.y ?? 0, 0, area.height - height),
  }
}

/** Prefer the first gap along the right edge. Once dragged, the person's position takes priority. */
export function avoidMessages(area: Frame, frame: BrowserRect, messages: BrowserRect[]): BrowserRect {
  let y = 0
  for (const rect of messages) {
    if (rect.x + rect.width < frame.x || rect.y + rect.height <= y) continue
    if (y + frame.height + 8 <= rect.y) break
    y = rect.y + rect.height + 8
  }
  return y + frame.height <= area.height ? { ...frame, y } : frame
}

export function dragMini(area: Frame, aspect: number, start: BrowserRect, edge: MiniHandle, dx: number, dy: number) {
  if (edge === 'move') return miniLayout(area, aspect, { ...start, x: start.x + dx, y: start.y + dy })
  const west = edge.includes('w')
  const north = edge.includes('n')
  const horizontal = west || edge.includes('e')
  const vertical = north || edge.includes('s')
  const dw = west ? -dx : dx
  const dh = north ? -dy : dy
  const delta = horizontal && vertical ? (dw + dh / aspect) / (1 + 1 / aspect ** 2) : horizontal ? dw : dh * aspect
  const width = Math.min(horizontal ? (west ? start.x + start.width : area.width - start.x) : area.width, start.width + delta)
  const height = vertical ? (north ? start.y + start.height : area.height - start.y) : area.height
  const next = miniLayout({ width: area.width, height }, aspect, { ...start, width })
  if (!next) return start
  return miniLayout(area, aspect, {
    ...next,
    x: start.x + (start.width - next.width) * (west ? 1 : horizontal ? 0 : 0.5),
    y: start.y + (start.height - next.height) * (north ? 1 : vertical ? 0 : 0.5),
  })
}
