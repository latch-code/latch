import type { AutomationSummary, CustomAgentSummary, HelperAbility, PersonalAgentChat, TaskMode } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import type { AgentTemplate } from './templates.ts'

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
    reviewCode: '帮我审阅一段代码或方案',
    reviewCodePrompt: '帮我审阅下面这段代码或技术方案，先给结论，再列出高风险边界与修改建议：',
    consultRole: '把待分析的问题交给我',
    consultRolePrompt: (role: string) => `请作为${role}帮我分析下面的问题，先给结论与关键依据：`,
    welcome: {
      chief: { question: '想先推进哪个项目？', hint: '说说目标和难点，我帮你排出优先顺序。' },
      'pr-review': { question: '这次要审哪个 PR？', hint: '把改动贴给我，我会先指出影响合并的问题，再列改进建议。' },
      'ci-watch': { question: '哪一步检查没通过？', hint: '贴一段失败日志，我帮你定位出错的位置，给出验证办法。' },
      standup: { question: '今天想重点看什么？', hint: '把最近的进展发给我，我来整理待办和需要你决定的事。' },
      research: { question: '你想弄清哪个问题？', hint: '告诉我有哪些备选方案、最看重什么，我帮你比较利弊。' },
      'issue-triage': { question: '有哪些新 Issue 要看？', hint: '贴几条过来，我帮你归类、排优先级，标出还缺的信息。' },
      'release-follow': { question: '准备发布哪个版本？', hint: '把发布清单发给我，我会标出还没完成的检查和风险。' },
      'deps-upgrade': { question: '想先检查哪些依赖？', hint: '把依赖清单和当前版本发给我，我来梳理升级顺序和兼容风险。' },
      'oncall-handoff': { question: '这班还有哪些事没处理完？', hint: '把值班记录发给我，我来整理当前影响和下一班要跟进的事。' },
    } satisfies Record<AgentTemplate['id'], { question: string; hint: string }>,
    greetChoice: (name: string) => `我是 ${name}。想从哪件事开始？`,
    greetEmpty: (name: string) => `我是 ${name}，随时可以把接下来要推进的事交给我。`,
    greetRole: (name: string, role: string) => `我是 ${name}，你的${role}。`,
    greetClause: (name: string, clause: string) => `我是 ${name}，${clause}。`,
    greetWork: (name: string, area: string) => `我是 ${name}，负责${area}。`,
    greetAction: (name: string, action: string) => `我是 ${name}，主要帮你${action}。`,
    rememberPrompt: '记住：',
    compare: '对比几份材料',
    comparePrompt: '请对比我贴出的材料，列出一致和冲突的结论，分别标明出处。材料如下：',
    summarize: '把材料整理成摘要',
    summarizePrompt: '帮我把下面的材料整理成一页摘要，先写结论，再列三条要点：',
    steps: '拆解下一步',
    stepsPrompt: '帮我把这件事拆成三个可以开始的步骤：',
    project: (name: string) => `梳理「${name}」的材料`,
    progress: (name: string) => `看看「${name}」的进展`,
    remember: '记住一件事',
    dispatchProject: (name: string) => `在「${name}」派一个任务`,
    dispatchProjectPrompt: (name: string) => `帮我在「${name}」里拆出第一步，然后派活，在独立工作树里实现：`,
    dispatchAny: '派一个代码任务',
    dispatchAnyPrompt: '帮我选一个项目派活，在独立工作树里做，先跟我确认目标和范围：',
    githubReview: '查看一个 PR 或 Issue',
    githubReviewPrompt: '帮我读取这个 GitHub PR 或 Issue，先给结论，再列出最需要处理的项：',
    webResearch: '联网调研一个问题',
    webResearchPrompt: '帮我联网调研下面这个主题，先给结论，再附关键依据和来源链接：',
    reach: {
      decide: { when: '需要你时', where: '出现在它主页的「需要你」；审批和提问还会进通知中心。' },
      schedule: { when: '按时间自动开始时', where: '结果出现在主页的「最近完成」，带着那个定时的名字。' },
      returned: { when: '派的活做完时', where: '默认交回这个对话，也列在主页的「最近完成」。' },
    } satisfies Record<ReachId, ReachCopy>,
    firstSteps: {
      connect: '连上飞书或别的聊天工具',
      schedule: '选好它什么时候自动开始',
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
    reviewCode: 'Review a piece of code or plan',
    reviewCodePrompt:
      'Review the code or technical plan below—start with the verdict, then list high-risk edge cases and suggested fixes: ',
    consultRole: 'Hand over an open problem',
    consultRolePrompt: (role: string) => `As my ${role}, analyze the problem below—lead with your conclusion and key evidence: `,
    welcome: {
      chief: { question: 'Which project comes first?', hint: 'Tell me your goal and what’s in the way. I’ll suggest three priorities.' },
      'pr-review': { question: 'Which PR should we review?', hint: 'Paste the changes and I’ll separate blockers from suggestions.' },
      'ci-watch': {
        question: 'Which check failed?',
        hint: 'Paste the relevant log lines. I’ll help locate the failure and suggest a way to verify it.',
      },
      standup: {
        question: 'What should today’s briefing cover?',
        hint: 'Send me your updates and I’ll pull out next steps and decisions.',
      },
      research: {
        question: 'What would you like to find out?',
        hint: 'Tell me your options and what matters most. I’ll compare the trade-offs.',
      },
      'issue-triage': {
        question: 'Which issues need triage?',
        hint: 'Paste a few issues and I’ll group them by priority and flag missing details.',
      },
      'release-follow': {
        question: 'Which version are you shipping?',
        hint: 'Share your release checklist and I’ll flag outstanding checks and risks.',
      },
      'deps-upgrade': {
        question: 'Which dependencies should we look at?',
        hint: 'Send the list and current versions. I’ll suggest an upgrade order and flag compatibility risks.',
      },
      'oncall-handoff': {
        question: 'What’s still open at the end of your shift?',
        hint: 'Share your notes and I’ll summarize impact and next steps for the next shift.',
      },
    },
    greetChoice: (name: string) => `I’m ${name}. What should we start with?`,
    greetEmpty: (name: string) => `I’m ${name}—hand over whatever you want to move forward next.`,
    greetRole: (name: string, role: string) => `I’m ${name}, your ${role}.`,
    greetClause: (name: string, clause: string) => `I’m ${name}—${clause}.`,
    greetWork: (name: string, area: string) => `I’m ${name}. I handle ${area}.`,
    greetAction: (name: string, action: string) => `I’m ${name}—here to help you ${action}.`,
    rememberPrompt: 'Remember: ',
    compare: 'Compare sources',
    comparePrompt: 'Compare the material I paste here. Show where the sources agree or conflict, with references for each claim: ',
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
  autoMemory?: boolean
  /** The abilities its Harness really has here (`helperCandidates`): files, commands, memory, schedule… */
  abilities: readonly HelperAbility[]
  mode: TaskMode
  /** Its own schedules, in the Host's order. */
  schedules: ReadonlyArray<Pick<AutomationSummary, 'name' | 'lastRun' | 'enabled' | 'pause'>>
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
  /** The first thing to ask of the template it was made from. */
  firstStep?: { label: string; text: string } | undefined
}

