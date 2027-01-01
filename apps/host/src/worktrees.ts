import { createHash, type Hash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { AppError, type ProjectFolder } from '@latch-code/sdk'
import {
  escapeSecurityText,
  type WorktreeBase,
  type WorktreeBranchChoice,
  type WorktreeCleanupTier,
  type WorktreeFolderBase,
  type WorktreeInventory,
  type WorktreeStart,
} from '@latch-code/protocol'
import { redactSecrets, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import { z } from 'zod'
import { readGitLayout, type GitLayout } from './branch-reader.ts'
import { FOLDER_ID } from './config.ts'
import { GitError, GitReader, findGit } from './changes/git.ts'
import { commonDirOf as gitCommonDir } from './changes/git-status.ts'
import { signature, FsThrottle } from './changes/walk.ts'
import { isSecretLookingPath } from './files/ignore.ts'
import { codeOf } from './http-util.ts'
import { canonicalPath, isInsidePath, PROJECT_FOLDER_LIMIT } from './paths.ts'
import { sessionFolderName } from './session-folders.ts'

/**
 * Git worktrees the Host makes for sessions: `<root>/<repository>-<8 hex>/<yyyymmdd>-<4 hex>` on a new branch
 * `latch/<yyyymmdd>-<4 hex>` from the source folder's HEAD or another local branch or commit, or on an existing local
 * branch checked out there; or an earlier one of the same project reused. Making one runs nothing the repository names: every Git
 * process gets a rebuilt environment with hooks, fsmonitor, attribute files and transports off and LFS smudging
 * skipped; the worktree is added without a checkout, every filter driver its configuration then names is emptied, and
 * only then does `reset --hard` write the files. Configuration Latch cannot reason about is refused instead. A marker
 * in the worktree's own Git metadata says which start request, then which session, it belongs to; only a marked
 * worktree under the root is ever treated as Latch's. A worktree shares ports, processes and local permissions with
 * the rest of the machine: it separates files only.
 */

export const WORKTREE_NAME = /^\d{8}-[0-9a-f]{4}$/u
export const WORKTREE_BRANCH = /^latch\/\d{8}-[0-9a-f]{4}$/u
const BUCKET_NAME = /^[A-Za-z0-9._-]{1,64}-[0-9a-f]{8}$/u
const SLOT_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/u
const BUNDLES_DIR = 'bundles'
const MARKER_FILE = 'latch-session.json'
const MARKER_MAX_BYTES = 64 * 1024
const INCLUDE_FILE = '.worktreeinclude'
const INCLUDE_FILE_LIMIT = 64 * 1024
const INCLUDE_LIMIT = 10_000
const INCLUDE_RECORD_LIMIT = 512
const INCLUDE_HASH_BYTES = 16 * 1024 * 1024
const ATTEMPTS = 16
const REQUEST_LIMIT = 512
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
/**
 * A local branch name a person gives: Latch always prefixes `refs/heads/`, so it is never an option, a full ref, HEAD or
 * a name Git's own rules forbid in any ref; `check-ref-format` then has the last word.
 */
export const BRANCH_NAME = /^(?!-)(?!refs\/)(?!HEAD$)(?!@$)[^\x00-\x20\x7f~^:?*[\\]{1,200}$/u
/** An abbreviated or full commit ID a person types. */
const COMMIT_REF = /^[0-9a-f]{7,64}$/u
/** Local branches offered as start points. */
const BRANCH_LIMIT = 200
/** Long enough for a large checkout; a stopped one is rolled back. */
const CHECKOUT_TIMEOUT_MS = 10 * 60_000
/** Bound concurrent Git processes and disk pressure even for eight-folder projects. */
const CHECKOUT_BATCH = 3

/** Added to every Git process here, after the runner's own (`changes/git.ts`). */
const WRITE_CONFIG = [
  '-c',
  'core.attributesFile=',
  '-c',
  'attr.tree=',
  '-c',
  'safe.bareRepository=explicit',
  '-c',
  'submodule.recurse=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
]
const WRITE_ENV = { GIT_LFS_SKIP_SMUDGE: '1', GIT_NO_REPLACE_OBJECTS: '1' }

const markerSchema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  request: z.string().regex(/^[a-f0-9]{64}$/u),
  sessionId: z.string().min(1).max(256).optional(),
  /** Checked out an existing branch: Latch did not make it and never deletes it. */
  existingBranch: z.literal(true).optional(),
  /** A private session owned it: it stays private once that session is gone. */
  private: z.literal(true).optional(),
  /** The commit its own branch started at: a branch still within it has no commits of its own. */
  base: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)
    .optional(),
  /** Shared bundle identifier (`yyyymmdd-4hex`) when created for a multi-folder project. */
  bundleId: z.string().regex(WORKTREE_NAME).optional(),
  /** Owning project ID when recorded at creation time. */
  workspaceId: z.string().min(1).max(64).optional(),
  /** Project folder ID this worktree isolates. */
  folderId: z.string().min(1).max(64).optional(),
  /** Creation epoch timestamp in milliseconds, for orphan grace windows and safe GC TTLs. */
  createdAt: z.number().int().positive().optional(),
  /** SHA-256 digests of `.worktreeinclude` files copied at creation time, to distinguish unmodified template copies. */
  copiedFiles: z.record(z.string().min(1).max(512), z.string().regex(/^[a-f0-9]{64}$/u)).optional(),
})

/**
 * Why the branch Latch made may go: its commits are on a default branch, or it has none past where it started and another
 * ref holds them. `ref` at `oid` is what the delete verifies.
 */
export type BranchMerged = { into: 'default' | 'start'; ref: string; oid: string }

export interface Worktree {
  /** The new work tree's root: a session's `cwd` (or one slot inside a multi-repo bundle). */
  path: string
  branch: string
  /** The commit it starts from: the source folder's HEAD when it was made; empty when found again after a restart. */
  base: string
  /** Files `.worktreeinclude` brought over from the source folder. */
  copied: number
  /** Tracked files left as Git stores them because their filter (Git LFS, for one) was not run; absent when uncounted. */
  unfiltered?: number
  /** An existing local branch checked out here: Latch never deletes it. */
  existingBranch?: true
  /** An earlier worktree of the project, taken over by this start: never removed when the start fails. */
  reused?: true
  /** Multi-folder bundle metadata when part of a bundle. */
  bundleId?: string
  folderId?: string
  folderName?: string
  sourcePath?: string
}

/** One repository slot created inside a multi-folder project's worktree bundle. */
export interface WorktreeBundleEntry extends Worktree {
  folderId: string
  folderName: string
  sourcePath: string
}

/** Result of creating (or reusing) a worktree bundle for a 1..8 folder project. */
export interface WorktreeBundle {
  bundleId: string
  /** Primary session working directory (`folders[0].path`). */
  primaryPath: string
  /** Selected folder first, then the other project folders in order, with Git folders mapped to their worktrees and non-Git folders kept in place. */
  folders: ProjectFolder[]
  /** One entry per isolated Git repository (deduplicated by `commonDir`). */
  entries: WorktreeBundleEntry[]
  reused?: true
}

/** A worktree Latch made for a project, found under the root by its marker. */
export interface MarkedWorktree {
  name: string
  path: string
  /** Its current branch, as the branch reader shows names; absent when HEAD is detached. */
  branch?: string
  sessionId?: string
  existingBranch: boolean
  /** A private session owned it at some point. */
  private: boolean
  bundleId?: string
  workspaceId?: string
  folderId?: string
  folderName?: string
  createdAt?: number
}

export interface WorktreeOptions {
  /** Where worktrees go; tests and temporary Hosts pass a directory of their own. */
  root: string
  /** An earlier default with existing marked worktrees. Only the primary root receives new checkouts. */
  legacyRoot?: string
  /** The Host data directory: a worktree is never made inside it. */
  dataDir: string
  /** Latch's own directories (its code, runtime and agent installs): a worktree is never made in or around them. */
  avoid?: readonly string[]
  /** The Git binary; found the way the 改动 reader finds it by default. */
  git?: string
  /** Whose global Git configuration applies; the Host user's home by default. */
  home?: string
  clock?: () => number
  /** Tests: entries the scan of untracked and ignored folders looks at (`SCAN_LIMIT` by default). */
  scanLimit?: number
  /** Tests: the four hex characters; default random. */
  suffix?: () => string
  log: (text: string) => void
}

const refuse = (code: string, message: string, details?: Record<string, unknown>) => new AppError(409, code, message, details)
const selectionChanged = () => refuse('worktree-selection-changed', '所选仓库已不可用或项目文件夹已变更。请重新选择仓库。')
const conflictingRequest = () => refuse('request-conflict', '同一个请求标识不能用于不同输入。')

export const worktreeSelectionSchema = z.strictObject({
  from: z.literal('selected-head'),
  folderIds: z
    .array(z.string().regex(FOLDER_ID))
    .min(1)
    .max(PROJECT_FOLDER_LIMIT)
    .refine(ids => new Set(ids).size === ids.length),
  selectionKey: z.string().regex(/^[a-f0-9]{64}$/u),
})

// Folder IDs are derived from names and may be reused when a project is edited. Never accept paths from the client.
function selectionKey(folders: readonly ProjectFolder[]): string {
  return sha256Hex(JSON.stringify(folders.map(({ id, path }) => [id, path])))
}

/** The same ordered roots for file mentions, the Harness limit and the actual checkout. */
export function selectedWorktreeFolders(
  folders: readonly ProjectFolder[],
  start: Extract<WorktreeStart, { from: 'selected-head' }>,
): ProjectFolder[] {
  const selected = folders.filter(folder => start.folderIds.includes(folder.id))
  if (folders.length < 2 || !selected.length || selected.length !== start.folderIds.length || selectionKey(folders) !== start.selectionKey)
    throw selectionChanged()
  return selected
}
/** A hook in the configuration whose name the restricted Git cannot switch off (`changes/git.ts`). */
const hookRefusal = (error: unknown) =>
  error instanceof GitError && error.reason === 'unsafe-config'
    ? refuse(
        'worktree-hook-name',
        'Git 配置里有一个钩子（hook.*）的名字含「=」或换行，Latch 无法确保它不运行，没有新建工作树。请在 Git 配置里给它改名或删除它。',
      )
    : undefined
/** Shown as the branch reader shows names: never a secret's shape, hidden characters made visible. */
function shownName(name: string): string | undefined {
  return name.length <= 256 && redactSecrets(name) === name ? escapeSecurityText(name) : undefined
}

/** `status --porcelain=v2 -z --branch`: counts by side, distinct files, the upstream and how far ahead. */
function countStatus(out: Buffer) {
  const counted = {
    staged: 0,
    unstaged: 0,
    untracked: 0,
    files: 0,
    /** Ignored files Git listed one by one; ignored folders are counted by the scan. */
    ignoredFiles: 0,
    ignoredFilePaths: [] as string[],
    ignoredExample: undefined as string | undefined,
    /** Ignored entries Git listed as a whole folder (`dir/`): their files are counted and searched for a repository. */
    ignoredDirs: [] as string[],
    /** Untracked folders Git listed whole (another repository) and entries named `.git`. */
    untrackedDirs: [] as string[],
    /** Every record but the branch headers, for the digest the confirmation is bound to. */
    listing: [] as string[],
    ahead: undefined as number | undefined,
    upstream: undefined as string | undefined,
    head: undefined as string | undefined,
  }
  for (const record of out.toString('utf8').split('\0')) {
    const kind = record[0]
    if (kind === '#') {
      const [key, ...rest] = record.slice(2).split(' ')
      const value = rest.join(' ')
      if (key === 'branch.oid' && OID.test(value)) counted.head = value
      else if (key === 'branch.upstream') counted.upstream = shownName(value)
      else if (key === 'branch.ab') {
        const ahead = /^\+(\d+) /u.exec(value)?.[1]
        if (ahead) counted.ahead = Number(ahead)
      }
      continue
    }
    if (record) counted.listing.push(record)
    if (kind === '?' || kind === '!') {
      const entry = record.slice(2)
      const gitEntry = entry === '.git' || entry.endsWith('/.git')
      if (kind === '!') {
        if (entry.endsWith('/') && !gitEntry) counted.ignoredDirs.push(entry)
        else {
          counted.ignoredFiles++
          if (!gitEntry) counted.ignoredFilePaths.push(entry)
        }
        if (gitEntry) counted.untrackedDirs.push(entry)
        counted.ignoredExample ??= shownName(entry.length > 120 ? `${entry.slice(0, 120)}…` : entry)
        continue
      }
      if (entry.endsWith('/') || gitEntry) counted.untrackedDirs.push(entry)
      counted.untracked++
      counted.files++
    } else if (kind === '1' || kind === '2') {
      counted.files++
      if (record[2] !== '.') counted.staged++
      if (record[3] !== '.') counted.unstaged++
    } else if (kind === 'u') {
      counted.files++
      counted.unstaged++
    }
  }
  return counted
}

/** Entries the scan of untracked and ignored folders looks at before it refuses the removal (`worktree-too-large`). */
export const SCAN_LIMIT = 300_000

interface FolderScan {
  /** An untracked or ignored folder holding a `.git`: another repository, with history of its own. */
  nested?: string
  /** The folder the scan was in when it passed the limit: what it could not look through. */
  tooLarge?: string
  /** Files (anything but a folder) under each ignored folder. */
  files: Map<string, number>
  /** Names and file versions bound to an explicit discard without opening ignored files. */
  digest?: string
  versions?: string
  generatedFolders?: WorktreeInventory['generatedFolders']
}

const OUTPUT_FOLDER_KINDS = new Map<string, keyof NonNullable<WorktreeInventory['generatedFolders']>>([
  ['node_modules', 'dependencies'],
  ['dist', 'builds'],
  ['test-results', 'tests'],
])

// Bound the number of batches across concurrent multi-repository inspections.
const scanIO = new FsThrottle(2)

async function recordFileVersions(hash: Hash, root: string, paths: readonly string[]) {
  for (let i = 0; i < paths.length; i += 32) {
    const batch = paths.slice(i, i + 32)
    const stats = await scanIO.run(() => Promise.all(batch.map(path => lstat(join(root, path), { bigint: true }))))
    for (const [index, info] of stats.entries()) {
      if (info.isDirectory()) throw new Error('worktree-directory-changed')
      hash.update(JSON.stringify([batch[index], signature(info)]))
    }
  }
}

