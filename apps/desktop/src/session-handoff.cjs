'use strict'
// Cross-computer Cloud Handoff ("我要关电脑了，交给云电脑继续做"):
// Main-process bridge that lets this Mac's local window hand off an active Code session or Personal Agent chat to a
// paired remote computer (Linux Cloud Computer or another Mac) as either a new Cloud Code Session or a Cloud Personal
// Agent delivery. Local Host never touches remote credentials; every write requires a real user gesture and explicit
// native confirmation showing verified destination metadata and the full outgoing brief, sends ONLY the confirmed text
// (no hidden extra title), re-verifies Git HEAD baseline before creating worktrees, preserves the original `requestId`
// across uncertain outcomes, and reports exact Agent delivery receipt statuses.
const { createHash } = require('node:crypto')
const { workAgents } = require('./computers.cjs')
const { readRequestBody } = require('./proxy.cjs')
const { defineCopy } = require('./locale.cjs')

const HOST_ID = /^[a-z2-7]{52}$/u
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/u
const FOLDER_ID = /^[A-Za-z0-9_-]{1,64}$/u
const HARNESS_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
const AGENT_ID = /^agt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const REPO_KEY = /^[a-z0-9.-]{1,100}(?::\d{1,5})?\/[A-Za-z0-9._/-]{1,140}$/u
const SAFE_BRANCH = /^[A-Za-z0-9._/@+-]{1,80}$/u
const SHORT_SHA = /^[0-9a-f]{7,40}$/iu
const FULL_SHA = /^[0-9a-f]{40}$/iu
const DELIVERY_STATUSES = new Set(['sending', 'running', 'waiting-approval', 'completed', 'failed', 'cancelled', 'interrupted', 'unknown'])
const MAX_TEXT_CHARS = 16_000
const RESPONSE_LIMIT = 2 * 1024 * 1024
const SOURCE_KEY = /^[^\p{C}]{1,200}$/u
const MAX_PENDING_CACHE = 32

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)
const cleanOneLine = (value, limit) => {
  if (typeof value !== 'string') return ''
  return [...value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim()].slice(0, limit).join('').trim()
}

const COPY = defineCopy(
  {
    forbidden: '请在这台 Mac 的主窗口发起云端交接。',
    gesture: '请点按交接按钮后再试。',
    invalid: '交接参数无效，请重新检查目标配置。',
    pending: '请先核对这次对话里尚未确认的交接。',
    capacity: '待核对的交接已满。请先在原对话里核对一条交接，再试一次。',
    unavailable: '目标云电脑当前不可达或缺少运行权限，请检查连接状态。',
    agentUnavailable: '目标云电脑上所选 Agent 不可用或未启用接收能力。',
    harnessUnavailable: '目标云电脑上所选 Harness 不可用或已停用。',
    projectMissing: '目标云电脑上找不到所选项目。',
    baselineChanged: commit =>
      `目标仓库已发生变化${commit ? '（远端返回的提交为 ' + commit + '）' : ''}。交接说明已保留，请核对最新提交后重新确认。`,
    baselineUnverified: '未能核验目标项目的 Git HEAD 基线，请刷新后重试或取消勾选新建独立工作树。',
    folderMissing: '目标项目的指定仓库目录已不存在或不再是 Git 仓库，请重新选择目录。',
    folderAmbiguous: '该项目包含多个 Git 仓库目录，请明确选择要创建工作树的目录。',
    sending: '请求正在向目标云端 Agent 投递，尚未确认开始执行。请稍候点击「刷新核对状态」。',
    unknown: '请求已发出但未确认目标电脑处理结果。请保持原请求号核对或重试，避免重复创建任务。',
    failed: '云端交接未能启动，请检查目标电脑状态后重试。',
    agentBusy: '那位 Agent 正在处理另一轮，这次没有交接出去。等它停下再试，或换一位 Agent。',
    briefSecret: '交接说明里可能含有密钥或其他凭据，目标电脑没有接收。请删掉后再交接。',
    briefReference: '交接说明里含有会话引用，交接只发送文字。请删掉引用后再交接。',
    harnessUnconfirmed: '目标电脑上还没有确认过这个 Harness。请先在那台电脑上用它开始一个会话，再交接。',
  },
  {
    forbidden: 'Start cloud handoff from this Mac’s main window.',
    gesture: 'Click the handoff action to continue.',
    invalid: 'Invalid handoff options. Review the destination settings.',
    pending: 'Verify the pending handoff in this conversation first.',
    capacity: 'Too many pending handoffs. Verify one in its original conversation and try again.',
    unavailable: 'The destination computer is offline or missing run permissions.',
    agentUnavailable: 'The selected cloud Agent is unavailable or does not accept deliveries.',
    harnessUnavailable: 'The selected Harness is unavailable on the destination computer.',
    projectMissing: 'The selected project no longer exists on the destination computer.',
    baselineChanged: commit =>
      `The destination repository changed${commit ? ' (reported commit ' + commit + ')' : ''}. Your brief is preserved. Review the latest commit and confirm again.`,
    baselineUnverified: 'Could not verify the destination Git HEAD baseline. Refresh and retry, or uncheck creating a new Git worktree.',
    folderMissing: 'The selected repository folder no longer exists on the destination computer. Re-select a folder.',
    folderAmbiguous: 'This project contains multiple Git folders. Pick the exact folder for the worktree.',
    sending: 'Delivering to the cloud Agent; execution has not been confirmed yet. Refresh status to verify.',
    unknown: 'The delivery outcome is unconfirmed. Verify or retry with the same request ID to avoid duplicating work.',
    failed: 'Could not start the cloud handoff. Check the destination computer and retry.',
    agentBusy: 'That Agent is busy with another turn, so nothing was handed off. Try again once it stops, or pick another Agent.',
    briefSecret: 'The brief may contain a key or another credential, so the destination did not take it. Remove it and hand off again.',
    briefReference: 'The brief contains a session reference, and a handoff sends text only. Remove it and hand off again.',
    harnessUnconfirmed: 'This Harness has not been confirmed on the destination. Start a session with it there first, then hand off.',
  },
)

