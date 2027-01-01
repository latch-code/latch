import { describe, expect, it } from 'vitest'
import { forAll, gen, type Arbitrary, type Rng } from '@latch-code/testkit'
import {
  append,
  blockText,
  clip,
  markdownPlanEntries,
  mergeTool,
  planEntries,
  settleTool,
  toolMessage,
  truncateUnits,
  TOOL_TEXT_LIMIT,
  type ToolState,
} from '../src/mapping.ts'
import { contentBlock, planUpdate, toolFields, type ToolFields } from '../src/protocol.ts'

/** How much the note that text was cut adds, without naming its words. */
const MARK = clip('ab', 1).length - 1
/** The same of the line that stands for the middle of an output. */
const MIDDLE_MARK = 64
const DIFF_SIDE = 128 * 1024
/** Matches only a surrogate that has lost its other half. */
const LONE_SURROGATE = /\p{Surrogate}/u

const wellFormed = gen.adversarialString({
  max: 60,
  units: ['a', 'b', ' ', '\n', '中', '文', '😀', '👨‍💻', '❤️', '1️⃣', '\u0301', '\u200D', '𝒳', '\u{10FFFF}'],
})

describe('property: text limits', () => {
  it('cuts a protocol field to its limit in UTF-16 units and never leaves half a surrogate pair', () => {
    forAll(
      gen.tuple(wellFormed, gen.int(0, 70)),
      ([text, limit]) => {
        const cut = truncateUnits(text, limit)
        expect(cut.length).toBeLessThanOrEqual(limit)
        if (text.length <= limit) expect(cut).toBe(text)
        else if (limit > 1) expect(text.startsWith(cut.slice(0, -1))).toBe(true)
        expect(LONE_SURROGATE.test(cut)).toBe(false)
      },
      { runs: 600, seed: 0x7e87_0001 },
    )
  })

  it('keeps text within its limit as is, and cut text to the limit and one note', () => {
    forAll(
      gen.tuple(gen.adversarialString({ max: 60 }), gen.int(0, 70)),
      ([text, limit]) => {
        const cut = clip(text, limit)
        if (text.length <= limit) expect(cut).toBe(text)
        else {
          expect(cut.length).toBe(limit + MARK)
          expect(cut.startsWith(text.slice(0, limit))).toBe(true)
        }
        // Cutting what was cut changes nothing more than the note's own length allows.
        expect(clip(cut, limit + MARK)).toBe(cut)
      },
      { runs: 400, seed: 0x7e87_0002 },
    )
  })

  it('streams text to the same end however it is cut into pieces, the note added once when anything is dropped', () => {
    forAll(
      gen.tuple(gen.array(gen.string({ max: 12 }), { max: 12 }), gen.int(1, 40)),
      ([pieces, limit]) => {
        const whole = pieces.join('')
        let streamed = ''
        for (const piece of pieces) {
          const next = append(streamed, piece, limit)
          // Text is only added at the end, and nothing once it is full.
          expect(next.startsWith(streamed)).toBe(true)
          streamed = next
        }
        expect(streamed).toBe(append('', whole, limit))
        expect(streamed).toBe(clip(whole, limit))
        expect(streamed.length).toBeLessThanOrEqual(limit + MARK)
      },
      { runs: 600, seed: 0x7e87_0003 },
    )
  })
})

// JSON-shaped values of any kind, for fields the schema reads as `unknown` and for fields it must refuse.
function anyJson(rng: Rng, size: number, depth = 2): unknown {
  const leaf = (): unknown =>
    rng.pick<() => unknown>([
      () => gen.adversarialString({ max: 16 }).generate(rng, size),
      () => rng.int(-5, 5000),
      () => rng.bool(),
      () => null,
      () => 1.5,
    ])()
  if (depth === 0 || rng.bool(0.5)) return leaf()
  if (rng.bool()) return Array.from({ length: rng.int(0, 3) }, () => anyJson(rng, size, depth - 1))
  return Object.fromEntries(
    Array.from({ length: rng.int(0, 3) }, () => [
      rng.pick(['command', 'path', 'text', 'server', 'tool', 'arguments', 'blocks', 'udid', 'x']),
      anyJson(rng, size, depth - 1),
    ]),
  )
}

