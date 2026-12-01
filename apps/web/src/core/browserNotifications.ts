import {
  advanceNotificationFeed,
  cleanNotificationTitle,
  isStatefulNotificationKind,
  notificationPreferenceKey,
  type AppSnapshot,
  type DesktopNotificationConsent,
  type HostNotificationItem,
} from '@latch-code/protocol'
import { defineCopy } from './i18n.ts'
import { currentShell, type NotificationPreferences } from './shell.ts'
import { readStorage } from './storageKeys.ts'

const COPY = defineCopy(
  {
    approval: '有一个请求等你处理。',
    approvalElevated: '有一个高风险操作等你确认。',
    planApproval: '实现方案已就绪，等你确认。',
    question: '有一个问题等你回答。',
    proposalReady: '团队分工草案已就绪，等你确认。',
    stuck: '一个会话遇到阻塞，等你处理。',
    failure: '一个会话失败了。',
    unknownOutcome: '一个会话中断，有结果未知待核对。',
    schedulePaused: '一个定时任务已暂停，需要你检查。',
    completion: '一个会话已完成。',
    teamReady: '团队本轮工作已完成汇总。',
    scheduleResult: '一个定时任务已完成。',
    prFeedback: '跟进的 PR 有新评审或检查反馈。',
    untitled: '未命名会话',
  },
  {
    approval: 'A request needs your attention.',
    approvalElevated: 'A high-risk request needs your confirmation.',
    planApproval: 'A plan is ready for your review.',
    question: 'A question needs an answer.',
    proposalReady: 'A team proposal is ready for your review.',
    stuck: 'A session is blocked and needs you.',
    failure: 'A session failed.',
    unknownOutcome: 'A session ended with unverified actions.',
    schedulePaused: 'A scheduled run paused and needs attention.',
    completion: 'A session finished.',
    teamReady: 'A team round finished.',
    scheduleResult: 'A scheduled run finished.',
    prFeedback: 'A followed PR has new feedback.',
    untitled: 'Untitled session',
  },
)

export interface BrowserNotificationView extends NotificationPreferences {
  permission?: NotificationPermission
}

interface StoredBrowserPreferences {
  version: 1
  preferences: { completion: boolean; approval: boolean; title: boolean }
  consent: DesktopNotificationConsent
}

