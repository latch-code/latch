/**
 * pi's own RPC mode (`pi --mode rpc`): JSONL commands with an `id`, a `response` for each, and session events with none.
 * The runtime keeps speaking ACP; this wire answers its methods with pi's commands and turns pi's events into ACP
 * session updates, so pi runs without an adapter and every check of the runtime applies to it unchanged.
 */
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import {
  boundSessionSkills,
  readSessionSkills,
  type HarnessPluginReport,
  type SessionCommandScope,
  type SessionSkill,
} from '@latch-code/protocol'
import { clip, clipOutput, truncateUnits } from '../mapping.ts'
import {
  LatchError,
  availableCommand,
  type AvailableCommand,
  CONTEXT_STEP_UPDATE,
  FORK_METHOD,
  RPC,
  RpcError,
  SESSION_MOVED_UPDATE,
  SESSION_SKILLS_UPDATE,
  SET_TITLE_METHOD,
  STEER_METHOD,
  type TurnTokens,
} from '../protocol.ts'
import { AgentProcess, ConnectionClosed, ConnectionStopping, isRecord, RequestTimeout, type ExitInfo, type SpawnSpec } from './process.ts'
import { exportTarget, NATIVE_COMMANDS, nativeCommand, piCommandScope, type NativeCommand } from './pi-commands.ts'
import { GATE_COMMAND, GATE_LEVELS, GATE_MARK, GATE_START, writeGate } from './pi-gate.ts'
import { piPlugins } from './pi-plugins.ts'
import { customContent, piNotices } from './pi-said.ts'
import { privateQuestion } from '../questions.ts'
import { deletePiForkFile, deletePiSessionFile, readPiHeader } from '../pi-store.ts'
import { PI_GATEWAY_PROVIDER } from '../profiles/pi-gateway.ts'
import { ForkRefused, saysOfTurn, type AgentWire, type PromptContext, type WireHandlers } from './types.ts'

/** The oldest pi this wire works with: its turns end on `agent_settled`, `message_update` carries deltas and a stop clears the queue. */
const PI_MINIMUM = '0.84.4'
/** Appended to the definition's arguments: the protocol this wire speaks. */
export const PI_RPC_ARGS: readonly string[] = ['--mode', 'rpc']
/** Arguments that would change the protocol, the session it runs or make pi exit, which this wire decides. */
const RESERVED = new Set([
  '--mode',
  '--print',
  '-p',
  '--session',
  '--session-id',
  '--no-session',
  '--continue',
  '-c',
  '--resume',
  '-r',
  '--fork',
  '--export',
  '--list-models',
  '--help',
  '-h',
  '--version',
  '-v',
])
const MODEL = 'model'
const THOUGHT_LEVEL = 'thought_level'
const MODE = 'mode'
/** The gate's levels as the mode option names them; the menu titles them by the profile's tiers. */
const LEVEL_TITLES: Readonly<Record<string, string>> = { plan: '只看不改', ask: '先问你', rule: '直接改文件', never: '不再询问' }
/** A person's message that would run the gate's command: only this wire sends it. */
const GATE_INPUT = new RegExp(`^\\s*/${GATE_COMMAND}(?::[^\\s]+)?(?:\\s|$)`, 'u')
const MAX_MODELS = 500
/** Usage and state are read after each turn; a slow answer leaves them unknown rather than holding the turn open. */
const STATS_TIMEOUT_MS = 2_000
/** A run an extension's command sends begins a moment after pi has answered the command. */
const HANDLED_GRACE_MS = 50
/** How long pi may take to end a run Latch did not take, or to go back to the session it left. */
const LEAVE_TIMEOUT_MS = 10_000
/** How long a prompt waits for a run an extension began just before it. */
const MEETING_RUN_MS = 120_000
/** What `SESSION_MOVED_UPDATE` carries at most. */
const SESSION_ID_MAX = 512
const CONFIRM_OPTIONS = [
  { optionId: 'yes', name: '允许', kind: 'allow_once' },
  { optionId: 'no', name: '拒绝', kind: 'reject_once' },
]
/** pi's levels have no names of their own beyond their IDs; these are the words the composer uses for thinking. */
const LEVEL_NAMES: Readonly<Record<string, string>> = {
  off: '不思考',
  minimal: '最少',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
}
/** Dialogs a pi extension opens that need an answer; the rest of its interface asks nothing. */
const DIALOGS = new Set(['select', 'input', 'editor'])
/** How long before pi gives up on a dialog its card goes: an answer given at the last moment still has to reach pi. */
const DIALOG_MARGIN_MS = 250
/** What of an input's `placeholder` the question shows. */
const PLACEHOLDER_LIMIT = 200
/** pi refuses a prompt while a run goes on, such as one an extension began a moment before. */
const BUSY = /already processing/iu
/** What a run does. A run Latch did not take says nothing more, and moves none of what the wire knows of a turn. */
const RUN_EVENTS = new Set([
  'agent_start',
  'agent_end',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'auto_retry_start',
  'summarization_retry_scheduled',
])

const text = z.string()
const count = z.number().nonnegative().finite()
const model = z.object({
  provider: text.min(1).max(256),
  id: text.min(1).max(512),
  name: text.max(1000).optional().catch(undefined),
  contextWindow: count.optional().catch(undefined),
})
type PiModel = z.infer<typeof model>
const state = z.object({
  sessionFile: text.optional().catch(undefined),
  sessionName: text.optional().catch(undefined),
  model: model.nullish().catch(undefined),
  thinkingLevel: text.max(64).optional().catch(undefined),
  isStreaming: z.boolean().optional().catch(undefined),
  isCompacting: z.boolean().optional().catch(undefined),
})
type PiState = z.infer<typeof state>
const models = z.object({ models: z.array(z.unknown()) })
const levels = z.object({ levels: z.array(text.max(64)).max(32) })
const disposition = z.object({ disposition: text.optional() }).nullish().catch(undefined)
const stats = z.object({
  tokens: z
    .object({ input: count, output: count, cacheRead: count.optional().catch(undefined), cacheWrite: count.optional().catch(undefined) })
    .optional()
    .catch(undefined),
  cost: count.optional().catch(undefined),
  contextUsage: z.object({ tokens: count.nullish(), contextWindow: count.nullish() }).nullish().catch(undefined),
})
const promptParams = z.object({
  sessionId: text,
  prompt: z.array(z.object({ type: text, text: text.optional(), data: text.optional(), mimeType: text.optional() })),
})
const optionParams = z.object({ sessionId: text, configId: text, value: text.max(1024) })
/** Both RPC commands accept the same message and image fields (including an image without a caption). */
function piInput(blocks: z.infer<typeof promptParams>['prompt']) {
  const texts: string[] = []
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = []
  for (const block of blocks) {
    if (block.type === 'text' && block.text !== undefined) texts.push(block.text)
    else if (block.type === 'image' && block.data && block.mimeType)
      images.push({ type: 'image', data: block.data, mimeType: block.mimeType })
    else throw new RpcError(RPC.invalidParams, `pi takes no ${clip(block.type, 64)} content`)
  }
  // The gate's level is the person's to choose in Latch, which sends its command itself.
  if (texts.some(text => GATE_INPUT.test(text))) throw new RpcError(RPC.invalidParams, `/${GATE_COMMAND} is Latch's own command`)
  return { message: texts.join('\n\n'), ...(images.length ? { images } : {}) }
}

const sessionParams = z.object({ sessionId: text.optional(), mcpServers: z.array(z.unknown()).optional() })
const deleteParams = z.object({ sessionId: text })
const titleParams = z.object({ sessionId: text, title: text.min(1) })
const forkParams = z.object({ sessionId: text, before: text, mcpServers: z.array(z.unknown()).optional() })
const entry = z.object({
  type: text,
  id: text,
  parentId: text.nullable(),
  timestamp: text,
  message: z.object({ role: text.optional() }).optional().catch(undefined),
})
type Entry = z.infer<typeof entry>
const listing = z.object({ entries: z.array(z.unknown()), leafId: text.nullable() })
/** Entries that are not part of what the model sees: settings, labels, usage and an extension's own data. */
const OUTSIDE_CONTEXT = new Set(['model_change', 'thinking_level_change', 'label', 'session_info', 'custom', 'usage'])
const isSystemMessage = (item: Entry): boolean => item.type === 'message' && item.message?.role === 'system'

/**
 * How to fork pi's record (`get_entries`) so that the new session holds what pi wrote before `before`, the time the
 * source's next turn began: `fork` before the first user message written since then on the branch pi is on, or, when
 * there is none, `clone` of the whole branch. `keep` is the entry the new session must end at. Or why it cannot.
 */
/**
 * Whether Latch stops a retry pi is about to make. Through the gateway every model error comes after the gateway's own
 * tries, and pi's agent-level retry, which goes by the error's words and not `x-should-retry`, cannot be limited per
 * launch: `retry.maxRetries` lives only in pi's settings files, and `set_auto_retry` writes the person's global
 * settings. `abort_retry` stops this one and saves nothing. A full queue at the Host heals in a moment and is left to pi.
 */
export function stopsRetry(routed: boolean, errorMessage: unknown): boolean {
  return routed && !(typeof errorMessage === 'string' && errorMessage.includes('gateway-busy'))
}

export function forkPlan(data: unknown, before: string): { command: Record<string, unknown>; keep: string } | string {
  const cut = Date.parse(before)
  const read = listing.safeParse(data)
  if (!Number.isFinite(cut) || !read.success) return '它的会话记录读不懂'
  const byId = new Map<string, Entry>()
  for (const raw of read.data.entries) {
    const parsed = entry.safeParse(raw)
    if (!parsed.success || byId.has(parsed.data.id)) return '它的会话记录读不懂'
    byId.set(parsed.data.id, parsed.data)
  }
  // Only the branch pi is on is what the model saw; other branches of its tree stay out.
  const branch: Entry[] = []
  for (let id = read.data.leafId; id !== null;) {
    const found = byId.get(id)
    if (!found || branch.length >= byId.size) return '它的会话记录不完整'
    branch.push(found)
    id = found.parentId
  }
  branch.reverse()
  const time = (item: Entry) => Date.parse(item.timestamp)
  if (branch.some(item => !Number.isFinite(time(item)))) return '它的会话记录缺少时间'
  const next = branch.findIndex(item => item.type === 'message' && item.message?.role === 'user' && time(item) >= cut)
  const kept = next < 0 ? branch : branch.slice(0, next)
  if (!kept.length) return '找不到来源会话在这一轮之前的记录'
  // pi 1.x may write a `role: 'system'` message (e.g. on a model switch) immediately before the next user prompt.
  let contentEnd = kept.length
  while (contentEnd > 0 && (OUTSIDE_CONTEXT.has(kept[contentEnd - 1]!.type) || isSystemMessage(kept[contentEnd - 1]!))) contentEnd--
  if (contentEnd === 0 && kept.some(item => isSystemMessage(item) && time(item) > cut)) return '找不到来源会话在这一轮之前的记录'
  // A later turn that wrote no message of its own, such as a /compact, would otherwise come along.
  if (kept.slice(0, contentEnd).some(item => !OUTSIDE_CONTEXT.has(item.type) && time(item) > cut))
    return '它的记录在这一轮之后还有别的内容，例如压缩'
  return { command: next < 0 ? { type: 'clone' } : { type: 'fork', entryId: branch[next]!.id }, keep: kept.at(-1)!.id }
}

