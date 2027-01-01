/** The subset of ACP v1 that Latch reads. Everything from the agent is untrusted and parsed tolerantly. */
import { GOAL_STATUSES } from '@latch-code/protocol'
import { z } from 'zod'
import { contextBreakdown, contextCompactionMetrics } from './context-telemetry.ts'

export const PROTOCOL_VERSION = 1
export const ACP_V2_VERSION = 2

export function isSupportedProtocolVersion(version: number): boolean {
  return version === PROTOCOL_VERSION || version === ACP_V2_VERSION
}
/** Wire-to-runtime metadata; native paths never belong to this update. */
export const SESSION_SKILLS_UPDATE = '_latch/skills_update'
/**
 * The goal the harness keeps for the session: `{ sessionUpdate, goal }`, `null` once there is none. From a wire of
 * Latch's own or a profile that read it in the harness's own report, like the next one.
 */
export const GOAL_UPDATE = '_latch/goal_update'
/**
 * What the harness goes on with in the background: `{ sessionUpdate, work }`, each time the whole list, oldest first, and
 * `[]` once there is none (`backgroundWork`). Trusted as `GOAL_UPDATE` is. Subagents with rows are not in it: the runtime
 * adds those from their rows. An ACP wire sends it as a notification of this name instead, `{ sessionId, work }`.
 */
export const BACKGROUND_UPDATE = '_latch/background_update'
/** One piece of it as a wire or profile reports it; `toolCallId` is the call that started it. */
export const backgroundWork = z.object({
  id: z.string().min(1).max(256),
  kind: z.enum(['command', 'agent', 'task', 'timer']).catch('task'),
  label: z.string().transform(text => text.slice(0, 2000)),
  since: z.iso.datetime().optional().catch(undefined),
  toolCallId: z.string().min(1).max(512).optional().catch(undefined),
  /** The wire can stop it alone (`AgentWire.stopBackground`). */
  stoppable: z.literal(true).optional().catch(undefined),
})
export type ReportedWork = z.infer<typeof backgroundWork>
/**
 * A message the agent sent anew (ACP v2), in place of what it said under the same ID: `text`, `thought`, or both. What
 * only adds to the message is a chunk like any other.
 */
export const MESSAGE_REPLACED_UPDATE = '_latch/message_replaced'
export const messageReplaced = z.object({
  messageId: z.string().min(1).max(200),
  text: z.string().optional(),
  thought: z.string().optional(),
})
/** In `_meta` of a session's setup answer: the goal the session was opened with, as `GOAL_UPDATE` carries it. */
export const GOAL_META = 'latch/goal'
/** In `_meta` of a `session_info_update` of Latch's own wires: a `RetryReport`. */
export const RETRY_META = 'latch/retry'
/**
 * The harness went on in another session of its own, as after its own command to start over: `{ sessionUpdate, next,
 * cleared }`, sent for the session it left. `cleared`: its model sees nothing of the conversation so far.
 */
export const SESSION_MOVED_UPDATE = '_latch/session_moved'
/** In `_meta` of a session's setup answer from one of Latch's own wires: short lines on what the harness's settings decide. */
export const PERMISSION_FACTS = 'latch/permissionFacts'
/** In `session/resume` to Latch's own OpenCode wire: the session is one Latch started, whose leftover claim may go. */
export const RELEASE_CLAIM = 'latchReleaseClaim'

/**
 * What Latch tells every agent it can take. No file system or terminal, so agents keep those to themselves; questions
 * (`elicitation`, form mode only) where the Host can put them to the person, never URL mode, which would send them to a
 * page Latch cannot vouch for;
 * notices and compaction are shown in the transcript, so an agent reports them as such instead of as messages or tools;
 * subagents are shown where they began, and their requests for approval come to the session that started them.
 * `terminalLogin`: the agent may list logins that run its own program in a terminal on this computer, which Latch can
 * open; false for a harness whose vendor leaves signing in to its own flow.
 * `plans`: the agent may name its plans by ID (`plan_update`, `plan_removed`), which Latch reads into the checklist.
 * False for a harness whose profile takes plan approval itself (`HarnessProfile.readPlan`): what its agent does with the
 * capability has not been checked against the real program, so it is told what it was told before.
 */
