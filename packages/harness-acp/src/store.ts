import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { z } from 'zod'
import {
  CONTEXT_EVENT_LIMIT,
  CONTEXT_WINDOW_STEP_LIMIT,
  COST_CURRENCIES,
  FILE_OBSERVATION_REASONS,
  GATEWAY_LOSSES,
  MAX_MODEL_FALLBACKS,
  MODEL_WIRES,
  OWN_TURN_CAUSES,
  isFileChange,
  type FileChange,
  isFileMention,
  isFileReference,
  type FileMention,
  isAttachmentRef,
  isLatchUiDocument,
  isMcpAppMeta,
  opensTurn,
  readSessionCommands,
  readSessionSkills,
  type AttachmentRef,
  type LatchUiDocument,
  type McpAppMeta,
  type SessionSkill,
} from '@latch-code/protocol'
import type { ModelRoute } from '@latch-code/sdk'
import type {
  AgentBrief,
  AgentNote,
  ContextCompactionEvent,
  ContextWindowStep,
  Message,
  SessionCommand,
  SessionGoal,
  PlanEntry,
  SessionConfigOption,
  DriverTaskSummary,
  HarnessCatalogue,
  HarnessQuota,
  TokenUsage,
  UsageReport,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import {
  blockingSection,
  bootId,
  deepFreeze,
  freezeLoadedRows,
  frozenRows,
  nameRow,
  rowName,
  pidNamespace,
  SessionFilesError,
  sessionLogs,
  sha256Hex,
  timedSync,
  type AtomicWriteFs,
  type LogCommit,
  type LogRecord,
  type RowName,
} from '@latch-code/core/node-kit'
import { ERROR_CODE, runEndSchema } from '@latch-code/core/run-end'
import type { ConfigSource } from './mapping.ts'
import { sessionGoal } from './protocol.ts'
import { harnessQuota } from './quota.ts'
import { contextBreakdown, contextCompaction, contextEpoch, contextSource } from './context-telemetry.ts'
import { suggestedItemId, suggestedQuestions } from './questions.ts'
import type { StoredRow } from './rows.ts'
import { unsettled } from './subagents.ts'

interface LiveDraft {
  id: string
  text: string
  reasoning?: string
  createdAt: string
  /** As on the row it would have settled into (`Message.codexPhase`). */
  codexPhase?: Message['codexPhase']
}

export interface AcpRecord {
  /** Absent until session/new succeeds. */
  acpSessionId?: string
  /** Explicit per-session opt-in for bounded automatic continuation when a turn hits `max_tokens`. */
  autoContinue?: boolean
  cwd: string
  /** Draft project identity for command suggestions, including profiles that do not take additional folders. */
  commandContext?: { workspaceId?: string }
  agentVersion?: string
  /** Number of prompts sent in this task; scopes tool message IDs. */
  turnSeq: number
  /**
   * The reply being streamed when this file was written, before it settled into a row: what a restart turns into the
   * interrupted turn's last message, under the same ID. Storage only; readers get the live text from the run.
   */
  liveDraft?: LiveDraft
  /** Advances on an explicit successful compaction or when Latch starts a fresh context. */
  contextEpoch?: number
  /** The agent's first-turn block until a turn has actually carried it to the engine. */
  brief?: AgentBrief
  /** The latest digest note the Host gave (`AgentExecutionContext.note`), until a turn carries it. */
  note?: AgentNote
  /** The key of the last note a turn of this context carried; a fresh context forgets it. */
  noteSent?: string
  /** Whether `config` came from `configOptions` or the legacy `models`/`modes` fields. */
  configSource?: ConfigSource
  legacySelectors?: string[]
  /** The agent offered session/delete when this session was last bound, so removal may start it to ask. */
  deletable?: boolean
  /**
   * What the harness's own settings decide beside Latch's mode, as read when this session was last bound: OpenCode's
   * saved 「总是允许」 of the project, whether pi trusts the project's `.pi`. Display only, short lines.
   */
  permissionFacts?: string[]
  /** Launch fingerprint the owner confirmed. Absent on sessions created before it existed; those cannot continue. */
  launchHash?: string
  /**
   * The definition's part of `launchHash`, without the project configuration, to tell which of the two changed.
   * Absent on sessions confirmed before project configuration counted, whose `launchHash` is only that part.
   */
  definitionHash?: string
  /**
   * The owner-confirmed execution identity (`resolvedCommand`, `args`, `definitionEnv`, `accountDirectory`,
   * `sharedSessions`, `presetId`), decoupled from Host profile version / `inheritEnv` / dynamic `programs` / `runningCode`.
   */
  bindingHash?: string
  /** Mode the owner chose through Latch; overrides the profile's expected mode. */
  expectedMode?: string
  /**
   * How far the harness may go back by itself from a stricter mode: the mode chosen in Latch, once a command of the
   * harness's own (`/plan`) set `expectedMode`, or without a chosen one the mode the harness itself left.
   */
  modeLimit?: string
  /** The mode the session had until the person chose `expectedMode`: where it may go back to once they approve a plan. */
  modeBefore?: string
  /** For each opaque Codex member, the Host's hash of its last observed work turn. */
  codexMemberTurns?: Record<string, string>
  /** Process-level permission selection included in this session's launch fingerprint. */
  launchMode?: string
  /** A Host-owned per-model generation setting written into a private process configuration. */
  launchThinking?: { model: string; value: string }
  /** The agent changed its own mode beyond the expected one; the session no longer accepts input. */
  drift?: { at: string; observed: string }
  /** Preset whose permission profile applied when the session was created. */
  profilePresetId?: string
  /**
   * The real paths of the folders the agent receives besides `cwd`, in order, and how (`folderVia`). Both are part of
   * the launch on record; absent when the session passes no other folder.
   */
  folders?: string[]
  folderVia?: 'acp' | 'args'
  /** The session has an agent's skills in its own folder, served to the engine read-only. */
  skills?: true
  /** Its agent may propose memories through the skills server (`proposals.jsonl` in that directory). */
  proposals?: true
  /** Its agent may propose for the board through the same server and file (`CreateTaskInput.workProposals`). */
  workProposals?: true
  /** Started as a member of a team (`CreateTaskInput.teamMember`): its server lists the member's tools from the start. */
  teamMember?: true
  /** Host enabled Latch Generative UI (`render_ui` + built-in guide) on this session. */
  generativeUi?: true
  pluginCreation?: true
  /** How many lines of that file the Host has been handed. */
  proposalsRead?: number
  /** Byte offset in that file just past the last line handed over. */
  proposalsOffset?: number
  /** Lines taken and then cleared from the file; they still count toward the session's limit. */
  proposalsCleared?: number
  /** The rounds file of the team tools (`send_to_members`): lines handed to the Host, the byte past them, lines cleared. */
  roundsRead?: number
  roundsOffset?: number
  roundsCleared?: number
  /** A scheduled run: whatever it proposes is external, and its idle process is reclaimed as a Code session's. */
  unattended?: true
  /**
   * What the draft chose, set before the first prompt and dropped once set. `category` and `label` are what the catalogue
   * said when the session was created, to name a choice the agent no longer offers.
   */
  startConfig?: StartChoice[]
  /** The gateway route the session started on, which the launch fingerprint covers. */
  route?: ModelRoute
  /** The route's model was chosen on the agent's session; until then the next bind chooses it. */
  routeModelSet?: true
  /** A route's thinking value requiring continuity; an unsupported report cannot silently replace it with a default. */
  routeThinking?: string
  /**
   * A move to another route under way: the route it left, written in the same step as the new one and dropped once the
   * move is done (or, for a session carried onto another provider, once the agent's new session is on record). Found on
   * start, the move did not finish, and the session goes back to this route.
   */
  routeMove?: { route?: ModelRoute; launchHash: string; routeModelSet?: true; model?: string; serviceModel?: string }
  /** A prompt asked for a new context and no user message has been recorded on the agent's new session yet. */
  contextCleared?: true
  /** Outside content reached this context by a way no tool row shows (`Bridge.markOutsideContent`); gone when it starts over. */
  outsideRead?: true
  /** The agent's sessions from before each new context, which removing the task deletes too. */
  earlierSessionIds?: string[]
  /**
   * A fork of another session of this driver (`CreateTaskInput.fork`): tried as the agent's own fork when the session
   * first opens, and dropped when it cannot be, so the first prompt sends the Host's text record. `native` once the
   * agent forked, from then on the first prompt leaves the text record out.
   */
  fork?: { taskId: string; upToMessageId: string; prefixLength: number; instead?: string; native?: true }
  /**
   * Brought in from the agent's own session `agentSessionId`, which Latch did not start: removing the task, or clearing
   * its context, never deletes that session in the agent. `cwd`: the real path of `AcpRecord.cwd` when it was brought in;
   * every start, resume and prompt requires it unchanged and inside the primary folder (409 `workspace-changed`).
   */
  imported?: { agentSessionId: string; cwd: string }
  /** Text that goes before the first message (`CreateTaskInput.seed`), until a turn has recorded it. */
  seed?: string
  /** `seed` is the record an account move sent along, from the account of this name (`Message.accountSeed`). */
  seedFrom?: string
  /** The definition the session runs as when it is not the owner (`DriverTaskSummary.account`). */
  account?: string
  /** Native sessions of this task that live in another account's store, by ID: removing the task deletes them there. */
  sessionAccounts?: Record<string, string>
  /**
   * On a session running as another account: what the owner's launch was when it moved, without the account, so a move
   * back still checks the launch when that account is gone.
   */
  accountBase?: string
  /**
   * A move to another account under way: what the session ran as before, written with the new account and dropped once
   * the move is done. Found on start, the move did not finish, and the session goes back.
   */
  accountMove?: {
    account?: string
    acpSessionId?: string
    launchHash: string
    accountBase?: string
    seed?: string
    seedFrom?: string
  }
  /** Initial user message context waiting on an idle team lead (`CreateTaskInput.teamLeadWait`), sent on its first real turn. */
  leadContext?: string
  leadAttachments?: AttachmentRef[]
  /** Latest session-scoped token total reported for `acpSessionId`, so later turns and native forks subtract what came before. */
  sessionUsage?: TokenUsage
  /** Tokens of `acpSessionId` from before this task (an imported session or a native fork), excluded from `summary.usage`. */
  sessionOriginUsage?: TokenUsage
  /** `acpSessionId` began with turns Latch never measured; the first session-scoped report becomes `sessionOriginUsage`. */
  sessionUnmeasuredOrigin?: true
  /** Session-scoped cost before this task began on `acpSessionId`. */
  sessionCost?: { amount: number; currency: string }
  /** Tokens accumulated by earlier contexts of this task before `clearContext` opened a new session. */
  priorContextsUsage?: TokenUsage
  /** Session-scoped totals after recent user messages of `acpSessionId`, for native forks at an earlier turn. */
  turnSessionTotals?: Record<string, { usage?: TokenUsage; cost?: { amount: number; currency: string } }>
}

export interface StartChoice {
  configId: string
  value: string
  category?: string
  label?: string
}

/** The catalogue of one definition, with what it was learned from. */
export interface AcpCatalogue extends HarnessCatalogue {
  definitionHash: string
  configHash?: string
  launchHash: string
  agentVersion?: string
}

export interface AcpTask<Row = Message> {
  summary: DriverTaskSummary
  messages: Row[]
  commands?: SessionCommand[]
  skills?: SessionSkill[]
  skillsTruncated?: true
  plan?: PlanEntry[]
  goal?: SessionGoal
  config?: SessionConfigOption[]
  /** The agent's latest report of its context window and cost. */
  usageReport?: UsageReport
  windowSteps?: ContextWindowStep[]
  contextEvents?: ContextCompactionEvent[]
  revision: number
  acp: AcpRecord
}

/** A deleted task keeps its creation receipt so a retried create is answered instead of repeated. */
export interface AcpReceipt {
  taskId: string
  payloadHash: string
  kind: 'create' | 'prompt' | 'steer'
  deleted?: boolean
  /** A steer: `sending` until the agent answers, and for good when no answer came. */
  steer?: 'sending' | 'injected' | 'prompt-required'
}

/** What `initialize` said the agent takes in a prompt, for the definition it started with. */
export interface AcpPromptCapabilities {
  definitionHash: string
  images: boolean
  embeddedContext: boolean
  at: string
}

/** The last read of a definition's catalogue without a turn; a harness read once by selection is not read so again. */
export interface AcpCatalogueRead {
  definitionHash: string
  configHash?: string
  at: string
  ok: boolean
  message?: string
  /** The failure's `AppError` code. */
  code?: string
}

/**
 * What a catalogue read in a private empty folder learned of the definition's own commands and skills, without any
 * project configuration or session context. `commands: null` records that the read completed with no command report.
 */
export interface AcpOwnCommands {
  definitionHash: string
  configHash?: string
  reportedAt: string
  commands: SessionCommand[] | null
  skills?: SessionSkill[]
  skillsTruncated?: true
}

/**
 * What a session on a model of a service through the gateway reported of the options that follow the model, kept for
 * drafts on the same pair: only under the definition it ran and the service's declaration it ran with
 * (`declarationHash`, see `serviceDeclarationHash`), so a change to either leaves it unused.
 */
export interface AcpServiceOptions {
  definitionHash: string
  providerId: string
  model: string
  declarationHash: string
  options: SessionConfigOption[]
  reportedAt: string
}

/**
 * What a session's head record says of its rows, so that they can stay on disk. Kept from the rows that change; a build
 * that does not know it leaves it out when it writes the record, and the rows are then read again.
 */
export interface RowFacts {
  /** Where rows stand whose work no record says is over: a start settles them. */
  open?: number[]
  /** How many rows have attachments. */
  attachments?: number
  /** The last row that opened a turn, its plan, and how many such rows have one. */
  opener?: number
  plan?: PlanEntry[]
  plans?: number
}

/** Its rows are read back as plain data; a runtime that shares them with readers holds them as `StoredRow`. */
export interface AcpState<Row = Message> {
  version: 1
  tasks: Record<string, AcpTask<Row>>
  receipts: Record<string, AcpReceipt>
  catalogue?: AcpCatalogue
  /** Newest first, bounded (`MAX_SERVICE_OPTIONS`). */
  serviceOptions?: AcpServiceOptions[]
  catalogueRead?: AcpCatalogueRead
  ownCommands?: AcpOwnCommands
  promptCapabilities?: AcpPromptCapabilities
  /** Model IDs a person typed, for every definition of this harness. */
  customModels?: string[]
  /** The subscription's limits as the program last said them, for the definition that said them: shown after a restart. */
  quota?: AcpQuota
}

interface AcpQuota {
  definitionHash: string
  value: HarnessQuota
}

const usage = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  reasoningTokens: z.number().optional(),
})
// What a turn's model requests cost, when the Host knew, and a budget's state: amounts and enums only.
const spendSchema = z.object({
  cost: z
    .array(z.object({ currency: z.enum(COST_CURRENCIES), micros: z.number().nonnegative(), priced: z.literal(true).optional() }))
    .max(COST_CURRENCIES.length)
    .optional(),
  budget: z.enum(['near', 'over']).optional(),
})
const count = z.number().int().nonnegative()
const routedTurn = z.object({
  requests: count,
  dropped: z.array(z.enum(GATEWAY_LOSSES)).max(GATEWAY_LOSSES.length).optional(),
  chosen: z.string().max(200).optional(),
  models: z
    .array(
      z.object({
        model: z.string().max(200),
        used: z.string().max(200).optional(),
        requests: count,
        failed: count.optional(),
        measured: count.optional(),
        open: count.optional(),
        usage: usage.optional(),
        provider: z.string().max(128).optional(),
        fallback: count.optional(),
      }),
    )
    .max(16),
  spend: spendSchema.optional(),
})
const toolDetail = z.object({
  kind: z.enum(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'other']).optional(),
  title: z.string().optional(),
  input: z.string().optional(),
  output: z.string().optional(),
  exitCode: z.number().int().optional(),
  outputWithoutFiles: z.string().optional(),
  locations: z.array(z.string()).optional(),
  actions: z
    .array(z.object({ kind: z.enum(['read', 'list', 'search']), path: z.string().optional(), query: z.string().optional() }))
    .max(16)
    .optional(),
  diffs: z
    .array(
      z.object({
        path: z.string(),
        oldText: z.string().optional(),
        newText: z.string(),
        previous: z.enum(['none', 'text', 'unavailable']).optional(),
      }),
    )
    .optional(),
  decision: z
    .object({
      outcome: z.enum(['allowed', 'rejected', 'expired', 'cancelled']),
      at: z.string(),
      via: z.enum(['this-mac', 'other-device']).optional(),
      subagentStopped: z.literal(true).optional(),
    })
    .optional(),
  judged: z.object({ by: z.string(), outcome: z.enum(['approved', 'denied', 'none', 'unasked']) }).optional(),
  blocked: z.object({ by: z.string(), source: z.enum(['model', 'rule']), reason: z.string().optional() }).optional(),
  plan: z
    .string()
    .max(64 * 1024)
    .optional(),
  imageGeneration: z.literal(true).optional(),
  ui: z.custom<LatchUiDocument>(isLatchUiDocument).optional(),
  mcpApp: z.custom<McpAppMeta>(isMcpAppMeta).optional(),
})
const planEntry = z.object({
  content: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed', 'skipped', 'failed']),
  priority: z.enum(['high', 'medium', 'low']).optional(),
  note: z.string().max(1000).optional(),
})
const agentBrief = z.object({
  segments: z.array(z.object({ source: z.enum(['latch', 'user', 'inferred', 'material']), text: z.string() })),
})
// Its steps are messages, and may hold its own subagents.
const subagentStats = z.object({
  toolCount: count.optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  usage: usage.optional(),
})
const subagent: z.ZodType = z.lazy(() =>
  z.object({
    title: z.string(),
    role: z.string().max(128).optional(),
    model: z.string().max(200).optional(),
    workspaceMode: z.enum(['inherit', 'branch', 'share', 'worktree']).optional(),
    observability: z.enum(['streamed', 'envelope']).optional(),
    async: z.literal(true).optional(),
    description: z.string().optional(),
    prompt: z.string().max(16_384).optional(),
    result: z.string().max(65_536).optional(),
    error: z.string().max(4_096).optional(),
    stats: subagentStats.optional(),
    continuationOf: z.string().max(256).optional(),
    team: z
      .object({
        id: z.string().max(128),
        memberId: z.string().max(128),
        userMessageId: z.string().max(128).optional(),
        result: z.string().max(16_000).optional(),
        failure: z.string().max(2_000).optional(),
      })
      .optional(),
    status: z.enum(['running', 'waiting', 'done', 'failed', 'cancelled', 'unknown']).optional(),
    steps: z.array(message),
    truncated: z.literal(true).optional(),
  }),
)
const message = z.object({
  agentBrief: agentBrief.optional(),
  origin: z.enum(['mcp-prompt', 'conversation-reference', 'agent-mention', 'personal-chat-history', 'project-session-lookup']).optional(),
  personalChatInput: z.enum(['direct', 'other']).optional(),
  fileRefs: z.array(z.custom<FileMention>(isFileReference)).max(32).optional(),
  outputs: z.array(z.custom<FileChange>(isFileChange)).max(1000).optional(),
  outputsPending: z.literal(true).optional(),
  outputsTruncated: z.literal(true).optional(),
  outputsReason: z.enum(FILE_OBSERVATION_REASONS).optional(),
  outputsUnavailable: z.literal(true).optional(),
  attachments: z.array(z.custom<AttachmentRef>(isAttachmentRef)).max(8).optional(),
  id: z.string(),
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  text: z.string(),
  requestId: z.string().optional(),
  queuedAt: z.string().optional(),
  teamRequest: z.literal(true).optional(),
  steered: z.literal(true).optional(),
  steerDelivery: z.enum(['pending', 'consumed', 'not-delivered', 'unknown']).optional(),
  steerWaitsFor: z.literal('command').optional(),
  freshContext: z.literal(true).optional(),
  nativeFork: z.literal(true).optional(),
  ownTurn: z.object({ cause: z.enum(OWN_TURN_CAUSES).catch('other'), after: z.string().max(128).optional() }).optional(),
  imported: z.literal(true).optional(),
  toolName: z.string().optional(),
  codexPhase: z.enum(['commentary', 'partial_answer', 'final_answer', 'unknown', 'unconfirmed']).optional(),
  suggestedQuestions: suggestedQuestions.optional().catch(undefined),
  suggestedItemId: suggestedItemId.optional().catch(undefined),
  questionReplyTo: z.string().min(1).max(256).optional(),
  proposedPlan: z.literal(true).optional(),
  state: z.enum(['queued', 'awaiting-approval', 'running', 'completed', 'failed', 'cancelled']).optional(),
  interrupted: z.literal(true).optional(),
  errorCode: z.string().regex(ERROR_CODE).optional(),
  resetsAt: z.string().max(64).optional(),
  reasoning: z.string().optional(),
  tool: toolDetail.optional(),
  usage: usage.optional(),
  createdAt: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  reasoningMs: z.number().nonnegative().optional(),
  model: z.string().optional(),
  providerId: z.string().optional(),
  thinking: z.string().max(200).optional(),
  turn: z
    .object({
      endedAt: z.string().optional(),
      activeMs: z.number().nonnegative().optional(),
      waitMs: z.number().nonnegative().optional(),
      contextWindow: z
        .object({
          at: z.string(),
          used: z.number().nonnegative(),
          size: z.number().positive().optional(),
          source: contextSource.optional(),
          epoch: contextEpoch.optional(),
          breakdown: contextBreakdown.optional(),
        })
        .optional(),
      routed: routedTurn.optional(),
      usage: usage.optional(),
      stream: z.object({ outputTokens: z.number().positive(), ms: z.number().positive() }).optional(),
      plan: z.array(planEntry).optional(),
    })
    .optional(),
  turnId: z.string().max(128).optional(),
  subagent: subagent.optional(),
  accountSeed: z.object({ from: z.string().max(200), prefixLength: z.number().int().nonnegative() }).optional(),
})
const configOption = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['select', 'boolean']).optional(),
  category: z.string().optional(),
  description: z.string().optional(),
  source: z.literal('launch').optional(),
  currentValue: z.string(),
  options: z.array(
    z.object({
      value: z.string(),
      name: z.string(),
      description: z.string().optional(),
      unavailable: z.string().optional(),
      group: z.string().optional(),
    }),
  ),
})
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const catalogue = z.object({
  definitionHash: hash,
  configHash: hash.optional(),
  launchHash: hash,
  agentVersion: z.string().optional(),
  options: z.array(configOption),
  perModel: z.array(z.object({ model: z.string(), options: z.array(configOption) })),
  reportedAt: z.string(),
  source: z.enum(['session', 'check']),
  cliStartMode: z.string().min(1).max(256).optional(),
})
const serviceOptions = z.object({
  definitionHash: hash,
  providerId: z.string().min(1).max(256),
  model: z.string().min(1).max(256),
  declarationHash: hash,
  options: z.array(configOption),
  reportedAt: z.string(),
})
const catalogueRead = z.object({
  definitionHash: hash,
  configHash: hash.optional(),
  at: z.string(),
  ok: z.boolean(),
  message: z.string().optional(),
  code: z.string().max(100).optional(),
})
const promptCapabilities = z.object({ definitionHash: hash, images: z.boolean(), embeddedContext: z.boolean(), at: z.string() })
const startChoice = z.object({
  configId: z.string(),
  value: z.string(),
  category: z.string().optional(),
  label: z.string().optional(),
})
/**
 * A route's protocol as it may be on disk: `gemini` is one Latch no longer forwards. A session saved with it still
 * reads back, so the file opens and nothing in it is lost; continuing it is refused where a route is opened.
 */
