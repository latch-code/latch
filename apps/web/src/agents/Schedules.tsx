import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { AlarmClock, CirclePause, Play } from 'lucide-react'
import {
  INTERVAL_HOURS,
  type Automation,
  type AutomationDetail,
  type AutomationRun,
  type AutomationSummary,
  type CustomAgentSummary,
  type HarnessInfo,
  type HostCatalog,
  type ScheduleIntervalHours,
  type TaskSummary,
  type Message,
} from '@latch-code/protocol'
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Hint,
  Icon,
  IconButton,
  InlineNotice,
  Loading,
  SegmentedControl,
  StatusWord,
  SwitchRow,
  TextAreaField,
  TextField,
  ValuePicker,
  ChevronDownGlyph,
  AlertGlyph,
  BlockedGlyph,
  FolderGlyph,
  EditGlyph,
  PlusGlyph,
  TrashGlyph,
} from '@latch-code/ui'
import { useViewport } from '../breakpoints.ts'
import { ProjectPicker } from '../components/Pickers.tsx'
import { errorMessage, MessageError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { withConfirmation } from '../core/confirmations.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { WriteNotice } from './AgentForm.tsx'
import { RUN_WORDS, scheduleWords } from './model.ts'
import {
  automationsVersion,
  inputLine,
  lastScheduleInput,
  missedRuns,
  nextRunClock,
  recentRunChange,
  newScheduleDraft,
  runReason,
  scheduleBlock,
  scheduleCreate,
  scheduleDraftOf,
  schedulePatch,
  scheduleProblem,
  scheduleStatus,
  scheduleWhere,
  whenWords,
  type DetailRead,
  type ScheduleDraft,
} from './scheduleModel.ts'
import { writeFor, type AgentWrites } from './useAgentWrites.ts'
import { useScheduleCreation } from './useScheduleCreation.ts'
import { inputRows, type SchedulePrefill } from './activity.ts'
import { CONNECTION_COPY } from '../core/hostState.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    noChanges: '没有改动',
    editSchedule: '编辑定时任务',
    createSchedule: '新建定时任务',
    name: '名称',
    time: '时间',
    repeat: '重复',
    intervalHours: '间隔',
    everyHours: (hours: number) => `每 ${formatNumber(hours)} 小时`,
    startTime: '起始时间',
    weekday: '星期',
    timeOfDay: '几点',
    computer: '这台电脑',
    hostTime: (computer?: string, tz?: string) => (computer ? `${computer} 的时间${tz ? `（${tz}）` : ''}` : (tz ?? '这台电脑的时间')),
    hostTimeDetail: (computer: string, tz?: string) =>
      `按${computer}的当前时区${tz ? `（${tz}）` : ''}运行。电脑离线、关机或睡眠时错过的任务不会补跑。需要时可点「立即运行」。`,
    workspace: '工作位置',
    home: '默认文件夹',
    homeDetail: '这个 Agent 共用的工作文件夹',
    agentWrote: '它写的',
    external: '来自外部内容',
    eachInput: '每次的输入',
    instructions: '每次运行要做的事；要用的文件写出它在工作位置里的路径',
    newSessionEach: '每次都是新对话',
    reuse: '填入上次要求',
    reused: '已填入上一条要求，可修改',
    newSessionDetail:
      '每次运行开一条新对话，把这段作为第一条消息发出，不带上一次的内容；运行到每个审批都会停下，需要你确认。附加文件尚未实现。',
    notify: '结果出来时通知我',
    quietWhenIdle: '无异常时不打扰',
    quietWhenIdleDetail: '巡检正常且未改动文件时，保留记录，不推送结果。',
    quietOk: '巡检正常 · 未打扰',
    cancel: '取消',
    abandon: '放弃等待',
    abandonTitle: '放弃等待保存结果？',
    abandonDetail: '这次保存可能已经生效。放弃等待不会撤销已保存的定时任务。重新创建前请先核对定时列表。',
    save: '保存',
    saveDisabled: '保存为关闭',
    create: '创建并启用',
    template: '模板建议 · 尚未启用',
    noRun: '没有运行',
    runNow: '立即运行',
    edit: '编辑',
    delete: '删除',
    pause: '暂停',
    reenable: '重新开启',
    resume: '继续',
    history: '运行记录',
    nextThere: (clock: string) => `按那台电脑的时间，下次运行 ${clock}`,
    reading: '正在读取',
    neverRun: '还没有运行',
    confirming: '正在确认上一项修改',
    cannotCreate: '现在不能新建或运行',
    viewOnly: '只能查看',
    manualOnly: '仅手动运行',
    startsSession: '按时开新对话',
    startDetail: '每次运行用这个 Agent 现在的定义开一条新对话，在选定的工作位置做保存的事；没有人看着时也在每个审批处停下。',
    newSchedule: '新建定时',
    noScheduled: '没有定时任务',
    schedules: '定时任务',
    deleteDetail: '之后不再按时运行，运行记录一并删除；已经开始的对话保留。',
    deleteFailed: '没有删除，原因见页面上的说明。',
    days: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
    kinds: { interval: '间隔', daily: '每天', weekdays: '工作日', weekly: '每周' },
    allowExternalTitle: '允许外部 Harness 按时运行',
    allowExternalDetail:
      '外部 Harness 以你的电脑账户运行（无系统沙箱）。在这台 Mac 上确认后，可允许它按时运行；需要审批的操作仍会停下，需要你确认。',
    allowExternalAction: '允许按时运行…',
    tightenExternalAction: '恢复仅内置按时运行',
    openRun: (time: string, status: string) => `${time} ${status}，打开对话`,
    next: (time: string) => `下次 ${time}`,
    last: (time: string, status: string) => `上次 ${time} ${status}`,
    missed: (count: number) => `错过 ${formatNumber(count)} 次`,
    historyOf: (name: string) => `${name} 的运行记录`,
    all: (count: number) => `全部（${formatNumber(count)}）`,
    confirmDelete: (name: string) => `删除「${name}」？`,
  },
  {
    noChanges: 'No changes',
    editSchedule: 'Edit scheduled task',
    createSchedule: 'New scheduled task',
    name: 'Name',
    time: 'Time',
    repeat: 'Repeat',
    intervalHours: 'Interval',
    everyHours: (hours: number) => `Every ${formatNumber(hours)}h`,
    startTime: 'Start time',
    weekday: 'Day of the week',
    timeOfDay: 'Time of day',
    computer: 'this computer',
    hostTime: (computer?: string, tz?: string) => (computer ? `${computer} time${tz ? ` (${tz})` : ''}` : (tz ?? 'This computer’s time')),
    hostTimeDetail: (computer: string, tz?: string) =>
      `Schedules use ${computer}’s current time zone${tz ? ` (${tz})` : ''}. Runs missed while offline, asleep, or off aren’t made up. Use Run now when needed.`,
    workspace: 'Work location',
    home: 'Default folder',
    homeDetail: 'This Agent’s shared working folder',
    agentWrote: 'Written by the Agent',
    external: 'From external content',
    eachInput: 'Input for each run',
    instructions: 'What each run should do. Include paths relative to the workspace for any files it needs.',
    newSessionEach: 'A new session for each run',
    reuse: 'Use last request',
    reused: 'Last request added. Edit as needed.',
    newSessionDetail:
      'Each run starts a fresh session with these instructions as its first message. The run pauses for every approval. File attachments are not implemented yet.',
    notify: 'Notify me when the result is ready',
    quietWhenIdle: 'Quiet when all clear',
    quietWhenIdleDetail: 'Keep a record without sending a result when a check is clear and no files changed.',
    quietOk: 'All clear · quiet',
    cancel: 'Cancel',
    abandon: 'Stop waiting',
    abandonTitle: 'Stop waiting for the save result?',
    abandonDetail: 'The schedule may already be saved. Stopping will leave it in place. Check the list before creating another schedule.',
    save: 'Save',
    saveDisabled: 'Save as disabled',
    create: 'Create and enable',
    template: 'Template suggestion · Not enabled yet',
    noRun: 'No run',
    runNow: 'Run now',
    edit: 'Edit',
    delete: 'Delete',
    pause: 'Pause',
    reenable: 'Enable again',
    resume: 'Resume',
    history: 'Run history',
    nextThere: clock => `Next run, in that computer’s time · ${clock}`,
    reading: 'Loading',
    neverRun: 'No runs yet',
    confirming: 'Confirming the last change',
    cannotCreate: 'Creation and runs are unavailable',
    viewOnly: 'View only',
    manualOnly: 'Manual runs only',
    startsSession: 'Starts new sessions on schedule',
    startDetail:
      'Each run starts a new session with this Agent’s current definition and runs the saved instructions in the selected workspace. It pauses for every approval, including unattended runs.',
    newSchedule: 'New schedule',
    noScheduled: 'No scheduled tasks',
    schedules: 'Scheduled tasks',
    deleteDetail: 'This removes the schedule and its run history. Sessions that have already started are kept.',
    deleteFailed: 'Deletion failed. See the explanation on this page.',
    days: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    kinds: { interval: 'Interval', daily: 'Daily', weekdays: 'Weekdays', weekly: 'Weekly' },
    allowExternalTitle: 'Allow external Harnesses to run on schedule',
    allowExternalDetail:
      'External Harnesses run under your computer account without an OS sandbox. Confirm on this Mac to allow scheduled runs; actions requiring approval still pause and wait for you.',
    allowExternalAction: 'Allow scheduled runs…',
    tightenExternalAction: 'Built-in only',
    openRun: (time: string, status: string) => `${time} ${status}, open session`,
    next: (time: string) => `Next ${time}`,
    last: (time: string, status: string) => `Last ${time} ${status}`,
    missed: (count: number) => plural(count, { one: '{n} missed run', other: '{n} missed runs' }),
    historyOf: (name: string) => `Run history for ${name}`,
    all: (count: number) => `Show all (${formatNumber(count)})`,
    confirmDelete: (name: string) => `Delete “${name}”?`,
  },
)