export function clientCapabilities(terminalLogin: boolean, questions = false, plans = false, booleanConfig = plans) {
  return {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    ...(questions ? { elicitation: { form: {} } } : {}),
    session: {
      notices: {},
      compaction: {},
      ...(booleanConfig ? { configOptions: { boolean: {} } } : {}),
    },
    subagents: {},
    ...(plans ? { plan: {} } : {}),
    ...(terminalLogin ? { auth: { terminal: true } } : {}),
  }
}
export type RpcId = string | number

export const RPC = {
  invalidRequest: -32600,
  invalidParams: -32602,
  methodNotFound: -32601,
  internal: -32603,
  cancelled: -32800,
  authRequired: -32000,
  notFound: -32002,
  unsupportedVersion: -32022,
} as const

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

/** What Latch says itself where it speaks for an agent. Its words stand alone: the agent returned no such error. */
export class LatchError extends RpcError {
  constructor(why: string, code: number = RPC.invalidParams) {
    super(code, why)
    this.name = 'LatchError'
  }
}

const optionalText = z.string().nullish()

/** `providers/list`: what the agent lets a client route, without secrets. Bounded, since nothing else limits it. */
export const providersList = z.object({
  providers: z.array(z.object({ providerId: z.string().max(256), supported: z.array(z.string().max(64)).max(16) })).max(64),
})

export const initializeResult = z.object({
  protocolVersion: z.number().int(),
  agentCapabilities: z
    .object({
      loadSession: z.boolean().nullish(),
      promptCapabilities: z.object({ image: z.boolean().nullish(), embeddedContext: z.boolean().nullish() }).nullish().catch(undefined),
      // Each capability counts when present; additionalDirectories only as an object, as ACP defines it.
      sessionCapabilities: z
        .object({
          resume: z.unknown().optional(),
          list: z.unknown().optional(),
          delete: z.unknown().optional(),
          close: z.unknown().optional(),
          additionalDirectories: z.unknown().optional(),
        })
        .nullish()
        .catch(undefined),
      /** `logout` present: the agent logs out on request. `status` present: it answers `auth/status` and may send `auth/status_update`. */
      auth: z.object({ logout: z.unknown().optional(), status: z.unknown().optional() }).nullish().catch(undefined),
      /** Present: the agent takes `providers/list`, `providers/set` and `providers/disable`. */
      providers: z.unknown().optional(),
      /** Present (`{}`): the agent answers `quota/status` and may send `quota/status_update`. */
      quota: z.record(z.string(), z.unknown()).nullish().catch(undefined),
      /** `authStatus` present: the agent pushes `_auth/status_update` after initialize and on each change. */
      _meta: z.object({ authStatus: z.unknown().optional() }).nullish().catch(undefined),
    })
    .nullish()
    .catch(undefined),
  /** `type` absent means the agent logs in itself through `authenticate`; Latch reads only `terminal`. */
  authMethods: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: optionalText,
        type: optionalText,
        args: z.array(z.string()).nullish().catch(undefined),
        env: z.record(z.string(), z.string()).nullish().catch(undefined),
      }),
    )
    .nullish()
    .catch(undefined),
  agentInfo: z.object({ name: optionalText, version: optionalText }).nullish().catch(undefined),
  /** Attachments in `_session/steering` require a separate opt-in from text steering. */
  _meta: z
    .object({
      steering: z
        .object({ supported: z.boolean().nullish(), attachments: z.boolean().nullish().catch(undefined) })
        .nullish()
        .catch(undefined),
      /** Grok Build's version, which it reports here and not in `agentInfo` (1.0.89). Read only for a profile that says so. */
      agentVersion: optionalText.catch(undefined),
      /** Grok Build's models and commands before any session; untrusted, read only by its profile. */
      modelState: z.unknown().optional(),
      availableCommands: z.unknown().optional(),
    })
    .nullish()
    .catch(undefined),
})

