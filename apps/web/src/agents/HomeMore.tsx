import type { ReactNode } from 'react'
import {
  BranchGlyph,
  Button,
  ChevronDownGlyph,
  ChevronRightGlyph,
  Collapse,
  Count,
  EditGlyph,
  FolderGlyph,
  FoldHeader,
  HistoryGlyph,
  Icon,
  MessageGlyph,
  PlusGlyph,
  ScheduleGlyph,
  SettingsGlyph,
  StatusWord,
  Switch,
} from '@latch-code/ui'
import type { CustomAgentSummary, HarnessInfo, TaskSummary, TeamPreset } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useMinuteClock } from '../core/hostClock.ts'
import { relativeTime } from '../format.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { RosterMark } from './AgentsSpaceList.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { agentIndex } from './agentIndex.ts'
import { topicWords } from './chat.ts'
import { ExternalMessages } from './ExternalMessages.tsx'
import { RUN_WORDS, scheduleWords, worksIn } from './model.ts'
import { topicState } from './roster.ts'
import { scheduleBlock, whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { firstSchedule } from './templates.ts'
import { useAutoFold } from './useAutoFold.ts'
import { writeFor, type AgentWrites } from './useAgentWrites.ts'
import { wakeChip } from './wakes.ts'
import { moreAttention, type AgentWorkbenchData } from './workbench.ts'

const COPY = defineCopy(
  {
    more: '更多',
    missed: (count: number) => `错过 ${formatNumber(count)} 次`,
    unverified: (count: number) => `${formatNumber(count)} 条送达待核对`,
    schedulesCount: (count: number) => `${formatNumber(count)} 个定时任务`,
    otherCount: (count: number) => `${formatNumber(count)} 个其他对话`,
    settings: '设置',
    capabilities: '已开启的能力',
    capCode: '派活',
    capGitHub: 'GitHub',
    capWeb: '联网搜索',
    capOff: '未开启能力',
    capConfigure: '调整能力',
    reposCount: (count: number) => `GitHub（${formatNumber(count)} 个仓库）`,
    pluginTrustLink: '插件权限',
    bgBuiltinOnly: '后台仅限内置',
    place: '工作位置',
    openTopic: '打开对话',
    untitled: '未命名对话',
    threadScheduled: '定时对话',
    threadExternal: '对话',
    schedules: '定时任务',
    noSchedules: '还没有定时任务',
    newSchedule: '新建定时',
    manageSchedules: '管理定时',
    enabled: (name: string) => `${name} 开启`,
    next: (time: string) => `下次 ${time}`,
    otherTopics: '其他对话',
    lastReply: '上次回复',
    teamPresets: '团队编制',
    managePresets: '管理编制',
    noTeamPresets: '保存团队角色和分工后，可带到对话中派活。',
    presetRoles: (count: number) => `${formatNumber(count)} 个角色`,
    prepareTask: '派活',
  },
  {
    more: 'More',
    missed: (count: number) => plural(count, { one: '{n} missed run', other: '{n} missed runs' }),
    unverified: (count: number) => plural(count, { one: '{n} delivery to check', other: '{n} deliveries to check' }),
    schedulesCount: (count: number) => plural(count, { one: '{n} schedule', other: '{n} schedules' }),
    otherCount: (count: number) => plural(count, { one: '{n} other chat', other: '{n} other chats' }),
    settings: 'Settings',
    capabilities: 'Active capabilities',
    capCode: 'Dispatch work',
    capGitHub: 'GitHub',
    capWeb: 'Web search',
    capOff: 'No extra capabilities enabled',
    capConfigure: 'Configure',
    reposCount: (count: number) => `GitHub (${formatNumber(count)})`,
    pluginTrustLink: 'Plugin tools',
    bgBuiltinOnly: 'Built-in only in background',
    place: 'Work location',
    openTopic: 'Open chat',
    untitled: 'Untitled chat',
    threadScheduled: 'Scheduled',
    threadExternal: 'Chat',
    schedules: 'Schedules',
    noSchedules: 'No schedules yet',
    newSchedule: 'New schedule',
    manageSchedules: 'Manage schedules',
    enabled: (name: string) => `Enable ${name}`,
    next: (time: string) => `Next ${time}`,
    otherTopics: 'Other chats',
    lastReply: 'Last reply',
    teamPresets: 'Team presets',
    managePresets: 'Manage presets',
    noTeamPresets: 'Save roles and responsibilities to start a team from chat.',
    presetRoles: (count: number) => plural(count, { one: '{n} role', other: '{n} roles' }),
    prepareTask: 'New task',
  },
)

/** One of the Agent's own conversations: what it is, when it last moved, and its state in a word. */
export function TopicItemRow({
  shell,
  task,
  frozen,
  live = false,
}: {
  shell: ShellState
  task: TaskSummary
  frozen: boolean
  /** Listed as running, so a run that says nothing about itself still gets its word. */
  live?: boolean
}) {
  const now = useMinuteClock()
  const state = topicState(task, agentIndex(shell.snapshot).asking)
  const words = topicWords(task, frozen) ?? (live && !frozen ? AGENT_SPACE_COPY.running : undefined)
  // What woke it, in words only: the row is one button, so the link out is on the topic's own header.
  const woken = wakeChip(task.wake)
  return (
    <button type="button" className="agent-wb-row agent-wb-row-main" data-workbench-topic={task.id} onClick={() => shell.choose(task.id)}>
      <span className="agent-wb-row-icon">
        <RosterMark state={state} frozen={frozen} />
      </span>
      <span className="agent-wb-row-text">
        <span className="agent-wb-row-title">
          <VisibleText text={task.title || COPY.untitled} />
        </span>
        <span className="agent-wb-row-meta">
          <span>{woken ? woken.line : task.automationId ? COPY.threadScheduled : COPY.threadExternal}</span>
          <time dateTime={task.updatedAt}>{relativeTime(task.updatedAt, new Date(now))}</time>
        </span>
      </span>
      {words && (
        <StatusWord
          tone={
            frozen
              ? 'neutral'
              : state === 'waiting'
                ? 'waiting'
                : state === 'running'
                  ? 'running'
                  : state === 'failed'
                    ? 'failed'
                    : 'neutral'
          }>
          {words}
        </StatusWord>
      )}
      <span className="agents-home-link">
        {COPY.openTopic}
        <Icon icon={ChevronRightGlyph} size={14} />
      </span>
    </button>
  )
}

function Card({
  icon,
  title,
  count = 0,
  action,
  children,
}: {
  icon: typeof HistoryGlyph
  title: string
  count?: number
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="agent-wb-card" aria-label={title}>
      <header className="agent-wb-card-head">
        <span className="agent-wb-card-title">
          <Icon icon={icon} size={14} />
          <h3>{title}</h3>
          {count > 0 && <Count value={count} />}
        </span>
        {action}
      </header>
      {children}
    </section>
  )
}

/** 团队编制: the saved teams, each a way to hand work to one. On 「任务」 beside past teams, and in 主页's 「更多」. */
export function PresetsCard({
  shell,
  canDispatch,
  onDispatch,
}: {
  shell: ShellState
  canDispatch: boolean
  onDispatch: (preset: TeamPreset) => void
}) {
  const presets = shell.snapshot.teamPresets ?? []
  return (
    <Card
      icon={BranchGlyph}
      title={COPY.teamPresets}
      count={presets.length}
      action={
        <Button size="xs" variant="ghost" onClick={() => shell.openSettings('teams')}>
          {COPY.managePresets}
        </Button>
      }>
      {presets.length === 0 ? (
        <p className="agent-profile-quiet">{COPY.noTeamPresets}</p>
      ) : (
        <ul className="agent-upcoming" aria-label={COPY.teamPresets}>
          {presets.slice(0, 5).map(preset => (
            <li key={preset.id}>
              <button
                type="button"
                className="agent-wb-row agent-wb-row-main agent-wb-preset-row"
                data-wb-preset={preset.id}
                disabled={!canDispatch}
                onClick={() => onDispatch(preset)}>
                <span className="agent-wb-row-text">
                  <span className="agent-wb-row-title">
                    <VisibleText text={preset.name} />
                  </span>
                  <span className="agent-wb-row-meta">
                    <span>{COPY.presetRoles(preset.roles.length)}</span>
                    {preset.description && <VisibleText text={preset.description} />}
                  </span>
                </span>
                <span className="agents-home-link">
                  {COPY.prepareTask}
                  <Icon icon={ChevronRightGlyph} size={14} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

function SchedulesCard({
  shell,
  owner,
  agent,
  data,
  writes,
  canRun,
  unreachable,
}: {
  shell: ShellState
  owner: string
  agent: CustomAgentSummary | undefined
  data: AgentWorkbenchData
  writes: AgentWrites
  canRun: boolean
  unreachable: string | undefined
}) {
  const now = useMinuteClock()
  const offline = unreachable !== undefined
  const { schedules } = data
  const block = scheduleBlock({ offline, unreachable, canRun: shell.access.scopes.has('run'), agent })
  return (
    <Card
      icon={ScheduleGlyph}
      title={COPY.schedules}
      count={schedules.length}
      action={
        canRun
        && !agent?.workComputer && (
          <Button
            size="xs"
            variant="ghost"
            icon={schedules.length ? EditGlyph : PlusGlyph}
            onClick={() =>
              shell.openProfile(
                owner,
                'schedules',
                shell.snapshot.automations && !schedules.length && agent?.available ? firstSchedule(agent) : undefined,
              )
            }>
            {schedules.length ? COPY.manageSchedules : COPY.newSchedule}
          </Button>
        )
      }>
      {schedules.length === 0 ? (
        <p className="agent-profile-quiet">{COPY.noSchedules}</p>
      ) : (
        <ul className="agent-upcoming" aria-label={COPY.schedules}>
          {schedules.map(automation => {
            const last = automation.lastRun?.state
            return (
              <li key={automation.id}>
                <div className="agent-upcoming-row">
                  <span className="agent-recent-text">
                    <span className="agent-recent-title">
                      <VisibleText text={automation.name} />
                    </span>
                    <span className="agent-schedule-meta">
                      {scheduleWords(automation.schedule)}
                      {automation.nextRunAt && automation.enabled ? ` · ${COPY.next(whenWords(automation.nextRunAt, now))}` : ''}
                    </span>
                  </span>
                  {(last === 'missed' || last === 'skipped') && (
                    <StatusWord tone={last === 'missed' ? 'warn' : 'neutral'}>{RUN_WORDS[last]}</StatusWord>
                  )}
                  <Switch
                    label={COPY.enabled(automation.name)}
                    checked={automation.enabled}
                    disabled={
                      !canRun
                      || Boolean(agent?.workComputer)
                      || writes.saving
                      || writes.held
                      || (!automation.enabled && block !== undefined)
                    }
                    {...(!automation.enabled && block ? { title: block } : {})}
                    onCheckedChange={enabled => {
                      void writes.run(`automation:${automation.id}`, `automations/${encodeURIComponent(automation.id)}/enabled`, 'POST', {
                        enabled,
                        baseRevision: automation.revision,
                      })
                    }}
                  />
                </div>
                <WriteNotice state={writeFor(writes.state, `automation:${automation.id}`)} onRetry={() => void writes.retry()} />
              </li>
            )
          })}
        </ul>
      )}
    </Card>
  )
}

/** Its Harness may not run in the background: only the built-in one may. */
const builtinOnly = (agent: CustomAgentSummary | undefined, harness: HarnessInfo | undefined) =>
  harness !== undefined && agent?.available === true && !agent.canAutomate

/** Where the Agent works and what it may use, with the way to change either. */
function Powers({
  shell,
  owner,
  agent,
  harness,
}: {
  shell: ShellState
  owner: string
  agent: CustomAgentSummary | undefined
  harness: HarnessInfo | undefined
}) {
  const { catalog, access } = shell
  const tags = [
    ...(agent?.canDispatchCode ? [COPY.capCode] : []),
    ...(agent?.canConsultAgents ? [AGENT_SPACE_COPY.consult] : []),
    ...(agent?.canUseGitHub ? [agent.githubRepos?.length ? COPY.reposCount(agent.githubRepos.length) : COPY.capGitHub] : []),
    ...(agent?.canSearchWeb ? [COPY.capWeb] : []),
  ]
  return (
    <section className="agent-wb-hero" aria-label={COPY.capabilities}>
      <div className="agent-wb-hero-meta">
        <span className="agent-wb-place">
          <Icon icon={FolderGlyph} size={14} />
          <span>{COPY.place}</span>
          <VisibleText text={worksIn(catalog ?? undefined, agent?.defaultProjectId)} />
        </span>
        {builtinOnly(agent, harness) && (
          <span className="agent-wb-cap agent-wb-posture" data-warn="" data-lock="">
            {COPY.bgBuiltinOnly}
          </span>
        )}
        {tags.length > 0 ? (
          <details className="agent-wb-tools">
            <summary>
              {COPY.capabilities} <Count value={tags.length} />
              <Icon icon={ChevronDownGlyph} size={14} />
            </summary>
            <ul className="agent-wb-caps" aria-label={COPY.capabilities}>
              {tags.map(tag => (
                <li key={tag} className="agent-wb-cap">
                  {tag}
                </li>
              ))}
            </ul>
          </details>
        ) : (
          <span className="agent-wb-cap is-muted">{COPY.capOff}</span>
        )}
      </div>
      <div className="agent-wb-hero-actions">
        {access.admin && catalog?.features?.pluginToolTrust && (
          <Button size="sm" variant="ghost" onClick={() => shell.openSettings('plugins')}>
            {COPY.pluginTrustLink}
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={SettingsGlyph} onClick={() => shell.openProfile(owner, 'settings')}>
          {tags.length === 0 ? COPY.capConfigure : COPY.settings}
        </Button>
      </div>
    </section>
  )
}

/** The end of the Agent's own chat, where its last message is a reply this device may read now. */
export interface LastReply {
  title: string
  text: string
  at: string
}

/**
 * 「更多」: everything on an Agent's 主页 that waits for nobody, in one fold under the three lists. It starts shut and
 * opens by itself while a schedule missed its time, an outside reply cannot be vouched for, or a schedule's switch has a
 * write without an answer. A limit that always stands opens nothing, or the fold would never be shut: its header says it.
 * Nothing about it is stored.
 */
export function HomeMore({
  shell,
  owner,
  agent,
  harness,
  data,
  otherTopics,
  writes,
  canRun,
  frozen,
  unreachable,
  lastReply,
  onContinue,
  presets,
}: {
  shell: ShellState
  owner: string
  agent: CustomAgentSummary | undefined
  harness: HarnessInfo | undefined
  data: AgentWorkbenchData
  otherTopics: readonly TaskSummary[]
  writes: AgentWrites
  canRun: boolean
  frozen: boolean
  unreachable: string | undefined
  lastReply: LastReply | undefined
  onContinue: () => void
  /** 团队编制's card, where the Agent may dispatch to a team. */
  presets?: ReactNode
}) {
  const now = useMinuteClock()
  const { missed, unverified } = moreAttention(data, shell.external?.byOwner.get(owner))
  const unanswered = writes.held && writes.state?.write.key.startsWith('automation:') === true
  const [open, setOpen] = useAutoFold(missed > 0 || unverified > 0 || unanswered)
  const schedulesOn = shell.catalog?.features?.automations === true && (!agent?.workComputer || data.schedules.length > 0)
  const limited = builtinOnly(agent, harness)
  const warning = [missed > 0 ? COPY.missed(missed) : unverified > 0 && COPY.unverified(unverified), limited && COPY.bgBuiltinOnly]
    .filter(Boolean)
    .join(' · ')
  const summary = [
    schedulesOn && data.schedules.length > 0 && COPY.schedulesCount(data.schedules.length),
    otherTopics.length > 0 && COPY.otherCount(otherTopics.length),
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <section className="agent-wb-more" aria-label={COPY.more} data-group="more">
      <FoldHeader
        open={open}
        onOpenChange={setOpen}
        meta={
          open ? undefined : warning ? (
            <span className="agent-fold-warn" data-lock={limited ? '' : undefined}>
              {warning}
            </span>
          ) : (
            summary || undefined
          )
        }>
        {COPY.more}
      </FoldHeader>
      <Collapse open={open} onReveal={() => setOpen(true)}>
        <div className="agent-wb-more-body">
          <div className="agent-wb-split">
            {lastReply && (
              <Card
                icon={MessageGlyph}
                title={COPY.lastReply}
                action={
                  <Button size="xs" variant="ghost" onClick={onContinue}>
                    {AGENT_SPACE_COPY.continueChat}
                  </Button>
                }>
                <div className="agent-wb-last-reply">
                  {lastReply.title && lastReply.title !== lastReply.text && (
                    <strong>
                      <VisibleText text={lastReply.title} />
                    </strong>
                  )}
                  <p>
                    <VisibleText text={lastReply.text} />
                  </p>
                  <time dateTime={lastReply.at}>{whenWords(lastReply.at, now)}</time>
                </div>
              </Card>
            )}
            {schedulesOn && (
              <SchedulesCard
                shell={shell}
                owner={owner}
                agent={agent}
                data={data}
                writes={writes}
                canRun={canRun}
                unreachable={unreachable}
              />
            )}
            {otherTopics.length > 0 && (
              <Card icon={HistoryGlyph} title={COPY.otherTopics} count={otherTopics.length}>
                <ul className="work-overview-list">
                  {otherTopics.slice(0, 6).map(task => (
                    <li key={task.id}>
                      <TopicItemRow shell={shell} task={task} frozen={frozen} />
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            {presets}
          </div>
          <ExternalMessages key={owner} shell={shell} owner={owner} />
          <Powers shell={shell} owner={owner} agent={agent} harness={harness} />
        </div>
      </Collapse>
    </section>
  )
}
