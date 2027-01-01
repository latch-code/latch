import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type {
  LatchWorktree,
  OutputsCleanupPreview,
  TaskDetail,
  TaskSummary,
  WorktreeBase,
  WorktreeBundleInventory,
  WorktreeInventory,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { findGit, GitReader } from '../src/changes/git.ts'
import { Worktrees } from '../src/worktrees.ts'
import type { LaunchTerminal } from '../src/terminal/helper.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const git = findGit()
const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
})

const SLOW = { timeout: 15_000 }

/**
 * A Host whose only Qwen Code is the fake agent in its own directory, and a project that is a Git repository with a
 * committed `.qwen/settings.json`, an uncommitted change to it and an untracked file.
 */
async function fixture(agentEnv: Record<string, string> = {}, hostOptions: TestHostOptions = {}) {
  const bin = await realpath(await mkdtemp(join(tmpdir(), 'latch-worktree-bin-')))
  onTestFinished(() => rm(bin, { recursive: true, force: true }))
  const log = join(bin, 'agent.log')
  const exports = Object.entries({
    FAKE_ACP_CONFIG: 'options',
    FAKE_ACP_MODES: 'plan,default,auto-edit,auto,yolo',
    FAKE_ACP_INITIAL_MODE: 'default',
    FAKE_ACP_LOG: log,
    ...agentEnv,
  }).map(([key, value]) => `${key}='${value}'`)
  await writeFile(
    join(bin, 'qwen'),
    ['#!/bin/sh', `export ${exports.join(' ')}`, `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`].join('\n'),
  )
  await chmod(join(bin, 'qwen'), 0o755)
  // Only this directory: no agent installed on the computer running the test is ever found or run.
  const agentOnly: TestHostOptions = {
    demo: false,
    commandDirectories: () => [bin],
    detectPreset: preset => (preset.id === 'qwen' ? { found: true, path: join(bin, 'qwen') } : { found: false }),
  }
  const t = await startTestHost({ ...agentOnly, ...hostOptions })
  hosts.push(t)
  const project = join(t.root, 'project')
  await mkdir(project)
  const run = (...args: string[]) =>
    execFileSync(git!, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
      cwd: project,
      env: { PATH: process.env.PATH, HOME: t.root, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    }).toString('utf8')
  run('init', '-q')
  await mkdir(join(project, '.qwen'))
  await writeFile(join(project, '.qwen', 'settings.json'), '{"committed":true}\n')
  await writeFile(join(project, 'a.txt'), 'one\n')
  run('add', '-A')
  run('commit', '-qm', 'first')
  await writeFile(join(project, '.qwen', 'settings.json'), '{"committed":false}\n')
  await writeFile(join(project, 'new.txt'), 'untracked\n')
  const owner = await t.enroll({ listener: 'unix' })
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: { id: 'qwen', name: 'Qwen Code', presetId: 'qwen', command: 'qwen', args: ['--acp'], env: {} },
  })
  const { workspace } = (await (await owner.addFolders({ paths: [project] })).json()) as {
    workspace: { id: string; folders: Array<{ id: string }> }
  }
  const start = (device: TestDevice, body: Record<string, unknown> = {}) =>
    device.request('tasks', {
      method: 'POST',
      body: {
        prompt: 'hello',
        requestId: randomUUID(),
        mode: 'agent',
        harnessId: 'qwen',
        workspaceId: workspace.id,
        worktree: true,
        ...body,
      },
    })
  const audits = async () =>
    (await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; detail?: Record<string, unknown> })
  const worktreeRoot = join(await realpath(t.root), 'worktrees')
  const leftovers = async () => {
    const buckets = existsSync(worktreeRoot) ? (await readdir(worktreeRoot)).filter(name => name !== '.metadata_never_index') : []
    return { buckets, branches: run('for-each-ref', '--format=%(refname)', 'refs/heads').trim().split('\n') }
  }
  return {
    t,
    owner,
    project,
    run,
    start,
    workspaceId: workspace.id,
    folderId: workspace.folders[0]!.id,
    audits,
    worktreeRoot,
    leftovers,
    log,
    agentOnly,
  }
}

async function multiProject(extraFolders = 0) {
  const f = await fixture()
  const repo1 = join(f.t.root, 'repo-one')
  const repo2 = join(f.t.root, 'repo-two')
  const docs = join(f.t.root, 'plain-docs')
  await mkdir(repo1, { recursive: true })
  await mkdir(repo2, { recursive: true })
  await mkdir(docs, { recursive: true })
  for (const [dir, file] of [
    [repo1, 'web.txt'],
    [repo2, 'api.txt'],
  ] as const) {
    const runRepo = (...args: string[]) =>
      execFileSync(git!, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: f.t.root, GIT_CONFIG_NOSYSTEM: '1' },
        stdio: 'pipe',
      }).toString('utf8')
    runRepo('init', '-q')
    await writeFile(join(dir, file), 'v1\n')
    runRepo('add', '-A')
    runRepo('commit', '-qm', `init ${file}`)
  }

  const paths = [repo1, repo2, docs]
  for (let i = 0; i < extraFolders; i++) {
    const path = join(f.t.root, `reference-${i}`)
    await mkdir(path)
    paths.push(path)
  }
  const addRes = await f.owner.addFolders({ paths, name: 'multi-proj' })
  expect(addRes.status).toBe(201)
  const {
    workspace: multiWs,
  }: {
    workspace: { id: string; folders: Array<{ id: string; name: string; branch?: string }> }
  } = await addRes.json()
  expect(multiWs.folders).toHaveLength(paths.length)
  return { f, multiWs }
}

const summaryOf = async (owner: TestDevice, sessionId: string) => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary

