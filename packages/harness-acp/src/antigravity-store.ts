/**
 * Bounded read-only reader for Antigravity's subagent session logs (`brain/<conversationId>/.system_generated/logs/transcript.jsonl`).
 *
 * Antigravity (`agy acp`) runs `invoke_subagent` in an isolated conversation directory under `<home>/<geminiDir>/<appDataDir>/brain/`
 * without streaming child `session/update` notifications on the parent's ACP session. When the Host enables `cliStore`
 * (real local Host, never test Hosts unless explicitly configured with a temporary home), this module reads the child's
 * compact `transcript.jsonl` without following symlinks, within strict size and entry bounds, and maps its steps,
 * tool calls, usage and final reply into browser-safe `Subagent` fields.
 */
import { constants, type Stats } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import type { Message, Subagent, SubagentStats, SubagentWorkspaceMode, TokenUsage } from '@latch-code/protocol'
import { append, clip, mergeTool, TOOL_TEXT_LIMIT, toolMessage, type ToolState } from './mapping.ts'
import { MAX_DEPTH, upsertSubagentStep } from './subagents.ts'

const AGY_CONVERSATION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const FILE_BYTES = 16 * 1024 * 1024
const PARENT_TAIL_BYTES = 4 * 1024 * 1024
const PARENT_PROGRESS_BYTES = 512 * 1024
const LINE_BYTES = 4 * 1024 * 1024
const MAX_LINES = 20_000
const TERMINATED_REPLY = '⚠ Agent execution terminated due to error.'
const WRAPPER_TIMESTAMPS = /^(?:(?:Created|Completed) At: ([^\r\n]+)\r?\n)+/u
const COMPLETED_AT_LINE = /^Completed At: ([^\r\n]+)$/mu
const CHILD_CONVERSATION_ID = /\bconversation[_ ]?id["':=\s]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/iu

export interface AntigravityStorePlace {
  home: string
  uid: number
  args: readonly string[]
  redact: (text: string) => string
  /** Only for one run or reactive wait. A nested transcript can advance without a write to its parent. */
  leaves?: Map<string, { revision: string; snapshot: AntigravitySubagentSnapshot }>
  /** Stat-revision cache for parent transcript progress polling within one run or wait. */
  parentProgress?: Map<string, { revision: string; progress: AntigravityParentTurnProgress }>
  /** Stat-revision cache for parent `invoke_subagent` recovery within one run or wait. */
  parentSubagents?: Map<string, { revision: string; refs: AntigravitySpawnedRef[] }>
}

export interface AntigravitySubagentSnapshot {
  steps: Message[]
  model?: string
  result?: string
  error?: string
  status: 'running' | 'done' | 'failed'
  stats: SubagentStats
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function safeSubpath(base: string, candidate: string): string | undefined {
  if (!candidate || candidate.includes('\0')) return undefined
  const resolved = isAbsolute(candidate) ? normalize(candidate) : resolve(base, candidate)
  if (!isAbsolute(resolved)) return undefined
  if (!isAbsolute(candidate)) {
    const rel = relative(base, resolved)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
  }
  return resolved
}

/** Resolves Antigravity's `<home>/<geminiDir>/<appDataDir>` directory from `args`, matching `agy`'s own flag precedence. */
export function resolveAntigravityAppDataDir(home: string, args: readonly string[]): string | undefined {
  if (!home || !isAbsolute(home) || home.includes('\0')) return undefined
  let geminiFlag: string | undefined
  let appDataFlag: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    const eq = /^--?(gemini[-_]dir|app[-_]data[-_]dir)=(.*)$/u.exec(arg)
    if (eq) {
      const key = eq[1]!.replaceAll('_', '-')
      if (key === 'gemini-dir') geminiFlag = eq[2]!
      else appDataFlag = eq[2]!
      continue
    }
    const bare = /^--?(gemini[-_]dir|app[-_]data[-_]dir)$/u.exec(arg)
    if (bare && i + 1 < args.length) {
      const key = bare[1]!.replaceAll('_', '-')
      const next = args[++i]!
      if (key === 'gemini-dir') geminiFlag = next
      else appDataFlag = next
    }
  }
  const geminiDir = geminiFlag !== undefined ? safeSubpath(home, geminiFlag) : join(home, '.gemini')
  if (!geminiDir) return undefined
  if (appDataFlag !== undefined) {
    return isAbsolute(appDataFlag) ? safeSubpath(geminiDir, appDataFlag) : safeSubpath(geminiDir, appDataFlag)
  }
  return join(geminiDir, 'antigravity-cli')
}

async function ownDirectory(path: string, uid: number): Promise<boolean> {
  try {
    const info = await lstat(path)
    return info.isDirectory() && !info.isSymbolicLink() && info.uid === uid
  } catch {
    return false
  }
}

async function verifyOwnedChain(base: string, segments: readonly string[], uid: number): Promise<string | undefined> {
  if (!(await ownDirectory(base, uid))) return undefined
  let current = base
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\0'))
      return undefined
    current = join(current, segment)
    if (!(await ownDirectory(current, uid))) return undefined
  }
  return current
}

