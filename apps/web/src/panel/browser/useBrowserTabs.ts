import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useStableCallback } from '../../hooks/useStableCallback.ts'
import type { BrowserColorScheme, BrowserPreset, ShellBrowser } from '../../core/shell.ts'
import { endedTabs, noticeText, refusalText, withEvent, reconcileBrowserTabs, type KnownTab } from './model.ts'
import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    takeOverFailed: '没有接手，请重试',
    handBackFailed: '没有交还，请重试',
    viewportFailed: '没有改变视口',
    appearanceFailed: '外观设置未生效，请重新载入页面后重试',
  },
  {
    takeOverFailed: 'Couldn’t take over. Try again.',
    handBackFailed: 'Couldn’t return control. Try again.',
    viewportFailed: 'Couldn’t change the viewport',
    appearanceFailed: 'Appearance could not be applied. Reload the page and try again.',
  },
)

const NOTICE_MS = 4_000

/**
 * The tabs of one session in the desktop app's preview browser. Main keeps every tab of the window; this lists them (a
 * page that reloaded gets them back), follows main's events and asks main for every change. Nothing here is optimistic:
 * a tab's state is what main last reported.
 */
export function useBrowserTabs({
  shell,
  sessionId,
  projectId,
  onHidden,
}: {
  shell: ShellBrowser
  sessionId: string
  projectId: string
  /** Main hid a tab (its page went away): whatever placed it must place it again. */
  onHidden?: (tabId: string) => void
}) {
  const hide = useStableCallback((id: string) => onHidden?.(id))
  const [all, setAll] = useState<KnownTab[]>([])
  const [listed, setListed] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [active, setActive] = useState<string>()
  const [notice, setNotice] = useState<() => string>()
  const [failure, setFailure] = useState<() => string>()
  const allRef = useRef(all)
  // A late list must not put a tab back after close or undo state changes from the subscription.
  type TabEvent = Parameters<typeof withEvent>[1]
  const listing = useRef<Map<string, TabEvent> | undefined>(undefined)
  const pendingReveal = useRef<string | undefined>(undefined)
  const selected = useRef<string | undefined>(undefined)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const say = (text: () => string) => {
    clearTimeout(noticeTimer.current)
    setNotice(() => text)
    noticeTimer.current = setTimeout(() => setNotice(undefined), NOTICE_MS)
  }

  const list = useStableCallback(async () => {
    const updates = new Map<string, TabEvent>()
    listing.current = updates
    setListed('loading')
    try {
      const answer = await shell.list()
      if (listing.current !== updates) return
      if (!answer.ok) {
        setListed('failed')
        return
      }
      const now = Date.now()
      setAll(previous => reconcileBrowserTabs(previous, answer.tabs, updates.values(), now))
      setActive(current => {
        const revealed = pendingReveal.current
        if (revealed && answer.tabs.some(tab => tab.tabId === revealed && tab.sessionId === sessionId)) {
          pendingReveal.current = undefined
          return revealed
        }
        return current ?? answer.tabs.filter(tab => tab.sessionId === sessionId).at(-1)?.tabId
      })
      setListed('ready')
    } catch {
      if (listing.current === updates) setListed('failed')
    } finally {
      if (listing.current === updates) listing.current = undefined
    }
  })

  useEffect(() => {
    const stop = shell.subscribe(event => {
      if (event.type === 'matches' || event.type === 'command') return
      if (event.type === 'hidden') {
        hide(event.tabId)
        return
      }
      // Follow the Agent only within this session's panel.
      if (event.type === 'reveal-panel') {
        if (event.sessionId === sessionId && event.tabId) {
          pendingReveal.current = event.tabId
          if (allRef.current.some(tab => tab.tabId === event.tabId && tab.sessionId === sessionId)) {
            pendingReveal.current = undefined
            setActive(event.tabId)
          }
        }
        return
      }
      if (event.type === 'reveal') {
        if (allRef.current.some(tab => tab.tabId === event.tabId && tab.sessionId === sessionId)) {
          pendingReveal.current = undefined
          setActive(event.tabId)
        } else {
          // A reveal can arrive right after auto-open mounted this panel, before shell.list() settles.
          pendingReveal.current = event.tabId
        }
        return
      }
      if (event.type === 'opened' && event.sessionId === sessionId && event.state.opener === 'agent') setActive(event.tabId)
      if (event.type === 'notice') {
        if (event.tabId === selected.current && allRef.current.some(tab => tab.tabId === event.tabId && tab.sessionId === sessionId))
          say(() => noticeText(event.notice, event.detail))
        return
      }
      const previous = listing.current?.get(event.tabId)
      if (previous?.type === 'closed' && event.type === 'state') return
      listing.current?.set(event.tabId, event.type === 'state' && previous?.type === 'opened' ? { ...previous, state: event.state } : event)
      setAll(previous => withEvent(previous, event, Date.now()))
      if (event.type === 'closed')
        setActive(current => {
          if (current !== event.tabId) return current
          const mine = allRef.current.filter(tab => tab.sessionId === sessionId && tab.tabId !== event.tabId)
          return mine.at(-1)?.tabId
        })
    })
    void list()
    return () => {
      stop()
      listing.current = undefined
      clearTimeout(noticeTimer.current)
    }
  }, [shell, sessionId, hide, list])

  const tabs = all.filter(tab => tab.sessionId === sessionId)
  const current = tabs.find(tab => tab.tabId === active) ?? tabs.at(-1)
  useLayoutEffect(() => {
    allRef.current = all
    selected.current = current?.tabId
  }, [all, current?.tabId])
  useEffect(() => {
    clearTimeout(noticeTimer.current)
    setNotice(undefined)
    setFailure(undefined)
  }, [sessionId, current?.tabId, current?.state.url])

  /** Opens a tab of this session, empty or at an address as typed; false (and a reason) when main refused it. */
  const open = async (url?: string, persistent = false): Promise<boolean> => {
    setFailure(undefined)
    const answer = await shell.open(projectId, sessionId, url ?? null, persistent)
    if (!answer.ok) {
      setFailure(() => () => refusalText(answer.error, answer.reason))
      return false
    }
    const tab: KnownTab = { tabId: answer.tabId, sessionId, projectId, state: answer.state }
    setAll(previous => (previous.some(item => item.tabId === tab.tabId) ? previous : [...previous, tab]))
    setActive(answer.tabId)
    return true
  }

  const navigate = async (tabId: string, url: string): Promise<boolean> => {
    setFailure(undefined)
    const answer = await shell.navigate(tabId, url)
    if (!answer.ok) setFailure(() => () => refusalText(answer.error, answer.reason))
    return answer.ok
  }

  const close = async (tabId: string) => {
    await shell.close(tabId)
  }

  /** Whatever main answers, the state event that follows is what the panel shows. */
  const settle = async (call: Promise<{ ok: boolean; error?: string }>, failed: () => string) => {
    const answer = await call
    if (!answer.ok) setFailure(() => failed)
    return answer.ok
  }

  return {
    tabs,
    /** Every tab of the window: the limit counts them all (tabs of ended sessions are closed as they end). */
    total: all.length,
    /** Tabs of the window's other sessions, closable from here. */
    others: all.filter(tab => tab.sessionId !== sessionId),
    current,
    listed,
    notice: notice?.(),
    failure: failure?.(),
    setFailure,
    say,
    select: setActive,
    list,
    open,
    navigate,
    close,
    /** 接手 and 交还给 Agent; absent from a shell without the Agent's browser. */
    takeOver: shell.takeOver ? (tabId: string) => settle(shell.takeOver!(tabId), () => COPY.takeOverFailed) : undefined,
    handBack: shell.handBack ? (tabId: string) => settle(shell.handBack!(tabId), () => COPY.handBackFailed) : undefined,
    viewport: (tabId: string, preset: BrowserPreset, rotated: boolean) =>
      settle(shell.setViewport(tabId, preset, rotated), () => COPY.viewportFailed),
    colorScheme: (tabId: string, scheme: BrowserColorScheme) => settle(shell.setColorScheme(tabId, scheme), () => COPY.appearanceFailed),
  }
}

/**
 * Closes the preview tabs of sessions the Host reports archived or deleted, whatever session the panel shows; a
 * reload's tabs are checked as soon as the listing arrives.
 */
export function useEndedSessionTabs(
  shell: ShellBrowser | null,
  snapshot: { tasks: ReadonlyArray<{ id: string; archived?: boolean }>; tasksComplete?: true },
  seesAll: boolean,
) {
  useEffect(() => {
    if (!shell) return
    let live = true
    void shell
      .list()
      .then(answer => {
        if (!live || !answer.ok) return
        for (const tabId of endedTabs(answer.tabs, snapshot, seesAll)) void shell.close(tabId)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [shell, snapshot.tasks, snapshot.tasksComplete, seesAll])
}
