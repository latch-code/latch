/** Pure conversions from ACP payloads to Latch's browser-safe types. */
import type {
  AttachmentRef,
  FileDiff,
  LatchUiDocument,
  McpAppMeta,
  Message,
  PlanEntry,
  SessionConfigOption,
  ToolAction,
  ToolBlock,
  ToolDecision,
  ToolDetail,
  ToolJudgement,
  ToolKind,
  SimulatorInputTool,
} from '@latch-code/protocol'
import { RENDER_UI_TOOL_NAME, isMcpAppMeta, simulatorInputDetail, simulatorInputTool, validateLatchUiDocument } from '@latch-code/protocol'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { RowDraft, StoredRow } from './rows.ts'
import type { WireKind } from './wires/index.ts'
import { isRecord } from './wires/process.ts'
import {
  configOption,
  toolContent,
  toolLocation,
  UNAVAILABLE_META,
  type ContentBlock,
  type SessionState,
  type ToolFields,
} from './protocol.ts'

export const TEXT_LIMIT = 2_000_000
export const TOOL_TEXT_LIMIT = 64 * 1024
/** A harness's reason for refusing a call is one line of its own words, not output. */
const BLOCK_REASON_LIMIT = 1000
/** Per side, so one diff stays within 256 KiB. */
const DIFF_SIDE_LIMIT = 128 * 1024
/** Unchanged lines a shortened diff keeps on either side of what changed. */
const DIFF_CONTEXT = 3
const TRUNCATED = '\n…（内容过长，已截断）'

/** Output past `TOOL_TEXT_LIMIT` keeps its beginning and its end, where a command says how it went. */
const OUTPUT_HEAD = 16 * 1024
const OUTPUT_TAIL = TOOL_TEXT_LIMIT - OUTPUT_HEAD
/** Output that still grows leaves out this much at a time: in between it only grows, so clients are sent what is new. */
const OUTPUT_STEP = 4 * 1024
/** More than any mark of a cut takes, so text that was cut before is not cut again. */
const MARK_ROOM = 64

export const OUTCOME_UNKNOWN = 'TOOL_OUTCOME_UNKNOWN: 结果未知，请先核对它做了什么。Latch 不会自动重做。'
export const NOT_STARTED = 'TOOL_NOT_STARTED: 本轮已结束，工具没有开始执行。'
/** An image tool's row whose turn ended before its picture came: nothing was made that anyone needs to check. */
export const IMAGE_NOT_MADE = '图片未生成'

