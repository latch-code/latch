import { SIMULATOR_STREAM, type SimulatorInputOwner, type SimulatorLiveDescription } from '@latch-code/protocol'
import type { HostApi } from '../../core/api.ts'
import { currentShell } from '../../core/shell.ts'
import { LiveReader, chooseCodec, parseDescription, parseOwner, streamQuery, type LiveMessage } from './live.ts'

const RECONNECTS = 3
const CONNECT_MS = 30_000
const DRAW_MS = 8_000
const QUIET_MS = 50
const KEYFRAME_MS = 1_000

/** For measuring a real device: what opening the picture took and what keeping it going cost. */
export interface LiveStats {
  /** From opening the current stream to its first drawn frame; absent until then. */
  firstFrameMs?: number
  /** Decoder flushes after a quiet gap, since watching began. */
  flushes: number
  /** Keyframe requests sent, since watching began. */
  keyframes: number
}

interface LiveDisplay {
  reset(): void
  owner(value: SimulatorInputOwner | undefined): void
  unavailable(reason: 'device' | 'disconnected' | { message: string }): void
  /** True only if the picture was actually drawn. */
  draw(shape: SimulatorLiveDescription, source: CanvasImageSource, width: number, height: number): boolean
  /** Called only when a value changes, never per frame. */
  stats?(stats: LiveStats): void
}

type Outcome = 'device' | 'retry' | 'jpeg' | { message: string }
const decoderError = new Error('decoder')

/** Shows the first frame's wait in a performance recording. Never lets a measuring failure end the stream. */
function measureFirstFrame(start: number, end: number) {
  try {
    if (typeof performance.measure === 'function') performance.measure('latch-simulator-first-frame', { start, end })
  } catch {
    // Only the recording goes without it.
  }
}

