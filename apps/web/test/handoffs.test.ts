// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { Handoff, HandoffSummary, Message, TaskSummary } from '@latch-code/protocol'
import { ApiError, ApiTimeoutError } from '../src/core/api.ts'
import { setLocale } from '../src/core/i18n.ts'
import {
  awaitsReturn,
  codeReturnRequests,
  isCodeReturn,
  createBody,
  defaultSummary,
  evidenceChoices,
  formProblem,
  initialChips,
  materialsOf,
  namedChips,
  placeByTime,
  replyGroup,
  quotedSummary,
  retryBody,
  returnBody,
  sessionFiles,
  sessionTargets,
  sessionsAwaitingReturn,
  sha256Hex,
  sourceCrumb,
  statusWords,
  turnAround,
  writeFailure,
  type HandoffForm,
  type MaterialChip,
} from '../src/handoffs/model.ts'
import { useSessionHandoffs } from '../src/handoffs/useHandoffs.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const messages: Message[] = [
  { id: 'u1', role: 'user', text: '比较三家汇率接口', fileRefs: [{ root: 'default', path: 'notes/brief.md' }] },
  { id: 'a1', role: 'assistant', text: '建议：用 ECB。\n每天缓存一次。' },
  {
    id: 't1',
    role: 'tool',
    text: '',
    outputs: [
      { root: 'default', path: 'rates.md', change: 'created' },
      { root: 'default', path: 'old.md', change: 'deleted' },
    ],
  },
  { id: 'u2', role: 'user', text: '再看看费用' },
  { id: 'a2', role: 'assistant', text: '免费。' },
]

const task = (id: string, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  harnessId: 'standard',
  title: id,
  status: 'idle',
  updatedAt: '2026-11-12T10:00:00.000Z',
  ...extra,
})

const form = (patch: Partial<HandoffForm> = {}): HandoffForm => ({
  target: { kind: 'new-session', projectId: 'notes', harnessId: 'fake', mode: 'agent', worktree: false },
  requirements: '接入每日汇率',
  decisions: [],
  returnScope: 'summary-and-evidence',
  ...patch,
})

