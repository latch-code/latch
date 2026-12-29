// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { CollaborationPending } from '../src/agents/collaboration/receipt.ts'
import { EARLIER_CHIEF_WORDS } from '../src/agents/templates.ts'
import { newRequestId } from '../src/core/api.ts'
import { bindProjectRequests, projectRequestStorage } from '../src/core/projectRequestStorage.ts'
import { markStorageDevice } from '../src/core/deviceStorageScope.ts'
import { forgetStoredDrafts, holdsExcerpt } from '../src/core/sessionDrafts.ts'
import { withoutFileQuotes } from '../src/composer/referenceExcerpts.ts'
import { restoreOperation, chiefCreation, confirmedChief, confirmsProjectWrite } from '../src/shell/projectOperations.ts'
import type { DeviceScope } from '@latch-code/protocol'

const origin = 'test-project.example'
const device = { id: 'one', dataScope: 'all' as const, scopes: ['view', 'run'] satisfies DeviceScope[] }
const base = { requestId: newRequestId(), baseRevision: 12 }
const message = { action: 'message', payload: { ...base, milestone: 2, prompt: 'only for this project' } }
afterEach(() => {
  forgetStoredDrafts(origin)
  localStorage.clear()
  sessionStorage.clear()
})
describe('project file quotes on devices limited to files', () => {
  const marker = '[引用 @root:pages/[id].tsx · 选中内容]'
  const end = '（引用时文件：12 bytes，更新于 2026-12-22T00:00:00.000Z）'
  const quote = marker + '\n> internal\n> extra\n' + end + '\n'
  const markers = new Set([marker])
  it('keeps the prose around this input’s references, including several selections', () => {
    expect(holdsExcerpt(quote)).toBe(true)
    expect(withoutFileQuotes('先核对\n\n' + quote, markers)).toBe('先核对')
    expect(withoutFileQuotes(quote + '一句话\n\n' + quote + '补充', markers)).toBe('一句话\n\n补充')
    expect(withoutFileQuotes(quote, markers)).toBe('')
    expect(withoutFileQuotes('仅写下 ' + marker, markers)).toBe('仅写下 ' + marker)
  })
  it('keeps edited or unrelated excerpts subject to the normal private draft checks', () => {
    for (const part of [quote.replace(marker, '另一个标题'), quote.replace(end, ''), quote.replace('pages', 'other')]) {
      expect(withoutFileQuotes(part, markers)).toBe(part)
      expect(holdsExcerpt(part)).toBe(true)
    }
  })
})

