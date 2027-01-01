import type { ModelWire } from '@latch-code/protocol'
import { z } from 'zod'
import { GOAL_UPDATE } from '../protocol.ts'
import { toolQuestionAsk } from '../questions.ts'
import { bareVersion } from '../version-line.ts'
import { QWEN_GOAL_METHOD, type QwenGoal } from '../wires/dialects/qwen-work.ts'
import { qwenDialect } from '../wires/dialects/qwen.ts'
import type { CommandDetails, CommandPolicy, GatewayModelValues, HarnessProfile, SessionUpdate } from './types.ts'
import { metaCallUsage } from './call-usage.ts'
import { readQwenSubagentCall } from './subagent-calls.ts'

const GATEWAY_SETTINGS = 'qwen-system-settings.json'

/**
 * The `modelProviders` key, which is also Qwen Code's auth type, that speaks each protocol Latch points it at; `openai`
 * covers two. Its `gemini` list is not used.
 */
type QwenWire = 'chat-completions' | 'responses' | 'anthropic-messages'
const AUTH_TYPES: Record<QwenWire, 'openai' | 'anthropic'> = {
  'chat-completions': 'openai',
  responses: 'openai',
  'anthropic-messages': 'anthropic',
}
const authOf = (wire: ModelWire | undefined): 'openai' | 'anthropic' | undefined =>
  wire === undefined ? undefined : (AUTH_TYPES as Partial<Record<ModelWire, 'openai' | 'anthropic'>>)[wire]
/**
 * The protocol a model's value names: an entry with `wireApi: "responses"` is listed under its effective protocol,
 * `openai-responses`, though it sits in the `openai` list (docs `model-providers.md`; seen in a real run of 0.26.8).
 */
const listedAs = (wire: ModelWire | undefined): string | undefined => (wire === 'responses' ? 'openai-responses' : authOf(wire))

/**
 * Qwen Code's ACP names a model `<id>(<auth type>)` while that pair is unique among its routes, and by an opaque route
 * ID otherwise. Only the exact first form of the route's own auth type is a service model, and only when Qwen Code
 * reports it: an ID it lists another way is not offered.
 */
const GATEWAY_MODELS: GatewayModelValues = {
  value: (id, wire) => `${id}(${listedAs(wire) ?? 'openai'})`,
  id(value, wire) {
    const listed = listedAs(wire)
    if (!listed) return undefined
    const suffix = `(${listed})`
    return value.endsWith(suffix) && value.length > suffix.length ? value.slice(0, -suffix.length) : undefined
  },
  reportedOnly: true,
}

/** Every `modelProviders` key Qwen Code routes by itself, the legacy Responses one among them (`settingsSchema.ts`). */
const BUILT_IN_PROVIDERS = ['openai', 'anthropic', 'gemini', 'vertex-ai', 'openai-responses'] as const

/**
 * Through the gateway: a system settings file of the session's own, merged last, over the person's and the project's
 * settings (0.26.8 and 0.27.3 `packages/cli/src/config/settings.ts`, `mergeSettings`). A list under a `modelProviders` key
 * replaces the person's list of that key, an empty one too (`utils/deepMerge.ts`: no merge strategy applies below
 * `modelProviders`), so every built-in key is written: the route's with the service's models, each naming the variable
 * its key is read from, the others empty. An entry's own `baseUrl` and `envKey` come before the environment
 * (`core/src/models/modelConfigResolver.ts`), so a project `.env` cannot move one.
 *
 * What cannot be emptied this way are provider IDs of the person's own (mapped by their `providerProtocol`) and Qwen
 * Code's built-in OAuth models, so whatever could pick one for part of a turn is switched off instead: the models of
 * its side calls and fallbacks are cleared, no model grade is allowed (`agents.allowedGrades`), and the Agent tool is
 * denied, since a subagent's own file may name any model (`core/src/subagents/subagent-manager.ts`).
 */
function routedSettings(baseUrl: string, wire: ModelWire, model: string, models: ReadonlyArray<{ id: string; vision: boolean }>): unknown {
  const auth = authOf(wire)
  if (!auth) throw new Error(`Qwen Code is not pointed at ${wire}`)
  return {
    security: { auth: { selectedType: auth } },
    // `baseUrl` here is what its model picker stores to tell entries of one ID apart; the person's must not pick for it.
    model: { name: model, baseUrl },
    modelProviders: {
      ...Object.fromEntries(BUILT_IN_PROVIDERS.map(key => [key, []])),
      [auth]: models.map(({ id, vision }) => ({
        id,
        name: id,
        baseUrl,
        envKey: 'LMG_TOKEN',
        ...(auth === 'openai' ? { wireApi: wire === 'responses' ? 'responses' : 'chat-completions' } : {}),
        ...(vision ? { generationConfig: { modalities: { image: true } } } : {}),
      })),
    },
    fastModel: '',
    visionModel: '',
    compactionModel: '',
    advisorModel: '',
    imageModel: '',
    voiceModel: '',
    modelFallbacks: '',
    // An empty whitelist leaves the Agent tool no grade (`getAvailableModelGrades`); the map itself only merges.
    agents: { builtin: { exploreModel: 'inherit' }, allowedGrades: [] },
    // Deny rules of every scope are joined, so the person's settings cannot take this one back.
    permissions: { deny: ['Agent'] },
  }
}