export interface BrowserNotificationEnv {
  supported: () => boolean
  permission: () => NotificationPermission
  requestPermission: () => Promise<NotificationPermission>
  show: (options: { id: string; title: string; body: string; onClick: () => void }) => { close: () => void } | undefined
  read: (key: string) => string | null
  write: (key: string, value: string) => void
  now?: () => number
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
const BURST_WINDOW_MS = 2_000

function bodyFor(item: Pick<HostNotificationItem, 'kind' | 'risk'>): string {
  switch (item.kind) {
    case 'approval':
      return item.risk === 'elevated' ? COPY.approvalElevated : COPY.approval
    case 'plan-approval':
      return COPY.planApproval
    case 'question':
      return COPY.question
    case 'proposal-ready':
      return COPY.proposalReady
    case 'stuck':
      return COPY.stuck
    case 'team-ready':
      return COPY.teamReady
    case 'schedule-result':
      return COPY.scheduleResult
    case 'pr-feedback':
      return COPY.prFeedback
    case 'unknown-outcome':
      return COPY.unknownOutcome
    case 'failed':
      return COPY.failure
    case 'schedule-paused':
      return COPY.schedulePaused
    default:
      return COPY.completion
  }
}

function parseStored(raw: string | null): StoredBrowserPreferences {
  const fallback: StoredBrowserPreferences = {
    version: 1,
    preferences: { completion: false, approval: false, title: false },
    consent: 'unasked',
  }
  if (!raw) return fallback
  try {
    const value = JSON.parse(raw) as Partial<StoredBrowserPreferences>
    const prefs = value?.preferences
    if (
      value?.version !== 1
      || !prefs
      || typeof prefs.completion !== 'boolean'
      || typeof prefs.approval !== 'boolean'
      || typeof prefs.title !== 'boolean'
      || (value.consent !== 'unasked' && value.consent !== 'accepted' && value.consent !== 'declined')
    ) {
      return fallback
    }
    return {
      version: 1,
      preferences: { completion: prefs.completion, approval: prefs.approval, title: prefs.title },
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
    show: ({ id, title, body, onClick }) => {
      if (typeof window === 'undefined' || !('Notification' in window) || window.Notification.permission !== 'granted') return undefined
      const instance = new window.Notification(title, { body, tag: id })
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
  const openListeners = new Set<(sessionId: string) => void>()
  const now = env.now ?? Date.now

  const view = (): BrowserNotificationView => {
    const supported = env.supported()
    const permission = supported ? env.permission() : undefined
    const denied = permission === 'denied'
    return {
      completion: denied ? false : state.preferences.completion,
      approval: denied ? false : state.preferences.approval,
      title: state.preferences.title,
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

  return {
    get(): Promise<BrowserNotificationView> {
      return Promise.resolve(view())
    },
    async set(patch: Pick<NotificationPreferences, 'completion' | 'approval' | 'title'>): Promise<BrowserNotificationView | undefined> {
      if (typeof patch.completion !== 'boolean' || typeof patch.approval !== 'boolean' || typeof patch.title !== 'boolean') {
        return undefined
      }
      if (!env.supported()) return view()
      const enabling = patch.completion || patch.approval
      if (enabling && env.permission() === 'default') {
        const result = await env.requestPermission()
        if (result !== 'granted') {
          return persistAndPublish({
            version: 1,
            preferences: { completion: false, approval: false, title: patch.title },
            consent: result === 'denied' ? 'declined' : state.consent,
          })
        }
      }
      if (enabling && env.permission() === 'denied') {
        return persistAndPublish({
          version: 1,
          preferences: { completion: false, approval: false, title: patch.title },
          consent: 'declined',
        })
      }
      return persistAndPublish({
        version: 1,
        preferences: { completion: patch.completion, approval: patch.approval, title: patch.title },
        consent: 'accepted',
      })
    },
    subscribeState(listener: (state: BrowserNotificationView) => void): () => void {
      stateListeners.add(listener)
      return () => {
        stateListeners.delete(listener)
      }
    },
    subscribe(listener: (sessionId: string) => void): () => void {
      openListeners.add(listener)
      return () => {
        openListeners.delete(listener)
      }
    },
    observe(snapshot: Pick<AppSnapshot, 'notifications'>, context: { appFocused: boolean; visibleSessionId?: string | null }): void {
      const step = advanceNotificationFeed(watermark, snapshot.notifications)
      watermark = step.watermark
      if (step.activeIds) {
        retractWhere((id, entry) => entry.stateful && !step.activeIds!.has(id))
      }
      if (context.appFocused && context.visibleSessionId) {
        retractWhere((_id, entry) => entry.sessionId === context.visibleSessionId)
      }
      if (!env.supported() || env.permission() !== 'granted') return
      for (const item of step.fresh) {
        if (context.appFocused) continue
        if (state.consent === 'unasked') {
          persistAndPublish({
            version: 1,
            preferences: { ...state.preferences, completion: true, approval: true },
            consent: 'accepted',
          })
        }
        const key = notificationPreferenceKey(item.category)
        if (!state.preferences[key]) continue
        const burstKey = `${item.sessionId ?? item.eventId}\u0000${item.category}`
        if (now() - (burst.get(burstKey) ?? -Infinity) < BURST_WINDOW_MS) continue
        burst.set(burstKey, now())
        const title = state.preferences.title ? cleanNotificationTitle(item.sessionTitle, 120) || COPY.untitled : 'Latch'
        const validSession = item.sessionId && SESSION_ID.test(item.sessionId) ? item.sessionId : undefined
        const handle = env.show({
          id: item.eventId,
          title,
          body: bodyFor(item),
          onClick: () => {
            if (validSession) for (const listener of openListeners) listener(validSession)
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
