import type { TaskMode } from './sessions.ts'

/** A model offered by one of the Host's model providers. */
export interface ModelRef {
  providerId: string
  model: string
  /** One of the model's declared `thinking` levels; absent leaves the model's own default. */
  effort?: string
}

/** A thinking level as it goes on the wire: `low`, `xhigh`, … */
export const MODEL_EFFORT = /^[a-z][a-z0-9_-]{0,31}$/u
export const MAX_THINKING_LEVELS = 8

/** What one model of a service can do, as the owner declared it in settings; nothing is guessed from its name. */
export interface ModelCapabilities {
  vision?: boolean
  /** The thinking levels the model accepts, weakest first, as sent on the wire. Absent: none is ever sent. */
  thinking?: string[]
  /** The model's context window in tokens, given to a Harness that runs it through the gateway. Absent: unknown. */
  contextTokens?: number
}

/** The bounds of a declared context window. */
export const MIN_CONTEXT_TOKENS = 1024
export const MAX_CONTEXT_TOKENS = 16_777_216

/**
 * The protocol a model service speaks: OpenAI's Chat Completions (`openai-compatible`, a name kept for saved data),
 * OpenAI's Responses or Anthropic's Messages.
 */
export const PROVIDER_KINDS = ['openai-compatible', 'openai-responses', 'anthropic'] as const
export type ProviderKind = (typeof PROVIDER_KINDS)[number]
/**
 * Protocols a data directory may still name though Latch no longer speaks them. A service saved with one stays on disk
 * and can be removed; nothing is ever sent to it, and no device can save one.
 */
export const RETIRED_PROVIDER_KINDS = ['gemini'] as const
export type RetiredProviderKind = (typeof RETIRED_PROVIDER_KINDS)[number]
/** A model service's protocol as it may be on disk. */
export type StoredProviderKind = ProviderKind | RetiredProviderKind
export const isProviderKind = (kind: unknown): kind is ProviderKind => (PROVIDER_KINDS as readonly unknown[]).includes(kind)
/**
 * How a model request to a service ended, as the Host sorts it before it decides what happens next; never the service's
 * words. `request`: the request itself was refused (400, 404, 413, 422…). `auth`: 401, or a 403 that says the key is at
 * fault. `forbidden`: any other 403. `quota`: 402 or the
 * balance ran out. `rate`: 429. `server`: 5xx or 529. `network`: no connection. `timeout`: no first byte in time.
 * `stream`: the reply broke after it began. `unavailable`: the service is off, removed or changed. `circuit-open`: the
 * Host is not sending to it for now. `budget`: the service's monthly budget is used up.
 */
export const MODEL_FAILURE_CLASSES = [
  'request',
  'auth',
  'forbidden',
  'quota',
  'rate',
  'server',
  'network',
  'timeout',
  'stream',
  'unavailable',
  'circuit-open',
  'budget',
] as const
export type ModelFailureClass = (typeof MODEL_FAILURE_CLASSES)[number]

export const MODEL_FAILURE_NAMES: Readonly<Record<ModelFailureClass, string>> = {
  request: '请求被拒绝',
  auth: '密钥无效',
  forbidden: '服务拒绝',
  quota: '额度用完',
  rate: '请求过多',
  server: '服务出错',
  network: '连不上',
  timeout: '没有回应',
  stream: '回复中断',
  unavailable: '不能用',
  'circuit-open': '暂停发送',
  budget: '预算用完',
}

/**
 * What the Host's real model requests say of a service, never a probe. Absent while it works. `slow`: the first byte takes
 * three times as long as it used to. `failing`: requests keep failing, and the Host holds back for a minute at a time.
 * `quota`: the balance ran out, and the Host prefers other services until `until`. `rate`: the service answered 429, and
 * other services come first for the time it asked. `key-invalid`: the service refused the key.
 */
export interface ServiceHealth {
  state: 'slow' | 'failing' | 'quota' | 'rate' | 'key-invalid'
  /** The latest failure, by class. */
  last?: ModelFailureClass
  /** When it happened. */
  at?: string
  /** When the Host asks the service first again by a real request; absent while a trial request is under way or for `slow`. */
  until?: string
}

