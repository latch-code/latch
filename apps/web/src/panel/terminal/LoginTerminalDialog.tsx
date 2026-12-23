import { useEffect, useState } from 'react'
import type { TerminalSummary } from '@latch-code/protocol'
import { Button, ConfirmDialog, Dialog, InlineNotice, Spinner, Tooltip } from '@latch-code/ui'
import { errorMessage, MessageError } from '../../core/api.ts'
import { HostScope } from '../../core/hostScope.tsx'
import { VisibleText } from '../../components/VisibleText.tsx'
import { endedText } from './model.ts'
import { loginRuns, useDetachedLogin, type LoginRun } from './loginRuns.ts'
import { terminalAccountNote } from './accountNote.ts'
import { LazyTerminalScreen } from './LazyTerminal.tsx'
import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    closeTerminal: '关闭终端',
    close: '关闭',
    reconnecting: '正在重新连接…',
    loggingIn: '登录中',
    loginTerminal: (value1: string | number) => `${value1} 登录终端`,
    closeLogin: (value1: string | number) => `关闭 ${value1} 的登录？`,
    running: '登录命令还在运行，关闭会结束它。',
  },
  {
    closeTerminal: 'Close terminal',
    close: 'Close',
    reconnecting: 'Reconnecting…',
    loggingIn: 'Logging in',
    loginTerminal: (value1: string | number) => `${value1} login terminal`,
    closeLogin: (value1: string | number) => `Close ${value1} login?`,
    running: 'The login command is still running. Closing ends it.',
  },
)

/**
 * A Harness's login command outside any session (设置, a new session's draft): one Latch terminal in a dialog, in the home
 * folder, bound to no project. It ends with the command: on code 0 the dialog closes and the row that started it says
 * what the Harness answers; otherwise the output stays to be read. Only this Mac gets here.
 */
export function LoginTerminalDialog() {
  const run = useDetachedLogin()
  return run ? (
    <HostScope api={run.api}>
      <DetachedLogin key={run.terminal.id} run={run} />
    </HostScope>
  ) : null
}

function DetachedLogin({ run }: { run: LoginRun }) {
  const [summary, setSummary] = useState<TerminalSummary>(run.terminal)
  const [confirming, setConfirming] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [inputFailure, setInputFailure] = useState<string>()
  const [connection, setConnection] = useState<'live' | 'reconnecting'>('live')
  const name = summary.login?.name ?? ''
  const ended = endedText(summary)

  const close = async () => {
    if (run.state === 'running') {
      setConfirming(true)
      return
    }
    try {
      await loginRuns.close(run)
    } catch (cause) {
      setFailure(errorMessage(cause))
    }
  }

  // The command left with code 0: nothing is left to read here, and the row says the rest.
  const done = run.state === 'ended'
  useEffect(() => {
    if (done) void loginRuns.close(run).catch(() => undefined)
  }, [done, run])

  return (
    <>
      <Dialog
        open
        size="xl"
        className="login-terminal-dialog"
        title={
          // Whose account the shell runs as is the title's tooltip, as on the terminal's foot; it takes no room.
          <Tooltip content={terminalAccountNote()}>
            <span className="login-terminal-title" tabIndex={0}>
              <VisibleText text={name} />
            </span>
          </Tooltip>
        }
        closeLabel={COPY.closeTerminal}
        onClose={() => void close()}
        footer={
          ended ? (
            <>
              <span className="terminal-ended" role="status">
                {ended}
              </span>
              <Button onClick={() => void close()}>{COPY.close}</Button>
            </>
          ) : (
            <span className="terminal-running" role="status">
              <Spinner size={12} />
              {connection === 'reconnecting' ? COPY.reconnecting : COPY.loggingIn}
            </span>
          )
        }>
        {(failure ?? inputFailure) && (
          <InlineNotice
            tone="error"
            className="terminal-notice"
            onClose={() => {
              setFailure(undefined)
              setInputFailure(undefined)
            }}>
            {failure ?? inputFailure}
          </InlineNotice>
        )}
        <div className="login-terminal-screen terminal-screens" role="group" aria-label={COPY.loginTerminal(name)}>
          <LazyTerminalScreen
            target={{ sessionId: run.sessionId }}
            tab={{ id: summary.id, number: 1, summary }}
            visible
            onSummary={next => {
              setSummary(next)
              loginRuns.report(next)
            }}
            onClosed={() => loginRuns.gone(run.terminal.id)}
            onSelection={() => undefined}
            onConnection={setConnection}
            onInputFailed={setInputFailure}
          />
        </div>
      </Dialog>
      {confirming && (
        <ConfirmDialog
          title={COPY.closeLogin(name)}
          message={COPY.running}
          confirmLabel={COPY.closeTerminal}
          danger
          onConfirm={async () => {
            try {
              await loginRuns.close(run, true)
            } catch (cause) {
              throw new MessageError(errorMessage(cause))
            }
          }}
          onClose={() => setConfirming(false)}
        />
      )}
    </>
  )
}
