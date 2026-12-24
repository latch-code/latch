import { useState } from 'react'
import { CircleHelp, LogOut } from 'lucide-react'
import type { AgentProbeResult, HarnessInfo, HarnessLoginStatus } from '@latch-code/protocol'
import { Button, AlertGlyph, CircleCheckGlyph, InlineNotice, RefreshGlyph, Spinner } from '@latch-code/ui'
import { ConfirmDialog } from '../components/overlays.tsx'
import { HarnessLoginSteps, loginDoubted, loginEndDay, loginEndsSoon, useLoginStatus } from '../components/HarnessLogin.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { readHarnessCatalogue, readNeedsLogin } from '../composer/harnessCatalogue.tsx'
import { errorMessage, inlineError, MessageError } from '../core/api.ts'
import { useScopedComputerName } from '../core/hostRegistry.tsx'
import { useApi } from '../core/hostScope.tsx'
import type { LoginSurface } from '../panel/terminal/loginRuns.ts'
import { IconTile, SettingsGroup, SettingsRow } from './common.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    checking: '正在检查登录状态',
    maybeExpired: '登录可能已失效',
    loggedIn: '已登录',
    loggedOut: '已退出登录',
    notLoggedIn: '还没登录',
    unknown: '登录状态未知',
    unreported: '不报告登录状态',
    unreportedVerify: '这个程序不提供登录状态查询；点「验证登录」或开始会话时会确认。',
    unreportedSession: '这个程序不提供登录状态查询；开始会话时由程序确认。',
    fromConnection: '按最近一次连接判断',
    testDisagrees: '测试启动说还没登录',
    login: '登录',
    check: '重新检查',
    verify: '验证登录',
    reverify: '重新验证',
    logout: '退出登录',
    switchAccount: '换账号',
    expires: (day: string) => `${day}到期`,
    confirmLogout: (name: string, computer: string) =>
      `退出 ${computer} 上的 ${name} 登录？之后要重新登录才能开始会话。这台电脑上共用这份登录的其他程序也会退出。有会话正在运行时不能退出。`,
  },
  {
    checking: 'Checking login status',
    maybeExpired: 'Login may have expired',
    loggedIn: 'Logged in',
    loggedOut: 'Logged out',
    notLoggedIn: 'Not logged in',
    unknown: 'Login status unknown',
    unreported: 'Login status not reported',
    unreportedVerify: 'This program has no login status check. Select Verify login or start a session to confirm.',
    unreportedSession: 'This program has no login status check. It verifies login when a session starts.',
    fromConnection: 'Based on the last connection',
    testDisagrees: 'Launch test says not logged in',
    login: 'Login',
    check: 'Check again',
    verify: 'Verify login',
    reverify: 'Verify again',
    logout: 'Log out',
    switchAccount: 'Switch account',
    expires: (day: string) => `Expires ${day}`,
    confirmLogout: (name: string, computer: string) =>
      `Log out of ${name} on ${computer}? To start sessions again, you’ll need to log in. Other apps on that computer that share this login will also be signed out. Wait for running sessions to finish before logging out.`,
  },
)

/**
 * Whether a harness is logged in, by its own word, how to log in again, and logging out where it offers that. Shown only
 * for a harness Latch knows something about its login for.
 */
