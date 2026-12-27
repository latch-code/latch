import type {
  AppCapabilities,
  AppPluginSettings,
  AppPluginStatus,
  AppErrorCode,
  AppSnapshot,
  AppStorageDocument,
  AppSummary,
  AppTask,
  AppTaskFilter,
  TaskSummary,
} from '@latch-code/protocol'
import { APP_BRIDGE_METHODS, APP_WRITE_METHODS, appScopeKind, type AppBridgeMethod } from '@latch-code/protocol'
import { ApiError, ApiTimeoutError } from '../core/api.ts'
import { waitsOnYou } from '../sessions.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    page: '插件页面',
  },
  {
    page: 'Plugin page',
  },
)

/** `<pluginId>/<appId>`, as `via.app` and a session's `origin.app` name a page. */
export const appRef = (page: Pick<AppSummary, 'pluginId' | 'appId'>) => `${page.pluginId}/${page.appId}`

export function appPageBase(page: Pick<AppSummary, 'pluginId' | 'appId' | 'placement'>, sshSettings = false): string {
  const root = sshSettings && page.placement === 'settings' ? 'ssh-plugin-settings' : 'apps'
  return `${root}/${encodeURIComponent(page.pluginId)}/pages/${encodeURIComponent(page.appId)}`
}

/** Whether a page is listed under 「应用」 (neither a plugin settings page nor a session sidebar panel page). */
export function isStandaloneApp(page: Pick<AppSummary, 'placement'>): boolean {
  return page.placement !== 'settings' && page.placement !== 'panel'
}

/** The pages the navigation lists: every applied standalone page that is not disabled. */
export function listedApps(snapshot: AppSnapshot): AppSummary[] {
  return (snapshot.apps ?? []).filter(page => page.status !== 'disabled' && isStandaloneApp(page))
}

/** Applied pages declared with `placement: 'panel'` that are not disabled, for the session right-hand sidebar. */
export function panelApps(snapshot: AppSnapshot): AppSummary[] {
  return (snapshot.apps ?? []).filter(page => page.status !== 'disabled' && page.placement === 'panel')
}

/** Personal Agent sessions only offer panel pages belonging to plugins selected for that Agent. */
export function offersPanelApp(
  page: Pick<AppSummary, 'pluginId'>,
  session: Pick<TaskSummary, 'personal' | 'agent' | 'generalChat' | 'roomOf' | 'pluginIds'>,
): boolean {
  const isAgentSession = Boolean(session.personal || session.agent || session.generalChat || session.roomOf)
  return !isAgentSession || session.pluginIds?.includes(page.pluginId) === true
}

/** A plugin's settings page, when it has one that is not disabled. */
export function settingsPage(snapshot: AppSnapshot, pluginId: string): AppSummary | undefined {
  return snapshot.apps?.find(page => page.pluginId === pluginId && page.placement === 'settings' && page.status !== 'disabled')
}

export function findApp(snapshot: AppSnapshot, pluginId: string, appId: string): AppSummary | undefined {
  return snapshot.apps?.find(page => page.pluginId === pluginId && page.appId === appId)
}

/** 「来自 <页面名>」 for a session a page started; the plugin's name when the page is gone. */
export function originTitle(task: Pick<TaskSummary, 'origin'>, snapshot: Pick<AppSnapshot, 'apps'>): string | undefined {
  const origin = task.origin?.app
  if (!origin) return undefined
  const page = snapshot.apps?.find(item => appRef(item) === origin)
  return page?.title ?? COPY.page
}

/** Sessions that carry private context never reach a page, whatever this device may read itself. */
const isPrivate = (task: TaskSummary) => task.agent !== undefined || task.agentPrivate === true || task.personal !== undefined

/** The page's view of the session list: only the whitelisted fields, newest first. */
export function appTasks(snapshot: AppSnapshot, filter: AppTaskFilter, page: Pick<AppSummary, 'pluginId' | 'appId'>): AppTask[] {
  const projects = new Map((snapshot.catalog?.workspaces ?? []).map(project => [project.id, project.name]))
  const mine = appRef(page)
  return snapshot.tasks
    .filter(task => !isPrivate(task) && !task.archived)
    .filter(task => filter.projectId === undefined || task.workspaceId === filter.projectId)
    .filter(task => !filter.mine || task.origin?.app === mine)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, filter.limit ?? 50)
    .map(task => ({
      id: task.id,
      title: task.title,
      status: task.status,
      running: task.status === 'running' || task.status === 'waiting-approval',
      ...(task.runOutcome ? { runOutcome: task.runOutcome } : {}),
      ...(task.workspaceId ? { projectId: task.workspaceId } : {}),
      ...(task.workspaceId && projects.has(task.workspaceId) ? { projectName: projects.get(task.workspaceId)! } : {}),
      harnessId: task.harnessId,
      ...(task.origin?.app ? { originApp: task.origin.app } : {}),
      updatedAt: task.updatedAt,
    }))
}

