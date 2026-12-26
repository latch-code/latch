import { useId, useMemo, useState } from 'react'
import { TEAM_LIMITS, type FileContext } from '@latch-code/protocol'
import { Button, CloseGlyph, FolderGlyph, IconButton, InlineNotice, Popover, SuggestPanel, type SuggestItem } from '@latch-code/ui'
import { FileTypeIcon } from '../components/FileTypeIcon.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { useMentionFileSearch } from '../hooks/useMentionFileSearch.ts'
import { TEAM_COPY } from './copy.ts'
import { ownsOf, scopeOverlaps, type TeamRow } from './model.ts'

/** Advisory only, alongside the same scope and ordering controls on the roster and in Settings. */
export function ScopeOverlapNotice({ rows }: { rows: readonly Pick<TeamRow, 'id' | 'owns' | 'after' | 'name' | 'skipped'>[] }) {
  const [expanded, setExpanded] = useState(false)
  const overlaps = scopeOverlaps(rows)
  if (!overlaps.length) return null
  const label = (position: number) => {
    const name = rows[position - 1]?.name?.trim().replace(/^@+/u, '')
    return name ? '@' + name : TEAM_COPY.scopeTask(position)
  }
  return (
    <InlineNotice
      tone="warn"
      title={TEAM_COPY.overlap}
      action={
        overlaps.length > 1 && (
          <Button size="xs" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? TEAM_COPY.foldOverlaps : TEAM_COPY.allOverlaps(overlaps.length)}
          </Button>
        )
      }>
      {(expanded ? overlaps : overlaps.slice(0, 1)).map(({ first, second, paths }) => (
        <div key={first + '-' + second}>
          <VisibleText text={TEAM_COPY.sharedScope(label(first), label(second), paths.join(' · '))} />
        </div>
      ))}
      {TEAM_COPY.overlapHint}
    </InlineNotice>
  )
}

/** Suggestions shown under the path input at a time. */
const SUGGESTIONS = 8

/** The folders above a path, outermost first: `src/a/x.ts` gives `src` and `src/a`. */
function foldersOf(path: string): string[] {
  const parts = path.split('/').slice(0, -1)
  return parts.map((_, at) => parts.slice(0, at + 1).join('/'))
}

/**
 * Paths to offer for what was typed: folders first (a scope is mostly a folder), then files, none already chosen. The
 * folders come from the files the project search finds, so nothing is listed the device could not see.
 */
export function ownsSuggestions(files: ReadonlyArray<{ path: string }>, query: string, chosen: readonly string[]): string[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const taken = new Set(chosen)
  const folders = new Set<string>()
  for (const file of files) for (const folder of foldersOf(file.path)) if (folder.toLowerCase().includes(needle)) folders.add(folder)
  const ordered = [
    ...[...folders].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b)),
    ...files.map(file => file.path),
  ]
  return [...new Set(ordered)].filter(path => !taken.has(path)).slice(0, SUGGESTIONS)
}

/**
 * 「负责范围」: a quiet chip naming the scope (its first path and how many more), opening a small editor: the chosen
 * paths as removable chips, and an input that takes paths typed or pasted (spaces, commas, 「、」 or line ends between
 * them) with folders and files of the project suggested as one types. The value stays the text `ownsOf` reads, so a
 * draft, a pasted list and a proposal's scope all read the same.
 */
