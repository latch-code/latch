import type { AppCapabilities, AppManifestEntry } from './apps.ts'
import type { ChangeHunk } from './changes.ts'
import type { ProviderKind } from './settings.ts'
import type { UiPanelDocument } from './ui.ts'

/** A Host-owned reminder delivered only in a session explicitly started for plugin creation. */
export const PLUGIN_CREATION_GUIDE =
  'Latch 创造模式。先用文件工具读取 latch-authoring/SKILL.md，按用户需求和本地示例做出可审阅的草稿。技能或工具包交付到 latch-plugin/，隔离页面交付到 latch-app/。编辑同一作品时保留其标识。应用或运行由用户确认。'

export type PluginJson = null | boolean | number | string | PluginJson[] | { [key: string]: PluginJson }
export interface PluginPackageManifest {
  /** 2 adds `apps`; 1 loads unchanged. */
  formatVersion: 1 | 2
  id: string
  name: string
  version: string
  description: string
  host?: string[]
  config?: Record<string, PluginJson>
  skills?: Array<{ id: string; name: string; description: string; file: string }>
  panels?: Array<{
    id: string
    title: string
    description?: string
    harnessIds?: string[]
    entry: string
    /** Opt in to read-only measurements of the current session in place of the usual panel props. */
    context?: true
  }>
  /** Finite text data, without executing a Host or browser module. */
  dataPanels?: Array<{ id: string; title: string; description?: string; harnessIds?: string[]; document: UiPanelDocument }>
  /** Pages (format 2): isolated frames that reach the Host only through the capabilities listed here. */
  apps?: AppManifestEntry[]
  /** Fields a person fills in under 设置 › 插件; the Host keeps the values and gives them to its modules. */
  settings?: PluginSettingField[]
  /** Long-running programs of this package that the Host starts, watches and stops (format 1 and 2). */
  services?: PluginServiceDeclaration[]
  /** ACP programs on this computer; installing the package wires every one found, with the apply's one confirmation. */
  harnesses?: PluginHarnessOffer[]
  /** Model services on this computer that Latch does not start; installing the package wires each (formats 1 and 2). */
  modelServices?: PluginModelServiceDeclaration[]
}

/** A plugin setting a declaration names: its value is read when the Host needs it, never copied elsewhere. */
export interface PluginSettingRef {
  setting: string
}

/**
 * A model service that runs on this computer but is not started by Latch, at `http://127.0.0.1:<port><path>`. The port
 * is a `number` setting; the key, when it needs one, a `secret` setting several services may share.
 */
export interface PluginModelServiceDeclaration {
  id: string
  name: string
  kind: ProviderKind
  port: PluginSettingRef
  /** `/v1`: starts with `/`. */
  path: string
  health?: { path: string }
  key?: PluginSettingRef
}

/** A model service or Harness of a package as its plugin detail lists it (`GET /plugins/:id/provides`). */
export interface PluginProvidedModel {
  id: string
  name: string
  kind: ProviderKind
  /** The saved service it is wired to, once there is one. */
  providerId?: string
  /** `running`: usable now. `key-missing`: its key setting is empty. `moved`: its port setting changed since it was confirmed. */
  state: 'running' | 'stopped' | 'key-missing' | 'moved' | 'unwired'
  models: number
}
export interface PluginProvidedHarness {
  id: string
  name: string
  /** The command resolves on this Host's PATH. */
  found: boolean
  /** The Harness definition it is wired to, if any (also one added the old way). */
  agentId?: string
}
export interface PluginProvidesView {
  models: PluginProvidedModel[]
  harnesses: PluginProvidedHarness[]
}

/**
 * A program on this computer that speaks ACP, offered as a Harness. `command` is a program name the Host finds on PATH
 * the way a custom Harness command is found; `login.args` run as `<command> <login.args>` in Latch's login terminal.
 */
export interface PluginHarnessOffer {
  id: string
  name: string
  description?: string
  command: string
  args: string[]
  login?: { args: string[] }
  /** Plain text shown while the program is not found, e.g. how to install it. */
  install?: string
  /**
   * Where the program reports that the person waits in its service's queue before a turn starts: a dotted path into the
   * `_meta` of its ACP `session_info_update`, e.g. `example.queueStatus` (`HARNESS_QUEUE_META`). The object there reads
   * `state` (`queued` or `waiting`; anything else is not queued), `position` and `message`.
   */
  queue?: { meta: string }
}