/** pi's entries after `keep` in the new session: none, or only ones outside what the model sees. */
function endsAt(data: unknown, keep: string): boolean {
  const read = listing.safeParse(data)
  if (!read.success) return false
  const added = read.data.entries.map(raw => entry.safeParse(raw))
  return (
    added.every(item => item.success && OUTSIDE_CONTEXT.has(item.data.type))
    && (read.data.leafId === keep || added.some(item => item.success && item.data.id === read.data.leafId))
  )
}

/** Whether pi's session holds anything its model sees from before `began`; one that cannot be read counts as holding it. */
function carriesHistory(data: unknown, began: number): boolean {
  const read = listing.safeParse(data)
  if (!read.success) return true
  return read.data.entries.some(raw => {
    const item = entry.safeParse(raw).data
    return !item || (!OUTSIDE_CONTEXT.has(item.type) && !isSystemMessage(item) && !(Date.parse(item.timestamp) >= began))
  })
}

interface Pending {
  resolve(data: unknown): void
  reject(error: Error): void
  cleanup(): void
}

/** The prompt being run: answered once pi has settled it. */
interface Turn {
  resolve(result: unknown): void
  reject(error: Error): void
  cancelled: boolean
  /** A run an extension began, which no prompt opened. */
  own?: true
  /** A prompt that may be an extension's command, whose own runs come before pi answers it. */
  command?: true
  /** pi has taken the prompt, or the run is its own: what it runs from here on is this turn's. */
  accepted: boolean
  /** A turn that is a `/compact`; `reported` once pi has shown its compaction, which then says how it went. */
  compaction?: { reported: boolean }
  /** A handled extension command that started compaction without streaming; settle once compaction finishes if idle. */
  handledCompacting?: boolean
  /** True once a compaction completed during this turn. */
  compacted?: boolean
  /** Whether the turn's initial user message has already appeared; later user messages are delivered steers. */
  seenUser: boolean
  steers: PiSteer[]
  /** How pi ended the last reply of the turn, and what it said when that was an error. */
  stopReason?: string
  errorMessage?: string
  retryFailure?: string
  /** Why Latch did not have pi run the command, in its own words. */
  refusal?: LatchError
}

/** A prompt that waits for a run Latch did not take to end; its own turn has not begun. */
interface Waiting {
  cancelled: boolean
  wake(): void
}

interface PiSteer {
  message: string
  result?: 'consumed' | 'not-delivered'
  report?: PromptContext['steerDelivery']
}

/** pi returns text, not IDs. Match only the first outstanding copy of those exact words in this turn. */
function noteSteer(turn: Turn, words: string, result: NonNullable<PiSteer['result']>): void {
  const steer = turn.steers.find(item => !item.result && item.message === words)
  if (!steer) return
  steer.result = result
  steer.report?.(result)
  delete steer.report
}

/** The reply pi is writing, and whether its text and thinking arrived in pieces or only at its end. */
interface Reply {
  id: string
  /** Which of its parts is written, and the content block it is at. */
  part: number
  block?: { type: unknown; index: unknown }
  text: boolean
  thinking: boolean
  startedAt: number
}

/** One answer of pi's, or a refusal that says pi did not answer as its RPC mode does. */
function readAs<T>(schema: z.ZodType<T>, data: unknown, command: string): T {
  const parsed = schema.safeParse(data)
  if (!parsed.success) throw new RpcError(RPC.internal, `pi answered ${command} in a shape Latch does not read`)
  return parsed.data
}