export const templateWelcome = (id: AgentTemplate['id']) => COPY.welcome[id]

const clip = (text: string, limit: number) => {
  const points = [...text.replace(/\s+/gu, ' ').trim()]
  return points.length > limit ? `${points.slice(0, limit - 1).join('')}…` : points.join('')
}

const ROLE_NOUN_RE =
  /(?:搭档|助手|顾问|专家|专员|工程师|架构师|设计师|评审员|审查员|管家|秘书|成员|负责人|Reviewer|Architect|Partner|Assistant|Advisor|Engineer|Specialist)$/iu
const REVIEW_ROLE_RE = /(?:评审|审阅|审查|\breview(?:er|ing)?\b)/iu
const RESEARCH_ROLE_RE = /(?:资料|调研|研究|检索|摘要|文献|\b(?:research(?:er)?|survey|summari[sz]e|sources?)\b)/iu
const LEADING_CLAUSE_RE = /^(?:专注|负责|主要负责|专门负责|擅长|主攻|聚焦)/u
const EN_ROLE_PREFIX_RE = /^(?:a|an|the|your)\s+/iu

/**
 * Formats a grammatically natural first-person colleague introduction regardless of whether the user filled 「它是谁、做什么」
 * with a role noun ("代码与算法评审搭档"), a descriptive clause ("专注并发边界审查"), or a task verb ("查资料，写成一页摘要").
 */