describe.skipIf(!git)('sessions in a new worktree', () => {
  it.each([false, true])('does not invalidate a selected worktree by cleaning its temporary files first (changed=%s)', async changed => {
    const f = await fixture()
    await writeFile(join(f.project, '.gitignore'), 'test-results/\n')
    f.run('add', '.gitignore')
    f.run('commit', '-qm', 'ignore test results')
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const task = `tasks/${sessionId}`
    const detail = structuredClone(await f.t.host.bridge.detail(sessionId))
    const root = detail.summary.cwd!
    const path = 'test-results/result.txt'
    const sha256 = createHash('sha256').update('temporary').digest('hex')
    await mkdir(join(root, 'test-results'))
    await writeFile(join(root, path), 'temporary')
    await writeFile(join(root, 'test-results', 'other.txt'), 'other')
    const last = detail.messages.at(-1)!
    delete last.outputsPending
    last.outputs = [
      { root: detail.summary.folders?.[0]?.id ?? 'default', path, change: 'created', sha256, gitIgnored: true, creationVerified: true },
    ]
    const mocked = vi.spyOn(f.t.host.bridge, 'detail').mockResolvedValue(detail)
    onTestFinished(() => mocked.mockRestore())
    const preview = await f.owner.json<OutputsCleanupPreview>(`${task}/outputs/cleanup/preview`, {
      method: 'POST',
      body: { scope: 'temporary' },
    })
    expect(preview.remove).toBe(1)
    const slot = (await f.owner.json<WorktreeBundleInventory>(`${task}/worktrees`)).slots[0]!
    const inv = slot.inventory!
    expect(inv.ignored).toBe(2)
    if (changed) await writeFile(join(root, 'test-results', 'other.txt'), 'changed')
    const body = {
      temporaryOutputs: { confirm: preview.planHash, requestId: randomUUID() },
      worktree: {
        mode: 'selected',
        requestId: randomUUID(),
        slots: [{ folderId: slot.folderId, discard: inv.ignored, digest: inv.digest }],
      },
    }
    if (!changed) {
      // Fail after cleanup has deferred this file to its worktree, leaving the session available for a retry.
      const interrupted = vi.spyOn(f.t.host.bridge, 'remove').mockImplementationOnce(async (_id, options) => {
        await options?.beforeDelete?.()
        throw new Error('interrupted')
      })
      const first = await f.owner.request(task, { method: 'DELETE', body })
      interrupted.mockRestore()
      expect(await first.json()).toMatchObject({ temporaryOutputsRemoved: 0 })
      const conflict = await f.owner.request(task, { method: 'DELETE', body: { temporaryOutputs: body.temporaryOutputs } })
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toMatchObject({ error: 'request-conflict' })
      expect(await readFile(join(root, path), 'utf8')).toBe('temporary')
    }
    const result = await f.owner.json<{ worktrees: { removedCount: number; keptCount: number } }>(task, { method: 'DELETE', body })
    expect(result.worktrees).toMatchObject(changed ? { removedCount: 0, keptCount: 1 } : { removedCount: 1, keptCount: 0 })
    expect(existsSync(root)).toBe(changed)
    expect((await f.audits()).filter(entry => entry.action === 'change.outputs-clean')).toHaveLength(1)
    if (changed) expect(await readFile(join(root, path), 'utf8')).toBe('temporary')
  })

  it('starts in a worktree beside the start directory, fingerprinted on its own configuration, and keeps the project', async () => {
    const f = await fixture()
    const head = f.run('rev-parse', 'HEAD').trim()
    expect(await f.owner.json(`workspaces/${f.workspaceId}/worktree`)).toEqual({
      branch: 'main',
      commit: head,
      branches: [{ name: 'main', commit: head, checkedOut: true }],
    })

    const requestId = randomUUID()
    const response = await f.start(f.owner, { requestId })
    expect(response.status).toBe(201)
    const { sessionId } = (await response.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const summary: TaskSummary = await summaryOf(f.owner, sessionId)
    expect(summary.workspaceId).toBe(f.workspaceId)
    expect(summary.worktree?.branch).toMatch(/^latch\/\d{8}-[0-9a-f]{4}$/u)
    expect(summary.branch).toBe(summary.worktree!.branch)
    expect(summary.cwd!.startsWith(`${f.worktreeRoot}/project-`)).toBe(true)
    // Committed files only: the uncommitted change and the untracked file stay in the project folder.
    expect(await readFile(join(summary.cwd!, '.qwen', 'settings.json'), 'utf8')).toBe('{"committed":true}\n')
    expect(existsSync(join(summary.cwd!, 'new.txt'))).toBe(false)
    expect(f.run('status', '--porcelain')).toBe(' M .qwen/settings.json\n?? new.txt\n')

    // The launch the record names is the worktree's, not the project folder's.
    const started = (await f.audits()).find(entry => entry.action === 'task.l3.started')!
    const inWorktree = await f.t.host.bridge.launchPreviewOf!('qwen', summary.cwd!)
    const inProject = await f.t.host.bridge.launchPreviewOf!('qwen', f.project)
    expect(started.detail?.launchHash).toBe(inWorktree?.launchHash)
    expect(inWorktree?.launchHash).not.toBe(inProject?.launchHash)
    // Every start ran the fake agent from the test's own directory.
    expect((await readFile(f.log, 'utf8')).length).toBeGreaterThan(0)

    // A retry is the same session in the same worktree; a later turn runs there too.
    const again = await f.start(f.owner, { requestId })
    expect(await again.json()).toEqual({ sessionId })
    expect((await f.leftovers()).buckets).toHaveLength(1)
    expect(await readdir(join(f.worktreeRoot, (await f.leftovers()).buckets[0]!))).toHaveLength(1)
    const next = await f.owner.request(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: 'again', requestId: randomUUID() } })
    expect(next.status).toBe(200)
  })

  it('refuses a later turn once the worktree is no longer the one Latch made for the session', async () => {
    const f = await fixture()
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const cwd = (await summaryOf(f.owner, sessionId)).cwd!
    const name = cwd.split('/').at(-1)!
    await rm(join(f.project, '.git', 'worktrees', name, 'latch-session.json'))
    const next = await f.owner.request(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: 'again', requestId: randomUUID() } })
    expect(next.status).toBe(409)
    expect(await next.json()).toMatchObject({ error: 'workspace-changed' })
  })

  it('stops listing the worktree for its session once the project is removed', async () => {
    const f = await fixture()
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    expect((await f.owner.request(`workspaces/${f.workspaceId}`, { method: 'DELETE' })).status).toBe(200)
    const next = await f.owner.request(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: 'again', requestId: randomUUID() } })
    expect(next.status).toBe(409)
    expect(await next.json()).toMatchObject({ error: 'workspace-changed' })
    // The worktree and its branch stay: removing a project never deletes files.
    expect(existsSync((await summaryOf(f.owner, sessionId)).cwd!)).toBe(true)
  })

  it('says why and starts nothing when no worktree can be made', async () => {
    const f = await fixture()
    f.run('config', 'includeIf.gitdir:/nowhere/.path', '/nowhere')
    const refused = await f.owner.request(`workspaces/${f.workspaceId}/worktree`)
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: 'worktree-include-if' })
    const response = await f.start(f.owner)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'worktree-include-if', message: expect.stringContaining('includeIf') })
    expect(await f.t.host.bridge.listTasks()).toEqual([])
    expect(existsSync(f.log)).toBe(false)
    expect(await f.leftovers()).toEqual({ buckets: [], branches: ['refs/heads/main'] })
  })

  it(
    "lets another project start while a worktree is being made, and holds this project's removal until the session exists",
    SLOW,
    async () => {
      const f = await fixture()
      const other = join(f.t.root, 'other')
      await mkdir(other)
      const { workspace } = (await (await f.owner.addFolders({ paths: [other] })).json()) as { workspace: { id: string } }
      let enter!: () => void
      let release!: () => void
      const entered = new Promise<void>(done => {
        enter = done
      })
      const held = new Promise<void>(done => {
        release = done
      })
      onTestFinished(() => release())
      const create = Worktrees.prototype.create
      vi.spyOn(Worktrees.prototype, 'create').mockImplementation(async function (this: Worktrees, input) {
        enter()
        await held
        return create.call(this, input)
      })
      const order: string[] = []
      const starting = f.start(f.owner).then(response => {
        order.push('start')
        return response
      })
      await entered
      const removing = f.owner.request(`workspaces/${f.workspaceId}`, { method: 'DELETE' }).then(response => {
        order.push('remove')
        return response
      })
      try {
        expect((await f.start(f.owner, { workspaceId: workspace.id, worktree: undefined })).status).toBe(201)
        expect(order).toEqual([])
      } finally {
        release()
      }
      const response = await starting
      expect(response.status).toBe(201)
      const { sessionId } = (await response.json()) as { sessionId: string }
      const removed = await removing
      // The removal's in-use check sees the session in its worktree, whatever state it has reached by then.
      expect(order).toEqual(['start', 'remove'])
      expect([200, 409]).toContain(removed.status)
      expect(existsSync((await summaryOf(f.owner, sessionId)).cwd!)).toBe(true)
      vi.restoreAllMocks()
    },
  )

  it('leaves no worktree or branch behind when the start is refused after it was made', async () => {
    const f = await fixture()
    const untracked = [{ root: f.folderId, path: 'new.txt' }]
    // Untracked, so it is in the project folder and not in the worktree, where the session would read it.
    const response = await f.start(f.owner, { fileRefs: untracked })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: 'file-reference-refused',
      message: '引用的文件不在新工作树里：新工作树只有已提交的文件。请先提交它，或在当前文件夹里开始。',
    })
    expect(await f.leftovers()).toEqual({ buckets: [], branches: ['refs/heads/main'] })
    expect(existsSync(f.log)).toBe(false)
    expect((await f.start(f.owner, { worktree: undefined, fileRefs: untracked })).status).toBe(201)
    // A committed file is read in the worktree.
    expect((await f.start(f.owner, { fileRefs: [{ root: f.folderId, path: 'a.txt' }] })).status).toBe(201)
  })

  it('takes a worktree only for a project, outside a fork, and needs run to read where one would start', async () => {
    const f = await fixture()
    const none = await f.start(f.owner, { workspaceId: 'default' })
    expect(await none.json()).toMatchObject({ error: 'worktree-project' })
    const viewer = await f.t.enroll({ scopes: ['view'] })
    expect(await (await viewer.request(`workspaces/${f.workspaceId}/worktree`)).json()).toMatchObject({ error: 'scope-required' })
    expect(await f.leftovers()).toEqual({ buckets: [], branches: ['refs/heads/main'] })
  })

  it('starts from another branch or commit, checks out an existing branch, and reuses an archived session’s worktree', async () => {
    const f = await fixture()
    f.run('branch', 'feature')
    const feature = f.run('rev-parse', 'refs/heads/feature').trim()
    const base = await f.owner.json<WorktreeBase>(`workspaces/${f.workspaceId}/worktree`)
    expect(base.branches?.map(item => item.name).toSorted()).toEqual(['feature', 'main'])
    expect(base.reusable).toBeUndefined()

    const fromBranch = await f.start(f.owner, { worktree: { from: 'commit', ref: 'feature' } })
    expect(fromBranch.status).toBe(201)
    const { sessionId: first } = (await fromBranch.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, first)).status).toBe('idle'), SLOW)
    expect((await summaryOf(f.owner, first)).worktree?.branch).toMatch(/^latch\//u)

    const checkedOut = await f.start(f.owner, { worktree: { from: 'branch', branch: 'main' } })
    expect(checkedOut.status).toBe(409)
    expect(await checkedOut.json()).toMatchObject({ error: 'worktree-branch-checked-out' })
    const badName = await f.start(f.owner, { worktree: { from: 'branch', branch: '--force' } })
    expect(await badName.json()).toMatchObject({ error: 'worktree-branch-name' })
    const onFeature = await f.start(f.owner, { worktree: { from: 'branch', branch: 'feature' } })
    expect(onFeature.status).toBe(201)
    const { sessionId: second } = (await onFeature.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, second)).status).toBe('idle'), SLOW)
    expect((await summaryOf(f.owner, second)).worktree?.branch).toBe('feature')
    expect(f.run('-C', (await summaryOf(f.owner, second)).cwd!, 'rev-parse', 'HEAD').trim()).toBe(feature)

    // The first session holds its worktree until it is archived.
    const cwd = (await summaryOf(f.owner, first)).cwd!
    const name = cwd.split('/').at(-1)!
    const held = await f.start(f.owner, { worktree: { from: 'reuse', name } })
    expect(await held.json()).toMatchObject({ error: 'worktree-reuse-held' })
    await f.owner.json(`tasks/${first}`, { method: 'PATCH', body: { archived: true } })
    const listed = await f.owner.json<{ worktrees: LatchWorktree[] }>(`workspaces/${f.workspaceId}/worktrees`)
    expect(listed.worktrees.find(item => item.name === name)).toMatchObject({ state: 'archived', sessionId: first, reusable: true })
    expect((await f.owner.json<WorktreeBase>(`workspaces/${f.workspaceId}/worktree`)).reusable?.map(item => item.name)).toEqual([name])
    const requestId = randomUUID()
    const reused = await f.start(f.owner, { requestId, worktree: { from: 'reuse', name } })
    expect(reused.status).toBe(201)
    const { sessionId: third } = (await reused.json()) as { sessionId: string }
    expect(await (await f.start(f.owner, { requestId, worktree: { from: 'reuse', name } })).json()).toEqual({ sessionId: third })
    await vi.waitFor(async () => expect((await summaryOf(f.owner, third)).status).toBe('idle'), SLOW)
    expect((await summaryOf(f.owner, third)).cwd).toBe(cwd)
    // The archived session no longer owns it.
    const late = await f.owner.request(`tasks/${first}/prompt`, { method: 'POST', body: { prompt: 'again', requestId: randomUUID() } })
    expect(late.status).toBe(409)
  })

  it('removes a session’s worktree after the count of uncommitted files is confirmed, audits first, and keeps the session read-only', async () => {
    const f = await fixture()
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const summary = await summaryOf(f.owner, sessionId)
    const cwd = summary.cwd!
    await writeFile(join(cwd, 'a.txt'), 'one\ntwo\n')
    await writeFile(join(cwd, 'scratch.txt'), 'notes\n')
    const path = `tasks/${sessionId}/worktree`
    expect(await f.owner.json<WorktreeInventory>(path)).toMatchObject({ staged: 0, files: expect.any(Number), ownBranch: true })
    const facts = await f.owner.json<WorktreeInventory>(path)
    expect(facts.untracked).toBeGreaterThanOrEqual(1)
    const viewer = await f.t.enroll({ scopes: ['view'] })
    expect(await (await viewer.request(`${path}/remove`, { method: 'POST', body: { requestId: randomUUID() } })).json()).toMatchObject({
      error: 'scope-required',
    })
    const dirty = await f.owner.request(`${path}/remove`, { method: 'POST', body: { requestId: randomUUID() } })
    expect(dirty.status).toBe(409)
    expect(await dirty.json()).toMatchObject({ error: 'worktree-dirty', files: facts.files })
    expect(existsSync(join(cwd, 'scratch.txt'))).toBe(true)
    expect((await f.audits()).some(entry => entry.action === 'worktree.remove')).toBe(false)

    const requestId = randomUUID()
    const removed = await f.owner.json(`${path}/remove`, {
      method: 'POST',
      body: { requestId, discard: facts.files + facts.ignored, digest: facts.digest, deleteBranch: true },
    })
    expect(removed).toEqual({ removed: true, discarded: facts.files, branch: 'deleted', branchName: summary.worktree!.branch })
    expect(
      await f.owner.json(`${path}/remove`, {
        method: 'POST',
        body: { requestId, discard: facts.files + facts.ignored, digest: facts.digest, deleteBranch: true },
      }),
    ).toEqual(removed)
    expect(existsSync(cwd)).toBe(false)
    expect(f.run('for-each-ref', '--format=%(refname)', 'refs/heads').trim()).toBe('refs/heads/main')
    const audits = (await f.audits()).filter(entry => entry.action.startsWith('worktree.'))
    expect(audits.map(entry => entry.action)).toEqual(['worktree.remove', 'worktree.result'])
    expect(audits[0]!.detail).toMatchObject({
      sessionId,
      forced: true,
      ownBranch: true,
      untracked: facts.untracked,
      deleteBranch: true,
      merged: 'default',
    })
    expect(JSON.stringify(audits)).not.toContain('scratch')
    expect(JSON.stringify(audits)).not.toContain(cwd)
    expect(audits[1]!.detail).toMatchObject({ outcome: 'removed', branch: 'deleted' })

    // The session stays, says so, and takes no new turn.
    expect((await summaryOf(f.owner, sessionId)).worktree).toMatchObject({ removed: true })
    const next = await f.owner.request(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: 'again', requestId: randomUUID() } })
    expect(await next.json()).toMatchObject({ error: 'worktree-removed' })
    expect(await (await f.owner.request(path)).json()).toMatchObject({ error: 'worktree-removed' })
  })

  it('refuses to remove a worktree while a turn runs in it, and removes a leftover from the project', async () => {
    const f = await fixture()
    const { sessionId } = (await (await f.start(f.owner, { prompt: 'hang' })).json()) as { sessionId: string }
    await expect.poll(async () => (await f.t.host.bridge.summary(sessionId)).status, SLOW).toBe('running')
    expect((await f.owner.json<WorktreeInventory>(`tasks/${sessionId}/worktree`)).busy).toBe('turn')
    const running = await f.owner.request(`tasks/${sessionId}/worktree/remove`, { method: 'POST', body: { requestId: randomUUID() } })
    expect(await running.json()).toMatchObject({ error: 'worktree-turn-running' })
    expect(existsSync((await summaryOf(f.owner, sessionId)).cwd!)).toBe(true)

    // A worktree whose session is gone is a leftover, removed from the project.
    const { sessionId: gone } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, gone)).status).toBe('idle'), SLOW)
    const cwd = (await summaryOf(f.owner, gone)).cwd!
    const name = cwd.split('/').at(-1)!
    expect(
      (await f.owner.request(`workspaces/${f.workspaceId}/worktrees/${name}/remove`, { method: 'POST', body: { requestId: randomUUID() } }))
        .status,
    ).toBe(409)
    expect((await f.owner.request(`tasks/${gone}`, { method: 'DELETE' })).status).toBe(200)
    const listed = await f.owner.json<{ worktrees: LatchWorktree[] }>(`workspaces/${f.workspaceId}/worktrees`)
    expect(listed.worktrees.find(item => item.name === name)).toMatchObject({ state: 'leftover', reusable: true })
    expect(await f.owner.json<WorktreeInventory>(`workspaces/${f.workspaceId}/worktrees/${name}`)).toMatchObject({ files: 0 })
    expect(
      await f.owner.json(`workspaces/${f.workspaceId}/worktrees/${name}/remove`, {
        method: 'POST',
        body: { requestId: randomUUID(), deleteBranch: true },
      }),
    ).toMatchObject({ removed: true, branch: 'deleted' })
    expect(existsSync(cwd)).toBe(false)
    expect((await f.audits()).find(entry => entry.action === 'worktree.remove')?.detail).toMatchObject({
      workspaceId: f.workspaceId,
      forced: false,
    })
    expect((await f.audits()).find(entry => entry.action === 'worktree.remove')?.detail?.sessionId).toBeUndefined()
  })

  it('keeps a session’s worktree held while its Harness does not list it: neither reused nor removed as a leftover', async () => {
    const f = await fixture({}, { demo: true })
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    await f.owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { archived: true } })
    const cwd = (await summaryOf(f.owner, sessionId)).cwd!
    const name = cwd.split('/').at(-1)!
    await f.t.host.bridge.detach('qwen')
    const listed = await f.owner.json<{ worktrees: LatchWorktree[] }>(`workspaces/${f.workspaceId}/worktrees`)
    expect(listed.worktrees.find(item => item.name === name)).toMatchObject({ state: 'archived', reusable: false })
    const reuse = await f.start(f.owner, { harnessId: 'standard', worktree: { from: 'reuse', name } })
    expect(await reuse.json()).toMatchObject({ error: 'worktree-reuse-held' })
    const removal = await f.owner.request(`workspaces/${f.workspaceId}/worktrees/${name}/remove`, {
      method: 'POST',
      body: { requestId: randomUUID() },
    })
    expect(await removal.json()).toMatchObject({ error: 'worktree-owned' })
    expect(existsSync(cwd)).toBe(true)
  })

  it('lets only a device with the full data scope reuse a private session’s worktree, and hides whose it is from others', async () => {
    const f = await fixture()
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    await f.owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { archived: true } })
    const name = (await summaryOf(f.owner, sessionId)).cwd!.split('/').at(-1)!
    vi.spyOn(f.t.host.bridge, 'sessionRecord').mockImplementation(id => (id === sessionId ? { archived: true, private: true } : undefined))
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const work = await f.t.enroll({ scopes: ['view', 'run'] })
    await f.owner.json(`devices/${work.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
    const seen = (await work.json<{ worktrees: LatchWorktree[] }>(`workspaces/${f.workspaceId}/worktrees`)).worktrees.find(
      item => item.name === name,
    )!
    expect(seen).toMatchObject({ state: 'archived', reusable: false })
    expect(seen.sessionId).toBeUndefined()
    expect(seen.branch).toBeUndefined()
    const refused = await f.start(work, { worktree: { from: 'reuse', name } })
    expect(await refused.json()).toMatchObject({ error: 'worktree-reuse-held' })
    expect((await f.start(f.owner, { worktree: { from: 'reuse', name } })).status).toBe(201)
  })

  it('refuses to remove a worktree while its session has a terminal open', async () => {
    const launch: LaunchTerminal = (_spec, onEvent) => {
      onEvent({ type: 'started', pid: 1 })
      return {
        pendingInput: 0,
        input() {},
        resize() {},
        signal() {},
        pauseOutput() {},
        resumeOutput() {},
        close() {
          onEvent({ type: 'exit', signal: 1 })
          onEvent({ type: 'gone' })
          return Promise.resolve()
        },
      }
    }
    const f = await fixture({}, { terminal: { launch, shell: { file: '/bin/sh', argv: ['sh'] } } })
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const opened = await f.owner.request(`tasks/${sessionId}/terminals`, { body: { cols: 80, rows: 24 } })
    expect(opened.status).toBe(201)
    expect((await f.owner.json<WorktreeInventory>(`tasks/${sessionId}/worktree`)).busy).toBe('terminal')
    const refused = await f.owner.request(`tasks/${sessionId}/worktree/remove`, { method: 'POST', body: { requestId: randomUUID() } })
    expect(await refused.json()).toMatchObject({ error: 'worktree-terminal-open' })
    expect(existsSync((await summaryOf(f.owner, sessionId)).cwd!)).toBe(true)
    expect((await f.audits()).some(entry => entry.action === 'worktree.remove')).toBe(false)
  })

  it('finishes marking the session on a retry when Git removed the worktree but the record was not written', async () => {
    const f = await fixture()
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const cwd = (await summaryOf(f.owner, sessionId)).cwd!
    vi.spyOn(f.t.host.bridge, 'worktreeRemoved').mockRejectedValueOnce(new Error('disk full'))
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const requestId = randomUUID()
    const first = await f.owner.request(`tasks/${sessionId}/worktree/remove`, { method: 'POST', body: { requestId, deleteBranch: true } })
    expect(first.status).toBe(500)
    expect(existsSync(cwd)).toBe(false)
    expect((await summaryOf(f.owner, sessionId)).worktree?.removed).toBeUndefined()
    expect(
      await f.owner.json(`tasks/${sessionId}/worktree/remove`, { method: 'POST', body: { requestId, deleteBranch: true } }),
    ).toMatchObject({
      removed: true,
      branch: 'deleted',
    })
    expect((await summaryOf(f.owner, sessionId)).worktree?.removed).toBe(true)
  })

  it('counts a removal running Git as busy for the install window, and refuses one after the commit', async () => {
    const f = await fixture()
    const ids: string[] = []
    for (let i = 0; i < 2; i++) ids.push(((await (await f.start(f.owner)).json()) as { sessionId: string }).sessionId)
    for (const id of ids) await vi.waitFor(async () => expect((await summaryOf(f.owner, id)).status).toBe('idle'), SLOW)
    const [first, second] = ids as [string, string]
    let atGit!: () => void
    const reached = new Promise<void>(done => (atGit = done))
    let letGo!: () => void
    const held = new Promise<void>(done => (letGo = done))
    const run = GitReader.prototype.run
    vi.spyOn(GitReader.prototype, 'run').mockImplementation(async function (this: GitReader, layout, args, options) {
      if (args.includes('worktree') && args.includes('remove')) {
        atGit()
        await held
      }
      return run.call(this, layout, args, options)
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    expect((await f.owner.request('host/update-window', { method: 'POST', body: { open: true } })).status).toBe(200)
    const removing = f.owner.request(`tasks/${first}/worktree/remove`, { method: 'POST', body: { requestId: randomUUID() } })
    await reached
    expect((await f.owner.json<{ busy: { unknown: number } }>('host/update-window')).busy.unknown).toBe(1)
    const busy = await f.owner.request('host/update-window/commit', { method: 'POST', body: {} })
    expect(busy.status).toBe(409)
    expect(await busy.json()).toMatchObject({ error: 'host-busy' })
    letGo()
    expect((await removing).status).toBe(200)
    expect((await f.owner.request('host/update-window/commit', { method: 'POST', body: {} })).status).toBe(200)
    const cwd = (await summaryOf(f.owner, second)).cwd!
    const refused = await f.owner.request(`tasks/${second}/worktree/remove`, { method: 'POST', body: { requestId: randomUUID() } })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: 'host-updating' })
    expect(existsSync(cwd)).toBe(true)
    expect((await f.audits()).filter(entry => entry.action === 'worktree.remove')).toHaveLength(1)
  })

  it.each([false, true])(
    'finishes a removal Git completed before the Host stopped, reading whether the branch is left (deleted: %s)',
    async gone => {
      const dirs = await realpath(await mkdtemp(join(tmpdir(), 'latch-worktree-restart-')))
      onTestFinished(() => rm(dirs, { recursive: true, force: true }))
      const dataDir = join(dirs, 'data'),
        workspaceRoot = join(dirs, 'workspace')
      await mkdir(workspaceRoot)
      const f = await fixture({}, { dataDir, workspaceRoot })
      const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
      await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
      const cwd = (await summaryOf(f.owner, sessionId)).cwd!
      const branch = (await summaryOf(f.owner, sessionId)).worktree!.branch
      // Git removes the folder; the Host stops before it records the result or deletes the branch.
      let removed!: () => void
      const gitDone = new Promise<void>(done => (removed = done))
      const run = GitReader.prototype.run
      vi.spyOn(GitReader.prototype, 'run').mockImplementation(async function (this: GitReader, layout, args, options) {
        if (!(args.includes('worktree') && args.includes('remove'))) return run.call(this, layout, args, options)
        await run.call(this, layout, args, options)
        removed()
        return new Promise<Buffer>(() => {})
      })
      const abort = new AbortController()
      const first = f.owner
        .request(`tasks/${sessionId}/worktree/remove`, { method: 'POST', body: { requestId: randomUUID() }, signal: abort.signal })
        .catch(() => undefined)
      await gitDone
      vi.restoreAllMocks()
      expect(existsSync(cwd)).toBe(false)
      abort.abort()
      await first
      // Only the Host stops: the project and the worktrees stay where they are.
      await f.t.host.close()
      // The Host may have got as far as deleting its branch before it stopped.
      if (gone) f.run('update-ref', '-d', `refs/heads/${branch}`)
      expect((await f.audits()).map(entry => entry.action).filter(action => action.startsWith('worktree.'))).toEqual(['worktree.remove'])

      const again = await startTestHost({ ...f.agentOnly, dataDir, workspaceRoot })
      hosts.push(again)
      const owner = await again.enroll({ listener: 'unix' })
      expect(await owner.json(`tasks/${sessionId}/worktree/remove`, { method: 'POST', body: { requestId: randomUUID() } })).toEqual({
        removed: true,
        discarded: 0,
        branch: gone ? 'deleted' : 'kept',
      })
      expect((await summaryOf(owner, sessionId)).worktree?.removed).toBe(true)
      const results = (await f.audits()).filter(entry => entry.action === 'worktree.result')
      expect(results).toHaveLength(1)
      expect(results[0]!.detail).toMatchObject({ sessionId, outcome: 'removed', branch: gone ? 'deleted' : 'kept' })
    },
  )

  it('keeps the worktree of a session that became private after its start private as a leftover once it is deleted', async () => {
    const f = await fixture()
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const name = (await summaryOf(f.owner, sessionId)).cwd!.split('/').at(-1)!
    // Private only now, after the worktree was bound.
    const record = f.t.host.bridge.sessionRecord.bind(f.t.host.bridge)
    const spy = vi.spyOn(f.t.host.bridge, 'sessionRecord').mockImplementation(id => {
      const found = record(id)
      return found && { ...found, private: true }
    })
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    expect((await f.owner.request(`tasks/${sessionId}`, { method: 'DELETE' })).status).toBe(200)
    spy.mockRestore()
    const work = await f.t.enroll({ scopes: ['view', 'run'] })
    await f.owner.json(`devices/${work.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
    const seen = (await work.json<{ worktrees: LatchWorktree[] }>(`workspaces/${f.workspaceId}/worktrees`)).worktrees.find(
      item => item.name === name,
    )!
    expect(seen).toMatchObject({ state: 'leftover', reusable: false })
    expect(seen.branch).toBeUndefined()
    expect(await (await f.start(work, { worktree: { from: 'reuse', name } })).json()).toMatchObject({ error: 'worktree-reuse-held' })
    // A device that reads project files but not private content gets neither its file names nor its removal.
    const files = await f.t.enroll({ scopes: ['view', 'run'] })
    expect(files.device.dataScope).toBe('files')
    const facts = await files.request(`workspaces/${f.workspaceId}/worktrees/${name}`)
    expect([facts.status, ((await facts.json()) as { error?: string }).error]).toEqual([403, 'agent-scope-required'])
    const removal = await files.request(`workspaces/${f.workspaceId}/worktrees/${name}/remove`, {
      method: 'POST',
      body: { requestId: randomUUID() },
    })
    expect([removal.status, ((await removal.json()) as { error?: string }).error]).toEqual([403, 'agent-scope-required'])
    expect((await f.start(f.owner, { worktree: { from: 'reuse', name } })).status).toBe(201)
  })

  it.each(['session', 'workspace'])('refuses worktree removal while an inner %s terminal is open or settling', async target => {
    let startedClosing!: () => void
    let settle!: () => void
    const closing = new Promise<void>(resolve => {
      startedClosing = resolve
    })
    const stopping = new Promise<void>(resolve => {
      settle = resolve
    })
    const launch: LaunchTerminal = (_spec, onEvent) => {
      onEvent({ type: 'started', pid: 1 })
      return {
        pendingInput: 0,
        input() {},
        resize() {},
        signal() {},
        pauseOutput() {},
        resumeOutput() {},
        async close() {
          onEvent({ type: 'exit', signal: 1 })
          startedClosing()
          await stopping
          onEvent({ type: 'gone' })
        },
      }
    }
    const f = await fixture({}, { terminal: { launch, shell: { file: '/bin/sh', argv: ['sh'] } } })
    const { sessionId } = (await (await f.start(f.owner)).json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const cwd = (await summaryOf(f.owner, sessionId)).cwd!
    // The terminal belongs to an independent project inside the worktree.
    const inner = join(cwd, 'pkg')
    await mkdir(inner)
    const { workspace } = (await (await f.owner.addFolders({ paths: [inner] })).json()) as { workspace: { id: string } }
    let base = `workspaces/${workspace.id}/terminals`
    if (target === 'session') {
      const other = (await (await f.start(f.owner, { workspaceId: workspace.id, worktree: undefined })).json()) as { sessionId: string }
      await vi.waitFor(async () => expect((await summaryOf(f.owner, other.sessionId)).status).toBe('idle'), SLOW)
      base = `tasks/${other.sessionId}/terminals`
    }
    let close: Promise<Response> | undefined
    try {
      const opened = await f.owner.request(base, { body: { cols: 80, rows: 24 } })
      expect(opened.status).toBe(201)
      const { terminal } = (await opened.json()) as { terminal: { id: string; folder: string } }
      expect(terminal.folder).toBe('pkg')
      const attempt = () =>
        f.owner.request(`tasks/${sessionId}/worktree/remove`, {
          method: 'POST',
          body: { requestId: randomUUID() },
        })
      expect(await (await attempt()).json()).toMatchObject({ error: 'worktree-terminal-open' })
      expect((await f.owner.json<WorktreeInventory>(`tasks/${sessionId}/worktree`)).busy).toBe('terminal')
      close = f.owner.request(`${base}/${terminal.id}/close`, { body: {} })
      await closing
      expect(await (await attempt()).json()).toMatchObject({ error: 'worktree-terminal-open' })
      expect(existsSync(cwd)).toBe(true)
    } finally {
      settle()
      if (close) expect((await close).status).toBe(200)
    }
    const facts = await f.owner.json<WorktreeInventory>(`tasks/${sessionId}/worktree`)
    expect(facts.busy).toBeUndefined()
    if (target === 'workspace') {
      let inAudit = false
      let allowRemoval!: () => void
      const paused = new Promise<void>(resolve => {
        allowRemoval = resolve
      })
      const { audit } = f.t.host.security
      const append = audit.append.bind(audit)
      const record = vi.spyOn(audit, 'append').mockImplementation(async event => {
        if (event.action === 'worktree.remove') {
          inAudit = true
          await paused
        }
        return append(event)
      })
      const removing = f.owner.request(`tasks/${sessionId}/worktree/remove`, {
        method: 'POST',
        body: { requestId: randomUUID() },
      })
      try {
        await Promise.race([
          vi.waitFor(() => expect(inAudit).toBe(true), { timeout: 4000 }),
          removing.then(async response => {
            const body = (await response.json()) as { error?: string }
            throw new Error(`Removal completed before its audit pause: ${response.status} ${body.error ?? ''}`)
          }),
        ])
        expect(existsSync(inner)).toBe(true)
        const refused = await f.owner.request(base, { body: { cols: 80, rows: 24 }, signal: AbortSignal.timeout(4000) })
        expect(refused.status).toBe(409)
        expect(await refused.json()).toMatchObject({ error: 'worktree-removing' })
      } finally {
        allowRemoval()
        record.mockRestore()
      }
      expect((await removing).status).toBe(200)
    }
  })

  it('starts in exactly the checked Git repositories and never substitutes a project path', SLOW, async () => {
    // The complete project exceeds Qwen's five-folder limit. Only the selected roots count for a scoped start.
    const { f, multiWs } = await multiProject(3)
    const [web, api, notes] = multiWs.folders.map(folder => folder.id)
    const { selectionKey } = await f.owner.json<WorktreeBase>(`workspaces/${multiWs.id}/worktree`)
    expect(selectionKey).toMatch(/^[a-f0-9]{64}$/u)
    const select = (folderIds: string[]) => ({ from: 'selected-head', folderIds, selectionKey })
    const start = (extra: Record<string, unknown>) => f.start(f.owner, { workspaceId: multiWs.id, ...extra })
    expect(await (await start({ worktree: true })).json()).toMatchObject({ error: 'harness-folder-limit' })
    for (const ids of [[], [api, api], ['../api'], [api, 'missing'], [notes]]) {
      expect([400, 409]).toContain((await start({ worktree: select(ids) })).status)
    }
    expect((await start({ worktree: select([api]), folderId: web })).status).toBe(409)
    expect((await start({ worktree: { ...select([api]), selectionKey: '0'.repeat(64) } })).status).toBe(409)
    const mentions = await f.owner.json<{ files: Array<{ root: string; path: string }> }>(`workspaces/${multiWs.id}/files/search`, {
      body: { harnessId: 'qwen', worktree: select([api]), q: '.txt' },
    })
    expect(mentions.files.map(file => [file.root, file.path])).toEqual([[api, 'api.txt']])
    const refused = await start({ worktree: select([api]), fileRefs: [{ root: web, path: 'web.txt' }] })
    expect(await refused.json()).toMatchObject({ error: 'file-reference-refused' })
    expect((await f.owner.json<{ worktrees: LatchWorktree[] }>(`workspaces/${multiWs.id}/worktrees`)).worktrees).toEqual([])

    const input = { requestId: randomUUID(), worktree: select([api]), fileRefs: [{ root: api, path: 'api.txt' }] }
    const started = await start(input)
    expect(started.status).toBe(201)
    const { sessionId }: { sessionId: string } = await started.json()
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const summary = await summaryOf(f.owner, sessionId)
    expect(summary.worktrees?.map(slot => slot.folderId)).toEqual([api])
    expect(summary.folders).toEqual([{ id: api, path: summary.cwd }])
    expect(await readFile(join(summary.cwd!, 'api.txt'), 'utf8')).toBe('v1\n')
    expect(
      (await f.owner.json<{ repos: Array<{ folderId: string }> }>(`tasks/${sessionId}/git/repos`)).repos.map(repo => repo.folderId),
    ).toEqual([api])
    expect(await (await start(input)).json()).toEqual({ sessionId })
    expect(await (await start({ ...input, worktree: select([web]) })).json()).toMatchObject({ error: 'request-conflict' })
    expect((await f.owner.json<{ worktrees: LatchWorktree[] }>(`workspaces/${multiWs.id}/worktrees`)).worktrees).toHaveLength(1)
    const follow = await f.owner.request(`tasks/${sessionId}/prompt`, { body: { requestId: randomUUID(), prompt: 'hello again' } })
    expect(follow.status).toBe(200)
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    expect(
      (
        await f.owner.request(`tasks/${sessionId}/worktrees/remove`, {
          body: { requestId: randomUUID(), slots: [{ folderId: api, deleteBranch: true }] },
        })
      ).status,
    ).toBe(200)
    expect((await summaryOf(f.owner, sessionId)).worktree?.removed).toBe(true)
  })

  it(
    'creates multi-folder worktree bundles, supports per-folder git delivery, partial slot release, user-controlled deletion, and cleanup policy',
    SLOW,
    async () => {
      const { f, multiWs } = await multiProject()
      // Verify catalog snapshot populates branch per Git folder (`WorkspaceFolder.branch`) once BranchReader settles.
      await vi.waitFor(async () => {
        const snap = await f.owner.json<{
          catalog?: { workspaces: Array<{ id: string; folders?: Array<{ id: string; branch?: string }> }> }
        }>('snapshot')
        const snapWs = snap.catalog!.workspaces.find(w => w.id === multiWs.id)!
        expect(snapWs.folders!.filter(folder => Boolean(folder.branch))).toHaveLength(2)
      }, SLOW)

      // Start session with worktree: true on the multi-folder project.
      const selectedFolder = multiWs.folders[1]!.id
      const started = await f.start(f.owner, { workspaceId: multiWs.id, folderId: selectedFolder, worktree: true })
      expect(started.status).toBe(201)
      const { sessionId } = (await started.json()) as { sessionId: string }
      await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)

      const summary = await summaryOf(f.owner, sessionId)
      expect(summary.worktrees).toHaveLength(2)
      expect(summary.worktrees![0]!.folderId).toBe(selectedFolder)
      expect(summary.worktrees![0]!.branch).toBe(summary.worktrees![1]!.branch)
      // Inspect bundle inventory via GET /tasks/:id/worktrees.
      const bundleInv = await f.owner.json<{
        sessionId: string
        slots: Array<{ folderId: string; folderName: string; removed?: true; inventory?: WorktreeInventory }>
      }>(`tasks/${sessionId}/worktrees`)
      expect(bundleInv.slots).toHaveLength(2)
      expect(bundleInv.slots.every(slot => slot.inventory?.tier === 'pristine')).toBe(true)

      // Inspect per-repo git delivery endpoints (`GET /git/repos` + `GET /git?folderId=`).
      const reposRes = await f.owner.json<{ repos: Array<{ folderId: string; name: string; dirty: number; notGit?: true }> }>(
        `tasks/${sessionId}/git/repos`,
      )
      expect(reposRes.repos).toHaveLength(3)
      expect(reposRes.repos.filter(r => !r.notGit)).toHaveLength(2)
      const slot0 = bundleInv.slots[0]!
      const slot1 = bundleInv.slots[1]!
      const git1 = await f.owner.json<{ branch?: string }>(`tasks/${sessionId}/git?folderId=${encodeURIComponent(slot1.folderId)}`)
      expect(git1.branch).toBe(summary.worktrees![1]!.branch)

      // Partial slot release: release slot 0 while keeping slot 1 active -> session stays writable!
      const partialRes = await f.owner.request(`tasks/${sessionId}/worktrees/remove`, {
        method: 'POST',
        body: { requestId: randomUUID(), slots: [{ folderId: slot0.folderId, deleteBranch: true }] },
      })
      expect(partialRes.status).toBe(200)
      const partialBody = (await partialRes.json()) as { removedCount: number; branchesDeleted: number }
      expect(partialBody).toMatchObject({ removedCount: 1, branchesDeleted: 1 })

      const afterPartial = await summaryOf(f.owner, sessionId)
      expect(afterPartial.worktree?.removed).toBeUndefined()
      expect(afterPartial.worktrees?.find(w => w.folderId === slot0.folderId)?.removed).toBe(true)
      expect(afterPartial.worktrees?.find(w => w.folderId === slot1.folderId)?.removed).toBeUndefined()

      // Dirty slot 1 and delete the session with `mode: 'clean'` -> dirty slot 1 MUST be preserved as a leftover!
      const wtDir = join(f.t.dataDir, 'worktrees')
      const findSlotPath = async (branch: string, folderName: string) => {
        const bundlesRoot = join(wtDir, 'bundles')
        const buckets = existsSync(bundlesRoot) ? await readdir(bundlesRoot) : []
        for (const bucket of buckets) {
          const bDir = join(bundlesRoot, bucket)
          for (const bid of await readdir(bDir)) {
            const candidate = join(bDir, bid, folderName)
            if (existsSync(candidate) && branch.endsWith(bid)) return candidate
          }
        }
        return undefined
      }
      const slot1Path =
        summary.folders?.find(folder => folder.id === slot1.folderId)?.path
        ?? (await findSlotPath(summary.worktrees![1]!.branch, slot1.folderName))!
      await writeFile(join(slot1Path, 'unsaved.txt'), 'do not lose\n')
      const delRes = await f.owner.request(`tasks/${sessionId}`, {
        method: 'DELETE',
        body: { worktree: { mode: 'clean', requestId: randomUUID() } },
      })
      expect(delRes.status).toBe(200)
      expect(existsSync(join(slot1Path, 'unsaved.txt'))).toBe(true)

      // Start a second multi-folder session, keep it pristine, and delete with `mode: 'clean'` -> BOTH slots auto-released!
      const started2 = await f.start(f.owner, { workspaceId: multiWs.id, worktree: true })
      expect(started2.status).toBe(201)
      const { sessionId: sessionId2 } = (await started2.json()) as { sessionId: string }
      await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId2)).status).toBe('idle'), SLOW)
      const s2 = await summaryOf(f.owner, sessionId2)
      const beforeDel2 = await f.owner.json<{ worktrees: Array<{ name: string; state: string; branch?: string }> }>(
        `workspaces/${multiWs.id}/worktrees?inspect=1`,
      )
      expect(beforeDel2.worktrees.filter(w => w.branch === s2.worktrees![0]!.branch)).toHaveLength(2)
      const del2Res = await f.owner.request(`tasks/${sessionId2}`, {
        method: 'DELETE',
        body: { worktree: { mode: 'clean', requestId: randomUUID() } },
      })
      expect(del2Res.status).toBe(200)
      const afterDel2 = await f.owner.json<{ worktrees: Array<{ name: string; state: string; branch?: string }> }>(
        `workspaces/${multiWs.id}/worktrees?inspect=1`,
      )
      expect(afterDel2.worktrees.filter(w => w.branch === s2.worktrees![0]!.branch)).toHaveLength(0)

      // Project batch cleanup skips dirty leftovers (preserving `slot1Path`) and cleanup policy persists cleanly.
      const batchCleanRes = await f.owner.request(`workspaces/${multiWs.id}/worktrees/cleanup`, {
        method: 'POST',
        body: { requestId: randomUUID(), mode: 'clean', includeArchived: false },
      })
      expect(batchCleanRes.status).toBe(200)
      expect(existsSync(join(slot1Path, 'unsaved.txt'))).toBe(true)

      const policyPut = await f.owner.request('worktree-cleanup-policy', {
        method: 'PUT',
        body: { autoCleanPristineOnDelete: false, leftoverPristineHours: 72, archivedCleanDays: 14 },
      })
      expect(policyPut.status).toBe(200)
      const policyGet = await f.owner.json<{
        policy: { autoCleanPristineOnDelete: boolean; leftoverPristineHours: number; archivedCleanDays: number }
      }>('worktree-cleanup-policy')
      expect(policyGet.policy).toEqual({
        autoCleanPristineOnDelete: false,
        leftoverPristineHours: 72,
        archivedCleanDays: 14,
      })
    },
  )
})

