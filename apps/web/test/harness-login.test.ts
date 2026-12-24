import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { testHarness } from '@latch-code/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarnessInfo, HarnessLogin } from '@latch-code/protocol'
import {
  DraftLoginNotice,
  loginDoubted,
  loginExpiryDismissed,
  loginExpiryNoticeKey,
  loginExpiryStage,
  readLoginExpiryDismissals,
  shownLogin,
  writeLoginExpiryDismissal,
  type LoginExpiryDismissal,
  type LoginExpiryStage,
} from '../src/components/HarnessLogin.tsx'
import { loginHarness } from '../src/composerChoice.ts'
import { pageApi } from '../src/core/api.ts'
import { LoginGroup } from '../src/settings/LoginGroup.tsx'

const ends = '2026-12-01T00:00:00.000Z'
const account: HarnessLogin['reported'] = { status: 'authenticated', label: 'Claude Max' }
const none: HarnessLogin['reported'] = { status: 'unauthenticated' }

describe('which login a page shows', () => {
  it('shows the answer it asked for over a push that was already there, as 重新检查 expects', () => {
    // Logged out in another terminal; the idle process still says what it said at its last turn.
    expect(shownLogin({ value: { status: 'unauthenticated' }, pushed: account }, account)).toEqual({ status: 'unauthenticated' })
    // Logged in again while a process that saw the logout sits idle.
    expect(shownLogin({ value: { status: 'authenticated', expiresAt: ends }, pushed: none }, none)).toEqual({
      status: 'authenticated',
      expiresAt: ends,
    })
  })

  it('shows a push that arrived after it asked', () => {
    expect(shownLogin({ value: { status: 'unauthenticated' }, pushed: undefined }, account)).toEqual(account)
    expect(shownLogin({ value: { status: 'authenticated', label: 'Claude Max', expiresAt: ends }, pushed: account }, none)).toEqual(none)
    // Still logged in under another plan: the harness's new label, the program's date.
    expect(
      shownLogin(
        { value: { status: 'authenticated', label: 'Claude Max', expiresAt: ends }, pushed: account },
        { status: 'authenticated', label: 'Claude Pro' },
      ),
    ).toEqual({ status: 'authenticated', label: 'Claude Pro', expiresAt: ends })
  })

  it('keeps a clear answer when the process that pushed is gone, and takes a push over an unclear answer', () => {
    expect(shownLogin({ value: { status: 'authenticated', label: 'Claude Max', expiresAt: ends }, pushed: account }, undefined)).toEqual({
      status: 'authenticated',
      label: 'Claude Max',
      expiresAt: ends,
    })
    expect(shownLogin({ value: { status: 'unknown' }, pushed: account }, account)).toEqual(account)
    // A push of a kind Latch does not know says nothing.
    expect(shownLogin({ value: { status: 'unauthenticated' }, pushed: undefined }, { status: 'unknown' })).toEqual({
      status: 'unauthenticated',
    })
  })

  it('says of an answer that only repeats what an earlier session showed that it is observed, from the check or the push', () => {
    // A check whose program said nothing readable answers with the observation, marked.
    expect(shownLogin({ value: { status: 'authenticated', observed: true }, pushed: undefined }, undefined)).toEqual({
      status: 'authenticated',
      observed: true,
    })
    expect(shownLogin({ value: { status: 'unauthenticated', observed: true }, pushed: undefined }, undefined)).toEqual({
      status: 'unauthenticated',
      observed: true,
    })
    // What a session showed after the check decides, and is still an observation.
    expect(shownLogin({ value: { status: 'unknown' }, pushed: undefined }, { status: 'authenticated', observed: true })).toEqual({
      status: 'authenticated',
      observed: true,
    })
    // A process's own push that came later is not one.
    expect(shownLogin({ value: { status: 'authenticated', observed: true }, pushed: undefined }, account)).toEqual(account)
  })

  it('shows the push until it has asked, and nothing while neither has spoken', () => {
    expect(shownLogin(undefined, account)).toEqual(account)
    expect(shownLogin(undefined, { status: 'authenticated', observed: true })).toEqual({
      status: 'authenticated',
      observed: true,
    })
    expect(shownLogin(undefined, undefined)).toEqual({})
  })
})

