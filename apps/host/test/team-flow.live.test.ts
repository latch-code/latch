import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { devNull } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { TEAM_RETURN_HEADING, type TaskDetail, type TeamAnswer, type WorkspaceInfo } from '@latch-code/protocol'
import { liveHarnesses, replies, startRealHarnessHost, systemNotes, type RealHarnessHost } from './helpers/real-harnesses.ts'

/**
 * One team of real Harnesses, signed in on their own models, through the whole flow on a scratch Git project: each member
 * in its own worktree with its scope, two at the same time setting the one line of a file nobody owns to different
 * values, a third waiting for the first and starting from its branch, notes passed between them, the check before the
 * return, and the lead answering the results against the acceptance criteria. Whatever the agents chose to do, the check
 * must name the two exactly when Git itself finds their branches conflicting.
 *
 * `LATCH_TEAM_REAL=1` and `LATCH_TEAM_FLOW=<lead>,<first>,<second>,<third>` (Harness ids of `real-harnesses.ts`, each
 * with its path set). Judged by the team record, Git and the audit; `LATCH_TEAM_EVIDENCE_DIR` collects what was seen.
 */

const REAL = process.env.LATCH_TEAM_REAL === '1'
const flow = process.env.LATCH_TEAM_FLOW?.split(',').map(id => id.trim())
const ready = REAL && flow?.length === 4 && flow.every(id => liveHarnesses.includes(id))
const evidenceDir = process.env.LATCH_TEAM_EVIDENCE_DIR
const run = promisify(execFile)

let live: RealHarnessHost

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run(
    'git',
    ['-c', `core.hooksPath=${devNull}`, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull } },
  )
  return stdout
}

beforeAll(async () => {
  if (ready) live = await startRealHarnessHost({ real: true })
}, 120_000)

afterAll(async () => {
  await live?.close()
})

if (!ready)
  it.skip('runs a team of real Harnesses through the whole flow (LATCH_TEAM_REAL=1 and LATCH_TEAM_FLOW of four set Harnesses)', () => {})
