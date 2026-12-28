import { describe, expect, it, vi } from 'vitest'
import { codeContextQuote } from '@latch-code/protocol'
import { conversationToken, firstMessageReferences } from '../src/conversation/conversationDraft.ts'
import {
  browserDraftStorage,
  DRAFT_EXPIRY_MS,
  PLUGIN_CREATION_DRAFT,
  draftsKey,
  forgetStoredDrafts,
  holdsExcerpt,
  listedSessions,
  SessionDrafts,
} from '../src/core/sessionDrafts.ts'
import { storageScope } from '../src/core/apiHost.ts'
import { purgeHostStorage } from '../src/core/hostStorage.ts'
import { projectReadingKey, saveProjectReadingMark } from '../src/core/projectReadingMarks.ts'
import { fakeHostApi } from './host-api.ts'

describe('session text drafts', () => {
  it('restores only the requested conversation and removes text that was sent or explicitly cleared', () => {
    const drafts = new SessionDrafts()
    drafts.save('first', 'First unsent text', false)
    expect(drafts.read('second', true)).toBe('')
    drafts.save('second', 'Different text', false)
    expect(drafts.read('first', true)).toBe('First unsent text')
    drafts.remove('first')
    expect(drafts.read('first', true)).toBe('')
    drafts.save('second', '', false)
    expect(drafts.read('second', true)).toBe('')
  })
  it('drops private text on withdrawn access, keeps public text and clears everything on device replacement', () => {
    const drafts = new SessionDrafts()
    drafts.save('private', 'Private unsent text', true)
    drafts.save('public', 'Project text', false)
    drafts.clearPrivate()
    expect(drafts.read('private', true)).toBe('')
    expect(drafts.read('public', false)).toBe('Project text')
    drafts.save('private', 'Private again', true)
    expect(drafts.read('private', false)).toBe('')
    expect(drafts.read('private', true)).toBe('')
    drafts.clear()
    expect(drafts.read('public', true)).toBe('')
  })
  it('bounds count and aggregate text, touches recent drafts and refuses oversize text without overwriting it', () => {
    const drafts = new SessionDrafts()
    for (let i = 0; i < 20; i++) drafts.save(String(i), 'draft ' + i, false)
    drafts.read('0', true)
    drafts.save('last', 'Newest', false)
    expect(drafts.read('1', true)).toBe('')
    expect(drafts.read('0', true)).toBe('draft 0')
    drafts.save('large', 'x'.repeat(200_000), false)
    drafts.save('larger', 'y'.repeat(100_000), false)
    expect(drafts.read('large', true)).toBe('')
    expect(drafts.read('larger', true)).toHaveLength(100_000)
    expect(drafts.save('larger', 'z'.repeat(256_001), false)).toBe(false)
    expect(drafts.read('larger', true)).toHaveLength(100_000)
  })
  it('peeks at a draft without touching it, and without dropping private text it may not show', () => {
    const drafts = new SessionDrafts()
    for (let i = 0; i < 20; i++) drafts.save(String(i), 'draft ' + i, i === 1)
    expect(drafts.peek('0', false)).toBe('draft 0')
    expect(drafts.peek('1', false)).toBe('')
    expect(drafts.peek('1', true)).toBe('draft 1')
    // A peek does not count as use: the oldest draft still gives way first.
    drafts.save('last', 'Newest', false)
    expect(drafts.read('0', true)).toBe('')
    expect(drafts.read('1', true)).toBe('draft 1')
  })
})

