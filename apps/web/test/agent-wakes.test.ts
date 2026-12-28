import { afterEach, describe, expect, it } from 'vitest'
import type { CustomAgentDetail, GitHubWakeStatus, SessionWake } from '@latch-code/protocol'
import { setLocale } from '../src/core/i18n.ts'
import { draftOf, patchOf, rebaseDraft, type AgentDraft } from '../src/agents/model.ts'
import {
  orderedWake,
  toggleWake,
  suggestedWake,
  wakeChip,
  wakeLabelProblem,
  wakeReadiness,
  wakeSetting,
  wakeStateLine,
  wakeThing,
  withWakeLabel,
} from '../src/agents/wakes.ts'

import { findAgentTemplate } from '../src/agents/templates.ts'

afterEach(() => setLocale('zh-CN'))

const agent = (extra: Partial<CustomAgentDetail['agent']> = {}) =>
  ({
    id: 'agt_1',
    name: 'PR 审阅',
    description: '',
    harnessId: 'standard',
    mode: 'agent',
    instructions: '',
    skills: [],
    revision: 1,
    available: true,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...extra,
  }) as CustomAgentDetail['agent']

const onGitHub = { canUseGitHub: true, githubRepos: ['octo-org/example'] }

describe('「自动开始 · 按事件」: the setting', () => {
  it('suggests only a supported role event, without enabling it, inferring access or repeating an enabled event', () => {
    const base = { available: true, canAutomate: true, canUseGitHub: true }
    const template = findAgentTemplate('pr-review')
    expect(suggestedWake(template, base)).toBe('reviewRequested')
    expect(suggestedWake(findAgentTemplate('issue-triage'), base)).toBe('issueLabel')
    expect(suggestedWake(findAgentTemplate('ci-watch'), base)).toBe('ciFailed')
    expect(suggestedWake(findAgentTemplate('research'), base)).toBeUndefined()
    expect(suggestedWake(undefined, base)).toBeUndefined()
    expect(suggestedWake(template, { ...base, canUseGitHub: false })).toBeUndefined()
    expect(suggestedWake(template, { ...base, available: false })).toBeUndefined()
    expect(suggestedWake(template, { ...base, canAutomate: false })).toBeUndefined()
    expect(suggestedWake(template, { ...base, wakeOn: { reviewRequested: true } })).toBeUndefined()
    expect(base).not.toHaveProperty('wakeOn')
  })

  it('needs GitHub on and a repository listed', () => {
    expect(wakeReadiness({})).toBe('github-off')
    expect(wakeReadiness({ canUseGitHub: false, githubRepos: ['octo-org/example'] })).toBe('github-off')
    expect(wakeReadiness({ canUseGitHub: true, githubRepos: [] })).toBe('no-repo')
    expect(wakeReadiness(onGitHub)).toBe('ready')
  })

  it('switches each event by itself, the label event starting with the default label', () => {
    expect(toggleWake(undefined, 'reviewRequested', true)).toEqual({ reviewRequested: true })
    const all = toggleWake(toggleWake({ issueLabel: 'triage' }, 'ciFailed', true), 'reviewRequested', true)
    expect(all).toEqual({ reviewRequested: true, ciFailed: true, issueLabel: 'triage' })
    // One order however they were pressed, so an unchanged setting is not a change to save.
    expect(Object.keys(all!)).toEqual(['reviewRequested', 'ciFailed', 'issueLabel'])
    expect(toggleWake(all, 'ciFailed', false)).toEqual({ reviewRequested: true, issueLabel: 'triage' })
    expect(toggleWake(undefined, 'issueLabel', true)).toEqual({ issueLabel: 'agent' })
    expect(toggleWake({ issueLabel: 'agent' }, 'issueLabel', false)).toBeUndefined()
    expect(orderedWake({})).toBeUndefined()
    // The label is kept as typed while it is edited, an empty one too.
    expect(withWakeLabel({ ciFailed: true, issueLabel: 'agent' }, '')).toEqual({ ciFailed: true, issueLabel: '' })
  })

  it('sends the setting only while it can apply, with the label trimmed', () => {
    const wakeOn = { reviewRequested: true as const, issueLabel: '  needs agent ' }
    expect(wakeSetting({ ...onGitHub, wakeOn })).toEqual({ reviewRequested: true, issueLabel: 'needs agent' })
    expect(wakeSetting({ canUseGitHub: false, githubRepos: ['octo-org/example'], wakeOn })).toBeUndefined()
    expect(wakeSetting({ canUseGitHub: true, githubRepos: [], wakeOn })).toBeUndefined()
    expect(wakeSetting(onGitHub)).toBeUndefined()
  })

  it('holds the save for a label GitHub would not take, only while that event is on', () => {
    expect(wakeLabelProblem({ ...onGitHub, wakeOn: { issueLabel: 'agent' } })).toBeUndefined()
    for (const issueLabel of ['', '   ', 'bug,agent', 'a'.repeat(51)])
      expect(wakeLabelProblem({ ...onGitHub, wakeOn: { issueLabel } })).toBe('标签名为 1 到 50 个字符，不能有逗号。')
    expect(wakeLabelProblem({ ...onGitHub, wakeOn: { ciFailed: true } })).toBeUndefined()
    // With GitHub off nothing of it is sent, so nothing of it stops the save.
    expect(wakeLabelProblem({ canUseGitHub: false, wakeOn: { issueLabel: '' } })).toBeUndefined()
  })

  it('saves as part of the Agent’s form: only what changed, and null when the events go', () => {
    const saved = draftOf(agent({ ...onGitHub, wakeOn: { ciFailed: true, reviewRequested: true } }))
    expect(saved.wakeOn).toEqual({ reviewRequested: true, ciFailed: true })
    expect(patchOf(saved, saved)).toEqual({})
    expect(draftOf(agent(onGitHub))).not.toHaveProperty('wakeOn')

    const edited: AgentDraft = { ...saved, wakeOn: toggleWake(saved.wakeOn, 'issueLabel', true) }
    expect(patchOf(saved, edited)).toEqual({ wakeOn: { reviewRequested: true, ciFailed: true, issueLabel: 'agent' } })
    expect(patchOf(saved, { ...saved, wakeOn: undefined })).toEqual({ wakeOn: null })

    // Switching GitHub off, or removing the last repository, takes the events with it in the same save.
    expect(patchOf(saved, { ...saved, canUseGitHub: false })).toEqual({ canUseGitHub: false, wakeOn: null })
    expect(patchOf(saved, { ...saved, githubRepos: [] })).toEqual({ githubRepos: [], wakeOn: null })
    // A choice made while GitHub is off in the form is not sent, and is no change by itself.
    const off = draftOf(agent())
    expect(patchOf(off, { ...off, wakeOn: { ciFailed: true } })).toEqual({})
    expect(patchOf(off, { ...off, ...onGitHub, wakeOn: { ciFailed: true } })).toEqual({ ...onGitHub, wakeOn: { ciFailed: true } })
  })

  it('keeps an edit under a new revision and reports one changed in both places', () => {
    const before = draftOf(agent({ ...onGitHub, wakeOn: { ciFailed: true } }))
    const mine: AgentDraft = { ...before, wakeOn: { reviewRequested: true, ciFailed: true } }
    const renamed = draftOf(agent({ ...onGitHub, wakeOn: { ciFailed: true }, description: 'edited elsewhere', revision: 2 }))
    const rebased = rebaseDraft(before, renamed, mine)
    expect(rebased.draft).toMatchObject({ wakeOn: mine.wakeOn, description: 'edited elsewhere' })
    expect(rebased.conflicts).toEqual([])
    const cleared = draftOf(agent({ ...onGitHub, revision: 2 }))
    expect(rebaseDraft(before, cleared, mine).conflicts).toEqual(['wakeOn'])
    // Untouched here: the form simply takes what was saved elsewhere.
    expect(rebaseDraft(before, cleared, before).draft).not.toHaveProperty('wakeOn')
  })
})