export function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}${TRUNCATED}`
}

/** Keeps a bounded protocol field within `limit` UTF-16 code units without splitting a surrogate pair. */
export function truncateUnits(text: string, limit: number): string {
  if (text.length <= limit) return text
  if (limit <= 1) return limit === 1 ? '…' : ''
  let end = limit - 1
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end--
  return `${text.slice(0, end)}…`
}

/** Appends streamed text; once the limit is reached the marker is added once and further text is dropped. */
export function append(current: string, piece: string, limit = TEXT_LIMIT): string {
  // Text exactly as long as the limit has dropped nothing yet: only the piece after it is cut, and brings the marker.
  if (current.length > limit) return current
  const next = current + piece
  return next.length > limit ? `${next.slice(0, limit)}${TRUNCATED}` : next
}

/**
 * A diff too long to show whole, without most of what both sides have in common before and after the change. The lines
 * left out before it stay as empty ones, so every other line keeps its number. Both sides end in the mark that tells a
 * client it has not the whole file.
 */
function shortenDiff(before: string, after: string): [string, string] {
  const shared = Math.min(before.length, after.length)
  let start = 0
  while (start < shared && before.charCodeAt(start) === after.charCodeAt(start)) start++
  let end = 0
  while (end < shared - start && before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)) end++
  // To whole lines, and the context: `start` at the beginning of a line, the common end from a line break on.
  for (let line = 0; line <= DIFF_CONTEXT && start > 0; line++) start = before.lastIndexOf('\n', start - 2) + 1
  let tail = before.length - end
  for (let line = 0; line <= DIFF_CONTEXT && tail < before.length; line++) {
    const next = before.indexOf('\n', tail + 1)
    tail = next < 0 ? before.length : next
  }
  end = before.length - tail
  const lines = before.slice(0, start).split('\n').length - 1
  const head = lines ? `…（前 ${lines} 行没有改动，已省略）${'\n'.repeat(lines)}` : ''
  const side = (text: string) => `${`${head}${text.slice(start, text.length - end)}`.slice(0, DIFF_SIDE_LIMIT)}${TRUNCATED}`
  return [side(before), side(after)]
}

const omission = (units: number) => `\n…（中间省略 ${units} 个字符）…\n`

/** Streamed output as it is kept: `omitted` units are left out of its middle. */
export interface KeptOutput {
  text: string
  omitted: number
}

function keepEnds(head: string, omitted: number, rest: string, growing: boolean): KeptOutput {
  const over = Math.max(0, rest.length - OUTPUT_TAIL)
  const cut = growing ? Math.ceil(over / OUTPUT_STEP) * OUTPUT_STEP : over
  const all = omitted + cut
  // Either cut can fall into a surrogate pair.
  const start = head.replace(/[\ud800-\udbff]$/, '\ufffd')
  const end = rest.slice(cut).replace(/^[\udc00-\udfff]/, '\ufffd')
  return { text: `${start}${omission(all)}${end}`, omitted: all }
}

/** The output of a call as its row shows it. `growing`: more is to come. */
export function clipOutput(text: string, growing = false): string {
  if (text.length <= TOOL_TEXT_LIMIT + MARK_ROOM) return text
  return keepEnds(text.slice(0, OUTPUT_HEAD), 0, text.slice(OUTPUT_HEAD), growing).text
}

/** Appends streamed output, leaving out more of its middle once it is past the limit. */
export function appendOutput(kept: KeptOutput, piece: string): KeptOutput {
  const text = kept.text + piece
  const tailAt = kept.omitted ? OUTPUT_HEAD + omission(kept.omitted).length : OUTPUT_HEAD
  if (text.length - tailAt <= OUTPUT_TAIL) return { text, omitted: kept.omitted }
  return keepEnds(text.slice(0, OUTPUT_HEAD), kept.omitted, text.slice(tailAt), true)
}

/** Only changed hunks and their reported context. Never read a project file to reconstruct the rest. */
export function patchDiff(
  path: string,
  patch: string,
  status?: unknown,
): Array<{ type: 'diff'; path: string; oldText: string | null; newText: string }> {
  const before: string[] = []
  const after: string[] = []
  let inHunk = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      if (before.length || after.length) {
        before.push('…')
        after.push('…')
      }
      inHunk = true
      continue
    }
    if (!inHunk || line.startsWith('\\')) continue
    if (line.startsWith('+')) after.push(line.slice(1))
    else if (line.startsWith('-')) before.push(line.slice(1))
    else if (line.startsWith(' ')) {
      before.push(line.slice(1))
      after.push(line.slice(1))
    }
  }
  if (!before.length && !after.length) return []
  const added = status === 'added'
  const deleted = status === 'deleted'
  return [{ type: 'diff', path, oldText: added ? null : before.join('\n'), newText: deleted ? '' : after.join('\n') }]
}

export function pretty(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

export function blockText(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text ?? ''
    case 'image':
      return '[图片]'
    case 'audio':
      // Latch keeps no audio: the placeholder says which kind it was, when the agent gave a plain MIME type.
      return block.mimeType && /^[\w.+-]+\/[\w.+-]+$/u.test(block.mimeType) ? `[音频 ${block.mimeType}]` : '[音频]'
    case 'resource_link':
      return `[${block.name || block.uri || '资源'}](${block.uri ?? ''})`
    case 'resource':
      return block.resource?.text !== undefined ? clipOutput(block.resource.text) : `[${block.resource?.uri ?? '资源'}]`
    default:
      return ''
  }
}

export interface ToolState {
  /** Latch message ID, `tool:<turn>:<toolCallId>`. */
  id: string
  title?: string
  name?: string
  kind?: string
  status?: string
  rawInput?: unknown
  simulatorInput?: SimulatorInputTool
  rawOutput?: unknown
  outputWithoutFiles?: string
  exitCode?: number
  content: unknown[]
  locations: unknown[]
  /** The Harness's own classification of a command, when every part of it is a read, a listing or a search. */
  actions?: ToolAction[]
  /** Open permission requests for this call. */
  awaiting: number
  /** It goes on after its turn (`AgentWire.callGoesOn`), and is not settled with it. */
  goesOn?: true
  /** Latch's verdict for a call the agent left unfinished when its turn ended. */
  final?: { state: 'cancelled' | 'failed'; note?: string }
  /** How the latest permission request for this call ended. */
  decision?: ToolDecision
  /** The approval that allowed it, while the process runs; never stored. */
  approvalId?: string
  /** A call of the Host's tool gateway was matched to it, so no second one is. */
  gatewayMatched?: true
  /** Coalesced into a `Subagent` row (`readSubagentCall`), so `finishTurn` never writes a separate tool row for it. */
  coalescedSubagent?: true
  /** Decided without asking the person; `recorded` once its audit row was written. */
  judged?: ToolJudgement & { recorded?: true }
  /** The harness refused the call itself before it ran; kept once reported, since later reports leave it out. */
  blocked?: ToolBlock
  /** This input already updated the checklist. A later status report must not replace a newer plan. */
  checklistReported?: true
  /** The plan the call asked the person to approve (`HarnessProfile.readPlan`). */
  plan?: string
  /** The Harness's image tool, as Latch's own wire marks it (`ToolDetail.imageGeneration`). */
  imageGeneration?: true
  /** Host-verified SEP-1865 MCP App view metadata attached to an MCP tool row. */
  mcpApp?: McpAppMeta
  /** The picture the image tool made, or those of any call's result, kept by the Host: the row's `Message.attachments`. */
  attachments?: AttachmentRef[]
  /** The pictures given to the Host to keep, by their hash, and whether it could not: later reports bring them again. */
  pictures?: Map<string, 'given' | 'lost'>
  /** When Latch first saw the call, when the agent reported it in progress, and when it settled (ISO). */
  createdAt?: string
  startedAt?: string
  completedAt?: string
}

// Only these native wires translate command metadata from a known upstream result.
export function reportedToolFields(fields: ToolFields, wire?: WireKind): ToolFields {
  if (wire === 'codex' || (fields.actions == null && fields.exitCode === undefined)) return fields
  const { actions: _actions, exitCode, ...rest } = fields
  return (wire === 'cursor' || wire === 'opencode') && exitCode !== undefined ? { ...rest, exitCode } : rest
}

/** What counts of progress that comes after the agent reported the call's end: output, when the row has none. */
export function afterEnd(state: ToolState, fields: ToolFields): ToolFields {
  if (state.status !== 'completed' && state.status !== 'failed') return fields
  if (fields.status !== 'pending' && fields.status !== 'in_progress') return fields
  const { toolCallId, content, rawOutput } = fields
  return state.content.length || state.rawOutput !== undefined ? { toolCallId } : { toolCallId, content, rawOutput }
}

/** Merges an update into the call; `at` stamps when it was first seen, began to run and settled. */
export function mergeTool(state: ToolState, fields: ToolFields, at: string): void {
  state.createdAt ??= at
  if (fields.title != null) state.title = fields.title
  if (fields.name != null) state.name = fields.name
  if (fields.kind != null) state.kind = fields.kind
  if (fields.status != null) {
    state.status = fields.status
    if (fields.status === 'in_progress') state.startedAt ??= at
    // A report the agent sends after the turn ended still describes what happened.
    if (fields.status === 'completed' || fields.status === 'failed') {
      if (state.kind === 'execute' && fields.exitCode !== undefined) state.exitCode = fields.exitCode
      delete state.final
      delete state.goesOn
      state.completedAt ??= at
    } else if (fields.status === 'cancelled') {
      delete state.goesOn
      state.final = { state: 'cancelled' }
      if (state.startedAt) state.completedAt ??= at
    }
  }
  if (fields.rawInput !== undefined) {
    if (state.checklistReported && !isDeepStrictEqual(state.rawInput, fields.rawInput)) delete state.checklistReported
    state.rawInput = fields.rawInput
    shownInputs.delete(state)
  }
  // Later updates may change the display title while keeping the original, corroborated call identity.
  const name =
    state.simulatorInput && (state.name === undefined || state.name === state.simulatorInput)
      ? `latch-browser.${state.simulatorInput}`
      : state.name
  const simulatorInput = simulatorInputTool(name, state.kind, state.rawInput, state.title)
  if (simulatorInput) state.simulatorInput = simulatorInput
  else delete state.simulatorInput
  // A new payload without provenance must not inherit the preceding result's safe summary.
  if (fields.content != null || fields.rawOutput !== undefined) delete state.outputWithoutFiles
  if (fields.outputWithoutFiles !== undefined) state.outputWithoutFiles = fields.outputWithoutFiles
  if (fields.rawOutput !== undefined) state.rawOutput = fields.rawOutput
  if (fields.content != null) state.content = fields.content.slice(0, 256)
  if (fields.locations != null) state.locations = fields.locations.slice(0, 256)
  if (fields.actions != null) {
    const actions = toolActions(fields.actions)
    if (actions) state.actions = actions
    else delete state.actions
  }
}

const toolAction = z.object({
  kind: z.enum(['read', 'list', 'search']),
  path: z.string().max(4096).optional(),
  query: z.string().max(4096).optional(),
})

/**
 * A command's actions as rows may show them: all of them or none. One entry Latch does not know, an empty list or more
 * than 16 means the command stays a command; nothing is guessed from what is left.
 */
export function toolActions(reported: readonly unknown[]): ToolAction[] | undefined {
  if (reported.length === 0 || reported.length > 16) return undefined
  const actions: ToolAction[] = []
  for (const item of reported) {
    const parsed = toolAction.safeParse(item)
    if (!parsed.success) return undefined
    const { kind, path, query } = parsed.data
    actions.push({ kind, ...(path ? { path: clip(path, 1000) } : {}), ...(query ? { query: clip(query, 500) } : {}) })
  }
  return actions
}

/**
 * Whether an unfinished call may have acted: reported running, or allowed (by the person, or by the harness's own
 * reviewer). An agent need not report a quiet command running, so being allowed is enough.
 */
export function mayHaveRun(state: Pick<ToolState, 'status' | 'decision' | 'judged'>): boolean {
  return state.status === 'in_progress' || state.decision?.outcome === 'allowed' || state.judged?.outcome === 'approved'
}

/**
 * Marks a call the turn left unfinished. Returns whether anything changed. A call that may have run ends with the turn
 * at `at` and its result is unknown; one that never started has no end time, so it shows no duration.
 */
export function settleTool(state: ToolState, at: string): boolean {
  if (state.final || state.status === 'completed' || state.status === 'failed') return false
  state.awaiting = 0
  delete state.goesOn
  // A picture that never came changed nothing: the row ends quietly, with no result to check.
  if (state.imageGeneration) {
    state.final = { state: 'cancelled', note: IMAGE_NOT_MADE }
    return true
  }
  const ran = mayHaveRun(state)
  state.final = ran ? { state: 'failed', note: OUTCOME_UNKNOWN } : { state: 'cancelled', note: NOT_STARTED }
  if (ran) state.completedAt ??= at
  return true
}

/**
 * Marks a call asked about after its turn ended once the request is answered, as `settleTool` marks the calls a turn
 * left: allowed, it may run with no turn to report how it went, so its result is unknown; otherwise it never starts. A
 * report the agent sends later still wins.
 */
export function settleAskedTool(state: ToolState, allowed: boolean): boolean {
  if (state.final || state.status === 'completed' || state.status === 'failed') return false
  state.final = allowed ? { state: 'failed', note: OUTCOME_UNKNOWN } : { state: 'cancelled', note: NOT_STARTED }
  return true
}

const TOOL_KINDS = new Set<string>(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other'])
export function toolKind(kind: string | undefined): ToolKind | undefined {
  if (!kind) return undefined
  return TOOL_KINDS.has(kind) ? (kind as ToolKind) : 'other'
}

/** The tool's own name; else its kind, unless that says only `other`, where the agent's title names it better. */
export function toolLabel(state: ToolState): string {
  if (state.simulatorInput) return `latch-browser.${state.simulatorInput}`
  const kind = state.kind === 'other' ? undefined : state.kind
  return clip(state.name || kind || state.title || state.kind || 'tool', 200)
}

/** What a call runs, on one line: the command it was given when it says, otherwise what it calls itself. */
export function commandName(state: ToolState): string {
  const input =
    typeof state.rawInput === 'object' && state.rawInput !== null ? (state.rawInput as { command?: unknown }).command : undefined
  const given = Array.isArray(input) && input.every(part => typeof part === 'string') ? input.join(' ') : input
  const text = typeof given === 'string' && given.trim() ? given : state.title || toolLabel(state)
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
}

/**
 * A call's input as its row shows it, for the raw input it was made from. A call reports its input once and its output
 * many times, and every report makes the row again: an input of megabytes is not printed for each. `mergeTool` drops
 * the text with every input it is given, so the same object given again after a change is printed again.
 */
const shownInputs = new WeakMap<ToolState, { raw: unknown; text: string }>()
const shownContents = new WeakMap<readonly unknown[], ReturnType<typeof parsedToolContent>>()
const shownLocations = new WeakMap<readonly unknown[], string[]>()

function shownInput(state: ToolState): string {
  const known = shownInputs.get(state)
  if (known && known.raw === state.rawInput) return known.text
  const text = clip(pretty(state.rawInput), TOOL_TEXT_LIMIT)
  shownInputs.set(state, { raw: state.rawInput, text })
  return text
}

function fastPlainTextContent(item: unknown): string | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
  const record = item as Record<string, unknown>
  if (record.type !== 'content' || record.path !== undefined || record.oldText !== undefined || record.newText !== undefined) {
    return undefined
  }
  const inner = record.content
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return undefined
  const block = inner as Record<string, unknown>
  if (
    block.type !== 'text'
    || typeof block.text !== 'string'
    || block.data !== undefined
    || block.mimeType !== undefined
    || block.uri !== undefined
    || block.name !== undefined
    || block.resource !== undefined
  ) {
    return undefined
  }
  return block.text
}

/** A picture in a call's content: an image block, or an embedded file that is an image. */
export function pictureIn(item: unknown): { data?: string; mime?: string } | undefined {
  if (!isRecord(item) || item.type !== 'content' || !isRecord(item.content)) return undefined
  const block = item.content
  const file = block.type === 'resource' && isRecord(block.resource) ? block.resource : undefined
  if (block.type !== 'image' && !(typeof file?.blob === 'string' && /^image\//iu.test(String(file.mimeType)))) return undefined
  const [data, mime] = file ? [file.blob, file.mimeType] : [block.data, block.mimeType]
  return { ...(typeof data === 'string' ? { data } : {}), ...(typeof mime === 'string' ? { mime } : {}) }
}

/** What stands in a call's content for a picture the row shows or waits for; it has no text of its own. */
export const KEPT_PICTURE = 'picture'
/** What stands there for one that is not kept, without its data. */
export const LOST_PICTURE = { type: 'content', content: { type: 'image' } }

/** The path a `file://` address of this computer names; anything else as it came, for the folder checks to judge. */
export function localPath(path: string): string {
  if (!/^file:\/\//iu.test(path)) return path
  try {
    const url = new URL(path)
    const named = url.hostname || url.search || url.hash ? path : fileURLToPath(url)
    return named.includes('\0') ? path : named
  } catch {
    return path
  }
}

function parsedToolContent(items: readonly unknown[]): { texts: string[]; diffs: FileDiff[]; pictured?: true } {
  const cached = shownContents.get(items)
  if (cached) return cached
  let pictured: true | undefined
  const texts: string[] = []
  const diffs: FileDiff[] = []
  for (const item of items) {
    const fastText = fastPlainTextContent(item)
    if (fastText !== undefined) {
      if (fastText) texts.push(fastText)
      continue
    }
    const parsed = toolContent.safeParse(item)
    if (!parsed.success) continue
    const content = parsed.data
    if (content.type === 'content' && content.content) {
      const text = blockText(content.content)
      if (text) texts.push(text)
    } else if (content.type === 'diff' && content.path && content.newText !== undefined && diffs.length < 32) {
      let { oldText, newText } = content
      if (typeof oldText === 'string' && Math.max(oldText.length, newText.length) > DIFF_SIDE_LIMIT)
        [oldText, newText] = shortenDiff(oldText, newText)
      // ACP marks a new file with an explicit null; an agent that leaves oldText out says nothing about the file.
      diffs.push({
        path: localPath(content.path),
        ...(typeof oldText === 'string' ? { oldText, previous: 'text' as const } : {}),
        ...(oldText === null ? { previous: 'none' as const } : {}),
        newText: clip(newText, DIFF_SIDE_LIMIT),
      })
    } else if (content.type === KEPT_PICTURE) pictured = true
  }
  const result = { texts, diffs, ...(pictured ? { pictured } : {}) }
  shownContents.set(items, result)
  return result
}

function parsedToolLocations(items: readonly unknown[]): string[] {
  const cached = shownLocations.get(items)
  if (cached) return cached
  const locations: string[] = []
  for (const item of items) {
    if (locations.length >= 64) break
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>
      if (typeof rec.path === 'string' && (rec.line === undefined || rec.line === null || Number.isSafeInteger(rec.line))) {
        locations.push(rec.line != null ? `${localPath(rec.path)}:${rec.line as number}` : localPath(rec.path))
        continue
      }
    }
    const parsed = toolLocation.safeParse(item)
    if (parsed.success) {
      locations.push(parsed.data.line != null ? `${localPath(parsed.data.path)}:${parsed.data.line}` : localPath(parsed.data.path))
    }
  }
  shownLocations.set(items, locations)
  return locations
}

