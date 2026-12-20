import type { AutomationSummary, HelperAbility, TaskMode } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'

type ReachId = 'decide' | 'schedule' | 'returned'
const REACH_IDS: readonly ReachId[] = ['decide', 'schedule', 'returned']
type FirstStepId = 'connect' | 'schedule' | 'first-task'

interface ReachCopy {
  when: string
  where: string
}

const COPY = defineCopy(
  {
    scheduleLast: (name: string) => `「${name}」上次怎么样`,
    scheduleNext: (name: string) => `「${name}」要做什么`,
    scheduleNew: '安排工作日晨报',
    newSchedulePrompt: '每个工作日早上 9 点，为我整理一份晨报。我希望关注：',
    scheduleLastPrompt: (name: string) => `「${name}」上次运行得怎么样？结果在哪？`,
    scheduleNextPrompt: (name: string) => `「${name}」每次会做什么？`,
    projectPrompt: (name: string) => `帮我梳理「${name}」里的材料，列出最重要的三点，并注明来自哪个文件。`,
    dutyPrompt: (duty: string) => `${duty}。这次的材料或问题是：`,
    rememberPrompt: '记住：',
    summarize: '把材料整理成摘要',
    summarizePrompt: '帮我把下面的材料整理成一页摘要，先写结论，再列三条要点：',
    steps: '拆解下一步',
    stepsPrompt: '帮我把这件事拆成三个可以开始的步骤：',
    project: (name: string) => `梳理「${name}」的材料`,
    progress: (name: string) => `看看「${name}」的进展`,
    remember: '记住一件事',
    dispatchProject: (name: string) => `在「${name}」派一个代码会话`,
    dispatchProjectPrompt: (name: string) => `帮我在「${name}」里拆出第一步，并派出一个独立工作树代码会话来实现：`,
    dispatchAny: '派一个代码会话',
    dispatchAnyPrompt: '帮我选一个项目并派出一个独立工作树代码会话，先跟我确认目标和范围：',
    githubReview: '查看一个 PR 或 Issue',
    githubReviewPrompt: '帮我读取这个 GitHub PR 或 Issue，先给结论，再列出最需要处理的项：',
    webResearch: '联网调研一个问题',
    webResearchPrompt: '帮我联网调研下面这个主题，先给结论，再附关键依据和来源链接：',
    reach: {
      decide: { when: '要你拍板时', where: '出现在它主页的「需要你」；审批和提问还会进通知中心。' },
      schedule: { when: '到点自己开始时', where: '结果出现在主页的「最近完成与交回」，带着那个定时的名字。' },
      returned: { when: '派出的活做完时', where: '默认交回这个对话，也列在主页的「最近完成与交回」。' },
    } satisfies Record<ReachId, ReachCopy>,
    firstSteps: {
      connect: '连上飞书或别的聊天工具',
      schedule: '选好它什么时候自己开始',
      'first-task': '交给它第一件事',
    } satisfies Record<FirstStepId, string>,
    stepsTitle: ['上手第一步', '上手两步', '上手三步'],
  },
  {
    scheduleLast: (name: string) => `How did “${name}” go?`,
    scheduleNext: (name: string) => `What will “${name}” do?`,
    scheduleNew: 'Set up a weekday briefing',
    newSchedulePrompt: 'Prepare a briefing for me at 9 am every weekday. Focus on: ',
    scheduleLastPrompt: (name: string) => `How did “${name}” go last time? Where are the results?`,
    scheduleNextPrompt: (name: string) => `What will “${name}” do each time it runs?`,
    projectPrompt: (name: string) => `Summarize the materials in “${name}” in three key points and name the source file for each one.`,
    dutyPrompt: (duty: string) => `${duty}. Here is what I need this time: `,
    rememberPrompt: 'Remember: ',
    summarize: 'Summarize my notes',
    summarizePrompt: 'Turn the material below into a one-page summary. Start with the conclusion and list three key points: ',
    steps: 'Plan my next steps',
    stepsPrompt: 'Break this task down into three steps I can start today: ',
    project: (name: string) => `Summarize “${name}”`,
    progress: (name: string) => `Progress in “${name}”`,
    remember: 'Remember something',
    dispatchProject: (name: string) => `Start a code task in “${name}”`,
    dispatchProjectPrompt: (name: string) => `Break down the first step in “${name}” and dispatch an isolated worktree code task for: `,
    dispatchAny: 'Dispatch a code task',
    dispatchAnyPrompt: 'Pick a project with me, confirm the scope, and dispatch an isolated worktree code task for: ',
    githubReview: 'Check a PR or issue',
    githubReviewPrompt: 'Read this GitHub PR or issue, start with a verdict, and list the top priorities: ',
    webResearch: 'Research a topic online',
    webResearchPrompt: 'Search public sources on the topic below, start with the recommendation, and include primary links: ',
    reach: {
      decide: {
        when: 'When it needs your call',
        where: 'It shows under “Needs you” on its home. Approvals and questions also reach the notification center.',
      },
      schedule: {
        when: 'When it starts by itself',
        where: 'The result shows under “Recently completed” on its home, with the schedule’s name.',
      },
      returned: {
        when: 'When dispatched work is done',
        where: 'By default it returns to this chat, and it is listed under “Recently completed” on its home.',
      },
    },
    firstSteps: {
      connect: 'Connect Feishu or another chat tool',
      schedule: 'Choose when it starts by itself',
      'first-task': 'Give it its first task',
    },
    stepsTitle: ['One step to get going', 'Two steps to get going', 'Three steps to get going'],
  },
)

