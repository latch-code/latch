import { describe, expect, it } from 'vitest'
import { nextUnviewed, changedLineMatches, fileGroup, reviewedVersion } from '../src/panel/changes/reviewProgress.ts'
import type { ChangedFile, ChangeList, FileChangeDetail, Message, TaskSummary, TurnChanges } from '@latch-code/protocol'
import { IGNORED_CHANGE_ROOT, OUTSIDE_CHANGE_ROOT, foldUncoveredDiffs, mergeUncoveredChanges } from '../src/panel/changes/uncovered.ts'
import { filterEditTurnMessages } from '../src/panel/changes/uncoveredPaths.ts'
import {
  baseLabel,
  canUndoFile,
  changeLines,
  compareFiles,
  conflictLine,
  dropLeading,
  droppedTurns,
  emptyState,
  fileNote,
  missingTurnTitle,
  fitPath,
  layoutFor,
  missedFiles,
  offersBase,
  reviewOf,
  scopeAction,
  scopeLabel,
  statusLetter,
  treeOpensAlone,
  treeRows,
  turnNumbers,
  turnRow,
  undoWarning,
  writtenWords,
  type TreeRow,
} from '../src/panel/changes/model.ts'

const file = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({
  root: 'default',
  path,
  status: 'M',
  add: 1,
  del: 1,
  ...extra,
})
const list = (extra: Partial<ChangeList> = {}): ChangeList => ({
  scope: 'turn',
  turnId: 't',
  files: [file('a.ts')],
  totals: { files: 1, add: 1, del: 1 },
  undo: { available: true },
  redo: { available: false, reason: 'not-undone' },
  ...extra,
})
const settled: TurnChanges = { turnId: 't', startedAt: '2026-11-01T08:20:00.000Z', state: 'settled', files: 1 }
const rights = { canRun: true, local: true, active: false, offline: false }
const remote = { ...rights, local: false }
const blocked = (reason: NonNullable<ChangeList['undo']> extends infer A ? (A extends { reason: infer R } ? R : never) : never) =>
  ({ available: false, reason }) as const

