import { lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bareVersion } from '../version-line.ts'
import type { HarnessProfile, LoginStatus, ReleaseSource } from './types.ts'
import { prefixedModels } from './gateway-model.ts'
import { deliverPiGateway, PI_GATEWAY_PROVIDER, piGatewayBudget, piGatewayStartupFailure } from './pi-gateway.ts'

const PI_RELEASE_SOURCE: ReleaseSource = {
  npm: '@earendil-works/pi-coding-agent',
  native: {
    matches: file => {
      if (!file.endsWith('/bin/pi')) return false
      // The official installer keeps the launcher in bin/ beside install/, even with a custom agent directory.
      try {
        return lstatSync(join(dirname(file), '..', 'install', 'managed-install.json')).isFile()
      } catch {
        return false
      }
    },
    command: 'pi update --self',
    release: { registry: 'pi' },
  },
}

const PI_MODELS_HEADER = /^provider\s+model\s+context\s+max-out\s+thinking\s+images$/u

/**
 * `pi --no-extensions ... --list-models` with `PI_OFFLINE=1` (checked on 1.8.0 in temporary `PI_CODING_AGENT_DIR`
 * homes): runs no extensions or network calls and prints the model table when at least one provider has credentials.
 * Absence stays `unknown` rather than `unauthenticated`, since an extension skipped by `--no-extensions` may provide a
 * custom provider.
 */
export function readPiModelsStatus({ code, stdout, output }: { code: number | null; stdout?: string; output?: string }): LoginStatus {
  if (code !== 0) return 'unknown'
  const lines = (stdout ?? output ?? '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
  return lines.length >= 2 && PI_MODELS_HEADER.test(lines[0]!) ? 'authenticated' : 'unknown'
}

export const piProfile: HarnessProfile = {
  presetId: 'pi',
  version: 8,
  wire: 'pi',
  // It loads and starts the person's extensions before it answers anything.
  handshakeTimeoutMs: 60_000,
  gateway: {
    via: 'launch',
    wires: ['chat-completions', 'responses', 'anthropic-messages'],
    tokenEnv: 'LMG_TOKEN',
    envNames: [],
    templates: { args: 1, files: 2 },
    models: { ...prefixedModels(PI_GATEWAY_PROVIDER), reportedOnly: true },
    usage: 'tokens-only',
    runtimeBudget: piGatewayBudget,
    startupFailure: piGatewayStartupFailure,
    minimumVersion: {
      args: ['--version'],
      read: bareVersion,
      minimum: '1.5.0',
      upgrade: 'npm i -g @earendil-works/pi-coding-agent@latest',
      source: PI_RELEASE_SOURCE,
    },
    deliver: deliverPiGateway,
  },
  // pi itself never asks; Latch's own pi extension (`wires/pi-gate.ts`) asks or blocks before a tool runs, holds the
  // level and reports it, and only the wire can change it.
  permission: {
    approvals: 'prompts',
    defaultEnv: {},
    expectedMode: 'ask',
    modeLadder: ['plan', 'ask', 'rule', 'never'],
    latchModes: true,
    modeTiers: {
      plan: { tier: 'plan', line: '只读文件，改文件和命令被拦下', sets: '/latch-permission plan' },
      ask: { tier: 'ask', line: '读文件不问，其余问你', sets: '/latch-permission ask' },
      rule: { tier: 'rule', line: '直接改文件，命令前问你', sets: '/latch-permission rule' },
      never: { tier: 'never', line: '直接改文件和运行命令', sets: '/latch-permission never' },
    },
    readback: 'mode',
    // Where pi keeps its sessions, as in the person's terminal: the same files are listed for 接入已有会话.
    inheritEnv: ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'],
    notes: [
      '权限由 Latch 随 pi 启动的扩展执行：只有 read、grep、find、ls 不问；其他扩展与 MCP 的工具和命令一样先问你',
      'pi 的其他扩展在 Latch 的询问之外运行，它们可以自己执行任何事',
    ],
  },
  // The commands of pi's terminal are not among those its RPC lists, and it would hand their text to the model
  // (pi 1.12.0). `/share` uploads the whole conversation with the system prompt; `/bug` can attach it.
  commands: {
    // It only says that it needs the terminal.
    hidden: ['llama'],
    renames: ['name'],
    refused: [
      { names: ['share', 'bug'], why: 'publish' },
      { names: ['import'], why: 'session', instead: 'history' },
      { names: ['trust'], why: 'extensions' },
      { names: ['login', 'logout'], why: 'login', instead: 'account' },
      { names: ['settings', 'scoped-models'], why: 'settings' },
      { names: ['model', 'thinking'], why: 'terminal', instead: 'model' },
      { names: ['new'], why: 'terminal', instead: 'new-session' },
      { names: ['resume'], why: 'terminal', instead: 'history' },
      { names: ['fork', 'clone', 'tree'], why: 'terminal', instead: 'fork' },
      { names: ['session'], why: 'terminal', instead: 'usage' },
      { names: ['copy'], why: 'terminal', instead: 'copy' },
      {
        names: ['reload', 'hotkeys', 'changelog', 'quit', 'debug', 'arminsayshi', 'dementedelves', 'radius'],
        why: 'terminal',
      },
    ],
  },
  // pi's RPC has no command that lists sessions: Latch reads pi's own session files (`pi-store.ts`), never through pi, and
  // offers them only where the start script lets the Host read CLI stores. pi keeps no lock on a session file.
  historyImport: { version: '.*', useUnknown: true },
  // pi has no other folders to receive and does not limit the paths its tools use.
  folderAccess: 'primary-unbounded',
  // What pi gates behind project trust: `.pi` settings, MCP servers, extensions, skills, prompts, themes and system
  // prompts, and `.agents/skills` in the session directory or above it. A trust decision can be saved for later runs.
  projectConfigPaths: ['.pi', '.agents/skills'],
  // Packages that project settings declare are installed below `.pi` by pi itself, and UI themes do not alter tool gating.
  projectConfigManaged: { skip: ['.pi/npm', '.pi/git', '.pi/themes'] },
  // Starting pi loads the person's extensions and runs their session hooks, even in the read's empty folder; a draft
  // still prefetches once per definition, with no prompt. `pi --list-models` builds the same runtime with the
  // extensions before it lists, and says only whether a model thinks.
  catalogueRead: { when: 'select' },
  // `pi --version` prints the bare version and exits before loading extensions. The wire's own `clear_queue` check
  // stays for a pi that prints none.
  minimumVersion: {
    args: ['--version'],
    read: bareVersion,
    minimum: '0.84.4',
    upgrade: 'npm i -g @earendil-works/pi-coding-agent@latest',
    source: PI_RELEASE_SOURCE,
  },
  // A warmed session has no file on disk until the first message, so resuming after idle starts with pi's defaults;
  // Latch re-applies any earlier model or thinking choice before the next prompt.
  resumeResetsOptions: true,
  sessionAuth: true,
  loginStatus: {
    args: ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--list-models'],
    env: { PI_OFFLINE: '1' },
    read: readPiModelsStatus,
  },
}