async function openOwnFile(path: string, uid: number, limit?: number): Promise<{ handle: FileHandle; info: Stats } | undefined> {
  let handle: FileHandle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return undefined
  }
  try {
    const info = await handle.stat()
    if (info.isFile() && info.uid === uid && info.size > 0 && (limit === undefined || info.size <= limit)) return { handle, info }
  } catch {
    /* Closed below. */
  }
  await handle.close().catch(() => {})
  return undefined
}

function statRevision(info: Stats): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')
}

async function resolveVerifiedTranscriptPath(place: AntigravityStorePlace, conversationId: string): Promise<string | undefined> {
  if (!AGY_CONVERSATION_UUID.test(conversationId)) return undefined
  const normalizedId = conversationId.toLowerCase()
  const appDataDir = resolveAntigravityAppDataDir(place.home, place.args)
  if (!appDataDir) return undefined
  if (appDataDir.startsWith(`${place.home}${sep}`)) {
    const relParts = relative(place.home, appDataDir).split(sep).filter(Boolean)
    if (!(await verifyOwnedChain(place.home, relParts, place.uid))) return undefined
  } else if (!(await ownDirectory(appDataDir, place.uid))) {
    return undefined
  }
  const logsDir = await verifyOwnedChain(appDataDir, ['brain', normalizedId, '.system_generated', 'logs'], place.uid)
  return logsDir ? join(logsDir, 'transcript.jsonl') : undefined
}

async function readJsonLines(handle: FileHandle, size: number, startOffset = 0): Promise<Record<string, unknown>[] | undefined> {
  const entries: Record<string, unknown>[] = []
  let pending: Buffer[] = []
  let pendingBytes = 0
  const from = Math.max(0, Math.min(startOffset, size))
  if (from >= size) return entries
  let skipLeadingPartial = false
  if (from > 0) {
    // Check whether `from` lands directly on a line boundary; otherwise discard up to the first newline.
    const prev = Buffer.allocUnsafe(1)
    const { bytesRead } = await handle.read(prev, 0, 1, from - 1)
    skipLeadingPartial = !(bytesRead === 1 && prev[0] === 0x0a)
  }
  const chunk = Buffer.alloc(Math.min(size - from, 256 * 1024))
  let lines = 0
  const pushLine = (raw: Buffer): boolean => {
    if (skipLeadingPartial) {
      skipLeadingPartial = false
      return true
    }
    const text = raw.toString('utf8').trim()
    if (!text) return true
    if (++lines > MAX_LINES) return false
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) entries.push(parsed)
    } catch {
      /* An incomplete trailing line while the subagent is writing is ignored. */
    }
    return true
  }
  for (let position = from; position < size;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position)
    if (!bytesRead) break
    position += bytesRead
    let start = 0
    const data = chunk.subarray(0, bytesRead)
    for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, start)) {
      const piece = data.subarray(start, newline)
      start = newline + 1
      if (skipLeadingPartial) {
        skipLeadingPartial = false
        pending = []
        pendingBytes = 0
        continue
      }
      if (pendingBytes + piece.length > LINE_BYTES) return undefined
      const line = pendingBytes ? Buffer.concat([...pending, piece]) : piece
      pending = []
      pendingBytes = 0
      // A partial prefix cannot say whether a child is still running.
      if (!pushLine(line)) return undefined
    }
    if (start < data.length) {
      if (skipLeadingPartial) continue
      const rest = Buffer.from(data.subarray(start))
      pendingBytes += rest.length
      if (pendingBytes > LINE_BYTES) return undefined
      pending.push(rest)
    }
  }
  if (pendingBytes && !pushLine(Buffer.concat(pending))) return undefined
  return entries
}

function decodeToolArgs(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return {}
  const decoded: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') {
      decoded[key] = value
      continue
    }
    const trimmed = value.trim()
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith('{') && trimmed.endsWith('}'))
      || (trimmed.startsWith('[') && trimmed.endsWith(']'))
      || trimmed === 'true'
      || trimmed === 'false'
      || trimmed === 'null'
      || /^-?\d+(?:\.\d+)?$/u.test(trimmed)
    ) {
      try {
        decoded[key] = JSON.parse(trimmed)
        continue
      } catch {
        /* Keep the original string when it is not JSON. */
      }
    }
    decoded[key] = value
  }
  return decoded
}

function stripGenericHeader(raw: string): { body: string; completedAt?: string } {
  const completedMatch = COMPLETED_AT_LINE.exec(raw)
  const completedAt = completedMatch?.[1]?.trim()
  const body = raw.replace(WRAPPER_TIMESTAMPS, '')
  return {
    body,
    ...(completedAt && Number.isFinite(Date.parse(completedAt)) ? { completedAt } : {}),
  }
}

