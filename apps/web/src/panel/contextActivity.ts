import {
  addHistoryUsage,
  CREDENTIAL_CARRIERS,
  CREDENTIAL_KEYS,
  earlierFacts,
  escapeSecurityText,
  holdsOlder,
  isFileMention,
  LATCH_CREDENTIALS,
  type ContextPanelAnatomy,
  type ContextPanelAnatomyCategory,
  type ContextPanelAnatomyCategoryId,
  type ContextPanelAnatomyItem,
  type ContextPanelCommandProgram,
  type ContextPanelCommandRun,
  type ContextPanelCommands,
  type ContextPanelDiagnostics,
  type ContextPanelEvent,
  type ContextPanelFileEntry,
  type ContextPanelFiles,
  type ContextPanelPhaseSlice,
  type ContextPanelRepeatedFile,
  type ContextPanelStep,
  type ContextPanelStepAction,
  type ContextPanelStepMilestone,
  type ContextPanelSubagent,
  type ContextPanelToolCount,
  type ContextPanelToolDetail,
  type ContextPanelTurn,
  type ContextPanelVitals,
  type ContextPanelWindowStep,
  type ContextWindowStep,
  type FileDiff,
  type FileOpenTarget,
  type Message,
  type SessionContext,
  type SessionSkill,
  type TaskDetail,
  type TaskHistory,
  type TaskSummary,
  type TokenUsage,
  type ToolKind,
} from '@latch-code/protocol'
import { appliedDiffs } from '../conversation.ts'
import { parseDuration } from '../core/hostClock.ts'
import { inferHomePrefix, isSecretUncoveredPath, normalizeUncoveredPath } from './changes/uncoveredPaths.ts'
import { cachedToolTiming } from './contextToolStats.ts'

const ALLOWED_CURRENCIES = new Set(['USD', 'CNY', 'EUR', 'GBP', 'JPY'])
const SLOW_COMMAND_MS = 5_000
const COMMAND_RECORD_LIMIT = 40
const FILE_ENTRY_LIMIT = 48
const SUBAGENT_LIMIT = 24
const ANATOMY_ITEM_LIMIT = 8
const REPEATED_FILE_LIMIT = 5
const RIBBON_SLICE_LIMIT = 48

const KNOWN_HARNESS_TOOLS = new Set([
  'bash',
  'exec_command',
  'write_stdin',
  'apply_patch',
  'read',
  'read_file',
  'edit',
  'write',
  'write_file',
  'multiedit',
  'str_replace_editor',
  'grep',
  'glob',
  'ls',
  'find',
  'list_files',
  'websearch',
  'web_search',
  'webfetch',
  'web_fetch',
  'todowrite',
  'todo_write',
  'update_plan',
  'task',
  'agent',
  'invoke_subagent',
  'skill',
  'notebookedit',
  'exitplanmode',
  'askuserquestion',
])

const SAFE_CLI_PROGRAMS = new Set([
  'git',
  'gh',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'node',
  'tsx',
  'tsc',
  'vitest',
  'jest',
  'mocha',
  'pytest',
  'python',
  'python3',
  'uv',
  'pip',
  'cargo',
  'rustc',
  'go',
  'make',
  'cmake',
  'ninja',
  'docker',
  'podman',
  'kubectl',
  'helm',
  'terraform',
  'curl',
  'wget',
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'find',
  'fd',
  'ls',
  'tree',
  'cat',
  'head',
  'tail',
  'less',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'sed',
  'awk',
  'jq',
  'yq',
  'xargs',
  'echo',
  'printf',
  'mkdir',
  'rmdir',
  'rm',
  'cp',
  'mv',
  'ln',
  'touch',
  'chmod',
  'chown',
  'stat',
  'file',
  'du',
  'df',
  'pwd',
  'cd',
  'which',
  'whereis',
  'type',
  'uname',
  'whoami',
  'id',
  'date',
  'sleep',
  'ps',
  'top',
  'lsof',
  'kill',
  'pkill',
  'pgrep',
  'ssh',
  'scp',
  'rsync',
  'tar',
  'gzip',
  'gunzip',
  'zip',
  'unzip',
  'zstd',
  'shasum',
  'openssl',
  'base64',
  'swift',
  'swiftc',
  'xcodebuild',
  'xcrun',
  'adb',
  'eslint',
  'oxlint',
  'oxfmt',
  'prettier',
  'biome',
  'knip',
  'esbuild',
  'vite',
  'pi',
  'codex',
  'claude',
  'opencode',
  'dsh',
  'latch',
  'latch-plugin',
  'sh',
  'bash',
  'zsh',
])

const SAFE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'md',
  'mdx',
  'css',
  'scss',
  'html',
  'astro',
  'vue',
  'svelte',
  'py',
  'go',
  'rs',
  'swift',
  'kt',
  'java',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'sh',
  'zsh',
  'yml',
  'yaml',
  'toml',
  'sql',
  'graphql',
  'proto',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'pdf',
  'csv',
  'txt',
  'lock',
])

const SAFE_SUBAGENT_ROLES = new Set([
  'research',
  'explore',
  'explorer',
  'plan',
  'general',
  'reviewer',
  'worker',
  'default',
  'awaiter',
  'self',
  'image-generator',
])

const WRAPPERS = new Set(['sudo', 'env', 'time', 'nohup', 'command', 'builtin'])
const TOOL_KINDS = new Set<ToolKind>(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other'])

function safeToolKind(message: Message): ToolKind {
  const kind = message.tool?.kind
  return kind && TOOL_KINDS.has(kind) ? kind : 'other'
}

function reportTime(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

const nonNegative = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value >= 0
const count = (value: number | undefined): value is number => nonNegative(value) && Number.isSafeInteger(value)

function sanitizeUsage(usage: TokenUsage | undefined): TokenUsage | undefined {
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) return undefined
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(count(usage.cacheReadTokens) ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(count(usage.cacheWriteTokens) ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
    ...(count(usage.reasoningTokens) ? { reasoningTokens: usage.reasoningTokens } : {}),
  }
}

function extractCommandText(message: Message): string | undefined {
  const rawInput = message.tool?.input
  if (typeof rawInput === 'string' && rawInput.trim()) {
    const trimmed = rawInput.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') {
          for (const key of ['command', 'cmd', 'CommandLine', 'script']) {
            const candidate = (parsed as Record<string, unknown>)[key]
            if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
            if (Array.isArray(candidate) && candidate.every(part => typeof part === 'string')) return candidate.join(' ').trim()
          }
        }
      } catch {
        /* Plain command text can begin with a brace. */
      }
    } else {
      return trimmed
    }
  }
  const title = message.tool?.title?.trim()
  if (title) {
    const stripped = title.replace(/^(?:bash|sh|zsh|shell|exec_command|run_command)\s+/iu, '').trim()
    if (stripped) return stripped
  }
  return undefined
}

function extractPrograms(commandText: string | undefined): string[] {
  if (!commandText) return []
  const segments = commandText.split(/(?:&&|\|\||[;|\n])/u)
  const found: string[] = []
  for (const segment of segments) {
    const tokens = segment
      .trim()
      .replace(/^[()[\]{}\s]+/u, '')
      .split(/\s+/u)
    let index = 0
    while (index < tokens.length) {
      const raw = tokens[index]!.replace(/^['"`]+|['"`]+$/gu, '')
      if (!raw) {
        index++
        continue
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(raw)) {
        index++
        continue
      }
      const base = (raw.split('/').at(-1) ?? raw).toLowerCase()
      if (WRAPPERS.has(base)) {
        index++
        while (index < tokens.length && tokens[index]!.startsWith('-')) index++
        continue
      }
      if (SAFE_CLI_PROGRAMS.has(base) && !found.includes(base)) found.push(base)
      break
    }
  }
  if (!found.length && commandText.trim()) found.push('other')
  return found
}

const COMMAND_REDACT_PATTERNS: readonly RegExp[] = [...LATCH_CREDENTIALS, ...CREDENTIAL_CARRIERS, ...CREDENTIAL_KEYS]
const previewCommandCache = new Map<string, string | null>()

function previewCommandLine(commandText: string | undefined): string | undefined {
  if (!commandText) return undefined
  const cached = previewCommandCache.get(commandText)
  if (cached !== undefined) return cached ?? undefined
  let redacted = commandText
    .replace(/(--(?:token|api[-_]?key|secret|password|auth)(?:=|\s+))\S+/giu, '$1•••')
    .replace(/\b(Bearer\s+)\S+/giu, '$1•••')
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|AUTH)=)[^\s'"]+/giu, '$1•••')
  if (redacted.length >= 16 && /[=:@?#./_-]/u.test(redacted)) {
    for (const pattern of COMMAND_REDACT_PATTERNS) {
      redacted = redacted.replace(pattern, '•••')
    }
  }
  const collapsed = escapeSecurityText(redacted.replace(/\s+/gu, ' ').trim())
  const result = !collapsed ? null : collapsed.length > 140 ? `${collapsed.slice(0, 139)}…` : collapsed
  if (previewCommandCache.size >= 512) previewCommandCache.clear()
  previewCommandCache.set(commandText, result)
  return result ?? undefined
}

const diffCountCache = new WeakMap<FileDiff, { oldText: string | undefined; newText: string; added: number; removed: number }>()

function countLinesFast(text: string | undefined): number {
  if (!text) return 0
  let count = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++
  if (text.charCodeAt(text.length - 1) !== 10) count++
  return count
}

function utf8ByteLength(text: string | undefined): number {
  if (!text) return 0
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          i++
          continue
        }
      }
      bytes += 3
    } else bytes += 3
  }
  return bytes
}

const EMPTY_DIFFS: readonly FileDiff[] = []

interface TopKBuffer<T extends { sortBytes: number }> {
  items: T[]
  minBytes: number
  minIdx: number
}

function createTopK<T extends { sortBytes: number }>(): TopKBuffer<T> {
  return { items: [], minBytes: -1, minIdx: 0 }
}

function recomputeTopKMin<T extends { sortBytes: number }>(buf: TopKBuffer<T>): void {
  let minIdx = 0
  let minBytes = buf.items[0]!.sortBytes
  for (let i = 1; i < buf.items.length; i++) {
    const val = buf.items[i]!.sortBytes
    if (val < minBytes) {
      minBytes = val
      minIdx = i
    }
  }
  buf.minIdx = minIdx
  buf.minBytes = minBytes
}

function acceptsTopK<T extends { sortBytes: number }>(buf: TopKBuffer<T>, sortBytes: number): boolean {
  return buf.items.length < ANATOMY_ITEM_LIMIT || sortBytes > buf.minBytes
}

function pushTopK<T extends { sortBytes: number }>(buf: TopKBuffer<T>, entry: T): void {
  if (buf.items.length < ANATOMY_ITEM_LIMIT) {
    buf.items.push(entry)
    if (buf.items.length === ANATOMY_ITEM_LIMIT) recomputeTopKMin(buf)
    return
  }
  if (entry.sortBytes <= buf.minBytes) return
  buf.items[buf.minIdx] = entry
  recomputeTopKMin(buf)
}

interface CachedMessagePayload {
  textRef: string
  reasoningRef: string | undefined
  toolOutputRef: string | undefined
  toolInputRef: string | undefined
  diffsRef: readonly FileDiff[] | undefined
  briefRef: Message['agentBrief']
  createdAtRef: string | undefined
  completedAtRef: string | undefined
  startedAtRef: string | undefined
  textBytes: number
  textLines: number
  reasoningBytes: number
  reasoningLines: number
  toolInputBytes: number
  toolOutputBytes: number
  toolOutputLines: number
  briefBytes: number
  createdAtMs: number
  completedAtMs: number
  startedAtMs: number
}

const messagePayloadCache = new WeakMap<Message, CachedMessagePayload>()

