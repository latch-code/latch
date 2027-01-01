import { bareVersion } from '../version-line.ts'
import { DSH_GOAL_METHOD, dshDialect } from '../wires/dialects/dsh.ts'
import type { HarnessProfile } from './types.ts'
import { metaCallUsage } from './call-usage.ts'
import { readDshGoal } from './dsh-activity.ts'
import { DSH_COMMANDS, DSH_MODES, prepareDshMode, readDshMode } from './dsh-mode.ts'
import { pairedModels } from './gateway-model.ts'
import { routeContextTokens } from './route-window.ts'
import { readDshSubagentCall } from './subagent-calls.ts'

const GATEWAY_PROVIDER = 'latch-gateway'
const GATEWAY_MODELS = pairedModels(GATEWAY_PROVIDER)
const GATEWAY_PATCH = 'dsh-gateway.patch.json'
const API = {
  'chat-completions': 'openai-completions',
  responses: 'openai-responses',
  'anthropic-messages': 'anthropic-messages',
} as const

/**
 * The output cap, the compaction headroom and the share of the window compaction starts at, for a model's window. Before
 * 0.4.0 dsh-compaction-basic starts at `floor(min(W × thresholdRatio, W − O − headroomTokens))`, where O is the request's
 * output cap: the model's `maxTokens`, else llm-pi-ai's `defaultMaxTokens` of 128,000; the ratio defaults to 0.8 and the
 * headroom to 65,536 (its README, "Tuning when condensation starts"). Left alone, a 64,000 window never compacts and a
 * 200,000 one compacts above 6,464 tokens. A quarter of the window for output (at most 32,768) and an eighth for headroom
 * (at most the default) start it at 62.5% of a 64,000 or 128,000 window, 71% of 200,000 and 80% of 1,000,000.
 *
 * From 0.4.0 it starts at `floor(min(W × thresholdRatio, W − headroomTokens))` with a ratio of 0.9, which is too late:
 * llm-pi-ai counts 3.5 characters a token where dsh counts 4, and lowers a reply's cap to one token before that start, so
 * a full conversation was never compacted and every reply cut without an error (64,000 to 200,000, in real runs of
 * 0.4.0-rc.2). The ratio given here keeps every version at the start above.
 */
export function dshWindowBudget(window: number): { maxTokens: number; headroomTokens: number; thresholdRatio: number } {
  const maxTokens = Math.min(32_768, Math.floor(window / 4))
  const headroomTokens = Math.min(65_536, Math.floor(window / 8))
  // Three places, rounded down: never later than the start itself.
  const share = Math.floor(((window - maxTokens - headroomTokens) / window) * 1_000) / 1_000
  return { maxTokens, headroomTokens, thresholdRatio: Math.min(0.8, share) }
}

const MINIMUM_VERSION = {
  args: ['--version'],
  read: bareVersion,
  minimum: '0.2.2-rc.1',
  upgrade: 'npm i -g @deepseek-ai/dsh@latest',
  source: { npm: '@deepseek-ai/dsh' },
}