/**
 * @param {string} error
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 */
const fail = (error, message, extra) => ({ ok: false, error, message, ...(extra ?? {}) })
/** What the destination said no to, where it says which: the person can act on these without opening that computer. */
function refusalMessage(code) {
  if (code === 'worktree-folder-missing') return COPY.folderMissing
  if (code === 'agent-mention-busy') return COPY.agentBusy
  if (code === 'agent-mention-secret') return COPY.briefSecret
  if (code === 'agent-mention-reference') return COPY.briefReference
  if (code === 'harness-unconfirmed') return COPY.harnessUnconfirmed
  return COPY.failed
}
function changedBaseline(baseline, retry = false) {
  const sha = baseline?.commit ?? baseline?.fullCommit
  const short = matches(SHORT_SHA, sha) ? sha.slice(0, 12) : undefined
  return fail('baseline-changed', COPY.baselineChanged(short), { ...(baseline ? { baseline } : {}), ...(retry ? { unknown: true } : {}) })
}

function sanitizeReachability(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  return {
    relayConfigured: raw.relayConfigured === true || raw.relay === true,
    relayConnected: raw.relayConnected === true,
    pushConfigured: raw.pushConfigured === true || raw.pushChannels === true,
    // Older Hosts say nothing about phones: keep that as unknown, never as "no phone".
    ...(typeof raw.phonePaired === 'boolean' ? { phonePaired: raw.phonePaired } : {}),
    ...(typeof raw.phoneAlerts === 'boolean' ? { phoneAlerts: raw.phoneAlerts } : {}),
  }
}

function sanitizeWorkspaceFolders(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list.slice(0, 8)) {
    if (!item || !matches(FOLDER_ID, item.id)) continue
    const name = cleanOneLine(item.name, 80)
    if (!name) continue
    const repoKeys = Array.isArray(item.repoKeys) ? item.repoKeys.filter(key => matches(REPO_KEY, key)).slice(0, 4) : []
    const branch = matches(SAFE_BRANCH, item.branch) ? item.branch : undefined
    const commit = matches(SHORT_SHA, item.commit) ? item.commit.slice(0, 7).toLowerCase() : undefined
    const fullCommit = matches(FULL_SHA, item.fullCommit) ? item.fullCommit.toLowerCase() : undefined
    out.push({
      id: item.id,
      name,
      ...(repoKeys.length ? { repoKeys } : {}),
      ...(branch ? { branch } : {}),
      ...(commit ? { commit } : {}),
      ...(fullCommit ? { fullCommit } : {}),
    })
  }
  return out
}

function sanitizeWorkspaces(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list.slice(0, 256)) {
    if (!item || !matches(PROJECT_ID, item.id) || item.id === 'default') continue
    const name = cleanOneLine(item.name, 80)
    if (!name) continue
    const repoKeys = Array.isArray(item.repoKeys) ? item.repoKeys.filter(key => matches(REPO_KEY, key)).slice(0, 4) : []
    const branch = matches(SAFE_BRANCH, item.branch) ? item.branch : undefined
    const commit = matches(SHORT_SHA, item.commit) ? item.commit.slice(0, 7).toLowerCase() : undefined
    const fullCommit = matches(FULL_SHA, item.fullCommit) ? item.fullCommit.toLowerCase() : undefined
    const folders = sanitizeWorkspaceFolders(item.folders)
    out.push({
      id: item.id,
      name,
      ...(repoKeys.length ? { repoKeys } : {}),
      ...(branch ? { branch } : {}),
      ...(commit ? { commit } : {}),
      ...(fullCommit ? { fullCommit } : {}),
      ...(folders.length ? { folders } : {}),
    })
  }
  return out
}

function siblingGitFoldersOf(folders, selectedId) {
  return folders
    .filter(f => f.id !== selectedId && Boolean(f.fullCommit || f.commit || f.branch || f.repoKeys?.length))
    .map(f => ({
      id: f.id,
      name: f.name,
      ...(f.branch ? { branch: f.branch } : {}),
      ...(f.commit ? { commit: f.commit } : {}),
    }))
}

function resolveWorkspaceBaseline(workspace, expectedFolderId, strictFolder = false) {
  if (!workspace) return {}
  const folders = Array.isArray(workspace.folders) ? workspace.folders : []
  if (expectedFolderId && folders.length > 0) {
    const exact = folders.find(f => f.id === expectedFolderId)
    if (!exact) return { missingFolder: true }
    const repoKey = exact.repoKeys?.[0] ?? workspace.repoKeys?.[0]
    const branch = exact.branch ?? workspace.branch
    const commit = exact.commit ?? workspace.commit
    const fullCommit = exact.fullCommit ?? workspace.fullCommit
    const siblingFolders = siblingGitFoldersOf(folders, exact.id)
    return {
      folderId: exact.id,
      folderName: exact.name,
      ...(repoKey ? { repoKey } : {}),
      ...(branch ? { branch } : {}),
      ...(commit ? { commit } : {}),
      ...(fullCommit ? { fullCommit } : {}),
      ...(siblingFolders.length ? { siblingFolders } : {}),
    }
  }
  const gitFolders = folders.filter(f => Boolean(f.fullCommit || f.commit || f.branch || f.repoKeys?.length))
  if (strictFolder && !expectedFolderId && gitFolders.length > 1) {
    return { ambiguousFolder: true }
  }
  const picked = gitFolders.length === 1 ? gitFolders[0] : folders.length === 1 ? folders[0] : undefined
  const repoKey = picked?.repoKeys?.[0] ?? workspace.repoKeys?.[0]
  const branch = picked?.branch ?? workspace.branch
  const commit = picked?.commit ?? workspace.commit
  const fullCommit = picked?.fullCommit ?? workspace.fullCommit
  const siblingFolders = picked ? siblingGitFoldersOf(folders, picked.id) : []
  return {
    ...(picked?.id ? { folderId: picked.id, folderName: picked.name } : {}),
    ...(repoKey ? { repoKey } : {}),
    ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}),
    ...(fullCommit ? { fullCommit } : {}),
    ...(siblingFolders.length ? { siblingFolders } : {}),
  }
}

