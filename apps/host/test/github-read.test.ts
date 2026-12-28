import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installFakeGh, type FakeGh, type FakeGhPr, type FakeGhState } from '@latch-code/testkit'
import {
  GITHUB_OUTPUT_BYTES,
  GITHUB_OUTSIDE_LINE,
  GITHUB_READS_PER_RUN,
  GITHUB_STATUS_FRESH_MS,
  GITHUB_STATUS_MS,
  GitHubCli,
  GitHubLinkSummaryCache,
  GitHubRuns,
  ISSUE_JQ,
  PR_JQ,
  citedGitHubSummaryKeys,
  filterCitedSummaryTargets,
  githubReadGrant,
  namedGitHubItems,
  parseAuthStatus,
  parseGitHubRead,
  readGitHubItem,
} from '../src/github-read.ts'

const MASKED = '  - Token: gho_************************************'
const TOKEN = `ghp_${'A'.repeat(36)}`
const REPO = 'github.com/octo-org/example'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fakeGh(initial: Partial<FakeGhState> = {}): Promise<{ gh: FakeGh; cli: GitHubCli; clock: { at: number } }> {
  const root = await mkdtemp(join(tmpdir(), 'latch-github-read-'))
  const gh = await installFakeGh(root, { repo: REPO, login: 'octocat', ...initial })
  cleanups.push(async () => {
    expect(await gh.violations()).toEqual([])
    await rm(root, { recursive: true, force: true })
  })
  const clock = { at: 1_000_000 }
  const cli = new GitHubCli(
    // A token in the Host's environment never reaches gh: the runner unsets them, and the fake records one it sees.
    { shell: gh.shell, hostEnv: { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root, GH_TOKEN: TOKEN, GITHUB_TOKEN: TOKEN } },
    () => clock.at,
  )
  return { gh, cli, clock }
}

