import {
  personalSkillReview,
  personalSkillComparison,
  type AgentSkillUpdate,
  type SkillAssessment,
  type PersonalSkillHistory,
  type PersonalSkillUse,
} from '@latch-code/protocol'

import { defineCopy } from '../core/i18n.ts'
const COPY = defineCopy(
  {
    assessment: { passed: '一次通过', reworked: '返工后通过', failed: '未通过', unrelated: '不参与对比' },
    pair: (before: string, after: string) => `上版末次 · ${before} → 新版首次 · ${after}`,
  },
  {
    assessment: { passed: 'First pass', reworked: 'After rework', failed: 'Failed', unrelated: 'Exclude from comparison' },
    pair: (before: string, after: string) => `Last use · ${before} → First use · ${after}`,
  },
)
export const assessmentLabel = (assessment: SkillAssessment) => COPY.assessment[assessment]
export function transitionLabel({ before, after }: NonNullable<AgentSkillUpdate['transition']>) {
  return COPY.pair(assessmentLabel(before), assessmentLabel(after))
}

export function reviewable(use: PersonalSkillUse) {
  return use.settled === true && use.task !== undefined
}

/** Only compare adjacent retained versions. A restore starts a new sample even when the steps match. */
export function skillOutcomes(row: PersonalSkillHistory) {
  const retained = [row.current, ...row.previous]
  const versions = retained.map(({ version }, index) => {
    const prior = retained[index + 1]?.version
    const { latest, delta } = personalSkillComparison(row.uses, version, prior)
    const uses = row.uses.filter(use => use.version === version)
    const available = uses.filter(reviewable)
    const advice = personalSkillReview(latest, delta)
    // Counts survive removal of a source message. A shortcut must still have a verifiable target.
    const issues = available.filter(use =>
      use.assessment === 'failed' ? advice !== 'rework' : use.assessment === 'reworked' && advice !== 'failure',
    )
    const evidence = issues.find(use => use.correction) ?? issues[0]
    return {
      ...latest,
      version,
      uses: uses.length,
      awaiting: available.filter(use => !use.assessment).length,
      rate: latest.rated ? Math.round((100 * latest.passed) / latest.rated) : undefined,
      delta,
      advice,
      evidence,
    }
  })
  return { current: versions[0]!, previous: versions[1], versions }
}
