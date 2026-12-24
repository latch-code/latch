// 诊断导出: a file the person hands to whoever helps them, made on request (设置 › 关于 in the desktop app, or
// `pnpm latch diagnostics`). It holds versions, the Harnesses' and plugins' states, the shape of the policy, connection
// counts and the Host's recent events. The events are not log lines: the Host notes them at a fixed list of its own log
// sites as a category, an ID and an error code, so agent stderr, agent text, prompts and policy hosts never reach them.
// A Harness the person defined goes by its place in the list and its preset (`harness-2`, preset `dsh`), never the ID or
// name they gave it, which could name a project; its plugin and events follow the same label. Every free string left
// (IDs, the first line of a Harness's status) passes through `redactKnownSecrets` again, with the home folder written as `~`
// and any other absolute path as a placeholder. Never prompts, transcripts, file contents,
// memories, device names or anything from auth/ or providers.json: the bundle is built from an explicit list of fields.
// How each phone connection ended is kept beside the events as enumerations and durations only (`NativeCloseEvent`): which
// path, which role, the site that closed it or what the transport showed, how long it lived and how long it had been
// silent. No device ID, address or request path. A Harness's counts of its processes and turns (`HarnessCounters`) are
// numbers under fixed names, each read by name and kept only when it is a whole number.
import { arch, platform, release } from 'node:os'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { AGENT_PRESETS, type HarnessInfo, type ListenerClass, type PluginInfo } from '@latch-code/protocol'
import type { HarnessCounters } from '@latch-code/sdk'
import type { Policy } from './policy.ts'

/** Events kept for the bundle, and failures kept apart so a busy run does not push them out. */
export const DIAGNOSTIC_EVENTS = 400
export const DIAGNOSTIC_ERRORS = 100
/** A Harness status is kept to its first line, at most this long. */
export const DIAGNOSTIC_STATUS_CHARS = 200

/** The Host's own log sites that note an event, and whether each is a failure. */
export const DIAGNOSTIC_CATEGORIES = {
  'audit-write-failed': 'error',
  'confirmed-addresses-failed': 'error',
  'discovery-rotation-failed': 'error',
  'workspace-in-data-dir': 'warn',
  'workspace-overlaps-code': 'warn',
  'settings-changed-outside': 'warn',
  'project-unavailable': 'warn',
  'provider-load-failed': 'error',
  'provider-restore-failed': 'error',
  'agent-load-failed': 'error',
  'harness-load-failed': 'error',
  'plugin-load-failed': 'error',
  'plugin-cleanup-failed': 'error',
  'plugin-rollback-failed': 'error',
  'plugin-settings-failed': 'error',
  'plugin-services-failed': 'error',
  'cleanup-failed': 'error',
  'security-event-failed': 'error',
  'permission-unconfirmed': 'warn',
  'queue-update-failed': 'error',
  'receipt-save-failed': 'error',
  'worktree-mark-failed': 'error',
  'request-failed': 'error',
} as const
export type DiagnosticCategory = keyof typeof DIAGNOSTIC_CATEGORIES

/** Phone connection endings kept for the bundle. */
export const NATIVE_CLOSES = 200
export const NATIVE_CLOSE_PATHS = ['direct', 'relay', 'carrier'] as const
/** What a phone connection was when it ended; `unauthenticated` never finished its handshake. */
export const NATIVE_CLOSE_ROLES = ['session', 'bulk', 'pairing', 'unauthenticated'] as const
/**
 * Why the Host saw a phone connection end. All but the last two name the Host's own site that closed it; `transport-error`
 * and `peer-closed` mean the Host closed nothing: the phone, the relay or the network in between did.
 */
export const NATIVE_CLOSE_REASONS = [
  'window-expired',
  'window-replaced',
  'bulk-expired',
  'bulk-stalled',
  'bulk-failed',
  'idle-timeout',
  'superseded',
  'evicted',
  'connection-limit',
  'device-limit',
  'revoked',
  'handshake-failed',
  'http2-error',
  'protocol-error',
  'request-failed',
  'address-changed',
  'relay-removed',
  'host-stopping',
  'host-closed',
  'transport-error',
  'peer-closed',
] as const
export type NativeClosePath = (typeof NATIVE_CLOSE_PATHS)[number]
export type NativeCloseRole = (typeof NATIVE_CLOSE_ROLES)[number]
export type NativeCloseReason = (typeof NATIVE_CLOSE_REASONS)[number]

