import type { AgentReachDecide, AgentReachDecision, AgentReachRequest } from '@latch-code/protocol'
import { Button, Icon, MessageGlyph, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { sourceChipLabel } from './conversationSource.ts'
import { REACH_COPY, reachDecisions, reachRequestChip, reachRequestTitle } from './reach.ts'
import { writeFor, type AgentWrites } from './useAgentWrites.ts'

/**
 * 「周敏 想找它」: one outside request held because its sender is not on the Agent's list. The line is outside content
 * and says so in amber; nothing starts until the owner presses a decision and the Host answers. No button is primary:
 * taking it once is the quiet default, and all three wrap under the text on a phone.
 */
export function ReachRequestRow({
  owner,
  request,
  revision,
  listed,
  writes,
  disabled,
}: {
  owner: string
  request: AgentReachRequest
  /** The Agent's revision, which adding to its list is checked against. */
  revision: number
  /** The Agent still keeps a list, so a person can be added to it. */
  listed: boolean
  writes: AgentWrites
  /** This device cannot write now (offline, no scope). */
  disabled: boolean
}) {
  const keyOf = (decision: AgentReachDecision) => `reach:${request.id}:${decision}`
  const decisions = reachDecisions(request, listed)
  const own = decisions.map(decision => writeFor(writes.state, keyOf(decision))).find(Boolean) ?? null
  const sending = own && 'phase' in own && own.phase === 'saving' ? own.write.key : undefined
  const locked = disabled || writes.saving || writes.held
  const chip = reachRequestChip(request)
  const title = reachRequestTitle(request)
  const decide = (decision: AgentReachDecision) => {
    const body: Omit<AgentReachDecide, 'requestId'> = { decision, ...(decision === 'add' ? { baseRevision: revision } : {}) }
    void writes.run(keyOf(decision), `custom-agents/${encodeURIComponent(owner)}/reach/${encodeURIComponent(request.id)}`, 'POST', body)
  }
  return (
    <section className="reach-request" role="group" aria-label={title} data-reach-request={request.id}>
      <div className="reach-request-text">
        <span className="reach-request-title">
          <VisibleText text={title} />
        </span>
        <span className="reach-request-meta">
          <span className="source-chip" data-source-chip={chip.service}>
            <Icon icon={MessageGlyph} size={12} />
            <VisibleText text={sourceChipLabel(chip)} />
          </span>
          <StatusWord tone="warn">{REACH_COPY.outside}</StatusWord>
        </span>
        <p className="reach-request-line">
          <VisibleText text={request.line} />
        </p>
        {request.refused && !own && (
          <p className="reach-request-refused">
            <VisibleText text={REACH_COPY.refused(request.refused)} />
          </p>
        )}
      </div>
      <div className="reach-request-actions">
        {decisions.map(decision => (
          <Button
            key={decision}
            size="sm"
            variant={decision === 'once' ? 'secondary' : 'ghost'}
            disabled={locked}
            loading={sending === keyOf(decision)}
            onClick={() => {
              decide(decision)
            }}>
            {REACH_COPY[decision]}
          </Button>
        ))}
      </div>
      {own && 'kind' in own && <WriteNotice state={own} onRetry={() => void writes.retry()} />}
    </section>
  )
}
