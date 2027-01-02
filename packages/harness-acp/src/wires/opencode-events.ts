/**
 * OpenCode's server events and records, in the ACP terms `opencode acp` gives them: the same tool calls, titles, kinds,
 * locations, message IDs, subagent marks and compaction rows, so a session reads the same whichever route runs it.
 * Follows OpenCode 2.2.6's own ACP adapter (`packages/cli/src/acp/`: `translate.ts`, `tool.ts`, `child.ts`,
 * `compaction.ts`, `content.ts`, `replay.ts`, `elicitation.ts`), checked against a running 2.2.6 server.
 */
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { clip, patchDiff } from '../mapping.ts'
import { privateQuestion } from '../questions.ts'
import { isRecord } from './process.ts'

export type Json = Record<string, unknown>
export type Update = Json & { sessionUpdate: string }

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const rec = (value: unknown): Json => (isRecord(value) ? value : {})

/** 1.x tool names that 2.x reads as its own. */
const V1_ALIASES = new Map([
  ['bash', 'shell'],
  ['task', 'subagent'],
  ['apply_patch', 'patch'],
])
const MAX_TODOS = 200

export function canonicalName(toolName: string): string {
  const name = toolName.toLocaleLowerCase()
  return V1_ALIASES.get(name) ?? name
}

function toolKind(toolName: string): string {
  switch (canonicalName(toolName)) {
    case 'shell':
      return 'execute'
    case 'webfetch':
      return 'fetch'
    case 'edit':
    case 'patch':
    case 'write':
      return 'edit'
    case 'grep':
    case 'glob':
    case 'context':
    case 'context7_resolve_library_id':
    case 'context7_get_library_docs':
      return 'search'
    case 'read':
      return 'read'
    case 'subagent':
      return 'think'
    default:
      return 'other'
  }
}

const absolutePath = (path: string, cwd: string): string => (isAbsolute(path) ? path : resolve(cwd, path))
const filePath = (input: Json): string | undefined => str(input.path) ?? str(input.filePath)

/** The files a patch-tool input names (`*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:`). */
function patchPaths(input: Json): string[] {
  const text = str(input.patchText)
  if (!text) return []
  const paths: string[] = []
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/u.exec(line)
    if (match?.[1]) paths.push(match[1].trim())
  }
  return paths
}

function locationsFrom(cwd: string, ...values: unknown[]): Array<{ path: string }> {
  const paths = values.flatMap(value => (typeof value === 'string' && value ? [absolutePath(value, cwd)] : []))
  return Array.from(new Set(paths), path => ({ path }))
}

function toolLocations(toolName: string, input: Json, cwd: string): Array<{ path: string }> {
  switch (canonicalName(toolName)) {
    case 'shell':
      return locationsFrom(cwd, str(input.workdir) ?? str(input.cwd) ?? cwd)
    case 'read':
    case 'edit':
    case 'write':
      return locationsFrom(cwd, filePath(input))
    case 'patch':
      return locationsFrom(cwd, ...patchPaths(input))
    case 'external_directory':
      return locationsFrom(cwd, input.filepath)
    case 'grep':
    case 'glob':
    case 'context':
    case 'context7_resolve_library_id':
    case 'context7_get_library_docs':
      return locationsFrom(cwd, input.path)
    default:
      return []
  }
}

const isShell = (toolName: string): boolean => canonicalName(toolName) === 'shell'

function toolTitle(toolName: string, input: Json, fallback?: string): string {
  if (isShell(toolName)) return str(input.command) ?? str(input.cmd) ?? fallback ?? toolName
  return fallback || toolName
}

function rawInput(toolName: string, input: Json, cwd: string): Json {
  if (!isShell(toolName) || input.cwd || input.workdir) return input
  return { ...input, cwd }
}

