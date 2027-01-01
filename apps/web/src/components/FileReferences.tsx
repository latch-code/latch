import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { Toast } from '@latch-code/ui'
import { useRunEnd } from '../hooks/useRunEnd.ts'
import { FileOpenContext } from '../preview/fileContext.ts'
import { drawableMedia, mediaTypeOf } from '../preview/fileImages.ts'
import { isImageLoaded, peekFileMediaThumb, resolveFileMediaCached } from '../preview/mediaCache.ts'
import { resolvedFolder } from '../preview/treeFiles.ts'
import type { HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { registerAuthorityHandler } from '../core/authorityRegistry.ts'
import type { FileKind, FileMention, Message, TaskDetail } from '@latch-code/protocol'
import { FILE_COPY } from '../core/securityCopy.ts'
import { codePathCandidate, referenceName, withoutPosition } from '../fileReference.ts'
import { MediaPreview } from './MediaPreview.tsx'
import { shellFiles, type FileKnownResult } from '../core/shell.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { argumentView } from '../format.ts'
import { toolKind } from '../icons.tsx'

// Replies share one batch lookup for explicit path links, inline code and tool targets.

/** What one question to main carries: what one resolve request takes. */
const BATCH = 64
/** References one session's view keeps track of; past that the oldest answer nobody shows makes room. */
const TRACKED_LIMIT = 512
/** How long the view gathers references before it asks again. */
const GATHER_MS = 120
/**
 * A view's first references are all asked for in the commit that draws them: one turn of the event loop gathers them, so
 * a session just opened turns its paths into chips a frame or two after it is drawn, not a visible moment later.
 */
const FIRST_GATHER_MS = 0
const BUSY_RETRY_MS = 500
const BUSY_RETRIES = 5

export const ReplySettled = createContext(true)
type FolderAnswer = { kind: 'folder'; directory?: FileMention }
type PathAnswer = 'file' | 'unavailable' | FolderAnswer
type KnownResult = FileKnownResult & { folders?: Map<string, FolderAnswer> }
type Known = (sessionId: string, paths: string[], rootId?: string) => Promise<KnownResult>

async function askKnown(api: HostApi, sessionId: string, paths: string[], rootId?: string): Promise<KnownResult> {
  const uniqueClean = [...new Set(paths.map(path => withoutPosition(path) || path))]
  const result = await api<{ files: Array<{ input: string; status: string; directory?: unknown }> }>(
    `tasks/${encodeURIComponent(sessionId)}/files/resolve`,
    {
      method: 'POST',
      body: { paths: uniqueClean, ...(rootId ? { rootId } : {}) },
    },
  )
  const byClean = new Map(result.files.map(entry => [entry.input, entry]))
  const folders = new Map<string, FolderAnswer>()
  const known: string[] = []
  for (const original of paths) {
    const entry = byClean.get(withoutPosition(original) || original)
    if (!entry) continue
    if (entry.status === 'ok') {
      known.push(original)
    } else if (entry.status === 'folder') {
      const directory = resolvedFolder(entry.directory)
      folders.set(original, { kind: 'folder', ...(directory ? { directory } : {}) })
    }
  }
  return { status: 'ok', known, folders }
}

/** One question per Host, so a session's kept answers find the one they were asked with again. */
const knownByApi = new WeakMap<HostApi, Known>()
function apiKnown(api: HostApi): Known {
  let known = knownByApi.get(api)
  if (!known) {
    known = (sessionId, paths, rootId) => askKnown(api, sessionId, paths, rootId)
    knownByApi.set(api, known)
  }
  return known
}

/** The answers for one session: which references are files, asked in batches. */
export class KnownFiles {
  private readonly answers = new Map<string, PathAnswer>()
  private readonly queued = new Set<string>()
  private readonly asking = new Set<string>()
  /** References whose question did not get through. They have no answer: wanted again, they are asked again. */
  private readonly unanswered = new Set<string>()
  private readonly listeners = new Set<() => void>()
  private readonly pathListeners = new Map<string, Set<() => void>>()
  private readonly pathVersions = new Map<string, number>()
  private readonly waiting = new Set<{ paths: readonly string[]; done: () => void }>()
  private timer: ReturnType<typeof setTimeout> | undefined
  /** When the last question was sent: references wanted soon after it gather for the next one. */
  private askedAt = -Infinity
  private busy = 0
  private closed = false
  version = 0

  constructor(
    private readonly sessionId: string,
    private readonly known: Known,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribePaths(keys: readonly string[], listener: () => void): () => void {
    for (const key of keys) {
      let set = this.pathListeners.get(key)
      if (!set) {
        set = new Set()
        this.pathListeners.set(key, set)
      }
      set.add(listener)
    }
    return () => {
      for (const key of keys) {
        const set = this.pathListeners.get(key)
        if (!set) continue
        set.delete(listener)
        if (set.size === 0) this.pathListeners.delete(key)
      }
    }
  }

  pathsRevision(keys: readonly string[]): number {
    let sum = 0
    for (const key of keys) sum += this.pathVersions.get(key) ?? 0
    return sum
  }

  private notifyKeys(changedKeys: readonly string[]): void {
    this.version++
    for (const key of changedKeys) this.pathVersions.set(key, (this.pathVersions.get(key) ?? 0) + 1)
    if (this.listeners.size > 0) for (const listener of this.listeners) listener()
    const notified = new Set<() => void>()
    for (const key of changedKeys) {
      const set = this.pathListeners.get(key)
      if (!set) continue
      for (const listener of set) {
        if (notified.has(listener)) continue
        notified.add(listener)
        listener()
      }
    }
  }

  answer(path: string, rootId?: string): PathAnswer | undefined {
    return this.answers.get(rootId ? `${rootId}\0${path}` : path)
  }

  isFile(path: string, rootId?: string): boolean {
    return this.answer(path, rootId) === 'file'
  }

  /** Follow the reference the person pressed, even if the directory was replaced since the reply was displayed. */
  async refreshFolder(path: string, rootId?: string): Promise<PathAnswer | undefined> {
    const result = await this.known(this.sessionId, [path], rootId).catch(() => undefined)
    if (this.closed) return undefined
    if (result?.status !== 'ok') return 'unavailable'
    const answer = result.folders?.get(path) ?? (result.known.includes(path) ? 'file' : 'unavailable')
    const key = rootId ? `${rootId}\0${path}` : path
    this.answers.set(key, answer)
    this.notifyKeys([key])
    return answer
  }

  /** Asks about a reference once, with the others gathered at the same time. */
  want(path: string, rootId?: string): void {
    path = rootId ? `${rootId}\0${path}` : path
    if (this.closed || this.answers.has(path) || this.asking.has(path) || this.queued.has(path)) return
    if (this.answers.size + this.asking.size + this.queued.size >= TRACKED_LIMIT && !this.forgetOldest()) return
    this.unanswered.delete(path)
    this.queued.add(path)
    this.schedule(this.asking.size === 0 && performance.now() - this.askedAt >= GATHER_MS ? FIRST_GATHER_MS : GATHER_MS)
  }

  private forgetOldest(): boolean {
    for (const key of this.answers.keys()) {
      if (this.pathListeners.has(key)) continue
      this.answers.delete(key)
      this.pathVersions.delete(key)
      this.queued.delete(key)
      return true
    }
    return false
  }

  /** Asks about `paths` in this very task: a timer would wait for the render that the answer is to be ready for. */
  wantNow(paths: readonly string[]): void {
    for (const path of paths) this.want(path)
    if (this.queued.size === 0 || this.asking.size > 0 || this.busy > 0) return
    clearTimeout(this.timer)
    this.timer = undefined
    void this.ask()
  }

  /** After a turn the same name may be a file, a directory or gone. Older desktop shells only recognise files. */
  recheck(includeFiles = false): void {
    for (const [path, answer] of this.answers) if ((includeFiles || answer !== 'file') && !this.asking.has(path)) this.queued.add(path)
    for (const path of this.unanswered) if (!this.asking.has(path)) this.queued.add(path)
    this.unanswered.clear()
    if (this.queued.size > 0) this.schedule(GATHER_MS)
  }

  private open(path: string): boolean {
    return !this.closed && (this.queued.has(path) || this.asking.has(path))
  }

  /** Resolves once none of `paths` is waiting for the Host, answered or not. */
  whenAsked(paths: readonly string[]): Promise<void> {
    if (!paths.some(path => this.open(path))) return Promise.resolve()
    return new Promise(done => this.waiting.add({ paths, done }))
  }

  private wake(): void {
    for (const entry of this.waiting) {
      if (entry.paths.some(path => this.open(path))) continue
      this.waiting.delete(entry)
      entry.done()
    }
  }

  close(): void {
    this.closed = true
    this.wake()
    clearTimeout(this.timer)
    this.listeners.clear()
    this.pathListeners.clear()
  }

  /** A view on screen is drawing from these answers. */
  watched(): boolean {
    return this.listeners.size > 0 || this.pathListeners.size > 0
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined || this.closed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.ask()
    }, delay)
  }

  private async ask(): Promise<void> {
    this.askedAt = performance.now()
    const first = [...this.queued][0] ?? ''
    const rootId = first.includes('\0') ? first.slice(0, first.indexOf('\0')) : undefined
    const batch = [...this.queued].filter(path => (rootId ? path.startsWith(`${rootId}\0`) : !path.includes('\0'))).slice(0, BATCH)
    const paths = batch.map(path => (rootId ? path.slice(rootId.length + 1) : path))
    for (const path of batch) {
      this.queued.delete(path)
      this.asking.add(path)
    }
    const result = await this.known(this.sessionId, paths, rootId).catch((): KnownResult => ({
      status: 'failed',
      code: 'shell-failed',
    }))
    for (const path of batch) this.asking.delete(path)
    if (this.closed) return
    if (result.status === 'busy' && this.busy < BUSY_RETRIES) {
      this.busy++
      for (const path of batch) this.queued.add(path)
      this.schedule(BUSY_RETRY_MS)
      return
    }
    this.busy = 0
    // A question that failed on the way (no connection, too many requests, a busy main process) says nothing about its
    // references. Recorded as not files, a session read ahead at such a moment would open without its path chips.
    if (result.status === 'failed' || result.status === 'busy') {
      if (this.unanswered.size + batch.length > TRACKED_LIMIT) this.unanswered.clear()
      for (const path of batch) this.unanswered.add(path)
      this.wake()
      if (this.queued.size > 0) this.schedule(GATHER_MS)
      return
    }
    const found = new Set(result.status === 'ok' ? result.known : [])
    const changedKeys: string[] = []
    for (const path of batch) {
      const input = rootId ? path.slice(rootId.length + 1) : path
      const folder = result.folders?.get(input)
      const answer = folder ?? (found.has(input) ? 'file' : 'unavailable')
      if ((this.answers.get(path) ?? 'unavailable') !== answer) changedKeys.push(path)
      this.answers.set(path, answer)
    }
    if (changedKeys.length > 0) this.notifyKeys(changedKeys)
    this.wake()
    if (this.queued.size > 0) this.schedule(GATHER_MS)
  }
}

