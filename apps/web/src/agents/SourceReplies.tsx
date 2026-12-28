import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { Button, Dialog, InlineNotice, StatusWord, TextAreaField } from '@latch-code/ui'
import type { Message, PluginReplyView, TaskDetail } from '@latch-code/protocol'
import type { Turn } from '../conversation.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { VisibleText, escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { errorMessage, MessageError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { sessionReadOnly } from '../core/permissions.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { isPersonalChat, topicOwner } from './chat.ts'
import { readsAgents } from './model.ts'
import { sourceReplyPath, useSourceReplies, useSourceReply } from './useAgentData.ts'
import { useAgentWrites } from './useAgentWrites.ts'
import { InlineConfirm } from '../components/InlineConfirm.tsx'
import {
  AwaitingSourceTurn,
  FeishuConversationTurn,
  ObserveSourceInput,
  feishuReviewCopy,
  feishuDraftText,
} from './FeishuConversationTurn.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { decidedLine, deciderControl } from './conversationSource.ts'

const COPY = defineCopy(
  {
    reply: '回复原消息',
    next: '后续消息',
    direct: '直接回复',
    sentDirect: '已直接回复',
    reviewMode: '先审后发',
    enableDirect: '开启直接回复',
    disableDirect: '恢复先审后发',
    privateGrant: '后续私聊可由这个机器人直接回复。对方可能收到此 Agent 有权读取的资料。',
    groupGrant: '群内有人 @ 这个机器人时，整个群可直接收到答复，包括答复中引用的资料。',
    localGrant: '可在运行这个 Agent 的电脑上开启直接回复。',
    currentDraft: '这份草稿仍需审阅。',
    draft: '起草回复',
    review: '审阅回复',
    details: '查看回复',
    routing: '发送账号与回执',
    continueInLark: '在飞书的原对话中继续聊天',
    continueAtSource: '在来源会话中继续聊天',
    statusReadFailed: '暂时无法读取发送状态。',
    service: '来源插件',
    account: '发送账号',
    destination: '发送至',
    source: '原消息',
    body: '将发送的完整正文',
    reviewedBody: '回复正文',
    edit: '编辑草稿',
    save: '保存草稿',
    cancel: '取消编辑',
    approve: '批准并发送',
    reject: '拒绝',
    notOffered:
      'Agent 这一轮有回答，但没有自动成为草稿：它没有把整段回答写成回复，或回答超过 4,000 字、含有像密钥的内容。对方还没有收到回复，可以选用下面的一条，或自己写。',
    chooseAnswer: '选用本轮的一条 Agent 回复',
    pick: '选择回复…',
    reload: '重新读取',
    check: '核对发送状态',
    checking: '正在核对…',
    noReceipt: '已核对，仍未收到可确认送达的回执。',
    unavailableHelp: '请在来源插件中检查原消息和发送账号。',
    loading: '正在读取回复…',
    missing: '这条回复已不可用。',
    changed: '草稿已在别处更新。请核对最新内容后再修改。',
    latest: '查看最新内容',
    unknownHelp: '消息可能已发出。核对原请求的回执，或在原会话中查看。',
    receipt: '发送回执',
    readOnly: '此设备没有批准外发的权限。',
    decider: '替你回答提问',
    deciderOn: '已允许',
    deciderOff: '未开启',
    deciderSomeone: '这条消息的发送者',
    deciderWhat: (name: string) =>
      `允许后，这个 Agent 在这个对话里提出的单选问题会发到对话中，${name}可以直接在那里选，选了就算你的回答。你仍然可以在 Latch 里回答同一个问题。`,
    deciderLimits: '只包括 Agent 的提问。工具审批、放宽权限、派活、提交和合并，仍然只能由你在 Latch 里确认。',
    deciderScope: '只对这个话题里的这个对话和这一个人有效；对话里原先被允许的人会被换掉。来源插件更新或它的设置改动后，需要重新允许。',
    deciderUndo: '想收回时，回到这里点「收回」，立刻生效。',
    deciderEnable: (name: string) => `允许${name}在这里替你回答`,
    deciderConfirm: '确认允许',
    deciderCancel: '先不',
    deciderRevoke: '收回',
    deciderNeedsDirect: '先把这个会话改为直接回复，才能把提问发到对话里。',
    deciderLocal: '可在运行这个 Agent 的电脑上开启。',
    status: {
      available: '可起草',
      draft: '待审批',
      sending: '发送中',
      sent: '已发送',
      unknown: '发送结果未知',
      unavailable: '发送不可用',
      rejected: '已拒绝',
      expired: '已过期',
    },
  },
  {
    reply: 'Reply to original message',
    next: 'Future messages',
    direct: 'Reply directly',
    sentDirect: 'Replied directly',
    reviewMode: 'Review before sending',
    enableDirect: 'Enable direct replies',
    disableDirect: 'Require review again',
    privateGrant: 'This bot can reply directly in this chat. Its replies may include information this agent can access.',
    groupGrant: 'When someone mentions this bot, everyone in this group can receive its reply and the information it includes.',
    localGrant: 'Enable direct replies on the computer running this agent.',
    currentDraft: 'This draft still needs review.',
    draft: 'Draft reply',
    review: 'Review reply',
    details: 'View reply',
    routing: 'Account and delivery receipt',
    continueInLark: 'Continue chatting in the original Lark conversation',
    continueAtSource: 'Continue chatting in the original conversation',
    statusReadFailed: 'Could not load delivery status.',
    service: 'Source plugin',
    account: 'Sending account',
    destination: 'Send to',
    source: 'Original message',
    body: 'Full message to send',
    reviewedBody: 'Reply text',
    edit: 'Edit draft',
    save: 'Save draft',
    cancel: 'Cancel edit',
    approve: 'Approve and send',
    reject: 'Reject',
    notOffered:
      'The Agent answered this turn, but nothing became a draft: it did not write the whole answer as a reply, or the answer is over 4,000 characters or holds something that looks like a secret. Nothing has been sent yet. Pick one of its responses below, or write your own.',
    chooseAnswer: 'Use an Agent response from this turn',
    pick: 'Choose a response…',
    reload: 'Reload',
    check: 'Check delivery status',
    checking: 'Checking…',
    noReceipt: 'Checked. No delivery confirmation has arrived.',
    unavailableHelp: 'Check the original message and the sending account in the source plugin.',
    loading: 'Loading reply…',
    missing: 'This reply is no longer available.',
    changed: 'This draft changed on another device. Review the latest version before editing.',
    latest: 'View latest version',
    unknownHelp: 'The message may have been sent. Check the original receipt or conversation.',
    receipt: 'Delivery receipt',
    readOnly: 'This device cannot approve outgoing messages.',
    decider: 'Answering questions for you',
    deciderOn: 'Allowed',
    deciderOff: 'Off',
    deciderSomeone: 'the sender of this message',
    deciderWhat: (name: string) =>
      `Once allowed, single-choice questions this Agent asks in this conversation are posted there, and ${name} can choose right there. Their choice counts as your answer. You can still answer the same question in Latch.`,
    deciderLimits:
      'Only the Agent’s questions. Tool approvals, wider permissions, dispatching work, commits and merges still need you in Latch.',
    deciderScope:
      'Applies to this conversation in this topic and to this one person; anyone allowed here before is replaced. After the source plugin or its settings change, allow it again.',
    deciderUndo: 'To take it back, return here and choose Take back. It applies at once.',
    deciderEnable: (name: string) => `Let ${name} answer for you here`,
    deciderConfirm: 'Allow',
    deciderCancel: 'Not now',
    deciderRevoke: 'Take back',
    deciderNeedsDirect: 'Switch this conversation to direct replies first, so questions can be posted there.',
    deciderLocal: 'Turn this on from the computer running this agent.',
    status: {
      available: 'Ready to draft',
      draft: 'Awaiting approval',
      sending: 'Sending',
      sent: 'Sent',
      unknown: 'Delivery unknown',
      unavailable: 'Delivery unavailable',
      rejected: 'Rejected',
      expired: 'Expired',
    },
  },
)