export const SERVICE_HEALTH_NAMES: Readonly<Record<ServiceHealth['state'], string>> = {
  slow: '变慢',
  failing: '出错中',
  quota: '额度用完',
  rate: '请求过多',
  'key-invalid': '密钥无效',
}

/** At most this many 「出错时改用」 entries per model. */
export const MAX_MODEL_FALLBACKS = 4
/** The most requests one service may be given at a time, when a limit is set. */
export const MAX_SERVICE_CONCURRENCY = 32

/** A model another one falls back to: a service and one of its models, never a thinking level. */
export type ModelFallback = Pick<ModelRef, 'providerId' | 'model'>

/** Browser-safe provider listing. It never contains credentials. */
export interface ProviderSummary {
  modelCapabilities?: Record<string, ModelCapabilities>
  id: string
  name: string
  /** `demo` and `plugin` providers are not editable in settings. */
  kind: ProviderKind | 'demo' | 'plugin'
  models: string[]
  defaultModel: string
  /** 「出错时改用」 by model, in order; new sessions take it as it is when they start. */
  fallbacks?: Record<string, ModelFallback[]>
  health?: ServiceHealth
}

/** Neutral project glyphs (Lucide names); a project never has a colour. */
export const PROJECT_GLYPHS = [
  'folder',
  'code',
  'globe',
  'server',
  'smartphone',
  'book-open',
  'database',
  'flask-conical',
  'pen-tool',
  'wrench',
] as const
export type ProjectGlyph = (typeof PROJECT_GLYPHS)[number]

/**
 * How a folder was added: the desktop's native picker, a Finder drop it confirmed natively, `pnpm latch project`, or a
 * session's own folder that the desktop saved as a project after a native confirmation, or a repository cloned into a
 * new folder inside one the native picker chose.
 */
export type FolderVia = 'picker' | 'drop' | 'cli' | 'session' | 'clone'

export interface WorkspaceFolder {
  /** Stable within the project across reorders and re-selection; never shown. */
  id: string
  /** Realpath. */
  path: string
  /** Chinese reason this folder cannot be used now, e.g. 找不到这个文件夹. */
  unavailable?: string
  /** Host-read, display-only Git branch of this folder; omitted when not a Git repository or metadata cannot be verified. */
  branch?: string
}

/** A project: a name and 1–8 ordered folders. `id: 'default'` is the Host's start directory (默认文件夹). */
export interface WorkspaceInfo {
  id: string
  name: string
  /** The primary folder (`folders[0].path`), where new sessions start. */
  path: string
  /** Chinese reason the project cannot start sessions now (the first failing folder); it can still be edited and removed. */
  unavailable?: string
  /** Ordered; `[0]` is the primary folder. Absent from older Hosts. */
  folders?: WorkspaceFolder[]
  glyph?: ProjectGlyph
  /** 「默认模型」: what a new session here starts on when neither the session nor its Agent chose one. Kept on the Host only. */
  defaultModel?: ModelRef
  /** Host-read, display-only Git branch of the primary folder; omitted when metadata cannot be verified. */
  branch?: string
  /** A project folder overlaps Latch's program directory: usable for development, with Latch 内置 writes classified R2. */
  codeRoot?: true
}

/**
 * Where a new worktree starts (`POST /tasks` `worktree`; `true` is `head`): the project folder's HEAD on a new branch,
 * another local branch or commit on a new branch, an existing local branch checked out there, or an existing Latch
 * worktree of the project (by its folder name) reused.
 */
export type WorktreeStart =
  | { from: 'head' }
  /** Only these repositories, from their own HEADs, in project order. Never fall back to a source folder. */
  | { from: 'selected-head'; folderIds: string[]; selectionKey: string }
  | { from: 'verified-head'; folderId: string; expectedCommit: string }
  | { from: 'commit'; ref: string }
  | { from: 'pr'; number: number; repository: string; commit: string; proof: string }
  | { from: 'branch'; branch: string }
  | { from: 'reuse'; name: string }

/** A local branch a worktree can start from; `checkedOut`: checked out in a worktree already, so it cannot be checked out again. */
export interface WorktreeBranchChoice {
  name: string
  commit: string
  checkedOut?: true
}

/** Safety classification of a worktree for user-controlled release and background GC. */
export type WorktreeCleanupTier = 'pristine' | 'merged-clean' | 'committed-unmerged' | 'dirty' | 'blocked'