export const dshProfile: HarnessProfile = {
  presetId: 'dsh',
  version: 5,
  processMode: { prepare: prepareDshMode, read: readDshMode },
  dialect: dshDialect,
  extensions: { notifications: { [DSH_GOAL_METHOD]: readDshGoal } },
  // Its ACP counts none: `latch-activity` tells each model call's, those of its subagents too.
  usageScope: 'turn',
  callUsage: metaCallUsage,
  readSubagentCall: readDshSubagentCall,
  commands: {
    refused: [
      { names: ['permission'], why: 'terminal', instead: 'permission' },
      { names: DSH_COMMANDS, why: 'terminal' },
    ],
  },
  // Its first prompt fails as an internal error (seen in a real run of 0.4.0-rc.2).
  notSignedIn: ({ message }) =>
    /llm-(?:deepseek|pi-ai): no (?:API key|credential) for provider route|Sign in to DeepSeek/u.test(message) || undefined,
  // Only Latch's own plugin lists commands here: dsh's own, and a person's skill under the name of one it does not run.
  readCommand(command) {
    const meta = command._meta
    const scope = typeof meta === 'object' && meta !== null ? (meta as { scope?: unknown }).scope : undefined
    return scope === 'project' || scope === 'user' ? { scope } : undefined
  },
  // dsh has no way to delete a session, and even the empty one of a list read is written to its history.
  removesOwnSessions: true,
  // dsh-acp offers `reasoning_effort` when the exact model declares one (its README).
  thinkingPerModel: true,
  // An empty session runs no turn and calls no model.
  catalogueRead: { when: 'select' },
  gateway: {
    via: 'launch',
    wires: ['chat-completions', 'responses', 'anthropic-messages'],
    tokenEnv: 'LMG_TOKEN',
    envNames: [],
    templates: { args: 1, files: 3 },
    models: GATEWAY_MODELS,
    minimumVersion: MINIMUM_VERSION,
    // ACP reports the application's hard-coded 0.0.1, not the dsh release version.
    commandVersionOnly: true,
    deliver(place, route) {
      const provider = GATEWAY_PROVIDER
      const selection = { provider, model: route.model }
      // Each plugin the route needs says `disabled: false`: a layer that only sets `config` leaves a plugin the person
      // disabled in their own `cordis.patch.yml` disabled (seen with `--dump-config` on 0.2.2-rc.1).
      const patch = [
        {
          id: 'llm-pi-ai',
          disabled: false,
          config: {
            providers: {
              [provider]: {
                displayName: 'Latch',
                apiKeyEnv: 'LMG_TOKEN',
                api: API[route.wire],
                baseURL: place.baseURL,
                retryPolicy: { mode: 'normal', maxRetries: 0 },
                models: place.models.map(({ id, capabilities }) => ({
                  id,
                  name: id,
                  input: capabilities?.vision ? ['text', 'image'] : ['text'],
                  // llm-pi-ai's own model fields: the service's window when it names one, else Latch's default for the ID,
                  // instead of the provider's `defaultContextWindow` (1,000,000) for every model.
                  contextWindow: routeContextTokens(id, capabilities?.contextTokens),
                  maxTokens: dshWindowBudget(routeContextTokens(id, capabilities?.contextTokens)).maxTokens,
                  reasoningEfforts: capabilities?.thinking?.length
                    ? Object.fromEntries(capabilities.thinking.map(level => [level, level === 'off' ? null : level]))
                    : false,
                })),
              },
            },
          },
        },
        {
          id: 'compaction-basic',
          disabled: false,
          config: {
            modelPolicies: place.models.map(({ id, capabilities }) => {
              const { headroomTokens, thresholdRatio } = dshWindowBudget(routeContextTokens(id, capabilities?.contextTokens))
              return { provider, model: id, headroomTokens, thresholdRatio }
            }),
          },
        },
        { id: 'acp', disabled: false, config: selection },
        { id: 'agent-default-model', disabled: false, config: selection },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'plugin-package-inventory-deepseek', disabled: true },
      ]
      return { args: ['--patch', place.file(GATEWAY_PATCH)], files: { [GATEWAY_PATCH]: `${JSON.stringify(patch, null, 2)}\n` } }
    },
  },
  permission: {
    approvals: 'prompts',
    // DeepSeek Harness takes any non-empty DSH_TELEMETRY_DISABLED as off.
    defaultEnv: { DSH_PERMISSION_MODE: 'read-only', DSH_TELEMETRY_DISABLED: '1' },
    expectedMode: 'read-only',
    modeLadder: [...DSH_MODES],
    modeTiers: {
      'read-only': { tier: 'plan', line: '只读，不改文件', sets: 'DSH_PERMISSION_MODE=read-only' },
      'workspace-write': {
        tier: 'rule',
        line: '直接写工作目录与允许的临时目录；扩大范围前问你',
        sets: 'DSH_PERMISSION_MODE=workspace-write',
      },
      'danger-full-access': { tier: 'never', line: '直接改文件和运行命令', sets: 'DSH_PERMISSION_MODE=danger-full-access' },
    },
    readback: 'mode',
    inheritEnv: ['DSH_HOME'],
    configEnv: ['DSH_HOME'],
    notes: ['Latch 的私有插件通过 DeepSeek Harness 的权限服务设置和读回档位；空闲时换档会重启并恢复会话'],
  },
  // DeepSeek Harness refuses additionalDirectories and keeps to the session directory.
  folderAccess: 'primary',
  // `dsh --version` prints the bare version. Before 0.1.2 there is no `acp` profile: `dsh --profile acp` exits with
  // "profile does not exist", or a profile of that name made by hand boots something that never answers ACP. Until
  // 0.2.1-rc.1, @deepseek-ai/dsh-acp settled a prompt when the root agent went idle, with subagents still running, and a
  // cancel did not wait for them (its README of 0.2.0-rc.2 and 0.2.1-rc.1); a stop then is not a real settlement.
  minimumVersion: MINIMUM_VERSION,
}
