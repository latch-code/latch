import { Fragment, useCallback, useMemo, useRef, type ReactNode } from 'react'
import { BookOpen } from 'lucide-react'
import type { SessionSkillUse, TaskDetail } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Icon } from '@latch-code/ui'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { topicOwner, isPersonalChat, personalChat } from './chat.ts'
import { reachesHost } from './connection.ts'
import { useSessionSkills } from './useAgentData.ts'
import { useLearningWrites } from './useLearningWrites.ts'
import { WriteNotice } from './AgentForm.tsx'
import { workbenchDraftState } from './workbench.ts'
import { improvementDraft } from './improvementDraft.ts'
import { SkillFeedback } from './SkillFeedback.tsx'
const COPY = defineCopy(
  {
    details: '查看本次采用的技能与评价',
    uses: '本轮采用的技能',
    changes: '该 Agent 的技能更改',
    improve: '起草改进请求',
  },
  {
    details: 'View the skill and rating for this reply',
    uses: 'Skills used in this turn',
    changes: 'Skill changes for this Agent',
    improve: 'Draft improvement request',
  },
)

/** Never attach a use to a neighbouring turn when the source message is outside the loaded window. */
export function placeSkillUses(uses: readonly SessionSkillUse[], sessionId: string, messages: TaskDetail['messages']) {
  const target = new Map<string, SessionSkillUse[]>()
  const wanted = new Set(uses.map(u => u.messageId))
  const inputs = new Map(
    messages.filter(m => wanted.has(m.id) && m.role === 'user' && !m.steered && m.turn?.endedAt).map(m => [m.id, m.turnId]),
  )
  for (const use of uses) {
    if (use.sessionId !== sessionId || inputs.get(use.messageId) !== use.runId) continue
    const list = target.get(use.messageId)
    if (list) list.push(use)
    else target.set(use.messageId, [use])
  }
  return target
}

export function useTopicLearning(shell: ShellState, detail: TaskDetail | null, latestSegment = true) {
  const { snapshot, access, connection, refresh } = shell
  const candidate = topicOwner(detail?.summary)
  const previous = candidate && personalChat(snapshot, candidate)?.history?.some(chat => chat.sessionId === detail?.summary.id)
  const owner = candidate && detail && (previous || (isPersonalChat(snapshot, detail.summary) && !detail.summary.archived)) ? candidate : ''
  const sessionId = detail?.summary.id ?? ''
  const { read, reload, fresh } = useSessionSkills(snapshot, owner, sessionId)
  const uses = read.state === 'ready' ? read.value.uses : undefined
  const canRate = !!owner && access.scopes.has('run') && snapshot.device.dataScope === 'all'
  const writes = useLearningWrites(
    owner,
    snapshot.device.id,
    canRate && !!uses && (latestSegment || !!uses.length),
    useCallback(() => {
      reload()
      void refresh()
    }, [reload, refresh]),
  )
  const open = useRef(shell.openProfile)
  open.current = shell.openProfile
  const messages = detail?.messages
  const rows = useMemo(
    () => (uses?.length && messages ? placeSkillUses(uses, sessionId, messages) : undefined),
    [uses, sessionId, messages],
  )
  const disabled = !fresh || !reachesHost(connection) || writes.storageBlocked
  const draft = !previous && canRate && uses?.some(item => item.hasCorrection) ? workbenchDraftState(shell, owner) : undefined
  const improve = draft?.available && !draft.busy && connection === 'connected' ? shell.fillAgentDraft : undefined
  return useMemo(() => {
    if (!owner) return undefined
    const notice =
      writes.state && 'kind' in writes.state ? (
        <WriteNotice
          state={writes.state}
          onRetry={() => void writes.retry()}
          onReload={() => {
            writes.clear()
            reload()
          }}
          onAbandon={writes.abandonLearning}
        />
      ) : null
    if (!rows?.size && !notice) return undefined
    return (turns: readonly { key: string }[]) => {
      const placed = new Map<string, ReactNode>()
      let placedNotice = false
      const noticeId = writes.state?.write.body.useId
      for (const turn of turns) {
        const matches = rows?.get(turn.key)
        if (!matches) continue
        if (notice && matches.some(use => use.id === noticeId)) placedNotice = true
        placed.set(
          turn.key,
          <div className="agent-skill-feedback" key={'uses:' + turn.key} role="group" aria-label={COPY.uses}>
            {matches.map(use => (
              <div className="agent-use-entry" key={use.id}>
                <Button
                  variant="ghost"
                  size="xs"
                  className="agent-use-version"
                  title={COPY.details}
                  onClick={() => open.current(owner, { skillUse: use.id })}>
                  <Icon icon={BookOpen} size={14} />
                  <span>
                    <VisibleText text={use.name} />
                  </span>{' '}
                  V{use.version}
                  <Icon icon={ChevronRightGlyph} size={12} />
                </Button>
                {canRate && (
                  <SkillFeedback
                    key={use.revision}
                    owner={owner}
                    use={use}
                    writes={writes}
                    disabled={disabled}
                    quick={latestSegment && turn.key === turns.at(-1)?.key}
                  />
                )}
                {improve && use.hasCorrection && turn.key === turns.at(-1)?.key && (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={disabled || writes.saving || writes.held}
                    onClick={() => improve(owner, improvementDraft(use.name, use.version))}>
                    {COPY.improve}
                  </Button>
                )}
                {noticeId === use.id && notice}
              </div>
            ))}
          </div>,
        )
      }
      // One device-wide request is shared by the visible segments. Only the latest can host an unplaced notice,
      // and a known rating must never appear beside a different session's skill.
      const end = turns.at(-1)
      if (notice && !placedNotice && latestSegment && end && (!noticeId || uses?.some(use => use.id === noticeId))) {
        placed.set(
          end.key,
          <Fragment key={'learning:' + owner}>
            {placed.get(end.key)}
            <aside aria-label={COPY.changes}>{notice}</aside>
          </Fragment>,
        )
      }
      return placed
    }
  }, [owner, rows, uses, writes, disabled, canRate, reload, improve, latestSegment])
}
