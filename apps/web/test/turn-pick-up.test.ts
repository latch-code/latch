// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { Transcript } from '../src/components/Transcript.tsx'

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true))
afterEach(() => vi.unstubAllGlobals())

const AT = '2027-01-01T08:00:00.000Z'
const PICK_UP = '接着做刚才被打断的这一轮。先核对已经做完的部分，再做剩下的，不要重复已经做过的操作。'
const asked: Message = { id: 'u', role: 'user', text: '整理一下', createdAt: AT }
const piece: Message = { id: 'a', role: 'assistant', text: '先看目录。', createdAt: AT }
const edited: Message = { id: 't', role: 'tool', text: '', state: 'completed', tool: { kind: 'edit' }, createdAt: AT }
const failure = (extra: Partial<Message> = {}): Message => ({
  id: 'n',
  role: 'system',
  text: '出错了',
  state: 'failed',
  createdAt: AT,
  ...extra,
})

interface Scene {
  messages: Message[]
  summary?: Partial<TaskDetail['summary']>
  /** No access to send: a read-only session. */
  readOnly?: boolean
}

/** The transcript of a session at rest, what its buttons say under the turn, and what they send. */
function show(
  { messages, summary, readOnly }: Scene,
  run: (view: { labels: string[]; press: (label: string) => void; sent: string[] }) => void,
) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sent: string[] = []
  const detail: TaskDetail = {
    summary: { harnessId: 'codex', id: 's', title: 't', status: 'failed', updatedAt: AT, ...summary },
    messages,
    liveText: '',
    approvals: [],
    cursor: 0,
  }
  const buttons = () => [
    ...host.querySelectorAll<HTMLButtonElement>('.run-end button, .message-system button, .turn-record button, .turn-retry-actions button'),
  ]
  try {
    act(() =>
      root.render(
        createElement(Transcript, {
          detail,
          approvals: [],
          harnessName: 'Codex',
          ...(readOnly ? {} : { retry: { onResend: (prompt: string) => sent.push(prompt) } }),
        }),
      ),
    )
    run({
      labels: buttons().map(button => button.textContent!.trim()),
      press: label =>
        act(() =>
          buttons()
            .find(button => button.textContent!.trim() === label)!
            .click(),
        ),
      sent,
    })
  } finally {
    act(() => root.unmount())
    host.remove()
  }
}

const exited = { reason: 'process-exited' as const, at: AT }

it('offers 继续 before 重试 where a cut-off turn got somewhere, and sends one message of the person', () => {
  for (const scene of [
    { messages: [asked, piece], summary: { runEnd: exited } },
    { messages: [asked, piece], summary: { status: 'interrupted', runEnd: { reason: 'host-stopped', at: AT } } },
    { messages: [asked, piece, failure()] },
    { messages: [asked, edited, failure()] },
  ] satisfies Scene[])
    show(scene, ({ labels, press, sent }) => {
      expect(labels.slice(0, 2)).toEqual(['继续', '重试'])
      expect(sent).toEqual([])
      press('继续')
      expect(sent).toEqual([PICK_UP])
    })
})

it('keeps 重试 and its warning second', () => {
  show({ messages: [asked, edited, failure()] }, ({ press, sent }) => {
    press('重试')
    // The turn changed a file: its confirmation stands between the press and the prompt.
    expect(sent).toEqual([])
  })
})

it('offers 继续 after a forced stop only once what is unknown was checked', () => {
  const forced = { reason: 'forced-stop' as const, at: AT, unknownResultCount: 1 }
  const settled = { status: 'cancelled' as const, runEnd: forced }
  show({ messages: [asked, edited], summary: settled }, ({ labels }) => expect(labels).not.toContain('继续'))
  show({ messages: [asked, edited], summary: { ...settled, board: { group: 'done' } } }, ({ labels }) =>
    expect(labels.slice(0, 2)).toEqual(['继续', '重试']),
  )
})

it('offers only 重试 where nothing came, and neither for a turn nobody wrote or without the right to send', () => {
  show({ messages: [asked, failure()] }, ({ labels }) => expect(labels).toEqual(['重试']))
  show({ messages: [asked, failure()], summary: { runEnd: exited } }, ({ labels }) => expect(labels).toEqual(['重试']))
  const own: Message = { ...asked, text: '', ownTurn: { cause: 'background' } }
  show({ messages: [own, piece], summary: { runEnd: exited } }, ({ labels }) => expect(labels).toEqual([]))
  show({ messages: [asked, piece], summary: { runEnd: exited }, readOnly: true }, ({ labels }) => expect(labels).toEqual([]))
})