/** A filter as a page may give it, or undefined. */
export function taskFilter(value: unknown): AppTaskFilter | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !['projectId', 'mine', 'limit'].includes(key))) return undefined
  if (input.projectId !== undefined && (typeof input.projectId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(input.projectId)))
    return undefined
  if (input.mine !== undefined && typeof input.mine !== 'boolean') return undefined
  if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 200))
    return undefined
  return {
    ...(input.projectId !== undefined ? { projectId: input.projectId as string } : {}),
    ...(input.mine !== undefined ? { mine: input.mine as boolean } : {}),
    ...(input.limit !== undefined ? { limit: input.limit as number } : {}),
  }
}

/**
 * Whether the manifest lets the page make this call: the method's capability, a storage scope it declares, a Host
 * method it lists, and `write` for the calls that change something.
 */
export function capabilityAllows(capabilities: AppCapabilities, method: AppBridgeMethod, params: Record<string, unknown> = {}): boolean {
  const needed = APP_BRIDGE_METHODS[method]
  if (needed === null) return true
  if (!capabilities[needed]) return false
  if (APP_WRITE_METHODS.has(method)) return capabilities['plugin.settings'] === 'write'
  if (method === 'plugin.call') return typeof params.name === 'string' && capabilities['plugin.methods']!.includes(params.name)
  if (needed !== 'storage' || method === 'storage.watch') return true
  const kind = typeof params.scope === 'string' ? appScopeKind(params.scope) : undefined
  return kind !== undefined && capabilities.storage!.includes(kind)
}

/**
 * Whether `url` may be opened for a page whose `links` are `allowed`: https only, no userinfo or port, and its host is a
 * listed `https://<host>` or a subdomain of a listed `https://*.<domain>` (never the domain itself).
 */
export function linkAllowed(url: unknown, allowed: readonly string[] | undefined): url is string {
  if (!allowed?.length || typeof url !== 'string' || url.length > 2048) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false
  const host = parsed.hostname.toLowerCase().replace(/\.$/u, '')
  if (!host) return false
  return allowed.some(entry => {
    if (entry.startsWith('https://*.')) {
      const domain = entry.slice('https://*.'.length)
      return host.endsWith(`.${domain}`) && host.length > domain.length + 1
    }
    return entry === `https://${host}`
  })
}

const plainValue = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))

/** The plugin's options as a page sees them: declared fields, ordinary values, and for secrets only whether one is set. */
export function pluginSettingsView(value: AppPluginSettings): AppPluginSettings {
  const fields = (value.fields ?? []).map(field => ({
    key: String(field.key),
    title: String(field.title),
    ...(field.description !== undefined ? { description: String(field.description) } : {}),
    type: field.type,
    ...(field.required ? { required: true as const } : {}),
    ...(plainValue(field.default) ? { default: field.default } : {}),
    ...(field.options ? { options: field.options.map(option => ({ value: String(option.value), label: String(option.label) })) } : {}),
  }))
  const ordinary = new Set(fields.filter(field => field.type !== 'secret').map(field => field.key))
  const secrets = new Set(fields.filter(field => field.type === 'secret').map(field => field.key))
  return {
    revision: String(value.revision),
    fields,
    values: Object.fromEntries(Object.entries(value.values ?? {}).filter(([key, item]) => ordinary.has(key) && plainValue(item))),
    secrets: Object.fromEntries([...secrets].map(key => [key, { set: value.secrets?.[key]?.set === true }])),
  }
}

/** The plugin's status as a page sees it: states and names only. */
export function pluginStatusView(value: AppPluginStatus): AppPluginStatus {
  return {
    services: (value.services ?? []).map(item => ({
      id: String(item.id),
      title: String(item.title),
      state: item.state,
      restarts: Number(item.restarts) || 0,
      ...(item.error ? { error: item.error } : {}),
    })),
    modelOffers: (value.modelOffers ?? []).map(item => ({
      id: String(item.id),
      name: String(item.name),
      kind: item.kind,
      state: item.state,
      added: item.added === true,
    })),
    harnessOffers: (value.harnessOffers ?? []).map(item => ({
      id: String(item.id),
      name: String(item.name),
      found: item.found === true,
      added: item.added === true,
    })),
  }
}

