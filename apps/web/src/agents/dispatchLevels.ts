import type { DispatchPreferences, HandoffStatus, TaskStatus } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'

export type DispatchLevel = DispatchPreferences['mode']

/** As a person reads them: from asking every time to asking least. */
export const DISPATCH_LEVELS = ['always', 'smart', 'defaults'] as const satisfies readonly DispatchLevel[]

/** Every sentence states what the dispatch review does at that level, so a rule that changes there changes here. */
export const LEVEL_COPY = defineCopy(
  {
    group: '放手程度',
    levels: {
      always: {
        title: '先给我看',
        description: '每次派出、追问前先出任务卡，你点确认才开始。',
        more: '任务卡上可以修改或取消。',
      },
      smart: {
        title: '熟活直接做',
        description: '你确认过一次之后，在同一个项目、用同一套配置再派活时直接派出，任务内容不同也一样。换项目、换配置时还是先给你看。',
        more: '只记最近确认的那一次；换一台设备或 Latch 重启后会再问。同项目、同配置的多项独立工作树任务也直接派出。追问已派出的会话不再问，除非那个会话执行操作时可能不先询问。同时咨询其他 Agent 时仍先给你看。',
      },
      defaults: {
        title: '放手做',
        description: '按默认配置直接派出，不先出任务卡。团队分工、换配置、放宽编辑权限时还是先给你看。',
        more: '同项目、同配置的多项独立工作树任务也直接派出，追问已派出的会话也是，除非那个会话执行操作时可能不先询问。其他组合、同时咨询其他 Agent、配置不可用时仍先给你看。',
      },
    },
    details: '这一档的细则',
    actions: {
      read: '读代码、PR 和评论',
      repeat: '在你确认过的项目里，用同一套配置再派活',
      fresh: '第一次在一个项目里派活（默认配置）',
      wider: '团队分工、换配置、放宽编辑权限',
      deliver: '提交、推送、开 PR',
      merge: '合并 PR',
    },
    outcomes: { own: '按它自己的权限', free: '直接做', ask: '先问你', press: '要你按一下', never: '永远要你来' },
    table: '这一档下它能做什么',
    verified: '不管哪一档，交回的活都先经 Latch 核对。',
    marks: { smart: '熟活直接派', defaults: '派活不先问你' },
    markLines: {
      smart: ['你确认过一次之后，在同一个项目、用同一套配置再派活时不先问你，任务内容不同也一样。', '换项目或换配置时还是先问你。'],
      defaults: ['按默认配置派出代码会话，不先出任务卡。', '团队分工、换配置、放宽编辑权限时还是先问你。'],
    },
    press: '提交、推送、开 PR 要你按一下，合并 PR 永远要你来。',
    unasked: '派出时未询问',
  },
  {
    group: 'Autonomy',
    levels: {
      always: {
        title: 'Show me first',
        description: 'A task card comes before every dispatch and follow-up. Work starts when you confirm.',
        more: 'You can change or cancel on the card.',
      },
      smart: {
        title: 'Repeat work directly',
        description:
          'After you confirm once, later work in the same project with the same settings starts directly, whatever the task. Another project or other settings still come to you first.',
        more: 'Only the latest confirmation counts, and it asks again from another device or after Latch restarts. Several tasks with the same project and settings in separate worktrees also start directly. Follow-ups to a dispatched session start directly, unless that session may act without asking. Plans that also consult other Agents still come to you first.',
      },
      defaults: {
        title: 'Hands-off',
        description:
          'Work starts directly with the default settings, with no task card. Teams, other settings and broader edit permissions still come to you first.',
        more: 'Several tasks with the same project and settings in separate worktrees also start directly, and so do follow-ups to a dispatched session, unless that session may act without asking. Other combinations, plans that also consult other Agents and unavailable settings still come to you first.',
      },
    },
    details: 'Details of this level',
    actions: {
      read: 'Read code, PRs and comments',
      repeat: 'Dispatch again in a project you confirmed, with the same settings',
      fresh: 'Dispatch in a project for the first time (default settings)',
      wider: 'Teams, other settings, broader edit permissions',
      deliver: 'Commit, push, open a PR',
      merge: 'Merge a PR',
    },
    outcomes: {
      own: 'Its own permissions',
      free: 'Starts directly',
      ask: 'Asks you first',
      press: 'Needs your press',
      never: 'Always yours',
    },
    table: 'What it can do at this level',
    verified: 'At every level, Latch checks returned work first.',
    marks: { smart: 'Repeat work unasked', defaults: 'Dispatches unasked' },
    markLines: {
      smart: [
        'After you confirm once, later work in the same project with the same settings starts without asking, whatever the task.',
        'Another project or other settings still ask you first.',
      ],
      defaults: [
        'Code sessions start with the default settings, with no task card.',
        'Teams, other settings and broader edit permissions still ask you first.',
      ],
    },
    press: 'Commit, push and open a PR need your press. Merging a PR is always yours.',
    unasked: 'Dispatched without asking',
  },
)