/** All decoder state belongs to one response. Closing it also retires any unfinished JPEG decodes. */
async function readPicture(
  api: HostApi,
  udid: string,
  codec: 'h264' | 'jpeg',
  attempt: AbortController,
  display: LiveDisplay,
  stats: LiveStats,
): Promise<Outcome> {
  const started = performance.now()
  const { signal } = attempt
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let current: SimulatorLiveDescription | undefined
  let decoder: VideoDecoder | undefined
  let waitingKey = true
  let lastAsked = -Infinity
  let keyframe: ReturnType<typeof setTimeout> | undefined
  let quiet: ReturnType<typeof setTimeout> | undefined
  let decodingJpeg = false
  let pendingJpeg: LiveMessage | undefined
  let latest: number | undefined
  let painted = false
  let deadline: ReturnType<typeof setTimeout> | undefined = setTimeout(() => attempt.abort(), CONNECT_MS)

  // A still screen can be quiet indefinitely. Only time out while an expected picture hasn't been drawn.
  const expectPicture = () => {
    deadline ??= setTimeout(() => attempt.abort(current?.codec === 'h264' ? decoderError : undefined), DRAW_MS)
  }
  const closeDecoder = () => {
    clearTimeout(quiet)
    clearTimeout(keyframe)
    keyframe = undefined
    pendingJpeg = undefined
    latest = undefined
    waitingKey = true
    if (decoder && decoder.state !== 'closed') decoder.close()
    decoder = undefined
  }
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(deadline)
      closeDecoder()
      void reader?.cancel().catch(() => undefined)
    },
    { once: true },
  )

  // Coalesce requests, but don't lose the final delta of a short gesture just because the last request was recent.
  const askKeyframe = () => {
    if (keyframe !== undefined) return
    keyframe = setTimeout(
      () => {
        keyframe = undefined
        lastAsked = performance.now()
        void fetch(api.url(`simulators/${udid}/keyframe`), {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal,
        }).catch(() => undefined)
        stats.keyframes++
        display.stats?.({ ...stats })
      },
      Math.max(0, lastAsked + KEYFRAME_MS - performance.now()),
    )
  }

  const drawn = (timestamp: number) => {
    clearTimeout(deadline)
    deadline = undefined
    if (latest === timestamp) clearTimeout(quiet)
    else expectPicture()
    if (painted) return
    painted = true
    const now = performance.now()
    stats.firstFrameMs = Math.round(now - started)
    display.stats?.({ ...stats })
    measureFirstFrame(started, now)
  }

  const decodeJpeg = async (message: LiveMessage) => {
    pendingJpeg = message
    if (decodingJpeg) return
    decodingJpeg = true
    while (pendingJpeg && !signal.aborted) {
      const shape = current
      const next = pendingJpeg
      pendingJpeg = undefined
      try {
        const bitmap = await createImageBitmap(new Blob([next.payload], { type: 'image/jpeg' }))
        try {
          if (shape && current === shape && !signal.aborted && display.draw(shape, bitmap, bitmap.width, bitmap.height))
            drawn(next.timestamp)
        } finally {
          bitmap.close()
        }
      } catch {
        // A later JPEG can still be drawn independently.
      }
    }
    decodingJpeg = false
  }

  const configure = (shape: SimulatorLiveDescription) => {
    if (!shape.codecString || !shape.config) return false
    try {
      decoder = new VideoDecoder({
        output: frame => {
          try {
            if (current === shape && !signal.aborted && display.draw(shape, frame, frame.displayWidth, frame.displayHeight))
              drawn(frame.timestamp)
          } finally {
            frame.close()
          }
        },
        error: () => {
          if (current === shape) attempt.abort(decoderError)
        },
      })
      decoder.configure({
        codec: shape.codecString,
        description: Uint8Array.from(atob(shape.config), character => character.charCodeAt(0)),
        optimizeForLatency: true,
      })
      return true
    } catch {
      return false
    }
  }

  const response = await fetch(api.url(`simulators/${udid}/stream?${streamQuery(codec)}`), {
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/octet-stream' },
    signal,
  })
  signal.throwIfAborted()
  if (!response.ok || !response.body) {
    const body: unknown = await response.json().catch(() => undefined)
    signal.throwIfAborted()
    const message = body && typeof body === 'object' && 'message' in body ? body.message : undefined
    return { message: typeof message === 'string' ? message : `HTTP ${response.status}` }
  }
  clearTimeout(deadline)
  deadline = undefined
  expectPicture()
  reader = response.body.getReader()
  const parser = new LiveReader()
  for (;;) {
    const { value, done } = await reader.read()
    signal.throwIfAborted()
    if (done) return 'retry'
    for (const message of parser.push(value)) {
      if (message.type === SIMULATOR_STREAM.description) {
        const shape = parseDescription(message.payload)
        if (!shape) return 'retry'
        if (current && JSON.stringify(current) === JSON.stringify(shape)) continue
        if (current) display.reset()
        closeDecoder()
        current = shape
        expectPicture()
        if (shape.codec === 'h264' && !configure(shape)) return 'jpeg'
        continue
      }
      if (message.type === SIMULATOR_STREAM.control) {
        const owner = parseOwner(message.payload)
        if (!owner) return 'retry'
        display.owner(owner)
        continue
      }
      if (message.type === SIMULATOR_STREAM.end) {
        const end: unknown = JSON.parse(new TextDecoder().decode(message.payload))
        const reason = end && typeof end === 'object' && 'reason' in end ? end.reason : undefined
        return reason === 'device' || reason === 'host' ? 'device' : 'retry'
      }
      if (!current || (message.type === SIMULATOR_STREAM.jpeg) !== (current.codec === 'jpeg')) return 'retry'
      expectPicture()
      latest = message.timestamp
      if (current.codec === 'jpeg') {
        void decodeJpeg(message)
        continue
      }
      if (decoder?.state !== 'configured') return 'jpeg'
      const key = message.type === SIMULATOR_STREAM.key
      if ((waitingKey && !key) || decoder.decodeQueueSize > 8) {
        waitingKey = true
        askKeyframe()
        continue
      }
      waitingKey = false
      clearTimeout(keyframe)
      keyframe = undefined
      try {
        decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: message.timestamp, data: message.payload }))
      } catch {
        return 'jpeg'
      }
      // A flush makes the next delta unusable. Only flush if the decoder still holds the last frame after a quiet gap.
      clearTimeout(quiet)
      const flushing = decoder
      quiet = setTimeout(() => {
        if (flushing.state !== 'configured') return
        waitingKey = true
        void flushing.flush().catch(() => undefined)
        stats.flushes++
        display.stats?.({ ...stats })
      }, QUIET_MS)
    }
  }
}

/** A decoder failure reopens in JPEG. Only an actual draw restores the reconnect budget. */
export function watchLiveScreen(api: HostApi, udid: string, display: LiveDisplay): () => void {
  let codec = chooseCodec(globalThis)
  let reconnects = 0
  let active: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const stats: LiveStats = { flushes: 0, keyframes: 0 }
  const attemptDisplay: LiveDisplay = {
    ...display,
    draw(...args) {
      const painted = display.draw(...args)
      if (painted) reconnects = 0
      return painted
    },
  }
  const connect = async () => {
    const attempt = new AbortController()
    active = attempt
    delete stats.firstFrameMs
    let outcome: Outcome
    try {
      outcome = await readPicture(api, udid, codec, attempt, attemptDisplay, stats)
    } catch {
      outcome = attempt.signal.reason === decoderError ? 'jpeg' : 'retry'
    } finally {
      attempt.abort()
      active = undefined
    }
    if (stopped) return
    display.owner(undefined)
    display.reset()
    if (outcome === 'device' || typeof outcome === 'object') {
      display.unavailable(outcome)
      return
    }
    if (outcome === 'jpeg' && codec === 'h264') codec = 'jpeg'
    else if (++reconnects > RECONNECTS) {
      display.unavailable('disconnected')
      return
    }
    retry = setTimeout(() => void connect(), 150)
  }
  const resume = currentShell()?.lifecycle?.onResume?.(() => active?.abort())
  display.owner(undefined)
  display.reset()
  void connect()
  return () => {
    stopped = true
    resume?.()
    clearTimeout(retry)
    active?.abort()
  }
}