/** Count everything Git collapses into ignored directories. Review also binds each file version to the discard. */
async function scanFolders(
  root: string,
  counted: ReturnType<typeof countStatus>,
  limit: number,
  purpose: 'review' | 'preview' | 'summary',
): Promise<FolderScan> {
  const scan: FolderScan = { files: new Map() }
  const hash = purpose === 'summary' ? undefined : createHash('sha256')
  const versions = purpose === 'review' ? createHash('sha256') : undefined
  let seen = counted.ignoredFilePaths.length
  if (seen > limit) return { ...scan, tooLarge: '.' }
  if (versions && seen) {
    // Check each parent once. Git's own listing can contain newlines or backslashes.
    for (const parent of new Set(counted.ignoredFilePaths.map(path => dirname(join(root, path))))) {
      if (!isInsidePath(parent, root) || (await realpath(parent)) !== parent) throw new Error('worktree-directory-changed')
    }
    await recordFileVersions(versions, root, counted.ignoredFilePaths.toSorted())
  } else if (hash && !seen) scan.generatedFolders = { dependencies: 0, builds: 0, tests: 0 }
  const ignoredSet = new Set(counted.ignoredDirs)
  for (const entry of [...counted.untrackedDirs, ...counted.ignoredDirs.toSorted()]) {
    const folder = entry.replace(/\/+$/u, '')
    if (folder === '.git' || folder.endsWith('/.git')) {
      scan.nested ??= folder
      continue
    }
    const kind = OUTPUT_FOLDER_KINDS.get(basename(folder))
    if (!kind) scan.generatedFolders = undefined
    let files = 0
    const stack = [folder]
    while (stack.length) {
      // Consume batches in traversal order regardless of how the reads finish.
      const dirs = stack.splice(-8)
      const listings = await scanIO.run(() =>
        Promise.all(
          dirs.map(async path => {
            const dir = join(root, path)
            if (!(await lstat(dir)).isDirectory()) throw new Error('worktree-directory-changed')
            return readdir(dir, { withFileTypes: true })
          }),
        ),
      )
      const leaves: string[] = []
      for (const [index, children] of listings.entries()) {
        seen += children.length
        if (seen > limit) return { ...scan, tooLarge: folder }
        const parent = dirs[index]!
        if (hash) children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        for (const [i, child] of children.entries()) {
          if (i && i % 1024 === 0) await yieldToHost()
          const path = `${parent}/${child.name}`
          if (child.name === '.git') scan.nested ??= parent
          if (scan.generatedFolders && isSecretLookingPath(path)) scan.generatedFolders = undefined
          if (child.isDirectory()) stack.push(path)
          else {
            if (!child.isFile() && !child.isSymbolicLink()) scan.generatedFolders = undefined
            if (hash) leaves.push(path)
            files++
          }
        }
      }
      if (hash && leaves.length) {
        hash.update(leaves.join('\0') + '\0')
        if (versions) await recordFileVersions(versions, root, leaves)
      }
    }
    if (kind && scan.generatedFolders) scan.generatedFolders[kind] += files
    if (ignoredSet.has(entry)) scan.files.set(entry, files)
  }
  scan.digest = hash?.digest('hex')
  scan.versions = versions?.digest('hex')
  return scan
}

/** Submodules checked out in the worktree: a gitlink in the index whose folder has anything in it. */
async function populatedSubmodules(git: GitReader, layout: GitLayout, root: string): Promise<number> {
  const out = await git.run(layout, [...WRITE_CONFIG, 'ls-files', '-z', '--stage'], { maxBytes: 64 * 1024 * 1024, env: WRITE_ENV })
  const links = out
    .toString('utf8')
    .split('\0')
    .filter(record => record.startsWith('160000 '))
    .map(record => record.slice(record.indexOf('\t') + 1))
  let populated = 0
  for (const link of links) {
    const info = await lstat(join(root, link)).catch(() => undefined)
    if (info?.isDirectory() && !info.isSymbolicLink() && (await readdir(join(root, link))).length > 0) populated++
  }
  return populated
}

/**
 * The worktree's own submodule clones (`<gitdir>/modules`, which `submodule deinit` keeps): removing the worktree
 * deletes them with whatever only they hold (detached commits, reflogs, nested submodules). Latch never judges or
 * deletes them; while anything is there, removal waits for the person.
 */
async function moduleData(gitdir: string): Promise<{ path: string } | undefined> {
  const modules = join(gitdir, 'modules')
  const info = await lstat(modules).catch(() => undefined)
  if (!info) return undefined
  if (info.isDirectory() && !info.isSymbolicLink() && (await readdir(modules)).length === 0) return undefined
  return { path: modules }
}

/** `diff --numstat -z`: lines added and removed; a binary file counts as neither. */
function numstat(out: Buffer): { insertions: number; deletions: number } {
  let insertions = 0,
    deletions = 0
  for (const record of out.toString('utf8').split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t/u.exec(record)
    if (!match) continue
    if (match[1] !== '-') insertions += Number(match[1])
    if (match[2] !== '-') deletions += Number(match[2])
  }
  return { insertions, deletions }
}

const failed = (step: string) => new AppError(500, 'worktree-failed', `新建工作树失败（${step}），已撤销，项目文件夹没有改变。`)

/** Each component of an absolute path: a symlink or a non-directory anywhere along it is refused. */
async function realDirectories(path: string): Promise<void> {
  let current: string = sep
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part)
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return
      throw failed('检查位置')
    }
    if (info.isSymbolicLink())
      throw refuse('worktree-symlink', `工作树的位置 ${current} 是符号链接，没有新建工作树。请把它换成普通文件夹，或换一个工作树位置。`)
    if (!info.isDirectory()) throw refuse('worktree-location', `工作树的位置 ${current} 不是文件夹，没有新建工作树。请换一个工作树位置。`)
  }
}

/**
 * What a configuration listing says the Host must refuse, or the filter drivers it must empty. Only making a worktree
 * refuses `includeIf` and LFS programs (`creating`): reading or removing an existing one reads its configuration as it is
 * and runs neither.
 */
function readConfig(listing: Buffer, creating = true): string[] {
  const drivers = new Set<string>()
  const fields = listing.toString('utf8').split('\0')
  // `--show-scope --name-only --null`: scope and name alternate.
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const scope = fields[at]!,
      name = fields[at + 1]!
    const repository = scope === 'local' || scope === 'worktree'
    if (creating && repository && name.startsWith('includeif.'))
      throw refuse(
        'worktree-include-if',
        '仓库配置（.git/config）里有 includeIf，Latch 无法确定建工作树时 Git 会读到哪些设置，没有新建工作树。请把 includeIf 移到全局配置（~/.gitconfig）或删除后再试。',
      )
    if (creating && repository && (/^lfs\.customtransfer\..+\.path$/u.test(name) || /^lfs\.extension\..+\.(?:clean|smudge)$/u.test(name)))
      throw refuse(
        'worktree-lfs-program',
        '仓库配置（.git/config）里有指向程序的 LFS 设置（lfs.customtransfer.*.path 或 lfs.extension.*），没有新建工作树。请删除这项设置后再试。',
      )
    const filter = /^filter\.([\s\S]*)\.(?:clean|smudge|process|required)$/u.exec(name)
    if (!filter) continue
    const driver = filter[1]!
    if (!driver || /[=\r\n]/u.test(driver))
      throw refuse(
        'worktree-filter-name',
        'Git 配置里有一个 filter 驱动的名字含「=」或换行，Latch 无法确保它不运行，没有新建工作树。请在 Git 配置里给它改名或删除它。',
      )
    drivers.add(driver)
  }
  return [...drivers]
}

/** Every filter driver emptied and made optional for one Git process, through the command-line configuration. */
function filterOverrides(drivers: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {}
  let index = 0
  for (const driver of drivers)
    for (const [key, value] of [
      ['process', ''],
      ['clean', ''],
      ['smudge', ''],
      ['required', 'false'],
    ] as const) {
      env[`GIT_CONFIG_KEY_${index}`] = `filter.${driver}.${key}`
      env[`GIT_CONFIG_VALUE_${index}`] = value
      index++
    }
  env.GIT_CONFIG_COUNT = String(index)
  return env
}

/** The repository's shared metadata: `<root>/.git`, or the common directory of a conventional linked worktree. */
function commonDirOf(layout: GitLayout): string | undefined {
  if (layout.gitdir === join(layout.root, '.git')) return layout.gitdir
  const worktrees = dirname(layout.gitdir)
  if (basename(worktrees) === 'worktrees' && basename(dirname(worktrees)) === '.git') return dirname(worktrees)
  return undefined
}

/** Two branches that would conflict, and the files Git found conflicting (at most 20). */
interface BranchConflictPair {
  a: string
  b: string
  files: string[]
}
/**
 * What a trial merge found: `checked`, the branches with commits of their own, merged two at a time; `without`, those
 * with none (or not found), which Git could not check; `pairs`, those that conflict. Or why nothing was checked.
 */
export type BranchConflicts =
  | { checked: string[]; without: string[]; pairs: BranchConflictPair[] }
  | { skipped: 'no-git' | 'not-repository' | 'merge-driver' | 'failed' }

function bucketName(root: string): string {
  const name = basename(root)
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[.-]+/u, '')
    .slice(0, 48)
  return `${name || 'repo'}-${sha256Hex(root).slice(0, 8)}`
}

function projectBucketName(workspaceId: string, primaryRoot: string): string {
  const clean = workspaceId
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[.-]+/u, '')
    .slice(0, 48)
  return `${clean || 'project'}-${sha256Hex(`${workspaceId}\0${primaryRoot}`).slice(0, 8)}`
}

