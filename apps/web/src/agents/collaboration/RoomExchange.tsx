import { useState } from 'react'
import { flushSync } from 'react-dom'
import { sourceCurrent, type ReviewExcerpt } from './evidence.ts'
import { hasLocalPath, SHARE_TEXT } from './shareText.ts'
import { continueInDraft, useRoomDestinations } from './roomDraft.ts'
import { roomAddress } from './roomAddress.ts'
import { DecisionDestination } from './DecisionDestination.tsx'
import { ArrowUp, UsersRound } from 'lucide-react'
import {
  AGENT_ROOM_LIMITS,
  PROJECT_LEDGER_TEXT_LIMIT,
  looksSecret,
  resolveMentionDispatchTargets,
  unknownRoomAddress,
  type AgentRoomMessage,
  type AgentRoomPlan,
  type AgentRoomSummary,
  type SessionSourceVersion,
} from '@latch-code/protocol'
import { Button, Checkbox, Icon, IconButton, SegmentedControl, TextAreaField } from '@latch-code/ui'
import { VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../../core/i18n.ts'
import { useApi } from '../../core/hostScope.tsx'
import { snapshotAuthority } from '../../core/useHarness.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { findAgent, readsAgents } from '../model.ts'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { matchesRoomPost, postAgentRoomMessage, roomMemberLabel } from '../rooms/roomsModel.ts'
import type { RoomResponseDrafts } from './roomResponseDrafts.ts'
import { ReviewedAction } from './ReviewedAction.tsx'

export const EXCHANGE_COPY = defineCopy(
  {
    route: '本轮协作',
    plan: '选择回应人',
    audience: '全室可见',
    selected: (n: number) => formatNumber(n) + ' 位回应',
    ordered: (n: number) => formatNumber(n) + ' 位接力',
    attached: '含摘录',
    stale: '摘录已失效',
    staleHelp: '来源已更新或暂时不可用。请返回重新核对，或去掉摘录只发问题。',
    recheck: '请重新核对成员',
    recordOnly: '不启动任务',
    differentProject: '这间聊天室未关联来源项目。下方摘录会对全室可见，请先删去不适合共享的内容。',
    multipleProjects: '答复引用了多个项目。全室都会看到你分享的摘录，请先删去其他项目中不适合共享的内容。',
    single: '只问一位',
    parallel: '同时回应',
    relay: '依次接力',
    clarify: '先追问',
    decision: '回复决定',
    park: '暂存文字',
    kept: '文字已暂存，离开聊天室后清除。',
    parkHint: '只在本次打开聊天室期间保留文字。',
    discard: '清除暂存',
    continueAsking: '继续追问',
    continueDecision: '继续写决定',
    settled: '原问题已处理或发生变化，请返回聊天室核对。',
    share: '请大家评审',
    excerpt: '带上选中的摘录',
    material: '要分享的文字',
    question: '想让大家讨论什么？',
    ask: '追问内容',
    decisionText: '你的决定',
    submit: '发到聊天室',
    answer: '只记录决定',
    continue: '记录并加入草稿',
    draftOnly: '草稿待你发送',
    saved: '已记录决定，没有启动任务。',
    afterRetry: '核对确认后才会加到会话草稿。切换页面后可在聊天室选择「带回项目」。',
    questionFrom: '请你决定',
    readers: '谁能看到',
    keep: '本次只追问，原问题会继续留在「需要你」里。',
    up: (name: string) => '提前 ' + name,
    recipients: '谁来回应',
    room: '发到哪里',
    whole: '只有选中的成员会回应。文字中的 @ 不会邀请其他人。',
    caution: '只分享这里的文字，不附主对话历史、记忆或原文件。成员沿用自己在聊天室里的上下文与权限。',
    noRelay: '自动接力已暂停。请先在聊天室恢复，或选择同时回应。',
    missing: '这间聊天室已不可用，或其项目、成员已变化。请返回重新核对。',
    unavailable: '不可用',
    remote: '在其他电脑上，请在聊天室里 @ 它',
    pick: '选择聊天室',
    ready: '已发到聊天室',
    defaultQuestion: '请分别说说你看到的风险和还需要我决定的地方。',
    none: '请选择一位成员',
    multi: '请至少选两位成员',
    preview: '接力顺序',
    speakers: '回应人',
    literal: '@ 不改变回应人',
    more: '在场成员',
    all: '选中全部可用成员',
    other: '已移除的成员',
  },
  {
    route: 'This round',
    plan: 'Choose responders',
    audience: 'Visible to the room',
    selected: (n: number) => plural(n, { one: '{n} responder', other: '{n} responders' }),
    ordered: (n: number) => formatNumber(n) + ' in order',
    attached: 'Includes excerpt',
    stale: 'Excerpt out of date',
    staleHelp: 'The source changed or is unavailable. Go back and check it again, or remove the excerpt and send just the question.',
    recheck: 'Recheck members',
    recordOnly: 'No task starts',
    differentProject:
      'This room is outside the source project. Everyone in it will see the excerpt. Remove anything that should stay private.',
    multipleProjects: 'This reply refers to multiple projects. Remove anything the whole room should not see.',
    single: 'One',
    parallel: 'Parallel',
    relay: 'In order',
    clarify: 'Ask first',
    decision: 'Reply with a decision',
    park: 'Save text',
    kept: 'Text saved until you leave this room.',
    parkHint: 'Only the text stays while this room is open.',
    discard: 'Clear saved text',
    continueAsking: 'Resume question',
    continueDecision: 'Resume decision',
    settled: 'The question changed or was answered. Check the room before continuing.',
    share: 'Invite a review',
    excerpt: 'Include the selected excerpt',
    material: 'Text to share',
    question: 'What should the room discuss?',
    ask: 'Follow-up question',
    decisionText: 'Your decision',
    submit: 'Send to room',
    answer: 'Record only',
    continue: 'Record and add to draft',
    draftOnly: 'Draft only',
    saved: 'Decision recorded. No work started.',
    afterRetry: 'The draft waits for a confirmed receipt. After leaving, use Take to project in the room.',
    questionFrom: 'Needs a decision',
    readers: 'Who can read this',
    keep: 'The original decision stays open while you ask.',
    up: (name: string) => 'Move up ' + name,
    recipients: 'Who responds',
    room: 'Destination',
    whole: 'Only selected members will respond. Quoted @names do not invite anyone.',
    caution:
      'Only this text is shared. No private history, memories or source files are attached. Members keep their room sessions and permissions.',
    noRelay: 'Handoffs are paused. Resume them first or choose parallel responses.',
    missing: 'The room is unavailable, or its members or project changed. Go back and check again.',
    unavailable: 'Unavailable',
    remote: 'Use the room to contact remote members',
    pick: 'Choose a room',
    ready: 'Sent to the room',
    defaultQuestion: 'Please flag risks and any decisions you need me to make.',
    none: 'Choose one member',
    multi: 'Choose at least two members',
    preview: 'Order',
    speakers: 'Responders',
    literal: '@names are text only',
    more: 'Members',
    all: 'Select all available members',
    other: 'Former member',
  },
)
const C = EXCHANGE_COPY
export type ExchangeOrigin =
  | { kind: 'decision' | 'clarify'; question: AgentRoomMessage }
  | { kind: 'discuss'; draft?: string }
  | ({ kind: 'share'; prompt?: string } & ReviewExcerpt)

type Props = {
  shell: ShellState
  room: AgentRoomSummary
  origin: ExchangeOrigin
  drafts?: RoomResponseDrafts
  pending?: boolean
  close: () => void
  onPosted?: (msg: AgentRoomMessage, openingDraft: boolean) => void
}

const RECORD = defineCopy(
  {
    publish: '同时记入项目决议',
    next: '本次只记录，不添加到会话草稿。记录后打开「项目总览」中的「项目决议」，核对编号和执行范围，再选「加入原会话草稿」。',
    scope: '项目成员和统筹可见决定原文。关联任务将按这项决定核对交付。不会自动派发。',
    target: '适用任务',
    general: '仅记入项目',
    long: '项目决议限 2,400 字。',
  },
  {
    publish: 'Also record in project decisions',
    next: 'Recording leaves your draft unchanged. Open Decisions in Project overview, check the decision number and review the scope. Then choose “Add to the session draft”.',
    scope: 'Project members and the coordinator can read this decision. A linked task will require matching evidence. No work starts.',
    target: 'Applies to',
    general: 'Project only',
    long: 'Use up to 2,400 characters.',
  },
)
function Exchange({ shell, room, origin, close, onPosted, drafts, pending = true }: Props) {
  const api = useApi()
  const [initial] = useState(room)
  const share = origin.kind === 'share'
  const destination = shell.catalog?.workspaces.find(project => project.id === initial.workspaceId)
  const crossProject = share && (origin.mixedProjects || (origin.projectId && origin.projectId !== initial.workspaceId))
  const deciding = origin.kind === 'decision'
  const canPublish = !!(deciding && initial.workspaceId && destination && shell.catalog?.features?.projectLedger)
  const [publish, setPublish] = useState(false)
  const [taskId, setTaskId] = useState('')
  const choices = (shell.snapshot.items ?? []).filter(item => !item.closedAt && !item.private && item.projectId === initial.workspaceId)
  const milestone = shell.snapshot.projectCoordinators?.find(p => p.projectId === initial.workspaceId)?.milestone ?? 0
  const clarifying = origin.kind === 'clarify'
  // Only the project ledger knows the assigned decision number and which sessions may apply it.
  const destinations = useRoomDestinations(shell, deciding && !publish ? initial.workspaceId : undefined)
  const [selectedTarget, choose] = useState<SessionSourceVersion>()
  const target = publish ? undefined : selectedTarget
  const draft = destinations.candidates.find(task => task.id === target?.sessionId)
  const current = !!target && sourceCurrent(draft, target)
  const busy = !!draft && shell.submission.isTargetBusy(`session:${draft.id}`)
  const quoted = deciding || clarifying ? origin.question : undefined
  const available = initial.memberIds.filter(id => {
    const a = findAgent(shell.snapshot, id)
    return a?.available && !a.workComputer
  })
  const [mode, selectMode] = useState<AgentRoomPlan['mode']>(
    deciding ? 'decision' : clarifying ? 'clarify' : available.length < 2 ? 'single' : room.autoRelay ? 'relay' : 'parallel',
  )
  const [chosen, select] = useState<string[]>(() => (clarifying && quoted?.author.kind === 'agent' ? [quoted.author.agentId] : []))
  const [excerpt, setExcerpt] = useState(share ? origin.text : '')
  const [include, check] = useState(share && !!origin.text)
  const saved = 'question' in origin && drafts?.get(origin.question.id, origin.kind)
  const [message, write] = useState(
    share ? (origin.prompt ?? C.defaultQuestion) : origin.kind === 'discuss' ? (origin.draft ?? '') : saved || '',
  )
  const single = mode === 'single' || mode === 'clarify'
  const candidates = initial.memberIds.map(id => ({ id, agent: findAgent(shell.snapshot, id) }))
  const local = available
  const selected = chosen.filter(id => local.includes(id))
  if (chosen.length !== selected.length) select(selected)
  const localRoster = candidates.flatMap(({ agent }) => agent ?? [])
  const nameOf = (id: string) => {
    const agent = findAgent(shell.snapshot, id)
    return agent ? roomMemberLabel(agent, localRoster) : C.other
  }
  const validAudience = roomAddress(room) === roomAddress(initial)
  const ok = deciding || (single ? selected.length === 1 : selected.length >= 2)
  const stale = share && include && !!origin.sourceStale
  const text = [include && !stale ? excerpt.trim() : '', message.trim()].filter(Boolean).join('\n\n')
  // A draft can retain @mentions from the free-form composer, but the confirmed plan alone routes this post.
  const addresses = !deciding && text.includes('@') && resolveMentionDispatchTargets(text, localRoster)
  const literal = addresses && !!(addresses.mentions.length || addresses.ambiguous || unknownRoomAddress(text, localRoster))
  const secret = looksSecret(text)
  const path =
    share
    && hasLocalPath(
      text,
      shell.catalog?.workspaces.find(item => item.id === origin.projectId),
    )
  const length = text.length
  const cap = AGENT_ROOM_LIMITS.messageChars
  const disabled = mode === 'relay' && !room.autoRelay
  const audience = [
    C.audience,
    deciding
      ? target
        ? C.draftOnly
        : C.recordOnly
      : !ok
        ? single
          ? C.none
          : C.multi
        : mode === 'relay'
          ? C.ordered(selected.length)
          : C.selected(selected.length),
    stale ? C.stale : include && excerpt.trim() && C.attached,
    literal && C.literal,
  ]
    .filter(Boolean)
    .join(' · ')
  const title = share ? C.share : deciding ? C.decision : clarifying ? C.clarify : C.plan
  const move = (i: number) => {
    const copy = [...selected]
    copy.splice(i - 1, 0, copy.splice(i, 1)[0])
    select(copy)
  }
  return (
    <ReviewedAction
      shell={shell}
      title={title}
      note={validAudience ? audience : C.recheck}
      heldSummary={
        <div className="collab-block">
          <strong>
            <VisibleText text={initial.title} />
          </strong>
          <span className="collab-detail">
            <VisibleText text={[shell.snapshot.hostName, C[mode], ...(deciding ? [] : selected.map(nameOf))].filter(Boolean).join(' · ')} />
          </span>
          {publish && <p className="collab-detail">{RECORD.next}</p>}
          {target && <p className="collab-detail">{C.afterRetry}</p>}
        </div>
      }
      receipt={{ kind: 'post', roomId: initial.id, mode, ...(quoted ? { replyToId: quoted.id } : {}) }}
      action={deciding ? (target ? C.continue : C.answer) : C.submit}
      valid={
        validAudience
        && pending
        && ok
        && chosen.length === selected.length
        && (!target || (current && !busy))
        && !!message.trim()
        && !stale
        && (!include || !!excerpt.trim())
        && !secret
        && (!publish || (canPublish && text.length <= PROJECT_LEDGER_TEXT_LIMIT && (!taskId || choices.some(item => item.id === taskId))))
        && length <= cap
        && !disabled
      }
      close={close}
      submit={async requestId => {
        const sent = {
          requestId,
          text,
          ...(quoted ? { replyToId: quoted.id } : {}),
          plan: {
            mode,
            responders: selected,
            ...(canPublish && publish ? { decisionFor: { milestone, ...(taskId ? { workItemId: taskId } : {}) } } : {}),
            audience: initial.memberIds,
            workspaceId: initial.workspaceId ?? null,
            ...(share ? { excerptOnly: true as const } : {}),
          },
        }
        const response = await postAgentRoomMessage(api, initial.id, sent)
        return response.room?.room?.id === initial.id && matchesRoomPost(response.message, sent)
          ? { msg: response.message, target: sent.plan.decisionFor ? undefined : target }
          : undefined
      }}
      done={({ msg, target: approved }) => {
        const continuing = !!approved && !!initial.workspaceId
        flushSync(() => {
          if ('question' in origin) drafts?.save(origin.question.id, origin.kind, '')
          close()
          if (onPosted) onPosted(msg, continuing)
          else if (!continuing) shell.openAgentRoom(initial.id, undefined, msg.id)
        })
        if (approved && initial.workspaceId) continueInDraft(shell, initial, initial.workspaceId, approved, msg.text)
      }}>
      <div className="collab-scope collab-room-brief">
        <Icon icon={UsersRound} size={20} />
        <div>
          <strong>
            <VisibleText text={initial.title} />
          </strong>
          <p className="collab-detail">
            <VisibleText text={[shell.snapshot.hostName, destination?.name].filter(Boolean).join(' · ')} />
          </p>
        </div>
        <div className="collab-audience">
          <small>{C.readers}</small>
          <p>
            <VisibleText text={initial.memberIds.map(nameOf).join('、')} />
          </p>
        </div>
      </div>
      {!validAudience && (
        <p className="collab-warn" role="alert">
          {C.missing}
        </p>
      )}
      {crossProject && include && !stale && (
        <p className="collab-warn" role="status">
          {origin.mixedProjects ? C.multipleProjects : C.differentProject}
        </p>
      )}
      {canPublish && (
        <div className="collab-block" data-lock="">
          <Checkbox checked={publish} onChange={e => setPublish(e.target.checked)} label={RECORD.publish} description={RECORD.scope} />
          {publish && (
            <label className="collab-detail">
              {RECORD.target}
              <select className="pl-choice" value={taskId} onChange={e => setTaskId(e.target.value)}>
                <option value="">{RECORD.general}</option>
                {choices.map(i => (
                  <option key={i.id} value={i.id}>
                    {i.title}
                  </option>
                ))}
              </select>
              {text.length > PROJECT_LEDGER_TEXT_LIMIT && <span role="alert">{RECORD.long}</span>}
            </label>
          )}
        </div>
      )}
      {clarifying && <p className="collab-detail">{C.keep}</p>}
      {quoted && (
        <blockquote className="collab-quote collab-asked">
          {quoted.author.kind === 'agent' && (
            <strong className="collab-person">
              <AgentAvatar avatar={findAgent(shell.snapshot, quoted.author.agentId)?.avatar ?? 'unknown'} size={22} still />
              <VisibleText text={nameOf(quoted.author.agentId)} />
              {deciding && <small>{C.questionFrom}</small>}
            </strong>
          )}
          <VisibleText text={quoted.text} />
        </blockquote>
      )}
      {share && <Checkbox checked={include} label={C.excerpt} description={C.caution} onChange={e => check(e.target.checked)} />}
      {stale && (
        <p role="alert" className="collab-warn">
          {C.staleHelp}
        </p>
      )}
      {include && !stale && (
        <TextAreaField
          label={C.material}
          rows={excerpt.length > 100 || excerpt.includes('\n') ? 3 : 2}
          maxLength={cap}
          value={excerpt}
          onChange={e => setExcerpt(e.target.value)}
        />
      )}
      <TextAreaField
        label={deciding ? C.decisionText : clarifying ? C.ask : C.question}
        rows={share ? 2 : 3}
        value={message}
        maxLength={cap}
        onChange={e => write(e.target.value)}
      />
      {secret ? (
        <p role="alert" className="collab-warn">
          {SHARE_TEXT.secret}
        </p>
      ) : (
        path && (
          <p role="status" className="collab-detail">
            {SHARE_TEXT.path}
          </p>
        )
      )}
      {!pending && (
        <p role="alert" className="collab-warn">
          {C.settled}
        </p>
      )}
      {drafts && 'question' in origin && validAudience && pending && (
        <div className="collab-line collab-draft-choice">
          <span className="collab-detail">{C.parkHint}</span>
          {saved && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                drafts.save(origin.question.id, origin.kind, '')
                if (message === saved) write('')
              }}>
              {C.discard}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={!message.trim() || secret || saved === message}
            onClick={() => {
              if (drafts.save(origin.question.id, origin.kind, message)) {
                close()
                shell.setToast({ tone: 'ok', text: C.kept })
              }
            }}>
            {C.park}
          </Button>
        </div>
      )}
      {deciding
        && (publish ? (
          <p role="status" className="collab-detail">
            {RECORD.next}
          </p>
        ) : (
          <DecisionDestination options={destinations} target={target} current={current} busy={busy} choose={choose} />
        ))}
      {length > cap && (
        <p className="collab-warn" role="alert">
          {formatNumber(length)} / {formatNumber(cap)}
        </p>
      )}
      {!deciding && (
        <>
          <div className="collab-routing">
            <div className="collab-line">
              <strong>{C.recipients}</strong>
              {!single && selected.length < local.length && (
                <button type="button" className="collab-select" onClick={() => select(local)}>
                  {C.all}
                </button>
              )}
            </div>
            {!clarifying && (
              <SegmentedControl
                label={C.recipients}
                value={mode}
                size="md"
                options={[
                  { value: 'single', label: C.single },
                  { value: 'parallel', label: C.parallel, disabled: local.length < 2 },
                  { value: 'relay', label: C.relay, disabled: local.length < 2 || !room.autoRelay },
                ]}
                onValueChange={m => {
                  selectMode(m)
                  if (m === 'single') select(selected.slice(0, 1))
                }}
              />
            )}
            <div className="collab-choice-list">
              {candidates.map(({ agent, id }) => {
                const index = selected.indexOf(id)
                const name = nameOf(id)
                return (
                  <div className="collab-choice" data-responding={index >= 0 ? '' : undefined} key={id}>
                    <Checkbox
                      checked={index >= 0}
                      disabled={!local.includes(id)}
                      label={
                        <span className="collab-person">
                          <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={24} />
                          <VisibleText text={name} />
                          <small>
                            <VisibleText
                              text={
                                agent?.workComputer
                                  ? C.remote
                                  : agent?.available
                                    ? name === agent.name
                                      ? agent.description
                                      : ''
                                    : C.unavailable
                              }
                            />
                          </small>
                        </span>
                      }
                      onChange={e => select(e.target.checked ? (single ? [id] : [...selected, id]) : selected.filter(p => p !== id))}
                    />
                    {mode === 'relay' && index >= 0 && (
                      <>
                        <span className="collab-ordinal">{formatNumber(index + 1)}</span>
                        <IconButton size="sm" icon={ArrowUp} label={C.up(name)} disabled={index === 0} onClick={() => move(index)} />
                      </>
                    )}
                  </div>
                )
              })}
            </div>
            <p className="collab-order" aria-live="polite">
              {disabled ? (
                C.noRelay
              ) : ok ? (
                <>
                  <span className="collab-detail">{mode === 'relay' ? C.preview : C.speakers}</span>
                  <VisibleText text={selected.map(nameOf).join(mode === 'relay' ? ' → ' : '、')} />
                </>
              ) : single ? (
                C.none
              ) : (
                C.multi
              )}
            </p>
          </div>
        </>
      )}
      {!deciding && !clarifying && !share && !literal && <p className="collab-detail">{C.whole}</p>}
    </ReviewedAction>
  )
}

export function RoomExchange(props: Props) {
  const { shell, room } = props
  const active = shell.snapshot.agentRooms?.find(r => r.id === room.id && !r.archived)
  if (!readsAgents(shell.snapshot) || !shell.access.scopes.has('run') || !shell.catalog?.features?.roomCollaboration || !active) return null
  const { origin } = props
  const key = [snapshotAuthority(shell.snapshot), room.id, origin.kind, 'question' in origin ? origin.question.id : ''].join(':')
  return <Exchange key={key} {...props} room={active} />
}