it.skipIf(!git)(
  'replays a cleanup result without reclaiming another worktree archived after the first batch',
  async () => {
    const f = await fixture()
    const archive = async () => {
      const response = await f.start(f.owner)
      expect(response.status).toBe(201)
      const { sessionId } = (await response.json()) as { sessionId: string }
      await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
      await f.owner.json('tasks/' + sessionId, { method: 'PATCH', body: { archived: true } })
      return sessionId
    }
    const path = 'workspaces/' + f.workspaceId + '/worktrees/cleanup'
    const body = { requestId: randomUUID(), mode: 'clean', includeArchived: true }
    const post = (overrides: Record<string, unknown> = {}) => f.owner.request(path, { method: 'POST', body: { ...body, ...overrides } })
    await archive()
    const first = await post()
    expect(first.status).toBe(200)
    const receipt = await first.json()
    expect(receipt).toMatchObject({ removedCount: 1 })
    const later = await archive()
    expect((await summaryOf(f.owner, later)).worktree?.removed).not.toBe(true)
    expect(await (await post()).json()).toEqual(receipt)
    expect(await (await post({ receiptOnly: true })).json()).toEqual(receipt)
    expect((await post({ includeArchived: false })).status).toBe(409)
    expect((await post({ requestId: randomUUID(), receiptOnly: true })).status).toBe(503)
    expect((await summaryOf(f.owner, later)).worktree?.removed).not.toBe(true)
  },
  45000,
)

