import { codexRouteCatalog } from './codex-catalog.ts'
import { codexFailure } from './failure-codes.ts'
import type {
  CommandPolicy,
  ExtensionRequest,
  GatewayPlace,
  HarnessProfile,
  ProjectedChild,
  ReleaseSource,
  SessionUpdate,
  ToolDenial,
} from './types.ts'

/**
 * The four modes, as the adapter route names them, and what each sends to Codex with every turn and thread: its approval
 * policy, the sandbox and who reviews a request. `agent` is Codex's 「Auto review」: the sandbox of `workspace-write`,
 * with requests decided by Codex's own review model instead of the person. A change here is a change of the profile.
 */
export const CODEX_MODES = {
  'read-only': { name: 'Read Only', approvalPolicy: 'untrusted', sandbox: 'read-only', reviewer: 'user' },
  'workspace-write': { name: 'Workspace Write', approvalPolicy: 'on-request', sandbox: 'workspace-write', reviewer: 'user' },
  agent: { name: 'Auto Review', approvalPolicy: 'on-request', sandbox: 'workspace-write', reviewer: 'auto_review' },
  'agent-full-access': { name: 'Full Access', approvalPolicy: 'never', sandbox: 'danger-full-access', reviewer: 'user' },
} as const
export type CodexMode = keyof typeof CODEX_MODES

/** Where the wire marks a subagent's work and a call Codex refused without asking; see `wires/codex.ts`. */
const CHILD = 'latch/codexChild'
const DENIED = 'latch/codexDenied'
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const said = (value: unknown, limit = 300) => (typeof value === 'string' ? value.slice(0, limit) : '')

/** A subagent's call or ask, marked by the wire, as it would arrive on the subagent's own session. */
function projectedChild(value: Record<string, unknown>): { child: ProjectedChild; value: Record<string, unknown> } | undefined {
  const meta = value._meta
  const mark = isRecord(meta) ? meta[CHILD] : undefined
  if (!isRecord(mark) || typeof mark.id !== 'string' || typeof mark.parentID !== 'string') return undefined
  // Its other marks, a refusal among them, stay with it.
  const { [CHILD]: _, ...rest } = meta as Record<string, unknown>
  const { _meta: __, ...own } = value
  return { child: { sessionId: mark.id, parentSessionId: mark.parentID }, value: Object.keys(rest).length ? { ...own, _meta: rest } : own }
}

function denial(update: SessionUpdate): ToolDenial | undefined {
  const meta = update._meta
  const mark = isRecord(meta) ? meta[DENIED] : undefined
  if (!isRecord(mark) || (mark.source !== 'model' && mark.source !== 'rule')) return undefined
  return { source: mark.source, ...(typeof mark.reason === 'string' && mark.reason ? { reason: mark.reason } : {}) }
}

/** What more a permission request asks for, in a few words. */
function widened(params: unknown): string {
  const asked = isRecord(params) && isRecord(params.permissions) ? params.permissions : {}
  const parts: string[] = []
  if (isRecord(asked.network) && asked.network.enabled === true) parts.push('联网')
  const files = isRecord(asked.fileSystem) ? asked.fileSystem : {}
  for (const [key, word] of [
    ['write', '写入'],
    ['read', '读取'],
  ] as const) {
    const paths = Array.isArray(files[key]) ? files[key].filter(item => typeof item === 'string') : []
    if (paths.length) parts.push(`${word} ${paths.slice(0, 3).join('、')}${paths.length > 3 ? ' 等' : ''}`)
  }
  return parts.join('，') || '更多权限'
}

/**
 * Codex's requests no person is asked: each answered at once, said in the session and recorded as automatically
 * refused. Permissions follow the mode the person chose; a question from an MCP server is not passed on yet.
 */
const DECLINED: Readonly<Record<string, ExtensionRequest>> = {
  'item/permissions/requestApproval': {
    decline: (params, agent) => ({
      note: `已自动拒绝：${agent} 请求${widened(params)}。权限只随你在「权限」里选的模式变。`,
      reply: { permissions: {}, scope: 'turn' },
      rejected: true,
    }),
  },
  'mcpServer/elicitation/request': {
    decline: (params, agent) => {
      const server = isRecord(params) ? said(params.serverName, 100) : ''
      const message = isRecord(params) ? said(params.message) : ''
      return {
        note: `已自动拒绝：${agent} 的 MCP 服务器${server ? `「${server}」` : ''}想问你${message ? `「${message}」` : '一个问题'}，Latch 还不能转交这类询问（尚未实现）。`,
        reply: { action: 'decline' },
        rejected: true,
      }
    },
  },
  execCommandApproval: {
    decline: (_params, agent) => ({
      note: `已自动拒绝：${agent} 用旧式请求要求运行命令，Latch 只回答新式的审批。`,
      reply: { decision: 'abort' },
      rejected: true,
    }),
  },
  applyPatchApproval: {
    decline: (_params, agent) => ({
      note: `已自动拒绝：${agent} 用旧式请求要求改文件，Latch 只回答新式的审批。`,
      reply: { decision: 'abort' },
      rejected: true,
    }),
  },
}

