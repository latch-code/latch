import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react'
import {
  SIMULATOR_STREAM,
  type SimulatorGestureHint,
  type SimulatorInputEvent,
  type SimulatorInputOwner,
  type SimulatorLiveDescription,
} from '@latch-code/protocol'
import {
  LiveReader,
  chooseCodec,
  containedBox,
  deviceToPointer,
  parseDescription,
  parseOwner,
  pointerToDevice,
  streamQuery,
  uprightSize,
  uprightTransform,
} from './live.ts'
import { screenSize, type Zoom } from './zoom.ts'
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
  zoom: Zoom
  box: { width: number; height: number }
  pixelRatio: number
  /** The stream's state: the panel falls back to screenshots once it is unavailable. */
  onState: (state: LiveState, detail?: { reason?: string; size?: { width: number; height: number }; fps?: number }) => void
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
/** How long an H.264 stream stays quiet before the decoder is flushed to show its last frame. */
const QUIET_MS = 50
/** Reconnects after a stream ends that was not the device's doing, before falling back to screenshots. */
const RECONNECTS = 3

/**
 * The live picture: the Host's binary stream decoded with WebCodecs' `VideoDecoder` (H.264), or JPEG frames through
 * `createImageBitmap`, drawn upright on a canvas. A pointer on it is a finger: press, hold, drag; the wheel scrolls
 * with a short drag. Nothing here is kept: frames go straight to the canvas.
 */