/** OpenCode's tool content: text, and images as data URIs; anything else is left out. */
function toolContent(content: unknown): Json[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((part): Json[] => {
    if (!isRecord(part)) return []
    if (part.type === 'text' && typeof part.text === 'string') return [{ type: 'content', content: { type: 'text', text: part.text } }]
    const match = typeof part.uri === 'string' ? /^data:([^;,]+)(?:;[^,]*)*;base64,(.*)$/u.exec(part.uri) : null
    if (!match?.[1]?.startsWith('image/') || match[2] === undefined) return []
    return [{ type: 'content', content: { type: 'image', mimeType: match[1], data: match[2] } }]
  })
}

export function pendingToolCall(toolCallId: string, toolName: string, input: Json, cwd: string, title?: string): Json {
  return {
    toolCallId,
    name: toolName,
    title: toolTitle(toolName, input, title),
    kind: toolKind(toolName),
    status: 'pending',
    locations: toolLocations(toolName, input, cwd),
    rawInput: rawInput(toolName, input, cwd),
  }
}

export function runningToolUpdate(toolCallId: string, toolName: string, input: Json, cwd: string): Json {
  return {
    toolCallId,
    status: 'in_progress',
    kind: toolKind(toolName),
    title: toolTitle(toolName, input),
    locations: toolLocations(toolName, input, cwd),
    rawInput: rawInput(toolName, input, cwd),
  }
}

/** Only the shell tool's own result supplies a command exit status, including zero. */
function shellResult(toolName: string, metadata: unknown): Json {
  const exit = rec(metadata).exit
  return isShell(toolName) && typeof exit === 'number' && Number.isSafeInteger(exit) ? { exitCode: exit } : {}
}

export function completedToolUpdate(
  toolCallId: string,
  toolName: string,
  input: Json,
  content: unknown,
  metadata: unknown,
  cwd: string,
): Json {
  const normalized = toolContent(content)
  const images = normalized.filter(part => rec(part.content).type === 'image')
  return {
    toolCallId,
    status: 'completed',
    ...shellResult(toolName, metadata),
    locations: toolLocations(toolName, input, cwd),
    content: [...normalized.filter(part => !images.includes(part)), ...images, ...fileDiffs(metadata, cwd)],
    rawOutput: metadata === undefined ? {} : { metadata },
  }
}

export function errorToolUpdate(
  toolCallId: string,
  toolName: string,
  input: Json,
  content: unknown,
  metadata: unknown,
  error: string,
  cwd: string,
): Json {
  return {
    toolCallId,
    status: 'failed',
    ...shellResult(toolName, metadata),
    kind: toolKind(toolName),
    title: toolTitle(toolName, input),
    locations: toolLocations(toolName, input, cwd),
    rawInput: rawInput(toolName, input, cwd),
    content: [...toolContent(content), { type: 'content', content: { type: 'text', text: error } }],
    rawOutput: { ...(metadata === undefined ? {} : { metadata }), error },
  }
}

/**
 * The changed part of each file OpenCode reports with a call (`metadata.files`, unified patches), as the diff the ACP
 * route shows. The adapter reads the whole file to show it entire; this wire reads no file of the project, so the diff
 * holds the patch's own lines: context and removed lines before, context and added lines after.
 */
export function fileDiffs(metadata: unknown, cwd: string): Json[] {
  const files = rec(metadata).files
  if (!Array.isArray(files)) return []
  return files.flatMap((file): Json[] => {
    if (!isRecord(file) || typeof file.file !== 'string' || typeof file.patch !== 'string') return []
    const path = absolutePath(file.file, cwd)
    return patchDiff(path, file.patch, file.status)
  })
}

/** What a permission request is about, in a word, as the ACP route titles it. */
export function permissionTitle(toolName: string, input: Json, diffs: number): string | undefined {
  if (diffs > 1) return `${diffs} files`
  switch (canonicalName(toolName)) {
    case 'external_directory':
      return str(input.description) ?? str(input.command) ?? str(input.parentDir)
    case 'webfetch':
      return str(input.url)
    case 'websearch':
      return str(input.query)
    case 'grep':
    case 'glob':
      return str(input.pattern)
    case 'read':
    case 'edit':
    case 'write':
    case 'patch':
      return filePath(input)
    default:
      return undefined
  }
}

