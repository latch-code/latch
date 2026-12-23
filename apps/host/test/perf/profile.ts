/**
 * CPU profiles of a measured Host for `host-process.ts`, taken inside its own process: an in-process inspector session
 * opens no port. A profile only names code that ran while it was taken.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { Session, type Profiler } from 'node:inspector'
import { findSourceMap } from 'node:module'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const INTERVAL_US = 1_000
const REPOSITORY = fileURLToPath(new URL('../../../../', import.meta.url))
/** Samples without an idle one between them for at least this long are listed as one busy run. */
const BUSY_RUN_MS = 250

interface Row {
  functionName: string
  /** `path:line`, the path relative to the repository; empty for V8's own functions. */
  url: string
  ms: number
  percent: number
}

export interface ProfileSummary {
  sampledMs: number
  idleMs: number
  gcMs: number
  /** By the time in the function itself, garbage collection and idle time left out. */
  topSelf: Row[]
  /** By the time in a function of this repository and in what it called outside it, such as `JSON.parse`: what to change. */
  topOwn: Row[]
  /** By the time in the function and all it called, only functions of this repository; one waiting for a promise is not in it. */
  topTotal: Row[]
  /**
   * The longest stretches without an idle sample, longest first, each with the innermost function of this repository that
   * was running. A stretch can be several turns of the event loop: the loop's own delays are in `loopDelay`.
   */
  busyRuns: Array<{ atMs: number; ms: number; gcMs: number; top: Row[] }>
}

interface Place {
  functionName: string
  url: string
  /** Of this repository's own source, not its tests. */
  own: boolean
}

const round = (value: number) => Math.round(value * 10) / 10

/** Where a frame is in the source: tsx puts a file's code on few lines, so the line comes from its source map. */
function placeOf({ functionName, url, lineNumber, columnNumber }: Profiler.ProfileNode['callFrame']): Place {
  const name = functionName || '(anonymous)'
  if (!url) return { functionName: name, url: '', own: false }
  const entry = findSourceMap(url)?.findEntry(lineNumber, columnNumber)
  const line = (entry && 'originalLine' in entry ? entry.originalLine : lineNumber) + 1
  const path = url.startsWith('file:') ? relative(REPOSITORY, fileURLToPath(url.split('?')[0]!)) : url
  return {
    functionName: name,
    url: `${path}:${line}`,
    own: /^(?:apps|packages)\/[^/]+\/src\//u.test(path) && !path.startsWith('packages/testkit/'),
  }
}