export const KnownFilesContext = createContext<KnownFiles | null>(null)

const KNOWN_FILES_CACHE_LIMIT = 16
let knownFilesAuthority: string | null = null
let knownFilesEpoch = 0
const knownFilesAuthorityListeners = new Set<() => void>()
const knownFilesCache = new Map<string, { sessionId: string; known: Known; store: KnownFiles }>()

/** Purges every cached session's file-reference answers synchronously on authority change or sign-out. */
export function bindKnownFilesAuthority(authority: string | null): void {
  if (knownFilesAuthority === authority) return
  knownFilesAuthority = authority
  knownFilesEpoch++
  for (const entry of knownFilesCache.values()) entry.store.close()
  knownFilesCache.clear()
  for (const listener of knownFilesAuthorityListeners) listener()
}
registerAuthorityHandler(bindKnownFilesAuthority)

const subscribeKnownFilesAuthority = (listener: () => void) => {
  knownFilesAuthorityListeners.add(listener)
  return () => {
    knownFilesAuthorityListeners.delete(listener)
  }
}
const getKnownFilesEpoch = () => knownFilesEpoch

type PreviewFile = { path: string; root?: string | undefined; kind?: FileKind }
type PreviewAction = (button: HTMLButtonElement, file: PreviewFile, openInFiles: () => void) => void
export const FileMediaContext = createContext<PreviewAction>((_button, _file, openInFiles) => openInFiles())

