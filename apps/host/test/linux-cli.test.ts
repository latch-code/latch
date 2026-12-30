import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { stageLinuxCli } from '../scripts/build-linux-cli.ts'
import { stageLinuxEsbuild } from '../scripts/bundled-esbuild.ts'
import { restartManagedSystemdHost, runLatch } from '../scripts/latch.ts'
import { npm } from '../scripts/npm-stage.ts'
import { findGit } from '../src/changes/git.ts'
import { buildPages } from '../src/app-build.ts'
import { HarnessHub } from '../src/hub.ts'
import { findCodeRoot } from '../src/paths.ts'
import { createRepoKeyCache, normalizeGitRemoteKey } from '../src/repo-keys.ts'
import { startServer } from '../src/server.ts'
import { RequestRecords, TaskCreateReceipts } from '../src/update-window.ts'
import { HOST_API_VERSION } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { startTestHost } from './helpers/host.ts'

const run = promisify(execFile)

it('refuses a substituted Linux esbuild even when its ELF header and machine match', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-esbuild-'))
  try {
    const fake = Buffer.alloc(20)
    fake.set([0x7f, 0x45, 0x4c, 0x46, 2, 1])
    fake.writeUInt16LE(62, 18)
    const binary = join(root, 'esbuild')
    await writeFile(binary, fake)
    await expect(stageLinuxEsbuild(root, { binaries: { x64: binary } })).rejects.toThrow('固定摘要不符')
    expect(await readdir(join(root, 'native'))).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')(
  'installs the Linux Host CLI from its offline tarball alone and finds its own code, outside the source tree',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-linux-cli-'))
    try {
      const prefix = join(root, 'install')
      const packed = await stageLinuxCli(join(root, 'pack'))
      const bytes = await readFile(packed.tarball)
      expect(JSON.parse(await readFile(packed.manifest, 'utf8'))).toMatchObject({
        uiMode: 'headless',
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        filename: packed.filename,
      })
      await mkdir(prefix)
      const supported = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)
      const install = () => npm(['install', '--global', '--prefix', prefix, packed.tarball], root)
      const installed = supported ? join(prefix, 'lib/node_modules/@latch-code/cli') : join(root, 'ssh-install')
      if (supported) {
        await install()
        expect(await realpath(join(prefix, 'bin/latch'))).toBe(await realpath(join(installed, 'bin/latch')))
      } else {
        await expect(install()).rejects.toMatchObject({ stderr: expect.stringContaining('EBADPLATFORM') })
        // The desktop installs the same artifact without npm. Its JS entry can also be checked on the Mac.
        await mkdir(installed)
        await run('tar', ['-xzf', packed.tarball, '--strip-components=1', '-C', installed])
      }
      expect(findCodeRoot(join(installed, 'dist'))).toBe(await realpath(installed))
      const files = await readdir(installed, { recursive: true })
      for (const path of files) {
        expect(path).not.toMatch(
          /(^|\/)(?:node_modules|apps|packages|src|test|e2e|\.runtime[^/]*|electron|latch-pty|latch-presence)(\/|$)|\.(?:swift|dmg|app|map)$/iu,
        )
        expect(path).not.toMatch(/^dist\/web(\/|$)/u)
      }
      for (const arch of ['arm64', 'x64']) {
        const binary = join(installed, `dist/native/latch-native-tls-${arch}`)
        expect((await lstat(binary)).mode & 0o100).toBe(0o100)
        expect((await readFile(binary)).readUInt16LE(18)).toBe(arch === 'arm64' ? 183 : 62)

        const esbuildBinary = join(installed, `dist/native/esbuild-linux-${arch}`)
        expect((await lstat(esbuildBinary)).mode & 0o100).toBe(0o100)
        expect((await readFile(esbuildBinary)).readUInt16LE(18)).toBe(arch === 'arm64' ? 183 : 62)
      }
      const packagedEsbuildApi = await realpath(join(installed, 'dist/esbuild-api.cjs'))
      expect(existsSync(packagedEsbuildApi)).toBe(true)
      const hostEsbuildBin = supported
        ? await realpath(join(installed, `dist/native/esbuild-linux-${process.arch}`))
        : await realpath(
            join(
              dirname(createRequire(import.meta.url).resolve(`@esbuild/${process.platform}-${process.arch}/package.json`)),
              'bin',
              'esbuild',
            ),
          )
      const pageBuild = await buildPages(
        {
          manifest: {
            formatVersion: 2,
            id: 'packaged-esbuild-smoke',
            name: 'Smoke',
            version: '1.0.0',
            description: 'Standalone esbuild-api.cjs smoke check.',
            apps: [
              { id: 'settings', title: 'Settings', entry: 'src/settings.tsx', placement: 'settings', capabilities: {}, dataVersion: 1 },
            ],
          },
          files: [
            {
              path: 'src/settings.tsx',
              content: 'import React from "react"; export default function Page() { return React.createElement("div", null, "ok"); }',
            },
          ],
        },
        {
          esbuild: pathToFileURL(packagedEsbuildApi).href,
          esbuildBinary: hostEsbuildBin,
          readable: [dirname(packagedEsbuildApi)],
        },
      )
      expect(pageBuild.status, JSON.stringify(pageBuild.diagnostics)).toBe('ok')
      expect(pageBuild.modules[0]?.code).toContain('ok')
      const data = join(root, 'data')
      const cli = async (...args: string[]) =>
        (
          await run(process.execPath, ['--disable-sigusr1', join(installed, 'dist/latch.js'), ...args, '--data-dir', data], {
            cwd: root,
            env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
          })
        ).stdout
      const cliVersion = (await cli('--version')).trim()
      expect(cliVersion).toMatch(/^Latch \d+\.\d+\.\d+/u)
      // Round 5 Spec P1 #4: `bin/latch` LAUNCHER reads `.latch-node-bin` when run under a stripped systemd PATH lacking nvm/fnm Node.
      await writeFile(join(installed, '.latch-node-bin'), `${dirname(process.execPath)}\n`, { mode: 0o600 })
      const launcherOut = (
        await run('/bin/sh', [join(installed, 'bin/latch'), '--version'], {
          cwd: root,
          env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root },
        })
      ).stdout
      expect(launcherOut).toMatch(/^Latch \d+\.\d+\.\d+/u)
      expect(JSON.parse(await cli('status', '--json'))).toMatchObject({ status: 'stopped', dataDir: data })
      await expect(lstat(data)).rejects.toMatchObject({ code: 'ENOENT' })
      if (supported) {
        const workspace = join(root, 'workspace')
        await mkdir(workspace)
        try {
          expect(JSON.parse(await cli('host', 'start', '--daemon', '--workspace', workspace, '--port', '0', '--json'))).toMatchObject({
            status: 'started',
          })
          const status = JSON.parse(await cli('status', '--json')) as { hostId: string; loopbackPort: number }
          expect(status).toMatchObject({ status: 'running', runtime: { headless: true, platform: 'linux' }, needsRestart: false })
          expect(status).toMatchObject({ version: cliVersion.slice('Latch '.length) })
          expect(status.loopbackPort).toBeGreaterThan(0)
          expect(Array.isArray(JSON.parse(await cli('harness', 'list', '--json', '--expect-host=' + status.hostId)))).toBe(true)
          expect(JSON.parse(await cli('provider', 'list', '--json'))).toEqual([])
        } finally {
          await cli('stop')
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  120000,
)

it.skipIf(process.platform === 'win32')('only restarts the managed unit for its verified default Host and a new instance', async () => {
  const home = await mkdtemp(join(tmpdir(), 'latch-service-'))
  try {
    const unit = join(home, '.config/systemd/user/latch-host.service')
    const log = join(home, 'restart')
    await mkdir(dirname(unit), { recursive: true })
    await writeFile(unit, '# Managed-By: latch-ssh\n')
    await writeFile(
      join(home, 'systemctl'),
      [
        '#!/bin/sh',
        'case "$2" in',
        '  show) pid=41; if [ -e "$HOME/restart" ]; then pid=42; fi;',
        '    echo ActiveState=active; echo "MainPID=$pid"; echo "FragmentPath=$HOME/.config/systemd/user/latch-host.service" ;;',
        '  restart) echo restart >> "$HOME/restart" ;;',
        '  *) exit 1 ;;',
        'esac',
      ].join('\n'),
      { mode: 0o700 },
    )
    const previous = { pid: 41, instanceId: 'original', hostId: 'host-a', activeSessions: 0 }
    const next = { ...previous, pid: 42, instanceId: 'new' }
    const readHost = vi.fn(async () => previous)
    const options = { env: { HOME: home, PATH: home }, force: false, previous, readHost, dataDirSource: 'default' as const }
    for (const origin of ['env', 'flag', 'legacy-default', 'legacy-runtime'] as const) {
      expect(await restartManagedSystemdHost({ ...options, dataDirSource: origin })).toBeUndefined()
    }
    expect(readHost).not.toHaveBeenCalled()
    await expect(restartManagedSystemdHost({ ...options, previous: { ...previous, pid: 2147483647 } })).rejects.toThrow('未重启')
    readHost.mockResolvedValueOnce({ ...previous, activeSessions: 1 })
    await expect(restartManagedSystemdHost(options)).rejects.toThrow('未重启')
    readHost.mockResolvedValueOnce(next)
    await expect(restartManagedSystemdHost(options)).rejects.toThrow('未重启')
    expect(existsSync(log)).toBe(false)
    readHost.mockResolvedValueOnce(previous).mockResolvedValueOnce(previous).mockResolvedValueOnce(next)
    expect(await restartManagedSystemdHost(options)).toEqual(next)
    expect(await readFile(log, 'utf8')).toBe('restart\n')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('runs the Host cleanly without uiDir in headless mode and exposes apiVersion/uiMode on health', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-headless-host-'))
  try {
    const dataDir = join(root, 'data')
    const workspaceRoot = join(root, 'workspace')
    await mkdir(workspaceRoot, { recursive: true })
    const host = await startServer({
      dataDir,
      workspaceRoot,
      port: 0,
      demo: true,
      headless: true,
      nativeNetwork: false,
    })
    try {
      expect(host.uiMode).toBe('headless')
      const health = await fetch(`${host.loopbackOrigin}/link/api/health`)
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ ok: true, hostId: host.hostId, apiVersion: HOST_API_VERSION, uiMode: 'headless' })

      const guide = await fetch(`${host.loopbackOrigin}/link/`)
      expect(guide.status).toBe(200)
      const html = await guide.text()
      expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(2048)
      expect(html).toContain('Latch 无界面 Host 服务')

      const preview = await fetch(`${host.loopbackOrigin}/link/preview-frame/office.html`, {
        headers: { 'sec-fetch-dest': 'iframe' },
      })
      expect(preview.status).toBe(404)
    } finally {
      await host.close()
    }
    expect(normalizeGitRemoteKey('git@github.com:Org/Repo.git')).toBe('github.com/Org/Repo')
    expect(normalizeGitRemoteKey('ssh://git@github.com:22/Org/Repo.git')).toBe('github.com/Org/Repo')
    expect(normalizeGitRemoteKey('ssh://git@code.example.com:2222/team/app.git')).toBe('code.example.com:2222/team/app')
    expect(normalizeGitRemoteKey('https://token:secret@code.example.com/team/app.git')).toBe('code.example.com/team/app')
    expect(normalizeGitRemoteKey('https://code.example.com:8443/team/app.git')).toBe('code.example.com:8443/team/app')
    expect(normalizeGitRemoteKey('file:///etc/passwd')).toBeUndefined()

    // Verify Git worktree `.git` pointer + reverse-binding check + fresh HEAD (never cached stale for 30s) + per-folder meta.
    const commonDir = join(root, 'repo-main', '.git')
    const worktreeGitDir = join(commonDir, 'worktrees', 'wt1')
    const worktreeFolder = join(root, 'repo-wt1')
    await mkdir(join(commonDir, 'objects'), { recursive: true })
    await mkdir(join(commonDir, 'refs', 'heads', 'feat'), { recursive: true })
    await mkdir(worktreeGitDir, { recursive: true })
    await mkdir(worktreeFolder, { recursive: true })
    await writeFile(join(commonDir, 'config'), '[remote "origin"]\n\turl = git@github.com:Org/WorktreeRepo.git\n')
    const shaA = 'a1b2c3d4'.repeat(5)
    const shaB = 'b2c3d4e5'.repeat(5)
    await writeFile(join(commonDir, 'refs', 'heads', 'feat/cloud'), `${shaA}\n`)
    await writeFile(join(worktreeGitDir, 'commondir'), '../..\n')
    await writeFile(join(worktreeGitDir, 'HEAD'), 'ref: refs/heads/feat/cloud\n')
    await writeFile(join(worktreeGitDir, 'gitdir'), `${join(worktreeFolder, '.git')}\n`)
    await writeFile(join(worktreeFolder, '.git'), `gitdir: ${worktreeGitDir}\n`)
    const cache = createRepoKeyCache()
    const meta1 = await cache.metaForFolders([worktreeFolder])
    expect(meta1).toEqual({
      repoKeys: ['github.com/Org/WorktreeRepo'],
      branch: 'feat/cloud',
      commit: 'a1b2c3d',
      fullCommit: shaA,
    })

    // Switching HEAD immediately reflects the new commit (no 30s stale HEAD cache!).
    await writeFile(join(commonDir, 'refs', 'heads', 'feat/cloud'), `${shaB}\n`)
    const meta2 = await cache.metaForFolders([worktreeFolder])
    expect(meta2).toEqual({
      repoKeys: ['github.com/Org/WorktreeRepo'],
      branch: 'feat/cloud',
      commit: 'b2c3d4e',
      fullCommit: shaB,
    })

    // A forged external worktree pointer without matching reverse `gitdir` binding is rejected.
    const forgedFolder = join(root, 'forged-wt')
    await mkdir(forgedFolder, { recursive: true })
    await writeFile(join(forgedFolder, '.git'), `gitdir: ${worktreeGitDir}\n`)
    expect(await cache.metaForFolders([forgedFolder])).toEqual({ repoKeys: [] })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('enforces atomic verified-head worktree commit & folder checks and resolves tasks by requestId without duplicating (A1/A2)', async () => {
  const host = await startTestHost({ demo: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const repoDir = join(host.root, 'verified-head-repo')
    await mkdir(repoDir, { recursive: true })
    const git = findGit()!
    const gitRun = (...args: string[]) =>
      execFileSync(git, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
        cwd: repoDir,
        env: { PATH: process.env.PATH, HOME: host.root, GIT_CONFIG_NOSYSTEM: '1' },
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim()
    gitRun('init', '-q')
    await writeFile(join(repoDir, 'file.txt'), 'commit-a\n')
    gitRun('add', '-A')
    gitRun('commit', '-qm', 'commit A')
    const commitA = gitRun('rev-parse', 'HEAD')

    const added = await owner.addFolders({ paths: [repoDir], name: 'verified-proj' })
    expect(added.status).toBe(201)
    const { workspace } = (await added.json()) as { workspace: { id: string; folders: Array<{ id: string }> } }
    const folderId = workspace.folders[0]!.id

    // Confirm `/link/api/handoff-target` exposes exact folderId + 40-char commitA.
    const inspected = await owner.json<{
      workspaces: Array<{ id: string; fullCommit?: string; folders?: Array<{ id: string; fullCommit?: string }> }>
    }>(`handoff-target?workspaceId=${workspace.id}`)
    expect(inspected.workspaces[0]).toMatchObject({
      id: workspace.id,
      fullCommit: commitA,
      folders: [expect.objectContaining({ id: folderId, fullCommit: commitA })],
    })

    // Advance HEAD to commit B AFTER inspecting commit A (simulating a commit landing between desktop check and POST).
    await writeFile(join(repoDir, 'file.txt'), 'commit-b\n')
    gitRun('add', '-A')
    gitRun('commit', '-qm', 'commit B')
    const commitB = gitRun('rev-parse', 'HEAD')
    expect(commitB).not.toBe(commitA)

    // 1. Host MUST refuse creating a worktree when expectedCommit=commitA no longer matches HEAD (commitB).
    const staleRes = await owner.request('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: '在已过期基线上建工作树',
        workspaceId: workspace.id,
        worktree: { from: 'verified-head', folderId, expectedCommit: commitA },
      },
    })
    expect(staleRes.status).toBe(409)
    expect(await staleRes.json()).toMatchObject({
      error: 'baseline-changed',
      baseline: { folderId, branch: 'main', commit: commitB.slice(0, 7), fullCommit: commitB },
    })

    // 2. Host MUST refuse a vanished folderId instead of falling back to folders[0].
    const missingFolderRes = await owner.request('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: '在缺失目录上建工作树',
        workspaceId: workspace.id,
        worktree: { from: 'verified-head', folderId: 'fld_does_not_exist', expectedCommit: commitB },
      },
    })
    expect(missingFolderRes.status).toBe(409)
    expect(await missingFolderRes.json()).toMatchObject({ error: 'worktree-folder-missing' })

    // 3. Matching verified-head succeeds, pins the worktree to commitB, resolves via `/tasks/by-request/:id`, and deduplicates retries.
    const reqId = randomUUID()
    const payload = {
      requestId: reqId,
      prompt: '在最新核对基线上建工作树',
      workspaceId: workspace.id,
      worktree: { from: 'verified-head', folderId, expectedCommit: commitB },
    }
    const createdRes = await owner.request('tasks', { method: 'POST', body: payload })
    expect(createdRes.status).toBe(201)
    const created = (await createdRes.json()) as { sessionId: string }
    const detail = await owner.json<{ summary: { cwd?: string; worktree?: { branch: string } } }>(`tasks/${created.sessionId}`)
    expect(detail.summary.worktree?.branch).toBeTruthy()
    expect(detail.summary.cwd).toBeTruthy()
    const wtHead = execFileSync(git, ['rev-parse', 'HEAD'], {
      cwd: detail.summary.cwd!,
      encoding: 'utf8',
    }).trim()
    expect(wtHead).toBe(commitB)

    const byReq = await owner.request(`tasks/by-request/${reqId}`)
    expect(byReq.status).toBe(200)
    expect(await byReq.json()).toMatchObject({ requestId: reqId, sessionId: created.sessionId })

    // A temporary read failure for a known receipt must not authorize a second POST. It lasts until restored: the Host
    // reads summaries of its own, and one of those would use up a single failure.
    const unavailable = vi.spyOn(HarnessHub.prototype, 'summary').mockRejectedValue(new AppError(404, 'task-not-found', '找不到该任务'))
    try {
      const missingTask = await owner.request(`tasks/by-request/${reqId}`)
      expect(missingTask.status).toBe(404)
      expect(await missingTask.json()).toMatchObject({ error: 'task-not-found' })
    } finally {
      unavailable.mockRestore()
    }

    // Repeating POST with the same requestId returns the exact same sessionId without creating a duplicate.
    const replayed = await owner.request('tasks', { method: 'POST', body: payload })
    expect(replayed.status).toBe(201)
    expect(await replayed.json()).toEqual({ sessionId: created.sessionId })
    expect((await owner.json<{ tasks: unknown[] }>('snapshot')).tasks).toHaveLength(1)

    const other = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'all' })
    // Tool discovery and notification reconciliation read from the same Hub in the background.
    // Record only reads descended from each HTTP lookup, and require a receipt read in both requests.
    const lookup = new AsyncLocalStorage<string[]>()
    const calls: string[][] = []
    const requests = channel('http.server.request.start')
    const start = (message: unknown) => {
      if (!message || typeof message !== 'object' || !('request' in message) || !(message.request instanceof IncomingMessage)) return
      const { request } = message
      if (request.method !== 'GET' || !request.url?.startsWith('/link/api/tasks/by-request/')) return
      const reads: string[] = []
      calls.push(reads)
      lookup.enterWith(reads)
    }
    const hub = host.host.bridge
    const methods = ['detail', 'detailHead', 'detailRows', 'detailSummary', 'listTasksProven'] as const
    const reads = methods.map(name => {
      const original = hub[name]
      return vi.spyOn(hub, name).mockImplementation((...args: unknown[]) => {
        lookup.getStore()?.push(name)
        return Reflect.apply(original, hub, args)
      })
    })
    const get = Reflect.get(TaskCreateReceipts.prototype, 'get')
    const receipt = vi.spyOn(TaskCreateReceipts.prototype, 'get').mockImplementation(function (this: TaskCreateReceipts, key) {
      lookup.getStore()?.push('get')
      return get.call(this, key)
    })
    requests.subscribe(start)
    try {
      for (const [device, requestId] of [
        [owner, randomUUID()],
        [other, reqId],
      ] as const) {
        const absent = await device.request(`tasks/by-request/${requestId}`)
        expect(absent.status).toBe(404)
        expect(await absent.json()).toMatchObject({ error: 'task-request-missing' })
      }
      expect(calls).toEqual([['get'], ['get']])
    } finally {
      requests.unsubscribe(start)
      lookup.disable()
      receipt.mockRestore()
      for (const read of reads) read.mockRestore()
    }
  } finally {
    await host.close()
  }
})

it('recovers the intact receipt journal after a torn append and rejects a journal from an older checkpoint', async () => {
  const home = await mkdtemp(join(tmpdir(), 'latch-receipts-'))
  const file = join(home, 'task-create-receipts.json')
  const journal = file + '.log'
  try {
    const hash = 'b'.repeat(64)
    await writeFile(file, JSON.stringify({ version: 1, receipts: [{ key: 'old', sessionId: 'legacy', payloadHash: hash }] }), {
      mode: 0o600,
    })
    const receipts = await TaskCreateReceipts.open(home, { limit: 3 })
    expect(receipts.get('old')?.sessionId).toBe('legacy')
    await receipts.put('a', 'session-a', hash)
    const checkpoint = await readFile(file, 'utf8')
    await receipts.put('b', 'session-b', hash)
    expect(await readFile(file, 'utf8')).toBe(checkpoint)
    expect((await stat(journal)).mode & 0o777).toBe(0o600)
    const complete = await readFile(journal, 'utf8')
    await receipts.put('b', 'session-b', hash)
    expect(await readFile(journal, 'utf8')).toBe(complete)
    await appendFile(journal, '{"key":"cut')
    const recovered = await TaskCreateReceipts.open(home, { limit: 3 })
    expect(recovered.get('b')?.sessionId).toBe('session-b')
    await recovered.put('c', 'session-c', hash)
    expect(recovered.get('old')).toBeUndefined()
    await writeFile(journal, complete + JSON.stringify({ key: 'old', sessionId: 'wrong', payloadHash: hash }) + '\n')
    const reopened = await TaskCreateReceipts.open(home, { limit: 3 })
    expect(reopened.get('old')).toBeUndefined()
    expect(reopened.get('c')?.sessionId).toBe('session-c')
    await Promise.all(Array.from({ length: 270 }, (_, i) => reopened.put('item-' + i, 'task-' + i, hash)))
    const latest = await TaskCreateReceipts.open(home, { limit: 3 })
    expect(latest.get('c')).toBeUndefined()
    expect(latest.get('item-269')?.sessionId).toBe('task-269')
    await latest.put('before-upgrade', 'most-recent', hash)
    await latest.close()
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      version: 1,
      receipts: expect.arrayContaining([expect.objectContaining({ key: 'before-upgrade', sessionId: 'most-recent' })]),
    })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('persists task-create-receipts at 0600 for O(1) post-restart by-request lookup, distinguishes in-flight vs accepted, starts multi-folder verified-head in the selected folder, and rejects conflicting host start flags (S1/S2/S3)', async () => {
  // S1: RequestRecords.isInFlight() returns true ONLY while in-flight, never for already-accepted keys.
  const reqRecords = new RequestRecords(16)
  reqRecords.begin('dev:req-1')
  expect(reqRecords.has('dev:req-1')).toBe(true)
  expect(reqRecords.isInFlight('dev:req-1')).toBe(true)
  reqRecords.settle('dev:req-1', true)
  expect(reqRecords.has('dev:req-1')).toBe(true)
  expect(reqRecords.isInFlight('dev:req-1')).toBe(false)

  // S3: CLI rejects conflicting `--daemon --foreground` flags cleanly.
  const stderrChunks: string[] = []
  const cliExit = await runLatch(['host', 'start', '--daemon', '--foreground'], {
    cwd: process.cwd(),
    env: process.env,
    stdin: { isTTY: false },
    stdout: { write: () => true },
    stderr: { write: (s: string) => (stderrChunks.push(s), true) },
    readSecret: async () => '',
    readLine: async () => '',
  })
  expect(cliExit).toBe(1)
  expect(stderrChunks.join('')).toContain('--daemon 与 --foreground 不能同时使用')

  // S1 + S2: Multi-folder verified-head targeting folder #2 + O(1) durable task-create-receipts across Host restart.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-durable-receipt-')))
  const dataDir = join(root, 'data')
  const workspaceRoot = join(root, 'workspace')
  await mkdir(workspaceRoot, { recursive: true })
  let host1: Awaited<ReturnType<typeof startTestHost>> | undefined
  let host2: Awaited<ReturnType<typeof startTestHost>> | undefined
  try {
    host1 = await startTestHost({ demo: true, dataDir, workspaceRoot })
    const owner1 = await host1.enroll({ listener: 'unix' })
    const repoA = join(root, 'multi-repo-a')
    const repoB = join(root, 'multi-repo-b')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    const git = findGit()!
    const initRepo = async (dir: string, file: string, content: string) => {
      const gitRun = (...args: string[]) =>
        execFileSync(git, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
          cwd: dir,
          env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
          encoding: 'utf8',
          stdio: 'pipe',
        }).trim()
      gitRun('init', '-q')
      await writeFile(join(dir, file), content)
      gitRun('add', '-A')
      gitRun('commit', '-qm', `init ${file}`)
      return gitRun('rev-parse', 'HEAD')
    }
    const commitA = await initRepo(repoA, 'only-a.txt', 'alpha\n')
    const commitB = await initRepo(repoB, 'only-b.txt', 'bravo\n')
    expect(commitA).not.toBe(commitB)

    const added = await owner1.addFolders({ paths: [repoA, repoB], name: 'two-repo-proj' })
    expect(added.status).toBe(201)
    const { workspace } = (await added.json()) as { workspace: { id: string; folders: Array<{ id: string; path: string }> } }
    const folderB = workspace.folders[1]!.id

    const reqId = randomUUID()
    const createRes = await owner1.request('tasks', {
      method: 'POST',
      body: {
        requestId: reqId,
        prompt: '在第二个仓库工作树中启动会话',
        workspaceId: workspace.id,
        worktree: { from: 'verified-head', folderId: folderB, expectedCommit: commitB },
      },
    })
    const createBody = (await createRes.json()) as { sessionId?: string; error?: string; message?: string }
    expect(createRes.status, JSON.stringify(createBody)).toBe(201)
    const created = createBody as { sessionId: string }

    // S2: Created session's cwd MUST be folder #2's worktree (where only-b.txt lives and HEAD === commitB), NOT folder #1!
    const detail = await owner1.json<{ summary: { cwd?: string; worktrees?: Array<{ folderId: string; folderName: string }> } }>(
      `tasks/${created.sessionId}`,
    )
    expect(detail.summary.cwd).toBeTruthy()
    expect(existsSync(join(detail.summary.cwd!, 'only-b.txt'))).toBe(true)
    expect(existsSync(join(detail.summary.cwd!, 'only-a.txt'))).toBe(false)
    expect(execFileSync(git, ['rev-parse', 'HEAD'], { cwd: detail.summary.cwd!, encoding: 'utf8' }).trim()).toBe(commitB)
    // Round 5 Assoc P2: `summary.worktrees[0]` MUST also be ordered to the chosen folder so DeliveryPanel defaults to it.
    expect(detail.summary.worktrees?.[0]?.folderId).toBe(folderB)
    expect(detail.summary.worktrees?.[0]?.folderName).toBe('multi-repo-b')

    // Round 5 Spec P1 #1: Non-worktree multi-folder `folderId: folderB` starts in repoB (not repoA) and rejects unknown folderId.
    const badFolderRes = await owner1.request('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: '不存在的目录',
        workspaceId: workspace.id,
        folderId: 'fld_missing_folder',
      },
    })
    expect(badFolderRes.status).toBe(409)
    expect(await badFolderRes.json()).toMatchObject({ error: 'worktree-folder-missing' })

    const nonWtRes = await owner1.request('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: '非工作树在第二个目录启动',
        workspaceId: workspace.id,
        folderId: folderB,
      },
    })
    const nonWtBody = (await nonWtRes.json()) as { sessionId?: string }
    expect(nonWtRes.status, JSON.stringify(nonWtBody)).toBe(201)
    const nonWtDetail = await owner1.json<{ summary: { cwd?: string } }>(`tasks/${nonWtBody.sessionId!}`)
    expect(await realpath(nonWtDetail.summary.cwd!)).toBe(await realpath(repoB))

    // Round 5 Spec P2 #3: Burst `TaskCreateReceipts.put()` coalesces disk writes while persisting every receipt durably.
    const receiptsDir = await mkdtemp(join(root, 'receipts-burst-'))
    const burstStore = await TaskCreateReceipts.open(receiptsDir, { limit: 64 })
    const puts = Array.from({ length: 20 }, (_, i) => burstStore.put(`dev:burst-${i}`, `ses-${i}`, 'a'.repeat(64)))
    await Promise.all(puts)
    await burstStore.flush()
    const reloadedBurst = await TaskCreateReceipts.open(receiptsDir, { limit: 64 })
    for (let i = 0; i < 20; i++) {
      expect(reloadedBurst.get(`dev:burst-${i}`)).toEqual({ sessionId: `ses-${i}`, payloadHash: 'a'.repeat(64) })
    }

    // S1: `task-create-receipts.json` is written with 0600 permissions and survives Host restart with O(1) lookup (zero hub.detail scan).
    const receiptsPath = join(dataDir, 'task-create-receipts.json')
    expect((await stat(receiptsPath)).mode & 0o777).toBe(0o600)
    await host1.close()
    host1 = undefined

    host2 = await startTestHost({ demo: true, dataDir, workspaceRoot })
    const reads = (['detail', 'detailHead', 'detailRows', 'detailSummary'] as const).map(name => vi.spyOn(HarnessHub.prototype, name))
    try {
      // Reuse owner1's persisted device credential against the restarted Host on the same dataDir.
      const res = await host2.raw('unix', `api/tasks/by-request/${reqId}`, {
        headers: { authorization: `Latch-Device ${owner1.credential}` },
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ requestId: reqId, sessionId: created.sessionId })
      for (const read of reads) expect(read).not.toHaveBeenCalled()
    } finally {
      for (const read of reads) read.mockRestore()
    }
  } finally {
    await host1?.close()
    await host2?.close()
    await rm(root, { recursive: true, force: true })
  }
})
