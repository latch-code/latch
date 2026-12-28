import { useMemo, useRef, type ReactNode } from 'react'
import { earlierFacts, type ChangeStatus, type FileChange, type Message, type TaskDetail, type TaskSummary } from '@latch-code/protocol'
import { Button, DiffGlyph, Icon, LockGlyph, WarningGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { ChangesTarget } from '../panel/changes/ChangesPanel.tsx'
import { isUncoveredRoot, mergeUncoveredChanges } from '../panel/changes/uncovered.ts'
import { filterEditTurnMessages } from '../panel/changes/uncoveredPaths.ts'
import { useChanges } from '../panel/changes/useChanges.ts'

const PREVIEW = 6

const COPY = defineCopy(
  {
    turn: '这次改动',
    session: '本会话改动',
    count: (n: number) => `${formatNumber(n)} 个文件`,
    observed: (n: number) => `已观察到 ${formatNumber(n)} 个文件`,
    minimum: (n: number) => `至少 ${formatNumber(n)} 个文件`,
    preview: (n: number) => `显示前 ${formatNumber(n)} 个文件`,
    all: '全部',
    denied: '这台设备不能读取项目改动',
    loading: '正在读取…',
    unavailable: '读不到项目改动',
    pending: '正在核对…',
    partial: '文件记录不完整',
    A: '新增',
    D: '删除',
    M: '修改',
    R: '重命名',
  },
  {
    turn: 'Changes',
    session: 'Session changes',
    count: (n: number) => plural(n, { one: '{n} file', other: '{n} files' }),
    observed: (n: number) => plural(n, { one: '{n} file observed', other: '{n} files observed' }),
    minimum: (n: number) => plural(n, { one: 'At least {n} file', other: 'At least {n} files' }),
    preview: (n: number) => `Showing the first ${formatNumber(n)} files`,
    all: 'All',
    denied: 'This device can’t read project changes',
    loading: 'Loading…',
    unavailable: 'Can’t read project changes',
    pending: 'Checking…',
    partial: 'Incomplete file record',
    A: 'Added',
    D: 'Deleted',
    M: 'Modified',
    R: 'Renamed',
  },
)

type Open = (target?: Omit<ChangesTarget, 'nonce'>) => void
type Choice = { kind: 'turn'; turnId: string } | { kind: 'latest' | 'session' }
type Item = { root: string; path: string; status: ChangeStatus }
type Notice = 'denied' | 'loading' | 'unavailable' | 'pending' | 'partial'

function FileList({
  files = [],
  choice,
  notice,
  watched = false,
  reading = false,
  onOpen,
}: {
  files?: Item[]
  choice: Choice
  notice?: Notice
  watched?: boolean
  /** The Host's record is still being read: how many files there are, and in which words, is said once it has come. */
  reading?: boolean
  onOpen: Open
}) {
  if (files.length === 0 && !notice) return null
  const title = choice.kind === 'session' ? COPY.session : COPY.turn
  const target = choice.kind === 'turn' ? { turnId: choice.turnId } : { scope: choice.kind }
  return (
    <section className="session-overview-section" aria-label={title}>
      <header>
        <h3>{title}</h3>
        {files.length > 0 && !reading && (!notice || notice === 'partial') && (
          <span className="ui-count">
            {watched ? COPY.observed(files.length) : notice === 'partial' ? COPY.minimum(files.length) : COPY.count(files.length)}
          </span>
        )}
        {files.length > 0 && (
          <Button size="xs" variant="ghost" onClick={() => onOpen(target)}>
            {COPY.all}
          </Button>
        )}
      </header>
      {files.length > 0 && (
        <ul>
          {files.slice(0, PREVIEW).map(file => (
            <li className="session-overview-row" key={`${file.root}\n${file.path}`}>
              <Icon icon={DiffGlyph} size={14} className="session-overview-glyph" />
              <span className="session-overview-text">
                <button
                  type="button"
                  className="session-overview-link"
                  onClick={() =>
                    onOpen({
                      ...target,
                      file: { ...(isUncoveredRoot(file.root) ? {} : { root: file.root }), path: file.path },
                    })
                  }>
                  <VisibleText text={file.path} />
                </button>
              </span>
              <span className="session-overview-word">{COPY[file.status]}</span>
            </li>
          ))}
        </ul>
      )}
      {files.length > PREVIEW && <p className="session-overview-note">{COPY.preview(PREVIEW)}</p>}
      {notice && (notice !== 'partial' || watched || files.length === 0) && (
        <div className="session-overview-row" data-tone={notice === 'unavailable' || notice === 'partial' ? 'warn' : undefined}>
          <Icon
            icon={notice === 'denied' ? LockGlyph : notice === 'pending' || notice === 'loading' ? DiffGlyph : WarningGlyph}
            size={14}
            className="session-overview-glyph"
          />
          <span className="session-overview-text">{COPY[notice]}</span>
        </div>
      )}
    </section>
  )
}

/** Changes and its overview use the same Host list, including its partial flag and rename status. */
function RecordedChanges({
  summary,
  messages,
  choice,
  hasEarlier,
  watched,
  fallback,
  onOpen,
}: {
  summary: TaskSummary
  messages: readonly Message[]
  choice: Choice
  hasEarlier: boolean
  /** What the session's own rows name: the list stands on it until the Host's record is read. */
  watched: Pick<ReturnType<typeof observedTurn>, 'files' | 'choice'>
  fallback: ReactNode
  onOpen: Open
}) {
  const { list: rawList, turns, failure } = useChanges(summary, choice)
  const editMessagesRef = useRef<readonly Message[]>([])
  const editMessages = (editMessagesRef.current = filterEditTurnMessages(messages, editMessagesRef.current))
  const foldersKey = JSON.stringify([summary.folders ?? null, summary.cwd ?? null])
  const folderScope = useMemo(
    () => ({ id: summary.id, runId: summary.runId, folders: summary.folders, cwd: summary.cwd }),
    [summary.id, summary.runId, foldersKey],
  )
  const { list, uncoveredCountByTurn } = useMemo(
    () => mergeUncoveredChanges(rawList, turns, folderScope, editMessages),
    [rawList, turns, folderScope, editMessages],
  )
  if (failure?.kind === 'turn-gone' || (!failure && list?.unavailable === 'no-turns')) return fallback
  if (!failure && !list) return <FileList files={watched.files} choice={watched.choice} reading onOpen={onOpen} />
  if (failure || !list) return <FileList choice={choice} notice={failure?.kind === 'denied' ? 'denied' : 'unavailable'} onOpen={onOpen} />
  if (
    choice.kind === 'turn'
    && !list.running
    && !list.partial
    && !list.files.length
    && (hasEarlier
      || turns.some(turn => turn.turnId !== choice.turnId && (turn.files ?? 0) + (uncoveredCountByTurn.get(turn.turnId) ?? 0) > 0))
  ) {
    return (
      <RecordedChanges
        summary={summary}
        messages={messages}
        choice={{ kind: 'session' }}
        hasEarlier={false}
        watched={watched}
        fallback={null}
        onOpen={onOpen}
      />
    )
  }
  return (
    <FileList
      files={list.files}
      choice={choice}
      {...(list.running ? { notice: 'pending' } : list.partial ? { notice: 'partial' } : {})}
      onOpen={onOpen}
    />
  )
}

/** Watched outputs cover live turns and older sessions without a retained Host record. */
function observed(files: readonly FileChange[]): Item[] {
  const seen = new Map<string, Item>()
  for (const file of files) {
    const key = `${file.root}\n${file.path}`
    const first = seen.get(key)
    seen.delete(key)
    if (!file.gitIgnored) {
      const status = file.change === 'deleted' ? 'D' : file.change === 'created' || first?.status === 'A' ? 'A' : 'M'
      seen.set(key, { root: file.root, path: file.path, status })
    }
  }
  return [...seen.values()]
}

function observedTurn(detail: TaskDetail) {
  const history = detail.messages
  const start = history.findLastIndex(message => message.role === 'user' && !message.steered)
  const turn = history.slice(Math.max(0, start))
  const turnId = history[start]?.turnId ?? detail.summary.runId
  const live = detail.fileChanges?.runId === turnId ? detail.fileChanges : undefined
  const outputFiles = (messages: Message[]) => messages.flatMap(message => message.outputs ?? [])
  const files = observed(live?.files ?? outputFiles(turn))
  const unavailable = live ? live.unavailable : turn.some(message => message.outputsUnavailable)
  const pending = live ? live.state === 'settling' : turn.some(message => message.outputsPending)
  const partial = live ? live.truncated : turn.some(message => message.outputsTruncated)
  const notice: Notice | undefined = unavailable ? 'unavailable' : pending ? 'pending' : partial ? 'partial' : undefined
  const earlier = start > 0 ? history.slice(0, start) : []
  // Turns before the pages held count as the Host found them (docs/STREAMING.md#分段读取历史).
  const hasEarlier = earlierFacts(detail).outputs === true || earlier.some(message => message.outputs?.some(file => !file.gitIgnored))
  if (!files.length && !notice && hasEarlier) {
    const partialHistory = earlier.some(message => message.outputsTruncated || message.outputsUnavailable || message.outputsPending)
    return {
      turnId,
      hasEarlier,
      choice: { kind: 'session' } as const,
      files: observed(outputFiles(earlier)).reverse(),
      notice: partialHistory ? ('partial' as const) : undefined,
    }
  }
  return { turnId, hasEarlier, choice: turnId ? ({ kind: 'turn', turnId } as const) : ({ kind: 'latest' } as const), files, notice }
}

export function OverviewChangesSection({
  summary,
  detail,
  canRead,
  readRecord,
  onOpen,
}: {
  summary: TaskSummary
  detail: TaskDetail | null
  canRead: boolean
  readRecord: boolean
  onOpen: Open
}) {
  const watched = useMemo(() => (detail && canRead ? observedTurn(detail) : undefined), [detail, canRead])
  if (!watched) return <FileList choice={{ kind: 'latest' }} notice={canRead ? 'loading' : 'denied'} onOpen={onOpen} />
  const fallback = (
    <FileList
      watched
      choice={watched.choice}
      files={watched.files}
      {...(watched.notice ? { notice: watched.notice } : {})}
      onOpen={onOpen}
    />
  )
  if (!readRecord || !watched.turnId) return fallback
  return (
    <RecordedChanges
      summary={summary}
      messages={detail?.messages ?? []}
      choice={{ kind: 'turn', turnId: watched.turnId }}
      hasEarlier={watched.hasEarlier}
      watched={watched}
      fallback={fallback}
      onOpen={onOpen}
    />
  )
}
