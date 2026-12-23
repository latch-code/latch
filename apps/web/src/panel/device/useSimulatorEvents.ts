import { useEffect, useEffectEvent, useRef, useState } from 'react'
import {
  SIMULATOR_AGENT_ACTIONS,
  type SimulatorActivityEvent,
  type SimulatorDevicesEvent,
  type SimulatorGestureHint,
} from '@latch-code/protocol'

import type { HostApi } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { currentShell } from '../../core/shell.ts'
import type { DeviceAgentActivity } from './model.ts'

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u
const BACKOFF_INITIAL_MS = 1_000
const BACKOFF_MAX_MS = 10_000
const CONNECT_TIMEOUT_MS = 10_000
const STALL_TIMEOUT_MS = 45_000

function finitePoint(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000
}

function parseGesture(raw: unknown): SimulatorGestureHint | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const kind = Reflect.get(raw, 'kind')
  if (kind === 'tap') {
    const x = Reflect.get(raw, 'x')
    const y = Reflect.get(raw, 'y')
    const holdMs = Reflect.get(raw, 'holdMs')
    if (!finitePoint(x) || !finitePoint(y)) return undefined
    return { kind: 'tap', x, y, ...(typeof holdMs === 'number' && Number.isFinite(holdMs) && holdMs >= 0 ? { holdMs } : {}) }
  }
  if (kind === 'swipe') {
    const fromX = Reflect.get(raw, 'fromX')
    const fromY = Reflect.get(raw, 'fromY')
    const toX = Reflect.get(raw, 'toX')
    const toY = Reflect.get(raw, 'toY')
    const durationMs = Reflect.get(raw, 'durationMs')
    if (!finitePoint(fromX) || !finitePoint(fromY) || !finitePoint(toX) || !finitePoint(toY)) return undefined
    return {
      kind: 'swipe',
      fromX,
      fromY,
      toX,
      toY,
      ...(typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 50 ? { durationMs } : {}),
    }
  }
  return undefined
}

/** Validates an `activity` payload from `GET /link/api/simulators/events`; returns undefined if malformed. */
export function parseSimulatorActivity(raw: unknown): SimulatorActivityEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const sessionId = Reflect.get(raw, 'sessionId')
  const rawAction: unknown = Reflect.get(raw, 'action')
  const action = SIMULATOR_AGENT_ACTIONS.find(value => value === rawAction)
  const phase = Reflect.get(raw, 'phase')
  const at = Reflect.get(raw, 'at')
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) return undefined
  if (!action) return undefined
  if (phase !== 'start' && phase !== 'end') return undefined
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined
  const udid = Reflect.get(raw, 'udid')
  const validUdid = typeof udid === 'string' && UDID.test(udid) ? udid : undefined
  const gesture = parseGesture(Reflect.get(raw, 'gesture'))
  return {
    sessionId,
    ...(validUdid ? { udid: validUdid } : {}),
    action,
    phase,
    ...(gesture ? { gesture } : {}),
    at,
  }
}

/** Validates a `devices` payload from `GET /link/api/simulators/events`; returns undefined if malformed. */
export function parseSimulatorDevices(raw: unknown): SimulatorDevicesEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const reason = Reflect.get(raw, 'reason')
  const at = Reflect.get(raw, 'at')
  if (reason !== 'booted' && reason !== 'shutdown' && reason !== 'changed') return undefined
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined
  const udid = Reflect.get(raw, 'udid')
  const sessionId = Reflect.get(raw, 'sessionId')
  return {
    reason,
    ...(typeof udid === 'string' && UDID.test(udid) ? { udid } : {}),
    ...(typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256 ? { sessionId } : {}),
    at,
  }
}

/**
 * The Host replays its current actions on every connection. Keep hints only for the life of the stream that delivered
 * them, including their short grace periods after a gesture or a shell boot.
 */
export function useSimulatorEvents(enabled: boolean, onReveal: (sessionId: string) => void) {
  const api = useApi()
  const [deviceActivities, setDeviceActivities] = useState<ReadonlyMap<string, DeviceAgentActivity>>(() => new Map())
  const [simulatorDevicesRevision, setSimulatorDevicesRevision] = useState(0)
  const nonce = useRef(0)
  const reveal = useEffectEvent(onReveal)

  useEffect(() => {
    if (!enabled || typeof fetch !== 'function') return undefined
    const activities = new Map<string, DeviceAgentActivity>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const clearActivities = () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      if (activities.size > 0) {
        activities.clear()
        setDeviceActivities(new Map())
      }
    }
    const onActivity = ({ sessionId, action, phase, udid, gesture }: SimulatorActivityEvent) => {
      let entry: DeviceAgentActivity
      if (phase === 'start') {
        entry = { action, udid, gesture, active: true, nonce: ++nonce.current }
      } else {
        const current = activities.get(sessionId)
        if (!current?.active || current.action !== action || current.udid !== udid) return
        entry = { ...current, active: false }
      }
      activities.set(sessionId, entry)
      setDeviceActivities(new Map(activities))
      clearTimeout(timers.get(sessionId))
      timers.delete(sessionId)
      if (phase === 'end' || action === 'shell-boot') {
        const timer = setTimeout(
          () => {
            if (activities.get(sessionId) !== entry) return
            timers.delete(sessionId)
            activities.delete(sessionId)
            setDeviceActivities(new Map(activities))
          },
          phase === 'end' ? 1_200 : 3_000,
        )
        timers.set(sessionId, timer)
      }
      if (phase === 'start' && action !== 'list') reveal(sessionId)
    }
    const stop = subscribeSimulatorEvents(api, onActivity, () => setSimulatorDevicesRevision(revision => revision + 1), clearActivities)
    return () => {
      stop()
      clearActivities()
    }
  }, [api, enabled])

  return { deviceActivities, simulatorDevicesRevision }
}

