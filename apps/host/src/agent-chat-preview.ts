import type { AgentChatLastMessage, Message, TaskSummary } from '@latch-code/protocol'
import { summarizeAttachmentsPreview, summarizeImPreview } from './agent-rooms.ts'

type ChatRevision = Pick<TaskSummary, 'id' | 'updatedAt' | 'runId' | 'status'>

interface Preview {
  message: AgentChatLastMessage | undefined
  reading?: Promise<AgentChatLastMessage | undefined>
}

type Entry = Preview & Omit<ChatRevision, 'id'>

interface Transcript {
  row(id: string, index: number | 'latest'): Promise<{ count: number; message?: Message | undefined }>
  detail(id: string): Promise<{ messages: readonly Message[] }>
}

function visiblePreview(msg: Message | undefined, fallbackAt: string): AgentChatLastMessage | undefined {
  if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) return undefined
  // Host deliveries also occupy user rows. They are not the person's words. Keep legacy unmarked messages readable.
  if (msg.role === 'user' && msg.personalChatInput === 'other') return undefined
  const preview = summarizeImPreview(msg.text) || summarizeAttachmentsPreview(msg.attachments)
  if (!preview) return undefined
  return { at: msg.completedAt ?? msg.createdAt ?? fallbackAt, role: msg.role, preview }
}

/** Called only for authorized chats inside the snapshot body window. Each revision owns its own in-flight read. */
export class AgentChatPreviews {
  private readonly entries = new Map<string, Entry>()
  private readonly transcript: Transcript

  constructor(transcript: Transcript) {
    this.transcript = transcript
  }

  get({ id, updatedAt, status, runId }: ChatRevision): Preview {
    const previous = this.entries.get(id)
    // Suppress streaming churn. Settlement still invalidates a running preview when timestamps coincide.
    if (previous && previous.runId === runId && previous.status === status && (status === 'running' || previous.updatedAt === updatedAt))
      return previous
    if (!previous && this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!)
    const entry: Entry = { updatedAt, status, ...(runId ? { runId } : {}), message: previous?.message }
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
    const tail = visiblePreview(latest.message, updatedAt)
    if (tail || latest.count <= 1) return tail
    // Prefer indexed reads for the common short tool tail. Keep the original fallback for older drivers.
    const floor = Math.max(0, latest.count - 17)
    for (let i = latest.count - 2; i >= floor; i--) {
      const row = await this.transcript.row(id, i)
      const message = visiblePreview(row.message, updatedAt)
      if (message) return message
    }
    if (floor > 0) {
      const { messages } = await this.transcript.detail(id)
      for (let i = Math.min(floor - 1, messages.length - 1); i >= 0; i--) {
        const message = visiblePreview(messages[i], updatedAt)
        if (message) return message
      }
    }
    return undefined
  }
}
