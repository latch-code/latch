// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Approval } from '@latch-code/protocol'
import { ApprovalDrawer } from '../src/composer/ApprovalDrawer.tsx'
import { Composer } from '../src/composer/Composer.tsx'
import { quotedExcerpt } from '../src/composer/quotedExcerpt.ts'
import { holdEarlierDraft } from '../src/composer/useEarlierDraft.ts'
import { leftNoteWhy, rejectionFor, takesNote, useRejectionNote, type NoteContext } from '../src/composer/useRejectionNote.ts'
import { approvalActions } from '../src/core/permissions.ts'
import { APPROVAL_COPY, DECISION_COPY } from '../src/core/securityCopy.ts'

const approval = (extra: Partial<Approval> = {}): Approval => ({
  id: 'ap1',
  sessionId: 's1',
  toolName: 'write_file',
  reason: '写入需要确认',
  requestedAt: '2026-10-25T06:24:00.000Z',
  ...extra,
})
const context = (extra: Partial<NoteContext> = {}): NoteContext => ({ selectedId: 's1', mayType: true, harnessTakesNote: true, ...extra })

describe('text written before a request arrived', () => {
  const start = { ids: [] as string[], held: false }

  it('is not an answer to what arrives, and text written after it is', () => {
    expect(holdEarlierDraft(start, ['ap1'], '下一条消息').held).toBe(true)
    expect(holdEarlierDraft(start, ['ap1'], '   ').held).toBe(false)
    expect(holdEarlierDraft({ ids: ['ap1'], held: false }, ['ap1'], '改写到 docs/').held).toBe(false)
  })

  it('stays held while edited, and lets go once the input is empty or nothing waits', () => {
    const held = { ids: ['ap1'], held: true }
    expect(holdEarlierDraft(held, ['ap1'], '下一条消息，再加一句').held).toBe(true)
    expect(holdEarlierDraft(held, ['ap1'], '').held).toBe(false)
    expect(holdEarlierDraft(held, [], '下一条消息').held).toBe(false)
  })

  it('holds again for a new request, but not for one already waiting that the pager shows', () => {
    expect(holdEarlierDraft({ ids: ['ap1'], held: false }, ['ap1', 'ap2'], '改写到 docs/').held).toBe(true)
    expect(holdEarlierDraft({ ids: ['ap1', 'ap2'], held: false }, ['ap2'], '改写到 docs/').held).toBe(false)
  })
})

