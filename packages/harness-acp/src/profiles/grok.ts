import { randomUUID } from 'node:crypto'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { GoalStatus, ModelWire, SessionCommandScope, SessionConfigOption, SessionGoal } from '@latch-code/protocol'
import { GROK_BILLING_METHOD, grokQuota } from '../quota.ts'
import { z } from 'zod'
import { GOAL_UPDATE, RPC, RpcError, type ToolFields, type TurnTokens } from '../protocol.ts'
import { elicitationAsk, toolQuestionAsk } from '../questions.ts'
import { grokDialect } from '../wires/dialects/grok.ts'
import { isRecord } from '../wires/process.ts'
import { CLAUDE_PROJECT_SKIP } from './claude-agent.ts'
import { CURSOR_PROJECT_SKIP } from './cursor.ts'
import { grokFailure } from './failure-codes.ts'
import type { CommandDetails, ExtensionRequest, HarnessProfile, ProjectedChild, SessionUpdate, SubagentCallAction } from './types.ts'
import { readStandardSubagentCall } from './subagent-calls.ts'

const count = z.number().nonnegative().finite()
/** The prompt answer's `_meta.usage` (Grok 1.0.x, checked 2026-11-16): this turn's model calls, cached input inside input. */
const turnMeta = z.object({
  _meta: z.object({
    usage: z.object({
      inputTokens: count,
      outputTokens: count,
      cachedReadTokens: count.optional().catch(undefined),
      cacheCreationTokens: count.optional().catch(undefined),
      reasoningTokens: count.optional().catch(undefined),
    }),
  }),
})

function grokTurnUsage(result: unknown): TurnTokens | undefined {
  const parsed = turnMeta.safeParse(result)
  if (!parsed.success) return undefined
  const { inputTokens, outputTokens, cachedReadTokens, cacheCreationTokens, reasoningTokens } = parsed.data._meta.usage
  return {
    inputTokens,
    outputTokens,
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cachedWriteTokens: cacheCreationTokens } : {}),
    ...(reasoningTokens !== undefined ? { thoughtTokens: reasoningTokens } : {}),
  }
}

const name = z.string().min(1).max(200)
const effort = z.object({ value: name, label: name, description: z.string().max(1000).optional().catch(undefined) })
/**
 * `initialize._meta.modelState` (1.0.89): the default model and each model's reasoning efforts, the same list and IDs its
 * session/new then reports as the `model` and `reasoning_effort` options.
 */
const modelState = z.object({
  currentModelId: name,
  availableModels: z
    .array(
      z.object({
        modelId: name,
        name,
        _meta: z
          .object({
            reasoningEffort: name.optional().catch(undefined),
            reasoningEfforts: z.array(effort).max(16).optional().catch(undefined),
          })
          .optional()
          .catch(undefined),
      }),
    )
    .min(1)
    .max(200),
})

/** Grok's thinking option for one model as its session/new reports it, or undefined for a model without one. */
function effortOption(model: z.infer<typeof modelState>['availableModels'][number]): SessionConfigOption | undefined {
  const efforts = model._meta?.reasoningEfforts
  const current = model._meta?.reasoningEffort
  if (!efforts?.length || !current || !efforts.some(item => item.value === current)) return undefined
  return {
    id: 'reasoning_effort',
    name: 'Reasoning Effort',
    category: 'thought_level',
    currentValue: current,
    options: efforts.map(item => ({ value: item.value, name: item.label, ...(item.description ? { description: item.description } : {}) })),
  }
}

/** The model list and each model's thinking before any session, from Grok's answer to initialize. */
export function grokStartCatalogue(
  meta: unknown,
): { options: SessionConfigOption[]; perModel: Array<{ model: string; options: SessionConfigOption[] }> } | undefined {
  const parsed = z.object({ modelState }).safeParse(meta)
  if (!parsed.success) return undefined
  const { currentModelId, availableModels } = parsed.data.modelState
  const current = availableModels.find(model => model.modelId === currentModelId)
  if (!current) return undefined
  const model: SessionConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    currentValue: currentModelId,
    options: availableModels.map(item => ({ value: item.modelId, name: item.name })),
  }
  const thinking = effortOption(current)
  return {
    options: [model, ...(thinking ? [thinking] : [])],
    perModel: availableModels.map(item => ({ model: item.modelId, options: [effortOption(item)].filter(option => option !== undefined) })),
  }
}

