import { describe, expect, it } from 'vitest'
import type { Approval, Message, TaskDetail } from '@latch-code/protocol'
import { allTaskContent, deepFreezePlain, isDeepFrozen, workTaskContent } from '../src/task-content.ts'
import { queuePreviewDetail, shapeNativeTaskDetail, taskDetailEntity, transcriptResponse } from '../src/transcript-page.ts'
import { NATIVE_JSON, nativeJsonFits, nativeJsonGrowth } from '../src/native-json.ts'
import { NativeReplay } from '../src/native-replay.ts'

const WINDOW = 393_216
const source = (messages: Message[], changes: Partial<TaskDetail> = {}): TaskDetail => ({
  summary: { harnessId: 'fixture', id: 'task', title: 'Task', status: 'running', updatedAt: '2026-12-07T00:00:00.000Z' },
  messages,
  approvals: [],
  liveText: '',
  cursor: 3,
  ...changes,
})
const reply = (index: number, text = `reply ${index}`): Message => ({ id: `m${index}`, role: index % 2 ? 'assistant' : 'user', text })
const read = (detail: TaskDetail, query = '', project = allTaskContent) => {
  const body = transcriptResponse(detail, project, 'host', 5, new URLSearchParams(query), undefined)
  return { body, value: JSON.parse(body) as TaskDetail & { bodyFormat?: string; following?: string; sessionId?: string } }
}
/** An ordinary detail the phone can decode and show, never a page. */
const ordinary = (detail: TaskDetail, project = allTaskContent) => {
  const { body, value } = read(detail, '', project)
  expect(value.bodyFormat).toBeUndefined()
  expect(Buffer.byteLength(body) + nativeJsonGrowth(value)).toBeLessThanOrEqual(NATIVE_JSON.body)
  expect(nativeJsonFits(value)).toBe(true)
  expect(value.summary.id).toBe('task')
  expect(value.sync).toEqual({ instanceId: 'host', revision: 5 })
  return { body, value }
}
const nested = (depth: number): unknown => (depth === 0 ? 1 : [nested(depth - 1)])

it('refreshes the HTTP entity and ETag when a frozen accessor returns new text', () => {
  let text = 'first'
  const detail = source([
    Object.freeze({
      id: 'accessor',
      role: 'assistant',
      get text() {
        return text
      },
    }),
  ])
  const before = taskDetailEntity(detail, { instanceId: 'host', revision: 1 })
  text = 'second'
  const after = taskDetailEntity(detail, { instanceId: 'host', revision: 2 })
  expect(after.etag).not.toBe(before.etag)
  expect(JSON.parse(after.body).messages[0].text).toBe(text)
})

it('bounds a native queue preview without removing any actions or displacing the checklist', () => {
  const queue = Array.from({ length: 1000 }, (_, i) => ({
    id: 'queue-' + i,
    text: '123456789012345' + '🧪'.repeat(7900),
    state: 'waiting' as const,
    queuedAt: '2026-12-07T00:00:00.000Z',
    orderRevision: 7,
    contentRevision: i,
    attachmentCount: 2,
    canSteer: true as const,
  }))
  const plan = [{ content: 'Keep the plan', status: 'in_progress' as const }]
  const detail = source([reply(0)], { queue, plan })
  const preview = queuePreviewDetail(detail)
  const window = shapeNativeTaskDetail(preview, { instanceId: 'host', revision: 1 })!
  expect(nativeJsonFits(window)).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(window))).toBeLessThan(NATIVE_JSON.body)
  expect(window.queue).toHaveLength(queue.length)
  expect(window.queue?.at(-1)).toEqual({ ...queue.at(-1), text: '123456789012345🧪…', textClipped: true })
  expect(window.plan).toEqual(plan)
  const busy = shapeNativeTaskDetail({ ...preview, liveText: 'x'.repeat(200_000) + 'end' }, { instanceId: 'host', revision: 2 })!
  expect(busy.plan).toEqual(plan)
  expect(busy.liveText.endsWith('end')).toBe(true)
  expect(detail.queue![0]!.text).toHaveLength(15815)
  expect(queuePreviewDetail(preview)).toBe(preview)
})

