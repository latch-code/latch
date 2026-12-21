/** Stable product interfaces. No upstream harness types cross this module. */
import type { HarnessDriver } from './harness.ts'
import type { TransportDriver } from './transports.ts'
export type * from './transports.ts'
import type {
  LatchUiDocument,
  McpAppMeta,
  ModelCapabilities,
  PluginChatMessage,
  PluginHarnessOffer,
  PluginReplyFormat,
  PluginSettingField,
  PluginSettingValue,
  ProviderKind,
  TaskSummary,
  TurnSpend,
  UiPanelDocument,
  UiPanelInfo,
} from '@latch-code/protocol/types'

export type { PluginInfo, PluginSettingField, PluginSettingType, PluginSettingValue } from '@latch-code/protocol/types'

export interface ToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
  /**
   * Opaque text the provider keeps with the call, such as a thought signature or the signed reasoning of the
   * response that made it, and `by`, who made it: protocol, service and model. The session's history keeps it, at most
   * 1 MiB, out of what clients see; a provider sends it back only where `by` names itself. `scope: 'turn'` says the
   * provider sends it back only within the turn that made it, so the history drops it when a new turn begins.
   */
  signature?: { by: string; value: string; scope?: 'turn' }
}
export type AttachmentContent =
  | { type: 'image'; mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string }
  | { type: 'text'; text: string; name: string }
export interface ModelMessage {
  attachments?: AttachmentContent[]
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  /** User input added to the active turn, so the provider can retain the turn's tool state. */
  steered?: true
  toolCalls?: ToolCall[]
  toolCallId?: string
  isError?: boolean
}
export type ModelDelta =
  | { type: 'text'; text: string }
  /** Another service answered than the one asked: a 「出错时改用」 candidate, by ID and model. Sent before its reply. */
  | { type: 'route'; providerId: string; model: string }
  /** Reasoning the model reported, shown to the user. This text is never sent back; a signed copy may be, in `ToolCall.signature`. */
  | { type: 'reasoning'; text: string }
  | { type: 'tool-call'; call: ToolCall }
  /**
   * Tokens of this request. `inputTokens` is all input and `outputTokens` all output; the optional parts say how much
   * of them was a cache read or write, or reasoning, when the service reports it.
   */
  | {
      type: 'usage'
      inputTokens: number
      outputTokens: number
      cacheReadTokens?: number
      cacheWriteTokens?: number
      reasoningTokens?: number
      /** What the service's reply itself says this request cost (`usage.cost`), when it says so; never worked out by the provider. */
      cost?: number
    }
  /**
   * What this request cost, when known, and where a monthly budget that covers it stands. Sent only by the Host's own
   * scheduling, before `finish`; a plugin's provider never sends it.
   */
  | { type: 'spend'; spend: TurnSpend }
  | { type: 'finish'; reason: 'stop' | 'tool-calls' }
export interface ToolPreview {
  /** Short human summary shown on the tool row and approval card. */
  title?: string
  /**
   * What this one call will do, as a short label for its approval card in place of the general sentence: 「在
   * localhost:5173 点击 "保存"」. Display only; it never changes the Host's risk class.
   */
  summary?: string
  /** `previous` says whether the file existed: `none` is a new file, `unavailable` existed but is not shown. */
  diffs?: Array<{ path: string; oldText?: string; newText: string; previous?: 'none' | 'text' | 'unavailable' }>
}
/** A folder of the session's project, as a tool sees it. */
export interface SessionFolder {
  /** The folder's ID inside the project; the model passes it to select the folder. */
  id: string
  /** Absolute path. */
  path: string
  /** The primary folder: the session's working directory and `workspaceRoot`. */
  primary: boolean
}
/** An image a tool returns with its text, base64 encoded: the Host keeps it as a private attachment of the session. */
export interface ToolImage {
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  data: string
}
/**
 * What `execute` resolves to. `images` reach the model with the result: inside the tool result where its protocol takes
 * images there, otherwise in a user message right after the results that names the tool. A run whose model cannot see
 * images (`vision`) does not offer a tool that declares `returnsImages`, and drops images from any other tool.
 */
