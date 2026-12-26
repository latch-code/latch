import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  SKILL_HISTORY_LIMITS,
  type PersonalSkillHistory,
  type PersonalSkillUse,
  type PersonalSkillVersion,
  type AgentLearning,
} from '@latch-code/protocol'
import { Button, ChevronRightGlyph, ConfirmDialog, FilterPills, Hint, Icon, InlineNotice, Loading } from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { MessageError } from '../core/api.ts'
import { absoluteTime, messageTime } from '../format.ts'
import { SkillFeedback } from './SkillFeedback.tsx'
import { reviewable, skillOutcomes } from './skillOutcomes.ts'
import { SkillText } from './SkillProposalRow.tsx'
import type { AgentRead } from './useAgentData.ts'
import type { AgentWrites } from './useAgentWrites.ts'

const COPY = defineCopy(
  {
    title: '技能记录',
    filters: '筛选技能记录',
    all: '全部',
    earlier: '旧版',
    repeated: (n: number) => `多次返工 ${formatNumber(n)} 版`,
    reworkSummary: (n: number, total: number) => `${formatNumber(total)} 次评价中，${formatNumber(n)} 次返工后通过`,
    empty: '还没有专属技能',
    emptyHint: '在设置中添加技能，或在对话里保存 Agent 提议的方法。',
    loading: '正在读取技能记录',
    retry: '重新读取',
    open: '查看原消息',
    unavailable: '原消息不可用',
    awaiting: (n: number) => `待评价 ${formatNumber(n)}`,
    reworked: (n: number) => `返工 ${formatNumber(n)}`,
    failedCount: (n: number) => `未通过 ${formatNumber(n)}`,
    last: '上版末次',
    latest: '最近采用',
    rules: '记录与比较规则',
    sourceDetails: '适用时机与来源',
    procedure: '本版步骤',
    tooFew: `不足 ${SKILL_HISTORY_LIMITS.minRatings} 次`,
    excluded: '暂无可比较的评价',
    selected: '本次采用',
    current: (v: number) => `当前版本 V${v}`,
    expired: '这次采用已不在保留的记录中。',
    working: '尚未确认任务结束',
    comparable: (n: number) => `可比评价 ${formatNumber(n)}`,
    uses: (count: number) => `采用 ${formatNumber(count)} 次`,
    advice: {
      regression: '先核对任务难度，再对照上版步骤，检查是否遗漏了关键条件。',
      rework: '对照返工原因，把反复漏掉的检查写进交付前的步骤。',
      failure: '先复查未通过的任务，再把验收条件写进步骤并用同类任务复测。',
    },
    addReason: '先为返工记录补充原因，再核对交付前最容易遗漏的步骤。',
    check: '核对原任务',
    improve: '起草改进请求',
    body: '查看步骤与来源',
    history: '以往版本',
    external: '来自外部内容',
    source: { manual: '手动保存', existing: '已有技能', proposal: '来自提议', restore: '恢复旧版' },
    restored: (v: number) => `从 V${v} 恢复`,
    help: '仅记录个人对话中 Agent 明确声明采用的技能。打开原消息核对效果，只有你评价的同类任务参与对比。筛选只统计可回看原消息的记录。每项保留最近 3 版、最多 32 次记录。',
    result: (pass: number, n: number) => `一次通过 ${formatNumber(pass)} / ${formatNumber(n)}`,
    small: `每版至少评价 ${SKILL_HISTORY_LIMITS.minRatings} 次同类任务，才比较一次通过率。`,
    delta: (value: number) =>
      value === 0 ? '一次通过率与上版持平' : `一次通过率较上版${value > 0 ? '提高' : '下降'} ${formatNumber(Math.abs(value))} 个百分点`,
    note: '仅反映已评价的任务，任务难度也会影响结果。',
    recent: '采用记录',
    assessment: { passed: '一次通过', reworked: '返工后通过', failed: '未通过', unrelated: '不参与对比' },
    first: '新版首次采用',
    pair: (before: string, after: string) => `上版末次 · ${before} → 新版首次 · ${after}`,
    restore: (v: number) => `恢复 V${v}`,
    confirm: '恢复此版本',
    question: (v: number, name: string) => `将「${name}」恢复到 V${v}？`,
    consequence: '恢复将生成新版本，后续对话和定时任务会使用恢复后的步骤。当前版本保留在历史中，超过三个版本的旧记录将移除。',
    failed: '恢复未确认，请查看提示后重试。',
    sourceChat: '提议来源',
    more: '显示更多',
  },
  {
    title: 'Skill history',
    filters: 'Filter skill history',
    all: 'All',
    earlier: 'Earlier',
    repeated: (n: number) => plural(n, { one: 'Repeated rework · {n} version', other: 'Repeated rework · {n} versions' }),
    reworkSummary: (n: number, total: number) => `${formatNumber(n)} of ${formatNumber(total)} rated uses passed after rework`,
    empty: 'No personal skills yet',
    emptyHint: 'Add a skill in Settings or save a method proposed in a chat.',
    loading: 'Loading skill history',
    retry: 'Reload',
    open: 'View original message',
    unavailable: 'Original message unavailable',
    awaiting: (n: number) => `Unrated ${formatNumber(n)}`,
    reworked: (n: number) => `Reworked ${formatNumber(n)}`,
    failedCount: (n: number) => `Failed ${formatNumber(n)}`,
    last: 'Last use on previous version',
    latest: 'Latest use',
    rules: 'How uses are counted',
    sourceDetails: 'When to use and source',
    procedure: 'Steps',
    tooFew: `Under ${SKILL_HISTORY_LIMITS.minRatings}`,
    excluded: 'No comparable ratings yet',
    selected: 'Selected use',
    current: (v: number) => `Current version V${v}`,
    expired: 'This use is no longer in the retained history.',
    working: 'Task completion unconfirmed',
    comparable: (n: number) => plural(n, { one: '1 comparable rating', other: '{n} comparable ratings' }),
    uses: (count: number) => plural(count, { one: '{n} use', other: '{n} uses' }),
    advice: {
      regression: 'Check whether the tasks were comparable. Compare the previous steps for missing conditions.',
      rework: 'Review the reasons for rework. Add recurring checks before delivery.',
      failure: 'Review failed tasks, add acceptance criteria to the steps, then try a similar task.',
    },
    addReason: 'Note what needed rework, then review the checks most often missed before delivery.',
    check: 'Check original task',
    improve: 'Draft improvement request',
    body: 'View steps and source',
    history: 'Previous versions',
    external: 'From external content',
    source: { manual: 'Saved manually', existing: 'Existing skill', proposal: 'From a proposal', restore: 'Restored' },
    restored: (v: number) => `Restored from V${v}`,
    help: 'Only explicit use reported by the Agent in a personal chat is recorded. Check the original message. Only comparable tasks rated by you count. Filters include only uses with an available original message. Up to 3 versions and 32 uses are kept per skill.',
    result: (pass: number, n: number) => `First pass ${formatNumber(pass)} / ${formatNumber(n)}`,
    small: `Rate at least ${SKILL_HISTORY_LIMITS.minRatings} comparable tasks on each version to compare first-pass rates.`,
    delta: (value: number) =>
      value === 0
        ? 'First-pass rate unchanged'
        : `First-pass rate ${value > 0 ? 'up' : 'down'} ${formatNumber(Math.abs(value))} percentage points`,
    note: 'Only rated tasks are included. Task difficulty may also affect results.',
    recent: 'Recorded uses',
    assessment: { passed: 'First pass', reworked: 'After rework', failed: 'Failed', unrelated: 'Exclude from comparison' },
    first: 'First use after update',
    pair: (before: string, after: string) => `Last use · ${before} → First use · ${after}`,
    restore: (v: number) => `Restore V${v}`,
    confirm: 'Restore version',
    question: (v: number, name: string) => `Restore “${name}” to V${v}?`,
    consequence:
      'A new version will apply to future chats and scheduled tasks. The current version stays in history. Records older than the last three versions will be removed.',
    failed: 'Restore was not confirmed. Check the notice and retry.',
    sourceChat: 'Original proposal',
    more: 'Show more',
  },
)
function When({ at }: { at: string }) {
  const time = Date.parse(at)
  return (
    <time dateTime={at} title={absoluteTime(time)} aria-label={absoluteTime(time)}>
      {messageTime(time, Date.now())}
    </time>
  )
}