function summarize({ nodes, samples = [], timeDeltas = [], startTime, endTime }: Profiler.Profile): ProfileSummary {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const parents = new Map(nodes.flatMap(node => (node.children ?? []).map(child => [child, node.id] as const)))
  const places = new Map(nodes.map(node => [node.id, placeOf(node.callFrame)]))
  const keys = new Map(Array.from(places, ([id, { functionName, url }]) => [id, `${functionName}\0${url}`]))
  const byKey = new Map(Array.from(places, ([id, place]) => [keys.get(id)!, place]))
  /** The innermost function of this repository on the stack of a node. */
  const owners = new Map<number, string | undefined>()
  const ownerOf = (id: number | undefined): string | undefined => {
    if (id === undefined) return undefined
    if (!owners.has(id)) owners.set(id, places.get(id)!.own ? keys.get(id) : ownerOf(parents.get(id)))
    return owners.get(id)
  }

  const self = new Map<number, number>()
  const busyRuns: Array<{ atMs: number; ms: number; gcMs: number; owners: Map<string, number> }> = []
  let run: (typeof busyRuns)[number] | undefined
  let at = 0
  let previousOwner: string | undefined
  for (let index = 0; index < samples.length; index++) {
    const id = samples[index]!
    // `timeDeltas[i]` is the time since the sample before; a sample stands for the time until the next one.
    at += timeDeltas[index]!
    const ms = Math.max(0, timeDeltas[index + 1] ?? endTime - startTime - at) / 1000
    self.set(id, (self.get(id) ?? 0) + ms)
    const name = byId.get(id)!.callFrame.functionName
    if (name === '(idle)') {
      if (run && run.ms >= BUSY_RUN_MS) busyRuns.push(run)
      run = undefined
      previousOwner = undefined
      continue
    }
    run ??= { atMs: at / 1000, ms: 0, gcMs: 0, owners: new Map() }
    run.ms += ms
    // V8 puts a collection under the root: it is counted apart and to the function it interrupted.
    if (name === '(garbage collector)') run.gcMs += ms
    else previousOwner = ownerOf(id)
    const owner = previousOwner ?? 'outside this repository\0'
    run.owners.set(owner, (run.owners.get(owner) ?? 0) + ms)
  }
  if (run && run.ms >= BUSY_RUN_MS) busyRuns.push(run)

  const special = (name: string) =>
    nodes.reduce((sum, node) => (node.callFrame.functionName === name && !node.callFrame.url ? sum + (self.get(node.id) ?? 0) : sum), 0)
  const idleMs = special('(idle)')
  const gcMs = special('(garbage collector)')
  const sampledMs = (endTime - startTime) / 1000
  const rows = (times: ReadonlyMap<string, number>, whole: number, count: number): Row[] =>
    [...times]
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, count)
      .map(([key, ms]) => {
        const [functionName, url] = key.split('\0') as [string, string]
        return { functionName, url, ms: round(ms), percent: round((100 * ms) / whole) }
      })

  const selfByKey = new Map<string, number>()
  for (const [id, ms] of self) {
    if (['(idle)', '(garbage collector)', '(root)'].includes(places.get(id)!.functionName)) continue
    selfByKey.set(keys.get(id)!, (selfByKey.get(keys.get(id)!) ?? 0) + ms)
  }
  const ownByKey = new Map<string, number>()
  for (const [id, ms] of self) {
    const owner = ownerOf(id)
    if (owner !== undefined) ownByKey.set(owner, (ownByKey.get(owner) ?? 0) + ms)
  }
  // Each sample counts once for every function on its stack, however often it recurses.
  const totalByKey = new Map<string, number>()
  for (const [id, ms] of self) {
    const seen = new Set<string>()
    for (let node: number | undefined = id; node !== undefined; node = parents.get(node)) {
      const key = keys.get(node)!
      if (byKey.get(key)!.own) seen.add(key)
    }
    for (const key of seen) totalByKey.set(key, (totalByKey.get(key) ?? 0) + ms)
  }
  return {
    sampledMs: round(sampledMs),
    idleMs: round(idleMs),
    gcMs: round(gcMs),
    topSelf: rows(selfByKey, sampledMs, 25),
    topOwn: rows(ownByKey, sampledMs, 15),
    topTotal: rows(totalByKey, sampledMs, 10),
    busyRuns: busyRuns
      .toSorted((a, b) => b.ms - a.ms)
      .slice(0, 10)
      .map(({ atMs, ms, gcMs: collected, owners: running }) => ({
        atMs: round(atMs),
        ms: round(ms),
        gcMs: round(collected),
        top: rows(running, ms, 6),
      })),
  }
}

let session: Session | undefined

function post<T>(method: string, params?: object): Promise<T> {
  return new Promise((resolve, reject) => session!.post(method, params, (error, result) => (error ? reject(error) : resolve(result as T))))
}

export async function startProfile(): Promise<void> {
  if (!session) {
    session = new Session()
    session.connect()
    await post('Profiler.enable')
    await post('Profiler.setSamplingInterval', { interval: INTERVAL_US })
  }
  await post('Profiler.start')
}

/** Ends the profile `startProfile` began; reading it takes a while, so nothing is measured meanwhile. */
export async function stopProfile(name: string, directory?: string): Promise<ProfileSummary> {
  const { profile } = await post<{ profile: Profiler.Profile }>('Profiler.stop')
  if (directory) {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, `${name}.cpuprofile`), JSON.stringify(profile))
  }
  return summarize(profile)
}
