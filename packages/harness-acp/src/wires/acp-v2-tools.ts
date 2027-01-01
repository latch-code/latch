/**
 * Tool calls as ACP v2 reports them, turned into the v1 updates the runtime reads: a change of files by its patch, and
 * the terminals an agent runs itself, which v2 reports apart from the calls they belong to.
 */
import { StringDecoder } from 'node:string_decoder'
import { stripTerminalEscapes } from '@latch-code/protocol'
import { patchDiff } from '../mapping.ts'
import type { ReportedWork } from '../protocol.ts'
import { isRecord } from './process.ts'

type Update = Record<string, unknown>

const CONTENT_ITEMS = 256
/** Calls and terminals kept to add to; past this the oldest is forgotten. */
const CALLS = 256
const TERMINALS = 64
/** The end of a terminal's output that is kept, within what a tool's row shows. */
const TERMINAL_TEXT = 60_000
const PATCH_TEXT = 1_000_000
const CHANGES_NAMED = 100

const STATUSES: ReadonlySet<unknown> = new Set(['pending', 'in_progress', 'completed', 'failed', 'cancelled'])
const ENDED: ReadonlySet<unknown> = new Set(['completed', 'failed', 'cancelled'])
const OPERATIONS: Readonly<Record<string, string>> = { add: '新增', delete: '删除', modify: '修改', move: '移动', copy: '复制' }

interface Call {
  sessionId: string
  toolCallId: string
  content: unknown[]
  status?: string
  /** It said what it was called with. */
  input?: true
  title?: string
  /** Nothing of it runs until it is due or goes on. */
  waits?: boolean
  /** It can be stopped alone now. */
  cancel?: boolean
}

interface Terminal {
  command?: string
  cwd?: string
  /** Output comes in pieces that may split a character. */
  decoder: StringDecoder
  text: string
  /** Earlier output was dropped. */
  cut?: true
  exitCode?: number
  /** It can be stopped alone now. */
  cancel?: boolean
}

const textItem = (text: string) => ({ type: 'content', content: { type: 'text', text } })

/** Keeps a map to its newest entries. */
export function remember<T>(map: Map<string, T>, key: string, value: T, limit: number): T {
  if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value!)
  map.set(key, value)
  return value
}

const ESCAPES: Readonly<Record<string, string>> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' }
/** A file name in a patch's header: git quotes unusual ones as C does, byte by byte, and ends others with a tab. */
function patchPath(name: string): string {
  if (!/^".*"$/u.test(name)) return name.replace(/\t.*$/u, '')
  const bytes = Buffer.from(name.slice(1, -1)).toString('latin1')
  const plain = bytes.replace(/\\([0-7]{3}|.)/gu, (_, code: string) =>
    code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8) & 0xff) : (ESCAPES[code] ?? code),
  )
  return Buffer.from(plain, 'latin1').toString()
}

function patchedFiles(patch: string): ReturnType<typeof patchDiff> {
  return patch
    .split(/^diff --git .*$/mu)
    .slice(1)
    .flatMap(section => {
      const hunks = section.indexOf('\n@@')
      const header = hunks < 0 ? '' : section.slice(0, hunks)
      const [before, after] = [/^--- (.+)$/mu, /^\+\+\+ (.+)$/mu].map(line => line.exec(header)?.[1]?.replace(/\r$/u, ''))
      if (!before || !after) return []
      const [added, deleted] = [before === '/dev/null', after === '/dev/null']
      return patchDiff(patchPath(deleted ? before : after), section, added ? 'added' : deleted ? 'deleted' : undefined)
    })
}

/** A v2 change of files: each file its patch shows as a v1 diff, and a line for every other. A v1 diff stays as it is. */
function fileChanges(item: Update): unknown[] {
  if (!Array.isArray(item.changes)) return [item]
  const patch = isRecord(item.patch) && item.patch.format === 'git_patch' ? item.patch.text : undefined
  const diffs = typeof patch === 'string' && patch.length <= PATCH_TEXT ? patchedFiles(patch) : []
  const drawn = new Set(diffs.map(diff => diff.path))
  const others = item.changes.flatMap((change): string[] => {
    if (!isRecord(change) || typeof change.path !== 'string') return []
    const from = typeof change.oldPath === 'string' && change.oldPath !== change.path ? `${change.oldPath} → ` : ''
    if (drawn.has(change.path) && !from) return []
    return [`${OPERATIONS[String(change.operation)] ?? '更改'} ${from}${change.path}`]
  })
  const named = others.length > CHANGES_NAMED ? [...others.slice(0, CHANGES_NAMED), `另有 ${others.length - CHANGES_NAMED} 个文件`] : others
  return [...diffs, ...(named.length ? [textItem(named.join('\n'))] : [])]
}

