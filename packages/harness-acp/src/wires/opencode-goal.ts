/**
 * OpenCode's `/goal`: a plugin of its own that keeps a session going, round after round, until a reviewer call says the
 * objective is met. It tells its state over `POST /api/rpc/opencode.goal/get` and `rpc.opencode.goal.changed`.
 */
import type { SessionGoal } from '@latch-code/protocol'
import { isRecord } from './process.ts'

/** The words after `/goal` that act on the goal there is, read as OpenCode reads them. Anything else is a new objective. */
export function goalControl(args: string): 'pause' | 'resume' | 'clear' | undefined {
  const text = args.trim()
  const word = (
    /^(?:"([\s\S]*)"|'([\s\S]*)'|“([\s\S]*)”|‘([\s\S]*)’)$/u
      .exec(text)
      ?.slice(1)
      .find(inner => inner !== undefined) ?? text
  )
    .trim()
    .toLowerCase()
  return word === 'pause' || word === 'resume' || word === 'clear' ? word : undefined
}

const ROUND_LIMIT = /^Reached the limit of (\d+) rounds$/u
/** What OpenCode itself writes as a reason. The reviewer's own words are shown as they are. */
const REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:Paused|Stopped) by the user$/u, ''],
  [ROUND_LIMIT, '已到 $1 轮上限'],
  [/^The server restarted while the goal was active$/u, 'OpenCode 重新启动过'],
  [/^The goal stopped after an error$/u, '运行出错'],
  [/^The session failed: ([\s\S]+)$/u, '运行失败：$1'],
  [/^Not making progress: ([\s\S]+)$/u, '没有进展：$1'],
  [/^The goal reviewer gave no usable verdict$/u, '没有得到可用的检查结果'],
  [/^The goal reviewer's request is too large for the model$/u, '对话太长，无法检查是否完成'],
  [/^Nothing ran for (\d+) minutes while the goal waited on background work$/u, '等待后台工作超过 $1 分钟'],
]

function said(reason: string): string {
  for (const [pattern, text] of REASONS) if (pattern.test(reason)) return reason.replace(pattern, text)
  return reason
}

/**
 * OpenCode's goal as Latch reports it; null when it has none, undefined when it cannot be read. `controlled`: `/goal` is
 * OpenCode's own, so its words may be offered as buttons. `resting`: nothing runs, so an active one is left over from an
 * earlier process, which OpenCode pauses a moment after it starts.
 */
export function sessionGoalOf(value: unknown, options: { controlled: boolean; resting?: boolean }): SessionGoal | null | undefined {
  if (value === null) return null
  if (!isRecord(value) || typeof value.objective !== 'string' || !value.objective.trim()) return undefined
  const reason = typeof value.reason === 'string' ? value.reason.trim() : ''
  let status: SessionGoal['status']
  if (value.status === 'active') status = options.resting ? 'paused' : 'active'
  else if (value.status === 'paused') status = ROUND_LIMIT.test(reason) ? 'limited' : 'paused'
  else if (value.status === 'complete') status = 'complete'
  else return undefined
  const text = said(reason)
  return {
    objective: value.objective,
    status,
    ...(text ? { reason: text } : {}),
    ...(options.controlled
      ? {
          commands: {
            ...(status === 'active' ? { pause: '/goal pause' } : status === 'complete' ? {} : { resume: '/goal resume' }),
            clear: '/goal clear',
          },
        }
      : {}),
  }
}
