import { describe, expect, it, vi } from 'vitest'
import type { Bridge, HarnessHostOptions } from '@latch-code/sdk'
import { fakePi } from './helpers/fake-pi.ts'

type Ask = Parameters<NonNullable<HarnessHostOptions['askUser']>>[0]

/** A session with an extension's dialog open: how it was put to the person, and what pi was answered. */
async function asked(dialog: Record<string, unknown>) {
  const pi = await fakePi()
  const asks: Array<Ask & { answer(other: string): void }> = []
  const bridge = await pi.open({
    askUser: ask =>
      new Promise((resolve, reject) => {
        const answer = (other: string) =>
          resolve({
            text: JSON.stringify({
              kind: 'latch.question-result',
              requestId: 'r',
              answers: [{ questionId: 'q0', optionIds: [], other, label: '', choices: [] }],
            }),
          })
        asks.push({ ...ask, answer })
        ask.signal!.addEventListener('abort', () => reject(new Error('withdrawn')), { once: true })
      }),
  })
  const id = await pi.start(bridge)
  await bridge.prompt(id, `/x-ask ${JSON.stringify(dialog)}`, 'ask')
  const responses = async () => (await pi.sent('extension_ui_response')).length
  const got = async () => (await pi.log()).filter(line => line.event === 'dialog').map(line => line.got)
  return { pi, bridge, id, asks, responses, got }
}
const waits = (bridge: Bridge, id: string) =>
  vi.waitFor(async () => expect((await bridge.detail(id)).summary.status).toBe('waiting-approval'), { timeout: 5_000, interval: 5 })

describe('a dialog pi gives up on by itself', () => {
  it('is withdrawn before pi stops listening, and nothing given later is taken as an answer', async () => {
    const run = await asked({ method: 'input', title: 'Name it', timeout: 700, stays: 500 })
    await waits(run.bridge, run.id)
    await vi.waitFor(() => expect(run.asks[0]!.signal!.aborted).toBe(true), { timeout: 5_000, interval: 5 })
    run.asks[0]!.answer('too late')
    // The turn goes on, no longer waiting for the person.
    await vi.waitFor(async () => expect((await run.bridge.detail(run.id)).summary.status).toBe('running'), { interval: 5 })
    const detail = await run.pi.settled(run.bridge, run.id)
    expect(detail.summary.runOutcome).toBe('completed')
    expect(await run.got()).toEqual([null])
    expect(await run.responses()).toBe(1)
    expect(JSON.stringify(detail.messages)).not.toContain('too late')
    expect(detail.messages.find(item => item.toolName === 'ask_user')).toMatchObject({ state: 'cancelled' })
  })

  it('takes an answer in time, and nothing of its timeout follows', async () => {
    const run = await asked({ method: 'input', title: 'Name it', timeout: 700, stays: 800 })
    await vi.waitFor(() => expect(run.asks).toHaveLength(1), { interval: 5 })
    run.asks[0]!.answer('mine')
    const detail = await run.pi.settled(run.bridge, run.id)
    expect(await run.got()).toEqual(['mine'])
    expect(await run.responses()).toBe(1)
    expect(run.asks[0]!.signal!.aborted).toBe(false)
    expect(detail.messages.find(item => item.toolName === 'ask_user')).toMatchObject({ state: 'completed' })
  })

  it('as a confirmation leaves a row that says it was not agreed to', async () => {
    const run = await asked({ method: 'confirm', title: 'Clean up?', message: 'Everything goes.', timeout: 700, stays: 500 })
    await waits(run.bridge, run.id)
    const [approval] = (await run.bridge.detail(run.id)).approvals
    await vi.waitFor(async () => expect((await run.bridge.detail(run.id)).approvals).toEqual([]), { timeout: 5_000, interval: 5 })
    expect(await run.bridge.decide(approval!.id, 'allow')).toBe(false)
    const detail = await run.pi.settled(run.bridge, run.id)
    expect(await run.got()).toEqual([null])
    expect(await run.responses()).toBe(1)
    const row = detail.messages.find(item => item.tool?.title === 'Clean up?')
    expect(row).toMatchObject({ state: 'failed' })
    expect(detail.summary).toMatchObject({ runOutcome: 'completed' })
    expect(detail.summary.runEnd).toBeUndefined()
  })

  it('at once is answered without asking', async () => {
    const run = await asked({ method: 'select', title: 'Which?', options: ['a', 'b'], timeout: 200 })
    await run.pi.settled(run.bridge, run.id)
    expect(run.asks).toEqual([])
    expect(await run.got()).toEqual([null])
    expect(await run.responses()).toBe(1)
  })

  it('goes with a stop, whose dismissal is the only answer', async () => {
    const run = await asked({ method: 'input', title: 'Name it', timeout: 1_000 })
    await waits(run.bridge, run.id)
    await run.bridge.cancel(run.id)
    expect((await run.pi.settled(run.bridge, run.id)).summary.runOutcome).toBe('cancelled')
    expect(run.asks[0]!.signal!.aborted).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 1_000))
    expect(await run.responses()).toBe(1)
    expect((await run.bridge.detail(run.id)).summary.status).toBe('cancelled')
  })
})

it('an aborted dialog, of which pi says nothing, is withdrawn at the end of the turn', async () => {
  const run = await asked({ method: 'input', title: 'Name it', abort: 100, stays: 300 })
  await waits(run.bridge, run.id)
  await vi.waitFor(async () => expect(await run.got()).toEqual([null]), { interval: 5 })
  expect(run.asks[0]!.signal!.aborted).toBe(false)
  const detail = await run.pi.settled(run.bridge, run.id)
  expect(run.asks[0]!.signal!.aborted).toBe(true)
  expect(detail.summary.status).toBe('idle')
})

it.each([
  ['Name it', 'Name it：short name'],
  ['T'.repeat(995), `${'T'.repeat(995)}：sho…`],
  ['T'.repeat(1_200), `${'T'.repeat(999)}…`],
])('the hint of an input stands behind its question and is no answer', async (title, label) => {
  const run = await asked({ method: 'input', title, placeholder: ' short name ' })
  await vi.waitFor(() => expect(run.asks).toHaveLength(1), { interval: 5 })
  expect(run.asks[0]!.questions).toEqual([expect.objectContaining({ label })])
  expect(run.asks[0]!.questions[0]!.initialText).toBeUndefined()
  run.asks[0]!.answer('mine')
  await run.pi.settled(run.bridge, run.id)
  expect(await run.got()).toEqual(['mine'])
})
