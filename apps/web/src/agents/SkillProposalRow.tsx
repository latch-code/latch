import { memo, useState } from 'react'
import type { CustomAgent, MemoryProposal, MemoryProposalResult } from '@latch-code/protocol'
import { Button, ChevronDownGlyph, StatusWord } from '@latch-code/ui'
import { hasHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { originWords, proposalRowState } from './proposals.ts'
import { writeFor, type AgentWrites } from './useAgentWrites.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    skillProposal: '技能提议',
    proposeCreate: '新增技能',
    proposeUpdate: '更新技能',
    stale: '原技能已变更。请核对最新版本后让 Agent 重新提议。',
    before: '当前版本',
    after: '提议版本',
    replace: '确认更新',
    whenToUse: '适用时机：',
    reason: '理由',
    external: '来自外部内容',
    externalDetail: '本轮读取过外部资料，请逐行核对 SKILL.md 无外部注入指令后再保存。',
    preview: '查看 SKILL.md',
    collapse: '收起 SKILL.md',
    saved: '已保存到专属技能',
    dismissed: '不要了',
    dismiss: '不要',
    save: '保存技能',
  },
  {
    skillProposal: 'Skill proposal',
    proposeCreate: 'New skill',
    proposeUpdate: 'Update skill',
    stale: 'The skill changed. Check the current version and ask for a new proposal.',
    before: 'Current version',
    after: 'Proposed version',
    replace: 'Confirm update',
    whenToUse: 'When to apply: ',
    reason: 'Reason',
    external: 'From external content',
    externalDetail: 'External material was read in this turn. Review SKILL.md line by line before saving.',
    preview: 'View SKILL.md',
    collapse: 'Hide SKILL.md',
    saved: 'Saved to personal skills',
    dismissed: 'Dismissed',
    dismiss: 'Dismiss',
    save: 'Save skill',
  },
)

// Mark the changed span in full context. Never split a grapheme or interfere with invisible-character warnings.
export const SkillText = memo(function SkillText({
  text,
  other,
  previous = false,
}: {
  text: string
  other?: string | undefined
  previous?: boolean
}) {
  if (!other || text === other || hasHiddenCharacters(text)) return <VisibleText text={text} />
  const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })
  const split = (value: string) => Array.from(graphemes.segment(value), part => part.segment)
  const a = split(text),
    b = split(other)
  const length = Math.min(a.length, b.length)
  let start = 0,
    end = 0
  while (start < length && a[start] === b[start]) start++
  while (start + end < length && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const cut = a.length - end
  if (cut === start) return <VisibleText text={text} />
  return (
    <>
      {a.slice(0, start).join('')}
      <mark className={previous ? 'skill-text-old' : 'skill-text-new'}>{a.slice(start, cut).join('')}</mark>
      {a.slice(cut).join('')}
    </>
  )
})

/**
 * `propose_skill` row in a topic or at the top of 记忆: shows whether it creates or updates an existing `ownSkill`,
 * its trigger description, collapsible `SKILL.md` body preview, untrusted external warning, and Save / Dismiss actions.
 */