/**
 * What an Agent offers before anyone writes to it: three things to ask, each derived from what it can do here. Fixed text, no model call; a click fills the input and sends nothing.
 */
export interface OpeningAction {
  id: string
  label: string
  /** What goes into the input. */
  text: string
}

export interface OpeningInput {
  description: string | undefined
  /** The abilities its Harness really has here (`helperCandidates`): files, commands, memory, schedule… */
  abilities: readonly HelperAbility[]
  mode: TaskMode
  /** Its own schedules, in the Host's order. */
  schedules: ReadonlyArray<Pick<AutomationSummary, 'name' | 'lastRun' | 'enabled'>>
  /** Whether a schedule can be saved for it to run on its own. */
  canAutomate: boolean
  /** The name of its default project, when it has one; else it works in its own folder. */
  project: string | undefined
  /** A question about the saved project that changed last, when its chat can look up project sessions. */
  projectProgress?: { project: string; text: string } | undefined
  /** Explicit capabilities turned on for this Agent. */
  canDispatchCode?: boolean
  canUseGitHub?: boolean
  canSearchWeb?: boolean
  /** The first thing to ask of the template it was made from, while its duty line still names that template. */
  firstStep?: { label: string; text: string } | undefined
}

const clip = (text: string, limit: number) => {
  const points = [...text.replace(/\s+/gu, ' ').trim()]
  return points.length > limit ? `${points.slice(0, limit - 1).join('')}…` : points.join('')
}

