// The 设备 panel's live picture: one latch-simulator helper per device, shared by the panels watching it. When the last
// one leaves, capture stops at once and the helper stays attached for `lingerMs`, so a panel opened again soon does not
// wait for a new one; it ends after that, or when the device shuts down or the Host stops. Each watcher has its own
// small queue drained as its socket takes bytes; one that falls behind loses frames (and, for H.264, waits for the next
// keyframe), never memory. The H.264 configuration sent to the page declares that no picture is reordered
// (simulator-h264.ts). Frames go only to the watching panel's response: never to a log, the audit, the Host's SSE or
// disk.
import {
  SIMULATOR_INPUT_OWNERS,
  SIMULATOR_STREAM,
  type SimulatorInputOwner,
  type SimulatorLiveDescription,
  type SimulatorLiveEnd,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { lowDelayAvcConfig } from './simulator-h264.ts'
import { SimulatorHelper, type SimulatorStreamEvent, type StreamSettings } from './simulator-helper.ts'

/** What the live picture needs of a helper: the real wrapper in production, a stand-in in tests. */
export interface LiveSource {
  readonly capabilities: { frames: { available: true } | { available: false; reason: string } } | undefined
  /** False once it can no longer stream; left out, it is taken to be able to. */
  readonly alive?: boolean
  frames(settings: StreamSettings): AsyncGenerator<SimulatorStreamEvent, void, undefined>
  /**
   * Ends the running `frames()` even while it waits for a picture (a still screen sends none), which `return()` alone
   * cannot. Left out, the stream ends only by closing the source, so the source is never kept without a panel.
   */
  endFrames?(): void
  keyframe(): Promise<void>
  close(): Promise<void>
}
export type LiveAttach = (udid: string) => Promise<LiveSource>

/** The real helper, from `dist/native`. */
export const attachSimulatorHelper: LiveAttach = udid => SimulatorHelper.attach(udid)

/** Panels per device, and devices with a picture at once. */
const WATCHERS_PER_DEVICE = 2
const FEEDS_MAX = 4
/** What one watcher may hold unread: frames and bytes. */
const WATCHER_FRAMES = 4
const WATCHER_BYTES = 8 * 1024 * 1024
/** Sources kept attached with no panel, and how long one may take to stop its stream before it is closed instead. */
const PARKED_MAX = 4
const STREAM_STOP_MS = 2_000

export function liveMessage(type: number, timestamp: number, payload: Buffer): Buffer {
  const message = Buffer.allocUnsafe(SIMULATOR_STREAM.headerBytes + payload.length)
  message.writeUInt8(type, 0)
  message.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(timestamp))), 1)
  message.writeUInt32BE(payload.length, 9)
  payload.copy(message, SIMULATOR_STREAM.headerBytes)
  return message
}

/** A decoder reads the SPS only from this configuration: here it learns that it need not hold pictures back. */
function lowDelayConfig(config: string): string {
  const record = Buffer.from(config, 'base64')
  const rewritten = lowDelayAvcConfig(record)
  return rewritten === record ? config : rewritten.toString('base64')
}

/** The helper's description as the page reads it. */
export function liveDescription(event: Extract<SimulatorStreamEvent, { type: 'description' }>['description']): SimulatorLiveDescription {
  const orientation = event.orientation >= 1 && event.orientation <= 4 ? (event.orientation as 1 | 2 | 3 | 4) : 1
  return {
    codec: event.codec,
    ...(event.codecString ? { codecString: event.codecString } : {}),
    ...(event.config ? { config: event.codec === 'h264' ? lowDelayConfig(event.config) : event.config } : {}),
    width: event.width,
    height: event.height,
    points: { width: Math.round(event.sourceWidth / event.scale), height: Math.round(event.sourceHeight / event.scale) },
    source: { width: event.sourceWidth, height: event.sourceHeight },
    orientation,
  }
}

/** One panel's view of a feed: what it has not read yet. */
class Watcher {
  readonly frames: Buffer[] = []
  bytes = 0
  description: Buffer | undefined
  inputOwner: Buffer | undefined
  /** Frames are dropped until the next keyframe. */
  skipping = false
  ended: SimulatorLiveEnd | undefined
  endSent = false
  waiter: (() => void) | undefined

  wake(): void {
    const waiter = this.waiter
    this.waiter = undefined
    waiter?.()
  }
}

