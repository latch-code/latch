// An open session that moves to another account of its preset: the model panel's accounts, what the write sends, what
// names the session, the carried record in the transcript and the one step a refused native session offers.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { testHarness } from '@latch-code/testkit'
import {
  LADDER_MODE,
  ownChoice,
  type HarnessInfo,
  type HostCatalog,
  type Message,
  type TaskDetail,
  type TaskSummary,
} from '@latch-code/protocol'
import { moveTargets, runningHarness, sessionAccounts, sharedStoreAccounts } from '../src/composerChoice.ts'
import { withAgentDefaultChoice, type AgentDraft } from '../src/agents/model.ts'
import { sessionAccountBoard, type Board } from '../src/composer/ModelPanel.tsx'
import { configBody, ConfigRequests } from '../src/core/configRequest.ts'
import { ownTextStart, resendText } from '../src/conversation.ts'
import { failureAction, type FailureStep } from '../src/conversation/failureAction.ts'
import { MessageRow } from '../src/components/MessageRow.tsx'
import { Transcript } from '../src/components/Transcript.tsx'
import { sendingMessageFor } from '../src/core/sendingMessage.ts'

const catalogue = (models: string[]): NonNullable<HarnessInfo['catalogue']> => ({
  options: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: models[0]!,
      options: models.map(value => ({ value, name: value.toUpperCase() })),
    },
  ],
  perModel: [],
  reportedAt: '2026-11-29T00:00:00.000Z',
  source: 'check',
})
const account = (id: string, label: string, store: string, models: string[], extra: Partial<HarnessInfo> = {}): HarnessInfo => {
  const info = testHarness(id, { label, mark: 'codex', presetId: 'codex', sessionStore: store, catalogue: catalogue(models), ...extra })
  info.capabilities.models = { ...info.capabilities.models, accountSwitch: true }
  return info
}
const owner = account('codex', 'Codex', 'store-a', ['gpt-5.5'])
const shared = account('codex-b', 'Codex · 工作', 'store-a', ['gpt-5.5', 'gpt-5.5-mini'], { account: true })
const separate = account('codex-c', 'Codex · 个人', 'store-c', ['gpt-5.4'], { account: true })
const claude = testHarness('claude-agent', { label: 'Claude', presetId: 'claude-agent' })
const catalog: HostCatalog = {
  harnesses: [owner, shared, separate, claude],
  providers: [],
  workspaces: [],
  defaults: { harnessId: 'codex', mode: 'agent', workspaceId: 'default' },
}
const summary = (extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id: 's',
  title: 't',
  harnessId: 'codex',
  status: 'idle',
  updatedAt: '',
  ...extra,
})

/** The session's own board as `harnessBoard` gives it: its model list as the first group. */
const ownBoard = (values: string[]): Board =>
  ({
    model: { valueText: values[0], className: 'model-picker' },
    thinking: { valueText: '默认', className: 'thinking-picker' },
    groups: [{ id: '~own', label: 'Codex', options: values.map(value => ({ value, label: value })) }],
    value: values[0],
    levels: () => ({ value: '~default', options: [] }),
    onModel: vi.fn(),
    onLevel: vi.fn(),
  }) as Board