/** A worktree Latch made for this project, by its folder name (or bundle ID); `reason`: why it cannot be reused. */
export interface LatchWorktree {
  name: string
  /** Its current branch, as the Host shows branches; absent when HEAD is detached. */
  branch?: string
  /** `leftover`: no session owns it (a start that never finished, a crash); `archived`: its session is archived. */
  state: 'session' | 'archived' | 'leftover'
  sessionId?: string
  reusable: boolean
  reason?: string
  /** Shared bundle ID when created as part of a multi-folder project's worktree bundle. */
  bundleId?: string
  /** Project folder ID this worktree belongs to (present for multi-folder projects and newer Hosts). */
  folderId?: string
  /** Display folder basename for the source repository. */
  folderName?: string
  /** When inspected: safety tier classifying whether it can be released cleanly without data loss. */
  tier?: WorktreeCleanupTier
  /** Uncommitted file count when inspected. */
  files?: number
  /** Ignored file count (excluding unmodified `.worktreeinclude` copies) when inspected. */
  ignored?: number
  /** Unpushed commit count when inspected. */
  unpushed?: number
  /** Creation time (ISO) recorded in the marker, when present. */
  createdAt?: string
}

/** Per-folder preflight status for starting a worktree bundle in a multi-folder project. */
export interface WorktreeFolderBase {
  folderId: string
  name: string
  status: 'ready' | 'shared-repo' | 'non-git' | 'blocked'
  /** When `shared-repo`: folderId whose worktree this folder shares (same Git common directory). */
  sharedWith?: string
  branch?: string
  commit?: string
  /** Why this folder is blocked when `status === 'blocked'`. */
  reason?: string
}

/** `GET workspaces/:id/worktree`: where a new worktree of the project's folder(s) would start, and the other start points. */
export interface WorktreeBase {
  /** A Host supporting repository selection binds the pick to this exact project folder list. */
  selectionKey?: string
  /** The primary Git folder's branch, as the Host shows branches; absent when HEAD is detached. */
  branch?: string
  /** The commit HEAD names (primary Git folder). */
  commit: string
  /** Local branches, most recently committed first (at most 200). */
  branches?: WorktreeBranchChoice[]
  /** Latch worktrees of this project a new session could reuse. */
  reusable?: LatchWorktree[]
  /** Per-folder preflight breakdown when the project has multiple folders. */
  folders?: WorktreeFolderBase[]
}

/** `GET …/worktree` of a session or a leftover: what removing it would lose, read without running the repository's programs. */
export interface WorktreeInventory {
  name: string
  branch?: string
  /** Project folder ID and display name when part of a multi-folder bundle. */
  folderId?: string
  folderName?: string
  bundleId?: string
  staged: number
  unstaged: number
  untracked: number
  /** Distinct files with uncommitted changes: what a forced removal discards. */
  files: number
  /** Ignored files and folders (as Git lists them), which removing the folder deletes as well; one of them as an example. */
  ignored: number
  /** Ignored files verified as unmodified copies from `.worktreeinclude` at creation time. */
  includeIgnored?: number
  ignoredExample?: string
  /** The largest ignored folders with how many files each holds (at most three). */
  ignoredFolders?: Array<{ path: string; files: number }>
  /** All ignored files live under node_modules, dist or test-results. A hint for explicit review only, never automatic cleanup. */
  generatedFolders?: { dependencies: number; builds: number; tests: number }
  /** An untracked or ignored folder that is another Git repository: removal is refused. */
  nested?: string
  /** A folder with too many entries to look through for a repository: removal is refused. */
  tooLarge?: string
  /** Checked-out submodules: removal is refused until they are deinitialised. */
  submodules?: number
  /** Submodule clones in the worktree's Git data (`modules/`): removal is refused until the person checks and deletes them. */
  submoduleData?: { path: string }
  /** Of the listing above: a removal that discards anything sends it back and is refused (`worktree-changed`) if it moved. */
  digest: string
  /** A listing alone cannot authorize discard. Fetch the selected slot's inventory before confirming. */
  previewOnly?: true
  /** Full review's listing fingerprint, compared with the preview before accepting its version-bound digest. */
  listingDigest?: string
  /** Lines added and removed in tracked files against HEAD; absent when too large to count. */
  insertions?: number
  deletions?: number
  upstream?: string
  /** Commits ahead of the upstream. */
  ahead?: number
  /** Without an upstream: commits on this branch and on no other branch or remote ref (从未推送). */
  unpushed?: number
  /** Latch made its branch: removal deletes it only when it is merged and the person was shown that. */
  ownBranch: boolean
  /**
   * Of Latch's own branch, why removal may delete it: a default branch (`main`, `origin/main`…) holds all its commits, or
   * it has none of its own past where it started. Absent: no evidence it is merged, so it is kept.
   */
  merged?: { into: 'default'; ref: string } | { into: 'start' }
  /** Safety classification derived from uncommitted files, effective ignored files, commits and blockers. */
  tier?: WorktreeCleanupTier
  /** Why it cannot be removed now. */
  busy?: 'turn' | 'delivery' | 'terminal' | 'starting' | 'removing'
}

