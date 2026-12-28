import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  AGENT_PRESETS,
  escapeSecurityText,
  type PushChannelEvents,
  type PushChannelKind,
  type PushChannelView,
  type PushHealthSummary,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { redactKnownSecrets, writeFileAtomic } from '@latch-code/core/node-kit'
import { readPushFile, type AlertDetail } from './apple-push.ts'
import { createEgressFetch, EgressDenied, type FetchLike, type LookupFunction } from './egress.ts'
import type { PartialPending, PendingPush, SettlementPush } from './native-push.ts'

const MAX_CHANNELS = 8
const MAX_DELIVERED_IDS = 64
const REQUEST_TIMEOUT_MS = 8_000
/** A delivery that fails for a reason that may pass (network, timeout, 429, 5xx) is tried this many times in all. */
const DELIVERY_ATTEMPTS = 3
const RETRY_DELAYS_MS = [2_000, 10_000] as const
const presetDisplayName = new Map(AGENT_PRESETS.map(preset => [preset.id, preset.name]))

const eventsSchema = z.strictObject({
  approval: z.boolean(),
  question: z.boolean(),
  completed: z.boolean(),
  failed: z.boolean(),
})

const channelNameSchema = z.string().trim().min(1).max(60)
const soundSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,40}$/u)
const groupSchema = z.string().trim().min(1).max(32)
const topicSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,128}$/u)

function parseHttpUrl(value: string, allowPrivate: boolean): URL | undefined {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return undefined
  }
  if (parsed.username || parsed.password) return undefined
  if (parsed.protocol === 'https:') return parsed
  if (parsed.protocol === 'http:' && allowPrivate) return parsed
  return undefined
}

const commonFields = {
  name: channelNameSchema,
  enabled: z.boolean().default(true),
  events: eventsSchema.default({ approval: true, question: true, completed: true, failed: true }),
  includeTitle: z.boolean().default(false),
  allowPrivate: z.boolean().default(false),
}

export const pushChannelCreateInput = z
  .discriminatedUnion('kind', [
    z.strictObject({
      ...commonFields,
      kind: z.literal('bark'),
      serverUrl: z.string().trim().max(512).default('https://api.day.app'),
      deviceKey: z.string().trim().min(1).max(256),
      sound: soundSchema.optional(),
      group: groupSchema.optional(),
    }),
    z.strictObject({
      ...commonFields,
      kind: z.literal('ntfy'),
      serverUrl: z.string().trim().max(512).default('https://ntfy.sh'),
      topic: topicSchema,
      authToken: z.string().trim().min(1).max(512).optional(),
    }),
    z.strictObject({
      ...commonFields,
      kind: z.literal('webhook'),
      url: z.string().trim().min(1).max(1024),
      bearerToken: z.string().trim().min(1).max(512).optional(),
    }),
  ])
  .superRefine((value, ctx) => {
    const rawUrl = value.kind === 'webhook' ? value.url : value.serverUrl
    const parsed = parseHttpUrl(rawUrl, value.allowPrivate)
    if (!parsed) {
      ctx.addIssue({
        code: 'custom',
        message: '推送地址必须使用 HTTPS（仅勾选允许内网地址时可用 HTTP），且不能包含用户名或密码。',
      })
      return
    }
    if (value.kind !== 'webhook' && (parsed.search || parsed.hash)) {
      ctx.addIssue({ code: 'custom', message: '服务器地址不能包含查询参数或片段。' })
    }
  })

export const pushChannelUpdateInput = z.strictObject({
  name: channelNameSchema.optional(),
  enabled: z.boolean().optional(),
  events: eventsSchema.optional(),
  includeTitle: z.boolean().optional(),
  allowPrivate: z.boolean().optional(),
  serverUrl: z.string().trim().max(512).optional(),
  deviceKey: z.string().trim().min(1).max(256).optional(),
  sound: soundSchema.nullable().optional(),
  group: groupSchema.nullable().optional(),
  topic: topicSchema.optional(),
  authToken: z.string().trim().min(1).max(512).nullable().optional(),
  url: z.string().trim().min(1).max(1024).optional(),
  bearerToken: z.string().trim().min(1).max(512).nullable().optional(),
})

