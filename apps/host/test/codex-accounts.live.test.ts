// Two real Codex logins that share one session store, on a temporary Host: the second account is added through the
// normal flow with 「共用会话记录」, a session starts on the default login, moves to the second account in place and back,
// and Codex goes on in one thread throughout. Skipped unless the owner allows it and sets LATCH_CODEX_ACCOUNTS_BINARY to
// the installed `codex` and LATCH_CODEX_ACCOUNTS_HOME to the second account's folder (its history already linked to the
// default Codex home). Tiny prompts; nothing of Codex's own files is read; the session and its thread are deleted at the
// end. LATCH_CODEX_ACCOUNTS_OUT names a file for what was observed: booleans, counts and statuses only.
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import type { AgentPreset, AgentSettings, AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { startTestHost } from './helpers/host.ts'
import { systemNotes } from './helpers/real-harnesses.ts'

const binary = process.env.LATCH_CODEX_ACCOUNTS_BINARY
const second = process.env.LATCH_CODEX_ACCOUNTS_HOME

it.skipIf(!binary || !second)(
  'moves a real Codex session to a second login that shares its sessions, and back, on one thread',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-live-accounts-'))
    const host = await startTestHost({
      demo: false,
      dataDir: join(root, 'host'),
      workspaceRoot: join(root, 'project'),
      commandDirectories: () => [dirname(binary!)],
      loginPrograms: (name: string) => (name === 'codex' ? binary : undefined),
      detectPreset: (preset: AgentPreset) => (preset.id === 'codex' ? { found: true, path: binary! } : { found: false }),
    })
    let sessionId: string | undefined
    let reverseId: string | undefined
    const owner = await host.enroll({ listener: 'unix' })
    const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)
    /** Until the session's `count`-th message from the person has an ended turn, allowing any approval. */
    const settled = async (id: string, count: number) => {
      const until = Date.now() + 150_000
      for (;;) {
        const current = await detail(id)
        for (const approval of current.approvals)
          await owner.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
        const asked = current.messages.filter(message => message.role === 'user' && !message.steered)
        if (asked.length >= count && asked[count - 1]?.turn?.endedAt && !['running', 'waiting-approval'].includes(current.summary.status))
          return current
        if (Date.now() > until) throw new Error(`the session did not settle: ${systemNotes(current)}`)
        await new Promise(resolve => setTimeout(resolve, 300))
      }
    }
    const lastReply = (current: TaskDetail) => current.messages.findLast(message => message.role === 'assistant')?.text ?? ''
    const moveTo = async (id: string, account: string) => {
      const current = await detail(id)
      const model = current.config?.find(option => option.category === 'model')
      expect(model, 'the session reports its model').toBeDefined()
      const moved = await owner.request(`tasks/${id}/config`, {
        method: 'POST',
        body: { configId: model!.id, value: model!.currentValue, account, requestId: randomUUID() },
      })
      expect(moved.status, await moved.clone().text()).toBe(200)
      return detail(id)
    }
    try {
      const added = await owner.confirmed('agents', {
        method: 'POST',
        body: { id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex', args: [], env: {} },
      })
      expect(added.status, await added.clone().text()).toBe(201)
      const bound = await owner.confirmed('agents', {
        method: 'POST',
        body: {
          name: 'Codex · Second',
          presetId: 'codex',
          command: 'codex',
          args: [],
          env: {},
          accountDirectory: second,
          sessions: 'shared',
        },
      })
      expect(bound.status, await bound.clone().text()).toBe(201)
      const account = ((await bound.json()) as { agent: AgentSettings }).agent
      expect(account.sharedSessions).toBe(true)
      const harnesses = (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses ?? []
      const [first, other] = ['codex', account.id].map(id => harnesses.find(harness => harness.id === id))
      expect(first?.sessionStore).toBeDefined()
      expect(other?.sessionStore).toBe(first?.sessionStore)

      const started = await owner.confirmed('tasks', {
        method: 'POST',
        body: { prompt: 'Remember this code word for later: LIME-5. Reply with just OK.', requestId: randomUUID(), harnessId: 'codex' },
      })
      expect(started.status, await started.clone().text()).toBeLessThan(300)
      sessionId = ((await started.json()) as { sessionId: string }).sessionId
      const opened = await settled(sessionId, 1)
      expect(opened.summary.status, systemNotes(opened)).not.toBe('failed')

      const away = await moveTo(sessionId, account.id)
      expect(away.summary.account).toBe(account.id)
      const awayNote = away.messages.findLast(message => message.role === 'system')?.text ?? ''
      expect(awayNote.startsWith('账号改为')).toBe(true)
      expect(awayNote.includes('带文字记录')).toBe(false)
      const asked = async (count: number) => {
        const sent = await owner.request(`tasks/${sessionId}/prompt`, {
          method: 'POST',
          body: { prompt: 'What was the code word? Reply with only the word.', requestId: randomUUID() },
        })
        expect(sent.status, await sent.clone().text()).toBeLessThan(300)
        return settled(sessionId!, count)
      }
      const onSecond = await asked(2)
      const back = await moveTo(sessionId, 'codex')
      expect(back.summary.account).toBeUndefined()
      const onFirst = await asked(3)
      // The other way round: a session the second account started moves to the default login and back.
      const begun = await owner.confirmed('tasks', {
        method: 'POST',
        body: { prompt: 'Remember this code word for later: PLUM-8. Reply with just OK.', requestId: randomUUID(), harnessId: account.id },
      })
      expect(begun.status, await begun.clone().text()).toBeLessThan(300)
      const reverse = ((await begun.json()) as { sessionId: string }).sessionId
      reverseId = reverse
      await settled(reverse, 1)
      const toDefault = await moveTo(reverse, 'codex')
      expect(toDefault.summary.account).toBe('codex')
      const askReverse = async (count: number) => {
        const sent = await owner.request(`tasks/${reverse}/prompt`, {
          method: 'POST',
          body: { prompt: 'What was the code word? Reply with only the word.', requestId: randomUUID() },
        })
        expect(sent.status, await sent.clone().text()).toBeLessThan(300)
        return settled(reverse, count)
      }
      const reverseOnDefault = await askReverse(2)
      expect((await moveTo(reverse, account.id)).summary.account).toBeUndefined()
      const reverseBack = await askReverse(3)
      const users = onFirst.messages.filter(message => message.role === 'user')
      const quota = (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(harness => harness.id === account.id)?.quota
      const record = {
        at: new Date().toISOString(),
        sameStore: other?.sessionStore === first?.sessionStore,
        secondAnswered: lastReply(onSecond).includes('LIME-5'),
        firstAnsweredAfterReturn: lastReply(onFirst).includes('LIME-5'),
        recordSent: users.some(message => message.accountSeed !== undefined),
        statuses: [opened, onSecond, onFirst].map(current => current.summary.status),
        secondQuotaWindows: quota?.windows.length ?? 0,
        reverseDefaultAnswered: lastReply(reverseOnDefault).includes('PLUM-8'),
        reverseBackAnswered: lastReply(reverseBack).includes('PLUM-8'),
        reverseRecordSent: [...reverseBack.messages].some(message => message.role === 'user' && message.accountSeed !== undefined),
      }
      if (process.env.LATCH_CODEX_ACCOUNTS_OUT)
        await writeFile(process.env.LATCH_CODEX_ACCOUNTS_OUT, `${JSON.stringify(record, null, 2)}\n`)
      expect(record.secondAnswered, systemNotes(onSecond)).toBe(true)
      expect(record.firstAnsweredAfterReturn, systemNotes(onFirst)).toBe(true)
      expect(record.recordSent).toBe(false)
      expect(record.reverseDefaultAnswered, systemNotes(reverseOnDefault)).toBe(true)
      expect(record.reverseBackAnswered, systemNotes(reverseBack)).toBe(true)
      expect(record.reverseRecordSent).toBe(false)
    } finally {
      // The thread lives in the default Codex home: deleting the session deletes it there.
      for (const id of [sessionId, reverseId]) if (id) await owner.request(`tasks/${id}`, { method: 'DELETE' }).catch(() => undefined)
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  480_000,
)
