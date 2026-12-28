import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {
  Button,
  Checkbox,
  ChevronDownGlyph,
  ChevronUpGlyph,
  CloseGlyph,
  Icon,
  IconButton,
  Popover,
  SearchField,
  useLayerClose,
  useLayerOpen,
} from '@latch-code/ui'
import type { ChangedFile, ChangeList, FileChangeDetail } from '@latch-code/protocol'
import { defineCopy, formatNumber } from '../../core/i18n.ts'
import { escapeHiddenCharacters } from '../../components/VisibleText.tsx'
import type { useChanges } from './useChanges.ts'
import { changedLineMatches, fileGroup, reviewedVersion, type DiffMatch } from './reviewProgress.ts'
import { contentHidden, fileId } from './model.ts'
import { isUncoveredFile, isUncoveredRoot } from './uncovered.ts'

export const REVIEW_COPY = defineCopy(
  {
    find: '查找改动行',
    close: '关闭查找',
    noMatches: '未匹配',
    matches: (count: string) => `${count} 行匹配`,
    previous: '上一个匹配行',
    next: '下一个匹配行',
    addedOnly: '只查新增行',
    see: (name: string) => `已阅 ${name}`,
    changed: '又有改动',
    seen: (count: number, total: number) => `已阅 ${formatNumber(count)} / ${formatNumber(total)}`,
    nextUnread: '下一个未阅文件',
    morePaths: '显示更多文件',
    progress: (count: number, total: number) => `已查 ${formatNumber(count)} / ${formatNumber(total)}`,
    more: (n: number) => `再展开 ${formatNumber(n)} 个文件`,
    totals: '改动统计',
    groups: '按文件路径估算',
    partial: '仅统计列出的文件',
    source: '源码',
    tests: '测试',
    generated: '生成文件',
    other: '其他',
    uncounted: '无行数',
  },
  {
    find: 'Find changed lines',
    close: 'Close find',
    noMatches: 'No matches',
    matches: count => `${count} matched`,
    previous: 'Previous matching line',
    next: 'Next matching line',
    addedOnly: 'Added only',
    see: (name: string) => `Viewed ${name}`,
    changed: 'Changed again',
    seen: (count: number, total: number) => `Viewed ${formatNumber(count)} / ${formatNumber(total)}`,
    nextUnread: 'Next unviewed file',
    morePaths: 'Show more files',
    progress: (count: number, total: number) => `Searched ${formatNumber(count)} / ${formatNumber(total)}`,
    more: (n: number) => `Expand ${formatNumber(n)} more`,
    totals: 'Change totals',
    groups: 'Estimated by file path',
    partial: 'Listed files only',
    source: 'Source',
    tests: 'Tests',
    generated: 'Generated',
    other: 'Other',
    uncounted: 'Uncounted',
  },
)

interface Mark {
  digest: string | undefined
  revision: number
  changed?: boolean
}

export interface RowReview {
  viewed: boolean
  changed: boolean
  match: DiffMatch | undefined
  onDetail: (id: string, detail: FileChangeDetail | undefined) => void
  toggle: (collapse: boolean) => void
  allowed: boolean
}

