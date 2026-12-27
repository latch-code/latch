import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sessionFileName } from '@latch-code/core/node-kit'
import { fileMentionContext, isFileMention, isFileReference, type TaskDetail, type WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin, ModelMessage } from '@latch-code/sdk'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { checkedFileMentions, fileMentionsSchema, searchProjectFiles } from '../src/file-mentions.ts'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
describe('explicit file choices', () => {
  it('rejects oversized reference lists before validating each entry', () => {
    const refs = Array.from({ length: 32 }, (_, i) => ({ root: 'root', path: `file-${i}.txt` }))
    expect(fileMentionsSchema.parse(refs)).toEqual(refs)
    expect(fileMentionsSchema.safeParse([null]).success).toBe(false)
    const oversized = [...refs, { root: 'root', path: 'extra.txt' }]
    const read = vi.fn(() => refs[0])
    Object.defineProperty(oversized, 0, { get: read })
    expect(fileMentionsSchema.safeParse(oversized).success).toBe(false)
    expect(read).not.toHaveBeenCalled()
  })

  it('searches real project roots and validates new task references, preserving raw text and fixed roots', async () => {
    const seen: ModelMessage[][] = []
    const plugin: HarnessPlugin = {
      id: 'mention-test',
      name: 'test',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'mention-model',
          name: 'model',
          model: 'fixture',
          async *stream({ messages }) {
            seen.push(structuredClone(messages))
            yield { type: 'text', text: 'done' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host: TestHost = await startTestHost({ plugins: [plugin] })
    cleanups.push(() => host.close())
    const root = await mkdtemp(join(tmpdir(), 'latch-mentions-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const paths = ['api', 'web'].map(name => join(root, name))
    await Promise.all(paths.map(path => mkdir(path)))
    await writeFile(join(paths[1]!, 'report.txt'), 'content')
    await writeFile(join(paths[1]!, '.env'), 'MODEL_API_KEY=fixture')
    const owner = await host.enroll({ listener: 'unix' }),
      limited = await host.enroll({ listener: 'unix' })
    expect((await owner.request(`devices/${limited.id}`, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
    const project = ((await (await owner.addFolders({ paths })).json()) as { workspace: WorkspaceInfo }).workspace
    const body = { q: 'rpt', harnessId: 'standard' }
    const result = await owner.json<{ files: Array<{ root: string; path: string }> }>(`workspaces/${project.id}/files/search`, { body })
    expect(result.files).toEqual([{ name: 'report.txt', path: 'report.txt', root: project.folders![1]!.id }])
    expect(await owner.json(`workspaces/${project.id}/files/search`, { body: { ...body, page: true, limit: 12 } })).toEqual(result)
    expect((await limited.request(`workspaces/${project.id}/files/search`, { body })).status).toBe(403)
    const fileRefs = [{ root: project.folders![1]!.id, path: 'report.txt' }],
      requestId = randomUUID()
    const input = {
      prompt: 'contact user@example.com and @web:report.txt',
      requestId,
      workspaceId: project.id,
      harnessId: 'standard',
      mode: 'agent',
      model: { providerId: 'mention-model', model: 'fixture' },
      fileRefs,
    }
    const created = await owner.json<{ sessionId: string }>('tasks', { body: input })
    await vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${created.sessionId}`)).summary.status).toBe('idle'))
    const detail = await owner.json<TaskDetail>(`tasks/${created.sessionId}`)
    expect(detail.messages[0]).toMatchObject({ text: input.prompt, fileRefs })
    const limitedPreview = await limited.json<{ files: Array<{ status: string }> }>(`tasks/${created.sessionId}/files/resolve`, {
      body: { paths: ['report.txt'], rootId: fileRefs[0]!.root },
    })
    expect(limitedPreview.files[0]!.status).toBe('ok')

    expect(seen[0]?.findLast(message => message.role === 'user')?.content).toContain(join(paths[1]!, 'report.txt'))
    expect(await owner.json('tasks', { body: input })).toEqual(created)
    expect(
      (await owner.request('tasks', { body: { ...input, fileRefs: [{ root: fileRefs[0]!.root, path: '.env' }], requestId: randomUUID() } }))
        .status,
    ).toBe(403)
    expect(
      (await owner.request('tasks', { body: { ...input, fileRefs: [{ root: 'default', path: '../outside' }], requestId: randomUUID() } }))
        .status,
    ).toBe(400)
    expect(
      JSON.parse(await readFile(join(host.dataDir, 'sessions', 'runtime-store', 'sessions', sessionFileName(created.sessionId)), 'utf8'))
        .state.task.messages[0].fileRefs,
    ).toEqual(fileRefs)
    // A turn that names the file, taken before the file went away.
    const turn = { prompt: 'again', requestId: randomUUID(), fileRefs }
    expect((await owner.request(`tasks/${created.sessionId}/prompt`, { body: turn })).status).toBe(200)
    await vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${created.sessionId}`)).summary.status).toBe('idle'))
    await rm(join(paths[1]!, 'report.txt'))
    expect(
      (await owner.request(`tasks/${created.sessionId}/prompt`, { body: { prompt: 'again', requestId: randomUUID(), fileRefs } })).status,
    ).toBe(403)
    // Its retry is answered as taken, not refused by the check that now fails: the client would send it twice.
    const retried = await owner.request(`tasks/${created.sessionId}/prompt`, { body: turn })
    expect(retried.status).toBe(200)
    expect(
      (await owner.json<TaskDetail>(`tasks/${created.sessionId}`)).messages.filter(message => message.requestId === turn.requestId),
    ).toHaveLength(1)
    // Another body under the same ID is still a conflict.
    const changed = await owner.request(`tasks/${created.sessionId}/prompt`, { body: { ...turn, prompt: 'something else' } })
    expect(changed.status).toBe(409)
    expect(((await changed.json()) as { error: string }).error).toBe('request-conflict')
    // Another device that saw the ID in the session gets no shortcut: the ordinary checks answer it.
    const other = await host.enroll({ listener: 'unix' })
    expect((await other.request(`tasks/${created.sessionId}/prompt`, { body: turn })).status).toBe(403)
  })
  it('does not traverse symlinks or private directories and refuses forged roots and duplicate choices', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-mentions-bounds-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const workspace = join(root, 'work'),
      secret = join(root, 'private')
    await mkdir(workspace)
    await mkdir(secret)
    await writeFile(join(secret, 'data.txt'), 'private')
    await symlink(secret, join(workspace, 'escape'))
    await writeFile(join(workspace, 'ok.txt'), 'ok')
    const roots = [{ id: 'root', path: workspace }]
    expect((await searchProjectFiles(roots, [secret], '', 30, () => false)).files.map(file => file.path)).toEqual(['ok.txt'])
    await expect(checkedFileMentions([{ root: 'root', path: 'escape/data.txt' }], roots, [secret], '')).rejects.toMatchObject({
      code: 'file-reference-refused',
    })
    await expect(checkedFileMentions([{ root: 'forged', path: 'ok.txt' }], roots, [], '')).rejects.toMatchObject({
      code: 'file-reference-refused',
    })
    await expect(
      checkedFileMentions(
        [
          { root: 'root', path: 'ok.txt' },
          { root: 'root', path: 'ok.txt' },
        ],
        roots,
        [],
        '',
      ),
    ).rejects.toMatchObject({ code: 'file-reference-invalid' })
  })

  it('lists directories on opt-in search, drills down by folder prefix and validates direct directory mentions', async () => {
    expect(isFileMention({ root: 'web', path: 'tests', directory: true })).toBe(false)
    expect(isFileReference({ root: 'web', path: 'tests', directory: true })).toBe(true)
    expect(isFileReference({ root: 'web', path: 'tests', directory: false })).toBe(false)
    expect(isFileReference({ root: 'web', path: 'tests/' })).toBe(false)
    expect(
      fileMentionContext(
        'check @web:tests',
        [
          { root: 'web', path: 'tests', directory: true },
          { root: 'web', path: 'tests/setup.ts' },
        ],
        [{ id: 'web', path: '/repo/web/' }],
      ),
    ).toBe('check @web:tests\n\n[用户选择的文件引用]\nweb: /repo/web/tests/\nweb: /repo/web/tests/setup.ts')

    const seen: ModelMessage[][] = []
    const plugin: HarnessPlugin = {
      id: 'dir-mention-test',
      name: 'test',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'dir-mention-model',
          name: 'model',
          model: 'fixture',
          async *stream({ messages }) {
            seen.push(structuredClone(messages))
            yield { type: 'text', text: 'done' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host: TestHost = await startTestHost({ plugins: [plugin] })
    cleanups.push(() => host.close())
    const root = await mkdtemp(join(tmpdir(), 'latch-dir-mentions-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const apiRoot = join(root, 'api'),
      webRoot = join(root, 'web'),
      secretDir = join(root, 'guarded')
    await Promise.all([
      mkdir(join(apiRoot, 'tests'), { recursive: true }),
      mkdir(join(webRoot, 'tests', 'unit'), { recursive: true }),
      mkdir(join(webRoot, 'packages', 'sub', 'tests'), { recursive: true }),
      mkdir(join(webRoot, 'dist', 'assets'), { recursive: true }),
      mkdir(join(webRoot, '.ssh'), { recursive: true }),
      mkdir(join(webRoot, '.git', 'hooks'), { recursive: true }),
      mkdir(secretDir, { recursive: true }),
    ])
    await Promise.all([
      writeFile(join(apiRoot, 'tests', 'api.test.ts'), 'export {}\n'),
      writeFile(join(webRoot, '.gitignore'), 'dist/\n'),
      writeFile(join(webRoot, 'tests', 'setup.ts'), 'export {}\n'),
      writeFile(join(webRoot, 'tests', 'unit', 'math.test.ts'), 'export {}\n'),
      writeFile(join(webRoot, 'packages', 'sub', 'tests', 'nested.test.ts'), 'export {}\n'),
      writeFile(join(webRoot, 'dist', 'assets', 'bundle.js'), 'export {}\n'),
      writeFile(join(webRoot, '.ssh', 'config'), 'Host *\n'),
      writeFile(join(webRoot, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n'),
      writeFile(join(secretDir, 'token.txt'), 'secret'),
      symlink(secretDir, join(webRoot, 'escape-dir')),
    ])

    const owner = await host.enroll({ listener: 'unix' })
    const project = ((await (await owner.addFolders({ paths: [apiRoot, webRoot] })).json()) as { workspace: WorkspaceInfo }).workspace
    const apiId = project.folders![0]!.id,
      webId = project.folders![1]!.id

    // Default search without `directories: true` remains strictly file-only for CommandPalette and older native clients.
    const filesOnly = await owner.json<{ files: Array<{ root: string; path: string; directory?: true }> }>(
      `workspaces/${project.id}/files/search`,
      { body: { q: 'tests', harnessId: 'standard' } },
    )
    expect(filesOnly.files.some(item => item.directory)).toBe(false)

    // Opt-in directory search ranks exact directory matches first and excludes .git, .ssh, symlinks and ignored dirs.
    const withDirs = await owner.json<{ files: Array<{ root: string; path: string; name: string; directory?: true; ignored?: true }> }>(
      `workspaces/${project.id}/files/search`,
      { body: { q: 'tests', harnessId: 'standard', directories: true, page: true, limit: 12 } },
    )
    expect(withDirs.files.slice(0, 3)).toEqual([
      { root: apiId, path: 'tests', name: 'tests', directory: true },
      { root: webId, path: 'tests', name: 'tests', directory: true },
      { root: webId, path: 'packages/sub/tests', name: 'tests', directory: true },
    ])

    // Root-scoped drill-down lists direct subdirectories and files of web's `tests/` ahead of deeper descendants.
    const drilled = await owner.json<{ files: Array<{ root: string; path: string; name: string; directory?: true }> }>(
      `workspaces/${project.id}/files/search`,
      { body: { q: `${webId}:tests/`, harnessId: 'standard', directories: true, page: true, limit: 12 } },
    )
    expect(drilled.files).toEqual([
      { root: webId, path: 'tests/unit', name: 'unit', directory: true },
      { root: webId, path: 'tests/setup.ts', name: 'setup.ts' },
      { root: webId, path: 'tests/unit/math.test.ts', name: 'math.test.ts' },
    ])

    // Ignored directories only appear with `ignored: true` when explicitly typed, while .ssh and .git never appear.
    const ignoredSearch = await owner.json<{ files: Array<{ path: string; directory?: true; ignored?: true }> }>(
      `workspaces/${project.id}/files/search`,
      { body: { q: 'dist', harnessId: 'standard', directories: true } },
    )
    expect(ignoredSearch.files).toContainEqual({ root: webId, path: 'dist', name: 'dist', directory: true, ignored: true })
    for (const forbidden of ['.ssh', '.git/', 'escape-dir']) {
      const probe = await owner.json<{ files: Array<{ path: string }> }>(`workspaces/${project.id}/files/search`, {
        body: { q: forbidden, harnessId: 'standard', directories: true },
      })
      expect(probe.files).toEqual([])
    }
    const gitPrefix = await owner.json<{ files: Array<{ path: string }> }>(`workspaces/${project.id}/files/search`, {
      body: { q: '.git', harnessId: 'standard', directories: true },
    })
    expect(gitPrefix.files.map(file => file.path)).toEqual(['.gitignore'])

    // Direct directory mention succeeds, persists `directory: true`, and passes trailing `/` to the model context.
    const dirRefs = [{ root: webId, path: 'tests', directory: true as const }]
    const created = await owner.json<{ sessionId: string }>('tasks', {
      body: {
        prompt: `inspect @${webId}:tests`,
        requestId: randomUUID(),
        workspaceId: project.id,
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'dir-mention-model', model: 'fixture' },
        fileRefs: dirRefs,
      },
    })
    await vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${created.sessionId}`)).summary.status).toBe('idle'))
    const detail = await owner.json<TaskDetail>(`tasks/${created.sessionId}`)
    expect(detail.messages[0]).toMatchObject({ fileRefs: dirRefs })
    expect(seen[0]?.findLast(message => message.role === 'user')?.content).toContain(`${join(webRoot, 'tests')}/`)
    expect(
      JSON.parse(await readFile(join(host.dataDir, 'sessions', 'runtime-store', 'sessions', sessionFileName(created.sessionId)), 'utf8'))
        .state.task.messages[0].fileRefs,
    ).toEqual(dirRefs)

    // Refuses secret/VCS/escaped directories and directory-flag mismatches against regular files or directories.
    const localRoots = [{ id: webId, path: webRoot }]
    for (const bad of [
      [{ root: webId, path: '.ssh', directory: true as const }],
      [{ root: webId, path: '.git', directory: true as const }],
      [{ root: webId, path: 'escape-dir', directory: true as const }],
      [{ root: webId, path: 'tests/setup.ts', directory: true as const }],
      [{ root: webId, path: 'tests' }],
    ]) {
      await expect(checkedFileMentions(bad, localRoots, [secretDir], '')).rejects.toMatchObject({
        code: 'file-reference-refused',
      })
    }
    await expect(
      checkedFileMentions([{ root: webId, path: 'tests', directory: true }], localRoots, [secretDir], '', undefined, undefined, {
        allowDirectories: false,
      }),
    ).rejects.toMatchObject({ code: 'file-reference-invalid' })

    // Cold paged drill-down reaches the target folder directly even when >300 files sit in alphabetically earlier folders.
    const coldRoot = join(root, 'cold-monorepo')
    await mkdir(join(coldRoot, 'a-noise'), { recursive: true })
    await mkdir(join(coldRoot, 'z-target', 'sub'), { recursive: true })
    await Promise.all(
      Array.from({ length: 320 }, (_, i) => writeFile(join(coldRoot, 'a-noise', `noise-${String(i).padStart(3, '0')}.ts`), 'export {}\n')),
    )
    await writeFile(join(coldRoot, 'z-target', 'sub', 'found.ts'), 'export {}\n')
    const coldProject = ((await (await owner.addFolders({ paths: [coldRoot] })).json()) as { workspace: WorkspaceInfo }).workspace
    const coldDrilled = await owner.json<{ files: Array<{ path: string; directory?: true }> }>(
      `workspaces/${coldProject.id}/files/search`,
      { body: { q: 'z-target/', harnessId: 'standard', directories: true, page: true, limit: 12 } },
    )
    expect(coldDrilled.files.map(item => [item.path, Boolean(item.directory)])).toContainEqual(['z-target/sub', true])
  })
})
