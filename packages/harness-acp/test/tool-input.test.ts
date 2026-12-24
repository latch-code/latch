import { describe, expect, it } from 'vitest'
import { forAll, gen } from '@latch-code/testkit'
import { clip, mergeTool, pretty, TOOL_TEXT_LIMIT, toolMessage, type ToolState } from '../src/mapping.ts'
import { toolFields } from '../src/protocol.ts'

const at = '2026-12-01T00:00:00.000Z'
const call = (fields: Record<string, unknown>) => toolFields.parse({ toolCallId: 'call', ...fields })
const output = (text: string) => call({ content: [{ type: 'content', content: { type: 'text', text } }] })
const started = (): ToolState => ({ id: 'tool:1:call', content: [], locations: [], awaiting: 0 })
/** The input as a row shows it, made from the raw input alone. */
const shown = (rawInput: unknown) => clip(pretty(rawInput), TOOL_TEXT_LIMIT)
/** The row a state gives the first time it is asked: a copy of the state has no row behind it. */
const fresh = (state: ToolState) => toolMessage({ ...state })

/** A raw input that counts how often it is printed. */
function counted(value: Record<string, unknown>): { input: { toJSON(): unknown }; printed: () => number } {
  let count = 0
  const input = {
    toJSON() {
      count++
      return value
    },
  }
  return { input, printed: () => count }
}

describe('the input a tool row shows', () => {
  it('is printed once for a call that reports its output many times, and again for every input the call is given', () => {
    const state = started()
    const first = counted({ path: '/work/a.ts', content: '第一版 😀' })
    mergeTool(state, call({ title: 'Write a.ts', kind: 'edit', status: 'in_progress', rawInput: first.input }), at)
    const row = toolMessage(state)
    expect(row.tool?.input).toBe(shown({ path: '/work/a.ts', content: '第一版 😀' }))
    for (let line = 1; line <= 5; line++) {
      mergeTool(state, output(`line ${line}`), at)
      expect(toolMessage(state)).toEqual({ ...row, text: `line ${line}`, tool: { ...row.tool, output: `line ${line}` } })
    }
    mergeTool(state, call({ status: 'completed', rawOutput: { exit: 0 } }), at)
    expect(toolMessage(state).tool?.input).toBe(row.tool?.input)
    expect(first.printed()).toBe(1)

    const second = counted({ path: '/work/b.ts' })
    mergeTool(state, call({ rawInput: second.input }), at)
    expect(toolMessage(state).tool?.input).toBe(shown({ path: '/work/b.ts' }))
    mergeTool(state, output('more'), at)
    expect(toolMessage(state).tool?.input).toBe(shown({ path: '/work/b.ts' }))
    expect(second.printed()).toBe(1)
    expect(first.printed()).toBe(1)
    expect(toolMessage(state)).toEqual(fresh(state))
  })

  it('follows an input that is the same object given again after it changed, and one set without a merge', () => {
    const state = started()
    const rawInput = { command: 'pnpm check', cwd: '/work' }
    mergeTool(state, call({ kind: 'execute', status: 'in_progress', rawInput }), at)
    expect(toolMessage(state).tool?.input).toBe(shown({ command: 'pnpm check', cwd: '/work' }))
    rawInput.command = 'pnpm test'
    mergeTool(state, call({ rawInput }), at)
    expect(toolMessage(state).tool?.input).toBe(shown({ command: 'pnpm test', cwd: '/work' }))
    // History and stored calls build a state whole.
    state.rawInput = 'x'.repeat(TOOL_TEXT_LIMIT + 10)
    expect(toolMessage(state).tool?.input).toBe(shown(state.rawInput))
    expect(toolMessage(state).tool?.input).not.toBe(state.rawInput)
    delete state.rawInput
    expect(toolMessage(state).tool).not.toHaveProperty('input')
  })

  it('gives the row a state without a row behind it gives, through any merges', () => {
    const rawInput = gen.freq<unknown>(
      [4, gen.constant(undefined)],
      [2, gen.adversarialString({ max: 24 })],
      [2, gen.record({ path: gen.string({ max: 12 }), content: gen.adversarialString({ max: 40 }) })],
      [1, gen.constantFrom<unknown>(null, 0, false, [], ['a', { b: 1 }], { command: ['pnpm', 'check'] })],
    )
    const update = gen.record({
      rawInput,
      title: gen.constantFrom(undefined, 'Read', '调用 工具'),
      status: gen.constantFrom(undefined, 'pending', 'in_progress', 'completed', 'failed'),
      output: gen.constantFrom(undefined, 'one line', '两行\n输出'),
      rawOutput: gen.constantFrom<unknown>(undefined, { exit: 1 }, 'done'),
    })
    forAll(gen.array(update, { min: 1, max: 12 }), updates => {
      const state = started()
      for (const fields of updates) {
        const { output: text, ...rest } = fields
        mergeTool(
          state,
          call({ ...rest, ...(text === undefined ? {} : { content: [{ type: 'content', content: { type: 'text', text } }] }) }),
          at,
        )
        const row = toolMessage(state)
        expect(row).toEqual(fresh(state))
        if (state.rawInput === undefined) expect(row.tool).not.toHaveProperty('input')
        else expect(row.tool?.input).toBe(shown(state.rawInput))
      }
    })
  })
})
