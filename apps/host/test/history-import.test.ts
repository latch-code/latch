import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HistoryImportResult, HistoryList, HistoryPreview, HistorySources, TaskDetail, TaskSummary } from '@latch-code/protocol'
import {
  FAKE_ACP_AGENT,
  FAKE_HISTORY_SECRETS,
  fakeConversation,
  fakeLongConversation,
  writeFakeHistory,
  type TestDevice,
} from '@latch-code/testkit'
import { AuditLog } from '../src/audit.ts'
import { HistoryReceipts, PREVIEW_BYTES, PREVIEW_MESSAGE_BYTES, previewMessages, textSeed } from '../src/history-import.ts'
import { HarnessHub } from '../src/hub.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const SLOW = { timeout: 15_000 }
const CODEX_ENV = {
  FAKE_ACP_CONFIG: 'options',
  FAKE_ACP_MODES: 'read-only,workspace-write,agent,agent-full-access',
  FAKE_ACP_INITIAL_MODE: 'agent-full-access',
  FAKE_ACP_CAPS: 'list,load,resume,close,delete,dirs',
}

interface LogEntry {
  event: string
  method?: string | null
  params?: Record<string, unknown>
}

/**
 * A Host on directories that outlive it (so it can restart on them), the fake agent as Codex with history sessions, and
 * a project of two folders. `restart` closes the Host and starts another on the same data.
 */
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-history-host-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const workspaceRoot = join(root, 'workspace')
  const main = join(workspaceRoot, 'app')
  const other = join(workspaceRoot, 'docs')
  const outside = join(root, 'elsewhere')
  for (const folder of [main, join(main, 'web'), other, outside]) await mkdir(folder, { recursive: true })
  const history = await writeFakeHistory(root, [
    {
      sessionId: 'ext-main',
      cwd: main,
      title: `Login bug ${FAKE_HISTORY_SECRETS.openai}`,
      updatedAt: '2026-11-10T08:00:00.000Z',
      updates: fakeConversation(),
    },
    {
      sessionId: 'ext-sub',
      cwd: join(main, 'web'),
      title: 'Web build',
      updatedAt: '2026-11-11T08:00:00.000Z',
      updates: fakeConversation(),
    },
    { sessionId: 'ext-other', cwd: other, title: 'Docs session', updates: [] },
    { sessionId: 'ext-outside', cwd: outside, title: 'Outside secret title', updates: [] },
    { sessionId: 'ext-busy', cwd: main, title: 'Open in a terminal', busy: true, updates: [] },
    { sessionId: 'ext-long', cwd: main, title: 'Long', updatedAt: '2026-11-01T08:00:00.000Z', updates: fakeLongConversation(80, 6_000) },
  ])
  const agentLog = join(root, 'agent.log')
  const env = { ...CODEX_ENV, FAKE_ACP_STATE: join(root, 'agent-state.json'), FAKE_ACP_LOG: agentLog, FAKE_ACP_HISTORY_FILE: history }
  let t: TestHost = await startTestHost({ dataDir, workspaceRoot })
  let owner = await t.enroll({ listener: 'unix' })
  const saved = await owner.confirmed('agents', {
    method: 'POST',
    body: { id: 'codex', name: 'Codex', presetId: 'codex', command: process.execPath, args: [FAKE_ACP_AGENT], env },
  })
  expect(saved.status).toBe(201)
  const plain = await owner.confirmed('agents', {
    method: 'POST',
    body: { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_LOG: join(root, 'plain.log') } },
  })
  expect(plain.status).toBe(201)
  const added = await owner.addFolders({ paths: [main, other] })
  expect(added.status).toBe(201)
  const projectId = ((await added.json()) as { workspace: { id: string } }).workspace.id
  cleanups.push(() => t.close())
  return {
    root,
    main,
    env,
    projectId,
    get t() {
      return t
    },
    get owner() {
      return owner
    },
    async restart() {
      await t.close()
      t = await startTestHost({ dataDir, workspaceRoot })
      owner = await t.enroll({ listener: 'unix' })
    },
    async plainLog(): Promise<LogEntry[]> {
      const text = await readFile(join(root, 'plain.log'), 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as LogEntry)
    },
    async log(): Promise<LogEntry[]> {
      const text = await readFile(agentLog, 'utf8').catch(() => '')
      return text
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as LogEntry)
    },
    async audit(): Promise<string[]> {
      const text = await readFile(join(dataDir, 'audit', 'audit.jsonl'), 'utf8')
      return text
        .trim()
        .split('\n')
        .map(line => (JSON.parse(line) as { action: string }).action)
        .filter(action => action.startsWith('history.'))
    },
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

const list = (f: Fixture, device: TestDevice = f.owner) =>
  device.json<HistoryList>('history/list', { method: 'POST', body: { projectId: f.projectId, harnessId: 'codex' } })
const handleOf = (rows: HistoryList['rows'], title: string) => rows.find(row => row.title === title)!.handle
const importOf = (device: TestDevice, body: Record<string, unknown>) => device.request('history/imports', { method: 'POST', body })
const received = (log: LogEntry[], method: string) => log.filter(entry => entry.event === 'recv' && entry.method === method)