describe('refusing with a note', () => {
  type Probe = ReturnType<typeof useRejectionNote>
  /** The hook in a live root, so what it opens and closes renders again; `show` changes the approval the drawer shows. */
  const mount = (options: { taken?: boolean; answer?: () => Promise<boolean | 'elsewhere'>; ctx?: Partial<NoteContext> } = {}) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const decided: Array<[string | undefined, string | undefined]> = []
    let latest: Probe | undefined
    let shown: Approval | undefined = approval({ risk: 'R1' })
    function Probe() {
      latest = useRejectionNote({
        ...context(options.ctx),
        approval: shown,
        decide: (_approval, optionId, note) => {
          decided.push([optionId, note])
          return options.answer ? options.answer() : Promise.resolve(options.taken ?? true)
        },
        rejectOption: () => 'reject_once',
      })
      return null
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    act(() => root.render(createElement(Probe)))
    return {
      decided,
      get hook() {
        return latest!
      },
      act: (run: () => void) => act(run),
      show: (next: Approval | undefined) => {
        shown = next
        act(() => root.render(createElement(Probe)))
      },
      done: () => {
        act(() => root.unmount())
        vi.unstubAllGlobals()
      },
    }
  }
  const invalid = '改用\u202edocs'

  it('is closed until the person opens it, and 拒绝 then sends no note', () => {
    const probe = mount()
    try {
      expect(probe.hook.note?.open).toBe(false)
      probe.act(() => probe.hook.note!.store.set('改写到 docs/'))
      probe.hook.reject(approval(), 'reject_once')
      expect(probe.decided).toEqual([['reject_once', undefined]])
    } finally {
      probe.done()
    }
  })

  it('sends only what was written after 拒绝并说明, from 拒绝 or from its own send', () => {
    const probe = mount()
    try {
      probe.act(() => probe.hook.note!.begin())
      expect(probe.hook.note).toMatchObject({ open: true, ready: false })
      probe.act(() => probe.hook.note!.store.set('  改写到 docs/ 下  '))
      expect(probe.hook.note?.ready).toBe(true)
      probe.hook.reject(approval(), 'reject_once')
      expect(probe.hook.note!.submit()).toBeUndefined()
      expect(probe.decided).toEqual([
        ['reject_once', '改写到 docs/ 下'],
        ['reject_once', '改写到 docs/ 下'],
      ])
    } finally {
      probe.done()
    }
  })

  it('starts empty each time it opens, and closing it drops the note', () => {
    const probe = mount()
    try {
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set('第一次'))
      probe.act(() => probe.hook.note!.end())
      expect(probe.hook.note).toMatchObject({ open: false, ready: false })
      expect(probe.hook.note!.store.get()).toBe('')
      probe.act(() => probe.hook.note!.begin())
      expect(probe.hook.note!.store.get()).toBe('')
    } finally {
      probe.done()
    }
  })

  it('never lets a note that cannot go block 拒绝: it refuses plainly, and only its own send says why', () => {
    const probe = mount()
    try {
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set(invalid))
      expect(probe.hook.note?.ready).toBe(false)
      expect(probe.hook.note!.submit()).toBe(DECISION_COPY.noteInvalid)
      expect(probe.decided).toEqual([])
      probe.hook.reject(approval(), 'reject_once')
      expect(probe.decided).toEqual([['reject_once', undefined]])
    } finally {
      probe.done()
    }
  })

  it('sends nothing for an inserted answer alone', () => {
    const probe = mount()
    try {
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set(quotedExcerpt('agent', 'For the Code draft.')))
      expect(probe.hook.note?.ready).toBe(false)
      expect(probe.hook.note!.submit()).toBeUndefined()
      expect(probe.decided).toEqual([])
    } finally {
      probe.done()
    }
  })

  it('keeps the note open with its text when the rejection did not take effect', async () => {
    const probe = mount({ taken: false })
    try {
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set('改写到 docs/'))
      probe.hook.note!.submit()
      await act(async () => Promise.resolve())
      expect(probe.hook.note?.open).toBe(true)
      expect(probe.hook.note!.store.get()).toBe('改写到 docs/')
    } finally {
      probe.done()
    }
  })

  it('keeps what was written when its approval goes without the person, says why, and lets it go', () => {
    const probe = mount()
    try {
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set('改写到 docs/'))
      // Settled on another device, or expired: the mode closes, the words stay with why.
      probe.show(undefined)
      expect(probe.hook.note).toBeUndefined()
      expect(probe.hook.left).toMatchObject({ text: '改写到 docs/', why: 'settled' })
      probe.act(() => probe.hook.left!.dismiss())
      expect(probe.hook.left).toBeUndefined()
      // The person's own refusal is no news, and neither is a note with nothing in it.
      probe.show(approval({ risk: 'R1' }))
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set('改写到 docs/'))
      probe.act(() => void probe.hook.note!.submit())
      probe.show(undefined)
      expect(probe.hook.left).toBeUndefined()
      probe.show(approval({ id: 'ap3', risk: 'R1' }))
      probe.act(() => probe.hook.note!.begin())
      probe.show(undefined)
      expect(probe.hook.left).toBeUndefined()
    } finally {
      probe.done()
    }
  })

  it('counts a refusal as handled here only once the Host took it', async () => {
    let answer!: (outcome: boolean | 'elsewhere') => void
    const probe = mount({ answer: () => new Promise(resolve => (answer = resolve)) })
    try {
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set('改写到 docs/'))
      probe.act(() => void probe.hook.note!.submit())
      // The approval goes before the answer: nothing is said yet, and nothing is lost.
      probe.show(undefined)
      expect(probe.hook.left).toBeUndefined()
      await act(async () => answer(true))
      expect(probe.hook.left).toBeUndefined()
    } finally {
      probe.done()
    }
  })

  it('keeps the note, saying another device decided first, when its refusal lost to that decision', async () => {
    for (const [outcome, why] of [
      ['elsewhere', 'elsewhere'],
      [false, 'settled'],
    ] as const) {
      let answer!: (outcome: boolean | 'elsewhere') => void
      const probe = mount({ answer: () => new Promise(resolve => (answer = resolve)) })
      try {
        probe.act(() => probe.hook.note!.begin())
        probe.act(() => probe.hook.note!.store.set('改写到 docs/'))
        probe.act(() => void probe.hook.note!.submit())
        // Another device's 允许 came first: the approval is gone by the time the Host answers this one.
        probe.show(undefined)
        await act(async () => answer(outcome))
        expect(probe.hook.left).toMatchObject({ text: '改写到 docs/', why })
      } finally {
        probe.done()
      }
    }
    // From 拒绝 on the drawer as well, while the note's mode is open.
    const probe = mount({ answer: () => Promise.resolve('elsewhere') })
    try {
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set('改写到 docs/'))
      probe.hook.reject(approval(), 'reject_once')
      probe.show(undefined)
      await act(async () => Promise.resolve())
      expect(probe.hook.left).toMatchObject({ text: '改写到 docs/', why: 'elsewhere' })
    } finally {
      probe.done()
    }
  })

  it('says why when this device may no longer type, and drops nothing when the person goes to another session', () => {
    expect(leftNoteWhy({ id: 'ap1', sessionId: 's1' }, { approvalId: 'ap1', selectedId: 's1' }, '说明')).toBe('locked')
    expect(leftNoteWhy({ id: 'ap1', sessionId: 's1' }, { approvalId: undefined, selectedId: 's1' }, '说明')).toBe('settled')
    expect(leftNoteWhy({ id: 'ap1', sessionId: 's1' }, { approvalId: undefined, selectedId: 's2' }, '说明')).toBeUndefined()
    expect(leftNoteWhy({ id: 'ap1', sessionId: 's1' }, { approvalId: undefined, selectedId: 's1' }, '  ')).toBeUndefined()
    // Paged to another approval while this one still waits: the person's own move, no notice.
    expect(
      leftNoteWhy({ id: 'ap1', sessionId: 's1' }, { approvalId: 'ap2', selectedId: 's1', waiting: ['ap1', 'ap2'] }, '说明'),
    ).toBeUndefined()
  })

  it('belongs to the approval it was opened for: another one showing closes it for good', () => {
    const probe = mount()
    try {
      probe.act(() => probe.hook.note!.begin())
      probe.act(() => probe.hook.note!.store.set('改写到 docs/'))
      probe.show(approval({ id: 'ap2', risk: 'R1' }))
      expect(probe.hook.note?.open).toBe(false)
      probe.hook.reject(approval({ id: 'ap2' }), 'reject_once')
      probe.show(approval({ risk: 'R1' }))
      expect(probe.hook.note?.open).toBe(false)
      probe.hook.reject(approval(), 'reject_once')
      expect(probe.decided).toEqual([
        ['reject_once', undefined],
        ['reject_once', undefined],
      ])
    } finally {
      probe.done()
    }
  })

  it('is not offered where a note cannot go', () => {
    for (const ctx of [{ harnessTakesNote: false }, { mayType: false }, { selectedId: 's2' }]) {
      const probe = mount({ ctx })
      try {
        expect(probe.hook.note).toBeUndefined()
        probe.hook.reject(approval(), 'reject_once')
        expect(probe.decided).toEqual([['reject_once', undefined]])
      } finally {
        probe.done()
      }
    }
  })
})