export function LoginGroup({
  harness,
  allowed,
  surface,
  probe,
}: {
  harness: HarnessInfo
  allowed: boolean
  surface: LoginSurface
  /** The last test start's result. */
  probe?: AgentProbeResult | undefined
}) {
  const api = useApi()
  const computer = useScopedComputerName()
  const login = harness.login
  const { status, label, expiresAt, observed: shownObserved, loading, check } = useLoginStatus(harness, allowed, probe)
  const [checking, setChecking] = useState(false)
  const [verifyError, setVerifyError] = useState('')
  const [leaving, setLeaving] = useState(false)
  const [switching, setSwitching] = useState(false)
  // The harness may not say it again once the process that logged out is gone, but this page just did it.
  const [left, setLeft] = useState(false)
  if (!login) return null
  const name = harness.capabilities.display.label
  const canCheck = Boolean(login.checkable && allowed)
  const canVerify = Boolean(
    !login.checkable && login.verifyByRead && allowed && harness.catalogueRead && harness.status === 'ready' && harness.offer === undefined,
  )
  const needsLogin = status === 'unauthenticated' || readNeedsLogin(harness)
  const signedIn = status === 'authenticated' && !needsLogin
  const doubted = loginDoubted(signedIn ? 'authenticated' : status, probe)
  const soon = signedIn && loginEndsSoon(expiresAt)
  const observed = (signedIn || needsLogin) && (shownObserved || login.reported?.observed === true)
  const unreported = !login.checkable && !signedIn && !needsLogin && !left
  const runnable = login.methods !== undefined || login.command !== undefined
  const title = loading
    ? COPY.checking
    : doubted
      ? COPY.maybeExpired
      : signedIn
        ? COPY.loggedIn
        : left
          ? COPY.loggedOut
          : needsLogin
            ? COPY.notLoggedIn
            : unreported
              ? COPY.unreported
              : COPY.unknown
  const details = loading
    ? []
    : unreported
      ? [canVerify ? COPY.unreportedVerify : COPY.unreportedSession]
      : [
          signedIn && label,
          signedIn && expiresAt && COPY.expires(loginEndDay(expiresAt)),
          observed && COPY.fromConnection,
          doubted && COPY.testDisagrees,
        ].filter((part): part is string => Boolean(part))
  const steps = !loading && (!signedIn || switching || doubted) && (runnable || login.note)
  const verify = async (): Promise<HarnessLoginStatus | undefined> => {
    setVerifyError('')
    setLeft(false)
    try {
      const read = await readHarnessCatalogue(api, harness, false)
      if (read?.last?.ok) return 'authenticated'
      if (read?.last?.loginRequired) return 'unauthenticated'
      if (read?.last?.message) setVerifyError(read.last.message)
      return 'unknown'
    } catch (cause) {
      setVerifyError(inlineError(cause))
      return undefined
    }
  }
  const onEnded = () => {
    if (login.checkable) return check(true)
    if (canVerify && harness.catalogueRead?.when === 'select') return verify()
    return Promise.resolve(undefined)
  }
  return (
    <SettingsGroup
      title={COPY.login}
      meta={
        canCheck ? (
          <Button
            variant="ghost"
            size="xs"
            icon={RefreshGlyph}
            loading={checking}
            onClick={() => {
              setChecking(true)
              setLeft(false)
              void check(true).finally(() => {
                setChecking(false)
              })
            }}>
            {COPY.check}
          </Button>
        ) : canVerify ? (
          <Button
            variant="ghost"
            size="xs"
            icon={RefreshGlyph}
            loading={checking}
            onClick={() => {
              setChecking(true)
              void verify().finally(() => {
                setChecking(false)
              })
            }}>
            {signedIn ? COPY.reverify : COPY.verify}
          </Button>
        ) : undefined
      }>
      <SettingsRow
        leading={
          loading ? (
            <span className="settings-icon-tile" aria-hidden="true">
              <Spinner size={16} />
            </span>
          ) : (
            <IconTile icon={signedIn ? (soon || doubted ? AlertGlyph : CircleCheckGlyph) : needsLogin || left ? AlertGlyph : CircleHelp} />
          )
        }
        title={title}
        description={details.length ? <VisibleText text={details.join(' · ')} /> : undefined}
        trailing={
          signedIn && login.logout && allowed ? (
            <Button
              size="sm"
              variant="ghost"
              icon={LogOut}
              onClick={() => {
                setLeaving(true)
              }}>
              {COPY.logout}
            </Button>
          ) : signedIn && runnable && !switching && !doubted ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setSwitching(true)
              }}>
              {COPY.switchAccount}
            </Button>
          ) : undefined
        }
      />
      {(steps || verifyError) && (
        <div className="settings-card-body">
          {verifyError && <InlineNotice tone="error">{verifyError}</InlineNotice>}
          {steps && (
            <HarnessLoginSteps harnessId={harness.id} account={harness.account} login={login} surface={surface} onEnded={onEnded} />
          )}
        </div>
      )}
      {leaving && (
        <ConfirmDialog
          title={COPY.logout}
          danger
          confirmLabel={COPY.logout}
          message={COPY.confirmLogout(name, computer)}
          onClose={() => {
            setLeaving(false)
          }}
          onConfirm={async () => {
            try {
              await api(`harnesses/${encodeURIComponent(harness.id)}/logout`, { method: 'POST', body: {} })
            } catch (cause) {
              throw new MessageError(errorMessage(cause), { cause })
            }
            setLeft(true)
            await check(true)
          }}
        />
      )}
    </SettingsGroup>
  )
}
