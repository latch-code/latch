import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { FileCode, TextSearch } from 'lucide-react'
import type { ContextFileOpenTarget, FileContext, SearchHit } from '@latch-code/protocol'
import { Hint, Icon, Kbd, Modal, SearchField, Tooltip } from '@latch-code/ui'
import { BranchName, useCutText } from '../components/MiddleEllipsis.tsx'
import { pickCaps, pickIndex } from '../composer/ModelPanel.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { currentShell } from '../core/shell.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { overlayDismissed } from '../escapeGrace.ts'
import { useFileSearch } from '../hooks/useFileSearch.ts'
import { useSessionSearch } from '../hooks/useSessionSearch.ts'
import { targetIn } from '../preview/fileContext.ts'
import { uncheckedNote } from '../preview/contentSearch.ts'
import {
  fileFolder,
  paletteGroups,
  snippetAround,
  type PaletteEntry,
  type PaletteLevel,
  type PaletteRow,
  type PaletteSearchState,
} from './model.ts'

const COPY = defineCopy(
  {
    untitled: '未命名会话',
    archived: ' · 已归档',
    searchFiles: '搜索文件',
    computers: '搜索其他电脑',
    computerPlaceholder: '仅在此窗口筛选电脑、项目、Agent 和最近会话…',
    palette: '命令面板',
    fileLabel: '搜索文件名',
    label: '搜索会话、文件、Harness 和命令',
    filePlaceholder: '输入文件名…',
    placeholder: '搜索会话、文件、Harness 和命令…',
    results: '搜索结果',
    searching: '正在搜索…',
    empty: '没有匹配结果',
    choose: '选择',
    open: '打开',
    back: '返回',
    close: '关闭',
  },
  {
    untitled: 'Untitled session',
    archived: ' · Archived',
    searchFiles: 'Search files',
    computers: 'Search other computers',
    computerPlaceholder: 'Filter computers, projects, agents and recent sessions in this window…',
    palette: 'Command palette',
    fileLabel: 'Search by filename',
    label: 'Search sessions, files, Harnesses, and commands',
    filePlaceholder: 'Enter a filename…',
    placeholder: 'Search sessions, files, Harnesses, and commands…',
    results: 'Search results',
    searching: 'Searching…',
    empty: 'No matches',
    choose: 'Select',
    open: 'Open',
    back: 'Back',
    close: 'Close',
  },
)

function PathSub({ path }: { path: string }) {
  const cut = path.lastIndexOf('/') + 1
  return (
    <>
      <span className="palette-row-path-start">{path.slice(0, cut)}</span>
      <span className="palette-row-path-end">{path.slice(cut)}</span>
    </>
  )
}

/** The quiet text after a row's label; the whole of it on hover only while the row cuts it short. */
function RowSub({ sub, path }: { sub: string; path: boolean }) {
  const [ref, cut] = useCutText<HTMLSpanElement>(sub)
  return (
    <Tooltip content={cut ? sub : undefined} describe={false}>
      <span ref={ref} className="palette-row-sub">
        {path ? <PathSub path={sub} /> : sub}
      </span>
    </Tooltip>
  )
}

function Marked({ text, mark }: { text: string; mark: PaletteRow['mark'] }) {
  if (!mark) return <>{text}</>
  return (
    <>
      {text.slice(0, mark.start)}
      <mark>{text.slice(mark.start, mark.end)}</mark>
      {text.slice(mark.end)}
    </>
  )
}

const NO_ENTRIES: readonly PaletteEntry[] = []

/**
 * Preserves the initial relative ordering of palette entries captured when the palette opened so background snapshot
 * updates do not shuffle rows under the pointer or `⌘1–9` keys, while still reflecting live callbacks and status glyphs.
 */
export function freezePaletteEntries(entries: readonly PaletteEntry[], frozenIds: readonly string[]): readonly PaletteEntry[] {
  if (entries.length <= 1 || frozenIds.length === 0) return entries
  let samePrefix = entries.length === frozenIds.length
  if (samePrefix) {
    for (let i = 0; i < entries.length; i++) {
      if (entries[i]!.id !== frozenIds[i]) {
        samePrefix = false
        break
      }
    }
    if (samePrefix) return entries
  }
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  const ordered: PaletteEntry[] = []
  const placed = new Set<string>()
  for (const id of frozenIds) {
    const found = byId.get(id)
    if (found) {
      ordered.push(found)
      placed.add(id)
    }
  }
  for (const entry of entries) {
    if (!placed.has(entry.id)) ordered.push(entry)
  }
  return ordered
}

