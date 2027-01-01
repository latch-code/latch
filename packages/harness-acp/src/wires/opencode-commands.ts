/**
 * What stands behind the commands OpenCode lists. Its list says a name and a description; the definition (`GET
 * /api/config` for its JSON files, the Markdown files of its command folders) also says that a command switches the
 * agent or the model, hands the work to a subagent, or runs shell commands before the prompt is even queued, which
 * OpenCode does without asking under any rule.
 */
import { readdirSync, realpathSync } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import type { SessionCommandScope, SessionSkill } from '@latch-code/protocol'
import { clip, truncateUnits } from '../mapping.ts'
import type { Json } from './opencode-events.ts'
import { isRecord } from './process.ts'

export interface CommandDefinition {
  scope: 'project' | 'user'
  agent?: string
  model?: string
  subagent?: boolean
  /** The shell commands its template runs, as written. */
  shell: string[]
  /** Its file is there but Latch could not read what it runs. */
  unread?: true
}

export interface CommandDefinitions {
  known: ReadonlyMap<string, CommandDefinition>
  /** False when OpenCode loads commands from somewhere Latch could not read, so a name not in `known` proves nothing. */
  complete: boolean
}

export interface ListedCommand {
  name: string
  description?: string
  scope?: SessionCommandScope
  hint?: string
}

/** The commands OpenCode 2.7.0 brings along itself. */
const OWN = new Set(['init', 'review', 'goal'])
const SHELL_BLOCK = /!`([^`]+)`/gu
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u
const KEYS = new Set(['description', 'agent', 'model', 'variant', 'subagent', 'subtask'])
const MAX_ENTRIES = 200
const MAX_COMMANDS = 1000
const MAX_FILES = 500
const MAX_FILE_BYTES = 256 * 1024
const MAX_DEPTH = 8

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

const shellBlocks = (template: string): string[] => Array.from(template.matchAll(SHELL_BLOCK), match => match[1]!)

interface Place {
  path: string
  scope: CommandDefinition['scope']
}

/**
 * Every folder OpenCode may load commands from, worked out here: a folder it reports is only read when it is one of
 * these, so nothing it says becomes a path.
 */
function commandPlaces(env: NodeJS.ProcessEnv, cwd: string): Map<string, Place> {
  const home = env.HOME || env.USERPROFILE || homedir()
  const config = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode')
  const places = new Map<string, Place>()
  const add = (path: string, scope: Place['scope']) => {
    const place = { path, scope }
    if (!places.has(path)) places.set(path, place)
    try {
      const real = realpathSync(path)
      if (!places.has(real)) places.set(real, place)
    } catch {
      /* Not there, so OpenCode reads nothing from it either. */
    }
  }
  for (const directory of [config, ...(env.OPENCODE_CONFIG_DIR ? [resolve(cwd, env.OPENCODE_CONFIG_DIR)] : [])]) {
    add(directory, 'user')
    try {
      for (const name of readdirSync(join(directory, 'project')).slice(0, MAX_FILES)) add(join(directory, 'project', name), 'user')
    } catch {
      /* No settings of the person's for single projects. */
    }
  }
  add(join(home, '.opencode'), 'user')
  add('/Library/Application Support/opencode', 'user')
  add('/etc/opencode', 'user')
  for (const start of new Set([cwd, realOr(cwd)]))
    for (let directory = start; ; directory = dirname(directory)) {
      add(join(directory, '.opencode'), 'project')
      if (dirname(directory) === directory) break
    }
  return places
}

function realOr(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The Markdown files of a folder's `command/` and `commands/`, links followed, in the order OpenCode reads them. */
async function commandFiles(directory: string): Promise<{ files: Array<{ name: string; path: string }>; complete: boolean }> {
  const files: Array<{ name: string; path: string }> = []
  const visited = new Set<string>()
  let complete = true
  const walk = async (root: string, folder: string, depth: number): Promise<void> => {
    let entries
    try {
      const real = await realpath(folder)
      if (visited.has(real)) return
      visited.add(real)
      entries = await readdir(folder, { withFileTypes: true })
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) complete = false
      return
    }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      let folderEntry = entry.isDirectory()
      if (entry.isSymbolicLink()) {
        const target = await stat(path).catch(() => undefined)
        if (!target) continue
        folderEntry = target.isDirectory()
      }
      if (folderEntry) {
        if (depth >= MAX_DEPTH) complete = false
        else await walk(root, path, depth + 1)
      } else if (entry.name.endsWith('.md')) {
        if (files.length >= MAX_FILES) complete = false
        else files.push({ name: relative(root, path).slice(0, -3), path })
      }
    }
  }
  for (const name of ['command', 'commands']) await walk(join(directory, name), join(directory, name), 1)
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { files, complete }
}

/** `sure`: the settings on top are of a plain kind Latch reads as OpenCode does; a file it cannot read, OpenCode skips. */
export function readCommandFile(content: string): Omit<CommandDefinition, 'scope'> & { sure: boolean } {
  const head = FRONTMATTER.exec(content)
  const fields = new Map<string, string>()
  let sure = head !== null || !content.startsWith('---')
  for (const line of head?.[1]!.split(/\r?\n/u) ?? []) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const match = /^([A-Za-z_]\w*):[ \t]*(.*)$/u.exec(line)
    const value = match?.[2]!.trim() ?? ''
    const quoted = /^(["'])(.*)\1$/u.exec(value)?.[2]
    if (!match || !KEYS.has(match[1]!) || !value || (quoted === undefined && (/^[[{|>&*!%@`"']/u.test(value) || /:\s|\s#/u.test(value)))) {
      sure = false
      continue
    }
    fields.set(match[1]!, quoted ?? value)
  }
  const flag = fields.get('subagent') ?? fields.get('subtask')
  const variant = fields.get('variant')
  const model = fields.get('model')
  return {
    sure,
    ...(fields.get('agent') ? { agent: fields.get('agent')! } : {}),
    ...(model ? { model: variant && !model.includes('#') ? `${model}#${variant}` : model } : {}),
    ...(flag === 'true' || flag === 'false' ? { subagent: flag === 'true' } : {}),
    // Taken from the whole file: a block in the settings runs nothing, and asking once too often is the safe side.
    shell: shellBlocks(content),
  }
}

