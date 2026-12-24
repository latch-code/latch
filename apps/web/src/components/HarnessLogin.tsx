import { useCallback, useEffect, useRef, useState } from 'react'

import {
  settleLogin,
  type AgentProbeResult,
  type HarnessInfo,
  type HarnessLogin,
  type HarnessLoginCheck,
  type HarnessLoginStatus,
} from '@latch-code/protocol'
import { AlertGlyph, Button, CircleCheckGlyph, CopyButton, Icon, InlineNotice, RefreshGlyph, Spinner, TerminalGlyph } from '@latch-code/ui'
import { type HostApi, inlineError } from '../core/api.ts'
import { storageScope, type HostRef } from '../core/apiHost.ts'
import { useScopedComputerName } from '../core/hostRegistry.tsx'
import { useApi } from '../core/hostScope.tsx'
import { readHarnessCatalogue, readNeedsLogin } from '../composer/harnessCatalogue.tsx'
import { loginRuns, useLoginRun, type LoginRunState, type LoginSurface } from '../panel/terminal/loginRuns.ts'
import { VisibleText } from './VisibleText.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { storageGet, storageSet } from '../preferences.ts'

const COPY = defineCopy(
  {
    expiresOn: (date: Date) => `${formatNumber(date.getMonth() + 1)} 月 ${formatNumber(date.getDate())} 日`,
    loggingIn: '登录中',
    loggedIn: '已登录',
    ended: '已结束',
    failed: '失败',
    copy: '复制登录命令',
    terminal: '在终端里登录',
    comeBack: '登录后回到这里',
    runHere: (computer: string) => `在 ${computer} 的终端里运行这条命令。`,
    check: '重新检查',
    login: '登录',
    notLoggedIn: (name: string) => `${name} 还没登录`,
    fromConnection: '按最近一次连接判断',
    expires: (value1: string | number, value2: string | number) => `${value1} 的登录 ${value2}到期`,
    closeNotice: '关闭提示',
  },
  {
    expiresOn: (date: Date) => new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(date),
    loggingIn: 'Logging in',
    loggedIn: 'Logged in',
    ended: 'Ended',
    failed: 'Failed',
    copy: 'Copy login command',
    terminal: 'Log in in Terminal',
    comeBack: 'Come back here after logging in',
    runHere: (computer: string) => `Run this command in a terminal on ${computer}.`,
    check: 'Check again',
    login: 'Login',
    notLoggedIn: (name: string) => `You’re not logged in to ${name}`,
    fromConnection: 'Based on the last connection',
    expires: (value1: string | number, value2: string | number) => `${value1} login expires on ${value2}`,
    closeNotice: 'Dismiss notice',
  },
)

/** The harness's own CLI warns this long before a stored login ends; the page says so as early. */
const ENDS_SOON_MS = 10 * 24 * 60 * 60_000
/** Final reminder window: closing an earlier notice brings it back once the login ends within a day. */
const ENDS_IMMINENT_MS = 24 * 60 * 60_000
/** Drop stored dismissals long after their login ended so storage stays bounded. */
const DISMISSAL_RETENTION_MS = 30 * 24 * 60 * 60_000
const MAX_DISMISSALS = 64

export type LoginExpiryStage = 'soon' | 'imminent'

export interface LoginExpiryDismissal {
  expiresAt: string
  stage: LoginExpiryStage
}

type LoginExpiryDismissals = Record<string, LoginExpiryDismissal>

/** `11 月 12 日`, the day a login ends. */
export function loginEndDay(expiresAt: string): string {
  const date = new Date(expiresAt)
  return Number.isFinite(date.getTime()) ? COPY.expiresOn(date) : ''
}

/** Which warning window a stored login's expiry falls into: early (`soon`, under 10 days) or final (`imminent`, under 24h or past). */
export function loginExpiryStage(expiresAt: string | undefined, now = Date.now()): LoginExpiryStage | undefined {
  const at = expiresAt ? Date.parse(expiresAt) : Number.NaN
  if (!Number.isFinite(at)) return undefined
  const remaining = at - now
  if (remaining >= ENDS_SOON_MS) return undefined
  return remaining < ENDS_IMMINENT_MS ? 'imminent' : 'soon'
}

/** A stored login that ends within the warning window, or already has. */
export function loginEndsSoon(expiresAt: string | undefined, now = Date.now()): boolean {
  return loginExpiryStage(expiresAt, now) !== undefined
}