/** The call its question tool asks permission for (0.27.3 `permissionUtils.ts`): the questions are in the call's `_meta`. */
const askedQuestions = z.object({
  toolCallId: z.string().min(1).max(256),
  _meta: z.object({ qwenInteractionKind: z.literal('user_question'), qwenQuestions: z.unknown() }),
})

/**
 * Its commands over ACP (0.27.4, each command's `supportedModes`). The terminal's own are not in its list, and it answers
 * one typed here with an error.
 */
const QWEN_COMMANDS: CommandPolicy = {
  spaced: true,
  hidden: ['auth', 'connect', 'login', 'commit', 'statusline'],
  clears: ['clear', 'reset', 'new'],
  refused: [
    { names: ['config', 'import-config', 'output-style', 'language'], why: 'settings' },
    // Alone they say what is in use. With words they write the person's own default for every session, and Qwen Code
    // reports no change of this one.
    { names: ['model', 'effort'], except: [''], why: 'settings', instead: 'model' },
    // `review [focus]` asks the model that is set; any other word is a model to set, or `off`.
    { names: ['advisor'], except: ['', 'review'], why: 'settings' },
    { names: ['directory', 'dir'], only: ['add'], why: 'folders', instead: 'folders' },
    { names: ['update'], why: 'program' },
    { names: ['bug'], why: 'publish' },
    { names: ['rename', 'tag'], why: 'terminal', instead: 'rename' },
    { names: ['approval-mode', 'permissions', 'plan'], why: 'terminal', instead: 'permission' },
    { names: ['branch', 'fork'], why: 'terminal', instead: 'fork' },
    { names: ['resume', 'continue', 'history'], why: 'terminal', instead: 'history' },
    { names: ['delete'], why: 'terminal', instead: 'delete' },
    { names: ['copy'], why: 'terminal', instead: 'copy' },
    { names: ['mcp'], why: 'terminal', instead: 'mcp' },
    { names: ['logout'], why: 'terminal', instead: 'account' },
    { names: ['cd'], why: 'terminal', instead: 'new-session' },
    {
      names: [
        '?',
        'agents',
        'arena',
        'editor',
        'exit',
        'help',
        'ide',
        'memory',
        'peers',
        'quit',
        'recap',
        'reload-plugins',
        'rewind',
        'rollback',
        'settings',
        'setup-github',
        'terminal-setup',
        'theme',
        'tools',
        'trust',
        'vim',
        'voice',
      ],
      why: 'terminal',
    },
  ],
}

const listedCommand = z.object({
  _meta: z.object({
    source: z.string(),
    sourceLabel: z.string().optional().catch(undefined),
    altNames: z.array(z.string().max(100)).max(20).optional().catch(undefined),
  }),
})
/** Whose a listed command is, by its `source` (0.27.4 `services/types.ts`); what Qwen Code ships has none. */
const COMMAND_SCOPES: ReadonlyMap<string, NonNullable<CommandDetails['scope']>> = new Map([
  ['skill-dir-command', 'user'],
  ['workflow-command', 'user'],
  ['plugin-command', 'plugin'],
  ['mcp-prompt', 'mcp'],
])
/** A project's skill, in the language Qwen Code speaks; a command file has one label wherever it lies. */
const PROJECT_LABELS: ReadonlySet<string | undefined> = new Set(['Project', '项目'])

function readQwenCommand(command: Readonly<Record<string, unknown>>): CommandDetails | undefined {
  const parsed = listedCommand.safeParse(command)
  if (!parsed.success) return undefined
  const { source, sourceLabel, altNames } = parsed.data._meta
  const scope = COMMAND_SCOPES.get(source)
  return {
    ...(altNames?.length ? { aliases: altNames } : {}),
    ...(scope ? { scope: scope === 'user' && PROJECT_LABELS.has(sourceLabel) ? 'project' : scope } : {}),
  }
}

const GOAL_STATUS = {
  active: 'active',
  paused: 'paused',
  blocked: 'blocked',
  usage_limited: 'limited',
  complete: 'complete',
} as const satisfies Record<QwenGoal['status'], string>
const GOAL_COMMANDS = { pause: '/goal pause', resume: '/goal resume', clear: '/goal clear' }
/**
 * What Qwen Code itself writes as the reason of a goal's state (0.27.4 `core/src/goals/goal-protocol.ts`). The words of
 * its model and of the check are shown as they are.
 */
