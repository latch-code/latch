import {
  SKILL_HISTORY_LIMITS,
  personalSkillComparison,
  type AgentSkillUpdate,
  type PersonalSkillHistory,
  type PersonalSkillUse,
} from '@latch-code/protocol'

export function reviewable(use: PersonalSkillUse) {
  return use.settled === true && use.task !== undefined
}

type Advice = 'regression' | 'rework' | 'failure'

export function skillAdvice(stats: Pick<AgentSkillUpdate, 'rated' | 'failed' | 'reworked'>, delta?: number): Advice | undefined {
  if (stats.rated < SKILL_HISTORY_LIMITS.minRatings) return undefined
  if (delta !== undefined && delta < 0) return 'regression'
  if (stats.failed >= 2) return 'failure'
  if (stats.reworked >= 2) return 'rework'
  return undefined
}

/** Only compare adjacent retained versions. A restore starts a new sample even when the steps match. */
export function skillOutcomes(row: PersonalSkillHistory) {
  const retained = [row.current, ...row.previous]
  const versions = retained.map(({ version }, index) => {
    const prior = retained[index + 1]?.version
    const { latest, delta } = personalSkillComparison(row.uses, version, prior === version - 1 ? prior : undefined)
    const uses = row.uses.filter(use => use.version === version)
    const available = uses.filter(reviewable)
    const advice = skillAdvice(latest, delta)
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
