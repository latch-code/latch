import { useEffect, useMemo, useRef, useState } from 'react'
import type { Approval, RetiredAgentChat, TaskDetail, TaskHistoryPage } from '@latch-code/protocol'
import { Button } from '@latch-code/ui'
import { SentCatalogue } from '../components/MentionedText.tsx'
import { Transcript } from '../components/Transcript.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { harnessName, usesDemoModel } from '../composerChoice.ts'
import { ApiError } from '../core/api.ts'
import { defineCopy } from '../core/i18n.ts'
import { joinHistoryRows } from '../core/projection.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import type { useReadingPosition } from '../core/useReadingPosition.ts'
import { codeReturnRequests } from '../handoffs/model.ts'
import { GenerativeUiActionContext } from '../generative-ui/actionContext.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { useTopicLearning } from './TopicLearning.tsx'
import { personalChat, topicOwner } from './chat.ts'
import { readsAgents, speakerOf } from './model.ts'

const COPY = defineCopy(
  {
    switched: (from: string, to: string) => `已从 ${from} 切换至 ${to}`,
    same: (to: string) => `已切回 ${to}`,
    moved: '已更换工作位置',
    loading: '正在读取更早的消息…',
    more: '加载更早的消息',
    failed: '暂时无法读取更早的消息。',
    retry: '重新读取',
  },
  {
    switched: (from: string, to: string) => `Switched from ${from} to ${to}`,
    same: (to: string) => `Switched back to ${to}`,
    moved: 'Working location changed',
    loading: 'Loading earlier messages…',
    more: 'Load earlier messages',
    failed: 'Couldn’t load earlier messages.',
    retry: 'Retry',
  },
)

type Reader = Pick<ReturnType<typeof useReadingPosition>, 'holdAnchor' | 'containerRef'>

const noApprovals: Approval[] = []
const inertActions = { canWrite: false, canRunWidgetScripts: false }
function SegmentRows({
  shell,
  chat,
  detail,
  reading,
  latest,
}: {
  shell: ShellState
  chat: RetiredAgentChat
  detail: TaskDetail
  reading: Reader
  latest: boolean
}) {
  const { snapshot, catalog } = shell
  const name = (id: string) => {
    const harness = catalog?.harnesses.find(item => item.id === id)
    return harness ? harnessName(harness) : id
  }
  const placed = useTopicLearning(shell, detail, latest)
  const owner = topicOwner(detail.summary)
  const slot = owner ? personalChat(snapshot, owner) : undefined
  const codeReturns = useMemo(() => codeReturnRequests(snapshot.handoffs, chat.sessionId, slot), [snapshot.handoffs, chat.sessionId, slot])
  const { customAgents, generalAgent } = snapshot
  const speaker = useMemo(() => speakerOf({ customAgents, generalAgent }, detail.summary), [customAgents, generalAgent, detail.summary])
  const sentCatalogue = useMemo(() => ({ commands: detail.commands, skills: detail.skills }), [detail.commands, detail.skills])
  const from = name(chat.fromHarnessId)
  const to = [name(chat.toHarnessId), chat.toModelLabel].filter(Boolean).join(' · ')
  const label =
    chat.reason === 'home-moved' ? COPY.moved : chat.fromHarnessId === chat.toHarnessId ? COPY.same(to) : COPY.switched(from, to)
  return (
    <>
      <SentCatalogue.Provider value={sentCatalogue}>
        <GenerativeUiActionContext.Provider value={inertActions}>
          <Transcript
            detail={detail}
            codeReturns={codeReturns}
            approvals={noApprovals}
            harnessName={from}
            retained
            observeStream={false}
            replyViewport={reading.containerRef}
            demo={usesDemoModel(snapshot, detail.summary.harnessId, detail.summary.providerId)}
            {...(speaker ? { speaker } : {})}
            placed={placed}
          />
        </GenerativeUiActionContext.Provider>
      </SentCatalogue.Provider>
      <div className="timeline-divider agent-runtime-divider" role="separator" aria-label={label}>
        <span>
          <VisibleText text={label} />
        </span>
      </div>
    </>
  )
}

/** Older pages must match both the Host instance and the exact boundary of the already displayed segment. */
export function prependRetired(detail: TaskDetail, page: TaskHistoryPage, instanceId: string): TaskDetail | undefined {
  if (
    page.sync.instanceId !== instanceId
    || page.sessionId !== detail.summary.id
    || page.history.start + page.messages.length !== detail.history?.start
  )
    return undefined
  const messages = joinHistoryRows(page, detail)
  return messages ? { ...detail, messages, history: page.history } : undefined
}

