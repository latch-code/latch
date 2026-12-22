/**
 * Antigravity's own MCP servers (`agy mcp list`) and installed plugins (`agy plugin list --json`), read through its CLI
 * without starting any MCP server or model turn. Only public names, states and remote `http(s)` origins leave here: never
 * commands, arguments, paths, query strings, credentials or environment values.
 */
import { z } from 'zod'
import {
  isHarnessPluginName,
  looksSecret,
  MAX_HARNESS_PLUGINS,
  type HarnessMcpServer,
  type HarnessPluginReport,
} from '@latch-code/protocol'
import type { OwnMcpCommand, PluginReportCommand } from './types.ts'

const MAX_MCP_SERVERS = 200
const MCP_HEADER = /^NAME\s+TYPE\s+STATUS\s+COMMAND\/URL\s*$/u
const MCP_ROW = /^(\S+)\s+(\S+)\s+(enabled|disabled)\s+(.+)$/u
const REMOTE_TRANSPORTS = new Set(['http', 'sse', 'streamable-http', 'streamable_http'])

function remoteOrigin(target: string): string | undefined {
  try {
    const parsed = new URL(target.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.origin === 'null' ? undefined : parsed.origin
  } catch {
    return undefined
  }
}

export function readAntigravityMcpList(stdout: string): { servers: HarnessMcpServer[]; truncated?: true } | undefined {
  const trimmed = stdout.trim()
  if (trimmed === 'No MCP servers configured.') return { servers: [] }
  const lines = trimmed.split(/\r?\n/u).filter(line => line.trim().length > 0)
  if (!lines.length || !MCP_HEADER.test(lines[0]!)) return undefined
  const seen = new Set<string>()
  const servers: HarnessMcpServer[] = []
  let truncated = false
  for (const line of lines.slice(1)) {
    const match = MCP_ROW.exec(line.trim())
    if (!match) {
      truncated = true
      continue
    }
    const [, name, transport, status, target] = match
    if (!name || name.toLowerCase().startsWith('latch')) continue
    if (name.length > 128 || looksSecret(name)) {
      truncated = true
      continue
    }
    if (seen.has(name)) continue
    if (servers.length >= MAX_MCP_SERVERS) {
      truncated = true
      continue
    }
    seen.add(name)
    const origin = REMOTE_TRANSPORTS.has(transport!.toLowerCase()) ? remoteOrigin(target!) : undefined
    servers.push({
      name,
      state: status === 'disabled' ? 'disabled' : 'not-started',
      ...(origin ? { origin } : {}),
    })
  }
  return { servers, ...(truncated ? { truncated: true as const } : {}) }
}

const pluginEntry = z.object({
  name: z.string().max(512),
  enabled: z.boolean().optional(),
})
const pluginArray = z.array(pluginEntry).max(1_000)

export function readAntigravityPluginList(stdout: string): HarnessPluginReport | undefined {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch {
    return undefined
  }
  const parsed = pluginArray.safeParse(value)
  if (!parsed.success) return undefined
  const names = new Set<string>()
  let truncated = false
  for (const entry of parsed.data) {
    if (entry.enabled === false) continue
    if (!isHarnessPluginName(entry.name)) {
      truncated = true
      continue
    }
    if (names.has(entry.name)) continue
    if (names.size >= MAX_HARNESS_PLUGINS) {
      truncated = true
      continue
    }
    names.add(entry.name)
  }
  return { names: [...names], ...(truncated ? { truncated: true as const } : {}) }
}

export const antigravityOwnMcpCommand: OwnMcpCommand = {
  args: ['mcp', 'list'],
  env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  timeoutMs: 10_000,
  read: readAntigravityMcpList,
}

export const antigravityPluginCommand: PluginReportCommand = {
  args: ['plugin', 'list', '--json'],
  env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  timeoutMs: 10_000,
  read: readAntigravityPluginList,
}