describe('the scope row', () => {
  it('says one thing per state: the action, or why there is none', () => {
    expect(scopeAction(list(), settled, rights)).toEqual({ kind: 'undo' })
    expect(scopeAction(list({ running: true, undo: blocked('running') }), { ...settled, state: 'running' }, rights)).toEqual({
      kind: 'why',
      text: '运行中不能撤销',
    })
    expect(scopeAction(list({ undo: blocked('changed-since') }), settled, rights)).toEqual({
      kind: 'why',
      text: '之后又改过这些文件，不能撤销',
      someFiles: true,
    })
    expect(scopeAction(list({ undo: blocked('not-settled') }), settled, rights)).toEqual({
      kind: 'why',
      text: '这一轮没有正常结束，不能撤销',
    })
    expect(scopeAction(list({ undo: blocked('not-retained') }), settled, rights)).toEqual({
      kind: 'why',
      text: '这些文件的内容没有留存，不能撤销',
    })
    expect(scopeAction(list({ undo: blocked('no-changes') }), settled, rights)).toEqual({ kind: 'none' })
  })

  it('switches on the turn state, because an interrupted turn also reads as running in the list', () => {
    expect(scopeAction(list({ running: true }), { ...settled, state: 'interrupted' }, rights)).toEqual({
      kind: 'why',
      text: '这一轮没有正常结束，不能撤销',
    })
  })

  it('offers 恢复 after an undo, or says what blocks it', () => {
    const undone = { undone: true as const, undo: blocked('undone') }
    expect(scopeAction(list({ ...undone, redo: { available: true } }), settled, rights)).toEqual({ kind: 'redo' })
    expect(scopeAction(list({ ...undone, redo: blocked('changed-since') }), settled, rights)).toEqual({
      kind: 'why',
      text: '之后又改过这些文件，不能恢复',
    })
    expect(scopeAction(list({ ...undone, redo: blocked('running') }), settled, rights)).toEqual({ kind: 'why', text: '运行中不能恢复' })
  })

  it('offers nothing in a session that only opens to be read, and says it is the session', () => {
    const readOnly = { ...rights, readOnly: true }
    const why = { kind: 'why', text: '这个会话只能查看' }
    expect(scopeAction(list(), settled, readOnly)).toEqual(why)
    expect(scopeAction(list({ undone: true, undo: blocked('undone'), redo: { available: true } }), settled, readOnly)).toEqual(why)
    expect(scopeAction(list({ scope: 'uncommitted' }), undefined, readOnly)).toEqual(why)
  })

  it('leaves the session and base scopes read-only', () => {
    expect(scopeAction(list({ scope: 'session' }), undefined, rights)).toEqual({ kind: 'why', text: '只读' })
    expect(scopeAction(list({ scope: 'base' }), undefined, rights)).toEqual({ kind: 'why', text: '只读' })
  })

  it('offers discarding uncommitted changes only on this computer, and never mid-merge', () => {
    const uncommitted = list({ scope: 'uncommitted' })
    expect(scopeAction(uncommitted, undefined, rights)).toEqual({ kind: 'discard' })
    expect(scopeAction(uncommitted, undefined, remote)).toEqual({ kind: 'why', text: '只能在 Mac 的 Latch 中撤销' })
    expect(scopeAction({ ...uncommitted, conflict: { operation: 'merge', files: 2 } }, undefined, rights)).toEqual({
      kind: 'why',
      text: '合并中不能撤销',
    })
    expect(scopeAction({ ...uncommitted, conflict: { operation: 'rebase', files: 0 } }, undefined, rights)).toEqual({
      kind: 'why',
      text: '变基中不能撤销',
    })
    expect(scopeAction({ ...uncommitted, conflict: { operation: 'unmerged', files: 1 } }, undefined, rights)).toEqual({
      kind: 'why',
      text: '有冲突时不能撤销',
    })
    expect(scopeAction({ ...uncommitted, files: [] }, undefined, rights)).toEqual({ kind: 'none' })
  })

  it('undoes a turn from another device, and says so for a device that only reads', () => {
    expect(scopeAction(list(), settled, remote)).toEqual({ kind: 'undo' })
    expect(scopeAction(list(), settled, { ...rights, canRun: false })).toEqual({ kind: 'why', text: '这台设备只能查看' })
  })

  it('refuses while the session runs even when the list and the turn record have not caught up', () => {
    const active = { ...rights, active: true }
    expect(scopeAction(list(), settled, active)).toEqual({ kind: 'why', text: '运行中不能撤销' })
    expect(scopeAction(list({ undone: true, redo: { available: true } }), settled, active)).toEqual({ kind: 'why', text: '运行中不能恢复' })
    expect(scopeAction(list({ scope: 'uncommitted' }), undefined, active)).toEqual({ kind: 'why', text: '运行中不能撤销' })
    expect(scopeAction(list({ scope: 'uncommitted', files: [] }), undefined, active)).toEqual({ kind: 'none' })
    expect(scopeAction(list({ scope: 'session' }), undefined, active)).toEqual({ kind: 'why', text: '只读' })
  })

  it('refuses offline, in the words of what the button would have done', () => {
    const offline = { ...rights, offline: true }
    expect(scopeAction(list(), settled, offline)).toEqual({ kind: 'why', text: '离线时不能撤销' })
    expect(scopeAction(list({ undone: true, redo: { available: true } }), settled, offline)).toEqual({
      kind: 'why',
      text: '离线时不能恢复',
    })
    expect(scopeAction(list({ scope: 'uncommitted' }), undefined, offline)).toEqual({ kind: 'why', text: '离线时不能撤销' })
    expect(scopeAction(list({ scope: 'base' }), undefined, offline)).toEqual({ kind: 'why', text: '只读' })
  })

  it('keeps 撤销此文件 on a turn only some of whose files changed since', () => {
    const changed = scopeAction(list({ undo: blocked('changed-since') }), settled, rights)
    expect(canUndoFile(changed, file('a'))).toBe(true)
    expect(canUndoFile(changed, file('a', { notRetained: true }))).toBe(false)
    expect(canUndoFile(scopeAction(list({ undo: blocked('not-settled') }), settled, rights), file('a'))).toBe(false)
    expect(canUndoFile(scopeAction(list({ undo: blocked('changed-since') }), settled, { ...rights, active: true }), file('a'))).toBe(false)
    expect(canUndoFile(scopeAction(list({ undo: blocked('changed-since') }), settled, { ...rights, canRun: false }), file('a'))).toBe(false)
  })

  it('offers 撤销此文件 only where the whole turn can still go back and the file was kept', () => {
    expect(canUndoFile({ kind: 'undo' }, file('a'))).toBe(true)
    expect(canUndoFile({ kind: 'undo' }, file('a', { secret: true }))).toBe(false)
    expect(canUndoFile({ kind: 'undo' }, file('a', { notRetained: true }))).toBe(false)
    expect(canUndoFile({ kind: 'redo' }, file('a'))).toBe(false)
  })
})