class Feed {
  readonly udid: string
  readonly settings: StreamSettings
  readonly watchers = new Set<Watcher>()
  source: LiveSource | undefined
  starting: Promise<void> | undefined
  iterator: AsyncGenerator<SimulatorStreamEvent, void, undefined> | undefined
  description: Buffer | undefined
  shape: SimulatorLiveDescription | undefined
  latestJpeg: Buffer | undefined
  ending = false
  keyframeAsked = false

  constructor(udid: string, settings: StreamSettings) {
    this.udid = udid
    this.settings = settings
  }
}

/** A source with no panel, attached and not capturing, until its timer closes it or a panel comes back. */
interface Parked {
  source: LiveSource
  timer: NodeJS.Timeout
}

/** A source whose stream is still being stopped. */
interface Parking {
  /** Settles once the source is parked or closed. */
  done: Promise<void>
  /** Close it at once instead of parking it. */
  discard(): void
}

export interface LiveWatch {
  /** The next message to write, or undefined once the stream has ended. */
  next(): Promise<Buffer | undefined>
  inputOwner(owner: SimulatorInputOwner): void
  close(): void
}

export class SimulatorLive {
  private readonly attach: LiveAttach | undefined
  private readonly lingerMs: number
  private readonly feeds = new Map<string, Feed>()
  /** By UDID, oldest first; neither these nor `parking` count as devices with a picture. */
  private readonly parked = new Map<string, Parked>()
  private readonly parking = new Map<string, Parking>()
  private stopped = false

  private readonly displayChanged: ((udid: string) => void) | undefined

  /**
   * `displayChanged`: told when a device's picture changes form (it turned), for input to follow. `lingerMs`: how long a
   * helper stays attached after its last panel left; 0 closes it at once.
   */
  constructor(options: { attach?: LiveAttach; displayChanged?: (udid: string) => void; lingerMs?: number } = {}) {
    this.attach = options.attach
    this.lingerMs = options.lingerMs ?? 0
    this.displayChanged = options.displayChanged
  }

  get offered(): boolean {
    return this.attach !== undefined
  }

  /** Devices with a live picture now. */
  watched(): string[] {
    return [...this.feeds.keys()]
  }

  /**
   * Starts watching a running, listed device. A second panel on the same device shares its stream when it asks for the
   * same settings; different settings are refused rather than silently ignored.
   */
  async watch(udid: string, settings: StreamSettings): Promise<LiveWatch> {
    if (!this.attach || this.stopped) throw new AppError(503, 'simulator-live-unavailable', '这台电脑上没有实时画面')
    let feed = this.feeds.get(udid)
    if (feed) {
      const same = feed.settings
      if (same.codec !== settings.codec || same.maxFps !== settings.maxFps || same.maxDimension !== settings.maxDimension)
        throw new AppError(409, 'simulator-live-busy', '这台设备的画面已按别的设置在播放')
      if (feed.watchers.size >= WATCHERS_PER_DEVICE) throw new AppError(429, 'simulator-live-busy', '这台设备的画面开得太多了')
    } else {
      if (this.feeds.size >= FEEDS_MAX) throw new AppError(429, 'simulator-live-busy', '同时播放的设备太多了')
      feed = new Feed(udid, settings)
      this.feeds.set(udid, feed)
    }
    const watcher = new Watcher()
    feed.watchers.add(watcher)
    if (feed.description) {
      watcher.description = feed.description
      if (feed.latestJpeg) {
        watcher.frames.push(feed.latestJpeg)
        watcher.bytes = feed.latestJpeg.length
      } else {
        watcher.skipping = feed.shape?.codec === 'h264'
        this.askKeyframe(feed)
      }
    }
    if (!feed.source && !feed.ending) {
      try {
        await (feed.starting ??= this.start(feed))
      } catch (error) {
        feed.watchers.delete(watcher)
        throw error
      }
    }
    const current = feed
    return {
      next: () => this.read(watcher),
      inputOwner: owner => {
        if (watcher.ended) return
        // One slot per panel; a slow reader only needs the latest ownership and never holds old changes.
        watcher.inputOwner = liveMessage(SIMULATOR_STREAM.control, 0, Buffer.from([SIMULATOR_INPUT_OWNERS.indexOf(owner)]))
        watcher.wake()
      },
      close: () => this.leave(current, watcher),
    }
  }

  /**
   * A panel's decoder needs a keyframe (it flushed on a still screen, or fell behind): the helper is asked once, for
   * every watcher of the device.
   */
  keyframe(udid: string): boolean {
    const feed = this.feeds.get(udid)
    if (!feed) return false
    this.askKeyframe(feed)
    return true
  }