export interface ToolResult {
  text: string
  /** A result's public status/metadata without file contents, for devices whose data scope is work. Not model input. */
  textWithoutFiles?: string
  images?: ToolImage[]
  /** Validated inline Generative UI document emitted by Latch's built-in `render_ui` tool. */
  ui?: LatchUiDocument
  /** Host-verified SEP-1865 MCP App view metadata attached to a remote MCP tool call. */
  mcpApp?: McpAppMeta
}
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  requiresApproval: boolean
  /** A cooperative user-input tool: waiting time is excluded from the run's working duration. Does not change risk. */
  waitsForUser?: boolean
  /** It answers with images (`ToolResult.images`): a run whose model cannot see images does not offer it. */
  returnsImages?: boolean
  /** Called after the tool result is durably stored, before the model continues. Never acknowledges an uncommitted result. */
  resultCommitted?(context: { sessionId: string; callId: string; state: 'completed' | 'failed' | 'cancelled' }): Promise<void>
  /**
   * Optional short name of what the tool does, in the product's language: 「读取文件」, 「写入文件」. Tool rows and approval
   * cards show it with the call's object; without it they show `name`. Display only: it never changes the Host's risk
   * class, and invisible or direction-changing characters in it are shown escaped.
   */
  title?: string
  /** Optional presentation hint for tool rows' icons and verbs, e.g. `read`, `edit`, `execute`. */
  kind?: 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other'
  /** Optional, side-effect free. Describes a call before it runs, e.g. the diff a write would apply. */
  preview?(
    args: Record<string, unknown>,
    context: { sessionId?: string; workspaceRoot: string; workspaceFolders?: ReadonlyArray<SessionFolder>; signal: AbortSignal },
  ): Promise<ToolPreview>
  execute(
    args: Record<string, unknown>,
    context: {
      sessionId: string
      callId: string
      /** The primary folder of the session's project. */
      workspaceRoot: string
      /** Every folder of the session, primary first. Latch's runtime always sets it; absent from older drivers, where `workspaceRoot` is the only folder. */
      workspaceFolders?: ReadonlyArray<SessionFolder>
      signal: AbortSignal
      /** The approval the person gave this call, when it asked for one. */
      approvalId?: string
      /** Scoped edit grant from Standard. A file writer calls it immediately before publishing a change. */
      authorizeFileWrite?: () => void
      /**
       * Marks time the call spends waiting for a person (a takeover, say) as waiting rather than working: calling it
       * opens such a wait, and calling what it returns closes it. Absent from older drivers.
       */
      waitForUser?: () => () => void
    },
  ): Promise<ToolResult>
}
export interface ModelProvider {
  modelCapabilities?: Readonly<Record<string, ModelCapabilities>>
  id: string
  name: string
  /** Default model ID. */
  model: string
  /** Model IDs the user enabled for this provider. Absent means only `model`. */
  models?: string[]
  /**
   * `model` in the request overrides the default; providers must not silently substitute another. `effort` is one of
   * `modelCapabilities[model].thinking`; absent leaves the model's default, and a level the model does not declare fails.
   */
  stream(request: {
    messages: ModelMessage[]
    tools: ToolDefinition[]
    signal: AbortSignal
    model?: string
    effort?: string
    /** The run asking, for a provider that schedules its requests by session and turn; never a credential. */
    run?: { sessionId: string; runId: string }
  }): AsyncIterable<ModelDelta>
}
/**
 * A model service on this computer that a plugin runs or finds, offered to the person to add under 设置 › 模型. The
 * person adds it as an ordinary saved service and confirms its address once; the plugin never sees the key. Only
 * `http://127.0.0.1:<port>` or `http://[::1]:<port>` endpoints are accepted. One offer speaks one protocol.
 */
export interface ModelServiceOffer {
  /** Local to the plugin; same shape as a saved service's ID (`/^[a-z0-9][a-z0-9_-]{0,47}$/`). */
  id: string
  name: string
  kind: ProviderKind
  /** Default true. */
  requiresKey?: boolean
  /** Shown while it is not running: what the person does to start it. Plain text, at most 240 characters. */
  help?: string
  /** Where it listens now, e.g. `http://127.0.0.1:8080/v1`. Undefined: not running. Called with a 2 s deadline. */
  endpoint(context: { signal: AbortSignal }): Promise<string | undefined> | string | undefined
}
/**
 * A program on this computer that speaks ACP, offered to the person as a Harness under 设置 › Harness. `command` is a
 * program name (no path) found on PATH as a custom Harness command is; the person adds it with one confirmation on this
 * Mac, which shows the command, its arguments and the login line. It then runs as an ordinary custom Harness, with the
 * person's permissions: not a sandbox. Also declared as `harnesses` in latch-plugin.json.
 */
