import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostStateEvent } from '@latch-code/protocol'
import { ApiError } from '../src/core/api.ts'
import { connectEventStream } from '../src/core/eventStream.ts'
import {
  connectionFailure,
  connectionWords,
  hostNoticeCopy,
  noticeOf,
  parseHostState,
  refusesOnlySession,
  type ConnectionFailure,
} from '../src/core/hostState.ts'
import { computerLabel } from '../src/core/securityCopy.ts'
import { hostDiagnostics, hostLine, hostNeedsStart, hostRetryHelps, keepAwakeLine, loginItemNote } from '../src/core/shellLifecycle.ts'
import type { ShellLifecycle } from '../src/core/shell.ts'

afterEach(() => {
  vi.useRealTimers()
})

const at = '2026-10-25T14:41:00.000Z'
const localTime = new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
const frame = (event: Partial<HostStateEvent>) => JSON.stringify({ type: 'host-state', instanceId: 'i', at, ...event })

describe('host state announcements', () => {
  it('reads only well-formed announcements', () => {
    expect(parseHostState(frame({ state: 'sleeping', reason: 'sleep', retryAfter: 10 }))).toMatchObject({ state: 'sleeping' })
    expect(parseHostState(frame({ state: 'awake' }))).toMatchObject({ state: 'awake' })
    for (const bad of [
      'not json',
      frame({ state: 'stopping' }),
      frame({ state: 'stopping', reason: 'restart' }),
      frame({ state: 'stopping', reason: 'later' as never, retryAfter: 2 }),
      frame({ state: 'stopping', reason: 'restart', retryAfter: 0 }),
      frame({ state: 'stopping', reason: 'restart', retryAfter: 1.5 }),
      frame({ state: 'gone' as never }),
      frame({ state: 'awake', at: 'yesterday' }),
      JSON.stringify({ type: 'refresh', instanceId: 'i', state: 'awake', at }),
    ])
      expect(parseHostState(bad), bad).toBeUndefined()
  })

  it('says precisely why the Host does not answer, instead of a generic reconnecting line', () => {
    const notice = (event: Partial<HostStateEvent>) => noticeOf(parseHostState(frame(event))!)!
    expect(noticeOf(parseHostState(frame({ state: 'awake' }))!)).toBeNull()
    expect(hostNoticeCopy(notice({ state: 'sleeping', reason: 'sleep', retryAfter: 10 }))).toEqual({
      title: `电脑 已休眠（${localTime} 起）`,
      body: '唤醒后自动重连',
    })
    expect(hostNoticeCopy(notice({ state: 'stopping', reason: 'restart', retryAfter: 2 })).title).toBe('电脑 上的 Latch 正在重启')
    expect(hostNoticeCopy(notice({ state: 'stopping', reason: 'update', retryAfter: 10 })).title).toBe('电脑 上的 Latch 正在更新')
    expect(hostNoticeCopy(notice({ state: 'stopping', reason: 'shutdown', retryAfter: 15 }))).toEqual({
      title: `电脑 上的 Latch 已停止（${localTime} 起）`,
      body: 'Latch 启动后自动重连',
    })
    // Another device names the computer; the Latch app on it says 这台 Mac on a Mac and 这台电脑 anywhere else.
    const restart = notice({ state: 'stopping', reason: 'restart', retryAfter: 2 })
    expect(hostNoticeCopy(restart, computerLabel(false, 'studio-mini')).title).toBe('studio-mini 上的 Latch 正在重启')
    expect(hostNoticeCopy(restart, computerLabel(false, '')).title).toBe('电脑 上的 Latch 正在重启')
    expect(hostNoticeCopy(restart, computerLabel(true, 'studio-mini')).title).toBe('这台 Mac 上的 Latch 正在重启')
    vi.stubGlobal('window', {})
    try {
      vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '' })
      expect(hostNoticeCopy(restart, computerLabel(true, 'studio-mini')).title).toBe('这台 Mac 上的 Latch 正在重启')
      vi.stubGlobal('navigator', { platform: 'Linux x86_64', userAgent: '' })
      expect(hostNoticeCopy(restart, computerLabel(true, 'studio-mini')).title).toBe('这台电脑 上的 Latch 正在重启')
    } finally {
      vi.unstubAllGlobals()
    }
    expect(hostNoticeCopy(notice({ state: 'sleeping', reason: 'sleep', retryAfter: 10 }), 'studio-mini')).toEqual({
      title: `studio-mini 已休眠（${localTime} 起）`,
      body: '唤醒后自动重连',
    })
    expect(notice({ state: 'stopping', reason: 'restart', retryAfter: 2 })).toEqual({
      state: 'stopping',
      reason: 'restart',
      at,
      retryAfter: 2,
    })
  })

  it('waits as long as the Host asked before each attempt until a stream opens, then backs off as usual', async () => {
    vi.useFakeTimers()
    let up = true
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      if (!up) throw new TypeError('connection refused')
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: refresh\ndata: 1\n\n'))
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const opened = vi.fn()
    const connection = connectEventStream(
      '/link/api/events',
      { onOpen: opened, onEvent: () => {}, onError: () => {}, onUnauthorized: () => 'retry' },
      { fetch: fetchMock as unknown as typeof fetch },
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(opened).toHaveBeenCalledTimes(1)
    // The Host announced a restart with retryAfter 2 and went away.
    up = false
    connection.deferReconnect(2_000)
    expect(connection.open).toBe(false)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // Still away: the next attempt also waits two seconds, where the backoff alone would wait one.
    await vi.advanceTimersByTimeAsync(1_999)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    // The backoff grows past the floor (4 s for the third failure), and the Host is back by then.
    up = true
    await vi.advanceTimersByTimeAsync(3_999)
    expect(opened).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(opened).toHaveBeenCalledTimes(2)
    // Once a stream has opened, the usual backoff applies again.
    up = false
    connection.suspend()
    connection.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    const before = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchMock.mock.calls.length).toBe(before + 1)
    // Calling reconnect() after deferReconnect() clears the deferred floor so a transient miss backs off from 1 s.
    connection.deferReconnect(10_000)
    const afterDefer = fetchMock.mock.calls.length
    connection.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock.mock.calls.length).toBe(afterDefer + 1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchMock.mock.calls.length).toBe(afterDefer + 2)
    connection.close()
  })
})

