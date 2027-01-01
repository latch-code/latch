/** Codex's own commands. Its app-server has no list of them: these are the ones Latch runs through Codex's own requests. */
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { clip } from '../mapping.ts'
import { LatchError } from '../protocol.ts'
import type { CodexNotice } from './codex-notices.ts'
import { isRecord } from './process.ts'

export const CODEX_COMMANDS = [
  { name: 'compact', description: '把之前的对话总结成摘要，腾出上下文' },
  { name: 'goal', description: '设定目标，Codex 自己一轮轮推进', input: { hint: '目标，或 pause / resume / clear' } },
  { name: 'review', description: '审阅还没提交的改动', input: { hint: '要审阅什么' } },
  { name: 'init', description: '为项目写一份 AGENTS.md' },
  { name: 'rename', description: '给会话改名', input: { hint: '新名称' } },
  { name: 'plan', description: '切换到规划模式', input: { hint: '要规划的事' } },
  { name: 'ps', description: '列出后台命令' },
  { name: 'stop', description: '结束所有后台命令', aliases: ['clean'] },
] as const
type CodexCommandName = (typeof CODEX_COMMANDS)[number]['name']

/** A turn of their own. The others act at once, in a running turn too. */
export const TURN_COMMANDS: ReadonlySet<string> = new Set<CodexCommandName>(['compact', 'review', 'init', 'plan'])
export const RUNNING_COMMANDS: ReadonlySet<string> = new Set<string>(['goal', 'rename', 'ps', 'stop', 'clean'])

export interface CodexCommand {
  name: CodexCommandName
  args: string
}

/** Context blocks are not command invocations, even when their instructions begin with a slash. */
export function codexCommand(blocks: ReadonlyArray<{ type: string; text?: string }>): CodexCommand | undefined {
  const texts = blocks.filter(block => block.type === 'text')
  const match = texts.length === 1 ? /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(texts[0]?.text ?? '') : null
  const name = match?.[1] === 'clean' ? 'stop' : match?.[1]
  const known = CODEX_COMMANDS.find(command => command.name === name)
  if (!known) return undefined
  const args = (match?.[2] ?? '').trim()
  const refuse = (why: string) => new LatchError(why)
  if (known.name === 'plan') {
    if (blocks.length > 1 && !args) throw refuse('请在 /plan 后写上要规划的事，再带附件。')
    return { name: known.name, args }
  }
  if (!('input' in known)) {
    if (args || blocks.length > 1) throw refuse(`Codex 的 /${known.name} 不接受参数或附件。`)
  } else if (blocks.length > 1) throw refuse(`Codex 的 /${known.name} 不接受附件。`)
  return { name: known.name, args }
}

/** Codex's terminal sends a prompt of its own for `/init`; this one is Latch's. */
export const INIT_PROMPT = `Write an AGENTS.md at the root of this project: the instructions a coding agent needs to work here.

Look at the project first: its layout, its build, test and lint commands, its conventions and its recent commits. Then write short sections for:
- what the project is and where its main parts live
- the exact commands to install, build, run, test and lint
- code style and naming that the existing files follow
- how tests are organised and run
- how commits and pull requests are written
- anything a newcomer would get wrong, such as generated files or required setup

State only what you found in the project; leave a section out when there is nothing to say. Keep it under about 400 words, in the language the project's own documents use. If an AGENTS.md already exists, keep what is still right, correct what is not and add what is missing.`

export function terminalsLine(answer: unknown): CodexNotice {
  const running = terminalCommands(answer)
  if (!running.length) return { severity: 'info', title: '没有后台命令' }
  return {
    severity: 'info',
    title: `${running.length} 个后台命令在运行`,
    description: running
      .slice(0, 20)
      .map(command => `- ${clip(redactKnownSecrets(command.replace(/\s+/gu, ' ')), 200)}`)
      .join('\n'),
  }
}

export function terminalCommands(answer: unknown): string[] {
  if (!isRecord(answer) || !Array.isArray(answer.data)) return []
  return answer.data.flatMap(entry => (isRecord(entry) && typeof entry.command === 'string' ? [entry.command] : []))
}
