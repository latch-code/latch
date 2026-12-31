import {
  addHistoryUsage,
  earlierFacts,
  escapeSecurityText,
  holdsOlder,
  isFileMention,
  type ContextPanelCommandProgram,
  type ContextPanelCommandRun,
  type ContextPanelCommands,
  type ContextPanelEvent,
  type ContextPanelFileEntry,
  type ContextPanelFiles,
  type ContextPanelStep,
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

function previewCommandLine(commandText: string | undefined): string | undefined {
  if (!commandText) return undefined
  const redacted = commandText
    .replace(/(--(?:token|api[-_]?key|secret|password|auth)(?:=|\s+))\S+/giu, '$1•••')
    .replace(/\b(Bearer\s+)\S+/giu, '$1•••')
    .replace(/\b(?:lmg1|lbt1|lst1)\.[A-Za-z0-9_-]+/gu, '•••')
  const collapsed = escapeSecurityText(redacted.replace(/\s+/gu, ' ').trim())
  if (!collapsed) return undefined
  return collapsed.length > 140 ? `${collapsed.slice(0, 139)}…` : collapsed
}

const diffCountCache = new WeakMap<FileDiff, { oldText: string | undefined; newText: string; added: number; removed: number }>()

function countLinesFast(text: string | undefined): number {
  if (!text) return 0
  let count = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++
  if (text.charCodeAt(text.length - 1) !== 10) count++
  return count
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
  }
  cachedFolderInput = { folders: rawFolders, cwd: rawCwd, env }
  return env
}

function resolveProjectFile(
  candidate: unknown,
  env: ReturnType<typeof normalizedFolders>,
  preferredFolder?: NormalizedFolder,
): { rootId: string; relative: string; ext?: string } | undefined {
  if (typeof candidate !== 'string') return undefined
  const trimmed = candidate.trim()
  if (!trimmed || !env.folders.length) return undefined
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
  if (!full || isSecretUncoveredPath(full)) return undefined
  const root = env.sorted.find(folder =>
    folder.path === '/' ? full.startsWith('/') && full.length > 1 : full.startsWith(`${folder.path}/`),
  )
  if (!root) return undefined
  const relative = root.path === '/' ? full.slice(1) : full.slice(root.path.length + 1)
  if (!isFileMention({ root: root.id, path: relative }) || isSecretUncoveredPath(relative)) return undefined
  const fileName = relative.split('/').at(-1) ?? relative
  const dot = fileName.lastIndexOf('.')
  const rawExt = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : undefined
  const ext = rawExt && SAFE_EXTENSIONS.has(rawExt) ? rawExt : undefined
  return { rootId: root.id, relative, ...(ext ? { ext } : {}) }
}

interface ResolvedDiffEntry {
  added: number
  removed: number
  resolved: { rootId: string; relative: string; ext?: string } | undefined
}

interface ResolvedCandidateEntry {
  op: 'read' | 'write' | 'search'
  resolved: { rootId: string; relative: string; ext?: string } | undefined
}

interface ParsedToolRow {
  input: string | undefined
  title: string | undefined
  locations: readonly string[] | undefined
  actions: NonNullable<Message['tool']>['actions']
  cmdText: string | undefined
  cmdPreview: string | undefined
  programs: readonly string[]
  preferredFolderId: string | undefined
  candidates: ReadonlyArray<{ path: string; op: 'read' | 'write' | 'search' }>
  resolvedEnvKey?: string
  resolvedDiffsRef?: readonly FileDiff[]
  resolvedDiffs?: readonly ResolvedDiffEntry[]
  resolvedCandidates?: readonly ResolvedCandidateEntry[]
}

const parsedToolRowCache = new WeakMap<Message, ParsedToolRow>()

function getParsedToolRow(message: Message): ParsedToolRow {
  const input = message.tool?.input
  const title = message.tool?.title
  const locations = message.tool?.locations
  const actions = message.tool?.actions
  const cached = parsedToolRowCache.get(message)
  if (cached && cached.input === input && cached.title === title && cached.locations === locations && cached.actions === actions) {
    return cached
  }
  const kind = safeToolKind(message)
  const cmdText = kind === 'execute' ? extractCommandText(message) : undefined
  const programs = kind === 'execute' ? extractPrograms(cmdText) : []
  const cmdPreview = cmdText ? previewCommandLine(cmdText) : undefined

  let preferredFolderId: string | undefined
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
    input,
    title,
    locations,
    actions,
    cmdText,
    cmdPreview,
    programs,
    preferredFolderId,
    candidates,
  }
  parsedToolRowCache.set(message, entry)
  return entry
}