const PATH_ACTIONS = new Set(['read', 'edit', 'external_directory'])

export function permissionLocations(
  toolName: string,
  input: Json,
  action: string,
  resources: unknown,
  cwd: string,
): Array<{ path: string }> {
  const located = toolLocations(toolName, input, cwd)
  if (located.length || !PATH_ACTIONS.has(action) || !Array.isArray(resources)) return located
  const paths = resources.flatMap(resource => {
    if (typeof resource !== 'string') return []
    const path = resource.endsWith('/*') ? resource.slice(0, -2) : resource
    return path && !/[*?]/u.test(path) ? [absolutePath(path, cwd)] : []
  })
  return Array.from(new Set(paths), path => ({ path }))
}

/** A subagent's session as the session that started it reports it: `opencode/child-session` in `_meta`. */
export interface Child {
  id: string
  parentID: string
  depth: number
  title?: string
  /** The session of Latch's that the subagent works under, through any number of subagents. */
  root: string
}

const CHILD_META = 'opencode/child-session'

export function childMeta(child: Child): Json {
  return { [CHILD_META]: { id: child.id, parentID: child.parentID, depth: child.depth, ...(child.title ? { title: child.title } : {}) } }
}

export const childToolCallId = (child: Child | undefined, id: string): string => (child ? `${child.id}:${id}` : id)
export const childTitle = (child: Child | undefined, value: string): string => (child?.title ? `${child.title}: ${value}` : value)

/** A subagent's update as it arrives on the session that started it. */
export function projectChild(update: Update, child: Child | undefined): Update {
  if (!child) return update
  const projected: Update = { ...update, _meta: { ...rec(update._meta), ...childMeta(child) } }
  if (projected.sessionUpdate === 'tool_call' || projected.sessionUpdate === 'tool_call_update') {
    projected.toolCallId = childToolCallId(child, String(projected.toolCallId))
    if (typeof projected.title === 'string' && projected.title) projected.title = childTitle(child, projected.title)
  }
  return projected
}

export const reasoningMessageId = (messageId: string, ordinal: number): string => `${messageId}:reasoning:${ordinal}`

/** OpenCode's token record. */
export interface Tokens {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number; reportedRead?: boolean; reportedWrite?: boolean }
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
const hasNum = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value >= 0

export function readTokens(value: unknown): Tokens | undefined {
  if (!isRecord(value)) return undefined
  const cache = rec(value.cache)
  const reportedRead = hasNum(cache.read)
  const reportedWrite = hasNum(cache.write)
  return {
    input: num(value.input),
    output: num(value.output),
    reasoning: num(value.reasoning),
    cache: {
      read: num(cache.read),
      write: num(cache.write),
      ...(reportedRead ? { reportedRead: true } : {}),
      ...(reportedWrite ? { reportedWrite: true } : {}),
    },
  }
}

export const totalTokens = (tokens: Tokens): number =>
  tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write

export function addTokens(a: Tokens | undefined, b: Tokens): Tokens {
  if (!a) return b
  const reportedRead = (a.cache.reportedRead ?? a.cache.read > 0) && (b.cache.reportedRead ?? b.cache.read > 0)
  const reportedWrite = (a.cache.reportedWrite ?? a.cache.write > 0) && (b.cache.reportedWrite ?? b.cache.write > 0)
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cache: {
      read: a.cache.read + b.cache.read,
      write: a.cache.write + b.cache.write,
      reportedRead,
      reportedWrite,
    },
  }
}

/**
 * What a session's model calls used, as OpenCode adds it up in `session.usage.updated`: every step, and beside the steps
 * the title, a compaction and text generated from the session, none of which another event of the stream counts.
 */
