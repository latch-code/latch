import { createRef, useEffect, useState, type RefObject } from 'react'
import type { FileContext, FileMetadata } from '@latch-code/protocol'
import { storageScope, type HostRef } from '../core/apiHost.ts'
import { useApi } from '../core/hostScope.tsx'
import { storageGet, storageSet } from '../preferences.ts'
import { contextOf, fileContextKey, targetIn, type PreviewTarget } from './fileContext.ts'
import type { FileTreeView } from './treeFiles.ts'
import { draftKey, editDraft, requestDrop, retainOpenEditors } from './editDrafts.ts'

/** In-memory focus for a specific recorded tool edit (`${messageId}:${diffIndex}`), never persisted to storage. */
export interface FileDiffFocus {
  entryId: string
  messageId: string
  diffIndex: number
  nonce: number
}

export interface FileTab {
  id: string
  target: PreviewTarget
  file?: FileMetadata
  readingLine?: RefObject<number | null>
  previousVersion?: string
  /** Produced by a turn and not looked at yet. Kept in memory: a reload forgets it. */
  fresh?: boolean
  diffFocus?: FileDiffFocus
  /** Opened from a recorded tool diff that cannot use Host file preview (outside session roots or preview disabled). */
  recordedOnly?: boolean
}
type ClosedFile = { target: PreviewTarget; version?: string; diffFocus?: FileDiffFocus }
type ContextTabs = { context: FileContext; tabs: FileTab[]; selected?: string; treeView?: FileTreeView; closed?: ClosedFile[] }
const MAX_TABS = 6
/** Only resolved project paths. Never retain a file handle, attachment, secret or editor draft in this history. */
export function closedFile(tab: FileTab): ClosedFile | undefined {
  const { file, target } = tab
  // A tool edit comes from the authorized conversation history and never needed a Host file handle.
  if (!file && target.view === 'changes' && target.rootId && tab.diffFocus && !tab.recordedOnly) return { target, diffFocus: tab.diffFocus }
  if (!file || file.secret || file.attachmentId || file.source === 'attachment' || file.folder !== undefined || tab.recordedOnly) return
  const line = tab.readingLine?.current ?? target.line
  return {
    target: { ...target, reference: file.path, rootId: file.root, ...(line ? { line } : {}) },
    version: file.etag,
    ...(tab.diffFocus ? { diffFocus: tab.diffFocus } : {}),
  }
}

/** Disambiguate identically named files in a multi-folder project without disclosing the absolute path. */
export function closedFileName({ target }: ClosedFile, folders: readonly { id: string; path: string }[] | undefined) {
  if (!folders || folders.length < 2 || !target.rootId) return target.reference
  const names = folders.map(folder => folder.path.split('/').findLast(Boolean))
  const root = names[folders.findIndex(folder => folder.id === target.rootId)]
  return (root && names.indexOf(root) === names.lastIndexOf(root) ? root : target.rootId) + '/' + target.reference
}

function withoutTarget(history: ClosedFile[] | undefined, target: PreviewTarget): ClosedFile[] {
  return (history ?? []).filter(item => item.target.reference !== target.reference || item.target.rootId !== target.rootId)
}
const looked = (tab: FileTab): FileTab => {
  const { fresh: _fresh, ...rest } = tab
  return rest
}

/** Waits behind the open file. A full strip keeps what is in it: the new document stays reachable from the turn's card. */
export function offerTab(tabs: FileTab[], tab: FileTab): FileTab[] {
  if (
    tabs.length >= MAX_TABS
    || tabs.some(item => item.target.reference === tab.target.reference && item.target.rootId === tab.target.rootId)
  )
    return tabs
  return [...tabs, tab]
}

/** A tab's draft key: the file it shows, once resolved. */
export const tabDraftKey = (tab: FileTab) => draftKey(tab.file?.root ?? tab.target.rootId, tab.file?.path ?? tab.target.reference)

/**
 * The tab that makes room for a new one in a full strip: the oldest without an editor open. `undefined` when there is
 * room; `ask` with the oldest when every tab holds an editor, so the person decides.
 */
