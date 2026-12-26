import { useRef, type KeyboardEvent } from 'react'

export const rosterSearchTerm = (value: string) => value.normalize('NFKC').toLowerCase().trim()

/** Enter opens the one visible match. Always use the row’s own navigation and authorization checks. */
export function useRosterKeys(selector: string, term: string, count: number) {
  const search = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLUListElement>(null)
  const navigateResults = (event: KeyboardEvent) => {
    const field = search.current
    const list = results.current
    if (!list || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.target === field) {
      if (event.key === 'ArrowDown' && count) {
        event.preventDefault()
        list.querySelector<HTMLButtonElement>(selector)?.focus()
      } else if (event.key === 'Enter' && term && count === 1 && !event.repeat) {
        event.preventDefault()
        list.querySelector<HTMLButtonElement>(selector)?.click()
      }
      return
    }
    if (!(event.target instanceof HTMLButtonElement) || !event.target.matches(selector)) return
    if (field && event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      field.focus()
      field.select()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const buttons = [...list.querySelectorAll<HTMLButtonElement>(selector)]
    const index = buttons.indexOf(event.target)
    if (field && index === 0 && event.key === 'ArrowUp') field.focus()
    else buttons[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus()
  }

  return { search, results, navigateResults }
}