describe('handoff materials', () => {
  it('lists the files a session names once, without deleted ones or directory mentions', () => {
    expect(
      sessionFiles([
        ...messages,
        { id: 'u3', role: 'user', text: '@default:tests', fileRefs: [{ root: 'default', path: 'tests', directory: true }] },
      ]),
    ).toEqual([
      { root: 'default', path: 'notes/brief.md' },
      { root: 'default', path: 'rates.md' },
    ])
  })

  it('finds the turn of a message, from its prompt to the next one', () => {
    expect(turnAround(messages, 'a1').map(message => message.id)).toEqual(['u1', 'a1', 't1'])
    expect(turnAround(messages, 'a2').map(message => message.id)).toEqual(['u2', 'a2'])
    expect(turnAround(messages, 'nope')).toEqual([])
  })

  it('keeps guidance inside the turn when collecting handoff files', () => {
    const withGuidance = messages.toSpliced(2, 0, { id: 'guidance', role: 'user', text: '先核对 ECB', steered: true })
    for (const id of ['a1', 'guidance', 't1']) {
      expect(turnAround(withGuidance, id).map(message => message.id)).toEqual(['u1', 'a1', 'guidance', 't1'])
    }
    expect(initialChips(withGuidance, ['guidance'], undefined, true).map(chip => chip.key)).toContain('file:default\u0000notes/brief.md')
  })

  it('starts with the selected text, the chosen messages and their turns’ files', () => {
    const chips = initialChips(messages, ['a1'], '  用 ECB  ', true)
    expect(chips.map(chip => chip.key)).toEqual(['text:0', 'message:a1', 'file:default\u0000notes/brief.md', 'file:default\u0000rates.md'])
    // Without the full data scope no file is offered; a tool row is not a message to hand over.
    expect(initialChips(messages, ['a1', 't1'], undefined, false).map(chip => chip.kind)).toEqual(['message'])
  })

  it('holds the request back until every message and file is pinned by its hash', () => {
    const chips: MaterialChip[] = [
      { key: 'message:a1', kind: 'message', messageId: 'a1', role: 'assistant', line: '建议' },
      { key: 'text:0', kind: 'text', text: '用 ECB' },
    ]
    expect(materialsOf(chips)).toEqual({ problem: '正在固定材料的版本' })
    chips[0] = { ...chips[0]!, hash: 'a'.repeat(64) } as MaterialChip
    expect(materialsOf(chips)).toEqual({
      materials: [
        { kind: 'message', messageId: 'a1', hash: 'a'.repeat(64) },
        { kind: 'text', text: '用 ECB' },
      ],
    })
    const unreadable: MaterialChip = { key: 'f', kind: 'file', file: { root: 'default', path: 'big.bin' }, problem: '超过 4 MB' }
    expect(materialsOf([unreadable])).toEqual({ problem: '「big.bin」超过 4 MB' })
  })

  it('reads many Agent replies as one row, kept open while one of them blocks sending', () => {
    const reply = (id: string, patch: object = {}): MaterialChip =>
      ({
        key: `message:${id}`,
        kind: 'message',
        messageId: id,
        role: 'assistant',
        line: id,
        hash: 'a'.repeat(64),
        ...patch,
      }) as MaterialChip
    const few = [reply('a1'), reply('a2'), reply('a3')]
    expect(replyGroup(few)).toBeUndefined()
    const file: MaterialChip = { key: 'file:x', kind: 'file', file: { root: 'default', path: 'x.ts' } }
    const many = [reply('a1'), file, reply('a2'), reply('a3'), reply('a4', { hash: undefined })]
    expect(replyGroup(many)).toEqual({
      keys: new Set(['message:a1', 'message:a2', 'message:a3', 'message:a4']),
      open: false,
      pinning: true,
    })
    expect(replyGroup(many, ['message:a2'])?.open).toBe(true)
    expect(replyGroup([...many.slice(0, 4), reply('a4', { hash: undefined, problem: '读不到' })])?.open).toBe(true)
  })
  it('hashes text as the Host names a version: SHA-256 of its UTF-8, in hex', async () => {
    const text = '建议：用 ECB。\n每天缓存一次。'
    expect(await sha256Hex(text)).toBe(createHash('sha256').update(text).digest('hex'))
    await expect(sha256Hex('x', undefined as unknown as SubtleCrypto)).resolves.toMatch(/^[a-f0-9]{64}$/u)
  })

  it('says why the form cannot go yet', () => {
    const file: MaterialChip = { key: 'f', kind: 'file', file: { root: 'default', path: 'rates.md' }, hash: 'b'.repeat(64) }
    expect(formProblem(form({ requirements: '' }), [])).toBe('选一项材料或写下要求')
    expect(formProblem(form({ target: { kind: 'session' } }), [file])).toBe('选一个已有会话')
    expect(formProblem(form({ target: { kind: 'new-session', mode: 'agent', worktree: false } }), [file])).toBe('先选 Harness')
    expect(formProblem(form({ target: { kind: 'new-session', harnessId: 'fake', mode: 'agent', worktree: true } }), [file])).toMatch(
      /新工作树/u,
    )
    expect(formProblem(form(), [file])).toBeUndefined()
  })
})