export function DeviceScreen({ udid, name, zoom, box, pixelRatio, onState, onOwner, onInput, agentGesture }: DeviceScreenProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const touchMark = useRef<HTMLSpanElement>(null)
  const hideMark = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [agentVisual, setAgentVisual] = useState<
    | { kind: 'tap'; nonce: number; x: number; y: number; hold: boolean }
    | { kind: 'swipe'; nonce: number; x1: number; y1: number; x2: number; y2: number; width: number; height: number }
  >()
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
  const stateRef = useRef(onState)
  stateRef.current = onState
  const ownerRef = useRef(onOwner)
  ownerRef.current = onOwner
  const inputRef = useRef(onInput)
  inputRef.current = onInput

  const clearMark = () => {
    clearTimeout(hideMark.current)
    if (touchMark.current) touchMark.current.hidden = true
  }
  useLayoutEffect(() => {
    clearMark()
    setAgentVisual(undefined)
  }, [box.width, box.height, zoom, onInput !== undefined])

  // Visualise Agent tap / swipe coordinates on the live screen so the person sees exactly where the Agent acted.
  useEffect(() => {
    if (!agentGesture) return
    const shape = currentShape.current ?? description
    const element = canvas.current
    const stage = element?.parentElement
    if (!shape || !element || !stage) return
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
    const { gesture, nonce } = agentGesture
    let duration = AGENT_TAP_MS
    if (gesture.kind === 'tap') {
      const at = toStage({ x: gesture.x, y: gesture.y })
      if (!at) return
      duration = Math.max(AGENT_TAP_MS, (gesture.holdMs ?? 0) + 450)
      setAgentVisual({ kind: 'tap', nonce, x: at.x, y: at.y, hold: (gesture.holdMs ?? 0) > 500 })
    } else {
      const from = toStage({ x: gesture.fromX, y: gesture.fromY })
      const to = toStage({ x: gesture.toX, y: gesture.toY })
      if (!from || !to) return
      duration = Math.max(AGENT_SWIPE_MS, (gesture.durationMs ?? 300) + 550)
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
  }, [agentGesture, description])

  useEffect(() => {
    const controller = new AbortController()
    let codec = chooseCodec(globalThis as { VideoDecoder?: unknown })
    let reconnects = 0
    let decoder: VideoDecoder | undefined
    let current: SimulatorLiveDescription | undefined
    let waitingKey = true
    let decodingJpeg = false
    let pendingJpeg: Uint8Array<ArrayBuffer> | undefined
    let quiet: ReturnType<typeof setTimeout> | undefined
    let asked = 0
    const decoderError = new Error('decoder')
    /** At most once a second: the Host asks the helper for a keyframe for every panel on the device. */
    const askKeyframe = () => {
      if (performance.now() - asked < 1000) return
      asked = performance.now()
      void fetch(`/link/api/simulators/${udid}/keyframe`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: controller.signal,
      }).catch(() => undefined)
    }
    const frames: number[] = []
    const draw = (source: CanvasImageSource, sourceWidth: number, sourceHeight: number) => {
      const element = canvas.current
      const shape = current
      if (!element || !shape) return
      const upright = uprightSize(shape).pixels
      if (element.width !== upright.width || element.height !== upright.height) {
        element.width = upright.width
        element.height = upright.height
      }
      const context = element.getContext('2d')
      if (!context) return
      context.setTransform(...uprightTransform(shape))
      context.drawImage(source, 0, 0, sourceWidth, sourceHeight, 0, 0, shape.width, shape.height)
      reconnects = 0
      const now = performance.now()
      frames.push(now)
      while (frames.length && now - frames[0]! > 2000) frames.shift()
      element.dataset.fps = String(Math.round(frames.length / 2))
    }
    const decodeJpeg = async (payload: Uint8Array<ArrayBuffer>) => {
      pendingJpeg = payload
      if (decodingJpeg) return
      decodingJpeg = true
      while (pendingJpeg) {
        const shape = current
        const next = pendingJpeg
        pendingJpeg = undefined
        try {
          const bitmap = await createImageBitmap(new Blob([next], { type: 'image/jpeg' }))
          try {
            if (current === shape && !controller.signal.aborted) draw(bitmap, bitmap.width, bitmap.height)
          } finally {
            bitmap.close()
          }
        } catch {
          // A later JPEG can still be drawn independently.
        }
      }
      decodingJpeg = false
    }
    const closeDecoder = () => {
      if (decoder && decoder.state !== 'closed') decoder.close()
      decoder = undefined
    }
    const configure = async (shape: SimulatorLiveDescription, attempt: AbortController): Promise<boolean> => {
      closeDecoder()
      waitingKey = true
      if (shape.codec !== 'h264') return true
      if (!shape.codecString || !shape.config) return false
      const config: VideoDecoderConfig = {
        codec: shape.codecString,
        description: Uint8Array.from(atob(shape.config), character => character.charCodeAt(0)),
        optimizeForLatency: true,
      }
      const supported = await VideoDecoder.isConfigSupported(config).catch(() => undefined)
      if (!supported?.supported || controller.signal.aborted || attempt.signal.aborted) return false
      decoder = new VideoDecoder({
        output: frame => {
          try {
            if (current === shape && !controller.signal.aborted && !attempt.signal.aborted)
              draw(frame, frame.displayWidth, frame.displayHeight)
          } finally {
            frame.close()
          }
        },
        error: () => attempt.abort(decoderError),
      })
      decoder.configure(config)
      return true
    }

    const run = async (attempt: AbortController): Promise<'device' | 'retry' | 'jpeg' | 'stop'> => {
      const signal = AbortSignal.any([controller.signal, attempt.signal])
      const response = await fetch(`/link/api/simulators/${udid}/stream?${streamQuery(codec)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/octet-stream' },
        signal,
      })
      signal.throwIfAborted()
      if (!response.ok || !response.body) {
        const body = (await response.json().catch(() => undefined)) as { message?: string } | undefined
        signal.throwIfAborted()
        stateRef.current('unavailable', { reason: body?.message ?? `HTTP ${response.status}` })
        return 'stop'
      }
      const reader = response.body.getReader()
      const parser = new LiveReader()
      for (;;) {
        const { value, done } = await reader.read()
        signal.throwIfAborted()
        if (done) return 'retry'
        for (const message of parser.push(value)) {
          if (message.type === SIMULATOR_STREAM.description) {
            const shape = parseDescription(message.payload)
            if (!shape) return 'retry'
            // The helper repeats an unchanged description before keyframes: the decoder is kept for those.
            if (current && JSON.stringify(current) === JSON.stringify(shape) && (shape.codec === 'jpeg' || decoder?.state === 'configured'))
              continue
            current = shape
            pendingJpeg = undefined
            currentShape.current = shape
            clearMark()
            setDescription(shape)
            if (!(await configure(shape, attempt).catch(() => false))) return 'jpeg'
            signal.throwIfAborted()
            stateRef.current('live', { size: uprightSize(shape).device })
            continue
          }
          if (message.type === SIMULATOR_STREAM.control) {
            const owner = parseOwner(message.payload)
            if (!owner) return 'retry'
            ownerRef.current(owner)
            continue
          }
          if (message.type === SIMULATOR_STREAM.end) {
            const reason = (() => {
              try {
                return (JSON.parse(new TextDecoder().decode(message.payload)) as { reason?: string }).reason
              } catch {
                return undefined
              }
            })()
            return reason === 'device' || reason === 'host' ? 'device' : 'retry'
          }
          if (message.type === SIMULATOR_STREAM.jpeg) {
            // Keep just the newest waiting frame so a still screen can settle on it.
            void decodeJpeg(message.payload)
            continue
          }
          if (!decoder || decoder.state !== 'configured') continue
          const key = message.type === SIMULATOR_STREAM.key
          if (waitingKey && !key) {
            askKeyframe()
            continue
          }
          waitingKey = false
          // A decoder that falls behind skips to the next keyframe rather than holding frames.
          if (decoder.decodeQueueSize > 8) {
            waitingKey = true
            askKeyframe()
            continue
          }
          try {
            decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: message.timestamp, data: message.payload }))
          } catch {
            return 'jpeg'
          }
          // The decoder holds its last frame until more arrive; a screen that stops changing sends no more, so after a
          // short quiet the decoder is flushed to show it. After a flush it needs a keyframe, which is asked for.
          clearTimeout(quiet)
          const flushing = decoder
          quiet = setTimeout(() => {
            if (flushing.state !== 'configured') return
            waitingKey = true
            void flushing.flush().catch(() => undefined)
          }, QUIET_MS)
        }
      }
    }

    void (async () => {
      stateRef.current('connecting')
      ownerRef.current(undefined)
      for (;;) {
        const attempt = new AbortController()
        let outcome: Awaited<ReturnType<typeof run>>
        try {
          outcome = await run(attempt)
        } catch {
          if (controller.signal.aborted) return
          outcome = attempt.signal.reason === decoderError ? 'jpeg' : 'retry'
        } finally {
          // Closing the failed response lets the Host release the old codec before the next request.
          attempt.abort()
        }
        if (controller.signal.aborted) return
        current = undefined
        pendingJpeg = undefined
        closeDecoder()
        ownerRef.current(undefined)
        clearMark()
        if (outcome === 'stop' || outcome === 'device') {
          if (outcome === 'device') stateRef.current('unavailable', { reason: COPY.stopped })
          return
        }
        if (outcome === 'jpeg' && codec === 'h264') codec = 'jpeg'
        else if (++reconnects > RECONNECTS) {
          stateRef.current('unavailable', { reason: COPY.disconnected })
          return
        }
        await new Promise(resolve => setTimeout(resolve, 150))
        if (controller.signal.aborted) return
      }
    })()
    return () => {
      controller.abort()
      pendingJpeg = undefined
      clearTimeout(quiet)
      clearTimeout(wheel.current?.timer)
      clearMark()
      closeDecoder()
    }
  }, [udid])

  // ── Pointer and wheel: one finger ──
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
    if (!element || !description) return undefined
    const upright = uprightSize(description)
    return pointerToDevice({ x: clientX, y: clientY }, contentBox(element), upright.points, upright.pixels)
  }
  const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value))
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
  const onWindowBlur = useEffectEvent(releaseInput)
  useEffect(() => {
    const blur = () => onWindowBlur()
    window.addEventListener('blur', blur)
    return () => window.removeEventListener('blur', blur)
  }, [])

  const onWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (!onInput || !description || down.current !== undefined) return
    const { points, pixels } = uprightSize(description)
    const shown = containedBox(contentBox(event.currentTarget), pixels)
    if (!shown) return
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
  }

  // Zoom is by the device's own pixels (1:1 is one device pixel per screen pixel), whatever size the stream is encoded at.
  const upright = description ? uprightSize(description).device : { width: 0, height: 0 }
  const size = screenSize(zoom, upright, box, pixelRatio)
  return (
    <>
      <canvas
        ref={canvas}
        className="sim-screen sim-live"
        role="img"
        aria-label={COPY.view(name)}
        tabIndex={onInput ? 0 : -1}
        data-input={onInput ? '' : undefined}
        data-orientation={description?.orientation}
        style={
          upright.width === 0
            ? { visibility: 'hidden' }
            : zoom === 'fit'
              ? { aspectRatio: `${upright.width} / ${upright.height}`, width: size.width, height: size.height }
              : { width: size.width, height: size.height, maxWidth: 'none', maxHeight: 'none' }
        }
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onLostPointerCapture={onPointerUp}
        onBlur={releaseInput}
        onWheel={onWheel}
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