/**
 * Grok's saved 「Always allow」 and 「never allow」 answers for the project of `cwd`: `permission.toml` and per-client
 * `permission_<client>.toml` in `$GROK_HOME/sessions/<URL-encoded scope root>/`, the scope root being the git
 * repository's root or else the folder (its user guide, 22-permissions-and-safety「Persistence Is Per Project」). Their
 * shape is not documented, so only whether such a file holds anything is read, never what it says. A scope root whose
 * encoding is longer than a file name (Grok then writes a hashed name) and a worktree's main checkout are not looked up.
 */
export async function grokSavedRules(cwd: string, env: Readonly<Record<string, string>>): Promise<string[]> {
  const home = env.GROK_HOME || (env.HOME ? join(env.HOME, '.grok') : undefined)
  if (!home || !isAbsolute(home)) return []
  let root = cwd
  for (let at = cwd; ; at = dirname(at)) {
    if (
      await lstat(join(at, '.git')).then(
        () => true,
        () => false,
      )
    ) {
      root = at
      break
    }
    if (dirname(at) === at) break
  }
  // The path as given and as resolved: which of the two Grok records was not checked.
  const scopes = [...new Set([root, await realpath(root).catch(() => root)])].map(path => encodeURIComponent(path))
  const saved = new Set<string>()
  for (const scope of scopes.filter(item => Buffer.byteLength(item) <= 255)) {
    const directory = join(home, 'sessions', scope)
    const names = await readdir(directory).catch(() => [] as string[])
    for (const name of names.filter(item => /^permission(?:_[\w.-]+)?\.toml$/u.test(item)).slice(0, 8)) {
      const stats = await lstat(join(directory, name)).catch(() => undefined)
      if (stats?.isFile() && stats.size > 0) saved.add(name)
    }
  }
  return saved.size
    ? [
        `Grok 在这个项目存有你在它自己界面里给过的「始终允许」或「不再允许」回答（${[...saved].join('、')}），在 Latch 的会话里同样生效；Latch 不改也不显示其内容。`,
      ]
    : []
}

const GATEWAY_CONFIG = 'config.toml'
/** Grok Build's `api_backend` for each protocol (docs.x.ai/build/settings, "Example config.toml"). */
const BACKENDS: Partial<Record<ModelWire, string>> = {
  'chat-completions': 'chat_completions',
  responses: 'responses',
  'anthropic-messages': 'messages',
}
/** A TOML basic string: JSON's escapes are TOML's, for the model IDs and addresses written here. */
const text = (value: string) => JSON.stringify(value)

/**
 * What keeps the session's token in Grok alone. With its own home it still reads the person's real home for other
 * tools' configuration, and every stdio MCP server it starts from there inherits its whole environment, the token
 * included (Grok 1.0.89, checked 2026-11-20 with a recording server in a temporary HOME):
 * - `compat.*.mcps`: `~/.claude.json`, `~/.cursor/mcp.json` and the project's `.cursor/mcp.json`;
 * - the Claude import marker (`[claude_compat] imported`, what `/import-claude` writes): the plugins Claude's
 *   `enabledPlugins` turns on, with their MCP servers, and a project's `.mcp.json`. It also drops the allow rules of
 *   `~/.claude/settings.json`; its deny rules stay;
 * - `compat.*.hooks`: Claude's, Cursor's and Codex's hooks, documented but not seen to run without folder trust.
 * Its bash tool and terminals leave out the token by `shell_environment_policy` (its documentation; not checked
 * without a turn). The variables repeat the switches so that a definition's own cannot turn them back on.
 */
const ISOLATION = [
  '[claude_compat]',
  'imported = true',
  '',
  '[compat.claude]',
  'mcps = false',
  'hooks = false',
  '',
  '[compat.cursor]',
  'mcps = false',
  'hooks = false',
  '',
  '[compat.codex]',
  'hooks = false',
  '',
  '[shell_environment_policy]',
  'exclude = ["LMG_TOKEN"]',
  '',
].join('\n')
const ISOLATION_ENV = {
  GROK_CLAUDE_MCPS_ENABLED: '0',
  GROK_CURSOR_MCPS_ENABLED: '0',
  GROK_CLAUDE_HOOKS_ENABLED: '0',
  GROK_CURSOR_HOOKS_ENABLED: '0',
}