describe('「自动开始 · 按事件」: the state line', () => {
  const draft = { ...onGitHub, wakeOn: { reviewRequested: true as const } }
  const status = (extra: Partial<GitHubWakeStatus> = {}): GitHubWakeStatus => ({ failing: [], skipped: [], ...extra })

  it('says nothing while all is well, while nothing is on, or for another Agent’s trouble', () => {
    expect(wakeStateLine(undefined, 'agt_1', draft)).toBeUndefined()
    expect(wakeStateLine(status(), 'agt_1', draft)).toBeUndefined()
    const elsewhere = status({
      failing: [{ repo: 'octo-org/other', reason: 'gh-failed', retryAt: '2026-12-07T10:02:00.000Z' }],
      skipped: [{ agentId: 'agt_2', reason: 'hour-limit', at: '2026-12-07T10:00:00.000Z' }],
    })
    expect(wakeStateLine(elsewhere, 'agt_1', draft)).toBeUndefined()
    const mine = status({ skipped: [{ agentId: 'agt_1', reason: 'hour-limit', at: '2026-12-07T10:00:00.000Z' }] })
    expect(wakeStateLine(mine, 'agt_1', { ...onGitHub })).toBeUndefined()
  })

  it('puts a repository that cannot be read first, with the reason behind it', () => {
    const failing = status({
      failing: [{ repo: 'Octo-Org/Example', reason: 'gh-logged-out', retryAt: '2026-12-07T10:02:00.000Z' }],
      skipped: [{ agentId: 'agt_1', reason: 'day-limit', at: '2026-12-07T10:00:00.000Z' }],
    })
    expect(wakeStateLine(failing, 'agt_1', draft)).toEqual({
      label: 'GitHub 读不到，稍后再试',
      detail: 'Octo-Org/Example：gh 没有登录 GitHub。在终端里运行 gh auth login。',
    })
    const skipped = status({ skipped: [{ agentId: 'agt_1', reason: 'hour-limit', at: '2026-12-07T10:00:00.000Z' }] })
    expect(wakeStateLine(skipped, 'agt_1', draft)).toEqual({
      label: '最近一次事件没有让它开始',
      detail: '这一小时已经自动开始 6 次，这件事不再补。',
    })
    setLocale('en')
    expect(wakeStateLine(failing, 'agt_1', draft)?.label).toBe('Cannot read GitHub, trying again later')
  })
})

