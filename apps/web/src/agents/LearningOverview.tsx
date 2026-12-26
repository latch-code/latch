import { useMemo } from 'react'
import { Button, ChevronRightGlyph, Icon, Tooltip } from '@latch-code/ui'
import type { AgentSkillUpdate, AppSnapshot } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { findAgent, listedAgents, readsAgents } from './model.ts'
import { whenWords } from './scheduleModel.ts'
import { useLearningOverview } from './useAgentData.ts'
import { skillAdvice } from './skillOutcomes.ts'

const COPY = defineCopy(
  {
    heading: '最近的技能',
    saved: '已保存',
    accepted: '已采纳',
    restored: (v: number) => `从 V${formatNumber(v)} 恢复`,
    unused: '这一版还没用过',
    uses: (n: number) => `采用 ${formatNumber(n)} 次`,
    passed: (n: number, total: number) => `一次通过 ${formatNumber(n)} / ${formatNumber(total)}`,
    reworked: (n: number) => `返工后通过 ${formatNumber(n)} 次`,
    failures: (n: number) => `未通过 ${formatNumber(n)} 次`,
    comparable: (n: number) => `${formatNumber(n)} 次可比评价`,
    unreviewed: '暂无可比评价',
    corrections: (n: number) => `${formatNumber(n)} 条纠正`,
    decreased: (n: number) => `一次通过率较上版下降 ${formatNumber(n)} 个百分点`,
    increased: (n: number) => `一次通过率较上版提高 ${formatNumber(n)} 个百分点`,
    review: '查看记录',
    check: '核对步骤',
    compare: '对照上版',
    rework: '核对返工记录',
    failed: '核对未通过的任务',
    failedRead: '技能动态暂时无法读取。',
    retry: '重试',
  },
  {
    heading: 'Recent skills',
    saved: 'Saved',
    accepted: 'Accepted',
    restored: (v: number) => `Restored from V${formatNumber(v)}`,
    unused: 'Not used since this update',
    uses: (n: number) => plural(n, { one: 'Used once', other: 'Used {n} times' }),
    passed: (n: number, total: number) => `First pass ${formatNumber(n)} / ${formatNumber(total)}`,
    reworked: (n: number) => `${formatNumber(n)} passed after rework`,
    failures: (n: number) => `${formatNumber(n)} failed`,
    comparable: (n: number) => plural(n, { one: '1 comparable rating', other: '{n} comparable ratings' }),
    unreviewed: 'No comparable ratings yet',
    corrections: (n: number) => plural(n, { one: '1 correction', other: '{n} corrections' }),
    decreased: (n: number) =>
      plural(n, { one: 'First-pass rate down 1 percentage point', other: 'First-pass rate down {n} percentage points' }),
    increased: (n: number) =>
      plural(n, { one: 'First-pass rate up 1 percentage point', other: 'First-pass rate up {n} percentage points' }),
    review: 'View history',
    check: 'Check steps',
    compare: 'Compare versions',
    rework: 'Review reworked tasks',
    failed: 'Review failed tasks',
    failedRead: 'Skill updates are unavailable.',
    retry: 'Retry',
  },
)

/** A hidden overview must not start a read as the open chat is changing. */
export function overviewVersion(snapshot: AppSnapshot) {
  if (!readsAgents(snapshot) || !snapshot.device.scopes.includes('view') || snapshot.customAgents === undefined) return ''
  return (
    listedAgents(snapshot)
      ?.filter(agent => agent.learningRevision !== undefined && !agent.workComputer)
      .map(agent => `${agent.id}:${agent.revision}:${agent.learningRevision}`)
      .join(',') ?? ''
  )
}

export function updatePreview(item: AgentSkillUpdate) {
  const saved =
    item.origin === 'restore' && item.fromVersion
      ? COPY.restored(item.fromVersion)
      : item.origin === 'proposal'
        ? COPY.accepted
        : COPY.saved
  if (!item.uses) return { action: COPY.check, text: [saved, COPY.unused], at: item.updatedAt }
  const advice = skillAdvice(item, item.delta)
  const action =
    advice === 'regression' ? COPY.compare : advice === 'rework' ? COPY.rework : advice === 'failure' ? COPY.failed : COPY.review
  const text = [COPY.uses(item.uses), item.rated ? COPY.passed(item.passed, item.rated) : COPY.unreviewed]
  if (item.reworked) text.push(COPY.reworked(item.reworked))
  if (item.failed) text.push(COPY.failures(item.failed))
  if (item.delta) text.push(item.delta > 0 ? COPY.increased(item.delta) : COPY.decreased(-item.delta))
  const details: string[] = []
  if (item.rated && item.rated < item.uses) details.push(COPY.comparable(item.rated))
  if (item.corrections) details.push(COPY.corrections(item.corrections))
  return { action, text, at: item.usedAt, detail: details.join(' · ') || undefined }
}

export function LearningOverview({ shell, now }: { shell: ShellState; now: number }) {
  const { snapshot } = shell
  const version = useMemo(() => overviewVersion(snapshot), [snapshot.device, snapshot.customAgents, snapshot.generalAgent])
  const { read, fresh, reload } = useLearningOverview(snapshot, version)
  if (!version) return null
  if (read.state === 'failed')
    return (
      <div className="agent-update-retry" role="status">
        {COPY.failedRead}{' '}
        <Button size="sm" variant="ghost" onClick={reload}>
          {COPY.retry}
        </Button>
      </div>
    )
  if (!fresh || read.state !== 'ready') return null
  const updates = read.value.items.flatMap(item => {
    const agent = findAgent(snapshot, item.owner)
    if (!agent || agent.workComputer || item.revision !== agent.revision || item.learningRevision !== agent.learningRevision) return []
    const { action, text, at, detail } = updatePreview(item)
    return [
      <li key={item.owner} className="agent-update-item">
        <Tooltip content={detail}>
          <button
            type="button"
            className="agent-skill-update"
            data-skill-update={item.skillId}
            onClick={() => {
              shell.openMyAgent({ id: item.owner, tab: 'home' })
              shell.openProfile(item.owner, { skillId: item.skillId })
            }}>
            <span className="agent-update-title">
              <strong>
                <VisibleText text={item.name} />
              </strong>
              <span className="agent-update-version">V{item.version}</span>
              <span>
                <VisibleText text={agent.name} />
              </span>
              {at && <time dateTime={at}>{whenWords(at, now)}</time>}
            </span>
            <span className="agent-update-stats">
              {text.map(label => (
                <span key={label}>{label}</span>
              ))}
            </span>
            <span className="agents-home-link">
              {action}
              <Icon icon={ChevronRightGlyph} size={14} />
            </span>
          </button>
        </Tooltip>
      </li>,
    ]
  })
  return updates.length ? (
    <section className="agent-update-section" aria-label={COPY.heading}>
      <header className="agent-roster-heading">
        <h3>{COPY.heading}</h3>
      </header>
      <ul>{updates}</ul>
    </section>
  ) : null
}