function getCachedMessagePayload(message: Message): CachedMessagePayload {
  const textRef = message.text
  const reasoningRef = message.reasoning
  const toolOutputRef = message.tool?.output
  const toolInputRef = message.tool?.input
  const diffsRef = message.tool?.diffs
  const briefRef = message.agentBrief
  const createdAtRef = message.createdAt
  const completedAtRef = message.completedAt
  const startedAtRef = message.startedAt
  const cached = messagePayloadCache.get(message)
  if (
    cached
    && cached.textRef === textRef
    && cached.reasoningRef === reasoningRef
    && cached.toolOutputRef === toolOutputRef
    && cached.toolInputRef === toolInputRef
    && cached.diffsRef === diffsRef
    && cached.briefRef === briefRef
    && cached.createdAtRef === createdAtRef
    && cached.completedAtRef === completedAtRef
    && cached.startedAtRef === startedAtRef
  ) {
    return cached
  }
  const role = message.role
  const isTool = role === 'tool'
  const isAssistant = role === 'assistant'
  const isUser = role === 'user'
  const textBytes = isTool ? 0 : utf8ByteLength(textRef)
  const textLines = isTool ? 0 : countLinesFast(textRef)
  const reasoningBytes = isAssistant ? utf8ByteLength(reasoningRef) : 0
  const reasoningLines = isAssistant ? countLinesFast(reasoningRef) : 0
  const toolInputBytes = isTool ? utf8ByteLength(toolInputRef) : 0
  let toolOutputBytes = 0
  let toolOutputLines = 0
  if (isTool) {
    const rawOut = toolOutputRef !== undefined && toolOutputRef.length > 0 ? toolOutputRef : textRef
    toolOutputBytes = utf8ByteLength(rawOut)
    toolOutputLines = countLinesFast(rawOut)
    if (toolOutputBytes === 0 && diffsRef?.length) {
      let diffBytes = 0
      let diffLines = 0
      for (const d of diffsRef) {
        diffBytes += utf8ByteLength(d.newText)
        diffLines += countLinesFast(d.newText)
      }
      toolOutputBytes = diffBytes
      toolOutputLines = diffLines
    }
  }
  let briefBytes = 0
  if (isUser && briefRef?.segments?.length) {
    for (const seg of briefRef.segments) briefBytes += utf8ByteLength(seg.text)
  }
  const createdAtMs = createdAtRef ? Date.parse(createdAtRef) : NaN
  const completedAtMs = completedAtRef ? Date.parse(completedAtRef) : NaN
  const startedAtMs = startedAtRef ? Date.parse(startedAtRef) : NaN
  const entry: CachedMessagePayload = {
    textRef,
    reasoningRef,
    toolOutputRef,
    toolInputRef,
    diffsRef,
    briefRef,
    createdAtRef,
    completedAtRef,
    startedAtRef,
    textBytes,
    textLines,
    reasoningBytes,
    reasoningLines,
    toolInputBytes,
    toolOutputBytes,
    toolOutputLines,
    briefBytes,
    createdAtMs,
    completedAtMs,
    startedAtMs,
  }
  messagePayloadCache.set(message, entry)
  return entry
}

function diffLineCounts(diff: FileDiff): { added: number; removed: number } {
  const cached = diffCountCache.get(diff)
  if (cached && cached.oldText === diff.oldText && cached.newText === diff.newText) {
    return { added: cached.added, removed: cached.removed }
  }
  const nextText = typeof diff.newText === 'string' ? diff.newText : ''
  const oldText = typeof diff.oldText === 'string' ? diff.oldText : undefined
  let result: { added: number; removed: number }
  if (diff.previous === 'none' || oldText === undefined || diff.previous === 'unavailable') {
    result = { added: countLinesFast(nextText), removed: 0 }
  } else if (oldText.length + nextText.length > 256_000) {
    const oldLines = countLinesFast(oldText)
    const newLines = countLinesFast(nextText)
    result = { added: Math.max(0, newLines - oldLines), removed: Math.max(0, oldLines - newLines) }
  } else {
    const splitLines = (text: string) => {
      if (!text) return []
      const lines = text.split('\n')
      if (lines.at(-1) === '') lines.pop()
      return lines
    }
    const next = splitLines(nextText)
    const prev = splitLines(oldText)
    let prefix = 0
    const minLen = Math.min(prev.length, next.length)
    while (prefix < minLen && prev[prefix] === next[prefix]) prefix++
    let prevEnd = prev.length - 1
    let nextEnd = next.length - 1
    while (prevEnd >= prefix && nextEnd >= prefix && prev[prevEnd] === next[nextEnd]) {
      prevEnd--
      nextEnd--
    }
    const oldMid = prev.slice(prefix, prevEnd + 1)
    const newMid = next.slice(prefix, nextEnd + 1)
    if (!oldMid.length || !newMid.length) {
      result = { added: newMid.length, removed: oldMid.length }
    } else if (oldMid.length === 1 && newMid.length === 1) {
      result = { added: 1, removed: 1 }
    } else {
      // Multiset overlap within the changed middle span bounds line additions/removals in O(N) time.
      const counts = new Map<string, number>()
      for (const line of oldMid) counts.set(line, (counts.get(line) ?? 0) + 1)
      let shared = 0
      for (const line of newMid) {
        const remaining = counts.get(line) ?? 0
        if (remaining > 0) {
          counts.set(line, remaining - 1)
          shared++
        }
      }
      result = { added: Math.max(0, newMid.length - shared), removed: Math.max(0, oldMid.length - shared) }
    }
  }
  diffCountCache.set(diff, { oldText: diff.oldText, newText: nextText, ...result })
  return result
}

interface NormalizedFolder {
  id: string
  path: string
}

interface NormalizedFolderEnv {
  folders: NormalizedFolder[]
  sorted: NormalizedFolder[]
  homePrefix: string | undefined
  envKey: string
  resolvedPathCache: Map<string, ResolvedProjectFile | null>
}

let cachedFolderInput: { folders: TaskSummary['folders']; cwd: TaskSummary['cwd']; env: NormalizedFolderEnv } | undefined

function normalizedFolders(summary: Pick<TaskSummary, 'folders' | 'cwd'> | undefined): NormalizedFolderEnv {
  const rawFolders = summary?.folders
  const rawCwd = summary?.cwd
  if (cachedFolderInput && cachedFolderInput.folders === rawFolders && cachedFolderInput.cwd === rawCwd) {
    return cachedFolderInput.env
  }
  const raw = rawFolders?.length ? rawFolders : rawCwd ? [{ id: 'default', path: rawCwd }] : []
  const folders = raw.flatMap(folder => {
    const path = normalizeUncoveredPath(folder.path)
    return path ? [{ id: folder.id, path: path === '/' ? '/' : path.replace(/\/+$/u, '') }] : []
  })
  const env: NormalizedFolderEnv = {
    folders,
    sorted: folders.toSorted((a, b) => b.path.length - a.path.length),
    homePrefix: inferHomePrefix(folders),
    envKey: folders.map(folder => `${folder.id}\t${folder.path}`).join('\n'),
    resolvedPathCache: new Map(),
  }
  cachedFolderInput = { folders: rawFolders, cwd: rawCwd, env }
  return env
}

interface ResolvedProjectFile {
  rootId: string
  relative: string
  trueKey: string
  ext?: string
}

function resolveProjectFile(
  candidate: unknown,
  env: ReturnType<typeof normalizedFolders>,
  preferredFolder?: NormalizedFolder,
): ResolvedProjectFile | undefined {
  if (typeof candidate !== 'string' || !env.folders.length) return undefined
  const cacheKey = preferredFolder ? `${preferredFolder.id}\t${candidate}` : candidate
  const cached = env.resolvedPathCache.get(cacheKey)
  if (cached !== undefined) return cached ?? undefined
  const remember = (val: ResolvedProjectFile | undefined) => {
    if (env.resolvedPathCache.size >= 2048) env.resolvedPathCache.clear()
    env.resolvedPathCache.set(cacheKey, val ?? null)
    return val
  }
  const trimmed = candidate.trim()
  if (!trimmed) return remember(undefined)
  const absolute =
    trimmed.startsWith('/')
    || /^[A-Za-z]:[\\/]/u.test(trimmed)
    || /^file:\/\//iu.test(trimmed)
    || trimmed === '~'
    || trimmed.startsWith('~/')
  const base = preferredFolder ?? env.folders[0]
  const full = normalizeUncoveredPath(
    absolute ? trimmed : base ? (base.path === '/' ? `/${trimmed}` : `${base.path}/${trimmed}`) : '',
    env.homePrefix,
  )
  if (!full || isSecretUncoveredPath(full)) return remember(undefined)
  const root = env.sorted.find(folder =>
    folder.path === '/' ? full.startsWith('/') && full.length > 1 : full.startsWith(`${folder.path}/`),
  )
  if (!root) return remember(undefined)
  const relative = root.path === '/' ? full.slice(1) : full.slice(root.path.length + 1)
  if (!isFileMention({ root: root.id, path: relative }) || isSecretUncoveredPath(relative)) return remember(undefined)
  const fileName = relative.split('/').at(-1) ?? relative
  const dot = fileName.lastIndexOf('.')
  const rawExt = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : undefined
  const ext = rawExt && SAFE_EXTENSIONS.has(rawExt) ? rawExt : undefined
  return remember({ rootId: root.id, relative, trueKey: `${root.id}\n${relative}`, ...(ext ? { ext } : {}) })
}

interface ResolvedDiffEntry {
  added: number
  removed: number
  resolved: ResolvedProjectFile | undefined
}

interface ResolvedCandidateEntry {
  op: 'read' | 'write' | 'search'
  resolved: ResolvedProjectFile | undefined
}

interface ParsedToolRow {
  toolNameRef: string | undefined
  rawKindRef: ToolKind | undefined
  input: string | undefined
  title: string | undefined
  locations: readonly string[] | undefined
  actions: NonNullable<Message['tool']>['actions']
  kind: ToolKind
  knownHarnessToolName: string | undefined
  cmdText: string | undefined
  cmdPreview: string | undefined
  programs: readonly string[]
  preferredFolderId: string | undefined
  readRangeKey: string
  candidates: ReadonlyArray<{ path: string; op: 'read' | 'write' | 'search' }>
  resolvedEnvKey?: string
  resolvedDiffsRef?: readonly FileDiff[]
  resolvedDiffs?: readonly ResolvedDiffEntry[]
  resolvedCandidates?: readonly ResolvedCandidateEntry[]
}

const parsedToolRowCache = new WeakMap<Message, ParsedToolRow>()