const storedWire = z.enum([...MODEL_WIRES, 'gemini'])

const storedRoute = z.object({
  providerId: z.string().min(1).max(128),
  model: z.string().min(1).max(200),
  wire: storedWire,
  upstream: storedWire.optional(),
  origin: z.string().min(1).max(300),
  fallbacks: z
    .record(
      z.string().min(1).max(200),
      z
        .array(
          z.object({
            providerId: z.string().min(1).max(128),
            model: z.string().min(1).max(200),
            upstream: storedWire,
            origin: z.string().min(1).max(300),
          }),
        )
        .min(1)
        .max(MAX_MODEL_FALLBACKS),
    )
    .optional(),
})
const sessionCommands = z.custom<SessionCommand[]>(value => readSessionCommands(value) !== undefined)
const ownCommands = z.object({
  definitionHash: hash,
  configHash: hash.optional(),
  reportedAt: z.string(),
  commands: sessionCommands.nullable(),
  skills: z.custom<SessionSkill[]>(value => readSessionSkills(value) !== undefined).optional(),
  skillsTruncated: z.literal(true).optional(),
})
const rowFacts = z.object({
  open: z.array(count).optional(),
  attachments: count.optional(),
  opener: count.optional(),
  plan: z.array(planEntry).optional(),
  plans: count.optional(),
})
const taskSchema = z.object({
  /** Whatever it says is a copy: one that does not read back is taken from the rows again. */
  rows: rowFacts.optional().catch(undefined),
  summary: z.object({
    id: z.string(),
    title: z.string(),
    updatedAt: z.string(),
    createdAt: z.string().optional(),
    status: z.enum(['idle', 'running', 'waiting-approval', 'cancelled', 'failed', 'interrupted']),
    cwd: z.string().optional(),
    model: z.string().optional(),
    mode: z.enum(['chat', 'agent']).optional(),
    usage: usage.optional(),
    permissionDrift: z.literal(true).optional(),
    commandsVersion: z.string().uuid().optional(),
    workspaceId: z.string().optional(),
    folders: z.array(z.object({ id: z.string(), path: z.string() })).optional(),
    folderAccess: z.enum(['all', 'primary']).optional(),
    runId: z.string().min(1).max(128).optional(),
    runOutcome: z.enum(['completed', 'failed', 'cancelled', 'interrupted']).optional(),
    runEnd: runEndSchema.optional(),
    agent: z.strictObject({ customAgentId: z.string().min(1).max(128) }).optional(),
    agentPrivate: z.literal(true).optional(),
    account: z.string().min(1).max(128).optional(),
    modelRoute: z
      .object({
        providerId: z.string().min(1).max(128),
        model: z.string().min(1).max(200),
        bypassed: z.literal(true).optional(),
        fallbacks: z
          .array(z.object({ providerId: z.string().min(1).max(128), model: z.string().min(1).max(200) }))
          .max(MAX_MODEL_FALLBACKS)
          .optional(),
      })
      .optional(),
  }),
  messages: z.array(message),
  plan: z.array(planEntry).optional(),
  // The next process reports it again, like the commands below.
  goal: sessionGoal.optional().catch(undefined),
  config: z.array(configOption).optional(),
  skills: z.custom<SessionSkill[]>(value => readSessionSkills(value) !== undefined).optional(),
  skillsTruncated: z.literal(true).optional(),
  // Suggestions the next process reports again: a list this version cannot read is not worth the session.
  commands: sessionCommands.optional().catch(undefined),
  usageReport: z
    .object({
      contextUsed: z.number().nonnegative().optional(),
      contextSize: z.number().nonnegative().optional(),
      contextSource: contextSource.optional(),
      contextEpoch: contextEpoch.optional(),
      breakdown: contextBreakdown.optional(),
      configuredContextSize: z.literal(true).optional(),
      cost: z.object({ amount: z.number().nonnegative().finite(), currency: z.string().regex(/^[A-Z]{3}$/u) }).optional(),
      at: z.string(),
    })
    .optional(),
  windowSteps: z
    .array(
      z.object({
        sequence: z.number().int().positive(),
        at: z.string(),
        turnId: z.string().max(128).optional(),
        used: z.number().nonnegative().optional(),
        size: z.number().positive().optional(),
        configuredSize: z.literal(true).optional(),
        source: contextSource.optional(),
        epoch: contextEpoch.optional(),
        usage: usage.optional(),
        durationMs: z.number().nonnegative().optional(),
        toolCalls: z.number().int().nonnegative().optional(),
        freshContext: z.literal(true).optional(),
      }),
    )
    .max(CONTEXT_WINDOW_STEP_LIMIT)
    .optional(),
  contextEvents: z.array(contextCompaction).max(CONTEXT_EVENT_LIMIT).optional(),
  revision: z.number().int().nonnegative(),
  acp: z.object({
    acpSessionId: z.string().optional(),
    autoContinue: z.boolean().optional().catch(undefined),
    cwd: z.string(),
    commandContext: z.strictObject({ workspaceId: z.string().min(1).max(256).optional() }).optional(),
    agentVersion: z.string().optional(),
    turnSeq: z.number().int().nonnegative(),
    liveDraft: z
      .object({
        id: z.string().min(1),
        text: z.string(),
        reasoning: z.string().optional(),
        createdAt: z.string(),
        codexPhase: z.enum(['commentary', 'partial_answer', 'final_answer', 'unknown', 'unconfirmed']).optional(),
      })
      .optional()
      // An aid to recovery: one that cannot be read is left out, never a reason to hold the session's file.
      .catch(undefined),
    contextEpoch: contextEpoch.optional(),
    brief: agentBrief.optional(),
    note: z.object({ key: z.string().regex(/^[0-9a-f]{64}$/u), segments: agentBrief.shape.segments }).optional(),
    noteSent: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
    configSource: z.enum(['options', 'legacy']).optional(),
    legacySelectors: z
      .array(z.enum(['mode', 'model']))
      .max(2)
      .optional(),
    deletable: z.boolean().optional(),
    permissionFacts: z.array(z.string().max(300)).max(24).optional(),
    launchHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    definitionHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    bindingHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    expectedMode: z.string().optional(),
    modeLimit: z.string().optional(),
    modeBefore: z.string().optional(),
    codexMemberTurns: z.record(z.string().regex(/^[0-9a-f]{64}$/u), z.string().regex(/^[0-9a-f]{64}$/u)).optional(),
    launchMode: z.string().optional(),
    launchThinking: z.object({ model: z.string(), value: z.string() }).optional(),
    drift: z.object({ at: z.string(), observed: z.string() }).optional(),
    profilePresetId: z.string().optional(),
    folders: z.array(z.string()).optional(),
    folderVia: z.enum(['acp', 'args']).optional(),
    skills: z.literal(true).optional(),
    /** Its agent may propose memories through the skills server; the Host has read this many of its lines. */
    proposals: z.literal(true).optional(),
    workProposals: z.literal(true).optional(),
    teamMember: z.literal(true).optional(),
    generativeUi: z.literal(true).optional(),
    pluginCreation: z.literal(true).optional(),
    proposalsRead: z.number().int().min(0).max(1000).optional(),
    proposalsOffset: z.number().int().min(0).max(1_048_576).optional(),
    proposalsCleared: z.number().int().min(0).max(1000).optional(),
    roundsRead: z.number().int().min(0).max(1000).optional(),
    roundsOffset: z.number().int().min(0).max(1_048_576).optional(),
    roundsCleared: z.number().int().min(0).max(1000).optional(),
    unattended: z.literal(true).optional(),
    startConfig: z.array(startChoice).optional(),
    route: storedRoute.optional(),
    routeModelSet: z.literal(true).optional(),
    routeThinking: z.string().max(200).optional(),
    routeMove: z
      .object({
        route: storedRoute.optional(),
        launchHash: z.string().regex(/^[0-9a-f]{64}$/),
        routeModelSet: z.literal(true).optional(),
        model: z.string().max(1024).optional(),
        serviceModel: z.string().max(200).optional(),
      })
      .optional(),
    contextCleared: z.literal(true).optional(),
    outsideRead: z.literal(true).optional(),
    earlierSessionIds: z.array(z.string()).optional(),
    fork: z
      .object({
        taskId: z.string(),
        upToMessageId: z.string(),
        prefixLength: z.number().int().nonnegative(),
        instead: z.string().optional(),
        native: z.literal(true).optional(),
      })
      .optional(),
    imported: z.object({ agentSessionId: z.string().min(1).max(512), cwd: z.string().min(1).max(4096) }).optional(),
    seed: z.string().max(1_000_000).optional(),
    seedFrom: z.string().max(200).optional(),
    account: z.string().min(1).max(128).optional(),
    sessionAccounts: z.record(z.string().max(512), z.string().min(1).max(128)).optional(),
    accountBase: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    accountMove: z
      .object({
        account: z.string().min(1).max(128).optional(),
        acpSessionId: z.string().optional(),
        launchHash: z.string().regex(/^[0-9a-f]{64}$/),
        accountBase: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        seed: z.string().max(1_000_000).optional(),
        seedFrom: z.string().max(200).optional(),
      })
      .optional(),
    leadContext: z.string().max(1_000_000).optional(),
    leadAttachments: z.array(z.custom<AttachmentRef>(isAttachmentRef)).max(8).optional(),
    sessionUsage: usage.optional(),
    sessionOriginUsage: usage.optional(),
    sessionUnmeasuredOrigin: z.literal(true).optional(),
    sessionCost: z.object({ amount: z.number().nonnegative().finite(), currency: z.string().regex(/^[A-Z]{3}$/u) }).optional(),
    priorContextsUsage: usage.optional(),
    turnSessionTotals: z
      .record(
        z.string().max(128),
        z.object({
          usage: usage.optional(),
          cost: z.object({ amount: z.number().nonnegative().finite(), currency: z.string().regex(/^[A-Z]{3}$/u) }).optional(),
        }),
      )
      .optional(),
  }),
})
const receiptSchema = z.object({
  taskId: z.string(),
  payloadHash: z.string(),
  kind: z.enum(['create', 'prompt', 'steer']),
  deleted: z.boolean().optional(),
  steer: z.enum(['sending', 'injected', 'prompt-required']).optional(),
})
// Everything beside the sessions and their receipts.
const headerFields = {
  // Only a cache: one that does not read back is dropped rather than keeping the sessions from opening.
  catalogue: catalogue.optional().catch(undefined),
  serviceOptions: z.array(serviceOptions).optional().catch(undefined),
  catalogueRead: catalogueRead.optional().catch(undefined),
  ownCommands: ownCommands.optional().catch(undefined),
  promptCapabilities: promptCapabilities.optional().catch(undefined),
  customModels: z.array(z.string()).optional(),
  quota: z.object({ definitionHash: hash, value: harnessQuota }).optional().catch(undefined),
}
const stateSchema = z.object({
  version: z.literal(1),
  tasks: z.record(z.string(), taskSchema),
  receipts: z.record(z.string(), receiptSchema),
  ...headerFields,
})
/** The index of the per-session layout: every creation receipt, the receipts of removed sessions, and the caches. */
const headerSchema = z.object({ receipts: z.record(z.string(), receiptSchema), ...headerFields })
/** One session and its own prompt and steer receipts, which commit with it. */
const sessionSchema = z.object({ task: taskSchema, receipts: z.record(z.string(), receiptSchema).optional() })