describe('recovery of unconfirmed project writes', () => {
  it.each(['ignore-question', 'restore-question'] as const)('keeps only the exact %s receipt target across reloads', kind => {
    markStorageDevice(origin, device.id)
    bindProjectRequests(origin, device)
    const storage = projectRequestStorage(origin, device, ':collaboration:host')
    const target = { kind, roomId: 'rm_' + 'a'.repeat(22), messageId: 'rmsg_' + 'b'.repeat(16), requestId: newRequestId() }
    const active = new CollaborationPending(storage)
    expect(active.begin({ ...target, messageId: '' })).toBe(false)
    const wider = { ...target, text: 'not persisted' }
    expect(active.begin(wider)).toBe(true)
    expect(new CollaborationPending(storage).read()).toEqual(target)
    active.release(target.requestId)
    expect(active.read()).toEqual(target)
  })

  it('retains an identity-only collaboration receipt without replayable private text, ignores late answers and purges it on scope loss', () => {
    markStorageDevice(origin, device.id)
    bindProjectRequests(origin, device)
    const storage = projectRequestStorage(origin, device, ':collaboration:host')
    const active = new CollaborationPending(storage)
    const query = {
      kind: 'post' as const,
      requestId: newRequestId(),
      roomId: 'rm_' + 'a'.repeat(22),
      mode: 'decision' as const,
      replyToId: 'rmsg_' + 'b'.repeat(22),
    }
    const wider = { ...query, text: 'private', route: 'some-other-route', audience: ['someone'] }
    expect(active.begin(wider)).toBe(true)
    expect(active.read()).toBeUndefined()
    expect(JSON.parse(storage.read()!)).toEqual(query)
    expect(active.begin({ kind: 'follow', requestId: newRequestId() })).toBe(false)
    active.release(query.requestId)
    expect(active.read()).toEqual(query)
    const loaded = new CollaborationPending(storage)
    loaded.finish(newRequestId())
    expect(loaded.read()).toEqual(query)
    loaded.finish(query.requestId)
    expect(storage.read()).toBeNull()
    storage.save(JSON.stringify({ ...query, roomId: '../invalid' }))
    expect(new CollaborationPending(storage).read()).toBeUndefined()
    storage.save(JSON.stringify(query))
    bindProjectRequests(origin, { ...device, dataScope: 'files' })
    expect(sessionStorage.getItem(storage.key)).toBeNull()
    bindProjectRequests(origin, device)
    expect(new CollaborationPending(projectRequestStorage(origin, device, ':collaboration:host')).read()).toBeUndefined()
  })
  it('keeps only the task and request identities for proof checks and returns across refreshes', () => {
    markStorageDevice(origin, device.id)
    bindProjectRequests(origin, device)
    const storage = projectRequestStorage(origin, device, ':collaboration:host')
    for (const kind of ['proofReview', 'rework'] as const) {
      const query = { kind, itemId: 'itm_' + 'a'.repeat(22), requestId: newRequestId() }
      const wider = { ...query, reason: 'discard this note', focus: 'do not persist', prompt: 'not a command' }
      expect(new CollaborationPending(storage).begin(wider)).toBe(true)
      const restored = new CollaborationPending(storage)
      expect(restored.read()).toEqual(query)
      expect(JSON.parse(storage.read()!)).toEqual(query)
      restored.finish(query.requestId)
    }
  })
  it('checks message identity, milestone and known session before dropping an unconfirmed draft', () => {
    const op = restoreOperation(JSON.stringify(message), false)!
    const answer = { requestId: base.requestId, milestone: 2, sessionId: 'lead' }
    expect(confirmsProjectWrite(op, answer)).toBe(true)
    expect(confirmsProjectWrite(op, answer, 'lead')).toBe(true)
    expect(confirmsProjectWrite(op, answer, 'other')).toBe(false)
    for (const bad of [
      undefined,
      null,
      {},
      { ...answer, sessionId: '' },
      { ...answer, milestone: 3 },
      { ...answer, requestId: newRequestId() },
    ]) {
      expect(confirmsProjectWrite(op, bad)).toBe(false)
    }
  })
  it('requires a committed revision for changes, while a verified first message may keep the revision', () => {
    const op = restoreOperation(JSON.stringify({ action: 'update', payload: { ...base, goal: 'Ship' } }), false)!
    const result = { requestId: base.requestId, revision: base.baseRevision + 1 }
    expect(confirmsProjectWrite(op, result)).toBe(true)
    expect(confirmsProjectWrite(op, { ...result, revision: result.revision + 1, auditMissing: true })).toBe(true)
    expect(confirmsProjectWrite(op, { ...result, requestId: newRequestId() })).toBe(false)
    for (const revision of [undefined, 12, 10, 12.2, '13', Infinity]) expect(confirmsProjectWrite(op, { ...result, revision })).toBe(false)
    const review = restoreOperation(JSON.stringify({ action: 'retire', payload: { ...base, abandonStart: true } }), true)!
    expect(confirmsProjectWrite(review, { ...result, revision: base.baseRevision })).toBe(true)
  })
  it('requires the acknowledged role to match the reviewed template before sharing it', () => {
    const template = chiefCreation('standard', newRequestId())
    const reply = { ...template, id: 'agt_' + newRequestId(), revision: 1 }
    expect(confirmedChief(reply, template)).toBe(true)
    for (const other of [
      { instructions: 'different' },
      { harnessId: 'other' },
      { mode: 'chat' },
      { skills: ['extra'] },
      { ownSkills: [{}] },
      { id: 'general' },
      { revision: 0 },
    ])
      expect(confirmedChief({ ...reply, ...other }, template)).toBe(false)
  })
  it('recovers the exact request and permits no added fields or edits to a role template', () => {
    const chief = { action: 'chief', payload: base, creation: chiefCreation('standard', newRequestId()) }
    const admin = { action: 'update', payload: { ...base, agentId: 'general', dispatchMode: 'always', sharePersonalMemory: true } }
    for (const op of [
      message,
      { action: 'add', payload: { ...base, text: 'pin', outsideMemory: true } },
      { action: 'remove', payload: { ...base, id: newRequestId() } },
      { action: 'retire', payload: base },
      { action: 'update', payload: { ...base, goal: '' } },
    ])
      expect(restoreOperation(JSON.stringify(op), false)).toStrictEqual(op)
    for (const op of [chief, admin, { action: 'unbind', payload: base }, { action: 'retire', payload: { ...base, abandonStart: true } }]) {
      expect(restoreOperation(JSON.stringify(op), true)).toStrictEqual(op)
      expect(restoreOperation(JSON.stringify(op), false)).toBeUndefined()
    }
    for (const op of [
      { ...message, payload: { ...message.payload, milestone: 0 } },
      { ...message, payload: { ...message.payload, prompt: 'x'.repeat(16001) } },
      { ...message, payload: { ...message.payload, requestId: 'bad' } },
      { ...message, payload: { ...message.payload, agentId: 'general' } },
      { ...admin, creation: chief.creation },
      { action: 'retire', payload: { ...base, abandonStart: false } },
      { action: 'unbind', payload: { ...base, abandonStart: true } },
      { ...chief, creation: { ...chief.creation, instructions: 'other' } },
      { action: 'update', payload: { ...admin.payload, goal: 'conflict' } },
      { action: 'nested', payload: base },
      { action: 'message', payload: null },
      { action: 'remove', payload: { ...base, id: '../' } },
    ])
      expect(restoreOperation(JSON.stringify(op), true)).toBeUndefined()
    expect(restoreOperation('{', true)).toBeUndefined()
  })
  it('keeps a coordinator creation sent before its template’s words changed, exactly as it was sent', () => {
    // The bytes the page before the change saved, its field order included.
    const creation = {
      requestId: newRequestId(),
      name: '研发统筹',
      description: '统筹项目进展、拆解需求、派发独立工作树代码会话并整理交付草稿',
      avatar: chiefCreation('standard', newRequestId()).avatar,
      instructions: [
        '你是用户的个人研发统筹，负责站在所有代码会话之上协调任务，而不是替用户默默做决定。',
        '1. 收到需求后先明确目标、范围与约束，有歧义先给出 2-3 个清晰选项请用户确认。',
        '2. 涉及仓库改动时，单任务用 start_code_session 派发独立工作树代码会话；多角色协作优先用 list_team_presets 查看并按 start_team_preset 派发团队编制；需要跟进已派出会话时用 continue_code_session 追问，并在结果交回后核对改动与交付草稿。',
        '3. 汇报保持精炼：先给结论和需要用户拍板的事项，再列进展与链接；不要声称已合并或关闭 PR。',
        '4. 发现用户的长期偏好或项目约定时，用记忆提议请用户确认保存。',
      ].join('\n'),
      harnessId: 'fake-engine',
      mode: 'agent',
      skills: [],
      canDispatchCode: true,
      dispatchPreferences: { mode: 'always' },
    }
    expect(creation.instructions).not.toBe(chiefCreation('fake-engine', creation.requestId).instructions)
    const op = { action: 'chief', payload: base, creation }
    const restored = restoreOperation(JSON.stringify(op), true)
    expect(JSON.stringify(restored)).toBe(JSON.stringify(op))
    // The Agent that request made is recognised, and no other text passes as an earlier one.
    expect(confirmedChief({ ...creation, id: 'agt_' + newRequestId(), revision: 1 }, restored!.creation!)).toBe(true)
    for (const other of [{ description: '统筹' }, { instructions: creation.instructions + '。' }, { canSearchWeb: true }, { name: '别的' }])
      expect(restoreOperation(JSON.stringify({ ...op, creation: { ...creation, ...other } }), true)).toBeUndefined()
  })
  it('names the coordinator words a saved creation may hold', () => {
    // Changed the template's name, duty or instructions? Move the replaced words to EARLIER_CHIEF_WORDS, then update this.
    const { name, description, instructions } = chiefCreation('standard', newRequestId())
    expect(createHash('sha256').update([name, description, instructions].join('\0')).digest('hex')).toBe(
      '342d7856b95bec7c26f2ddcbad7d314caa74f8314f13210188b0b59724e856dc',
    )
    const old = EARLIER_CHIEF_WORDS.map(words => {
      const creation = { ...chiefCreation('standard', newRequestId()), ...words }
      const pending = { action: 'chief', payload: base, creation }
      expect(restoreOperation(JSON.stringify(pending), true)).toStrictEqual(pending)
      return createHash('sha256').update([words.name, words.description, words.instructions].join('\0')).digest('hex')
    })
    expect(old).toContain('6376723ab40e433862f90b44e8b0cd7e4bb0c31342d035868b6fd503c06d06b6')
  })
  it('restores the same Unicode text the Host accepts, including emoji and line breaks', () => {
    for (const prompt of ['检查进度 🔍\r\n\t发布', '执行结果👩‍💻']) {
      const op = { ...message, payload: { ...message.payload, prompt } }
      expect(restoreOperation(JSON.stringify(op), true)).toEqual(op)
    }
    for (const invalid of ['坏\ud800', '\udffe尾', 'A\u0000B', 'C\u007fD']) {
      for (const op of [
        { ...message, payload: { ...message.payload, prompt: invalid } },
        { action: 'add', payload: { ...base, text: invalid } },
        { action: 'update', payload: { ...base, goal: invalid } },
      ])
        expect(restoreOperation(JSON.stringify(op), true)).toBeUndefined()
    }
  })
  it('keeps no project body when a device does not have an explicit file scope and run access', () => {
    markStorageDevice(origin, device.id)
    const unknown = { ...device }
    Reflect.deleteProperty(unknown, 'dataScope')
    for (const restricted of [
      unknown,
      { ...device, dataScope: 'work' as const },
      { ...device, scopes: ['view'] satisfies DeviceScope[] },
    ]) {
      bindProjectRequests(origin, restricted)
      const current = projectRequestStorage(origin, restricted, 'desk')
      current.save('unavailable')
      expect(current.read()).toBeNull()
      expect(sessionStorage.getItem(current.key)).toBeNull()
    }
  })
  it('keeps computers and projects separate and prevents a late answer from restoring text after scope loss', () => {
    markStorageDevice(origin, device.id)
    bindProjectRequests(origin, device)
    const other = 'latch://h-' + 'b'.repeat(52)
    bindProjectRequests(other, device)
    const here = projectRequestStorage(origin, device, 'ui')
    const remote = projectRequestStorage(other, device, 'ui')
    expect(here.sameWindow()).toBe(true)
    here.save('first')
    remote.save('second')
    expect(projectRequestStorage(origin, device, 'ui').read()).toBe('first')
    expect(projectRequestStorage(origin, device, 'core').read()).toBeNull()
    bindProjectRequests(origin, { ...device, dataScope: 'files' })
    expect(sessionStorage.getItem(here.key)).toBeNull()
    bindProjectRequests(origin, device)
    here.save('late')
    const now = projectRequestStorage(origin, device, 'ui')
    expect(here.sameWindow()).toBe(false)
    expect(now.sameWindow()).toBe(true)
    expect(now.read()).toBeNull()
    now.save('new')
    forgetStoredDrafts(origin)
    now.save('signed out')
    expect(sessionStorage.getItem(here.key)).toBeNull()
    expect(remote.read()).toBe('second')
  })
})