/** Mostly a value of the right kind, sometimes anything at all. */
const maybe = (rng: Rng, size: number, right: () => unknown, wrong = 0.08): unknown => (rng.bool(wrong) ? anyJson(rng, size) : right())
const text = (rng: Rng, size: number, max = 24) => gen.adversarialString({ max }).generate(rng, size)
const long = (rng: Rng, units: number) => rng.pick(['x', '中', '😀']).repeat(units)

function blockCandidate(rng: Rng, size: number): unknown {
  const type = rng.pick(['text', 'text', 'image', 'audio', 'resource_link', 'resource', 'video', ''])
  return {
    type: maybe(rng, size, () => type),
    ...(rng.bool(0.6) ? { text: maybe(rng, size, () => (rng.bool(0.05) ? long(rng, 70_000) : text(rng, size))) } : {}),
    ...(rng.bool(0.4)
      ? { mimeType: maybe(rng, size, () => rng.pick(['audio/wav', 'audio/x-m4a', 'image/png', 'a b', 'x/y]\n[z', ''])) }
      : {}),
    ...(rng.bool(0.4) ? { uri: maybe(rng, size, () => rng.pick(['file:///w/a.txt', '', 'https://example.test/x)y']), 0.05) } : {}),
    ...(rng.bool(0.3) ? { name: maybe(rng, size, () => text(rng, size)) } : {}),
    ...(rng.bool(0.4)
      ? {
          resource: maybe(rng, size, () => ({
            ...(rng.bool() ? { uri: 'file:///w/b.txt' } : {}),
            ...(rng.bool(0.7) ? { text: rng.bool(0.1) ? long(rng, 70_000) : text(rng, size) } : {}),
          })),
        }
      : {}),
  }
}

describe('property: content blocks', () => {
  it('turns every block the schema accepts into bounded text, and a picture or sound into one line', () => {
    let accepted = 0
    forAll(
      { generate: blockCandidate } satisfies Arbitrary<unknown>,
      candidate => {
        const parsed = contentBlock.safeParse(candidate)
        if (!parsed.success) return
        accepted++
        const block = parsed.data
        const shown = blockText(block)
        expect(typeof shown).toBe('string')
        if (block.type === 'text') expect(shown).toBe(block.text ?? '')
        if (block.type === 'image' || block.type === 'audio') expect(/[\r\n]/u.test(shown)).toBe(false)
        if (block.type === 'resource' && block.resource?.text !== undefined) {
          expect(shown.length).toBeLessThanOrEqual(TOOL_TEXT_LIMIT + MIDDLE_MARK)
          // A cut may replace half a character, hence one unit less.
          expect(shown.startsWith(block.resource.text.slice(0, TOOL_TEXT_LIMIT / 4 - 1))).toBe(true)
        }
        if (!['text', 'image', 'audio', 'resource_link', 'resource'].includes(block.type)) expect(shown).toBe('')
      },
      { runs: 500, seed: 0xb10c_0001 },
    )
    // The generator is no use if the schema turns most of it away.
    expect(accepted).toBeGreaterThan(250)
  })
})

const STATUSES = ['pending', 'in_progress', 'completed', 'failed', 'weird']
const KINDS = ['read', 'edit', 'execute', 'other', 'think', 'fetch', 'teleport']
const NAMES = ['bash', 'latch-browser.device_tap', 'render_ui', 'mcp__latch-skills__render_ui', 'TodoWrite', '']
const TAP = { udid: 'ABCDEF01-2345-6789-ABCD-EF0123456789', x: 10, y: 20 }