export interface Spend {
  /** The session's total as last reported. */
  reported: Tokens
  /** What of that total is not to be added to a turn any more: it was, or it is none of this process's. */
  counted: Tokens
}

/** A session's running total; undefined unless it says its input and output. */
export function readSessionTokens(value: unknown): Tokens | undefined {
  return isRecord(value) && hasNum(value.input) && hasNum(value.output) ? readTokens(value) : undefined
}

/** What was used beside the steps and is in no turn yet. Never less than nothing, so no count is taken twice. */
export function uncounted({ reported, counted }: Spend): Tokens {
  const more = (a: number, b: number) => Math.max(0, a - b)
  return {
    input: more(reported.input, counted.input),
    output: more(reported.output, counted.output),
    reasoning: more(reported.reasoning, counted.reasoning),
    cache: {
      read: more(reported.cache.read, counted.cache.read),
      write: more(reported.cache.write, counted.cache.write),
      // The running total always has both counts: a step's own "not reported" is what decides for the turn.
      reportedRead: true,
      reportedWrite: true,
    },
  }
}

/** The ledger on a total read afresh: what other processes used meanwhile is theirs, what was still uncounted stays so. */
export function rebase(spend: Spend | undefined, total: Tokens): Spend {
  return { reported: total, counted: spend ? uncounted({ reported: total, counted: uncounted(spend) }) : total }
}

/** A turn's tokens as `session/prompt` answers them on the ACP route: input and cache apart, as OpenCode counts them. */
export function promptUsage(tokens: Tokens | undefined): Json | undefined {
  if (!tokens) return undefined
  return {
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    totalTokens: totalTokens(tokens),
    ...(tokens.reasoning > 0 ? { thoughtTokens: tokens.reasoning } : {}),
    ...((tokens.cache.reportedRead ?? tokens.cache.read > 0) ? { cachedReadTokens: tokens.cache.read } : {}),
    ...((tokens.cache.reportedWrite ?? tokens.cache.write > 0) ? { cachedWriteTokens: tokens.cache.write } : {}),
  }
}

/** One compaction OpenCode reported starting, by the session it compacts. */
export interface Compaction {
  messageId: string
  reason: string
  startedAt?: number
}

const CANCELLED_COMPACTION = new Set(['aborted', 'compaction.interrupted'])

function compactionMetrics(compaction: Compaction, ended: boolean): Record<string, unknown> | undefined {
  const trigger = compaction.reason === 'auto' || compaction.reason === 'manual' ? compaction.reason : undefined
  const durationMs = ended && compaction.startedAt !== undefined ? Math.max(0, Date.now() - compaction.startedAt) : undefined
  if (!trigger && durationMs === undefined) return undefined
  return { ...(trigger ? { trigger } : {}), ...(durationMs !== undefined ? { durationMs } : {}) }
}

export function compactionStarted(compaction: Compaction): Update {
  const metrics = compactionMetrics(compaction, false)
  return {
    sessionUpdate: 'compaction_update',
    compactionId: compaction.messageId,
    status: 'in_progress',
    ...(metrics ? { latchCompaction: metrics } : {}),
  }
}

export function compactionEnded(compaction: Compaction, summary: string): Update {
  const metrics = compactionMetrics(compaction, true)
  return {
    sessionUpdate: 'compaction_update',
    compactionId: compaction.messageId,
    status: 'completed',
    ...(metrics ? { latchCompaction: metrics } : {}),
    summary: summary ? [{ type: 'text', text: summary }] : null,
  }
}