export function OwnsPick({
  value,
  position,
  locked,
  files,
  onChange,
}: {
  value: string | undefined
  /** The row's place, from 1: names the control. */
  position: number
  locked: boolean
  /** Where project paths are searched; absent where the device does not read project files. */
  files: FileContext | undefined
  onChange: (next: string | undefined) => void
}) {
  const paths = useMemo(() => ownsOf(value), [value])
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listId = useId()
  const search = useMentionFileSearch(files && query.trim() ? files : undefined, query.trim())
  const offered = ownsSuggestions(search.files, query, paths)
  const items: SuggestItem[] = offered.map((path, at) => ({
    id: `${listId}-${at}`,
    label: path,
    // A folder's path ends with `/`: its icon is a folder's.
    media: <FileTypeIcon path={search.files.some(file => file.path === path) ? path : `${path}/`} />,
  }))
  const write = (next: readonly string[]) => onChange(next.length ? next.slice(0, TEAM_LIMITS.ownsPaths).join('\n') : undefined)
  const add = (text: string) => {
    const added = ownsOf(text)
    if (added.length) write([...new Set([...paths, ...added])])
    setQuery('')
    setActive(0)
  }
  const label = TEAM_COPY.ownsLabel(position)
  const summary = paths.length ? TEAM_COPY.ownsSummary(paths[0]!, paths.length - 1) : TEAM_COPY.ownsPlaceholder
  return (
    <Popover
      label={label}
      title={TEAM_COPY.ownsPlaceholder}
      size="md"
      onOpenChange={open => {
        // What was typed and not yet added is kept, as a field would keep it.
        if (!open && query.trim()) add(query)
      }}
      trigger={props => (
        <Button
          {...props}
          size="xs"
          variant="ghost"
          icon={FolderGlyph}
          className="team-task-owns"
          data-set={paths.length ? '' : undefined}
          aria-label={paths.length ? `${label}：${paths.join('、')}` : label}
          title={paths.length > 1 ? paths.join('\n') : undefined}
          disabled={locked}>
          <span className="team-task-chip-text">{summary}</span>
        </Button>
      )}>
      <div className="team-owns-editor">
        {paths.length > 0 && (
          <ul className="team-owns-chips" aria-label={TEAM_COPY.ownsPlaceholder}>
            {paths.map(path => (
              <li key={path} className="team-owns-chip">
                <span className="team-owns-chip-text" title={path}>
                  {path}
                </span>
                <IconButton
                  size="xs"
                  icon={CloseGlyph}
                  label={TEAM_COPY.ownsRemove(path)}
                  disabled={locked}
                  onClick={() => write(paths.filter(one => one !== path))}
                />
              </li>
            ))}
          </ul>
        )}
        <input
          type="text"
          role="combobox"
          // Opening the editor is to add a path: the input takes focus, not the first chip's remove.
          data-autofocus=""
          className="team-owns-input"
          value={query}
          placeholder={paths.length >= TEAM_LIMITS.ownsPaths ? TEAM_COPY.ownsFull : TEAM_COPY.ownsInputPlaceholder}
          aria-label={label}
          aria-expanded={items.length > 0}
          aria-controls={items.length ? listId : undefined}
          aria-activedescendant={items[active]?.id}
          autoComplete="off"
          spellCheck={false}
          disabled={locked || paths.length >= TEAM_LIMITS.ownsPaths}
          onChange={event => {
            setQuery(event.target.value)
            setActive(0)
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown' && items.length) {
              event.preventDefault()
              setActive((active + 1) % items.length)
            } else if (event.key === 'ArrowUp' && items.length) {
              event.preventDefault()
              setActive((active - 1 + items.length) % items.length)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              // A suggestion when one is highlighted for what was typed; else the typed paths themselves.
              add(items.length && offered[active] && !/[\s,，、]/u.test(query.trim()) ? offered[active]! : query)
            } else if (event.key === 'Backspace' && !query && paths.length) {
              write(paths.slice(0, -1))
            }
          }}
        />
        {items.length > 0 && (
          <SuggestPanel
            id={listId}
            label={TEAM_COPY.ownsSuggestions}
            groups={[{ id: 'paths', items }]}
            activeId={items[active]?.id}
            onActiveChange={id =>
              setActive(
                Math.max(
                  0,
                  items.findIndex(item => item.id === id),
                ),
              )
            }
            onChoose={id => {
              const at = items.findIndex(item => item.id === id)
              if (at >= 0) add(offered[at]!)
            }}
          />
        )}
      </div>
    </Popover>
  )
}
