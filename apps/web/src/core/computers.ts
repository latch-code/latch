import { useCallback, useSyncExternalStore } from 'react'
import {
  isLoopbackHost,
  type AttentionItem,
  type AttentionKind,
  type ComputerRoom,
  type ComputerProject,
  type ComputerSession,
  type ComputerSummary,
} from '@latch-code/protocol'
import { needsYouAmong, needsYouCount, needsYouIn, type NeedsYouItem } from './needsYou.ts'
import { shellComputers, type ComputersView, type ShellComputers } from './shell.ts'
import { currentLocale, defineCopy, formatNumber } from './i18n.ts'

const COPY = defineCopy(
  {
    online: '在线',
    connecting: '正在连接',
    lastSeen: (time: string) => `离线 · 上次在线 ${time}`,
    seen: (time: string) => `上次在线 ${time}`,
    offline: '离线',
    updating: '正在更新',
    restarting: '正在重启',
    stopped: '已停止',
    sleeping: '已休眠',
    removed: '已被移除',
    credentialMissing: '凭据丢失',
    wrongComputer: '不是这台电脑',
    certificateUntrusted: '证书不受信任',
    certificateChanged: '证书变了',
    outdated: '版本较旧',
    connected: '已连接',
    reconnecting: '正在重连',
    stale: (count: number) => `离线前 ${count} 项`,
    local: '这台 Mac',
    loopback: '回环 HTTP',
    approval: '审批',
    question: '问题',
    stuck: '没有动静',
    noProject: '无项目',
  },
  {
    online: 'Online',
    connecting: 'Connecting',
    lastSeen: (time: string) => `Offline · Last seen ${time}`,
    seen: (time: string) => `Last seen ${time}`,
    offline: 'Offline',
    updating: 'Updating',
    restarting: 'Restarting',
    stopped: 'Stopped',
    sleeping: 'Asleep',
    removed: 'Removed',
    credentialMissing: 'Credential missing',
    wrongComputer: 'Wrong computer',
    certificateUntrusted: 'Certificate not trusted',
    certificateChanged: 'Certificate changed',
    outdated: 'Out of date',
    connected: 'Connected',
    reconnecting: 'Reconnecting',
    stale: (count: number) => `${formatNumber(count)} before going offline`,
    local: 'This Mac',
    loopback: 'Loopback HTTP',
    approval: 'Approval',
    question: 'Question',
    stuck: 'No activity',
    noProject: 'No project',
  },
)

/** A state colour for the status words: the tones of `StatusWord` in @latch-code/ui. */
type Tone = 'neutral' | 'waiting' | 'running' | 'failed' | 'done' | 'warn'

/** A clock time, 10:42, or empty for a time that does not parse. */
export function clockTime(iso: string | undefined): string {
  const at = iso ? new Date(iso) : undefined
  return at && Number.isFinite(at.getTime())
    ? at.toLocaleTimeString(currentLocale(), { hour: '2-digit', minute: '2-digit', hour12: false })
    : ''
}

/**
 * When a computer was last seen: the clock time for today, with the date before it for any other day. "Last seen
 * 10:42" about a computer that went away last week reads as this morning.
 */
export function lastSeenTime(iso: string | undefined, today = new Date()): string {
  const time = clockTime(iso)
  if (!time || !iso) return ''
  const at = new Date(iso)
  if (at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate()) return time
  const date = at.toLocaleDateString(currentLocale(), {
    month: 'numeric',
    day: 'numeric',
    ...(at.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
  })
  return `${date} ${time}`
}

/** A computer's state in words and tone: amber where it waits for the person, red where the connection is not safe. */
export function computerState(computer: Pick<ComputerSummary, 'state' | 'reason' | 'lastSeenAt'>): { text: string; tone: Tone } {
  switch (computer.state) {
    case 'online':
      return { text: COPY.online, tone: 'neutral' }
    case 'connecting':
      return { text: COPY.connecting, tone: 'running' }
    case 'offline': {
      const seen = lastSeenTime(computer.lastSeenAt)
      return { text: seen ? COPY.lastSeen(seen) : COPY.offline, tone: 'neutral' }
    }
    case 'stopping':
      return {
        text: computer.reason === 'update' ? COPY.updating : computer.reason === 'restart' ? COPY.restarting : COPY.stopped,
        tone: 'neutral',
      }
    case 'sleeping':
      return { text: COPY.sleeping, tone: 'neutral' }
    case 'revoked':
      return { text: computer.reason === 'credential-missing' ? COPY.credentialMissing : COPY.removed, tone: 'warn' }
    case 'wrong-host':
      return { text: COPY.wrongComputer, tone: 'failed' }
    case 'cert-error':
      return { text: COPY.certificateUntrusted, tone: 'failed' }
    case 'cert-changed':
      return { text: COPY.certificateChanged, tone: 'warn' }
    case 'outdated':
      return { text: COPY.outdated, tone: 'warn' }
  }
}

/** This page's connection to its Host in a word, beside its live dot. */
export const CONNECTION_WORDS = {
  get connecting() {
    return COPY.connecting
  },
  get connected() {
    return COPY.connected
  },
  get reconnecting() {
    return COPY.reconnecting
  },
  get offline() {
    return COPY.offline
  },
} as const

/** One other computer in the computer popover: its state, what waits there, and whether its Latch is older. */
export interface OtherComputerRow {
  hostId: string
  name: string
  state: ComputerSummary['state']
  text: string
  count: number
  older: boolean
  /** Its hover: the name, then address · version · when it was last seen, as far as this page knows them. */
  detail: string
}

/** The address of a computer as a person reads it: host and port. */
export function hostOf(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return ''
  }
}

