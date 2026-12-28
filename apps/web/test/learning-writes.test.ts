// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentLearning, AppSnapshot, SessionSkillUse, TaskDetail } from '@latch-code/protocol'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { useTopicLearning } from '../src/agents/TopicLearning.tsx'
import { useLearningWrites } from '../src/agents/useLearningWrites.ts'
import { useScheduleCreation } from '../src/agents/useScheduleCreation.ts'
import { ApiError, ApiTimeoutError } from '../src/core/api.ts'
import { bindAllAuthorities } from '../src/core/authorityRegistry.ts'
import { storageScope } from '../src/core/apiHost.ts'
import { storageDeviceKey } from '../src/core/deviceStorageScope.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { fakeHostApi } from './host-api.ts'
import { agentSnapshot } from './agentSnapshot.ts'
import { useLearning } from '../src/agents/useAgentData.ts'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const deviceId = 'dev_' + 'a'.repeat(22)
const agent = 'agt_88366f51-6e6d-45a1-ac21-12a86b5d9b11'
const path = `custom-agents/${agent}/learning/`
const rate = { useId: '52b2126a-783d-4480-8679-f99cafeb08de', assessment: 'reworked', baseRevision: 1 }
const restore = { skillId: 'f1734037-d015-44f8-81d3-ec4f79d1e5ee', version: 3, baseRevision: 5 }
const api = fakeHostApi('a'.repeat(52))
const settled = vi.fn()
let root: Root
let container: HTMLDivElement
let writes: ReturnType<typeof useLearningWrites>
let creation: ReturnType<typeof useScheduleCreation>

function Profile({ owner, device, allowed }: { owner: string; device: string; allowed: boolean }) {
  const learning = useLearningWrites(owner, device, allowed, settled)
  const schedule = useScheduleCreation(owner, device, allowed, settled)
  useLayoutEffect(() => {
    writes = learning
    creation = schedule
  }, [learning, schedule])
  return null
}

const renderAtHost = (children: ReactNode, host = api) =>
  act(async () => {
    root.render(createElement(HostScope, { api: host, children }))
  })
const show = (owner = agent, device = deviceId, allowed = true, host = api) =>
  renderAtHost(createElement(Profile, { owner, device, allowed }), host)
const close = () => act(async () => root.render(null))
const submit = () => writes.run('learning:assess', path + 'assess', 'POST', rate)
const submitRestore = () => writes.run('learning:restore', path + 'restore', 'POST', restore)

beforeEach(() => {
  localStorage.clear()
  api.mockReset()
  settled.mockClear()
  container = document.createElement('div')
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
  bindAllAuthorities(null)
  localStorage.clear()
})