export function compactionFailed(compaction: Compaction, error: unknown): Update {
  const { type, message } = rec(error)
  const metrics = compactionMetrics(compaction, true)
  if (typeof type === 'string' && CANCELLED_COMPACTION.has(type))
    return {
      sessionUpdate: 'compaction_update',
      compactionId: compaction.messageId,
      status: 'cancelled',
      ...(metrics ? { latchCompaction: metrics } : {}),
      summary: null,
    }
  const text = typeof message === 'string' ? message : ''
  return {
    sessionUpdate: 'compaction_update',
    compactionId: compaction.messageId,
    status: 'failed',
    ...(metrics ? { latchCompaction: metrics } : {}),
    summary: null,
    // A defect arrives as a multi-line printed cause, which says nothing to a person.
    error: !text || (type === 'compaction.failed' && text.includes('\n')) ? 'Compaction failed' : text,
  }
}

/** A prompt's blocks as OpenCode's input: text, files by URI (images as data URIs), and context only the model sees. */
export interface PreparedPrompt {
  text: string
  files: Array<{ uri: string; name?: string }>
  synthetic: string[]
  slash?: { name: string; args: string }
}

function filenameFromUri(uri: string | undefined): string | undefined {
  if (!uri || uri.startsWith('data:')) return undefined
  if (URL.canParse(uri)) {
    const url = new URL(uri)
    return url.pathname.split('/').filter(Boolean).at(-1) || undefined
  }
  return uri.split('/').filter(Boolean).at(-1) || undefined
}

type Part = { type: 'text'; text: string; synthetic?: true; ignored?: true } | { type: 'file'; url: string; filename?: string }

function blockParts(block: Json): Part[] {
  switch (block.type) {
    case 'text': {
      const text = str(block.text) ?? ''
      const audience = rec(block.annotations).audience
      if (Array.isArray(audience) && audience.length === 1 && audience[0] === 'assistant') return [{ type: 'text', text, synthetic: true }]
      if (Array.isArray(audience) && audience.length === 1 && audience[0] === 'user') return [{ type: 'text', text, ignored: true }]
      return [{ type: 'text', text }]
    }
    case 'image': {
      const mime = str(block.mimeType) ?? 'image/png'
      const url = block.data ? `data:${mime};base64,${String(block.data)}` : str(block.uri)
      if (!url) return []
      const filename = filenameFromUri(str(block.uri)) ?? 'image'
      if (url.startsWith('data:')) return [{ type: 'file', url, filename }]
      return [linkPart({ uri: url, name: filename })]
    }
    case 'resource_link':
      return [linkPart(block)]
    case 'resource': {
      const resource = rec(block.resource)
      const uri = str(resource.uri) ?? ''
      if (typeof resource.text === 'string') {
        const parsed = URL.canParse(uri) ? new URL(uri) : undefined
        let decoded: string | undefined
        if (parsed?.protocol === 'file:') {
          try {
            decoded = fileURLToPath(parsed)
          } catch {
            decoded = decodeURIComponent(parsed.pathname)
          }
        }
        if (!parsed || decoded === undefined) return [{ type: 'text', text: `[${uri}]\n${resource.text}` }]
        const line = /^#L(\d+)/u.exec(parsed.hash)?.[1]
        return [{ type: 'text', text: `[${decoded}${line ? `:${line}` : ''}]\n${resource.text}` }]
      }
      const mime = str(resource.mimeType)
      if (!mime) return []
      return [
        {
          type: 'file',
          url: uri.startsWith('data:') ? uri : `data:${mime};base64,${String(resource.blob ?? '')}`,
          filename: filenameFromUri(uri) ?? 'file',
        },
      ]
    }
    default:
      return []
  }
}

function linkPart(link: Json): Part {
  const uri = str(link.uri) ?? ''
  const name = str(link.name)
  if (uri.startsWith('file://')) return { type: 'file', url: uri, filename: name || filenameFromUri(uri) || 'file' }
  return { type: 'text', text: name ? `[${name}](${uri})` : uri }
}