/** No file state survives a change of session, folder permissions, turn or comparison. */
export function useDiffReview(
  scope: string,
  files: readonly ChangedFile[],
  revision: number,
  read: ReturnType<typeof useChanges>['readFile'],
  offline: boolean,
  opened: ReadonlySet<string>,
  setOpened: Dispatch<SetStateAction<ReadonlySet<string>>>,
  setLimit: Dispatch<SetStateAction<number>>,
) {
  const [key, setKey] = useState(scope)
  const [marks, setMarks] = useState(new Map<string, Mark>())
  const [details, setDetails] = useState(new Map<string, FileChangeDetail>())
  const [finding, setFinding] = useState(false)
  const [extra, setExtra] = useState<ReadonlySet<string>>(new Set())
  const [match, setMatch] = useState<DiffMatch>()
  const input = useRef<HTMLInputElement>(null)
  const [epoch, setEpoch] = useState(revision)
  if (key !== scope || epoch !== revision) {
    setDetails(new Map())
    setMatch(undefined)
    setEpoch(revision)
    if (key !== scope) {
      setKey(scope)
      setMarks(new Map())
      setFinding(false)
      setExtra(new Set())
    }
  }
  const textFiles = useMemo(
    () => files.filter(file => !contentHidden(file) && !(isUncoveredFile(file) && file.add === undefined && file.del === undefined)),
    [files],
  )
  const acceptVersion = useCallback(
    (id: string, detail: FileChangeDetail) => {
      const digest = reviewedVersion(detail)
      setMarks(previous => {
        const mark = previous.get(id)
        if (!mark || mark.changed || (mark.revision === revision && mark.digest === digest)) return previous
        const next = new Map(previous)
        if (!mark.digest || !digest) next.delete(id)
        else next.set(id, { digest, revision, changed: digest !== mark.digest })
        return next
      })
    },
    [revision],
  )
  // Keep references to open text diffs only. Closing a file releases its lines even while the search bar is open.
  const onDetail = useCallback(
    (id: string, detail: FileChangeDetail | undefined) => {
      if (detail && fileId(detail.file) !== id) return
      if (detail) acceptVersion(id, detail)
      setDetails(previous => {
        if (previous.get(id) === detail) return previous
        const next = new Map(previous)
        if (detail && !contentHidden(detail.file)) next.set(id, detail)
        else next.delete(id)
        return next
      })
    },
    [acceptVersion],
  )
  // A list has no per-file digest. Recheck only previously marked, folded files, one at a time.
  useEffect(() => {
    if (offline || !marks.size) return undefined
    const controller = new AbortController()
    const verify = async () => {
      for (const file of textFiles) {
        const id = fileId(file)
        const mark = marks.get(id)
        if (!mark?.digest || mark.changed || mark.revision === revision || opened.has(id) || extra.has(id)) continue
        try {
          const detail = await read(file, controller.signal)
          if (controller.signal.aborted) return
          if (fileId(detail.file) !== id) continue
          acceptVersion(id, detail)
          if (reviewedVersion(detail) && mark.digest !== detail.revision) setOpened(previous => new Set(previous).add(id))
        } catch {
          if (controller.signal.aborted) return
          // Unverified means unread. Opening the file offers its normal retry path.
        }
      }
    }
    void verify()
    return () => controller.abort()
  }, [textFiles, revision, read, offline])
  const viewed = (id: string) => marks.get(id)?.revision === revision && !marks.get(id)?.changed
  const count = marks.size ? textFiles.filter(file => viewed(fileId(file))).length : 0
  const row = (id: string): RowReview => ({
    viewed: viewed(id),
    changed: marks.get(id)?.changed === true,
    match: match?.id === id ? match : undefined,
    onDetail,
    allowed: viewed(id) || !!details.get(id)?.hunks,
    toggle(collapse) {
      const next = new Map(marks)
      const detail = details.get(id)
      if (viewed(id)) next.delete(id)
      else if (detail?.hunks) {
        next.set(id, { digest: reviewedVersion(detail), revision })
        if (collapse) {
          setOpened(prev => {
            const value = new Set(prev)
            value.delete(id)
            return value
          })
          setExtra(prev => {
            const value = new Set(prev)
            value.delete(id)
            return value
          })
        }
      }
      setMarks(next)
    },
  })
  const more = finding ? textFiles.filter(file => !opened.has(fileId(file)) && !extra.has(fileId(file))).slice(0, 5) : []
  const expand = () => {
    const next = new Set(extra)
    for (const file of more) next.add(fileId(file))
    setExtra(next)
    const last = more.at(-1)
    if (last) setLimit(current => Math.max(current, files.indexOf(last) + 1))
  }
  const close = () => {
    setFinding(false)
    setExtra(new Set())
    setMatch(undefined)
  }
  const show = () => {
    setFinding(true)
    input.current?.focus()
    input.current?.select()
  }
  return {
    row,
    count,
    textFiles,
    viewed,
    show,
    finding,
    close,
    extra,
    setExtra,
    search: { details, files: textFiles, input, setMatch, more: offline ? 0 : more.length, expand },
  }
}

