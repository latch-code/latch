import type { ModelServiceOfferState } from '@latch-code/protocol'
import type { ModelServiceOffer } from '@latch-code/sdk'
import type { RegisteredModelService } from '@latch-code/core'

/** What an offer's `endpoint` said the last time it was read. `baseURL` only while running. */
export interface OfferReading {
  state: ModelServiceOfferState
  baseURL?: string
}

const ENDPOINT_TIMEOUT_MS = 2000
// Exactly `http://127.0.0.1:<port>` or `http://[::1]:<port>`, then an optional path: no userinfo, query or fragment,
// and checked on the raw text, because URL parsing would drop a default port or rewrite another spelling of loopback.
const LOOPBACK_ENDPOINT = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]{1,5})(\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,255})?$/u

/** The endpoint as given when it is an allowed loopback address; undefined for anything else. */
export function loopbackEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const match = LOOPBACK_ENDPOINT.exec(value)
  if (!match) return undefined
  const port = Number(match[1])
  if (port < 1 || port > 65_535 || match[1]!.startsWith('0')) return undefined
  try {
    const url = new URL(value)
    // An explicit port that is the scheme's default reads back as none: not explicit as the person would see it.
    if (url.port === '' || url.username || url.password || url.search || url.hash) return undefined
  } catch {
    return undefined
  }
  return value
}

/** Reads `endpoint` once, within 2 seconds: an error or a timeout is `stopped`, an address Latch does not take `invalid`. */
async function readOfferEndpoint(offer: Pick<ModelServiceOffer, 'endpoint'>): Promise<OfferReading> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const answer = await Promise.race([
      Promise.resolve().then(() => offer.endpoint({ signal: controller.signal })),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error('timed out'))
          reject(new Error('timed out'))
        }, ENDPOINT_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
    if (answer === undefined) return { state: 'stopped' }
    const baseURL = loopbackEndpoint(answer)
    return baseURL ? { state: 'running', baseURL } : { state: 'invalid' }
  } catch {
    return { state: 'stopped' }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const keyOf = (pluginId: string, id: string) => `${pluginId}\0${id}`

/**
 * The last reading of every offer, for synchronous callers. A reading belongs to the offer object it was taken from: a
 * plugin activated again registers new objects, so nothing it said before counts until it is read again.
 */
export class OfferStates {
  private readonly readings = new Map<string, { offer: object; reading: OfferReading; at: number }>()
  private sequence = 0
  private running: Promise<void> | undefined
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(
    private readonly offers: () => RegisteredModelService[],
    /** Called when a reading changed what an offer says. */
    private readonly changed: () => void,
    /** Called after every refresh pass completes, even when no offer endpoint changed. */
    private readonly onPass?: () => void,
  ) {}

  find(pluginId: string, id: string): RegisteredModelService | undefined {
    return this.offers().find(item => item.enabled && item.pluginId === pluginId && item.offer.id === id)
  }

  /** The cached reading of the offer now registered, or undefined when there is none yet. */
  cached(pluginId: string, id: string): OfferReading | undefined {
    const current = this.find(pluginId, id)
    const saved = current && this.readings.get(keyOf(pluginId, id))
    return saved && saved.offer === current.offer ? saved.reading : undefined
  }

  /** Every offer of an enabled plugin with its cached reading. */
  list(): Array<{ item: RegisteredModelService; reading: OfferReading | undefined }> {
    return this.offers()
      .filter(item => item.enabled)
      .map(item => ({ item, reading: this.cached(item.pluginId, item.offer.id) }))
  }

  /** Reads one offer now and keeps the reading, unless a later reading already landed. */
  async read(item: RegisteredModelService): Promise<OfferReading> {
    const at = ++this.sequence
    const reading = await readOfferEndpoint(item.offer)
    const key = keyOf(item.pluginId, item.offer.id)
    const before = this.readings.get(key)
    if (!before || before.at < at) {
      this.readings.set(key, { offer: item.offer, reading, at })
      if (!before || before.offer !== item.offer || before.reading.state !== reading.state || before.reading.baseURL !== reading.baseURL)
        this.changed()
    }
    return reading
  }

  /** Reads every offer; concurrent calls share one pass. */
  refresh(): Promise<void> {
    this.running ??= (async () => {
      try {
        const current = this.offers().filter(item => item.enabled)
        await Promise.all(current.map(item => this.read(item)))
        const live = new Set(current.map(item => keyOf(item.pluginId, item.offer.id)))
        for (const key of this.readings.keys()) if (!live.has(key)) this.readings.delete(key)
        this.onPass?.()
      } finally {
        this.running = undefined
      }
    })()
    return this.running
  }

  start(intervalMs = 10_000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.refresh().catch(() => {})
    }, intervalMs)
    this.timer.unref?.()
  }

  close(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }
}
