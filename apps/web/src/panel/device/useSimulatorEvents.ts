import { useEffect, useRef } from 'react'
import {
  SIMULATOR_AGENT_ACTIONS,
  type SimulatorActivityEvent,
  type SimulatorAgentAction,
  type SimulatorDevicesEvent,
  type SimulatorGestureHint,
} from '@latch-code/protocol'

import { currentShell } from '../../core/shell.ts'

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u
const ACTIONS = new Set<string>(SIMULATOR_AGENT_ACTIONS)
const REASONS = new Set<SimulatorDevicesEvent['reason']>(['booted', 'shutdown', 'changed'])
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
  const action = Reflect.get(raw, 'action')
  const phase = Reflect.get(raw, 'phase')
  const at = Reflect.get(raw, 'at')
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) return undefined
  if (typeof action !== 'string' || !ACTIONS.has(action)) return undefined
  if (phase !== 'start' && phase !== 'end') return undefined
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined
  const udid = Reflect.get(raw, 'udid')
  const validUdid = typeof udid === 'string' && UDID.test(udid) ? udid : undefined
  const gesture = parseGesture(Reflect.get(raw, 'gesture'))
  return {
    sessionId,
    ...(validUdid ? { udid: validUdid } : {}),
    action: action as SimulatorAgentAction,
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
  if (typeof reason !== 'string' || !REASONS.has(reason as SimulatorDevicesEvent['reason'])) return undefined
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined
  const udid = Reflect.get(raw, 'udid')
  const sessionId = Reflect.get(raw, 'sessionId')
  return {
    reason: reason as SimulatorDevicesEvent['reason'],
    ...(typeof udid === 'string' && UDID.test(udid) ? { udid } : {}),
    ...(typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256 ? { sessionId } : {}),
    at,
  }
}

export interface SimulatorEventCallbacks {
  onActivity(event: SimulatorActivityEvent): void
  onDevices(event: SimulatorDevicesEvent): void
}

/**
 * Subscribes to the local-only `/link/api/simulators/events` SSE stream when simulators are offered on this desktop
 * session, reconnecting with bounded backoff. No traffic runs when `enabled` is false.
 */
export function useSimulatorEvents(enabled: boolean, callbacks: SimulatorEventCallbacks): void {
  const ref = useRef(callbacks)
  useEffect(() => {
    ref.current = callbacks
  })

  useEffect(() => {
    if (!enabled || typeof fetch !== 'function') return
    const controller = new AbortController()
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
      activeRequest?.abort()
      void activeReader?.cancel().catch(() => undefined)
    })

    const connect = async () => {
      while (!controller.signal.aborted) {
        const attempt = new AbortController()
        activeRequest = attempt
        const forwardAbort = () => attempt.abort()
        controller.signal.addEventListener('abort', forwardAbort, { once: true })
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
          const response = await fetch('/link/api/simulators/events', {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Accept: 'text/event-stream' },
            signal: attempt.signal,
          })
          if (controller.signal.aborted) return
          if (!response.ok || !response.body) {
            if (response.status === 401) {
              // Transient `renewal-required` will recover once the shell/session renews; only permanent 401 stops.
              let code = ''
              try {
                code = String(((await response.json()) as { error?: unknown }).error ?? '')
              } catch {
                /* Non-JSON 401 stops below. */
              }
              if (code !== 'renewal-required') return
              throw new Error('simulator-events-renewal')
            }
            void response.body?.cancel().catch(() => undefined)
            // 403/404/501 means simulators or scope are unavailable here; stop retrying.
            if (response.status === 403 || response.status === 404 || response.status === 501) return
            throw new Error('simulator-events-http')
          }
          delay = BACKOFF_INITIAL_MS
          reader = response.body.getReader()
          activeReader = reader
          const decoder = new TextDecoder()
          let buffer = ''
          arm(STALL_TIMEOUT_MS)
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done || controller.signal.aborted || attempt.signal.aborted) break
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
                  if (event) ref.current.onActivity(event)
                } else if (name === 'devices') {
                  const event = parseSimulatorDevices(parsed)
                  if (event) ref.current.onDevices(event)
                }
              }
            }
          } finally {
            void reader.cancel().catch(() => undefined)
          }
        } catch {
          if (controller.signal.aborted) return
        } finally {
          clearTimeout(stall)
          attempt.abort()
          controller.signal.removeEventListener('abort', forwardAbort)
          if (activeReader === reader) activeReader = null
          if (activeRequest === attempt) activeRequest = null
        }
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer)
            wakeRetry = null
            resolve()
          }
          const timer = setTimeout(finish, delay)
          wakeRetry = finish
          controller.signal.addEventListener('abort', finish, { once: true })
        })
        delay = Math.min(delay * 2, BACKOFF_MAX_MS)
      }
    }

    void connect()
    return () => {
      stopResume?.()
      controller.abort()
    }
  }, [enabled])
}
