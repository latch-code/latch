import { useCallback, useEffect, useRef, useState } from 'react'
import { useMounted } from '../hooks/useMounted.ts'

import type { HarnessLogin, HarnessLoginCheck, TaskDetail } from '@latch-code/protocol'
import { Button, ICON_STROKE, Icon, AlertGlyph, CircleCheckGlyph, WarningGlyph } from '@latch-code/ui'
import { phaseText, runEndLine, runStatus, type LivePhaseOptions, type RunMessageFacts, type RunStatus } from '../conversation.ts'
import { ApiError, isUncertain } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { RECOVERY_COPY } from '../core/securityCopy.ts'
import { attend, checkSettle } from '../core/attend.ts'
import { useHostNow, useTicker } from '../core/hostClock.ts'
import { HarnessLoginSteps } from '../components/HarnessLogin.tsx'
import type { LoginSurface } from '../panel/terminal/loginRuns.ts'
import { personStatus } from '../agents/personWords.ts'
import { silentWords } from '../sessions.ts'
import { VisibleText } from '../components/VisibleText.tsx'

const COPY = defineCopy(
  { view: '查看', checked: '已核对', retry: '重试', keepWaiting: '继续等', pickUp: '继续' },
  { view: 'View', checked: 'Checked', retry: 'Retry', keepWaiting: 'Keep waiting', pickUp: 'Continue' },
)

/** The words change at most once a second; waiting on a person, stopping, and showing/hiding the line do not wait. */
function useHeldStatus(status: RunStatus): RunStatus {
  const [shown, setShown] = useState(status)
  const latest = useRef(status)
  latest.current = status
  const key = `${status.tone}\n${status.text}`
  const shownKey = `${shown.tone}\n${shown.text}`
  const urgent = status.tone !== 'plain' || status.text === phaseText({ kind: 'cancelling' }, '') || status.inHeader !== shown.inHeader
  useEffect(() => {
    if (key === shownKey) return undefined
    const timer = setTimeout(
      () => {
        setShown(latest.current)
      },
      urgent ? 0 : 1000,
    )
    return () => {
      clearTimeout(timer)
    }
  }, [key, shownKey, urgent])
  return key === shownKey || urgent ? status : shown
}

/**
 * The same line as a helper says it: the plain line's words from the event that runs (在想, 在跑命令, 在用 …), silence as
 * 没有动静, and the rest (a request it does not support, a stop) as they are.
 */
export function personRunStatus(status: RunStatus, detail: TaskDetail, opts: LivePhaseOptions): RunStatus {
  if (status.noOutput) return detail.summary.live ? { ...status, text: silentWords(detail.summary.live, opts.hostNow) } : status
  if (status.tone === 'plain' || status.tone === 'quiet') return { ...status, text: personStatus(detail, opts).words }
  return status
}

export interface StatusLineProps {
  detail: TaskDetail
  harness: string
  /** A helper's conversation: what it is doing in a person's words (agents/personWords.ts), never the model. */
  person?: boolean
  cancelling: boolean
  approvals: number
  messageFacts?: RunMessageFacts
  /** An older Host's run: when this page saw it start (`Date.now()`); the line counts from it on its own tick. */
  fallbackStart?: number
  /** The connection is down: nothing is known to move, so the line says when it last knew. */
  frozenAt?: number
  onView?: (messageId: string) => void
}

/**
 * The line under a running turn, drawn only for what the title row does not say: an agent that is starting, and a run
 * that continues without new output. Running and stopping are the title row's; waiting on the person
 * is the card's.
 */
export function StatusLine({
  detail,
  harness,
  person = false,
  cancelling,
  approvals,
  messageFacts,
  fallbackStart,
  frozenAt,
  onView,
}: StatusLineProps) {
  const api = useApi()
  const [keepingWait, setKeepingWait] = useState(false)
  const [keptThresholdKey, setKeptThresholdKey] = useState<string>()
  useTicker(frozenAt === undefined ? 'second' : false)
  const now = useHostNow()
  const fallbackElapsed = fallbackStart === undefined ? undefined : Math.max(0, Date.now() - fallbackStart)
  const said = runStatus(detail, {
    cancelling,
    approvals,
    hostNow: now,
    harness,
    ...(messageFacts ? { messageFacts } : {}),
    ...(fallbackElapsed !== undefined ? { fallbackElapsed } : {}),
  })
  const status = useHeldStatus(
    person ? personRunStatus(said, detail, { cancelling, approvals, hostNow: now, ...(messageFacts ? { messageFacts } : {}) }) : said,
  )
  // Offline, the banner says so and the sidebar row has 上次确认: nothing about the run is claimed here meanwhile.
  if (frozenAt !== undefined) return null
  // The title row says the running state once, with its clock; here it is only announced.
  // A helper's frame names what it does but not that it is stopping, so that stays here.
  const stoppingHelper = person && (cancelling || detail.activity?.phase === 'cancelling')
  if (status.tone === 'quiet' || (status.inHeader && !stoppingHelper)) {
    return (
      <p role="status" aria-live="polite" className="sr-only">
        {status.text}
      </p>
    )
  }
  const live = detail.summary.live
  const thresholdKey =
    live?.silent === true && live.silenceThresholdMs !== undefined
      ? `${detail.summary.id}:${live.runId}:${live.silenceThresholdMs}`
      : undefined
  const canKeepWaiting = Boolean(status.noOutput && thresholdKey && keptThresholdKey !== thresholdKey)
  return (
    <div className={`status-line is-${status.tone}`}>
      {status.tone === 'amber' && <Icon icon={WarningGlyph} size={14} />}
      <span role="status" aria-live="polite">
        <VisibleText text={status.text} />
      </span>
      {canKeepWaiting && live && thresholdKey && (
        <Button
          size="xs"
          variant="secondary"
          loading={keepingWait}
          onClick={() => {
            setKeepingWait(true)
            void api(`tasks/${encodeURIComponent(detail.summary.id)}/keep-waiting`, {
              method: 'POST',
              body: { runId: live.runId, thresholdMs: live.silenceThresholdMs },
            })
              .then(() => {
                setKeptThresholdKey(thresholdKey)
              })
              .catch(() => {})
              .finally(() => {
                setKeepingWait(false)
              })
          }}>
          {COPY.keepWaiting}
        </Button>
      )}
      {status.viewMessageId && (
        <button
          type="button"
          className="status-view"
          onClick={() => {
            onView?.(status.viewMessageId!)
          }}>
          {COPY.view}
        </button>
      )}
    </div>
  )
}