export type HarnessOffer = PluginHarnessOffer
/**
 * A method of the plugin's Host module that its own pages call (`latch.plugin.call(name, input)`), when a page's
 * `plugin.methods` lists the name and the person approved that. The Host checks the page, the device's scope for
 * `access` and, with `local`, that the call comes from this computer; `run` and `admin` calls are audited first.
 */
export interface PluginMethodDefinition {
  /** `^[a-z][a-zA-Z0-9_.-]{0,63}$`, unique within the plugin. */
  name: string
  /** The device scope a call needs. Default `admin`. */
  access?: 'view' | 'run' | 'admin'
  /** Only from this computer (`host.sock`). Default true. */
  local?: boolean
  /** Default 30000, at most 120000; then `signal` aborts and the page gets `timeout`. */
  timeoutMs?: number
  /**
   * `input` is the page's JSON value (at most 64 KiB); the result must be JSON (at most 256 KiB). A thrown `Error`'s
   * message, masked and cut to 500 characters, is what the page reads; never put a secret in it.
   */
  run(input: unknown, context: PluginMethodContext): unknown
}
export interface PluginMethodContext {
  signal: AbortSignal
  /** The call came from this computer (`host.sock`). */
  local: boolean
}
export interface PluginAgentTarget {
  /** Custom Agent ID (`agt_...`), or `'general'` while a 通用 an earlier version wrote is still one of them. */
  id: string
  name: string
  description: string
  harnessId: string
  available: boolean
  /** Whether `policy.json`'s `unattended.maxLevel` currently permits unattended triggers on this Agent. */
  canTrigger: boolean
}
/** Source supplied by the receiving plugin. Routing keys stay on the Host. */
export interface PluginReplySource {
  /** Optional presentation for the original conversation; never part of its identity or permissions. */
  chat?: PluginChatMessage
  account: string
  destination: string
  message: string
  target: Record<string, string>
  /** Verified original receipt time as UTC ISO 8601, from the trusted connector. Required for direct delivery. */
  receivedAt?: string
  /** Stable identity of an eligible conversation, derived from verified event metadata, never the message body. */
  conversation?: { key: string; kind: 'private' | 'group-mention' }
  /**
   * The verified author of this event, for Hosts with `conversationDecisions`. `key` is a stable opaque identity of 64
   * lowercase hex characters, derived from verified event metadata and never from the message text. The Host keeps only
   * a hash of it and a masked `name` (at most 80 characters), which is presentation and never part of the identity.
   */
  sender?: { key: string; name?: string }
}
export type PluginReplyResult = { status: 'sent'; receipt: string; format?: PluginReplyFormat } | { status: 'unavailable' | 'unknown' }
export interface PluginReplyDispatch {
  target: Readonly<Record<string, string>>
  text: string
  operationId: string
  /** Opaque identity of the bound outside turn on this Host; matches `PluginFeedbackEvent.turnId`. */
  turnId?: string
  signal: AbortSignal
  /** Check again after account lookup, immediately before the platform write. */
  authorize(): void
}
export type PluginReplyHandler = (input: PluginReplyDispatch) => Promise<PluginReplyResult>

export type PluginTurnFeedbackPhase = 'accepted' | 'working' | 'waiting-input' | 'streaming' | 'settled'
export type PluginTurnOutcome = 'replied' | 'review-pending' | 'failed' | 'cancelled' | 'no-reply'
/**
 * Best-effort progress of one bound outside turn, delivered only to the active plugin generation that received the
 * event. Held triggers never emit feedback. `streaming` fires only when the conversation holds a standing direct-reply
 * permission and the Agent is writing inside its final reply envelope; ordinary reasoning and tool data stay in Latch.
 */
export interface PluginFeedbackEvent {
  /** Opaque identity of this bound outside turn; matches `PluginReplyDispatch.turnId`. */
  turnId: string
  /** The reply target of the event that started this turn, exactly as the plugin supplied it. */
  target: Readonly<Record<string, string>>
  phase: PluginTurnFeedbackPhase
  /** Whether the conversation currently permits unreviewed direct replies for this turn. */
  directReply: boolean
  /** Short, sanitized, high-level status label (no file paths, arguments or secrets), e.g. for `working` or `waiting-input`. */
  activity?: string
  /** Current verified partial reply body for `phase: 'streaming'`, never secret-bearing and never internal prose. */
  text?: string
  /** Set only for `phase: 'settled'`. */
  outcome?: PluginTurnOutcome
  /** Confirmed reply receipt when `outcome` is `'replied'`. */
  receipt?: string
  /** Aborts after the Host's feedback deadline; stop platform writes once aborted. */
  signal: AbortSignal
  /** Check again immediately before any platform write that exposes `text` or mutates the conversation. */
  authorize(): void
}
export type PluginFeedbackHandler = (event: PluginFeedbackEvent) => void | Promise<void>