/**
 * Where another computer is and what runs there, for its row's hover: 「studio.example:4317 · 1.4.0 · 上次在线 10:42」.
 * The address reaches only this Mac's own page; a computer that answers now has no 上次在线.
 */
export function computerDetail(computer: Pick<ComputerSummary, 'origin' | 'version' | 'state' | 'lastSeenAt'>): string {
  const seen = computer.state === 'online' || computer.state === 'connecting' ? '' : lastSeenTime(computer.lastSeenAt)
  return [computer.origin ? hostOf(computer.origin) : '', computer.version ?? '', seen ? COPY.seen(seen) : ''].filter(Boolean).join(' · ')
}

/** The shell's origin identifies its computer, including during startup or when its Host is disconnected. */
export function currentDesktopComputer(view: ComputersView | undefined, location: Pick<Location, 'protocol' | 'hostname'>) {
  if (location.protocol !== 'latch:') return undefined
  return view?.computers.find(computer => location.hostname === (computer.local ? 'app' : `h-${computer.hostId}`))
}

/**
 * The computers other than this page's own Host, in the list's order. A computer counts what waits there only while it
 * answers; one that went away says how much waited before it went. Versions compare against this Mac's Host, which only
 * this Mac's page knows (`reference`).
 */
export function otherComputerRows(
  view: ComputersView | undefined,
  hostId: string | undefined,
  reference: string | undefined,
): OtherComputerRow[] {
  if (!view) return []
  return view.computers.flatMap(computer => {
    if (computer.hostId === hostId) return []
    const live = computer.state === 'online'
    const waiting = computer.waiting?.length ?? 0
    const stale = !live && waiting > 0 ? COPY.stale(waiting) : undefined
    return [
      {
        hostId: computer.hostId,
        name: computer.local ? COPY.local : computer.name,
        state: computer.state,
        text: [computerState(computer).text, stale].filter(Boolean).join(' · '),
        count: live ? waiting : 0,
        older: !computer.local && olderVersion(computer.version, reference),
        detail: computer.local ? '' : computerDetail(computer),
      },
    ]
  })
}

export function connectionTransport(
  location: Pick<Location, 'protocol' | 'hostname'>,
  { local, remote, hostId }: { local: boolean; remote: boolean; hostId: string | undefined },
): string {
  const { protocol, hostname } = location
  if (protocol === 'latch:') {
    if (local && hostname === 'app') return 'host.sock'
    return remote ? 'HTTPS' : ''
  }
  if (protocol === 'https:') return 'HTTPS'
  // The Host binds a dedicated localhost alias for this identity (apps/host/src/listeners.ts).
  const loopback = isLoopbackHost(hostname) || (hostId !== undefined && hostname === `h-${hostId}.localhost`)
  return protocol === 'http:' && loopback ? COPY.loopback : ''
}

/** One subscription for the page: every part reads the same list, and a part drawn later has it at once. */
interface ComputersFeed {
  view: ComputersView | undefined
  readonly listeners: Set<() => void>
  stop: (() => void) | undefined
}
const feeds = new WeakMap<ShellComputers, ComputersFeed>()

/** A computer as compared between two pushes. While it answers, when it was last seen moves with every look. */
function comparable(computer: ComputerSummary): string {
  if (computer.state !== 'online') return JSON.stringify(computer)
  const { lastSeenAt: _lastSeenAt, ...rest } = computer
  return JSON.stringify(rest)
}