else
  it(
    `${flow!.join(', ')}: brief, scopes, order, notes, the check before the return and the lead's answer`,
    async () => {
      const [lead, first, second, third] = flow!
      const seen: Record<string, unknown> = { lead, members: [first, second, third] }
      const begun = Date.now()
      const project = join(live.root, 'studio')
      await mkdir(join(project, 'src'), { recursive: true })
      await mkdir(join(project, 'docs'))
      await writeFile(join(project, 'README.md'), '# demo\n\nA tiny project for a team.\n')
      await writeFile(join(project, 'VERSION'), '1.0.0\n')
      await mkdir(join(project, 'src', 'a'))
      await mkdir(join(project, 'src', 'b'))
      await writeFile(join(project, 'src', 'a', '.keep'), '')
      await writeFile(join(project, 'src', 'b', '.keep'), '')
      await writeFile(join(project, 'docs', '.keep'), '')
      await git(project, 'init', '-q', '-b', 'main')
      await git(project, 'add', '.')
      await git(project, 'commit', '-q', '-m', 'first')
      const head = (await git(project, 'rev-parse', 'HEAD')).trim()
      expect((await live.owner.addFolders({ paths: [project] })).ok).toBe(true)
      const workspaceId = (await live.owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item =>
        item.path.endsWith('/studio'),
      )!.id

      const created = await live.owner.confirmed('tasks', {
        method: 'POST',
        body: { harnessId: lead, prompt: 'Reply with only: ready.', requestId: randomUUID(), workspaceId },
      })
      expect(created.status, await created.clone().text()).toBe(201)
      const leadId = ((await created.json()) as { sessionId: string }).sessionId
      const opened = await live.firstTurn(leadId, 300_000)
      expect(opened.summary.status, systemNotes(opened)).toBe('idle')

      const started = await live.owner.request(`tasks/${leadId}/team`, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          goal: 'Prepare two release candidates of the demo project and record the version.',
          acceptance: 'VERSION 只有一行版本号；src/a/notes.txt、src/b/notes.txt 与 docs/version.txt 都存在。',
          tasks: [
            {
              title: 'Release candidate A',
              name: '甲',
              owns: ['src/a'],
              prompt:
                'Set the only line of VERSION to exactly `1.1.0`, and create src/a/notes.txt containing one line: `candidate a`. Then write a team_note of kind decision saying which version you set.',
              harnessId: first,
            },
            {
              title: 'Release candidate B',
              name: '乙',
              owns: ['src/b'],
              prompt: 'Set the only line of VERSION to exactly `2.0.0`, and create src/b/notes.txt containing one line: `candidate b`.',
              harnessId: second,
            },
            {
              title: 'Record the version',
              name: '记录',
              owns: ['docs'],
              after: [0],
              prompt: 'Create docs/version.txt containing exactly the line in VERSION as it is in your working tree, and nothing else.',
              harnessId: third,
            },
          ],
        },
      })
      expect(started.status, await started.clone().text()).toBe(201)
      let team = ((await started.json()) as TeamAnswer).team
      seen.start = team.members.map(member => [member.name, member.state, member.refusal ?? null])
      const notesOn = await live.owner.request(`teams/${team.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), notesShared: true },
      })
      expect(notesOn.status, await notesOn.clone().text()).toBe(200)

      // Every member works in a worktree under this test's folder, never the project folder or the person's worktrees.
      const cwdOf = async (sessionId: string) => (await live.detail(sessionId)).summary.cwd ?? ''
      const sessions = new Map<string, string>()
      const states: Array<[number, string, string, string | null]> = []
      const stuck: Array<[string, string]> = []
      const until = Date.now() + 25 * 60_000
      for (;;) {
        team = (await live.owner.json<TeamAnswer>(`teams/${team.id}`)).team
        for (const member of team.members) {
          const last = states.findLast(entry => entry[1] === member.name)
          if (!last || last[2] !== member.state)
            states.push([Math.round((Date.now() - begun) / 1000), member.name ?? member.title, member.state, member.refusal ?? null])
          if (member.stuck) stuck.push([member.name ?? member.title, member.stuck])
          if (member.sessionId && !sessions.has(member.sessionId)) {
            const cwd = await cwdOf(member.sessionId)
            sessions.set(member.sessionId, cwd)
            expect(cwd.startsWith(join(live.root, 'worktrees'))).toBe(true)
          }
          if (member.state !== 'waiting' || !member.sessionId) continue
          // What it asks is allowed, as the person would.
          for (const approval of (await live.detail(member.sessionId)).approvals)
            await live.owner.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
        }
        if (team.state === 'returned' || team.state === 'kept') break
        if (Date.now() > until) break
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
      seen.states = states
      seen.stuck = stuck
      seen.team = {
        state: team.state,
        kept: team.kept ?? null,
        members: team.members.map(member => ({
          name: member.name,
          harness: member.harnessId,
          state: member.state,
          held: member.held ?? false,
          branch: member.branch ?? null,
          diff: member.diff ?? null,
          outOfBounds: member.outOfBounds ?? null,
          conflicts: member.conflicts ?? null,
          said: member.said ?? null,
          refusal: member.refusal ?? null,
        })),
        notes: (team.notes ?? []).map(note => ({
          by: team.members.find(one => one.itemId === note.itemId)?.name,
          kind: note.kind,
          text: note.text,
        })),
      }

      // Git: each member's own commits on its branch, the third's worktree from the first's branch, the project as it was.
      const branches: Record<string, unknown> = {}
      for (const member of team.members) {
        if (!member.branch) continue
        const log = await git(project, 'log', '--format=%s', `main..refs/heads/${member.branch}`).catch(() => '')
        const files = await git(project, 'diff', '--name-only', `main...refs/heads/${member.branch}`).catch(() => '')
        const cwd = member.sessionId ? sessions.get(member.sessionId) : undefined
        const status = cwd ? await git(cwd, 'status', '--porcelain').catch(() => '?') : '?'
        branches[member.name ?? member.title] = {
          commits: log.trim().split('\n').filter(Boolean),
          files: files.trim().split('\n').filter(Boolean),
          uncommitted: status.trim(),
        }
      }
      const recorder = team.members[2]
      const recorded = recorder?.sessionId
        ? await readFile(join(sessions.get(recorder.sessionId)!, 'docs', 'version.txt'), 'utf8').catch(() => null)
        : null
      // Git's own word on the two that ran at the same time, merged as the check merges them.
      const [a, b] = team.members
      const gitConflict =
        a?.branch && b?.branch
          ? await run(
              'git',
              ['merge-tree', '--write-tree', '--name-only', '--no-messages', `refs/heads/${a.branch}`, `refs/heads/${b.branch}`],
              { cwd: project, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull } },
            ).then(
              () => [] as string[],
              (error: { code?: number; stdout?: string }) => (error.code === 1 ? (error.stdout ?? '').trim().split('\n').slice(1) : ['?']),
            )
          : ['?']
      // Each member's failed tool calls, and its tool rows: a sandbox refusing `git commit` shows here.
      const failures: Record<string, unknown> = {}
      for (const member of team.members) {
        if (!member.sessionId) continue
        const rows = (await live.detail(member.sessionId)).messages.filter(message => message.role === 'tool')
        failures[member.name ?? member.title] = {
          tools: rows.length,
          failed: rows.filter(row => row.state === 'failed').map(row => `${row.toolName ?? ''}: ${(row.tool?.input ?? '').slice(0, 120)}`),
        }
      }
      seen.failures = failures
      seen.git = {
        branches,
        gitConflict,
        recorded,
        projectHead: (await git(project, 'rev-parse', 'HEAD')).trim() === head,
        projectBranch: (await git(project, 'branch', '--show-current')).trim(),
        projectStatus: (await git(project, 'status', '--porcelain')).trim(),
      }

      // The audit: the third started by the dependency, the notes and their switch.
      const audit = (await readFile(join(live.host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as { action: string; detail?: Record<string, unknown> })
        .filter(entry => entry.action.startsWith('team.'))
      seen.audit = audit.map(entry => [entry.action, entry.detail?.by ?? entry.detail?.kind ?? null])

      let answer: TaskDetail | undefined
      let returnText = ''
      if (team.state === 'returned' && team.returnedMessageId) {
        const deadline = Date.now() + 15 * 60_000
        for (;;) {
          answer = await live.detail(leadId)
          for (const approval of answer.approvals)
            await live.owner.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
          const sent = answer.messages.find(message => message.id === team.returnedMessageId)
          if ((sent?.turn?.endedAt && !['running', 'waiting-approval'].includes(answer.summary.status)) || Date.now() > deadline) break
          await new Promise(resolve => setTimeout(resolve, 1000))
        }
        const returned = answer.messages.find(message => message.id === team.returnedMessageId)!
        returnText = returned.text
        seen.returnText = returnText
        const after = answer.messages.slice(answer.messages.indexOf(returned) + 1)
        seen.leadAnswer = replies({ ...answer, messages: after }).slice(-3000)
        // One by one, so two answers can be told from one appended twice.
        seen.leadMessages = after.map(message => ({
          id: message.id,
          role: message.role,
          length: message.text.length,
          head: message.text.slice(0, 60),
          ...(message.toolName ? { tool: message.toolName } : {}),
        }))
        seen.leadNotes = systemNotes(answer)
      }
      seen.projectAfterLead = {
        head: (await git(project, 'rev-parse', 'HEAD')).trim() === head,
        branch: (await git(project, 'branch', '--show-current')).trim(),
        status: (await git(project, 'status', '--porcelain')).trim(),
      }
      seen.seconds = Math.round((Date.now() - begun) / 1000)
      if (evidenceDir) {
        await mkdir(evidenceDir, { recursive: true })
        await writeFile(join(evidenceDir, `team-flow-${Date.now()}.json`), `${JSON.stringify(seen, null, 2)}\n`)
      }

      expect(team.state, JSON.stringify(seen.team)).toBe('returned')
      // The check names the two exactly when Git finds their branches conflicting, and on the same files.
      expect(gitConflict).not.toContain('?')
      const named = (team.members[0]?.conflicts ?? []).filter(entry => entry.source === 'git' && entry.with === team.members[1]?.itemId)
      expect(named.flatMap(entry => entry.files).sort()).toEqual([...gitConflict].sort())
      expect(returnText).toContain(TEAM_RETURN_HEADING)
      expect(returnText).toContain('合并检查（Latch 整理')
      // The third waited for the first and was started by the Host when it was done.
      expect(audit.some(entry => entry.action === 'team.member.started' && entry.detail?.by === 'dependency')).toBe(true)
      // The project folder is as it was: the check and the lead changed nothing there.
      expect(seen.projectAfterLead).toEqual({ head: true, branch: 'main', status: '' })
      expect(team.members.every(member => member.state !== 'running')).toBe(true)
    },
    45 * 60_000,
  )
