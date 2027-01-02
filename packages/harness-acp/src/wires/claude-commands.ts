/** Claude Code's own commands as the Agent SDK lists them, read into the entries of `available_commands_update`. */
import { z } from 'zod'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import type { SessionCommandScope } from '@latch-code/protocol'
import { truncateUnits } from '../mapping.ts'
import { availableCommand, COMMAND_REPORT_LIMIT, type AvailableCommand } from '../protocol.ts'

export type ClaudeCommand = AvailableCommand & { aliases?: string[]; scope?: SessionCommandScope; inline?: true }

const optional = z.string().optional().catch(undefined)
const row = z.object({
  name: z.string(),
  description: optional,
  /** The short form for a menu, where `description` is written for the model. */
  menuDescription: optional,
  /** What ends `description` to say whose the command is (` (project)`), which its scope says already. */
  descriptionEnding: optional,
  argumentHint: optional,
  aliases: z.array(z.unknown()).max(50).optional().catch(undefined),
  builtin: z.boolean().optional().catch(undefined),
  source: optional,
})
type Row = z.infer<typeof row>

/**
 * Commands Claude itself keeps for its terminal menu that still answer when typed (2.1.358). They stay in the report, so
 * that typed they go out as commands, and the profile leaves them out of the menu; any other terminal command is dropped.
 */
const TYPED_TERMINAL_COMMANDS: readonly string[] = ['color', 'doctor', 'focus', 'reload-plugins']

const MCP_ENDING = ' (MCP)'
const bare = (name: string) => name.replace(/^\//u, '')

/**
 * An MCP prompt is listed as `server:prompt (MCP)`, which only a menu can send. Typed, it is `mcp__server__prompt`, the
 * form a session's `init` names; the bare `server:prompt` reaches the model as words.
 */
function mcpInvocation(name: string): string | undefined {
  const label = name.slice(0, -MCP_ENDING.length)
  const at = label.lastIndexOf(':')
  return at > 0 ? `mcp__${label.slice(0, at).replace(/[^\w-]/gu, '_')}__${label.slice(at + 1)}` : undefined
}

/** Whose a command is, only where the row says it: what is left without one counts as Claude's own. */
function scopeOf({ name, builtin, source }: Row): SessionCommandScope | undefined {
  if (name.endsWith(MCP_ENDING)) return 'mcp'
  if (builtin) return undefined
  if (source === 'project') return 'project'
  // Synced ones are the person's own, from their account.
  if (source === 'user' || source === 'synced') return 'user'
  return source === undefined && name.includes(':') ? 'plugin' : undefined
}

function command(item: Row): ClaudeCommand | undefined {
  const scope = scopeOf(item)
  const name = scope === 'mcp' ? mcpInvocation(item.name) : item.name
  if (!name) return undefined
  const ending = item.descriptionEnding
  const said = item.menuDescription ?? item.description
  const description = ending && said?.endsWith(ending) ? said.slice(0, -ending.length) : said
  const aliases = item.aliases?.flatMap(alias => (typeof alias === 'string' ? [bare(alias)] : []))
  const read = availableCommand.safeParse({
    name,
    // Redacted before the cut: a credential split at the boundary no longer matches its pattern.
    ...(description ? { description: truncateUnits(redactKnownSecrets(description), 1000) } : {}),
    ...(item.argumentHint ? { input: { hint: truncateUnits(redactKnownSecrets(item.argumentHint), 500) } } : {}),
  })
  return read.success ? { ...read.data, ...(aliases?.length ? { aliases } : {}), ...(scope ? { scope } : {}) } : undefined
}

/** The SDK's detailed rows (`initializationResult`, `commands_changed`). */
export function claudeCommands(rows: readonly unknown[]): ClaudeCommand[] {
  return rows.slice(0, COMMAND_REPORT_LIMIT).flatMap(item => {
    const read = row.safeParse(item)
    const internal = read.success && read.data.builtin === true && /^\/?__/u.test(read.data.name)
    const parsed = read.success && !internal ? command({ ...read.data, name: bare(read.data.name) }) : undefined
    return parsed ? [parsed] : []
  })
}

/**
 * What a session's `init` adds: it only names commands, so it completes the detailed list and never replaces it. An MCP
 * prompt goes by the name `init` gives, so one it does not name is left out.
 */
export function withInitNames(listed: readonly ClaudeCommand[], names: readonly unknown[]): ClaudeCommand[] {
  const known = new Set(listed.flatMap(item => [item.name, ...(item.aliases ?? [])]))
  return [
    ...listed.filter(item => item.scope !== 'mcp' || !names.length || names.includes(item.name)),
    ...names.slice(0, COMMAND_REPORT_LIMIT).flatMap(item => {
      const name = typeof item === 'string' ? bare(item) : ''
      const read = availableCommand.safeParse({ name })
      // `__` marks Claude's internal ones, which the detailed list has too.
      if (!read.success || known.has(name) || name.startsWith('__')) return []
      known.add(name)
      return [{ name, ...(name.startsWith('mcp__') ? { scope: 'mcp' as const } : {}) }]
    }),
  ]
}

/**
 * The names a session's `init` gives as skills are the ones Claude's model calls: named anywhere in a message they are
 * carried out, one with `disable-model-invocation` too (checked on 2.1.358), where any other command after other words
 * is only words to it.
 */
export function skillNames(names: readonly unknown[]): Set<string> {
  return new Set(names.slice(0, COMMAND_REPORT_LIMIT).flatMap(item => (typeof item === 'string' ? [bare(item)] : [])))
}

export function withInline(listed: readonly ClaudeCommand[], skills: ReadonlySet<string>): ClaudeCommand[] {
  return skills.size ? listed.map(item => (skills.has(item.name) ? { ...item, inline: true as const } : item)) : [...listed]
}

export function withoutTerminal(listed: readonly ClaudeCommand[], terminal: ReadonlySet<string>): ClaudeCommand[] {
  return listed.filter(item => !terminal.has(item.name) || TYPED_TERMINAL_COMMANDS.includes(item.name))
}

const REVIEW = /^\/(code-review|review)(?:\s+([\s\S]*))?$/u

/**
 * Why a review is not sent: at the level `ultra` it runs in the cloud. The profile's rule sees that as the first word
 * only, and options can stand before it; the target comes after. A project's or person's own command of the name is not
 * asked about here: it has no cloud to run in.
 */
export function refusedReview(text: string): string | undefined {
  const [, name, args = ''] = REVIEW.exec(text) ?? []
  const level = args
    .toLowerCase()
    .split(/\s+/u)
    .find(word => !word.startsWith('--') && !/^\d+$/u.test(word))
  return level === 'ultra' ? `/${name} ultra 会在云端运行并另行计费，没有发送。` : undefined
}