/** 1–4 segments of `A–Z a–z 0–9 _ -`, each starting with a letter or `_`, joined by `.`. */
export const HARNESS_QUEUE_META = /^[A-Za-z_][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_-]{0,63}){0,3}$/u
/** Whether `path` is a queue path a Harness offer may declare: `HARNESS_QUEUE_META`, no segment an object's own key. */
export const validHarnessQueueMeta = (path: string): boolean =>
  HARNESS_QUEUE_META.test(path) && !path.split('.').some(part => part === '__proto__' || part === 'constructor' || part === 'prototype')

/**
 * A JavaScript file of the package the Host runs with its own Node, on a loopback port it picks and keeps. `args` and
 * `env` values may use `{port}`, `{home}`, `{setting:<key>}` (a non-secret setting), `{secretFile:<key>}` (the path
 * of a private file holding a secret setting) and `{tokenFile}` (the path of a private file holding the service's own
 * `lst1.` token, new at each start, which the Host sends as the key of the service's offers).
 */
export interface PluginServiceDeclaration {
  id: string
  title: string
  /** `./lib/server.mjs`: a `.mjs` file the package ships. */
  script: string
  args?: string[]
  env?: Record<string, string>
  /** Polled on `http://127.0.0.1:<port><path>` until it answers 2xx. */
  health: { path: string }
  startupTimeoutMs?: number
  /** Model services it offers under 设置 › 模型 while it runs, at `http://127.0.0.1:<port><path>`. */
  offers?: Array<{ id: string; name: string; kind: ProviderKind; path: string; requiresKey?: boolean; key?: PluginSettingRef }>
  /** A program on PATH the person runs in Latch's login terminal to sign the service in (`plugin.login` from a page). */
  login?: { command: string; args: string[] }
  /** Exit codes (`"1"`–`"255"`) after which it waits for the person to sign in or fill a setting, not restarted. */
  waits?: Record<string, 'login' | 'setting'>
}
export type PluginServiceState = 'starting' | 'running' | 'stopped' | 'port-in-use' | 'failed' | 'waiting-login' | 'waiting-setting'
/** Why a service is not running, as a code: never its output. */
export type PluginServiceError = 'exited' | 'health-timeout' | 'health-failed' | 'spawn-failed' | 'setting-missing' | 'audit'
/** `GET /plugins/:id/services`: `port` only for this computer. */
export interface PluginServiceView {
  id: string
  title: string
  state: PluginServiceState
  port?: number
  startedAt?: string
  restarts: number
  error?: PluginServiceError
}
/** `GET /plugins/:id/services/:sid/logs`: the last lines of its output, masked. */
export interface PluginServiceLogs {
  lines: Array<{ at: string; stream: 'stdout' | 'stderr'; text: string }>
}

/** `path`: an absolute path on the Host computer. `secret`: a value that never leaves the Host. */
export type PluginSettingType = 'text' | 'number' | 'boolean' | 'select' | 'path' | 'secret'
export type PluginSettingValue = string | number | boolean
export interface PluginSettingField {
  key: string
  title: string
  description?: string
  type: PluginSettingType
  required?: true
  /** Not for `secret` or `path`; of the field's type, one of `options` for `select`. */
  default?: PluginSettingValue
  /** `select` only. */
  options?: Array<{ value: string; label: string }>
}
/** `GET /plugins/:id/settings`: saved non-secret values, and only whether each secret is set. */
export interface PluginSettingsView {
  pluginId: string
  revision: string
  fields: PluginSettingField[]
  values: Record<string, PluginSettingValue>
  secrets: Record<string, { set: boolean }>
}
/** `PUT /plugins/:id/settings`: a partial change; `null` clears a value. */
export interface PluginSettingsUpdate {
  requestId: string
  baseRevision: string
  values: Record<string, PluginSettingValue | null>
}
export interface PluginPackageBundle {
  manifest: PluginPackageManifest
  files: Array<{ path: string; content: string }>
}

export interface PluginNpmRelease {
  registry: string
  name: string
  version: string
  /** SHA-512 SRI of the compressed npm archive. */
  integrity: string
}

export const NPM_OFFICIAL_PLUGIN_REGISTRY = 'https://registry.npmjs.org/'
export const INITIAL_NPM_REGISTRY_REVISION = '0'.repeat(64)