export function skillComparison(row: PersonalSkillHistory) {
  const prior = row.previous[0]
  const { current: latest, previous, versions } = skillOutcomes(row)
  // A retained use of the preceding version proves the first use of this one has not fallen out of the log.
  const lastUse = prior?.version === row.current.version - 1 ? row.uses.find(use => use.version === prior.version) : undefined
  const firstUse = lastUse && row.uses.findLast(use => use.version === row.current.version)
  const lastRating = lastUse?.assessment
  const nextRating = firstUse?.assessment
  const pair =
    lastRating && nextRating && lastRating !== 'unrelated' && nextRating !== 'unrelated'
      ? COPY.pair(COPY.assessment[lastRating], COPY.assessment[nextRating])
      : undefined
  return { latest, previous, versions, delta: latest.delta, firstUse, lastUse, pair }
}

interface Improvement {
  onImprove?: ((skill: PersonalSkillVersion, use: PersonalSkillUse) => void) | undefined
  improveSessionId?: string | undefined
}

interface Actions extends Improvement {
  notes: Map<string, string>
  disabled: boolean
  open: (id: string, message?: string) => void
  restore: (v: PersonalSkillVersion) => void
  owner: string
  writes: AgentWrites
  highlight?: string | undefined
}

function UseRow({ use, label, actions }: { use: PersonalSkillUse; label?: string | undefined; actions: Actions }) {
  return (
    <li
      className="agent-skill-use"
      data-selected={use.id === actions.highlight ? '' : undefined}
      aria-current={use.id === actions.highlight || undefined}>
      <div className="agent-skill-line">
        {label && <strong>{label}</strong>}
        <span className="agent-memory-badge">V{use.version}</span>
        <When at={use.at} />
      </div>
      {use.task !== undefined ? (
        <button type="button" className="agent-skill-link" title={COPY.open} onClick={() => actions.open(use.sessionId, use.messageId)}>
          <VisibleText text={use.task || COPY.open} />
          <Icon icon={ChevronRightGlyph} size={14} />
        </button>
      ) : (
        <span>{COPY.unavailable}</span>
      )}
      {reviewable(use) ? (
        <SkillFeedback
          key={use.revision}
          profile
          notes={actions.notes}
          owner={actions.owner}
          use={use}
          writes={actions.writes}
          disabled={actions.disabled}
        />
      ) : (
        <div className="agent-skill-line">
          {use.assessment ? COPY.assessment[use.assessment] : use.settled === false ? COPY.working : null}
        </div>
      )}
    </li>
  )
}

