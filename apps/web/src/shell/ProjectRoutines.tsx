import { useCallback, useEffect, useState } from 'react'
import { AlarmClockPlus, ChevronRight, Clock3, CalendarClock } from 'lucide-react'
import { Button, Dialog, Menu, type MenuTriggerProps } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { useHostNow } from '../core/hostClock.ts'
import { defineCopy } from '../core/i18n.ts'
import { listedAgents, readsAgents } from '../agents/model.ts'
import { useAgentWrites } from '../agents/useAgentWrites.ts'
import { ProjectScheduleIdeas, ProjectScheduleSummary } from './ProjectScheduleIdeas.tsx'
import { SchedulesTab } from '../agents/Schedules.tsx'
import { whenWords } from '../agents/scheduleModel.ts'
import type { ShellState } from './useShellLayout.tsx'

const COPY = defineCopy(
  {
    create: '新建定时',
    owner: '选择执行 Agent',
    manage: '所有定时任务',
    title: '项目定时任务',
    removed: '执行 Agent 已移除',
    noSchedule: '本项目还没有定时任务',
    hint: '选择执行 Agent 后设置时间和任务内容。运行时会在这个项目里开启独立会话。',
    off: '已停用',
    paused: '已暂停',
    running: '正在执行',
    next: '下次运行',
    unlock: '请在拥有全部数据权限的设备上管理定时任务。',
    first: '先在「Agent 与聊天室」中添加这台电脑上的 Agent。',
    disabled: '这台电脑暂不支持定时任务。',
    notStarted: '尚未运行',
    verify: '要放弃重试吗？',
    warning: '执行结果还不确定。放弃重试不会撤销已接收的操作。请先核对任务列表和运行记录。',
    keep: '继续核对',
    drop: '放弃重试',
  },
  {
    create: 'New schedule',
    owner: 'Choose an agent',
    manage: 'All schedules',
    title: 'Project schedule',
    removed: 'Agent removed',
    noSchedule: 'No schedules for this project',
    hint: 'Choose an agent, a time and a task. Each run starts its own session in this project.',
    off: 'Off',
    paused: 'Paused',
    running: 'Running',
    next: 'Next run',
    unlock: 'Manage schedules from a device with full data access.',
    first: 'Add a local agent in Agents & chats first.',
    disabled: 'This computer does not support schedules.',
    notStarted: 'Not run yet',
    verify: 'Stop retrying?',
    warning:
      'The outcome is still unknown. Stopping retries does not undo an accepted operation. Check the schedule list and run history first.',
    keep: 'Keep checking',
    drop: 'Stop retrying',
  },
)

export interface RoutineTarget {
  owner: string
  automation?: string
}
export function ProjectRoutineManager({
  shell,
  projectId,
  target,
  close,
}: {
  shell: ShellState
  projectId: string
  target: RoutineTarget
  close: () => void
}) {
  const { snapshot, access, refresh } = shell
  const agent = listedAgents(snapshot)?.find(a => a.id === target.owner)
  const create = !target.automation
  const allowed = !!agent && !agent.workComputer && readsAgents(snapshot) && access.scopes.has('run')
  const writes = useAgentWrites(
    useCallback(() => void refresh(), [refresh]),
    undefined,
    { deviceId: snapshot.device.id, allowed },
  )
  const [check, confirm] = useState(false)
  const done = writes.state && 'phase' in writes.state && writes.state.phase === 'done'
  const list = snapshot.automations?.filter(item => item.id === target.automation && item.projectId === projectId)
  const requestClose = () => {
    if (writes.saving) return
    if (writes.held) confirm(true)
    else close()
  }
  useEffect(() => {
    if (done && create) close()
  }, [done, create, close])
  const location = shell.catalog?.workspaces.find(workspace => workspace.id === projectId)?.name
  return (
    <Dialog open title={COPY.title} size="md" className="pj-routine-editor" onClose={requestClose}>
      <div className="pj-routine">
        <strong>
          <VisibleText text={[location, agent?.name ?? COPY.removed].filter(Boolean).join(' · ')} />
        </strong>
        <SchedulesTab
          catalog={shell.catalog}
          access={allowed ? access : { ...access, scopes: new Set(['view']) }}
          agentId={target.owner}
          agent={agent}
          automations={list}
          writes={writes}
          offline={!shell.onStage || shell.connection !== 'connected'}
          timezone={snapshot.timezone}
          computerLabel={shell.computer}
          project={{ id: projectId, create, finish: requestClose, Ideas: ProjectScheduleIdeas, Summary: ProjectScheduleSummary }}
          onOpenSession={sessionId => {
            if (!writes.held && !writes.saving) {
              close()
              shell.promoteProjectSession(sessionId, sessionId)
            }
          }}
          onReload={() => void refresh()}
        />
        {check && (
          <Dialog
            open
            title={COPY.verify}
            onClose={() => confirm(false)}
            footer={
              <>
                <Button onClick={() => confirm(false)}>{COPY.keep}</Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    writes.clear()
                    close()
                  }}>
                  {COPY.drop}
                </Button>
              </>
            }>
            {COPY.warning}
          </Dialog>
        )}
      </div>
    </Dialog>
  )
}