function contentItem(rng: Rng, size: number): unknown {
  return rng.pick<() => unknown>([
    () => ({ type: 'content', content: blockCandidate(rng, size) }),
    () => ({
      type: 'diff',
      path: maybe(rng, size, () => rng.pick(['/w/a.txt', ''])),
      ...(rng.bool(0.8) ? { oldText: rng.pick<() => unknown>([() => null, () => text(rng, size), () => long(rng, DIFF_SIDE + 5)])() } : {}),
      ...(rng.bool(0.9) ? { newText: rng.bool(0.1) ? long(rng, DIFF_SIDE + 5) : text(rng, size) } : {}),
    }),
    () => anyJson(rng, size),
  ])()
}

/** What an agent might send as a tool call or an update of one. */
function toolCandidate(rng: Rng, size: number): unknown {
  const some = (p: number) => rng.bool(p)
  return {
    toolCallId: maybe(rng, size, () => 'call_1', 0.03),
    ...(some(0.4) ? { title: maybe(rng, size, () => (some(0.2) ? null : some(0.05) ? long(rng, 1500) : text(rng, size))) } : {}),
    ...(some(0.3) ? { name: maybe(rng, size, () => (some(0.2) ? null : rng.pick(NAMES))) } : {}),
    ...(some(0.4) ? { kind: maybe(rng, size, () => (some(0.2) ? null : rng.pick(KINDS))) } : {}),
    ...(some(0.5) ? { status: maybe(rng, size, () => (some(0.2) ? null : rng.pick(STATUSES))) } : {}),
    ...(some(0.4)
      ? {
          content: maybe(rng, size, () =>
            some(0.15) ? null : Array.from({ length: rng.int(0, some(0.03) ? 300 : 4) }, () => contentItem(rng, size)),
          ),
        }
      : {}),
    ...(some(0.3)
      ? {
          locations: maybe(rng, size, () =>
            some(0.15)
              ? null
              : Array.from({ length: rng.int(0, some(0.05) ? 300 : 3) }, () =>
                  maybe(rng, size, () => ({ path: '/w/a.txt', ...(some(0.5) ? { line: some(0.2) ? null : rng.int(1, 99) } : {}) }), 0.2),
                ),
          ),
        }
      : {}),
    ...(some(0.4)
      ? { rawInput: rng.pick<() => unknown>([() => anyJson(rng, size), () => TAP, () => long(rng, 70_000), () => null])() }
      : {}),
    ...(some(0.3) ? { rawOutput: some(0.05) ? long(rng, 70_000) : anyJson(rng, size) } : {}),
    ...(some(0.3) ? { exitCode: maybe(rng, size, () => rng.int(0, 3), 0.2) } : {}),
    ...(some(0.15) ? { outputWithoutFiles: maybe(rng, size, () => text(rng, size)) } : {}),
    ...(some(0.15)
      ? {
          actions: maybe(rng, size, () =>
            some(0.2) ? null : Array.from({ length: rng.int(0, 3) }, () => maybe(rng, size, () => ({ kind: 'read', path: 'a' }), 0.2)),
          ),
        }
      : {}),
  }
}

const toolUpdate: Arbitrary<unknown> = { generate: toolCandidate }
const fresh = (): ToolState => ({ id: 'tool:1:call_1', content: [], locations: [], awaiting: 0 })
const stamp = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
const accepted = (candidates: readonly unknown[]): ToolFields[] =>
  candidates.flatMap(candidate => {
    const parsed = toolFields.safeParse(candidate)
    return parsed.success ? [parsed.data] : []
  })
const ended = (status: unknown) => status === 'completed' || status === 'failed'
const present = (value: unknown) => value != null
/** When the update at that place was read; none for a place that is not there. */
const at = (index: number) => (index < 0 ? undefined : stamp(index))