it.skipIf(!git)(
  'does not broadcast SSE session removal until post-delete worktree cleanup finishes on disk',
  async () => {
    const f = await fixture()
    const started = await f.start(f.owner)
    expect(started.status).toBe(201)
    const { sessionId } = (await started.json()) as { sessionId: string }
    await vi.waitFor(async () => {
      const detail = await f.owner.json<{ summary: { status: string }; fileChanges?: { state?: string } }>(`tasks/${sessionId}`)
      expect(detail.summary.status).toBe('idle')
      expect(detail.fileChanges?.state).not.toBe('settling')
    }, SLOW)
    const cwd = (await summaryOf(f.owner, sessionId)).cwd!
    expect(existsSync(cwd)).toBe(true)

    const streamController = new AbortController()
    const eventsRes = await f.owner.request(`events?sessionId=${encodeURIComponent(sessionId)}`, {
      signal: streamController.signal,
    })
    expect(eventsRes.status).toBe(200)
    const reader = eventsRes.body!.getReader()
    const decoder = new TextDecoder()
    let readySeen = false
    let deleteStarted = false
    const prematureFrames: string[] = []
    let postDeleteRefreshes = 0

    const readLoop = (async () => {
      let buffer = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const frames = buffer.split('\n\n')
          buffer = frames.pop() ?? ''
          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(':') || !frame.includes('event:')) continue
            if (!readySeen) {
              if (frame.includes('event: refresh')) readySeen = true
              continue
            }
            if (!deleteStarted) continue
            if (frame.includes('event: refresh')) postDeleteRefreshes += 1
            if (existsSync(cwd)) prematureFrames.push(frame)
          }
        }
      } catch {
        /* stream aborted on cleanup */
      }
    })()

    await vi.waitFor(() => expect(readySeen).toBe(true), SLOW)
    deleteStarted = true
    const delRes = await f.owner.request(`tasks/${sessionId}`, {
      method: 'DELETE',
      body: { worktree: { mode: 'clean', requestId: randomUUID() } },
    })
    expect(delRes.status).toBe(200)
    expect(existsSync(cwd)).toBe(false)
    await vi.waitFor(() => expect(postDeleteRefreshes).toBeGreaterThanOrEqual(1), SLOW)
    streamController.abort()
    await readLoop
    expect(prematureFrames).toEqual([])
  },
  25000,
)