type SourceShell = Pick<ShellState, 'snapshot' | 'catalog' | 'connection' | 'access' | 'refresh'>
export type SourceReplyTarget = Pick<PluginReplyView, 'id' | 'sessionId'>

function statusTone(status: PluginReplyView['status']) {
  if (status === 'sent') return 'done'
  if (status === 'sending') return 'running'
  if (status === 'draft' || status === 'unknown') return 'warn'
  return 'neutral'
}

const pendingSourceTurn = (_turn: Turn, node: ReactNode) => <AwaitingSourceTurn>{node}</AwaitingSourceTurn>

/** A record belongs only to its original turn, including when the history read is a partial window. */
export function useTopicSourceReplies(
  shell: SourceShell & Pick<ShellState, 'external'>,
  detail: TaskDetail | null,
  turns: readonly Turn[],
  visible: boolean,
) {
  const { snapshot, catalog, connection } = shell
  const sessionId =
    visible
    && readsAgents(snapshot)
    && shell.access.scopes.has('view')
    && catalog?.features?.sourceReplies
    && detail
    && topicOwner(detail.summary)
    && !detail.summary.automationId
    && !isPersonalChat(snapshot, detail.summary)
      ? detail.summary.id
      : null
  const arrival = snapshot.pluginTopics?.find(item => item.sessionId === sessionId)?.receivedAt
  const version = `${arrival ?? ''}:${connection}:${detail?.summary.status}:${turns.at(-1)?.key ?? ''}`
  const { read, reload, fresh } = useSourceReplies(snapshot, sessionId, version, connection === 'connected')
  const [target, setTarget] = useState<SourceReplyTarget | null>(null)
  useLasting(() => setTarget(null), [sessionId, snapshot.device.id])
  const rows = 'value' in read ? read.value?.replies : undefined
  const { device, instanceId } = snapshot
  const acknowledge = arrival && fresh && sessionId && rows ? shell.external.markVisible : undefined
  const latest = acknowledge ? turns.findLast(turn => turn.user && !turn.user.imported && !turn.user.steered)?.user?.id : undefined
  const hasLark = rows?.some(row => row.sessionId === sessionId && row.pluginId === 'lark')
  const wrapTurn = useMemo(() => {
    if (!sessionId || !rows) return undefined
    const byRequest = new Map(
      rows.filter(row => row.sessionId === sessionId && row.pluginId === 'lark').map(row => [row.turnRequestId, row]),
    )
    if (!byRequest.size && !latest) return undefined
    return (turn: Turn, node: ReactNode) => {
      const row = turn.user?.requestId && !turn.user.imported && !turn.user.steered ? byRequest.get(turn.user.requestId) : undefined
      return row ? (
        <FeishuConversationTurn
          key={`${instanceId}:${device.id}:${row.id}`}
          device={device}
          row={row}
          onVisible={latest === turn.user?.id ? acknowledge : undefined}
          open={() => setTarget({ sessionId, id: row.id })}>
          {node}
        </FeishuConversationTurn>
      ) : latest && latest === turn.user?.id && acknowledge ? (
        <>
          {node}
          <ObserveSourceInput messageId={latest} onVisible={acknowledge} />
        </>
      ) : (
        node
      )
    }
  }, [sessionId, rows, device, instanceId, latest, acknowledge])
  const cards = useMemo(() => {
    if (!sessionId || !rows?.length) return undefined
    const byTurn = new Map(turns.flatMap(turn => (turn.user?.requestId ? [[turn.user.requestId, turn] as const] : [])))
    const placed = new Map<string, ReactNode>()
    for (const row of rows) {
      if (row.sessionId !== sessionId || row.pluginId === 'lark') continue
      const turn = byTurn.get(row.turnRequestId)
      if (!turn) continue
      const action = row.status === 'available' ? COPY.draft : row.status === 'draft' ? COPY.review : COPY.details
      placed.set(
        turn.key,
        <div className="source-reply-entry" data-source-reply={row.id}>
          <div>
            <strong>{COPY.reply}</strong> · <VisibleText text={row.destination} />
          </div>
          <StatusWord tone={statusTone(row.status)}>
            {row.automatic && row.status === 'sent' ? COPY.sentDirect : COPY.status[row.status]}
          </StatusWord>
          <Button size="xs" onClick={() => setTarget({ id: row.id, sessionId })}>
            {action}
          </Button>
        </div>,
      )
    }
    return placed.size ? placed : undefined
  }, [turns, rows, sessionId])
  const found =
    sessionId && target?.sessionId === sessionId ? rows?.find(row => row.id === target.id && row.sessionId === sessionId) : undefined
  const replies = found ? turns.find(turn => turn.user?.requestId === found.turnRequestId)?.replies : undefined
  const knownSource =
    !!sessionId && (snapshot.pluginTopics?.some(row => row.sessionId === sessionId) || rows?.some(row => row.sessionId === sessionId))
  // Archived topics are absent from the inbox. Wait for their own index before showing any transport input.
  const pending = !fresh && (knownSource || (!!sessionId && detail?.summary.archived))
  return {
    cards,
    wrapTurn: pending ? pendingSourceTurn : wrapTurn,
    historyHint: hasLark ? COPY.continueInLark : knownSource ? COPY.continueAtSource : undefined,
    statusNotice:
      pending && (read.state === 'failed' || read.state === 'missing') ? (
        <InlineNotice
          tone="warn"
          action={
            <Button size="xs" onClick={reload}>
              {COPY.reload}
            </Button>
          }>
          {COPY.statusReadFailed}
        </InlineNotice>
      ) : null,
    dialog: found ? (
      <SourceReplyDialog
        key={`${snapshot.device.id}:${found.id}`}
        shell={shell}
        target={found}
        answers={replies}
        onClose={() => {
          setTarget(null)
          reload()
        }}
      />
    ) : null,
  }
}

