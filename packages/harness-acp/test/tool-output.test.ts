import type { Message } from '@latch-code/protocol'
import { describe, expect, it } from 'vitest'
import { clip, mergeTool, toolDetail, type ToolState } from '../src/mapping.ts'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { toolFields } from '../src/protocol.ts'
import { childText, type Child } from '../src/subagents.ts'
import { fakeAgent, settled, until } from './helpers/fake-bridge.ts'

const at = '2026-01-01T00:00:00.000Z'
const KIB = 1024
const call = (): ToolState => ({ id: 'tool:1:c', content: [], locations: [], awaiting: 0 })
const text = (value: string) => [{ type: 'content', content: { type: 'text', text: value } }]
/** Numbered lines of `units` characters in all. */
const lines = (units: number) => Array.from({ length: units / 8 }, (_, index) => `${String(index).padStart(7, '0')}\n`).join('')

describe('output past the limit', () => {
  it('keeps the beginning and the end of a command’s output, and only grows between few cuts while it runs', () => {
    const state = call()
    const whole = lines(256 * KIB)
    let shown = ''
    let rewrites = 0
    for (let end = KIB; end <= whole.length; end += KIB) {
      mergeTool(state, { toolCallId: 'c', status: 'in_progress', content: text(whole.slice(0, end)) }, at)
      const { output } = toolDetail(state)
      if (!output!.startsWith(shown)) rewrites++
      if (end <= 64 * KIB) expect(rewrites).toBe(0)
      expect(output!.endsWith(whole.slice(end - 40 * KIB < 0 ? 0 : end - 40 * KIB, end))).toBe(true)
      shown = output!
    }
    // 192 KiB past the limit, left out 4 KiB at a time.
    expect(rewrites).toBe(48)
    mergeTool(state, { toolCallId: 'c', status: 'completed', content: text(whole) }, at)
    const { output } = toolDetail(state)
    expect(output).toBe(`${whole.slice(0, 16 * KIB)}\n…（中间省略 ${192 * KIB} 个字符）…\n${whole.slice(-48 * KIB)}`)
    // What was cut before it came here keeps the cut it has.
    for (const cut of [output!, clip(whole, 64 * KIB)]) {
      state.content = text(cut)
      expect(toolDetail(state).output).toBe(cut)
    }
  })

  it('keeps the same of what a subagent says piece by piece, and counts all that was left out', () => {
    const child: Child = { acpSessionId: 'child', taskId: 'task', title: 'Helper', depth: 1, tools: new Map(), loose: new Map() }
    const row: Message = { id: 'child', role: 'tool', text: '', subagent: { title: child.title, steps: [] } }
    const whole = lines(160 * KIB)
    for (let end = 0; end < whole.length; end += KIB) childText(child, row, whole.slice(end, end + KIB), at)
    const [step] = row.subagent!.steps
    expect(step!.text).toBe(`${whole.slice(0, 16 * KIB)}\n…（中间省略 ${96 * KIB} 个字符）…\n${whole.slice(-48 * KIB)}`)
    // A call between begins a step of its own.
    child.textStep = undefined
    childText(child, row, 'done', at)
    expect(row.subagent!.steps[1]!.text).toBe('done')
  })

  it('never leaves half of a character at a cut', () => {
    const state = { ...call(), status: 'completed', content: text(`a${'😀'.repeat(50 * KIB)}`) }
    expect(toolDetail(state).output!.replace(/\ufffd/gu, '')).not.toMatch(/\p{Surrogate}/u)
  })
})

describe('a diff past the limit', () => {
  const diffOf = (oldText: string | null, newText: string) =>
    toolDetail({ ...call(), content: [{ type: 'diff', path: 'a.ts', oldText, newText }] }).diffs![0]!
  const mark = '…（内容过长，已截断）'

  it('leaves out what both sides share before and after the change, and keeps every other line’s number', () => {
    const before = lines(400 * KIB).split('\n')
    const after = before.with(40_000, 'changed')
    const { oldText, newText } = diffOf(before.join('\n'), after.join('\n'))
    const [was, now] = [oldText!.split('\n'), newText.split('\n')]
    expect(was[40_000]).toBe(before[40_000])
    expect(now[40_000]).toBe('changed')
    expect(was.flatMap((line, index) => (line === now[index] ? [] : [index]))).toEqual([40_000])
    for (const offset of [-3, -2, -1, 1, 2, 3]) expect(now[40_000 + offset]).toBe(before[40_000 + offset])
    expect(now[0]).toMatch(/^…（前 399\d\d 行没有改动，已省略）$/u)
    expect(now[1]).toBe('')
    // The mark clients know a cut text by: neither side is ever taken for the file.
    expect([was.at(-1), now.at(-1)]).toEqual([mark, mark])
  })

  it('is still cut when what changed is too long, and keeps a change at either end and a new file as they are', () => {
    const shared = lines(200 * KIB)
    const long = diffOf(shared, `${shared}${'x'.repeat(200 * KIB)}`)
    expect(long.newText.length).toBe(128 * KIB + 1 + mark.length)
    expect(long.newText.endsWith(`\n${mark}`)).toBe(true)
    const first = diffOf(`old\n${shared}`, `new\n${shared}`)
    expect(first.oldText!.split('\n').slice(0, 3)).toEqual(['old', '0000000', '0000001'])
    expect(first.newText.split('\n').slice(0, 3)).toEqual(['new', '0000000', '0000001'])
    expect(diffOf(null, shared)).toEqual({ path: 'a.ts', previous: 'none', newText: `${shared.slice(0, 128 * KIB)}\n${mark}` })
    expect(diffOf('a\n', 'b\n')).toEqual({ path: 'a.ts', previous: 'text', oldText: 'a\n', newText: 'b\n' })
  })
})