export function toolDetail(state: ToolState): ToolDetail {
  const kind = toolKind(state.kind)
  if (state.simulatorInput)
    return simulatorInputDetail(state.simulatorInput, state.rawInput, {
      ...(kind ? { kind } : {}),
      ...(state.final?.note ? { output: state.final.note } : {}),
      ...(state.decision ? { decision: state.decision } : {}),
      ...(state.judged ? { judged: state.judged } : {}),
      ...(state.blocked ? { blocked: state.blocked } : {}),
    })
  const { texts, diffs, pictured } = parsedToolContent(state.content)
  // The raw output of a result that is a picture holds the picture's data.
  let output = texts.length ? texts.join('\n') : state.rawOutput !== undefined && !pictured ? pretty(state.rawOutput) : undefined
  let outputWithoutFiles = state.outputWithoutFiles
  if (state.final?.note) output = output ? `${output}\n\n${state.final.note}` : state.final.note
  if (state.final?.note && outputWithoutFiles !== undefined)
    outputWithoutFiles = outputWithoutFiles ? `${outputWithoutFiles}\n\n${state.final.note}` : state.final.note
  const locations = parsedToolLocations(state.locations)
  const ui = extractToolUi(state)
  const growing = state.status === 'in_progress' && !state.final
  return {
    ...(kind ? { kind } : {}),
    ...(state.title ? { title: clip(state.title, 1000) } : {}),
    ...(state.rawInput !== undefined ? { input: shownInput(state) } : {}),
    ...(output !== undefined ? { output: clipOutput(output, growing) } : {}),
    ...(state.exitCode !== undefined ? { exitCode: state.exitCode } : {}),
    ...(outputWithoutFiles !== undefined ? { outputWithoutFiles: clipOutput(outputWithoutFiles, growing) } : {}),
    ...(locations.length ? { locations } : {}),
    ...(state.actions?.length ? { actions: state.actions } : {}),
    ...(diffs.length ? { diffs } : {}),
    ...(state.decision ? { decision: state.decision } : {}),
    ...(state.judged ? { judged: { by: state.judged.by, outcome: state.judged.outcome } } : {}),
    ...(state.blocked
      ? {
          blocked: {
            by: state.blocked.by,
            source: state.blocked.source,
            ...(state.blocked.reason ? { reason: clip(state.blocked.reason, BLOCK_REASON_LIMIT) } : {}),
          },
        }
      : {}),
    ...(state.plan ? { plan: clip(state.plan, TOOL_TEXT_LIMIT) } : {}),
    ...(state.imageGeneration ? { imageGeneration: true as const } : {}),
    ...(ui ? { ui } : {}),
    ...(state.mcpApp && isMcpAppMeta(state.mcpApp) ? { mcpApp: state.mcpApp } : {}),
  }
}

