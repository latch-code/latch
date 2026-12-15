import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { HostCatalog, TaskSummary } from '@latch-code/protocol'
import {
  Button,
  Checkbox,
  CheckGlyph,
  ChevronLeftGlyph,
  HistoryGlyph,
  Icon,
  IconButton,
  InlineNotice,
  MessageGlyph,
  Modal,
  ModalHeader,
  SearchField,
} from '@latch-code/ui'
import { MarkTile } from '../components/BrandTile.tsx'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { runningHarness } from '../composerChoice.ts'
import { api, errorMessage, newRequestId } from '../core/api.ts'
import { harnessName } from '../core/harnessName.ts'
import { hostNow } from '../core/hostClock.ts'
import { defineCopy } from '../core/i18n.ts'
import { conversationDate, dateTime } from '../format.ts'
import { privateSession } from '../handoffs/model.ts'
import { authorizeConversation, grantPath } from './conversationDraft.ts'
import { canReferenceSource } from '../hooks/conversationMentions.ts'
import { projectOf } from '../sessions.ts'

export const REFERENCE_COPY = defineCopy(
  {
    title: '引用会话',
    previous: '已授权引用',
    remove: '从草稿移除',
    update: '重新引用',
    manageScope: '重新引用会按现在已结束的问答创建新授权，旧授权可在已授权引用里撤销。',
    unavailable: '当前设备无法查看这条授权，请移除后重新选择。',
    back: '返回',
    revoke: '撤销',
    outputs: '包含工具输出',
    outputScope: '仅分享本设备可见的已结束工具输出。工具参数、思考和附件不共享。',
    workOutputScope: '仅分享“工作”范围可见的已结束工具输出。工具参数、思考和附件不共享。',
    withOutputs: '消息正文和工具输出',
    withoutOutputs: '仅消息正文',
    find: '搜索会话标题',
    recent: '最近会话',
    results: '搜索结果',
    empty: '没有可引用的会话',
    noMatches: '没有找到匹配的会话',
    clear: '清除搜索',
    emptyGrants: '暂无已授权引用',
    retry: '重试',
    untitled: '未命名会话',
    confirm: '引用',
    scope: '发送后，Agent 可读取这条会话在引用时已结束的全部问答。',
  },
  {
    title: 'Reference a conversation',
    previous: 'Authorized references',
    remove: 'Remove from draft',
    update: 'Reference again',
    manageScope: 'This creates a new grant for the messages settled now. Revoke the old one under Authorized references.',
    unavailable: 'This device cannot view the grant. Remove the reference and choose again.',
    back: 'Back',
    revoke: 'Revoke',
    outputs: 'Include tool outputs',
    outputScope: 'Only settled outputs visible to this device are shared. Tool arguments, reasoning and attachments are excluded.',
    workOutputScope: 'Only settled outputs visible with work access are shared. Tool arguments, reasoning and attachments are excluded.',
    withOutputs: 'Messages and tool outputs',
    withoutOutputs: 'Messages only',
    find: 'Search conversation titles',
    recent: 'Recent conversations',
    results: 'Search results',
    empty: 'No conversations available',
    noMatches: 'No matching conversations',
    clear: 'Clear search',
    emptyGrants: 'No authorized references',
    retry: 'Retry',
    untitled: 'Untitled conversation',
    confirm: 'Add reference',
    scope: 'After you send, the agent can read all user and assistant messages settled at the time of reference.',
  },
)

interface ReferenceGrant {
  reference: string
  source?: string
  includeToolOutputs?: true
}