describe('how a call ended, by the harness’s own result', () => {
  /** The row of a call that gets these updates, read through the preset's profile. */
  const shown = (presetId: string, ...updates: Array<Record<string, unknown>>) => {
    const { normalizeUpdate } = HARNESS_PROFILES.get(presetId)!
    const state = call()
    for (const update of updates) {
      const read = normalizeUpdate!({ sessionUpdate: 'tool_call_update', toolCallId: 'c', ...update })
      mergeTool(state, toolFields.parse(read), at)
    }
    return [state.status, toolDetail(state).output]
  }

  it('reads Copilot’s exit code, and the text of a result that has no content', () => {
    // As 1.0.120 sends them.
    const command = (code: number) => {
      const content = `out\n<shellId: 0 completed with exit code ${code}>`
      return {
        status: 'completed',
        content: text(content),
        rawOutput: { content, detailedContent: content, contents: [{ type: 'shell_exit', shellId: '0', exitCode: code }] },
      }
    }
    expect(shown('copilot', command(3))).toEqual(['failed', 'out\n<shellId: 0 completed with exit code 3>'])
    expect(shown('copilot', command(0))).toEqual(['completed', 'out\n<shellId: 0 completed with exit code 0>'])
    expect(shown('copilot', { status: 'completed', rawOutput: { content: 'alpha\n', detailedContent: 'diff' } })).toEqual([
      'completed',
      'alpha\n',
    ])
    expect(shown('copilot', { status: 'failed', rawOutput: { message: 'Path does not exist', code: 'failure' } })).toEqual([
      'failed',
      'Path does not exist',
    ])
  })

  it('reads what every item of Cline’s batch says', () => {
    const rawOutput = [
      { query: 'a', result: 'fine', success: true },
      { query: 'b', result: '', error: 'no such file', success: false },
    ]
    expect(shown('cline', { status: 'completed', rawOutput })).toEqual(['failed', 'fine\nno such file'])
    expect(shown('cline', { status: 'completed', rawOutput: rawOutput.slice(0, 1) })).toEqual(['completed', 'fine'])
    // So they come when a session is opened again.
    expect(shown('cline', { status: 'completed', rawOutput: rawOutput.map(entry => JSON.stringify(entry)).join('\n') })).toEqual([
      'failed',
      'fine\nno such file',
    ])
  })

  it.each([
    ['kimi', 'Command failed with exit code: 2.'],
    ['droid', '[Process exited with code 2]'],
    ['auggie', 'Command exited with code 2'],
  ])('reads the exit code %s ends a command’s output with', (presetId, line) => {
    expect(shown(presetId, { status: 'completed', content: text(`out\n${line}`) })).toEqual(['failed', `out\n${line}`])
    expect(shown(presetId, { status: 'completed', rawOutput: `out\n${line}` })).toEqual(['failed', `out\n${line}`])
    const passed = line.replace('2', '0')
    expect(shown(presetId, { status: 'completed', rawOutput: passed })).toEqual(['completed', passed])
    // Said in the middle of the output, it is the output's.
    expect(shown(presetId, { status: 'completed', rawOutput: `${line}\nmore` })).toEqual(['completed', `${line}\nmore`])
  })

  it('leaves a result it does not know as it is', () => {
    for (const presetId of ['copilot', 'cline', 'kimi', 'droid', 'auggie']) {
      expect(shown(presetId, { status: 'completed', content: text('plain') })).toEqual(['completed', 'plain'])
      expect(shown(presetId, { status: 'completed', rawOutput: { other: 1 } })).toEqual(['completed', '{\n  "other": 1\n}'])
    }
  })

  it('takes the arguments Kimi is still writing for no output', () => {
    const writing = { status: 'in_progress', content: text('{"command":"ls') }
    expect(shown('kimi', writing)).toEqual(['in_progress', undefined])
    expect(shown('kimi', writing, { status: 'completed', content: text('a.txt') })).toEqual(['completed', 'a.txt'])
  })
})