export interface PluginDecisionOption {
  /** Opaque: hand it back unchanged in `decide()`. */
  id: string
  /** Written by the Agent, at most 80 characters on one line. Show it as untrusted text. */
  label: string
}
/** One pending decision the Host offers to the conversation it belongs to. The person can always answer it in Latch too. */
export interface PluginDecisionOffer {
  /** Opaque and valid only on this running Host; never reused for another decision. */
  decisionId: string
  /** This Host only offers an Agent's single-choice question. Ignore an offer of a kind you do not know. */
  kind: 'question'
  /** The reply target of the event that started this turn, exactly as the plugin supplied it. */
  target: Readonly<Record<string, string>>
  /** Written by the Host, at most 80 characters. */
  title: string
  /** One or two single lines written by the Agent, each at most 200 characters. A question that holds a secret is never offered. */
  lines: readonly string[]
  /** Two to six choices. */
  options: readonly PluginDecisionOption[]
  /** UTC ISO 8601; the Host refuses a later choice. */
  expiresAt: string
  /** Aborts after 30 seconds. Do not post once it has aborted. */
  signal: AbortSignal
  /** Check again immediately before the platform write. */
  authorize(): void
}
/** `receipt`: one visible line naming what was shown (a card or message ID). It is handed back when the decision settles. */
export type PluginDecisionOfferResult = { status: 'shown'; receipt: string } | { status: 'unavailable' | 'unknown' }
export type PluginDecisionHandler = (offer: PluginDecisionOffer) => Promise<PluginDecisionOfferResult>
/** Told once per shown decision, for whatever reason it stopped waiting. It may be told before the `decide()` that settled it returns. */
export interface PluginDecisionSettlement {
  decisionId: string
  target: Readonly<Record<string, string>>
  receipt: string
  /**
   * `answered-here`: a choice reported through `decide()` was accepted. `answered-in-latch`: a person answered in Latch.
   * `closed`: the turn ended, was stopped or the question was withdrawn. `expired`: the grant, the plugin generation or
   * the time limit ended first.
   */
  outcome: 'answered-here' | 'answered-in-latch' | 'closed' | 'expired'
  /** The accepted choice, only for `answered-here`. */
  option?: PluginDecisionOption
  /** Aborts after 30 seconds. */
  signal: AbortSignal
}
export type PluginDecisionSettledHandler = (settlement: PluginDecisionSettlement) => void | Promise<void>
/** A choice made in the conversation. Every value must come from verified event metadata, never from message text. */
export interface PluginDecisionInput {
  decisionId: string
  optionId: string
  /** The verified person who chose: the same derivation as `PluginReplySource.sender.key`. */
  sender: { key: string }
  /** The verified conversation the choice was made in: the same derivation as `PluginReplySource.conversation.key`. */
  conversation: { key: string }
}
/**
 * `already-answered`: someone answered first. `expired`: the decision is over or unknown to this Host. `not-allowed`:
 * this person or conversation holds no permission for it. `confirm-in-latch`: it can only be confirmed in Latch now.
 * `unknown-option`: not one of the offered choices. `rate-limited`: too many choices from this conversation in a
 * minute. `unavailable`: the Host could not record it; nothing was answered.
 */
export type PluginDecisionResult =
  | { status: 'accepted' }
  | {
      status: 'refused'
      reason: 'already-answered' | 'expired' | 'not-allowed' | 'confirm-in-latch' | 'unknown-option' | 'rate-limited' | 'unavailable'
    }

