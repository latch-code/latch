// No input is sent down the tool stream. A verified desktop holds one host.sock response open for a single
// sealed envelope. Only a receipt (never the envelope) remains for an idempotent repeat while the offer is live.
import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import { isNativeListener, type BrowserInputOffer, type BrowserInputResult } from '@latch-code/protocol'
import { sha256Hex } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import { originClass } from '../browser-broker.ts'
import { json, jsonBody, safeDecode } from '../http-util.ts'
import type { BrowserRouteDeps } from './browser.ts'
import type { Caller, CallerRequest, DeviceCaller, RouteContext } from './registry.ts'

const PATH = /^\/link\/api\/tasks\/([^/]+)\/browser-input$/u
const tabId = z.string().regex(/^brw_[A-Za-z0-9_-]{22}$/u)
const providerId = z.string().regex(/^bpv_[A-Za-z0-9_-]{22}$/u)
const handoffIdSchema = z.string().uuid()
const offerSchema = z.strictObject({
  providerId,
  tabId,
  handoffId: handoffIdSchema,
  sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u),
  origin: z
    .string()
    .max(512)
    .refine(value => {
      try {
        const url = new URL(value)
        return (
          url.origin === value
          && ['http:', 'https:'].includes(url.protocol)
          && (originClass(value) === 'loopback' || (url.protocol === 'https:' && originClass(value) === 'internet'))
        )
      } catch {
        return false
      }
    }),
  field: z.enum(['password', 'code', 'username']),
  publicKey: z.string().regex(/^[A-Za-z0-9+/]{563}=$/u),
  expiresAt: z.number().int().positive(),
})
type Offer = z.infer<typeof offerSchema>
const envelope = z.strictObject({
  handoffId: handoffIdSchema,
  tabId,
  requestId: z.string().uuid(),
  ciphertext: z.string().regex(/^[A-Za-z0-9+/]{512}$/u),
})
const receipt = z.strictObject({ providerId, handoffId: handoffIdSchema, result: z.enum(['filled', 'stale', 'unknown']) })
const stale = () => new AppError(409, 'browser-input-unavailable', '这次填写已结束，请在电脑上重新发起')
const forbidden = () => new AppError(403, 'browser-input-scope', '请通过具有全部数据和运行权限的已配对设备安全连接')
interface Pending {
  owner: DeviceCaller
  wait: ServerResponse
  offer: Offer
  timer: NodeJS.Timeout
  claim?: {
    deviceId: string
    requestId: string
    digest: string
    result: Promise<BrowserInputResult>
    finish: (outcome: BrowserInputResult) => void
  }
}

