import { Kbd } from '@latch-code/ui'
import { capsText, shortcutCaps } from '../workbenchShortcuts.ts'

/** A shortcut's keys as quiet text: alternatives apart with 「或」, the ends of a range with 「…」. */
export function ShortcutCaps({ keys }: { keys: string }) {
  return (
    <span className="shortcut-caps" data-keys={keys}>
      {shortcutCaps(keys).map(({ join, caps }) => (
        <span key={caps.join(' ')} className="shortcut-alternative">
          {join && <span className="shortcut-or">{join}</span>}
          <Kbd>{capsText(caps)}</Kbd>
        </span>
      ))}
    </span>
  )
}