function mergedIntervalDuration(intervals: Array<[number, number]>): number {
  if (!intervals.length) return 0
  const sorted = intervals.toSorted((a, b) => a[0] - b[0] || a[1] - b[1])
  let total = 0
  let [curStart, curEnd] = sorted[0]!
  for (let i = 1; i < sorted.length; i++) {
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

export function projectRichSessionActivity(opts: ActivityProjectionOptions): {
  windowSteps?: ContextPanelWindowStep[]
  toolDetails?: ContextPanelToolDetail[]
  commands?: ContextPanelCommands
  files?: ContextPanelFiles
  subagents?: ContextPanelSubagent[]
  vitals?: ContextPanelVitals
  loadingOlder?: true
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
    writes: number
    searches: number
    addedLines: number
    removedLines: number
    latestTurnId?: string
    latestRowId?: string
  }
  const fileMap = new Map<string, FileAccumulator>()
  let totalReadOps = 0
  let totalWriteOps = 0
  let totalSearchOps = 0
  let totalImageCount = 0
  let totalAddedLines = 0
  let totalRemovedLines = 0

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

  for (const message of messages) {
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
      continue
    }

    if (message.role === 'assistant') {
      assistantStepCount++
      const rMs = parseDuration(message.reasoningMs)
      if (rMs !== undefined && rMs > 0) {
        totalReasoningMs += rMs
        hasReasoningMs = true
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
    const kind = safeToolKind(message)
    const rawToolName = message.toolName?.trim()
    const detailName =
      showDetailedNames && !standard && rawToolName && KNOWN_HARNESS_TOOLS.has(rawToolName.toLowerCase())
        ? rawToolName
        : baseToolGroup(message)
    const timing = cachedToolTiming(message)
    const { state, failed, roundedMs: measuredMs, interval } = timing
    if (interval) toolIntervals.push(interval)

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

    const parsedRow = getParsedToolRow(message)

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
    const diffs = appliedDiffs(message)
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

    if (parsedRow.resolvedDiffs?.length) {
      for (const { added, removed, resolved } of parsedRow.resolvedDiffs) {
        totalWriteOps++
        totalAddedLines += added
        totalRemovedLines += removed
        if (showDetailedNames && resolved) {
          const key = `${resolved.rootId}\n${resolved.relative}`
          const acc = fileMap.get(key) ?? {
            key,
            path: resolved.relative,
            ...(resolved.ext ? { ext: resolved.ext } : {}),
            rootId: resolved.rootId,
            relative: resolved.relative,
            hasDiff: true,
            reads: 0,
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
        if (showDetailedNames && resolved) {
          const key = `${resolved.rootId}\n${resolved.relative}`
          const acc = fileMap.get(key) ?? {
            key,
            path: resolved.relative,
            ...(resolved.ext ? { ext: resolved.ext } : {}),
            rootId: resolved.rootId,
            relative: resolved.relative,
            hasDiff: false,
            reads: 0,
            writes: 0,
            searches: 0,
            addedLines: 0,
            removedLines: 0,
          }
          if (item.op === 'read') acc.reads++
          else if (item.op === 'write') acc.writes++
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
            writes: 0,
            searches: 0,
            addedLines: 0,
            removedLines: 0,
          }
          if (item.op === 'read') acc.reads++
          else if (item.op === 'write') acc.writes++
          else acc.searches++
          acc.latestTurnId = currentTurnId
          acc.latestRowId = message.id
          fileMap.set(extKey, acc)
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

  return {
    ...(projectedWindowSteps?.length ? { windowSteps: projectedWindowSteps } : {}),
    ...(toolDetails?.length ? { toolDetails } : {}),
    ...(commands ? { commands } : {}),
    ...(files ? { files } : {}),
    ...(subagents?.length ? { subagents } : {}),
    ...(vitals ? { vitals } : {}),
    ...(holdsOlder({ history }) ? { loadingOlder: true as const } : {}),
  }
}
