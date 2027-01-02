import type { PromptTemplate, SessionCommand, SessionSkill } from '@latch-code/protocol'
import { matchSlash, slashToken } from './slash-match.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    afterFirst: '第一条消息之后可用',
    unsupported: '这个 Harness 尚不支持',
    compact: '压缩上下文',
  },
  {
    afterFirst: 'Available after the first message',
    unsupported: 'This Harness does not support it yet',
    compact: 'Compact context',
  },
)

const RANDOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** How well a command answers what was typed, by its name, another name the Harness takes for it, or its description. */
function commandMatch(
  command: SessionCommand,
  query: string,
  direct = matchSlash(command.name, query, command.description)?.score ?? Infinity,
): { score: number; alias?: string } {
  let best: { score: number; alias?: string } = { score: direct }
  for (const alias of command.aliases ?? []) {
    const score = matchSlash(alias, query)?.score ?? Infinity
    if (score < best.score) best = { score, alias }
  }
  return best
}

export function slashMatches(draft: string, commands: readonly SessionCommand[]): SessionCommand[] {
  const token = slashToken(draft)
  if (!token) return []
  return commands
    .map((command, order) => ({ command, order, score: commandMatch(command, token.query).score }))
    .filter(item => Number.isFinite(item.score))
    .sort((a, b) => a.score - b.score || a.order - b.order)
    .map(item => item.command)
}

/** Latch's own actions, offered only with the built-in Harness (`hasLatchSlash`). They use existing UI handlers and are never sent. */
export interface SlashAction {
  name: string
  description: string
  /** `afterWords`: chosen after other words of the draft, which are then the argument. */
  run?(argument?: string, afterWords?: boolean): void
  text?: string
  unavailable?: string
  inputHint?: string
}

export interface SlashOption {
  recent?: true
  id: string
  kind: 'action' | 'template' | 'command' | 'skill'
  label: string
  description: string
  text: string
  score: number
  inputHint?: string
  /** The other name of the command that was typed, which its label does not show. */
  alias?: string
  run?: (argument?: string, afterWords?: boolean) => void
  unavailable?: true
  source?: string
  /**
   * Read only as the message's first word: chosen after other words it goes to the start, and they follow it. Absent for
   * what the Harness carries out wherever it stands (`SessionCommand.inline`, a `$name` skill) and for a template's text.
   */
  head?: true
}

export type SlashFilter = 'all' | SlashOption['kind']

export interface SlashContext {
  firstTurn?: boolean
  session?: boolean
  skills?: readonly SessionSkill[]
}
const ORDER = { command: 0, skill: 1, template: 2, action: 3 }
const SKILL_SCOPE = defineCopy(
  { project: '项目', user: '个人', system: '系统', admin: '管理', temporary: '临时' },
  { project: 'Project', user: 'Personal', system: 'System', admin: 'Administrator', temporary: 'Temporary' },
)
const COMMAND_SCOPE = defineCopy(
  { project: '项目', user: '个人', plugin: '插件', mcp: 'MCP' },
  { project: 'Project', user: 'Personal', plugin: 'Plugin', mcp: 'MCP' },
)

