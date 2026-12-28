import { codeContextStart, looksSecret } from '@latch-code/protocol'
import { forgetSlashHistory } from './slashHistory.ts'
import { forgetAgentCreations } from './agentCreation.ts'
import { storageDeviceCurrent } from './deviceStorageScope.ts'
import { bindProjectRequests } from './projectRequestStorage.ts'
import { bindPrivateQuestionDrafts } from './privateQuestionDrafts.ts'
import { forgetProjectReadingMarks } from './projectReadingMarks.ts'
import { forgetRoomDrafts } from './roomDrafts.ts'
import { conversationIdsIn, isConversationRefIds } from './conversationReferences.ts'

interface Draft {
  text: string
  conversationRefIds?: string[]
  workspaceId?: string
  private: boolean
  /** When it was last written, so the oldest goes first when there are too many. */
  at: number
}
const MAX_DRAFTS = 20
const MAX_CHARACTERS = 256_000
const WRITE_DELAY_MS = 300
const KEY_PREFIX = 'latch.drafts.'
/** A draft not edited for this long is dropped at the next load. */
// The ordinary new draft keeps its legacy empty-string key. A non-string key cannot collide with a Harness session ID.
export const PLUGIN_CREATION_DRAFT = null
// A parked new draft uses a structured key, distinct even from a Harness session named after the project.
interface ProjectSlot {
  project: string
}
type DraftId = string | null | ProjectSlot
function projectSlot(drafts: ReadonlyMap<DraftId, Draft>, project: string): ProjectSlot {
  for (const id of drafts.keys()) if (id && typeof id === 'object' && id.project === project) return id
  return { project }
}

export const DRAFT_EXPIRY_MS = 14 * 24 * 60 * 60_000
/** Set on sign-out; a window that saw another value stops writing, so its next `pagehide` cannot bring drafts back. */
const forgottenKey = (origin: string): string => `latch.drafts-forgotten.${origin}`

export const AGENT_ANSWER_HEADING = '我的 Agent 回答：'
const agentAnswerBlock = /(?:^|\n\n|\n)我的 Agent 回答：\n>(?: [^\n]*)?(?:\n>(?: [^\n]*)?)*/gu

/** File quote metadata is part of the saved draft format in every locale. */
export function hasFileQuoteStamp(text: string): boolean {
  return /^（引用时文件：\d+ bytes，更新于 .+）$/mu.test(text)
}

/** Project excerpts and private Agent answers can only be restored with the data scope `all`. */
export function holdsExcerpt(text: string): boolean {
  const answer = AGENT_ANSWER_HEADING + '\n> '
  return (
    text.startsWith(answer)
    || text.includes('\n' + answer)
    || text.includes('[inspect_code_session ')
    || codeContextStart(text) !== undefined
    || /^\[引用 [^\n]+\]\n> /mu.test(text)
    || hasFileQuoteStamp(text)
  )
}

export function removeAgentAnswers(text: string): string {
  const codeContext = codeContextStart(text)
  const plain = codeContext === undefined ? text : text.slice(0, codeContext).trimEnd()
  return plain.replace(agentAnswerBlock, '').replace(/\[inspect_code_session [^\n\]]*\]?/gu, '')
}

/**
 * The sessions a listing proves still exist, or undefined when it proves nothing: the Host could not list every Harness,
 * or this device does not see every session (scope or privacy hides some). Archived sessions are listed, so they keep
 * their drafts; a failed or partial listing never drops one.
 */
export function listedSessions(
  snapshot: { tasks: ReadonlyArray<{ id: string }>; tasksComplete?: true },
  seesAll: boolean,
): ReadonlySet<string> | undefined {
  if (snapshot.tasksComplete !== true || !seesAll) return undefined
  return new Set(snapshot.tasks.map(task => task.id))
}

/** Where one device's drafts are kept between page loads. Every call may throw (private mode, full or blocked storage). */
export interface DraftStorage {
  read(): string | null
  write(value: string | null): void
  /** The sign-out marker shared by every window of this origin; null when none was ever set. */
  marker?(): string | null
  /** Counts this window's own sign-outs from this storage's Host. */
  epoch?(): number
}

