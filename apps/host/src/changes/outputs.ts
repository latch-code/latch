// Lists the files created by a session's turns and removes chosen ones once verified unchanged since creation.
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath, rmdir, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import {
  isFileMention,
  type FileChange,
  type FileMention,
  type Message,
  type OutputsCleanupPreview,
  type OutputsCleanupResult,
  type OutputsCleanupSkipped,
  type SessionOutputFile,
  type SessionOutputsList,
} from '@latch-code/protocol'
import { AppError, type ProjectFolder } from '@latch-code/sdk'
import { canonicalJson } from '@latch-code/core/node-kit'
import { readGitLayout } from '../branch-reader.ts'
import { isOutputArtifact, OUTPUT_HASH_BYTES } from '../files/output-digest.ts'
import { isIgnoredPath } from '../files/ignore.ts'
import type { FileRoot, ManagedHomeAccess } from '../files/resolve.ts'
import { hasSecretContent, isSecretPath } from '../files/secrets.ts'
import { SNIFF_BYTES } from '../files/sniff.ts'
import { isInsidePath } from '../paths.ts'
import type { GitReader } from './git.ts'
import { hashHandle } from './objects.ts'
import { NAMED_FILE_LIMIT } from './records.ts'
import { removeFrom } from './restore.ts'
import { ProtectedIndex, fileKey, realRoots, signature } from './walk.ts'

const NOFOLLOW = constants.O_NOFOLLOW ?? 0

interface RecordedCreation {
  root: string
  path: string
  kind?: SessionOutputFile['kind']
  size?: number
  gitIgnored?: true
  sha256?: string
  edited?: true
  messageId: string
  turnIndex: number
  turnId?: string
}

interface VerifiedStep {
  root: FileRoot
  path: string
  size: number
  expectedHash: string
}

export type CleanupSelection = readonly FileMention[] | 'temporary'

export interface OutputsAuditPlan {
  sessionId: string
  remove: number
  skipped: number
  planHash: string
}

async function openGuard(
  sessionId: string,
  folders: readonly ProjectFolder[],
  protectedPaths: readonly string[],
  managedHome?: ManagedHomeAccess,
): Promise<{ guard: ProtectedIndex; roots: FileRoot[] }> {
  let guard: ProtectedIndex
  if (managedHome && folders.length === 1) {
    const single = await openRootPath(folders[0]!.path)
    if (single && (await managedHome.permits(sessionId, single)))
      guard = await ProtectedIndex.of(protectedPaths, { root: single, protectedAncestor: managedHome.protectedAncestor })
    else guard = await ProtectedIndex.of(protectedPaths)
  } else {
    guard = await ProtectedIndex.of(protectedPaths)
  }
  const roots = await realRoots(folders, guard)
  return { guard, roots }
}

async function openRootPath(path: string): Promise<string | undefined> {
  return realpath(path).catch(() => undefined)
}

function verifiedCreation(output: FileChange, message: Message): boolean {
  return (
    output.creationVerified === true
    && !message.outputsPending
    && !message.outputsUnavailable
    && (output.change === 'created' || (output.change === 'modified' && output.fresh === true))
  )
}

/** Old records remain visible; only a verified creation can carry a digest usable for cleanup. */
async function collectCreations(
  messages: readonly Message[],
  roots: readonly FileRoot[],
  git?: GitReader,
  selected?: ReadonlySet<string>,
): Promise<Map<string, RecordedCreation>> {
  const created = new Map<string, RecordedCreation>()
  let turnIndex = 0
  let currentTurnId: string | undefined
  for (const message of messages) {
    if (message.role === 'user' && !message.steered) {
      turnIndex += 1
      currentTurnId = message.turnId
      continue
    }
    if (!message.outputs?.length) continue
    for (const output of message.outputs) {
      const key = fileKey(output.root, output.path)
      if (selected && !selected.has(key)) continue
      if (!isFileMention({ root: output.root, path: output.path }) || isIgnoredPath(output.path)) continue
      if (output.change === 'deleted') {
        created.delete(key)
        continue
      }
      const isCreated = output.change === 'created' || output.fresh === true
      if (isCreated) {
        const sha256 = verifiedCreation(output, message) ? output.sha256 : undefined
        created.set(key, {
          root: output.root,
          path: output.path,
          ...(output.kind ? { kind: output.kind } : {}),
          ...(output.size !== undefined ? { size: output.size } : {}),
          ...(sha256 ? { sha256 } : {}),
          messageId: message.id,
          turnIndex: Math.max(1, turnIndex),
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
        })
      } else if (output.change === 'modified') {
        const previous = created.get(key)
        if (!previous) continue
        previous.edited = true
        delete previous.sha256
        if (output.size !== undefined) previous.size = output.size
      }
    }
  }
  // Classify the surviving candidates once, without looking up paths since deleted or outside the selection.
  if (git) {
    for (const root of roots) {
      const paths = [...created.values()].filter(file => file.root === root.id).map(file => file.path)
      if (!paths.length) continue
      const layout = await readGitLayout(root.path, { requireRealPath: true })
      if (!layout) continue
      const ignored = await git.ignoredPaths(layout, paths).catch(() => undefined)
      for (const path of ignored ?? []) created.get(fileKey(root.id, path))!.gitIgnored = true
    }
  }
  for (const [key, file] of created) if (!isOutputArtifact(file)) created.delete(key)
  return created
}