export function preparePrompt(blocks: readonly Json[]): PreparedPrompt {
  const parts = blocks.flatMap(blockParts)
  const visible = parts.filter(part => part.type !== 'text' || (!part.synthetic && !part.ignored))
  const text = visible.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n')
  // What follows the first white space goes on as typed: a command may take code, quotes or lines.
  const call = /^\s*\/(\S+)(?:\s([\s\S]*))?$/u.exec(text)
  const slash = call ? { name: call[1]!, args: call[2] ?? '' } : undefined
  return {
    text,
    files: visible.flatMap(part => (part.type === 'file' ? [{ uri: part.url, ...(part.filename ? { name: part.filename } : {}) }] : [])),
    synthetic: parts.flatMap(part => (part.type === 'text' && part.synthetic ? [part.text] : [])),
    ...(slash ? { slash } : {}),
  }
}

/** The list the `todowrite` tool leaves, whole each time. */
export function todoPlan(toolName: string, metadata: unknown): Update | undefined {
  const { todos } = rec(metadata)
  if (canonicalName(toolName) !== 'todowrite' || !Array.isArray(todos)) return undefined
  const entries = todos.slice(0, MAX_TODOS).flatMap(item => {
    const { content, status } = rec(item)
    const text = str(content)?.trim()
    return text ? [{ content: clip(text, 2000), status: str(status) ?? 'pending' }] : []
  })
  return { sessionUpdate: 'plan', entries }
}

/** One of OpenCode's stored messages as the updates `session/load` replays, as the ACP route sends them. */
export function replayUpdates(message: Json, cwd: string): Update[] {
  const id = str(message.id) ?? ''
  if (message.type === 'user') {
    const updates: Update[] = [
      { sessionUpdate: 'user_message_chunk', messageId: id, content: { type: 'text', text: str(message.text) ?? '' } },
    ]
    for (const file of Array.isArray(message.files) ? message.files : []) {
      if (!isRecord(file)) continue
      const source = rec(file.source)
      const mime = str(file.mime) ?? 'application/octet-stream'
      const url = source.type === 'uri' ? str(source.uri) : typeof file.data === 'string' ? `data:${mime};base64,${file.data}` : undefined
      if (!url) continue
      const name = str(file.name)
      if (url.startsWith('file://')) {
        updates.push({
          sessionUpdate: 'user_message_chunk',
          messageId: id,
          content: { type: 'resource_link', uri: url, name: name ?? 'file', mimeType: mime },
        })
        continue
      }
      const match = /^data:([^;]+);base64,(.*)$/u.exec(url)
      if (!match?.[1] || match[2] === undefined) continue
      if (match[1].startsWith('image/'))
        updates.push({ sessionUpdate: 'user_message_chunk', messageId: id, content: { type: 'image', mimeType: match[1], data: match[2] } })
    }
    return updates
  }
  if (message.type === 'compaction') {
    if (message.status === 'running') return []
    const compaction = { messageId: id, reason: str(message.reason) ?? 'auto' }
    return [
      message.status === 'failed' ? compactionFailed(compaction, message.error) : compactionEnded(compaction, str(message.summary) ?? ''),
    ]
  }
  if (message.type !== 'assistant' || !Array.isArray(message.content)) return []
  let reasoning = 0
  return message.content.flatMap((part): Update[] => {
    if (!isRecord(part)) return []
    if (part.type === 'text')
      return [{ sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text: str(part.text) ?? '' } }]
    if (part.type === 'reasoning')
      return [
        {
          sessionUpdate: 'agent_thought_chunk',
          messageId: reasoningMessageId(id, reasoning++),
          content: { type: 'text', text: str(part.text) ?? '' },
        },
      ]
    if (part.type !== 'tool' || typeof part.id !== 'string') return []
    const name = str(part.name) ?? 'tool'
    const state = rec(part.state)
    const input = state.status === 'streaming' ? {} : rec(state.input)
    const call: Update = { sessionUpdate: 'tool_call', ...pendingToolCall(part.id, name, input, cwd) }
    switch (state.status) {
      case 'completed':
        return [
          call,
          { sessionUpdate: 'tool_call_update', ...completedToolUpdate(part.id, name, input, state.content, state.metadata, cwd) },
          ...[todoPlan(name, state.metadata)].filter(plan => plan !== undefined),
        ]
      case 'running':
        return [call, { sessionUpdate: 'tool_call_update', ...runningToolUpdate(part.id, name, input, cwd) }]
      case 'error':
        return [
          call,
          {
            sessionUpdate: 'tool_call_update',
            ...errorToolUpdate(part.id, name, input, state.content, state.metadata, str(rec(state.error).message) ?? 'Tool failed', cwd),
          },
        ]
      default:
        return [call]
    }
  })
}