export function colleagueGreeting(name: string, rawDuty: string | undefined, offers: readonly OpeningAction[] = []): string {
  const duty = rawDuty
    ?.replace(/\s+/gu, ' ')
    .trim()
    .replace(/[。.！!？?]+$/u, '')
  if (!duty) return COPY.greetEmpty(name)
  if (offers.some(action => action.id === 'duty' && action.label === duty)) return COPY.greetChoice(name)
  const isLatin = /^[A-Za-z]/u.test(duty)
  if (ROLE_NOUN_RE.test(duty)) {
    const cleanRole = isLatin ? duty.replace(EN_ROLE_PREFIX_RE, '') : duty.replace(/^你的\s*/u, '')
    return COPY.greetRole(name, cleanRole)
  }
  if (!isLatin && LEADING_CLAUSE_RE.test(duty)) {
    return COPY.greetClause(name, duty)
  }
  if (isLatin) {
    const lowered = /^[A-Z][a-z]/u.test(duty) ? `${duty.charAt(0).toLowerCase()}${duty.slice(1)}` : duty
    return COPY.greetAction(name, lowered)
  }
  if (/^[\p{L}\d ·、]+(?:评审|审查|验收|调研|测试|分析)$/u.test(duty) && !/^(?:帮你|协助你|替你)/u.test(duty))
    return COPY.greetWork(name, duty)
  return COPY.greetAction(name, duty.replace(/^(?:帮你|协助你|替你)\s*/u, ''))
}