const TOOL_KIND_MAP: Readonly<Record<string, string>> = {
  read_file: 'read',
  view_file: 'read',
  view_file_outline: 'read',
  view_code_item: 'read',
  list_dir: 'search',
  find_by_name: 'search',
  grep_search: 'search',
  code_search: 'search',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  write_file: 'edit',
  write_to_file: 'edit',
  delete_file: 'delete',
  run_command: 'execute',
  search_web: 'fetch',
  read_url_content: 'fetch',
}

function redactValue(value: unknown, redact: (text: string) => string, depth = 0): unknown {
  if (typeof value === 'string') return redact(value)
  if (depth >= 8 || typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.slice(0, 64).map(item => redactValue(item, redact, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value).slice(0, 64)) {
    out[redact(key)] = redactValue(entry, redact, depth + 1)
  }
  return out
}

function antigravityToolDisplay(
  name: string,
  args: Record<string, unknown>,
  redact: (text: string) => string,
): {
  kind: string
  title: string
  rawInput: Record<string, unknown>
  locations?: Array<{ path: string; line?: number }>
  diff?: { path: string; oldText: string | null; newText: string }
} {
  const kind = TOOL_KIND_MAP[name] ?? 'other'
  const pathArg = [args.Path, args.TargetFile, args.AbsolutePath, args.DirectoryPath, args.SearchPath].find(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  )
  const lineArg = typeof args.StartLine === 'number' && Number.isInteger(args.StartLine) && args.StartLine > 0 ? args.StartLine : undefined
  const locations = pathArg ? [{ path: redact(pathArg), ...(lineArg ? { line: lineArg } : {}) }] : undefined
  const redactedArgs = () => redactValue(args, redact) as Record<string, unknown>

  if (name === 'run_command') {
    const command = typeof args.CommandLine === 'string' ? redact(args.CommandLine) : ''
    const summary = typeof args.toolSummary === 'string' && args.toolSummary.trim() ? redact(args.toolSummary.trim()) : undefined
    return {
      kind,
      title: clip(command || summary || 'run_command', 500),
      rawInput: { ...(command ? { command } : {}), ...(summary ? { summary } : {}) },
    }
  }

  if ((name === 'edit_file' || name === 'replace_file_content') && pathArg) {
    const oldText =
      typeof args.Target === 'string' ? redact(args.Target) : typeof args.TargetContent === 'string' ? redact(args.TargetContent) : ''
    const newText =
      typeof args.Replacement === 'string'
        ? redact(args.Replacement)
        : typeof args.ReplacementContent === 'string'
          ? redact(args.ReplacementContent)
          : ''
    return {
      kind,
      title: clip(`Edit ${basename(pathArg) || redact(pathArg)}`, 500),
      rawInput: { path: redact(pathArg) },
      ...(locations ? { locations } : {}),
      diff: { path: redact(pathArg), oldText, newText },
    }
  }

  if ((name === 'write_file' || name === 'write_to_file') && pathArg) {
    const body =
      typeof args.Content === 'string' ? redact(args.Content) : typeof args.CodeContent === 'string' ? redact(args.CodeContent) : ''
    const appendMode = args.Append === true
    return {
      kind,
      title: clip(`Write ${basename(pathArg) || redact(pathArg)}`, 500),
      rawInput: { path: redact(pathArg), ...(appendMode ? { append: true } : {}) },
      ...(locations ? { locations } : {}),
      ...(!appendMode ? { diff: { path: redact(pathArg), oldText: null, newText: body } } : {}),
    }
  }

  if (kind === 'read' && pathArg) {
    const range =
      typeof args.StartLine === 'number' && typeof args.EndLine === 'number'
        ? `:${args.StartLine}-${args.EndLine}`
        : lineArg
          ? `:${lineArg}`
          : ''
    return {
      kind,
      title: clip(`Read ${basename(pathArg) || redact(pathArg)}${range}`, 500),
      rawInput: redactedArgs(),
      ...(locations ? { locations } : {}),
    }
  }

  if (kind === 'search') {
    const query = [args.Query, args.Pattern, args.SearchTerm].find(
      (item): item is string => typeof item === 'string' && item.trim().length > 0,
    )
    const target = query ? redact(query.trim()) : pathArg ? basename(pathArg) || redact(pathArg) : ''
    return {
      kind,
      title: clip(target ? `${name} ${target}` : name, 500),
      rawInput: redactedArgs(),
      ...(locations ? { locations } : {}),
    }
  }

  if (kind === 'fetch') {
    const query = [args.query, args.Url, args.url].find((item): item is string => typeof item === 'string' && item.trim().length > 0)
    return {
      kind,
      title: clip(query ? `${name} ${redact(query.trim())}` : name, 500),
      rawInput: redactedArgs(),
    }
  }

  return {
    kind,
    title: clip(redact(name), 500),
    rawInput: redactedArgs(),
    ...(locations ? { locations } : {}),
  }
}

export function extractAntigravityConversationId(text: string, excludeId?: string): string | undefined {
  const excluded = excludeId?.toLowerCase()
  const direct = CHILD_CONVERSATION_ID.exec(text)?.[1]?.toLowerCase()
  if (direct && direct !== excluded) return direct
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed) && typeof parsed.conversationId === 'string' && AGY_CONVERSATION_UUID.test(parsed.conversationId)) {
      const id = parsed.conversationId.toLowerCase()
      if (id !== excluded) return id
    }
  } catch {
    /* Plain text tool output. */
  }
  const anyUuid = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/iu.exec(text)?.[1]?.toLowerCase()
  return anyUuid && anyUuid !== excluded ? anyUuid : undefined
}