export interface PluginNpmRegistrySettings {
  registry: string | null
  revision: string
}

export function pluginNpmRegistryDisabled(settings: PluginNpmRegistrySettings | undefined): boolean {
  return settings?.registry === null && settings.revision !== INITIAL_NPM_REGISTRY_REVISION
}

export function pluginNpmRegistryAvailable(settings: PluginNpmRegistrySettings | undefined, address: string): boolean {
  return (
    settings !== undefined
    && (address === settings.registry || (address === NPM_OFFICIAL_PLUGIN_REGISTRY && !pluginNpmRegistryDisabled(settings)))
  )
}

export function defaultPluginNpmRegistry(settings: PluginNpmRegistrySettings): string | null {
  return settings.registry ?? (pluginNpmRegistryDisabled(settings) ? null : NPM_OFFICIAL_PLUGIN_REGISTRY)
}

export interface PluginNpmRegistryUpdate {
  registry: string | null
  baseRegistry: string | null
  baseRevision: string
  requestId: string
}

export interface PluginNpmPreview {
  release: PluginNpmRelease
  revision: string
  bundle: PluginPackageBundle
  review: PluginPackageReview
  installed?: PluginMarketplaceInstallation
  updateAvailable?: boolean
}

export interface PluginNpmStage {
  requestId: string
  release: PluginNpmRelease
  revision: string
  update?: { pluginId: string; installId: string; baseRevision: string; replaceLocalDraft?: true }
}

export interface PluginMarketplaceInstallation {
  id: string
  installId: string
  revision: string
  version?: string
  modified: boolean
}

export type PluginCatalogUpdateStatus = 'available' | 'current' | 'older' | 'local-changes' | 'different-source' | 'same-version-changed'

export type PluginCatalogFacet = 'skill' | 'panel' | 'app' | 'tool'

export interface PluginCatalogLocaleListing {
  name: string
  kind: string
  summary: string
  use: string
  agent: string
  access: string
}

export interface PluginCatalogListing {
  facets: PluginCatalogFacet[]
  zh: PluginCatalogLocaleListing
  en: PluginCatalogLocaleListing
}

export interface PluginCatalogEntryResult {
  id: string
  name?: string
  version: string
  revision: string
  /** The commit of the official repository this entry was verified at. */
  commit: string
  updateStatus?: PluginCatalogUpdateStatus
  listing: PluginCatalogListing
}

export const OFFICIAL_PLUGIN_CATALOG_REPOSITORY = 'https://github.com/latch-code/plugin-market'

export interface PluginCatalogCheckResult {
  /** The catalog the Host goes by now: the last one it verified, empty before the first. */
  plugins: PluginCatalogEntryResult[]
  /** Why this check did not read the official repository; `plugins` is then what the Host had already. */
  failure?: { status: number; code: string }
}

/** One entry of the official catalog as any device that may view the Host sees it: what it is, not whether it is installed. */
export type PluginCatalogListEntry = Pick<PluginCatalogEntryResult, 'id' | 'name' | 'version' | 'listing'>

/** `GET /plugin-catalog`: the catalog the Host verified last, empty before the first. Reading it asks GitHub nothing. */
export interface PluginCatalogList {
  plugins: PluginCatalogListEntry[]
}

export interface PluginCatalogPreview {
  bundle: PluginPackageBundle
  review: PluginPackageReview
  installed?: PluginMarketplaceInstallation
  updateAvailable?: boolean
  updateStatus?: PluginCatalogUpdateStatus
}

export interface PluginCatalogStage {
  requestId: string
  pluginId: string
  revision: string
  update?: { installId: string; baseRevision: string }
}

export const GIT_PLUGIN_OID = /^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/u

export type PluginExternalSource =
  | { kind: 'github'; repository: string; ref: string; commit: string }
  | { kind: 'git'; repository: string; ref: string; commit: string }
  | { kind: 'local-folder'; directory: string }
  | { kind: 'local-bundle'; file: string }

export interface PluginExternalEntry {
  /** Package path within the source, empty for a single root package. */
  path: string
  id: string
  name: string
  version: string
  description: string
}

export interface PluginExternalRelease {
  source: PluginExternalSource
  pluginId: string
  path: string
  version: string
}

export interface PluginExternalFind {
  token: string
  source: PluginExternalSource
  packages: PluginExternalEntry[]
}

