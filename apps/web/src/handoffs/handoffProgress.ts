import type { ComputerSummary } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import type { CloudHandoffTrail } from '../core/shell.ts'

/**
 * Where a handed-off session or Agent stands now. Read from what the desktop directory already keeps of that computer
 * (its newest sessions, its Agents, what waits on the person there), so following a handoff costs no request.
 * `stopped` is a turn that ended; `unknown` is a session older than the ones the directory lists, or an older Host.
 * `unconfirmed` is a request that got no answer: it may have started there, and nothing here can say which session.
 */
export type HandoffProgress = 'waiting' | 'running' | 'failed' | 'stopped' | 'offline' | 'unknown' | 'unconfirmed'

export function handoffProgress(trail: CloudHandoffTrail, computer: ComputerSummary | undefined): HandoffProgress {
  if (trail.unconfirmed) return 'unconfirmed'
  if (!computer) return 'unknown'
  // What the directory holds of a computer that is not online is from before it went.
  if (computer.state !== 'online') return 'offline'
  if (trail.mode === 'code') {
    if (!trail.sessionId) return 'unknown'
    if (computer.waiting?.some(item => item.taskId === trail.sessionId && !item.room)) return 'waiting'
    const session = computer.sessions?.find(item => item.taskId === trail.sessionId)
    if (!session) return 'unknown'
    return session.status === 'idle' ? 'stopped' : session.status
  }
  // An Agent has one chat: its status is that chat's, which may by now be a later turn than the one handed over.
  const agent = trail.agentId ? computer.agents?.find(item => item.id === trail.agentId) : undefined
  if (!agent) return 'unknown'
  return agent.status === 'idle' ? 'stopped' : agent.status
}

const COPY = defineCopy(
  {
    code: {
      waiting: '在等你审批或回答',
      running: '正在执行',
      failed: '执行失败',
      stopped: '这一轮已结束',
      offline: '那台电脑现在离线',
      unknown: '',
      unconfirmed: '',
    },
    agent: {
      waiting: '那位 Agent 在等你审批或回答',
      running: '那位 Agent 正在执行',
      failed: '那位 Agent 执行失败',
      stopped: '那位 Agent 已停下',
      offline: '那台电脑现在离线',
      unknown: '',
      unconfirmed: '',
    },
  },
  {
    code: {
      waiting: 'waiting for your approval or answer',
      running: 'running',
      failed: 'failed',
      stopped: 'this turn has ended',
      offline: 'that computer is offline now',
      unknown: '',
      unconfirmed: '',
    },
    agent: {
      waiting: 'that Agent is waiting for your approval or answer',
      running: 'that Agent is running',
      failed: 'that Agent failed',
      stopped: 'that Agent has stopped',
      offline: 'that computer is offline now',
      unknown: '',
      unconfirmed: '',
    },
  },
)

/** A few words for where it stands, empty when that is not known. */
export function handoffProgressText(progress: HandoffProgress, mode: CloudHandoffTrail['mode']): string {
  return COPY[mode][progress]
}

/** The states that want the person to go and look. */
export function handoffNeedsLook(progress: HandoffProgress): boolean {
  return progress === 'waiting' || progress === 'failed' || progress === 'unconfirmed'
}
