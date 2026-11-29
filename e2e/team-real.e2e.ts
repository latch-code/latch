import { chromium, type Browser, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentPreset, AppSnapshot, TaskDetail, TeamAnswer, TeamSummary, WorkspaceInfo } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { settleShell } from './helpers/layout.ts'

/**
 * A team of real Harnesses, signed in on their own models, started and watched through the page as a person would: the
 * start page's 团队 mode, a lead, three members each with its Harness, a scope chosen in the scope editor, one waiting
 * for another, acceptance criteria; `/` in a member's row; then the team card while it runs and once its results are
 * back, and the lead's answer. Approvals the members raise are allowed through the API, as the person would allow them.
 *
 * `LATCH_TEAM_REAL=1` and `LATCH_TEAM_FLOW=<lead>,<first>,<second>,<third>` of `codex`, `claude`, `opencode` and `agy`,
 * each with its program in `LATCH_CODEX_GATEWAY_BINARY`, `LATCH_CLAUDE_DIRECT_BINARY`, `LATCH_OPENCODE_GATEWAY_BINARY`
 * or `LATCH_AGY_BINARY`. Everything is under one temporary folder, worktrees included; `LATCH_TEAM_EVIDENCE_DIR` keeps
 * what was seen and the screenshots.
 */

interface Real {
  binary: string | undefined
  name: string
  presetId: string
  command: (binary: string) => string
  args: string[]
  program: string
}
const HARNESSES: Record<string, Real> = {
  codex: {
    binary: process.env.LATCH_CODEX_GATEWAY_BINARY,
    name: 'Codex',
    presetId: 'codex',
    command: binary => binary,
    args: [],
    program: 'codex',
  },
  claude: {
    binary: process.env.LATCH_CLAUDE_DIRECT_BINARY,
    name: 'Claude',
    presetId: 'claude-agent',
    command: binary => binary,
    args: [],
    program: 'claude',
  },
  opencode: {
    binary: process.env.LATCH_OPENCODE_GATEWAY_BINARY,
    name: 'OpenCode',
    presetId: 'opencode',
    command: () => 'opencode',
    args: ['acp'],
    program: 'opencode',
  },
  agy: {
    binary: process.env.LATCH_AGY_BINARY,
    name: 'Antigravity',
    presetId: 'antigravity',
    command: () => 'agy',
    args: ['acp', '--disable-telemetry', '--process-per-session'],
    program: 'agy',
  },
}
const flow = process.env.LATCH_TEAM_FLOW?.split(',').map(id => id.trim())
const ready = process.env.LATCH_TEAM_REAL === '1' && flow?.length === 4 && flow.every(id => HARNESSES[id]?.binary)
const evidenceDir = process.env.LATCH_TEAM_EVIDENCE_DIR
const run = promisify(execFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run(
    'git',
    ['-c', `core.hooksPath=${devNull}`, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull } },
  )
  return stdout
}