/** Drafts the person can finish with their own material. Context-specific work comes before general examples. */
export function openingActions(input: OpeningInput): OpeningAction[] {
  const actions: OpeningAction[] = []
  const can = (ability: HelperAbility) => input.abilities.includes(ability)
  const latest = input.schedules
    .filter(schedule => (schedule.enabled && !schedule.pause) || schedule.lastRun)
    .toSorted((a, b) => (b.lastRun?.at ?? '').localeCompare(a.lastRun?.at ?? ''))[0]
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
  // A duty is explicit intent. Enabled tools describe possibilities, not the reason this Agent was created.
  const research = RESEARCH_ROLE_RE.test(duty ?? '')
  const review = REVIEW_ROLE_RE.test(duty ?? '')
  if (!input.firstStep && duty)
    actions.push(
      !ROLE_NOUN_RE.test(duty)
        ? { id: 'duty', label: clip(duty, 18), text: COPY.dutyPrompt(duty) }
        : review
          ? { id: 'duty', label: COPY.reviewCode, text: COPY.reviewCodePrompt }
          : { id: 'duty', label: COPY.consultRole, text: COPY.consultRolePrompt(duty) },
    )
  const tools: OpeningAction[] = []
  if (input.canDispatchCode) {
    tools.push(
      input.project
        ? {
            id: 'dispatch-code',
            label: COPY.dispatchProject(clip(input.project, 12)),
            text: COPY.dispatchProjectPrompt(input.project),
          }
        : { id: 'dispatch-code', label: COPY.dispatchAny, text: COPY.dispatchAnyPrompt },
    )
  }
  if (input.canUseGitHub) tools.push({ id: 'github-read', label: COPY.githubReview, text: COPY.githubReviewPrompt })
  if (input.canSearchWeb) tools.push({ id: 'web-research', label: COPY.webResearch, text: COPY.webResearchPrompt })
  if (!input.firstStep && !duty) tools.push({ id: 'summarize', label: COPY.summarize, text: COPY.summarizePrompt })
  if (input.mode !== 'chat' && can('files') && input.project)
    tools.push({ id: 'folder', label: COPY.project(clip(input.project, 12)), text: COPY.projectPrompt(input.project) })
  const preferred = review ? ['github-read'] : research ? ['web-research', 'folder'] : []
  for (const id of preferred) {
    const tool = tools.find(item => item.id === id)
    if (tool) actions.push(tool)
  }
  if (research && !review && actions.length < 3 && (input.canSearchWeb || input.canDispatchCode || input.canUseGitHub))
    actions.push({ id: 'compare', label: COPY.compare, text: COPY.comparePrompt })
  actions.push(...tools.filter(tool => !preferred.includes(tool.id)))
  // Keep displaced capabilities reachable in the disclosure. Generic fillers only fill vacant slots.
  const count = Math.max(3, actions.length)
  if (!input.schedules.length && can('schedule') && input.canAutomate)
    actions.push({ id: 'schedule-new', label: COPY.scheduleNew, text: COPY.newSchedulePrompt })
  const remember = { id: 'remember', label: COPY.remember, text: COPY.rememberPrompt }
  const steps = { id: 'steps', label: COPY.steps, text: COPY.stepsPrompt }
  if (input.autoMemory) {
    // Keep explicit memory within reach under More suggestions, after the examples of actual work.
    if (actions.length < count) actions.push(steps)
    if (actions.length < count) actions.push({ id: 'compare', label: COPY.compare, text: COPY.comparePrompt })
    return [...actions.slice(0, count), remember]
  }
  actions.push(remember, steps)
  return actions.slice(0, count)
}

/**
 * Keep three common tasks in sight. A room and a team preset take the place of generic examples.
 * Extra examples stay reachable in the disclosure, without offering the same action twice.
 */
export function openingChoices(
  tasks: readonly OpeningAction[],
  room: OpeningAction | undefined,
  presets: readonly OpeningAction[],
  limit = 3,
) {
  const all = [...(room ? [room] : []), ...tasks, ...presets]
  const firstPreset = limit > (room && tasks.length ? 2 : 1) ? presets[0] : undefined
  const first = all.slice(0, firstPreset ? limit - 1 : limit)
  if (firstPreset && !first.includes(firstPreset)) first.push(firstPreset)
  const rest = all.filter(action => !first.includes(action))
  return { first, rest }
}

/** Appending another example removes trailing whitespace from the previous one. */
export function inOpeningDraft(draft: string, text: string): boolean {
  const example = text.trimEnd()
  return !!example && draft.includes(example)
}

/** Fills the input: the action's text where it is empty, after what is there otherwise, never in its place. */
export function fillDraft(draft: string, text: string): string {
  if (!draft.trim()) return text
  if (inOpeningDraft(draft, text)) return draft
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

/**
 * Whether nobody has talked with this Agent yet, as far as the snapshot tells: no chat, now or before, and no session of
 * its own. The 上手 steps then stand in the open; for anyone coming back they stay in the disclosure.
 */
export function neverSpokenTo(
  agent: Pick<CustomAgentSummary, 'sessionCount' | 'hasSkillUses'> | undefined,
  chat: PersonalAgentChat | undefined,
): boolean {
  return !!agent && chat?.state === 'empty' && !chat.history?.length && !agent.sessionCount && !agent.hasSkillUses
}

/** 上手三步, or as many as there are. */
export const firstStepsTitle = (count: number): string => COPY.stepsTitle[Math.min(Math.max(count, 1), 3) - 1]!