export function ConversationReferencePicker({
  target,
  tasks,
  catalog,
  phone,
  close,
  editing,
  onRevoke,
  select,
}: {
  target: TaskSummary
  tasks: readonly TaskSummary[]
  catalog?: HostCatalog
  phone: boolean
  close(): void
  editing?: { reference: string; remove(): void } | undefined
  onRevoke(reference: string): void
  select(reference: string, title: string, source: string): void
}) {
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string>()
  const [includeToolOutputs, setIncludeToolOutputs] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [managing, setManaging] = useState(false)
  const [pending, setPending] = useState<string>()
  const busy = pending !== undefined
  const [error, setError] = useState('')
  const flight = useRef(false)
  const active = useRef(false)
  const requests = useRef(new Map<string, string>())
  const searchInput = useRef<HTMLInputElement>(null)
  const firstRow = useRef<HTMLInputElement>(null)
  const radioGroup = useId()
  const scopeId = useId()
  const privateTarget = !!(privateSession(target) || target.personal)

  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const [previous, setPrevious] = useState<ReferenceGrant[]>([])
  const [grantError, setGrantError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const path = grantPath(target.id)
  useEffect(() => {
    let current = true
    void api<{ references: ReferenceGrant[] }>(path).then(
      ({ references }) => {
        if (current) {
          setPrevious(references)
          setLoaded(true)
          if (editing) {
            const currentGrant = references.find(item => item.reference === editing.reference)
            setSelectedId(currentGrant?.source)
            setIncludeToolOutputs(!!currentGrant?.includeToolOutputs)
          }
          setGrantError('')
        }
      },
      cause => {
        if (current) setGrantError(errorMessage(cause))
      },
    )
    return () => {
      current = false
    }
  }, [path, attempt, editing?.reference])
  const write = async (key: string, operation: () => Promise<void>) => {
    if (flight.current) return
    flight.current = true
    setPending(key)
    setError('')
    try {
      await operation()
    } catch (cause) {
      if (active.current) setError(errorMessage(cause))
    } finally {
      flight.current = false
      if (active.current) setPending(undefined)
    }
  }
  const revoke = (reference: string) =>
    write(reference, async () => {
      await api(path, { method: 'DELETE', body: { reference } })
      if (active.current) {
        setPrevious(list => list.filter(item => item.reference !== reference))
        onRevoke(reference)
      }
    })

  const eligible = useMemo(
    () => (editing ? [] : tasks.filter(task => canReferenceSource(task, target)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))),
    [tasks, target, editing],
  )
  const query = search.trim().toLocaleLowerCase()
  const sources = query ? eligible.filter(task => (task.title || REFERENCE_COPY.untitled).toLocaleLowerCase().includes(query)) : eligible
  const selected = (editing ? tasks : sources).find(item => item.id === selectedId && canReferenceSource(item, target))
  const changeSearch = (value: string) => {
    setSearch(value)
    const next = value.trim().toLocaleLowerCase()
    if (selected && !(selected.title || REFERENCE_COPY.untitled).toLocaleLowerCase().includes(next)) setSelectedId(undefined)
  }

  const choose = () => {
    if (!selected) return
    return write('grant', async () => {
      const key = JSON.stringify([target.id, selected.id, includeToolOutputs])
      const requestId = requests.current.get(key) ?? newRequestId()
      requests.current.set(key, requestId)
      const { reference } = await authorizeConversation(target.id, selected.id, requestId, includeToolOutputs)
      if (active.current) select(reference, selected.title || REFERENCE_COPY.untitled, selected.id)
    })
  }

  const heading = managing ? REFERENCE_COPY.previous : REFERENCE_COPY.title
  const now = new Date(hostNow())
  return (
    <Modal label={heading} onClose={close} dismissible={!busy} variant={phone ? 'sheet' : 'dialog'} size="lg" className="reference-dialog">
      <ModalHeader
        title={
          <span data-autofocus={phone ? '' : undefined} tabIndex={-1}>
            {heading}
          </span>
        }
        onClose={busy ? undefined : close}
        actions={
          !editing
          && (managing || previous.length > 0 || grantError) && (
            <IconButton
              icon={managing ? ChevronLeftGlyph : HistoryGlyph}
              label={managing ? REFERENCE_COPY.back : REFERENCE_COPY.previous}
              disabled={busy}
              onClick={() => {
                setManaging(!managing)
                setError('')
              }}
            />
          )
        }
      />
      {managing ? (
        <div className="reference-grants">
          {grantError && (
            <InlineNotice
              tone="error"
              action={
                <Button size="xs" onClick={() => setAttempt(value => value + 1)}>
                  {REFERENCE_COPY.retry}
                </Button>
              }>
              {grantError}
            </InlineNotice>
          )}
          {error && <InlineNotice tone="error">{error}</InlineNotice>}
          {!previous.length && !grantError && <p className="reference-empty">{REFERENCE_COPY.emptyGrants}</p>}
          {previous.map(item => (
            <div className="reference-grant" key={item.reference}>
              <div className="reference-row-text">
                <span className="reference-row-title">
                  <VisibleText text={tasks.find(task => task.id === item.source)?.title || REFERENCE_COPY.untitled} />
                </span>
                <small>{item.includeToolOutputs ? REFERENCE_COPY.withOutputs : REFERENCE_COPY.withoutOutputs}</small>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                loading={pending === item.reference}
                onClick={() => void revoke(item.reference)}>
                {REFERENCE_COPY.revoke}
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <>
          {editing ? (
            <div className="reference-grants">
              {grantError ? (
                <InlineNotice
                  tone="error"
                  action={
                    <Button size="xs" onClick={() => setAttempt(value => value + 1)}>
                      {REFERENCE_COPY.retry}
                    </Button>
                  }>
                  {grantError}
                </InlineNotice>
              ) : selected ? (
                <div className="reference-grant">
                  <div className="reference-row-text">
                    <span className="reference-row-title">
                      <VisibleText text={selected.title || REFERENCE_COPY.untitled} />
                    </span>
                    <small>{REFERENCE_COPY.manageScope}</small>
                  </div>
                </div>
              ) : loaded ? (
                <p className="reference-empty">{REFERENCE_COPY.unavailable}</p>
              ) : null}
              <Button size="sm" variant="secondary" onClick={editing.remove} disabled={busy}>
                {REFERENCE_COPY.remove}
              </Button>
            </div>
          ) : (
            <>
              <div className="reference-search">
                <SearchField
                  ref={searchInput}
                  label={REFERENCE_COPY.find}
                  value={search}
                  disabled={busy}
                  onValueChange={changeSearch}
                  onKeyDown={event => {
                    if (
                      !event.nativeEvent.isComposing
                      && event.nativeEvent.keyCode !== 229
                      && (event.key === 'ArrowDown' || event.key === 'Enter')
                      && sources[0]
                    ) {
                      event.preventDefault()
                      setSelectedId(sources[0].id)
                      firstRow.current?.focus()
                    }
                  }}
                />
              </div>
              <div
                className="reference-results"
                data-many={eligible.length >= 7 || undefined}
                role="radiogroup"
                aria-label={query ? REFERENCE_COPY.results : REFERENCE_COPY.recent}>
                {sources.length > 0 ? (
                  <>
                    <p className="reference-list-label" aria-hidden="true">
                      {query ? REFERENCE_COPY.results : REFERENCE_COPY.recent}
                    </p>
                    {sources.map((source, index) => {
                      const title = source.title || REFERENCE_COPY.untitled
                      const harness = runningHarness(catalog, source)
                      const project = catalog && projectOf(source, catalog.workspaces)
                      return (
                        <label className="reference-row" key={source.id}>
                          <input
                            ref={index === 0 ? firstRow : undefined}
                            type="radio"
                            name={radioGroup}
                            aria-label={escapeHiddenCharacters(title)}
                            aria-describedby={`${radioGroup}-meta-${index} ${radioGroup}-date-${index}`}
                            checked={selected?.id === source.id}
                            disabled={busy}
                            onChange={() => setSelectedId(source.id)}
                            onKeyDown={event => {
                              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                event.preventDefault()
                                setSelectedId(source.id)
                              }
                            }}
                          />
                          <span
                            className="reference-row-mark"
                            aria-hidden="true"
                            title={harness ? escapeHiddenCharacters(harnessName(harness)) : undefined}>
                            {harness ? (
                              <MarkTile mark={harness.capabilities.display.mark} size={20} bare />
                            ) : (
                              <Icon icon={MessageGlyph} size={20} />
                            )}
                          </span>
                          <span className="reference-row-text">
                            <span className="reference-row-title" title={escapeHiddenCharacters(title)}>
                              <VisibleText text={title} />
                            </span>
                            <small id={`${radioGroup}-meta-${index}`} hidden={!project?.name}>
                              {project?.name && <VisibleText text={project.name} />}
                            </small>
                          </span>
                          <time
                            className="reference-row-date"
                            id={`${radioGroup}-date-${index}`}
                            dateTime={source.updatedAt}
                            title={dateTime(source.updatedAt)}>
                            {conversationDate(source.updatedAt, now)}
                          </time>
                          <span className="reference-row-check" aria-hidden="true">
                            {selected?.id === source.id && <Icon icon={CheckGlyph} size={16} />}
                          </span>
                        </label>
                      )
                    })}
                  </>
                ) : (
                  <div className="reference-empty">
                    <p role="status">{query ? REFERENCE_COPY.noMatches : REFERENCE_COPY.empty}</p>
                    {query && (
                      <Button
                        variant="ghost"
                        onClick={() => {
                          changeSearch('')
                          searchInput.current?.focus()
                        }}>
                        {REFERENCE_COPY.clear}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
          <footer className="reference-footer">
            {error && <InlineNotice tone="error">{error}</InlineNotice>}
            <div className="reference-decision">
              <div className="reference-permission">
                <label className="reference-output-choice">
                  <Checkbox
                    checked={includeToolOutputs}
                    disabled={busy || (!!editing && !selected)}
                    onChange={event => setIncludeToolOutputs(event.target.checked)}
                    aria-describedby={scopeId}
                  />
                  <span>{REFERENCE_COPY.outputs}</span>
                </label>
                <div id={scopeId} className="reference-scope">
                  <p>{REFERENCE_COPY.scope}</p>
                  {includeToolOutputs && <p>{privateTarget ? REFERENCE_COPY.outputScope : REFERENCE_COPY.workOutputScope}</p>}
                </div>
              </div>
              <Button
                className="reference-confirm"
                variant="primary"
                size="md"
                disabled={!selected || busy}
                loading={busy}
                onClick={() => void choose()}>
                {editing ? REFERENCE_COPY.update : REFERENCE_COPY.confirm}
              </Button>
            </div>
          </footer>
        </>
      )}
    </Modal>
  )
}