interface HistoryProps {
  shell: ShellState
  owner: string
  reading: Reader
}

/** Load one tail or one cursor page at a time. Retired rows never enter the live session's projection or send path. */
function HistoryPages({ shell, owner, reading, history }: HistoryProps & { history: RetiredAgentChat[] }) {
  // Only changes of authority or segment IDs remount the reader. A new target label never restarts a request.
  const { api, snapshot } = shell
  const empty = personalChat(snapshot, owner)?.state === 'empty'
  const [rows, setRows] = useState<Array<TaskDetail | null>>([])
  const [status, setStatus] = useState<'idle' | 'loading' | 'failed'>(empty ? 'loading' : 'idle')
  const sentinel = useRef<HTMLDivElement>(null)
  const head = rows[0]
  const older = head?.history?.hasOlder ? head.history.cursor : undefined
  const { containerRef, holdAnchor } = reading
  const id = older ? head?.summary.id : history.at(-1 - rows.length)?.sessionId
  const latest = empty ? rows.findLast(detail => detail !== null) : undefined
  const first = rows.length === 0
  useEffect(() => {
    const marker = sentinel.current
    const pane = containerRef.current
    if (!marker || !pane || !id || status !== 'idle') return undefined
    // Only the nearest segment may prefetch on entry, and only when its boundary is visible.
    const near = () => {
      if (pane.clientHeight && pane.scrollTop < 120) setStatus('loading')
    }
    const observer = first
      ? new IntersectionObserver(
          entries => {
            if (entries.some(entry => entry.isIntersecting)) setStatus('loading')
          },
          { root: pane },
        )
      : undefined
    observer?.observe(marker)
    pane.addEventListener('scroll', near, { passive: true })
    return () => {
      observer?.disconnect()
      pane.removeEventListener('scroll', near)
    }
  }, [containerRef, id, status, first])
  useEffect(() => {
    if (!id || status !== 'loading') return undefined
    const controller = new AbortController()
    const { signal } = controller
    const path = `tasks/${encodeURIComponent(id)}`
    const read = async () => {
      const detail =
        older && head
          ? prependRetired(
              head,
              await api<TaskHistoryPage>(`${path}/history?before=${encodeURIComponent(older)}`, { signal }),
              snapshot.instanceId,
            )
          : await api<TaskDetail>(`${path}?history=tail`, { signal })
      if (signal.aborted) return
      if (
        !detail
        || detail.summary.id !== id
        || topicOwner(detail.summary) !== owner
        || (detail.sync && detail.sync.instanceId !== snapshot.instanceId)
      ) {
        setStatus('failed')
        return
      }
      holdAnchor(false)
      setRows(current => [detail, ...(older ? current.slice(1) : current)])
      setStatus('idle')
    }
    void read().catch((error: unknown) => {
      if (signal.aborted) return
      if (error instanceof ApiError && error.status === 404) {
        setRows(current => [null, ...(older ? current.slice(1) : current)])
        setStatus('loading')
      } else setStatus('failed')
    })
    return () => controller.abort()
  }, [api, owner, id, older, head, holdAnchor, snapshot.instanceId, status])
  return (
    <>
      {id && (
        <div className="older-history" role="status" ref={sentinel}>
          {status === 'loading' ? (
            COPY.loading
          ) : (
            <>
              {status === 'failed' && <span>{COPY.failed}</span>}
              <Button size="xs" variant="ghost" onClick={() => setStatus('loading')}>
                {status === 'failed' ? COPY.retry : COPY.more}
              </Button>
            </>
          )}
        </div>
      )}
      {rows.map(detail => {
        if (!detail) return null
        const chat = history.find(segment => segment.sessionId === detail.summary.id)
        return (
          chat && (
            <SegmentRows key={chat.sessionId} chat={chat} detail={detail} shell={shell} reading={reading} latest={latest === detail} />
          )
        )
      })}
    </>
  )
}

export function AgentChatHistory({ shell, owner, reading }: HistoryProps) {
  const { snapshot, access } = shell
  const history = personalChat(snapshot, owner)?.history
  if (!history?.length || !readsAgents(snapshot) || !access.scopes.has('view')) return null
  const visible = history.filter(chat => snapshot.tasks.some(task => task.id === chat.sessionId && topicOwner(task) === owner))
  if (!visible.length) return null
  return (
    <HistoryPages
      key={JSON.stringify([snapshotAuthority(snapshot), owner, visible.map(chat => chat.sessionId)])}
      shell={shell}
      owner={owner}
      reading={reading}
      history={visible}
    />
  )
}
