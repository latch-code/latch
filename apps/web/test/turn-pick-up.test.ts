// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react'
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
  otherAccount?: boolean
  canFork?: boolean
  /** The Host sends by itself at a later time. */
  later?: { busy: boolean }
}

/** The transcript of a session at rest, what its buttons say under the turn, and what they send. */
function show(
  { messages, summary, readOnly, otherAccount, canFork, later }: Scene,
  run: (view: {
    labels: string[]
    text: string
    press: (label: string) => void
    sent: string[]
    sentLater: [prompt: string, at: string][]
    steps: string[]
    redraw: (later: Scene['later']) => string[]
  }) => void,
) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sent: string[] = []
  const sentLater: [prompt: string, at: string][] = []
  const steps: string[] = []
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
  const labels = () => buttons().map(button => button.textContent!.trim())
  const onSend = (prompt: string, at: string) => sentLater.push([prompt, at])
  const onResend = (prompt: string) => sent.push(prompt)
  const props: ComponentProps<typeof Transcript> = {
    detail,
    approvals: [],
    harnessName: 'Codex',
    failureSteps: ['model'],
    onFailureStep: step => steps.push(step),
    ...(canFork ? { onFork: () => steps.push('fork') } : {}),
    ...(otherAccount ? { otherAccount } : {}),
  }
  // Nothing else changes between two draws, so the row follows `later` by itself.
  const draw = (later: Scene['later']) =>
    act(() =>
      root.render(
        createElement(Transcript, {
          ...props,
          ...(readOnly ? {} : { retry: { onResend, ...(later ? { later: { ...later, onSend } } : {}) } }),
        }),
      ),
    )
  try {
    draw(later)
    run({
      labels: labels(),
      press: label =>
        act(() =>
          buttons()
            .find(button => button.textContent!.trim() === label)!
            .click(),
        ),
      sent,
      sentLater,
      steps,
      text: host.textContent!,
      redraw: later => {
        draw(later)
        return labels()
      },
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

it('leaves a used-up account by another account or else another model, and can still go on or try again there', () => {
  const limited = failure({ errorCode: 'usage-limited' })
  show({ messages: [asked, piece, limited], otherAccount: true }, ({ labels, press, steps, sent }) => {
    expect(labels).toEqual(['换账号', '继续'])
    press('换账号')
    expect(steps).toEqual(['model'])
    press('继续')
    expect(sent).toEqual([PICK_UP])
  })
  show({ messages: [asked, limited] }, ({ labels }) => expect(labels).toEqual(['换个模型', '重试']))
  show({ messages: [asked, piece, limited], readOnly: true }, ({ labels }) => expect(labels).toEqual(['换个模型']))
})

it('says when a limit ends only when the Harness said it and it lies ahead', () => {
  const said = (resetsAt?: string) => ({ messages: [asked, failure({ errorCode: 'usage-limited', ...(resetsAt ? { resetsAt } : {}) })] })
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString()
  show(said(inMinutes(150.5)), ({ text }) => expect(text).toContain('2 小时 30 分钟后重置'))
  show(said(inMinutes(-5)), ({ text }) => expect(text).not.toContain('重置'))
  show(said(), ({ text }) => expect(text).not.toContain('重置'))
})

it('goes on or tries again by itself once the limit has ended, where the Host can', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 0, 1, 12, 0) })
  try {
    const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).toISOString()
    const limited = (resetsAt?: string) => failure({ errorCode: 'usage-limited', ...(resetsAt ? { resetsAt } : {}) })
    const later = { busy: false }
    const today = at(1, 14, 31)
    show({ messages: [asked, piece, limited(today)], later }, ({ labels, press, sent, sentLater, redraw }) => {
      expect(labels).toEqual(['换个模型', '14:31 继续', '继续'])
      press('14:31 继续')
      expect(sentLater).toEqual([[PICK_UP, today]])
      expect(sent).toEqual([])
      // On its way the row stands still, and another press asks for nothing more. Then the queue has it.
      expect(redraw({ busy: true })).toEqual(labels)
      press('14:31 继续')
      expect(sentLater).toHaveLength(1)
      expect(redraw(undefined)).toEqual(['换个模型', '继续'])
    })
    show({ messages: [asked, limited(at(2, 3))], later }, ({ labels, press, sentLater }) => {
      expect(labels).toEqual(['换个模型', '明天 03:00 重试', '重试'])
      press('明天 03:00 重试')
      expect(sentLater).toEqual([[asked.text, at(2, 3)]])
    })
    show({ messages: [asked, piece, limited(at(6, 9))], later }, ({ labels }) => expect(labels[1]).toBe('1月6日 09:00 继续'))

    const team: Message = { ...asked, teamRequest: true }
    for (const scene of [
      { messages: [asked, piece, limited(at(1, 11, 59))], later },
      { messages: [asked, piece, limited(at(10, 12))], later },
      { messages: [asked, piece, limited()], later },
      { messages: [asked, piece, limited(today)] },
      { messages: [asked, piece, failure({ errorCode: 'service-busy', resetsAt: today })], later },
      { messages: [asked, piece, limited(today)], later, readOnly: true },
      { messages: [team, limited(today)], later },
    ] satisfies Scene[])
      show(scene, ({ labels }) => expect(labels.filter(label => /\d/u.test(label))).toEqual([]))
  } finally {
    vi.useRealTimers()
  }
})

it('continues a full conversation in a new session, and tries a busy service again', () => {
  show({ messages: [asked, piece, failure({ errorCode: 'context-full' })], canFork: true }, ({ labels, press, steps }) => {
    expect(labels).toEqual(['在新会话中继续'])
    press('在新会话中继续')
    expect(steps).toEqual(['fork'])
  })
  show({ messages: [asked, failure({ errorCode: 'service-busy' })] }, ({ labels }) => expect(labels).toEqual(['重试']))
  // Another model's own step stays the only one, as before.
  show({ messages: [asked, piece, failure({ errorCode: 'model-unavailable' })] }, ({ labels }) => expect(labels).toEqual(['换个模型']))
})