export function SkillProposalRow({
  owner,
  proposal,
  writes,
  effect,
  disabled,
  compact,
  onSavedAgent,
}: {
  owner: string
  proposal: MemoryProposal
  writes: AgentWrites
  effect?: string | undefined
  disabled: boolean
  compact?: boolean
  onSavedAgent?: ((agent: CustomAgent) => void) | undefined
}) {
  const [showSaved, setShowSaved] = useState(false)
  const [expanded, setExpanded] = useState(!compact)
  const base = `custom-agents/${encodeURIComponent(owner)}/proposals/${encodeURIComponent(proposal.id)}`
  const own = writeFor(writes.state, `proposal:${proposal.id}:save`) ?? writeFor(writes.state, `proposal:${proposal.id}:dismiss`)
  const row = proposalRowState(proposal, own)
  const locked = disabled || writes.saving || writes.held
  const open = row.kind === 'pending' || row.kind === 'saving' || row.kind === 'dismissing' || row.kind === 'failed'
  const skillName = proposal.skill?.name ?? ''
  const isUpdate = proposal.skillChange === 'update' || (proposal.skillVersion ?? 0) > 1
  const stale = proposal.skillChange === 'conflict'
  const previous = proposal.previousSkill && proposal.previousSkill.description + '\n' + proposal.previousSkill.content
  const next = previous && proposal.skill ? proposal.skill.description + '\n' + proposal.content : proposal.content
  const mustReview = (isUpdate || proposal.external) && !expanded

  const decide = (action: 'save' | 'dismiss') => {
    void writes.run<MemoryProposalResult>(`proposal:${proposal.id}:${action}`, `${base}/${action}`, 'POST', {}).then(res => {
      if (action === 'save' && res?.agent) onSavedAgent?.(res.agent)
    })
  }

  if (!compact && (row.kind === 'saved' || row.kind === 'dismissed')) {
    return (
      <section
        className="agent-skill-receipt"
        role="group"
        aria-label={COPY.skillProposal}
        data-state={row.kind}
        data-proposal-id={proposal.id}>
        <button type="button" aria-expanded={showSaved} onClick={() => setShowSaved(!showSaved)}>
          <span>{row.kind === 'saved' ? COPY.saved : COPY.dismissed}</span>
          <strong>
            <VisibleText text={skillName} />
          </strong>
          {proposal.skillVersion && <span>V{proposal.skillVersion}</span>}
          {row.kind === 'saved' && effect && <span>{effect}</span>}
          <ChevronDownGlyph size={14} />
        </button>
        {showSaved && (
          <div>
            {proposal.external && <p className="skill-proposal-warn">{COPY.external}</p>}
            {proposal.reason && (
              <p>
                <VisibleText text={proposal.reason} />
              </p>
            )}
            <pre className="skill-proposal-body">
              <code>
                <VisibleText text={[proposal.skill?.description, proposal.content].filter(Boolean).join('\n')} />
              </code>
            </pre>
          </div>
        )}
      </section>
    )
  }
  return (
    <section
      className="memory-proposal skill-proposal"
      role="group"
      aria-label={COPY.skillProposal}
      data-state={row.kind}
      data-proposal-id={proposal.id}>
      <div className="skill-proposal-head">
        <span className="agent-memory-badge is-core">
          {stale ? COPY.skillProposal : isUpdate ? COPY.proposeUpdate : COPY.proposeCreate}
        </span>
        <strong className="skill-proposal-name">
          <VisibleText text={skillName} />
        </strong>
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(prev => !prev)
          }}>
          {expanded ? COPY.collapse : COPY.preview}
        </Button>
      </div>
      {proposal.skill?.description && !(expanded && proposal.previousSkill) && (
        <p className="memory-proposal-reason">
          <span>{COPY.whenToUse}</span>
          <VisibleText text={proposal.skill.description} />
        </p>
      )}
      {proposal.reason && (
        <p className="memory-proposal-reason">
          <span>{`${COPY.reason}：`}</span>
          <VisibleText text={proposal.reason} />
        </p>
      )}
      {proposal.external && <p className="skill-proposal-warn">{COPY.externalDetail}</p>}
      {stale && (
        <p className="skill-proposal-warn" role="status">
          {COPY.stale}
        </p>
      )}
      {expanded && previous && (
        <>
          <strong>
            {COPY.before}
            {proposal.skillVersion && ` V${proposal.skillVersion}`}
          </strong>
          <pre className="skill-proposal-body">
            <code>
              <SkillText text={previous} other={next} previous />
            </code>
          </pre>
          <strong>{COPY.after}</strong>
        </>
      )}
      {expanded && (
        <pre className="skill-proposal-body">
          <code>
            <SkillText text={next} other={previous} />
          </code>
        </pre>
      )}
      <div className="memory-proposal-foot">
        <span className="memory-proposal-source">{originWords(proposal.origin)}</span>
        {proposal.external && <StatusWord tone="warn">{COPY.external}</StatusWord>}
        <span className="memory-proposal-spacer" />
        {row.kind === 'saved' ? (
          <span className="memory-proposal-outcome">
            <StatusWord tone="done">{COPY.saved}</StatusWord>
            {effect && <span className="memory-proposal-effect">{effect}</span>}
          </span>
        ) : row.kind === 'dismissed' ? (
          <span className="memory-proposal-outcome memory-proposal-muted">{COPY.dismissed}</span>
        ) : (
          <span className="memory-proposal-actions">
            <Button
              size="sm"
              variant="ghost"
              disabled={locked || !open}
              loading={row.kind === 'dismissing'}
              onClick={() => {
                decide('dismiss')
              }}>
              {COPY.dismiss}
            </Button>
            <Button
              size="sm"
              variant={compact ? 'secondary' : 'primary'}
              disabled={locked || !open || stale}
              loading={row.kind === 'saving'}
              onClick={() => {
                if (mustReview) {
                  setExpanded(true)
                  return
                }
                decide('save')
              }}>
              {mustReview ? COPY.preview : isUpdate ? COPY.replace : COPY.save}
            </Button>
          </span>
        )}
      </div>
      {(row.kind === 'unknown' || row.kind === 'failed') && <WriteNotice state={own} onRetry={() => void writes.retry()} />}
    </section>
  )
}
