import { opensTurn, type DriverTaskDetail, type DriverTaskSummary, type Message } from '@latch-code/protocol'

type Selection = 'last-turn' | 'first-user' | 'inputs' | 'spoken' | 'all' | { requestId: string } | { id: string }

interface Reader {
  detail(sessionId: string): Promise<DriverTaskDetail>
  taskSummary?(sessionId: string): Promise<DriverTaskSummary | undefined>
  taskHead?(sessionId: string): Promise<Omit<DriverTaskDetail, 'messages'>>
  taskRows?(
    sessionId: string,
    selection: Selection,
  ): Promise<{ summary: DriverTaskSummary; firstUser: number; rows: Array<{ index: number; message: Message }> }>
}

/** Which rows of a session a selection names, worked out here from the whole session. */
function named(messages: readonly Message[], selection: Selection): number[] {
  const all = [...messages.keys()]
  const user = all.filter(index => messages[index]!.role === 'user')
  if (selection === 'first-user') return user.slice(0, 1)
  if (selection === 'last-turn') {
    const opened = all.filter(index => opensTurn(messages[index]!)).at(-1) ?? 0
    return all.filter(index => index >= opened)
  }
  if (selection === 'inputs')
    return all.filter(index => {
      const { role, requestId, attachments } = messages[index]!
      return role === 'user' || requestId !== undefined || (attachments?.length ?? 0) > 0
    })
  if (selection === 'spoken')
    return all.filter(index => ['user', 'assistant'].includes(messages[index]!.role) || opensTurn(messages[index]!))
  if (selection === 'all') return all
  if ('id' in selection) return all.filter(index => messages[index]!.id === selection.id)
  return user.filter(index => messages[index]!.requestId === selection.requestId)
}

/**
 * A driver's narrow reads of a session, taken before and after its `detail`, and the same facts taken from that detail:
 * all three are equal for a session at rest. `detail` is returned too, for what a test needs the session to show.
 */
export async function narrowReads(bridge: Reader, sessionId: string) {
  const known = await bridge.detail(sessionId)
  const selections: Selection[] = [
    'last-turn',
    'first-user',
    'inputs',
    'spoken',
    'all',
    { id: known.messages.at(-1)?.id ?? 'no such row' },
    { requestId: 'no such request' },
    ...[...new Set(known.messages.flatMap(message => message.requestId ?? []))].map(requestId => ({ requestId })),
  ]
  const read = async () => ({
    summary: await bridge.taskSummary!(sessionId),
    head: await bridge.taskHead!(sessionId),
    rows: await Promise.all(selections.map(selection => bridge.taskRows!(sessionId, selection))),
  })
  const before = await read()
  const detail = await bridge.detail(sessionId)
  const after = await read()
  const { messages, ...head } = detail
  const firstUser = messages.findIndex(message => message.role === 'user')
  const expected = {
    summary: detail.summary,
    head,
    rows: selections.map(selection => ({
      summary: detail.summary,
      firstUser,
      rows: named(messages, selection).map(index => ({ index, message: messages[index]! })),
    })),
  }
  return { before, after, expected, detail }
}