describe('the chip of a topic GitHub started', () => {
  const wake = (extra: Partial<SessionWake> = {}): SessionWake => ({
    source: 'github',
    kind: 'review',
    repo: 'octo-org/example',
    number: 123,
    url: 'https://github.com/octo-org/example/pull/123',
    ...extra,
  })

  it('names what woke it and links to it', () => {
    expect(wakeChip(undefined)).toBeUndefined()
    expect(wakeChip(wake())).toEqual({
      words: '由 GitHub 事件开始',
      thing: 'octo-org/example#123',
      line: '由 GitHub 事件开始 · octo-org/example#123',
      href: 'https://github.com/octo-org/example/pull/123',
      open: '由 GitHub 事件开始：在 GitHub 打开 octo-org/example#123',
    })
    const issue = wake({ kind: 'issue', number: 7, url: 'https://github.com/octo-org/example/issues/7' })
    expect(wakeChip(issue)?.href).toBe('https://github.com/octo-org/example/issues/7')
    const ci = wake({ kind: 'ci', number: undefined, url: 'https://github.com/octo-org/example/actions' })
    expect(wakeThing(ci)).toBe('octo-org/example CI')
    expect(wakeChip(ci)?.href).toBe('https://github.com/octo-org/example/actions')
    const enterprise = wake({ repo: 'github.example.test/octo-org/example', url: 'https://github.example.test/octo-org/example/pull/123' })
    expect(wakeChip(enterprise)).toMatchObject({ thing: 'github.example.test/octo-org/example#123', href: enterprise.url })
    setLocale('en')
    expect(wakeChip(wake())).toMatchObject({ words: 'Started by a GitHub event', line: 'Started by a GitHub event · octo-org/example#123' })
  })

  it('is words alone when the address is not the one its repository and number give', () => {
    for (const url of [
      'https://evil.example/octo-org/example/pull/123',
      'https://github.com/octo-org/example/pull/124',
      'https://github.com/octo-org/example/pull/123?next=https://evil.example',
      'javascript:alert(1)',
    ]) {
      const chip = wakeChip(wake({ url }))
      expect(chip).toEqual({
        words: '由 GitHub 事件开始',
        thing: 'octo-org/example#123',
        line: '由 GitHub 事件开始 · octo-org/example#123',
      })
    }
    expect(wakeChip(wake({ repo: 'not a repository', url: 'https://github.com/x/y/pull/123' }))).not.toHaveProperty('href')
  })
})