/** `session/list`: metadata only. Bounded per page; anything unreadable in a row drops that row, not the page. */
export const sessionList = z.object({
  sessions: z
    .array(z.unknown())
    .max(1000)
    .transform(rows =>
      rows.flatMap(row => {
        const parsed = z
          .object({
            sessionId: z.string().min(1).max(512),
            cwd: z.string().min(1).max(4096),
            title: z.string().nullish().catch(undefined),
            updatedAt: z.string().max(64).nullish().catch(undefined),
            /** Folders the session was granted over ACP besides its own; anything but an absent or empty list counts. */
            additionalDirectories: z.unknown().optional(),
          })
          .safeParse(row)
        return parsed.success ? [parsed.data] : []
      }),
    ),
  nextCursor: z.string().min(1).max(4096).nullish().catch(undefined),
})

/** On a select option's value: why it cannot be chosen now, which a client shows greyed with this line. */
export const UNAVAILABLE_META = 'latch/unavailable'
export const selectOption = z.object({
  value: z.string(),
  name: z.string(),
  description: optionalText,
  _meta: z.record(z.string(), z.unknown()).nullish().catch(undefined),
})
export const configOption = z.object({
  id: z.string().min(1).max(256),
  name: z.string(),
  description: optionalText,
  // ACP's `speed` is a setting of the model too, and every client knows those by the older category.
  category: optionalText.transform(category => (category === 'speed' ? 'model_config' : category)),
  type: z.string(),
  currentValue: z.unknown().optional(),
  options: z.array(z.union([selectOption, z.object({ group: z.string(), name: z.string(), options: z.array(selectOption) })])).optional(),
})
const modeState = z.object({
  currentModeId: z.string(),
  availableModes: z.array(z.object({ id: z.string(), name: z.string(), description: optionalText })),
})
const modelState = z.object({
  currentModelId: z.string(),
  availableModels: z.array(z.object({ modelId: z.string(), name: z.string(), description: optionalText })),
})
/** Result of session/new, session/load and session/resume. `models` is the legacy model selector. */
export const sessionState = z.object({
  sessionId: z.string().min(1).max(512).optional(),
  modes: modeState.nullish().catch(undefined),
  models: modelState.nullish().catch(undefined),
  configOptions: z.array(z.unknown()).nullish().catch(undefined),
  availableCommands: z.array(z.unknown()).nullish().catch(undefined),
})
export type SessionState = z.infer<typeof sessionState>

export const contentBlock = z.object({
  type: z.string(),
  data: z.string().max(7_000_000).optional(),
  mimeType: z.string().max(100).optional(),
  text: z.string().optional(),
  uri: z.string().optional(),
  name: z.string().optional(),
  resource: z.object({ uri: z.string().optional(), text: z.string().optional() }).optional(),
})
export type ContentBlock = z.infer<typeof contentBlock>

export const toolContent = z.object({
  type: z.string(),
  content: contentBlock.optional(),
  path: z.string().optional(),
  oldText: z.string().nullish(),
  newText: z.string().optional(),
})
export const toolLocation = z.object({ path: z.string(), line: z.number().int().nullish() })

