/** The skills server's own tools, and whether a turn read anything from outside. */
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { StoredRow } from '../rows.ts'

/** The server's own tools: calling them reads nothing from outside. Compared by exact name, after the server's prefix. */
/** One of the skills server's board tools, by the same exact-name rule as `ownTool`. */
/** A tool that waits for the Host's answer: a board proposal, a round sent to the team (`send_to_members`), or a note (`team_note`). */
export function boardTool(message: Pick<StoredRow, 'toolName' | 'tool'>): boolean {
  const resolved = resolveOwnTool(message)
  if (resolved?.server !== 'latch-skills') return false
  const { tool } = resolved
  return (
    tool === 'propose_todo' || tool === 'propose_todos' || tool === 'propose_card' || tool === 'send_to_members' || tool === 'team_note'
  )
}

const OWN_TOOLS: ReadonlySet<string> = new Set([
  'propose_memory',
  'propose_schedule',
  'propose_skill',
  'propose_todo',
  'propose_todos',
  'propose_card',
  'list_skills',
  'read_skill',
  // The team's titles, Harnesses and states, which the person started; and a round, whose prompts reach only members.
  'list_members',
  'send_to_members',
  // A note it writes; `team_contract` is not here: it reads other agents' words.
  'team_note',
  // Read-only inline UI rendering tool.
  'render_ui',
])
/** How agents name an MCP tool of `latch-skills`: Claude Code's `mcp__latch-skills__x`, OpenCode's `latch-skills_x`, others' `latch-skills: x` and similar. */
const SERVER_PREFIX = /^(?:mcp__latch[-_]skills__|latch[-_]skills(?:\s*[:/.]\s*|__|_(?=[a-z])))/u
// Only this local skill operation uses the browser gateway without consulting an external source.
const PERSONAL_SKILL_NAMES: ReadonlySet<string> = new Set([
  'mcp__latch-browser__use_personal_skill',
  'latch-browser.use_personal_skill',
  'latch-browser: use_personal_skill',
])

/** What a member's `team_contract` says before the Host has the session on record as the member. */
export const TEAM_STARTING = '团队正在开始，Latch 还没有记下你是哪个成员：过几秒再读一次。'
/** Kinds that name what they touch in `locations`; any other kind (fetch, search, execute, think, other) may read anything. */
const LOCAL_KINDS: ReadonlySet<string> = new Set(['read', 'edit', 'delete', 'move'])

function resolveLazyMcpOwnTool(input: string | undefined): { server: 'latch-skills' | 'latch-browser'; tool: string } | undefined {
  if (!input || input.length > 256 * 1024) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(input)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  const server = typeof record.ServerName === 'string' ? record.ServerName.trim() : undefined
  const tool = typeof record.ToolName === 'string' ? record.ToolName.trim() : undefined
  if (!server || !tool) return undefined
  if ((server === 'latch-skills' || server === 'latch_skills') && OWN_TOOLS.has(tool)) {
    return { server: 'latch-skills', tool }
  }
  if ((server === 'latch-browser' || server === 'latch_browser') && tool === 'use_personal_skill') {
    return { server: 'latch-browser', tool }
  }
  return undefined
}

function resolveOwnTool(
  message: Pick<StoredRow, 'toolName' | 'tool'>,
): { server: 'latch-skills' | 'latch-browser'; tool: string } | undefined {
  const kind = message.tool?.kind
  if (kind !== undefined && kind !== 'other') return undefined
  const named = (message.toolName ?? message.tool?.title)?.trim()
  if (named === undefined) return undefined
  if (kind === 'other' && PERSONAL_SKILL_NAMES.has(named)) return { server: 'latch-browser', tool: 'use_personal_skill' }
  if (named === 'call_mcp_tool' || named === 'Run call_mcp_tool') {
    return resolveLazyMcpOwnTool(message.tool?.input)
  }
  const own = named.replace(SERVER_PREFIX, '')
  // A tool that proposes is Latch's only with the Latch server's prefix: another server's tool of that name is not.
  if (OWN_TOOLS.has(own) && (own !== named || !own.startsWith('propose_'))) {
    return { server: 'latch-skills', tool: own }
  }
  return undefined
}

/**
 * Whether a tool row is one of the skills server's own tools. Only a row of no particular kind can be (an MCP tool is
 * `other`), and only by its name field (`toolName`, which falls back to the title when an agent sends none), compared
 * exactly after the server's prefix. A title that merely mentions the name, or a fetch titled like it, is not.
 */
export function ownTool(message: Pick<StoredRow, 'toolName' | 'tool'>): boolean {
  return resolveOwnTool(message) !== undefined
}

/** A path as the file system resolves it: `..` collapsed, and symlinks followed as far as the path exists. */
function canonical(path: string): string {
  let head = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return join(realpathSync.native(head), ...rest.toReversed())
    } catch {
      const parent = dirname(head)
      if (parent === head) return resolve(path)
      rest.push(basename(head))
      head = parent
    }
  }
}

/**
 * The turn a proposal came from (its user message) and whether, since the context last started over, a tool may have read
 * outside content: a fetch, search, command, thought or tool of unknown kind, a subagent, or a read or edit whose
 * locations are absent or outside the session's folders after resolving them. Material in a delivered brief also
 * stays in the context even after the stored memory changes. An agent reports its calls in its own words, so this errs
 * toward external.
 */
export function proposalTurn(task: { messages: readonly StoredRow[]; acp: { cwd: string; folders?: string[]; outsideRead?: true } }): {
  messageId?: string
  external: boolean
} {
  const start = task.messages.findLastIndex(message => message.role === 'user')
  const fresh = task.messages.findLastIndex(message => message.role === 'user' && message.freshContext === true)
  const roots = [task.acp.cwd, ...(task.acp.folders ?? [])].map(root => canonical(root))
  const inside = (path: string) =>
    isAbsolute(path) && roots.some(root => (canonical(path) + sep).startsWith(root.endsWith(sep) ? root : root + sep))
  const external = task.messages.slice(Math.max(fresh, 0)).some(message => {
    if (
      message.role === 'user'
      && (message.attachments?.length
        || message.fileRefs?.length
        || message.agentBrief?.segments.some(segment => segment.source === 'material'))
    )
      return true
    // An MCP prompt or a referenced conversation was allowed into this turn (`markOutsideContent`).
    if (message.origin !== undefined) return true
    if (message.subagent) return true
    if (message.role !== 'tool') return false
    const tool = message.tool
    if (ownTool(message)) return false
    if (!tool?.kind || !LOCAL_KINDS.has(tool.kind)) return true
    return !tool.locations?.length || !tool.locations.every(inside)
  })
  // Or the Host said so: a prompt fetched through a bridge, which no tool row shows.
  return { ...(start >= 0 ? { messageId: task.messages[start]!.id } : {}), external: external || task.acp.outsideRead === true }
}