describe('the accounts an open session can run as', () => {
  it('lists the ready accounts of its preset, the one it runs as first, and none for a Harness that cannot switch', () => {
    const running = runningHarness(catalog, summary({ account: 'codex-c' }))!
    expect(running.id).toBe('codex-c')
    expect(sessionAccounts(catalog, owner, running).map(item => item.id)).toEqual(['codex-c', 'codex', 'codex-b'])
    expect(sessionAccounts(catalog, owner, owner).map(item => item.id)).toEqual(['codex', 'codex-b', 'codex-c'])
    const fixed = testHarness('codex', { presetId: 'codex' })
    expect(sessionAccounts(catalog, fixed, fixed)).toEqual([])
    // An account no longer listed: the owner names the session.
    expect(runningHarness(catalog, summary({ account: 'gone' }))?.id).toBe('codex')
  })

  it('leaves out a default only found on this Mac and not added: the Host moves a session only to a saved account', () => {
    const offered = { ...owner, offer: { presetId: 'codex' } }
    const found = { ...catalog, harnesses: [offered, shared, separate, claude] }
    expect(sessionAccounts(found, shared, shared).map(item => item.id)).toEqual(['codex-b', 'codex-c'])
    expect(sessionAccounts({ ...catalog, harnesses: [offered, shared, claude] }, shared, shared)).toEqual([])
  })

  it('moves to another account’s own model with `account`, keeps one of its own an ordinary change, and says the store on hover', () => {
    const board = ownBoard(['gpt-5.5'])
    const onAccount = vi.fn()
    const accounts = sessionAccounts(catalog, owner, owner)
    const scoped = sessionAccountBoard(board, owner, accounts, { modelId: 'model', routed: false, blocked: undefined, onAccount })
    expect(scoped.groups.map(group => [group.label, group.hint])).toEqual([
      ['Codex', undefined],
      ['Codex · 工作', '共用会话记录'],
      ['Codex · 个人', '独立 · 带文字记录'],
    ])
    const [mine, work] = scoped.groups
    expect(scoped.value).toBe(mine!.options[0]!.value)
    scoped.onModel(work!.options[1]!.value)
    expect(onAccount).toHaveBeenCalledWith('codex-b', 'model', 'gpt-5.5-mini')
    scoped.onModel(mine!.options[0]!.value)
    expect(board.onModel).toHaveBeenCalledWith('gpt-5.5')
    expect(onAccount).toHaveBeenCalledTimes(1)
  })

  it('on a Latch model service sends any account’s own model with `account`, its own included', () => {
    const board = ownBoard([ownChoice('gpt-5.5')])
    const onAccount = vi.fn()
    const scoped = sessionAccountBoard(board, owner, sessionAccounts(catalog, owner, owner), {
      modelId: 'model',
      routed: true,
      blocked: undefined,
      onAccount,
    })
    scoped.onModel(scoped.groups[2]!.options[0]!.value)
    scoped.onModel(scoped.groups[0]!.options[0]!.value)
    expect(onAccount.mock.calls).toEqual([
      ['codex-c', 'model', ownChoice('gpt-5.4')],
      ['codex', 'model', ownChoice('gpt-5.5')],
    ])
    expect(board.onModel).not.toHaveBeenCalled()
  })

  it('greys another account’s models with the reason while a turn runs, and sends nothing', () => {
    const onAccount = vi.fn()
    const scoped = sessionAccountBoard(ownBoard(['gpt-5.5']), owner, sessionAccounts(catalog, owner, owner), {
      modelId: 'model',
      routed: false,
      blocked: '会话空闲后才能换账号',
      onAccount,
    })
    expect(scoped.groups[1]!.options.every(option => option.disabledReason === '会话空闲后才能换账号')).toBe(true)
    expect(scoped.groups[0]!.options[0]!.disabledReason).toBeUndefined()
    scoped.onModel(scoped.groups[1]!.options[0]!.value)
    expect(onAccount).not.toHaveBeenCalled()
  })

  it('shows another account’s cached thinking levels immediately and chains account move + level pick', async () => {
    const withLevels = account('codex-b', 'Codex · 工作', 'store-a', ['gpt-5.5', 'gpt-5.5-mini'], {
      account: true,
      catalogue: {
        options: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue: 'gpt-5.5',
            options: [
              { value: 'gpt-5.5', name: 'GPT-5.5' },
              { value: 'gpt-5.5-mini', name: 'GPT-5.5-MINI' },
            ],
          },
          {
            id: 'reasoning_effort',
            name: 'Reasoning',
            category: 'thought_level',
            currentValue: 'medium',
            options: [
              { value: 'low', name: '低' },
              { value: 'medium', name: '中' },
              { value: 'high', name: '高' },
            ],
          },
        ],
        perModel: [
          {
            model: 'gpt-5.5-mini',
            options: [
              {
                id: 'reasoning_effort',
                name: 'Reasoning',
                category: 'thought_level',
                currentValue: 'low',
                options: [
                  { value: 'low', name: '低' },
                  { value: 'medium', name: '中' },
                ],
              },
            ],
          },
        ],
        reportedAt: '2026-12-07T00:00:00.000Z',
        source: 'check',
      },
    })
    const onAccount = vi.fn(async () => true)
    const onLevel = vi.fn()
    const scoped = sessionAccountBoard(ownBoard(['gpt-5.5']), owner, [owner, withLevels], {
      modelId: 'model',
      routed: false,
      blocked: undefined,
      onAccount,
      onLevel,
    })
    const miniKey = scoped.groups[1]!.options[1]!.value
    expect(scoped.levels(miniKey)).toEqual({
      value: 'low',
      options: [
        { value: 'low', label: '低' },
        { value: 'medium', label: '中' },
      ],
    })
    expect(scoped.staysOn?.(miniKey)).toBe(true)
    scoped.onLevel(miniKey, 'medium')
    await Promise.resolve()
    expect(onAccount).toHaveBeenCalledWith('codex-b', 'model', 'gpt-5.5-mini')
    expect(onLevel).toHaveBeenCalledWith('reasoning_effort', 'medium')

    // A failed account move does not send the chained thinking write.
    const refused = vi.fn(async () => false)
    const skipped = vi.fn()
    const failedBoard = sessionAccountBoard(ownBoard(['gpt-5.5']), owner, [owner, withLevels], {
      modelId: 'model',
      routed: false,
      blocked: undefined,
      onAccount: refused,
      onLevel: skipped,
    })
    failedBoard.onLevel(failedBoard.groups[1]!.options[1]!.value, 'medium')
    await Promise.resolve()
    expect(refused).toHaveBeenCalledTimes(1)
    expect(skipped).not.toHaveBeenCalled()
  })

  it('leaves accounts that switch in place out of 「换到 X 继续」, and the other Harnesses in', () => {
    expect(moveTargets(catalog, summary(), owner).map(item => item.id)).toEqual(['claude-agent'])
    const fixed = testHarness('codex', { presetId: 'codex' })
    expect(moveTargets(catalog, summary(), fixed).map(item => item.id)).toEqual(['codex-b', 'codex-c', 'claude-agent'])
    expect(moveTargets(catalog, summary({ account: 'codex-b' }), fixed).map(item => item.id)).toEqual(['codex-c', 'claude-agent'])
  })
})