function documentModel(value: unknown): string | undefined {
  if (typeof value === 'string') return str(value)
  if (!isRecord(value)) return undefined
  const id = str(value.model) ?? str(value.id)
  const provider = str(value.providerID)
  return id && provider ? `${provider}/${id}${str(value.variant) ? `#${str(value.variant)}` : ''}` : undefined
}

/** `entries`: OpenCode's answer about its configuration, lowest first; undefined when it gave none. */
export async function readCommandDefinitions(entries: unknown, env: NodeJS.ProcessEnv, cwd: string): Promise<CommandDefinitions> {
  const known = new Map<string, CommandDefinition>()
  const places = commandPlaces(env, cwd)
  const projects = new Set([...places.values()].flatMap(place => (place.scope === 'project' ? [place.path, dirname(place.path)] : [])))
  const persons = new Set([...places.values()].flatMap(place => (place.scope === 'user' ? [place.path, dirname(place.path)] : [])))
  const set = (name: string, definition: CommandDefinition, sure = true) => {
    const earlier = known.get(name)
    // A file OpenCode may have skipped leaves the one before it in force, whose shell commands would then run.
    if (!sure && earlier?.shell.length && !definition.shell.length) definition.shell = earlier.shell
    known.set(name, definition)
  }
  if (!Array.isArray(entries)) return { known, complete: false }
  let complete = entries.length <= MAX_ENTRIES
  for (const entry of entries.slice(0, MAX_ENTRIES)) {
    if (!isRecord(entry) || (entry.type !== 'document' && entry.type !== 'directory')) {
      complete = false
      continue
    }
    const path = typeof entry.path === 'string' ? entry.path : undefined
    if (entry.type === 'document') {
      const commands = isRecord(entry.info) && isRecord(entry.info.commands) ? Object.entries(entry.info.commands) : []
      if (commands.length > MAX_COMMANDS) complete = false
      const folder = path && dirname(path)
      const scope = folder && projects.has(folder) && !persons.has(folder) ? 'project' : 'user'
      for (const [name, value] of commands.slice(0, MAX_COMMANDS)) {
        const command: Json = isRecord(value) ? value : {}
        const template = typeof command.template === 'string' && command.template.length <= MAX_FILE_BYTES ? command.template : undefined
        const subagent = command.subagent ?? command.subtask
        const model = documentModel(command.model)
        set(name, {
          scope,
          ...(str(command.agent) ? { agent: str(command.agent)! } : {}),
          ...(model ? { model } : {}),
          ...(typeof subagent === 'boolean' ? { subagent } : {}),
          shell: template === undefined ? [] : shellBlocks(template),
          ...(template === undefined ? { unread: true as const } : {}),
        })
      }
    } else {
      const place = path === undefined ? undefined : places.get(path)
      if (!place) {
        complete = false
        continue
      }
      const found = await commandFiles(place.path)
      if (!found.complete) complete = false
      for (const file of found.files) {
        try {
          if ((await stat(file.path)).size > MAX_FILE_BYTES) throw new Error('too large')
          const { sure, ...definition } = readCommandFile(await readFile(file.path, 'utf8'))
          set(file.name, { scope: place.scope, ...definition }, sure)
        } catch {
          set(file.name, { scope: place.scope, shell: [], unread: true })
        }
      }
    }
  }
  return { known, complete }
}

