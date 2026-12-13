// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, Message, TaskDetail } from '@latch-code/protocol'
import { api } from '../src/core/api.ts'
import { Transcript } from '../src/components/Transcript.tsx'
import { MoveHistory } from '../src/conversation/HarnessMove.tsx'

vi.mock('../src/components/Transcript.tsx', () => ({
  Transcript: vi.fn(({ detail }: { detail: TaskDetail }) => detail.messages.map(item => item.text).join(' ')),
}))
vi.mock('../src/core/api.ts', async original => ({ ...(await original<typeof import('../src/core/api.ts')>()), api: vi.fn() }))

const source = (messages: Message[], status: TaskDetail['summary']['status'] = 'idle'): TaskDetail => ({
  liveText: '',
  cursor: 0,
  approvals: [],
  summary: { id: 'source', harnessId: 'first', title: 'Source', updatedAt: '', status },
  messages,
})
const said: Message[] = [
  { id: 'u', role: 'user', text: 'Fix the parser' },
  { id: 't', role: 'tool', text: 'x'.repeat(50_000), tool: { title: 'Read parser.ts', output: 'x'.repeat(50_000) } },
  { id: 'a', role: 'assistant', text: 'Done', state: 'completed' },
]

let element: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  element = document.createElement('div')
  document.body.append(element)
  root = createRoot(element)
})
afterEach(() => {
  act(() => root.unmount())
  element.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.mocked(api).mockReset()
})

async function render(reads: TaskDetail[], listedStatus: TaskDetail['summary']['status'] = 'idle') {
  const onRecord = vi.fn()
  const onBrief = vi.fn()
  vi.mocked(api).mockImplementation(async (path: string) => {
    if (path.endsWith('/prompt')) return { accepted: true }
    return reads.length > 1 ? reads.shift() : reads[0]
  })
  await act(async () => {
    root.render(
      createElement(MoveHistory, {
        snapshot: { tasks: [source([], listedStatus).summary], device: { scopes: ['view'] } } as AppSnapshot,
        fork: { taskId: 'source', moved: { from: 'First' } },
        harnesses: [],
        to: { name: 'Second' },
        pending: true,
        carry: { brief: false, canWrite: true, onRecord, onBrief },
      }),
    )
  })
  return { onRecord, onBrief }
}
const radio = (name: string) => [...element.querySelectorAll('[role="radio"]')].find(item => item.textContent === name) as HTMLElement
const text = () => element.textContent ?? ''
async function writeNote() {
  await act(async () => radio('交接说明').click())
  const button = [...element.querySelectorAll('button')].find(item => item.textContent === '让 First 写交接说明')!
  await act(async () => button.click())
  for (let tick = 0; tick < 3; tick++) await act(async () => vi.advanceTimersByTimeAsync(1000))
}

describe('what goes across when a conversation moves to another Harness', () => {
  it('reuses the preview for the carry options and reads a running note at a bounded fallback interval', async () => {
    const reply = source([...said, { id: 'note', role: 'assistant', text: 'The note', state: 'completed' }])
    const { onBrief } = await render([source(said), reply], 'running')
    await writeNote()
    await act(async () => vi.advanceTimersByTimeAsync(11_000))
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['tasks/source', 'tasks/source/prompt'])
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(onBrief).toHaveBeenCalledWith('note')
    expect(text()).toContain('The note')
    expect(vi.mocked(api)).toHaveBeenCalledTimes(3)
  })
  it('sizes the record as the Host writes it and names attachments only when there are some', async () => {
    await render([source(said)])
    expect(vi.mocked(api)).toHaveBeenCalledTimes(1)
    expect(text()).toContain(`1 轮 · 约 ${(('Fix the parser'.length + 2_000 + 'Done'.length) / 1000).toFixed(1)} 千字`)
    expect(text()).not.toContain('附件与图片不会跟过去')
    act(() => root.unmount())
    root = createRoot(element)
    const shown = {
      ...said[0]!,
      attachments: [{ id: 'p', name: 'a.png', mime: 'image/png', kind: 'image', size: 1, sha256: '0'.repeat(64) }],
    } as Message
    await render([source([shown, ...said.slice(1)])])
    expect(text()).toContain('附件与图片不会跟过去')
    act(() => root.unmount())
    root = createRoot(element)
    await render([source([shown, { id: 'fresh', role: 'user', text: 'fresh', freshContext: true }])])
    expect(text()).toContain('2 轮 · 约 5 字')
    expect(text()).not.toContain('附件与图片不会跟过去')
  })

  it('says why no note came and goes back to the record as it was before the note was asked for', async () => {
    const failed = source([
      ...said,
      { id: 'ask', role: 'user', text: 'note please' },
      { id: 'why', role: 'system', text: 'Usage limit reached until 18:00', errorCode: 'quota-exhausted' },
    ])
    const { onRecord, onBrief } = await render([source(said), failed])
    await writeNote()
    expect(onBrief).not.toHaveBeenCalled()
    expect(text()).toContain('没写成：Usage limit reached until 18:00')
    expect(radio('全文记录').getAttribute('aria-checked')).toBe('true')
    expect(onRecord).toHaveBeenLastCalledWith('a')
    // The size is of the record that goes: without the asking and its failure.
    expect(text()).toContain('1 轮 · 约')
    const prompt = vi.mocked(api).mock.calls.find(([path]) => path.endsWith('/prompt'))![1] as { body: { prompt: string } }
    expect(prompt.body.prompt).toContain('不超过 1500 字')
    expect(prompt.body.prompt).toContain('不写密钥、令牌、密码等凭据')
  })

  it('does not take half a note from a turn that failed or was stopped', async () => {
    for (const [cut, outcome] of [
      [{ state: 'failed' }, 'failed'],
      [{ state: 'completed', interrupted: true }, 'interrupted'],
      [{ state: 'completed' }, 'cancelled'],
    ] as const) {
      act(() => root.unmount())
      root = createRoot(element)
      const stopped = source([
        ...said,
        { id: 'ask', role: 'user', text: 'note please' },
        { id: 'half', role: 'assistant', text: 'Goal: fix', ...cut },
      ])
      stopped.summary.runOutcome = outcome
      const { onRecord, onBrief } = await render([source(said), stopped])
      await writeNote()
      expect(onBrief).not.toHaveBeenCalled()
      expect(text()).toContain('没写成')
      expect(onRecord).toHaveBeenLastCalledWith('a')
    }
  })

  it('carries the note once written, and the record without the note’s turn when the person goes back to it', async () => {
    const written = source([
      ...said,
      { id: 'ask', role: 'user', text: 'note please' },
      { id: 'note', role: 'assistant', text: 'Goal: …', state: 'completed' },
    ])
    const { onRecord, onBrief } = await render([source(said), written])
    await writeNote()
    expect(onBrief).toHaveBeenCalledWith('note')
    await act(async () => radio('全文记录').click())
    expect(onRecord).toHaveBeenLastCalledWith('a')
    expect(text()).toContain('1 轮 · 约')
  })
})

