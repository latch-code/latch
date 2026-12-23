import { useCallback, useEffect, useRef, useState } from 'react'
import { isFileMention, type FileContext, type FileMention } from '@latch-code/protocol'
import { ApiError, errorMessage, MessageError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'
import { defineCopy } from '../core/i18n.ts'
import { fileRoute } from '../preview/fileContext.ts'

const COPY = defineCopy({ invalid: '文件搜索响应无效。' }, { invalid: 'The file search response was invalid.' })
const PAGE_SIZE = 12
export const MAX_LISTED_FILES = 240

type MentionFile = FileMention & { name: string; ignored?: boolean }
interface FilePage {
  files: MentionFile[]
  truncated: boolean
  nextCursor?: string
  /** The Host read only the folders nearest the root: not the list it gives once it knows the project. */
  shallow?: boolean
}
interface Search extends FilePage {
  loading: boolean
  error: string
  emptyPages: number
}
const EMPTY: Search = { files: [], truncated: false, loading: false, error: '', emptyPages: 0 }
/** The first files the Host last listed for a bare `@`, by folder and Harness: shown at once while it lists them again. */
const listed = new Map<string, { at: number; files: MentionFile[] }>()
export function clearMentionFileSearchCache(): void {
  listed.clear()
}
registerAuthorityCleanup(clearMentionFileSearchCache)
const MAX_LISTED_SCOPES = 16
/** Shorter than the Host keeps the names this list was ranked from, so the list shown at once is the one it answers with. */
const LISTED_MS = 9 * 60_000
/** Files already on this device that the words after `@` still name, in the order the Host gave them. */
export function heldMatches<T extends { path: string }>(files: readonly T[], query: string): T[] {
  const needle = query.replace(/\s+/gu, '').toLocaleLowerCase()
  return needle ? files.filter(file => file.path.toLocaleLowerCase().includes(needle)) : [...files]
}

export function useMentionFileSearch(context: FileContext | undefined, query: string) {
  const api = useApi()
  const path = context && fileRoute(context, 'search')
  const harnessId = context?.kind === 'workspace' ? context.harnessId : undefined
  const scope = path && api.scope + JSON.stringify([path, harnessId])
  const key = path && api.scope + JSON.stringify([path, harnessId, query])
  const held = useRef<{ scope: string; files: MentionFile[] } | undefined>(undefined)
  const [result, setResult] = useState<{ key: string; search: Search }>()
  const request = useRef<{ key: string; read(cursor?: string): void } | undefined>(undefined)
  useEffect(() => {
    if (!key || !path || !scope) {
      setResult(undefined)
      return undefined
    }
    const controller = new AbortController()
    const seen = new Set<string>()
    let search = EMPTY
    const publish = (next: Search) => {
      search = next
      if (!next.loading && !next.error) {
        held.current = { scope, files: next.files }
        if (!query && !shallow) {
          listed.delete(scope)
          listed.set(scope, { at: Date.now(), files: next.files.slice(0, PAGE_SIZE) })
          if (listed.size > MAX_LISTED_SCOPES) listed.delete(listed.keys().next().value!)
        }
      }
      setResult({ key, search })
    }
    let started = false
    let shallow = false
    const read = async (cursor?: string) => {
      if (controller.signal.aborted || search.loading || cursor !== search.nextCursor || (started && !cursor && !search.error)) return
      started = true
      publish({ ...search, loading: true, error: '' })
      try {
        const page = await api<FilePage>(path, {
          method: 'POST',
          body: {
            ...(harnessId === undefined ? {} : { harnessId }),
            q: query,
            page: true,
            limit: PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
          },
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (
          !Array.isArray(page.files)
          || page.files.length > PAGE_SIZE
          || typeof page.truncated !== 'boolean'
          || (page.nextCursor !== undefined && (typeof page.nextCursor !== 'string' || !page.nextCursor || page.nextCursor === cursor))
        )
          throw new MessageError(COPY.invalid)
        if (!cursor) shallow = page.shallow === true
        const added = page.files.filter(file => {
          if (!file || typeof file.name !== 'string' || file.name.length > 200 || !isFileMention({ root: file.root, path: file.path }))
            return false
          const fileKey = `${file.root}:${file.path}`
          if (seen.has(fileKey)) return false
          seen.add(fileKey)
          return true
        })
        const files = [...search.files, ...added]
        const full = files.length >= MAX_LISTED_FILES
        publish({
          files: full ? files.slice(0, MAX_LISTED_FILES) : files,
          ...(!full && page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          truncated: page.truncated || (full && (!!page.nextCursor || files.length > MAX_LISTED_FILES)),
          loading: false,
          error: '',
          emptyPages: added.length ? 0 : search.emptyPages + 1,
        })
      } catch (cause) {
        if (controller.signal.aborted) return
        // Expiry, changed folders and withdrawn access invalidate the names already displayed. Transient failures can retry the same page.
        if (cause instanceof ApiError && [401, 403, 404, 409].includes(cause.status)) {
          seen.clear()
          search = EMPTY
          held.current = undefined
          listed.delete(scope)
        }
        publish({ ...search, error: errorMessage(cause), loading: false })
      }
    }
    request.current = { key, read: cursor => void read(cursor) }
    // Opening the picker is an explicit request. Only debounce changes to the words being searched.
    const timer = query ? setTimeout(() => void read(), 100) : undefined
    if (!query) void read()
    return () => {
      clearTimeout(timer)
      controller.abort()
      request.current = undefined
    }
  }, [path, harnessId, query, key, scope, api])
  const readMore = useCallback(
    (cursor?: string) => {
      if (request.current && request.current.key === key) request.current.read(cursor)
    },
    [key],
  )
  const search = result && result.key === key ? result.search : { ...EMPTY, loading: !!key }
  // Until the Host answers these words, the files it already named that still fit them: a bare `@` its last list.
  const last = scope && !query ? listed.get(scope) : undefined
  const typed = held.current
  const known = query ? (typed && typed.scope === scope ? typed.files : []) : last && Date.now() - last.at < LISTED_MS ? last.files : []
  const kept = scope && search.loading && !search.files.length ? heldMatches(known, query) : []
  return kept.length ? { ...search, files: kept, provisional: true, readMore } : { ...search, provisional: false, readMore }
}
