import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sessionLogName, sessionLogs, type LogCommit, type LogRecord, type SessionLogs } from '@latch-code/core/node-kit'
import { CrashDisk, type DiskStep } from './helpers/crash-disk.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'latch-session-log-'))
  roots.push(root)
  return root
}

const ID = 'session-one'
const PREFIX = '.test-'

/** What a session holds, and what the tests compare. */
interface Content {
  head: Record<string, string>
  body: Record<string, string>
  rows: number
}

const all = ({ head, body, rows }: Content): LogCommit => ({ head: Object.entries(head), body: Object.entries(body), rows })

function logsOf(root: string, disk?: CrashDisk, kept?: (path: string) => void): SessionLogs {
  return sessionLogs({
    directory: join(root, 'store'),
    legacyFile: join(root, 'legacy.json'),
    emptyHeader: '{"header":0}',
    prefix: PREFIX,
    ...(disk ? { fs: disk.fs } : {}),
    ...(kept ? { kept } : {}),
  })
}

interface Opened {
  header: unknown
  sessions: Record<string, Content>
  held: string[]
  unlisted: string[]
}

/** Opens the store and reads every body, as the store of a driver does. An old session's state is its `Content`. */
async function open(logs: SessionLogs): Promise<Opened> {
  const sessions: Record<string, Content> = {}
  const loaded = await logs.open<unknown, LogRecord>({
    header: state => state,
    session: (_id, record) => record,
    legacy: text => {
      const { header, sessions: states } = JSON.parse(text) as { header: unknown; sessions: Record<string, Content> }
      return { header: JSON.stringify(header), sessions: Object.entries(states).map(([id, state]) => [id, all(state)] as const) }
    },
    verify: async opened => {
      for (const [id, record] of opened.sessions) {
        if ('old' in record) {
          sessions[id] = record.old as Content
          continue
        }
        const body: Record<string, string> = {}
        if (await logs.body(id, (key, text) => void (body[key] = text)))
          sessions[id] = { ...record, head: Object.fromEntries(record.head), body }
      }
      return { removed: [] }
    },
  })
  return { header: loaded.header, sessions, held: loaded.held.map(({ id }) => id), unlisted: loaded.unlisted }
}

async function read(root: string): Promise<Opened> {
  const logs = logsOf(root, new CrashDisk(root))
  try {
    return await open(logs)
  } finally {
    await logs.close()
  }
}

/** A store on `root` with these sessions. */
async function create(root: string, sessions: Record<string, Content>, disk?: CrashDisk): Promise<SessionLogs> {
  const logs = logsOf(root, disk)
  await open(logs)
  for (const [id, content] of Object.entries(sessions)) await logs.commit(id, all(content))
  await logs.index(Object.keys(sessions), '{"header":1}')
  return logs
}

const logPath = (root: string, id = ID) => join(root, 'store', 'sessions', sessionLogName(id))

/** mulberry32. */
function random(seed: number): (below: number) => number {
  let state = seed
  return below => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below)
  }
}

const ODD = ['plain', 'a\u0000b', '\ud800 alone', 'line\u2028break\nand\r', '旧😀新🍵', '"],["c",{"n":1}]', '']

/** A random change, as a commit and applied to a copy of `content`. */
function change(content: Content, pick: (below: number) => number, longest = 40): { next: Content; commit: LogCommit } {
  const next = structuredClone(content)
  const head: Array<[string, string | undefined]> = []
  const body: Array<[string, string | undefined]> = []
  for (let n = pick(4) + 1; n > 0; n--) {
    const text = JSON.stringify({ text: ODD[pick(ODD.length)]!.repeat(pick(longest)), n: pick(1000) })
    const isHead = pick(4) === 0
    const key = isHead ? `head.${pick(5)}` : `${pick(12)}${pick(3) ? '' : `/${pick(4)}`}`
    const records = isHead ? next.head : next.body
    const changes = isHead ? head : body
    if (pick(5) === 0) {
      delete records[key]
      changes.push([key, undefined])
    } else {
      records[key] = text
      changes.push([key, text])
    }
  }
  next.rows = content.rows + 1
  return { next, commit: { head, body, rows: next.rows } }
}