describe('what is typed while an approval waits', () => {
  it('goes back with the rejection, trimmed; with nothing typed the rejection goes alone', () => {
    expect(rejectionFor(approval(), 'reject_once', '  改写到 docs/ 下  ', context())).toEqual({
      optionId: 'reject_once',
      note: '改写到 docs/ 下',
    })
    expect(rejectionFor(approval(), 'reject_once', '   ', context())).toEqual({ optionId: 'reject_once' })
  })

  it('keeps an inserted Agent answer out of the approval reason', () => {
    const answer = quotedExcerpt('agent', 'Only for the Code draft.\nSecond line.')
    expect(rejectionFor(approval(), 'reject_once', answer, context())).toEqual({ optionId: 'reject_once' })
    expect(rejectionFor(approval(), 'reject_once', '请先核对路径。\n\n' + answer, context())).toEqual({
      optionId: 'reject_once',
      note: '请先核对路径。',
    })
  })

  it('sends nothing while the text cannot go, and says why', () => {
    expect(rejectionFor(approval(), undefined, '改用\u202edocs', context())).toEqual({ problem: DECISION_COPY.noteInvalid })
  })

  it('stays a draft where a note cannot go: a harness that drops it, a device that may not type, another session', () => {
    for (const [item, ctx] of [
      [approval(), context({ harnessTakesNote: false })],
      [approval(), context({ mayType: false })],
      [approval(), context({ selectedId: 's2' })],
    ] as const) {
      expect(takesNote(item, ctx)).toBe(false)
      expect(rejectionFor(item, 'reject', '改用 docs', ctx)).toEqual({ optionId: 'reject' })
    }
  })

  it('turns the drawer’s 拒绝 into 拒绝并发送', () => {
    const drawer = (rejectWithNote?: boolean) =>
      renderToStaticMarkup(
        createElement(ApprovalDrawer, {
          approvals: [approval({ risk: 'R1' })],
          messages: [],
          index: 0,
          onIndex: () => {},
          gateFor: item => approvalActions(item, null),
          busy: new Map(),
          statuses: new Map(),
          onDecide: () => {},
          rejectWithNote,
        }),
      )
    expect(drawer(false)).toContain('>拒绝</button>')
    expect(drawer(true)).toContain('>拒绝并发送</button>')
  })

  it('leaves Esc to a waiting approval: two presses in the input do not stop the run', () => {
    const noop = () => {}
    const onCancel = vi.fn()
    const props = {
      textareaRef: { current: null },
      variant: 'session' as const,
      label: '继续对话',
      placeholder: '继续对话',
      draft: '',
      onDraft: noop,
      pending: null,
      sending: false,
      error: '',
      onRetry: noop,
      canSend: true,
      onSubmit: noop,
      sendKey: 'enter' as const,
      coarse: false,
      controls: null,
      run: { cancel: 'idle' as const, onCancel },
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      for (const approvalWaits of [true, false]) {
        act(() => root.render(createElement(Composer, { ...props, approvalWaits })))
        const content = host.querySelector<HTMLElement>('.cm-content')!
        for (let press = 0; press < 2; press++)
          act(() => {
            content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
          })
        expect(onCancel).toHaveBeenCalledTimes(approvalWaits ? 0 : 1)
      }
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
})
