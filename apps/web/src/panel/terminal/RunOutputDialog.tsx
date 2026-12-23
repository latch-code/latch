import { useState } from 'react'
import type { TerminalSummary } from '@latch-code/protocol'
import { Button, Dialog, InlineNotice, Spinner, Tooltip } from '@latch-code/ui'
import { HostScope } from '../../core/hostScope.tsx'
import { VisibleText } from '../../components/VisibleText.tsx'
import { endedText } from './model.ts'
import { commandRuns, useCommandRuns, type RunOutput } from './runs.ts'
import { terminalAccountNote } from './accountNote.ts'
import { LazyTerminalScreen } from './LazyTerminal.tsx'
import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    close: '关闭',
    running: '正在更新',
    reconnecting: '正在重新连接…',
    output: (name: string) => `${name} 的更新输出`,
  },
  {
    close: 'Close',
    running: 'Updating',
    reconnecting: 'Reconnecting…',
    output: (name: string) => `${name} update output`,
  },
)

/**
 * 「查看输出」 of an update 检查更新 ran without showing it: that terminal in a dialog, to answer what the updater asks or
 * read why the Harness did not update. Closing leaves a running update running; an ended one's terminal goes with it.
 */
export function RunOutputDialog() {
  const shown = useCommandRuns().revealed()
  return shown ? (
    <HostScope api={shown.api}>
      <RunOutputScreen key={shown.at.terminalId} shown={shown} />
    </HostScope>
  ) : null
}

function RunOutputScreen({ shown }: { shown: RunOutput }) {
  const [summary, setSummary] = useState<TerminalSummary>(shown.summary)
  const [inputFailure, setInputFailure] = useState<string>()
  const [connection, setConnection] = useState<'live' | 'reconnecting'>('live')
  const ended = endedText(summary)
  return (
    <Dialog
      open
      size="xl"
      className="login-terminal-dialog"
      title={
        // Whose account the shell runs as is the title's tooltip, as on the terminal's foot; it takes no room.
        <Tooltip content={terminalAccountNote()}>
          <span className="login-terminal-title" tabIndex={0}>
            <VisibleText text={shown.title} />
          </span>
        </Tooltip>
      }
      closeLabel={COPY.close}
      onClose={() => commandRuns.dismiss()}
      footer={
        shown.running ? (
          <span className="terminal-running" role="status">
            <Spinner size={12} />
            {connection === 'reconnecting' ? COPY.reconnecting : COPY.running}
          </span>
        ) : (
          <>
            {ended && (
              <span className="terminal-ended" role="status">
                {ended}
              </span>
            )}
            <Button onClick={() => commandRuns.dismiss()}>{COPY.close}</Button>
          </>
        )
      }>
      {inputFailure && (
        <InlineNotice tone="error" className="terminal-notice" onClose={() => setInputFailure(undefined)}>
          {inputFailure}
        </InlineNotice>
      )}
      <div className="login-terminal-screen terminal-screens" role="group" aria-label={COPY.output(shown.title)}>
        <LazyTerminalScreen
          target={{ workspaceId: shown.workspaceId }}
          tab={{ id: shown.at.terminalId, number: 1, summary }}
          visible
          onSummary={setSummary}
          onClosed={() => commandRuns.gone(shown.at.terminalId)}
          onSelection={() => undefined}
          onConnection={setConnection}
          onInputFailed={setInputFailure}
        />
      </div>
    </Dialog>
  )
}
