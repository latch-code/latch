import { useId, useState } from 'react'
import { Button, Collapse, FoldHeader } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { readPreferences, setPreference } from '../preferences.ts'

type WordId = 'bot' | 'trigger' | 'needsYou' | 'run' | 'fullAccess' | 'workspace'

const WORDS: readonly WordId[] = ['bot', 'trigger', 'needsYou', 'run', 'fullAccess', 'workspace']

interface WordRow {
  /** The word a person brings from a chat bot. */
  from: string
  /** What stands for it here. */
  to: string
}

const COPY = defineCopy(
  {
    title: '从 Bot 过来？这几个词对一下',
    dismiss: '知道了',
    rows: {
      bot: { from: 'Bot', to: 'Agent' },
      trigger: { from: 'Trigger（触发器）', to: '定时（到点自己开始）' },
      needsYou: { from: 'Needs you', to: '需要你' },
      run: { from: '一次 Run', to: '一个话题' },
      fullAccess: { from: 'Full access', to: '派活要不要先问你，在 Agent 设置里选' },
      workspace: { from: 'Workspace', to: '家（它的默认文件夹）和工作树' },
    } satisfies Record<WordId, WordRow>,
  },
  {
    title: 'Coming from bots? Match up a few words',
    dismiss: 'Got it',
    rows: {
      bot: { from: 'Bot', to: 'Agent' },
      trigger: { from: 'Trigger', to: 'Schedule (starts by itself at the set time)' },
      needsYou: { from: 'Needs you', to: 'Needs you, on the Agent’s home' },
      run: { from: 'A run', to: 'A topic' },
      fullAccess: { from: 'Full access', to: 'Whether dispatch asks you first: choose it in the Agent’s settings' },
      workspace: { from: 'Workspace', to: 'Home (its default folder) and worktrees' },
    },
  },
)

function Card({ fold, onDismiss }: { fold: boolean; onDismiss: () => void }) {
  const title = useId()
  const [open, setOpen] = useState(!fold)
  const rows = (
    <dl className="bot-words-rows">
      {WORDS.map(id => (
        <div key={id} className="bot-words-row" data-word={id}>
          <dt>{COPY.rows[id].from}</dt>
          <dd>{COPY.rows[id].to}</dd>
        </div>
      ))}
    </dl>
  )
  return (
    <section className="bot-words" aria-labelledby={title} data-bot-words="">
      <header className="bot-words-head">
        {fold ? (
          <FoldHeader id={title} open={open} onOpenChange={setOpen}>
            {COPY.title}
          </FoldHeader>
        ) : (
          <h3 id={title}>{COPY.title}</h3>
        )}
        {open && (
          <Button size="xs" variant="ghost" onClick={onDismiss}>
            {COPY.dismiss}
          </Button>
        )}
      </header>
      {fold ? (
        <Collapse open={open} lazy>
          {rows}
        </Collapse>
      ) : (
        rows
      )}
    </section>
  )
}

/**
 * The words a person who comes from chat bots already knows, each next to what stands for it here. Shown where a newcomer
 * first lands in 我的 Agent, until 「知道了」: the dismissal is a preference of this device, read once when the card would
 * mount, so a dismissed card subscribes to nothing and renders nothing. `fold` starts it as one line, for a page that has
 * a form to keep on one screen.
 */
export function BotWords({ fold = false }: { fold?: boolean }) {
  const [dismissed, setDismissed] = useState(() => readPreferences().botWordsDismissed === true)
  if (dismissed) return null
  return (
    <Card
      fold={fold}
      onDismiss={() => {
        setPreference('botWordsDismissed', true)
        setDismissed(true)
      }}
    />
  )
}