  /** The device shut down: its feed ends, and so does a helper kept for it. */
  deviceEnded(udid: string): void {
    const feed = this.feeds.get(udid)
    if (feed) void this.end(feed, 'device')
    this.parking.get(udid)?.discard()
    void this.closeParked(udid)
  }

  async stop(): Promise<void> {
    this.stopped = true
    const parking = [...this.parking.values()]
    for (const { discard } of parking) discard()
    await Promise.allSettled([
      ...[...this.feeds.values()].map(feed => this.end(feed, 'host')),
      ...parking.map(({ done }) => done),
      ...[...this.parked.keys()].map(udid => this.closeParked(udid)),
    ])
  }

  private async start(feed: Feed): Promise<void> {
    const parking = this.parking.get(feed.udid)
    if (parking) {
      // The last panel has just left: its helper takes one stream at a time, so wait for that one to stop.
      await parking.done
      // Ended meanwhile (`end` took it out of the feeds): a helper parked just now stays for the next panel.
      if (feed.ending) throw new AppError(503, 'simulator-live-unavailable', '实时画面已关闭')
    }
    let source: LiveSource
    try {
      source = this.takeParked(feed.udid) ?? (await this.attach!(feed.udid))
    } catch {
      if (this.feeds.get(feed.udid) === feed) this.feeds.delete(feed.udid)
      throw new AppError(503, 'simulator-live-unavailable', '实时画面组件没有启动')
    }
    const frames = source.capabilities?.frames
    if (!frames?.available || this.stopped || feed.ending || feed.watchers.size === 0) {
      await source.close().catch(() => undefined)
      if (this.feeds.get(feed.udid) === feed) this.feeds.delete(feed.udid)
      if (frames && !frames.available)
        throw new AppError(409, 'simulator-live-unsupported', `这台设备没有实时画面：${frames.reason.slice(0, 128)}`)
      throw new AppError(503, 'simulator-live-unavailable', '实时画面已关闭')
    }
    feed.source = source
    feed.iterator = source.frames(feed.settings)
    void this.pump(feed)
  }

  private async pump(feed: Feed): Promise<void> {
    let reason: SimulatorLiveEnd = 'device'
    try {
      for (;;) {
        const step = await feed.iterator!.next()
        if (step.done || feed.ending) break
        this.dispatch(feed, step.value)
      }
    } catch {
      reason = 'failed'
    }
    await this.end(feed, feed.ending ? 'closed' : reason)
  }

  private dispatch(feed: Feed, event: SimulatorStreamEvent): void {
    if (event.type === 'description') {
      const shape = liveDescription(event.description)
      const message = liveMessage(SIMULATOR_STREAM.description, 0, Buffer.from(JSON.stringify(shape)))
      // The helper repeats the same description before every H.264 keyframe.
      if (feed.description?.equals(message)) return
      const previous = feed.shape
      if (
        previous
        && (previous.orientation !== shape.orientation
          || previous.source.width !== shape.source.width
          || previous.source.height !== shape.source.height
          || previous.points.width !== shape.points.width
          || previous.points.height !== shape.points.height)
      )
        this.displayChanged?.(feed.udid)
      feed.description = message
      feed.shape = shape
      feed.latestJpeg = undefined
      // A newer form makes everything unread before it stale; the helper sends one only before a keyframe.
      for (const watcher of feed.watchers) {
        watcher.frames.length = 0
        watcher.bytes = 0
        watcher.description = message
        watcher.skipping = shape.codec === 'h264'
        watcher.wake()
      }
      return
    }
    // The helper can fall back to JPEG even when all watchers requested H.264.
    if (!feed.shape) return
    if (feed.shape.codec === 'jpeg') {
      feed.keyframeAsked = false
      const message = liveMessage(SIMULATOR_STREAM.jpeg, event.timestamp, event.data)
      feed.latestJpeg = message
      for (const watcher of feed.watchers) {
        // JPEG frames stand alone. A slow viewer only needs the latest picture.
        watcher.frames[0] = message
        watcher.bytes = message.length
        watcher.wake()
      }
      return
    }
    if (event.keyframe) feed.keyframeAsked = false
    const type = event.keyframe ? SIMULATOR_STREAM.key : SIMULATOR_STREAM.delta
    let message: Buffer | undefined
    for (const watcher of feed.watchers) {
      if (watcher.skipping && !event.keyframe) continue
      watcher.skipping = false
      if (
        event.keyframe
        || watcher.frames.length >= WATCHER_FRAMES
        || watcher.bytes + SIMULATOR_STREAM.headerBytes + event.data.length > WATCHER_BYTES
      ) {
        // A keyframe replaces the whole unread chain. On overflow skip until one arrives.
        watcher.frames.length = 0
        watcher.bytes = 0
        if (!event.keyframe) {
          watcher.skipping = true
          this.askKeyframe(feed)
          continue
        }
      }
      message ??= liveMessage(type, event.timestamp, event.data)
      watcher.frames.push(message)
      watcher.bytes += message.length
      watcher.wake()
    }
  }