/** Fields of `tool_call` and `tool_call_update`; an update carries only what changed. */
export const toolFields = z.object({
  toolCallId: z.string().min(1).max(256),
  title: optionalText,
  name: optionalText,
  kind: optionalText,
  status: optionalText,
  content: z.array(z.unknown()).nullish(),
  locations: z.array(z.unknown()).nullish(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  exitCode: z.number().int().optional().catch(undefined),
  /** Latch's native wires may separately identify the non-file part of a result. */
  outputWithoutFiles: z.string().optional(),
  /** What a native wire's Harness says a command does (Codex's parsed actions); see `toolActions`. */
  actions: z.array(z.unknown()).nullish(),
})
export type ToolFields = z.infer<typeof toolFields>

export const updateEnvelope = z.object({
  sessionId: z.string(),
  update: z.looseObject({ sessionUpdate: z.string() }),
})
export const chunkUpdate = z.object({ content: contentBlock, messageId: optionalText })
const sessionRef = z.string().min(1).max(512).nullish().catch(undefined)
const messageRef = z.string().min(1).max(256).nullish().catch(undefined)
/**
 * `session_message`: one view of a message between two sessions, in the transcript of the session the update is for,
 * which is the sender's (outgoing) or the recipient's (incoming). Sent only to a client that advertised `subagents`.
 * An upsert by `messageId`: an absent field leaves what is known, `null` clears it, and `content` replaces the whole
 * text (`null` or `[]` clears it). `senderMessageId` on an incoming view and `recipientMessageId` on an outgoing one
 * name the other session's view of the same message. A field Latch cannot read counts as absent.
 */
export const sessionMessage = z.object({
  messageId: z.string().min(1).max(256),
  senderSessionId: sessionRef,
  recipientSessionId: sessionRef,
  senderMessageId: messageRef,
  recipientMessageId: messageRef,
  content: z.array(z.unknown()).max(256).nullish().catch(undefined),
})
export type SessionMessage = z.infer<typeof sessionMessage>
/** `session_message_chunk`: one content block appended to that message; who it is from and to comes in `session_message`. */
export const sessionMessageChunk = z.object({ messageId: z.string().min(1).max(256), content: contentBlock })
/** Tool call content `session`: a display-only reference to another session the call operates on, such as a subagent. */
export const sessionReference = z.object({ type: z.literal('session'), sessionId: z.string().min(1).max(512) })
/** Far above any real report; it only bounds what an agent can make one take. The list itself has its own bound. */
export const COMMAND_REPORT_LIMIT = 5_000
export const availableCommand = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[^\s\u0000-\u001f\u007f]+$/u),
  description: z.string().nullish(),
  input: z.object({ hint: z.string().nullish() }).nullish(),
})
export type AvailableCommand = z.infer<typeof availableCommand>
const planEntryInput = z.object({ content: z.string(), status: optionalText, priority: optionalText, note: optionalText })
export const planUpdate = z.object({ entries: z.array(planEntryInput) })
const planId = z.string().min(1).max(256)
/**
 * `plan_update`: one of a session's plans by its ID, whole each time, as entries or as Markdown. Latch advertises the
 * capability (`clientCapabilities`) except to a harness whose profile takes plan approval itself; an agent that sends
 * it unasked is still read. An entry Latch cannot read is left out, as the schema has clients do, where the older
 * `plan` drops the whole update.
 */
export const planIdUpdate = z.object({
  plan: z.discriminatedUnion('type', [
    z.object({ type: z.literal('items'), planId, entries: z.array(z.unknown()) }),
    z.object({ type: z.literal('markdown'), planId, content: z.string() }),
  ]),
})
export const planIdEntry = planEntryInput
/** `plan_removed`: the agent gave that plan up. */
export const planRemoved = z.object({ planId })
export const modeUpdate = z.object({ currentModeId: z.string() })
export const configUpdate = z.object({ configOptions: z.array(z.unknown()) })
export const infoUpdate = z.object({ title: optionalText })
/**
 * What a Harness says of its service's queue, at the `_meta` path its plugin's offer declares (`AgentRecord.queue`).
 * A malformed `position` or `message` is dropped on its own; without a string `state` the report is ignored.
 */