describe('a session kept as a log', () => {
  it('gives a second reader exactly the acknowledged state after every commit, whatever is changed, cleaned or reopened', async () => {
    const run = async (seed: number): Promise<void> => {
      const root = await directory()
      const disk = new CrashDisk(root)
      const pick = random(seed)
      let content: Content = { head: { 'head.0': '0' }, body: {}, rows: 0 }
      let logs = await create(root, { [ID]: content }, disk)
      for (let n = 0; n < 120; n++) {
        const { next, commit } = change(content, pick)
        await logs.commit(ID, commit)
        content = next
        if (pick(10) === 0) await logs.clean(ID)
        if (pick(10) === 0) {
          await logs.close()
          logs = logsOf(root, disk)
          await open(logs)
        }
        expect((await read(root)).sessions[ID], `seed ${seed}, commit ${n}`).toEqual(content)
        const now: Record<string, string> = {}
        expect(logs.bodyNow(ID, (key, text) => void (now[key] = text))).toBe(true)
        expect(now).toEqual(content.body)
        // Every other record, chosen by what the first look at it said.
        const picked: Record<string, string> = {}
        const even = (length: number) => length % 2 === 0
        const choose = (seen: ReadonlyMap<string, number>) => [...seen].flatMap(([key, length]) => (even(length) ? [key] : []))
        const look = (_key: string, json: Buffer) => json.length
        expect(await logs.pick(ID, look, choose, (key, text) => void (picked[key] = text))).toBe(true)
        expect(picked).toEqual(Object.fromEntries(Object.entries(content.body).filter(([, text]) => even(Buffer.byteLength(text)))))
      }
      const cleaned = logs.sizes().get(ID)!
      await logs.clean(ID)
      const lines = (await readFile(logPath(root), 'utf8')).split('\n').filter(line => !line.startsWith('["c",'))
      expect(Buffer.byteLength(lines.join('\n'))).toBe(cleaned)
      await logs.close()
      expect(disk.handles).toBe(0)
    }
    await Promise.all([1, 2, 3].map(run))
  })

  it('opens to the last whole commit wherever the file is cut, and with zeros or noise after the cut', async () => {
    const root = await directory()
    const pick = random(7)
    const states: Content[] = [{ head: { 'head.0': '"first"' }, body: { 0: '"row"' }, rows: 1 }]
    const logs = await create(root, { [ID]: states[0]! })
    const ends = [(await stat(logPath(root))).size]
    for (let n = 0; n < 2; n++) {
      const { next, commit } = change(states.at(-1)!, pick, 4)
      await logs.commit(ID, commit)
      states.push(next)
      ends.push((await stat(logPath(root))).size)
    }
    await logs.close()
    const whole = await readFile(logPath(root))
    for (let cut = ends[1]!; cut <= ends[2]!; cut++) {
      const rest = whole.length - cut
      const after = [Buffer.alloc(0), Buffer.alloc(rest), Buffer.from(Array.from({ length: rest }, () => pick(256)))][cut % 3]!
      await writeFile(logPath(root), Buffer.concat([whole.subarray(0, cut), after]))
      expect((await read(root)).sessions[ID], `cut at ${cut}`).toEqual(states[cut === ends[2] ? 2 : 1])
    }
  })

  it('goes on after a cut commit, whose rest is gone once something is written', async () => {
    const root = await directory()
    const logs = await create(root, { [ID]: { head: { a: '1' }, body: { 0: '"zero"' }, rows: 1 } })
    await logs.close()
    const before = await readFile(logPath(root))
    await writeFile(logPath(root), Buffer.concat([before, Buffer.from('["b","1","half a r')]))
    const again = logsOf(root)
    await open(again)
    expect((await stat(logPath(root))).size).toBeGreaterThan(before.length)
    await again.commit(ID, { head: [], body: [['1', '"one"']], rows: 2 })
    await again.close()
    expect(await readFile(logPath(root), 'utf8')).not.toContain('half a r')
    expect((await read(root)).sessions[ID]).toEqual({ head: { a: '1' }, body: { 0: '"zero"', 1: '"one"' }, rows: 2 })
    expect(await readdir(join(root, 'store'))).not.toContain('unlisted')
  })

  // The row holds the letters a commit line begins with; the damage is one digit or letter, in the row or in the line itself.
  it.each([
    ['row', '"damaged"', '"dXmaged"'],
    ['commit line', '{"n":1,', '{"n":3,'],
  ])('keeps a cut end that holds a commit with a damaged %s in unlisted/, under a name nothing there has', async (_, was, is) => {
    const root = await directory()
    const logs = await create(root, { [ID]: { head: { a: '1' }, body: {}, rows: 0 } })
    const good = (await stat(logPath(root))).size
    await logs.commit(ID, { head: [], body: [['0', '[["c","d"],"damaged"]']], rows: 1 })
    await logs.close()
    const bytes = await readFile(logPath(root))
    bytes.write(is, bytes.lastIndexOf(was))
    await writeFile(logPath(root), bytes)
    await mkdir(join(root, 'store', 'unlisted'))
    await writeFile(join(root, 'store', 'unlisted', sessionLogName(ID)), 'an earlier one')

    const kept: string[] = []
    const again = logsOf(root, undefined, path => void kept.push(path))
    expect((await open(again)).sessions[ID]).toEqual({ head: { a: '1' }, body: {}, rows: 0 })
    expect(await readFile(logPath(root))).toEqual(bytes)
    await again.commit(ID, { head: [], body: [['0', '"new"']], rows: 1 })
    await again.close()
    expect(kept).toEqual([join(root, 'store', 'unlisted', `${sessionLogName(ID)}.2`)])
    expect(await readFile(kept[0]!)).toEqual(bytes.subarray(good))
    expect((await read(root)).sessions[ID]!.body).toEqual({ 0: '"new"' })
  })

  it('holds back a log with a damaged commit in the middle, one of another session and one behind a symbolic link, and leaves them as they are', async () => {
    const root = await directory()
    const content: Content = { head: { a: '1' }, body: { 0: '"row"' }, rows: 1 }
    const logs = await create(root, { [ID]: content, 'session-two': content, 'session-six': content })
    await logs.commit(ID, { head: [], body: [['1', '"later"']], rows: 2 })
    await logs.close()
    const damaged = await readFile(logPath(root))
    damaged[damaged.indexOf('"row"') + 1] = 0x58
    await writeFile(logPath(root), damaged)
    await cp(logPath(root, 'session-six'), logPath(root, 'session-two'))
    await cp(logPath(root, 'session-six'), join(root, 'elsewhere.jsonl'))
    await rm(logPath(root, 'session-six'))
    await symlink(join(root, 'elsewhere.jsonl'), logPath(root, 'session-six'))

    const again = logsOf(root)
    const opened = await open(again)
    expect(opened.sessions).toEqual({})
    expect(opened.held).toEqual([ID, 'session-two', 'session-six'])
    await expect(again.commit(ID, { head: [], body: [], rows: 9 })).rejects.toThrow('held')
    // The index goes on naming them, and nothing touches their files.
    await again.commit('session-new', all(content))
    await again.index(['session-new'])
    await again.close()
    expect(await readFile(logPath(root))).toEqual(damaged)
    expect((await read(root)).held).toEqual([ID, 'session-two', 'session-six'])
  })

  it('holds back what is damaged and nothing else: a file that cannot be read now is read again', async () => {
    const root = await directory()
    const content = { head: { a: '1' }, body: { 0: '"zero"' }, rows: 1 }
    await (await create(root, { [ID]: content })).close()
    const disk = new CrashDisk(root)
    const { open: openFile } = disk.fs
    let full = false
    disk.fs.open = (...file) =>
      full ? Promise.reject(Object.assign(new Error('too many open files'), { code: 'EMFILE' })) : openFile(...file)
    const logs = logsOf(root, disk)
    await open(logs)
    const body = () => logs.body(ID, () => {})
    full = true
    await expect(body()).rejects.toThrow('too many open files')
    expect([...logs.held()]).toEqual([])
    full = false
    expect(await body()).toBe(true)
    await writeFile(logPath(root), (await readFile(logPath(root), 'utf8')).replace('zero', 'z3ro'))
    expect(logs.bodyNow(ID, () => {})).toBe(false)
    expect(await body()).toBe(false)
    expect([...logs.held().keys()]).toEqual([ID])
    await logs.close()
    expect(disk.handles).toBe(0)
  })

  it('reads a session at once at every step of its cleaning', async () => {
    const root = await directory()
    const body = Object.fromEntries(Array.from({ length: 50 }, (_, key) => [key, JSON.stringify(`row ${key}`)]))
    await (await create(root, { [ID]: { head: { a: '1' }, body, rows: 50 } })).close()
    const disk = new CrashDisk(root)
    const reads: string[] = []
    const readNow = (when: string) => {
      const now: Record<string, string> = {}
      expect(
        logs.bodyNow(ID, (key, text) => void (now[key] = text)),
        when,
      ).toBe(true)
      expect(now, when).toEqual(body)
      reads.push(when)
    }
    const { rename } = disk.fs
    let cleaning = false
    disk.fs.rename = async (from, to) => {
      await rename(from, to)
      if (cleaning) readNow('renamed')
    }
    const logs = logsOf(root, disk)
    await open(logs)
    for (const key of Object.keys(body)) await logs.commit(ID, { head: [], body: [[key, body[key]!]], rows: 50 })
    cleaning = true
    disk.fault = readNow
    await logs.clean(ID)
    cleaning = false
    disk.fault = () => {}
    expect(new Set(reads)).toEqual(new Set(['create', 'write', 'sync', 'rename', 'renamed', 'sync-directory']))
    await logs.close()
  })

  it('gives back text with NUL, lone surrogates and U+2028, and a row of several megabytes, byte for byte', async () => {
    const root = await directory()
    const body = Object.fromEntries([...ODD, `${'旧😀'.repeat(700_000)}end`].map((text, n) => [String(n), JSON.stringify({ text })]))
    const logs = await create(root, { [ID]: { head: { a: JSON.stringify(ODD) }, body: { 0: '0' }, rows: 1 } })
    await logs.commit(ID, { head: [], body: Object.entries(body), rows: 8 })
    await logs.clean(ID)
    await logs.close()
    expect((await read(root)).sessions[ID]).toEqual({ head: { a: JSON.stringify(ODD) }, body, rows: 8 })

    // A file made of several commits opens to its last or not at all.
    const whole = await readFile(logPath(root))
    expect(whole.toString('utf8').split('\n["c",').length).toBeGreaterThan(2)
    await writeFile(logPath(root), whole.subarray(0, -1))
    expect((await read(root)).held).toEqual([ID])
  })

  it('creates files only the owner reads, and refuses a record that is not one line', async () => {
    const root = await directory()
    const logs = await create(root, { [ID]: { head: {}, body: {}, rows: 0 } })
    expect((await stat(logPath(root))).mode & 0o777).toBe(0o600)
    await expect(logs.commit(ID, { head: [], body: [['0', '{\n}']], rows: 1 })).rejects.toThrow('one line')
    await expect(logs.commit(ID, { head: [], body: [['a"b', '1']], rows: 1 })).rejects.toThrow('invalid key')
    await logs.commit(ID, { head: [], body: [['0', '1']], rows: 1 })
    await logs.close()
    expect((await read(root)).sessions[ID]!.body).toEqual({ 0: '1' })
  })
})