describe('handoff requests', () => {
  it('builds the create request with the locale named and blank decisions left out', () => {
    const body = createBody('req-1', 'source', form({ decisions: [' 用 ECB ', ''] }), [{ kind: 'text', text: 'x' }])
    expect(body).toEqual({
      requestId: 'req-1',
      sourceSessionId: 'source',
      target: { kind: 'new-session', projectId: 'notes', harnessId: 'fake', mode: 'agent' },
      materials: [{ kind: 'text', text: 'x' }],
      requirements: '接入每日汇率',
      decisions: ['用 ECB'],
      returnScope: 'summary-and-evidence',
      locale: 'zh-CN',
    })
    expect(createBody('r', 's', form({ target: { kind: 'session', sessionId: 'other' } }), []).target).toEqual({
      kind: 'session',
      sessionId: 'other',
    })
  })

  it('rebuilds the same request from the record, or none when the source is not readable', () => {
    const body = createBody('req-1', 'source', form(), [{ kind: 'text', text: 'x' }])
    const record: Handoff = {
      id: 'hof_1',
      ...body,
      locale: 'zh-CN',
      status: 'start-unknown',
      createdAt: '',
      updatedAt: '',
    }
    expect(retryBody(record)).toEqual(body)
    expect(retryBody(record, 'req-2')?.requestId).toBe('req-2')
    const { materials: _m, ...hidden } = record
    expect(retryBody(hidden)).toBeUndefined()
  })

  it('keeps a lost answer unknown, a 403 as denied, and names what changed', () => {
    expect(writeFailure(new ApiTimeoutError()).kind).toBe('unknown')
    expect(writeFailure(new TypeError('Failed to fetch')).kind).toBe('unknown')
    expect(writeFailure(new ApiError(503, 'agent-write-unknown', '未知')).kind).toBe('unknown')
    // The computer is named as the snapshot names it, not always 「Mac」.
    expect(writeFailure(new ApiTimeoutError(), 'Studio').message).toBe('已发出，Studio 没有回答；重试不会多建一个会话。')
    expect(writeFailure(new ApiError(403, 'file-scope', '不能浏览'))).toEqual({ kind: 'denied', message: '不能浏览', code: 'file-scope' })
    const changed = writeFailure(new ApiError(409, 'handoff-material-changed', '变了', { materials: [1] } as never))
    expect(changed).toEqual({ kind: 'refused', message: '变了', code: 'handoff-material-changed', items: [1] })
    const chips: MaterialChip[] = [
      { key: 'a', kind: 'text', text: 'x' },
      { key: 'b', kind: 'file', file: { root: 'default', path: 'rates.md' } },
    ]
    expect(namedChips(chips, changed.kind === 'refused' ? changed.items : undefined).map(chip => chip.key)).toEqual(['b'])
  })

  it('cuts evidence to the agreed scope', () => {
    const choices = evidenceChoices(messages, 'all')
    const file = choices.find(choice => choice.kind === 'file')!
    const evidence = [{ choice: file, hash: 'c'.repeat(64) }]
    expect(returnBody('r', ' 已接入 ', 'summary', evidence)).toEqual({ requestId: 'r', summary: '已接入', evidence: [] })
    expect(returnBody('r', '已接入', 'summary-and-evidence', evidence).evidence).toEqual([
      { kind: 'file', file: { root: 'default', path: 'notes/brief.md' }, hash: 'c'.repeat(64) },
    ])
    // A device without the full data scope is offered messages only.
    expect(evidenceChoices(messages, 'work').every(choice => choice.kind === 'message')).toBe(true)
  })
})