/** Dismissed expiry warnings for one Host, keyed by harness ID. */
export const loginExpiryNoticeKey = (api: HostRef, hostId: string) => `latch.login-expiry-notice.${storageScope(api)}.${hostId}`

function parseLoginExpiryDismissals(raw: string | null): LoginExpiryDismissals {
  try {
    const value: unknown = JSON.parse(raw ?? 'null')
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
    const entries: Array<[string, LoginExpiryDismissal]> = []
    for (const [id, item] of Object.entries(value)) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const expiresAt = 'expiresAt' in item ? item.expiresAt : undefined
      const stage = 'stage' in item ? item.stage : undefined
      if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt))) continue
      if (stage !== 'soon' && stage !== 'imminent') continue
      entries.push([id, { expiresAt, stage }])
    }
    return Object.fromEntries(entries)
  } catch {
    return {}
  }
}

export function readLoginExpiryDismissals(api: HostRef, hostId: string): LoginExpiryDismissals {
  return parseLoginExpiryDismissals(storageGet(loginExpiryNoticeKey(api, hostId)))
}

export function writeLoginExpiryDismissal(
  api: HostRef,
  hostId: string,
  current: LoginExpiryDismissals,
  harnessId: string,
  dismissal: LoginExpiryDismissal,
  now = Date.now(),
): LoginExpiryDismissals {
  const merged = { ...readLoginExpiryDismissals(api, hostId), ...current }
  const entries = Object.entries(merged).filter(([id, item]) => {
    if (id === harnessId) return false
    const at = Date.parse(item.expiresAt)
    return Number.isFinite(at) && at + DISMISSAL_RETENTION_MS > now
  })
  entries.push([harnessId, dismissal])
  const next = Object.fromEntries(entries.slice(-MAX_DISMISSALS))
  storageSet(loginExpiryNoticeKey(api, hostId), JSON.stringify(next))
  return next
}

/**
 * Whether the expiry notice for `expiresAt` at `stage` was already closed: closing an early (`soon`) warning hides it
 * until the final 24h (`imminent`) window; closing the final reminder hides it for the rest of this login.
 */
export function loginExpiryDismissed(dismissal: LoginExpiryDismissal | undefined, expiresAt: string, stage: LoginExpiryStage): boolean {
  if (!dismissal || dismissal.expiresAt !== expiresAt) return false
  return stage === 'soon' || dismissal.stage === 'imminent'
}

/**
 * The last test start found no login while the program's own check says there is one, as when a stored login is no longer
 * accepted: a session would be refused, so the page treats it as a login to redo.
 */
export function loginDoubted(status: HarnessLoginCheck['status'] | undefined, probe: Pick<AgentProbeResult, 'login'> | undefined): boolean {
  return status === 'authenticated' && probe?.login === 'unauthenticated'
}

/** `pushed`: what a running process had pushed when the page asked, which the Host's answer already took into account. */
interface AskedLogin {
  value: HarnessLoginCheck
  pushed: HarnessLogin['reported']
}

/** The Host's answer, unless a running process pushed something since; before any answer, the push alone. */
export function shownLogin(asked: AskedLogin | undefined, reported: HarnessLogin['reported']): Partial<HarnessLoginCheck> {
  if (asked) return settleLogin(asked.value, asked.pushed, reported)
  return reported
    ? {
        status: reported.status,
        ...(reported.label ? { label: reported.label } : {}),
        ...(reported.observed ? { observed: true as const } : {}),
      }
    : {}
}

/** Asks the Host what the harness says about its login; no answer is undefined. */
function askLogin(api: HostApi, harnessId: string, fresh: boolean): Promise<HarnessLoginCheck | undefined> {
  return api<HarnessLoginCheck>(`harnesses/${encodeURIComponent(harnessId)}/login-status`, {
    method: 'POST',
    body: fresh ? { fresh } : {},
  }).catch(() => undefined)
}

/**
 * What a row says of a login command run in a Latch terminal. A command that left with code 0 only ended: the harness
 * itself says whether that was a login (`verdict`, undefined until it answered), and one that cannot say stays 已结束.
 */