describe('a test start that disagrees with the login check', () => {
  it('doubts a login the check reports but the last test start did not find', () => {
    expect(loginDoubted('authenticated', { login: 'unauthenticated' })).toBe(true)
  })

  it('leaves every other pair alone', () => {
    expect(loginDoubted('authenticated', { login: 'authenticated' })).toBe(false)
    expect(loginDoubted('authenticated', { login: 'unknown' })).toBe(false)
    expect(loginDoubted('authenticated', {})).toBe(false)
    expect(loginDoubted('authenticated', undefined)).toBe(false)
    // Not logged in already lists how to log in.
    expect(loginDoubted('unauthenticated', { login: 'unauthenticated' })).toBe(false)
    expect(loginDoubted(undefined, { login: 'unauthenticated' })).toBe(false)
  })
})

describe('a draft on a Harness that cannot be asked about its login', () => {
  // Qwen Code, like every preset without a status command: no `checkable`, so nothing is asked before sending.
  const login: HarnessLogin = { command: 'qwen', note: '进入 Qwen Code 后输入 /auth，按提示登录。' }
  const last = { at: '2026-11-15T03:00:00.000Z', ok: false, loginRequired: true as const, message: 'Qwen Code 还没登录。' }
  const qwen = (read: HarnessInfo['catalogueRead']): HarnessInfo => ({
    ...testHarness('qwen', { label: 'Qwen Code' }),
    login,
    ...(read ? { catalogueRead: read } : {}),
  })
  const notice = (harness: HarnessInfo | undefined) =>
    renderToStaticMarkup(createElement(DraftLoginNotice, { harness, allowed: true, surface: { kind: 'latch' } }))

  it('shows the login row once reading its lists was refused for want of a login, as a checkable Harness’s', () => {
    const html = notice(qwen({ when: 'select', modes: true, last }))
    expect(html).toContain('aria-label="登录"')
    expect(html).toContain('<strong>Qwen Code 还没登录</strong>')
    expect(html).toContain('<code>qwen</code>')
    for (const control of ['复制登录命令', '在终端里登录', '重新检查']) expect(html).toContain(control)
  })

  it('offers only to look again for a Harness Latch knows no login command of', () => {
    const { login: _login, ...unknown } = qwen({ when: 'select', modes: true, last })
    const html = notice(unknown)
    expect(html).toContain('<strong>Qwen Code 还没登录</strong>')
    expect(html).toContain('重新检查')
    for (const absent of ['在终端里登录', '复制登录命令', '<code>']) expect(html).not.toContain(absent)
    expect(notice({ ...unknown, catalogueRead: { when: 'select', modes: true } })).toBe('')
  })

  it('shows nothing before a read, after a read that failed otherwise, or after one that went through', () => {
    expect(notice(qwen({ when: 'select', modes: true }))).toBe('')
    expect(notice(qwen({ when: 'select', modes: true, last: { at: last.at, ok: false, message: last.message } }))).toBe('')
    expect(notice(qwen({ when: 'select', modes: true, last: { at: last.at, ok: true } }))).toBe('')
  })

  it('waits for a checkable Harness instead of treating a saved catalogue refusal as its current login', () => {
    const target = {
      ...testHarness('antigravity', { label: 'Antigravity' }),
      catalogueRead: { when: 'select' as const, modes: true, last },
      login: { command: 'agy acp --login', checkable: true as const },
    }
    expect(notice(target)).toBe('')
    expect(notice({ ...target, login: { ...target.login, reported: { status: 'authenticated' } } })).toBe('')
    expect(notice({ ...target, login: { ...target.login, reported: { status: 'unauthenticated' } } })).toContain('重新检查')
  })

  it('shows nothing while the draft is on a model of a service', () => {
    const harness = qwen({ when: 'select', modes: true, last })
    harness.capabilities.models = { ...harness.capabilities.models, wires: ['chat-completions'] }
    const catalog = {
      harnesses: [harness],
      providers: [{ id: 'relay', name: 'Relay', kind: 'openai-compatible' as const, models: ['relay-model'], defaultModel: 'relay-model' }],
      workspaces: [],
      defaults: { harnessId: harness.id, mode: 'agent' as const, workspaceId: 'default' },
    }
    const picks = { '~service': 'relay\u0000relay-model' }
    expect(loginHarness(catalog, harness, picks)).toBeUndefined()
    expect(notice(loginHarness(catalog, harness, picks))).toBe('')
    expect(notice(loginHarness(catalog, harness, undefined))).toContain('Qwen Code 还没登录')
  })
})