const RENDER_UI_PATTERN = new RegExp(
  `^(?:mcp__latch[-_]skills__|latch[-_]skills(?:\\s*[:/.]\\s*|__|_)|generative[-_]ui:)?${RENDER_UI_TOOL_NAME}$`,
  'u',
)

// Some adapters serialize either the document or its arguments wrapper. Bound decoding work on malformed input.
function unwrapRenderUiInput(raw: unknown): unknown {
  let value = raw
  for (let depth = 0; depth < 4; depth++) {
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value)
        continue
      } catch {
        return undefined
      }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    if ('blocks' in value || 'html' in value || 'kind' in value) return value
    if ('arguments' in value) value = value.arguments
    else if ('input' in value) value = value.input
    else return undefined
  }
  return value
}

function unwrapLazyRenderUiCall(raw: unknown): unknown {
  let wrapper = raw
  if (typeof wrapper === 'string' && wrapper.length <= 256 * 1024) {
    try {
      wrapper = JSON.parse(wrapper)
    } catch {
      return undefined
    }
  }
  if (!wrapper || typeof wrapper !== 'object' || Array.isArray(wrapper)) return undefined
  const record = wrapper as Record<string, unknown>
  const server = typeof record.ServerName === 'string' ? record.ServerName.trim() : undefined
  const tool = typeof record.ToolName === 'string' ? record.ToolName.trim() : undefined
  if ((server !== 'latch-skills' && server !== 'latch_skills') || tool !== RENDER_UI_TOOL_NAME) return undefined
  return unwrapRenderUiInput(record.Arguments)
}