function loginRunVerdict(
  state: LoginRunState | undefined,
  verdict: { asked: boolean; status?: HarnessLoginStatus | undefined },
): 'loggingIn' | 'loggedIn' | 'ended' | 'failed' | undefined {
  if (state === undefined) return undefined
  if (state === 'running') return 'loggingIn'
  if (state === 'failed') return 'failed'
  if (!verdict.asked) return 'loggingIn'
  if (verdict.status === 'authenticated') return 'loggedIn'
  return verdict.status === 'unauthenticated' ? undefined : 'ended'
}

export function loginRunWord(state: LoginRunState | undefined, verdict: { asked: boolean; status?: HarnessLoginStatus | undefined }) {
  const result = loginRunVerdict(state, verdict)
  return result && COPY[result]
}

/**
 * What the harness says about its login: the Host's answer, asked once when it is chosen and again each time this window
 * comes back, since logging in happens in another, or a newer push from a running process of it. Anything but a clear
 * answer stays `unknown` and the page says nothing.
 *
 * `probe`: the last test start, which runs the program too. One that ends while the page is open and reads the login
 * otherwise than shown is newer, so the Host is asked again.
 */
export function useLoginStatus(
  harness: Pick<HarnessInfo, 'id' | 'login'> | undefined,
  allowed: boolean,
  probe?: Pick<AgentProbeResult, 'checkedAt' | 'login'>,
) {
  const api = useApi()
  const [answer, setAnswer] = useState<AskedLogin & { id: string }>()
  const [pending, setPending] = useState(false)
  const id = allowed && harness?.login?.checkable ? harness.id : undefined
  const reported = harness?.login?.reported
  const pushed = useRef(reported)
  useEffect(() => {
    pushed.current = reported
  }, [reported])
  // Only the latest question's reply is shown: an earlier one may have been answered before the login changed.
  const asked = useRef(0)
  const check = useCallback(
    async (fresh = false): Promise<HarnessLoginStatus | undefined> => {
      if (!id) return undefined
      const then = pushed.current
      const round = ++asked.current
      setPending(true)
      try {
        const reply = await askLogin(api, id, fresh)
        if (reply && round === asked.current) setAnswer({ id, value: reply, pushed: then })
        return reply?.status
      } finally {
        if (round === asked.current) setPending(false)
      }
    },
    [api, id],
  )
  useEffect(() => {
    void check()
  }, [check])
  const settled = answer?.id === id
  const shown = shownLogin(settled ? answer : undefined, reported)
  // For an uncheckable harness with no runtime observation yet, a test start's explicit verdict still stands.
  const status = shown.status ?? (!id && (probe?.login === 'authenticated' || probe?.login === 'unauthenticated') ? probe.login : undefined)
  const { label, expiresAt } = shown
  const observed = shown.observed === true
  const probedAt = probe?.checkedAt
  const probed = probe?.login
  const seenProbe = useRef(probedAt)
  useEffect(() => {
    if (probedAt === seenProbe.current) return
    seenProbe.current = probedAt
    if ((probed === 'authenticated' || probed === 'unauthenticated') && probed !== status) void check(true)
  }, [check, probed, probedAt, status])
  useEffect(() => {
    if (!id || !settled || status === 'authenticated') return
    const again = () => {
      void check(true)
    }
    window.addEventListener('focus', again)
    return () => {
      window.removeEventListener('focus', again)
    }
  }, [check, id, settled, status])
  const loading = Boolean(id && pending && !settled && status === undefined)
  return { status, label, expiresAt, observed, loading, check }
}

/**
 * One way to log in: the command as a person would type it, and on this computer a terminal that runs it: one of Latch's
 * own, or where the Host offers this device none, the default terminal app.
 */