/** This origin's browser storage key for a device's drafts; the desktop shell's pages use the same storage. */
export const draftsKey = (origin: string, deviceId: string): string => `${KEY_PREFIX}${origin}.${deviceId}`

export function browserDraftStorage(origin: string, deviceId: string): DraftStorage {
  const key = draftsKey(origin, deviceId)
  return {
    epoch: () => forgotten.get(origin) ?? 0,
    marker: () => localStorage.getItem(forgottenKey(origin)),
    read: () => (storageDeviceCurrent(origin, deviceId) ? localStorage.getItem(key) : null),
    write: value => {
      if (!storageDeviceCurrent(origin, deviceId)) throw new Error('Draft storage belongs to another device')
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    },
  }
}

/** Per Host, bumped when every device's drafts are forgotten, so that a write already scheduled cannot bring them back. */
const forgotten = new Map<string, number>()

/**
 * Removes the stored drafts of every device on this origin except `keep`: a device that was removed, signed out or
 * replaced leaves nothing another one could open. Without `keep` (signed out), no draft bound before writes again.
 * Storage that throws has nothing to remove.
 */
export function forgetStoredDrafts(origin: string, keep?: string): void {
  forgetSlashHistory(origin, keep)
  forgetAgentCreations(origin, keep)
  forgetProjectReadingMarks(origin, keep)
  forgetRoomDrafts(origin, keep)
  if (!keep) {
    bindProjectRequests(origin)
    bindPrivateQuestionDrafts(origin)
  }
  if (keep === undefined) forgotten.set(origin, (forgotten.get(origin) ?? 0) + 1)
  try {
    if (keep === undefined) localStorage.setItem(forgottenKey(origin), `${Date.now()}.${Math.random().toString(36).slice(2)}`)
  } catch {
    /* A window that cannot write the marker cannot write drafts either. */
  }
  try {
    const prefix = `${KEY_PREFIX}${origin}.`
    const questions = `latch.questions.${origin}.`
    const stale: string[] = []
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (key?.startsWith(prefix) && (keep === undefined || key !== draftsKey(origin, keep))) stale.push(key)
      if (key?.startsWith(questions) && (keep === undefined || !key.startsWith(`${questions}${keep}.`))) stale.push(key)
    }
    for (const key of stale) localStorage.removeItem(key)
  } catch {
    /* Nothing was stored. */
  }
  try {
    const prefixes = [`latch.board.proposals.${origin}.`, `latch.agent-mentions.${origin}.`, `latch.room-create.${origin}.`]
    const stale: string[] = []
    for (let index = 0; index < sessionStorage.length; index++) {
      const key = sessionStorage.key(index)
      if (key && prefixes.some(prefix => key.startsWith(prefix) && key !== `${prefix}${keep ?? ''}`)) stale.push(key)
    }
    for (const key of stale) sessionStorage.removeItem(key)
  } catch {
    /* Nothing was stored. */
  }
}

export function forgetRoomCreate(origin: string, deviceId: string): void {
  try {
    sessionStorage.removeItem(`latch.room-create.${origin}.${deviceId}`)
  } catch {
    // Session storage may be disabled.
  }
}

function validWorkspace(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/u.test(id)
}

function draftWorkspace(id: DraftId, workspaceId: unknown) {
  return id === '' && validWorkspace(workspaceId) ? { workspaceId } : {}
}

