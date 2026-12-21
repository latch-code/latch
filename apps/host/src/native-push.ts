import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { cleanNotificationExcerpt, cleanNotificationTitle, escapeSecurityText } from '@latch-code/protocol'
import type { Approval, DeviceScope, ToolKind } from '@latch-code/protocol'
import { redactKnownSecrets, writeFileAtomic } from '@latch-code/core/node-kit'
import {
  appleSender,
  approvalAgent,
  approvalCommand,
  approvalManifest,
  approvalTargetLimit,
  closedAlertTitle,
  DISMISS_LIMIT,
  pushEnvironment,
  pushRoute,
  pushTicket,
  pushToken,
  readPushFile,
  type AlertDetail,
  type AppleDelivery,
  type AppleMessage,
  type AppleSend,
  type PushEnvironment,
  type ApprovalPreview,
} from './apple-push.ts'

const previewKey = z
  .base64()
  .length(44)
  .refine(key => {
    const bytes = Buffer.from(key, 'base64')
    return bytes.length === 32 && bytes.toString('base64') === key
  })
const badgeModeSchema = z.enum(['all', 'urgent', 'off'])
const enable = z.strictObject({
  route: pushRoute,
  token: pushToken,
  start: pushToken.optional(),
  previewKey: previewKey.optional(),
  completions: z.boolean().optional(),
  failures: z.boolean().optional(),
  badgeMode: badgeModeSchema.optional(),
  /** The APNs environment of the phone's tokens; absent from older phones. */
  environment: pushEnvironment.optional(),
  /** The phone removes delivered alerts named by a background withdraw push. */
  withdraw: z.literal(true).optional(),
})
const activity = z.strictObject({ route: pushRoute, ticket: pushTicket, update: pushToken })
const tokenRefresh = z.strictObject({
  route: pushRoute,
  token: pushToken,
  start: pushToken.optional(),
  environment: pushEnvironment.optional(),
  completions: z.boolean().optional(),
  failures: z.boolean().optional(),
  badgeMode: badgeModeSchema.optional(),
  withdraw: z.literal(true).optional(),
})
const lookup = z.strictObject({ route: pushRoute, ticket: pushTicket })
const itemsOf = (pending: PendingPush[] | PartialPending): PendingPush[] => (Array.isArray(pending) ? pending : pending.items)
export const pushActivity = activity
export const pushTokenRefresh = tokenRefresh
export const pushChange = z.union([enable, activity, z.strictObject({ disabled: z.literal(true) })])
export const pushLookup = lookup
/** `session`: a keyed tag of the decision's session (`sessionTag`), so a partial list can still end what it knows is over. */
const slotRecord = z.strictObject({ update: pushToken.optional(), session: pushTicket.optional() })
const settledTicketRecord = z.strictObject({
  ticket: pushTicket,
  sessionId: z.string().min(1).max(256),
  id: z.string().min(1).max(320),
  kind: z.enum(['completed', 'failed']),
  at: z.number(),
  /** A withdraw push was queued for it once it was opened elsewhere. */
  withdrawn: z.literal(true).optional(),
})
const saved = enable.extend({
  current: pushTicket.optional(),
  update: pushToken.optional(),
  active: z.record(pushTicket, slotRecord).optional(),
  settledTickets: z.array(settledTicketRecord).max(16).optional(),
  deliveredSettlementIds: z.array(z.string().min(1).max(320)).max(64).optional(),
  settlementWatermark: z.int().nonnegative().optional(),
  settlementInstanceId: z.string().min(1).max(128).optional(),
  lastPushedBadge: z.int().min(0).max(999).optional(),
  /** Tickets of delivered alerts that are over, waiting for the next background withdraw push. */
  dismiss: z.array(pushTicket).max(32).optional(),
})
const records = z.record(z.string().min(1).max(256), saved)
type Subscription = z.infer<typeof saved>
const MAX_ACTIVE_SLOTS = 8
/** At most one background withdraw push per phone in this span; Apple throttles them further. */
const DISMISS_INTERVAL_MS = 30_000
const DISMISS_ATTEMPTS = 3
/** A pass keeps serving phones that still have something to send, up to this many rounds. */
const MAX_ROUNDS = 24
const SETTLED_TICKET_TTL_MS = 24 * 60 * 60 * 1000
export interface PendingPush {
  sessionId: string
  id: string
  kind: 'approval' | 'question'
  private: boolean
  scope: DeviceScope
  detail?: AlertDetail
  agent?: ApprovalPreview['approvalAgent']
  projectName?: string
  excerpt?: string
  approvalPreview?: ApprovalPreview
  sessionPreview?: { title: string; fileName?: string | undefined }
}
export interface SettlementPush {
  seq: number
  eventId: string
  sessionId: string
  kind: 'completed' | 'failed'
  private: boolean
  scope: DeviceScope
  active?: boolean
  opened?: boolean
  detail?: AlertDetail
  agent?: ApprovalPreview['approvalAgent']
  sessionTitle?: string
  projectName?: string
  excerpt?: string
}
export interface ResolvedPushTarget {
  sessionId: string
  id: string
  kind: 'approval' | 'question' | 'completed' | 'failed'
  private: boolean
  scope: DeviceScope
  approvalPreview?: ApprovalPreview
  sessionPreview?: { title: string; fileName?: string | undefined }
}
interface PushOptions {
  active(deviceId: string): { private: boolean; scopes: DeviceScope[] } | undefined
  privateNow?(sessionId: string): boolean
  settledApproval(id: string): boolean
  /**
   * The decisions waiting. A list that may leave some out (a session a Harness could not read, a Harness not listed) is
   * `partial`: what it has is pushed, and a notification ends for being absent from it only where the list speaks for
   * its session (`PartialPending`).
   */
  pending(): Promise<PendingPush[] | PartialPending>
  /** `instanceId`: changes when the feed restarts from 0 (a Host restart), so a watermark from before is not compared. */
  settlements?(): { instanceId?: string; sequence: number; items: SettlementPush[] }
  /** Whether any way to Apple is usable now; without one, subscriptions are kept and nothing is sent. */
  ready?(): boolean
  /** The environment a phone that never said its own is tried in first. */
  defaultEnvironment?(): PushEnvironment | undefined
}
/**
 * `present`: the sessions the list has. `held`, when the sessions a Harness could not read are all it leaves out: those
 * sessions, so the list speaks for every other one, listed or gone. Without `held` it speaks only for `present`.
 */
export interface PartialPending {
  partial: true
  items: PendingPush[]
  present: ReadonlySet<string>
  held?: ReadonlySet<string>
}
type Slot = { update?: string; session?: string }
const refused = () => new AppError(409, 'push-unavailable', '这台电脑未配置 Apple 推送，或推送登记暂时不可用。')

