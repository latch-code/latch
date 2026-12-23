import { useRef, useState, type ComponentProps } from 'react'
import type { AgentBatch, AgentBatchControl } from '@latch-code/protocol'
import { Button, Dialog, IconButton, MoreGlyph } from '@latch-code/ui'
import { Menu } from '../components/overlays.tsx'
import { newRequestId } from '../core/api.ts'
import { storageScope } from '../core/apiHost.ts'
import { useApi } from '../core/hostScope.tsx'
import { storageDeviceCurrent } from '../core/deviceStorageScope.ts'
import { defineCopy } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { batchPath } from './agentBatches.ts'
import { writeOutcome } from './model.ts'
import type { AgentWrite, WriteState } from './useAgentWrites.ts'

type Action = AgentBatchControl['action']

const COPY = defineCopy(
  {
    actions: { pause: '暂停新派发', resume: '恢复派发', stop: '停止本次', revoke: '收回追加权限' },
    effect: {
      pause: '暂停这份清单里尚未开始的工作。已发出的咨询和代码会话继续运行。',
      resume: '这份清单里已确认、满足前置条件的工作将继续派发，可能产生模型用量。',
      stop: '取消这份清单里未开始的工作，停止追加，并请求停止本次新建代码会话的原始轮次。已发出的咨询继续等回复，其他聊天和已完成的修改保留。',
      revoke: '之后的追加工作需要重新确认。清单内已经确认的工作照常进行。',
    },
    cancel: '取消',
    more: '更多分工操作',
    changed: '清单已更新，请关闭后重新核对。',
    unknown: '还没有收到上次操作的回执。',
    storage: '无法保留操作记录，这次没有发送。请允许浏览器存储后重试。',
    sending: '正在确认操作',
    refreshing: '正在更新清单',
  },
  {
    actions: { pause: 'Pause dispatch', resume: 'Resume dispatch', stop: 'Stop this batch', revoke: 'Revoke additions' },
    effect: {
      pause: 'Pause work that hasn’t started in this batch. Questions already sent and active code sessions will continue.',
      resume: 'Approved work in this batch can start once its dependencies are met. This may use additional model credits.',
      stop: 'Cancel pending work and prevent additions. Latch will request a stop only for the original turns of new code sessions in this batch. Sent questions can still receive replies. Other chats and existing edits are preserved.',
      revoke: 'Future additions will need confirmation. Work already approved will continue.',
    },
    cancel: 'Cancel',
    more: 'More batch actions',
    changed: 'This batch changed. Close and review it again.',
    unknown: 'The last action hasn’t been confirmed yet.',
    storage: 'Couldn’t save the request, so it was unsent. Allow browser storage and try again.',
    sending: 'Confirming action',
    refreshing: 'Updating batch',
  },
)

function makeWrite(batch: AgentBatch, body: AgentBatchControl): AgentWrite {
  return { key: batch.id, path: batchPath(batch.sourceAgentId) + '/' + encodeURIComponent(batch.id), method: 'POST', body: { ...body } }
}

// The receipt must survive moving from chat to the workbench. Only the command is retained, never task text or a route.
function restore(batch: AgentBatch, key: string): WriteState | null {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || !('action' in value) || !('requestId' in value) || !('revision' in value)) return null
    const { action, requestId, revision } = value
    if (
      (action !== 'pause' && action !== 'resume' && action !== 'stop' && action !== 'revoke')
      || typeof requestId !== 'string'
      || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)
      || typeof revision !== 'number'
      || revision < 0
      || !Number.isSafeInteger(revision)
    )
      return null
    return { write: makeWrite(batch, { action, requestId, revision }), kind: 'unknown', message: COPY.unknown }
  } catch {
    return null
  }
}

const moreActions: ComponentProps<typeof Menu>['trigger'] = props => <IconButton {...props} label={COPY.more} icon={MoreGlyph} size="xs" />