/** The provider ID a session on a route runs on: Latch's own, since Codex refuses to override its built-in ones. */
export const CODEX_GATEWAY_PROVIDER = 'latch'
const readVersion = (output: string) => /\bcodex-cli (\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/u.exec(output)?.[1]
const CODEX_SOURCE: ReleaseSource = {
  npm: '@openai/codex',
  brew: ['codex'],
  native: {
    matches: file => /\/packages\/standalone\/.+\/bin\/codex(?:\.exe)?$/iu.test(file),
    command: 'codex update',
  },
}

/**
 * Through the gateway: a model provider of Latch's own, chosen for the whole process at launch, since Codex 0.167
 * refuses a turn on a thread whose provider is not the process's (`modelProviderMismatch`). The token is read from the
 * variable `env_key` names; neither it nor any header value is ever an argument. No retries of its own
 * (`request_max_retries`, `stream_max_retries`; Codex reads no `x-should-retry`): the gateway has already tried again
 * what heals in seconds, and Codex retries a 429 or a 5xx as a broken stream, which would be a second layer. A reply that
 * broke off then ends the turn. Before opening a thread, the wire preserves the effective command environment filters
 * and adds the token's exclusion through that thread's config, without overwriting the person's config files.
 */
function codexGatewayArgs(place: GatewayPlace, catalog?: string): string[] {
  const provider = `model_providers.${CODEX_GATEWAY_PROVIDER}`
  return [
    `model_provider="${CODEX_GATEWAY_PROVIDER}"`,
    `${provider}.name="Latch"`,
    `${provider}.base_url=${JSON.stringify(place.baseURL)}`,
    `${provider}.wire_api="responses"`,
    `${provider}.env_key="LMG_TOKEN"`,
    `${provider}.supports_websockets=false`,
    `${provider}.request_max_retries=0`,
    `${provider}.stream_max_retries=0`,
    ...(catalog ? [`model_catalog_json=${JSON.stringify(catalog)}`] : []),
  ].flatMap(setting => ['-c', setting])
}

/**
 * Codex's app-server has no command list and takes no command: what the wire does not run (`wires/codex-commands.ts`)
 * would reach the model as words. The names are those of Codex 0.180's terminal.
 */
const COMMANDS: CommandPolicy = {
  builtinOnly: true,
  renames: ['rename'],
  refused: [
    { names: ['login', 'logout'], why: 'login', instead: 'account' },
    { names: ['mcp'], only: ['login', 'logout'], why: 'login', instead: 'mcp' },
    { names: ['apps', 'hooks', 'plugins'], why: 'extensions' },
    { names: ['cd'], why: 'folders', instead: 'folders' },
    { names: ['feedback', 'rc', 'remote'], why: 'publish' },
    { names: ['daemon'], why: 'program' },
    {
      names: [
        'config',
        'debug-m-drop',
        'debug-m-update',
        'experimental',
        'import',
        'keymap',
        'memories',
        'personality',
        'pet',
        'pets',
        'skills',
        'statusline',
        'theme',
        'title',
        'tui',
        'vim',
      ],
      why: 'settings',
    },
    { names: ['approvals', 'approve', 'permissions', 'sandbox', 'setup-default-sandbox'], why: 'terminal', instead: 'permission' },
    { names: ['fast', 'model'], why: 'terminal', instead: 'model' },
    { names: ['clear', 'new', 'worktree'], why: 'terminal', instead: 'new-session' },
    { names: ['btw', 'side'], why: 'terminal', instead: 'ask' },
    { names: ['copy', 'export'], why: 'terminal', instead: 'copy' },
    { names: ['resume'], why: 'terminal', instead: 'history' },
    { names: ['fork'], why: 'terminal', instead: 'fork' },
    { names: ['diff'], why: 'terminal', instead: 'changes' },
    { names: ['status', 'usage'], why: 'terminal', instead: 'usage' },
    { names: ['mcp'], why: 'terminal', instead: 'mcp' },
    { names: ['delete'], why: 'terminal', instead: 'delete' },
    {
      names: [
        'agents',
        'app',
        'archive',
        'cwd',
        'daybreak',
        'debug-config',
        'dot',
        'exit',
        'ide',
        'mention',
        'persistent',
        'presets',
        'pwd',
        'quit',
        'raw',
        'recap',
        'rollout',
        'subagents',
        'test-approval',
        'voice',
        'warnings',
      ],
      why: 'terminal',
    },
  ],
}

/**
 * Codex over its own app-server (`wires/codex.ts`). The modes and what each says are the ACP route's, and the wire sends
 * each mode's approval policy, sandbox and reviewer with every turn. Definitions on the adapter keep `codex-acp.ts`.
 */
export const codexProfile: HarnessProfile = {
  failureCode: codexFailure,
  presetId: 'codex',
  // 2: Codex's reviews and refusals reach the session, the wire's own refusals are said and recorded. 3: sessions on a
  // Responses service through the gateway. 9: modes this computer's Codex policy refuses are greyed and never sent, and a
  // gateway session is refused before its thread when the policy or the person's own config would change its provider
  // (`codex-policy.ts`). Unchanged by the catalog (default windows, client tool search): a version changes every
  // definition's fingerprint, which stops existing sessions taking input, and is kept for what widens a session.
  version: 8,
  wire: 'codex',
  accountSwitch: true,
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    expectedMode: 'read-only',
    modeLadder: ['read-only', 'workspace-write', 'agent', 'agent-full-access'],
    modeTiers: {
      'read-only': { tier: 'ask', name: 'Read Only', line: '改文件或联网前问你' },
      'workspace-write': { tier: 'rule', name: 'Workspace Write', line: '项目内直接做，越界前问你' },
      agent: { tier: 'model', name: 'Auto Review', line: '越界或联网由它的模型判断' },
      'agent-full-access': { tier: 'never', name: 'Full Access', line: '直接改文件、联网和运行命令' },
    },
    // Codex's review model reports each request it decides (`item/autoApprovalReview/*`), as the wire names it.
    reviewCallPrefix: 'guardian_assessment:',
    // The wire holds the mode and sends it with each turn, so what it reports is what Codex receives.
    readback: 'mode',
    inheritEnv: ['CODEX_HOME', 'CODEX_SQLITE_HOME'],
    notes: [],
  },
  // The other folders are writable roots of a `workspace-write` turn; Codex loads `.agents/skills` in the session directory.
  folders: { via: 'acp', configPaths: ['.codex', '.agents/skills'] },
  projectConfigPaths: ['.codex'],
  // Threads are listed, read and deleted through Codex's own requests (`thread/list`, `thread/read`, `thread/delete`),
  // never by parsing its files, whose formats change between versions.
  historyImport: true,
  // `model/list` opens no thread: no turn, no model call, no hooks or MCP servers, so a draft reads it by itself.
  catalogueRead: { codexModels: ['app-server'] },
  // Its models on a route are the service's, which the wire offers instead of `model/list`'s built-in presets.
  gateway: {
    wires: ['responses'],
    via: 'launch',
    // Codex 0.169 resumes a thread only on the provider it began on: 「Cannot change this thread's model provider from
    // `openai` to `latch` on resume」, and a thread of Latch's provider will not open where that provider is not set. It
    // forks one onto another provider, so a move between its login and a service carries the thread.
    carriesAcrossLogin: true,
    tokenEnv: 'LMG_TOKEN',
    envNames: [],
    templates: { args: 3, files: 1 },
    minimumVersion: {
      args: ['--version'],
      read: readVersion,
      minimum: '0.167.0',
      upgrade: 'npm i -g @openai/codex@latest',
      source: CODEX_SOURCE,
    },
    // Codex holds a model it has no entry for to 272,000 tokens: a private catalog names the service's models with
    // their windows. Its own bundled entries stay; nothing of Codex's is written.
    catalog: {
      file: 'codex-models.json',
      read: { args: ['debug', 'models', '--bundled'], timeoutMs: 5_000, maxOutput: 8 * 1024 * 1024 },
      build: (stdout, place, route) =>
        codexRouteCatalog(
          stdout,
          place.models.map(model => ({
            id: model.id,
            ...(model.capabilities?.contextTokens ? { contextTokens: model.capabilities.contextTokens } : {}),
            ...(model.capabilities?.thinking?.length ? { thinking: model.capabilities.thinking } : {}),
          })),
          route.model,
        ),
      check: path => ['debug', 'models', '-c', `model_catalog_json=${JSON.stringify(path)}`],
    },
    deliver: (place, _route, catalog) => ({ args: codexGatewayArgs(place, catalog) }),
  },
  readProjectedChild: projectedChild,
  readDenial: denial,
  extensions: { requests: DECLINED },
  commands: COMMANDS,
  // Codex 0.156.0 keeps streamed answers when a turn is interrupted or fails (its release notes), and its app-server
  // works from that version on. Older ones use the adapter, when it is installed.
  minimumVersion: {
    args: ['--version'],
    read: readVersion,
    minimum: '0.156.0',
    upgrade: 'npm i -g @openai/codex@latest',
    source: CODEX_SOURCE,
  },
  loginStatus: {
    args: ['login', 'status'],
    read: ({ code, output }) =>
      code === 0 ? 'authenticated' : code === 1 && /\bNot logged in\b/u.test(output) ? 'unauthenticated' : 'unknown',
  },
}