describe('the lines above the list', () => {
  const kinds = (input: Partial<ChangeList>, turn?: TurnChanges) =>
    changeLines(list(input), turn, id => id, 'deps/x').map(line => line.kind)

  it('never hides an incomplete record', () => {
    expect(kinds({ partial: true })).toEqual(['partial'])
  })

  it('draws running and interrupted from the turn state alone', () => {
    expect(kinds({ running: true }, { ...settled, state: 'running' })).toEqual(['running'])
    expect(kinds({ running: true }, { ...settled, state: 'interrupted' })).toEqual(['interrupted'])
    expect(kinds({ running: true })).toEqual([])
  })

  it('says a moving scope is stale before the record says the turn runs, and leaves a past turn alone', () => {
    const moving = (input: Partial<ChangeList>, turn?: TurnChanges, flag = true) =>
      changeLines(list(input), turn, id => id, undefined, flag).map(line => line.kind)
    expect(moving({}, settled)).toEqual(['running'])
    expect(moving({}, { ...settled, state: 'interrupted' })).toEqual(['running'])
    expect(moving({ scope: 'session' })).toEqual(['running'])
    expect(moving({ scope: 'uncommitted' })).toEqual(['running'])
    expect(moving({ scope: 'uncommitted', files: [], unavailable: 'not-git' })).toEqual([])
    expect(moving({ scope: 'turn', files: [], unavailable: 'no-turns' })).toEqual(['running'])
    expect(moving({}, settled, false)).toEqual([])
  })

  it('names conflicts, parallel sessions and folders outside Git', () => {
    expect(kinds({ conflict: { operation: 'merge', files: 2 } })).toEqual(['conflict'])
    expect(conflictLine({ operation: 'merge', files: 2 })).toBe('仓库正在合并 · 2 个文件有冲突')
    expect(conflictLine({ operation: 'cherry-pick', files: 1 })).toBe('仓库正在拣选提交 · 1 个文件有冲突')
    expect(conflictLine({ operation: 'unmerged', files: 3 })).toBe('仓库有未解决的冲突 · 3 个文件有冲突')
    expect(conflictLine({ operation: 'rebase', files: 0 })).toBe('仓库正在变基 · 冲突已解决，还没有完成')
    expect(kinds({ otherSessions: ['s2'] })).toEqual(['other-session'])
    expect(kinds({ notGit: ['notes'] })).toEqual(['not-git'])
    expect(changeLines(list({ scope: 'base', base: 'master' }), undefined, id => id, 'deps/x')).toEqual([
      { kind: 'base', branch: 'deps/x', base: 'master' },
    ])
  })

  it('adds no line for a very long list: it reads files only on demand without saying so', () => {
    expect(kinds({ files: Array.from({ length: 1000 }, (_, at) => file(`f${at}`)) })).toEqual([])
  })
})

describe('the empty states', () => {
  const title = (input: Partial<ChangeList>) => emptyState(list({ files: [], ...input }))?.title
  it('gives every unavailable answer its own words', () => {
    expect(title({})).toBe('这一轮没有改动文件')
    expect(title({ unavailable: 'no-turns' })).toBe('这个会话还没有记录到改动')
    expect(title({ scope: 'uncommitted', unavailable: 'not-git' })).toBe('这个文件夹不是 Git 仓库的顶层')
    expect(title({ scope: 'uncommitted', unavailable: 'git-missing' })).toBe('找不到 Git')
    expect(title({ scope: 'uncommitted', unavailable: 'git-failed' })).toBe('读不到 Git 状态')
    expect(title({ scope: 'uncommitted', unavailable: 'no-head' })).toBe('还没有提交')
    expect(title({ scope: 'base', unavailable: 'no-base' })).toBe('没有可比较的主分支')
    expect(emptyState(list({ scope: 'uncommitted', files: [], unavailable: 'git-failed' }))?.retry).toBe(true)
  })
  it('stays out of the way while there are files', () => {
    expect(emptyState(list())).toBeUndefined()
  })
})

