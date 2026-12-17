import {
  advanceNotificationFeed,
  cleanNotificationTitle,
  isStatefulNotificationKind,
  notificationEnabledFor,
  type AppSnapshot,
  type DesktopNotificationConsent,
  type HostNotificationItem,
  type TaskSummary,
  type TeamSummary,
} from '@latch-code/protocol'
import { defineCopy } from './i18n.ts'
import { remoteWorkItemOf } from './notificationCenter.ts'
import { currentShell, type NotificationPreferences } from './shell.ts'
import { readStorage } from './storageKeys.ts'

const COPY = defineCopy(
  {
    approval: '有一个请求等你处理。',
    approvalElevated: '有一个高风险操作等你确认。',
    planApproval: '实现方案已就绪，等你确认。',
    question: '有一个问题等你回答。',
    questions: (count: number) => `有 ${count} 个问题等你回答。`,
    proposalReady: '团队分工草案已就绪，等你确认。',
    stuck: '一个会话遇到阻塞，等你处理。',
    failure: '一个会话失败了。',
    loginRequired: '一个会话需要重新登录后才能继续。',
    processExited: '一个会话的进程意外退出，点击查看。',
    turnEnded: '一个会话的回合意外中断，点击查看。',
    unknownOutcome: '一个会话中断，有结果未知待核对。',
    unknownOutcomeCount: (count: number) => `一个会话中断，有 ${count} 条结果未知待核对。`,
    schedulePaused: '一个定时任务已暂停，需要你检查。',
    completion: '一个会话已完成。',
    teamReady: '团队本轮工作已完成汇总。',
    scheduleResult: '一个定时任务已完成。',
    prFeedback: '跟进的 PR 有新评审或检查反馈。',
    remoteApproval: '工作电脑上的委托等你审批，请到那台电脑处理。',
    remoteCompleted: '工作电脑上的委托已完成。',
    remoteFailed: '工作电脑上的委托执行失败。',
    untitled: '未命名会话',
    test: '这是一条测试通知。',
  },
  {
    approval: 'A request needs your attention.',
    approvalElevated: 'A high-risk request needs your confirmation.',
    planApproval: 'A plan is ready for your review.',
    question: 'A question needs an answer.',
    questions: (count: number) => `${count} questions need your answers.`,
    proposalReady: 'A team proposal is ready for your review.',
    stuck: 'A session is blocked and needs you.',
    failure: 'A session failed.',
    loginRequired: 'A session needs you to sign in again.',
    processExited: 'A session process exited unexpectedly.',
    turnEnded: 'A session turn ended unexpectedly.',
    unknownOutcome: 'A session ended with unverified actions.',
    unknownOutcomeCount: (count: number) => `A session ended with ${count} unverified actions.`,
    schedulePaused: 'A scheduled run paused and needs attention.',
    completion: 'A session finished.',
    teamReady: 'A team round finished.',
    scheduleResult: 'A scheduled run finished.',
    prFeedback: 'A followed PR has new feedback.',
    remoteApproval: 'A delegation on the work computer needs your approval there.',
    remoteCompleted: 'A delegation on the work computer finished.',
    remoteFailed: 'A delegation on the work computer failed.',
    untitled: 'Untitled session',
    test: 'This is a test notification.',
  },
)

export interface BrowserNotificationView extends NotificationPreferences {
  permission?: NotificationPermission
  /**
   * A decision came while the page was in the background and the browser was never asked for permission: the page may
   * offer to turn notifications on, from a press (`enableFromOffer`).
   */
  offer?: boolean
}

interface StoredBrowserPreferences {
  version: 1
  preferences: { completion: boolean; failure: boolean; approval: boolean; title: boolean; sound: boolean }
  consent: DesktopNotificationConsent
}

