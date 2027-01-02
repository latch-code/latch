import type { SessionCommand, SessionCommandScope } from './sessions.ts'
import { scalarUtf8Length } from './task-delta.ts'

export const MAX_SESSION_COMMANDS = 500
export const MAX_SESSION_COMMANDS_BYTES = 65_536
const MAX_ALIASES = 16
/** What one description may take while the whole list still fits, tried in order; the last leaves them out. */
const DESCRIPTION_STEPS = [300, 160, 80, 40, 0] as const

const SCOPES: ReadonlySet<string> = new Set<SessionCommandScope>(['project', 'user', 'plugin', 'mcp'])
const FIELDS: ReadonlySet<string> = new Set(['name', 'description', 'inputHint', 'idleOnly', 'aliases', 'scope', 'inline'])
const NAME = /^[^\s\u0000-\u001f\u007f]{1,100}$/u

/** A name a client can type after `/` and a Harness can read back as one word. */
export const isCommandName = (value: unknown): value is string =>
  typeof value === 'string' && NAME.test(value) && scalarUtf8Length(value) !== undefined

/**
 * A bounded command list, whole or not at all: a private or unknown field makes it unusable, never something to forward.
 * Written by `boundSessionCommands`, and before it by versions that kept up to 1000 units of a description.
 */
export function readSessionCommands(value: unknown): SessionCommand[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_SESSION_COMMANDS) return undefined
  const result: SessionCommand[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !FIELDS.has(key))) return undefined
    const { name, description, inputHint, idleOnly, aliases, scope, inline } = item as Record<string, unknown>
    if (
      !isCommandName(name)
      || (description !== undefined && (typeof description !== 'string' || description.length > 1000))
      || (inputHint !== undefined && (typeof inputHint !== 'string' || inputHint.length > 500))
      || (idleOnly !== undefined && idleOnly !== true)
      || (aliases !== undefined && (!Array.isArray(aliases) || aliases.length > MAX_ALIASES || !aliases.every(isCommandName)))
      || (scope !== undefined && (typeof scope !== 'string' || !SCOPES.has(scope)))
      || (inline !== undefined && inline !== true)
    )
      return undefined
    result.push({
      name,
      ...(description === undefined ? {} : { description: description as string }),
      ...(inputHint === undefined ? {} : { inputHint: inputHint as string }),
      ...(idleOnly ? { idleOnly: true as const } : {}),
      ...(aliases === undefined ? {} : { aliases: [...(aliases as string[])] }),
      ...(scope === undefined ? {} : { scope: scope as SessionCommandScope }),
      ...(inline ? { inline: true as const } : {}),
    })
  }
  return result
}

const clip = (text: string, limit: number): string => {
  if (text.length <= limit) return text
  const end = limit - 1
  const low = text.charCodeAt(end)
  // Never half of a pair: the list is written as UTF-8.
  return `${text.slice(0, low >= 0xdc00 && low <= 0xdfff ? end - 1 : end)}…`
}
const bytesOf = (list: readonly SessionCommand[]): number => scalarUtf8Length(JSON.stringify(list)) ?? Number.POSITIVE_INFINITY
const WHERE: Readonly<Record<SessionCommandScope, number>> = { project: 1, user: 1, plugin: 2, mcp: 2 }

/**
 * The list a session keeps and its clients show: the Harness's own commands first, then the project's and the person's,
 * then those of plugins and MCP servers, each in the order reported. Too long a list shortens every description alike
 * before it drops a command.
 */
export function boundSessionCommands(reported: readonly SessionCommand[]): SessionCommand[] {
  const ordered = reported
    .map((command, index) => ({ command, index, group: command.scope ? WHERE[command.scope] : 0 }))
    .sort((a, b) => a.group - b.group || a.index - b.index)
    .slice(0, MAX_SESSION_COMMANDS)
    .map(({ command }) => ({
      ...command,
      ...(command.inputHint === undefined ? {} : { inputHint: clip(command.inputHint, 200) }),
      ...(command.aliases ? { aliases: command.aliases.slice(0, MAX_ALIASES) } : {}),
    }))
  let kept: SessionCommand[] = []
  for (const limit of DESCRIPTION_STEPS) {
    kept = ordered.map(({ description, ...command }) =>
      description === undefined || !limit ? command : { ...command, description: clip(description, limit) },
    )
    if (bytesOf(kept) <= MAX_SESSION_COMMANDS_BYTES) return kept
  }
  while (kept.length && bytesOf(kept) > MAX_SESSION_COMMANDS_BYTES) kept = kept.slice(0, Math.floor(kept.length * 0.9))
  return kept
}