describe('the scope menu', () => {
  const messages = [
    { role: 'user' as const },
    { role: 'assistant' as const },
    { role: 'user' as const, turnId: 'a' },
    { role: 'user' as const, turnId: 'b' },
    { role: 'user' as const, turnId: 'c' },
  ]
  it('numbers turns as the conversation does, and counts what is no longer kept', () => {
    const numbers = turnNumbers(messages)
    expect([...numbers]).toEqual([
      ['a', 2],
      ['b', 3],
      ['c', 4],
    ])
    expect(droppedTurns(numbers, [{ turnId: 'b' }, { turnId: 'c' }])).toBe(1)
  })
  it('offsets turn numbers and aged-out counts from earlier paged history without loading older pages', () => {
    const paged = [
      { role: 'user' as const, turnId: 't41' },
      { role: 'user' as const, steered: true as const, turnId: 't41' },
      { role: 'assistant' as const },
      { role: 'user' as const, turnId: 't42' },
    ]
    const numbers = turnNumbers(paged, 40)
    expect([...numbers]).toEqual([
      ['t41', 41],
      ['t42', 42],
    ])
    expect(droppedTurns(numbers, [{ turnId: 't42' }], 40)).toBe(41)
  })
  it('does not call a turn aged out because its start is not on record yet', () => {
    const numbers = turnNumbers(messages)
    expect(droppedTurns(numbers, [{ turnId: 'a' }, { turnId: 'b' }])).toBe(0)
    expect(droppedTurns(numbers, [])).toBe(0)
    const picked = (turnId: string) => ({ kind: 'turn' as const, turnId })
    expect(missingTurnTitle(picked('c'), numbers, [{ turnId: 'a' }, { turnId: 'b' }])).toBe('这一轮没有记录到改动')
    expect(missingTurnTitle(picked('c'), numbers, [])).toBe('这一轮没有记录到改动')
    expect(missingTurnTitle(picked('a'), numbers, [{ turnId: 'b' }, { turnId: 'c' }])).toBe('这一轮已不在保留的 20 轮内')
  })
  it('shows files only for a settled turn', () => {
    const numbers = new Map([['t', 14]])
    expect(turnRow({ ...settled, files: 8 }, numbers).meta).toMatch(/ · 8 个文件$/u)
    expect(turnRow({ ...settled, undone: true }, numbers).meta).toMatch(/已撤销$/u)
    expect(turnRow({ ...settled, state: 'running' }, numbers).meta).toMatch(/运行中$/u)
    expect(turnRow({ ...settled, state: 'interrupted' }, numbers).meta).toMatch(/已中断$/u)
    expect(turnRow(settled, numbers).label).toBe('第 14 轮')
    expect(turnRow(settled, new Map()).label).toBe('这一轮')
  })
  it('takes the base name from the answer, and does not offer it on main or a detached HEAD', () => {
    expect(baseLabel(undefined)).toBe('与主分支比较')
    expect(baseLabel('master')).toBe('与 master 比较')
    expect(scopeLabel({ kind: 'base' }, new Map(), 'master')).toBe('与 master 比较')
    expect(offersBase('main')).toBe(false)
    expect(offersBase('master')).toBe(false)
    expect(offersBase('分离于 3f2a1c9')).toBe(false)
    expect(offersBase('deps/x')).toBe(true)
    expect(offersBase(undefined)).toBe(true)
  })
})