/** The local-only SSE connection. Drop its reader on suspend/resume and reconnect with bounded backoff. */
function subscribeSimulatorEvents(
  api: HostApi,
  onActivity: (event: SimulatorActivityEvent) => void,
  onDevices: () => void,
  onDisconnect: () => void,
): () => void {
  const resumed = new Error('resume')
  const lifetime = new AbortController()
  let delay = BACKOFF_INITIAL_MS
  let activeRequest: AbortController | null = null
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let wakeRetry: (() => void) | null = null

  const stopResume = currentShell()?.lifecycle?.onResume?.(() => {
    delay = BACKOFF_INITIAL_MS
    if (wakeRetry) {
      wakeRetry()
      return
    }
    activeRequest?.abort(resumed)
    void activeReader?.cancel().catch(() => undefined)
  })

  const connect = async () => {
    while (!lifetime.signal.aborted) {
      const attempt = new AbortController()
      activeRequest = attempt
      let stall: ReturnType<typeof setTimeout> | undefined
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      const arm = (ms: number) => {
        clearTimeout(stall)
        stall = setTimeout(() => {
          attempt.abort()
          void reader?.cancel().catch(() => undefined)
        }, ms)
      }
      try {
        arm(CONNECT_TIMEOUT_MS)
        const response = await fetch(api.url('simulators/events'), {
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'text/event-stream' },
          signal: attempt.signal,
        })
        if (lifetime.signal.aborted || attempt.signal.aborted) {
          void response.body?.cancel().catch(() => undefined)
          attempt.signal.throwIfAborted()
          return
        }
        if (!response.ok || !response.body) {
          if (response.status === 401) {
            // Transient `renewal-required` will recover once the shell/session renews; only permanent 401 stops.
            const body: unknown = await response.json().catch(() => undefined)
            attempt.signal.throwIfAborted()
            if (!body || typeof body !== 'object' || !('error' in body) || body.error !== 'renewal-required') return
            throw new Error('simulator-events-renewal')
          }
          void response.body?.cancel().catch(() => undefined)
          // 403/404/501 means simulators or scope are unavailable here; stop retrying.
          if (response.status === 403 || response.status === 404 || response.status === 501) return
          throw new Error('simulator-events-http')
        }
        reader = response.body.getReader()
        activeReader = reader
        const decoder = new TextDecoder()
        let buffer = ''
        arm(STALL_TIMEOUT_MS)
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done || lifetime.signal.aborted || attempt.signal.aborted) break
            delay = BACKOFF_INITIAL_MS
            arm(STALL_TIMEOUT_MS)
            buffer += decoder.decode(value, { stream: true })
            if (buffer.length > 512 * 1024) break
            for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
              const block = buffer.slice(0, end)
              buffer = buffer.slice(end + 2)
              const name = /^event:\s*(.+)$/mu.exec(block)?.[1]?.trim()
              const data = /^data:\s*(.*)$/mu.exec(block)?.[1]
              if (!name || data === undefined) continue
              let parsed: unknown
              try {
                parsed = JSON.parse(data)
              } catch {
                continue
              }
              if (name === 'activity') {
                const event = parseSimulatorActivity(parsed)
                if (event) onActivity(event)
              } else if (name === 'devices') {
                const event = parseSimulatorDevices(parsed)
                if (event) onDevices()
              }
            }
          }
        } finally {
          void reader.cancel().catch(() => undefined)
          if (!lifetime.signal.aborted) onDisconnect()
        }
      } catch {
        if (lifetime.signal.aborted) return
      } finally {
        clearTimeout(stall)
        attempt.abort()
        if (activeReader === reader) activeReader = null
        if (activeRequest === attempt) activeRequest = null
      }
      if (lifetime.signal.aborted) return
      if (attempt.signal.reason === resumed) continue
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer)
          wakeRetry = null
          resolve()
        }
        const timer = setTimeout(finish, delay)
        wakeRetry = finish
        delay = Math.min(delay * 2, BACKOFF_MAX_MS)
      })
    }
  }

  void connect()
  return () => {
    stopResume?.()
    lifetime.abort()
    wakeRetry?.()
    activeRequest?.abort()
    void activeReader?.cancel().catch(() => undefined)
  }
}
