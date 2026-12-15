import { useLayoutEffect, useRef } from 'react'
import { FilterPills, Kbd } from '@latch-code/ui'

interface FilterOption<T extends string> {
  value: T
  label: string
  hint?: string
}

/** Tab completes the selected item. Ctrl + Shift + a digit filters without moving focus out of the editor. */
export function suggestionFilterKey<T extends string>(
  event: KeyboardEvent,
  options: readonly FilterOption<T>[],
  onChange: (value: T) => void,
): boolean {
  if (
    options.length < 2
    || event.altKey
    || !event.ctrlKey
    || event.metaKey
    || !event.shiftKey
    || event.isComposing
    || event.keyCode === 229
  )
    return false
  const digit = /^Digit([1-9])$/u.exec(event.code)
  const option = digit && options[Number(digit[1]) - 1]
  if (!option) return false
  event.preventDefault()
  event.stopPropagation()
  onChange(option.value)
  return true
}

export function SuggestionFilters<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: readonly FilterOption<T>[]
  value: T
  onChange(value: T): void
}) {
  const strip = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const container = strip.current
    const selected = container?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!container || !selected || container.clientWidth >= container.scrollWidth) return
    const row = container.getBoundingClientRect()
    const button = selected.getBoundingClientRect()
    if (button.left < row.left) container.scrollLeft -= row.left - button.left
    else if (button.right > row.right) container.scrollLeft += button.right - row.right
  }, [value, options.length])
  if (options.length < 2) return null
  return (
    <div className="suggestion-filters" ref={strip} onMouseDown={event => event.preventDefault()}>
      <FilterPills
        label={label}
        value={value}
        options={options.map(option => (option.hint ? { value: option.value, label: option.label + ' ' + option.hint } : option))}
        onValueChange={onChange}
      />
      <Kbd keys={'ctrl+shift+1–' + options.length} />
    </div>
  )
}