describe('what a log costs', () => {
  const rows = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, n) => [String(n), JSON.stringify({ text: `row ${n}` })]))

  it('appends one row for the same bytes in a session of ten rows and of ten thousand', async () => {
    const root = await directory()
    const disk = new CrashDisk(root)
    const logs = await create(
      root,
      { 'session-small': { head: {}, body: rows(10), rows: 10 }, 'session-large': { head: {}, body: rows(10_000), rows: 10_000 } },
      disk,
    )
    const bytes = new Map<string, number>()
    for (const id of ['session-small', 'session-large']) {
      disk.written = 0
      expect(await logs.commit(id, { head: [], body: [['5', '"changed"']], rows: 10 })).toBe(disk.written)
      bytes.set(id, disk.written)
    }
    await logs.close()
    // Only the numbers in its last line are longer.
    expect(bytes.get('session-large')! - bytes.get('session-small')!).toBeLessThan(16)
  })

  it('grows each commit by about a hundred bytes for every receipt a session has', async () => {
    const root = await directory()
    const receipt = (n: number) => [`receipt/${String(n).padStart(64, '0')}`, '{}'] as const
    const logs = await create(root, { [ID]: { head: Object.fromEntries([receipt(0)]), body: {}, rows: 0 } })
    const one = await logs.commit(ID, { head: [], body: [['0', '1']], rows: 1 })
    await logs.commit(ID, { head: Array.from({ length: 100 }, (_, n) => receipt(n + 1)), body: [], rows: 1 })
    const many = await logs.commit(ID, { head: [], body: [['0', '1']], rows: 1 })
    await logs.close()
    expect((many - one) / 100).toBeLessThan(100)
  })

  it('opens without reading the body, and asks for cleaning once most of the file is out of date', async () => {
    const root = await directory()
    const disk = new CrashDisk(root)
    const big = JSON.stringify('x'.repeat(300_000))
    const logs = await create(root, { [ID]: { head: { a: '1' }, body: { 0: big, 1: big }, rows: 2 } }, disk)
    expect(logs.wantsCleaning(ID)).toBeUndefined()
    for (let n = 0; n < 6; n++) await logs.commit(ID, { head: [], body: [['0', big]], rows: 2 })
    expect(logs.wantsCleaning(ID)).toBe('idle')
    await logs.close()

    disk.read = 0
    const again = logsOf(root, disk)
    const loaded = await again.open<unknown, LogRecord>({
      header: state => state,
      session: (_id, record) => record,
      legacy: () => ({ header: '{}', sessions: [] }),
      verify: () => ({ removed: [] }),
    })
    expect(loaded.sessions[0]![1]).toEqual({ head: new Map([['a', '1']]), rows: 2 })
    expect(disk.read).toBeLessThan(500_000)
    const stopped = new AbortController()
    stopped.abort()
    await again.clean(ID, stopped.signal)
    expect(again.wantsCleaning(ID)).toBe('idle')
    await again.clean(ID)
    expect(again.wantsCleaning(ID)).toBeUndefined()
    expect((await stat(logPath(root))).size - again.sizes().get(ID)!).toBeLessThan(500)
    await again.close()
  })

  it('keeps at most 32 files open', async () => {
    const root = await directory()
    const disk = new CrashDisk(root)
    const ids = Array.from({ length: 40 }, (_, n) => `session-${n}`)
    const logs = await create(root, Object.fromEntries(ids.map(id => [id, { head: {}, body: {}, rows: 0 }])), disk)
    for (const id of ids) await logs.commit(id, { head: [], body: [['0', '1']], rows: 1 })
    expect(disk.handles).toBe(32)
    await logs.commit(ids[0]!, { head: [], body: [['1', '2']], rows: 2 })
    await logs.close()
    const { sessions } = await read(root)
    expect(sessions[ids[0]!]!.body).toEqual({ 0: '1', 1: '2' })
    expect(Object.keys(sessions)).toEqual(ids)
  })
})

