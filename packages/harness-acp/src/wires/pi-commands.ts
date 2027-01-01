/** pi's own commands that its RPC runs as requests and does not list, and whose the commands are that it does list. */
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { SessionCommandScope } from '@latch-code/protocol'
import { LatchError, type AvailableCommand } from '../protocol.ts'
import { isRecord } from './process.ts'

/**
 * Sent as a prompt, their text would go to the model. As in pi's own terminal, an extension's command of the same name
 * does not replace them. pi aborts what it is doing before it compacts, and the others are a turn of their own, so they
 * are offered only between turns.
 */
export const NATIVE_COMMANDS: readonly AvailableCommand[] = [
  {
    name: 'compact',
    description: '把之前的对话总结成摘要，腾出上下文；可以在命令后写总结时要注意什么',
    input: { hint: '总结时要注意什么（可选）' },
  },
  { name: 'name', description: '给会话命名；不写名称时显示现在的名称', input: { hint: '新名称（可选）' } },
  { name: 'export', description: '把对话导出成会话文件夹里的一个 HTML 文件', input: { hint: '文件名（可选）' } },
]

export type NativeCommand =
  | { name: 'compact'; customInstructions?: string }
  | { name: 'name'; title?: string }
  | { name: 'export'; path?: string }

/** One of them, alone or followed by its words, as pi's own interface reads it; anything else is a prompt. */
export function nativeCommand(text: string): NativeCommand | undefined {
  const match = /^\/(compact|name|export)(?:\s+([\s\S]*))?$/u.exec(text.trim())
  if (!match) return undefined
  const words = match[2]?.trim()
  if (match[1] === 'compact') return { name: 'compact', ...(words ? { customInstructions: words } : {}) }
  if (match[1] === 'name') return { name: 'name', ...(words ? { title: words } : {}) }
  const path = words && (/^(["'])([\s\S]*)\1$/u.exec(words)?.[2] ?? words)
  return { name: 'export', ...(path ? { path } : {}) }
}

const refused = (why: string) => new LatchError(`${why}。`)

/**
 * Where `/export` writes: an HTML file in the session's folder or a folder below it, by its real path, since pi writes
 * wherever it is told, over what is there and through links. `shown` is the path as the person sees it.
 */
export function exportTarget(cwd: string, sessionFile: string, path?: string): { path: string; shown: string } {
  const root = realpathSync(cwd)
  const asked = resolve(root, path ?? `pi-session-${basename(sessionFile, '.jsonl')}.html`)
  if (/[\u0000-\u001f\u007f]/u.test(asked) || !/[^/]\.html?$/iu.test(asked)) throw refused('只能导出成 .html 文件')
  let folder: string
  try {
    folder = realpathSync(dirname(asked))
  } catch {
    throw refused('要导出到的文件夹不存在')
  }
  const within = relative(root, folder)
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) throw refused('只能导出到会话所在的文件夹里')
  const target = join(folder, basename(asked))
  const there = lstatSync(target, { throwIfNoEntry: false })
  if (there && !there.isFile()) throw refused('已有同名的文件夹或链接，请换一个文件名')
  return { path: target, shown: relative(root, target) }
}

/**
 * Whose a listed command is, from pi's `sourceInfo`; nothing for one of pi's own, whose extensions carry the scope of
 * any other. `temporary` is an extension the definition's arguments load, which are the person's.
 */
export function piCommandScope(sourceInfo: unknown): SessionCommandScope | undefined {
  if (!isRecord(sourceInfo) || sourceInfo.source === 'builtin') return undefined
  if (sourceInfo.origin === 'package') return 'plugin'
  if (sourceInfo.scope === 'project') return 'project'
  return sourceInfo.scope === 'user' || sourceInfo.scope === 'temporary' ? 'user' : undefined
}