/** One pending press and viewer per transcript or generated-files panel, regardless of the length of the file list. */
export function useFileMediaPreview(sessionId: string | undefined) {
  const api = useApi()
  const authorityEpoch = useSyncExternalStore(subscribeKnownFilesAuthority, getKnownFilesEpoch, getKnownFilesEpoch)
  const pending = useRef<AbortController | undefined>(undefined)
  const [waiting, setWaiting] = useState(false)
  const [shown, setShown] = useState<{
    sessionId: string
    authorityEpoch: number
    key: string
    props: ComponentProps<typeof MediaPreview>
  }>()
  const close = useCallback(() => {
    pending.current?.abort()
    setWaiting(false)
    setShown(undefined)
  }, [])
  useLayoutEffect(() => {
    return close
  }, [sessionId, authorityEpoch, close])

  const preview = useCallback<PreviewAction>(
    (button, file, openInFiles) => {
      close()
      const { path, root, kind } = file
      if (!sessionId || (kind !== 'image' && kind !== 'video' && kind !== 'audio' && !mediaTypeOf(referenceName(path)))) {
        openInFiles()
        return
      }
      const controller = new AbortController()
      pending.current = controller
      const { signal } = controller
      const focus = document.activeElement
      const timer = setTimeout(() => setWaiting(true), 300)
      const stopWaiting = () => {
        clearTimeout(timer)
        document.removeEventListener('pointerdown', close, true)
        document.removeEventListener('keydown', close, true)
      }
      document.addEventListener('pointerdown', close, true)
      document.addEventListener('keydown', close, true)
      signal.addEventListener('abort', stopWaiting, { once: true })
      const resolve = async () => {
        const media = await resolveFileMediaCached(api, sessionId, path, root, signal).catch(() => undefined)
        if (signal.aborted || authorityEpoch !== getKnownFilesEpoch()) return
        stopWaiting()
        setWaiting(false)
        if (!button.isConnected || document.activeElement !== focus) return
        if (!media || !drawableMedia(media, location.href)) return openInFiles()
        const thumb = media.kind === 'image' ? peekFileMediaThumb(api, sessionId, path, root) : undefined
        const source = button.closest('.message-media')?.querySelector<HTMLMediaElement>('video, audio')
        // The handle can change while the same inline player is still playing.
        source?.pause()
        setShown({
          sessionId,
          authorityEpoch,
          key: `${root ?? ''}\n${path}`,
          props: {
            media,
            name: media.name ?? referenceName(path),
            openInFiles,
            onClose: close,
            ...(source && source.currentSrc && new URL(source.currentSrc).search === new URL(media.url, location.href).search
              ? { source }
              : {}),
            ...(thumb?.url === media.url && thumb.thumbUrl && isImageLoaded(thumb.thumbUrl) ? { previewUrl: thumb.thumbUrl } : {}),
            refresh: signal => resolveFileMediaCached(api, sessionId, path, root, signal, { force: true }),
          },
        })
      }
      void resolve()
    },
    [sessionId, authorityEpoch, close, api],
  )

  const viewer =
    shown && shown.sessionId === sessionId && shown.authorityEpoch === authorityEpoch ? (
      <MediaPreview key={shown.key} {...shown.props} />
    ) : waiting ? (
      createPortal(
        <Toast placement="bottom" duration={null}>
          {FILE_COPY.checking}
        </Toast>,
        document.body,
      )
    ) : null
  return { preview, viewer, authorityEpoch }
}

