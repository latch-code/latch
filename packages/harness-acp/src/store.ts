import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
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
  pidNamespace,
  SessionFilesError,
  sessionFiles,
  timedSync,
  type AtomicWriteFs,
  type SessionState,
} from '@latch-code/core/node-kit'
import { ERROR_CODE, runEndSchema } from '@latch-code/core/run-end'
import type { ConfigSource } from './mapping.ts'
import { sessionGoal } from './protocol.ts'
import { harnessQuota } from './quota.ts'
import { contextBreakdown, contextCompaction, contextEpoch, contextSource } from './context-telemetry.ts'
import { suggestedItemId, suggestedQuestions } from './questions.ts'
import { RowBytesBySession, sessionJson, type RowBytes } from './row-json.ts'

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
const taskSchema = z.object({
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

/** What changed since the last write (`AcpStore.write`). */
export interface AcpChanges {
  /** The sessions whose record may have changed, or every one. */
  sessions: ReadonlySet<string> | 'all'
  /** The catalogue, quota, or another top-level field changed. */
  header: boolean
  /** Changed receipt keys and their session IDs, including ones that were removed. */
  receipts?: ReadonlyMap<string, string>
}

export interface AcpStore {
  load(): Promise<AcpState>
  /**
   * Writes the sessions `changes` names, then the index when it changed (commit order in `sessionFiles`). The state is
   * serialized before the first await, so whatever changes while the write runs waits for the next one.
   */
  write(state: AcpState<unknown>, changes: AcpChanges): Promise<void>
  /**
   * Sessions the index lists whose file did not read back at load: not in the state, never written or removed, so the
   * list of sessions is not whole while any is held.
   */
  held(): readonly string[]
  /** Bytes of each session's file, as last read or written. */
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

function sessionStateText(task: AcpTask<unknown>, receipts: string | undefined): string {
  const json = timedSync(
    'store.write.stringify',
    () => JSON.stringify(task),
    text => text.length,
  )
  return `{"task":${json}${receipts === undefined ? '' : `,"receipts":${receipts}`}}`
}

/** The bytes of `sessionStateText`, in pieces: the rows remembered in `rows` are not serialized again (row-json.ts). */
function sessionStatePieces(
  task: AcpTask<unknown>,
  receipts: string | undefined,
  rows: RowBytes,
): { pieces: Uint8Array[]; remembered: number } {
  return timedSync(
    'store.write.stringify',
    () => sessionJson(task, rows, '{"task":', receipts === undefined ? '}' : `,"receipts":${receipts}}`),
    json => json.chars,
  )
}

/** Each session's own receipts and those the index keeps (`inIndex`). */
interface ReceiptGroups {
  index: Record<string, AcpReceipt>
  sessions: Map<string, Record<string, AcpReceipt>>
}

function sessionReceipts(groups: ReceiptGroups, id: string): Record<string, AcpReceipt> {
  let own = groups.sessions.get(id)
  if (!own) groups.sessions.set(id, (own = {}))
  return own
}

function groupReceipts(state: AcpState<unknown>): ReceiptGroups {
  const groups: ReceiptGroups = { index: {}, sessions: new Map() }
  for (const [key, receipt] of Object.entries(state.receipts)) {
    if (inIndex(receipt, state.tasks)) groups.index[key] = receipt
    else sessionReceipts(groups, receipt.taskId)[key] = receipt
  }
  return groups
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
 * Single-writer store under the driver's data directory: a lock file, and one file per session beside an index
 * (`sessionFiles`), each written atomically. The single `acp.json` of earlier versions is migrated on the first load and
 * deleted once the layout reads back as its migration.
 */
export function createAcpStore(dataDir: string, options: AcpStoreOptions = {}): AcpStore {
  const lockFile = join(dataDir, 'acp.lock')
  const token = randomUUID()
  const platform = options.platform ?? hostPlatform
  const log = options.log ?? (text => console.error(`[Latch] ${text}`))
  const files = sessionFiles({
    directory: join(dataDir, ACP_STORE_DIRECTORY),
    legacyFile: join(dataDir, ACP_LEGACY_FILE),
    prefix: '.acp-',
    emptyHeader: headerText(emptyAcpState(), {}),
    ...(options.fs ? { fs: options.fs } : {}),
  })
  let owned = false
  let loaded = false
  let closed = false
  let groups: ReceiptGroups = { index: {}, sessions: new Map() }
  const receiptTexts = new Map<string, string>()
  const rowBytes = new RowBytesBySession()
  /** The receipt cache advances before disk I/O. Retry those session files if the commit fails. */
  let uncommittedSessions: ReadonlySet<string> | undefined
  /** A previous layout placed a receipt in a different file than the current grouping rules would. */
  let regroup = false
  let order: string[] = []
  /** Listed sessions whose file did not read back at load (`SessionFilesLoaded.held`). */
  let heldIds: readonly string[] = []
  let headerNeededForHeld = false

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
        let state: AcpState | undefined
        const read = await files.open({
          header: value => headerSchema.parse(value),
          session: (id, value) => {
            const session = sessionSchema.parse(value) as { task: AcpTask; receipts?: Record<string, AcpReceipt> }
            if (session.task.summary.id !== id) throw new Error('Task identity mismatch')
            for (const receipt of Object.values(session.receipts ?? {}))
              if (receipt.taskId !== id || receipt.kind === 'create') throw new Error('Receipt of another session')
            return session
          },
          legacy: text => {
            const value = stateSchema.parse(JSON.parse(text)) as AcpState
            for (const [id, task] of Object.entries(value.tasks)) {
              if (task.summary.id !== id) throw new Error('Task identity mismatch')
            }
            checkReceipts(value, new Set())
            const groups = groupReceipts(value)
            return {
              header: headerText(value, groups.index),
              sessions: Object.entries(value.tasks).map(([id, task]) => {
                const own = groups.sessions.get(id)
                return [id, sessionStateText(task, own && JSON.stringify(own))] as const
              }),
            }
          },
          // Before opening tidies anything: a receipt in the index whose session the index does not list is damage, and
          // the session's file, if it is there, is kept as it is.
          verify: opened => {
            const { receipts, ...rest } = opened.header as Omit<AcpState, 'version' | 'tasks'>
            const assembled: AcpState = { ...rest, version: 1, tasks: {}, receipts: { ...receipts } }
            groups.index = { ...receipts }
            for (const [id, session] of opened.sessions) {
              assembled.tasks[id] = session.task
              if (!session.receipts) continue
              if (Object.keys(session.receipts).some(key => Object.hasOwn(assembled.receipts, key))) regroup = true
              Object.assign(assembled.receipts, session.receipts)
              groups.sessions.set(id, session.receipts)
              receiptTexts.set(id, JSON.stringify(session.receipts))
            }
            regroup ||= Object.values(receipts).some(receipt => !inIndex(receipt, assembled.tasks))
            checkReceipts(assembled, new Set(opened.held.map(({ id }) => id)))
            state = assembled
            return {
              removed: Object.values(receipts).flatMap(receipt => (receipt.kind === 'create' && receipt.deleted ? [receipt.taskId] : [])),
            }
          },
        })
        state ??= emptyAcpState()
        heldIds = read.held.map(({ id }) => id)
        // The file layout can place held sessions after the readable ones at its first commit.
        headerNeededForHeld = heldIds.length > 0
        for (const { id, reason } of read.held)
          log(`Harness 会话 ${id} 的存储文件${reason === 'missing' ? '不存在' : '无法读取'}，已保留原文件，本次不载入这个会话`)
        for (const path of read.unlisted) log(`Harness 会话存储里有一个没有登记的会话文件，已移到 ${path}，没有载入`)
        if (read.migrated) log('Harness 会话数据已改为每个会话一个文件，核对无误后已删除原来的单个文件')
        order = Object.keys(state.tasks)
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
    async write(state, changes) {
      if (!owned || !loaded || closed) throw new Error('ACP store is not open')
      const done = blockingSection('store.write.prepare')
      const ids = Object.keys(state.tasks)
      const reordered = ids.length !== order.length || ids.some((id, i) => order[i] !== id)
      const candidates = new Set(changes.sessions === 'all' ? ids : changes.sessions)
      if (uncommittedSessions) for (const id of uncommittedSessions) candidates.add(id)
      let headerChanged = changes.header || headerNeededForHeld
      const changedReceipts = new Set<string>()
      if (reordered || changes.sessions === 'all' || regroup) {
        // Changes in membership can move receipts between the index and a session.
        groups = groupReceipts(state)
        for (const id of groups.sessions.keys()) changedReceipts.add(id)
        for (const id of receiptTexts.keys()) changedReceipts.add(id)
        headerChanged = true
        regroup = false
      } else if (changes.receipts) {
        for (const [key, id] of changes.receipts) {
          const receipt = Object.hasOwn(state.receipts, key) ? state.receipts[key] : undefined
          const indexed = receipt && inIndex(receipt, state.tasks)
          if (indexed) {
            groups.index[key] = receipt
            headerChanged = true
          } else if (Object.hasOwn(groups.index, key)) {
            delete groups.index[key]
            headerChanged = true
          }
          if (receipt && !indexed) {
            sessionReceipts(groups, id)[key] = receipt
            changedReceipts.add(id)
          } else {
            const own = groups.sessions.get(id)
            if (own && Object.hasOwn(own, key)) {
              delete own[key]
              changedReceipts.add(id)
            }
          }
        }
      }
      for (const id of changedReceipts) {
        const own = groups.sessions.get(id)
        const text = own && Object.keys(own).length ? JSON.stringify(own) : undefined
        if (text === receiptTexts.get(id)) continue
        if (text === undefined) {
          groups.sessions.delete(id)
          receiptTexts.delete(id)
        } else receiptTexts.set(id, text)
        candidates.add(id)
      }
      const header = headerChanged ? headerText(state, groups.index) : undefined
      if (reordered) for (const id of rowBytes.sessions()) if (!Object.hasOwn(state.tasks, id)) rowBytes.forget(id)
      const sessions: Array<readonly [string, SessionState]> = []
      for (const id of candidates) {
        const task = Object.hasOwn(state.tasks, id) ? state.tasks[id] : undefined
        if (!task) continue
        // A write of every session passes over sessions nobody is working in: their rows are not worth remembering.
        const rows = rowBytes.rows(id, changes.sessions !== 'all')
        if (!rows) {
          sessions.push([id, sessionStateText(task, receiptTexts.get(id))])
          continue
        }
        const { pieces, remembered } = sessionStatePieces(task, receiptTexts.get(id), rows)
        rowBytes.weigh(id, remembered)
        sessions.push([id, pieces])
      }
      order = ids
      uncommittedSessions = candidates
      done(sessions.length)
      await files.commit({ sessions, order: ids, ...(header === undefined ? {} : { header }) })
      uncommittedSessions = undefined
      headerNeededForHeld = false
    },
    held() {
      return heldIds
    },
    sizes: () => files.sizes(),
    async close() {
      if (closed) return
      closed = true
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
