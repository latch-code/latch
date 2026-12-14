import { useRef, useState } from 'react'
import { waitKindOf, type TaskSummary, type TeamSummary } from '@latch-code/protocol'
import { BranchGlyph, Button, CodeGlyph, Count, Icon, PlusGlyph, StatusWord } from '@latch-code/ui'
import { harnessName, runningHarness } from '../composerChoice.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { composerGate } from '../core/permissions.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { projectName } from '../projects.tsx'
import { rowStatus } from '../sessions.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import { endWords } from '../teams/copy.ts'
import { endMark, teamOpen } from '../teams/model.ts'
import { supportsDelegation } from './helpers.ts'
import { AgentSessionResult } from './AgentSessionResult.tsx'
import { agentDeliveryWords, findAgent } from './model.ts'
import { whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { workbenchDraftState, type AgentCodeSession, type agentWork } from './workbench.ts'

const COPY = defineCopy(
  {
    code: '派出的代码会话',
    dispatch: '派发任务',
    continue: '追问',
    result: '查看结果',
    followUp: (id: string) => `请继续追问你派出的原代码会话（会话 ID ${id}），不要另开会话。我的问题是：`,
    draft: '带到这位 Agent 的对话草稿，由你发送',
    contactPending: '请先处理对话里的收件人、提问或待确认消息',
    busy: '等当前对话空闲后再派发，排队的消息无法派发任务',
    empty: '还没有派出的代码会话',
    enable: '前往设置',
    off: '要在对话里派发任务，请开启「允许派出代码会话」。',
    unsupported: '当前运行方式不能派出代码会话。',
    count: (n: number) => `${formatNumber(n)} 次派发`,
    idle: '空闲',
    archived: '已归档',
    stopping: '正在停止',
    failed: '失败',
    ready: '待交付',
    unavailable: '上次状态',
  },
  {
    code: 'Dispatched code sessions',
    dispatch: 'New task',
    continue: 'Follow up',
    result: 'View result',
    followUp: (id: string) =>
      `Follow up with the original code session you dispatched (session ID ${id}). Do not start a new one. My question is: `,
    draft: 'Open a draft in this Agent’s chat for you to send',
    contactPending: 'Resolve the recipient, question or pending message in chat first',
    busy: 'Wait for this chat to finish. Queued messages cannot dispatch work.',
    empty: 'No code sessions dispatched yet',
    enable: 'Go to settings',
    off: 'Turn on “Allow dispatching code sessions” to assign work in chat.',
    unsupported: 'This setup can’t dispatch code sessions.',
    count: (n: number) => plural(n, { one: '{n} dispatch', other: '{n} dispatches' }),
    idle: 'Idle',
    archived: 'Archived',
    stopping: 'Stopping',
    failed: 'Failed',
    ready: 'Ready to deliver',
    unavailable: 'Last known',
  },
)

type Props = { onDispatch: () => void; shell: ShellState; owner: string; work: ReturnType<typeof agentWork>; frozen: boolean }

function codeState(shell: ShellState, { task, handoff }: AgentCodeSession, frozen: boolean, team?: TeamSummary) {
  const row = rowStatus(task, { stopping: shell.stopping.has(task.id), frozen })
  if (task.archived) return <StatusWord>{COPY.archived}</StatusWord>
  if (row.kind === 'frozen' || (frozen && team)) return <StatusWord>{COPY.unavailable}</StatusWord>
  if (row.kind === 'waiting') return <StatusWord tone="waiting">{AGENT_SPACE_COPY.needsYou}</StatusWord>
  if (row.kind === 'stopping') return <StatusWord>{COPY.stopping}</StatusWord>
  if (team) {
    const { mark, tone } = endMark(team)
    return <StatusWord tone={tone}>{endWords(mark)}</StatusWord>
  }
  if (row.kind === 'running') return <StatusWord tone="running">{AGENT_SPACE_COPY.running}</StatusWord>
  if (row.kind === 'failed') return <StatusWord tone="failed">{COPY.failed}</StatusWord>
  if (row.kind === 'ended') return <StatusWord>{row.word}</StatusWord>
  if (handoff.hasDeliveryDraft) return <StatusWord tone="warn">{COPY.ready}</StatusWord>
  const delivery = agentDeliveryWords(handoff)
  if (delivery) return <StatusWord tone={delivery.tone}>{delivery.word}</StatusWord>
  return <StatusWord>{COPY.idle}</StatusWord>
}

function SessionMeta({ shell, task, dispatches }: { shell: ShellState; task: TaskSummary; dispatches: number }) {
  const harness = runningHarness(shell.catalog ?? undefined, task)
  const project = shell.catalog?.workspaces.find(item => item.id === (task.workspaceId ?? 'default'))
  return (
    <span className="agent-wb-row-meta">
      {project && (
        <span>
          <VisibleText text={projectName(project)} />
        </span>
      )}
      {harness && <span>{harnessName(harness)}</span>}
      {task.worktree?.branch && (
        <span className="is-mono">
          <VisibleText text={task.worktree.branch} />
        </span>
      )}
      {dispatches > 1 && <span>{COPY.count(dispatches)}</span>}
      <time dateTime={task.updatedAt}>{whenWords(task.updatedAt, shell.now)}</time>
    </span>
  )
}

export function AgentSessions({ shell, owner, work, frozen, onDispatch }: Props) {
  const { snapshot, access } = shell
  const [expanded, setExpanded] = useState<string>()
  const anchor = useRef<HTMLButtonElement>(null)
  const authority = snapshotAuthority(snapshot)
  const connected = shell.connection === 'connected'
  const agent = findAgent(snapshot, owner)
  const harness = shell.catalog?.harnesses.find(item => item.id === agent?.harnessId)
  const supported = agent && supportsDelegation(agent.mode, agent.harnessId, harness?.skills)
  const local = agent && !agent.workComputer
  const canWrite = local && access.scopes.has('run')
  const enabled = canWrite && agent.canDispatchCode && supported
  const { held, available, busy } = workbenchDraftState(shell, owner)
  const blocked = !available || busy || shell.connection !== 'connected' || !agent?.available
  const hint = held ? COPY.contactPending : busy ? COPY.busy : blocked ? AGENT_SPACE_COPY.cannotStart : COPY.draft
  return (
    <section className="agent-wb-sessions" aria-label={COPY.code}>
      <header className="work-overview-group-heading">
        <Icon icon={CodeGlyph} size={16} />
        <h3>{COPY.code}</h3>
        {work.code.length > 0 && <Count value={work.code.length} />}
        {enabled && (
          <Button size="xs" variant="outline" icon={PlusGlyph} disabled={blocked} tooltip={hint} onClick={onDispatch}>
            {COPY.dispatch}
          </Button>
        )}
        {canWrite && supported && !agent.canDispatchCode && (
          <Button size="xs" variant="ghost" onClick={() => shell.openProfile(owner, 'dispatch')}>
            {COPY.enable}
          </Button>
        )}
      </header>
      {canWrite && !enabled ? (
        <p className="agent-profile-quiet">{supported ? COPY.off : COPY.unsupported}</p>
      ) : (
        work.code.length === 0 && <p className="agent-profile-quiet">{COPY.empty}</p>
      )}
      <ul className="work-overview-list">
        {work.code.map(item => {
          const { task, handoff } = item
          const activeTeam = work.teams.find(team => team.leadSessionId === task.id && teamOpen(team))
          const waiting = waitKindOf(task, { approval: snapshot.approvals.some(approval => approval.sessionId === task.id) })
          const decision = !task.archived && !shell.stopping.has(task.id) && (waiting === 'approval' || waiting === 'question')
          const result = handoff.status === 'returned' && !decision
          const show = result && connected && expanded === handoff.id
          const follow =
            enabled
            && !task.archived
            && !activeTeam
            && !decision
            && !shell.stopping.has(task.id)
            && task.status !== 'running'
            && task.status !== 'waiting-approval'
            && composerGate({ summary: task, access }).kind === 'open'
          return (
            <li key={task.id}>
              <div className="agent-wb-row">
                <button
                  type="button"
                  className="agent-wb-row-main"
                  ref={show ? anchor : undefined}
                  data-agent-session={task.id}
                  onClick={event => shell.openAgentSession(task.id, event.currentTarget)}>
                  <span className="agent-wb-row-icon">
                    <Icon icon={activeTeam ? BranchGlyph : CodeGlyph} size={16} />
                  </span>
                  <span className="agent-wb-row-text">
                    <span className="agent-wb-row-title">
                      <VisibleText text={task.title || AGENT_SPACE_COPY.untitled} />
                    </span>
                    <SessionMeta shell={shell} task={task} dispatches={item.dispatches} />
                  </span>
                  {codeState(shell, item, frozen, activeTeam)}
                </button>
                {result && (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-expanded={show}
                    disabled={!connected}
                    onClick={() => setExpanded(show ? undefined : handoff.id)}>
                    {show ? AGENT_SPACE_COPY.collapse : COPY.result}
                  </Button>
                )}
                {follow && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={blocked}
                    tooltip={hint}
                    onClick={() => shell.fillAgentDraft(owner, COPY.followUp(task.id))}>
                    {COPY.continue}
                  </Button>
                )}
              </div>
              {decision && connected && (
                <WorkbenchDecision key={authority} task={task} shell={shell} onOpenSession={shell.openAgentSession} />
              )}
              {show && (
                <AgentSessionResult
                  key={JSON.stringify([authority, owner, handoff.id, handoff.updatedAt, handoff.hasDeliveryDraft, task.id])}
                  summary={handoff}
                  onRefresh={() => void shell.refresh()}
                  onOpenMessage={id => {
                    if (anchor.current) shell.openAgentSession(task.id, anchor.current, id)
                  }}
                />
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