function extractToolUi(state: ToolState): LatchUiDocument | undefined {
  if (state.status !== 'completed' || state.final?.state === 'failed' || state.final?.state === 'cancelled') return undefined
  // A localized display title cannot override a different, explicit tool name.
  const rawLabel = state.name?.trim() || state.title?.trim()?.replace(/^(?:调用|Run)\s+/u, '')
  if (!rawLabel) return undefined
  const candidate =
    rawLabel === 'call_mcp_tool'
      ? unwrapLazyRenderUiCall(state.rawInput)
      : RENDER_UI_PATTERN.test(rawLabel)
        ? unwrapRenderUiInput(state.rawInput)
        : undefined
  if (candidate === undefined) return undefined
  const checked = validateLatchUiDocument(candidate)
  return checked.ok ? checked.document : undefined
}

function toolMessageState(state: ToolState): Message['state'] {
  if (state.awaiting > 0) return 'awaiting-approval'
  if (state.final) return state.final.state
  switch (state.status) {
    case 'in_progress':
      return 'running'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'failed'
    default:
      return 'queued'
  }
}

export function toolMessage(state: ToolState): Message {
  const tool = toolDetail(state)
  return {
    id: state.id,
    role: 'tool',
    toolName: toolLabel(state),
    state: toolMessageState(state),
    text: state.simulatorInput ? [tool.title, tool.input].filter(Boolean).join(' · ') : (tool.output ?? tool.input ?? tool.title ?? ''),
    tool,
    ...(state.attachments?.length ? { attachments: state.attachments } : {}),
    ...(state.createdAt ? { createdAt: state.createdAt } : {}),
    ...(state.startedAt ? { startedAt: state.startedAt } : {}),
    ...(state.completedAt ? { completedAt: state.completedAt } : {}),
  }
}