export function slashOptions(
  draft: string,
  commands: readonly SessionCommand[],
  templates: readonly PromptTemplate[],
  actions: readonly SlashAction[] = [],
  context: SlashContext = {},
  filter: SlashFilter = 'all',
): SlashOption[] {
  const token = slashToken(draft)
  if (!token) return []
  const query = token.query
  const skills = context.skills ?? []
  const withCommands = filter === 'all' || filter === 'command'
  const withSkills = filter === 'all' || filter === 'skill'
  const withActions = filter === 'all' || filter === 'action'
  // Keep the same deduplication and description fallback even when only one source is visible.
  const skillNames = new Set(withCommands ? skills.map(skill => skill.invocation) : [])
  const byInvocation = new Map<string, SessionCommand>()
  if (withSkills && skills.length)
    for (const command of commands) {
      const invocation = '/' + command.name
      if (!byInvocation.has(invocation)) byInvocation.set(invocation, command)
    }
  const score = (name: string, description: string) => (query ? (matchSlash(name, query, description)?.score ?? Infinity) : 0)
  const options: SlashOption[] = [
    ...(withCommands
      ? commands
          .filter(command => !actions.some(action => action.name === command.name))
          .filter(command => !skillNames.has('/' + command.name))
          .map(command => {
            const unavailable = context.firstTurn ? COPY.afterFirst : undefined
            return {
              id: 'command:' + command.name,
              kind: 'command' as const,
              label: '/' + command.name,
              description: unavailable ?? command.description ?? '',
              text: '/' + command.name + ' ',
              ...(query ? commandMatch(command, query) : { score: 0 }),
              ...(command.inputHint ? { inputHint: command.inputHint } : {}),
              ...(command.scope ? { source: COMMAND_SCOPE[command.scope] } : {}),
              ...(unavailable ? { unavailable: true as const } : {}),
              ...(command.inline ? {} : { head: true as const }),
            }
          })
      : []),
    ...(withSkills ? skills : []).map(skill => {
      const command = byInvocation.get(skill.invocation)
      const description = skill.description ?? command?.description ?? ''
      const named = score(skill.name, description)
      const direct = skill.invocation.startsWith('/skill:') ? Math.min(named, score(skill.invocation.slice(1), description)) : named
      return {
        id: 'skill:' + skill.invocation,
        kind: 'skill' as const,
        label: skill.invocation,
        description,
        text: skill.invocation + ' ',
        ...(command && query ? commandMatch(command, query, direct) : { score: direct }),
        ...(command?.inputHint ? { inputHint: command.inputHint } : {}),
        ...(skill.scope ? { source: SKILL_SCOPE[skill.scope] } : {}),
        // `$name` is found anywhere in a message; a skill taken by a slash is, unless its command says otherwise.
        ...(skill.invocation.startsWith('$') || command?.inline ? {} : { head: true as const }),
      }
    }),
    ...(filter === 'all' || filter === 'template' ? templates : []).map(template => {
      const slug = !RANDOM_ID.test(template.id)
      const description = template.content.split('\n').find(line => line.trim()) ?? ''
      return {
        id: 'template:' + template.id,
        kind: 'template' as const,
        label: slug ? '/' + template.id + ' · ' + template.name : '/' + template.name,
        description,
        text: template.content,
        score: slug ? Math.min(score(template.id, description), score(template.name, description)) : score(template.name, description),
      }
    }),
    ...(withActions
      ? actions.map(action => ({
          id: 'action:' + action.name,
          kind: 'action' as const,
          label: '/' + action.name,
          description: action.unavailable ?? action.description,
          text: action.text ?? '/' + action.name + ' ',
          score: Math.min(score(action.name, action.description), matchSlash(action.description, query)?.score === 3 ? 6 : Infinity),
          ...(action.inputHint ? { inputHint: action.inputHint } : {}),
          ...(action.run && !action.unavailable ? { run: action.run } : {}),
          ...(action.unavailable ? { unavailable: true as const } : {}),
          head: true as const,
        }))
      : []),
  ]
  // The unfiltered list belongs to the Harness. Explain a missing /compact only when the user asks for it.
  if (
    withCommands
    && context.session
    && query === 'compact'
    && !skillNames.has('/compact')
    && !commands.some(command => command.name === 'compact' || command.aliases?.includes('compact'))
  )
    options.push({
      id: 'command:compact',
      kind: 'command',
      label: '/compact',
      description: COPY.unsupported,
      text: '/compact ',
      score: score('compact', COPY.compact),
      unavailable: true,
      head: true,
    })
  return options
    .filter(option => Number.isFinite(option.score))
    .sort((a, b) =>
      query
        ? Number(!!a.unavailable) - Number(!!b.unavailable) || a.score - b.score || ORDER[a.kind] - ORDER[b.kind]
        : ORDER[a.kind] - ORDER[b.kind] || Number(!!a.unavailable) - Number(!!b.unavailable),
    )
}