const channelIdSchema = z.string().regex(/^pch_[A-Za-z0-9_-]{16,32}$/u)

const storedChannelSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    id: channelIdSchema,
    kind: z.literal('bark'),
    name: channelNameSchema,
    enabled: z.boolean(),
    events: eventsSchema,
    includeTitle: z.boolean(),
    allowPrivate: z.boolean(),
    serverUrl: z.string().max(512),
    deviceKey: z.string().min(1).max(256),
    sound: soundSchema.optional(),
    group: groupSchema.optional(),
  }),
  z.strictObject({
    id: channelIdSchema,
    kind: z.literal('ntfy'),
    name: channelNameSchema,
    enabled: z.boolean(),
    events: eventsSchema,
    includeTitle: z.boolean(),
    allowPrivate: z.boolean(),
    serverUrl: z.string().max(512),
    topic: topicSchema,
    authToken: z.string().min(1).max(512).optional(),
  }),
  z.strictObject({
    id: channelIdSchema,
    kind: z.literal('webhook'),
    name: channelNameSchema,
    enabled: z.boolean(),
    events: eventsSchema,
    includeTitle: z.boolean(),
    allowPrivate: z.boolean(),
    url: z.string().min(1).max(1024),
    bearerToken: z.string().min(1).max(512).optional(),
  }),
])

const storedConfigSchema = z.strictObject({
  version: z.literal(1),
  channels: z.array(storedChannelSchema).max(MAX_CHANNELS),
})

const storedStateSchema = z.strictObject({
  version: z.literal(1),
  settlementWatermark: z.int().nonnegative().optional(),
  settlementInstanceId: z.string().min(1).max(128).optional(),
  deliveredSettlementIds: z.array(z.string().min(1).max(320)).max(MAX_DELIVERED_IDS).optional(),
})

type StoredChannel = z.infer<typeof storedChannelSchema>
type StoredState = z.infer<typeof storedStateSchema>

interface ChannelRuntimeStatus {
  lastSentAt?: string
  lastStatus?: 'ok' | 'error'
  lastError?: string
  /** How many attempts the last failed delivery made before it was given up. */
  lastAttempts?: number
}
type DeliveryResult = { ok: boolean; statusCode?: number; error?: string; retriable?: boolean }

export interface PushChannelDispatcherOptions {
  pending(): Promise<PendingPush[] | PartialPending>
  settlements(): { instanceId?: string; sequence: number; items: SettlementPush[] }
  settledApproval(id: string): boolean
  privateNow?(sessionId: string): boolean
  sessionTitle?(sessionId: string): string | undefined
  fetch?: FetchLike
  lookup?: LookupFunction
}

interface PushNotice {
  attention: 'approval' | 'question' | 'completed' | 'failed'
  detail?: AlertDetail
  agent?: string
  title: string
  body: string
  sessionTitle?: string
  isTest?: boolean
}