const KINDS = ['interval', 'daily', 'weekdays', 'weekly'] as const
const SHOWN_RUNS = 5
/** Prefills already put in a form: a profile keeps its prefill, but it opens the form only once. */
const usedPrefills = new WeakSet<SchedulePrefill>()

/** Each automation's detail (its input and its runs), read again whenever the snapshot says one changed. */
function useAutomationDetails(automations: readonly AutomationSummary[]) {
  const api = useApi()
  const version = automationsVersion(automations)
  const [reads, setReads] = useState<ReadonlyMap<string, DetailRead>>(new Map())
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    for (const { id } of automations)
      api<AutomationDetail>(`automations/${encodeURIComponent(id)}`, { signal: controller.signal })
        .then(detail => {
          setReads(previous => new Map(previous).set(id, { state: 'ready', detail }))
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return
          setReads(previous => {
            const shown = previous.get(id)
            // A read that fails keeps what it showed, as the Agent pages do.
            if (shown?.state === 'ready') return previous
            return new Map(previous).set(id, { state: 'failed', message: errorMessage(error) })
          })
        })
    return () => {
      controller.abort()
    }
    // The version names every field the reads depend on.
  }, [api, version, attempt])
  return {
    read: (id: string): DetailRead => reads.get(id) ?? { state: 'loading' },
    reload: () => {
      setAttempt(value => value + 1)
    },
  }
}