export const harnessQueueStatus = z.object({
  state: z.string().max(64),
  position: z.number().int().nonnegative().max(1_000_000_000).nullish().catch(undefined),
  message: z.string().nullish().catch(undefined),
})
/** The agent's context window and, when it knows, its cost; fields it leaves out or sends malformed are dropped. */
export const usageUpdate = z.object({
  used: z.number().nonnegative().finite().optional().catch(undefined),
  size: z.number().positive().finite().optional().catch(undefined),
  _meta: z
    .object({
      latchClaudeContext: z
        .object({
          turnId: z.string().max(128).optional().catch(undefined),
          breakdown: contextBreakdown.optional().catch(undefined),
        })
        .optional(),
      latchCodexContext: z.object({ turnId: z.string().max(128).optional() }).optional(),
    })
    .optional()
    .catch(undefined),
  cost: z
    .object({ amount: z.number().nonnegative().finite(), currency: z.string().regex(/^[A-Z]{3}$/u) })
    .nullish()
    .catch(undefined),
})

/** A live advisory from the agent, not part of its history. `severity` is an open set; unknown values read as info. */
export const noticeUpdate = z.object({
  severity: z.string().max(64).nullish(),
  title: z.string().min(1),
  description: z.string().nullish(),
})
/** One compaction, addressed by its ID; later reports patch it. `status` is an open set, and one not told is under way. */
export const compactionUpdate = z.object({
  compactionId: z.string().min(1).max(256),
  status: z.string().max(64).nullish(),
  latchClaudeCompaction: contextCompactionMetrics
    .extend({ turnId: z.string().max(128).optional().catch(undefined) })
    .optional()
    .catch(undefined),
  latchCompaction: contextCompactionMetrics.optional().catch(undefined),
  summary: z.array(z.unknown()).nullish(),
  error: z.string().nullish(),
})
export const compactionChunk = z.object({ compactionId: z.string().min(1).max(256), content: contentBlock })

/** Any string: kinds Latch does not know are filtered out rather than failing the whole request. */
export const permissionKind = z.string().max(256)
export const permissionRequest = z.object({
  sessionId: z.string(),
  toolCall: toolFields,
  options: z
    .array(z.object({ optionId: z.string().min(1).max(256), name: z.string().max(2000), kind: permissionKind }))
    .min(1)
    .max(16)
    .refine(options => new Set(options.map(option => option.optionId)).size === options.length, 'Duplicate optionId'),
})
export type PermissionOption = z.infer<typeof permissionRequest>['options'][number]

const tokenCount = z.number().nonnegative().finite()
/** Tokens as ACP's prompt answer names them: input counts cached input, output counts thinking. */
const turnTokens = z.object({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  cachedReadTokens: tokenCount.nullish().catch(undefined),
  cachedWriteTokens: tokenCount.nullish().catch(undefined),
  thoughtTokens: tokenCount.nullish().catch(undefined),
})
export type TurnTokens = z.infer<typeof turnTokens>

/** Two parts of one turn counted as one: a count either part reports stays reported. */
export function addTurnTokens(first: TurnTokens | undefined, second: TurnTokens | undefined): TurnTokens | undefined {
  if (!first) return second
  if (!second) return first
  const sum = (key: 'cachedReadTokens' | 'cachedWriteTokens' | 'thoughtTokens') =>
    first[key] == null && second[key] == null ? {} : { [key]: (first[key] ?? 0) + (second[key] ?? 0) }
  return {
    inputTokens: first.inputTokens + second.inputTokens,
    outputTokens: first.outputTokens + second.outputTokens,
    ...sum('cachedReadTokens'),
    ...sum('cachedWriteTokens'),
    ...sum('thoughtTokens'),
  }
}
/**
 * The session update a wire that reads token counts itself sends while a turn runs (Codex's app-server): `TurnTokens`
 * beside `sessionUpdate`, with `scope` saying whether it counts the whole session or this turn.
 */