const GOAL_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:Interrupted by the user\. Run \/goal resume to continue|Paused with \/goal pause)\.$/u, ''],
  [/^Three Goal turns in a row recorded nothing to judge\b.*$/su, '连续 3 轮没有进展'],
  [/^The Goal turn could not finish: (.+)\. Run \/goal resume to continue\.$/su, '运行失败：$1'],
  [/^The Goal turn could not finish\b.*$/su, '运行失败'],
  [/^The Goal verifier could not judge the proposal: (.+)\. Run \/goal resume to continue\.$/su, '无法检查是否完成：$1'],
  [/^The Goal verifier could not judge the proposal\b.*$/su, '无法检查是否完成'],
  [/^The Goal spent its autonomous token budget \(([\d,]+) tokens?\)\..*$/su, '已到 $1 token 上限'],
  [/^The Goal ran its Goal-turn budget \(([\d,]+) turns?\)\..*$/su, '已到 $1 轮上限'],
  [/^The Goal ran its active-time budget \(([\d,]+) minutes?\)\..*$/su, '已到 $1 分钟上限'],
  [/^The Goal ran its active-time budget \(([\d,]+) seconds?\)\..*$/su, '已到 $1 秒上限'],
  [/^The session token limit was exceeded\b.*$/su, '会话已到 token 上限'],
  [/^A Stop hook blocked this session too many times\b.*$/su, 'Stop hook 多次拦下结束'],
  [/^The session started closing before the turn finished\b.*$/su, '会话已关闭'],
  [/^The current Goal revision exceeded the\b.*$/su, '目标记录太长，请重新设定'],
]
const goalReport = z.object({
  sessionId: z.string(),
  goal: z
    .object({
      objective: z.string(),
      status: z.enum(['active', 'paused', 'blocked', 'usage_limited', 'complete']),
      lastReason: z.string().optional(),
    })
    .nullable(),
})

function qwenGoal(params: unknown, sessionKey: string): SessionUpdate | undefined {
  const { data } = goalReport.safeParse(params)
  if (!data || (JSON.parse(sessionKey) as unknown[])[1] !== data.sessionId) return undefined
  if (!data.goal) return { sessionUpdate: GOAL_UPDATE, goal: null }
  const { objective, status, lastReason = '' } = data.goal
  const own = GOAL_REASONS.find(([pattern]) => pattern.test(lastReason))
  const reason = own ? lastReason.replace(...own) : lastReason
  return {
    sessionUpdate: GOAL_UPDATE,
    goal: {
      objective,
      status: GOAL_STATUS[status],
      ...(reason ? { reason } : {}),
      commands: GOAL_COMMANDS,
    },
  }
}