export function eviction(tabs: readonly FileTab[], hasDraft: (tab: FileTab) => boolean): { id: string; ask: boolean } | undefined {
  if (tabs.length < MAX_TABS) return undefined
  const clean = tabs.find(tab => !hasDraft(tab))
  return clean ? { id: clean.id, ask: false } : { id: tabs[0]!.id, ask: true }
}

/** The tab that takes over is being looked at now, so it loses its dot as if it had been picked. */
export function closeTab(tabs: FileTab[], selected: string | undefined, id: string): { tabs: FileTab[]; selected: string | undefined } {
  const left = tabs.filter(tab => tab.id !== id)
  const next = selected === id ? left.at(-1)?.id : selected
  return { tabs: left.map(tab => (tab.id === next ? looked(tab) : tab)), selected: next }
}
const keyFor = (api: HostRef, deviceId: string) => `latch.file-tabs.${storageScope(api)}.${deviceId}`
const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value)

function restoreContext(item: Record<string, unknown>): FileContext | undefined {
  if (validId(item.sessionId)) return { kind: 'session', sessionId: item.sessionId }
  const context = item.context
  if (!context || typeof context !== 'object') return
  if ('kind' in context && context.kind === 'session' && 'sessionId' in context && validId(context.sessionId))
    return { kind: 'session', sessionId: context.sessionId }
  if (
    'kind' in context
    && context.kind === 'workspace'
    && 'workspaceId' in context
    && validId(context.workspaceId)
    && 'harnessId' in context
    && validId(context.harnessId)
  )
    return { kind: 'workspace', workspaceId: context.workspaceId, harnessId: context.harnessId }
}

function restore(key: string): Record<string, ContextTabs> {
  try {
    const raw = storageGet(key)
    if (!raw || raw.length > 128_000) return {}
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return {}
    const result: Record<string, ContextTabs> = Object.create(null)
    for (const item of value.slice(-40)) {
      if (!item || typeof item !== 'object' || !Array.isArray(item.files)) continue
      const context = restoreContext(item)
      if (!context) continue
      const tabs: FileTab[] = item.files.slice(0, MAX_TABS).flatMap((file: unknown) => {
        if (!file || typeof file !== 'object') return []
        const entry = file as Record<string, unknown>
        if (
          typeof entry.path !== 'string'
          || entry.path.length > 4096
          || entry.path.startsWith('/')
          || entry.path.split(/[\\/]/u).includes('..')
          || /[\u0000-\u001f\u007f]/u.test(entry.path)
          || typeof entry.root !== 'string'
          || !/^[A-Za-z0-9_-]{1,32}$/u.test(entry.root)
        )
          return []
        if (
          entry.attachmentId !== undefined
          && (context.kind !== 'session' || typeof entry.attachmentId !== 'string' || !/^[A-Za-z0-9_-]{22}$/u.test(entry.attachmentId))
        )
          return []
        if (entry.view !== undefined && entry.view !== 'preview' && entry.view !== 'changes') return []
        const target = targetIn(context, entry.path, entry.root)
        return [
          {
            id: crypto.randomUUID(),
            target:
              'sessionId' in target
                ? {
                    ...target,
                    ...(entry.view === 'changes' ? { view: 'changes' as const } : {}),
                    ...(typeof entry.attachmentId === 'string' ? { attachmentId: entry.attachmentId } : {}),
                  }
                : target,
          },
        ]
      })
      if (tabs.length) result[fileContextKey(context)] = { context, tabs }
    }
    return result
  } catch {
    return {}
  }
}