function slotNameFor(folderPath: string, taken: Set<string>): string {
  const raw = basename(folderPath)
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[.-]+/u, '')
    .slice(0, 48)
  const base = raw && raw !== '.' && raw !== '..' ? raw : 'repo'
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base.slice(0, 56)}-${suffix}`
    if (!taken.has(candidate)) {
      taken.add(candidate)
      return candidate
    }
  }
}

/** Hash a regular file without following symlinks; undefined when missing, symlinked, or larger than `maxBytes`. */
async function hashPlainFile(filePath: string, maxBytes: number): Promise<string | undefined> {
  let handle
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return undefined
  }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes) return undefined
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (let read; (read = (await handle.read(buffer, 0, buffer.length, null)).bytesRead);) {
      hash.update(buffer.subarray(0, read))
    }
    return hash.digest('hex')
  } catch {
    return undefined
  } finally {
    await handle.close()
  }
}

/** Count ignored files that are exact unmodified copies created by `.worktreeinclude`. */
async function countUnmodifiedIncludeCopies(
  worktreeRoot: string,
  ignoredFilePaths: readonly string[],
  ignoredDirs: readonly string[],
  copiedFiles: Record<string, string> | undefined,
): Promise<number> {
  if (!copiedFiles) return 0
  const entries = Object.entries(copiedFiles)
  if (!entries.length) return 0
  const fileSet = new Set(ignoredFilePaths)
  let matched = 0
  for (const [relPath, expectedSha] of entries) {
    const parts = relPath.split('/')
    if (isAbsolute(relPath) || parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) continue
    const listed = fileSet.has(relPath) || ignoredDirs.some(dir => relPath.startsWith(dir))
    if (!listed) continue
    const actual = await hashPlainFile(join(worktreeRoot, ...parts), INCLUDE_HASH_BYTES)
    if (actual === expectedSha) matched++
  }
  return matched
}

/** Classify a worktree's cleanup safety tier from its inspection facts. */
export function classifyWorktreeTier(facts: {
  files: number
  ignored: number
  includeIgnored?: number
  nested?: string
  tooLarge?: string
  submodules?: number
  submoduleData?: { path: string }
  ownBranch: boolean
  atStart?: boolean
  merged?: { into: 'default'; ref: string } | { into: 'start' }
  ahead?: number
  unpushed?: number
}): WorktreeCleanupTier {
  if (facts.nested !== undefined || facts.tooLarge !== undefined || !!facts.submodules || facts.submoduleData !== undefined)
    return 'blocked'
  const effectiveIgnored = Math.max(0, facts.ignored - (facts.includeIgnored ?? 0))
  if (facts.files > 0 || effectiveIgnored > 0) return 'dirty'
  if (facts.atStart || facts.merged?.into === 'start') return 'pristine'
  if (facts.merged?.into === 'default') return 'merged-clean'
  if (!facts.ownBranch && !facts.ahead && !facts.unpushed) return 'pristine'
  return 'committed-unmerged'
}

export class Worktrees {
  private readonly git: GitReader | undefined
  /** By request ID: a retried start gets the same worktree. */
  private readonly requests = new Map<string, Promise<Worktree>>()
  /** By request ID: a retried multi-folder start gets the same worktree bundle. */
  private readonly bundleRequests = new Map<string, { scope: string; result: Promise<WorktreeBundle> }>()
  /** Made by this process for a start whose session does not own it yet, with optional project/folder metadata. */
  private readonly unbound = new Map<string, { workspaceId?: string; folderId?: string }>()
  /** Being removed now: no start reuses one, and no second removal begins. */
  private readonly removing = new Map<string, string>()
  /** The start request each worktree this process made or reused answers, by path. */
  private readonly requestOf = new Map<string, string>()

  constructor(private readonly options: WorktreeOptions) {
    const binary = findGit(options.git ? [options.git] : undefined)
    this.git = binary ? new GitReader({ binary, timeoutMs: 30_000, ...(options.home ? { home: options.home } : {}) }) : undefined
  }

  private roots(): string[] {
    const { root, legacyRoot } = this.options
    return legacyRoot && legacyRoot !== root && isAbsolute(legacyRoot) && resolve(legacyRoot) === legacyRoot ? [root, legacyRoot] : [root]
  }

  /**
   * A worktree for one start request, from `start` (`source`'s HEAD by default); the same request gets the same one.
   * `held` says why the session that owns a worktree (and whether a private one ever did) keeps it from being reused
   * (undefined: it may be).
   */
  create(input: {
    source: string
    requestId: string
    start?: WorktreeStart
    workspaceId?: string
    folderId?: string
    held?: (sessionId: string | undefined, secret: boolean) => Promise<string | undefined>
  }): Promise<Worktree> {
    if (input.start?.from === 'selected-head') return Promise.reject(selectionChanged())
    const known = this.requests.get(input.requestId)
    if (known) return known
    const start = input.start ?? { from: 'head' }
    const made = (
      start.from === 'reuse'
        ? this.reuse(input.source, start.name, input.requestId, input.held)
        : this.make(input.source, input.requestId, start, {
            ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
            ...(input.folderId ? { folderId: input.folderId } : {}),
          })
    ).then(worktree => {
      this.unbound.set(worktree.path, {
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.folderId ? { folderId: input.folderId } : {}),
      })
      this.requestOf.set(worktree.path, input.requestId)
      while (this.requestOf.size > REQUEST_LIMIT) this.requestOf.delete(this.requestOf.keys().next().value!)
      return worktree
    })
    this.requests.set(input.requestId, made)
    while (this.requests.size > REQUEST_LIMIT) this.requests.delete(this.requests.keys().next().value!)
    made.catch(() => {
      if (this.requests.get(input.requestId) === made) this.requests.delete(input.requestId)
    })
    return made
  }

  /**
   * Preflights every folder of a 1..8 folder project without writing anything: detects Git repositories, deduplicates
   * folders sharing the same Git common directory, rejects nested distinct Git repositories, and checks hooks/filters.
   * When checking an explicit selection, still check the whole layout but only run Git for the selected repositories.
   */
  async preflightProject(
    folders: readonly ProjectFolder[],
    selectedIds?: readonly string[],
  ): Promise<{
    items: Array<
      WorktreeFolderBase & {
        sourcePath: string
        relativePath?: string
        prepared?: Awaited<ReturnType<Worktrees['prepare']>>
      }
    >
  }> {
    const seenByCommon = new Map<string, { folderId: string; sourceRoot: string; canonicalRoot: string }>()
    const items: Array<
      WorktreeFolderBase & {
        sourcePath: string
        relativePath?: string
        prepared?: Awaited<ReturnType<Worktrees['prepare']>>
      }
    > = []
    for (const folder of folders) {
      const name = basename(folder.path)
      const layout = await readGitLayout(folder.path).catch(() => undefined)
      const common = layout && commonDirOf(layout)
      if (!layout || !common) {
        const canonicalFolder = await canonicalPath(folder.path).catch(() => resolve(folder.path))
        let parentRepo: { folderId: string; sourceRoot: string; canonicalRoot: string } | undefined
        for (const other of seenByCommon.values()) {
          if (isInsidePath(canonicalFolder, other.canonicalRoot)) {
            parentRepo = other
            break
          }
        }
        if (parentRepo) {
          items.push({
            folderId: folder.id,
            name,
            sourcePath: folder.path,
            status: 'shared-repo',
            sharedWith: parentRepo.folderId,
            relativePath: relative(parentRepo.canonicalRoot, canonicalFolder),
          })
          continue
        }
        items.push({ folderId: folder.id, name, sourcePath: folder.path, status: 'non-git' })
        continue
      }
      const canonicalCommon = await canonicalPath(common).catch(() => resolve(common))
      const existing = seenByCommon.get(canonicalCommon)
      if (existing) {
        items.push({
          folderId: folder.id,
          name,
          sourcePath: folder.path,
          status: 'shared-repo',
          sharedWith: existing.folderId,
          relativePath: relative(existing.sourceRoot, folder.path),
        })
        continue
      }
      const canonicalRoot = await canonicalPath(layout.root).catch(() => resolve(layout.root))
      let nestedWith: string | undefined
      for (const other of seenByCommon.values()) {
        if (isInsidePath(canonicalRoot, other.canonicalRoot) || isInsidePath(other.canonicalRoot, canonicalRoot)) {
          nestedWith = other.folderId
          break
        }
      }
      if (nestedWith) {
        items.push({
          folderId: folder.id,
          name,
          sourcePath: folder.path,
          status: 'blocked',
          reason: `这个文件夹（${escapeSecurityText(name)}）与项目中的另一个 Git 仓库嵌套，无法创建独立工作树。`,
        })
        continue
      }
      if (selectedIds && !selectedIds.includes(folder.id)) {
        seenByCommon.set(canonicalCommon, { folderId: folder.id, sourceRoot: layout.root, canonicalRoot })
        continue
      }
      try {
        const prepared = await this.prepare(folder.path)
        if (prepared.common !== common || prepared.source.root !== layout.root) throw selectionChanged()
        const branch = 'branch' in prepared.source.head ? shownName(prepared.source.head.branch) : undefined
        seenByCommon.set(canonicalCommon, { folderId: folder.id, sourceRoot: prepared.source.root, canonicalRoot })
        items.push({
          folderId: folder.id,
          name,
          sourcePath: folder.path,
          status: 'ready',
          ...(branch ? { branch } : {}),
          commit: prepared.base,
          prepared,
        })
      } catch (error) {
        items.push({
          folderId: folder.id,
          name,
          sourcePath: folder.path,
          status: 'blocked',
          reason: error instanceof Error ? error.message : '无法为这个仓库创建工作树。',
        })
      }
    }
    return { items: selectedIds ? items.filter(item => selectedIds.includes(item.folderId)) : items }
  }

  /**
   * Preflights a 1..8 folder project and returns where a new worktree (or bundle) would start, with per-folder details
   * when the project has multiple folders.
   */
  async baseProject(folders: readonly ProjectFolder[]): Promise<WorktreeBase> {
    if (folders.length === 1) return this.base(folders[0]!.path)
    const { items } = await this.preflightProject(folders)
    const prepared = items.find(item => item.status === 'ready')?.prepared
    if (!prepared) {
      const blocked = items.find(item => item.status === 'blocked')
      if (blocked?.reason) throw refuse('worktree-project-blocked', blocked.reason)
      throw refuse('worktree-not-repository', '这个项目里没有可用的 Git 仓库文件夹，无法新建工作树。')
    }
    const primary = await this.branchChoices(prepared)
    const folderBases: WorktreeFolderBase[] = items.map(item => ({
      folderId: item.folderId,
      name: item.name,
      status: item.status,
      ...(item.sharedWith ? { sharedWith: item.sharedWith } : {}),
      ...(item.branch ? { branch: item.branch } : {}),
      ...(item.commit ? { commit: item.commit } : {}),
      ...(item.reason ? { reason: item.reason } : {}),
    }))
    return { ...primary, folders: folderBases, selectionKey: selectionKey(folders) }
  }

  /**
   * Creates (or reuses) a Worktree Bundle for a 1..8 folder project. Single-folder projects keep the legacy
   * `<root>/<repoBucket>/<id>` layout; multi-folder projects co-locate every Git repository under
   * `<root>/bundles/<projectBucket>/<bundleId>/<slotName>` so sibling relative paths stay isolated, with atomic
   * rollback across all created repositories if any slot fails.
   */
  createBundle(input: {
    workspaceId: string
    preferredFolderId?: string
    folders: readonly ProjectFolder[]
    requestId: string
    start?: WorktreeStart
    held?: (sessionId: string | undefined, secret: boolean) => Promise<string | undefined>
  }): Promise<WorktreeBundle> {
    const preferredFolderId = input.start?.from === 'verified-head' ? input.start.folderId : input.preferredFolderId
    if (preferredFolderId && !input.folders.some(folder => folder.id === preferredFolderId)) {
      return Promise.reject(refuse('worktree-folder-missing', '目标项目的指定仓库目录已不存在，请重新确认。'))
    }
    if (input.folders.length === 1) {
      const sole = input.folders[0]!
      return this.create({
        source: sole.path,
        requestId: input.requestId,
        workspaceId: input.workspaceId,
        folderId: sole.id,
        ...(input.start ? { start: input.start } : {}),
        ...(input.held ? { held: input.held } : {}),
      }).then(made => {
        const bundleId = WORKTREE_NAME.test(basename(made.path)) ? basename(made.path) : (made.bundleId ?? basename(made.path))
        const entry: WorktreeBundleEntry = {
          ...made,
          bundleId,
          folderId: sole.id,
          folderName: basename(sole.path),
          sourcePath: sole.path,
        }
        return {
          bundleId,
          primaryPath: made.path,
          folders: [{ id: sole.id, path: made.path }],
          entries: [entry],
          ...(made.reused ? { reused: true as const } : {}),
        }
      })
    }
    const start = input.start ?? { from: 'head' }
    const scope = JSON.stringify([input.workspaceId, preferredFolderId, start, selectionKey(input.folders)])
    const known = this.bundleRequests.get(input.requestId)
    if (known) return known.scope === scope ? known.result : Promise.reject(conflictingRequest())
    const made = (
      start.from === 'reuse'
        ? this.reuseBundle(input.workspaceId, input.folders, start.name, input.requestId, input.held, preferredFolderId)
        : this.makeBundle(input.workspaceId, input.folders, input.requestId, start, preferredFolderId)
    ).then(bundle => {
      for (const entry of bundle.entries) {
        this.unbound.set(entry.path, { workspaceId: input.workspaceId, folderId: entry.folderId })
        this.requestOf.set(entry.path, input.requestId)
      }
      while (this.requestOf.size > REQUEST_LIMIT) this.requestOf.delete(this.requestOf.keys().next().value!)
      return bundle
    })
    this.bundleRequests.set(input.requestId, { scope, result: made })
    while (this.bundleRequests.size > REQUEST_LIMIT) this.bundleRequests.delete(this.bundleRequests.keys().next().value!)
    made.catch(() => {
      if (this.bundleRequests.get(input.requestId)?.result === made) this.bundleRequests.delete(input.requestId)
    })
    return made
  }

  /** Binds every worktree slot of a bundle to `sessionId` once the session exists. */
  async bindBundle(bundle: WorktreeBundle, requestId: string, sessionId: string, secret = false): Promise<void> {
    for (const entry of bundle.entries) {
      await this.bind(entry.path, requestId, sessionId, secret)
    }
  }

  /** Rolls back every newly created clean worktree in a bundle after a start definitively failed. */
  async discardBundle(bundle: WorktreeBundle, requestId: string): Promise<boolean> {
    let all = true
    for (let index = bundle.entries.length - 1; index >= 0; index -= 1) {
      const ok = await this.discard(bundle.entries[index]!, requestId)
      if (!ok) all = false
    }
    this.bundleRequests.delete(requestId)
    return all
  }

  /** The session created in a worktree made for `requestId` now owns it. */
  async bind(path: string, requestId: string, sessionId: string, secret = false): Promise<void> {
    const found = await this.marked(path)
    if (!found || (found.marker.request !== sha256Hex(requestId) && found.marker.sessionId !== sessionId))
      throw refuse('worktree-unmarked', '这个工作树不是 Latch 为这次开始新建的，没有记录到会话。')
    if (found.marker.sessionId !== sessionId || (secret && !found.marker.private)) {
      if (found.marker.sessionId && found.marker.sessionId !== sessionId) throw refuse('worktree-owned', '这个工作树已属于另一个会话。')
      const marker = { ...found.marker, sessionId, ...(secret ? { private: true as const } : {}) }
      await writeFileAtomic(join(found.layout.gitdir, MARKER_FILE), `${JSON.stringify(marker)}\n`)
    }
    this.unbound.delete(path)
  }

  /** The session that owns a worktree turned out private (or is about to be deleted as one): its marker keeps that. */
  async markPrivate(path: string, sessionId: string): Promise<void> {
    const found = await this.marked(path)
    if (!found || found.marker.sessionId !== sessionId || found.marker.private) return
    await writeFileAtomic(join(found.layout.gitdir, MARKER_FILE), `${JSON.stringify({ ...found.marker, private: true })}\n`)
  }

  /** Worktrees this process made for starts still under way: a session may be created in them before it owns one. */
  starting(): string[] {
    return [...this.unbound.keys()]
  }

  /** Unbound starting worktrees with their project/folder association, for driver folder authorization during create. */
  startingEntries(): Array<{ path: string; workspaceId?: string; folderId?: string }> {
    return [...this.unbound.entries()].map(([path, meta]) => ({ path, ...meta }))
  }

  /** The session a worktree belongs to: only one under the root, at Latch's layout, whose Git metadata carries the marker. */
  async sessionOf(path: string): Promise<string | undefined> {
    return (await this.marked(path))?.marker.sessionId
  }

  private worktreeNameOf(path: string, marker?: z.infer<typeof markerSchema>): string {
    if (marker?.bundleId && WORKTREE_NAME.test(marker.bundleId)) return marker.bundleId
    const leaf = basename(path)
    if (WORKTREE_NAME.test(leaf)) return leaf
    const parent = basename(dirname(path))
    return WORKTREE_NAME.test(parent) ? parent : leaf
  }

  private async marked(path: string): Promise<{ layout: GitLayout; marker: z.infer<typeof markerSchema>; bundle: boolean } | undefined> {
    if (!isAbsolute(path) || resolve(path) !== path) return
    let bundle = false
    const underRoot = this.roots().some(root => {
      const tail = relative(root, path).split(sep)
      if (tail.length === 2 && BUCKET_NAME.test(tail[0]!) && WORKTREE_NAME.test(tail[1]!)) return true
      if (
        tail.length === 4
        && tail[0] === BUNDLES_DIR
        && BUCKET_NAME.test(tail[1]!)
        && WORKTREE_NAME.test(tail[2]!)
        && SLOT_NAME.test(tail[3]!)
      ) {
        bundle = true
        return true
      }
      return false
    })
    if (!underRoot) return
    try {
      await realDirectories(path)
      if ((await realpath(path)) !== path) return
    } catch {
      return
    }
    const layout = await readGitLayout(path)
    // HEAD may name any branch or none: the agent can switch branches or be in the middle of a rebase.
    if (!layout || layout.root !== path || !commonDirOf(layout) || layout.gitdir === join(path, '.git')) return
    const file = join(layout.gitdir, MARKER_FILE)
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.size > MARKER_MAX_BYTES || (process.getuid && info.uid !== process.getuid())) return
      const marker = markerSchema.parse(
        JSON.parse(await readFile(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })),
      )
      return { layout, marker, bundle }
    } catch {
      return
    }
  }

  /**
   * What a worktree from `source` would start from, after the same checks a start makes before it writes anything, and
   * the local branches it could start from instead; the refusal a start would give otherwise. Runs Git only to read
   * refs, the worktree list and the configuration's key names.
   */
  async base(sourcePath: string): Promise<WorktreeBase> {
    return this.branchChoices(await this.prepare(sourcePath))
  }

  private async branchChoices({ git, source, base }: Awaited<ReturnType<Worktrees['prepare']>>): Promise<WorktreeBase> {
    const branch = 'branch' in source.head ? source.head.branch : undefined
    const shown = branch && shownName(branch)
    const [listing, checkedOut] = await Promise.all([
      git
        .run(
          source,
          [
            'for-each-ref',
            '--sort=-committerdate',
            `--count=${BRANCH_LIMIT}`,
            '--format=%(refname:strip=2)%00%(objectname)',
            'refs/heads/',
          ],
          { maxBytes: 1024 * 1024 },
        )
        .catch(() => Buffer.alloc(0)),
      this.checkedOut(git, source).catch(() => new Map<string, string>()),
    ])
    const branches: WorktreeBranchChoice[] = []
    for (const line of listing.toString('utf8').split('\n')) {
      const [name, commit] = line.split('\0')
      // Only names a person can read and send back unchanged.
      if (!name || !commit || !OID.test(commit) || !BRANCH_NAME.test(name) || shownName(name) !== name) continue
      branches.push({ name, commit, ...(checkedOut.has(name) ? { checkedOut: true as const } : {}) })
    }
    return { ...(shown ? { branch: shown } : {}), commit: base, branches }
  }

  /** Local branches checked out in some worktree of the repository, by name, with where. */
  private async checkedOut(git: GitReader, layout: GitLayout): Promise<Map<string, string>> {
    const out = await git.run(layout, [...WRITE_CONFIG, 'worktree', 'list', '--porcelain', '-z'], {
      maxBytes: 4 * 1024 * 1024,
      env: WRITE_ENV,
    })
    const found = new Map<string, string>()
    let path = ''
    for (const field of out.toString('utf8').split('\0')) {
      if (field.startsWith('worktree ')) path = field.slice('worktree '.length)
      else if (field.startsWith('branch refs/heads/')) found.set(field.slice('branch refs/heads/'.length), path)
    }
    return found
  }

  /** A branch name as a person gave it: the fixed shape, then Git's own rules for `refs/heads/<name>`. */
  private async validName(git: GitReader, layout: GitLayout, name: string): Promise<boolean> {
    if (!BRANCH_NAME.test(name)) return false
    return git.run(layout, ['check-ref-format', `refs/heads/${name}`], { maxBytes: 1024 }).then(
      () => true,
      () => false,
    )
  }

  /** The commit a start point names, and the existing branch to check out when it names one. */
  private async resolve(
    git: GitReader,
    source: GitLayout,
    start: Exclude<WorktreeStart, { from: 'reuse' }>,
    head: string,
  ): Promise<{ commit: string; existing?: string }> {
    if (start.from === 'head' || start.from === 'selected-head') return { commit: head }
    if (start.from === 'verified-head') {
      if (head.toLowerCase() !== start.expectedCommit.toLowerCase()) {
        const branch = 'branch' in source.head ? shownName(source.head.branch) : undefined
        throw refuse('baseline-changed', '目标项目的仓库分支或 HEAD 提交已发生变化，请重新确认基线。', {
          baseline: {
            folderId: start.folderId,
            ...(branch ? { branch } : {}),
            commit: head.slice(0, 7),
            fullCommit: head,
          },
        })
      }
      return { commit: head }
    }
    if (start.from === 'pr') {
      const commit = start.commit
      if (
        !OID.test(commit)
        || (await git.run(source, ['cat-file', '-t', commit], { maxBytes: 64 }).catch(() => undefined))?.toString('ascii').trim()
          !== 'commit'
      )
        throw refuse('worktree-start-missing', '已核对的 PR 提交在本地找不到，请重新获取。')
      return { commit }
    }
    const asked = start.from === 'commit' ? start.ref : start.branch
    const shown = escapeSecurityText(asked.slice(0, 80))
    const named = (await this.validName(git, source, asked)) ? await git.commit(source, `refs/heads/${asked}`) : undefined
    if (start.from === 'commit') {
      if (named) return { commit: named }
      if (COMMIT_REF.test(asked)) {
        const out = await git
          .run(source, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${asked}^{commit}`], { maxBytes: 256 })
          .then(
            bytes => bytes.toString('utf8').trim(),
            () => '',
          )
        if (OID.test(out)) return { commit: out }
      }
      if (!BRANCH_NAME.test(asked) && !COMMIT_REF.test(asked))
        throw new AppError(400, 'worktree-branch-name', `「${shown}」不是可用的分支名或提交，没有新建工作树。`)
      throw refuse('worktree-start-missing', `这个仓库里没有本地分支或提交「${shown}」，没有新建工作树。`)
    }
    if (!BRANCH_NAME.test(asked) || !(await this.validName(git, source, asked)))
      throw new AppError(400, 'worktree-branch-name', `「${shown}」不是可用的分支名，没有新建工作树。`)
    if (!named) throw refuse('worktree-branch-missing', `这个仓库里没有本地分支「${shown}」，没有新建工作树。`)
    const elsewhere = (
      await this.checkedOut(git, source).catch(() => {
        throw failed('读取工作树列表')
      })
    ).get(asked)
    if (elsewhere !== undefined)
      throw refuse(
        'worktree-branch-checked-out',
        `分支「${shown}」已在 ${escapeSecurityText(elsewhere)} 检出，同一个分支不能同时在两个工作树里检出。请从它新建分支，或先在那里切换分支。`,
      )
    return { commit: named, existing: asked }
  }

  /**
   * An earlier worktree of the same project, by its folder name, for a new session: Latch's marker, valid, not being
   * made or removed, and not held by its session (`held`). Its marker then names this request, and the new session
   * once it exists; files, branch and Git state stay as they are.
   */
  private async reuse(
    sourcePath: string,
    name: string,
    requestId: string,
    held: ((sessionId: string | undefined, secret: boolean) => Promise<string | undefined>) | undefined,
  ): Promise<Worktree> {
    const { source, common } = await this.prepare(sourcePath)
    const unknown = () => refuse('worktree-reuse-unknown', '找不到这个项目里由 Latch 新建、标记有效的这个工作树，没有开始会话。')
    if (!WORKTREE_NAME.test(name)) throw unknown()
    const candidates = (
      await Promise.all(
        this.roots().map(async root => {
          const path = join(root, bucketName(source.root), name)
          const found = await this.marked(path)
          return found && commonDirOf(found.layout) === common ? { path, ...found } : undefined
        }),
      )
    ).filter(candidate => candidate !== undefined)
    const request = sha256Hex(requestId)
    const found =
      candidates.find(candidate => candidate.marker.request === request) ?? (candidates.length === 1 ? candidates[0] : undefined)
    if (!found) throw unknown()
    const { path } = found
    if (found.marker.request !== request) {
      if (this.unbound.has(path) || this.removing.has(path))
        throw refuse('worktree-reuse-busy', '这个工作树正被另一次开始或移除使用，没有开始会话。')
      const reason = await held?.(found.marker.sessionId, found.marker.private === true)
      if (reason) throw refuse('worktree-reuse-held', reason)
      // Private once, private for good: a reused worktree may still hold what that session left.
      const marker = {
        version: 1,
        request,
        ...(found.marker.existingBranch ? { existingBranch: true } : {}),
        ...(found.marker.private ? { private: true } : {}),
        ...(found.marker.base ? { base: found.marker.base } : {}),
      }
      await writeFileAtomic(join(found.layout.gitdir, MARKER_FILE), `${JSON.stringify(marker)}\n`).catch(() => {
        throw failed('写入标记')
      })
    }
    const head = 'branch' in found.layout.head && BRANCH_NAME.test(found.layout.head.branch) ? found.layout.head.branch : undefined
    return {
      path,
      branch: head ?? `latch/${name}`,
      base: '',
      copied: 0,
      reused: true,
      ...(found.marker.existingBranch ? { existingBranch: true as const } : {}),
    }
  }

  /** The source folder's repository and its shared Git directory, without the checks only making a worktree needs. */
  private async repository(sourcePath: string): Promise<{ git: GitReader; source: GitLayout; common: string }> {
    const git = this.git
    if (!git) throw new AppError(409, 'worktree-no-git', '这台电脑上找不到 Git。安装 Git（或 Xcode 命令行工具）后再试。')
    const source = await readGitLayout(sourcePath)
    const common = source && commonDirOf(source)
    if (!source || !common) throw refuse('worktree-not-repository', '这个文件夹不是 Git 仓库的顶层文件夹。')
    const root = this.options.root
    if (!isAbsolute(root) || resolve(root) !== root) throw refuse('worktree-location', '工作树的位置不是一个完整的路径。')
    return { git, source, common }
  }

  /** Every worktree Latch made from this source folder's repository, found under the root by its marker. */
  async list(sourcePath: string): Promise<MarkedWorktree[]> {
    const { common, source } = await this.repository(sourcePath)
    const legacy = await Promise.all(this.roots().map(root => this.listBucket(join(root, bucketName(source.root)), common)))
    const bundled = await Promise.all(this.roots().map(root => this.listBundlesMatching(root, new Set([common]))))
    return [...legacy.flat(), ...bundled.flat()].sort((a, b) => b.name.localeCompare(a.name))
  }

  /** Every Latch worktree belonging to any Git repository of a 1..8 folder project (legacy buckets + co-located bundles). */
  async listProject(folders: readonly ProjectFolder[]): Promise<MarkedWorktree[]> {
    const commons = new Set<string>()
    const folderByCommon = new Map<string, { id: string; name: string; root: string }>()
    for (const folder of folders) {
      const layout = await readGitLayout(folder.path).catch(() => undefined)
      const common = layout && commonDirOf(layout)
      if (!layout || !common) continue
      const key = await canonicalPath(common).catch(() => resolve(common))
      if (!commons.has(key)) {
        commons.add(key)
        folderByCommon.set(key, { id: folder.id, name: basename(folder.path), root: layout.root })
      }
    }
    if (!commons.size) return []
    const legacyGroups = await Promise.all(
      [...folderByCommon.entries()].flatMap(([commonKey, info]) =>
        this.roots().map(root =>
          this.listBucket(join(root, bucketName(info.root)), commonKey, { folderId: info.id, folderName: info.name }),
        ),
      ),
    )
    const bundleGroups = await Promise.all(this.roots().map(root => this.listBundlesMatching(root, commons, folderByCommon)))
    const seenPaths = new Set<string>()
    const combined: MarkedWorktree[] = []
    for (const entry of [...legacyGroups.flat(), ...bundleGroups.flat()]) {
      if (seenPaths.has(entry.path)) continue
      seenPaths.add(entry.path)
      combined.push(entry)
    }
    return combined.sort((a, b) => b.name.localeCompare(a.name) || (a.folderName ?? '').localeCompare(b.folderName ?? ''))
  }

  /** Scans every root (both legacy buckets and bundle directories) for all marked Latch worktrees. */
  async listAllMarked(): Promise<MarkedWorktree[]> {
    const seen = new Set<string>()
    const out: MarkedWorktree[] = []
    for (const root of this.roots()) {
      let buckets: string[]
      try {
        await realDirectories(root)
        buckets = await readdir(root)
      } catch {
        continue
      }
      for (const entry of buckets) {
        if (entry === BUNDLES_DIR) {
          const bundled = await this.listBundlesMatching(root)
          for (const item of bundled) {
            if (seen.has(item.path)) continue
            seen.add(item.path)
            out.push(item)
          }
          continue
        }
        if (!BUCKET_NAME.test(entry)) continue
        const bucket = join(root, entry)
        let names: string[]
        try {
          await realDirectories(bucket)
          names = await readdir(bucket)
        } catch {
          continue
        }
        for (const name of names) {
          if (!WORKTREE_NAME.test(name)) continue
          const path = join(bucket, name)
          if (seen.has(path)) continue
          const found = await this.marked(path)
          if (!found) continue
          seen.add(path)
          const branch = 'branch' in found.layout.head ? shownName(found.layout.head.branch) : undefined
          out.push({
            name: this.worktreeNameOf(path, found.marker),
            path,
            ...(branch ? { branch } : {}),
            ...(found.marker.sessionId ? { sessionId: found.marker.sessionId } : {}),
            existingBranch: found.marker.existingBranch === true,
            private: found.marker.private === true,
            ...(found.marker.bundleId ? { bundleId: found.marker.bundleId } : {}),
            ...(found.marker.workspaceId ? { workspaceId: found.marker.workspaceId } : {}),
            ...(found.marker.folderId ? { folderId: found.marker.folderId } : {}),
            ...(found.marker.createdAt ? { createdAt: found.marker.createdAt } : {}),
          })
        }
      }
    }
    return out.sort((a, b) => b.name.localeCompare(a.name))
  }

  private async listBundlesMatching(
    root: string,
    commons?: ReadonlySet<string>,
    folderByCommon?: ReadonlyMap<string, { id: string; name: string; root: string }>,
  ): Promise<MarkedWorktree[]> {
    const bundlesRoot = join(root, BUNDLES_DIR)
    let projectBuckets: string[]
    try {
      await realDirectories(bundlesRoot)
      projectBuckets = await readdir(bundlesRoot)
    } catch {
      return []
    }
    const listed: MarkedWorktree[] = []
    for (const projBucket of projectBuckets) {
      if (!BUCKET_NAME.test(projBucket)) continue
      const projDir = join(bundlesRoot, projBucket)
      let bundleIds: string[]
      try {
        await realDirectories(projDir)
        bundleIds = await readdir(projDir)
      } catch {
        continue
      }
      for (const bundleId of bundleIds) {
        if (!WORKTREE_NAME.test(bundleId)) continue
        const bundleDir = join(projDir, bundleId)
        let slots: string[]
        try {
          await realDirectories(bundleDir)
          slots = await readdir(bundleDir)
        } catch {
          continue
        }
        for (const slot of slots) {
          if (!SLOT_NAME.test(slot)) continue
          const path = join(bundleDir, slot)
          const found = await this.marked(path)
          if (!found) continue
          const common = commonDirOf(found.layout)
          if (!common) continue
          const canonicalCommon = await canonicalPath(common).catch(() => resolve(common))
          if (commons && !commons.has(canonicalCommon) && !commons.has(common)) continue
          const info = folderByCommon?.get(canonicalCommon) ?? folderByCommon?.get(common)
          const branch = 'branch' in found.layout.head ? shownName(found.layout.head.branch) : undefined
          listed.push({
            name: this.worktreeNameOf(path, found.marker),
            path,
            ...(branch ? { branch } : {}),
            ...(found.marker.sessionId ? { sessionId: found.marker.sessionId } : {}),
            existingBranch: found.marker.existingBranch === true,
            private: found.marker.private === true,
            bundleId: found.marker.bundleId ?? bundleId,
            ...(found.marker.workspaceId ? { workspaceId: found.marker.workspaceId } : {}),
            folderId: found.marker.folderId ?? info?.id,
            folderName: info?.name ?? slot,
            ...(found.marker.createdAt ? { createdAt: found.marker.createdAt } : {}),
          })
        }
      }
    }
    return listed
  }

  private async listBucket(bucket: string, common: string, fallback?: { folderId: string; folderName: string }): Promise<MarkedWorktree[]> {
    let names: string[]
    try {
      await realDirectories(bucket)
      names = await readdir(bucket)
    } catch {
      return []
    }
    const canonicalTarget = await canonicalPath(common).catch(() => resolve(common))
    const listed: MarkedWorktree[] = []
    for (const name of names) {
      if (!WORKTREE_NAME.test(name)) continue
      const path = join(bucket, name)
      const found = await this.marked(path)
      if (!found) continue
      const foundCommon = commonDirOf(found.layout)
      if (!foundCommon) continue
      const canonicalFound = await canonicalPath(foundCommon).catch(() => resolve(foundCommon))
      if (foundCommon !== common && canonicalFound !== canonicalTarget) continue
      const branch = 'branch' in found.layout.head ? shownName(found.layout.head.branch) : undefined
      listed.push({
        name,
        path,
        ...(branch ? { branch } : {}),
        ...(found.marker.sessionId ? { sessionId: found.marker.sessionId } : {}),
        existingBranch: found.marker.existingBranch === true,
        private: found.marker.private === true,
        ...(found.marker.bundleId ? { bundleId: found.marker.bundleId } : {}),
        ...(found.marker.workspaceId ? { workspaceId: found.marker.workspaceId } : {}),
        ...((found.marker.folderId ?? fallback?.folderId) ? { folderId: found.marker.folderId ?? fallback?.folderId } : {}),
        ...(fallback?.folderName ? { folderName: fallback.folderName } : {}),
        ...(found.marker.createdAt ? { createdAt: found.marker.createdAt } : {}),
      })
    }
    return listed
  }

  /** The shared Git directory of a Latch worktree, as Git names it: the key delivery holds a repository by. */
  async common(path: string): Promise<string> {
    const found = await this.marked(path)
    if (!found || !this.git) throw new AppError(404, 'worktree-not-found', '找不到这个工作树，或它不是 Latch 新建的。')
    return gitCommonDir(this.git, found.layout).catch(() => {
      throw new AppError(500, 'worktree-read-failed', '没有读出这个工作树的状态，请稍后再试。')
    })
  }

  /** Whether a start is being made in this worktree, or it is being removed. */
  busy(path: string): 'starting' | 'removing' | undefined {
    return this.removing.has(path) ? 'removing' : this.unbound.has(path) ? 'starting' : undefined
  }

  removingWithin(cwd: string): boolean {
    for (const directory of this.removing.values()) if (isInsidePath(cwd, directory)) return true
    return false
  }

  /**
   * Why the branch Latch made (`own`, at `tip`) loses nothing when it goes. First a default branch that holds every commit
   * up to `tip`: exactly `main`, `master` or `init.defaultBranch`, locally or on a remote, or what a remote's `HEAD` names;
   * never a `latch/` branch or one of the same name, so pushing the branch alone (which can make it a new repository's
   * `HEAD`) never counts. Then the commit it started at, when it has no commits of its own. Undefined: no evidence.
   */
  private async mergedInto(
    git: GitReader,
    source: GitLayout,
    tip: string,
    own: { name: string; base?: string },
  ): Promise<BranchMerged | undefined> {
    const configured = (
      await git
        .run(source, ['config', '--get', 'init.defaultBranch'], { maxBytes: 4096, env: WRITE_ENV, exitCodes: [0, 1] })
        .catch(() => Buffer.from(''))
    )
      .toString('utf8')
      .trim()
    const names = new Set(['main', 'master', ...(BRANCH_NAME.test(configured) ? [configured] : [])])
    // On the full ref name, since a remote's own name may hold a slash: nothing named latch/ anywhere counts.
    const eligible = (ref: string) => /^refs\/(?:heads|remotes)\//u.test(ref) && !ref.includes('/latch/') && !ref.endsWith(`/${own.name}`)
    const listed = await git
      .run(
        source,
        [
          'for-each-ref',
          '--format=%(refname)%00%(objecttype)%00%(objectname)%00%(symref)',
          ...[...names].map(name => `refs/heads/${name}`),
          ...[...names, 'HEAD'].map(name => `refs/remotes/*/${name}`),
        ],
        { maxBytes: 1024 * 1024, env: WRITE_ENV },
      )
      .catch(() => Buffer.from(''))
    const refOids = new Map<string, string>()
    const refs = listed
      .toString('utf8')
      .split('\n')
      .flatMap(line => {
        const [ref = '', objectType = '', oid = '', symref = ''] = line.split('\0')
        if (ref && !symref && objectType === 'commit' && OID.test(oid)) refOids.set(ref, oid)
        const local = /^refs\/heads\/(.+)$/u.exec(ref)?.[1]
        if (local !== undefined) return names.has(local) && !symref ? [ref] : []
        const remote = /^refs\/remotes\/[^/]+\/(.+)$/u.exec(ref)?.[1]
        if (remote === 'HEAD') return symref.startsWith('refs/remotes/') ? [symref] : []
        return remote !== undefined && names.has(remote) && !symref ? [ref] : []
      })
      .filter(eligible)
    for (const ref of new Set(refs)) {
      try {
        const oid = refOids.get(ref) ?? (await git.commit(source, ref as `refs/${string}`))
        if (!oid) continue
        if (oid === tip) return { into: 'default', ref, oid }
        const outside = await git.run(source, ['rev-list', '--count', tip, '--not', oid], { maxBytes: 256, env: WRITE_ENV })
        if (outside.toString('utf8').trim() === '0') return { into: 'default', ref, oid }
      } catch {
        // A ref Git cannot read is no evidence either way: try the next one.
      }
    }
    if (!own.base || !OID.test(own.base)) return undefined
    if (tip !== own.base) {
      const outside = await git
        .run(source, ['rev-list', '--count', tip, '--not', own.base], { maxBytes: 256, env: WRITE_ENV })
        .catch(() => undefined)
      if (outside?.toString('utf8').trim() !== '0') return undefined
    }
    // The marker is only a claim (anything with a shell can rewrite it), and where it started may since be gone: the tip
    // must also be held by another ref, which the delete then verifies, so no commit is left reachable from the reflog alone.
    const holders = await git
      .run(
        source,
        [
          'for-each-ref',
          '--contains',
          tip,
          '--format=%(refname)%00%(objectname)%00%(symref)',
          'refs/heads/',
          'refs/remotes/',
          'refs/tags/',
        ],
        { maxBytes: 4 * 1024 * 1024, env: WRITE_ENV },
      )
      .catch(() => Buffer.from(''))
    for (const line of holders.toString('utf8').split('\n')) {
      const [ref = '', oid = '', symref = ''] = line.split('\0')
      if (!ref || symref || !OID.test(oid) || ref === `refs/heads/${own.name}` || ref.endsWith('/HEAD')) continue
      return { into: 'start', ref, oid }
    }
    return undefined
  }

  /**
   * The branch Latch made goes only when the dialog said so (`deleteBranch`), it is a plain ref (not symbolic), checked out
   * nowhere and still merged (`mergedInto`). One `update-ref --no-deref` transaction verifies the default branch is where
   * the check saw it and deletes the branch only at the commit the inspection saw, so neither can move in between.
   */
  private async dropBranch(
    git: GitReader,
    source: GitLayout,
    own: { name: string; tip: string; base?: string },
    knownMerged?: BranchMerged,
  ): Promise<boolean> {
    try {
      const ref = `refs/heads/${own.name}`
      const [symbolic, checkedOut, checkedMerged] = await Promise.all([
        git.run(source, ['for-each-ref', '--format=%(symref)', ref], { maxBytes: 64 * 1024, env: WRITE_ENV }),
        this.checkedOut(git, source),
        knownMerged ? Promise.resolve(knownMerged) : this.mergedInto(git, source, own.tip, own),
      ])
      if (symbolic.toString('utf8').trim() !== '') return false
      if (checkedOut.has(own.name)) return false
      if (!checkedMerged) return false
      const input = `verify ${checkedMerged.ref} ${checkedMerged.oid}\ndelete ${ref} ${own.tip}\n`
      await git.run(source, [...WRITE_CONFIG, 'update-ref', '--no-deref', '--stdin'], {
        input,
        maxBytes: 64 * 1024,
        env: WRITE_ENV,
      })
      return true
    } catch {
      return false
    }
  }

  /** After a restart: whether the branch Latch made for the worktree `name` is still in the repository of `sourcePath`. */
  async branchLeft(sourcePath: string, name: string): Promise<boolean | undefined> {
    const git = this.git
    const source = await readGitLayout(sourcePath)
    if (!git || !source || !WORKTREE_NAME.test(name)) return undefined
    return git
      .run(source, ['for-each-ref', '--format=%(refname)', `refs/heads/latch/${name}`], { maxBytes: 64 * 1024, env: WRITE_ENV })
      .then(
        out => out.toString('utf8').split('\n').includes(`refs/heads/latch/${name}`),
        () => undefined,
      )
  }

  /**
   * Which of these local branches would conflict if merged, two at a time: each pair merged in Git's object store
   * (`merge-tree --write-tree`), never in a work tree, by the restricted Git with every filter emptied, so no hook,
   * filter or checkout runs. Its new objects go to a temporary store that reads the repository's own as an alternate, so
   * the repository is left as it was. A branch with no commit of its own past the project's HEAD is not checked: Git
   * would call it clean for want of anything to merge. With a merge driver configured nothing is checked: it would be a
   * program the repository names.
   */
  async conflicts(sourcePath: string, branches: readonly string[]): Promise<BranchConflicts> {
    const git = this.git
    if (!git) return { skipped: 'no-git' }
    const source = await readGitLayout(sourcePath)
    const common = source && commonDirOf(source)
    if (!source || !common) return { skipped: 'not-repository' }
    let listing: Buffer
    try {
      listing = await this.config(git, source)
    } catch {
      return { skipped: 'failed' }
    }
    const names = listing.toString('utf8').split('\0')
    if (names.some(name => /^merge\.[\s\S]+\.driver$/u.test(name))) return { skipped: 'merge-driver' }
    let drivers: string[]
    try {
      drivers = readConfig(listing, false)
    } catch {
      return { skipped: 'failed' }
    }
    const store = await mkdtemp(join(tmpdir(), 'latch-merge-'))
    const env = {
      ...WRITE_ENV,
      ...filterOverrides(drivers),
      GIT_OBJECT_DIRECTORY: store,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(common, 'objects'),
    }
    const run = (args: string[], exitCodes: number[] = [0]) =>
      git.run(source, [...WRITE_CONFIG, ...args], { maxBytes: 1024 * 1024, env, exitCodes, timeoutMs: 20_000 })
    try {
      const head = await git.commit(source, 'HEAD').catch(() => undefined)
      if (!head) return { skipped: 'failed' }
      // Each branch's own commits: none past where it meets HEAD means nothing of it can be merged.
      const own: string[] = []
      const without: string[] = []
      for (const branch of branches) {
        if (!BRANCH_NAME.test(branch) || !(await this.validName(git, source, branch))) {
          without.push(branch)
          continue
        }
        const tip = await git.commit(source, `refs/heads/${branch}`).catch(() => undefined)
        const base = tip ? (await run(['merge-base', head, tip], [0, 1]).catch(() => undefined))?.toString('ascii').trim() : undefined
        if (!tip || !base || base === tip) without.push(branch)
        else own.push(branch)
      }
      const pairs: BranchConflictPair[] = []
      for (let at = 0; at < own.length; at++)
        for (let next = at + 1; next < own.length; next++) {
          const [a, b] = [own[at]!, own[next]!]
          const out = await run(
            ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', `refs/heads/${a}`, `refs/heads/${b}`],
            [0, 1],
          )
          // `<tree>\0<path>\0…\0`: the conflicted paths follow the tree, each once.
          const files = [
            ...new Set(
              out
                .toString('utf8')
                .split('\0')
                .slice(1)
                .filter(path => path.length > 0 && path.length <= 1024),
            ),
          ]
          if (files.length) pairs.push({ a, b, files: files.slice(0, 20) })
        }
      return { checked: own, without, pairs }
    } catch {
      return { skipped: 'failed' }
    } finally {
      await rm(store, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** A setup command is never authorized by a marker alone. This process must still own this exact fresh start. */
  async freshForSetup(tree: Worktree, workspaceId: string, requestId: string): Promise<boolean> {
    if (this.unbound.get(tree.path)?.workspaceId !== workspaceId || this.requestOf.get(tree.path) !== requestId) return false
    const { found, facts, own } = await this.inspect(tree.path, 'summary')
    return (
      found.marker.workspaceId === workspaceId
      && !found.marker.sessionId
      && found.marker.request === sha256Hex(requestId)
      && found.marker.base === tree.base
      && own?.tip === tree.base
      && facts.branch === tree.branch
      && facts.tier === 'pristine'
      && facts.ignored === 0
      && facts.files === 0
    )
  }

  /**
   * What removing a worktree would lose: uncommitted files (staged, unstaged, untracked), a short diffstat, and commits
   * not pushed. Read with the restricted Git, every filter driver emptied, so nothing the repository names runs.
   */
  async inventory(path: string, purpose: 'review' | 'preview' = 'review'): Promise<WorktreeInventory> {
    return (await this.inspect(path, purpose)).facts
  }

  /** Read-only lists have no discard action and must never receive a confirmation digest. */
  async summary(path: string) {
    const { files, ignored, includeIgnored, tier, unpushed } = (await this.inspect(path, 'summary')).facts
    return { files, ignored, includeIgnored, tier, unpushed }
  }

  private async inspect(path: string, purpose: 'review' | 'preview' | 'summary' = 'review') {
    const found = await this.marked(path)
    if (!found) throw new AppError(404, 'worktree-not-found', '找不到这个工作树，或它不是 Latch 新建的。')
    const git = this.git
    if (!git) throw new AppError(409, 'worktree-no-git', '这台电脑上找不到 Git。安装 Git（或 Xcode 命令行工具）后再试。')
    const common = commonDirOf(found.layout)
    const [source, configOutcome] = await Promise.all([
      common ? readGitLayout(dirname(common)) : Promise.resolve(undefined),
      this.config(git, found.layout).then(
        listing => ({ listing }),
        (error: unknown) => ({ error }),
      ),
    ])
    if (!common || !source || commonDirOf(source) !== common)
      throw refuse('worktree-source-missing', '找不到这个工作树所属的项目仓库，没有改动。')
    if ('error' in configOutcome) throw configOutcome.error
    const unreadable = () => new AppError(500, 'worktree-read-failed', '没有读出这个工作树的状态，请稍后再试。')
    const drivers = readConfig(configOutcome.listing, false)
    const env = { ...WRITE_ENV, ...filterOverrides(drivers) }
    const name = this.worktreeNameOf(path, found.marker)
    const head = 'branch' in found.layout.head ? found.layout.head.branch : undefined
    const own = found.marker.existingBranch ? undefined : `latch/${name}`
    const base = found.marker.base

    // Run independent status, submodule, module-data, and own-branch merge checks in parallel.
    const [statusBranch, submodules, rawModules, ownBranchState] = await Promise.all([
      (async () => {
        const status = await git
          .run(
            found.layout,
            [
              ...WRITE_CONFIG,
              'status',
              '--porcelain=v2',
              '-z',
              '--branch',
              '--untracked-files=all',
              // Removing the folder deletes ignored files too, so they are counted and confirmed like the rest.
              '--ignored=matching',
              '--no-renames',
              '--ignore-submodules=all',
            ],
            { maxBytes: 64 * 1024 * 1024, env },
          )
          .catch(() => {
            throw unreadable()
          })
        const counted = countStatus(status)
        const [scan, includeIgnored, stat, unpushed] = await Promise.all([
          scanFolders(path, counted, this.options.scanLimit ?? SCAN_LIMIT, purpose).catch(() => {
            throw unreadable()
          }),
          countUnmodifiedIncludeCopies(path, counted.ignoredFilePaths, counted.ignoredDirs, found.marker.copiedFiles),
          !counted.head
            ? Promise.resolve(undefined)
            : counted.staged === 0 && counted.unstaged === 0
              ? Promise.resolve({ insertions: 0, deletions: 0 })
              : git
                  .run(
                    found.layout,
                    [
                      ...WRITE_CONFIG,
                      'diff',
                      '--numstat',
                      '-z',
                      '--no-ext-diff',
                      '--no-textconv',
                      '--no-renames',
                      '--ignore-submodules=all',
                      'HEAD',
                      '--',
                    ],
                    { maxBytes: 16 * 1024 * 1024, env },
                  )
                  .then(numstat, () => undefined),
          !counted.upstream && counted.head
            ? git
                .run(
                  found.layout,
                  [
                    'rev-list',
                    '--count',
                    'HEAD',
                    '--not',
                    ...(head && BRANCH_NAME.test(head) ? [`--exclude=${head}`] : []),
                    '--branches',
                    '--remotes',
                    '--tags',
                  ],
                  { maxBytes: 256 },
                )
                .then(
                  bytes => {
                    const parsed = Number(bytes.toString('utf8').trim())
                    return Number.isSafeInteger(parsed) ? parsed : undefined
                  },
                  () => undefined,
                )
            : Promise.resolve(undefined),
        ])
        return { counted, scan, includeIgnored, stat, unpushed }
      })(),
      populatedSubmodules(git, found.layout, path).catch(() => {
        throw unreadable()
      }),
      moduleData(found.layout.gitdir).catch(() => ({ path: join(found.layout.gitdir, 'modules') })),
      (async () => {
        const ownTip = own === undefined ? undefined : await git.commit(source, `refs/heads/${own}`).catch(() => undefined)
        const ownBranch = ownTip !== undefined
        const merged = ownBranch
          ? await this.mergedInto(git, source, ownTip!, { name: own!, ...(base ? { base } : {}) }).catch(() => undefined)
          : undefined
        return { ownTip, ownBranch, merged }
      })(),
    ])
    const { counted, scan, includeIgnored, stat, unpushed } = statusBranch
    const { ownTip, ownBranch, merged } = ownBranchState
    const modules = submodules ? undefined : rawModules
    const ignoredFolders = [...scan.files].toSorted((a, b) => b[1] - a[1])
    const ignored = counted.ignoredFiles + ignoredFolders.reduce((sum, [, files]) => sum + files, 0)
    const shown = head ? shownName(head) : undefined
    const mergedView = merged
      ? merged.into === 'default'
        ? { into: 'default' as const, ref: shownName(merged.ref.replace(/^refs\/(?:heads|remotes)\//u, '')) ?? '…' }
        : { into: 'start' as const }
      : undefined
    const tier = classifyWorktreeTier({
      files: counted.files,
      ignored,
      includeIgnored,
      nested: scan.nested,
      tooLarge: scan.tooLarge,
      submodules,
      submoduleData: modules,
      ownBranch,
      atStart: Boolean(ownBranch && base && ownTip === base),
      merged: mergedView,
      ahead: counted.upstream ? counted.ahead : undefined,
      unpushed,
    })
    // Directory names hint at likely contents. They never change the tier or authorize an automatic removal.
    const generatedFolders =
      tier === 'dirty'
      && counted.files === 0
      && counted.ignoredFiles === 0
      && includeIgnored === 0
      && head
      && counted.head
      && (counted.upstream ? counted.ahead : unpushed) === 0
      && (ownBranch ? merged !== undefined : head !== own)
        ? scan.generatedFolders
        : undefined
    const listingDigest = sha256Hex(
      JSON.stringify([
        counted.listing.toSorted(),
        scan.digest,
        submodules,
        modules ?? null,
        generatedFolders,
        head,
        counted.head,
        tier,
        includeIgnored,
        ownTip,
        mergedView,
      ]),
    )
    const facts: WorktreeInventory = {
      name,
      ...(shown ? { branch: shown } : {}),
      ...(found.marker.folderId ? { folderId: found.marker.folderId } : {}),
      ...(found.bundle ? { folderName: basename(path) } : {}),
      ...(found.marker.bundleId ? { bundleId: found.marker.bundleId } : {}),
      staged: counted.staged,
      unstaged: counted.unstaged,
      untracked: counted.untracked,
      files: counted.files,
      ignored,
      ...(generatedFolders ? { generatedFolders } : {}),
      ...(includeIgnored > 0 ? { includeIgnored } : {}),
      ...(counted.ignoredExample ? { ignoredExample: counted.ignoredExample } : {}),
      ...(ignoredFolders.length
        ? {
            ignoredFolders: ignoredFolders
              .slice(0, 3)
              .flatMap(([folder, files]) => (shownName(folder) ? [{ path: shownName(folder)!, files }] : [])),
          }
        : {}),
      ...(scan.nested !== undefined ? { nested: shownName(scan.nested) ?? '…' } : {}),
      ...(scan.tooLarge !== undefined ? { tooLarge: shownName(scan.tooLarge) ?? '…' } : {}),
      ...(submodules ? { submodules } : {}),
      ...(modules ? { submoduleData: modules } : {}),
      // A preview with ignored files cannot authorize a discard. Only the full review binds versions.
      digest: ignored && scan.versions ? sha256Hex(listingDigest + scan.versions) : listingDigest,
      ...(ignored && purpose === 'preview' ? { previewOnly: true as const } : {}),
      ...(ignored && purpose === 'review' ? { listingDigest } : {}),
      ...(stat ? { insertions: stat.insertions, deletions: stat.deletions } : {}),
      ...(counted.upstream ? { upstream: counted.upstream, ahead: counted.ahead ?? 0 } : {}),
      ...(unpushed !== undefined ? { unpushed } : {}),
      ownBranch,
      ...(mergedView ? { merged: mergedView } : {}),
      tier,
    }
    return {
      found,
      git,
      source,
      drivers,
      facts,
      merged,
      own: ownBranch ? { name: own!, tip: ownTip!, ...(base ? { base } : {}) } : undefined,
    }
  }

  /**
   * Executes the validated removal of an already-inspected worktree under `this.removing`.
   * Shared by `remove()` and `removeAutoClean()` so auto-clean never pays a second full inspection pass.
   */
  private async removeInspected(
    path: string,
    inspected: Awaited<ReturnType<Worktrees['inspect']>>,
    input: {
      discard?: number
      digest?: string
      deleteBranch?: boolean
      audit: (facts: WorktreeInventory) => Promise<void>
    },
  ): Promise<{ facts: WorktreeInventory; branch: 'deleted' | 'kept' | 'none'; branchName?: string }> {
    const { git, source, drivers, facts, own, merged } = inspected
    if (facts.tooLarge !== undefined)
      throw refuse(
        'worktree-too-large',
        `工作树的 ${facts.tooLarge} 里文件太多，Latch 无法确认其中没有另一个 Git 仓库，没有移除。请核对目录内容，减少文件数量后重试。`,
        { folder: facts.tooLarge },
      )
    if (facts.nested !== undefined)
      throw refuse(
        'worktree-nested-repository',
        `工作树里的 ${facts.nested} 是另一个 Git 仓库，移除会删除它和它的提交，没有移除。请先在终端里移走或处理它。`,
        { folder: facts.nested },
      )
    if (facts.submodules)
      throw refuse(
        'worktree-submodules',
        `工作树里有 ${facts.submodules} 个已检出的子模块，移除会删除其中的改动，没有移除。请先在终端里，在工作树中运行 git submodule deinit --all。`,
      )
    if (facts.submoduleData)
      throw refuse(
        'worktree-submodule-data',
        `工作树的 Git 数据里还留着子模块的仓库（${facts.submoduleData.path}），移除工作树会删除它们和只在其中的提交，Latch 不替你删除，没有移除。请在终端里进入每个子模块仓库（git --git-dir=<仓库> log --all --reflog）确认需要的提交已推送，再运行 rm -rf '${facts.submoduleData.path}'，然后再移除。`,
        { folder: facts.submoduleData.path },
      )
    const discarded = facts.files + facts.ignored
    if (discarded > 0 && input.discard !== discarded)
      throw refuse('worktree-dirty', `工作树里有 ${discarded} 个未提交或被忽略的文件，确认丢弃后才能移除。`, {
        files: discarded,
      })
    // The confirmation names what was shown: anything changed since, and it is asked again.
    if ((discarded > 0 || input.digest !== undefined) && input.digest !== facts.digest)
      throw refuse('worktree-changed', '工作树里的文件在确认之后变了，请重新查看后再移除。', { files: discarded })
    await input.audit(facts)
    try {
      await git.run(source, [...WRITE_CONFIG, 'worktree', 'remove', ...(facts.files > 0 ? ['--force'] : []), path], {
        maxBytes: 64 * 1024,
        env: { ...WRITE_ENV, ...filterOverrides(drivers) },
        timeoutMs: CHECKOUT_TIMEOUT_MS,
      })
    } catch {
      throw new AppError(
        409,
        'worktree-remove-failed',
        'Git 没有移除这个工作树：它可能被锁定（git worktree lock）或有子模块，或在检查之后又有了改动。文件保持原样。',
      )
    }
    this.unbound.delete(path)
    const request = this.requestOf.get(path)
    if (request !== undefined) {
      this.requests.delete(request)
      this.bundleRequests.delete(request)
    }
    this.requestOf.delete(path)
    let branch: 'deleted' | 'kept' | 'none' = 'none'
    if (own) branch = input.deleteBranch === true && (await this.dropBranch(git, source, own, merged)) ? 'deleted' : 'kept'
    const parent = dirname(path)
    await rmdir(parent).catch(() => {})
    if (basename(dirname(dirname(parent))) === BUNDLES_DIR) {
      await rmdir(dirname(parent)).catch(() => {})
    }
    return { facts, branch, ...(own ? { branchName: own.name } : {}) }
  }

  /**
   * Removes a Latch worktree: `git worktree remove` without `--force` while it is clean; with uncommitted files only
   * when `discard` is exactly how many there are now, and then forced. `audit` is written first and nothing happens
   * when it throws. Then the branch Latch made goes only when `deleteBranch` says the dialog showed it going and it is
   * merged into a default branch (`dropBranch`); an existing branch that was checked out is never touched. The caller
   * has checked that no turn or delivery runs there.
   */
  async remove(
    path: string,
    input: {
      directory?: string
      discard?: number
      digest?: string
      deleteBranch?: boolean
      audit: (facts: WorktreeInventory) => Promise<void>
    },
  ): Promise<{ facts: WorktreeInventory; branch: 'deleted' | 'kept' | 'none'; branchName?: string }> {
    if (this.busy(path)) throw refuse('worktree-busy', '这个工作树正在开始会话或正在移除，等它结束后再试。')
    this.removing.set(path, input.directory ?? path)
    try {
      const inspected = await this.inspect(path)
      return await this.removeInspected(path, inspected, input)
    } finally {
      this.removing.delete(path)
    }
  }

  /**
   * Safe automated removal for zero-risk (`pristine`, or `merged-clean` when `allowMergedClean` is set) worktrees.
   * Re-inspects live state once under the removal lock and refuses unless every ignored file is an unmodified
   * `.worktreeinclude` copy, zero files are uncommitted, and no blocker exists. Never touches dirty or unmerged worktrees.
   */
  async removeAutoClean(
    path: string,
    input: {
      directory?: string
      allowMergedClean?: boolean
      deleteBranch?: boolean
      audit: (facts: WorktreeInventory) => Promise<void>
    },
  ): Promise<
    | { removed: true; facts: WorktreeInventory; branch: 'deleted' | 'kept' | 'none'; branchName?: string }
    | { removed: false; tier?: WorktreeCleanupTier }
  > {
    if (this.busy(path)) return { removed: false }
    this.removing.set(path, input.directory ?? path)
    try {
      const inspected = await this.inspect(path, 'summary').catch(() => undefined)
      if (!inspected) return { removed: false }
      const { facts } = inspected
      const allowed = facts.tier === 'pristine' || (input.allowMergedClean === true && facts.tier === 'merged-clean')
      if (!allowed) return { removed: false, tier: facts.tier }
      const totalDiscard = facts.files + facts.ignored
      const outcome = await this.removeInspected(path, inspected, {
        ...(totalDiscard > 0 ? { discard: totalDiscard, digest: facts.digest } : {}),
        deleteBranch: input.deleteBranch ?? (facts.ownBranch && facts.merged !== undefined),
        audit: input.audit,
      })
      return { removed: true, ...outcome }
    } finally {
      this.removing.delete(path)
    }
  }

  private config(git: GitReader, layout: GitLayout): Promise<Buffer> {
    return git
      .run(layout, [...WRITE_CONFIG, 'config', '--null', '--name-only', '--show-scope', '--list'], {
        maxBytes: 4 * 1024 * 1024,
        env: WRITE_ENV,
      })
      .catch((error: unknown) => {
        throw hookRefusal(error) ?? failed('读取 Git 配置')
      })
  }

  /** The source repository, its HEAD and filter drivers, and where the worktree may go; refusals before any write. */
  private async prepare(sourcePath: string) {
    const git = this.git
    if (!git) throw new AppError(409, 'worktree-no-git', '这台电脑上找不到 Git，没有新建工作树。安装 Git（或 Xcode 命令行工具）后再试。')
    const source = await readGitLayout(sourcePath)
    const common = source && commonDirOf(source)
    if (!source || !common)
      throw refuse('worktree-not-repository', '这个文件夹不是 Git 仓库的顶层文件夹，没有新建工作树。请选仓库的顶层文件夹再试。')
    const base = await git.commit(source, 'HEAD').catch((error: unknown) => {
      throw hookRefusal(error) ?? error
    })
    if (!base || !OID.test(base)) throw refuse('worktree-no-commit', '这个仓库还没有提交，没有新建工作树。先提交一次再试。')
    const drivers = readConfig(await this.config(git, source))

    const root = this.options.root
    if (!isAbsolute(root) || resolve(root) !== root) throw refuse('worktree-location', '工作树的位置不是一个完整的路径，没有新建工作树。')
    const repositories = [await canonicalPath(source.root), await canonicalPath(dirname(common))]
    const dataDir = await canonicalPath(this.options.dataDir).catch(() => resolve(this.options.dataDir))
    const avoid = await Promise.all((this.options.avoid ?? []).map(path => canonicalPath(path).catch(() => resolve(path))))
    // Checked on the path as given before anything is made, then on the real folder once it exists.
    const placed = (at: string) => {
      if (repositories.some(repository => isInsidePath(at, repository)))
        throw refuse('worktree-location', '工作树的位置在这个仓库里面，没有新建工作树。请换一个仓库之外的工作树位置。')
      if (isInsidePath(at, dataDir) || isInsidePath(dataDir, at))
        throw refuse('worktree-location', '工作树的位置与 Host 数据目录重叠，没有新建工作树。请换一个工作树位置。')
      if (avoid.some(path => isInsidePath(at, path) || isInsidePath(path, at)))
        throw refuse('worktree-location', '工作树的位置与 Latch 自己的目录重叠，没有新建工作树。请换一个工作树位置。')
    }
    await realDirectories(root)
    placed(root)
    return { git, source, common, base, drivers, root, placed }
  }

  /** The worktree an earlier Host process made for this request, found by its marker. */
  private async earlier(bucket: string, common: string, requestId: string): Promise<Worktree | undefined> {
    let names: string[]
    try {
      await realDirectories(bucket)
      names = await readdir(bucket)
    } catch {
      return undefined
    }
    const request = sha256Hex(requestId)
    for (const name of names) {
      if (!WORKTREE_NAME.test(name)) continue
      const found = await this.marked(join(bucket, name))
      if (found?.marker.request !== request || commonDirOf(found.layout) !== common) continue
      const head = 'branch' in found.layout.head && BRANCH_NAME.test(found.layout.head.branch) ? found.layout.head.branch : undefined
      return found.marker.existingBranch
        ? { path: join(bucket, name), branch: head ?? `latch/${name}`, base: '', copied: 0, existingBranch: true }
        : { path: join(bucket, name), branch: `latch/${name}`, base: '', copied: 0 }
    }
    return undefined
  }

  /**
   * After a start that definitively failed: the worktree made for it goes again while nothing was done in it, as Git
   * itself judges (no change to a tracked file, no untracked file). Its branch goes only while it names the commit it was
   * made at. A worktree a session owns, or one this request did not make, is never touched.
   */
  async discard(made: Worktree, requestId: string): Promise<boolean> {
    // A reused one was there before this start: it stays, without an owner, for the next start or 移除.
    if (made.reused) {
      this.requests.delete(requestId)
      this.unbound.delete(made.path)
      return false
    }
    const found = await this.marked(made.path)
    if (!found || found.marker.sessionId || found.marker.request !== sha256Hex(requestId) || !this.git) return false
    const common = commonDirOf(found.layout)
    const source = common && (await readGitLayout(dirname(common)))
    if (!source || commonDirOf(source) !== common) return false
    const git = this.git
    try {
      const drivers = readConfig(await this.config(git, found.layout))
      await git.run(source, [...WRITE_CONFIG, 'worktree', 'remove', made.path], {
        maxBytes: 64 * 1024,
        env: { ...WRITE_ENV, ...filterOverrides(drivers) },
      })
    } catch {
      this.requests.delete(requestId)
      this.unbound.delete(made.path)
      this.options.log(`会话没有开始，它的工作树里已有改动或无法检查，保留：${made.path}`)
      return false
    }
    this.requests.delete(requestId)
    this.unbound.delete(made.path)
    if (made.base && OID.test(made.base) && !made.existingBranch && !found.marker.existingBranch)
      await git
        .run(source, [...WRITE_CONFIG, 'update-ref', '-d', `refs/heads/${made.branch}`, made.base], { maxBytes: 64 * 1024, env: WRITE_ENV })
        .catch(() => this.options.log(`会话没有开始，工作树已移除，分支 ${made.branch} 保留。`))
    const parent = dirname(made.path)
    await rmdir(parent).catch(() => {})
    if (basename(dirname(dirname(parent))) === BUNDLES_DIR) {
      await rmdir(dirname(parent)).catch(() => {})
    }
    return true
  }

  private async ensureRoot(root: string, placed: (at: string) => void): Promise<void> {
    try {
      await mkdir(root, { recursive: true, mode: 0o700 })
    } catch {
      throw failed('新建工作树文件夹')
    }
    await realDirectories(root)
    placed(await canonicalPath(root))
    if (process.platform === 'darwin') {
      // Spotlight skips everything below a folder holding this file.
      try {
        await writeFile(join(root, '.metadata_never_index'), '', { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW })
      } catch {
        throw failed('新建工作树文件夹')
      }
    }
  }

  /** Performs the restricted `worktree add --no-checkout` -> marker write -> `reset --hard` -> `.worktreeinclude` sequence. */
  private async checkoutInto(input: {
    git: GitReader
    source: GitLayout
    common: string
    sourceDrivers: readonly string[]
    path: string
    branch: string
    base: string
    existing?: string
    requestId: string
    bundleId?: string
    workspaceId?: string
    folderId?: string
  }): Promise<Worktree> {
    const { git, source, common, sourceDrivers, path, branch, base, existing, requestId, bundleId, workspaceId, folderId } = input
    let added = false
    const rollback = async () => {
      const problems: string[] = []
      const registered = added || (await readGitLayout(path)) !== undefined
      let removed = false
      if (registered)
        removed = await git
          .run(source, [...WRITE_CONFIG, 'worktree', 'remove', '--force', '--force', path], {
            maxBytes: 64 * 1024,
            env: { ...WRITE_ENV, ...filterOverrides(sourceDrivers) },
          })
          .then(
            () => true,
            () => (problems.push('worktree remove'), false),
          )
      if (!removed) await rm(path, { recursive: true, force: true }).catch(() => problems.push('folder'))
      const tip = existing ? undefined : await git.commit(source, `refs/heads/${branch}`).catch(() => base)
      if (tip)
        await git
          .run(source, [...WRITE_CONFIG, 'update-ref', '-d', `refs/heads/${branch}`, base], { maxBytes: 64 * 1024, env: WRITE_ENV })
          .catch(() => problems.push('branch'))
      if (problems.length) {
        this.options.log(`新建工作树失败后没能完全撤销（${problems.join('、')}）：${path}，分支 ${branch}。`)
        return new AppError(500, 'worktree-rollback-failed', `新建工作树失败，也没能完全撤销：请检查 ${path} 与分支 ${branch}。`)
      }
      return undefined
    }

    try {
      try {
        const add = existing
          ? ['worktree', 'add', '--no-checkout', path, existing]
          : ['worktree', 'add', '--no-checkout', '-b', branch, path, base]
        await git.run(source, [...WRITE_CONFIG, ...add], {
          maxBytes: 64 * 1024,
          env: { ...WRITE_ENV, ...filterOverrides(sourceDrivers) },
        })
      } catch {
        throw failed('git worktree add')
      }
      added = true
      const layout = await readGitLayout(path)
      if (
        !layout
        || layout.root !== path
        || dirname(dirname(layout.gitdir)) !== common
        || !('branch' in layout.head)
        || layout.head.branch !== branch
      )
        throw failed('检查新工作树')
      const createdAt = (this.options.clock ?? Date.now)()
      const baseMarker = {
        version: 2 as const,
        request: sha256Hex(requestId),
        ...(existing ? { existingBranch: true as const } : { base }),
        ...(bundleId ? { bundleId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(folderId ? { folderId } : {}),
        ...(createdAt > 0 ? { createdAt } : {}),
      }
      try {
        await writeFile(join(layout.gitdir, MARKER_FILE), `${JSON.stringify(baseMarker)}\n`, {
          flag: 'wx',
          mode: 0o600,
        })
      } catch {
        throw failed('写入标记')
      }
      const drivers = readConfig(await this.config(git, layout))
      try {
        await git.run(layout, [...WRITE_CONFIG, 'reset', '--quiet', '--hard', '--no-recurse-submodules', base], {
          maxBytes: 1024 * 1024,
          env: { ...WRITE_ENV, ...filterOverrides(drivers) },
          timeoutMs: CHECKOUT_TIMEOUT_MS,
        })
      } catch {
        throw failed('检出文件')
      }
      await realDirectories(path)
      const { copied, copiedFiles } = await this.include(git, source, path)
      if (Object.keys(copiedFiles).length > 0) {
        await writeFileAtomic(join(layout.gitdir, MARKER_FILE), `${JSON.stringify({ ...baseMarker, copiedFiles })}\n`).catch(() => {})
      }
      const unfiltered = drivers.length ? await this.unfiltered(git, layout, drivers) : 0
      return {
        path,
        branch,
        base,
        copied,
        ...(unfiltered === undefined ? {} : { unfiltered }),
        ...(existing ? { existingBranch: true as const } : {}),
        ...(bundleId ? { bundleId } : {}),
        ...(folderId ? { folderId } : {}),
      }
    } catch (error) {
      const incomplete = await rollback()
      throw incomplete ?? error
    }
  }

  private async make(
    sourcePath: string,
    requestId: string,
    start: Exclude<WorktreeStart, { from: 'reuse' }>,
    meta?: { workspaceId?: string; folderId?: string },
  ): Promise<Worktree> {
    const { git, source, common, base: head, drivers: sourceDrivers, root, placed } = await this.prepare(sourcePath)
    const repository = bucketName(source.root)
    const buckets = this.roots().map(path => join(path, repository))
    // A retry can belong to a previously allocated checkout even after its root or branch changed.
    for (const bucket of buckets) {
      const known = await this.earlier(bucket, common, requestId)
      if (known) return known
    }
    const { commit: base, existing } = await this.resolve(git, source, start, head)
    await this.ensureRoot(root, placed)

    const bucket = join(root, repository)
    try {
      await mkdir(bucket, { mode: 0o700 })
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw failed('新建工作树文件夹')
    }
    await realDirectories(bucket)
    let path: string | undefined, branch: string | undefined
    for (let attempt = 0; attempt < ATTEMPTS && !path; attempt++) {
      const name = sessionFolderName(
        new Date((this.options.clock ?? Date.now)()),
        this.options.suffix?.() ?? randomBytes(2).toString('hex'),
      )
      if (!WORKTREE_NAME.test(name)) throw failed('命名')
      if (await git.commit(source, `refs/heads/latch/${name}`)) continue
      if (buckets.length > 1 && (await this.marked(join(buckets[1]!, name)))) continue
      try {
        // Without `recursive`: an entry of that name, whatever it is, is never reused.
        await mkdir(join(bucket, name), { mode: 0o755 })
      } catch (error) {
        if (codeOf(error) === 'EEXIST') continue
        throw failed('新建工作树文件夹')
      }
      path = join(bucket, name)
      branch = existing ?? `latch/${name}`
    }
    if (!path || !branch) {
      await rmdir(bucket).catch(() => {})
      throw failed('工作树名称连续重复')
    }
    try {
      return await this.checkoutInto({
        git,
        source,
        common,
        sourceDrivers,
        path,
        branch,
        base,
        ...(existing ? { existing } : {}),
        requestId,
        ...(meta?.workspaceId ? { workspaceId: meta.workspaceId } : {}),
        ...(meta?.folderId ? { folderId: meta.folderId } : {}),
      })
    } catch (error) {
      await rmdir(bucket).catch(() => {})
      throw error
    }
  }

  /** Finds a bundle already created for `requestId` under `<root>/bundles/<projectBucket>/`, for idempotent retries. */
  private async earlierBundle(
    projectBucket: string,
    folders: readonly ProjectFolder[],
    requestId: string,
    preflight: Awaited<ReturnType<Worktrees['preflightProject']>>['items'],
    preferredFolderId?: string,
  ): Promise<WorktreeBundle | undefined> {
    const request = sha256Hex(requestId)
    for (const root of this.roots()) {
      const projDir = join(root, BUNDLES_DIR, projectBucket)
      let bundleIds: string[]
      try {
        await realDirectories(projDir)
        bundleIds = await readdir(projDir)
      } catch {
        continue
      }
      for (const bundleId of bundleIds) {
        if (!WORKTREE_NAME.test(bundleId)) continue
        const bundleDir = join(projDir, bundleId)
        let slots: string[]
        try {
          await realDirectories(bundleDir)
          slots = await readdir(bundleDir)
        } catch {
          continue
        }
        const entriesByFolder = new Map<string, WorktreeBundleEntry>()
        for (const slot of slots) {
          if (!SLOT_NAME.test(slot)) continue
          const slotPath = join(bundleDir, slot)
          const found = await this.marked(slotPath)
          if (!found || found.marker.request !== request || !found.marker.folderId) continue
          const item = preflight.find(candidate => candidate.folderId === found.marker.folderId)
          if (!item?.prepared || commonDirOf(found.layout) !== item.prepared.common || entriesByFolder.has(item.folderId))
            throw conflictingRequest()
          const head = 'branch' in found.layout.head && BRANCH_NAME.test(found.layout.head.branch) ? found.layout.head.branch : undefined
          entriesByFolder.set(found.marker.folderId, {
            path: slotPath,
            branch: head ?? `latch/${bundleId}`,
            base: found.marker.base ?? '',
            copied: 0,
            bundleId,
            folderId: found.marker.folderId,
            folderName: item.name,
            sourcePath: item.sourcePath,
            ...(found.marker.existingBranch ? { existingBranch: true as const } : {}),
          })
        }
        if (!entriesByFolder.size) continue
        const readyItems = preflight.filter(item => item.status === 'ready')
        if (entriesByFolder.size !== readyItems.length) throw conflictingRequest()
        const rawEntries = readyItems.map(item => entriesByFolder.get(item.folderId)!)
        return this.bundleView(bundleId, folders, preflight, entriesByFolder, rawEntries, preferredFolderId)
      }
    }
    return undefined
  }

  private bundleView(
    bundleId: string,
    folders: readonly ProjectFolder[],
    preflight: Awaited<ReturnType<Worktrees['preflightProject']>>['items'],
    entriesByFolder: ReadonlyMap<string, WorktreeBundleEntry>,
    entries: WorktreeBundleEntry[],
    preferredFolderId?: string,
  ): WorktreeBundle {
    const mapped = folders.map(folder => {
      const info = preflight.find(item => item.folderId === folder.id)
      const direct = entriesByFolder.get(folder.id)
      if (direct) return { id: folder.id, path: direct.path }
      if (info?.status === 'shared-repo' && info.sharedWith) {
        const parent = entriesByFolder.get(info.sharedWith)
        if (parent) {
          return { id: folder.id, path: info.relativePath ? join(parent.path, info.relativePath) : parent.path }
        }
      }
      return { id: folder.id, path: folder.path }
    })
    // The project bucket and repository deduplication stay stable. Only the session view changes order.
    const selected = preferredFolderId ? mapped.find(folder => folder.id === preferredFolderId) : undefined
    const entry = selected
      ? (entriesByFolder.get(selected.id) ?? entriesByFolder.get(preflight.find(item => item.folderId === selected.id)?.sharedWith ?? ''))
      : undefined
    return {
      bundleId,
      primaryPath: (selected ?? mapped[0]!).path,
      folders: selected ? [selected, ...mapped.filter(folder => folder !== selected)] : mapped,
      entries: entry ? [entry, ...entries.filter(item => item !== entry)] : entries,
    }
  }

  private async makeBundle(
    workspaceId: string,
    project: readonly ProjectFolder[],
    requestId: string,
    start: Exclude<WorktreeStart, { from: 'reuse' }>,
    preferredFolderId?: string,
  ): Promise<WorktreeBundle> {
    const folders = start.from === 'selected-head' ? selectedWorktreeFolders(project, start) : project
    if (preferredFolderId && !folders.some(folder => folder.id === preferredFolderId)) throw selectionChanged()
    // Check before creating even the root directory. An excluded repository cannot be used for the selected checkouts.
    if (start.from === 'selected-head' && project.some(folder => isInsidePath(this.options.root, folder.path)))
      throw refuse('worktree-location', '工作树的位置在项目文件夹内，没有新建工作树。请换一个项目之外的工作树位置。')
    // Check the entire project for nested and shared repositories, but never map a deselected root to its source path.
    const { items } = await this.preflightProject(project, start.from === 'selected-head' ? start.folderIds : undefined)
    const ready = items.filter(item => item.status === 'ready' && item.prepared)
    if (start.from === 'selected-head' && ready.length !== folders.length) throw selectionChanged()
    if (!ready.length) {
      const blocked = items.find(item => item.status === 'blocked')
      if (blocked?.reason) throw refuse('worktree-project-blocked', blocked.reason)
      throw refuse('worktree-not-repository', '这个项目里没有可用的 Git 仓库文件夹，没有新建工作树。')
    }
    const blocked = items.find(item => item.status === 'blocked')
    if (blocked) {
      throw refuse(
        'worktree-project-blocked',
        `项目中的「${escapeSecurityText(blocked.name)}」无法创建工作树：${blocked.reason ?? '仓库状态不符合要求'}`,
      )
    }

    const projectBucket = projectBucketName(workspaceId, project[0].path)
    const earlier = await this.earlierBundle(projectBucket, folders, requestId, items, preferredFolderId)
    if (earlier) return earlier

    // Resolve start points across every ready repo BEFORE touching disk.
    let verifiedTargetFolderId: string | undefined
    if (start.from === 'verified-head') {
      const targetItem = items.find(item => item.folderId === start.folderId)
      const resolvedId =
        targetItem?.status === 'ready' ? targetItem.folderId : targetItem?.status === 'shared-repo' ? targetItem.sharedWith : undefined
      if (!resolvedId || !ready.some(item => item.folderId === resolvedId)) {
        throw refuse('worktree-folder-missing', '目标项目的指定仓库目录已不存在或不是可用的 Git 仓库，请重新确认。')
      }
      verifiedTargetFolderId = resolvedId
    }
    const resolved = new Map<string, { commit: string; existing?: string }>()
    for (let index = 0; index < ready.length; index += 1) {
      const item = ready[index]!
      const prep = item.prepared!
      // For `head` (the common multi-repo case), each repo starts from its own HEAD on the shared `latch/<bundleId>` branch.
      // For `verified-head`, verify and pin the exact confirmed folder's commit while sibling repos start from their HEAD.
      // For `pr` / `commit` / `branch`, apply to primary repo (and other repos when matching ref exists; otherwise fail clearly for explicit branch/commit).
      const targetStart: Exclude<WorktreeStart, { from: 'reuse' }> =
        start.from === 'verified-head'
          ? item.folderId === verifiedTargetFolderId
            ? start
            : { from: 'head' }
          : start.from === 'pr' && index > 0
            ? { from: 'head' }
            : start
      resolved.set(item.folderId, await this.resolve(prep.git, prep.source, targetStart, prep.base))
    }

    const root = ready[0]!.prepared!.root
    await this.ensureRoot(root, at => {
      for (const item of ready) item.prepared!.placed(at)
    })
    const bundlesRoot = join(root, BUNDLES_DIR)
    try {
      await mkdir(bundlesRoot, { mode: 0o700 })
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw failed('新建工作树文件夹')
    }
    await realDirectories(bundlesRoot)

    const projDir = join(bundlesRoot, projectBucket)
    try {
      await mkdir(projDir, { mode: 0o700 })
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw failed('新建工作树文件夹')
    }
    await realDirectories(projDir)

    let bundleId: string | undefined
    let bundleDir: string | undefined
    for (let attempt = 0; attempt < ATTEMPTS && !bundleId; attempt++) {
      const candidate = sessionFolderName(
        new Date((this.options.clock ?? Date.now)()),
        this.options.suffix?.() ?? randomBytes(2).toString('hex'),
      )
      if (!WORKTREE_NAME.test(candidate)) throw failed('命名')
      let collision = false
      for (const item of ready) {
        if (await item.prepared!.git.commit(item.prepared!.source, `refs/heads/latch/${candidate}`)) {
          collision = true
          break
        }
      }
      if (collision) continue
      try {
        await mkdir(join(projDir, candidate), { mode: 0o755 })
      } catch (error) {
        if (codeOf(error) === 'EEXIST') continue
        throw failed('新建工作树文件夹')
      }
      bundleId = candidate
      bundleDir = join(projDir, candidate)
    }
    if (!bundleId || !bundleDir) {
      await rmdir(projDir).catch(() => {})
      throw failed('工作树名称连续重复')
    }

    // Preflight deduplicated common directories. Allocate slot names in project order before starting concurrent Git.
    const takenSlots = new Set<string>()
    const created: WorktreeBundleEntry[] = []
    const entriesByFolder = new Map<string, WorktreeBundleEntry>()
    const checkout = async (item: (typeof ready)[number]): Promise<WorktreeBundleEntry> => {
      const prep = item.prepared!
      const startPoint = resolved.get(item.folderId)!
      const slotName = slotNameFor(item.sourcePath, takenSlots)
      const slotPath = join(bundleDir, slotName)
      try {
        await mkdir(slotPath, { mode: 0o755 })
      } catch {
        throw failed(`新建 ${item.name} 工作树目录`)
      }
      const branch = startPoint.existing ?? `latch/${bundleId}`
      const made = await this.checkoutInto({
        git: prep.git,
        source: prep.source,
        common: prep.common,
        sourceDrivers: prep.drivers,
        path: slotPath,
        branch,
        base: startPoint.commit,
        ...(startPoint.existing ? { existing: startPoint.existing } : {}),
        requestId,
        bundleId,
        workspaceId,
        folderId: item.folderId,
      })
      return {
        ...made,
        bundleId,
        folderId: item.folderId,
        folderName: item.name,
        sourcePath: item.sourcePath,
      }
    }
    try {
      for (let index = 0; index < ready.length; index += CHECKOUT_BATCH) {
        // A rejection must not release the project lock or start rollback while a sibling is still writing.
        const results = await Promise.allSettled(ready.slice(index, index + CHECKOUT_BATCH).map(checkout))
        let failure: PromiseRejectedResult | undefined
        for (const result of results) {
          if (result.status === 'fulfilled') {
            created.push(result.value)
            entriesByFolder.set(result.value.folderId, result.value)
          } else if (!failure || (result.reason instanceof AppError && result.reason.code === 'worktree-rollback-failed')) {
            // A sibling that needs manual cleanup takes precedence over an ordinary checkout failure.
            failure = result
          }
        }
        if (failure) throw failure.reason
      }
    } catch (error) {
      // Atomic reverse rollback of every already-created repository worktree in this bundle.
      let retained = false
      for (const entry of created.toReversed()) {
        if (!(await this.discard(entry, requestId).catch(() => false))) retained = true
      }
      await rmdir(bundleDir).catch(() => {})
      await rmdir(projDir).catch(() => {})
      if (retained)
        throw new AppError(500, 'worktree-rollback-failed', '新建工作树失败，部分工作树未移除。请在项目设置中检查保留的工作树。')
      throw error
    }

    return this.bundleView(bundleId, folders, items, entriesByFolder, created, preferredFolderId)
  }

  private async reuseBundle(
    workspaceId: string,
    folders: readonly ProjectFolder[],
    bundleId: string,
    requestId: string,
    held: ((sessionId: string | undefined, secret: boolean) => Promise<string | undefined>) | undefined,
    preferredFolderId?: string,
  ): Promise<WorktreeBundle> {
    const unknown = () => refuse('worktree-reuse-unknown', '找不到这个项目里由 Latch 新建、标记有效的这个工作树组，没有开始会话。')
    if (!WORKTREE_NAME.test(bundleId)) throw unknown()
    const { items } = await this.preflightProject(folders)
    const ready = items.filter(item => item.status === 'ready' && item.prepared)
    if (!ready.length) throw refuse('worktree-not-repository', '这个项目里没有可用的 Git 仓库文件夹，没有开始会话。')
    const listed = (await this.listProject(folders)).filter(entry => entry.bundleId === bundleId || entry.name === bundleId)
    if (!listed.length) throw unknown()

    const request = sha256Hex(requestId)
    const checked: Array<{ entry: MarkedWorktree; found: NonNullable<Awaited<ReturnType<Worktrees['marked']>>>; folderId: string }> = []
    const available = new Set<string>()
    for (const entry of listed) {
      const found = await this.marked(entry.path)
      if (!found) throw unknown()
      const folderId = entry.folderId ?? found.marker.folderId ?? ready[0].folderId
      const source = ready.find(item => item.folderId === folderId)?.prepared
      if (available.has(folderId) || !source || source.common !== commonDirOf(found.layout)) throw unknown()
      available.add(folderId)
      if (found.marker.request !== request) {
        if (this.unbound.has(entry.path) || this.removing.has(entry.path))
          throw refuse('worktree-reuse-busy', '这个工作树组正被另一次开始或移除使用，没有开始会话。')
        const reason = await held?.(found.marker.sessionId, found.marker.private === true)
        if (reason) throw refuse('worktree-reuse-held', reason)
      }
      checked.push({ entry, found, folderId })
    }

    // A selected or partially released bundle cannot bring the missing repositories back at their original paths.
    const partial = ready.some(item => !available.has(item.folderId)) || items.some(item => item.status === 'blocked')
    const included = partial ? folders.filter(folder => available.has(folder.id)) : folders
    if (preferredFolderId && !included.some(folder => folder.id === preferredFolderId)) throw unknown()
    const entries: WorktreeBundleEntry[] = []
    const entriesByFolder = new Map<string, WorktreeBundleEntry>()
    for (const { entry, found, folderId } of checked) {
      if (found.marker.request !== request) {
        const marker = {
          ...found.marker,
          version: 2 as const,
          request,
          ...(found.marker.private ? { private: true as const } : {}),
        }
        delete marker.sessionId
        await writeFileAtomic(join(found.layout.gitdir, MARKER_FILE), `${JSON.stringify(marker)}\n`).catch(() => {
          throw failed('写入标记')
        })
      }
      const head = 'branch' in found.layout.head && BRANCH_NAME.test(found.layout.head.branch) ? found.layout.head.branch : undefined
      const orig = folders.find(f => f.id === folderId)
      const built: WorktreeBundleEntry = {
        path: entry.path,
        branch: head ?? `latch/${bundleId}`,
        base: found.marker.base ?? '',
        copied: 0,
        reused: true,
        bundleId,
        folderId,
        folderName: orig ? basename(orig.path) : (entry.folderName ?? basename(entry.path)),
        sourcePath: orig?.path ?? entry.path,
        ...(found.marker.existingBranch ? { existingBranch: true as const } : {}),
      }
      entries.push(built)
      entriesByFolder.set(folderId, built)
    }
    return { ...this.bundleView(bundleId, included, items, entriesByFolder, entries, preferredFolderId), reused: true }
  }

  /**
   * `.worktreeinclude` at the source's top level, in gitignore syntax: the source's files it matches that Git also
   * ignores (`.env` and the like) are copied to the same paths. An existing file is kept; links are never followed.
   */
  private async include(git: GitReader, source: GitLayout, path: string): Promise<{ copied: number; copiedFiles: Record<string, string> }> {
    const file = join(source.root, INCLUDE_FILE)
    try {
      const info = await lstat(file)
      if (!info.isFile()) throw refuse('worktree-include', '.worktreeinclude 不是普通文件，没有新建工作树。请把它换成普通文件或删除它。')
      if (info.size > INCLUDE_FILE_LIMIT) throw refuse('worktree-include', '.worktreeinclude 超过 64 KB，没有新建工作树。')
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return { copied: 0, copiedFiles: {} }
      throw error
    }
    let listed: string[]
    try {
      const matched = await git.run(source, [...WRITE_CONFIG, 'ls-files', '-z', '--others', '--ignored', `--exclude-from=${file}`], {
        maxBytes: 16 * 1024 * 1024,
        env: WRITE_ENV,
        timeoutMs: CHECKOUT_TIMEOUT_MS,
      })
      const candidates = matched.toString('utf8').split('\0').filter(Boolean)
      if (candidates.length > INCLUDE_LIMIT) throw new GitError('output-limit')
      if (!candidates.length) return { copied: 0, copiedFiles: {} }
      const ignored = await git.run(source, [...WRITE_CONFIG, 'check-ignore', '-z', '--stdin'], {
        input: `${candidates.join('\0')}\0`,
        maxBytes: 16 * 1024 * 1024,
        env: WRITE_ENV,
        exitCodes: [0, 1],
      })
      listed = ignored.toString('utf8').split('\0').filter(Boolean)
    } catch (error) {
      if (error instanceof GitError && error.reason === 'output-limit')
        throw refuse('worktree-include', `.worktreeinclude 匹配的文件超过 ${INCLUDE_LIMIT} 个，没有新建工作树。请缩小它的范围。`)
      throw failed('读取 .worktreeinclude')
    }
    let copied = 0
    const copiedFiles: Record<string, string> = {}
    for (const name of listed) {
      const parts = name.split('/')
      if (isAbsolute(name) || parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) continue
      const digest = await this.copy(source.root, path, parts)
      if (digest !== undefined) {
        copied++
        if (Object.keys(copiedFiles).length < INCLUDE_RECORD_LIMIT && name.length <= 512) {
          copiedFiles[name] = digest
        }
      }
    }
    return { copied, copiedFiles }
  }

  /** One file, without following a link on either side; returns its SHA-256 when copied, or undefined when skipped. */
  private async copy(from: string, to: string, parts: readonly string[]): Promise<string | undefined> {
    for (let depth = 1; depth < parts.length; depth++) {
      const info = await lstat(join(from, ...parts.slice(0, depth))).catch(() => undefined)
      if (!info?.isDirectory()) return undefined
      const target = join(to, ...parts.slice(0, depth))
      const existing = await lstat(target).catch(() => undefined)
      if (existing && !existing.isDirectory()) return undefined
      if (!existing)
        await mkdir(target, { mode: 0o755 }).catch(error => {
          if (codeOf(error) !== 'EEXIST') throw failed(`复制 .worktreeinclude 列出的 ${parts.join('/')}`)
        })
      if ((await lstat(target)).isSymbolicLink()) return undefined
    }
    let input
    try {
      input = await open(join(from, ...parts), constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      if (codeOf(error) === 'ELOOP' || codeOf(error) === 'ENOENT') return undefined
      throw failed(`复制 .worktreeinclude 列出的 ${parts.join('/')}`)
    }
    try {
      const info = await input.stat()
      if (!info.isFile()) return undefined
      let output
      try {
        output = await open(
          join(to, ...parts),
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          info.mode & 0o777,
        )
      } catch (error) {
        if (codeOf(error) === 'EEXIST') return undefined
        throw failed(`复制 .worktreeinclude 列出的 ${parts.join('/')}`)
      }
      const hash = createHash('sha256')
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024)
        for (let read; (read = (await input.read(buffer, 0, buffer.length, null)).bytesRead);) {
          hash.update(buffer.subarray(0, read))
          await output.write(buffer, 0, read)
        }
      } catch {
        throw failed(`复制 .worktreeinclude 列出的 ${parts.join('/')}`)
      } finally {
        await output.close()
      }
      return hash.digest('hex')
    } finally {
      await input.close()
    }
  }

  /** How many tracked files name one of the emptied filter drivers: those stay as stored (LFS pointers, for one). */
  private async unfiltered(git: GitReader, layout: GitLayout, drivers: readonly string[]): Promise<number | undefined> {
    try {
      const files = await git.run(layout, [...WRITE_CONFIG, 'ls-files', '-z', '--cached'], { maxBytes: 32 * 1024 * 1024, env: WRITE_ENV })
      if (!files.length) return 0
      const attributes = await git.run(layout, [...WRITE_CONFIG, 'check-attr', '-z', '--stdin', 'filter'], {
        input: files.toString('utf8'),
        maxBytes: 64 * 1024 * 1024,
        env: WRITE_ENV,
      })
      // `<path> NUL filter NUL <value> NUL` per file.
      const fields = attributes.toString('utf8').split('\0')
      const named = new Set(drivers)
      let count = 0
      for (let at = 2; at < fields.length; at += 3) if (named.has(fields[at]!)) count++
      return count
    } catch {
      return undefined
    }
  }
}