it.skipIf(!git)(
  'preserves a reused worktree owned by another live session when deleting the archived original session with mode clean',
  async () => {
    const f = await fixture()
    const firstRes = await f.start(f.owner)
    expect(firstRes.status).toBe(201)
    const { sessionId: first } = (await firstRes.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, first)).status).toBe('idle'), SLOW)
    const cwd = (await summaryOf(f.owner, first)).cwd!
    const name = cwd.split('/').at(-1)!

    await f.owner.json(`tasks/${first}`, { method: 'PATCH', body: { archived: true } })
    const reusedRes = await f.start(f.owner, { worktree: { from: 'reuse', name } })
    expect(reusedRes.status).toBe(201)
    const { sessionId: second } = (await reusedRes.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, second)).status).toBe('idle'), SLOW)
    expect((await summaryOf(f.owner, second)).cwd).toBe(cwd)

    // Deleting the archived original session with mode: 'clean' must NOT delete the live borrower's worktree!
    const delRes = await f.owner.request(`tasks/${first}`, {
      method: 'DELETE',
      body: { worktree: { mode: 'clean', requestId: randomUUID() } },
    })
    expect(delRes.status).toBe(200)
    const delBody = (await delRes.json()) as { deleted: boolean; worktrees?: { removedCount: number; keptCount: number } }
    expect(delBody.deleted).toBe(true)
    expect(delBody.worktrees).toMatchObject({ removedCount: 0, keptCount: 1 })
    expect(existsSync(cwd)).toBe(true)
  },
  25000,
)

