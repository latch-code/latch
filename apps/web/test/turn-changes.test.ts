import { describe, expect, it } from 'vitest'
import type { ChangeList, ChangedFile, FileChange, Message, TurnChanges, UndoBlock } from '@latch-code/protocol'
import {
  changedOutputs,
  firstOpenable,
  matchTurnChanges,
  notRestoredLine,
  producedFiles,
  turnSummary,
  turnUndo,
  undoExceptions,
} from '../src/conversation/turnChanges.ts'
import { turnsOf } from '../src/conversation.ts'

const T0 = Date.parse('2026-10-26T14:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const prompt = (id: string, seconds: number): Message => ({ id, role: 'user', text: id, createdAt: at(seconds) })
const record = (turnId: string, seconds: number, extra: Partial<TurnChanges> = {}): TurnChanges => ({
  turnId,
  startedAt: at(seconds),
  state: 'settled',
  files: 1,
  ...extra,
})

describe('matching a turn to its record', () => {
  const turns = turnsOf([prompt('u1', 0), prompt('u2', 100), prompt('u3', 200)])

  it('gives each prompt the run that started at it, whichever came first by a moment', () => {
    const matched = matchTurnChanges(turns, [record('r1', 1), record('r2', 99), record('r3', 203)])
    expect(matched.get('u1')?.turnId).toBe('r1')
    expect(matched.get('u2')?.turnId).toBe('r2')
    expect(matched.get('u3')?.turnId).toBe('r3')
  })

  it('gives a turn no record when two runs fall in it, because an undo must not guess', () => {
    const matched = matchTurnChanges(turns, [record('r1', 1), record('r1b', 50)])
    expect(matched.has('u1')).toBe(false)
  })

  it('leaves a record out when it started before any prompt, and a history without times matches nothing', () => {
    expect(matchTurnChanges(turns, [record('old', -100)]).size).toBe(0)
    expect(matchTurnChanges(turnsOf([{ id: 'u', role: 'user', text: 'u' }]), [record('r', 0)]).size).toBe(0)
  })

  it('takes the latest turn from the run the session names, whatever the times say', () => {
    const matched = matchTurnChanges(turns, [record('r1', 1), record('now', 150)], 'now')
    expect(matched.get('u3')?.turnId).toBe('now')
    expect(matched.has('u2')).toBe(false)
  })

  it('matches an opening prompt by its explicit turnId even when snapshot capture delayed startedAt', () => {
    const explicit = turnsOf([
      { ...prompt('u1', 0), turnId: 'r1' },
      { ...prompt('u2', 100), turnId: 'r2' },
    ])
    const matched = matchTurnChanges(explicit, [record('r1', 12), record('r2', 115)])
    expect(matched.get('u1')?.turnId).toBe('r1')
    expect(matched.get('u2')?.turnId).toBe('r2')
  })
})

const changed = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({ root: 'main', path, status: 'M', ...extra })
const list = (files: ChangedFile[], extra: Partial<ChangeList> = {}): ChangeList => ({
  scope: 'turn',
  files,
  totals: { files: files.length, add: 64, del: 8 },
  ...extra,
})

describe("a turn's summary", () => {
  const turn = turnsOf([
    prompt('u', 0),
    {
      id: 't1',
      role: 'tool',
      text: '',
      state: 'completed',
      tool: { kind: 'edit', diffs: [{ path: 'a.ts', oldText: 'x\n', newText: 'y\n' }] },
    },
    {
      id: 't2',
      role: 'tool',
      text: '',
      state: 'completed',
      tool: { kind: 'edit', diffs: [{ path: 'a.ts', oldText: 'y\n', newText: 'z\nw\n' }] },
    },
    {
      id: 't3',
      role: 'tool',
      text: '',
      state: 'failed',
      tool: { kind: 'edit', diffs: [{ path: 'rejected.ts', newText: 'n' }], decision: { outcome: 'rejected', at: at(1) } },
    },
  ])[0]!

  it("takes the Host's record over anything the turn says about itself", () => {
    const summary = turnSummary(turn, list([changed('b.ts', { add: 3, del: 1, byCommand: true })]), [])
    expect(summary).toEqual({ files: [{ root: 'main', path: 'b.ts', add: 3, del: 1, byCommand: true }], add: 64, del: 8 })
  })

  it('keeps uncovered outside-folder edits alongside snapshot-covered files, and withholds line counts on secret paths', () => {
    const mixed = turnsOf([
      prompt('u', 0),
      {
        id: 't1',
        role: 'tool',
        text: '',
        state: 'completed',
        tool: { kind: 'edit', diffs: [{ path: '/project/src/app.ts', oldText: 'a\n', newText: 'b\n' }] },
      },
      {
        id: 't2',
        role: 'tool',
        text: '',
        state: 'completed',
        tool: { kind: 'edit', diffs: [{ path: '/Users/me/.gemini/config/GEMINI.md', oldText: 'old\n', newText: 'old\n1\n2\n3\n4\n' }] },
      },
      {
        id: 't3',
        role: 'tool',
        text: '',
        state: 'completed',
        tool: { kind: 'edit', diffs: [{ path: '/Users/me/.aws/credentials', oldText: '', newText: 'secret\n', previous: 'none' }] },
      },
    ])[0]!
    const withOutside = turnSummary(
      mixed,
      list([changed('src/app.ts', { add: 1, del: 1 })], {
        totals: { files: 1, add: 1, del: 1 },
        notCovered: ['/Users/me/.gemini/config/GEMINI.md'],
      }),
      [],
    )
    expect(withOutside).toEqual({
      files: [
        { root: 'main', path: 'src/app.ts', add: 1, del: 1 },
        { path: '/Users/me/.gemini/config/GEMINI.md', add: 4, del: 0 },
      ],
      add: 5,
      del: 1,
    })

    const withSecret = turnSummary(
      mixed,
      list([changed('src/app.ts', { add: 1, del: 1 })], {
        totals: { files: 1, add: 1, del: 1 },
        notCovered: ['/Users/me/.aws/credentials'],
      }),
      [],
    )
    expect(withSecret).toEqual({
      files: [{ root: 'main', path: 'src/app.ts', add: 1, del: 1 }, { path: '/Users/me/.aws/credentials' }],
    })

    const sequentialOutside = turnsOf([
      prompt('u-seq', 1000),
      {
        id: 't-seq',
        role: 'tool',
        text: '',
        state: 'completed',
        tool: {
          kind: 'edit',
          diffs: [
            { path: '/tmp/plan.md', previous: 'none', newText: 'one\n' },
            { path: '/tmp/plan.md', oldText: 'one\n', newText: 'one\ntwo\n', previous: 'text' },
            { path: '/Users/me/.codex/auth.json', oldText: '{}', newText: '{"token":"x"}' },
          ],
        },
      },
    ])[0]!
    expect(turnSummary(sequentialOutside, list([], { totals: { files: 0, add: 0, del: 0 }, notCovered: ['/tmp/plan.md'] }), [])).toEqual({
      files: [{ path: '/tmp/plan.md', add: 2, del: 0 }],
      add: 2,
      del: 0,
    })
    expect(
      turnSummary(sequentialOutside, list([], { totals: { files: 0, add: 0, del: 0 }, notCovered: ['/Users/me/.codex/auth.json'] }), []),
    ).toEqual({
      files: [{ path: '/Users/me/.codex/auth.json' }],
    })
  })

  it('without a record sums what its edits applied, and never a call its approval kept from running', () => {
    expect(turnSummary(turn, undefined, [])).toEqual({ files: [{ path: 'a.ts', add: 3, del: 2 }], add: 3, del: 2 })
  })

  it('adds the files seen to change, and then has no total to claim', () => {
    const summary = turnSummary(turn, undefined, [{ root: 'main', path: 'seen.txt', change: 'modified' }])
    expect(summary.files.map(file => file.path)).toEqual(['a.ts', 'seen.txt'])
    expect(summary.add).toBeUndefined()
  })

  it('counts a file once when its edit names it from the root of the disk and the folder from its own', () => {
    const edits = turnsOf([
      prompt('u', 0),
      ...['/work/src/a.ts', '/work/a.ts', '/elsewhere/b.ts'].map((path, index) => ({
        id: `t${index}`,
        role: 'tool' as const,
        text: '',
        state: 'completed' as const,
        tool: { kind: 'edit' as const, diffs: [{ path, oldText: 'x\n', newText: 'y\n' }] },
      })),
    ])[0]!
    const seen: FileChange[] = [
      { root: 'main', path: 'a.ts', change: 'modified' },
      { root: 'main', path: 'src/a.ts', change: 'modified' },
      { root: 'main', path: 'c.ts', change: 'modified' },
    ]
    expect(turnSummary(edits, undefined, seen).files.map(file => [file.root, file.path])).toEqual([
      ['main', 'src/a.ts'],
      ['main', 'a.ts'],
      [undefined, '/elsewhere/b.ts'],
      ['main', 'c.ts'],
    ])
    // Two folders with a file of the same name: counted once each, and neither is said to be in a folder it may not be in.
    const twice = turnSummary(edits, undefined, [
      { root: 'one', path: 'a.ts', change: 'modified' },
      { root: 'two', path: 'a.ts', change: 'modified' },
    ])
    expect(twice.files.map(file => [file.root, file.path])).toEqual([
      [undefined, '/work/src/a.ts'],
      [undefined, '/work/a.ts'],
      [undefined, '/elsewhere/b.ts'],
    ])
  })

  it("leaves out what was seen once the Host's record says the turn changed nothing, but not its own edits", () => {
    const seen: FileChange[] = [{ root: 'main', path: 'other-session.ts', change: 'modified' }]
    const nothing = record('r1', 0, { state: 'settled', files: 0 })
    expect(turnSummary(turn, undefined, changedOutputs(nothing, seen)).files.map(file => file.path)).toEqual(['a.ts'])
    expect(changedOutputs(record('r1', 0, { state: 'settled', files: 2 }), seen)).toEqual(seen)
    expect(changedOutputs(record('r1', 0, { state: 'running' }), seen)).toEqual(seen)
    expect(changedOutputs(undefined, seen)).toEqual(seen)
  })

  it('offers only new documents to open', () => {
    expect(
      producedFiles([
        { root: 'm', path: 'a.pptx', change: 'created', kind: 'pptx' },
        { root: 'm', path: 'b.pptx', change: 'modified', kind: 'pptx' },
        { root: 'm', path: 'c.ts', change: 'created', kind: 'code' },
        { root: 'm', path: 'd', change: 'created' },
      ]).map(file => file.path),
    ).toEqual(['a.pptx'])
  })
})

describe('undo', () => {
  it('says beforehand what it will not restore, and nothing when it can restore everything', () => {
    expect(undoExceptions(list([changed('a.ts')]))).toEqual([])
    expect(
      undoExceptions(list([changed('a.bin', { notRetained: true }), changed('.env', { secret: true })], { notCovered: ['/tmp/x'] })),
    ).toEqual(['a.bin · 内容没有留存', '.env · 可能含密钥，不写也不删', '/tmp/x · 在文件夹之外或被忽略'])
  })

  it('counts every file left as it was, though a receipt names only the first of them', () => {
    const named = Array.from({ length: 200 }, (_, index) => ({ root: 'main', path: `f${index}`, reason: 'not-retained' as const }))
    expect(notRestoredLine({ skipped: 0, notRestored: [] })).toBeUndefined()
    expect(notRestoredLine({ skipped: 2, notRestored: named.slice(0, 2) })).toBe('这 2 个文件没有恢复')
    expect(notRestoredLine({ skipped: 950, notRestored: named })).toBe('这 950 个文件没有恢复（列出前 200 个）')
  })

  it('opens a file that is still there', () => {
    expect(firstOpenable([{ path: 'gone', deleted: true }, { path: 'here' }])?.path).toBe('here')
    expect(firstOpenable([{ path: 'gone', deleted: true }])).toBeUndefined()
  })

  it("decides once for the card and the 改动 tab, from the Host's answer and this device", () => {
    const settled = record('t', 0)
    const rights = { canRun: true, active: false, offline: false }
    const blocked = (reason: UndoBlock) => ({ available: false as const, reason })
    const turn = (extra: Partial<ChangeList> = {}) => list([changed('a.ts')], { undo: { available: true }, ...extra })
    expect(turnUndo(turn(), settled, rights)).toEqual({ kind: 'undo' })
    expect(turnUndo(turn({ undo: blocked('changed-since') }), settled, rights)).toEqual({
      kind: 'why',
      text: '之后又改过这些文件，不能撤销',
      someFiles: true,
    })
    expect(turnUndo(turn({ undo: blocked('not-retained') }), settled, rights)).toEqual({
      kind: 'why',
      text: '这些文件的内容没有留存，不能撤销',
    })
    expect(turnUndo(turn({ undo: blocked('not-settled') }), settled, rights)).toEqual({ kind: 'why', text: '这一轮没有正常结束，不能撤销' })
    expect(turnUndo(turn({ undo: blocked('no-changes') }), settled, rights)).toEqual({ kind: 'none' })
    expect(
      turnUndo(list([], { undo: blocked('no-changes'), notCovered: ['/Users/me/.gemini/config/GEMINI.md'] }), settled, rights),
    ).toEqual({
      kind: 'none',
    })
    // An interrupted turn reads as running in the list; its own state says which.
    expect(turnUndo(turn({ running: true }), { ...settled, state: 'interrupted' }, rights)).toEqual({
      kind: 'why',
      text: '这一轮没有正常结束，不能撤销',
    })
    expect(turnUndo(turn(), settled, { ...rights, active: true })).toEqual({ kind: 'why', text: '运行中不能撤销' })
    expect(turnUndo(turn(), settled, { ...rights, offline: true })).toEqual({ kind: 'why', text: '离线时不能撤销' })
    expect(turnUndo(turn(), settled, { ...rights, canRun: false })).toEqual({ kind: 'why', text: '这台设备只能查看' })
    expect(turnUndo(turn(), settled, { ...rights, readOnly: true })).toEqual({ kind: 'why', text: '这个会话只能查看' })
  })

  it('offers 恢复 once undone, or says in the same words why not', () => {
    const settled = record('t', 0)
    const rights = { canRun: true, active: false, offline: false }
    const undone = (redo: ChangeList['redo']) =>
      list([changed('a.ts')], { undone: true, undo: { available: false, reason: 'undone' }, ...(redo ? { redo } : {}) })
    expect(turnUndo(undone({ available: true }), settled, rights)).toEqual({ kind: 'redo' })
    expect(turnUndo(undone({ available: false, reason: 'changed-since' }), settled, rights)).toEqual({
      kind: 'why',
      text: '之后又改过这些文件，不能恢复',
    })
    expect(turnUndo(undone({ available: true }), settled, { ...rights, active: true })).toEqual({ kind: 'why', text: '运行中不能恢复' })
    expect(turnUndo(undone(undefined), settled, rights)).toEqual({ kind: 'none' })
  })
})