function sanitizeHarnesses(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list.slice(0, 64)) {
    if (!item || !matches(HARNESS_ID, item.id)) continue
    const name = cleanOneLine(item.name ?? item.capabilities?.display?.label ?? item.id, 80)
    if (!name) continue
    const available = typeof item.available === 'boolean' ? item.available : item.status === 'ready'
    out.push({ id: item.id, name, available })
  }
  return out
}

function sanitizeAgents(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list.slice(0, 64)) {
    if (!item || !matches(AGENT_ID, item.id)) continue
    const name = cleanOneLine(item.name, 80)
    if (!name) continue
    if (item.available === false) continue
    out.push({ id: item.id, name })
  }
  return out
}

async function remoteJson(proxy, hostId, method, path, body, timeoutMs = 30_000) {
  const url = `latch://h-${hostId}${path}`
  const response = await proxy.handle(
    new Request(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    AbortSignal.timeout(timeoutMs),
  )
  const bytes = await readRequestBody(response, RESPONSE_LIMIT)
  let json
  try {
    json = bytes ? JSON.parse(bytes.toString('utf8')) : undefined
  } catch {
    json = undefined
  }
  return { status: response.status, json }
}

/** Projects only safe Harness display metadata from a legacy remote snapshot; never messages, paths, or secrets. */
function remoteHarnessesOf(snapshot) {
  const harnesses = sanitizeHarnesses(snapshot?.catalog?.harnesses)
  const defaultHarnessId = matches(HARNESS_ID, snapshot?.catalog?.defaults?.harnessId)
    ? snapshot.catalog.defaults.harnessId
    : matches(HARNESS_ID, snapshot?.harness?.id)
      ? snapshot.harness.id
      : undefined
  return { harnesses, ...(defaultHarnessId ? { defaultHarnessId } : {}) }
}

/** Reads lightweight target handoff metadata (prefers `/link/api/handoff-target`, falls back to snapshot on 404). */
async function readTargetCapabilities(proxy, hostId, workspaceId) {
  const query = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''
  const targetRes = await remoteJson(proxy, hostId, 'GET', `/link/api/handoff-target${query}`, undefined, 15_000)
  if (targetRes.status === 200 && targetRes.json?.hostId === hostId) {
    const data = targetRes.json
    const harnesses = sanitizeHarnesses(data.harnesses)
    const defaultHarnessId = matches(HARNESS_ID, data.defaultHarnessId) ? data.defaultHarnessId : undefined
    const workspaces = sanitizeWorkspaces(data.workspaces)
    const agents = sanitizeAgents(data.agents)
    const reachability = sanitizeReachability(data.reachability)
    return {
      ok: true,
      hostId,
      canRun: data.canRun === true,
      harnesses,
      ...(defaultHarnessId ? { defaultHarnessId } : {}),
      workspaces,
      agents,
      canDeliverAgent: data.canDeliverAgent === true && agents.length > 0,
      ...(reachability ? { reachability } : {}),
    }
  }
  if (targetRes.status === 403) {
    return {
      ok: true,
      hostId,
      canRun: false,
      harnesses: [],
      workspaces: [],
      agents: [],
      canDeliverAgent: false,
    }
  }
  if (targetRes.status !== 404) return undefined
  // Fallback for older Hosts that do not implement `/link/api/handoff-target`.
  const snapRes = await remoteJson(proxy, hostId, 'GET', '/link/api/snapshot', undefined, 15_000)
  if (snapRes.status !== 200 || snapRes.json?.host?.hostId !== hostId) return undefined
  const snap = snapRes.json
  const canRun = Array.isArray(snap.device?.scopes) && snap.device.scopes.includes('run')
  const { harnesses, defaultHarnessId } = remoteHarnessesOf(snap)
  const workspaces = sanitizeWorkspaces(snap.catalog?.workspaces)
  const agents = workAgents(snap, hostId) ?? []
  const reachability = sanitizeReachability(snap.reachability)
  return {
    ok: true,
    hostId,
    canRun,
    harnesses,
    ...(defaultHarnessId ? { defaultHarnessId } : {}),
    workspaces,
    agents,
    canDeliverAgent: Boolean(agents.length > 0 && snap.catalog?.features?.agentDelivery === true),
    ...(reachability ? { reachability } : {}),
  }
}

async function readLocalSourceRepoKeys(localRequest, workspaceId) {
  if (typeof localRequest !== 'function' || !matches(PROJECT_ID, workspaceId) || workspaceId === 'default') return []
  try {
    const res = await localRequest('GET', `/link/api/handoff-target?workspaceId=${encodeURIComponent(workspaceId)}`)
    if (res?.status !== 200 || !Array.isArray(res.json?.workspaces)) return []
    const found = res.json.workspaces.find(item => item?.id === workspaceId)
    if (!found || !Array.isArray(found.repoKeys)) return []
    return found.repoKeys.filter(key => matches(REPO_KEY, key)).slice(0, 4)
  } catch {
    return []
  }
}

function digestRequest(fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function projectAgentReceipt(hostId, agentId, receipt) {
  const sessionId = receipt?.targetSessionId
  const mentionId = receipt?.id
  const status = DELIVERY_STATUSES.has(receipt?.status) ? receipt.status : undefined
  const failure = cleanOneLine(receipt?.failure, 240)
  const canRetry = receipt?.canRetry === true
  if (!status || status === 'unknown') {
    // Missing or out-of-protocol status on a 2xx Agent receipt is NEVER treated as confirmed success.
    return fail('handoff-unknown', COPY.unknown, {
      unknown: true,
      ...(canRetry ? { canRetry: true } : {}),
      ...(matches(SESSION_ID, sessionId) ? { sessionId } : {}),
    })
  }
  if (status === 'sending') {
    // Delivery is still in transit — NEVER report as accepted/running or clear pending verification.
    return fail('handoff-sending', COPY.sending, {
      unknown: true,
      deliveryStatus: 'sending',
      ...(canRetry ? { canRetry: true } : {}),
      ...(matches(SESSION_ID, sessionId) ? { sessionId } : {}),
      ...(matches(UUID, mentionId) ? { mentionId } : {}),
    })
  }
  return {
    ok: true,
    hostId,
    mode: 'agent',
    agentId,
    ...(matches(SESSION_ID, sessionId) ? { sessionId } : {}),
    ...(matches(UUID, mentionId) ? { mentionId } : {}),
    ...(status ? { status } : {}),
    ...(failure ? { failure } : {}),
    ...(canRetry ? { canRetry: true } : {}),
  }
}

/**
 * Whether the destination's Agent never took the delivery. `failed`, `cancelled` and `interrupted` are reported both for
 * a delivery refused before it reached the Agent's chat and for a turn that ran there and then ended that way. The
 * Host names the session only once the turn exists in the Agent's chat, so a receipt without one was never taken. One
 * with a session ran: the work it did is there, and handing off again would do it twice.
 */
function neverTaken(result) {
  return ['failed', 'cancelled', 'interrupted'].includes(result?.status) && !result.sessionId
}

/**
 * Main-process IPC handler for `latch:computers:cloud-handoff`.
 * Supports `inspect` (coalesced lightweight capability & on-demand repo key lookup) and `handoff` (explicitly
 * confirmed, idempotent creation of a Cloud Code Session or delivery to a Cloud Personal Agent).
 */
function createSessionHandoffHandler({ senderOf, gestureOf, proxyFor, confirm, localRequest, onPendingChanged, trail }) {
  /** Coalesces concurrent `inspect` calls for the same `(hostId, sourceWorkspaceId)` pair. */
  const inflightInspect = new Map()
  /** Remembers confirmed immutable request digests by `requestId` so retries after `unknown` stay bound to the confirmed payload. */
  const confirmedRequests = new Map()
  /** Main-process memory store of active/unconfirmed/done handoff records keyed by `sourceKey` (survives renderer reload without writing briefs to browser storage). */
  const pendingBySource = new Map()

  function rememberConfirmed(requestId, digest) {
    confirmedRequests.delete(requestId)
    confirmedRequests.set(requestId, digest)
    if (confirmedRequests.size > MAX_PENDING_CACHE) {
      const oldest = confirmedRequests.keys().next().value
      if (oldest !== undefined) confirmedRequests.delete(oldest)
    }
  }

  function notifyPending(sourceKey, entry) {
    if (!sourceKey || typeof onPendingChanged !== 'function') return
    try {
      onPendingChanged(sourceKey, entry ? { ...entry } : null)
    } catch {
      // Renderer push failures must never break main-process handoff settlement.
    }
  }

  const settled = entry => entry.state === 'done' || entry.state === 'rejected'

  function canTrack(sourceKey) {
    return (
      !sourceKey
      || pendingBySource.has(sourceKey)
      || pendingBySource.size < MAX_PENDING_CACHE
      || [...pendingBySource.values()].some(settled)
    )
  }

  function rememberPending(sourceKey, entry) {
    if (!sourceKey) return
    pendingBySource.delete(sourceKey)
    pendingBySource.set(sourceKey, entry)
    if (pendingBySource.size > MAX_PENDING_CACHE) {
      const oldest = [...pendingBySource.values()].find(settled)
      if (oldest) forgetPending(oldest.sourceKey, oldest.requestId)
    }
    notifyPending(sourceKey, entry)
  }

  function forgetPending(sourceKey, requestId) {
    if (!sourceKey) return
    const existing = pendingBySource.get(sourceKey)
    if (!existing) return
    if (requestId && existing.requestId !== requestId) return
    pendingBySource.delete(sourceKey)
    notifyPending(sourceKey, null)
  }

  /** @type {Map<string, Promise<{ ok: boolean, outcome: string, trail?: any }>>} */
  const inflightVerify = new Map()

  return async function handleCloudHandoff(event, op, raw) {
    const frame = event?.senderFrame
    const current = () => Boolean(frame && event.senderFrame === frame && senderOf(event)?.kind === 'full')
    if (!current()) return fail('forbidden', COPY.forbidden)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('invalid', COPY.invalid)

    if (op === 'pending') {
      const sourceKey = matches(SOURCE_KEY, raw.sourceKey) ? raw.sourceKey : undefined
      if (!sourceKey) return fail('invalid', COPY.invalid)
      const entry = pendingBySource.get(sourceKey)
      return { ok: true, ...(entry ? { pending: { ...entry } } : {}) }
    }

    // Where this source was last handed off. Survives a restart, unlike the pending record, and never holds the brief.
    if (op === 'trail') {
      const sourceKey = matches(SOURCE_KEY, raw.sourceKey) ? raw.sourceKey : undefined
      if (!sourceKey) return fail('invalid', COPY.invalid)
      const entry = trail ? await trail.get(sourceKey).catch(() => undefined) : undefined
      if (!current()) return fail('forbidden', COPY.forbidden)
      return { ok: true, ...(entry ? { trail: entry } : {}) }
    }

    // Asks the destination what became of the unanswered request of this source. The mark holds its request id, and the
    // destination keeps a receipt per request, so this needs neither the brief nor the request that is gone from memory.
    // `arrived` replaces the mark with where it went; `absent` and `not-started` take the mark off; anything else keeps it.
    if (op === 'verify') {
      const sourceKey = matches(SOURCE_KEY, raw.sourceKey) ? raw.sourceKey : undefined
      if (!sourceKey || !trail) return fail('invalid', COPY.invalid)
      /** A request still held here is settled by its own retry, which sends again only when the destination has no receipt. */
      const unsettledHere = () => {
        const live = pendingBySource.get(sourceKey)
        return Boolean(live && !settled(live))
      }
      if (unsettledHere()) return fail('handoff-pending', COPY.pending)
      // One question per source at a time, whoever asks: the dialog asks on opening, and a reload opens it again.
      let asking = inflightVerify.get(sourceKey)
      if (!asking) {
        asking = (async () => {
          const mark = await trail.markOf(sourceKey).catch(() => undefined)
          if (!mark) return { ok: true, outcome: 'none' }
          const proxy = proxyFor(mark.hostId)
          if (!proxy) return { ok: true, outcome: 'unreachable' }
          const isCode = mark.mode === 'code'
          let lookup
          try {
            lookup = await remoteJson(
              proxy,
              mark.hostId,
              'GET',
              `/link/api/${isCode ? 'tasks' : 'agent-deliveries'}/by-request/${mark.requestId}`,
              undefined,
              15_000,
            )
          } catch {
            return { ok: true, outcome: 'unreachable' }
          }
          // Asked about again, or handed off again and not yet answered, while this was read: that is the news now.
          const still = await trail.markOf(sourceKey).catch(() => undefined)
          if (still?.requestId !== mark.requestId || unsettledHere()) return { ok: true, outcome: 'none' }
          const { status, json } = lookup
          // Where it went, at the time it was sent: the answer comes late, the handoff did not.
          const base = { sourceKey, hostId: mark.hostId, hostName: mark.hostName, mode: mark.mode, at: mark.at }
          if (status === 404 && json?.error === (isCode ? 'task-request-missing' : 'agent-mention-missing')) {
            await trail.unmark(sourceKey, mark.requestId).catch(() => {})
            return { ok: true, outcome: 'absent' }
          }
          if (status !== 200 || json?.requestId !== mark.requestId) return { ok: true, outcome: status === 202 ? 'unknown' : 'unreachable' }
          if (isCode) {
            if (!matches(SESSION_ID, json.sessionId)) return { ok: true, outcome: 'unknown' }
            const entry = await trail.put({ ...base, sessionId: json.sessionId }).catch(() => undefined)
            return entry ? { ok: true, outcome: 'arrived', trail: entry } : { ok: true, outcome: 'unknown' }
          }
          if (!mark.agentId || json.targetAgentId !== mark.agentId) return { ok: true, outcome: 'unknown' }
          const receipt = projectAgentReceipt(mark.hostId, mark.agentId, json)
          if (!receipt.ok) return { ok: true, outcome: 'unknown' }
          if (neverTaken(receipt)) {
            await trail.unmark(sourceKey, mark.requestId).catch(() => {})
            return { ok: true, outcome: 'not-started' }
          }
          const entry = await trail.put({ ...base, agentId: mark.agentId }).catch(() => undefined)
          return entry ? { ok: true, outcome: 'arrived', trail: entry } : { ok: true, outcome: 'unknown' }
        })().finally(() => {
          inflightVerify.delete(sourceKey)
        })
        inflightVerify.set(sourceKey, asking)
      }
      const verdict = await asking
      return current() ? verdict : fail('forbidden', COPY.forbidden)
    }

    if (op === 'forget-trail') {
      const sourceKey = matches(SOURCE_KEY, raw.sourceKey) ? raw.sourceKey : undefined
      if (!sourceKey) return fail('invalid', COPY.invalid)
      if (!gestureOf(event)) return fail('gesture-required', COPY.gesture)
      await trail?.remove(sourceKey).catch(() => false)
      return { ok: true }
    }

    if (op === 'discard') {
      const sourceKey = matches(SOURCE_KEY, raw.sourceKey) ? raw.sourceKey : undefined
      if (!sourceKey) return fail('invalid', COPY.invalid)
      const existing = pendingBySource.get(sourceKey)
      if (existing && raw.requestId !== undefined && raw.requestId !== existing.requestId) return fail('invalid', COPY.invalid)
      if (existing && !settled(existing) && !gestureOf(event)) return fail('gesture-required', COPY.gesture)
      if (existing) {
        pendingBySource.delete(sourceKey)
        if (existing.requestId) confirmedRequests.delete(existing.requestId)
        // The person let this request go: its "may have started" mark goes with it, before the page is told and reads
        // the trail again. A confirmed handoff of this source, and another request's mark, stay.
        if (trail && existing.requestId) await trail.unmark(sourceKey, existing.requestId).catch(() => {})
        // A handoff reserved while that was written is the page's news now, not this.
        if (!pendingBySource.has(sourceKey)) notifyPending(sourceKey, null)
      }
      return { ok: true }
    }

    const { hostId } = raw
    if (!matches(HOST_ID, hostId)) return fail('invalid', COPY.invalid)
    const proxy = proxyFor(hostId)
    if (!proxy) return fail('unavailable', COPY.unavailable)

    if (op === 'inspect') {
      const sourceWorkspaceId =
        raw.sourceWorkspaceId !== undefined && matches(PROJECT_ID, raw.sourceWorkspaceId) ? raw.sourceWorkspaceId : undefined
      const key = `${hostId}\0${sourceWorkspaceId ?? ''}`
      let pending = inflightInspect.get(key)
      if (!pending) {
        pending = Promise.all([
          readTargetCapabilities(proxy, hostId),
          sourceWorkspaceId ? readLocalSourceRepoKeys(localRequest, sourceWorkspaceId) : Promise.resolve([]),
        ])
          .then(([target, sourceRepoKeys]) => (target ? { ...target, ...(sourceRepoKeys.length ? { sourceRepoKeys } : {}) } : undefined))
          .catch(() => undefined)
          .finally(() => {
            inflightInspect.delete(key)
          })
        inflightInspect.set(key, pending)
      }
      const inspected = await pending
      if (!current() || proxyFor(hostId) !== proxy || !inspected) return fail('unavailable', COPY.unavailable)
      return inspected
    }

    if (op !== 'handoff') return fail('invalid', COPY.invalid)
    if (!gestureOf(event)) return fail('gesture-required', COPY.gesture)

    const { mode, requestId, text, workspaceId, expectedFolderId, expectedCommit, harnessId, agentId, useWorktree, retry } = raw
    const sourceKey = matches(SOURCE_KEY, raw.sourceKey) ? raw.sourceKey : undefined
    const hostName = cleanOneLine(raw.hostName, 80) || hostId
    if ((mode !== 'code' && mode !== 'agent') || !matches(UUID, requestId)) return fail('invalid', COPY.invalid)
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT_CHARS) return fail('invalid', COPY.invalid)
    if (mode === 'code') {
      if (workspaceId !== undefined && !matches(PROJECT_ID, workspaceId)) return fail('invalid', COPY.invalid)
      if (expectedFolderId !== undefined && !matches(FOLDER_ID, expectedFolderId)) return fail('invalid', COPY.invalid)
      if (expectedCommit !== undefined && !matches(FULL_SHA, expectedCommit)) return fail('invalid', COPY.invalid)
      if (harnessId !== undefined && !matches(HARNESS_ID, harnessId)) return fail('invalid', COPY.invalid)
    } else if (!matches(AGENT_ID, agentId)) {
      return fail('invalid', COPY.invalid)
    }

    const cleanText = text.trim()
    const effectiveWorktree = mode === 'code' && useWorktree === true && Boolean(workspaceId)
    const pendingBase = {
      sourceKey,
      requestId,
      hostId,
      hostName,
      mode,
      workspaceId: workspaceId ?? '',
      ...(expectedFolderId ? { folderId: expectedFolderId } : {}),
      ...(expectedCommit ? { expectedCommit: expectedCommit.toLowerCase() } : {}),
      harnessId: harnessId ?? '',
      agentId: agentId ?? '',
      useWorktree: effectiveWorktree,
      brief: cleanText,
    }
    const existingPending = sourceKey ? pendingBySource.get(sourceKey) : undefined
    if (
      existingPending
      && !settled(existingPending)
      && (existingPending.state === 'submitting'
        || retry !== true
        || existingPending.requestId !== requestId
        || existingPending.hostId !== hostId
        || existingPending.mode !== mode
        || existingPending.brief !== cleanText)
    ) {
      notifyPending(sourceKey, existingPending)
      return fail('handoff-pending', COPY.pending)
    }
    if (!canTrack(sourceKey)) return fail('handoff-capacity', COPY.capacity)

    // Recheck after asynchronous reads or native confirmation. A discarded or superseded request must never reappear.
    let reservation = existingPending
    const stillCurrent = () => !sourceKey || pendingBySource.get(sourceKey) === reservation
    const reserve = baseline => {
      if (!sourceKey) return
      reservation = {
        ...pendingBase,
        ...(baseline?.folderId ? { folderId: baseline.folderId } : {}),
        ...(baseline?.fullCommit ? { expectedCommit: baseline.fullCommit } : {}),
        state: 'submitting',
        error: '',
      }
      rememberPending(sourceKey, reservation)
    }
    // No answer came: the destination may have taken it. Kept on disk without the brief, so a restart still says so.
    const markUnconfirmed = () => {
      if (!trail) return
      void trail.mark({ sourceKey, hostId, hostName, mode, ...(mode === 'agent' ? { agentId } : {}), requestId }).catch(() => {})
    }
    /** A definite answer that is not a handoff: the mark of this request goes, and nothing else on the source. */
    const clearUnconfirmed = () => {
      if (trail) void trail.unmark(sourceKey, requestId).catch(() => {})
    }
    const updatePendingFromResult = (result, baselineOverride) => {
      if (!sourceKey) return result
      // A delivery the destination's Agent never took was not handed off; one that runs, waits, finished or failed
      // after it started was.
      if (result.ok && trail && !neverTaken(result)) {
        void trail
          .put({
            sourceKey,
            hostId,
            hostName,
            mode,
            ...(result.sessionId ? { sessionId: result.sessionId } : {}),
            ...(mode === 'agent' ? { agentId: result.agentId ?? agentId } : {}),
          })
          .catch(() => {})
      } else if (result.ok) clearUnconfirmed()
      const currentPending = pendingBySource.get(sourceKey)
      if (!stillCurrent()) return result
      const base = {
        ...pendingBase,
        ...(baselineOverride?.folderId ? { folderId: baselineOverride.folderId } : {}),
        ...(baselineOverride?.fullCommit ? { expectedCommit: baselineOverride.fullCommit } : {}),
      }
      if (result.ok) {
        rememberPending(sourceKey, {
          ...base,
          state: 'done',
          error: '',
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.agentId ? { agentId: result.agentId } : {}),
          ...(result.status ? { status: result.status } : {}),
          ...(result.failure ? { failure: result.failure } : {}),
        })
      } else if (result.error === 'cancelled') {
        if (retry === true && existingPending) rememberPending(sourceKey, existingPending)
        else forgetPending(sourceKey, requestId)
      } else if (result.error === 'handoff-sending' || result.deliveryStatus === 'sending') {
        rememberPending(sourceKey, {
          ...base,
          state: 'sending',
          error: result.message || COPY.sending,
          errorCode: 'handoff-sending',
          ...(result.canRetry !== undefined ? { canRetry: result.canRetry } : {}),
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          status: 'sending',
        })
        markUnconfirmed()
      } else if (result.unknown || retry === true) {
        markUnconfirmed()
        rememberPending(sourceKey, {
          ...base,
          state: existingPending?.state === 'sending' && result.error === 'unavailable' ? 'sending' : 'unknown',
          error: result.message || COPY.unknown,
          errorCode: result.error,
          ...(result.canRetry !== undefined ? { canRetry: result.canRetry } : {}),
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        })
      } else if (currentPending?.requestId === requestId && currentPending.state === 'submitting') {
        // Keep a definitive refusal available across reloads until the form has restored the draft.
        confirmedRequests.delete(requestId)
        rememberPending(sourceKey, { ...base, state: 'rejected', error: result.message || COPY.failed, errorCode: result.error })
      }
      return result
    }
    const retryKeyDigest = digestRequest({
      hostId,
      mode,
      ...(workspaceId ? { workspaceId } : {}),
      ...(expectedFolderId ? { expectedFolderId } : {}),
      ...(expectedCommit ? { expectedCommit: expectedCommit.toLowerCase() } : {}),
      ...(harnessId ? { harnessId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(effectiveWorktree ? { useWorktree: true } : {}),
      text: cleanText,
    })
    const remembered = confirmedRequests.get(requestId)
    const alreadyConfirmed =
      retry === true && Boolean(remembered && (remembered.retryKeyDigest === retryKeyDigest || remembered.reqDigest === retryKeyDigest))

    const retryUnknownExtra = retry === true ? { unknown: true } : undefined
    const unknown = baseline => updatePendingFromResult(fail('handoff-unknown', COPY.unknown, { unknown: true }), baseline)
    const settle = (result, baseline) => {
      if (result.ok || (!result.unknown && retry !== true)) confirmedRequests.delete(requestId)
      return updatePendingFromResult(result, baseline)
    }
    const postConfirmed = async (payload, baseline) => {
      if (!stillCurrent()) return fail('cancelled', '')
      if (!current() || proxyFor(hostId) !== proxy) return unknown(baseline)
      const isCode = mode === 'code'
      let response
      try {
        response = await remoteJson(
          proxy,
          hostId,
          'POST',
          isCode ? '/link/api/tasks' : '/link/api/agent-deliveries?receipt=reference',
          isCode ? payload : { requestId, target: { kind: 'agent', customAgentId: agentId }, text: cleanText },
          30_000,
        )
      } catch {
        return unknown(baseline)
      }
      const { status, json } = response
      // 499 is this app giving up on its own request (the 30 s limit), not an answer: the destination may still take it.
      if (status === 408 || status === 499 || status >= 500 || status < 200 || (status >= 300 && status < 400)) return unknown(baseline)
      if (status >= 400) {
        if (isCode && status === 409 && json?.error === 'baseline-changed')
          return settle(changedBaseline(json.baseline, retry === true), baseline)
        const code = matches(/^[a-z0-9-]{1,40}$/u, json?.error) ? json.error : 'handoff-failed'
        return settle(fail(code, refusalMessage(code), retryUnknownExtra), baseline)
      }
      if (json?.requestId !== undefined && json.requestId !== requestId) return unknown(baseline)
      if (!isCode) {
        if (json?.targetAgentId !== undefined && json.targetAgentId !== agentId) return unknown()
        return settle(projectAgentReceipt(hostId, agentId, json))
      }
      const sessionId = json?.sessionId ?? json?.summary?.id ?? json?.task?.id
      if ((status !== 200 && status !== 201) || !matches(SESSION_ID, sessionId)) return unknown(baseline)
      return settle({ ok: true, hostId, mode: 'code', sessionId }, baseline)
    }

    // Only an explicit, device-scoped missing receipt permits another POST. Other read failures are inconclusive.
    if (retry === true) {
      reserve()
      const isCode = mode === 'code'
      const endpoint = isCode ? 'tasks' : 'agent-deliveries'
      let lookup
      try {
        lookup = await remoteJson(proxy, hostId, 'GET', `/link/api/${endpoint}/by-request/${requestId}`, undefined, 15_000)
      } catch {
        return unknown()
      }
      const { status, json } = lookup
      if (status === 200) {
        if (json?.requestId !== requestId) return unknown()
        if (isCode) {
          if (!matches(SESSION_ID, json.sessionId)) return unknown()
          return settle({ ok: true, hostId, mode: 'code', sessionId: json.sessionId })
        }
        if (json.targetAgentId !== agentId) return unknown()
        if (json.status !== 'unknown' || json.canRetry !== true) return settle(projectAgentReceipt(hostId, agentId, json))
      } else if (status !== 404 || json?.error !== (isCode ? 'task-request-missing' : 'agent-mention-missing')) {
        return unknown()
      }
      if (alreadyConfirmed && (!isCode || remembered?.codePayload)) return postConfirmed(remembered.codePayload)
    }

    let target
    try {
      target = await readTargetCapabilities(proxy, hostId, mode === 'code' ? workspaceId : undefined)
    } catch {
      return updatePendingFromResult(fail('unavailable', COPY.unavailable, retryUnknownExtra))
    }
    if (!current() || proxyFor(hostId) !== proxy || !target || !target.canRun)
      return updatePendingFromResult(fail('unavailable', COPY.unavailable, retryUnknownExtra))

    let verifiedWorkspace
    let verifiedBaseline = {}
    let verifiedHarness
    let verifiedAgent
    if (mode === 'code') {
      if (workspaceId) {
        verifiedWorkspace = target.workspaces.find(item => item.id === workspaceId)
        if (!verifiedWorkspace) return updatePendingFromResult(fail('project-missing', COPY.projectMissing, retryUnknownExtra))
        // Enforce explicit folder selection on multi-folder Git projects in BOTH worktree and non-worktree modes
        // so the confirmed starting directory always matches what the destination Host executes in.
        verifiedBaseline = resolveWorkspaceBaseline(verifiedWorkspace, expectedFolderId, true)
        if (verifiedBaseline.missingFolder)
          return updatePendingFromResult(fail('worktree-folder-missing', COPY.folderMissing, retryUnknownExtra))
        if (verifiedBaseline.ambiguousFolder)
          return updatePendingFromResult(fail('worktree-folder-ambiguous', COPY.folderAmbiguous, retryUnknownExtra))
        // Never silently downgrade to unverified `worktree: true` when Git HEAD baseline could not be verified.
        if (effectiveWorktree && (!verifiedBaseline.folderId || !verifiedBaseline.fullCommit)) {
          return updatePendingFromResult(fail('baseline-unverified', COPY.baselineUnverified, retryUnknownExtra))
        }
        if (
          retry !== true
          && expectedCommit
          && verifiedBaseline.fullCommit
          && verifiedBaseline.fullCommit !== expectedCommit.toLowerCase()
        ) {
          return updatePendingFromResult(changedBaseline(verifiedBaseline, retry === true))
        }
      }
      if (harnessId) {
        verifiedHarness = target.harnesses.find(item => item.id === harnessId)
        if (!verifiedHarness || !verifiedHarness.available)
          return updatePendingFromResult(fail('harness-unavailable', COPY.harnessUnavailable, retryUnknownExtra))
      } else if (target.defaultHarnessId) {
        verifiedHarness = target.harnesses.find(item => item.id === target.defaultHarnessId)
      }
    } else {
      verifiedAgent = target.agents.find(item => item.id === agentId)
      if (!verifiedAgent || !target.canDeliverAgent)
        return updatePendingFromResult(fail('agent-unavailable', COPY.agentUnavailable, retryUnknownExtra))
    }

    const reqDigest = digestRequest({
      hostId,
      mode,
      ...(workspaceId ? { workspaceId } : {}),
      ...(verifiedBaseline.folderId ? { expectedFolderId: verifiedBaseline.folderId } : {}),
      ...(verifiedBaseline.fullCommit ? { expectedCommit: verifiedBaseline.fullCommit } : {}),
      ...(harnessId ? { harnessId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(effectiveWorktree ? { useWorktree: true } : {}),
      text: cleanText,
    })

    // WYSIWYG + atomic baseline enforcement: send ONLY the confirmed prompt (no hidden `title`), and when creating a
    // worktree on a verified Git folder, pass `{ from: 'verified-head', folderId, expectedCommit }` so the destination
    // Host atomically verifies HEAD and pins `git worktree add` to that exact commit with zero TOCTOU gap.
    const codePayload =
      mode === 'code'
        ? {
            prompt: cleanText,
            requestId,
            ...(workspaceId ? { workspaceId } : {}),
            ...(verifiedBaseline.folderId ? { folderId: verifiedBaseline.folderId } : {}),
            ...(harnessId ? { harnessId } : {}),
            ...(effectiveWorktree
              ? {
                  worktree: {
                    from: 'verified-head',
                    folderId: verifiedBaseline.folderId,
                    expectedCommit: verifiedBaseline.fullCommit,
                  },
                }
              : {}),
          }
        : undefined

    const confirmedNow = alreadyConfirmed || (retry === true && remembered?.reqDigest === reqDigest)
    if (!confirmedNow) {
      const confirmed = await confirm({
        hostId,
        mode,
        ...(verifiedWorkspace
          ? {
              workspaceId: verifiedWorkspace.id,
              workspaceName: verifiedWorkspace.name,
              ...(verifiedBaseline.folderId ? { folderId: verifiedBaseline.folderId } : {}),
              ...(verifiedBaseline.folderName ? { folderName: verifiedBaseline.folderName } : {}),
              ...(verifiedBaseline.repoKey ? { repoKey: verifiedBaseline.repoKey } : {}),
              ...(verifiedBaseline.branch ? { branch: verifiedBaseline.branch } : {}),
              ...(verifiedBaseline.commit ? { commit: verifiedBaseline.commit } : {}),
              ...(verifiedBaseline.fullCommit ? { fullCommit: verifiedBaseline.fullCommit } : {}),
              ...(verifiedBaseline.siblingFolders?.length ? { siblingFolders: verifiedBaseline.siblingFolders } : {}),
            }
          : {}),
        ...(verifiedHarness ? { harnessId: verifiedHarness.id, harnessName: verifiedHarness.name } : {}),
        ...(verifiedAgent ? { agentId: verifiedAgent.id, agentName: verifiedAgent.name } : {}),
        useWorktree: effectiveWorktree,
        text: cleanText,
      })
      if (!confirmed) return updatePendingFromResult(fail('cancelled', ''))
      if (!current() || proxyFor(hostId) !== proxy) return updatePendingFromResult(fail('unavailable', COPY.unavailable, retryUnknownExtra))
      if (!stillCurrent()) return fail('handoff-pending', COPY.pending)
      if (!canTrack(sourceKey)) return fail('handoff-capacity', COPY.capacity)
      reserve(verifiedBaseline)
      rememberConfirmed(requestId, { retryKeyDigest, reqDigest, ...(codePayload ? { codePayload } : {}) })
    }

    return postConfirmed(codePayload, verifiedBaseline)
  }
}

module.exports = { createSessionHandoffHandler, remoteHarnessesOf }