describe.skipIf(!ready)('a team of real Harnesses, through the page', () => {
  let root: string
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let page: Page
  const shots: string[] = []
  const shot = async (name: string) => {
    if (!evidenceDir) return
    const path = join(evidenceDir, `${name}.png`)
    await page.screenshot({ path, animations: 'disabled', caret: 'hide' })
    shots.push(path)
  }

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'latch-e2e-real-team-')))
    const set = flow!.map(id => HARNESSES[id]!)
    host = await startTestHost({
      demo: false,
      dataDir: join(root, 'host'),
      workspaceRoot: join(root, 'workspace'),
      // Never the person's worktrees, whatever the environment says.
      worktreesDir: join(root, 'worktrees'),
      commandDirectories: () => [...new Set(set.map(one => dirname(one.binary!)))],
      loginPrograms: (name: string) => set.find(one => one.program === name)?.binary,
      detectPreset: (preset: AgentPreset) => {
        const found = set.find(one => one.presetId === preset.id)
        return found ? { found: true, path: found.binary! } : { found: false }
      },
    })
    owner = await host.enroll({ listener: 'unix' })
    for (const id of new Set(flow)) {
      const one = HARNESSES[id]!
      await owner.confirmedJson('agents', {
        body: { id, name: one.name, presetId: one.presetId, command: one.command(one.binary!), args: one.args, env: {} },
      })
    }
    if (evidenceDir) await mkdir(evidenceDir, { recursive: true })
    browser = await chromium.launch(browserLaunchOptions())
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(30_000)
    await enrollBrowser(page, host)
    await connected(page)
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await host?.close()
    if (root) await rm(root, { recursive: true, force: true })
  })

  it(
    `${flow?.join(', ')}: started from the page, watched there, answered by the lead`,
    async () => {
      const [lead, first, second, third] = flow!
      const seen: Record<string, unknown> = { lead, members: [first, second, third] }
      const begun = Date.now()
      const project = join(root, 'studio')
      await mkdir(join(project, 'src', 'a'), { recursive: true })
      await mkdir(join(project, 'src', 'b'), { recursive: true })
      await mkdir(join(project, 'docs'))
      await writeFile(join(project, 'README.md'), '# demo\n')
      await writeFile(join(project, 'VERSION'), '1.0.0\n')
      for (const keep of ['src/a/.keep', 'src/b/.keep', 'docs/.keep']) await writeFile(join(project, keep), '')
      await git(project, 'init', '-q', '-b', 'main')
      await git(project, 'add', '.')
      await git(project, 'commit', '-q', '-m', 'first')
      const head = (await git(project, 'rev-parse', 'HEAD')).trim()
      expect((await owner.addFolders({ paths: [project] })).ok).toBe(true)
      const workspaceId = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item =>
        item.path.endsWith('/studio'),
      )!.id
      await owner.json('preferences', { method: 'PUT', body: { defaults: { workspaceId, pinned: true } } })

      // One short session on the first member's Harness, so its skills are known to the page as a person's would be.
      const { sessionId: warm } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
        body: { requestId: randomUUID(), prompt: 'Reply with only: ready.', harnessId: first, workspaceId, mode: 'agent' },
      })
      await expect
        .poll(async () => (await owner.json<TaskDetail>(`tasks/${warm}`)).summary.status, { timeout: 300_000, interval: 1000 })
        .toMatch(/^(idle|failed)$/u)

      // The start page, in 团队 mode, with the lead's Harness and the acceptance criteria.
      await page.reload()
      await connected(page)
      await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).first().click()
      await page
        .getByRole('button', { name: /^模式：/u })
        .filter({ visible: true })
        .click()
      await page.getByRole('menuitemradio', { name: /^团队/u }).click()
      const form = page.locator('form.team-start-box')
      await form.waitFor()
      await form
        .locator('.team-start-lead-row')
        .getByRole('button', { name: /选择 Harness|Harness/u })
        .first()
        .click()
      await page.getByRole('menuitemradio', { name: HARNESSES[lead!]!.name, exact: true }).click()
      await form.getByRole('button', { name: /^验收要求/u }).click()
      await form
        .getByRole('textbox', { name: '验收要求', exact: true })
        .fill('VERSION 只有一行版本号；src/a/notes.txt、src/b/notes.txt 与 docs/version.txt 都存在。')
      await form
        .getByRole('textbox', { name: '要做的事', exact: true })
        .fill('Prepare two release candidates of the demo project and record the version.')
      await form.getByRole('radio', { name: '自己写', exact: true }).click()
      await form.locator('.team-tasks').waitFor()
      while ((await form.locator('.team-task').count()) < 3) await form.getByRole('button', { name: '添加一项', exact: true }).click()

      const members = [
        {
          harness: first!,
          text: 'Set the only line of VERSION to exactly `1.1.0`, and create src/a/notes.txt containing one line: `candidate a`.',
          scope: 'src/a',
        },
        {
          harness: second!,
          text: 'Set the only line of VERSION to exactly `2.0.0`, and create src/b/notes.txt containing one line: `candidate b`.',
          scope: 'src/b',
        },
        {
          harness: third!,
          text: 'Create docs/version.txt containing exactly the line in VERSION as it is in your working tree, and nothing else.',
          scope: 'docs',
        },
      ]
      const rows = form.locator('.team-task')
      for (const [at, member] of members.entries()) {
        const row = rows.nth(at)
        await row.locator('.team-harness').getByRole('button').first().click()
        await page.getByRole('menuitemradio', { name: HARNESSES[member.harness]!.name, exact: true }).click()
        if (at === 0) {
          // `/` in an empty row: what that member's own Harness offers, none of the lead's commands.
          const box = form.getByRole('textbox', { name: '第 1 项', exact: true })
          await box.click()
          await box.pressSequentially('/')
          const menu = page.getByRole('listbox').filter({ visible: true }).first()
          await menu.waitFor({ timeout: 10_000 }).catch(() => {})
          seen.slash = (await menu.isVisible().catch(() => false)) ? await menu.innerText() : ''
          await shot('slash-in-member-row')
          await page.keyboard.press('Escape')
          await box.press('Backspace')
        }
        await form.getByRole('textbox', { name: `第 ${at + 1} 项`, exact: true }).fill(member.text)
        // The scope from its editor: typed, with the project's folders offered as one types.
        await row.getByRole('button', { name: new RegExp(`^第 ${at + 1} 项的负责范围`, 'u') }).click()
        const scope = page.getByRole('combobox', { name: `第 ${at + 1} 项的负责范围`, exact: true })
        await scope.fill(member.scope)
        const offered = page.getByRole('option')
        await expect.poll(() => offered.allInnerTexts(), { timeout: 10_000 }).toContain(member.scope)
        seen[`offered${at + 1}`] = await offered.allInnerTexts()
        await scope.press('Enter')
        await page.keyboard.press('Escape')
      }
      // The third waits for the first.
      await rows.nth(2).locator('.team-task-wait').click()
      // Rows by number, whatever their words.
      await page.getByRole('menuitemradio', { name: /^1 · /u }).click()
      await page.keyboard.press('Escape')

      await shot('start-panel-filled')

      // Start.
      const started = page.waitForResponse(
        response => new URL(response.url()).pathname.endsWith('/teams') && response.request().method() === 'POST',
      )
      await form.getByRole('button', { name: '开始', exact: true }).click()
      expect((await started).status()).toBe(201)
      let team = (await owner.json<AppSnapshot>('snapshot')).teams!.at(-1)!
      seen.record = team.members.map(member => ({
        name: member.name,
        harness: member.harnessId,
        owns: member.owns,
        after: member.after ?? [],
      }))
      expect(team.members.map(member => member.owns)).toEqual(members.map(member => [member.scope]))
      expect(team.members[2]!.after).toEqual([team.members[0]!.itemId])
      // Two tasks that begin alike still have names of their own.
      expect(new Set(team.members.map(member => member.name)).size).toBe(3)

      // Watched on the page; approvals allowed through the API.
      const card = page.locator(`.team-card[data-team="${team.id}"]`)
      await card.waitFor()
      const states: Array<[number, string, string]> = []
      const stuck: Array<[string, string]> = []
      let shotRunning = false
      const until = Date.now() + 30 * 60_000
      for (;;) {
        team = (await owner.json<TeamAnswer>(`teams/${team.id}`)).team
        for (const member of team.members) {
          const last = states.findLast(entry => entry[1] === member.title)
          if (!last || last[2] !== member.state) states.push([Math.round((Date.now() - begun) / 1000), member.title, member.state])
          if (member.stuck) stuck.push([member.title, member.stuck])
          if (member.state === 'waiting' && member.sessionId)
            for (const approval of (await owner.json<TaskDetail>(`tasks/${member.sessionId}`)).approvals)
              await owner.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
        }
        if (
          !shotRunning
          && team.members.some(member => member.state === 'running')
          && team.members.some(member => member.state === 'queued')
        ) {
          await card.scrollIntoViewIfNeeded()
          await shot('card-running')
          shotRunning = true
        }
        if (team.state === 'returned' || team.state === 'kept' || Date.now() > until) break
        await new Promise(done => setTimeout(done, 1000))
      }
      seen.states = states
      seen.stuck = stuck

      // The lead's answer to the results.
      let answer: TaskDetail | undefined
      if (team.returnedMessageId) {
        const deadline = Date.now() + 15 * 60_000
        for (;;) {
          answer = await owner.json<TaskDetail>(`tasks/${team.leadSessionId}`)
          for (const approval of answer.approvals)
            await owner.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
          const sent = answer.messages.find(message => message.id === team.returnedMessageId)
          if ((sent?.turn?.endedAt && !['running', 'waiting-approval'].includes(answer.summary.status)) || Date.now() > deadline) break
          await new Promise(done => setTimeout(done, 1000))
        }
        const returned = answer.messages.find(message => message.id === team.returnedMessageId)!
        seen.returnText = returned.text
        const after = answer.messages.slice(answer.messages.indexOf(returned) + 1)
        seen.leadMessages = after.map(message => ({ role: message.role, length: message.text.length, head: message.text.slice(0, 80) }))
        seen.leadAnswer = after
          .filter(message => message.role === 'assistant')
          .map(message => message.text)
          .join('\n---\n')
          .slice(-4000)
      }
      await settleShell(page)
      await card.scrollIntoViewIfNeeded()
      await shot('card-returned-1440-light')
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ colorScheme: 'dark' })
      await settleShell(page)
      if (await card.isVisible()) await card.scrollIntoViewIfNeeded()
      await shot('card-returned-390-dark')
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.emulateMedia({ colorScheme: 'light' })

      const final = (await owner.json<TeamAnswer>(`teams/${team.id}`)).team as TeamSummary
      seen.team = final.members.map(member => ({
        title: member.title,
        harness: member.harnessId,
        state: member.state,
        branch: member.branch ?? null,
        diff: member.diff ?? null,
        outOfBounds: member.outOfBounds ?? null,
        conflicts: member.conflicts ?? null,
        said: member.said ?? null,
      }))
      const branches: Record<string, unknown> = {}
      for (const member of final.members)
        if (member.branch)
          branches[member.title] = {
            commits: (await git(project, 'log', '--format=%s', `main..refs/heads/${member.branch}`).catch(() => ''))
              .trim()
              .split('\n')
              .filter(Boolean),
            files: (await git(project, 'diff', '--name-only', `main...refs/heads/${member.branch}`).catch(() => ''))
              .trim()
              .split('\n')
              .filter(Boolean),
          }
      seen.branches = branches
      seen.project = {
        head: (await git(project, 'rev-parse', 'HEAD')).trim() === head,
        branch: (await git(project, 'branch', '--show-current')).trim(),
        status: (await git(project, 'status', '--porcelain')).trim(),
      }
      seen.audit = (await readFile(join(root, 'host', 'audit', 'audit.jsonl'), 'utf8'))
        .split('\n')
        .filter(line => line.includes('"team.'))
        .map(line => {
          const entry = JSON.parse(line) as { action: string; detail?: { by?: string; kind?: string } }
          return [entry.action, entry.detail?.by ?? entry.detail?.kind ?? null]
        })
      seen.seconds = Math.round((Date.now() - begun) / 1000)
      seen.shots = shots
      if (evidenceDir) await writeFile(join(evidenceDir, `team-real-${Date.now()}.json`), `${JSON.stringify(seen, null, 2)}\n`)

      expect(final.state).toBe('returned')
      expect(String(seen.returnText)).toContain('交给它的要求：')
      expect(String(seen.returnText)).toContain('合并检查（Latch 整理')
      expect(String(seen.returnText)).not.toMatch(/「([^」]+)」与「\1」/u)
      expect(seen.project).toEqual({ head: true, branch: 'main', status: '' })
    },
    60 * 60_000,
  )
})