type ChatSource = { key: string; summary: TaskSummary; messages: readonly Message[] }

/** 新建 / 编辑: the name, when, the work location (always chosen by hand), what each run receives, and notify. */
interface ProjectSchedule {
  id: string
  create: boolean
  finish: () => void
  Ideas: ComponentType<{ base: ScheduleDraft; draft: ScheduleDraft; locked: boolean; apply: (draft: ScheduleDraft) => void }>
  Summary: ComponentType<{ draft: ScheduleDraft; manual: boolean; timezone: string | undefined }>
}
function ScheduleForm({
  project,
  catalog,
  harness,
  access,
  base,
  editing,
  manualOnly,
  suggested,
  chatSource,
  proposal,
  writes,
  writeKey,
  disabled,
  timezone,
  computerLabel,
  onSave,
  onRetry,
  onCancel,
  onAbandon,
  onReload,
}: {
  project: ProjectSchedule | undefined
  catalog: HostCatalog
  harness: HarnessInfo | undefined
  access: DeviceAccess
  base: ScheduleDraft
  editing: boolean
  manualOnly: boolean
  suggested: boolean
  chatSource?: ChatSource | undefined
  /** Filled in from the Agent's proposal: its input is what the Agent wrote, read whole before saving. */
  proposal?: { external: boolean } | undefined
  writes: AgentWrites
  writeKey: string
  disabled: boolean
  timezone?: string | undefined
  computerLabel?: string | undefined
  onSave: (draft: ScheduleDraft) => void
  onRetry: () => void
  onCancel: () => void
  onAbandon: () => void
  onReload: () => void
}) {
  const [draft, setDraft] = useState(base)
  const phone = useViewport() === 'phone'
  const input = useRef<HTMLTextAreaElement>(null)
  const [copiedFrom, setCopiedFrom] = useState<string>()
  const chatKey = chatSource?.key
  const summary = chatSource?.summary
  const messages = chatSource?.messages
  const lastInput = useMemo(() => (summary && messages ? lastScheduleInput(summary, messages) : undefined), [summary, messages])
  if (copiedFrom && copiedFrom !== chatKey) {
    setCopiedFrom(undefined)
    setDraft({ ...draft, prompt: '' })
  }
  const problem = scheduleProblem(draft) ?? (editing && Object.keys(schedulePatch(base, draft)).length === 0 ? COPY.noChanges : undefined)
  const state = writeFor(writes.state, writeKey)
  const uncertain = state && 'kind' in state && state.kind === 'unknown'
  const locked = disabled || writes.saving || writes.held
  const set = (patch: Partial<ScheduleDraft>) => {
    setDraft(previous => ({ ...previous, ...patch }))
  }
  return (
    <form
      className="agent-schedule-form"
      aria-label={editing ? COPY.editSchedule : COPY.createSchedule}
      onKeyDown={event => {
        // A prefilled schedule may already be valid. Enter in a text field must not grant unattended work.
        if (
          (project || suggested || proposal || copiedFrom)
          && event.key === 'Enter'
          && event.target instanceof HTMLInputElement
          && !event.nativeEvent.isComposing
          && event.keyCode !== 229
        )
          event.preventDefault()
      }}
      onSubmit={event => {
        event.preventDefault()
        if (!problem && !locked) onSave(draft)
      }}>
      {suggested && <span className="agent-schedule-from">{COPY.template}</span>}
      {project && !editing && !proposal && <project.Ideas base={base} draft={draft} locked={locked} apply={setDraft} />}
      <TextField
        label={COPY.name}
        value={draft.name}
        maxLength={80}
        autoFocus={!phone}
        disabled={locked}
        onChange={event => {
          set({ name: event.target.value })
        }}
      />
      <div className="agent-schedule-when" role="group" aria-label={COPY.time}>
        <SegmentedControl
          label={COPY.repeat}
          value={draft.kind}
          options={KINDS.map(value => ({ value, label: COPY.kinds[value] }))}
          disabled={locked}
          onValueChange={kind => {
            set({ kind })
          }}
        />
        {draft.kind === 'interval' && (
          <ValuePicker
            label={COPY.intervalHours}
            value={String(draft.hours)}
            options={INTERVAL_HOURS.map(hours => ({ value: String(hours), label: COPY.everyHours(hours) }))}
            disabled={locked}
            onValueChange={hours => {
              set({ hours: Number(hours) as ScheduleIntervalHours })
            }}
          />
        )}
        {draft.kind === 'weekly' && (
          <ValuePicker
            label={COPY.weekday}
            value={String(draft.day)}
            options={COPY.days.map((label, day) => ({ value: String(day), label }))}
            disabled={locked}
            onValueChange={day => {
              set({ day: Number(day) })
            }}
          />
        )}
        <TextField
          type="time"
          label={draft.kind === 'interval' ? COPY.startTime : COPY.timeOfDay}
          className="agent-schedule-time"
          value={draft.time}
          required
          disabled={locked}
          onChange={event => {
            set({ time: event.target.value })
          }}
        />
        <Hint className="agent-schedule-zone" label={COPY.hostTime(computerLabel, timezone)}>
          {COPY.hostTimeDetail(computerLabel ?? COPY.computer, timezone)}
        </Hint>
      </div>
      <div className="agent-schedule-where">
        <span className="agent-schedule-label">{COPY.workspace}</span>
        <ProjectPicker
          catalog={catalog}
          defaultLocation={{ label: COPY.home, description: COPY.homeDetail }}
          harness={harness}
          access={access}
          value={draft.location}
          disabled={locked || !!project}
          onChange={location => {
            set({ location })
          }}
        />
      </div>
      {proposal && (
        <p className="agent-schedule-from">
          <span>{COPY.agentWrote}</span>
          {proposal.external && <StatusWord tone="warn">{COPY.external}</StatusWord>}
        </p>
      )}
      <TextAreaField
        ref={input}
        label={COPY.eachInput}
        value={draft.prompt}
        rows={proposal ? inputRows(draft.prompt) : 4}
        maxLength={16_000}
        disabled={locked}
        placeholder={COPY.instructions}
        onChange={event => {
          if (!event.target.value) setCopiedFrom(undefined)
          set({ prompt: event.target.value })
        }}
      />
      <div className="agent-schedule-source">
        <Hint label={COPY.newSessionEach}>{COPY.newSessionDetail}</Hint>
        {copiedFrom ? (
          <span className="sr-only" role="status">
            {COPY.reused}
          </span>
        ) : (
          !locked
          && chatKey
          && lastInput
          && !draft.prompt && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setCopiedFrom(chatKey)
                set({ prompt: lastInput })
                input.current?.focus()
              }}>
              {COPY.reuse}
            </Button>
          )
        )}
      </div>
      <SwitchRow
        title={COPY.notify}
        checked={draft.notify}
        disabled={locked}
        onCheckedChange={notify => {
          set({ notify })
        }}
      />
      <SwitchRow
        title={COPY.quietWhenIdle}
        description={COPY.quietWhenIdleDetail}
        checked={draft.quietWhenIdle}
        disabled={locked}
        onCheckedChange={quietWhenIdle => {
          set({ quietWhenIdle })
        }}
      />
      {project && !problem && <project.Summary draft={draft} manual={manualOnly} timezone={timezone} />}
      <WriteNotice stacked state={state} onRetry={onRetry} onAbandon={onAbandon} onReload={onReload} />
      {!uncertain && (
        <div className="agent-form-actions">
          {problem && !locked && <span className="agent-form-problem">{problem}</span>}
          <span className="agent-form-spacer" />
          <Button disabled={writes.saving} onClick={onCancel}>
            {COPY.cancel}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={locked || problem !== undefined}
            loading={state !== null && 'phase' in state && state.phase === 'saving'}>
            {editing ? COPY.save : manualOnly ? COPY.saveDisabled : COPY.create}
          </Button>
        </div>
      )}
    </form>
  )
}