it.skipIf(!git)(
  'keeps SSE atomic for board-linked worktree sessions and deduplicates repeated folderIds in slot removal',
  async () => {
    const f = await fixture()
    const { item } = await f.owner.json<{ item: { id: string; revision: number } }>('work/items', {
      method: 'POST',
      body: { requestId: randomUUID(), title: 'worktree board item', prompt: 'hello', harnessId: 'qwen', projectId: f.workspaceId },
    })
    const started = await f.owner.confirmed(`work/items/${item.id}/start`, {
      method: 'POST',
      body: { requestId: randomUUID(), mode: 'agent', baseRevision: item.revision, worktree: true },
    })
    expect(started.status).toBe(201)
    const { sessionId } = (await started.json()) as { sessionId: string }
    await vi.waitFor(async () => {
      const detail = await f.owner.json<{ summary: { status: string }; fileChanges?: { state?: string } }>(`tasks/${sessionId}`)
      expect(detail.summary.status).toBe('idle')
      expect(detail.fileChanges?.state).not.toBe('settling')
    }, SLOW)
    const summary = await summaryOf(f.owner, sessionId)
    const cwd = summary.cwd!
    expect(existsSync(cwd)).toBe(true)

    // Subscribe to SSE before deleting the board-linked worktree session.
    const streamController = new AbortController()
    const eventsRes = await f.owner.request(`events?sessionId=${encodeURIComponent(sessionId)}`, {
      signal: streamController.signal,
    })
    expect(eventsRes.status).toBe(200)
    const reader = eventsRes.body!.getReader()
    const decoder = new TextDecoder()
    let readySeen = false
    let deleteStarted = false
    const prematureFrames: string[] = []
    let postDeleteRefreshes = 0
    const readLoop = (async () => {
      let buffer = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const frames = buffer.split('\n\n')
          buffer = frames.pop() ?? ''
          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(':') || !frame.includes('event:')) continue
            if (!readySeen) {
              if (frame.includes('event: refresh')) readySeen = true
              continue
            }
            if (!deleteStarted) continue
            if (frame.includes('event: refresh')) postDeleteRefreshes += 1
            if (existsSync(cwd)) prematureFrames.push(frame)
          }
        }
      } catch {
        /* stream aborted */
      }
    })()

    await vi.waitFor(() => expect(readySeen).toBe(true), SLOW)
    deleteStarted = true
    const delRes = await f.owner.request(`tasks/${sessionId}`, {
      method: 'DELETE',
      body: { worktree: { mode: 'clean', requestId: randomUUID() } },
    })
    expect(delRes.status).toBe(200)
    expect(existsSync(cwd)).toBe(false)
    await vi.waitFor(() => expect(postDeleteRefreshes).toBeGreaterThanOrEqual(1), SLOW)
    streamController.abort()
    await readLoop
    expect(prematureFrames).toEqual([])
    const afterItem = await f.owner.json<{ item: { sessionIds: string[] } }>(`work/items/${item.id}`)
    expect(afterItem.item.sessionIds).not.toContain(sessionId)

    // Verify duplicate folderId entries in POST /tasks/:id/worktrees/remove are deduplicated cleanly.
    const dupStart = await f.start(f.owner)
    expect(dupStart.status).toBe(201)
    const { sessionId: dupId } = (await dupStart.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, dupId)).status).toBe('idle'), SLOW)
    const inv = await f.owner.json<{ slots: Array<{ folderId: string }> }>(`tasks/${dupId}/worktrees`)
    const fid = inv.slots[0]!.folderId
    const dupRem = await f.owner.request(`tasks/${dupId}/worktrees/remove`, {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        slots: [
          { folderId: fid, deleteBranch: true },
          { folderId: fid, deleteBranch: true },
        ],
      },
    })
    expect(dupRem.status).toBe(200)
    const dupBody = (await dupRem.json()) as { removedCount: number; results: unknown[] }
    expect(dupBody.removedCount).toBe(1)
    expect(dupBody.results).toHaveLength(1)
  },
  30000,
)

