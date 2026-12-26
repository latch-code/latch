import { useState } from 'react'
import { Bookmark } from 'lucide-react'
import { Menu, ConfirmDialog, PromptDialog } from '../components/overlays.tsx'
import { MessageError } from '../core/api.ts'
import { escapeSecurityText, looksSecret } from '@latch-code/protocol'
import { Button, Checkbox, CloseGlyph, Icon, IconButton, Popover } from '@latch-code/ui'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import {
  filtering,
  MAX_SAVED_FILTERS,
  NO_FILTERS,
  type SavedFilter,
  type BoardFilters,
  type FilterKey,
  type FilterOption,
} from './model.ts'

const COPY = defineCopy(
  {
    labels: { projects: '项目', harnesses: 'Harness', who: '谁在做', tags: '标签', origin: '来源' },
    chosen: '已选筛选',
    remove: (name: string, value: string) => `去掉筛选 ${name}：${value}`,
    clear: '清除筛选',
    noMatches: '没有符合筛选条件的卡片',
    filter: '筛选',
    saved: '常用筛选',
    count: (n: number) => `${formatNumber(n)} 项`,
    activeCount: (n: number) => `当前 · ${formatNumber(n)} 项`,
    save: '保存当前筛选…',
    saveTitle: '保存到此设备',
    name: '筛选名称（不保存电脑范围）',
    removeSaved: '删除常用筛选…',
    confirmRemoval: (name: string) => `删除「${name}」？当前筛选条件保持不变。`,
    delete: '删除',
    failed: '未能保存，请检查此设备的存储权限和剩余空间。',
    duplicate: '已有同名筛选，请换一个名称。',
    secret: '名称中可能含有密钥，请换一个名称。',
    full: '常用筛选已满，请先删除一组。',
    unavailable: '部分条件在当前范围内不可用，请检查电脑和项目。',
  },
  {
    labels: { projects: 'Projects', harnesses: 'Harness', who: 'Who’s working', tags: 'Tags', origin: 'Source' },
    chosen: 'Active filters',
    remove: (name: string, value: string) => `Remove ${value} from ${name} filters`,
    clear: 'Clear filters',
    noMatches: 'No cards match these filters',
    filter: 'Filter',
    saved: 'Saved filters',
    count: n => formatNumber(n),
    activeCount: n => `Current · ${formatNumber(n)}`,
    save: 'Save current filters…',
    saveTitle: 'Save on this device',
    name: 'Filter name (computer selection is not saved)',
    removeSaved: 'Delete saved filters…',
    confirmRemoval: (name: string) => `Delete “${name}”? Your current filters will stay in place.`,
    delete: 'Delete',
    failed: 'Could not save filters. Check storage permissions and free space on this device.',
    duplicate: 'That name is already in use. Choose another name.',
    secret: 'This name may contain a secret. Choose another name.',
    full: 'Delete a saved filter to make room for another.',
    unavailable: 'Some filters are unavailable here. Check the computer and project.',
  },
)
const FILTER_KEYS: readonly FilterKey[] = ['projects', 'harnesses', 'who', 'tags', 'origin']

function toggle(filters: BoardFilters, key: FilterKey, value: string): BoardFilters {
  const values = filters[key]
  return { ...filters, [key]: values.includes(value) ? values.filter(item => item !== value) : [...values, value] }
}

/** One dimension's choices: several at once, each applied as it is ticked. */
function FilterChoices({
  name,
  options,
  chosen,
  onToggle,
}: {
  name: FilterKey
  options: readonly FilterOption[]
  chosen: readonly string[]
  onToggle: (value: string) => void
}) {
  return (
    <div className="work-board-filter-choices" role="group" aria-label={COPY.labels[name]}>
      {options.map(option => (
        <Checkbox
          key={option.value}
          label={escapeSecurityText(option.label)}
          checked={chosen.includes(option.value)}
          onChange={() => {
            onToggle(option.value)
          }}
        />
      ))}
    </div>
  )
}