// Mount comparisons on first expansion only. Keep a draft intact when the reader folds its skill.
function HistoryFold({
  label,
  name,
  className,
  initiallyOpen = false,
  children,
}: {
  label: ReactNode
  name?: string
  className?: string
  initiallyOpen?: boolean
  children: ReactNode
}) {
  const [visited, setVisited] = useState(initiallyOpen)
  return (
    <details
      className={className}
      open={initiallyOpen}
      onToggle={event => {
        if (!visited && event.currentTarget.open) setVisited(true)
      }}>
      <summary aria-label={name}>
        {label}
        <Icon icon={ChevronRightGlyph} size={14} />
      </summary>
      {(initiallyOpen || visited) && children}
    </details>
  )
}

function Version({
  item,
  actions,
  prior = false,
  compare,
}: {
  item: PersonalSkillVersion
  actions: Actions
  prior?: boolean
  compare?: PersonalSkillVersion | undefined
}) {
  const { skill, source } = item
  const short = skill.content.length <= 160 && skill.content.split(/\r?\n/u, 4).length <= 3
  const label = short ? COPY.sourceDetails : COPY.body
  const steps = <SkillText text={skill.content} other={compare?.skill.content} previous={prior} />
  return (
    <div className="agent-skill-version">
      {item.external && <span className="skill-proposal-warn">{COPY.external}</span>}
      {short && (
        <p className="agent-step-preview">
          <span>{COPY.procedure}</span>
          {steps}
        </p>
      )}
      <HistoryFold label={label} name={`${label} · ${escapeHiddenCharacters(skill.name)} V${item.version}`}>
        <div className="agent-skill-line">
          {source ? (
            <Button size="xs" variant="ghost" onClick={() => actions.open(source.sessionId, source.messageId)}>
              {COPY.sourceChat}
            </Button>
          ) : (
            <span>{COPY.source[item.origin]}</span>
          )}
          {item.at && <When at={item.at} />}
        </div>
        <p>
          <SkillText text={skill.description} other={compare?.skill.description} previous={prior} />
        </p>
        {!short && (
          <pre className="skill-proposal-body" tabIndex={0}>
            <code>{steps}</code>
          </pre>
        )}
      </HistoryFold>
      {item.fromVersion && <span className="agent-skill-hint">{COPY.restored(item.fromVersion)}</span>}
      {prior && (
        <Button size="xs" disabled={actions.disabled} onClick={() => actions.restore(item)}>
          {COPY.restore(item.version)}
        </Button>
      )}
    </div>
  )
}

