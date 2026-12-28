import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Worktrees } from '../src/worktrees.ts'
import { findGit } from '../src/changes/git.ts'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { afterEach, expect, test, vi } from 'vitest'
import type { CustomAgent, ProjectGovernanceDetail } from '@latch-code/protocol'
import { sha256Hex } from '@latch-code/core/node-kit'
import { startTestHost } from './helpers/host.ts'
import { UsageLedger } from '../src/model-usage.ts'
import { inspectProjectSetup, inspectSetupTarget, runTeamSetup, setupMatches, setupOwner } from '../src/project-setup.ts'
import { ProjectGovernance } from '../src/project-governance.ts'
import { ProjectLedger } from '../src/project-ledger.ts'
import { projectMemberRoom, queuedPlan, type TeamRecord } from '../src/teams.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
async function folder() {
  const root = await mkdtemp(join(tmpdir(), 'latch-governance-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  return realpath(root)
}
test('private governance routes reject file-only callers, forged changes and reused operations', async () => {
  const host = await startTestHost()
  cleanup.push(() => host.close())
  const user = await host.enroll({ listener: 'unix' })
  const restricted = await host.enroll({ listener: 'unix', scopes: ['view', 'run'], dataScope: 'files' })
  const path = join(host.root, 'governed')
  await mkdir(path)
  const response = await user.addFolders({ paths: [path], name: 'governed' })
  const { workspace } = (await response.json()) as { workspace: { id: string } }
  const url = 'workspaces/' + workspace.id + '/governance'
  const get = () => user.json<ProjectGovernanceDetail>(url)
  expect((await restricted.request(url)).status).toBe(403)
  const input = { operation: 'limits', requestId: randomUUID(), baseRevision: 0, limitUsd: 1.5, maxRunning: 2 }
  const send = (body: unknown) => user.request(url, { method: 'POST', body })
  expect((await restricted.request(url, { method: 'POST', body: input })).status).toBe(403)
  expect((await send({ ...input, usedUsd: 0 })).status).toBe(400)
  expect(await get()).toMatchObject({ revision: 0, maxRunning: 3, usedUsd: 0, practices: [] })
  expect((await send(input)).status).toBe(200)
  expect((await send(input)).status).toBe(200)
  expect((await send({ ...input, maxRunning: 4 })).status).toBe(409)
  expect((await send({ ...input, requestId: randomUUID() })).status).toBe(409)
  expect(await get()).toMatchObject({ revision: 1, maxRunning: 2, limitUsd: 1.5 })
  const agent = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { requestId: randomUUID(), name: '检查员', harnessId: 'standard', mode: 'agent', skills: [] },
  })
  const exercise = { operation: 'rehearse', agentId: agent.id, practice: 'verification', requestId: randomUUID(), baseRevision: 1 }
  expect((await send({ ...exercise, operation: 'adopt' })).status).toBe(409)
  expect((await send(exercise)).status).toBe(200)
  expect((await get()).practices[0]?.rehearsal?.passed).toEqual([true, true, true, true, true])
  expect((await send({ ...exercise, operation: 'adopt', baseRevision: 2, requestId: randomUUID() })).status).toBe(200)
  expect((await get()).practices[0]).toMatchObject({ version: 1, active: 'verification' })
  expect((await send({ operation: 'rollback', agentId: agent.id, requestId: randomUUID(), baseRevision: 3 })).status).toBe(200)
  const current = (await get()).practices[0]
  expect(current?.active).toBeUndefined()
  expect(current?.rehearsal?.passed).toHaveLength(5)
})
test('monthly actual USD totals survive restart and do not charge another project, currency or month', async () => {
  const root = await folder()
  let time = new Date(2026, 4, 20).getTime()
  const now = () => time
  const ledger = await UsageLedger.open(root, { now, log: () => {} })
  cleanup.push(() => ledger.flushed())
  const gov = await ProjectGovernance.open(root, ledger, now)
  cleanup.push(() => gov.close())
  const auth = { deviceId: 'dev-a', check: () => {}, audit: vi.fn(async (tightens: boolean) => !tightens), propose: vi.fn(async () => {}) }
  const limits = { operation: 'limits' as const, requestId: randomUUID(), baseRevision: 0, maxRunning: 1, limitUsd: 0.5 }
  expect(await gov.change('alpha', limits, auth)).toBe(false)
  expect(auth.audit).toHaveBeenCalledWith(true, 1)
  expect(await gov.change('alpha', limits, auth)).toBe(false)
  expect(auth.audit).toHaveBeenCalledTimes(1)
  const charge = (projectId: string, currency: 'USD' | 'CNY') =>
    ledger.append({
      at: new Date(now()).toISOString(),
      projectId,
      harness: 'standard',
      providerId: 'service',
      model: 'test',
      outcome: 'ok',
      attempts: 1,
      fallback: false,
      totalMs: 2,
      cost: { currency, micros: 500_000, source: 'reported' },
    })
  charge('alpha', 'CNY')
  charge('beta', 'USD')
  expect(gov.exhausted('alpha')).toBe(false)
  charge('alpha', 'USD')
  expect(gov.detail('alpha', [])).toMatchObject({ usedUsd: 0.5, exhausted: true, unpriced: 1 })
  expect(gov.exhausted('beta')).toBe(false)
  await ledger.flushed()
  const restoredLedger = await UsageLedger.open(root, { now, log: () => {} })
  cleanup.push(() => restoredLedger.flushed())
  const restored = await ProjectGovernance.open(root, restoredLedger, now)
  cleanup.push(() => restored.close())
  expect(restored.exhausted('alpha')).toBe(true)
  expect(restored.maxRunning('alpha')).toBe(1)
  expect((await stat(join(root, 'projects', 'governance.json'))).mode & 0o777).toBe(0o600)
  time = new Date(2026, 5, 1).getTime()
  expect(restored.exhausted('alpha')).toBe(false)
})
test('holds a setup reservation through concurrent claims and restarts until the original run settles', async () => {
  const root = await folder()
  const ledger = await UsageLedger.open(root, { now: Date.now, log: () => {} })
  cleanup.push(() => ledger.flushed())
  const gov = await ProjectGovernance.open(root, ledger, Date.now)
  const audit = vi.fn(async () => {})
  const request = randomUUID()
  const claim = (store: ProjectGovernance, finish = false) => store.setupRun('alpha', request, finish, () => {}, audit)
  const results = await Promise.allSettled([claim(gov), claim(gov)])
  expect(results).toMatchObject([
    { status: 'fulfilled', value: true },
    { status: 'rejected', reason: { code: 'project-setup-failed' } },
  ])
  await gov.close()
  const reopened = await ProjectGovernance.open(root, ledger, Date.now)
  cleanup.push(() => reopened.close())
  await expect(claim(reopened)).rejects.toMatchObject({ code: 'project-setup-failed' })
  await claim(reopened, true)
  expect(await claim(reopened)).toBe(false)
  expect(audit).toHaveBeenCalledOnce()
})
test('does not activate a stale or unaudited practice, keeps exercises and isolates a running version', async () => {
  const root = await folder()
  const ledger = await UsageLedger.open(root, { now: Date.now, log: () => {} })
  cleanup.push(() => ledger.flushed())
  const gov = await ProjectGovernance.open(root, ledger, Date.now)
  cleanup.push(() => gov.close())
  const auth = { deviceId: 'dev-a', check: () => {}, audit: async () => true, propose: async () => {} }
  const agentId = 'agt_' + randomUUID()
  const practice = { agentId, practice: 'recovery' as const }
  await gov.change('alpha', { operation: 'rehearse', baseRevision: 0, requestId: randomUUID(), ...practice }, auth)
  const adopt = { operation: 'adopt' as const, baseRevision: 1, requestId: randomUUID(), ...practice }
  await expect(gov.change('alpha', { ...adopt, practice: 'verification' }, auth)).rejects.toMatchObject({ status: 409 })
  await expect(
    gov.change('alpha', adopt, {
      ...auth,
      audit: async () => {
        throw new Error('no audit')
      },
    }),
  ).rejects.toThrow('no audit')
  expect(gov.pin('alpha', agentId)).toBeUndefined()
  await gov.change('alpha', adopt, auth)
  const issued = gov.pin('alpha', agentId)
  expect(gov.pin('beta', agentId)).toBeUndefined()
  await gov.change('alpha', { operation: 'rollback', agentId, baseRevision: 2, requestId: randomUUID() }, auth)
  expect(gov.pin('alpha', agentId)).toBeUndefined()
  expect(issued).toMatchObject({ version: 1, rule: expect.stringContaining('原请求号') })
})
test('cross-team reservations exclude completed and unrelated work, a bounded script read never follows an external link', async () => {
  const record = (state: TeamRecord['state'], id: string) => ({ state, members: [{ itemId: id, state: 'starting' }] }) as TeamRecord
  const teams = [record('running', 'a'), record('running', 'a2'), record('running', 'b'), record('returned', 'a3')]
  const room = projectMemberRoom(teams, 'a', 2, id => (id.startsWith('a') ? 'a' : 'b'))
  expect(queuedPlan([undefined, undefined], room)).toEqual([true, true])
  expect(projectMemberRoom(teams, 'b', 2, id => (id.startsWith('a') ? 'a' : 'b'))).toBe(1)
  const root = await folder()
  const path = join(root, 'repo')
  await mkdir(path)
  const setup = join(path, 'latch-worktree-setup.sh')
  const read = () => inspectProjectSetup({ id: 'root', path }, [], root)
  expect(await read()).toBeUndefined()
  const fixture = '# inspection only\n'
  await writeFile(setup, fixture)
  expect(await read()).toEqual({ sha256: sha256Hex(fixture) })
  await writeFile(setup, 'a'.repeat(100_000))
  expect(await read()).toEqual({ unavailable: true })
  await rm(setup)
  await writeFile(join(root, 'outside'), 'out of scope')
  await symlink(join(root, 'outside'), setup)
  expect(await read()).toEqual({ unavailable: true })
})
const git = findGit()
const fixtureText = '# temporary fixture only\nprintf prepared > result.txt\n'
async function setupRepository(root: string) {
  const base = await realpath(root)
  const path = join(base, 'project')
  await mkdir(path)
  const run = (...args: string[]) =>
    promisify(execFile)(
      git!,
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: path, env: { PATH: '/usr/bin:/bin', HOME: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } },
    )
  const script = join(path, 'latch-worktree-setup.sh')
  await writeFile(script, fixtureText)
  await run('init', '-b', 'main')
  await run('add', 'latch-worktree-setup.sh')
  await run('commit', '-m', 'test')
  return { path, script, base }
}
test.skipIf(!git || process.platform === 'win32')(
  'binds setup grants to the original local device and checkout and only consumes the matching approved preview',
  async () => {
    const root = await folder()
    const host = await startTestHost({ worktreesDir: join(root, 'trees') })
    cleanup.push(() => host.close())
    const local = await host.enroll({ listener: 'unix' })
    const remote = await host.enroll({ dataScope: 'all', scopes: ['view', 'run', 'approve:elevated', 'admin'] })
    const { path, script } = await setupRepository(host.root)
    const answer = await local.addFolders({ paths: [path], name: 'worktree setup' })
    const { workspace } = (await answer.json()) as { workspace: { id: string } }
    const url = 'workspaces/' + workspace.id + '/governance'
    const read = () => local.json<ProjectGovernanceDetail>(url)
    const { setup } = await read()
    if (!setup || !('sha256' in setup)) throw new Error('Expected a bounded script')
    const method = 'POST'
    const body = { operation: 'approve-hook', requestId: randomUUID(), baseRevision: 0, sha256: setup.sha256, commit: setup.commit }
    const action = url + '/approve-hook'
    expect((await remote.request(action, { method, body })).status).toBe(403)
    expect((await local.request(url, { method, body })).status).toBe(400)
    expect((await local.confirmed(action, { method, body })).status).toBe(200)
    expect(host.presence.requests.at(-1)?.preview.action).toBe('project.setup.apply')
    const count = host.presence.requests.length
    expect((await local.request(action, { method, body })).status).toBe(200)
    expect(host.presence.requests).toHaveLength(count)
    expect((await read()).setupState).toBe('enabled')
    await writeFile(script, '# changed\n')
    expect((await read()).setupState).toBe('changed')
    await writeFile(script, fixtureText)
    expect((await read()).setupState).toBe('changed')
    expect((await local.request(action, { method, body: { ...body, requestId: randomUUID(), baseRevision: 1 } })).status).toBe(409)
    expect(
      (await local.request(url, { method, body: { requestId: randomUUID(), operation: 'disable-hook', baseRevision: 2 } })).status,
    ).toBe(200)
    expect((await read()).setupState).toBeUndefined()
  },
)
test.skipIf(!git || process.platform === 'win32')(
  'runs only pre-approved immutable bytes in a fresh marked team checkout, fails closed after tampering, revocation or refusal',
  async () => {
    const { path, script, base } = await setupRepository(await folder())
    const worktrees = new Worktrees({ root: join(base, 'trees'), dataDir: join(base, 'state'), git: git!, home: base, log: () => {} })
    const requestId = randomUUID()
    const project = { id: 'alpha', name: 'alpha', path, folders: [{ id: 'main', path }] }
    const original = await inspectSetupTarget({ folders: project.folders, guarded: [], home: base, base: src => worktrees.base(src) })
    if (!original || !('sha256' in original)) throw new Error('Expected known setup target')
    const ownerHash = setupOwner('owner', 'first')
    const grant = { ...original, ownerHash }
    expect(setupMatches(grant, original, setupOwner('owner', 'second'))).toBe(false)
    const tree = await worktrees.create({ source: path, workspaceId: project.id, requestId, start: { from: 'head' } })
    const run = vi.fn(async () => {})
    const start = {
      requestId,
      project,
      tree,
      grant,
      worktrees,
      guarded: [],
      home: base,
      validate: () => {},
      reserve: vi.fn(async () => true),
      finish: vi.fn(async () => {}),
      pause: vi.fn(async () => {}),
    }
    expect(await runTeamSetup({ ...start, tree: { ...tree, reused: true } }, run)).toBe(false)
    await writeFile(script, '# changed\n')
    expect(await runTeamSetup(start, run)).toBe(false)
    expect(start.pause).toHaveBeenCalledOnce()
    await writeFile(script, fixtureText)
    expect(await runTeamSetup({ ...start, requestId: randomUUID() }, run)).toBe(false)
    await expect(
      runTeamSetup(
        {
          ...start,
          reserve: async () => {
            throw new Error('audit unavailable')
          },
        },
        run,
      ),
    ).rejects.toThrow('audit unavailable')
    await expect(
      runTeamSetup(
        {
          ...start,
          validate: () => {
            throw new Error('revoked')
          },
        },
        run,
      ),
    ).rejects.toThrow('revoked')
    expect(run).not.toHaveBeenCalled()
    await expect(
      runTeamSetup(start, async () => {
        throw new Error('internal output')
      }),
    ).rejects.toMatchObject({ code: 'project-setup-failed' })
    expect(start.finish).not.toHaveBeenCalled()
    expect(await runTeamSetup(start)).toBe(true)
    expect(start.finish).toHaveBeenCalledOnce()
    expect(await readFile(join(tree.path, 'result.txt'), 'utf8')).toBe('prepared')
    expect(await runTeamSetup(start, run)).toBe(false)
    expect(run).not.toHaveBeenCalled()
    await writeFile(join(path, '.worktreeinclude'), '.env\n')
    expect(await inspectSetupTarget({ folders: project.folders, guarded: [], home: base, base: src => worktrees.base(src) })).toEqual({
      unavailable: true,
    })
  },
)