type DispatchAction = keyof typeof LEVEL_COPY.actions
type DispatchOutcome = keyof typeof LEVEL_COPY.outcomes

/** A saved profile that allows routine edits is reviewed on every new dispatch, whatever the level. */
const reviewsEveryStart = (preferences: DispatchPreferences | undefined) => preferences?.profile?.permission === 'rule'

/**
 * What each kind of action meets at the saved level. Reading follows the Agent's own permissions and delivery is
 * never the Agent's, so only the two dispatch rows move with the level.
 */
export function dispatchActions(
  preferences: DispatchPreferences | undefined,
): Array<{ id: DispatchAction; action: string; outcome: DispatchOutcome; words: string }> {
  const level = preferences?.mode ?? 'smart'
  const asks = reviewsEveryStart(preferences)
  const outcomes: Record<DispatchAction, DispatchOutcome> = {
    read: 'own',
    repeat: level === 'always' || asks ? 'ask' : 'free',
    fresh: level === 'defaults' && !asks ? 'free' : 'ask',
    wider: 'ask',
    deliver: 'press',
    merge: 'never',
  }
  return (Object.keys(outcomes) as DispatchAction[]).map(id => ({
    id,
    action: LEVEL_COPY.actions[id],
    outcome: outcomes[id],
    words: LEVEL_COPY.outcomes[outcomes[id]],
  }))
}

export interface DispatchMark {
  tone: 'warn' | 'neutral'
  words: string
  lines: readonly string[]
}

/** The frame's mark for an Agent that can start code work with no card first; none while every new start is reviewed. */
export function dispatchMark(preferences: DispatchPreferences | undefined): DispatchMark | undefined {
  const level = preferences?.mode ?? 'smart'
  if (level === 'always' || reviewsEveryStart(preferences)) return undefined
  return {
    tone: level === 'defaults' ? 'warn' : 'neutral',
    words: LEVEL_COPY.marks[level],
    lines: [...LEVEL_COPY.markLines[level], LEVEL_COPY.press],
  }
}

/** What the mark reads of a handoff: the snapshot's summary and the full record both fit. */
export interface UnaskedStart {
  unasked?: true
  status: HandoffStatus
}

/**
 * A dispatch that started with no card: `open` while a person can still stop it (it is starting, or its session is
 * running or waiting), `past` once it is only a fact about how the session began.
 */
export function unaskedState(
  handoff: UnaskedStart | undefined,
  target: { status: TaskStatus; archived?: boolean } | undefined,
): 'open' | 'past' | undefined {
  if (!handoff?.unasked) return undefined
  if (handoff.status === 'starting') return 'open'
  const live = !target?.archived && (target?.status === 'running' || target?.status === 'waiting-approval')
  return handoff.status === 'started' && live ? 'open' : 'past'
}