export function emptyAcpState(): AcpState {
  return { version: 1, tasks: {}, receipts: {} }
}

export interface AcpStore {
  load(): Promise<AcpState>
  /**
   * Commits what changed of one session since its last acknowledged commit, as one: its record, its rows and its prompt
   * and steer receipts, of which `receipts` names the keys that may have changed. Everything is taken from the state
   * before the first await, and every row is frozen from then on: a later edit replaces it. Answers the bytes written.
   */
  commit(state: AcpState<StoredRow>, id: string, receipts?: Iterable<string>): Promise<number>
  /** Commits the order, the receipts of the index and the caches, leaving out sessions that have no file yet. */
  commitIndex(state: AcpState<StoredRow>): Promise<void>
  /**
   * Whether the session's rows are in memory. Where they are not, `messages` reads them at once when somebody asks:
   * correct, but the Host stands still for it, so whoever needs rows calls `loadRows` first.
   */
  isLoaded(id: string): boolean
  /**
   * Reads the rows of a session that has them on disk, in slices, once however many ask. `store-corrupt`: they do not read
   * back, and the session is held as one at load is; `storage-unavailable`: they cannot be read now.
   */
  loadRows(task: AcpTask<StoredRow>): Promise<void>
  /**
   * Leaves the rows of a session to the disk, unless something changed since its last commit; not while a commit is under
   * way. Its array takes no more changes. `shown`: the same rows as readers have them, found again while one still does.
   */
  letGo(task: AcpTask<StoredRow>, shown?: readonly StoredRow[]): boolean
  /**
   * Some rows of a session that stays on disk. `choose` names their places from all of them, of which it sees the role
   * and, of user messages and rows with a request ID, attachments or an own turn, everything.
   */
  pickRows(task: AcpTask<StoredRow>, choose: (rows: readonly Message[]) => number[]): Promise<ReadonlyMap<number, Message>>
  /** How many rows a session's log has, and what its head says of them. */
  rowFacts(id: string): RowFacts & { count: number }
  /** Whether the index on disk lists the session. */
  isListed(id: string): boolean
  /** Sessions whose file is still in the form of earlier versions: their next commit writes them in this one. */
  old(): readonly string[]
  /** As for `sessionLogs`. */
  wantsCleaning(id: string): 'idle' | 'now' | undefined
  clean(id: string, signal?: AbortSignal): Promise<void>
  /**
   * Sessions the index lists whose file did not read back at load: not in the state, never written or removed, so the
   * list of sessions is not whole while any is held.
   */
  held(): readonly string[]
  /** Bytes of each session's current records, as last read or written. */
  sizes(): ReadonlyMap<string, number>
  close(): Promise<void>
}