export function DiffSearch({ search, onClose }: { search: ReturnType<typeof useDiffReview>['search']; onClose: () => void }) {
  const { details, files, input, setMatch, more, expand } = search
  const [query, setQuery] = useState('')
  const [added, setAdded] = useState(false)
  const [current, setCurrent] = useState<DiffMatch>()
  const hits = useMemo(() => changedLineMatches(files, details, query, added), [files, details, query, added])
  const index = current ? hits.findIndex(h => h.id === current.id && h.line === current.line && h.kind === current.kind) : -1
  const total = formatNumber(hits.length) + (hits.length === 500 ? '+' : '')
  const result = !hits.length ? REVIEW_COPY.noMatches : index < 0 ? REVIEW_COPY.matches(total) : `${formatNumber(index + 1)} / ${total}`
  const step = (by: number) => {
    const hit = hits[index < 0 ? (by > 0 ? 0 : hits.length - 1) : (index + by + hits.length) % hits.length]
    setCurrent(hit)
    setMatch(hit ? { ...hit } : undefined)
  }
  const reset = () => {
    setCurrent(undefined)
    setMatch(undefined)
  }
  useEffect(() => {
    input.current?.focus()
  }, [input])
  return (
    <div className="changes-find">
      <div className="changes-find-row">
        <SearchField
          label={REVIEW_COPY.find}
          ref={input}
          value={query}
          maxLength={200}
          onValueChange={next => {
            setQuery(next)
            reset()
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              step(event.shiftKey ? -1 : 1)
            }
            if (event.key === 'Escape' && !query) {
              event.preventDefault()
              event.stopPropagation()
              onClose()
            }
          }}
        />
        <span role="status">{query && result}</span>
        <IconButton label={REVIEW_COPY.previous} icon={ChevronUpGlyph} size="xs" disabled={!hits.length} onClick={() => step(-1)} />
        <IconButton label={REVIEW_COPY.next} icon={ChevronDownGlyph} size="xs" disabled={!hits.length} onClick={() => step(1)} />
        <IconButton label={REVIEW_COPY.close} icon={CloseGlyph} size="xs" onClick={onClose} />
      </div>
      <div className="changes-find-row">
        <Checkbox
          label={REVIEW_COPY.addedOnly}
          checked={added}
          onChange={e => {
            setAdded(e.target.checked)
            reset()
          }}
        />
        <span>{REVIEW_COPY.progress(details.size, files.length)}</span>
        {more > 0 && (
          <Button variant="ghost" size="xs" onClick={expand}>
            {REVIEW_COPY.more(more)}
          </Button>
        )}
      </div>
    </div>
  )
}

interface TotalsProps {
  list: ChangeList
  label: string
  reveal: (file: ChangedFile) => void
  rootNames: ReadonlyMap<string, string>
}

function Groups({ list, label, reveal, rootNames }: TotalsProps) {
  const close = useLayerClose()
  const [limit, setLimit] = useState(50)
  // The desktop popover keeps its children mounted. Do not duplicate the file tree while it is closed.
  if (!useLayerOpen()) return null
  const multiple = new Set(list.files.map(file => file.root)).size > 1
  const names = [...rootNames.values()]
  const pathOf = (file: ChangedFile) => {
    if (!multiple || isUncoveredRoot(file.root)) return file.path
    const root = rootNames.get(file.root)
    return (root && names.indexOf(root) === names.lastIndexOf(root) ? root : file.root) + '/' + file.path
  }
  return (
    <div className="changes-groups">
      <strong>{label}</strong>
      <span>{list.partial ? REVIEW_COPY.partial : REVIEW_COPY.groups}</span>
      {(['source', 'tests', 'generated', 'other', 'uncounted'] as const).map(key => {
        const files = list.files.filter(file => fileGroup(file) === key)
        if (!files.length) return null
        return (
          <details key={key}>
            <summary>
              {REVIEW_COPY[key]} · {formatNumber(files.length)}
              {key !== 'uncounted' && (
                <span className="changes-stat">
                  <span className="changes-add">+{formatNumber(files.reduce((sum, file) => sum + (file.add ?? 0), 0))}</span>
                  <span className="changes-del">−{formatNumber(files.reduce((sum, file) => sum + (file.del ?? 0), 0))}</span>
                </span>
              )}
            </summary>
            {files.slice(0, limit).map(file => (
              <button
                key={fileId(file)}
                type="button"
                onClick={() => {
                  close()
                  reveal(file)
                }}>
                {escapeHiddenCharacters(pathOf(file))}
              </button>
            ))}
            {files.length > limit && (
              <button type="button" onClick={() => setLimit(n => n + 50)}>
                {REVIEW_COPY.morePaths}
              </button>
            )}
          </details>
        )
      })}
    </div>
  )
}

export function ChangeTotals({ list, label, reveal, rootNames }: TotalsProps) {
  const totals = (
    <span className="changes-stat changes-stat-total">
      <span className="changes-add">+{list.totals.add}</span>
      <span className="changes-del">−{list.totals.del}</span>
    </span>
  )
  if (
    list.files.reduce((sum, file) => sum + (file.add ?? 0), 0) !== list.totals.add
    || list.files.reduce((sum, file) => sum + (file.del ?? 0), 0) !== list.totals.del
  )
    return totals
  return (
    <Popover
      label={REVIEW_COPY.totals}
      size="sm"
      align="start"
      trigger={props => (
        <button {...props} type="button" className="changes-stat-open" aria-label={REVIEW_COPY.totals}>
          {totals}
          <Icon icon={ChevronDownGlyph} size={12} />
        </button>
      )}>
      <Groups list={list} label={label} reveal={reveal} rootNames={rootNames} />
    </Popover>
  )
}
