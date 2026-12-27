import { flushSync } from 'react-dom'
import { useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, Bell, BookOpen, Check, ChevronLeft, GitBranch, MessagesSquare, RefreshCw } from 'lucide-react'
import { Button, Dialog, Icon, InlineNotice, SearchField, SegmentedControl, StatusWord, ValuePicker } from '@latch-code/ui'
import {
  CODE_SESSION_INSPECT_RESULT_SOURCE,
  sessionSourceMarker,
  escapeSecurityText,
  type AgentInspectionInput,
  type CodeSessionInspectPart,
  type CodeSessionInspectResult,
  type SessionSourceVersion,
  type TaskSummary,
} from '@latch-code/protocol'
import { VisibleText } from '../../components/VisibleText.tsx'
import { useApi } from '../../core/hostScope.tsx'
import { errorMessage } from '../../core/api.ts'
import { formatNumber, useLocale } from '../../core/i18n.ts'
import { useHostNow } from '../../core/hostClock.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { personalChat } from '../chat.ts'
import { projectWorkIndex, projectQueryAvailable, projectTimeStamp, projectStatus } from '../projectWork.ts'
import { ProjectSessionRow } from '../ProjectWork.tsx'
import { workbenchDraftState } from '../workbench.ts'
import {
  EVIDENCE_COPY as C,
  eligibleAgents,
  sessionWatches,
  watchSummary,
  sourceCurrent,
  sourceVersion,
  type EvidenceSelection,
  type ReviewExcerpt,
} from './evidence.ts'
import { answerExcerpt } from '../../conversation/projectSessionResults.ts'
import { sourceEngine } from './sourcePresentation.ts'
import { SessionFollowDialog, type FollowIntent } from './SessionFollowDialog.tsx'
import { ShareToRoom } from './ShareToRoom.tsx'

function Reading({ data }: { data: CodeSessionInspectResult }) {
  const { changes, part } = data
  return (
    <div className="collab-evidence-reading">
      {part === 'summary' && (
        <div className="collab-block">
          <strong>{C.latest}</strong>
          {data.summary ? (
            <blockquote className="collab-quote">
              <VisibleText text={data.summary} />
            </blockquote>
          ) : (
            <p className="collab-detail">{C.noReply}</p>
          )}
        </div>
      )}
      {part === 'recent_turns' ? (
        <div className="collab-block">
          <strong>{C.recent}</strong>
          {!data.turns?.length && <p className="collab-detail">{C.noTurns}</p>}
          {data.turns?.map((t, i) => (
            <div key={i} className="collab-block">
              <small className="collab-detail">{t.role === 'user' ? C.you : C.agent}</small>
              <p>
                <VisibleText text={t.text} />
              </p>
            </div>
          ))}
        </div>
      ) : data.changesUnavailable ? (
        <p className="collab-detail">{C.changesMissing}</p>
      ) : changes ? (
        <div className="collab-block">
          <div className="collab-line">
            <strong>{C.files(formatNumber(changes.files))}</strong>
            <span>
              +{formatNumber(changes.add)} / −{formatNumber(changes.del)}
            </span>
          </div>
          {part === 'changes' && (
            <>
              {changes.paths.map(path => (
                <code key={path}>
                  <VisibleText text={path} />
                </code>
              ))}
              {changes.truncated && <p className="collab-detail">{C.someFiles}</p>}
            </>
          )}
        </div>
      ) : (
        <p className="collab-detail">{C.noChanges}</p>
      )}
    </div>
  )
}