const CHECK_TRIES = 4
const pause = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms)
  })

/**
 * 已核对 for the settlement on screen: busy until the Host answers. A request whose result is unknown (a timeout, a lost
 * connection) is sent again as it was, a few times; the Host answers a marker it already wrote as it is. Once it
 * answers, the button stays away until the session's place changes.
 */
function useUnknownCheck(summary: TaskDetail['summary'], onError: ((error: unknown) => void) | undefined) {
  const api = useApi()
  const settle = checkSettle(summary)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState<string>()
  const alive = useMounted()
  const id = summary.id
  const run = useCallback(() => {
    if (settle === undefined || busy) return
    setBusy(true)
    void (async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          await attend(api, id, { settle, checked: true })
          if (alive.current) setSent(`${id}\n${settle}`)
          break
        } catch (cause) {
          if (isUncertain(cause) && attempt < CHECK_TRIES && alive.current) {
            await pause(1000 * 2 ** attempt)
            continue
          }
          // A newer settlement has replaced this one: its own line comes with it.
          if (alive.current && !(cause instanceof ApiError && cause.code === 'attend-stale')) onError?.(cause)
          break
        }
      }
      if (alive.current) setBusy(false)
    })()
  }, [id, settle, busy, onError, api])
  return { busy, run, sent: settle !== undefined && sent === `${id}\n${settle}` }
}

/**
 * The line that stays under a turn whose run ended without a plain answer: what happened, what nobody can vouch for, and
 * what to do about it.
 */
export function RunEndNote({
  summary,
  harness,
  onRetry,
  onPickUp,
  onContinue,
  login,
  shown,
  canCheck = false,
  onError,
}: {
  summary: TaskDetail['summary']
  harness: string
  /** This device may run sessions: 已核对 is offered while the Host holds the session for unknown results. */
  canCheck?: boolean
  onError?: (error: unknown) => void
  /** The IDs of the turn's rows: a call shown there is not listed again. */
  shown?: ReadonlySet<string>
  onRetry?: () => void
  /** Goes on with the turn that was cut off, where it got somewhere. */
  onPickUp?: () => void
  onContinue?: () => void
  /** How to log in, when this run ended for want of it. */
  login?: { harnessId: string; account?: boolean | undefined; login: HarnessLogin; surface: LoginSurface } | undefined
}) {
  const api = useApi()
  const end = summary.runEnd
  const refused = end?.reason === 'login-required'
  // The run the Harness answered for: a later one refused the same way starts over with the command.
  const [loggedInAt, setLoggedInAt] = useState<string>()
  const endedAt = end?.at
  const onLoggedIn = useCallback(() => {
    setLoggedInAt(endedAt)
  }, [endedAt])
  const checkLoginInNote = useCallback(async () => {
    if (!login?.login.checkable) return undefined
    const reply = await api<HarnessLoginCheck>(`harnesses/${encodeURIComponent(login.harnessId)}/login-status`, {
      method: 'POST',
      body: { fresh: true },
    }).catch(() => undefined)
    if (reply?.status === 'authenticated') onLoggedIn()
    return reply?.status
  }, [api, login?.harnessId, login?.login.checkable, onLoggedIn])
  const loggedIn = refused && loggedInAt !== undefined && loggedInAt === endedAt
  const check = useUnknownCheck(summary, onError)
  const line = runEndLine(summary, harness, shown, loggedIn)
  if (!line) return null
  const Glyph = line.tone === 'plain' ? CircleCheckGlyph : AlertGlyph
  return (
    <div className={`run-end is-${line.tone}`}>
      <div className="run-end-line">
        <Glyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
        <span>{line.text}</span>
        {line.check && canCheck && !check.sent && (
          <Button size="xs" variant="secondary" loading={check.busy} onClick={check.run}>
            {COPY.checked}
          </Button>
        )}
        {line.retry && onPickUp && !refused && (
          <Button size="xs" variant="secondary" onClick={onPickUp}>
            {COPY.pickUp}
          </Button>
        )}
        {line.retry && onRetry && (
          // Logged in, sending again is the one thing left to do; it is still the person who sends.
          <Button size="xs" variant={loggedIn ? 'primary' : 'secondary'} onClick={onRetry}>
            {COPY.retry}
          </Button>
        )}
        {onContinue && !refused && (
          <Button size="xs" variant="secondary" onClick={onContinue}>
            {RECOVERY_COPY.continueInNew}
          </Button>
        )}
      </div>
      {/* Without a command the turn's own note already says how to sign in. */}
      {refused && !loggedIn && login && (login.login.command !== undefined || login.login.methods) && (
        <HarnessLoginSteps {...login} {...(login.login.checkable ? { onCheck: checkLoginInNote } : {})} onLoggedIn={onLoggedIn} />
      )}
      {line.unknown.length > 0 && (
        <ul className="run-end-list">
          {line.unknown.map(name => (
            <li key={name}>
              <VisibleText text={name} />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