/** One ending as the native entry reports it. */
export interface NativeClose {
  path: NativeClosePath
  role: NativeCloseRole
  reason: NativeCloseReason
  /** From the accepted socket to its end. */
  openMs: number
  /** Since the last request or HTTP/2 PING the Host saw on it. */
  idleMs: number
  /** From the accepted socket to the authenticated HTTP/2 session; absent when the handshake never finished. */
  handshakeMs?: number
  /** The transport's or HTTP/2's error; only its code is kept. */
  error?: unknown
}

export interface NativeCloseEvent {
  at: string
  path: NativeClosePath
  role: NativeCloseRole
  reason: NativeCloseReason
  openSeconds: number
  idleSeconds: number
  handshakeMs?: number
  /** An error's code (`ECONNRESET`), never its message. */
  code?: string
}

const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,63}$/u
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/u

export interface DiagnosticEvent {
  at: string
  category: DiagnosticCategory
  /** A Harness, provider, plugin or session ID the event is about; IDs only, checked by shape. */
  id?: string
  /** An error's code (`ENOENT`, `audit-unavailable`), never its message. */
  code?: string
}

/** The code of an error: an `AppError`'s or a system error's, when it has the shape of one. */
export function errorCode(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined
}

/** The Host's recent events, in memory only. */
export class DiagnosticLog {
  private readonly events: DiagnosticEvent[] = []
  private readonly failures: DiagnosticEvent[] = []
  constructor(private readonly now: () => number = Date.now) {}

  /** Notes an event; an ID or code that is not shaped like one is dropped, never kept as text. */
  note(category: DiagnosticCategory, detail: { id?: string; error?: unknown } = {}): void {
    if (!Object.hasOwn(DIAGNOSTIC_CATEGORIES, category)) return
    const code = errorCode(detail.error)
    const event: DiagnosticEvent = {
      at: new Date(this.now()).toISOString(),
      category,
      ...(detail.id !== undefined && EVENT_ID.test(detail.id) && redactKnownSecrets(detail.id) === detail.id ? { id: detail.id } : {}),
      ...(code && redactKnownSecrets(code) === code ? { code } : {}),
    }
    this.events.push(event)
    if (this.events.length > DIAGNOSTIC_EVENTS) this.events.shift()
    if (DIAGNOSTIC_CATEGORIES[category] === 'error') {
      this.failures.push(event)
      if (this.failures.length > DIAGNOSTIC_ERRORS) this.failures.shift()
    }
  }

  recent(): { events: DiagnosticEvent[]; errors: DiagnosticEvent[] } {
    return { events: [...this.events], errors: [...this.failures] }
  }
}

const duration = (ms: number, unit: number, most: number) => (Number.isFinite(ms) ? Math.min(most, Math.max(0, Math.round(ms / unit))) : 0)

/**
 * How the Host's phone connections ended, in memory only: a count per path, role and reason since the Host started, and
 * the last `NATIVE_CLOSES` endings of authenticated connections. One that never authenticated is only counted, so
 * anything on the network that opens and drops sockets cannot push a phone's endings out.
 */
export class NativeCloseLog {
  private readonly closes: NativeCloseEvent[] = []
  private readonly counts = new Map<string, number>()
  constructor(private readonly now: () => number = Date.now) {}

  /** Notes an ending; a path, role or reason outside the fixed lists is dropped. */
  note(close: NativeClose): void {
    if (
      !NATIVE_CLOSE_PATHS.includes(close.path)
      || !NATIVE_CLOSE_ROLES.includes(close.role)
      || !NATIVE_CLOSE_REASONS.includes(close.reason)
    )
      return
    const key = `${close.path}/${close.role}/${close.reason}`
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1)
    if (close.role === 'unauthenticated') return
    const code = errorCode(close.error)
    this.closes.push({
      at: new Date(this.now()).toISOString(),
      path: close.path,
      role: close.role,
      reason: close.reason,
      openSeconds: duration(close.openMs, 1000, 31_536_000),
      idleSeconds: duration(close.idleMs, 1000, 31_536_000),
      ...(close.handshakeMs !== undefined ? { handshakeMs: duration(close.handshakeMs, 1, 600_000) } : {}),
      ...(code && redactKnownSecrets(code) === code ? { code } : {}),
    })
    if (this.closes.length > NATIVE_CLOSES) this.closes.shift()
  }

  recent(): { counts: Record<string, number>; closes: NativeCloseEvent[] } {
    return { counts: Object.fromEntries([...this.counts].toSorted(([a], [b]) => a.localeCompare(b))), closes: [...this.closes] }
  }
}

