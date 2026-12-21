import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { escapeSecurityText } from '@latch-code/protocol'
import type { Approval, DeviceScope, ToolKind } from '@latch-code/protocol'
import { redactKnownSecrets, writeFileAtomic } from '@latch-code/core/node-kit'
import {
  appleSender,
  approvalAgent,
  approvalCommand,
  approvalManifest,
  approvalTargetLimit,
  pushRoute,
  pushTicket,
  pushToken,
  readPushFile,
  type AlertDetail,
  type AppleSend,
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
})
const activity = z.strictObject({ route: pushRoute, ticket: pushTicket, update: pushToken })
const tokenRefresh = z.strictObject({ route: pushRoute, token: pushToken, start: pushToken.optional() })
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
})
const records = z.record(z.string().min(1).max(256), saved)
type Subscription = z.infer<typeof saved>
const MAX_ACTIVE_SLOTS = 8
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
  settlements?(): { instanceId?: string; sequence: number; items: SettlementPush[] }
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

/**
 * Seals a non-private session title (and optional project label) for on-device decryption by the iOS Notification
 * Service Extension. Bound with domain-separated AAD to one route and ticket; never called for private sessions.
 */
function sealAlertSession(
  key: string,
  route: string,
  ticket: string,
  preview: { title: string; project?: string | undefined },
): string | undefined {
  const title = Array.from(escapeSecurityText(redactKnownSecrets(preview.title)))
    .slice(0, 96)
    .join('')
    .trim()
  if (!title) return undefined
  const project = preview.project
    ? Array.from(escapeSecurityText(redactKnownSecrets(preview.project)))
        .slice(0, 60)
        .join('')
        .trim() || undefined
    : undefined
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), nonce)
  cipher.setAAD(Buffer.from(`latch-ios-alert-session:v1\n${route}\n${ticket}`))
  const sealed = Buffer.concat([cipher.update(JSON.stringify(project ? { title, project } : { title })), cipher.final()])
  const encoded = Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString('base64')
  return encoded.length <= 768 ? encoded : undefined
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

  static async open(dir: string, options: PushOptions, connectApple?: Parameters<typeof appleSender>[1]): Promise<NativePush | undefined> {
    const send = await appleSender(dir, connectApple)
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
    if (sub.badgeMode === 'off') return 0
    let problems = 0
    const activeCompletedEventIds = feed ? new Set<string>() : undefined
    if (feed) {
      for (const item of feed.items) {
        if (item.active === false || item.opened === true || !this.visibleSettlement(deviceId, item)) continue
        if (item.kind === 'failed') problems += 1
        else if (item.kind === 'completed') activeCompletedEventIds!.add(item.eventId)
      }
    }
    let completed = 0
    if (sub.badgeMode === 'all') {
      const now = Date.now()
      const sessions = new Set<string>()
      for (const entry of sub.settledTickets ?? []) {
        if (entry.kind !== 'completed' || now - entry.at > SETTLED_TICKET_TTL_MS) continue
        if (activeCompletedEventIds && !activeCompletedEventIds.has(entry.id)) continue
        sessions.add(entry.sessionId)
      }
      if (newCompletedSessionId) sessions.add(newCompletedSessionId)
      completed = sessions.size
    }
    return Math.min(999, visiblePendingCount + problems + completed)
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
      const wantsAnySettlement = Boolean(input.completions || input.failures)
      const currentFeed = wantsAnySettlement ? this.options.settlements?.() : undefined
      const initialWatermark =
        same && old?.settlementWatermark !== undefined
          ? old.settlementWatermark
          : wantsAnySettlement
            ? (currentFeed?.sequence ?? 0)
            : undefined
      const initialInstanceId = same && old?.settlementInstanceId !== undefined ? old.settlementInstanceId : currentFeed?.instanceId
      const next: Subscription = {
        ...input,
        ...(same && old?.settledTickets?.length ? { settledTickets: old.settledTickets } : {}),
        ...(same && old?.deliveredSettlementIds?.length ? { deliveredSettlementIds: old.deliveredSettlementIds } : {}),
        ...(initialWatermark !== undefined ? { settlementWatermark: initialWatermark } : {}),
        ...(initialInstanceId ? { settlementInstanceId: initialInstanceId } : {}),
        ...(same && old?.lastPushedBadge !== undefined ? { lastPushedBadge: old.lastPushedBadge } : {}),
      }
      this.setSlots(next, preservedSlots)
      this.entries[deviceId] = next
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
   * Window-exempt token rotation for an already-subscribed phone: updates only the APNs device/start tokens when the
   * route matches, never enabling, disabling, or altering preview keys or notification preferences.
   */
  async refreshToken(deviceId: string, input: z.infer<typeof tokenRefresh>, authorize: () => void): Promise<void> {
    authorize()
    if (this.changing.has(deviceId)) throw new AppError(409, 'push-busy', '正在更新这台设备的通知登记，请重试。')
    if (!this.options.active(deviceId)) throw refused()
    const old = this.entries[deviceId]
    if (!old || old.route !== input.route) throw refused()
    if (Object.values(this.entries).some(entry => entry !== old && entry.token === input.token)) throw refused()
    const nextStart = input.start ?? old.start
    if (old.token === input.token && old.start === nextStart) return
    const next: Subscription = {
      ...structuredClone(old),
      token: input.token,
      ...(nextStart ? { start: nextStart } : {}),
    }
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
    this.schedule()
  }
  /** Whether this phone has a subscription: it turned on 这台电脑的锁屏提醒 and has not turned it off or been removed. */
  subscribed(deviceId: string): boolean {
    return Object.hasOwn(this.entries, deviceId)
  }
  health(deviceId?: string): {
    mode: 'direct' | 'relay-bridge'
    subscribedDevices: number
    deviceSubscribed?: boolean
    lastSentAt?: string
    lastStatus?: 'ok' | 'error'
    lastError?: string
  } {
    return {
      mode: this.send.mode ?? 'direct',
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
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 10_000)
    timer.unref()
    try {
      const outcome = await this.send(
        {
          kind: 'alert',
          token: sub.token,
          route: sub.route,
          ticket: randomBytes(16).toString('hex'),
          attention: 'completed',
        },
        abort.signal,
      )
      this.noteDelivery(outcome)
      return { ok: outcome === 'accepted', delivery: outcome }
    } finally {
      clearTimeout(timer)
    }
  }
  async remove(deviceId: string) {
    this.sending.get(deviceId)?.abort.abort()
    delete this.entries[deviceId]
    this.delayedUntil.delete(deviceId)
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
    try {
      const pending = await this.options.pending()
      const all = itemsOf(pending)
      const partial = Array.isArray(pending) ? undefined : pending
      for (const [id, sub] of Object.entries(this.entries)) {
        if (this.closed) break
        if (this.changing.has(id) || !this.options.active(id) || this.entries[id] !== sub || (this.delayedUntil.get(id) ?? 0) > Date.now())
          continue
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

        let dirty = sub.current !== undefined || sub.update !== undefined
        for (const [ticket, slot] of Object.entries(slots)) {
          if (!slot.update && over(ticket, slot)) {
            delete slots[ticket]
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
            const outcome = await this.send(
              {
                kind: 'end',
                token: endingSlot.update!,
                route: sub.route,
                ticket: endingTicket,
                attention: 'approval',
              },
              abort.signal,
            )
            if (abort.signal.aborted || this.entries[id] !== sub) continue
            this.noteDelivery(outcome)
            if (outcome === 'retry') {
              this.delayedUntil.set(id, Date.now() + 30_000)
              continue
            }
            delete slots[endingTicket]
            this.setSlots(sub, slots)
            await this.persist()
            this.again = true
          } finally {
            this.sending.delete(id)
          }
          continue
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
                  project: candidate.projectName,
                })
              : undefined
          const safeDetail = !isPriv ? candidate.detail : undefined
          const safeAgent = !isPriv ? (candidate.agent ?? candidate.approvalPreview?.approvalAgent) : undefined
          const badge = kind === 'alert' ? this.badgeCount(id, sub, visible.length, currentFeed) : undefined
          const abort = new AbortController()
          this.sending.set(id, {
            abort,
            item: candidate,
            publicPreview: !!(preview || session || alertSession || safeDetail || safeAgent),
          })
          try {
            const outcome = await this.send(
              {
                kind,
                token,
                route: sub.route,
                ticket,
                attention: candidate.kind,
                ...(safeDetail ? { detail: safeDetail } : {}),
                ...(safeAgent ? { agent: safeAgent } : {}),
                ...(badge !== undefined ? { badge } : {}),
                approvalPreview: preview,
                approvalSession: session,
                ...(alertSession ? { alertSession } : {}),
              },
              abort.signal,
            )
            if (abort.signal.aborted || this.entries[id] !== sub) continue
            this.noteDelivery(outcome)
            if (outcome === 'retry') {
              this.delayedUntil.set(id, Date.now() + 30_000)
              continue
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
            this.again = true
          } finally {
            this.sending.delete(id)
          }
          continue
        }

        // 3. Deliver edge-triggered `Session Ready` and failure APNs alerts when the phone opted into `completions` or `failures`.
        const wantsAnySettlement = Boolean(sub.completions || sub.failures)
        if (wantsAnySettlement && currentFeed) {
          const feed = currentFeed
          const now = Date.now()
          if (sub.settledTickets?.some(entry => now - entry.at > SETTLED_TICKET_TTL_MS)) {
            sub.settledTickets = sub.settledTickets.filter(entry => now - entry.at <= SETTLED_TICKET_TTL_MS)
            dirty = true
          }
          if (sub.settlementWatermark === undefined) {
            sub.settlementWatermark = feed.sequence
            if (feed.instanceId) sub.settlementInstanceId = feed.instanceId
            this.setSlots(sub, slots)
            await this.persist()
            continue
          }
          // Host restart resets `HostNotificationHub.seq` to 0: track `instanceId` as well as `sequence < watermark` so
          // a burst of completions right after a restart can never exceed the old watermark and get silently skipped.
          const instanceChanged = Boolean(feed.instanceId && sub.settlementInstanceId && feed.instanceId !== sub.settlementInstanceId)
          if (feed.instanceId && sub.settlementInstanceId !== feed.instanceId) {
            sub.settlementInstanceId = feed.instanceId
            dirty = true
          }
          if (instanceChanged || feed.sequence < sub.settlementWatermark) {
            sub.settlementWatermark = 0
            dirty = true
          }
          const deliveredIds = new Set<string>([
            ...(sub.deliveredSettlementIds ?? []),
            ...(sub.settledTickets ?? []).map(entry => entry.id),
          ])
          let watermark = sub.settlementWatermark
          let nextSettlement: SettlementPush | undefined
          for (const item of feed.items) {
            if (item.seq <= watermark) continue
            if (
              item.active !== false
              && item.opened !== true
              && !deliveredIds.has(item.eventId)
              && this.wantsSettlement(sub, item.kind)
              && this.visibleSettlement(id, item)
            ) {
              nextSettlement = item
              break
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
            const safeAgent = !isPriv && nextSettlement.agent ? approvalAgent.safeParse(nextSettlement.agent).data : undefined
            const alertSession =
              !isPriv && sub.previewKey && nextSettlement.sessionTitle
                ? sealAlertSession(sub.previewKey, sub.route, ticket, {
                    title: nextSettlement.sessionTitle,
                    project: nextSettlement.projectName,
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
              publicPreview: Boolean(safeDetail || safeAgent || alertSession),
            })
            try {
              const outcome = await this.send(
                {
                  kind: 'alert',
                  token: sub.token,
                  route: sub.route,
                  ticket,
                  attention: nextSettlement.kind,
                  ...(safeDetail ? { detail: safeDetail } : {}),
                  ...(safeAgent ? { agent: safeAgent } : {}),
                  badge,
                  ...(alertSession ? { alertSession } : {}),
                },
                abort.signal,
              )
              if (abort.signal.aborted || this.entries[id] !== sub) continue
              this.noteDelivery(outcome)
              if (outcome === 'retry') {
                this.delayedUntil.set(id, Date.now() + 30_000)
                continue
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
              this.again = true
            } finally {
              this.sending.delete(id)
            }
            continue
          }
          if (sub.settlementWatermark !== watermark) {
            sub.settlementWatermark = watermark
            dirty = true
          }
        }

        // 4. Silent cross-device badge sync: when all facts are complete and a previously pushed icon badge drops
        // (e.g. an approval was decided or a session was opened on Mac, or badgeMode turned off), sync the lower badge.
        if (!partial && sub.lastPushedBadge !== undefined) {
          const currentBadge = this.badgeCount(id, sub, visible.length, currentFeed)
          if (currentBadge < sub.lastPushedBadge) {
            const ticket = this.ticket(id, sub.route, {
              sessionId: 'badge-sync',
              kind: 'completed',
              id: `badge:${currentBadge}`,
            })
            const abort = new AbortController()
            this.sending.set(id, { abort, publicPreview: false })
            try {
              const outcome = await this.send(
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
              if (abort.signal.aborted || this.entries[id] !== sub) continue
              this.noteDelivery(outcome)
              if (outcome === 'retry') {
                this.delayedUntil.set(id, Date.now() + 30_000)
                continue
              }
              if (outcome === 'accepted') {
                sub.lastPushedBadge = currentBadge
                this.setSlots(sub, slots)
              } else {
                delete this.entries[id]
              }
              await this.persist()
              this.again = true
            } finally {
              this.sending.delete(id)
            }
            continue
          }
        }

        if (dirty) {
          this.setSlots(sub, slots)
          await this.persist()
        }
      }
      this.failed = 0
    } catch {
      this.failed = Math.min(this.failed + 1, 4)
    } finally {
      this.running = false
      if (!this.closed && Object.keys(this.entries).length) {
        this.timer = setTimeout(
          () => {
            this.soon = false
            this.timer = undefined
            void this.flush()
          },
          this.again ? 350 : 30_000 * (1 + this.failed),
        )
        this.timer.unref()
      }
      this.again = false
    }
  }
  close() {
    this.closed = true
    clearTimeout(this.timer)
    for (const flight of this.sending.values()) flight.abort.abort()
    this.send.close?.()
    return this.serial
  }
}