const fileOperations = { read: 'readFile', edit: 'editFile', delete: 'deleteFile', move: 'moveFile' } as const
const knownTools = new Map<string, ToolKind>([
  ['write_file', 'edit'],
  ['apply_patch', 'edit'],
  ['read_file', 'read'],
  ['shell', 'execute'],
])
const fileTypes = new Map<string, NonNullable<ApprovalPreview['approvalFileType']>>([
  ['swift', 'Swift'],
  ['ts', 'TypeScript'],
  ['tsx', 'TypeScript'],
  ['js', 'JavaScript'],
  ['jsx', 'JavaScript'],
  ['py', 'Python'],
  ['rs', 'Rust'],
  ['go', 'Go'],
  ['json', 'JSON'],
  ['md', 'Markdown'],
  ['toml', 'TOML'],
  ['yml', 'YAML'],
  ['yaml', 'YAML'],
])
const sensitiveFilePart =
  /credential|password|secret|token|private[._-]?key|api[._-]?key|^id_|^\.(?:aws|azure|config|docker|env|gnupg|latch|ssh)(?:$|[._-])/iu

function plainFileName(path: string): string | undefined {
  const parts = path.split('/')
  const name = parts.at(-1) ?? ''
  if (
    path.includes('\\')
    || escapeSecurityText(path) !== path
    || !/^[a-z0-9][a-z0-9_.-]{0,79}$/iu.test(name)
    || !parts.every(part => !sensitiveFilePart.test(part))
    || redactKnownSecrets(name) !== name
    || !(approvalManifest.safeParse(name).success || (name.includes('.') && fileTypes.has(name.split('.').at(-1) ?? '')))
  )
    return undefined
  return name
}

function sealSessionPreview(
  key: string,
  route: string,
  ticket: string,
  preview: NonNullable<PendingPush['sessionPreview']>,
): string | undefined {
  const title = Array.from(escapeSecurityText(redactKnownSecrets(preview.title)))
    .slice(0, 96)
    .join('')
    .trim()
  if (!title) return undefined
  const fileName = preview.fileName && plainFileName(preview.fileName) === preview.fileName ? preview.fileName : undefined
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), nonce)
  cipher.setAAD(Buffer.from(`latch-ios-approval-session:v1\n${route}\n${ticket}`))
  const sealed = Buffer.concat([cipher.update(JSON.stringify({ title, fileName })), cipher.final()])
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString('base64')
}

const ALERT_SEALED_MAX_BASE64 = 768
/** 768 base64 chars = 576 raw bytes; minus 12-byte GCM nonce and 16-byte auth tag = 548 UTF-8 bytes of plaintext JSON. */
const ALERT_PLAINTEXT_MAX_BYTES = 548

function shrinkToUtf8Budget(text: string, encode: (candidate: string) => string, maxBytes: number): string | undefined {
  if (Buffer.byteLength(encode(text), 'utf8') <= maxBytes) return text
  const chars = [...text]
  if (chars.at(-1) === '…') chars.pop()
  let lo = 1
  let hi = chars.length
  let best: string | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const prefix = chars.slice(0, mid).join('').trimEnd()
    if (!prefix) {
      lo = mid + 1
      continue
    }
    const candidate = `${prefix}…`
    if (Buffer.byteLength(encode(candidate), 'utf8') <= maxBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

/**
 * Seals a non-private session title and optional latest reply/question excerpt for on-device decryption by the iOS
 * Notification Service Extension. Bound with domain-separated AAD to one route and ticket; never called for private
 * sessions. Dynamically budgets UTF-8 length so the base64 wire payload always fits within deployed relay limits.
 */
function sealAlertSession(
  key: string,
  route: string,
  ticket: string,
  preview: { title: string; excerpt?: string | undefined },
): string | undefined {
  let title = cleanNotificationTitle(redactKnownSecrets(preview.title), 80)
  if (!title) return undefined
  let excerpt = preview.excerpt ? cleanNotificationExcerpt(redactKnownSecrets(preview.excerpt), 120) || undefined : undefined
  const encodePayload = (t: string, e?: string) => JSON.stringify(e ? { title: t, excerpt: e } : { title: t })
  let payloadText = encodePayload(title, excerpt)
  if (Buffer.byteLength(payloadText, 'utf8') > ALERT_PLAINTEXT_MAX_BYTES) {
    if (excerpt) {
      excerpt = shrinkToUtf8Budget(excerpt, candidate => encodePayload(title, candidate), ALERT_PLAINTEXT_MAX_BYTES)
      payloadText = encodePayload(title, excerpt)
    }
    if (Buffer.byteLength(payloadText, 'utf8') > ALERT_PLAINTEXT_MAX_BYTES) {
      const fittedTitle = shrinkToUtf8Budget(title, candidate => encodePayload(candidate), ALERT_PLAINTEXT_MAX_BYTES)
      if (!fittedTitle) return undefined
      title = fittedTitle
      excerpt = undefined
      payloadText = encodePayload(title)
    }
  }
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), nonce)
  cipher.setAAD(Buffer.from(`latch-ios-alert-session:v1\n${route}\n${ticket}`))
  const sealed = Buffer.concat([cipher.update(payloadText), cipher.final()])
  const encoded = Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString('base64')
  return encoded.length <= ALERT_SEALED_MAX_BASE64 ? encoded : undefined
}
const outsideSandbox = '允许后，这条命令在沙箱之外运行'
const stdinGrant = '允许后，Codex 向这个正在运行的命令写入内容'
const structuredInput = z.record(z.string(), z.unknown())
const commandInput = z.strictObject({
  command: z.string(),
  args: z.array(z.string()).max(4).optional(),
  cwd: z.string().optional(),
  workdir: z.string().optional(),
  description: z.string().optional(),
  reason: z.string().optional(),
  timeout: z.number().optional(),
  timeout_ms: z.number().optional(),
  grants: z.tuple([z.enum(['允许后运行这条命令', outsideSandbox])]).optional(),
})

function approvalInput(raw: string): Record<string, unknown> | undefined {
  if (raw.length > 64 * 1024) return undefined
  try {
    return structuredInput.safeParse(JSON.parse(raw)).data
  } catch {
    return undefined
  }
}

function commandPreview(
  inputs: (Record<string, unknown> | undefined)[],
  codex: boolean,
): Pick<ApprovalPreview, 'approvalCommand' | 'approvalOutsideSandbox'> {
  let display: ApprovalPreview['approvalCommand']
  let outside = false
  for (const value of inputs) {
    const args = commandInput.safeParse(value).data
    if (!args || (args.grants && !codex)) return {}
    const parts = [args.command, ...(args.args ?? [])]
    if (args.args?.length && parts.some(part => /\s/u.test(part))) return {}
    const command = approvalCommand.safeParse(parts.join(' ')).data
    if (!command || (display && command !== display)) return {}
    display = command
    outside ||= args.grants?.[0] === outsideSandbox
  }
  return display ? { approvalCommand: display, ...(outside ? { approvalOutsideSandbox: true } : {}) } : {}
}