export const TOKENS_UPDATE = '_latch_tokens'
export const tokensUpdate = turnTokens.extend({
  scope: z.enum(['session', 'turn']),
  /** Latch's user message, when the wire matched the report's native turn. */
  turnId: z.string().max(128).optional(),
  /** This is the previous native turn's total, before the named Latch input. */
  beforeTurnId: z.string().max(128).optional(),
  /** This turn's output that streamed as text and reasoning, and for how long by the Harness's own times. */
  stream: z.object({ outputTokens: z.number().positive().finite(), ms: z.number().positive().finite() }).optional().catch(undefined),
})

/** Per-step context window and token telemetry emitted by Latch's own native harness wires. */
export const CONTEXT_STEP_UPDATE = '_latch_context_step'
export const contextStepUpdate = z.object({
  stepKey: z.string().min(1).max(200).optional().catch(undefined),
  turnId: z.string().max(128).optional().catch(undefined),
  used: z.number().nonnegative().finite().optional().catch(undefined),
  size: z.number().positive().finite().optional().catch(undefined),
  durationMs: z.number().nonnegative().finite().optional().catch(undefined),
  toolCalls: z.number().int().nonnegative().finite().optional().catch(undefined),
  usage: turnTokens.optional().catch(undefined),
})

/**
 * `_meta` key a wire that reads its Harness's image tool itself (Codex's app-server) puts on that tool's `tool_call` and
 * `tool_call_update`: the row is the picture's place, and an image block in its content is the picture, which the
 * runtime keeps as the row's attachment. Taken only from Latch's own wire.
 */
export const IMAGE_GENERATION_META = 'latch/imageGeneration'

/** One of the harness's own commands with at most two plain words: what a button may send in the person's name. */
const goalCommand = z.string().regex(/^\/[a-z][\w-]{0,63}(?: [\w-]{1,64}){0,2}$/u)
export const sessionGoal = z.object({
  objective: z.string().trim().min(1),
  status: z.enum(GOAL_STATUSES),
  reason: z.string().optional().catch(undefined),
  commands: z
    .object({ pause: goalCommand.optional(), resume: goalCommand.optional(), clear: goalCommand.optional() })
    .optional()
    .catch(undefined),
})
export const sessionMovedUpdate = z.object({ next: z.string().min(1).max(512), cleared: z.boolean() })

export const promptResult = z.object({
  stopReason: z.string(),
  usage: turnTokens.nullish().catch(undefined),
})
/** An uncertain or unrecognized steering reply keeps the request pending until there is evidence of delivery. */
export const steerResult = z.object({ outcome: z.enum(['injected', 'promptRequired', 'failed', 'unknown']) })
export const STEER_METHOD = '_session/steering'
/** ACP's own. A wire answers it by whatever its agent has for naming a session (`AgentWire.renames`). */
export const SET_TITLE_METHOD = 'session/set_title'
/**
 * Latch's own request to a wire that forks the agent's record (`AgentWire.forks`): a new session holding the source
 * session's history as it stood before `before`, the time the source's next turn began. Params `{ sessionId, cwd,
 * before, whole? }`, answered like `session/new`; `ForkRefused` when the agent cannot, with the process left ready for
 * one. `whole`: the source has no turn after that point, so its whole record is what to fork.
 */
export const FORK_METHOD = '_latch/session/fork'
/**
 * Latch's own request to a wire whose harness binds a session to the model provider it began on (Codex's app-server): the
 * session carried onto this process's provider as a new session with the same history. Params as `session/resume`'s,
 * answered like `session/new` with the new session's ID. Only while the session moves to another route.
 */
export const CARRY_METHOD = '_latch/session/carry'
/**
 * Latch's own request to a wire whose harness reports its own MCP servers (Codex's app-server): params `{ sessionId? }`,
 * answered `{ servers, truncated?, namesOnly? }` as `HarnessMcpServer`s. With the session's ID it reads that session's
 * servers as they are, starting nothing; without one, in a process with no session, what the harness has configured,
 * which Codex gives as names only (`namesOnly`, every state `unknown`).
 */