describe('a log on a disk that fails', () => {
  const before: Content = { head: { a: '1' }, body: { 0: '"zero"', 1: '"one"' }, rows: 2 }
  const commit: LogCommit = {
    head: [['a', '2']],
    body: [
      ['1', '"changed"'],
      ['2', '"two"'],
    ],
    rows: 3,
  }
  const after: Content = { head: { a: '2' }, body: { 0: '"zero"', 1: '"changed"', 2: '"two"' }, rows: 3 }

  it('writes on after short writes', async () => {
    const root = await directory()
    const disk = new CrashDisk(root)
    const logs = await create(root, { [ID]: before }, disk)
    disk.fault = step => (step === 'write' ? 7 : undefined)
    await logs.commit(ID, commit)
    await logs.close()
    expect((await read(root)).sessions[ID]).toEqual(after)
  })

  for (const broken of ['write', 'sync', 'truncate'] as const)
    it(`keeps the acknowledged state when a ${broken} fails, and writes everything again once it works`, async () => {
      const root = await directory()
      const disk = new CrashDisk(root)
      const logs = await create(root, { [ID]: before }, disk)
      const full = Object.assign(new Error('The disk is full'), { code: 'ENOSPC' })
      let writes = 0
      disk.fault = step => {
        if (step === broken && broken !== 'write') throw full
        // In the middle of the commit; a truncate is needed only after a write that failed.
        if (step !== 'write' || broken === 'sync') return undefined
        if (writes++ === 0) return 20
        throw full
      }
      for (let attempt = 0; attempt < 3; attempt++) await expect(logs.commit(ID, commit)).rejects.toMatchObject({ code: 'ENOSPC' })
      const lost = await directory()
      await disk.afterPowerLoss(lost)
      expect((await read(lost)).sessions[ID]).toEqual(before)
      disk.fault = () => {}
      await logs.commit(ID, commit)
      await logs.close()
      expect((await read(root)).sessions[ID]).toEqual(after)
      const text = await readFile(logPath(root), 'utf8')
      expect(text.split('"two"').length).toBe(2)
    })

  it('leaves no file behind when a new one cannot be renamed, and the log as it was', async () => {
    const root = await directory()
    const disk = new CrashDisk(root)
    const logs = await create(root, { [ID]: before }, disk)
    disk.fault = step => {
      if (step === 'rename') throw new Error('No rename')
    }
    await expect(logs.clean(ID)).rejects.toThrow('No rename')
    await expect(logs.commit('session-two', all(after))).rejects.toThrow('No rename')
    await logs.commit(ID, commit)
    disk.fault = () => {}
    expect(await readdir(join(root, 'store', 'sessions'))).toEqual([sessionLogName(ID)])
    await logs.commit('session-two', all(after))
    await logs.index([ID, 'session-two'])
    await logs.close()
    expect((await read(root)).sessions).toEqual({ [ID]: after, 'session-two': after })
  })

  it('stops a cleaning between two pieces, and goes on with the log as it was', async () => {
    const root = await directory()
    const disk = new CrashDisk(root)
    const big = JSON.stringify('x'.repeat(3 * 1024 * 1024))
    const logs = await create(root, { [ID]: { head: {}, body: { 0: big, 1: big, 2: big, 3: big }, rows: 4 } }, disk)
    const stop = new AbortController()
    let writes = 0
    disk.fault = step => {
      if (step === 'write' && ++writes === 1) stop.abort()
    }
    await logs.clean(ID, stop.signal)
    expect(writes).toBe(1)
    expect(await readdir(join(root, 'store', 'sessions'))).toEqual([sessionLogName(ID)])
    await logs.commit(ID, { head: [], body: [['0', '"small"']], rows: 4 })
    await logs.close()
    expect((await read(root)).sessions[ID]!.body).toEqual({ 0: '"small"', 1: big, 2: big, 3: big })
  })

  it('acknowledges nothing in a cleaned file whose rename may not last', async () => {
    const root = await directory()
    const disk = new CrashDisk(root)
    const logs = await create(root, { [ID]: before }, disk)
    disk.fault = step => {
      if (step === 'sync-directory') throw new Error('The directory does not sync')
    }
    await expect(logs.clean(ID)).rejects.toThrow('does not sync')
    await expect(logs.commit(ID, commit)).rejects.toThrow('does not sync')
    disk.fault = () => {}
    await logs.commit(ID, commit)
    await logs.close()
    const lost = await directory()
    await disk.afterPowerLoss(lost)
    expect((await read(lost)).sessions[ID]).toEqual(after)
  })
})