export interface PluginAgentTriggerInput {
  /** Caller-chosen idempotency key (`^[A-Za-z0-9_.:-]{8,128}$`). */
  requestId: string
  /**
   * Target Agent ID (`agt_...`), or `'general'` only while that Agent exists: `list()` may be empty, and a trigger whose
   * Agent is gone is refused (404 `agent-not-found`) and reaches no other one.
   */
  agentId: string
  /** Optional external thread key (`^[A-Za-z0-9_.:/-]{1,128}$`); continues a dedicated topic session per `(pluginId, agentId, threadKey)`. */
  threadKey?: string
  /** Opt in to a reply to this exact incoming event under the owner’s selected policy. */
  reply?: PluginReplySource
  /** Optional title for a newly created topic session. */
  title?: string
  /** Untrusted external event prompt delivered to the Agent (`1..16000` chars). */
  prompt: string
  /** Optional project ID (`'default'` or a saved project ID); absent uses the Agent's default project or fixed home. */
  projectId?: string
}
export interface PluginAgentTriggerResult {
  /** The topic session the event started or continued; empty when `status` is `'held'`. */
  sessionId: string
  created: boolean
  replayed: boolean
  /**
   * `'held'`: the Agent takes outside events only from people its owner listed and this sender is not one of them. No
   * turn started and none may ever start; the owner decides in Latch. Say nothing in the conversation about it, and do
   * not retry: the same `requestId` answers `'held'` again. Absent: the event was accepted as before.
   */
  status?: 'held'
}
export interface PluginAgentBridge {
  /** Hosts supporting a person's standing permission for replies to one verified conversation. */
  readonly conversationReplies?: true
  /** Accepts original receipt times; older Hosts can only safely review drafts from a buffered connector. */
  readonly conversationReplyTiming?: true
  /** The Host verified this installation of the Lark connector and supports direct conversation replies by default. */
  readonly larkConversationDefaults?: true
  /**
   * Hosts where the owner may let one verified sender of one verified conversation answer an Agent's questions there:
   * `PluginReplySource.sender`, `registerDecisionHandler` and `decide` are understood.
   */
  readonly conversationDecisions?: true
  /** Hosts that emit turn lifecycle and authorized direct-reply progress to a registered feedback handler. */
  readonly conversationFeedback?: true
  /** Available on Hosts with source-bound replies. Register during plugin activation. */
  registerReplyHandler?(handler: PluginReplyHandler, options: { outboundTools: readonly string[] }): void
  /**
   * Available with `conversationDecisions`. Register once, during plugin activation, after `registerReplyHandler`.
   * `handler` shows one pending decision in its conversation; `settled` is told once when a shown decision stops waiting.
   */
  registerDecisionHandler?(handler: PluginDecisionHandler, options?: { settled?: PluginDecisionSettledHandler }): void
  /**
   * Available with `conversationFeedback`. Register once, during plugin activation, after `registerReplyHandler`.
   * Receives best-effort progress for bound outside turns (`accepted` -> `working` / `waiting-input` / `streaming` -> `settled`).
   */
  registerFeedbackHandler?(handler: PluginFeedbackHandler): void
  /**
   * Available with `conversationDecisions`. Reports a choice made in the conversation. Resolves with the Host's verdict;
   * rejects only for a malformed input (400) or a plugin that is no longer active (409).
   */
  decide?(input: PluginDecisionInput): Promise<PluginDecisionResult>
  list(): Promise<PluginAgentTarget[]>
  trigger(input: PluginAgentTriggerInput): Promise<PluginAgentTriggerResult>
}
export interface PluginServiceConnection {
  baseURL: string
  port: number
  state: 'starting' | 'running' | 'stopped' | 'port-in-use' | 'failed' | 'waiting-login' | 'waiting-setting'
  /** Present only while this plugin's own declared service runs with `{tokenFile}` and has passed its health check. */
  token?: string
}
export interface PluginContext {
  registerProvider(provider: ModelProvider): void
  registerModelService(offer: ModelServiceOffer): void
  registerHarnessOffer(offer: HarnessOffer): void
  /** A Host method for this plugin's pages; registered per activation and gone with it. */
  registerMethod(method: PluginMethodDefinition): void
  registerTool(tool: ToolDefinition): void
  registerHarness(driver: HarnessDriver): void
  registerTransport(driver: TransportDriver): void
  registerUiPanel(panel: UiPanelDefinition): void
  registerClientPanel(panel: ClientPanelDefinition): void
  registerSkill(skill: SkillDefinition): void
  onDispose(dispose: () => void | Promise<void>): void
  /** What a person saved for this plugin's declared settings, as of this activation; a saved change activates it again. */
  readonly settings: PluginSettings
  /**
   * The absolute path of a program on this computer, found the way the Host finds the commands it runs (its own PATH
   * and the person's login shell), or undefined. A name with a path separator is never looked up.
   */
  findCommand(name: string): string | undefined
  /** Lists Personal Agents and dispatches untrusted external event triggers into dedicated unattended topic sessions. */
  readonly agents?: PluginAgentBridge
  /** Loopback connection details for one of this plugin's own declared `services` in `latch-plugin.json`. */
  service?(id: string): PluginServiceConnection | undefined
}
/**
 * The plugin's declared settings by key, for a typed `context.settings`: `latch-plugin types` writes
 * `src/latch-plugin.d.ts`, which augments this (`declare module '@latch-code/plugin-sdk'`) with each non-secret field's value
 * type, and `LatchPluginSecretsMap` with each secret field. While both are empty, any key is accepted.
 */
