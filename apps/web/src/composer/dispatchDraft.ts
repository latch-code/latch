import type { Line, Text } from '@codemirror/state'
import { TEAM_LIMITS, TEAM_PRESET_ID } from '@latch-code/protocol'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import type { Locale } from '../core/i18n.ts'

interface Target {
  id: string
  name: string
}

export interface DispatchDraft {
  locale: Locale
  project: Target
  preset?: Target
  goal: string
  acceptance: string
}

export interface DispatchBlock {
  from: number
  to: number
  draft: DispatchDraft
}

const templates = {
  'zh-CN': {
    task: (project: string) => `请在项目 ${project} 派出一个代码会话。`,
    team: (project: string, preset: string) => `请在项目 ${project} 按团队编制 ${preset} 派发任务，保留全部角色和前置依赖。`,
    goal: '任务目标',
    criteria: '验收要求',
    verify: '请先核对所选项目和执行方式，如有不符请先问我。完成后汇总结果和证据，等我确认交付。',
  },
  en: {
    task: (project: string) => `Dispatch one code session in project ${project}.`,
    team: (project: string, preset: string) => `Dispatch team preset ${preset} in project ${project}, keeping all roles and dependencies.`,
    goal: 'Goal',
    criteria: 'Acceptance criteria',
    verify:
      'Check the selection first and ask me about any mismatch. Summarize the results and evidence, then wait for my approval to deliver.',
  },
}

// Retain unambiguous IDs in the message. Duties, paths and other saved instructions stay in the Host's preset.
function reference(target: Target) {
  return `${JSON.stringify(escapeHiddenCharacters(target.name))} (${target.id})`
}

export function dispatchDraft({ locale, project, preset, goal, acceptance }: DispatchDraft) {
  const copy = templates[locale]
  const selected = reference(project)
  return [
    preset ? copy.team(selected, reference(preset)) : copy.task(selected),
    `${copy.goal}\n${goal.trim()}`,
    ...(acceptance.trim() ? [`${copy.criteria}\n${acceptance.trim()}`] : []),
    copy.verify,
  ].join('\n\n')
}

export function mayHaveDispatch(text: string) {
  return text.includes('请在项目 "') || text.includes('Dispatch one code session in project "') || text.includes('Dispatch team preset "')
}

/** Only fold complete, round-trippable messages. Never infer a target from a display name or consume neighbouring prose. */
export function dispatchAt(doc: Text, line: Line): DispatchBlock | undefined {
  const header = line.text
  if (!header.startsWith('请在项目 "') && !header.startsWith('Dispatch ')) return
  const locale = header.startsWith('Dispatch ') ? 'en' : 'zh-CN'
  const copy = templates[locale]
  if (line.number + 5 > doc.lines || doc.line(line.number + 1).length || doc.line(line.number + 2).text !== copy.goal) return
  const targets: Target[] = []
  for (const match of header.matchAll(/("(?:[^"\\]|\\.)*") \(([a-zA-Z0-9_-]{1,64})\)/gu)) {
    try {
      const name = JSON.parse(match[1]!) as string
      if (!name || /[\r\n]/u.test(name)) return
      targets.push({ name, id: match[2]! })
    } catch {
      return
    }
  }
  if (locale === 'en') targets.reverse()
  const [project, preset] = targets
  if (!project || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(project.id) || targets.length > 2 || (preset && !TEAM_PRESET_ID.test(preset.id)))
    return
  const first = doc.line(line.number + 3)
  for (let n = first.number + 2; n <= doc.lines; n++) {
    const last = doc.line(n)
    if (last.from - first.from > TEAM_LIMITS.promptChars + TEAM_LIMITS.acceptanceChars + copy.criteria.length + 5) return
    if (
      last.text.startsWith('请在项目 "')
      || last.text.startsWith('Dispatch team preset "')
      || last.text.startsWith('Dispatch one code session in project "')
    )
      return
    if (last.text !== copy.verify || doc.line(n - 1).length) continue
    const body = doc.sliceString(first.from, last.from - 2)
    const [goal, acceptance = '', extra] = body.split(`\n\n${copy.criteria}\n`)
    if (!goal || extra !== undefined || goal.length > TEAM_LIMITS.promptChars || acceptance.length > TEAM_LIMITS.acceptanceChars) return
    const draft: DispatchDraft = { locale, project, ...(preset ? { preset } : {}), goal, acceptance }
    if (dispatchDraft(draft) !== doc.sliceString(line.from, last.to)) return
    return { from: line.from, to: last.to, draft }
  }
  return
}