describe('the config write of an account move', () => {
  it('carries the account and `reseed` in the write and in every retry and 核对 of the same request', () => {
    const requests = new ConfigRequests()
    const move = requests.begin('s', 'model', 'gpt-5.4', { account: 'codex-c', blocksSend: 'model' })!
    expect(configBody(move)).toEqual({ configId: 'model', value: 'gpt-5.4', account: 'codex-c' })
    const plain = new ConfigRequests().begin('t', 'model', 'gpt-5.4')!
    expect(configBody(plain)).toEqual({ configId: 'model', value: 'gpt-5.4' })
    const again = new ConfigRequests().begin('u', 'model', 'gpt-5.5', { account: 'codex', reseed: true })!
    expect(configBody(again)).toEqual({ configId: 'model', value: 'gpt-5.5', account: 'codex', reseed: true })
  })

  it('settles an unknown move only by its receipt: the same model reads alike on either account', () => {
    const requests = new ConfigRequests()
    const move = requests.begin('s', 'model', 'gpt-5.5', { account: 'codex-b', blocksSend: 'model' })!
    const plain = requests.begin('t', 'model', 'gpt-5.5')!
    move.unknown = true
    plain.unknown = true
    const config = [{ id: 'model', name: 'Model', category: 'model', currentValue: 'gpt-5.5', options: [] }]
    expect(requests.reconcile('t', plain, config)).toBe(true)
    expect(requests.reconcile('s', move, config)).toBe(false)
    expect(requests.reconcile('s', move, config, 'applied')).toBe(true)
  })
})

describe('a message that carried an account move’s text record', () => {
  const record = '以下是这个会话在 Codex 上到第 2 轮为止的记录\n…\n'
  const seeded: Message = { id: 'u', role: 'user', text: `${record}接着做`, accountSeed: { from: 'Codex', prefixLength: record.length } }

  it('shows only the person’s words, with the record folded behind a mark that names where it came from', () => {
    expect(ownTextStart(seeded)).toBe(record.length)
    const html = renderToStaticMarkup(createElement(MessageRow, { message: seeded }))
    expect(html).toContain('带上了 Codex 的记录')
    expect(html).toMatch(/<details class="fork-context">.*<pre>.*第 2 轮为止的记录.*<\/pre><\/details>/su)
    expect(html.split('</details>')[1]).toContain('接着做')
    expect(html.split('</details>')[1]).not.toContain('第 2 轮')
    // Sent again, the record goes along: the new native session may never have received it.
    expect(resendText(seeded)).toBe(seeded.text)
  })

  it('lets the sending bubble go once the Host lists it with the record in front', () => {
    const detail: TaskDetail = { summary: summary(), messages: [{ ...seeded, requestId: 'r1' }], approvals: [], liveText: '', cursor: 1 }
    const view = {
      submission: { requestId: 'r1', prompt: '接着做', harnessId: 'codex' },
      sessionId: 's',
      state: 'sending' as const,
      startedAt: 0,
    }
    const snapshot = { catalog: { ...catalog, features: { messageIdentity: true } } } as never
    expect(sendingMessageFor(snapshot, view as never, 's', detail)).toBeNull()
  })
})

