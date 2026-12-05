import { escapeSecurityText, type TaskSummary } from '@latch-code/protocol'

/** Text only a device that may read every kind of data sees: an agent's session, or one an assistant ran. */
export const privateSession = (task: TaskSummary | undefined): boolean =>
  task !== undefined && (task.personal !== undefined || task.agent !== undefined || task.agentPrivate === true)

/** A title as one short line of plain text: no line breaks, controls or invisible marks, at most 80 characters. */
function titleLine(title: string): string {
  const line = escapeSecurityText(title.replace(/\s+/gu, ' ')).trim()
  const characters = [...line]
  return characters.length > 80 ? characters.slice(0, 79).join('') + '…' : line
}

/**
 * The tab's and the window's name: what waits for this person, then the conversation in front. Never a private one's
 * title, which would leave the page there, to the browser's history and the system's window lists.
 */
export function windowTitle(front: TaskSummary | undefined, untitled: string, waiting: number, unreadReady: boolean): string {
  const title = front && !privateSession(front) ? titleLine(front.title || untitled) : ''
  const name = title ? `${title} · Latch` : 'Latch'
  return waiting ? `(${waiting}) ${name}` : unreadReady ? `• ${name}` : name
}

/** Whether a listed session may be read ahead: one this device may read, not the open one, while connected. */
export function mayReadAhead(
  task: TaskSummary | undefined,
  reader: { privateVisible: boolean; view: boolean; connected: boolean; selectedId: string | null },
): task is TaskSummary {
  return (
    task !== undefined
    && (!privateSession(task) || reader.privateVisible)
    && reader.view
    && reader.connected
    && task.id !== reader.selectedId
  )
}
