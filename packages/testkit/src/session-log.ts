import { readFile, rm, writeFile } from 'node:fs/promises'

type Fields = Record<string, unknown>

export interface StoredSessionState<Task = Fields> {
  task: Task
  receipts?: Fields
}

/** The state of a session in its stored file: a log as the Harness store keeps it, or one JSON value. */
export async function readStoredSession<Task = Fields>(file: string): Promise<StoredSessionState<Task>> {
  const text = await readFile(file, 'utf8')
  if (!file.endsWith('.jsonl')) return (JSON.parse(text) as { state: StoredSessionState<Task> }).state
  // What follows the last commit is a write still under way.
  const lines = text.slice(0, text.lastIndexOf('\n') + 1).split('\n')
  const last = lines.findLastIndex(line => line.startsWith('["c",'))
  const body = new Map<string, Fields>()
  const head = new Map<string, unknown>()
  for (const line of lines.slice(1, last)) {
    const [kind, key, value] = JSON.parse(line) as [string, string, unknown]
    if (kind === 'h') head.set(key, value)
    else if (kind === 'b') body.set(key, value as Fields)
    else if (kind === 'd') body.delete(key)
  }
  const { n, h } = (JSON.parse(lines[last]!) as [string, { n: number; h: Fields }])[1]
  const row = (key: string): Fields => {
    const record = body.get(key)!
    const subagent = record.subagent as { steps: number } | undefined
    if (!subagent) return record
    return { ...record, subagent: { ...subagent, steps: Array.from({ length: subagent.steps }, (_, step) => row(`${key}/${step}`)) } }
  }
  // What the head says of the rows is a copy.
  const { acp, rows: _facts, ...task } = head.get('task') as Fields & { acp: Fields }
  const receipts: Fields = {}
  for (const key of Object.keys(h)) {
    const value = head.get(key)
    if (key.startsWith('acp.')) acp[key.slice(4)] = value
    else if (key.startsWith('receipt/')) receipts[key.slice(8)] = value
    else if (key !== 'task') task[key] = value
  }
  return { task: { ...task, acp, messages: Array.from({ length: n }, (_, index) => row(String(index))) } as Task, receipts }
}

/** Replaces a stored session of a closed Host. A log becomes one JSON value, the form of earlier versions, which the store reads. */
export async function writeStoredSession(file: string, id: string, state: StoredSessionState): Promise<void> {
  await writeFile(file.replace(/\.jsonl$/u, '.json'), JSON.stringify({ id, state }), { mode: 0o600 })
  if (file.endsWith('.jsonl')) await rm(file)
}
