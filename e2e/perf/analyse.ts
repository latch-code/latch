import type { Box, PageRecord, SampledFrame } from './sampler.ts'

interface Move {
  /** Milliseconds after the click, of the frame that shows it. */
  at: number
  what: string
  from: Box
  to: Box
  /** The largest change of a side, in CSS pixels. */
  px: number
}

/** What a session's opening did on screen. All times are milliseconds after the click. */
export interface OpenResult {
  /** The read of the session's newest page: before the click when it was read ahead. */
  request: { sent: number; received: number; reads: number } | null
  /** The first frame drawn after the click with rows of the session, and which frame after the click that was. */
  content: { at: number; frame: number } | null
  /** Frames drawn between the click and the content, by what the conversation showed. */
  waiting: { placeholder: number; empty: number; before: number }
  /** The last frame that moved, added or removed something. */
  settledAt: number
  layoutShifts: Array<{ at: number; value: number; sources: string[] }>
  /** What moved after the frame that first showed it, grouped by frame, the largest first. */
  moves: Array<{ at: number; moved: number; largest: Move[] }>
  /** What came or went around the transcript in a later frame than the first one after the click. */
  changes: Array<{ at: number; came: string[]; went: string[] }>
  /** Where the placeholder stood in its last frame, and where the first rows came. */
  placeholder: { stood: Box[]; came: Box[] } | null
  longTasks: Array<{ at: number; ms: number }>
  /** Reads of a session without `history=tail`. */
  wholeReads: string[]
  frames: number
}

const round = (value: number) => Math.round(value * 10) / 10
/** A sub-pixel difference is rounding, not a move. */
const MOVED_PX = 0.75

const distance = (from: Box, to: Box) => Math.max(...from.map((value, index) => Math.abs(value - to[index]!)))

function moved(before: SampledFrame, after: SampledFrame, names: PageRecord['names'], at: number): Move[] {
  const moves: Move[] = []
  for (const [number, to] of Object.entries(after.boxes)) {
    const from = before.boxes[number]
    if (!from) continue
    // A drawer or a page that slides whole is the way to the session; what stands in it is measured against it.
    if (names[number]!.startsWith('pane ') && from[2] === to[2] && from[3] === to[3]) continue
    const px = distance(from, to)
    if (px > MOVED_PX) moves.push({ at, what: names[number]!, from, to, px: round(px) })
  }
  return moves.sort((left, right) => right.px - left.px)
}

export function analyse(record: PageRecord, sessionId: string | null, afterContentMs: number): OpenResult {
  const { clickedAt, names } = record
  const since = (at: number) => round(at - clickedAt)
  const later = record.frames.filter(frame => frame.at >= clickedAt)
  const contentIndex = later.findIndex(frame => frame.shows === 'content')
  const end = contentIndex < 0 ? Infinity : later[contentIndex]!.at + afterContentMs
  const frames = later.filter(frame => frame.at <= end)
  const waited = contentIndex < 0 ? frames : frames.slice(0, contentIndex)
  const count = (shows: SampledFrame['shows']) => waited.filter(frame => frame.shows === shows).length

  const moves: OpenResult['moves'] = []
  const changes: OpenResult['changes'] = []
  let settledAt = frames[0] ? since(frames[0].at) : 0
  // From the second frame on: the first one is the switch itself.
  for (let index = 1; index < frames.length; index++) {
    const [before, after] = [frames[index - 1]!, frames[index]!]
    const at = since(after.at)
    const found = moved(before, after, names, at)
    const around = (from: SampledFrame, to: SampledFrame) =>
      Object.keys(from.boxes)
        .filter(number => !to.boxes[number] && !names[number]!.includes('in the transcript'))
        .map(number => names[number]!)
    const came = around(after, before)
    const went = around(before, after)
    if (found.length) moves.push({ at, moved: found.length, largest: found.slice(0, 6) })
    if (came.length || went.length) changes.push({ at, came: came.slice(0, 12), went: went.slice(0, 12) })
    if (found.length || came.length || went.length) settledAt = at
  }

  const lastWaiting = waited.at(-1)
  const boxes = (frame: SampledFrame, wanted: (name: string) => boolean) =>
    Object.entries(frame.boxes)
      .filter(([number]) => wanted(names[number]!))
      .map(([, box]) => box)
      .sort((left, right) => left[1] - right[1])
  const detail = sessionId === null ? null : `tasks/${encodeURIComponent(sessionId)}`
  const reads = record.requests.filter(request => request.path === `${detail}?history=tail`)
  // The read the content came from: the last one answered by then.
  const contentAt = contentIndex < 0 ? Infinity : later[contentIndex]!.at
  const served = reads.filter(read => read.end <= contentAt).at(-1) ?? reads[0]
  return {
    request: served ? { sent: since(served.at), received: since(served.end), reads: reads.length } : null,
    content: contentIndex < 0 ? null : { at: since(later[contentIndex]!.at), frame: contentIndex + 1 },
    waiting: { placeholder: count('placeholder'), empty: count('empty'), before: count('before') },
    settledAt,
    layoutShifts: record.shifts
      .filter(shift => shift.at <= end)
      .map(shift => ({
        at: since(shift.at),
        value: Math.round(shift.value * 10_000) / 10_000,
        sources: shift.sources.map(({ node, from, to }) => `${node} [${from.join(' ')}] → [${to.join(' ')}]`),
      })),
    moves,
    changes,
    placeholder:
      lastWaiting?.shows === 'placeholder' && contentIndex >= 0
        ? {
            stood: boxes(lastWaiting, name => name.includes('ui-skeleton')),
            came: boxes(later[contentIndex]!, name => name.includes('in the transcript')).slice(0, 12),
          }
        : null,
    longTasks: record.longTasks.filter(task => task.at <= end).map(task => ({ at: since(task.at), ms: Math.round(task.ms) })),
    wholeReads: record.requests.map(request => request.path).filter(path => /^tasks\/[^/?]+$/u.test(path)),
    frames: frames.length,
  }
}