const view = (patch: Partial<ShellLifecycle['host']> = {}): ShellLifecycle['host'] => ({
  status: 'running',
  supervised: true,
  crashes: 0,
  ...patch,
})

describe('desktop lifecycle copy', () => {
  it('names why the login item cannot be used, and what it needs', () => {
    expect(loginItemNote({ available: false, enabled: false, needsApproval: false, reason: 'development' })).toContain('开发运行')
    expect(loginItemNote({ available: false, enabled: false, needsApproval: false, reason: 'platform' })).toBe('只在 macOS 上可用。')
    expect(loginItemNote({ available: true, enabled: true, needsApproval: true })).toBe('需要在「系统设置 › 通用 › 登录项」中允许 Latch。')
    expect(loginItemNote({ available: true, enabled: true, needsApproval: false })).toBe('')
  })

  it('says whether the Mac is kept awake now and why', () => {
    const awake = (patch: Partial<ShellLifecycle['keepAwake']>) =>
      keepAwakeLine({ enabled: true, active: false, cause: null, power: 'ac', batteryLimitReached: false, ...patch })
    expect(awake({ active: true, cause: 'running' })).toBe('保持唤醒中：有会话在运行')
    expect(awake({ active: true, cause: 'waiting' })).toBe('保持唤醒中：有审批在等你')
    expect(awake({ power: 'battery', batteryLimitReached: true })).toBe('用电池时已到 1 小时上限')
    expect(awake({ power: 'battery' })).toBe('用电池时每次最长 1 小时')
    // Off, or on with nothing to keep awake for: the switch says it, so the row has no line.
    expect(awake({ enabled: false })).toBe('')
    expect(awake({})).toBe('')
  })

  it('reports restarts and a crash loop, and offers a start only where it can work', () => {
    expect(hostLine(view({ status: 'restarting', restartInMs: 1_800, crashes: 2 }))).toEqual({
      text: 'Latch 服务意外退出，正在重新启动（10 分钟内第 2 次）。',
      tone: 'warn',
    })
    expect(hostLine(view({ status: 'crash-loop', crashes: 5 }))).toMatchObject({
      tone: 'error',
      text: expect.stringContaining('已停止自动重启'),
    })
    expect(hostLine(view({ supervised: false, reason: 'external' })).text).toContain('不是由 Latch 应用启动的')
    expect(hostLine(view({ supervised: false, reason: 'environment' })).text).toContain('环境变量')
    expect(hostLine(view({ status: 'unresponsive' }))).toMatchObject({ tone: 'error', text: expect.stringContaining('没有响应') })
    // A Host that is alive but does not answer cannot be stopped or started from here.
    expect(hostNeedsStart(view({ status: 'unresponsive' }))).toBe(false)
    expect(hostNeedsStart(view({ status: 'crash-loop' }))).toBe(true)
    expect(hostNeedsStart(view({ status: 'stopped' }))).toBe(true)
    expect(hostNeedsStart(view({ status: 'crashed', supervised: false }))).toBe(false)
    expect(hostNeedsStart(view())).toBe(false)
    // 重试 only where reading the Host again can find it; a Host that quit and is not this app's comes back from its terminal.
    expect(hostRetryHelps(view({ status: 'crashed', supervised: false, reason: 'environment' }))).toBe(false)
    expect(hostRetryHelps(view({ status: 'unresponsive' }))).toBe(true)
    expect(hostRetryHelps(undefined)).toBe(true)
    // 复制诊断 says what main saw and the system, nothing from the log.
    expect(hostDiagnostics(view({ status: 'crash-loop', crashes: 5 }), { platform: 'linux', build: '' })).toBe(
      'Latch (development)\nhost: crash-loop\ncrashes in 10 minutes: 5\nsupervised: yes\nplatform: linux',
    )
  })
})