describe('接入已有会话 on the Host', () => {
  it('uses the account store when a native session ID appears in two Codex directories', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-history-accounts-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const bin = join(root, 'bin')
    const main = join(root, 'project')
    const work = join(root, 'work-account')
    const personal = join(root, 'personal-account')
    for (const directory of [bin, main, work, personal]) await mkdir(directory)
    await writeFile(
      join(bin, 'codex-acp'),
      [
        '#!/bin/sh',
        'export FAKE_ACP_CONFIG=options FAKE_ACP_MODES=read-only,workspace-write,agent,agent-full-access',
        'export FAKE_ACP_INITIAL_MODE=agent-full-access FAKE_ACP_CAPS=list,load,resume,close,delete,dirs',
        'export FAKE_ACP_STATE="$CODEX_HOME/state.json" FAKE_ACP_HISTORY_FILE="$CODEX_HOME/fake-history.json"',
        `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
      ].join('\n'),
      { mode: 0o755 },
    )
    const t = await startTestHost({ commandDirectories: () => [bin] })
    cleanups.push(() => t.close())
    const owner = await t.enroll({ listener: 'unix' })
    const added = await owner.addFolders({ paths: [main] })
    expect(added.status).toBe(201)
    const { workspace }: { workspace: { id: string } } = await added.json()
    const bind = async (name: string, accountDirectory: string) =>
      (
        await owner.confirmedJson<{ agent: { id: string } }>('agents', {
          body: { name, accountDirectory, sessions: 'separate', presetId: 'codex', command: 'codex-acp', args: [] },
        })
      ).agent.id
    const workId = await bind('Codex · Work', work)
    const personalId = await bind('Codex · Personal', personal)
    const own = await owner.confirmedJson<{ sessionId: string }>('tasks', {
      body: { prompt: 'Work account session', requestId: randomUUID(), mode: 'agent', harnessId: workId, workspaceId: workspace.id },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${own.sessionId}`)).summary.status, SLOW).toBe('idle')
    const nativeIds = Object.keys(JSON.parse(await readFile(join(work, 'state.json'), 'utf8')))
    expect(nativeIds).toHaveLength(1)
    await writeFakeHistory(personal, [{ sessionId: nativeIds[0], cwd: main, title: 'Personal session', updates: fakeConversation() }])
    const listAccount = (harnessId: string) => owner.json<HistoryList>('history/list', { body: { harnessId, projectId: workspace.id } })
    expect((await listAccount(workId)).rows).toEqual([])
    const personalRows = (await listAccount(personalId)).rows
    expect(personalRows.map(row => row.title)).toEqual(['Personal session'])
    const preview = await owner.json<HistoryPreview>('history/previews', { body: { handle: personalRows[0].handle } })
    const imported = await importOf(owner, { requestId: randomUUID(), previewId: preview.previewId })
    expect(imported.status).toBe(201)
    expect((await listAccount(personalId)).rows[0]?.importedTaskId).toEqual(expect.any(String))
  })

  it('lists the project’s sessions only: main folder and below, a count for its other folders, none from outside or from Latch', async () => {
    const f = await fixture()
    // The catalog says which harness lists its sessions and which takes a text rebuild.
    const harnesses = (await f.owner.json<{ catalog: { harnesses: Array<{ id: string; history?: unknown }> } }>('snapshot')).catalog
      .harnesses
    expect(harnesses.find(harness => harness.id === 'codex')?.history).toEqual({ list: true, rebuild: true })
    expect(harnesses.find(harness => harness.id === 'fake')?.history).toEqual({ rebuild: true })
    expect(harnesses.find(harness => harness.id === 'standard')?.history).toBeUndefined()
    const sources = await f.owner.json<HistorySources>(`history/sources?projectId=${f.projectId}`)
    expect(sources.sources).toEqual([{ harnessId: 'codex', label: 'Codex', available: true }])
    // A session Latch started itself in the project is Latch's to continue.
    const own = await f.owner.confirmed('tasks', {
      method: 'POST',
      body: { prompt: 'echo mine', requestId: randomUUID(), mode: 'agent', harnessId: 'codex', workspaceId: f.projectId },
    })
    expect(own.status).toBe(201)
    const { sessionId } = (await own.json()) as { sessionId: string }
    await expect.poll(async () => (await f.owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, SLOW).toBe('idle')

    const listed = await list(f)
    expect(listed.rows.map(row => [row.title, row.subdir])).toEqual([
      ['Web build', 'web'],
      ['Login bug [redacted]', ''],
      ['Long', ''],
      ['Open in a terminal', ''],
    ])
    expect(listed.otherFolders).toBe(1)
    expect(listed.scanned).toBe(7)
    expect(JSON.stringify(listed)).not.toContain('Outside')
    expect(JSON.stringify(listed)).not.toContain('echo mine')
    expect(listed.rows.every(row => /^hh_[a-f0-9]{32}$/u.test(row.handle))).toBe(true)
    // Nothing was loaded to list them.
    expect(received(await f.log(), 'session/load')).toEqual([])
    expect(await f.audit()).toEqual(['history.list'])
  })

  it('counts the OpenCode sessions left out for their own folder grants, in the project only, and says a preview cannot tell use elsewhere', async () => {
    const f = await fixture()
    const other = join(f.root, 'workspace', 'docs')
    const history = join(await mkdtemp(join(f.root, 'opencode-')), 'history')
    await mkdir(history)
    const file = await writeFakeHistory(history, [
      { sessionId: 'oc-main', cwd: f.main, title: 'Plain session', updates: fakeConversation() },
      { sessionId: 'oc-granted', cwd: f.main, title: 'Granted secret title', additionalDirectories: [other], updates: [] },
      { sessionId: 'oc-granted-sub', cwd: join(f.main, 'web'), title: 'Granted below', additionalDirectories: [other], updates: [] },
      // Neither in the primary folder: not counted, as a listed session there would not be shown.
      { sessionId: 'oc-granted-other', cwd: other, title: 'Granted in docs', additionalDirectories: [f.main], updates: [] },
      {
        sessionId: 'oc-granted-out',
        cwd: join(f.root, 'elsewhere'),
        title: 'Granted outside',
        additionalDirectories: [f.main],
        updates: [],
      },
    ])
    const saved = await f.owner.confirmed('agents', {
      method: 'POST',
      body: {
        id: 'opencode',
        name: 'OpenCode',
        presetId: 'opencode',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: {
          FAKE_ACP_CONFIG: 'options',
          FAKE_ACP_SHAPE: 'opencode',
          FAKE_ACP_MODES: 'plan,build,auto-edit,yolo',
          FAKE_ACP_INITIAL_MODE: 'build',
          FAKE_ACP_CAPS: 'list,load,resume,close,delete,dirs',
          FAKE_ACP_VERSION: '2.2.6',
          FAKE_ACP_STATE: join(history, 'state.json'),
          FAKE_ACP_HISTORY_FILE: file,
        },
      },
    })
    expect(saved.status).toBe(201)
    const listed = await f.owner.json<HistoryList>('history/list', {
      method: 'POST',
      body: { projectId: f.projectId, harnessId: 'opencode' },
    })
    expect(listed.rows.map(row => row.title)).toEqual(['Plain session'])
    expect(listed.withheld).toBe(2)
    expect(JSON.stringify(listed)).not.toContain('Granted')
    const preview = await f.owner.json<HistoryPreview>('history/previews', {
      method: 'POST',
      body: { handle: handleOf(listed.rows, 'Plain session') },
    })
    expect(preview.useUnknown).toBe(true)
    // Brought in and continued: a driver that takes no other folders still checks the session against the project.
    const created = await importOf(f.owner, { requestId: randomUUID(), previewId: preview.previewId })
    expect(created.status).toBe(201)
    const { taskId } = (await created.json()) as HistoryImportResult
    const prompt = await f.owner.request(`tasks/${taskId}/prompt`, {
      method: 'POST',
      body: { prompt: 'echo onward', requestId: randomUUID() },
    })
    expect(prompt.status).toBeLessThan(300)
    await expect.poll(async () => (await f.owner.json<TaskDetail>(`tasks/${taskId}`)).messages.at(-1)?.text, SLOW).toBe('echo: echo onward')
    expect((await f.owner.json<TaskDetail>(`tasks/${taskId}`)).summary).toMatchObject({
      harnessId: 'opencode',
      imported: { mode: 'native' },
    })
    // Codex holds a lock and lists nothing as withheld: neither field appears.
    const codex = await list(f)
    expect(codex).not.toHaveProperty('withheld')
    const own = await f.owner.json<HistoryPreview>('history/previews', {
      method: 'POST',
      body: { handle: handleOf(codex.rows, 'Web build') },
    })
    expect(own).not.toHaveProperty('useUnknown')
  })

  it('previews within its limits, redacted and without tool output, and refuses a session open elsewhere', async () => {
    const f = await fixture()
    const rows = (await list(f)).rows
    const preview = await f.owner.json<HistoryPreview>('history/previews', {
      method: 'POST',
      body: { handle: handleOf(rows, 'Login bug [redacted]') },
    })
    const text = JSON.stringify(preview)
    expect(text).not.toContain(FAKE_HISTORY_SECRETS.openai)
    expect(text).not.toContain(FAKE_HISTORY_SECRETS.gateway)
    expect(text).not.toContain('OPENAI_API_KEY')
    expect(text).not.toContain('hidden reasoning')
    expect(preview.turns).toBe(2)
    expect(preview.messages.find(message => message.role === 'tool')).toEqual({
      role: 'tool',
      text: 'Run printenv',
      outputHidden: true,
      status: 'completed',
    })
    expect(received(await f.log(), 'session/prompt')).toEqual([])

    const long = await f.owner.json<HistoryPreview>('history/previews', { method: 'POST', body: { handle: handleOf(rows, 'Long') } })
    expect(long.messages.length).toBeLessThanOrEqual(40)
    expect(long.truncated).toBe(true)
    expect(long.messages.every(message => Buffer.byteLength(message.text) <= PREVIEW_MESSAGE_BYTES)).toBe(true)
    expect(long.messages.at(-1)).toMatchObject({ role: 'assistant', clipped: true })
    expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThanOrEqual(PREVIEW_BYTES)
    // The first preview of the device was closed when the second opened.
    expect(received(await f.log(), 'session/close').map(entry => entry.params?.sessionId)).toEqual(['ext-main'])

    const busy = await f.owner.request('history/previews', { method: 'POST', body: { handle: handleOf(rows, 'Open in a terminal') } })
    expect(busy.status).toBe(409)
    expect(await busy.json()).toMatchObject({ error: 'history-session-busy' })
    expect(received(await f.log(), 'session/load').filter(entry => entry.params?.sessionId === 'ext-busy')).toHaveLength(1)
    expect(await f.audit()).toEqual(['history.list', 'history.preview', 'history.preview', 'history.preview'])
  }, 30_000)

  it('imports once: the same request answers the same session after a restart, another request is told where it is', async () => {
    const f = await fixture()
    const rows = (await list(f)).rows
    const preview = await f.owner.json<HistoryPreview>('history/previews', {
      method: 'POST',
      body: { handle: handleOf(rows, 'Login bug [redacted]') },
    })
    const body = { requestId: randomUUID(), previewId: preview.previewId }
    const created = await importOf(f.owner, body)
    expect(created.status).toBe(201)
    const result = (await created.json()) as HistoryImportResult
    expect(result).toMatchObject({ requestId: body.requestId, mode: 'native' })
    expect(await f.owner.json<HistoryImportResult>('history/imports', { method: 'POST', body })).toEqual(result)
    expect(await f.owner.json<HistoryImportResult>(`history/imports/${body.requestId}`)).toEqual(result)

    const detail = await f.owner.json<TaskDetail>(`tasks/${result.taskId}`)
    expect(detail.summary).toMatchObject({
      harnessId: 'codex',
      workspaceId: f.projectId,
      agentPrivate: true,
      imported: { from: 'codex', mode: 'native' },
    })
    expect(detail.messages.filter(message => message.imported).length).toBeGreaterThan(0)
    expect(JSON.stringify(detail.messages)).not.toContain(FAKE_HISTORY_SECRETS.openai)

    await f.restart()
    expect(await f.owner.json<HistoryImportResult>(`history/imports/${body.requestId}`)).toEqual(result)
    const relisted = await list(f)
    expect(relisted.rows.find(row => row.importedTaskId)).toMatchObject({ title: 'Login bug [redacted]', importedTaskId: result.taskId })
    const again = await importOf(f.owner, { requestId: randomUUID(), handle: handleOf(relisted.rows, 'Login bug [redacted]') })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ error: 'history-already-imported', taskId: result.taskId })

    // Continued natively, with Latch's own mode, not the one the session ran in.
    const prompt = await f.owner.request(`tasks/${result.taskId}/prompt`, {
      method: 'POST',
      body: { prompt: 'echo onward', requestId: randomUUID() },
    })
    expect(prompt.status).toBeLessThan(300)
    await expect
      .poll(async () => (await f.owner.json<TaskDetail>(`tasks/${result.taskId}`)).messages.at(-1)?.text, SLOW)
      .toBe('echo: echo onward')
    const log = await f.log()
    expect(received(log, 'session/resume').map(entry => entry.params?.sessionId)).toEqual(['ext-main'])
    expect(received(log, 'session/set_config_option').map(entry => entry.params?.value)).toContain('read-only')

    // Deleting it in Latch leaves the agent's own session.
    const removed = await f.owner.confirmed(`tasks/${result.taskId}`, { method: 'DELETE' })
    expect(removed.status).toBeLessThan(300)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(received(await f.log(), 'session/delete')).toEqual([])
    expect(await f.audit()).toEqual(['history.list', 'history.preview', 'history.import', 'history.list'])
  }, 60_000)

  it('keeps imported sessions from a device without all data, and refuses it every step', async () => {
    const f = await fixture()
    const rows = (await list(f)).rows
    const created = (await (
      await importOf(f.owner, { requestId: randomUUID(), handle: handleOf(rows, 'Web build') })
    ).json()) as HistoryImportResult
    expect(created.mode).toBe('native')
    const work = await f.t.enroll({ listener: 'loopback-tcp' })
    await f.owner.json(`devices/${work.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
    for (const [path, init] of [
      [`history/sources?projectId=${f.projectId}`, {}],
      ['history/list', { method: 'POST', body: { projectId: f.projectId, harnessId: 'codex' } }],
      ['history/previews', { method: 'POST', body: { handle: handleOf(rows, 'Long') } }],
      ['history/imports', { method: 'POST', body: { requestId: randomUUID(), handle: handleOf(rows, 'Long') } }],
    ] as const) {
      const response = await work.request(path, init)
      expect(response.status).toBe(403)
    }
    expect((await work.request(`tasks/${created.taskId}`)).status).toBe(403)
    const snapshot = await work.json<{ tasks: TaskSummary[]; catalog: { features: { historyImport?: number } } }>('snapshot')
    expect(snapshot.tasks.map(task => task.id)).not.toContain(created.taskId)
    expect(snapshot.catalog.features.historyImport).toBeUndefined()
    // A fork of it is as private.
    const detail = await f.owner.json<TaskDetail>(`tasks/${created.taskId}`)
    const fork = await f.owner.confirmed('tasks', {
      method: 'POST',
      body: {
        forkOf: { taskId: created.taskId, upToMessageId: detail.messages.at(-1)!.id },
        requestId: randomUUID(),
        harnessId: 'fake',
        workspaceId: f.projectId,
      },
    })
    expect(fork.status).toBe(201)
    const forked = ((await fork.json()) as { sessionId: string }).sessionId
    expect((await work.request(`tasks/${forked}`)).status).toBe(403)
  }, 60_000)

  it('rebuilds as text for another harness, marked as such, and sends nothing until the person’s first message', async () => {
    const f = await fixture()
    const rows = (await list(f)).rows
    const response = await importOf(f.owner, { requestId: randomUUID(), handle: handleOf(rows, 'Login bug [redacted]'), harnessId: 'fake' })
    expect(response.status).toBe(201)
    const result = (await response.json()) as HistoryImportResult
    expect(result.mode).toBe('text')
    const waiting = await f.owner.json<TaskDetail>(`tasks/${result.taskId}`)
    expect(waiting.summary).toMatchObject({
      harnessId: 'fake',
      status: 'idle',
      agentPrivate: true,
      imported: { from: 'codex', mode: 'text' },
    })
    expect(waiting.messages.filter(message => message.role === 'user')).toEqual([])
    // No turn yet: the driver was never prompted.
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(received(await f.plainLog(), 'session/prompt')).toEqual([])

    const sent = await f.owner.request(`tasks/${result.taskId}/prompt`, {
      method: 'POST',
      body: { prompt: 'echo go on', requestId: randomUUID() },
    })
    expect(sent.status).toBeLessThan(300)
    await expect.poll(async () => received(await f.plainLog(), 'session/prompt').length, SLOW).toBe(1)
    const prompted = (received(await f.plainLog(), 'session/prompt')[0]!.params!.prompt as Array<{ text: string }>)[0]!.text
    expect(prompted).toContain('按文字重建，不是原样恢复')
    expect(prompted.endsWith('echo go on')).toBe(true)
    const detail = await f.owner.json<TaskDetail>(`tasks/${result.taskId}`)
    const first = detail.messages.find(message => message.role === 'user')!.text
    expect(first).toContain('The bug is in the session check.')
    expect(first).not.toContain('OPENAI_API_KEY')
    expect(first).not.toContain('hidden reasoning')
    expect(first).not.toContain(FAKE_HISTORY_SECRETS.openai)
    expect(first.slice(0, detail.summary.imported!.prefixLength!)).not.toContain('echo go on')
    expect(first.slice(detail.summary.imported!.prefixLength!)).toBe('echo go on')
    // The page folds the rebuilt conversation away by the first message's own provenance.
    expect(detail.messages.find(message => message.role === 'user')!.importContext).toEqual({
      from: 'Codex',
      prefixLength: detail.summary.imported!.prefixLength!,
    })
    // The same source cannot be brought in a second time, natively or not.
    const again = await importOf(f.owner, { requestId: randomUUID(), handle: handleOf((await list(f)).rows, 'Login bug [redacted]') })
    expect(await again.json()).toMatchObject({ error: 'history-already-imported', taskId: result.taskId })
  }, 60_000)

  it('drops the rebuilt text when the first message starts a new context', async () => {
    const f = await fixture()
    const rows = (await list(f)).rows
    const result = (await (
      await importOf(f.owner, { requestId: randomUUID(), handle: handleOf(rows, 'Login bug [redacted]'), harnessId: 'fake' })
    ).json()) as HistoryImportResult
    expect((await f.owner.json<TaskDetail>(`tasks/${result.taskId}`)).summary.imported?.prefixLength).toBeGreaterThan(0)
    const sent = await f.owner.request(`tasks/${result.taskId}/prompt`, {
      method: 'POST',
      body: { prompt: 'echo fresh start', requestId: randomUUID(), freshContext: true },
    })
    expect(sent.status).toBeLessThan(300)
    await expect.poll(async () => received(await f.plainLog(), 'session/prompt').length, SLOW).toBe(1)
    expect(JSON.stringify(received(await f.plainLog(), 'session/prompt')[0]!.params)).not.toContain('按文字重建')
    const detail = await f.owner.json<TaskDetail>(`tasks/${result.taskId}`)
    expect(detail.summary.imported).toEqual({ from: 'codex', mode: 'text' })
    expect(detail.messages.find(message => message.role === 'user')!.text).toBe('echo fresh start')
    expect(detail.messages.find(message => message.role === 'user')!.importContext).toBeUndefined()
  }, 60_000)

  it('brings in an external session once across definitions that run the same adapter, and keeps only ids in a finished receipt', async () => {
    const f = await fixture()
    const rows = (await list(f)).rows
    const body = { requestId: randomUUID(), handle: handleOf(rows, 'Web build') }
    const result = (await (await importOf(f.owner, body)).json()) as HistoryImportResult
    const receipts = await readFile(join(f.root, 'data', 'history-imports.json'), 'utf8')
    expect(receipts).toContain(result.taskId)
    expect(receipts).not.toContain('Web build')
    expect(receipts).not.toContain(f.main)
    const twin = await f.owner.confirmed('agents', {
      method: 'POST',
      body: { id: 'codex-two', name: 'Codex Two', presetId: 'codex', command: process.execPath, args: [FAKE_ACP_AGENT], env: f.env },
    })
    expect(twin.status).toBe(201)
    const other = await f.owner.json<HistoryList>('history/list', {
      method: 'POST',
      body: { projectId: f.projectId, harnessId: 'codex-two' },
    })
    expect(other.rows.find(row => row.title === 'Web build')).toMatchObject({ importedTaskId: result.taskId })
    expect((await f.owner.request('agents/codex', { method: 'PUT', body: { enabled: false } })).status).toBe(200)
    expect(await (await importOf(f.owner, body)).json()).toEqual(result)
    const again = await importOf(f.owner, { requestId: randomUUID(), handle: handleOf(other.rows, 'Web build') })
    expect(again.status).toBe(409)
    expect(await again.json()).toMatchObject({ error: 'history-already-imported', taskId: result.taskId })
  }, 60_000)

  it('answers the receipt of an import still in flight as running, and a rebuild sent twice makes one session', async () => {
    const f = await fixture()
    const rows = (await list(f)).rows
    // Held at its audit record: accepted, not on record yet.
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    const append = AuditLog.prototype.append
    vi.spyOn(AuditLog.prototype, 'append').mockImplementation(async function (this: AuditLog, event) {
      if (event.action === 'history.import') await held
      return append.call(this, event)
    })
    const requestId = randomUUID()
    const first = importOf(f.owner, { requestId, handle: handleOf(rows, 'Web build') })
    let receipt = await f.owner.request(`history/imports/${requestId}`)
    for (let tries = 0; receipt.status === 404 && tries < 50; tries++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      receipt = await f.owner.request(`history/imports/${requestId}`)
    }
    expect(receipt.status).toBe(202)
    expect(await receipt.json()).toEqual({ requestId, state: 'pending' })
    release()
    const result = (await (await first).json()) as HistoryImportResult
    vi.restoreAllMocks()
    expect(await f.owner.json<HistoryImportResult>(`history/imports/${requestId}`)).toEqual(result)
    // 按文字重建 from that session: the same request twice at once, then again, is one new session.
    const before = (await f.owner.json<{ tasks: unknown[] }>('snapshot')).tasks.length
    const rebuild = { requestId: randomUUID(), fromTaskId: result.taskId, harnessId: 'fake' }
    const [a, b] = await Promise.all([importOf(f.owner, rebuild), importOf(f.owner, rebuild)])
    const answers = [(await a.json()) as HistoryImportResult, (await b.json()) as HistoryImportResult]
    const again = (await (await importOf(f.owner, rebuild)).json()) as HistoryImportResult
    expect(new Set([answers[0]!.taskId, answers[1]!.taskId, again.taskId]).size).toBe(1)
    expect((await f.owner.json<{ tasks: unknown[] }>('snapshot')).tasks.length).toBe(before + 1)
  }, 60_000)
  it('refuses an import whose audit record cannot be written, and leaves nothing behind', async () => {
    const f = await fixture()
    const rows = (await list(f)).rows
    const append = AuditLog.prototype.append
    vi.spyOn(AuditLog.prototype, 'append').mockImplementation(function (this: AuditLog, event) {
      if (event.action === 'history.import') return Promise.reject(new Error('disk full'))
      return append.call(this, event)
    })
    const requestId = randomUUID()
    const refused = await importOf(f.owner, { requestId, handle: handleOf(rows, 'Web build') })
    expect(refused.status).toBeGreaterThanOrEqual(500)
    expect(received(await f.log(), 'session/load')).toEqual([])
    expect((await f.owner.request(`history/imports/${requestId}`)).status).toBe(404)
    vi.restoreAllMocks()
    expect((await importOf(f.owner, { requestId, handle: handleOf(rows, 'Web build') })).status).toBe(201)
  }, 60_000)
})

describe('preview and seed limits', () => {
  it('keeps the last 40 messages within 4 KiB each and 256 KiB in all, tools by title only', () => {
    const messages = Array.from({ length: 100 }, (_, index) => ({
      id: `${index}`,
      role: index % 3 === 2 ? ('tool' as const) : ('assistant' as const),
      text: `${'é'.repeat(5_000)} ${FAKE_HISTORY_SECRETS.gateway}`,
      tool: { title: `call ${index}`, output: FAKE_HISTORY_SECRETS.openai },
      state: 'completed' as const,
    }))
    const shown = previewMessages(messages)
    expect(shown.cut).toBe(true)
    expect(shown.messages.length).toBeLessThanOrEqual(40)
    expect(shown.messages.every(message => Buffer.byteLength(message.text) <= PREVIEW_MESSAGE_BYTES)).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(shown.messages))).toBeLessThanOrEqual(PREVIEW_BYTES)
    expect(JSON.stringify(shown)).not.toContain(FAKE_HISTORY_SECRETS.openai)
    expect(shown.messages.find(message => message.role === 'tool')).toMatchObject({
      outputHidden: true,
      text: expect.stringMatching(/^call /u),
    })
  })

  it('seeds a rebuild from user and agent text only, keeping the last 200,000 characters', () => {
    const seed = textSeed(
      [
        { id: '1', role: 'user', text: 'u'.repeat(150_000) },
        { id: '2', role: 'tool', text: 'TOOL OUTPUT' },
        { id: '3', role: 'assistant', text: 'a'.repeat(150_000), reasoning: 'THOUGHT' },
      ],
      'Codex',
    )!
    expect(seed.truncated).toBe(true)
    expect(seed.text).toContain('按文字重建，不是原样恢复')
    expect(seed.text).not.toContain('TOOL OUTPUT')
    expect(seed.text).not.toContain('THOUGHT')
    expect(seed.prefixLength).toBe(seed.text.length)
  })
})

describe('deleting an imported session’s original', () => {
  /** The fake agent as Claude's adapter (whose `session/delete` deletes Claude's transcript), with the same history. */
  async function claude(f: Fixture) {
    const saved = await f.owner.confirmed('agents', {
      method: 'POST',
      body: {
        id: 'claude',
        name: 'Claude Agent',
        presetId: 'claude-agent',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: {
          ...f.env,
          FAKE_ACP_VERSION: '0.101.0',
          FAKE_ACP_MODES: 'default,acceptEdits,plan,bypassPermissions',
          FAKE_ACP_INITIAL_MODE: 'default',
          FAKE_ACP_STATE: join(f.root, 'claude-state.json'),
        },
      },
    })
    expect(saved.status).toBe(201)
    const rows = (
      await f.owner.json<HistoryList>('history/list', { method: 'POST', body: { projectId: f.projectId, harnessId: 'claude' } })
    ).rows
    const imported = async (title: string) =>
      ((await (await importOf(f.owner, { requestId: randomUUID(), handle: handleOf(rows, title) })).json()) as HistoryImportResult).taskId
    return { imported }
  }

  const deletes = (log: LogEntry[]) => received(log, 'session/delete').map(entry => entry.params?.sessionId)

  it('is offered only where the harness deletes its own record, off unless chosen, and on record before it is asked', SLOW, async () => {
    const f = await fixture()
    const catalog = async () =>
      (await f.owner.json<{ catalog: { harnesses: Array<{ id: string; history?: unknown }> } }>('snapshot')).catalog.harnesses
    expect((await catalog()).find(item => item.id === 'codex')?.history).toEqual({ list: true, rebuild: true })
    const c = await claude(f)
    expect((await catalog()).find(item => item.id === 'claude')?.history).toMatchObject({ list: true, deleteOriginal: true })

    // Kept by default.
    const kept = await c.imported('Web build')
    expect((await f.owner.request(`tasks/${kept}`, { method: 'DELETE' })).status).toBe(200)
    // Chosen for this one deletion.
    const chosen = await c.imported('Login bug [redacted]')
    expect((await f.owner.request(`tasks/${chosen}?original=1`, { method: 'DELETE' })).status).toBe(200)
    await vi.waitFor(async () => expect(deletes(await f.log())).toContain('ext-main'), { timeout: 10_000, interval: 50 })
    expect(deletes(await f.log())).not.toContain('ext-sub')
    expect(await f.audit()).toContain('history.original.deleted')

    // Nothing to delete with it: a session Latch started, and a harness that cannot.
    const codex = await importOf(f.owner, { requestId: randomUUID(), handle: handleOf((await list(f)).rows, 'Long') })
    const codexTask = ((await codex.json()) as HistoryImportResult).taskId
    const refused = await f.owner.request(`tasks/${codexTask}?original=1`, { method: 'DELETE' })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ error: 'delete-original-unsupported' })
    // Refused before anything was deleted: the session is still there.
    expect((await f.owner.request(`tasks/${codexTask}`)).status).toBe(200)
  })
})

describe('history across devices and restarts', () => {
  async function addTwin(f: Fixture) {
    const response = await f.owner.confirmed('agents', {
      method: 'POST',
      body: { id: 'codex-two', name: 'Codex Two', presetId: 'codex', command: process.execPath, args: [FAKE_ACP_AGENT], env: f.env },
    })
    expect(response.status).toBe(201)
  }

  async function native(f: Fixture) {
    const handle = handleOf((await list(f)).rows, 'Web build')
    return (await f.owner.json<HistoryImportResult>('history/imports', { body: { requestId: randomUUID(), handle } })).taskId
  }

  function send(f: Fixture, taskId: string, prompt: string, freshContext = false) {
    return f.owner.request(`tasks/${taskId}/prompt`, {
      body: { prompt, requestId: randomUUID(), ...(freshContext ? { freshContext } : {}) },
    })
  }

  async function loseSession(f: Fixture, taskId: string) {
    await writeFakeHistory(f.root, [])
    await writeFile(f.env.FAKE_ACP_STATE, '{}')
    const refused = await send(f, taskId, 'echo check')
    expect(await refused.json()).toMatchObject({ error: 'harness-session-lost' })
  }

  it('keeps the last list of another Harness usable in the same device window', async () => {
    const f = await fixture()
    await addTwin(f)
    const handle = handleOf((await list(f)).rows, 'Web build')
    await f.owner.json('history/list', { body: { projectId: f.projectId, harnessId: 'codex-two' } })
    const response = await f.owner.request('history/previews', { body: { handle } })
    expect(response.status).toBe(201)
    for (let n = 0; n < 7; n++) await list(f)
    const evicted = await f.owner.request('history/previews', { body: { handle } })
    expect(evicted.status).toBe(410)
    expect(await evicted.json()).toMatchObject({ error: 'history-handle-expired' })
  })

  it.each(['codex', 'codex-two'])('imports once across two devices that use codex and %s on the same store', async second => {
    const f = await fixture()
    if (second !== 'codex') await addTwin(f)
    const other = await f.t.enroll({ listener: 'unix' })
    const devices = [f.owner, other]
    const previews = await Promise.all(
      devices.map(async (device, index) => {
        const harnessId = index === 0 ? 'codex' : second
        const { rows } = await device.json<HistoryList>('history/list', { body: { projectId: f.projectId, harnessId } })
        return device.json<HistoryPreview>('history/previews', { body: { handle: handleOf(rows, 'Web build') } })
      }),
    )
    const both = await Promise.all(
      devices.map((device, index) => importOf(device, { requestId: randomUUID(), previewId: previews[index]!.previewId })),
    )
    const answers = await Promise.all(both.map(async response => (await response.json()) as { taskId: string }))
    const { tasks } = await f.owner.json<{ tasks: TaskSummary[] }>('snapshot')
    expect({
      status: both.map(r => r.status).sort(),
      ids: new Set(answers.map(a => a.taskId)).size,
      count: tasks.filter(s => s.imported).length,
    }).toEqual({ status: [201, 409], ids: 1, count: 1 })
  })

  it('reuses the first rebuild of a lost session even with a new request ID', async () => {
    const f = await fixture()
    const fromTaskId = await native(f)
    await loseSession(f, fromTaskId)
    const rebuild = () => importOf(f.owner, { requestId: randomUUID(), fromTaskId, harnessId: 'fake' })
    const first = await rebuild()
    expect(first.status).toBe(201)
    const { taskId } = (await first.json()) as HistoryImportResult
    await f.restart()
    const next = await rebuild()
    const { tasks } = await f.owner.json<{ tasks: TaskSummary[] }>('snapshot')
    expect(tasks.filter(t => t.imported?.fromTaskId === fromTaskId)).toHaveLength(1)
    expect(next.status).toBe(409)
    expect(await next.json()).toMatchObject({ error: 'history-already-imported', taskId })
  })

  it('keeps a rebuilt original read-only if the Harness finds the old session again', async () => {
    const f = await fixture()
    const fromTaskId = await native(f)
    const before = await readFile(f.env.FAKE_ACP_HISTORY_FILE, 'utf8')
    await loseSession(f, fromTaskId)
    const rebuilt = await importOf(f.owner, { requestId: randomUUID(), fromTaskId, harnessId: 'fake' })
    expect(rebuilt.status).toBe(201)
    const { taskId } = (await rebuilt.json()) as HistoryImportResult
    await writeFile(f.env.FAKE_ACP_HISTORY_FILE, before)
    const response = await send(f, fromTaskId, 'echo after recovery')
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'session-read-only' })
    const queued = await f.owner.request(`tasks/${fromTaskId}/prompt`, {
      body: { prompt: 'echo queue', requestId: randomUUID(), queue: true },
    })
    expect(await queued.json()).toMatchObject({ error: 'session-read-only' })
    expect(received(await f.log(), 'session/prompt')).toHaveLength(0)
    expect((await f.owner.confirmed(`tasks/${taskId}`, { method: 'DELETE' })).status).toBeLessThan(300)
    expect((await send(f, fromTaskId, 'echo after deletion')).status).toBe(200)
    await expect.poll(async () => received(await f.log(), 'session/prompt').length, SLOW).toBe(1)
  })

  it('indicates that only 50 of 51 matching rows were returned', async () => {
    const f = await fixture()
    await writeFakeHistory(
      f.root,
      Array.from({ length: 51 }, (_, i) => ({ sessionId: 'e-' + i, cwd: f.main, title: 'Title ' + i, updates: [] })),
    )
    const result = await list(f)
    expect({ scanned: result.scanned, displayed: result.rows.length, partial: result.truncated, matched: result.matched }).toEqual({
      scanned: 51,
      displayed: 50,
      partial: false,
      matched: 51,
    })
  })

  it('holds at most one preview when two loads overlap on one device', async () => {
    const f = await fixture()
    const { rows } = await list(f)
    const results = await Promise.all(
      ['Web build', 'Long'].map(title => f.owner.request('history/previews', { body: { handle: handleOf(rows, title) } })),
    )
    expect(results.map(r => r.status)).toEqual([201, 201])
    const events = await f.log()
    expect(received(events, 'session/load').length - received(events, 'session/close').length).toBe(1)
  })

  it('rebuilds only the text since the last clear, including in the heading', async () => {
    const f = await fixture()
    const fromTaskId = await native(f)
    expect((await send(f, fromTaskId, 'echo only after reset', true)).status).toBeLessThan(300)
    const detail = () => f.owner.json<TaskDetail>(`tasks/${fromTaskId}`)
    await expect.poll(async () => (await detail()).summary.status, SLOW).toBe('idle')
    await f.restart()
    expect((await detail()).messages.some(m => m.freshContext && m.text.includes('only after reset'))).toBe(true)
    await loseSession(f, fromTaskId)
    const rebuilt = await f.owner.json<HistoryImportResult>('history/imports', {
      body: { requestId: randomUUID(), fromTaskId, harnessId: 'fake' },
    })
    expect((await send(f, rebuilt.taskId, 'echo first in rebuilt')).status).toBeLessThan(300)
    await expect.poll(async () => received(await f.plainLog(), 'session/prompt').length, SLOW).toBe(1)
    const sent = JSON.stringify(received(await f.plainLog(), 'session/prompt')[0]!.params)
    expect(sent).toContain('echo only after reset')
    expect(sent).toContain('echo first in rebuilt')
    expect(sent).not.toContain('The bug is in the session check.')
    expect(sent).not.toContain('Fix the login bug')
  })

  function failFinalReceipt() {
    const put = HistoryReceipts.prototype.put
    vi.spyOn(HistoryReceipts.prototype, 'put').mockImplementation(function (this: HistoryReceipts, r) {
      if (r.state === 'done') return Promise.reject(new Error('simulated failure'))
      return put.call(this, r)
    })
  }

  it.each(['native', 'text'])('does not recreate a deleted %s import after a failed receipt write', async mode => {
    const f = await fixture()
    const body = {
      requestId: randomUUID(),
      handle: handleOf((await list(f)).rows, 'Web build'),
      ...(mode === 'text' ? { harnessId: 'fake' } : {}),
    }
    failFinalReceipt()
    expect((await importOf(f.owner, body)).status).toBeGreaterThanOrEqual(500)
    vi.restoreAllMocks()
    const { tasks } = await f.owner.json<{ tasks: TaskSummary[] }>('snapshot')
    const id = tasks.find(t => t.imported?.mode === mode)!.id
    expect((await f.owner.confirmed(`tasks/${id}`, { method: 'DELETE' })).status).toBeLessThan(300)
    await f.restart()
    const retried = await importOf(f.owner, body)
    expect(retried.status).toBe(410)
    expect(await retried.json()).toMatchObject({ error: 'task-deleted' })
    expect((await f.owner.json<{ tasks: TaskSummary[] }>('snapshot')).tasks).toHaveLength(0)
    expect(received(await f.log(), 'session/load')).toHaveLength(1)
  })

  it('never publishes a text start if writing its import marker fails', async () => {
    const f = await fixture()
    const body = { requestId: randomUUID(), handle: handleOf((await list(f)).rows, 'Web build'), harnessId: 'fake' }
    vi.spyOn(HarnessHub.prototype, 'recordImported').mockRejectedValueOnce(new Error('simulated write failure'))
    expect((await importOf(f.owner, body)).status).toBeGreaterThanOrEqual(500)
    expect((await f.owner.json<{ tasks: TaskSummary[] }>('snapshot')).tasks).toHaveLength(0)
    await f.restart()
    expect((await f.owner.json<{ tasks: TaskSummary[] }>('snapshot')).tasks).toHaveLength(0)
    expect((await importOf(f.owner, body)).status).toBe(201)
  })

  it('does not link a failed native start from the list or settle it from a marker alone', async () => {
    const f = await fixture()
    const body = { requestId: randomUUID(), handle: handleOf((await list(f)).rows, 'Web build') }
    vi.spyOn(HarnessHub.prototype, 'adoptExternal').mockRejectedValueOnce(new Error('simulated load failure'))
    // Even a crash between writing the private marker and undoing it must not turn it into a finished task.
    vi.spyOn(HarnessHub.prototype, 'forgetImported').mockRejectedValueOnce(new Error('simulated cleanup failure'))
    expect((await importOf(f.owner, body)).status).toBeGreaterThanOrEqual(500)
    expect((await list(f)).rows.find(row => row.title === 'Web build')?.importedTaskId).toBeUndefined()
    expect((await f.owner.request('agents/codex', { method: 'PUT', body: { enabled: false } })).status).toBe(200)
    await f.restart()
    expect((await f.owner.request(`history/imports/${body.requestId}`)).status).toBe(202)
    expect((await importOf(f.owner, body)).status).toBe(503)
    expect((await f.owner.confirmed('agents/codex', { method: 'PUT', body: { enabled: true } })).status).toBe(200)
    expect((await list(f)).rows.find(row => row.title === 'Web build')?.importedTaskId).toBeUndefined()
    expect((await f.owner.request(`history/imports/${body.requestId}`)).status).toBe(202)
    expect((await importOf(f.owner, body)).status).toBe(201)
  })

  it.each([
    ['text', 'GET'],
    ['text', 'POST'],
    ['native', 'GET'],
    ['native', 'POST'],
  ])('settles a %s import on %s after a restart between recording the task and writing the final receipt', async (mode, method) => {
    const f = await fixture()
    const body = {
      requestId: randomUUID(),
      handle: handleOf((await list(f)).rows, 'Web build'),
      ...(mode === 'text' ? { harnessId: 'fake' } : {}),
    }
    failFinalReceipt()
    expect((await importOf(f.owner, body)).status).toBeGreaterThanOrEqual(500)
    vi.restoreAllMocks()
    await f.restart()
    if (method === 'GET') {
      const receipt = await f.owner.request(`history/imports/${body.requestId}`)
      expect(receipt.status).toBe(200)
      expect(await receipt.json()).toMatchObject({ requestId: body.requestId, mode })
    }
    const retried = await importOf(f.owner, body)
    const check = await f.owner.request(`history/imports/${body.requestId}`)
    const { tasks } = await f.owner.json<{ tasks: TaskSummary[] }>('snapshot')
    expect({ post: retried.status, receipt: check.status, count: tasks.filter(s => s.imported).length }).toEqual({
      post: 201,
      receipt: 200,
      count: 1,
    })
    expect(await check.json()).toEqual(await retried.json())
    expect(received(await f.log(), 'session/load')).toHaveLength(1)
  })
})