export function AgentBatchControls({
  batch,
  shell,
  waiting,
  active,
}: {
  batch: AgentBatch
  shell: ShellState
  waiting: boolean
  active: boolean
}) {
  const api = useApi()
  const { agentBatches, snapshot } = shell
  const device = snapshot.device.id
  const key = 'latch.batch.' + JSON.stringify([snapshot.host?.hostId, device, batch.sourceAgentId, batch.id])
  const [state, setState] = useState<WriteState | null>(() => restore(batch, key))
  const [confirm, setConfirm] = useState<Pick<AgentBatchControl, 'revision' | 'action'>>()
  const sending = useRef(false)
  const saving = !!state && 'phase' in state && state.phase === 'saving'
  const updating = !!state && 'phase' in state && state.phase === 'done' && state.write.body.revision === batch.revision
  const held = !!state && 'kind' in state && state.kind === 'unknown'
  const fresh = agentBatches.online && !agentBatches.error
  const disabled = !fresh || saving || updating || held
  const actions: Action[] = []
  if (!batch.stopping) {
    if (batch.paused || waiting) actions.push(batch.paused ? 'resume' : 'pause')
    if (batch.allowAdditions) actions.push('revoke')
    if (active) actions.push('stop')
  }
  const changed = confirm && (batch.revision !== confirm.revision || !actions.includes(confirm.action))
  const forget = (write: AgentWrite) => {
    try {
      if (restore(batch, key)?.write.body.requestId === write.body.requestId) sessionStorage.removeItem(key)
    } catch {
      // Replaying the same receipt on the next visit is safe.
    }
  }
  const send = async (write: AgentWrite, retry = false) => {
    if (sending.current || !agentBatches.online || (!retry && disabled)) return
    try {
      if (!storageDeviceCurrent(storageScope(api), device)) return
      sessionStorage.setItem(key, JSON.stringify(write.body))
    } catch {
      if (!retry) setState({ write, kind: 'refused', message: COPY.storage })
      return
    }
    sending.current = true
    setState({ write, phase: 'saving' })
    try {
      const response = await api<{ accepted?: unknown }>(write.path, { method: 'POST', body: write.body })
      if (response?.accepted !== true) {
        setState({ write, kind: 'unknown', message: COPY.unknown })
        return
      }
      setState({ write, phase: 'done' })
    } catch (error) {
      const outcome = writeOutcome(error)
      if (retry || outcome.kind === 'unknown') {
        setState({ write, kind: 'unknown', message: outcome.message })
        return
      }
      setState({ write, ...outcome })
    } finally {
      sending.current = false
      agentBatches.reload()
    }
    forget(write)
  }
  if (!actions.length && !confirm && !saving && !held && !updating && !(state && 'kind' in state)) return null
  return (
    <>
      <div className="agent-batch-actions">
        {(actions.length > 2 ? actions.slice(0, 1) : actions).map(action => (
          <Button
            variant="ghost"
            size="xs"
            key={action}
            disabled={disabled}
            onClick={() => setConfirm({ revision: batch.revision, action })}>
            {COPY.actions[action]}
          </Button>
        ))}
        {actions.length > 2 && (
          <Menu
            label={COPY.more}
            placement="bottom-end"
            sections={[
              {
                id: 'batch',
                items: actions.slice(1).map(action => ({
                  id: action,
                  label: COPY.actions[action],
                  danger: action === 'stop',
                  disabled,
                  onSelect: () => setConfirm({ revision: batch.revision, action }),
                })),
              },
            ]}
            trigger={moreActions}
          />
        )}
        {(saving || updating) && (
          <span className="agent-profile-quiet" role="status">
            {saving ? COPY.sending : COPY.refreshing}
          </span>
        )}
      </div>
      {held && !agentBatches.online ? (
        <span role="status">{COPY.unknown}</span>
      ) : (
        <WriteNotice
          state={state}
          onRetry={() => state && void send(state.write, true)}
          onAbandon={() => {
            if (state && held) {
              forget(state.write)
              setState(null)
              agentBatches.reload()
            }
          }}
          onReload={() => {
            setState(null)
            agentBatches.reload()
          }}
        />
      )}
      {confirm && (
        <Dialog
          open
          secure
          size="md"
          title={COPY.actions[confirm.action]}
          onClose={() => setConfirm(undefined)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirm(undefined)}>
                {COPY.cancel}
              </Button>
              <Button
                variant={confirm.action === 'stop' ? 'destroy' : 'primary'}
                disabled={disabled || changed}
                onClick={() => {
                  setConfirm(undefined)
                  void send(makeWrite(batch, { ...confirm, requestId: newRequestId() }))
                }}>
                {COPY.actions[confirm.action]}
              </Button>
            </>
          }>
          <p>{changed ? COPY.changed : COPY.effect[confirm.action]}</p>
        </Dialog>
      )}
    </>
  )
}