function hostPortOf(url: URL): string {
  const host = url.hostname.toLowerCase()
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`
}

function maskKey(value: string): string {
  if (value.length <= 4) return '****'
  return `***${value.slice(-4)}`
}

function summarizeEndpoint(channel: StoredChannel): string {
  if (channel.kind === 'bark') {
    const parsed = new URL(channel.serverUrl)
    return `${parsed.host} · ${maskKey(channel.deviceKey)}`
  }
  if (channel.kind === 'ntfy') {
    const parsed = new URL(channel.serverUrl)
    return `${parsed.host}/${channel.topic}`
  }
  const parsed = new URL(channel.url)
  const path = parsed.pathname === '/' ? '' : parsed.pathname
  return `${parsed.host}${path}`
}

function sanitizeSessionTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const safe = Array.from(escapeSecurityText(redactKnownSecrets(raw)))
    .slice(0, 72)
    .join('')
    .trim()
  return safe || undefined
}

function noticeCopy(
  attention: PushNotice['attention'],
  detail: AlertDetail | undefined,
  agentId: string | undefined,
): { title: string; body: string } {
  const agentName = agentId ? presetDisplayName.get(agentId) : undefined
  if (attention === 'approval') {
    if (detail === 'elevated') return { title: 'Latch · 高风险审批', body: '有一个高风险审批需要你确认，打开手机或电脑查看。' }
    if (detail === 'plan-approval') return { title: 'Latch · 方案待确认', body: '实现方案已就绪，需要你确认后继续。' }
    if (detail === 'proposal-ready') return { title: 'Latch · 分工待确认', body: '团队分工草案待确认，打开查看。' }
    return { title: agentName ? `Latch · ${agentName} 待审批` : 'Latch · 待审批', body: '有审批需要你处理，打开查看。' }
  }
  if (attention === 'question') {
    if (detail === 'stuck') return { title: 'Latch · 会话遇阻', body: '一个会话遇到阻塞，需要你介入处理。' }
    return { title: agentName ? `Latch · ${agentName} 提问` : 'Latch · Agent 提问', body: 'Agent 有问题需要你回答。' }
  }
  if (attention === 'completed') {
    if (detail === 'schedule-result') return { title: 'Latch · 定时任务已完成', body: '定时任务已完成，打开查看结果。' }
    if (detail === 'team-ready') return { title: 'Latch · 团队已完成汇总', body: '团队本轮已完成汇总，打开查看。' }
    if (detail === 'pr-feedback') return { title: 'Latch · PR 有新反馈', body: 'PR 有新反馈，打开查看。' }
    return { title: agentName ? `Latch · ${agentName} 已完成` : 'Latch · 会话已完成', body: '一个会话已完成，打开查看结果。' }
  }
  if (detail === 'login-required') return { title: 'Latch · 需要重新登录', body: '一个会话需要重新登录才能继续。' }
  if (detail === 'process-exited') return { title: 'Latch · 进程异常退出', body: 'Agent 进程意外退出，打开检查。' }
  if (detail === 'turn-ended') return { title: 'Latch · 回合意外中断', body: '一个会话回合意外中断，打开查看。' }
  if (detail === 'unknown-outcome') return { title: 'Latch · 结果待核对', body: '一个会话结果待核对，打开确认。' }
  if (detail === 'schedule-paused') return { title: 'Latch · 定时任务已暂停', body: '定时任务已暂停，打开检查。' }
  if (detail === 'host-stopped') return { title: 'Latch · 被 Latch 重启打断', body: 'Latch 重启打断了一个会话，打开查看。' }
  return { title: agentName ? `Latch · ${agentName} 执行异常` : 'Latch · 执行异常', body: '一个会话需要你查看。' }
}

function classifyFailure(error: unknown): string {
  const denied =
    error instanceof EgressDenied ? error : error instanceof Error && error.cause instanceof EgressDenied ? error.cause : undefined
  if (denied) return `egress-${denied.reason}`
  if (error instanceof Error && error.name === 'AbortError') return 'timeout'
  return 'network-error'
}

/**
 * Bark / ntfy / webhook channels: the person's own push service, independent of Apple push. Channel secrets stay on the
 * Host. A delivery is counted as sent only after the service answers 2xx; one that fails for a reason that may pass is
 * tried 3 times in all, then given up and shown as the channel's last error.
 */
export class PushChannelDispatcher {
  private readonly configPath: string
  private readonly statePath: string
  private readonly options: PushChannelDispatcherOptions
  private channels: StoredChannel[]
  private state: StoredState
  private readonly runtime = new Map<string, ChannelRuntimeStatus>()
  private readonly notifiedPending = new Set<string>()
  /** Deliveries started and not yet settled (sent, or given up after retries): pending keys and settlement event IDs. */
  private readonly dispatching = new Set<string>()
  private readonly retryTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly inflight = new Set<AbortController>()
  private readonly fetchByPolicy: (allowTarget?: string) => FetchLike
  private serial: Promise<void> = Promise.resolve()
  private stateSerial: Promise<void> = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>
  private running = false
  private again = false
  private closed = false

  private constructor(
    configPath: string,
    statePath: string,
    channels: StoredChannel[],
    state: StoredState,
    options: PushChannelDispatcherOptions,
  ) {
    this.configPath = configPath
    this.statePath = statePath
    this.channels = channels
    this.state = state
    this.options = options
    this.fetchByPolicy = allowTarget => {
      if (options.fetch) return options.fetch
      return createEgressFetch({
        allow: () => (allowTarget ? [allowTarget] : []),
        ...(options.lookup ? { lookup: options.lookup } : {}),
        connectTimeoutMs: REQUEST_TIMEOUT_MS,
      })
    }
  }

  static async open(dataDir: string, options: PushChannelDispatcherOptions): Promise<PushChannelDispatcher> {
    const folder = join(dataDir, 'identity')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const configPath = join(folder, 'push-channels.json')
    const statePath = join(folder, 'push-channels-state.json')
    let channels: StoredChannel[] = []
    const rawConfig = await readPushFile(configPath)
    if (rawConfig) {
      channels = storedConfigSchema.parse(JSON.parse(rawConfig.toString('utf8'))).channels
    }
    let state: StoredState = { version: 1 }
    const rawState = await readPushFile(statePath).catch(() => undefined)
    if (rawState) {
      const parsed = storedStateSchema.safeParse(JSON.parse(rawState.toString('utf8')))
      if (parsed.success) state = parsed.data
    }
    return new PushChannelDispatcher(configPath, statePath, channels, state, options)
  }

  enabledCount(): number {
    return this.channels.filter(channel => channel.enabled).length
  }

  kindOf(id: string): PushChannelKind | undefined {
    return this.channels.find(channel => channel.id === id)?.kind
  }

  list(): PushChannelView[] {
    return this.channels.map(channel => this.toView(channel))
  }

  health(): PushHealthSummary['channels'] {
    let latest: ChannelRuntimeStatus | undefined
    for (const status of this.runtime.values()) {
      if (!status.lastSentAt) continue
      if (!latest?.lastSentAt || status.lastSentAt > latest.lastSentAt) latest = status
    }
    return {
      total: this.channels.length,
      enabled: this.enabledCount(),
      ...(latest?.lastSentAt ? { lastSentAt: latest.lastSentAt } : {}),
      ...(latest?.lastStatus ? { lastStatus: latest.lastStatus } : {}),
      ...(latest?.lastError ? { lastError: latest.lastError } : {}),
    }
  }

  private toView(channel: StoredChannel): PushChannelView {
    const status = this.runtime.get(channel.id)
    return {
      id: channel.id,
      kind: channel.kind,
      name: channel.name,
      endpointSummary: summarizeEndpoint(channel),
      enabled: channel.enabled,
      events: { ...channel.events },
      includeTitle: channel.includeTitle,
      allowPrivate: channel.allowPrivate,
      hasSecret: channel.kind === 'bark' ? true : channel.kind === 'ntfy' ? Boolean(channel.authToken) : Boolean(channel.bearerToken),
      ...(channel.kind === 'bark'
        ? {
            serverUrl: channel.serverUrl,
            ...(channel.sound ? { sound: channel.sound } : {}),
            ...(channel.group ? { group: channel.group } : {}),
          }
        : channel.kind === 'ntfy'
          ? { serverUrl: channel.serverUrl, topic: channel.topic }
          : {}),
      ...(status?.lastSentAt ? { lastSentAt: status.lastSentAt } : {}),
      ...(status?.lastStatus ? { lastStatus: status.lastStatus } : {}),
      ...(status?.lastError ? { lastError: status.lastError } : {}),
    }
  }

  private persistConfig(next: StoredChannel[]): Promise<void> {
    const snapshot = structuredClone(next)
    const write = this.serial.then(() => writeFileAtomic(this.configPath, `${JSON.stringify({ version: 1, channels: snapshot })}\n`))
    this.serial = write.catch(() => {})
    return write
  }

  private persistState(): Promise<void> {
    const snapshot = structuredClone(this.state)
    const write = this.stateSerial.then(() => writeFileAtomic(this.statePath, `${JSON.stringify(snapshot)}\n`))
    this.stateSerial = write.catch(() => {})
    return write
  }

  async create(raw: unknown): Promise<{ channel: PushChannelView; kind: PushChannelKind }> {
    const input = pushChannelCreateInput.parse(raw)
    if (this.channels.length >= MAX_CHANNELS)
      throw new AppError(409, 'push-channel-limit', `最多只能配置 ${MAX_CHANNELS} 个低功耗推送通道。`)
    const id = `pch_${randomBytes(12).toString('base64url')}`
    const created: StoredChannel =
      input.kind === 'bark'
        ? {
            id,
            kind: 'bark',
            name: input.name,
            enabled: input.enabled,
            events: input.events,
            includeTitle: input.includeTitle,
            allowPrivate: input.allowPrivate,
            serverUrl: input.serverUrl.replace(/\/+$/u, ''),
            deviceKey: input.deviceKey,
            ...(input.sound ? { sound: input.sound } : {}),
            ...(input.group ? { group: input.group } : {}),
          }
        : input.kind === 'ntfy'
          ? {
              id,
              kind: 'ntfy',
              name: input.name,
              enabled: input.enabled,
              events: input.events,
              includeTitle: input.includeTitle,
              allowPrivate: input.allowPrivate,
              serverUrl: input.serverUrl.replace(/\/+$/u, ''),
              topic: input.topic,
              ...(input.authToken ? { authToken: input.authToken } : {}),
            }
          : {
              id,
              kind: 'webhook',
              name: input.name,
              enabled: input.enabled,
              events: input.events,
              includeTitle: input.includeTitle,
              allowPrivate: input.allowPrivate,
              url: input.url,
              ...(input.bearerToken ? { bearerToken: input.bearerToken } : {}),
            }
    const next = [...this.channels, created]
    await this.persistConfig(next)
    this.channels = next
    // Seed settlement watermark before the first enabled channel starts pushing so old history does not replay.
    if (this.state.settlementWatermark === undefined) {
      const currentFeed = this.options.settlements()
      this.state.settlementWatermark = currentFeed.sequence
      if (currentFeed.instanceId) this.state.settlementInstanceId = currentFeed.instanceId
      await this.persistState().catch(() => {})
    }
    this.schedule()
    return { channel: this.toView(created), kind: created.kind }
  }

  async update(id: string, raw: unknown): Promise<{ channel: PushChannelView; kind: PushChannelKind }> {
    const index = this.channels.findIndex(item => item.id === id)
    if (index < 0) throw new AppError(404, 'push-channel-missing', '没有找到这个推送通道。')
    const patch = pushChannelUpdateInput.parse(raw)
    const current = this.channels[index]!
    const allowPrivate = patch.allowPrivate ?? current.allowPrivate
    let updated: StoredChannel
    if (current.kind === 'bark') {
      const serverUrl = (patch.serverUrl ?? current.serverUrl).replace(/\/+$/u, '')
      const parsed = parseHttpUrl(serverUrl, allowPrivate)
      if (!parsed || parsed.search || parsed.hash)
        throw new AppError(400, 'push-channel-invalid-url', 'Bark 服务器地址无效，请使用 HTTPS 地址（或开启允许内网地址）。')
      if (serverUrl !== current.serverUrl && patch.deviceKey === undefined)
        throw new AppError(400, 'push-channel-key-required', '更换 Bark 服务地址时请重新填写 Device Key。')
      updated = {
        ...current,
        name: patch.name ?? current.name,
        enabled: patch.enabled ?? current.enabled,
        events: patch.events ?? current.events,
        includeTitle: patch.includeTitle ?? current.includeTitle,
        allowPrivate,
        serverUrl,
        deviceKey: patch.deviceKey ?? current.deviceKey,
        ...(patch.sound === null ? {} : patch.sound !== undefined ? { sound: patch.sound } : current.sound ? { sound: current.sound } : {}),
        ...(patch.group === null ? {} : patch.group !== undefined ? { group: patch.group } : current.group ? { group: current.group } : {}),
      }
      if (patch.sound === null) delete updated.sound
      if (patch.group === null) delete updated.group
    } else if (current.kind === 'ntfy') {
      const serverUrl = (patch.serverUrl ?? current.serverUrl).replace(/\/+$/u, '')
      const parsed = parseHttpUrl(serverUrl, allowPrivate)
      if (!parsed || parsed.search || parsed.hash)
        throw new AppError(400, 'push-channel-invalid-url', 'ntfy 服务器地址无效，请使用 HTTPS 地址（或开启允许内网地址）。')
      const destinationChanged = serverUrl !== current.serverUrl
      const nextToken =
        patch.authToken === null
          ? undefined
          : patch.authToken !== undefined
            ? patch.authToken
            : destinationChanged
              ? undefined
              : current.authToken
      updated = {
        ...current,
        name: patch.name ?? current.name,
        enabled: patch.enabled ?? current.enabled,
        events: patch.events ?? current.events,
        includeTitle: patch.includeTitle ?? current.includeTitle,
        allowPrivate,
        serverUrl,
        topic: patch.topic ?? current.topic,
        ...(nextToken ? { authToken: nextToken } : {}),
      }
      if (!nextToken) delete updated.authToken
    } else {
      const url = patch.url ?? current.url
      const parsed = parseHttpUrl(url, allowPrivate)
      if (!parsed) throw new AppError(400, 'push-channel-invalid-url', 'Webhook 地址无效，请使用 HTTPS 地址（或开启允许内网地址）。')
      const destinationChanged = url !== current.url
      const nextToken =
        patch.bearerToken === null
          ? undefined
          : patch.bearerToken !== undefined
            ? patch.bearerToken
            : destinationChanged
              ? undefined
              : current.bearerToken
      updated = {
        ...current,
        name: patch.name ?? current.name,
        enabled: patch.enabled ?? current.enabled,
        events: patch.events ?? current.events,
        includeTitle: patch.includeTitle ?? current.includeTitle,
        allowPrivate,
        url,
        ...(nextToken ? { bearerToken: nextToken } : {}),
      }
      if (!nextToken) delete updated.bearerToken
    }
    const next = [...this.channels]
    next[index] = updated
    await this.persistConfig(next)
    this.channels = next
    this.schedule()
    return { channel: this.toView(updated), kind: updated.kind }
  }

  async remove(id: string): Promise<{ kind: PushChannelKind }> {
    const existing = this.channels.find(item => item.id === id)
    if (!existing) throw new AppError(404, 'push-channel-missing', '没有找到这个推送通道。')
    const next = this.channels.filter(item => item.id !== id)
    await this.persistConfig(next)
    this.channels = next
    this.runtime.delete(id)
    for (const key of this.notifiedPending) {
      if (key.startsWith(`${id}:`)) this.notifiedPending.delete(key)
    }
    return { kind: existing.kind }
  }

  schedule(): void {
    if (this.closed || this.enabledCount() === 0) return
    if (this.running) {
      this.again = true
      return
    }
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, 350)
    this.timer.unref()
  }

  async sendTest(id: string): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
    const channel = this.channels.find(item => item.id === id)
    if (!channel) throw new AppError(404, 'push-channel-missing', '没有找到这个推送通道。')
    // A test is one attempt: the person sees its own result.
    const { retriable: _retriable, ...result } = await this.deliver(channel, {
      attention: 'completed',
      title: 'Latch · 测试通知',
      body: '低功耗推送通道已连通。',
      isTest: true,
    })
    return result
  }

  /**
   * Delivers in the background: the first attempt is awaited by the caller (`first`); a failure that may pass is tried
   * again after 2 s and 10 s, outside the flush, on the channel as it is then. `final` is whether it was sent at all.
   */
  private dispatch(channelId: string, notice: PushNotice): { first: Promise<void>; final: Promise<boolean> } {
    let settle!: (sent: boolean) => void
    const final = new Promise<boolean>(resolve => {
      settle = resolve
    })
    const attempt = async (count: number): Promise<void> => {
      const channel = this.channels.find(item => item.id === channelId && item.enabled)
      if (!channel || this.closed) {
        settle(false)
        return
      }
      const result = await this.deliver(channel, notice, count)
      if (result.ok || !result.retriable || count >= DELIVERY_ATTEMPTS || this.closed) {
        settle(result.ok)
        return
      }
      const timer = setTimeout(
        () => {
          this.retryTimers.delete(timer)
          void attempt(count + 1)
        },
        RETRY_DELAYS_MS[count - 1],
      )
      timer.unref()
      this.retryTimers.add(timer)
    }
    return { first: attempt(1).catch(() => settle(false)), final }
  }

  private async deliver(channel: StoredChannel, notice: PushNotice, attempt = 1): Promise<DeliveryResult> {
    const bodyText = channel.includeTitle && notice.sessionTitle ? `${notice.sessionTitle}\n${notice.body}` : notice.body
    const abort = new AbortController()
    this.inflight.add(abort)
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS)
    timer.unref()
    const record = (ok: boolean, error?: string) => {
      this.runtime.set(channel.id, {
        lastSentAt: new Date().toISOString(),
        lastStatus: ok ? 'ok' : 'error',
        ...(error ? { lastError: error, lastAttempts: attempt } : {}),
      })
    }
    try {
      let targetUrl: URL
      let requestInit: RequestInit
      if (channel.kind === 'bark') {
        targetUrl = new URL(`${channel.serverUrl}/push`)
        requestInit = {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            device_key: channel.deviceKey,
            title: notice.title,
            body: bodyText,
            group: channel.group || 'Latch',
            ...(channel.sound ? { sound: channel.sound } : {}),
            level: notice.attention === 'completed' ? 'active' : 'timeSensitive',
          }),
          signal: abort.signal,
        }
      } else if (channel.kind === 'ntfy') {
        targetUrl = new URL(channel.serverUrl)
        const priority = notice.attention === 'approval' || notice.attention === 'question' ? 4 : notice.attention === 'failed' ? 4 : 3
        const tags = notice.attention === 'completed' ? ['white_check_mark'] : notice.attention === 'failed' ? ['warning'] : ['bell']
        requestInit = {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            ...(channel.authToken ? { authorization: `Bearer ${channel.authToken}` } : {}),
          },
          body: JSON.stringify({
            topic: channel.topic,
            title: notice.title,
            message: bodyText,
            priority,
            tags,
          }),
          signal: abort.signal,
        }
      } else {
        targetUrl = new URL(channel.url)
        requestInit = {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            ...(channel.bearerToken ? { authorization: `Bearer ${channel.bearerToken}` } : {}),
          },
          body: JSON.stringify({
            event: notice.isTest ? 'latch.push.test' : 'latch.notification',
            attention: notice.attention,
            ...(notice.detail ? { detail: notice.detail } : {}),
            ...(notice.agent ? { agent: notice.agent } : {}),
            title: notice.title,
            body: bodyText,
            ...(channel.includeTitle && notice.sessionTitle ? { sessionTitle: notice.sessionTitle } : {}),
            timestamp: new Date().toISOString(),
          }),
          signal: abort.signal,
        }
      }
      const allowTarget = channel.allowPrivate ? hostPortOf(targetUrl) : undefined
      const sendFetch = this.fetchByPolicy(allowTarget)
      const response = await sendFetch(targetUrl.href, requestInit)
      await response.body?.cancel().catch(() => {})
      if (response.status >= 200 && response.status < 300) {
        record(true)
        return { ok: true, statusCode: response.status }
      }
      const code = `http-${response.status}`
      record(false, code)
      return { ok: false, statusCode: response.status, error: code, retriable: response.status === 429 || response.status >= 500 }
    } catch (error) {
      const code = classifyFailure(error)
      record(false, code)
      return { ok: false, error: code, retriable: !code.startsWith('egress-') }
    } finally {
      clearTimeout(timer)
      this.inflight.delete(abort)
    }
  }

  async flush(): Promise<void> {
    if (this.running || this.closed) return
    const activeChannels = this.channels.filter(channel => channel.enabled)
    if (activeChannels.length === 0) return
    this.running = true
    try {
      const pendingRaw = await this.options.pending()
      const pendingItems = Array.isArray(pendingRaw) ? pendingRaw : pendingRaw.items
      const livePending = pendingItems.filter(item => item.kind !== 'approval' || !this.options.settledApproval(item.id))
      const activeKeys = new Set<string>()
      const dispatches: Array<Promise<unknown>> = []

      for (const item of livePending) {
        const isPriv = item.private || this.options.privateNow?.(item.sessionId) === true
        const safeDetail = isPriv ? undefined : item.detail
        const safeAgent = isPriv ? undefined : (item.agent ?? item.approvalPreview?.approvalAgent)
        const copy = noticeCopy(item.kind, safeDetail, safeAgent)
        const sessionTitle = isPriv
          ? undefined
          : sanitizeSessionTitle(item.sessionPreview?.title ?? this.options.sessionTitle?.(item.sessionId))
        for (const channel of activeChannels) {
          const eventKey = `${channel.id}:${item.kind}:${item.id}`
          activeKeys.add(eventKey)
          if (!channel.events[item.kind]) continue
          if (this.notifiedPending.has(eventKey) || this.dispatching.has(eventKey)) continue
          // Counted as told only once it was sent or given up, so a stop mid-delivery tries it again.
          this.dispatching.add(eventKey)
          const delivery = this.dispatch(channel.id, {
            attention: item.kind,
            ...(safeDetail ? { detail: safeDetail } : {}),
            ...(safeAgent ? { agent: safeAgent } : {}),
            title: copy.title,
            body: copy.body,
            ...(sessionTitle ? { sessionTitle } : {}),
          })
          dispatches.push(delivery.first)
          void delivery.final.then(() => {
            this.dispatching.delete(eventKey)
            this.notifiedPending.add(eventKey)
          })
        }
      }
      // Forget settled pending keys so future distinct decisions remain bounded in memory.
      if (Array.isArray(pendingRaw)) {
        for (const key of this.notifiedPending) {
          if (!activeKeys.has(key)) this.notifiedPending.delete(key)
        }
      }

      const feed = this.options.settlements()
      let stateDirty = false
      if (this.state.settlementWatermark === undefined) {
        this.state.settlementWatermark = feed.sequence
        if (feed.instanceId) this.state.settlementInstanceId = feed.instanceId
        stateDirty = true
      } else {
        // Host restart resets `HostNotificationHub.seq` to 0: track `instanceId` as well as `sequence < watermark`!
        const instanceChanged = Boolean(
          feed.instanceId && this.state.settlementInstanceId && feed.instanceId !== this.state.settlementInstanceId,
        )
        if (feed.instanceId && this.state.settlementInstanceId !== feed.instanceId) {
          this.state.settlementInstanceId = feed.instanceId
          stateDirty = true
        }
        if (instanceChanged || feed.sequence < this.state.settlementWatermark) {
          this.state.settlementWatermark = 0
          stateDirty = true
        }
        const delivered = new Set(this.state.deliveredSettlementIds ?? [])
        let watermark = this.state.settlementWatermark
        for (const item of feed.items) {
          if (item.seq <= watermark) continue
          watermark = item.seq
          stateDirty = true
          if (item.active === false || item.opened === true || delivered.has(item.eventId) || this.dispatching.has(item.eventId)) continue
          const isPriv = item.private || this.options.privateNow?.(item.sessionId) === true
          const safeDetail = isPriv ? undefined : item.detail
          const safeAgent = isPriv ? undefined : item.agent
          const copy = noticeCopy(item.kind, safeDetail, safeAgent)
          const sessionTitle = isPriv ? undefined : sanitizeSessionTitle(this.options.sessionTitle?.(item.sessionId))
          const targets = activeChannels.filter(channel => channel.events[item.kind])
          if (targets.length === 0) continue
          const eventId = item.eventId
          this.dispatching.add(eventId)
          const finals = targets.map(channel => {
            const delivery = this.dispatch(channel.id, {
              attention: item.kind,
              ...(safeDetail ? { detail: safeDetail } : {}),
              ...(safeAgent ? { agent: safeAgent } : {}),
              title: copy.title,
              body: copy.body,
              ...(sessionTitle ? { sessionTitle } : {}),
            })
            dispatches.push(delivery.first)
            return delivery.final
          })
          // Recorded as delivered only when every channel sent it or gave up on it.
          void Promise.all(finals).then(() => {
            this.dispatching.delete(eventId)
            this.state.deliveredSettlementIds = [
              ...(this.state.deliveredSettlementIds ?? []).filter(entry => entry !== eventId),
              eventId,
            ].slice(-MAX_DELIVERED_IDS)
            return this.persistState().catch(() => {})
          })
        }
        if (this.state.settlementWatermark !== watermark) {
          this.state.settlementWatermark = watermark
          stateDirty = true
        }
      }
      if (stateDirty) await this.persistState().catch(() => {})
      if (dispatches.length > 0) await Promise.allSettled(dispatches)
    } finally {
      this.running = false
      if (this.again && !this.closed) {
        this.again = false
        this.schedule()
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.timer)
    this.timer = undefined
    for (const timer of this.retryTimers) clearTimeout(timer)
    this.retryTimers.clear()
    for (const abort of this.inflight) abort.abort()
    await Promise.allSettled([this.serial, this.stateSerial])
  }
}