export default function ProjectRoutines({ shell, id, manage }: { shell: ShellState; id: string; manage: (target: RoutineTarget) => void }) {
  const now = useHostNow()
  const { snapshot } = shell
  const routines = snapshot.automations?.filter(item => item.projectId === id) ?? []
  const allowed = readsAgents(snapshot) && snapshot.device.dataScope === 'all'
  const supported = !!shell.catalog?.features?.automations
  const available = allowed && supported
  const agents = (listedAgents(snapshot) ?? []).filter(a => !a.workComputer)
  const canAdd = available && !!agents.length && shell.access.scopes.has('run')
  const createTrigger = (props: MenuTriggerProps) => (
    <Button {...props} size="sm" variant="primary" icon={AlarmClockPlus} disabled={shell.connection !== 'connected'}>
      {COPY.create}
    </Button>
  )
  return (
    <div className="pj-list">
      {available
        && routines.map(item => {
          const owner = item.customAgentId ?? 'general'
          const agent = agents.find(a => a.id === owner)
          return (
            <button key={item.id} type="button" className="pj-person" onClick={() => manage({ owner, automation: item.id })}>
              <Clock3 aria-hidden="true" size={16} />
              <span>
                <strong>
                  <VisibleText text={item.name} />
                </strong>
                <small>
                  <VisibleText text={agent?.name ?? COPY.removed} /> ·{' '}
                  {item.state === 'paused'
                    ? COPY.paused
                    : item.state === 'off'
                      ? COPY.off
                      : item.state === 'running'
                        ? COPY.running
                        : item.nextRunAt
                          ? COPY.next + ' · ' + whenWords(item.nextRunAt, now)
                          : COPY.notStarted}
                </small>
              </span>
              <ChevronRight aria-hidden="true" size={16} />
            </button>
          )
        })}
      {(!available || !routines.length) && (
        <div className="pj-empty">
          <CalendarClock size={26} aria-hidden="true" />
          <h3>{COPY.noSchedule}</h3>
          <p>{!allowed ? COPY.unlock : !supported ? COPY.disabled : agents.length ? COPY.hint : COPY.first}</p>
        </div>
      )}
      {canAdd && (
        <Menu
          label={COPY.owner}
          align="end"
          trigger={createTrigger}
          sections={[
            {
              id: 'local-agents',
              items: agents.map(agent => ({ id: agent.id, label: agent.name, onSelect: () => manage({ owner: agent.id }) })),
            },
          ]}
        />
      )}
      {available && (
        <Button size="sm" variant="ghost" onClick={shell.openAgentSchedules}>
          {COPY.manage}
        </Button>
      )}
    </div>
  )
}