/** Whether OpenCode's own `/goal` stands behind the name. */
export function ownGoal(listed: readonly { name: string }[], definitions: CommandDefinitions): boolean {
  return definitions.complete && !definitions.known.has('goal') && listed.some(command => command.name === 'goal')
}

/** What a command changes beside sending its words, said where it is picked. `agents`: the IDs a session itself can use. */
function effects(definition: CommandDefinition, agents: ReadonlySet<string>): string[] {
  const { agent, model } = definition
  if (definition.subagent ?? (agent !== undefined && !agents.has(agent)))
    return [`由子 Agent${agent ? ` ${agent}` : ''} 运行`, ...(model ? [`模型 ${model}`] : [])]
  return [...(agent ? [`切换到 ${agent}`] : []), ...(model ? [`模型换成 ${model}`] : [])]
}

export function describeCommands(
  listed: readonly { name: string; description?: string }[],
  definitions: CommandDefinitions,
  agents: ReadonlySet<string>,
): ListedCommand[] {
  return listed.map(({ name, description }) => {
    const definition = definitions.known.get(name)
    if (!definition) {
      if (name === 'goal' && definitions.complete)
        return { name, ...(description ? { description } : {}), hint: '目标，或 pause、resume、clear' }
      const scope = OWN.has(name) ? undefined : name.includes(':') ? 'mcp' : definitions.complete ? 'plugin' : undefined
      return { name, ...(description ? { description } : {}), ...(scope ? { scope } : {}) }
    }
    const said = [...(description ? [description] : []), ...effects(definition, agents).map(effect => clip(effect, 200))].join(' · ')
    return { name, ...(said ? { description: said } : {}), scope: definition.scope }
  })
}

/** What the person is asked before a command runs, or undefined when it runs nothing of its own in a shell. */
export function commandAsk(name: string, args: string, definitions: CommandDefinitions): { title: string; input: Json } | undefined {
  const definition = definitions.known.get(name)
  if (definition ? definition.unread : !definitions.complete)
    return { title: `/${name} 可能会直接运行命令，Latch 读不到它的定义`, input: { command: `/${name} ${args}`.trim() } }
  if (!definition?.shell.length) return undefined
  // OpenCode puts the arguments into these before it runs them.
  const filled = definition.shell.some(block => /\$(?:ARGUMENTS|[1-9])/u.test(block))
  return {
    title: `/${name} 会先运行命令`,
    input: { command: definition.shell.join('\n'), ...(filled ? { arguments: args } : {}) },
  }
}

/** The skills OpenCode lists for a folder. Its ID is what names one in a prompt; where its file is stays here. */
export function readSkills(value: unknown, cwd: string): SessionSkill[] {
  const base = [resolve(cwd), realOr(cwd)]
  return (Array.isArray(value) ? value : []).flatMap(item => {
    if (!isRecord(item) || typeof item.id !== 'string' || !/^\S{1,100}$/u.test(item.id)) return []
    const path = typeof item.path === 'string' ? item.path : ''
    const scope = path.startsWith('skill://') ? 'system' : base.some(root => path.startsWith(`${root}/`)) ? 'project' : 'user'
    const description = str(item.description)
    return [{ name: item.id, ...(description ? { description: truncateUnits(description, 1000) } : {}), invocation: `$${item.id}`, scope }]
  })
}

/** The skills of the list that the person's own words name. */
export function namedSkills(userText: string | undefined, skills: readonly SessionSkill[]): Array<{ id: string }> {
  const known = new Set(skills.map(skill => skill.name))
  const ids = Array.from(userText?.matchAll(/(?:^|\s)\$(\S+)/gu) ?? [], match => match[1]!).filter(id => known.has(id))
  return [...new Set(ids)].map(id => ({ id }))
}