function pr(number: number, change: Partial<FakeGhPr> = {}): FakeGhPr {
  return {
    number,
    url: `https://${REPO}/pull/${number}`,
    title: 'Add the currency filter',
    state: 'OPEN',
    isDraft: false,
    reviewDecision: 'CHANGES_REQUESTED',
    headRefName: 'feature',
    baseRefName: 'main',
    headRefOid: null,
    isCrossRepository: false,
    statusCheckRollup: [
      { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
      { __typename: 'StatusContext', context: 'deploy', state: 'PENDING' },
    ],
    reviews: [
      { author: { login: 'reviewer-a' }, state: 'COMMENTED', body: '', submittedAt: '2026-01-01T00:00:00Z' },
      { author: { login: 'reviewer-a' }, state: 'CHANGES_REQUESTED', body: '', submittedAt: '2026-01-02T00:00:00Z' },
    ],
    comments: [],
    lineComments: [],
    author: { login: 'octocat' },
    body: 'Filters by currency.',
    labels: [{ name: 'enhancement' }],
    ...change,
  }
}

const authorized = () => {}
const read = (cli: GitHubCli, args: unknown, authorize: () => void = authorized, signal = new AbortController().signal) =>
  readGitHubItem({ cli, request: parseGitHubRead(args), authorize, signal })

describe('gh auth status', () => {
  it('keeps only hosts and logins, never the token line', () => {
    const output = [
      'github.com',
      '  ✓ Logged in to github.com account octocat (keyring)',
      '  - Active account: false',
      MASKED,
      '  ✓ Logged in to github.com account octo-second (keyring)',
      '  - Active account: true',
      `  - Token: ${TOKEN}`,
      'GITHUB.example.test',
      '  ✓ Logged in to GITHUB.example.test as octocat (oauth_token)',
      'broken.example.test',
      '  X Failed to log in to broken.example.test account octocat (keyring)',
    ].join('\n')
    const hosts = parseAuthStatus(output)
    expect(hosts).toEqual([
      { host: 'github.com', login: 'octo-second' },
      { host: 'github.example.test', login: 'octocat' },
    ])
    expect(JSON.stringify(hosts)).not.toMatch(/gh[op]_|Token/u)
  })

  it('reads ready, logged out and missing from gh itself, without a token and at most once a minute', async () => {
    const { gh, cli, clock } = await fakeGh({ hosts: ['github.example.test'] })
    const ready = await cli.status()
    expect(ready).toEqual({
      gh: 'ready',
      hosts: [
        { host: 'github.com', login: 'octocat' },
        { host: 'github.example.test', login: 'octocat' },
      ],
    })
    expect(JSON.stringify(ready)).not.toContain('gho_')
    expect(await gh.calls()).toEqual([['auth', 'status']])

    await gh.update(state => {
      state.loggedIn = false
    })
    expect(await cli.status()).toEqual(ready)
    expect(await cli.status(true)).toEqual(ready)
    expect(await gh.calls()).toHaveLength(1)
    clock.at += GITHUB_STATUS_FRESH_MS
    expect(await cli.status(true)).toEqual({ gh: 'logged-out', hosts: [] })
    expect(cli.loginOn('github.com')).toBeUndefined()

    await gh.setMissing(true)
    clock.at += GITHUB_STATUS_MS
    expect(await cli.status()).toEqual({ gh: 'missing', hosts: [] })
    for (const args of await gh.calls()) expect(args).toEqual(['auth', 'status'])
  })

  it('counts a host whose only login failed as logged out', async () => {
    const { cli } = await fakeGh({ expiredHosts: ['github.com'] })
    expect(await cli.status()).toEqual({ gh: 'logged-out', hosts: [] })
  })

  it('runs nothing without options', async () => {
    const cli = new GitHubCli(undefined)
    expect(await cli.status()).toEqual({ gh: 'missing', hosts: [] })
  })
})

describe('github_read arguments', () => {
  it('takes one URL or one repository and number, and refuses everything else', () => {
    expect(parseGitHubRead({ url: 'https://github.com/octo-org/example/pull/12/files#top' })).toEqual({
      item: { host: 'github.com', owner: 'octo-org', name: 'example', number: 12, kind: 'pull' },
      comments: 10,
    })
    expect(parseGitHubRead({ repo: 'GitHub.Example.Test/octo-org/example', number: 3, comments: 0 })).toEqual({
      item: { host: 'github.example.test', owner: 'octo-org', name: 'example', number: 3 },
      comments: 0,
    })
    for (const args of [
      {},
      { url: 'https://github.com/octo-org/example/pull/12', repo: 'octo-org/example', number: 12 },
      { url: 'https://github.com/octo-org/example/pull/12?tab=files' },
      { url: 'https://github.com/octo-org/example/blob/main/README.md' },
      { url: 'http://github.com/octo-org/example/issues/1' },
      { url: 'https://github.com/octo-org/example/issues/0' },
      { repo: 'octo-org/example' },
      { repo: 'octo-org/example', number: 1, comments: 31 },
      { repo: 'octo-org/example', number: 1.5 },
      { repo: '--jq=.', number: 1 },
      { repo: 'octo-org/example', number: 1, jq: '.' },
      { repo: 'octo-org/example', number: 1, fields: 'body' },
      { search: 'is:open' },
      { repo: 'https://github.com/octo-org/example', number: 1 },
      'octo-org/example#1',
    ])
      expect(() => parseGitHubRead(args), JSON.stringify(args)).toThrow(expect.objectContaining({ code: 'github-read-invalid' }))
  })
})

describe('github_read risk', () => {
  const item = { host: 'github.com', owner: 'octo-org', name: 'example', number: 12 }
  it('is free for a watched repository until outside content enters the run', () => {
    expect(githubReadGrant({ item, watched: ['Octo-Org/Example'], outside: false, named: [] })).toBe('watched')
    expect(githubReadGrant({ item, watched: ['octo-org/example'], outside: true, named: [] })).toBeUndefined()
    expect(githubReadGrant({ item, watched: ['octo-org/other'], outside: false, named: [] })).toBeUndefined()
    expect(
      githubReadGrant({ item: { ...item, host: 'github.example.test' }, watched: ['octo-org/example'], outside: false, named: [] }),
    ).toBeUndefined()
  })

  it('is free for the very issue or pull request the person named this turn, even after outside content', () => {
    const named = namedGitHubItems('Look at https://github.com/octo-org/example/pull/12 please')
    expect(githubReadGrant({ item, watched: [], outside: true, named })).toBe('named')
    expect(githubReadGrant({ item: { ...item, number: 1 }, watched: [], outside: true, named })).toBeUndefined()
    expect(githubReadGrant({ item: { ...item, number: 123 }, watched: [], outside: true, named })).toBeUndefined()
    expect(namedGitHubItems('https://github.com/octo-org/example/pull/123')).toMatchObject([{ number: 123 }])
    expect(namedGitHubItems(undefined)).toEqual([])
  })

  it('is free for the very item a GitHub event woke the Agent for, while its repository is still watched', () => {
    const woken = { ...item }
    const watched = ['octo-org/example']
    expect(githubReadGrant({ item, watched, outside: true, named: [], woken })).toBe('woken')
    expect(githubReadGrant({ item: { ...item, number: 13 }, watched, outside: true, named: [], woken })).toBeUndefined()
    // The repository was taken off the Agent's list after the wake-up: back to asking.
    expect(githubReadGrant({ item, watched: [], outside: true, named: [], woken })).toBeUndefined()
  })

  it('tracks outside content and reads per run', () => {
    const runs = new GitHubRuns()
    expect(runs.holdsOutside('s1', 'r1')).toBe(true)
    runs.start('s1', 'r1')
    expect(runs.holdsOutside('s1', 'r1')).toBe(false)
    expect(runs.holdsOutside('s1', 'r0')).toBe(true)
    runs.outside('s1')
    expect(runs.holdsOutside('s1', 'r1')).toBe(true)
    runs.end('s1', 'r1')

    // Marked between runs: the next run starts with it.
    runs.outside('s1')
    runs.start('s1', 'r2')
    expect(runs.holdsOutside('s1', 'r2')).toBe(true)
    runs.start('s1', 'r3')
    expect(runs.holdsOutside('s1', 'r3')).toBe(false)
    runs.prompted('s1')
    expect(runs.holdsOutside('s1', 'r3')).toBe(true)
    runs.start('s1', 'r4')
    expect(runs.holdsOutside('s1', 'r4')).toBe(true)

    runs.start('s2', 'r1')
    for (let at = 0; at < GITHUB_READS_PER_RUN; at++) runs.take('s2', 'r1')
    expect(() => runs.take('s2', 'r1')).toThrow(expect.objectContaining({ code: 'github-read-limit', status: 429 }))
    expect(() => runs.take('s2', 'other')).toThrow(expect.objectContaining({ code: 'no-turn' }))
    runs.start('s2', 'r2')
    expect(() => runs.take('s2', 'r2')).not.toThrow()
  })
})

describe('github_read', () => {
  it('reads a pull request from a fixed template with the repository named', async () => {
    const { gh, cli } = await fakeGh({
      prs: [pr(12, { comments: [{ author: { login: 'octocat' }, body: 'First note', createdAt: '2026-01-03T00:00:00Z' }] })],
    })
    const text = await read(cli, { url: 'https://github.com/octo-org/example/pull/12' })
    expect(await gh.calls()).toEqual([
      [
        'pr',
        'view',
        '12',
        '--repo',
        REPO,
        '--json',
        'number,title,state,author,labels,body,comments,isDraft,reviewDecision,reviews,statusCheckRollup',
        '--jq',
        PR_JQ,
      ],
    ])
    expect(text.split('\n').slice(0, 11)).toEqual([
      GITHUB_OUTSIDE_LINE,
      'Pull request octo-org/example#12 on github.com',
      'URL: https://github.com/octo-org/example/pull/12',
      'Title: Add the currency filter',
      'State: open',
      'Author: octocat',
      'Labels: enhancement',
      'Review decision: changes requested',
      'Reviews: reviewer-a changes requested',
      'Checks: 1 passed, 1 failed, 1 pending, 0 skipped · failed: lint',
      '',
    ])
    expect(text).toContain('Filters by currency.')
    expect(text).toContain('Comments: 1, the latest 1:')
    expect(text).toContain('First note')
  })

  it('falls back from a pull request to the issue of that number, and says when there is neither', async () => {
    const { gh, cli } = await fakeGh({
      issues: [{ number: 7, title: 'Totals are off', state: 'OPEN', author: { login: 'octocat' }, body: 'Steps follow.' }],
    })
    const text = await read(cli, { repo: 'octo-org/example', number: 7, comments: 0 })
    expect(text).toContain('Issue octo-org/example#7 on github.com')
    expect(text).toContain('Comments: 0')
    const calls = await gh.calls()
    expect(calls.map(args => args.slice(0, 5))).toEqual([
      ['pr', 'view', '7', '--repo', REPO],
      ['issue', 'view', '7', '--repo', REPO],
    ])
    expect(calls[1]).toEqual([
      'issue',
      'view',
      '7',
      '--repo',
      REPO,
      '--json',
      'number,title,state,author,labels,body,comments',
      '--jq',
      ISSUE_JQ,
    ])
    await expect(read(cli, { url: 'https://github.com/octo-org/example/issues/8' })).rejects.toMatchObject({
      code: 'github-item-not-found',
    })
    await expect(read(cli, { repo: 'octo-org/missing', number: 1 })).rejects.toMatchObject({ code: 'github-repo-not-found' })
  })

  it('reports gh missing and logged out without reading', async () => {
    const { gh, cli } = await fakeGh({ loggedIn: false, prs: [pr(1)] })
    await expect(read(cli, { repo: 'octo-org/example', number: 1 })).rejects.toMatchObject({ code: 'gh-logged-out' })
    await gh.setMissing(true)
    await expect(read(cli, { repo: 'octo-org/example', number: 1 })).rejects.toMatchObject({ code: 'gh-missing' })
  })

  it('cuts the body, comments and the whole answer, strips control characters and redacts secrets', async () => {
    const long = `${'é'.repeat(9000)}`
    const comments = Array.from({ length: 40 }, (_, at) => ({
      author: { login: 'octocat' },
      body: `${at}: ${'x'.repeat(2500)}`,
      createdAt: '2026-01-01T00:00:00Z',
    }))
    const { cli } = await fakeGh({
      prs: [pr(5, { title: `Fix\u001b[31m red\u0007 ${TOKEN}`, body: `${long}\u0000`, comments })],
    })
    const text = await read(cli, { repo: 'octo-org/example', number: 5, comments: 30 })
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GITHUB_OUTPUT_BYTES)
    expect(text).toContain('[… cut at 8000 characters]')
    expect(text).toContain('[… cut at 2000 characters]')
    expect(text).toMatch(/\[… output cut at 24 KB\]$/u)
    expect(text).not.toContain(TOKEN)
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/u)
    expect(text).toContain('Comments: 40, the latest 30:')
    expect(text).not.toContain('\n--- octocat · 2026-01-01T00:00:00Z\n9: ')
    expect(text.startsWith(GITHUB_OUTSIDE_LINE)).toBe(true)
  })

  it('checks the grant before each gh run and before the text is handed back', async () => {
    const { gh, cli } = await fakeGh({ prs: [pr(3)] })
    let allowed = 2
    const authorize = () => {
      if (allowed-- <= 0) throw Object.assign(new Error('off'), { code: 'github-disabled' })
    }
    await expect(read(cli, { repo: 'octo-org/example', number: 3 }, authorize)).rejects.toMatchObject({ code: 'github-disabled' })
    expect(await gh.calls()).toHaveLength(1)

    let calls = 0
    await expect(
      read(cli, { repo: 'octo-org/example', number: 3 }, () => {
        if (calls++ >= 0) throw Object.assign(new Error('off'), { code: 'github-disabled' })
      }),
    ).rejects.toMatchObject({ code: 'github-disabled' })
    expect(await gh.calls()).toHaveLength(1)
  })

  it('stops gh when the call is aborted', async () => {
    const { gh, cli } = await fakeGh({ prs: [pr(4)], readDelayMs: 5000 })
    const controller = new AbortController()
    const started = Date.now()
    const reading = read(cli, { repo: 'octo-org/example', number: 4 }, authorized, controller.signal)
    // Once gh has started and recorded the call: it then waits five seconds before it answers.
    await expect.poll(() => gh.calls(), { timeout: 3000, interval: 50 }).toHaveLength(1)
    controller.abort(new Error('stopped'))
    await expect(reading).rejects.toThrow('stopped')
    expect(Date.now() - started).toBeLessThan(4500)
    expect(await gh.calls()).toHaveLength(1)
  })

  it('caches read-only PR and issue link summaries with diff stats and redacts secrets without returning bodies', async () => {
    const secret = `sk-ant-api03-${'x'.repeat(32)}`
    const { gh, cli, clock } = await fakeGh({
      prs: [
        {
          number: 89,
          url: 'https://github.com/octo-org/example/pull/89',
          title: `fix(web): draw session ${secret}`,
          state: 'MERGED',
          isDraft: false,
          reviewDecision: 'APPROVED',
          headRefName: 'fix/draw',
          baseRefName: 'main',
          headRefOid: 'a'.repeat(40),
          isCrossRepository: false,
          author: { login: 'Nirvana-Jie' },
          additions: 35,
          deletions: 19,
          changedFiles: 5,
          mergedAt: '2026-12-26T12:00:00.000Z',
          body: 'PRIVATE_BODY_NEVER_RETURNED',
          statusCheckRollup: [],
          reviews: [],
          comments: [],
          lineComments: [],
        },
      ],
      issues: [
        {
          number: 92,
          title: 'Link colours vanish in mono theme',
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'octocat' },
          closedAt: '2026-12-27T01:00:00.000Z',
          body: 'ISSUE_BODY_NEVER_RETURNED',
        },
      ],
    })
    const keys = citedGitHubSummaryKeys([
      '参见 https://github.com/octo-org/example/pull/89/files?diff=split 与 https://github.com/octo-org/example/issues/92#issuecomment-1',
    ])
    expect([...keys]).toEqual(['github.com/octo-org/example#pull:89', 'github.com/octo-org/example#issue:92'])

    const cache = new GitHubLinkSummaryCache(cli, () => clock.at)
    const items = await cache.readBatch(
      [
        { host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 89 },
        { host: 'github.com', owner: 'octo-org', name: 'example', kind: 'issue', number: 92 },
      ],
      new AbortController().signal,
    )
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      kind: 'pull',
      number: 89,
      state: 'merged',
      reviewDecision: 'approved',
      author: 'Nirvana-Jie',
      additions: 35,
      deletions: 19,
      changedFiles: 5,
      base: 'main',
      head: 'fix/draw',
    })
    expect(items[0]!.title).not.toContain(secret)
    expect(JSON.stringify(items)).not.toContain('PRIVATE_BODY_NEVER_RETURNED')
    expect(JSON.stringify(items)).not.toContain('ISSUE_BODY_NEVER_RETURNED')
    expect(items[1]).toMatchObject({
      kind: 'issue',
      number: 92,
      state: 'closed',
      stateReason: 'completed',
      author: 'octocat',
    })
    const callsAfterFirst = (await gh.calls()).length
    // Cached within TTL: zero additional gh invocations.
    const cached = await cache.readBatch(
      [{ host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 89 }],
      new AbortController().signal,
    )
    expect(cached).toHaveLength(1)
    expect((await gh.calls()).length).toBe(callsAfterFirst)

    // Newest-first target matching finds URL #200 in the latest message even after 199 earlier citations.
    const history = Array.from({ length: 199 }, (_, i) => `旧记录 https://github.com/octo-org/example/issues/${i + 1}`)
    history.push('最新回合推送：https://github.com/octo-org/example/pull/89。')
    const matched = filterCitedSummaryTargets(
      [
        { host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 89 },
        { host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 999 },
      ],
      history,
    )
    expect(matched).toEqual([{ host: 'github.com', owner: 'octo-org', name: 'example', kind: 'pull', number: 89 }])
  })
})