describe('LoginGroup in settings for uncheckable and observed harnesses', () => {
  const render = (
    harness: HarnessInfo,
    options: {
      allowed?: boolean
      probe?: {
        status: 'ready' | 'authentication-required' | 'failed'
        checkedAt: string
        launchHash: string
        capabilities: { images: boolean; embeddedContext: boolean; resume: boolean; load: boolean; additionalDirectories: boolean }
        authMethods: []
        login?: 'authenticated' | 'unauthenticated' | 'unknown'
      }
    } = {},
  ) =>
    renderToStaticMarkup(
      createElement(LoginGroup, {
        harness,
        allowed: options.allowed ?? true,
        surface: { kind: 'latch' },
        ...(options.probe ? { probe: options.probe } : {}),
      }),
    )

  const copilot = (over: Partial<HarnessInfo> = {}): HarnessInfo => ({
    ...testHarness('copilot', { label: 'GitHub Copilot' }),
    login: { command: 'copilot login', verifyByRead: true },
    catalogueRead: { when: 'request', modes: true },
    ...over,
  })

  it('explains that Copilot does not report login status and offers Verify login instead of a bare unknown state', () => {
    const html = render(copilot())
    expect(html).toContain('不报告登录状态')
    expect(html).toContain('验证登录')
    expect(html).toContain('copilot login')
    expect(html).not.toContain('登录状态未知')
  })

  it('shows Logged in, the observation note, Verify again and Log out once a session or read succeeded', () => {
    const html = render(
      copilot({
        login: {
          command: 'copilot login',
          verifyByRead: true,
          logout: true,
          reported: { status: 'authenticated', observed: true },
        },
      }),
    )
    expect(html).toContain('已登录')
    expect(html).toContain('按最近一次连接判断')
    expect(html).toContain('重新验证')
    expect(html).toContain('退出登录')
    expect(html).not.toContain('copilot login')
  })

  it('omits Verify login for a harness whose empty read does not verify login', () => {
    const goose: HarnessInfo = {
      ...testHarness('goose', { label: 'goose' }),
      login: { command: 'goose configure' },
      catalogueRead: { when: 'select', modes: true },
    }
    const html = render(goose)
    expect(html).toContain('不报告登录状态')
    expect(html).toContain('开始会话时由程序确认')
    expect(html).not.toContain('验证登录')
  })

  it('shows Not logged in when an uncheckable harness failed its catalogue read or launch test for want of login', () => {
    const refused = render(
      copilot({
        catalogueRead: {
          when: 'request',
          modes: true,
          last: { at: '2026-12-07T00:00:00.000Z', ok: false, loginRequired: true },
        },
      }),
    )
    expect(refused).toContain('还没登录')
    expect(refused).toContain('验证登录')

    const probed = render(copilot(), {
      probe: {
        status: 'authentication-required',
        checkedAt: '2026-12-07T00:00:00.000Z',
        launchHash: 'a'.repeat(64),
        capabilities: { images: false, embeddedContext: false, resume: false, load: false, additionalDirectories: false },
        authMethods: [],
        login: 'unauthenticated',
      },
    })
    expect(probed).toContain('还没登录')
  })
})