/** For session deletion, require the original ignored creation and its own digest. Any later edit withdraws it. */
async function temporaryCreations(messages: readonly Message[], roots: readonly FileRoot[], git?: GitReader) {
  const candidates = new Map<string, FileMention & { sha256: string }>()
  for (const message of messages) {
    if (message.outputsPending) throw new AppError(409, 'change-unavailable', '生成文件还在核对，请稍后重试。')
    for (const output of message.outputs ?? []) {
      const file = { root: output.root, path: output.path }
      if (!isFileMention(file) || isIgnoredPath(file.path)) continue
      const key = fileKey(file.root, file.path)
      if (verifiedCreation(output, message) && output.gitIgnored && output.sha256) {
        candidates.set(key, { ...file, sha256: output.sha256 })
      } else candidates.delete(key)
    }
  }
  const verified = new Map<string, FileMention & { sha256: string }>()
  for (const root of roots) {
    const paths = [...candidates.values()].filter(file => file.root === root.id).map(file => file.path)
    if (!paths.length) continue
    const layout = await readGitLayout(root.path)
    if (!layout) continue
    if (!git) throw new AppError(503, 'change-unavailable', '无法核对 Git 忽略规则，请重试。')
    const ignored = await git.ignoredPaths(layout, paths).catch(() => {
      throw new AppError(503, 'change-unavailable', '无法核对 Git 忽略规则，请重试。')
    })
    for (const path of ignored) {
      const key = fileKey(root.id, path)
      verified.set(key, candidates.get(key)!)
    }
  }
  return verified
}

type DiskState =
  | { status: 'missing' }
  | { status: 'secret' }
  | { status: 'too-large'; size: number }
  | { status: 'ok'; size: number; hash?: string }

/** Reads a candidate file through a non-following handle after checking every parent directory stays inside `root`. */
async function inspectOnDisk(
  root: FileRoot,
  relativePath: string,
  guard: ProtectedIndex,
  retained: { sha256?: string; size?: number },
): Promise<DiskState> {
  const parts = relativePath.split('/')
  let directory = root.path
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part)
    const info = await lstat(directory, { bigint: true }).catch(() => undefined)
    if (!info || !info.isDirectory() || info.isSymbolicLink() || guard.has(directory, info)) return { status: 'missing' }
  }
  const target = join(directory, parts.at(-1)!)
  const before = await lstat(target, { bigint: true }).catch(() => undefined)
  if (!before || !before.isFile() || before.isSymbolicLink() || guard.has(target, before)) return { status: 'missing' }
  if (await guard.paths.contains(target)) return { status: 'missing' }
  let handle: FileHandle
  try {
    handle = await open(target, constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return { status: 'missing' }
  }
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) return { status: 'missing' }
    const size = Number(info.size)
    const head = Buffer.alloc(Math.min(SNIFF_BYTES, size))
    if (head.length > 0) await handle.read(head, 0, head.length, 0)
    if (isSecretPath(relativePath, head) || hasSecretContent(head)) return { status: 'secret' }
    if (size > OUTPUT_HASH_BYTES) return { status: 'too-large', size }
    if (!retained.sha256 || (retained.size !== undefined && retained.size !== size)) return { status: 'ok', size }
    const hash = await hashHandle(handle, { size })
    const version = signature(info)
    if (!hash || signature(await handle.stat({ bigint: true })) !== version) return { status: 'ok', size }
    const named = await lstat(target, { bigint: true }).catch(() => undefined)
    if (!named || signature(named) !== version || (await realpath(target).catch(() => undefined)) !== target) return { status: 'missing' }
    return { status: 'ok', size, hash }
  } finally {
    await handle.close().catch(() => {})
  }
}

