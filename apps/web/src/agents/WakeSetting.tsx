import { useCallback, useEffect, useState } from 'react'
import { GITHUB_LABEL_MAX, type AgentWakeOn, type GitHubWakeStatus } from '@latch-code/protocol'
import { Button, Collapse, Hint, StatusWord, SwitchRow, TextField } from '@latch-code/ui'
import { useApi } from '../core/hostScope.tsx'
import { currentAgentDataAuthority, registerAgentDataCache } from './useAgentData.ts'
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

let cachedWakeStatus: { authority: string; value: GitHubWakeStatus } | undefined
registerAgentDataCache(() => {
  cachedWakeStatus = undefined
})

/** How looking is going, read while an event is on: hydrates from cache and revalidates in background. */
function useWakeStatus(on: boolean): GitHubWakeStatus | undefined {
  const api = useApi()
  const authority = currentAgentDataAuthority()
  const [status, setStatus] = useState<GitHubWakeStatus | undefined>(() =>
    authority && cachedWakeStatus?.authority === api.scope + authority ? cachedWakeStatus.value : undefined,
  )
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await api<GitHubWakeStatus>('github/wakes', { signal })
        if (signal?.aborted) return
        const currentAuthority = currentAgentDataAuthority()
        if (currentAuthority) cachedWakeStatus = { authority: api.scope + currentAuthority, value: next }
        setStatus(next)
      } catch {
        if (!signal?.aborted) setStatus(undefined)
      }
    },
    [api],
  )
  useEffect(() => {
    if (!on) return
    const controller = new AbortController()
    void load(controller.signal)
    const again = () => {
      if (document.visibilityState === 'visible') void load()
    }
    document.addEventListener('visibilitychange', again)
    return () => {
      controller.abort()
      document.removeEventListener('visibilitychange', again)
    }
  }, [on, load])
  return on ? status : undefined
}

/**
 * 「自动开始」 › 「按事件」: three events on GitHub that start this Agent by themselves. Part of the Agent's form: the
 * switches edit its draft and are saved with it. They need GitHub on and a repository listed, which stand in another
 * group of the same form, so the reason they are off carries the way there.
 */
export function WakeSetting({
  agentId,
  draft,
  disabled,
  onChange,
  onLabelChange,
  onTurnOnGitHub,
  onAddRepo,
}: {
  agentId: string
  draft: WakeDraft
  disabled: boolean
  onChange(wakeOn: AgentWakeOn | undefined): void
  /** Separate text-editing handler so toggling switches saves immediately while typing a custom label waits for 保存. */
  onLabelChange?: (label: string) => void
  onTurnOnGitHub(): void
  onAddRepo(): void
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
      className={`agent-grant-wake-${event}`}
      title={title}
      description={hint}
      checked={wakeOn?.[event] !== undefined}
      disabled={disabled || !ready}
      onCheckedChange={on => onChange(toggleWake(draft.wakeOn, event, on))}
    />
  )
  return (
    <div className="agent-wakes">
      {!ready && (
        <p className="agent-wakes-reason">
          <span>{readiness === 'github-off' ? COPY.needsGitHub : COPY.needsRepo}</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            onClick={readiness === 'github-off' ? onTurnOnGitHub : onAddRepo}>
            {readiness === 'github-off' ? COPY.turnOnGitHub : COPY.addRepo}
          </Button>
        </p>
      )}
      <div className="agent-switch-card">
        {row('reviewRequested', COPY.review, COPY.reviewHint)}
        {row('ciFailed', COPY.ci, COPY.ciHint)}
        <div className="agent-wakes-issue">
          {row('issueLabel', COPY.issue, COPY.issueHint)}
          <Collapse open={wakeOn?.issueLabel !== undefined} lazy>
            <div className="agent-wakes-issue-field">
              <TextField
                label={COPY.label}
                value={wakeOn?.issueLabel ?? ''}
                disabled={disabled}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                maxLength={GITHUB_LABEL_MAX}
                {...(problem ? { error: problem } : { hint: COPY.labelSaved })}
                onKeyDown={event => {
                  // Inside the Agent's form: Enter in this field does not save the form.
                  if (event.key === 'Enter') event.preventDefault()
                }}
                onChange={event => {
                  if (onLabelChange) onLabelChange(event.target.value)
                  else onChange(withWakeLabel(draft.wakeOn, event.target.value))
                }}
              />
            </div>
          </Collapse>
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