function SourcePreview({
  shell,
  input,
  read,
  change,
  follow,
  review,
}: {
  shell: ShellState
  input: AgentInspectionInput
  read: () => void
  change: (value: CodeSessionInspectPart) => void
  follow: (intent: FollowIntent) => void
  review: (excerpt: ReviewExcerpt) => void
}) {
  const { snapshot } = shell
  const api = useApi()
  const { agentId, sessionId, projectId, part, updatedAt, runId } = input
  const task = snapshot.tasks.find(t => t.id === sessionId)
  const fresh = sourceCurrent(task, input)
  const [data, setData] = useState<CodeSessionInspectResult>()
  const [failure, fail] = useState('')
  useEffect(() => {
    if (!fresh) return undefined
    const abort = new AbortController()
    const body: AgentInspectionInput = { agentId, sessionId, projectId, part, updatedAt, ...(runId ? { runId } : {}) }
    void api<CodeSessionInspectResult>('agent-context/inspect', { method: 'POST', body, signal: abort.signal })
      .then(result => {
        if (abort.signal.aborted) return
        if (
          result.source !== CODE_SESSION_INSPECT_RESULT_SOURCE
          || result.status !== 'ok'
          || result.externalClamped
          || result.sessionId !== sessionId
          || result.runId !== runId
          || result.project?.id !== projectId
          || result.part !== part
          || Date.parse(result.updatedAt) !== Date.parse(updatedAt)
        ) {
          fail(C.unavailable)
        } else setData(result)
      })
      .catch(error => {
        if (!abort.signal.aborted) fail(errorMessage(error))
      })
    return () => abort.abort()
  }, [api, agentId, fresh, sessionId, projectId, part, updatedAt, runId])
  const chat = personalChat(snapshot, agentId)
  const agent = eligibleAgents(snapshot).find(a => a.id === agentId)
  const canAsk = projectQueryAvailable(
    snapshot,
    agentId,
    chat?.state === 'ready' ? snapshot.tasks.find(t => t.id === chat.sessionId) : undefined,
    agent,
  )
  const draft = workbenchDraftState(shell, agentId)
  const following = snapshot.sessionFollows?.filter(row => row.agentId === agentId && row.sessionIds.includes(sessionId)) ?? []
  const active = following.find(row => !row.finished)
  const project = shell.catalog?.workspaces.find(p => p.id === projectId)
  if (!agent || !task || !project) return <InlineNotice tone="warn">{C.unavailable}</InlineNotice>
  const status = projectStatus(
    task,
    snapshot.approvals.some(a => a.sessionId === task.id),
    shell.stopping.has(task.id),
  )
  const branch = task.worktree?.branch ?? task.branch
  const marker = data ? sessionSourceMarker(input, data.title) : undefined
  const ask = () => {
    if (!marker || !canAsk || !draft.available || draft.busy || !fresh || !data) return
    // Restore modal focus first so the chat can safely take it back for editing.
    flushSync(shell.closeEvidence)
    shell.fillAgentDraft(agentId, C.ask(marker))
  }
  return (
    <div className="collab-stack collab-evidence-detail">
      <div className="collab-block">
        <div className="collab-line">
          <span>
            <VisibleText text={[snapshot.hostName, project.name, sourceEngine(shell.catalog, task)].filter(Boolean).join(' · ')} />
          </span>
          <StatusWord tone={status?.tone ?? 'neutral'}>{status?.words ?? C.read}</StatusWord>
        </div>
        <h3>
          <VisibleText text={task.title || task.id} />
        </h3>
        <div className="collab-line">
          {branch && (
            <span className="collab-scope">
              <Icon icon={GitBranch} size={14} />
              <VisibleText text={branch} />
            </span>
          )}
          <span>
            {C.stamped} {projectTimeStamp(Date.parse(input.updatedAt))}
          </span>
        </div>
      </div>
      {following.map(row =>
        row.notices
          .filter(n => n.sessionId === sessionId)
          .map(n => (
            <div key={n.id} className="collab-line collab-order">
              <strong>
                {C[n.kind]} · {projectTimeStamp(Date.parse(n.at))}
              </strong>
              {n.runId !== task.runId && <span>{C.fresh}</span>}
              <Button variant="ghost" size="sm" icon={Check} onClick={() => follow({ kind: 'ack', notice: n, row })}>
                {C.ack}
              </Button>
            </div>
          )),
      )}
      {!fresh ? (
        <div className="collab-block">
          <InlineNotice tone="warn">{C.stale}</InlineNotice>
          <Button variant="outline" size="sm" icon={RefreshCw} onClick={read}>
            {C.refresh}
          </Button>
        </div>
      ) : (
        <>
          <SegmentedControl<CodeSessionInspectPart>
            label={C.from}
            value={part}
            onValueChange={change}
            size="md"
            options={[
              { value: 'summary', label: C.summary },
              { value: 'changes', label: C.changes },
              { value: 'recent_turns', label: C.recent_turns },
            ]}
          />
          {failure ? (
            <div className="collab-block">
              <InlineNotice tone="error">{failure}</InlineNotice>
              <Button size="sm" variant="outline" onClick={read}>
                {C.retry}
              </Button>
            </div>
          ) : data ? (
            <Reading data={data} />
          ) : (
            <p className="collab-detail" role="status">
              {C.loading}
            </p>
          )}
        </>
      )}
      <div className="collab-block collab-evidence-actions">
        <div className="collab-actions">
          {canAsk && (
            <Button variant="primary" size="sm" disabled={!draft.available || draft.busy || !marker || !fresh} onClick={ask}>
              {C.draft}
            </Button>
          )}
          {active ? (
            <Button size="sm" variant="outline" onClick={() => follow({ kind: 'stop', row: active })}>
              {C.stop}
            </Button>
          ) : (
            !!task.runId
            && !task.archived && (
              <Button
                size="sm"
                icon={Bell}
                variant="outline"
                disabled={!fresh || !data || !!failure}
                onClick={() => follow({ kind: 'start', task })}>
                {C.follow}
              </Button>
            )
          )}
        </div>
        <p className="collab-detail">{canAsk ? (!draft.available || draft.busy ? C.working : C.draftNote) : C.noDraft}</p>
        <div className="collab-actions">
          {fresh && part === 'summary' && data?.summary && shell.catalog?.features?.roomCollaboration && (
            <Button size="sm" variant="ghost" icon={MessagesSquare} onClick={() => review({ text: data.summary!, projectId })}>
              {C.share}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            icon={ArrowUpRight}
            onClick={() => {
              shell.closeEvidence()
              shell.choose(task.id)
            }}>
            {C.inspect}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function SessionEvidence({ shell, selection }: { shell: ShellState; selection: EvidenceSelection }) {
  useLocale()
  const { snapshot, catalog, phone, closeEvidence } = shell
  const agents = eligibleAgents(snapshot)
  const index = useMemo(() => projectWorkIndex(snapshot.tasks, catalog?.workspaces ?? []), [snapshot.tasks, catalog?.workspaces])
  const [agentId, setAgent] = useState(selection.agentId ?? '')
  const owner = agents.find(a => a.id === agentId)
  const [picked, pick] = useState<SessionSourceVersion | undefined>(() => {
    const task = selection.sessionId ? index.sessions.get(selection.sessionId) : undefined
    return task ? sourceVersion(task) : undefined
  })
  const [part, setPart] = useState<CodeSessionInspectPart>('summary')
  const [nonce, refresh] = useState(0)
  const [query, search] = useState('')
  const [limit, more] = useState(10)
  const [intent, follow] = useState<FollowIntent>()
  const [review, share] = useState<ReviewExcerpt>()
  const at = useHostNow()
  const task = picked && index.sessions.get(picked.sessionId)
  const projectId = task?.workspaceId ?? 'default'
  const input: AgentInspectionInput | undefined = owner && picked ? { ...picked, agentId: owner.id, projectId, part } : undefined
  const read = () => {
    if (task) pick(sourceVersion(task))
    refresh(n => n + 1)
    void shell.refresh()
  }
  const open = (t: TaskSummary) => {
    pick(sourceVersion(t))
    setPart('summary')
  }
  const watchOwner = owner ? agentId : undefined
  const watches = useMemo(
    () => sessionWatches(snapshot.sessionFollows, watchOwner, index.sessions),
    [snapshot.sessionFollows, watchOwner, index],
  )
  const [filterOwner, setFilterOwner] = useState<string>()
  const tracking = !!watches.size && filterOwner === owner?.id

  const view = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    const named = (id: string) => (id === 'default' ? index.defaultProject : index.projects.get(id))
    return [...index.sessions.values()]
      .filter(t => !tracking || watches.has(t.id))
      .filter(
        t =>
          !needle
          || [t.title, t.branch, t.worktree?.branch, named(t.workspaceId ?? 'default')?.name].some(s =>
            s?.toLocaleLowerCase().includes(needle),
          ),
      )
      .toSorted(
        (a, b) =>
          Number(!!a.archived) - Number(!!b.archived)
          || Number(!!watches.get(b.id)?.notices) - Number(!!watches.get(a.id)?.notices)
          || Number(watches.has(b.id)) - Number(watches.has(a.id))
          || b.updatedAt.localeCompare(a.updatedAt),
      )
  }, [query, index, watches, tracking])
  const linked = selection.messageId && selection.agentId && personalChat(snapshot, selection.agentId)
  const shareReady = selection.messageId
    ? linked && linked.state === 'ready' && shell.current?.summary.id === linked.sessionId
      ? answerExcerpt(shell.current.messages, selection.messageId)
      : undefined
    : review
      ? {
          ...review,
          sourceStale:
            !owner || !picked || shell.connection !== 'connected' || !sourceCurrent(task, picked) || projectId !== review.projectId,
        }
      : undefined
  if (selection.messageId && !shareReady)
    return (
      <Dialog open title={C.share} size="md" className="collab-dialog" onClose={closeEvidence}>
        <InlineNotice tone="warn">{C.unavailable}</InlineNotice>
      </Dialog>
    )
  if (shareReady && catalog?.features?.roomCollaboration)
    return <ShareToRoom shell={shell} excerpt={shareReady} close={selection.messageId ? closeEvidence : () => share(undefined)} />
  if (owner && intent)
    return (
      <SessionFollowDialog
        key={intent.kind}
        shell={shell}
        agent={owner}
        intent={intent}
        close={() => follow(undefined)}
        done={closeEvidence}
      />
    )
  const list = (
    <div className="collab-evidence-list">
      {watches.size > 0 && (
        <div className="collab-line">
          <strong>{C.recentWork}</strong>
          <Button
            variant={tracking ? 'outline' : 'ghost'}
            icon={Bell}
            aria-pressed={tracking}
            size="sm"
            onClick={() => {
              setFilterOwner(tracking ? undefined : owner?.id)
              more(10)
            }}>
            {C.watched} · {formatNumber(watches.size)}
          </Button>
        </div>
      )}
      <SearchField
        label={C.search}
        placeholder={C.search}
        value={query}
        onValueChange={value => {
          search(value)
          more(10)
        }}
      />
      {!snapshot.tasksComplete && <p className="collab-detail">{C.incomplete}</p>}
      {!view.length ? (
        <p className="collab-detail">{query ? C.noMatch : C.empty}</p>
      ) : (
        <ul className="project-session-list">
          {view.slice(0, limit).map(t => (
            <li key={t.id} data-picked={t.id === picked?.sessionId ? '' : undefined}>
              <ProjectSessionRow
                task={t}
                now={at}
                note={watches.has(t.id) ? watchSummary(watches.get(t.id)!) : undefined}
                project={catalog?.workspaces.find(p => p.id === (t.workspaceId ?? 'default'))?.name ?? ''}
                hasApproval={snapshot.approvals.some(a => a.sessionId === t.id)}
                live={shell.connection === 'connected'}
                stopping={shell.stopping.has(t.id)}
                onOpen={() => open(t)}
              />
            </li>
          ))}
        </ul>
      )}
      {limit < view.length && (
        <Button size="sm" variant="ghost" onClick={() => more(n => n + 12)}>
          {C.more}
        </Button>
      )}
    </div>
  )
  return (
    <Dialog open title={C.title} size="xl" className="collab-dialog collab-evidence" onClose={closeEvidence}>
      <div className="collab-stack">
        <div className="collab-line">
          {owner && selection.agentId ? (
            <div className="collab-scope">
              <AgentAvatar avatar={owner.avatar ?? 'unknown'} size={28} />
              <strong>
                <VisibleText text={owner.name} />
              </strong>
              <span className="collab-detail">
                <VisibleText text={owner.description} />
              </span>
            </div>
          ) : agents.length ? (
            <ValuePicker<string>
              value={owner?.id}
              label={C.who}
              placeholder={C.choose}
              options={agents.map(a => ({ value: a.id, label: escapeSecurityText(a.name) }))}
              onValueChange={id => {
                setAgent(id)
                setFilterOwner(undefined)
                follow(undefined)
              }}
            />
          ) : (
            <>
              <p className="collab-detail">{C.none}</p>
              {shell.owner && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    closeEvidence()
                    shell.openMyAgent({ id: 'new' })
                  }}>
                  {C.create}
                </Button>
              )}
            </>
          )}
          {phone && picked && (
            <Button size="sm" variant="ghost" icon={ChevronLeft} onClick={() => pick(undefined)}>
              {C.back}
            </Button>
          )}
        </div>
        <div className="collab-evidence-body">
          {(!phone || !picked) && list}
          {(!phone || picked) && (
            <div className="collab-evidence-pane">
              {!owner || !picked ? (
                <div className="collab-evidence-empty">
                  <Icon icon={BookOpen} size={24} />
                  <p>{!owner ? C.chooseFirst : C.start}</p>
                </div>
              ) : shell.connection !== 'connected' ? (
                // Unmount the old read. A reconnect must inspect again before any action can reuse it.
                <InlineNotice tone="warn">{C.offline}</InlineNotice>
              ) : !task || !input ? (
                <InlineNotice tone="warn">{C.unavailable}</InlineNotice>
              ) : (
                <SourcePreview
                  key={JSON.stringify([input, nonce])}
                  shell={shell}
                  input={input}
                  read={read}
                  change={setPart}
                  follow={follow}
                  review={share}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </Dialog>
  )
}