export interface AntigravitySpawnedRef {
  conversationId: string
  role?: string
  typeName?: string
  prompt?: string
}

/** Returns the current byte size of a parent Antigravity session's `transcript.jsonl` (0 if not created yet). */
export async function readAntigravityParentSize(place: AntigravityStorePlace, parentConversationId: string): Promise<number | undefined> {
  const transcriptPath = await resolveVerifiedTranscriptPath(place, parentConversationId)
  if (!transcriptPath) return undefined
  const opened = await openOwnFile(transcriptPath, place.uid)
  if (!opened) return 0
  try {
    return opened.info.size
  } finally {
    await opened.handle.close().catch(() => {})
  }
}

/**
 * Reads `invoke_subagent` calls from a parent Antigravity session's `transcript.jsonl` to recover child `conversationId`s
 * when `agy acp` omits tool output on `tool_call_update`. Reads only a bounded tail window (or from `minOffset` when
 * scoped to the current turn), so arbitrarily large long-lived parent transcripts remain O(1) and never fail at 16 MiB.
 */
export async function readAntigravityParentSubagents(
  place: AntigravityStorePlace,
  parentConversationId: string,
  options?: { minOffset?: number },
): Promise<AntigravitySpawnedRef[]> {
  const transcriptPath = await resolveVerifiedTranscriptPath(place, parentConversationId)
  if (!transcriptPath) return []
  const normalizedParent = parentConversationId.toLowerCase()
  const opened = await openOwnFile(transcriptPath, place.uid)
  if (!opened) return []
  const size = opened.info.size
  const rawMin = options?.minOffset
  const minOffset = rawMin !== undefined && Number.isFinite(rawMin) && rawMin > 0 && rawMin <= size ? rawMin : 0
  const cacheKey = `${normalizedParent}:${minOffset}`
  const revision = statRevision(opened.info)
  let entries: Record<string, unknown>[] | undefined
  try {
    const cached = place.parentSubagents?.get(cacheKey)
    if (cached?.revision === revision) return cached.refs
    if (rawMin !== undefined && rawMin === size && rawMin > 0) {
      const empty: AntigravitySpawnedRef[] = []
      place.parentSubagents?.set(cacheKey, { revision, refs: empty })
      return empty
    }
    const startOffset = Math.max(minOffset, size - PARENT_TAIL_BYTES)
    entries = await readJsonLines(opened.handle, size, startOffset)
  } finally {
    await opened.handle.close().catch(() => {})
  }
  if (!entries?.length) {
    const empty: AntigravitySpawnedRef[] = []
    place.parentSubagents?.set(cacheKey, { revision, refs: empty })
    return empty
  }

  const refs: AntigravitySpawnedRef[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.type !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) continue
    // Collect GENERIC outputs belonging to this PLANNER_RESPONSE, tolerating interleaved SYSTEM_MESSAGE/NOTIFICATION lines.
    const generics: Record<string, unknown>[] = []
    let scan = i + 1
    while (scan < entries.length && generics.length < entry.tool_calls.length) {
      const next = entries[scan]!
      if (next.type === 'PLANNER_RESPONSE' || next.type === 'USER_INPUT') break
      if (next.type === 'GENERIC') generics.push(next)
      scan++
    }
    let genericIdx = 0
    for (const rawCall of entry.tool_calls) {
      if (!isRecord(rawCall)) continue
      const generic = generics[genericIdx++]
      if (rawCall.name !== 'invoke_subagent' || !generic || typeof generic.content !== 'string') continue
      const parsedGeneric = stripGenericHeader(generic.content)
      const childId = extractAntigravityConversationId(parsedGeneric.body, normalizedParent)
      if (!childId) continue
      const args = decodeToolArgs(rawCall.args)
      refs.push({
        conversationId: childId,
        ...(typeof args.Role === 'string' && args.Role.trim() ? { role: args.Role.trim() } : {}),
        ...(typeof args.TypeName === 'string' && args.TypeName.trim() ? { typeName: args.TypeName.trim() } : {}),
        ...(typeof args.Prompt === 'string' && args.Prompt.trim() ? { prompt: args.Prompt.trim() } : {}),
      })
    }
  }
  place.parentSubagents?.set(cacheKey, { revision, refs })
  return refs
}