export function forgetKnownFiles(sessionId: string): void {
  for (const [key, entry] of [...knownFilesCache]) {
    if (entry.sessionId !== sessionId) continue
    entry.store.close()
    knownFilesCache.delete(key)
  }
}

function acquireKnownFiles(api: HostApi, sessionId: string, known: Known, mode: 'api' | 'shell'): { store: KnownFiles; cached: boolean } {
  if (knownFilesAuthority === null) return { store: new KnownFiles(sessionId, known), cached: false }
  const key = `${api.scope}${sessionId}\0${mode}`
  const existing = knownFilesCache.get(key)
  if (existing && existing.known === known) {
    knownFilesCache.delete(key)
    knownFilesCache.set(key, existing)
    return { store: existing.store, cached: true }
  }
  if (existing) {
    existing.store.close()
    knownFilesCache.delete(key)
  }
  const store = new KnownFiles(sessionId, known)
  knownFilesCache.set(key, { sessionId, known, store })
  // Sessions read ahead take a place without being opened, so the oldest may be the one on screen: it stays.
  for (const [oldestKey, entry] of [...knownFilesCache]) {
    if (knownFilesCache.size <= KNOWN_FILES_CACHE_LIMIT) break
    if (entry.store === store || entry.store.watched()) continue
    entry.store.close()
    knownFilesCache.delete(oldestKey)
  }
  return { store, cached: true }
}