/** One run: when, why it did not run (from the Host's record), its state, and its session when there is one. */
function RunRow({ run, onOpen }: { run: AutomationRun; onOpen: (id: string) => void }) {
  const reason = runReason(run)
  const body = (
    <>
      <span className="agent-recent-text">
        <span className="agent-recent-title">{whenWords(run.at)}</span>
        {(reason || run.trigger === 'manual') && <span className="agent-schedule-meta">{reason ? COPY.noRun : COPY.runNow}</span>}
      </span>
      {reason ? (
        <Hint label={RUN_WORDS[run.state]} lead={<Icon icon={BlockedGlyph} size={12} />}>
          {reason}
        </Hint>
      ) : (
        <StatusWord
          tone={
            run.quiet
              ? 'neutral'
              : run.state === 'running'
                ? 'running'
                : run.state === 'waiting'
                  ? 'waiting'
                  : run.state === 'completed'
                    ? 'done'
                    : run.state === 'failed'
                      ? 'failed'
                      : run.state === 'unknown'
                        ? 'warn'
                        : 'neutral'
          }>
          {run.quiet ? COPY.quietOk : RUN_WORDS[run.state]}
        </StatusWord>
      )}
    </>
  )
  return (
    <li>
      {run.sessionId ? (
        <button
          type="button"
          className="agent-recent-row"
          aria-label={COPY.openRun(whenWords(run.at), RUN_WORDS[run.state])}
          onClick={() => {
            onOpen(run.sessionId!)
          }}>
          {body}
        </button>
      ) : (
        <div className="agent-schedule-row">{body}</div>
      )}
    </li>
  )
}