describe('skill assessments and restores awaiting a Host receipt', () => {
  it('keeps an unknown assessment across closing the profile, retry refusals and reloads until its original receipt', async () => {
    api
      .mockRejectedValueOnce(new ApiTimeoutError())
      .mockRejectedValueOnce(new ApiError(403, 'scope-required', 'Denied'))
      .mockResolvedValueOnce({ revision: 2 })
    await show()
    await act(async () => {
      await submit()
    })
    expect(writes.held).toBe(true)
    const request = api.mock.calls[0]!
    expect(request).toEqual([path + 'assess', { method: 'POST', body: { ...rate, requestId: expect.any(String) } }])
    await act(async () => {
      writes.clear()
      await submitRestore()
    })
    await close()
    await show()
    expect(api).toHaveBeenCalledTimes(1)
    expect(writes.held).toBe(true)
    await act(async () => {
      await writes.retry()
    })
    expect(writes.held).toBe(true)
    expect(settled).not.toHaveBeenCalled()
    await close()
    await show()
    await act(async () => {
      expect(await writes.retry()).toEqual({ revision: 2 })
    })
    expect(api.mock.calls).toEqual([request, request, request])
    expect(settled).toHaveBeenCalledOnce()
    expect(writes.held).toBe(false)
    await close()
    await show()
    expect(writes.state).toBeNull()
  })

  it('binds a restore to its Host, device and owner and prevents stale callbacks after losing authority', async () => {
    api.mockRejectedValueOnce(new ApiTimeoutError()).mockResolvedValueOnce({ revision: 6 })
    await show()
    await act(async () => {
      await submitRestore()
    })
    const previous = writes
    await show('general')
    expect(writes.state).toBeNull()
    await show(agent, 'dev_' + 'b'.repeat(22))
    expect(writes.state).toBeNull()
    await show(agent, deviceId, true, fakeHostApi('b'.repeat(52)))
    expect(writes.state).toBeNull()
    await show(agent, deviceId, false)
    expect(writes.state).toBeNull()
    await act(async () => {
      previous.abandonLearning()
      await previous.retry()
      await submitRestore()
    })
    expect(api).toHaveBeenCalledTimes(1)
    await show()
    expect(writes.held).toBe(true)
    await act(async () => {
      await writes.retry()
    })
    expect(api.mock.calls[1]).toEqual(api.mock.calls[0])
    expect(api.mock.calls[1]?.[1]?.body).toEqual({ ...restore, requestId: expect.any(String) })
  })

  it('lets the owner abandon only the pending request they saw and permits a fresh rating removal', async () => {
    api.mockRejectedValue(new ApiTimeoutError())
    await show()
    await act(async () => {
      await submit()
    })
    const old = writes
    await act(async () => writes.abandonLearning())
    expect(writes.held).toBe(false)
    await act(async () => {
      await writes.run('learning:assess', path + 'assess', 'POST', { ...rate, assessment: null })
    })
    await act(async () => old.abandonLearning())
    await close()
    await show()
    expect(writes.state?.write.body).toEqual({ ...rate, assessment: null, requestId: expect.any(String) })
    expect(writes.state?.write.body.requestId).not.toBe(old.state?.write.body.requestId)
    localStorage.setItem(storageDeviceKey(storageScope(api)), 'another-device')
    await act(async () => {
      writes.abandonLearning()
      await writes.retry()
    })
    expect(api).toHaveBeenCalledTimes(2)
    await show()
    expect(writes.state).toBeNull()
  })

  it('persists before sending, ignores double submissions and settles a late receipt without touching another profile', async () => {
    let answer!: () => void
    api.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          answer = () => resolve({ revision: 2 })
        }),
    )
    await show()
    let sending!: Promise<unknown>
    await act(async () => {
      sending = submit()
      await submitRestore()
      writes.clear()
    })
    expect(writes.saving).toBe(true)
    expect(api).toHaveBeenCalledTimes(1)
    await close()
    await show()
    expect(writes.held).toBe(true)
    await show('general')
    await act(async () => {
      answer()
      await sending
    })
    expect(settled).not.toHaveBeenCalled()
    expect(writes.state).toBeNull()
    await show()
    expect(writes.state).toBeNull()
  })

  it('refreshes after a definitive first conflict and never dispatches if storage fails', async () => {
    api.mockRejectedValueOnce(new ApiError(409, 'agent-changed', 'Conflict'))
    await show()
    await act(async () => {
      await submitRestore()
    })
    expect(writes.state).toMatchObject({ kind: 'conflict' })
    expect(settled).toHaveBeenCalledOnce()
    await close()
    await show()
    expect(writes.state).toBeNull()
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem() {
        throw new DOMException('Full', 'QuotaExceededError')
      },
    })
    await act(async () => {
      await submit()
    })
    expect(writes.state).toMatchObject({ kind: 'refused' })
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('keeps a storage denial local to skill writes and recovers the original request when storage returns', async () => {
    api.mockRejectedValueOnce(new ApiTimeoutError())
    await show()
    await act(async () => {
      await submit()
    })
    const original = writes.state?.write.body.requestId
    await close()
    vi.stubGlobal('localStorage', {
      getItem() {
        throw new DOMException('Denied', 'SecurityError')
      },
    })
    await show()
    expect(writes).toMatchObject({ storageBlocked: true, held: false, saving: false, state: { kind: 'refused' } })
    await act(async () => {
      await submitRestore()
    })
    expect(api).toHaveBeenCalledOnce()
    vi.unstubAllGlobals()
    await show()
    expect(writes).toMatchObject({ storageBlocked: false, held: true })
    expect(writes.state?.write.body.requestId).toBe(original)
  })

  it('keeps correction text off disk, retries it in the same page and never submits an empty replacement after loss of authority', async () => {
    await show()
    const correction = '比对耗时前说明上次的基线'
    const send = () => writes.run('learning:assess', path + 'assess', 'POST', { ...rate, correction })
    api.mockRejectedValueOnce(new ApiTimeoutError()).mockResolvedValueOnce({}).mockRejectedValueOnce(new ApiTimeoutError())
    await act(async () => {
      await send()
    })
    expect(writes.held).toBe(true)
    const key = Object.keys(localStorage).find(name => name.startsWith('latch.agent-learning.'))!
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ privateNote: true })
    expect(localStorage.getItem(key)).not.toContain(correction)
    await close()
    await show()
    await act(async () => {
      await writes.retry()
    })
    expect(api.mock.calls[0]).toEqual(api.mock.calls[1])
    expect(api.mock.calls[1]![1]?.body).toMatchObject({ correction })
    await act(async () => {
      await send()
    })
    await close()
    bindAllAuthorities('scope-after-revocation')
    await show()
    expect(writes.state).toMatchObject({ kind: 'unknown', unreplayable: true })
    await act(async () => {
      await writes.retry()
    })
    expect(api).toHaveBeenCalledTimes(3)
    await act(async () => writes.abandonLearning())
    expect(localStorage.getItem(key)).toBeNull()
    bindAllAuthorities(null)
  })

  it('checks authority again when a different window releases the browser lock', async () => {
    let release!: () => void
    const lock = new Promise<void>(resolve => {
      release = resolve
    })
    vi.stubGlobal('navigator', { locks: { request: (_key: string, work: () => Promise<unknown>) => lock.then(work) } })
    await show()
    const queued = submit()
    await show(agent, deviceId, false)
    await act(async () => {
      release()
      await queued
    })
    expect(api).not.toHaveBeenCalled()
    await show()
    expect(writes.state).toBeNull()
  })

  it('rejects arbitrary paths and payloads and never replays modified storage', async () => {
    await show()
    await act(async () => {
      await writes.run('learning:assess', 'other', 'POST', rate)
      await writes.run('learning:restore', path + 'restore', 'DELETE', restore)
      await writes.run('learning:restore', path + 'restore', 'POST', { ...restore, version: 0 })
      await writes.run('learning:restore', path + 'restore', 'POST', { ...restore, skillId: '../another' })
      for (const invalid of [
        { assessment: 'done' },
        { baseRevision: 1.5 },
        { useId: 'other' },
        { content: 'private' },
        { requestId: rate.useId },
      ])
        await writes.run('learning:assess', path + 'assess', 'POST', { ...rate, ...invalid })
    })
    expect(api).not.toHaveBeenCalled()
    api.mockRejectedValueOnce(new ApiTimeoutError())
    await act(async () => {
      await submit()
    })
    await close()
    const key = Object.keys(localStorage).find(name => name.startsWith('latch.agent-learning.'))!
    const saved = JSON.parse(localStorage.getItem(key)!)
    expect(saved).not.toHaveProperty('path')
    for (const invalid of [
      { ...saved, scope: 'other' },
      { ...saved, path: 'other' },
      { ...saved, body: { ...saved.body, requestId: 'invalid' } },
      { ...saved, body: { ...saved.body, assessment: 'private' } },
      { ...saved, body: { ...saved.body, content: 'private' } },
    ]) {
      localStorage.setItem(key, JSON.stringify(invalid))
      await show()
      expect(writes.state).toMatchObject({ kind: 'unknown', unreplayable: true })
      await act(async () => {
        await writes.retry()
      })
      await close()
    }
    expect(api).toHaveBeenCalledOnce()
    await show()
    await act(async () => writes.abandonLearning())
    expect(localStorage.getItem(key)).toBeNull()
  })
})