function parse(value: string | null): Map<DraftId, Draft> {
  const drafts = new Map<DraftId, Draft>()
  if (value === null) return drafts
  try {
    const stored: unknown = JSON.parse(value)
    if (typeof stored !== 'object' || stored === null || (stored as { version?: unknown }).version !== 1) return drafts
    const entries = (stored as { drafts?: unknown }).drafts
    if (!Array.isArray(entries)) return drafts
    for (const entry of entries.slice(0, MAX_DRAFTS)) {
      if (!Array.isArray(entry) || entry.length !== 2) continue
      const key: unknown = entry[0]
      let id: DraftId
      if (key === PLUGIN_CREATION_DRAFT || (typeof key === 'string' && key.length <= 256)) id = key
      else if (key && typeof key === 'object' && 'project' in key && validWorkspace(key.project)) id = projectSlot(drafts, key.project)
      else continue
      const draft = entry[1] as Record<string, unknown> | null
      if (
        typeof draft !== 'object'
        || draft === null
        || typeof draft.text !== 'string'
        || !draft.text
        || draft.text.length > MAX_CHARACTERS
        || typeof draft.private !== 'boolean'
        || typeof draft.at !== 'number'
        || draft.at < Date.now() - DRAFT_EXPIRY_MS
      )
        continue
      const selected = id === '' && isConversationRefIds(draft.conversationRefIds) ? new Set(draft.conversationRefIds) : undefined
      // Only a plain new draft may be parked. Excerpts and references remain tied to their original input.
      if (id && typeof id === 'object' && (draft.private || holdsExcerpt(draft.text) || conversationIdsIn(draft.text).length)) continue
      const refs = selected && conversationIdsIn(draft.text).filter(id => selected.has(id))
      drafts.set(id, {
        text: draft.text,
        ...draftWorkspace(id, draft.workspaceId),
        private: id === PLUGIN_CREATION_DRAFT || draft.private || holdsExcerpt(draft.text),
        at: draft.at,
        ...(refs?.length ? { conversationRefIds: refs } : {}),
      })
    }
  } catch {
    /* Unreadable: nothing was kept. */
  }
  return drafts
}

/** Oldest first, within the limits; what does not fit is dropped from the oldest. */
function bounded(drafts: Map<DraftId, Draft>): Array<[DraftId, Draft]> {
  const sorted = [...drafts].sort((a, b) => a[1].at - b[1].at)
  let characters = sorted.reduce((sum, [, draft]) => sum + draft.text.length, 0)
  while (sorted.length > MAX_DRAFTS || characters > MAX_CHARACTERS) characters -= sorted.shift()![1].text.length
  return sorted
}

/**
 * Unsent text, isolated by globally unique session ID (`''` is the new-session draft). Kept in memory and, when storage
 * is given and works, in this device's browser storage, so it survives a reload or restart. New drafts also keep the
 * project ID and the IDs of selected conversation chips. Attachments and file references stay in memory. Each window writes only the drafts it
 * changed, so one window does not undo another's.
 */
export class SessionDrafts {
  private readonly drafts = new Map<DraftId, Draft>()
  /** Kept for Undo until the start settles. Only IDs still in the ordinary new draft go to disk. */
  readonly newConversationRefs = new Set<string>()
  private characters = 0
  /** The open composer's text, kept for the next page load but not offered by `read`: the composer holds it. */
  private live: { id: DraftId; draft: Draft | null } | null = null
  /** Attachment trays are memory-only. Their destination is kept even without text. */
  private attachmentWorkspace: string | undefined
  /** Changes since the last write: a draft, or null for one removed. */
  private readonly changed = new Map<DraftId, Draft | null>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private storage: DraftStorage | undefined
  private mounted = true
  private epoch = 0
  /** The sign-out marker when storage was read; another value means a window signed out since. */
  private seenMarker: string | null = null
  /** Whether this device may see every kind of data now; below that, private text (and excerpts) is never stored. */
  private seesAll = true

  constructor(storage?: DraftStorage) {
    this.bind(storage)
  }

  /** Reads `storage` afresh, replacing what is in memory. Storage that throws is left alone: drafts stay in memory. */
  bind(storage: DraftStorage | undefined): void {
    this.cancelWrite()
    this.newConversationRefs.clear()
    this.drafts.clear()
    this.changed.clear()
    this.characters = 0
    this.live = null
    this.attachmentWorkspace = undefined
    this.storage = storage
    this.epoch = storage?.epoch?.() ?? 0
    if (!storage) return
    let stored: Map<DraftId, Draft>
    try {
      this.seenMarker = storage.marker?.() ?? null
      stored = parse(storage.read())
    } catch {
      this.storage = undefined
      return
    }
    for (const [id, draft] of bounded(stored)) {
      for (const ref of draft.conversationRefIds ?? []) this.newConversationRefs.add(ref)
      this.drafts.set(id, draft)
      this.characters += draft.text.length
    }
  }

