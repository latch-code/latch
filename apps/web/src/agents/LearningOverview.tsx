import { useId, useMemo, useState } from 'react'
import { Button, ChevronDownGlyph, ChevronRightGlyph, ChevronUpGlyph, EditGlyph, Icon, Tooltip } from '@latch-code/ui'
import { looksSecret, personalSkillReview, type AgentSkillUpdate, type AppSnapshot } from '@latch-code/protocol'
import { hasHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { findAgent, listedAgents, readsAgents } from './model.ts'
import { personalChat } from './chat.ts'
import { improvementDraft } from './improvementDraft.ts'
import { canSuggestDraft } from './workbench.ts'
import { transitionLabel } from './skillOutcomes.ts'
import { whenWords } from './scheduleModel.ts'
import { useLearningOverview } from './useAgentData.ts'

const COPY = defineCopy(
  {
    heading: '最近的技能',
    showUnused: (count: number) => `${formatNumber(count)} 项还没用过`,
    less: '收起未用过的技能',
    first: '查看首次采用',
    pending: '查看待评价记录',
    improve: '起草改进请求',
    firstPending: '新版首次采用还没有评价',
    fields: { name: '名称', description: '适用时机', content: '步骤' },
    updated: (fields: string[]) => `更新了${fields.join('、')}`,
    previous: (v: number, passed: number, rated: number) => `V${v} 一次通过 ${formatNumber(passed)} / ${formatNumber(rated)}`,
    beforeUse: '最近采用',
    unchanged: '一次通过率与上版基本持平',
    atSave: '更新于',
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
    pair: '对照两次任务',
    check: '核对步骤',
    compare: '对照上版',
    rework: '核对返工记录',
    failed: '核对未通过的任务',
    failedRead: '技能动态暂时无法读取。',
    retry: '重试',
  },
  {
    heading: 'Recent skills',
    showUnused: (count: number) => plural(count, { one: '1 untried skill', other: '{n} untried skills' }),
    less: 'Hide untried skills',
    first: 'Check first use',
    pending: 'Review unrated task',
    improve: 'Draft a request',
    firstPending: 'First use after update still unrated',
    fields: { name: 'name', description: 'when to use it', content: 'steps' },
    updated: (fields: string[]) => `Updated ${fields.join(', ')}`,
    previous: (v: number, passed: number, rated: number) => `V${v} first pass ${formatNumber(passed)} / ${formatNumber(rated)}`,
    beforeUse: 'Last used',
    unchanged: 'First-pass rate about the same',
    atSave: 'Updated',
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
    pair: 'Compare both tasks',
    check: 'Check steps',
    compare: 'Compare versions',
    rework: 'Review reworked tasks',
    failed: 'Review failed tasks',
    failedRead: 'Skill updates are unavailable.',
    retry: 'Retry',
  },
)

/** A hidden overview must not start a read as the open chat is changing. */
export function overviewVersion(snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent' | 'agentChats'>) {
  if (!readsAgents(snapshot) || !snapshot.device.scopes.includes('view') || snapshot.customAgents === undefined) return ''
  return (
    listedAgents(snapshot)
      ?.filter(agent => agent.learningRevision !== undefined && !agent.workComputer)
      .map(agent => {
        const chat = agent.hasSkillUses && snapshot.agentChats?.[agent.id]
        const binding = chat && chat.state === 'ready' ? ':' + chat.sessionId : ''
        return `${agent.id}:${agent.revision}:${agent.learningRevision}${binding}`
      })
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
  const advice = personalSkillReview(item, item.delta)
  const actions = { regression: COPY.compare, rework: COPY.rework, failure: COPY.failed }
  const action = advice
    ? actions[advice]
    : item.transition && item.delta === undefined
      ? COPY.pair
      : item.focusUse?.kind === 'first-unrated'
        ? COPY.first
        : item.focusUse?.kind === 'unrated'
          ? COPY.pending
          : COPY.review
  const prior =
    item.delta !== undefined && item.rated && item.previous?.rated && item.previous.version === item.version - 1 ? item.previous : undefined
  const text = [COPY.uses(item.uses)]
  if (!prior) text.push(item.rated ? COPY.passed(item.passed, item.rated) : COPY.unreviewed)
  if (item.reworked) text.push(COPY.reworked(item.reworked))
  if (item.failed) text.push(COPY.failures(item.failed))
  const trend =
    item.delta === undefined
      ? undefined
      : item.delta > 0
        ? COPY.increased(item.delta)
        : item.delta < 0
          ? COPY.decreased(-item.delta)
          : COPY.unchanged
  const details: string[] = []
  if (item.rated && item.rated < item.uses) details.push(COPY.comparable(item.rated))
  if (item.corrections && (!advice || details.length)) details.push(COPY.corrections(item.corrections))
  return { action, text, at: item.usedAt, trend, prior, advice, detail: details.join(' · ') || undefined }
}

function FirstPass({ version, passed, rated }: Pick<AgentSkillUpdate, 'version' | 'passed' | 'rated'>) {
  return (
    <span className="agent-update-rate">
      <span>{COPY.previous(version, passed, rated)}</span>
      <span className="agent-update-track" aria-hidden="true">
        <span style={{ width: `${(100 * passed) / rated}%` }} />
      </span>
    </span>
  )
}

/** An update with adoption evidence stays visible. Only trailing, never-used initial versions can be folded. */
export function visibleSkillCount(items: readonly AgentSkillUpdate[]) {
  const last = items.findLastIndex(item => item.uses > 0 || item.version > 1)
  return last >= 0 && items.length - last > 2 ? last + 1 : items.length
}

export function LearningOverview({ shell, now }: { shell: ShellState; now: number }) {
  const { snapshot } = shell
  const [expanded, setExpanded] = useState(false)
  const list = useId()
  const version = useMemo(() => overviewVersion(snapshot), [snapshot])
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
  const updates = read.value.items.filter(item => {
    const agent = findAgent(snapshot, item.owner)
    return agent && !agent.workComputer && item.revision === agent.revision && item.learningRevision === agent.learningRevision
  })
  if (!updates.length) return null
  const limit = visibleSkillCount(updates)
  return (
    <section className="agent-update-section" aria-label={COPY.heading}>
      <header className="agent-roster-heading">
        <h3>{COPY.heading}</h3>
        {limit < updates.length && (
          <Button size="sm" variant="ghost" aria-controls={list} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? COPY.less : COPY.showUnused(updates.length - limit)}
            <Icon icon={expanded ? ChevronUpGlyph : ChevronDownGlyph} size={14} />
          </Button>
        )}
      </header>
      <ul id={list}>
        {(expanded ? updates : updates.slice(0, limit)).map(item => (
          <li key={item.owner} className="agent-update-item">
            <SkillUpdate item={item} shell={shell} now={now} />
          </li>
        ))}
      </ul>
    </section>
  )
}

function SkillUpdate({ item, shell, now }: { item: AgentSkillUpdate; shell: ShellState; now: number }) {
  const { action, text, at, detail, trend, prior, advice } = updatePreview(item)
  const agent = findAgent(shell.snapshot, item.owner)!
  const change = item.changed?.length ? COPY.updated(item.changed.map(key => COPY.fields[key])) : undefined
  const chat = personalChat(shell.snapshot, item.owner)
  const improve =
    advice
    && item.focusUse?.kind === 'correction'
    && chat?.state === 'ready'
    && canSuggestDraft(shell, item.owner, chat.sessionId)
    && !hasHiddenCharacters(item.name)
    && !looksSecret(item.name)
  return (
    <>
      <Tooltip content={detail}>
        <button
          type="button"
          className="agent-skill-update"
          data-skill-update={item.skillId}
          onClick={() => {
            shell.openMyAgent({ id: item.owner, tab: 'home' })
            shell.openProfile(item.owner, item.focusUse ? { skillUse: item.focusUse.id } : { skillId: item.skillId })
          }}>
          <span className="agent-update-title">
            <strong>
              <VisibleText text={item.name} />
            </strong>
            <span className="agent-update-version">V{item.version}</span>
            <span className="agent-update-origin">
              <span>
                <VisibleText text={agent.name} />
              </span>
              {at && (
                <time dateTime={at}>
                  <span>{item.uses ? COPY.beforeUse : COPY.atSave} </span>
                  {whenWords(at, now)}
                </time>
              )}
            </span>
          </span>
          {trend && (
            <span className="agent-update-prior">
              <strong data-decline={advice === 'regression' ? '' : undefined}>{trend}</strong>
            </span>
          )}
          {prior && (
            <span className="agent-update-rates">
              <FirstPass {...prior} />
              <FirstPass version={item.version} passed={item.passed} rated={item.rated} />
            </span>
          )}
          <span className="agent-update-stats">
            {change && <span>{change}</span>}
            {text.map(label => (
              <span key={label}>{label}</span>
            ))}
            {advice && !improve && !detail && item.corrections > 0 && <span>{COPY.corrections(item.corrections)}</span>}
          </span>
          {!trend && !!item.uses && item.transition && <span className="agent-update-prior">{transitionLabel(item.transition)}</span>}
          {item.focusUse?.kind === 'first-unrated' && <span className="agent-update-prior">{COPY.firstPending}</span>}
          <span className="agents-home-link">
            {action}
            <Icon icon={ChevronRightGlyph} size={14} />
          </span>
        </button>
      </Tooltip>
      {improve && (
        <div className="agent-update-improve">
          <span>{COPY.corrections(item.corrections)}</span>
          <Button
            size="sm"
            variant="outline"
            icon={EditGlyph}
            onClick={() => shell.fillAgentDraft(item.owner, improvementDraft(item.name, item.version))}>
            {COPY.improve}
          </Button>
        </div>
      )}
    </>
  )
}
