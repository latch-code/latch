'use strict'

const { createHash } = require('node:crypto')
const { workAgents } = require('./computers.cjs')
const { readRequestBody } = require('./proxy.cjs')
const { defineCopy } = require('./locale.cjs')

const ROOM = /^rm_[A-Za-z0-9_-]{22}$/u
const MSG = /^rmsg_[A-Za-z0-9_-]{16,32}$/u
const HOST = /^[a-z2-7]{52}$/u
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const HEX64 = /^[a-f0-9]{64}$/u
const DEVICE = /^dev_[A-Za-z0-9_-]{22}$/u
const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
const RETRY_WINDOW = 7 * 24 * 60 * 60 * 1000
const MAX_BATCH = 8
const REPLY_TEXT_MAX = 12_000
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
const STATUS = new Set(['unknown', 'running', 'waiting-approval', ...TERMINAL])
const ACTIVE_STREAM = new Set(['running', 'waiting-approval'])
const LIVE_TEXT_MAX = 8_000
const LIVE_ACTIVITY_MAX = 80
const CTRL_ACTIVITY = /[\u0000-\u001f\u007f]/gu

const sha256Hex = value => createHash('sha256').update(value).digest('hex')

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)
const agent = value => typeof value === 'string' && value.startsWith('agt_') && UUID.test(value.slice(4))
const validText = text => typeof text === 'string' && text.length > 0 && text.length <= 4000 && text.trim() === text
const validTarget = value => value && agent(value.customAgentId) && matches(HOST, value.hostId) && agent(value.agentId)
const sameTarget = (a, b) => a.hostId === b.hostId && a.agentId === b.agentId && a.customAgentId === b.customAgentId

const copy = defineCopy(
  {
    forbidden: '请在本机聊天室中操作。',
    gesture: '请点按聊天室里的操作按钮。',
    invalid: '这条跨机投递无效，请重新打开聊天室。',
    source: '本机聊天室或工作电脑绑定已变化，请刷新聊天室。',
    unavailable: '无法核对工作电脑的连接、设备权限或目标 Agent，请检查连接与配置。',
    unknown: '尚未确认发送结果。请刷新状态，或重试同一条投递。',
    expired: '已超过七天的安全重试期限，请在目标电脑核对原消息。',
    missing: '目标电脑尚无可打开的这次投递记录。',
    removed: '工作电脑已移除这条投递的记录，请到目标电脑核对。',
  },
  {
    forbidden: 'Use the chat room on this computer.',
    gesture: 'Click the action in the chat room.',
    invalid: 'This remote turn is invalid. Reopen the chat room.',
    source: 'The chat room or its computer binding changed. Refresh the chat room.',
    unavailable: 'Check the work computer connection, its device permissions and the selected Agent.',
    unknown: 'Delivery is unconfirmed. Refresh the status or retry the same turn.',
    expired: 'The seven-day retry window has passed. Check the original message on the work computer.',
    missing: 'The work computer has no conversation to open for this turn yet.',
    removed: 'The work computer removed this turn’s receipt. Check the conversation there.',
  },
)

const fail = (error, message) => ({ ok: false, error, message })

/**
 * A room remote turn is delivered over the target computer's own authenticated proxy (pinned HTTPS or managed SSH tunnel).
 * Only bounded receipt fields returned by `/agent-deliveries` may enter the local Host.
 */