describe('session text drafts kept in browser storage', () => {
  it.each([false, true])('rejects a late old device handle after replacement, including another window: %s', async otherWindow => {
    vi.useFakeTimers()
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      get length() {
        return values.size
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    try {
      const origin = `https://draft-${otherWindow}.invalid`
      const old = new SessionDrafts(browserDraftStorage(origin, 'old'))
      old.save('first', 'old private draft', true)
      old.keep('queued', 'old delayed draft', true)
      const next = new SessionDrafts(browserDraftStorage(origin, 'next'))
      next.save('next', 'new device draft', false)
      if (otherWindow) {
        vi.resetModules()
        const remote = await import('../src/core/sessionDrafts.ts')
        remote.forgetStoredDrafts(origin, 'next')
      } else forgetStoredDrafts(origin, 'next')
      old.save('late', 'old reply arriving late', true)
      vi.advanceTimersByTime(1000)
      old.flush()
      expect(values.has(draftsKey(origin, 'old'))).toBe(false)
      next.save('after', 'next device remains writable', false)
      const restored = new SessionDrafts(browserDraftStorage(origin, 'next'))
      expect(restored.read('next', true)).toBe('new device draft')
      expect(restored.read('after', true)).toBe('next device remains writable')
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  const memory = () => {
    let value: string | null = null
    return {
      read: () => value,
      write: (next: string | null) => {
        value = next
      },
      get value() {
        return value
      },
    }
  }
  it('resumes writes on a Strict Mode remount without replaying detached writes or reviving a signed-out device', () => {
    const storage = memory()
    let marker = 'original'
    const drafts = new SessionDrafts({ ...storage, marker: () => marker })
    drafts.keep('', 'unflushed', false)
    drafts.setMounted(false)
    drafts.save('', 'late callback', false)
    drafts.flush()
    expect(storage.value).toBeNull()
    drafts.setMounted(true)
    drafts.flush()
    expect(storage.value).toBeNull()
    drafts.keep('', 'after remount', false)
    drafts.flush()
    expect(new SessionDrafts(storage).read('', false)).toBe('after remount')
    drafts.setMounted(false)
    marker = 'signed out elsewhere'
    storage.write(null)
    drafts.setMounted(true)
    drafts.save('', 'stale window', false)
    expect(storage.value).toBeNull()
  })

  it('restores selected first-message references only, ignoring repeats, removed chips, pasted markers and Code excerpts', () => {
    const storage = memory()
    const page = new SessionDrafts(storage)
    const first = '33333333-0000-4000-8000-000000000001'
    const second = '33333333-0000-4000-8000-000000000002'
    const pasted = '33333333-0000-4000-8000-000000000003'
    const one = conversationToken(first, 'One')
    const two = conversationToken(second, 'Two')
    page.newConversationRefs.add(first)
    page.newConversationRefs.add(second)
    page.keep('', [one, two].join(' '), false)
    const text = [one, one, conversationToken(pasted, 'Pasted'), codeContextQuote(two, 'en')].join('\n')
    page.keep('', text, false)
    page.flush()
    const restored = new SessionDrafts(storage)
    expect([...restored.newConversationRefs]).toEqual([first])
    expect(firstMessageReferences(restored.read('', true), restored.newConversationRefs).blocked).toBeTruthy()
    expect(firstMessageReferences(one, undefined).blocked).toBeTruthy()
    expect(firstMessageReferences(conversationToken(pasted, 'From clipboard'), restored.newConversationRefs).blocked).toBeTruthy()
    expect(firstMessageReferences(codeContextQuote(two, 'zh'), restored.newConversationRefs)).toEqual({})
    expect(firstMessageReferences([one, one, '> ' + two, '~~~', two, '~~~'].join('\n'), restored.newConversationRefs)).toEqual({
      conversationRefIds: [first],
    })
    restored.save('', 'No remaining chips', false)
    expect(new SessionDrafts(storage).newConversationRefs.size).toBe(0)
    restored.bind(memory())
    expect(restored.newConversationRefs.size).toBe(0)
  })
  it('survives a reload per session and per new-session draft, with the open composer written a moment later', () => {
    vi.useFakeTimers()
    try {
      const storage = memory()
      const page = new SessionDrafts(storage)
      page.save('session-a', '草稿 A：还没发', false)
      page.keep('', '新会话的草稿', false)
      expect(JSON.parse(storage.value!).drafts.map(([id]: [string]) => id)).toEqual(['session-a'])
      vi.advanceTimersByTime(300)
      const reloaded = new SessionDrafts(storage)
      expect(reloaded.read('session-a', true)).toBe('草稿 A：还没发')
      expect(reloaded.read('', true)).toBe('新会话的草稿')
      expect(reloaded.read('session-b', true)).toBe('')
      // Emptied in the composer: gone after the next load too.
      reloaded.keep('', '', false)
      reloaded.flush()
      expect(new SessionDrafts(storage).read('', true)).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })
  it('swaps direct starts by project, preserving ordinary sessions across reload, listing, and sending another start', () => {
    const storage = memory()
    const drafts = new SessionDrafts(storage)
    drafts.save('alpha', 'A session with a matching ID', false)
    drafts.save('', 'First draft', false, 'alpha')
    expect(drafts.switchProject('alpha', 'beta', 'First draft')).toBe('')
    drafts.keep('', 'Second draft', false, 'beta')
    expect(drafts.switchProject('beta', 'gamma', 'Second draft')).toBe('')
    drafts.keep('', 'Third draft', false, 'gamma')
    drafts.flush()
    const again = new SessionDrafts(storage)
    again.retain(new Set(['alpha']))
    expect(again.read('alpha', false)).toBe('A session with a matching ID')
    expect(again.read('', false)).toBe('Third draft')
    expect(again.newWorkspace(false)).toBe('gamma')
    expect(again.parkedProjects()).toEqual(['alpha', 'beta'])
    expect(again.switchProject('gamma', 'alpha', 'Third draft')).toBe('First draft')
    expect(again.newWorkspace(false)).toBe('alpha')
    again.remove('')
    const sent = new SessionDrafts(storage)
    expect(sent.read('', false)).toBe('')
    expect(sent.switchProject('alpha', 'beta', '')).toBe('Second draft')
    expect(sent.newWorkspace(false)).toBe('beta')
    expect(sent.parkedProjects()).toEqual(['gamma'])
    sent.clear()
    expect(new SessionDrafts(storage).parkedProjects()).toEqual([])
  })

  it('keeps the active destination for attachments, private excerpts, references and oversized project swaps', () => {
    const drafts = new SessionDrafts()
    drafts.save('', 'Keep here', false, 'alpha')
    drafts.setAttachmentWorkspace('alpha')
    expect(drafts.switchProject('alpha', 'beta', 'Keep here')).toBe(false)
    drafts.setAttachmentWorkspace(undefined)
    expect(drafts.switchProject('unknown', 'beta', 'Keep here')).toBe(false)
    expect(drafts.switchProject('alpha', 'beta', codeContextQuote('line', 'zh'))).toBe(false)
    expect(drafts.switchProject('alpha', 'beta', conversationToken('33333333-0000-4000-8000-000000000001', 'One'))).toBe(false)
    expect(drafts.switchProject('alpha', 'beta', 'z'.repeat(256_001))).toBe(false)
    expect(drafts.read('', false)).toBe('Keep here')
    expect(drafts.parkedProjects()).toEqual([])
    expect(drafts.switchProject('alpha', 'beta', 'Keep here')).toBe('')
    drafts.keep('', 'beta', false, 'beta')
    expect(drafts.switchProject('beta', 'alpha', 'z'.repeat(256_000))).toBe(false)
    expect(drafts.newWorkspace(false)).toBe('beta')
    expect(drafts.parkedProjects()).toEqual(['alpha'])
  })

  it('removes a deleted session at once, keeps only listed sessions, and forgets everything on clear', () => {
    const storage = memory()
    const page = new SessionDrafts(storage)
    page.save('deleted', 'gone', false)
    page.save('listed', 'kept', false)
    page.save('', 'new', false)
    page.save(PLUGIN_CREATION_DRAFT, 'my plugin', false)
    page.remove('deleted')
    expect(new SessionDrafts(storage).read('deleted', true)).toBe('')
    page.save('elsewhere', 'deleted on another device', false)
    page.retain(new Set(['listed']))
    const reloaded = new SessionDrafts(storage)
    expect(reloaded.read('elsewhere', true)).toBe('')
    expect(reloaded.read('listed', true)).toBe('kept')
    expect(reloaded.read('', true)).toBe('new')
    expect(reloaded.read(PLUGIN_CREATION_DRAFT, true)).toBe('my plugin')
    expect(reloaded.read(PLUGIN_CREATION_DRAFT, false)).toBe('')
    page.clear()
    expect(storage.value).toBeNull()
  })
  it('keeps private text out of a later load that may not see it', () => {
    const storage = memory()
    new SessionDrafts(storage).save('private', 'secret plan', true)
    const narrowed = new SessionDrafts(storage)
    expect(narrowed.read('private', false)).toBe('')
    expect(new SessionDrafts(storage).read('private', true)).toBe('')
  })
  it('falls back to memory when storage throws, and never leaves a stale copy it could not update', () => {
    let stored: string | null = JSON.stringify({ version: 1, drafts: [['a', { text: 'old', private: false, at: 1 }]] })
    let fail = false
    const storage = {
      read: () => {
        if (fail) throw new Error('blocked')
        return stored
      },
      write: (next: string | null) => {
        if (fail && next !== null) throw new Error('quota')
        stored = next
      },
    }
    const page = new SessionDrafts(storage)
    fail = true
    page.save('a', 'new text', false)
    expect(page.read('a', true)).toBe('new text')
    expect(stored).toBeNull()
    const unreadable = new SessionDrafts({
      read: () => {
        throw new Error('private mode')
      },
      write: () => {
        throw new Error('private mode')
      },
    })
    unreadable.save('b', 'memory only', false)
    expect(unreadable.read('b', true)).toBe('memory only')
  })
  it('lets two windows of one device keep each other’s drafts', () => {
    const storage = memory()
    const first = new SessionDrafts(storage),
      second = new SessionDrafts(storage)
    first.save('a', 'from the first window', false)
    second.save('b', 'from the second window', false)
    const reloaded = new SessionDrafts(storage)
    expect(reloaded.read('a', true)).toBe('from the first window')
    expect(reloaded.read('b', true)).toBe('from the second window')
  })
  it('keeps one device per origin, and after sign-out nothing written later brings a draft back', () => {
    vi.useFakeTimers()
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      get length() {
        return values.size
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    try {
      const origin = 'https://mac.local'
      new SessionDrafts(browserDraftStorage(origin, 'dev_old')).save('a', 'old device', false)
      const current = new SessionDrafts(browserDraftStorage(origin, 'dev_new'))
      current.save('a', 'this device', false)
      values.set('latch.pending.other', 'kept')
      const questions = `latch.questions.${origin}.`
      values.set(`${questions}dev_old.task.1`, 'old answer')
      values.set(`${questions}dev_new.task.1`, 'new answer')
      values.set('latch.questions.other.dev_old.task.1', 'untouched')
      forgetStoredDrafts(origin, 'dev_new')
      expect(values.has(`${questions}dev_old.task.1`)).toBe(false)
      expect(values.get(`${questions}dev_new.task.1`)).toBe('new answer')
      const storedDrafts = () => [...values.keys()].filter(key => key.startsWith('latch.drafts.')).sort()
      expect(storedDrafts()).toEqual([draftsKey(origin, 'dev_new')])
      expect(values.get('latch.pending.other')).toBe('kept')
      current.keep('b', 'typed just before', false)
      forgetStoredDrafts(origin)
      expect(values.has(`${questions}dev_new.task.1`)).toBe(false)
      expect(values.get('latch.questions.other.dev_old.task.1')).toBe('untouched')
      vi.advanceTimersByTime(1000)
      current.save('c', 'after sign-out', false)
      expect(storedDrafts()).toEqual([])
      expect(values.get('latch.drafts-forgotten.' + origin)).toEqual(expect.any(String))
      expect(values.get('latch.pending.other')).toBe('kept')
      // Another window signs out: this one, still open, writes nothing on its way out either.
      const other = new SessionDrafts(browserDraftStorage(origin, 'dev_new'))
      other.keep('d', 'typed in the other window', false)
      values.set('latch.drafts-forgotten.' + origin, 'signed out elsewhere')
      other.flush()
      expect(values.has(draftsKey(origin, 'dev_new'))).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

describe('two Hosts on one page', () => {
  it('keeps their drafts apart: forgetting devices or signing out of one leaves the other', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('location', { origin: 'latch://app' })
    vi.stubGlobal('localStorage', {
      get length() {
        return values.size
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })
    try {
      const hostId = 'b'.repeat(52)
      const own = storageScope(fakeHostApi())
      const other = storageScope(fakeHostApi(hostId))
      const ownDrafts = new SessionDrafts(browserDraftStorage(own, 'dev_own'))
      const otherDrafts = new SessionDrafts(browserDraftStorage(other, 'dev_other'))
      new SessionDrafts(browserDraftStorage(own, 'dev_replaced')).save('a', 'replaced device', false)
      ownDrafts.save('a', 'for this Mac', false)
      otherDrafts.save('a', 'for the other computer', false)
      const stored = (scope: string, deviceId: string) => new SessionDrafts(browserDraftStorage(scope, deviceId)).read('a', true)

      forgetStoredDrafts(own, 'dev_own')
      expect(values.has(draftsKey(own, 'dev_replaced'))).toBe(false)
      expect(stored(own, 'dev_own')).toBe('for this Mac')
      expect(stored(other, 'dev_other')).toBe('for the other computer')
      forgetStoredDrafts(other, 'dev_other')
      expect(stored(own, 'dev_own')).toBe('for this Mac')

      // Signed out of the other computer: its open drafts write no more, this Mac's still do.
      forgetStoredDrafts(other)
      otherDrafts.save('a', 'after sign-out', false)
      expect(values.has(draftsKey(other, 'dev_other'))).toBe(false)
      ownDrafts.save('a', 'edited afterwards', false)
      expect(stored(own, 'dev_own')).toBe('edited afterwards')

      // A removed computer's records go whichever way their key holds its scope; this Mac's stay.
      forgetStoredDrafts(other, 'dev_other')
      const mark = projectReadingKey(other, 'dev_other', hostId, 'project')
      const ownMark = projectReadingKey(own, 'dev_own', 'a'.repeat(52), 'project')
      expect(saveProjectReadingMark(other, 'dev_other', mark, 0)).toBe(true)
      expect(saveProjectReadingMark(own, 'dev_own', ownMark, 0)).toBe(true)
      purgeHostStorage(new Set([hostId]))
      expect(values.has(mark)).toBe(true)
      purgeHostStorage(new Set())
      expect(values.has(mark)).toBe(false)
      expect(values.has(ownMark)).toBe(true)
      expect(stored(own, 'dev_own')).toBe('edited afterwards')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('which listing may drop a draft', () => {
  const drafts = () => {
    const page = new SessionDrafts()
    for (const id of ['kept', 'archived', 'deleted', '']) page.save(id, `text of ${id || 'new'}`, false)
    return page
  }
  const prune = (page: SessionDrafts, snapshot: Parameters<typeof listedSessions>[0], seesAll = true) => {
    const listed = listedSessions(snapshot, seesAll)
    if (listed) page.retain(listed)
  }
  it('keeps every draft when the Host could not list every Harness', () => {
    const page = drafts()
    prune(page, { tasks: [{ id: 'kept' }] })
    expect(page.read('deleted', true)).toBe('text of deleted')
    expect(page.read('archived', true)).toBe('text of archived')
  })
  it('keeps an archived session, which a whole listing still has', () => {
    const page = drafts()
    prune(page, { tasks: [{ id: 'kept' }, { id: 'archived', archived: true } as { id: string }], tasksComplete: true })
    expect(page.read('archived', true)).toBe('text of archived')
  })
  it('keeps a session hidden from this device by scope or privacy', () => {
    const page = drafts()
    prune(page, { tasks: [{ id: 'kept' }], tasksComplete: true }, false)
    expect(page.read('deleted', true)).toBe('text of deleted')
  })
  it('drops a really deleted session, and only it, from a whole listing this device sees in full', () => {
    const page = drafts()
    prune(page, { tasks: [{ id: 'kept' }, { id: 'archived' }], tasksComplete: true })
    expect(page.read('deleted', true)).toBe('')
    expect(page.read('kept', true)).toBe('text of kept')
    expect(page.read('', true)).toBe('text of new')
  })
})

describe('what a stored draft may hold', () => {
  const memory = () => {
    let value: string | null = null
    return {
      read: () => value,
      write: (next: string | null) => {
        value = next
      },
      get value() {
        return value
      },
    }
  }
  it('drops a draft not edited for 14 days at the next load', () => {
    vi.useFakeTimers()
    try {
      const storage = memory()
      new SessionDrafts(storage).save('old', 'written long ago', false)
      vi.advanceTimersByTime(DRAFT_EXPIRY_MS + 60_000)
      new SessionDrafts(storage).save('new', 'written today', false)
      const later = new SessionDrafts(storage)
      expect(later.read('old', true)).toBe('')
      expect(later.read('new', true)).toBe('written today')
    } finally {
      vi.useRealTimers()
    }
  })
  it('retains the chosen workspace with a new draft and never borrows a different session’s destination', () => {
    const storage = memory()
    const edits = new SessionDrafts(storage)
    edits.setAttachmentWorkspace('tray')
    expect(edits.newWorkspace(false)).toBe('tray')
    edits.keep('', 'current', false, 'my-project')
    expect(edits.newWorkspace(false)).toBe('my-project')
    edits.keep('', '', false)
    expect(edits.newWorkspace(false)).toBe('tray')
    edits.setAttachmentWorkspace(undefined)
    expect(edits.newWorkspace(false)).toBeUndefined()
    edits.keep('', 'current', false, 'my-project')
    edits.flush()
    expect(new SessionDrafts(storage).newWorkspace(false)).toBe('my-project')
    edits.save('a-session', 'private session', true, 'not-this-one')
    expect(new SessionDrafts(storage).newWorkspace(false)).toBe('my-project')
    edits.save('', 'a private excerpt', true, 'private-project')
    const recovered = new SessionDrafts(storage)
    expect(recovered.newWorkspace(false)).toBeUndefined()
    expect(recovered.newWorkspace(true)).toBe('private-project')
    edits.save('', 'moved', false, '../not-an-id')
    expect(new SessionDrafts(storage).newWorkspace(true)).toBeNull()
    edits.save('', 'old draft', false)
    expect(new SessionDrafts(storage).newWorkspace(true)).toBeNull()
    edits.remove('')
    expect(new SessionDrafts(storage).newWorkspace(true)).toBeUndefined()
  })
  it('keeps a project file excerpt only for a device that may see every kind of data', () => {
    const storage = memory()
    const excerpt = '[引用 app.ts · 选中内容]\n> const x = 1\n（引用时文件：12 bytes，更新于 2026-11-12T00:00:00.000Z）\n'
    expect(holdsExcerpt(excerpt)).toBe(true)
    expect(holdsExcerpt('普通的文字 [引用 不算]')).toBe(false)
    new SessionDrafts(storage).save('session', excerpt, false)
    expect(new SessionDrafts(storage).read('session', false)).toBe('')
    new SessionDrafts(storage).save('session', excerpt, false)
    expect(new SessionDrafts(storage).read('session', true)).toBe(excerpt)
  })
  it('never stores an excerpt written after the scope narrowed, though the text stays on screen', () => {
    const storage = memory()
    const page = new SessionDrafts(storage)
    const excerpt = '[引用 app.ts · 选中内容]\n> const x = 1\n（引用时文件：12 bytes，更新于 2026-11-12T00:00:00.000Z）\n'
    page.allowPrivate(false)
    page.save('session', excerpt, false)
    page.keep('other', excerpt + ' more', false)
    page.flush()
    expect(storage.value).toBeNull()
    expect(page.read('session', false)).toBe('')
  })
  it('keeps text holding a credential in memory only, without a word', () => {
    const storage = memory()
    const page = new SessionDrafts(storage)
    const secret = 'use sk-' + 'proj-' + 'a'.repeat(28) + ' for this'
    page.save('session', secret, false)
    page.save('plain', 'nothing secret', false)
    expect(page.read('session', true)).toBe(secret)
    expect(storage.value).not.toContain('sk-proj')
    expect(new SessionDrafts(storage).read('session', true)).toBe('')
    expect(new SessionDrafts(storage).read('plain', true)).toBe('nothing secret')
    page.save('carrier', 'open https://me:pw@example.test/ then', false)
    expect(new SessionDrafts(storage).read('carrier', true)).toBe('')
  })
})