function getParsedToolRow(message: Message): ParsedToolRow {
  const toolNameRef = message.toolName
  const rawKindRef = message.tool?.kind
  const input = message.tool?.input
  const title = message.tool?.title
  const locations = message.tool?.locations
  const actions = message.tool?.actions
  const cached = parsedToolRowCache.get(message)
  if (
    cached
    && cached.toolNameRef === toolNameRef
    && cached.rawKindRef === rawKindRef
    && cached.input === input
    && cached.title === title
    && cached.locations === locations
    && cached.actions === actions
  ) {
    return cached
  }
  const kind = safeToolKind(message)
  const trimmedName = toolNameRef?.trim()
  const knownHarnessToolName = trimmedName && KNOWN_HARNESS_TOOLS.has(trimmedName.toLowerCase()) ? trimmedName : undefined
  const cmdText = kind === 'execute' ? extractCommandText(message) : undefined
  const programs = kind === 'execute' ? extractPrograms(cmdText) : []
  const cmdPreview = cmdText ? previewCommandLine(cmdText) : undefined

  let preferredFolderId: string | undefined
  let readRangeKey = 'full'
  const candidates: Array<{ path: string; op: 'read' | 'write' | 'search' }> = []
  if (actions?.length) {
    for (const action of actions) {
      if (typeof action.path === 'string' && action.path && (action.kind === 'read' || action.kind === 'search')) {
        candidates.push({ path: action.path, op: action.kind })
      }
    }
  }
  const defaultOp: 'read' | 'write' | 'search' | undefined =
    kind === 'read' ? 'read' : kind === 'edit' || kind === 'delete' || kind === 'move' ? 'write' : kind === 'search' ? 'search' : undefined
  if (defaultOp && locations?.length) {
    for (const loc of locations) {
      if (typeof loc === 'string' && loc.trim()) candidates.push({ path: loc, op: defaultOp })
    }
  }
  if (typeof input === 'string' && input.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(input)
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>
        if (typeof obj.folder === 'string') preferredFolderId = obj.folder
        if (kind === 'read') {
          const start = obj.offset ?? obj.startLine ?? obj.StartLine ?? obj.start_line ?? obj.line_start ?? obj.from ?? obj.line ?? ''
          const end = obj.limit ?? obj.endLine ?? obj.EndLine ?? obj.end_line ?? obj.line_end ?? obj.to ?? ''
          const byteOff = obj.ByteOffset ?? obj.byteOffset ?? obj.byte_offset ?? ''
          const viewRange = Array.isArray(obj.view_range) ? obj.view_range.join('-') : ''
          if (start !== '' || end !== '' || byteOff !== '' || viewRange !== '') {
            readRangeKey = `${String(start)}:${String(end)}:${String(byteOff)}:${viewRange}`
          }
        }
        if (defaultOp && !candidates.length) {
          for (const key of ['path', 'file_path', 'filePath', 'Path', 'target_file']) {
            if (typeof obj[key] === 'string' && (obj[key] as string).trim()) {
              candidates.push({ path: obj[key] as string, op: defaultOp })
              break
            }
          }
        }
      }
    } catch {
      /* Ignore non-JSON tool input. */
    }
  }
  const entry: ParsedToolRow = {
    toolNameRef,
    rawKindRef,
    input,
    title,
    locations,
    actions,
    kind,
    knownHarnessToolName,
    cmdText,
    cmdPreview,
    programs,
    preferredFolderId,
    readRangeKey,
    candidates,
  }
  parsedToolRowCache.set(message, entry)
  return entry
}

function mergedIntervalDuration(intervals: Array<[number, number]>): number {
  const len = intervals.length
  if (len === 0) return 0
  if (len === 1) return intervals[0]![1] - intervals[0]![0]
  let isOrdered = true
  for (let i = 1; i < len; i++) {
    const prev = intervals[i - 1]!
    const cur = intervals[i]!
    if (cur[0] < prev[0] || (cur[0] === prev[0] && cur[1] < prev[1])) {
      isOrdered = false
      break
    }
  }
  const sorted = isOrdered ? intervals : intervals.toSorted((a, b) => a[0] - b[0] || a[1] - b[1])
  let total = 0
  let [curStart, curEnd] = sorted[0]!
  for (let i = 1; i < len; i++) {
    const [start, end] = sorted[i]!
    if (start <= curEnd) curEnd = Math.max(curEnd, end)
    else {
      total += curEnd - curStart
      curStart = start
      curEnd = end
    }
  }
  return total + (curEnd - curStart)
}

export interface ActivityProjectionOptions {
  standard: boolean
  official?: boolean
  canReadFiles?: boolean
  summary?: Pick<TaskSummary, 'id' | 'usage' | 'skills' | 'folders' | 'cwd' | 'status'>
  history?: TaskHistory
  skills?: readonly SessionSkill[]
  steps: readonly ContextPanelStep[]
  request?: SessionContextRequestLike
  windowSteps?: readonly ContextWindowStep[]
  usageReport?: TaskDetail['usageReport']
  events: readonly ContextPanelEvent[]
  tools: { total: number; failures: number; groups: ContextPanelToolCount[] }
  messages: readonly Message[]
  baseToolGroup: (message: Message) => string
  turnOf: (messageId: string) => ContextPanelTurn | undefined
  refForToolRow: (rowId: string) => string
  refForFileTarget: (key: string, target: FileOpenTarget) => string
}

interface SessionContextRequestLike {
  skills: number
}

export interface AssistantTailFastState {
  stepNo: number
  turnNo: number | undefined
  turn: ContextPanelTurn | undefined
  activeFromTurn: number | undefined
  activeNoiseBytes: number
  hasStepsOrMessages: boolean
  nonTailCategories: readonly ContextPanelAnatomyCategory[]
  nonTailBytes: number
  prefixAssistantBytes: number
  prefixAssistantItems: number
  prefixAssistantEntries: readonly ContextPanelAnatomyItem[]
  prefixReasoningBytes: number
  prefixReasoningItems: number
  prefixReasoningEntries: readonly ContextPanelAnatomyItem[]
}

export function applyAssistantTailFastUpdate(
  baseContext: SessionContext,
  fast: AssistantTailFastState,
  tailMessage: Message,
): SessionContext {
  const payload = getCachedMessagePayload(tailMessage)
  const newAsstBytes = fast.prefixAssistantBytes + payload.textBytes
  const newAsstItems = fast.prefixAssistantItems + (payload.textBytes > 0 ? 1 : 0)
  const newReasonBytes = fast.prefixReasoningBytes + payload.reasoningBytes
  const newReasonItems = fast.prefixReasoningItems + (payload.reasoningBytes > 0 ? 1 : 0)
  const entryLabel = fast.turnNo !== undefined ? `#${fast.turnNo} · #${fast.stepNo}` : `#${fast.stepNo}`

  const categories: ContextPanelAnatomyCategory[] = [...fast.nonTailCategories]
  if (newReasonBytes > 0) {
    const entries =
      payload.reasoningBytes > 0
        ? [
            ...fast.prefixReasoningEntries,
            {
              id: `reason-${fast.stepNo}`,
              label: entryLabel,
              bytes: payload.reasoningBytes,
              ...(payload.reasoningLines > 0 ? { lines: payload.reasoningLines } : {}),
              ...(fast.turn ? { turn: fast.turn } : {}),
            },
          ]
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, ANATOMY_ITEM_LIMIT)
        : fast.prefixReasoningEntries
    categories.push({
      id: 'reasoning',
      bytes: newReasonBytes,
      items: newReasonItems,
      entries,
    })
  }
  if (newAsstBytes > 0) {
    const entries =
      payload.textBytes > 0
        ? [
            ...fast.prefixAssistantEntries,
            {
              id: `asst-${fast.stepNo}`,
              label: entryLabel,
              bytes: payload.textBytes,
              ...(payload.textLines > 0 ? { lines: payload.textLines } : {}),
              ...(fast.turn ? { turn: fast.turn } : {}),
            },
          ]
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, ANATOMY_ITEM_LIMIT)
        : fast.prefixAssistantEntries
    categories.push({
      id: 'assistant',
      bytes: newAsstBytes,
      items: newAsstItems,
      entries,
    })
  }

  const totalActiveBytes = fast.nonTailBytes + newAsstBytes + newReasonBytes
  const nextAnatomy: ContextPanelAnatomy | undefined =
    totalActiveBytes > 0 && fast.hasStepsOrMessages
      ? {
          ...(fast.activeFromTurn !== undefined ? { activeFromTurn: fast.activeFromTurn } : {}),
          totalBytes: totalActiveBytes,
          noiseBytes: fast.activeNoiseBytes,
          categories: categories.sort((a, b) => b.bytes - a.bytes),
        }
      : undefined
  const nextDiagnostics: ContextPanelDiagnostics | undefined = baseContext.diagnostics
    ? {
        ...baseContext.diagnostics,
        hygiene: {
          ...baseContext.diagnostics.hygiene,
          activeBytes: totalActiveBytes,
        },
      }
    : undefined

  const { anatomy: _prevAnatomy, diagnostics: _prevDiag, ...rest } = baseContext
  return {
    ...rest,
    ...(nextDiagnostics ? { diagnostics: nextDiagnostics } : {}),
    ...(nextAnatomy ? { anatomy: nextAnatomy } : {}),
  }
}

