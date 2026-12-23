import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import type { SimulatorGestureHint, SimulatorInputEvent, SimulatorInputOwner, SimulatorLiveDescription } from '@latch-code/protocol'
import { containedBox, deviceToPointer, pointerToDevice, uprightSize, uprightTransform } from './live.ts'
import { watchLiveScreen, type LiveStats } from './liveStream.ts'
import { useApi } from '../../core/hostScope.tsx'
import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    stopped: '设备已停止',
    disconnected: '实时画面断开了',
    view: (value1: string | number) => `${value1} 的实时画面`,
  },
  {
    stopped: 'Device stopped',
    disconnected: 'Live view disconnected',
    view: (value1: string | number) => `Live view of ${value1}`,
  },
)

export type LiveState = 'connecting' | 'live' | 'unavailable'

export interface DeviceScreenProps {
  udid: string
  name: string
  size: { width: number; height: number }
  /** The stream's state: the panel falls back to screenshots once it is unavailable. */
  onState: (
    state: LiveState,
    detail?: { reason?: string; size?: { width: number; height: number }; orientation?: SimulatorLiveDescription['orientation'] },
  ) => void
  onOwner: (owner: SimulatorInputOwner | undefined) => void
  /** A touch, in device points; absent while input is off. */
  onInput?: ((event: SimulatorInputEvent, written: () => void) => void) | undefined
  /** Latest Agent tap or swipe on this device, drawn briefly over the live screen. */
  agentGesture?: { nonce: number; gesture: SimulatorGestureHint } | undefined
}

/** How long a wheel gesture's finger stays down after the last wheel event. */
const WHEEL_LIFT_MS = 150
const TOUCH_MARK_MS = 300
const AGENT_TAP_MS = 850
const AGENT_SWIPE_MS = 950

/** The picture's own box on screen: inside the canvas's border. */
const contentBox = (element: HTMLCanvasElement) => {
  const rect = element.getBoundingClientRect()
  return {
    left: rect.left + element.clientLeft,
    top: rect.top + element.clientTop,
    width: element.clientWidth,
    height: element.clientHeight,
  }
}
/** Read from the canvas when measuring on a real device; written without a render. */
const writeStat = (element: HTMLCanvasElement, name: keyof LiveStats, value: number) => {
  const text = String(value)
  if (element.dataset[name] !== text) element.dataset[name] = text
}
const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value))

/**
 * The live picture: the Host's binary stream decoded with WebCodecs' `VideoDecoder` (H.264), or JPEG frames through
 * `createImageBitmap`, drawn upright on a canvas. A pointer on it is a finger: press, hold, drag; the wheel scrolls
 * with a short drag. Nothing here is kept: frames go straight to the canvas.
 */