const pendingKey = () => Object.keys(localStorage).find(key => key.startsWith('latch.agent-schedule.'))!

describe('schedule creation awaiting a Host receipt', () => {
  const data = {
    customAgentId: agent,
    name: '每日回归',
    prompt: '检查上次未通过的用例',
    projectId: 'private-project',
    schedule: { kind: 'weekdays', time: '09:00' },
    notify: true,
  }
  const create = () => creation.run('automation:new', 'automations', 'POST', data)

  it('keeps only the receipt marker, separates owners, and replays the original request after closing the profile', async () => {
    await show()
    api.mockRejectedValueOnce(new ApiTimeoutError()).mockResolvedValueOnce({ id: 'saved' })
    await act(async () => {
      await create()
    })
    expect(creation.held).toBe(true)
    expect(writes.held).toBe(false)
    const key = pendingKey()
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
      scope: key,
      key: 'automation:new',
      body: { requestId: creation.state?.write.body.requestId },
      privateNote: true,
    })
    const stale = creation
    await close()
    await show('general')
    expect(creation.state).toBeNull()
    await show(agent, deviceId, true, fakeHostApi('b'.repeat(52)))
    expect(creation.state).toBeNull()
    await show(agent, deviceId, false)
    expect(creation.state).toBeNull()
    await act(async () => {
      await stale.abandonPending()
      await stale.retry()
      await create()
    })
    expect(api).toHaveBeenCalledOnce()
    await show()
    expect(creation.held).toBe(true)
    await act(async () => {
      creation.clear()
      await create()
      await creation.retry()
    })
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[0]).toEqual(api.mock.calls[1])
    expect(api.mock.calls[1]?.[1]?.body).toMatchObject(data)
    expect(localStorage.getItem(key)).toBeNull()
    expect(creation.held).toBe(false)
  })

  it('does not reconstruct a recurring prompt from a missing private body or modified browser storage', async () => {
    await show()
    await act(async () => {
      await creation.run('automation:new', 'other', 'POST', data)
      await creation.run('automation:new', 'automations', 'POST', { ...data, customAgentId: 'general' })
      await creation.run('automation:new', 'automations', 'PUT', data)
    })
    expect(api).not.toHaveBeenCalled()
    api.mockRejectedValueOnce(new ApiTimeoutError())
    await act(async () => {
      await create()
    })
    const key = pendingKey()
    const marker = JSON.parse(localStorage.getItem(key)!)
    await close()
    bindAllAuthorities('other-authority')
    for (const record of [marker, { ...marker, privateNote: false, body: { ...data, ...marker.body } }]) {
      localStorage.setItem(key, JSON.stringify(record))
      await show()
      expect(creation.state).toMatchObject({ kind: 'unknown', unreplayable: true })
      await act(async () => {
        await creation.retry()
        await create()
      })
      await close()
    }
    expect(api).toHaveBeenCalledOnce()
    await show()
    await act(async () => {
      expect(await creation.abandonPending()).toBe(true)
    })
    expect(localStorage.getItem(key)).toBeNull()
  })
})