/** A patch of `capabilities`: an object replaces what was said before, and `null` takes it back. */
const cancels = (capabilities: unknown): boolean => isRecord(capabilities) && isRecord(capabilities.cancel)

export class V2Tools {
  private readonly calls = new Map<string, Call>()
  private readonly terminals = new Map<string, Terminal>()

  private call(sessionId: string, toolCallId: string): Call {
    const key = `${sessionId}\0${toolCallId}`
    return this.calls.get(key) ?? remember(this.calls, key, { sessionId, toolCallId, content: [] }, CALLS)
  }

  private terminalOf(call: Call, item: unknown): Terminal | undefined {
    return isRecord(item) && item.type === 'terminal' ? this.terminals.get(`${call.sessionId}\0${String(item.terminalId)}`) : undefined
  }

  /** The call's content as v1 has it: a terminal is what it printed. */
  private shown(call: Call): unknown[] {
    return call.content.flatMap(item => {
      if (!isRecord(item)) return []
      if (item.type === 'diff') return fileChanges(item)
      if (item.type !== 'terminal') return [item]
      const terminal = this.terminalOf(call, item)
      // oxlint-disable-next-line no-control-regex -- a program's output may hold any of them
      const text = terminal ? stripTerminalEscapes(terminal.text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '') : ''
      const lines = [
        ...(text ? [`${terminal!.cut ? '…\n' : ''}${text}`] : []),
        // An agent's own word for how a call exited is not taken elsewhere, so it is part of what is read here.
        ...(terminal?.exitCode ? [`退出码 ${terminal.exitCode}`] : []),
      ]
      return lines.length ? [textItem(lines.join('\n'))] : []
    })
  }

  /** What the call runs, by its terminal, when the call itself did not say. */
  private command(call: Call): Update {
    if (call.input) return {}
    const terminal = call.content.map(item => this.terminalOf(call, item)).find(item => item?.command !== undefined)
    if (!terminal) return {}
    call.input = true
    return { rawInput: { command: terminal.command, ...(terminal.cwd ? { cwd: terminal.cwd } : {}) } }
  }

  /**
   * A `tool_call_update` of v2: an upsert where `null` clears a field, with states v1 lacks. A state Latch does not know
   * is still one of a call at work.
   */
  update(sessionId: string, update: Update): Update {
    const fields = { ...update }
    if (typeof update.toolCallId !== 'string') return fields
    const call = this.call(sessionId, update.toolCallId)
    if (update.kind === null) fields.kind = 'other'
    if (update.locations === null) fields.locations = []
    for (const key of ['rawInput', 'rawOutput']) if (update[key] === null) delete fields[key]
    if (update.rawInput != null) call.input = true
    if (typeof update.title === 'string') call.title = update.title
    if (update.capabilities !== undefined) call.cancel = cancels(update.capabilities)
    if (update.status !== undefined) {
      const status = update.status ?? 'pending'
      call.waits = status === 'pending' || status === 'paused'
      fields.status = call.status = STATUSES.has(status) ? String(status) : 'in_progress'
    }
    if (update.content !== undefined) call.content = Array.isArray(update.content) ? update.content.slice(0, CONTENT_ITEMS) : []
    return { ...fields, ...(update.content !== undefined ? { content: this.shown(call) } : {}), ...this.command(call) }
  }

  addContent(sessionId: string, toolCallId: string, item: unknown): Update {
    const call = this.call(sessionId, toolCallId)
    if (call.content.length < CONTENT_ITEMS) call.content = [...call.content, item]
    return this.more(call)
  }

  private more(call: Call): Update {
    return { sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, content: this.shown(call), ...this.command(call) }
  }