/** A stored tool row whose turn ended unsettled and which may have acted: running, or queued once allowed. */
export function toolRowMayHaveRun(message: StoredRow): boolean {
  if (message.role !== 'tool' || message.subagent) return false
  return (
    message.state === 'running'
    || (message.state === 'queued'
      && message.tool !== undefined
      && mayHaveRun({ decision: message.tool.decision, judged: message.tool.judged }))
  )
}

/** Restart recovery for persisted tool rows whose turn can no longer report a result; a waiting ask was answered by nobody. */
export function settleToolMessage(message: RowDraft, at: string): boolean {
  if (message.role !== 'tool') return false
  let note: string
  const asked = message.state === 'awaiting-approval'
  if (message.tool?.imageGeneration && (message.state === 'running' || message.state === 'queued')) {
    message.state = 'cancelled'
    note = IMAGE_NOT_MADE
  } else if (toolRowMayHaveRun(message)) {
    message.state = 'failed'
    note = OUTCOME_UNKNOWN
  } else if (message.state === 'queued' || asked) {
    message.state = 'cancelled'
    note = NOT_STARTED
  } else return false
  const output = message.tool?.output ? `${message.tool.output}\n\n${note}` : note
  message.tool = { ...message.tool, output, ...(asked ? { decision: { outcome: 'cancelled' as const, at } } : {}) }
  message.text = output
  return true
}

const PLAN_STATUS_MAP: ReadonlyMap<string, PlanEntry['status']> = new Map<string, PlanEntry['status']>([
  ['pending', 'pending'],
  ['in_progress', 'in_progress'],
  ['inProgress', 'in_progress'],
  ['running', 'in_progress'],
  ['active', 'in_progress'],
  ['completed', 'completed'],
  ['done', 'completed'],
  ['skipped', 'skipped'],
  ['cancelled', 'skipped'],
  ['canceled', 'skipped'],
  ['failed', 'failed'],
  ['error', 'failed'],
])
const PLAN_PRIORITY = new Set(['high', 'medium', 'low'])

interface PlanInput {
  content: string
  status?: string | null
  priority?: string | null
  note?: string | null
}

function planEntry(entry: PlanInput): PlanEntry {
  return {
    content: clip(entry.content, 4000),
    status: PLAN_STATUS_MAP.get(entry.status ?? '') ?? 'pending',
    ...(PLAN_PRIORITY.has(entry.priority ?? '') ? { priority: entry.priority as NonNullable<PlanEntry['priority']> } : {}),
    ...(typeof entry.note === 'string' && entry.note.trim() ? { note: clip(entry.note.trim(), 500) } : {}),
  }
}

export function planEntries(entries: PlanInput[]): PlanEntry[] {
  return entries.map(planEntry)
}