async function deliveryRequest(proxy, hostId, method, suffix, body, timeoutMs = 30_000) {
  const url = 'latch://h-' + hostId + '/link/api/agent-deliveries' + suffix
  const response = await proxy.handle(
    new Request(url, {
      method,
      headers: body ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    AbortSignal.timeout(timeoutMs),
  )
  const bytes = await readRequestBody(response, 256 * 1024)
  const json = bytes && JSON.parse(bytes.toString('utf8'))
  return { status: response.status, json }
}

/** Verify the destination delivery receipt strictly matches the exact turn before accepting any reference. */
function evidence(receipt, mention) {
  const remote = receipt.message.remote
  if (
    mention?.requestId !== receipt.dispatchId
    || mention.initiator !== 'person'
    || (mention.sourceAgentId !== undefined && mention.sourceAgentId !== 'general')
    || mention.text !== receipt.promptText
    || mention.targetAgentId !== remote.agentId
    || !matches(UUID, mention.id)
    || (remote.mentionId && remote.mentionId !== mention.id)
  )
    return undefined
  const status = mention.status === 'sending' ? 'unknown' : mention.status
  const sessionId = mention.targetSessionId
  const messageId = TERMINAL.has(status) ? mention.reply?.messageId : undefined
  if (
    !STATUS.has(status)
    || (sessionId !== undefined && !matches(REF, sessionId))
    || (remote.sessionId && remote.sessionId !== sessionId)
    || (messageId !== undefined && !matches(REF, messageId))
    || (remote.messageId && remote.messageId !== messageId)
  )
    return undefined
  // Only accept reply text once the turn has definitively COMPLETED with a verified reply messageId.
  const replyText =
    receipt.syncRemoteReplies === true && status === 'completed' && messageId !== undefined && typeof mention.reply?.text === 'string'
      ? mention.reply.text.length > REPLY_TEXT_MAX
        ? mention.reply.text.slice(0, REPLY_TEXT_MAX)
        : mention.reply.text
      : undefined
  return {
    status,
    mentionId: mention.id,
    ...(sessionId ? { sessionId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(replyText !== undefined ? { replyText } : {}),
  }
}

/** Extract bounded ephemeral live progress (`activity`, `toolCount`, `text`) for active remote turns only. */
function liveEvidence(receipt, mention) {
  const status = mention?.status === 'sending' ? 'unknown' : mention?.status
  if (!ACTIVE_STREAM.has(status) || !mention?.live || typeof mention.live !== 'object') return undefined
  const rawActivity = typeof mention.live.activity === 'string' ? mention.live.activity.replace(CTRL_ACTIVITY, '').trim() : ''
  const liveActivity = rawActivity ? rawActivity.slice(0, LIVE_ACTIVITY_MAX) : undefined
  const toolCount =
    Number.isInteger(mention.live.toolCount) && mention.live.toolCount > 0 && mention.live.toolCount <= 10_000
      ? mention.live.toolCount
      : undefined
  const rawText =
    receipt.syncRemoteReplies === true && typeof mention.live.text === 'string' && mention.live.text.length > 0
      ? mention.live.text.length > LIVE_TEXT_MAX
        ? mention.live.text.slice(0, LIVE_TEXT_MAX)
        : mention.live.text
      : undefined
  if (liveActivity === undefined && toolCount === undefined && rawText === undefined) return undefined
  return {
    ...(rawText !== undefined ? { text: rawText } : {}),
    ...(liveActivity !== undefined ? { liveActivity } : {}),
    ...(toolCount !== undefined ? { toolCount } : {}),
  }
}

/**
 * Orchestrates cross-computer (HTTPS & SSH tunnel) turns in Agent Chat Rooms while preserving strict Host isolation:
 * local Host never touches remote credentials; members the user invited into a room dispatch directly via each
 * destination's own proxy (into a detached room session when the destination supports `agentDeliveryRoom`), stream
 * bounded ephemeral live progress into local memory, support real remote cancellation, and record only bounded receipt
 * observations back into the local room.
 */
function createRoomDelegationHandler({ senderOf, gestureOf, localRequest, proxyFor, featuresFor, openSession, now = Date.now }) {
  /** @type {Map<string, { callers: Set<() => boolean>, promise: Promise<{ ok: boolean, error?: string, message?: string }> }>} */
  const inFlightRefresh = new Map()
  /** @type {Map<string, { callers: Set<() => boolean>, promise: Promise<{ ok: boolean, error?: string, message?: string }> }>} */
  const inFlightDispatch = new Map()
  /** @type {Map<string, Promise<any>>} */
  const inFlightProbes = new Map()
  /** @type {Map<string, { proxy: any, live: boolean, room: boolean, cancel: boolean }>} */
  const hostCapabilities = new Map()
  /** @type {Map<string, string>} */
  const lastLivePosted = new Map()

  const capabilitiesOf = (hostId, proxy) => {
    const cached = hostCapabilities.get(hostId)
    if (cached && cached.proxy === proxy) return cached
    const external = typeof featuresFor === 'function' ? featuresFor(hostId) : undefined
    if (external && typeof external === 'object') {
      return {
        proxy,
        live: external.live === true,
        room: external.room === true,
        cancel: external.cancel === true,
      }
    }
    return { proxy, live: false, room: false, cancel: false }
  }

  const recordCapabilities = (hostId, proxy, snapshot) => {
    const features = snapshot?.catalog?.features
    hostCapabilities.set(hostId, {
      proxy,
      live: features?.agentDeliveryLive === true,
      room: features?.agentDeliveryRoom === true,
      cancel: features?.agentDeliveryCancel === true,
    })
  }

  const probeHost = (hostId, proxy) => {
    const existing = inFlightProbes.get(hostId)
    if (existing) return existing
    const pending = Promise.resolve()
      .then(() => proxy.probe())
      .catch(() => undefined)
      .finally(() => {
        if (inFlightProbes.get(hostId) === pending) inFlightProbes.delete(hostId)
      })
    inFlightProbes.set(hostId, pending)
    return pending
  }

  const dedupe = (map, action, roomId, messageId, current) => async () => {
    if (!current()) return fail('forbidden', copy.forbidden)
    if (!matches(ROOM, roomId) || !matches(MSG, messageId)) return fail('invalid', copy.invalid)
    const key = `${roomId}\u0000${messageId}`
    let entry = map.get(key)
    if (entry) {
      entry.callers.add(current)
      try {
        const result = await entry.promise
        return current() ? result : fail('source-changed', copy.source)
      } finally {
        entry.callers.delete(current)
      }
    }
    const callers = new Set([current])
    const anyCurrent = () => {
      for (const check of callers) if (check()) return true
      return false
    }
    const promise = runOne(anyCurrent, () => false, action, roomId, messageId, true).finally(() => {
      if (map.get(key)?.promise === promise) map.delete(key)
    })
    entry = { callers, promise }
    map.set(key, entry)
    try {
      const result = await promise
      return current() ? result : fail('source-changed', copy.source)
    } finally {
      callers.delete(current)
    }
  }
  const refreshDeduped = (current, roomId, messageId) => dedupe(inFlightRefresh, 'refresh', roomId, messageId, current)()
  const dispatchDeduped = (current, roomId, messageId) => dedupe(inFlightDispatch, 'retry', roomId, messageId, current)()
  const handler = async (event, action, roomId, input) => {
    const frame = event.senderFrame
    const current = () => frame && event.senderFrame === frame && senderOf(event)?.kind === 'full'
    if (action === 'dispatch') {
      return dispatchBatch(current, () => gestureOf(event), roomId, input)
    }
    if (action === 'refresh') return refreshDeduped(current, roomId, input)
    if (action === 'retry') {
      if (!current()) return fail('forbidden', copy.forbidden)
      if (!matches(ROOM, roomId) || !matches(MSG, input)) return fail('invalid', copy.invalid)
      if (!gestureOf(event)) return fail('gesture-required', copy.gesture)
      return dispatchDeduped(current, roomId, input)
    }
    return runOne(current, () => gestureOf(event), action, roomId, input, false)
  }
  handler.refresh = (roomId, messageId, current = () => true) => refreshDeduped(current, roomId, messageId)
  handler.autoDispatch = (roomId, messageId, current = () => true) => dispatchDeduped(current, roomId, messageId)
  return handler

  async function loadReceipt(roomId, messageId, dispatch) {
    const path = `/link/api/agent-rooms/${roomId}/messages/${messageId}/remote`
    const read = await localRequest('GET', path + (dispatch ? '?dispatch=1' : ''))
    if (read.status !== 200 || read.json?.message?.id !== messageId) return undefined
    const receipt = read.json
    if (!matches(UUID, receipt.dispatchId) || !validTarget(receipt.message?.remote) || !validText(receipt.promptText)) return undefined
    const promptHash = matches(HEX64, receipt.promptHash) ? receipt.promptHash : sha256Hex(receipt.promptText)
    return { path, receipt: { ...receipt, promptHash } }
  }

  async function dispatchBatch(current, gesture, roomId, input) {
    if (!current()) return fail('forbidden', copy.forbidden)
    if (!matches(ROOM, roomId) || !Array.isArray(input) || input.length === 0 || input.length > MAX_BATCH) {
      return fail('invalid', copy.invalid)
    }
    const messageIds = [...new Set(input)]
    if (!messageIds.every(id => matches(MSG, id))) return fail('invalid', copy.invalid)
    if (!gesture()) return fail('gesture-required', copy.gesture)

    // Fan out across all remote/SSH computers concurrently with zero redundant modal confirmations:
    // the user explicitly invited these members into the room and authored this turn.
    const results = await Promise.all(messageIds.map(msgId => dispatchDeduped(current, roomId, msgId)))
    const anyOk = results.some(r => r.ok)
    if (anyOk) return { ok: true }
    return results[0] ?? fail('delivery-unknown', copy.unknown)
  }

  async function runOne(current, gesture, action, roomId, messageId, preauthorized) {
    const isPreauthorized = Boolean(preauthorized)
    const invalid = () => fail('invalid', copy.invalid)
    const changed = () => fail('source-changed', copy.source)
    const unavailable = () => fail('work-computer-unavailable', copy.unavailable)
    if (!current()) return fail('forbidden', copy.forbidden)
    if (!matches(ROOM, roomId) || !['retry', 'refresh', 'open', 'cancel'].includes(action) || !matches(MSG, messageId)) return invalid()
    const writing = action === 'retry'
    const cancelling = action === 'cancel'
    if (action !== 'refresh' && !isPreauthorized && !gesture()) return fail('gesture-required', copy.gesture)

    try {
      const loaded = await loadReceipt(roomId, messageId, writing)
      if (!loaded || !current()) return changed()
      let { receipt } = loaded
      const { path } = loaded
      const target = receipt.message.remote
      const { hostId, agentId } = target
      const text = receipt.promptText
      const { dispatchId, promptHash } = receipt
      const proxy = proxyFor(hostId)
      const stillHere = () => current() && proxy && proxyFor(hostId) === proxy
      const liveKey = `${roomId}\u0000${messageId}`

      const probe = writing && proxy ? await probeHost(hostId, proxy) : undefined
      if (!current() || proxyFor(hostId) !== proxy) return changed()
      const snapshot = probe?.state === 'online' ? probe.snapshot : undefined
      if (snapshot) recordCapabilities(hostId, proxy, snapshot)
      const agents = workAgents(snapshot, hostId)
      const destination = agents?.find(entry => entry.id === agentId)
      const online = !!agents && matches(DEVICE, snapshot.device.id) && snapshot.catalog.features.agentDelivery === true

      const check = row =>
        row?.dispatchId === dispatchId
        && matches(UUID, dispatchId)
        && row.message?.id === messageId
        && row.promptText === text
        && (!row.promptHash || row.promptHash === promptHash)
        && row.message.remote
        && sameTarget(row.message.remote, target)

      const reload = async (dispatch = false) => {
        const read = await localRequest('GET', path + (dispatch ? '?dispatch=1' : ''))
        if (read.status !== 200 || !check(read.json) || !current()) return false
        receipt = {
          ...read.json,
          promptHash: matches(HEX64, read.json.promptHash) ? read.json.promptHash : sha256Hex(read.json.promptText),
        }
        return true
      }

      const patch = async fields => {
        const before = receipt.message.remote
        const sameRemote = Object.entries(fields).every(([key, value]) =>
          key === 'replySyncPending' ? Boolean(receipt.replySyncPending) === value : key === 'replyText' || before[key] === value,
        )
        const sameText = fields.replyText === undefined || receipt.message.text === fields.replyText
        if (sameRemote && sameText) return true
        if (!current()) return false
        const result = await localRequest('PATCH', path, { baseRevision: before.revision, ...fields })
        if (result.status !== 200 || !check({ dispatchId, promptText: text, promptHash, message: result.json?.message })) return false
        receipt = {
          dispatchId,
          promptText: text,
          promptHash,
          ...(typeof receipt.roomTitle === 'string' ? { roomTitle: receipt.roomTitle } : {}),
          message: result.json.message,
          ...(receipt.syncRemoteReplies ? { syncRemoteReplies: true } : {}),
        }
        return true
      }

      if ((writing && !online) || !stillHere()) {
        if (writing && current() && !snapshot && receipt.message.remote.status === 'prepared') {
          await patch({ status: 'offline' })
        }
        return unavailable()
      }

      const deviceId = proxy.deviceId()
      const sameDevice = () => stillHere() && proxy.deviceId() === deviceId
      if (
        !matches(DEVICE, deviceId)
        || (writing && deviceId !== snapshot.device.id)
        || (receipt.message.remote.deviceId && receipt.message.remote.deviceId !== deviceId)
      ) {
        return unavailable()
      }

      const caps = capabilitiesOf(hostId, proxy)
      const mentionSuffix = (allowLive = false) => {
        const params = []
        if (receipt.syncRemoteReplies === true) params.push('includeReply=1')
        if (allowLive && caps.live) params.push('includeLive=1')
        return '/by-request/' + dispatchId + (params.length ? '?' + params.join('&') : '')
      }
      const readMention = (allowLive = false) => deliveryRequest(proxy, hostId, 'GET', mentionSuffix(allowLive))

      const pushLive = async mention => {
        const live = liveEvidence(receipt, mention)
        if (!live || !sameDevice()) return
        const sig = JSON.stringify(live)
        if (lastLivePosted.get(liveKey) === sig) return
        lastLivePosted.set(liveKey, sig)
        await localRequest('POST', path + '/live', live).catch(() => {})
      }

      /**
       * @param {any} mention
       * @param {Record<string, unknown>} [extra]
       */
      const present = async (mention, extra) => {
        const values = evidence(receipt, mention)
        if (!values || !sameDevice()) return changed()
        const settled = receipt.replySyncPending && values.status === 'completed' && values.replyText === undefined
        if (!(await patch({ ...values, ...(settled ? { replySyncPending: false } : {}), ...extra }))) return changed()
        if (TERMINAL.has(values.status)) {
          lastLivePosted.delete(liveKey)
        } else if (action === 'refresh' || writing) {
          await pushLive(mention)
        }
        if (action === 'open') {
          if (!values.sessionId || !sameDevice() || !(await reload()) || !sameDevice()) return fail('no-receipt', copy.missing)
          const anchor = values.messageId ?? mention.targetMessageId
          return openSession(hostId, values.sessionId, matches(REF, anchor) ? anchor : undefined)
        }
        return { ok: true }
      }

      if (cancelling) {
        if (!receipt.message.remote.deviceId) return fail('no-receipt', copy.missing)
        if (TERMINAL.has(receipt.message.remote.status)) return { ok: true }
        const cancelled = await deliveryRequest(proxy, hostId, 'POST', '/by-request/' + dispatchId + '/cancel', undefined, 15_000).catch(
          () => undefined,
        )
        if (!sameDevice()) return unavailable()
        if (cancelled?.status === 200) {
          lastLivePosted.delete(liveKey)
          return await present(cancelled.json)
        }
        if (cancelled?.status === 404) {
          const fallback = await readMention(false).catch(() => undefined)
          if (sameDevice() && fallback?.status === 200) return await present(fallback.json)
        }
        return unavailable()
      }

      // Fast path: an unclaimed `prepared` or `offline` turn has never put a byte on the wire for `dispatchId`,
      // so skip the guaranteed-404 `by-request` SSH round-trip and claim + mark `unknown` in a single atomic PATCH!
      const prior = receipt.message.remote
      const neverClaimed = !prior.deviceId && (prior.status === 'prepared' || prior.status === 'offline')
      let mayRetryUnknown = false

      if (!neverClaimed) {
        const lookup = await readMention(action === 'refresh')
        if (!sameDevice()) return unavailable()
        if (lookup.status === 200) {
          if (!evidence(receipt, lookup.json)) return changed()
          mayRetryUnknown = writing && lookup.json.status === 'unknown' && lookup.json.canRetry === true
          if (!mayRetryUnknown) return await present(lookup.json)
        } else if (lookup.status !== 404 || lookup.json?.error !== 'agent-mention-missing') {
          return unavailable()
        }
      }

      if (!writing) return fail('no-receipt', copy.missing)
      if (!destination || !sameDevice()) return changed()
      if (TERMINAL.has(prior.status) || prior.sessionId || (prior.mentionId && !mayRetryUnknown)) return fail('no-receipt', copy.missing)

      const timeLeft = () => {
        const age = now() - Date.parse(receipt.message.at)
        return Number.isFinite(age) && age >= 0 ? RETRY_WINDOW - age : 0
      }
      if (timeLeft() <= 0) return fail('retry-expired', copy.expired)

      // Persist uncertainty (and device claim for first attempt) in ONE atomic PATCH before putting a byte on the wire
      // so crash/sleep recovers cleanly via `by-request` with zero redundant probes or reloads.
      const preWirePatch = neverClaimed ? { status: 'unknown', deviceId } : { status: 'unknown' }
      if (!(await patch(preWirePatch)) || !sameDevice()) return changed()
      if (receipt.message.remote.status !== 'unknown' || receipt.message.remote.deviceId !== deviceId) return changed()

      const timeoutMs = Math.min(30_000, timeLeft())
      if (timeoutMs <= 0) return fail('retry-expired', copy.expired)
      const supportsRoomDelivery = snapshot.catalog?.features?.agentDeliveryRoom === true
      const roomTitle =
        typeof receipt.roomTitle === 'string' && receipt.roomTitle.trim().length > 0 ? receipt.roomTitle.trim().slice(0, 80) : undefined
      const sent = await deliveryRequest(
        proxy,
        hostId,
        'POST',
        '?receipt=reference',
        {
          requestId: dispatchId,
          target: { kind: 'agent', customAgentId: agentId },
          text,
          ...(supportsRoomDelivery ? { room: { id: roomId, ...(roomTitle ? { title: roomTitle } : {}) } } : {}),
        },
        timeoutMs,
      ).catch(() => undefined)
      if (!sameDevice()) return unavailable()
      if (sent && sent.status >= 200 && sent.status < 300) {
        if (receipt.syncRemoteReplies === true && TERMINAL.has(sent.json?.status) && !sent.json?.reply?.text) {
          const withReply = await readMention(false).catch(() => undefined)
          if (sameDevice() && withReply?.status === 200) return await present(withReply.json)
          if (sent.json?.status === 'completed') {
            return await present(sent.json, { replySyncPending: true })
          }
        }
        return await present(sent.json)
      }
      const recovered = await readMention(false).catch(() => undefined)
      if (recovered?.status === 200) return await present(recovered.json)
      const missing = sameDevice() && recovered?.status === 404 && recovered.json?.error === 'agent-mention-missing'
      if (missing && sent?.status === 409 && sent.json?.error === 'agent-mention-expired') {
        return fail('remote-receipt-removed', copy.removed)
      }
      if (missing && (prior.status === 'prepared' || prior.status === 'offline') && sent && [400, 403, 404, 422].includes(sent.status)) {
        await patch({ status: 'failed' })
        return fail('not-delivered', copy.unavailable)
      }
      return fail('delivery-unknown', copy.unknown)
    } catch {
      return fail('delivery-unknown', copy.unknown)
    }
  }
}

const FOLLOW_EVERY_MS = 15_000
const FOLLOW_ACTIVE_MS = 700
const FOLLOW_LIMIT = 20

/**
 * Follows in-flight remote room turns in the background and auto-dispatches Host-authorized prepared turns for
 * members the user explicitly added to a room, adapting poll cadence down to sub-second while a turn is live so
 * streaming previews, approvals, and completions appear near-instantly with zero idle overhead.
 */
function followRoomDelegations(
  handler,
  {
    localRequest,
    everyMs = FOLLOW_EVERY_MS,
    activeEveryMs = everyMs,
    idleMs = everyMs,
    limit = FOLLOW_LIMIT,
    concurrency = 4,
    withMeta = false,
    hasRemotes = () => true,
    isHostOnline = /** @type {(hostId: string) => boolean} */ (() => true),
    isFocused = () => true,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  },
) {
  let stopped = false
  let inFlight = false
  let rerun = false
  /** @type {Set<string> | null} */
  let pendingHosts = null
  let timer
  let seen = new Set()
  const schedule = ms => {
    if (stopped) return
    timer = setTimer(tick, ms)
    timer?.unref?.()
  }
  const round = async () => {
    timer = undefined
    if (stopped) return
    if (inFlight) {
      rerun = true
      return
    }
    inFlight = true
    const hostFilter = pendingHosts
    pendingHosts = null
    let activeCount = 0
    let liveRunningCount = 0
    try {
      if (!hasRemotes()) {
        seen.clear()
        return
      }
      const listed = await localRequest(
        'GET',
        withMeta ? '/link/api/agent-rooms/remote-turns?meta=1' : '/link/api/agent-rooms/remote-turns',
      )
      if (stopped) return
      const allTurns = (listed?.status === 200 && Array.isArray(listed.json?.turns) ? listed.json.turns : [])
        .filter(entry => matches(ROOM, entry?.roomId) && matches(MSG, entry?.messageId))
        .map(entry => ({
          roomId: entry.roomId,
          messageId: entry.messageId,
          autoDispatch: entry.autoDispatch === true,
          retryOffline: entry.retryOffline === true,
          hostId: typeof entry.hostId === 'string' ? entry.hostId : undefined,
          status: typeof entry.status === 'string' ? entry.status : undefined,
        }))
      const runnableTurns = allTurns.filter(entry => {
        if (entry.retryOffline && entry.hostId && !isHostOnline(entry.hostId)) return false
        if (entry.hostId && !entry.autoDispatch && !isHostOnline(entry.hostId)) return false
        return true
      })
      activeCount = runnableTurns.length
      liveRunningCount = runnableTurns.filter(
        entry => entry.autoDispatch || entry.status === 'running' || entry.status === 'waiting-approval',
      ).length
      const turns = hostFilter ? runnableTurns.filter(entry => !entry.hostId || hostFilter.has(entry.hostId)) : runnableTurns
      const ids = new Set(runnableTurns.map(entry => entry.messageId))
      for (const id of seen) if (!ids.has(id)) seen.delete(id)
      let batch = turns.filter(entry => !seen.has(entry.messageId)).slice(0, limit)
      if (batch.length < limit) {
        const picked = new Set(batch.map(entry => entry.messageId))
        const restart = turns.filter(entry => !picked.has(entry.messageId)).slice(0, limit - batch.length)
        batch = [...batch, ...restart]
        if (!hostFilter) seen = new Set(restart.map(entry => entry.messageId))
      } else if (!hostFilter) {
        for (const entry of batch) seen.add(entry.messageId)
      }
      if (batch.length > 0 && !stopped) {
        let nextIndex = 0
        const workerCount = Math.max(1, Math.min(concurrency, batch.length))
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIndex < batch.length) {
              if (stopped) break
              const entry = batch[nextIndex++]
              if (entry.autoDispatch) {
                if (typeof handler.autoDispatch === 'function') {
                  await handler.autoDispatch(entry.roomId, entry.messageId, () => !stopped).catch(() => undefined)
                }
              } else {
                await handler.refresh(entry.roomId, entry.messageId, () => !stopped).catch(() => undefined)
              }
            }
          }),
        )
      }
    } catch {
      /* Local Host restarting or unreachable: next round tries again. */
    } finally {
      inFlight = false
      if (!stopped) {
        if (rerun) {
          rerun = false
          schedule(0)
        } else if (liveRunningCount > 0 && isFocused()) {
          schedule(activeEveryMs)
        } else {
          schedule(activeCount > 0 ? everyMs : idleMs)
        }
      }
    }
  }
  const tick = () => void round()
  schedule(everyMs)
  const wakeNow = hostId => {
    if (stopped) return
    if (hostId) {
      if (pendingHosts === null && !inFlight && timer !== undefined) {
        pendingHosts = new Set([hostId])
      } else if (pendingHosts !== null) {
        pendingHosts.add(hostId)
      }
    } else {
      pendingHosts = null
    }
    if (inFlight) {
      rerun = true
      return
    }
    if (timer === undefined) return
    clearTimer(timer)
    schedule(0)
  }
  return {
    soon: () => wakeNow(undefined),
    soonForHost: hostId => wakeNow(hostId),
    stop() {
      stopped = true
      rerun = false
      pendingHosts = null
      seen.clear()
      if (timer !== undefined) clearTimer(timer)
      timer = undefined
    },
  }
}

module.exports = { FOLLOW_ACTIVE_MS, createRoomDelegationHandler, followRoomDelegations }