/**
 * The pushed view with every computer that did not change kept as the object the page already holds, and the view
 * itself kept when nothing in it changed. The desktop app pushes the whole list whenever one computer changes; without
 * this each push is a new tree, and every list, row and menu drawn from it is drawn again.
 */
export function shareComputersView(previous: ComputersView | undefined, next: ComputersView): ComputersView {
  if (!previous) return next
  const held = new Map(previous.computers.map(computer => [computer.hostId, computer]))
  let same = previous.computers.length === next.computers.length
  const computers = next.computers.map((computer, index) => {
    const before = held.get(computer.hostId)
    if (before && comparable(before) === comparable(computer)) {
      if (previous.computers[index] !== before) same = false
      return before
    }
    same = false
    return computer
  })
  const rest = (view: ComputersView) => JSON.stringify({ ...view, computers: undefined })
  if (same && rest(previous) === rest(next)) return previous
  // Only the list's own fields changed (the progress of adding a computer): what is drawn from the computers stands.
  return { ...next, computers: same ? previous.computers : computers }
}

function follow(api: ShellComputers, listener: () => void): () => void {
  const feed: ComputersFeed = feeds.get(api) ?? { view: undefined, listeners: new Set(), stop: undefined }
  feeds.set(api, feed)
  feed.listeners.add(listener)
  if (!feed.stop) {
    let active = true
    let pushed = false
    const take = (next: ComputersView) => {
      if (!active) return
      const shared = shareComputersView(feed.view, next)
      if (shared === feed.view) return
      feed.view = shared
      for (const tell of feed.listeners) tell()
    }
    void api
      .list()
      .then(next => {
        if (!pushed && next) take(next)
      })
      .catch(() => {})
    const stop = api.subscribe(next => {
      pushed = true
      take(next)
    })
    feed.stop = () => {
      active = false
      stop()
      feed.view = undefined
      feed.stop = undefined
    }
  }
  return () => {
    feed.listeners.delete(listener)
    if (feed.listeners.size === 0) feed.stop?.()
  }
}

/** The computers list of the desktop app, kept current by main's pushes; undefined outside it or until it arrives. */
export function useComputers(enabled = true): ComputersView | undefined {
  const api = enabled ? shellComputers() : null
  return useSyncExternalStore(
    useCallback((listener: () => void) => (api ? follow(api, listener) : () => {}), [api]),
    () => (api ? feeds.get(api)?.view : undefined),
    () => undefined,
  )
}

/** What waits on one other computer, for 需要你: live while it answers, otherwise what waited before it went. */
export interface OtherWaiting {
  computer: ComputerSummary
  items: AttentionItem[]
  live: boolean
}

/** The other computers with something waiting, in the list's order; this page's own Host is never one of them. */
export function otherWaiting(view: ComputersView | undefined, hostId: string | undefined): OtherWaiting[] {
  if (!view) return []
  return view.computers.flatMap(computer => {
    if (computer.local || computer.hostId === hostId || !computer.waiting?.length) return []
    const codeItems = computer.waiting.filter(item => !item.room)
    return codeItems.length ? [{ computer, items: codeItems, live: computer.state === 'online' }] : []
  })
}

export const ATTENTION_WORDS: Record<AttentionKind, string> = {
  get approval() {
    return COPY.approval
  },
  get question() {
    return COPY.question
  },
  get stuck() {
    return COPY.stuck
  },
}

/** Whether version `a` is older than `b` (x.y.z, a pre-release before its release); unknown versions are not. */
export function olderVersion(a: string | undefined, b: string | undefined): boolean {
  const parse = (value: string | undefined) => {
    const match = value ? /^(\d+)\.(\d+)\.(\d+)(-.+)?$/u.exec(value) : null
    return match ? { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] !== undefined } : undefined
  }
  const left = parse(a)
  const right = parse(b)
  if (!left || !right) return false
  for (let index = 0; index < 3; index++) {
    const difference = left.parts[index]! - right.parts[index]!
    if (difference !== 0) return difference < 0
  }
  return left.pre && !right.pre
}

/**
 * What the computers let this page see, as a key: it changes when one comes, goes or changes this device's rights there,
 * and not with their work. A list that stands hidden is drawn again then, so nothing taken back stays in it.
 */
