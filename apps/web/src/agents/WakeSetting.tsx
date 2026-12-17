import { useCallback, useEffect, useState } from 'react'
import { GITHUB_LABEL_MAX, type AgentWakeOn, type GitHubWakeStatus } from '@latch-code/protocol'
import { Button, Hint, StatusWord, SwitchRow, TextField } from '@latch-code/ui'
import { api } from '../core/api.ts'
import {
  WAKE_COPY as COPY,
  toggleWake,
  wakeLabelProblem,
  wakeReadiness,
  wakeStateLine,
  withWakeLabel,
  type WakeDraft,
  type WakeEvent,
} from './wakes.ts'

/** How looking is going, read while an event is on: when the section shows and when the person comes back to the page. */
function useWakeStatus(on: boolean): GitHubWakeStatus | undefined {
  const [status, setStatus] = useState<GitHubWakeStatus>()
  const load = useCallback(async () => {
    try {
      setStatus(await api<GitHubWakeStatus>('github/wakes'))
    } catch {
      setStatus(undefined)
    }
  }, [])
  useEffect(() => {
    if (!on) return
    void load()
    const again = () => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', again)
    return () => document.removeEventListener('visibilitychange', again)
  }, [on, load])
  return on ? status : undefined
}

/**
 * 「什么时候叫醒它」: three events on GitHub that start this Agent by themselves. Part of the Agent's form: the switches
 * edit its draft and are saved with it. They need GitHub on and a repository listed, both just above in the same form.
 */
export function WakeSetting({
  agentId,
  draft,
  disabled,
  onChange,
  onTurnOnGitHub,
}: {
  agentId: string
  draft: WakeDraft
  disabled: boolean
  onChange(wakeOn: AgentWakeOn | undefined): void
  onTurnOnGitHub(): void
}) {
  const readiness = wakeReadiness(draft)
  const ready = readiness === 'ready'
  // Shown off while they cannot apply; what the person chose comes back with GitHub and a repository.
  const wakeOn = ready ? draft.wakeOn : undefined
  const status = useWakeStatus(ready && wakeOn !== undefined)
  const line = wakeStateLine(status, agentId, draft)
  const problem = wakeLabelProblem(draft)
  const row = (event: WakeEvent, title: string, hint: string) => (
    <SwitchRow
      title={title}
      description={hint}
      tooltip={hint}
      checked={wakeOn?.[event] !== undefined}
      disabled={disabled || !ready}
      onCheckedChange={on => onChange(toggleWake(draft.wakeOn, event, on))}
    />
  )
  return (
    <div className="agent-wakes">
      <p className="agent-wakes-lead">
        <span>{COPY.lead}</span>
        <Hint label={COPY.limitsBrief}>{COPY.limitsDetail}</Hint>
      </p>
      {!ready && (
        <p className="agent-wakes-reason">
          <span>{readiness === 'github-off' ? COPY.needsGitHub : COPY.needsRepo}</span>
          {readiness === 'github-off' && (
            <Button type="button" variant="ghost" size="xs" disabled={disabled} onClick={onTurnOnGitHub}>
              {COPY.turnOnGitHub}
            </Button>
          )}
        </p>
      )}
      <div className="agent-switch-card">
        {row('reviewRequested', COPY.review, COPY.reviewHint)}
        {row('ciFailed', COPY.ci, COPY.ciHint)}
        <div className="agent-wakes-issue">
          {row('issueLabel', COPY.issue, COPY.issueHint)}
          {wakeOn?.issueLabel !== undefined && (
            <TextField
              label={COPY.label}
              value={wakeOn.issueLabel}
              disabled={disabled}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              maxLength={GITHUB_LABEL_MAX}
              {...(problem ? { error: problem } : {})}
              onKeyDown={event => {
                // Inside the Agent's form: Enter in this field does not save the form.
                if (event.key === 'Enter') event.preventDefault()
              }}
              onChange={event => onChange(withWakeLabel(draft.wakeOn, event.target.value))}
            />
          )}
        </div>
      </div>
      {line && (
        <p className="agent-wakes-state">
          <Hint label={<StatusWord tone="warn">{line.label}</StatusWord>}>{line.detail}</Hint>
        </p>
      )}
    </div>
  )
}