/** One automation: what, when, where and with what input; its state; its actions; and its runs, unfolded on request. */
function ScheduleCard({
  rowRef,
  timezone,
  catalog,
  automation,
  read,
  writes,
  block,
  runBlock,
  canRun,
  expanded,
  onExpand,
  onEdit,
  onDelete,
  onEnable,
  onRun,
  locked,
  onOpen,
  onReload,
}: {
  rowRef?: ((row: HTMLLIElement | null) => void) | undefined
  catalog: HostCatalog | undefined
  timezone?: string | undefined
  automation: AutomationSummary
  read: DetailRead
  writes: AgentWrites
  /** Why a background grant cannot be enabled; manual execution is checked separately. */
  block: string | undefined
  runBlock: string | undefined
  canRun: boolean
  expanded: boolean
  onExpand: (open: boolean) => void
  onEdit: (automation: Automation) => void
  onDelete: () => void
  onEnable: (enabled: boolean) => void
  onRun: () => void
  locked: boolean
  onOpen: (id: string) => void
  onReload: () => void
}) {
  const status = scheduleStatus(automation)
  const detail = read.state === 'ready' ? read.detail : undefined
  const runs = detail?.runs ?? []
  const missed = missedRuns(runs)
  const change = recentRunChange(runs)
  const nextThere = automation.enabled && automation.nextRunAt && nextRunClock(automation.nextRunAt, timezone)
  const [all, setAll] = useState(false)
  const shown = all ? runs : runs.slice(0, SHOWN_RUNS)
  const state = writeFor(writes.state, `automation:${automation.id}`)
  const running = automation.state === 'running'
  const on = automation.enabled
  return (
    <li ref={rowRef} className="agent-schedule" tabIndex={-1} aria-label={automation.name}>
      <div className="agent-schedule-main">
        <span className="agent-schedule-icon" aria-hidden="true">
          <Icon icon={AlarmClock} size={16} />
        </span>
        <div className="agent-schedule-text">
          <span className="agent-recent-title">{automation.name}</span>
          <span className="agent-schedule-meta">
            {scheduleWords(automation.schedule)}
            {automation.nextRunAt && on ? ` · ${COPY.next(whenWords(automation.nextRunAt))}` : ''}
            {automation.lastRun
              ? ` · ${COPY.last(whenWords(automation.lastRun.at), automation.lastRun.quiet ? COPY.quietOk : RUN_WORDS[automation.lastRun.state])}`
              : ''}
          </span>
          {!expanded && change && <StatusWord tone={change.recovered ? 'done' : 'failed'}>{change.text}</StatusWord>}
          {nextThere && <span className="agent-schedule-meta">{COPY.nextThere(nextThere)}</span>}
          <span className="agent-schedule-meta agent-schedule-uses">
            <Icon icon={FolderGlyph} size={12} />
            <span>{scheduleWhere(catalog, automation)}</span>
            {detail && (
              <>
                <span aria-hidden="true">·</span>
                <span className="agent-schedule-input" title={detail.automation.prompt}>
                  {inputLine(detail.automation.prompt)}
                </span>
              </>
            )}
          </span>
        </div>
        <span className="agent-schedule-state">
          {missed.length > 0 && (
            <Hint className="agent-schedule-missed" label={COPY.missed(missed.length)} lead={<Icon icon={AlertGlyph} size={12} />}>
              {missed.map(run => `${whenWords(run.at)}：${runReason(run)}`).join(' ')}
            </Hint>
          )}
          {status.reason ? (
            <Hint className="agent-schedule-paused" label={status.label} lead={<Icon icon={CirclePause} size={12} />}>
              {status.reason}
            </Hint>
          ) : (
            // 暂停 or 恢复 below already says on or off; a device without that button still needs the word.
            (!canRun || running || automation.state === 'paused') && <StatusWord tone={status.tone}>{status.label}</StatusWord>
          )}
        </span>
      </div>
      {canRun && (
        <div className="agent-schedule-actions">
          <IconButton
            size="sm"
            label={COPY.edit}
            icon={EditGlyph}
            disabled={locked || running || !detail}
            onClick={() => {
              if (detail) onEdit(detail.automation)
            }}
          />
          <IconButton size="sm" label={COPY.delete} icon={TrashGlyph} disabled={locked || running} onClick={onDelete} />
          <span className="agent-form-spacer" />
          {on ? (
            <Button
              variant="ghost"
              disabled={locked}
              onClick={() => {
                onEnable(false)
              }}>
              {COPY.pause}
            </Button>
          ) : (
            <Button
              variant="ghost"
              disabled={locked || block !== undefined}
              onClick={() => {
                onEnable(true)
              }}>
              {automation.state === 'paused' ? COPY.reenable : COPY.resume}
            </Button>
          )}
          <Button icon={Play} disabled={locked || running || runBlock !== undefined} onClick={onRun}>
            {COPY.runNow}
          </Button>
        </div>
      )}
      <WriteNotice stacked state={state} onRetry={() => void writes.retry()} onReload={onReload} />
      <div className="agent-schedule-runs">
        <button
          type="button"
          className="agent-schedule-fold"
          aria-expanded={expanded}
          onClick={() => {
            onExpand(!expanded)
          }}>
          <span>{COPY.history}</span>
          {detail && <span className="agent-schedule-count">{runs.length}</span>}
          <Icon icon={ChevronDownGlyph} size={14} className="agent-schedule-chevron" />
        </button>
        {expanded
          && (read.state === 'loading' ? (
            <Loading label={COPY.reading} />
          ) : read.state === 'failed' ? (
            <p className="agent-form-empty">{read.message}</p>
          ) : runs.length === 0 ? (
            <p className="agent-form-empty">{COPY.neverRun}</p>
          ) : (
            <>
              {change && <StatusWord tone={change.recovered ? 'done' : 'failed'}>{change.text}</StatusWord>}
              <ul className="agent-recent" aria-label={COPY.historyOf(automation.name)}>
                {shown.map(run => (
                  <RunRow key={`${run.at}:${run.trigger}:${run.state}`} run={run} onOpen={onOpen} />
                ))}
              </ul>
              {runs.length > shown.length && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setAll(true)
                  }}>
                  {COPY.all(runs.length)}
                </Button>
              )}
            </>
          ))}
      </div>
    </li>
  )
}