describe('the tree and the list', () => {
  const names = (rows: TreeRow[]) => rows.map(row => `${' '.repeat(row.depth)}${row.name}`)
  const files = [
    'package.json',
    'apps/desktop/src/main.cjs',
    'apps/desktop/.env',
    'apps/desktop/src/preload.cjs',
    'pnpm-lock.yaml',
    'apps/desktop/test/w.ts',
  ].map(path => file(path))

  it('reads in one order, folders first at every level, flattening single-child folders', () => {
    expect(names(treeRows(files, new Set()))).toEqual([
      'apps/desktop',
      ' src',
      '  main.cjs',
      '  preload.cjs',
      ' test',
      '  w.ts',
      ' .env',
      'package.json',
      'pnpm-lock.yaml',
    ])
    expect(files.toSorted(compareFiles).map(item => item.path)).toEqual([
      'apps/desktop/src/main.cjs',
      'apps/desktop/src/preload.cjs',
      'apps/desktop/test/w.ts',
      'apps/desktop/.env',
      'package.json',
      'pnpm-lock.yaml',
    ])
  })

  it('makes each session folder the first level when there are several, and folds what is closed', () => {
    const rows = treeRows([file('a.ts'), file('b.ts', { root: 'notes' })], new Set(['root:notes']), new Map([['notes', '笔记']]))
    expect(names(rows)).toEqual(['default', ' a.ts', '笔记'])
  })

  it('opens the tree only from 6 files and when the diff keeps 560px', () => {
    expect(treeOpensAlone(8, 660)).toBe(false)
    expect(treeOpensAlone(8, 860)).toBe(true)
    expect(treeOpensAlone(5, 860)).toBe(false)
  })

  it('turns side by side at 760px, and keeps the choice otherwise', () => {
    expect(layoutFor('auto', 759)).toBe('unified')
    expect(layoutFor('auto', 760)).toBe('split')
    expect(layoutFor('stacked', 2000)).toBe('unified')
    expect(layoutFor('split', 300)).toBe('split')
  })

  it('cuts a path at whole folders, never inside a word', () => {
    expect(dropLeading('apps/desktop/assets/dmg.tiff', 0)).toBe('apps/desktop/assets/dmg.tiff')
    expect(dropLeading('apps/desktop/assets/dmg.tiff', 2)).toBe('…/assets/dmg.tiff')
    expect(dropLeading('apps/dmg.tiff', 9)).toBe('…/dmg.tiff')
    expect(fitPath('apps/desktop/assets/dmg.tiff', 1000, 7)).toBe('apps/desktop/assets/dmg.tiff')
    expect(fitPath('apps/desktop/assets/dmg.tiff', 120, 7)).toBe('…/assets/dmg.tiff')
    expect(fitPath('apps/desktop/assets/dmg.tiff', 10, 7)).toBe('…/dmg.tiff')
    expect(fitPath('文档/说明书.md', 50, 7)).toBe('…/说明书.md')
  })

  it('says who changed a file once, and why content is absent first', () => {
    expect(fileNote(file('a'))).toBeUndefined()
    expect(fileNote(file('a', { byCommand: true }))?.text).toBe('由命令修改')
    expect(fileNote(file('a', { byUser: true }))).toEqual({ text: '两轮之间改动', title: '在两轮之间改动的：可能是你，也可能是别的程序' })
    expect(fileNote(file('a', { byUser: true, byPerson: true }))).toEqual({ text: '你的修改', title: '你在 Latch 里编辑并保存的内容' })
    expect(fileNote(file('a', { secret: true, byCommand: true }))).toEqual({ text: '可能含密钥，只列路径', title: '由命令修改' })
    expect(fileNote(file('a', { notRetained: true }))?.text).toBe('内容没有留存')
    expect(fileNote(file('a', { large: true }))?.text).toBe('超过 1 MB，打开文件查看')
    expect(fileNote(file('a', { binary: true }))?.text).toBe('二进制文件')
    expect(statusLetter(file('a', { conflicted: true }))).toBe('U')
    expect(statusLetter(file('a', { status: 'R' }))).toBe('R')
  })
})

describe('the review of a file', () => {
  const line = (kind: 'context' | 'add' | 'remove', at: number, text = `l${at}`) => ({
    kind,
    text,
    ...(kind === 'add' ? {} : { oldLine: at }),
    ...(kind === 'remove' ? {} : { newLine: at }),
  })
  it('folds what is far from a change into bands, keeping the Host’s line numbers and both texts', () => {
    const lines = [
      ...Array.from({ length: 10 }, (_, at) => line('context', at + 1)),
      line('remove', 11),
      line('add', 11, 'new'),
      ...Array.from({ length: 12 }, (_, at) => line('context', at + 12)),
    ]
    const { view, oldText, newText } = reviewOf([{ oldStart: 1, oldLines: 23, newStart: 1, newLines: 23, lines }])
    expect(view.added).toBe(1)
    expect(view.removed).toBe(1)
    expect(view.hunks).toHaveLength(1)
    expect(view.hunks[0]!.lines[0]!.newLine).toBe(8)
    expect(view.gaps.map(gap => [gap.before, gap.lines.length])).toEqual([
      [0, 7],
      [1, 9],
    ])
    expect(oldText.split('\n')[10]).toBe('l11')
    expect(newText.split('\n')[10]).toBe('new')
  })
})

describe('the warning and the receipt', () => {
  it('counts what will be written and names what will be left', () => {
    const warning = undoWarning(
      list({
        files: [file('m.ts'), file('new.ts', { status: 'A' }), file('.env', { secret: true }), file('big.tiff', { notRetained: true })],
        notCovered: ['~/x.json'],
      }),
    )
    expect(warning).toEqual({
      restore: 1,
      remove: 1,
      missed: [
        { path: '.env', why: '可能含密钥，不写也不删' },
        { path: 'big.tiff', why: '内容没有留存' },
        { path: '~/x.json', why: '在文件夹之外或被忽略' },
      ],
    })
    expect(undoWarning(list()).missed).toEqual([])
  })
  it('reads the same in the warning and the receipt', () => {
    expect(writtenWords(5, 1)).toBe('写回 5 个文件，删除 1 个新文件。')
    expect(writtenWords(0, 2)).toBe('删除 2 个新文件。')
    expect(writtenWords(0, 0)).toBe('没有需要写入的文件。')
  })
  it('lists each file left with its reason, and counts those the Host did not name', () => {
    expect(
      missedFiles(
        [
          { root: 'default', path: 'a.tiff', reason: 'not-retained' },
          { root: 'default', path: '.env', reason: 'secret' },
          { root: 'x', path: 'b', reason: 'folder-missing' },
        ],
        ['~/c'],
        300,
      ),
    ).toEqual({
      files: [
        { path: 'a.tiff', why: '内容没有留存' },
        { path: '.env', why: '可能含密钥，不写也不删' },
        { path: 'b', why: '文件夹已不在' },
        { path: '~/c', why: '在文件夹之外或被忽略' },
      ],
      more: 297,
    })
  })
})