/** A stored document with only the fields a page sees. */
export function storageDocument(value: AppStorageDocument): AppStorageDocument {
  return { scope: value.scope, key: value.key, version: value.version, value: value.value, updatedAt: value.updatedAt }
}

/** The Host's answer as one of the seven codes a page sees (docs/APP-PAGES.md, 失败码); the Host's own text stays here. */
export function bridgeCode(error: unknown): AppErrorCode {
  if (error instanceof ApiTimeoutError || !(error instanceof ApiError)) return 'unknown'
  const { status, code } = error
  // Only these two carry the plugin's own outcome; every other Host answer is one of the fixed codes.
  if (status === 422 && code === 'plugin-method-failed') return 'failed'
  if (status === 504 && code === 'plugin-method-timeout') return 'timeout'
  if (code === 'app-capability-denied' || (status === 409 && (code === 'app-revision-stale' || code === 'app-disabled')))
    return 'capability-denied'
  if (status === 401 || status === 403) return 'forbidden'
  if (status === 429) return 'rate-limited'
  if (status === 404) return 'not-found'
  if (status === 400 || status === 413) return 'invalid-input'
  // A conflict the page resolves by reading again and retrying, not a refusal.
  if (status === 409)
    return code === 'app-data-conflict' || code === 'request-conflict' || code === 'plugin-settings-changed' ? 'invalid-input' : 'forbidden'
  return 'unknown'
}

/**
 * Whether a key the frame reports is taken: never while the shell covers the frame or a migration runs, only while the
 * frame has the focus, and a Cmd/Ctrl key only within the transient activation a real key press in the frame gives.
 */
export function acceptFrameKey(input: {
  key: string
  covered: boolean
  migrating: boolean
  focused: boolean
  activated: boolean
}): boolean {
  if (input.covered || input.migrating || !input.focused) return false
  return input.key === 'Escape' || input.activated
}

/** The shell shortcuts a key from a frame may run: only ones that move between places without focusing a field. */
export function frameShortcutAllowed(action: unknown): boolean {
  return action === 'sidebar' || action === 'settings'
}

/** Opening a page fails this many times in a row before it shows only the error card. */
/** A settings page's frame is never shorter than this, so its loading line and a one-line page both have room. */
export const SETTINGS_FRAME_MIN = 120
/** Nor taller: a longer page scrolls inside its frame. */
export const SETTINGS_FRAME_MAX = 1200

/** The frame height for a settings page that reported `px`; undefined (the fixed height) until it reports a usable one. */
export function settingsFrameHeight(px: number | undefined): number | undefined {
  if (px === undefined || !Number.isFinite(px) || px < 0) return undefined
  return Math.min(SETTINGS_FRAME_MAX, Math.max(SETTINGS_FRAME_MIN, Math.ceil(px)))
}

export const OPEN_ATTEMPTS = 3

/**
 * Failures counted since the page was mounted or the person pressed 重新加载: a draw in between never resets them, so a
 * page that draws and then fails stops after the third try instead of reloading forever.
 */
export function openStep(failures: number, outcome: 'ready' | 'failed'): { failures: number; next: 'ready' | 'retry' | 'give-up' } {
  if (outcome === 'ready') return { failures, next: 'ready' }
  const count = failures + 1
  return { failures: count, next: count >= OPEN_ATTEMPTS ? 'give-up' : 'retry' }
}

/** A session that waits for the person (an approval, a question): a page never takes them there; they open it from the list. */
export function sessionWaits(snapshot: Pick<AppSnapshot, 'tasks' | 'approvals'>, sessionId: string): boolean {
  const task = snapshot.tasks.find(item => item.id === sessionId)
  return (task !== undefined && waitsOnYou(task)) || snapshot.approvals.some(approval => approval.sessionId === sessionId)
}

/** A page version as a frame loads it. */
export interface PageVersion {
  revision: string
  bundleHash: string
}

/**
 * After the newly applied version fails to open: the version this page last drew in this tab, when that is an earlier
 * one and the page has not fallen back already. Its calls are refused as stale; it only keeps the page on screen.
 */
export function fallbackVersion(lastDrawn: PageVersion | null, page: { revision: string }, fallen: boolean): PageVersion | undefined {
  if (fallen || !lastDrawn || lastDrawn.revision === page.revision) return undefined
  return lastDrawn
}
