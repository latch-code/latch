import { useId, useRef, type KeyboardEvent } from 'react'
import type { SessionConfigOption } from '@latch-code/protocol'
import {
  BlockedGlyph,
  CheckGlyph,
  Icon,
  IconButton,
  MoreGlyph,
  Popover,
  SwitchRow,
  Tooltip,
  ValuePicker,
  useLayerClose,
} from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { agentConfigValues, itemHeading, pickerValues } from './modelReasoning.ts'

const COPY = defineCopy(
  {
    more: '更多选项',
    moreWithPlan: '更多选项 · 当前为规划模式',
    collaboration: '协作模式',
    collaborationHelp: '从下一轮生效，文件和命令权限保持不变。',
    plan: '规划',
    normal: '默认',
    normalHelp: '按当前权限处理任务',
    planHelp: '先澄清需求并提出方案。切回默认后再执行。',
  },
  {
    more: 'More options',
    moreWithPlan: 'More options · Plan mode',
    collaboration: 'Collaboration mode',
    collaborationHelp: 'Applies from the next turn. File and command permissions stay the same.',
    plan: 'Plan',
    normal: 'Default',
    normalHelp: 'Handle tasks with the current permissions',
    planHelp: 'Clarify the request and propose a plan. Switch back to default before running.',
  },
)

/** Short select options render inline as a direct radio list; longer lists keep a compact picker. */
const INLINE_CHOICE_LIMIT = 5

function optionLabel(option: SessionConfigOption): string {
  return option.category === 'collaboration' ? COPY.collaboration : escapeHiddenCharacters(option.name)
}

function optionDescription(option: SessionConfigOption): string | undefined {
  if (option.category === 'collaboration') return COPY.collaborationHelp
  return option.description ? escapeHiddenCharacters(option.description) : undefined
}

function choiceLabel(option: SessionConfigOption, item: SessionConfigOption['options'][number]): string {
  if (option.category === 'collaboration') {
    if (item.value === 'plan') return COPY.plan
    if (item.value === 'default') return COPY.normal
  }
  return escapeHiddenCharacters(item.name)
}

function choiceDescription(option: SessionConfigOption, item: SessionConfigOption['options'][number]): string | undefined {
  if (option.category === 'collaboration') {
    if (item.value === 'plan') return COPY.planHelp
    if (item.value === 'default') return COPY.normalHelp
  }
  return item.description ? escapeHiddenCharacters(item.description) : undefined
}

function moveRadioIndex(key: string, current: number, count: number): number | undefined {
  if (count === 0) return undefined
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key !== 'ArrowDown' && key !== 'ArrowUp') return undefined
  const step = key === 'ArrowDown' ? 1 : -1
  return (((current + step) % count) + count) % count
}