function heldRead() {
  let release!: (value: AgentLearning) => void
  const promise = new Promise<AgentLearning>(resolve => {
    release = resolve
  })
  return { promise, resolve: release }
}
function LearningPanel({ owner, enabled, snapshot }: { owner: string; enabled: boolean; snapshot: AppSnapshot }) {
  const { read, fresh } = useLearning(snapshot, owner, enabled)
  return 'value' in read && read.value ? createElement('output', { 'aria-busy': !fresh }, read.value.revision) : null
}
function panel(revision: number, { owner = agent, enabled = true, allowed = true, profile = 1, chat = 'first' } = {}) {
  const snapshot = agentSnapshot()
  snapshot.customAgents = [
    {
      id: owner,
      name: 'Reviewer',
      description: '',
      harnessId: 'standard',
      mode: 'agent',
      avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'pine' },
      revision: profile,
      learningRevision: revision,
      skillCount: 1,
      memoryCount: 0,
      sessionCount: 1,
      available: true,
      canAutomate: true,
    },
  ]
  snapshot.agentChats = { [owner]: { state: 'ready', sessionId: chat } }
  if (!allowed) snapshot.device.dataScope = 'work'
  return renderAtHost(createElement(LearningPanel, { owner, enabled, snapshot }))
}

describe('skill history in an open profile', () => {
  it('keeps the same controls while refreshing, rejects late reads and drops a denied response', async () => {
    bindAllAuthorities('profile')
    const slow = heldRead()
    api.mockResolvedValueOnce({ revision: 1, histories: [] }).mockReturnValueOnce(slow.promise)
    await panel(1)
    const first = container.querySelector('output')!
    expect(first.textContent).toBe('1')
    await panel(2)
    expect(container.querySelector('output')).toBe(first)
    expect(first.getAttribute('aria-busy')).toBe('true')
    api.mockResolvedValueOnce({ revision: 3, histories: [] })
    await panel(3)
    await act(async () => slow.resolve({ revision: 2, histories: [] }))
    expect(container.querySelector('output')).toBe(first)
    expect(first.getAttribute('aria-busy')).toBe('false')
    expect(first.textContent).toBe('3')
    api.mockRejectedValueOnce(new ApiError(403, 'scope-required', 'Denied'))
    await panel(4)
    expect(container.textContent).toBe('')
    api.mockResolvedValueOnce({ revision: 5, histories: [] })
    await panel(5)
    expect(container.textContent).toBe('5')
    api.mockRejectedValueOnce(new ApiError(403, 'agent-scope-required', 'Denied'))
    await panel(6)
    expect(container.textContent).toBe('')
  })

  it.each(['hidden', 'permission', 'authority', 'owner', 'profile', 'chat', 'closed'])(
    'clears the old history on a change of %s',
    async change => {
      bindAllAuthorities('profile')
      const next = heldRead()
      api.mockResolvedValueOnce({ revision: 1, histories: [] }).mockReturnValueOnce(next.promise)
      await panel(1)
      expect(container.textContent).toBe('1')
      if (change === 'authority') bindAllAuthorities('new-host')
      if (change === 'closed') await close()
      await panel(1, {
        owner: change === 'owner' ? 'another' : agent,
        profile: change === 'profile' ? 2 : 1,
        enabled: change !== 'hidden',
        allowed: change !== 'permission',
        chat: change === 'chat' ? 'next' : 'first',
      })
      expect(container.textContent).toBe('')
      if (change === 'hidden' || change === 'permission') {
        expect(api).toHaveBeenCalledOnce()
        await panel(1)
        expect(container.textContent).toBe('')
      }
      await act(async () => next.resolve({ revision: 2, histories: [] }))
      expect(container.textContent).toBe('2')
    },
  )
})