export interface AntigravityParentTurnState {
  entryCount: number
  /** True while the parent's latest recorded step is a wakeup input, an in-flight/tool-calling step, or a tool result awaiting the next model step. */
  midTurn: boolean
}

export interface AntigravityParentTurnProgress extends AntigravityParentTurnState {
  /** Monotonic file byte size of the parent transcript, used alongside `entryCount` for tail-window progress checks. */
  byteSize: number
  /** Compact fingerprint of the latest recorded entry so in-place tail updates count as progress. */
  tailKey: string
  /** Timestamp of the latest recorded entry when present, used to recognize wakeups that wrote before baseline capture. */
  lastAtMs?: number
}

const PARENT_MID_TURN_TYPES = new Set(['USER_INPUT', 'GENERIC', 'SYSTEM_MESSAGE', 'NOTIFICATION', 'TOOL_RESULT'])

function summarizeParentEntries(entries: readonly Record<string, unknown>[]): {
  midTurn: boolean
  tailKey: string
  lastAtMs?: number
} {
  let midTurn = false
  let tailKey = 'empty'
  let lastAtMs: number | undefined
  for (const entry of entries) {
    const type = typeof entry.type === 'string' ? entry.type : ''
    const status = typeof entry.status === 'string' ? entry.status : ''
    const stepIndex = typeof entry.step_index === 'number' && Number.isFinite(entry.step_index) ? entry.step_index : -1
    const contentLen = typeof entry.content === 'string' ? entry.content.length : 0
    const createdAt = safeIso(entry.created_at)
    if (createdAt) lastAtMs = Date.parse(createdAt)
    if (PARENT_MID_TURN_TYPES.has(type)) {
      midTurn = true
      tailKey = `${type}:${status}:${stepIndex}:0:${contentLen}`
      continue
    }
    if (type === 'PLANNER_RESPONSE') {
      const hasCalls = Array.isArray(entry.tool_calls) && entry.tool_calls.some(isRecord)
      midTurn = hasCalls || (status !== 'DONE' && status !== 'ERROR' && status !== 'FAILED')
      tailKey = `${type}:${status}:${stepIndex}:${hasCalls ? 1 : 0}:${contentLen}`
    }
  }
  return { midTurn, tailKey, ...(lastAtMs !== undefined ? { lastAtMs } : {}) }
}

/**
 * Reads parent Antigravity `transcript.jsonl` progress, including a tail fingerprint, byte size and timestamp for wakeup
 * detection. Reads only a bounded tail window for large parent transcripts and reuses cached snapshots on unchanged stat.
 */
export async function readAntigravityParentTurnProgress(
  place: AntigravityStorePlace,
  parentConversationId: string,
): Promise<AntigravityParentTurnProgress | undefined> {
  const transcriptPath = await resolveVerifiedTranscriptPath(place, parentConversationId)
  if (!transcriptPath) return undefined
  const normalizedParent = parentConversationId.toLowerCase()
  const opened = await openOwnFile(transcriptPath, place.uid)
  if (!opened) return undefined
  const size = opened.info.size
  const revision = statRevision(opened.info)
  let entries: Record<string, unknown>[] | undefined
  try {
    const cached = place.parentProgress?.get(normalizedParent)
    if (cached?.revision === revision) return cached.progress
    const startOffset = size > PARENT_PROGRESS_BYTES ? size - PARENT_PROGRESS_BYTES : 0
    entries = await readJsonLines(opened.handle, size, startOffset)
    if (startOffset > 0 && (!entries || summarizeParentEntries(entries).tailKey === 'empty')) {
      entries = await readJsonLines(opened.handle, size, Math.max(0, size - PARENT_TAIL_BYTES))
    }
  } finally {
    await opened.handle.close().catch(() => {})
  }
  if (!entries) return undefined
  const summary = summarizeParentEntries(entries)
  const progress: AntigravityParentTurnProgress = {
    entryCount: entries.length,
    byteSize: size,
    midTurn: summary.midTurn,
    tailKey: summary.tailKey,
    ...(summary.lastAtMs !== undefined ? { lastAtMs: summary.lastAtMs } : {}),
  }
  place.parentProgress?.set(normalizedParent, { revision, progress })
  return progress
}

/**
 * Inspects a parent Antigravity conversation's `transcript.jsonl` to determine whether an unsolicited reactive-wakeup
 * continuation is currently mid-turn on disk (for example, while the model thinks silently before or between tool calls).
 */