/** Forms OpenCode asks through its question tool and web-search setup, which hold no secrets; others are not shown. */
const ELICITED_KINDS = new Set(['question', 'websearch.provider'])
const CREDENTIAL = /password|passphrase|secret|token|api[_ -]?key|credential|private[_ -]?key|密码|口令|密钥|私钥|令牌|凭据/iu
const asksForCredential = (text: unknown): boolean => typeof text === 'string' && CREDENTIAL.test(text)
const TOKEN_COUNT = /\b(?:how many tokens|(?:input|output|context|total) tokens?|token (?:count|limit|budget|usage))\b/giu

function credentialLike(field: Json): boolean {
  if (privateQuestion(field) || asksForCredential(field.key) || asksForCredential(field.format)) return true
  const numeric = field.type === 'integer' || field.type === 'number'
  // Only number fields can ask for a token count. Never make the exception for names, options or free input.
  if (
    [field.title, field.description].some(text =>
      asksForCredential(numeric && typeof text === 'string' ? text.replace(TOKEN_COUNT, '') : text),
    )
  )
    return true
  return optionsOf(field).some(option => [option.const, option.title, option.description].some(asksForCredential))
}
export const UNSHOWN_QUESTION =
  "The question couldn't be shown to the user in this client. Continue without an answer: make reasonable assumptions and state them, or ask the user in your reply if you can't proceed."

const customKey = (field: Json): string => `${String(field.key)}_custom`
const hasOptions = (field: Json): boolean => field.type === 'multiselect' || field.options !== undefined

function optionsOf(field: Json): Json[] {
  return (Array.isArray(field.options) ? field.options : []).filter(isRecord).map(option => ({
    const: option.value,
    title: option.label,
    ...(option.description !== undefined ? { description: option.description } : {}),
  }))
}

function stringConstraints(field: Json): Json {
  const required = field.required === true
  const min = typeof field.minLength === 'number' ? field.minLength : undefined
  return {
    ...(field.format !== undefined ? { format: field.format } : {}),
    ...(required ? { minLength: Math.max(min ?? 0, 1) } : min !== undefined ? { minLength: min } : {}),
    ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
    ...(field.pattern !== undefined ? { pattern: field.pattern } : {}),
  }
}

function representable(field: Json, keys: ReadonlySet<string>): boolean {
  if (field.type !== 'string' && field.type !== 'multiselect')
    return field.type === 'number' || field.type === 'integer' || field.type === 'boolean'
  if (!hasOptions(field)) return true
  const options = optionsOf(field)
  const values = new Set(options.map(option => option.const))
  if (
    !Array.isArray(field.options)
    || !values.size
    || values.size !== field.options.length
    || options.some(option => typeof option.const !== 'string' && typeof option.const !== 'number')
  )
    return false
  const defaults = field.default === undefined ? [] : Array.isArray(field.default) ? field.default : [field.default]
  if (defaults.some(value => !values.has(value))) return false
  if (!field.custom) return true
  if (keys.has(customKey(field))) return false
  return field.type === 'string' || (field.minItems === undefined && field.maxItems === undefined)
}

