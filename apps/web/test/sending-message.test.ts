import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { expect, test, vi } from 'vitest'
import { SentCatalogue } from '../src/components/MentionedText.tsx'
import { SendingMessage as SendingMessageBubble } from '../src/components/SendingMessage.tsx'
import { chipHoverContent } from '../src/composer/PromptChip.tsx'
import { promptChips } from '../src/composer/prompt-tokens.ts'
import { emptyHistoryFacts, type AppSnapshot, type TaskDetail } from '@latch-code/protocol'
import {
  ApiError,
  ApiTimeoutError,
  NoAnswerError,
  fromInput,
  readPending,
  readPendingMap,
  removePendingEntry,
  writePending,
  writePendingEntry,
  type PendingSubmission,
} from '../src/core/api.ts'
import {
  abandonSubmission,
  deliveredSubmission,
  endFlight,
  FLIGHT_MS,
  markFlight,
  queuedTwin,
  readDeliveryEvidence,
  readFlight,
  readFlights,
  readPendingReason,
  releaseStored,
  sendingMessageFor,
  unconfirmedReason,
  writePendingReason,
  type SendingMessage,
} from '../src/core/sendingMessage.ts'

const snapshot = {
  catalog: {
    features: { messageIdentity: true },
    defaults: { harnessId: 'standard' },
    harnesses: [
      { id: 'standard', level: 'L1' },
      { id: 'external', level: 'L3' },
    ],
  },
} as AppSnapshot
const view: SendingMessage = {
  submission: { prompt: '你好', requestId: 'request', sessionId: 'session' },
  sessionId: 'session',
  startedAt: 0,
  state: 'sending',
}
const detail = { summary: { id: 'session' }, messages: [] } as unknown as TaskDetail

test('shows a local submission only in its own session and removes it by confirmed identity and exact input', () => {
  expect(sendingMessageFor(snapshot, view, 'session', detail)).toBe(view)
  expect(sendingMessageFor(snapshot, view, 'different', detail)).toBeNull()
  expect(
    sendingMessageFor(snapshot, view, 'session', {
      ...detail,
      messages: [{ id: 'host-user', requestId: 'request', role: 'user', text: '你好' }],
    }),
  ).toBeNull()
  expect(
    sendingMessageFor(snapshot, view, 'session', {
      ...detail,
      messages: [{ id: 'host-user', requestId: 'another', role: 'user', text: '你好' }],
    }),
  ).toBe(view)
  expect(
    sendingMessageFor(snapshot, view, 'session', {
      ...detail,
      messages: [{ id: 'host-user', requestId: 'request', role: 'user', text: 'different' }],
    }),
  ).toBe(view)
})

test('recognises its message under the note the Host adds after an undo', () => {
  expect(
    sendingMessageFor(snapshot, view, 'session', {
      ...detail,
      messages: [{ id: 'host-user', requestId: 'request', role: 'user', text: '[Latch] 上一轮的改动已撤销。\n\n你好' }],
    }),
  ).toBeNull()
})

test('never duplicates queued input or shows one on a Host without confirmed message identities', () => {
  expect(sendingMessageFor(snapshot, { ...view, submission: { ...view.submission, queue: true } }, 'session', detail)).toBeNull()
  expect(sendingMessageFor({ ...snapshot, catalog: { ...snapshot.catalog!, features: {} } }, view, 'session', detail)).toBeNull()
})

test('shows a new start at once on every Harness, full access too, until its session holds the message', () => {
  const start: SendingMessage = { ...view, submission: { prompt: '你好', requestId: 'request', harnessId: 'external' }, sessionId: null }
  expect(sendingMessageFor(snapshot, start, null, null)).toBe(start)
  expect(sendingMessageFor(snapshot, { ...start, submission: { ...start.submission, harnessId: 'standard' } }, null, null)).not.toBeNull()
  const accepted: SendingMessage = { ...start, sessionId: 'session', state: 'accepted' }
  expect(sendingMessageFor(snapshot, accepted, 'session', detail)).toBe(accepted)
  expect(
    sendingMessageFor(snapshot, accepted, 'session', {
      ...detail,
      messages: [{ id: 'host-user', requestId: 'request', role: 'user', text: '你好' }],
    }),
  ).toBeNull()
})

