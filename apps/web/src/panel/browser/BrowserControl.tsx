import { useState } from 'react'
import { Hand, Play } from 'lucide-react'
import { Button, IconButton, Spinner } from '@latch-code/ui'
import type { ShellBrowser, BrowserTabState } from '../../core/shell.ts'
import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    person: '你在操作',
    take: '接手',
    give: '交还给 Agent',
    working: 'Agent 正在操作',
    takeFailed: '未能接手，请重试',
    giveFailed: '请先处理网页提示或登录窗口，再交还',
  },
  {
    person: 'You’re in control',
    take: 'Take over',
    give: 'Return to agent',
    working: 'Agent is in control',
    takeFailed: 'Couldn’t take over. Try again.',
    giveFailed: 'Finish the website prompt or sign-in before returning control.',
  },
)

/** Control changes only on a state report from main. The same action is available in either native slot. */
export function BrowserControl({
  shell,
  tabId,
  state,
  compact = false,
}: {
  shell: ShellBrowser
  tabId: string
  state: BrowserTabState
  compact?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!state.control || state.dialog) return null
  const agent = state.control === 'agent'
  const label = agent ? COPY.take : COPY.give
  const icon = agent ? Hand : Play
  const act = async () => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      const answer = agent ? await shell.takeOver?.(tabId) : await shell.handBack?.(tabId)
      if (!answer?.ok) setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const status = failed ? (agent ? COPY.takeFailed : COPY.giveFailed) : agent ? state.activity || COPY.working : COPY.person
  const canAct = agent ? shell.takeOver : state.inputState !== 'waiting' && shell.handBack
  return (
    <div className="browser-control" data-owner={state.control}>
      <span className="browser-control-state" role={failed ? 'alert' : 'status'}>
        {agent && !failed && <Spinner size={12} />}
        <span dir="auto">{status}</span>
      </span>
      {canAct
        && (compact ? (
          <IconButton size="xs" label={label} icon={icon} disabled={busy} onClick={() => void act()} />
        ) : (
          <Button size="xs" variant={agent ? 'secondary' : 'primary'} icon={icon} disabled={busy} onClick={() => void act()}>
            {label}
          </Button>
        ))}
    </div>
  )
}