/** Only the fixed preview may travel in clear. A safe basename, when proven, may be sealed for the subscribed phone. */
export function approvalPresentation(
  approval: Pick<Approval, 'tool' | 'toolName' | 'arguments' | 'risk' | 'advisory' | 'plan'>,
  verifiedPresetId?: string,
  builtinWriter = false,
): { preview?: ApprovalPreview; fileName?: string | undefined } {
  const tool = approval.tool
  const kind = tool?.kind ?? knownTools.get(approval.toolName)
  const agent = approvalAgent.safeParse(verifiedPresetId).data
  const labels = {
    ...(agent ? { approvalAgent: agent } : {}),
    ...(approval.risk === 'R2' && !approval.advisory ? { approvalRisk: 'elevated' as const } : {}),
  }
  const inputs = [...new Set([approval.arguments, tool?.input])].flatMap(raw => (raw === undefined ? [] : [approvalInput(raw)]))
  if (approval.plan || tool?.plan) return { preview: { ...labels, approvalOperation: 'reviewPlan' } }
  if (agent === 'codex') {
    if (inputs.some(input => input && Object.hasOwn(input, 'network'))) return { preview: { ...labels, approvalOperation: 'allowNetwork' } }
    if (inputs.some(input => input && Object.hasOwn(input, 'grantRoot')))
      return { preview: { ...labels, approvalOperation: 'grantAccess' } }
    if (inputs.some(input => Array.isArray(input?.grants) && input.grants[0] === stdinGrant))
      return { preview: { ...labels, approvalOperation: 'provideInput' } }
  }
  switch (kind) {
    case 'read':
    case 'edit':
    case 'delete':
    case 'move': {
      const base = { ...labels, approvalOperation: fileOperations[kind] }
      const locations = tool?.locations ?? []
      const diffs = tool?.diffs ?? []
      if (!Array.isArray(locations) || !Array.isArray(diffs)) return { preview: base }
      // ACP limits the projected location and diff lists. At the limit a count could understate the request.
      if (approval.advisory && (locations.length >= 64 || diffs.length >= 32)) return { preview: base }
      const places = new Set(locations)
      const changes = new Set(diffs.map(diff => diff?.path))
      // Drivers can spell the same path differently in each list. Report a count only when their evidence agrees.
      if (places.size && changes.size && (places.size !== changes.size || [...places].some(path => !changes.has(path))))
        return { preview: base }
      let reported = [...(places.size ? places : changes)]
      if (!reported.length) {
        const expectedClaudeTool =
          (kind === 'edit' && ['Edit', 'Write'].includes(approval.toolName)) || (kind === 'read' && approval.toolName === 'Read')
        const expectedBuiltinTool =
          !approval.advisory
          && ((kind === 'edit' && approval.toolName === 'write_file') || (kind === 'read' && approval.toolName === 'read_file'))
        const key = expectedClaudeTool && agent === 'claude-agent' ? 'file_path' : expectedBuiltinTool ? 'path' : undefined
        if (key && inputs.length > 0) {
          const values = inputs.map(input => input?.[key])
          const only = values[0]
          if (typeof only === 'string' && values.every(value => value === only)) reported = [only]
        }
      }
      const usable = reported.every(path => typeof path === 'string' && path.trim() && !path.endsWith('/') && !/:\d+$/u.test(path))
      if (!reported.length || reported.length > approvalTargetLimit || !usable) return { preview: base }
      // The built-in writer distinguishes a missing file from an unreadable one. Agent diffs are their own claims.
      const diff = diffs[0]
      let change: ApprovalPreview['approvalFileChange']
      if (
        kind === 'edit'
        && builtinWriter
        && !approval.advisory
        && reported.length === 1
        && diffs.length === 1
        && diff?.path === reported[0]
        && typeof diff.newText === 'string'
      ) {
        if (diff.previous === 'none' && diff.oldText === undefined) change = 'create'
        if (diff.previous === 'text' && typeof diff.oldText === 'string' && diff.oldText !== diff.newText) change = 'modify'
      }
      const file = { ...base, ...(change ? { approvalFileChange: change } : {}) }
      const names = reported.map(path => path.split('/').at(-1) ?? '')
      const fileName = kind === 'edit' && (builtinWriter || agent) && reported.length === 1 ? plainFileName(reported[0]!) : undefined
      const manifest = names.length === 1 ? approvalManifest.safeParse(names[0]).data : undefined
      if (manifest) return { preview: { ...file, approvalManifest: manifest }, fileName }
      const types = names.map(name => (name.includes('.') ? fileTypes.get(name.split('.').at(-1) ?? '') : undefined))
      const type = types[0]
      return {
        preview: {
          ...file,
          approvalTargetCount: reported.length,
          ...(type && types.every(current => current === type) ? { approvalFileType: type } : {}),
        },
        fileName,
      }
    }
    case 'search':
      return { preview: { ...labels, approvalOperation: 'search' } }
    case 'execute':
      return { preview: { ...labels, approvalOperation: 'runCommand', ...commandPreview(inputs, agent === 'codex') } }
    case 'fetch':
      return { preview: { ...labels, approvalOperation: 'fetch' } }
  }
  return {}
}

/** One outstanding nudge per phone. Only an authenticated body window may resolve the opaque ticket to a live decision. */
export class NativePush {
  private serial: Promise<void> = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>
  private running = false
  private again = false
  private closed = false
  private readonly changing = new Set<string>()
  private readonly sending = new Map<
    string,
    { abort: AbortController; item?: PendingPush; settlement?: SettlementPush; publicPreview: boolean }
  >()
  private readonly delayedUntil = new Map<string, number>()
  private readonly dismissedAt = new Map<string, number>()
  private readonly dismissTries = new Map<string, number>()
  private readonly badgeSyncRequested = new Set<string>()
  private soon = false
  private failed = 0
  private lastSentAt?: string
  private lastStatus?: 'ok' | 'error'
  private lastError?: string
  constructor(
    private readonly options: PushOptions,
    private readonly send: AppleSend,
    private readonly key: Buffer,
    private readonly entries: Record<string, Subscription>,
    private readonly save: (entries: Record<string, Subscription>) => Promise<void>,
  ) {}

  /** With `transport`, the registry opens whether or not a way to Apple exists yet; without it, only with apns.json. */
  static async open(
    dir: string,
    options: PushOptions,
    connectApple?: Parameters<typeof appleSender>[1],
    transport?: AppleSend,
  ): Promise<NativePush | undefined> {
    const send = transport ?? (await appleSender(dir, connectApple))
    if (!send) return undefined
    try {
      const folder = join(dir, 'identity'),
        path = join(folder, 'apns-devices.enc'),
        keyPath = join(folder, 'apns-devices.key')
      const contents = await readPushFile(path)
      let key = await readPushFile(keyPath)
      if (key) key = Buffer.from(key.toString(), 'base64')
      if (!key && !contents) {
        key = randomBytes(32)
        await writeFileAtomic(keyPath, key.toString('base64'))
      }
      if (!key || key.length !== 32) throw refused()
      let entries: Record<string, Subscription> = {}
      if (contents) {
        const bytes = Buffer.from(contents.toString(), 'base64')
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
        decipher.setAuthTag(bytes.subarray(12, 28))
        const decoded = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
        entries = records.parse(JSON.parse(decoded.toString('utf8')))
      }
      return new NativePush(options, send, key, entries, async values => {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, iv)
        const encrypted = Buffer.concat([cipher.update(JSON.stringify(values)), cipher.final()])
        if (encrypted.length + 28 > 192 * 1024) throw refused()
        await writeFileAtomic(path, Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64'))
      })
    } catch {
      throw refused()
    }
  }

