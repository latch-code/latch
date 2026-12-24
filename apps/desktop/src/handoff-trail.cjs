'use strict'
const { constants } = require('node:fs')
const { lstat, mkdir, open, rename, rm } = require('node:fs/promises')
const { randomUUID } = require('node:crypto')
const { join } = require('node:path')

/**
 * Where each local session or Agent chat was last handed off: one 0600 file in userData, so the source still says
 * "handed to X" after this app restarts. It holds routing facts only (which computer, which session or Agent there,
 * when). The brief never reaches the disk: it may carry what the person pasted, and the destination already has it.
 * Beside the entries it keeps marks: one per source for a request whose answer never came, which may have started
 * there. The request itself lives in memory and is gone after a restart, so the mark is what still tells the person to
 * look there before handing off again. A mark never replaces an entry: it is shown in front of it and, once the request
 * is settled or let go, the entry shows again.
 * A missing, unreadable or malformed file reads as no trail; it is a convenience, never evidence that work ran.
 */
const FILE = 'handoff-trail.json'
const MAX_BYTES = 256 * 1024
const MAX_ENTRIES = 200

const HOST_ID = /^[a-z2-7]{52}$/u
const SOURCE_KEY = /^[^\p{C}]{1,200}$/u
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u
const AGENT_ID = /^agt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)

/** At most 80 UTF-16 units, the measure the preload checks by, cut between characters and never inside one. */
function shortName(text) {
  let out = ''
  for (const character of text) {
    if (out.length + character.length > 80) break
    out += character
  }
  return out.trim()
}

/** One entry as stored and as returned; anything else in the file is dropped. */
function cleanEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (!matches(SOURCE_KEY, value.sourceKey) || !matches(HOST_ID, value.hostId) || !matches(ISO_TIME, value.at)) return undefined
  if (value.mode !== 'code' && value.mode !== 'agent') return undefined
  const hostName = typeof value.hostName === 'string' ? shortName(value.hostName.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim()) : ''
  const sessionId = value.mode === 'code' && matches(SESSION_ID, value.sessionId) ? value.sessionId : undefined
  const agentId = value.mode === 'agent' && matches(AGENT_ID, value.agentId) ? value.agentId : undefined
  // Without the session or Agent there is nothing to open, and the trail would only repeat the computer's name.
  if (value.mode === 'agent' && !agentId) return undefined
  return {
    sourceKey: value.sourceKey,
    hostId: value.hostId,
    hostName: hostName || value.hostId,
    mode: value.mode,
    ...(sessionId ? { sessionId } : {}),
    ...(agentId ? { agentId } : {}),
    at: value.at,
  }
}
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
/** One unconfirmed request as stored: where it was sent and which request it was, never what it said. */
function cleanMark(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (!matches(SOURCE_KEY, value.sourceKey) || !matches(HOST_ID, value.hostId) || !matches(ISO_TIME, value.at)) return undefined
  if (!matches(REQUEST_ID, value.requestId)) return undefined
  if (value.mode !== 'code' && value.mode !== 'agent') return undefined
  const hostName = typeof value.hostName === 'string' ? shortName(value.hostName.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim()) : ''
  const agentId = value.mode === 'agent' && matches(AGENT_ID, value.agentId) ? value.agentId : undefined
  return {
    sourceKey: value.sourceKey,
    hostId: value.hostId,
    hostName: hostName || value.hostId,
    mode: value.mode,
    ...(agentId ? { agentId } : {}),
    requestId: value.requestId,
    at: value.at,
  }
}
/** What a page is given for a marked source: the destination, and that nothing confirmed it. */
function markView({ requestId: _requestId, ...mark }) {
  return { ...mark, unconfirmed: true }
}

/**
 * `writable: false` when the file may hold something this process must not replace: a newer version's records, or
 * a file that exists but could not be read just now. The trail then lives in memory until the next start.
 */
async function readTrail(directory) {
  let fd
  const none = { entries: [], marks: [], writable: true }
  try {
    const path = join(directory, FILE),
      before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_BYTES) return none
    fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const info = await fd.stat()
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size) return none
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const part = await fd.read(bytes, offset, bytes.length - offset, offset)
      if (!part.bytesRead) break
      offset += part.bytesRead
    }
    if (offset > info.size) return none
    const parsed = JSON.parse(bytes.subarray(0, offset).toString('utf8'))
    if (parsed && Number.isSafeInteger(parsed.version) && parsed.version > 1) return { entries: [], marks: [], writable: false }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return none
    const seen = new Set()
    const entries = []
    for (const raw of parsed.entries.slice(-MAX_ENTRIES)) {
      const entry = cleanEntry(raw)
      if (!entry || seen.has(entry.sourceKey)) continue
      seen.add(entry.sourceKey)
      entries.push(entry)
    }
    const marked = new Set()
    const marks = []
    for (const raw of Array.isArray(parsed.unconfirmed) ? parsed.unconfirmed.slice(-MAX_ENTRIES) : []) {
      const mark = cleanMark(raw)
      if (!mark || marked.has(mark.sourceKey)) continue
      marked.add(mark.sourceKey)
      marks.push(mark)
    }
    return { entries, marks, writable: true }
  } catch (error) {
    // No file yet and a file that is not JSON are both an empty trail; an I/O or permission error is not.
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    return error instanceof SyntaxError || code === 'ENOENT' ? none : { entries: [], marks: [], writable: false }
  } finally {
    await fd?.close()
  }
}

