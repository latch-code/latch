import { AUDIT_COPY } from '../core/auditCheckpoint.ts'
import { DEVICE_PERMISSION_COPY } from '../core/permissions.ts'
import { PAGE_BUILD } from '../core/build.ts'
import { currentShell } from '../core/shell.ts'
import { hostDiagnostics, hostNeedsStart, hostRetryHelps } from '../core/shellLifecycle.ts'
import { Banner } from '../components/Banner.tsx'
import { Button, CopyButton, Hint, Icon, IconButton, InlineNotice, CloseGlyph, RefreshGlyph } from '@latch-code/ui'
import { restartLatch } from './UpdateCheck.tsx'
import { LaunchNotice } from './LaunchNotice.tsx'
import { NotificationOffer } from './NotificationOffer.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    start: '启动 Latch',
    retry: '重试',
    restart: '重启 Latch',
    restartRemote: '重启远端 Latch',
    restartHelp: '怎么重启',
    showLog: '显示日志',
    copyDiagnostics: '复制诊断',
    checked: '已核对',
    dismiss: '关闭提示',
  },
  {
    start: 'Start Latch',
    retry: 'Retry',
    restart: 'Restart Latch',
    restartRemote: 'Restart remote Latch',
    restartHelp: 'How to restart',
    showLog: 'Show Log',
    copyDiagnostics: 'Copy Diagnostics',
    checked: 'Reviewed',
    dismiss: 'Dismiss notice',
  },
)

/**
 * The connection and the Host itself, then a browser's offer to turn its notifications on: over the open conversation,
 * or at the top of a phone's list.
 */
export function ConnectionBanners({ shell }: { shell: ShellState }) {
  const {
    access,
    audit,
    connectionProblem,
    shellHost,
    hostProblem,
    connectionTitle,
    connectionText,
    resync,
    connection,
    oldHost,
    snapshot,
  } = shell
  const showLog = shell.lifecycle.showLog
  return (
    <>
      <Banner show={Boolean(connectionProblem)}>
        <InlineNotice
          tone={hostProblem?.tone === 'error' && connection !== 'offline' ? 'error' : 'warn'}
          title={connectionTitle}
          action={
            shellHost && hostNeedsStart(shellHost) && connection !== 'offline' ? (
              <span className="banner-actions">
                <Button
                  size="xs"
                  onClick={() => {
                    restartLatch(shell)
                  }}>
                  {COPY.start}
                </Button>
                {/* A Host that keeps quitting says why in host.log: the place, and what main saw, a press away. */}
                {shellHost.status === 'crash-loop' && showLog && (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      void showLog().then(message => {
                        if (message) shell.setToast({ text: message, tone: 'error' })
                      })
                    }}>
                    {COPY.showLog}
                  </Button>
                )}
                {shellHost.status === 'crash-loop' && (
                  <CopyButton
                    size="xs"
                    label={COPY.copyDiagnostics}
                    text={hostDiagnostics(shellHost, { platform: currentShell()?.platform ?? '', build: PAGE_BUILD })}
                  />
                )}
              </span>
            ) : hostRetryHelps(shellHost) || connection === 'offline' ? (
              <Button
                size="xs"
                onClick={() => {
                  void resync()
                }}>
                {COPY.retry}
              </Button>
            ) : // It quit and only its terminal brings it back (the line says so): reading it again would find nothing.
            undefined
          }>
          {connectionText}
        </InlineNotice>
      </Banner>
      <Banner show={oldHost !== null && !connectionProblem}>
        {oldHost && (
          <InlineNotice
            tone="warn"
            title={oldHost.title}
            action={
              // Local Mac restarts via lifecycle supervisor; SSH-managed remote computers restart over the SSH control plane.
              shellHost ? (
                <Button
                  size="xs"
                  onClick={() => {
                    restartLatch(shell)
                  }}>
                  {COPY.restart}
                </Button>
              ) : shell.remoteControl ? (
                <Button
                  size="xs"
                  loading={shell.remoteRestarting}
                  onClick={() => {
                    void shell.restartRemoteHost()
                  }}>
                  {COPY.restartRemote}
                </Button>
              ) : undefined
            }>
            <Hint inline lead={<Icon icon={RefreshGlyph} size={12} />} label={oldHost.label} moreLabel={COPY.restartHelp}>
              {oldHost.detail}
            </Hint>
          </InlineNotice>
        )}
      </Banner>
      <Banner show={audit.rollback}>
        <InlineNotice
          tone="error"
          secure
          action={
            <span className="banner-actions">
              <Button size="xs" onClick={audit.accept}>
                {COPY.checked}
              </Button>
              <IconButton className="banner-close" label={COPY.dismiss} icon={CloseGlyph} size="xs" onClick={audit.dismiss} />
            </span>
          }>
          {AUDIT_COPY.rollback}
        </InlineNotice>
      </Banner>
      <Banner show={access.legacy}>
        <InlineNotice tone="neutral" secure>
          {DEVICE_PERMISSION_COPY.legacyHost}
        </InlineNotice>
      </Banner>
      <LaunchNotice snapshot={snapshot} hidden={Boolean(connectionProblem)} />
      <NotificationOffer deviceId={snapshot.device.id} hidden={Boolean(connectionProblem)} />
    </>
  )
}