  /** A `terminal_update` or `terminal_output_chunk`: the updates of the calls that show that terminal, if any do yet. */
  terminal(sessionId: string, update: Update): Update[] {
    if (typeof update.terminalId !== 'string') return []
    const key = `${sessionId}\0${update.terminalId}`
    const terminal = this.terminals.get(key) ?? remember(this.terminals, key, { decoder: new StringDecoder(), text: '' }, TERMINALS)
    if (update.sessionUpdate === 'terminal_output_chunk') this.print(terminal, update.data)
    else {
      for (const field of ['command', 'cwd'] as const) {
        const value = update[field]
        if (typeof value === 'string') terminal[field] = value
        else if (value === null) delete terminal[field]
      }
      if (update.capabilities !== undefined) terminal.cancel = cancels(update.capabilities)
      if (update.output !== undefined) {
        Object.assign(terminal, { decoder: new StringDecoder(), text: '' })
        delete terminal.cut
        if (isRecord(update.output)) this.print(terminal, update.output.data)
      }
      if (update.exitStatus !== undefined) {
        const code = isRecord(update.exitStatus) ? update.exitStatus.exitCode : undefined
        if (Number.isSafeInteger(code)) terminal.exitCode = code as number
        else delete terminal.exitCode
      }
    }
    return [...this.calls.values()]
      .filter(call => call.sessionId === sessionId && call.content.some(item => this.terminalOf(call, item) === terminal))
      .map(call => this.more(call))
  }

  private print(terminal: Terminal, data: unknown): void {
    if (typeof data !== 'string') return
    const text = terminal.text + terminal.decoder.write(Buffer.from(data, 'base64'))
    if (text.length > TERMINAL_TEXT) {
      terminal.cut = true
      const from = text.length - TERMINAL_TEXT
      const line = text.indexOf('\n', from)
      // From the start of a line where one is near, so that no line and no escape sequence begins in its middle.
      terminal.text = text.slice(line >= 0 && line < from + 2_000 ? line + 1 : from)
    } else terminal.text = text
  }

  /** The entries of `state_update.background` but for subagents, which have rows. One of a kind not known still goes on. */
  work(sessionId: string, listed: readonly unknown[]): ReportedWork[] {
    return listed.flatMap((item, index): ReportedWork[] => {
      const { type, terminalId, toolCallId } = isRecord(item) ? item : {}
      if (type === 'subagent') return []
      if (type === 'terminal' && typeof terminalId === 'string') {
        const terminal = this.terminals.get(`${sessionId}\0${terminalId}`)
        const call = [...this.calls.values()].find(
          known => known.sessionId === sessionId && known.content.some(shown => isRecord(shown) && shown.terminalId === terminalId),
        )
        return [
          {
            id: `${type}:${terminalId}`,
            kind: 'command',
            label: terminal?.command ?? '',
            toolCallId: call?.toolCallId,
            stoppable: terminal?.cancel || undefined,
          },
        ]
      }
      if (type === 'tool_call' && typeof toolCallId === 'string') {
        const call = this.calls.get(`${sessionId}\0${toolCallId}`)
        const kind = call?.waits ? 'timer' : 'task'
        return [{ id: `${type}:${toolCallId}`, kind, label: call?.title ?? '', toolCallId, stoppable: call?.cancel || undefined }]
      }
      return [{ id: `unknown:${index}`, kind: 'task', label: '' }]
    })
  }

  /** The request that stops one of them alone, while the agent says it can be. */
  cancelRequest(sessionId: string, id: string): { method: string; params: unknown } | undefined {
    const [type] = id.split(':', 1)
    const named = id.slice(type!.length + 1)
    const key = `${sessionId}\0${named}`
    if (type === 'terminal' && this.terminals.get(key)?.cancel)
      return { method: 'terminal/cancel', params: { sessionId, terminalId: named } }
    if (type === 'tool_call' && this.calls.get(key)?.cancel) return { method: 'tool_call/cancel', params: { sessionId, toolCallId: named } }
    return undefined
  }

  /** A new turn of the session: what its ended calls held is not added to any more. */
  begin(sessionId: string): void {
    for (const [key, call] of this.calls) if (call.sessionId === sessionId && ENDED.has(call.status)) this.calls.delete(key)
  }

  clear(): void {
    this.calls.clear()
    this.terminals.clear()
  }
}