function fieldProperties(field: Json): Array<[string, Json]> {
  const key = String(field.key)
  const base = {
    ...(field.title !== undefined ? { title: field.title } : {}),
    ...(field.description !== undefined ? { description: field.description } : {}),
  }
  const withDefault = field.default !== undefined ? { default: field.default } : {}
  const other = (description: string): [string, Json] => [
    customKey(field),
    {
      type: 'string',
      title: `${String(field.title ?? key)} (other)`,
      description,
      ...(field.type === 'string' ? stringConstraints(field) : {}),
    },
  ]
  switch (field.type) {
    case 'string': {
      if (!hasOptions(field)) return [[key, { type: 'string', ...base, ...stringConstraints(field), ...withDefault }]]
      const select = { type: 'string', ...base, oneOf: optionsOf(field), ...withDefault }
      return field.custom ? [[key, select], other('Type your own answer')] : [[key, select]]
    }
    case 'multiselect': {
      const min = typeof field.minItems === 'number' ? field.minItems : undefined
      const select = {
        type: 'array',
        ...base,
        items: { anyOf: optionsOf(field) },
        ...(field.required === true ? { minItems: Math.max(min ?? 0, 1) } : min !== undefined ? { minItems: min } : {}),
        ...(field.maxItems !== undefined ? { maxItems: field.maxItems } : {}),
        ...withDefault,
      }
      return field.custom ? [[key, select], other('Add your own answer')] : [[key, select]]
    }
    case 'number':
    case 'integer':
      return [
        [
          key,
          {
            type: field.type,
            ...base,
            ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
            ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
            ...withDefault,
          },
        ],
      ]
    case 'boolean':
      return [[key, { type: 'boolean', ...base, ...withDefault }]]
    default:
      return []
  }
}

/** The form as a question card's schema, or undefined when it cannot be shown without asking for a secret. */
export function formSchema(form: Json): Json | undefined {
  const kind = rec(form.metadata).kind
  if (typeof kind !== 'string' || !ELICITED_KINDS.has(kind)) return undefined
  const fields = (Array.isArray(form.fields) ? form.fields : []).filter(isRecord)
  if (!fields.length || fields.length !== (form.fields as unknown[]).length) return undefined
  if (privateQuestion(form) || asksForCredential(form.title) || fields.some(credentialLike)) return undefined
  if (fields.some(field => field.type === 'external' || (Array.isArray(field.when) && field.when.length))) return undefined
  if (fields.some(field => field.hidden === true && field.required === true && field.default === undefined)) return undefined
  const keys = new Set(fields.map(field => String(field.key)))
  if (keys.size !== fields.length || fields.some(field => typeof field.key !== 'string' || !field.key.trim())) return undefined
  const visible = fields.filter(field => field.hidden !== true)
  if (!visible.every(field => representable(field, keys))) return undefined
  return {
    type: 'object',
    properties: Object.fromEntries(visible.flatMap(fieldProperties)),
    required: visible.filter(field => field.required === true).map(field => String(field.key)),
  }
}

/** The person's answer as OpenCode's form answer, or undefined when it does not answer the form. */
export function formAnswer(form: Json, response: unknown): Json | undefined {
  const answer = rec(response)
  if (answer.action !== 'accept' || !isRecord(answer.content)) return undefined
  const content = answer.content
  const fields = (Array.isArray(form.fields) ? form.fields : []).filter(isRecord)
  return Object.fromEntries(
    fields.flatMap((field): Array<[string, unknown]> => {
      const key = String(field.key)
      if (field.hidden === true) return field.default === undefined ? [] : [[key, field.default]]
      const value = content[key]
      if ((field.type !== 'string' && field.type !== 'multiselect') || !field.custom || !hasOptions(field))
        return value === undefined ? [] : [[key, value]]
      const custom = content[customKey(field)]
      if (typeof custom !== 'string' || !custom.trim()) return value === undefined ? [] : [[key, value]]
      if (field.type === 'string') return [[key, custom]]
      return [[key, Array.isArray(value) ? [...value, custom] : [custom]]]
    }),
  )
}