  private askKeyframe(feed: Feed): void {
    if (feed.keyframeAsked || !feed.source || feed.shape?.codec !== 'h264') return
    feed.keyframeAsked = true
    void feed.source.keyframe().catch(() => {
      feed.keyframeAsked = false
    })
  }

  private async read(watcher: Watcher): Promise<Buffer | undefined> {
    for (;;) {
      if (watcher.description) {
        const description = watcher.description
        watcher.description = undefined
        return description
      }
      if (watcher.inputOwner) {
        const owner = watcher.inputOwner
        watcher.inputOwner = undefined
        return owner
      }
      const frame = watcher.frames.shift()
      if (frame) {
        watcher.bytes -= frame.length
        return frame
      }
      if (watcher.ended) {
        if (watcher.endSent) return undefined
        watcher.endSent = true
        return liveMessage(SIMULATOR_STREAM.end, 0, Buffer.from(JSON.stringify({ reason: watcher.ended })))
      }
      await new Promise<void>(resolve => (watcher.waiter = resolve))
    }
  }

  private leave(feed: Feed, watcher: Watcher): void {
    watcher.ended ??= 'closed'
    watcher.endSent = true
    watcher.wake()
    feed.watchers.delete(watcher)
    if (feed.watchers.size > 0) return
    if (this.lingerMs > 0 && !this.stopped && !feed.ending && feed.source?.endFrames) this.park(feed, feed.source)
    else void this.end(feed, 'closed')
  }

  /** The last panel left: the stream stops now, and the source waits for the next panel. */
  private park(feed: Feed, source: LiveSource): void {
    const { udid } = feed
    feed.ending = true
    if (this.feeds.get(udid) === feed) this.feeds.delete(udid)
    let discarded = false
    let discard!: () => void
    const discarding = new Promise<void>(resolve => {
      discard = () => {
        discarded = true
        resolve()
      }
    })
    const deadline = setTimeout(discard, STREAM_STOP_MS)
    source.endFrames?.()
    const returned = feed.iterator!.return(undefined).then(
      () => undefined,
      () => undefined,
    )
    const settle = async () => {
      await Promise.race([returned, discarding])
      clearTimeout(deadline)
      if (discarded || source.alive === false) {
        await source.close().catch(() => undefined)
        await returned
      } else this.keep(udid, source)
      this.parking.delete(udid)
    }
    this.parking.set(udid, { done: settle(), discard })
  }

  private keep(udid: string, source: LiveSource): void {
    if (this.parked.size >= PARKED_MAX) void this.closeParked([...this.parked.keys()][0]!)
    const timer = setTimeout(() => void this.closeParked(udid), this.lingerMs)
    timer.unref()
    this.parked.set(udid, { source, timer })
  }

  /** The kept source of a device, no longer kept; one that has failed since is closed and not returned. */
  private takeParked(udid: string): LiveSource | undefined {
    const parked = this.parked.get(udid)
    if (!parked) return undefined
    clearTimeout(parked.timer)
    this.parked.delete(udid)
    if (parked.source.alive !== false) return parked.source
    void parked.source.close().catch(() => undefined)
    return undefined
  }

  private async closeParked(udid: string): Promise<void> {
    await this.takeParked(udid)
      ?.close()
      .catch(() => undefined)
  }

  /** The generator is returned and the helper closed, so it never streams to nobody. */
  private async end(feed: Feed, reason: SimulatorLiveEnd): Promise<void> {
    if (this.feeds.get(feed.udid) === feed) this.feeds.delete(feed.udid)
    for (const watcher of feed.watchers) {
      watcher.ended ??= reason
      watcher.wake()
    }
    if (feed.ending) return
    feed.ending = true
    const iterator = feed.iterator
    const source = feed.source
    // close() wakes a generator waiting for a frame, so its return() can finish.
    const returned = iterator?.return(undefined).catch(() => undefined)
    await source?.close().catch(() => undefined)
    await returned
  }
}