type Outcome = ReturnType<typeof skillOutcomes>['current']

function Score({ stats, canRate, earlier }: { stats: Outcome; canRate: boolean; earlier: boolean }) {
  const { version, passed, rated, failed, reworked, rate, awaiting } = stats
  const pending = canRate && awaiting > 0
  const showSample = rated > 0 && rated < stats.uses
  const priorChange = earlier && stats.delta !== undefined ? COPY.delta(stats.delta) : undefined
  return (
    <div className="agent-skill-score">
      <span className="agent-memory-badge">V{version}</span>
      <span>{COPY.uses(stats.uses)}</span>
      {rated > 0 && <strong>{COPY.result(passed, rated)}</strong>}
      {rated >= SKILL_HISTORY_LIMITS.minRatings && rate !== undefined && <b>{formatNumber(rate)}%</b>}
      {rated > 0 && rated < SKILL_HISTORY_LIMITS.minRatings && <span>{COPY.tooFew}</span>}
      {!rated && !pending && stats.uses > 0 && <span>{COPY.excluded}</span>}
      {(showSample || pending || reworked > 0 || failed > 0 || priorChange) && (
        <span className="agent-skill-breakdown">
          {showSample && <span>{COPY.comparable(rated)}</span>}
          {reworked > 0 && <span>{COPY.reworked(reworked)}</span>}
          {failed > 0 && <span>{COPY.failedCount(failed)}</span>}
          {pending && <span>{COPY.awaiting(awaiting)}</span>}
          {priorChange && <span>{priorChange}</span>}
        </span>
      )}
    </div>
  )
}