export interface LatchPluginSettingsMap {}
/** The plugin's declared `secret` fields by key (the value is always `true`); see `LatchPluginSettingsMap`. */
export interface LatchPluginSecretsMap {}
/** A read-only view of the plugin's settings, typed by its declared fields once `latch-plugin types` generated them. */
export type PluginSettings = [keyof LatchPluginSettingsMap, keyof LatchPluginSecretsMap] extends [never, never]
  ? AnyPluginSettings
  : DeclaredPluginSettings
/** A read-only view of the plugin's settings. Only Host modules receive it; client panels never do. */
export interface AnyPluginSettings {
  /** A saved value, else the declared default; `undefined` for an unset field without one, an undeclared key or a secret. */
  get(key: string): PluginSettingValue | undefined
  /** A `secret` field's value. Keep it inside the Host: never in tool results, panels, logs or errors. */
  secret(key: string): string | undefined
}
/** `PluginSettings` for a plugin whose fields `latch-plugin types` declared: only their keys, with their value types. */
export interface DeclaredPluginSettings {
  /** A saved value, else the declared default; `undefined` only for a field without a default that is unset. */
  get<K extends keyof LatchPluginSettingsMap>(key: K): LatchPluginSettingsMap[K]
  /** A `secret` field's value. Keep it inside the Host: never in tool results, panels, logs or errors. */
  secret(key: keyof LatchPluginSecretsMap): string | undefined
}
export interface SkillDefinition {
  /** Local to this package. Enabled skills are included in each Standard run, including chat. */
  id: string
  name: string
  description: string
  content: string
}
/** A bundled ESM component, with React and Latch primitives supplied by the client. No runtime compilation. */
export interface ClientPanelDefinition {
  id: string
  title: string
  description?: string
  harnessIds?: string[]
  /** The client supplies only the current session's context measurements and local turn navigation. */
  context?: true
  source: string
}
export interface ClientPanelLease {
  info: UiPanelInfo
  source: string
  release(): void
}
/** A side-effect-free view of one session. It runs on the Host and returns client-independent presentation data. */
export interface UiPanelContext {
  session: TaskSummary
  signal: AbortSignal
}
export interface UiPanelDefinition {
  /** Local to the plugin; the published panel ID is `<plugin id>:<id>`. */
  id: string
  title: string
  description?: string
  harnessIds?: string[]
  /** False keeps this as a package data source without adding another visible tab. It is still view-authorized. */
  listed?: boolean
  render(context: UiPanelContext): UiPanelDocument | Promise<UiPanelDocument>
}
export interface UiPanelLease {
  info: UiPanelInfo
  render(context: UiPanelContext): Promise<UiPanelDocument>
  release(): void
}
export interface LatchPlugin {
  id: string
  name: string
  version: string
  description: string
  /** Present for a directory package loaded from latch-plugin.json; legacy module plugins remain supported. */
  package?: { formatVersion: 1 | 2 }
  /** Fields a person fills in; a package's come from `settings` in latch-plugin.json. */
  settings?: readonly PluginSettingField[]
  activate(context: PluginContext): void | Promise<void>
}
/** Compatibility name for existing plugin modules. A plugin may contribute a whole feature. */
export type HarnessPlugin = LatchPlugin

export interface CapabilityLease {
  provider: ModelProvider
  tools: ToolDefinition[]
  /** A detached, run-stable snapshot; IDs are namespaced by the owning package. */
  skills?: SkillDefinition[]
  release(): void
}
export interface HarnessLease {
  driver: HarnessDriver
  release(): void
}
export interface RuntimeRegistry {
  /** `tools: false` leases only the provider's plugin, e.g. for chat runs. */
  acquire(
    providerId: string,
    options?: {
      tools?: boolean
      sourceReplyPlugin?: { id: string; revision: string }
      pluginIds?: ReadonlyArray<string>
      expectedRevisions?: Readonly<Record<string, string>>
    },
  ): CapabilityLease
}
