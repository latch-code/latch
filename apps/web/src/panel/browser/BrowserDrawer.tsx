import { useEffect, useRef, useState } from 'react'
import { Button, Loading, MessageGlyph, SegmentedControl } from '@latch-code/ui'
import { VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy } from '../../core/i18n.ts'
import type { BrowserConsoleEntry, BrowserNetworkEntry, ShellBrowser } from '../../core/shell.ts'
import { consoleLine, failedRequest, logsDraft, networkStatus, sizeLabel } from './model.ts'

const COPY = defineCopy(
  {
    noErrors: '没有可以加入的错误',
    noFailed: '没有失败的请求',
    logTypes: '控制台或网络',
    console: '控制台',
    network: '网络',
    addSelected: '把选中的条目加入草稿',
    lastErrors: '把最近 20 条错误加入草稿',
    lastFailed: '把最近 20 个失败的请求加入草稿',
    add: '加入对话',
    reading: '正在读取…',
    emptyConsole: '没有控制台消息',
    emptyRequests: '没有请求',
    redacted: '加入的内容里有像密钥的文字，已隐藏',
  },
  {
    noErrors: 'No errors to add',
    noFailed: 'No failed requests',
    logTypes: 'Console or network',
    console: 'Console',
    network: 'Network',
    addSelected: 'Add selected entries to the draft',
    lastErrors: 'Add the last 20 errors to the draft',
    lastFailed: 'Add the last 20 failed requests to the draft',
    add: 'Add to chat',
    reading: 'Reading…',
    emptyConsole: 'No console messages',
    emptyRequests: 'No requests',
    redacted: 'Text resembling a secret key was hidden from the added content',
  },
)
const LOGS_EVERY_MS = 1_000

interface Logs {
  shell: ShellBrowser
  tabId: string
  page: string
  console: BrowserConsoleEntry[]
  network: BrowserNetworkEntry[]
}

/** IPC reads cannot be cancelled. A returning tab waits for its own stale read, never another tab's. */
function useBrowserLogs(shell: ShellBrowser, tabId: string, page: string, shown: boolean) {
  const [result, setResult] = useState<Logs>()
  const pending = useRef(new Map<string, Promise<void>>())
  useEffect(() => {
    if (!shown) return undefined
    const requests = pending.current
    let timer: number | undefined
    let revision = 0
    const refresh = () => {
      window.clearTimeout(timer)
      const version = ++revision
      if (document.hidden) return
      const current = () => version === revision && !document.hidden
      const running = requests.get(tabId)
      if (running) {
        void running.then(() => {
          if (current()) refresh()
        })
        return
      }
      const read = async () => {
        try {
          const answer = await shell.logs(tabId)
          if (current()) setResult(answer.ok ? { shell, tabId, page, console: answer.console, network: answer.network } : undefined)
        } catch {
          // A closing tab or a disconnected shell may reject. Retry only if the drawer remains visible.
          if (current()) setResult(undefined)
        }
      }
      const request = read().finally(() => {
        requests.delete(tabId)
        if (current()) timer = window.setTimeout(refresh, LOGS_EVERY_MS)
      })
      requests.set(tabId, request)
    }
    document.addEventListener('visibilitychange', refresh)
    refresh()
    return () => {
      revision++
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [shell, tabId, page, shown])
  return result?.tabId === tabId && result.shell === shell && result.page === page ? result : undefined
}

export function BrowserDrawer({
  shell,
  shown,
  tabId,
  page,
  onCompose,
  onNotice,
}: {
  shell: ShellBrowser
  shown: boolean
  tabId: string
  page: string
  onCompose?: ((text: string) => void) | undefined
  onNotice(text: () => string): void
}) {
  const [kind, setKind] = useState<'console' | 'network'>('console')
  const lists = useBrowserLogs(shell, tabId, page, shown)
  const [selected, setSelected] = useState<number[]>([])
  useEffect(() => setSelected([]), [kind, tabId, page])
  const rows = kind === 'console' ? (lists?.console.length ?? 0) : (lists?.network.length ?? 0)
  /** By main's sequence ID, so entries arriving meanwhile never shift what was chosen. */
  const toggle = (id: number) => setSelected(previous => (previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]))
  const add = () => {
    if (!lists || !onCompose) return
    const draft = logsDraft({ kind, page, console: lists.console, network: lists.network, selected })
    if (!draft) {
      onNotice(() => (kind === 'console' ? COPY.noErrors : COPY.noFailed))
      return
    }
    onCompose(draft.text)
    if (draft.redacted) onNotice(() => COPY.redacted)
    setSelected([])
  }
  return (
    <div className="browser-drawer">
      <div className="browser-drawer-head">
        <SegmentedControl
          label={COPY.logTypes}
          size="xs"
          value={kind}
          options={[
            { value: 'console', label: COPY.console },
            { value: 'network', label: COPY.network },
          ]}
          onValueChange={setKind}
        />
        <span className="browser-space" />
        {onCompose && (
          <Button
            size="xs"
            variant="ghost"
            icon={MessageGlyph}
            tooltip={selected.length ? COPY.addSelected : kind === 'console' ? COPY.lastErrors : COPY.lastFailed}
            onClick={add}>
            {COPY.add}
          </Button>
        )}
      </div>
      <div
        className="browser-drawer-list"
        role="listbox"
        aria-multiselectable="true"
        aria-label={kind === 'console' ? COPY.console : COPY.network}
        tabIndex={0}>
        {!lists ? (
          <Loading label={COPY.reading} />
        ) : rows === 0 ? (
          <p className="browser-drawer-empty">{kind === 'console' ? COPY.emptyConsole : COPY.emptyRequests}</p>
        ) : kind === 'console' ? (
          lists.console.map(entry => (
            <div
              key={entry.id}
              role="option"
              aria-selected={selected.includes(entry.id)}
              className="browser-log"
              data-level={entry.level}
              onClick={() => toggle(entry.id)}>
              <VisibleText text={consoleLine(entry)} />
            </div>
          ))
        ) : (
          lists.network.map(entry => (
            <div
              key={entry.id}
              role="option"
              aria-selected={selected.includes(entry.id)}
              className="browser-request"
              data-failed={failedRequest(entry) ? '' : undefined}
              onClick={() => toggle(entry.id)}>
              <span className="browser-request-method">{entry.method}</span>
              <span className="browser-request-url">
                <VisibleText text={entry.url} />
              </span>
              <span className="browser-request-status">{networkStatus(entry)}</span>
              <span className="browser-request-time">{entry.duration === null ? '—' : `${entry.duration} ms`}</span>
              <span className="browser-request-size">{sizeLabel(entry.size)}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