describe('dismissing an expiring login notice on the start page', () => {
  const day = 24 * 60 * 60_000
  const now = Date.parse('2026-12-13T12:00:00.000Z')
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('splits expiry warnings into early (under 10 days) and final (under 24 hours or past)', () => {
    expect(loginExpiryStage(undefined, now)).toBeUndefined()
    expect(loginExpiryStage('not-a-date', now)).toBeUndefined()
    expect(loginExpiryStage(iso(10 * day), now)).toBeUndefined()
    expect(loginExpiryStage(iso(10 * day - 1), now)).toBe('soon')
    expect(loginExpiryStage(iso(5 * day), now)).toBe('soon')
    expect(loginExpiryStage(iso(day), now)).toBe('soon')
    expect(loginExpiryStage(iso(day - 1), now)).toBe('imminent')
    expect(loginExpiryStage(iso(0), now)).toBe('imminent')
    expect(loginExpiryStage(iso(-2 * day), now)).toBe('imminent')
  })

  it('hides the early warning until the final 24 hours, and lets the final reminder be closed for good', () => {
    const expiresAt = iso(5 * day)
    const renewedAt = iso(35 * day)
    const early: LoginExpiryDismissal = { expiresAt, stage: 'soon' }
    const final: LoginExpiryDismissal = { expiresAt, stage: 'imminent' }
    const stages: readonly LoginExpiryStage[] = ['soon', 'imminent']

    for (const stage of stages) expect(loginExpiryDismissed(undefined, expiresAt, stage)).toBe(false)
    expect(loginExpiryDismissed(early, expiresAt, 'soon')).toBe(true)
    expect(loginExpiryDismissed(early, expiresAt, 'imminent')).toBe(false)
    expect(loginExpiryDismissed(final, expiresAt, 'imminent')).toBe(true)
    expect(loginExpiryDismissed(final, expiresAt, 'soon')).toBe(true)
    // A new login changes the expiry date, so it reminds again when its own window opens.
    for (const stage of stages) expect(loginExpiryDismissed(final, renewedAt, stage)).toBe(false)
  })

  it('persists dismissals per Host and Harness, drops stale or corrupt entries, and survives storage errors', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('location', { origin: 'http://127.0.0.1:4317' })
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    })

    const expiresA = iso(5 * day)
    const expiresB = iso(3 * day)
    const stale = iso(-40 * day)
    const keyA = loginExpiryNoticeKey(pageApi, 'host-a')
    values.set(
      keyA,
      JSON.stringify({
        stale: { expiresAt: stale, stage: 'imminent' },
        badStage: { expiresAt: expiresA, stage: 'later' },
        badDate: { expiresAt: 'nope', stage: 'soon' },
        claude: { expiresAt: expiresA, stage: 'soon' },
      }),
    )

    const loaded = readLoginExpiryDismissals(pageApi, 'host-a')
    expect(loaded).toEqual({
      stale: { expiresAt: stale, stage: 'imminent' },
      claude: { expiresAt: expiresA, stage: 'soon' },
    })
    expect(readLoginExpiryDismissals(pageApi, 'host-b')).toEqual({})

    const updated = writeLoginExpiryDismissal(pageApi, 'host-a', loaded, 'codex', { expiresAt: expiresB, stage: 'imminent' }, now)
    expect(updated).toEqual({
      claude: { expiresAt: expiresA, stage: 'soon' },
      codex: { expiresAt: expiresB, stage: 'imminent' },
    })
    expect(readLoginExpiryDismissals(pageApi, 'host-a')).toEqual(updated)

    values.set(keyA, '{broken')
    expect(readLoginExpiryDismissals(pageApi, 'host-a')).toEqual({})

    // Even if storage rejects writes, the returned map keeps both the previous in-memory entries and the new dismissal.
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied')
      },
      setItem: () => {
        throw new Error('quota')
      },
      removeItem: () => {},
    })
    expect(writeLoginExpiryDismissal(pageApi, 'host-a', updated, 'claude', { expiresAt: expiresA, stage: 'imminent' }, now)).toEqual({
      claude: { expiresAt: expiresA, stage: 'imminent' },
      codex: { expiresAt: expiresB, stage: 'imminent' },
    })
  })
})
