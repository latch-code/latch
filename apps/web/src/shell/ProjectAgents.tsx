import { Button, CodeGlyph, Collapse, Count, EmptyState, FoldHeader, Tooltip } from '@latch-code/ui'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { directDispatch, usableProjects } from '../agents/directDispatch.ts'
import { dutyLine } from '../agents/model.ts'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { tieWords, type ProjectAgent } from './projectAgents.ts'
import { useQuickChatWith } from './QuickChat.tsx'
import type { ShellState } from './useShellLayout.tsx'

const COPY = defineCopy(
  {
    title: '在这里的 Agent',
    empty: '还没有 Agent 在这个项目里。派活时选这个项目，或指定一位统筹。',
    assign: '指定统筹 Agent',
    lead: '和统筹对话',
    chat: '同事快聊',
    open: '打开它的页面',
    hint: (action: string, ties: string) => `${action}（${ties}）`,
    join: '、',
    dispatch: '派活',
    dispatchTo: (name: string) => `派活给 ${name}`,
  },
  {
    title: 'Agents here',
    empty: 'No Agents in this project yet. Pick this project when you start a task, or assign a coordinator.',
    assign: 'Assign coordinator',
    lead: 'Talk to the coordinator',
    chat: 'Quick chat',
    open: 'Open its page',
    hint: (action: string, ties: string) => `${action} (${ties})`,
    join: ', ',
    dispatch: 'Start task',
    dispatchTo: (name: string) => `Start task for ${name}`,
  },
)

/** The words beside a name. The rest of an Agent's ties are in the row's tooltip. */
const SHOWN_TIES = 2

interface RowActions {
  /** Focuses the coordinator's input on this page; absent where this device has none to write in. */
  reachLead: (() => void) | undefined
  dispatch: (owner: string) => void
}

function AgentRow({
  shell,
  row: { agent, lead, ties },
  dispatchable,
  reachLead,
  dispatch,
}: RowActions & { shell: ShellState; row: ProjectAgent; dispatchable: boolean }) {
  const chat = useQuickChatWith(agent.id)
  const here = lead ? reachLead : undefined
  const duty = dutyLine(agent)
  const words = ties.map(tieWords)
  const task = dispatchable ? directDispatch(shell, agent.id) : undefined
  return (
    <li className="pj-agent">
      <Tooltip content={COPY.hint(here ? COPY.lead : chat ? COPY.chat : COPY.open, words.join(COPY.join))}>
        <button
          type="button"
          className="pj-person"
          data-project-agent={agent.id}
          onClick={event => {
            if (here) here()
            else if (chat) chat(event.currentTarget)
            else shell.openMyAgent({ id: agent.id })
          }}>
          <AgentAvatar avatar={agent.avatar} size={24} still />
          <span>
            <strong>
              <VisibleText text={agent.name} />
            </strong>
            {duty && (
              <small className="pj-agent-duty">
                <VisibleText text={duty} />
              </small>
            )}
            <small className="pj-agent-ties">{words.slice(0, SHOWN_TIES).join(' · ')}</small>
          </span>
        </button>
      </Tooltip>
      {task && (
        <Button
          size="xs"
          variant="ghost"
          icon={CodeGlyph}
          aria-label={COPY.dispatchTo(escapeHiddenCharacters(agent.name))}
          aria-haspopup="dialog"
          disabled={task.reason !== undefined}
          tooltip={task.reason}
          onClick={() => dispatch(agent.id)}>
          {COPY.dispatch}
        </Button>
      )}
    </li>
  )
}

/**
 * 「在这里的 Agent」 on a project's 总览: one line that says who is in this project, and their rows once it is opened. It
 * stands above the coordinator's conversation or the direct input, so the rows scroll in a bounded place of their own.
 */
export function ProjectAgents({
  shell,
  id,
  rows,
  open,
  onOpenChange,
  assign,
  ...actions
}: RowActions & {
  shell: ShellState
  id: string
  /** Undefined while the Host holds its list of Agents back: the line keeps its place and claims nothing. */
  rows: readonly ProjectAgent[] | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Opens the coordinator's settings, where this device may bind one. */
  assign: (() => void) | undefined
}) {
  if (rows?.length === 0)
    return (
      <section className="pj-agents" aria-label={COPY.title}>
        <EmptyState
          title={COPY.empty}
          action={
            assign && (
              <Button size="xs" variant="ghost" onClick={assign}>
                {COPY.assign}
              </Button>
            )
          }
        />
      </section>
    )
  const dispatchable = usableProjects(shell).some(item => item.id === id)
  return (
    <section className="pj-agents" aria-label={COPY.title}>
      <FoldHeader
        open={open && !!rows}
        onOpenChange={onOpenChange}
        meta={
          rows && !open ? (
            <>
              {rows.slice(0, 3).map(({ agent }) => (
                <AgentAvatar key={agent.id} avatar={agent.avatar} size={18} still />
              ))}
              <span>
                <VisibleText text={rows.map(({ agent }) => agent.name).join(' · ')} />
              </span>
            </>
          ) : undefined
        }>
        {COPY.title} {rows && <Count value={rows.length} />}
      </FoldHeader>
      <Collapse lazy open={open && !!rows}>
        <ul className="pj-roster">
          {rows?.map(row => (
            <AgentRow key={row.agent.id} shell={shell} row={row} dispatchable={dispatchable} {...actions} />
          ))}
        </ul>
      </Collapse>
    </section>
  )
}