test('preserves attachment and explicit file identities, including a fork prefix', () => {
  const pending: SendingMessage = {
    ...view,
    submission: { ...view.submission, attachmentIds: ['upload'], fileRefs: [{ root: 'docs', path: 'notes.md' }] },
  }
  const message = {
    id: 'user',
    role: 'user' as const,
    text: 'seed你好',
    requestId: 'request',
    forkContext: { taskId: 'source', upToMessageId: 'previous', title: 'source', turn: 1, prefixLength: 4 },
    attachments: [{ id: 'upload', name: 'notes.txt', mime: 'text/plain' as const, kind: 'text' as const, size: 2, sha256: 'a'.repeat(64) }],
    fileRefs: [{ root: 'docs', path: 'notes.md' }],
  }
  expect(sendingMessageFor(snapshot, pending, 'session', { ...detail, messages: [message] })).toBeNull()
  expect(sendingMessageFor(snapshot, pending, 'session', { ...detail, messages: [{ ...message, attachments: [] }] })).toBe(pending)
})

test('an uncertain retry keeps the submission and says why; a definitive answer settles it', () => {
  expect(unconfirmedReason(new ApiTimeoutError())).toBe(new ApiTimeoutError().message)
  expect(unconfirmedReason(new ApiError(502, 'harness-unavailable', 'Harness 没有答复。'))).toBe('Harness 没有答复。')
  expect(unconfirmedReason(new ApiError(408, 'timeout', '请求超时。'))).toBe('请求超时。')
  expect(unconfirmedReason(new ApiError(409, 'steer-unknown', '追加结果未确认。'))).toBe('追加结果未确认。')
  expect(unconfirmedReason(new NoAnswerError())).toBe('连不上 Latch')
  // No network on this device: the computer is not the one to blame.
  expect(unconfirmedReason(new NoAnswerError(), false)).toBe('这台设备没有联网')
  expect(unconfirmedReason(new ApiError(409, 'request-conflict', '冲突'), false)).toBeNull()
  expect(unconfirmedReason(new ApiError(503, 'agent-busy', '忙'))).toBeNull()
  expect(unconfirmedReason(new ApiError(409, 'request-conflict', '冲突'))).toBeNull()
  // A Harness that could not start accepted nothing: a definite failure, whatever its 5xx status.
  expect(unconfirmedReason(new ApiError(503, 'agent-start-failed', 'Flaky Agent 启动失败：进程退出（退出码 1）'))).toBeNull()
  expect(unconfirmedReason(new ApiError(503, 'agent-paused', '已暂停'))).toBeNull()
  expect(unconfirmedReason(new ApiError(504, 'agent-handshake-timeout', '没有完成初始化'))).toBeNull()
  expect(unconfirmedReason(new ApiError(503, 'storage-unavailable', '持久化失败'))).toBe('持久化失败')
})

test('the reason a submission is still unconfirmed survives a reload, for that request only', () => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
  })
  try {
    const key = 'latch.pending.origin.device'
    writePending(key, { requestId: 'one', prompt: 'hi', sessionId: 'session' })
    writePendingReason(key, 'one', 'Host 自己的说明：存储暂时不可用')
    expect(readPendingReason(key, 'one')).toBe('Host 自己的说明：存储暂时不可用')
    expect(readPendingReason(key, 'two')).toBe('')
    // A reason that looks like a credential is never written to storage.
    writePendingReason(key, 'one', '连接 https://me:hunter2@example.com 失败')
    expect(readPendingReason(key, 'one')).toBe('')
    writePendingReason(key, 'one', '没有答复')
    releaseStored(key, 'one')
    expect(readPendingReason(key, 'one')).toBe('')
  } finally {
    vi.unstubAllGlobals()
  }
})