/** Both the workbench and the source turn open the same Host-owned draft and receipt. */
export function SourceReplyDialog({
  shell,
  target,
  answers,
  onClose,
}: {
  shell: SourceShell
  target: SourceReplyTarget
  answers?: readonly Message[] | undefined
  onClose: () => void
}) {
  const api = useApi()
  const { snapshot, access, connection, refresh } = shell
  const session = snapshot.tasks.find(task => task.id === target.sessionId)
  const allowed = readsAgents(snapshot) && access.scopes.has('view') && !!session && shell.catalog?.features?.sourceReplies === true
  const { read, reload } = useSourceReply(snapshot, allowed ? target : null, `${connection}:${session?.status}`, connection === 'connected')
  const detail = read.state === 'ready' ? read.value.reply : undefined
  const fetched = detail?.sessionId === target.sessionId && detail.id === target.id ? detail : undefined
  const [check, setCheck] = useState<'idle' | 'reading' | 'checked'>('idle')
  const [checkError, setCheckError] = useState('')
  const [confirmed, setConfirmed] = useState<PluginReplyView>()
  const row = fetched && confirmed?.id === fetched.id && confirmed.revision > fetched.revision ? confirmed : fetched
  const [edit, setEdit] = useState<{ revision: number; text: string } | null>(null)
  const onSettled = useCallback(() => {
    reload()
    void refresh()
  }, [reload, refresh])
  const writes = useAgentWrites(onSettled, undefined, { deviceId: snapshot.device.id, allowed })
  const online = connection === 'connected' && allowed && session !== undefined && !session.archived && !sessionReadOnly(session)
  const policyWrites = useAgentWrites(onSettled, undefined, {
    deviceId: snapshot.device.id,
    allowed: allowed && access.admin,
    localConfirmation: true,
  })
  const [policyOpen, setPolicyOpen] = useState(false)
  const policy = fetched?.policy
  const direct = policy?.mode === 'direct'
  const policyOnline = direct ? connection === 'connected' && allowed : online
  const changePolicy = () => {
    if (
      !policy
      || !access.admin
      || !policyOnline
      || (!direct && (!access.local || !access.scopes.has('approve:elevated') || !access.scopes.has('run')))
    )
      return
    void policyWrites.run('policy', sourceReplyPath(target) + '/policy', 'POST', {
      mode: direct ? 'review' : 'direct',
      baseRevision: policy.revision,
    })
  }
  const deciderWrites = useAgentWrites(onSettled, undefined, {
    deviceId: snapshot.device.id,
    allowed: allowed && access.admin,
    localConfirmation: true,
  })
  const [deciderOpen, setDeciderOpen] = useState(false)
  const [deciderAsking, setDeciderAsking] = useState(false)
  const decider = deciderControl({
    feature: shell.catalog?.features?.pluginDecisions === true,
    reply: fetched,
    access: { admin: access.admin, local: access.local, elevated: access.scopes.has('approve:elevated') && access.scopes.has('run') },
  })
  // Giving it writes to a live topic; taking it back only needs the Host.
  const deciderOnline = decider.show && decider.granted ? connection === 'connected' && allowed : online
  const changeDecider = (mode: 'on' | 'off') => {
    if (!decider.show || decider.action !== (mode === 'on' ? 'grant' : 'revoke') || !deciderOnline) return
    setDeciderAsking(false)
    void deciderWrites.run('decider', sourceReplyPath(target) + '/decider', 'POST', { mode, baseRevision: decider.revision })
  }
  const deciderBusy = !deciderOnline || deciderWrites.saving || deciderWrites.held
  const deciderName = decider.show && decider.name ? `「${decider.name}」` : COPY.deciderSomeone
  const active = row?.status === 'available' || row?.status === 'draft'
  const canEdit = online && active && access.scopes.has('run')
  const canApprove = online && row?.status === 'draft' && access.scopes.has('approve:elevated')
  const unresolved = writes.held && writes.state?.write.body.baseRevision === row?.revision
  const busy = writes.saving || unresolved
  const editing = row && canEdit && (edit !== null || row.status === 'available')
  const text = edit?.text ?? ''
  const changed = edit !== null && edit.revision !== row?.revision
  const current = (result: { reply: PluginReplyView } | undefined) => {
    if (!result || result.reply.id !== target.id || result.reply.sessionId !== target.sessionId) return
    setConfirmed(result.reply)
    setEdit(null)
  }
  async function save() {
    if (!row || !canEdit || busy || !text.trim() || changed) return
    current(
      await writes.run<{ reply: PluginReplyView }>('draft', `${sourceReplyPath(target)}/draft`, 'POST', {
        baseRevision: row.revision,
        text,
      }),
    )
  }
  async function decide(decision: 'allow' | 'reject') {
    if (!row || row.status !== 'draft' || busy || editing || !online || (decision === 'allow' && !canApprove)) return
    current(
      await writes.run<{ reply: PluginReplyView }>('decision', `${sourceReplyPath(target)}/decision`, 'POST', {
        baseRevision: row.revision,
        decision,
      }),
    )
  }
  async function checkDelivery() {
    if (connection !== 'connected' || check === 'reading') return
    setCheck('reading')
    setCheckError('')
    try {
      const { reply } = await api<{ reply: PluginReplyView }>(sourceReplyPath(target))
      if (reply.id !== target.id || reply.sessionId !== target.sessionId) throw new MessageError(COPY.missing)
      setConfirmed(previous => (!previous || previous.revision <= reply.revision ? reply : previous))
      setCheck('checked')
    } catch (error) {
      setCheck('idle')
      setCheckError(errorMessage(error))
    } finally {
      reload()
    }
  }
  const candidates = answers?.filter(
    message =>
      message.role === 'assistant'
      && !message.interrupted
      && (!message.state || message.state === 'completed')
      && message.text.trim()
      && !message.clipped?.includes('text'),
  )
  const footer =
    row && editing ? (
      <>
        {row.status === 'draft' && (
          <Button variant="ghost" onClick={() => setEdit(null)} disabled={busy}>
            {COPY.cancel}
          </Button>
        )}
        <Button variant="primary" disabled={busy || !text.trim() || changed} onClick={() => void save()}>
          {COPY.save}
        </Button>
      </>
    ) : row?.status === 'draft' && online ? (
      <>
        <Button disabled={busy} onClick={() => void decide('reject')}>
          {COPY.reject}
        </Button>
        {canApprove && (
          <Button variant="primary" disabled={busy} onClick={() => void decide('allow')}>
            {COPY.approve}
          </Button>
        )}
      </>
    ) : row && (row.status === 'unknown' || row.status === 'sending') ? (
      <Button onClick={() => void checkDelivery()} disabled={check === 'reading' || connection !== 'connected'}>
        {check === 'reading' ? COPY.checking : COPY.check}
      </Button>
    ) : undefined
  if (!allowed) return null
  const deliveryFacts = row && (
    <dl className="source-reply-facts">
      <dt>{COPY.service}</dt>
      <dd>
        <VisibleText text={row.pluginId} />
      </dd>
      <dt>{COPY.account}</dt>
      <dd>
        <VisibleText text={row.account} />
      </dd>
      <dt>{COPY.destination}</dt>
      <dd>
        <VisibleText text={row.destination} />
      </dd>
      {row.pluginId !== 'lark' && (
        <>
          <dt>{COPY.source}</dt>
          <dd>
            <VisibleText text={row.message} />
          </dd>
        </>
      )}
    </dl>
  )
  const showRouting = row?.pluginId !== 'lark' || active
  const receipt = row?.receipt && (
    <p>
      {COPY.receipt} · <VisibleText text={row.receipt} />
    </p>
  )
  return (
    <Dialog
      open
      secure
      size="lg"
      title={(row && feishuReviewCopy(row)) ?? COPY.reply}
      onClose={() => {
        if (!busy) onClose()
      }}
      dismissible={!busy}
      footer={footer}
      className="source-reply-dialog">
      {row ? (
        <>
          {showRouting && deliveryFacts}
          {row.pluginId === 'lark' && (
            <p className="source-chat-reply-context">
              <span>{COPY.source}</span> <VisibleText text={row.chat?.body ?? row.message} />
            </p>
          )}
          <StatusWord tone={statusTone(row.status)}>
            {row.automatic && row.status === 'sent' ? COPY.sentDirect : COPY.status[row.status]}
          </StatusWord>
          {editing ? (
            <>
              {row.status === 'available' && candidates?.length ? <InlineNotice tone="warn">{COPY.notOffered}</InlineNotice> : null}
              {!text && candidates?.length ? (
                <label className="source-reply-picker">
                  {COPY.chooseAnswer}
                  <select
                    value=""
                    disabled={busy}
                    onChange={event => {
                      const answer = candidates.find(item => item.id === event.target.value)
                      if (answer)
                        setEdit({ revision: row.revision, text: row.pluginId === 'lark' ? feishuDraftText(answer.text) : answer.text })
                    }}>
                    <option value="">{COPY.pick}</option>
                    {candidates.map(item => (
                      <option key={item.id} value={item.id}>
                        {escapeHiddenCharacters(row.pluginId === 'lark' ? feishuDraftText(item.text) : item.text).slice(0, 100)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <TextAreaField
                label={COPY.body}
                rows={6}
                value={text}
                disabled={busy}
                maxLength={4000}
                onChange={event => setEdit({ revision: edit?.revision ?? row.revision, text: event.target.value })}
              />
              {changed && (
                <InlineNotice
                  tone="warn"
                  action={
                    <Button size="sm" onClick={() => setEdit(null)}>
                      {COPY.latest}
                    </Button>
                  }>
                  {COPY.changed}
                </InlineNotice>
              )}
            </>
          ) : row.text !== undefined ? (
            <div className="source-reply-content">
              <div className="source-reply-heading">
                <strong>{active ? COPY.body : COPY.reviewedBody}</strong>
                {canEdit && (
                  <Button size="sm" disabled={busy} onClick={() => setEdit({ revision: row.revision, text: row.text ?? '' })}>
                    {COPY.edit}
                  </Button>
                )}
              </div>
              <p>
                <VisibleText text={row.text} />
              </p>
            </div>
          ) : null}
          {row.decided?.map(item => (
            <p key={item.at} className="source-chat-decided">
              <VisibleText text={decidedLine(row.pluginId, item)} />
            </p>
          ))}
          {row.status === 'draft' && !access.scopes.has('approve:elevated') && <p>{COPY.readOnly}</p>}
          {row.status === 'unknown' && <InlineNotice tone="warn">{check === 'checked' ? COPY.noReceipt : COPY.unknownHelp}</InlineNotice>}
          {row.status === 'unavailable' && <InlineNotice tone="warn">{COPY.unavailableHelp}</InlineNotice>}
          {checkError && <InlineNotice tone="error">{checkError}</InlineNotice>}
          {!showRouting ? (
            <details className="source-chat-technical">
              <summary>{COPY.routing}</summary>
              {deliveryFacts}
              {receipt}
            </details>
          ) : (
            receipt
          )}
          {policy && (
            <details className="source-reply-policy" open={policyOpen} onToggle={event => setPolicyOpen(event.currentTarget.open)}>
              <summary>
                {COPY.next} · {direct ? COPY.direct : COPY.reviewMode}
              </summary>
              <p>{policy.audience === 'private' ? COPY.privateGrant : COPY.groupGrant}</p>
              {direct && row.status === 'draft' && <p>{COPY.currentDraft}</p>}
              {access.admin && (direct || (access.local && access.scopes.has('approve:elevated') && access.scopes.has('run'))) ? (
                <Button size="xs" onClick={changePolicy} disabled={!policyOnline || policyWrites.saving || policyWrites.held}>
                  {direct ? COPY.disableDirect : COPY.enableDirect}
                </Button>
              ) : !direct && access.admin && !access.local ? (
                <p>{COPY.localGrant}</p>
              ) : null}
              <InlineConfirm active={policyWrites.saving} rank={2} reveal />
              <WriteNotice
                state={policyWrites.state}
                onAbandon={() => {
                  policyWrites.clear()
                  reload()
                }}
                onReload={reload}
                onRetry={() => {
                  void policyWrites.retry()
                }}
              />
            </details>
          )}
          {decider.show && (
            <details className="source-reply-policy" open={deciderOpen} onToggle={event => setDeciderOpen(event.currentTarget.open)}>
              <summary>
                {COPY.decider} · {decider.granted ? COPY.deciderOn : COPY.deciderOff}
              </summary>
              <p>
                <VisibleText text={COPY.deciderWhat(deciderName)} />
              </p>
              <p>{COPY.deciderLimits}</p>
              <p>{COPY.deciderScope}</p>
              <p>{COPY.deciderUndo}</p>
              {decider.action === 'revoke' ? (
                <Button size="xs" onClick={() => changeDecider('off')} disabled={deciderBusy}>
                  {COPY.deciderRevoke}
                </Button>
              ) : decider.action === 'grant' && deciderAsking ? (
                <div className="source-reply-decider-confirm">
                  <Button size="xs" variant="primary" onClick={() => changeDecider('on')} disabled={deciderBusy}>
                    {COPY.deciderConfirm}
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setDeciderAsking(false)}>
                    {COPY.deciderCancel}
                  </Button>
                </div>
              ) : decider.action === 'grant' ? (
                <Button size="xs" onClick={() => setDeciderAsking(true)} disabled={deciderBusy}>
                  <VisibleText text={COPY.deciderEnable(deciderName)} />
                </Button>
              ) : decider.hint === 'needs-direct' ? (
                <p>{COPY.deciderNeedsDirect}</p>
              ) : decider.hint === 'local' ? (
                <p>{COPY.deciderLocal}</p>
              ) : null}
              <InlineConfirm active={deciderWrites.saving} rank={2} reveal />
              <WriteNotice
                state={deciderWrites.state}
                onAbandon={() => {
                  deciderWrites.clear()
                  reload()
                }}
                onReload={reload}
                onRetry={() => {
                  void deciderWrites.retry()
                }}
              />
            </details>
          )}
          {active && (
            <WriteNotice
              state={writes.held && !unresolved ? null : writes.state}
              onAbandon={() => {
                writes.clear()
                reload()
              }}
              onRetry={() => {
                void writes.retry<{ reply: PluginReplyView }>().then(current)
              }}
              onReload={reload}
            />
          )}
        </>
      ) : read.state === 'failed' ? (
        <InlineNotice tone="error" action={<Button onClick={reload}>{COPY.reload}</Button>}>
          {read.message}
        </InlineNotice>
      ) : (
        <p>{read.state === 'loading' ? COPY.loading : COPY.missing}</p>
      )}
    </Dialog>
  )
}