describe('review progress and search', () => {
  it('cycles over unread files without repeatedly selecting the first one', () => {
    const all = [file('a'), file('b'), file('c')]
    const viewed = (id: string) => id === 'default\na'
    expect(nextUnviewed(all, undefined, viewed)).toBe(all[1])
    expect(nextUnviewed(all, 'default\nb', viewed)).toBe(all[2])
    expect(nextUnviewed(all, 'default\nc', viewed)).toBe(all[1])
    expect(nextUnviewed(all, undefined, () => true)).toBeUndefined()
  })
  it('searches only the matching, readable diff rows in file order and bounds results', () => {
    const a = file('src/main.ts')
    const b = file('src/test/spec.ts')
    const detail: FileChangeDetail = {
      scope: 'turn',
      file: a,
      revision: 'v1',
      hunks: [
        {
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 2,
          lines: [
            { kind: 'context', text: 'word', newLine: 1, oldLine: 1 },
            { kind: 'remove', text: 'word', oldLine: 2 },
            { kind: 'add', text: 'WORD', newLine: 2 },
          ],
        },
      ],
    }
    const rows = new Map([
      ['default\na', detail],
      ['default\nsrc/main.ts', detail],
      ['default\nsrc/test/spec.ts', { ...detail, file: b }],
    ])
    const hits = changedLineMatches([b, a], rows, 'word', false)
    expect(hits.map(hit => hit.kind)).toEqual(['remove', 'add', 'remove', 'add'])
    expect(hits[0]).toEqual({ id: 'default\nsrc/test/spec.ts', kind: 'remove', line: 2 })
    expect(changedLineMatches([file('a'), { ...b, secret: true }, a], rows, 'word', true)).toEqual([hits[3]])
    expect(
      changedLineMatches(
        Array.from({ length: 510 }, () => a),
        rows,
        'word',
        true,
      ),
    ).toHaveLength(500)
    expect(reviewedVersion(detail)).toBe('v1')
    expect(reviewedVersion({ ...detail, file: { ...a, secret: true } })).toBeUndefined()
    expect(reviewedVersion({ ...detail, revision: undefined })).toBeUndefined()
  })
  it('labels path groups as estimates and keeps hidden files out of text totals', () => {
    expect(fileGroup(file('app/src/a.ts'))).toBe('source')
    expect(fileGroup(file('app/src/a.spec.ts'))).toBe('tests')
    expect(fileGroup(file('a.generated.go'))).toBe('generated')
    expect(fileGroup(file('a.generated.go', { secret: true }))).toBe('uncounted')
    expect(fileGroup(file('README.md'))).toBe('other')
  })
})