export async function listSessionOutputs(input: {
  sessionId: string
  folders: readonly ProjectFolder[]
  messages: readonly Message[]
  protectedPaths: readonly string[]
  managedHome?: ManagedHomeAccess
  git?: GitReader
}): Promise<SessionOutputsList> {
  const { guard, roots } = await openGuard(input.sessionId, input.folders, input.protectedPaths, input.managedHome)
  const creations = await collectCreations(input.messages, roots, input.git)
  const items = [...creations.values()]
  const inspected = new Array<{ item: (typeof items)[number]; disk?: Awaited<ReturnType<typeof inspectOnDisk>> }>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(8, Math.max(1, items.length)) }, async () => {
    while (true) {
      const index = nextIndex++
      if (index >= items.length) return
      const item = items[index]!
      const root = roots.find(entry => entry.id === item.root)
      if (!root) {
        inspected[index] = { item }
        continue
      }
      inspected[index] = { item, disk: await inspectOnDisk(root, item.path, guard, item) }
    }
  })
  await Promise.all(workers)
  const files: SessionOutputFile[] = []
  for (const entry of inspected) {
    const { item, disk } = entry
    if (!disk || disk.status === 'secret') continue
    const exists = disk.status === 'ok' || disk.status === 'too-large'
    const size = disk.status === 'ok' || disk.status === 'too-large' ? disk.size : item.size
    const matches = disk.status === 'ok' && item.sha256 !== undefined && disk.hash === item.sha256
    const changedSince = item.edited || (disk.status === 'ok' && item.sha256 !== undefined && disk.hash !== item.sha256)
    files.push({
      root: item.root,
      path: item.path,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(item.gitIgnored ? { gitIgnored: true as const } : {}),
      exists,
      ...(changedSince ? { changedSince: true as const } : {}),
      removable: matches,
      messageId: item.messageId,
      turnIndex: item.turnIndex,
      ...(item.turnId ? { turnId: item.turnId } : {}),
    })
  }
  return { files }
}

async function buildCleanupPlan(input: {
  sessionId: string
  folders: readonly ProjectFolder[]
  messages: readonly Message[]
  wanted: CleanupSelection
  protectedPaths: readonly string[]
  managedHome?: ManagedHomeAccess
  git?: GitReader
}): Promise<{
  guard: ProtectedIndex
  steps: VerifiedStep[]
  bytes: number
  skipped: number
  notRemoved: OutputsCleanupSkipped[]
  planHash: string
}> {
  const { guard, roots } = await openGuard(input.sessionId, input.folders, input.protectedPaths, input.managedHome)
  const creations =
    input.wanted === 'temporary'
      ? await temporaryCreations(input.messages, roots, input.git)
      : await collectCreations(input.messages, roots, input.git, new Set(input.wanted.map(file => fileKey(file.root, file.path))))
  const seen = new Set<string>()
  const steps: VerifiedStep[] = []
  const notRemoved: OutputsCleanupSkipped[] = []
  let skipped = 0
  let bytes = 0
  const skip = (file: FileMention, reason: OutputsCleanupSkipped['reason']) => {
    skipped += 1
    // The temporary selector never received these names from the device. Return only its verified removals.
    if (input.wanted === 'temporary') return
    if (notRemoved.length < NAMED_FILE_LIMIT) notRemoved.push({ root: file.root, path: file.path, reason })
  }

  for (const target of input.wanted === 'temporary' ? creations.values() : input.wanted) {
    const key = fileKey(target.root, target.path)
    if (seen.has(key)) continue
    seen.add(key)
    const recorded = creations.get(key)
    if (!recorded?.sha256) {
      skip(target, 'not-retained')
      continue
    }
    const root = roots.find(item => item.id === target.root)
    if (!root) {
      skip(target, 'folder-missing')
      continue
    }
    const disk = await inspectOnDisk(root, target.path, guard, recorded)
    if (disk.status === 'missing') continue
    if (disk.status === 'secret') {
      skip(target, 'secret')
      continue
    }
    if (disk.status === 'too-large') {
      skip(target, 'not-retained')
      continue
    }
    if (disk.hash !== recorded.sha256) {
      skip(target, 'changed-since')
      continue
    }
    steps.push({ root, path: target.path, size: disk.size, expectedHash: recorded.sha256 })
    bytes += disk.size
  }

  steps.sort((a, b) => a.root.id.localeCompare(b.root.id) || a.path.localeCompare(b.path))
  const files = steps.map(step => [step.root.id, step.path, step.expectedHash])
  const planHash = createHash('sha256')
    .update(canonicalJson(input.wanted === 'temporary' ? ['temporary', input.sessionId, files] : files))
    .digest('hex')

  return { guard, steps, bytes, skipped, notRemoved, planHash }
}

