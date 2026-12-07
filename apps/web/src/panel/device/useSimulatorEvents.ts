import { useEffect, useRef } from 'react'
import {
  SIMULATOR_AGENT_ACTIONS,
  type SimulatorActivityEvent,
  type SimulatorAgentAction,
  type SimulatorDevicesEvent,
  type SimulatorGestureHint,
} from '@latch-code/protocol'

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u
const ACTIONS = new Set<string>(SIMULATOR_AGENT_ACTIONS)
const REASONS = new Set<SimulatorDevicesEvent['reason']>(['booted', 'shutdown', 'changed'])
const BACKOFF_INITIAL_MS = 1_000
const BACKOFF_MAX_MS = 10_000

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

    const connect = async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch('/link/api/simulators/events', {
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { Accept: 'text/event-stream' },
            signal: controller.signal,
          })
          if (controller.signal.aborted) return
          if (!response.ok || !response.body) {
            // 403/404/501 means simulators or scope are unavailable here; stop retrying.
            if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 501) return
            throw new Error('simulator-events-http')
          }
          delay = BACKOFF_INITIAL_MS
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done || controller.signal.aborted) break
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
        }
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, delay)
          controller.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve()
            },
            { once: true },
          )
        })
        delay = Math.min(delay * 2, BACKOFF_MAX_MS)
      }
    }

    void connect()
    return () => controller.abort()
  }, [enabled])
}