describe('skill feedback in the open chat', () => {
  const use: SessionSkillUse = {
    id: rate.useId,
    version: 1,
    revision: 1,
    name: '核对基线',
    sessionId: 'personal',
    messageId: 'input',
    runId: 'run',
    skillId: restore.skillId,
    at: '2026-12-10T12:30:00Z',
  }
  const detail = {
    summary: { id: use.sessionId, agent: { customAgentId: agent } },
    messages: [{ id: use.messageId, role: 'user', turnId: use.runId, turn: { endedAt: use.at } }],
  } as unknown as TaskDetail
  let placement: ReturnType<typeof useTopicLearning>
  function Chat({
    active,
    inWindow,
    previous,
    current = use.sessionId,
    latest = true,
  }: {
    active: boolean
    inWindow: boolean
    previous?: string
    current?: string
    latest?: boolean
  }) {
    placement = useTopicLearning(
      {
        snapshot: {
          device: { id: deviceId, dataScope: 'all', scopes: ['view', 'run'] },
          customAgents: [{ id: agent, revision: 1, hasSkillUses: active }],
          agentChats: {
            [agent]: previous ? { state: 'empty', history: [{ sessionId: previous }] } : { state: 'ready', sessionId: current },
          },
          catalog: { features: { singleAgentChat: true } },
        },
        access: { scopes: new Set(['view', 'run']) },
        connection: 'connected',
        refresh: settled,
      } as unknown as ShellState,
      current === use.sessionId ? detail : { ...detail, summary: { ...detail.summary, id: current } },
      latest,
    )
    const key = inWindow ? use.messageId : 'another-turn'
    return placement?.([{ key }]).get(key) ?? null
  }
  const chat = (active = true, inWindow = true) => renderAtHost(createElement(Chat, { active, inWindow }))

  it('rates a retired chat only while the Host still names that segment in this Agent’s history', async () => {
    bindAllAuthorities('retired-chat')
    api.mockResolvedValue({ uses: [use] })
    const retired = (previous: string) => renderAtHost(createElement(Chat, { active: true, inWindow: true, previous }))
    await retired(use.sessionId)
    expect(container.textContent).toContain(use.name)
    expect(api.mock.calls[0]?.[0]).toBe(`custom-agents/${agent}/learning?session=${use.sessionId}`)
    await retired('another-session')
    expect(container.textContent).not.toContain(use.name)
    expect(api).toHaveBeenCalledOnce()
  })

  it.each(['rating', 'restore'] as const)('only shows one pending %s across the previous and current segments', async kind => {
    bindAllAuthorities('multiple-segments')
    api.mockRejectedValueOnce(new ApiTimeoutError()).mockImplementation(async endpoint => ({
      uses: [endpoint.endsWith('session=next') ? { ...use, sessionId: 'next', id: 'next-use' } : use],
    }))
    await show()
    await act(async () => {
      if (kind === 'rating') await submit()
      else await submitRestore()
    })
    await close()
    await renderAtHost([
      createElement(Chat, { key: 'history', active: true, inWindow: true, previous: use.sessionId, latest: false }),
      createElement(Chat, { key: 'current', active: true, inWindow: true, current: 'next' }),
    ])
    expect(container.querySelectorAll('.agent-use-entry')).toHaveLength(2)
    expect(Array.from(container.querySelectorAll('button')).filter(button => button.textContent === '重试同一请求')).toHaveLength(1)
    expect(container.querySelector('aside') !== null).toBe(kind === 'restore')
    if (kind === 'rating') expect(container.querySelector('.agent-use-entry')?.textContent).toContain('重试同一请求')
  })

  it('keeps placement stable and never revives uses after the last skill is deleted', async () => {
    bindAllAuthorities('test-chat')
    api.mockResolvedValue({ uses: [use] })
    await chat()
    expect(container.textContent).toContain(use.name)
    const first = placement
    await chat()
    expect(placement).toBe(first)
    await chat(false)
    await chat(false)
    expect(container.textContent).not.toContain(use.name)
    expect(placement).toBeUndefined()
    expect(api).toHaveBeenCalledOnce()
  })

  it('shows the recovery action for a lost private note outside the current rating', async () => {
    api.mockRejectedValueOnce(new ApiTimeoutError()).mockResolvedValue({ uses: [use] })
    await show()
    const correction = '先核对测试样本数'
    await act(async () => {
      await writes.run('learning:assess', path + 'assess', 'POST', { ...rate, correction })
    })
    await close()
    bindAllAuthorities('after-reload')
    await chat()
    const aside = container.querySelector('aside')!
    expect(aside.textContent).toContain('原来的修改建议')
    expect(aside.textContent).not.toContain('重试同一请求')
    expect(container.textContent).not.toContain(correction)
    expect(container.querySelector('.agent-use-entry aside')).toBeNull()
    await act(async () => {
      aside.querySelector<HTMLButtonElement>('button[aria-label="放弃等待"]')!.click()
    })
    expect(container.querySelector('aside')).toBeNull()
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('shows the outstanding request once even if the source input has left the transcript window', async () => {
    bindAllAuthorities('test-chat')
    api.mockRejectedValueOnce(new ApiTimeoutError()).mockResolvedValue({ uses: [use] })
    await show()
    await act(async () => {
      await submit()
    })
    await close()
    await chat(true, false)
    expect(container.querySelector('aside')?.textContent).toContain('重试同一请求')
    expect(container.textContent).not.toContain(use.name)
    await chat()
    expect(container.querySelector('aside')).toBeNull()
    expect(container.querySelector('.agent-use-entry')?.textContent).toContain('重试同一请求')
  })
})
