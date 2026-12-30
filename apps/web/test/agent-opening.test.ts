import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  colleagueGreeting,
  fillDraft,
  inOpeningDraft,
  firstSteps,
  firstStepsTitle,
  openingActions,
  openingChoices,
  reachRows,
  templateWelcome,
  type OpeningInput,
} from '../src/agents/opening.ts'
import { helperLine } from '../src/agents/AgentsSpaceList.tsx'
import { findAgentTemplate, templateOf } from '../src/agents/templates.ts'
import { currentLocale, setLocale } from '../src/core/i18n.ts'

const base: OpeningInput = {
  description: '查资料，写成一页摘要',
  abilities: [],
  mode: 'agent',
  schedules: [],
  canAutomate: false,
  project: undefined,
}

describe('an Agent speaks first', () => {
  it('opens with tasks and keeps explicit memory available in More suggestions when the Host can learn', () => {
    const { first, rest } = openingChoices(openingActions({ ...base, autoMemory: true }), undefined, [])
    expect(first.map(item => item.id)).toEqual(['duty', 'steps', 'compare'])
    expect(rest).toMatchObject([{ id: 'remember', text: '记住：' }])
    const busy = openingActions({ ...base, autoMemory: true, canDispatchCode: true, canSearchWeb: true, canUseGitHub: true })
    const choices = openingChoices(busy, undefined, [])
    expect(choices.first.map(item => item.id)).not.toContain('remember')
    expect(choices.rest.map(item => item.id)).toContain('remember')
  })
  it('offers three things it can really do, the most specific first', () => {
    const builtin = openingActions({
      ...base,
      abilities: ['files', 'mcp', 'ask', 'memory', 'schedule'],
      schedules: [{ name: '晨报', enabled: true, lastRun: { at: '2026-11-17T09:00:00.000Z', state: 'completed', trigger: 'schedule' } }],
      canAutomate: true,
    })
    expect(builtin.map(action => action.id)).toEqual(['schedule-last', 'duty', 'remember'])
    expect(builtin[0]).toMatchObject({ label: '「晨报」上次怎么样', text: '「晨报」上次运行得怎么样？结果在哪？' })
    // No schedule yet, but it can keep one: it offers to.
    expect(openingActions({ ...base, abilities: ['files', 'schedule'], canAutomate: true }).map(action => action.id)).toEqual([
      'duty',
      'schedule-new',
      'remember',
    ])
    // It cannot run on its own: no schedule offered.
    expect(
      openingActions({ ...base, description: '', abilities: ['files', 'commands', 'schedule'], canAutomate: false }).map(
        action => action.id,
      ),
    ).toEqual(['summarize', 'remember', 'steps'])
  })

  it('never promises what its Harness cannot do: a chat-only Agent has no folder or command', () => {
    const chat = openingActions({ ...base, mode: 'chat', abilities: ['files', 'commands'] })
    expect(chat.map(action => action.id)).toEqual(['duty', 'remember', 'steps'])
    expect(chat[0]).toMatchObject({ label: '查资料，写成一页摘要', text: '查资料，写成一页摘要。这次的材料或问题是：' })
    // A Harness with no card at all and no description: only what works everywhere.
    expect(openingActions({ ...base, description: undefined }).map(action => action.id)).toEqual(['summarize', 'remember', 'steps'])
    expect(openingActions({ ...base, abilities: ['files'], project: 'latch' })[1]).toMatchObject({
      id: 'folder',
      label: '梳理「latch」的材料',
    })
  })

  it('reserves the first three slots for the role and related enabled tools without losing other examples', () => {
    const full = { ...base, canSearchWeb: true, canUseGitHub: true, canDispatchCode: true, abilities: ['files'] as const, project: 'Notes' }
    for (const description of [base.description, 'Research assistant']) {
      const { first, rest } = openingChoices(openingActions({ ...full, description }), undefined, [])
      expect(first.map(item => item.id)).toEqual(['duty', 'web-research', 'folder'])
      expect(rest.map(item => item.id)).toEqual(['dispatch-code', 'github-read'])
    }
    const noFiles = openingChoices(openingActions({ ...full, abilities: [] }), undefined, [])
    expect(noFiles.first.map(item => item.id)).toEqual(['duty', 'web-research', 'compare'])
    expect(noFiles.first[2]?.text).toContain('我贴出的材料')
    const reviewer = openingActions({ ...full, description: '代码评审搭档' })
    expect(reviewer[0]).toMatchObject({ id: 'duty', label: '帮我审阅一段代码或方案' })
    expect(reviewer[1]?.id).toBe('github-read')
    const limited = openingActions({ ...full, mode: 'chat', canSearchWeb: false, canDispatchCode: false, canUseGitHub: false })
    expect(limited.map(item => item.id)).toEqual(['duty', 'remember', 'steps'])
  })

  it('avoids claiming a paused schedule will run, and can still explain its previous run', () => {
    const input = { ...base, abilities: ['schedule'] as const, canAutomate: true }
    const paused = { name: '周报', enabled: false }
    expect(openingActions({ ...input, schedules: [paused] }).map(item => item.id)).toEqual(['duty', 'remember', 'steps'])
    expect(openingActions({ ...input, schedules: [paused, { name: '晨报', enabled: true }] })[0]?.label).toBe('「晨报」要做什么')
    expect(
      openingActions({
        ...input,
        schedules: [{ ...paused, lastRun: { at: '2026-11-17T09:00:00.000Z', state: 'completed', trigger: 'schedule' } }],
      })[0]?.id,
    ).toBe('schedule-last')
  })

  it('keeps contextual drafts in reach without duplicating the task list', () => {
    const tasks = openingActions(base)
    const room = { id: 'room:one', label: '看看群里讨论', text: '回顾群聊' }
    const presets = [
      { id: 'preset:one', label: '评审', text: '组织评审' },
      { id: 'preset:two', label: '调研', text: '调研' },
    ]
    expect(openingChoices(tasks, undefined, [])).toEqual({ first: tasks, rest: [] })
    const { first, rest } = openingChoices(tasks, room, presets)
    expect(first.map(item => item.id)).toEqual(['room:one', 'duty', 'preset:one'])
    expect(rest.map(item => item.id)).toEqual(['remember', 'steps', 'preset:two'])
    const withSetup = openingChoices(tasks, room, presets, 2)
    expect(withSetup.first.map(item => item.id)).toEqual(['room:one', 'duty'])
    expect(withSetup.rest).toEqual([...tasks.slice(1), ...presets])
    expect(fillDraft('已有草稿', first[0]!.text)).toBe('已有草稿\n回顾群聊')
  })

  it('avoids repeating a verbatim starter in the introduction, preserving custom role and voice copy', () => {
    const tasks = openingActions(base)
    expect(colleagueGreeting('小林', base.description, tasks)).toBe('我是 小林。想从哪件事开始？')
    expect(colleagueGreeting('小林', base.description, tasks.slice(1))).toContain(base.description)
    expect(colleagueGreeting('小林', '代码评审搭档', tasks)).toBe('我是 小林，你的代码评审搭档。')
  })

  it('keeps a suggested draft marked once even after adding a second suggestion or editing its ending', () => {
    const example = 'Remember: '
    const combined = fillDraft(fillDraft('', example), 'Plan the next step')
    expect(inOpeningDraft(combined, example)).toBe(true)
    expect(fillDraft(combined, example)).toBe(combined)
    expect(inOpeningDraft('Plan the next step', example)).toBe(false)
    expect(inOpeningDraft('', '')).toBe(false)
  })

  it('fills an English draft when the visible suggestion is in English', () => {
    const previous = currentLocale()
    try {
      setLocale('en')
      const [summary] = openingActions({ ...base, description: undefined })
      expect(summary?.label).toBe('Summarize my notes')
      expect(summary?.text).toMatch(/^Turn the material below into a one-page summary/u)
    } finally {
      setLocale(previous)
    }
  })

  it('leads with a project’s progress where its chat can look one up, a kept 通用 no differently', () => {
    const agent = { ...base, description: undefined, abilities: ['files', 'memory', 'schedule'] as const }
    const progress = { project: 'latch', text: '请回顾项目「latch」…' }
    expect(openingActions({ ...agent, canAutomate: true, projectProgress: progress })).toEqual([
      { id: 'progress', label: '看看「latch」的进展', text: progress.text },
      expect.objectContaining({ id: 'summarize' }),
      expect.objectContaining({ id: 'schedule-new' }),
    ])
  })

  it('fills the input without replacing what is written, and sends nothing', () => {
    expect(fillDraft('', '记住：')).toBe('记住：')
    expect(fillDraft('先写了一半  ', '记住：')).toBe('先写了一半\n记住：')
    expect(fillDraft('记住：', '记住：')).toBe('记住：')
  })
})