function LoginCommand({
  harnessId,
  account,
  command,
  method,
  name,
  surface,
  onEnded,
}: {
  harnessId: string
  account: boolean
  command: string
  /** One the harness advertised; absent for the preset's own command. */
  method?: string
  name?: string
  surface: LoginSurface
  /** The command left with code 0: asks the harness whether it is logged in now. */
  onEnded: () => Promise<HarnessLoginStatus | undefined>
}) {
  const api = useApi()
  const run = useLoginRun(harnessId, method)
  const [opened, setOpened] = useState(false)
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  /** What the harness said after a command ended, by that command's terminal. */
  const [verdict, setVerdict] = useState<{ terminalId: string; status: HarnessLoginStatus | undefined }>()
  const asked = useRef<string | undefined>(undefined)
  const ended = useRef(onEnded)
  useEffect(() => {
    ended.current = onEnded
  }, [onEnded])
  const terminalId = run?.terminal.id
  const state = run?.state
  useEffect(() => {
    if (state !== 'ended' || terminalId === undefined || asked.current === terminalId) return
    asked.current = terminalId
    void ended.current().then(status => {
      setVerdict({ terminalId, status })
    })
  }, [state, terminalId])
  const open = async () => {
    setOpening(true)
    setError('')
    try {
      if (surface.kind === 'latch')
        await loginRuns.start(api, {
          harnessId,
          ...(method ? { method } : {}),
          ...(surface.sessionId !== undefined ? { sessionId: surface.sessionId } : {}),
        })
      else {
        await api(`harnesses/${encodeURIComponent(harnessId)}/login-terminal`, { method: 'POST', body: method ? { method } : {} })
        setOpened(true)
      }
    } catch (cause) {
      setError(inlineError(cause))
    } finally {
      setOpening(false)
    }
  }
  const result = loginRunVerdict(state, { asked: verdict?.terminalId === terminalId, status: verdict?.status })
  return (
    <>
      {name && (
        <p className="harness-login-method">
          <VisibleText text={name} />
        </p>
      )}
      <div className="harness-login-command">
        {!account && (
          <>
            <code>
              <VisibleText text={command} />
            </code>
            <CopyButton text={command} label={COPY.copy} size="xs" />
          </>
        )}
        {surface.kind !== 'none' && (
          <Button size="xs" variant="secondary" icon={TerminalGlyph} loading={opening} onClick={() => void open()}>
            {COPY.terminal}
          </Button>
        )}
        {result && (
          <span className="harness-login-state" data-state={result === 'failed' ? 'failed' : undefined} role="status">
            {result === 'loggingIn' ? (
              <Spinner size={12} />
            ) : (
              <Icon icon={result === 'failed' ? AlertGlyph : result === 'loggedIn' ? CircleCheckGlyph : TerminalGlyph} size={12} />
            )}
            {COPY[result]}
          </span>
        )}
      </div>
      {opened && (
        <p>
          <Icon icon={TerminalGlyph} size={12} />
          {COPY.comeBack}
        </p>
      )}
      {error && (
        <p className="harness-login-error" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

/**
 * How to log in: the logins the harness advertised, else the preset's command, and on this computer a terminal that runs
 * one. Latch never logs in for a person.
 */
export function HarnessLoginSteps({
  harnessId,
  account = false,
  login,
  surface,
  onCheck,
  onEnded: ended,
  onLoggedIn,
}: {
  harnessId: string
  account?: boolean | undefined
  login: HarnessLogin
  /** Where the Host can run the command for this device. */
  surface: LoginSurface
  /** Asks again and gives the answer, behind 重新检查; absent where the caller has its own button, or none. */
  onCheck?: () => Promise<HarnessLoginStatus | undefined>
  /** The same question once a login command ended, for a caller that shows the answer itself; `onCheck` when absent. */
  onEnded?: () => Promise<HarnessLoginStatus | undefined>
  /** A login command ended and the harness itself now says it is logged in. */
  onLoggedIn?: (() => void) | undefined
}) {
  const api = useApi()
  const computer = useScopedComputerName()
  const [checking, setChecking] = useState(false)
  const methods = login.methods ?? []
  const runnable = methods.length > 0 || login.command !== undefined
  const { checkable } = login
  // A harness that cannot say is not asked: its command having ended is all there is to show.
  const recheck = ended ?? onCheck
  const onEnded = useCallback(async () => {
    const status = recheck ? await recheck() : checkable ? (await askLogin(api, harnessId, true))?.status : undefined
    if (status === 'authenticated') onLoggedIn?.()
    return status
  }, [recheck, checkable, api, harnessId, onLoggedIn])
  return (
    <div className="harness-login">
      {methods.map(method => (
        <LoginCommand
          key={method.id}
          account={account}
          harnessId={harnessId}
          command={method.command}
          method={method.id}
          {...(methods.length > 1 ? { name: method.name } : {})}
          surface={surface}
          onEnded={onEnded}
        />
      ))}
      {login.command && (
        <LoginCommand account={account} harnessId={harnessId} command={login.command} surface={surface} onEnded={onEnded} />
      )}
      {login.note && <p>{login.note}</p>}
      {runnable && !account && surface.kind === 'none' && <p>{COPY.runHere(computer)}</p>}
      {onCheck && (
        <div className="harness-login-command">
          <Button
            size="xs"
            variant="ghost"
            icon={RefreshGlyph}
            loading={checking}
            onClick={() => {
              setChecking(true)
              void onCheck().finally(() => {
                setChecking(false)
              })
            }}>
            {COPY.check}
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * Above a new session's composer: once the harness itself said it is not logged in, or that its login ends soon. A
 * harness that cannot be asked says so when reading its lists is refused for want of a login, and is asked again by
 * reading them again. Sending stays possible either way.
 */
export function DraftLoginNotice({
  harness,
  allowed,
  surface,
  hostId = '',
  onRead,
}: {
  harness: HarnessInfo | undefined
  allowed: boolean
  surface: LoginSurface
  hostId?: string | undefined
  /** Brings the Host's catalog here after a read. */
  onRead?: (() => void | Promise<void>) | undefined
}) {
  const api = useApi()
  const { status, expiresAt, observed, check } = useLoginStatus(harness, allowed)
  const storageKey = loginExpiryNoticeKey(api, hostId)
  const [dismissed, setDismissed] = useState<{ key: string; records: LoginExpiryDismissals }>(() => ({
    key: storageKey,
    records: readLoginExpiryDismissals(api, hostId),
  }))
  const [tick, setTick] = useState(0)
  const records = dismissed.key === storageKey ? dismissed.records : readLoginExpiryDismissals(api, hostId)
  const stage = status === 'authenticated' ? loginExpiryStage(expiresAt) : undefined
  const existing = harness && Object.hasOwn(records, harness.id) ? records[harness.id] : undefined
  const hidden = Boolean(harness && expiresAt && stage && loginExpiryDismissed(existing, expiresAt, stage))
  useEffect(() => {
    if (!hidden || stage !== 'soon' || !expiresAt) return undefined
    const at = Date.parse(expiresAt)
    if (!Number.isFinite(at)) return undefined
    // Wake once the final 24h window opens, both for an idle tab and after laptop sleep.
    const wake = () => {
      if (Date.now() >= at - ENDS_IMMINENT_MS) setTick(value => value + 1)
    }
    const delay = Math.max(1000, at - ENDS_IMMINENT_MS - Date.now() + 1000)
    const timer = setTimeout(() => setTick(value => value + 1), delay)
    const onVisible = () => {
      if (document.visibilityState === 'visible') wake()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [hidden, stage, expiresAt, tick])
  const login = harness?.login
  const refused = readNeedsLogin(harness)
  // A Harness Latch knows no login of still says it has none; the row then only offers to look again.
  if (!harness || (!login && !refused)) return null
  const name = harness.capabilities.display.label
  if (status === 'unauthenticated' || refused) {
    const readable = Boolean(harness.catalogueRead && allowed && harness.offer === undefined)
    /** The program's own answer where it has one; otherwise whether its lists can be read now. */
    const recheck = async (): Promise<HarnessLoginStatus | undefined> => {
      const [answer, read] = await Promise.all([
        check(true),
        readable ? readHarnessCatalogue(api, harness, false).catch(() => undefined) : undefined,
      ])
      if (readable) await onRead?.()
      return (
        answer ?? (read?.last?.ok ? 'authenticated' : read?.last?.ok === false && read.last.loginRequired ? 'unauthenticated' : undefined)
      )
    }
    // A harness read only when asked is not started because a command ended: 重新检查 asks.
    const bySelf = harness.catalogueRead?.when === 'select'
    return (
      <section className="setup-card harness-login-card" role="status" aria-label={COPY.login}>
        <strong>{COPY.notLoggedIn(name)}</strong>
        {observed && <p className="harness-login-note">{COPY.fromConnection}</p>}
        <HarnessLoginSteps
          harnessId={harness.id}
          account={harness.account}
          login={login ?? {}}
          surface={surface}
          onCheck={recheck}
          onEnded={() => (bySelf ? recheck() : check(true))}
        />
      </section>
    )
  }
  if (status === 'authenticated' && expiresAt && stage && !hidden)
    return (
      <InlineNotice
        tone="warn"
        title={COPY.expires(name, loginEndDay(expiresAt))}
        closeLabel={COPY.closeNotice}
        onClose={() => {
          const next = writeLoginExpiryDismissal(api, hostId, records, harness.id, { expiresAt, stage })
          setDismissed({ key: storageKey, records: next })
        }}
      />
    )
  return null
}