/** Only context IDs, relative paths and root IDs survive reload. Bytes and handles stay in memory. */
export function useFileTabs(deviceId: string, context: FileContext | null, authority = '') {
  const key = keyFor(useApi(), deviceId)
  const [bank, setBank] = useState(() => ({ key, authority, epoch: 0, contexts: restore(key) }))
  let contexts = bank.contexts
  let epoch = bank.epoch
  if (bank.key !== key || bank.authority !== authority) {
    contexts =
      bank.key !== key
        ? restore(key)
        : Object.fromEntries(
            Object.entries(bank.contexts).map(([id, state]) => [
              id,
              {
                context: state.context,
                tabs: state.tabs.map(tab => ({ id: crypto.randomUUID(), target: tab.target })),
              },
            ]),
          )
    // Fence this render as well as late callbacks; no old preview is committed under new authority.
    epoch++
    setBank({ key, authority, epoch, contexts })
  }
  useEffect(() => {
    const history = Object.values(contexts)
    retainOpenEditors(new Set(history.flatMap(({ context }) => (context.kind === 'session' ? [context.sessionId] : []))))
    storageSet(
      key,
      JSON.stringify(
        history.slice(-40).map(state => ({
          context: state.context,
          files: state.tabs.flatMap(tab => {
            const root = tab.file?.root ?? tab.target.rootId,
              path = tab.file?.path ?? tab.target.reference
            // A file outside the session's folders is reopened only by the path a message named, never kept here.
            if (tab.recordedOnly || !root || path.startsWith('/') || tab.file?.folder !== undefined) return []
            return [
              {
                root,
                path,
                ...(tab.file?.attachmentId ? { attachmentId: tab.file.attachmentId } : {}),
                ...(tab.target.view === 'changes' ? { view: 'changes' } : {}),
              },
            ]
          }),
        })),
      ),
    )
  }, [key, contexts])
  const update = (targetContext: FileContext, change: (state: ContextTabs) => ContextTabs) => {
    const id = fileContextKey(targetContext)
    setBank(previous => {
      if (previous.key !== key || previous.authority !== authority || previous.epoch !== epoch) return previous
      return {
        ...previous,
        contexts: Object.fromEntries([
          ...Object.entries(previous.contexts)
            .filter(([key]) => key !== id)
            .slice(-39),
          [id, change(Object.hasOwn(previous.contexts, id) ? previous.contexts[id]! : { context: targetContext, tabs: [] })],
        ]),
      }
    })
  }
  const forContext = (context: FileContext | null) => {
    const currentKey = context ? fileContextKey(context) : undefined
    const state = currentKey ? contexts[currentKey] : undefined
    const tabs = state?.tabs ?? []
    const controls = {
      tabs,
      recent: state?.closed?.[0],
      active: tabs.find(tab => tab.id === state?.selected),
      treeView: state?.treeView,
      setTreeView(treeView: FileTreeView) {
        if (context) update(context, state => ({ ...state, treeView }))
      },
      open(target: PreviewTarget, options?: { diffFocus?: FileDiffFocus; recordedOnly?: boolean; previousVersion?: string }) {
        const targetContext = contextOf(target)
        const matches = (tab: FileTab) =>
          (tab.target.reference === target.reference
            && tab.target.rootId === target.rootId
            && tab.target.attachmentId === target.attachmentId)
          || (tab.file?.path === target.reference && tab.file.root === target.rootId && tab.file.attachmentId === target.attachmentId)
        const sessionId = targetContext.kind === 'session' ? targetContext.sessionId : undefined
        const current = contexts[fileContextKey(targetContext)]?.tabs ?? []
        // A full strip lets go of a tab with no editor open; an open editor is never closed without asking.
        const room = current.some(matches)
          ? undefined
          : eviction(current, tab => sessionId !== undefined && editDraft(sessionId, tabDraftKey(tab)) !== undefined)
        const go = () =>
          update(targetContext, state => {
            const existing = state.tabs.find(matches)
            const nextTarget = 'sessionId' in target ? { ...target, view: target.view ?? ('preview' as const) } : target
            const tab: FileTab = {
              id: existing?.id ?? crypto.randomUUID(),
              ...(existing?.file ? { file: existing.file, readingLine: createRef<number>() } : {}),
              target: nextTarget,
              ...(options?.diffFocus ? { diffFocus: options.diffFocus } : {}),
              ...(options?.recordedOnly ? { recordedOnly: true } : {}),
              ...(options?.previousVersion ? { previousVersion: options.previousVersion } : {}),
            }
            const kept = state.tabs.filter(item => item.id !== tab.id && (existing || item.id !== room?.id))
            return { ...state, closed: withoutTarget(state.closed, target), tabs: [...kept, tab].slice(-MAX_TABS), selected: tab.id }
          })
        const leaving = room && current.find(tab => tab.id === room.id)
        if (room?.ask && sessionId && leaving && requestDrop(sessionId, [tabDraftKey(leaving)], go)) return
        go()
      },
      /** A second document from the same turn: its tab waits with a dot, behind the one that opened. */
      offer(target: PreviewTarget) {
        update(contextOf(target), state => {
          const nextTarget = 'sessionId' in target ? { ...target, view: target.view ?? ('preview' as const) } : target
          return { ...state, tabs: offerTab(state.tabs, { id: crypto.randomUUID(), target: nextTarget, fresh: true }) }
        })
      },
      select(id?: string) {
        if (context)
          update(context, state => ({
            ...state,
            selected: id,
            tabs: state.tabs.map(tab => (tab.id === id ? looked(tab) : tab)),
          }))
      },
      view(id: string, view: 'preview' | 'changes') {
        if (context?.kind === 'session')
          update(context, state => ({
            ...state,
            selected: id,
            tabs: state.tabs.map(tab => {
              if (tab.id !== id || !('sessionId' in tab.target)) return tab
              const { diffFocus: _focus, ...rest } = tab
              return { ...rest, target: { ...tab.target, view } }
            }),
          }))
      },
      /** Closes the tab; one with unsaved text asks first. `then` runs once it is closed. */
      close(id: string, then?: () => void) {
        if (!context) return
        const tab = tabs.find(item => item.id === id)
        const go = () => {
          update(context, state => {
            const closing = state.tabs.find(item => item.id === id)
            if (!closing) return state
            const recent = closedFile(closing)
            return {
              ...state,
              ...closeTab(state.tabs, state.selected, id),
              ...(recent ? { closed: [recent, ...withoutTarget(state.closed, recent.target)].slice(0, MAX_TABS) } : {}),
            }
          })
          then?.()
        }
        if (context.kind === 'session' && tab && requestDrop(context.sessionId, [tabDraftKey(tab)], go)) return
        go()
      },
      resolved(id: string, file: FileMetadata) {
        if (context)
          update(context, state => ({
            ...state,
            tabs: state.tabs.map(tab => {
              if (tab.id !== id) return tab
              // Metadata refreshes keep the reading position; opening a reference can request a line again. A file outside
              // the folders keeps the absolute path it was named by: it has no folder to be found in again.
              const { rootId: _rootId, ...unrooted } = tab.target
              const named = file.folder === undefined ? undefined : `${file.folder.replace(/\/+$/u, '')}/${file.path}`
              const target =
                named !== undefined
                  ? tab.target.reference === named && tab.target.rootId === undefined
                    ? tab.target
                    : { ...unrooted, reference: named }
                  : tab.target.reference === file.path && tab.target.rootId === file.root
                    ? tab.target
                    : { ...tab.target, reference: file.path, rootId: file.root }
              return {
                ...tab,
                file,
                target,
                readingLine: tab.file?.etag === file.etag && tab.readingLine ? tab.readingLine : createRef<number>(),
              }
            }),
            // A late resolution of a tab just closed must not remove its recovery entry.
            closed: state.tabs.some(tab => tab.id === id)
              ? withoutTarget(state.closed, targetIn(context, file.path, file.root))
              : state.closed,
          }))
      },
    }
    return {
      ...controls,
      reopen() {
        const recent = controls.recent
        if (recent)
          controls.open(recent.target, {
            ...(recent.version ? { previousVersion: recent.version } : {}),
            ...(recent.diffFocus ? { diffFocus: recent.diffFocus } : {}),
          })
      },
    }
  }
  return { ...forContext(context), forContext }
}