test('放弃这次提交 lets go of the stored submission and hands its text back, never another window’s newer one', () => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
  })
  try {
    const held: PendingSubmission = { requestId: 'held-request', prompt: '你好', sessionId: 'session' }
    writePending('k', held)
    expect(abandonSubmission('k', held)).toEqual({ sessionId: 'session', text: '你好' })
    expect(readPending('k')).toBeNull()
    const fresh: PendingSubmission = { requestId: 'fresh-request', prompt: '新的' }
    writePending('k', fresh)
    expect(abandonSubmission('k', held)).toEqual({ sessionId: 'session', text: '你好' })
    expect(readPending('k')).toEqual(fresh)
    expect(abandonSubmission('k', fresh)).toEqual({ sessionId: null, text: '新的' })
  } finally {
    vi.unstubAllGlobals()
  }
})

test('a submission the Host lists in its session by requestId counts as delivered', () => {
  const held: PendingSubmission = { requestId: 'request', prompt: '你好', sessionId: 'session' }
  const listed: TaskDetail = { ...detail, messages: [{ id: 'm', requestId: 'request', role: 'user', text: '你好' }] }
  expect(deliveredSubmission(held, listed)).toBe(true)
  expect(deliveredSubmission(held, detail)).toBe(false)
  expect(deliveredSubmission(held, { ...listed, summary: { ...listed.summary, id: 'other' } })).toBe(false)
  expect(deliveredSubmission(held, { ...listed, messages: [{ id: 'm', requestId: 'request', role: 'assistant', text: '' }] })).toBe(false)
  // A new session's ID comes only with the answer, so nothing can be checked.
  expect(deliveredSubmission({ requestId: 'request', prompt: '你好' }, listed)).toBe(false)
  expect(deliveredSubmission(null, listed)).toBe(false)
})

test('the evidence for a pending submission is read from the newest turns, and from the whole record only when they cannot tell', async () => {
  const held: PendingSubmission = { requestId: 'request', prompt: '你好', sessionId: 'session' }
  const listed: TaskDetail = { ...detail, messages: [{ id: 'm', requestId: 'request', role: 'user', text: '你好' }] }
  const paged = (messages: TaskDetail['messages'], hasOlder: boolean): TaskDetail => ({
    ...detail,
    messages,
    history: { total: 30, start: hasOlder ? 20 : 0, hasOlder, earlier: emptyHistoryFacts() },
  })
  const reads = async (answers: Record<string, TaskDetail | null>) => {
    const asked: string[] = []
    const result = await readDeliveryEvidence(held, async path => {
      asked.push(path)
      return answers[path] ?? null
    })
    return { asked, result }
  }
  const tail = 'tasks/session?history=tail'
  const whole = 'tasks/session'
  // The newest turns list it: delivered, from one small read.
  const found = paged(listed.messages, true)
  expect(await reads({ [tail]: found })).toEqual({ asked: [tail], result: found })
  // They are the whole record and do not list it: not delivered, from the same read.
  const all = paged([], false)
  expect(await reads({ [tail]: all })).toEqual({ asked: [tail], result: all })
  // Older turns exist and the newest do not list it, or the tail could not be read: the whole record decides, as before.
  expect(await reads({ [tail]: paged([], true), [whole]: listed })).toEqual({ asked: [tail, whole], result: listed })
  expect(await reads({ [whole]: listed })).toEqual({ asked: [tail, whole], result: listed })
  // Only the tail could be read: it is all there is (its queue still tells 放弃 about a twin).
  const partial = paged([], true)
  expect(await reads({ [tail]: partial })).toEqual({ asked: [tail, whole], result: partial })
  // A new session has no record to read.
  expect(await readDeliveryEvidence({ requestId: 'request', prompt: '你好' }, async () => listed)).toBeNull()
})

