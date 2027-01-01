import { isRecord } from '../wires/process.ts'
import type { SessionUpdate } from './types.ts'

/** What a harness's own result of a call says that its ACP status or content does not. */
interface ToolResult {
  failed?: boolean
  text?: string | undefined
}

/** `readToolResult`: `raw` is the `rawOutput` of a call that ended, `text` its one text. Undefined: nothing it knows. */
export type ReadToolResult = (raw: unknown, text: string | undefined) => ToolResult | undefined

/** The text of a call's content item that is plain text. */
export const itemText = (item: unknown) =>
  isRecord(item) && item.type === 'content' && isRecord(item.content) && typeof item.content.text === 'string'
    ? item.content.text
    : undefined

/** The profile's `normalizeUpdate` that shows a call that ended as its result says. */
export const withToolResult =
  (read: ReadToolResult) =>
  (update: SessionUpdate): SessionUpdate => {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return update
    if (update.status !== 'completed' && update.status !== 'failed') return update
    const content: unknown[] = Array.isArray(update.content) ? update.content : []
    const result = read(update.rawOutput, content.length === 1 ? itemText(content[0]) : undefined)
    if (!result) return update
    return {
      ...update,
      ...(result.failed ? { status: 'failed' } : {}),
      ...(!content.length && result.text ? { content: [{ type: 'content', content: { type: 'text', text: result.text } }] } : {}),
    }
  }

/** For a harness that ends a command's output with a line of its exit code, which `line` finds. */
export const exitLine =
  (line: RegExp): ReadToolResult =>
  (raw, text) => {
    const output = typeof raw === 'string' ? raw : text
    const code = output && line.exec(output.slice(-200).trimEnd().split('\n').at(-1)!)?.[1]
    return code ? { failed: Number(code) !== 0 } : undefined
  }