describe('NativeJSON limits', () => {
  it('matches the Swift decoder at each boundary', () => {
    // A message sits two containers below the root; its fields at three.
    expect(nativeJsonFits(nested(48))).toBe(true)
    expect(nativeJsonFits(nested(49))).toBe(false)
    expect(nativeJsonFits(nested(46), 2)).toBe(true)
    expect(nativeJsonFits(nested(47), 2)).toBe(false)
    const keys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, index]))
    expect(nativeJsonFits(keys(512))).toBe(true)
    expect(nativeJsonFits(keys(513))).toBe(false)
    expect(nativeJsonFits({ ...keys(512), skipped: undefined })).toBe(true)
    expect(nativeJsonFits(Array(10_000).fill(0))).toBe(true)
    expect(nativeJsonFits(Array(10_001).fill(0))).toBe(false)
    expect(nativeJsonFits(Number.MAX_SAFE_INTEGER)).toBe(true)
    expect(nativeJsonFits(-Number.MAX_SAFE_INTEGER)).toBe(true)
    expect(nativeJsonFits(2 ** 53)).toBe(false)
    expect(nativeJsonFits({ ['k'.repeat(256)]: 1 })).toBe(true)
    expect(nativeJsonFits({ ['字'.repeat(86)]: 1 })).toBe(false)
    expect(nativeJsonFits('x'.repeat(1_048_576))).toBe(true)
    expect(nativeJsonFits('字'.repeat(349_526))).toBe(false)
    expect(nativeJsonFits('a😀b')).toBe(true)
    expect(nativeJsonFits('a' + String.fromCharCode(0xd800))).toBe(false)
  })

  it('measures a frozen member once and still judges it at the depth it sits', () => {
    const freeze = (value: unknown): unknown => {
      if (value && typeof value === 'object') for (const child of Object.values(value)) freeze(child)
      return Object.freeze(value)
    }
    const deep = freeze(nested(46)),
      wide = freeze(Array(10_001).fill(0))
    for (let pass = 0; pass < 2; pass++) {
      expect(nativeJsonFits(deep)).toBe(true)
      expect(nativeJsonFits(deep, 2)).toBe(true)
      expect(nativeJsonFits(deep, 3)).toBe(false)
      expect(nativeJsonFits([[deep]])).toBe(true)
      expect(nativeJsonFits({ a: [[deep]] })).toBe(false)
      expect(nativeJsonFits({ a: deep, b: [deep] })).toBe(true)
      expect(nativeJsonFits({ a: deep, b: [[[deep]]] })).toBe(false)
      expect(nativeJsonFits([wide])).toBe(false)
      expect(nativeJsonFits({ skipped: undefined, kept: [deep] })).toBe(true)
    }
  })

  it('counts the bytes the phone adds when it writes the detail again', () => {
    expect([1e-7, 2.5e-9, 1e-10, 0.1, 1e-6, 100, -0].map(nativeJsonGrowth)).toEqual([1, 1, 0, 0, 0, 0, 0])
    expect(nativeJsonGrowth({ a: [1e-7, { b: 3e-8 }], c: 'x' })).toBe(2)
    // Under the cap as JSON.stringify writes it, over it as the phone writes it again: shaped, not sent whole.
    const detail = source([reply(0, 'a'.repeat(990_000))], { results: Array(10_000).fill(1e-7) } as unknown as Partial<TaskDetail>)
    expect(Buffer.byteLength(JSON.stringify({ ...detail, sync: { instanceId: 'host', revision: 5 } }))).toBeLessThan(NATIVE_JSON.body)
    const { value } = ordinary(detail)
    expect(value.messageWindow).toEqual({ start: 0, total: 1 })
    expect(value.messages[0]).toMatchObject({ id: 'm0', clipped: ['text'] })
  })

  it('sends a task state the phone cannot decode as a refresh, whatever its size', () => {
    const publish = (detail: TaskDetail) =>
      new NativeReplay('instance').publish({ type: 'task-state', instanceId: 'instance', revision: 1, sessionId: 'task', detail }).type
    expect(publish(source([reply(0)]))).toBe('task-state')
    expect(publish(source(Array.from({ length: 10_001 }, (_, index) => reply(index, ''))))).toBe('refresh')
    expect(publish(source([{ ...reply(0), reasoningMs: 2 ** 60 }]))).toBe('refresh')
  })
})