export async function readAntigravityParentTurnState(
  place: AntigravityStorePlace,
  parentConversationId: string,
): Promise<AntigravityParentTurnState | undefined> {
  const progress = await readAntigravityParentTurnProgress(place, parentConversationId)
  return progress ? { entryCount: progress.entryCount, midTurn: progress.midTurn } : undefined
}

function workspaceModeOf(value: unknown): SubagentWorkspaceMode | undefined {
  return value === 'inherit' || value === 'branch' || value === 'share' || value === 'worktree' ? value : undefined
}

function extractUserFollowUp(content: string): string | undefined {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(content)
  const raw = (match ? match[1]! : content).trim()
  return raw || undefined
}

type SubagentSystemMessage = { kind: 'agent-message'; text: string } | { kind: 'background-wakeup' } | { kind: 'other' }

function classifySubagentSystemMessage(content: string, selfId: string): SubagentSystemMessage {
  const inner = /<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/u.exec(content)?.[1] ?? content
  const match = /^\[Message\]\s+timestamp=\S+\s+sender=([^\s]+)\s+priority=\S+\s+content=([\s\S]*)$/u.exec(inner.trim())
  if (!match) return { kind: 'other' }
  const sender = match[1]!.trim().toLowerCase()
  const body = match[2]!.trim()
  if (sender === 'system') return { kind: 'other' }
  if (sender.startsWith(`${selfId}/`)) return { kind: 'background-wakeup' }
  if (AGY_CONVERSATION_UUID.test(sender) && sender !== selfId && body) return { kind: 'agent-message', text: body }
  return { kind: 'other' }
}

function safeIso(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 100 && Number.isFinite(Date.parse(value)) ? value : undefined
}