export function DeviceScreen({ udid, name, size, onState, onOwner, onInput, agentGesture }: DeviceScreenProps) {
  const api = useApi()
  const canvas = useRef<HTMLCanvasElement>(null)
  const touchMark = useRef<HTMLSpanElement>(null)
  const hideMark = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [visual, setAgentVisual] = useState<
    | { kind: 'tap'; nonce: number; x: number; y: number; hold: boolean }
    | { kind: 'swipe'; nonce: number; x1: number; y1: number; x2: number; y2: number; width: number; height: number }
  >()
  const nonce = agentGesture?.nonce
  const agentHint = agentGesture?.gesture
  const agentVisual = visual?.nonce === nonce ? visual : undefined
  const currentShape = useRef<SimulatorLiveDescription | undefined>(undefined)
  const down = useRef<number | undefined>(undefined)
  const last = useRef({ x: 0, y: 0 })
  const wheel = useRef<
    | {
        shape: SimulatorLiveDescription
        start: { x: number; y: number }
        last: { x: number; y: number }
        dx: number
        dy: number
        timer?: ReturnType<typeof setTimeout>
      }
    | undefined
  >(undefined)
  const [description, setDescription] = useState<SimulatorLiveDescription>()
  const reportState = useEffectEvent(onState)
  const reportOwner = useEffectEvent(onOwner)
  const inputRef = useRef(onInput)
  const inputEnabled = onInput !== undefined
  useLayoutEffect(() => {
    inputRef.current = onInput
  }, [onInput])

  const clearMark = useCallback(() => {
    clearTimeout(hideMark.current)
    if (touchMark.current) touchMark.current.hidden = true
  }, [])
  useLayoutEffect(() => {
    clearMark()
    setAgentVisual(undefined)
  }, [size.width, size.height, inputEnabled, clearMark])

  // Visualise Agent tap / swipe coordinates on the live screen so the person sees exactly where the Agent acted.
  useEffect(() => {
    if (!agentHint || nonce === undefined) return undefined
    const shape = description
    const element = canvas.current
    const stage = element?.parentElement
    if (!shape || !element || !stage) return undefined
    const upright = uprightSize(shape)
    const boxRect = contentBox(element)
    const stageRect = stage.getBoundingClientRect()
    const toStage = (point: { x: number; y: number }) => {
      const mapped = deviceToPointer(point, boxRect, upright.points, upright.pixels)
      if (!mapped) return undefined
      return {
        x: mapped.x - stageRect.left - stage.clientLeft + stage.scrollLeft,
        y: mapped.y - stageRect.top - stage.clientTop + stage.scrollTop,
      }
    }
    let duration = AGENT_TAP_MS
    if (agentHint.kind === 'tap') {
      const at = toStage({ x: agentHint.x, y: agentHint.y })
      if (!at) return undefined
      duration = Math.max(AGENT_TAP_MS, (agentHint.holdMs ?? 0) + 450)
      setAgentVisual({ kind: 'tap', nonce, x: at.x, y: at.y, hold: (agentHint.holdMs ?? 0) > 500 })
    } else {
      const from = toStage({ x: agentHint.fromX, y: agentHint.fromY })
      const to = toStage({ x: agentHint.toX, y: agentHint.toY })
      if (!from || !to) return undefined
      duration = Math.max(AGENT_SWIPE_MS, (agentHint.durationMs ?? 300) + 550)
      setAgentVisual({
        kind: 'swipe',
        nonce,
        x1: from.x,
        y1: from.y,
        x2: to.x,
        y2: to.y,
        width: Math.max(stage.scrollWidth, stage.clientWidth),
        height: Math.max(stage.scrollHeight, stage.clientHeight),
      })
    }
    const timer = setTimeout(() => {
      setAgentVisual(current => (current?.nonce === nonce ? undefined : current))
    }, duration)
    return () => clearTimeout(timer)
  }, [nonce, agentHint, description])

  // ── Pointer and wheel: one finger ──
  const sendTouch = (event: Extract<SimulatorInputEvent, { type: 'touch' }>) => {
    const shape = description
    if (!shape || currentShape.current !== shape) return
    onInput?.(event, () => {
      const element = canvas.current
      const stage = element?.parentElement
      const mark = touchMark.current
      if (!element || !stage || !mark || currentShape.current !== shape || !inputRef.current) return
      const upright = uprightSize(shape)
      const point = deviceToPointer(event, contentBox(element), upright.points, upright.pixels)
      if (!point) return
      const rect = stage.getBoundingClientRect()
      mark.style.left = `${point.x - rect.left - stage.clientLeft + stage.scrollLeft}px`
      mark.style.top = `${point.y - rect.top - stage.clientTop + stage.scrollTop}px`
      mark.hidden = false
      clearTimeout(hideMark.current)
      hideMark.current = setTimeout(clearMark, TOUCH_MARK_MS)
    })
  }
  const toDevice = (clientX: number, clientY: number) => {
    const element = canvas.current
    if (!element || !description || currentShape.current !== description) return undefined
    const upright = uprightSize(description)
    return pointerToDevice({ x: clientX, y: clientY }, contentBox(element), upright.points, upright.pixels)
  }
  const liftWheel = () => {
    const gesture = wheel.current
    if (!gesture) return
    clearTimeout(gesture.timer)
    wheel.current = undefined
    if (gesture.shape === description) sendTouch({ type: 'touch', phase: 'up', ...gesture.last })
  }
  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!onInput || event.button !== 0 || down.current !== undefined) return
    const point = toDevice(event.clientX, event.clientY)
    if (!point) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    event.currentTarget.focus()
    liftWheel()
    down.current = event.pointerId
    last.current = point
    sendTouch({ type: 'touch', phase: 'down', ...point })
  }
  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!onInput || down.current !== event.pointerId || !description) return
    const { points, pixels } = uprightSize(description)
    const shown = containedBox(contentBox(event.currentTarget), pixels)
    if (!shown) return
    // Kept on the screen while the finger is down, even when the pointer leaves the picture.
    last.current = {
      x: Math.round(clamp(((event.clientX - shown.left) / shown.width) * points.width, points.width) * 10) / 10,
      y: Math.round(clamp(((event.clientY - shown.top) / shown.height) * points.height, points.height) * 10) / 10,
    }
    sendTouch({ type: 'touch', phase: 'move', ...last.current })
  }
  const liftPointer = () => {
    const pointer = down.current
    if (pointer === undefined) return
    down.current = undefined
    const element = canvas.current
    if (element?.hasPointerCapture(pointer)) element.releasePointerCapture(pointer)
    sendTouch({ type: 'touch', phase: 'up', ...last.current })
  }
  const onPointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    if (down.current === event.pointerId) liftPointer()
  }
  const releaseInput = () => {
    liftPointer()
    liftWheel()
  }
  const endGesture = useEffectEvent(() => releaseInput())
  useEffect(() => {
    const frames: number[] = []
    const stop = watchLiveScreen(api, udid, {
      reset() {
        endGesture()
        clearMark()
        setAgentVisual(undefined)
        currentShape.current = undefined
        setDescription(undefined)
        frames.length = 0
        if (canvas.current) {
          delete canvas.current.dataset.fps
          delete canvas.current.dataset.firstFrameMs
        }
        reportState('connecting')
      },
      owner: owner => reportOwner(owner),
      unavailable(reason) {
        reportState('unavailable', {
          reason: typeof reason === 'object' ? reason.message : reason === 'device' ? COPY.stopped : COPY.disconnected,
        })
      },
      draw(shape, source, width, height) {
        const element = canvas.current
        if (!element) return false
        const context = element.getContext('2d')
        if (!context) return false
        const changed = currentShape.current !== shape
        if (changed) {
          const upright = uprightSize(shape).pixels
          if (element.width !== upright.width) element.width = upright.width
          if (element.height !== upright.height) element.height = upright.height
          context.setTransform(...uprightTransform(shape))
        }
        context.drawImage(source, 0, 0, width, height, 0, 0, shape.width, shape.height)
        if (changed) {
          currentShape.current = shape
          setDescription(shape)
          reportState('live', { size: uprightSize(shape).device, orientation: shape.orientation })
        }
        const now = performance.now()
        frames.push(now)
        while (frames.length && now - frames[0] > 2000) frames.shift()
        const fps = String(Math.round(frames.length / 2))
        if (element.dataset.fps !== fps) element.dataset.fps = fps
        return true
      },
      stats({ firstFrameMs, flushes, keyframes }) {
        const element = canvas.current
        if (!element) return
        if (firstFrameMs !== undefined) writeStat(element, 'firstFrameMs', firstFrameMs)
        writeStat(element, 'flushes', flushes)
        writeStat(element, 'keyframes', keyframes)
      },
    })
    return () => {
      stop()
      endGesture()
      clearMark()
    }
  }, [api, udid, clearMark])

  useEffect(() => {
    const blur = () => endGesture()
    window.addEventListener('blur', blur)
    return () => window.removeEventListener('blur', blur)
  }, [])

  const onWheel = useEffectEvent((event: WheelEvent) => {
    const element = canvas.current
    if (!element || event.ctrlKey || event.metaKey || event.altKey) return
    if (!onInput || !description || down.current !== undefined) return
    const { points, pixels } = uprightSize(description)
    const shown = containedBox(contentBox(element), pixels)
    if (!shown) return
    event.preventDefault()
    const scale = shown.width / points.width
    let gesture = wheel.current
    if (gesture?.shape !== description) {
      liftWheel()
      const start = toDevice(event.clientX, event.clientY)
      if (!start) return
      gesture = { shape: description, start, last: start, dx: 0, dy: 0 }
      sendTouch({ type: 'touch', phase: 'down', x: start.x, y: start.y })
    }
    // The finger moves against the wheel, as a trackpad scrolls content.
    const dx = gesture.dx - event.deltaX / scale
    const dy = gesture.dy - event.deltaY / scale
    const position = { x: clamp(gesture.start.x + dx, points.width), y: clamp(gesture.start.y + dy, points.height) }
    clearTimeout(gesture.timer)
    wheel.current = { ...gesture, dx, dy, last: position, timer: setTimeout(liftWheel, WHEEL_LIFT_MS) }
    sendTouch({ type: 'touch', phase: 'move', ...position })
  })
  // A wheel gesture on the device must not also pan a zoomed view. Option-wheel pans the view instead.
  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const handleWheel = (event: WheelEvent) => onWheel(event)
    element.addEventListener('wheel', handleWheel, { passive: false })
    return () => element.removeEventListener('wheel', handleWheel)
  }, [])

  return (
    <>
      <canvas
        ref={canvas}
        className="sim-screen sim-live"
        role="img"
        aria-label={COPY.view(name)}
        tabIndex={onInput && description ? 0 : -1}
        data-input={onInput && description ? '' : undefined}
        data-orientation={description?.orientation}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onLostPointerCapture={onPointerUp}
        onBlur={releaseInput}
        onContextMenu={event => event.preventDefault()}
      />
      <span ref={touchMark} className="sim-touch-mark" hidden inert aria-hidden="true" />
      {agentVisual?.kind === 'tap' && (
        <span
          key={agentVisual.nonce}
          className="sim-agent-tap"
          data-hold={agentVisual.hold ? '' : undefined}
          style={{ left: agentVisual.x, top: agentVisual.y }}
          inert
          aria-hidden="true"
        />
      )}
      {agentVisual?.kind === 'swipe' && (
        <svg key={agentVisual.nonce} className="sim-agent-swipe" width={agentVisual.width} height={agentVisual.height} aria-hidden="true">
          <line x1={agentVisual.x1} y1={agentVisual.y1} x2={agentVisual.x2} y2={agentVisual.y2} className="sim-agent-swipe-line" />
          <circle cx={agentVisual.x1} cy={agentVisual.y1} r={4} className="sim-agent-swipe-start" />
          <circle cx={agentVisual.x2} cy={agentVisual.y2} r={5} className="sim-agent-swipe-end" />
        </svg>
      )}
    </>
  )
}