export interface AcpStoreOptions {
  /** Owner diagnostics: a session file held back at load. */
  log?: (text: string) => void
  /** Writes go through these; tests pass their own to stop a commit part way. */
  fs?: AtomicWriteFs
  /** Who this process is to `acp.lock`; tests pass their own in place of the platform's. */
  platform?: LockPlatform
}

/** Where the per-session layout lives under the driver's data directory, beside the single file it replaced. */
export const ACP_STORE_DIRECTORY = 'acp-store'
export const ACP_LEGACY_FILE = 'acp.json'

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

/**
 * A creation receipt stays in the index with the session's place, so a retried create is answered even while the
 * session's own file does not read back; so do the receipts of a removed session. Prompt and steer receipts of a session
 * commit with the session, in its file: the user message and its receipt land together or not at all.
 */
function inIndex(receipt: AcpReceipt, tasks: AcpState<unknown>['tasks']): boolean {
  return receipt.kind === 'create' || !Object.hasOwn(tasks, receipt.taskId)
}

function headerText(state: AcpState<unknown>, receipts: Record<string, AcpReceipt>): string {
  // `JSON.stringify` leaves the undefined members out.
  return timedSync(
    'store.write.index',
    () => JSON.stringify({ ...state, version: undefined, tasks: undefined, receipts }),
    text => text.length,
  )
}