describe('uncovered outside-folder and snapshot-ignored edits', () => {
  const summary: Pick<TaskSummary, 'id' | 'runId' | 'folders' | 'cwd'> = {
    id: 'session-1',
    runId: 'run-2',
    cwd: '/Users/me/project',
    folders: [{ id: 'default', path: '/Users/me/project' }],
  }
  const turns: TurnChanges[] = [
    { turnId: 'run-1', startedAt: '2026-12-27T16:00:00.000Z', state: 'settled', files: 0 },
    { turnId: 'run-2', startedAt: '2026-12-27T16:05:00.000Z', state: 'settled', files: 1 },
  ]
  const messages: Message[] = [
    { id: 'u1', role: 'user', text: 'turn 1', turnId: 'run-1', createdAt: '2026-12-27T16:00:00.000Z' },
    {
      id: 't1',
      role: 'tool',
      text: '',
      state: 'completed',
      tool: {
        kind: 'edit',
        diffs: [
          {
            path: '/Users/me/.gemini/antigravity-cli/brain/s1/learning_proposal.md',
            newText: 'line 1\nline 2\nline 3\n',
            previous: 'none',
          },
        ],
      },
    },
    { id: 'u2', role: 'user', text: 'turn 2', turnId: 'run-2', createdAt: '2026-12-27T16:05:00.000Z' },
    {
      id: 't2',
      role: 'tool',
      text: '',
      state: 'completed',
      tool: {
        kind: 'edit',
        diffs: [
          { path: '/Users/me/project/src/index.ts', oldText: 'const a = 1\n', newText: 'const a = 2\n', previous: 'text' },
          { path: '/Users/me/.gemini/config/GEMINI.md', oldText: 'header\n', newText: 'header\nrule 1\nrule 2\n', previous: 'text' },
          { path: 'node_modules/pkg/index.js', oldText: 'x\n', newText: 'y\n', previous: 'text' },
        ],
      },
    },
  ]

  it('surfaces recorded outside-folder diffs in a settled turn with zero snapshot changes instead of an empty state', () => {
    const emptySnapshot: ChangeList = {
      scope: 'turn',
      turnId: 'run-1',
      files: [],
      totals: { files: 0, add: 0, del: 0 },
      undo: { available: false, reason: 'no-changes' },
      redo: { available: false, reason: 'not-undone' },
      notCovered: ['/Users/me/.gemini/antigravity-cli/brain/s1/learning_proposal.md'],
    }
    const merged = mergeUncoveredChanges(emptySnapshot, turns, summary, messages)
    expect(emptyState(merged.list)).toBeUndefined()
    expect(merged.list?.totals).toEqual({ files: 1, add: 3, del: 0 })
    expect(merged.list?.files).toEqual([
      {
        root: OUTSIDE_CHANGE_ROOT,
        path: '/Users/me/.gemini/antigravity-cli/brain/s1/learning_proposal.md',
        status: 'A',
        add: 3,
        del: 0,
      },
    ])
    const only = merged.list!.files[0]!
    expect(fileNote(only)).toEqual({
      text: '在文件夹之外',
      title: '不在会话文件夹内，仅展示工具记录的改动，不能撤销',
    })
    expect(canUndoFile({ kind: 'undo' }, only)).toBe(false)
    expect(scopeAction(merged.list, turns[0], rights)).toEqual({
      kind: 'why',
      text: '不在撤销范围',
    })
    expect(turnRow(turns[0]!, new Map([['run-1', 1]]), merged.uncoveredCountByTurn.get('run-1'))).toMatchObject({
      label: '第 1 轮',
      meta: expect.stringMatching(/1 个文件$/u),
    })
    const detail = merged.uncoveredById.get(`${OUTSIDE_CHANGE_ROOT}\n${only.path}`)?.detail
    expect(detail?.hunks?.[0]?.lines.map(line => [line.kind, line.text])).toEqual([
      ['add', 'line 1'],
      ['add', 'line 2'],
      ['add', 'line 3'],
    ])
  })

  it('merges workspace and uncovered files without duplicating workspace files or inflating undo restore counts', () => {
    const mixedSnapshot: ChangeList = {
      scope: 'turn',
      turnId: 'run-2',
      files: [file('src/index.ts', { add: 1, del: 1 })],
      totals: { files: 1, add: 1, del: 1 },
      undo: { available: true },
      redo: { available: false, reason: 'not-undone' },
      notCovered: ['/Users/me/.gemini/config/GEMINI.md', 'node_modules/pkg/index.js'],
    }
    const merged = mergeUncoveredChanges(mixedSnapshot, turns, summary, messages)
    const sorted = merged.list!.files.toSorted(compareFiles)
    expect(sorted.map(item => [item.root, item.path, item.add, item.del])).toEqual([
      ['default', 'src/index.ts', 1, 1],
      [IGNORED_CHANGE_ROOT, 'node_modules/pkg/index.js', 1, 1],
      [OUTSIDE_CHANGE_ROOT, '/Users/me/.gemini/config/GEMINI.md', 2, 0],
    ])
    expect(merged.list?.totals).toEqual({ files: 3, add: 4, del: 2 })
    expect(fileNote(sorted[1]!)?.text).toBe('不在快照范围')
    expect(fileNote(sorted[2]!)?.text).toBe('在文件夹之外')
    expect(canUndoFile({ kind: 'undo' }, sorted[0]!)).toBe(true)
    expect(canUndoFile({ kind: 'undo' }, sorted[1]!)).toBe(false)
    expect(canUndoFile({ kind: 'undo' }, sorted[2]!)).toBe(false)
    expect(undoWarning(merged.list!)).toEqual({
      restore: 1,
      remove: 0,
      missed: [
        { path: '/Users/me/.gemini/config/GEMINI.md', why: '在文件夹之外或被忽略' },
        { path: 'node_modules/pkg/index.js', why: '在文件夹之外或被忽略' },
      ],
    })
    const tree = treeRows(sorted, new Set(), new Map([['default', 'project']]))
    expect(tree.filter(row => row.kind === 'folder' && row.depth === 0).map(row => row.name)).toEqual([
      'project',
      '不在快照范围',
      '文件夹之外',
    ])
  })

  it('folds sequential whole-file edits while preserving disjoint snippet edits, secret redaction and missing-diff notices', () => {
    expect(
      foldUncoveredDiffs([
        { path: '/tmp/a.md', previous: 'none', newText: 'one\n' },
        { path: '/tmp/a.md', oldText: 'one\n', newText: 'one\ntwo\n', previous: 'text' },
      ]),
    ).toEqual([{ path: '/tmp/a.md', previous: 'none', newText: 'one\ntwo\n' }])

    const disjoint = foldUncoveredDiffs([
      { path: '/tmp/b.md', oldText: 'alpha\n', newText: 'ALPHA\n', previous: 'text' },
      { path: '/tmp/b.md', oldText: 'omega\n', newText: 'OMEGA\n', previous: 'text' },
    ])
    expect(disjoint).toHaveLength(2)

    const secretAndMissing = mergeUncoveredChanges(
      {
        scope: 'turn',
        turnId: 'older-run',
        files: [],
        totals: { files: 0, add: 0, del: 0 },
        undo: { available: false, reason: 'no-changes' },
        notCovered: ['/Users/me/.ssh/id_ed25519', '/Users/me/notes/unpaged.md'],
      },
      [{ turnId: 'older-run', startedAt: '2026-12-27T15:00:00.000Z', state: 'settled', files: 0 }],
      summary,
      messages,
    )
    expect(secretAndMissing.needsOlderTurns).toBe(true)
    expect(secretAndMissing.list?.files).toEqual([
      { root: OUTSIDE_CHANGE_ROOT, path: '/Users/me/.ssh/id_ed25519', status: 'M', secret: true },
      { root: OUTSIDE_CHANGE_ROOT, path: '/Users/me/notes/unpaged.md', status: 'M' },
    ])
    expect(fileNote(secretAndMissing.list!.files[0]!)).toEqual({
      text: '可能含密钥，只列路径',
      title: '在文件夹之外',
    })
    expect(secretAndMissing.uncoveredById.get(`${OUTSIDE_CHANGE_ROOT}\n/Users/me/notes/unpaged.md`)?.missingDiff).toBe(true)
  })

  it('keeps outside files sharing a basename with workspace files, expands ~/ against inferred home, and preserves message slice identity while streaming', () => {
    const namesakeMessages: Message[] = [
      { id: 'u1', role: 'user', text: 'edit both readmes', turnId: 'run-readme', createdAt: '2026-12-27T16:20:00.000Z' },
      {
        id: 't1',
        role: 'tool',
        text: '',
        state: 'completed',
        tool: {
          kind: 'edit',
          diffs: [
            { path: '~/project/README.md', oldText: 'old\n', newText: 'new\n', previous: 'text' },
            { path: '/tmp/outside/README.md', previous: 'none', newText: 'outside readme\n' },
          ],
        },
      },
    ]
    const sessionList: ChangeList = {
      scope: 'session',
      files: [file('README.md', { add: 1, del: 1 })],
      totals: { files: 1, add: 1, del: 1 },
    }
    const mergedSession = mergeUncoveredChanges(
      sessionList,
      [{ turnId: 'run-readme', startedAt: '2026-12-27T16:20:00.100Z', state: 'settled', files: 1 }],
      summary,
      namesakeMessages,
    )
    expect(mergedSession.list?.files.map(item => [item.root, item.path])).toEqual([
      ['default', 'README.md'],
      [OUTSIDE_CHANGE_ROOT, '/tmp/outside/README.md'],
    ])

    const rootTree = treeRows(
      [
        { root: OUTSIDE_CHANGE_ROOT, path: '/root.md', status: 'M' },
        { root: OUTSIDE_CHANGE_ROOT, path: '/etc/hosts.txt', status: 'M' },
      ],
      new Set(),
    )
    expect(rootTree.filter(row => row.kind === 'folder').map(row => row.name)).toEqual(['/', '/etc'])

    const initialSlice = filterEditTurnMessages(namesakeMessages)
    const afterStreamingText = filterEditTurnMessages(
      [
        ...namesakeMessages,
        { id: 'a1', role: 'assistant', text: 'streaming chunk 1...' },
        { id: 't-read', role: 'tool', text: '', state: 'completed', tool: { kind: 'read', title: 'Read package.json' } },
      ],
      initialSlice,
    )
    expect(afterStreamingText).toBe(initialSlice)
  })
})