/** A fenced block, whose backticks are not inline code. */
const FENCED = /^[^\S\n]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[^\S\n]*\1[^\n]*$|(?![\s\S]))/gmu
const INLINE_CODE = /`([^`\n]+)`/gu

/** What a detail's replies name in inline code, the newest reply first and one batch at most. */
function namedPaths(detail: TaskDetail): string[] {
  const messages = detail.messages
  // A reply still being written is left for when it settles, as on screen.
  const live = detail.summary.status === 'running' ? messages.length - 1 : -1
  const paths = new Set<string>()
  for (let index = messages.length - 1; index >= 0 && paths.size < BATCH; index--) {
    const message = messages[index]!
    if (message.role !== 'assistant' || index === live || !message.text.includes('`')) continue
    for (const match of message.text.replace(FENCED, '').matchAll(INLINE_CODE)) {
      const path = codePathCandidate(match[1]!)
      if (path !== undefined) paths.add(path)
      if (paths.size >= BATCH) break
    }
  }
  return [...paths]
}

/**
 * Asks about a detail's references as its session is pressed or its detail read, so the session draws its path chips
 * with its first frame instead of wrapping those lines again when the answer comes. Only where the Host answers
 * (`FileOpenContext`), and never for a session merely rested on: the Host records each file it tells a device about.
 */
export function prewarmFileReferences(api: HostApi, detail: TaskDetail): void {
  if (knownFilesAuthority === null) return
  const paths = namedPaths(detail)
  if (paths.length > 0) acquireKnownFiles(api, detail.summary.id, apiKnown(api), 'api').store.wantNow(paths)
}

/** How long a session's first drawing may wait for its references: a Host nearby answers well within it. */
export const OPENING_HOLD_MS = 120

/**
 * Whether the page should treat `detail` as not read yet, a moment longer. A session's detail can be here before the
 * Host has said which of its paths are files (a tap, the palette, a notification, a quick click), and lines would wrap
 * again under the reader's eyes. The first drawing of a session just opened waits for those answers behind the loading
 * surface, `OPENING_HOLD_MS` at most, so the conversation is drawn once; what a drawn session names later never hides
 * it. A press asks ahead, and a session opened before has its answers, so neither usually waits. `answers`: the Host
 * answers about files here (`FileOpenContext`).
 */
export function useOpeningReferences(sessionId: string | null, detail: TaskDetail | null, answers: boolean): boolean {
  const api = useApi()
  /** The session whose conversation is on screen. */
  const drawn = useRef<string | null>(null)
  const [, drawNow] = useReducer((count: number) => count + 1, 0)
  const read = detail?.summary.id === sessionId ? sessionId : null
  const paths = read !== null && answers && drawn.current !== read && knownFilesAuthority !== null ? namedPaths(detail!) : []
  const store = paths.length > 0 ? knownFilesCache.get(`${api.scope}${read}\0api`)?.store : undefined
  const waits = paths.some(path => store?.answer(path) === undefined)
  const asked = useRef(paths)
  asked.current = paths
  useLayoutEffect(() => {
    if (!waits || read === null) {
      drawn.current = read
      return
    }
    const { store } = acquireKnownFiles(api, read, apiKnown(api), 'api')
    store.wantNow(asked.current)
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      drawn.current = read
      drawNow()
    }
    const timer = setTimeout(end, OPENING_HOLD_MS)
    void store.whenAsked(asked.current).then(end)
    return () => {
      ended = true
      clearTimeout(timer)
    }
  }, [api, sessionId, read, waits])
  return waits
}