export interface DiagnosticsInput {
  version: string
  startedAt: string
  now: () => number
  home: string
  harnesses: readonly HarnessInfo[]
  /** What each mounted Harness counted since it was mounted; absent for one that keeps no counts. */
  harnessCounters?: ReadonlyArray<{ id: string; counters: HarnessCounters }>
  /**
   * Every Harness definition the person saved (`settings.json`), mounted or not: each is labelled by its place here, so a
   * turned-off one or one that failed to load is never named by its ID. Absent: the mounted editable Harnesses.
   */
  definitions?: ReadonlyArray<{ id: string; name: string; presetId?: string }>
  plugins: readonly PluginInfo[]
  policy: Policy
  /** Paired devices and how many are revoked; names never leave. */
  devices: { active: number; revoked: number }
  /** Open event streams by listener class. */
  streams: Partial<Record<ListenerClass, number>>
  log: DiagnosticLog
  /** How phone connections ended; absent where the native entry is off. */
  nativeCloses?: NativeCloseLog
  /**
   * Words that must not appear in the bundle even inside a log line (device names, project and session titles): each is
   * replaced with `‹已隐去›`.
   */
  private?: readonly string[]
}

export interface DiagnosticsBundle {
  format: 'latch-diagnostics'
  version: 1
  createdAt: string
  host: { version: string; node: string; os: string; arch: string; startedAt: string }
  /** `id`: a built-in or plugin Harness's own; one the person defined is `harness-<n>`, with the preset it came from. */
  harnesses: Array<{
    id: string
    preset?: string
    status: string
    level: string
    modes: string[]
    version?: string
    message?: string
    /** Its processes and turns since it was mounted, for a Harness that counts them. */
    counters?: HarnessCounters
  }>
  plugins: Array<{ id: string; version: string; enabled: boolean; activeRuns: number }>
  policy: {
    presenceBackend: string
    presenceHelperPinned: boolean
    egressAllowCount: number
    confirmedAddressCount: number
    operatorCount: number
    keyBackend: string
    unattended: Policy['unattended']
  }
  connections: {
    devices: { active: number; revoked: number }
    streams: Partial<Record<ListenerClass, number>>
    /** Phone connection endings: `closed` counts each `path/role/reason` since the Host started, `recent` lists the last ones. */
    native: { closed: Record<string, number>; recent: NativeCloseEvent[] }
  }
  events: DiagnosticEvent[]
  errors: DiagnosticEvent[]
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/**
 * One string made safe for the bundle: redacted again, every private word hidden, the home folder as `~`, and any
 * other user's home folder hidden too.
 */
export function diagnosticText(text: string, home: string, hidden: readonly string[] = []): string {
  let out = redactKnownSecrets(text)
  for (const word of [...new Set(hidden)].filter(word => word.trim().length >= 2).toSorted((a, b) => b.length - a.length))
    out = out.replaceAll(word, '‹已隐去›')
  if (home && home !== '/') out = out.replace(new RegExp(`${escapeRegExp(home.replace(/\/+$/u, ''))}(?=/|\\b|$)`, 'gu'), '~')
  out = out.replace(/\/(?:Users|home)\/[^/\s'"`)]+/gu, '~other')
  // Any other absolute path (a temporary folder, a mounted volume): only that there was one.
  out = out.replace(/(?<![\w~:/.-])\/[^\s'"`)，。；]+/gu, '‹路径›')
  return redactKnownSecrets(out)
}

const whole = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(value))) : 0

/** A Harness's counts, field by field: whatever else the driver's object holds stays behind. */
function harnessCounts(counters: HarnessCounters): HarnessCounters {
  const turns: Partial<HarnessCounters['turns']> = counters.turns ?? {}
  return {
    processStarts: whole(counters.processStarts),
    unexpectedExits: whole(counters.unexpectedExits),
    handshakeTimeouts: whole(counters.handshakeTimeouts),
    stalledExits: whole(counters.stalledExits),
    noiseLines: whole(counters.noiseLines),
    turns: {
      completed: whole(turns.completed),
      failed: whole(turns.failed),
      cancelled: whole(turns.cancelled),
      interrupted: whole(turns.interrupted),
    },
  }
}

/** The first line of a status message, at most `DIAGNOSTIC_STATUS_CHARS` code points. */
const firstLine = (text: string) => [...(text.split(/\r?\n/u)[0] ?? '')].slice(0, DIAGNOSTIC_STATUS_CHARS).join('')

/** The bundle; every free-text field goes through `diagnosticText`. */
export function diagnosticsBundle(input: DiagnosticsInput): DiagnosticsBundle {
  const versions = new Map(input.plugins.map(plugin => [plugin.id, plugin.version]))
  const { events, errors } = input.log.recent()
  const native = input.nativeCloses?.recent() ?? { counts: {}, closes: [] }
  // The person's own Harness definitions, mounted or not (turned off, or failed to load): an ordinal label each, and their
  // IDs and names hidden in any text.
  const defined =
    input.definitions
    ?? input.harnesses
      .filter(harness => harness.editable)
      .map(harness => ({
        id: harness.id,
        name: harness.capabilities.display.label,
        ...(harness.capabilities.display.mark ? { presetId: harness.capabilities.display.mark } : {}),
      }))
  const presets = new Map(defined.map(definition => [definition.id, definition.presetId]))
  const labels = new Map(
    defined.flatMap((definition, index) => [
      [definition.id, `harness-${index + 1}`],
      [`agent-${definition.id}`, `agent-harness-${index + 1}`],
    ]),
  )
  const presetNames = new Set(AGENT_PRESETS.map(preset => preset.name))
  const hidden = [
    ...(input.private ?? []),
    ...defined.flatMap(definition => [definition.id, ...(presetNames.has(definition.name) ? [] : [definition.name])]),
  ]
  const clean = (text: string) => diagnosticText(text, input.home, hidden)
  const label = (id: string) => labels.get(id) ?? clean(id)
  const ids = (event: DiagnosticEvent): DiagnosticEvent => ({ ...event, ...(event.id ? { id: label(event.id) } : {}) })
  const policy = input.policy
  const counted = new Map((input.harnessCounters ?? []).map(item => [item.id, item.counters]))
  return {
    format: 'latch-diagnostics',
    version: 1,
    createdAt: new Date(input.now()).toISOString(),
    host: { version: input.version, node: process.version, os: `${platform()} ${release()}`, arch: arch(), startedAt: input.startedAt },
    harnesses: input.harnesses.map(harness => ({
      id: label(harness.id),
      ...(labels.has(harness.id) && presets.get(harness.id) ? { preset: presets.get(harness.id)! } : {}),
      status: harness.status,
      level: harness.level,
      modes: [...harness.modes],
      ...(versions.has(harness.id) ? { version: clean(versions.get(harness.id)!) } : {}),
      ...(harness.statusMessage ? { message: clean(firstLine(harness.statusMessage)) } : {}),
      ...(counted.has(harness.id) ? { counters: harnessCounts(counted.get(harness.id)!) } : {}),
    })),
    plugins: input.plugins.map(plugin => ({
      id: label(plugin.id),
      version: clean(plugin.version),
      enabled: plugin.enabled,
      activeRuns: plugin.activeRuns,
    })),
    policy: {
      presenceBackend: policy.presence.backend,
      presenceHelperPinned: policy.presence.helperCdhash !== null,
      egressAllowCount: policy.hostEgressAllow.length,
      confirmedAddressCount: policy.confirmedAddresses?.length ?? 0,
      operatorCount: policy.operators.length,
      keyBackend: policy.keyBackend,
      unattended: structuredClone(policy.unattended),
    },
    connections: { devices: { ...input.devices }, streams: { ...input.streams }, native: { closed: native.counts, recent: native.closes } },
    events: events.map(ids),
    errors: errors.map(ids),
  }
}
