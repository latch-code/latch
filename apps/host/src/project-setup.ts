import { spawn } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { canonicalJson, containsSecret, sha256Hex } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import type { Worktree, Worktrees } from './worktrees.ts'
import type { WorkspaceRecord } from './config.ts'
import { ProtectedPaths, resolveRecorded, type FileRoot } from './files/resolve.ts'

const FILE = 'latch-worktree-setup.sh'
interface Sources {
  folders: readonly FileRoot[]
  guarded: readonly string[]
  home: string
  base: (source: string) => Promise<{ commit: string }>
}
type Prepared = { sha256: string; commit: string; sourceHash: string }
export type SetupInspection = Prepared | { unavailable: true } | undefined
export type SetupGrant = Prepared & { ownerHash: string }

/** Full bytes only, from the same bounded descriptor read as AGENTS.md. No symlinks or shell substitutions. */
async function readScript(root: FileRoot, guarded: readonly string[], home: string) {
  const resolved = await resolveRecorded(root.id, FILE, { roots: [root], protectedPaths: new ProtectedPaths(guarded), home })
  if (resolved.status === 'missing') return undefined
  if (
    resolved.status !== 'ok'
    || resolved.file.relativePath !== FILE
    || resolved.file.secret
    || resolved.file.size === 0
    || resolved.file.size !== resolved.file.head.byteLength
    || resolved.file.head.includes(0)
  )
    return null
  const text = new TextDecoder('utf-8', { fatal: true }).decode(resolved.file.head)
  if (containsSecret(text) || Buffer.byteLength(text) !== resolved.file.head.byteLength) return null
  return resolved.file.head
}
export async function inspectProjectSetup(
  root: FileRoot,
  guardedPaths: readonly string[],
  home: string,
): Promise<{ sha256: string } | { unavailable: true } | undefined> {
  const data = await readScript(root, guardedPaths, home).catch(() => null)
  return data === undefined ? undefined : data === null ? { unavailable: true as const } : { sha256: sha256Hex(data) }
}
export async function inspectSetupTarget({ folders, guarded, home, base }: Sources): Promise<SetupInspection> {
  const root = folders[0]
  if (!root) return
  const info = await inspectProjectSetup(root, guarded, home)
  if (!info || 'unavailable' in info) return info
  if (folders.length !== 1 || process.platform === 'win32') return { unavailable: true }
  const hasWorktreeInclude = await lstat(join(root.path, '.worktreeinclude'))
    .then(() => true)
    .catch((err: NodeJS.ErrnoException) => err?.code !== 'ENOENT')
  if (hasWorktreeInclude) return { unavailable: true }
  const { commit } = await base(root.path)
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit)) return { unavailable: true }
  return { ...info, commit, sourceHash: sha256Hex(canonicalJson([root.id, root.path])) }
}
export function setupOwner(deviceId: string, epoch: string | undefined) {
  return sha256Hex(canonicalJson([deviceId, epoch ?? null]))
}
export function setupMatches(approval: SetupGrant, inspected: SetupInspection, owner: string) {
  return (
    !!inspected
    && 'sha256' in inspected
    && approval.sha256 === inspected.sha256
    && approval.commit === inspected.commit
    && approval.sourceHash === inspected.sourceHash
    && approval.ownerHash === owner
  )
}
const stopped = () => new AppError(409, 'project-setup-failed', '工作树初始化未完成。请核对项目脚本和本机授权，检查已产生的文件后再试。')

const SAFE_SETUP_PATH = [
  ...new Set([dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']),
].join(':')

/** Noninteractive, no inherited shell, loader, proxy, package manager or credential environment. Never return output. */
function runApprovedScript(path: string, source: Uint8Array, authorize: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    authorize()
    const child = spawn('/bin/sh', ['-s'], {
      cwd: path,
      shell: false,
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: { PATH: SAFE_SETUP_PATH, LANG: 'C', GIT_TERMINAL_PROMPT: '0' },
    })
    let failed = false
    const stop = () => {
      failed = true
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
    }
    const deadline = setTimeout(stop, 30_000)
    const latest = setInterval(() => {
      try {
        authorize()
      } catch {
        stop()
      }
    }, 500)
    child.once('error', () => {
      failed = true
    })
    child.stdin.on('error', stop)
    child.once('close', code => {
      clearTimeout(deadline)
      clearInterval(latest)
      if (!failed && code === 0) resolve()
      else reject(stopped())
    })
    child.stdin.end(source)
  })
}

interface StartSetup {
  grant: SetupGrant
  project: WorkspaceRecord
  tree: Worktree
  guarded: readonly string[]
  home: string
  requestId: string
  worktrees: Pick<Worktrees, 'freshForSetup' | 'base'>
  validate: () => void
  pause: () => Promise<void>
  /** At-most-once reservation bound to the exact request, after the launch audit. */
  reserve: () => Promise<boolean>
  finish: () => Promise<void>
}
/** Only a fresh, empty and marked team checkout of the exact local project HEAD is eligible. */
export async function runTeamSetup(input: StartSetup, execute = runApprovedScript) {
  const { tree, project, grant, worktrees, guarded, home, validate } = input
  if (!tree.base || tree.existingBranch || tree.reused || tree.copied || tree.unfiltered || project.folders.length !== 1) return false
  validate()
  const root = project.folders[0]!
  const original = await inspectSetupTarget({ folders: project.folders, guarded, home, base: path => worktrees.base(path) })
  if (!setupMatches(grant, original, grant.ownerHash)) {
    await input.pause()
    return false
  }
  if (tree.base !== grant.commit) return false
  if ((await realpath(tree.path)) !== tree.path || !(await worktrees.freshForSetup(tree, project.id, input.requestId))) return false
  const contents = await readScript({ id: root.id, path: tree.path }, guarded, home)
  if (!contents || sha256Hex(contents) !== grant.sha256) return false
  validate()
  if (!(await input.reserve())) return true
  // The approval or files may have changed during the audit or the durable claim.
  if ((await realpath(tree.path)) !== tree.path || !(await worktrees.freshForSetup(tree, project.id, input.requestId))) throw stopped()
  validate()
  const latest = await inspectSetupTarget({ folders: project.folders, guarded, home, base: path => worktrees.base(path) })
  if (!setupMatches(grant, latest, grant.ownerHash)) {
    await input.pause()
    throw stopped()
  }
  validate()
  await execute(tree.path, contents, validate).catch(() => {
    throw stopped()
  })
  validate()
  await input.finish()
  return true
}