export function projectRichSessionActivity(opts: ActivityProjectionOptions): {
  windowSteps?: ContextPanelWindowStep[]
  toolDetails?: ContextPanelToolDetail[]
  commands?: ContextPanelCommands
  files?: ContextPanelFiles
  subagents?: ContextPanelSubagent[]
  vitals?: ContextPanelVitals
  diagnostics?: ContextPanelDiagnostics
  anatomy?: ContextPanelAnatomy
  timelineRibbon?: ContextPanelPhaseSlice[]
  loadingOlder?: true
  tailFastState?: AssistantTailFastState
} {
  const {
    standard,
    official = false,
    canReadFiles = false,
    summary,
    history,
    skills: reportedSkills,
    steps,
    request,
    windowSteps: rawWindowSteps,
    usageReport,
    events,
    tools,
    messages,
    baseToolGroup,
    turnOf,
    refForToolRow,
    refForFileTarget,
  } = opts

  const showDetailedNames = official && canReadFiles
  const folderEnv = normalizedFolders(summary)
  const sessionId = summary?.id ?? ''

  // 1. Project step-level window series for external harnesses
  const compactions = events.filter((e): e is Extract<ContextPanelEvent, { kind: 'compaction' }> => e.kind === 'compaction')
  let projectedWindowSteps: ContextPanelWindowStep[] | undefined
  const stepTurnIds: Array<string | undefined> = []
  if (!standard && rawWindowSteps?.length) {
    const perTurnCounter = new Map<string, number>()
    const valid = rawWindowSteps.flatMap(raw => {
      const at = reportTime(raw.at)
      if (!at || !count(raw.sequence) || raw.sequence <= 0) return []
      const used = nonNegative(raw.used) ? Math.round(raw.used) : undefined
      const size = nonNegative(raw.size) && raw.size > 0 ? Math.round(raw.size) : undefined
      const usage = sanitizeUsage(raw.usage)
      if (used === undefined && !usage) return []
      const turn = raw.turnId ? turnOf(raw.turnId) : undefined
      let stepInTurn: number | undefined
      if (raw.turnId) {
        stepInTurn = (perTurnCounter.get(raw.turnId) ?? 0) + 1
        perTurnCounter.set(raw.turnId, stepInTurn)
      }
      const source = raw.source === 'claude-sdk' || raw.source === 'acp' ? raw.source : undefined
      stepTurnIds.push(raw.turnId)
      return [
        {
          sequence: raw.sequence,
          at,
          ...(turn ? { turn } : {}),
          ...(stepInTurn !== undefined ? { stepInTurn } : {}),
          ...(used !== undefined ? { used } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(raw.configuredSize === true ? { configuredSize: true as const } : {}),
          ...(source ? { source } : {}),
          ...(count(raw.epoch) ? { epoch: raw.epoch } : {}),
          ...(usage ? { usage } : {}),
          ...(nonNegative(raw.durationMs) ? { durationMs: Math.round(raw.durationMs) } : {}),
          ...(count(raw.toolCalls) && raw.toolCalls > 0 ? { toolCalls: raw.toolCalls } : {}),
          ...(raw.freshContext === true ? { freshContext: true as const } : {}),
        },
      ]
    })
    if (valid.length > 0) {
      projectedWindowSteps = valid.map((item, idx) => {
        const prev = idx > 0 ? valid[idx - 1] : undefined
        const epochAdvanced = prev !== undefined && prev.epoch !== undefined && item.epoch !== undefined && item.epoch > prev.epoch
        const compacted =
          Boolean(epochAdvanced && !item.freshContext)
          || compactions.some(c => c.status === 'completed' && prev !== undefined && c.at >= prev.at && c.at <= item.at)
        const comparable =
          prev !== undefined
          && item.used !== undefined
          && prev.used !== undefined
          && item.source !== undefined
          && prev.source === item.source
          && (item.size === undefined || prev.size === item.size)
          && prev.epoch === item.epoch
          && prev.at <= item.at
          && !item.freshContext
          && !compacted
        return {
          ...item,
          ...(comparable ? { delta: item.used! - prev.used! } : {}),
          ...(compacted ? { compacted: true as const } : {}),
        }
      })
    }
  }

  // 2. Scan messages once for tool details, commands, files, subagents, turns, tokens, and timing
  const detailGroups = new Map<
    string,
    {
      name: string
      kind: ToolKind
      calls: number
      failed: number
      totalMs: number
      longestMs: number
      longestRowId?: string
      failedRowId?: string
      latestRowId?: string
    }
  >()
  const programMap = new Map<string, { name: string; runs: number; failed: number }>()
  const commandRuns: Array<{
    status: 'running' | 'completed' | 'failed'
    program?: string
    command?: string
    exitCode?: number
    durationMs?: number
    turnId?: string
    rowId: string
  }> = []
  let cmdTotalRuns = 0
  let cmdFailed = 0
  let cmdSlow = 0
  let cmdTotalMs = 0
  let cmdLongestMs = 0

  interface FileAccumulator {
    key: string
    path: string
    ext?: string
    rootId?: string
    relative?: string
    hasDiff: boolean
    reads: number
    redundantReads: number
    writes: number
    searches: number
    addedLines: number
    removedLines: number
    latestTurnId?: string
    latestRowId?: string
  }
  const fileMap = new Map<string, FileAccumulator>()
  const trueFilesRead = new Set<string>()
  const trueFilesModified = new Set<string>()
  const trueFileReadRanges = new Map<string, Set<string>>()
  const trueFileStats = new Map<
    string,
    {
      displayPath: string
      fileKey?: string
      rootId?: string
      relative?: string
      hasDiff: boolean
      reads: number
      redundantReads: number
      latestRowId?: string
    }
  >()
  let totalReadOps = 0
  let totalWriteOps = 0
  let totalSearchOps = 0
  let totalRedundantReads = 0
  let failedLookups = 0
  let failedLookupRowId: string | undefined
  let totalImageCount = 0
  let totalAddedLines = 0
  let totalRemovedLines = 0

  // Execution reliability & failure-streak recovery tracking
  let execSettledCalls = 0
  let execSucceededCalls = 0
  let execFailedCalls = 0
  let currentFailStreak = 0
  let currentStreakFirstRowId: string | undefined
  let maxFailureStreak = 0
  let maxStreakRowId: string | undefined
  let recoveredStreaks = 0
  let lastCallFailed = false
  let lastFailedRowId: string | undefined
  let execSlowCalls = 0
  let execLongestMs = 0
  let execSlowestRowId: string | undefined

  // Active-epoch start index (from latest freshContext user turn onward)
  let activeStartIndex = 0
  let preActiveTurns = 0
  let seenNonSteeredUsers = 0
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.role === 'user' && !m.steered) {
      if (m.freshContext) {
        activeStartIndex = i
        preActiveTurns = seenNonSteeredUsers
      }
      seenNonSteeredUsers++
    }
  }

  // Active-epoch payload anatomy accumulators (bounded top-K buffers defer ref resolution to the <= 8 winners)
  interface DeferredAnatomyCandidate {
    id: string
    label: string
    bytes: number
    lines?: number
    status?: 'ok' | 'failed' | 'redundant'
    sortBytes: number
    turnId?: string
    rowId?: string
    primaryFile?: { key: string; rootId: string; relative: string; hasDiff: boolean }
  }
  let activeInstrBytes = 0
  let activeInstrItems = 0
  const activeInstrTop = createTopK<DeferredAnatomyCandidate>()
  let activeUserBytes = 0
  let activeUserItems = 0
  const activeUserTop = createTopK<DeferredAnatomyCandidate>()
  let activeReasoningBytes = 0
  let activeReasoningItems = 0
  const activeReasoningTop = createTopK<DeferredAnatomyCandidate>()
  let activeAssistantBytes = 0
  let activeAssistantItems = 0
  const activeAssistantTop = createTopK<DeferredAnatomyCandidate>()
  let activeToolOutBytes = 0
  let activeToolOutItems = 0
  let activeNoiseBytes = 0
  const activeToolTop = createTopK<DeferredAnatomyCandidate>()
  let largestToolBytes = 0
  let largestToolLines: number | undefined
  let largestToolLabel: string | undefined
  let largestToolRowId: string | undefined

  const hasProjectedSteps = Boolean(projectedWindowSteps && projectedWindowSteps.length > 0)
  const earlierTurnsOffset = history?.earlier.turns ?? 0
  const lastMsgIdx = messages.length - 1
  const hasUnsettledAssistantTail =
    lastMsgIdx >= 0 && messages[lastMsgIdx]!.role === 'assistant' && messages[lastMsgIdx]!.completedAt === undefined
  let tailPayloadForFast: CachedMessagePayload | undefined
  let tailTurnIdForFast: string | undefined

  // Step-level tool attribution & chronological phase ribbon accumulators
  const turnToolEvents = new Map<
    string,
    Array<{
      atMs: number | undefined
      action: {
        kind: ToolKind
        label: string
        failed?: true
        durationMs?: number
        bytes?: number
        rowId: string
      }
    }>
  >()
  const rawRibbonSlices: Array<{
    kind: ContextPanelPhaseSlice['kind']
    durationMs: number
    label?: string
    turnId?: string
    rowId?: string
  }> = []

  const subagentMap = new Map<
    string,
    {
      index: number
      rowId: string
      turnId?: string
      status: ContextPanelSubagent['status']
      label: string
      toolCalls: number
      durationMs?: number
      usage?: TokenUsage
    }
  >()

  let currentTurnId: string | undefined
  let userTurnCount = 0
  let assistantStepCount = 0
  let routedUsage: TokenUsage | undefined
  let turnSumUsage: TokenUsage | undefined
  let allTurnsHaveUsage = true
  let settledActiveMs = 0
  let settledWaitMs = 0
  let hasWaitMs = false
  let timedTurns = 0
  let totalReasoningMs = 0
  let hasReasoningMs = false
  let latestStream: { outputTokens: number; ms: number } | undefined
  const toolIntervals: Array<[number, number]> = []

  for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
    const message = messages[msgIdx]!
    const inActiveEpoch = msgIdx >= activeStartIndex
    const payload = inActiveEpoch ? getCachedMessagePayload(message) : undefined

    for (const att of message.attachments ?? []) {
      if (att.kind === 'image' || att.mime.startsWith('image/')) totalImageCount++
    }
    if (message.role === 'user' && !message.steered) {
      currentTurnId = message.id
      userTurnCount++
      const turn = message.turn
      if (turn?.endedAt !== undefined) {
        const active = parseDuration(turn.activeMs)
        if (active !== undefined) {
          settledActiveMs += active
          timedTurns++
        }
        const wait = parseDuration(turn.waitMs)
        if (wait !== undefined && wait > 0) {
          settledWaitMs += wait
          hasWaitMs = true
          rawRibbonSlices.push({ kind: 'wait', durationMs: Math.round(wait), turnId: message.id })
        }
      }
      if (turn?.stream && turn.stream.ms >= 300 && turn.stream.outputTokens > 0) {
        latestStream = turn.stream
      }
      if (turn?.routed?.models) {
        for (const model of turn.routed.models) {
          const u = sanitizeUsage(model.usage)
          if (u) routedUsage = addHistoryUsage(routedUsage, u)
        }
      }
      const turnUsage = sanitizeUsage(turn?.usage)
      if (turnUsage) turnSumUsage = addHistoryUsage(turnSumUsage, turnUsage)
      else allTurnsHaveUsage = false

      if (inActiveEpoch && payload) {
        const turnNo = userTurnCount + earlierTurnsOffset
        if (payload.briefBytes > 0) {
          activeInstrBytes += payload.briefBytes
          activeInstrItems++
          if (acceptsTopK(activeInstrTop, payload.briefBytes)) {
            pushTopK(activeInstrTop, {
              id: `brief-${userTurnCount}`,
              label: 'brief',
              bytes: payload.briefBytes,
              sortBytes: payload.briefBytes,
              turnId: message.id,
            })
          }
        }
        if (payload.textBytes > 0 || (message.fileRefs?.length ?? 0) > 0 || (message.attachments?.length ?? 0) > 0) {
          activeUserBytes += payload.textBytes
          activeUserItems++
          if (acceptsTopK(activeUserTop, payload.textBytes)) {
            const refNote = message.fileRefs?.length ? ` · @${message.fileRefs.length}` : ''
            const attNote = message.attachments?.length ? ` · +${message.attachments.length}` : ''
            pushTopK(activeUserTop, {
              id: `user-${userTurnCount}`,
              label: `#${turnNo}${refNote}${attNote}`,
              bytes: payload.textBytes,
              ...(payload.textLines > 0 ? { lines: payload.textLines } : {}),
              sortBytes: payload.textBytes,
              turnId: message.id,
            })
          }
        }
      }
      continue
    }

    if (message.role === 'user' && message.steered) {
      if (inActiveEpoch && payload && payload.textBytes > 0) {
        activeUserBytes += payload.textBytes
        activeUserItems++
      }
      continue
    }

    if (message.role === 'assistant') {
      assistantStepCount++
      const rMs = parseDuration(message.reasoningMs)
      if (rMs !== undefined && rMs > 0) {
        totalReasoningMs += rMs
        hasReasoningMs = true
        rawRibbonSlices.push({
          kind: 'reasoning',
          durationMs: Math.round(rMs),
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
        })
      }
      const msgPayload = payload ?? getCachedMessagePayload(message)
      const startMs = msgPayload.createdAtMs
      const endMs = msgPayload.completedAtMs
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        const netModelMs = Math.max(0, Math.round(endMs - startMs - (rMs ?? 0)))
        if (netModelMs >= 80) {
          rawRibbonSlices.push({
            kind: 'model',
            durationMs: netModelMs,
            ...(currentTurnId ? { turnId: currentTurnId } : {}),
          })
        }
      }
      if (inActiveEpoch && payload) {
        const isTail = hasUnsettledAssistantTail && msgIdx === lastMsgIdx
        if (isTail) {
          tailPayloadForFast = payload
          tailTurnIdForFast = currentTurnId
          if (payload.reasoningBytes > 0) {
            activeReasoningBytes += payload.reasoningBytes
            activeReasoningItems++
          }
          if (payload.textBytes > 0) {
            activeAssistantBytes += payload.textBytes
            activeAssistantItems++
          }
        } else {
          const turnNo = userTurnCount > 0 ? userTurnCount + earlierTurnsOffset : undefined
          if (payload.reasoningBytes > 0) {
            activeReasoningBytes += payload.reasoningBytes
            activeReasoningItems++
            if (acceptsTopK(activeReasoningTop, payload.reasoningBytes)) {
              pushTopK(activeReasoningTop, {
                id: `reason-${assistantStepCount}`,
                label: turnNo !== undefined ? `#${turnNo} · #${assistantStepCount}` : `#${assistantStepCount}`,
                bytes: payload.reasoningBytes,
                ...(payload.reasoningLines > 0 ? { lines: payload.reasoningLines } : {}),
                sortBytes: payload.reasoningBytes,
                ...(currentTurnId ? { turnId: currentTurnId } : {}),
              })
            }
          }
          if (payload.textBytes > 0) {
            activeAssistantBytes += payload.textBytes
            activeAssistantItems++
            if (acceptsTopK(activeAssistantTop, payload.textBytes)) {
              pushTopK(activeAssistantTop, {
                id: `asst-${assistantStepCount}`,
                label: turnNo !== undefined ? `#${turnNo} · #${assistantStepCount}` : `#${assistantStepCount}`,
                bytes: payload.textBytes,
                ...(payload.textLines > 0 ? { lines: payload.textLines } : {}),
                sortBytes: payload.textBytes,
                ...(currentTurnId ? { turnId: currentTurnId } : {}),
              })
            }
          }
        }
      }
      continue
    }

    if (message.role !== 'tool') continue

    // Subagent row
    if (message.subagent) {
      const sub = message.subagent
      const key = sub.continuationOf ?? message.id
      const existing = subagentMap.get(key)
      const stepTools = sub.stats?.toolCount ?? (Array.isArray(sub.steps) ? sub.steps.filter(s => s.role === 'tool').length : 0)
      const startMs = Date.parse(sub.stats?.startedAt ?? message.startedAt ?? '')
      const endMs = Date.parse(sub.stats?.completedAt ?? message.completedAt ?? '')
      const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? Math.round(endMs - startMs) : undefined
      const usage = sanitizeUsage(sub.stats?.usage)
      const rawRole = sub.role?.trim().toLowerCase()
      const safeRole = rawRole && SAFE_SUBAGENT_ROLES.has(rawRole) ? sub.role!.trim() : undefined
      const index = existing?.index ?? subagentMap.size + 1
      const label = showDetailedNames
        ? escapeSecurityText((sub.title || sub.role || `#${index}`).trim()).slice(0, 80)
        : (safeRole ?? `#${index}`)
      subagentMap.set(key, {
        index,
        rowId: existing?.rowId ?? message.id,
        ...(currentTurnId ? { turnId: currentTurnId } : {}),
        status: sub.status ?? 'unknown',
        label,
        toolCalls: Math.max(existing?.toolCalls ?? 0, stepTools),
        ...(durationMs !== undefined ? { durationMs } : existing?.durationMs !== undefined ? { durationMs: existing.durationMs } : {}),
        ...(usage ? { usage } : existing?.usage ? { usage: existing.usage } : {}),
      })
      continue
    }

    // Ordinary tool call
    const parsedRow = getParsedToolRow(message)
    const { kind, knownHarnessToolName } = parsedRow
    const detailName = showDetailedNames && !standard && knownHarnessToolName ? knownHarnessToolName : baseToolGroup(message)
    const timing = cachedToolTiming(message)
    const { state, failed, roundedMs: measuredMs, interval } = timing
    if (interval) toolIntervals.push(interval)

    // Execution reliability & consecutive failure streak state machine (settled calls only)
    const settled = state === 'completed' || state === 'failed'
    if (settled) {
      execSettledCalls++
      if (failed) {
        execFailedCalls++
        if (currentFailStreak === 0) currentStreakFirstRowId = message.id
        currentFailStreak++
        lastCallFailed = true
        lastFailedRowId = message.id
        if (currentFailStreak > maxFailureStreak) {
          maxFailureStreak = currentFailStreak
          maxStreakRowId = currentStreakFirstRowId
        }
        if (kind === 'read' || kind === 'search' || kind === 'fetch') {
          failedLookups++
          failedLookupRowId = message.id
        }
      } else {
        execSucceededCalls++
        if (currentFailStreak > 0) {
          recoveredStreaks++
          currentFailStreak = 0
          currentStreakFirstRowId = undefined
        }
        lastCallFailed = false
      }
    }
    if (measuredMs !== undefined) {
      if (measuredMs >= SLOW_COMMAND_MS) execSlowCalls++
      if (measuredMs >= execLongestMs) {
        execLongestMs = measuredMs
        execSlowestRowId = message.id
      }
      if (measuredMs >= 60) {
        rawRibbonSlices.push({
          kind: failed ? 'failed' : 'tool',
          durationMs: measuredMs,
          label: detailName,
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
          rowId: message.id,
        })
      }
    }

    const group = detailGroups.get(detailName) ?? {
      name: detailName,
      kind,
      calls: 0,
      failed: 0,
      totalMs: 0,
      longestMs: 0,
    }
    group.calls++
    group.latestRowId = message.id
    if (failed) {
      group.failed++
      group.failedRowId = message.id
    }
    if (measuredMs !== undefined) {
      group.totalMs += measuredMs
      if (measuredMs >= group.longestMs) {
        group.longestMs = measuredMs
        group.longestRowId = message.id
      }
    }
    detailGroups.set(detailName, group)

    // Command execution tracking
    if (kind === 'execute') {
      cmdTotalRuns++
      const cmdStatus: 'running' | 'completed' | 'failed' = failed
        ? 'failed'
        : state === 'running' || state === 'queued' || state === 'awaiting-approval'
          ? 'running'
          : 'completed'
      if (cmdStatus === 'failed') cmdFailed++
      if (measuredMs !== undefined) {
        cmdTotalMs += measuredMs
        cmdLongestMs = Math.max(cmdLongestMs, measuredMs)
        if (measuredMs >= SLOW_COMMAND_MS) cmdSlow++
      }
      for (const prog of parsedRow.programs) {
        const entry = programMap.get(prog) ?? { name: prog, runs: 0, failed: 0 }
        entry.runs++
        if (cmdStatus === 'failed') entry.failed++
        programMap.set(prog, entry)
      }
      const exitCode =
        typeof message.tool?.exitCode === 'number' && Number.isSafeInteger(message.tool.exitCode) ? message.tool.exitCode : undefined
      commandRuns.push({
        status: cmdStatus,
        ...(parsedRow.programs[0] ? { program: parsedRow.programs[0] } : {}),
        ...(showDetailedNames && parsedRow.cmdPreview ? { command: parsedRow.cmdPreview } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(measuredMs !== undefined ? { durationMs: measuredMs } : {}),
        ...(currentTurnId ? { turnId: currentTurnId } : {}),
        rowId: message.id,
      })
    }

    // File operations tracking (resolved paths and diff line counts are cached per tool message & workspace folder set)
    const rawDiffs = appliedDiffs(message)
    const diffs = rawDiffs.length > 0 ? rawDiffs : EMPTY_DIFFS
    if (parsedRow.resolvedEnvKey !== folderEnv.envKey || parsedRow.resolvedDiffsRef !== diffs) {
      const preferred = parsedRow.preferredFolderId
        ? (folderEnv.folders.find(folder => folder.id === parsedRow.preferredFolderId) ?? folderEnv.folders[0])
        : folderEnv.folders[0]
      if (diffs.length > 0) {
        parsedRow.resolvedDiffs = diffs.map(diff => {
          const counts = diffLineCounts(diff)
          return { added: counts.added, removed: counts.removed, resolved: resolveProjectFile(diff.path, folderEnv, preferred) }
        })
        parsedRow.resolvedCandidates = undefined
      } else if (parsedRow.candidates.length > 0) {
        const seenInTool = new Set<string>()
        const deduped: ResolvedCandidateEntry[] = []
        for (const item of parsedRow.candidates) {
          const resolved = resolveProjectFile(item.path, folderEnv, preferred)
          const dedupKey = resolved ? `${item.op}:${resolved.rootId}:${resolved.relative}` : `${item.op}:${item.path}`
          if (seenInTool.has(dedupKey)) continue
          seenInTool.add(dedupKey)
          deduped.push({ op: item.op, resolved })
        }
        parsedRow.resolvedCandidates = deduped
        parsedRow.resolvedDiffs = undefined
      } else {
        parsedRow.resolvedDiffs = undefined
        parsedRow.resolvedCandidates = undefined
      }
      parsedRow.resolvedEnvKey = folderEnv.envKey
      parsedRow.resolvedDiffsRef = diffs
    }

    let toolWasRedundantRead = false
    let primaryResolvedFile: { key: string; rootId: string; relative: string; hasDiff: boolean } | undefined

    if (parsedRow.resolvedDiffs?.length) {
      for (const { added, removed, resolved } of parsedRow.resolvedDiffs) {
        totalWriteOps++
        totalAddedLines += added
        totalRemovedLines += removed
        if (resolved) {
          const { trueKey } = resolved
          trueFilesModified.add(trueKey)
          // Modifying a file invalidates previously cached read ranges so a post-edit verification read is not counted as redundant
          trueFileReadRanges.delete(trueKey)
          const tf = trueFileStats.get(trueKey)
          if (tf) tf.hasDiff = true
          if (!primaryResolvedFile) {
            primaryResolvedFile = { key: trueKey, rootId: resolved.rootId, relative: resolved.relative, hasDiff: true }
          }
        }
        if (showDetailedNames && resolved) {
          const key = resolved.trueKey
          const acc = fileMap.get(key) ?? {
            key,
            path: resolved.relative,
            ...(resolved.ext ? { ext: resolved.ext } : {}),
            rootId: resolved.rootId,
            relative: resolved.relative,
            hasDiff: true,
            reads: 0,
            redundantReads: 0,
            writes: 0,
            searches: 0,
            addedLines: 0,
            removedLines: 0,
          }
          acc.hasDiff = true
          acc.writes++
          acc.addedLines += added
          acc.removedLines += removed
          acc.latestTurnId = currentTurnId
          acc.latestRowId = message.id
          fileMap.set(key, acc)
        } else if (!showDetailedNames) {
          const extKey = resolved?.ext ?? 'other'
          const acc = fileMap.get(extKey) ?? {
            key: extKey,
            path: extKey === 'other' ? 'other' : `.${extKey}`,
            ...(extKey !== 'other' ? { ext: extKey } : {}),
            hasDiff: false,
            reads: 0,
            redundantReads: 0,
            writes: 0,
            searches: 0,
            addedLines: 0,
            removedLines: 0,
          }
          acc.writes++
          acc.addedLines += added
          acc.removedLines += removed
          acc.latestTurnId = currentTurnId
          acc.latestRowId = message.id
          fileMap.set(extKey, acc)
        }
      }
    } else if (parsedRow.resolvedCandidates?.length) {
      for (const item of parsedRow.resolvedCandidates) {
        const { resolved } = item
        if (!resolved && showDetailedNames) continue
        if (item.op === 'read') totalReadOps++
        else if (item.op === 'write') totalWriteOps++
        else totalSearchOps++

        let isRedundantHere = false
        if (resolved) {
          const { trueKey } = resolved
          if (!primaryResolvedFile) {
            primaryResolvedFile = { key: trueKey, rootId: resolved.rootId, relative: resolved.relative, hasDiff: false }
          }
          if (item.op === 'write') {
            trueFilesModified.add(trueKey)
            trueFileReadRanges.delete(trueKey)
          } else if (item.op === 'read' && !failed) {
            trueFilesRead.add(trueKey)
            const ranges = trueFileReadRanges.get(trueKey) ?? new Set<string>()
            if (ranges.has(parsedRow.readRangeKey)) {
              isRedundantHere = true
              toolWasRedundantRead = true
              totalRedundantReads++
            } else {
              ranges.add(parsedRow.readRangeKey)
              trueFileReadRanges.set(trueKey, ranges)
            }
            const displayPath = showDetailedNames ? resolved.relative : resolved.ext ? `.${resolved.ext}` : 'other'
            const tf = trueFileStats.get(trueKey) ?? {
              displayPath,
              ...(showDetailedNames ? { fileKey: trueKey, rootId: resolved.rootId, relative: resolved.relative } : {}),
              hasDiff: false,
              reads: 0,
              redundantReads: 0,
            }
            tf.reads++
            if (isRedundantHere) tf.redundantReads++
            tf.latestRowId = message.id
            trueFileStats.set(trueKey, tf)
          }
        }

        if (showDetailedNames && resolved) {
          const key = resolved.trueKey
          const acc = fileMap.get(key) ?? {
            key,
            path: resolved.relative,
            ...(resolved.ext ? { ext: resolved.ext } : {}),
            rootId: resolved.rootId,
            relative: resolved.relative,
            hasDiff: false,
            reads: 0,
            redundantReads: 0,
            writes: 0,
            searches: 0,
            addedLines: 0,
            removedLines: 0,
          }
          if (item.op === 'read') {
            acc.reads++
            if (isRedundantHere) acc.redundantReads++
          } else if (item.op === 'write') acc.writes++
          else acc.searches++
          acc.latestTurnId = currentTurnId
          acc.latestRowId = message.id
          fileMap.set(key, acc)
        } else if (!showDetailedNames && resolved) {
          const extKey = resolved.ext ?? 'other'
          const acc = fileMap.get(extKey) ?? {
            key: extKey,
            path: extKey === 'other' ? 'other' : `.${extKey}`,
            ...(extKey !== 'other' ? { ext: extKey } : {}),
            hasDiff: false,
            reads: 0,
            redundantReads: 0,
            writes: 0,
            searches: 0,
            addedLines: 0,
            removedLines: 0,
          }
          if (item.op === 'read') {
            acc.reads++
            if (isRedundantHere) acc.redundantReads++
          } else if (item.op === 'write') acc.writes++
          else acc.searches++
          acc.latestTurnId = currentTurnId
          acc.latestRowId = message.id
          fileMap.set(extKey, acc)
        }
      }
    }

    if (hasProjectedSteps && currentTurnId) {
      const safeActionLabel =
        showDetailedNames && kind === 'execute' && parsedRow.cmdPreview
          ? `${detailName} · ${parsedRow.cmdPreview.slice(0, 68)}`
          : showDetailedNames && primaryResolvedFile
            ? `${detailName} · ${primaryResolvedFile.relative}`
            : kind === 'execute' && parsedRow.programs[0]
              ? `${detailName} (${parsedRow.programs[0]})`
              : detailName
      const msgPayload = payload ?? getCachedMessagePayload(message)
      const toolOutBytesForRow = msgPayload.toolOutputBytes
      const tMsRaw = Number.isFinite(msgPayload.startedAtMs)
        ? msgPayload.startedAtMs
        : Number.isFinite(msgPayload.createdAtMs)
          ? msgPayload.createdAtMs
          : msgPayload.completedAtMs
      const list = turnToolEvents.get(currentTurnId) ?? []
      list.push({
        atMs: Number.isFinite(tMsRaw) ? tMsRaw : undefined,
        action: {
          kind,
          label: safeActionLabel,
          ...(failed ? { failed: true as const } : {}),
          ...(measuredMs !== undefined ? { durationMs: measuredMs } : {}),
          ...(toolOutBytesForRow > 0 ? { bytes: toolOutBytesForRow } : {}),
          rowId: message.id,
        },
      })
      turnToolEvents.set(currentTurnId, list)
    }

    if (inActiveEpoch && payload) {
      if (payload.toolInputBytes > 0) {
        activeAssistantBytes += payload.toolInputBytes
        activeAssistantItems++
      }
      if (payload.toolOutputBytes > 0) {
        activeToolOutBytes += payload.toolOutputBytes
        activeToolOutItems++
        const isNoise = failed || toolWasRedundantRead
        if (isNoise) activeNoiseBytes += payload.toolOutputBytes
        const isNewLargest = payload.toolOutputBytes > largestToolBytes
        const qualifiesTop = acceptsTopK(activeToolTop, payload.toolOutputBytes)
        if (isNewLargest || qualifiesTop) {
          const safeActionLabel =
            showDetailedNames && kind === 'execute' && parsedRow.cmdPreview
              ? `${detailName} · ${parsedRow.cmdPreview.slice(0, 68)}`
              : showDetailedNames && primaryResolvedFile
                ? `${detailName} · ${primaryResolvedFile.relative}`
                : kind === 'execute' && parsedRow.programs[0]
                  ? `${detailName} (${parsedRow.programs[0]})`
                  : detailName
          if (isNewLargest) {
            largestToolBytes = payload.toolOutputBytes
            largestToolLines = payload.toolOutputLines > 0 ? payload.toolOutputLines : undefined
            largestToolLabel = safeActionLabel
            largestToolRowId = message.id
          }
          if (qualifiesTop) {
            pushTopK(activeToolTop, {
              id: `tool-${msgIdx}`,
              label: safeActionLabel,
              bytes: payload.toolOutputBytes,
              ...(payload.toolOutputLines > 0 ? { lines: payload.toolOutputLines } : {}),
              status: failed ? 'failed' : toolWasRedundantRead ? 'redundant' : 'ok',
              sortBytes: payload.toolOutputBytes,
              ...(currentTurnId ? { turnId: currentTurnId } : {}),
              rowId: message.id,
              ...(primaryResolvedFile ? { primaryFile: primaryResolvedFile } : {}),
            })
          }
        }
      }
    }
  }

  // 3. Finalize toolDetails
  let toolDetails: ContextPanelToolDetail[] | undefined
  if (detailGroups.size > 0) {
    toolDetails = [...detailGroups.values()]
      .sort((a, b) => b.calls - a.calls || b.failed - a.failed || b.totalMs - a.totalMs || a.name.localeCompare(b.name))
      .map(g => ({
        name: g.name,
        kind: g.kind,
        calls: g.calls,
        failed: g.failed,
        totalMs: g.totalMs,
        longestMs: g.longestMs,
        ...(g.longestRowId ? { longestRef: refForToolRow(g.longestRowId) } : {}),
        ...(g.failedRowId ? { failedRef: refForToolRow(g.failedRowId) } : {}),
        ...(g.latestRowId ? { latestRef: refForToolRow(g.latestRowId) } : {}),
      }))
  }

  // 4. Finalize commands
  let commands: ContextPanelCommands | undefined
  if (cmdTotalRuns > 0) {
    const programs: ContextPanelCommandProgram[] = [...programMap.values()]
      .sort((a, b) => b.runs - a.runs || b.failed - a.failed || a.name.localeCompare(b.name))
      .slice(0, 16)
    // Keep failed, slow, and newest runs within COMMAND_RECORD_LIMIT
    const prioritized = [...commandRuns]
      .reverse()
      .sort((a, b) => {
        const aScore = (a.status === 'failed' ? 4 : 0) + ((a.durationMs ?? 0) >= SLOW_COMMAND_MS ? 2 : 0)
        const bScore = (b.status === 'failed' ? 4 : 0) + ((b.durationMs ?? 0) >= SLOW_COMMAND_MS ? 2 : 0)
        return bScore - aScore
      })
      .slice(0, COMMAND_RECORD_LIMIT)
    const records: ContextPanelCommandRun[] = prioritized.map(run => {
      const turn = run.turnId ? turnOf(run.turnId) : undefined
      return {
        status: run.status,
        ...(run.program ? { program: run.program } : {}),
        ...(run.command ? { command: run.command } : {}),
        ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
        ...(run.durationMs !== undefined ? { durationMs: run.durationMs } : {}),
        ...(turn ? { turn } : {}),
        toolRef: refForToolRow(run.rowId),
      }
    })
    commands = {
      runs: cmdTotalRuns,
      failed: cmdFailed,
      slow: cmdSlow,
      totalMs: cmdTotalMs,
      longestMs: cmdLongestMs,
      programs,
      records,
    }
  }

  // 5. Finalize files
  let files: ContextPanelFiles | undefined
  if (fileMap.size > 0 || totalReadOps > 0 || totalWriteOps > 0 || totalSearchOps > 0 || totalImageCount > 0) {
    const entries: ContextPanelFileEntry[] = [...fileMap.values()]
      .sort(
        (a, b) =>
          b.addedLines + b.removedLines - (a.addedLines + a.removedLines)
          || b.writes + b.reads + b.searches - (a.writes + a.reads + a.searches)
          || a.path.localeCompare(b.path),
      )
      .slice(0, FILE_ENTRY_LIMIT)
      .map(entry => {
        const latestTurn = entry.latestTurnId ? turnOf(entry.latestTurnId) : undefined
        const fileRef =
          showDetailedNames && sessionId && entry.rootId && entry.relative
            ? refForFileTarget(entry.key, {
                sessionId,
                reference: entry.relative,
                rootId: entry.rootId,
                ...(entry.hasDiff ? { view: 'changes' as const } : {}),
              })
            : undefined
        return {
          path: entry.path,
          ...(entry.ext ? { ext: entry.ext } : {}),
          reads: entry.reads,
          ...(entry.redundantReads > 0 ? { redundantReads: entry.redundantReads } : {}),
          writes: entry.writes,
          searches: entry.searches,
          addedLines: entry.addedLines,
          removedLines: entry.removedLines,
          ...(latestTurn ? { latestTurn } : {}),
          ...(entry.latestRowId ? { toolRef: refForToolRow(entry.latestRowId) } : {}),
          ...(fileRef ? { fileRef } : {}),
        }
      })
    files = {
      totalFiles: showDetailedNames ? fileMap.size : entries.length,
      reads: totalReadOps,
      writes: totalWriteOps,
      searches: totalSearchOps,
      images: totalImageCount,
      addedLines: totalAddedLines,
      removedLines: totalRemovedLines,
      entries,
    }
  }

  // 6. Finalize subagents
  let subagents: ContextPanelSubagent[] | undefined
  if (subagentMap.size > 0) {
    subagents = [...subagentMap.values()].slice(-SUBAGENT_LIMIT).map(item => {
      const turn = item.turnId ? turnOf(item.turnId) : undefined
      return {
        index: item.index,
        status: item.status,
        label: item.label,
        toolCalls: item.toolCalls,
        ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
        ...(item.usage ? { usage: item.usage } : {}),
        ...(turn ? { turn } : {}),
        toolRef: refForToolRow(item.rowId),
      }
    })
  }

  // 7. Finalize session vitals (omitted on completely empty legacy records so empty tests stay identical)
  const earlier = earlierFacts({ history })
  const hasAnySignal =
    messages.length > 0
    || steps.length > 0
    || (projectedWindowSteps?.length ?? 0) > 0
    || usageReport !== undefined
    || events.length > 0
    || summary?.usage !== undefined
    || earlier.turns > 0

  let vitals: ContextPanelVitals | undefined
  if (hasAnySignal) {
    const totalTurns = userTurnCount + earlier.turns
    const totalToolCalls = tools.total + earlier.steps
    const measuredSteps = standard
      ? Math.max(steps.at(-1)?.sequence ?? 0, steps.length)
      : Math.max(projectedWindowSteps?.at(-1)?.sequence ?? 0, projectedWindowSteps?.length ?? 0)
    const totalSteps = measuredSteps > 0 ? measuredSteps : Math.max(assistantStepCount, totalTurns)
    const skillCount = standard ? (summary?.skills?.length ?? steps.at(-1)?.skills ?? request?.skills ?? 0) : (reportedSkills?.length ?? 0)
    const subagentCount = subagentMap.size + earlier.subagents
    const completedCompactions = compactions.filter(c => c.status === 'completed').length
    const resetCount = events.filter(e => e.kind === 'reset').length

    // Token usage source hierarchy: summary.usage -> gateway routed -> summed turn usage -> summed Standard steps
    const summaryUsage = sanitizeUsage(summary?.usage)
    const fullRouted = summaryUsage ? undefined : addHistoryUsage(earlier.routed, routedUsage)
    let stepSumUsage: TokenUsage | undefined
    if (
      !summaryUsage
      && !fullRouted
      && standard
      && steps.length > 0
      && steps.every(s => s.inputTokens !== undefined && s.outputTokens !== undefined)
    ) {
      for (const s of steps) {
        stepSumUsage = addHistoryUsage(stepSumUsage, {
          inputTokens: s.inputTokens!,
          outputTokens: s.outputTokens!,
          ...(s.cacheReadTokens !== undefined ? { cacheReadTokens: s.cacheReadTokens } : {}),
          ...(s.cacheWriteTokens !== undefined ? { cacheWriteTokens: s.cacheWriteTokens } : {}),
          ...(s.reasoningTokens !== undefined ? { reasoningTokens: s.reasoningTokens } : {}),
        })
      }
    }
    const resolvedUsage =
      summaryUsage ?? fullRouted ?? (userTurnCount > 0 && allTurnsHaveUsage && !earlier.turns ? turnSumUsage : undefined) ?? stepSumUsage
    const tokenSource: 'harness' | 'gateway' | 'standard' = fullRouted ? 'gateway' : standard ? 'standard' : 'harness'
    const tokens =
      resolvedUsage && resolvedUsage.inputTokens + resolvedUsage.outputTokens > 0
        ? {
            ...resolvedUsage,
            totalTokens: resolvedUsage.inputTokens + resolvedUsage.outputTokens,
            ...(resolvedUsage.cacheReadTokens !== undefined && resolvedUsage.inputTokens > 0
              ? { cacheHitRatio: Math.min(1, resolvedUsage.cacheReadTokens / resolvedUsage.inputTokens) }
              : {}),
            source: tokenSource,
          }
        : undefined

    const rawCost = usageReport?.cost
    const cost =
      rawCost && nonNegative(rawCost.amount) && ALLOWED_CURRENCIES.has(rawCost.currency)
        ? { amount: rawCost.amount, currency: rawCost.currency }
        : undefined

    const totalActiveMs = settledActiveMs + earlier.activeMs
    const totalTimedTurns = timedTurns + earlier.timedTurns
    const mergedToolMs = mergedIntervalDuration(toolIntervals)
    const stepModelMs = standard
      ? steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0)
      : (projectedWindowSteps?.reduce((acc, s) => acc + (s.durationMs ?? 0), 0) ?? 0)
    const runningSpeed =
      (summary?.status === 'running' || summary?.status === 'waiting-approval' || latestStream !== undefined) && latestStream
        ? Math.round(latestStream.outputTokens / (latestStream.ms / 1000))
        : undefined
    const hasTiming = totalTimedTurns > 0 || mergedToolMs > 0 || stepModelMs > 0 || hasReasoningMs || runningSpeed !== undefined
    const effectiveActiveMs = totalActiveMs > 0 ? totalActiveMs : stepModelMs + mergedToolMs
    const derivedModelMs = stepModelMs > 0 ? stepModelMs : totalActiveMs > 0 ? Math.max(0, totalActiveMs - mergedToolMs) : undefined

    vitals = {
      turns: totalTurns,
      steps: totalSteps,
      toolCalls: totalToolCalls,
      skills: skillCount,
      subagents: subagentCount,
      compactions: completedCompactions,
      resets: resetCount,
      ...(tokens ? { tokens } : {}),
      ...(cost ? { cost } : {}),
      ...(hasTiming
        ? {
            timing: {
              activeMs: effectiveActiveMs,
              timedTurns: totalTimedTurns,
              ...(hasWaitMs ? { waitMs: settledWaitMs } : {}),
              ...(mergedToolMs > 0 ? { toolMs: mergedToolMs } : {}),
              ...(hasReasoningMs ? { reasoningMs: totalReasoningMs } : {}),
              ...(derivedModelMs !== undefined && derivedModelMs > 0 ? { modelMs: derivedModelMs } : {}),
              ...(runningSpeed !== undefined && runningSpeed > 0 ? { outputTokensPerSec: runningSpeed } : {}),
            },
          }
        : {}),
    }
  }

  // 8. Correlate per-turn tools & milestones onto projectedWindowSteps
  let largestSpikeSeq: number | undefined
  let largestSpikeTokens: number | undefined
  let largestSpikeTurn: ContextPanelTurn | undefined
  if (projectedWindowSteps && projectedWindowSteps.length > 0) {
    const stepIndicesByTurn = new Map<string, number[]>()
    for (let i = 0; i < projectedWindowSteps.length; i++) {
      const tid = stepTurnIds[i]
      if (!tid) continue
      const arr = stepIndicesByTurn.get(tid) ?? []
      arr.push(i)
      stepIndicesByTurn.set(tid, arr)
    }

    const actionsByStep = new Map<number, ContextPanelStepAction[]>()
    for (const [tid, toolList] of turnToolEvents) {
      const indices = stepIndicesByTurn.get(tid)
      if (!indices?.length || !toolList.length) continue
      const stepTimes = indices.map(idx => Date.parse(projectedWindowSteps![idx]!.at))
      const allStepTimesFinite = stepTimes.every(Number.isFinite)
      for (let tIdx = 0; tIdx < toolList.length; tIdx++) {
        const ev = toolList[tIdx]!
        let chosenIdx = indices[0]!
        if (ev.atMs !== undefined && allStepTimesFinite) {
          for (let k = 0; k < indices.length; k++) {
            if (stepTimes[k]! <= ev.atMs + 50) chosenIdx = indices[k]!
          }
        } else {
          // Proportional bucket fallback when tool timestamps were omitted
          const bucket = Math.min(indices.length - 1, Math.floor((tIdx * indices.length) / toolList.length))
          chosenIdx = indices[bucket]!
        }
        const bucketActions = actionsByStep.get(chosenIdx) ?? []
        if (bucketActions.length < 4) {
          bucketActions.push({
            kind: ev.action.kind,
            label: ev.action.label,
            ...(ev.action.failed ? { failed: true as const } : {}),
            ...(ev.action.durationMs !== undefined ? { durationMs: ev.action.durationMs } : {}),
            ...(ev.action.bytes !== undefined ? { bytes: ev.action.bytes } : {}),
            toolRef: refForToolRow(ev.action.rowId),
          })
          actionsByStep.set(chosenIdx, bucketActions)
        }
      }
    }

    let maxSpikeIdx = -1
    let maxSpikeVal = 0
    let maxSlowIdx = -1
    let maxSlowMs = 0
    for (let i = 0; i < projectedWindowSteps.length; i++) {
      const st = projectedWindowSteps[i]!
      if (st.delta !== undefined && st.delta > maxSpikeVal) {
        maxSpikeVal = st.delta
        maxSpikeIdx = i
      }
      const actionMaxMs = (actionsByStep.get(i) ?? []).reduce((m, a) => Math.max(m, a.durationMs ?? 0), 0)
      const effectiveStepMs = Math.max(st.durationMs ?? 0, actionMaxMs)
      if (effectiveStepMs >= SLOW_COMMAND_MS && effectiveStepMs > maxSlowMs) {
        maxSlowMs = effectiveStepMs
        maxSlowIdx = i
      }
    }
    if (maxSpikeIdx >= 0 && maxSpikeVal > 0) {
      const spikeStep = projectedWindowSteps[maxSpikeIdx]!
      largestSpikeSeq = spikeStep.sequence
      largestSpikeTokens = maxSpikeVal
      largestSpikeTurn = spikeStep.turn
    }

    projectedWindowSteps = projectedWindowSteps.map((st, idx) => {
      const stepActions = actionsByStep.get(idx)
      const hasFailedAction = stepActions?.some(a => a.failed) ?? false
      let milestone: ContextPanelStepMilestone | undefined
      if (st.freshContext) milestone = 'reset'
      else if (st.compacted) milestone = 'compacted'
      else if (hasFailedAction) milestone = 'failed'
      else if (idx === maxSpikeIdx && projectedWindowSteps!.length >= 2) milestone = 'spike'
      else if (idx === maxSlowIdx) milestone = 'slow'
      return {
        ...st,
        ...(milestone ? { milestone } : {}),
        ...(stepActions?.length ? { actions: stepActions } : {}),
      }
    })
  } else if (standard && steps.length >= 2) {
    let maxByteGain = 0
    for (let i = 1; i < steps.length; i++) {
      const prev = steps[i - 1]!
      const cur = steps[i]!
      if (cur.freshContext || prev.sequence + 1 !== cur.sequence) continue
      const prevSum =
        prev.bytes.instructions
        + prev.bytes.skills
        + prev.bytes.toolSchemas
        + prev.bytes.user
        + prev.bytes.assistant
        + prev.bytes.toolResults
      const curSum =
        cur.bytes.instructions + cur.bytes.skills + cur.bytes.toolSchemas + cur.bytes.user + cur.bytes.assistant + cur.bytes.toolResults
      const diff = curSum - prevSum
      if (diff > maxByteGain) {
        maxByteGain = diff
        largestSpikeSeq = cur.sequence
        largestSpikeTurn = cur.turn
      }
    }
  }

  // 9. Finalize Active-Epoch Context Anatomy (`anatomy`)
  let anatomy: ContextPanelAnatomy | undefined
  const activeFromTurn = activeStartIndex > 0 ? preActiveTurns + 1 + earlier.turns : undefined
  const latestStandardStep = standard ? steps.at(-1) : undefined
  const schemaBytes = latestStandardStep ? latestStandardStep.bytes.toolSchemas : 0
  const schemaCount = latestStandardStep ? latestStandardStep.tools : 0
  if (latestStandardStep) {
    const stdGuideBytes = latestStandardStep.bytes.instructions + latestStandardStep.bytes.skills
    if (stdGuideBytes > activeInstrBytes) {
      activeInstrBytes = stdGuideBytes
      activeInstrItems = Math.max(activeInstrItems, 1 + latestStandardStep.skills)
      if (!activeInstrTop.items.length) {
        if (latestStandardStep.bytes.instructions > 0) {
          pushTopK(activeInstrTop, {
            id: 'std-instr',
            label: 'instructions',
            bytes: latestStandardStep.bytes.instructions,
            sortBytes: latestStandardStep.bytes.instructions,
          })
        }
        if (latestStandardStep.bytes.skills > 0) {
          pushTopK(activeInstrTop, {
            id: 'std-skills',
            label: `skills (${latestStandardStep.skills})`,
            bytes: latestStandardStep.bytes.skills,
            sortBytes: latestStandardStep.bytes.skills,
          })
        }
      }
    }
  } else if (reportedSkills?.length && showDetailedNames) {
    for (let sIdx = 0; sIdx < Math.min(reportedSkills.length, 6); sIdx++) {
      const sk = reportedSkills[sIdx]!
      const descBytes = utf8ByteLength(sk.name) + utf8ByteLength(sk.description)
      if (descBytes > 0) {
        activeInstrBytes += descBytes
        activeInstrItems++
        pushTopK(activeInstrTop, {
          id: `skill-${sIdx}`,
          label: escapeSecurityText(sk.name).slice(0, 48),
          bytes: descBytes,
          sortBytes: descBytes,
        })
      }
    }
  }

  const finalizeTopEntries = (buf: TopKBuffer<DeferredAnatomyCandidate>): ContextPanelAnatomyItem[] =>
    buf.items
      .sort((a, b) => b.sortBytes - a.sortBytes)
      .map(cand => {
        const turn = cand.turnId ? turnOf(cand.turnId) : undefined
        const toolRef = cand.rowId ? refForToolRow(cand.rowId) : undefined
        const fileRef =
          showDetailedNames && sessionId && cand.primaryFile
            ? refForFileTarget(cand.primaryFile.key, {
                sessionId,
                reference: cand.primaryFile.relative,
                rootId: cand.primaryFile.rootId,
                ...(cand.primaryFile.hasDiff ? { view: 'changes' as const } : {}),
              })
            : undefined
        return {
          id: cand.id,
          label: cand.label,
          bytes: cand.bytes,
          ...(cand.lines !== undefined ? { lines: cand.lines } : {}),
          ...(cand.status ? { status: cand.status } : {}),
          ...(turn ? { turn } : {}),
          ...(toolRef ? { toolRef } : {}),
          ...(fileRef ? { fileRef } : {}),
        }
      })

  const prefixReasoningEntries = activeReasoningBytes > 0 || hasUnsettledAssistantTail ? finalizeTopEntries(activeReasoningTop) : []
  const prefixAssistantEntries = activeAssistantBytes > 0 || hasUnsettledAssistantTail ? finalizeTopEntries(activeAssistantTop) : []
  const tailTurnNo = userTurnCount > 0 ? userTurnCount + earlierTurnsOffset : undefined
  const tailTurnRef = hasUnsettledAssistantTail && tailTurnIdForFast ? turnOf(tailTurnIdForFast) : undefined
  const tailEntryLabel = tailTurnNo !== undefined ? `#${tailTurnNo} · #${assistantStepCount}` : `#${assistantStepCount}`

  const nonTailCategories: ContextPanelAnatomyCategory[] = []
  if (activeToolOutBytes > 0) {
    nonTailCategories.push({
      id: 'toolOutputs',
      bytes: activeToolOutBytes,
      items: activeToolOutItems,
      ...(activeNoiseBytes > 0 ? { noiseBytes: activeNoiseBytes } : {}),
      entries: finalizeTopEntries(activeToolTop),
    })
  }
  if (schemaBytes > 0) {
    nonTailCategories.push({
      id: 'toolSchemas',
      bytes: schemaBytes,
      items: Math.max(1, schemaCount),
      entries: [
        {
          id: 'std-schemas',
          label: `${Math.max(1, schemaCount)} tools`,
          bytes: schemaBytes,
        },
      ],
    })
  }
  if (activeUserBytes > 0) {
    nonTailCategories.push({
      id: 'userAndRefs',
      bytes: activeUserBytes,
      items: activeUserItems,
      entries: finalizeTopEntries(activeUserTop),
    })
  }
  if (activeInstrBytes > 0) {
    nonTailCategories.push({
      id: 'instructionsAndSkills',
      bytes: activeInstrBytes,
      items: activeUserItems >= 0 ? Math.max(1, activeInstrItems) : 1,
      entries: finalizeTopEntries(activeInstrTop),
    })
  }
  const nonTailBytes = nonTailCategories.reduce((acc, cat) => acc + cat.bytes, 0)

  const rawCategories: ContextPanelAnatomyCategory[] = [...nonTailCategories]
  if (activeReasoningBytes > 0) {
    const entries =
      tailPayloadForFast && tailPayloadForFast.reasoningBytes > 0
        ? [
            ...prefixReasoningEntries,
            {
              id: `reason-${assistantStepCount}`,
              label: tailEntryLabel,
              bytes: tailPayloadForFast.reasoningBytes,
              ...(tailPayloadForFast.reasoningLines > 0 ? { lines: tailPayloadForFast.reasoningLines } : {}),
              ...(tailTurnRef ? { turn: tailTurnRef } : {}),
            },
          ]
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, ANATOMY_ITEM_LIMIT)
        : prefixReasoningEntries
    rawCategories.push({
      id: 'reasoning',
      bytes: activeReasoningBytes,
      items: activeReasoningItems,
      entries,
    })
  }
  if (activeAssistantBytes > 0) {
    const entries =
      tailPayloadForFast && tailPayloadForFast.textBytes > 0
        ? [
            ...prefixAssistantEntries,
            {
              id: `asst-${assistantStepCount}`,
              label: tailEntryLabel,
              bytes: tailPayloadForFast.textBytes,
              ...(tailPayloadForFast.textLines > 0 ? { lines: tailPayloadForFast.textLines } : {}),
              ...(tailTurnRef ? { turn: tailTurnRef } : {}),
            },
          ]
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, ANATOMY_ITEM_LIMIT)
        : prefixAssistantEntries
    rawCategories.push({
      id: 'assistant',
      bytes: activeAssistantBytes,
      items: activeAssistantItems,
      entries,
    })
  }

  const tailFastState: AssistantTailFastState | undefined =
    hasUnsettledAssistantTail && tailPayloadForFast
      ? {
          stepNo: assistantStepCount,
          turnNo: tailTurnNo,
          turn: tailTurnRef,
          activeFromTurn,
          activeNoiseBytes,
          hasStepsOrMessages: messages.length > 0 || steps.length > 0,
          nonTailCategories,
          nonTailBytes,
          prefixAssistantBytes: activeAssistantBytes - tailPayloadForFast.textBytes,
          prefixAssistantItems: activeAssistantItems - (tailPayloadForFast.textBytes > 0 ? 1 : 0),
          prefixAssistantEntries,
          prefixReasoningBytes: activeReasoningBytes - tailPayloadForFast.reasoningBytes,
          prefixReasoningItems: activeReasoningItems - (tailPayloadForFast.reasoningBytes > 0 ? 1 : 0),
          prefixReasoningEntries,
        }
      : undefined

  const totalActiveBytes = rawCategories.reduce((acc, cat) => acc + cat.bytes, 0)
  if (totalActiveBytes > 0 && (messages.length > 0 || steps.length > 0)) {
    anatomy = {
      ...(activeFromTurn !== undefined ? { activeFromTurn } : {}),
      totalBytes: totalActiveBytes,
      noiseBytes: activeNoiseBytes,
      categories: rawCategories.sort((a, b) => b.bytes - a.bytes),
    }
  }

  // 10. Finalize Agent Behavior & Signal Acquisition Diagnostics (`diagnostics`)
  let diagnostics: ContextPanelDiagnostics | undefined
  if (
    messages.length > 0
    && (execSettledCalls > 0
      || totalReadOps > 0
      || totalWriteOps > 0
      || totalSearchOps > 0
      || totalActiveBytes > 0
      || (projectedWindowSteps?.length ?? 0) > 1
      || steps.length > 1)
  ) {
    const repeatedCandidates = [...trueFileStats.values()].filter(item => item.redundantReads > 0)
    const repeatedMerged = showDetailedNames
      ? repeatedCandidates
      : [
          ...repeatedCandidates
            .reduce((map, item) => {
              const prev = map.get(item.displayPath)
              if (prev) {
                prev.reads += item.reads
                prev.redundantReads += item.redundantReads
                prev.latestRowId = item.latestRowId
              } else {
                map.set(item.displayPath, { ...item })
              }
              return map
            }, new Map<string, (typeof repeatedCandidates)[number]>())
            .values(),
        ]
    const repeatedFiles: ContextPanelRepeatedFile[] = repeatedMerged
      .sort((a, b) => b.redundantReads - a.redundantReads || b.reads - a.reads)
      .slice(0, REPEATED_FILE_LIMIT)
      .map(item => {
        const fileRef =
          showDetailedNames && sessionId && item.fileKey && item.rootId && item.relative
            ? refForFileTarget(item.fileKey, {
                sessionId,
                reference: item.relative,
                rootId: item.rootId,
                ...(item.hasDiff ? { view: 'changes' as const } : {}),
              })
            : undefined
        return {
          path: item.displayPath,
          reads: item.reads,
          redundantReads: item.redundantReads,
          ...(fileRef ? { fileRef } : {}),
          ...(item.latestRowId ? { toolRef: refForToolRow(item.latestRowId) } : {}),
        }
      })

    const cacheHitRatio = vitals?.tokens?.cacheHitRatio
    const reasoningOutputRatio =
      vitals?.tokens?.reasoningTokens !== undefined && vitals.tokens.outputTokens > 0
        ? Math.min(1, vitals.tokens.reasoningTokens / vitals.tokens.outputTokens)
        : undefined

    diagnostics = {
      acquisition: {
        filesRead: trueFilesRead.size,
        filesModified: trueFilesModified.size,
        readCalls: totalReadOps,
        writeCalls: totalWriteOps,
        searchCalls: totalSearchOps,
        redundantReads: totalRedundantReads,
        repeatedFiles,
        failedLookups,
        ...(failedLookupRowId ? { failedLookupRef: refForToolRow(failedLookupRowId) } : {}),
      },
      execution: {
        settledCalls: execSettledCalls,
        succeededCalls: execSucceededCalls,
        failedCalls: execFailedCalls,
        maxFailureStreak,
        recoveredStreaks,
        ...(lastCallFailed && lastFailedRowId ? { unresolvedFailure: true as const, unresolvedRef: refForToolRow(lastFailedRowId) } : {}),
        ...(maxStreakRowId ? { streakRef: refForToolRow(maxStreakRowId) } : {}),
        slowCalls: execSlowCalls,
        longestCallMs: execLongestMs,
        ...(execSlowestRowId ? { slowestRef: refForToolRow(execSlowestRowId) } : {}),
      },
      hygiene: {
        ...(activeFromTurn !== undefined ? { activeFromTurn } : {}),
        activeBytes: totalActiveBytes,
        noiseBytes: activeNoiseBytes,
        largestToolBytes,
        ...(largestToolLines !== undefined ? { largestToolLines } : {}),
        ...(largestToolLabel ? { largestToolLabel } : {}),
        ...(largestToolRowId ? { largestToolRef: refForToolRow(largestToolRowId) } : {}),
        ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
        ...(reasoningOutputRatio !== undefined ? { reasoningOutputRatio } : {}),
        ...(largestSpikeSeq !== undefined ? { largestSpikeSeq } : {}),
        ...(largestSpikeTokens !== undefined ? { largestSpikeTokens } : {}),
        ...(largestSpikeTurn ? { largestSpikeTurn } : {}),
      },
    }
  }

  // 11. Finalize Chronological Execution Phase Ribbon (`timelineRibbon`)
  let timelineRibbon: ContextPanelPhaseSlice[] | undefined
  if (rawRibbonSlices.length >= 2) {
    let working = rawRibbonSlices
    if (working.length > RIBBON_SLICE_LIMIT) {
      // Coalesce into RIBBON_SLICE_LIMIT proportional buckets preserving failed slices
      const bucketSize = Math.ceil(working.length / RIBBON_SLICE_LIMIT)
      const coalesced: typeof rawRibbonSlices = []
      for (let i = 0; i < working.length; i += bucketSize) {
        const chunk = working.slice(i, i + bucketSize)
        const totalMs = chunk.reduce((acc, s) => acc + s.durationMs, 0)
        const failedSlice = chunk.find(s => s.kind === 'failed')
        const dominant = failedSlice ?? chunk.reduce((best, cur) => (cur.durationMs > best.durationMs ? cur : best), chunk[0]!)
        coalesced.push({
          kind: dominant.kind,
          durationMs: totalMs,
          ...(dominant.label ? { label: dominant.label } : {}),
          ...(dominant.turnId ? { turnId: dominant.turnId } : {}),
          ...(dominant.rowId ? { rowId: dominant.rowId } : {}),
        })
      }
      working = coalesced
    }
    const ribbonTotalMs = working.reduce((acc, s) => acc + s.durationMs, 0)
    if (ribbonTotalMs > 0) {
      timelineRibbon = working.map(slice => {
        const turn = slice.turnId ? turnOf(slice.turnId) : undefined
        return {
          kind: slice.kind,
          durationMs: slice.durationMs,
          share: slice.durationMs / ribbonTotalMs,
          ...(slice.label ? { label: slice.label } : {}),
          ...(turn ? { turn } : {}),
          ...(slice.rowId ? { toolRef: refForToolRow(slice.rowId) } : {}),
        }
      })
    }
  }

  return {
    ...(projectedWindowSteps?.length ? { windowSteps: projectedWindowSteps } : {}),
    ...(toolDetails?.length ? { toolDetails } : {}),
    ...(commands ? { commands } : {}),
    ...(files ? { files } : {}),
    ...(subagents?.length ? { subagents } : {}),
    ...(vitals ? { vitals } : {}),
    ...(diagnostics ? { diagnostics } : {}),
    ...(anatomy ? { anatomy } : {}),
    ...(timelineRibbon?.length ? { timelineRibbon } : {}),
    ...(holdsOlder({ history }) ? { loadingOlder: true as const } : {}),
    ...(tailFastState ? { tailFastState } : {}),
  }
}
