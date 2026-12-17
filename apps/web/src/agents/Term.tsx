import type { ReactNode } from 'react'
import { Tooltip } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'

type TermId = 'codeSession' | 'worktree' | 'handback'

const TERM_IDS: readonly TermId[] = ['codeSession', 'worktree', 'handback']

const COPY = defineCopy(
  {
    words: { codeSession: '代码会话', worktree: '工作树', handback: '交回' } satisfies Record<TermId, string>,
    meanings: {
      codeSession: '一次在项目里干活的会话，有自己的文件、终端和改动；Agent 派出去的活就是一个代码会话。',
      worktree: '同一个仓库的另一份工作副本，在里面改不会动到你手上的文件。',
      handback: '活干完，结果回到派它的那个对话，等你看；默认带摘要和证据。',
    } satisfies Record<TermId, string>,
  },
  {
    words: { codeSession: 'code session', worktree: 'worktree', handback: 'return' },
    meanings: {
      codeSession: 'A session that works in a project, with its own files, terminal and edits. An Agent dispatches work as a code session.',
      worktree: 'Another working copy of the same repository. Edits there do not touch the files you have open.',
      handback: 'When the work is done, the result returns to the chat that dispatched it, with a summary and evidence by default.',
    },
  },
)

/**
 * A product word a newcomer may not know yet: a dotted underline, and one sentence about it as the word's tooltip (hover,
 * keyboard focus, or a press and hold on touch). Use it where a screen first mentions the word, once per word per screen.
 */
export function Term({ id, children }: { id: TermId; children?: ReactNode }) {
  return (
    <Tooltip content={COPY.meanings[id]}>
      <span className="agent-term" tabIndex={0} data-term={id}>
        {children ?? COPY.words[id]}
      </span>
    </Tooltip>
  )
}

/**
 * A sentence of copy with the first mention of each term explained in place, so the sentence stays one string in its
 * `defineCopy`. A term the sentence does not mention is left out.
 */
export function TermText({ text, terms = TERM_IDS }: { text: string; terms?: readonly TermId[] }) {
  const lower = text.toLowerCase()
  const found = terms
    .map(id => ({ id, at: lower.indexOf(COPY.words[id].toLowerCase()), length: COPY.words[id].length }))
    .filter(item => item.at >= 0)
    .toSorted((a, b) => a.at - b.at)
  const parts: ReactNode[] = []
  let from = 0
  for (const item of found) {
    if (item.at < from) continue
    parts.push(
      text.slice(from, item.at),
      <Term key={item.id} id={item.id}>
        {text.slice(item.at, item.at + item.length)}
      </Term>,
    )
    from = item.at + item.length
  }
  parts.push(text.slice(from))
  return <>{parts}</>
}