export const MCP_STATUS_METHOD = '_latch/mcp/status'
/**
 * Latch's own request to a wire that reads its harness's limits itself (Codex's app-server): params `{}`, answered with a
 * `QuotaReport`, or `null` when the process runs on a model service or the answer has no figure. It needs no session
 * and runs no turn; `RPC.authRequired` when the harness says it is not logged in.
 */
export const QUOTA_READ_METHOD = '_latch/quota/read'
/**
 * Latch's own request to a wire that redeems one of its subscription's rate-limit reset passes (Codex's app-server):
 * params `{ idempotencyKey }`, answered `{ outcome, report? }` after re-reading limits best-effort.
 */
export const QUOTA_RESET_METHOD = '_latch/quota/reset'
/** The session update such a wire sends as the session's servers start: `{ sessionUpdate, servers }`, all of them. */
export const MCP_STATUS_UPDATE = '_latch_mcp_status'
/** What such a wire answers and sends, as the runtime keeps it: names, states, counts and origins only. */
export const ownMcpStatus = z.object({
  servers: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(1024),
        state: z.enum(['starting', 'ready', 'needs-login', 'failed', 'cancelled', 'disabled', 'not-started', 'unknown']),
        tools: z.number().int().min(0).max(100_000).optional(),
        origin: z.string().max(2048).optional(),
        login: z.string().max(128).optional(),
      }),
    )
    .max(200),
  truncated: z.literal(true).optional(),
  namesOnly: z.literal(true).optional(),
  hooks: z
    .array(
      z.strictObject({
        event: z.string().regex(/^[A-Za-z]{1,64}$/u),
        source: z.string().regex(/^[A-Za-z]{1,64}$/u),
        managed: z.boolean(),
        enabled: z.boolean(),
        trust: z
          .string()
          .regex(/^[A-Za-z]{1,64}$/u)
          .optional(),
      }),
    )
    .max(100)
    .optional(),
  hooksTruncated: z.literal(true).optional(),
})

/** `answered` is a wire of Latch's own: the answer reached the harness after the request was gone. */
export const cancelRequest = z.object({ requestId: z.union([z.string(), z.number()]), answered: z.literal(true).optional() })

/**
 * Which kind of credential the agent uses, as it pushes it outside ACP. Only `kind` and `label` are read: the rest
 * (an account's email and organization among it) is dropped by the schema before anything keeps it.
 */
export const AUTH_STATUS_METHOD = '_auth/status_update'
export const authStatusUpdate = z.object({
  authStatus: z.object({ kind: z.string().max(64), label: z.string().max(2000).optional().catch(undefined) }),
})
/** ACP's own query for account quota pools, asked only of an agent that announced `agentCapabilities.quota`. */
export const QUOTA_STATUS_REQUEST = 'quota/status'
/** The notification such an agent sends when its quota pools change: a whole snapshot, like `quota/status`. */
export const QUOTA_STATUS_UPDATE = 'quota/status_update'

/** ACP's own query for the same, asked only of an agent that announced `agentCapabilities.auth.status`. */
export const AUTH_STATUS_REQUEST = 'auth/status'
/** The notification such an agent sends when its status changes: a whole snapshot, as the answer to the query is. */
export const AUTH_STATUS_UPDATE = 'auth/status_update'
/**
 * The answer to `auth/status` and the params of `auth/status_update`. `state` is an open set. Of each account only its
 * `label` and `active` are read: its `name`, `email`, `organization` and `description` are dropped by the schema before
 * anything keeps them. An account Latch cannot read is left out, as the schema has clients do.
 */
export const authStatus = z.object({
  state: z.string().max(64),
  accounts: z
    .array(z.unknown())
    .max(64)
    .transform(accounts =>
      accounts.flatMap(
        account => z.object({ label: z.string().max(2000), active: z.boolean().nullish().catch(undefined) }).safeParse(account).data ?? [],
      ),
    )
    .nullish()
    .catch(undefined),
})