  private selectedReferences(id: DraftId, text: string) {
    if (id !== '' || !this.newConversationRefs.size) return {}
    const refs = conversationIdsIn(text).filter(ref => this.newConversationRefs.has(ref))
    return refs.length ? { conversationRefIds: refs } : {}
  }

  setAttachmentWorkspace(workspaceId: string | undefined) {
    this.attachmentWorkspace = workspaceId
  }

  /** Older drafts have no destination (null). A missing draft leaves the choice entirely open. */
  newWorkspace(allowPrivate: boolean): string | null | undefined {
    const draft = this.live?.id === '' ? this.live.draft : this.drafts.get('')
    if (draft && (allowPrivate || !draft.private)) return draft.workspaceId ?? this.attachmentWorkspace ?? null
    return this.attachmentWorkspace
  }

  parkedProjects(): string[] {
    const projects: string[] = []
    for (const id of this.drafts.keys()) if (id && typeof id === 'object') projects.push(id.project)
    return projects
  }

  // Exchange only the text of ordinary starts. Keep the active draft at the legacy key and persist the swap in one write.
  switchProject(current: string, next: string, text: string): string | false {
    const active = this.live?.id === '' ? this.live.draft : this.drafts.get('')
    if (
      !validWorkspace(next)
      || (text && (!validWorkspace(current) || current === next || this.drafts.has(projectSlot(this.drafts, current))))
      || this.attachmentWorkspace
      || active?.private
      || (active?.workspaceId && active.workspaceId !== current)
      || holdsExcerpt(text)
      || conversationIdsIn(text).length
    )
      return false
    const destination = projectSlot(this.drafts, next)
    const restored = this.drafts.get(destination)?.text ?? ''
    if (text.length + restored.length > MAX_CHARACTERS) return false
    if (restored) {
      this.drop(destination)
      this.note(destination, null, false)
    }
    this.drop('')
    if (this.live?.id === '') this.live = null
    this.newConversationRefs.clear()
    if (text) this.store({ project: current }, text, false, undefined, false)
    this.store('', restored, false, next, false)
    this.flush()
    return restored
  }

  save(id: DraftId, text: string, isPrivate: boolean, workspaceId?: string): boolean {
    return this.store(id, text, isPrivate, workspaceId, true)
  }

  private store(id: DraftId, text: string, isPrivate: boolean, workspaceId: string | undefined, now: boolean): boolean {
    if (text.length > MAX_CHARACTERS) return false
    isPrivate ||= id === PLUGIN_CREATION_DRAFT || holdsExcerpt(text)
    this.drop(id)
    if (this.live?.id === id) this.live = null
    if (!text) {
      this.note(id, null, now)
      return true
    }
    while (this.drafts.size >= MAX_DRAFTS || this.characters + text.length > MAX_CHARACTERS) {
      const oldest = this.drafts.keys().next().value
      if (oldest === undefined) break
      this.drop(oldest)
      this.note(oldest, null, now)
    }
    const draft = { text, ...draftWorkspace(id, workspaceId), private: isPrivate, at: Date.now() }
    this.drafts.set(id, draft)
    this.characters += text.length
    this.note(id, draft, now)
    return true
  }

  read(id: DraftId, allowPrivate: boolean): string {
    const draft = this.drafts.get(id)
    if (!draft) return ''
    if (draft.private && !allowPrivate) {
      this.remove(id)
      return ''
    }
    this.drafts.delete(id)
    this.drafts.set(id, draft)
    return draft.text
  }

  /**
   * What `read` would offer, changing nothing: neither the order in which drafts give way to the limits, nor storage. For
   * what a render or a selector looks at, which can run on every keystroke.
   */
  peek(id: DraftId, allowPrivate: boolean): string {
    const draft = this.drafts.get(id)
    return draft && (allowPrivate || !draft.private) ? draft.text : ''
  }