/** Fields of a task, and of its `acp`, that are large or rarely change: each has a head record of its own. */
const TASK_RECORDS = ['config', 'commands', 'skills', 'plan', 'usageReport', 'windowSteps', 'contextEvents'] as const
const ACP_RECORDS = [
  'liveDraft',
  'seed',
  'leadContext',
  'leadAttachments',
  'brief',
  'note',
  'turnSessionTotals',
  'accountMove',
  'codexMemberTurns',
  'sessionAccounts',
  'earlierSessionIds',
  'fork',
] as const
const TASK_KEY = 'task'
const ACP_PREFIX = 'acp.'
const RECEIPT_PREFIX = 'receipt/'

/** The head records of a task: `task` has whatever has no record of its own. Its rows are not looked at. */
function headRecords(task: AcpTask<unknown>, rows: RowFacts): Array<[key: string, value: unknown]> {
  const rest: Record<string, unknown> = { rows }
  for (const key of Object.keys(task) as Array<keyof typeof task>) if (key !== 'messages') rest[key] = task[key]
  const acp: Record<string, unknown> = { ...task.acp }
  const records: Array<[string, unknown]> = []
  for (const key of TASK_RECORDS) {
    records.push([key, task[key]])
    delete rest[key]
  }
  for (const key of ACP_RECORDS) {
    records.push([`${ACP_PREFIX}${key}`, task.acp[key]])
    delete acp[key]
  }
  return [[TASK_KEY, { ...rest, acp }], ...records]
}

/** A session from its head records, without its rows: how many there are is the log's `rows`. */
function readHead(head: ReadonlyMap<string, string>): { task: unknown; receipts: Record<string, unknown> } {
  const fields: Record<string, unknown> = {}
  const acp: Record<string, unknown> = {}
  const receipts: Record<string, unknown> = {}
  let base: { acp?: object } = {}
  for (const [key, text] of head) {
    const value: unknown = JSON.parse(text)
    if (key === TASK_KEY) base = value as typeof base
    else if (key.startsWith(ACP_PREFIX)) acp[key.slice(ACP_PREFIX.length)] = value
    else if (key.startsWith(RECEIPT_PREFIX)) receipts[key.slice(RECEIPT_PREFIX.length)] = value
    else fields[key] = value
  }
  return { task: { ...base, ...fields, acp: { ...base.acp, ...acp }, messages: [] }, receipts }
}

/** A session as its log has it. */
interface Saved {
  /** The SHA-256 of every head record's text. */
  heads: ReadonlyMap<string, string>
  count: number
  facts: RowFacts
  /** The rows themselves, while they are in memory. */
  rows?: readonly StoredRow[]
  /** Of rows let go: the array readers had, for as long as one still has it, and what the rows were called. */
  kept?: { rows: WeakRef<readonly StoredRow[]>; names: readonly RowName[] }
  loading?: Promise<void>
}