describe('property: tool calls', () => {
  it('folds updates field by field: the last value an update gave stands, and what it left out is kept', () => {
    let read = 0
    forAll(
      gen.array(toolUpdate, { max: 8 }),
      candidates => {
        const updates = accepted(candidates)
        read += updates.length
        const state = fresh()
        for (const [index, update] of updates.entries()) mergeTool(state, update, stamp(index))
        // The expected call, worked out from the updates alone.
        const last = <K extends keyof ToolFields>(key: K, given: (value: ToolFields[K]) => boolean) =>
          updates.findLast(update => given(update[key]))?.[key]
        expect(state.title).toBe(last('title', present) ?? undefined)
        expect(state.name).toBe(last('name', present) ?? undefined)
        expect(state.kind).toBe(last('kind', present) ?? undefined)
        expect(state.status).toBe(last('status', present) ?? undefined)
        // An input or output of `null` is a value; only an absent one leaves what is known.
        expect(state.rawInput).toBe(last('rawInput', value => value !== undefined))
        expect(state.rawOutput).toBe(last('rawOutput', value => value !== undefined))
        expect(state.content).toEqual((last('content', present) ?? []).slice(0, 256))
        expect(state.locations).toEqual((last('locations', present) ?? []).slice(0, 256))
        expect(state.createdAt).toBe(at(updates.length ? 0 : -1))
        expect(state.startedAt).toBe(at(updates.findIndex(update => update.status === 'in_progress')))
        expect(state.completedAt).toBe(at(updates.findIndex(update => ended(update.status))))
        // An exit code is read with the report that a command ended, and only of a command.
        let kind: string | undefined
        let exitCode: number | undefined
        for (const update of updates) {
          kind = update.kind ?? kind
          if (ended(update.status) && kind === 'execute' && update.exitCode !== undefined) exitCode = update.exitCode
        }
        expect(state.exitCode).toBe(exitCode)
      },
      { runs: 500, seed: 0x7001_0001 },
    )
    expect(read).toBeGreaterThan(800)
  })

  it('changes nothing when the same update is read again, and reads an update whole as it reads its fields one at a time', () => {
    forAll(
      gen.tuple(gen.array(toolUpdate, { max: 4 }), toolUpdate, gen.array(gen.int(0, 1000), { min: 12, max: 12 })),
      ([before, candidate, order]) => {
        const [update] = accepted([candidate])
        if (!update) return
        const prefix = accepted(before)
        const start = () => {
          const state = fresh()
          for (const [index, earlier] of prefix.entries()) mergeTool(state, earlier, stamp(index))
          return state
        }
        const once = start()
        mergeTool(once, update, stamp(50))
        const twice = start()
        mergeTool(twice, update, stamp(50))
        mergeTool(twice, update, stamp(60))
        expect(twice).toEqual(once)
        expect(toolMessage(twice)).toEqual(toolMessage(once))

        // An update carries only what changed, so its fields may as well come one by one, in any order. The exit code
        // and the summary without files belong to the report they come with, and are left out here.
        const { toolCallId, exitCode: _exitCode, outputWithoutFiles: _summary, ...fields } = update
        const whole = start()
        mergeTool(whole, { toolCallId, ...fields }, stamp(50))
        const piecewise = start()
        const parts = Object.entries(fields)
          .map(([key, value], index) => ({ key, value, rank: order[index] ?? 0 }))
          .toSorted((a, b) => a.rank - b.rank || a.key.localeCompare(b.key))
        // An update that names only the call is still read once.
        if (!parts.length) mergeTool(piecewise, { toolCallId }, stamp(50))
        for (const { key, value } of parts) mergeTool(piecewise, toolFields.parse({ toolCallId, [key]: value }), stamp(50))
        expect(piecewise).toEqual(whole)
      },
      { runs: 500, seed: 0x7001_0002 },
    )
  })

  it('makes a bounded row of any call, settled or not, that survives being written as JSON', () => {
    forAll(
      gen.tuple(gen.array(toolUpdate, { min: 1, max: 6 }), gen.constantFrom('leave', 'settle', 'settle-then-report'), gen.int(0, 2)),
      ([candidates, end, awaiting]) => {
        const state = fresh()
        for (const [index, update] of accepted(candidates).entries()) mergeTool(state, update, stamp(index))
        state.awaiting = awaiting
        const unfinished = !ended(state.status)
        if (end !== 'leave') {
          expect(settleTool(state, stamp(90))).toBe(unfinished)
          // Settling is done once.
          expect(settleTool(state, stamp(91))).toBe(false)
        }
        if (end === 'settle-then-report') mergeTool(state, { toolCallId: 'call_1', status: 'completed' }, stamp(95))
        const message = toolMessage(state)
        expect(message.id).toBe('tool:1:call_1')
        expect(message.role).toBe('tool')
        expect(typeof message.text).toBe('string')
        expect(JSON.parse(JSON.stringify(message))).toEqual(message)
        const tool = message.tool ?? {}
        expect((message.toolName ?? '').length).toBeLessThanOrEqual(200 + MARK)
        expect((tool.title ?? '').length).toBeLessThanOrEqual(1000 + MARK)
        expect((tool.input ?? '').length).toBeLessThanOrEqual(TOOL_TEXT_LIMIT + MARK)
        expect((tool.output ?? '').length).toBeLessThanOrEqual(TOOL_TEXT_LIMIT + MIDDLE_MARK)
        expect((tool.outputWithoutFiles ?? '').length).toBeLessThanOrEqual(TOOL_TEXT_LIMIT + MIDDLE_MARK)
        expect(tool.locations?.length ?? 0).toBeLessThanOrEqual(64)
        expect(tool.diffs?.length ?? 0).toBeLessThanOrEqual(32)
        for (const diff of tool.diffs ?? []) {
          expect((diff.oldText ?? '').length).toBeLessThanOrEqual(DIFF_SIDE + MARK)
          expect(diff.newText.length).toBeLessThanOrEqual(DIFF_SIDE + MARK)
        }
        // What the row says of the call follows from where the call stands. Settling a call the turn left unfinished
        // also closes what it asked; a call that had ended keeps its open request.
        const open = end !== 'leave' && unfinished ? 0 : awaiting
        const status = end === 'settle-then-report' ? 'completed' : (state.status ?? '')
        if (open > 0) expect(message.state).toBe('awaiting-approval')
        else if (end === 'settle' && unfinished) expect(['failed', 'cancelled']).toContain(message.state)
        else expect(message.state).toBe({ in_progress: 'running', completed: 'completed', failed: 'failed' }[status] ?? 'queued')
      },
      { runs: 500, seed: 0x7001_0003 },
    )
  })
})

