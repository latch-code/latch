// Decides whether a relative path inside a session folder is ignored by Git: only when the folder is a Git work tree,
// the path is not tracked in Git's index, and `.gitignore` rules (checked top-down from the root) ignore it.
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { readGitLayout } from '../branch-reader.ts'
import type { GitReader, TrackedListing } from '../changes/git.ts'
import { ignoreVerdict, matchBudget, readIgnoreRules, type IgnoreRules } from './gitignore.ts'
import { beginLoopWork, yieldTurn } from './loop-turn.ts'
import type { FileRoot } from './resolve.ts'

export interface RootGitIgnore {
  readonly inRepo: boolean
  /** No rule can hide it: Git tracks it, or there is no repository. Known without reading a rule. */
  keeps(relativePath: string, directory: boolean): boolean
  isIgnoredDir(relativeDir: string): Promise<boolean>
  isIgnored(relativePath: string): Promise<boolean>
}

const NONE: RootGitIgnore = {
  inRepo: false,
  keeps: () => true,
  isIgnoredDir: async () => false,
  isIgnored: async () => false,
}

function parentOf(relativePath: string): string {
  const cut = relativePath.lastIndexOf('/')
  return cut < 0 ? '' : relativePath.slice(0, cut)
}

function addAncestors(trackedDirs: Set<string>, relativePath: string): void {
  let cut = relativePath.lastIndexOf('/')
  while (cut > 0) {
    const dir = relativePath.slice(0, cut)
    if (trackedDirs.has(dir)) break
    trackedDirs.add(dir)
    cut = dir.lastIndexOf('/')
  }
}

interface TrackedSets {
  readonly tracked: ReadonlySet<string>
  readonly trackedDirs: ReadonlySet<string>
}

const EMPTY_SETS: TrackedSets = { tracked: new Set(), trackedDirs: new Set() }
const TRACKED_SETS = new WeakMap<TrackedListing, TrackedSets>()

function trackedSetsOf(listing: TrackedListing): TrackedSets {
  const cached = TRACKED_SETS.get(listing)
  if (cached) return cached
  const tracked = new Set<string>()
  const trackedDirs = new Set<string>()
  for (const path of listing.tracked) {
    tracked.add(path)
    addAncestors(trackedDirs, path)
  }
  for (const path of listing.skipped) {
    tracked.add(path)
    addAncestors(trackedDirs, path)
  }
  const built: TrackedSets = { tracked, trackedDirs }
  TRACKED_SETS.set(listing, built)
  return built
}

export async function openRootGitIgnore(
  root: FileRoot,
  options?: { git?: GitReader; entryLimit?: number; deadlineMs?: number },
): Promise<RootGitIgnore> {
  const hasGit = await lstat(join(root.path, '.git')).then(
    () => true,
    () => false,
  )
  if (!hasGit) return NONE

  let sets = EMPTY_SETS
  if (options?.git) {
    const layout = await readGitLayout(root.path).catch(() => undefined)
    // Only index membership (tracked + skip-worktree) is needed; avoid walking untracked worktree directories.
    const listing = layout ? await options.git.tracked(layout, options.entryLimit ?? 100_000).catch(() => undefined) : undefined
    if (listing) sets = trackedSetsOf(listing)
  }
  const { tracked, trackedDirs } = sets

  const budget = matchBudget(options?.deadlineMs !== undefined ? performance.now() + Math.max(50, options.deadlineMs) : undefined)
  const rulesByDir = new Map<string, Promise<IgnoreRules | undefined>>()
  const dirVerdicts = new Map<string, Promise<boolean>>()

  const checkMatch = async (rules: IgnoreRules | undefined, relativePath: string, directory: boolean): Promise<boolean> => {
    const end = beginLoopWork()
    try {
      let verdict = ignoreVerdict(rules, relativePath, directory, budget)
      if (verdict === 'undecided' && budget.cut === 'time') {
        await yieldTurn()
        verdict = ignoreVerdict(rules, relativePath, directory, budget)
      }
      return verdict !== 'kept'
    } finally {
      end()
    }
  }

  const rulesForDir = (relativeDir: string): Promise<IgnoreRules | undefined> => {
    const cached = rulesByDir.get(relativeDir)
    if (cached) return cached
    const promise = (async () => {
      const end = beginLoopWork()
      try {
        if (!relativeDir) return await readIgnoreRules(root.path, '', undefined, budget)
        const parent = await rulesForDir(parentOf(relativeDir))
        return await readIgnoreRules(join(root.path, ...relativeDir.split('/')), relativeDir, parent, budget)
      } finally {
        end()
      }
    })()
    rulesByDir.set(relativeDir, promise)
    return promise
  }

  const rawDirIgnored = (relativeDir: string): Promise<boolean> => {
    const cached = dirVerdicts.get(relativeDir)
    if (cached) return cached
    const promise = (async () => {
      const parent = parentOf(relativeDir)
      if (parent && (await rawDirIgnored(parent))) return true
      const rules = await rulesForDir(parent)
      return checkMatch(rules, relativeDir, true)
    })()
    dirVerdicts.set(relativeDir, promise)
    return promise
  }

  const keeps = (relativePath: string, directory: boolean) => !relativePath || (directory ? trackedDirs : tracked).has(relativePath)
  return {
    inRepo: true,
    keeps,
    async isIgnoredDir(relativeDir: string): Promise<boolean> {
      return !keeps(relativeDir, true) && rawDirIgnored(relativeDir)
    },
    async isIgnored(relativePath: string): Promise<boolean> {
      if (keeps(relativePath, false)) return false
      const parent = parentOf(relativePath)
      if (parent && (await rawDirIgnored(parent))) return true
      const rules = await rulesForDir(parent)
      return checkMatch(rules, relativePath, false)
    },
  }
}