/** A dimension's button: its name, and how many of its values are chosen. */
function FilterMenu({
  name,
  options,
  filters,
  onFilters,
}: {
  name: FilterKey
  options: readonly FilterOption[]
  filters: BoardFilters
  onFilters: (filters: BoardFilters) => void
}) {
  const chosen = filters[name]
  return (
    <Popover
      label={COPY.labels[name]}
      size="xs"
      trigger={props => (
        <Button
          {...props}
          variant="ghost"
          size="sm"
          menu
          className="work-board-filter"
          data-active={chosen.length ? '' : undefined}
          disabled={!options.length && !chosen.length}>
          {COPY.labels[name]}
          {chosen.length > 0 && <span className="work-board-filter-count">{formatNumber(chosen.length)}</span>}
        </Button>
      )}>
      <FilterChoices
        name={name}
        options={options}
        chosen={chosen}
        onToggle={value => {
          onFilters(toggle(filters, name, value))
        }}
      />
    </Popover>
  )
}

/** The four filter buttons. */
export function FilterMenus({
  options,
  filters,
  onFilters,
}: {
  options: Record<FilterKey, FilterOption[]>
  filters: BoardFilters
  onFilters: (filters: BoardFilters) => void
}) {
  return (
    <>
      {FILTER_KEYS.map(key => (
        <FilterMenu key={key} name={key} options={options[key]} filters={filters} onFilters={onFilters} />
      ))}
    </>
  )
}

export function FilterResult({ onFilters, noMatches }: { onFilters: (filters: BoardFilters) => void; noMatches: boolean }) {
  return (
    <>
      {noMatches && (
        <span className="work-board-filter-empty" role="status">
          {COPY.noMatches}
        </span>
      )}
      <Button variant="ghost" size={noMatches ? 'sm' : 'xs'} onClick={() => onFilters(NO_FILTERS)}>
        {COPY.clear}
      </Button>
    </>
  )
}

/** What is chosen, as pieces that each take themselves off. A value no card holds any more is still shown, to undo. */
export function FilterChips({
  noMatches,
  options,
  filters,
  onFilters,
}: {
  noMatches: boolean
  options: Record<FilterKey, FilterOption[]>
  filters: BoardFilters
  onFilters: (filters: BoardFilters) => void
}) {
  const chosen = FILTER_KEYS.flatMap(key =>
    filters[key].map(value => ({ key, value, label: options[key].find(option => option.value === value)?.label ?? value })),
  )
  if (!chosen.length) return null
  return (
    <div className="work-board-chips" role="group" aria-label={COPY.chosen}>
      {chosen.map(item => (
        <span key={`${item.key}:${item.value}`} className="work-board-chip">
          <span>{escapeSecurityText(item.label)}</span>
          {(!noMatches || chosen.length > 1) && (
            <button
              type="button"
              className="work-board-chip-remove"
              aria-label={COPY.remove(COPY.labels[item.key], escapeSecurityText(item.label))}
              onClick={() => {
                onFilters(toggle(filters, item.key, item.value))
              }}>
              <Icon icon={CloseGlyph} size={12} />
            </button>
          )}
        </span>
      ))}
      {(noMatches || chosen.length > 1) && <FilterResult noMatches={noMatches} onFilters={onFilters} />}
    </div>
  )
}

