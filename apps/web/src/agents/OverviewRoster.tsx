import { useId, useState, type ReactNode } from 'react'
import { Button, ChevronDownGlyph, ChevronRightGlyph, Count, EditGlyph, Icon, IconButton, OverviewGlyph, SearchField } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { rosterSearchTerm, useRosterKeys } from './useRosterKeys.ts'
import { OVERVIEW_ROWS } from './roster.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

const COPY = defineCopy(
  {
    focus: '接着聊',
    drafts: '对话草稿',
    all: (n: number) => `全部 Agent · ${formatNumber(n)}`,
    less: '收起名单',
    reply: '上次回复',
    topic: '对话',
    unsent: '首条消息还没发出',
    search: '查找 Agent',
    hint: '搜全部名字、做什么、对话或电脑',
    none: '没有匹配的 Agent。换个关键词或清空搜索。',
    chat: '对话',
    home: '主页',
  },
  {
    focus: 'Continue chatting',
    drafts: 'Chat drafts',
    all: (n: number) => `All Agents · ${formatNumber(n)}`,
    less: 'Collapse list',
    reply: 'Last reply',
    topic: 'Chat',
    unsent: 'First message not sent',
    search: 'Find an Agent',
    hint: 'All Agents · Name, what it does, chat or computer',
    none: 'No matches. Try another term or clear the search.',
    chat: 'Chat',
    home: 'Home',
  },
)

export interface OverviewEntry {
  id: string
  remote?: true
  name: string
  avatar: ReactNode
  topic?: string | undefined
  reply?: string | undefined
  duty?: string | undefined
  computer?: string | undefined
  recentTime?: string | undefined
  draft?: boolean
  firstDraft?: boolean
  status?: ReactNode
  waiting: boolean
  chat: () => void
  home: () => void
}

/** Return the matching hint as well, so a match on a role hidden behind the topic is understandable. */
function matched(entry: OverviewEntry, term: string) {
  if (!term || rosterSearchTerm(entry.name).includes(term))
    return entry.firstDraft ? COPY.unsent : entry.topic || entry.duty || entry.computer || ''
  if (entry.computer && rosterSearchTerm(entry.computer).includes(term)) return entry.topic || entry.computer
  return [entry.topic, entry.duty].find(text => text && rosterSearchTerm(text).includes(term))
}

export function OverviewRoster({ entries, busy, label }: { entries: OverviewEntry[]; busy: boolean; label: string }) {
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  const id = useId()
  const term = rosterSearchTerm(query)
  // The sidebar already lists every chat. Keep the work in progress here and let search span the whole roster.
  const unfinished = entries.filter(entry => entry.draft)
  const recent = entries.find(entry => entry.recentTime)
  if (recent && !recent.draft) unfinished.push(recent)
  const summarize = busy || unfinished.length > 0 || entries.length > OVERVIEW_ROWS
  const canFold = summarize && unfinished.length < entries.length
  const focused = !term && !expanded && summarize
  const visible = focused ? unfinished : entries
  const results = visible.flatMap(entry => {
    const line = matched(entry, term)
    return line === undefined ? [] : [{ entry, line }]
  })
  const { search, results: list, navigateResults } = useRosterKeys('.agent-overview-chat', term, results.length)
  const searchable = entries.length > OVERVIEW_ROWS || !!query
  return (
    <section className="agents-home-roster" aria-label={label} data-focused={focused && unfinished.length ? '' : undefined}>
      <header className="agent-roster-heading">
        {(!focused || !!unfinished.length) && (
          <h3>
            {!focused ? label : unfinished.every(entry => entry.draft) ? COPY.drafts : COPY.focus}{' '}
            {results.length > 1 && <Count value={results.length} />}
          </h3>
        )}
        {canFold && !term && (
          <Button
            variant="ghost"
            size="sm"
            className="agent-show-roster"
            aria-controls={id}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            {expanded ? COPY.less : COPY.all(entries.length)}
            <Icon icon={expanded ? ChevronDownGlyph : ChevronRightGlyph} size={14} />
          </Button>
        )}
        {searchable && (
          <SearchField
            ref={search}
            className="agent-directory-find"
            autoComplete="off"
            label={COPY.search}
            placeholder={COPY.hint}
            value={query}
            onValueChange={setQuery}
            onKeyDown={navigateResults}
          />
        )}
      </header>
      {term && !results.length && (
        <p className="agent-roster-empty" role="status">
          {COPY.none}
        </p>
      )}
      <ul id={id} className="agents-roster-cards" ref={list} onKeyDown={navigateResults}>
        {results.map(({ entry, line }) => (
          <li
            className="agent-overview-card"
            key={(entry.remote ? 'remote:' : 'local:') + entry.id}
            data-resume={focused && entry.recentTime ? '' : undefined}
            data-overview-agent={entry.remote ? undefined : entry.id}
            data-overview-remote-agent={entry.remote ? entry.id : undefined}>
            <div
              className="agent-overview-main"
              role={entry.recentTime ? 'region' : undefined}
              aria-label={entry.recentTime ? AGENT_SPACE_COPY.recentChat : undefined}>
              <button type="button" className="agent-overview-chat" onClick={entry.chat}>
                {entry.avatar}
                <span className="agent-overview-card-info">
                  <span className="agent-overview-byline">
                    <strong id={`${id}-${entry.remote ? 'remote' : 'local'}-${entry.id}`} className="agent-overview-card-name">
                      <VisibleText text={entry.name} />
                    </strong>
                    {entry.recentTime && <span className="agent-overview-time">{entry.recentTime}</span>}
                  </span>
                  {focused && entry.reply && entry.reply !== line && (
                    <span className="agent-overview-reply">
                      <span>{COPY.reply} · </span>
                      <span>
                        <VisibleText text={entry.reply} />
                      </span>
                    </span>
                  )}
                  {line && (
                    <span className="agent-overview-card-duty">
                      {focused && entry.reply && entry.reply !== line && <span>{COPY.topic} · </span>}
                      {entry.computer && entry.computer !== line && (
                        <span>
                          <VisibleText text={entry.computer} /> ·{' '}
                        </span>
                      )}
                      <span className="agent-overview-topic">
                        <VisibleText text={line} />
                      </span>
                    </span>
                  )}
                </span>
                {entry.status}
                <span className="agent-overview-link" data-draft={entry.draft ? '' : undefined}>
                  {entry.draft && <Icon icon={EditGlyph} size={14} />}
                  {entry.draft ? AGENT_SPACE_COPY.continueDraft : entry.recentTime ? AGENT_SPACE_COPY.continueChat : COPY.chat}
                  {!entry.draft && <Icon icon={ChevronRightGlyph} size={14} />}
                </span>
              </button>
            </div>
            {focused && !entry.waiting ? (
              <IconButton
                aria-describedby={`${id}-${entry.remote ? 'remote' : 'local'}-${entry.id}`}
                size="sm"
                icon={OverviewGlyph}
                label={COPY.home}
                onClick={entry.home}
              />
            ) : (
              <Button
                aria-describedby={`${id}-${entry.remote ? 'remote' : 'local'}-${entry.id}`}
                size="sm"
                variant={entry.waiting ? 'outline' : 'ghost'}
                icon={OverviewGlyph}
                onClick={entry.home}>
                {COPY.home}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