const PLAN_TASK_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\[(.)\]\s+(\S.*)$/u
const PLAN_LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+(\S.*)$/u
const PLAN_FENCE = /^\s*(?:```|~~~)/u

/**
 * The steps of a plan an agent sent as Markdown, for the checklist: its task-list lines with their ticks (a mark other
 * than a tick or a blank is a step not yet done), or, when it has none, its list lines as steps not yet begun.
 * Headings, prose and fenced code are left out; a plan with no list has no steps, which the caller reads as nothing
 * said of the checklist.
 */
export function markdownPlanEntries(content: string): PlanEntry[] {
  const tasks: PlanEntry[] = []
  const items: PlanEntry[] = []
  let fenced = false
  for (const line of clip(content, TEXT_LIMIT).split(/\r?\n/u)) {
    if (PLAN_FENCE.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const task = PLAN_TASK_LINE.exec(line)
    if (task) tasks.push(planEntry({ content: task[2].trim(), status: task[1] === 'x' || task[1] === 'X' ? 'completed' : 'pending' }))
    else if (!tasks.length) {
      const item = PLAN_LIST_LINE.exec(line)
      if (item) items.push(planEntry({ content: item[1].trim() }))
    }
  }
  return tasks.length ? tasks : items
}

const CHECKLIST_TOOLS = new Set(['update_steps', 'update_plan', 'todo_write', 'write_todos', 'todowrite', 'TodoWrite', 'updateTodos'])

/** Extracts checklist entries from a harness's own step/todo tool input (`steps` or `todos`), when present. */
export function toolPlanEntries(name: string | undefined, rawInput: unknown): PlanEntry[] | undefined {
  if (!name || !CHECKLIST_TOOLS.has(name) || !rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined
  const input = rawInput as Record<string, unknown>
  const list = Array.isArray(input.steps) ? input.steps : Array.isArray(input.todos) ? input.todos : undefined
  if (!list) return undefined
  const entries: PlanEntry[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const status = typeof record.status === 'string' ? record.status : undefined
    const activeForm = status === 'in_progress' && typeof record.activeForm === 'string' ? record.activeForm.trim() : ''
    const content =
      activeForm
      || (typeof record.title === 'string' ? record.title.trim() : '')
      || (typeof record.content === 'string' ? record.content.trim() : '')
      || (typeof record.description === 'string' ? record.description.trim() : '')
    if (!content) continue
    entries.push(
      planEntry({
        content,
        status,
        priority: typeof record.priority === 'string' ? record.priority : undefined,
        note: typeof record.note === 'string' ? record.note : undefined,
      }),
    )
  }
  return entries
}

export type ConfigSource = 'options' | 'legacy'
export interface FoldedConfig {
  source: ConfigSource
  options: SessionConfigOption[]
  /** Legacy selectors alongside modern options, keyed by their reserved IDs. */
  legacySelectors?: string[]
}

/** Keep the active entry visible even when it falls outside a large menu's first page. */
function menu<T>(entries: Iterable<T>, limit: number, selected: (entry: T) => boolean): T[] {
  const page: T[] = []
  let included = false
  for (const entry of entries) {
    if (page.length < limit) {
      page.push(entry)
      included ||= selected(entry)
    } else if (included) break
    else if (selected(entry)) {
      page[limit - 1] = entry
      break
    }
  }
  return page
}

const BLOCKED_BOOLEAN_CATEGORIES = new Set([
  'mode',
  'modes',
  'permission',
  'permissions',
  'approval',
  'approvals',
  'auth',
  'sandbox',
  'trust',
  'security',
])

const BLOCKED_BOOLEAN_TOKENS = new Set([
  'mode',
  'allow',
  'allowed',
  'approve',
  'approval',
  'approvals',
  'yolo',
  'bypass',
  'skip',
  'permission',
  'permissions',
  'sandbox',
  'unsandboxed',
  'trust',
  'trusted',
  'unsafe',
  'danger',
  'dangerous',
  'force',
  'unattended',
  'network',
  'external',
  'persist',
])

const BLOCKED_BOOLEAN_COMPOUNDS = new Set([
  'allowall',
  'fullaccess',
  'autoaccept',
  'autoapprove',
  'autorun',
  'autoedit',
  'automode',
  'bypasspermissions',
  'skippermissions',
])

/**
 * Boolean config options must never silently widen tool permissions, sandbox boundaries, or default persistence
 * outside `modeLadder` + readback. Any category or identifier naming permissions, approvals, modes, sandboxes,
 * network/external access, or persistence is withheld from the UI and config writes.
 */
export function isSafeBooleanOption(id: string, category?: string | null): boolean {
  if (category && BLOCKED_BOOLEAN_CATEGORIES.has(category.trim().toLowerCase())) return false
  const tokens = id
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean)
  if (!tokens.length) return false
  if (tokens.some(token => BLOCKED_BOOLEAN_TOKENS.has(token))) return false
  const collapsed = tokens.join('')
  if (BLOCKED_BOOLEAN_COMPOUNDS.has(collapsed)) return false
  return true
}

function selectConfig(item: unknown, latchMarks: boolean): SessionConfigOption[] {
  const parsed = configOption.safeParse(item)
  if (!parsed.success) return []
  const option = parsed.data
  if (option.type === 'boolean' && typeof option.currentValue === 'boolean') {
    if (!isSafeBooleanOption(option.id, option.category)) return []
    return [
      {
        id: option.id,
        name: clip(option.name, 200),
        kind: 'boolean',
        currentValue: option.currentValue ? 'true' : 'false',
        ...(option.category ? { category: option.category } : {}),
        ...(option.description ? { description: clip(option.description, 1000) } : {}),
        options: [
          { value: 'false', name: '关' },
          { value: 'true', name: '开' },
        ],
      },
    ]
  }
  if (option.type !== 'select' || typeof option.currentValue !== 'string' || !option.options) return []
  function* choices() {
    for (const entry of option.options ?? []) {
      if (!('group' in entry)) yield { ...entry, group: undefined }
      else for (const value of entry.options) yield { ...value, group: clip(entry.name.trim(), 200) }
    }
  }
  const values = menu(choices(), 500, entry => entry.value === option.currentValue)
  if (!values.length) return []
  // Two groups of one name read as one, and the current value of a long list may stand away from its group.
  const groups = new Set(values.map(value => value.group))
  const grouped = groups.size > 1 ? [...groups].flatMap(group => values.filter(value => value.group === group)) : values
  return [
    {
      id: option.id,
      name: clip(option.name, 200),
      currentValue: option.currentValue,
      ...(option.category ? { category: option.category } : {}),
      ...(option.description ? { description: clip(option.description, 1000) } : {}),
      options: grouped.map(value => {
        // Only a wire of Latch's own speaks for Latch here: an ACP agent cannot grey out a mode the person may choose.
        const unavailable = latchMarks ? value._meta?.[UNAVAILABLE_META] : undefined
        return {
          value: value.value,
          name: clip(value.name, 200),
          ...(value.description ? { description: clip(value.description, 1000) } : {}),
          ...(typeof unavailable === 'string' && unavailable ? { unavailable: clip(unavailable, 200) } : {}),
          ...(value.group ? { group: value.group } : {}),
        }
      }),
    },
  ]
}

/**
 * `latchMarks`: the options come from a wire of Latch's own (Codex's app-server), whose `latch/…` marks are Latch's.
 * `hidden`: option IDs the profile withholds (`HarnessProfile.hiddenConfig`), dropped as they are read so no list, start
 * choice or change can name them.
 */
export function configFromOptions(items: unknown[], latchMarks = false, hidden: readonly string[] = []): SessionConfigOption[] {
  return items
    .slice(0, 32)
    .flatMap(item => selectConfig(item, latchMarks))
    .filter(option => !hidden.includes(option.id))
}

/** A modern report takes precedence for its own selectors, even when a selector is hidden or unreadable. */
export function mergeSelectors(
  items: unknown[],
  legacy: SessionConfigOption[],
  latchMarks: boolean,
  hidden: readonly string[],
): FoldedConfig {
  const options = configFromOptions(items, latchMarks, hidden)
  const keep =
    items.length > 32
      ? []
      : legacy.filter(
          option =>
            !hidden.includes(option.id)
            && !items.some(
              item =>
                item
                && typeof item === 'object'
                && (('id' in item && item.id === option.id) || ('category' in item && item.category === option.id)),
            ),
        )
  if (!keep.length) return { source: 'options', options }
  return { source: 'options', options: [...options, ...keep], legacySelectors: keep.map(option => option.id) }
}

/** ACP agents may migrate one selector at a time. Keep the method that supplied each active selector. */
export function foldConfig(state: SessionState, latchMarks = false, hidden: readonly string[] = []): FoldedConfig | undefined {
  const options: SessionConfigOption[] = []
  if (state.models?.availableModels.length) {
    options.push({
      id: 'model',
      name: '模型',
      category: 'model',
      currentValue: state.models.currentModelId,
      options: menu(state.models.availableModels, 500, entry => entry.modelId === state.models?.currentModelId).map(model => ({
        value: model.modelId,
        name: clip(model.name, 200),
        ...(model.description ? { description: clip(model.description, 1000) } : {}),
      })),
    })
  }
  if (state.modes?.availableModes.length) {
    options.push({
      id: 'mode',
      name: '模式',
      category: 'mode',
      currentValue: state.modes.currentModeId,
      options: menu(state.modes.availableModes, 100, entry => entry.id === state.modes?.currentModeId).map(mode => ({
        value: mode.id,
        name: clip(mode.name, 200),
        ...(mode.description ? { description: clip(mode.description, 1000) } : {}),
      })),
    })
  }
  if (state.configOptions?.length) return mergeSelectors(state.configOptions, options, latchMarks, hidden)
  const visible = hidden.length ? options.filter(option => !hidden.includes(option.id)) : options
  return visible.length ? { source: 'legacy', options: visible } : undefined
}

/** Display name of the current value of the `model` category. */
export function modelName(config: SessionConfigOption[] | undefined): string | undefined {
  const option = config?.find(item => item.category === 'model')
  if (!option) return undefined
  return option.options.find(value => value.value === option.currentValue)?.name ?? option.currentValue
}

/** The thinking level the session runs at, as the agent names it. */
export function thinkingName(config: SessionConfigOption[] | undefined): string | undefined {
  const option = config?.find(item => item.category === 'thought_level')
  if (!option) return undefined
  return option.options.find(value => value.value === option.currentValue)?.name ?? option.currentValue
}
