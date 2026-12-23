import type { Message, Subagent } from '@latch-code/protocol'

type DeepReadonly<T> = T extends readonly (infer Item)[]
  ? readonly DeepReadonly<Item>[]
  : T extends object
    ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
    : T
type Draft<T> = { -readonly [Key in keyof T]: T[Key] }

/**
 * A session's row as stored. Readers of the session hold the same object, so a row they have seen is frozen and an edit
 * replaces it by a copy: the object changes exactly when the row does, which the Host's caches rely on.
 */
export type StoredRow = DeepReadonly<Message>
/** A row being edited: its own fields may be set, and what they hold is replaced rather than changed. */
export type RowDraft = Draft<StoredRow>
export type SubagentDraft = Draft<DeepReadonly<Subagent>>

/** The row at `index` for this edit only: a later edit asks again, since a reader may have seen the row in between. */
export function editableRow(rows: StoredRow[], index: number): RowDraft {
  const row = rows[index]!
  if (!Object.isFrozen(row)) return row
  const copy = { ...row }
  rows[index] = copy
  return copy
}

export function editableSubagent(row: RowDraft): SubagentDraft {
  const subagent = row.subagent!
  if (!Object.isFrozen(subagent)) return subagent
  const copy = { ...subagent }
  row.subagent = copy
  return copy
}