/** What pi's tools report, as text: the edit tool's diff, the output a command printed, or the result's own text. */
function resultText(result: unknown): string {
  if (!isRecord(result)) return typeof result === 'string' ? result : ''
  const details = isRecord(result.details) ? result.details : {}
  if (typeof details.diff === 'string' && details.diff.trim()) return details.diff
  const content = Array.isArray(result.content) ? result.content : []
  return content.flatMap(item => (isRecord(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : [])).join('')
}

function resultWithoutFiles(result: unknown): string | undefined {
  if (!isRecord(result) || !isRecord(result.details) || typeof result.details.diff !== 'string' || !result.details.diff.trim())
    return undefined
  // resultText chose only the declared diff. Do not substitute unclassified content as a supposedly safe summary.
  return ''
}

const TOOL_KINDS: Readonly<Record<string, string>> = {
  read: 'read',
  edit: 'edit',
  write: 'edit',
  bash: 'execute',
  grep: 'search',
  find: 'search',
  ls: 'search',
}

const gateAskShape = z.object({
  [GATE_MARK]: z.literal(1),
  toolCallId: text.min(1).max(256),
  toolName: text.min(1).max(256),
  input: z.unknown().optional(),
})

/** A confirmation the gate sent about a call, or undefined for one from another extension. */
function gateAsk(message: unknown): z.infer<typeof gateAskShape> | undefined {
  if (typeof message !== 'string' || !message.startsWith('{')) return undefined
  try {
    const parsed = gateAskShape.safeParse(JSON.parse(message))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** A call named the way pi's own tools are: the tool, then what it was given. */
function toolTitle(tool: string, args: unknown): string {
  const input = isRecord(args) ? args : {}
  const subject = [input.command, input.path, input.pattern].find(value => typeof value === 'string' && value.trim())
  return clip(typeof subject === 'string' ? `${tool} ${subject}` : tool, 500)
}

function blocksText(content: unknown, type: 'text' | 'thinking'): string {
  if (!Array.isArray(content)) return ''
  const field = type === 'text' ? 'text' : 'thinking'
  return content
    .flatMap(item => (isRecord(item) && item.type === type && typeof item[field] === 'string' ? [item[field] as string] : []))
    .join('')
}

function userMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap(item => (isRecord(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : [])).join('\n\n')
}

/** Whether something exists at `path` (including symlinks or unreadable entries), without following a symlink. */
function pathPresent(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    return !(isRecord(error) && error.code === 'ENOENT')
  }
}

const sameModel = (left: PiModel, right: PiModel): boolean => left.provider === right.provider && left.id === right.id

/** A folder as its real path, which pi writes into a session's header; as written when it cannot be resolved. */
function realCwd(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** `pi --mode rpc` after the definition's arguments; refused when they set what this wire must. */
export function piArgs(args: readonly string[]): string[] {
  const reserved = args.find(arg => RESERVED.has(arg.split('=')[0]!))
  if (reserved !== undefined) throw new Error(`参数 ${clip(reserved, 64)} 由 Latch 设置，不能写在 pi 的定义里`)
  return [...args, ...PI_RPC_ARGS]
}

export class PiWire implements AgentWire {
  readonly exited: Promise<ExitInfo>
  readonly idleCommands = new Set(NATIVE_COMMANDS.map(command => command.name))
  readonly commandsWithoutContext = new Set(NATIVE_COMMANDS.map(command => command.name))
  /** pi's steer expands skills and prompt templates; it refuses an extension's command. */
  readonly steerCommands = new Set<string>()
  private commands: Array<AvailableCommand & { scope?: SessionCommandScope }> = [...NATIVE_COMMANDS]
  private skills?: SessionSkill[]
  private skillsTruncated?: true
  private pluginReport?: HarnessPluginReport
  private readonly redact: SpawnSpec['redact']
  readonly forks = true
  readonly renames = true
  private readonly process: AgentProcess
  private nextId = 0
  private readonly pending = new Map<string, Pending>()
  /** The session file pi runs, which is the session's ID on this wire: pi resumes a session from its file. */
  private sessionId?: string
  /** pi may be on another session's file, or a copy of it that is not the fork asked for: Latch's must not go on there. */
  private foreign = false
  private turn?: Turn
  private waiting?: Waiting
  /** pi goes on with a run Latch did not take, which it was told to stop: nothing of it is shown and nothing it asks answered. */
  private refused = false
  private refusal?: NodeJS.Timeout
  /** A turn has ended and its last reads are not in yet. */
  private settling = false
  /**
   * A run that began while a turn ended, or before pi answered a prompt that cannot have begun it: kept from its first
   * record until it is known whose it is. An extension that goes on by itself starts right behind every turn.
   */
  private early?: Array<Record<string, unknown>>
  /** pi is running a turn's model calls and tools; an addition is taken only meanwhile. */
  private running = false
  /** In-flight `steer` commands, reported steering queue depth, and whether an unconfirmed steer may sit in pi's idle queue. */
  private pendingSteers = 0
  private queuedSteering = 0
  private staleQueue = false
  /** Tool calls reported via `tool_execution_start` that have not finished yet. */
  private readonly startedTools = new Set<string>()
  private reply?: Reply
  private replies = 0
  private customs = 0
  private compactionId?: string
  private compactionStartedAt?: number
  /** The session pi's own commands were listed for; a new session lists them again. */
  private listedFor?: string
  private models: PiModel[] = []
  private levels: string[] = []
  private current: { model?: PiModel; thinkingLevel?: string } = {}
  /** The session's name as Latch was last told it. */
  private name?: string
  /** The files of this session pi went on from, in this process, and when pi was last known to be on the current one. */
  private readonly earlier = new Set<string>()
  private seenAt = 0
  private askedAt = 0
  /** pi started its extensions again, on another session or a reload: its commands are read again after the turn. */
  private restarted = false
  private restoring?: Promise<void>
  /** Where the gate was written for this process, and the command pi lists for it; absent when it is not loaded. */
  private readonly gatePath?: string
  private gateCommand?: string
  /** The level the gate last reported. */
  private level?: string
  private gateReport?: { resolve(): void; reject(error: Error): void }
  /**
   * Level changes this wire asked for, or a session it is opening (pi starts its extensions again on another session):
   * the report that follows is not taken as the agent's own.
   */
  private asking = 0
  /** Records that came after an answer, kept until the code waiting on that answer has acted on it. */
  private held?: Array<Record<string, unknown>>

  /** The folder pi was started in, and where a session file it deletes must say it belongs. */
  private readonly cwd: string
  private readonly env: Readonly<Record<string, string | undefined>>

  private constructor(
    spec: SpawnSpec,
    private readonly handlers: WireHandlers,
    private readonly routed = false,
    private readonly cliStore?: { home: string },
  ) {
    this.redact = spec.redact
    this.cwd = spec.cwd
    this.env = { ...spec.env }
    // In the process's own temporary directory, written afresh: every start loads the gate as Latch wrote it.
    const tmp = spec.env.TMPDIR
    if (tmp) this.gatePath = writeGate(tmp)
    this.process = AgentProcess.spawn(
      {
        ...spec,
        args: this.gatePath ? [...piArgs(spec.args).slice(0, -PI_RPC_ARGS.length), '-e', this.gatePath, ...PI_RPC_ARGS] : piArgs(spec.args),
      },
      { record: record => this.onRecord(record), closed: info => this.onClosed(info) },
    )
    this.exited = this.process.exited
  }

  /** Throws for arguments pi must not get; launch failures such as ENOENT arrive as an exit with `reason: 'spawn'`. */
  static spawn(spec: SpawnSpec, handlers: WireHandlers, routed = false, cliStore?: { home: string }): PiWire {
    return new PiWire(spec, handlers, routed, cliStore)
  }

  get closed(): boolean {
    return this.process.closed
  }
  get stopping(): boolean {
    return this.process.stopping
  }
  get hasRunningExecution(): boolean {
    return this.refused || this.early !== undefined || this.turn?.own === true
  }

  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    _onResult?: (result: unknown) => void,
    context?: PromptContext,
  ): Promise<unknown> {
    const exit = this.process.exit
    if (exit) return Promise.reject(new ConnectionClosed(exit))
    if (this.stopping) return Promise.reject(new ConnectionStopping())
    if (signal?.aborted) return Promise.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    switch (method) {
      case 'initialize':
        return this.initialize(timeoutMs, signal)
      case 'session/new':
        return this.open(undefined, params, timeoutMs, signal)
      case 'session/resume':
        return this.open(sessionParams.safeParse(params).data?.sessionId ?? '', params, timeoutMs, signal)
      case FORK_METHOD:
        return this.fork(params, timeoutMs, signal)
      case 'session/prompt':
        return this.prompt(params)
      case 'session/set_config_option':
        return this.setOption(params, timeoutMs, signal)
      case STEER_METHOD:
        return this.steer(params, timeoutMs, signal, context?.steerDelivery)
      case SET_TITLE_METHOD:
        return this.rename(params, timeoutMs, signal)
      case 'session/delete':
        if (!this.cliStore) break
        return this.deleteSession(params, timeoutMs, signal)
      default:
        break
    }
    return Promise.reject(new RpcError(RPC.methodNotFound, `Method not found: ${clip(method, 200)}`))
  }

  /**
   * pi's own way to delete a session is to remove its file, which is the whole of its record. pi appends to the file it
   * is on by its path, so it first leaves for a new session of its own; then only that one file goes, after the checks
   * of `deletePiSessionFile`. A file that does not pass is left where it is.
   */
  private async deleteSession(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const parsed = deleteParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    const path = parsed.data.sessionId
    const uid = process.getuid?.()
    if (!this.cliStore || uid === undefined || this.turn) return {}
    if (path === this.sessionId) {
      const left = await this.send({ type: 'new_session' }, timeoutMs, signal)
      if (!isRecord(left) || left.cancelled === true) return {}
      this.sessionId = undefined
      this.foreign = false
    }
    const deleted = await deletePiSessionFile(path, resolve(realCwd(this.cwd)), { env: this.env, home: this.cliStore.home, uid })
    return { deleted }
  }

  private async rename(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const parsed = titleParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    this.assertSession(parsed.data.sessionId)
    await this.send({ type: 'set_session_name', name: parsed.data.title }, timeoutMs, signal)
    return {}
  }

  notify(method: string): void {
    if (method !== 'session/cancel') return
    if (this.waiting) {
      this.waiting.cancelled = true
      this.waiting.wake()
      return
    }
    if (!this.turn) return
    this.turn.cancelled = true
    this.sendCancel()
  }

  private sendCancel(): void {
    const turn = this.turn
    // Without clearing it first, abort goes on with text queued by an addition to the turn. pi handles the clear before
    // it reads the abort.
    void this.send({ type: 'clear_queue' }).then(
      cleared => {
        this.staleQueue = false
        this.queuedSteering = 0
        const steering =
          isRecord(cleared) && Array.isArray(cleared.steering) ? cleared.steering.filter(item => typeof item === 'string') : []
        if (steering.length) {
          if (turn) for (const words of steering) noteSteer(turn, words, 'not-delivered')
          this.noteWithdrawnSteering(steering)
        }
      },
      () => {},
    )
    void this.send({ type: 'abort' }).catch(() => {})
  }

  private noteWithdrawnSteering(steering: readonly string[]): void {
    this.update({
      sessionUpdate: 'notice',
      severity: 'info',
      title: '停止前追加的内容还没送到 pi，已撤回',
      description: clip(steering.join('\n'), 2000),
    })
  }

  private async clearStaleQueue(timeoutMs?: number, turn?: Turn): Promise<void> {
    const cleared = await this.send({ type: 'clear_queue' }, timeoutMs)
    this.staleQueue = false
    this.queuedSteering = 0
    const steering = isRecord(cleared) && Array.isArray(cleared.steering) ? cleared.steering.filter(item => typeof item === 'string') : []
    if (turn) for (const words of steering) noteSteer(turn, words, 'not-delivered')
    if (steering.length) this.noteWithdrawnSteering(steering)
  }

  stop(reason: 'stop' | 'kill', graceMs: number, cause?: string): Promise<ExitInfo> {
    return this.process.stop(reason, graceMs, cause)
  }

  stderrTail(limit?: number): string {
    return this.process.stderrTail(limit)
  }

  /** One pi command and its response's data. pi cannot withdraw a command, so a timeout only stops waiting. */
  private send(command: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    const exit = this.process.exit
    if (exit) return Promise.reject(new ConnectionClosed(exit))
    const id = `latch-${this.nextId++}`
    const type = String(command.type)
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const withdraw = (error: Error): void => {
        if (!this.pending.delete(id)) return
        cleanup()
        reject(error)
      }
      const onAbort = (): void => withdraw(new RpcError(RPC.cancelled, 'Request cancelled'))
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      if (timeoutMs) {
        timer = setTimeout(() => withdraw(new RequestTimeout(type)), timeoutMs)
        timer.unref()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { resolve, reject, cleanup })
      this.process.write({ ...command, id })
    })
  }

  /**
   * pi has no handshake: its state answers that it speaks RPC, and the rest is what this wire does. pi reports no version
   * over RPC, so the newest command this wire relies on stands in for one: `clear_queue` (0.84.4) comes after
   * `agent_settled` (0.80.4), without which a turn never ends. Nothing is queued yet in a process that just started.
   */
  private async initialize(timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    readAs(state, await this.send({ type: 'get_state' }, timeoutMs, signal), 'get_state')
    await this.send({ type: 'clear_queue' }, timeoutMs, signal).catch((error: unknown) => {
      if (error instanceof RpcError && /^Unknown command\b/u.test(error.message))
        throw new AppError(
          409,
          'harness-version-unsupported',
          `pi 的版本低于 ${PI_MINIMUM}（它不认识 clear_queue），已拒绝启动。升级到 ${PI_MINIMUM} 或更高版本后再试。`,
        )
      throw error
    })
    return {
      protocolVersion: 1,
      agentInfo: { name: 'pi' },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: true, embeddedContext: false },
        // Deleting removes pi's file of the session, only where the Host may change CLI stores.
        sessionCapabilities: { resume: {}, ...(this.cliStore ? { delete: {} } : {}) },
      },
      _meta: { steering: { supported: true, attachments: true } },
    }
  }

  /** The session pi started with (`resume` undefined), or the one in that file; then what it offers. */
  private async open(resume: string | undefined, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    this.asking++
    try {
      return await this.openSession(resume, params, timeoutMs, signal)
    } finally {
      this.asking--
    }
  }

  private async openSession(resume: string | undefined, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (sessionParams.safeParse(params).data?.mcpServers?.length) throw new RpcError(RPC.invalidParams, 'pi takes no MCP servers')
    // One process runs one session; a second new one must not share the file of the first, or of a fork's source.
    if (resume === undefined && (this.sessionId || this.foreign)) {
      const started = await this.send({ type: 'new_session' }, timeoutMs, signal)
      if (isRecord(started) && started.cancelled === true) throw new RpcError(RPC.internal, 'A pi extension cancelled the new session')
      this.foreign = false
      this.staleQueue = false
      this.queuedSteering = 0
      this.startedTools.clear()
    }
    if (resume !== undefined && resume !== this.sessionId) {
      if (!isAbsolute(resume) || !resume.endsWith('.jsonl')) throw new RpcError(RPC.notFound, 'Session not found')
      // pi moves to the folder a session's file names and loads that folder's own settings, which the launch did not
      // check: a file of another folder is not opened. A file not written yet holds no folder and opens empty here.
      const uid = process.getuid?.()
      if (uid !== undefined && pathPresent(resume)) {
        const read = await readPiHeader(resume, uid)
        if (!read || read.version !== 3 || !isAbsolute(read.cwd) || realCwd(read.cwd) !== realCwd(this.cwd))
          throw new RpcError(RPC.notFound, 'Session not found')
      }
      const switched = await this.send({ type: 'switch_session', sessionPath: resume }, timeoutMs, signal)
      if (isRecord(switched) && switched.cancelled === true)
        throw new RpcError(RPC.internal, 'A pi extension cancelled resuming the session')
      this.foreign = false
      this.staleQueue = false
      this.queuedSteering = 0
      this.startedTools.clear()
    }
    const read = await this.readState(timeoutMs, signal)
    if (!read.sessionFile) throw new RpcError(RPC.internal, 'pi did not say which file keeps the session')
    if (resume !== undefined && read.sessionFile !== resume) throw new RpcError(RPC.notFound, 'Session not found')
    const listed = readAs(models, await this.send({ type: 'get_available_models' }, timeoutMs, signal), 'get_available_models')
    const available = listed.models.flatMap(entry => {
      const parsed = model.safeParse(entry)
      return parsed.success && (!this.routed || parsed.data.provider === PI_GATEWAY_PROVIDER) ? [parsed.data] : []
    })
    this.models = available.slice(0, MAX_MODELS)
    if (
      read.model
      && (!this.routed || read.model.provider === PI_GATEWAY_PROVIDER)
      && !this.models.some(item => sameModel(item, read.model!))
    ) {
      const matched = available.find(item => sameModel(item, read.model!)) ?? read.model
      this.models = [matched, ...this.models.slice(0, MAX_MODELS - 1)]
    }
    // pi with no model to use has no login or key for any provider: it cannot answer anything.
    if (!this.models.length) {
      if (this.routed) throw new LatchError('Pi 没有可用的网关模型，请检查 Pi 的扩展是否加载。')
      throw new RpcError(RPC.authRequired, 'pi has no model it can use')
    }
    if (this.sessionId !== read.sessionFile) this.compactionId = undefined
    this.sessionId = read.sessionFile
    this.earlier.clear()
    this.seenAt = this.askedAt
    this.restarted = false
    // A name the file already has is told after the first turn: nothing is bound to the session yet.
    this.name = undefined
    this.current = { ...(read.model ? { model: read.model } : {}), ...(read.thinkingLevel ? { thinkingLevel: read.thinkingLevel } : {}) }
    await this.readLevels(timeoutMs, signal)
    await this.readGate(timeoutMs, signal)
    this.publishCommands()
    return { sessionId: this.sessionId, configOptions: this.options() }
  }

  private publishCommands(): void {
    this.update({ sessionUpdate: 'available_commands_update', availableCommands: this.commands })
    this.publishSkills()
  }

  private publishSkills(): void {
    this.update({
      sessionUpdate: SESSION_SKILLS_UPDATE,
      skills: this.skills ?? null,
      ...(this.skillsTruncated ? { skillsTruncated: true } : {}),
      ...(this.pluginReport ? { plugins: this.pluginReport } : {}),
    })
  }

  /**
   * The gate's command as pi lists it, from the exact extension file this process
   * received, and the level it holds now. Without
   * it the session reports no mode, so the runtime refuses to send: a command pi does not know would go to the model
   * as text.
   */
  private async readGate(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    let listed: unknown
    try {
      listed = await this.send({ type: 'get_commands' }, timeoutMs, signal)
    } catch (error) {
      if (
        error instanceof ConnectionClosed
        || error instanceof RequestTimeout
        || (error instanceof RpcError && error.code === RPC.cancelled)
      )
        throw error
      listed = undefined
    }
    const reportedCommands: unknown[] | undefined = isRecord(listed) && Array.isArray(listed.commands) ? listed.commands : undefined
    const commands = reportedCommands ?? []
    this.pluginReport = reportedCommands ? piPlugins(reportedCommands, this.gatePath, this.redact) : undefined
    this.commands = [...NATIVE_COMMANDS]
    const skills: SessionSkill[] = []
    this.idleCommands.clear()
    this.commandsWithoutContext.clear()
    for (const { name } of NATIVE_COMMANDS) {
      this.idleCommands.add(name)
      this.commandsWithoutContext.add(name)
    }
    this.steerCommands.clear()
    this.listedFor = undefined
    for (const item of commands) {
      if (!isRecord(item) || !['extension', 'prompt', 'skill'].includes(String(item.source))) continue
      const parsed = availableCommand.safeParse({
        name: item.name,
        ...(typeof item.description === 'string' ? { description: truncateUnits(redactKnownSecrets(item.description), 1000) } : {}),
      })
      if (!parsed.success) continue
      const name = parsed.data.name
      if (name === GATE_COMMAND || name.startsWith(`${GATE_COMMAND}:`) || this.commandsWithoutContext.has(name)) continue
      if (item.source === 'skill' && name.startsWith('skill:')) {
        const scope =
          isRecord(item.sourceInfo) && ['project', 'user', 'system', 'admin', 'temporary'].includes(String(item.sourceInfo.scope))
            ? item.sourceInfo.scope
            : undefined
        const skill = readSessionSkills([{ name: name.slice(6), invocation: `/${name}`, ...(scope ? { scope } : {}) }])
        if (skill?.[0]) {
          skills.push(skill[0])
          this.commandsWithoutContext.add(name)
        }
      }
      const scope = piCommandScope(item.sourceInfo)
      this.commands.push(scope ? { ...parsed.data, scope } : parsed.data)
      this.commandsWithoutContext.add(name)
      if (item.source === 'extension') this.idleCommands.add(name)
      else this.steerCommands.add(name)
    }
    const bounded = boundSessionSkills(skills)
    this.skills = reportedCommands ? bounded.skills : undefined
    this.skillsTruncated = this.skills && bounded.skillsTruncated
    if (!this.gatePath) return
    const own = commands.find(
      item =>
        isRecord(item)
        && item.source === 'extension'
        && typeof item.name === 'string'
        && (item.name === GATE_COMMAND || item.name.startsWith(`${GATE_COMMAND}:`))
        && isRecord(item.sourceInfo)
        && typeof item.sourceInfo.path === 'string'
        && item.sourceInfo.path === this.gatePath,
    )
    this.gateCommand = own && isRecord(own) ? (own.name as string) : undefined
    if (!this.gateCommand) {
      this.level = undefined
      return
    }
    await this.runGate('', timeoutMs, signal)
  }

  /** The gate's command, with a level or none to have it report the one it holds; the report is read before returning. */
  private async runGate(level: string, timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    if (!this.gateCommand) throw new RpcError(RPC.internal, 'The Latch extension is not loaded in pi')
    if (this.gateReport) throw new RpcError(RPC.internal, 'pi is already checking its permission level')
    const report = new Promise<void>((accept, reject) => {
      this.gateReport = { resolve: accept, reject }
    })
    const abort = () => this.gateReport?.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => this.gateReport?.reject(new RequestTimeout('latch-permission')), timeoutMs || 10_000).unref()
    this.asking++
    try {
      // The command and its status may arrive in either order, including on separate reads of stdout.
      const handled = this.send({ type: 'prompt', message: `/${this.gateCommand}${level ? ` ${level}` : ''}` }, timeoutMs, signal).then(
        result => {
          if (disposition.parse(result)?.disposition !== 'handled') throw new RpcError(RPC.internal, 'pi did not run the Latch extension')
        },
      )
      await Promise.all([handled, report])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      this.gateReport = undefined
      this.asking--
    }
  }

  /**
   * pi's own fork of the source session's file (`FORK_METHOD`): switched to the source, forked at the plan's point, and
   * opened as this process's session. When pi cannot, or its copy does not end where asked, a `ForkRefused` after pi
   * has left for a new session of its own; a pi that cannot leave is stopped, so nothing goes on in the source.
   */
  private async fork(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const parsed = forkParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    if (parsed.data.mcpServers?.length) throw new RpcError(RPC.invalidParams, 'pi takes no MCP servers')
    if (this.sessionId) throw new ForkRefused('这个进程已经打开了别的会话')
    const source = parsed.data.sessionId
    if (!isAbsolute(source) || !source.endsWith('.jsonl')) throw new ForkRefused('来源会话不是它的会话文件')
    const uid = process.getuid?.()
    if (uid !== undefined && pathPresent(source)) {
      const read = await readPiHeader(source, uid)
      if (!read || read.version !== 3 || !isAbsolute(read.cwd) || realCwd(read.cwd) !== realCwd(this.cwd))
        throw new ForkRefused('来源会话文件无效或不属于这个目录')
    }
    let createdFile: string | undefined
    let copiedName: string | undefined
    this.foreign = true
    try {
      const switched = await this.send({ type: 'switch_session', sessionPath: source }, timeoutMs, signal)
      if (isRecord(switched) && switched.cancelled === true) throw new ForkRefused('它的扩展取消了打开来源会话')
      const plan = forkPlan(await this.send({ type: 'get_entries' }, timeoutMs, signal), parsed.data.before)
      if (typeof plan === 'string') throw new ForkRefused(plan)
      const forked = await this.send(plan.command, timeoutMs, signal)
      if (isRecord(forked) && forked.cancelled === true) throw new ForkRefused('它的扩展取消了分叉')
      const read = readAs(state, await this.send({ type: 'get_state' }, timeoutMs, signal), 'get_state')
      if (!read.sessionFile || read.sessionFile === source) throw new ForkRefused('它没有为分叉新建会话文件')
      createdFile = read.sessionFile
      copiedName = read.sessionName
      // pi copies the branch with its entry IDs, so the copy is read from where it was asked to end.
      const copied = await this.send({ type: 'get_entries', since: plan.keep }, timeoutMs, signal).catch((error: unknown) => {
        if (error instanceof RpcError && error.code === RPC.internal) return undefined
        throw error
      })
      if (!endsAt(copied, plan.keep)) throw new ForkRefused('分叉出的记录没有停在这一轮')
    } catch (error) {
      try {
        if (!(error instanceof ConnectionClosed)) await this.leave(timeoutMs, signal)
      } finally {
        if (createdFile) await this.removeOrphanedFork(createdFile, source)
      }
      // pi's own refusal of a command, such as an entry it does not know.
      if (error instanceof RpcError && error.code === RPC.internal) throw new ForkRefused(`它回答「${clip(error.message, 200)}」`)
      throw error
    }
    this.foreign = false
    const opened = await this.open(undefined, { mcpServers: [] }, timeoutMs, signal)
    // The copy has the source's name, which says nothing of this session.
    this.name = copiedName
    return opened
  }

  private async removeOrphanedFork(createdFile: string, source: string): Promise<void> {
    const uid = process.getuid?.()
    if (uid === undefined || createdFile === source) return
    const cwd = resolve(realCwd(this.cwd))
    if (this.cliStore) {
      const removed = await deletePiSessionFile(createdFile, cwd, { env: this.env, home: this.cliStore.home, uid }).catch(() => false)
      if (removed) return
    }
    await deletePiForkFile(createdFile, dirname(resolve(source)), cwd, uid).catch(() => {})
  }

  /** From the source, or a copy that is not the fork, to a new session of pi's own; a pi that cannot is stopped. */
  private async leave(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    const left = await this.send({ type: 'new_session' }, timeoutMs, signal).catch(() => undefined)
    if (isRecord(left) && left.cancelled !== true) {
      this.foreign = false
      return
    }
    void this.process.stop('kill', 0)
    throw new ConnectionStopping()
  }

  /** The levels the current model takes; a pi too old to list them offers the one it runs at. */
  private async readLevels(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    try {
      const data = await this.send({ type: 'get_available_thinking_levels' }, timeoutMs, signal)
      this.levels = readAs(levels, data, 'get_available_thinking_levels').levels
    } catch (error) {
      if (
        error instanceof ConnectionClosed
        || error instanceof RequestTimeout
        || (error instanceof RpcError && error.code === RPC.cancelled)
      )
        throw error
      this.levels = this.current.thinkingLevel ? [this.current.thinkingLevel] : []
    }
  }

  private options(): unknown[] {
    const shown = this.current.model
    const options: unknown[] = []
    if (shown) {
      const modelList =
        (!this.routed || shown.provider === PI_GATEWAY_PROVIDER) && !this.models.some(entry => sameModel(entry, shown))
          ? [shown, ...this.models.slice(0, MAX_MODELS - 1)]
          : this.models
      options.push({
        type: 'select',
        id: MODEL,
        category: 'model',
        name: '模型',
        currentValue: `${shown.provider}/${shown.id}`,
        options: modelList.map(entry => ({
          value: `${entry.provider}/${entry.id}`,
          name: entry.name ?? entry.id,
          description: entry.provider,
        })),
      })
    }
    if (this.level && this.gateCommand)
      options.push({
        type: 'select',
        id: MODE,
        category: 'mode',
        name: '权限',
        currentValue: this.level,
        options: GATE_LEVELS.map(value => ({ value, name: LEVEL_TITLES[value] ?? value })),
      })
    const level = this.current.thinkingLevel
    if (level && this.levels.length)
      options.push({
        type: 'select',
        id: THOUGHT_LEVEL,
        category: 'thought_level',
        name: '思考',
        currentValue: level,
        options: (this.levels.includes(level) ? this.levels : [level, ...this.levels]).map(value => ({
          value,
          name: LEVEL_NAMES[value] ?? value,
        })),
      })
    return options
  }

  private assertSession(sessionId: string): void {
    if (!this.sessionId || sessionId !== this.sessionId) throw new RpcError(RPC.notFound, 'Session not found')
  }

  private async setOption(params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const parsed = optionParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    this.assertSession(parsed.data.sessionId)
    const { configId, value } = parsed.data
    if (configId === MODEL) {
      const slash = value.indexOf('/')
      if (slash <= 0 || slash === value.length - 1) throw new RpcError(RPC.invalidParams, 'A pi model is provider/model')
      await this.send({ type: 'set_model', provider: value.slice(0, slash), modelId: value.slice(slash + 1) }, timeoutMs, signal)
    } else if (configId === THOUGHT_LEVEL) {
      await this.send({ type: 'set_thinking_level', level: value }, timeoutMs, signal)
    } else if (configId === MODE) {
      if (!(GATE_LEVELS as readonly string[]).includes(value)) throw new RpcError(RPC.invalidParams, 'Unknown mode')
      // Read back from the gate's own report, not assumed.
      await this.runGate(value, timeoutMs, signal)
      return { configOptions: this.options() }
    } else throw new RpcError(RPC.invalidParams, 'Unknown option')
    // Read back rather than assumed: a model change can move the thinking level, and pi may not take a value.
    const read = readAs(state, await this.send({ type: 'get_state' }, timeoutMs, signal), 'get_state')
    this.current = { ...(read.model ? { model: read.model } : {}), ...(read.thinkingLevel ? { thinkingLevel: read.thinkingLevel } : {}) }
    if (configId === MODEL) await this.readLevels(timeoutMs, signal)
    return { configOptions: this.options() }
  }

  private async prompt(params: unknown): Promise<unknown> {
    const parsed = promptParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    this.assertSession(parsed.data.sessionId)
    if (this.waiting || (this.turn && !this.turn.own)) throw new RpcError(RPC.internal, 'A turn is already running')
    const input = piInput(parsed.data.prompt)
    const native = nativeCommand(input.message)
    if (native && input.images) throw new LatchError(`/${native.name} 不能带图片。`)
    // Skill and plugin metadata is published on the first prompt, after the session has bound.
    if (this.listedFor !== this.sessionId) {
      this.listedFor = this.sessionId
      this.publishSkills()
    }
    if (this.hasRunningExecution || this.settling || this.staleQueue || this.queuedSteering > 0) {
      const waiting: Waiting = { cancelled: false, wake: () => {} }
      this.waiting = waiting
      try {
        await this.runsEnded(waiting)
        if (this.staleQueue || this.queuedSteering > 0) await this.clearStaleQueue(STATS_TIMEOUT_MS)
        await this.runsEnded(waiting)
      } finally {
        this.waiting = undefined
      }
      if (waiting.cancelled) return { stopReason: 'cancelled' }
    }
    const { turn, done } = this.newTurn()
    if (native) {
      if (native.name === 'compact') turn.compaction = { reported: false }
      this.turn = turn
      void this.runNative(turn, native)
      return done
    }
    // Any command, listed or not: an extension can register one at any time.
    if (/^\s*\//u.test(input.message)) turn.command = true
    this.turn = turn
    void this.deliver(turn, input)
    return done
  }

  private newTurn(): { turn: Turn; done: Promise<unknown> } {
    let resolve!: (result: unknown) => void
    let reject!: (error: Error) => void
    const done = new Promise<unknown>((res, rej) => {
      resolve = res
      reject = rej
    })
    // The turn can fail before anybody waits on it.
    done.catch(() => {})
    return { turn: { resolve, reject, cancelled: false, accepted: false, seenUser: false, steers: [] }, done }
  }

  /** Until pi runs nothing that this prompt would meet: a run Latch did not take ends, or its process does. */
  private async runsEnded(waiting: Waiting): Promise<void> {
    while ((this.turn || this.refused || this.early || this.settling) && !waiting.cancelled && !this.closed)
      await new Promise<void>(resolve => (waiting.wake = resolve))
  }

  /** Hands pi the prompt; the turn ends once pi has settled what it runs for it. */
  private async deliver(turn: Turn, input: ReturnType<typeof piInput>): Promise<void> {
    let accepted: z.infer<typeof disposition>
    let until: number | undefined
    for (let tries = 1; ; tries++) {
      try {
        accepted = disposition.parse(await this.send({ type: 'prompt', ...input }))
        break
      } catch (error) {
        if (this.turn !== turn) return
        if (!(error instanceof RpcError) || !BUSY.test(error.message) || tries === 3) {
          this.turn = undefined
          this.replayEarly()
          return turn.reject(error as Error)
        }
        if (await this.metRunEnds((until ??= Date.now() + MEETING_RUN_MS), turn.cancelled)) return turn.resolve({ stopReason: 'cancelled' })
        this.turn = turn
      }
    }
    if (this.turn !== turn) return
    turn.accepted = true
    this.replayEarly()
    // An extension command may return `handled` after starting an LLM run or compaction; only settle when pi is idle.
    if (accepted?.disposition === 'handled' && !this.running) void this.settleHandled(turn)
    // A stop sent during prompt preflight (input hooks / validation) can be dropped by pi before streaming starts.
    else if (this.turn === turn && turn.cancelled) this.sendCancel()
  }

  /**
   * An extension began a run just before a prompt, which pi then refused. Where the session takes such runs it goes on to
   * its end, at most until `until`; otherwise, and at a stop, it is stopped. Whether the person stopped the prompt.
   */
  private async metRunEnds(until: number, cancelled: boolean): Promise<boolean> {
    const waiting: Waiting = { cancelled, wake: () => {} }
    this.waiting = waiting
    this.turn = undefined
    this.beginOwnRun(true)
    this.replayEarly()
    const late = new AbortController()
    await Promise.race([this.runsEnded(waiting), sleep(Math.max(0, until - Date.now()), undefined, late)])
    late.abort()
    if (this.turn) {
      this.turn = undefined
      this.refuseRun()
    }
    while (this.refused && !this.closed) await new Promise<void>(resolve => (waiting.wake = resolve))
    this.waiting = undefined
    return waiting.cancelled
  }

  /** One of pi's own commands, answered once pi has done it, failed or been stopped; there is no run to settle. */
  private async runNative(turn: Turn, command: NativeCommand): Promise<void> {
    try {
      if (command.name === 'compact') {
        const { customInstructions } = command
        await this.send({ type: 'compact', ...(customInstructions ? { customInstructions } : {}) })
      } else if (command.name === 'name') await this.nameSession(command.title)
      else await this.exportSession(command.path)
    } catch (error) {
      // A compaction pi reported says itself how it ended; a refusal before one is the turn's failure.
      if (!turn.compaction?.reported && !turn.cancelled) {
        turn.stopReason = 'error'
        if (error instanceof LatchError) turn.refusal = error
        else turn.errorMessage = error instanceof Error ? error.message : undefined
      }
    }
    // An exit has already failed the turn.
    if (this.turn === turn) void this.settle(false)
  }

  private async nameSession(title: string | undefined): Promise<void> {
    if (title) await this.send({ type: 'set_session_name', name: title })
    // Read back either way: pi trims a name, and says nothing of one it has.
    const named = (await this.readState()).sessionName?.trim()
    this.notice('info', named ? `会话名称：${clip(redactKnownSecrets(named), 200)}` : '会话还没有名称')
  }

  private async exportSession(path: string | undefined): Promise<void> {
    const target = exportTarget(this.cwd, this.sessionId!, path)
    try {
      await this.send({ type: 'export_html', outputPath: target.path })
    } catch (error) {
      if (error instanceof RpcError && /^Nothing to export yet\b/u.test(error.message))
        throw new LatchError('还没有对话可以导出。', RPC.internal)
      throw error
    }
    this.notice('info', `已导出到 ${clip(target.shown, 250)}`)
  }

  /** pi's state. When it was asked bounds what can have changed since. */
  private async readState(timeoutMs?: number, signal?: AbortSignal): Promise<PiState> {
    this.askedAt = Date.now()
    return readAs(state, await this.send({ type: 'get_state' }, timeoutMs, signal), 'get_state')
  }

  private async settleHandled(turn: Turn): Promise<void> {
    if (this.turn !== turn || this.running) return
    let isStreaming = false
    let isCompacting = false
    let read: PiState | undefined
    await new Promise(resolve => setTimeout(resolve, HANDLED_GRACE_MS))
    if (this.turn !== turn) return
    if (this.running) {
      // A stop sent before the run began has stopped nothing.
      if (turn.cancelled) this.sendCancel()
      return
    }
    try {
      read = await this.readState(STATS_TIMEOUT_MS)
      isStreaming = read.isStreaming === true
      isCompacting = read.isCompacting === true
    } catch (error) {
      if (error instanceof ConnectionClosed) return
    }
    if (this.turn !== turn) return
    if (this.running || isStreaming || isCompacting) {
      if (isCompacting && !this.running && !isStreaming) turn.handledCompacting = true
      if (turn.cancelled) this.sendCancel()
      return
    }
    void this.settle(false, read)
  }

  private async steer(
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    report?: PromptContext['steerDelivery'],
  ): Promise<unknown> {
    const parsed = promptParams.safeParse(params)
    if (!parsed.success) throw new RpcError(RPC.invalidParams, 'Invalid params')
    this.assertSession(parsed.data.sessionId)
    const input = piInput(parsed.data.prompt)
    // pi would abort the running turn to compact; it runs only between turns, never as text added to one.
    const named = /^\/(\S+)/u.exec(input.message)?.[1]
    if (nativeCommand(input.message) || (named !== undefined && this.idleCommands.has(named)))
      throw new RpcError(RPC.invalidParams, 'This pi command runs only between turns')
    const turn = this.turn
    // A run that a prompt of the person's waits for takes nothing written after that prompt.
    if (!turn || turn.cancelled || !this.running || this.waiting) return { outcome: 'promptRequired' }
    // pi queues it into the running turn, after the calls in flight and before the model's next request.
    const steer: PiSteer = { message: input.message }
    turn.steers.push(steer)
    this.pendingSteers++
    try {
      await this.send({ type: 'steer', ...input }, timeoutMs, signal)
    } catch (error) {
      if (error instanceof RequestTimeout || (error instanceof RpcError && error.code === RPC.cancelled)) this.staleQueue = true
      else turn.steers.splice(turn.steers.indexOf(steer), 1)
      throw error
    } finally {
      this.pendingSteers--
    }
    if (this.turn !== turn || turn.cancelled || !this.running) {
      const cleared = await this.send({ type: 'clear_queue' }, timeoutMs, signal).catch(() => undefined)
      const steering =
        isRecord(cleared) && Array.isArray(cleared.steering)
          ? cleared.steering.filter((item): item is string => typeof item === 'string')
          : undefined
      if (steering === undefined) {
        this.staleQueue = true
        return { outcome: 'unknown' }
      }
      this.staleQueue = false
      this.queuedSteering = 0
      for (const words of steering) noteSteer(turn, words, 'not-delivered')
      const at = steer.result === 'not-delivered' ? steering.lastIndexOf(input.message) : -1
      const others = steering.filter((_, index) => index !== at)
      if (others.length) this.noteWithdrawnSteering(others)
      if (!steer.result) return { outcome: 'unknown' }
    }
    if (steer.result === 'not-delivered') return { outcome: 'promptRequired' }
    if (!steer.result) steer.report = report
    report?.(steer.result ?? 'pending')
    return { outcome: 'injected' }
  }

  /**
   * The turn's answer once pi has nothing left to do for it, with where pi is and the session's usage read first. `known`:
   * the state, where it was read since the turn's last run.
   */
  private async settle(aborted: boolean, known?: PiState): Promise<void> {
    const turn = this.turn
    if (!turn) return
    this.turn = undefined
    this.settling = true
    this.reply = undefined
    this.compactionId = undefined
    this.running = false
    this.startedTools.clear()
    let usage: TurnTokens | undefined
    try {
      if (this.pendingSteers > 0) this.staleQueue = true
      if (this.queuedSteering > 0 || (this.staleQueue && this.pendingSteers === 0))
        await this.clearStaleQueue(STATS_TIMEOUT_MS, turn).catch(() => {})
      // Sent together: an extension that goes on by itself waits behind these reads.
      const asked = known ?? this.readState(STATS_TIMEOUT_MS)
      const counted = this.send({ type: 'get_session_stats' }, STATS_TIMEOUT_MS)
      counted.catch(() => {})
      let counts = true
      try {
        counts = await this.follow(await asked)
      } catch {
        // What pi does not say stays as Latch last knew it.
      }
      if (counts) usage = this.readUsage(turn, await counted)
    } catch {
      // The turn is over either way; its usage stays unknown.
    }
    for (const steer of turn.steers) {
      if (steer.report) {
        steer.report('unknown')
        delete steer.report
        this.staleQueue = true
      }
    }
    this.settling = false
    // `known` is read once a command is done: a run that began since is still the command's.
    if (known && this.early && !turn.cancelled) this.turn = turn
    else this.answer(turn, aborted, usage)
    this.replayEarly()
    this.waiting?.wake()
  }

  private readUsage(turn: Turn, data: unknown): TurnTokens | undefined {
    const read = readAs(stats, data, 'get_session_stats')
    let usage: TurnTokens | undefined
    // The session's whole count; pi's input leaves out the cached input it counts beside it (pi 0.x, 2026-11-16).
    if (read.tokens) {
      const { input, output, cacheRead, cacheWrite } = read.tokens
      usage = {
        inputTokens: input + (cacheRead ?? 0) + (cacheWrite ?? 0),
        outputTokens: output,
        ...(cacheRead !== undefined ? { cachedReadTokens: cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cachedWriteTokens: cacheWrite } : {}),
      }
    }
    const used = read.contextUsage?.tokens ?? undefined
    // Routed profiles set `usage: 'tokens-only'`, so the runtime discards `size` while still replacing `usageReport`
    // and clearing stale pre-compaction `contextUsed` when `tokens` is null.
    const size = read.contextUsage?.contextWindow ?? (this.routed && turn.compacted && used === undefined ? 1 : undefined)
    const cost = this.routed ? undefined : read.cost
    if (used !== undefined || size || cost !== undefined)
      this.update({
        sessionUpdate: 'usage_update',
        ...(used !== undefined ? { used } : {}),
        ...(size ? { size } : {}),
        ...(cost !== undefined ? { cost: { amount: cost, currency: 'USD' } } : {}),
      })
    return usage
  }

  private answer(turn: Turn, aborted: boolean, usage: TurnTokens | undefined): void {
    if (turn.cancelled || (!turn.retryFailure && (aborted || turn.stopReason === 'aborted')))
      return turn.resolve({ stopReason: 'cancelled', ...(usage ? { usage } : {}) })
    if (turn.refusal) return turn.reject(turn.refusal)
    if (turn.stopReason === 'error' || turn.retryFailure) {
      const counted =
        usage
        && (usage.inputTokens > 0 || usage.outputTokens > 0 || (usage.cachedReadTokens ?? 0) > 0 || (usage.cachedWriteTokens ?? 0) > 0)
      return turn.reject(
        new RpcError(
          RPC.internal,
          clip(redactKnownSecrets(turn.retryFailure || turn.errorMessage || 'pi stopped with an error'), 4000),
          counted ? { usage } : undefined,
        ),
      )
    }
    turn.resolve({ stopReason: turn.stopReason === 'length' ? 'max_tokens' : 'end_turn', ...(usage ? { usage } : {}) })
  }

  /**
   * What an extension changed without a report: the session file pi is on, its model and its name. Whether the usage read
   * with this state is the session's.
   */
  private async follow(read: PiState): Promise<boolean> {
    let ours = true
    const at = this.askedAt
    await this.restoring
    const next = read.sessionFile
    if (next && this.sessionId && next !== this.sessionId) {
      const cleared = await this.reachedFrom(next)
      if (cleared === undefined) {
        ours = false
        const back = await this.goBack()
        if (!back) return false
        read = back
      } else {
        this.update({ sessionUpdate: SESSION_MOVED_UPDATE, next, cleared })
        this.earlier.add(this.sessionId)
        this.sessionId = next
      }
      this.restarted = true
    }
    this.seenAt = at
    const level = this.level
    if (this.restarted) {
      this.restarted = false
      await this.readGate(STATS_TIMEOUT_MS).catch(() => {})
      if (level === 'plan' && this.level === GATE_START) await this.runGate(level, STATS_TIMEOUT_MS).catch(() => {})
      this.publishCommands()
      this.listedFor = this.sessionId
    }
    const before = this.current
    const chosen = read.model ?? before.model
    const thinkingLevel = read.thinkingLevel ?? before.thinkingLevel
    const switched = chosen !== undefined && !(before.model && sameModel(chosen, before.model))
    this.current = { ...(chosen ? { model: chosen } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) }
    if (switched) await this.readLevels(STATS_TIMEOUT_MS)
    if (switched || thinkingLevel !== before.thinkingLevel || level !== this.level)
      this.update({ sessionUpdate: 'config_option_update', configOptions: this.options() })
    this.named(read.sessionName)
    return ours
  }

  /**
   * Whether the session file pi went on in is one it began since Latch last looked, or one this session was in before,
   * and then whether its model starts empty there. Undefined for any other: a session of the person's own, which goes
   * with this one when it is deleted, or one of another folder, whose own settings pi then loads.
   */
  private async reachedFrom(next: string): Promise<boolean | undefined> {
    if (this.earlier.has(next)) return false
    if (!isAbsolute(next) || !next.endsWith('.jsonl') || next.length > SESSION_ID_MAX) return undefined
    let began = this.seenAt
    const uid = process.getuid?.()
    // pi writes a new session's file once something is said in it.
    if (uid !== undefined && pathPresent(next)) {
      const read = await readPiHeader(next, uid)
      if (!read || read.version !== 3 || !isAbsolute(read.cwd) || realCwd(read.cwd) !== realCwd(this.cwd)) return undefined
      const created = Date.parse(read.timestamp ?? '')
      if (!(created >= this.seenAt)) return undefined
      began = created
    }
    const entries = await this.send({ type: 'get_entries' }, STATS_TIMEOUT_MS).catch(() => undefined)
    return !carriesHistory(entries, began)
  }

  /** Back to the session's own file; a pi that does not go is stopped, so nothing is written where Latch does not follow. */
  private async goBack(): Promise<PiState | undefined> {
    this.asking++
    try {
      const switched = await this.send({ type: 'switch_session', sessionPath: this.sessionId }, LEAVE_TIMEOUT_MS)
      const read = readAs(state, await this.send({ type: 'get_state' }, LEAVE_TIMEOUT_MS), 'get_state')
      if ((isRecord(switched) && switched.cancelled === true) || read.sessionFile !== this.sessionId)
        throw new RpcError(RPC.internal, 'pi did not go back')
      this.notice('warning', 'pi 换到了另一个已有的会话，Latch 没有跟随，已回到这个会话')
      return read
    } catch {
      this.notice('warning', 'pi 换到了另一个已有的会话，Latch 没有跟随，已停止 pi')
      void this.process.stop('kill', 0)
      return undefined
    } finally {
      this.asking--
    }
  }

  /** The session's name in pi, told once. */
  private named(name: string | undefined): void {
    if (!name?.trim() || name === this.name) return
    this.name = name
    this.update({ sessionUpdate: 'session_info_update', title: clip(redactKnownSecrets(name), 1000) })
  }

  private notice(severity: string, title: string, description?: string): void {
    this.update({ sessionUpdate: 'notice', severity, title, ...(description ? { description } : {}) })
  }

  /** pi began a run no prompt opened: a turn of its own if Latch takes it, stopped if not. `amid`: a prompt met it. */
  private beginOwnRun(amid = false): void {
    const sessionId = this.sessionId
    if (!sessionId || !this.handlers.ownTurn || (this.waiting && !amid)) return this.refuseRun()
    const { turn, done } = this.newTurn()
    Object.assign(turn, { own: true, accepted: true, seenUser: true })
    this.turn = turn
    this.running = true
    void this.handlers
      .ownTurn(sessionId, { cause: 'other', done, ...(amid ? { amid } : {}) })
      .catch(() => false)
      .then(taken => {
        if (taken || this.turn !== turn) return
        this.turn = undefined
        this.refuseRun()
      })
  }

  /** Stops the run that goes on in pi. A pi that does not end it is stopped itself: nothing runs that nobody can see. */
  private refuseRun(): void {
    if (this.refused) return
    this.refused = true
    this.running = false
    this.reply = undefined
    this.startedTools.clear()
    const refusal = setTimeout(() => void this.process.stop('kill', 0), LEAVE_TIMEOUT_MS).unref()
    this.refusal = refusal
    void this.send({ type: 'clear_queue' }).catch(() => {})
    // pi answers once the run is over, which it also reports.
    this.send({ type: 'abort' }).then(
      () => {
        if (this.refusal === refusal) this.refusedEnded()
      },
      () => {},
    )
  }

  private refusedEnded(): void {
    clearTimeout(this.refusal)
    this.refusal = undefined
    this.refused = false
    this.waiting?.wake()
  }

  private replayEarly(): void {
    const early = this.early ?? []
    this.early = undefined
    // What is held came after it.
    if (this.held) this.held.unshift(...early)
    else for (const record of early) this.onRecord(record)
  }

  private update(update: Record<string, unknown> & { sessionUpdate: string }): void {
    if (!this.sessionId) return
    const params = { sessionId: this.sessionId, update }
    if (this.refused && saysOfTurn(this.sessionId, 'session/update', params)) return
    try {
      this.handlers.notification('session/update', params)
    } catch {
      this.process.noise++
    }
  }

  private onRecord(record: Record<string, unknown>): void {
    if (this.held) {
      this.held.push(record)
      return
    }
    if (record.type === 'response') {
      const id = record.id
      const entry = typeof id === 'string' ? this.pending.get(id) : undefined
      if (!entry) return
      this.pending.delete(id as string)
      entry.cleanup()
      if (record.success === true) entry.resolve(record.data)
      else entry.reject(new RpcError(RPC.internal, clip(typeof record.error === 'string' ? record.error : 'pi error', 4000)))
      // What pi wrote after an answer happened after it, so the answer is acted on first: an addition pi took is in the
      // session before the reply it led to, even when both arrive in one read.
      this.held = []
      setImmediate(() => this.release())
      return
    }
    try {
      this.onEvent(record)
    } catch {
      this.process.noise++
    }
  }

  private onEvent(event: Record<string, unknown>): void {
    if (this.refused) {
      if (event.type === 'agent_settled') return this.refusedEnded()
      if (RUN_EVENTS.has(String(event.type))) return
    }
    // The permission level is known at once whatever else waits.
    const pending = this.settling || (this.turn !== undefined && !this.turn.accepted && !this.turn.command)
    if ((this.early || (pending && event.type === 'agent_start')) && event.method !== 'setStatus') {
      ;(this.early ??= []).push(event)
      return
    }
    const turn = this.refused ? undefined : this.turn
    switch (event.type) {
      case 'message_start': {
        const said = isRecord(event.message) ? event.message : {}
        if (said.role === 'assistant')
          this.reply = { id: `reply-${++this.replies}`, part: 0, text: false, thinking: false, startedAt: Date.now() }
        else if (said.role === 'user' && turn) {
          if (turn.seenUser) noteSteer(turn, userMessageText(said.content), 'consumed')
          else turn.seenUser = true
        }
        return
      }
      case 'message_update': {
        const piece = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : {}
        if (typeof piece.delta !== 'string' || !piece.delta || !this.reply) return
        const { block } = this.reply
        // Another content block begins a new part, but a text stays with the thinking right before it.
        if (block && block.index !== piece.contentIndex && !(block.type === 'thinking_delta' && piece.type === 'text_delta'))
          this.reply.part++
        this.reply.block = { type: piece.type, index: piece.contentIndex }
        if (piece.type === 'text_delta') {
          this.reply.text = true
          this.chunk('agent_message_chunk', piece.delta)
        } else if (piece.type === 'thinking_delta') {
          this.reply.thinking = true
          this.chunk('agent_thought_chunk', piece.delta)
        }
        return
      }
      case 'message_end': {
        if (!isRecord(event.message)) return
        const content = customContent(event.message)
        if (content.length) {
          const messageId = `custom-${++this.customs}`
          for (const block of content) this.update({ sessionUpdate: 'agent_message_chunk', messageId, content: block })
        }
        return this.endReply(event.message)
      }
      case 'tool_execution_start': {
        if (typeof event.toolCallId !== 'string' || typeof event.toolName !== 'string') return
        this.reply = undefined
        this.startedTools.add(event.toolCallId)
        this.update({
          sessionUpdate: 'tool_call',
          toolCallId: event.toolCallId,
          name: event.toolName,
          title: toolTitle(event.toolName, event.args),
          kind: TOOL_KINDS[event.toolName] ?? 'other',
          status: 'in_progress',
          rawInput: event.args,
        })
        return
      }
      case 'tool_execution_update':
      case 'tool_execution_end': {
        if (typeof event.toolCallId !== 'string') return
        const end = event.type === 'tool_execution_end'
        if (end) this.startedTools.delete(event.toolCallId)
        const result = end ? event.result : event.partialResult
        const output = clipOutput(resultText(result), !end)
        const outputWithoutFiles = resultWithoutFiles(result)
        this.update({
          sessionUpdate: 'tool_call_update',
          toolCallId: event.toolCallId,
          ...(end ? { status: event.isError === true ? 'failed' : 'completed' } : {}),
          ...(output ? { content: [{ type: 'content', content: { type: 'text', text: output } }] } : {}),
          ...(output && outputWithoutFiles !== undefined ? { outputWithoutFiles } : {}),
        })
        return
      }
      case 'compaction_start': {
        this.reply = undefined
        if (turn?.compaction) turn.compaction.reported = true
        this.compactionId = randomUUID()
        this.compactionStartedAt = Date.now()
        const trigger = event.reason === 'auto' || event.reason === 'manual' ? event.reason : undefined
        this.update({
          sessionUpdate: 'compaction_update',
          compactionId: this.compactionId,
          status: 'in_progress',
          ...(trigger ? { latchCompaction: { trigger } } : {}),
        })
        return
      }
      case 'compaction_end': {
        const compactionId = this.compactionId ?? randomUUID()
        const durationMs = this.compactionStartedAt !== undefined ? Math.max(0, Date.now() - this.compactionStartedAt) : undefined
        this.compactionId = undefined
        this.compactionStartedAt = undefined
        if (turn?.compaction) turn.compaction.reported = true
        const result = isRecord(event.result) ? event.result : undefined
        const trigger = event.reason === 'auto' || event.reason === 'manual' ? event.reason : undefined
        const beforeTokens =
          typeof result?.tokensBefore === 'number' && Number.isFinite(result.tokensBefore) && result.tokensBefore >= 0
            ? Math.round(result.tokensBefore)
            : undefined
        const afterTokens =
          typeof result?.estimatedTokensAfter === 'number'
          && Number.isFinite(result.estimatedTokensAfter)
          && result.estimatedTokensAfter >= 0
            ? Math.round(result.estimatedTokensAfter)
            : undefined
        // pi puts its own "Compaction failed: " before the reason, which the row already says.
        const failed = typeof event.errorMessage === 'string' ? event.errorMessage.replace(/^Compaction failed: /u, '') : undefined
        if (event.aborted !== true && failed === undefined && turn) turn.compacted = true
        const metrics = {
          ...(trigger ? { trigger } : {}),
          ...(beforeTokens !== undefined ? { beforeTokens } : {}),
          ...(afterTokens !== undefined ? { afterTokens } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        }
        this.update({
          sessionUpdate: 'compaction_update',
          compactionId,
          status: event.aborted === true ? 'cancelled' : failed !== undefined ? 'failed' : 'completed',
          ...(Object.keys(metrics).length ? { latchCompaction: metrics } : {}),
          ...(typeof result?.summary === 'string' ? { summary: [{ type: 'text', text: result.summary }] } : {}),
          // The summary request goes to the model service, whose error can echo part of a key.
          ...(failed !== undefined ? { error: clip(redactKnownSecrets(failed), 2000) } : {}),
        })
        if (turn?.handledCompacting && !this.running) {
          turn.handledCompacting = false
          void this.settleHandled(turn)
        }
        return
      }
      case 'auto_retry_start':
        const stopped = stopsRetry(this.routed, event.errorMessage)
        if (stopped) {
          if (turn)
            turn.retryFailure =
              (typeof event.errorMessage === 'string' && event.errorMessage) || turn.errorMessage || 'pi 的模型请求失败，已停止自动重试。'
          void this.send({ type: 'abort_retry' }).catch(() => {})
        }
        return this.showRetry(event, stopped)
      // The summary of a compaction or of a branch left behind. `abort_retry` does not reach this one. Its own end says
      // nothing of how it went, which `compaction_end` does.
      case 'summarization_retry_scheduled':
        return this.showRetry(event, false)
      case 'extension_error':
        if (typeof event.error !== 'string' || !event.error) return
        this.update({
          sessionUpdate: 'notice',
          severity: 'error',
          title: clip(redactKnownSecrets(event.error), 300),
          ...(typeof event.extensionPath === 'string' ? { description: `扩展 ${clip(event.extensionPath, 500)}` } : {}),
        })
        return
      case 'thinking_level_changed':
        if (typeof event.level !== 'string' || !this.sessionId) return
        this.current.thinkingLevel = clip(event.level, 64)
        this.update({ sessionUpdate: 'config_option_update', configOptions: this.options() })
        return
      case 'session_info_changed':
        return this.named(typeof event.name === 'string' ? event.name : undefined)
      case 'extension_ui_request':
        return this.onInterface(event)
      case 'queue_update': {
        if (Array.isArray(event.steering)) {
          this.queuedSteering = event.steering.length
          if (!this.running && this.queuedSteering > 0) this.staleQueue = true
        }
        return
      }
      case 'agent_start':
        if (!turn) return this.beginOwnRun()
        this.running = true
        return
      case 'agent_end':
        this.running = false
        return
      case 'agent_settled':
        // A command's handler can run several before pi answers it, all of them one turn; a stop ends it with the first.
        if (turn?.accepted || (turn?.command && turn.cancelled)) void this.settle(event.aborted === true)
        return
      default:
        // Runs, turns, queues and the rest say nothing a session shows.
        return
    }
  }

  private showRetry(event: Record<string, unknown>, stopped: boolean): void {
    if (typeof event.errorMessage !== 'string' || !event.errorMessage) return
    this.reply = undefined
    this.update({
      sessionUpdate: 'notice',
      severity: 'warning',
      // A model service's error can echo part of a key.
      title: clip(redactKnownSecrets(event.errorMessage), 300),
      ...(!stopped && typeof event.attempt === 'number' && typeof event.maxAttempts === 'number'
        ? { description: `第 ${event.attempt} 次重试，最多 ${event.maxAttempts} 次` }
        : {}),
    })
  }

  private chunk(kind: 'agent_message_chunk' | 'agent_thought_chunk', piece: string): void {
    const messageId = this.reply?.part ? `${this.reply.id}-${this.reply.part}` : this.reply?.id
    this.update({ sessionUpdate: kind, messageId, content: { type: 'text', text: piece } })
  }

  /** The reply as pi finished it: how it ended, and its text when pi sent none of it in pieces. */
  private endReply(said: unknown): void {
    const reply = this.reply
    if (!isRecord(said) || said.role !== 'assistant') return
    if (this.turn) {
      this.turn.stopReason = typeof said.stopReason === 'string' ? said.stopReason : undefined
      if (said.stopReason === 'stop' || said.stopReason === 'length') delete this.turn.retryFailure
      this.turn.errorMessage = typeof said.errorMessage === 'string' ? said.errorMessage : undefined
    }
    if (reply && !reply.thinking) {
      const thinking = blocksText(said.content, 'thinking')
      if (thinking) this.chunk('agent_thought_chunk', thinking)
    }
    if (reply && !reply.text) {
      const written = blocksText(said.content, 'text')
      if (written) this.chunk('agent_message_chunk', written)
    }
    if (this.turn && isRecord(said.usage)) {
      const raw = said.usage
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
      const input = num(raw.input)
      const output = num(raw.output)
      const cacheRead = num(raw.cacheRead)
      const cacheWrite = num(raw.cacheWrite)
      const total = num(raw.totalTokens)
      if (input !== undefined && output !== undefined) {
        const stepUsage: TurnTokens = {
          inputTokens: input + (cacheRead ?? 0) + (cacheWrite ?? 0),
          outputTokens: output,
          ...(cacheRead !== undefined ? { cachedReadTokens: cacheRead } : {}),
          ...(cacheWrite !== undefined ? { cachedWriteTokens: cacheWrite } : {}),
        }
        const used = total ?? stepUsage.inputTokens + stepUsage.outputTokens
        const size = this.current.model?.contextWindow
        const durationMs = reply ? Math.max(0, Date.now() - reply.startedAt) : undefined
        this.update({
          sessionUpdate: CONTEXT_STEP_UPDATE,
          ...(reply?.id ? { stepKey: reply.id } : {}),
          used,
          ...(!this.routed && size ? { size } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(!this.routed ? { usage: stepUsage } : {}),
        })
      }
    }
    this.reply = undefined
  }

  /**
   * What a pi extension asks of the person. A confirmation is put to them like a permission request, any other dialog as
   * a question; where the Host asks none, the runtime shows and refuses it, and pi is told it was cancelled. A dialog
   * with a `timeout` pi answers by itself once that is over, and it drops what comes after: the card goes just before, and
   * the dismissal pi gets then is what its own timeout answers. An extension that aborts its dialog tells nobody, so that
   * card stays until the turn ends.
   */
  private onInterface(event: Record<string, unknown>): void {
    const id = event.id
    const method = event.method
    if (typeof id !== 'string' || typeof method !== 'string') return
    let expiry: NodeJS.Timeout | undefined
    const answer = (reply: Record<string, unknown>) => {
      clearTimeout(expiry)
      this.process.write({ type: 'extension_ui_response', id, ...reply })
    }
    if (method === 'setStatus') {
      if (event.statusKey !== GATE_COMMAND || !this.gateCommand) return
      const level = typeof event.statusText === 'string' ? event.statusText : undefined
      this.gateReport?.resolve()
      // Asked by nobody, it is the extension starting again, back at its first level.
      if (this.asking === 0) {
        this.restarted = true
        if (this.level === 'plan' && level === GATE_START && this.sessionId) return this.holdPlan()
      }
      if (level === this.level) return
      this.level = level !== undefined && (GATE_LEVELS as readonly string[]).includes(level) ? level : undefined
      // A change Latch did not ask for is reported like any mode the agent changed itself; the runtime judges it.
      if (this.asking === 0) this.update({ sessionUpdate: 'config_option_update', configOptions: this.options() })
      return
    }
    if (method === 'notify') {
      const severity = typeof event.notifyType === 'string' ? event.notifyType : 'info'
      // Before it is cut into notices: a secret across a cut would no longer be found.
      if (typeof event.message === 'string')
        for (const { title, description } of piNotices(this.redact(event.message))) this.notice(severity, title, description)
      return
    }
    if (method !== 'confirm' && !DIALOGS.has(method)) return
    // pi reads 0 as no timeout. One that ends before anybody could answer is not put to the person.
    const timeout = typeof event.timeout === 'number' && event.timeout !== 0 ? event.timeout : undefined
    if (!this.sessionId || this.refused || (timeout !== undefined && timeout <= DIALOG_MARGIN_MS)) return answer({ cancelled: true })
    if (timeout !== undefined) {
      const withdraw = () => this.handlers.notification('$/cancel_request', { requestId: `ui-${id}` })
      // As in pi, whose timer it is, one longer than a timer holds is over at once.
      expiry = setTimeout(withdraw, timeout - DIALOG_MARGIN_MS)
      expiry.unref()
    }
    const gated = method === 'confirm' ? gateAsk(event.message) : undefined
    // Asked by extensions that started over, before they took 只看不改 again: that level blocks what it asks about.
    if (gated && this.restoring) return answer({ cancelled: true })
    if (gated) {
      // The gate blocks before execution: mark the call pending while awaiting approval so a stop or crash is not
      // misreported as TOOL_OUTCOME_UNKNOWN, then mark it in_progress once allowed.
      if (this.startedTools.has(gated.toolCallId))
        this.update({ sessionUpdate: 'tool_call_update', toolCallId: gated.toolCallId, status: 'pending' })
      this.handlers
        .request(
          'session/request_permission',
          {
            sessionId: this.sessionId,
            toolCall: {
              toolCallId: gated.toolCallId,
              name: gated.toolName,
              title: toolTitle(gated.toolName, gated.input),
              kind: TOOL_KINDS[gated.toolName] ?? 'other',
              status: 'pending',
              rawInput: gated.input,
            },
            options: CONFIRM_OPTIONS,
          },
          `ui-${id}`,
        )
        .then(
          result => {
            const outcome = isRecord(result) && isRecord(result.outcome) ? result.outcome : {}
            const chosen = outcome.outcome === 'selected' ? outcome.optionId : undefined
            if (chosen === 'yes') this.update({ sessionUpdate: 'tool_call_update', toolCallId: gated.toolCallId, status: 'in_progress' })
            answer(chosen === undefined ? { cancelled: true } : { confirmed: chosen === 'yes' })
          },
          () => answer({ cancelled: true }),
        )
      return
    }
    if (method === 'confirm') {
      const turn = this.turn
      const toolCallId = `confirm-${clip(id, 200)}`
      const title = clip(typeof event.title === 'string' && event.title ? event.title : 'pi 扩展请求确认', 500)
      this.handlers
        .request(
          'session/request_permission',
          {
            sessionId: this.sessionId,
            toolCall: {
              toolCallId,
              title,
              kind: 'other',
              status: 'pending',
              ...(typeof event.message === 'string' ? { rawInput: { message: event.message } } : {}),
            },
            options: CONFIRM_OPTIONS,
          },
          `ui-${id}`,
        )
        .then(
          result => {
            const outcome = isRecord(result) && isRecord(result.outcome) ? result.outcome : {}
            const chosen = outcome.outcome === 'selected' ? outcome.optionId : undefined
            answer(chosen === undefined ? { cancelled: true } : { confirmed: chosen === 'yes' })
            // Only patch a tool row created during an active turn when the person explicitly answered; leave cancelled
            // rows in their cancelled state and never invent a row outside a turn.
            if (turn && chosen !== undefined)
              this.update({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: chosen === 'yes' ? 'completed' : 'failed',
              })
          },
          () => {
            answer({ cancelled: true })
            // Withdrawn while the turn goes on: pi went on as with a no, and the row must not say it still waits.
            if (turn && this.turn === turn) this.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' })
          },
        )
      return
    }
    const prefill = method === 'editor' && typeof event.prefill === 'string' ? event.prefill : undefined
    if (privateQuestion(event) || (prefill && (prefill.length > 2000 || redactKnownSecrets(prefill) !== prefill))) {
      this.update({
        sessionUpdate: 'notice',
        severity: 'warning',
        title: 'pi 请求填写敏感字段或预填内容过长，已跳过本次提问。',
      })
      answer({ cancelled: true })
      return
    }
    // A choice or words of the person's: the same question card as any agent's question (ACP's form elicitation).
    // Within the question card's limits for a prompt (2000), a label (1000), options count (20) and option label (500).
    const trimmedTitle = typeof event.title === 'string' ? event.title.trim() : ''
    const title = trimmedTitle ? truncateUnits(trimmedTitle, 1000) : 'pi 扩展的提问'
    const options = Array.isArray(event.options)
      ? event.options.filter((item): item is string => typeof item === 'string').slice(0, 20)
      : []
    if (method === 'select' && !options.length) {
      answer({ cancelled: true })
      return
    }
    const boundedOptionNames =
      method === 'select' && options.some(option => option.length > 500 || !option.trim())
        ? options.map((option, index) => truncateUnits(option.trim(), 500) || `选项 ${index + 1}`)
        : undefined
    const placeholder = method === 'input' && typeof event.placeholder === 'string' ? event.placeholder.trim() : ''
    // Behind the question, since the form has no hint for a field; the title already fills most of a label's 1000.
    const hint = truncateUnits(placeholder, Math.min(PLACEHOLDER_LIMIT, 999 - title.length))
    this.handlers
      .request(
        'elicitation/create',
        {
          sessionId: this.sessionId,
          mode: 'form',
          message: title,
          requestedSchema: {
            type: 'object',
            properties: {
              value:
                method === 'select'
                  ? { type: 'string', title, enum: options, ...(boundedOptionNames ? { enumNames: boundedOptionNames } : {}) }
                  : {
                      type: 'string',
                      title,
                      ...(hint ? { description: hint } : {}),
                      ...(prefill ? { initialText: prefill } : {}),
                    },
            },
            required: ['value'],
          },
        },
        `ui-${id}`,
      )
      .then(
        result => {
          const content = isRecord(result) && result.action === 'accept' && isRecord(result.content) ? result.content : undefined
          const value = typeof content?.value === 'string' ? content.value : undefined
          // A choice is one of pi's own: words of the person's own do not answer a select, and the session says so.
          if (value !== undefined && method === 'select' && !options.includes(value))
            this.update({
              sessionUpdate: 'notice',
              severity: 'warning',
              title: `pi 的这道选择题只收它列出的选项，写的话没有交给它：「${clip(title, 200)}」`,
            })
          answer(value !== undefined && (method !== 'select' || options.includes(value)) ? { value } : { cancelled: true })
        },
        () => answer({ cancelled: true }),
      )
  }

  /**
   * The stricter level again on extensions that started over, which only ask: the run that made them can go on at once.
   * Latch hears of the wider level only when pi does not take the stricter one back.
   */
  private holdPlan(): void {
    this.restoring = this.runGate('plan', STATS_TIMEOUT_MS)
      .catch(() => {
        this.level = GATE_START
      })
      .then(() => {
        this.restoring = undefined
        if (this.level !== 'plan') this.update({ sessionUpdate: 'config_option_update', configOptions: this.options() })
      })
  }

  private release(): void {
    const held = this.held ?? []
    this.held = undefined
    for (const record of held) this.onRecord(record)
  }

  private onClosed(info: ExitInfo): void {
    // Everything pi wrote before it exited is read before the exit is.
    while (this.held) this.release()
    const closed = new ConnectionClosed(info)
    this.gateReport?.reject(closed)
    for (const entry of this.pending.values()) {
      entry.cleanup()
      entry.reject(closed)
    }
    this.pending.clear()
    clearTimeout(this.refusal)
    this.early = undefined
    this.refused = false
    const turn = this.turn
    this.turn = undefined
    this.waiting?.wake()
    for (const steer of turn?.steers ?? []) steer.report?.('unknown')
    turn?.reject(closed)
    this.handlers.exit(info)
  }
}