/**
 * Grok Build's custom models for a session on a model service: one per model of the service, each naming the variable
 * its key is read from, with the session's as the default and as the model of its own web search tool.
 */
export function grokGatewayModels(baseURL: string, wire: ModelWire, model: string, models: readonly string[]): string {
  const backend = BACKENDS[wire]
  if (!backend) throw new Error(`Grok Build is not pointed at ${wire}`)
  // Its Responses and Chat addresses end in the version; Anthropic's is given the same way.
  const address = wire === 'anthropic-messages' ? `${baseURL}/v1` : baseURL
  return [
    '[models]',
    `default = ${text(model)}`,
    `web_search = ${text(model)}`,
    ...models.flatMap(id => [
      '',
      `[model.${text(id)}]`,
      `model = ${text(id)}`,
      `name = ${text(id)}`,
      `base_url = ${text(address)}`,
      'env_key = "LMG_TOKEN"',
      `api_backend = ${text(backend)}`,
    ]),
    '',
  ].join('\n')
}

/**
 * Grok Build's user configuration for a session on a model service: its custom models and what keeps the token in
 * Grok. It is the whole of a home directory of the session's own (`GROK_HOME`), since the user configuration is the
 * only documented place for a custom model: the person's own Grok login, hooks, plugins and MCP servers are not in
 * that home, so a model of xAI's own has no login to answer with there.
 */
function gatewayConfig(baseURL: string, wire: ModelWire, model: string, models: readonly string[]): string {
  return `${grokGatewayModels(baseURL, wire, model, models)}\n${ISOLATION}`
}

const callId = z.string().min(1).max(256)
const exitPlan = z.object({
  toolCallId: callId,
  planContent: z
    .string()
    .max(256 * 1024)
    .nullish(),
})
const askedOf = z.object({ toolCallId: callId.optional().catch(undefined), questions: z.unknown() })
const elicited = z.looseObject({ mode: z.string().max(32) })

/**
 * What Grok asks its client outside ACP (its source, `exit_plan_mode`, `ask_user_question` and `mcp_elicitation`
 * types). An answer it cannot read is taken as `cancelled`; an error to the plan's ask ends the turn with plan mode
 * still on, which is what nobody having answered means.
 */
const ASKS: Record<string, ExtensionRequest> = {
  'x.ai/exit_plan_mode': {
    ask(params) {
      const parsed = exitPlan.safeParse(params)
      if (!parsed.success) return undefined
      const plan = parsed.data.planContent?.trim()
      return {
        toolCall: {
          toolCallId: parsed.data.toolCallId,
          title: plan ? '计划' : '结束规划，开始执行',
          name: 'exit_plan_mode',
          kind: 'other',
        },
        options: [
          { optionId: 'approved', name: '接受计划', kind: 'allow_once' },
          { optionId: 'cancelled', name: '不接受', kind: 'reject_once' },
        ],
        ...(plan ? { plan } : {}),
      }
    },
    answer(optionId) {
      if (optionId === 'approved' || optionId === 'cancelled') return { outcome: optionId }
      throw new RpcError(RPC.cancelled, 'The plan was not answered.')
    },
  },
  'x.ai/ask_user_question': {
    question(params) {
      const parsed = askedOf.safeParse(params)
      if (!parsed.success) return undefined
      return toolQuestionAsk(
        parsed.data.questions,
        {
          answered(answers) {
            const own = answers.filter(answer => answer.own)
            return {
              outcome: 'accepted',
              // It names an answer in the person's own words 「Other」 and reads the words from the notes.
              answers: Object.fromEntries(answers.map(answer => [answer.question, answer.picks.length ? answer.picks : ['Other']])),
              ...(own.length ? { annotations: Object.fromEntries(own.map(answer => [answer.question, { notes: answer.own }])) } : {}),
            }
          },
          unanswered: () => ({ outcome: 'cancelled' }),
        },
        parsed.data.toolCallId,
      )
    },
  },
  // ACP's own question under another name, its answer one level flatter. A link to open is not shown.
  'x.ai/mcp/elicit': {
    question(params) {
      const parsed = elicited.safeParse(params)
      if (!parsed.success) return undefined
      const ask = elicitationAsk(params)
      if (!ask) return { prompt: '', questions: [], unshown: 'form', reply: () => ({ outcome: 'decline' }) }
      return {
        ...ask,
        reply(result) {
          const { action, ...content } = ask.reply(result) as { action: string }
          return { outcome: action, ...content }
        },
      }
    },
  },
}