export interface BrowserNotificationEnv {
  supported: () => boolean
  permission: () => NotificationPermission
  requestPermission: () => Promise<NotificationPermission>
  show: (options: { id: string; title: string; body: string; silent?: boolean; onClick: () => void }) => { close: () => void } | undefined
  read: (key: string) => string | null
  write: (key: string, value: string) => void
  now?: () => number
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
const BURST_WINDOW_MS = 2_000

/** A delegation followed on a work computer (`rwa:`, `rwd:`, `rwf:` from the Host) has no session here. */
const REMOTE_WORK_EVENT = /^rw[adf]:/u

function bodyFor(
  item: Pick<
    HostNotificationItem,
    'eventId' | 'sessionId' | 'kind' | 'risk' | 'endReason' | 'unknownCount' | 'questionCount' | 'projectName' | 'agentName'
  >,
  includeContext: boolean,
): string {
  let base: string
  if (REMOTE_WORK_EVENT.test(item.eventId) && !item.sessionId)
    base = item.kind === 'approval' ? COPY.remoteApproval : item.kind === 'failed' ? COPY.remoteFailed : COPY.remoteCompleted
  else
    switch (item.kind) {
      case 'approval':
        base = item.risk === 'elevated' ? COPY.approvalElevated : COPY.approval
        break
      case 'plan-approval':
        base = COPY.planApproval
        break
      case 'question':
        base = item.questionCount && item.questionCount > 1 ? COPY.questions(item.questionCount) : COPY.question
        break
      case 'proposal-ready':
        base = COPY.proposalReady
        break
      case 'stuck':
        base = COPY.stuck
        break
      case 'team-ready':
        base = COPY.teamReady
        break
      case 'schedule-result':
        base = COPY.scheduleResult
        break
      case 'pr-feedback':
        base = COPY.prFeedback
        break
      case 'unknown-outcome':
        base = item.unknownCount && item.unknownCount > 0 ? COPY.unknownOutcomeCount(item.unknownCount) : COPY.unknownOutcome
        break
      case 'failed':
        base =
          item.endReason === 'login-required'
            ? COPY.loginRequired
            : item.endReason === 'process-exited'
              ? COPY.processExited
              : item.endReason === 'turn-ended'
                ? COPY.turnEnded
                : COPY.failure
        break
      case 'schedule-paused':
        base = COPY.schedulePaused
        break
      default:
        base = COPY.completion
        break
    }
  if (!includeContext) return base
  const contextParts: string[] = []
  const project = cleanNotificationTitle(item.projectName, 60)
  const agent = cleanNotificationTitle(item.agentName, 60)
  if (project) contextParts.push(project)
  if (agent && agent !== project) contextParts.push(agent)
  return contextParts.length ? `${contextParts.join(' · ')} — ${base}` : base
}

function parseStored(raw: string | null): StoredBrowserPreferences {
  const fallback: StoredBrowserPreferences = {
    version: 1,
    preferences: { completion: false, failure: false, approval: false, title: false, sound: true },
    consent: 'unasked',
  }
  if (!raw) return fallback
  try {
    const value = JSON.parse(raw) as Partial<StoredBrowserPreferences>
    const prefs = value?.preferences as Partial<StoredBrowserPreferences['preferences']> | undefined
    if (
      value?.version !== 1
      || !prefs
      || typeof prefs.completion !== 'boolean'
      || typeof prefs.approval !== 'boolean'
      || typeof prefs.title !== 'boolean'
      || (prefs.failure !== undefined && typeof prefs.failure !== 'boolean')
      || (prefs.sound !== undefined && typeof prefs.sound !== 'boolean')
      || (value.consent !== 'unasked' && value.consent !== 'accepted' && value.consent !== 'declined')
    ) {
      return fallback
    }
    return {
      version: 1,
      preferences: {
        completion: prefs.completion,
        failure: prefs.failure ?? prefs.completion,
        approval: prefs.approval,
        title: prefs.title,
        sound: prefs.sound ?? true,
      },
      consent: value.consent,
    }
  } catch {
    return fallback
  }
}

function defaultEnv(): BrowserNotificationEnv {
  return {
    supported: () => typeof window !== 'undefined' && 'Notification' in window,
    permission: () => (typeof window !== 'undefined' && 'Notification' in window ? window.Notification.permission : 'denied'),
    requestPermission: async () =>
      typeof window !== 'undefined' && 'Notification' in window ? window.Notification.requestPermission() : 'denied',
    show: ({ id, title, body, silent, onClick }) => {
      if (typeof window === 'undefined' || !('Notification' in window) || window.Notification.permission !== 'granted') return undefined
      const instance = new window.Notification(title, { body, tag: id, ...(silent ? { silent: true } : {}) })
      instance.onclick = () => {
        try {
          window.focus()
        } catch {
          /* Focus best-effort. */
        }
        onClick()
        instance.close()
      }
      return { close: () => instance.close() }
    },
    read: key => readStorage('localStorage', key),
    write: (key, value) => {
      try {
        globalThis.localStorage?.setItem(key, value)
      } catch {
        /* Keep in-memory state functional if storage is unavailable. */
      }
    },
  }
}

export function createBrowserNotifications(storageKey: string, env: BrowserNotificationEnv = defaultEnv()) {
  let state = parseStored(env.read(storageKey))
  let watermark: number | undefined
  const activeHandles = new Map<string, { sessionId?: string; stateful: boolean; close: () => void }>()
  const burst = new Map<string, number>()
  const stateListeners = new Set<(view: BrowserNotificationView) => void>()
  const openListeners = new Set<(sessionId: string, approvalId?: string) => void>()
  const itemListeners = new Set<(itemId: string, eventId: string) => void>()
  const now = env.now ?? Date.now
  /** A decision was missed in the background with permission never asked; only in memory, so a reload asks no sooner. */
  let missed = false

  const view = (): BrowserNotificationView => {
    const supported = env.supported()
    const permission = supported ? env.permission() : undefined
    const denied = permission === 'denied'
    return {
      ...(missed && permission === 'default' && state.consent === 'unasked' ? { offer: true } : {}),
      completion: denied ? false : state.preferences.completion,
      failure: denied ? false : state.preferences.failure,
      approval: denied ? false : state.preferences.approval,
      title: state.preferences.title,
      sound: state.preferences.sound,
      supported,
      consent: denied ? 'declined' : state.consent,
      ...(permission ? { permission } : {}),
    }
  }

  const persistAndPublish = (next: StoredBrowserPreferences) => {
    state = next
    env.write(storageKey, JSON.stringify(next))
    const current = view()
    for (const listener of stateListeners) listener(current)
    return current
  }

  const retractWhere = (shouldClose: (eventId: string, entry: { sessionId?: string; stateful: boolean }) => boolean) => {
    for (const [id, entry] of activeHandles) {
      if (!shouldClose(id, entry)) continue
      activeHandles.delete(id)
      try {
        entry.close()
      } catch {
        /* Ignore already-closed notifications. */
      }
    }
  }

  const controller = {
    get(): Promise<BrowserNotificationView> {
      return Promise.resolve(view())
    },
    async set(
      patch: Pick<NotificationPreferences, 'completion' | 'failure' | 'approval' | 'title' | 'sound'>,
    ): Promise<BrowserNotificationView | undefined> {
      if (
        typeof patch.completion !== 'boolean'
        || typeof patch.approval !== 'boolean'
        || typeof patch.title !== 'boolean'
        || (patch.failure !== undefined && typeof patch.failure !== 'boolean')
        || (patch.sound !== undefined && typeof patch.sound !== 'boolean')
      ) {
        return undefined
      }
      if (!env.supported()) return view()
      const nextFailure = patch.failure ?? patch.completion
      const nextSound = patch.sound ?? state.preferences.sound
      const enabling = patch.completion || nextFailure || patch.approval
      if (enabling && env.permission() === 'default') {
        const result = await env.requestPermission()
        if (result !== 'granted') {
          return persistAndPublish({
            version: 1,
            preferences: { completion: false, failure: false, approval: false, title: patch.title, sound: nextSound },
            consent: result === 'denied' ? 'declined' : state.consent,
          })
        }
      }
      if (enabling && env.permission() === 'denied') {
        return persistAndPublish({
          version: 1,
          preferences: { completion: false, failure: false, approval: false, title: patch.title, sound: nextSound },
          consent: 'declined',
        })
      }
      return persistAndPublish({
        version: 1,
        preferences: { completion: patch.completion, failure: nextFailure, approval: patch.approval, title: patch.title, sound: nextSound },
        consent: 'accepted',
      })
    },
    /**
     * The in-page offer's press: asks the browser (this must run inside the press, before anything is awaited) and turns
     * on the three event switches if it allows. The title switch keeps its value, off unless the person chose it.
     */
    enableFromOffer(): Promise<BrowserNotificationView | undefined> {
      missed = false
      return controller.set({
        completion: true,
        failure: true,
        approval: true,
        title: state.preferences.title,
        sound: state.preferences.sound,
      })
    },
    /** The offer closed: not asked again on this device until the person turns notifications on in settings. */
    declineOffer(): BrowserNotificationView {
      missed = false
      return persistAndPublish({ ...state, consent: 'declined' })
    },
    async test(): Promise<boolean> {
      if (!env.supported()) return false
      if (env.permission() === 'default') {
        const granted = await env.requestPermission()
        if (granted !== 'granted') {
          if (granted === 'denied') {
            persistAndPublish({
              version: 1,
              preferences: { ...state.preferences, completion: false, failure: false, approval: false },
              consent: 'declined',
            })
          }
          return false
        }
      }
      if (env.permission() !== 'granted') return false
      const handle = env.show({
        id: `test:${now()}`,
        title: 'Latch',
        body: COPY.test,
        silent: !state.preferences.sound,
        onClick: () => {},
      })
      return handle !== undefined
    },
    subscribeState(listener: (state: BrowserNotificationView) => void): () => void {
      stateListeners.add(listener)
      return () => {
        stateListeners.delete(listener)
      }
    },
    subscribe(listener: (sessionId: string, approvalId?: string) => void): () => void {
      openListeners.add(listener)
      return () => {
        openListeners.delete(listener)
      }
    },
    /** A remote delegation's notification was clicked: its 待办 and the event to mark read, as the center opens it. */
    subscribeWorkItem(listener: (itemId: string, eventId: string) => void): () => void {
      itemListeners.add(listener)
      return () => {
        itemListeners.delete(listener)
      }
    },
    observe(
      snapshot: Pick<AppSnapshot, 'notifications'> & {
        tasks?: readonly Pick<TaskSummary, 'id' | 'status' | 'archived'>[]
        teams?: readonly Pick<TeamSummary, 'leadSessionId' | 'state'>[]
      },
      context: { appFocused: boolean; visibleSessionId?: string | null },
    ): void {
      const step = advanceNotificationFeed(watermark, snapshot.notifications)
      watermark = step.watermark
      const liveIds = new Set(
        (snapshot.tasks ?? [])
          .filter(task => !task.archived && (task.status === 'running' || task.status === 'waiting-approval'))
          .map(task => task.id),
      )
      const openLeadIds = new Set(
        (snapshot.teams ?? []).filter(team => team.state === 'running' || team.state === 'returning').map(team => team.leadSessionId),
      )
      if (step.activeIds) {
        retractWhere(
          (id, entry) =>
            ((entry.stateful || /^(?:rdy|prf|rwd):/u.test(id)) && !step.activeIds!.has(id))
            || (!entry.stateful && entry.sessionId !== undefined && (liveIds.has(entry.sessionId) || openLeadIds.has(entry.sessionId))),
        )
      } else if (liveIds.size > 0 || openLeadIds.size > 0) {
        retractWhere(
          (_id, entry) =>
            !entry.stateful && entry.sessionId !== undefined && (liveIds.has(entry.sessionId) || openLeadIds.has(entry.sessionId)),
        )
      }
      if (context.appFocused && context.visibleSessionId) {
        retractWhere((_id, entry) => entry.sessionId === context.visibleSessionId)
      }
      if (
        !missed
        && !context.appFocused
        && state.consent === 'unasked'
        && env.supported()
        && env.permission() === 'default'
        && step.fresh.some(item => item.category === 'decision')
      ) {
        missed = true
        const current = view()
        for (const listener of stateListeners) listener(current)
      }
      if (!env.supported() || env.permission() !== 'granted') return
      for (const item of step.fresh) {
        if (context.appFocused) continue
        if (
          item.category !== 'decision'
          && item.kind !== 'schedule-paused'
          && item.sessionId
          && (liveIds.has(item.sessionId) || openLeadIds.has(item.sessionId))
        ) {
          continue
        }
        if (state.consent === 'unasked') {
          persistAndPublish({
            version: 1,
            preferences: { ...state.preferences, completion: true, failure: true, approval: true },
            consent: 'accepted',
          })
        }
        if (!notificationEnabledFor(item.category, state.preferences)) continue
        const burstKey = `${item.sessionId ?? item.eventId}\u0000${item.category}`
        if (now() - (burst.get(burstKey) ?? -Infinity) < BURST_WINDOW_MS) continue
        burst.set(burstKey, now())
        const title = state.preferences.title ? cleanNotificationTitle(item.sessionTitle, 120) || COPY.untitled : 'Latch'
        const validSession = item.sessionId && SESSION_ID.test(item.sessionId) ? item.sessionId : undefined
        const validApproval =
          (item.kind === 'approval' || item.kind === 'plan-approval') && item.targetId && SESSION_ID.test(item.targetId)
            ? item.targetId
            : undefined
        // A delegation on a work computer has no session here: its notification opens its 待办 instead.
        const workItem = validSession ? undefined : remoteWorkItemOf(item)
        const validItem = workItem && SESSION_ID.test(workItem) ? workItem : undefined
        const handle = env.show({
          id: item.eventId,
          title,
          // With titles off the body still names the project, as the desktop banner does; a private session's names
          // nothing. Only an explicit `private: false` counts as public, since an older Host sends no marker.
          body: bodyFor(item, state.preferences.title || item.private === false),
          silent: !state.preferences.sound,
          onClick: () => {
            if (validSession) for (const listener of openListeners) listener(validSession, validApproval)
            else if (validItem) {
              retractWhere(id => id === item.eventId)
              for (const listener of itemListeners) listener(validItem, item.eventId)
            }
          },
        })
        if (handle) {
          activeHandles.get(item.eventId)?.close()
          activeHandles.set(item.eventId, {
            ...(validSession ? { sessionId: validSession } : {}),
            stateful: isStatefulNotificationKind(item.kind),
            close: handle.close,
          })
        }
      }
    },
    close(): void {
      retractWhere(() => true)
    },
  }
  return controller
}

const controllers = new Map<string, ReturnType<typeof createBrowserNotifications>>()

/** Returns the shared browser notification controller for `(origin, deviceId)` when running outside Electron. */
export function browserNotificationsFor(deviceId?: string) {
  if (currentShell()?.notifications) return undefined
  const origin = typeof location !== 'undefined' ? location.origin : 'browser'
  const key = `latch.notifications.${origin}.${deviceId ?? 'default'}`
  let controller = controllers.get(key)
  if (!controller) {
    controller = createBrowserNotifications(key)
    controllers.set(key, controller)
  }
  return controller
}
