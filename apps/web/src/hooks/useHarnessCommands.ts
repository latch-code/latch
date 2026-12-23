import { useEffect, useState } from 'react'
import type { HarnessCommandCatalogue, ModelRef, TaskMode } from '@latch-code/protocol'
import type { HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'

interface DraftCommands {
  harnessId: string
  workspaceId?: string
  mode: TaskMode
  model?: ModelRef
  config?: Array<{ configId: string; value: string }>
  worktree?: boolean
}

interface CommandRead {
  controller: AbortController
  result: Promise<HarnessCommandCatalogue | null>
  readers: number
}

const pendingReads = new Map<string, CommandRead>()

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
): { catalogue: HarnessCommandCatalogue | undefined; loading: boolean } {
  const api = useApi()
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
  const [result, setResult] = useState<{ key: string; catalogue: HarnessCommandCatalogue | null }>()
  useEffect(() => {
    setResult(undefined)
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
        setResult({ key, catalogue })
      })
    }
    const visibility = () => {
      if (document.hidden) release()
      else read()
    }
    read()
    // Filesystem changes need not produce a snapshot. Refresh the hint, without disturbing the draft or menu while waiting.
    const timer = window.setInterval(read, 30_000)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      release()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [path, body, key, api])
  // Effect cleanup follows rendering: an old selection must already be hidden in the first render of its successor.
  const settled = key !== undefined && result?.key === key
  return {
    catalogue: settled ? (result.catalogue ?? undefined) : undefined,
    loading: key !== undefined && !settled,
  }
}

export function useHarnessCommands(input: DraftCommands | undefined, scope: string): HarnessCommandCatalogue | undefined {
  return useHarnessCommandsState(input, scope).catalogue
}