function Advice({ score, skill, actions }: { score: Outcome; skill: PersonalSkillVersion; actions: Actions }) {
  const { advice, evidence } = score
  if (!advice) return null
  const improve =
    !actions.disabled && evidence?.correction && evidence.sessionId === actions.improveSessionId ? actions.onImprove : undefined
  return (
    <div className="agent-skill-advice">
      <span>{advice === 'rework' && !evidence?.correction ? COPY.addReason : COPY.advice[advice]}</span>
      {evidence && (
        <div>
          <Button size="xs" variant="ghost" onClick={() => actions.open(evidence.sessionId, evidence.messageId)}>
            {COPY.check}
          </Button>
          {improve && (
            <Button size="xs" variant="outline" onClick={() => improve(skill, evidence)}>
              {COPY.improve}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function UseList({ uses, actions, firstUse }: { uses: PersonalSkillUse[]; actions: Actions; firstUse?: PersonalSkillUse | undefined }) {
  const [limit, setLimit] = useState(4)
  return (
    <>
      <ul className="agent-skill-uses">
        {uses.slice(0, limit).map(use => (
          <UseRow key={use.id} use={use} label={use === firstUse ? COPY.first : undefined} actions={actions} />
        ))}
      </ul>
      {uses.length > limit && (
        <Button size="xs" variant="ghost" onClick={() => setLimit(limit + 8)}>
          {COPY.more}
        </Button>
      )}
    </>
  )
}

function History({ row, actions, first }: { row: PersonalSkillHistory; actions: Actions; first: boolean }) {
  const { latest, previous, versions, delta, firstUse, lastUse, pair } = skillComparison(row)
  const { current, previous: prior, uses } = row
  const selected = uses.find(use => use.id === actions.highlight)
  const selectedVersion = selected && prior.find(v => v.version === selected.version)
  const focus = selected ?? (uses[0]?.version === current.version ? uses[0] : undefined)
  // Only place these two records side by side when they are genuinely adjacent across the change.
  const before = focus && focus === firstUse ? lastUse : undefined
  const rest = uses.filter(use => use !== focus && use !== before)
  const older = prior.filter(v => v !== selectedVersion)
  return (
    <HistoryFold
      initiallyOpen={first}
      className="agent-skill-history"
      label={
        <>
          <strong>
            <VisibleText text={selectedVersion?.skill.name ?? current.skill.name} />
          </strong>
          {!focus && <span className="agent-memory-badge">V{current.version}</span>}
        </>
      }>
      <div className="agent-skill-log">
        {focus && (
          <ul className="agent-skill-uses">
            <UseRow key={focus.id} use={focus} label={selected ? COPY.selected : COPY.latest} actions={actions} />
          </ul>
        )}
        {selectedVersion && (
          <>
            <Version item={selectedVersion} actions={actions} prior compare={current} key={selectedVersion.version} />
            <h4>
              <span>{COPY.current(current.version)}</span>
              {selectedVersion.skill.name !== current.skill.name && (
                <>
                  {' '}
                  <VisibleText text={current.skill.name} />
                </>
              )}
            </h4>
          </>
        )}
        <Version item={current} actions={actions} compare={selectedVersion ?? prior[0]} key={current.version} />
        {before && (
          <ul className="agent-skill-uses">
            <UseRow key={before.id} use={before} label={COPY.last} actions={actions} />
          </ul>
        )}
        <div className="agent-skill-stats">
          {delta !== undefined ? (
            <strong data-decline={delta < 0 ? '' : undefined}>{COPY.delta(delta)}</strong>
          ) : (
            pair && <strong>{pair}</strong>
          )}
          <div className="agent-skill-scores">
            {versions.map(stats => (
              <Score key={stats.version} stats={stats} earlier={stats !== latest} canRate={!actions.disabled} />
            ))}
          </div>
          {previous && <span>{delta === undefined ? COPY.small : COPY.note}</span>}
          <Advice score={latest} skill={current} actions={actions} />
        </div>
        {rest.length > 0 && (
          <>
            <h4>{COPY.recent}</h4>
            <UseList uses={rest} actions={actions} firstUse={firstUse} />
          </>
        )}
        {older.length > 0 && (
          <HistoryFold label={COPY.history}>
            {older.map(v => (
              <div key={v.version} className="agent-prior-skill">
                <h4>
                  <span className="agent-memory-badge">V{v.version}</span> <VisibleText text={v.skill.name} />
                </h4>
                <Version item={v} actions={actions} prior compare={current} />
              </div>
            ))}
          </HistoryFold>
        )}
      </div>
    </HistoryFold>
  )
}

type ReviewFilter = 'all' | 'pending' | 'reworked'
interface ReviewGroup {
  version: PersonalSkillVersion
  earlier: boolean
  uses: PersonalSkillUse[]
  rated?: number
}

// Work only with the retained, verifiable uses of one version. A rename or restore starts a separate group.
function reviewGroups(histories: PersonalSkillHistory[]) {
  const pending: ReviewGroup[] = []
  const reworked: ReviewGroup[] = []
  let count = 0
  for (const row of histories) {
    const verified = row.uses.filter(use => reviewable(use) && use.assessment !== 'unrelated')
    if (histories.length === 1 && verified.length < 3) continue
    for (const version of [row.current, ...row.previous]) {
      const uses = verified.filter(use => use.version === version.version)
      const waiting = uses.filter(use => !use.assessment)
      const retries = uses.filter(use => use.assessment === 'reworked')
      const earlier = version !== row.current
      if (waiting.length) pending.push({ version, earlier, uses: waiting })
      if (retries.length >= 2) reworked.push({ version, earlier, uses: retries, rated: uses.length - waiting.length })
      count += waiting.length
    }
  }
  return { pending, reworked, count }
}

function ReviewGroupRows({ group, actions, first }: { group: ReviewGroup; actions: Actions; first: boolean }) {
  const { version, earlier, uses, rated } = group
  return (
    <HistoryFold
      initiallyOpen={first}
      className="agent-skill-history agent-skill-review"
      label={
        <span className="agent-review-title">
          <strong>
            <VisibleText text={version.skill.name} />
          </strong>
          <span className="agent-memory-badge">
            V{version.version}
            {earlier && ` · ${COPY.earlier}`}
          </span>
          <span className="agent-skill-hint">
            {rated === undefined ? COPY.awaiting(uses.length) : COPY.reworkSummary(uses.length, rated)}
          </span>
        </span>
      }>
      <div className="agent-skill-log">
        <UseList uses={uses} actions={actions} />
      </div>
    </HistoryFold>
  )
}

const reviewRows = '.agent-skill-review[open] .agent-skill-use'

export function SkillHistory({
  owner,
  highlight,
  skillId,
  read,
  reload,
  open,
  disabled,
  writes,
  onImprove,
  improveSessionId,
}: Improvement & {
  owner: string
  highlight?: string | undefined
  skillId?: string | undefined
  read: AgentRead<AgentLearning>
  reload: () => void
  open: Actions['open']
  disabled: boolean
  writes: AgentWrites & { storageBlocked?: boolean }
}) {
  const [restore, setRestore] = useState<{ item: PersonalSkillVersion; revision: number } | null>(null)
  const value = 'value' in read ? read.value : undefined
  const [filter, setFilter] = useState<ReviewFilter>('all')
  const groups = useMemo(() => reviewGroups(value?.histories ?? []), [value])
  const path = `custom-agents/${encodeURIComponent(owner)}/learning`
  const selected = !!(highlight || skillId)
  const match =
    selected && value?.histories.find(row => (highlight ? row.uses.some(use => use.id === highlight) : row.current.skill.id === skillId))
  const histories = match && value ? [match, ...value.histories.filter(row => row !== match)] : value?.histories
  // Keep edits local to this open panel, across filter switches and refreshes only.
  const [notes] = useState(() => new Map<string, string>())
  const actions: Actions = {
    notes,
    onImprove,
    improveSessionId,
    open,
    owner,
    highlight,
    writes,
    disabled: disabled || writes.saving || writes.held || writes.storageBlocked === true || read.state !== 'ready',
    restore: item => {
      if (value) setRestore({ item, revision: value.revision })
    },
  }
  const options: Array<{ value: ReviewFilter; label: string }> = [{ value: 'all', label: COPY.all }]
  // The stored request can appear just before its local saving state. Keep an open queue in place until the receipt.
  const assessing = filter === 'pending' && writes.held && writes.state?.write.key === 'learning:assess'
  if (groups.count && (!actions.disabled || writes.saving || assessing))
    options.push({ value: 'pending', label: COPY.awaiting(groups.count) })
  if (groups.reworked.length) options.push({ value: 'reworked', label: COPY.repeated(groups.reworked.length) })
  const active = options.some(option => option.value === filter) ? filter : 'all'
  if (read.state === 'ready' && active !== filter) setFilter(active)
  const panel = useRef<HTMLElement>(null)
  const focused = useRef<{ control: HTMLElement; slot: number }>(undefined)
  // A refresh temporarily unmounts the rows. Resume at the next pending use only if focus left with its control.
  useLayoutEffect(() => {
    const root = panel.current
    const last = focused.current
    if (!root || !last || last.control.isConnected || read.state === 'loading') return
    focused.current = undefined
    if (read.state !== 'ready' || document.activeElement !== document.body || root.closest('[inert]')) return
    const rows = root.querySelectorAll(reviewRows)
    const next =
      active === 'pending' && last.slot >= 0
        ? rows[Math.min(last.slot, rows.length - 1)]?.querySelector<HTMLElement>('.agent-feedback button')
        : undefined
    const target = next ?? root.querySelector<HTMLElement>('.agent-review-filters [aria-pressed="true"], .agent-skill-history > summary')
    target?.focus()
  }, [read, active])
  return (
    <section
      className="agent-learning"
      aria-label={COPY.title}
      ref={panel}
      onFocus={event => {
        const control = event.target
        const row = active === 'pending' && control.closest('.agent-skill-use')
        focused.current = control.closest('.agent-review-filters, .agent-skill-review, .agent-skill-history > summary')
          ? { control, slot: row ? [...event.currentTarget.querySelectorAll(reviewRows)].indexOf(row) : -1 }
          : undefined
      }}
      onBlur={event => {
        if (event.relatedTarget) focused.current = undefined
      }}>
      {read.state === 'failed' && (
        <InlineNotice tone="error" title={read.message} action={<Button onClick={reload}>{COPY.retry}</Button>} />
      )}
      {!value && read.state !== 'failed' && <Loading label={COPY.loading} />}
      {selected && value && !match && <p role="status">{COPY.expired}</p>}
      {histories
        && (histories.length ? (
          <>
            {options.length > 1 && (
              <FilterPills
                className="agent-review-filters"
                label={COPY.filters}
                options={options}
                value={active}
                onValueChange={setFilter}
              />
            )}
            {active === 'all'
              ? histories.map((row, index) => <History row={row} key={row.current.skill.id} actions={actions} first={index === 0} />)
              : groups[active].map((group, index) => (
                  <ReviewGroupRows
                    key={`${active}:${group.version.skill.id}:${group.version.version}`}
                    group={group}
                    actions={actions}
                    first={index === 0}
                  />
                ))}
            <Hint label={COPY.rules} lead={false} className="agent-skill-hint">
              {COPY.help}
            </Hint>
          </>
        ) : (
          <>
            <strong>{COPY.empty}</strong>
            <p className="agent-skill-hint">{COPY.emptyHint}</p>
          </>
        ))}
      {restore && (
        <ConfirmDialog
          title={COPY.question(restore.item.version, escapeHiddenCharacters(restore.item.skill.name))}
          message={COPY.consequence}
          confirmLabel={COPY.confirm}
          onClose={() => setRestore(null)}
          onConfirm={async () => {
            const result = await writes.run('learning:restore', path + '/restore', 'POST', {
              skillId: restore.item.skill.id,
              baseRevision: restore.revision,
              version: restore.item.version,
            })
            if (result === undefined) {
              setRestore(null)
              throw new MessageError(COPY.failed)
            }
          }}
        />
      )}
    </section>
  )
}
