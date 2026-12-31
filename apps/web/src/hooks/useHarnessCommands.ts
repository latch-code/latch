import { useEffect, useState } from 'react'
import type { HarnessCommandCatalogue, ModelRef, TaskMode } from '@latch-code/protocol'
import type { HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'

export interface DraftCommands {
  harnessId: string
  workspaceId?: string
  mode: TaskMode
  model?: ModelRef
  config?: Array<{ configId: string; value: string }>
  worktree?: boolean
}

export interface HarnessCommandsOptions {
  authority?: string
  /** Poll every 30s while a draft composer stays open; disable for one-shot startup fallbacks. */
  poll?: boolean
}

interface CommandRead {
  controller: AbortController
  result: Promise<HarnessCommandCatalogue | null>
  readers: number
}

const MAX_CACHED_CATALOGUES = 32
const pendingReads = new Map<string, CommandRead>()
let cachedAuthority = ''
const cachedByKey = new Map<string, HarnessCommandCatalogue | null>()
const cachedByTarget = new Map<string, HarnessCommandCatalogue>()

/** True when a prompt contains a leading slash token or standalone `$skill` candidate worth resolving against a catalogue. */
export function hasCatalogueTokens(text: string | undefined): boolean {
  return Boolean(text && (/^\s*[/／]\S/u.test(text) || /(?:^|\s)\$\S/u.test(text)))
}

function syncAuthority(authority: string | undefined): void {
  if (!authority || authority === cachedAuthority) return
  cachedAuthority = authority
  cachedByKey.clear()
  cachedByTarget.clear()
}

function rememberCatalogue(
  authority: string | undefined,
  key: string,
  targetKey: string | undefined,
  catalogue: HarnessCommandCatalogue | null,
): void {
  if (!authority) return
  syncAuthority(authority)
  cachedByKey.delete(key)
  cachedByKey.set(key, catalogue)
  while (cachedByKey.size > MAX_CACHED_CATALOGUES) cachedByKey.delete(cachedByKey.keys().next().value!)
  if (catalogue && targetKey) {
    cachedByTarget.delete(targetKey)
    cachedByTarget.set(targetKey, catalogue)
    while (cachedByTarget.size > MAX_CACHED_CATALOGUES) cachedByTarget.delete(cachedByTarget.keys().next().value!)
  }
}

/** Synchronously reads the last draft command catalogue resolved under the exact same Host and device authority. */
export function peekHarnessCommands(
  apiScope: string,
  authority: string,
  harnessId: string | undefined,
  workspaceId?: string,
): HarnessCommandCatalogue | undefined {
  if (!authority || authority !== cachedAuthority || !harnessId) return undefined
  const workspace = workspaceId ?? 'default'
  return cachedByTarget.get(`${apiScope}:${harnessId}:${workspace}`) ?? cachedByTarget.get(`${apiScope}:${harnessId}:default`)
}

function readCommands(api: HostApi, key: string, path: string, body: string): CommandRead {
  const pending = pendingReads.get(key)
  if (pending) return pending
  const controller = new AbortController()
  const read = {
    controller,
    readers: 0,
    result: api<{ catalogue: HarnessCommandCatalogue | null }>(path, {
      method: 'POST',
      body: JSON.parse(body),
      signal: controller.signal,
    })
      .then(reply => reply.catalogue)
      .catch(() => null)
      .finally(() => {
        if (pendingReads.get(key) === read) pendingReads.delete(key)
      }),
  }
  pendingReads.set(key, read)
  return read
}

/** Draft command suggestions live only in memory, scoped to this Host, device authority and exact draft selection. */
export function useHarnessCommandsState(
  input: DraftCommands | undefined,
  scope: string,
  options?: string | HarnessCommandsOptions,
): { catalogue: HarnessCommandCatalogue | undefined; loading: boolean } {
  const authority = typeof options === 'string' ? options : options?.authority
  const poll = typeof options === 'object' && options?.poll !== undefined ? options.poll : true
  const api = useApi()
  if (authority) syncAuthority(authority)
  const path = input ? `agents/${encodeURIComponent(input.harnessId)}/commands` : undefined
  const body = input
    ? JSON.stringify({
        workspaceId: input.workspaceId,
        mode: input.mode,
        model: input.model,
        config: input.config,
        ...(input.worktree ? { worktree: true } : {}),
      })
    : undefined
  const key = path && body ? api.scope + JSON.stringify([scope, path, body]) : undefined
  const targetKey = input ? `${api.scope}:${input.harnessId}:${input.workspaceId ?? 'default'}` : undefined
  const cached = authority && authority === cachedAuthority && key !== undefined && cachedByKey.has(key) ? cachedByKey.get(key) : undefined
  const [result, setResult] = useState<{ key: string; catalogue: HarnessCommandCatalogue | null } | undefined>(() =>
    key !== undefined && cached !== undefined ? { key, catalogue: cached } : undefined,
  )
  useEffect(() => {
    setResult(current =>
      key !== undefined && current?.key === key
        ? current
        : authority && authority === cachedAuthority && key !== undefined && cachedByKey.has(key)
          ? { key, catalogue: cachedByKey.get(key) ?? null }
          : undefined,
    )
    if (!path || !body || !key) return
    let pending: CommandRead | undefined
    const release = () => {
      const request = pending
      if (!request) return
      pending = undefined
      request.readers--
      if (request.readers === 0 && pendingReads.get(key) === request) {
        pendingReads.delete(key)
        request.controller.abort()
      }
    }
    const read = () => {
      if (document.hidden || pending) return
      const request = readCommands(api, key, path, body)
      request.readers++
      pending = request
      void request.result.then(catalogue => {
        if (pending !== request) return
        release()
        rememberCatalogue(authority, key, targetKey, catalogue)
        setResult({ key, catalogue })
      })
    }
    const visibility = () => {
      if (document.hidden) release()
      else read()
    }
    read()
    // Filesystem changes need not produce a snapshot. Refresh the hint while drafting, without polling settled sessions.
    const timer = poll ? window.setInterval(read, 30_000) : undefined
    document.addEventListener('visibilitychange', visibility)
    return () => {
      release()
      if (timer !== undefined) window.clearInterval(timer)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [path, body, key, targetKey, authority, poll, api])
  // Effect cleanup follows rendering: an old selection must already be hidden in the first render of its successor.
  const settledResult =
    key !== undefined && result?.key === key
      ? result.catalogue
      : authority && authority === cachedAuthority && key !== undefined && cachedByKey.has(key)
        ? cachedByKey.get(key)
        : undefined
  const settled =
    key !== undefined && (result?.key === key || (Boolean(authority) && authority === cachedAuthority && cachedByKey.has(key)))
  return {
    catalogue: settled ? (settledResult ?? undefined) : undefined,
    loading: key !== undefined && !settled,
  }
}

export function useHarnessCommands(
  input: DraftCommands | undefined,
  scope: string,
  options?: string | HarnessCommandsOptions,
): HarnessCommandCatalogue | undefined {
  return useHarnessCommandsState(input, scope, options).catalogue
}