export interface PluginExternalPreview {
  token: string
  source: PluginExternalSource
  entry: PluginExternalEntry
  revision: string
  bundle: PluginPackageBundle
  review: PluginPackageReview
  installed?: PluginMarketplaceInstallation
  updateAvailable?: boolean
  updateStatus?: PluginCatalogUpdateStatus
}

export interface PluginExternalStage {
  requestId: string
  token: string
  revision: string
  update?: { installId: string; baseRevision: string }
}

export type PluginPackageReviewSource =
  | { kind: 'local' | 'creator' }
  | { kind: 'catalog'; version: string; commit?: string; modified?: true }
  | ({ kind: 'npm'; modified?: true } & PluginNpmRelease)
  | ({ kind: 'external'; modified?: true } & PluginExternalRelease)

export type PluginPackageFindingKind =
  | 'host-access'
  | 'workbench-access'
  | 'context-statistics'
  | 'file-access'
  | 'process-execution'
  | 'network-access'
  | 'environment-access'
  | 'browser-data-access'
  | 'dynamic-code'
  | 'tool-registration'
  | 'agent-instructions'
  | 'looks-like-secret'
  | 'starts-sessions'
  | 'continues-sessions'
  | 'reads-sessions'
  | 'reads-own-replies'
  | 'writes-storage'
  | 'calls-plugin-methods'
  | 'reads-plugin-settings'
  | 'changes-plugin-settings'
  | 'opens-links'

/** Line differences from the applied and candidate snapshots, or the reason the text is unavailable. */
export type PluginPackageFileDiff =
  | { kind: 'text'; hunks: ChangeHunk[]; finalNewline?: 'added' | 'removed' }
  | { kind: 'empty' | 'binary' | 'withheld' | 'file-limit' | 'review-limit' }

/** A Host review of one canonical snapshot. Source observations are textual indicators of possible behavior. */
export interface PluginPackageReview {
  revision: string
  version: string
  source: PluginPackageReviewSource
  baseAppliedRevision: string | null
  /** The identity of the existing installation this review is about. */
  installId?: string
  executionHash?: string
  hostModules: string[]
  toolNames: string[]
  panels: Array<Pick<NonNullable<PluginPackageManifest['panels']>[number], 'id' | 'title' | 'entry' | 'harnessIds' | 'context'>>
  pages: Array<
    Pick<AppManifestEntry, 'id' | 'title' | 'capabilities' | 'dataVersion'> & {
      approved?: AppCapabilities
      addedCapabilities?: AppCapabilities
      addedSinceApplied?: AppCapabilities
    }
  >
  skills: Array<Pick<NonNullable<PluginPackageManifest['skills']>[number], 'id' | 'name' | 'file'>>
  dataPanels: Array<Pick<NonNullable<PluginPackageManifest['dataPanels']>[number], 'id' | 'title'>>
  findings: Array<{ kind: PluginPackageFindingKind; files?: string[] }>
  comparison?: {
    revision: string
    version: string
    source?: PluginPackageReviewSource
    changedSource: boolean
    manifestChanged: boolean
    manifestDiff?: PluginPackageFileDiff
    changedFiles: Array<{ path: string; change: 'added' | 'modified' | 'removed'; diff?: PluginPackageFileDiff }>
    changedExecution: boolean
    expandedPageCapabilities: boolean
    removedPageCapabilities?: Array<{ id: string; title: string; capabilities: AppCapabilities }>
  }
  adoptsData?: true
  /** The shell review binds the target computer's resolved plan without exposing private paths. */
  wiring?: { hash: string; lines: Array<{ label: string; value: string }>; widens: boolean }
  confirmationRequired: boolean
}