describe('what comes after a call’s end', () => {
  // An agent that runs the turn given as a prompt: a JSON list of updates, `ask` for an approval it does not wait for, and
  // either of a subagent's as `[its session, update]`.
  const AGENT = `
    const frame = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params, result } = JSON.parse(line)
      if (id === 'ask') return frame({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(result) } } } })
      if (method === 'initialize') return frame({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
      if (method === 'session/new') return frame({ id, result: { sessionId: 's' } })
      if (method === 'session/cancel') return frame({ id: 'p', result: { stopReason: 'cancelled' } })
      if (method !== 'session/prompt') return
      const { updates, ends } = JSON.parse(params.prompt[0].text)
      for (const item of updates) {
        const [sessionId, update] = Array.isArray(item) ? item : ['s', item]
        if (update !== 'ask') frame({ method: 'session/update', params: { sessionId, update } })
        else frame({ id: 'ask', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'c', title: 'Run' }, options: [{ optionId: 'y', name: 'Yes', kind: 'allow_once' }, { optionId: 'n', name: 'No', kind: 'reject_once' }] } })
      }
      setTimeout(() => frame({ id, result: { stopReason: 'end_turn' } }), ends ?? 100)
    })
  `
  const turn = async (updates: unknown[]) => {
    const fixture = await fakeAgent({}, {}, { args: ['-e', AGENT] })
    const bridge = await fixture.open()
    const sessionId = await fixture.start(bridge, JSON.stringify({ updates }))
    return { bridge, sessionId, detail: await settled(bridge, sessionId) }
  }
  const begin = { sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Run', kind: 'execute', status: 'in_progress' }
  const update = (status: string, output?: string) => ({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'c',
    status,
    ...(output === undefined ? {} : { content: text(output) }),
  })
  const row = (detail: Awaited<ReturnType<typeof settled>>) => {
    const { state, tool } = detail.messages.find(message => message.id === 'tool:1:c')!
    return [state, tool?.output]
  }

  it('changes nothing of a call but the output it has none of, until a new call takes its ID', async () => {
    const ended = [begin, update('completed', 'all')]
    expect(row((await turn([...ended, update('in_progress', 'half')])).detail)).toEqual(['completed', 'all'])
    expect(row((await turn([begin, update('completed'), update('in_progress', 'all')])).detail)).toEqual(['completed', 'all'])
    expect(row((await turn([...ended, update('failed', 'no')])).detail)).toEqual(['failed', 'no'])
    const again = (await turn([...ended, begin])).detail
    expect(row(again)[0]).toBe('failed')
    expect(again.summary.runEnd).toMatchObject({ reason: 'turn-ended' })
  })

  it('withdraws the approval of a call that ended without waiting for it, and not of one that goes on', async () => {
    const { bridge, detail } = await turn([begin, 'ask', update('failed', 'interrupted')])
    expect(row(detail)).toEqual(['failed', 'interrupted'])
    expect(bridge.approvals()).toEqual([])
    const shown = detail.messages.find(message => message.id === 'tool:1:c')!
    expect(shown.tool?.decision).toBeUndefined()
    expect(detail.messages.find(message => message.role === 'assistant')?.text).toBe('{"outcome":{"outcome":"cancelled"}}')

    const fixture = await fakeAgent({}, {}, { args: ['-e', AGENT] })
    const open = await fixture.open()
    const sessionId = await fixture.start(open, JSON.stringify({ updates: [begin, 'ask', update('in_progress', 'still')], ends: 60_000 }))
    await until(open, sessionId, item => item.messages.some(message => message.tool?.output === 'still'))
    expect(open.approvals()).toHaveLength(1)
  })

  it('treats a subagent’s call the same', async () => {
    const own = (item: unknown) => ['s:child', item]
    const report = (state: object) => ({ sessionUpdate: 'subagent_update', sessionId: 's:child', title: 'Helper', state })
    const { bridge, detail } = await turn([
      report({ state: 'running' }),
      own(begin),
      own('ask'),
      own(update('completed', 'all')),
      own(update('in_progress', 'half')),
      report({ state: 'idle', stopReason: 'end_turn' }),
    ])
    expect(bridge.approvals()).toEqual([])
    const steps = detail.messages.find(message => message.subagent)!.subagent!.steps
    expect(steps.map(step => [step.state, step.tool?.output, step.tool?.decision])).toEqual([['completed', 'all', undefined]])
    expect(detail.messages.find(message => message.role === 'assistant')?.text).toBe('{"outcome":{"outcome":"cancelled"}}')
  })
})
