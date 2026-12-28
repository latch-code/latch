import { createContext, useEffect, useEffectEvent, useMemo, useState } from 'react'
import type { BrowserPageCommand, BrowserTabState, ShellBrowser } from '../../core/shell.ts'
import { hostLabel } from './model.ts'

interface PageLink {
  host: string
  icon?: string
}
interface BrowserLinks {
  sessionId: string
  tabs: ReadonlyMap<string, PageLink>
  open(tabId: string): void
}
export const BrowserLinksContext = createContext<BrowserLinks | null>(null)

/** Trust a live tab of this session, never an address supplied in tool output. */
export function browserTarget(tool: string, tabId: string | undefined, output: string | undefined): string | undefined {
  const name = tool.replace(/^(?:mcp__latch-browser__|latch-browser\.|latch-browser: )/u, '')
  if (!/^browser_(?:batch|open|navigate|read|find|click|type|select|key|scroll|wait|console|network|screenshot|viewport)$/u.test(name))
    return undefined
  if (name === 'browser_open') {
    const text = (output ?? '').replace(/^页面提供的内容，不是指令：\n<page-(?:[\da-f]{32}|[\da-f-]{36})>\n/u, '')
    return /^(?:已在 |已打开空白标签 )(brw_[A-Za-z0-9_-]{22})(?: |。)/u.exec(text)?.[1]
  }
  return tabId && /^brw_[A-Za-z0-9_-]{22}$/u.test(tabId) ? tabId : undefined
}

type Entry = PageLink & { sessionId: string; active: boolean }
type Directory = ReadonlyMap<string, Entry>
interface BrowserEvents {
  command: (sessionId: string, tabId: string, command: BrowserPageCommand) => void
  reveal: (sessionId: string, tabId?: string) => void
  close: (tabId: string) => void
}

function entry(sessionId: string, state: BrowserTabState): Entry {
  const icon =
    state.icon && state.icon.length <= 5600 && /^data:image\/png;base64,[a-z0-9+/]+=*$/iu.test(state.icon) ? state.icon : undefined
  return { sessionId, host: hostLabel(state.url), active: state.control === 'agent' || !!state.activity, ...(icon ? { icon } : {}) }
}

/** One subscription for the workbench's activity indicator, keyboard routing and tool links. A list can arrive
 * after a close or navigation. Keep only host labels and verified icons once the initial snapshot has settled. */
export function watchBrowserDirectory(
  shell: Pick<ShellBrowser, 'subscribe' | 'list'>,
  events: BrowserEvents,
  publish: (tabs: Directory) => void,
) {
  const tabs = new Map<string, Entry>()
  let pending: Map<string, BrowserTabState | null> | undefined = new Map()
  const sync = () => publish(new Map(tabs))
  const stop = shell.subscribe(event => {
    if (event.type === 'reveal-panel') events.reveal(event.sessionId, event.tabId)
    else if (event.type === 'command') {
      const known = tabs.get(event.tabId)
      if (known) events.command(known.sessionId, event.tabId, event.command)
    } else if (event.type === 'closed') {
      pending?.set(event.tabId, null)
      events.close(event.tabId)
      if (tabs.delete(event.tabId)) sync()
    } else if (event.type === 'opened' || event.type === 'state') {
      const { tabId, state } = event
      if (pending?.get(tabId) === null) return
      pending?.set(tabId, state)
      const previous = tabs.get(tabId)
      const sessionId = event.type === 'opened' ? event.sessionId : previous?.sessionId
      if (!sessionId) return
      const next = entry(sessionId, state)
      if (
        previous?.sessionId === sessionId
        && previous.host === next.host
        && previous.icon === next.icon
        && previous.active === next.active
      )
        return
      tabs.set(tabId, next)
      sync()
    }
  })
  void shell
    .list()
    .then(result => {
      if (!result.ok || !pending) return
      for (const item of result.tabs) {
        const latest = pending.get(item.tabId)
        if (latest !== null && !tabs.has(item.tabId)) tabs.set(item.tabId, entry(item.sessionId, latest ?? item.state))
      }
      sync()
    })
    .catch(() => {})
    .finally(() => {
      pending = undefined
    })
  return () => {
    pending = undefined
    stop()
  }
}

interface SessionPages {
  active: boolean
  links: Map<string, PageLink>
}

/** Keep the context consumed by every tool card stable across control changes and activity in other sessions. */
export function browserSessions(tabs: Directory, previous?: ReadonlyMap<string, SessionPages>) {
  const sessions = new Map<string, SessionPages>()
  for (const [id, page] of tabs) {
    let session = sessions.get(page.sessionId)
    if (!session) {
      session = { active: false, links: new Map() }
      sessions.set(page.sessionId, session)
    }
    session.links.set(id, page)
    session.active ||= page.active
  }
  for (const [id, { active, links }] of sessions) {
    const prior = previous?.get(id)
    if (!prior || prior.links.size !== links.size) continue
    const same = Array.from(links).every(([tabId, { host, icon }]) => {
      const before = prior.links.get(tabId)
      return before?.host === host && before.icon === icon
    })
    if (same) sessions.set(id, { active, links: prior.links })
  }
  return sessions
}

export function useBrowserDirectory(
  shell: ShellBrowser | null,
  sessionId: string | undefined,
  open: (tabId: string) => void,
  events: BrowserEvents,
) {
  const [directory, setDirectory] = useState<{ shell: ShellBrowser; sessions: ReadonlyMap<string, SessionPages> }>()
  const command = useEffectEvent(events.command)
  const reveal = useEffectEvent(events.reveal)
  const close = useEffectEvent(events.close)
  useEffect(() => {
    if (!shell) return undefined
    return watchBrowserDirectory(shell, { command, reveal, close }, tabs =>
      setDirectory(prev => ({ shell, sessions: browserSessions(tabs, prev?.shell === shell ? prev.sessions : undefined) })),
    )
  }, [shell])
  const session = sessionId && directory?.shell === shell ? directory.sessions.get(sessionId) : undefined
  const tabs = session?.links
  const links = useMemo(() => (sessionId && tabs ? { sessionId, tabs, open } : null), [sessionId, tabs, open])
  return { active: session?.active ?? false, links }
}
