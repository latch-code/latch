import { useMemo, useState } from 'react'
import type { AgentMention } from '@latch-code/protocol'
import { Button, ChevronDownGlyph, ChevronRightGlyph, Count, HistoryGlyph, Icon, MessageGlyph, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { useMinuteClock } from '../core/hostClock.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { AgentMentionHistory, EarlierMentions, MENTION_COPY } from './AgentMentions.tsx'
import { ownerName, personalChat } from './chat.ts'
import { workbenchDraftState } from './workbench.ts'
import { askDelegateFocus } from './delegateFocus.ts'
import { supportsDelegation } from './helpers.ts'
import { findAgent, listedAgents } from './model.ts'
import { OVERVIEW_ROWS } from './roster.ts'
import { whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

const COPY = defineCopy(
  {
    write: '写消息',
    noPeers: '这台电脑上还没有其他 Agent',
    resume: '回到对话',
    held: '请先在对话中处理上一条消息',
    noHistory: '还没有协作记录',
    manual: '你可以手动选人。要让这位 Agent 自己发起咨询，请开启「允许主动联系其他 Agent」。',
    settings: '前往设置',
    replied: '已回复',
    completed: '已完成',
  },
  {
    write: 'Write a message',
    noPeers: 'No other Agents on this computer',
    resume: 'Back to chat',
    held: 'Finish the previous message in the chat first',
    noHistory: 'No exchanges yet',
    manual: 'You can contact these Agents yourself. To let this Agent ask them, enable proactive contact in settings.',
    settings: 'Go to settings',
    replied: 'Replied',
    completed: 'Completed',
  },
)

type Props = { shell: ShellState; owner: string }

function Contacts({ shell, owner }: Props) {
  const [expanded, setExpanded] = useState(false)
  const { agentMentions: mentions, snapshot } = shell
  const { targets } = mentions
  const agent = findAgent(snapshot, owner)
  const harness = snapshot.catalog?.harnesses.find(item => item.id === agent?.harnessId)
  const chat = personalChat(snapshot, owner)
  const { held, available } = workbenchDraftState(shell, owner)
  const blocked = !mentions.online ? AGENT_SPACE_COPY.offline : held ? COPY.held : !available ? AGENT_SPACE_COPY.cannotStart : undefined
  const open = () => {
    if (chat?.state === 'empty') askDelegateFocus()
    shell.openMyAgent({ id: owner })
  }
  return (
    <section className="agent-wb-card" aria-label={MENTION_COPY.contact}>
      <header className="agent-wb-card-head">
        <span className="agent-wb-card-title">
          <Icon icon={MessageGlyph} size={14} />
          <h3>{MENTION_COPY.contact}</h3>
          {!!targets.length && <Count value={targets.length} />}
        </span>
        {held ? (
          <Button size="xs" variant="ghost" onClick={open}>
            {COPY.resume}
          </Button>
        ) : !targets.length && mentions.online && shell.phone ? (
          // Wider windows keep 新建 Agent in view beside this page; on a phone the page covers the header that has it.
          <Button size="xs" variant="ghost" onClick={() => shell.openMyAgent({ id: 'new' })}>
            {AGENT_SPACE_COPY.newAgent}
          </Button>
        ) : null}
      </header>
      {targets.length > 0 && agent && !agent.canConsultAgents && supportsDelegation(agent.mode, agent.harnessId, harness?.skills) && (
        <div className="agent-wb-grant">
          <p className="agent-profile-quiet">{COPY.manual}</p>
          <Button size="xs" variant="ghost" onClick={() => shell.openProfile(owner, 'consult')}>
            {COPY.settings}
          </Button>
        </div>
      )}
      {!targets.length ? (
        <p className="agent-profile-quiet">{COPY.noPeers}</p>
      ) : (
        <ul className="work-overview-list">
          {(expanded ? targets : targets.slice(0, OVERVIEW_ROWS)).map(target => {
            const reason = target.disabled ?? blocked
            return (
              <li key={target.id}>
                <Button
                  variant="ghost"
                  className="agents-home-schedule-row"
                  data-workbench-contact={target.id}
                  disabled={!!reason}
                  tooltip={reason && <VisibleText text={reason} />}
                  onClick={() => {
                    mentions.select(target.id)
                    open()
                  }}>
                  <AgentAvatar avatar={target.avatar} size={24} still />
                  <span className="agents-home-schedule-text">
                    <span className="agent-wb-row-title">
                      <VisibleText text={target.name} />
                    </span>
                    {(reason || target.description) && (
                      <span className="agent-inbox-preview">
                        <VisibleText text={reason || target.description} />
                      </span>
                    )}
                  </span>
                  {!reason && <span className="agents-home-link">{COPY.write}</span>}
                </Button>
              </li>
            )
          })}
        </ul>
      )}
      {targets.length > OVERVIEW_ROWS && (
        <Button variant="ghost" className="work-overview-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? AGENT_SPACE_COPY.collapse : AGENT_SPACE_COPY.more(targets.length - OVERVIEW_ROWS)}
        </Button>
      )}
    </section>
  )
}

function ExchangeStatus({ item, online }: { item: AgentMention; online: boolean }) {
  const { status } = item
  if (!online && (status === 'running' || status === 'sending')) return <StatusWord>{AGENT_SPACE_COPY.offline}</StatusWord>
  if (status === 'completed') return <StatusWord>{item.reply?.text ? COPY.replied : COPY.completed}</StatusWord>
  const tone =
    status === 'failed'
      ? 'failed'
      : status === 'unknown' || status === 'waiting-approval'
        ? 'warn'
        : status === 'running' || status === 'sending'
          ? 'running'
          : 'neutral'
  return <StatusWord tone={tone}>{MENTION_COPY.state[status]}</StatusWord>
}

function exchangeRank(item: AgentMention) {
  if (item.status === 'waiting-approval') return 0
  return item.status === 'sending' || item.status === 'running' || item.status === 'unknown' ? 1 : 2
}

/** The same recipients and turn-specific receipts as @ in the fixed chat. Selection never posts a message. */
export function AgentCollaboration({ shell, owner, restoreId }: Props & { restoreId?: string | undefined }) {
  useLocale()
  const now = useMinuteClock()
  const [opened, setOpened] = useState(restoreId)
  const [expanded, setExpanded] = useState(restoreId !== undefined)
  const { agentMentions: mentions, snapshot } = shell
  const grouped = useMemo(() => {
    const sessions = new Map<string, string>()
    for (const batch of shell.agentBatches.rows) {
      for (const item of batch.items) {
        if (item.kind === 'consult' && item.mentionId) sessions.set(item.mentionId, batch.sourceSessionId)
      }
    }
    return sessions
  }, [shell.agentBatches.rows])
  if (mentions.source !== owner) return null
  const agents = listedAgents(snapshot)
  const rows = mentions.rows
    .filter(
      item =>
        item.initiator !== 'agent'
        || item.sourceAgentId !== owner
        || !item.sourceSessionId
        || grouped.get(item.id) !== item.sourceSessionId,
    )
    .toReversed()
    .toSorted((a, b) => exchangeRank(a) - exchangeRank(b))
  return (
    <>
      {mentions.canRun && <Contacts shell={shell} owner={owner} />}
      {(rows.length > 0 || mentions.before || mentions.readError || !shell.agentBatches.rows.length) && (
        <section aria-label={MENTION_COPY.history} data-workbench-exchanges="">
          <header className="work-overview-group-heading">
            <Icon icon={HistoryGlyph} size={16} />
            <h3>{MENTION_COPY.history}</h3>
            {!!rows.length && <Count value={rows.length} />}
          </header>
          {mentions.readError && <AgentMentionHistory mentions={mentions} snapshot={snapshot} items={[]} open={shell.openMentionTarget} />}
          {!rows.length && !mentions.readError && !mentions.before && (
            <p className="agent-profile-quiet">
              {!mentions.online ? AGENT_SPACE_COPY.offline : mentions.loaded ? COPY.noHistory : AGENT_SPACE_COPY.reading}
            </p>
          )}
          <ul className="work-overview-list">
            {(expanded ? rows : rows.slice(0, OVERVIEW_ROWS)).map(item => {
              const to = ownerName(agents, item.targetAgentId)
              const route = item.initiator === 'agent' ? MENTION_COPY.from(ownerName(agents, owner), to) : MENTION_COPY.byPerson(to)
              const show = opened === item.id
              return (
                <li key={item.id}>
                  <Button
                    variant="ghost"
                    className="agents-home-schedule-row"
                    aria-expanded={show}
                    data-workbench-exchange={item.id}
                    onClick={() => setOpened(show ? undefined : item.id)}>
                    <span className="agents-home-schedule-text">
                      <span className="agent-wb-row-title">
                        <VisibleText text={route} />
                      </span>
                      {!show && (
                        <span className="agent-inbox-preview">
                          <VisibleText text={item.text} />
                        </span>
                      )}
                      <time className="agent-wb-row-meta" dateTime={item.createdAt}>
                        {whenWords(item.createdAt, now)}
                      </time>
                    </span>
                    <ExchangeStatus item={item} online={mentions.online} />
                    <Icon icon={show ? ChevronDownGlyph : ChevronRightGlyph} size={14} />
                  </Button>
                  {show && (
                    <AgentMentionHistory
                      mentions={mentions}
                      snapshot={snapshot}
                      items={[item]}
                      open={shell.openMentionTarget}
                      reportError={false}
                    />
                  )}
                </li>
              )
            })}
          </ul>
          {rows.length > OVERVIEW_ROWS && (
            <Button variant="ghost" className="work-overview-more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
              {expanded ? AGENT_SPACE_COPY.collapse : AGENT_SPACE_COPY.more(rows.length - OVERVIEW_ROWS)}
            </Button>
          )}
          {(expanded || rows.length <= OVERVIEW_ROWS) && <EarlierMentions mentions={mentions} onLoad={() => setExpanded(true)} />}
        </section>
      )}
    </>
  )
}
