import { expect, test, vi } from 'vitest'
import { sessionSourceMarker, type Message, type TaskSummary } from '@latch-code/protocol'
import { AgentChatPreviews } from '../src/agent-chat-preview.ts'

const updatedAt = '2026-11-02T02:14:00.000Z'
const running = { id: 'chat', status: 'running', updatedAt, runId: 'one' } as const satisfies Partial<TaskSummary>
const idle = { ...running, status: 'idle', runOutcome: 'completed' } as const
const person: Message = { id: 'human', role: 'user', text: '核对任务。', personalChatInput: 'direct' }
const reply: Message = { id: 'answer', role: 'assistant', text: '已核对。' }
const automatic: Message = { id: 'auto', role: 'user', text: 'System input', personalChatInput: 'other', requestId: 'source-return' }
const receipt = { isResultTurn: (source: string, request: string) => source === 'chat' && request === 'source-return' }

function previews(messages: Message[]) {
  const transcriptMessage = vi.fn(async (_session: string, index: number | 'latest') => ({
    count: messages.length,
    message: index === 'latest' ? messages.at(-1) : messages[index],
  }))
  const detail = vi.fn(async () => ({ messages }))
  return { preview: new AgentChatPreviews({ row: transcriptMessage, detail }, receipt), transcriptMessage, detail }
}

test('rechecks settlement and new runs at the same timestamp without reading every delta', async () => {
  const messages = [person]
  const { preview, transcriptMessage } = previews(messages)
  expect((await preview.get(running).reading)?.role).toBe('user')
  expect(preview.get({ ...running, updatedAt: 'later' }).message?.role).toBe('user')
  messages.push(reply)
  expect((await preview.get(idle).reading)?.preview).toBe(reply.text)
  expect(preview.get(idle).reading).toBeUndefined()
  expect(transcriptMessage).toHaveBeenCalledTimes(2)
  expect(await preview.get({ ...idle, runId: 'two' }).reading).toMatchObject({ role: 'assistant' })
  expect(transcriptMessage).toHaveBeenCalledTimes(3)
})

test('a pending preview cannot supersede the settled reply, and simultaneous reads of the same version are shared', async () => {
  const { preview, transcriptMessage } = previews([person, reply])
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  transcriptMessage.mockImplementationOnce(async () => {
    await gate
    return { count: 1, message: person }
  })
  const earlier = preview.get(running).reading
  const concurrent = preview.get(running).reading
  const latest = await preview.get(idle).reading
  expect(latest?.role).toBe('assistant')
  release()
  await Promise.all([earlier, concurrent])
  expect(preview.get(idle)).toMatchObject({ message: latest })
  expect(preview.get(idle).reading).toBeUndefined()
  expect(transcriptMessage).toHaveBeenCalledTimes(2)
})

test('skips a recorded automatic delivery but keeps real user turns including identical pasted text and references', async () => {
  const { preview, transcriptMessage, detail } = previews([person, reply, automatic])
  expect((await preview.get(idle).reading)?.preview).toBe(reply.text)
  expect(transcriptMessage).toHaveBeenCalledTimes(2)
  expect(detail).not.toHaveBeenCalled()
  for (const message of [
    { ...automatic, personalChatInput: 'direct' as const },
    { ...automatic, requestId: 'manual', origin: 'conversation-reference' as const },
  ]) {
    const own = previews([person, message])
    expect((await own.preview.get(idle).reading)?.preview).toBe(automatic.text)
  }
  const referenced = { ...automatic, origin: 'conversation-reference' as const }
  expect(await previews([referenced]).preview.get(idle).reading).toBeUndefined()
  expect((await previews([referenced]).preview.get({ ...idle, id: 'other' }).reading)?.role).toBe('user')
  expect(await previews([automatic]).preview.get({ ...idle, id: 'other' }).reading).toBeUndefined()
})

test('keeps source names readable while a chat is waiting, without expanding or changing the request', async () => {
  const marker = (id: string, title: string) =>
    sessionSourceMarker({ sessionId: id, projectId: 'workspace', part: 'summary', updatedAt, runId: 'round' }, title)
  const text = ['核对', marker('task_1', '空历史'), '和', marker('task_2', '回退策略')].join(' ')
  const input = { ...person, text }
  const { preview } = previews([input])
  expect(await preview.get({ ...running, status: 'waiting-approval' }).reading).toEqual({
    role: 'user',
    at: updatedAt,
    preview: '核对 [空历史] 和 [回退策略]',
  })
  expect(input.text).toBe(text)
  expect((await previews([{ ...person, text: '手动输入 [inspect_code_session example]' }]).preview.get(idle).reading)?.preview).toBe(
    '手动输入 [inspect code session example]',
  )
})

test('skips automatic and tool-only tails through the bounded fallback without losing the reply or its own timestamp', async () => {
  const at = '2026-11-02T02:00:00.000Z'
  const { preview, detail, transcriptMessage } = previews([
    { ...reply, completedAt: at },
    ...Array.from({ length: 21 }, (_, i) => ({ id: 't' + i, role: 'tool' as const, text: 'tool' })),
    automatic,
  ])
  expect(await preview.get(idle).reading).toEqual({ at, role: 'assistant', preview: reply.text })
  expect(transcriptMessage).toHaveBeenCalledTimes(17)
  expect(detail).toHaveBeenCalledTimes(1)
})