export function browserInput(context: RouteContext, { broker, readSession, projectOf }: BrowserRouteDeps) {
  const { devices, now } = context
  const slots = new Map<string, Pending>()
  function allowed(caller: Caller) {
    const listener = caller.connection.listener
    if (!caller.device || !(listener === 'lan-tls' || listener === 'tailnet-tls' || isNativeListener(listener))) return false
    const peer = devices.get(caller.device.id)
    return peer?.dataScope === 'all' && peer.scopes.includes('view') && peer.scopes.includes('run')
  }
  function recheck(caller: DeviceCaller) {
    context.recheck(caller, 'view')
    context.recheck(caller, 'run')
    if (!allowed(caller)) throw forbidden()
  }
  function live(owner: DeviceCaller, offer: Offer) {
    const tab = broker.tabsOf(offer.sessionId).find(item => item.tabId === offer.tabId)
    if (!tab || tab.loading || tab.control !== 'person' || offer.expiresAt <= now() || !broker.provides(owner.device.id, offer.providerId))
      return false
    if (
      !owner.credentialHash
      || !devices.streamAllowed(owner.device.id, owner.credentialHash)
      || !devices.get(owner.device.id)?.scopes.includes('admin')
    )
      return false
    try {
      return new URL(tab.url).origin === offer.origin
    } catch {
      return false
    }
  }
  function end(slot: Pending) {
    if (slots.get(slot.offer.handoffId) !== slot) return
    slots.delete(slot.offer.handoffId)
    clearTimeout(slot.timer)
    if (slot.claim) slot.claim.finish('unknown')
    else if (!slot.wait.destroyed && !slot.wait.writableEnded) slot.wait.end('{}')
  }
  function closeSession({ sessionId }: { sessionId: string }) {
    for (const slot of slots.values()) if (slot.offer.sessionId === sessionId) end(slot)
  }
  context.lifecycle.on('sessionArchived', closeSession)
  context.lifecycle.on('sessionDeleted', closeSession)
  context.lifecycle.on('hostStopping', () => {
    for (const slot of slots.values()) end(slot)
  })

  function audit(caller: DeviceCaller, offer: Offer, phase: 'open' | 'fill') {
    return context.audited({
      action: 'browser.input',
      actor: context.actorOf(caller),
      target: offer.sessionId,
      detail: { sessionId: offer.sessionId, tabId: offer.tabId, phase, originHash: sha256Hex(offer.origin) },
    })
  }

  async function desktop(owner: DeviceCaller, { path, req, res, method }: CallerRequest) {
    if (method !== 'POST') return false
    if (path === '/link/api/browser-provider/input-result') {
      const answer = receipt.parse(await jsonBody(req, 1024))
      context.recheck(owner, 'admin')
      const slot = slots.get(answer.handoffId)
      if (!slot?.claim || slot.offer.providerId !== answer.providerId || !broker.provides(owner.device.id, answer.providerId)) throw stale()
      slot.claim.finish(answer.result)
      json(res, { ok: true })
      return true
    }
    if (path !== '/link/api/browser-provider/input') return false
    context.limits.classC.take(owner.device.id)
    const offer = offerSchema.parse(await jsonBody(req, 4096))
    const { summary } = await readSession(owner, offer.sessionId)
    if (!projectOf(summary)) throw stale()
    context.recheck(owner, 'admin')
    if (!live(owner, offer) || offer.expiresAt > now() + 90_000) throw stale()
    await audit(owner, offer, 'open')
    context.recheck(owner, 'admin')
    if (!projectOf(summary) || !live(owner, offer) || slots.has(offer.handoffId) || res.destroyed || slots.size >= 64) throw stale()
    for (const slot of slots.values()) if (slot.offer.tabId === offer.tabId && !slot.claim) end(slot)
    const slot: Pending = { owner, offer, wait: res, timer: setTimeout(() => end(slot), offer.expiresAt - now()) }
    slot.timer.unref()
    slots.set(offer.handoffId, slot)
    res.once('close', () => {
      if (!slot.claim) end(slot)
    })
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store, no-transform' })
    res.flushHeaders()
    return true
  }

  function offerFor(caller: Caller, sessionId: string, id: string): BrowserInputOffer | undefined {
    if (!allowed(caller)) return
    for (const slot of slots.values()) {
      const { owner, offer, claim } = slot
      if (claim || offer.sessionId !== sessionId || offer.tabId !== id || !live(owner, offer)) continue
      const { handoffId, origin, field, publicKey, expiresAt } = offer
      return { handoffId, origin, field, publicKey, expiresAt }
    }
    return
  }

  async function remote({ path, method, caller, req, res }: CallerRequest) {
    const match = PATH.exec(path)
    if (!match || method !== 'POST') return false
    context.requireScope(caller, 'view')
    if (!allowed(caller)) throw forbidden()
    const deviceId = caller.device.id
    context.limits.classC.take(deviceId)
    const sessionId = safeDecode(match[1]!)
    const payload = envelope.parse(await jsonBody(req, 2048))
    const { summary } = await readSession(caller, sessionId)
    if (!projectOf(summary)) throw stale()
    recheck(caller)
    const slot = slots.get(payload.handoffId)
    if (!slot || slot.offer.sessionId !== sessionId || slot.offer.tabId !== payload.tabId) throw stale()
    const digest = sha256Hex(payload.ciphertext)
    if (!slot.claim) {
      if (!live(slot.owner, slot.offer)) throw stale()
      await audit(caller, slot.offer, 'fill')
      recheck(caller)
      if (!projectOf(summary) || res.destroyed || slots.get(payload.handoffId) !== slot || !live(slot.owner, slot.offer)) throw stale()
      if (!slot.claim) {
        if (slot.wait.destroyed || slot.wait.writableEnded) throw stale()
        let finish!: (outcome: BrowserInputResult) => void
        const result = new Promise<BrowserInputResult>(resolve => {
          finish = resolve
        })
        slot.claim = { deviceId, requestId: payload.requestId, digest, result, finish }
        slot.wait.end(JSON.stringify({ ciphertext: payload.ciphertext }))
      }
    }
    const claim = slot.claim
    if (claim.deviceId !== deviceId || claim.requestId !== payload.requestId || claim.digest !== digest) throw stale()
    // A lost or slow ack may arrive after this HTTP response. Keep the original claim until expiry.
    let timer: NodeJS.Timeout | undefined
    try {
      const result = await Promise.race([
        claim.result,
        new Promise<BrowserInputResult>(resolve => {
          timer = setTimeout(() => resolve('unknown'), 7_000)
          timer.unref()
        }),
      ])
      recheck(caller)
      json(res, { result })
    } finally {
      clearTimeout(timer)
    }
    return true
  }

  return { allowed, offerFor, remote, desktop }
}