/** Search and commands in one place. Esc steps back (what was typed, then a level) before it closes. */
export function CommandPalette({
  level: firstLevel,
  recent,
  sessions,
  agents,
  myAgents = NO_ENTRIES,
  remote = NO_ENTRIES,
  settings,
  commands,
  searchMessages,
  fileContext,
  fileRootName,
  onOpenFile,
  onSearchHit,
  onClose,
}: {
  level: PaletteLevel
  recent: readonly PaletteEntry[]
  sessions: readonly PaletteEntry[]
  agents: readonly PaletteEntry[]
  myAgents?: readonly PaletteEntry[]
  remote?: readonly PaletteEntry[]
  settings: readonly PaletteEntry[]
  commands: readonly PaletteEntry[]
  searchMessages: boolean
  /** Present when this device may search the files of what is open. */
  fileContext: FileContext | undefined
  fileRootName: (root: string) => string
  onOpenFile: (target: ContextFileOpenTarget) => void
  onSearchHit: (hit: SearchHit) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState(''),
    [levels, setLevels] = useState<PaletteLevel[]>([firstLevel]),
    [activeId, setActiveId] = useState<string | null>(null)
  const level = levels.at(-1)!
  const typed = query.trim().length > 0
  const message = useSessionSearch(query, level === 'root' && searchMessages)
  const file = useFileSearch(query, fileContext && (level === 'files' || (level === 'root' && typed)) ? fileContext : undefined)
  const list = useRef<HTMLDivElement>(null)
  const moved = useRef(false)
  const seat = useRef<{ id: string | undefined; at: number }>({ id: undefined, at: -1 })
  const frozenOrder = useRef<{ recent: readonly string[]; sessions: readonly string[] } | null>(null)
  if (frozenOrder.current === null) {
    frozenOrder.current = {
      recent: recent.map(entry => entry.id),
      sessions: sessions.map(entry => entry.id),
    }
  }
  const stableRecent = useMemo(() => freezePaletteEntries(recent, frozenOrder.current!.recent), [recent])
  const stableSessions = useMemo(() => freezePaletteEntries(sessions, frozenOrder.current!.sessions), [sessions])

  useShortcutBindings()
  const desktop = currentShell() !== null
  const locale = useLocale()
  const groups = useMemo(() => {
    const manyRoots = new Set(file.files.map(item => item.root)).size > 1
    const files: PaletteSearchState | undefined = fileContext && {
      rows: file.files.map(item => {
        const folder = fileFolder(item.path, item.name, manyRoots ? fileRootName(item.root) : undefined)
        const at = item.name.toLocaleLowerCase().indexOf(query.trim().toLocaleLowerCase())
        return {
          id: `file:${item.root}:${item.path}`,
          label: item.name,
          ...(folder ? { sub: folder, subIsPath: true } : {}),
          ...(query.trim() && at >= 0 ? { mark: { start: at, end: at + query.trim().length } } : {}),
          icon: <Icon icon={FileCode} size={16} />,
          run: () => {
            onOpenFile(targetIn(fileContext, item.path, item.root))
          },
        }
      }),
      loading: file.loading,
      error: file.error,
      truncated: file.truncated,
      unchecked: file.unchecked && uncheckedNote(file.unchecked.files, file.unchecked.directories),
    }
    const messages: PaletteSearchState | undefined = searchMessages
      ? {
          rows: message.hits.map(hit => {
            const { text, mark } = snippetAround(hit.snippet, hit.match)
            return {
              id: `hit:${hit.sessionId}:${hit.messageId}`,
              label: text,
              mark,
              sub: `${hit.title || COPY.untitled}${hit.archived ? COPY.archived : ''}`,
              icon: <Icon icon={TextSearch} size={16} />,
              run: () => {
                onSearchHit(hit)
              },
            }
          }),
          loading: message.loading,
          error: message.error,
          truncated: message.truncated,
        }
      : undefined
    return paletteGroups({
      level,
      query,
      recent: stableRecent,
      sessions: stableSessions,
      files,
      agents,
      myAgents,
      remote,
      settings,
      commands,
      messages,
    })
  }, [
    locale,
    level,
    query,
    stableRecent,
    stableSessions,
    agents,
    myAgents,
    remote,
    settings,
    commands,
    file,
    message,
    searchMessages,
    fileContext,
    fileRootName,
    onOpenFile,
    onSearchHit,
  ])

  const rows = groups.flatMap(group => group.rows)
  // Held by identity from the moment it is shown: results that arrive late, or sessions that reorder, must not change
  // what Enter would open.
  if (rows[0] && !rows.some(row => row.id === activeId)) setActiveId(rows[0].id)
  const selected = rows.find(row => row.id === activeId) ?? rows[0]
  const selectedAt = selected ? rows.indexOf(selected) : -1

  useEffect(() => {
    const pushed = seat.current.id === selected?.id && seat.current.at !== selectedAt
    seat.current = { id: selected?.id, at: selectedAt }
    if (!moved.current && !pushed) return
    moved.current = false
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  })

  const choose = (row: PaletteRow) => {
    if (row.level) {
      setLevels(previous => [...previous, row.level!])
      setQuery('')
      setActiveId(null)
      return
    }
    row.run()
    onClose()
  }
  const keydown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      // The field's own Esc would empty what is still being composed.
      if (event.key === 'Escape') event.preventDefault()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!rows.length) return
      moved.current = true
      setActiveId(rows[(Math.max(0, selectedAt) + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]!.id)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (selected) choose(selected)
    } else if (event.key === 'Escape' && !query && levels.length > 1) {
      event.preventDefault()
      event.stopPropagation()
      setLevels(previous => previous.slice(0, -1))
      setActiveId(null)
    } else {
      const index = pickIndex(event, desktop)
      const target = index === undefined ? undefined : rows[index]
      if (target) {
        event.preventDefault()
        event.stopPropagation()
        choose(target)
      }
    }
  }
  const rowIndices = useMemo(() => new Map(rows.map((row, index) => [row, index])), [rows])
  const files = level === 'files'
  const computers = level === 'computers'
  const name = files ? COPY.searchFiles : computers ? COPY.computers : COPY.palette
  return (
    <Modal
      label={name}
      onClose={() => {
        overlayDismissed()
        onClose()
      }}
      className="command-palette">
      <SearchField
        autoFocus
        variant="ghost"
        label={files ? COPY.fileLabel : computers ? COPY.computers : COPY.label}
        placeholder={files ? COPY.filePlaceholder : computers ? COPY.computerPlaceholder : COPY.placeholder}
        aria-controls="palette-results"
        aria-activedescendant={selected ? `palette-${selected.id}` : undefined}
        value={query}
        onValueChange={value => {
          setQuery(value)
          setActiveId(null)
        }}
        onKeyDown={keydown}
      />
      <div ref={list} id="palette-results" className="palette-results" role="listbox" aria-label={COPY.results}>
        {groups.map(group => (
          <section key={group.label} role="group" aria-label={group.label}>
            <h3>
              {group.label}
              {group.space && ` · ${group.space}`}
            </h3>
            {group.rows.map(row => (
              <button
                type="button"
                role="option"
                id={`palette-${row.id}`}
                aria-selected={selected === row}
                aria-label={row.label}
                aria-description={[row.sub, row.branch, row.description].filter(Boolean).join(' · ') || undefined}
                tabIndex={-1}
                key={row.id}
                className="palette-row"
                onMouseDown={event => {
                  // Focus stays in the input, where the keys are.
                  event.preventDefault()
                }}
                onPointerMove={() => {
                  setActiveId(row.id)
                }}
                onClick={() => {
                  choose(row)
                }}>
                <span className="palette-row-icon">{row.icon}</span>
                <span className="palette-row-label">
                  <Marked text={row.label} mark={row.mark} />
                </span>
                {row.sub && <RowSub sub={row.sub} path={row.subIsPath === true} />}
                {row.branch && <BranchName branch={row.branch} title className="palette-row-branch" />}
                {row.shortcut ? (
                  <span className="palette-row-keys">{row.shortcut}</span>
                ) : (
                  (() => {
                    const index = rowIndices.get(row) ?? -1
                    const caps = index >= 0 ? pickCaps(index, desktop) : undefined
                    return (
                      <>
                        {row.trail && <span className="palette-row-trail">{row.trail}</span>}
                        {caps && (
                          <span className="palette-row-keys">
                            <Kbd>{caps}</Kbd>
                          </span>
                        )}
                      </>
                    )
                  })()
                )}
              </button>
            ))}
            {group.notes?.map(note => (
              <p key={note.text} className="palette-note" role="status" data-tone={note.tone}>
                {note.hint ? <Hint label={note.text}>{note.hint}</Hint> : note.text}
              </p>
            ))}
          </section>
        ))}
        {!groups.length && (
          <p className="palette-note" role="status">
            {message.loading || file.loading ? COPY.searching : COPY.empty}
          </p>
        )}
      </div>
      <footer className="palette-foot" aria-hidden="true">
        <span>
          <Kbd>↑↓</Kbd>
          {COPY.choose}
        </span>
        <span>
          <Kbd>⏎</Kbd>
          {COPY.open}
        </span>
        <span>
          <Kbd>esc</Kbd>
          {query || levels.length > 1 ? COPY.back : COPY.close}
        </span>
      </footer>
    </Modal>
  )
}
