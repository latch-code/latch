import { useCallback, useMemo, useRef, type ReactNode } from 'react'

import type { MemoryProposal, TaskDetail } from '@latch-code/protocol'
import { Button, HistoryGlyph, StatusWord } from '@latch-code/ui'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { topicOwner } from './chat.ts'
import { ProposalRow } from './ProposalRow.tsx'
import { ScheduleProposalRow } from './ScheduleProposalRow.tsx'
import { SkillProposalRow } from './SkillProposalRow.tsx'
import { proposalDraft } from './activity.ts'
import { effectWords, placeProposals } from './proposals.ts'
import { useProposals } from './useAgentData.ts'
import { useAgentWrites } from './useAgentWrites.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { reachesHost } from './connection.ts'

const COPY = defineCopy(
  {
    notSaved: '没有记下',
    remembered: (count: number) => (count === 1 ? '已记住' : `已记住 ${formatNumber(count)} 条`),
    openMemory: '查看记忆',
  },
  {
    notSaved: 'Couldn’t save',
    remembered: (count: number) => plural(count, { one: 'Remembered', other: 'Remembered {n} notes' }),
    openMemory: 'View memory',
  },
)

/**
 * The memory proposals of an open topic of 我的 Agent, each after the turn it came from: what the Transcript's `placed`
 * takes. Undefined outside 我的 Agent and while there are none.
 */
export function useTopicProposals(
  shell: Pick<ShellState, 'snapshot' | 'catalog' | 'connection' | 'access' | 'refresh' | 'openProfile'>,
  detail: TaskDetail | null,
): ((turns: ReadonlyArray<{ key: string }>) => ReadonlyMap<string, ReactNode>) | undefined {
  const owner = detail ? (topicOwner(detail.summary) ?? null) : null
  const { read, reload } = useProposals(shell.snapshot, owner)
  const { refresh } = shell
  const writes = useAgentWrites(
    useCallback(() => {
      reload()
      void refresh()
    }, [reload, refresh]),
  )
  const hasSession = owner !== null && detail !== null
  const sessionId = detail?.summary.id ?? ''
  const autoMemory = shell.catalog?.features?.agentAutoMemory === true
  const proposals = useMemo(
    () =>
      hasSession && 'value' in read && read.value
        ? read.value.proposals.filter(
            proposal => proposal.source.sessionId === sessionId && (!autoMemory || proposal.kind || proposal.automatic),
          )
        : [],
    [hasSession, read, sessionId, autoMemory],
  )
  // The person's 「记住…」 the Host did not keep: on its own turn, with why.
  const refusals: MemoryProposal[] = useMemo(
    () =>
      (detail?.memoryRefusals ?? []).map(refusal => ({
        id: `refused:${refusal.requestId}`,
        content: refusal.reason,
        origin: 'user',
        external: false,
        source: { sessionId, requestId: refusal.requestId },
        state: 'dismissed',
        createdAt: '',
        updatedAt: '',
      })),
    [detail?.memoryRefusals, sessionId],
  )
  const effect = effectWords(shell.catalog?.harnesses.find(harness => harness.id === detail?.summary.harnessId))
  const disabled = !reachesHost(shell.connection) || !shell.access.scopes.has('run')
  const schedulesOn = shell.catalog?.features?.automations === true
  const openProfileRef = useRef(shell.openProfile)
  openProfileRef.current = shell.openProfile
  const messages = detail?.messages
  return useMemo(() => {
    if (!hasSession || (!proposals.length && !refusals.length) || !messages || owner === null) return undefined
    return (turns: ReadonlyArray<{ key: string }>) =>
      new Map(
        [...placeProposals([...proposals, ...refusals], sessionId, messages, turns)].map(([key, items]) => [
          key,
          <div key={`proposals:${key}`} className="memory-proposals">
            {items.some(item => item.automatic) && (
              <Button
                className="memory-receipt"
                variant="ghost"
                size="sm"
                icon={HistoryGlyph}
                onClick={() => {
                  const memoryId = items.findLast(item => item.automatic)?.memoryId
                  openProfileRef.current(owner, memoryId ? { memoryId } : 'memory')
                }}>
                {COPY.remembered(items.filter(item => item.automatic).length)}
                <span className="sr-only">{COPY.openMemory}</span>
              </Button>
            )}
            {items
              .filter(item => !item.automatic)
              .map(proposal =>
                proposal.kind === 'schedule' ? (
                  <ScheduleProposalRow
                    key={proposal.id}
                    owner={owner}
                    proposal={proposal}
                    writes={writes}
                    disabled={disabled}
                    {...(schedulesOn
                      ? {
                          onOpen: () => {
                            openProfileRef.current(owner, 'schedules', {
                              proposalId: proposal.id,
                              draft: proposalDraft(proposal),
                              external: proposal.external,
                            })
                          },
                        }
                      : {})}
                  />
                ) : proposal.kind === 'skill' ? (
                  <SkillProposalRow
                    key={proposal.id}
                    owner={owner}
                    proposal={proposal}
                    writes={writes}
                    effect={effect}
                    disabled={disabled}
                  />
                ) : proposal.id.startsWith('refused:') ? (
                  <p key={proposal.id} className="memory-proposal-refused" role="status">
                    <StatusWord tone="failed">{COPY.notSaved}</StatusWord>
                    <span>{proposal.content}</span>
                  </p>
                ) : (
                  <ProposalRow key={proposal.id} owner={owner} proposal={proposal} writes={writes} effect={effect} disabled={disabled} />
                ),
              )}
          </div>,
        ]),
      )
  }, [hasSession, proposals, refusals, messages, owner, sessionId, writes, effect, disabled, schedulesOn])
}