async function writeTrail(directory, entries, marks) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, '.handoff-trail-' + randomUUID()),
    path = join(directory, FILE)
  let fd
  try {
    fd = await open(temporary, 'wx', 0o600)
    await fd.writeFile(JSON.stringify({ version: 1, entries, ...(marks.length > 0 ? { unconfirmed: marks } : {}) }) + '\n')
    await fd.sync()
    await fd.close()
    fd = undefined
    await rename(temporary, path)
  } finally {
    await fd?.close()
    await rm(temporary, { force: true })
  }
}

/**
 * The trail in memory, read once and written behind every change. Reads answer from memory, so a slow or failed write
 * never holds a page; a failed write is retried by the next change and otherwise costs only the entry after a restart.
 */
function createHandoffTrail({ directory, now = () => new Date() }) {
  /** Oldest first, so the cap drops what was handed off longest ago. */
  let entries
  /** At most one per source: a newer unanswered request replaces the older one's. */
  let marks
  let writable = true
  let loading
  let writes = Promise.resolve()
  const load = () => {
    loading ??= readTrail(directory).then(read => {
      entries = read.entries
      marks = read.marks
      writable = read.writable
    })
    return loading
  }
  const persist = () => {
    if (!writable) return writes
    const snapshot = entries.slice()
    const marked = marks.slice()
    writes = writes.then(
      () => writeTrail(directory, snapshot, marked),
      () => writeTrail(directory, snapshot, marked),
    )
    // The caller already has its answer; a failed write is not its error.
    writes.catch(() => {})
    return writes
  }
  return {
    async get(sourceKey) {
      if (!matches(SOURCE_KEY, sourceKey)) return undefined
      await load()
      const mark = marks.find(item => item.sourceKey === sourceKey)
      if (mark) return markView(mark)
      const found = entries.find(entry => entry.sourceKey === sourceKey)
      return found ? { ...found } : undefined
    },
    /** The unanswered request of this source as stored, with its request id: for asking the destination about it. */
    async markOf(sourceKey) {
      if (!matches(SOURCE_KEY, sourceKey)) return undefined
      await load()
      const mark = marks.find(item => item.sourceKey === sourceKey)
      return mark ? { ...mark } : undefined
    },
    /** A request that left and got no answer. The entry of an earlier, confirmed handoff of this source is kept. */
    async mark(input) {
      const mark = cleanMark({
        ...input,
        at: now()
          .toISOString()
          .replace(/\.\d+Z$/u, 'Z'),
      })
      if (!mark) return undefined
      await load()
      marks = marks.filter(item => item.sourceKey !== mark.sourceKey)
      marks.push(mark)
      if (marks.length > MAX_ENTRIES) marks = marks.slice(-MAX_ENTRIES)
      void persist()
      return markView(mark)
    },
    /** That request was settled or let go. Another request's mark on the same source is not this one's to remove. */
    async unmark(sourceKey, requestId) {
      if (!matches(SOURCE_KEY, sourceKey)) return false
      await load()
      const next = marks.filter(item => item.sourceKey !== sourceKey || item.requestId !== requestId)
      if (next.length === marks.length) return false
      marks = next
      void persist()
      return true
    },
    /** `at` is when it was handed off, for a handoff confirmed later than it was sent; now when left out. */
    async put(input) {
      const entry = cleanEntry({
        ...input,
        at: matches(ISO_TIME, input?.at)
          ? input.at
          : now()
              .toISOString()
              .replace(/\.\d+Z$/u, 'Z'),
      })
      if (!entry) return undefined
      await load()
      entries = entries.filter(item => item.sourceKey !== entry.sourceKey)
      // The source was handed off and confirmed after the unanswered request: this is where it went.
      marks = marks.filter(item => item.sourceKey !== entry.sourceKey)
      entries.push(entry)
      if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES)
      void persist()
      return { ...entry }
    },
    async remove(sourceKey) {
      if (!matches(SOURCE_KEY, sourceKey)) return false
      await load()
      const next = entries.filter(item => item.sourceKey !== sourceKey)
      const kept = marks.filter(item => item.sourceKey !== sourceKey)
      if (next.length === entries.length && kept.length === marks.length) return false
      entries = next
      marks = kept
      void persist()
      return true
    },
    /** A computer this Mac forgot: its ID, name and session IDs go with it. */
    async removeHost(hostId) {
      if (!matches(HOST_ID, hostId)) return 0
      await load()
      const next = entries.filter(item => item.hostId !== hostId)
      const kept = marks.filter(item => item.hostId !== hostId)
      const removed = entries.length - next.length + (marks.length - kept.length)
      if (removed === 0) return 0
      entries = next
      marks = kept
      void persist()
      return removed
    },
    /** Tests wait for the file; nothing else needs to. */
    settled: () => writes.catch(() => {}),
  }
}

module.exports = { createHandoffTrail }
