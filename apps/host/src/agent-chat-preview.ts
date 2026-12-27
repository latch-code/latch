import {
  candidateResultRequestId,
  sessionSourceTokens,
  type AgentChatLastMessage,
  type Message,
  type TaskSummary,
} from '@latch-code/protocol'
import { summarizeAttachmentsPreview, summarizeImPreview } from './agent-rooms.ts'
import type { Handoffs } from './handoffs.ts'

type ChatRevision = Pick<TaskSummary, 'id' | 'updatedAt' | 'runId' | 'status' | 'runOutcome'>

interface Preview {
  message: AgentChatLastMessage | undefined
  reading?: Promise<AgentChatLastMessage | undefined>
}

type Entry = Preview & Omit<ChatRevision, 'id'>

interface Transcript {
  row(id: string, index: number | 'latest'): Promise<{ count: number; message?: Message | undefined }>
  detail(id: string): Promise<{ messages: readonly Message[] }>
}

/** Keep the display label from each reference, never the internal tool syntax. This does not open a session. */
function previewText(message: Message) {
  const text = message.text ?? ''
  if (message.role !== 'user') return text
  const tokens = sessionSourceTokens(text)
  if (!tokens.length) return text
  let offset = 0
  const pieces: string[] = []
  for (const { start, end, title } of tokens) {
    pieces.push(text.slice(offset, start), '[', title, ']')
    offset = end
  }
  pieces.push(text.slice(offset))
  return pieces.join('')
}

function visiblePreview(
  msg: Message | undefined,
  id: string,
  fallbackAt: string,
  handoffs: Pick<Handoffs, 'isResultTurn'> | undefined,
): AgentChatLastMessage | undefined {
  if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) return undefined
  // Keep legacy rows. A referenced prompt can be marked 'other' like a delivery, so check its source receipt.
  if (msg.role === 'user' && msg.personalChatInput === 'other') {
    const requestId = candidateResultRequestId(msg)
    if (!requestId || !handoffs || handoffs.isResultTurn(id, requestId)) return undefined
    if (msg.origin !== 'conversation-reference' && !sessionSourceTokens(msg.text).length) return undefined
  }
  const preview = summarizeImPreview(previewText(msg)) || summarizeAttachmentsPreview(msg.attachments)
  if (!preview) return undefined
  return { at: msg.completedAt ?? msg.createdAt ?? fallbackAt, role: msg.role, preview }
}

/** Called only for authorized chats inside the snapshot body window. Each revision owns its own in-flight read. */
export class AgentChatPreviews {
  private readonly entries = new Map<string, Entry>()
  constructor(
    private readonly transcript: Transcript,
    private readonly handoffs?: Pick<Handoffs, 'isResultTurn'>,
  ) {}

  get({ id, updatedAt, status, runId, runOutcome }: ChatRevision): Preview {
    const previous = this.entries.get(id)
    // Suppress streaming churn. Settlement still invalidates a running preview when timestamps coincide.
    if (
      previous
      && previous.runId === runId
      && previous.status === status
      && previous.runOutcome === runOutcome
      && ((status === 'running' && runId !== undefined) || previous.updatedAt === updatedAt)
    )
      return previous
    if (!previous && this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!)
    const entry: Entry = { updatedAt, status, runId, runOutcome, message: previous?.message }
    this.entries.set(id, entry)
    entry.reading = this.read(id, updatedAt).then(
      message => {
        // A late result can only complete its own snapshot, never replace the current revision.
        entry.message = message
        delete entry.reading
        return message
      },
      () => {
        if (this.entries.get(id) === entry) this.entries.delete(id)
        return entry.message
      },
    )
    return entry
  }

  private async read(id: string, updatedAt: string) {
    const latest = await this.transcript.row(id, 'latest')
    const tail = visiblePreview(latest.message, id, updatedAt, this.handoffs)
    if (tail || latest.count <= 1) return tail
    // Prefer indexed reads for the common short tool tail. Keep the original fallback for older drivers.
    const floor = Math.max(0, latest.count - 17)
    for (let i = latest.count - 2; i >= floor; i--) {
      const row = await this.transcript.row(id, i)
      const message = visiblePreview(row.message, id, updatedAt, this.handoffs)
      if (message) return message
    }
    if (floor > 0) {
      const { messages } = await this.transcript.detail(id)
      for (let i = Math.min(floor - 1, messages.length - 1); i >= 0; i--) {
        const message = visiblePreview(messages[i], id, updatedAt, this.handoffs)
        if (message) return message
      }
    }
    return undefined
  }
}