describe('handoff states', () => {
  const summary = (patch: Partial<HandoffSummary>): HandoffSummary => ({
    id: 'hof_1',
    sourceSessionId: 'source',
    targetSessionId: 'target',
    status: 'started',
    returnScope: 'summary',
    updatedAt: '2026-11-12T10:00:00.000Z',
    ...patch,
  })

  it('collapses only a separately delivered code result with matching source and Host provenance', () => {
    const row = summary({
      status: 'returned',
      agentDispatched: true,
      resultTurnRequestId: 'auto',
      agentDelivery: { state: 'sent', since: 'now' },
    })
    const input: Message = { id: 'message', role: 'user', text: 'start_code_session', personalChatInput: 'other', requestId: 'auto' }
    const actual = codeReturnRequests([row, row], 'source')
    expect(actual?.size).toBe(1)
    expect(isCodeReturn(input, actual)).toBe(true)
    expect(isCodeReturn({ ...input, personalChatInput: 'direct' }, actual)).toBe(false)
    expect(isCodeReturn({ ...input, requestId: 'manual' }, actual)).toBe(false)
    expect(isCodeReturn({ ...input, steered: true }, actual)).toBe(false)
    expect(isCodeReturn({ ...input, imported: true }, actual)).toBe(false)
    expect(isCodeReturn(input, codeReturnRequests([row], 'other'))).toBe(false)
    expect(isCodeReturn(input, codeReturnRequests([{ ...row, agentDelivery: { state: 'carried', since: 'now' } }], 'source'))).toBe(false)
    expect(isCodeReturn(input, undefined)).toBe(false)
    const history = ['source', 'next'].map(sessionId => ({
      sessionId,
      fromHarnessId: 'standard',
      toHarnessId: 'other',
      retiredAt: '2026-11-12T10:00:00.000Z',
      reason: 'harness-changed' as const,
    }))
    const slot = { state: 'ready' as const, sessionId: 'latest', history }
    for (const id of ['next', 'latest']) {
      const redirected = codeReturnRequests([row], id, slot)
      expect(isCodeReturn(input, redirected)).toBe(true)
      expect(isCodeReturn({ ...input, personalChatInput: 'direct' }, redirected)).toBe(false)
      expect(isCodeReturn(input, codeReturnRequests([{ ...row, agentDelivery: { state: 'carried', since: 'now' } }], id, slot))).toBe(false)
    }
    expect(isCodeReturn(input, codeReturnRequests([row], 'unrelated', slot))).toBe(false)
    expect(isCodeReturn(input, codeReturnRequests([{ ...row, sourceSessionId: 'next' }], 'source', slot))).toBe(false)
    expect(isCodeReturn(input, codeReturnRequests([{ ...row, sourceSessionId: 'different-agent' }], 'latest', slot))).toBe(false)
  })

  it('cancels obsolete reads and resumes once the conversation returns', async () => {
    const reads: Array<{ signal: AbortSignal; finish: (reply: Response) => void }> = []
    vi.stubGlobal(
      'fetch',
      (_target: string, init: RequestInit) =>
        new Promise<Response>(finish => {
          reads.push({ signal: init.signal!, finish })
        }),
    )
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    function View({ enabled, summaries }: { enabled: boolean; summaries: HandoffSummary[] }) {
      const { handoffs } = useSessionHandoffs({ sessionId: 'source', enabled, summaries })
      return createElement('div', null, handoffs.map(handoff => handoff.requirements).join())
    }
    const draw = (enabled: boolean, ...summaries: HandoffSummary[]) =>
      act(async () => root.render(createElement(View, { enabled, summaries })))
    const finish = (index: number, requirements: string) =>
      act(async () =>
        reads[index]!.finish(
          Response.json({
            handoffs: [
              {
                ...summary({}),
                requestId: 'request-1',
                target: { kind: 'session', sessionId: 'target' },
                locale: 'zh-CN',
                createdAt: '2026-11-12T10:00:00.000Z',
                requirements,
              } satisfies Handoff,
            ],
          }),
        ),
      )
    try {
      await draw(true, summary({}))
      await draw(true, summary({ updatedAt: '2026-11-12T10:01:00.000Z' }))
      expect(reads.map(read => read.signal.aborted)).toEqual([true, false])
      await draw(true)
      expect(reads[1]!.signal.aborted).toBe(true)
      await finish(0, 'Gone')
      await finish(1, 'Also gone')
      expect(host.textContent).toBe('')

      const current = summary({ updatedAt: '2026-11-12T10:02:00.000Z' })
      await draw(true, current)
      await draw(false, current)
      expect(reads[2]!.signal.aborted).toBe(true)
      expect(reads).toHaveLength(3)
      await finish(2, 'Hidden')
      expect(host.textContent).toBe('')

      await draw(true, current)
      await finish(3, 'Current')
      expect(host.textContent).toBe('Current')
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })

  it('waits for a return only when one was agreed and the target’s turn has ended', () => {
    expect(awaitsReturn(summary({}), task('target'))).toBe(true)
    expect(awaitsReturn(summary({}), task('target', { status: 'running' }))).toBe(false)
    expect(awaitsReturn(summary({ returnScope: 'none' }), task('target'))).toBe(false)
    expect(awaitsReturn(summary({ status: 'returned' }), task('target'))).toBe(false)
    const snapshot = { handoffs: [summary({})], tasks: [task('source'), task('target')] }
    expect([...sessionsAwaitingReturn(snapshot)]).toEqual(['target'])
  })

  it('names the source in the target’s header, or nothing to link to', () => {
    const handoffs = [summary({})]
    expect(sourceCrumb({ handoffs, tasks: [task('source', { title: '汇率 API 选型' })] }, 'target')).toEqual({
      sourceId: 'source',
      title: '汇率 API 选型',
    })
    expect(sourceCrumb({ handoffs, tasks: [] }, 'target')).toEqual({ sourceId: 'source' })
    expect(sourceCrumb({ handoffs, tasks: [] }, 'source')).toBeUndefined()
  })

  it('uses amber only for what waits for the person', () => {
    expect(statusWords({ status: 'start-unknown', returnScope: 'summary' }).tone).toBe('warn')
    expect(statusWords({ status: 'start-failed', returnScope: 'summary' }).tone).toBe('failed')
    expect(statusWords({ status: 'started', returnScope: 'none' }).words).toBe('已开始')
    expect(statusWords({ status: 'returned', returnScope: 'summary' }).tone).toBe('done')
  })

  it('starts the summary from the last reply and quotes it into the draft', () => {
    expect(defaultSummary(messages)).toBe('免费。')
    expect(quotedSummary('', '已接入\n\n缓存 24 小时')).toBe('交回结果：\n> 已接入\n>\n> 缓存 24 小时\n\n')
    expect(quotedSummary('先看这个', '已接入')).toBe('先看这个\n\n交回结果：\n> 已接入\n\n')
  })

  it('places each returned result after the last turn that began before it', () => {
    const turns = [
      { key: 'u1', at: Date.parse('2026-11-12T10:00:00Z') },
      { key: 'u2', at: Date.parse('2026-11-12T11:00:00Z') },
    ]
    const placed = placeByTime(turns, [
      { at: '2026-11-12T10:30:00Z', id: 'x' },
      { at: '2026-11-12T09:00:00Z', id: 'early' },
      { at: '2026-11-12T12:00:00Z', id: 'late' },
    ])
    expect(placed.get('u1')?.map(item => item.id)).toEqual(['x'])
    expect(placed.get('u2')?.map(item => item.id)).toEqual(['late'])
    expect(placed.get('')?.map(item => item.id)).toEqual(['early'])
  })

  it('offers existing sessions to hand to: not the source, not archived, and private only from private', () => {
    const source = task('source')
    const list = [task('source'), task('a'), task('b', { archived: true }), task('c', { agentPrivate: true })]
    expect(sessionTargets(list, source).map(item => item.id)).toEqual(['a', 'c'])
    expect(sessionTargets(list, task('p', { agentPrivate: true })).map(item => item.id)).toEqual(['c'])
  })
})

it('updates an already received failure while leaving the quoted summary and hash intact', async () => {
  const summary = '已接入\n\n缓存 24 小时'
  const failure = writeFailure(new ApiTimeoutError())
  const quote = quotedSummary('', summary)
  const hash = await sha256Hex(summary)
  expect(failure.message).toContain('电脑 没有回答')

  setLocale('en')
  try {
    expect(failure.message).toContain('No answer from the computer')
    expect(statusWords({ status: 'returned', returnScope: 'summary' }).words).toBe('Returned')
    expect(quotedSummary('', summary)).toBe(quote)
    expect(await sha256Hex(summary)).toBe(hash)
  } finally {
    setLocale('zh-CN')
  }
})