/** Every dimension in one layer: the phone's 筛选 (a bottom sheet there). */
export function AllFilters({
  options,
  filters,
  onFilters,
}: {
  options: Record<FilterKey, FilterOption[]>
  filters: BoardFilters
  onFilters: (filters: BoardFilters) => void
}) {
  const chosen = FILTER_KEYS.reduce((sum, key) => sum + filters[key].length, 0)
  return (
    <Popover
      label={COPY.filter}
      size="sm"
      trigger={props => (
        <Button {...props} variant="ghost" size="sm" menu className="work-board-filter" data-active={chosen ? '' : undefined}>
          {COPY.filter}
          {chosen > 0 && <span className="work-board-filter-count">{formatNumber(chosen)}</span>}
        </Button>
      )}>
      <div className="work-board-filter-sheet">
        {FILTER_KEYS.filter(key => options[key].length > 0 || filters[key].length > 0).map(key => (
          <section key={key}>
            <h4>{COPY.labels[key]}</h4>
            <FilterChoices
              name={key}
              options={options[key]}
              chosen={filters[key]}
              onToggle={value => {
                onFilters(toggle(filters, key, value))
              }}
            />
          </section>
        ))}
      </div>
    </Popover>
  )
}

export function SavedFilters({
  countMatches,
  saved = [],
  filters,
  options,
  onSave,
  onFilters,
}: {
  countMatches: (chosen: BoardFilters) => number
  saved?: SavedFilter[] | undefined
  filters: BoardFilters
  options: Record<FilterKey, FilterOption[]>
  onSave: (saved: SavedFilter[]) => boolean
  onFilters: (filters: BoardFilters) => void
}) {
  const [saving, setSaving] = useState<BoardFilters>()
  const [removing, setRemoving] = useState<string>()
  const active = filtering(filters)
  if (!active && !saved.length && !saving) return null
  return (
    <>
      <Menu
        label={COPY.saved}
        trigger={props => <IconButton {...props} label={COPY.saved} icon={Bookmark} size="sm" />}
        sections={() => [
          ...(saved.length
            ? [
                {
                  id: 'saved',
                  items: saved.map(({ name, filters: chosen }, index) => {
                    const available = FILTER_KEYS.every(key =>
                      chosen[key].every(value => options[key].some(option => option.value === value)),
                    )
                    return {
                      id: `preset-${index}`,
                      label: escapeSecurityText(name),
                      ...(available
                        ? {
                            meta: FILTER_KEYS.every(
                              key => chosen[key].length === filters[key].length && chosen[key].every(value => filters[key].includes(value)),
                            )
                              ? COPY.activeCount(countMatches(chosen))
                              : COPY.count(countMatches(chosen)),
                          }
                        : { disabledReason: COPY.unavailable }),
                      onSelect: () => onFilters(chosen),
                    }
                  }),
                },
              ]
            : []),
          {
            id: 'manage',
            items: [
              ...(active
                ? [
                    {
                      id: 'save',
                      label: COPY.save,
                      ...(saved.length >= MAX_SAVED_FILTERS ? { disabledReason: COPY.full } : {}),
                      onSelect: () => setSaving(filters),
                    },
                  ]
                : []),
              ...(saved.length
                ? [
                    {
                      id: 'remove',
                      label: COPY.removeSaved,
                      choices: saved.map(({ name }, index) => ({
                        id: `remove-${index}`,
                        label: escapeSecurityText(name),
                        onSelect: () => setRemoving(name),
                      })),
                    },
                  ]
                : []),
            ],
          },
        ]}
      />
      {saving && (
        <PromptDialog
          title={COPY.saveTitle}
          label={COPY.name}
          initial=""
          maxLength={40}
          onClose={() => setSaving(undefined)}
          onSubmit={async name => {
            if (looksSecret(name)) throw new MessageError(COPY.secret)
            if (saved.some(view => view.name === name)) throw new MessageError(COPY.duplicate)
            if (!onSave([...saved, { name, filters: saving }])) throw new MessageError(COPY.failed)
          }}
        />
      )}
      {removing && (
        <ConfirmDialog
          title={COPY.removeSaved}
          danger
          confirmLabel={COPY.delete}
          message={COPY.confirmRemoval(escapeSecurityText(removing))}
          onClose={() => setRemoving(undefined)}
          onConfirm={async () => {
            if (!onSave(saved.filter(view => view.name !== removing))) throw new MessageError(COPY.failed)
          }}
        />
      )}
    </>
  )
}