export const sharedKey = (computers: readonly ComputerSummary[] | undefined): string =>
  (computers ?? []).map(computer => `${computer.hostId}:${computer.generation ?? 0}`).join(' ')

/** One project of another computer in the unified list, with its sessions newest first; `id` null for 无项目. */
export interface OtherProject {
  id: string | null
  name: string
  sessions: ComputerSession[]
  activity?: Pick<ComputerProject, 'waiting' | 'running' | 'hasCoordinator'>
  rooms?: ComputerRoom[]
}
/** Another computer's part of the unified list: its sessions by project, live only while it answers. */
export interface OtherComputerList {
  hostId: string
  canRun?: boolean
  managed?: boolean
  after?: string
  generation?: number
  name: string
  state: ComputerSummary['state']
  /** 在线, or how it stands when it does not answer (离线 · 上次在线 10:42). */
  stateText: string
  /** The same without the time, for the narrow device row; its hover has the time. */
  stateWord: string
  /** Semantic tone of the computer's connection state. */
  stateTone: Tone
  /** Hover detail: address · version · last seen (when available on this Mac's page). */
  detail: string
  /** What it lists answers now; otherwise these are the rows main read before it went. */
  live: boolean
  /** Live counts across sessions / attention items on this computer. */
  waitingCount: number
  runningCount: number
  failedCount: number
  projects: OtherProject[]
  count: number
  /** Main keeps only the newest sessions of a computer; the rest are on that computer. */
  capped: boolean
}

/** How many sessions of one computer main keeps for the list (`SESSION_LIMIT` in apps/desktop/src/notifications.cjs). */
export const COMPUTER_SESSION_LIMIT = 60

/** How many sessions a remote project shows before 展开显示, matching local `SHELF_LIMIT`. */
export const REMOTE_SHELF_LIMIT = 5

/**
 * Splits a remote project's sessions at `limit`, keeping `keepTaskId` (the active remote session) visible in `head`
 * even if it ranks past the cut. Matches local `cutShelf`.
 */
export function cutRemoteSessions(
  sessions: readonly ComputerSession[],
  keepTaskId?: string | null,
  limit = REMOTE_SHELF_LIMIT,
): { head: readonly ComputerSession[]; rest: readonly ComputerSession[] } {
  if (sessions.length <= limit) return { head: sessions, rest: [] }
  const head = sessions.slice(0, limit)
  const rest = sessions.slice(limit)
  const kept = keepTaskId ? rest.findIndex(session => session.taskId === keepTaskId) : -1
  if (kept < 0) return { head, rest }
  return { head: [...head, rest[kept]!], rest: rest.filter((_, index) => index !== kept) }
}

/**
 * Applies device-local drag order to paired remote computers and their named projects. Unknown/new computers or
 * projects keep their relative order at the end, and 无项目 (`id === null`) always stays last.
 */
