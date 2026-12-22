/**
 * Plugin pages (`formatVersion: 2`, `apps[]`): what a page may ask the Host for, as its manifest declares it and the
 * Host approved it. A page never holds a credential; every call names `via` and the Host checks it against the applied
 * manifest. See docs/APP-PAGES.md.
 */
import type { PluginServiceError, PluginServiceState, PluginSettingsView } from './plugin-packages.ts'
import type { ModelServiceOfferState, ProviderKind } from './settings.ts'

/** Storage scopes a page may use: the plugin's own documents, one project's, one session's. */
export type AppStorageScopeKind = 'plugin' | 'project' | 'session'

export interface AppCapabilities {
  /** Session summaries (no messages, paths or attachments). */
  'tasks.read'?: true
  /** Start sessions: in any project, or only in the projects listed. */
  'tasks.start'?: { projects: 'any' | string[] }
  /** New input to sessions this page started. */
  'tasks.continue'?: true
  /** The last reply and end state of sessions this page started. */
  'tasks.readOwn'?: true
  storage?: AppStorageScopeKind[]
  /** The plugin's own Host methods (`PluginContext.registerMethod`) the page may call, by name. */
  'plugin.methods'?: string[]
  /**
   * The plugin's own options and status: `read` shows them, `write` also saves ordinary options, opens Latch's own editor
   * for one field, restarts a service and opens a login. Never another plugin's, never other Latch settings.
   */
  'plugin.settings'?: 'read' | 'write'
  /** Web origins `nav.openLink` may open after a click: `https://<host>` or `https://*.<domain>`. */
  links?: string[]
}
export type AppCapabilityName = keyof AppCapabilities

/** Where Latch shows a page besides 「应用」: `settings` in 设置 › 插件, `panel` in the session right-hand sidebar. */
export type AppPlacement = 'settings' | 'panel'

export interface AppManifestEntry {
  id: string
  title: string
  icon?: string
  entry: string
  dataVersion: number
  capabilities: AppCapabilities
  /**
   * Where this page appears instead of 「应用」:
   * - `settings`: at most one per plugin, shown at the top of the plugin's settings.
   * - `panel`: shown in the session right-hand panel (`＋` menu and tabs).
   */
  placement?: AppPlacement
  /** Sample sessions for the preview (`tasks.list` there); the applied page never uses them. */
  preview?: { tasks: AppPreviewTask[] }
}

export interface AppPreviewTask {
  title: string
  status?: 'idle' | 'running' | 'waiting-approval' | 'cancelled' | 'failed' | 'interrupted'
  projectName?: string
}

/** `app` is `<pluginId>/<appId>`; `revision` is the plugin's `appliedRevision` the page was loaded from. */
export interface AppVia {
  app: string
  revision: string
}

/** A session a page started: `requestId` is the page's own request ID, the one `lookup` answers. */
export interface SessionOrigin {
  app: string
  requestId: string
}

export type AppStatus = 'ready' | 'disabled' | 'migrating' | 'needs-migration' | 'data-newer'

/** One page in the snapshot (`AppSnapshot.apps`); present for every applied page, enabled or not. */
export interface AppSummary {
  pluginId: string
  appId: string
  title: string
  icon?: string
  pluginName: string
  version: string
  revision: string
  capabilities: AppCapabilities
  placement?: AppPlacement
  dataVersion: number
  status: AppStatus
  /**
   * SHA-256 (hex) of the page's built module, which `GET /link/api/app-modules/:pluginId/:appId/:bundleHash.js` serves;
   * absent while the page has no build.
   */
  bundleHash?: string
}

export interface AppDataDocument {
  scope: string
  key: string
  version: number
  value: unknown
  updatedAt: string
}

export interface AppDataStatus {
  generation: number
  /** The data version of the stored generation; absent before anything was written. */
  dataVersion?: number
  /** The applied code's data version. */
  codeVersion: number
  status: Exclude<AppStatus, 'disabled'>
  documents: number
  bytes: number
}

/** `POST /apps/:pluginId/data/migrate/lease`: every document of the current generation, for `migrate(from, docs)`. */
export interface AppMigrationLease {
  lease: string
  fromGeneration: number
  fromVersion: number
  toVersion: number
  expiresAt: string
  documents: AppDataDocument[]
}

/** SSE `app.data`: a document changed. Only to devices that may read it. */
export interface AppDataEvent {
  type: 'app.data'
  instanceId: string
  pluginId: string
  scope: string
  key: string
  /** 0: removed. */
  version: number
}

/**
 * SSE `app.updated`: a plugin's pages were applied, rolled back, turned on or off, or removed. Open frames of that plugin
 * are rebuilt from the snapshot (`AppSummary.revision`, `bundleHash`), carrying their view state.
 */
export interface AppUpdatedEvent {
  type: 'app.updated'
  instanceId: string
  pluginId: string
}

export type AppDiagnosticSource = 'build' | 'runtime' | 'handshake' | 'bridge' | 'migration'
export interface AppDiagnostic {
  id: string
  at: string
  appId: string
  source: AppDiagnosticSource
  code?: string
  message: string
}

/**
 * `GET /apps/:pluginId/pages/:appId/status`: the plugin's own services and offers as its page sees them. No ports,
 * paths, commands or addresses.
 */
export interface AppPluginStatus {
  services: Array<{ id: string; title: string; state: PluginServiceState; restarts: number; error?: PluginServiceError }>
  modelOffers: Array<{ id: string; name: string; kind: ProviderKind; state: ModelServiceOfferState; added: boolean }>
  harnessOffers: Array<{ id: string; name: string; found: boolean; added: boolean }>
}

/** What a page reads of its plugin's options: the same as `GET /plugins/:id/settings`, secrets only as set or not. */
export type AppPluginSettings = Omit<PluginSettingsView, 'pluginId'>

export type AppLookup = { status: 'found'; sessionId: string } | { status: 'pending' } | { status: 'not-found' }

export interface AppLastReply {
  sessionId: string
  status: string
  runOutcome?: string
  reply?: { messageId: string; text: string; truncated?: true }
}
