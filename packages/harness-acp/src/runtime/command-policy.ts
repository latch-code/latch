/** Which of a harness's own commands are sent. The menu, a session's first prompt, later ones and additions all ask here. */
import type { CommandControl, CommandRefusal, SessionCommandScope } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { CommandPolicy, CommandRule } from '../profiles/types.ts'

/** A command as typed: its name without the slash, and the words after it. `word`: all of the first word, where they differ. */
export interface CommandCall {
  name: string
  args: string
  word?: string
}

/**
 * A command the agent listed, under one of the names it takes. `alias`: under another name than the entry's own. `scope`:
 * whose it is, known only from a wire of Latch's own or the profile; absent for the harness's own.
 */
export interface ReportedCommand {
  alias?: true
  scope?: SessionCommandScope
}
/** What the agent's list says of a name: its entry, that it has none, or nothing because no list was read yet. */
export type ListedCommand = ReportedCommand | 'absent' | 'unknown'

/** A prompt that starts with a slash: its first word without it, and the rest. */
const typed = (policy: CommandPolicy | undefined, prompt: string) =>
  (policy?.spaced ? /^\s*\/\s*(\S+)(?:\s+([\s\S]*))?$/u : /^\s*\/(\S+)(?:\s+([\s\S]*))?$/u).exec(prompt)

/** The command a prompt names. A path has that shape too: only a known name makes it a command. */
export function commandCall(policy: CommandPolicy | undefined, prompt: string): CommandCall | undefined {
  const match = typed(policy, prompt)
  if (!match) return undefined
  const word = match[1]!
  const args = (match[2] ?? '').trim()
  let end = 1
  while (end < word.length && !policy?.separators?.includes(word[end]!)) end++
  if (end === word.length) return { name: word, args }
  return { name: word.slice(0, end), args: `${word.slice(end + 1)} ${args}`.trim(), word }
}

/** The name as the harness compares it. */
export function commandKey(policy: CommandPolicy | undefined, name: string): string {
  return policy?.ignoreCase ? name.toLowerCase() : name
}

/** Refusals that hold whoever wrote a command of that name: a project's file must not open what these protect. */
const ALWAYS: ReadonlySet<CommandRefusal> = new Set(['mode', 'folders', 'login', 'extensions', 'publish', 'secrets'])

/** `args` undefined asks for the command whatever follows it, as the menu does. */
function ruleApplies(rule: CommandRule, args: string | undefined): boolean {
  if (!rule.only && !rule.except && !rule.anywhere) return true
  if (args === undefined) return false
  const words = args.toLowerCase().split(/\s+/u)
  if (rule.anywhere) return words.some(word => rule.anywhere!.includes(word.split('=', 1)[0]!))
  return rule.only ? rule.only.includes(words[0]!) : !rule.except!.includes(words[0]!)
}

/**
 * The rule that keeps a command from being sent. One the agent lists as the project's, the person's or a plugin's is
 * theirs rather than the harness's of the same name. Whether only the terminal has a command shows in a list that lacks it.
 */
export function refusedCommand(
  policy: CommandPolicy | undefined,
  name: string,
  args: string | undefined,
  listed: ListedCommand,
): CommandRule | undefined {
  const key = commandKey(policy, name)
  return policy?.refused?.find(rule => rule.names.includes(key) && ruleApplies(rule, args) && holdsFor(rule, listed))
}

/** Whose command a rule is about: everyone's of the name, or only the harness's own. */
function holdsFor(rule: CommandRule, listed: ListedCommand): boolean {
  if (ALWAYS.has(rule.why)) return true
  if (rule.why === 'terminal') return listed === 'absent'
  return typeof listed === 'string' || !listed.scope || listed.alias === true
}

/**
 * Some words after a listed command would keep it from being sent. Only a prompt's first word is asked about, so such a
 * command is never offered as one the harness carries out anywhere (`SessionCommand.inline`).
 */
export function refusedByWords(policy: CommandPolicy | undefined, name: string, listed: ReportedCommand): boolean {
  const key = commandKey(policy, name)
  return (
    policy?.refused?.some(
      rule => rule.names.includes(key) && (rule.only ?? rule.except ?? rule.anywhere) !== undefined && holdsFor(rule, listed),
    ) === true
  )
}

const WHY: Readonly<Record<CommandRefusal, string>> = {
  mode: '会改变权限档位',
  folders: '会让 Harness 使用会话以外的文件夹',
  login: '会改变这台电脑上的登录',
  settings: '会改写 Harness 自己的设置',
  extensions: '会安装或信任扩展',
  publish: '会把内容发到外部',
  secrets: '会把会话和凭据写进普通文件',
  session: '会换掉这个会话的记录，Latch 无法跟随',
  program: '会更新或停止 Harness',
  cloud: '会在云端运行并另行计费',
  terminal: '只能在终端里使用',
}
const INSTEAD: Readonly<Record<CommandControl, string>> = {
  model: '请用模型菜单。',
  permission: '请用权限菜单。',
  'new-session': '请新建会话。',
  account: '请在 设置 › Harness 里操作。',
  folders: '请把文件夹加入项目，再新建会话。',
  rename: '请在会话菜单里重命名。',
  fork: '请从回复下方分叉。',
  ask: '请用「旁支提问」。',
  review: '请用「请其他 Agent 审查」。',
  changes: '请打开「改动」。',
  usage: '请打开「额度与用量」。',
  mcp: '请在 设置 › MCP 里管理。',
  history: '请从侧栏打开会话。',
  copy: '请用回复下方的复制按钮。',
  stop: '请用停止按钮。',
  delete: '请在会话菜单里删除。',
}

/** The web page words it from `why` and `instead`; the sentence is for a client that shows the Host's own. */
export function commandRefusal(name: string, { why, instead }: CommandRule): AppError {
  const command = name.slice(0, 100)
  const next = instead ? INSTEAD[instead] : why === 'terminal' ? '' : '可以在它的终端里使用。'
  return new AppError(409, 'command-refused', `/${command} ${WHY[why]}，没有发送。${next}`, {
    command,
    why,
    ...(instead ? { instead } : {}),
  })
}

/**
 * A command as every harness reads it: nothing before the slash and one space after the name. Several take the text up to
 * the first space as the name, so a line break there makes it a command nobody has.
 */
export function commandText(policy: CommandPolicy | undefined, prompt: string): string {
  const match = typed(policy, prompt)
  if (!match) return prompt
  const words = match[2]?.trimEnd()
  return words ? `/${match[1]} ${words}` : `/${match[1]}`
}