export const qwenProfile: HarnessProfile = {
  presetId: 'qwen',
  // 2: a model choice is marked as the session's alone, and a session on a model service gets private system settings
  // that leave it no subagents.
  // 3: the project's `.agents/skills` and `.mcp.json` count in the launch fingerprint.
  // 4: configEnv guards redirected Qwen Code home and system settings variables.
  version: 4,
  // It advertises no `session/delete`; its own extension method removes the record and what hangs off it, as its VS Code
  // companion does (0.27.4 `acpAgent.ts`, `SessionService.removeSession`). The folder picks the project directory.
  deleteMethod: 'deleteSession',
  deleteWithFolder: true,
  dialect: qwenDialect,
  extensions: { notifications: { [QWEN_GOAL_METHOD]: qwenGoal } },
  commands: QWEN_COMMANDS,
  readCommand: readQwenCommand,
  // Its installed entry runs a version from `<QWEN_HOME>/updates/npm/` when it updated itself (`scripts/cli-entry.js`).
  selfUpdates: true,
  // The answers go beside the outcome, by the question's position. Cancelling any ask ends its turn, so a person who
  // will not answer submits none instead: it then tells its model so, and the turn goes on.
  readQuestion(toolCall, options) {
    const parsed = askedQuestions.safeParse(toolCall)
    const submit = options.find(option => option.kind === 'allow_once')
    if (!parsed.success || !submit) return undefined
    const submitted = (answers: Record<string, string>) => ({ outcome: { outcome: 'selected', optionId: submit.optionId }, answers })
    return toolQuestionAsk(
      parsed.data._meta.qwenQuestions,
      {
        answered: answers =>
          submitted(
            Object.fromEntries(
              answers.map(({ index, picks, own }) => [String(index), [...picks, ...(own === undefined ? [] : [own])].join(', ')]),
            ),
          ),
        unanswered: declined => (declined ? submitted({}) : { outcome: { outcome: 'cancelled' } }),
      },
      parsed.data.toolCallId,
    )
  },
  // Its `session/set_config_option` already keeps a model choice to the session; this says so wherever it reads it.
  modelSetMeta: { 'qwen.session.modelPersistDefault': false },
  // Read in the sources of 0.26.8 and 0.27.3: per-model `wireApi`, `envKey` and the session-only model choice over ACP.
  gateway: {
    via: 'launch',
    wires: ['chat-completions', 'responses', 'anthropic-messages'],
    // Wired from its source and documentation; no real Qwen Code has run through it.
    experimental: true,
    tokenEnv: 'LMG_TOKEN',
    // Its child environment drops only Qwen Code's own internal tokens (`sanitize-child-env.ts`).
    credentialInherited: true,
    envNames: ['QWEN_CODE_SYSTEM_SETTINGS_PATH'],
    templates: { files: 1 },
    models: GATEWAY_MODELS,
    minimumVersion: { args: ['--version'], read: bareVersion, minimum: '0.26.8', upgrade: 'npm i -g @qwen-code/qwen-code@latest' },
    deliver(place, route) {
      const settings = routedSettings(
        place.baseURL,
        route.wire,
        route.model,
        place.models.map(({ id, capabilities }) => ({ id, vision: capabilities?.vision === true })),
      )
      return {
        env: { QWEN_CODE_SYSTEM_SETTINGS_PATH: place.file(GATEWAY_SETTINGS) },
        files: { [GATEWAY_SETTINGS]: `${JSON.stringify(settings, null, 2)}\n` },
      }
    },
  },
  // Its `session/new` connects the person's own MCP servers and fires their `SessionStart` hooks (0.27.4 `newSession` →
  // `startChat` → `fireSessionStartHook`), though Latch passes none; no flag keeps the hooks from running. A draft still
  // prefetches once per definition, with no prompt, and the empty session is deleted. `ensureAuthenticated` runs in
  // `newSession` and throws -32000 when unauthenticated (checked in 0.28.7 `acpAgent`).
  catalogueRead: { when: 'select' },
  sessionAuth: true,
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    expectedMode: 'default',
    modeLadder: ['plan', 'default', 'auto-edit', 'auto', 'yolo'],
    modeTiers: {
      plan: { tier: 'plan', name: 'Plan', line: '只看和规划，不改文件' },
      default: { tier: 'ask', name: 'Default', line: '改文件或运行命令前问你' },
      'auto-edit': { tier: 'rule', name: 'Auto Edit', line: '直接改文件，命令前问你' },
      // The person's allow rules, read-only tools and edits inside the project (not `.git`, `package.json` and the like)
      // pass before its classifier; it asks when the classifier cannot decide, and reports no verdict.
      auto: { tier: 'model', name: 'Auto', line: '项目内不问，其余由模型判断' },
      yolo: { tier: 'never', name: 'YOLO', line: '直接改文件和运行命令' },
    },
    readback: 'mode',
    inheritEnv: ['QWEN_HOME', 'QWEN_RUNTIME_DIR'],
    configEnv: ['QWEN_*'],
    notes: ['恢复会话会恢复旧模式，Latch 每轮前重新设置'],
  },
  // The process arguments apply to its ACP sessions, and the value is split on commas.
  folders: { via: 'args', flag: '--include-directories', maxExtra: 4 },
  // Workspace settings, commands, agents and extensions; the skills it also reads from `.agents/skills` (which may carry
  // hooks) and the project's MCP servers (0.27.4 `skill-manager.ts`, `mcpJson.ts`).
  projectConfigPaths: ['.qwen', '.agents/skills', '.mcp.json'],
  // Its prompt answer carries no usage; each model call's arrives as an update, its own and its subagents' (0.26.8
  // `createTranscriptUsageUpdate`), summed into the turn. Every one of its content generators counts the cached part in.
  usageScope: 'turn',
  callUsage: metaCallUsage,
  readSubagentCall: readQwenSubagentCall,
  // Qwen Code names the tool a call runs only in `_meta.toolName`, where ACP has `name`.
  normalizeUpdate(update) {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return update
    const meta = update._meta
    const named = typeof meta === 'object' && meta !== null ? (meta as { toolName?: unknown }).toolName : undefined
    return update.name == null && typeof named === 'string' && named ? { ...update, name: named } : update
  },
}

// The native home, environment discovery and upward project search were checked together in this release.
export const QWEN_ACCOUNT_MINIMUM = '0.27.4'

export const qwenAccountProfile: HarnessProfile = {
  ...qwenProfile,
  version: 6,
  minimumVersion: {
    args: ['--version'],
    read: bareVersion,
    minimum: QWEN_ACCOUNT_MINIMUM,
    upgrade: 'npm i -g @qwen-code/qwen-code@latest',
    requireKnown: true,
  },
  projectConfigManaged: { metadata: ['.env', '.qwen/.env'] },
}