/** Removes newly-emptied parent directories inside `root` without touching symlinks, `.git` or `root` itself. */
async function pruneEmptyParents(steps: readonly VerifiedStep[], guard: ProtectedIndex, recheck?: () => void): Promise<void> {
  const candidates = new Map<string, { root: FileRoot; rel: string; depth: number }>()
  for (const step of steps) {
    const parts = step.path.split('/')
    for (let len = parts.length - 1; len >= 1; len--) {
      const rel = parts.slice(0, len).join('/')
      if (rel === '.git' || rel.startsWith('.git/')) continue
      candidates.set(fileKey(step.root.id, rel), { root: step.root, rel, depth: len })
    }
  }
  const ordered = [...candidates.values()].toSorted((a, b) => b.depth - a.depth || a.rel.localeCompare(b.rel))
  for (const { root, rel } of ordered) {
    const full = join(root.path, ...rel.split('/'))
    if (!isInsidePath(full, root.path) || full === root.path) continue
    const info: BigIntStats | undefined = await lstat(full, { bigint: true }).catch(() => undefined)
    if (!info || !info.isDirectory() || info.isSymbolicLink() || guard.has(full, info)) continue
    if ((await realpath(full).catch(() => undefined)) !== full || (await guard.paths.contains(full))) continue
    recheck?.()
    await rmdir(full).catch(() => {})
  }
}

function checkConfirmation(planHash: string, confirm: string): void {
  if (planHash !== confirm) throw new AppError(409, 'change-confirm-stale', '这些生成文件已变化，请重新确认。')
}

export async function previewOutputsCleanup(input: {
  sessionId: string
  folders: readonly ProjectFolder[]
  messages: readonly Message[]
  wanted: CleanupSelection
  page?: { offset: number; confirm: string }
  protectedPaths: readonly string[]
  managedHome?: ManagedHomeAccess
  git?: GitReader
}): Promise<OutputsCleanupPreview> {
  const plan = await buildCleanupPlan(input)
  if (input.page) checkConfirmation(plan.planHash, input.page.confirm)
  const offset = input.page?.offset ?? 0
  return {
    remove: plan.steps.length,
    bytes: plan.bytes,
    skipped: plan.skipped,
    planHash: plan.planHash,
    removes: plan.steps.slice(offset, offset + NAMED_FILE_LIMIT).map(step => ({ root: step.root.id, path: step.path })),
    notRemoved: plan.notRemoved,
  }
}

export async function cleanupOutputs(input: {
  sessionId: string
  folders: readonly ProjectFolder[]
  messages: readonly Message[]
  wanted: CleanupSelection
  confirm: string
  protectedPaths: readonly string[]
  managedHome?: ManagedHomeAccess
  git?: GitReader
  beforeWrite: (plan: OutputsAuditPlan) => Promise<void>
  /** Selected worktrees are removed as a unit against their own, still unchanged, inventory. */
  selectedWorktrees?: readonly string[]
  recheck?: () => void
  onRemoved?: (count: number) => void
}): Promise<OutputsCleanupResult> {
  const plan = await buildCleanupPlan(input)
  checkConfirmation(plan.planHash, input.confirm)
  const selected = input.selectedWorktrees
  const steps =
    input.wanted === 'temporary' && selected?.length
      ? plan.steps.filter(step => !selected.some(path => isInsidePath(step.root.path, path)))
      : plan.steps
  const skipped = plan.skipped + plan.steps.length - steps.length
  await input.beforeWrite({
    sessionId: input.sessionId,
    remove: steps.length,
    skipped,
    planHash: plan.planHash,
  })
  let removed = 0
  let removedBytes = 0
  const removedSteps: VerifiedStep[] = []
  for (const step of steps) {
    input.recheck?.()
    const unlinked = await removeFrom(
      step.root,
      step.path,
      plan.guard,
      async (handle, info) => {
        if (Number(info.size) !== step.size || step.size > OUTPUT_HASH_BYTES) return false
        const matches = (await hashHandle(handle, { size: step.size })) === step.expectedHash
        input.recheck?.()
        return matches
      },
      input.recheck,
    )
    if (!unlinked) continue
    removed += 1
    removedBytes += step.size
    if (input.wanted !== 'temporary') removedSteps.push(step)
    input.onRemoved?.(removed)
  }
  // The temporary preview establishes which files were created; their directories may predate the session.
  if (removedSteps.length) await pruneEmptyParents(removedSteps, plan.guard, input.recheck)
  return {
    removed,
    bytes: removedBytes,
    skipped,
    notRemoved: plan.notRemoved,
  }
}