/** A compact single-choice list shown directly inside the popover/sheet without opening a second layer. */
function InlineOptionList({
  option,
  values,
  disabled,
  autoFocus,
  onChoose,
}: {
  option: SessionConfigOption
  values: readonly SessionConfigOption['options'][number][]
  disabled: boolean
  autoFocus: boolean
  onChoose: (option: SessionConfigOption, value: string) => void
}) {
  const id = useId()
  const close = useLayerClose()
  const rows = useRef<Array<HTMLButtonElement | null>>([])
  rows.current.length = values.length
  const label = optionLabel(option)
  const description = optionDescription(option)
  const selected = values.findIndex(item => item.value === option.currentValue)
  const firstUsable = values.findIndex(item => !disabled && item.unavailable === undefined)
  const stop = selected >= 0 ? selected : firstUsable >= 0 ? firstUsable : 0

  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    const focused = rows.current.findIndex(item => item === document.activeElement || item === event.target)
    const index = moveRadioIndex(event.key, focused >= 0 ? focused : Math.max(0, selected), values.length)
    if (index === undefined) return
    event.preventDefault()
    // Move focus only; committing on Enter/Space/click avoids firing transient Host config RPCs mid-navigation.
    rows.current[index]?.focus()
  }

  return (
    <div className="composer-more-section">
      <div className="composer-more-heading">
        {description ? (
          <Tooltip content={description}>
            <span className="composer-more-heading-label">{label}</span>
          </Tooltip>
        ) : (
          <span className="composer-more-heading-label">{label}</span>
        )}
      </div>
      <div
        className="composer-more-choices"
        role="radiogroup"
        aria-label={label}
        aria-description={description}
        aria-disabled={disabled || undefined}
        onKeyDown={keydown}>
        {values.map((item, index) => {
          const checked = index === selected
          const unavailable = item.unavailable ? escapeHiddenCharacters(item.unavailable) : undefined
          const itemDisabled = disabled || unavailable !== undefined
          const itemLabel = choiceLabel(option, item)
          const itemDesc = choiceDescription(option, item)
          const rowId = `${id}-${index}`
          const described = [itemDesc ? `${rowId}-description` : '', unavailable ? `${rowId}-reason` : ''].filter(Boolean).join(' ')
          return (
            <button
              key={item.value}
              ref={element => {
                rows.current[index] = element
              }}
              type="button"
              role="radio"
              className="composer-more-choice"
              data-two-line={itemDesc || unavailable ? '' : undefined}
              aria-checked={checked}
              aria-disabled={itemDisabled || undefined}
              aria-labelledby={`${rowId}-title`}
              aria-describedby={described || undefined}
              tabIndex={index === stop ? 0 : -1}
              data-autofocus={autoFocus && index === stop ? '' : undefined}
              onClick={() => {
                if (itemDisabled) return
                close()
                if (item.value !== option.currentValue) onChoose(option, item.value)
              }}>
              <span className="composer-more-choice-lead" aria-hidden="true">
                {checked && <Icon icon={CheckGlyph} size={14} className="ui-menu-check" />}
              </span>
              <span className="composer-more-choice-text">
                <span id={`${rowId}-title`} className="composer-more-choice-title">
                  {itemLabel}
                </span>
                {itemDesc && (
                  <span id={`${rowId}-description`} className="composer-more-choice-description">
                    {itemDesc}
                  </span>
                )}
                {unavailable && (
                  <span id={`${rowId}-reason`} className="composer-more-choice-reason">
                    <Icon icon={BlockedGlyph} size={12} />
                    {unavailable}
                  </span>
                )}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** A single compact row inside the popover: boolean toggle, static single value, or inline menu picker for long lists. */
function CompactOptionRow({
  option,
  values,
  disabled,
  onChoose,
}: {
  option: SessionConfigOption
  values: readonly SessionConfigOption['options'][number][]
  disabled: boolean
  onChoose: (option: SessionConfigOption, value: string) => void
}) {
  const label = optionLabel(option)
  const description = optionDescription(option)
  if (option.kind === 'boolean')
    return (
      <SwitchRow
        className="composer-more-switch"
        title={label}
        tooltip={description}
        checked={option.currentValue === 'true'}
        disabled={disabled}
        onCheckedChange={next => {
          onChoose(option, next ? 'true' : 'false')
        }}
      />
    )
  return (
    <div className="composer-more-picker-row">
      {description ? (
        <Tooltip content={description}>
          <span className="composer-more-picker-label">{label}</span>
        </Tooltip>
      ) : (
        <span className="composer-more-picker-label">{label}</span>
      )}
      <ValuePicker
        lazy
        size="xs"
        align="end"
        side="auto"
        frosted
        label={label}
        hint={description}
        value={option.currentValue}
        searchable={values.length > 8}
        {...pickerValues(
          values.map(item => ({
            ...itemHeading(item),
            value: item.value,
            label: choiceLabel(option, item),
            ...(choiceDescription(option, item) ? { description: choiceDescription(option, item) } : {}),
            ...(item.unavailable ? { disabledReason: escapeHiddenCharacters(item.unavailable) } : {}),
          })),
        )}
        disabled={disabled}
        onValueChange={value => {
          onChoose(option, value)
        }}
      />
    </div>
  )
}

type PreparedOption = {
  option: SessionConfigOption
  values: SessionConfigOption['options']
}

type OptionBlock = { kind: 'inline'; item: PreparedOption } | { kind: 'rows'; items: PreparedOption[] }

function groupOptions(options: readonly SessionConfigOption[]): OptionBlock[] {
  const blocks: OptionBlock[] = []
  for (const option of options) {
    const values = option.kind === 'boolean' ? option.options : agentConfigValues(option)
    const prepared: PreparedOption = { option, values }
    // Values under headings are a menu's, however few: a line of radios has no place for a heading.
    if (option.kind !== 'boolean' && values.length >= 2 && values.length <= INLINE_CHOICE_LIMIT && !values.some(item => item.group)) {
      blocks.push({ kind: 'inline', item: prepared })
      continue
    }
    const last = blocks.at(-1)
    if (last?.kind === 'rows') last.items.push(prepared)
    else blocks.push({ kind: 'rows', items: [prepared] })
  }
  return blocks
}

/** What the engine lets a session change besides its model, thinking and mode. */
function OptionRows({
  options,
  disabled,
  onChoose,
}: {
  options: readonly SessionConfigOption[]
  disabled: boolean
  onChoose: (option: SessionConfigOption, value: string) => void
}) {
  const blocks = groupOptions(options)
  const firstInline = blocks.findIndex(block => block.kind === 'inline')
  return (
    <>
      {blocks.map((block, index) =>
        block.kind === 'inline' ? (
          <InlineOptionList
            key={block.item.option.id}
            option={block.item.option}
            values={block.item.values}
            disabled={disabled}
            autoFocus={index === firstInline}
            onChoose={onChoose}
          />
        ) : (
          <div key={block.items.map(entry => entry.option.id).join(':')} className="composer-more-section">
            <div className="composer-more-card">
              {block.items.map(entry => (
                <CompactOptionRow
                  key={entry.option.id}
                  option={entry.option}
                  values={entry.values}
                  disabled={disabled}
                  onChoose={onChoose}
                />
              ))}
            </div>
          </div>
        ),
      )}
    </>
  )
}

/** 「⋯」: only when there is something in it. */
export function MoreMenu({
  options = [],
  disabled = false,
  onOption,
}: {
  options?: readonly SessionConfigOption[]
  disabled?: boolean
  onOption: (option: SessionConfigOption, value: string) => void
}) {
  if (options.length === 0) return null
  const option = options[0]!
  if (options.length === 1 && option.category === 'collaboration') {
    const label = optionLabel(option)
    const description = optionDescription(option)
    return (
      <ValuePicker
        lazy
        size="xs"
        menuChevron
        frosted
        align="end"
        side="auto"
        tipSide="bottom"
        label={label}
        value={option.currentValue}
        hint={description}
        disabled={disabled}
        {...pickerValues(
          agentConfigValues(option).map(item => ({
            ...itemHeading(item),
            value: item.value,
            label: choiceLabel(option, item),
            ...(choiceDescription(option, item) ? { description: choiceDescription(option, item) } : {}),
            ...(item.unavailable ? { disabledReason: escapeHiddenCharacters(item.unavailable) } : {}),
          })),
        )}
        onValueChange={value => onOption(option, value)}
      />
    )
  }
  const planActive = options.some(item => item.category === 'collaboration' && item.currentValue === 'plan')
  return (
    <span className="composer-more">
      <Popover
        lazy
        label={COPY.more}
        size="sm"
        side="top"
        align="end"
        frosted
        trigger={props => (
          <IconButton
            {...props}
            size="sm"
            icon={MoreGlyph}
            label={COPY.more}
            tooltip={planActive ? COPY.moreWithPlan : undefined}
            tipSide="bottom"
          />
        )}>
        <div className="composer-more-body">
          <OptionRows options={options} disabled={disabled} onChoose={onOption} />
        </div>
      </Popover>
      {planActive && <span className="composer-more-dot" aria-hidden="true" />}
    </span>
  )
}