  /**
   * The open composer's text for `id`, written to storage a moment later. `read` does not offer it: until the composer
   * switches away, it is the composer's.
   */
  keep(id: DraftId, text: string, isPrivate: boolean, workspaceId?: string): void {
    if (text.length > MAX_CHARACTERS) return
    const draft = text
      ? {
          text,
          ...draftWorkspace(id, workspaceId),
          private: id === PLUGIN_CREATION_DRAFT || isPrivate || holdsExcerpt(text),
          at: Date.now(),
        }
      : null
    if (this.live?.id !== undefined && this.live.id !== id && !this.drafts.has(this.live.id)) this.note(this.live.id, null, false)
    this.live = { id, draft }
    this.note(id, draft, false)
  }

  remove(id: DraftId): void {
    this.drop(id)
    if (this.live?.id === id) this.live = null
    this.note(id, null)
  }

  /** Removes every draft not for one of `ids` (or the new-session draft): sessions that are gone. */
  retain(ids: ReadonlySet<string>): void {
    for (const id of [...this.drafts.keys()]) if (id && typeof id === 'string' && !ids.has(id)) this.remove(id)
    if (this.live?.id && typeof this.live.id === 'string' && !ids.has(this.live.id)) this.remove(this.live.id)
  }

  clearPrivate(): void {
    for (const [id, draft] of this.drafts) if (draft.private) this.remove(id)
    if (this.live?.draft?.private) this.remove(this.live.id)
  }

  /** Forgets every draft of this device, here and in storage, at once. */
  clear(): void {
    this.newConversationRefs.clear()
    this.drafts.clear()
    this.characters = 0
    this.live = null
    this.attachmentWorkspace = undefined
    this.changed.clear()
    this.cancelWrite()
    this.write(() => null)
  }

  /** The device's scope now: checked at every write, so a draft written after the scope narrowed is not stored. */
  allowPrivate(seesAll: boolean): void {
    this.seesAll = seesAll
  }

  /** React can replay mount effects. Resume the original binding without resetting its sign-out marker or epoch. */
  setMounted(mounted: boolean): void {
    this.mounted = mounted
    if (!mounted) {
      this.cancelWrite()
      this.changed.clear()
    }
  }

  /** Writes what changed now, for a page that is going away. */
  flush(): void {
    this.cancelWrite()
    if (!this.changed.size) return
    const changes = new Map(this.changed)
    this.changed.clear()
    this.write(current => {
      const next = parse(current)
      for (const [key, draft] of changes) {
        const id = key && typeof key === 'object' ? projectSlot(next, key.project) : key
        if (draft) next.set(id, { ...draft, ...this.selectedReferences(id, draft.text) })
        else next.delete(id)
      }
      const kept = bounded(next)
      return kept.length ? JSON.stringify({ version: 1, drafts: kept }) : null
    })
  }

  private drop(id: DraftId): void {
    const previous = this.drafts.get(id)
    if (previous) this.characters -= previous.text.length
    this.drafts.delete(id)
  }

  private note(id: DraftId, draft: Draft | null, now = true): void {
    if (!this.mounted || !this.storage) return
    // Text holding a credential stays in memory only, as does private text (an excerpt) below the data scope `all`:
    // storage gets its removal instead.
    this.changed.set(id, draft && (looksSecret(draft.text) || (draft.private && !this.seesAll)) ? null : draft)
    if (now) this.flush()
    else if (this.timer === undefined)
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, WRITE_DELAY_MS)
  }

  private cancelWrite(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  /** Storage that throws leaves the drafts in memory only, and tries to leave nothing stale behind. */
  private write(next: (current: string | null) => string | null): void {
    const storage = this.storage
    if (!this.mounted || !storage) return
    try {
      if (this.epoch !== (storage.epoch?.() ?? 0) || (storage.marker?.() ?? null) !== this.seenMarker) {
        this.storage = undefined
        return
      }
      storage.write(next(storage.read()))
    } catch {
      this.storage = undefined
      try {
        storage.write(null)
      } catch {
        /* Nothing more can be done; what memory holds still works. */
      }
    }
  }
}