  private ticket(
    deviceId: string,
    route: string,
    item: Pick<PendingPush, 'sessionId' | 'kind' | 'id'> | { sessionId: string; kind: 'completed' | 'failed'; id: string },
  ): string {
    return createHmac('sha256', this.key)
      .update(JSON.stringify([deviceId, route, item.sessionId, item.kind, item.id]))
      .digest('hex')
      .slice(0, 32)
  }
  /** A keyed tag of `sessionId` for this phone, as a slot keeps it: never the ID itself. */
  private sessionTag(deviceId: string, route: string, sessionId: string): string {
    return createHmac('sha256', this.key)
      .update(JSON.stringify(['session', deviceId, route, sessionId]))
      .digest('hex')
      .slice(0, 32)
  }
  private getSlots(sub: Subscription): Record<string, Slot> {
    const slots: Record<string, Slot> = {}
    if (sub.active) {
      for (const [ticket, slot] of Object.entries(sub.active)) {
        slots[ticket] = { ...(slot.update ? { update: slot.update } : {}), ...(slot.session ? { session: slot.session } : {}) }
      }
    }
    if (sub.current && !(sub.current in slots)) {
      slots[sub.current] = sub.update ? { update: sub.update } : {}
    }
    return slots
  }
  private setSlots(sub: Subscription, slots: Record<string, Slot>): void {
    delete sub.current
    delete sub.update
    if (Object.keys(slots).length > 0) sub.active = slots
    else delete sub.active
  }
  private visible(deviceId: string, all: PendingPush[]) {
    const access = this.options.active(deviceId)
    return access
      ? all.filter(
          item =>
            access.scopes.includes(item.scope)
            && (access.private || !this.isPrivate(item))
            // A driver's detail may still show the request after the Host kept the decision receipt.
            && (item.kind !== 'approval' || !this.options.settledApproval(item.id)),
        )
      : []
  }
  private visibleSettlement(deviceId: string, item: SettlementPush): boolean {
    const access = this.options.active(deviceId)
    if (!access) return false
    const priv = item.private || this.options.privateNow?.(item.sessionId) === true
    return access.scopes.includes(item.scope) && (access.private || !priv)
  }
  private wantsSettlement(sub: Subscription, kind: 'completed' | 'failed'): boolean {
    if (kind === 'completed') return sub.completions === true
    return sub.failures !== undefined ? sub.failures : sub.completions === true
  }
  private badgeCount(
    deviceId: string,
    sub: Subscription,
    visiblePendingCount: number,
    feed?: { items: SettlementPush[] },
    newCompletedSessionId?: string,
  ): number {
    const badgeMode = sub.badgeMode ?? 'all'
    if (badgeMode === 'off') return 0
    let problems = 0
    const completedSessions = new Set<string>()
    if (feed) {
      for (const item of feed.items) {
        if (item.active === false || item.opened === true || !this.visibleSettlement(deviceId, item)) continue
        if (item.kind === 'failed') problems += 1
        else if (item.kind === 'completed' && badgeMode === 'all') completedSessions.add(item.sessionId)
      }
    }
    if (badgeMode === 'all') {
      if (!feed) {
        const now = Date.now()
        for (const entry of sub.settledTickets ?? []) {
          if (entry.kind !== 'completed' || now - entry.at > SETTLED_TICKET_TTL_MS) continue
          completedSessions.add(entry.sessionId)
        }
      }
      if (newCompletedSessionId) completedSessions.add(newCompletedSessionId)
    }
    return Math.min(999, visiblePendingCount + problems + completedSessions.size)
  }
  private isPrivate(item: PendingPush): boolean {
    return item.private || this.options.privateNow?.(item.sessionId) === true
  }
  private persist(): Promise<void> {
    const snapshot = structuredClone(this.entries)
    const next = this.serial.then(() => this.save(snapshot))
    this.serial = next.catch(() => {})
    return next
  }
  async change(deviceId: string, input: z.infer<typeof pushChange>, authorize: () => void): Promise<void> {
    authorize()
    if ('disabled' in input) {
      await this.remove(deviceId)
      return
    }
    if (this.changing.has(deviceId)) throw new AppError(409, 'push-busy', '正在更新这台设备的通知登记，请重试。')
    if (!this.options.active(deviceId)) throw refused()
    const old = this.entries[deviceId]
    if ('update' in input) {
      if (!old || old.route !== input.route) throw refused()
      const slots = this.getSlots(old)
      if (!(input.ticket in slots)) throw refused()
      const next: Subscription = structuredClone(old)
      slots[input.ticket] = { ...slots[input.ticket], update: input.update }
      this.setSlots(next, slots)
      this.entries[deviceId] = next
    } else {
      if (Object.values(this.entries).some(entry => entry !== old && (entry.route === input.route || entry.token === input.token)))
        throw refused()
      const same = old?.route === input.route
      if (old && (!same || old.previewKey !== input.previewKey)) this.sending.get(deviceId)?.abort.abort()
      const preservedSlots = same && old ? this.getSlots(old) : {}
      const tracksSettlements = Boolean(input.completions || input.failures || (input.badgeMode ?? 'all') !== 'off')
      const currentFeed = tracksSettlements ? this.options.settlements?.() : undefined
      const initialWatermark =
        same && old?.settlementWatermark !== undefined
          ? old.settlementWatermark
          : tracksSettlements
            ? (currentFeed?.sequence ?? 0)
            : undefined
      const initialInstanceId = same && old?.settlementInstanceId !== undefined ? old.settlementInstanceId : currentFeed?.instanceId
      // An older phone re-enabling on the same route keeps the environment its tokens were found to work in.
      const environment = input.environment ?? (same ? old?.environment : undefined)
      const next: Subscription = {
        ...input,
        ...(environment ? { environment } : {}),
        ...(same && old?.settledTickets?.length ? { settledTickets: old.settledTickets } : {}),
        ...(same && old?.deliveredSettlementIds?.length ? { deliveredSettlementIds: old.deliveredSettlementIds } : {}),
        ...(same && input.withdraw && old?.dismiss?.length ? { dismiss: old.dismiss } : {}),
        ...(initialWatermark !== undefined ? { settlementWatermark: initialWatermark } : {}),
        ...(initialInstanceId ? { settlementInstanceId: initialInstanceId } : {}),
        ...(same && old?.lastPushedBadge !== undefined ? { lastPushedBadge: old.lastPushedBadge } : {}),
      }
      this.setSlots(next, preservedSlots)
      this.entries[deviceId] = next
      const oldBadgeMode = same ? (old?.badgeMode ?? 'all') : 'all'
      const nextBadgeMode = input.badgeMode ?? 'all'
      if (same && nextBadgeMode !== 'off' && nextBadgeMode !== oldBadgeMode && (nextBadgeMode === 'all' || oldBadgeMode === 'off')) {
        this.badgeSyncRequested.add(deviceId)
      }
    }
    const next = this.entries[deviceId]
    this.changing.add(deviceId)
    try {
      await this.persist()
      authorize()
      if (this.entries[deviceId] !== next) throw refused()
    } catch (error) {
      if (this.entries[deviceId] === next) {
        if (old) this.entries[deviceId] = old
        else delete this.entries[deviceId]
        await this.persist().catch(() => {})
      }
      throw error
    } finally {
      this.changing.delete(deviceId)
    }
    this.schedule()
  }
  /**
   * Window-exempt token rotation and local notification preference sync for an already-subscribed phone: updates
   * APNs tokens and alert/badge preferences only when the route matches, never enabling, disabling, or altering preview keys.
   */
  async refreshToken(deviceId: string, input: z.infer<typeof tokenRefresh>, authorize: () => void): Promise<void> {
    authorize()
    if (this.changing.has(deviceId)) throw new AppError(409, 'push-busy', '正在更新这台设备的通知登记，请重试。')
    if (!this.options.active(deviceId)) throw refused()
    const old = this.entries[deviceId]
    if (!old || old.route !== input.route) throw refused()
    if (Object.values(this.entries).some(entry => entry !== old && entry.token === input.token)) throw refused()
    const nextStart = input.start ?? old.start
    const environment = input.environment ?? old.environment
    const completions = input.completions ?? old.completions
    const failures = input.failures ?? old.failures
    const badgeMode = input.badgeMode ?? old.badgeMode
    const withdraw = input.withdraw ?? old.withdraw
    if (
      old.token === input.token
      && old.start === nextStart
      && old.environment === environment
      && old.completions === completions
      && old.failures === failures
      && old.badgeMode === badgeMode
      && old.withdraw === withdraw
    )
      return
    const tracksSettlements = Boolean(completions || failures || (badgeMode ?? 'all') !== 'off')
    const currentFeed = tracksSettlements && old.settlementWatermark === undefined ? this.options.settlements?.() : undefined
    const next: Subscription = {
      ...structuredClone(old),
      token: input.token,
      ...(nextStart ? { start: nextStart } : {}),
      ...(environment ? { environment } : {}),
      ...(completions !== undefined ? { completions } : {}),
      ...(failures !== undefined ? { failures } : {}),
      ...(badgeMode !== undefined ? { badgeMode } : {}),
      ...(withdraw ? { withdraw } : {}),
      ...(old.settlementWatermark === undefined && currentFeed ? { settlementWatermark: currentFeed.sequence } : {}),
      ...(old.settlementInstanceId === undefined && currentFeed?.instanceId ? { settlementInstanceId: currentFeed.instanceId } : {}),
    }
    const oldBadgeMode = old.badgeMode ?? 'all'
    const nextBadgeMode = badgeMode ?? 'all'
    const widenedBadge = nextBadgeMode !== 'off' && nextBadgeMode !== oldBadgeMode && (nextBadgeMode === 'all' || oldBadgeMode === 'off')
    this.entries[deviceId] = next
    this.changing.add(deviceId)
    try {
      await this.persist()
      authorize()
      if (this.entries[deviceId] !== next) throw refused()
    } catch (error) {
      if (this.entries[deviceId] === next) {
        this.entries[deviceId] = old
        await this.persist().catch(() => {})
      }
      throw error
    } finally {
      this.changing.delete(deviceId)
    }
    if (widenedBadge) this.badgeSyncRequested.add(deviceId)
    this.schedule()
  }
  /** Whether this phone has a subscription: it turned on 这台电脑的锁屏提醒 and has not turned it off or been removed. */
  subscribed(deviceId: string): boolean {
    return Object.hasOwn(this.entries, deviceId)
  }
  health(deviceId?: string): {
    subscribedDevices: number
    deviceSubscribed?: boolean
    lastSentAt?: string
    lastStatus?: 'ok' | 'error'
    lastError?: string
  } {
    return {
      subscribedDevices: Object.keys(this.entries).length,
      ...(deviceId ? { deviceSubscribed: this.subscribed(deviceId) } : {}),
      ...(this.lastSentAt ? { lastSentAt: this.lastSentAt } : {}),
      ...(this.lastStatus ? { lastStatus: this.lastStatus } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    }
  }
  private noteDelivery(outcome: 'accepted' | 'invalid' | 'retry'): void {
    this.lastSentAt = new Date().toISOString()
    if (outcome === 'accepted') {
      this.lastStatus = 'ok'
      delete this.lastError
    } else {
      this.lastStatus = 'error'
      this.lastError = outcome === 'invalid' ? 'invalid-token' : 'delivery-retry'
    }
  }
  /** Sends a test APNs alert to one already-subscribed device to verify end-to-end reachability. */
  async sendTest(deviceId: string): Promise<{ ok: boolean; delivery: 'accepted' | 'invalid' | 'retry' }> {
    if (this.closed) throw refused()
    const sub = this.entries[deviceId]
    if (!sub || !this.options.active(deviceId))
      throw new AppError(404, 'push-device-unsubscribed', '这台设备尚未启用锁屏推送，请先在手机设置中开启。')
    if (this.options.ready?.() === false) throw refused()
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 10_000)
    timer.unref()
    try {
      const outcome = await this.deliver(
        deviceId,
        sub,
        {
          kind: 'alert',
          token: sub.token,
          route: sub.route,
          ticket: randomBytes(16).toString('hex'),
          attention: 'completed',
        },
        abort.signal,
      )
      if (this.entries[deviceId] === sub && sub.environment) await this.persist().catch(() => {})
      this.noteDelivery(outcome)
      return { ok: outcome === 'accepted', delivery: outcome }
    } finally {
      clearTimeout(timer)
    }
  }
  /**
   * Sends to the phone's own APNs environment. A phone that never said which is tried in the default one first and, on
   * an invalid-token answer, in the other once before that answer counts; the one that works is kept (`environment`).
   */
  private async deliver(_deviceId: string, sub: Subscription, message: AppleMessage, signal: AbortSignal): Promise<AppleDelivery> {
    if (sub.environment) return this.send({ ...message, environment: sub.environment }, signal)
    const first = this.options.defaultEnvironment?.() ?? this.send.environment ?? 'production'
    const outcome = await this.send({ ...message, environment: first }, signal)
    if (outcome === 'accepted' && !signal.aborted) sub.environment = first
    if (outcome !== 'invalid' || signal.aborted) return outcome
    const other: PushEnvironment = first === 'production' ? 'sandbox' : 'production'
    const second = await this.send({ ...message, environment: other }, signal)
    if (second === 'accepted' && !signal.aborted) sub.environment = other
    return second
  }
  /** Tests every subscribed phone this Host may still push to (at most 8): `ok` when one of them accepted. */
  async sendTestAll(): Promise<{ ok: boolean; delivery: AppleDelivery; devices: number }> {
    const ids = Object.keys(this.entries)
      .filter(id => this.options.active(id))
      .slice(0, MAX_ACTIVE_SLOTS)
    if (!ids.length) throw new AppError(404, 'push-device-unsubscribed', '还没有手机开启这台电脑的锁屏提醒。')
    const results = await Promise.all(ids.map(id => this.sendTest(id).catch(() => ({ ok: false, delivery: 'retry' as const }))))
    const delivery = results.find(result => result.ok)?.delivery ?? results[0]!.delivery
    return { ok: results.some(result => result.ok), delivery, devices: ids.length }
  }
  async remove(deviceId: string) {
    this.sending.get(deviceId)?.abort.abort()
    delete this.entries[deviceId]
    this.delayedUntil.delete(deviceId)
    this.dismissedAt.delete(deviceId)
    this.dismissTries.delete(deviceId)
    this.badgeSyncRequested.delete(deviceId)
    await this.persist()
  }
  async resolve(deviceId: string, hint: z.infer<typeof lookup>, authorize: () => void): Promise<ResolvedPushTarget | undefined> {
    authorize()
    const sub = this.entries[deviceId]
    if (sub?.route !== hint.route || !this.options.active(deviceId)) return undefined
    const all = itemsOf(await this.options.pending())
    authorize()
    if (this.entries[deviceId] !== sub || this.changing.has(deviceId)) return undefined
    const decision = this.visible(deviceId, all).find(item => this.ticket(deviceId, sub.route, item) === hint.ticket)
    if (decision) return decision
    const settled = sub.settledTickets?.find(entry => entry.ticket === hint.ticket && Date.now() - entry.at <= SETTLED_TICKET_TTL_MS)
    if (!settled) return undefined
    const access = this.options.active(deviceId)
    const priv = this.options.privateNow?.(settled.sessionId) === true
    if (!access || !access.scopes.includes('view') || (!access.private && priv)) return undefined
    return {
      sessionId: settled.sessionId,
      id: settled.id,
      kind: settled.kind,
      private: priv,
      scope: 'view',
    }
  }
  /** Withdraws an in-flight send whose phone, decision, or settlement is no longer eligible, without planning another pass. */
  sweep() {
    for (const [id, flight] of this.sending) {
      const settlementInvalid =
        flight.settlement !== undefined
        && (!this.visibleSettlement(id, flight.settlement)
          || (flight.publicPreview && (flight.settlement.private || this.options.privateNow?.(flight.settlement.sessionId) === true)))
      if (
        !this.options.active(id)
        || (flight.item && (!this.visible(id, [flight.item]).length || (flight.publicPreview && this.isPrivate(flight.item))))
        || settlementInvalid
      )
        flight.abort.abort()
    }
  }
  schedule() {
    this.sweep()
    if (this.closed || !Object.keys(this.entries).length) return
    if (this.running) {
      this.again = true
      return
    }
    if (this.soon) return
    this.soon = true
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.soon = false
      this.timer = undefined
      void this.flush()
    }, 350)
    this.timer.unref()
  }
  async flush() {
    if (this.running || this.closed) return
    clearTimeout(this.timer)
    this.soon = false
    this.running = true
    let waitMs: number | undefined
    try {
      // Without a usable way to Apple, subscriptions stay and nothing is sent or withdrawn until one appears.
      if (this.options.ready?.() !== false) {
        // Every phone is served in turn; one that sent something gets another turn in the same pass, so a backlog
        // goes out in order without waiting for a pass per item. Each round reads the decisions again.
        let serving = Object.keys(this.entries)
        for (let round = 0; round < MAX_ROUNDS && serving.length && !this.closed; round++) {
          const pending = await this.options.pending()
          const all = itemsOf(pending)
          const partial = Array.isArray(pending) ? undefined : pending
          const again: string[] = []
          for (const id of serving) {
            if (this.closed) break
            const sub = this.entries[id]
            if (!sub) continue
            const result = await this.step(id, sub, all, partial)
            if (result === 'sent') again.push(id)
            else if (typeof result === 'number') waitMs = Math.min(waitMs ?? result, result)
          }
          serving = again
          if (round === MAX_ROUNDS - 1 && again.length) this.again = true
        }
      }
      this.failed = 0
    } catch {
      this.failed = Math.min(this.failed + 1, 4)
    } finally {
      this.running = false
      if (!this.closed && Object.keys(this.entries).length) {
        const idle = 30_000 * (1 + this.failed)
        this.timer = setTimeout(
          () => {
            this.soon = false
            this.timer = undefined
            void this.flush()
          },
          this.again ? 350 : Math.max(350, Math.min(idle, waitMs ?? idle)),
        )
        this.timer.unref()
      }
      this.again = false
    }
  }
  /**
   * One thing for one phone: end a Live Activity, alert a decision, alert a settlement, or (when nothing else is due)
   * withdraw alerts that are over. `sent` when it may have more to do now; a number is when a withdraw push may go.
   */
  private async step(
    id: string,
    sub: Subscription,
    all: PendingPush[],
    partial: PartialPending | undefined,
  ): Promise<'sent' | 'idle' | number> {
    if (this.changing.has(id) || !this.options.active(id) || this.entries[id] !== sub || (this.delayedUntil.get(id) ?? 0) > Date.now())
      return 'idle'
    const slots = this.getSlots(sub)
    const visible = this.visible(id, all)
    const visibleByTicket = new Map(visible.map(item => [this.ticket(id, sub.route, item), item]))
    // From a partial list, a notification is over only where the list speaks for its session.
    let tags: Set<string> | undefined
    const over = (ticket: string, slot: Slot): boolean => {
      if (visibleByTicket.has(ticket)) return false
      if (!partial) return true
      if (!slot.session) return false
      tags ??= new Set([...(partial.held ?? partial.present)].map(sessionId => this.sessionTag(id, sub.route, sessionId)))
      return partial.held ? !tags.has(slot.session) : tags.has(slot.session)
    }
    const knownEnvironment = sub.environment
    const learned = () => sub.environment !== knownEnvironment

    let dirty = sub.current !== undefined || sub.update !== undefined
    for (const [ticket, slot] of Object.entries(slots)) {
      if (!slot.update && over(ticket, slot)) {
        delete slots[ticket]
        // The phone may still show the alert for a decision someone settled elsewhere.
        this.queueDismiss(sub, ticket)
        dirty = true
      }
    }

    // 1. End any settled Live Activity that registered an `update` token.
    const endingEntry = Object.entries(slots).find(([ticket, slot]) => Boolean(slot.update) && over(ticket, slot))
    if (endingEntry) {
      const [endingTicket, endingSlot] = endingEntry
      const abort = new AbortController()
      this.sending.set(id, { abort, publicPreview: false })
      try {
        const outcome = await this.deliver(
          id,
          sub,
          {
            kind: 'end',
            token: endingSlot.update!,
            route: sub.route,
            ticket: endingTicket,
            attention: 'approval',
          },
          abort.signal,
        )
        if (abort.signal.aborted || this.entries[id] !== sub) return 'idle'
        this.noteDelivery(outcome)
        if (outcome === 'retry') {
          this.delayedUntil.set(id, Date.now() + 30_000)
          if (dirty || learned()) await this.saveSlots(sub, slots)
          return 'idle'
        }
        delete slots[endingTicket]
        await this.saveSlots(sub, slots)
      } finally {
        this.sending.delete(id)
      }
      return 'sent'
    }

    // 2. Start / alert the next unpushed decision (`approval` or `question`) up to MAX_ACTIVE_SLOTS concurrent tickets.
    const currentFeed = this.options.settlements?.()
    const candidate =
      Object.keys(slots).length < MAX_ACTIVE_SLOTS ? visible.find(item => !(this.ticket(id, sub.route, item) in slots)) : undefined
    if (candidate) {
      const ticket = this.ticket(id, sub.route, candidate)
      const token = sub.start || sub.token
      const kind = sub.start ? 'start' : 'alert'
      const isPriv = this.isPrivate(candidate)
      const publicApproval = kind === 'start' && candidate.kind === 'approval' && !isPriv ? candidate : undefined
      const preview = publicApproval?.approvalPreview
      const session =
        sub.previewKey && publicApproval?.sessionPreview
          ? sealSessionPreview(sub.previewKey, sub.route, ticket, publicApproval.sessionPreview)
          : undefined
      const alertSession =
        kind === 'alert' && !isPriv && sub.previewKey && candidate.sessionPreview?.title
          ? sealAlertSession(sub.previewKey, sub.route, ticket, {
              title: candidate.sessionPreview.title,
              excerpt: candidate.excerpt,
            })
          : undefined
      const safeDetail = !isPriv ? candidate.detail : undefined
      const badge = kind === 'alert' ? this.badgeCount(id, sub, visible.length, currentFeed) : undefined
      const abort = new AbortController()
      this.sending.set(id, {
        abort,
        item: candidate,
        publicPreview: !!(preview || session || alertSession || safeDetail),
      })
      try {
        const outcome = await this.deliver(
          id,
          sub,
          {
            kind,
            token,
            route: sub.route,
            ticket,
            attention: candidate.kind,
            ...(safeDetail ? { detail: safeDetail } : {}),
            ...(badge !== undefined ? { badge } : {}),
            approvalPreview: preview,
            approvalSession: session,
            ...(alertSession ? { alertSession } : {}),
          },
          abort.signal,
        )
        if (abort.signal.aborted || this.entries[id] !== sub) return 'idle'
        this.noteDelivery(outcome)
        if (outcome === 'retry') {
          this.delayedUntil.set(id, Date.now() + 30_000)
          if (dirty || learned()) await this.saveSlots(sub, slots)
          return 'idle'
        }
        if (outcome === 'accepted') {
          slots[ticket] = { session: this.sessionTag(id, sub.route, candidate.sessionId) }
          this.setSlots(sub, slots)
          if (badge !== undefined) sub.lastPushedBadge = badge
        } else if (sub.start) {
          delete sub.start
          this.setSlots(sub, slots)
        } else {
          delete this.entries[id]
        }
        await this.persist()
      } finally {
        this.sending.delete(id)
      }
      return this.entries[id] === sub ? 'sent' : 'idle'
    }

    // 3. Prune expired settled tickets, queue withdraws for opened settlements, and deliver new `Session Ready`/failure alerts.
    if (currentFeed && sub.settledTickets?.length) {
      const now = Date.now()
      if (sub.settledTickets.some(entry => now - entry.at > SETTLED_TICKET_TTL_MS)) {
        sub.settledTickets = sub.settledTickets.filter(entry => now - entry.at <= SETTLED_TICKET_TTL_MS)
        dirty = true
      }
      if (sub.withdraw && sub.settledTickets.length) {
        const opened = new Set(currentFeed.items.filter(item => item.active === false || item.opened === true).map(item => item.eventId))
        for (const entry of sub.settledTickets) {
          if (entry.withdrawn || !opened.has(entry.id)) continue
          entry.withdrawn = true
          this.queueDismiss(sub, entry.ticket)
          dirty = true
        }
      }
    }
    const badgeMode = sub.badgeMode ?? 'all'
    const tracksSettlements = Boolean(sub.completions || sub.failures || badgeMode !== 'off')
    if (tracksSettlements && currentFeed) {
      const feed = currentFeed
      if (sub.settlementWatermark === undefined) {
        sub.settlementWatermark = feed.sequence
        if (feed.instanceId) sub.settlementInstanceId = feed.instanceId
        await this.saveSlots(sub, slots)
        return 'idle'
      }
      // A Host restart starts the feed again from 0 under a new instance: count from 0 again and rely on the delivered
      // event IDs, so the first settlements after a restart (a run the restart interrupted, too) are never swallowed.
      const instanceChanged = Boolean(feed.instanceId && sub.settlementInstanceId && feed.instanceId !== sub.settlementInstanceId)
      if (feed.instanceId && sub.settlementInstanceId !== feed.instanceId) {
        sub.settlementInstanceId = feed.instanceId
        dirty = true
      }
      if (instanceChanged || feed.sequence < sub.settlementWatermark) {
        sub.settlementWatermark = 0
        dirty = true
      }
      const deliveredIds = new Set<string>([...(sub.deliveredSettlementIds ?? []), ...(sub.settledTickets ?? []).map(entry => entry.id)])
      let watermark = sub.settlementWatermark
      let nextSettlement: SettlementPush | undefined
      for (const item of feed.items) {
        if (item.seq <= watermark) continue
        if (item.active !== false && item.opened !== true && !deliveredIds.has(item.eventId) && this.visibleSettlement(id, item)) {
          if (this.wantsSettlement(sub, item.kind)) {
            nextSettlement = item
            break
          }
          if ((item.kind === 'failed' && badgeMode !== 'off') || (item.kind === 'completed' && badgeMode === 'all')) {
            this.badgeSyncRequested.add(id)
          }
        }
        watermark = item.seq
        dirty = true
      }
      if (nextSettlement) {
        const ticket = this.ticket(id, sub.route, {
          sessionId: nextSettlement.sessionId,
          kind: nextSettlement.kind,
          id: nextSettlement.eventId,
        })
        const isPriv = nextSettlement.private || this.options.privateNow?.(nextSettlement.sessionId) === true
        const safeDetail = !isPriv ? nextSettlement.detail : undefined
        const cleanedExcerpt =
          !isPriv && nextSettlement.excerpt ? cleanNotificationExcerpt(redactKnownSecrets(nextSettlement.excerpt), 120) : ''
        const alertExcerpt = cleanedExcerpt
          ? nextSettlement.kind === 'failed'
            ? `${closedAlertTitle('failed', safeDetail)}：${cleanedExcerpt}`
            : cleanedExcerpt
          : undefined
        const alertSession =
          !isPriv && sub.previewKey && nextSettlement.sessionTitle
            ? sealAlertSession(sub.previewKey, sub.route, ticket, {
                title: nextSettlement.sessionTitle,
                excerpt: alertExcerpt,
              })
            : undefined
        const badge = this.badgeCount(
          id,
          sub,
          visible.length,
          feed,
          nextSettlement.kind === 'completed' ? nextSettlement.sessionId : undefined,
        )
        const abort = new AbortController()
        this.sending.set(id, {
          abort,
          settlement: nextSettlement,
          publicPreview: Boolean(safeDetail || alertSession),
        })
        try {
          const outcome = await this.deliver(
            id,
            sub,
            {
              kind: 'alert',
              token: sub.token,
              route: sub.route,
              ticket,
              attention: nextSettlement.kind,
              ...(safeDetail ? { detail: safeDetail } : {}),
              badge,
              ...(alertSession ? { alertSession } : {}),
            },
            abort.signal,
          )
          if (abort.signal.aborted || this.entries[id] !== sub) return 'idle'
          this.noteDelivery(outcome)
          if (outcome === 'retry') {
            this.delayedUntil.set(id, Date.now() + 30_000)
            if (dirty || learned()) await this.saveSlots(sub, slots)
            return 'idle'
          }
          if (outcome === 'accepted') {
            sub.settlementWatermark = nextSettlement.seq
            sub.lastPushedBadge = badge
            sub.deliveredSettlementIds = [
              ...(sub.deliveredSettlementIds ?? []).filter(entry => entry !== nextSettlement.eventId),
              nextSettlement.eventId,
            ].slice(-64)
            sub.settledTickets = [
              ...(sub.settledTickets ?? []).filter(entry => entry.ticket !== ticket),
              {
                ticket,
                sessionId: nextSettlement.sessionId,
                id: nextSettlement.eventId,
                kind: nextSettlement.kind,
                at: Date.now(),
              },
            ].slice(-16)
            this.setSlots(sub, slots)
          } else {
            delete this.entries[id]
          }
          await this.persist()
        } finally {
          this.sending.delete(id)
        }
        return this.entries[id] === sub ? 'sent' : 'idle'
      }
      if (sub.settlementWatermark !== watermark) {
        sub.settlementWatermark = watermark
        dirty = true
      }
    }

    // 4. Nothing else is due: one background push names the delivered alerts that are over, with the badge now.
    let wait: number | undefined
    if (sub.withdraw && sub.dismiss?.length) {
      const readyAt = (this.dismissedAt.get(id) ?? 0) + DISMISS_INTERVAL_MS
      if (readyAt > Date.now()) wait = readyAt - Date.now()
      else {
        const tickets = sub.dismiss.slice(0, DISMISS_LIMIT)
        const badge = sub.badgeMode === 'off' ? undefined : this.badgeCount(id, sub, visible.length, currentFeed)
        const abort = new AbortController()
        this.sending.set(id, { abort, publicPreview: false })
        this.dismissedAt.set(id, Date.now())
        try {
          const outcome = await this.deliver(
            id,
            sub,
            {
              kind: 'dismiss',
              token: sub.token,
              route: sub.route,
              ticket: tickets[0]!,
              attention: 'approval',
              dismiss: tickets,
              ...(badge !== undefined ? { badge } : {}),
            },
            abort.signal,
          )
          if (abort.signal.aborted || this.entries[id] !== sub) return 'idle'
          // Fire and forget: a refusal (an old relay, a stale token) drops them; a retry is bounded.
          const tries = (this.dismissTries.get(id) ?? 0) + 1
          if (outcome !== 'retry' || tries >= DISMISS_ATTEMPTS) {
            this.dismissTries.delete(id)
            sub.dismiss = sub.dismiss.filter(ticket => !tickets.includes(ticket))
            if (!sub.dismiss.length) delete sub.dismiss
            dirty = true
          } else this.dismissTries.set(id, tries)
          // The withdraw carried the badge: the badge push below has nothing left to lower.
          if (outcome === 'accepted' && badge !== undefined && !partial) sub.lastPushedBadge = badge
          if (sub.dismiss?.length) wait = DISMISS_INTERVAL_MS
        } finally {
          this.sending.delete(id)
        }
      }
    }

    // 5. Reconcile the icon badge via a silent alert push whenever no withdraw is pending:
    //    - Lower when decisions or settlements resolved elsewhere (or badges were turned off), only on a complete list.
    //    - Raise when active Live Activity decisions (which cannot carry `aps.badge`), silenced-alert settlements, or
    //      widened badge preferences leave the phone's badge below the true count.
    if (!sub.dismiss?.length) {
      const currentBadge = this.badgeCount(id, sub, visible.length, currentFeed)
      const lowered = !partial && sub.lastPushedBadge !== undefined && currentBadge < sub.lastPushedBadge
      const raised =
        badgeMode !== 'off'
        && currentBadge > (sub.lastPushedBadge ?? 0)
        && (Object.keys(slots).length > 0 || this.badgeSyncRequested.has(id))
      if (lowered || raised) {
        const ticket = this.ticket(id, sub.route, {
          sessionId: 'badge-sync',
          kind: 'completed',
          id: `badge:${currentBadge}`,
        })
        const abort = new AbortController()
        this.sending.set(id, { abort, publicPreview: false })
        try {
          const outcome = await this.deliver(
            id,
            sub,
            {
              kind: 'badge',
              token: sub.token,
              route: sub.route,
              ticket,
              attention: 'completed',
              badge: currentBadge,
            },
            abort.signal,
          )
          if (abort.signal.aborted || this.entries[id] !== sub) return 'idle'
          if (outcome === 'retry') {
            this.delayedUntil.set(id, Date.now() + 30_000)
            if (dirty || learned()) await this.saveSlots(sub, slots)
            return 'idle'
          }
          // Refused (a relay that cannot carry it, a stale token): given up for this count. The next alert tells a dead token.
          sub.lastPushedBadge = currentBadge
          this.badgeSyncRequested.delete(id)
          await this.saveSlots(sub, slots)
        } finally {
          this.sending.delete(id)
        }
        return wait ?? 'idle'
      }
      this.badgeSyncRequested.delete(id)
    }

    if (dirty || learned()) await this.saveSlots(sub, slots)
    return wait ?? 'idle'
  }
  private async saveSlots(sub: Subscription, slots: Record<string, Slot>): Promise<void> {
    this.setSlots(sub, slots)
    await this.persist()
  }
  /** Queues a withdraw for a delivered alert, for a phone that handles them. Bounded: the oldest is dropped first. */
  private queueDismiss(sub: Subscription, ticket: string): boolean {
    if (!sub.withdraw) return false
    if (sub.dismiss?.includes(ticket)) return false
    sub.dismiss = [...(sub.dismiss ?? []), ticket].slice(-32)
    return true
  }
  close() {
    this.closed = true
    clearTimeout(this.timer)
    for (const flight of this.sending.values()) flight.abort.abort()
    this.send.close?.()
    return this.serial
  }
}