type RowChange = readonly [key: string, row: StoredRow | undefined]

/**
 * The rows of `after` that are other objects than those of `before`, frozen, and those that are gone. Row `n` has the key
 * `n`, step `m` of its subagent `n/m`. Rows are told apart by identity alone: a stored row is frozen, so an edit is a new one.
 */
function changedRows(before: readonly StoredRow[], after: readonly StoredRow[], prefix = '', changes: RowChange[] = []): RowChange[] {
  for (let index = 0; index < Math.max(before.length, after.length); index++) {
    const row = after[index]
    if (row === before[index]) continue
    const key = `${prefix}${index}`
    changes.push([key, deepFreeze(row)])
    changedRows(before[index]?.subagent?.steps ?? [], row?.subagent?.steps ?? [], `${key}/`, changes)
  }
  return changes
}

/** What is known of the rows `after`, from what was known of `before` and what changed since. */
function factsAfter(
  { open, attachments = 0, opener = -1, plans = 0 }: RowFacts,
  before: readonly StoredRow[],
  after: readonly StoredRow[],
  changes: readonly RowChange[],
): RowFacts {
  const unsettledAt = new Set(open)
  const attached = (row: StoredRow | undefined): number => (row?.attachments?.length ? 1 : 0)
  const planned = (row: StoredRow | undefined): number => (row && opensTurn(row) && row.turn?.plan?.length ? 1 : 0)
  let moved = false
  for (const [key, row] of changes) {
    // A step that changed has changed its row as well.
    if (key.includes('/')) continue
    const index = Number(key)
    if (row && (row.steerDelivery === 'pending' || row.outputsPending || unsettled(row, true))) unsettledAt.add(index)
    else unsettledAt.delete(index)
    attachments += attached(row) - attached(before[index])
    plans += planned(row) - planned(before[index])
    if (row && opensTurn(row)) opener = Math.max(opener, index)
    else if (index === opener) moved = true
  }
  if (moved) opener = after.findLastIndex(opensTurn)
  const plan = after[opener]?.turn?.plan
  return {
    ...(unsettledAt.size ? { open: [...unsettledAt].toSorted((a, b) => a - b) } : {}),
    ...(attachments ? { attachments } : {}),
    ...(opener < 0 ? {} : { opener }),
    ...(plan?.length ? { plan: plan as PlanEntry[] } : {}),
    ...(plans ? { plans } : {}),
  }
}

/** `currentTurnPlan` of a session whose rows are on disk. */
export function restingPlan({ plan, plans }: RowFacts, sessionPlan: PlanEntry[] | undefined): PlanEntry[] | undefined {
  return plan ?? (plans ? undefined : sessionPlan)
}

/**
 * A row's own record: of its subagent's steps, which have records themselves, it holds the number. Its ID and role come
 * first, so that the role is known without reading the rest.
 */
function rowText({ id, role, ...row }: StoredRow): string {
  return JSON.stringify({ id, role, ...row, ...(row.subagent ? { subagent: { ...row.subagent, steps: row.subagent.steps.length } } : {}) })
}

const ROW_START = /^\{"id":("(?:[^"\\]|\\.)*"),"role":"(system|user|assistant|tool)"/u
/** Members a selection of rows goes by. A string has its quotation marks escaped, so none is missed. */
const TELLING = ['"requestId":', '"attachments":', '"ownTurn":'] as const

/** What `pickRows` lets its caller choose by, from the record of a row as it lies in the log. */
function outline(json: Buffer): Message {
  const [, id, role] = ROW_START.exec(json.toString('utf8', 0, 1024)) ?? []
  if (id && role !== 'user' && !TELLING.some(name => json.includes(name)))
    return { id: JSON.parse(id) as string, role: role as Message['role'], text: '' }
  return JSON.parse(json.toString('utf8')) as Message
}

/** The records of these rows, each serialized when the log asks for it. */
function bodyRecords(changes: readonly RowChange[]): LogCommit['body'] {
  return {
    *[Symbol.iterator]() {
      for (const [key, row] of changes) yield [key, row && rowText(row)] as const
    },
  }
}

/** Takes the row `key` and the steps below it out of a log's body records, through the schema of a message. */
function readRow(records: Map<string, unknown>, key: string): Message {
  const record = records.get(key) as { subagent?: { steps?: unknown } } | undefined
  if (!record) throw new Error('A row is missing')
  records.delete(key)
  if (!record.subagent) return message.parse(record) as Message
  const { steps } = record.subagent
  if (typeof steps !== 'number' || steps > records.size) throw new Error('The steps of a row are missing')
  const row = message.parse({ ...record, subagent: { ...record.subagent, steps: [] } }) as Message
  for (let step = 0; step < steps; step++) row.subagent!.steps.push(readRow(records, `${key}/${step}`))
  return row
}

function checkReceipts(state: AcpState, held: ReadonlySet<string>): void {
  for (const receipt of Object.values(state.receipts)) {
    if (!state.tasks[receipt.taskId] && !(receipt.kind === 'create' && receipt.deleted) && !held.has(receipt.taskId))
      throw new Error('Receipt references a missing task')
  }
}

/**
 * `acp.lock`. `bootId` and `pidNamespace` are what the writer's platform said of itself (`LockPlatform`); a lock
 * without them, as earlier versions wrote, is judged by its pid alone.
 */
const lockSchema = z.object({
  pid: z.number().int().positive(),
  token: z.string().optional(),
  bootId: z.string().min(1).max(128).optional(),
  pidNamespace: z.string().min(1).max(128).optional(),
})
/** Tokens of the locks this process holds. */
const heldTokens = new Set<string>()

/** What the store asks the platform about itself to judge a lock; tests pass their own. */
interface LockPlatform {
  /** An identity of this boot that no clock sets; undefined where there is none or it cannot be read. */
  bootId(): Promise<string | undefined>
  /** The pid namespace of this process; `null` where pids are the machine's, undefined when it cannot be read. */
  pidNamespace(): Promise<string | null | undefined>
}

const hostPlatform: LockPlatform = { bootId, pidNamespace }

/**
 * Whether the process that wrote the lock is gone. Nothing read from the clock decides this: a boot time moves when
 * the clock is set, and taking a live Host's lock means two writers on one store. A lock is another boot's only when
 * both it and this process know their boot's identity and the two differ. A lock that names this process's own pid
 * with a token no store here holds was left by an earlier process only when it was written in this boot and in this
 * pid namespace, where no other process can have the pid; two containers that share a data directory are both pid 1.
 * Everything else is judged as before these fields existed: a live pid holds the lock.
 */
async function staleLock(lock: z.infer<typeof lockSchema>, platform: LockPlatform): Promise<boolean> {
  if (lock.pid === process.pid && lock.token !== undefined && heldTokens.has(lock.token)) return false
  const ours = await platform.bootId()
  const sameBootId = lock.bootId !== undefined && ours !== undefined ? lock.bootId === ours : undefined
  // Assumes one boot identity per data directory: every Host that may write here runs on this machine's same boot.
  if (sameBootId === false) return true
  if (lock.pid === process.pid && sameBootId) {
    const namespace = await platform.pidNamespace()
    if (namespace === null ? lock.pidNamespace === undefined : namespace !== undefined && lock.pidNamespace === namespace) return true
  }
  try {
    process.kill(lock.pid, 0)
    return false
  } catch (error) {
    return codeOf(error) === 'ESRCH'
  }
}

/**
 * Single-writer store under the driver's data directory: a lock file, and one append-only log per session beside an
 * index (`sessionLogs`). Sessions of earlier versions, one JSON file each, are read as they are and written as logs by
 * their next commit; the single `acp.json` before those is migrated on the first load and deleted once every log and the
 * index read back as its migration.
 */
