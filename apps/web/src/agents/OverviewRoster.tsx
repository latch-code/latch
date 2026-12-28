import { useId, useState, type ReactNode } from 'react'
import { Button, ChevronDownGlyph, ChevronRightGlyph, Count, EditGlyph, Icon, IconButton, OverviewGlyph, SearchField } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { rosterSearchTerm, useRosterKeys } from './useRosterKeys.ts'
import { OVERVIEW_ROWS } from './roster.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

const COPY = defineCopy(
  {
    all: (n: number) => `全部 Agent · ${formatNumber(n)}`,
    less: '收起名单',
    unsent: '首条消息还没发出',
    search: '查找 Agent',
    hint: '搜全部名字、做什么、对话或电脑',
    none: '没有匹配的 Agent。换个关键词或清空搜索。',
    home: '主页',
  },
  {
    all: (n: number) => `All Agents · ${formatNumber(n)}`,
    less: 'Collapse list',
    unsent: 'First message not sent',
    search: 'Find an Agent',
    hint: 'All Agents · Name, what it does, chat or computer',
    none: 'No matches. Try another term or clear the search.',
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
  chat: () => void
  home: () => void
}

/** Return the matching hint as well, so a match on a role hidden behind the topic is understandable. */
function matched(entry: OverviewEntry, term: string) {
  if (!term) return entry.firstDraft ? COPY.unsent : entry.reply || entry.topic || entry.duty || ''
  if (rosterSearchTerm(entry.name).includes(term)) return entry.firstDraft ? COPY.unsent : entry.topic || entry.duty || ''
  if (entry.computer && rosterSearchTerm(entry.computer).includes(term)) return entry.topic || ''
  return [entry.topic, entry.duty].find(text => text && rosterSearchTerm(text).includes(term))
}

/** Unsent words come first, then the chat they were last in. The rest keep the roster's order. */
const rank = (entry: OverviewEntry) => (entry.draft ? 0 : entry.recentTime ? 1 : 2)

/** Every Agent once, a line each: the line opens its chat and the button after it its 主页. Search spans the whole list. */
export function OverviewRoster({ entries, label }: { entries: readonly OverviewEntry[]; label: string }) {
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  const id = useId()
  const term = rosterSearchTerm(query)
  const ordered = entries.toSorted((a, b) => rank(a) - rank(b))
  // A draft nobody can see is a draft forgotten.
  const short = Math.max(OVERVIEW_ROWS, entries.filter(entry => entry.draft).length)
  const canFold = entries.length > short
  const results = (term || expanded ? ordered : ordered.slice(0, short)).flatMap(entry => {
    const line = matched(entry, term)
    return line === undefined ? [] : [{ entry, line }]
  })
  const { search, results: list, navigateResults } = useRosterKeys('.agent-overview-chat', term, results.length)
  return (
    <section className="agents-home-roster" aria-label={label}>
      <header className="agent-roster-heading">
        <h3>
          {label} {term && results.length > 0 && <Count value={results.length} />}
        </h3>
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
        {(entries.length > OVERVIEW_ROWS || !!query) && (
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
        {results.map(({ entry, line }) => {
          const key = (entry.remote ? 'remote:' : 'local:') + entry.id
          return (
            <li
              className="agent-overview-card"
              key={key}
              data-resume={entry.recentTime ? '' : undefined}
              data-overview-agent={entry.remote ? undefined : entry.id}
              data-overview-remote-agent={entry.remote ? entry.id : undefined}>
              <button type="button" className="agent-overview-chat" onClick={entry.chat}>
                {entry.avatar}
                <strong id={`${id}-${key}`} className="agent-overview-card-name">
                  <VisibleText text={entry.name} />
                </strong>
                {entry.computer && (
                  <span className="agents-home-computer-chip">
                    <VisibleText text={entry.computer} />
                  </span>
                )}
                <span className="agent-overview-topic">{line && <VisibleText text={line} />}</span>
                {entry.status}
                {entry.draft ? (
                  <span className="agent-overview-link" data-draft="">
                    <Icon icon={EditGlyph} size={14} />
                    {AGENT_SPACE_COPY.continueDraft}
                  </span>
                ) : (
                  entry.recentTime && <span className="agent-overview-time">{entry.recentTime}</span>
                )}
              </button>
              <IconButton aria-describedby={`${id}-${key}`} size="sm" icon={OverviewGlyph} label={COPY.home} onClick={entry.home} />
            </li>
          )
        })}
      </ul>
    </section>
  )
}