/**
 * Gives a session's view its answers about references, in the desktop app with a shell that can ask (elsewhere
 * nothing is asked and every reference stays as written). `active`: the session is running; when it settles,
 * references that named no file are asked about again.
 */
export function FileReferences({ sessionId, active, children }: { sessionId: string; active: boolean; children: ReactNode }) {
  const api = useApi()
  const preview = useContext(FileOpenContext)
  const known = preview ? apiKnown(api) : shellFiles(api)?.known
  const mode: 'api' | 'shell' = preview ? 'api' : 'shell'
  const { preview: previewMedia, viewer, authorityEpoch } = useFileMediaPreview(preview ? sessionId : undefined)
  const acquired = useMemo(() => {
    void authorityEpoch
    return typeof known === 'function' ? acquireKnownFiles(api, sessionId, known, mode) : null
  }, [api, sessionId, known, mode, authorityEpoch])
  const store = acquired?.store ?? null
  useLasting(() => {
    if (!acquired || acquired.cached) return undefined
    return () => {
      acquired.store.close()
    }
  }, [acquired])
  useRunEnd(sessionId, active, () => store?.recheck(!!preview))
  return (
    <KnownFilesContext.Provider value={store}>
      <FileMediaContext.Provider value={previewMedia}>{children}</FileMediaContext.Provider>
      {viewer}
    </KnownFilesContext.Provider>
  )
}

/**
 * The references among `paths` the Host says are files. `ask`: whether they may be asked about now (a reply that
 * stopped streaming, a tool that finished); until then nothing is sent.
 */
function usePathAnswers(paths: readonly string[], ask: boolean, rootId?: string) {
  const store = useContext(KnownFilesContext)
  const key = paths.join('\n')
  const keys = useMemo(() => (key ? key.split('\n').map(path => (rootId ? `${rootId}\0${path}` : path)) : []), [key, rootId])
  const subscribe = useCallback(
    (listener: () => void) => (store && keys.length > 0 ? store.subscribePaths(keys, listener) : () => {}),
    [store, keys],
  )
  useSyncExternalStore(
    subscribe,
    () => (store && keys.length > 0 ? store.pathsRevision(keys) : 0),
    () => 0,
  )
  useEffect(() => {
    if (!store || !ask) return
    for (const path of key ? key.split('\n') : []) store.want(path, rootId)
  }, [store, ask, key, rootId])
  return store
}

export function useKnownFolder(path: string, ask: boolean, rootId?: string) {
  const answer = usePathAnswers([path], ask, rootId)?.answer(path, rootId)
  return typeof answer === 'object' ? answer : undefined
}

export function useKnownFiles(paths: readonly string[], ask: boolean, rootId?: string): string[] {
  const store = usePathAnswers(paths, ask, rootId)
  return store ? paths.filter(path => store.isFile(path, rootId)) : []
}

const PATH_ARGUMENTS = ['path', 'file', 'file_path', 'filePath']
const FILE_KINDS = new Set(['read', 'edit', 'move'])

/** The files a tool read or wrote, as it named them: its locations, its path argument and its diffs; at most 8. */
export function toolFileTargets(message: Pick<Message, 'tool' | 'toolName'>): string[] {
  if (!FILE_KINDS.has(toolKind(message))) return []
  const tool = message.tool
  const targets = new Set<string>()
  const add = (value: string | undefined) => {
    const path = value?.trim()
    if (path && !path.includes('\n') && path.length <= 4096) targets.add(path)
  }
  for (const location of tool?.locations ?? []) add(location)
  const view = argumentView(tool?.input)
  if (view.kind === 'entries') for (const [key, value] of view.entries) if (PATH_ARGUMENTS.includes(key)) add(value)
  for (const diff of tool?.diffs ?? []) add(diff.path)
  return [...targets].slice(0, 8)
}