describe('the connection banner says only what the page knows', () => {
  const words = (
    connection: 'offline' | 'reconnecting',
    failure: ConnectionFailure | null,
    notice: { title: string; body: string } | null = null,
  ) => connectionWords(connection, notice, null, failure, 'studio-mini')

  it('names this device only when the browser says it has no network, else the computer, with no guessed second line', () => {
    expect(words('offline', { kind: 'unreachable' })).toEqual({ title: '这台设备没有联网', text: '' })
    expect(words('reconnecting', connectionFailure(new TypeError('Failed to fetch')))).toEqual({
      title: '连不上 studio-mini，正在重连…',
      text: '',
    })
  })

  it('distinguishes an interrupted stream from a failed read while another channel answers', () => {
    expect(words('reconnecting', null).title).toBe('实时更新已中断，正在重连…')
    expect(words('reconnecting', connectionFailure(new TypeError('Failed to fetch'), true)).title).toBe('会话状态同步失败，正在重试…')
    expect(words('reconnecting', connectionFailure(new ApiError(503, 'unavailable', ''), true)).title).toBe(
      'studio-mini 上的 Latch 出错（HTTP 503）',
    )
  })

  it('says the Host had an error, with its status, when it answers with a 5xx', () => {
    expect(words('reconnecting', connectionFailure(new ApiError(503, 'unavailable', '暂时不可用')))).toEqual({
      title: 'studio-mini 上的 Latch 出错（HTTP 503）',
      text: '',
    })
  })

  it('says the reason a Host gave when it refused the read', () => {
    expect(words('reconnecting', connectionFailure(new ApiError(403, 'scope-required', '这台设备没有这个权限。')))).toEqual({
      title: '这台设备没有这个权限。',
      text: '',
    })
  })

  it("keeps the Host's own announcement ahead of a failed read", () => {
    const notice = { title: 'studio-mini 上的 Latch 已停止（21:03 起）', body: 'Latch 启动后自动重连' }
    expect(words('reconnecting', { kind: 'unreachable' }, notice)).toEqual({ title: notice.title, text: notice.body })
  })

  it('classifies proxy 502/503 outage codes as unreachable and remote trust codes as refused', () => {
    expect(connectionFailure(new ApiError(502, 'host-unavailable', '连不上'))).toEqual({ kind: 'unreachable' })
    expect(connectionFailure(new ApiError(503, 'host-stopping', '正在停止'))).toEqual({ kind: 'unreachable' })
    expect(connectionFailure(new ApiError(503, 'host-closing', '正在关闭'))).toEqual({ kind: 'unreachable' })
    expect(connectionFailure(new ApiError(502, 'cert-changed', '证书已变化'))).toEqual({
      kind: 'refused',
      message: '证书已变化',
      code: 'cert-changed',
    })
    expect(connectionFailure(new ApiError(502, 'wrong-host', '不是这台电脑'))).toEqual({
      kind: 'refused',
      message: '不是这台电脑',
      code: 'wrong-host',
    })
  })
})

describe('a failed read is the open session’s only while the Host answers the rest', () => {
  it('keeps a refusal or error of the Host on one session’s read at that session', () => {
    expect(refusesOnlySession(new ApiError(403, 'scope-required', '这台设备没有这个权限。'), true)).toBe(true)
    expect(refusesOnlySession(new ApiError(404, 'not-found', '没有这个会话'), true)).toBe(true)
    expect(refusesOnlySession(new ApiError(409, 'conflict', '冲突'), true)).toBe(true)
    expect(refusesOnlySession(new ApiError(500, 'internal', '出错'), true)).toBe(true)
  })

  it('leaves no answer, a lapsed credential and a gateway’s word on the Host to the connection', () => {
    expect(refusesOnlySession(new TypeError('Failed to fetch'), true)).toBe(false)
    expect(refusesOnlySession(new ApiError(401, 'unauthorized', '需要重新连接'), true)).toBe(false)
    expect(refusesOnlySession(new ApiError(502, 'host-unavailable', '连不上'), true)).toBe(false)
    expect(refusesOnlySession(new ApiError(502, 'cert-changed', '证书已变化'), true)).toBe(false)
    expect(refusesOnlySession(new ApiError(503, 'host-stopping', '正在停止'), true)).toBe(false)
    expect(refusesOnlySession(new ApiError(504, 'timeout', '超时'), true)).toBe(false)
  })

  it('leaves any failure to the connection when the listing itself was not answered', () => {
    expect(refusesOnlySession(new ApiError(403, 'scope-required', '这台设备没有这个权限。'), false)).toBe(false)
  })
})