export function orderComputerLists(
  lists: readonly OtherComputerList[],
  computerOrder: readonly string[],
  remoteProjectOrder: Readonly<Record<string, readonly string[]>>,
): OtherComputerList[] {
  const rank = (order: readonly string[] | undefined) => {
    const map = new Map<string, number>()
    if (!order) return map
    for (const [index, id] of order.entries()) if (!map.has(id)) map.set(id, index)
    return map
  }
  const hostRank = rank(computerOrder)
  const orderedLists =
    hostRank.size > 0
      ? lists.toSorted((a, b) => (hostRank.get(a.hostId) ?? Number.MAX_SAFE_INTEGER) - (hostRank.get(b.hostId) ?? Number.MAX_SAFE_INTEGER))
      : [...lists]
  return orderedLists.map(list => {
    const projectRank = rank(remoteProjectOrder[list.hostId])
    if (projectRank.size === 0 || list.projects.length <= 1) return list
    const projects = list.projects.toSorted((a, b) => {
      if (a.id === null || b.id === null) return Number(a.id === null) - Number(b.id === null)
      return (projectRank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (projectRank.get(b.id) ?? Number.MAX_SAFE_INTEGER)
    })
    return { ...list, projects }
  })
}

/**
 * The unified list's other computers, in the list's order: each one's own sessions, composed here from what main read
 * from that computer alone. This page's own Host is never one of them, and nothing of one computer goes to another.
 * A computer whose sessions main never read (it has not answered since the app started) still has its row, empty. What
 * waits there is its part of the window's 「需要你」. A project of a computer this window has not opened (`read` names those
 * it has) keeps the number that computer's directory gives, since the list cannot name what a directory leaves out.
 */
export function otherComputerLists(
  view: ComputersView | undefined,
  hostId: string | undefined,
  needsYou: readonly NeedsYouItem[] = [],
  read: ReadonlySet<string> = new Set(),
): OtherComputerList[] {
  if (!view) return []
  return view.computers.flatMap(computer => {
    if (computer.local || computer.hostId === hostId) return []
    const sessions = computer.sessions ?? []
    const byProject = new Map<string, OtherProject>()
    let sessionRunning = 0
    let failedCount = 0
    const there = needsYouIn(needsYou, { host: computer.hostId })
    const waits = needsYouAmong(
      there,
      sessions.map(session => session.taskId),
    )
    for (const [index, session] of sessions.entries()) {
      if (session.status === 'running') sessionRunning++
      // A failure the person has not opened is already one of the things that need them.
      else if (session.status === 'failed' && !waits.rows[index]) failedCount++
      const key = session.project ? `p:${session.project.id}` : 'none'
      let project = byProject.get(key)
      if (!project) {
        project = { id: session.project?.id ?? null, name: session.project?.name ?? COPY.noProject, sessions: [] }
        byProject.set(key, project)
      }
      project.sessions.push(session)
    }
    for (const row of computer.projects ?? []) {
      const { id, name } = row
      if (id === 'default') continue
      const project: OtherProject = byProject.get('p:' + id) ?? { id, name, sessions: [] }
      const waiting = read.has(computer.hostId) ? needsYouCount(there, { project: id }) : row.waiting
      const { waiting: _, ...activity } = row
      if (waiting || row.running || row.hasCoordinator) project.activity = { ...activity, ...(waiting ? { waiting } : {}) }
      byProject.set('p:' + id, project)
    }
    for (const room of computer.rooms ?? []) {
      const project = room.workspaceId ? byProject.get('p:' + room.workspaceId) : undefined
      if (project) (project.rooms ??= []).push(room)
    }
    for (const project of byProject.values()) project.sessions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    // Projects by their newest session; 无项目 last, as on the computer's own page.
    const projects = [...byProject.values()].sort(
      (a, b) =>
        Number(a.id === null) - Number(b.id === null)
        || (b.sessions[0] ? Date.parse(b.sessions[0].updatedAt) : 0) - (a.sessions[0] ? Date.parse(a.sessions[0].updatedAt) : 0),
    )
    const state = computerState(computer)
    const live = computer.state === 'online'
    // What waits in a chat room there is the Agents space's to count: this list holds Code sessions, and a header
    // that says 3 over a list of 2 sends the person looking for a session that is not there.
    const waitingCount = live ? needsYouCount(there, { space: 'code' }) : 0
    const runningCount = live ? Math.max(computer.running ?? 0, sessionRunning) : 0
    return [
      {
        hostId: computer.hostId,
        name: computer.name,
        state: computer.state,
        stateText: state.text,
        stateWord: computer.state === 'offline' ? COPY.offline : state.text,
        stateTone: state.tone,
        detail: computerDetail(computer),
        live,
        waitingCount,
        runningCount,
        failedCount: live ? failedCount : 0,
        projects,
        count: sessions.length,
        capped: computer.directoryVersion ? !!computer.hasMoreSessions : sessions.length >= COMPUTER_SESSION_LIMIT,
        ...(computer.directoryVersion ? { canRun: computer.canRun === true, managed: !!computer.sshTarget && !!computer.sshAllowed } : {}),
        ...(computer.hasMoreSessions && sessions.length ? { after: sessions.at(-1)!.taskId } : {}),
        ...(computer.generation ? { generation: computer.generation } : {}),
      },
    ]
  })
}

/**
 * The computer choice on the start screen of `current`: always where the menu also leads to 添加电脑… (`canAdd`), else
 * while a computer other than `current` can take the session, so one that stops answering still offers the way on. A
 * computer's own window (`ownWindow`) can start only on itself or this Mac (main refuses remote-to-remote starts), so
 * the others are left out there.
 */
export function startComputers(
  view: ComputersView | undefined,
  { current, canAdd = false, ownWindow = false }: { current?: string | undefined; canAdd?: boolean; ownWindow?: boolean } = {},
): ComputerSummary[] {
  if (!view || view.computers.length === 0) return []
  if (canAdd) return view.computers
  const eligible = ownWindow ? view.computers.filter(computer => computer.local || computer.hostId === current) : view.computers
  return eligible.some(computer => computer.hostId !== current && (computer.local || computer.state === 'online')) ? eligible : []
}