const PLAN_STATUSES = ['pending', 'in_progress', 'completed', 'skipped', 'failed']

describe('property: plans', () => {
  it('reads every entry of a plan the schema accepts, in order, into a bounded step with a known status', () => {
    forAll(
      {
        generate: (rng, size) => ({
          entries: Array.from({ length: rng.int(0, 6) }, () => ({
            content: maybe(rng, size, () => (rng.bool(0.05) ? long(rng, 4100) : text(rng, size)), 0.03),
            ...(rng.bool(0.7) ? { status: maybe(rng, size, () => rng.pick([...PLAN_STATUSES, 'blocked', '', null])) } : {}),
            ...(rng.bool(0.4) ? { priority: maybe(rng, size, () => rng.pick(['high', 'medium', 'low', 'urgent', null])) } : {}),
            ...(rng.bool(0.4) ? { note: maybe(rng, size, () => rng.pick(['  why  ', '', '   ', null, long(rng, 600)])) } : {}),
          })),
        }),
      } satisfies Arbitrary<unknown>,
      candidate => {
        const parsed = planUpdate.safeParse(candidate)
        if (!parsed.success) return
        const steps = planEntries(parsed.data.entries)
        expect(steps).toHaveLength(parsed.data.entries.length)
        for (const [index, step] of steps.entries()) {
          const entry = parsed.data.entries[index]
          expect(step.content).toBe(clip(entry.content, 4000))
          expect(PLAN_STATUSES).toContain(step.status)
          // A status of the checklist's own stands; one Latch has no word for is a step not yet done.
          if (PLAN_STATUSES.includes(entry.status ?? '')) expect(step.status).toBe(entry.status)
          if (entry.status === 'blocked' || !entry.status) expect(step.status).toBe('pending')
          expect(step.priority).toBe(['high', 'medium', 'low'].includes(entry.priority ?? '') ? entry.priority : undefined)
          const note = entry.note?.trim()
          if (!note) expect(step.note).toBeUndefined()
          else {
            expect((step.note ?? '').length).toBeLessThanOrEqual(500 + MARK)
            expect(step.note?.startsWith(note.slice(0, 500))).toBe(true)
          }
        }
      },
      { runs: 400, seed: 0x91a2_0001 },
    )
  })

  type PlanLine =
    | { kind: 'task'; indent: string; bullet: string; mark: string; text: string }
    | { kind: 'item'; indent: string; bullet: string; text: string }
    | { kind: 'prose'; text: string }
    | { kind: 'fence'; fence: string; inner: string[] }

  // One line of text that begins with a letter, so it is neither a bullet, a tick box nor a fence.
  const words = gen.map(
    gen.adversarialString({ max: 16, units: ['a', 'Z', ' ', '[', ']', 'x', '-', '*', '`', '~', '#', '中', '😀', '1', '.', ')', '\t'] }),
    tail => `s${tail}`,
  )
  const indent = gen.constantFrom('', '', ' ', '  ', '\t')
  const bullet = gen.constantFrom('-', '*', '+', '1.', '2)', '10.')
  const planLine: Arbitrary<PlanLine> = gen.freq<PlanLine>(
    [
      4,
      gen.map(
        gen.tuple(indent, bullet, gen.constantFrom('x', 'X', ' ', ' ', '-', '~', '?', '✓', '😀'), words),
        ([lead, sign, mark, body]) => ({
          kind: 'task',
          indent: lead,
          bullet: sign,
          mark,
          text: body,
        }),
      ),
    ],
    [3, gen.map(gen.tuple(indent, bullet, words), ([lead, sign, body]) => ({ kind: 'item', indent: lead, bullet: sign, text: body }))],
    [
      2,
      gen.map(gen.tuple(gen.constantFrom('', '# ', '> ', 'Plan: '), words), ([lead, body]) => ({ kind: 'prose', text: `${lead}${body}` })),
    ],
    [
      2,
      gen.map(
        gen.tuple(
          gen.constantFrom('```', '~~~', '```ts', '  ```', '````'),
          gen.array(gen.constantFrom('- [x] inside', '- inside', '1. [ ] inside', 'code()', ''), { max: 4 }),
        ),
        ([fence, inner]) => ({ kind: 'fence', fence, inner }),
      ),
    ],
  )

  it('takes the steps of a Markdown plan from its task lines or else its list, ticks read as done, fenced code left out', () => {
    forAll(
      gen.tuple(gen.array(planLine, { max: 14 }), gen.bool(0.3)),
      ([lines, crlf]) => {
        const render = (list: readonly PlanLine[]) =>
          list
            .flatMap(line => {
              if (line.kind === 'task') return [`${line.indent}${line.bullet} [${line.mark}] ${line.text}`]
              if (line.kind === 'item') return [`${line.indent}${line.bullet} ${line.text}`]
              if (line.kind === 'prose') return [line.text]
              return [line.fence, ...line.inner, line.fence.trim().slice(0, 3)]
            })
            .join(crlf ? '\r\n' : '\n')
        const tasks = lines.flatMap(line =>
          line.kind === 'task'
            ? [{ content: line.text.trim(), status: line.mark === 'x' || line.mark === 'X' ? 'completed' : 'pending' }]
            : [],
        )
        const items = lines.flatMap(line => (line.kind === 'item' ? [{ content: line.text.trim(), status: 'pending' }] : []))
        const steps = markdownPlanEntries(render(lines))
        expect(steps).toEqual(tasks.length ? tasks : items)
        // Without its fenced blocks the plan reads the same.
        expect(markdownPlanEntries(render(lines.filter(line => line.kind !== 'fence')))).toEqual(steps)
      },
      { runs: 500, seed: 0x91a2_0002 },
    )
  })
})
