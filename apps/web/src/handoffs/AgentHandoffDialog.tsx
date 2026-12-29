import { useEffect, useMemo, useState } from 'react'
import { Dialog, InlineNotice, Tooltip } from '@latch-code/ui'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { AgentDispatch } from '../agents/AgentDispatch.tsx'
import { dutyLine } from '../agents/model.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { hostNow } from '../core/hostClock.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { SHOWN_TIES, tieWords } from '../shell/projectAgents.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { agentTakers, endAgentHandoff, noteHandedOver, useAgentHandoffAsk, type AgentHandoffAsk, type AgentTaker } from './agentHandoff.ts'

const COPY = defineCopy(
  {
    title: '交给 Agent',
    hint: '只带去下一步里写的说明，这个会话照常保留。',
    hintApart: '只带去下一步里写的说明，这个会话照常保留，没提交的改动也留在它的工作树里。',
    secret: '选中的文字或草稿里可能有凭据，没有带上。',
    none: '现在没有能接任务的 Agent。',
  },
  {
    title: 'Hand to an Agent',
    hint: 'Takes only the description from the next step. This session stays as it is.',
    hintApart:
      'Takes only the description from the next step. This session stays as it is, and so do the uncommitted changes in its worktree.',
    secret: 'The selection or the draft may hold credentials, so it was left out.',
    none: 'No Agent can take a task now.',
  },
)

/** 交给 Agent: who takes over, then the panel every task of an Agent starts from. */
export function AgentHandoffDialog({ shell }: { shell: ShellState }) {
  const api = useApi()
  const asked = useAgentHandoffAsk()
  // Each computer's workbench draws its own: the session and the Agents are that Host's.
  const mine = asked?.scope === api.scope ? asked : null
  const stale = !!mine && mine.authority !== snapshotAuthority(shell.snapshot)
  useEffect(() => {
    if (stale) endAgentHandoff()
  }, [stale])
  return mine && !stale ? <Handoff key={mine.sessionId} shell={shell} ask={mine} /> : null
}

function Handoff({ shell, ask }: { shell: ShellState; ask: AgentHandoffAsk }) {
  const api = useApi()
  // Named when chosen: the Host may hold its list of Agents back by the time the task has started.
  const [taker, setTaker] = useState<Pick<AgentTaker['agent'], 'id' | 'name'>>()
  const { access, catalog, coarse, connection, snapshot, composerRef } = shell
  const takers = useMemo(
    () => agentTakers({ access, catalog, connection, snapshot }, ask.projectId, hostNow(api)),
    [access, catalog, connection, snapshot, ask.projectId, api],
  )
  const hint = ask.worktree ? COPY.hintApart : COPY.hint
  const close = () => {
    endAgentHandoff()
    // The dialog gives the focus back to the menu it was opened from. From the palette there is none, so it lands in the
    // input, except where that would bring up a touch keyboard.
    if (coarse) return
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) composerRef.current?.focus({ preventScroll: true })
    })
  }
  return (
    <>
      <Dialog open className="agent-handoff-dialog" title={COPY.title} onClose={close}>
        {ask.secret && <InlineNotice tone="warn">{COPY.secret}</InlineNotice>}
        {takers.length ? (
          <ul className="item-pick-list" aria-label={COPY.title}>
            {takers.map(({ agent, ties, reason }) => {
              const line = reason ?? dutyLine(agent)
              return (
                <li key={agent.id}>
                  <Tooltip content={reason === undefined ? hint : undefined}>
                    <button
                      type="button"
                      className="item-pick-option"
                      data-agent-taker={agent.id}
                      aria-haspopup="dialog"
                      aria-disabled={reason === undefined ? undefined : true}
                      onClick={() => {
                        if (reason === undefined) setTaker(agent)
                      }}>
                      <AgentAvatar avatar={agent.avatar} size={24} still />
                      <span className="item-pick-person">
                        <strong>
                          <VisibleText text={agent.name} />
                        </strong>
                        {line && (
                          <small data-reason={reason === undefined ? undefined : ''}>
                            <VisibleText text={line} />
                          </small>
                        )}
                      </span>
                      {ties.length > 0 && <span className="item-pick-meta">{ties.slice(0, SHOWN_TIES).map(tieWords).join(' · ')}</span>}
                    </button>
                  </Tooltip>
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="item-pick-empty">{COPY.none}</p>
        )}
      </Dialog>
      {/* Over the list, which stays: leaving it without a task leads back to who takes over. */}
      {taker && (
        <AgentDispatch
          key={taker.id}
          shell={shell}
          owner={taker.id}
          away
          blocked={false}
          task={{ goal: ask.goal, projectId: ask.projectId, attached: ask.attached, inFolder: !ask.worktree }}
          onStarted={handoff => {
            noteHandedOver(ask, { handoff, agentId: taker.id, name: taker.name })
            close()
          }}
          onClose={() => setTaker(undefined)}
        />
      )}
    </>
  )
}