/** One repository slot inside a session's worktree bundle inventory (`GET /tasks/:id/worktrees`). */
export interface WorktreeBundleSlot {
  folderId: string
  folderName: string
  branch?: string
  removed?: true
  inventory?: WorktreeInventory
  error?: string
}

/** Full multi-repo worktree inventory for a session (`GET /tasks/:id/worktrees`). */
export interface WorktreeBundleInventory {
  bundleId?: string
  slots: WorktreeBundleSlot[]
  summary: {
    total: number
    active: number
    pristine: number
    mergedClean: number
    committedUnmerged: number
    dirty: number
    blocked: number
    busy: number
  }
}

/** `POST …/worktree/remove`: `branch` is what happened to the branch Latch made (`none` when it made none). */
export interface WorktreeRemoval {
  removed: true
  discarded: number
  branch: 'deleted' | 'kept' | 'none'
  branchName?: string
  folderId?: string
}

/** Per-slot outcome in a batch or multi-repo bundle worktree release. */
export interface WorktreeSlotRemovalResult {
  folderId?: string
  folderName?: string
  name: string
  removed: boolean
  discarded: number
  branch: 'deleted' | 'kept' | 'none'
  branchName?: string
  error?: string
  code?: string
}

/** Outcome of releasing multiple worktrees in one user action (session bundle or project cleanup). */
export interface WorktreeBatchRemovalResult {
  results: WorktreeSlotRemovalResult[]
  removedCount: number
  keptCount: number
  branchesDeleted: number
}

/** Host-level automatic cleanup policy for clean, zero-risk worktrees. Never touches dirty or unmerged worktrees. */
export interface WorktreeCleanupPolicy {
  /** Hours before auto-reclaiming L0 pristine leftover worktrees (0 disables). Default 24. */
  leftoverPristineHours: number
  /** Days before auto-reclaiming L0/L1 clean archived worktrees (0 disables). Default 14. */
  archivedCleanDays: number
  /** Default choice in session/room deletion dialogs for L0 pristine worktrees. Default true. */
  autoCleanPristineOnDelete: boolean
}

export interface SessionDefaults {
  harnessId: string
  mode: TaskMode
  workspaceId: string
  model?: ModelRef
  /** An explicitly saved built-in default is currently unavailable. */
  modelUnavailable?: true
  /** Model source explicitly chosen for the pinned external Harness. Null uses the Harness's own model. */
  gateway?: ModelRef | null
  /** The saved gateway cannot be used now and does not fall back to the Harness's login. */
  gatewayUnavailable?: true
  /** The engine and model were set on the Host computer as where every new session starts, not only a first-use fallback. */
  pinned?: true
  /**
   * The Harness pinned on the Host computer while it or its model cannot start: the pin is kept but not applied, so
   * `harnessId` is the fallback and new sessions start from each device's own last choice until it can.
   */
  pinnedUnavailable?: string
}

/**
 * An enabled model service the Host does not offer, and why: its address is not confirmed on the Host computer yet, it
 * is at a preset provider's address, which always needs a key, and has none, or it speaks a protocol Latch no longer
 * does (`unsupported`: it can only be removed). A service added from a plugin's offer is also held back while the
 * offer is not running (`offer-stopped`) or reports another address than the saved one (`offer-moved`).
 */