describe('native reader window', () => {
  const approval: Approval = {
    id: 'approval-1',
    sessionId: 'task',
    toolName: 'bash',
    reason: 'Run the build',
    arguments: JSON.stringify({ command: 'pnpm build', note: 'n'.repeat(60_000) }),
    requestedAt: '2026-12-07T00:00:00.000Z',
  }
  const question = {
    id: 'question-1',
    sessionId: 'task',
    requestedAt: '2026-12-07T00:00:00.000Z',
    questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }],
  } as unknown as NonNullable<TaskDetail['questions']>[number]

  it('shapes heavy live fields of a running session and passes approvals and questions through exactly', () => {
    const step = { sequence: 1, turnId: 'm0', status: 'completed', toolCalls: 0, bytes: {}, summary: 's'.repeat(40_000) }
    const detail = source([reply(0), reply(1)], {
      approvals: [approval],
      questions: [question],
      liveText: 'L'.repeat(700_000) + 'LIVE-END',
      liveReasoning: 'R'.repeat(400_000) + 'REASON-END',
      contextSteps: Array(8).fill(step),
      results: Array.from({ length: 40 }, (_, index) => ({ id: `r${index}`, text: 'r'.repeat(4_000) })),
      fileChanges: {
        runId: 'run',
        state: 'watching',
        files: Array.from({ length: 3_000 }, (_, index) => ({ path: `src/${index}/${'p'.repeat(60)}.ts`, change: 'modified' })),
      },
    } as unknown as Partial<TaskDetail>)
    const projected = allTaskContent(detail)
    const { body, value } = ordinary(detail)
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(WINDOW)
    expect(value.messages.map(message => message.id)).toEqual(['m0', 'm1'])
    expect(value.messageWindow).toMatchObject({ start: 0, total: 2 })
    expect(value.messageWindow!.clipped).toEqual(expect.arrayContaining(['contextSteps', 'results', 'fileChanges', 'liveReasoning']))
    expect(value).not.toHaveProperty('contextSteps')
    expect(value.fileChanges).toMatchObject({ runId: 'run', truncated: true })
    expect(value.liveText.endsWith('LIVE-END')).toBe(true)
    expect(JSON.stringify(value.approvals)).toBe(JSON.stringify(projected.approvals))
    expect(JSON.stringify(value.questions)).toBe(JSON.stringify(projected.questions))
  })

  it('fails as an ordinary error only when what must stay cannot fit, or an approval cannot be decoded', () => {
    const approvals = (count: number) => Array.from({ length: count }, (_, index) => ({ ...approval, id: `approval-${index}` }))
    const long = Array.from({ length: 40 }, (_, index) => reply(index, 'w'.repeat(30_000)))
    // Large pending approvals widen the window instead of giving way.
    const wide = ordinary(source(long, { approvals: approvals(6) }))
    expect(JSON.stringify(wide.value.approvals)).toBe(JSON.stringify(allTaskContent(source([], { approvals: approvals(6) })).approvals))
    expect(wide.value.messages.at(-1)!.id).toBe('m39')
    expect(() => read(source(long, { approvals: approvals(16) }))).toThrow(
      expect.objectContaining({ status: 413, code: 'task-state-too-large' }),
    )
    const odd = { ...approval, arguments: 'a' + String.fromCharCode(0xdc00) }
    expect(() => read(source([reply(0)], { approvals: [odd], liveText: 'x'.repeat(1_100_000) }))).toThrow(
      expect.objectContaining({ status: 413 }),
    )
  })

  it('always holds the newest message, clipped to fit with its identity, times and an explicit marker', () => {
    const tool: Message = {
      id: 'tool-1',
      role: 'tool',
      toolName: 'bash',
      state: 'completed',
      createdAt: '2026-12-07T00:00:01.000Z',
      completedAt: '2026-12-07T00:00:02.000Z',
      text: 'ran',
      reasoning: 'why '.repeat(100_000),
      tool: { kind: 'execute', title: 'Build', input: 'i'.repeat(300_000), output: 'o'.repeat(2_000_000) + 'OUT-END' },
    }
    const { value } = ordinary(source([reply(0), tool]))
    const last = value.messages.at(-1)!
    expect(last).toMatchObject({ id: 'tool-1', role: 'tool', toolName: 'bash', state: 'completed', createdAt: tool.createdAt })
    expect(last.clipped).toEqual(expect.arrayContaining(['reasoning', 'input', 'output']))
    expect(last.tool!.output!.endsWith('OUT-END')).toBe(true)
    expect(value.messageWindow).toMatchObject({ total: 2 })
    // The full field stays readable by row.
    const page = read(source([reply(0), tool]), 'row=1&fields=output').value as unknown as { parts: number; messageId: string }
    expect(page).toMatchObject({ messageId: 'tool-1' })
    expect(page.parts).toBe(Math.ceil(2_000_007 / 12_000))
  })

  it('keeps a long session within the decoder’s array limit', () => {
    const messages = Array.from({ length: 10_001 }, (_, index) => reply(index, ''))
    const { value } = ordinary(source(messages))
    expect(value.messages.length).toBeLessThanOrEqual(10_000)
    expect(value.messageWindow!.start).toBe(10_001 - value.messages.length)
    expect(value.messages.at(-1)!.id).toBe('m10000')
  })

  it('sends a message whose structure the decoder refuses as a stand-in without the offending fields', () => {
    const wide = Object.fromEntries(Array.from({ length: 513 }, (_, index) => [`k${index}`, index]))
    const deep: Message = { ...reply(1), tool: { kind: 'other', diffs: nested(60) as never, output: 'kept' } }
    const broad = { ...reply(2), turn: wide } as unknown as Message
    const big: Message = { ...reply(3), reasoningMs: 2 ** 60 }
    const odd: Message = { ...reply(4), text: 'half ' + String.fromCharCode(0xd83d) + ' pair' }
    const { value } = ordinary(source([reply(0), deep, broad, big, odd]))
    expect(value.messages.map(message => message.id)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
    const [, a, b, c, d] = value.messages
    expect(a).toMatchObject({ clipped: ['details'], tool: { kind: 'other', output: 'kept' } })
    expect(a!.tool).not.toHaveProperty('diffs')
    expect(b).toMatchObject({ clipped: ['details'] })
    expect(b).not.toHaveProperty('turn')
    expect(c).not.toHaveProperty('reasoningMs')
    expect(d).toMatchObject({ text: 'half � pair', clipped: ['text'] })
    expect(value.messageWindow).toEqual({ start: 0, total: 5 })
  })

  it('reads earlier messages before an index under the same budget, projected for the device', () => {
    const secret = 'FILE_BODY_SENTINEL_7781'
    const messages: Message[] = Array.from({ length: 600 }, (_, index) =>
      index % 3 === 2
        ? {
            id: `m${index}`,
            role: 'tool',
            toolName: 'edit',
            state: 'completed',
            text: secret,
            tool: {
              kind: 'edit',
              title: 'Edit a.txt',
              locations: ['a.txt'],
              input: JSON.stringify({ path: 'a.txt', oldText: secret, newText: secret }),
              output: secret + 'x'.repeat(3_000),
              diffs: [{ path: 'a.txt', oldText: secret, newText: secret }],
            },
          }
        : reply(index, 'w'.repeat(2_000)),
    )
    const detail = source(messages)
    const range = read(detail, 'before=500')
    expect(range.value).toMatchObject({
      bodyFormat: 'messages-v1',
      sessionId: 'task',
      following: 'm500',
      sync: { instanceId: 'host', revision: 5 },
    })
    expect(Buffer.byteLength(range.body)).toBeLessThanOrEqual(WINDOW)
    const { start, total } = range.value.messageWindow!
    expect(total).toBe(600)
    expect(start + range.value.messages.length).toBe(500)
    expect(range.value.messages.length).toBeLessThanOrEqual(256)
    expect(range.value.messages.at(-1)!.id).toBe('m499')
    expect(nativeJsonFits(range.value)).toBe(true)
    expect(read(detail, 'before=500', workTaskContent).body).not.toContain(secret)
    expect(range.body).toContain(secret)
    // Reaching the start, and a range that ends at the newest message.
    expect(read(detail, 'before=3').value).toMatchObject({ messageWindow: { start: 0, total: 600 }, following: 'm3' })
    expect(read(detail, 'before=600').value).not.toHaveProperty('following')
    expect(() => read(detail, 'before=601')).toThrow(expect.objectContaining({ status: 409, code: 'transcript-page-changed' }))
    for (const query of [
      'before=0',
      'before=-1',
      'before=01',
      'before=5&row=1',
      'before=5&window=tail',
      'before=5&part=1',
      'before=5&fields=details',
    ])
      expect(() => read(detail, query), query).toThrow(expect.objectContaining({ status: 400, code: 'transcript-page-invalid' }))
    // A huge earlier message is clipped in a range as in the window.
    const huge = source([reply(0), { ...reply(1), text: 'h'.repeat(900_000) }, reply(2)])
    expect(read(huge, 'before=2').value.messages.map(message => message.clipped ?? [])).toEqual([[], ['text']])
  })

  it('caches serialized frozen TaskDetail entities with byte-for-byte JSON parity and revision-independent ETags', () => {
    const m0 = Object.freeze({ id: 'm0', role: 'user', text: 'hello' } as const)
    const m1 = Object.freeze({
      id: 'm1',
      role: 'tool',
      text: 'ok',
      tool: Object.freeze({ kind: 'read', title: 'Read', output: 'line1\nline2' }),
    } as const)
    const detail = source([m0 as Message, m1 as Message])
    const first = taskDetailEntity(detail, { instanceId: 'host', revision: 10 })
    const second = taskDetailEntity({ ...detail, messages: [m0 as Message, m1 as Message] }, { instanceId: 'host', revision: 11 })
    expect(second.etag).toBe(first.etag)
    expect(JSON.parse(first.body)).toEqual({ ...detail, sync: { instanceId: 'host', revision: 10 } })
    expect(JSON.parse(second.body)).toEqual({ ...detail, sync: { instanceId: 'host', revision: 11 } })
    // Changing a non-message field invalidates the cached content immediately.
    const updated = taskDetailEntity({ ...detail, liveText: 'streaming…' }, { instanceId: 'host', revision: 12 })
    expect(updated.etag).not.toBe(first.etag)
    expect(JSON.parse(updated.body)).toMatchObject({ liveText: 'streaming…', sync: { instanceId: 'host', revision: 12 } })
  })

  it('keeps subagent metadata, team link, and shrunken recent steps instead of turning large children into plain tool rows', () => {
    const bigSteps: Message[] = Array.from({ length: 8 }, (_, index) => ({
      id: `step-${index}`,
      role: 'tool',
      toolName: 'bash',
      state: 'completed',
      text: '',
      tool: {
        kind: 'execute',
        title: `Run check ${index}`,
        input: JSON.stringify({ command: `echo ${index}` }),
        output: `step-${index}-head ` + 'x'.repeat(45_000) + ` step-${index}-tail`,
      },
    }))
    const nestedChild: Message = {
      id: 'step-nested',
      role: 'tool',
      toolName: 'subagent',
      state: 'running',
      text: '',
      subagent: {
        title: 'Nested Worker',
        status: 'running',
        role: 'research',
        steps: Array.from({ length: 4 }, (_, index) => ({
          id: `n-${index}`,
          role: 'assistant',
          text: 'z'.repeat(12_000),
        })),
      },
    }
    const child: Message = {
      id: 'child-1',
      role: 'tool',
      toolName: 'subagent',
      state: 'running',
      text: '',
      subagent: {
        title: 'Halley',
        role: 'research',
        model: 'gpt-5',
        workspaceMode: 'branch',
        status: 'running',
        stoppable: true,
        prompt: 'Inspect the codebase carefully',
        team: { id: 'team-1', memberId: 'member-1', userMessageId: 'm0' },
        stats: { toolCount: 9, startedAt: '2026-12-15T10:00:00Z', completedAt: '2026-12-15T10:00:42Z' },
        steps: [...bigSteps, nestedChild],
      },
    }
    const detail = source([reply(0), child], { steer: true, steerAttachments: true })
    const shaped = shapeNativeTaskDetail(detail, { instanceId: 'host', revision: 7 })
    expect(shaped).toBeDefined()
    expect(shaped!.steer).toBe(true)
    expect(shaped!.steerAttachments).toBe(true)
    const out = shaped!.messages.find(message => message.id === 'child-1')
    expect(out?.subagent).toMatchObject({
      title: 'Halley',
      role: 'research',
      model: 'gpt-5',
      workspaceMode: 'branch',
      status: 'running',
      stoppable: true,
      truncated: true,
      team: { id: 'team-1', memberId: 'member-1', userMessageId: 'm0' },
    })
    // Every single step exceeded 45 KiB, yet recent steps survive shrunk rather than collapsing to an empty array.
    expect(out!.subagent!.steps.length).toBeGreaterThan(0)
    expect(out!.subagent!.steps.at(-1)?.subagent).toMatchObject({ title: 'Nested Worker', status: 'running', truncated: true })
    const lastShell = out!.subagent!.steps.find(step => step.id === 'step-7')
    expect(lastShell?.tool?.output?.endsWith('step-7-tail')).toBe(true)
    // Also fits when wrapped inside an SSE task-messages envelope.
    expect(nativeJsonFits({ type: 'task-messages', messages: { update: [{ index: 1, message: out }] } })).toBe(true)
  })

  it('reuses immutable clipped previews only for the same projected content', () => {
    const child: Message = {
      id: 'child',
      role: 'tool',
      text: '',
      subagent: {
        title: 'Worker',
        steps: [
          {
            id: 'edit',
            role: 'tool',
            text: '',
            tool: { kind: 'edit', output: 'x'.repeat(160_000) + 'FILE_BODY', outputWithoutFiles: 'summary' },
          },
        ],
      },
    }
    const detail = source([child])
    const shape = (shown: TaskDetail, revision: number) => shapeNativeTaskDetail(shown, { instanceId: 'host', revision })!.messages[0]!
    const before = shape(allTaskContent(detail), 1)
    child.subagent!.status = 'done'
    expect(shape(allTaskContent(detail), 2).subagent?.status).toBe('done')
    expect(before.subagent?.status).toBeUndefined()
    deepFreezePlain(child)

    const full = shape(allTaskContent(detail), 3)
    expect(isDeepFrozen(full)).toBe(true)
    expect(full.subagent?.steps[0]?.tool?.output).toContain('FILE_BODY')
    expect(shape(workTaskContent(detail), 4).subagent?.steps[0]?.tool?.output).toBe('summary')
    expect(shape(allTaskContent(detail), 5)).toBe(full)
    expect(read(detail, 'before=1', workTaskContent).body).not.toContain('FILE_BODY')
  })

  it('preserves minimal subagent identity even when a message hits extreme budget pressure and keeps steer in shaped state', () => {
    const heavyChild: Message = {
      id: 'child-extreme',
      role: 'tool',
      toolName: 'subagent',
      state: 'completed',
      text: 't'.repeat(200_000),
      tool: { kind: 'other', title: 'subagent', input: 'i'.repeat(100_000), output: 'o'.repeat(200_000) },
      subagent: {
        title: 'Galileo',
        status: 'done',
        role: 'explorer',
        steps: Array.from({ length: 30 }, (_, index) => ({ id: `s${index}`, role: 'assistant', text: 'w'.repeat(10_000) })),
      },
    }
    const extraState = Object.fromEntries(Array.from({ length: 520 }, (_, index) => [`extra${index}`, index]))
    const detail = source([reply(0), heavyChild], {
      ...extraState,
      steer: true,
      steerAttachments: true,
      clearContext: true,
      canReferenceConversation: true,
    } as unknown as Partial<TaskDetail>)
    const { value } = ordinary(detail)
    expect(value.steer).toBe(true)
    expect(value.steerAttachments).toBe(true)
    expect(value.clearContext).toBe(true)
    expect(value.canReferenceConversation).toBe(true)
    const out = value.messages.find(message => message.id === 'child-extreme')
    expect(out?.subagent).toMatchObject({ title: 'Galileo', status: 'done', role: 'explorer', truncated: true })
  })

  it('short-circuits live-only streaming ticks in shapeNativeTaskDetail with bit-for-bit parity and invalidates on boundaries', () => {
    const frozenMessages = Array.from({ length: 180 }, (_, index) => deepFreezePlain(reply(index, `message-${index} ${'x'.repeat(2_600)}`)))
    const base = source(frozenMessages, {
      liveText: 'Start: ',
      liveReasoning: 'Think: ',
      cursor: 10,
      lastOutputAt: '2026-12-07T00:00:00.000Z',
    })
    const scope = 'all\0test-fast-path'
    const first = shapeNativeTaskDetail(base, { instanceId: 'host', revision: 1 }, scope)!
    expect(first).toBeDefined()
    expect(first.messageWindow!.start).toBeGreaterThan(0)
    expect(Object.isFrozen(first.messages)).toBe(true)

    // 40 pure liveText / liveReasoning append ticks (including Unicode, quotes, and newlines) reuse the exact frozen
    // message window array and match an uncached cold shape identically.
    let liveText = base.liveText
    let liveReasoning = base.liveReasoning!
    for (let tick = 1; tick <= 40; tick++) {
      liveText += `chunk-${tick} "quoted"\n🚀 `
      liveReasoning += `step-${tick}… `
      const next: TaskDetail = {
        ...base,
        summary: { ...base.summary, updatedAt: `2026-12-07T00:00:${String(tick).padStart(2, '0')}.000Z` },
        liveText,
        liveReasoning,
        cursor: 10 + tick,
        lastOutputAt: `2026-12-07T00:00:${String(tick).padStart(2, '0')}.000Z`,
      }
      const sync = { instanceId: 'host', revision: 1 + tick }
      const fast = shapeNativeTaskDetail(next, sync, scope)!
      expect(fast.messages).toBe(first.messages)
      expect(fast.messageWindow).toBe(first.messageWindow)
      if (tick === 1 || tick === 20 || tick === 40) {
        const cold = shapeNativeTaskDetail(next, sync, `cold-${tick}`)!
        expect(fast).toEqual(cold)
      }
    }

    // Shrinking or resetting liveText invalidates and matches a cold shape.
    const resetDetail: TaskDetail = { ...base, liveText: '', liveReasoning: '', cursor: 60 }
    const resetFast = shapeNativeTaskDetail(resetDetail, { instanceId: 'host', revision: 60 }, scope)!
    const resetCold = shapeNativeTaskDetail(resetDetail, { instanceId: 'host', revision: 60 }, 'cold-reset')!
    expect(resetFast).toEqual(resetCold)

    // Appending an unpaired surrogate bypasses the fast path and clips/sanitizes identically to cold shaping.
    const badSurrogate: TaskDetail = { ...base, liveText: 'Start: ' + String.fromCharCode(0xd800), cursor: 61 }
    const badFast = shapeNativeTaskDetail(badSurrogate, { instanceId: 'host', revision: 61 }, scope)!
    const badCold = shapeNativeTaskDetail(badSurrogate, { instanceId: 'host', revision: 61 }, 'cold-surrogate')!
    expect(badFast).toEqual(badCold)

    // Growing liveText past the remaining window room falls back to evicting older window messages.
    const warmAgain = shapeNativeTaskDetail(base, { instanceId: 'host', revision: 62 }, scope)!
    const bigLive: TaskDetail = { ...base, liveText: base.liveText + 'L'.repeat(120_000), cursor: 63 }
    const evictedFast = shapeNativeTaskDetail(bigLive, { instanceId: 'host', revision: 63 }, scope)!
    const evictedCold = shapeNativeTaskDetail(bigLive, { instanceId: 'host', revision: 63 }, 'cold-evict')!
    expect(evictedFast.messages).not.toBe(warmAgain.messages)
    expect(evictedFast.messageWindow!.start).toBeGreaterThan(warmAgain.messageWindow!.start)
    expect(evictedFast).toEqual(evictedCold)

    // Changing a message reference or a non-volatile field invalidates immediately.
    const withNewMessage: TaskDetail = {
      ...base,
      messages: [...frozenMessages, deepFreezePlain(reply(180, 'new message'))],
      cursor: 64,
    }
    const updatedMsg = shapeNativeTaskDetail(withNewMessage, { instanceId: 'host', revision: 64 }, scope)!
    expect(updatedMsg.messages.at(-1)?.id).toBe('m180')
    expect(updatedMsg.messageWindow!.total).toBe(181)

    const withPlan: TaskDetail = {
      ...base,
      plan: [{ content: 'Check cache invalidation', status: 'in_progress' }],
      cursor: 65,
    }
    const updatedPlan = shapeNativeTaskDetail(withPlan, { instanceId: 'host', revision: 65 }, scope)!
    expect(updatedPlan.plan).toEqual(withPlan.plan)
  })
})