it.skipIf(!git)(
  'still deletes the session and preserves the worktree when mode clean hits a locked worktree',
  async () => {
    const f = await fixture()
    const started = await f.start(f.owner)
    expect(started.status).toBe(201)
    const { sessionId } = (await started.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const cwd = (await summaryOf(f.owner, sessionId)).cwd!
    f.run('worktree', 'lock', cwd)

    const delRes = await f.owner.request(`tasks/${sessionId}`, {
      method: 'DELETE',
      body: { worktree: { mode: 'clean', requestId: randomUUID() } },
    })
    expect(delRes.status).toBe(200)
    const delBody = (await delRes.json()) as {
      deleted: boolean
      worktrees?: { removedCount: number; keptCount: number; results: Array<{ removed: boolean; branch: string }> }
    }
    expect(delBody.deleted).toBe(true)
    expect(delBody.worktrees).toMatchObject({ removedCount: 0, keptCount: 1 })
    expect(delBody.worktrees?.results[0]).toMatchObject({ removed: false, branch: 'kept' })
    expect(existsSync(cwd)).toBe(true)
    expect((await f.owner.request(`tasks/${sessionId}`)).status).toBe(404)
  },
  25000,
)

it.skipIf(!git)(
  'deduplicates repeated folderIds in mode selected fallback when the project is already removed',
  async () => {
    const f = await fixture()
    const started = await f.start(f.owner)
    expect(started.status).toBe(201)
    const { sessionId } = (await started.json()) as { sessionId: string }
    await vi.waitFor(async () => expect((await summaryOf(f.owner, sessionId)).status).toBe('idle'), SLOW)
    const inv = await f.owner.json<{ slots: Array<{ folderId: string }> }>(`tasks/${sessionId}/worktrees`)
    const fid = inv.slots[0]!.folderId
    const cwd = (await summaryOf(f.owner, sessionId)).cwd!

    // Remove the project first so `afterDelete` hits the `!record` fallback path.
    const rmProj = await f.owner.request(`workspaces/${f.workspaceId}`, { method: 'DELETE' })
    expect(rmProj.status).toBe(200)

    const delRes = await f.owner.request(`tasks/${sessionId}`, {
      method: 'DELETE',
      body: {
        worktree: {
          mode: 'selected',
          requestId: randomUUID(),
          slots: [
            { folderId: fid, deleteBranch: true },
            { folderId: fid, deleteBranch: true },
          ],
        },
      },
    })
    expect(delRes.status).toBe(200)
    const delBody = (await delRes.json()) as {
      deleted: boolean
      worktrees?: { removedCount: number; keptCount: number; results: Array<{ folderId: string; removed: boolean; code?: string }> }
    }
    expect(delBody.deleted).toBe(true)
    expect(delBody.worktrees?.removedCount).toBe(0)
    expect(delBody.worktrees?.keptCount).toBe(1)
    expect(delBody.worktrees?.results).toHaveLength(1)
    expect(delBody.worktrees?.results[0]).toMatchObject({ folderId: fid, removed: false, code: 'workspace-not-found' })
    expect(existsSync(cwd)).toBe(true)
  },
  25000,
)
