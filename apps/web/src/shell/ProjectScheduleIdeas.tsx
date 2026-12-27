import { Button } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { scheduleWords } from '../agents/model.ts'
import { scheduleOf, type ScheduleDraft } from '../agents/scheduleModel.ts'

const COPY = defineCopy(
  {
    ideas: '从示例开始',
    hint: '只填入名称、时间和输入。保存后才会生效。',
    reset: '撤回示例',
    morning: '变更晨报',
    checks: '回归检查',
    handoff: '每周交接',
    morningText:
      '只读查看本项目自上个工作日以来的本地提交和当前改动。按模块列出影响、待确认事项和对应文件。把已核实的结果和待验证的判断分开。不要改文件、执行项目脚本或对外发送。',
    checksText:
      '只读查看本项目当前改动和相关测试文件。按风险列出可能遗漏的回归场景、复现条件和预期结果，附文件路径。无法核实时注明原因。不要改文件、执行项目脚本或对外发送。',
    handoffText:
      '只读查看本项目近七天的本地提交和未提交改动。为下一位接手者列出已完成的内容、未解决的问题、相关文件和建议的第一步。没有依据的状态标为待确认。不要改文件、执行项目脚本或对外发送。',
    scope: '每次在项目里开独立会话，不会自动读取其他会话。示例里的只读要求不会改变 Agent 的实际权限。',
    clock: '电脑时间',
    manual: '保存为关闭，需手动运行',
  },
  {
    ideas: 'Start with an example',
    hint: 'Fills in the name, timing and prompt. Save to apply.',
    reset: 'Undo example',
    morning: 'Morning update',
    checks: 'Regression check',
    handoff: 'Weekly handoff',
    morningText:
      'Read the local commits since the previous workday and current changes in this project. Group impacts, open questions and file paths by module. Separate verified results from assumptions. Do not edit files, run project scripts or send anything externally.',
    checksText:
      'Read current project changes and related tests. List potential regressions by risk, with reproduction conditions, expected results and file paths. Explain any verification gaps. Do not edit files, run project scripts or send anything externally.',
    handoffText:
      'Review the last seven days of local commits and uncommitted project changes. List completed work, open questions, relevant files and the next step for a teammate. Flag anything unverified. Do not edit files, run project scripts or send anything externally.',
    scope:
      'Each run starts a separate project session without automatically reading other sessions. Read-only instructions in examples do not change agent permissions.',
    clock: 'Computer time',
    manual: 'Saved off. Run manually.',
  },
)
type Idea = 'morning' | 'checks' | 'handoff'
const ideas: Idea[] = ['morning', 'checks', 'handoff']

function fields(idea: Idea) {
  return {
    name: COPY[idea],
    prompt: idea === 'morning' ? COPY.morningText : idea === 'checks' ? COPY.checksText : COPY.handoffText,
    kind: idea === 'handoff' ? ('weekly' as const) : ('weekdays' as const),
    day: idea === 'handoff' ? 5 : 1,
    time: idea === 'morning' ? '09:00' : idea === 'checks' ? '16:00' : '17:00',
  }
}
function sameInput(a: ScheduleDraft, b: ScheduleDraft) {
  return a.name === b.name && a.prompt === b.prompt && a.time === b.time && a.kind === b.kind && a.day === b.day && a.hours === b.hours
}

/** No project memory, active chat, subscription or permission is imported by an example. */
export function projectScheduleIdea(base: ScheduleDraft, draft: ScheduleDraft, idea: Idea | 'reset') {
  if (!base.location || base.location === 'default' || draft.location !== base.location || base.name || base.prompt) return undefined
  if (idea === 'reset') {
    if (!ideas.some(key => sameInput({ ...base, ...fields(key) }, draft))) return undefined
    return { ...base, notify: draft.notify, quietWhenIdle: draft.quietWhenIdle }
  }
  if (!sameInput(base, draft)) return undefined
  return { ...draft, ...fields(idea) }
}

export function ProjectScheduleIdeas({
  base,
  draft,
  locked,
  apply,
}: {
  base: ScheduleDraft
  draft: ScheduleDraft
  locked: boolean
  apply: (draft: ScheduleDraft) => void
}) {
  const undo = projectScheduleIdea(base, draft, 'reset')
  if (undo)
    return (
      <div className="pj-idea-summary">
        <span>{COPY.scope}</span>
        <Button size="sm" variant="ghost" disabled={locked} onClick={() => apply(undo)}>
          {COPY.reset}
        </Button>
      </div>
    )
  if (!projectScheduleIdea(base, draft, 'morning')) return null
  return (
    <div className="pj-routine-ideas" role="group" aria-label={COPY.ideas}>
      <span>{COPY.hint}</span>
      <div>
        {ideas.map(idea => {
          const value = projectScheduleIdea(base, draft, idea)!
          return (
            <Button
              size="sm"
              variant="outline"
              key={idea}
              disabled={locked}
              title={scheduleWords(scheduleOf(value))}
              onClick={() => apply(value)}>
              {value.name}
            </Button>
          )
        })}
      </div>
    </div>
  )
}

export function ProjectScheduleSummary({
  draft,
  manual,
  timezone,
}: {
  draft: ScheduleDraft
  manual: boolean
  timezone: string | undefined
}) {
  if (!draft.prompt.trim() || !draft.name.trim()) return null
  return (
    <p className="pj-routine-summary" role="status">
      {manual ? COPY.manual : [scheduleWords(scheduleOf(draft)), timezone ?? COPY.clock].join(' · ')}
    </p>
  )
}