export interface PluginPackageSummary {
  id: string
  /** Headless clients bind delayed changes to this installation, even after reinstalling identical bytes. */
  installId?: string
  name: string
  version: string
  description: string
  revision: string
  appliedRevision?: string
  appliedVersion?: string
  executionHash?: string
  enabled: boolean
  trusted: boolean
  capabilities: string[]
  unavailableReason?: string
  state: 'draft' | 'applied' | 'update-available'
  /** Earlier applied revisions a rollback can return to, newest first (format 2 Hosts). */
  rollbackRevisions?: Array<{ revision: string; version: string }>
  /** The session the draft was imported from (`POST /plugin-packages/import`); `dev`: imported and built again after its turns. */
  source?: { sessionId: string; dev: boolean; kind?: 'plugin' }
  /** Where the last staged npm release came from, even if the draft was edited or an earlier release was applied. */
  npm?: PluginNpmRelease & { revision: string }
  /** Official release last staged from the Host's bundled copy or a verified GitHub commit. */
  catalog?: { revision: string; version: string; commit?: string }
  /** The last staged GitHub or local release; later edits keep its original provenance. */
  external?: PluginExternalRelease & { revision: string }
  catalogUpdate?: { version: string; status: PluginCatalogUpdateStatus }
  /** The pages the draft declares. */
  pages?: number
  /** The latest build of the draft revision, without its diagnostics' text (`GET /plugin-packages/:id/build`). */
  build?: Omit<PluginBuild, 'diagnostics'> & { diagnostics: number }
  /** The newest successful build of the draft, which its preview loads (`GET /plugin-packages/:id/builds/:bundleHash.js`). */
  preview?: { revision: string; modules: PluginBuild['modules'] }
}

/** One message of a build: `esbuild` bundling (syntax, imports), `tsc` the type check, `build` the build itself. */
export interface PluginBuildDiagnostic {
  tool: 'esbuild' | 'tsc' | 'build'
  file?: string
  line?: number
  column?: number
  message: string
}

/** A page draft's build with the Host's fixed tools; `modules` are the pages' bundles of a successful one. */
export interface PluginBuild {
  id: string
  revision: string
  status: 'ok' | 'failed' | 'timeout'
  at: string
  durationMs: number
  /** Whether the TypeScript check ran. */
  typeChecked: boolean
  diagnostics: PluginBuildDiagnostic[]
  modules: Array<{ appId: string; bundleHash: string; bytes: number }>
}
export interface PluginPackageDetail extends PluginPackageSummary {
  bundle: PluginPackageBundle
  review: PluginPackageReview
}

/** Ready-to-use local examples. All execution stays behind explicit application and its trust decision. */
export function createPluginPackageTemplate(kind: 'skill' | 'tool' | 'react-ui', id = 'my-plugin', name = '我的插件'): PluginPackageBundle {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(id) || !name.trim() || name.length > 80) throw new TypeError('Invalid plugin identity')
  const manifest: PluginPackageManifest = {
    formatVersion: 1,
    id,
    name,
    version: '1.0.0',
    description: '为自己的工作组合技能、工具与界面。',
  }
  if (kind === 'skill')
    return {
      manifest: {
        ...manifest,
        skills: [{ id: 'guide', name: '工作方法', description: '按自己的方法整理输入并给出下一步。', file: 'SKILL.md' }],
        dataPanels: [
          {
            id: 'overview',
            title: '工作方法',
            document: { blocks: [{ type: 'text', text: '先说明目标、约束和可用资料，再让 Agent 按技能完成工作。' }] },
          },
        ],
      },
      files: [{ path: 'SKILL.md', content: '# 工作方法\n\n先理解用户的目标和约束。按可核对的事实给出建议，缺少依据时明确说明。\n' }],
    }
  if (kind === 'tool')
    return {
      manifest: { ...manifest, host: ['host.mjs'] },
      files: [
        {
          path: 'host.mjs',
          content: `export default {
  activate(ctx) {
    ctx.registerTool({
      name: '${id.slice(0, 48).replaceAll('-', '_')}_uppercase', title: '转换为大写', description: 'Convert supplied text to uppercase.',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      requiresApproval: true,
      async execute(input, { signal }) {
        signal.throwIfAborted()
        if (typeof input.text !== 'string' || input.text.length > 65536 || Object.keys(input).some(key => key !== 'text')) throw new Error('Invalid input')
        return { text: input.text.toUpperCase() }
      },
    })
  },
}\n`,
        },
      ],
    }
  return {
    manifest: { ...manifest, panels: [{ id: 'notes', title: '工作笔记', entry: 'panel.mjs' }] },
    files: [
      {
        path: 'panel.mjs',
        content: `export default function Notes({ react, ui, compose, canCompose }) {
  const [text, setText] = react.useState('')
  return react.createElement('div', null,
    react.createElement(ui.TextAreaField, { label: '工作笔记', value: text, onChange: event => setText(event.target.value) }),
    react.createElement(ui.Button, { disabled: !canCompose || !text.trim(), onClick: () => compose(text) }, '添加到输入框'))
}\n`,
      },
    ],
  }
}