/** Drafts the person can finish with their own material. Context-specific work comes before general examples. */
export function openingActions(input: OpeningInput): OpeningAction[] {
  const actions: OpeningAction[] = []
  const can = (ability: HelperAbility) => input.abilities.includes(ability)
  const latest = input.schedules.toSorted((a, b) => (b.lastRun?.at ?? '').localeCompare(a.lastRun?.at ?? ''))[0]
  if (latest) {
    const name = clip(latest.name, 16)
    actions.push(
      latest.lastRun
        ? { id: 'schedule-last', label: COPY.scheduleLast(name), text: COPY.scheduleLastPrompt(latest.name) }
        : { id: 'schedule-next', label: COPY.scheduleNext(name), text: COPY.scheduleNextPrompt(latest.name) },
    )
  }
  if (input.projectProgress)
    actions.push({ id: 'progress', label: COPY.progress(clip(input.projectProgress.project, 12)), text: input.projectProgress.text })
  if (input.firstStep) actions.push({ id: 'first-step', label: input.firstStep.label, text: input.firstStep.text })
  const duty = input.description
    ?.replace(/\s+/gu, ' ')
    .trim()
    .replace(/[。.！!？?]+$/u, '')
  if (input.canDispatchCode) {
    actions.push(
      input.project
        ? {
            id: 'dispatch-code',
            label: COPY.dispatchProject(clip(input.project, 12)),
            text: COPY.dispatchProjectPrompt(input.project),
          }
        : { id: 'dispatch-code', label: COPY.dispatchAny, text: COPY.dispatchAnyPrompt },
    )
  }
  if (input.canUseGitHub) actions.push({ id: 'github-read', label: COPY.githubReview, text: COPY.githubReviewPrompt })
  if (input.canSearchWeb) actions.push({ id: 'web-research', label: COPY.webResearch, text: COPY.webResearchPrompt })
  // A template's first step already is the example of its duty.
  if (!input.firstStep)
    actions.push(
      duty
        ? { id: 'duty', label: clip(duty, 18), text: COPY.dutyPrompt(duty) }
        : { id: 'summarize', label: COPY.summarize, text: COPY.summarizePrompt },
    )
  if (input.mode !== 'chat' && can('files') && input.project)
    actions.push({ id: 'folder', label: COPY.project(clip(input.project, 12)), text: COPY.projectPrompt(input.project) })
  if (!latest && can('schedule') && input.canAutomate)
    actions.push({ id: 'schedule-new', label: COPY.scheduleNew, text: COPY.newSchedulePrompt })
  actions.push({ id: 'remember', label: COPY.remember, text: COPY.rememberPrompt })
  actions.push({ id: 'steps', label: COPY.steps, text: COPY.stepsPrompt })
  return actions.slice(0, 3)
}

/** Fills the input: the action's text where it is empty, after what is there otherwise, never in its place. */
export function fillDraft(draft: string, text: string): string {
  if (!draft.trim()) return text
  if (draft.includes(text)) return draft
  return `${draft.replace(/\s+$/u, '')}\n${text}`
}

/** One way a new Agent reaches the person: when it happens, and where to look. */
export interface ReachRow {
  id: ReachId
  when: string
  where: string
}

/**
 * 它会这样来找你: where each kind of news from an Agent lands, in the names its home really uses. A row is left out for
 * what this Agent cannot do: no schedule row without schedules, no return row without Code dispatch.
 */
export function reachRows(input: { canAutomate: boolean; canDispatchCode: boolean }): ReachRow[] {
  const shown: Record<ReachId, boolean> = { decide: true, schedule: input.canAutomate, returned: input.canDispatchCode }
  return REACH_IDS.filter(id => shown[id]).map(id => ({ id, ...COPY.reach[id] }))
}

/** One thing to do with a new Agent. `done` is absent where the snapshot cannot tell, so that step is a plain way in. */
export interface FirstStep {
  id: FirstStepId
  label: string
  done?: boolean
}

export interface FirstStepsInput {
  /** This device can open the plugin market or the plugin settings. */
  canConnect: boolean
  /** A schedule can be saved for this Agent from this device. */
  canSchedule: boolean
  /** It has a schedule of its own. */
  scheduled: boolean
}

/**
 * The steps of a new Agent's first day, only the ones this device can take. They show while its chat is empty, so the
 * last one is never done here: the first message takes the opening away with the list.
 */
export function firstSteps(input: FirstStepsInput): FirstStep[] {
  const steps: FirstStep[] = []
  if (input.canConnect) steps.push({ id: 'connect', label: COPY.firstSteps.connect })
  if (input.canSchedule) steps.push({ id: 'schedule', label: COPY.firstSteps.schedule, done: input.scheduled })
  steps.push({ id: 'first-task', label: COPY.firstSteps['first-task'], done: false })
  return steps
}

/** 上手三步, or as many as there are. */
export const firstStepsTitle = (count: number): string => COPY.stepsTitle[Math.min(Math.max(count, 1), 3) - 1]!