export function createAcpStore(dataDir: string, options: AcpStoreOptions = {}): AcpStore {
  const lockFile = join(dataDir, 'acp.lock')
  const token = randomUUID()
  const platform = options.platform ?? hostPlatform
  const log = options.log ?? (text => console.error(`[Latch] ${text}`))
  const files = sessionLogs({
    directory: join(dataDir, ACP_STORE_DIRECTORY),
    legacyFile: join(dataDir, ACP_LEGACY_FILE),
    prefix: '.acp-',
    emptyHeader: headerText(emptyAcpState(), {}),
    ...(options.fs ? { fs: options.fs } : {}),
    kept: path => log(`Harness 会话存储里有一次写入没有通过校验，已移到 ${path}，会话停在它之前的内容`),
  })
  let owned = false
  let loaded = false
  let closed = false
  const saved = new Map<string, Saved>()
  /** Sessions with a commit under way: what it says of their rows is taken up when it ends. */
  const writing = new Set<string>()
  /** Sessions whose head says nothing of their rows yet, as earlier versions wrote it. */
  const unsaid = new Set<string>()
  /** Receipts of listed sessions that an earlier version left in the index: they stay there. */
  const indexed = new Set<string>()

  /**
   * What the session's next commit says, and what its log then holds. `receipts`: the keys to look at; every one of the
   * session's when it has no log yet.
   */
  function changes(state: AcpState<StoredRow>, id: string, receipts: Iterable<string>): { commit: LogCommit; next: () => void } {
    const task = state.tasks[id]!
    // One whose log is gone is written whole.
    const before = files.has(id) ? saved.get(id) : undefined
    if (before && !before.rows && 'value' in Object.getOwnPropertyDescriptor(task, 'messages')!)
      throw new Error('The rows of a session were replaced without being read')
    // Rows on disk are as they were.
    const rows = before && !before.rows ? undefined : task.messages.slice()
    const changed = rows ? changedRows(before?.rows ?? [], rows) : []
    const facts = rows ? factsAfter(before?.facts ?? {}, before?.rows ?? [], rows, changed) : before!.facts
    const count = rows?.length ?? before!.count
    const heads = new Map(before?.heads)
    const head: Array<[string, string | undefined]> = []
    const put = (key: string, value: unknown): void => {
      const text = value === undefined ? undefined : JSON.stringify(value)
      const digest = text === undefined ? undefined : sha256Hex(text)
      if (digest === heads.get(key)) return
      head.push([key, text])
      if (digest === undefined) heads.delete(key)
      else heads.set(key, digest)
    }
    for (const [key, value] of headRecords(task, facts)) put(key, value)
    for (const key of before ? receipts : Object.keys(state.receipts)) {
      const receipt = state.receipts[key]
      const own = receipt?.taskId === id && receipt.kind !== 'create' && !indexed.has(key)
      put(`${RECEIPT_PREFIX}${key}`, own ? receipt : undefined)
    }
    return {
      commit: { head, body: bodyRecords(changed), rows: count },
      next: () => {
        unsaid.delete(id)
        // Its rows may have been loaded while the commit was written.
        if (before) Object.assign(before, { heads, facts, count, ...(rows ? { rows } : {}) })
        else saved.set(id, { heads, facts, count, rows })
      },
    }
  }

  /** The rows at these places out of a log's body records, frozen, in slices; undefined when one does not read back. */
  async function rowsFrom(id: string, records: Map<string, unknown>, places: Iterable<number>): Promise<Message[] | undefined> {
    const messages: Message[] = []
    let since = performance.now()
    let done = blockingSection('store.load.schema')
    try {
      for (const index of places) {
        messages.push(deepFreeze(readRow(records, String(index))))
        if (performance.now() - since < 4) continue
        done()
        await nextTurn()
        since = performance.now()
        done = blockingSection('store.load.schema')
      }
      done()
      return messages
    } catch {
      files.hold(id)
      return undefined
    }
  }

  /** Reads the rows of one session; a log that does not read back is held back. */
  async function readRows(id: string, rows: number): Promise<Message[] | undefined> {
    const records = new Map<string, unknown>()
    if (!(await files.body(id, (key, text) => void records.set(key, JSON.parse(text))))) return undefined
    return rowsFrom(id, records, Array(rows).keys())
  }

  /** Puts rows read back where the session has its rows, under the names they had. */
  function take(task: AcpTask<StoredRow>, entry: Saved, rows: readonly StoredRow[]): void {
    entry.kept?.names.forEach((name, index) => nameRow(rows[index]!, name))
    delete entry.kept
    entry.rows = rows
    Object.defineProperty(task, 'messages', { value: rows.slice(), writable: true, enumerable: true, configurable: true })
  }

  /** From here on the session's rows are read from disk when somebody asks for them. */
  function leaveRows(task: AcpTask<StoredRow>, entry: Saved): void {
    const { id } = task.summary
    Object.defineProperty(task, 'messages', {
      enumerable: true,
      configurable: true,
      get(): StoredRow[] {
        const done = blockingSection('store.load.now')
        try {
          const rows = entry.kept?.rows.deref() ?? readRowsNow(id, entry.count)
          take(task, entry, rows)
          return task.messages
        } finally {
          done(entry.rows?.length)
        }
      },
    })
  }

  function readRowsNow(id: string, count: number): Message[] {
    const records = new Map<string, unknown>()
    try {
      if (!files.bodyNow(id, (key, text) => void records.set(key, JSON.parse(text)))) throw corrupt(id)
    } catch (error) {
      throw unread(error)
    }
    try {
      return Array.from({ length: count }, (_, index) => deepFreeze(readRow(records, String(index))))
    } catch {
      files.hold(id)
      throw corrupt(id)
    }
  }

  function corrupt(id: string): AppError {
    log(`Harness 会话 ${id} 的存储文件无法读取，已保留原文件，不再载入这个会话`)
    return new AppError(500, 'store-corrupt', '这个会话的存储文件无法读取，原文件已保留')
  }

  /** What reading a session's file failed with, for whoever asked: nothing is known to be wrong with the file. */
  function unread(error: unknown): AppError {
    return error instanceof AppError
      ? error
      : new AppError(503, 'storage-unavailable', `现在无法读取这个会话：${error instanceof Error ? error.message : String(error)}`)
  }

  function readSession(id: string, record: LogRecord): { task: AcpTask; receipts: Record<string, AcpReceipt>; rows?: number } {
    const session = sessionSchema.parse('old' in record ? record.old : readHead(record.head)) as {
      task: AcpTask & { rows?: RowFacts }
      receipts?: Record<string, AcpReceipt>
    }
    if (session.task.summary.id !== id) throw new Error('Task identity mismatch')
    const {
      task: { rows: facts, ...task },
      receipts = {},
    } = session
    for (const receipt of Object.values(receipts))
      if (receipt.taskId !== id || receipt.kind === 'create') throw new Error('Receipt of another session')
    if ('old' in record) return { task, receipts }
    const heads = new Map([...record.head].map(([key, text]) => [key, sha256Hex(text)]))
    if (!facts) unsaid.add(id)
    saved.set(id, { heads, facts: facts ?? {}, count: record.rows })
    return { task, receipts, rows: record.rows }
  }

  /**
   * Leaves a session's rows on disk as the store opens, unless they are needed: to settle what the last process left open,
   * and once to learn what the head of an earlier version does not say.
   */
  async function openRows(id: string, task: AcpTask): Promise<void> {
    const entry = saved.get(id)!
    const read = unsaid.has(id) ? await readRows(id, entry.count) : undefined
    if (read)
      entry.facts = factsAfter(
        {},
        [],
        read,
        read.map((row, index) => [String(index), row]),
      )
    if (files.held().has(id)) return
    if (!entry.facts.open && task.summary.status !== 'running' && task.summary.status !== 'waiting-approval') return leaveRows(task, entry)
    const rows = read ?? (await readRows(id, entry.count))
    if (rows) take(task, entry, rows)
  }

  function assertOpen(): void {
    if (!owned || !loaded || closed) throw new Error('ACP store is not open')
  }

  async function acquire(): Promise<void> {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const [ownBootId, ownPidNamespace] = await Promise.all([platform.bootId(), platform.pidNamespace()])
    const record = JSON.stringify({
      pid: process.pid,
      token,
      ...(ownBootId !== undefined ? { bootId: ownBootId } : {}),
      ...(typeof ownPidNamespace === 'string' ? { pidNamespace: ownPidNamespace } : {}),
    } satisfies z.infer<typeof lockSchema>)
    // Held before the file exists, so that another store of this process never reads the record as a dead process's.
    heldTokens.add(token)
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const handle = await open(lockFile, 'wx', 0o600)
          try {
            await handle.writeFile(record)
            await handle.sync()
          } finally {
            await handle.close()
          }
          owned = true
          return
        } catch (error) {
          if (codeOf(error) !== 'EEXIST') throw error
          let previous: string
          let lock: z.infer<typeof lockSchema>
          try {
            previous = await readFile(lockFile, 'utf8')
            lock = lockSchema.parse(JSON.parse(previous))
          } catch (readError) {
            if (codeOf(readError) === 'ENOENT') continue
            throw new AppError(409, 'store-lock-invalid', 'Harness 数据锁无法验证，请确认没有另一个运行实例后删除 acp.lock')
          }
          if (await staleLock(lock, platform)) {
            if ((await readFile(lockFile, 'utf8').catch(() => '')) === previous) await unlink(lockFile).catch(() => {})
            continue
          }
          // This process's own number, on a lock no store of this process wrote: nothing here is "another running
          // instance" that could be closed. The evidence did not allow taking it (another or an unknown pid
          // namespace or boot, or a lock from before those were recorded), so the person decides.
          if (lock.pid === process.pid && !(lock.token !== undefined && heldTokens.has(lock.token)))
            throw new AppError(
              409,
              'store-in-use',
              `Harness 数据锁是更早一次运行留下的：那次运行的进程号与这次相同（常见于重建后的容器），Latch 无法确认它已经结束，所以没有自动接管。确认没有另一个实例（例如共用这个目录的另一个容器）在使用后，删除 ${lockFile} 再启动`,
            )
          throw new AppError(409, 'store-in-use', '同一 Harness 数据目录已有运行实例，请关闭它或选择另一个目录')
        }
      }
      throw new AppError(409, 'store-in-use', '无法取得 Harness 数据目录的写入锁')
    } finally {
      if (!owned) heldTokens.delete(token)
    }
  }

  return {
    async load() {
      if (closed) throw new Error('ACP store is closed')
      if (!owned) await acquire()
      try {
        let state = emptyAcpState()
        const read = await files.open({
          header: value => headerSchema.parse(value),
          session: readSession,
          legacy: text => {
            const value = stateSchema.parse(JSON.parse(text)) as AcpState
            for (const [id, task] of Object.entries(value.tasks)) if (task.summary.id !== id) throw new Error('Task identity mismatch')
            checkReceipts(value, new Set())
            const own = Object.entries(value.receipts).filter(([, receipt]) => inIndex(receipt, value.tasks))
            return {
              header: headerText(value, Object.fromEntries(own)),
              sessions: Object.keys(value.tasks).map(id => [id, changes(value, id, []).commit] as const),
            }
          },
          // Before opening tidies anything: a receipt in the index whose session the index does not list is damage, and
          // the session's file, if it is there, is kept as it is.
          verify: async ({ header, sessions }) => {
            const pending = sessions.values()
            const reader = async (): Promise<void> => {
              for (const [id, { task, rows }] of pending) {
                if (rows === undefined) await freezeLoadedRows([task])
                else await openRows(id, task)
              }
            }
            await Promise.all(Array.from({ length: 8 }, reader))
            const { receipts, ...rest } = header as Omit<AcpState, 'version' | 'tasks'>
            state = { ...rest, version: 1, tasks: {}, receipts: { ...receipts } }
            const held = files.held()
            for (const [id, session] of sessions) {
              if (held.has(id)) continue
              state.tasks[id] = session.task
              Object.assign(state.receipts, session.receipts)
            }
            for (const [key, receipt] of Object.entries(receipts))
              if (!inIndex(receipt, state.tasks) && !sessions.some(([, session]) => Object.hasOwn(session.receipts, key))) indexed.add(key)
            checkReceipts(state, new Set(held.keys()))
            return {
              removed: Object.values(receipts).flatMap(receipt => (receipt.kind === 'create' && receipt.deleted ? [receipt.taskId] : [])),
            }
          },
        })
        for (const { id, reason } of read.held)
          log(`Harness 会话 ${id} 的存储文件${reason === 'missing' ? '不存在' : '无法读取'}，已保留原文件，本次不载入这个会话`)
        for (const path of read.unlisted) log(`Harness 会话存储里有一个没有登记的会话文件，已移到 ${path}，没有载入`)
        if (read.migrated) log('Harness 会话数据已改为每个会话一个文件，核对无误后已删除原来的单个文件')
        loaded = true
        return state
      } catch (error) {
        await this.close()
        if (error instanceof SessionFilesError && error.reason === 'conflict')
          throw new AppError(409, 'store-conflict', `Harness 会话数据有两份，没有改动任何一份：${error.message}`)
        throw new AppError(
          500,
          'store-corrupt',
          `Harness 会话数据无法读取，原文件已保留：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    async commit(state, id, receipts = []) {
      assertOpen()
      const done = blockingSection('store.write.prepare')
      const { commit, next } = changes(state, id, receipts)
      done(1)
      writing.add(id)
      try {
        const bytes = await files.commit(id, commit)
        next()
        return bytes
      } finally {
        writing.delete(id)
      }
    },
    async commitIndex(state) {
      assertOpen()
      const receipts: Record<string, AcpReceipt> = {}
      for (const [key, receipt] of Object.entries(state.receipts)) {
        if (!inIndex(receipt, state.tasks) && !indexed.has(key)) continue
        // A session that has no file yet is not on record, and neither is the request that made it.
        if (!Object.hasOwn(state.tasks, receipt.taskId) || files.has(receipt.taskId)) receipts[key] = receipt
      }
      await files.index(Object.keys(state.tasks), headerText(state, receipts))
      for (const id of saved.keys()) if (!Object.hasOwn(state.tasks, id)) saved.delete(id)
    },
    isLoaded: id => saved.get(id)?.rows !== undefined || !saved.has(id),
    async loadRows(task) {
      const { id } = task.summary
      const entry = saved.get(id)
      if (!entry || entry.rows) return
      entry.loading ??= (async () => {
        while (!entry.rows) {
          const { kept } = entry
          const rows = kept?.rows.deref() ?? (await readRows(id, entry.count))
          // Meanwhile somebody read them at once, and they may have changed and been let go of again.
          if (entry.rows || entry.kept !== kept) continue
          if (rows) take(task, entry, rows)
          else if (files.held().has(id)) throw corrupt(id)
          else return
        }
      })().finally(() => delete entry.loading)
      try {
        await entry.loading
      } catch (error) {
        throw unread(error)
      }
    },
    letGo(task, shown) {
      const entry = saved.get(task.summary.id)
      if (!entry?.rows || writing.has(task.summary.id)) return false
      const { messages } = task
      if (entry.rows.length !== messages.length || messages.some((row, index) => row !== entry.rows![index])) return false
      const rows = frozenRows(entry.rows, shown)
      entry.kept = { rows: new WeakRef(rows), names: rows.map(rowName) }
      delete entry.rows
      Object.freeze(messages)
      leaveRows(task, entry)
      return true
    },
    async pickRows(task, choose) {
      const { id } = task.summary
      const entry = saved.get(id)!
      const all = entry.rows ?? entry.kept?.rows.deref()
      if (all) return new Map(choose(all as readonly Message[]).map(index => [index, all[index] as Message]))
      const records = new Map<string, unknown>()
      let places: number[] = []
      try {
        const read = await files.pick(
          id,
          (key, json) => (key.includes('/') ? undefined : outline(json)),
          seen => {
            places = choose(
              Array.from({ length: [...seen.keys()].filter(key => !key.includes('/')).length }, (_, index) => {
                const row = seen.get(String(index))
                if (!row) throw new Error('A row is missing')
                return row
              }),
            )
            const wanted = new Set(places.map(String))
            return [...seen.keys()].filter(key => wanted.has(key.split('/', 1)[0]!))
          },
          (key, text) => void records.set(key, JSON.parse(text)),
        )
        const rows = read ? await rowsFrom(id, records, places) : undefined
        if (rows) return new Map(rows.map((row, position) => [places[position]!, row]))
      } catch (error) {
        throw unread(error)
      }
      throw files.held().has(id) ? corrupt(id) : new AppError(404, 'task-not-found', '找不到该任务')
    },
    rowFacts(id) {
      const { facts, count } = saved.get(id)!
      return { ...facts, count }
    },
    isListed: id => files.isListed(id),
    old: () => [...files.old(), ...[...unsaid].filter(id => !files.held().has(id))],
    wantsCleaning: id => files.wantsCleaning(id),
    clean: (id, signal) => files.clean(id, signal),
    held: () => [...files.held().keys()],
    sizes: () => files.sizes(),
    async close() {
      if (closed) return
      closed = true
      await files.close()
      if (!owned) return
      owned = false
      heldTokens.delete(token)
      const current = await readFile(lockFile, 'utf8').catch(() => '')
      try {
        const value: unknown = JSON.parse(current)
        if (typeof value === 'object' && value !== null && 'token' in value && value.token === token) await unlink(lockFile)
      } catch (error) {
        if (codeOf(error) !== 'ENOENT' && current !== '') throw error
      }
    },
  }
}
