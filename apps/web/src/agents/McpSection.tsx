import { useCallback, useEffect, useRef, useState } from 'react'
import type { HarnessInfo, McpServerView, McpServersResponse } from '@latch-code/protocol'
import { Hint, InlineNotice, Loading, Switch } from '@latch-code/ui'
import { inlineError, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import type { DeviceAccess } from '../core/permissions.ts'
import { McpStatusWord } from '../settings/mcpStatus.tsx'
import { defineCopy } from '../core/i18n.ts'
import { useMounted } from '../hooks/useMounted.ts'
import { currentAgentDataAuthority, registerAgentDataCache } from './useAgentData.ts'

const COPY = defineCopy(
  {
    builtInRemote: '内置 Harness 只用远程地址',
    unsupported: '这个 Harness 不接收 MCP 服务器',
    builtInDetail:
      '命令交给 Claude Agent、Codex 等外部 Harness；内置 Harness 要由 Latch 自己在这台 Mac 上运行命令，尚未实现。远程地址由 Latch 调用，每次都要你确认。',
    piDetail: 'pi 的 RPC 模式不接收 MCP 服务器。',
    settings: '在设置 › MCP 里添加',
    settingsDetail: '这个 Agent 的会话每次启动时拿到这里列出的服务器。挂上或取下只改服务器的「用在」。',
    loading: '正在读取 MCP 服务器',
    empty: '没有 MCP 服务器',
    all: '所有会话',
    useFor: (name: string) => `${name} 用在这个 Agent`,
  },
  {
    builtInRemote: 'The built-in Harness uses remote addresses',
    unsupported: 'This Harness cannot receive MCP servers',
    builtInDetail:
      'External Harnesses such as Claude Agent and Codex run commands. To support commands in the built-in Harness, Latch would need to run them on this Mac. That support is not implemented yet. Latch calls remote servers and asks you each time.',
    piDetail: 'pi’s RPC mode does not accept MCP servers.',
    settings: 'Add in Settings › MCP',
    settingsDetail:
      'This Agent’s sessions receive these servers when they start. Adding or removing a server changes where that server is used.',
    loading: 'Loading MCP servers',
    empty: 'No MCP servers',
    all: 'All sessions',
    useFor: (name: string) => `Use ${name} for this Agent`,
  },
)

/** The servers an Agent's sessions get: used in every session, or chosen for it. */
export function agentServers(servers: readonly McpServerView[], agentId: string): McpServerView[] {
  return servers.filter(server => server.scope.all || server.scope.agents.includes(agentId))
}

/** What of Latch's servers this Agent's Harness does not get, or undefined when it gets them all. */
export function harnessNote(harness: HarnessInfo | undefined, builtin: boolean): string | undefined {
  if (!harness || harness.skills === 'server') return undefined
  return builtin ? COPY.builtInRemote : COPY.unsupported
}

let cachedMcpServers: { authority: string; value: McpServersResponse } | undefined
registerAgentDataCache(() => {
  cachedMcpServers = undefined
})

/**
 * 「MCP」 of an Agent's profile: the servers its sessions get, each with its state; 所有会话 ones say so. The desktop app
 * on this Mac puts a server on this Agent or takes it off, which changes the server's 「用在」 and asks nothing. Adding a
 * server is in 设置 › MCP.
 */
export function McpSection({
  agentId,
  harness,
  builtin,
  access,
  disabled,
  assignable = true,
  onAttached,
}: {
  agentId: string
  harness: HarnessInfo | undefined
  builtin: boolean
  access: Pick<DeviceAccess, 'local' | 'admin' | 'scopes'>
  disabled: boolean
  /** False for a kept 通用: a server's scope names only `agt_` IDs, so it receives the servers scoped to every session. */
  assignable?: boolean
  /** Whether any server was put on this Agent, once the list is read: what its fold opens for. */
  onAttached?: (attached: boolean) => void
}) {
  const api = useApi()
  const authority = currentAgentDataAuthority()
  const [data, setData] = useState<McpServersResponse | null>(() =>
    authority && cachedMcpServers?.authority === api.scope + authority ? cachedMcpServers.value : null,
  )
  const [error, setError] = useState('')
  /** Per-server optimistic toggle intent so switches respond on Frame 0 without disabling siblings. */
  const [optimistic, setOptimistic] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const serversRef = useRef<Map<string, McpServerView>>(new Map())
  const queueRef = useRef<Map<string, { wanted: boolean; running: boolean }>>(new Map())
  const mounted = useMounted()
  useEffect(() => {
    if (!data) return
    const next = new Map<string, McpServerView>()
    for (const server of data.servers) next.set(server.id, server)
    serversRef.current = next
  }, [data])

  const attached = data?.servers.some(server => !server.scope.all && server.scope.agents.includes(agentId)) ?? false
  useEffect(() => onAttached?.(attached), [attached, onAttached])

  const canRead = access.scopes.has('view')
  const canAttach = assignable && access.local && access.admin
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await api<McpServersResponse>('mcp/servers', { signal })
        if (signal?.aborted || !mounted.current) return
        const currentAuthority = currentAgentDataAuthority()
        if (currentAuthority) cachedMcpServers = { authority: api.scope + currentAuthority, value: response }
        setData(response)
      } catch (cause) {
        if (!signal?.aborted && mounted.current) setError(inlineError(cause))
      }
    },
    [api],
  )
  useEffect(() => {
    if (!canRead) return
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [canRead, load])

  const drainServer = useCallback(
    async (serverId: string) => {
      const slot = queueRef.current.get(serverId)
      if (!slot || slot.running) return
      slot.running = true
      while (mounted.current) {
        const target = slot.wanted
        const latest = serversRef.current.get(serverId)
        if (!latest) break
        const currentlyOn = latest.scope.agents.includes(agentId)
        if (currentlyOn === target) break
        try {
          const agents = target ? [...latest.scope.agents, agentId] : latest.scope.agents.filter(id => id !== agentId)
          const reply = await api<{ server?: McpServerView }>(`mcp/servers/${encodeURIComponent(serverId)}`, {
            method: 'PATCH',
            body: { requestId: newRequestId(), baseRevision: latest.revision, scope: { ...latest.scope, agents } },
          })
          if (!mounted.current) return
          if (reply.server) {
            const updated = reply.server
            serversRef.current.set(serverId, updated)
            setData(previous => {
              if (!previous) return previous
              const next: McpServersResponse = {
                ...previous,
                servers: previous.servers.map(item => (item.id === serverId ? updated : item)),
              }
              const currentAuthority = currentAgentDataAuthority()
              if (currentAuthority) cachedMcpServers = { authority: api.scope + currentAuthority, value: next }
              return next
            })
          } else {
            await load()
          }
        } catch (cause) {
          if (mounted.current) setError(inlineError(cause))
          break
        }
      }
      slot.running = false
      queueRef.current.delete(serverId)
      if (mounted.current) {
        setOptimistic(previous => {
          if (!previous.has(serverId)) return previous
          const next = new Map(previous)
          next.delete(serverId)
          return next
        })
      }
    },
    [api, agentId, load],
  )

  if (!canRead) return null
  const note = harnessNote(harness, builtin)
  if (data === null) {
    return (
      <div className="agent-profile-section agent-mcp" aria-label="MCP" role="group">
        <header className="agent-profile-heading">
          <h3>MCP</h3>
          {note ? (
            <Hint label={note}>{builtin ? COPY.builtInDetail : COPY.piDetail}</Hint>
          ) : (
            <Hint label={COPY.settings}>{COPY.settingsDetail}</Hint>
          )}
        </header>
        <div className="agent-mcp-card">
          <div className="agent-mcp-empty">
            <Loading label={COPY.loading} />
          </div>
        </div>
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
      </div>
    )
  }

  const effectiveChosen = (server: McpServerView) =>
    optimistic.has(server.id) ? optimistic.get(server.id)! : server.scope.agents.includes(agentId)
  // Keep list ordering stable while toggling so rows never jump from top to bottom mid-click.
  const ordered = canAttach ? data.servers : agentServers(data.servers, agentId)
  const attach = (server: McpServerView, on: boolean) => {
    setError('')
    setOptimistic(previous => new Map(previous).set(server.id, on))
    const existing = queueRef.current.get(server.id)
    if (existing) {
      existing.wanted = on
    } else {
      queueRef.current.set(server.id, { wanted: on, running: false })
    }
    void drainServer(server.id)
  }
  return (
    <div className="agent-profile-section agent-mcp" aria-label="MCP" role="group">
      <header className="agent-profile-heading">
        <h3>MCP</h3>
        {note ? (
          <Hint label={note}>{builtin ? COPY.builtInDetail : COPY.piDetail}</Hint>
        ) : (
          <Hint label={COPY.settings}>{COPY.settingsDetail}</Hint>
        )}
      </header>
      <div className="agent-mcp-card">
        {ordered.length === 0 ? (
          <p className="agent-mcp-empty">{COPY.empty}</p>
        ) : (
          <ul className="agent-mcp-list">
            {ordered.map(server => {
              const chosen = effectiveChosen(server)
              const active = server.scope.all || chosen
              return (
                <li key={server.id} data-mcp-server={server.name} data-dim={!active || !server.enabled ? '' : undefined}>
                  <span className="agent-mcp-name">{server.name}</span>
                  {server.scope.all ? <span className="agent-mcp-tag">{COPY.all}</span> : <McpStatusWord server={server} />}
                  {canAttach && !server.scope.all && (
                    <Switch
                      label={COPY.useFor(server.name)}
                      checked={chosen}
                      disabled={disabled}
                      onCheckedChange={on => attach(server, on)}
                    />
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </div>
  )
}