describe('带文字记录重新开始 on a turn whose native session was refused', () => {
  const failed = (code: string | undefined): Message => ({
    id: 'n',
    role: 'system',
    text: 'Codex 返回错误：invalid_encrypted_content',
    state: 'failed',
    ...(code ? { errorCode: code } : {}),
  })
  const transcript = (messages: Message[], steps: readonly FailureStep[] | undefined) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        detail: { summary: summary({ status: 'failed' }), messages, approvals: [], liveText: '', cursor: 1 },
        approvals: [],
        harnessName: 'Codex',
        failureSteps: steps,
        onFailureStep: () => {},
      }),
    )
  const user = (id: string): Message => ({ id, role: 'user', text: id })

  it('is the one step of that failure, on the latest turn, where the device may take it', () => {
    expect(failureAction('native-session-rejected')).toBe('reseed')
    const html = transcript([user('一'), failed('native-session-rejected')], ['model', 'reseed'])
    expect(html).toContain('带文字记录重新开始')
    expect(html).not.toContain('>重试<')
    expect(transcript([user('一'), failed('native-session-rejected')], ['model'])).not.toContain('带文字记录重新开始')
    expect(transcript([user('一'), failed(undefined)], ['model', 'reseed'])).not.toContain('带文字记录重新开始')
    const earlier = transcript(
      [user('一'), failed('native-session-rejected'), user('二'), { id: 'a', role: 'assistant', text: '好' }],
      ['reseed'],
    )
    expect(earlier).not.toContain('带文字记录重新开始')
    // Once it started over, the turn goes on with the Host's line and 重试 is back.
    const done = transcript(
      [user('一'), failed('native-session-rejected'), { id: 'm', role: 'system', text: '账号改为 Codex · 带文字记录' }],
      ['reseed'],
    )
    expect(done).not.toContain('带文字记录重新开始')
  })
})

describe('shared-session-store account switching for personal Agent settings', () => {
  it('lists only ready saved accounts sharing the Agent’s sessionStore, and allows moving off a disabled account', () => {
    expect(sharedStoreAccounts(catalog, owner).map(item => item.id)).toEqual(['codex', 'codex-b'])
    expect(sharedStoreAccounts(catalog, shared).map(item => item.id)).toEqual(['codex', 'codex-b'])
    // Separate-store account has no peer sharing its store.
    expect(sharedStoreAccounts(catalog, separate)).toEqual([])
    // An unavailable current account still offers its ready shared-store peer so the Agent can be moved onto it.
    const disabledWork: HarnessInfo = { ...shared, status: 'unavailable' }
    const rescuing: HostCatalog = { ...catalog, harnesses: [owner, disabledWork, separate, claude] }
    expect(sharedStoreAccounts(rescuing, disabledWork).map(item => item.id)).toEqual(['codex-b', 'codex'])
    // Unsaved offers are excluded.
    const offeredOwner: HarnessInfo = { ...owner, offer: { presetId: 'codex' } }
    expect(sharedStoreAccounts({ ...catalog, harnesses: [offeredOwner, shared, separate] }, shared)).toEqual([])
  })

  it('updates harnessId, drops a stale service pick, and preserves permission defaults when switching accounts', () => {
    const baseDraft: AgentDraft = {
      name: '专业 Reviewer',
      description: '代码审阅',
      instructions: '只报真实问题',
      harnessId: 'codex',
      mode: 'agent',
      model: { providerId: 'svc', model: 'svc-model' },
      engineOptions: { [LADDER_MODE]: 'full-access', model: 'gpt-5.5' },
      skills: [],
    }
    const next = withAgentDefaultChoice(catalog, baseDraft, {
      harnessId: 'codex-b',
      config: { model: 'gpt-5.5-mini' },
    })
    expect(next.harnessId).toBe('codex-b')
    expect(next.model).toBeUndefined()
    expect(next.engineOptions).toEqual({ model: 'gpt-5.5-mini', [LADDER_MODE]: 'full-access' })
  })
})