/** Its requests by the names ACP gives an extension and by its own, read flat or wrapped with the method's name. */
const REQUESTS: Record<string, ExtensionRequest> = Object.fromEntries(
  Object.entries(ASKS).flatMap(([method, request]) => {
    const flat = (params: unknown) =>
      z.object({ method: z.literal(method), params: z.looseObject({}) }).safeParse(params).data?.params ?? params
    const read: ExtensionRequest =
      'question' in request
        ? { question: params => request.question(flat(params)) }
        : 'ask' in request
          ? { ask: params => request.ask(flat(params)), answer: request.answer }
          : request
    return [
      [method, read],
      [`_${method}`, read],
    ]
  }),
)

const SCOPES: Readonly<Record<string, SessionCommandScope>> = {
  local: 'project',
  repo: 'project',
  project: 'project',
  user: 'user',
  server: 'user',
  plugin: 'plugin',
}
const skillMeta = z.object({ _meta: z.object({ scope: z.string().optional(), workflowSource: z.string().optional() }) })

/**
 * Whose a listed skill or workflow is: the ones that come with Grok, `bundled` or `builtin`, are its own. Of its aliases
 * it lists none; these two are its source's.
 */
export function grokCommand(command: Readonly<Record<string, unknown>>): CommandDetails {
  if (command.name === 'session-info') return { aliases: ['status', 'info'] }
  const meta = skillMeta.safeParse(command).data?._meta
  const said = meta?.scope ?? meta?.workflowSource
  return said !== undefined && Object.hasOwn(SCOPES, said) ? { scope: SCOPES[said]! } : {}
}

const GOAL_STATUS: Readonly<Record<string, GoalStatus>> = {
  active: 'active',
  user_paused: 'paused',
  back_off_paused: 'paused',
  no_progress_paused: 'paused',
  infra_paused: 'paused',
  blocked: 'blocked',
  budget_limited: 'limited',
  complete: 'complete',
}
/** What `/goal` does in each state (1.0.100): one that is complete or out of its budget can only be cleared. */
const GOAL_COMMANDS: Readonly<Record<GoalStatus, NonNullable<SessionGoal['commands']>>> = {
  active: { pause: '/goal pause', clear: '/goal clear' },
  paused: { resume: '/goal resume', clear: '/goal clear' },
  blocked: { resume: '/goal resume', clear: '/goal clear' },
  limited: { clear: '/goal clear' },
  complete: { clear: '/goal clear' },
}
const reported = z.object({ sessionId: z.string(), update: z.looseObject({ sessionUpdate: z.string() }) })
const goalReport = z.object({
  objective: z.string(),
  status: z.string(),
  pause_message: z.string().optional().catch(undefined),
})

/** The compaction a session has going, by `sessionKey`: Grok names none, and one asked for only says that it is done. */
const compactions = new Map<string, string>()
const COMPACTION: Readonly<Record<string, string>> = {
  auto_compact_started: 'in_progress',
  auto_compact_completed: 'completed',
  auto_compact_failed: 'failed',
  auto_compact_cancelled: 'cancelled',
}

const words = z.string().optional().catch(undefined)
const spawned = z.object({ child_session_id: z.string(), description: words, subagent_type: words, model: words })
const finished = z.object({ child_session_id: z.string(), status: z.string(), output: words, error: words })
/** What a row of a subagent keeps of its result at most (`subagentUpdate`). */
const RESULT_LIMIT = 64 * 1024

/** A subagent it started, for a call of its model's or by itself: a timer's work, the plan and the checks of a goal. */
function subagentReport(update: SessionUpdate): SessionUpdate | undefined {
  if (update.sessionUpdate === 'subagent_spawned') {
    const { data } = spawned.safeParse(update)
    return (
      data && {
        sessionUpdate: 'subagent_update',
        sessionId: data.child_session_id,
        title: data.description,
        role: data.subagent_type,
        model: data.model,
        state: { state: 'running' },
      }
    )
  }
  const { data } = finished.safeParse(update)
  if (!data) return undefined
  const error = data.error?.slice(0, RESULT_LIMIT)
  return {
    sessionUpdate: 'subagent_update',
    sessionId: data.child_session_id,
    result: data.output?.slice(0, RESULT_LIMIT),
    error,
    state:
      data.status === 'completed' || data.status === 'cancelled'
        ? { state: 'idle', stopReason: data.status === 'completed' ? 'end_turn' : 'cancelled' }
        : { state: 'idle', error: { message: error ?? data.status } },
  }
}