describe('reading earlier segments of a moved conversation', () => {
  const segments = Array.from({ length: 12 }, (_, index): TaskDetail => {
    const detail = source([{ id: 'message-' + index, role: 'user', text: 'original-' + index }])
    detail.summary.id = 'segment-' + index
    if (index)
      detail.summary.forkOf = {
        taskId: 'segment-' + (index - 1),
        upToMessageId: 'message-' + (index - 1),
        turn: 1,
        title: 'Previous',
        prefixLength: 0,
        moved: { from: 'first' },
      }
    return detail
  })
  const snapshot = {
    tasks: segments.map(item => item.summary),
    tasksComplete: true,
    device: { id: 'reader', scopes: ['view'], dataScope: 'all' },
  } as AppSnapshot
  const click = async (label: string) => {
    const button = [...element.querySelectorAll('button')].find(item => item.textContent === label)
    expect(button).toBeDefined()
    await act(async () => button!.click())
  }
  const show = async (listing = snapshot) => {
    await act(async () => {
      root.render(
        createElement(MoveHistory, {
          snapshot: listing,
          currentId: 'current',
          fork: { taskId: 'segment-11', moved: { from: 'first' } },
          to: { name: 'Current' },
          harnesses: [],
        }),
      )
    })
  }
  it('reads one predecessor per request all the way to the oldest segment, and stops at a repeated ID', async () => {
    vi.mocked(api).mockImplementation(async path => {
      const index = Number(path.slice('tasks/segment-'.length))
      const detail = segments[index]!
      if (index === 0) return { ...detail, summary: { ...detail.summary, forkOf: segments[11]!.summary.forkOf } }
      return detail
    })
    await show()
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['tasks/segment-11'])
    for (let i = 10; i >= 0; i--) {
      await click('读取更早的记录')
      expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe('tasks/segment-' + i)
    }
    expect([...element.querySelectorAll('.move-history')].map(node => node.textContent)).toEqual(
      segments.map((_, i) => expect.stringContaining('original-' + i)),
    )
    expect(vi.mocked(api)).toHaveBeenCalledTimes(12)
    expect(text()).toContain('更早的记录重复指向已显示的会话')
    vi.mocked(Transcript).mockClear()
    await show({ ...snapshot, tasks: [...snapshot.tasks] })
    expect(vi.mocked(Transcript)).not.toHaveBeenCalled()
    await show({ ...snapshot, tasks: snapshot.tasks.filter(item => item.id !== 'segment-5') })
    expect(text()).not.toContain('original-0')
    expect(text()).toContain('original-6')
  })
  it('allows a transient read failure to be retried without losing the record', async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error('temporary')).mockResolvedValue(segments[11])
    await show()
    expect(text()).toContain('读取之前的记录失败')
    await click('重新读取')
    expect(text()).toContain('original-11')
    expect(vi.mocked(api)).toHaveBeenCalledTimes(2)
  })
})