describe('a new Agent’s first day', () => {
  const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
  const ids = (input: OpeningInput) => openingActions(input).map(action => action.id)

  it('leads with the first step of the template it was made from, and still only fills the input', () => {
    const template = findAgentTemplate('pr-review')!
    expect(templateWelcome(template.id)).toMatchObject({ question: '这次要审哪个 PR？', hint: expect.stringContaining('把改动贴给我') })
    const id = (agent: Parameters<typeof templateOf>[0]) => templateOf(agent)?.id
    // The Host kept which template it was: no edit of 「它是谁、做什么」 loses it.
    for (const description of [template.description, '', `${template.description}，再加一句`, findAgentTemplate('research')!.description])
      expect(id({ templateId: 'pr-review', description })).toBe('pr-review')
    // An Agent made before that, or by an older Host, is matched by the unedited text, with today's words or the earlier ones.
    expect(id({ description: template.description })).toBe('pr-review')
    expect(id({ description: `  ${template.description} ` })).toBe('pr-review')
    for (const [earlier, name] of [
      ['统筹项目进展、拆解需求、派发独立工作树代码会话并整理交付草稿', 'chief'],
      ['审阅仓库 PR、跟踪评审意见与失败检查，并按需派发修复任务', 'pr-review'],
      ['看哪些依赖该升级，读上游更新说明评估风险，小步派出代码会话去升', 'deps-upgrade'],
    ] as const)
      expect(id({ description: earlier })).toBe(name)
    for (const description of ['', '查资料，写成一页摘要', `${template.description}，再加一句`]) expect(id({ description })).toBeUndefined()
    // A template this version does not have falls back to the text too, and never throws.
    expect(id({ templateId: 'retired-role', description: '' })).toBeUndefined()
    expect(id({ templateId: 'retired-role', description: template.description })).toBe('pr-review')

    const firstStep = { label: template.firstStepLabel, text: template.firstStepPrompt }
    const made = { ...base, description: template.description, firstStep }
    const actions = openingActions({ ...made, canDispatchCode: true, canUseGitHub: true })
    expect(actions.map(action => action.id)).toEqual(['first-step', 'github-read', 'dispatch-code'])
    expect(actions[0]).toEqual({
      id: 'first-step',
      label: '审阅一个 PR 并列出高优先级问题',
      text: '帮我审阅这个 PR，先给结论，再按优先级列出必须修的问题和可延后的建议：',
    })
    // It stands for the duty line, which is not offered a second time.
    expect(ids(made)).toEqual(['first-step', 'remember', 'steps'])
    // What the Agent already has going still comes first.
    expect(ids({ ...made, schedules: [{ name: '晨报', enabled: true }] })).toEqual(['schedule-next', 'first-step', 'remember'])
    // Without a template the three are what they were.
    expect(ids(base)).toEqual(['duty', 'remember', 'steps'])

    // An example is text for the input: it joins what is written and sends nothing.
    expect(fillDraft('', actions[0]!.text)).toBe(template.firstStepPrompt)
    expect(fillDraft('先写了一半', actions[0]!.text)).toBe(`先写了一半\n${template.firstStepPrompt}`)
  })

  it('matches the text of a template in the language on screen only', () => {
    const zh = findAgentTemplate('research')!.description
    const previous = currentLocale()
    try {
      setLocale('en')
      expect(templateOf({ description: zh })).toBeUndefined()
      // A stored template reads in the language on screen, whatever language the text was written in.
      expect(templateOf({ templateId: 'research', description: zh })?.firstStepLabel).toBe('Research a topic with trade-offs')
      const template = templateOf({ description: findAgentTemplate('research')!.description })
      expect(template?.firstStepLabel).toBe('Research a topic with trade-offs')
      expect(templateWelcome('research').question).toBe('What would you like to find out?')
    } finally {
      setLocale(previous)
    }
  })

  it('says where its news lands, in the names its home and the notification centre really use', () => {
    expect(reachRows({ canAutomate: true, canDispatchCode: true })).toEqual([
      { id: 'decide', when: '需要你时', where: '出现在它主页的「需要你」；审批和提问还会进通知中心。' },
      { id: 'schedule', when: '按时间自动开始时', where: '结果出现在主页的「最近完成」，带着那个定时的名字。' },
      { id: 'returned', when: '派的活做完时', where: '默认交回这个对话，也列在主页的「最近完成」。' },
    ])
    // No row for what this Agent cannot do.
    expect(reachRows({ canAutomate: false, canDispatchCode: false }).map(row => row.id)).toEqual(['decide'])
    expect(reachRows({ canAutomate: true, canDispatchCode: false }).map(row => row.id)).toEqual(['decide', 'schedule'])
    expect(reachRows({ canAutomate: false, canDispatchCode: true }).map(row => row.id)).toEqual(['decide', 'returned'])

    const home = source('agents/AgentWorkbench.tsx')
    const centre = source('shell/NotificationCenter.tsx')
    const lanes = (quoted: RegExp) =>
      reachRows({ canAutomate: true, canDispatchCode: true }).flatMap(row => [...row.where.matchAll(quoted)].map(match => match[1]))
    expect(lanes(/「([^」]+)」/gu)).toEqual(['需要你', '最近完成', '最近完成'])
    for (const lane of ['需要你', '最近完成']) expect(home).toContain(`'${lane}'`)
    expect(centre).toContain("notifications: '通知中心'")
    const previous = currentLocale()
    try {
      setLocale('en')
      expect(lanes(/“([^”]+)”/gu)).toEqual(['Needs you', 'Recently completed', 'Recently completed'])
      for (const lane of ['Needs you', 'Recently completed']) expect(home).toContain(`'${lane}'`)
      expect(reachRows({ canAutomate: false, canDispatchCode: false })[0]?.where).toContain('notification center')
      expect(centre).toContain("notifications: 'Notification center'")
    } finally {
      setLocale(previous)
    }
  })

  it('lists the steps this device can take, each done only where the snapshot says so', () => {
    expect(firstSteps({ canConnect: true, canSchedule: true, scheduled: false })).toEqual([
      // Whether a chat tool is connected is not in the snapshot: a way in, with no state.
      { id: 'connect', label: '连上飞书或别的聊天工具' },
      { id: 'schedule', label: '选好它什么时候自动开始', done: false },
      { id: 'first-task', label: '交给它第一件事', done: false },
    ])
    const scheduled = firstSteps({ canConnect: true, canSchedule: true, scheduled: true })
    expect(scheduled.map(step => step.done)).toEqual([undefined, true, false])
    expect(scheduled[0]).not.toHaveProperty('done')
    // A device that can reach neither place keeps the one step every Agent has.
    expect(firstSteps({ canConnect: false, canSchedule: false, scheduled: true })).toEqual([
      { id: 'first-task', label: '交给它第一件事', done: false },
    ])
    expect([1, 2, 3].map(count => firstStepsTitle(count))).toEqual(['上手第一步', '上手两步', '上手三步'])
  })
})

describe('a helper on a page of its own', () => {
  const row = { state: 'idle' as const, unavailable: undefined, topics: [], duty: '查资料' }
  it('says what it is doing, else what it last did, else its role', () => {
    expect(helperLine({ ...row, state: 'running', word: { words: '在看文件', tone: 'running' } }, false)).toBe('在看文件')
    expect(helperLine({ ...row, state: 'waiting' }, true)).toBe('上次状态：需要你')
    expect(helperLine({ ...row, topics: [{ title: '比较三家汇率接口' }] as never }, false)).toBe('比较三家汇率接口')
    expect(helperLine(row, false)).toBe('查资料')
    expect(helperLine({ ...row, duty: '' }, false)).toBe('还没聊过')
    expect(helperLine({ ...row, unavailable: 'Harness 没准备好' }, false)).toBe('现在不能开始')
  })
})