describe('a log after a crash between any two steps', () => {
  const one: Content = { head: { a: '1' }, body: { 0: '"zero"', 1: '"one"' }, rows: 2 }
  const two: Content = { head: { a: '2' }, body: { 0: '"other"' }, rows: 1 }

  /**
   * Runs `work` on a store made by `setup`, once for each step it takes, stopping there; then checks what the store
   * opens to, both with everything written so far and with only what was synced. `acknowledged` is what `work` was told.
   */
  async function everyStep(
    setup: (root: string) => Promise<void>,
    work: (logs: SessionLogs, acknowledge: (what: string) => void) => Promise<void>,
    check: (opened: Opened, acknowledged: readonly string[], root: string) => void | Promise<void>,
  ): Promise<DiskStep[]> {
    const template = await directory()
    await setup(template)
    const steps: DiskStep[] = []
    /** Answers whether the work got through. */
    const stopAt = async (stop: number): Promise<boolean> => {
      const root = await directory()
      await cp(template, root, { recursive: true })
      const disk = new CrashDisk(root)
      await disk.settle()
      let step = 0
      disk.fault = kind => {
        if (step++ >= stop) throw new Error('Crashed')
        if (step > steps.length) steps.push(kind)
      }
      const acknowledged: string[] = []
      const logs = logsOf(root, disk)
      const crashed = await open(logs)
        .then(() => work(logs, what => void acknowledged.push(what)))
        .then(
          () => false,
          () => true,
        )
      // A failed unlink is not an error: the run is over once no step was refused.
      const complete = !crashed && step <= stop
      await logs.close()
      const lost = await directory()
      await disk.afterPowerLoss(lost)
      for (const image of [root, lost]) await check(await read(image), acknowledged, image)
      return complete
    }
    for (let stop = 0; stop < 100; stop += 8)
      if ((await Promise.all(Array.from({ length: 8 }, (_, n) => stopAt(stop + n)))).includes(true)) return steps
    throw new Error('The work never got through')
  }

  it('creating a session: it is there whole with the index, or not at all', async () => {
    const steps = await everyStep(
      async root => (await create(root, { [ID]: one })).close(),
      async (logs, acknowledge) => {
        await logs.commit('session-two', all(two))
        await logs.index([ID, 'session-two'], '{"header":2}')
        acknowledge('created')
      },
      ({ header, sessions, held }, acknowledged) => {
        expect(held).toEqual([])
        expect(sessions[ID]).toEqual(one)
        if (sessions['session-two']) expect([sessions['session-two'], header]).toEqual([two, { header: 2 }])
        else expect([acknowledged, header]).toEqual([[], { header: 1 }])
      },
    )
    expect(steps).toEqual(['create', 'write', 'sync', 'rename', 'sync-directory', 'create', 'write', 'sync', 'rename', 'sync-directory'])
  })

  it('converting a session in the old form: its state is the old or the new one, and the old file goes last', async () => {
    const steps = await everyStep(
      async root => {
        await mkdir(join(root, 'store', 'sessions'), { recursive: true })
        await writeFile(join(root, 'store', 'index.json'), `{"layout":1,"order":["${ID}"],"state":{"header":1}}\n`)
        await writeFile(join(root, 'store', 'sessions', `${ID}.json`), `{"id":"${ID}","state":${JSON.stringify(one)}}\n`)
      },
      async (logs, acknowledge) => {
        expect(logs.old()).toEqual([ID])
        await logs.commit(ID, all(one))
        expect(logs.old()).toEqual([])
        acknowledge('converted')
      },
      async ({ header, sessions, held }, acknowledged, root) => {
        expect([held, header, sessions]).toEqual([[], { header: 1 }, { [ID]: one }])
        const files = (await readdir(join(root, 'store', 'sessions'))).filter(name => name.startsWith(ID))
        // Reading it back has removed the old file wherever the log is there.
        expect(files).toHaveLength(1)
        if (acknowledged.length) expect(files).toEqual([sessionLogName(ID)])
        if (files[0] === sessionLogName(ID))
          expect(JSON.parse(await readFile(join(root, 'store', 'index.json'), 'utf8'))).toMatchObject({ layout: 2 })
      },
    )
    expect(steps.at(-1)).toBe('unlink')
  })

  it('cleaning a log: nothing of the session changes', async () => {
    await everyStep(
      async root => {
        const logs = await create(root, { [ID]: two })
        await logs.commit(ID, { head: Object.entries(one.head), body: Object.entries(one.body), rows: 2 })
        await logs.close()
      },
      async (logs, acknowledge) => {
        await logs.clean(ID)
        acknowledge('cleaned')
      },
      async ({ sessions, held }, acknowledged, root) => {
        expect([held, sessions]).toEqual([[], { [ID]: one }])
        if (acknowledged.length) expect(await readFile(logPath(root), 'utf8')).not.toContain('"other"')
      },
    )
  })

  it('removing a session: it is gone for good once told so, file and all, and never moved aside', async () => {
    await everyStep(
      async root => (await create(root, { [ID]: one, 'session-two': two })).close(),
      async (logs, acknowledge) => {
        await logs.index([ID], '{"header":2}')
        acknowledge('removed')
      },
      async ({ sessions, held, unlisted }, acknowledged, root) => {
        expect([held, unlisted, sessions[ID]]).toEqual([[], [], one])
        if (acknowledged.length) expect(sessions).not.toHaveProperty('session-two')
        const files = await readdir(join(root, 'store', 'sessions'))
        expect(files.includes(sessionLogName('session-two'))).toBe('session-two' in sessions)
      },
    )
  })

  it('migrating the single file: it stays until every session reads back, and nothing else does afterwards', async () => {
    await everyStep(
      root => writeFile(join(root, 'legacy.json'), JSON.stringify({ header: { header: 1 }, sessions: { [ID]: one, 'session-two': two } })),
      async (_logs, acknowledge) => acknowledge('opened'),
      async ({ header, sessions, held }, _acknowledged, root) => {
        expect([held, header, sessions]).toEqual([[], { header: 1 }, { [ID]: one, 'session-two': two }])
        expect(await readdir(root)).toEqual(['store'])
      },
    )
  })
})

describe('a store with sessions in both forms', () => {
  const content: Content = { head: { a: '1' }, body: { 0: '"new"' }, rows: 1 }
  const old = `{"id":"${ID}","state":{"head":{},"body":{"0":"old"},"rows":1}}\n`

  it('takes the log as the session and removes the old file, unless the log does not check out', async () => {
    const root = await directory()
    await (await create(root, { [ID]: content })).close()
    const before = join(root, 'store', 'sessions', `${ID}.json`)
    await writeFile(before, old)
    expect((await read(root)).sessions[ID]).toEqual(content)
    await expect(stat(before)).rejects.toMatchObject({ code: 'ENOENT' })

    await writeFile(before, old)
    await writeFile(logPath(root), 'not a log\n')
    expect((await read(root)).held).toEqual([ID])
    expect(await readFile(before, 'utf8')).toBe(old)
    expect(await readFile(logPath(root), 'utf8')).toBe('not a log\n')
  })
})
