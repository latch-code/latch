import { clip } from '../mapping.ts'

const NAME_LIMIT = 100
const NAMES_LIMIT = 50

/** Says once in the owner's log which notifications of a Harness Latch does not know: their names, never what they hold. */
export class UnknownNotifications {
  private readonly seen = new Set<string>()

  constructor(
    private readonly harness: string,
    private readonly redact: (text: string) => string,
    private readonly log: (text: string) => void,
  ) {}

  note(method: string, version: string | undefined): void {
    const key = `${version ?? ''} ${method.slice(0, NAME_LIMIT)}`
    if (this.seen.size >= NAMES_LIMIT || this.seen.has(key)) return
    this.seen.add(key)
    const name = clip(this.redact(method), NAME_LIMIT).replace(/[^\x20-\x7e]/gu, '?')
    this.log(`Harness ${this.harness}${version ? ` ${version}` : ''} 发来 Latch 不认识的通知 ${name}，已忽略。`)
  }
}
