import { blockingSection } from '@latch-code/core/node-kit'
import type { Message, SearchResults, TaskDetail, TaskSummary } from '@latch-code/protocol'

interface SearchSource {
  list(): Promise<TaskSummary[]>
  /** The session's user and assistant messages, which may come with other rows. */
  spoken(id: string): Promise<Pick<TaskDetail, 'messages'>>
  /** Applied to every search, including cached text. */
  visible?(summary: TaskSummary): boolean
  now?: () => number
  budgetMs?: number
}
interface CachedText {
  updatedAt: string
  messages: Array<Pick<Message, 'id' | 'text'>>
}

/** In characters. A session at rest is read from disk for its text, so the long ones are worth keeping too. */
const SESSION_TEXT = 4_000_000
const ALL_TEXT = 20_000_000

/** Session text is bounded and private to the Host. Queries never become URLs or cache keys. */
export class SessionSearch {
  private readonly cache = new Map<string, CachedText>()
  /** Sessions being read, by ID and `updatedAt`: one that outlasts its search is there for the next. */
  private readonly reading = new Map<string, Promise<CachedText>>()
  private readonly now: () => number
  private readonly budget: number
  constructor(private readonly source: SearchSource) {
    this.now = source.now ?? Date.now
    this.budget = source.budgetMs ?? 1000
  }

  async search(query: string, limit = 30, visible?: (summary: TaskSummary) => boolean): Promise<SearchResults> {
    const q = query.trim().toLocaleLowerCase()
    if (!q) return { hits: [], truncated: false }
    const started = this.now()
    const hits: SearchResults['hits'] = []
    let listTimer: ReturnType<typeof setTimeout> | undefined
    const summaries = await Promise.race([
      this.source.list(),
      new Promise<null>(done => {
        listTimer = setTimeout(() => done(null), this.budget)
      }),
    ]).finally(() => clearTimeout(listTimer))
    if (!summaries) return { hits: [], truncated: true }
    const existing = new Set(summaries.map(summary => summary.id))
    for (const id of this.cache.keys()) if (!existing.has(id)) this.cache.delete(id)
    let truncated = false
    for (const summary of summaries) {
      if (
        summary.reviewOf
        || summary.roomOf
        || summary.projectCoordinatorOf
        || (visible && !visible(summary))
        || (this.source.visible && !this.source.visible(summary))
      )
        continue
      if (this.now() - started >= this.budget) {
        truncated = true
        break
      }
      const running = summary.status === 'running' || summary.status === 'waiting-approval'
      let cached = this.cache.get(summary.id)
      if (!cached || cached.updatedAt !== summary.updatedAt || running) {
        const remaining = Math.max(1, this.budget - (this.now() - started))
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const read = await Promise.race([
            this.read(summary, running),
            new Promise<null>(done => {
              timer = setTimeout(() => done(null), remaining)
            }),
          ])
          if (!read) {
            truncated = true
            break
          }
          cached = read
        } catch {
          // A removed or unavailable session must not prevent searches in the rest.
          continue
        } finally {
          clearTimeout(timer)
        }
      }
      if (visible && !visible(summary)) continue
      const scanned = blockingSection('search.scan')
      for (const message of cached.messages) {
        if (this.now() - started >= this.budget) {
          truncated = true
          break
        }
        const index = message.text.toLocaleLowerCase().indexOf(q)
        if (index < 0) continue
        if (hits.length === limit) {
          truncated = true
          break
        }
        const start = Math.max(0, index - 48)
        const snippet = message.text.slice(start, start + 160)
        hits.push({
          sessionId: summary.id,
          messageId: message.id,
          title: summary.title,
          snippet,
          match: { start: index - start, end: Math.min(snippet.length, index - start + q.length) },
          updatedAt: summary.updatedAt,
          archived: summary.archived === true,
        })
      }
      scanned(cached.messages.length)
      if (truncated) break
    }
    return { hits, truncated }
  }

  private read(summary: TaskSummary, running: boolean): Promise<CachedText> {
    const { id, updatedAt } = summary
    const key = `${id}\0${updatedAt}`
    const under = this.reading.get(key)
    if (under && !running) return under
    const reading = this.source.spoken(id).then(spoken => {
      const scanned = blockingSection('search.scan')
      const text = {
        updatedAt,
        messages: spoken.messages
          .filter(message => message.role === 'user' || message.role === 'assistant')
          .map(({ id, text }) => ({ id, text })),
      }
      if (!running) this.keep(id, text)
      scanned(spoken.messages.length)
      return text
    })
    if (!running) {
      const settled = () => void this.reading.delete(key)
      this.reading.set(key, reading)
      reading.then(settled, settled)
    }
    return reading
  }

  private keep(id: string, text: CachedText): void {
    this.cache.delete(id)
    const characters = (entry: CachedText) => entry.messages.reduce((sum, item) => sum + item.text.length, 0)
    if (characters(text) > SESSION_TEXT) return
    this.cache.set(id, text)
    let total = [...this.cache.values()].reduce((sum, entry) => sum + characters(entry), 0)
    while (this.cache.size > 500 || total > ALL_TEXT) {
      const oldest = this.cache.keys().next().value!
      total -= characters(this.cache.get(oldest)!)
      this.cache.delete(oldest)
    }
  }
}
