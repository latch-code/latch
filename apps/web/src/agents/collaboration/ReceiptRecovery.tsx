import { useRef, useState, useSyncExternalStore } from 'react'
import { Button, Dialog, InlineNotice } from '@latch-code/ui'
import type { CollaborationCheck, CollaborationReceipt } from '@latch-code/protocol'
import { VisibleText } from '../../components/VisibleText.tsx'
import { DropCheck } from './DropCheck.tsx'
import { useMounted } from '../../hooks/useMounted.ts'
import { defineCopy } from '../../core/i18n.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'

const COPY = defineCopy(
  {
    title: '上次操作还没有确认',
    follow: '修改会话跟进',
    post: '发送聊天室消息',
    answer: '回复聊天室问题',
    decision: '记录决定',
    'ignore-question': '忽略聊天室问题',
    'restore-question': '恢复聊天室问题提醒',
    task: '从发言创建待办',
    review: '验收项目任务',
    rework: '退回修改',
    proofReview: '请求补证',
    note: '结果未知。核对只查询上次的回执，不会重新发送消息、启动执行或重复修改。',
    pending: '还没有查到回执。操作可能仍在处理中，也可能已超出回执保留时间。请稍后再核对。',
    offline: '连接恢复后可以继续核对。',
    failed: '暂时无法核对，原请求已保留。请稍后重试。',
    found: '已找到原请求的回执，请查看最新状态。',
    check: '核对上次操作',
    checking: '正在核对',
    effect: '放弃只清除此设备的核对记录，不会撤回已经送达的操作。',
  },
  {
    title: 'Previous action unconfirmed',
    follow: 'Change a session follow',
    post: 'Post to a room',
    answer: 'Reply to a room question',
    decision: 'Record a decision',
    'ignore-question': 'Ignore a room question',
    'restore-question': 'Restore a room reminder',
    task: 'Create a task from a message',
    review: 'Review a project task',
    rework: 'Return for changes',
    proofReview: 'Request independent evidence',
    note: 'The outcome is unknown. Checking only looks for the original receipt. It cannot send a message, start a run or repeat a change.',
    pending: 'No receipt yet. The action may still be in progress or the receipt may have expired. Check again later.',
    offline: 'Reconnect to check this receipt.',
    failed: 'Unable to check right now. The original request is still on file. Try again later.',
    found: 'Found the original receipt. Review the latest status.',
    check: 'Check previous action',
    checking: 'Checking',
    effect: 'Stopping clears this record on your device. It cannot undo an action that already reached the computer.',
  },
)

function Check({ shell, request }: { shell: ShellState; request: CollaborationCheck }) {
  const [busy, sending] = useState(false)
  const [problem, setProblem] = useState<'pending' | 'failed'>()
  const mounted = useMounted()
  const running = useRef(false)
  const { collaborationPending: ledger, snapshot } = shell
  const online = shell.connection === 'connected'
  const check = async () => {
    if (!online || running.current) return
    running.current = true
    sending(true)
    setProblem(undefined)
    try {
      const answer = await shell.api<CollaborationReceipt>('agent-context/receipt', { method: 'POST', body: request })
      if (!mounted.current || ledger.read() !== request) return
      if (answer?.requestId !== request.requestId || answer.kind !== request.kind || typeof answer.recorded !== 'boolean')
        setProblem('failed')
      else if (!answer.recorded) setProblem('pending')
      else {
        ledger.finish(request.requestId)
        shell.setToast({ text: COPY.found, tone: 'ok' })
        void shell.refresh()
      }
    } catch {
      if (mounted.current) setProblem('failed')
    } finally {
      running.current = false
      if (mounted.current) sending(false)
    }
  }
  const destination =
    'itemId' in request
      ? snapshot.items?.find(i => i.id === request.itemId)?.title
      : request.kind === 'follow'
        ? undefined
        : snapshot.agentRooms?.find(r => r.id === request.roomId)?.title
  const title =
    request.kind === 'post' && (request.mode === 'decision' || request.mode === 'answer') ? COPY[request.mode] : COPY[request.kind]
  return (
    <Dialog
      open
      bare
      size="md"
      title={COPY.title}
      className="collab-dialog"
      dismissible={false}
      onClose={() => {}}
      footer={
        <>
          <DropCheck busy={busy} forget={() => ledger.finish(request.requestId)} />
          <Button autoFocus variant="primary" disabled={busy || !online} onClick={() => void check()}>
            {busy ? COPY.checking : COPY.check}
          </Button>
        </>
      }>
      <div className="collab-stack">
        <div className="collab-block">
          <strong>{title}</strong>
          <span className="collab-detail">
            <VisibleText text={[snapshot.hostName, destination].filter(Boolean).join(' · ')} />
          </span>
        </div>
        <p>{COPY.note}</p>
        <p className="collab-detail">{COPY.effect}</p>
        {(!online || problem) && <InlineNotice tone="warn">{!online ? COPY.offline : problem && COPY[problem]}</InlineNotice>}
      </div>
    </Dialog>
  )
}

/** Render only on the owning computer. A hidden workbench must not put a dialog over a different Host. */
export function ReceiptRecovery({ shell }: { shell: ShellState }) {
  const ledger = shell.collaborationPending
  const request = useSyncExternalStore(ledger.subscribe, ledger.read)
  if (!request || !shell.onStage || !shell.catalog?.features?.collaborationReceipts) return null
  return <Check key={request.requestId} shell={shell} request={request} />
}