const toolMeta = z.object({ _meta: z.object({ 'x.ai/tool': z.object({ name: z.string() }) }) })
const taskInput = z.object({ variant: z.literal('Task'), subagent_type: z.string() })

/** Its call names the tool only in `_meta`, and the call's result does not: the input still tells it. */
function subagentCall(fields: ToolFields, update: SessionUpdate): SubagentCallAction | undefined {
  const named = toolMeta.safeParse(update).data?._meta['x.ai/tool'].name
  if (named === undefined ? !taskInput.safeParse(fields.rawInput).success : named !== 'spawn_subagent') return undefined
  const call = readStandardSubagentCall({ ...fields, name: 'Task' })
  // Its report of the subagent has this title too, which is how the two find each other.
  return call?.kind === 'spawn' && call.description ? { ...call, title: call.description } : call
}

const asking = z.object({ _meta: z.object({ 'x.ai/requestingSessionId': z.string().min(1).max(512) }) })

/** It asks for a subagent on the session that started it, and says whose the call is. The dialect unmarks the session's own. */
function askingChild(value: Record<string, unknown>): { child: ProjectedChild; value: Record<string, unknown> } | undefined {
  const sessionId = asking.safeParse(value).data?._meta['x.ai/requestingSessionId']
  // Who started it is not said: one that was never announced is shown among the session's own.
  return sessionId === undefined ? undefined : { child: { sessionId, parentSessionId: '' }, value }
}

/**
 * What its `_x.ai/session_notification` says that ACP has an update for: compactions, the goal of `/goal` and its
 * subagents. One about a subagent's session is not this session's.
 */
export function grokSessionNotification(params: unknown, sessionKey: string): SessionUpdate | undefined {
  const parsed = reported.safeParse(params)
  if (!parsed.success || (JSON.parse(sessionKey) as unknown[])[1] !== parsed.data.sessionId) return undefined
  const { update } = parsed.data
  const kind = update.sessionUpdate
  if (Object.hasOwn(COMPACTION, kind)) {
    const status = COMPACTION[kind]!
    const compactionId = (kind === 'auto_compact_started' ? undefined : compactions.get(sessionKey)) ?? randomUUID()
    if (status === 'in_progress') compactions.set(sessionKey, compactionId)
    else compactions.delete(sessionKey)
    const error = status === 'failed' && typeof update.error === 'string' ? { error: update.error } : {}
    return { sessionUpdate: 'compaction_update', compactionId, status, ...error }
  }
  if (kind === 'subagent_spawned' || kind === 'subagent_finished') return subagentReport(update)
  if (kind !== 'goal_updated') return undefined
  const goal = goalReport.safeParse(update).data
  if (goal?.status === 'cleared') return { sessionUpdate: GOAL_UPDATE, goal: null }
  if (!goal || !Object.hasOwn(GOAL_STATUS, goal.status)) return undefined
  return {
    sessionUpdate: GOAL_UPDATE,
    goal: {
      objective: goal.objective,
      status: GOAL_STATUS[goal.status]!,
      ...(goal.pause_message ? { reason: goal.pause_message } : {}),
      commands: GOAL_COMMANDS[GOAL_STATUS[goal.status]!],
    },
  }
}

/** Names of its terminal with no control of Latch's for them. */
const TERMINAL_ONLY = [
  ...['agents', 'announcements', 'changelog', 'chat', 'compact-mode', 'config-agents', 'debug', 'docs', 'doctor'],
  ...['dream', 'edit-prompt', 'exit', 'expand', 'export', 'find', 'flush', 'full', 'fullscreen', 'gboom', 'guides', 'help'],
  ...['hooks-list', 'hooks-remove', 'hooks-untrust', 'howto', 'imagine', 'imagine-video', 'jump'],
  ...['log', 'mem', 'memory', 'minimal', 'ml', 'multiline', 'onboarding', 'personas', 'plan', 'plan-view'],
  ...['queue', 'quit', 'recap', 'release-notes', 'reload-plugins', 'remember', 'rewind'],
  ...['show-plan', 'skills', 'summarize', 't', 'tasks', 'terminal-check', 'terminal-info', 'terminal-setup', 'theme', 'timeline'],
  ...['timestamps', 'toggle-mouse-reporting', 'tour', 'transcript', 'tutorial', 'undo', 'view-plan', 'vim-mode', 'voice'],
  'workflows',
]