/**
 * 定时: this Agent's automations. New and edit, 立即运行, 暂停 / 继续 and 删除, each
 * with a requestId and a kept request when its result is unknown; a device or Agent that cannot is told why.
 */
export function SchedulesTab({
  project,
  catalog,
  access,
  agentId,
  agent,
  automations,
  writes,
  offline,
  unreachable,
  onOpenSession,
  onReload,
  onCreated = onReload,
  prefill,
  chatSource,
  timezone,
  computerLabel,
}: {
  catalog: HostCatalog | undefined
  access: DeviceAccess
  agentId: string
  /** Absent while the Host withholds it, or once it is gone. */
  agent: CustomAgentSummary | undefined
  /** Absent while the Host is confirming a write and leaves them out of the snapshot. */
  automations: AutomationSummary[] | undefined
  writes: AgentWrites
  offline: boolean
  /** Why the Host cannot be reached, in place of the plain no-network words. */
  unreachable?: string | undefined
  onOpenSession: (id: string) => void
  onReload: () => void
  /** The project surface already selected a location and can open directly on the form. */
  project?: ProjectSchedule
  onCreated?: () => void
  /** An explicit request to open the editor. Only a proposal has an id to mark on save. */
  prefill?: SchedulePrefill | undefined
  chatSource?: ChatSource | undefined
  /** IANA timezone reported by the target Host (e.g. `UTC`, `Asia/Shanghai`). */
  timezone?: string | undefined
  /** Display name of the target Host when editing schedules for a remote computer. */
  computerLabel?: string | undefined
}) {
  const api = useApi()
  const [form, setForm] = useState<{
    base: ScheduleDraft
    automation?: Automation
    proposalId?: string
    external?: boolean
    suggested?: boolean
  } | null>(() => (project?.create ? { base: { ...newScheduleDraft(), location: project.id } } : null))
  const canRun = access.scopes.has('run')
  const creation = useScheduleCreation(
    agentId,
    access.device?.id ?? '',
    canRun && access.scopes.has('view') && access.device?.dataScope === 'all',
    onCreated,
  )
  const { clear } = writes
  const { clear: clearCreation } = creation
  const held = writes.held || creation.held
  const saving = writes.saving || creation.saving
  const blocked = held || saving
  const editor = form?.automation ? writes : creation
  // Consume each explicit request once, before paint. Returning to the list cannot restore an already cancelled draft.
  useLayoutEffect(() => {
    if (!prefill || usedPrefills.has(prefill)) return
    usedPrefills.add(prefill)
    if (!canRun || saving || held) return
    clear()
    clearCreation()
    setForm(
      'proposalId' in prefill
        ? { base: prefill.draft, proposalId: prefill.proposalId, external: prefill.external }
        : { base: prefill.draft, suggested: prefill.source === 'template' },
    )
  }, [prefill, clear, clearCreation, held, saving, canRun])
  const [deleting, setDeleting] = useState<AutomationSummary | null>(null)
  const [abandon, setAbandon] = useState<string>()
  // A receipt and the refreshed list can arrive in either order. Focus only the row the Host returned.
  const [returnTo, setReturnTo] = useState<string>()
  const onSavedRow = (row: HTMLLIElement | null) => {
    if (!row) return
    setReturnTo(undefined)
    const active = document.activeElement
    if ((!active || active === document.body || active instanceof HTMLDialogElement) && !row.closest('[inert], [hidden]')) row.focus()
  }
  const focusNew = useRef(false)
  const onNewButton = (button: HTMLButtonElement | null) => {
    if (button && focusNew.current) {
      focusNew.current = false
      button.focus()
    }
  }
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [policyBusy, setPolicyBusy] = useState(false)
  const [policyError, setPolicyError] = useState<string | null>(null)
  const details = useAutomationDetails(automations ?? [])
  const block = scheduleBlock({ offline, unreachable, canRun, agent })
  const runBlock = scheduleBlock({ offline, unreachable, canRun, agent, trigger: 'manual' })
  const harness = catalog?.harnesses.find(item => item.id === (agent?.harnessId ?? catalog.defaults.harnessId))
  const canChangeCeiling = !project && access.local && access.admin && !offline && harness?.level === 'L3'
  const reload = () => {
    writes.clear()
    details.reload()
    onReload()
  }
  const changeCeiling = async (maxLevel: 'L1' | 'L3') => {
    setPolicyBusy(true)
    setPolicyError(null)
    try {
      if (maxLevel === 'L3') {
        await withConfirmation(confirmation =>
          api('policy', {
            method: 'PATCH',
            body: { unattended: { maxLevel: 'L3' } },
            ...(confirmation ? { confirmation } : {}),
          }),
        )
      } else {
        await api('policy', { method: 'PATCH', body: { unattended: { maxLevel: 'L1' } } })
      }
      reload()
    } catch (error) {
      const text = errorMessage(error)
      if (text) setPolicyError(text)
    } finally {
      setPolicyBusy(false)
    }
  }
  if (!automations) return <Loading label={COPY.confirming} />
  const writeKey = form?.automation ? `automation:${form.automation.id}` : 'automation:new'
  const outstanding = editor.held ? writeFor(editor.state, writeKey)?.write.body.requestId : undefined
  const closeForm = () => {
    focusNew.current = !form?.automation
    setReturnTo(form?.automation?.id)
    editor.clear()
    setForm(null)
    if (project?.create) project.finish()
  }
  const finish = (saved: Automation | undefined) => {
    if (!saved) return
    setReturnTo(saved.id)
    setForm(null)
    if (project?.create) project.finish()
  }
  const retry = () => void editor.retry<Automation>().then(finish)
  const save = async (draft: ScheduleDraft) => {
    if (project && (draft.location !== project.id || !catalog?.workspaces.some(workspace => workspace.id === project.id))) return
    const done = form?.automation
      ? await writes.run<Automation>(`automation:${form.automation.id}`, `automations/${encodeURIComponent(form.automation.id)}`, 'PATCH', {
          ...schedulePatch(form.base, draft),
          baseRevision: form.automation.revision,
        })
      : await creation.run<Automation>('automation:new', 'automations', 'POST', {
          ...scheduleCreate(draft, agentId),
          ...(block !== undefined ? { enabled: false } : {}),
          ...(form?.proposalId ? { proposalId: form.proposalId } : {}),
        })
    finish(done)
  }
  // The first automation shows its runs from the start; the others unfold on request.
  const isExpanded = (id: string) => (expanded.has(id) ? true : expanded.has(`-${id}`) ? false : automations[0]?.id === id)
  return (
    <div className="agent-schedules">
      {canChangeCeiling && !agent?.canAutomate && agent?.available !== false && (
        <InlineNotice
          tone="warn"
          title={COPY.allowExternalTitle}
          action={
            <Button loading={policyBusy} disabled={policyBusy || blocked} onClick={() => void changeCeiling('L3')}>
              {COPY.allowExternalAction}
            </Button>
          }>
          {COPY.allowExternalDetail}
        </InlineNotice>
      )}
      {policyError && <InlineNotice tone="error">{policyError}</InlineNotice>}
      {(!form || block || canChangeCeiling) && (
        <div className="agent-memory-bar">
          {block ? (
            <Hint
              label={
                runBlock
                  ? canRun && !offline
                    ? COPY.cannotCreate
                    : offline
                      ? (unreachable ?? CONNECTION_COPY.offline)
                      : COPY.viewOnly
                  : COPY.manualOnly
              }>
              {block}
            </Hint>
          ) : (
            !form && <Hint label={COPY.startsSession}>{COPY.startDetail}</Hint>
          )}
          <span className="agent-form-spacer" />
          {canChangeCeiling && catalog?.unattendedMaxLevel === 'L3' && (
            <Button
              variant="ghost"
              size="sm"
              loading={policyBusy}
              disabled={policyBusy || blocked}
              onClick={() => void changeCeiling('L1')}>
              {COPY.tightenExternalAction}
            </Button>
          )}
          {!project && canRun && !form && (
            <Button
              ref={onNewButton}
              icon={PlusGlyph}
              disabled={runBlock !== undefined || blocked || creation.storageBlocked || !catalog}
              onClick={() => {
                creation.clear()
                writes.clear()
                setForm({ base: newScheduleDraft() })
              }}>
              {COPY.newSchedule}
            </Button>
          )}
        </div>
      )}
      {!form && (creation.held || creation.storageBlocked) && (
        <WriteNotice stacked state={creation.state} onRetry={retry} onAbandon={() => setAbandon(outstanding)} />
      )}
      {abandon !== undefined && abandon === outstanding && (
        <ConfirmDialog
          title={COPY.abandonTitle}
          message={COPY.abandonDetail}
          confirmLabel={COPY.abandon}
          onClose={() => setAbandon(undefined)}
          onConfirm={async () => {
            setAbandon(undefined)
            if (form?.automation || (await creation.abandonPending())) closeForm()
          }}
        />
      )}
      {form && catalog && (
        <ScheduleForm
          key={form.automation?.id ?? form.proposalId ?? 'new'}
          project={project}
          catalog={catalog}
          harness={harness}
          access={access}
          base={form.base}
          editing={form.automation !== undefined}
          manualOnly={block !== undefined}
          suggested={!!form.suggested}
          chatSource={form.automation || form.proposalId || form.suggested ? undefined : chatSource}
          proposal={form.proposalId ? { external: form.external === true } : undefined}
          writes={editor}
          writeKey={writeKey}
          disabled={
            offline
            || (form.automation
              ? creation.held || creation.saving
              : writes.held || writes.saving || creation.storageBlocked || runBlock !== undefined)
          }
          timezone={timezone}
          computerLabel={computerLabel}
          onSave={draft => void save(draft)}
          onRetry={retry}
          onCancel={closeForm}
          onAbandon={() => setAbandon(outstanding)}
          onReload={() => {
            setForm(null)
            reload()
          }}
        />
      )}
      {automations.length === 0 && !form ? (
        <EmptyState title={COPY.noScheduled} />
      ) : (
        <ul className="agent-schedule-list" aria-label={COPY.schedules}>
          {automations.map(automation => (
            <ScheduleCard
              key={automation.id}
              rowRef={returnTo === automation.id ? onSavedRow : undefined}
              catalog={catalog}
              automation={automation}
              timezone={timezone}
              read={details.read(automation.id)}
              writes={writes}
              locked={blocked}
              block={block}
              runBlock={runBlock}
              canRun={canRun}
              expanded={isExpanded(automation.id)}
              onExpand={open => {
                setExpanded(previous => {
                  const next = new Set([...previous].filter(key => key !== automation.id && key !== `-${automation.id}`))
                  next.add(open ? automation.id : `-${automation.id}`)
                  return next
                })
              }}
              onEdit={value => {
                writes.clear()
                setForm({ base: scheduleDraftOf(value), automation: value })
              }}
              onDelete={() => {
                setDeleting(automation)
              }}
              onEnable={enabled => {
                void writes.run(`automation:${automation.id}`, `automations/${encodeURIComponent(automation.id)}/enabled`, 'POST', {
                  enabled,
                  baseRevision: automation.revision,
                })
              }}
              onRun={() => {
                void writes.run(`automation:${automation.id}`, `automations/${encodeURIComponent(automation.id)}/run`, 'POST', {})
              }}
              onOpen={onOpenSession}
              onReload={reload}
            />
          ))}
        </ul>
      )}
      {deleting && (
        <ConfirmDialog
          title={COPY.confirmDelete(deleting.name)}
          danger
          confirmLabel={COPY.delete}
          message={COPY.deleteDetail}
          onClose={() => {
            setDeleting(null)
          }}
          onConfirm={async () => {
            const done = await writes.run(`automation:${deleting.id}`, `automations/${encodeURIComponent(deleting.id)}`, 'DELETE', {})
            if (done === undefined) throw new MessageError(COPY.deleteFailed)
          }}
        />
      )}
    </div>
  )
}