export interface UnusableProvider {
  id: string
  name: string
  reason: 'origin-unconfirmed' | 'key-missing' | 'unsupported' | 'offer-stopped' | 'offer-moved'
}

/** Which plugin's model service offer a saved service was added from. Set only by the Host. */
export interface ModelServiceOfferRef {
  pluginId: string
  id: string
  /** Wired when its plugin was installed: the plugin owns it, and it goes with the plugin. */
  owned?: true
}

export type ModelServiceOfferState = 'running' | 'stopped' | 'invalid'

/** A model service a plugin offers on this computer, as 设置 › 模型 lists it (`GET /link/api/model-service-offers`). */
export interface ModelServiceOfferInfo {
  pluginId: string
  pluginName: string
  id: string
  name: string
  kind: ProviderKind
  requiresKey: boolean
  help?: string
  state: ModelServiceOfferState
  /** Where it listens now; only while `running`. */
  baseURL?: string
  /** The saved service added from it, if any. */
  providerId?: string
  /** The saved service's address differs from where the offer listens now. */
  moved?: true
}

export interface ModelServiceOffersResponse {
  offers: ModelServiceOfferInfo[]
}

export type ProviderDestination = 'preset' | 'confirmed' | 'unconfirmed'

/** Owner-only provider configuration as returned to the browser. */
export interface ProviderSettings {
  modelCapabilities?: Record<string, ModelCapabilities>
  id: string
  name: string
  /** A retired protocol only for a service saved before it was: shown, removable, never editable or used. */
  kind: StoredProviderKind
  presetId?: string
  baseURL: string
  hasKey: boolean
  /** `scheme://host:port` the saved key may be sent to; present only with a usable key. */
  keyOrigin?: string
  /** The base URL path the saved key is bound to ('' at the root), with `keyOrigin`; absent from older Hosts. */
  keyPath?: string
  /**
   * Whether the Host sends requests to this address: a preset provider's HTTPS origin, an origin confirmed once on the
   * Host computer, or one not confirmed yet (saved, but never used until it is). Absent from older Hosts.
   */
  destination?: ProviderDestination
  enabled: boolean
  models: string[]
  defaultModel: string
  /** 「出错时改用」 by model, in order. */
  fallbacks?: Record<string, ModelFallback[]>
  /** The most requests this service is given at a time; absent, only the Host's own limit applies. */
  maxConcurrent?: number
  health?: ServiceHealth
  /** The plugin offer it was added from; `pluginName` while that plugin is installed. */
  offer?: ModelServiceOfferRef & { pluginName?: string }
  /**
   * Only for a plugin's own service (`offer.owned`): why the Host sends it nothing now, not even a model listing. Its key
   * setting is empty, its plugin's service is not running, or its port setting moved (`baseURL`: where it points now,
   * for 「更新地址」). Absent while it can be used.
   */
  unusable?: { reason: 'key-missing' | 'offer-stopped' | 'offer-moved'; baseURL?: string }
}

/** Approval trust level a person chose for one tool of a third-party plugin. Absent / `ask` keeps the R2 fallback. */
export type PluginToolTrust = 'ask' | 'session' | 'auto'

/** One tool of a third-party plugin (or a saved trust entry for one no longer registered), for 设置 › 插件. */
export interface PluginToolTrustItem {
  name: string
  title?: string
  description?: string
  trust: PluginToolTrust
  registered: boolean
}

export interface PluginInfo {
  id: string
  name: string
  version: string
  description: string
  enabled: boolean
  activeRuns: number
  capabilities: string[]
  package?: { formatVersion: 1 | 2 }
  /** Local editable asset; its mutations use the plugin-packages receipt flow. */
  editable?: true
  /** Set when the Host manages the plugin from settings (model providers, agents). */
  managed?: 'provider' | 'agent' | 'core'
  /** Shipped with Latch (project files, the demo's tools and model): not a plugin someone added. */
  builtIn?: true
  /** It declares settings a person fills in (`GET /plugins/:id/settings`). */
  settings?: true
  /** It declares services the Host runs (`GET /plugins/:id/services`). */
  services?: true
  /** Non-built-in plugin exposing tools or saved tool-approval trust (`GET /plugins/:id/tool-trust`). */
  toolTrust?: true
}