const memoryStore = () => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
  })
  return store
}

test('a window settles only the submission it sent, never a newer one another window stored', () => {
  memoryStore()
  try {
    writePending('k', { requestId: 'newer-request', prompt: '新的' })
    releaseStored('k', 'older-request')
    expect(readPending('k')?.requestId).toBe('newer-request')
    releaseStored('k', 'newer-request')
    expect(readPending('k')).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('a send or retry in flight is marked for the other windows, only while it lasts and only by its own request', () => {
  const store = memoryStore()
  try {
    markFlight('k', 'request', 1_000)
    expect(readFlight('k', 1_000)).toEqual({ requestId: 'request', until: 1_000 + FLIGHT_MS })
    expect(readFlight('k', 1_000 + FLIGHT_MS)).toBeNull()
    endFlight('k', 'another')
    expect(readFlight('k', 1_000)).not.toBeNull()
    endFlight('k', 'request')
    expect(readFlight('k', 1_000)).toBeNull()
    // A mark that claims to last longer than any request is not believed.
    store.set('k.sending', JSON.stringify({ requestId: 'request', until: 1_000 + FLIGHT_MS * 10 }))
    expect(readFlight('k', 1_000)).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('a queue item with the same text is named for what it is, waiting or parked, and only for a queued submission', () => {
  const queued: PendingSubmission = { requestId: 'request', prompt: '排队的话', sessionId: 'session', queue: true }
  const item = { id: 'queue-1', text: '排队的话', queuedAt: '2026-11-12T00:00:00.000Z', state: 'waiting' as const }
  expect(queuedTwin(queued, { ...detail, queue: [item] })).toBe('waiting')
  // A parked item goes out only when someone sends it.
  expect(queuedTwin(queued, { ...detail, queue: [{ ...item, state: 'parked' }] })).toBe('parked')
  expect(queuedTwin(queued, { ...detail, queue: [{ ...item, state: 'dropped' }] })).toBeNull()
  expect(queuedTwin(queued, { ...detail, queue: [{ ...item, text: '别的' }] })).toBeNull()
  expect(queuedTwin({ ...queued, queue: undefined }, { ...detail, queue: [item] })).toBeNull()
  expect(queuedTwin(queued, null)).toBeNull()
})

test('a prompt sent again stays marked as one after a reload, so its delivery never takes the session draft', () => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
  })
  try {
    const resent: PendingSubmission = { requestId: 'again-request', prompt: '上一条', sessionId: 'session', resent: true }
    writePending('k', resent)
    expect(readPending('k')).toEqual(resent)
    store.set('k', JSON.stringify({ requestId: 'new-session', prompt: 'x', resent: true }))
    expect(readPending('k')).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('a prompt sent again took nothing of the input, so its delivery leaves the input’s attachments and file references', () => {
  expect(fromInput({ resent: true })).toBe(false)
  expect(fromInput({})).toBe(true)
})

test('stores unconfirmed submissions, reasons and in-flight marks independently per target and requestId', () => {
  const store = memoryStore()
  try {
    const first: PendingSubmission = { requestId: 'req-a', prompt: '会话 A', sessionId: 'session-a' }
    const second: PendingSubmission = { requestId: 'req-b', prompt: '会话 B', sessionId: 'session-b' }
    const fresh: PendingSubmission = { requestId: 'req-new', prompt: '新会话' }
    writePendingEntry('k', first)
    // Single-entry storage remains v1-compatible.
    expect(JSON.parse(store.get('k')!)).toEqual(first)
    writePendingEntry('k', second)
    writePendingEntry('k', fresh)
    const all = readPendingMap('k')
    expect(all.get('session:session-a')).toEqual(first)
    expect(all.get('session:session-b')).toEqual(second)
    expect(all.get('new')).toEqual(fresh)

    writePendingReason('k', 'req-a', '会话 A 超时')
    writePendingReason('k', 'req-b', '会话 B 断线')
    expect(readPendingReason('k', 'req-a')).toBe('会话 A 超时')
    expect(readPendingReason('k', 'req-b')).toBe('会话 B 断线')

    markFlight('k', 'req-a', 1_000)
    markFlight('k', 'req-b', 2_000)
    expect([...readFlights('k', 2_000).keys()]).toEqual(['req-a', 'req-b'])
    expect(readFlight('k', 2_000, 'req-a')?.requestId).toBe('req-a')
    expect(readFlight('k', 2_000, 'req-b')?.requestId).toBe('req-b')
    endFlight('k', 'req-a')
    expect(readFlight('k', 2_000, 'req-a')).toBeNull()
    expect(readFlight('k', 2_000, 'req-b')?.requestId).toBe('req-b')

    // Settling one target leaves the other targets and their reasons untouched.
    releaseStored('k', 'req-a')
    expect(readPendingMap('k').has('session:session-a')).toBe(false)
    expect(readPendingMap('k').get('session:session-b')).toEqual(second)
    expect(readPendingMap('k').get('new')).toEqual(fresh)
    expect(readPendingReason('k', 'req-a')).toBe('')
    expect(readPendingReason('k', 'req-b')).toBe('会话 B 断线')

    removePendingEntry('k', 'req-b')
    expect(readPendingMap('k').size).toBe(1)
    expect(JSON.parse(store.get('k')!)).toEqual(fresh)
    removePendingEntry('k', 'req-new')
    expect(store.has('k')).toBe(false)
  } finally {
    vi.unstubAllGlobals()
  }
})

test('renders command, skill and file highlight chips immediately while a submission is still sending', () => {
  const catalogue = {
    commands: [{ name: 'plan', description: 'Switch to plan mode or view this session’s plan', inputHint: '[open|<description>]' }],
    skills: [{ name: 'lark-apps', invocation: '$lark-apps', description: '飞书应用' }],
  }
  const outgoing: SendingMessage = {
    submission: {
      prompt: '/plan 结合 @docs:design.md 和 $lark-apps 完成整体方案设计',
      requestId: 'req-plan',
      sessionId: 'session',
      fileRefs: [{ root: 'docs', path: 'design.md' }],
    },
    sessionId: 'session',
    startedAt: Date.now(),
    state: 'sending',
  }
  const html = renderToStaticMarkup(
    createElement(SentCatalogue.Provider, { value: catalogue }, createElement(SendingMessageBubble, { view: outgoing })),
  )
  expect(html).toContain('data-kind="command"')
  expect(html).toContain('<span class="prompt-chip-label" aria-hidden="true">plan</span>')
  expect(html).toContain('<span class="prompt-chip-token">/plan</span>')
  expect(html).toContain('data-kind="skill"')
  expect(html).toContain('<span class="prompt-chip-label" aria-hidden="true">lark-apps</span>')
  expect(html).toContain('class="file-chip prompt-chip" data-kind="file"')
  expect(html).not.toContain('title=')

  const [commandChip] = promptChips(outgoing.submission.prompt, catalogue, outgoing.submission.fileRefs)
  expect(commandChip).toMatchObject({
    kind: 'command',
    name: 'plan',
    description: 'Switch to plan mode or view this session’s plan',
    inputHint: '[open|<description>]',
  })
  const cardHtml = renderToStaticMarkup(createElement('div', null, chipHoverContent(commandChip!, '/plan').content))
  expect(cardHtml).toContain('<code class="prompt-chip-card-code">/plan</code>')
  expect(cardHtml).toContain('<span class="prompt-chip-card-hint">[open|&lt;description&gt;]</span>')
  expect(cardHtml).toContain('Switch to plan mode or view this session’s plan')
})