test('ledger tolerates audit failure on dismiss reduction and records room decisions across concurrent revision bumps', async () => {
  const root = await folder()
  let nowMs = 1_700_000_000_000
  const ledger = await ProjectLedger.open(root, () => ++nowMs)
  cleanup.push(() => ledger.close())
  await ledger.proposeExternal(
    { projectId: 'alpha', sourceId: 'patrol-1', title: '核对巡检结果', text: '巡检发现待核对项' },
    () => {},
    async () => {},
  )
  await ledger.proposeExternal(
    { projectId: 'alpha', sourceId: 'patrol-2', title: '核对第二条巡检', text: '第二条待核对项' },
    () => {},
    async () => {},
  )
  const initial = ledger.get('alpha')
  expect(initial.proposals).toHaveLength(2)
  const [first, second] = initial.proposals
  await expect(
    ledger.write(
      'alpha',
      {
        kind: 'transition',
        proposalId: first!.id,
        action: 'accept',
        baseRevision: initial.revision,
        milestone: 1,
        requestId: randomUUID(),
      },
      {
        deviceId: 'dev-a',
        authorize: () => {},
        audit: async reduction => {
          if (!reduction) throw new Error('audit-unavailable')
          return false
        },
      },
      async () => ({ origin: { author: 'user' } }),
    ),
  ).rejects.toThrow('audit-unavailable')

  const dismissReq = randomUUID()
  const dismissed = await ledger.write(
    'alpha',
    {
      kind: 'transition',
      proposalId: second!.id,
      action: 'dismiss',
      baseRevision: initial.revision,
      milestone: 1,
      requestId: dismissReq,
    },
    {
      deviceId: 'dev-a',
      authorize: () => {},
      audit: async reduction => {
        expect(reduction).toBe(true)
        return false
      },
    },
    async () => ({ origin: { author: 'user' } }),
  )
  expect(dismissed.auditMissing).toBe(true)
  expect(ledger.get('alpha').proposals.find(p => p.id === second!.id)?.state).toBe('dismissed')
  const replayed = await ledger.write(
    'alpha',
    {
      kind: 'transition',
      proposalId: second!.id,
      action: 'dismiss',
      baseRevision: initial.revision,
      milestone: 1,
      requestId: dismissReq,
    },
    { deviceId: 'dev-a', authorize: () => {}, audit: async () => true },
    async () => ({ origin: { author: 'user' } }),
  )
  expect(replayed.auditMissing).toBe(true)

  // Concurrent excerpt increments revision, yet room decision sync still commits D-01 without 409 baseRevision rejection.
  await ledger.write(
    'alpha',
    {
      kind: 'excerpt',
      sessionId: 'sess-1',
      messageId: 'msg-1',
      text: '已确认摘录',
      baseRevision: ledger.get('alpha').revision,
      milestone: 1,
      requestId: randomUUID(),
    },
    { deviceId: 'dev-a', authorize: () => {}, audit: async () => true },
    async () => ({ origin: { author: 'user' } }),
  )
  const roomId = `rm_${'A'.repeat(22)}`
  const messageId = `rmsg_${'1'.repeat(16)}`
  const decisionId = await ledger.recordRoomDecision(
    'alpha',
    { roomId, messageId, milestone: 1, choice: '采用幂等恢复方案' },
    { deviceId: 'dev-a', requestId: randomUUID(), authorize: () => {}, audit: async () => {} },
  )
  expect(decisionId).toBe('D-01')
  expect(
    await ledger.recordRoomDecision(
      'alpha',
      { roomId, messageId, milestone: 1, choice: '采用幂等恢复方案' },
      { deviceId: 'dev-a', requestId: randomUUID(), authorize: () => {}, audit: async () => {} },
    ),
  ).toBe('D-01')
  expect(ledger.get('alpha').decisions).toHaveLength(1)
})