function safeToken(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Reads one Antigravity subagent's `transcript.jsonl` into a browser-safe snapshot. Returns `undefined` when the ID is
 * not a UUID, any directory along the path is missing, unowned or a symlink, or the file cannot be safely read.
 */
export async function readAntigravitySubagent(
  place: AntigravityStorePlace,
  conversationId: string,
  depth = 1,
  visited: ReadonlySet<string> = new Set(),
): Promise<AntigravitySubagentSnapshot | undefined> {
  if (!AGY_CONVERSATION_UUID.test(conversationId) || depth > MAX_DEPTH) return undefined
  const normalizedId = conversationId.toLowerCase()
  if (visited.has(normalizedId)) return undefined

  const transcriptPath = await resolveVerifiedTranscriptPath(place, normalizedId)
  if (!transcriptPath) return undefined

  const opened = await openOwnFile(transcriptPath, place.uid, FILE_BYTES)
  if (!opened) return undefined
  const size = opened.info.size
  const revision = statRevision(opened.info)
  const leaves = depth === 1 ? place.leaves : undefined
  let entries: Record<string, unknown>[] | undefined
  try {
    const previous = leaves?.get(normalizedId)
    if (previous?.revision === revision) return previous.snapshot
    leaves?.delete(normalizedId)
    entries = await readJsonLines(opened.handle, size)
  } finally {
    await opened.handle.close().catch(() => {})
  }
  if (!entries?.length) return undefined

  const redact = (text: string) => place.redact(redactKnownSecrets(text))
  const steps: Message[] = []
  let model: string | undefined
  let startedAt: string | undefined
  let latestAt: string | undefined
  let toolCount = 0
  let totalInput = 0
  let totalOutput = 0
  let totalCacheRead = 0
  let sawCacheRead = false
  let sawUsage = false
  let lastReply: string | undefined
  let errorText: string | undefined
  let settledStatus: 'running' | 'done' | 'failed' = 'running'

  const pushStep = (step: Message): void => upsertSubagentStep(steps, step)

  let seenPromptInputs = 0
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const at = safeIso(entry.created_at)
    if (at) {
      startedAt ??= at
      latestAt = at
    }
    const type = typeof entry.type === 'string' ? entry.type : ''

    if (type === 'USER_INPUT') {
      seenPromptInputs++
      // The first prompt is already shown in the Subagent's Task Brief (`prompt`).
      // Subsequent USER_INPUT entries come from follow-ups: show them in the rail and reopen running status.
      if (seenPromptInputs > 1 && typeof entry.content === 'string') {
        const followUp = extractUserFollowUp(entry.content)
        if (followUp) {
          settledStatus = 'running'
          lastReply = undefined
          errorText = undefined
          pushStep({
            id: `agy:${sha256Hex(JSON.stringify([normalizedId, 'followup', entry.step_index ?? i]))}`,
            role: 'user',
            text: clip(redact(followUp), 8_000),
            ...(at ? { createdAt: at } : {}),
          })
        }
      }
      continue
    }

    if (type === 'SYSTEM_MESSAGE' && typeof entry.content === 'string') {
      const classified = classifySubagentSystemMessage(entry.content, normalizedId)
      if (classified.kind === 'agent-message') {
        seenPromptInputs++
        if (seenPromptInputs > 1) {
          settledStatus = 'running'
          lastReply = undefined
          errorText = undefined
          pushStep({
            id: `agy:${sha256Hex(JSON.stringify([normalizedId, 'followup', entry.step_index ?? i]))}`,
            role: 'user',
            text: clip(redact(classified.text), 8_000),
            ...(at ? { createdAt: at } : {}),
          })
        }
      } else if (classified.kind === 'background-wakeup') {
        settledStatus = 'running'
      }
      continue
    }

    if (type !== 'PLANNER_RESPONSE') continue

    if (typeof entry.model === 'string' && entry.model.trim()) {
      model = clip(redact(entry.model.trim()), 200)
    }
    const inTokens = safeToken(entry.input_tokens)
    const outTokens = safeToken(entry.output_tokens)
    const cacheRead = safeToken(entry.cache_read_tokens)
    if (inTokens !== undefined && outTokens !== undefined) {
      sawUsage = true
      // Antigravity's `input_tokens` excludes `cache_read_tokens` (`antigravityProfile.inputExcludesCache`).
      totalInput += inTokens + (cacheRead ?? 0)
      totalOutput += outTokens
      if (cacheRead !== undefined) {
        sawCacheRead = true
        totalCacheRead += cacheRead
      }
    }

    const rawCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls.filter(isRecord) : []
    const contentText = typeof entry.content === 'string' && entry.content.trim() ? redact(entry.content.trim()) : undefined
    const entryStatus = typeof entry.status === 'string' ? entry.status : ''

    if (rawCalls.length > 0) {
      settledStatus = 'running'
      if (contentText) {
        pushStep({
          id: `agy:${sha256Hex(JSON.stringify([normalizedId, 'text', entry.step_index ?? i]))}`,
          role: 'assistant',
          text: append('', contentText, TOOL_TEXT_LIMIT),
          state: 'completed',
          ...(at ? { createdAt: at } : {}),
        })
      }
      // Collect GENERIC results for this PLANNER_RESPONSE while tolerating interleaved SYSTEM_MESSAGE/NOTIFICATION entries.
      // Leave `i` at this PLANNER_RESPONSE so any interleaved SYSTEM_MESSAGE entries are still processed on subsequent iterations
      // (and GENERIC entries are simply skipped by the `if (type !== 'PLANNER_RESPONSE') continue` guard).
      const generics: Record<string, unknown>[] = []
      for (let scan = i + 1; scan < entries.length && generics.length < rawCalls.length; scan++) {
        const nextEntry = entries[scan]!
        if (nextEntry.type === 'PLANNER_RESPONSE' || nextEntry.type === 'USER_INPUT') break
        if (nextEntry.type === 'GENERIC') generics.push(nextEntry)
      }
      for (let callIdx = 0; callIdx < rawCalls.length; callIdx++) {
        const call = rawCalls[callIdx]!
        const toolName = typeof call.name === 'string' && call.name.trim() ? call.name.trim() : 'tool'
        const decodedArgs = decodeToolArgs(call.args)
        const generic = generics[callIdx]

        // `update_steps` is Antigravity's internal UI checklist, not an execution step of the subagent.
        if (toolName === 'update_steps') continue

        toolCount++
        const rawGenericContent = generic && typeof generic.content === 'string' ? generic.content : undefined
        const parsedGeneric = rawGenericContent !== undefined ? stripGenericHeader(rawGenericContent) : undefined
        const completedAt = parsedGeneric?.completedAt ?? (generic ? safeIso(generic.created_at) : undefined)
        if (completedAt) latestAt = completedAt

        if (toolName === 'invoke_subagent') {
          const childTitle =
            typeof decodedArgs.Role === 'string' && decodedArgs.Role.trim()
              ? clip(redact(decodedArgs.Role.trim()), 120)
              : typeof decodedArgs.TypeName === 'string' && decodedArgs.TypeName.trim()
                ? clip(redact(decodedArgs.TypeName.trim()), 120)
                : '子 Agent'
          const childRole =
            typeof decodedArgs.TypeName === 'string' && decodedArgs.TypeName.trim()
              ? clip(redact(decodedArgs.TypeName.trim()), 80)
              : undefined
          const childPrompt =
            typeof decodedArgs.Prompt === 'string' && decodedArgs.Prompt.trim()
              ? clip(redact(decodedArgs.Prompt.trim()), 16_000)
              : undefined
          const childModel =
            typeof decodedArgs.Model === 'string' && decodedArgs.Model.trim() && decodedArgs.Model !== 'inherit'
              ? clip(redact(decodedArgs.Model.trim()), 120)
              : undefined
          const workspaceMode = workspaceModeOf(decodedArgs.Workspace)
          const nestedId = parsedGeneric ? extractAntigravityConversationId(parsedGeneric.body, normalizedId) : undefined
          const nestedSnap =
            nestedId && depth + 1 <= MAX_DEPTH
              ? await readAntigravitySubagent(place, nestedId, depth + 1, new Set([...visited, normalizedId]))
              : undefined
          const subStatus: Subagent['status'] = nestedSnap?.status ?? 'running'
          const nestedSubagent: Subagent = {
            title: childTitle,
            ...(childRole ? { role: childRole } : {}),
            ...(childModel || nestedSnap?.model ? { model: nestedSnap?.model ?? childModel } : {}),
            ...(workspaceMode ? { workspaceMode } : {}),
            observability: nestedSnap ? 'streamed' : 'envelope',
            async: true,
            ...(childPrompt ? { prompt: childPrompt } : {}),
            status: subStatus,
            steps: nestedSnap?.steps ?? [],
            ...(nestedSnap?.result ? { result: nestedSnap.result } : {}),
            ...(nestedSnap?.error ? { error: nestedSnap.error } : {}),
            ...(nestedSnap?.stats ? { stats: nestedSnap.stats } : {}),
          }
          pushStep({
            id: `subagent:${sha256Hex(JSON.stringify([normalizedId, entry.step_index ?? i, callIdx]))}`,
            role: 'tool',
            text: '',
            toolName: 'subagent',
            state: subStatus === 'done' ? 'completed' : subStatus === 'failed' ? 'failed' : 'running',
            ...(at ? { createdAt: at } : {}),
            subagent: nestedSubagent,
          })
          continue
        }

        const display = antigravityToolDisplay(toolName, decodedArgs, redact)
        const state: ToolState = {
          id: `tool:${sha256Hex(JSON.stringify([normalizedId, entry.step_index ?? i, callIdx]))}`,
          content: [],
          locations: [],
          awaiting: 0,
        }
        const outputBody = parsedGeneric ? redact(parsedGeneric.body.trimEnd()) : undefined
        const failed =
          (generic && typeof generic.status === 'string' && generic.status !== 'DONE')
          || (toolName === 'run_command' && outputBody !== undefined && /^Command exited with code [1-9]\d*\./mu.test(outputBody))
        const contentItems: unknown[] = []
        if (display.diff) {
          contentItems.push({
            type: 'diff',
            path: display.diff.path,
            oldText: display.diff.oldText,
            newText: display.diff.newText,
          })
        }
        if (outputBody) {
          contentItems.push({ type: 'content', content: { type: 'text', text: clip(outputBody, TOOL_TEXT_LIMIT) } })
        }
        mergeTool(
          state,
          {
            toolCallId: `${entry.step_index ?? i}:${callIdx}`,
            name: toolName,
            title: display.title,
            kind: display.kind,
            status: generic ? (failed ? 'failed' : 'completed') : 'in_progress',
            rawInput: display.rawInput,
            ...(contentItems.length ? { content: contentItems } : {}),
            ...(display.locations ? { locations: display.locations } : {}),
          },
          at ?? new Date(0).toISOString(),
        )
        if (completedAt && (state.status === 'completed' || state.status === 'failed')) {
          state.completedAt = completedAt
        }
        pushStep(toolMessage(state))
      }
      continue
    }

    // A PLANNER_RESPONSE with no tool calls is either the model still streaming or the turn's terminal reply.
    if (entryStatus === 'ERROR' || entryStatus === 'FAILED' || contentText === TERMINATED_REPLY) {
      settledStatus = 'failed'
      errorText = contentText && contentText !== TERMINATED_REPLY ? clip(contentText, 2_000) : '子 Agent 执行异常终止'
      continue
    }
    if (contentText) {
      lastReply = clip(contentText, 16_000)
      pushStep({
        id: `agy:${sha256Hex(JSON.stringify([normalizedId, 'reply', entry.step_index ?? i]))}`,
        role: 'assistant',
        text: append('', contentText, TOOL_TEXT_LIMIT),
        state: 'completed',
        ...(at ? { createdAt: at } : {}),
      })
    }
    if (entryStatus === 'DONE') {
      settledStatus = 'done'
    } else {
      settledStatus = 'running'
    }
  }

  const usage: TokenUsage | undefined = sawUsage
    ? {
        inputTokens: totalInput,
        outputTokens: totalOutput,
        ...(sawCacheRead ? { cacheReadTokens: totalCacheRead } : {}),
      }
    : undefined

  const stats: SubagentStats = {
    toolCount,
    ...(startedAt ? { startedAt } : {}),
    ...(settledStatus !== 'running' && latestAt ? { completedAt: latestAt } : {}),
    ...(usage ? { usage } : {}),
  }

  const snapshot = {
    steps,
    ...(model ? { model } : {}),
    ...(lastReply ? { result: lastReply } : {}),
    ...(errorText ? { error: errorText } : {}),
    status: settledStatus,
    stats,
  }
  if (leaves && !steps.some(step => step.subagent)) leaves.set(normalizedId, { revision, snapshot })
  return snapshot
}