const OWN_MODES = new Set(['default', 'plan', 'ask'])

/**
 * Its modes say how it works, not what it may do: always-approve is none of them. Its model turns planning on by a tool
 * and the next prompt turns it off, so a switch between them is not Grok widening its permissions.
 */
export function grokUpdate(update: SessionUpdate): SessionUpdate {
  return update.sessionUpdate === 'current_mode_update' && OWN_MODES.has(String(update.currentModeId))
    ? { sessionUpdate: 'session_info_update' }
    : update
}

/** What Grok 1.0.100 says of a login that ran out, as its binary has it: as an internal error when it happens in a turn. */
const LOGIN_RAN_OUT: ReadonlySet<unknown> = new Set([
  'Session expired, re-authentication required',
  'Session expired. Run `grok login` to re-authenticate.',
  'Your session has expired. Run `grok login` to sign in again.',
  'Your session expired and your sign-in helper could not renew it in the background. Run /login to sign in again.',
])

/** A hook that refused the message: the answer is a cancelled turn with this beside it (seen in 1.0.100). */
const hookDenied = z.object({
  _meta: z.object({ cancellationCategory: z.literal('HookDenied'), cancellationContext: z.object({ reason: z.string().min(1) }) }),
})

export const grokProfile: HarnessProfile = {
  failureCode: grokFailure,
  cancelReason: answer => hookDenied.safeParse(answer).data?._meta.cancellationContext.reason,
  notSignedIn: ({ message, data }) =>
    [message, data, isRecord(data) ? data.message : undefined].some(said => LOGIN_RAN_OUT.has(said)) || undefined,
  presetId: 'grok',
  // 2: a session on a model service runs in a home of its own that holds its custom models.
  // 3: that home reads no other tool's MCP servers or hooks; Claude's, Cursor's and agents' project files count.
  // Also in 3: its own delete, its sessions brought in, its models read from initialize, /always-approve withheld.
  version: 3,
  gateway: {
    via: 'launch',
    wires: ['chat-completions', 'responses', 'anthropic-messages'],
    // Wired from its documentation and one run without a login; not from its source.
    experimental: true,
    tokenEnv: 'LMG_TOKEN',
    // The MCP servers Latch gives it get the token blanked; its bash tool leaves it out by its own policy. Kept until a
    // real tool call shows that policy holds.
    credentialInherited: true,
    // A routed session's record lives in its private home, which the person's own Grok never reads.
    sessionBoundToRoute: true,
    recordInPrivateHome: true,
    envNames: ['GROK_HOME', ...Object.keys(ISOLATION_ENV)],
    templates: { files: 2 },
    deliver(place, route) {
      const path = place.file(GATEWAY_CONFIG)
      return {
        env: { GROK_HOME: dirname(path), ...ISOLATION_ENV },
        files: {
          [GATEWAY_CONFIG]: gatewayConfig(
            place.baseURL,
            route.wire,
            route.model,
            place.models.map(item => item.id),
          ),
        },
      }
    },
  },
  // It does not advertise session/delete (-32601) but answers its own with `{ success: true }` and removes the session's
  // folder, an empty one too (1.0.89, checked 2026-11-20 on a temporary GROK_HOME).
  deleteMethod: '_x.ai/session/delete',
  dialect: grokDialect,
  readCommand: grokCommand,
  normalizeUpdate: grokUpdate,
  commands: {
    ignoreCase: true,
    // Prints to the terminal only: over ACP the turn ends with nothing said.
    hidden: ['context'],
    refused: [
      // `/always-approve on` turns the session to approving everything and says so nowhere over ACP.
      { names: ['always-approve', 'yolo', 'auto'], why: 'mode', instead: 'permission' },
      { names: ['hooks-trust', 'hooks-add', 'hooks', 'marketplace'], why: 'extensions' },
      { names: ['plugins', 'plugin'], why: 'extensions', except: ['list', 'reload'] },
      { names: ['feedback', 'share'], why: 'publish' },
      { names: ['cloud'], why: 'cloud' },
      { names: ['config', 'settings', 'preferences', 'prefs', 'privacy', 'import-claude'], why: 'settings' },
      // Commands of its terminal, and those of its own it lists only where hooks, plugins or memory are on. Sent, all of
      // them reach its model as words.
      { names: ['model', 'm', 'effort', 'context-window'], why: 'terminal', instead: 'model' },
      { names: ['new', 'clear', 'home', 'welcome'], why: 'terminal', instead: 'new-session' },
      { names: ['resume', 'sessions', 'dashboard', 'agents-dashboard', 'history'], why: 'terminal', instead: 'history' },
      { names: ['rename', 'title'], why: 'terminal', instead: 'rename' },
      { names: ['fork'], why: 'terminal', instead: 'fork' },
      { names: ['delete'], why: 'terminal', instead: 'delete' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      { names: ['usage', 'cost'], why: 'terminal', instead: 'usage' },
      { names: ['btw'], why: 'terminal', instead: 'ask' },
      { names: ['mcps'], why: 'terminal', instead: 'mcp' },
      { names: ['login', 'logout'], why: 'login', instead: 'account' },
      { names: ['cd'], why: 'terminal', instead: 'folders' },
      { names: TERMINAL_ONLY, why: 'terminal' },
    ],
  },
  extensions: { requests: REQUESTS, notifications: { '_x.ai/session_notification': grokSessionNotification } },
  planAnswers: ['approved'],
  savedRules: grokSavedRules,
  // 1.0.89 reports no `agentInfo`, only `_meta.agentVersion`.
  versionInMeta: true,
  // Its session/list without a folder lists the sessions of every folder (`sessionId`, `cwd`, `title`, `updatedAt`),
  // leaving out ones with no message, and session/load replays the session's recorded updates, each marked
  // `_meta.isReplay` (1.0.89, checked 2026-11-20 against hand-written sessions in a temporary GROK_HOME, not its
  // source). It reports no session as open elsewhere and keeps no lock Latch can see.
  historyImport: { version: '^1\\.0\\.(?:89|9\\d|[1-9]\\d{2,})$', useUnknown: true },
  // Its answer to initialize lists the models and their thinking; that process opens no session and starts none of the
  // person's MCP servers or hooks (1.0.89, checked 2026-11-20), so a draft reads it by itself.
  catalogueRead: { fromInitialize: grokStartCatalogue },
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    // It reports model and reasoning_effort but no permission: its modes are not one (`grokUpdate`).
    readback: 'none',
    inheritEnv: ['GROK_HOME'],
    configEnv: ['GROK_*'],
    notes: ['Grok 以 default 启动，仍按自己的权限规则运行；当前 ACP 接口不报告有效权限档位'],
  },
  // Its own, and what it reads for Claude Code, Cursor and agents compatibility: rules, permission rules, MCP servers,
  // skills and hooks (its user guide, 05-configuration「Harness compatibility」, 07-mcp-servers「Compatibility」).
  projectConfigPaths: ['.grok', '.claude', '.mcp.json', '.cursor', '.agents'],
  // Worktrees, preview launch configs, and planning scratch directories created by compatible tools.
  projectConfigManaged: {
    skip: [...CLAUDE_PROJECT_SKIP, ...CURSOR_PROJECT_SKIP],
  },
  // The request Grok's own `/usage` makes; it needs no turn or session and rejects unauthenticated calls with -32000
  // (checked on 1.0.92 in a temporary GROK_HOME). When a definition supplies XAI_API_KEY, -32000 stays `unknown`.
  quota: { request: { method: GROK_BILLING_METHOD, read: grokQuota } },
  loginRequest: { method: GROK_BILLING_METHOD, ignoreUnauthWithEnv: ['XAI_API_KEY'] },
  usageScope: 'turn',
  turnUsage: grokTurnUsage,
  readSubagentCall: subagentCall,
  readProjectedChild: askingChild,
  minimumVersion: {
    args: ['--version'],
    read: output => /^grok (\d+\.\d+\.\d+)(?:\s|$)/u.exec(output.trim())?.[1],
    minimum: '1.0.77',
    upgrade: 'grok update',
  },
}
