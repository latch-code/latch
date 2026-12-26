import type { ChangedFile, FileChangeDetail } from '@latch-code/protocol'
import { contentHidden, fileId } from './model.ts'

export function reviewedVersion(detail: FileChangeDetail): string | undefined {
  if (contentHidden(detail.file) || !detail.hunks) return undefined
  return detail.revision || undefined
}

export interface DiffMatch {
  id: string
  kind: 'add' | 'remove'
  line: number
}

/** One stop per matching changed line. Context and annotations aren't part of the patch. */
export function changedLineMatches(
  files: readonly ChangedFile[],
  details: ReadonlyMap<string, FileChangeDetail>,
  query: string,
  addedOnly: boolean,
): DiffMatch[] {
  const needle = query.toLocaleLowerCase()
  const matches: DiffMatch[] = []
  if (!needle) return matches
  for (const file of files) {
    if (contentHidden(file)) continue
    const id = fileId(file)
    const detail = details.get(id)
    if (!detail || contentHidden(detail.file) || fileId(detail.file) !== id) continue
    for (const hunk of detail.hunks ?? []) {
      for (const row of hunk.lines) {
        if (row.kind === 'context' || (addedOnly && row.kind !== 'add')) continue
        const line = row.kind === 'add' ? row.newLine : row.oldLine
        if (line && row.text.toLocaleLowerCase().includes(needle)) matches.push({ id, kind: row.kind, line })
        if (matches.length === 500) return matches
      }
    }
  }
  return matches
}

export function fileGroup(file: ChangedFile) {
  if (contentHidden(file) || (file.add === undefined && file.del === undefined)) return 'uncounted'
  if (/(?:^|\/)(?:dist|out|build|generated|vendor|node_modules)\/|(?:\.generated\.|\.min\.|-lock\.|^yarn\.lock$)/iu.test(file.path))
    return 'generated'
  if (/(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|\.(?:test|spec|e2e)\.|_test\.|(?:^|\/)test_/iu.test(file.path)) return 'tests'
  if (/\.(?:[jt]sx?|[cm][jt]s|go|rs|swift|kt|rb|py|java|css|html|[ch](?:pp)?|cs|sh|vue|svelte|php)$/iu.test(file.path)) return 'source'
  return 'other'
}

/** Start after the current selection and wrap once, so repeated presses also move past unmarked files. */
export function nextUnviewed(files: readonly ChangedFile[], selected: string | undefined, viewed: (id: string) => boolean) {
  const start = files.findIndex(file => fileId(file) === selected) + 1
  for (let offset = 0; offset < files.length; offset++) {
    const file = files[(start + offset) % files.length]!
    if (!viewed(fileId(file))) return file
  }
  return undefined
}
