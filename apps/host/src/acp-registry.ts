/**
 * Host service for the official ACP Agent Registry (`GET /link/api/acp-registry`).
 *
 * Defaults to `BUNDLED_ACP_REGISTRY` offline (and in test Hosts without `acpRegistry` configured). When enabled,
 * `?refresh=1` fetches the fixed HTTPS registry document through `egressFetch` (`redirect: 'manual'`,
 * `credentials: 'omit'`, 8 s timeout, 512 KiB cap), parses and sanitizes it through `parseAcpRegistryDocument`, and
 * caches the snapshot in memory for 6 hours with a 60-second refresh floor. No package manager (`npx`, `uvx`) or binary
 * download is ever executed.
 */
import { basename } from 'node:path'
import {
  ACP_REGISTRY_URL,
  BUNDLED_ACP_REGISTRY,
  parseAcpRegistryDocument,
  type AcpRegistryEntry,
  type AcpRegistryItem,
  type AcpRegistryResponse,
} from '@latch-code/protocol'
import { cachedResolveCommand, type AgentRecord } from '@latch-code/harness-acp'
import { isoTime } from '@latch-code/core/node-kit'
import type { FetchLike } from './egress.ts'

const CACHE_TTL_MS = 6 * 60 * 60_000
const REFRESH_FLOOR_MS = 60_000
const FETCH_TIMEOUT_MS = 8_000
const MAX_REGISTRY_BYTES = 512 * 1024

async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return undefined
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > limit) return undefined
      chunks.push(next.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    return undefined
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export interface AcpRegistryServiceOptions {
  fetch?: FetchLike
  now: () => number
  locate?: (command: string) => string | undefined
}

export class AcpRegistryService {
  private cached?: { version: string; entries: readonly AcpRegistryEntry[]; updatedAt: string; fetchedAt: number }
  private lastAttemptAt?: number
  private inflight?: Promise<string | undefined>
  private readonly locate: (command: string) => string | undefined

  constructor(private readonly options: AcpRegistryServiceOptions) {
    this.locate = options.locate ?? cachedResolveCommand
  }

  get refreshAvailable(): boolean {
    return this.options.fetch !== undefined
  }

  async read(input: { refresh?: boolean; agents: readonly AgentRecord[] }): Promise<AcpRegistryResponse> {
    let refreshError: string | undefined
    if (input.refresh) {
      if (!this.options.fetch) {
        refreshError = '当前运行环境未开启在线刷新，显示内置快照'
      } else {
        const now = this.options.now()
        const staleEnough = this.lastAttemptAt === undefined || now - this.lastAttemptAt >= REFRESH_FLOOR_MS
        if (staleEnough || this.inflight) {
          refreshError = await this.refresh()
        }
      }
    } else if (this.cached && this.options.now() - this.cached.fetchedAt > CACHE_TTL_MS) {
      // Keep the last successful remote snapshot while still legible, or let an explicit refresh update it.
    }

    const active = this.cached ?? {
      version: BUNDLED_ACP_REGISTRY.version,
      entries: BUNDLED_ACP_REGISTRY.entries,
      updatedAt: undefined,
    }
    const items: AcpRegistryItem[] = active.entries.map(entry => {
      const found = this.locate(entry.command) !== undefined
      const configured = input.agents.find(
        agent =>
          (entry.presetId !== undefined && agent.presetId === entry.presetId && agent.accountDirectory === undefined)
          || agent.id === entry.id
          || (agent.accountDirectory === undefined && basename(agent.command.replace(/\\/gu, '/')) === entry.command),
      )
      return {
        ...entry,
        detected: { found },
        ...(configured ? { configuredAgentId: configured.id } : {}),
      }
    })

    return {
      version: active.version,
      source: this.cached ? 'remote' : 'bundled',
      ...(active.updatedAt ? { updatedAt: active.updatedAt } : {}),
      refreshAvailable: this.refreshAvailable,
      ...(refreshError ? { refreshError } : {}),
      agents: items,
    }
  }

  private refresh(): Promise<string | undefined> {
    if (this.inflight) return this.inflight
    this.lastAttemptAt = this.options.now()
    const run = (async (): Promise<string | undefined> => {
      const fetchFn = this.options.fetch
      if (!fetchFn) return '当前运行环境未开启在线刷新，显示内置快照'
      try {
        const response = await fetchFn(ACP_REGISTRY_URL, {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (response.status < 200 || response.status >= 300) {
          await response.body?.cancel().catch(() => {})
          return '同步官方注册表失败，已保留当前快照'
        }
        const json = await readBoundedJson(response, MAX_REGISTRY_BYTES)
        const parsed = parseAcpRegistryDocument(json)
        if (!parsed) return '官方注册表格式无效，已保留当前快照'
        const at = this.options.now()
        this.cached = {
          version: parsed.version,
          entries: parsed.entries,
          updatedAt: isoTime(at),
          fetchedAt: at,
        }
        return undefined
      } catch {
        return '同步官方注册表超时或无法连接，已保留当前快照'
      }
    })().finally(() => {
      if (this.inflight === run) this.inflight = undefined
    })
    this.inflight = run
    return run
  }
}
